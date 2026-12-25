import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { parse } from "yaml";
import {
	bootstrapBranchHash,
	installedPreviewRelease,
	isPreviewP3SequenceSiteCheck,
	preparePreviewRelease,
	previewRelease,
	readDestroyTarget,
	verifyFailedPreviewInstallSource,
} from "../deploy/ack/preview-release.ts";
import { main as previewSource } from "../deploy/ack/preview-source.ts";
import { reuseP3Admission } from "../deploy/release/release-candidate.mjs";

import { p3Release } from "./support/p3-preview-release.mjs";
import {
	at,
	digestOf,
	fixture,
	main,
	names,
	prefix,
	repository,
	sha,
} from "./support/preview-release-fixture.mjs";

const dispatchBody = {
	ref: "main",
	inputs: {
		slot: "p1",
		branch: "feature/p1",
		source_sha: sha,
		parent_run_id: "51",
		parent_attempt: "1",
	},
};

test("p3 Freeze and Resolve accept the ordinary transition digest segment", () => {
	const base = `51/1/none/ordinary/42/${"a".repeat(64)}/${"b".repeat(64)}`;
	assert.equal(isPreviewP3SequenceSiteCheck(base), true);
	assert.equal(isPreviewP3SequenceSiteCheck(`${base}/${"c".repeat(64)}`), true);
	assert.equal(isPreviewP3SequenceSiteCheck(`${base}/extra/too-many`), false);
});

function installFixture(t) {
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.parse("2026-12-23T23:59:59Z"),
	});
	return p3Release(t);
}

function uploadParent(f, value = JSON.parse(readFileSync(f.parentFile))) {
	return f.artifacts({ id: Number(f.env.GITHUB_RUN_ID) }, [
		["preview-parent-source-1", "preview-parent-source.json", value],
	]);
}

const checkpoint = (f) => join(f.env.RUNNER_TEMP, "preview-prepare-51-1.json");

test("p3 install distinguishes the dispatch response from another parent's selection of the same Prepare", async (t) => {
	const first = installFixture(t);
	const second = p3Release(t);
	second.env.GITHUB_RUN_ID = "52";
	second.env.PREVIEW_SITE_PRECHECK = second.env.PREVIEW_SITE_PRECHECK.replace(
		"51/1/",
		"52/1/",
	);
	first.prepare.status = "in_progress";
	first.prepare.conclusion = null;
	await first.select();
	second.prior.push(first.prepare);
	second.replies.set("actions/runs/71", first.prepare);
	second.replies.set("actions/runs/71/attempts/1", first.prepare);
	const receipts = second.prepareArtifacts.splice(0);
	let waits = 0;
	await second.select(() => {
		assert.equal(++waits, 1);
		assert.deepEqual(second.dispatches, []);
		uploadParent(first);
		second.prepareArtifacts.push(...receipts);
	});
	assert.equal(waits, 1);
	assert.equal(first.dispatches[0].inputs.parent_run_id, "51");
	assert.equal(first.dispatches[0].inputs.parent_attempt, "1");
	t.mock.timers.tick(2000);
	first.prepare.status = "completed";
	first.prepare.conclusion = "success";
	for (const [f, origin] of [
		[first, "dispatched"],
		[second, "reused"],
	]) {
		const selected = JSON.parse(readFileSync(f.parentFile));
		assert.equal(selected.prepareOrigin, origin);
		assert.equal(selected.prepareRunId, 71);
		assert.equal(selected.prepareAttempt, 1);
		assert.equal(selected.prepareHeadSha, main);
		if (f === second) uploadParent(f);
		f.prior.unshift({ ...f.prepare, id: 72 });
		await f.select();
		assert.deepEqual(JSON.parse(readFileSync(f.parentFile)), selected);
		await f.execute();
		const { source } = JSON.parse(readFileSync(f.output));
		assert.equal(source.releaseRun, 71);
		assert.equal(source.attempt, 1);
		assert.equal(source.sha, f.inputs.source_sha);
		assert.deepEqual(f.mirrorDispatches, []);
	}
	assert.equal(first.dispatches.length, 1);
	assert.equal(second.dispatches.length, 0);
});

test("p3 install freezes a queued dispatch before child artifacts and keeps its number through an interrupted upload", async (t) => {
	const f = installFixture(t);
	const api = f.actions.api;
	f.actions.api = (...args) => {
		if (args[0] === "actions/runs/71")
			throw Error("PREVIEW_ACTIONS_UNAVAILABLE");
		return api(...args);
	};
	await assert.rejects(f.select(), /PREVIEW_ACTIONS_UNAVAILABLE/);
	const original = JSON.parse(readFileSync(checkpoint(f)));
	assert.equal(original.workflow_run_id, 71);
	assert.equal(existsSync(f.parentFile), false);
	f.actions.api = api;
	f.prior.push({ ...f.prepare, id: 72 });
	const artifacts = f.prepareArtifacts.splice(0);
	f.prepare.status = "queued";
	f.prepare.conclusion = null;
	await f.select();
	assert.equal(
		JSON.parse(readFileSync(f.parentFile)).prepareOrigin,
		"dispatched",
	);
	f.artifacts({ id: 51 }, []);
	await assert.rejects(f.execute(), /PREVIEW_ARTIFACT_INVALID/);
	assert.equal(existsSync(f.output), false);
	uploadParent(f);
	f.prepareArtifacts.push(...artifacts);
	f.prepare.status = "completed";
	f.prepare.conclusion = "success";
	await f.execute();
	assert.equal(JSON.parse(readFileSync(f.output)).source.releaseRun, 71);
	assert.deepEqual(JSON.parse(readFileSync(checkpoint(f))), original);
	assert.equal(f.dispatches.length, 1);
	assert.deepEqual(f.mirrorDispatches, []);
});

test("p3 install never infers a dispatch from a listing after a lost or malformed POST response", async (t) => {
	const first = installFixture(t);
	for (const [f, lost] of [
		[first, true],
		[p3Release(t), false],
	]) {
		const api = f.actions.api;
		f.actions.api = (...args) => {
			const result = api(...args);
			if (!args[2]) return result;
			if (lost) throw Error("response lost");
			return { id: 71 };
		};
		await assert.rejects(f.select(), /PREVIEW_DISPATCH_UNCONFIRMED/);
		f.actions.api = api;
		f.prior.push(f.prepare);
		await assert.rejects(f.execute(), /PREVIEW_DISPATCH_UNCONFIRMED/);
		assert.equal(readFileSync(checkpoint(f), "utf8"), "");
		assert.equal(existsSync(f.parentFile), false);
		assert.equal(existsSync(f.output), false);
		assert.equal(f.dispatches.length, 1);
	}
});

test("p3 install keeps the selected reuse attempt and refuses a later attempt during recovery or Resolve", async (t) => {
	const f = installFixture(t);
	const selected = {
		...f.prepare,
		status: "in_progress",
		conclusion: null,
		run_attempt: 2,
	};
	f.prior.push(selected);
	f.replies.set("actions/runs/71/attempts/2", { ...selected });
	f.replies.set("actions/runs/71", selected);
	await f.select();
	const parent = JSON.parse(readFileSync(f.parentFile));
	assert.equal(parent.prepareOrigin, "reused");
	assert.equal(parent.prepareAttempt, 2);
	uploadParent(f);
	f.replies.set("actions/runs/71", { ...selected, run_attempt: 3 });
	await assert.rejects(f.select(), /PREVIEW_PREPARE_UNTRUSTED/);
	await assert.rejects(f.execute(), /PREVIEW_PREPARE_UNTRUSTED/);
	assert.deepEqual(JSON.parse(readFileSync(f.parentFile)), parent);
	assert.equal(existsSync(f.output), false);
	assert.deepEqual(f.dispatches, []);
});

test("p3 install refuses unconfirmed selection evidence before a replacement POST", async (t) => {
	const f = installFixture(t);
	const api = f.actions.api;
	f.actions.api = (...args) =>
		args[0].startsWith("actions/workflows/61/runs?")
			? [{ total_count: 1, workflow_runs: [] }]
			: api(...args);
	await assert.rejects(f.select(), /PREVIEW_PREPARE_LOOKUP_FAILED/);
	f.actions.api = api;
	f.prior.push({ ...f.prepare, run_attempt: undefined });
	await assert.rejects(f.select(), /PREVIEW_PREPARE_LOOKUP_FAILED/);
	f.prior[0] = f.prepare;
	f.replies.set("actions/runs/71/attempts/1", { ...f.prepare, run_attempt: 2 });
	await assert.rejects(f.select(), /MIRROR_RUN_NOT_SUCCESSFUL/);
	f.replies.set("actions/runs/71/attempts/1", f.prepare);
	f.prepareArtifacts.push({ ...f.prepareArtifacts[0], id: 7112 });
	await assert.rejects(f.select(), /PREVIEW_ARTIFACT_INVALID/);
	f.prepareArtifacts.splice(0);
	await assert.rejects(f.select(), /PREVIEW_ARTIFACT_MISSING/);
	assert.deepEqual(f.dispatches, []);
	assert.equal(existsSync(checkpoint(f)), false);
	assert.equal(existsSync(f.parentFile), false);
});

test("p3 install stops at a matched Prepare with a missing image digest", async (t) => {
	const f = installFixture(t);
	f.prior.push(f.prepare);
	const { digest } = f.rows[0];
	delete f.rows[0].digest;
	await assert.rejects(f.select(), /PREVIEW_PLAN_INVALID/);
	assert.equal(f.dispatches.length, 0);
	assert.equal(existsSync(checkpoint(f)), false);
	assert.equal(existsSync(f.parentFile), false);

	// Once the evidence is readable, recover the same run. A later failed
	// Resolve must leave both original records intact.
	f.rows[0].digest = digest;
	await f.select();
	const saved = readFileSync(checkpoint(f));
	const parent = readFileSync(f.parentFile);
	assert.equal(JSON.parse(saved).id, 71);
	assert.equal(JSON.parse(parent).prepareRunId, 71);
	assert.equal(JSON.parse(parent).prepareOrigin, "reused");
	uploadParent(f);
	delete f.rows[0].digest;
	await assert.rejects(f.execute(), /PREVIEW_PLAN_INVALID/);
	assert.equal(existsSync(f.output), false);
	f.rows[0].digest = digest;
	await f.execute();
	assert.equal(JSON.parse(readFileSync(f.output)).source.releaseRun, 71);
	assert.deepEqual(readFileSync(checkpoint(f)), saved);
	assert.deepEqual(readFileSync(f.parentFile), parent);
	assert.deepEqual(f.dispatches, []);
	assert.deepEqual(f.mirrorDispatches, []);
});

for (const [reason, invalidate] of [
	["MIRROR_PREVIEW_ARTIFACT_MISSING", (f) => f.prepareArtifacts.splice(1, 1)],
	[
		"MIRROR_PREVIEW_TARGET_INVALID",
		(f) => {
			f.files.get(f.prepareArtifacts.at(-1).id).value.attempt = "2";
		},
	],
	[
		"MIRROR_PREVIEW_IMAGE_MISMATCH",
		(f) => {
			f.rows.find(
				(row) => row.name === "agent-runtime-pi",
			).browserDeclarationSha256 = "0".repeat(64);
		},
	],
	["PREVIEW_ACTIONS_UNAVAILABLE"],
	["unexpected plan failure"],
]) {
	test(`p3 install never falls back after a matched plan fails with ${reason}`, async (t) => {
		const f = installFixture(t);
		const valid = f.previousPrepare();
		f.files.get(valid.at(-1).id).value.run = "70";
		f.prior.unshift(f.prepare);
		if (invalidate) invalidate(f);
		else {
			const read = f.actions.read;
			f.actions.read = (artifact, file) => {
				if (artifact.workflow_run.id === 71 && file === "preview-image.json")
					throw Error(reason);
				return read(artifact, file);
			};
		}
		const api = t.mock.method(f.actions, "api");
		const report = t.mock.method(console, "info");
		await assert.rejects(f.select(), { message: reason });
		assert.equal(
			api.mock.calls.some(({ arguments: [path] }) =>
				path.startsWith("actions/runs/70/"),
			),
			false,
		);
		assert.deepEqual(
			report.mock.calls.map((call) => JSON.parse(call.arguments[0])),
			[{ prepareRun: 71, status: "unconfirmed" }],
		);
		assert.deepEqual(f.dispatches, []);
		assert.equal(existsSync(checkpoint(f)), false);
		assert.equal(existsSync(f.parentFile), false);
	});
}

test("p3 install still dispatches when no source matches and reuses an explicit match", async (t) => {
	const first = installFixture(t);
	for (const [f, candidates, expectedPosts] of [
		[first, "none", 1],
		[p3Release(t), "different", 1],
		[p3Release(t), "different then matching", 0],
	]) {
		if (candidates !== "none") {
			const other = f.previousPrepare();
			f.files.get(other[0].id).value.sourceSha = "b".repeat(40);
		}
		if (candidates === "different then matching") f.prior.push(f.prepare);
		await f.select();
		const parent = JSON.parse(readFileSync(f.parentFile));
		assert.equal(f.dispatches.length, expectedPosts);
		assert.equal(parent.prepareRunId, 71);
		assert.equal(parent.prepareOrigin, expectedPosts ? "dispatched" : "reused");
	}
});

test("p3 outside the install sequence keeps its ordinary plan fallback", async (t) => {
	const f = fixture(t, { branch: "main" });
	writeFileSync(
		f.env.GITHUB_EVENT_PATH,
		JSON.stringify({ inputs: { ...f.inputs, slot: "p3" } }),
	);
	f.prepare.display_title = "preview-images | p3";
	Object.assign(f.files.get(f.prepareArtifacts[0].id).value, {
		slot: "p3",
		previewSlot: "p3",
	});
	const previous = f.previousPrepare();
	delete f.files.get(previous[1].id).value.digest;
	const read = t.mock.method(f.actions, "read");
	await f.select();
	assert(
		read.mock.calls.some((call) => call.arguments[0].id === previous[1].id),
	);
	assert.equal(f.dispatches.length, 1);
	const parent = JSON.parse(readFileSync(f.parentFile));
	assert.equal(parent.prepareRunId, 71);
	assert.equal(Object.hasOwn(parent, "prepareOrigin"), false);
});

test("p3 install binds an independently verified later Prepare head without changing the parent or application", async (t) => {
	const f = installFixture(t);
	const later = "c".repeat(40);
	f.prepare.head_sha = later;
	f.replies.set(`compare/${main}...${later}`, { status: "diverged" });
	await assert.rejects(f.select(), /PREVIEW_PREPARE_UNTRUSTED/);
	assert.equal(existsSync(f.parentFile), false);
	f.replies.set(`compare/${main}...${later}`, { status: "ahead" });
	await f.select();
	const parent = JSON.parse(readFileSync(f.parentFile));
	assert.equal(parent.mainSha, main);
	assert.equal(parent.sourceSha, f.inputs.source_sha);
	assert.equal(parent.prepareHeadSha, later);
	assert.equal(f.dispatches.length, 1);
});

test("p3 install never promotes a rerun to a new dispatch or accepts a superseded result after Mirror", async (t) => {
	const f = installFixture(t);
	f.replies.set("actions/runs/71", { ...f.prepare, run_attempt: 2 });
	await assert.rejects(f.select(), /PREVIEW_PREPARE_UNTRUSTED/);
	assert.equal(JSON.parse(readFileSync(checkpoint(f))).id, 71);
	assert.equal(existsSync(f.parentFile), false);
	const g = p3Release(t);
	await g.select();
	uploadParent(g);
	const read = g.actions.read;
	g.actions.read = (artifact, file) => {
		if (file === "mirror-receipt.json")
			g.replies.set("actions/runs/71", { ...g.prepare, run_attempt: 2 });
		return read(artifact, file);
	};
	await assert.rejects(g.execute(), /PREVIEW_PREPARE_UNTRUSTED/);
	assert.equal(existsSync(g.output), false);
	assert.equal(g.dispatches.length, 1);
	assert.deepEqual(g.mirrorDispatches, []);
});

test("p3 install checks the parent against the separate checkpoint, upload and native attempt", async (t) => {
	const f = installFixture(t);
	await f.select();
	const original = JSON.parse(readFileSync(f.parentFile));
	const saved = readFileSync(checkpoint(f), "utf8");
	for (const change of [
		{ prepareOrigin: "reused" },
		{ prepareOrigin: "unknown" },
		{ prepareHeadSha: undefined },
		{ prepareHeadSha: "c".repeat(40) },
		{ prepareAttempt: 0 },
		{ prepareAttempt: 2 },
		{ prepareRunId: 72 },
		{ parentRunId: 52 },
		{ sourceSha: main },
		{ exclusive: true },
		{
			prepareAttempt: undefined,
			prepareOrigin: undefined,
			prepareHeadSha: undefined,
		},
	]) {
		writeFileSync(f.parentFile, JSON.stringify({ ...original, ...change }));
		uploadParent(f);
		await assert.rejects(
			f.execute(),
			/PREVIEW_(PARENT_SOURCE_INVALID|DISPATCH_UNCONFIRMED)/,
		);
	}
	writeFileSync(f.parentFile, JSON.stringify(original));
	uploadParent(f, { ...original, prepareRunId: 72 });
	await assert.rejects(f.execute(), /PREVIEW_PARENT_SOURCE_INVALID/);
	const list = uploadParent(f);
	list.push({ ...list[0], id: 5101 });
	await assert.rejects(f.execute(), /PREVIEW_ARTIFACT_INVALID/);
	uploadParent(f);
	for (const change of [
		{ id: 72 },
		{ run_attempt: 2 },
		{ workflow_id: 62 },
		{ head_sha: "c".repeat(40) },
		{ repository: { full_name: "other/repo" } },
		{ display_title: "preview-images | p1" },
	]) {
		f.replies.set("actions/runs/71/attempts/1", { ...f.prepare, ...change });
		await assert.rejects(f.execute(), /PREVIEW_PREPARE_UNTRUSTED/);
	}
	assert.equal(readFileSync(checkpoint(f), "utf8"), saved);
	assert.equal(existsSync(f.output), false);
	assert.equal(f.dispatches.length, 1);
	assert.deepEqual(f.mirrorDispatches, []);
});

test("p3 install keeps legacy IDs unknown without inferring an attempt or replacing a missing checkpoint", async (t) => {
	const f = installFixture(t);
	await f.select();
	const saved = JSON.parse(readFileSync(checkpoint(f)));
	const parent = JSON.parse(readFileSync(f.parentFile));
	uploadParent(f);
	writeFileSync(
		checkpoint(f),
		JSON.stringify({ ...saved, workflow_run_id: 72 }),
	);
	await assert.rejects(f.execute(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	delete saved.workflow_run_id;
	writeFileSync(checkpoint(f), JSON.stringify(saved));
	await assert.rejects(f.execute(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	delete parent.prepareOrigin;
	delete parent.prepareAttempt;
	delete parent.prepareHeadSha;
	writeFileSync(f.parentFile, JSON.stringify(parent));
	await assert.rejects(f.execute(), /PREVIEW_PARENT_SOURCE_INVALID/);
	uploadParent(f);
	await assert.rejects(f.execute(), /PREVIEW_PREPARE_ORIGIN_UNKNOWN/);
	await assert.rejects(f.select(), /PREVIEW_PREPARE_ORIGIN_UNKNOWN/);
	rmSync(checkpoint(f));
	await assert.rejects(f.execute(), /PREVIEW_PREPARE_ORIGIN_UNKNOWN/);
	await assert.rejects(f.select(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	assert.deepEqual(JSON.parse(readFileSync(f.parentFile)), parent);
	assert.equal(existsSync(f.output), false);
	assert.equal(f.dispatches.length, 1);
});

test("a protected deploy dispatches one prepare run and writes three GHCR manifests after its automatic mirror", async (t) => {
	const f = fixture(t);
	await f.execute();
	assert.deepEqual(f.dispatches, [dispatchBody]);
	const release = JSON.parse(readFileSync(f.output, "utf8"));
	assert.deepEqual(release.source, {
		previewSlot: "p1",
		repository,
		branchSha256: createHash("sha256").update("feature/p1").digest("hex"),
		sha,
		releaseRun: 71,
		attempt: 1,
	});
	const image = (name) => ({
		repository: prefix + name,
		digest: digestOf(name),
	});
	const manifest = (images) => ({
		schemaVersion: 1,
		commitSha: sha,
		platform: "linux/amd64",
		images,
	});
	assert.deepEqual(release.manifests, {
		"platform-amd64": manifest({
			web: image("web"),
			platformApi: image("platform-api"),
			platformWorker: image("platform-worker"),
			enterpriseDirectorySync: image("enterprise-directory-sync"),
		}),
		"runtime-host": manifest({
			runtimeHost: image("agent-runtime-host"),
			customBase: image("custom-agent-base"),
		}),
		"templates-amd64": manifest({
			codex: image("agent-runtime-codex"),
			claude: image("agent-runtime-claude"),
			opencode: image("agent-runtime-opencode"),
			pi: image("agent-runtime-pi"),
		}),
	});
});

test("the automatic mirror binds its attempt when GitHub reports a later attempt creation time", async (t) => {
	const f = fixture(t);
	f.replies.set("actions/runs/81/attempts/1", {
		...f.mirror,
		created_at: at(3, 1),
	});
	await f.execute();
	assert.equal(JSON.parse(readFileSync(f.output)).source.sha, sha);
});

test("sampling resolves only the completed Prepare run authorized by the protected precheck", async (t) => {
	for (const requestedAttempt of [1, 2]) {
		const f = fixture(t);
		writeFileSync(
			f.env.GITHUB_EVENT_PATH,
			JSON.stringify({
				inputs: { ...f.inputs, command: "sample-browser-source" },
			}),
		);
		f.env.PREVIEW_SITE_PRECHECK = `51/1/sample/${"a".repeat(40)}/71/${requestedAttempt}`;
		if (requestedAttempt === 1) {
			await f.execute();
			assert.equal(JSON.parse(readFileSync(f.output)).source.releaseRun, 71);
		} else {
			await assert.rejects(f.execute(), /PREVIEW_PREPARE_UNTRUSTED/u);
		}
		assert.deepEqual(f.dispatches, []);
	}
});

test("a p5 Browser declaration dispatches a p5 Prepare and binds its parent receipt", async (t) => {
	const x = fixture(t);
	x.previousPrepare();
	const declaration = JSON.stringify({ capabilityVersion: 1 });
	writeFileSync(
		x.env.GITHUB_EVENT_PATH,
		JSON.stringify({
			inputs: { ...x.inputs, slot: "p5", browser_declaration: declaration },
		}),
	);
	await x.select();
	assert.equal(x.dispatches.length, 1);
	assert.equal(x.dispatches[0].inputs.slot, "p5");
	assert.equal(JSON.parse(readFileSync(x.parentFile)).previewSlot, "p5");
	assert.equal(x.dispatches[0].inputs.browser_declaration, declaration);
	assert.equal(
		JSON.parse(readFileSync(x.parentFile)).browserDeclarationSha256,
		createHash("sha256").update(declaration).digest("hex"),
	);
});

test("the parent selects, dispatches and verifies the build for its own slot", async (t) => {
	const f = fixture(t);
	writeFileSync(
		f.env.GITHUB_EVENT_PATH,
		JSON.stringify({ inputs: { ...f.inputs, slot: "p3" } }),
	);
	f.previousPrepare();
	f.prepare.display_title = "preview-images | p3";
	f.files.get(f.prepareArtifacts[0].id).value.previewSlot = "p3";
	f.receipt.previewSlot = "p3";
	f.files.get(f.prepareArtifacts[0].id).value.slot = "p3";
	await f.execute();
	assert.deepEqual(f.dispatches, [
		{ ...dispatchBody, inputs: { ...dispatchBody.inputs, slot: "p3" } },
	]);
	assert.equal(JSON.parse(readFileSync(f.parentFile)).slot, "p3");
	assert.equal(JSON.parse(readFileSync(f.parentFile)).previewSlot, "p3");
	assert.equal(JSON.parse(readFileSync(f.output)).source.previewSlot, "p3");
	assert.equal(JSON.parse(readFileSync(f.output)).source.sha, sha);
	f.files.get(f.prepareArtifacts[0].id).value.slot = "p1";
	await assert.rejects(f.execute(), /PREVIEW_PLAN_INVALID/);
});

test("the parent keeps its trigger main when the selected child executes a later main", async (t) => {
	const f = fixture(t);
	const nextMain = "c".repeat(40);
	await f.select();
	assert.equal(JSON.parse(readFileSync(f.parentFile)).mainSha, main);
	f.prepare.head_sha = nextMain;
	f.files.get(f.prepareArtifacts[0].id).value.mainSha = nextMain;
	for (const job of f.replies.get(
		"actions/runs/71/attempts/1/jobs?per_page=100",
	)[0].jobs) {
		job.head_sha = nextMain;
	}
	for (const artifact of f.prepareArtifacts)
		artifact.workflow_run.head_sha = nextMain;
	f.replies.get("git/ref/heads/main").object.sha = nextMain;
	f.replies.set(`compare/${nextMain}...${nextMain}`, { status: "identical" });
	f.replies.set(`compare/${main}...${nextMain}`, { status: "ahead" });
	await f.execute();
	assert.deepEqual(f.dispatches, [dispatchBody]);
	assert.equal(JSON.parse(readFileSync(f.output)).source.sha, sha);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	await f.select();
	assert.equal(JSON.parse(readFileSync(f.parentFile)).prepareRunId, 71);
	assert.deepEqual(f.dispatches, [dispatchBody]);
});

test("a second invocation follows the dispatched ID even before the source receipt can be discovered", async (t) => {
	const f = fixture(t);
	f.prepare.status = "queued";
	f.prepare.conclusion = null;
	await assert.rejects(
		f.execute(() => {
			throw Error("runner interrupted");
		}),
		/runner interrupted/,
	);
	assert.equal(JSON.parse(readFileSync(f.parentFile)).prepareRunId, 71);
	f.prepare.status = "completed";
	f.prepare.conclusion = "success";
	await f.execute();
	assert.equal(f.dispatches.length, 1);
});

test("a fresh runner waits for an identifiable queued child before issuing another dispatch", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.prepare.status = "queued";
	f.prepare.conclusion = null;
	const listing = f.replies.get("actions/runs/71/artifacts?per_page=100")[0];
	listing.artifacts = [];
	let waits = 0;
	await f.execute(() => {
		assert.equal(waits++, 0);
		listing.artifacts = f.prepareArtifacts;
		f.prepare.status = "completed";
		f.prepare.conclusion = "success";
	});
	assert.equal(waits, 1);
	assert.equal(f.dispatches.length, 0);
});

test("a successful prepare missing one image is skipped in favor of the next complete run", async (t) => {
	const f = fixture(t);
	f.previousPrepare().pop();
	f.prior.push(f.prepare);
	await f.select();
	assert.equal(JSON.parse(readFileSync(f.parentFile)).prepareRunId, 71);
	assert.deepEqual(f.dispatches, []);
});

for (const [label, invalidate] of [
	["missing", (_f, list) => list.pop()],
	[
		"expired",
		(_f, list) => {
			list.at(-1).expired = true;
		},
	],
	["duplicate", (_f, list) => list.push(list.at(-1))],
	[
		"other run",
		(_f, list) => {
			list.at(-1).workflow_run.id = 71;
		},
	],
	[
		"wrong image SHA",
		(f, list) => {
			f.files.get(list.at(-1).id).value.sourceSha = main;
		},
	],
	[
		"wrong digest",
		(f, list) => {
			f.files.get(list.at(-1).id).value.digest = digestOf("other");
		},
	],
	[
		"non-string digest",
		(f, list) => {
			const image = f.files.get(list.at(-1).id).value;
			image.digest = [image.digest];
		},
	],
	[
		"failed producer",
		(f) => {
			f.replies
				.get("actions/runs/70/attempts/1/jobs?per_page=100")[0]
				.jobs.at(-1).conclusion = "failure";
		},
	],
]) {
	test(
		"a completed prepare with " + label + " image evidence is replaced once",
		async (t) => {
			const f = fixture(t);
			const previous = f.previousPrepare();
			invalidate(f, previous);
			await f.select();
			assert.equal(JSON.parse(readFileSync(f.parentFile)).prepareRunId, 71);
			await f.execute();
			assert.deepEqual(f.dispatches, [dispatchBody]);
			assert.equal(JSON.parse(readFileSync(f.output)).source.releaseRun, 71);
		},
	);
}

test("an in-progress run with a verified source can be selected before the image jobs finish", async (t) => {
	const f = fixture(t);
	f.prepare.status = "in_progress";
	f.prepare.conclusion = null;
	f.prepareArtifacts.splice(1);
	f.prior.push(f.prepare);
	await f.select();
	assert.equal(JSON.parse(readFileSync(f.parentFile)).prepareRunId, 71);
	assert.deepEqual(f.dispatches, []);
});

test("an indeterminate read of completed evidence cannot authorize a replacement dispatch", async (t) => {
	const f = fixture(t);
	const previous = f.previousPrepare();
	const read = f.actions.read;
	f.actions.read = (artifact, file) => {
		if (artifact.id === previous.at(-1).id)
			throw new Error("timeout with private details");
		return read(artifact, file);
	};
	await assert.rejects(f.select(), {
		message: "PREVIEW_PREPARE_LOOKUP_FAILED",
	});
	assert.deepEqual(f.dispatches, []);
	assert.equal(existsSync(f.parentFile), false);
	f.prior.push(f.prepare);
	await f.select();
	assert.equal(JSON.parse(readFileSync(f.parentFile)).prepareRunId, 71);
	assert.deepEqual(f.dispatches, []);
});

test("release rejects a parent receipt from another request before looking up a child", async (t) => {
	const f = fixture(t);
	await f.select();
	const selected = JSON.parse(readFileSync(f.parentFile));
	f.actions.api = () => assert.fail("unexpected GitHub request");
	for (const changes of [
		{ slot: "p2" },
		{ mainSha: sha },
		{ sourceSha: main },
		{ branchSha256: digestOf("other").slice(7) },
		{ branchTipSha: "invalid" },
		{ parentRunId: 52 },
		{ parentAttempt: 2 },
		{ prepareRunId: "71" },
		{ branch: "private branch" },
	]) {
		writeFileSync(f.parentFile, JSON.stringify({ ...selected, ...changes }));
		await assert.rejects(f.execute(), /PREVIEW_PARENT_SOURCE_INVALID/);
	}
	assert.equal(existsSync(f.output), false);
});

test("a new parent attempt can replace an incomplete selection from a previous attempt", async (t) => {
	const f = fixture(t);
	const previous = f.previousPrepare();
	await f.select();
	assert.equal(JSON.parse(readFileSync(f.parentFile)).prepareRunId, 70);
	previous.pop();
	f.env.GITHUB_RUN_ATTEMPT = "2";
	await assert.rejects(f.execute(), /PREVIEW_PARENT_SOURCE_INVALID/);
	await f.select();
	await f.execute();
	assert.deepEqual(f.dispatches, [
		{
			ref: "main",
			inputs: { ...dispatchBody.inputs, parent_attempt: "2" },
		},
	]);
	assert.equal(JSON.parse(readFileSync(f.output)).source.releaseRun, 71);
});

test("the automatic mirror job takes its upstream identity from the workflow_run event", () => {
	const workflow = parse(
		readFileSync(".github/workflows/mirror-images.yml", "utf8"),
	);
	const name = workflow.jobs.mirror.name.replace(/\s+/g, " ");
	for (const [producer, prefix] of [
		["prepare-preview-images", "mirror preview"],
		["publish-images", "mirror publication"],
	]) {
		assert(
			name.includes(
				`github.event_name == 'workflow_run' && github.event.workflow.path == '.github/workflows/${producer}.yml' && format('${prefix} {0} attempt {1}', github.event.workflow_run.id, github.event.workflow_run.run_attempt)`,
			),
		);
	}
	assert.match(name, /\|\| 'mirror' }}$/);
});

for (const status of ["completed", "in_progress"]) {
	test(
		"reuses a canonical " + status + " prepare with the identical source",
		async (t) => {
			const f = fixture(t);
			f.prior.push({ ...f.prepare, id: 72, workflow_id: 63 }, f.prepare);
			f.prepare.status = status;
			if (status !== "completed") f.prepare.conclusion = null;
			await f.execute(() => {
				f.prepare.status = "completed";
				f.prepare.conclusion = "success";
			});
			assert.equal(f.dispatches.length, 0);
			assert.equal(
				JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
				71,
			);
		},
	);
}

test("freeze selects a trusted prepare receipt that becomes visible after 25 minutes", async (t) => {
	const f = fixture(t);
	f.prior.push(f.prepare);
	f.prepare.status = "in_progress";
	f.prepare.conclusion = null;
	const artifacts = f.prepareArtifacts.splice(0);
	let waited = 0;
	await f.select((ms) => {
		waited += ms;
		if (waited >= 26 * 60_000) f.prepareArtifacts.push(...artifacts);
	});
	assert.equal(waited, 26 * 60_000);
	assert.equal(
		JSON.parse(readFileSync(f.parentFile)).prepareRunId,
		f.prepare.id,
	);
	assert.deepEqual(f.dispatches, []);
});

function rerun(f) {
	const first = f.prepare;
	const second = {
		...first,
		run_attempt: 2,
		run_started_at: at(2),
		updated_at: at(2, 40),
	};
	first.conclusion = "failure";
	const firstJobs = f.replies.get(
		"actions/runs/71/attempts/1/jobs?per_page=100",
	)[0].jobs;
	const web = firstJobs.find((job) => job.name === "build (web)");
	web.conclusion = "failure";
	const newWeb = {
		...web,
		id: 7201,
		run_attempt: 2,
		conclusion: "success",
		started_at: at(2, 3),
		completed_at: at(2, 35),
	};
	f.replies.set("actions/runs/71", second);
	f.replies.set("actions/runs/71/attempts/2", second);
	f.replies.set("actions/runs/71/attempts/2/jobs?per_page=100", [
		{ total_count: 1, jobs: [newWeb] },
	]);
	f.prepareArtifacts.find((a) =>
		a.name.startsWith("preview-web-"),
	).name = `preview-web-${sha}-2`;
	f.mirrorJob.name = "mirror preview 71 attempt 2";
	const mirror = {
		...f.mirror,
		run_attempt: 2,
		run_started_at: at(5),
		updated_at: at(5, 10),
	};
	f.mirrors[0] = mirror;
	f.replies.set("actions/runs/81/attempts/2", mirror);
	const mirrorJob = f.replies.get(
		"actions/runs/81/attempts/1/jobs?per_page=100",
	)[0].jobs[0];
	f.replies.set("actions/runs/81/attempts/2/jobs?per_page=100", [
		{ total_count: 1, jobs: [{ ...mirrorJob, run_attempt: 2 }] },
	]);
}

test("a partial prepare rerun and an inherited mirror upload use their actual producing attempts", async (t) => {
	const f = fixture(t);
	rerun(f);
	f.prior.push(f.replies.get("actions/runs/71"));
	await f.execute();
	assert.deepEqual(f.dispatches, []);
	assert.equal(JSON.parse(readFileSync(f.output, "utf8")).source.attempt, 2);
});

test("keeps the producing mirror attempt when a newer attempt's job appears during the wait", async (t) => {
	const f = fixture(t);
	rerun(f);
	f.prior.push(f.replies.get("actions/runs/71"));
	const laterJobsPath = "actions/runs/81/attempts/2/jobs?per_page=100";
	f.replies.set(laterJobsPath, f.jobs([]));
	const [upload] = f.mirrorJob.steps;
	f.mirrorJob.steps = [{ ...upload, status: "pending", conclusion: null }];
	f.artifacts(f.mirror, [
		["mirror-receipt-1", "mirror-receipt.json", f.receipt],
		["mirror-receipt-2", "mirror-receipt.json", f.receipt],
	]);
	const read = f.actions.read;
	const readMirrors = [];
	f.actions.read = (artifact, file) => {
		if (file === "mirror-receipt.json") readMirrors.push(artifact.name);
		return read(artifact, file);
	};
	let waits = 0;

	await f.execute(() => {
		assert.equal(++waits, 1);
		f.mirrorJob.steps = [upload];
		const later = f.mirrors[0];
		const newJob = f.job(later, f.mirrorJob.name, 1, 5, [upload]);
		f.replies.set(laterJobsPath, f.jobs([newJob]));
	});

	assert.equal(waits, 1);
	assert.deepEqual(readMirrors, ["mirror-receipt-1"]);
	assert.deepEqual(f.mirrorDispatches, []);
	assert.equal(JSON.parse(readFileSync(f.output, "utf8")).source.attempt, 2);
});

test("rejects a terminal failure in a previously bound inherited upload view", async (t) => {
	const f = fixture(t);
	rerun(f);
	f.prior.push(f.replies.get("actions/runs/71"));
	const inherited = f.replies.get(
		"actions/runs/81/attempts/2/jobs?per_page=100",
	)[0].jobs[0];
	const [upload] = f.mirrorJob.steps;
	inherited.steps = [{ ...upload, status: "pending", conclusion: null }];
	f.mirrorJob.steps = inherited.steps;
	let waits = 0;

	await assert.rejects(
		f.execute(() => {
			assert.equal(++waits, 1);
			f.mirrorJob.steps = [upload];
			inherited.steps = [{ ...upload, conclusion: "failure" }];
		}),
		/PREVIEW_MIRROR_JOB_INVALID/,
	);

	assert.equal(waits, 1);
	assert.deepEqual(f.mirrorDispatches, []);
	assert.equal(existsSync(f.output), false);
});

test("a delayed mirror of the previous prepare attempt cannot shadow the current attempt's mirror", async (t) => {
	const f = fixture(t);
	rerun(f);
	const stale = { ...f.mirror, id: 80, conclusion: "cancelled" };
	f.mirrors.unshift(stale);
	f.replies.set("actions/runs/80/attempts/1", stale);
	f.replies.set("actions/runs/80/attempts/1/jobs?per_page=100", [
		{
			total_count: 1,
			jobs: [
				{
					...f.mirrorJob,
					run_id: 80,
					name: "mirror preview 71 attempt 1",
					conclusion: "skipped",
					steps: [],
				},
			],
		},
	]);
	await f.execute();
	assert.equal(JSON.parse(readFileSync(f.output, "utf8")).source.attempt, 2);
});

test("an unknown dispatch result cannot be retried or replaced by another run", async (t) => {
	const f = fixture(t);
	const api = f.actions.api;
	f.actions.api = (...args) => {
		const reply = api(...args);
		return args[2] ? { id: 71 } : reply;
	};
	await assert.rejects(f.execute(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	f.prior.push(f.prepare);
	await assert.rejects(f.execute(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	assert.equal(f.dispatches.length, 1);
	assert.equal(existsSync(f.parentFile), false);
	assert.equal(existsSync(f.output), false);
});

test("a timeout after submitting leaves the dispatch unconfirmed and prevents a second POST", async (t) => {
	const f = fixture(t);
	const api = f.actions.api;
	f.actions.api = (...args) => {
		const reply = api(...args);
		if (args[2]) throw new Error("timeout with private transport details");
		return reply;
	};
	await assert.rejects(f.select(), { message: "PREVIEW_DISPATCH_UNCONFIRMED" });
	f.prior.push(f.prepare);
	await assert.rejects(f.select(), { message: "PREVIEW_DISPATCH_UNCONFIRMED" });
	assert.deepEqual(f.dispatches, [dispatchBody]);
	assert.equal(existsSync(f.parentFile), false);
});

for (const useFullJobBudget of [false, true]) {
	test(`the parent observes a queued mirror with ${useFullJobBudget ? "the full runner budget" : "the recorded bootstrap delays"}`, async (t) => {
		const f = fixture(t);
		const workflow = parse(
			readFileSync(".github/workflows/mirror-images.yml", "utf8"),
		);
		const mirrorJobSeconds = workflow.jobs.mirror["timeout-minutes"] * 60;
		const registryWorkSeconds = (10 + 75 + 2) * 60;
		const observedDelays = 23 * 60 + 12 + 41;
		const elapsedSeconds = useFullJobBudget
			? mirrorJobSeconds - 1
			: observedDelays + registryWorkSeconds + 60;
		assert(
			elapsedSeconds > 90 * 60,
			"the old job cancels before the receipt is ready",
		);
		assert(
			mirrorJobSeconds > elapsedSeconds,
			"the job must survive through receipt upload",
		);

		f.mirrors[0] = { ...f.mirror, status: "queued", conclusion: null };
		const queueSeconds = 30 * 60;
		let waited = 0;
		await f.execute((ms) => {
			waited += ms / 1000;
			if (waited < queueSeconds) return;
			f.mirrors[0] =
				waited < queueSeconds + elapsedSeconds
					? { ...f.mirror, status: "in_progress", conclusion: null }
					: f.mirror;
		});
		assert(waited >= queueSeconds + elapsedSeconds);
		assert.equal(existsSync(f.output), true);
		assert.deepEqual(f.mirrorDispatches, []);
	});
}

test("waits for the automatic mirror and ignores unrelated, premature and lookalike runs", async (t) => {
	const f = fixture(t);
	f.mirrors.splice(
		0,
		1,
		...[
			{ workflow_id: 99 },
			{ event: "workflow_dispatch" },
			{ head_branch: "topic" },
			{ path: ".github/workflows/mirror-images.yml@topic" },
			{ head_repository: { full_name: "fork/repo" } },
			{ display_title: "workflow_run | mirror-images | main | 70" },
			{ created_at: at(1, 29) },
		].map((change, i) => ({
			...f.mirror,
			id: 90 + i,
			conclusion: "failure",
			...change,
		})),
	);
	let polls = 0;
	await f.execute(() => {
		assert.equal(polls++, 0);
		f.mirrors.push(f.mirror);
	});
	assert.equal(polls, 1);
});

function addManualMirror(f, id, minute, receipt) {
	const run = f.run(
		id,
		f.replies.get("actions/workflows/mirror-images.yml"),
		"workflow_dispatch",
		"workflow_dispatch | mirror-images | main | 71 | 1",
		minute,
	);
	f.manualMirrors.push(run);
	f.replies.set(`actions/runs/${id}/attempts/1`, run);
	f.replies.set(
		`actions/runs/${id}/attempts/1/jobs?per_page=100`,
		f.jobs([f.job(run, "mirror", 0, minute, f.mirrorJob.steps)]),
	);
	f.artifacts(run, [["mirror-receipt-1", "mirror-receipt.json", receipt]]);
	return run;
}

function failedAutomaticRetry(f) {
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirror.conclusion = "failure";
	f.mirrorJob.conclusion = "failure";
	const failed = {
		...f.mirror,
		run_attempt: 2,
		run_started_at: at(4),
	};
	const job = {
		...f.job(failed, f.mirrorJob.name, 1, 4),
		conclusion: "failure",
	};
	f.mirrors[0] = failed;
	f.replies.set("actions/runs/81/attempts/2", failed);
	f.replies.set("actions/runs/81/attempts/2/jobs?per_page=100", f.jobs([job]));
	return { failed, job };
}

function setRetryCommand(f, command) {
	if (command === "sample-browser-source") {
		writeFileSync(
			f.env.GITHUB_EVENT_PATH,
			JSON.stringify({
				inputs: { ...f.inputs, command },
			}),
		);
		f.env.PREVIEW_SITE_PRECHECK = `51/2/sample/${main}/71/1`;
	}
}

function observeMirrorSelection(t, f) {
	const reads = [];
	const read = f.actions.read;
	f.actions.read = (artifact, file) => {
		if (file === "mirror-receipt.json") reads.push(artifact);
		return read(artifact, file);
	};
	const log = t.mock.method(console, "info");
	return (expectedReceipts, producer) => {
		assert.deepEqual(reads, expectedReceipts);
		assert.deepEqual(f.dispatches, []);
		assert.deepEqual(f.mirrorDispatches, []);
		if (!producer) {
			assert.equal(existsSync(f.output), false);
			return;
		}
		assert.deepEqual(JSON.parse(log.mock.calls.at(-1).arguments[0]), {
			prepareRun: 71,
			attempt: 1,
			...producer,
			status: "passed",
		});
		const { source } = JSON.parse(readFileSync(f.output, "utf8"));
		assert.deepEqual(source, {
			previewSlot: "p1",
			repository,
			branchSha256: createHash("sha256").update(f.inputs.branch).digest("hex"),
			sha,
			releaseRun: 71,
			attempt: 1,
		});
	};
}

for (const command of ["deploy", "sample-browser-source"]) {
	test(`a ${command} parent retry uses an existing successful manual mirror after a verified automatic failure`, async (t) => {
		const f = fixture(t);
		const { failed, job } = failedAutomaticRetry(f);
		setRetryCommand(f, command);
		addManualMirror(f, 83, 7, f.receipt);
		f.replies.get(
			"actions/runs/83/attempts/1/jobs?per_page=100",
		)[0].jobs[0].steps = [];
		const manual = addManualMirror(f, 82, 5, f.receipt);
		manual.run_attempt = 2;
		manual.run_started_at = at(6);
		f.replies.set("actions/runs/82/attempts/1", { ...manual, run_attempt: 1 });
		f.replies.set("actions/runs/82/attempts/2", manual);
		f.replies.set(
			"actions/runs/82/attempts/2/jobs?per_page=100",
			f.jobs([f.job(manual, "mirror", 2, 6, f.mirrorJob.steps)]),
		);
		const [, receipt] = f.artifacts(manual, [
			[
				"mirror-receipt-1",
				"mirror-receipt.json",
				{ ...f.receipt, status: "failed" },
			],
			[
				"mirror-receipt-2",
				"mirror-receipt.json",
				{ ...f.receipt, sourceMode: "ghcr" },
			],
		]);
		const calls = [];
		const api = f.actions.api;
		const read = f.actions.read;
		f.actions.api = (path, ...args) => {
			calls.push(path);
			return api(path, ...args);
		};
		const receipts = [];
		f.actions.read = (artifact, file) => {
			if (file === "mirror-receipt.json") receipts.push(artifact);
			return read(artifact, file);
		};

		await f.execute();

		assert.deepEqual(receipts, [receipt]);
		assert(calls.includes("actions/runs/81/attempts/2/jobs?per_page=100"));
		assert(calls.includes("actions/runs/82/attempts/2/jobs?per_page=100"));
		assert(!calls.includes("actions/runs/81/artifacts?per_page=100"));
		assert.equal(failed.conclusion, "failure");
		assert.equal(job.conclusion, "failure");
		assert.deepEqual(f.dispatches, []);
		assert.deepEqual(f.mirrorDispatches, []);
		const release = JSON.parse(readFileSync(f.output, "utf8"));
		assert.deepEqual(release.source, {
			previewSlot: "p1",
			repository,
			branchSha256: createHash("sha256").update(f.inputs.branch).digest("hex"),
			sha,
			releaseRun: 71,
			attempt: 1,
		});
		const manifests = Object.values(release.manifests);
		assert.equal(manifests.length, 3);
		for (const manifest of manifests) {
			assert.equal(manifest.commitSha, sha);
			assert.equal(manifest.platform, "linux/amd64");
		}
		assert.deepEqual(
			manifests.flatMap(({ images }) => Object.values(images)),
			names.map((name) => ({
				repository: prefix + name,
				digest: digestOf(name),
			})),
		);
	});

	test(`a ${command} parent retry prefers the actual successful automatic rerun to a successful manual mirror`, async (t) => {
		const f = fixture(t);
		const { failed: automatic, job } = failedAutomaticRetry(f);
		setRetryCommand(f, command);
		automatic.conclusion = job.conclusion = "success";
		job.steps = f.mirrorJob.steps;
		addManualMirror(f, 82, 5, f.receipt);
		const [, receipt] = f.artifacts(automatic, [
			[
				"mirror-receipt-1",
				"mirror-receipt.json",
				{ ...f.receipt, status: "failed" },
			],
			["mirror-receipt-2", "mirror-receipt.json", f.receipt],
		]);
		const api = f.actions.api;
		f.actions.api = (path, ...args) => {
			assert(
				!path.startsWith("actions/workflows/62/runs?event=workflow_dispatch"),
				path,
			);
			return api(path, ...args);
		};
		const expectSelection = observeMirrorSelection(t, f);

		await f.execute();

		assert.equal(f.mirror.conclusion, "failure");
		assert.equal(f.mirrorJob.conclusion, "failure");
		assert(Date.parse(job.started_at) >= Date.parse(automatic.run_started_at));
		expectSelection([receipt], { mirrorRun: 81, mirrorAttempt: 2 });
	});
}

function inheritedManualRetry(f) {
	failedAutomaticRetry(f);
	const first = addManualMirror(f, 82, 5, f.receipt);
	const firstJob = f.replies.get(
		"actions/runs/82/attempts/1/jobs?per_page=100",
	)[0].jobs[0];
	const later = { ...first, run_attempt: 2, run_started_at: at(6) };
	const laterJob = { ...firstJob, id: firstJob.id + 1, run_attempt: 2 };
	f.manualMirrors[0] = later;
	f.replies.set("actions/runs/82/attempts/2", later);
	f.replies.set(
		"actions/runs/82/attempts/2/jobs?per_page=100",
		f.jobs([laterJob]),
	);
	return { firstJob, later, laterJob };
}

test("a manual rerun with inherited job times only reads the original producer's receipt", async (t) => {
	for (const shadowReceipt of [false, true]) {
		await t.test(
			shadowReceipt ? "newer receipt exists" : "only original receipt exists",
			async (t) => {
				const f = fixture(t);
				const { later } = inheritedManualRetry(f);
				const entries = [
					["mirror-receipt-1", "mirror-receipt.json", f.receipt],
				];
				if (shadowReceipt)
					entries.push(["mirror-receipt-2", "mirror-receipt.json", f.receipt]);
				const [original] = f.artifacts(later, entries);
				const expectSelection = observeMirrorSelection(t, f);

				await f.execute();

				expectSelection([original], { mirrorRun: 82, mirrorAttempt: 1 });
			},
		);
	}
});

test("a manual rerun cannot establish a producer or substitute a newer receipt from invalid job evidence", async (t) => {
	for (const [label, breakEvidence] of [
		[
			"missing completion time",
			(_f, { laterJob }) => {
				laterJob.completed_at = null;
			},
		],
		[
			"completion time before start",
			(_f, { laterJob }) => {
				laterJob.completed_at = at(5);
			},
		],
		[
			"unconfirmed original job",
			(_f, { firstJob }) => {
				firstJob.completed_at = at(5, 31);
			},
		],
		[
			"original upload failed",
			(_f, { firstJob }) => {
				firstJob.steps = [{ ...firstJob.steps[0], conclusion: "failure" }];
			},
		],
		["original receipt missing", () => {}],
	]) {
		await t.test(label, async (t) => {
			const f = fixture(t);
			const mirrors = inheritedManualRetry(f);
			breakEvidence(f, mirrors);
			const entries = [["mirror-receipt-2", "mirror-receipt.json", f.receipt]];
			if (label !== "original receipt missing") {
				entries.unshift(["mirror-receipt-1", "mirror-receipt.json", f.receipt]);
			}
			f.artifacts(mirrors.later, entries);
			const expectSelection = observeMirrorSelection(t, f);

			await assert.rejects(f.execute(), /PREVIEW_CHILD_FAILED/u);

			expectSelection([]);
		});
	}
});

for (const command of ["deploy", "sample-browser-source"]) {
	test(`the ${command} release CLI stops when a historical manual producer lookup fails`, async (t) => {
		const f = fixture(t);
		inheritedManualRetry(f);
		setRetryCommand(f, command);
		await f.select();
		const dir = f.env.RUNNER_TEMP;
		const calls = join(dir, "gh-calls");
		const failureFile = join(dir, "gh-failure.json");
		const later = addManualMirror(f, 83, 7, f.receipt);
		const receipts = (id) =>
			f.replies.get(`actions/runs/${id}/artifacts?per_page=100`)[0].artifacts;
		for (const artifact of [
			...f.prepareArtifacts,
			...receipts(82),
			...receipts(later.id),
		]) {
			const { file, value } = f.files.get(artifact.id);
			writeFileSync(join(dir, file), JSON.stringify(value));
			const archive = join(dir, artifact.id + ".zip");
			execFileSync("zip", ["-q", archive, file], { cwd: dir });
			const bytes = readFileSync(archive);
			artifact.digest = digestOf(bytes);
			artifact.size_in_bytes = bytes.length;
		}
		writeFileSync(
			join(dir, "replies.json"),
			JSON.stringify({
				endpoints: Object.fromEntries(f.replies),
				manualMirrors: f.manualMirrors,
			}),
		);
		writeFileSync(
			join(dir, "gh"),
			`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const key = process.argv.at(-1).slice("repos/${repository}/".length);
fs.appendFileSync(path.join(__dirname, "gh-calls"), key + "\\n");
const failure = require("./gh-failure.json");
const { endpoints, manualMirrors } = require("./replies.json");
if (key === failure.endpoint) {
  console.error("gh: lookup failed (HTTP " + failure.status + ")");
  process.exitCode = 1;
} else if (key.startsWith("actions/workflows/62/runs?")) {
  const historical = failure.endpoint.endsWith("/zip") ? manualMirrors : manualMirrors.slice(0, 1);
  const runs = key.includes("event=workflow_dispatch") ? historical : [];
  process.stdout.write(JSON.stringify([{ workflow_runs: runs }]));
} else if (key.endsWith("/zip")) {
  process.stdout.write(fs.readFileSync(path.join(__dirname, key.split("/")[2] + ".zip")));
} else if (Object.hasOwn(endpoints, key)) {
  process.stdout.write(JSON.stringify(endpoints[key]));
} else {
  console.error("gh: unexpected request (HTTP 500)");
  process.exitCode = 1;
}
`,
			{ mode: 0o700 },
		);
		const skipPollInterval = join(dir, "skip-poll.cjs");
		writeFileSync(
			skipPollInterval,
			`
require("node:timers/promises").setTimeout = async () => {};
require("node:module").syncBuiltinESMExports();
`,
		);
		const run = (failure) => {
			rmSync(f.output, { force: true });
			rmSync(join(dir, "preview-mirror-51-2.json"), { force: true });
			writeFileSync(calls, "");
			writeFileSync(failureFile, JSON.stringify(failure));
			return spawnSync(
				process.execPath,
				[
					...process.execArgv,
					"--require",
					skipPollInterval,
					"deploy/ack/preview-release.ts",
					f.output,
				],
				{
					env: {
						...f.env,
						PREVIEW_SITE_PRECHECK: f.env.PREVIEW_SITE_PRECHECK ?? "51/2/none",
					},
					encoding: "utf8",
					timeout: 35_000,
				},
			);
		};
		const assertLookupWithoutDispatch = (endpoint) => {
			const queried = readFileSync(calls, "utf8").trim().split("\n");
			assert(queried.includes(endpoint));
			assert(
				!queried.some((key) => key.endsWith("/dispatches")),
				queried.join("\n"),
			);
		};
		for (const suffix of ["", "/jobs?per_page=100"]) {
			const endpoint = "actions/runs/82/attempts/1" + suffix;
			for (const status of [404, 410]) {
				await t.test(`${suffix ? "jobs" : "attempt"} HTTP ${status}`, () => {
					const result = run({ endpoint, status });
					assertLookupWithoutDispatch(endpoint);
					assert.equal(result.status, 1, result.stderr);
					assert.equal(result.stderr.trim(), "PREVIEW_ACTIONS_UNAVAILABLE");
					assert.equal(existsSync(f.output), false);
				});
			}
		}
		await t.test(
			"a genuinely missing receipt allows the next completed historical mirror",
			() => {
				const endpoint = `actions/artifacts/${receipts(82)[0].id}/zip`;
				const result = run({ endpoint, status: 410 });
				assertLookupWithoutDispatch(endpoint);
				assert.equal(result.status, 0, result.stderr);
				assert.deepEqual(JSON.parse(result.stdout), {
					prepareRun: 71,
					attempt: 1,
					mirrorRun: 83,
					mirrorAttempt: 1,
					status: "passed",
				});
			},
		);
	});
}

test("only a trusted terminal failure permits the parent retry to look up historical manual mirrors", async (t) => {
	for (const [label, change, error] of [
		[
			"first parent attempt",
			(f) => {
				f.env.GITHUB_RUN_ATTEMPT = "1";
			},
			/PREVIEW_CHILD_FAILED/u,
		],
		[
			"cancelled automatic",
			(_f, { failed }) => {
				failed.conclusion = "cancelled";
			},
			/PREVIEW_CHILD_FAILED/u,
		],
		[
			"unknown status",
			(_f, { failed }) => {
				failed.status = "unknown";
			},
			/PREVIEW_CHILD_INVALID/u,
		],
		[
			"foreign repository",
			(_f, { failed }) => {
				failed.head_repository = { full_name: "other/repo" };
			},
			/PREVIEW_MIRROR_UNTRUSTED/u,
		],
		[
			"wrong workflow",
			(_f, { failed }) => {
				failed.workflow_id = 63;
			},
			/PREVIEW_MIRROR_UNTRUSTED/u,
		],
		[
			"wrong event",
			(_f, { failed }) => {
				failed.event = "workflow_dispatch";
			},
			/PREVIEW_MIRROR_UNTRUSTED/u,
		],
		[
			"untrusted ancestry",
			(f, { failed, job }) => {
				failed.head_sha = job.head_sha = "c".repeat(40);
				f.replies.set(`compare/${failed.head_sha}...${main}`, {
					status: "diverged",
				});
			},
			/MIRROR_RUN_SOURCE_NOT_ON_MAIN/u,
		],
		[
			"wrong attempt metadata",
			(f, { failed }) => {
				f.replies.set("actions/runs/81/attempts/2", {
					...failed,
					run_attempt: 1,
				});
			},
			/PREVIEW_MIRROR_UNTRUSTED/u,
		],
		[
			"wrong attempt title",
			(f, { failed }) => {
				f.replies.set("actions/runs/81/attempts/2", {
					...failed,
					display_title: "workflow_run | mirror-images | main | 70",
				});
			},
			/PREVIEW_MIRROR_UNTRUSTED/u,
		],
		[
			"missing job",
			(f) => {
				f.replies.set(
					"actions/runs/81/attempts/2/jobs?per_page=100",
					f.jobs([]),
				);
			},
			/PREVIEW_MIRROR_JOB_INVALID/u,
		],
		[
			"wrong job attempt",
			(_f, { job }) => {
				job.run_attempt = 1;
			},
			/MIRROR_PREVIEW_JOB_INVALID/u,
		],
		[
			"wrong Prepare run",
			(_f, { job }) => {
				job.name = "mirror preview 70 attempt 1";
			},
			/PREVIEW_MIRROR_JOB_INVALID/u,
		],
		[
			"wrong Prepare attempt",
			(_f, { job }) => {
				job.name = "mirror preview 71 attempt 2";
			},
			/PREVIEW_MIRROR_JOB_INVALID/u,
		],
		[
			"incomplete job",
			(_f, { job }) => {
				job.status = "in_progress";
				job.conclusion = null;
			},
			/PREVIEW_CHILD_FAILED/u,
		],
		[
			"skipped job",
			(_f, { job }) => {
				job.conclusion = "skipped";
			},
			/PREVIEW_CHILD_FAILED/u,
		],
		[
			"invalid job times",
			(_f, { job }) => {
				job.completed_at = at(4);
			},
			/PREVIEW_MIRROR_JOB_INVALID/u,
		],
		[
			"job lookup unavailable",
			(f) => {
				const api = f.actions.api;
				f.actions.api = (path, ...args) => {
					if (path === "actions/runs/81/attempts/2/jobs?per_page=100")
						throw new Error("PREVIEW_ACTIONS_UNAVAILABLE");
					return api(path, ...args);
				};
			},
			/PREVIEW_ACTIONS_UNAVAILABLE/u,
		],
	]) {
		await t.test(label, async (t) => {
			const f = fixture(t);
			const automatic = failedAutomaticRetry(f);
			addManualMirror(f, 82, 5, f.receipt);
			change(f, automatic);
			await f.select();
			const api = f.actions.api;
			f.actions.api = (path, ...args) => {
				assert(
					!path.startsWith("actions/workflows/62/runs?event=workflow_dispatch"),
					path,
				);
				return api(path, ...args);
			};

			await assert.rejects(f.execute(), error);
			assert.equal(existsSync(f.output), false);
			assert.deepEqual(f.dispatches, []);
			assert.deepEqual(f.mirrorDispatches, []);
		});
	}
});

test("a verified automatic failure still fails when historical mirrors have no acceptable completed receipt", async (t) => {
	const artifactsPath = "actions/runs/82/artifacts?per_page=100";
	const jobsPath = "actions/runs/82/attempts/1/jobs?per_page=100";
	for (const [label, change] of [
		[
			"missing run",
			(f) => {
				f.manualMirrors.length = 0;
			},
		],
		[
			"manual in progress",
			(_f, run) => {
				run.status = "in_progress";
				run.conclusion = null;
			},
		],
		[
			"manual failed",
			(_f, run) => {
				run.conclusion = "failure";
			},
		],
		[
			"wrong Prepare attempt",
			(_f, run) => {
				run.display_title = "workflow_dispatch | mirror-images | main | 71 | 2";
			},
		],
		[
			"wrong source",
			(f) => {
				f.receipt.sourceSha = main;
			},
		],
		[
			"wrong slot",
			(f) => {
				f.receipt.previewSlot = "p2";
			},
		],
		[
			"wrong image digest",
			(f) => {
				f.receipt.images[0].digest = digestOf("other");
			},
		],
		[
			"missing image",
			(f) => {
				f.receipt.images.pop();
			},
		],
		[
			"wrong job",
			(f) => {
				f.replies.get(jobsPath)[0].jobs[0].name = "other";
			},
		],
		[
			"upload pending",
			(f) => {
				f.replies.get(jobsPath)[0].jobs[0].steps = [];
			},
		],
		[
			"upload failed",
			(f) => {
				f.replies.get(jobsPath)[0].jobs[0].steps = [
					{
						name: "Upload mirror receipt",
						status: "completed",
						conclusion: "failure",
					},
				];
			},
		],
		[
			"wrong artifact attempt",
			(f) => {
				f.replies.get(artifactsPath)[0].artifacts[0].name = "mirror-receipt-2";
			},
		],
		[
			"missing artifact",
			(f) => {
				f.replies.get(artifactsPath)[0].artifacts.length = 0;
			},
		],
		[
			"expired artifact",
			(f) => {
				f.replies.get(artifactsPath)[0].artifacts[0].expired = true;
			},
		],
		[
			"foreign artifact",
			(f) => {
				f.replies.get(artifactsPath)[0].artifacts[0].workflow_run.id = 81;
			},
		],
		[
			"artifact digest mismatch",
			(f) => {
				const read = f.actions.read;
				f.actions.read = (artifact, file) => {
					if (file === "mirror-receipt.json")
						throw new Error("PREVIEW_ARTIFACT_DIGEST_INVALID");
					return read(artifact, file);
				};
			},
		],
	]) {
		await t.test(label, async (t) => {
			const f = fixture(t);
			failedAutomaticRetry(f);
			change(f, addManualMirror(f, 82, 5, f.receipt));

			await assert.rejects(f.execute(), /PREVIEW_CHILD_FAILED/u);
			assert.equal(existsSync(f.output), false);
			assert.deepEqual(f.dispatches, []);
			assert.deepEqual(f.mirrorDispatches, []);
		});
	}
});

test("manual receipt discovery errors after a verified automatic failure propagate without dispatch", async (t) => {
	const f = fixture(t);
	failedAutomaticRetry(f);
	const api = f.actions.api;
	f.actions.api = (path, ...args) => {
		if (path.startsWith("actions/workflows/62/runs?event=workflow_dispatch")) {
			throw new Error("PREVIEW_ACTIONS_UNAVAILABLE");
		}
		return api(path, ...args);
	};

	await assert.rejects(f.execute(), /PREVIEW_ACTIONS_UNAVAILABLE/u);
	assert.equal(existsSync(f.output), false);
	assert.deepEqual(f.dispatches, []);
	assert.deepEqual(f.mirrorDispatches, []);
});

test("waits for the selected automatic mirror even when it disappears from discovery", async (t) => {
	const f = fixture(t);
	const [upload] = f.mirrorJob.steps;
	f.mirrorJob.steps = [{ ...upload, status: "in_progress", conclusion: null }];
	let waits = 0;

	await f.execute(() => {
		assert.equal(existsSync(f.output), false);
		assert.deepEqual(f.mirrorDispatches, []);
		f.mirrors.length = 0;
		if (++waits === 2) f.mirrorJob.steps = [upload];
		assert(waits <= 2);
	});

	assert.equal(waits, 2);
	assert.deepEqual(f.mirrorDispatches, []);
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
});

test("a parent retry spends the existing budget on a historical manual mirror with missing steps", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirrors.length = 0;
	const manual = addManualMirror(f, 82, 5, f.receipt);
	const jobsPath = `actions/runs/${manual.id}/attempts/1/jobs?per_page=100`;
	f.replies.get(jobsPath)[0].jobs[0].steps = [];
	let waited = 0;

	await assert.rejects(
		f.execute((ms) => {
			waited += ms;
		}),
		/PREVIEW_CHILD_TIMEOUT/,
	);

	assert.equal(waited, 210 * 60_000);
	assert.deepEqual(f.mirrorDispatches, []);
	assert.equal(existsSync(f.output), false);
});

test("rejects a replacement job in the selected historical mirror attempt", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirrors.length = 0;
	const manual = addManualMirror(f, 82, 5, f.receipt);
	const jobsPath = `actions/runs/${manual.id}/attempts/1/jobs?per_page=100`;
	const job = f.replies.get(jobsPath)[0].jobs[0];
	const [upload] = job.steps;
	job.steps = [{ ...upload, status: "pending", conclusion: null }];
	let waits = 0;

	await assert.rejects(
		f.execute(() => {
			assert.equal(++waits, 1);
			f.replies.set(
				jobsPath,
				f.jobs([{ ...job, id: job.id + 1, steps: [upload] }]),
			);
		}),
		/PREVIEW_MIRROR_JOB_INVALID/,
	);

	assert.equal(waits, 1);
	assert.deepEqual(f.mirrorDispatches, []);
	assert.equal(existsSync(f.output), false);
});

test("a parent retry skips a bound historical mirror whose completed upload has the wrong digest", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirrors.length = 0;
	const mismatched = structuredClone(f.receipt);
	mismatched.images[0].digest = digestOf("other build");
	addManualMirror(f, 82, 5, mismatched);
	const job = f.replies.get("actions/runs/82/attempts/1/jobs?per_page=100")[0]
		.jobs[0];
	const [upload] = job.steps;
	job.steps = [{ ...upload, status: "pending", conclusion: null }];
	const reads = [];
	const read = f.actions.read;
	f.actions.read = (artifact, file) => {
		if (file === "mirror-receipt.json") reads.push(artifact.workflow_run.id);
		return read(artifact, file);
	};
	let waits = 0;

	await f.execute(() => {
		assert.equal(++waits, 1);
		assert.deepEqual(reads, []);
		job.steps = [upload];
		addManualMirror(f, 83, 6, f.receipt);
	});

	assert.equal(waits, 1);
	assert.deepEqual(reads, [82, 83]);
	assert.deepEqual(f.mirrorDispatches, []);
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
});

for (const [evidence, conclusion, alterReceipt, expectedReads] of [
	["failed upload", "failure", null, [82]],
	["skipped upload", "skipped", null, [82]],
	[
		"wrong digest",
		"success",
		(receipt) => {
			receipt.images[0].digest = digestOf("wrong image");
		},
		[83, 82],
	],
	[
		"wrong receipt",
		"success",
		(receipt) => {
			receipt.previewSlot = "p2";
		},
		[83, 82],
	],
	["valid receipt", "success", null, [83]],
]) {
	for (const waitsForUpload of [false, true]) {
		test(`historical mirror handles ${evidence} ${waitsForUpload ? "after pending" : "on first read"}`, async (t) => {
			const f = fixture(t);
			f.env.GITHUB_RUN_ATTEMPT = "2";
			f.prior.push(f.prepare);
			f.mirrors.length = 0;
			const receipt = structuredClone(f.receipt);
			alterReceipt?.(receipt);
			addManualMirror(f, 83, 6, receipt);
			addManualMirror(f, 82, 5, f.receipt);
			const job = f.replies.get(
				"actions/runs/83/attempts/1/jobs?per_page=100",
			)[0].jobs[0];
			const [upload] = job.steps;
			const completedUpload = { ...upload, conclusion };
			job.steps = [
				waitsForUpload
					? { ...upload, status: "pending", conclusion: null }
					: completedUpload,
			];
			const reads = [];
			const read = f.actions.read;
			f.actions.read = (artifact, file) => {
				if (file === "mirror-receipt.json")
					reads.push(artifact.workflow_run.id);
				return read(artifact, file);
			};
			let waits = 0;

			await f.execute(() => {
				assert.equal(++waits, Number(waitsForUpload));
				assert.deepEqual(reads, []);
				job.steps = [completedUpload];
			});

			assert.equal(waits, Number(waitsForUpload));
			assert.deepEqual(reads, expectedReads);
			assert.deepEqual(f.mirrorDispatches, []);
			assert.equal(
				JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
				71,
			);
		});
	}
}

test("a parent retry consumes a manual mirror that finished after the parent timed out", async (t) => {
	const f = fixture(t);
	f.mirrors.length = 0;
	await assert.rejects(
		f.execute(async () => {}),
		/PREVIEW_CHILD_TIMEOUT/,
	);
	assert.equal(f.mirrorDispatches.length, 1);
	rmSync(f.parentFile);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	addManualMirror(f, 82, 5, f.receipt);
	const api = f.actions.api;
	f.actions.api = (path, ...args) => {
		if (path.startsWith("actions/workflows/62/runs?event=workflow_dispatch")) {
			const query = new URLSearchParams(path.split("?")[1]);
			assert.equal(query.get("created"), ">=" + at(1, 30));
		}
		return api(path, ...args);
	};
	await f.execute(async () => {});
	assert.equal(f.dispatches.length, 1);
	assert.equal(f.mirrorDispatches.length, 1);
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
});

test("a parent retry dispatches a fresh mirror when historical runs cannot prove the selected build", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirrors.length = 0;
	addManualMirror(f, 82, 4, f.receipt).display_title =
		"workflow_dispatch | mirror-images | main | 70 | 1";
	addManualMirror(f, 83, 5, f.receipt).display_title =
		"workflow_dispatch | mirror-images | main | 71 | 2";
	addManualMirror(f, 84, 6, f.receipt).conclusion = "cancelled";
	addManualMirror(f, 85, 7, { ...f.receipt, previewSlot: "p2" });
	addManualMirror(f, 86, 8, { ...f.receipt, sourceSha: main });
	const changed = structuredClone(f.receipt);
	changed.images[0].digest = digestOf("other build");
	addManualMirror(f, 87, 9, changed);
	const api = f.actions.api;
	f.actions.api = (...args) => {
		const reply = api(...args);
		if (args[0] === "actions/workflows/62/dispatches") {
			// Subsequent polls only see runs created after the new dispatch.
			f.manualMirrors.length = 0;
			addManualMirror(f, 88, 10, f.receipt);
		}
		return reply;
	};
	await f.execute(async () => {});
	assert.deepEqual(f.mirrorDispatches, [
		{ ref: "main", inputs: { publish_run_id: "71", publish_attempt: "1" } },
	]);
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
});

test("a parent retry can use a completed manual mirror while the automatic mirror is queued", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirrors[0] = { ...f.mirror, status: "queued", conclusion: null };
	addManualMirror(f, 82, 5, f.receipt);
	await f.execute();
	assert.deepEqual(f.mirrorDispatches, []);
});

test("a parent retry finds a historical manual mirror that completes after the first poll", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirrors[0] = { ...f.mirror, status: "queued", conclusion: null };
	const manual = addManualMirror(f, 82, 5, f.receipt);
	manual.status = "in_progress";
	manual.conclusion = null;
	let waits = 0;
	await f.execute(() => {
		assert.equal(++waits, 1);
		manual.status = "completed";
		manual.conclusion = "success";
	});
	assert.equal(f.mirrorDispatches.length, 0);
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
});

test("a source check receipt cannot satisfy preview recovery", async (t) => {
	const f = fixture(t);
	failedAutomaticRetry(f);
	const manual = addManualMirror(f, 82, 5, f.receipt);
	f.artifacts(manual, [
		[
			"mirror-source-check-1",
			"mirror-source-check.json",
			{
				schemaVersion: 1,
				kind: "mirror-source-check",
				sourceMode: "ghcr",
				status: "verified",
			},
		],
	]);
	await assert.rejects(f.execute(), /PREVIEW_CHILD_FAILED/);
	assert.equal(existsSync(f.output), false);
});

test("a parent retry with no manual receipt keeps waiting for the queued automatic mirror", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.mirrors[0] = { ...f.mirror, status: "queued", conclusion: null };
	let waits = 0;
	await f.execute(() => {
		if (++waits === 3) f.mirrors[0] = f.mirror;
		assert(waits <= 3);
	});
	assert.equal(waits, 3);
	assert.deepEqual(f.mirrorDispatches, []);
});

test("dispatches one bound mirror fallback when workflow_run is missing", async (t) => {
	const f = fixture(t);
	f.mirrors.length = 0;
	const manual = addManualMirror(f, 82, 5, f.receipt);
	f.replies.set("actions/runs/82/attempts/1", {
		...manual,
		created_at: at(5, 1),
	});
	await f.execute(async () => {});
	assert.deepEqual(f.mirrorDispatches, [
		{
			ref: "main",
			inputs: { publish_run_id: "71", publish_attempt: "1" },
		},
	]);
	const checkpoint = JSON.parse(
		readFileSync(join(f.env.RUNNER_TEMP, "preview-mirror-51-1.json"), "utf8"),
	);
	assert.deepEqual(checkpoint, {
		previewSlot: "p1",
		slot: "p1",
		mainSha: main,
		sourceSha: sha,
		branchSha256: createHash("sha256").update("feature/p1").digest("hex"),
		parentRunId: 51,
		parentAttempt: 1,
		prepareRunId: 71,
		prepareAttempt: 1,
		workflowId: 62,
		dispatchedAt: checkpoint.dispatchedAt,
	});
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
	await f.execute(async () => {});
	assert.equal(f.mirrorDispatches.length, 1);
});

test("waits on the dispatched manual mirror while native upload steps arrive", async (t) => {
	const f = fixture(t);
	f.mirrors.length = 0;
	addManualMirror(f, 82, 5, f.receipt);
	const jobsPath = "actions/runs/82/attempts/1/jobs?per_page=100";
	const job = f.replies.get(jobsPath)[0].jobs[0];
	const [upload] = job.steps;
	const setup = {
		name: "Set up job",
		status: "completed",
		conclusion: "success",
	};
	const snapshots = [
		[],
		[setup],
		[setup, { ...upload, status: "pending", conclusion: null }],
		[setup, upload],
	];
	let reads = 0;
	const api = f.actions.api;
	f.actions.api = (path, ...args) => {
		const result = api(path, ...args);
		if (path === jobsPath) {
			assert(reads < snapshots.length);
			job.steps = snapshots[reads++];
		}
		return result;
	};
	const read = f.actions.read;
	f.actions.read = (artifact, file) => {
		if (file === "mirror-receipt.json") assert.equal(reads, snapshots.length);
		return read(artifact, file);
	};

	await f.execute(() => assert.equal(existsSync(f.output), false));

	assert.equal(reads, snapshots.length);
	assert.equal(f.mirrorDispatches.length, 1);
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
});

test("uses the validated manual mirror attempt when a later attempt has no mirror job", async (t) => {
	const f = fixture(t);
	f.mirrors.length = 0;
	const manual = f.run(
		82,
		{
			id: 62,
			name: "Mirror images",
			path: ".github/workflows/mirror-images.yml",
		},
		"workflow_dispatch",
		"workflow_dispatch | mirror-images | main | 71 | 1",
		5,
	);
	manual.run_attempt = 2;
	f.manualMirrors.push(manual);
	f.replies.set("actions/runs/82/attempts/2", manual);
	f.replies.set("actions/runs/82/attempts/1", { ...manual, run_attempt: 1 });
	f.replies.set("actions/runs/82/attempts/2/jobs?per_page=100", f.jobs([]));
	f.replies.set(
		"actions/runs/82/attempts/1/jobs?per_page=100",
		f.jobs([
			f.job({ ...manual, run_attempt: 1 }, "mirror", 0, 5, [
				{
					name: "Upload mirror receipt",
					status: "completed",
					conclusion: "success",
				},
			]),
		]),
	);
	f.artifacts({ ...manual, run_attempt: 1 }, [
		["mirror-receipt-1", "mirror-receipt.json", f.receipt],
	]);
	await f.execute(async () => {});
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
		71,
	);
});

test("a missing mirror retries polling after one fallback dispatch", async (t) => {
	const f = fixture(t);
	f.mirrors.length = 0;
	let waits = 0;
	await assert.rejects(
		f.execute(() => {
			assert(++waits <= 420);
		}),
		/PREVIEW_CHILD_TIMEOUT/,
	);
	assert(waits > 0);
	assert.equal(f.dispatches.length, 1);
	assert.deepEqual(f.mirrorDispatches, [
		{
			ref: "main",
			inputs: { publish_run_id: "71", publish_attempt: "1" },
		},
	]);
	assert.equal(f.mirrorDispatches.length, 1);
	assert.equal(existsSync(f.output), false);
});

test("rejects a fallback mirror for a different prepare attempt", async (t) => {
	const f = fixture(t);
	f.mirrors.length = 0;
	const manual = f.run(
		82,
		{
			id: 62,
			name: "Mirror images",
			path: ".github/workflows/mirror-images.yml",
		},
		"workflow_dispatch",
		"workflow_dispatch | mirror-images | main | 71 | 2",
		5,
	);
	f.manualMirrors.push(manual);
	f.replies.set("actions/runs/82/attempts/1", manual);
	f.replies.set(
		"actions/runs/82/attempts/1/jobs?per_page=100",
		f.jobs([f.job(manual, "mirror", 0, 5)]),
	);
	f.artifacts(manual, [["mirror-receipt-1", "mirror-receipt.json", f.receipt]]);
	await assert.rejects(
		f.execute(async () => {}),
		/PREVIEW_CHILD_TIMEOUT/,
	);
	assert.equal(f.mirrorDispatches.length, 1);
	assert.equal(existsSync(f.output), false);
});

test("selected prepare waits for queued metadata before accepting the completed run", async (t) => {
	const f = fixture(t);
	f.replies.set("actions/runs/71", { id: 71, status: "queued" });
	let waits = 0;
	await f.execute(async () => {
		waits += 1;
		assert(waits <= 2);
		f.replies.set(
			"actions/runs/71",
			waits === 1 ? { ...f.prepare, status: "queued" } : f.prepare,
		);
	});
	assert.equal(waits, 2);
	assert.equal(existsSync(f.output), true);
});

test("the parent observes the full build chain and mirror after bounded queues", async (t) => {
	const f = fixture(t);
	const workflow = parse(
		readFileSync(".github/workflows/prepare-preview-images.yml", "utf8"),
	);
	const buildMinutes = ["plan", "registry_target", "build"].reduce(
		(total, job) => total + workflow.jobs[job]["timeout-minutes"],
		0,
	);
	assert.equal(buildMinutes, 65);
	const buildObservedMs = (buildMinutes + 10 + 4.5) * 60_000;
	const mirrorObservedMs = (175 + 15 + 4.5) * 60_000;
	f.replies.set("actions/runs/71", { id: 71, status: "queued" });
	f.mirrors[0] = { ...f.mirror, status: "queued", conclusion: null };

	let waited = 0;
	await f.execute((ms) => {
		waited += ms;
		if (waited >= buildObservedMs) f.replies.set("actions/runs/71", f.prepare);
		if (waited >= buildObservedMs + mirrorObservedMs) f.mirrors[0] = f.mirror;
	});
	assert.equal(waited, buildObservedMs + mirrorObservedMs);
	assert.equal(existsSync(f.output), true);
	assert.deepEqual(f.mirrorDispatches, []);
});

const digestError =
	/PREVIEW_MIRROR_IMAGE_MISMATCH|PREVIEW_MIRROR_RECEIPT_INVALID/;
for (const [label, change, error] of [
	[
		"substituted dispatch ID",
		(f) => {
			f.replies.set("actions/runs/71", { id: 72, status: "queued" });
		},
		/PREVIEW_PREPARE_UNTRUSTED/,
	],
	[
		"wrong workflow definition",
		(f) => {
			f.replies.get("actions/workflows/mirror-images.yml").path += "@fork";
		},
		/PREVIEW_WORKFLOW_UNTRUSTED/,
	],
	[
		"failed prepare",
		(f) => {
			f.prepare.conclusion = "failure";
		},
		/PREVIEW_CHILD_FAILED/,
	],
	[
		"cancelled mirror",
		(f) => {
			f.mirror.conclusion = "cancelled";
		},
		/PREVIEW_CHILD_FAILED/,
	],
	[
		"failed mirror upload step",
		(f) => {
			f.mirrorJob.steps[0].conclusion = "failure";
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"untrusted mirror executor",
		(f) => {
			f.mirror.head_sha = "c".repeat(40);
			f.replies.set(`compare/${f.mirror.head_sha}...${main}`, {
				status: "diverged",
			});
		},
		/MIRROR_RUN_SOURCE_NOT_ON_MAIN/,
	],
	[
		"wrong prepared source",
		(f) => {
			f.files.get(f.prepareArtifacts[0].id).value.sourceSha = main;
		},
		/MIRROR_PREVIEW_ARTIFACT_MISSING|PREVIEW_PLAN_INVALID/,
	],
	[
		"wrong GHCR source",
		(f) => {
			f.rows[0].source = "foreign.invalid/web@" + f.rows[0].digest;
		},
		/MIRROR_PREVIEW_IMAGE_MISMATCH/,
	],
	[
		"shared mirror receipt",
		(f) => {
			f.receipt.schemaVersion = 1;
			delete f.receipt.previewSlot;
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
	[
		"wrong mirror repository slot",
		(f) => {
			f.receipt.previewSlot = "p2";
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
	[
		"mirror SHA",
		(f) => {
			f.receipt.sourceSha = main;
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
	[
		"other upstream run",
		(f) => {
			f.mirrorJob.name = "mirror preview 72 attempt 1";
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"other upstream attempt",
		(f) => {
			f.mirrorJob.name = "mirror preview 71 attempt 2";
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"mirror attempt starting before its run was created",
		(f) => {
			f.replies.set("actions/runs/81/attempts/1", {
				...f.mirror,
				run_started_at: at(2, 59),
			});
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"mirror attempt metadata for a different run",
		(f) => {
			f.replies.set("actions/runs/81/attempts/1", { ...f.mirror, id: 82 });
		},
		/PREVIEW_MIRROR_UNTRUSTED/,
	],
	[
		"wrong mirror attempt artifact",
		(f) => {
			f.mirrorArtifacts[0].name = "mirror-receipt-2";
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"missing producing job",
		(f) => {
			f.replies.get(
				"actions/runs/81/attempts/1/jobs?per_page=100",
			)[0].jobs[0].name = "other";
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"artifact from another run",
		(f) => {
			f.mirrorArtifacts[0].workflow_run.id++;
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"expired receipt",
		(f) => {
			f.mirrorArtifacts[0].expired = true;
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"duplicate receipt",
		(f) => {
			f.mirrorArtifacts.push(f.mirrorArtifacts[0]);
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"passed receipt with only seven images",
		(f) => {
			f.receipt.images.splice(7);
		},
		digestError,
	],
	[
		"missing custom base",
		(f) => {
			f.receipt.images.splice(5, 1);
		},
		digestError,
	],
	[
		"duplicate image",
		(f) => {
			f.receipt.images[5] = f.receipt.images[0];
		},
		digestError,
	],
	[
		"mixed digests",
		(f) => {
			f.receipt.images[5].digest = digestOf("other");
		},
		digestError,
	],
	[
		"failed image in passed receipt",
		(f) => {
			f.receipt.images[5].status = "failed";
		},
		digestError,
	],
	[
		"failed receipt",
		(f) => {
			f.receipt.status = "failed";
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
	[
		"malformed receipt",
		(f) => {
			f.files.get(f.mirrorArtifacts[0].id).value = [];
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
]) {
	test("rejects " + label + " before writing the release", async (t) => {
		const f = fixture(t);
		change(f);
		await assert.rejects(f.execute(), error);
		assert.equal(existsSync(f.output), false);
	});
}

function fakeReleaseApi(f) {
	const dir = f.env.RUNNER_TEMP;
	const responses = join(dir, "responses.json");
	writeFileSync(
		join(dir, "gh"),
		`#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const args = process.argv.slice(2);
{
  assert.deepEqual(args.splice(0, 5), ["api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2026-03-10"]);
  const endpoint = args.pop();
  assert(endpoint.startsWith("repos/${repository}/"));
  const key = endpoint.slice("repos/${repository}/".length);
  if (key === "actions/workflows/61/dispatches") {
    assert.deepEqual(args, ["--method", "POST", "--input", "-"]);
    fs.writeFileSync(path.join(dir, "dispatch"), fs.readFileSync(0), { flag: "wx" });
    process.stdout.write('{"workflow_run_id":71}');
  } else if (key.startsWith("actions/artifacts/")) {
    assert.match(key, /^actions\\/artifacts\\/[0-9]+\\/zip$/u);
    process.stdout.write(fs.readFileSync(path.join(dir, key.split("/")[2] + ".zip")));
  } else if (key === "actions/runs/69/artifacts?per_page=100") {
    console.error("gh: Not Found (HTTP 404)");
    process.exitCode = 1;
  } else {
    let reply = require("./responses.json")[key];
    if (key.startsWith("actions/workflows/61/runs?")) {
      assert(!fs.existsSync(path.join(dir, "dispatch")), "unexpected prepare discovery after dispatch");
      const stale = require("./responses.json")["actions/runs/70/attempts/1"];
      reply = [{ workflow_runs: stale ? [{ ...stale, id: 69 }, stale] : [] }];
    }
    if (key.startsWith("actions/workflows/62/runs?")) reply = [{ workflow_runs: [require("./responses.json")["actions/runs/81"]] }];
    assert(reply);
    assert.deepEqual(args, Array.isArray(reply) ? ["--paginate", "--slurp"] : []);
    process.stdout.write(JSON.stringify(reply));
  }
}
`,
		{ mode: 0o700 },
	);
	return (...artifacts) => {
		for (const a of artifacts) {
			const { file, value } = f.files.get(a.id);
			if (join(dir, file) !== f.parentFile)
				writeFileSync(join(dir, file), JSON.stringify(value));
			const archive = join(dir, `${a.id}.zip`);
			execFileSync("zip", ["-q", archive, file], { cwd: dir });
			const bytes = readFileSync(archive);
			a.digest = digestOf(bytes);
			a.size_in_bytes = bytes.length;
		}
		writeFileSync(responses, JSON.stringify(Object.fromEntries(f.replies)));
	};
}

test("p3 install CLI binds the uploaded parent ZIP before Resolve and the child reads it without waiting for parent completion", async (t) => {
	const f = installFixture(t);
	const dir = f.env.RUNNER_TEMP;
	const publish = fakeReleaseApi(f);
	const run = (...args) =>
		spawnSync(
			process.execPath,
			[
				"--import",
				`data:text/javascript,Date.now=()=>${Date.now()}`,
				"deploy/ack/preview-release.ts",
				...args,
			],
			{ env: f.env, encoding: "utf8" },
		);
	publish();
	const frozen = run("prepare", f.parentFile);
	assert.equal(frozen.status, 0, frozen.stderr);
	const parent = JSON.parse(readFileSync(f.parentFile));
	const dispatch = JSON.parse(readFileSync(join(dir, "dispatch")));
	assert.equal(dispatch.inputs.source_sha, parent.sourceSha);
	assert.equal(parent.prepareOrigin, "dispatched");
	const workflow = {
		id: 60,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	const current = f.run(
		51,
		workflow,
		"workflow_dispatch",
		"deploy-preview | p3 | deploy",
		0,
	);
	current.status = "in_progress";
	current.conclusion = null;
	const uploaded = uploadParent(f);
	f.replies.set("actions/workflows/deploy-preview.yml", workflow);
	f.replies.set("actions/runs/51", current);
	f.replies.set("actions/runs/51/attempts/1", current);
	f.replies.set(`compare/${parent.sourceSha}...${main}?per_page=1`, {
		status: "ahead",
	});
	f.replies.set(
		"actions/runs/51/artifacts?name=preview-parent-source-1&per_page=2",
		{ total_count: 1, artifacts: uploaded },
	);
	publish(...uploaded);
	const event = join(dir, "child.json");
	writeFileSync(event, JSON.stringify(dispatch));
	await previewSource(
		"plan",
		{
			...f.env,
			GITHUB_RUN_ID: "71",
			GITHUB_EVENT_PATH: event,
			GH_TOKEN: "fixture",
			GITHUB_WORKFLOW_REF: f.env.GITHUB_WORKFLOW_REF.replace(
				"deploy-preview.yml",
				"prepare-preview-images.yml",
			),
		},
		() => assert.fail("unexpected wait"),
	);
	const child = JSON.parse(readFileSync(join(dir, "preview-source.json")));
	assert.equal(child.sourceSha, parent.sourceSha);
	f.files.get(f.prepareArtifacts[0].id).value = child;
	publish(...f.prepareArtifacts, ...f.mirrorArtifacts);
	const resolved = run(f.output);
	assert.equal(resolved.status, 0, resolved.stderr);
	const release = JSON.parse(readFileSync(f.output));
	assert.equal(release.source.releaseRun, parent.prepareRunId);
	assert.equal(release.source.attempt, parent.prepareAttempt);
	assert.equal(
		reuseP3Admission(release, f.env, { read: () => JSON.stringify(parent) }),
		false,
	);
	rmSync(f.output);
	writeFileSync(join(dir, `${uploaded[0].id}.zip`), "corrupt upload");
	assert.equal(run(f.output).stderr.trim(), "PREVIEW_ARTIFACT_DIGEST_INVALID");
	assert.equal(existsSync(f.output), false);
});

test("the prepare CLI dispatches once and the release CLI consumes its receipt and digest-checked ZIPs", (t) => {
	const f = fixture(t);
	const dir = f.env.RUNNER_TEMP;
	const stale = f.previousPrepare();
	const publish = fakeReleaseApi(f);
	publish(...stale, ...f.prepareArtifacts, ...f.mirrorArtifacts);
	writeFileSync(
		join(dir, stale.at(-1).id + ".zip"),
		"private corrupt prior image",
	);
	const parentFile = join(dir, "preview-parent-source.json");
	let siteCheck = "51/2/none";
	const run = (...args) =>
		spawnSync(
			process.execPath,
			[...process.execArgv, "deploy/ack/preview-release.ts", ...args],
			{ env: { ...f.env, PREVIEW_SITE_PRECHECK: siteCheck }, encoding: "utf8" },
		);
	for (const args of [["prepare", parentFile], [f.output]]) {
		const stale = run(...args);
		assert.equal(stale.status, 1);
		assert.equal(stale.stderr.trim(), "PREVIEW_BROWSER_SITE_INVALID");
		assert.equal(existsSync(join(dir, "dispatch")), false);
	}
	siteCheck = "51/1/none";
	const missing = run(f.output);
	assert.equal(missing.status, 1);
	assert.equal(missing.stderr.trim(), "PREVIEW_PARENT_SOURCE_MISSING");
	assert.equal(existsSync(join(dir, "dispatch")), false);
	const selected = run("prepare", parentFile);
	assert.equal(selected.status, 0, selected.stderr);
	assert.deepEqual(selected.stdout.trim().split("\n").map(JSON.parse), [
		{ prepareRun: 69, status: "unusable" },
		{ prepareRun: 70, status: "unusable" },
		{ prepareRun: 71, status: "selected" },
	]);
	assert.deepEqual(
		JSON.parse(readFileSync(join(dir, "dispatch"), "utf8")),
		dispatchBody,
	);
	assert.deepEqual(JSON.parse(readFileSync(parentFile, "utf8")), {
		previewSlot: "p1",
		slot: "p1",
		mainSha: main,
		sourceSha: sha,
		branchTipSha: sha,
		branchSha256: digestOf("feature/p1").slice(7),
		parentRunId: 51,
		parentAttempt: 1,
		prepareRunId: 71,
	});
	writeFileSync(join(dir, "git"), "#!/bin/sh\nexit 1\n");
	const result = run(f.output);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		prepareRun: 71,
		attempt: 1,
		mirrorRun: 81,
		mirrorAttempt: 1,
		status: "passed",
	});
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).manifests["runtime-host"].images
			.customBase.digest,
		digestOf("custom-agent-base"),
	);
	rmSync(f.output);
	writeFileSync(
		join(dir, f.mirrorArtifacts[0].id + ".zip"),
		"private unexpected archive data",
	);
	const rejected = run(f.output);
	assert.equal(rejected.status, 1);
	assert.equal(rejected.stderr.trim(), "PREVIEW_ARTIFACT_DIGEST_INVALID");
	assert.equal(existsSync(f.output), false);
});

for (const [label, change, error] of [
	[
		"status command",
		(f) => {
			f.inputs.command = "status";
		},
		/PREVIEW_COMMAND_INVALID/,
	],
	[
		"unprotected executor",
		(f) => {
			f.env.GITHUB_REF_PROTECTED = "false";
		},
		/PREVIEW_EXECUTOR_UNTRUSTED/,
	],
	[
		"wrong parent workflow",
		(f) => {
			f.env.GITHUB_WORKFLOW_REF += "@topic";
		},
		/PREVIEW_EXECUTOR_UNTRUSTED/,
	],
	[
		"missing parent attempt",
		(f) => {
			delete f.env.GITHUB_RUN_ATTEMPT;
		},
		/PREVIEW_EXECUTOR_UNTRUSTED/,
	],
	[
		"unsafe parent run ID",
		(f) => {
			f.env.GITHUB_RUN_ID = "9007199254740993";
		},
		/PREVIEW_EXECUTOR_UNTRUSTED/,
	],
	[
		"source outside dispatch main",
		(f) => {
			const path = join(f.env.RUNNER_TEMP, "git");
			writeFileSync(
				path,
				readFileSync(path, "utf8").replace(
					`"merge-base --is-ancestor ${sha} ${main}"|`,
					"",
				),
			);
		},
		/PREVIEW_SOURCE_NOT_ON_MAIN/,
	],
]) {
	test("rejects " + label + " before dispatch", async (t) => {
		const f = fixture(t);
		change(f);
		writeFileSync(
			f.env.GITHUB_EVENT_PATH,
			JSON.stringify({ inputs: f.inputs }),
		);
		await assert.rejects(f.execute(), error);
		assert.equal(f.dispatches.length, 0);
		assert.equal(existsSync(f.output), false);
	});
}

test("unfinished bootstrap resolves its branch from the original protected Prepare receipt", (t) => {
	const f = fixture(t);
	const definition = {
		id: 99,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	const run = f.run(
		87,
		definition,
		"workflow_dispatch",
		"deploy-preview | p1 | deploy",
		11,
	);
	run.conclusion = "failure";
	const path = "actions/runs/87/attempts/1";
	const step = {
		name: "Upload resolved preview release",
		status: "completed",
		conclusion: "success",
	};
	const job = f.job(run, "prepare", 4, 11, [step]);
	const source = {
		slot: "p1",
		mainSha: main,
		parentRunId: run.id,
		parentAttempt: 1,
		branchSha256: "a".repeat(64),
	};
	f.replies.set("actions/workflows/deploy-preview.yml", definition);
	f.replies.set(path, run);
	f.replies.set(path + "/jobs?per_page=100", f.jobs([job]));
	const [row] = f.artifacts(run, [
		["preview-parent-source-1", "preview-parent-source.json", source],
	]);
	const recover = () => bootstrapBranchHash("87", "1", f.env, f.actions);
	assert.equal(recover(), source.branchSha256);
	run.display_title = "deploy-preview | p2 | deploy";
	source.slot = "p2";
	assert.throws(
		() => bootstrapBranchHash("87", "1", f.env, f.actions, "p2"),
		/PREVIEW_/,
	);
	source.previewSlot = "p2";
	assert.equal(
		bootstrapBranchHash("87", "1", f.env, f.actions, "p2"),
		source.branchSha256,
	);
	assert.throws(
		() => bootstrapBranchHash("87", "1", f.env, f.actions, "p3"),
		/PREVIEW_/,
	);
	run.display_title = "deploy-preview | p1 | deploy";
	source.slot = "p1";
	delete source.previewSlot;
	for (const [object, key, invalid] of [
		[row, "expired", true],
		[run, "display_title", "deploy-preview | p2 | deploy"],
		[job, "conclusion", "failure"],
		[source, "mainSha", sha],
		[source, "slot", "p2"],
		[source, "parentRunId", 88],
		[source, "parentAttempt", 2],
		[source, "branchSha256", "invalid"],
	]) {
		const saved = object[key];
		object[key] = invalid;
		assert.throws(recover);
		object[key] = saved;
	}
});

test("#5506 an unfinished bootstrap resolves by the dispatch commit and ignores an inherited dispatch SHA", (t) => {
	const f = fixture(t);
	const definition = {
		id: 99,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	const run = f.run(
		87,
		definition,
		"workflow_dispatch",
		"deploy-preview | p1 | deploy",
		11,
	);
	run.conclusion = "failure";
	const path = "actions/runs/87/attempts/1";
	const job = f.job(run, "prepare", 4, 11, [
		{
			name: "Upload resolved preview release",
			status: "completed",
			conclusion: "success",
		},
	]);
	const source = {
		slot: "p1",
		mainSha: main,
		parentRunId: run.id,
		parentAttempt: 1,
		branchSha256: "a".repeat(64),
	};
	f.replies.set("actions/workflows/deploy-preview.yml", definition);
	f.replies.set(path, run);
	f.replies.set(path + "/jobs?per_page=100", f.jobs([job]));
	f.artifacts(run, [
		["preview-parent-source-1", "preview-parent-source.json", source],
	]);
	const reads = (env) => {
		const paths = [];
		const actions = {
			...f.actions,
			api(route, paginate) {
				paths.push(route);
				return f.actions.api(route, paginate);
			},
		};
		assert.equal(
			bootstrapBranchHash("87", "1", env, actions),
			source.branchSha256,
		);
		return paths;
	};
	assert.deepEqual(
		reads({ ...f.env, AGENT_INFRA_DISPATCH_SHA: "f".repeat(40) }),
		reads(f.env),
	);
});

test("a disposable Prepare artifact may be replaced by a later failed attempt of the same dispatch", (t) => {
	const f = fixture(t);
	const definition = {
		id: 99,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	const failed = f.run(
		87,
		definition,
		"workflow_dispatch",
		"deploy-preview | p2 | deploy",
		11,
	);
	failed.conclusion = "failure";
	const latest = { ...failed, run_attempt: 2, run_started_at: at(15) };
	const path = "actions/runs/87";
	const apply = f.job(failed, "write / apply", 31, 11, [
		{
			name: "Apply preview command",
			status: "completed",
			conclusion: "failure",
		},
	]);
	apply.conclusion = "failure";
	const prepare = f.job(latest, "prepare", 32, 15, [
		{
			name: "Upload resolved preview release",
			status: "completed",
			conclusion: "success",
		},
	]);
	const source = { branchSha256: "a".repeat(64), sourceSha: sha };
	f.replies.set("actions/workflows/deploy-preview.yml", definition);
	f.replies.set(path, latest);
	f.replies.set(path + "/attempts/1", failed);
	f.replies.set(path + "/attempts/2", latest);
	f.replies.set(path + "/attempts/1/jobs?per_page=100", f.jobs([apply]));
	f.replies.set(path + "/attempts/2/jobs?per_page=100", f.jobs([prepare]));
	f.artifacts(latest, [
		[
			"preview-parent-source-2",
			"preview-parent-source.json",
			{
				...source,
				slot: "p2",
				previewSlot: "p2",
				mainSha: main,
				parentRunId: 87,
				parentAttempt: 2,
			},
		],
	]);
	f.replies.set(`compare/${sha}...${main}`, { status: "ahead" });
	const verify = (branchSha256 = source.branchSha256) =>
		verifyFailedPreviewInstallSource(
			{ runId: "87", attempt: "1" },
			"p2",
			branchSha256,
			f.env,
			f.actions,
		);
	assert.deepEqual(verify(), {
		sourceSha: sha,
		mainSha: main,
		sourceArtifactAttempt: "2",
	});
	assert.throws(
		() => verify("b".repeat(64)),
		/PREVIEW_RECOVERY_FAILED_WRITER_INVALID/u,
	);
	f.replies.set(`compare/${sha}...${main}`, { status: "diverged" });
	assert.throws(() => verify(), /MIRROR_RUN_SOURCE_NOT_ON_MAIN/u);
	f.replies.set(`compare/${sha}...${main}`, { status: "ahead" });
	for (const [object, field, invalid] of [
		[failed, "conclusion", "success"],
		[latest, "status", "in_progress"],
		[latest, "head_sha", sha],
		[apply, "name", "prepare"],
		[apply, "started_at", at(10)],
	]) {
		const saved = object[field];
		object[field] = invalid;
		assert.throws(() => verify(), /PREVIEW_RECOVERY_FAILED_WRITER_INVALID/u);
		object[field] = saved;
	}

	const partial = { ...latest, run_attempt: 3, run_started_at: at(19) };
	f.replies.set(path, partial);
	f.replies.set(path + "/attempts/3", partial);
	f.replies.set(
		path + "/attempts/3/jobs?per_page=100",
		f.jobs([{ ...prepare, run_attempt: 3 }]),
	);
	assert.equal(verify().sourceArtifactAttempt, "2");
	latest.conclusion = "success";
	assert.throws(() => verify(), /PREVIEW_RECOVERY_FAILED_WRITER_INVALID/u);
});

test("installed p1 release restores only the selected successful deploy attempt and its ten digests", async (t) => {
	const f = fixture(t);
	await f.execute();
	const release = JSON.parse(readFileSync(f.output, "utf8"));
	const workflow = {
		id: 99,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	const run = {
		...f.run(
			87,
			workflow,
			"workflow_dispatch",
			"deploy-preview | p1 | deploy",
			11,
		),
		run_attempt: 2,
	};
	const state = {
		sourceRun: `https://github.com/${repository}/actions/runs/87/attempts/2`,
		sourceSha: sha,
		branchSha256: release.source.branchSha256,
	};
	const upload = {
		name: "Upload resolved preview release",
		status: "completed",
		conclusion: "success",
	};
	const job = f.job(run, "prepare", 4, 11, [upload]);
	const jobs = f.jobs([job]);
	const runPath = "actions/runs/87/attempts/2";
	f.replies.set("actions/workflows/deploy-preview.yml", workflow);
	f.replies.set(runPath, run);
	f.replies.set(runPath + "/jobs?per_page=100", jobs);
	const artifacts = f.artifacts(run, [
		["preview-release-2", "preview-release.json", release],
	]);
	const output = join(f.env.RUNNER_TEMP, "installed.json");
	const readPaths = [];
	const actions = {
		...f.actions,
		api(path, paginate, body) {
			assert.equal(body, undefined, "recovery may only read");
			readPaths.push(path);
			return f.actions.api(path, paginate);
		},
	};
	const recover = () => installedPreviewRelease(output, state, f.env, actions);
	recover();
	assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), release);
	assert.equal(statSync(output).mode & 0o777, 0o600);
	assert.equal(readPaths.length, 4);
	assert.throws(recover, /EEXIST/);
	rmSync(output);
	writeFileSync(
		f.env.GITHUB_EVENT_PATH,
		JSON.stringify({ inputs: { command: "accept", slot: "p5" } }),
	);
	assert.throws(recover, /PREVIEW_INSTALLED_PRODUCER_INVALID/);
	run.display_title = "deploy-preview | p5 | deploy";
	assert.throws(recover, /PREVIEW_INSTALLED_RELEASE_INVALID/);
	delete release.source.previewSlot;
	assert.throws(recover, /PREVIEW_INSTALLED_RELEASE_INVALID/);
	release.source.previewSlot = "p5";
	recover();
	assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), release);
	rmSync(output);
	run.display_title = "deploy-preview | p1 | deploy";
	release.source.previewSlot = "p1";
	writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ inputs: f.inputs }));
	const verifier = {
		...f.run(
			88,
			workflow,
			"workflow_dispatch",
			"deploy-preview | p1 | deploy",
			15,
		),
		run_attempt: 3,
	};
	const verifierPath = "actions/runs/88/attempts/3";
	f.replies.set(verifierPath, verifier);
	f.artifacts(verifier, [
		[
			"preview-release-3",
			"preview-release.json",
			{
				...release,
				source: {
					...release.source,
					releaseRun: release.source.releaseRun + 1,
					attempt: 3,
				},
			},
		],
	]);
	run.conclusion = "failure";
	const verifiedState = {
		...state,
		verificationRun: `https://github.com/${repository}/actions/runs/88/attempts/3`,
	};
	installedPreviewRelease(output, verifiedState, f.env, actions);
	assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), release);
	rmSync(output);
	verifier.conclusion = "failure";
	assert.throws(
		() => installedPreviewRelease(output, verifiedState, f.env, actions),
		/PREVIEW_INSTALLED_PRODUCER_INVALID/u,
	);
	run.conclusion = "success";

	const row = artifacts[0];
	for (const [target, key, invalid] of [
		[state, "sourceRun", state.sourceRun.replace(repository, "foreign/repo")],
		[state, "sourceSha", main],
		[state, "branchSha256", "c".repeat(64)],
		[run, "event", "pull_request"],
		[run, "display_title", "deploy-preview | p1 | accept"],
		[run, "conclusion", "failure"],
		[run, "run_attempt", 1],
		[run.head_repository, "full_name", "fork/repo"],
		[run, "head_branch", "feature"],
		[job, "run_id", 88],
		[job, "run_attempt", 1],
		[job, "head_sha", sha],
		[job, "started_at", at(9)],
		[job, "conclusion", "skipped"],
		[upload, "name", "Upload other file"],
		[upload, "conclusion", "skipped"],
		[row, "digest", "malformed"],
		[row, "expired", true],
		[row, "name", "preview-release-1"],
		[release.source, "attempt", 0],
		[release.source, "branch", "raw-name"],
		[release.manifests["templates-amd64"], "platform", "linux/arm64"],
		[release.manifests["platform-amd64"], "commitSha", main],
		[release.manifests["runtime-host"].images, "customBase", undefined],
		[
			release.manifests["templates-amd64"].images.codex,
			"repository",
			prefix + "agent-runtime-pi",
		],
		[release.manifests["platform-amd64"].images.web, "digest", "latest"],
	]) {
		const present = Object.hasOwn(target, key);
		const previous = target[key];
		target[key] = invalid;
		assert.throws(recover);
		assert.ok(!existsSync(output));
		if (present) target[key] = previous;
		else delete target[key];
	}

	// GitHub copies the earlier successful job's times into a new job ID on an Apply-only rerun.
	const first = {
		...run,
		run_attempt: 1,
		run_started_at: at(8),
		conclusion: "failure",
	};
	const firstJob = f.job(first, "prepare", 1, 9, [upload]);
	const firstPath = "actions/runs/87/attempts/1";
	f.replies.set(firstPath, first);
	f.replies.set(firstPath + "/jobs?per_page=100", f.jobs([firstJob]));
	const inherited = { ...firstJob, id: job.id, run_attempt: 2 };
	f.replies.set(runPath + "/jobs?per_page=100", f.jobs([inherited]));
	row.name = "preview-release-1";
	recover();
	assert.deepEqual(JSON.parse(readFileSync(output)), release);
	rmSync(output);
	for (const [target, key, invalid] of [
		[firstJob, "completed_at", at(9, 29)],
		[firstJob, "conclusion", "failure"],
		[first, "head_sha", sha],
		[first, "display_title", "deploy-preview | p1 | destroy"],
		[first, "run_started_at", at(10)],
		[inherited, "completed_at", at(11, 1)],
		[row, "name", "preview-release-2"],
	]) {
		const before = target[key];
		target[key] = invalid;
		assert.throws(recover);
		assert.ok(!existsSync(output));
		target[key] = before;
	}
	f.replies.set(runPath + "/jobs?per_page=100", jobs);
	row.name = "preview-release-2";

	// Exercise the archive reader against a real ZIP through a read-only GitHub API stub.
	const temp = f.env.RUNNER_TEMP;
	const archive = join(temp, row.id + ".zip");
	execFileSync("zip", ["-q", archive, "preview-release.json"], { cwd: temp });
	const bytes = readFileSync(archive);
	row.digest = digestOf(bytes);
	row.size_in_bytes = bytes.length;
	writeFileSync(
		join(temp, "read-responses.json"),
		JSON.stringify(Object.fromEntries(f.replies)),
	);
	writeFileSync(
		join(temp, "gh"),
		`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const endpoint = process.argv.at(-1).slice("repos/${repository}/".length);
if(process.argv.includes("--method")) process.exit(2);
if(endpoint === "actions/artifacts/${row.id}/zip") process.stdout.write(fs.readFileSync(path.join(__dirname, "${row.id}.zip")));
else process.stdout.write(JSON.stringify(require("./read-responses.json")[endpoint]));
`,
		{ mode: 0o700 },
	);
	installedPreviewRelease(output, state, f.env);
	assert.deepEqual(JSON.parse(readFileSync(output)), release);
	rmSync(output);
	writeFileSync(archive, Buffer.alloc(bytes.length));
	assert.throws(
		() => installedPreviewRelease(output, state, f.env),
		/PREVIEW_ARTIFACT_DIGEST_INVALID/,
	);
	assert.equal(existsSync(output), false);
});

test("#5506 the dispatch executor restores the installed release by its dispatch commit", async (t) => {
	const f = fixture(t);
	await f.execute();
	const release = JSON.parse(readFileSync(f.output, "utf8"));
	const workflow = {
		id: 99,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	const run = {
		...f.run(
			87,
			workflow,
			"workflow_dispatch",
			"deploy-preview | p1 | deploy",
			11,
		),
		run_attempt: 2,
	};
	const state = {
		sourceRun: `https://github.com/${repository}/actions/runs/87/attempts/2`,
		sourceSha: sha,
		branchSha256: release.source.branchSha256,
	};
	const job = f.job(run, "prepare", 4, 11, [
		{
			name: "Upload resolved preview release",
			status: "completed",
			conclusion: "success",
		},
	]);
	const runPath = "actions/runs/87/attempts/2";
	f.replies.set("actions/workflows/deploy-preview.yml", workflow);
	f.replies.set(runPath, run);
	f.replies.set(runPath + "/jobs?per_page=100", f.jobs([job]));
	f.artifacts(run, [["preview-release-2", "preview-release.json", release]]);
	const output = join(f.env.RUNNER_TEMP, "installed.json");
	const readPaths = [];
	const actions = {
		...f.actions,
		api(path, paginate) {
			readPaths.push(path);
			return f.actions.api(path, paginate);
		},
	};
	installedPreviewRelease(output, state, f.env, actions);
	assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), release);
	assert.equal(readPaths.length, 4);
});

test("a destroy rerun reads only the first target receipt of that protected run", (t) => {
	const f = fixture(t);
	const workflow = {
		id: 99,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	const id = Number(f.env.GITHUB_RUN_ID);
	const first = f.run(
		id,
		workflow,
		"workflow_dispatch",
		"deploy-preview | p1 | destroy",
		0,
	);
	f.env.GITHUB_RUN_ATTEMPT = "3";
	f.replies.set("actions/workflows/deploy-preview.yml", workflow);
	f.replies.set("actions/runs/" + id + "/attempts/1", first);
	const target = {
		runId: String(id),
		attempt: "1",
		executor: main,
		namespaceHash: null,
		versionHash: null,
		images: [],
	};
	const [row] = f.artifacts(first, [
		["preview-destroy-target", "preview-destroy-target.json", target],
	]);
	const read = () => readDestroyTarget(f.env, f.actions);
	assert.deepEqual(read(), target);
	first.display_title = "deploy-preview | p5 | destroy";
	assert.throws(() => readDestroyTarget(f.env, f.actions, "p5"), /PREVIEW_/);
	target.slot = "p5";
	assert.deepEqual(readDestroyTarget(f.env, f.actions, "p5"), target);
	assert.throws(() => readDestroyTarget(f.env, f.actions, "p4"), /PREVIEW_/);
	delete target.slot;
	first.display_title = "deploy-preview | p1 | destroy";
	for (const [obj, key, value] of [
		[target, "runId", "88"],
		[target, "attempt", "2"],
		[target, "executor", sha],
		[first, "display_title", "deploy-preview | p1 | deploy"],
		[row, "expired", true],
		[row, "digest", "invalid"],
	]) {
		const old = obj[key];
		obj[key] = value;
		assert.throws(read, /PREVIEW_/);
		obj[key] = old;
	}
});
