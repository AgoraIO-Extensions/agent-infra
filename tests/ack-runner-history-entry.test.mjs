import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../deploy/ack/runners/install.ts", import.meta.url),
);
const marker = "SYNTHETIC_PRIVATE_RUNNER_HISTORY";
const uid = "11111111-2222-4333-8444-555555555555";
const namespace = "agent-infra-helm-history";
const name = "sh.helm.release.v1.agent-infra.v1";
const api = `/api/v1/namespaces/${namespace}/secrets`;
const installer = "synthetic-installer";
const endpoint = "https://cluster.example.invalid:7443";
const context = "approved-installation";

function mock() {
	const [program, ...args] = process.argv.slice(1);
	const { SCENARIO: scenario, CALLS: log, SYNTH_CONFIG: path } = process.env;
	const events = (step, detail) =>
		appendFileSync(log, JSON.stringify([step, detail]) + "\n");
	const emit = (value) =>
		process.stdout.write(
			typeof value === "string" ? value : JSON.stringify(value),
		);
	assert.equal(args.shift(), "--kubeconfig");
	assert.equal(args.shift(), path);
	for (const key of [
		"KUBECONFIG",
		"KUBERNETES_MASTER",
		"HTTP_PROXY",
		"https_proxy",
		"HELM_KUBEAPISERVER",
		"HELM_KUBETOKEN",
		"HELM_KUBEASUSER",
	])
		assert.equal(process.env[key], undefined, key);
	assert.equal(process.env.KUBECTL_KUBERC, "false");
	if (basename(program) === "helm") {
		assert.equal(process.env.HELM_DRIVER, "secret");
		assert.deepEqual(args, [
			"--kube-context",
			context,
			"--kube-apiserver",
			endpoint,
			"get",
			"metadata",
			"agent-infra",
			"-n",
			namespace,
			"--revision",
			"1",
			"-o",
			"json",
		]);
		events("helm-metadata");
		if (scenario === "helm-error") {
			process.stderr.write(marker);
			process.exitCode = 1;
			return;
		}
		emit({
			name: "agent-infra",
			namespace,
			revision: 1,
			status: "deployed",
			private: marker,
		});
		return;
	}
	assert.equal(process.env.HELM_DRIVER, undefined);
	assert.equal(args.shift(), "--request-timeout=30s");
	if (args[0] === "config") {
		assert.deepEqual(args, ["config", "view", "--minify", "-o", "json"]);
		events("config");
		if (scenario === "hangup-config") process.kill(process.ppid, "SIGHUP");
		process.stdout.write(readFileSync(path, "utf8"));
		return;
	}
	assert.deepEqual(args.splice(0, 4), [
		"--context",
		context,
		"--server",
		endpoint,
	]);
	if (args[0] === "proxy") {
		const socket = args[args.indexOf("--unix-socket") + 1];
		assert.equal(statSync(dirname(socket)).mode & 0o777, 0o700);
		assert.ok(
			args.includes(
				`--accept-paths=^${api}(/sh\\.helm\\.release\\.v1\\.agent-infra\\.v[1-9][0-9]*)?$`,
			),
		);
		assert.ok(
			args.includes(
				"--reject-methods=^(CONNECT|DELETE|HEAD|OPTIONS|POST|PUT|TRACE)$",
			),
		);
		assert.ok(args.includes("--accept-hosts=^localhost$"));
		events("proxy", socket);
		if (scenario === "proxy-crash") {
			process.stderr.write(marker);
			process.exitCode = 1;
			return;
		}
		const listen = createServer(async (request, response) => {
			try {
				assert.equal(request.headers.host, "localhost");
				const accepts = request.rawHeaders.filter(
					(value, index) => index % 2 === 0 && value.toLowerCase() === "accept",
				);
				assert.equal(accepts.length, 1);
				let data = "";
				for await (const part of request) data += part;
				response.setHeader("Content-Type", "application/json");
				if (request.method === "GET") {
					events("table");
					assert.equal(request.url, `${api}?includeObject=None`);
					assert.equal(
						request.headers.accept,
						"application/json;as=Table;g=meta.k8s.io;v=v1",
					);
					assert.equal(data, "");
					if (scenario === "redirect") {
						response.writeHead(302, {
							Location: "https://wrong.example.invalid/",
						});
						response.end(marker);
						return;
					}
					if (scenario === "fallback") {
						response.writeHead(406);
						response.end(marker);
						return;
					}
					response.end(
						JSON.stringify({
							kind: "Table",
							apiVersion: "meta.k8s.io/v1",
							columnDefinitions: ["Name", "Type", "Data", "Age"].map(
								(name) => ({ name }),
							),
							rows:
								scenario === "empty"
									? []
									: [
											{
												cells: [name, "helm.sh/release.v1", 1, "1d"],
												...(scenario === "full-object" && {
													object: { data: marker },
												}),
											},
										],
							metadata: scenario === "partial" ? { continue: marker } : {},
						}),
					);
				} else {
					events("patch-metadata");
					assert.equal(request.method, "PATCH");
					assert.equal(
						request.url,
						`${api}/${name}?dryRun=All&fieldManager=history-install-probe`,
					);
					assert.equal(
						request.headers.accept,
						"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1",
					);
					assert.equal(
						request.headers["content-type"],
						"application/merge-patch+json",
					);
					assert.deepEqual(JSON.parse(data), {
						metadata: {
							name,
							namespace,
							annotations: {
								"agent-infra.agora.io/history-install-probe": "validated",
							},
						},
					});
					if (scenario === "patch-unknown") {
						request.socket.destroy();
						return;
					}
					if (scenario === "interrupt") {
						process.kill(process.ppid, "SIGTERM");
						return;
					}
					if (
						scenario === "hangup-patch" ||
						scenario === "hangup-patch-reply"
					) {
						// A fallback exit bounds a broken CLI without cleaning its child socket for it.
						setTimeout(() => process.exit(0), 2000).unref();
						process.kill(process.ppid, "SIGHUP");
						if (scenario === "hangup-patch") return;
					}
					response.end(
						JSON.stringify({
							kind: "PartialObjectMetadata",
							apiVersion: "meta.k8s.io/v1",
							metadata: { name, namespace, labels: { status: "deployed" } },
							...(scenario === "full-patch" && { data: marker }),
						}),
					);
				}
			} catch {
				events("invalid-http");
				response.writeHead(500).end(marker);
			}
		});
		process.on("SIGTERM", () => {
			events("proxy-stopped");
			if (scenario === "hangup-closing") process.kill(process.ppid, "SIGHUP");
			if (listen.listening) listen.close(() => process.exit(0));
			else process.exit(0);
		});
		if (scenario === "hangup-opening") {
			// Keep the process alive without making the transport ready before the hangup.
			setTimeout(() => process.exit(1), 2000);
			process.kill(process.ppid, "SIGHUP");
		} else listen.listen(socket);
		return;
	}
	const text = args.join(" ");
	if (text === "get namespace kube-system -o jsonpath={.metadata.uid}") {
		events("uid");
		emit(
			scenario === "wrong"
				? "wrong"
				: scenario === "blank-live"
					? ""
					: uid + "\n",
		);
		if (scenario === "error-match") process.exitCode = 7;
		return;
	}
	if (text === "auth whoami -o json") {
		events("identity");
		emit({
			kind: "SelfSubjectReview",
			apiVersion: "authentication.k8s.io/v1",
			status: {
				userInfo: {
					username: scenario === "no-identity" ? "" : installer,
					groups: ["system:authenticated"],
				},
			},
		});
		return;
	}
	if (text.startsWith(`get namespace ${namespace} --ignore-not-found`)) {
		events("history");
		emit("namespace-uid/production-helm-history");
		if (scenario === "changed")
			writeFileSync(path, readFileSync(path, "utf8") + "\n");
		if (scenario === "changed-ca")
			writeFileSync(join(dirname(path), "ca"), "synthetic new CA");
		return;
	}
	if (
		text.includes("get rolebinding ") ||
		text.endsWith("get rolebindings -o name")
	) {
		events("binding-read");
		return;
	}
	if (text.includes("get role ")) {
		events("role-read");
		if (text.endsWith(" -o json"))
			emit({
				rules: [
					{
						apiGroups: [""],
						resources: ["secrets"],
						verbs: ["create", "delete", "get", "list", "update"],
					},
				],
			});
		return;
	}
	if (
		text === "apply --server-side --field-manager=production-helm-history -f -"
	) {
		const { items } = JSON.parse(readFileSync(0, "utf8"));
		events(items[0].kind === "Role" ? "apply-role" : "apply-admission");
		return;
	}
	if (text.includes("create secret generic history-admission-probe-")) {
		events("probe");
		process.stderr.write(
			"ValidatingAdmissionPolicy 'agent-infra-production-helm-history' denied request: This namespace accepts only production Helm history",
		);
		process.exitCode = 1;
		return;
	}
	if (text.includes("create -f -")) {
		const object = JSON.parse(readFileSync(0, "utf8"));
		if (object.kind === "Secret" && args.includes("--dry-run=server")) {
			events("empty-dry-run");
			return;
		}
		assert.equal(object.kind, "RoleBinding");
		assert.equal(object.metadata.ownerReferences[0].uid, "namespace-uid");
		assert.deepEqual(object.subjects, [
			{
				kind: "ServiceAccount",
				name: "production-deployer",
				namespace: "agent-infra-deployer",
			},
		]);
		events("grant");
		emit("binding-uid 42 Namespace/namespace-uid");
		return;
	}
	throw Error("UNEXPECTED_TEST_COMMAND");
}

function run(t, scenario) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hi-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "bin");
	const tmp = join(root, "tmp");
	const deployment = join(root, "agent-infra");
	const envPath = join(deployment, "environments", "prod");
	for (const directory of [bin, tmp, envPath])
		mkdirSync(directory, { recursive: true });
	const config = join(root, "config");
	const events = join(root, "events");
	const auth = {
		"current-context": context,
		contexts: [
			{ name: context, context: { cluster: "approved", user: installer } },
		],
		clusters: [
			{
				name: "approved",
				cluster: {
					server:
						scenario === "bad-endpoint"
							? "http://wrong.example.invalid"
							: endpoint,
					"certificate-authority": "ca",
				},
			},
		],
		users: [{ name: installer, user: { token: marker } }],
	};
	const configFile =
		scenario === "linked-config" ? join(root, "linked", "config") : config;
	mkdirSync(dirname(configFile), { recursive: true });
	writeFileSync(
		configFile,
		JSON.stringify({ apiVersion: "v1", kind: "Config", ...auth }),
		{ mode: 0o600 },
	);
	if (configFile !== config) symlinkSync(configFile, config);
	writeFileSync(join(root, "ca"), "synthetic CA", { mode: 0o600 });
	writeFileSync(
		join(envPath, "lane.json"),
		JSON.stringify({
			namespace: "agent-infra",
			release: "agent-infra",
			environment: "prod",
			cluster: {
				kubeSystemUid:
					scenario === "blank"
						? ""
						: scenario === "space"
							? " "
							: scenario === "missing"
								? undefined
								: uid,
			},
		}),
	);
	const script = `#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
const [marker, uid, namespace, name, api, installer, endpoint, context] = ${JSON.stringify([marker, uid, namespace, name, api, installer, endpoint, context])};
(${mock.toString()})();
`;
	for (const tool of ["kubectl", "helm"]) {
		writeFileSync(join(bin, tool), script, { mode: 0o700 });
		chmodSync(join(bin, tool), 0o700);
	}
	const result = spawnSync(
		process.execPath,
		[
			entry,
			scenario === "other-command" ? "status" : "production-history",
			"--deployment-root",
			deployment,
			...(scenario === "extra" ? ["extra"] : []),
		],
		{
			encoding: "utf8",
			timeout: 25_000,
			env: {
				PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
				TMPDIR: tmp,
				HOME: root,
				AGENT_INFRA_KUBECONFIG: scenario === "no-config" ? "" : config,
				SCENARIO: scenario,
				CALLS: events,
				SYNTH_CONFIG: config,
				KUBECONFIG: "/never",
				KUBERNETES_MASTER: "https://wrong.example.invalid",
				HTTP_PROXY: "http://proxy.example.invalid",
				https_proxy: "http://proxy.example.invalid",
				KUBECTL_KUBERC: "/never",
				HELM_KUBEAPISERVER: "https://wrong.example.invalid",
				HELM_DRIVER: "sql",
				HELM_KUBETOKEN: marker,
				HELM_KUBEASUSER: "wrong-user",
			},
		},
	);
	assert.equal(result.error, undefined);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/SYNTHETIC_PRIVATE_RUNNER_HISTORY|example\.invalid/u,
	);
	const trace = existsSync(events)
		? readFileSync(events, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
	for (const [step, path] of trace)
		if (step === "proxy") assert.equal(existsSync(path), false);
	assert.deepEqual(readdirSync(tmp), []);
	return {
		status: result.status,
		trace: trace.map(([step]) => step),
		error: result.stderr.trim(),
	};
}

test("the CLI preserves context, identity, exact metadata transport and the existing history grant order", (t) => {
	const result = run(t, "present");
	assert.equal(result.status, 0, JSON.stringify(result));
	assert.deepEqual(result.trace, [
		"config",
		"uid",
		"identity",
		"history",
		"binding-read",
		"binding-read",
		"role-read",
		"apply-admission",
		"probe",
		"proxy",
		"table",
		"patch-metadata",
		"helm-metadata",
		"apply-role",
		"role-read",
		"history",
		"grant",
		"history",
		"proxy-stopped",
	]);
	assert.deepEqual(run(t, "linked-config"), result);
});

test("empty inventories use the existing dry-run instead of reading Helm metadata", (t) => {
	const result = run(t, "empty");
	assert.equal(result.status, 0, JSON.stringify(result));
	assert.ok(result.trace.includes("empty-dry-run"));
	assert.ok(!result.trace.includes("helm-metadata"));
	assert.equal(result.trace.at(-1), "proxy-stopped");
});

test("bad target or identity never enters history setup", async (t) => {
	for (const scenario of [
		"wrong",
		"error-match",
		"blank-live",
		"blank",
		"space",
		"missing",
		"no-config",
		"extra",
		"other-command",
		"no-identity",
		"bad-endpoint",
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, scenario);
			assert.equal(result.status, 1, result.error);
			assert.ok(!result.trace.includes("history"));
			assert.ok(!result.trace.includes("proxy"));
			if (["wrong", "error-match", "blank-live"].includes(scenario))
				assert.deepEqual(result.trace, ["config", "uid"]);
			if (scenario === "no-identity")
				assert.deepEqual(result.trace, ["config", "uid", "identity"]);
		});
	}
});

test("response, request or source failures stop without replay or granting history access", async (t) => {
	for (const scenario of [
		"changed",
		"changed-ca",
		"proxy-crash",
		"redirect",
		"fallback",
		"partial",
		"full-object",
		"full-patch",
		"patch-unknown",
		"helm-error",
		"interrupt",
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, scenario);
			assert.equal(result.status, 1, result.error);
			assert.ok(!result.trace.includes("grant"));
			assert.ok(!result.trace.includes("invalid-http"));
			assert.ok(result.trace.filter((step) => step === "table").length <= 1);
			assert.ok(
				result.trace.filter((step) => step === "patch-metadata").length <= 1,
			);
			if (
				[
					"redirect",
					"fallback",
					"partial",
					"full-object",
					"full-patch",
					"patch-unknown",
					"helm-error",
					"interrupt",
				].includes(scenario)
			)
				assert.ok(result.trace.includes("table"));
			if (scenario === "interrupt")
				assert.equal(result.error, "RUNNER_INSTALL_INTERRUPTED");
			if (result.trace.includes("table"))
				assert.equal(result.trace.at(-1), "proxy-stopped");
		});
	}
});

test("terminal hangup follows the normal interruption and proxy cleanup path", async (t) => {
	for (const [scenario, lastOperation] of [
		["hangup-config", "config"],
		["hangup-opening", "proxy"],
		["hangup-patch", "patch-metadata"],
		["hangup-patch-reply", "patch-metadata"],
		["hangup-closing", "history"],
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, scenario);
			assert.equal(result.status, 1, JSON.stringify(result));
			assert.equal(result.error, "RUNNER_INSTALL_INTERRUPTED");
			if (scenario !== "hangup-config")
				assert.equal(result.trace.at(-1), "proxy-stopped");
			assert.equal(
				result.trace.filter((step) => step !== "proxy-stopped").at(-1),
				lastOperation,
			);
			assert.equal(
				result.trace.includes("grant"),
				scenario === "hangup-closing",
			);
		});
	}
});
