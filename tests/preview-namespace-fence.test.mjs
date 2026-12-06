import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fencePreviewNamespace } from "../deploy/ack/preview-namespace-fence.ts";

function control(t, slot) {
	const work = mkdtempSync(join(tmpdir(), "preview-fence-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const repository = "AgoraIO-Extensions/agent-infra";
	const event = join(work, "event.json");
	writeFileSync(event, JSON.stringify({ inputs: { slot } }));
	const env = {
		GITHUB_EVENT_PATH: event,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "45",
		GITHUB_RUN_ATTEMPT: "1",
	};
	const namespace = "agent-infra-preview-" + slot;
	const target = {
		slot,
		namespace,
		uid: "live-uid",
		installationId: "install-id",
	};
	const metadata = {
		name: namespace,
		uid: target.uid,
		resourceVersion: "10",
		labels: {
			"agent-infra.agora.io/environment": slot,
			"agent-infra.agora.io/bootstrap-id": target.installationId,
			"agent-infra.agora.io/preview-status": "initializing",
		},
		annotations: {},
		finalizers: ["unrelated/finalizer"],
	};
	const patches = [];
	function kube(args) {
		assert.equal(args[1], "namespace");
		assert.equal(args[2], namespace);
		if (args[0] === "get") return JSON.stringify({ metadata });
		assert.equal(args[0], "patch");
		const patch = JSON.parse(args[args.indexOf("-p") + 1]);
		assert.deepEqual(patch.slice(0, 2), [
			{ op: "test", path: "/metadata/uid", value: metadata.uid },
			{
				op: "test",
				path: "/metadata/resourceVersion",
				value: metadata.resourceVersion,
			},
		]);
		patches.push(patch);
		for (const change of patch.slice(2)) {
			const key = change.path.slice("/metadata/".length);
			if (key.includes("/"))
				metadata.labels["agent-infra.agora.io/preview-status"] = change.value;
			else metadata[key] = change.value;
		}
		return "namespace/" + namespace;
	}
	const call = (action, overrides) =>
		fencePreviewNamespace(action, { ...target, ...overrides }, env, kube);
	return { call, metadata, patches };
}

test("p2 bootstrap hold and ready retain unrelated finalizers and fence the namespace UID", (t) => {
	const { call, metadata, patches } = control(t, "p2");
	call("hold");
	assert.deepEqual(metadata.finalizers, [
		"unrelated/finalizer",
		"agent-infra.agora.io/p2-bootstrap",
	]);
	assert.equal(
		metadata.annotations["agent-infra.agora.io/p2-bootstrap-attempt"],
		"45/1",
	);
	call("ready");
	assert.deepEqual(metadata.finalizers, ["unrelated/finalizer"]);
	assert.equal(metadata.labels["agent-infra.agora.io/preview-status"], "ready");
	assert.equal(patches.length, 2);
});

test("p5 closing refuses stale UIDs and foreign targets before a patch", (t) => {
	const { call, metadata, patches } = control(t, "p5");
	assert.throws(
		() => call("closing", { uid: "replaced-uid" }),
		/PREVIEW_NAMESPACE_FENCE_FAILED/,
	);
	assert.throws(
		() => call("closing", { namespace: "agent-infra" }),
		/PREVIEW_NAMESPACE_FENCE_FAILED/,
	);
	assert.throws(
		() => call("closing", { namespace: "agent-infra-preview-p2" }),
		/PREVIEW_NAMESPACE_FENCE_FAILED/,
	);
	assert.equal(patches.length, 0);
	call("closing");
	assert.equal(
		metadata.annotations["agent-infra.agora.io/p5-destroy-uid"],
		"live-uid",
	);
	assert.throws(() => call("hold"), /PREVIEW_NAMESPACE_FENCE_FAILED/);
});
