import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
	productionReleaseDecision,
	readProductionRelease,
} from "../deploy/release/production-release.ts";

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

test("the release reader binds the actual Verify attempt after the adopted production write", async () => {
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
		updated_at: "2026-12-16T12:00:00Z",
		display_title: "workflow_dispatch | deploy-production | deploy",
	};
	const verify = {
		...run,
		id: 22,
		run_started_at: "2026-12-16T12:00:01Z",
		display_title: "workflow_dispatch | deploy-production | verify",
	};
	const setup = scenario("enabled");
	const receipt = {
		...setup.receipt,
		sourceSha,
		run: { id: "22", attempt: "1" },
		executor: { sha: sourceSha, dispatchSha: sourceSha, relation: "dispatch" },
	};
	const queue = {
		...setup.queue,
		settledWrite: { run: 21, attempt: 1, command: "deploy" },
		deployed: { run: 21, unknown: "expired Apply receipt" },
	};
	const options = {
		api(path) {
			if (path === "actions/runs/21") return deploy;
			if (path === "actions/runs/22") return verify;
			assert.fail(path);
		},
		artifacts: {
			read(id, name, file) {
				assert.deepEqual(
					[id, name, file],
					[22, "deploy-plan-receipt-1", "deploy-receipt.json"],
				);
				return JSON.stringify(receipt);
			},
		},
		queue: () => queue,
	};
	assert.equal(
		(await readProductionRelease(sourceSha, "22", undefined, options)).action,
		"complete",
	);
	// A prior attempt or one that started before the writer settled is no proof.
	receipt.run.attempt = "2";
	await assert.rejects(
		readProductionRelease(sourceSha, "22", undefined, options),
		/Verify receipt does not match/,
	);
	receipt.run.attempt = "1";
	verify.run_started_at = "2026-12-16T11:59:59Z";
	await assert.rejects(
		readProductionRelease(sourceSha, "22", undefined, options),
		/Verify must read after/,
	);
});
