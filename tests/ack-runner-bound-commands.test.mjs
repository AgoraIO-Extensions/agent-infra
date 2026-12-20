import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

const client = new URL(
	"../deploy/ack/runners/history-install-client.ts",
	import.meta.url,
).href;
const uid = "bound-runner-fixture";
const context = "reviewed-context";
const server = "https://cluster.example.invalid:7443";
const marker = "SYNTHETIC_PRIVATE_RUNNER_VALUE";
const control = "agent-infra-preview-control";
const namespace = "agent-infra-runners";
const app = "arc-github-app";
const deployer = "production-deployer";
const observer = "p1-pi-checkpoint-readonly";
const repository = "ssh://git@git.example.invalid/ai/helm.git";
const desiredKey = "pi-checkpoint-readonly.json";
const base = ["config", "uid", "identity", "uid"];
const status = [
	...base,
	"helm:arc-systems",
	"helm:agent-infra-runners",
	"objects:agent-infra-runners",
	"objects:arc-systems",
	"keys:arc-github-app",
	"keys:production-deployer",
];

function stub() {
	const env = process.env;
	const scenario = env.SCENARIO;
	const operation = basename(process.argv[1]);
	const args = process.argv.slice(2);
	const trace = existsSync(env.TRACE) ? readFileSync(env.TRACE, "utf8") : "";
	const command =
		operation === "helm" ? args.slice(6) : args.slice(trace ? 7 : 3);
	const timeout = operation === "kubectl" ? args[2] : null;
	assert.deepEqual(args.slice(0, 2), ["--kubeconfig", env.CONFIG]);
	assert.deepEqual(
		args.filter((arg) => arg.startsWith("--request-timeout")),
		timeout ? [timeout] : [],
	);
	assert.equal(env.KUBECTL_KUBERC, "false");
	assert.equal(env.KUBECONFIG, undefined);
	assert.equal(env.HTTPS_PROXY, undefined);
	assert.equal(env.KUBE_CONTEXT, undefined);
	assert.equal(env.HELM_DRIVER, operation === "helm" ? "secret" : undefined);
	if (trace) {
		assert.deepEqual(args.slice(timeout ? 3 : 2, timeout ? 7 : 6), [
			timeout ? "--context" : "--kube-context",
			context,
			timeout ? "--server" : "--kube-apiserver",
			server,
		]);
	}
	const log = (step, next = "30s") => {
		appendFileSync(env.TRACE, step + "\n");
		if (operation === "kubectl")
			assert.equal(timeout, "--request-timeout=" + next);
	};
	const send = (value) =>
		process.stdout.write(
			typeof value === "string" ? value : JSON.stringify(value),
		);
	const fail = () => {
		process.stderr.write(marker);
		process.exitCode = 19;
	};
	const read = () => JSON.parse(readFileSync(0, "utf8"));
	if (!trace) {
		log("config");
		assert.deepEqual(command, ["config", "view", "--minify", "-o", "json"]);
		return send({
			apiVersion: "v1",
			kind: "Config",
			"current-context": context,
			contexts: [
				{ name: context, context: { cluster: "approved", user: "installer" } },
			],
			clusters: [
				{
					name: "approved",
					cluster: { server, "certificate-authority": "authority" },
				},
			],
			users: [{ name: "installer", user: {} }],
		});
	}
	if (operation === "helm") {
		log("helm:" + command[2]);
		assert.equal(command.length, 3);
		assert.deepEqual(command.slice(0, 2), ["list", "-n"]);
		assert.ok(["arc-systems", namespace].includes(command[2]));
		return scenario === "helm" && command[2] === namespace
			? fail()
			: send("NAME\tNAMESPACE\n");
	}
	if (command[0] === "auth") {
		log("identity");
		assert.deepEqual(command, ["auth", "whoami", "-o", "json"]);
		return send({
			apiVersion: "authentication.k8s.io/v1",
			kind: "SelfSubjectReview",
			status: {
				userInfo: {
					username: scenario === "anonymous" ? "system:anonymous" : "installer",
					groups: ["system:authenticated"],
				},
			},
		});
	}
	if (command[0] === "get") {
		log("uid");
		assert.deepEqual(command, [
			"get",
			"namespace",
			"kube-system",
			"-o",
			"jsonpath={.metadata.uid}",
		]);
		return send(scenario === "wrong" ? "wrong" : uid + "\n");
	}
	if (command[0] === "-n" && command.at(-1) === "wide") {
		log("objects:" + command[1]);
		assert.deepEqual(command.slice(2), [
			"get",
			command[1] === namespace
				? "autoscalingrunnersets,ephemeralrunners,pods"
				: "pods",
			"-o",
			"wide",
		]);
		return scenario === "objects" ? fail() : send("NAME\tREADY\n");
	}
	if (
		command[0] === "-n" &&
		command.includes("--ignore-not-found") &&
		command.at(-1).startsWith("go-template=")
	) {
		const name = command[4];
		log("keys:" + name);
		assert.ok(command.at(-1).includes('eq .metadata.name "' + name + '"'));
		assert.ok([app, deployer].includes(name));
		if (
			(scenario === "first-secret" && name === app) ||
			(scenario === "last-secret" && name === deployer)
		)
			return fail();
		if (scenario === "missing" && name === app) return send("");
		if (scenario === "duplicate" && name === app) return send("keys\na\na");
		if (scenario === "badkeys" && name === app)
			return send("keys\ninvalid key");
		if (
			(scenario === "first-ca" && name === app) ||
			(scenario === "last-ca" && name === deployer)
		)
			appendFileSync(env.CA, "changed");
		if (scenario === "last-lane" && name === deployer)
			appendFileSync(env.LANE, "changed");
		if (scenario === "last-config" && name === deployer)
			appendFileSync(env.CONFIG, "changed");
		if (scenario === "cancel" && name === deployer)
			return process.kill(process.ppid, "SIGTERM");
		return send("keys\nb\na");
	}
	if (command[0] === "create" && command[1] === "namespace") {
		log("draft");
		assert.deepEqual(command, [
			"create",
			"namespace",
			control,
			"--dry-run=client",
			"-o",
			"json",
		]);
		return send({
			apiVersion: "v1",
			kind: "Namespace",
			metadata: { name: control },
		});
	}
	if (command[0] === "apply") {
		if (command[2] === "--field-manager=preview-inputs-installer") {
			log("access");
			assert.ok(readFileSync(0, "utf8").includes("p1-input-source"));
		} else {
			log("namespace");
			assert.deepEqual(read(), {
				apiVersion: "v1",
				kind: "Namespace",
				metadata: { name: control },
			});
		}
		return send(marker);
	}
	if (command[0] === "-n" && command[4] === deployer) {
		log("repository", "20s");
		assert.ok(command.at(-1).includes("helm-deploy-key"));
		return send(
			[repository, marker, "synthetic known hosts"]
				.map((value) => Buffer.from(value).toString("base64"))
				.join("\n"),
		);
	}
	const store = existsSync(env.STORE)
		? JSON.parse(readFileSync(env.STORE, "utf8"))
		: {};
	if (command[0] === "-n") {
		const name = command[4];
		log("read:" + name, "20s");
		assert.deepEqual(command, [
			"-n",
			control,
			"get",
			"secret",
			name,
			"--ignore-not-found",
			"-o",
			"json",
		]);
		return send(store[name] ?? "");
	}
	assert.ok(["create", "replace"].includes(command[0]));
	const resource = read();
	const name = resource.metadata.name;
	log(command[0] + ":" + name, "20s");
	assert.deepEqual(command.slice(1), ["-f", "-", "-o", "json"]);
	if (command[0] === "replace")
		assert.equal(
			resource.metadata.resourceVersion,
			store[name].metadata.resourceVersion,
		);
	if (name === observer && resource.data?.[desiredKey]) {
		assert.equal(
			JSON.parse(Buffer.from(resource.data[desiredKey], "base64")).password,
			marker,
		);
		if (scenario === "observer-drift") appendFileSync(env.OBSERVER, " ");
	}
	if (name === "p1-input-source")
		assert.equal(
			Buffer.from(resource.data["helm-deploy-key"], "base64").toString(),
			marker,
		);
	resource.metadata.uid = "11111111-2222-3333-4444-555555555555";
	resource.metadata.resourceVersion = String(
		Number(resource.metadata.resourceVersion ?? "0") + 1,
	);
	store[name] = resource;
	writeFileSync(env.STORE, JSON.stringify(store), { mode: 0o600 });
	return scenario === "unknown-write" ? fail() : send(resource);
}

function run(t, scenario, operation = "status") {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "bound-runner-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "bin");
	mkdirSync(bin);
	const paths = Object.fromEntries(
		["CONFIG", "CA", "LANE", "TRACE", "STORE", "OBSERVER"].map((name) => [
			name,
			join(root, name === "CA" ? "authority" : name.toLowerCase()),
		]),
	);
	for (const name of ["CONFIG", "CA", "LANE"])
		writeFileSync(paths[name], "synthetic", { mode: 0o600 });
	writeFileSync(
		paths.OBSERVER,
		JSON.stringify({
			schemaVersion: 1,
			host: "agent-infra-postgres.agent-infra-preview-p1.svc",
			port: 5432,
			database: "postgres",
			user: "observer",
			password: marker,
			caCertificate: "fixture",
		}),
		{ mode: 0o600 },
	);
	if (scenario === "existing-observer") {
		writeFileSync(
			paths.STORE,
			JSON.stringify({
				[observer]: {
					apiVersion: "v1",
					kind: "Secret",
					type: "Opaque",
					metadata: {
						name: observer,
						namespace: control,
						labels: { "agent-infra.agora.io/preview-input": observer },
						uid: "11111111-2222-3333-4444-555555555555",
						resourceVersion: "42",
					},
					data: { [desiredKey]: Buffer.from(marker).toString("base64") },
				},
			}),
			{ mode: 0o600 },
		);
	}
	const script = `#!${process.execPath}
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const [uid,context,server,marker,control,namespace,app,deployer,observer,repository,desiredKey] = ${JSON.stringify([uid, context, server, marker, control, namespace, app, deployer, observer, repository, desiredKey])};
(${stub.toString()})();
`;
	for (const name of ["kubectl", "helm"])
		writeFileSync(join(bin, name), script, { mode: 0o700 });
	const entry = `
import assert from "node:assert/strict";
import { historyInstallClient, protectedSource } from ${JSON.stringify(client)};
const abort = new AbortController();
process.on("SIGTERM", () => abort.abort(new Error("private abort reason")));
const {CONFIG,LANE,OBSERVER} = process.env;
const guard = [CONFIG, LANE].map(file => protectedSource(file, "RUNNER_INSTALL_SOURCE_CHANGED"));
const io = await historyInstallClient(CONFIG, process.env, abort.signal, () => guard.forEach(source => source.requireUnchanged()));
try {
	const expected = ${JSON.stringify(uid)};
	const target = await io.kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]);
	assert(target.status === 0 && target.stdout.trim() === expected, "RUNNER_INSTALL_CLUSTER_UNVERIFIED");
	const who = await io.kubectl(["auth", "whoami", "-o", "json"]);
	const name = JSON.parse(who.stdout).status.userInfo.username;
	assert(who.status === 0 && name && name !== "system:anonymous", "RUNNER_INSTALL_IDENTITY_UNVERIFIED");
	const operation = ${JSON.stringify(operation)};
	if(operation==="status") console.log(JSON.stringify(await io.readStatus(expected)));
	else if(operation==="history-list") await io.helm(["list","-n","arc-systems"],{HELM_DRIVER:"secret"});
	else await io.installPreviewInputs({slot:"p1",kubeSystemUid:expected,repository:${JSON.stringify(repository)}},
		operation==="observer-update"?{kind:operation,file:OBSERVER}:{kind:operation});
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
} finally { await io.close(); }
`;
	const result = spawnSync(
		process.execPath,
		["--input-type=module", "--eval", entry],
		{
			encoding: "utf8",
			timeout: 25_000,
			env: {
				PATH: bin,
				HOME: root,
				TMPDIR: root,
				...paths,
				SCENARIO: scenario,
				KUBECONFIG: "/decoy",
				KUBE_CONTEXT: "other",
				HTTPS_PROXY: "https://forbidden.invalid",
				HELM_DRIVER: "sql",
			},
		},
	);
	assert.ifError(result.error);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/SYNTHETIC_PRIVATE|private abort reason|example\.invalid|bound-runner-/u,
	);
	const events = existsSync(paths.TRACE)
		? readFileSync(paths.TRACE, "utf8").trim().split("\n")
		: [];
	return { ...result, events };
}

test("bound status preserves the two lists and only the approved Secret key states", (t) => {
	const result = run(t, "ok");
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.events, status);
	const output = JSON.parse(result.stdout);
	assert.deepEqual(
		output.releases.map((row) => row.namespace),
		["arc-systems", namespace],
	);
	assert.deepEqual(
		output.objects.map((row) => row.namespace),
		[namespace, "arc-systems"],
	);
	assert.deepEqual(
		output.secrets.map((row) => row.keys),
		[
			["a", "b"],
			["a", "b"],
		],
	);
});

test("normal Secret lookup outcomes stay distinct without exposing raw diagnostics", async (t) => {
	for (const [scenario, appState, deployerState] of [
		["missing", "missing", "present"],
		["first-secret", "unknown", "present"],
		["last-secret", "present", "unknown"],
		["duplicate", "unknown", "present"],
		["badkeys", "unknown", "present"],
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, scenario);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			assert.deepEqual(result.events, status);
			const [appSecret, deployerSecret] = JSON.parse(result.stdout).secrets;
			for (const [state, secret] of [
				[appState, appSecret],
				[deployerState, deployerSecret],
			]) {
				assert.equal(secret.state, state);
				assert.deepEqual(
					secret.keys,
					state === "present" ? ["a", "b"] : undefined,
				);
			}
		});
	}
});

test("status fails closed on wrong binding, ordinary transport failure, drift and cancellation", async (t) => {
	for (const [scenario, count, error] of [
		["wrong", 2, "RUNNER_INSTALL_CLUSTER_UNVERIFIED"],
		["anonymous", 3, "RUNNER_INSTALL_IDENTITY_UNVERIFIED"],
		["helm", 6, "RUNNER_STATUS_HELM_FAILED"],
		["objects", 7, "RUNNER_STATUS_OBJECTS_FAILED"],
		["first-ca", 9, "RUNNER_INSTALL_SOURCE_CHANGED"],
		["last-ca", 10, "RUNNER_INSTALL_SOURCE_CHANGED"],
		["last-lane", 10, "RUNNER_INSTALL_SOURCE_CHANGED"],
		["last-config", 10, "RUNNER_INSTALL_SOURCE_CHANGED"],
		["cancel", 10, "RUNNER_INSTALL_INTERRUPTED"],
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, scenario);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr.trim(), result.events],
				[1, "", error, status.slice(0, count)],
			);
		});
	}
});

test("the production history Helm adapter still rejects list", (t) => {
	const result = run(t, "ok", "history-list");
	assert.deepEqual(
		[result.status, result.stdout, result.stderr.trim(), result.events],
		[1, "", "RUNNER_INSTALL_HELM_METADATA_INVALID", base.slice(0, 3)],
	);
});

test("the bound p1 input operations preserve their timeouts, stdin and readback sequence", async (t) => {
	for (const [operation, scenario, expected] of [
		[
			"repository",
			"ok",
			[
				"draft",
				"namespace",
				"repository",
				"read:p1-input-source",
				"read:p1-deploy-input",
				"create:p1-input-source",
				"create:p1-deploy-input",
				"read:p1-input-source",
				"read:p1-deploy-input",
				"access",
			],
		],
		[
			"observer-update",
			"ok",
			["read:" + observer, "create:" + observer, "read:" + observer],
		],
		[
			"observer-clear",
			"existing-observer",
			["read:" + observer, "replace:" + observer, "read:" + observer],
		],
		["observer-clear", "ok", ["read:" + observer]],
	]) {
		await t.test(operation + " " + scenario, (t) => {
			const result = run(t, scenario, operation);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr, result.events],
				[0, "", "", [...base, ...expected]],
			);
		});
	}
});

test("bound p1 input never retries a write with an unknown result and rejects observer drift", async (t) => {
	for (const [scenario, code] of [
		["unknown-write", "PREVIEW_INPUT_PROVISION_FAILED"],
		["observer-drift", "RUNNER_INSTALL_SOURCE_CHANGED"],
	]) {
		await t.test(scenario, (t) => {
			const result = run(t, scenario, "observer-update");
			assert.deepEqual(
				[result.status, result.stdout, result.stderr.trim(), result.events],
				[1, "", code, [...base, "read:" + observer, "create:" + observer]],
			);
		});
	}
});
