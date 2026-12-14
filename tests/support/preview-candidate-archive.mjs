import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pack } from "../../deploy/ack/preflight-results.ts";
import {
	readSingleAgentTemplateValidationInput,
	templatePreflightValidationReceipt,
} from "../../deploy/ack/template-validation.mjs";
import { adoptTemplateValidationV2 } from "../../packages/model-catalog/dist/index.mjs";

export async function previewCandidateArchiveFixture(directory, scope, target) {
	const templateIds = ["codex", "claude", "opencode", "pi"];
	const write = (name, value) => {
		const path = join(directory, name);
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
		return path;
	};
	const context = {
		sourceCommit: scope.source,
		clusterUid: target.clusterUid,
		namespace: scope.namespace,
		namespaceUid: target.namespaceUid,
		installationId: target.installationId,
	};
	const measured = {
		templateId: "claude",
		sourceCommit: scope.source,
		imageDigest: target.imageDigest,
		configurationRevision: "template-1",
		modelId: "test-model",
		executionId: "test-execution",
		validatedAt: Date.now(),
	};
	const validationFile = write("candidate-model.json", {
		...measured,
		schemaVersion: 1,
		driver: "claude",
		status: "passed",
		evidenceKind: "real-runtime-model",
		validUntil: measured.validatedAt + 600_000,
	});
	const preflightFile = write(
		"measurement.json",
		templatePreflightValidationReceipt({
			...measured,
			scope: "isolated-template-real-model",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
			transport: "paseo-sdk-pod",
			transportEvidence: "original-claude-driver-session",
			validationTarget: context,
		}),
	);
	const evidence = await readSingleAgentTemplateValidationInput(
		{
			schemaVersion: 1,
			sourceSha: scope.source,
			minValidityMs: 60_000,
			templates: [
				{
					templateId: "claude",
					driver: "claude",
					imageDigest: target.imageDigest,
					configurationRevision: measured.configurationRevision,
					modelId: measured.modelId,
					transport: "paseo-sdk-pod",
					validationFile,
					preflightFile,
				},
			],
		},
		"claude",
		context,
	);
	const capacityBytes = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			sourceCommit: scope.source,
			imageDigest: target.imageDigest,
			transport: target.transport,
			scope: "ack-runtime-capacity",
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			completedAt: measured.validatedAt,
		}),
	);
	const capacityHash = createHash("sha256").update(capacityBytes).digest("hex");
	const candidateBinding = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			target,
			scope,
			imageRepository: `registry.example/project/preview/${target.slot}/agent-runtime-claude`,
			validation: adoptTemplateValidationV2({
				...evidence,
				context,
				adoptedAt: Date.now(),
			}),
			preflight: evidence.preflightBytes.toString("base64"),
			capacity: {
				schemaVersion: 1,
				imageDigest: target.imageDigest,
				resourceProfileRef: "fixture",
				resourceConfigurationHash: "a".repeat(64),
				maximumConcurrentExecutions: 1,
				conformanceEvidenceHash: capacityHash,
			},
		}),
	).toString("base64");
	const baseline = Buffer.from("{}").toString("base64");
	const files = Object.fromEntries(
		templateIds.flatMap((id) => [
			[`api/template-validation-${id}.json`, baseline],
			[`evidence/template-validation/${id}/candidate.json`, baseline],
			[`evidence/template-validation/${id}/preflight.json`, baseline],
		]),
	);
	Object.assign(files, {
		"worker/execution-capacity-profiles.json": baseline,
		["api/claude-paseo-candidate-binding.json"]: candidateBinding,
		["worker/claude-paseo-candidate-binding.json"]: candidateBinding,
		"evidence/claude-paseo/candidate.json":
			evidence.candidateBytes.toString("base64"),
		"evidence/claude-paseo/preflight.json":
			evidence.preflightBytes.toString("base64"),
		[`evidence/capacity/${capacityHash}.json`]:
			capacityBytes.toString("base64"),
	});
	const snapshot = { source: scope.source, capacity: "a".repeat(64), files };
	return { candidateBinding, archive: pack(snapshot, []) };
}
