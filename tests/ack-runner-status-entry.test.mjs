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
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../deploy/ack/runners/install.ts", import.meta.url),
);
const uid = "bound-runner-fixture";
const context = "reviewed-context";
const server = "https://cluster.example.invalid:7443";
const marker = "SYNTHETIC_PRIVATE_RUNNER_VALUE";
const namespace = "agent-infra-runners";
const app = "arc-github-app";
const deployer = "production-deployer";
const tables = {
	"helm:arc-systems": "NAME\tNAMESPACE\ncontroller-fixture\tarc-systems\n",
	"helm:agent-infra-runners":
		"NAME\tNAMESPACE\nrunners-fixture\tagent-infra-runners\n",
	"objects:agent-infra-runners": "NAME\tREADY\nrunner-fixture\t1/1\n",
	"objects:arc-systems": "NAME\tREADY\ncontroller-fixture\t1/1\n",
};
const status = [
	"config",
	"uid",
	"identity",
	"uid",
	...Object.keys(tables),
	"keys:arc-github-app",
	"keys:production-deployer",
];

const display = (appKeys, deployerKeys) =>
	Object.values(tables).join("") +
	`agent-infra-runners/arc-github-app: ${appKeys}\nagent-infra-deployer/production-deployer: ${deployerKeys}\n`;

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
	const log = (step) => {
		appendFileSync(env.TRACE, step + "\n");
		if (operation === "kubectl") assert.equal(timeout, "--request-timeout=30s");
	};
	const send = (value) =>
		process.stdout.write(
			typeof value === "string" ? value : JSON.stringify(value),
		);
	const fail = () => {
		process.stderr.write(marker);
		process.exitCode = 19;
	};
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
			: send(tables["helm:" + command[2]]);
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
		return send(
			scenario === "wrong" ||
				(scenario === "rechecked-uid" && trace.includes("identity"))
				? "wrong"
				: uid + "\n",
		);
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
		return scenario === "objects"
			? fail()
			: send(tables["objects:" + command[1]]);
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
		const scope = name === app ? namespace : "agent-infra-deployer";
		assert.deepEqual(command.slice(0, -1), [
			"-n",
			scope,
			"get",
			"secret",
			name,
			"--ignore-not-found",
			"-o",
		]);
		assert.ok(
			command.at(-1).includes('eq .metadata.namespace "' + scope + '"'),
		);
		assert.ok(command.at(-1).includes("range $key, $_ := .data"));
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
	assert.fail("unexpected status command");
}

function run(
	t,
	scenario,
	options = (deployment) => ["--deployment-root", deployment],
) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "bound-runner-status-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const deployment = join(root, "deployment");
	const laneDirectory = join(deployment, "environments/prod");
	const bin = join(root, "bin");
	mkdirSync(bin);
	mkdirSync(laneDirectory, { recursive: true, mode: 0o700 });
	const paths = {
		CONFIG: join(root, "config"),
		CA: join(root, "authority"),
		LANE: join(laneDirectory, "lane.json"),
		TRACE: join(root, "trace"),
	};
	writeFileSync(paths.CONFIG, "synthetic", { mode: 0o600 });
	writeFileSync(paths.CA, "synthetic", { mode: 0o600 });
	writeFileSync(
		paths.LANE,
		JSON.stringify({
			environment: "prod",
			namespace: "agent-infra",
			release: "agent-infra",
			cluster: { kubeSystemUid: uid },
		}),
		{ mode: 0o600 },
	);
	const stubFile = `#!${process.execPath}
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
const [uid, context, server, marker, namespace, app, deployer, tables] = ${JSON.stringify([uid, context, server, marker, namespace, app, deployer, tables])};
(${stub.toString()})();
`;
	for (const tool of ["helm", "kubectl"])
		writeFileSync(join(bin, tool), stubFile, { mode: 0o700 });
	const result = spawnSync(
		process.execPath,
		[entry, "status", ...options(deployment)],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 25_000,
			env: {
				PATH: bin,
				HOME: root,
				TMPDIR: root,
				...paths,
				AGENT_INFRA_KUBECONFIG: paths.CONFIG,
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
		/SYNTHETIC_PRIVATE|example\.invalid|bound-runner-status-/u,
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
	assert.equal(result.stdout, display("a b", "a b"));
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
			const key = (s) => (s === "present" ? "a b" : s);
			assert.equal(result.stdout, display(key(appState), key(deployerState)));
		});
	}
});

test("status fails closed on wrong binding, ordinary transport failure, drift and cancellation", async (t) => {
	for (const [scenario, count, error] of [
		["wrong", 2, "RUNNER_INSTALL_CLUSTER_UNVERIFIED"],
		["anonymous", 3, "RUNNER_INSTALL_IDENTITY_UNVERIFIED"],
		["rechecked-uid", 4, "RUNNER_CLUSTER_UID_INVALID"],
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

test("malformed arguments to status stop without reading the cluster", async (t) => {
	for (const [name, options] of [
		["missing", () => []],
		[
			"duplicate",
			(root) => ["--deployment-root", root, "--deployment-root", root],
		],
		["unknown", (root) => ["--deployment-root", root, "--namespace=default"]],
		["positional", (root) => ["--deployment-root", root, "prod"]],
	]) {
		await t.test(name, (tt) => {
			const result = run(tt, "ok", options);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr.trim(), result.events],
				[1, "", "RUNNER_INSTALL_ARGUMENTS_INVALID", []],
			);
		});
	}
});
