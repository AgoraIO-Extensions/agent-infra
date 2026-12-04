import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acceptPreview } from "../deploy/ack/preview-accept.ts";

const state = {
	revision: 4,
	sourceSha: "a".repeat(40),
	branchSha256: "b".repeat(64),
	sourceRun: "deployment",
};
const uid = "aaaaaaaa-1111-2222-3333-444444444444";
const templates = ["codex", "claude", "opencode", "pi"];

function fixture(t, store = new Map(), selected = "p1") {
	const namespace = "agent-infra-preview-" + selected;
	const work = mkdtempSync(join(tmpdir(), "accept-p1-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const env = { GITHUB_RUN_ID: "91", GITHUB_RUN_ATTEMPT: "1" };
	const dir = join(work, ".secrets", selected, "material");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "task-acceptance.json"),
		JSON.stringify({ owner: "private-input" }),
	);
	const environment = join(work, "environments", selected);
	mkdirSync(environment, { recursive: true });
	const origin = `https://${selected}.example.test`;
	writeFileSync(
		join(environment, "certificate.json"),
		JSON.stringify({
			publicOrigin: origin,
			ingress: { host: new URL(origin).hostname },
		}),
	);
	writeFileSync(
		join(environment, "oidc-acceptance.json"),
		JSON.stringify({
			origin,
			users: { owner: "a".repeat(16), boundInDeploymentIdentities: true },
			receiptSha256: "c".repeat(64),
		}),
	);
	const calls = [];
	const ctx = {
		work,
		env,
		releaseFile: join(work, "release.json"),
		slot: { laneRoot: work, kubeconfig: "config", id: selected },
		kube(args, body) {
			if (args[0] === "get" && args[1] === "namespace") return uid;
			if (args[0] === "get" && args[1] === "secret")
				return store.has(args[2]) ? JSON.stringify(store.get(args[2])) : "";
			const obj = JSON.parse(body);
			const name = obj.metadata.name;
			assert.equal(obj.metadata.namespace, namespace);
			if (args[0] === "create") {
				assert(!store.has(name));
				const saved = {
					...obj,
					metadata: {
						...obj.metadata,
						uid: "object-uid",
						resourceVersion: "17",
					},
				};
				store.set(name, saved);
				return JSON.stringify(saved);
			}
			assert.equal(args[0], "replace");
			assert.equal(obj.metadata.uid, store.get(name).metadata.uid);
			assert.equal(
				obj.metadata.resourceVersion,
				store.get(name).metadata.resourceVersion,
			);
			store.set(name, obj);
			return name;
		},
		command(phase, mode) {
			assert.deepEqual([phase, mode], ["accept", "--task-api"]);
			const request = JSON.parse(
				readFileSync(env.AGENT_INFRA_TASK_ACCEPTANCE_FILE),
			);
			calls.push(request);
			const evidence = join(
				work,
				"state/acceptance",
				selected + "-task-original",
			);
			mkdirSync(evidence, { recursive: true });
			const receipt = {
				kind: "agent-infra-hosted-task-accept",
				...(selected === "p1" ? {} : { slot: selected, namespace }),
				run: env.GITHUB_RUN_ID,
				attempt: env.GITHUB_RUN_ATTEMPT,
				revision: state.revision,
				version: null,
				sourceSha: state.sourceSha,
				subjectCount: 1,
				primarySubjectVerified: true,
				oidcReceiptSha256: "c".repeat(64),
				passed: true,
				templates: Object.fromEntries(
					templates.map((id) => [
						id,
						{
							passed: true,
							persistedReply: true,
							modelCompleted: true,
							releaseImage: true,
						},
					]),
				),
			};
			writeFileSync(join(evidence, "receipt.json"), JSON.stringify(receipt));
			if (!request.recheck)
				writeFileSync(
					env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE,
					JSON.stringify({ codex: { conversationId: "opaque-task" } }),
				);
		},
	};
	const io = {
		deployed: () => state,
		restorePreviewMaterial: () => ({ identity: { uid } }),
		installedPreviewRelease: () => {},
	};
	return { ctx, io, calls, store };
}

test("p1 accept seals the original run and a retry reads the same Tasks", (t) => {
	const fresh = fixture(t);
	const passed = acceptPreview(fresh.ctx, fresh.io);
	assert.equal(passed.outcome.passed, true);
	assert.equal(passed.outcome.subjectCount, 1);
	assert.equal(passed.outcome.passedTemplateCount, 4);
	assert.doesNotMatch(JSON.stringify(passed), /private-input|opaque-task/);
	const sealed = fresh.store.get("preview-accept-91-1");
	assert.equal(sealed.immutable, true);
	assert.equal(sealed.metadata.ownerReferences[0].uid, uid);
	assert.ok(
		Buffer.from(sealed.data["tasks.json"], "base64")
			.toString()
			.includes("opaque-task"),
	);
	const retry = fixture(t, fresh.store);
	retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
	assert.equal(acceptPreview(retry.ctx, retry.io).outcome.passed, true);
	assert.deepEqual(retry.calls[0].recheck, { run: "91", attempt: "1" });
	assert.equal(fresh.store.size, 2);
});

test("a p2 acceptance claim binds the original Task to p2 and refuses a p3 claim", (t) => {
	const f = fixture(t, new Map(), "p2");
	assert.equal(acceptPreview(f.ctx, f.io).outcome.passed, true);
	const claim = f.store.get("preview-accept-91-started");
	assert.equal(
		claim.metadata.ownerReferences[0].name,
		"agent-infra-preview-p2",
	);
	assert.equal(claim.metadata.ownerReferences[0].uid, uid);
	claim.metadata.ownerReferences[0].name = "agent-infra-preview-p3";
	const retry = fixture(t, f.store, "p2");
	retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
	assert.throws(
		() => acceptPreview(retry.ctx, retry.io),
		/PREVIEW_ACCEPT_CLAIM_INVALID/,
	);
	assert.equal(retry.calls.length, 0);
});

test("a changed p1 revision prevents Task submission; an unsuccessful private command cannot pass", (t) => {
	const changed = fixture(t);
	let reads = 0;
	changed.io.deployed = () =>
		++reads === 1 ? state : { ...state, revision: 5 };
	assert.throws(
		() => acceptPreview(changed.ctx, changed.io),
		/PREVIEW_ACCEPT_REVISION_CHANGED/,
	);
	assert.equal(changed.calls.length, 0);
	const failed = fixture(t);
	const original = failed.ctx.command;
	failed.ctx.command = (...args) => {
		original(...args);
		throw Error("private diagnostic");
	};
	assert.equal(acceptPreview(failed.ctx, failed.io).outcome.passed, false);
	assert.equal(failed.store.get("preview-accept-91-1").immutable, true);
});

test("a retried run keeps its first selection across private configuration changes", (t) => {
	const other = { run: "82", attempt: "2" };
	for (const firstRecheck of [true, false]) {
		const first = fixture(t);
		const setRecheck = (f, value) =>
			writeFileSync(
				join(f.ctx.work, ".secrets/p1/material/task-acceptance.json"),
				JSON.stringify({ owner: "input", recheck: value }),
			);
		if (firstRecheck) setRecheck(first, other);
		acceptPreview(first.ctx, first.io);
		const retry = fixture(t, first.store);
		retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
		if (!firstRecheck) setRecheck(retry, other);
		acceptPreview(retry.ctx, retry.io);
		assert.deepEqual(
			retry.calls[0].recheck,
			firstRecheck ? other : { run: "91", attempt: "1" },
		);
	}
});

test("p1 accept preserves the admitted Tasks when final sealing is interrupted", (t) => {
	const first = fixture(t);
	const name = "preview-accept-91-1";
	const submit = first.ctx.command;
	const readOrWrite = first.ctx.kube;
	const checkpoint = Buffer.from("opaque partial sample").toString("base64");
	first.ctx.command = (...args) => {
		const pending = first.store.get(name);
		assert.equal(
			first.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_CHECKPOINT,
			"true",
		);
		assert.equal(
			first.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_SECRET_UID,
			pending.metadata.uid,
		);
		pending.metadata.resourceVersion = "18";
		pending.data = { "checkpoint.json": checkpoint };
		submit(...args);
	};
	first.ctx.kube = (args, body) => {
		if (args[0] === "replace") {
			const sealed = JSON.parse(body);
			assert.equal(sealed.metadata.resourceVersion, "18");
			assert.equal(sealed.data["checkpoint.json"], checkpoint);
			throw Error("write interrupted");
		}
		return readOrWrite(args, body);
	};
	assert.throws(() => acceptPreview(first.ctx, first.io), /write interrupted/);
	const retry = fixture(t, first.store);
	retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
	acceptPreview(retry.ctx, retry.io);
	assert.deepEqual(retry.calls[0].recheck, { run: "91", attempt: "1" });
	assert.equal(
		retry.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_CHECKPOINT,
		undefined,
	);
	assert.equal(first.store.get(name).data["checkpoint.json"], checkpoint);
});

test("p1 accept cannot seal a replacement for the original receipt Secret", (t) => {
	const first = fixture(t);
	const name = "preview-accept-91-1";
	const submit = first.ctx.command;
	first.ctx.command = (...args) => {
		submit(...args);
		first.store.get(name).metadata.uid = "new-object";
	};
	assert.throws(
		() => acceptPreview(first.ctx, first.io),
		/INSTALLATION_CHANGED/,
	);
	assert.equal(first.store.get(name).immutable, undefined);
});

for (const missing of ["certificate.json", "oidc-acceptance.json"]) {
	test(`p1 with a valid historical Task input and missing ${missing} writes no acceptance claim or evidence`, (t) => {
		const f = fixture(t);
		rmSync(join(f.ctx.work, "environments/p1", missing));
		assert.throws(
			() => acceptPreview(f.ctx, f.io),
			/PREVIEW_ACCEPT_INPUT_REQUIRED/,
		);
		assert.equal(f.store.size, 0);
		assert.equal(f.calls.length, 0);
	});
}
