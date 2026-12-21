import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	boundRunnerEvents,
	boundRunnerFixture,
	desiredKey,
	marker,
	observer,
	repository,
} from "./support/ack-runner-preview-input-fixture.mjs";

const entry = fileURLToPath(
	new URL("../deploy/ack/runners/install.ts", import.meta.url),
);
const initial = ["config", "uid", "identity", "uid"];
const projection = [...initial, "draft", "namespace", "repository"];
const installed = [
	...projection,
	"read:p1-input-source",
	"read:p1-deploy-input",
	"create:p1-input-source",
	"create:p1-deploy-input",
	"read:p1-input-source",
	"read:p1-deploy-input",
	"access",
];

function execute(t, operation, scenario = "ok") {
	const { root, bin, deploymentRoot, paths, env } = boundRunnerFixture(
		t,
		scenario,
		true,
	);
	const origin = join(root, ".git", "config");
	const repositoryMode = operation === "repository";
	if (repositoryMode) {
		const git = (...args) =>
			execFileSync("git", ["-C", root, ...args], {
				env: {
					PATH: process.env.PATH,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
				stdio: "ignore",
			});
		git("init", "-q");
		git(
			"config",
			"remote.origin.url",
			scenario === "unapproved-origin"
				? "file:///synthetic-static-decoy"
				: scenario === "scp"
					? "git@git.example.invalid:ai/helm.git"
					: repository,
		);
	}
	const environment = {
		...env,
		PATH: repositoryMode ? bin + ":" + process.env.PATH : bin,
		AGENT_INFRA_KUBECONFIG: paths.CONFIG,
		ORIGIN: origin,
		...(operation === "observer-update" || operation === "conflict"
			? { P1_PI_CHECKPOINT_READONLY_FILE: paths.OBSERVER }
			: {}),
		...(operation === "observer-clear" || operation === "conflict"
			? { P1_PI_CHECKPOINT_READONLY_CLEAR: "1" }
			: {}),
		...(operation === "bad-clear"
			? { P1_PI_CHECKPOINT_READONLY_CLEAR: "true" }
			: {}),
	};
	const result = spawnSync(
		process.execPath,
		[entry, "preview-inputs", "--deployment-root", deploymentRoot],
		{
			env: environment,
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/SYNTHETIC_PRIVATE|example\.invalid|bound-runner-/u,
	);
	const store = existsSync(paths.STORE)
		? JSON.parse(readFileSync(paths.STORE, "utf8"))
		: {};
	return { ...result, events: boundRunnerEvents(paths), store };
}

test("preview-inputs projects only the selected SSH fields before granting named access", async (t) => {
	for (const scenario of ["ok", "scp"]) {
		await t.test(scenario, (t) => {
			const result = execute(t, "repository", scenario);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr],
				[0, "", ""],
			);
			assert.deepEqual(result.events, installed);
			const data = result.store["p1-input-source"].data;
			assert.deepEqual(Object.keys(data), [
				"helm-repository",
				"helm-deploy-key",
				"known-hosts",
			]);
			assert.equal(
				Buffer.from(data["helm-repository"], "base64").toString(),
				repository,
			);
			assert.equal(
				Buffer.from(data["helm-deploy-key"], "base64").toString(),
				marker,
			);
			assert.equal(result.store["p1-deploy-input"].data, undefined);
		});
	}
});

for (const [operation, scenario, steps] of [
	["observer-update", "ok", ["read", "create", "read"]],
	["observer-clear", "existing-observer", ["read", "replace", "read"]],
	["observer-clear", "ok", ["read"]],
]) {
	test(
		operation + " " + scenario + " uses the isolated observer path without Git",
		(t) => {
			const result = execute(t, operation, scenario);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr],
				[0, "", ""],
			);
			assert.deepEqual(result.events, [
				...initial,
				...steps.map((step) => step + ":" + observer),
			]);
			const data = result.store[observer]?.data;
			if (operation === "observer-update")
				assert.equal(
					JSON.parse(Buffer.from(data[desiredKey], "base64")).password,
					marker,
				);
			else if (scenario === "existing-observer") assert.deepEqual(data, {});
			else assert.equal(result.store[observer], undefined);
		},
	);
}

for (const [operation, scenario, error, events] of [
	["repository", "unapproved-origin", "RUNNER_INSTALL_REPOSITORY_INVALID", []],
	[
		"repository",
		"wrong-repository",
		"PREVIEW_INPUT_PROVISION_FAILED",
		projection,
	],
	["repository", "origin-drift", "RUNNER_INSTALL_SOURCE_CHANGED", projection],
	[
		"repository",
		"wrong",
		"RUNNER_INSTALL_CLUSTER_UNVERIFIED",
		initial.slice(0, 2),
	],
	[
		"repository",
		"anonymous",
		"RUNNER_INSTALL_IDENTITY_UNVERIFIED",
		initial.slice(0, 3),
	],
	[
		"observer-update",
		"unknown-write",
		"PREVIEW_INPUT_PROVISION_FAILED",
		[...initial, "read:" + observer, "create:" + observer],
	],
	[
		"observer-update",
		"observer-drift",
		"RUNNER_INSTALL_SOURCE_CHANGED",
		[...initial, "read:" + observer, "create:" + observer],
	],
	[
		"observer-update",
		"observer-cancel",
		"RUNNER_INSTALL_INTERRUPTED",
		[...initial, "read:" + observer, "create:" + observer],
	],
	["conflict", "ok", "RUNNER_INSTALL_ARGUMENTS_INVALID", []],
	["bad-clear", "ok", "RUNNER_INSTALL_ARGUMENTS_INVALID", []],
]) {
	test(
		"preview-inputs rejects " + (scenario === "ok" ? operation : scenario),
		(t) => {
			const result = execute(t, operation, scenario);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr.trim(), result.events],
				[1, "", error, events],
			);
			assert.ok(!result.events.includes("access"));
		},
	);
}
