import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	pack,
	preflightCapacityInputSha256,
} from "../../deploy/ack/preflight-results.ts";
import {
	assertTemplateCapacityReceipt,
	readSingleAgentTemplateValidationInput,
	readTemplateValidationAdoptionInputs,
	templatePreflightValidationReceipt,
	validateTemplateValidationExpectations,
} from "../../deploy/ack/template-validation.mjs";
import { validateCapacityBindings } from "../../deploy/ack/workload-capacity.ts";
import { adoptTemplateValidationV2 } from "../../packages/model-catalog/dist/index.mjs";
import {
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";

export function candidateReleaseManifests(sourceSha, templates) {
	const pinnedImage = (
		name,
		digest = "sha256:" + createHash("sha256").update(name).digest("hex"),
	) => ({
		repository: "ghcr.io/agoraio-extensions/agent-infra/" + name,
		digest,
	});
	const groups = {
		"platform-amd64": {
			web: pinnedImage("web"),
			platformApi: pinnedImage("platform-api"),
			platformWorker: pinnedImage("platform-worker"),
			enterpriseDirectorySync: pinnedImage("enterprise-directory-sync"),
		},
		"runtime-host": {
			runtimeHost: pinnedImage("agent-runtime-host"),
			customBase: pinnedImage("custom-agent-base"),
		},
		"templates-amd64": Object.fromEntries(
			Object.entries(templates).map(([id, image]) => [
				id,
				pinnedImage("agent-runtime-" + id, image),
			]),
		),
	};
	return Object.fromEntries(
		Object.entries(groups).map(([name, images]) => [
			name,
			{
				schemaVersion: 1,
				commitSha: sourceSha,
				platform: "linux/amd64",
				images,
			},
		]),
	);
}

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
	const resourceConfigurationHash =
		workloadResourceConfigurationHashV1(capacity);
	const capacityProfile = (imageDigest, bytes) => ({
		schemaVersion: 1,
		imageDigest,
		resourceProfileRef: capacity.resourceProfileRef,
		resourceConfigurationHash,
		maximumConcurrentExecutions: 1,
		conformanceEvidenceHash: createHash("sha256").update(bytes).digest("hex"),
	});
	const verifyCapacity = (template, preflight, receipt, bytes) => {
		const profile = capacityProfile(template.imageDigest, bytes);
		assertTemplateCapacityReceipt(
			receipt,
			preflight,
			template,
			scope.source,
			undefined,
			capacity,
		);
		validateCapacityBindings(
			[{ source: { kind: "standard", templateId: template.templateId } }],
			[template],
			capacity,
			[profile],
			new Map([[template.imageDigest, bytes]]),
		);
		return profile;
	};
	const measurement = (imageDigest) => ({
		schemaVersion: 1,
		imageDigest,
		sourceCommit: scope.source,
		scope: "ack-runtime-capacity",
		maximumConcurrentExecutions: 1,
		terminalStatus: "completed",
		replyMatched: true,
		submittedAt: measured.validatedAt,
		completedAt: measured.validatedAt,
		modelOperationCount: 1,
		observedResources: capacity.resources,
		storageSize: capacity.storageSize,
		storageClassName: capacity.storageClassName,
	});
	const candidateMeasurement = {
		...measurement(target.imageDigest),
		transport: target.transport,
		observedContainerResources: [
			{
				name: "runtime",
				resources: piContainerResources(capacity.resources, "host"),
			},
			{
				name: "claude-paseo",
				resources: piContainerResources(capacity.resources, "pi"),
			},
		],
	};
	const capacityBytes = Buffer.from(JSON.stringify(candidateMeasurement));
	const candidateProfile = verifyCapacity(
		{
			templateId: "claude",
			imageDigest: target.imageDigest,
			transport: target.transport,
		},
		evidence.preflight,
		candidateMeasurement,
		capacityBytes,
	);
	const capacityHash = candidateProfile.conformanceEvidenceHash;
	const candidateBinding = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			target,
			scope,
			imageRepository: registry + "/agent-runtime-claude",
			validation: adoptTemplateValidationV2({
				...evidence,
				context,
				adoptedAt: Date.now(),
			}),
			preflight: evidence.preflightBytes.toString("base64"),
			capacity: candidateProfile,
		}),
	).toString("base64");
	const nativeFiles = {};
	const profiles = [];
	const templates = {};
	const modelBindings = [];
	const expectations = {
		schemaVersion: 1,
		sourceSha: scope.source,
		minValidityMs: 300_000,
		templates: [],
	};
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
		const template = {
			templateId,
			imageDigest,
			driver,
			configurationRevision: candidate.configurationRevision,
			modelId: candidate.modelId,
			validationFile: write(templateId + "-native-model.json", candidate),
			preflightFile: write(
				templateId + "-native-preflight.json",
				nativePreflight,
			),
		};
		expectations.templates.push(template);
		const capacityReceipt = measurement(imageDigest);
		const bytes = Buffer.from(JSON.stringify(capacityReceipt));
		const profile = verifyCapacity(
			template,
			nativePreflight,
			capacityReceipt,
			bytes,
		);
		nativeFiles[`evidence/capacity/${profile.conformanceEvidenceHash}.json`] =
			bytes.toString("base64");
		profiles.push(profile);
		templates[templateId] = {
			configurationRevision: candidate.configurationRevision,
			modelId: candidate.modelId,
		};
		modelBindings.push({
			templateId,
			imageDigest,
			imageRepository: registry + "/agent-runtime-" + templateId,
			driver,
			protocol:
				templateId === "codex"
					? "openai-responses-v1"
					: "anthropic-messages-v1",
		});
	}
	const checked = await validateTemplateValidationExpectations(expectations);
	assert.equal(checked.pass, true, JSON.stringify(checked.results));
	for (const approved of await readTemplateValidationAdoptionInputs(
		expectations,
		context,
	)) {
		const id = approved.templateId;
		nativeFiles[`evidence/template-validation/${id}/candidate.json`] =
			approved.candidateBytes.toString("base64");
		nativeFiles[`evidence/template-validation/${id}/preflight.json`] =
			approved.preflightBytes.toString("base64");
		nativeFiles[`api/template-validation-${id}.json`] = Buffer.from(
			JSON.stringify(
				adoptTemplateValidationV2({
					...approved,
					context,
					adoptedAt: Date.now(),
				}),
			),
		).toString("base64");
	}
	nativeFiles["worker/execution-capacity-profiles.json"] = Buffer.from(
		JSON.stringify({ schemaVersion: 1, profiles }),
	).toString("base64");
	const capacityInput = JSON.stringify(capacity);
	const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
	const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
	const encryptionKeys = {
		schemaVersion: 1,
		activeWrappingKeyVersion: "fixture-key",
		keys: [
			{
				schemaVersion: 1,
				keyVersion: "fixture-key",
				wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
				publicKeySpkiDerBase64: publicKeyDer.toString("base64"),
				publicKeyFingerprint: createHash("sha256")
					.update(publicKeyDer)
					.digest("hex"),
				rsaModulusBits: 3072,
				status: "active",
			},
		],
	};
	const apiConfiguration =
		"export const apiInput=" +
		JSON.stringify({
			templates: modelBindings.map((modelBinding) => ({
				templateId: modelBinding.templateId,
				imageDigest: modelBinding.imageDigest,
				imageReference: `${modelBinding.imageRepository}@${modelBinding.imageDigest}`,
				allowedEnvironmentKeys: [],
				allowedSecretKeys: [],
				platformManagedKeys: [],
				connectionEnabled: false,
				validationContext: context,
				modelBinding,
				configurationRevision:
					templates[modelBinding.templateId].configurationRevision,
			})),
			imageRepository: registry + "/agent-runtime-claude",
			registry: {
				endpoint: `https://${registry.split("/")[0]}`,
				imageReferencePrefix: registry,
				admissionPolicyRef: "fixture-policy",
			},
			taskAdmissionPolicy: {
				maximumWaitingTasksPerAgent: 2,
				waitingTimeoutMs: 60_000,
			},
			resourceProfile: {
				profileId: "fixture",
				displayName: "Fixture",
				estimatedResources: {
					cpuMillicores: 500,
					memoryMiB: 1024,
					storageGiB: 2,
				},
			},
			channelPolicy: { revision: "fixture-channel", bindings: [] },
			encryptionKeys,
			modelCatalog: { revision: "fixture-catalog" },
			agentDefaultRelayKeyPolicy: {
				templateBindings: modelBindings,
				relayEndpointId: "fixture-endpoint",
				relayBaseUrl: "https://relay.example.test/v1",
			},
			personalRelayKeyValidation: {
				profile: "sub2api-key-billing-v1",
				billingUrl: "https://billing.example.test/v1/sub2api/billing",
			},
		}) +
		`;
apiInput.loadAuthorityContext = async () => ({ schemaVersion: 1, users: [], organizationIds: [] });
apiInput.modelCatalog.load = async () => { throw new Error("Unexpected catalog I/O"); };
apiInput.registry.policy = { authorize: async () => ({ status: "rejected" }) };
`;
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
		modelBindings,
		apiConfiguration,
		settings: { schemaVersion: 1, templates },
		images: Object.fromEntries(
			modelBindings.map((item) => [item.templateId, item.imageDigest]),
		),
	};
}
