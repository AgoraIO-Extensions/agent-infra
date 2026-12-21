import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
	boundRunnerEvents,
	boundRunnerFixture,
	namespace,
	observer,
	repository,
	uid,
} from "./support/ack-runner-preview-input-fixture.mjs";

const client = new URL(
	"../deploy/ack/runners/history-install-client.ts",
	import.meta.url,
).href;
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

function run(t, scenario, operation = "status") {
	const { paths, env } = boundRunnerFixture(t, scenario);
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
			env,
		},
	);
	assert.ifError(result.error);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/SYNTHETIC_PRIVATE|private abort reason|example\.invalid|bound-runner-/u,
	);
	return { ...result, events: boundRunnerEvents(paths) };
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
