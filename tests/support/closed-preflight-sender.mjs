import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { measurementTupleKey } from "../../deploy/ack/preflight-attempts.ts";

export const legacyClosedSenderSource =
	"972bc5640af6a7f5f5dd1601a58df91ff7bd853e";
export const currentClosedSenderSource =
	"6d14854d0622132a307b8f4cb24b1acfa851d164";

export function closedSenderFixture(
	target,
	authority = "d".repeat(64),
	sender = "legacy",
) {
	const current = sender === "current";
	const tool = {
		sourceSha: current ? currentClosedSenderSource : legacyClosedSenderSource,
		treeSha: current
			? "58fa46c134169b0da7703a2a5f1e23a26a17d02f"
			: "aeebd6d2b9dc2b91984434df1511e923c120bca9",
		protocolVersion: 1,
	};
	const original = {
		run: "123",
		attempt: "1",
		planSha256: "1".repeat(64),
		validationId: "validation-1",
		evidenceRef: "run-123-attempt-1",
		approvalRef: "approval-123-1",
		principalRef: "production-direct-oidc",
		authorizationRevision: authority,
		tool,
	};
	const repo = { id: 1, full_name: "AgoraIO-Extensions/agent-infra" };
	const native = {
		id: 123,
		run_attempt: 1,
		workflow_id: 2,
		head_sha: tool.sourceSha,
		head_branch: "main",
		repository: repo,
		head_repository: repo,
		event: "workflow_dispatch",
		path: ".github/workflows/deploy-production.yml",
		status: "completed",
		conclusion: "failure",
	};
	const job = {
		id: 41,
		name: "Apply",
		status: "completed",
		conclusion: "failure",
		run_id: native.id,
		run_attempt: native.run_attempt,
		head_sha: native.head_sha,
		started_at: "2026-01-01T10:00:00Z",
		completed_at: "2026-01-01T10:00:20Z",
		steps: [
			{
				name: "Download trusted executor code",
				status: "completed",
				conclusion: "success",
				completed_at: "2026-01-01T10:00:02Z",
			},
			{
				name: "Apply",
				status: "completed",
				conclusion: "failure",
				started_at: "2026-01-01T10:00:03Z",
				completed_at: "2026-01-01T10:00:15Z",
			},
			{
				name: "Upload apply receipt",
				status: "completed",
				conclusion: "success",
				started_at: "2026-01-01T10:00:15Z",
				completed_at: "2026-01-01T10:00:19Z",
			},
		],
	};
	const planJob = {
		id: 40,
		name: "Plan",
		status: "completed",
		conclusion: "success",
		run_id: native.id,
		run_attempt: native.run_attempt,
		head_sha: native.head_sha,
		started_at: "2026-01-01T09:55:00Z",
		completed_at: "2026-01-01T09:59:00Z",
	};
	const approvalJob = {
		id: 42,
		name: "Approve",
		status: "completed",
		conclusion: "success",
		run_id: native.id,
		run_attempt: native.run_attempt,
		head_sha: native.head_sha,
		started_at: "2026-01-01T09:59:10Z",
		completed_at: "2026-01-01T09:59:30Z",
	};
	const plan = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		command: "deploy",
		phase: "plan",
		passed: true,
		run: { id: original.run, attempt: original.attempt },
		version: "v1.2.3",
		helmCommit: current
			? "906274f7c80c56c5d2b61a2107c47e3a5623ba58"
			: "308f5da104f4240bc0bcedad3ee5a579f18175e0",
		sourceSha: target.appSource,
		revisionBefore: 16,
		publication: { runId: 55, attempt: 2 },
		preflight: "required",
		preflightTool: tool,
		preflightMeasurementKeys: [measurementTupleKey(target)],
		approval: { required: true, reasons: ["migrations-pending"] },
	};
	const apply = {
		...plan,
		phase: "apply",
		passed: false,
		revisionAfter: 16,
		error:
			"DEPLOY_STEP_FAILED: template preflight failed; see the command output Secret",
		approval: { ...plan.approval, approved: true },
		steps: [
			{ name: "gate", exitCode: 0 },
			{ name: "template preflight", exitCode: 2 },
		],
		logNamespace: "agent-infra-deploy-logs",
		log: "deploy-log-123-1-apply",
	};
	const created = "2026-01-01T10:00:13Z";
	const log = {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: apply.log,
			namespace: apply.logNamespace,
			uid: "fixture-log-uid",
			resourceVersion: "fixture-log-version",
			creationTimestamp: created,
			labels: { "agent-infra.agora.io/deploy-log": "true" },
			managedFields: [
				{
					manager: "deploy-executor",
					operation: "Apply",
					time: created,
					fieldsType: "FieldsV1",
					fieldsV1: { "f:data": { "f:output.log.gz": {} } },
				},
			],
		},
		data: {
			"output.log.gz": gzipSync(
				[
					"",
					"$ deploy.sh prod preflight",
					`${target.templateId} ${target.imageDigest.slice(7, 19)} attempt 1: failed (ACK_TEMPLATE_PREFLIGHT_FAILED) in 1s`,
					`template-preflight: ${target.templateId} preflight failed; see /fixture/${target.templateId}.log`,
					"",
				].join("\n"),
			).toString("base64"),
		},
	};
	const commit = { sha: tool.sourceSha, tree: { sha: tool.treeSha } };
	const archiveRun = {
		id: native.id,
		head_sha: tool.sourceSha,
		head_branch: native.head_branch,
		repository_id: repo.id,
		head_repository_id: repo.id,
	};
	const planArtifact = {
		id: 20,
		digest: `sha256:${original.planSha256}`,
		run: archiveRun,
	};
	const applyArtifact = {
		id: 21,
		digest: `sha256:${"8".repeat(64)}`,
		run: { ...archiveRun },
	};
	const reader = {
		json(path) {
			if (path === "actions/workflows/deploy-production.yml")
				return { id: 2, path: ".github/workflows/deploy-production.yml" };
			if (path === "actions/runs/123/attempts/1") return native;
			if (path === "actions/runs/123/attempts/1/jobs")
				return { jobs: [planJob, approvalJob, job] };
			assert.equal(path, `git/commits/${tool.sourceSha}`);
			return commit;
		},
		readVerified(run, artifact, member) {
			assert.equal(run, 123);
			assert.equal(member, "deploy-receipt.json");
			if (artifact === "deploy-plan-receipt-1")
				return { ...planArtifact, text: JSON.stringify(plan) };
			assert.equal(artifact, "deploy-apply-receipt-1");
			return { ...applyArtifact, text: JSON.stringify(apply) };
		},
	};
	const readLog = (namespace, name) => {
		assert.equal(namespace, "agent-infra-deploy-logs");
		assert.equal(name, "deploy-log-123-1-apply");
		return JSON.stringify(log);
	};
	return {
		target,
		authority,
		original,
		reader,
		readLog,
		plan,
		apply,
		native,
		job,
		planJob,
		approvalJob,
		log,
		commit,
		planArtifact,
		applyArtifact,
	};
}
