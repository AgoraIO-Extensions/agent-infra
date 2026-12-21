import assert from "node:assert/strict";
import { chmodSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { installRunnerSecretsFromDeployment } from "../deploy/ack/runners/secret-installation.ts";
import {
	acceptance,
	baseline,
	bound,
	file,
	lane,
	manifest,
	privateText,
	repository,
} from "./support/ack-runner-secret-installation-fixture.mjs";

test("refuses an unselected deployment before reading source or calling the cluster", async () => {
	const unavailable = () => assert.fail("unexpected source or cluster access");
	await assert.rejects(
		installRunnerSecretsFromDeployment(
			{ deploymentRoot: "relative" },
			{
				signal: new AbortController().signal,
				protectedSource: unavailable,
				requireUnchanged: unavailable,
				kubectl: unavailable,
				request: unavailable,
			},
		),
		{ message: "RUNNER_SECRET_INSTALLATION_INPUT_INVALID" },
	);
});

for (const optional of [undefined, "", "present"]) {
	test(`composes selected sources and the real install steps with optional JSON ${JSON.stringify(optional)}`, async (t) => {
		const h = bound(t, { existing: optional === "" });
		if (optional !== "present") h.input.acceptanceJson = optional;
		assert.equal(
			await installRunnerSecretsFromDeployment(h.input, h.io),
			undefined,
		);
		assert.deepEqual(h.chosen, [h.lanePath, h.clusterPath]);
		assert.deepEqual(
			h.trace,
			optional === ""
				? baseline.filter((step) => step !== "log-create")
				: baseline,
		);
		assert.deepEqual(h.writes.get("app-secret"), {
			github_app_id: "23",
			github_app_installation_id: "41",
			github_app_private_key: privateText + "-app\n",
		});
		assert.deepEqual(h.writes.get("deployer-secret"), {
			"helm-repository": repository,
			"helm-deploy-key": privateText + "-deployer\n",
			"known-hosts": "deployment.fixture.invalid " + privateText + "\n",
			...(optional === "present" && { "acceptance.json": acceptance }),
		});
	});
}

for (const [mode, facts, stop, message] of [
	["wrong UID", { wrongUid: true }, ["uid"], "RUNNER_CLUSTER_UID_INVALID"],
	[
		"wrong endpoints",
		{ wrongAddress: true },
		baseline.slice(0, 3),
		"RUNNER_SECRET_CLUSTER_PREPARE_FAILED",
	],
	[
		"unknown cluster apply",
		{ unknown: "cluster" },
		baseline.slice(0, 4),
		"RUNNER_SECRET_CLUSTER_PREPARE_FAILED",
	],
	[
		"invalid inventory",
		{ invalidInventory: true },
		[...baseline.slice(0, 9), "log-withdraw-readiness", "log-withdraw-binding"],
		"RUNNER_SECRET_LOG_PREPARE_FAILED",
	],
	[
		"unexpected log denial",
		{ fail: "log-denial" },
		[...baseline.slice(0, 8), "log-withdraw-readiness", "log-withdraw-binding"],
		"RUNNER_SECRET_LOG_PREPARE_FAILED",
	],
	[
		"unknown app apply",
		{ unknown: "app-secret" },
		baseline.slice(0, -1),
		"RUNNER_SECRET_APP_APPLY_FAILED",
	],
	[
		"wrong app response",
		{ wrongReceipt: "app-secret" },
		baseline.slice(0, -1),
		"RUNNER_SECRET_APP_APPLY_FAILED",
	],
	[
		"unknown deployer apply",
		{ unknown: "deployer-secret" },
		baseline,
		"RUNNER_SECRET_DEPLOYER_APPLY_FAILED",
	],
]) {
	test(
		mode +
			" stops at the failing step without repeating a write or exposing material",
		async (t) => {
			const h = bound(t, facts);
			await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
				message,
			});
			assert.deepEqual(h.trace, stop);
		},
	);
}

for (const [label, mutate] of [
	[
		"repository address",
		(h) => {
			h.input.repository =
				"ssh://git@deployment.fixture.invalid/other/project.git";
		},
	],
	[
		"optional JSON",
		(h) => file(h.input.acceptanceJson, "invalid " + privateText),
	],
	[
		"GitHub App JSON",
		(h) =>
			file(h.input.githubAppJson, Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d])),
	],
	["deployment key permissions", (h) => chmodSync(h.input.deployerKey, 0o644)],
	[
		"linked known_hosts",
		(h) => {
			h.input.knownHosts = join(h.dir, "alias");
			symlinkSync("known_hosts", h.input.knownHosts);
		},
	],
]) {
	test(
		"invalid " + label + " prevents even the cluster preparation",
		async (t) => {
			const h = bound(t);
			mutate(h);
			await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
				message: "RUNNER_SECRET_MATERIAL_INVALID",
			});
			assert.deepEqual(h.trace, ["uid"]);
		},
	);
}

for (const [label, boundary, mutate] of [
	[
		"lane",
		"uid",
		({ lanePath }) => file(lanePath, JSON.stringify({ ...lane, unused: true })),
	],
	[
		"manifest",
		"endpoints",
		({ clusterPath }) => file(clusterPath, manifest + "\n"),
	],
	[
		"material",
		"log-inventory",
		({ input }) => file(input.deployerKey, privateText + "-replaced"),
	],
	[
		"material before the second write",
		"app-secret",
		({ input }) => chmodSync(input.knownHosts, 0o600),
	],
	[
		"cancellation",
		"log-validate",
		({ controller }) => controller.abort(new Error(privateText)),
	],
]) {
	test(
		label + " stops subsequent operations and suppresses raw results",
		async (t) => {
			const h = bound(t, {
				onStep: (state) => {
					if (state.step === boundary) mutate(state);
				},
			});
			const message =
				label === "cancellation"
					? "RUNNER_SECRET_INSTALLATION_INTERRUPTED"
					: "RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED";
			await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
				message,
			});
			assert.deepEqual(
				h.trace,
				baseline.slice(0, baseline.indexOf(boundary) + 1),
			);
		},
	);
}

test("rejects a deployment manifest symlink before bound commands", async (t) => {
	const h = bound(t);
	rmSync(h.clusterPath);
	symlinkSync(file(join(h.dir, "elsewhere.yaml"), manifest), h.clusterPath);
	await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
		message: "RUNNER_SECRET_INSTALLATION_INPUT_INVALID",
	});
	assert.deepEqual(h.trace, []);
});

test("a transient failure of the bound target check prevents the second Secret write", async (t) => {
	let changed = false;
	const h = bound(t, {
		onStep: ({ step }) => {
			changed = step === "app-secret";
		},
		requireUnchanged() {
			if (!changed) return;
			changed = false;
			throw new Error(privateText);
		},
	});
	await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
		message: "RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED",
	});
	assert.deepEqual(h.trace, baseline.slice(0, -1));
	assert.deepEqual([...h.writes.keys()], ["app-secret"]);
});
