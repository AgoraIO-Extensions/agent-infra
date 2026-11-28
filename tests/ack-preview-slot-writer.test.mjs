import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateSlot } from "../deploy/ack/preview-slot-writer.ts";

const ns = "agent-infra-preview-p1";
const old = { branch: "topic/existing", sourceSha: "1".repeat(40) };
const next = { branch: "topic/new", sourceSha: "2".repeat(40) };
function fixture(t, history, values) {
	const dir = mkdtempSync(join(tmpdir(), "preview-slot-writer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const releaseFile = join(dir, "release.json");
	writeFileSync(
		releaseFile,
		JSON.stringify({
			source: {
				repository: "AgoraIO-Extensions/agent-infra",
				branch: next.branch,
				sha: next.sourceSha,
			},
		}),
	);
	const actions = [];
	let stored;
	const env = {
		AGENT_INFRA_KUBECONFIG: "configured",
		AGENT_INFRA_RELEASE_FILE: releaseFile,
	};
	const execute = (tool, args, input) => {
		assert.deepEqual(args.slice(0, 2), ["--kubeconfig", "configured"]);
		actions.push([tool, ...args.slice(2)]);
		if (tool === "helm" && args.includes("history"))
			return JSON.stringify(history);
		if (tool === "helm" && args.includes("values")) {
			const revision = args[args.indexOf("--revision") + 1];
			if (!values[revision]) throw new Error("private raw error or secret");
			return JSON.stringify(values[revision]);
		}
		if (tool === "kubectl" && args.includes("get")) return "12";
		if (tool === "kubectl" && args.includes("patch")) {
			assert.ok(args.includes("preview-slot-status") && args.includes(ns));
			assert.ok(args.includes("--patch-file") && args.includes("/dev/stdin"));
			stored = JSON.parse(input);
			return "12";
		}
		throw new Error("unexpected command");
	};
	return {
		releaseFile,
		actions,
		get stored() {
			return stored;
		},
		run: (phase, version) =>
			updateSlot(phase, ns, "agent-infra", env, execute, version),
	};
}
test("p1 Helm values come from the reviewed release and reject missing source or a fork", (t) => {
	const f = fixture(t, [], {});
	assert.deepEqual(f.run("values"), { previewSlot: next });
	for (const source of [
		{ repository: "other/fork", branch: next.branch, sha: next.sourceSha },
		{ repository: "AgoraIO-Extensions/agent-infra", sha: next.sourceSha },
	]) {
		writeFileSync(f.releaseFile, JSON.stringify({ source }));
		assert.throws(() => f.run("values"), /PREVIEW_/);
	}
	assert.deepEqual(f.actions, []);
});
test("before mutation the deployed receipt is invalidated, reconciliation adopts the actual rollback revision", (t) => {
	const f = fixture(
		t,
		[
			{ revision: 7, status: "superseded" },
			{ revision: 8, status: "failed" },
			{ revision: 9, status: "deployed" },
		],
		{ 9: { previewSlot: old } },
	);
	f.run("changing");
	assert.deepEqual(f.stored, { data: null, stringData: { state: "changing" } });
	f.run("reconcile", "11");
	assert.deepEqual(f.stored, {
		metadata: { resourceVersion: "11" },
		data: null,
		stringData: { state: "deployed", ...old, revision: "9" },
	});
});
test("failed latest attempt can leave an older deployed revision, but pending, bootstrap and unreadable history cannot establish one", (t) => {
	const ok = fixture(
		t,
		[
			{ revision: 6, status: "deployed" },
			{ revision: 7, status: "failed" },
		],
		{ 6: { previewSlot: old } },
	);
	ok.run("reconcile");
	assert.equal(ok.stored.stringData.revision, "6");
	for (const [history, values] of [
		[
			[
				{ revision: 6, status: "deployed" },
				{ revision: 7, status: "pending-upgrade" },
			],
			{ 6: { previewSlot: old } },
		],
		[
			[{ revision: 1, status: "deployed" }],
			{ 1: { bootstrap: { databaseOnly: true }, previewSlot: next } },
		],
		[
			[
				{ revision: 6, status: "deployed" },
				{ revision: 7, status: "deployed" },
			],
			{},
		],
		[[{ revision: 7, status: "failed" }], {}],
		[[{ revision: 3, status: "deployed" }], { 3: {} }],
		[[{ revision: 3, status: "deployed" }], {}],
	]) {
		const f = fixture(t, history, values);
		f.run("changing");
		assert.throws(() => f.run("reconcile"), /PREVIEW_/);
		assert.equal(f.stored.stringData.state, "changing");
	}
});
test("writer refuses any other namespace before calling a client", () => {
	assert.throws(
		() =>
			updateSlot(
				"changing",
				"agent-infra",
				"agent-infra",
				{ AGENT_INFRA_KUBECONFIG: "configured" },
				() => assert.fail(),
			),
		/PREVIEW_/,
	);
});
