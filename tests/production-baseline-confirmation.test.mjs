import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readProductionRelease } from "../deploy/release/production-release.ts";

import {
	actionsFixture,
	addIndependentVerification,
} from "./support/production-baseline-actions.mjs";
import { snapshot } from "./support/production-baseline-evidence.mjs";

function runProtectedConfirmation(t, drift, measured, measurementCase) {
	const directory = mkdtempSync(
		join(tmpdir(), "production-baseline-workflow-"),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const ca = join(directory, "ca.pem");
	writeFileSync(ca, "offline provider");
	execFileSync(
		process.execPath,
		[
			"--import",
			"./tests/support/production-baseline-kubernetes.mjs",
			"./tests/support/production-baseline-workflow.mjs",
		],
		{
			env: {
				...process.env,
				BASELINE_TEST_APIS: directory,
				RUNNER_TEMP: directory,
				...(drift && { BASELINE_TEST_POST_CLAIM_DRIFT: drift }),
				...(measured && { BASELINE_TEST_MEASURED_ANCHOR: "1" }),
				...(measurementCase && {
					BASELINE_TEST_HISTORICAL_MEASUREMENT: measurementCase,
				}),
				KUBERNETES_CA_FILE: ca,
				ACTIONS_ID_TOKEN_REQUEST_URL:
					"https://oidc.actions.githubusercontent.com/test",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic",
				KUBERNETES_OIDC_AUDIENCE: "test",
			},
		},
	);
}

test("the real protected Plan and Apply confirmation consume once after two native Verify jobs and approval", (t) => {
	runProtectedConfirmation(t);
});

test("the measured historical Apply adopts through the ledger CAS and performs no extra merge PATCH", (t) => {
	runProtectedConfirmation(t, undefined, true);
});

test("the protected measured confirmation enforces the original mode and attempt eligibility", async (t) => {
	for (const scenario of [
		"reuse",
		"import",
		"below-limit",
		"at-limit",
		"at-limit-prepended",
		"below-limit-prepended",
		"expired",
		"adoption-missing",
		"adoption-malformed",
		"adoption-wrong-candidate",
		"adoption-wrong-execution",
		"adoption-validity-drift",
		"adoption-configuration-drift",
		"principal",
		"approval",
		"authorization",
		"evidence",
		"read-reference",
		"read-content",
		"read-unsettled",
		"read-missing",
		"read-adoption-write-after",
		"read-adoption-write-before",
	])
		await t.test(scenario, (check) =>
			runProtectedConfirmation(check, undefined, true, scenario),
		);
});

test("a successful consumption stops before deployment when the native evidence changes", async (t) => {
	for (const change of [
		"late-migration",
		"first-verify-id",
		"first-verify-zip",
		"second-verify-id",
		"apply-job",
		"approver",
		"plan-zip",
		"plan-missing",
		"extra-verify",
		"audit-split",
		"audit-vanished",
	]) {
		await t.test(change, (check) => runProtectedConfirmation(check, change));
	}
});

test("production queue verifies the exact old window but keeps the genuine failures open", () => {
	const snapshot = actionsFixture().queue();
	assert.equal(snapshot.status, "chain-failed");
	assert.equal(snapshot.failure.run, 49718697384);
	assert.equal(snapshot.settledWrite, null);
	assert.deepEqual(snapshot.baselineConfirmation, {
		state: "requires-physical-evidence",
		anchor: "49325066018/1",
		latestPlanFailure: "49718697384/1",
		failedApplies: ["49489674128/1", "49535013176/1", "49666752955/1"],
	});
});

test("historical identity requires every original readback scope and every attempt", () => {
	for (const alter of [
		(fixture) => fixture.archives.delete(16939443080),
		(fixture) => (fixture.archives.get(16939443080).text = "wrong scope\n"),
		(fixture) =>
			(fixture.archives.get(16855219706).digest = "sha256:" + "a".repeat(64)),
		(fixture) =>
			(fixture.runs.get(49489674128).repository = {
				id: 1,
				full_name: "fork/agent-infra",
			}),
		(fixture) => (fixture.runs.get(49489674128).run_attempt = 2),
		(fixture) => fixture.jobs.get(49686859449).pop(),
		(fixture) => fixture.runs.delete(49462625882),
		(fixture) => {
			fixture.jobs
				.get(49489674128)
				.find((job) => job.name === "Apply").started_at =
				"2026-12-15T07:50:00Z";
		},
		(fixture) => {
			const jobs = fixture.jobs.get(49489674128);
			jobs.find((job) => job.name === "Plan").steps[0].completed_at = jobs.find(
				(job) => job.name === "Apply",
			).steps[0].completed_at;
		},
	]) {
		const fixture = actionsFixture();
		alter(fixture);
		const queue = fixture.queue();
		assert.equal(queue.status, "chain-failed");
		assert.equal(queue.baselineConfirmation, undefined);
		assert.equal(queue.settledWrite, null);
	}
});

test("release and Daily retain the latest Plan failure with the actual legacy receipt shapes", async () => {
	const { api, artifacts, logs } = actionsFixture();
	const release = await readProductionRelease(
		"a".repeat(40),
		"49665316902",
		undefined,
		{
			api,
			artifacts,
			logs,
			blockers: () => [],
		},
	);
	assert.equal(release.action, "investigate");
	assert.equal(release.run, 49718697384);
	assert.equal(
		release.baselineConfirmation.state,
		"requires-physical-evidence",
	);
	assert.equal(release.command, undefined);
});

test("a fresh protected Verify confirms only the current adoption of the recognized history", async () => {
	const fixture = actionsFixture();
	const id = addIndependentVerification(fixture);
	const release = () =>
		readProductionRelease("a".repeat(40), String(id), undefined, {
			api: fixture.api,
			artifacts: fixture.artifacts,
			logs: fixture.logs,
			blockers: () => [],
		});
	const result = await release();
	assert.equal(result.action, "investigate");
	assert.equal(result.baselineConfirmation.currentVerify.run, id);
	assert.equal(
		result.baselineConfirmation.currentVerify.adoption.revision,
		176,
	);
	assert.equal(result.command, undefined);
	fixture.jobs.get(id)[0].steps[0].started_at = "2026-12-16T05:59:00Z";
	assert.equal(
		(await release()).baselineConfirmation?.currentVerify,
		undefined,
	);
});

test("the same Daily history requires an explicit baseline confirmation assignment for its frozen source", async () => {
	const fixture = actionsFixture();
	const verify = addIndependentVerification(fixture, {
		baselineSnapshot: snapshot,
	});
	const source = execFileSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim();
	const failure = fixture.queue().failure;
	const correction = {
		key: "deploy-production",
		status: "located",
		investigator: "releaser",
		failureAttempt: `${failure.run}/${failure.attempt}`,
		failureWindow: `${failure.startedAt}/${failure.endedAt}`,
		updatedAt: "2026-12-16T05:00:00Z",
		conclusion: `已修正生产 Plan ${failure.run}/${failure.attempt} ${source}。复核冻结输入。`,
	};
	const release = (baselineAuthorizedSource, overrides = {}) =>
		readProductionRelease(source, String(verify), undefined, {
			api: fixture.api,
			artifacts: fixture.artifacts,
			logs: fixture.logs,
			blockers: () => [correction],
			baselineAuditTarget: `c${"a".repeat(32)}:cn-hangzhou`,
			baselineAuthorizedSource,
			...overrides,
		});
	for (const [authorization, overrides] of [
		[undefined, {}],
		["a".repeat(40), {}],
		[source, { blockers: () => [] }],
		[source, { blockers: () => [{ ...correction, failureWindow: undefined }] }],
		[
			source,
			{ blockers: () => [{ ...correction, failureAttempt: undefined }] },
		],
		[
			source,
			{
				blockers: () => [
					{
						...correction,
						failureAttempt: undefined,
						failureWindow: undefined,
					},
				],
			},
		],
		[
			source,
			{ blockers: () => [{ ...correction, failureAttempt: "49718697384/2" }] },
		],
		[
			source,
			{
				blockers: () => [
					{
						...correction,
						failureWindow: `${failure.endedAt}/${failure.endedAt}`,
					},
				],
			},
		],
		[source, { emergency: true }],
	]) {
		const denied = await release(authorization, overrides);
		assert.equal(denied.action, "investigate");
		assert.equal(denied.run, 49718697384);
		assert.equal(denied.command, undefined);
	}
	const approved = await release(source);
	assert.equal(approved.action, "publication");
	assert.equal(approved.sourceSha, source);
	assert.equal(approved.baselineConfirmation.currentVerify.run, verify);
	assert.equal(fixture.queue().status, "chain-failed");
});
