import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewArtifactReader } from "../deploy/release/preview-artifact.ts";
import {
	productionReleaseDecision,
	readProductionRelease,
} from "../deploy/release/production-release.ts";
import {
	createReleaseHistory,
	productionReleaseFixture,
	productionVerifyAttemptJobs,
} from "./support/production-release-fixture.mjs";

const originalSha = "a".repeat(40);
const upgradeSha = "b".repeat(40);
const nextDaySha = "c".repeat(40);
const sdkDigest = (byte) => `sha256:${byte.repeat(64)}`;
const candidate = {
	sourceSha: upgradeSha,
	version: "v1.1.0",
	sdkDigest: sdkDigest("b"),
	workerDigest: sdkDigest("c"),
	supportsCompatibility: true,
	run: 555,
	attempt: 1,
};

function scenario(phase) {
	const staged = phase !== "legacy";
	const receipt = {
		kind: "agent-infra-production-deploy",
		schemaVersion: 1,
		phase: "plan",
		command: "verify",
		passed: true,
		sourceSha: staged ? upgradeSha : originalSha,
		version: staged ? candidate.version : "v1.0.0",
		publication: { runId: candidate.run, attempt: candidate.attempt },
		sdkSessionWrite: {
			revision: staged ? 113 : 112,
			phase,
			dualAdmission: true,
			sessionCompute: "acs",
			installationSha256: "a".repeat(64),
			sdkDigest: staged ? candidate.sdkDigest : sdkDigest("a"),
			workerDigest: staged ? candidate.workerDigest : sdkDigest("d"),
		},
	};
	return {
		sourceSha: upgradeSha,
		candidate,
		receipt,
		queue: {
			active: [],
			status: "idle",
			deployed: {
				sourceSha: receipt.sourceSha,
				version: receipt.version,
				revision: receipt.sdkSessionWrite.revision,
			},
		},
		contains: (ancestor, deployed) => ancestor === deployed,
	};
}

test("release selects compatibility for a capable frozen App's first SDK change", () => {
	const setup = scenario("legacy");
	const decision = productionReleaseDecision(setup);
	assert.equal(decision.phase, "compatibility");
	assert.deepEqual(decision.command.slice(-4), [
		"-f",
		"sdk_session_write_phase=compatibility",
		"-f",
		"revision=112",
	]);
	for (const changed of [
		{ supportsCompatibility: false },
		{ workerDigest: setup.receipt.sdkSessionWrite.workerDigest },
	]) {
		assert.deepEqual(
			productionReleaseDecision({
				...setup,
				candidate: { ...candidate, ...changed },
			}),
			{
				action: "wait",
				reason: "app-compatibility-unproven",
			},
		);
	}
});

test("ordinary deployments omit the phase and baseline overrides", () => {
	const setup = scenario("legacy");
	const decision = productionReleaseDecision({
		...setup,
		candidate: {
			...candidate,
			sdkDigest: setup.receipt.sdkSessionWrite.sdkDigest,
			supportsCompatibility: false,
		},
	});
	assert.equal(decision.phase, "unchanged");
	assert.deepEqual(decision.command.slice(-4), [
		"-f",
		"command=deploy",
		"-f",
		"version=v1.1.0",
	]);
});

test("a healthy compatibility revision precedes ancestry and remains the target across Daily wakes", () => {
	const setup = scenario("compatibility");
	const next = productionReleaseDecision({
		...setup,
		sourceSha: nextDaySha,
		contains: () => assert.fail("checked ancestry"),
	});
	assert.deepEqual(next, {
		action: "continue",
		sourceSha: upgradeSha,
		version: "v1.1.0",
		revision: 113,
	});
	for (const sourceSha of [setup.sourceSha, next.sourceSha]) {
		const decision = productionReleaseDecision({ ...setup, sourceSha });
		assert.equal(decision.phase, "enabled");
		assert.deepEqual(decision.command.slice(-4), [
			"-f",
			"sdk_session_write_phase=enabled",
			"-f",
			"revision=113",
		]);
	}
	for (const changed of [
		{ version: "v1.1.1" },
		{ attempt: 2 },
		{ workerDigest: sdkDigest("f") },
		{ sdkDigest: sdkDigest("f") },
	]) {
		assert.deepEqual(
			productionReleaseDecision({
				...setup,
				candidate: { ...candidate, ...changed },
			}),
			{
				action: "wait",
				reason: "compatibility-target-changed",
			},
		);
	}
});

test("busy, failed, stale, unverified and rolled back production never returns a deploy command", () => {
	const setup = scenario("compatibility");
	const { queue, receipt } = setup;
	const cases = [
		[
			{
				...setup,
				queue: { ...queue, status: "running", active: [{ run: 21 }] },
			},
			"wait",
			"production-busy",
		],
		[
			{
				...setup,
				queue: { ...queue, status: "chain-failed", failure: { run: 22 } },
			},
			"investigate",
		],
		[
			{ ...setup, queue: { ...queue, deployed: { rollback: true } } },
			"wait",
			"rollback-paused",
		],
		[
			{
				...setup,
				queue: { ...queue, deployed: { ...queue.deployed, revision: 114 } },
			},
			"wait",
			"adoption-unproven",
		],
		[
			{ ...setup, receipt: { ...receipt, passed: false } },
			"wait",
			"adoption-unproven",
		],
		[
			{ ...setup, receipt: { ...receipt, sdkSessionWrite: undefined } },
			"wait",
			"adoption-unproven",
		],
	];
	for (const [input, action, reason] of cases) {
		const decision = productionReleaseDecision(input);
		assert.equal(decision.action, action);
		assert.equal(decision.reason, reason);
		assert.equal(decision.command, undefined);
	}
});

test("the same candidate is complete only after Verify sees the enabled deployment", () => {
	const setup = scenario("enabled");
	assert.equal(productionReleaseDecision(setup).action, "complete");
	assert.equal(
		productionReleaseDecision({
			...setup,
			candidate: undefined,
			sourceSha: nextDaySha,
		}).action,
		"publication",
	);
});

test("the release reader binds the actual Verify attempt after the adopted production write", async (t) => {
	const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim();
	const repo = { full_name: "AgoraIO-Extensions/agent-infra" };
	const run = {
		head_branch: "main",
		repository: repo,
		head_repository: repo,
		path: ".github/workflows/deploy-production.yml",
		conclusion: "success",
		status: "completed",
		event: "workflow_dispatch",
		run_attempt: 1,
		head_sha: sourceSha,
	};
	const deploy = {
		...run,
		id: 21,
		run_started_at: "2026-12-16T11:59:00Z",
		updated_at: "2026-12-16T12:00:00Z",
		display_title: "workflow_dispatch | deploy-production | deploy",
	};
	const verify = {
		...run,
		id: 22,
		run_started_at: "2026-12-16T12:00:01Z",
		updated_at: "2026-12-16T12:00:02Z",
		display_title: "workflow_dispatch | deploy-production | verify",
	};
	const setup = scenario("enabled");
	const receipt = {
		...setup.receipt,
		sourceSha,
		run: { id: "22", attempt: "1" },
		executor: { sha: sourceSha, dispatchSha: sourceSha, relation: "dispatch" },
	};
	const runs = [verify, deploy];
	const cancelled = {
		...deploy,
		id: 24,
		status: "completed",
		conclusion: "cancelled",
		check_suite_id: 123,
		run_started_at: "2026-12-16T12:02:00Z",
		updated_at: "2026-12-16T12:03:00Z",
	};
	let replacementReason = "Replaced by a newer queued request";
	let applySteps = [{ name: "Apply", conclusion: "skipped" }];
	const applyReceipt = {
		...receipt,
		run: { id: "21", attempt: "1" },
		phase: "apply",
		command: "deploy",
		revisionAfter: receipt.sdkSessionWrite.revision,
	};
	let apply;
	const options = {
		api(path) {
			if (path === "actions/workflows/deploy-production.yml/runs?per_page=100")
				return [{ total_count: runs.length, workflow_runs: runs }];
			if (
				path ===
				"actions/workflows/maintain-agent-volumes.yml/runs?per_page=100"
			)
				return [{ total_count: 0, workflow_runs: [] }];
			if (
				path ===
				"actions/workflows/publish-images.yml/runs?event=push&status=success&per_page=5"
			)
				return { workflow_runs: [] };
			if (path.startsWith("pulls?")) return [];
			if (path === "actions/runs/21") return deploy;
			if (path === "actions/runs/22") return verify;
			if (path === "actions/runs/25" || path === "actions/runs/26")
				return runs.find((run) => String(run.id) === path.split("/").at(-1));
			if (path === "actions/runs/24/attempts/1") return cancelled;
			if (path === "check-suites/123/check-runs?per_page=100")
				return { check_runs: [{ id: 124, output: { annotations_count: 1 } }] };
			if (path === "check-runs/124/annotations?per_page=100")
				return [{ message: replacementReason }];
			if (path === "actions/runs/24/attempts/1/jobs?per_page=100")
				return [
					{
						total_count: 1,
						jobs: [
							{
								id: 125,
								name: "Apply",
								conclusion: "cancelled",
								steps: applySteps,
							},
						],
					},
				];
			assert.fail(path);
		},
		artifacts: {
			read(id, name, file) {
				assert.equal(file, "deploy-receipt.json");
				if (id === 21 && name === "deploy-apply-receipt-1")
					return apply && JSON.stringify(apply);
				if ([25, 26].includes(id) && name === "deploy-plan-receipt-1")
					return JSON.stringify({
						...receipt,
						run: { ...receipt.run, id: String(id) },
					});
				assert.deepEqual([id, name], [22, "deploy-plan-receipt-1"]);
				return JSON.stringify(receipt);
			},
		},
	};
	const read = () => readProductionRelease(sourceSha, "22", undefined, options);
	assert.equal((await read()).action, "complete");

	for (const changes of [
		{ status: "completed", conclusion: "failure" },
		{ status: "in_progress", conclusion: null },
	]) {
		runs.unshift({
			...verify,
			...changes,
			id: 23,
			run_started_at: "2026-12-16T12:05:00Z",
			updated_at: "2026-12-16T12:05:01Z",
		});
		assert.equal((await read()).action, "wait", "newer Verify takes priority");
		runs.shift();
	}
	apply = {
		...applyReceipt,
		publication: { ...receipt.publication, attempt: 2 },
	};
	assert.equal(
		(await read()).action,
		"wait",
		"Apply publication conflicts with Verify",
	);
	apply = applyReceipt;
	assert.equal((await read()).action, "complete");

	runs.unshift(cancelled);
	assert.equal(
		(await read()).action,
		"complete",
		"a superseded request with no Apply may be retried",
	);
	replacementReason = "Cancelled by a user";
	assert.equal(
		(await read()).action,
		"wait",
		"unknown cancellation keeps the write order uncertain",
	);
	replacementReason = "Replaced by a newer queued request";
	applySteps = [
		{
			name: "Apply",
			conclusion: "cancelled",
			started_at: "2026-12-16T12:02:01Z",
		},
	];
	assert.equal(
		(await read()).action,
		"wait",
		"a cancelled Apply may already have written",
	);
	runs.shift();

	await t.test(
		"a partial Apply receipt retains every known adoption field",
		async () => {
			try {
				const { run: _run, ...oldApply } = applyReceipt;
				apply = {
					...oldApply,
					sourceSha: undefined,
					version: undefined,
					revisionAfter: undefined,
					publication: { attempt: receipt.publication.attempt },
				};
				assert.equal((await read()).action, "complete");
				for (const changes of [
					{ revisionAfter: 114 },
					{ revisionAfter: null },
					{ run: { id: "21", attempt: "2" } },
					{ version: "v9.9.9" },
					{ sourceSha: "0".repeat(40) },
					{ publication: { attempt: 2 } },
					{ publication: { runId: 992 } },
					{ passed: false },
				]) {
					apply = { ...oldApply, ...changes };
					assert.equal((await read()).action, "wait", JSON.stringify(changes));
				}
			} finally {
				apply = applyReceipt;
			}
		},
	);

	await t.test(
		"a fresh Verify after overlapping checks can recover adoption",
		async () => {
			const successful = {
				...verify,
				id: 25,
				run_started_at: "2026-12-16T12:00:05Z",
				updated_at: "2026-12-16T12:00:06Z",
			};
			const failed = {
				...verify,
				id: 23,
				conclusion: "failure",
				run_started_at: "2026-12-16T12:00:04Z",
				updated_at: "2026-12-16T12:00:08Z",
			};
			const readLater = () =>
				readProductionRelease(sourceSha, "25", undefined, options);
			runs.unshift(successful, failed);
			try {
				for (const phase of ["compatibility", "enabled"]) {
					receipt.sdkSessionWrite.phase = phase;
					assert.equal((await readLater()).action, "wait");
				}
				runs.unshift({
					...successful,
					id: 26,
					run_started_at: "2026-12-16T12:00:09Z",
					updated_at: "2026-12-16T12:00:10Z",
				});
				try {
					const recovered = () =>
						readProductionRelease(sourceSha, "26", undefined, options);
					assert.equal((await recovered()).action, "complete");
					receipt.sdkSessionWrite.phase = "compatibility";
					assert.equal((await recovered()).action, "publication");
				} finally {
					runs.shift();
				}
			} finally {
				runs.splice(0, 2);
				receipt.sdkSessionWrite.phase = "enabled";
			}
		},
	);

	await t.test(
		"an unexecuted replacement rollback counts as no write",
		async () => {
			cancelled.display_title =
				"workflow_dispatch | deploy-production | rollback";
			verify.run_started_at = "2026-12-16T12:04:00Z";
			verify.updated_at = "2026-12-16T12:04:01Z";
			receipt.sdkSessionWrite.phase = "compatibility";
			applySteps = [{ name: "Apply", conclusion: "skipped" }];
			runs.unshift(
				{
					...verify,
					id: 27,
					display_title: "workflow_dispatch | deploy-production | accept",
					run_started_at: "2026-12-16T12:03:01Z",
					updated_at: "2026-12-16T12:03:30Z",
				},
				cancelled,
			);
			try {
				assert.equal((await read()).action, "publication");
				applySteps = [
					{
						name: "Apply",
						conclusion: "cancelled",
						started_at: "2026-12-16T12:02:01Z",
					},
				];
				assert.equal((await read()).action, "wait");
				cancelled.conclusion = "success";
				assert.equal((await read()).reason, "rollback-paused");
			} finally {
				runs.splice(0, 2);
			}
		},
	);

	receipt.run.attempt = "2";
	await assert.rejects(read(), /Verify receipt does not match/);
});

test("the read-only release entry reads the candidate Git tree and validates publication and mirror artifacts", async (t) => {
	const history = createReleaseHistory(t, [
		{ version: "v1.0.0" },
		{ version: "v1.1.0", compatible: true },
	]);
	const [original, source] = history.commits;
	const initial = {
		...scenario("legacy").receipt,
		sourceSha: original,
		run: { id: "102", attempt: "1" },
		executor: { sha: source, dispatchSha: source, relation: "dispatch" },
	};
	const release = {
		version: "v1.1.0",
		source: { sha: source, releaseRun: 700, attempt: 1 },
		manifests: {
			fixture: {
				images: {
					worker: {
						repository:
							"ghcr.io/agoraio-extensions/agent-infra/platform-worker",
						digest: candidate.workerDigest,
					},
					codex: {
						repository:
							"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex",
						digest: candidate.sdkDigest,
					},
				},
			},
		},
	};
	const fixture = productionReleaseFixture({
		history,
		candidate: release,
		initial,
	});
	const read = () =>
		readProductionRelease(
			source,
			initial.run.id,
			fixture.mirrorRun,
			fixture.options,
		);
	const result = await read();
	assert.equal(result.phase, "compatibility");
	fixture.mirrorReceipt.images.find(
		(entry) => entry.name === "agent-runtime-codex",
	).digest = sdkDigest("f");
	await assert.rejects(read(), /mirror receipt mismatch/);

	const adopted = {
		...scenario("compatibility").receipt,
		sourceSha: source,
		publication: {
			runId: release.source.releaseRun,
			attempt: release.source.attempt,
		},
		run: initial.run,
		executor: initial.executor,
	};
	for (const [revision, phase] of [
		[adopted.sdkSessionWrite.revision, "enabled"],
		[114, undefined],
	]) {
		const linked = productionReleaseFixture({
			history,
			candidate: release,
			initial: adopted,
			initialWrite: {
				...adopted,
				phase: "apply",
				command: "deploy",
				revisionAfter: revision,
				run: { id: "101", attempt: "1" },
			},
		});
		const applyRead = linked.options.artifacts.read;
		linked.options.artifacts.read = (id, ...args) => {
			const text = applyRead(id, ...args);
			if (id !== 101) return text;
			const { run: _run, ...oldReceipt } = JSON.parse(text);
			return JSON.stringify(oldReceipt);
		};
		const decision = await readProductionRelease(
			source,
			adopted.run.id,
			linked.mirrorRun,
			linked.options,
		);
		assert.equal(decision.phase, phase);
		if (phase)
			assert.ok(decision.command.includes("sdk_session_write_phase=enabled"));
		else assert.equal(decision.action, "wait");
	}
});

test("the artifact reader distinguishes expiration from invalid evidence", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "production-apply-artifact-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const name = "deploy-apply-receipt-1";
	const metadata = join(directory, "metadata.json");
	const artifact = {
		id: 201,
		name,
		expired: true,
		size_in_bytes: 301,
		workflow_run: { id: 21 },
	};
	writeFileSync(
		join(directory, "gh"),
		`#!/bin/sh
exec /bin/cat "${metadata}"
`,
		{ mode: 0o700 },
	);
	const write = (data) =>
		writeFileSync(
			metadata,
			JSON.stringify({ total_count: 1, artifacts: [data] }),
		);
	const reader = previewArtifactReader(
		{ PATH: directory, HOME: directory },
		undefined,
		directory,
	);
	write(artifact);
	assert.equal(
		reader.read(21, name, "deploy-receipt.json", { allowExpired: true }),
		undefined,
	);
	assert.throws(
		() => reader.read(21, name, "deploy-receipt.json"),
		/PREVIEW_ARTIFACT_INVALID/u,
	);
	write({ ...artifact, workflow_run: { id: 22 } });
	assert.throws(
		() => reader.read(21, name, "deploy-receipt.json", { allowExpired: true }),
		/PREVIEW_ARTIFACT_INVALID/u,
	);
});

test("production release reconciles a confirmed failed Plan and chronological adoption", async (t) => {
	const history = createReleaseHistory(t, [
		{ version: "v1.0.0" },
		{ version: "v1.1.0", compatible: true },
		{ version: "v1.2.0" },
	]);
	const [original, source, tomorrow] = history.commits;
	const timestamp = (seconds) =>
		new Date(Date.UTC(2026, 11, 16, 12, 0, seconds)).toISOString();
	const originalReceipt = {
		...scenario("legacy").receipt,
		sourceSha: original,
		run: { id: "104", attempt: "1" },
		executor: { sha: source, dispatchSha: source, relation: "dispatch" },
	};
	const compatibleReceipt = {
		...scenario("compatibility").receipt,
		sourceSha: source,
		run: { id: "104", attempt: "1" },
		executor: originalReceipt.executor,
	};
	const release = {
		version: compatibleReceipt.version,
		source: {
			sha: source,
			releaseRun: compatibleReceipt.publication.runId,
			attempt: compatibleReceipt.publication.attempt,
		},
		manifests: {
			fixture: {
				images: {
					worker: {
						repository:
							"ghcr.io/agoraio-extensions/agent-infra/platform-worker",
						digest: candidate.workerDigest,
					},
					codex: {
						repository:
							"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex",
						digest: candidate.sdkDigest,
					},
				},
			},
		},
	};

	function historyWithFailure(
		initial,
		failureOverrides = {},
		publication = release,
	) {
		const fixture = productionReleaseFixture({
			history,
			candidate: publication,
			initial,
		});
		const verify = fixture.runs.find((run) => run.id === 104);
		verify.run_started_at = timestamp(13);
		verify.updated_at = timestamp(14);
		const failure = fixture.record(
			{
				...originalReceipt,
				run: { id: "103", attempt: "1" },
				command: "deploy",
				passed: false,
				phase: "plan",
			},
			{
				created_at: timestamp(8),
				run_started_at: timestamp(9),
				updated_at: timestamp(10),
				conclusion: "failure",
				...failureOverrides,
			},
		);
		const jobs = ["Plan", "candidate", "Approve", "Apply"].map(
			(name, index) => ({
				id: index + 1,
				name,
				status: "completed",
				conclusion: name === "Plan" ? "failure" : "skipped",
			}),
		);
		const originalApi = fixture.options.api;
		let total = jobs.length;
		fixture.options.api = (path, args) => {
			if (path === `actions/runs/103/attempts/${failure.run_attempt}`)
				return failure;
			if (
				path ===
				`actions/runs/103/attempts/${failure.run_attempt}/jobs?per_page=100`
			)
				return [{ total_count: total, jobs }];
			return originalApi(path, args);
		};
		fixture.options.logs = () => "";
		return { ...fixture, verify, failure, jobs, missingPage: () => total++ };
	}

	function correctionFixture() {
		const record = {
			key: "deploy-production",
			investigator: "releaser",
			status: "investigating",
			failureAttempt: "103/1",
			failureWindow: `${timestamp(9)}/${timestamp(10)}`,
		};
		return {
			read: () => [record],
			locate(conclusion) {
				Object.assign(record, {
					status: "located",
					updatedAt: timestamp(12),
					conclusion,
				});
			},
		};
	}

	await t.test(
		"a corrected first Plan resumes only with current adoption and exact complete jobs",
		async () => {
			const fixture = historyWithFailure(originalReceipt);
			const correction = correctionFixture();
			const read = (extra = {}) =>
				readProductionRelease(source, "104", fixture.mirrorRun, {
					...fixture.options,
					blockers: correction.read,
					...extra,
				});
			assert.equal((await read()).action, "investigate");
			assert.equal((await read({ emergency: true })).action, "investigate");
			correction.locate(`已修正生产 Plan 103/2 ${source}。合成候选已修正`);
			assert.equal((await read()).action, "investigate");
			correction.locate(`已修正生产 Plan 103/1 ${source}。合成候选已修正`);
			for (const difference of [
				{ key: "deploy-p3" },
				{ investigator: "implementer" },
				{ status: "resolved" },
				{ updatedAt: timestamp(10) },
				{ updatedAt: "2026-12-32T00:00:00Z" },
				{ failureWindow: `${timestamp(8)}/${timestamp(10)}` },
				{ failureAttempt: "102/1" },
				{ conclusion: `已修正生产 Apply 103/1 ${source}。阶段不符` },
				{ conclusion: `已修正生产 Plan 103/1 ${source}。` },
			]) {
				const blockers = () => [{ ...correction.read()[0], ...difference }];
				assert.equal((await read({ blockers })).action, "investigate");
			}
			assert.equal((await read()).phase, "compatibility");
			fixture.verify.run_started_at = timestamp(10);
			assert.equal((await read()).action, "wait");
			fixture.verify.run_started_at = timestamp(13);
			fixture.jobs.at(-1).conclusion = "failure";
			assert.equal((await read()).action, "investigate");
			fixture.jobs.at(-1).conclusion = "skipped";
			fixture.failure.run_attempt = 2;
			assert.equal((await read()).action, "investigate");
			fixture.failure.run_attempt = 1;
			fixture.missingPage();
			assert.equal((await read()).action, "investigate");
		},
	);

	await t.test(
		"a corrected activation Plan keeps the adopted App across Daily wakes",
		async () => {
			const fixture = historyWithFailure(compatibleReceipt);
			const correction = correctionFixture();
			correction.locate(`已修正生产 Plan 103/1 ${source}。同一 App 输入已修正`);
			const read = (candidateSha) =>
				readProductionRelease(candidateSha, "104", fixture.mirrorRun, {
					...fixture.options,
					blockers: correction.read,
				});
			assert.equal((await read(source)).phase, "enabled");
			assert.deepEqual(await read(tomorrow), {
				action: "continue",
				sourceSha: source,
				version: release.version,
				revision: 113,
			});
			correction.locate(`已修正生产 Plan 103/1 ${tomorrow}。另一 App`);
			assert.equal((await read(source)).action, "investigate");
			assert.equal((await read(tomorrow)).action, "investigate");
		},
	);

	await t.test(
		"a new Daily candidate needs its own input recheck before the first write",
		async () => {
			const fixture = historyWithFailure(
				originalReceipt,
				{},
				{
					...release,
					version: "v1.2.0",
					source: { sha: tomorrow, releaseRun: 3003, attempt: 1 },
				},
			);
			const correction = correctionFixture();
			const read = (sourceSha, mirrorRun) =>
				readProductionRelease(sourceSha, "104", mirrorRun, {
					...fixture.options,
					blockers: correction.read,
				});
			correction.locate(`已修正生产 Plan 103/1 ${source}。首日输入已修正`);
			assert.equal((await read(source)).action, "publication");
			const recheck = {
				action: "recheck-input",
				run: 103,
				attempt: 1,
				sourceSha: tomorrow,
			};
			assert.deepEqual(await read(tomorrow), recheck);
			assert.deepEqual(await read(tomorrow, fixture.mirrorRun), recheck);
			const api = fixture.options.api;
			fixture.options.api = (path, args) =>
				path === "git/ref/heads/main"
					? { ref: "refs/heads/main", object: { type: "commit", sha: source } }
					: api(path, args);
			assert.deepEqual(await read(tomorrow), {
				action: "wait",
				reason: "source-unproven",
			});
			fixture.options.api = api;
			fixture.verify.run_started_at = timestamp(10);
			assert.equal((await read(tomorrow)).action, "wait");
			fixture.verify.run_started_at = timestamp(13);
			correction.locate(`已修正生产 Plan 103/1 ${tomorrow}。新派单输入已复核`);
			assert.equal((await read(tomorrow)).action, "publication");
			const deploy = await read(tomorrow, fixture.mirrorRun);
			assert.equal(deploy.sourceSha, tomorrow);
			assert.equal(deploy.phase, "compatibility");
		},
	);

	await t.test(
		"mixed failures need exact attempts, continuous adoption and settled write effects",
		async () => {
			const observed = {
				revision: originalReceipt.sdkSessionWrite.revision,
				sourceSha: original,
				version: originalReceipt.version,
				publication: originalReceipt.publication,
				phase: originalReceipt.sdkSessionWrite.phase,
				sdkDigest: originalReceipt.sdkSessionWrite.sdkDigest,
				workerDigest: originalReceipt.sdkSessionWrite.workerDigest,
				installationSha256: "1".repeat(64),
				historySha256: "2".repeat(64),
				revisionRecordSha256: "3".repeat(64),
				manifestSha256: "4".repeat(64),
				releaseSha256: "5".repeat(64),
				revisionCreatedAt: timestamp(1),
			};
			const fixture = historyWithFailure({
				...originalReceipt,
				helmCommit: "6".repeat(40),
				revisionBefore: observed.revision,
				productionAdoption: observed,
			});
			const originalJobApi = fixture.options.api;
			const receipt = {
				...originalReceipt,
				run: { id: "102", attempt: "1" },
				command: "deploy",
				phase: "apply",
				passed: false,
				helmCommit: "6".repeat(40),
				revisionBefore: observed.revision,
				revisionAfter: observed.revision,
				steps: [{ name: "gate", exitCode: 2, seconds: 1 }],
				sessionRecovery: { revision: observed.revision, restored: true },
			};
			const failedApply = fixture.record(receipt, {
				created_at: timestamp(4),
				run_started_at: timestamp(5),
				updated_at: timestamp(7),
				conclusion: "failure",
			});
			const jobs = ["Plan", "candidate / candidate", "Approve", "Apply"].map(
				(name, index) => ({
					id: index + 1,
					name,
					status: "completed",
					...(name === "Apply" && {
						steps: [
							{
								name,
								status: "completed",
								conclusion: "failure",
								started_at: timestamp(6),
								completed_at: timestamp(7),
							},
						],
					}),
					conclusion:
						name === "Approve"
							? "skipped"
							: name === "Apply"
								? "failure"
								: "success",
				}),
			);
			const successful = fixture.runs.find((run) => run.id === 101);
			let successfulApplyStartedAt = successful.run_started_at;
			let applyJobCount = jobs.length;
			let verifyJobAttempt = 1;
			fixture.options.api = (path, args) => {
				if (path === "actions/runs/104/attempts/1/jobs?per_page=100") {
					const pages = productionVerifyAttemptJobs(fixture.verify);
					pages[0].jobs[0].run_attempt = verifyJobAttempt;
					return pages;
				}
				if (path === "actions/runs/101/attempts/1") return successful;
				if (path === "actions/runs/101/attempts/1/jobs?per_page=100")
					return [
						{
							total_count: jobs.length,
							jobs: jobs.map((job) =>
								job.name !== "Apply"
									? job
									: {
											...job,
											conclusion: "success",
											steps: [
												{
													name: "Apply",
													status: "completed",
													conclusion: "success",
													started_at: successfulApplyStartedAt,
													completed_at: successful.updated_at,
												},
											],
										},
							),
						},
					];
				if (path === "actions/runs/102/attempts/1") return failedApply;
				if (path === "actions/runs/102/attempts/1/jobs?per_page=100")
					return [{ total_count: applyJobCount, jobs }];
				return originalJobApi(path, args);
			};
			const originalArtifact = fixture.options.artifacts.read;
			const originalAdoption = structuredClone(observed);
			let oldBaseline = false;
			let planOverrides = {};
			fixture.options.artifacts.read = (id, name, file) => {
				if (id === 102 && name === "deploy-plan-receipt-1")
					return JSON.stringify({
						...receipt,
						phase: "plan",
						passed: true,
						...planOverrides,
					});
				if (id === 101 && name === "deploy-plan-receipt-1") {
					const apply = JSON.parse(
						originalArtifact(id, "deploy-apply-receipt-1", file),
					);
					return JSON.stringify({ ...apply, phase: "plan" });
				}
				const result = originalArtifact(id, name, file);
				if (id === 101 && name === "deploy-apply-receipt-1") {
					const successfulReceipt = JSON.parse(result);
					successfulReceipt.productionAdoption = oldBaseline
						? undefined
						: originalAdoption;
					return JSON.stringify(successfulReceipt);
				}
				return result;
			};
			const correction = correctionFixture();
			correction.locate(`已修正生产 Plan 103/1 ${source}。合成候选已修正`);
			const read = () =>
				readProductionRelease(source, "104", fixture.mirrorRun, {
					...fixture.options,
					blockers: correction.read,
				});
			assert.deepEqual(await read(), { action: "investigate", run: 103 });
			receipt.failedApply = {
				before: observed,
				after: { ...observed },
				effects: {
					helm: "not-started",
					templatePublication: "not-started",
					secretBaseline: "not-started",
					preflightAdoption: "not-started",
					historyReceipt: "not-started",
					measurement: "unknown",
				},
			};
			assert.equal((await read()).phase, "compatibility");
			successfulApplyStartedAt = successful.updated_at;
			assert.equal((await read()).action, "investigate");
			successfulApplyStartedAt = successful.run_started_at;
			observed.installationSha256 =
				receipt.failedApply.after.installationSha256 = "9".repeat(64);
			observed.revisionRecordSha256 =
				receipt.failedApply.after.revisionRecordSha256 = "8".repeat(64);
			assert.equal((await read()).action, "investigate");
			Object.assign(observed, originalAdoption);
			Object.assign(receipt.failedApply.after, originalAdoption);
			verifyJobAttempt = 2;
			assert.equal((await read()).action, "wait");
			verifyJobAttempt = 1;
			const reviewCases = [];
			oldBaseline = true;
			reviewCases.push((await read()).action);
			oldBaseline = false;
			receipt.secretBaseline = {
				updated: [{ path: "fixture", sha256: "7".repeat(64) }],
				removed: [],
				readbackVerified: false,
				writeOutcome: "unknown",
			};
			reviewCases.push((await read()).action);
			delete receipt.secretBaseline;
			for (const overrides of [
				{ revisionBefore: 201 },
				{ helmCommit: "7".repeat(40) },
			]) {
				planOverrides = overrides;
				reviewCases.push((await read()).action);
			}
			planOverrides = {};
			for (const job of fixture.jobs) job.run_attempt = 2;
			reviewCases.push((await read()).action);
			for (const job of fixture.jobs) delete job.run_attempt;
			const readBound = fixture.options.artifacts.read;
			fixture.options.artifacts.read = (id, name, file) => {
				const result = readBound(id, name, file);
				return id === 104
					? JSON.stringify({ ...JSON.parse(result), revisionBefore: 201 })
					: result;
			};
			reviewCases.push((await read()).action);
			fixture.options.artifacts.read = readBound;
			assert.deepEqual(reviewCases, [
				"investigate",
				"investigate",
				"investigate",
				"investigate",
				"investigate",
				"wait",
			]);
			applyJobCount += 1;
			assert.equal((await read()).action, "investigate");
			applyJobCount -= 1;
			failedApply.run_started_at = successful.updated_at;
			assert.equal((await read()).action, "investigate");
			failedApply.run_started_at = timestamp(5);
			for (const effect of [
				"helm",
				"templatePublication",
				"secretBaseline",
				"preflightAdoption",
				"historyReceipt",
			]) {
				receipt.failedApply.effects[effect] = "unknown";
				assert.equal((await read()).action, "investigate", effect);
				receipt.failedApply.effects[effect] = "not-started";
			}
			receipt.failedApply.after.historySha256 = "9".repeat(64);
			assert.equal((await read()).action, "investigate");
			receipt.failedApply.after.historySha256 = observed.historySha256;
			const readWithContinuity = fixture.options.artifacts.read;
			fixture.options.artifacts.read = (id, name, file) => {
				const result = readWithContinuity(id, name, file);
				if (id !== 104) return result;
				const changed = JSON.parse(result);
				changed.productionAdoption.installationSha256 = "9".repeat(64);
				return JSON.stringify(changed);
			};
			assert.equal((await read()).action, "wait");
			fixture.options.artifacts.read = (id, name, file) => {
				const result = readWithContinuity(id, name, file);
				if (id !== 104) return result;
				const changed = JSON.parse(result);
				changed.sdkSessionWrite.phase = "enabled";
				return JSON.stringify(changed);
			};
			assert.equal((await read()).action, "wait");
			fixture.options.artifacts.read = (id, name, file) => {
				const result = readWithContinuity(id, name, file);
				if (name === "mirror-receipt-1") fixture.failure.run_attempt = 2;
				return result;
			};
			assert.equal((await read()).action, "investigate");
		},
	);

	await t.test(
		"a replacement with no Apply leaves the same failure to reconcile",
		async () => {
			const fixture = historyWithFailure(originalReceipt);
			const cancelled = fixture.record(
				{
					...originalReceipt,
					run: { id: "105", attempt: "1" },
					command: "deploy",
					passed: false,
					phase: "plan",
				},
				{
					created_at: timestamp(10),
					run_started_at: timestamp(11),
					updated_at: timestamp(12),
					conclusion: "cancelled",
					check_suite_id: 105,
				},
			);
			const readFixture = fixture.options.api;
			let conclusion = "skipped";
			fixture.options.api = (path, args) => {
				if (path === "actions/runs/105/attempts/1") return cancelled;
				if (path === "check-suites/105/check-runs?per_page=100")
					return {
						check_runs: [{ id: 205, output: { annotations_count: 1 } }],
					};
				if (path === "check-runs/205/annotations?per_page=100")
					return [{ message: "Replaced by a newer queued request" }];
				if (path === "actions/runs/105/attempts/1/jobs?per_page=100")
					return [
						{ total_count: 1, jobs: [{ id: 1, name: "Apply", conclusion }] },
					];
				return readFixture(path, args);
			};
			const correction = correctionFixture();
			const read = () =>
				readProductionRelease(source, "104", fixture.mirrorRun, {
					...fixture.options,
					blockers: correction.read,
				});
			assert.deepEqual(await read(), { action: "investigate", run: 103 });
			correction.locate(`已修正生产 Plan 103/1 ${source}。合成候选已修正`);
			assert.equal((await read()).phase, "compatibility");
			conclusion = "success";
			assert.equal((await read()).command, undefined);
		},
	);

	await t.test(
		"the correction and latest attempt are checked again after mirror readback",
		async () => {
			const fixture = historyWithFailure(originalReceipt);
			const correction = correctionFixture();
			correction.locate(`已修正生产 Plan 103/1 ${source}。合成候选已修正`);
			const read = () =>
				readProductionRelease(source, "104", fixture.mirrorRun, {
					...fixture.options,
					blockers: correction.read,
				});
			const readArtifact = fixture.options.artifacts.read;
			fixture.options.artifacts.read = (id, name, file) => {
				const artifact = readArtifact(id, name, file);
				if (name === "mirror-receipt-1") fixture.failure.run_attempt = 2;
				return artifact;
			};
			assert.deepEqual(await read(), { action: "investigate", run: 103 });
			fixture.failure.run_attempt = 1;
			fixture.options.artifacts.read = (id, name, file) => {
				const artifact = readArtifact(id, name, file);
				if (name === "mirror-receipt-1")
					correction.locate(`已修正生产 Plan 103/1 ${original}。另一个候选`);
				return artifact;
			};
			assert.deepEqual(await read(), { action: "investigate", run: 103 });
			// A new matching registration cannot hide changed attempt timing
			// behind an unchanged Verify cutoff.
			correction.locate(`已修正生产 Plan 103/1 ${source}。已复核输入`);
			fixture.options.artifacts.read = (id, name, file) => {
				if (name === "mirror-receipt-1") {
					fixture.failure.run_started_at = timestamp(8);
					correction.read()[0].failureWindow = `${timestamp(8)}/${timestamp(10)}`;
				}
				return readArtifact(id, name, file);
			};
			assert.deepEqual(await read(), {
				action: "wait",
				reason: "production-baseline-moved",
			});
		},
	);

	await t.test(
		"an earlier-created rerun that writes later takes precedence",
		async () => {
			const fixture = historyWithFailure(originalReceipt);
			const adopted = {
				...compatibleReceipt,
				run: { id: "102", attempt: "2" },
				phase: "apply",
				command: "deploy",
				revisionAfter: 113,
			};
			const rerun = fixture.record(adopted, {
				created_at: timestamp(7),
				run_started_at: timestamp(17),
				updated_at: timestamp(18),
			});
			fixture.record(
				{ ...compatibleReceipt, run: { id: "106", attempt: "1" } },
				{
					created_at: timestamp(20),
					run_started_at: timestamp(21),
					updated_at: timestamp(22),
				},
			);
			fixture.runs.sort(
				(left, right) =>
					Date.parse(right.created_at) - Date.parse(left.created_at),
			);
			const read = (candidateSha) =>
				readProductionRelease(candidateSha, "106", fixture.mirrorRun, {
					...fixture.options,
					blockers: () => [],
				});
			assert.equal((await read(source)).phase, "enabled");
			assert.equal((await read(tomorrow)).action, "continue");
			rerun.run_started_at = timestamp(10);
			assert.equal((await read(source)).command, undefined);
			fixture.failure.run_started_at = timestamp(23);
			fixture.failure.updated_at = timestamp(24);
			assert.equal((await read(source)).action, "investigate");
		},
	);
});
