import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	createPreflightAttemptStore,
	measurementTupleKey,
} from "../../deploy/ack/preflight-attempts.ts";
import { recordProtectedLegacyCutover } from "../../deploy/ack/production-preflight-cutover.ts";
import {
	observeOriginalCleanup,
	observeOriginalMeasurement,
	reconcileProductionPreflightBatch,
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
	fresh,
	proofFile,
	reconcileOnly,
	probeOnly,
	dropPatch,
} = JSON.parse(process.env.PREFLIGHT_TEST_INPUT);
const kube = (args, input) =>
	execFileSync("kubectl", [...kubeArgs, ...args], { encoding: "utf8", input });
const phase = process.argv[2];
let discardPatch = dropPatch;
const store = createPreflightAttemptStore((args, input) => {
	const result = kube(args, input);
	if (discardPatch && args[0] === "patch") {
		discardPatch = false;
		throw new Error("lost fixture CAS response after Kubernetes stored it");
	}
	return result;
});
if (phase === "submit") {
	const { status, attempt } = await store.prepare(target, original);
	assert.equal(status, "prepared");
	const { success: _, ...probeRecovery } = submission;
	const probeOperationId = probeOnly ? operationId : "verified-denied-probe";
	await store.registerReceiverProbe(target, attempt.reservationRef, {
		podUid,
		podName: name,
		validationSessionId: sessionId,
		operationId: probeOperationId,
		requestDigest: "3".repeat(64),
		recovery: probeRecovery,
	});
	if (probeOnly) {
		await fetch(endpoint, {
			method: "POST",
			body: JSON.stringify({ operationId, sessionId }),
		});
		assert.fail("the original probe response was lost");
	}
	await store.recordReceiverDenial(
		target,
		attempt.reservationRef,
		probeOperationId,
		"7".repeat(64),
	);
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
		probeOperationId,
	});
} else {
	const run = Number(original.run);
	const tool = original.tool;
	const reader = {
		readVerified(id, name, file) {
			if (id === 120)
				return {
					id: 41,
					digest: `sha256:${"9".repeat(64)}`,
					run: { id: 120, head_sha: "d".repeat(40), head_branch: "main" },
					text: JSON.stringify({
						schemaVersion: 1,
						kind: "agent-infra-production-deploy",
						phase: "apply",
						command: "deploy",
						run: { id: "120", attempt: "1" },
						sourceSha: target.appSource,
						preflight: "reuse",
						steps: [],
					}),
				};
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
			const legacy = {
				id: 120,
				run_attempt: 1,
				workflow_id: 2,
				head_sha: "d".repeat(40),
				head_branch: "main",
				event: "workflow_dispatch",
				status: "completed",
			};
			if (path.includes("/runs?"))
				return [{ total_count: 1, workflow_runs: [legacy] }];
			if (path === "actions/runs/120/attempts/1/jobs")
				return { total_count: 1, jobs: [{ status: "completed" }] };
			if (path === "actions/runs/120/attempts/1") return legacy;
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
	const read = (tuple, attempt, retire) => {
		assert.deepEqual(tuple, target);
		if (!attempt.submission?.evidence)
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
	const appDirectory =
		process.env.AGENT_INFRA_PREFLIGHT_RECOVERY_APP ??
		fileURLToPath(new URL("../..", import.meta.url));
	const tuples = fresh ? [fresh, target] : [target];
	const proposed = "5".repeat(40);
	const result = await reconcileProductionPreflightBatch({
		phase,
		reconcileOnly,
		appDirectory,
		tuples,
		store,
		read,
		async checkCutover(unverified) {
			if (reconcileOnly)
				assert.fail(
					"a recovery-only Apply cannot check eligibility for new sends",
				);
			const cutover = {
				schemaVersion: 1,
				kind: "agent-infra-production-preflight-cutover",
				executorSha: proposed,
				boundaryRef: "fixture-old-boundary",
				evidenceSha256: "f".repeat(64),
				unknownRanges: [],
				measurements: { [measurementTupleKey(fresh)]: "no-prior-attempt" },
				legacyRuns: [
					{
						run: 120,
						attempt: 1,
						executorSha: "d".repeat(40),
						receipt: {
							phase: "apply",
							id: 41,
							digest: `sha256:${"9".repeat(64)}`,
						},
					},
				],
			};
			try {
				const { readFileSync, writeFileSync } = await import("node:fs");
				const proof = await recordProtectedLegacyCutover(
					cutover,
					proposed,
					unverified,
					reader,
					store,
					() =>
						kube([
							"get",
							"pods,jobs",
							"-l",
							"agent-infra.validation-owner",
							"-o",
							"json",
						]),
					(source) => source === "d".repeat(40),
					{ sourcePublishedAt: "2026-12-01T00:00:00Z", currentRun: 200 },
					{
						phase,
						originalPlanProof:
							phase === "apply" ? readFileSync(proofFile, "utf8") : undefined,
						readReceiver: (kind, name) =>
							kube([
								"get",
								kind.toLowerCase(),
								name,
								"--ignore-not-found",
								"-o",
								"json",
							]),
						currentReceivers: {
							tuples,
							authorizationRevision: original.authorizationRevision,
							readSecretUid: (name) =>
								kube(["get", "secret", name, "-o", "jsonpath={.metadata.uid}"]),
						},
					},
				);
				if (phase === "plan") writeFileSync(proofFile, proof, { mode: 0o600 });
				return true;
			} catch (error) {
				if (error.message !== "PREFLIGHT_CUTOVER_LEGACY_SENDER_LIVE")
					throw error;
				return false;
			}
		},
	});
	process.stdout.write(result);
}
