import assert from "node:assert/strict";
import {
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { installPreviewDeployFromDeployment } from "../deploy/ack/runners/preview-deploy-installation.ts";
import {
	host,
	issuer,
	kindNames,
	paths,
	previewDeployFixture,
	registry,
	storageClassName,
} from "./support/ack-runner-preview-deploy-fixture.mjs";

test("invalid deployment selection stops before any bound installation call", async () => {
	const fail = () => assert.fail("unexpected call");
	await assert.rejects(
		installPreviewDeployFromDeployment(
			{ deploymentRoot: "relative" },
			{
				signal: new AbortController().signal,
				protectedSource: fail,
				requireUnchanged: fail,
				kubectl: fail,
			},
		),
		{ message: "RUNNER_PREVIEW_DEPLOY_INSTALLATION_INPUT_INVALID" },
	);
});

test("the selected p1 materials reach both policies, five probes, six Helm objects and final grants", async (t) => {
	const h = previewDeployFixture(t);
	const temporary = process.env.TMPDIR;
	const scratch = join(h.root, "installer-tmp");
	mkdirSync(scratch, { mode: 0o700 });
	process.env.TMPDIR = scratch;
	t.after(() => {
		if (temporary === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = temporary;
	});
	await installPreviewDeployFromDeployment(h.selection, h.io);
	assert.deepEqual(readdirSync(scratch), []);
	assert.deepEqual(
		h.chosen,
		paths.map((path) => join(h.selection.deploymentRoot, path)),
	);
	assert.deepEqual(h.trace.slice(0, 7), [
		"uid",
		"admission",
		"namespace",
		"creator",
		"clusterIP",
		"nodePort",
		"receipt",
	]);
	assert.deepEqual(h.trace.slice(-2), ["roles", "binding"]);
	assert.deepEqual(
		h.trace
			.filter((step) => step.startsWith("create:"))
			.map((step) => step.slice(7))
			.sort(),
		[...kindNames].sort(),
	);
	for (const kind of kindNames) {
		const create = h.trace.indexOf("create:" + kind);
		assert.equal(h.trace[create - 1], "get:" + kind);
		assert.equal(h.trace[create + 1], "get:" + kind);
	}
	const [admission] = h.applied;
	const rendered = JSON.stringify(admission);
	for (const value of [host, registry, issuer, storageClassName])
		assert(rendered.includes(value));
	assert(!rendered.includes("production.fixture.invalid"));
	assert.deepEqual(
		h.applied.slice(1).map((items) => items.map((item) => item.kind)),
		[["ClusterRole", "ClusterRole"], ["ClusterRoleBinding"]],
	);
});

for (const [label, index, change] of [
	[
		"p1 belongs to a different cluster",
		1,
		(h) => {
			h.slot.cluster.kubeSystemUid = "other";
			return h.slot;
		},
	],
	[
		"lane names another slot",
		1,
		(h) => {
			h.slot.namespace = "agent-infra-preview-p2";
			return h.slot;
		},
	],
	[
		"certificate declares a production host",
		1,
		(h) => {
			h.slot.productionHosts.push(host);
			return h.slot;
		},
	],
	[
		"URL differs from the p1 certificate",
		2,
		(h) => {
			h.overlay.publicOrigin = "https://other.invalid";
			return h.overlay;
		},
	],
	[
		"certificate covers another lane",
		2,
		(h) => {
			h.overlay.certificates[0].dnsNames = ["p2.preview.fixture.invalid"];
			return h.overlay;
		},
	],
	[
		"certificate names disagree",
		2,
		(h) => {
			h.overlay.certificates[0].secretName = "another-name";
			return h.overlay;
		},
	],
	[
		"registry prefix is scoped to a different slot",
		1,
		(h) => {
			h.slot.images.releasePullPrefix = registry + "/preview/p2";
			return h.slot;
		},
	],
	[
		"registry is the public publication source",
		1,
		(h) => {
			h.slot.images = { pullPrefix: "ghcr.io/agoraio-extensions/agent-infra" };
			return h.slot;
		},
	],
	["no worker storage class is configured", 3, () => ({})],
	[
		"worker storage class is malformed",
		3,
		() => ({ storageClassName: "not a class" }),
	],
]) {
	test(label + " fails before the first cluster request", async (t) => {
		const h = previewDeployFixture(t);
		h.put(paths[index], change(h));
		await assert.rejects(
			installPreviewDeployFromDeployment(h.selection, h.io),
			{
				message: "RUNNER_PREVIEW_DEPLOY_INSTALLATION_INPUT_INVALID",
			},
		);
		assert.deepEqual(h.trace, []);
	});
}

test("required p1 files and the explicitly approved chart cannot be replaced by symlink or another commit", async (t) => {
	const h = previewDeployFixture(t);
	const path = join(h.selection.deploymentRoot, paths[2]);
	const renamed = path + ".other";
	renameSync(path, renamed);
	symlinkSync(renamed, path);
	await assert.rejects(installPreviewDeployFromDeployment(h.selection, h.io), {
		message: "RUNNER_PREVIEW_DEPLOY_INSTALLATION_INPUT_INVALID",
	});
	rmSync(path);
	renameSync(renamed, path);
	h.selection.env.AGENT_INFRA_PREVIEW_EXECUTOR_SHA = "a".repeat(40);
	await assert.rejects(installPreviewDeployFromDeployment(h.selection, h.io), {
		message: "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID",
	});
	assert.deepEqual(h.trace, []);
});

for (const [mode, error] of [
	["wrong-live-uid", "CLUSTER_UID_INVALID"],
	["swap-values", "SOURCE_INVALID"],
	["capacity-drift", "SOURCE_INVALID"],
	["target-drift", "SOURCE_INVALID"],
	["unknown-platform", "PLATFORM_FAILED"],
	["failed-platform", "PLATFORM_FAILED"],
	["cancel-platform", "INTERRUPTED"],
]) {
	test(
		mode + " stops at the failing step without replay or raw diagnostics",
		async (t) => {
			const h = previewDeployFixture(t, mode);
			await assert.rejects(
				installPreviewDeployFromDeployment(h.selection, h.io),
				{ message: "RUNNER_PREVIEW_DEPLOY_" + error },
			);
			if (mode === "wrong-live-uid") assert.deepEqual(h.trace, ["uid"]);
			else if (mode === "swap-values")
				assert.deepEqual(h.trace, ["uid", "admission"]);
			else {
				assert.equal(
					h.trace.filter((step) => step.startsWith("create:")).length,
					1,
				);
				assert.equal(h.stored.size, 1);
				assert(h.trace.at(-1).startsWith("create:"));
			}
			assert(!h.trace.includes("roles") && !h.trace.includes("binding"));
		},
	);
}
