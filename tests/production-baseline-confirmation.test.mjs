import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	historicalActionsLists,
	readBaselineHistory,
} from "../deploy/release/production-baseline-history.ts";
import { readProductionRelease } from "../deploy/release/production-release.ts";

import {
	actionsFixture,
	addIndependentVerification,
} from "./support/production-baseline-actions.mjs";
import { snapshot } from "./support/production-baseline-evidence.mjs";
import {
	nativeAuditVariants,
	nativeReadbackVariants,
} from "./support/production-baseline-native-mutations.mjs";

function runProtectedConfirmation(
	t,
	drift,
	measured,
	measurementCase,
	retention,
) {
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
				...(retention && { BASELINE_TEST_RETENTION_CONTROL: "1" }),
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

test("the protected confirmation verifies the ordered conditional pruning of an ordinary log", (t) => {
	runProtectedConfirmation(t, undefined, false, undefined, true);
});

test("protected confirmation stops before writing for contradictory native evidence", async (t) => {
	for (const name of [...nativeAuditVariants, ...nativeReadbackVariants])
		await t.test(name, (check) =>
			runProtectedConfirmation(
				check,
				name,
				false,
				undefined,
				name.startsWith("log-delete-"),
			),
		);
});

test("original Helm reads can stop Apply on either side of the single claim", async (t) => {
	for (const name of ["staging-read-before-claim", "staging-read-at-claim"])
		await t.test(name, (check) => runProtectedConfirmation(check, name));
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
		"acceptance-before-claim",
		"acceptance-after-claim",
		"acceptance-log-deletion",
		"acceptance-audit-multivalue",
		"acceptance-template-missing",
		"acceptance-principal-stop-unknown",
		"acceptance-four-202",
		"acceptance-cross-run-request",
		"acceptance-cross-run-operation",
		"acceptance-claim-after-plan",
		"acceptance-log-dry-run",
		"acceptance-log-page",
		"acceptance-success-after-plan",
		"acceptance-missing-worker-observation",
		"acceptance-principal-stop-after-save",
		"acceptance-filtered-log-list",
		"acceptance-untagged-protected-delete",
		"acceptance-log-inventory-after-claim",
		"acceptance-success-without-transaction",
		"acceptance-previous-log-replaced",
		"acceptance-fallback-before-primary",
		"acceptance-retention-above-limit",
		"acceptance-retention-leading-zero",
		"acceptance-contradictory-worker",
		"acceptance-late-platform",
		"staging-entire-batch-missing",
		"staging-reservation-missing",
		"staging-kept-read-missing",
		"staging-kept-after-claim",
		"staging-replacement-wrong-rv",
		"staging-out-of-approval",
	]) {
		await t.test(change, (check) => runProtectedConfirmation(check, change));
	}
});

test("production queue verifies the exact old window but keeps the genuine failures open", () => {
	const snapshot = actionsFixture().queue();
	assert.equal(snapshot.status, "chain-failed");
	assert.equal(snapshot.failure.run, 49718697384);
	assert.equal(snapshot.settledWrite, null);
	const { acceptanceHistory, ...baseline } = snapshot.baselineConfirmation;
	assert.deepEqual(baseline, {
		state: "requires-physical-evidence",
		anchor: "49325066018/1",
		latestPlanFailure: "49718697384/1",
		failedApplies: ["49489674128/1", "49535013176/1", "49666752955/1"],
	});
	assert.deepEqual(
		acceptanceHistory.map((attempt) => attempt.run),
		[49443420597, 49462625882, 49478174823, 49699318331, 49956852088],
	);
});

test("the fixed history preserves the distinct native run list and attempt times", () => {
	const fixture = actionsFixture();
	const { runs, maintenance } = historicalActionsLists(fixture.api);
	const listed = runs.find((run) => run.id === 49489674128);
	const detail = fixture.api("actions/runs/49489674128");
	const native = fixture.api("actions/runs/49489674128/attempts/1");
	const jobs = fixture.jobs.get(49489674128);
	const apply = jobs.find((job) => job.id === 152357025216);
	assert.equal(listed.updated_at, "2026-12-15T07:56:02Z");
	assert.equal(detail.updated_at, listed.updated_at);
	assert.equal(native.updated_at, "2026-12-15T07:56:03Z");
	assert.equal(apply.completed_at, listed.updated_at);
	assert.deepEqual(
		apply.steps.map((step) => [step.started_at, step.completed_at]),
		[["2026-12-15T07:46:37Z", "2026-12-15T07:55:49Z"]],
	);
	const { acceptanceHistory, ...baseline } = readBaselineHistory(
		runs,
		maintenance,
		fixture.api,
		fixture.artifacts,
	);
	assert.deepEqual(baseline, {
		state: "requires-physical-evidence",
		anchor: "49325066018/1",
		latestPlanFailure: "49718697384/1",
		failedApplies: ["49489674128/1", "49535013176/1", "49666752955/1"],
	});
	assert.deepEqual(acceptanceHistory.at(-1), {
		run: 49956852088,
		executor: "a054697715152b0a82ff8ccac145ec3c497e8fec",
		plan: {
			id: 17072837575,
			digest:
				"sha256:10d7de4bdf969267d2045907034268d0fe69e15af395aa8f30b57e723604965d",
		},
		startedAt: "2026-12-17T02:10:11Z",
		completedAt: "2026-12-17T02:23:51Z",
		subjectCount: 1,
		passedTemplates: ["claude", "pi"],
		log: "deploy-log-49956852088-1-plan",
		logNamespace: "agent-infra-deploy-logs",
	});
});

test("source time mutations and an additional acceptance cannot complete the fixed history", async (t) => {
	const original = 49489674128;
	const listEnd = "2026-12-15T07:56:02Z";
	const attemptEnd = "2026-12-15T07:56:03Z";
	const adjust = (stamp) => new Date(Date.parse(stamp) + 1_000).toISOString();
	for (const [name, alter] of [
		[
			"list plus one second",
			({ listed }) => {
				listed.updated_at = attemptEnd;
			},
		],
		[
			"attempt plus one second",
			({ attempt }) => {
				attempt.updated_at = "2026-12-15T07:56:04Z";
			},
		],
		[
			"both set to list time",
			({ attempt }) => {
				attempt.updated_at = listEnd;
			},
		],
		[
			"swapped source times",
			({ listed, attempt }) => {
				listed.updated_at = attemptEnd;
				attempt.updated_at = listEnd;
			},
		],
		[
			"another run moves by the same amount",
			({ runs, fixture }) => {
				const id = 49535013176;
				const attempt = fixture.runs.get(id);
				attempt.updated_at = adjust(attempt.updated_at).replace(".000Z", "Z");
				runs.find((row) => row.id === id).updated_at = attempt.updated_at;
			},
		],
		[
			"Apply job crosses the original finish",
			({ apply }) => {
				apply.completed_at = attemptEnd;
			},
		],
		[
			"Apply job crosses the attempt finish",
			({ apply }) => {
				apply.completed_at = "2026-12-15T07:56:04Z";
			},
		],
		[
			"Apply step ends after its job",
			({ apply }) => {
				apply.steps[0].completed_at = attemptEnd;
			},
		],
		[
			"Apply step time changes within its job",
			({ apply }) => {
				apply.steps[0].completed_at = "2026-12-15T07:55:50Z";
			},
		],
		[
			"missing list row",
			({ runs }) => {
				runs.splice(
					runs.findIndex((row) => row.id === original),
					1,
				);
			},
		],
		[
			"duplicate list row",
			({ runs, listed }) => {
				runs.push({ ...listed });
			},
		],
		[
			"missing attempt detail",
			({ fixture }) => {
				const api = fixture.api;
				fixture.api = (path) =>
					path === `actions/runs/${original}/attempts/1`
						? undefined
						: api(path);
			},
		],
		[
			"extra unknown acceptance 49956900000/1",
			({ runs }) => {
				runs.push({
					...runs.find((row) => row.id === 49699318331),
					id: 49956900000,
					run_started_at: "2026-12-17T12:00:00Z",
					updated_at: "2026-12-17T12:03:00Z",
				});
			},
		],
	]) {
		await t.test(name, () => {
			const fixture = actionsFixture();
			const { runs, maintenance } = historicalActionsLists(fixture.api);
			const listed = runs.find((row) => row.id === original);
			const attempt = fixture.runs.get(original);
			const apply = fixture.jobs
				.get(original)
				.find((job) => job.name === "Apply");
			alter({ runs, fixture, listed, attempt, apply });
			assert.throws(
				() =>
					readBaselineHistory(
						runs,
						maintenance,
						fixture.api,
						fixture.artifacts,
					),
				name.startsWith("extra unknown acceptance")
					? /additional production attempt can affect the historical baseline/u
					: /historical attempt drift|original historical Apply job end changed|production execution step unbound|historical step window|historical Apply step window changed|historical production attempt missing|production run provenance unavailable/u,
			);
		});
	}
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

test("production queue preserves the executor in its actual GitHub --jq projection", async () => {
	const fixture = actionsFixture();
	const verify = addIndependentVerification(fixture, {
		baselineSnapshot: snapshot,
	});
	const acceptance = 49956852088;
	let projected = 0;
	const api = (path, flags) => {
		const payload = fixture.api(path);
		const index = flags?.indexOf("--jq") ?? -1;
		if (index < 0) return payload;
		projected++;
		return payload.map((page) =>
			JSON.parse(
				execFileSync("jq", ["-r", flags[index + 1]], {
					input: JSON.stringify(page),
					encoding: "utf8",
				}),
			),
		);
	};
	const release = () =>
		readProductionRelease("a".repeat(40), String(verify), undefined, {
			api,
			artifacts: fixture.artifacts,
			logs: fixture.logs,
			blockers: () => [],
		});
	const exact = await release();
	assert.ok(projected > 0);
	assert.equal(exact.baselineConfirmation?.currentVerify?.run, verify);
	assert.equal(
		exact.baselineConfirmation.acceptanceHistory.at(-1).run,
		acceptance,
	);
	const originalApi = fixture.api;
	for (const runId of [...fixture.runs.keys()].filter((id) => id !== verify)) {
		for (const sha of [undefined, "b".repeat(40)]) {
			const result = await readProductionRelease(
				"a".repeat(40),
				String(verify),
				undefined,
				{
					api(path, flags) {
						if (path.includes("actions/workflows/deploy-production.yml/runs")) {
							const page = originalApi(path)[0];
							return [
								JSON.parse(
									execFileSync("jq", ["-r", flags[flags.indexOf("--jq") + 1]], {
										input: JSON.stringify({
											...page,
											workflow_runs: page.workflow_runs.map((run) =>
												run.id === runId ? { ...run, head_sha: sha } : run,
											),
										}),
										encoding: "utf8",
									}),
								),
							];
						}
						return api(path, flags);
					},
					artifacts: fixture.artifacts,
					logs: fixture.logs,
					blockers: () => [],
				},
			);
			assert.equal(result.action, "investigate");
			assert.equal(
				result.baselineConfirmation,
				undefined,
				`run ${runId} / ${sha ?? "missing SHA"}`,
			);
		}
	}
});
