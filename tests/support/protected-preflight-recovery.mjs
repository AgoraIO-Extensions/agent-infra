import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	createPreflightAttemptStore,
	measurementTupleKey,
} from "../../deploy/ack/preflight-attempts.ts";
import {
	hasOriginalTerminalEvidence,
	observeOriginalCleanup,
	observeOriginalMeasurement,
	reconcileOriginalMeasurement,
} from "../../deploy/ack/production-template-readback.ts";
import { createProtectedPreflightSubmit } from "../../deploy/ack/template-preflight-submit.ts";

const {
	kubeArgs,
	target,
	original,
	name,
	podUid,
	operationId,
	sessionId,
	submission,
	endpoint,
} = JSON.parse(process.env.PREFLIGHT_TEST_INPUT);
const kube = (args, input) =>
	execFileSync("kubectl", [...kubeArgs, ...args], { encoding: "utf8", input });
const store = createPreflightAttemptStore(kube);
const phase = process.argv[2];
if (phase === "submit") {
	const { status, attempt } = await store.prepare(target, original);
	assert.equal(status, "prepared");
	const submit = createProtectedPreflightSubmit({
		store,
		tuple: target,
		podUid,
		podName: name,
		validationSessionId: sessionId,
		reservationRef: attempt.reservationRef,
		send: (body) =>
			fetch(endpoint, { method: "POST", body: JSON.stringify(body) }),
		readAcceptance: () => assert.fail("the original response was lost"),
	});
	await submit({
		operationId,
		requestDigest: "4".repeat(64),
		body: { operationId, sessionId },
		recovery: submission,
	});
} else {
	const run = Number(original.run);
	const tool = original.tool;
	const reader = {
		readVerified(id, name, file) {
			assert.deepEqual(
				[id, name, file],
				[run, `deploy-plan-receipt-${original.attempt}`, "deploy-receipt.json"],
			);
			return {
				digest: `sha256:${original.planSha256}`,
				run: {
					id: run,
					head_sha: tool.sourceSha,
					head_branch: "main",
					repository_id: 1,
					head_repository_id: 1,
				},
				text: JSON.stringify({
					schemaVersion: 1,
					kind: "agent-infra-production-deploy",
					phase: "plan",
					command: "deploy",
					passed: true,
					run: { id: original.run, attempt: original.attempt },
					sourceSha: target.appSource,
					preflightTool: tool,
					preflightMeasurementKeys: [measurementTupleKey(target)],
					approval: { required: true },
				}),
			};
		},
		json(path) {
			if (path === "actions/workflows/deploy-production.yml")
				return { id: 2, path: ".github/workflows/deploy-production.yml" };
			if (path === `actions/runs/${run}/attempts/${original.attempt}/jobs`)
				return {
					jobs: [
						{ name: "Approve", status: "completed", conclusion: "success" },
					],
				};
			assert.equal(path, `actions/runs/${run}/attempts/${original.attempt}`);
			return {
				id: run,
				run_attempt: Number(original.attempt),
				workflow_id: 2,
				head_sha: tool.sourceSha,
				head_branch: "main",
				event: "workflow_dispatch",
			};
		},
	};
	const read = (attempt, retire) => {
		if (!attempt.submission.evidence)
			return {
				observed: observeOriginalMeasurement(reader, kube, target, attempt),
			};
		const cleanup = observeOriginalCleanup(
			reader,
			kube,
			target,
			attempt,
			retire,
		);
		return cleanup ? { cleanup } : { cleanupPending: true };
	};
	const { status, attempt } = await store.read(target);
	assert.equal(status, "existing");
	if (phase === "plan") {
		process.stdout.write(String(hasOriginalTerminalEvidence(attempt, read)));
	} else {
		assert.equal(phase, "apply");
		const app =
			process.env.AGENT_INFRA_PREFLIGHT_RECOVERY_APP ??
			fileURLToPath(new URL("../..", import.meta.url));
		process.stdout.write(
			await reconcileOriginalMeasurement(app, target, attempt, store, read),
		);
	}
}
