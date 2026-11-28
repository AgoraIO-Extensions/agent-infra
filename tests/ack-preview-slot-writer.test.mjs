import assert from "node:assert/strict";
import {
	mkdtempSync,
	rmSync,
	writeFileSync,
	readFileSync,
	statSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateSlot } from "../deploy/ack/preview-slot-writer.ts";

const ns = "agent-infra-preview-p1";
const repository = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
const old = {
	branch: "topic/existing",
	sourceSha: "1".repeat(40),
	runId: "21",
	attempt: "1",
};
const next = {
	branch: "topic/new",
	sourceSha: "2".repeat(40),
	runId: "43",
	attempt: "2",
};
function fixture(t, history, values) {
	const dir = mkdtempSync(join(tmpdir(), "preview-slot-writer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const releaseFile = join(dir, "release.json");
	const eventFile = join(dir, "event.json");
	writeFileSync(
		releaseFile,
		JSON.stringify({
			source: { repository, branch: next.branch, sha: next.sourceSha },
		}),
	);
	writeFileSync(
		eventFile,
		JSON.stringify({
			inputs: { branch: next.branch, source_sha: next.sourceSha },
		}),
	);
	const actions = [];
	const env = {
		AGENT_INFRA_KUBECONFIG: "configured",
		AGENT_INFRA_PREVIEW_NAMESPACE_UID: "first-slot",
		AGENT_INFRA_RELEASE_FILE: releaseFile,
		GITHUB_EVENT_PATH: eventFile,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main`,
		GITHUB_RUN_ID: next.runId,
		GITHUB_RUN_ATTEMPT: next.attempt,
	};
	let version = 11;
	let namespaceUid = "first-slot";
	let patchPath;
	let marker = { state: "initializing" };
	const priorAttempt = {
		id: Number(next.runId),
		run_attempt: Number(next.attempt),
		status: "in_progress",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		path: workflow,
		event: "workflow_dispatch",
		head_branch: "main",
	};
	const execute = (tool, args) => {
		actions.push([tool, ...args]);
		if (tool === "gh") {
			assert.deepEqual(args, [
				"api",
				"--hostname",
				"github.com",
				"repos/" +
					repository +
					"/actions/runs/" +
					next.runId +
					"/attempts/" +
					next.attempt,
			]);
			return JSON.stringify(priorAttempt);
		}
		assert.deepEqual(args.slice(0, 2), ["--kubeconfig", "configured"]);
		if (tool === "helm" && args.includes("history"))
			return JSON.stringify(history);
		if (tool === "helm" && args.includes("values")) {
			const revision = args[args.indexOf("--revision") + 1];
			if (!values[revision]) throw new Error("private raw error or secret");
			return JSON.stringify(values[revision]);
		}
		if (tool === "kubectl" && args.includes("namespace")) return namespaceUid;
		assert.ok(
			tool === "kubectl" &&
				args.includes("preview-slot-status") &&
				args.includes(ns),
		);
		if (args.includes("get"))
			return JSON.stringify({
				metadata: {
					name: "preview-slot-status",
					uid: "first-marker",
					namespace: ns,
					resourceVersion: String(version),
				},
				data: Object.fromEntries(
					Object.entries(marker).map(([k, v]) => [
						k,
						Buffer.from(v).toString("base64"),
					]),
				),
			});
		assert.ok(args.includes("patch") && args.includes("--patch-file"));
		patchPath = args[args.indexOf("--patch-file") + 1];
		assert.equal(statSync(patchPath).mode & 0o777, 0o600);
		const patch = JSON.parse(readFileSync(patchPath, "utf8"));
		assert.equal(patch.metadata.uid, "first-marker");
		assert.equal(patch.metadata.resourceVersion, String(version));
		assert.equal(patch.data, null);
		marker = patch.stringData;
		return String(++version);
	};
	return {
		releaseFile,
		eventFile,
		actions,
		priorAttempt,
		env,
		get marker() {
			return marker;
		},
		set namespaceUid(value) {
			namespaceUid = value;
		},
		get patchPath() {
			return patchPath;
		},
		run: (phase, version) =>
			updateSlot(phase, ns, "agent-infra", env, execute, version),
	};
}
test("p1 Helm provenance binds the trusted dispatch branch, source SHA, run ID and attempt", (t) => {
	const f = fixture(t, [], {});
	assert.deepEqual(f.run("values"), { previewSlot: next });
	for (const source of [
		{ repository: "other/fork", branch: next.branch, sha: next.sourceSha },
		{ repository, sha: next.sourceSha },
		{ repository, branch: old.branch, sha: next.sourceSha },
		{ repository, branch: next.branch, sha: old.sourceSha },
	]) {
		writeFileSync(f.releaseFile, JSON.stringify({ source }));
		assert.throws(() => f.run("values"), /PREVIEW_/);
	}
	assert.deepEqual(f.actions, []);
});
test("recovery cannot publish revision 6 or steal the live lock while a writer upgrades to 7", (t) => {
	const history = [{ revision: 6, status: "deployed" }];
	const f = fixture(t, history, {
		6: { previewSlot: old },
		7: { previewSlot: next },
	});
	const version = f.run("changing");
	assert.deepEqual(f.marker, {
		state: "changing",
		runId: next.runId,
		attempt: next.attempt,
	});
	assert.throws(() => f.run("reconcile"), /PREVIEW_/);
	assert.throws(() => f.run("changing"), /PREVIEW_/);
	f.env.GITHUB_RUN_ID = "44";
	assert.throws(() => f.run("reconcile", version), /PREVIEW_/);
	history[0].status = "superseded";
	history.push({ revision: 7, status: "deployed" });
	f.env.GITHUB_RUN_ID = next.runId;
	f.run("reconcile", version);
	assert.deepEqual(f.marker, { state: "deployed", ...next, revision: "7" });
});
test("after a confirmed completed writer, explicit recovery publishes the actual deployed rollback revision", (t) => {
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
	f.env.GITHUB_RUN_ID = "44";
	f.priorAttempt.status = "completed";
	f.priorAttempt.run_attempt++;
	assert.throws(() => f.run("reconcile"), /PREVIEW_/);
	f.priorAttempt.run_attempt--;
	f.run("reconcile");
	assert.deepEqual(f.marker, { state: "deployed", ...old, revision: "9" });
});
test("GitHub main-qualified attempt paths permit recovery while other paths and refs fail closed", (t) => {
	for (const ref of [
		"",
		"@main",
		"@refs/heads/main",
		"@feature",
		"@refs/tags/main",
		"@main/other",
	]) {
		const f = fixture(t, [{ revision: 6, status: "deployed" }], {
			6: { previewSlot: old },
		});
		f.run("changing");
		f.env.GITHUB_RUN_ID = "44";
		f.priorAttempt.status = "completed";
		f.priorAttempt.path = workflow + ref;
		if (["", "@main", "@refs/heads/main"].includes(ref)) {
			f.run("reconcile");
			assert.equal(f.marker.revision, "6");
		} else {
			assert.throws(() => f.run("reconcile"), /PREVIEW_/);
			assert.equal(f.marker.state, "changing");
		}
	}
});
test("newer failed Helm revisions, pending operations, bootstrap and unreadable history cannot establish the live source", (t) => {
	for (const [history, values] of [
		[
			[
				{ revision: 6, status: "deployed" },
				{ revision: 7, status: "failed" },
			],
			{ 6: { previewSlot: old } },
		],
		[
			[
				{ revision: 7, status: "failed" },
				{ revision: 6, status: "deployed" },
			],
			{ 6: { previewSlot: old } },
		],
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
		const version = f.run("changing");
		assert.throws(() => f.run("reconcile", version), /PREVIEW_/);
		assert.equal(f.marker.state, "changing");
	}
});
test("wrong namespace, workflow or missing attempt fails before invoking a client", (t) => {
	const f = fixture(t, [], {});
	assert.throws(
		() =>
			updateSlot("changing", "agent-infra", "agent-infra", f.env, () =>
				assert.fail(),
			),
		/PREVIEW_/,
	);
	delete f.env.GITHUB_RUN_ATTEMPT;
	assert.throws(() => f.run("changing"), /PREVIEW_/);
	f.env.GITHUB_RUN_ATTEMPT = "1";
	f.env.GITHUB_WORKFLOW_REF = `${repository}/.github/workflows/deploy-production.yml@refs/heads/main`;
	assert.throws(() => f.run("changing"), /PREVIEW_/);
	assert.deepEqual(f.actions, []);
});

test("a replacement slot cannot be marked changing by a writer authorized for its old UID", (t) => {
	const f = fixture(t, [], {});
	f.namespaceUid = "replacement";
	assert.throws(() => f.run("changing"), /PREVIEW_/);
	assert.ok(!f.actions.some(([, ...args]) => args.includes("patch")));
	assert.deepEqual(f.marker, { state: "initializing" });
	f.namespaceUid = "first-slot";
	f.run("changing");
	assert.equal(existsSync(f.patchPath), false);
});

test("only a never-deployed slot permits destroy without retained Helm history", (t) => {
	const untouched = fixture(t, [], {});
	untouched.run("destroying");
	assert.equal(untouched.marker.freshDestroy, "true");
	untouched.priorAttempt.status = "completed";
	untouched.run("destroying");
	assert.equal(untouched.marker.freshDestroy, "true");
	const deployed = fixture(t, [{ revision: 6, status: "deployed" }], {
		6: { previewSlot: old },
	});
	deployed.run("reconcile", deployed.run("changing"));
	deployed.run("destroying");
	assert.equal(deployed.marker.freshDestroy, "false");
});
