import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../deploy/ack/runners/install.ts", import.meta.url),
);
const control = "agent-infra-preview-control";
const certificate = "p1-certificate-backup";
const uid = "11111111-2222-4333-8444-555555555555";
const context = "reviewed-context";
const server = "https://cluster.example.invalid:7443";
const hidden = "SYNTHETIC_ACCESS_DIAGNOSTIC";
const timeout = "--request-timeout=30s";
const commands = {
	"production-read": [
		"agent-infra-production-read",
		"production-workload-read.yaml",
	],
	"preview-status": [
		"agent-infra-preview-status",
		"preview-status-namespace.yaml",
	],
	"preview-logs": ["preview-logs-installer", "preview-log-access.yaml"],
	"preview-certificate": [
		"preview-certificate-installer",
		"preview-certificate.yaml",
	],
};
const first = ["config", "uid", "identity", "access-uid"];

function mock() {
	const env = process.env;
	const scenario = env.SCENARIO;
	const args = process.argv.slice(2);
	const events = existsSync(env.TRACE)
		? readFileSync(env.TRACE, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
	const prefix = [
		"--kubeconfig",
		env.AGENT_INFRA_KUBECONFIG,
		timeout,
		...(events.length ? ["--context", context, "--server", server] : []),
	];
	const body = readFileSync(0);
	const command = args.slice(prefix.length);
	const stdout = (value) =>
		process.stdout.write(
			typeof value === "string" ? value : JSON.stringify(value),
		);
	const fail = () => {
		process.stdout.write(hidden);
		process.stderr.write(hidden);
		process.exitCode = 3;
	};
	const record = (step, manager) =>
		appendFileSync(
			env.TRACE,
			JSON.stringify({
				step,
				manager,
				sha: createHash("sha256").update(body).digest("hex"),
				bound: prefix.every((value, index) => args[index] === value),
				timeoutCount: args.filter((value) => value === timeout).length,
				clean:
					env.KUBECTL_KUBERC === "false" &&
					!env.KUBECONFIG &&
					!env.HTTPS_PROXY &&
					!env.KUBECTL_CONTEXT &&
					!env.HELM_DRIVER,
			}) + "\n",
		);
	if (!events.length) {
		record("config");
		assert.deepEqual(command, ["config", "view", "--minify", "-o", "json"]);
		const data = JSON.parse(readFileSync(env.AGENT_INFRA_KUBECONFIG, "utf8"));
		if (scenario === "proxy")
			data.clusters[0].cluster["proxy-url"] =
				"https://forbidden.example.invalid";
		return stdout(data);
	}
	if (command[0] === "get") {
		const initial = events.length === 1;
		record(initial ? "uid" : "access-uid");
		assert.deepEqual(command, [
			"get",
			"namespace",
			"kube-system",
			"-o",
			"jsonpath={.metadata.uid}",
		]);
		if (scenario === "failed-uid") {
			process.exitCode = 1;
			return stdout(uid);
		}
		if (scenario === "uid-changed" && !initial) return stdout("wrong-cluster");
		return stdout(uid + "\n");
	}
	if (command[0] === "auth") {
		record("identity");
		assert.deepEqual(command, ["auth", "whoami", "-o", "json"]);
		if (scenario === "identity-unknown") return fail();
		if (scenario === "lane-changed") appendFileSync(env.LANE, " ");
		if (scenario === "config-changed")
			appendFileSync(env.AGENT_INFRA_KUBECONFIG, " ");
		if (scenario === "ca-changed") appendFileSync(env.CA, " changed");
		return stdout({
			kind: "SelfSubjectReview",
			apiVersion: "authentication.k8s.io/v1",
			status: {
				userInfo: {
					username: scenario === "anonymous" ? "system:anonymous" : "installer",
				},
			},
		});
	}
	if (command[0] === "create" && command[1] === "namespace") {
		record("draft");
		assert.deepEqual(command, [
			"create",
			"namespace",
			control,
			"--dry-run=client",
			"-o",
			"json",
		]);
		return stdout({
			kind: "Namespace",
			apiVersion: "v1",
			metadata: { name: scenario === "bad-draft" ? "wrong" : control },
		});
	}
	if (command[0] === "-n") {
		const made = events.some((event) => event.step === "create");
		record(made ? "readback" : "read");
		assert.deepEqual(command.slice(0, -1), [
			"-n",
			control,
			"get",
			"secret",
			certificate,
			"--ignore-not-found",
			"-o",
		]);
		assert.match(
			command.at(-1),
			/^go-template=.*certificate-backup.*"p1".*owned.*foreign/u,
		);
		if (scenario === "foreign" || (made && scenario === "bad-readback"))
			return stdout("foreign");
		if (scenario === "read-failed") return fail();
		return stdout(
			!made &&
				[
					"missing",
					"create-unknown",
					"wrong-create",
					"bad-readback",
					"cancel",
				].includes(scenario)
				? ""
				: "owned",
		);
	}
	if (command[0] === "create") {
		record("create");
		assert.deepEqual(command, ["create", "-f", "-", "-o", "name"]);
		if (scenario === "cancel") {
			process.kill(process.ppid, "SIGTERM");
			return;
		}
		if (scenario === "create-unknown") return fail();
		return stdout(
			scenario === "wrong-create"
				? "secret/other"
				: "secret/" + certificate + "\n",
		);
	}
	assert.equal(command[0], "apply");
	const manager = command
		.find((arg) => arg.startsWith("--field-manager="))
		?.split("=")[1];
	record(manager ? "grant" : "namespace", manager);
	assert.deepEqual(command, [
		"apply",
		"--server-side",
		...(manager ? ["--field-manager=" + manager] : []),
		"-f",
		"-",
	]);
	if (!manager)
		assert.deepEqual(JSON.parse(body), {
			kind: "Namespace",
			apiVersion: "v1",
			metadata: { name: control },
		});
	if (scenario === "apply-unknown" && manager) return fail();
	stdout("ok\n");
}

function run(t, command, scenario = "ok", options = undefined) {
	const root = mkdtempSync(join(tmpdir(), "access-cli-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const bin = join(root, "bin");
	const scratch = join(root, "tmp");
	const lane = join(root, "environments/prod/lane.json");
	for (const dir of [bin, scratch, dirname(lane)])
		mkdirSync(dir, { recursive: true });
	const config = join(root, "config");
	const cert = join(root, "ca");
	const trace = join(root, "trace");
	writeFileSync(
		lane,
		JSON.stringify({
			environment: "prod",
			namespace: "agent-infra",
			release: "agent-infra",
			cluster: { kubeSystemUid: uid },
		}),
		{ mode: 0o600 },
	);
	writeFileSync(cert, "synthetic CA", { mode: 0o600 });
	writeFileSync(
		config,
		JSON.stringify({
			kind: "Config",
			apiVersion: "v1",
			"current-context": context,
			contexts: [
				{ name: context, context: { cluster: "fixture", user: "installer" } },
			],
			clusters: [
				{ name: "fixture", cluster: { server, "certificate-authority": "ca" } },
			],
			users: [{ name: "installer", user: { token: hidden } }],
		}),
		{ mode: 0o600 },
	);
	writeFileSync(
		join(bin, "kubectl"),
		`#!${process.execPath}
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const [control, certificate, uid, context, server, hidden, timeout] = ${JSON.stringify([control, certificate, uid, context, server, hidden, timeout])};
(${mock.toString()})();
`,
		{ mode: 0o700 },
	);
	const child = spawnSync(
		process.execPath,
		[entry, command, ...(options ?? ["--deployment-root", root])],
		{
			encoding: "utf8",
			timeout: 12_000,
			env: {
				PATH: bin,
				HOME: root,
				TMPDIR: scratch,
				AGENT_INFRA_KUBECONFIG: config,
				TRACE: trace,
				LANE: lane,
				CA: cert,
				SCENARIO: scenario,
				KUBECONFIG: "/fixture/decoy",
				HTTPS_PROXY: "https://proxy.example.invalid",
				KUBECTL_KUBERC: "/fixture/decoy",
				KUBECTL_CONTEXT: "decoy",
				HELM_DRIVER: "sql",
			},
		},
	);
	assert.equal(child.error, undefined);
	assert.equal(child.stdout, "");
	assert.doesNotMatch(
		child.stderr,
		/SYNTHETIC_ACCESS_DIAGNOSTIC|example\.invalid|access-cli-/u,
	);
	const calls = existsSync(trace)
		? readFileSync(trace, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
	assert.ok(
		calls.every((call) => call.bound && call.clean && call.timeoutCount === 1),
	);
	assert.deepEqual(readdirSync(scratch), []);
	return {
		status: child.status,
		error: child.stderr.trim(),
		calls,
		steps: calls.map((call) => call.step),
	};
}

function manifest(filename) {
	return createHash("sha256")
		.update(
			readFileSync(
				new URL("../deploy/ack/runners/access/" + filename, import.meta.url),
			),
		)
		.digest("hex");
}

test("the CLI runs the original four access steps on the bound endpoint after both UID checks", async (t) => {
	for (const [command, [manager, file]] of Object.entries(commands)) {
		await t.test(command, (t) => {
			const result = run(t, command);
			assert.equal(result.status, 0, result.error);
			assert.equal(result.error, "");
			const beforeGrant =
				command === "preview-certificate" ? ["draft", "namespace", "read"] : [];
			assert.deepEqual(result.steps, [...first, ...beforeGrant, "grant"]);
			assert.equal(result.calls.at(-1).manager, manager);
			assert.equal(result.calls.at(-1).sha, manifest(file));
		});
	}
});

test("target, source and identity failures in the CLI stop before any access write", async (t) => {
	for (const [scenario, stages, error] of [
		["proxy", ["config"], "RUNNER_INSTALL_KUBECONFIG_INVALID"],
		["failed-uid", first.slice(0, 2), "RUNNER_INSTALL_CLUSTER_UNVERIFIED"],
		["anonymous", first.slice(0, 3), "RUNNER_INSTALL_IDENTITY_UNVERIFIED"],
		[
			"identity-unknown",
			first.slice(0, 3),
			"RUNNER_INSTALL_IDENTITY_UNVERIFIED",
		],
		["lane-changed", first.slice(0, 3), "RUNNER_INSTALL_SOURCE_CHANGED"],
		["config-changed", first.slice(0, 3), "RUNNER_INSTALL_SOURCE_CHANGED"],
		["ca-changed", first.slice(0, 3), "RUNNER_INSTALL_SOURCE_CHANGED"],
		["uid-changed", first, "RUNNER_ACCESS_CLUSTER_UID_INVALID"],
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, "production-read", scenario);
			assert.deepEqual(
				[result.status, result.error, result.steps],
				[1, error, stages],
			);
		});
	}
});

test("certificate write and reread are required only for a missing, correctly named slot", async (t) => {
	const ready = [...first, "draft", "namespace", "read"];
	for (const [scenario, later, error] of [
		["missing", [...ready, "create", "readback", "grant"], ""],
		["bad-draft", [...first, "draft"], "RUNNER_ACCESS_NAMESPACE_DRAFT_INVALID"],
		["foreign", ready, "RUNNER_ACCESS_CERTIFICATE_OWNER_INVALID"],
		["read-failed", ready, "RUNNER_ACCESS_CERTIFICATE_READ_FAILED"],
		[
			"bad-readback",
			[...ready, "create", "readback"],
			"RUNNER_ACCESS_CERTIFICATE_OWNER_INVALID",
		],
		[
			"wrong-create",
			[...ready, "create"],
			"RUNNER_ACCESS_CERTIFICATE_CREATE_FAILED",
		],
		[
			"create-unknown",
			[...ready, "create"],
			"RUNNER_ACCESS_CERTIFICATE_CREATE_FAILED",
		],
		["cancel", [...ready, "create"], "RUNNER_INSTALL_INTERRUPTED"],
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, "preview-certificate", scenario);
			assert.deepEqual(
				[result.status, result.error, result.steps],
				[error ? 1 : 0, error, later],
			);
			for (const call of result.calls.filter((call) => call.step === "create"))
				assert.equal(call.sha, manifest("preview-certificate-slot.yaml"));
		});
	}
});

test("an unknown grant result is neither retried nor treated as success", (t) => {
	const result = run(t, "preview-logs", "apply-unknown");
	assert.deepEqual(
		[result.status, result.error, result.steps],
		[1, "RUNNER_ACCESS_APPLY_FAILED", [...first, "grant"]],
	);
});

test("unimplemented commands and malformed deployment root options have no side effects", (t) => {
	for (const [command, options] of [
		["secrets", []],
		["constructor", []],
		[
			"production-read",
			["--deployment-root", "/no", "--deployment-root", "/other"],
		],
	]) {
		const result = run(t, command, "ok", options);
		assert.deepEqual(
			[result.status, result.error, result.steps],
			[1, "RUNNER_INSTALL_ARGUMENTS_INVALID", []],
		);
	}
});
