import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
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
function fixture(t, history, values, manifests = {}) {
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
	const planned = join(dir, "planned-objects");
	writeFileSync(
		planned,
		"ImageCache.eci.alibabacloud.com agent-infra-preview-p1-cache-first\n",
	);
	const certReceipt = join(dir, "certificate-receipt.json");
	const verified = {
		uid: "control-object",
		resourceVersion: "3",
		state: "saved",
		sourceNamespaceUid: "first-slot",
	};
	writeFileSync(certReceipt, JSON.stringify(verified));
	const actions = [];
	const env = {
		AGENT_INFRA_KUBECONFIG: "configured",
		AGENT_INFRA_PREVIEW_FIRST_INSTALL: "true",
		AGENT_INFRA_PREVIEW_OBJECTS: planned,
		AGENT_INFRA_PREVIEW_CERTIFICATE_RECEIPT: certReceipt,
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
	let terminating = false;
	let stage = "ready";
	let patchPath;
	let marker = { state: "initializing", freshDestroy: "true" };
	const priorAttempt = {
		id: Number(next.runId),
		run_attempt: Number(next.attempt),
		status: "in_progress",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		path: workflow,
		event: "workflow_dispatch",
		head_branch: "main",
		display_title: "deploy-preview | p1 | deploy",
	};
	const successfulAttempt = {
		...priorAttempt,
		id: Number(old.runId),
		run_attempt: Number(old.attempt),
		status: "completed",
		conclusion: "success",
	};
	const backupName = "p1-certificate-backup";
	const control = "agent-infra-preview-control";
	const backup = {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: backupName,
			namespace: control,
			uid: "control-object",
			resourceVersion: "3",
			annotations: {
				"agent-infra.agora.io/certificate-backup": "p1",
				other: "retained",
			},
		},
		data: {
			"certificate.json": Buffer.from(
				JSON.stringify({ sourceNamespaceUid: "first-slot" }),
			).toString("base64"),
		},
	};
	const execute = (tool, args) => {
		actions.push([tool, ...args]);
		if (tool === "gh") {
			for (const attempt of [priorAttempt, successfulAttempt]) {
				const path = `repos/${repository}/actions/runs/${attempt.id}/attempts/${attempt.run_attempt}`;
				if (args.at(-1) === path) return JSON.stringify(attempt);
			}
			throw new Error("Unexpected GitHub attempt");
		}
		assert.deepEqual(args.slice(0, 2), ["--kubeconfig", "configured"]);
		if (tool === "helm" && args.includes("history"))
			return JSON.stringify(history);
		if (tool === "helm" && args.includes("manifest")) {
			return (
				manifests[args[args.indexOf("--revision") + 1]] ?? "confirmed manifest"
			);
		}
		if (tool === "helm" && args.includes("values")) {
			const revision = args[args.indexOf("--revision") + 1];
			if (!values[revision]) throw new Error("private raw error or secret");
			return JSON.stringify(values[revision]);
		}
		if (tool === "kubectl" && args.includes(backupName))
			return JSON.stringify(backup);
		if (tool === "kubectl" && args.includes("replace")) {
			const path = args[args.indexOf("-f") + 1];
			assert.equal(statSync(path).mode & 0o777, 0o600);
			const next = JSON.parse(readFileSync(path, "utf8"));
			assert.equal(next.metadata.uid, backup.metadata.uid);
			assert.equal(
				next.metadata.resourceVersion,
				backup.metadata.resourceVersion,
			);
			assert.deepEqual(next.data, backup.data);
			assert.equal(next.metadata.annotations.other, "retained");
			backup.metadata = { ...next.metadata, resourceVersion: "4" };
			return backupName;
		}
		if (tool === "kubectl" && args.includes("namespace"))
			return JSON.stringify({
				metadata: {
					name: ns,
					uid: namespaceUid,
					labels: {
						"agent-infra.agora.io/environment": "p1",
						"agent-infra.agora.io/preview-status": stage,
					},
					deletionTimestamp: terminating ? "2026-01-01T00:00:00Z" : undefined,
				},
			});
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
		backup,
		certReceipt,
		verified,
		planned,
		set stage(value) {
			stage = value;
		},
		releaseFile,
		eventFile,
		actions,
		priorAttempt,
		successfulAttempt,
		env,
		set marker(value) {
			marker = value;
		},
		get marker() {
			return marker;
		},
		set namespaceUid(value) {
			namespaceUid = value;
		},
		set terminating(value) {
			terminating = value;
		},
		get patchPath() {
			return patchPath;
		},
		run: (phase, version, verifiedRevision) =>
			updateSlot(
				phase,
				ns,
				"agent-infra",
				env,
				execute,
				version,
				verifiedRevision,
			),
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
test("p5 provenance rejects p2 releases and mismatched namespaces before any API request", (t) => {
	const f = fixture(t, [], {});
	const namespace = "agent-infra-preview-p5";
	writeFileSync(
		f.eventFile,
		JSON.stringify({
			inputs: {
				slot: "p5",
				branch: next.branch,
				source_sha: next.sourceSha,
			},
		}),
	);
	const run = (candidate = namespace) =>
		updateSlot("values", candidate, "agent-infra", f.env, () =>
			assert.fail("provenance must not make Kubernetes requests"),
		);
	const source = { repository, branch: next.branch, sha: next.sourceSha };
	writeFileSync(
		f.releaseFile,
		JSON.stringify({ source: { ...source, previewSlot: "p5" } }),
	);
	assert.deepEqual(run(), { previewSlot: { ...next, slot: "p5" } });
	for (const other of ["p2", "p1", undefined]) {
		writeFileSync(
			f.releaseFile,
			JSON.stringify({ source: { ...source, previewSlot: other } }),
		);
		assert.throws(run, /PREVIEW_SOURCE_INVALID/u);
	}
	assert.throws(() => run("agent-infra-preview-p2"), /PREVIEW_TARGET_INVALID/u);
	assert.throws(() => run("agent-infra"), /PREVIEW_TARGET_INVALID/u);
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
		freshDestroy: "true",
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
	assert.throws(() => f.run("reconcile", version, 6), /PREVIEW_/);
	f.run("reconcile", version, 7);
	assert.deepEqual(f.marker, { state: "deployed", ...next, revision: "7" });
});
test("after a completed writer, explicit recovery publishes only the previous verified content", (t) => {
	for (const scenario of [
		"restored",
		"different values",
		"different manifest",
		"failed origin",
		"no verified marker",
		"unverified new provenance",
	]) {
		const history = [{ revision: 7, status: "deployed" }];
		const previous = {
			previewSlot: old,
			configuration: "prior working configuration",
		};
		const actual = { ...previous };
		if (scenario === "different values")
			actual.configuration = "unverified configuration";
		if (scenario === "unverified new provenance") actual.previewSlot = next;
		const f = fixture(
			t,
			history,
			{ 7: previous, 9: actual },
			scenario === "different manifest" ? { 9: "unverified manifest" } : {},
		);
		if (scenario !== "no verified marker")
			f.marker = { state: "deployed", ...old, revision: "7" };
		if (scenario === "failed origin")
			f.successfulAttempt.conclusion = "failure";
		f.run("changing");
		history[0].status = "superseded";
		history.push(
			{ revision: 8, status: "failed" },
			{ revision: 9, status: "deployed" },
		);
		f.env.GITHUB_RUN_ID = "44";
		f.priorAttempt.status = "completed";
		f.priorAttempt.run_attempt++;
		assert.throws(() => f.run("reconcile"), /PREVIEW_/);
		f.priorAttempt.run_attempt--;
		f.run("reconcile");
		if (scenario === "restored")
			assert.deepEqual(f.marker, { state: "deployed", ...old, revision: "9" });
		else assert.equal(f.marker.state, "changing", scenario);
	}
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
		f.marker = { state: "deployed", ...old, revision: "6" };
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
	assert.deepEqual(f.marker, { state: "initializing", freshDestroy: "true" });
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
		6: { previewSlot: next },
	});
	deployed.run("reconcile", deployed.run("changing"), 6);
	deployed.run("destroying");
	assert.equal(deployed.marker.freshDestroy, "false");
});

test("first Helm intent durably records planned resources before the verified release is published", (t) => {
	const f = fixture(
		t,
		[
			{ revision: 4, status: "pending-upgrade" },
			{ revision: 5, status: "deployed" },
		],
		{ 5: { previewSlot: next } },
	);
	const version = f.run("changing");
	assert.equal(f.marker.freshDestroy, "true");
	const nextVersion = f.run("helm-start", version);
	assert.equal(f.marker.freshDestroy, "true");
	assert.match(f.marker.plannedObjects, /p1-cache-first/);
	f.run("reconcile", nextVersion, 5);
	assert.equal(f.marker.revision, "5");
	f.terminating = true;
	assert.throws(() => f.run("changing"), /PREVIEW_/);
	assert.equal(f.marker.state, "deployed");
});

test("the confirmed destroy writer retains certificate data and CAS records only the original UID, then blocks ordinary recovery", (t) => {
	const f = fixture(t, [], {});
	assert.equal(f.run("destroy-receipt"), "no");
	assert.throws(() => f.run("record-destroy"), /PREVIEW_/);
	const version = f.run("destroying");
	assert.equal(f.run("record-destroy", version), "yes");
	assert.equal(f.run("destroy-receipt"), "yes");
	f.env.AGENT_INFRA_PREVIEW_NAMESPACE_UID = "second-slot";
	assert.equal(f.run("destroy-receipt"), "no");
	f.env.AGENT_INFRA_PREVIEW_NAMESPACE_UID = "first-slot";
	f.priorAttempt.status = "completed";
	for (const phase of ["changing", "reconcile"])
		assert.throws(() => f.run(phase), /PREVIEW_/);
	assert.equal(
		f.actions.filter(([, ...args]) => args.includes("replace")).length,
		1,
	);
});

test("only a ready slot accepts normal writers; accumulated object names survive interrupted and subsequent Helm writes", (t) => {
	const f = fixture(t, [], {});
	for (const stage of [undefined, "unknown", "initializing"]) {
		f.stage = stage;
		assert.throws(() => f.run("changing"), /PREVIEW_/);
	}
	assert.equal(
		f.actions.some(([, ...args]) => args.includes("--patch-file")),
		false,
	);
	f.stage = "ready";
	const first = f.run("helm-start", f.run("changing"));
	assert.equal(f.marker.freshDestroy, "true");
	f.priorAttempt.status = "completed";
	const next = f.run("changing");
	writeFileSync(
		f.planned,
		"ClusterRole.rbac.authorization.k8s.io agent-infra-preview-p1-operations\n",
	);
	f.env.AGENT_INFRA_PREVIEW_FIRST_INSTALL = "false";
	f.run("helm-start", next);
	assert.equal(f.marker.freshDestroy, "false");
	assert.match(f.marker.plannedObjects, /p1-cache-first/);
	assert.match(f.marker.plannedObjects, /p1-operations/);
	assert.throws(() => f.run("reconcile", first), /PREVIEW_/);
});

test("recording requires the verified exact certificate object, archive and UID; only proven fresh slots can lack issued TLS", (t) => {
	for (const scenario of [
		"missing-receipt",
		"changed-backup",
		"missing-archive",
		"wrong-source",
		"fresh",
	]) {
		const f = fixture(t, [], {});
		const version = f.run("destroying");
		if (scenario === "missing-receipt") rmSync(f.certReceipt);
		if (scenario === "changed-backup") f.backup.metadata.resourceVersion = "4";
		if (scenario === "wrong-source")
			f.backup.data["certificate.json"] = Buffer.from(
				'{"sourceNamespaceUid":"other"}',
			).toString("base64");
		if (scenario === "missing-archive" || scenario === "fresh")
			f.backup.data = {};
		if (scenario === "fresh") {
			writeFileSync(
				f.certReceipt,
				JSON.stringify({ ...f.verified, state: "never-issued" }),
			);
			assert.equal(f.run("record-destroy", version), "yes");
			assert.equal(f.run("destroy-receipt"), "yes");
		} else {
			assert.throws(() => f.run("record-destroy", version), /PREVIEW_/);
			assert.equal(f.run("destroy-receipt"), "no");
		}
	}
});

test("a destroyed slot receipt verifies the exact saved archive, and a bad old archive can be replaced while the original slot still exists", (t) => {
	const f = fixture(t, [], {});
	const bytes = f.backup.data["certificate.json"];
	f.backup.data["certificate.json"] =
		Buffer.from("broken JSON").toString("base64");
	assert.equal(f.run("destroy-receipt"), "no");
	f.backup.data["certificate.json"] = bytes;
	const version = f.run("destroying");
	assert.equal(f.run("record-destroy", version), "yes");
	for (const data of [
		{},
		{ sourceNamespaceUid: "first-slot", data: {} },
		{
			sourceNamespaceUid: "first-slot",
			annotations: { "cert-manager.io/issuer-name": "changed" },
		},
	]) {
		f.backup.data["certificate.json"] = Buffer.from(
			JSON.stringify(data),
		).toString("base64");
		assert.equal(f.run("destroy-receipt"), "no");
	}
	f.backup.data["certificate.json"] = bytes;
	assert.equal(f.run("destroy-receipt"), "yes");
});
test("Git-accepted compound Unicode branch is retained verbatim by the deployment writer", (t) => {
	const f = fixture(t, [], {});
	const branch = "feature/👩‍💻";
	writeFileSync(
		f.releaseFile,
		JSON.stringify({ source: { repository, branch, sha: next.sourceSha } }),
	);
	writeFileSync(
		f.eventFile,
		JSON.stringify({ inputs: { branch, source_sha: next.sourceSha } }),
	);
	assert.equal(f.run("values").previewSlot.branch, branch);
});
