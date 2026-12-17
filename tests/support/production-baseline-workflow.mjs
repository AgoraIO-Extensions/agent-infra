import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	baselineObject,
	runProtectedBaselineConfirmation,
} from "../../deploy/ack/production-baseline-confirmation.ts";
import {
	actionsFixture,
	addIndependentVerification,
} from "./production-baseline-actions.mjs";
import {
	evidence,
	snapshot as initialSnapshot,
	sources,
	uid,
} from "./production-baseline-evidence.mjs";

const fixture = actionsFixture();
const root = process.env.BASELINE_TEST_APIS;
const object = () =>
	baselineObject(JSON.parse(readFileSync(join(root, "object.json"), "utf8")));
writeFileSync(
	join(root, "object.json"),
	JSON.stringify({
		metadata: { uid, resourceVersion: "500", annotations: {} },
		data: { "files.gz": "fixture" },
	}),
);
const placeholder = { ...initialSnapshot, baseline: object() };
const firstVerify = addIndependentVerification(fixture, {
	baselineSnapshot: placeholder,
});
const snapshot = JSON.parse(
	fixture.archives.get(firstVerify + 1234).text,
).baselineSnapshot;
const runId = 49732000000;
const dispatch = "e".repeat(40);
const started = "2026-12-16T06:10:00Z";
const planFinished = "2026-12-16T06:13:00Z";
fixture.runs.set(runId, {
	...fixture.runs.get(49325066018),
	id: runId,
	head_sha: dispatch,
	status: "in_progress",
	conclusion: null,
	run_started_at: started,
	created_at: started,
	updated_at: started,
});
const receipt = (phase) => ({
	schemaVersion: 1,
	kind: "agent-infra-production-deploy",
	command: "deploy",
	phase,
	run: { id: String(runId), attempt: "1" },
	executor: { sha: dispatch, dispatchSha: dispatch, relation: "dispatch" },
	sourceSha: "b".repeat(40),
	version: "v0.1.29",
	publication: { runId: 49920000, attempt: 1 },
	steps: [],
});
const env = {
	...process.env,
	APPROVAL_RESULT: "success",
	PLANNED_ARTIFACT_ID: "1234567",
	PLANNED_ARTIFACT_DIGEST: `sha256:${"c".repeat(64)}`,
};
const readAudit = () => {
	try {
		return [
			...evidence(),
			...readFileSync(join(root, "audit.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map(JSON.parse),
		];
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return evidence();
	}
};
const common = {
	env,
	target: {
		verifyRun: String(firstVerify),
		cluster: `c${"a".repeat(32)}`,
		region: "cn-hangzhou",
		sourceSha: "b".repeat(40),
	},
	api: fixture.api,
	reader: fixture.artifacts,
	readSnapshot: async () => ({ ...snapshot, baseline: object() }),
	readAudit: () => ({
		events: readAudit(),
		cluster: `c${"a".repeat(32)}`,
		project: "test-ack-audit",
	}),
	readLogs: () => sources,
	readObject: object,
	confirmMain: () => undefined,
	log: () => undefined,
};
const plan = receipt("plan");
fixture.jobs.set(runId, [
	{
		id: 9999,
		name: "Plan",
		status: "in_progress",
		run_id: runId,
		run_attempt: 1,
		head_sha: dispatch,
	},
]);
await runProtectedBaselineConfirmation({
	...common,
	phase: "plan",
	receipt: plan,
});
assert.ok(
	plan.baselinePlan,
	"the real Plan path must freeze the verified baseline",
);
plan.approval = {
	required: true,
	reasons: ["production-baseline-confirmation"],
};
fixture.runs.get(runId).updated_at = planFinished;
fixture.approvals.set(runId, [
	{
		state: "approved",
		user: { id: 1 },
		environments: [{ name: "production-approval" }],
	},
]);

fixture.jobs.set(
	runId,
	[
		["Plan", planFinished],
		["candidate / candidate", "2026-12-16T06:16:00Z"],
		["Approve", "2026-12-16T06:17:00Z"],
		["Apply", null],
	].map(([name, ended], index) => ({
		id: 9999 + index,
		name,
		run_id: runId,
		head_sha: dispatch,
		run_attempt: 1,
		status: ended ? "completed" : "in_progress",
		conclusion: ended ? "success" : null,
		completed_at: ended,
		started_at: ended || "2026-12-16T06:18:00Z",
		steps:
			name === "Plan"
				? ["Plan", "Upload plan receipt"].map((step) => ({
						name: step,
						status: "completed",
						conclusion: "success",
						started_at: ended,
						completed_at: ended,
					}))
				: name === "Apply"
					? [
							{
								name,
								status: "in_progress",
								started_at: "2026-12-16T06:18:00Z",
							},
						]
					: [],
	})),
);
const second = addIndependentVerification(fixture, {
	id: firstVerify + 101,
	started: "2026-12-16T06:14:00Z",
	ended: "2026-12-16T06:15:00Z",
	baselineSnapshot: snapshot,
});
assert.notEqual(second, firstVerify);
for (const [invalid, message] of [
	[{ ...common, env: { ...env, APPROVAL_RESULT: "skipped" } }, /approval/u],
	[
		{
			...common,
			readSnapshot: async () => ({ ...snapshot, clusterUid: "replacement" }),
		},
		/current baseline/u,
	],
	[
		{ ...common, target: { ...common.target, cluster: `c${"b".repeat(32)}` } },
		/assigned cluster/u,
	],
	[
		{
			...common,
			readAudit: () => ({
				...common.readAudit(),
				project: "replaced-audit-project",
			}),
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			readAudit: () => {
				const observation = common.readAudit();
				const earlierPatch = observation.events.find(
					(event) => event.objectRef.name === "production-preflight-results",
				);
				earlierPatch.responseStatus.code = 409;
				return observation;
			},
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			reader: {
				readVerified: (run, name, member) => {
					const artifact = fixture.artifacts.readVerified(run, name, member);
					return run === firstVerify
						? { ...artifact, id: artifact.id + 1 }
						: artifact;
				},
			},
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			reader: {
				readVerified: (run, name, member) => {
					const artifact = fixture.artifacts.readVerified(run, name, member);
					return run === firstVerify
						? { ...artifact, digest: `sha256:${"8".repeat(64)}` }
						: artifact;
				},
			},
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			api: (path, flags) => {
				const response = fixture.api(path, flags);
				return path === `actions/runs/${runId}/attempts/1/jobs?per_page=100`
					? response.map((page) => ({
							...page,
							jobs: page.jobs.map((job) =>
								job.name === "Plan" ? { ...job, id: job.id + 77 } : job,
							),
						}))
					: response;
			},
		},
		/frozen Plan/u,
	],
]) {
	await assert.rejects(
		runProtectedBaselineConfirmation({
			...invalid,
			phase: "apply",
			plan,
			receipt: receipt("apply"),
		}),
		message,
	);
	assert.equal(object().marker, undefined);
	assert.equal(
		readAudit().filter((event) =>
			event.requestURI.includes("fieldManager=production-baseline"),
		).length,
		0,
	);
}
const apply = receipt("apply");
const consumed = await runProtectedBaselineConfirmation({
	...common,
	phase: "apply",
	plan,
	receipt: apply,
});
assert.equal(apply.baselineConsumption.state, "consumed");
assert.deepEqual(consumed, object());
await assert.rejects(
	runProtectedBaselineConfirmation({
		...common,
		phase: "apply",
		plan,
		receipt: receipt("apply"),
	}),
	/current baseline/u,
);
assert.equal(
	readAudit().filter((event) =>
		event.requestURI.includes("fieldManager=production-baseline"),
	).length,
	1,
);
