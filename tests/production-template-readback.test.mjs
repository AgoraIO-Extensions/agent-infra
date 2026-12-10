import assert from "node:assert/strict";
import test from "node:test";
import { measurementTupleKey } from "../deploy/ack/preflight-attempts.ts";
import { requireOriginalPlan } from "../deploy/ack/production-template-readback.ts";

const dispatch = "d".repeat(40);
const app = "c".repeat(40);
const other = "b".repeat(40);
const tree = "e".repeat(40);
const planSha256 = "f".repeat(64);
const tuple = {
	schemaVersion: 1,
	clusterUid: "fixture-cluster",
	namespaceUid: "fixture-namespace",
	installationId: "fixture",
	templateId: "codex",
	purpose: "capacity-and-model",
	appSource: app,
	imageDigest: `sha256:${"b".repeat(64)}`,
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
	agentCompute: "eci",
	sessionCompute: "eci",
	resourceHash: "c".repeat(64),
	budgetHash: "d".repeat(64),
	configurationHash: "e".repeat(64),
};

// One original Plan run: `tool` ran the measurement, `head` is the run's dispatch commit.
function original({ tool, head, executor }) {
	const plan = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		phase: "plan",
		command: "deploy",
		passed: true,
		run: { id: "42", attempt: "1" },
		...(executor && { executor }),
		sourceSha: app,
		preflightTool: { sourceSha: tool, treeSha: tree, protocolVersion: 1 },
		preflightMeasurementKeys: [measurementTupleKey(tuple)],
		approval: { required: false, reasons: [] },
	};
	const reader = {
		readVerified(run, name, member) {
			assert.deepEqual(
				[run, name, member],
				[42, "deploy-plan-receipt-1", "deploy-receipt.json"],
			);
			return {
				digest: `sha256:${planSha256}`,
				run: {
					id: 42,
					head_sha: head,
					head_branch: "main",
					repository_id: 1000,
					head_repository_id: 1000,
				},
				text: JSON.stringify(plan),
			};
		},
		json(path) {
			if (path === "actions/workflows/deploy-production.yml")
				return { id: 2, path: ".github/workflows/deploy-production.yml" };
			assert.equal(path, "actions/runs/42/attempts/1");
			return {
				id: 42,
				run_attempt: 1,
				workflow_id: 2,
				head_sha: head,
				head_branch: "main",
				event: "workflow_dispatch",
			};
		},
	};
	const attempt = {
		origin: {
			run: "42",
			attempt: "1",
			planSha256,
			approvalRef: null,
			tool: { sourceSha: tool, treeSha: tree, protocolVersion: 1 },
		},
	};
	return () => requireOriginalPlan(reader, tuple, attempt);
}

test("#5442 an original Plan run from the App source executor is read by its dispatch commit", () => {
	const read = original({
		tool: app,
		head: dispatch,
		executor: { dispatchSha: dispatch, sha: app, relation: "app-source" },
	});
	assert.equal(read().plan.executor.sha, app);
	assert.equal(
		original({
			tool: dispatch,
			head: dispatch,
			executor: {
				dispatchSha: dispatch,
				sha: dispatch,
				relation: "dispatch-transition",
			},
		})().plan.sourceSha,
		app,
	);
	// Plans written before #5442 ran the dispatch commit itself.
	assert.equal(
		original({ tool: dispatch, head: dispatch })().plan.executor,
		undefined,
	);
});

test("#5442 an original Plan with an inconsistent executor binding stays unconfirmed", () => {
	for (const [name, read] of [
		[
			"App source executor that is not the Plan's App source",
			original({
				tool: other,
				head: dispatch,
				executor: { dispatchSha: dispatch, sha: other, relation: "app-source" },
			}),
		],
		[
			"executor that is not the measurement tool",
			original({
				tool: dispatch,
				head: dispatch,
				executor: { dispatchSha: dispatch, sha: app, relation: "app-source" },
			}),
		],
		[
			"run head that is not the recorded dispatch commit",
			original({
				tool: app,
				head: app,
				executor: { dispatchSha: dispatch, sha: app, relation: "app-source" },
			}),
		],
		[
			"transition executor that is not the dispatch commit",
			original({
				tool: app,
				head: dispatch,
				executor: {
					dispatchSha: dispatch,
					sha: app,
					relation: "dispatch-transition",
				},
			}),
		],
		[
			"deploy Plan that records a dispatch-only executor",
			original({
				tool: dispatch,
				head: dispatch,
				executor: {
					dispatchSha: dispatch,
					sha: dispatch,
					relation: "dispatch",
				},
			}),
		],
		[
			"legacy Plan run from another commit",
			original({ tool: app, head: dispatch }),
		],
	])
		assert.throws(read, /PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED/u, name);
});
