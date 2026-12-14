import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	pack,
	preflightCapacityInputSha256,
} from "../../deploy/ack/preflight-results.ts";
import {
	readSingleAgentTemplateValidationInput,
	templatePreflightValidationReceipt,
} from "../../deploy/ack/template-validation.mjs";
import { adoptTemplateValidationV2 } from "../../packages/model-catalog/dist/index.mjs";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";

export async function previewCandidateArchiveFixture(
	directory,
	scope,
	target,
	registry,
) {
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
	const capacity = {
		schemaVersion: 1,
		resourceProfileRef: "fixture",
		resources: {
			requests: { cpu: "500m", memory: "1Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		storageSize: "2Gi",
		storageClassName: "fixture-storage",
	};
	const nativeFiles = {};
	const profiles = [];
	const templates = {};
	const modelBindings = [];
	for (const templateId of templateIds) {
		const driver = templateId === "opencode" ? "acp" : templateId;
		const imageDigest =
			templateId === "claude"
				? target.imageDigest
				: "sha256:" + createHash("sha256").update(templateId).digest("hex");
		const candidate = {
			...measured,
			templateId,
			imageDigest,
			driver,
			schemaVersion: 1,
			status: "passed",
			evidenceKind: "real-runtime-model",
			validUntil: measured.validatedAt + 600_000,
		};
		const nativePreflight = templatePreflightValidationReceipt({
			...candidate,
			scope: "isolated-template-real-model",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
			validationTarget: context,
		});
		const encode = (value) =>
			Buffer.from(JSON.stringify(value)).toString("base64");
		const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
		const candidateBytes = JSON.stringify(candidate);
		const preflightBytes = JSON.stringify(nativePreflight);
		nativeFiles[`evidence/template-validation/${templateId}/candidate.json`] =
			encode(candidate);
		nativeFiles[`evidence/template-validation/${templateId}/preflight.json`] =
			encode(nativePreflight);
		nativeFiles[`api/template-validation-${templateId}.json`] = encode(
			adoptTemplateValidationV2({
				candidate,
				context,
				adoptedAt: measured.validatedAt,
				candidateFileSha256: hash(candidateBytes),
				preflightFileSha256: hash(preflightBytes),
			}),
		);
		const capacityReceipt = {
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			imageDigest,
			maximumConcurrentExecutions: 1,
			terminalStatus: "completed",
			replyMatched: true,
			submittedAt: measured.validatedAt,
			completedAt: measured.validatedAt,
			modelOperationCount: 1,
			observedResources: capacity.resources,
			storageSize: capacity.storageSize,
			storageClassName: capacity.storageClassName,
		};
		const conformanceEvidenceHash = hash(JSON.stringify(capacityReceipt));
		nativeFiles[`evidence/capacity/${conformanceEvidenceHash}.json`] =
			encode(capacityReceipt);
		profiles.push({
			schemaVersion: 1,
			imageDigest,
			resourceProfileRef: capacity.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(capacity),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash,
		});
		templates[templateId] = {
			configurationRevision: candidate.configurationRevision,
			modelId: candidate.modelId,
		};
		modelBindings.push({
			templateId,
			imageDigest,
			imageRepository: registry + "/agent-runtime-" + templateId,
		});
	}
	nativeFiles["worker/execution-capacity-profiles.json"] = Buffer.from(
		JSON.stringify({ schemaVersion: 1, profiles }),
	).toString("base64");
	const capacityInput = JSON.stringify(capacity);
	const apiConfiguration =
		"export const apiInput=" +
		JSON.stringify({
			templates: modelBindings.map((modelBinding) => ({
				templateId: modelBinding.templateId,
				imageDigest: modelBinding.imageDigest,
				modelBinding,
				configurationRevision:
					templates[modelBinding.templateId].configurationRevision,
			})),
		}) +
		";";
	const workerConfiguration =
		"const templateModelBindings=" + JSON.stringify(modelBindings) + ";";
	const files = { ...nativeFiles };
	Object.assign(files, {
		["api/claude-paseo-candidate-binding.json"]: candidateBinding,
		["worker/claude-paseo-candidate-binding.json"]: candidateBinding,
		"evidence/claude-paseo/candidate.json":
			evidence.candidateBytes.toString("base64"),
		"evidence/claude-paseo/preflight.json":
			evidence.preflightBytes.toString("base64"),
		[`evidence/capacity/${capacityHash}.json`]:
			capacityBytes.toString("base64"),
	});
	const snapshot = {
		source: scope.source,
		capacity: preflightCapacityInputSha256(Buffer.from(capacityInput)),
		files,
	};
	return {
		candidateBinding,
		archive: pack(snapshot, []),
		nativeFiles,
		capacityInput,
		apiConfiguration,
		workerConfiguration,
		settings: { schemaVersion: 1, templates },
		images: Object.fromEntries(
			modelBindings.map((item) => [item.templateId, item.imageDigest]),
		),
	};
}
