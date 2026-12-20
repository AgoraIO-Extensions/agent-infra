import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	FakeRuntimeDriver,
	FileRuntimeStore,
	RuntimeHost,
} from "@agent-infra/agent-runtime";
import {
	connectionConsumerProfileFingerprintV1,
	connectionSystemAccessFingerprintV1,
} from "@agent-infra/contracts/connection-consumer-profile";
import type {
	BrowserCapabilityDeclarationV1,
	RuntimeBrowserCapabilityProbeEvidenceV1,
} from "@agent-infra/contracts/runtime";
import { RuntimeCapabilitiesResponseV1Schema } from "@agent-infra/contracts/runtime";
import {
	type PlatformSecretRecordV1,
	RuntimeCapabilitySetV1Schema,
	SkillWorkloadProjectionV1Schema,
	validateAgentWorkloadDesiredV1,
	validatePlatformSecretRecordV1,
} from "@agent-infra/contracts/workload";
import { createOciImageRegistryAdapterV1 } from "@agent-infra/image-registry";
import {
	adoptTemplateValidationV2,
	claudePaseoScopeIdentityV1,
	createDeploymentModelCatalogAdapterV1,
	createFakeModelAccessValidatorV1,
	createFakeModelCatalogAdapterV1,
	ModelConfigurationErrorV1,
	runtimeModelInjectionV1,
	runtimeModelInjectionV4,
	validateRuntimeModelProjectionV1,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import type {
	SessionSandboxDeletionProgressV1,
	SessionSandboxReconciliationClaimV1,
	SessionSandboxResourceIdentityV1,
	SessionSandboxRuntimeStateV1,
} from "@agent-infra/platform-core";
import {
	type AgentConfigurationRecordV2,
	createWorkloadReconciliationV1,
	decideSessionSandboxDrainObservationV1,
	decodeAgentConfigurationRecordV3,
	immutableSecretNameV1,
	openCodeCompanionResourceProfileRefV1,
	parseWorkloadExecutionCapacityV1,
	type SecretActivationCandidateV1,
	type SecretActivationStorePortV1,
	type WorkloadReconciliationInputV1,
	type WorkloadReconciliationStateV1,
	workloadManagementObservationV1,
} from "@agent-infra/platform-core";
import { FakeAgentManagementV1 } from "@agent-infra/platform-core/testing";
import { verifiedSessionDeploymentV1 } from "@agent-infra/platform-store";
import type {
	KubernetesObject,
	V1Deployment,
	V1Ingress,
	V1Job,
	V1Pod,
	V1Secret,
	V1Service,
	V1ServicePort,
	V1StatefulSet,
} from "@kubernetes/client-node";
import { describe, expect, it, vi } from "vitest";
import {
	runtimeGrantFixture,
	verificationForRuntimeGrant,
} from "../../../packages/agent-runtime/src/grant-fixture.test-support.js";
import { catalogFixture } from "../../../packages/model-catalog/src/catalog.fixture.js";
import { createRuntimeHostApp } from "../../agent-runtime-host/src/app.js";
import {
	readCodexPilotConfiguration,
	readRuntimeModelConfigurationV3,
} from "../../agent-runtime-host/src/configuration.js";
import { createRuntimeConnectionConsumerSnapshotV1 } from "./connection-consumer-projection.js";
import { containerBoundaryAttestationV1 } from "./container-boundary-attestation.js";
import {
	createProductionConversationRuntimeResolverV2,
	createProductionSessionSandboxReceiverV1,
} from "./conversation-deployment.js";
import { createConversationRuntimeV2 } from "./conversation-runtime.js";
import {
	fakeKubernetesApi,
	workloadRegistryFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { WorkloadKubernetesError } from "./kubernetes-client.js";
import {
	createKubernetesRuntimeAdapterV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-adapter.js";
import { secretUidAnnotation } from "./kubernetes-runtime-comparison.js";
import {
	sessionSandboxIdentityAnnotationsV1,
	sessionSandboxLabelsV1,
	sessionSandboxServiceTokenV1,
} from "./session-workload-adapter.js";
import { readInstalledWorkerTemplateReleaseV1 } from "./single-agent-template-binding.js";
import { runtimeV4Harness } from "./test-support/runtime-v4.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxModelProjectionFixture,
	sessionSandboxRuntimeAuthFixture,
	sessionSandboxTemplateBindingFixture,
} from "./test-support/session-sandbox-v4.js";
import { WorkloadDeploymentErrorV1 } from "./workload-deployment.js";
import type { WorkloadHostnameCertificateV1 } from "./workload-hostname-certificates.js";
import { WorkloadProbeIncompleteErrorV1 } from "./workload-probe-failure.js";
import {
	createSessionSandboxWorkerPolicyV1,
	createWorkloadReadinessLedgerV1,
	createWorkloadRuntimeV1,
	drainCacheableCommands,
	drainReadinessMaxAgeMs,
	isWorkloadExecutionCapacityCurrentV1,
	resolveWorkloadExecutionCapacityV1,
	sessionRecoveryConversationAdmissionsV1,
	type WorkloadRuntimeOptionsV1,
	workloadResourceConfigurationHashV1,
} from "./workload-runtime.js";

function configurationFixture(
	overrides: Partial<AgentConfigurationRecordV2> = {},
): AgentConfigurationRecordV2 {
	return {
		schemaVersion: 2,
		channels: [],
		channelRevision: "channels-a",
		agentId: "agent-a",
		revision: 1,
		modelConfiguration: null,
		secrets: [],
		environment: [],
		source: {
			kind: "custom",
			imageDigest: `sha256:${"a".repeat(64)}`,
			admissionRevision: "admission-a",
			interactionMode: "platform-adapter",
			connectionEnabled: false,
		},
		...overrides,
	};
}

it("binds the snapshot storage target into the trusted resource configuration hash", () => {
	const base = structuredClone(workloadTestPolicy);
	const target = {
		destination: {
			namespace: "agent-infra-d-ac-1107",
			podLabels: { app: "d-snapshot-storage" },
		},
		port: 9000,
	};
	expect(workloadResourceConfigurationHashV1(base)).not.toBe(
		workloadResourceConfigurationHashV1({
			...base,
			workspaceSnapshotEgress: [target],
		}),
	);
});

it.each(["custom", "multi-service", "unqualified"] as const)(
	"rejects %s before materializing an Agent in the SDK trial",
	async (source) => {
		const imageRepository =
			"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
		const imageDigest = "sha256:" + "a".repeat(64);
		const api = fakeKubernetesApi();
		const f = fixture(
			{
				client: { ...api.client, namespace: "ack-community-m1-4405" },
				policy: {
					...workloadTestPolicy,
					namespace: "ack-community-m1-4405",
					imageRepository,
					sigCoreSdkTrialImage: `${imageRepository}@${imageDigest}`,
				},
				templateModelBindings:
					source === "unqualified"
						? []
						: [
								{
									templateId: "codex",
									driver: "codex",
									protocol: "openai-responses-v1",
									transport: "paseo-sdk-pod",
									imageDigest,
								},
							],
				runtimeModelVersion: 4,
			},
			{
				configuration:
					source === "multi-service"
						? multiServiceConfigurationFixture()
						: source === "unqualified"
							? standardModelConfiguration()
							: configurationFixture(),
			},
		);
		const admission = vi.spyOn(f.options.registry, "admit");
		await f.tick(4);
		expect(f.state?.phase).toBe("failed");
		expect(admission).not.toHaveBeenCalled();
		expect(api.resources.size).toBe(0);
	},
);

function multiServiceConfigurationFixture(): AgentConfigurationRecordV2 {
	const deployment = (name: string, digest: string) => ({
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name },
		spec: {
			replicas: 1,
			selector: { matchLabels: { app: name } },
			template: {
				metadata: { labels: { app: name } },
				spec: {
					containers: [
						{
							name,
							image: `sha256:${digest.repeat(64)}`,
							ports: [{ name: "http", port: 8080, targetPort: 8080 }],
						},
					],
				},
			},
		},
	});
	const service = (name: string, entry: boolean) => ({
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name,
			...(entry
				? { annotations: { "agent-infra.agora.io/entry": "true" } }
				: {}),
		},
		spec: {
			type: "ClusterIP",
			selector: { app: name },
			ports: [{ name: "http", port: 8080, targetPort: 8080 }],
		},
	});
	return configurationFixture({
		source: {
			kind: "custom",
			imageDigest: `sha256:${"c".repeat(64)}`,
			admissionRevision: "admission-a",
			interactionMode: "self-managed",
			identityResponsibility: "self-managed",
			connectionEnabled: false,
			manifest: JSON.stringify({
				schemaVersion: 1,
				entryServiceName: "web",
				resources: [
					deployment("web", "a"),
					deployment("worker", "b"),
					service("web", true),
					service("worker", false),
				],
			}),
		},
	});
}

function pendingSecretRecord(
	overrides: {
		readonly ownerId?: string;
		readonly agentId?: string;
		readonly configRevision?: number;
		readonly name?: string;
		readonly secretId?: string;
	} = {},
): PlatformSecretRecordV1 {
	const ownerId = overrides.ownerId ?? "owner-a";
	const agentId = overrides.agentId ?? "agent-a";
	const configRevision = overrides.configRevision ?? 1;
	const name = overrides.name ?? "BOT_TOKEN";
	const secretId = overrides.secretId ?? "secret-a";
	return validatePlatformSecretRecordV1({
		schemaVersion: 1,
		secretId,
		ownerType: "agent-owner",
		ownerId,
		agentId,
		name,
		secretVersion: 1,
		configRevision,
		lifecycleState: "pending",
		crypto: {
			schemaVersion: 1,
			algorithmVersion: "aes-256-gcm:v1",
			wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
			wrappingKeyVersion: "key-a",
			aadBinding: {
				schemaVersion: 1,
				aadVersion: "platform-secret-aad:v1",
				secretId,
				ownerType: "agent-owner",
				ownerId,
				agentId,
				name,
				secretVersion: 1,
				configRevision,
				algorithmVersion: "aes-256-gcm:v1",
				wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
				wrappingKeyVersion: "key-a",
			},
			dekFingerprint: "a".repeat(64),
			nonce: "AAAAAAAAAAAAAAAA",
			ciphertext: "YWJjZA==",
			authenticationTag: "AAAAAAAAAAAAAAAAAAAAAA==",
			wrappedDek: "A".repeat(512),
		},
		createdAt: "2026-09-08T00:00:00.000Z",
		updatedAt: "2026-09-08T00:00:00.000Z",
	});
}

function materializedSecretRecord(
	lifecycleState: "applying" | "observed",
): PlatformSecretRecordV1 {
	const record = pendingSecretRecord();
	const reference = {
		schemaVersion: 1 as const,
		ownerType: record.ownerType,
		ownerId: record.ownerId,
		agentId: record.agentId,
		secretId: record.secretId,
		secretVersion: record.secretVersion,
		configRevision: record.configRevision,
		algorithmVersion: record.crypto.algorithmVersion,
		wrappingAlgorithmVersion: record.crypto.wrappingAlgorithmVersion,
		wrappingKeyVersion: record.crypto.wrappingKeyVersion,
		name: "agent-aaaaaaaaaaaaaaaa.secret-aaaaaaaaaaaaaaaa-v1-r1",
	};
	return validatePlatformSecretRecordV1({
		...record,
		lifecycleState,
		kubernetesSecretRef: reference,
		activationFence: {
			schemaVersion: 1,
			agentId: record.agentId,
			secretId: record.secretId,
			secretVersion: record.secretVersion,
			configRevision: record.configRevision,
			kubernetesSecretName: reference.name,
			workloadUid: "workload-a",
			workloadGeneration: 1,
			fence: 1,
		},
	});
}

function activeSecretRecord(): ActiveSecretRecordV1 {
	const record = materializedSecretRecord("observed");
	return validateActiveSecretRecordV1({
		...record,
		lifecycleState: "active",
	});
}

type ActiveSecretRecordV1 = Extract<
	PlatformSecretRecordV1,
	{ readonly lifecycleState: "active" }
>;

function validateActiveSecretRecordV1(input: unknown): ActiveSecretRecordV1 {
	const record = validatePlatformSecretRecordV1(input);
	if (record.lifecycleState !== "active") throw new Error();
	return record;
}

function secretCleanupStore(
	record: PlatformSecretRecordV1,
	options: {
		readonly currentConfigurationRevision?: number;
		readonly storedOwnerId?: string;
		readonly failTransitionOnce?: boolean;
		readonly activation?: boolean;
	} = {},
) {
	let persistedRecord = structuredClone(record);
	let candidate: SecretActivationCandidateV1 = {
		schemaVersion: 1,
		agentId: record.agentId,
		secretId: record.secretId,
		secretVersion: record.secretVersion,
		configRevision: record.configRevision,
		ownerType: record.ownerType,
		ownerId: options.storedOwnerId ?? record.ownerId,
		name: record.name,
		wrappingKeyVersion: record.crypto.wrappingKeyVersion,
		lifecycleState: record.lifecycleState,
		failureRetryable: null,
		encryptedRecord: record,
	};
	let claimFence = 0;
	let claimCount = 0;
	let commitCount = 0;
	let transitionFailed = options.failTransitionOnce ?? false;
	const store = {
		async claimCandidate(input, decide) {
			claimCount += 1;
			const plan = decide({
				schemaVersion: 1,
				currentConfigurationRevision:
					options.currentConfigurationRevision ?? record.configRevision,
				candidate: structuredClone(candidate),
			});
			if (plan.outcome !== "claim") return plan;
			claimFence += 1;
			return {
				outcome: "claimed" as const,
				claim: {
					schemaVersion: 1 as const,
					workerId: input.workerId,
					fence: claimFence,
					leaseExpiresAt: new Date(Date.now() + input.leaseDurationMs),
					candidate: structuredClone(candidate),
				},
			};
		},
		async recordAudit() {
			return true;
		},
		async commitTransition(input) {
			commitCount += 1;
			if (transitionFailed) {
				transitionFailed = false;
				return false;
			}
			if (
				input.claim.fence !== claimFence ||
				(!options.activation && input.plan.next.lifecycleState !== "failed")
			)
				return false;
			candidate = {
				...candidate,
				lifecycleState: input.plan.next.lifecycleState,
				failureRetryable:
					input.plan.next.lifecycleState === "failed"
						? input.plan.next.error.retryable
						: null,
			};
			persistedRecord = validatePlatformSecretRecordV1({
				...persistedRecord,
				...input.plan.next,
			});
			return true;
		},
	} satisfies SecretActivationStorePortV1;
	return {
		store,
		get record() {
			return persistedRecord;
		},
		get commits() {
			return commitCount;
		},
		get claims() {
			return claimCount;
		},
	};
}

function fixture(
	overrides: Partial<WorkloadRuntimeOptionsV1> = {},
	inputOverrides: Partial<
		Pick<WorkloadReconciliationInputV1, "configuration" | "secrets" | "state">
	> = {},
) {
	const api = fakeKubernetesApi();
	let configuration = inputOverrides.configuration ?? configurationFixture();
	let state: WorkloadReconciliationStateV1 | null =
		inputOverrides.state ?? null;
	let management: WorkloadReconciliationInputV1["management"] = {
		schemaVersion: 1,
		agentId: configuration.agentId,
		applicationId: "application-a",
		applicantId: "owner-a",
		ownerIds: ["owner-a"],
		availability: [],
		decisionReason: null,
		revision: 1,
		workloadRevision: 1,
		fence: 1,
		status: "creating",
		desiredState: "running",
		serviceAvailability: "updating",
		approvalRevision: 1,
		failureCode: null,
	};
	const runtimeFetch = vi.fn(async () => new Response("ok"));
	const options: WorkloadRuntimeOptionsV1 = {
		templateModelBindings: [
			{
				templateId: "template-a",
				imageDigest: `sha256:${"a".repeat(64)}`,
				driver: "codex",
				protocol: "openai-responses-v1",
			},
		],
		workerId: "worker-a",
		client: api.client,
		policy: {
			...workloadTestPolicy,
		},
		registry: workloadRegistryFixture({
			schemaVersion: 1,
			interactionMode: "platform-adapter",
			protocol: "acp",
			service: { port: 8080 },
			health: { path: "/healthz" },
			capabilities: {
				attachments: true,
				modelSelection: true,
				supplementaryInstruction: true,
			},
		}),
		admissionPolicyRef: "policy-a",
		registrySubjectRef: "subject-a",
		decryptor: {
			decrypt: async () => ({
				outcome: "failed",
				code: "SECRET_KEY_UNAVAILABLE",
			}),
		},
		fetch: runtimeFetch,
		probeRuntime: async () => ({ core: "passed", capabilities: {} }),
		...overrides,
	};
	return {
		...api,
		options,
		get state() {
			return state;
		},
		get management() {
			return structuredClone(management);
		},
		roundTripState() {
			state = JSON.parse(JSON.stringify(state));
		},
		setConfiguration(next: AgentConfigurationRecordV2) {
			configuration = structuredClone(next);
		},
		setManagement(next: WorkloadReconciliationInputV1["management"]) {
			management = structuredClone(next);
		},
		async tick(
			times: number,
			certificateReconciliationWrites = true,
			worker = {
				createCore: createWorkloadReconciliationV1,
				createRuntime: createWorkloadRuntimeV1,
			},
		) {
			for (let i = 0; i < times; i++) {
				await worker
					.createCore({
						certificateReconciliationWrites,
						runtime: worker.createRuntime(options),
						maximumAttempts: 2,
						store: {
							async runNext(_workerId, step) {
								state = await step({
									state,
									configuration,
									management,
									requestId: "request-a",
									traceId: "trace-a",
									secrets: inputOverrides.secrets,
								});
								return "advanced";
							},
						},
					})
					.tick("worker-a");
			}
		},
		async managementObservation() {
			assert(state);
			return workloadManagementObservationV1(
				{
					state,
					configuration,
					management,
					requestId: "request-a",
					traceId: "trace-a",
				},
				state,
			);
		},
	};
}

function rejectedRegistry(): WorkloadRuntimeOptionsV1["registry"] {
	return {
		async admit(request) {
			return {
				schemaVersion: 1,
				status: "rejected",
				requestId: request.requestId,
				traceId: request.traceId,
				error: {
					schemaVersion: 1,
					code: "IMAGE_NOT_ADMITTED",
					message: "The image is not admitted by deployment policy",
					retryable: false,
					traceId: request.traceId,
				},
			};
		},
	};
}

it("binds a verified Skill generation into Workload Desired and Applied", async () => {
	const generationId = "a".repeat(64);
	const skill = SkillWorkloadProjectionV1Schema.parse({
		schemaVersion: 1,
		agentId: "agent-a",
		agentVersion: "agent-version-1",
		skillVersion: {
			schemaVersion: 1,
			skillId: "skill-a",
			skillVersionId: "skill-version-a",
			provider: "system",
			version: "1.0.0",
			packageObjectVersion: "object-version-a",
			packageDigest: "b".repeat(64),
			manifestDigest: "c".repeat(64),
			signatureDigest: "d".repeat(64),
		},
		manifest: {
			schemaVersion: 1,
			name: "workspace-summary",
			version: "1.0.0",
			entryPath: "SKILL.md",
			files: [{ path: "SKILL.md", sizeBytes: 10, sha256: "e".repeat(64) }],
			packageDigest: "b".repeat(64),
		},
		targetPath: ".agents/skills/workspace-summary",
		readOnly: true,
		grant: {
			schemaVersion: 1,
			tools: [],
			connections: [],
			fileRoots: [],
			networkOrigins: [],
			scripts: false,
		},
	});
	const materialize = vi.fn(async () => ({
		generationId,
		skills: [skill],
		appliedBindings: [
			{
				schemaVersion: 1 as const,
				agentId: skill.agentId,
				agentVersion: skill.agentVersion,
				skillName: skill.manifest.name,
				skillVersion: skill.skillVersion,
				grant: skill.grant,
				configurationRevision: 1,
				syncRevision: 1,
				state: "synced" as const,
				failureReason: null,
				appliedReceipt: {
					schemaVersion: 1 as const,
					agentId: skill.agentId,
					agentVersion: skill.agentVersion,
					skillName: skill.manifest.name,
					configurationRevision: 1,
					syncRevision: 1,
					skillVersionId: skill.skillVersion.skillVersionId,
					generationId,
					packageDigest: skill.skillVersion.packageDigest,
					manifestDigest: skill.skillVersion.manifestDigest,
					targetPath: skill.targetPath,
					readOnly: true as const,
				},
			},
		],
	}));
	const deliveryImage = `registry.example.test/worker@sha256:${"f".repeat(64)}`;
	const f = fixture({
		skillMaterializer: { materialize },
		policy: { ...workloadTestPolicy, skillDeliveryImage: deliveryImage },
	});
	await f.tick(2);
	expect(materialize).toHaveBeenCalledWith(
		expect.objectContaining({
			agentId: "agent-a",
			configurationRevision: 1,
			workloadRevision: 1,
			fence: 1,
		}),
	);
	expect(f.state?.candidate.deployment).toMatchObject({
		skillGenerationId: generationId,
		skillDeliveryImage: deliveryImage,
		skills: [skill],
	});
});

it("publishes the deployment-owned image pull Secret without mounting it", async () => {
	const f = fixture({
		policy: { ...workloadTestPolicy, imagePullSecretName: "ack-ghcr-pull" },
	});
	await f.tick(8);
	const workload = await f.client.read<V1StatefulSet>(
		"StatefulSet",
		workloadResourceNameV1("agent-a"),
	);
	expect(workload?.spec?.template.spec?.imagePullSecrets).toEqual([
		{ name: "ack-ghcr-pull" },
	]);
	expect(workload?.spec?.template.spec?.containers[0]?.envFrom).toEqual([]);
});

it("keeps an unbound Agent workspace unchanged when bounded Skill delivery is enabled", async () => {
	const f = fixture({
		policy: {
			...workloadTestPolicy,
			skillDeliveryImage: `registry.example.test/worker@sha256:${"f".repeat(64)}`,
		},
		skillMaterializer: {
			materialize: async () => ({
				generationId: "e".repeat(64),
				skills: [],
				appliedBindings: [],
			}),
		},
	});
	await f.tick(2);
	expect(f.state?.candidate.deployment).not.toHaveProperty(
		"skillDeliveryImage",
	);
	expect(f.state?.candidate.deployment).not.toHaveProperty("skillGenerationId");
	expect(f.state?.candidate.deployment).not.toHaveProperty("skills");
});

function secretConfiguration(
	overrides: Partial<AgentConfigurationRecordV2> = {},
): AgentConfigurationRecordV2 {
	return configurationFixture({
		secrets: [
			{
				name: "BOT_TOKEN",
				secretId: "secret-a",
				version: 1,
				isSet: true,
			},
		],
		...overrides,
	});
}

const modelCredentialEnvironmentKey =
	"MODEL_CREDENTIAL_8797B0599D5943E951FFB4D92C441B669B051F3EC38058B37737816D5C061E52";

function standardModelConfiguration(
	overrides: Partial<AgentConfigurationRecordV2> = {},
): AgentConfigurationRecordV2 {
	return configurationFixture({
		source: {
			kind: "standard",
			templateId: "template-a",
			imageDigest: `sha256:${"a".repeat(64)}`,
			admissionRevision: "admission-a",
			allowedEnvironmentKeys: [modelCredentialEnvironmentKey],
			allowedSecretKeys: [modelCredentialEnvironmentKey],
			platformManagedKeys: [],
			connectionEnabled: false,
		},
		modelConfiguration: {
			catalogRevision: "catalog-a",
			options: [
				{
					optionId: "primary",
					endpointId: "endpoint-a",
					modelId: "model-a",
					reasoningLevels: ["medium"],
					credential: {
						secretId: "model-secret-a",
						version: 1,
						isSet: true,
					},
				},
			],
			defaultOptionId: "primary",
			defaultReasoningLevel: "medium",
		},
		...overrides,
	});
}

function cleanupSecrets(
	input: ReturnType<typeof secretCleanupStore>,
	materialization: "current" | "active-origin" = "current",
): NonNullable<WorkloadReconciliationInputV1["secrets"]> {
	return {
		get bindings() {
			return [{ materialization, record: input.record }];
		},
		store: input.store,
		async auditDecryption() {},
	};
}

// The standard Agent candidate provides signed readiness and lifecycle management.
const codexAgentReadinessBoundary = {
	policy: {
		...workloadTestPolicy,
		codexContainerBoundaryEnabled: true,
		runtimeAuth: sessionSandboxRuntimeAuthFixture,
	},
	containerBoundaryServiceToken: sessionSandboxDeploymentTokenFixture,
};

async function readySecretRecoveryFixture(model = false, keyless = false) {
	const record = pendingSecretRecord(
		model && !keyless
			? { name: "model:primary", secretId: "model-secret-a" }
			: {},
	);
	const storage = secretCleanupStore(record, { activation: true });
	const secrets = cleanupSecrets(storage);
	const decrypt = vi.fn(async () => ({
		outcome: "decrypted" as const,
		plaintext: new TextEncoder().encode("recovery-credential"),
	}));
	const audit = vi.spyOn(secrets, "auditDecryption");
	const configured = standardModelConfiguration({
		secrets: keyless ? secretConfiguration().secrets : [],
	});
	const keylessConfiguration = keyless
		? decodeAgentConfigurationRecordV3({
				...configured,
				schemaVersion: 3,
				source: { ...configured.source, allowedSecretKeys: ["BOT_TOKEN"] },
				modelConfiguration: {
					...configured.modelConfiguration,
					options: configured.modelConfiguration?.options.map(
						({ credential: _, ...option }) => option,
					),
				},
			})
		: undefined;
	const f = fixture(
		{
			...(model ? codexAgentReadinessBoundary : {}),
			decryptor: { decrypt },
			...(keyless ? { runtimeModelVersion: 4 as const } : {}),
			...(model
				? {
						modelCatalog: createFakeModelCatalogAdapterV1(catalogFixture()),
						modelAccess: createFakeModelAccessValidatorV1([
							{
								endpointId: "endpoint-a",
								modelId: "model-a",
								reasoningLevels: ["medium"],
								credential: "recovery-credential",
							},
						]),
					}
				: {}),
		},
		{
			configuration:
				keylessConfiguration ?? (model ? configured : secretConfiguration()),
			secrets,
		},
	);
	await f.tick(10);
	expect(f.state?.phase).toBe("ready");
	const original = structuredClone(storage.record);
	const workloadName = workloadResourceNameV1("agent-a");
	const originalSecret = [...f.resources.values()].find(
		(value) =>
			value.kind === "Secret" &&
			value.metadata?.name ===
				(original as ActiveSecretRecordV1).kubernetesSecretRef.name,
	);
	assert(originalSecret);
	const pvc = structuredClone(
		f.resources.get(`PersistentVolumeClaim/${workloadName}-data`),
	);
	const removeWorkload = () => {
		f.resources.delete(`StatefulSet/${workloadName}`);
		f.resources.delete(`Pod/${workloadName}-0`);
	};
	const input = (
		state: WorkloadReconciliationStateV1,
		overrides: Partial<WorkloadReconciliationInputV1> = {},
	): WorkloadReconciliationInputV1 => ({
		state,
		management: f.management,
		configuration: state.candidate.configuration,
		secrets,
		requestId: "recovery-request",
		traceId: "recovery-trace",
		...overrides,
	});
	return Object.assign(f, {
		storage,
		secrets,
		decrypt,
		audit,
		original,
		originalSecret: structuredClone(originalSecret),
		pvc,
		workloadName,
		removeWorkload,
		input,
	});
}

it("creates a healthy standard template Agent with no Agent data PVC", async () => {
	const f = await readySecretRecoveryFixture(true);
	const name = workloadResourceNameV1(f.management.agentId);
	expect(f.state?.verified?.deployment).toMatchObject({
		persistentVolume: null,
	});
	expect(
		await f.client.read("PersistentVolumeClaim", `${name}-data`),
	).toBeNull();
	const workload = await f.client.read<V1StatefulSet>("StatefulSet", name);
	expect(workload?.spec?.template.spec?.containers[0]?.env).toEqual(
		expect.arrayContaining([
			{
				name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE",
				value: f.management.agentId,
			},
			{
				name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION",
				value: containerBoundaryAttestationV1(
					sessionSandboxDeploymentTokenFixture,
					f.management.agentId,
				),
			},
		]),
	);
	expect(f.state?.phase).toBe("ready");
});

describe("assembled Workload Runtime contracts", () => {
	it("retains a verified recovery Secret UID repair across a management-fence interruption", async () => {
		const f = await readySecretRecoveryFixture();
		f.removeWorkload();
		await f.tick(10);
		expect(f.state?.phase).toBe("ready");
		const before = f.state;
		assert(
			before?.identity && before.candidate.secretRecoveries?.[0]?.secretUid,
		);
		const workloadUid = before.identity.uid;
		const old = before.candidate.secretRecoveries[0];
		const u1 = old.secretUid;
		f.resources.delete(`Secret/${old.reference.name}`);
		await f.tick(1); // Ready detects Secret drift.
		expect(f.state?.phase).toBe("applying");
		await f.tick(1); // Actual trusted fake-port repair commits a U2 candidate receipt.
		const repaired = f.state;
		assert(repaired?.candidate.secretRecoveries?.[0]?.secretUid);
		const u2 = repaired.candidate.secretRecoveries[0].secretUid;
		expect(u2).not.toBe(u1);
		expect(repaired.verified?.secretRecoveries?.[0]?.secretUid).toBe(u2);
		expect(repaired.identity?.uid).toBe(workloadUid);
		expect(repaired.phase).toBe("applying");
		const decryptions = f.decrypt.mock.calls.length;
		// The trusted UID receipt is committed with verified before the new intent.
		f.setManagement({
			...f.management,
			fence: f.management.fence + 1,
			workloadRevision: f.management.workloadRevision + 1,
		});
		for (let i = 0; i < 14; i++) {
			await f.tick(1);
			expect(f.state?.identity?.uid).toBe(workloadUid);
			expect(f.state?.verified?.secretRecoveries?.[0]?.secretUid).toBe(u2);
		}
		expect(f.decrypt).toHaveBeenCalledTimes(decryptions);
		const live = f.resources.get(`Secret/${old.reference.name}`);
		expect(f.storage.record).toEqual(f.original);
		expect(live?.metadata?.uid).toBe(u2);
		expect(f.state?.candidate.secretRecoveries?.[0]?.reference).toEqual(
			old.reference,
		);
		// Never weaken this comparison: U2 is a previously verified, persisted repair.
		expect(f.state?.candidate.secretRecoveries?.[0]?.secretUid).toBe(u2);
		expect(f.state?.verified?.secretRecoveries?.[0]?.secretUid).toBe(u2);
		expect(f.state?.identity?.uid).toBe(workloadUid);
		expect(f.state?.phase).toBe("ready");
	});

	it.each(["configuration", "health rollback"] as const)(
		"retains a repaired verified UID through %s without promoting an unhealthy candidate",
		async (change) => {
			const f = await readySecretRecoveryFixture();
			f.removeWorkload();
			await f.tick(10);
			const before = f.state;
			assert(
				before?.identity && before.candidate.secretRecoveries?.[0]?.secretUid,
			);
			const old = before.candidate.secretRecoveries[0];
			f.resources.delete(`Secret/${old.reference.name}`);
			await f.tick(2);
			const uid = f.state?.candidate.secretRecoveries?.[0]?.secretUid;
			expect(uid).not.toBe(old.secretUid);
			expect(f.state?.verified?.secretRecoveries?.[0]?.secretUid).toBe(uid);
			assert(before.candidate.configuration.schemaVersion === 2);
			f.setConfiguration({
				...before.candidate.configuration,
				revision: 2,
				environment: [{ name: "NEW", value: "unverified" }],
			});
			Object.defineProperty(f.secrets, "bindings", {
				get: () => [
					{
						materialization:
							(f.state?.candidate.configuration.revision ?? 1) > 1
								? "active-origin"
								: "current",
						record: f.storage.record,
					},
				],
			});
			const probe = f.options.probeRuntime;
			if (change === "health rollback") {
				Object.assign(f.options, {
					probeRuntime: async () => ({ core: "failed", capabilities: {} }),
				});
				for (let i = 0; i < 10 && f.state?.phase !== "cleaning"; i++)
					await f.tick(1);
				expect(f.state?.phase).toBe("cleaning");
				expect(f.state?.verified?.configuration.revision).toBe(1);
				Object.assign(f.options, { probeRuntime: probe });
			}
			await f.tick(14);
			expect(f.state?.phase).toBe("ready");
			expect(f.state?.identity?.uid).toBe(before.identity.uid);
			expect(f.state?.verified?.secretRecoveries?.[0]?.secretUid).toBe(uid);
			expect(f.state?.candidate.secretRecoveries?.[0]?.secretUid).toBe(uid);
			expect(f.state?.verified?.configuration.revision).toBe(
				change === "configuration" ? 2 : 1,
			);
			expect(f.storage.record).toEqual(f.original);
		},
	);
	it("revalidates trusted bytes when a repair CAS commits but its prepared receipt is lost", async () => {
		const f = await readySecretRecoveryFixture();
		f.removeWorkload();
		await f.tick(10);
		const before = f.state;
		assert(
			before?.identity && before.candidate.secretRecoveries?.[0]?.secretUid,
		);
		const old = before.candidate.secretRecoveries[0];
		f.resources.delete(`Secret/${old.reference.name}`);
		await f.tick(1);
		const state = f.state;
		assert(state);
		const lost = await createWorkloadRuntimeV1(f.options).apply(
			state,
			false,
			f.input(state),
		);
		assert(lost && typeof lost === "object" && "status" in lost);
		const uid = lost.candidate.secretRecoveries?.[0]?.secretUid;
		expect(uid).not.toBe(old.secretUid);
		expect(f.state?.verified?.secretRecoveries?.[0]?.secretUid).toBe(
			old.secretUid,
		);
		const decryptions = f.decrypt.mock.calls.length;
		const creates = vi.spyOn(f.client, "create");
		f.setManagement({
			...f.management,
			fence: f.management.fence + 1,
			workloadRevision: f.management.workloadRevision + 1,
		});
		await f.tick(14);
		expect(f.state?.phase).toBe("ready");
		expect(f.state?.identity?.uid).toBe(before.identity.uid);
		expect(f.state?.verified?.secretRecoveries?.[0]?.secretUid).toBe(uid);
		expect(f.state?.candidate.secretRecoveries?.[0]?.secretUid).toBe(uid);
		expect(f.decrypt).toHaveBeenCalledTimes(decryptions + 1);
		expect(
			creates.mock.calls.filter(([value]) => value.kind === "Secret"),
		).toHaveLength(0);
		expect(f.resources.get(`Secret/${old.reference.name}`)?.metadata?.uid).toBe(
			uid,
		);
		expect(f.storage.record).toEqual(f.original);
	});

	it("does not record a replacement UID from annotations when trusted byte verification fails", async () => {
		const f = await readySecretRecoveryFixture();
		f.removeWorkload();
		await f.tick(10);
		const before = f.state;
		assert(before?.candidate.secretRecoveries?.[0]?.secretUid);
		const old = before.candidate.secretRecoveries[0];
		f.resources.delete(`Secret/${old.reference.name}`);
		await f.tick(1);
		const state = f.state;
		assert(state);
		await createWorkloadRuntimeV1(f.options).apply(
			state,
			false,
			f.input(state),
		);
		const secret = f.resources.get(`Secret/${old.reference.name}`) as V1Secret;
		const workload = f.resources.get(
			`StatefulSet/${f.workloadName}`,
		) as V1StatefulSet;
		assert(secret.metadata && workload.metadata?.annotations);
		const replacement: V1Secret = {
			...secret,
			metadata: {
				...secret.metadata,
				uid: "untrusted-uid",
				resourceVersion: "untrusted-rv",
			},
			data: { BOT_TOKEN: Buffer.from("untrusted bytes").toString("base64") },
		};
		f.resources.set(`Secret/${old.reference.name}`, replacement);
		workload.metadata.annotations[secretUidAnnotation(old.reference.name)] =
			"untrusted-uid";
		const decryptions = f.decrypt.mock.calls.length;
		let previous = f.state;
		for (let i = 0; i < 8 && f.state?.phase !== "failed"; i++) {
			await f.tick(1);
			const current = f.state;
			assert(current);
			expect(["applying", "cleaning", "failed"]).toContain(current.phase);
			if (previous?.phase === "applying" && current.phase === "applying")
				expect(current.attempts).toBeGreaterThan(previous.attempts);
			expect(current.verified?.secretRecoveries?.[0]?.secretUid).toBe(
				old.secretUid,
			);
			expect(current.candidate.secretRecoveries?.[0]?.secretUid).toBe(
				old.secretUid,
			);
			previous = current;
		}
		expect(f.state?.phase).toBe("failed");
		expect(f.state?.lastFailure).toMatchObject({
			reason: "kubernetes_conflict",
			attempts: 2,
		});
		expect(f.decrypt.mock.calls.length - decryptions).toBeGreaterThanOrEqual(2);
		expect(f.decrypt.mock.calls.length - decryptions).toBeLessThanOrEqual(4);
		expect(f.resources.get(`Secret/${old.reference.name}`)).toEqual(
			replacement,
		);
		expect(f.storage.record).toEqual(f.original);
	});

	it.each(["observed", "absent"] as const)(
		"guards a same-name replacement after an initially %s recovery observation",
		async (initialObservation) => {
			const f = await readySecretRecoveryFixture();
			f.removeWorkload();
			await f.tick(3); // drift -> durable plan -> durable Secret UID receipt.
			const state = f.state;
			assert(state?.candidate.secretRecoveries?.[0]?.secretUid);
			expect(state.candidate.secretRecoveries[0].identity).toBeNull();
			// Actual create succeeds, but its prepared identity receipt does not commit.
			const lostReceipt = await createWorkloadRuntimeV1(f.options).apply(
				state,
				false,
				f.input(state),
			);
			expect(lostReceipt).toMatchObject({
				status: "prepared",
				identity: { uid: expect.any(String) },
			});
			const key = `StatefulSet/${f.workloadName}`;
			const original = structuredClone(f.resources.get(key)) as V1StatefulSet;
			assert(
				original.metadata?.uid && original.spec?.template.spec?.containers[0],
			);
			const originalUid = original.metadata.uid;
			if (initialObservation === "absent") {
				f.resources.delete(key);
				f.resources.delete(`Pod/${f.workloadName}-0`);
			}
			let stsReads = 0;
			let substituted = false;
			const read = f.client.read.bind(f.client);
			vi.spyOn(f.client, "read").mockImplementation(async (kind, name) => {
				if (
					kind === "StatefulSet" &&
					name === f.workloadName &&
					++stsReads === 2
				) {
					// The first exact adoption observation saw the real created object.
					// Replace it before ordinary reconcile rereads the canonical name.
					const other = structuredClone(original);
					assert(other.metadata && other.spec?.template.spec?.containers[0]);
					other.metadata.uid = "same-name-unverified-replacement";
					other.metadata.resourceVersion = "replacement-rv";
					other.spec.template.spec.containers[0].env = [
						{ name: "CHANGED", value: "unapproved" },
					];
					f.resources.set(key, other);
					f.resources.delete(`Pod/${f.workloadName}-0`);
					substituted = true;
				}
				return read(kind, name);
			});
			const replace = vi.spyOn(f.client, "replace");
			const adopted = await createWorkloadRuntimeV1(f.options).apply(
				state,
				false,
				f.input(state),
			);
			const returnedIdentity =
				adopted && typeof adopted === "object" && "identity" in adopted
					? adopted.identity
					: adopted;
			expect(returnedIdentity).not.toEqual(
				expect.objectContaining({ uid: "same-name-unverified-replacement" }),
			);
			const persisted =
				adopted && typeof adopted === "object" && "status" in adopted
					? {
							...state,
							candidate: adopted.candidate,
							identity: adopted.identity,
						}
					: state;
			expect(persisted.identity?.uid).not.toBe(
				"same-name-unverified-replacement",
			);
			expect(
				persisted.candidate.secretRecoveries?.some(
					(value) => value.identity?.uid === "same-name-unverified-replacement",
				),
			).toBe(false);
			if (initialObservation === "observed") {
				expect(adopted).toMatchObject({
					status: "prepared",
					identity: { uid: originalUid },
				});
				expect(substituted).toBe(false);
				await expect(
					createWorkloadRuntimeV1(f.options).apply(
						persisted,
						false,
						f.input(persisted),
					),
				).rejects.toMatchObject({ code: "conflict" });
				expect(persisted.identity?.uid).toBe(originalUid);
			} else expect(adopted).toBe("pending");
			expect(substituted).toBe(true);
			expect(
				replace.mock.calls
					.filter(([value]) => value.kind === "StatefulSet")
					.map(([value]) => value.metadata?.uid),
			).not.toContain("same-name-unverified-replacement");
			expect(
				(f.resources.get(key) as V1StatefulSet).spec?.template.spec
					?.containers[0]?.env,
			).toEqual([{ name: "CHANGED", value: "unapproved" }]);
		},
	);

	it.each([false, true])(
		"recovers the missing Workload through Runtime/core with the original Secret and PVC retained (model=%s)",
		async (model) => {
			const f = await readySecretRecoveryFixture(model);
			const originalUid = f.state?.identity?.uid;
			f.removeWorkload();
			await f.tick(1);
			expect(f.state?.phase).toBe("applying");
			const decryptions = f.decrypt.mock.calls.length;
			const audits = f.audit.mock.calls.length;
			const writes = f.writes.length;
			const creates = vi.spyOn(f.client, "create");
			await f.tick(1);
			expect(f.state).toMatchObject({ phase: "applying", identity: null });
			expect(f.decrypt).toHaveBeenCalledTimes(decryptions);
			expect(f.audit).toHaveBeenCalledTimes(audits);
			expect(creates).not.toHaveBeenCalled();
			expect(
				f.writes
					.slice(writes)
					.every(
						(value) =>
							value.kind === "Service" &&
							(value as V1Service).spec?.selector?.[
								"agent-infra.agora.io/revision"
							] === "closed",
					),
			).toBe(true);
			const recovery = f.state?.candidate.secretRecoveries?.[0];
			assert(recovery);
			expect(
				validateAgentWorkloadDesiredV1(f.state?.candidate.deployment)
					.secretRefs,
			).toEqual([recovery.reference]);
			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			expect(f.state?.identity?.uid).not.toBe(originalUid);
			expect(f.storage.record).toEqual(f.original);
			expect(
				f.resources.get(`Secret/${recovery.sourceReference.name}`),
			).toEqual(f.originalSecret);
			expect(
				f.resources.get(`PersistentVolumeClaim/${f.workloadName}-data`)
					?.metadata?.uid,
			).toBe(f.pvc?.metadata?.uid);
			const workload = f.resources.get(
				`StatefulSet/${f.workloadName}`,
			) as V1StatefulSet;
			expect(JSON.stringify(workload.spec)).toContain(recovery.reference.name);
			expect(JSON.stringify(workload.spec)).not.toContain(
				`"${recovery.sourceReference.name}"`,
			);
		},
	);
	it.each([
		"owner",
		"management fence",
		"source fence",
		"source record",
	] as const)(
		"rejects persisted recovery %s drift before decrypting or creating",
		async (change) => {
			const f = await readySecretRecoveryFixture();
			f.removeWorkload();
			await f.tick(2);
			const state = f.state;
			assert(state?.candidate.secretRecoveries?.length);
			const original = validateActiveSecretRecordV1(f.storage.record);
			const overrides: Partial<WorkloadReconciliationInputV1> =
				change === "owner"
					? { management: { ...f.management, ownerIds: ["other-owner"] } }
					: change === "management fence"
						? { management: { ...f.management, fence: state.fence + 1 } }
						: {
								secrets: {
									...f.secrets,
									bindings: [
										{
											materialization: "current",
											record:
												change === "source record"
													? pendingSecretRecord()
													: validateActiveSecretRecordV1({
															...original,
															activationFence: {
																...original.activationFence,
																fence: original.activationFence.fence + 1,
															},
														}),
										},
									],
								},
							};
			const decryptions = f.decrypt.mock.calls.length;
			const writes = f.writes.length;
			await expect(
				createWorkloadRuntimeV1(f.options).apply(
					state,
					false,
					f.input(state, overrides),
				),
			).rejects.toThrow();
			expect(f.decrypt).toHaveBeenCalledTimes(decryptions);
			expect(f.writes).toHaveLength(writes);
		},
	);
	it.each(["Secret", "StatefulSet"] as const)(
		"reuses the same recovery after a lost %s creation response",
		async (kind) => {
			const f = await readySecretRecoveryFixture();
			f.removeWorkload();
			await f.tick(2);
			const name = f.state?.candidate.secretRecoveries?.[0]?.reference.name;
			assert(name);
			if (kind === "StatefulSet") await f.tick(1);
			const create = f.client.create.bind(f.client);
			let lost = false;
			const creates = vi
				.spyOn(f.client, "create")
				.mockImplementation(async (object) => {
					const result = await create(object);
					if (!lost && object.kind === kind) {
						lost = true;
						throw new WorkloadKubernetesError("unavailable");
					}
					return result;
				});
			await f.tick(1);
			expect(lost).toBe(true);
			expect(f.state?.phase).toBe("applying");
			expect(f.state?.candidate.secretRecoveries?.[0]?.reference.name).toBe(
				name,
			);
			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			expect(
				creates.mock.calls.filter(([object]) => object.kind === kind),
			).toHaveLength(1);
			expect(f.storage.record).toEqual(f.original);
		},
	);
	it.each(["UID", "spec"] as const)(
		"rejects a recovery Workload with a changed %s",
		async (change) => {
			const f = await readySecretRecoveryFixture();
			f.removeWorkload();
			await f.tick(4);
			const state = f.state;
			assert(state?.identity);
			const workload = f.resources.get(
				`StatefulSet/${f.workloadName}`,
			) as V1StatefulSet;
			assert(workload.metadata && workload.spec?.template.spec?.containers[0]);
			if (change === "UID") workload.metadata.uid = "replacement-uid";
			else
				workload.spec.template.spec.containers[0].env = [
					{ name: "CHANGED", value: "unsafe" },
				];
			const decryptions = f.decrypt.mock.calls.length;
			const writes = f.writes.length;
			await expect(
				createWorkloadRuntimeV1(f.options).apply(state, false, f.input(state)),
			).rejects.toThrow();
			expect(f.decrypt).toHaveBeenCalledTimes(decryptions);
			expect(f.writes).toHaveLength(writes);
		},
	);
	it("inherits verified materializations through restart and creates a new intention after another loss", async () => {
		const f = await readySecretRecoveryFixture();
		f.removeWorkload();
		await f.tick(10);
		expect(f.state?.phase).toBe("ready");
		const recovered = f.state?.candidate.secretRecoveries?.[0];
		assert(recovered);
		f.setManagement({ ...f.management, fence: 2, workloadRevision: 2 });
		await f.tick(9);
		expect(f.state?.phase).toBe("ready");
		expect(f.state?.candidate.secretRecoveries?.[0]).toEqual(recovered);
		f.removeWorkload();
		await f.tick(2);
		const next = f.state?.candidate.secretRecoveries?.[0];
		expect(next?.reference.name).not.toBe(recovered.reference.name);
		expect(next?.sourceReference).toEqual(recovered.sourceReference);
		expect(next?.sourceActivationFence).toEqual(
			recovered.sourceActivationFence,
		);
		await f.tick(8);
		expect(f.state?.phase).toBe("ready");
		expect(f.storage.record).toEqual(f.original);
	});
	it.each(["planned", "secret", "workload"] as const)(
		"cleans only the unverified recovery at the %s boundary under a newer stop fence",
		async (boundary) => {
			const f = await readySecretRecoveryFixture();
			f.removeWorkload();
			await f.tick(
				2 + (boundary === "planned" ? 0 : boundary === "secret" ? 1 : 2),
			);
			const recovery = f.state?.candidate.secretRecoveries?.[0];
			assert(recovery);
			f.setManagement({
				...f.management,
				fence: 2,
				workloadRevision: 2,
				desiredState: "stopped",
				status: "stopped",
			});
			await f.tick(5);
			expect(f.state?.phase).toBe("stopped");
			expect(f.resources.has(`StatefulSet/${f.workloadName}`)).toBe(false);
			expect(f.resources.has(`Secret/${recovery.reference.name}`)).toBe(false);
			expect(
				f.resources.get(`Secret/${recovery.sourceReference.name}`),
			).toEqual(f.originalSecret);
			expect(
				f.resources.get(`PersistentVolumeClaim/${f.workloadName}-data`)
					?.metadata?.uid,
			).toBe(f.pvc?.metadata?.uid);
			expect(f.storage.record).toEqual(f.original);
		},
	);
	it("repairs a verified recovery Secret UID from trusted bytes after a later restart", async () => {
		const f = await readySecretRecoveryFixture();
		f.removeWorkload();
		await f.tick(10);
		f.setManagement({ ...f.management, fence: 2, workloadRevision: 2 });
		await f.tick(9);
		expect(f.state?.phase).toBe("ready");
		const old = f.state?.candidate.secretRecoveries?.[0];
		assert(old?.secretUid);
		f.resources.delete(`Secret/${old.reference.name}`);
		await f.tick(10);
		expect(f.state?.phase).toBe("ready");
		const repaired = f.state?.candidate.secretRecoveries?.[0];
		expect(repaired?.reference).toEqual(old.reference);
		expect(repaired?.identity?.uid).toBe(old.identity?.uid);
		expect(repaired?.secretUid).not.toBe(old.secretUid);
		expect(f.storage.record).toEqual(f.original);
	});
	it("cleans the failed recovery model projection while retaining the verified projection", async () => {
		const f = await readySecretRecoveryFixture(true);
		assert(f.state?.verified);
		const originalProjection = runtimeModelInjectionV1(
			validateRuntimeModelProjectionV1(f.state.verified.modelProjection),
		);
		f.removeWorkload();
		await f.tick(4);
		assert(f.state?.identity);
		const candidateProjection = runtimeModelInjectionV1(
			validateRuntimeModelProjectionV1(f.state.candidate.modelProjection),
		);
		expect(candidateProjection.secretName).not.toBe(
			originalProjection.secretName,
		);
		Object.assign(f.options, {
			probeRuntime: async () => ({ core: "failed", capabilities: {} }),
		});
		await f.tick(3);
		expect(f.state?.rollback).toBe(true);
		expect(f.resources.has(`Secret/${candidateProjection.secretName}`)).toBe(
			false,
		);
		expect(f.resources.has(`Secret/${originalProjection.secretName}`)).toBe(
			true,
		);
		expect(f.storage.record).toEqual(f.original);
	});
	it("retains the shared verified V4 model Secret while cleaning an env recovery", async () => {
		const f = await readySecretRecoveryFixture(true, true);
		assert(f.state?.verified);
		const original = runtimeModelInjectionV4(
			validateRuntimeModelProjectionV4(f.state.verified.modelProjection),
		);
		const before = structuredClone(
			f.resources.get(`Secret/${original.secretName}`),
		);
		f.removeWorkload();
		await f.tick(4);
		Object.assign(f.options, {
			probeRuntime: async () => ({ core: "failed", capabilities: {} }),
		});
		await f.tick(3);
		expect(f.state?.rollback).toBe(true);
		const retained = f.resources.get(
			`Secret/${original.secretName}`,
		) as V1Secret;
		expect(retained.metadata?.uid).toBe(before?.metadata?.uid);
		expect(retained.data).toEqual((before as V1Secret)?.data);
		expect(retained.immutable).toBe(true);
	});
	it.each([false, true])(
		"prepares missing-workload Secret recovery before decrypting, then reuses the persisted target (rollback=%s)",
		async (rollback) => {
			const decrypt = vi.fn(async () => ({
				outcome: "decrypted" as const,
				plaintext: new TextEncoder().encode("recovery-credential"),
			}));
			const originalRecord = activeSecretRecord();
			const materializedName = immutableSecretNameV1({
				schemaVersion: 1,
				agentId: originalRecord.agentId,
				secretId: originalRecord.secretId,
				secretVersion: originalRecord.secretVersion,
				configRevision: originalRecord.configRevision,
				ownerType: originalRecord.ownerType,
				ownerId: originalRecord.ownerId,
				name: originalRecord.name,
				wrappingKeyVersion: originalRecord.crypto.wrappingKeyVersion,
				lifecycleState: "active",
				encryptedRecord: originalRecord,
				failureRetryable: null,
			});
			const record = validateActiveSecretRecordV1({
				...originalRecord,
				kubernetesSecretRef: {
					...originalRecord.kubernetesSecretRef,
					name: materializedName,
				},
				activationFence: {
					...originalRecord.activationFence,
					kubernetesSecretName: materializedName,
				},
			});
			const secrets = cleanupSecrets(secretCleanupStore(record));
			const audit = vi.spyOn(secrets, "auditDecryption");
			const f = fixture(
				{ decryptor: { decrypt } },
				{ configuration: secretConfiguration(), secrets },
			);
			await f.tick(2);
			assert(f.state?.candidate.deployment);
			const base = f.state;
			assert(base);
			const state: WorkloadReconciliationStateV1 = {
				...base,
				phase: "applying",
				verified: base.candidate,
				verifiedRevision: base.revision,
				identity: null,
				rollback,
			};
			const runtime = createWorkloadRuntimeV1(f.options);
			const input = {
				configuration: state.candidate.configuration,
				management: f.management,
				state,
				secrets,
				requestId: "request-recovery",
				traceId: "trace-recovery",
			};
			const writesBefore = f.writes.length;
			const creates = vi.spyOn(f.client, "create");
			const prepared = await runtime.apply(state, false, input);
			expect(prepared).toMatchObject({ status: "prepared", identity: null });
			expect(decrypt).not.toHaveBeenCalled();
			expect(audit).not.toHaveBeenCalled();
			expect(creates).not.toHaveBeenCalled();
			expect(f.writes).toHaveLength(writesBefore);
			if (
				!prepared ||
				typeof prepared !== "object" ||
				!("status" in prepared) ||
				prepared.status !== "prepared"
			)
				throw new Error("Expected a persisted recovery candidate");
			const recovery = prepared.candidate.secretRecoveries?.[0];
			assert(recovery);
			expect(recovery.reference.name).toBe(
				`${recovery.sourceReference.name}-w${state.revision}-f${state.fence}`,
			);

			const persisted: WorkloadReconciliationStateV1 = {
				...state,
				candidate: prepared.candidate,
				identity: prepared.identity,
			};
			const storeModule = new URL(
				"../../../packages/platform-store/src/workload-reconciliation.ts",
				import.meta.url,
			).href;
			const { decodePersistedWorkloadStateV1 } = await import(storeModule);
			const persistedJson = JSON.parse(JSON.stringify(persisted));
			expect(
				decodePersistedWorkloadStateV1(persistedJson, state.agentId)?.state,
			).toEqual(persistedJson);
			const invalid = {
				...persistedJson,
				candidate: {
					...persistedJson.candidate,
					deployment: state.candidate.deployment,
				},
			};
			expect(() =>
				decodePersistedWorkloadStateV1(invalid, state.agentId),
			).toThrow("Invalid persisted Workload recovery binding");
			const applied = await runtime.apply(persisted, false, {
				...input,
				state: persisted,
			});
			expect(applied).toMatchObject({ status: "prepared", identity: null });
			expect(decrypt).toHaveBeenCalledTimes(1);
			expect(f.resources.has(`Secret/${recovery.reference.name}`)).toBe(true);
			expect(
				f.resources.has(`StatefulSet/${workloadResourceNameV1(state.agentId)}`),
			).toBe(false);
			if (!applied || typeof applied !== "object" || !("status" in applied))
				throw new Error();
			expect(applied.candidate.secretRecoveries?.[0]?.secretUid).toEqual(
				expect.any(String),
			);
			expect(
				validateAgentWorkloadDesiredV1(applied.candidate.deployment).secretRefs,
			).toEqual([recovery.reference]);
			const materialized = { ...persisted, candidate: applied.candidate };
			const created = await createWorkloadRuntimeV1(f.options).apply(
				materialized,
				false,
				{ ...input, state: materialized },
			);
			if (!created || typeof created !== "object" || !("status" in created))
				throw new Error();
			expect(created).toMatchObject({
				status: "prepared",
				identity: { uid: expect.any(String) },
			});
			expect(created.candidate.secretRecoveries?.[0]?.reference).toEqual(
				recovery.reference,
			);
			const withIdentity = {
				...materialized,
				candidate: created.candidate,
				identity: created.identity,
			};
			expect(
				await createWorkloadRuntimeV1(f.options).apply(withIdentity, false, {
					...input,
					state: withIdentity,
				}),
			).toEqual(created.identity);
		},
	);

	it.each(["allowedModels", "reasoningLevels"] as const)(
		"keeps the saved V4 candidate through activation after a compatible %s change",
		async (change) => {
			const original = standardModelConfiguration();
			assert(original.modelConfiguration);
			const configuration = decodeAgentConfigurationRecordV3({
				...original,
				schemaVersion: 3,
				modelConfiguration: {
					...original.modelConfiguration,
					options: original.modelConfiguration.options.map(
						({ credential: _credential, ...option }) => option,
					),
				},
			});
			const catalog = {
				...catalogFixture(),
				endpoints: catalogFixture().endpoints.map((endpoint) => ({
					...endpoint,
					allowedModels: ["model-a"],
				})),
			};
			const decrypt = vi.fn();
			const validate = vi.fn();
			const f = fixture(
				{
					...codexAgentReadinessBoundary,
					runtimeModelVersion: 4,
					modelCatalog: createDeploymentModelCatalogAdapterV1({
						load: async () => catalog,
					}),
					decryptor: { decrypt },
					modelAccess: { validate },
				},
				{ configuration },
			);
			await f.tick(4);
			const state = f.state;
			assert(state?.identity);
			const savedProjection = structuredClone(state.candidate.modelProjection);
			expect(savedProjection).toMatchObject({ schemaVersion: 4 });
			const endpoint = catalog.endpoints[0];
			assert(endpoint);
			if (change === "allowedModels") endpoint.allowedModels.push("model-b");
			else endpoint.capabilities.reasoningLevels = ["low", "max"];
			const runtime = createWorkloadRuntimeV1(f.options);
			const input = {
				configuration,
				management: f.management,
				state,
				requestId: "request-a",
				traceId: "trace-a",
			};
			await expect(runtime.apply(state, false, input)).resolves.toEqual(
				state.identity,
			);
			await expect(runtime.activateSecrets(state, input)).resolves.toBe(
				"active",
			);
			await expect(runtime.promote(state)).resolves.toBeUndefined();
			await f.tick(5);
			expect(f.state?.phase).toBe("ready");
			expect(f.state?.verified?.modelProjection).toEqual(savedProjection);
			expect(f.state?.candidate.configuration).toEqual(configuration);
			expect(decrypt).not.toHaveBeenCalled();
			expect(validate).not.toHaveBeenCalled();
		},
	);
	it.each(["fake", "unknown", "claude"])(
		"rejects an invalid direct Runtime Driver binding %s before resources",
		(driver) => {
			const f = fixture();
			Object.assign(f.options.templateModelBindings[0] ?? {}, { driver });
			expect(() => createWorkloadRuntimeV1(f.options)).toThrow(
				"MODEL_CONFIGURATION_UNAVAILABLE",
			);
			expect(f.writes).toHaveLength(0);
		},
	);
	it("rejects a Messages candidate bound to a Responses image before decrypting or probing", async () => {
		const catalog = catalogFixture();
		catalog.endpoints = catalog.endpoints.map((endpoint) => ({
			...endpoint,
			protocol: "anthropic-messages-v1",
			authentication: "bearer",
		}));
		const decrypt = vi.fn();
		const validate = vi.fn();
		const record = pendingSecretRecord({
			name: "model:primary",
			secretId: "model-secret-a",
		});
		const f = fixture(
			{
				modelCatalog: createFakeModelCatalogAdapterV1(catalog),
				modelAccess: { validate },
				decryptor: { decrypt },
			},
			{
				configuration: standardModelConfiguration(),
				secrets: cleanupSecrets(secretCleanupStore(record)),
			},
		);
		await f.tick(2);
		expect(f.state?.phase).toBe("cleaning");
		expect(f.resources.size).toBe(0);
		expect(validate).not.toHaveBeenCalled();
		expect(decrypt).not.toHaveBeenCalled();
	});
	it.each(["expired", "removed", "changed", "messages-changed"] as const)(
		"rejects a %s catalog after candidate preflight and before every activation boundary",
		async (change) => {
			const catalog = catalogFixture();
			const protocol =
				change === "messages-changed"
					? ("anthropic-messages-v1" as const)
					: ("openai-responses-v1" as const);
			catalog.endpoints = catalog.endpoints.map((endpoint) => ({
				...endpoint,
				protocol,
				...(change === "messages-changed" ? { authentication: "api-key" } : {}),
			}));
			const record = pendingSecretRecord({
				name: "model:primary",
				secretId: "model-secret-a",
			});
			const secrets = cleanupSecrets(secretCleanupStore(record));
			const f = fixture(
				{
					...(protocol === "openai-responses-v1"
						? codexAgentReadinessBoundary
						: {}),
					templateModelBindings: [
						{
							templateId: "template-a",
							imageDigest: `sha256:${"a".repeat(64)}`,
							driver: protocol === "openai-responses-v1" ? "codex" : "claude",
							protocol,
						},
					],
					modelCatalog: createDeploymentModelCatalogAdapterV1({
						load: async () => catalog,
					}),
					modelAccess: createFakeModelAccessValidatorV1([
						{
							endpointId: "endpoint-a",
							modelId: "model-a",
							reasoningLevels: ["medium"],
							credential: "synthetic-primary-credential",
						},
					]),
					decryptor: {
						async decrypt() {
							return {
								outcome: "decrypted",
								plaintext: new TextEncoder().encode(
									"synthetic-primary-credential",
								),
							};
						},
					},
				},
				{ configuration: standardModelConfiguration(), secrets },
			);
			await f.tick(4);
			const state = f.state;
			assert(state?.identity);
			const runtime = createWorkloadRuntimeV1(f.options);
			const input = {
				configuration: state.candidate.configuration,
				management: f.management,
				state,
				secrets,
				requestId: "request-a",
				traceId: "trace-a",
			};
			const binding = f.options.templateModelBindings[0];
			assert(binding);
			Object.assign(binding, { driver: "fake", protocol: "invalid" });
			Object.assign(f.options, { templateModelBindings: [] });
			await expect(runtime.apply(state, false, input)).resolves.toEqual(
				state.identity,
			);
			if (change === "expired") catalog.validUntil = Date.now() - 1;
			else if (change === "removed") catalog.endpoints = [];
			else {
				assert(catalog.endpoints[0]);
				catalog.endpoints[0].baseUrl = "https://models.example.test/changed/v1";
			}
			const writes = f.writes.length;
			await expect(runtime.apply(state, false, input)).rejects.toThrow(
				"MODEL_CONFIGURATION_UNAVAILABLE",
			);
			await expect(runtime.activateSecrets(state, input)).rejects.toThrow(
				"MODEL_CONFIGURATION_UNAVAILABLE",
			);
			await expect(runtime.promote(state)).rejects.toThrow(
				"MODEL_CONFIGURATION_UNAVAILABLE",
			);
			expect(f.writes.length).toBe(writes);
			const verified = {
				...state,
				verified: state.candidate,
				verifiedRevision: state.revision,
				rollback: true,
			};
			await expect(runtime.apply(verified, false, input)).resolves.toEqual(
				state.identity,
			);
		},
	);
	it.each([
		{ hasIdentity: false, legacy: false },
		{ hasIdentity: true, legacy: false },
		{ hasIdentity: false, legacy: true },
		{ hasIdentity: true, legacy: true },
	])(
		"cleans the exact model config with unavailable binding (%j)",
		async ({ hasIdentity, legacy }) => {
			const record = pendingSecretRecord({
				name: "model:primary",
				secretId: "model-secret-a",
			});
			const secrets = cleanupSecrets(secretCleanupStore(record));
			const f = fixture(
				{
					...codexAgentReadinessBoundary,
					modelCatalog: createFakeModelCatalogAdapterV1(catalogFixture()),
					modelAccess: createFakeModelAccessValidatorV1([
						{
							endpointId: "endpoint-a",
							modelId: "model-a",
							reasoningLevels: ["medium"],
							credential: "synthetic-primary-credential",
						},
					]),
					decryptor: {
						async decrypt() {
							return {
								outcome: "decrypted",
								plaintext: new TextEncoder().encode(
									"synthetic-primary-credential",
								),
							};
						},
					},
				},
				{ configuration: standardModelConfiguration(), secrets },
			);
			await f.tick(4);
			assert(f.state);
			let candidate = f.state.candidate;
			const identity = f.state.identity;
			if (legacy) {
				// Controlled historical bytes are cleanup input, never new apply authority.
				const {
					standardTemplateBinding: _,
					fingerprint: _fingerprint,
					...content
				} = validateRuntimeModelProjectionV1(candidate.modelProjection);
				const modelProjection = validateRuntimeModelProjectionV1({
					...content,
					fingerprint: createHash("sha256")
						.update(JSON.stringify(content))
						.digest("hex"),
				});
				candidate = { ...candidate, modelProjection };
				const original = runtimeModelInjectionV1(
					validateRuntimeModelProjectionV1(f.state.candidate.modelProjection),
				);
				const historical = runtimeModelInjectionV1(modelProjection);
				const secret = f.resources.get(
					`Secret/${original.secretName}`,
				) as V1Secret;
				assert(secret?.metadata);
				f.resources.delete(`Secret/${original.secretName}`);
				const historicalSecret: V1Secret = {
					...secret,
					metadata: { ...secret.metadata, name: historical.secretName },
					data: {
						configuration: Buffer.from(historical.configuration).toString(
							"base64",
						),
					},
				};
				f.resources.set(`Secret/${historical.secretName}`, historicalSecret);
				const workload = f.resources.get(
					`StatefulSet/${workloadResourceNameV1("agent-a")}`,
				) as V1StatefulSet;
				assert(workload.spec?.template.spec?.containers[0]);
				workload.spec.template.spec.containers[0].env = historical.env;
			}
			const state = {
				...f.state,
				candidate,
				phase: "cleaning" as const,
				identity: hasIdentity ? identity : null,
			};
			Object.assign(f.options, { templateModelBindings: [] });
			const configSecret = [...f.resources.values()].find(
				(value) =>
					value.kind === "Secret" &&
					value.metadata?.name?.startsWith("model-config-"),
			);
			assert(configSecret?.metadata?.name);
			const unrelated = {
				...structuredClone(configSecret),
				metadata: { ...configSecret.metadata, name: "model-config-unrelated" },
			};
			f.resources.set("Secret/model-config-unrelated", unrelated);
			const runtime = createWorkloadRuntimeV1(f.options);
			const input = {
				configuration: state.candidate.configuration,
				management: f.management,
				state,
				secrets,
				requestId: "request-a",
				traceId: "trace-a",
			};
			for (let attempt = 0; attempt < 5; attempt++) {
				if (await runtime.cleanup(state, true, input)) break;
			}
			expect(f.resources.has(`Secret/${configSecret.metadata.name}`)).toBe(
				false,
			);
			expect(f.resources.get("Secret/model-config-unrelated")).toEqual(
				unrelated,
			);
		},
	);
	it("retains one Runtime while rendering different Messages Drivers and rejects existing selector drift before Secret I/O", async () => {
		const catalog = catalogFixture();
		catalog.endpoints = catalog.endpoints.map((endpoint) => ({
			...endpoint,
			protocol: "anthropic-messages-v1",
			authentication: "bearer",
		}));
		const decrypt = vi.fn(async () => ({
			outcome: "decrypted" as const,
			plaintext: new TextEncoder().encode("synthetic-primary-credential"),
		}));
		const bindings = (["claude", "pi"] as const).map((driver, index) => ({
			templateId: `template-${index}`,
			imageDigest: `sha256:${String(index + 1).repeat(64)}`,
			...(index === 0
				? { imageRepository: "registry.example.test/agent-claude" }
				: {}),
			driver,
			protocol: "anthropic-messages-v1" as const,
		}));
		const f = fixture({
			templateModelBindings: bindings,
			modelCatalog: createFakeModelCatalogAdapterV1(catalog),
			modelAccess: createFakeModelAccessValidatorV1([
				{
					endpointId: "endpoint-a",
					modelId: "model-a",
					reasoningLevels: ["medium"],
					credential: "synthetic-primary-credential",
				},
			]),
			decryptor: { decrypt },
		});
		await f.tick(1);
		assert(f.state);
		const runtime = createWorkloadRuntimeV1(f.options);
		for (const binding of bindings) {
			const agentId = `agent-${binding.driver}`;
			const originalConfiguration = standardModelConfiguration({ agentId });
			assert(originalConfiguration.source.kind === "standard");
			const configuration = {
				...originalConfiguration,
				source: {
					...originalConfiguration.source,
					templateId: binding.templateId,
					imageDigest: binding.imageDigest,
				},
			};
			const original = pendingSecretRecord({
				name: "model:primary",
				secretId: "model-secret-a",
			});
			const record = validatePlatformSecretRecordV1({
				...original,
				agentId,
				crypto: {
					...original.crypto,
					aadBinding: { ...original.crypto.aadBinding, agentId },
				},
			});
			const candidate: WorkloadReconciliationStateV1["candidate"] = {
				...f.state.candidate,
				configuration,
			};
			const state = { ...f.state, agentId, candidate };
			const input = {
				configuration,
				state,
				management: { ...f.management, agentId },
				secrets: cleanupSecrets(secretCleanupStore(record)),
				requestId: "request-a",
				traceId: "trace-a",
			};
			state.candidate = await runtime.preflight(input, state);
			const identity = await runtime.apply(state, false, input);
			assert(identity !== "pending");
			assert(identity && "uid" in identity);
			const workload = await f.client.read<V1StatefulSet>(
				"StatefulSet",
				workloadResourceNameV1(agentId),
			);
			assert(workload?.spec?.template.spec?.containers[0]);
			const container = workload.spec.template.spec.containers[0];
			const environment = structuredClone(container.env ?? []);
			expect(container.image).toBe(
				`${binding.imageRepository ?? f.options.policy.imageRepository}@${binding.imageDigest}`,
			);
			expect(
				environment.filter(
					(entry) => entry.name === "AGENT_INFRA_RUNTIME_DRIVER",
				),
			).toEqual([
				{ name: "AGENT_INFRA_RUNTIME_DRIVER", value: binding.driver },
			]);
			const selector = environment.find(
				(entry) => entry.name === "AGENT_INFRA_RUNTIME_DRIVER",
			);
			assert(selector);
			const remainder = environment.filter((entry) => entry !== selector);
			const mutations = [
				remainder,
				[...environment, selector],
				[
					...remainder,
					{
						name: selector.name,
						valueFrom: { fieldRef: { fieldPath: "metadata.name" } },
					},
				],
				[
					...remainder,
					{
						name: selector.name,
						value: binding.driver === "pi" ? "claude" : "pi",
					},
				],
			];
			const originalImage = container.image;
			assert(originalImage);
			for (const image of [
				originalImage,
				`old-registry.example.test/agent@${binding.imageDigest}`,
			]) {
				container.image = image;
				for (const env of mutations) {
					container.env = env;
					f.resources.set(
						`StatefulSet/${workloadResourceNameV1(agentId)}`,
						workload,
					);
					decrypt.mockClear();
					const writes = f.writes.length;
					await expect(
						runtime.apply(state, false, input),
					).rejects.toBeInstanceOf(WorkloadKubernetesError);
					expect(decrypt).not.toHaveBeenCalled();
					expect(f.writes).toHaveLength(writes);
					expect(workload.metadata?.uid).toBe(identity.uid);
				}
			}
			container.image = originalImage;
			container.env = environment;
			f.resources.set(
				`StatefulSet/${workloadResourceNameV1(agentId)}`,
				workload,
			);
			await expect(runtime.apply(state, false, input)).resolves.toEqual(
				identity,
			);
		}
	});
	it.each(["codex", "claude", "acp", "pi"] as const)(
		"projects two options with the same model into isolated endpoint and credential bindings consumed by the %s configuration reader",
		async (driver) => {
			const configuration = standardModelConfiguration();
			const model = configuration.modelConfiguration;
			assert(model);
			const first = model.options[0];
			assert(first);
			const models = {
				...model,
				options: [
					first,
					{
						...first,
						optionId: "secondary",
						endpointId: "endpoint-b",
						credential: { ...first.credential, secretId: "model-secret-b" },
					},
				],
			};
			const records = models.options.map((option) =>
				pendingSecretRecord({
					name: `model:${option.optionId}`,
					secretId: option.credential.secretId,
				}),
			);
			const profile =
				driver !== "codex"
					? ("anthropic-messages-v1" as const)
					: ("openai-responses-v1" as const);
			const catalog = catalogFixture();
			catalog.endpoints = catalog.endpoints.map((endpoint) => ({
				...endpoint,
				protocol: profile,
				...(driver !== "codex" ? { authentication: "bearer" } : {}),
			}));
			const catalogEndpoint = catalog.endpoints[0];
			assert(catalogEndpoint);
			catalog.endpoints.push({
				...catalogEndpoint,
				endpointId: "endpoint-b",
				baseUrl: "https://alternate.example.test/private/v1",
				origin: "https://alternate.example.test",
			});
			assert(records[0]);
			const resolver = createFakeModelCatalogAdapterV1(catalog);
			let unavailableOnce = true;
			const f = fixture(
				{
					...(driver === "codex" ? codexAgentReadinessBoundary : {}),
					templateModelBindings: [
						{
							templateId: "template-a",
							imageDigest: `sha256:${"a".repeat(64)}`,
							driver,
							protocol: profile,
						},
					],
					modelCatalog: {
						async resolve(input, options) {
							if (unavailableOnce) {
								unavailableOnce = false;
								throw new ModelConfigurationErrorV1(true);
							}
							return resolver.resolve(input, options);
						},
					},
					modelAccess: createFakeModelAccessValidatorV1(
						models.options.map((option) => ({
							endpointId: option.endpointId,
							modelId: option.modelId,
							reasoningLevels: option.reasoningLevels,
							credential: `synthetic-${option.optionId}-credential`,
						})),
					),
					decryptor: {
						async decrypt({ encryptedRecord }) {
							const record = encryptedRecord as PlatformSecretRecordV1;
							return {
								outcome: "decrypted",
								plaintext: new TextEncoder().encode(
									`synthetic-${record.name.slice(6)}-credential`,
								),
							};
						},
					},
				},
				{
					configuration: {
						...configuration,
						modelConfiguration: models,
						environment: [
							{
								name: "OPENAI_BASE_URL",
								value: "https://owner.example.test/v1",
							},
						],
					},
					secrets: {
						bindings: records.map((record) => ({
							materialization: "current",
							record,
						})),
						store: secretCleanupStore(records[0]).store,
						async auditDecryption() {},
					},
				},
			);
			await f.tick(2);
			expect(f.state?.phase).toBe("preflight");
			expect(f.resources.size).toBe(0);
			await f.tick(3);
			expect(f.state?.phase).toBe("observing");
			const workload = await f.client.read<V1StatefulSet>(
				"StatefulSet",
				workloadResourceNameV1("agent-a"),
			);
			assert(workload?.spec?.template.spec?.containers[0]);
			if (driver === "codex") {
				const { name, key } =
					sessionSandboxRuntimeAuthFixture.serviceTokenSecret;
				const transportSecret: V1Secret = {
					apiVersion: "v1",
					kind: "Secret",
					metadata: { name, namespace: f.options.policy.namespace },
					data: {
						[key]: Buffer.from(sessionSandboxDeploymentTokenFixture).toString(
							"base64",
						),
					},
				};
				f.seed(transportSecret);
			}
			const environment: NodeJS.ProcessEnv = {};
			for (const entry of workload.spec.template.spec.containers[0].env ?? []) {
				const ref = entry.valueFrom?.secretKeyRef;
				if (ref) {
					assert(ref.name);
					const secret = await f.client.read<V1Secret>("Secret", ref.name);
					const data = secret?.data?.[ref.key];
					assert(data);
					environment[entry.name] = Buffer.from(data, "base64").toString();
				} else environment[entry.name] = entry.value;
			}
			const consumed =
				driver !== "codex"
					? readRuntimeModelConfigurationV3(environment, driver)
					: readCodexPilotConfiguration(environment);
			expect(environment.AGENT_INFRA_RUNTIME_DRIVER).toBe(driver);
			expect(
				workload.spec.template.spec.containers[0].env?.filter(
					(entry) => entry.name === "AGENT_INFRA_RUNTIME_DRIVER",
				),
			).toEqual([{ name: "AGENT_INFRA_RUNTIME_DRIVER", value: driver }]);
			expect(
				JSON.parse(environment.AGENT_INFRA_RUNTIME_MODEL_CONFIG ?? "")
					.schemaVersion,
			).toBe(driver !== "codex" ? 3 : 2);
			expect(consumed.modelOptions).toEqual([
				{
					modelOptionId: "primary",
					...(driver !== "codex"
						? { protocol: profile, authentication: "bearer" }
						: {}),
					endpoint: "https://models.example.test/team-a/v1",
					model: "model-a",
					reasoningLevels: ["medium"],
					credential: "synthetic-primary-credential",
				},
				{
					modelOptionId: "secondary",
					...(driver !== "codex"
						? { protocol: profile, authentication: "bearer" }
						: {}),
					endpoint: "https://alternate.example.test/private/v1",
					model: "model-a",
					reasoningLevels: ["medium"],
					credential: "synthetic-secondary-credential",
				},
			]);
			const annotations = JSON.stringify(workload.metadata?.annotations);
			for (const forbidden of [
				"models.example.test",
				"alternate.example.test",
				"synthetic-primary-credential",
				"synthetic-secondary-credential",
			])
				expect(annotations).not.toContain(forbidden);
			expect(JSON.stringify(f.state)).not.toContain(
				"synthetic-primary-credential",
			);
			const state = f.state;
			if (!state) throw new Error();
			const runtime = createWorkloadRuntimeV1(f.options);
			const reservedConfiguration = {
				...state.candidate.configuration,
				environment: [
					{ name: "AGENT_INFRA_RUNTIME_MODEL_CONFIG", value: "owner-override" },
				],
			};
			await expect(
				runtime.preflight(
					{
						configuration: reservedConfiguration,
						state: null,
						management: f.management,
						requestId: "request-a",
						traceId: "trace-a",
						secrets: {
							bindings: records.map((record) => ({
								materialization: "current",
								record,
							})),
							store: secretCleanupStore(records[0]).store,
							async auditDecryption() {},
						},
					},
					{
						...state,
						candidate: {
							...state.candidate,
							configuration: reservedConfiguration,
						},
					},
				),
			).rejects.toThrow(/^Workload preflight rejected$/);
			expect(await runtime.observe(JSON.parse(JSON.stringify(state)))).toBe(
				"healthy",
			);
			const projected = validateRuntimeModelProjectionV1(
				state.candidate.modelProjection,
			);
			const binding = f.options.templateModelBindings[0];
			assert(binding);
			expect(projected.standardTemplateBinding).toEqual(binding);
			const saved = JSON.parse(
				JSON.stringify(state),
			) as WorkloadReconciliationStateV1;
			const verified = {
				...saved,
				phase: "ready" as const,
				verified: saved.candidate,
				verifiedRevision: saved.revision,
				rollback: true,
			};
			const input = {
				configuration: saved.candidate.configuration,
				management: f.management,
				state: saved,
				secrets: {
					bindings: records.map((record) => ({
						materialization: "current" as const,
						record,
					})),
					store: secretCleanupStore(records[0]).store,
					async auditDecryption() {},
				},
				requestId: "request-a",
				traceId: "trace-a",
			};
			await expect(runtime.apply(saved, false, input)).resolves.toEqual(
				saved.identity,
			);
			const restored = createWorkloadRuntimeV1(f.options);
			await expect(restored.observe(saved)).resolves.toBe("healthy");
			const io = ["read", "list", "create", "replace", "delete"] as const;
			const calls = io.map((method) => vi.spyOn(f.client, method));
			const decrypt = vi.spyOn(f.options.decryptor, "decrypt");
			const otherBinding =
				driver === "codex"
					? {
							...binding,
							driver: "claude" as const,
							protocol: "anthropic-messages-v1" as const,
						}
					: {
							...binding,
							driver:
								driver === "claude" ? ("acp" as const) : ("claude" as const),
						};
			const {
				standardTemplateBinding: _legacyBinding,
				fingerprint: _fingerprint,
				...legacyContent
			} = projected;
			const legacyProjection = {
				...legacyContent,
				fingerprint: createHash("sha256")
					.update(JSON.stringify(legacyContent))
					.digest("hex"),
			};
			const { fingerprint: _originalFingerprint, ...content } = projected;
			const changedContent = {
				...content,
				standardTemplateBinding: otherBinding,
			};
			const changedProjection = {
				...changedContent,
				fingerprint: createHash("sha256")
					.update(JSON.stringify(changedContent))
					.digest("hex"),
			};
			const changedBindings = [
				[],
				[otherBinding],
				[{ ...binding, templateId: "changed-template" }],
				[{ ...binding, imageDigest: `sha256:${"b".repeat(64)}` }],
			];
			for (const scenario of [
				{ runtime, projection: changedProjection },
				{ runtime: restored, projection: legacyProjection },
				...changedBindings.map((templateModelBindings) => ({
					runtime: createWorkloadRuntimeV1({
						...f.options,
						templateModelBindings,
					}),
					projection: projected,
				})),
			]) {
				const observeVerifiedControl = scenario.runtime.observeVerifiedControl;
				assert(observeVerifiedControl);

				for (const original of [saved, verified]) {
					const version = {
						...original.candidate,
						modelProjection: scenario.projection,
					};
					const changed = {
						...original,
						candidate: version,
						...(original.verified ? { verified: version } : {}),
					};
					for (const operation of [
						() =>
							scenario.runtime.apply(changed, false, {
								...input,
								state: changed,
							}),
						() => scenario.runtime.observe(changed),
						...(changed.verified
							? [() => observeVerifiedControl(changed)]
							: []),
						() =>
							scenario.runtime.activateSecrets(changed, {
								...input,
								state: changed,
							}),
						() => scenario.runtime.promote(changed),
					])
						await expect(operation()).rejects.toThrow(
							/^MODEL_CONFIGURATION_UNAVAILABLE$/,
						);
				}
			}
			for (const call of calls) {
				expect(call).not.toHaveBeenCalled();
				call.mockRestore();
			}
			expect(decrypt).not.toHaveBeenCalled();
			decrypt.mockRestore();
			const unavailable = structuredClone(state.candidate.modelProjection) as {
				fingerprint: string;
				options: { endpoint: { available: boolean } }[];
			};
			assert(unavailable.options[0]);
			unavailable.options[0].endpoint.available = false;
			const { fingerprint: _, ...unavailableContent } = unavailable;
			unavailable.fingerprint = createHash("sha256")
				.update(JSON.stringify(unavailableContent))
				.digest("hex");
			await expect(
				runtime.observe({
					...state,
					candidate: { ...state.candidate, modelProjection: unavailable },
				}),
			).rejects.toThrow(/^MODEL_CONFIGURATION_UNAVAILABLE$/);
			for (const override of [
				{ agentId: "agent-b" },
				{ configurationRevision: 2 },
			]) {
				await expect(
					runtime.observe({
						...state,
						candidate: {
							...state.candidate,
							modelProjection: {
								...(state.candidate.modelProjection as Record<string, unknown>),
								...override,
							},
						},
					}),
				).rejects.toThrow(/^MODEL_CONFIGURATION_UNAVAILABLE$/);
			}
			const pod = [...f.resources.values()].find(
				(value) => value.kind === "Pod",
			) as V1Pod;
			const credentialEntries = pod.spec?.containers[0]?.env?.filter((entry) =>
				entry.name.startsWith("AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_"),
			);
			if (
				!credentialEntries?.[0]?.valueFrom ||
				!credentialEntries[1]?.valueFrom
			)
				throw new Error();
			credentialEntries[0].valueFrom = structuredClone(
				credentialEntries[1].valueFrom,
			);
			expect(await runtime.observe(state)).toBe("drifted");
			// Withdrawal cannot prevent the existing workload's stop operation.
			const withdrawn = createWorkloadRuntimeV1({
				...f.options,
				templateModelBindings: [],
			});
			await expect(withdrawn.apply(saved, true, input)).resolves.toBe(
				"pending",
			);
		},
	);
	it.each(["current", "active-origin"] as const)(
		"rejects mismatched persisted active Secret names for %s bindings",
		async (materialization) => {
			const record = activeSecretRecord();
			const cleanup = secretCleanupStore(record);
			const decrypt = vi.fn(async () => ({
				outcome: "decrypted" as const,
				plaintext: new Uint8Array([1, 2, 3]),
			}));
			const f = fixture(
				{ decryptor: { decrypt } },
				{
					configuration: secretConfiguration({
						revision: materialization === "current" ? 1 : 2,
					}),
					secrets: {
						bindings: [{ materialization, record }],
						store: cleanup.store,
						auditDecryption: vi.fn(async () => undefined),
					},
				},
			);
			await f.tick(2);
			const deployment = validateAgentWorkloadDesiredV1(
				f.state?.candidate.deployment,
			);
			const ref = deployment.secretRefs[0];
			if (!ref) throw new Error();
			expect(record.kubernetesSecretRef.name).not.toBe(ref.name);
			expect(record.activationFence.kubernetesSecretName).toBe(
				record.kubernetesSecretRef.name,
			);
			await f.tick(3);
			expect(decrypt).not.toHaveBeenCalled();
			expect(await f.client.read("Secret", ref.name)).toBeNull();
			expect(
				await f.client.read("StatefulSet", deployment.service.name),
			).toBeNull();
			expect(await f.client.read("Ingress", deployment.route.name)).toBeNull();
			expect(f.state?.phase).not.toBe("ready");
		},
	);

	it.each([
		"current",
		"retained",
		"scoped",
		"other-agent",
		"other-installation",
		"other-cluster",
		"other-namespace-uid",
		"missing-installed-record",
		"candidate-only",
		"worker-denied",
	])(
		"preflights a %s template using the real private Registry adapter",
		async (version) => {
			const digest = (body: string) =>
				`sha256:${createHash("sha256").update(body).digest("hex")}`;
			const images = ["current", "retained"].map((label) => {
				const config = JSON.stringify({
					os: "linux",
					architecture: "amd64",
					config: {
						Labels: {
							"io.agora.agent.runtime.manifest": JSON.stringify({
								schemaVersion: 1,
								interactionMode: "platform-adapter",
								protocol: "acp",
								service: { port: 8080 },
								health: { path: "/healthz" },
							}),
						},
						User: "10001",
						WorkingDir: "/workspace",
						Env: [],
						version: label,
					},
				});
				const configDigest = digest(config);
				const manifest = JSON.stringify({
					schemaVersion: 2,
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					config: {
						mediaType: "application/vnd.oci.image.config.v1+json",
						digest: configDigest,
						size: Buffer.byteLength(config),
					},
					layers: [],
				});
				const imageDigest = digest(manifest);
				return { version: label, config, configDigest, manifest, imageDigest };
			});
			const scoped = !["current", "retained"].includes(version);
			const selected = images.find(
				(image) => image.version === (scoped ? "retained" : version),
			);
			assert(selected);
			const { config, manifest, imageDigest } = selected;
			const registry = createOciImageRegistryAdapterV1({
				endpoint: "https://ghcr.io",
				imageReferencePrefix: "ghcr.io",
				standardTemplates: {
					endpoint: "https://harbor.example",
					imageReferencePrefix: "harbor.example",
					repositories: ["agents/codex"],
					authentication: {
						realm: "https://auth.example/token",
						service: "harbor",
						loadCredentials: async () => ({
							username: "reader",
							password: "synthetic-private-password",
						}),
					},
				},
				policy: {
					authorize: async (input) => {
						expect(input).toMatchObject({
							agentId: "agent-a",
							subjectRef: "subject-a",
							usage: "standard-template",
							immutableDigest: imageDigest,
						});
						if (version === "worker-denied") return { status: "rejected" };
						return {
							status: "admitted",
							decisionRef: "private-template",
							evaluatedAt: "2026-11-26T00:00:00Z",
						};
					},
				},
				async fetch(input, init) {
					const url = new URL(
						input instanceof Request ? input.url : input.toString(),
					);
					const auth = new Headers(init?.headers).get("authorization");
					if (url.origin === "https://auth.example") {
						expect(auth).toBe(
							`Basic ${Buffer.from("reader:synthetic-private-password").toString("base64")}`,
						);
						return Response.json({ token: "synthetic-private-token" });
					}
					expect(url.origin).toBe("https://harbor.example");
					if (auth !== "Bearer synthetic-private-token")
						return new Response(null, {
							status: 401,
							headers: {
								"www-authenticate":
									'Bearer realm="https://auth.example/token",service="harbor",scope="repository:agents/codex:pull"',
							},
						});
					return url.pathname.includes("/manifests/")
						? new Response(manifest, {
								headers: {
									"content-type": "application/vnd.oci.image.manifest.v1+json",
									"docker-content-digest": imageDigest,
								},
							})
						: new Response(config, {
								headers: {
									"content-type": "application/vnd.oci.image.config.v1+json",
								},
							});
				},
			});
			const configuration = standardModelConfiguration();
			assert(configuration.source.kind === "standard");
			const record = pendingSecretRecord({
				name: "model:primary",
				secretId: "model-secret-a",
			});
			const models = images.map((image) => ({
				templateId: "codex",
				imageDigest: image.imageDigest,
				imageRepository: "harbor.example/agents/codex",
				driver: "codex" as const,
				protocol: "openai-responses-v1" as const,
			}));
			const [base, candidate] = models;
			assert(base && candidate);
			const now = Date.now();
			const installedContext = {
				sourceCommit: "a".repeat(40),
				clusterUid: "test-cluster",
				namespace: workloadTestPolicy.namespace,
				namespaceUid: "test-namespace",
				installationId: "test-installation",
			};
			const context = {
				...installedContext,
				sourceCommit: "b".repeat(40),
				...(version === "other-installation" && {
					installationId: "different-install",
				}),
				...(version === "other-cluster" && { clusterUid: "different-cluster" }),
				...(version === "other-namespace-uid" && {
					namespaceUid: "recreated-namespace",
				}),
			};
			const recordV2 = adoptTemplateValidationV2({
				context,
				adoptedAt: now,
				candidateFileSha256: "a".repeat(64),
				preflightFileSha256: "b".repeat(64),
				candidate: {
					schemaVersion: 1,
					templateId: candidate.templateId,
					imageDigest: candidate.imageDigest,
					sourceCommit: context.sourceCommit,
					driver: candidate.driver,
					configurationRevision: "profile-2",
					modelId: "model-a",
					status: "passed",
					evidenceKind: "real-runtime-model",
					executionId: "fixture-execution",
					validatedAt: now - 1000,
					validUntil: now + 3000,
				},
			});
			const catalog = scoped ? [base] : models;
			const catalogReceipt = adoptTemplateValidationV2({
				context: installedContext,
				adoptedAt: now,
				candidateFileSha256: "c".repeat(64),
				preflightFileSha256: "d".repeat(64),
				candidate: {
					...recordV2.candidate,
					imageDigest: base.imageDigest,
					sourceCommit: installedContext.sourceCommit,
					configurationRevision: "profile-1",
				},
			});
			const readRecord = vi.fn(async () =>
				JSON.stringify(
					version === "missing-installed-record" ? null : catalogReceipt,
				),
			);
			const release = await readInstalledWorkerTemplateReleaseV1(
				scoped
					? {
							target: {
								schemaVersion: 1,
								releaseId: "release-a",
								agentId:
									version === "other-agent"
										? "different-agent"
										: configuration.agentId,
								templateId: base.templateId,
								expectedImageDigest: base.imageDigest,
								targetImageDigest: candidate.imageDigest,
								expectedConfigurationRevision: configuration.revision,
							},
							catalogBinding: base,
							validationContext: context,
							configurationRevision: "profile-2",
							modelId: "model-a",
							validation:
								version === "candidate-only" ? recordV2.candidate : recordV2,
						}
					: undefined,
				catalog,
				workloadTestPolicy.namespace,
				readRecord,
			);
			if (scoped)
				expect(readRecord).toHaveBeenCalledWith(
					"/app/deployment/template-validation-codex.json",
				);
			else expect(readRecord).not.toHaveBeenCalled();
			const f = fixture(
				{
					registry,
					templateModelBindings: catalog,
					singleAgentTemplateRelease: release,
					modelCatalog: createFakeModelCatalogAdapterV1(catalogFixture()),
					modelAccess: { validate: async () => undefined },
					decryptor: {
						decrypt: async () => ({
							outcome: "decrypted",
							plaintext: new TextEncoder().encode(
								"synthetic-primary-credential",
							),
						}),
					},
				},
				{
					configuration: {
						...configuration,
						source: {
							...configuration.source,
							templateId: base.templateId,
							imageDigest,
						},
					},
					secrets: cleanupSecrets(secretCleanupStore(record)),
				},
			);
			await f.tick(2);
			if (!["current", "retained", "scoped"].includes(version)) {
				expect(f.state?.candidate.deployment).toBeNull();
				expect(f.resources.size).toBe(0);
				return;
			}
			expect(f.state?.candidate.deployment).toMatchObject({
				imageDigest,
				registryAdmission: { immutableDigest: imageDigest },
			});
			expect(f.resources.size).toBe(0);
			expect(JSON.stringify(f.state)).not.toContain("synthetic-private");
		},
	);

	it("keeps retryable registry admission failures in preflight without Kubernetes mutations", async () => {
		const f = fixture({
			registry: {
				async admit(request) {
					return {
						schemaVersion: 1,
						status: "rejected",
						requestId: request.requestId,
						traceId: request.traceId,
						error: {
							schemaVersion: 1,
							code: "IMAGE_REGISTRY_UNAVAILABLE",
							message: "Image registry is unavailable",
							retryable: true,
							traceId: request.traceId,
						},
					};
				},
			},
		});
		await f.tick(2);
		expect(f.state).toMatchObject({ phase: "preflight", attempts: 1 });
		expect(f.state?.candidate.deployment).toBeNull();
		expect(f.resources.size).toBe(0);
	});
	describe("platform identity entry deployment capability (#3034)", () => {
		function platformManagedConfiguration() {
			const configuration = configurationFixture();
			if (configuration.source.kind !== "custom") throw new Error();
			return {
				...configuration,
				source: {
					...configuration.source,
					interactionMode: "self-managed" as const,
					identityResponsibility: "platform-managed" as const,
				},
			};
		}

		it("fails a platform-managed entry at once when the deployment has no platform-auth integration", async () => {
			const registry = workloadRegistryFixture();
			const admit = vi.fn(registry.admit);
			const f = fixture(
				{
					registry: { admit },
					policy: { ...workloadTestPolicy, platformAuthAnnotations: {} },
				},
				{ configuration: platformManagedConfiguration() },
			);
			await f.tick(2);
			// 第一次 preflight 就进入失败处理：不消耗重试预算，也不访问 Registry 或 Kubernetes。
			expect(f.state).toMatchObject({
				phase: "cleaning",
				failureCode: "reconciliation_failed",
				lastFailure: {
					schemaVersion: 1,
					reason: "kubernetes_policy",
					attempts: 1,
				},
			});
			expect(admit).not.toHaveBeenCalled();
			expect(f.writes).toHaveLength(0);
			expect(f.resources.size).toBe(0);
			await f.tick(1);
			expect(f.state).toMatchObject({
				phase: "failed",
				lastFailure: { reason: "kubernetes_policy" },
			});
			expect(f.resources.size).toBe(0);
		});

		it("keeps publishing the platform-auth route when the deployment provides the integration", async () => {
			const f = fixture(
				{ registry: workloadRegistryFixture() },
				{ configuration: platformManagedConfiguration() },
			);
			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			expect(f.state?.lastFailure).toBeUndefined();
			const deployment = validateAgentWorkloadDesiredV1(
				f.state?.candidate.deployment,
			);
			expect(deployment.route.exposure).toBe("platform-auth");
			const route = await f.client.read<V1Ingress>(
				"Ingress",
				deployment.route.name,
			);
			expect(route?.metadata?.annotations).toMatchObject(
				workloadTestPolicy.platformAuthAnnotations,
			);
		});
	});
	it("bounds registry admission and ignores a successful result after the deadline", async () => {
		vi.useFakeTimers();
		const gate = Promise.withResolvers<void>();
		let admissionSignal: AbortSignal | undefined;
		const admitted = workloadRegistryFixture({
			schemaVersion: 1,
			interactionMode: "platform-adapter",
			protocol: "acp",
			service: { port: 8080 },
			health: { path: "/healthz" },
		});
		const admit = vi.fn(
			async (
				request: Parameters<typeof admitted.admit>[0],
				options?: { readonly signal?: AbortSignal },
			) => {
				admissionSignal = options?.signal;
				await gate.promise;
				return admitted.admit(request);
			},
		);
		const f = fixture({ registry: { admit } });
		try {
			await f.tick(1);
			const preflight = f.tick(1);
			await Promise.resolve();
			expect(admit).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(59_999);
			expect(f.state).toMatchObject({ phase: "preflight", attempts: 0 });
			expect(f.resources.size).toBe(0);
			expect(admissionSignal?.aborted).toBe(false);

			await vi.advanceTimersByTimeAsync(1);
			await preflight;
			expect(admissionSignal?.aborted).toBe(true);
			expect(f.state).toMatchObject({ phase: "preflight", attempts: 1 });
			expect(f.state?.candidate.deployment).toBeNull();
			expect(f.resources.size).toBe(0);
			expect(vi.getTimerCount()).toBe(0);

			gate.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(f.state).toMatchObject({ phase: "preflight", attempts: 1 });
			expect(f.state?.candidate.deployment).toBeNull();
			expect(f.resources.size).toBe(0);
		} finally {
			gate.resolve();
			vi.useRealTimers();
		}
	});
	it.each(["resolves", "rejects"] as const)(
		"clears the admission deadline when the registry %s first",
		async (outcome) => {
			vi.useFakeTimers();
			const admitted = workloadRegistryFixture({
				schemaVersion: 1,
				interactionMode: "platform-adapter",
				protocol: "acp",
				service: { port: 8080 },
				health: { path: "/healthz" },
			});
			const f = fixture({
				registry: {
					async admit(request) {
						if (outcome === "rejects")
							throw new Error("Registry request failed");
						return admitted.admit(request);
					},
				},
			});
			try {
				await f.tick(2);
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it("rejects preflight when an explicit environment key shadows a Secret", async () => {
		const record = pendingSecretRecord();
		const cleanup = secretCleanupStore(record);
		const f = fixture(
			{},
			{
				configuration: secretConfiguration({
					environment: [{ name: "BOT_TOKEN", value: "shadowed" }],
				}),
				secrets: cleanupSecrets(cleanup),
			},
		);

		await f.tick(2);

		expect(f.state?.phase).toBe("cleaning");
		expect(f.state?.candidate.deployment).toBeNull();
		expect(f.resources.size).toBe(0);
	});

	it.each([
		"LD_PRELOAD",
		"LD_AUDIT",
		"DYLD_INSERT_LIBRARIES",
		"DYLD_FRAMEWORK_PATH",
		"NODE_OPTIONS",
		"NODE_DEBUG",
		"NODE_DEBUG_NATIVE",
		"NODE_V8_COVERAGE",
		"NODE_PATH",
		"PATH",
	])(
		"rejects loader key %s in environment or a Secret before registry admission",
		async (name) => {
			for (const secret of [false, true]) {
				const record = pendingSecretRecord({ name });
				const cleanup = secretCleanupStore(record);
				const admit = vi.fn();
				const f = fixture(
					{ registry: { admit } },
					{
						configuration: configurationFixture({
							environment: secret ? [] : [{ name, value: "synthetic-loader" }],
							secrets: secret
								? [
										{
											name,
											secretId: record.secretId,
											version: record.secretVersion,
											isSet: true,
										},
									]
								: [],
						}),
						...(secret ? { secrets: cleanupSecrets(cleanup) } : {}),
					},
				);
				await f.tick(2);
				expect(f.state?.phase).toBe("cleaning");
				expect(f.state?.candidate.deployment).toBeNull();
				expect(admit).not.toHaveBeenCalled();
				expect(f.resources.size).toBe(0);
			}
		},
	);

	it("allows ordinary NODE_ENV configuration", async () => {
		const f = fixture(
			{},
			{
				configuration: configurationFixture({
					environment: [{ name: "NODE_ENV", value: "production" }],
				}),
			},
		);
		await f.tick(8);
		expect(f.state?.phase).toBe("ready");
		expect(f.resources.size).toBeGreaterThan(0);
	});

	it("rejects preflight when environment shadows a generated model credential key", async () => {
		const record = pendingSecretRecord({
			name: "model:primary",
			secretId: "model-secret-a",
		});
		const cleanup = secretCleanupStore(record);
		const f = fixture(
			{},
			{
				configuration: standardModelConfiguration({
					environment: [
						{ name: modelCredentialEnvironmentKey, value: "shadowed" },
					],
				}),
				secrets: cleanupSecrets(cleanup),
			},
		);

		await f.tick(2);

		expect(f.state?.phase).toBe("cleaning");
		expect(f.state?.candidate.deployment).toBeNull();
		expect(f.resources.size).toBe(0);
	});

	it("rejects preflight when Secret bindings produce the same data key", async () => {
		const ordinaryRecord = pendingSecretRecord({
			name: modelCredentialEnvironmentKey,
			secretId: "owner-secret-a",
		});
		const modelRecord = pendingSecretRecord({
			name: "model:primary",
			secretId: "model-secret-a",
		});
		const cleanup = secretCleanupStore(ordinaryRecord);
		const f = fixture(
			{},
			{
				configuration: standardModelConfiguration({
					secrets: [
						{
							name: modelCredentialEnvironmentKey,
							secretId: "owner-secret-a",
							version: 1,
							isSet: true,
						},
					],
				}),
				secrets: {
					bindings: [
						{ materialization: "current", record: ordinaryRecord },
						{ materialization: "current", record: modelRecord },
					],
					store: cleanup.store,
					async auditDecryption() {},
				},
			},
		);

		await f.tick(2);

		expect(f.state?.phase).toBe("cleaning");
		expect(f.state?.candidate.deployment).toBeNull();
		expect(f.resources.size).toBe(0);
	});

	it("materializes model credentials under stable environment keys", async () => {
		const optionId = "model:primary/with punctuation";
		const name = `model:${optionId}`;
		const record = pendingSecretRecord({ name, secretId: "model-secret-a" });
		const configuration = configurationFixture({
			modelConfiguration: {
				catalogRevision: "catalog-a",
				options: [
					{
						optionId,
						endpointId: "endpoint-a",
						modelId: "model-a",
						reasoningLevels: ["medium"],
						credential: {
							secretId: record.secretId,
							version: record.secretVersion,
							isSet: true,
						},
					},
				],
				defaultOptionId: optionId,
				defaultReasoningLevel: "medium",
			},
		});
		const cleanup = secretCleanupStore(record);
		const f = fixture(
			{
				decryptor: {
					decrypt: async () => ({
						outcome: "decrypted" as const,
						plaintext: new Uint8Array([1, 2, 3]),
					}),
				},
			},
			{
				configuration,
				secrets: {
					bindings: [{ materialization: "current", record }],
					store: cleanup.store,
					async auditDecryption() {},
				},
			},
		);

		await f.tick(4);
		const secret = [...f.resources.values()].find(
			(object): object is V1Secret => object.kind === "Secret",
		);
		const keys = Object.keys(secret?.data ?? {});
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatch(/^MODEL_CREDENTIAL_[A-F0-9]{64}$/);
	});

	it("retains the exact pending Secret when rejected preflight has no Kubernetes material", async () => {
		const record = pendingSecretRecord();
		const cleanup = secretCleanupStore(record);
		const configuration = secretConfiguration();
		const f = fixture(
			{ registry: rejectedRegistry() },
			{
				configuration,
				secrets: cleanupSecrets(cleanup),
			},
		);
		await f.tick(2);
		expect(f.state?.phase).toBe("cleaning");
		expect(f.state?.candidate.deployment).toBeNull();
		await f.tick(2);
		expect(f.state?.phase).toBe("failed");
		expect(cleanup.record.lifecycleState).toBe("pending");
		expect(cleanup.claims).toBe(0);
		expect(cleanup.commits).toBe(0);
		expect(f.resources.size).toBe(0);
		expect(f.writes).toHaveLength(0);

		const retryManagement = new FakeAgentManagementV1({
			states: [
				{
					...f.management,
					status: "creation_failed",
					revision: 2,
					serviceAvailability: null,
					failureCode: "reconciliation_failed",
				},
			],
		});
		const retry = await retryManagement.executeManagementCommand(
			{
				schemaVersion: 1,
				command: "retry_agent_creation",
				agentId: f.management.agentId,
				expectedRevision: 2,
				idempotencyKey: "retry-pending-secret",
				requestId: "request-retry-pending-secret",
				traceId: "trace-retry-pending-secret",
			},
			{
				schemaVersion: 1,
				userId: "owner-a",
				accountStatus: "active",
				organizationIds: [],
				isAdministrator: false,
			},
		);
		if (retry.outcome !== "accepted") throw new Error();
		expect(retry.writePlan.state).toMatchObject({
			status: "creating",
			revision: 3,
			workloadRevision: 2,
			fence: 2,
			desiredState: "running",
		});
		f.setManagement(retry.writePlan.state);
		await f.tick(1);
		expect(f.state).toMatchObject({
			phase: "preflight",
			sourceConfigurationRevision: configuration.revision,
			sourceLifecycleRevision: retry.writePlan.state.workloadRevision,
			candidate: { configuration, deployment: null },
		});
		await f.tick(1);
		expect(f.state?.phase).toBe("cleaning");
		expect(cleanup.record.lifecycleState).toBe("pending");
		expect(cleanup.claims).toBe(0);
		expect(cleanup.commits).toBe(0);
		expect(f.resources.size).toBe(0);
		expect(f.writes).toHaveLength(0);
	});

	it.each(["applying", "observed"] as const)(
		"keeps a preflight-rejected %s Secret fenced until a deployment exists",
		async (lifecycleState) => {
			const record = materializedSecretRecord(lifecycleState);
			const cleanup = secretCleanupStore(record);
			const f = fixture(
				{ registry: rejectedRegistry() },
				{
					configuration: secretConfiguration(),
					secrets: cleanupSecrets(cleanup),
				},
			);
			await f.tick(3);
			expect(f.state?.phase).toBe("cleaning");
			expect(cleanup.record.lifecycleState).toBe(lifecycleState);
			expect(f.resources.size).toBe(0);
		},
	);

	it.each([
		[
			"foreign",
			pendingSecretRecord({ ownerId: "owner-b" }),
			secretConfiguration(),
		],
		[
			"newer",
			pendingSecretRecord({ configRevision: 2 }),
			secretConfiguration(),
		],
		["stale", pendingSecretRecord(), secretConfiguration({ revision: 2 })],
	] as const)(
		"keeps a %s pending Secret fenced during rejected preflight",
		async (_condition, record, configuration) => {
			const cleanup = secretCleanupStore(record);
			const f = fixture(
				{ registry: rejectedRegistry() },
				{
					configuration,
					secrets: cleanupSecrets(cleanup),
				},
			);
			await f.tick(3);
			expect(f.state?.phase).toBe("cleaning");
			expect(cleanup.record.lifecycleState).toBe("pending");
			expect(f.resources.size).toBe(0);
		},
	);

	it("keeps an active-origin Secret fenced during rejected preflight", async () => {
		const record = activeSecretRecord();
		const cleanup = secretCleanupStore(record);
		const f = fixture(
			{ registry: rejectedRegistry() },
			{
				configuration: secretConfiguration({ revision: 2 }),
				secrets: cleanupSecrets(cleanup, "active-origin"),
			},
		);
		await f.tick(3);
		expect(f.state?.phase).toBe("cleaning");
		expect(cleanup.record.lifecycleState).toBe("active");
		expect(cleanup.claims).toBe(0);
		expect(cleanup.commits).toBe(0);
		expect(f.resources.size).toBe(0);
	});

	it.each(["pending", "active"] as const)(
		"discards only unactivated candidates before rollback (%s)",
		async (lifecycle) => {
			const cleanup = secretCleanupStore(
				lifecycle === "pending" ? pendingSecretRecord() : activeSecretRecord(),
			);
			const configuration = secretConfiguration();
			const secrets = cleanupSecrets(cleanup);
			const f = fixture(
				{
					decryptor: {
						decrypt: async () => ({
							outcome: "decrypted",
							plaintext: new Uint8Array([1, 2, 3]),
						}),
					},
				},
				{ configuration, secrets },
			);
			await f.tick(lifecycle === "active" ? 2 : 4);
			const state = f.state;
			if (!state?.candidate.deployment) throw new Error();
			const deployment = validateAgentWorkloadDesiredV1(
				state.candidate.deployment,
			);
			const ref = deployment.secretRefs[0];
			if (!ref) throw new Error();
			if (lifecycle === "active") {
				const adapter = createKubernetesRuntimeAdapterV1({
					client: f.client,
					policy: f.options.policy,
					probe: async () => true,
				});
				await adapter.applyImmutableSecret(
					deployment,
					ref.name,
					"BOT_TOKEN",
					new Uint8Array([1, 2, 3]),
				);
				await adapter.apply(deployment);
			}
			const before = structuredClone([...f.resources.entries()]);
			expect(before.some(([key]) => key.startsWith("StatefulSet/"))).toBe(true);
			expect(
				before.some(([key]) => key.startsWith("PersistentVolumeClaim/")),
			).toBe(true);
			const result = await createWorkloadRuntimeV1(
				f.options,
			).discardUnactivatedSecrets(state, {
				state,
				configuration,
				management: f.management,
				secrets,
				requestId: "discard-a",
				traceId: "discard-a",
			});
			expect(result).toBe(true);
			expect([...f.resources.entries()]).toEqual(
				lifecycle === "active"
					? before
					: before.filter(([key]) => key !== `Secret/${ref.name}`),
			);
			expect(cleanup.record.lifecycleState).toBe(
				lifecycle === "active" ? "active" : "failed",
			);
		},
	);

	it.each(
		(["current", "active-origin"] as const).flatMap((materialization) =>
			(
				[
					"bound",
					"legacy missing UID",
					"missing Secret",
					"recreated UID",
					"missing Secret after CAS retry",
				] as const
			).map((binding) => ({ materialization, binding })),
		),
	)(
		"safely reuses an $materialization Secret with $binding identity",
		async ({ materialization, binding }) => {
			let record = activeSecretRecord();
			if (record.lifecycleState !== "active") throw new Error();
			const cleanup = secretCleanupStore(record);
			const decrypt = vi.fn(async () => ({
				outcome: "decrypted" as const,
				plaintext: new Uint8Array([1, 2, 3]),
			}));
			const audit = vi.fn(async () => undefined);
			const f = fixture(
				{ decryptor: { decrypt } },
				{
					configuration: secretConfiguration({
						revision: materialization === "current" ? 1 : 2,
					}),
					secrets: {
						get bindings() {
							return [{ materialization, record }];
						},
						store: cleanup.store,
						auditDecryption: audit,
					},
				},
			);
			await f.tick(2);
			const deployment = validateAgentWorkloadDesiredV1(
				f.state?.candidate.deployment,
			);
			const ref = deployment.secretRefs[0];
			if (!ref) throw new Error();
			record = validateActiveSecretRecordV1({
				...record,
				kubernetesSecretRef: ref,
				activationFence: {
					...record.activationFence,
					kubernetesSecretName: ref.name,
				},
			});
			expect(record.kubernetesSecretRef).toEqual(ref);
			const adapter = createKubernetesRuntimeAdapterV1({
				client: f.client,
				policy: f.options.policy,
				probe: async () => true,
			});
			const secretUid = await adapter.applyImmutableSecret(
				deployment,
				ref.name,
				"BOT_TOKEN",
				new Uint8Array([1, 2, 3]),
			);
			const identity = await adapter.apply(deployment);
			if (!identity || identity === "pending") throw new Error();
			record = validateActiveSecretRecordV1({
				...record,
				activationFence: {
					...record.activationFence,
					workloadUid: identity.uid,
					workloadGeneration: identity.generation,
				},
			});
			await adapter.bindSecretFence(
				deployment,
				identity,
				ref.name,
				record.activationFence.fence,
				secretUid,
			);

			const resourceKey = `StatefulSet/${deployment.service.name}`;
			const statefulSet = await f.client.read<V1StatefulSet>(
				"StatefulSet",
				deployment.service.name,
			);
			if (!statefulSet?.metadata?.annotations) throw new Error();
			const uidKey = Object.keys(statefulSet.metadata.annotations).find((key) =>
				key.startsWith("agent-infra.agora.io/secret-uid-"),
			);
			if (!uidKey) throw new Error();
			if (binding === "legacy missing UID") {
				delete statefulSet.metadata.annotations[uidKey];
				f.resources.set(resourceKey, statefulSet);
			}
			const recreated = binding === "recreated UID";
			const missing = binding.startsWith("missing Secret");
			let expectedUid = recreated ? "replacement-secret-uid" : secretUid;
			if (recreated) {
				const secret = await f.client.read<V1Secret>("Secret", ref.name);
				if (!secret) throw new Error();
				f.resources.set(`Secret/${ref.name}`, {
					...secret,
					metadata: { ...secret.metadata, uid: expectedUid },
				} as V1Secret);
			}
			if (missing) f.resources.delete(`Secret/${ref.name}`);
			let failedCas = false;
			if (binding === "missing Secret after CAS retry") {
				const replace = f.client.replace.bind(f.client);
				vi.spyOn(f.client, "replace").mockImplementation(async (object) => {
					const bindsReplacementUid = Object.entries(
						object.metadata?.annotations ?? {},
					).some(
						([key, value]) =>
							key.startsWith("agent-infra.agora.io/secret-uid-") &&
							value !== secretUid,
					);
					if (
						!failedCas &&
						object.kind === "StatefulSet" &&
						bindsReplacementUid
					) {
						failedCas = true;
						throw new WorkloadKubernetesError("conflict");
					}
					return replace(object);
				});
			}
			const before = structuredClone(record);

			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			if (missing) {
				const live = await f.client.read<V1Secret>("Secret", ref.name);
				if (!live?.metadata?.uid) throw new Error();
				expectedUid = live.metadata.uid;
			}
			expect(decrypt).toHaveBeenCalledTimes(
				binding === "bound"
					? 0
					: binding === "missing Secret after CAS retry"
						? 2
						: 1,
			);
			expect(failedCas).toBe(binding === "missing Secret after CAS retry");
			if (binding === "bound") expect(audit).not.toHaveBeenCalled();
			else expect(audit).toHaveBeenCalledWith("secret-a", "key-a", "succeeded");
			expect(
				(
					await f.client.read<V1StatefulSet>(
						"StatefulSet",
						deployment.service.name,
					)
				)?.metadata?.annotations?.[uidKey],
			).toBe(expectedUid);
			expect(record).toEqual(before);
			expect(cleanup.claims).toBe(0);
			expect(cleanup.commits).toBe(0);
			expect(record.kubernetesSecretRef).toEqual(ref);
			expect(record.activationFence.fence).toBe(1);
		},
	);

	it.each(["missing", "replacement-without-binding"] as const)(
		"fails closed when an active-origin Secret is %s",
		async (mutation) => {
			let record = activeSecretRecord();
			const cleanup = secretCleanupStore(record);
			const decrypt = vi.fn(async () => ({
				outcome: "failed" as const,
				code: "SECRET_KEY_UNAVAILABLE" as const,
			}));
			const audit = vi.fn(async () => undefined);
			const f = fixture(
				{ decryptor: { decrypt } },
				{
					configuration: secretConfiguration({ revision: 2 }),
					secrets: {
						get bindings() {
							return [{ materialization: "active-origin" as const, record }];
						},
						store: cleanup.store,
						auditDecryption: audit,
					},
				},
			);
			await f.tick(2);
			const deployment = validateAgentWorkloadDesiredV1(
				f.state?.candidate.deployment,
			);
			const ref = deployment.secretRefs[0];
			if (!ref) throw new Error();
			record = validateActiveSecretRecordV1({
				...record,
				kubernetesSecretRef: ref,
				activationFence: {
					...record.activationFence,
					kubernetesSecretName: ref.name,
				},
			});
			const adapter = createKubernetesRuntimeAdapterV1({
				client: f.client,
				policy: f.options.policy,
				probe: async () => true,
			});
			const secretUid = await adapter.applyImmutableSecret(
				deployment,
				ref.name,
				"BOT_TOKEN",
				new Uint8Array([1, 2, 3]),
			);
			const identity = await adapter.apply(deployment);
			if (!identity || identity === "pending") throw new Error();
			record = validateActiveSecretRecordV1({
				...record,
				activationFence: {
					...record.activationFence,
					workloadUid: identity.uid,
					workloadGeneration: identity.generation,
				},
			});
			await adapter.bindSecretFence(
				deployment,
				identity,
				ref.name,
				record.activationFence.fence,
				secretUid,
			);

			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			expect(decrypt).not.toHaveBeenCalled();
			if (mutation === "missing") f.resources.delete(`Secret/${ref.name}`);
			else {
				const secret = await f.client.read<V1Secret>("Secret", ref.name);
				const workload = await f.client.read<V1StatefulSet>(
					"StatefulSet",
					deployment.service.name,
				);
				if (!secret || !workload?.metadata?.annotations) throw new Error();
				const annotations = { ...workload.metadata.annotations };
				for (const key of Object.keys(annotations)) {
					if (key.startsWith("agent-infra.agora.io/secret-"))
						delete annotations[key];
				}
				f.resources.set(`StatefulSet/${deployment.service.name}`, {
					...workload,
					metadata: { ...workload.metadata, annotations },
				});
				f.resources.set(`Secret/${ref.name}`, {
					...secret,
					metadata: { ...secret.metadata, uid: "unverified-replacement" },
					data: { BOT_TOKEN: "BA==" },
				} as V1Secret);
			}
			const before = structuredClone(record);

			await f.tick(2);
			expect(decrypt).toHaveBeenCalledTimes(1);
			expect(audit).toHaveBeenCalledWith("secret-a", "key-a", "rejected");
			expect(f.state?.phase).not.toBe("ready");
			expect(
				(await f.client.read<V1Service>("Service", deployment.service.name))
					?.spec?.selector?.["agent-infra.agora.io/revision"],
			).toBe("closed");
			expect(record).toEqual(before);
		},
	);

	it.each([
		"missing",
		"foreign",
		"mutable",
		"activation fence mismatch",
		"StatefulSet UID mismatch",
		"StatefulSet generation mismatch",
		"Secret fence annotation mismatch",
	] as const)(
		"does not reuse a %s current active Secret when decryption is unavailable",
		async (mutation) => {
			let record = activeSecretRecord();
			const cleanup = secretCleanupStore(record);
			const decrypt = vi.fn(async () => ({
				outcome: "failed" as const,
				code: "SECRET_KEY_UNAVAILABLE" as const,
			}));
			const audit = vi.fn(async () => undefined);
			const f = fixture(
				{ decryptor: { decrypt } },
				{
					configuration: secretConfiguration(),
					secrets: {
						get bindings() {
							return [{ materialization: "current" as const, record }];
						},
						store: cleanup.store,
						auditDecryption: audit,
					},
				},
			);
			await f.tick(2);
			const deployment = validateAgentWorkloadDesiredV1(
				f.state?.candidate.deployment,
			);
			const ref = deployment.secretRefs[0];
			if (!ref) throw new Error();
			record = validateActiveSecretRecordV1({
				...record,
				kubernetesSecretRef: ref,
				activationFence: {
					...record.activationFence,
					kubernetesSecretName: ref.name,
				},
			});
			const adapter = createKubernetesRuntimeAdapterV1({
				client: f.client,
				policy: f.options.policy,
				probe: async () => true,
			});
			const secretUid = await adapter.applyImmutableSecret(
				deployment,
				ref.name,
				"BOT_TOKEN",
				new Uint8Array([1, 2, 3]),
			);
			const identity = await adapter.apply(deployment);
			if (!identity || identity === "pending") throw new Error();
			record = validateActiveSecretRecordV1({
				...record,
				activationFence: {
					...record.activationFence,
					workloadUid: identity.uid,
					workloadGeneration: identity.generation,
				},
			});
			await adapter.bindSecretFence(
				deployment,
				identity,
				ref.name,
				record.activationFence.fence,
				secretUid,
			);
			if (mutation === "activation fence mismatch")
				record = validateActiveSecretRecordV1({
					...record,
					activationFence: {
						...record.activationFence,
						fence: record.activationFence.fence + 1,
					},
				});
			if (mutation === "StatefulSet UID mismatch")
				record = validateActiveSecretRecordV1({
					...record,
					activationFence: {
						...record.activationFence,
						workloadUid: "workload-other",
					},
				});
			if (mutation === "StatefulSet generation mismatch")
				record = validateActiveSecretRecordV1({
					...record,
					activationFence: {
						...record.activationFence,
						workloadGeneration: record.activationFence.workloadGeneration + 1,
					},
				});
			const secret = await f.client.read<V1Secret>("Secret", ref.name);
			if (!secret) throw new Error();
			if (mutation === "missing") f.resources.delete(`Secret/${ref.name}`);
			if (mutation === "foreign")
				f.resources.set(`Secret/${ref.name}`, {
					...secret,
					metadata: {
						...secret.metadata,
						annotations: {
							...secret.metadata?.annotations,
							"agent-infra.agora.io/agent-id": "agent-other",
						},
					},
				} as V1Secret);
			if (mutation === "mutable")
				f.resources.set(`Secret/${ref.name}`, {
					...secret,
					immutable: false,
				} as V1Secret);
			if (mutation === "Secret fence annotation mismatch") {
				const statefulSet = await f.client.read<V1StatefulSet>(
					"StatefulSet",
					deployment.service.name,
				);
				const fenceAnnotation = Object.keys(
					statefulSet?.metadata?.annotations ?? {},
				).find((key) => key.startsWith("agent-infra.agora.io/secret-"));
				if (!statefulSet?.metadata?.name || !fenceAnnotation) throw new Error();
				f.resources.set(`StatefulSet/${statefulSet.metadata.name}`, {
					...statefulSet,
					metadata: {
						...statefulSet.metadata,
						annotations: {
							...statefulSet.metadata.annotations,
							[fenceAnnotation]: "2",
						},
					},
				} as V1StatefulSet);
			}
			const before = structuredClone(record);

			await f.tick(2);
			expect(decrypt).toHaveBeenCalledTimes(1);
			expect(audit).toHaveBeenCalledWith("secret-a", "key-a", "rejected");
			expect(f.state?.phase).not.toBe("ready");
			expect(
				(await f.client.read<V1Service>("Service", deployment.service.name))
					?.spec?.selector?.["agent-infra.agora.io/revision"],
			).toBe("closed");
			expect(record).toEqual(before);
		},
	);

	it.each(["NetworkPolicy", "ServiceAccount", "Service"])(
		"repairs a missing %s after readiness without promoting until the replacement is verified",
		async (kind) => {
			const f = fixture();
			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			const resource = [...f.resources.entries()].find(
				([_, object]) => object.kind === kind,
			);
			if (!resource) throw new Error();
			const pvc = [...f.resources.values()].find(
				(object) => object.kind === "PersistentVolumeClaim",
			);
			f.resources.delete(resource[0]);
			await f.tick(1);
			expect(f.state).toMatchObject({ phase: "applying", revision: 2 });
			await f.tick(7);
			expect(f.state?.phase).toBe("ready");
			expect(f.resources.has(resource[0])).toBe(true);
			expect(
				[...f.resources.values()].find(
					(object) => object.kind === "PersistentVolumeClaim",
				)?.metadata?.uid,
			).toBe(pvc?.metadata?.uid);
		},
	);
	it.each([
		{
			label: "StatefulSet template image",
			async mutate(
				f: ReturnType<typeof fixture>,
				serviceName: string,
			): Promise<void> {
				const workload = await f.client.read<V1StatefulSet>(
					"StatefulSet",
					serviceName,
				);
				if (!workload) throw new Error();
				f.resources.set(`StatefulSet/${serviceName}`, {
					...workload,
					spec: {
						...workload.spec,
						template: {
							...workload.spec?.template,
							spec: {
								...workload.spec?.template.spec,
								containers: workload.spec?.template.spec?.containers.map(
									(container) =>
										container.name === "agent"
											? {
													...container,
													image: "registry.example.test/untrusted@sha256:bad",
												}
											: container,
								),
							},
						},
					},
				} as V1StatefulSet);
			},
			async assertRepaired(
				f: ReturnType<typeof fixture>,
				serviceName: string,
			): Promise<void> {
				expect(
					(await f.client.read<V1StatefulSet>("StatefulSet", serviceName))?.spec
						?.template.spec?.containers[0]?.image,
				).toBe(
					`${workloadTestPolicy.imageRepository}@sha256:${"a".repeat(64)}`,
				);
			},
		},
		{
			label: "Service external IP",
			async mutate(
				f: ReturnType<typeof fixture>,
				serviceName: string,
			): Promise<void> {
				const service = await f.client.read<V1Service>("Service", serviceName);
				if (!service) throw new Error();
				f.resources.set(`Service/${serviceName}`, {
					...service,
					spec: { ...service.spec, externalIPs: ["203.0.113.10"] },
				} as V1Service);
			},
			async assertRepaired(
				f: ReturnType<typeof fixture>,
				serviceName: string,
			): Promise<void> {
				expect(
					(await f.client.read<V1Service>("Service", serviceName))?.spec
						?.externalIPs,
				).toBeUndefined();
			},
		},
		{
			label: "Ingress controller annotation",
			external: true,
			async mutate(
				f: ReturnType<typeof fixture>,
				serviceName: string,
			): Promise<void> {
				const route = await f.client.read<V1Ingress>("Ingress", serviceName);
				if (!route) throw new Error();
				f.resources.set(`Ingress/${serviceName}`, {
					...route,
					metadata: {
						...route.metadata,
						annotations: {
							...route.metadata?.annotations,
							"nginx.ingress.kubernetes.io/auth-url":
								"https://untrusted.example.test/auth",
						},
					},
				} as V1Ingress);
			},
			async assertRepaired(
				f: ReturnType<typeof fixture>,
				serviceName: string,
			): Promise<void> {
				expect(
					(await f.client.read<V1Ingress>("Ingress", serviceName))?.metadata
						?.annotations?.["nginx.ingress.kubernetes.io/auth-url"],
				).toBeUndefined();
			},
		},
	] as const)(
		"closes a promoted route before replacing $label drift",
		async ({ label, mutate, assertRepaired, external = false }) => {
			let f = fixture();
			if (external) {
				const configuration = configurationFixture();
				if (configuration.source.kind !== "custom") throw new Error();
				f = fixture(
					{ registry: workloadRegistryFixture() },
					{
						configuration: {
							...configuration,
							source: {
								...configuration.source,
								interactionMode: "self-managed",
								identityResponsibility: "self-managed",
							},
						},
					},
				);
			}
			await f.tick(8);
			if (f.state?.phase !== "ready") throw new Error();
			const deployment = validateAgentWorkloadDesiredV1(
				f.state.candidate.deployment,
			);
			const serviceName = deployment.service.name;
			await mutate(f, serviceName);

			await f.tick(1);
			expect(f.state).toMatchObject({ phase: "applying", revision: 2 });
			const closedService = await f.client.read<V1Service>(
				"Service",
				serviceName,
			);
			if (label === "Service external IP") expect(closedService).toBeNull();
			else
				expect(
					closedService?.spec?.selector?.["agent-infra.agora.io/revision"],
				).toBe("closed");

			await f.tick(7);
			expect(f.state?.phase).toBe("ready");
			expect(
				(await f.client.read<V1Service>("Service", serviceName))?.spec
					?.selector?.["agent-infra.agora.io/revision"],
			).toBe("2");
			await assertRepaired(f, serviceName);
			const writes = f.writes.length;
			await f.tick(1);
			expect(f.state?.phase).toBe("ready");
			expect(f.writes).toHaveLength(writes);
		},
	);
	it("closes an opened candidate selector before publishing its promoted route", async () => {
		const f = fixture();
		await f.tick(6);
		const state = f.state;
		if (state?.phase !== "promoting" || !state.identity) throw new Error();
		const deployment = validateAgentWorkloadDesiredV1(
			state.candidate.deployment,
		);
		const service = await f.client.read<V1Service>(
			"Service",
			deployment.service.name,
		);
		if (!service?.metadata?.name) throw new Error();
		f.resources.set(`Service/${service.metadata.name}`, {
			...service,
			spec: {
				...service.spec,
				selector: {
					"agent-infra.agora.io/agent": service.metadata.name,
					"agent-infra.agora.io/revision": String(state.revision),
				},
			},
		} as V1Service);
		const before = f.writes.length;

		await createWorkloadRuntimeV1(f.options).promote(state);

		const writes = f.writes.slice(before);
		const closed = writes.findIndex(
			(resource) =>
				resource.kind === "Service" &&
				(resource as V1Service).spec?.selector?.[
					"agent-infra.agora.io/revision"
				] === "closed",
		);
		const opened = writes.findIndex(
			(resource) =>
				resource.kind === "Service" &&
				(resource as V1Service).spec?.selector?.[
					"agent-infra.agora.io/revision"
				] === String(state.revision),
		);
		expect(closed).toBeGreaterThanOrEqual(0);
		expect(opened).toBeGreaterThan(closed);
		expect(
			(await f.client.read<V1Service>("Service", service.metadata.name))?.spec
				?.selector?.["agent-infra.agora.io/revision"],
		).toBe(String(state.revision));
	});
	it("recovers a partially published candidate route before durable promotion", async () => {
		const f = fixture(
			{
				registry: workloadRegistryFixture({
					schemaVersion: 1,
					interactionMode: "self-managed",
					service: { port: 8080 },
					health: { path: "/healthz" },
				}),
			},
			{
				configuration: configurationFixture({
					source: {
						kind: "custom",
						imageDigest: `sha256:${"a".repeat(64)}`,
						admissionRevision: "admission-a",
						interactionMode: "self-managed",
						identityResponsibility: "self-managed",
						connectionEnabled: false,
					},
				}),
			},
		);
		await f.tick(6);
		const state = f.state;
		if (state?.phase !== "promoting" || !state.identity) throw new Error();
		const deployment = validateAgentWorkloadDesiredV1(
			state.candidate.deployment,
		);
		const service = await f.client.read<V1Service>(
			"Service",
			deployment.service.name,
		);
		if (!service?.metadata?.name) throw new Error();
		await createWorkloadRuntimeV1(f.options).promote(state);
		expect(
			(await f.client.read<V1Service>("Service", service.metadata.name))?.spec
				?.selector?.["agent-infra.agora.io/revision"],
		).toBe(String(state.revision));
		expect(
			[...f.resources.values()].some(
				(resource) =>
					resource.kind === "Ingress" &&
					resource.metadata?.name === service.metadata?.name,
			),
		).toBe(true);
		const before = f.writes.length;
		await f.tick(1);
		expect(f.state).toMatchObject({ phase: "ready" });
		const writes = f.writes.slice(before);
		const closed = writes.findIndex(
			(resource) =>
				resource.kind === "Service" &&
				(resource as V1Service).spec?.selector?.[
					"agent-infra.agora.io/revision"
				] === "closed",
		);
		const opened = writes.findIndex(
			(resource) =>
				resource.kind === "Service" &&
				(resource as V1Service).spec?.selector?.[
					"agent-infra.agora.io/revision"
				] === String(state.revision),
		);
		expect(closed).toBeGreaterThanOrEqual(0);
		expect(opened).toBeGreaterThan(closed);
		expect(
			writes.some(
				(resource) =>
					resource.kind === "Ingress" &&
					resource.metadata?.name === service.metadata?.name,
			),
		).toBe(true);
		expect(
			(await f.client.read<V1Service>("Service", service.metadata.name))?.spec
				?.selector?.["agent-infra.agora.io/revision"],
		).toBe(String(state.revision));
	});
	it.each([
		{
			label: "fsGroup",
			mutate: (pod: V1Pod): V1Pod => {
				if (!pod.spec) throw new Error();
				return {
					...pod,
					spec: {
						...pod.spec,
						securityContext: { ...pod.spec.securityContext, fsGroup: 2000 },
					},
				};
			},
			assertSafe: (pod: V1Pod) =>
				expect(pod.spec?.securityContext?.fsGroup).toBe(1000),
		},
		{
			label: "command",
			mutate: (pod: V1Pod): V1Pod => {
				if (!pod.spec) throw new Error();
				return {
					...pod,
					spec: {
						...pod.spec,
						containers: pod.spec.containers.map((container) =>
							container.name === "agent"
								? { ...container, command: ["/unexpected"] }
								: container,
						),
					},
				};
			},
			assertSafe: (pod: V1Pod) =>
				expect(pod.spec?.containers[0]?.command).toBeUndefined(),
		},
		{
			label: "args",
			mutate: (pod: V1Pod): V1Pod => {
				if (!pod.spec) throw new Error();
				return {
					...pod,
					spec: {
						...pod.spec,
						containers: pod.spec.containers.map((container) =>
							container.name === "agent"
								? { ...container, args: ["--unexpected"] }
								: container,
						),
					},
				};
			},
			assertSafe: (pod: V1Pod) =>
				expect(pod.spec?.containers[0]?.args).toBeUndefined(),
		},
		{
			label: "lifecycle",
			mutate: (pod: V1Pod): V1Pod => {
				if (!pod.spec) throw new Error();
				return {
					...pod,
					spec: {
						...pod.spec,
						containers: pod.spec.containers.map((container) =>
							container.name === "agent"
								? {
										...container,
										lifecycle: {
											postStart: { exec: { command: ["/unexpected"] } },
										},
									}
								: container,
						),
					},
				};
			},
			assertSafe: (pod: V1Pod) =>
				expect(pod.spec?.containers[0]?.lifecycle).toBeUndefined(),
		},
	] as const)(
		"closes a promoted route before replacing a drifted owned Pod: $label",
		async ({ mutate, assertSafe }) => {
			const f = fixture();
			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			const service = [...f.resources.values()].find(
				(resource) =>
					resource.kind === "Service" &&
					!resource.metadata?.name?.endsWith("-probe"),
			) as V1Service | undefined;
			const serviceName = service?.metadata?.name;
			if (!service || !serviceName) throw new Error();
			const pod = await f.client.read<V1Pod>("Pod", `${serviceName}-0`);
			if (!pod) throw new Error();
			expect(service.spec?.selector?.["agent-infra.agora.io/revision"]).toBe(
				"1",
			);
			f.resources.set(`Pod/${serviceName}-0`, mutate(pod));

			await f.tick(1);
			expect(f.state).toMatchObject({ phase: "applying", revision: 2 });
			expect(
				(await f.client.read<V1Service>("Service", serviceName))?.spec
					?.selector?.["agent-infra.agora.io/revision"],
			).toBe("closed");

			await f.tick(1);
			expect(
				(await f.client.read<V1StatefulSet>("StatefulSet", serviceName))?.spec
					?.replicas,
			).toBe(0);
			await f.tick(5);
			expect(f.state?.phase).toBe("ready");
			expect(
				(await f.client.read<V1Service>("Service", serviceName))?.spec
					?.selector?.["agent-infra.agora.io/revision"],
			).toBe("2");
			const replacement = await f.client.read<V1Pod>("Pod", `${serviceName}-0`);
			if (!replacement) throw new Error();
			assertSafe(replacement);
		},
	);
	it("closes the retained verified revision after rejecting a newer revision", async () => {
		const f = fixture();
		await f.tick(8);
		const ready = f.state;
		if (ready?.phase !== "ready") throw new Error();
		const name = validateAgentWorkloadDesiredV1(ready.candidate.deployment)
			.service.name;
		const rejected = {
			...ready,
			phase: "rejected" as const,
			revision: ready.revision + 1,
			verifiedRevision: ready.revision,
		};
		await createWorkloadRuntimeV1(f.options).closeRoute(rejected);
		const service = await f.client.read<V1Service>("Service", name);
		expect(service?.metadata?.labels?.["agent-infra.agora.io/revision"]).toBe(
			String(ready.revision),
		);
		expect(service?.spec?.selector?.["agent-infra.agora.io/revision"]).toBe(
			"closed",
		);
	});
	it("retains capabilities only for the exact healthy promotion attempt", async () => {
		const fetch = vi.fn(async () => new Response("ok"));
		const f = fixture({ fetch });
		await f.tick(8);
		const ready = f.state;
		if (ready?.phase !== "ready") throw new Error();
		const runtime = createWorkloadRuntimeV1(f.options);
		for (let i = 0; i < 3; i++) {
			expect(await runtime.observe(ready)).toBe("healthy");
			await expect(runtime.capabilities(ready)).rejects.toThrow(
				"Runtime capabilities are unavailable",
			);
		}
		const promoting = { ...ready, phase: "promoting" as const };
		await runtime.closeRoute(promoting);
		expect(await runtime.observe(promoting)).toBe("healthy");
		await expect(runtime.capabilities({ ...promoting })).rejects.toThrow(
			"Runtime capabilities are unavailable",
		);
		await expect(runtime.capabilities(promoting)).resolves.toEqual(
			ready.capabilities,
		);
		await expect(runtime.capabilities(promoting)).rejects.toThrow(
			"Runtime capabilities are unavailable",
		);
		expect(await runtime.observe(promoting)).toBe("healthy");
		// 5xx 是暂时性故障（#2252），其余非 2xx 应答仍是不健康（#2046）。
		fetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
		expect(await runtime.observe(promoting)).toBe("unreachable");
		fetch.mockResolvedValueOnce(new Response("missing", { status: 404 }));
		expect(await runtime.observe(promoting)).toBe("unhealthy");
		await expect(runtime.capabilities(promoting)).rejects.toThrow(
			"Runtime capabilities are unavailable",
		);
	});
	it("persists multi-service Secret binding generations through activation and promotion", async () => {
		const store = secretCleanupStore(pendingSecretRecord(), {
			activation: true,
		});
		const f = fixture(
			{
				decryptor: {
					decrypt: async () => ({
						outcome: "decrypted",
						plaintext: new Uint8Array([1, 2, 3]),
					}),
				},
			},
			{
				configuration: secretConfiguration({
					source: multiServiceConfigurationFixture().source,
				}),
				secrets: cleanupSecrets(store),
			},
		);
		const original = f.options.client;
		Object.assign(f.options, {
			client: {
				...original,
				async replace<T extends KubernetesObject>(object: T) {
					const updated = await original.replace(object);
					if (updated.kind === "Deployment" && updated.metadata)
						updated.metadata.generation =
							(updated.metadata.generation ?? 0) + 1;
					f.resources.set(
						`${updated.kind}/${updated.metadata?.name}`,
						structuredClone(updated),
					);
					return updated;
				},
			},
		});
		for (let i = 0; i < 10; i++) {
			for (const resource of [...f.resources.values()]) {
				if (resource.kind !== "Deployment") continue;
				const workload = resource as V1Deployment;
				f.resources.set(`Pod/${resource.metadata?.name}`, {
					apiVersion: "v1",
					kind: "Pod",
					metadata: {
						name: resource.metadata?.name,
						labels: workload.spec?.template.metadata?.labels,
					},
					spec: workload.spec?.template.spec,
					status: { phase: "Running", containerStatuses: [{ ready: true }] },
				} as KubernetesObject);
			}
			await f.tick(1);
		}
		expect(f.state?.phase).toBe("ready");
		expect(store.record.lifecycleState).toBe("active");
		const entry = await f.client.read<V1Deployment>(
			"Deployment",
			`${workloadResourceNameV1("agent-a")}-web`,
		);
		expect(f.state?.identity).toEqual({
			uid: entry?.metadata?.uid,
			generation: entry?.metadata?.generation,
		});
	});
	it("materializes multi-service Owner Secrets before creating their consumers", async () => {
		const record = pendingSecretRecord();
		const f = fixture(
			{
				decryptor: {
					async decrypt() {
						return {
							outcome: "decrypted",
							plaintext: new TextEncoder().encode("controlled-secret-value"),
						};
					},
				},
			},
			{
				configuration: secretConfiguration({
					source: multiServiceConfigurationFixture().source,
				}),
				secrets: cleanupSecrets(secretCleanupStore(record)),
			},
		);
		await f.tick(4);
		const deployment = f.state?.candidate.deployment;
		assert(deployment);
		const ref = validateAgentWorkloadDesiredV1(deployment).secretRefs[0];
		assert(ref);
		const secretIndex = f.writes.findIndex(
			(object) =>
				object.kind === "Secret" && object.metadata?.name === ref.name,
		);
		const workloadIndex = f.writes.findIndex(
			(object) => object.kind === "Deployment",
		);
		expect(workloadIndex).toBeGreaterThanOrEqual(0);
		expect(secretIndex).toBeGreaterThanOrEqual(0);
		expect(secretIndex).toBeLessThan(workloadIndex);
		for (const object of f.resources.values()) {
			if (object.kind !== "Deployment") continue;
			for (const container of (object as V1Deployment).spec?.template.spec
				?.containers ?? [])
				expect(container.envFrom).toContainEqual({
					secretRef: { name: ref.name, optional: false },
				});
		}
	});
	it.each(
		(["pending", "applying", "observed"] as const).flatMap((lifecycleState) =>
			[
				"none",
				"foreign",
				"pod",
				"terminating-pod",
				...(lifecycleState === "pending"
					? []
					: ["secret-drift", "key-unavailable"]),
			].map((remaining) => ({
				lifecycleState,
				remaining,
			})),
		),
	)(
		"cleans a failed initial multi-service workload with a $lifecycleState Secret (remaining consumer: $remaining)",
		async ({ lifecycleState, remaining }) => {
			const foreign = remaining === "foreign";
			const cleanup = secretCleanupStore(pendingSecretRecord());
			const configuration = secretConfiguration({
				source: multiServiceConfigurationFixture().source,
			});
			const secrets = cleanupSecrets(cleanup);
			const f = fixture(
				{
					decryptor: {
						async decrypt() {
							return {
								outcome: "decrypted",
								plaintext: new TextEncoder().encode("controlled-secret-value"),
							};
						},
					},
				},
				{ configuration, secrets },
			);
			await f.tick(4);
			const state = f.state;
			assert(state?.candidate.deployment && state.identity);
			const ref = validateAgentWorkloadDesiredV1(state.candidate.deployment)
				.secretRefs[0];
			assert(ref);
			expect(await f.client.read("Secret", ref.name)).not.toBeNull();
			expect(
				[...f.resources.values()].filter(
					(resource) => resource.kind === "Deployment",
				),
			).toHaveLength(2);
			const materialized = secretCleanupStore(
				validatePlatformSecretRecordV1({
					...cleanup.record,
					lifecycleState,
					...(lifecycleState === "pending"
						? {}
						: {
								kubernetesSecretRef: ref,
								activationFence: {
									schemaVersion: 1,
									agentId: ref.agentId,
									secretId: ref.secretId,
									secretVersion: ref.secretVersion,
									configRevision: ref.configRevision,
									kubernetesSecretName: ref.name,
									workloadUid: state.identity.uid,
									workloadGeneration: state.identity.generation,
									fence: 1,
								},
							}),
				}),
			);
			if (foreign) {
				const consumer = [...f.resources.values()].find(
					(resource) => resource.kind === "Deployment",
				);
				assert(consumer?.metadata);
				consumer.metadata.labels = {};
			}
			if (remaining === "pod" || remaining === "terminating-pod") {
				const consumer = [...f.resources.values()].find(
					(resource) => resource.kind === "Deployment",
				) as V1Deployment;
				assert(consumer?.metadata && consumer.spec?.template.spec);
				f.resources.set("Pod/remaining-consumer", {
					apiVersion: "v1",
					kind: "Pod",
					metadata: {
						...consumer.metadata,
						name: "remaining-consumer",
						...(remaining === "terminating-pod"
							? { deletionTimestamp: new Date() }
							: {}),
					},
					spec: structuredClone(consumer.spec.template.spec),
				} as V1Pod);
			}
			if (remaining === "secret-drift") {
				const secret = await f.client.read<V1Secret>("Secret", ref.name);
				assert(secret);
				f.resources.set(`Secret/${ref.name}`, {
					...secret,
					data: { BOT_TOKEN: "ZHJpZnQ=" },
				} as V1Secret);
			}
			if (remaining === "key-unavailable") {
				Object.assign(f.options, {
					decryptor: {
						decrypt: async () => ({
							outcome: "failed",
							code: "SECRET_KEY_UNAVAILABLE",
						}),
					},
				});
			}
			const runtime = createWorkloadRuntimeV1(f.options);
			let cleaned = false;
			for (let attempt = 0; attempt < 4 && !cleaned; attempt++) {
				const result = runtime.cleanup({ ...state, phase: "cleaning" }, true, {
					configuration,
					secrets: cleanupSecrets(materialized),
					management: f.management,
					state,
					requestId: "cleanup-pending",
					traceId: "cleanup-pending",
				});
				if (foreign || remaining === "secret-drift") {
					await expect(result).rejects.toThrow(
						foreign
							? "multi-service resource drifted"
							: "multi-service Secret drifted",
					);
					break;
				}
				cleaned = (await result) === true;
			}
			expect(cleaned).toBe(remaining === "none");
			expect(materialized.record.lifecycleState).toBe(
				remaining === "none" ? "failed" : lifecycleState,
			);
			expect(
				[...f.resources.values()].some(
					(resource) => resource.kind === "Deployment",
				),
			).toBe(foreign);
			expect(
				[...f.resources.values()].some(
					(resource) => resource.kind === "Secret",
				),
			).toBe(remaining !== "none");
		},
	);
	it("binds multi-service activation to the actual entry workload identity", async () => {
		const f = fixture(
			{},
			{ configuration: multiServiceConfigurationFixture() },
		);
		await f.tick(4);
		const entry = await f.client.read<V1Deployment>(
			"Deployment",
			`${workloadResourceNameV1("agent-a")}-web`,
		);
		assert(entry?.metadata?.uid && entry.metadata.generation);
		expect(f.state?.identity).toEqual({
			uid: entry.metadata.uid,
			generation: entry.metadata.generation,
		});
	});
	it("rejects non-entry UID replacement even when metadata is copied", async () => {
		const f = fixture(
			{},
			{ configuration: multiServiceConfigurationFixture() },
		);
		await f.tick(10);
		const state = f.state;
		assert(state?.identity && state.candidate.deployment);
		const worker = [...f.resources.values()].find(
			(object) =>
				object.kind === "Deployment" &&
				object.metadata?.name?.endsWith("-worker"),
		);
		if (!worker?.metadata?.name)
			throw new Error("worker Deployment fixture missing");
		f.resources.set(`Deployment/${worker.metadata.name}`, {
			...worker,
			metadata: {
				...worker.metadata,
				uid: "replacement-worker-uid",
				resourceVersion: "replacement-rv",
				generation: 2,
			},
		});
		const runtime = createWorkloadRuntimeV1(f.options);
		expect(await runtime.observe(state)).toBe("drifted");
	});
	it("promotes a multi-service Agent with an empty capability set and publishes its entry route", async () => {
		const f = fixture(
			{},
			{ configuration: multiServiceConfigurationFixture() },
		);
		await f.tick(10);
		expect(f.state).toMatchObject({ phase: "ready" });
		expect(f.state?.capabilities).toEqual(
			RuntimeCapabilitySetV1Schema.parse({}),
		);
		const resources = [...f.resources.values()];
		expect(resources.filter((item) => item.kind === "Deployment")).toHaveLength(
			2,
		);
		expect(resources.filter((item) => item.kind === "Ingress")).toHaveLength(1);
	});
	it("converges cleanup when multi-service preflight rejects before deployment materialization", async () => {
		const f = fixture(
			{ policy: { ...workloadTestPolicy, routeHostSuffix: "192.0.2.1" } },
			{ configuration: multiServiceConfigurationFixture() },
		);
		await f.tick(2);
		expect(f.state).toMatchObject({
			phase: "cleaning",
			candidate: { deployment: null },
		});
		await f.tick(2);
		expect(f.state?.phase).toBe("failed");
		expect(f.resources.size).toBe(0);
	});
	it("stops a rejected initial multi-service workload without materializing resources", async () => {
		const f = fixture(
			{ policy: { ...workloadTestPolicy, routeHostSuffix: "192.0.2.1" } },
			{ configuration: multiServiceConfigurationFixture() },
		);
		await f.tick(2);
		f.setManagement({
			...f.management,
			status: "disabled",
			desiredState: "stopped",
			workloadRevision: 2,
			revision: 2,
			fence: 2,
		});
		await f.tick(6);
		expect(f.state?.phase).toBe("stopped");
		expect(f.resources.size).toBe(0);
		expect(f.writes).toHaveLength(0);
	});
	it.each(["identity", "verified"] as const)(
		"does not treat a missing multi-service deployment with %s as an empty initial workload",
		async (retained) => {
			const f = fixture(
				{},
				{ configuration: multiServiceConfigurationFixture() },
			);
			await f.tick(10);
			const ready = f.state;
			if (ready?.phase !== "ready") throw new Error();
			const state = {
				...ready,
				phase: "cleaning" as const,
				candidate: {
					configuration: ready.candidate.configuration,
					deployment: null,
				},
				identity: retained === "identity" ? ready.identity : null,
				verified: retained === "verified" ? ready.verified : null,
			};
			const before = structuredClone([...f.resources.entries()]);
			const runtime = createWorkloadRuntimeV1(f.options);
			const input = {
				state,
				management: f.management,
				configuration: state.candidate.configuration,
				requestId: "cleanup",
				traceId: "cleanup",
			};
			await expect(runtime.closeRoute(state)).rejects.toThrow();
			await expect(runtime.cleanup(state, true, input)).rejects.toThrow();
			await expect(runtime.apply(state, true, input)).rejects.toThrow();
			await expect(
				runtime.discardUnactivatedSecrets(state, input),
			).rejects.toThrow();
			expect([...f.resources.entries()]).toEqual(before);
		},
	);
	it("retains multi-service capabilities only for the exact healthy promotion attempt", async () => {
		const f = fixture(
			{},
			{ configuration: multiServiceConfigurationFixture() },
		);
		await f.tick(10);
		const ready = f.state;
		if (ready?.phase !== "ready") throw new Error();
		const runtime = createWorkloadRuntimeV1(f.options);
		const empty = RuntimeCapabilitySetV1Schema.parse({});
		for (let i = 0; i < 3; i++) {
			expect(await runtime.observe(ready)).toBe("healthy");
			await expect(runtime.capabilities(ready)).rejects.toThrow(
				"Runtime capabilities are unavailable",
			);
		}
		const promoting = { ...ready, phase: "promoting" as const };
		expect(await runtime.observe(promoting)).toBe("healthy");
		await expect(runtime.capabilities({ ...promoting })).rejects.toThrow(
			"Runtime capabilities are unavailable",
		);
		await expect(runtime.capabilities(promoting)).resolves.toEqual(empty);
		await expect(runtime.capabilities(promoting)).rejects.toThrow(
			"Runtime capabilities are unavailable",
		);
		const deploymentKey = [...f.resources.keys()].find((key) =>
			key.startsWith("Deployment/"),
		);
		const deployment = deploymentKey
			? (f.resources.get(deploymentKey) as V1Deployment)
			: undefined;
		if (!deployment) throw new Error();
		deployment.status = { ...deployment.status, availableReplicas: 0 };
		expect(await runtime.observe(promoting)).toBe("pending");
		await expect(runtime.capabilities(promoting)).rejects.toThrow(
			"Runtime capabilities are unavailable",
		);
	});
	it("waits for a multi-service workload that is still starting instead of failing the creation", async () => {
		const f = fixture(
			{},
			{ configuration: multiServiceConfigurationFixture() },
		);
		const setAvailable = (replicas: number) => {
			for (const resource of f.resources.values())
				if (resource.kind === "Deployment")
					(resource as V1Deployment).status = {
						availableReplicas: replicas,
						readyReplicas: replicas,
						replicas: 1,
					};
		};
		// 推进到资源已应用、尚未观测。
		for (let i = 0; i < 10 && f.state?.phase !== "observing"; i++)
			await f.tick(1);
		expect(f.state).toMatchObject({ phase: "observing", attempts: 0 });
		// 工作负载还在启动：留在 observing 重试，不能以 health_check_failed 终止。
		setAvailable(0);
		await f.tick(1);
		expect(f.state).toMatchObject({ phase: "observing", attempts: 1 });
		expect(f.state?.failureCode ?? null).toBeNull();
		setAvailable(1);
		await f.tick(6);
		expect(f.state).toMatchObject({ phase: "ready" });
	});
	it("fails the creation with a health failure when a multi-service workload never becomes available", async () => {
		const onHealthDiagnostic = vi.fn();
		const f = fixture(
			{ onHealthDiagnostic },
			{ configuration: multiServiceConfigurationFixture() },
		);
		for (let i = 0; i < 10 && f.state?.phase !== "observing"; i++)
			await f.tick(1);
		expect(f.state).toMatchObject({ phase: "observing", attempts: 0 });
		for (const resource of f.resources.values())
			if (resource.kind === "Deployment")
				(resource as V1Deployment).status = {
					availableReplicas: 0,
					readyReplicas: 0,
					replicas: 1,
				};
		await f.tick(2);
		expect(f.state).toMatchObject({ failureCode: "health_check_failed" });
		expect(f.state?.phase).not.toBe("ready");
		expect(onHealthDiagnostic).toHaveBeenCalledTimes(2);
		expect(onHealthDiagnostic.mock.calls.at(-1)?.[0]).toMatchObject({
			agentId: f.state?.agentId,
			workloadRevision: f.state?.revision,
			stage: "workload_not_ready",
			workloads: expect.arrayContaining([
				expect.objectContaining({ kind: "Deployment", availableReplicas: 0 }),
			]),
		});
	});
	it("closes a ready route when its health probe throws an unrecognised error", async () => {
		const fetcher = vi.fn(async () => new Response("ok"));
		const f = fixture({ fetch: fetcher });
		await f.tick(8);
		const ready = f.state;
		if (ready?.phase !== "ready") throw new Error();
		const serviceName = validateAgentWorkloadDesiredV1(
			ready.candidate.deployment,
		).service.name;
		fetcher.mockRejectedValueOnce(new Error("network unavailable"));

		await f.tick(1);

		expect(f.state?.phase).toBe("observing");
		expect(
			(await f.client.read<V1Service>("Service", serviceName))?.spec
				?.selector?.["agent-infra.agora.io/revision"],
		).toBe("closed");
	});
	it.each([
		[
			"timeout",
			"health",
			() => ({ health: new DOMException("probe timed out", "TimeoutError") }),
		],
		[
			"connection",
			"health",
			() => ({
				health: new TypeError("fetch failed", {
					cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
				}),
			}),
		],
		[
			"timeout",
			"readiness",
			() => ({
				readiness: new WorkloadDeploymentErrorV1(
					"WORKER_RUNTIME_PROBE_FAILED",
					{ cause: new WorkloadProbeIncompleteErrorV1("readiness", "timeout") },
				),
			}),
		],
		// 与 Magic 对齐：Pod 暂时答复 5xx 不立即重建（#2252）。
		["unavailable", "health", () => ({ healthStatus: 503 })],
		[
			"unavailable",
			"readiness",
			() => ({
				readiness: new WorkloadDeploymentErrorV1(
					"WORKER_RUNTIME_PROBE_FAILED",
					{
						cause: new WorkloadProbeIncompleteErrorV1(
							"readiness",
							"unavailable",
						),
					},
				),
			}),
		],
	] as const)(
		"keeps a ready route open through incomplete probes until the third in a row (%s, %s, #2046)",
		async (reason, stage, failure) => {
			const fetcher = vi.fn(async () => new Response("ok"));
			let readinessFailure: unknown;
			const failures: unknown[] = [];
			const f = fixture({
				fetch: fetcher,
				probeRuntime: async () => {
					if (readinessFailure) throw readinessFailure;
					return { core: "passed", capabilities: {} };
				},
				onProbeFailure: (event) => failures.push(event),
			});
			await f.tick(8);
			const ready = f.state;
			if (ready?.phase !== "ready") throw new Error();
			const serviceName = validateAgentWorkloadDesiredV1(
				ready.candidate.deployment,
			).service.name;
			const routeRevision = async () =>
				(await f.client.read<V1Service>("Service", serviceName))?.spec
					?.selector?.["agent-infra.agora.io/revision"];
			const open = await routeRevision();
			expect(open).not.toBe("closed");
			const failOnce = () => {
				const next = failure();
				if ("health" in next) fetcher.mockRejectedValueOnce(next.health);
				else if ("healthStatus" in next)
					fetcher.mockResolvedValueOnce(
						new Response("busy", { status: next.healthStatus }),
					);
				else readinessFailure = next.readiness;
			};

			// One incomplete probe, then a completed one, starts the run over.
			failOnce();
			await f.tick(1);
			readinessFailure = undefined;
			expect(f.state).toMatchObject({ phase: "ready", attempts: 1 });
			await f.tick(1);
			expect(f.state).toMatchObject({ phase: "ready", attempts: 0 });

			failOnce();
			await f.tick(1);
			failOnce();
			await f.tick(1);
			expect(f.state).toMatchObject({ phase: "ready", attempts: 2 });
			expect(await routeRevision()).toBe(open);

			failOnce();
			await f.tick(1);
			expect(f.state?.phase).toBe("observing");
			expect(await routeRevision()).toBe("closed");
			expect(failures).toHaveLength(4);
			expect(failures[0]).toEqual({
				agentId: "agent-a",
				workloadRevision: ready.revision,
				stage,
				reason,
			});
		},
	);
	it("closes a ready route at once when the probe answers unhealthy (#2046)", async () => {
		const fetcher = vi.fn(async () => new Response("ok"));
		const failures: unknown[] = [];
		const f = fixture({
			fetch: fetcher,
			onProbeFailure: (event) => failures.push(event),
		});
		await f.tick(8);
		if (f.state?.phase !== "ready") throw new Error();
		// 非 5xx 的异常应答不是暂时性故障，仍立即关闭路由。
		fetcher.mockResolvedValueOnce(new Response("down", { status: 404 }));

		await f.tick(1);

		expect(f.state).toMatchObject({ phase: "observing", attempts: 0 });
		expect(failures).toEqual([
			expect.objectContaining({ stage: "health", reason: "response" }),
		]);
	});
	it("retries one transient health timeout for Session delivery (#2208)", async () => {
		const health = vi
			.fn<NonNullable<WorkloadRuntimeOptionsV1["fetch"]>>()
			.mockRejectedValueOnce(
				new DOMException("probe timed out", "TimeoutError"),
			)
			.mockResolvedValue(new Response("ok"));
		const f = fixture({ fetch: health });
		await f.tick(8);
		if (!f.state) throw new Error("Expected ready state");
		const runtime = createWorkloadRuntimeV1(f.options);
		const deployment = validateAgentWorkloadDesiredV1(
			f.state.candidate.deployment,
		);
		expect(
			await runtime.observeSession(f.state, {
				agentId: f.state.agentId,
				sessionId: "session-a",
				sessionGeneration: 1,
				resourceFence: f.state.fence,
				workloadRevision: deployment.workloadRevision,
				imageDigest: deployment.imageDigest,
			}),
		).toBe("healthy");
		expect(health.mock.calls.length).toBeGreaterThanOrEqual(2);
	});
	it("keeps a core-compatible candidate available when optional capability probing has no valid result", async () => {
		const f = fixture({
			probeRuntime: async () => ({
				core: "passed",
				capabilities: { attachments: "unavailable" },
			}),
		});
		await f.tick(8);
		expect(f.state?.phase).toBe("ready");
		expect(Object.values(f.state?.capabilities ?? {})).toEqual([
			false,
			false,
			false,
			false,
			false,
		]);
	});
	it("persists the verified Browser projection with its current Sandbox binding", async () => {
		const imageDigest = `sha256:${"a".repeat(64)}`;
		const browserDeclaration: BrowserCapabilityDeclarationV1 = {
			schemaVersion: 1,
			capabilityVersion: 1,
			operations: ["navigate", "observe"],
			policy: {
				allowedOrigins: ["https://example.test/"],
				maxContexts: 1,
				maxTabs: 1,
				maxPages: 1,
				maxViewportWidth: 1280,
				maxViewportHeight: 720,
				maxConcurrentActions: 1,
				maxDownloads: 0,
				maxDownloadBytes: 0,
				maxUploadBytes: 0,
				maxScreenshotBytes: 1024,
				maxBrowserDurationMs: 60_000,
				maxRetainedProfileBytes: 100_000,
				navigationTimeoutMs: 15_000,
				actionTimeoutMs: 5_000,
				requireSideEffectConfirmation: true,
				allowUserHandoff: false,
			},
		};
		const browserProbe: RuntimeBrowserCapabilityProbeEvidenceV1 = {
			capabilityVersion: 1,
			operations: ["navigate", "observe"],
			provenance: {
				browser: "chromium",
				chromiumVersion: "140.0.7339.0",
				playwrightVersion: "1.55.0",
				imageDigest,
			},
			conformance: {
				schemaVersion: 1,
				receiptId: "browser-receipt",
				probeVersion: "browser-probe",
				verifiedAt: new Date().toISOString(),
				manifestDigest: imageDigest,
				evidenceHash: "b".repeat(64),
				operations: ["navigate", "observe"],
			},
			binding: {
				agentId: "agent-a",
				sessionId: "session-a",
				sessionGeneration: 1,
				resourceFence: 1,
				workloadRevision: 1,
				imageDigest,
			},
		};
		const probeRuntime = vi.fn(
			async (input: {
				readonly browserBinding?: RuntimeBrowserCapabilityProbeEvidenceV1["binding"];
			}) => ({
				core: "passed" as const,
				capabilities: {
					modelSelection: false,
					attachments: false,
					resultFiles: false,
					connection: false,
					supplementaryInstruction: false,
					browser: {
						...browserProbe,
						...(input.browserBinding ? { binding: input.browserBinding } : {}),
					},
				},
			}),
		);
		const f = fixture({
			registry: workloadRegistryFixture({
				schemaVersion: 1,
				interactionMode: "platform-adapter",
				protocol: "acp",
				service: { port: 8080 },
				health: { path: "/healthz" },
				capabilities: {
					modelSelection: false,
					attachments: false,
					resultFiles: false,
					connection: false,
					supplementaryInstruction: false,
					browser: browserDeclaration,
				},
			}),
			browserBinding: ({ agentId, workloadRevision, fence, imageDigest }) => ({
				agentId,
				sessionId: "session-a",
				sessionGeneration: 1,
				resourceFence: fence,
				workloadRevision,
				imageDigest,
			}),
			probeRuntime,
		});
		await f.tick(8);
		expect(f.state?.phase).toBe("ready");
		expect(f.state?.capabilities?.browser).toMatchObject({
			status: "available",
			operations: ["navigate", "observe"],
			provenance: browserProbe.provenance,
			conformance: browserProbe.conformance,
		});
		if (!browserProbe.binding || !f.state)
			throw new Error("Missing Browser binding");
		const runtime = createWorkloadRuntimeV1(f.options);
		const sessionA = { ...browserProbe.binding, sessionId: "session-a" };
		const sessionB = { ...browserProbe.binding, sessionId: "session-b" };
		await expect(runtime.observeSession(f.state, sessionA)).resolves.toBe(
			"healthy",
		);
		await expect(runtime.observeSession(f.state, sessionB)).resolves.toBe(
			"healthy",
		);
		expect(
			probeRuntime.mock.calls
				.slice(-2)
				.map(([input]) => input.browserBinding?.sessionId),
		).toEqual(["session-a", "session-b"]);
	});
	it("uses RuntimeHost Fake HTTP capabilities and persists only the declared intersection across Worker restarts", async () => {
		const directory = await mkdtemp(join(tmpdir(), "workload-runtime-"));
		try {
			const host = await RuntimeHost.open({
				store: await FileRuntimeStore.open(join(directory, "host.json")),
				driver: await FakeRuntimeDriver.open(join(directory, "driver.json")),
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			});
			const app = createRuntimeHostApp({
				host,
				serviceToken: "synthetic-service-proof",
				verifyGrant: verificationForRuntimeGrant,
			});
			const f = fixture({
				fetch: (async (url, init) =>
					app.request(String(url), init)) as typeof fetch,
				async probeRuntime({ agentId, workloadRevision, baseUrl }) {
					const binding = {
						agentId,
						actorId: "worker-a",
						channelId: "web",
						conversationId: "probe",
						executionId: `probe-${workloadRevision}`,
						turnId: "probe",
						sessionGeneration: 1,
						traceId: "trace-a",
					};
					const response = await app.request(
						`${baseUrl}/internal/runtime/v1/capabilities`,
						{
							method: "POST",
							headers: {
								authorization: "Bearer synthetic-service-proof",
								"content-type": "application/json",
							},
							body: JSON.stringify({
								schemaVersion: 1,
								...binding,
								requestId: "probe-a",
								deliveryFence: 1,
								grant: runtimeGrantFixture(binding, ["capabilities.read"]),
							}),
						},
					);
					expect(response.status).toBe(200);
					const capabilities = RuntimeCapabilitiesResponseV1Schema.parse(
						await response.json(),
					).capabilities;
					return {
						core: "passed",
						capabilities: {
							...capabilities,
							skills: [
								{
									schemaVersion: 1 as const,
									name: "workspace-summary",
									version: "1.0.0",
									manifestSha256: "a".repeat(64),
									packageDigest: "b".repeat(64),
									readOnly: true as const,
								},
							],
						},
					};
				},
			});
			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			expect(f.state?.capabilities).toMatchObject({
				modelSelection: true,
				attachments: true,
				connection: false,
				resultFiles: false,
				skills: [{ name: "workspace-summary", packageDigest: "b".repeat(64) }],
			});
			expect(
				[...f.resources.values()].filter(
					(resource) => resource.kind === "Ingress",
				),
			).toHaveLength(0);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	it("closes and cleans a candidate whose Runtime core probe fails", async () => {
		const f = fixture({
			probeRuntime: async () => ({ core: "failed", capabilities: {} }),
		});
		await f.tick(10);
		expect(f.state?.phase).toBe("failed");
		expect(f.resources.size).toBe(0);
	});
	it("removes delayed resource writes even after creation failure was persisted", async () => {
		const f = fixture({
			probeRuntime: async () => ({ core: "failed", capabilities: {} }),
		});
		await f.tick(4);
		const remnants = new Map(f.resources);
		await f.tick(6);
		expect(f.state?.phase).toBe("failed");
		expect(f.resources.size).toBe(0);
		for (const [key, object] of remnants) f.resources.set(key, object);
		await f.tick(1);
		expect(f.state?.phase).toBe("failed");
		expect(f.resources.size).toBe(0);
	});
	it("cleans the same UID after an uncommitted generation change", async () => {
		const f = fixture({
			probeRuntime: async () => ({ core: "failed", capabilities: {} }),
		});
		await f.tick(5);
		expect(f.state?.phase).toBe("cleaning");
		for (const [key, object] of f.resources) {
			if (object.kind === "StatefulSet" && object.metadata)
				f.resources.set(key, {
					...object,
					metadata: { ...object.metadata, generation: 2 },
				});
		}
		await f.tick(1);
		expect(f.state?.phase).toBe("failed");
		expect(f.resources.size).toBe(0);
	});
	it("does not clean a replacement UID or a newer resource revision", async () => {
		for (const metadata of [
			{ uid: "replacement" },
			{ labels: { "agent-infra.agora.io/revision": "2" } },
		]) {
			const f = fixture({
				probeRuntime: async () => ({ core: "failed", capabilities: {} }),
			});
			await f.tick(5);
			for (const [key, object] of f.resources) {
				if (object.kind === "StatefulSet" && object.metadata)
					f.resources.set(key, {
						...object,
						metadata: {
							...object.metadata,
							...metadata,
							labels: { ...object.metadata.labels, ...metadata.labels },
						},
					});
			}
			await f.tick(1);
			expect(f.state?.phase).toBe("cleaning");
			expect(
				[...f.resources.values()].some(
					(object) => object.kind === "StatefulSet",
				),
			).toBe(true);
		}
	});
	it("uses a fixed origin and disables redirects for image-declared health paths", async () => {
		const fetcher = vi.fn(async () => new Response("", { status: 404 }));
		const probe = vi.fn(async () => ({
			core: "passed" as const,
			capabilities: {},
		}));
		const f = fixture({ fetch: fetcher, probeRuntime: probe });
		await f.tick(5);
		expect(fetcher).toHaveBeenCalledWith(
			expect.stringMatching(
				/^http:\/\/agent-[a-f0-9]+-probe\.workload-test\.svc:8080\/healthz$/,
			),
			expect.objectContaining({
				redirect: "error",
				signal: expect.any(AbortSignal),
			}),
		);
		expect(probe).not.toHaveBeenCalled();
		expect(f.state?.phase).toBe("cleaning");
	});
});

it.each([
	"unavailable",
	"changed-source",
	"unavailable-supply",
	"changed-supply",
] as const)(
	"preserves the real original control resolver after Connection %s",
	async (change) => {
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "key",
			privateKey: keys.privateKey,
		};
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			consumerId: "consumer-a",
			audience: "resource-a",
			egressProfile: { ref: "egress-a", revision: "r1" },
		};
		const approval = {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "deployment-a", revision: "r1" },
		};
		const snapshot = createRuntimeConnectionConsumerSnapshotV1(
			profile,
			approval,
		);
		const policy = {
			...workloadTestPolicy,
			connectionConsumerSnapshot: snapshot,
			connectionInstallationRevision: '["approved-export","r1"]',
			runtimeAuth: {
				workerId: signing.workerId,
				grantIssuer: signing.issuer,
				grantKeyId: signing.keyId,
				grantPublicKey: keys.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				serviceTokenSecret: { name: "transport", key: "token" },
			},
		};
		const f = fixture({ policy });
		await f.tick(8);
		const ready = f.state;
		if (!ready?.identity || !ready.verified)
			throw Error("Expected ready fixture");
		const nextApproval = {
			...approval,
			source: { ...approval.source, revision: "r2" },
		};
		const updated = {
			...f.options,
			policy: {
				...policy,
				connectionConsumerSnapshot:
					change === "unavailable"
						? null
						: change === "changed-source"
							? createRuntimeConnectionConsumerSnapshotV1(profile, nextApproval)
							: snapshot,
				connectionInstallationRevision:
					change === "unavailable-supply" || change === "unavailable"
						? null
						: change === "changed-supply"
							? '["approved-export","r2"]'
							: policy.connectionInstallationRevision,
			},
		};
		const runtime = createWorkloadRuntimeV1(updated);
		await expect(runtime.observeVerifiedControl(ready)).resolves.toBe(
			"healthy",
		);
		const resolver = createProductionConversationRuntimeResolverV2({
			workload: updated,
			signing,
			serviceToken: "synthetic-transport",
			...(change === "changed-source"
				? {
						connectionConsumerProfile: profile,
						connectionConsumerApproval: nextApproval,
					}
				: {}),
		});
		const writes = f.writes.length;
		await expect(
			resolver({
				agentId: ready.agentId,
				workload: ready,
				signal: new AbortController().signal,
				purpose: "control",
				command: "turn.stop",
			}),
		).resolves.toMatchObject({ baseUrl: expect.stringContaining("-probe") });
		await expect(
			resolver({
				agentId: ready.agentId,
				workload: { ...ready, identity: { uid: "other", generation: 1 } },
				signal: new AbortController().signal,
				purpose: "control",
				command: "turn.stop",
			}),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
		expect(f.writes.length).toBe(writes);
		await expect(runtime.observe(ready)).resolves.not.toBe("healthy");
		await expect(runtime.promote(ready)).rejects.toThrow();
	},
);

describe("full-key execution capacity", () => {
	const policy = {
		...workloadTestPolicy,
		resourceProfileRef: "executor-small-v1",
		codexSessionExecutor: {
			resources: {
				requests: { cpu: "250m", memory: "256Mi" },
				limits: { cpu: "1", memory: "512Mi" },
			},
			tmpSizeLimit: "128Mi",
			placement: { architecture: "amd64" as const },
		},
	};
	const capacity = {
		schemaVersion: 1 as const,
		imageDigest: `sha256:${"a".repeat(64)}`,
		resourceProfileRef: policy.resourceProfileRef,
		resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		conformanceEvidenceHash: "c".repeat(64),
		maximumConcurrentExecutions: 1,
	};

	it("selects exactly one six-field measured approval for the original OpenCode image", () => {
		const binding = {
			templateId: "opencode",
			driver: "acp",
			protocol: "anthropic-messages-v1",
			transport: "paseo-sdk-pod",
			imageDigest: capacity.imageDigest,
		} as const;
		const weighted = {
			...capacity,
			resourceProfileRef: openCodeCompanionResourceProfileRefV1(
				policy.resourceProfileRef,
			),
		};
		const split = { policy, executionCapacityProfiles: [weighted] };
		expect(parseWorkloadExecutionCapacityV1(weighted)).toEqual(weighted);
		expect(Object.keys(weighted).sort()).toEqual(Object.keys(capacity).sort());
		expect(
			resolveWorkloadExecutionCapacityV1(split, capacity.imageDigest, binding),
		).toEqual(weighted);
		expect(
			resolveWorkloadExecutionCapacityV1(split, capacity.imageDigest),
		).toBeUndefined();
		expect(
			resolveWorkloadExecutionCapacityV1(split, capacity.imageDigest, {
				...binding,
				transport: undefined,
			}),
		).toBeUndefined();
		expect(
			resolveWorkloadExecutionCapacityV1(split, capacity.imageDigest, {
				...binding,
				imageDigest: "sha256:" + "b".repeat(64),
			}),
		).toBeUndefined();
		expect(() =>
			resolveWorkloadExecutionCapacityV1(
				{ policy, executionCapacityProfiles: [weighted, capacity] },
				capacity.imageDigest,
				binding,
			),
		).toThrow(/ambiguous/);
	});
	it("promotes a measured OpenCode profile and keeps it through a persisted Workload read", async () => {
		const original = standardModelConfiguration();
		assert(original.source.kind === "standard" && original.modelConfiguration);
		const configuration = decodeAgentConfigurationRecordV3({
			...original,
			schemaVersion: 3,
			source: { ...original.source, templateId: "opencode" },
			modelConfiguration: {
				...original.modelConfiguration,
				options: original.modelConfiguration.options.map(
					({ credential: _, ...option }) => option,
				),
			},
		});
		const binding = {
			templateId: "opencode",
			imageDigest: capacity.imageDigest,
			driver: "acp",
			protocol: "anthropic-messages-v1",
			transport: "paseo-sdk-pod",
		} as const;
		const weighted = {
			...capacity,
			resourceProfileRef: openCodeCompanionResourceProfileRefV1(
				policy.resourceProfileRef,
			),
		};
		const catalog = catalogFixture();
		catalog.endpoints = catalog.endpoints.map((e) => ({
			...e,
			protocol: binding.protocol,
			authentication: "api-key",
		}));
		const f = fixture(
			{
				policy,
				templateModelBindings: [binding],
				runtimeModelVersion: 4,
				modelCatalog: createFakeModelCatalogAdapterV1(catalog),
				executionCapacityProfiles: [weighted],
			},
			{ configuration },
		);
		await f.tick(8);
		f.roundTripState();
		assert(f.state?.verified);
		expect(f.state.phase).toBe("ready");
		expect(f.state.verified.executionCapacity).toEqual(weighted);
		const sessionDeployment = verifiedSessionDeploymentV1(f.state.verified);
		expect(sessionDeployment.resourceProfileRef).toBe(
			weighted.resourceProfileRef,
		);
		expect(
			verifiedSessionDeploymentV1({
				...f.state.verified,
				executionCapacity: capacity,
			}).resourceProfileRef,
		).toBe(policy.resourceProfileRef);
		expect(() =>
			verifiedSessionDeploymentV1({
				...f.state!.verified!,
				executionCapacity: {
					...weighted,
					imageDigest: "sha256:" + "b".repeat(64),
				},
			}),
		).toThrow();

		expect(
			validateAgentWorkloadDesiredV1(f.state.verified.deployment)
				.resourceProfileRef,
		).toBe(policy.resourceProfileRef);
		expect(
			validateRuntimeModelProjectionV4(f.state.verified.modelProjection)
				.standardTemplateBinding,
		).toEqual(binding);
		expect(isWorkloadExecutionCapacityCurrentV1(f.options, f.state)).toBe(true);
		expect(
			isWorkloadExecutionCapacityCurrentV1(
				{ ...f.options, executionCapacityProfiles: [capacity] },
				f.state,
			),
		).toBe(false);
	});
	it("freezes the measured Paseo binding on the named Claude Workload", async () => {
		const original = standardModelConfiguration();
		assert(original.source.kind === "standard" && original.modelConfiguration);
		const configuration = decodeAgentConfigurationRecordV3({
			...original,
			schemaVersion: 3,
			revision: 7,
			source: { ...original.source, templateId: "claude" },
			modelConfiguration: {
				...original.modelConfiguration,
				options: original.modelConfiguration.options.map(
					({ credential: _, ...option }) => option,
				),
			},
		});
		const policy = {
			...workloadTestPolicy,
			namespace: "agent-infra-preview-p2",
		};
		const binding = {
			templateId: "claude",
			driver: "claude",
			protocol: "anthropic-messages-v1",
			imageDigest: capacity.imageDigest,
		} as const;
		const browser = {
			schemaVersion: 1,
			capabilityVersion: 1,
			operations: ["navigate"],
			policy: {
				allowedOrigins: ["https://browser.example.test/"],
				maxContexts: 1,
				maxTabs: 1,
				maxPages: 1,
				maxViewportWidth: 1280,
				maxViewportHeight: 720,
				maxConcurrentActions: 1,
				maxDownloads: 0,
				maxDownloadBytes: 0,
				maxUploadBytes: 0,
				maxScreenshotBytes: 1024,
				maxBrowserDurationMs: 60_000,
				maxRetainedProfileBytes: 100_000,
				navigationTimeoutMs: 15_000,
				actionTimeoutMs: 5_000,
				requireSideEffectConfirmation: true,
				allowUserHandoff: false,
			},
		} satisfies BrowserCapabilityDeclarationV1;
		const registry = workloadRegistryFixture({
			schemaVersion: 1,
			interactionMode: "platform-adapter",
			protocol: "acp",
			service: { port: 8080 },
			health: { path: "/healthz" },
			capabilities: { attachments: true, modelSelection: true, browser },
		});
		const catalog = catalogFixture();
		catalog.endpoints = catalog.endpoints.map((e) => ({
			...e,
			protocol: binding.protocol,
			authentication: "api-key",
		}));
		const measured = {
			...capacity,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		};
		const scopedCapacity = {
			...measured,
			conformanceEvidenceHash: "d".repeat(64),
		};
		const uid = "12345678-abcd-1234-abcd-123456abcdef";
		const f = fixture(
			{
				policy,
				registry,
				client: { ...fakeKubernetesApi().client, namespace: policy.namespace },
				templateModelBindings: [binding],
				runtimeModelVersion: 4,
				modelCatalog: createFakeModelCatalogAdapterV1(catalog),
				executionCapacityProfiles: [measured],
				readStandardTemplateReleaseAuthority: async () => ({
					outcome: "found",
					authorizationRevision: "scope-a",
					configurationRevision: 8,
					source: {
						...configuration.source,
						kind: "standard",
						templateId: "claude",
					},
				}),
				claudePaseoCandidate: {
					schemaVersion: 1,
					imageRepository: "registry.example/preview/p2/agent-runtime-claude",
					target: {
						slot: "p2",
						clusterUid: uid,
						namespaceUid: uid,
						installationId: uid,
						agentId: configuration.agentId,
						configurationRevision: 8,
						templateId: "claude",
						transport: "paseo-sdk-pod",
						imageDigest: binding.imageDigest,
						browserDeclarationSha256: createHash("sha256")
							.update(JSON.stringify(browser))
							.digest("hex"),
					},
					scope: {
						schemaVersion: 1,
						namespace: policy.namespace,
						source: "b".repeat(40),
						releaseRun: 123,
						attempt: 1,
						validUntil: Date.now() + 100_000,
						userIds: ["owner-a"],
					},
					capacity: scopedCapacity,
					preflight: "fixture",
					validation: {},
				},
			},
			{ configuration },
		);
		await f.tick(8);
		f.roundTripState();
		assert(
			f.state?.verified,
			JSON.stringify({
				phase: f.state?.phase,
				failure: f.state?.lastFailure,
				code: f.state?.failureCode,
				frozen: !!f.state?.candidate.modelProjection,
			}),
		);
		expect(f.state.phase).toBe("ready");
		expect(f.state.verified.executionCapacity).toEqual(scopedCapacity);
		expect(
			validateRuntimeModelProjectionV4(f.state.verified.modelProjection)
				.standardTemplateBinding,
		).toEqual({
			...binding,
			transport: "paseo-sdk-pod",
			claudePaseoScope: claudePaseoScopeIdentityV1(
				f.options.claudePaseoCandidate!,
			),
		});
		expect(f.state.verified.configuration.revision).toBe(7);
		expect(isWorkloadExecutionCapacityCurrentV1(f.options, f.state, 8)).toBe(
			true,
		);
		expect(isWorkloadExecutionCapacityCurrentV1(f.options, f.state, 7)).toBe(
			false,
		);
		const stale = fixture(
			{
				...f.options,
				claudePaseoCandidate: {
					...f.options.claudePaseoCandidate!,
					target: {
						...f.options.claudePaseoCandidate!.target,
						configurationRevision: 7,
					},
				},
			},
			{ configuration },
		);
		await stale.tick(2);
		expect(stale.writes).toHaveLength(0);
		expect(stale.state?.candidate.modelProjection).toBeUndefined();
		const removed = { ...f.options, claudePaseoCandidate: undefined };
		expect(isWorkloadExecutionCapacityCurrentV1(removed, f.state)).toBe(false);
		const runtime = createWorkloadRuntimeV1(removed);
		expect(await runtime.deploymentBindingChanged?.(f.state)).toBe(true);
		await expect(runtime.observeVerifiedControl(f.state)).resolves.toBe(
			"healthy",
		);
		expect(
			validateRuntimeModelProjectionV4(f.state.verified.modelProjection)
				.standardTemplateBinding.transport,
		).toBe("paseo-sdk-pod");
		const originalCandidate = f.options.claudePaseoCandidate;
		assert(originalCandidate);
		const nextCandidate = {
			...originalCandidate,
			scope: {
				...originalCandidate.scope,
				attempt: originalCandidate.scope.attempt + 1,
			},
		};
		const frozen = f.state;
		let nativeReady: WorkloadReconciliationStateV1 | null = null;
		for (const phase of ["ready", "failed"] as const) {
			for (const candidate of [undefined, nextCandidate]) {
				const next = fixture(
					{ ...f.options, claudePaseoCandidate: candidate },
					{
						configuration,
						state: { ...frozen, phase },
					},
				);
				await next.tick(1);
				expect(next.state?.phase).toBe("preflight");
				expect(next.state?.verified).toEqual(frozen.verified);
				await next.tick(8);
				expect(next.state?.phase).toBe("ready");
				if (!candidate) nativeReady = next.state;
				expect(
					validateRuntimeModelProjectionV4(
						next.state?.verified?.modelProjection,
					).standardTemplateBinding,
				).toEqual(
					candidate
						? {
								...binding,
								transport: "paseo-sdk-pod",
								claudePaseoScope: claudePaseoScopeIdentityV1(candidate),
							}
						: binding,
				);
			}
		}
		const rejected = fixture(
			{ ...f.options, registry: rejectedRegistry() },
			{ configuration },
		);
		const cleanupWithoutResources = {
			createCore: createWorkloadReconciliationV1,
			createRuntime: (options: WorkloadRuntimeOptionsV1) => ({
				...createWorkloadRuntimeV1(options),
				closeRoute: async () => {},
				cleanup: async () => true,
			}),
		};
		await rejected.tick(8, true, cleanupWithoutResources);
		expect(rejected.state).toMatchObject({ phase: "failed", verified: null });
		expect(rejected.state?.candidate.modelProjection).toBeUndefined();
		const initialRevision = rejected.state?.revision;
		await rejected.tick(12, true, cleanupWithoutResources);
		expect(rejected.state?.revision).toBe(initialRevision);
		Object.assign(rejected.options, {
			registry,
			claudePaseoCandidate: nextCandidate,
		});
		expect(
			await createWorkloadRuntimeV1(
				rejected.options,
			).deploymentBindingChanged?.(rejected.state!),
		).toBe(false);
		await rejected.tick(9);
		expect(rejected.state?.phase).toBe("ready");

		assert(nativeReady);
		const native = fixture(removed, { configuration, state: nativeReady });
		expect(native.state?.phase).toBe("ready");
		Object.assign(native.options, { claudePaseoCandidate: originalCandidate });
		await native.tick(40, true, {
			createCore: createWorkloadReconciliationV1,
			createRuntime(options) {
				return {
					...createWorkloadRuntimeV1(options),
					apply: async () => "pending",
					closeRoute: async () => {},
					cleanup: async () => true,
					discardUnactivatedSecrets: async () => true,
				};
			},
		});
		expect(native.state?.phase).toBe("failed");
		expect(native.state?.attemptedDeploymentBinding).toBe(
			await createWorkloadRuntimeV1(
				native.options,
			).deploymentBindingFingerprint?.(native.state!),
		);
		Object.assign(native.options, { claudePaseoCandidate: undefined });
		expect(
			await createWorkloadRuntimeV1(native.options).deploymentBindingChanged?.(
				native.state!,
			),
		).toBe(false);
		await native.tick(9);
		expect(native.state?.phase).toBe("ready");
		expect(
			validateRuntimeModelProjectionV4(native.state?.verified?.modelProjection)
				.standardTemplateBinding,
		).toEqual(binding);
		const expired = fixture(
			{
				...f.options,
				claudePaseoCandidate: {
					...originalCandidate,
					scope: { ...originalCandidate.scope, validUntil: Date.now() - 1 },
				},
			},
			{ configuration },
		);
		await expired.tick(8, true, cleanupWithoutResources);
		expect(expired.state).toMatchObject({ phase: "failed", verified: null });
		expect(expired.state?.attemptedDeploymentBinding).toBeUndefined();
		Object.assign(expired.options, { claudePaseoCandidate: undefined });
		await expired.tick(1);
		expect(expired.state?.phase).toBe("preflight");
		await expired.tick(1);
		expect(expired.state?.phase).toBe("closing");
		expect(
			validateRuntimeModelProjectionV4(expired.state?.candidate.modelProjection)
				.standardTemplateBinding,
		).toEqual(binding);

		const deterministic = fixture(removed, {
			configuration,
			state: nativeReady,
		});
		Object.assign(deterministic.options, {
			claudePaseoCandidate: originalCandidate,
			registry: rejectedRegistry(),
		});
		await deterministic.tick(2);
		expect(deterministic.state?.phase).toBe("rejected");
		const rejectedRevision = deterministic.state?.revision;
		await deterministic.tick(12, true, {
			createCore: createWorkloadReconciliationV1,
			createRuntime: (options) => ({
				...createWorkloadRuntimeV1(options),
				observe: async () => "healthy",
				promote: async () => {},
			}),
		});
		expect(deterministic.state?.revision).toBe(rejectedRevision);
		expect(deterministic.state?.phase).toBe("rejected");
		Object.assign(deterministic.options, {
			claudePaseoCandidate: undefined,
			registry,
		});
		await deterministic.tick(9, true, {
			createCore: createWorkloadReconciliationV1,
			createRuntime: (options) => ({
				...createWorkloadRuntimeV1(options),
				closeRoute: async () => {},
				apply: async () => ({ uid: "native-recovered", generation: 1 }),
				observe: async () => "healthy",
				capabilities: async () => ({}),
				activateSecrets: async () => "active",
				promote: async () => {},
			}),
		});
		expect(deterministic.state?.phase).toBe("ready");
		expect(
			validateRuntimeModelProjectionV4(
				deterministic.state?.verified?.modelProjection,
			).standardTemplateBinding,
		).toEqual(binding);
	});

	it.each(["codex", "pi", "opencode"] as const)(
		"reconciles the ordinary %s binding after a rejected first stdio installation is withdrawn",
		async (provider) => {
			const original = standardModelConfiguration();
			assert(
				original.source.kind === "standard" && original.modelConfiguration,
			);
			const policy = {
				...codexAgentReadinessBoundary.policy,
				namespace: "agent-infra-preview-p2",
			};
			const binding = {
				templateId: provider,
				driver: provider === "opencode" ? "acp" : provider,
				protocol:
					provider === "codex"
						? "openai-responses-v1"
						: "anthropic-messages-v1",
				imageDigest: capacity.imageDigest,
			} as const;
			const configuration = decodeAgentConfigurationRecordV3({
				...original,
				schemaVersion: 3,
				revision: 7,
				source: {
					...original.source,
					templateId: provider,
					imageDigest: binding.imageDigest,
				},
				modelConfiguration: {
					...original.modelConfiguration,
					options: original.modelConfiguration.options.map(
						({ credential: _, ...option }) => option,
					),
				},
			});
			const capacityProfile = {
				resourceProfileRef: policy.resourceProfileRef,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			};
			const approvalTime = Date.now();
			const { previewCandidateAdoptionFixtureV1 } = await import(
				"./preview-candidate-adoption.fixture.js"
			);
			const release = await previewCandidateAdoptionFixtureV1({
				agentId: configuration.agentId,
				runtimeRevision: configuration.revision,
				imageDigest: binding.imageDigest,
				stdioProvider: provider,
				time: approvalTime,
				validUntil: approvalTime + 60_000,
				capacityProfile,
			});
			assert(release.stdio);
			const catalog = catalogFixture();
			catalog.endpoints = catalog.endpoints.map((endpoint) => ({
				...endpoint,
				protocol: binding.protocol,
				authentication: provider === "codex" ? "bearer" : "api-key",
			}));
			const f = fixture(
				{
					...codexAgentReadinessBoundary,
					policy,
					client: {
						...fakeKubernetesApi().client,
						namespace: policy.namespace,
					},
					templateModelBindings: [binding],
					runtimeModelVersion: 4,
					modelCatalog: createFakeModelCatalogAdapterV1(catalog),
					executionCapacityProfiles: [{ ...capacity, ...capacityProfile }],
					readStandardTemplateReleaseAuthority: async () => ({
						outcome: "found",
						authorizationRevision: "scope-a",
						configurationRevision: 8,
						runtimeRevision: configuration.revision,
						source: configuration.source,
					}),
					paseoStdioCandidate: release.stdio,
				},
				{ configuration },
			);
			const registry = f.options.registry;
			Object.assign(f.options, { registry: rejectedRegistry() });
			const cleanup = {
				createCore: createWorkloadReconciliationV1,
				createRuntime: (options: WorkloadRuntimeOptionsV1) => ({
					...createWorkloadRuntimeV1(options),
					closeRoute: async () => {},
					cleanup: async () => true,
				}),
			};
			await f.tick(8, true, cleanup);
			expect(f.state).toMatchObject({ phase: "failed", verified: null });
			expect(f.state?.attemptedDeploymentBinding).toMatch(/^[a-f0-9]{64}$/u);
			const rejectedRevision = f.state?.revision;
			await f.tick(12, true, cleanup);
			expect(f.state?.revision).toBe(rejectedRevision);
			Object.assign(f.options, { paseoStdioCandidate: undefined, registry });
			await f.tick(1);
			expect(f.state?.phase).toBe("preflight");
			expect(f.state?.revision).toBe((rejectedRevision ?? 0) + 1);
			await f.tick(8);
			expect(f.state?.phase).toBe("ready");
			expect(
				validateRuntimeModelProjectionV4(f.state?.verified?.modelProjection)
					.standardTemplateBinding,
			).toEqual(binding);
		},
	);

	it("persists approved SDK ACS and retained Native ECI capacity with Agent ECI and Session ACS", async () => {
		const acsPolicy = {
			...workloadTestPolicy,
			sessionRuntimePlacement: {
				architecture: "amd64",
				compute: "acs",
			} as const,
		};
		const eciCapacity = {
			...capacity,
			resourceProfileRef: workloadTestPolicy.resourceProfileRef,
			resourceConfigurationHash:
				workloadResourceConfigurationHashV1(workloadTestPolicy),
		};
		const acsCapacity = {
			...eciCapacity,
			imageDigest: `sha256:${"b".repeat(64)}`,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(acsPolicy),
		};
		const native = {
			templateId: "codex",
			imageDigest: eciCapacity.imageDigest,
			driver: "codex",
			protocol: "openai-responses-v1",
		} as const;
		const sdk = {
			...native,
			imageDigest: acsCapacity.imageDigest,
			transport: "paseo-sdk-pod",
		} as const;
		const original = standardModelConfiguration();
		assert(original.source.kind === "standard" && original.modelConfiguration);
		const catalog = catalogFixture();
		catalog.endpoints = catalog.endpoints.map((endpoint) => ({
			...endpoint,
			authentication: "bearer",
		}));
		const run = async (
			binding: typeof native | typeof sdk,
			bindings = [native, sdk],
			profiles = [eciCapacity, acsCapacity],
		) => {
			const worker = fixture(
				{
					...codexAgentReadinessBoundary,
					policy: { ...codexAgentReadinessBoundary.policy, ...acsPolicy },
					runtimeModelVersion: 4,
					templateModelBindings: bindings,
					modelCatalog: createFakeModelCatalogAdapterV1(catalog),
					executionCapacityProfiles: profiles,
				},
				{
					configuration: decodeAgentConfigurationRecordV3({
						...original,
						schemaVersion: 3,
						source: {
							...original.source,
							templateId: binding.templateId,
							imageDigest: binding.imageDigest,
						},
						modelConfiguration: {
							...original.modelConfiguration,
							options: original.modelConfiguration?.options.map(
								({ credential: _, ...option }) => option,
							),
						},
					}),
				},
			);
			await worker.tick(8);
			worker.roundTripState();
			expect(worker.state?.phase).toBe("ready");
			return worker.state?.verified?.executionCapacity;
		};
		expect(await run(native)).toEqual(eciCapacity);
		expect(await run(sdk)).toEqual(acsCapacity);
		expect(await run(native, [native])).toBeUndefined();
		expect(
			await run(
				native,
				[native, sdk],
				[{ ...acsCapacity, imageDigest: native.imageDigest }],
			),
		).toBeUndefined();
		expect(
			await run(
				sdk,
				[native, sdk],
				[{ ...eciCapacity, imageDigest: sdk.imageDigest }],
			),
		).toBeUndefined();
	});

	it("retains the exact full key through candidate and verified JSON persistence", async () => {
		const f = fixture({ policy, executionCapacityProfiles: [capacity] });
		await f.tick(2);
		f.roundTripState();
		expect(f.state?.candidate.executionCapacity).toEqual(capacity);
		expect(f.state?.verified).toBeNull();
		await f.tick(6);
		f.roundTripState();
		expect(f.state?.phase).toBe("ready");
		expect(f.state?.verified?.executionCapacity).toEqual(capacity);
		if (!f.state) throw Error("Expected persisted Workload");
		expect(isWorkloadExecutionCapacityCurrentV1(f.options, f.state)).toBe(true);

		for (const profiles of [
			[],
			[{ ...capacity, imageDigest: `sha256:${"b".repeat(64)}` }],
			[{ ...capacity, resourceProfileRef: "another-profile" }],
			[{ ...capacity, resourceConfigurationHash: "d".repeat(64) }],
		])
			expect(
				isWorkloadExecutionCapacityCurrentV1(
					{ policy, executionCapacityProfiles: profiles },
					f.state,
				),
			).toBe(false);
	});

	it.each([
		["image drift", [{ ...capacity, imageDigest: `sha256:${"b".repeat(64)}` }]],
		["profile drift", [{ ...capacity, resourceProfileRef: "another-profile" }]],
		[
			"control-only hash",
			[
				{
					...capacity,
					resourceConfigurationHash: workloadResourceConfigurationHashV1({
						...policy,
						codexSessionExecutor: undefined,
					}),
				},
			],
		],
		["zero profiles", []],
	] as const)(
		"does not persist or authorize capacity with %s",
		async (_name, profiles) => {
			const f = fixture({ policy, executionCapacityProfiles: profiles });
			await f.tick(2);
			f.roundTripState();
			expect(f.state?.candidate.executionCapacity).toBeUndefined();
			await f.tick(6);
			f.roundTripState();
			expect(f.state?.phase).toBe("ready");
			expect(f.state?.verified?.executionCapacity).toBeUndefined();
			if (!f.state) throw Error("Expected persisted Workload");
			expect(isWorkloadExecutionCapacityCurrentV1(f.options, f.state)).toBe(
				false,
			);
		},
	);

	it("rejects multiple exact profiles before applying a candidate", async () => {
		const f = fixture({
			policy,
			executionCapacityProfiles: [capacity, capacity],
		});
		expect(() =>
			resolveWorkloadExecutionCapacityV1(f.options, capacity.imageDigest),
		).toThrow("ambiguous");
		expect(
			sessionRecoveryConversationAdmissionsV1({
				...f.options,
				templateModelBindings: [
					{
						templateId: "codex",
						imageDigest: capacity.imageDigest,
						driver: "codex",
						protocol: "openai-responses-v1",
					},
				],
			}),
		).toEqual({ defaults: [], scoped: {} });
		await f.tick(4);
		expect(f.state?.phase).toBe("failed");
		expect(f.state?.candidate.executionCapacity).toBeUndefined();
		expect(f.state?.verified?.executionCapacity).toBeUndefined();
		expect(f.writes).toHaveLength(0);
	});
});

it("persists exact capacity and binds readiness to fence/image while preserving original controls after capacity withdrawal", async () => {
	const keys = generateKeyPairSync("ed25519");
	const signing = {
		workerId: "worker-a",
		issuer: "platform",
		keyId: "key",
		privateKey: keys.privateKey,
	};
	const policy = {
		...workloadTestPolicy,
		runtimeAuth: {
			workerId: signing.workerId,
			grantIssuer: signing.issuer,
			grantKeyId: signing.keyId,
			grantPublicKey: keys.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			serviceTokenSecret: { name: "transport", key: "token" },
		},
	};
	const capacity = {
		schemaVersion: 1 as const,
		imageDigest: `sha256:${"a".repeat(64)}`,
		resourceProfileRef: policy.resourceProfileRef,
		resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		conformanceEvidenceHash: "c".repeat(64),
		maximumConcurrentExecutions: 2,
	};
	const probeRuntime = vi.fn(async () => ({
		core: "passed" as "passed" | "failed",
		capabilities: {},
	}));
	const f = fixture({
		policy,
		executionCapacityProfiles: [capacity],
		probeRuntime,
	});
	await f.tick(8);
	const ready = f.state;
	if (ready?.phase !== "ready") throw Error("Expected ready fixture");
	expect(ready.verified?.executionCapacity).toEqual(capacity);
	expect(probeRuntime).toHaveBeenCalledWith(
		expect.objectContaining({
			fence: ready.fence,
			imageDigest: capacity.imageDigest,
		}),
	);
	expect(isWorkloadExecutionCapacityCurrentV1(f.options, ready)).toBe(true);
	expect(() =>
		resolveWorkloadExecutionCapacityV1(
			{ policy, executionCapacityProfiles: [capacity, capacity] },
			capacity.imageDigest,
		),
	).toThrow("ambiguous");
	expect(
		resolveWorkloadExecutionCapacityV1(
			{
				policy: {
					...policy,
					resources: {
						...policy.resources,
						limits: { cpu: "1", memory: "256Mi" },
					},
				},
				executionCapacityProfiles: [capacity],
			},
			capacity.imageDigest,
		),
	).toBeUndefined();
	const resolver = createProductionConversationRuntimeResolverV2({
		workload: f.options,
		signing,
		serviceToken: "synthetic-transport",
	});
	const request = {
		agentId: ready.agentId,
		workload: ready,
		signal: new AbortController().signal,
		purpose: "business" as const,
		command: "turn.submit" as const,
	};
	expect((await resolver(request)).baseUrl).not.toContain("-probe");
	// Agent-level routes keep the deployment transport token (#1466).
	expect((await resolver(request)).serviceToken).toBe("synthetic-transport");
	await expect(
		resolver({ ...request, agentId: "other" }),
	).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
	await expect(
		resolver({
			...request,
			workload: { ...ready, identity: { uid: "other", generation: 1 } },
		}),
	).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
	Object.assign(f.options, { executionCapacityProfiles: [] });
	await expect(resolver(request)).rejects.toMatchObject({
		code: "RUNTIME_WORKLOAD_UNAVAILABLE",
	});
	expect(
		(await resolver({ ...request, purpose: "control", command: "turn.stop" }))
			.baseUrl,
	).toContain("-probe");
	f.setConfiguration(configurationFixture({ revision: 2 }));
	for (const phase of ["preflight", "closing", "applying"]) {
		await f.tick(1);
		const upgrading = f.state;
		if (!upgrading) throw Error("Expected upgrading fixture");
		expect(upgrading.phase).toBe(phase);
		const control = {
			...request,
			workload: upgrading,
			purpose: "control" as const,
			command: "turn.stop" as const,
		};
		const writes = f.writes.length;
		expect(
			(
				await resolver(control).catch((error) => {
					throw new Error(`Control rejected in ${phase}`, { cause: error });
				})
			).baseUrl,
		).toContain("-probe");
		expect(f.writes).toHaveLength(writes);
		await expect(
			resolver({ ...request, workload: upgrading }),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		await expect(
			resolver({
				...control,
				workload: {
					...upgrading,
					identity: { uid: "replacement", generation: 1 },
				},
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
	}
	const upgrading = f.state;
	if (!upgrading?.verified) throw Error("Expected verified fixture");
	const control = {
		...request,
		workload: upgrading,
		purpose: "control" as const,
		command: "session.status" as const,
	};
	for (const invalid of [
		{ ...upgrading, verified: null },
		{
			...upgrading,
			identity: { uid: upgrading.identity?.uid ?? "missing", generation: 99 },
		},
		{ ...upgrading, verifiedRevision: 99 },
		{
			...upgrading,
			verified: {
				...upgrading.verified,
				configuration: {
					...upgrading.verified.configuration,
					agentId: "foreign",
				},
			},
		},
	]) {
		await expect(
			resolver({ ...control, workload: invalid }),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
	}
	const routeKey = `Service/${workloadResourceNameV1(ready.agentId)}`;
	const service = f.resources.get(routeKey) as V1Service;
	if (!service) throw Error("Missing business Service");
	const unsafeService: V1Service = {
		...service,
		spec: { ...service.spec, selector: { foreign: "pod" } },
	};
	f.resources.set(routeKey, unsafeService);
	await expect(resolver(control)).rejects.toMatchObject({
		code: "RUNTIME_WORKLOAD_UNAVAILABLE",
	});
	f.resources.set(routeKey, service);
	probeRuntime.mockResolvedValue({ core: "failed", capabilities: {} });
	await expect(
		resolver({
			...request,
			workload: f.state,
			purpose: "control",
			command: "session.status",
		}),
	).rejects.toMatchObject({
		code: "RUNTIME_WORKLOAD_UNAVAILABLE",
	});
});

it("routes a ready Session after configuration re-verification advances only the Workload revision (#1480)", async () => {
	const keys = generateKeyPairSync("ed25519");
	const signing = {
		workerId: "worker-a",
		issuer: "platform",
		keyId: "key",
		privateKey: keys.privateKey,
	};
	const f = fixture({
		policy: {
			...workloadTestPolicy,
			runtimeAuth: {
				workerId: signing.workerId,
				grantIssuer: signing.issuer,
				grantKeyId: signing.keyId,
				grantPublicKey: keys.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				serviceTokenSecret: { name: "transport", key: "token" },
			},
		},
	});
	await f.tick(8);
	f.setConfiguration(configurationFixture({ revision: 2 }));
	await f.tick(12);
	const ready = f.state;
	if (ready?.phase !== "ready") throw Error("Expected re-verified fixture");
	const deployment = validateAgentWorkloadDesiredV1(ready.candidate.deployment);
	// The Workload revision diverges from the lifecycle revision once a
	// configuration change is re-verified.
	expect(deployment.workloadRevision).not.toBe(ready.sourceLifecycleRevision);
	const sandboxId = "00000000-0000-4000-8000-000000001480";
	const sandbox = {
		schemaVersion: 1 as const,
		sandboxId,
		sessionId: "conversation-1480",
		agentId: ready.agentId,
		principal: { kind: "user" as const, id: "actor-a" },
		channelId: "web",
		generation: 1,
		resourceName: `sandbox-${sandboxId}`,
		workspaceScope: sandboxId,
	};
	const labels = { ...sessionSandboxLabelsV1(sandbox) };
	const live = await f.client.create<V1Service>({
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name: sandbox.resourceName,
			namespace: f.options.policy.namespace,
			labels,
			annotations: {
				...sessionSandboxIdentityAnnotationsV1(sandbox),
				"agent-infra.agora.io/managed": "session-sandbox-v1",
				"agent-infra.agora.io/fence": "1",
			},
		},
		spec: {
			type: "ClusterIP",
			selector: labels,
			ports: [
				{
					name: "runtime",
					port: deployment.service.port,
					targetPort: deployment.service.port,
				},
			],
		},
	});
	const resolver = createProductionConversationRuntimeResolverV2({
		workload: f.options,
		signing,
		serviceToken: "synthetic-transport",
	});
	const route = (workloadRevision: number) =>
		resolver({
			agentId: ready.agentId,
			conversationId: sandbox.sessionId,
			sessionGeneration: 1,
			workload: ready,
			signal: new AbortController().signal,
			purpose: "business",
			command: "session.status",
			sandboxResource: {
				sandbox,
				resourceFence: 1,
				desiredState: "running",
				status: "ready",
				policy: {
					namespace: f.options.policy.namespace,
					resourceConfigurationHash: workloadResourceConfigurationHashV1(
						f.options.policy,
					),
					configurationRevision: ready.sourceConfigurationRevision,
					workloadRevision,
					managementFence: 1,
					imageDigest: deployment.imageDigest,
				},
				observation: {
					status: "ready",
					resources: [
						{
							kind: "Service",
							namespace: f.options.policy.namespace,
							name: sandbox.resourceName,
							uid: live.metadata?.uid ?? "",
							resourceVersion: live.metadata?.resourceVersion ?? "",
						},
					],
				},
			},
		});
	await expect(route(deployment.workloadRevision)).resolves.toMatchObject({
		baseUrl: `http://${sandbox.resourceName}.${f.options.policy.namespace}.svc:${deployment.service.port}`,
	});
	// A policy bound to the lifecycle revision, or any other Workload, is stale.
	for (const stale of [
		ready.sourceLifecycleRevision,
		deployment.workloadRevision + 1,
	])
		await expect(route(stale)).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
});

it("fails closed when a production conversation has no current SessionSandbox allocation", async () => {
	const keys = generateKeyPairSync("ed25519");
	const signing = {
		workerId: "worker-a",
		issuer: "platform",
		keyId: "key",
		privateKey: keys.privateKey,
	};
	const f = fixture({
		policy: {
			...workloadTestPolicy,
			runtimeAuth: {
				workerId: signing.workerId,
				grantIssuer: signing.issuer,
				grantKeyId: signing.keyId,
				grantPublicKey: keys.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				serviceTokenSecret: { name: "transport", key: "token" },
			},
		},
	});
	await f.tick(8);
	const ready = f.state;
	if (!ready) throw Error("Expected ready fixture");
	const resolver = createProductionConversationRuntimeResolverV2({
		workload: f.options,
		signing,
		serviceToken: "synthetic-transport",
	});
	await expect(
		resolver({
			agentId: ready.agentId,
			conversationId: "conversation-missing",
			actorId: "actor-missing",
			channelId: "web",
			principal: { kind: "user", id: "actor-missing" },
			sessionGeneration: 1,
			deliveryFence: 1,
			workload: ready,
			signal: new AbortController().signal,
			purpose: "control",
			command: "session.status",
		}),
	).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
});

it.each(["unchanged", "uid", "selector", "port", "fence"] as const)(
	"routes stopped SessionSandbox control only through its verified source Service (%s)",
	async (drift) => {
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "key",
			privateKey: keys.privateKey,
		};
		const f = fixture({
			policy: {
				...workloadTestPolicy,
				runtimeAuth: {
					workerId: signing.workerId,
					grantIssuer: signing.issuer,
					grantKeyId: signing.keyId,
					grantPublicKey: keys.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
					serviceTokenSecret: { name: "transport", key: "token" },
				},
			},
		});
		await f.tick(8);
		const ready = f.state;
		if (!ready?.verified?.deployment) throw Error("Expected verified fixture");
		const verifiedDeployment = validateAgentWorkloadDesiredV1(
			ready.verified.deployment,
		);
		const sandboxId = "00000000-0000-4000-8000-000000000001";
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId,
			sessionId: "conversation-source",
			agentId: ready.agentId,
			principal: { kind: "user" as const, id: "actor-source" },
			channelId: "web",
			generation: 1,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
		};
		const sourcePolicy = {
			namespace: f.options.policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.options.policy,
			),
			configurationRevision: ready.verified.configuration.revision,
			workloadRevision: verifiedDeployment.workloadRevision,
			managementFence: 1,
			imageDigest: verifiedDeployment.imageDigest,
		};
		const sourceKinds = [
			"Pod",
			"Service",
			"ServiceAccount",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"StatefulSet",
		] as const;
		const sourceResources = sourceKinds.map((kind) => ({
			kind,
			namespace: sourcePolicy.namespace,
			name: sandbox.resourceName,
			uid: `${kind}-source`,
			resourceVersion: "7",
			...(kind === "Pod" ? { controllerUid: "StatefulSet-source" } : {}),
		}));
		const sourceLabels = { ...sessionSandboxLabelsV1(sandbox) };
		const liveService = await f.client.create<V1Service>({
			apiVersion: "v1",
			kind: "Service",
			metadata: {
				name: sandbox.resourceName,
				namespace: sourcePolicy.namespace,
				labels: sourceLabels,
				annotations: {
					...sessionSandboxIdentityAnnotationsV1(sandbox),
					"agent-infra.agora.io/managed": "session-sandbox-v1",
					"agent-infra.agora.io/fence": "1",
				},
			},
			spec: {
				type: "ClusterIP",
				selector: sourceLabels,
				ports: [
					{
						name: "runtime",
						port: verifiedDeployment.service.port,
						targetPort: verifiedDeployment.service.port,
					},
				],
			},
		});
		const serviceReceipt = sourceResources.find(
			(resource) => resource.kind === "Service",
		);
		if (!serviceReceipt || !liveService.metadata?.uid)
			throw Error("Missing Service fixture");
		serviceReceipt.uid =
			drift === "uid" ? "replaced-source-uid" : liveService.metadata.uid;
		if (drift === "selector" && liveService.spec)
			liveService.spec.selector = {
				...sourceLabels,
				"agent-infra.agora.io/session-ref": "session-another",
			};
		if (drift === "port" && liveService.spec?.ports?.[0])
			liveService.spec.ports[0].targetPort = 9090;
		if (drift === "fence" && liveService.metadata.annotations)
			liveService.metadata.annotations["agent-infra.agora.io/fence"] = "2";
		if (drift !== "unchanged" && drift !== "uid")
			await f.client.replace(liveService);
		const sandboxResource: SessionSandboxRuntimeStateV1 = {
			sandbox,
			resourceFence: 2,
			desiredState: "stopped",
			status: "stopped",
			policy: sourcePolicy,
			observation: {
				status: "ready",
				resources: sourceResources,
			},
			controlSource: {
				sandbox,
				resourceFence: 1,
				policy: sourcePolicy,
				observation: {
					status: "ready",
					resources: sourceResources,
				},
				deployment: verifiedDeployment,
			},
		};
		const resolver = createProductionConversationRuntimeResolverV2({
			workload: f.options,
			signing,
			serviceToken: "synthetic-transport",
		});
		const resolution = resolver({
			agentId: ready.agentId,
			conversationId: sandbox.sessionId,
			sessionGeneration: sandbox.generation,
			workload: null,
			sandboxResource,
			signal: new AbortController().signal,
			purpose: "control",
			command: "session.status",
		});
		if (drift !== "unchanged") {
			await expect(resolution).rejects.toMatchObject({
				code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			});
			return;
		}
		await expect(resolution).resolves.toMatchObject({
			baseUrl: `http://${sandbox.resourceName}.${sourcePolicy.namespace}.svc:${verifiedDeployment.service.port}`,
			// The source Sandbox's own token, not the deployment token (#1466).
			serviceToken: sessionSandboxServiceTokenV1(
				"synthetic-transport",
				sourcePolicy.namespace,
				sandboxId,
			),
		});
	},
);

it.each([false, true])(
	"routes a ready Session with its own token and original capacity after compute adoption=%s",
	async (computeAdopted) => {
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "key",
			privateKey: keys.privateKey,
		};
		const f = fixture({
			policy: {
				...workloadTestPolicy,
				runtimeAuth: {
					workerId: signing.workerId,
					grantIssuer: signing.issuer,
					grantKeyId: signing.keyId,
					grantPublicKey: keys.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
					serviceTokenSecret: { name: "transport", key: "token" },
				},
			},
		});
		await f.tick(8);
		const ready = f.state;
		if (ready?.phase !== "ready") throw Error("Expected ready fixture");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.candidate.deployment,
		);
		const originalPolicy = { ...f.options.policy };
		const oldCapacity = {
			schemaVersion: 1 as const,
			imageDigest: deployment.imageDigest,
			resourceProfileRef: originalPolicy.resourceProfileRef,
			resourceConfigurationHash:
				workloadResourceConfigurationHashV1(originalPolicy),
			conformanceEvidenceHash: "c".repeat(64),
			maximumConcurrentExecutions: 2,
		};
		const nextPolicy = {
			...originalPolicy,
			sessionRuntimePlacement: {
				architecture: "amd64" as const,
				compute: "acs" as const,
			},
		};
		const newCapacity = {
			...oldCapacity,
			resourceConfigurationHash:
				workloadResourceConfigurationHashV1(nextPolicy),
			conformanceEvidenceHash: "d".repeat(64),
		};
		if (computeAdopted) {
			Object.assign(f.options, {
				policy: nextPolicy,
				executionCapacityProfiles: [oldCapacity, newCapacity],
			});
			if (!ready.verified) throw new Error("missing verified candidate");
			Object.assign(ready.verified, { executionCapacity: newCapacity });
		}
		const resolver = createProductionConversationRuntimeResolverV2({
			workload: f.options,
			signing,
			serviceToken: "synthetic-transport",
		});
		const route = async (sandboxId: string) => {
			const sandbox = {
				schemaVersion: 1 as const,
				sandboxId,
				sessionId: `conversation-${sandboxId}`,
				agentId: ready.agentId,
				principal: { kind: "user" as const, id: "actor-a" },
				channelId: "web",
				generation: 1,
				resourceName: `sandbox-${sandboxId}`,
				workspaceScope: sandboxId,
			};
			const labels = { ...sessionSandboxLabelsV1(sandbox) };
			const live = await f.client.create<V1Service>({
				apiVersion: "v1",
				kind: "Service",
				metadata: {
					name: sandbox.resourceName,
					namespace: f.options.policy.namespace,
					labels,
					annotations: {
						...sessionSandboxIdentityAnnotationsV1(sandbox),
						"agent-infra.agora.io/managed": "session-sandbox-v1",
						"agent-infra.agora.io/fence": "1",
					},
				},
				spec: {
					type: "ClusterIP",
					selector: labels,
					ports: [
						{
							name: "runtime",
							port: deployment.service.port,
							targetPort: deployment.service.port,
						},
					],
				},
			});
			const policy = {
				namespace: f.options.policy.namespace,
				resourceConfigurationHash:
					workloadResourceConfigurationHashV1(originalPolicy),
				configurationRevision: ready.sourceConfigurationRevision,
				workloadRevision: ready.sourceLifecycleRevision,
				managementFence: 1,
				imageDigest: deployment.imageDigest,
			};
			return resolver({
				agentId: ready.agentId,
				conversationId: sandbox.sessionId,
				sessionGeneration: 1,
				workload: ready,
				signal: new AbortController().signal,
				purpose: "business",
				command: computeAdopted ? "turn.submit" : "session.status",
				sandboxResource: {
					sandbox,
					resourceFence: 1,
					desiredState: "running",
					status: "ready",
					policy,
					observation: {
						status: "ready",
						resources: [
							{
								kind: "Service",
								namespace: policy.namespace,
								name: sandbox.resourceName,
								uid: live.metadata?.uid ?? "",
								resourceVersion: live.metadata?.resourceVersion ?? "",
							},
						],
					},
				},
			});
		};
		const a = await route("00000000-0000-4000-8000-00000000000a");
		const b = await route("00000000-0000-4000-8000-00000000000b");
		expect(a.serviceToken).toBe(
			sessionSandboxServiceTokenV1(
				"synthetic-transport",
				f.options.policy.namespace,
				"00000000-0000-4000-8000-00000000000a",
			),
		);
		expect(
			new Set([a.serviceToken, b.serviceToken, "synthetic-transport"]).size,
		).toBe(3);
		if (computeAdopted) {
			Object.assign(f.options, {
				executionCapacityProfiles: [
					{ ...oldCapacity, maximumConcurrentExecutions: 1 },
					newCapacity,
				],
			});
			await expect(
				route("00000000-0000-4000-8000-00000000000f"),
			).rejects.toThrow();
			Object.assign(f.options, {
				executionCapacityProfiles: [
					oldCapacity,
					{ ...newCapacity, conformanceEvidenceHash: "e".repeat(64) },
				],
			});
			await expect(
				route("00000000-0000-4000-8000-000000000010"),
			).rejects.toThrow();
			Object.assign(f.options, { executionCapacityProfiles: [newCapacity] });
			await expect(
				route("00000000-0000-4000-8000-00000000000c"),
			).rejects.toThrow();
			Object.assign(f.options, {
				executionCapacityProfiles: [oldCapacity, oldCapacity, newCapacity],
			});
			await expect(
				route("00000000-0000-4000-8000-00000000000d"),
			).rejects.toThrow();
			Object.assign(f.options, {
				executionCapacityProfiles: [oldCapacity, newCapacity],
				policy: {
					...nextPolicy,
					resources: {
						...nextPolicy.resources,
						limits: { cpu: "19", memory: "19Gi" },
					},
				},
			});
			await expect(
				route("00000000-0000-4000-8000-00000000000e"),
			).rejects.toThrow();
		}
	},
);

it.each([
	["predates the managed label", "legacy"],
	["carries a foreign managed label", "foreign"],
	["has an extra selector key", "extra"],
] as const)(
	"routes a ready Session whose Service %s only when the marker is absent (#2691)",
	async (_name, variant) => {
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "key",
			privateKey: keys.privateKey,
		};
		const f = fixture({
			policy: {
				...workloadTestPolicy,
				runtimeAuth: {
					workerId: signing.workerId,
					grantIssuer: signing.issuer,
					grantKeyId: signing.keyId,
					grantPublicKey: keys.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
					serviceTokenSecret: { name: "transport", key: "token" },
				},
			},
		});
		await f.tick(8);
		const ready = f.state;
		if (ready?.phase !== "ready") throw Error("Expected ready fixture");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.candidate.deployment,
		);
		const resolver = createProductionConversationRuntimeResolverV2({
			workload: f.options,
			signing,
			serviceToken: "synthetic-transport",
		});
		const sandboxId = "00000000-0000-4000-8000-000000002691";
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId,
			sessionId: `conversation-${sandboxId}`,
			agentId: ready.agentId,
			principal: { kind: "user" as const, id: "actor-a" },
			channelId: "web",
			generation: 1,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
		};
		// #2684 之前的 Worker 创建的 Service 只有 managed 注解，没有同名标签和 selector 项。
		const { "agent-infra.agora.io/managed": _marker, ...legacyLabels } =
			sessionSandboxLabelsV1(sandbox);
		const labels =
			variant === "legacy"
				? legacyLabels
				: variant === "extra"
					? { ...legacyLabels, extra: "x" }
					: { ...legacyLabels, "agent-infra.agora.io/managed": "someone-else" };
		const live = await f.client.create<V1Service>({
			apiVersion: "v1",
			kind: "Service",
			metadata: {
				name: sandbox.resourceName,
				namespace: f.options.policy.namespace,
				labels,
				annotations: {
					...sessionSandboxIdentityAnnotationsV1(sandbox),
					"agent-infra.agora.io/managed": "session-sandbox-v1",
					"agent-infra.agora.io/fence": "1",
				},
			},
			spec: {
				type: "ClusterIP",
				selector: labels,
				ports: [
					{
						name: "runtime",
						port: deployment.service.port,
						targetPort: deployment.service.port,
					},
				],
			},
		});
		const policy = {
			namespace: f.options.policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.options.policy,
			),
			configurationRevision: ready.sourceConfigurationRevision,
			workloadRevision: ready.sourceLifecycleRevision,
			managementFence: 1,
			imageDigest: deployment.imageDigest,
		};
		const route = resolver({
			agentId: ready.agentId,
			conversationId: sandbox.sessionId,
			sessionGeneration: 1,
			workload: ready,
			signal: new AbortController().signal,
			purpose: "business",
			command: "session.status",
			sandboxResource: {
				sandbox,
				resourceFence: 1,
				desiredState: "running",
				status: "ready",
				policy,
				observation: {
					status: "ready",
					resources: [
						{
							kind: "Service",
							namespace: policy.namespace,
							name: sandbox.resourceName,
							uid: live.metadata?.uid ?? "",
							resourceVersion: live.metadata?.resourceVersion ?? "",
						},
					],
				},
			},
		});
		if (variant === "legacy")
			expect((await route).serviceToken).toBe(
				sessionSandboxServiceTokenV1(
					"synthetic-transport",
					f.options.policy.namespace,
					sandboxId,
				),
			);
		else await expect(route).rejects.toThrow();
	},
);

it("preserves cancellation and only reopens a closing verified route", async () => {
	const keys = generateKeyPairSync("ed25519");
	const signing = {
		workerId: "worker-a",
		issuer: "platform",
		keyId: "key",
		privateKey: keys.privateKey,
	};
	const f = fixture({
		policy: {
			...workloadTestPolicy,
			runtimeAuth: {
				workerId: signing.workerId,
				grantIssuer: signing.issuer,
				grantKeyId: signing.keyId,
				grantPublicKey: keys.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				serviceTokenSecret: { name: "transport", key: "token" },
			},
		},
	});
	await f.tick(8);
	const ready = f.state;
	if (!ready?.identity || !ready.verified)
		throw Error("Expected ready fixture");
	const runtime = createWorkloadRuntimeV1(f.options);
	await expect(runtime.observeVerifiedControl(ready)).resolves.toBe("healthy");
	await expect(
		runtime.observeVerifiedControl({ ...ready, phase: "preflight" }),
	).resolves.toBe("healthy");
	await expect(
		runtime.observeVerifiedControl({ ...ready, phase: "closing" }),
	).resolves.toBe("healthy");
	await expect(
		runtime.observeVerifiedControl({ ...ready, phase: "applying" }),
	).resolves.toBe("drifted");

	const resolver = createProductionConversationRuntimeResolverV2({
		workload: f.options,
		signing,
		serviceToken: "synthetic-transport",
	});
	const controller = new AbortController();
	controller.abort();
	await expect(
		resolver({
			agentId: ready.agentId,
			workload: ready,
			signal: controller.signal,
			purpose: "business",
			command: "turn.submit",
		}),
	).rejects.toMatchObject({ name: "AbortError" });
});

it.each([
	"current",
	"unconfigured",
	"supply-ref",
	"supply-revision",
	"supply-missing",
	"consumer-source",
	"consumer",
	"pod-uid",
	"pod-receipt",
	"pod-ready",
	"pod-read",
	"pod-agent",
	"pod-session",
	"principal-id",
	"principal-kind",
	"principal-missing",
] as const)(
	"revalidates selected Session Connection installation before business routing (%s)",
	async (change) => {
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "route-installation",
			privateKey: keys.privateKey,
		};
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			consumerId: "platform-consumer",
			audience: "connection-resource",
			egressProfile: { ref: "egress-approved", revision: "r1" },
		};
		const approval = {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "approved-deployment", revision: "r2" },
		};
		const snapshot = createRuntimeConnectionConsumerSnapshotV1(
			profile,
			approval,
		);
		const f = fixture({
			policy: {
				...workloadTestPolicy,
				codexContainerBoundaryEnabled: true,
				connectionConsumerSnapshot:
					change === "unconfigured" ? undefined : snapshot,
				connectionInstallationRevision:
					change === "unconfigured" ? undefined : '["approved-export","r2"]',
				runtimeAuth: {
					workerId: signing.workerId,
					grantIssuer: signing.issuer,
					grantKeyId: signing.keyId,
					grantPublicKey: keys.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
					serviceTokenSecret: { name: "transport", key: "token" },
				},
			},
		});
		await f.tick(8);
		const ready = f.state;
		if (!ready?.verified?.deployment) throw new Error("Expected ready fixture");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.verified.deployment,
		);
		const sandboxId = "00000000-0000-4000-8000-000000000014";
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId,
			sessionId: "conversation-selected",
			agentId: ready.agentId,
			principal: { kind: "user" as const, id: "actor-selected" },
			channelId: "web",
			generation: 1,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
		};
		const policy = {
			namespace: f.options.policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.options.policy,
			),
			configurationRevision: ready.sourceConfigurationRevision,
			workloadRevision: ready.sourceLifecycleRevision,
			managementFence: 1,
			imageDigest: deployment.imageDigest,
		};
		const sourcePolicy = { ...f.options.policy };
		if (change === "supply-ref")
			sourcePolicy.connectionInstallationRevision = '["previous-export","r2"]';
		if (change === "supply-revision")
			sourcePolicy.connectionInstallationRevision = '["approved-export","r1"]';
		if (change === "supply-missing")
			sourcePolicy.connectionInstallationRevision = undefined;
		if (change === "consumer-source")
			sourcePolicy.connectionConsumerSnapshot =
				createRuntimeConnectionConsumerSnapshotV1(profile, {
					...approval,
					source: { ...approval.source, revision: "r1" },
				});
		if (change === "consumer") {
			const previousProfile = { ...profile, consumerId: "previous-consumer" };
			sourcePolicy.connectionConsumerSnapshot =
				createRuntimeConnectionConsumerSnapshotV1(previousProfile, {
					...approval,
					configFingerprint:
						connectionConsumerProfileFingerprintV1(previousProfile),
				});
		}
		// Session Sandboxes accept only a keyless V4 projection (#1466).
		const modelProjection = sessionSandboxModelProjectionFixture({
			agentId: ready.agentId,
			configurationRevision: deployment.configRevision,
			imageDigest: deployment.imageDigest,
		});
		Object.assign(f.options, {
			templateModelBindings: [
				sessionSandboxTemplateBindingFixture(deployment.imageDigest),
			],
		});
		const readyV4 = {
			...ready,
			candidate: { ...ready.candidate, modelProjection },
			verified: { ...ready.verified, modelProjection },
		};
		const receive = createProductionSessionSandboxReceiverV1(
			{ ...f.options, policy: sourcePolicy },
			{ serviceToken: "synthetic-transport" },
		);
		const claim: SessionSandboxReconciliationClaimV1 = {
			schemaVersion: 1,
			operation: "conversation.sandbox.reconcile.v1",
			execution: null,
			itemId: "selected-session-intent",
			leaseOwner: signing.workerId,
			deliveryFence: 1,
			resourceFence: 3,
			resourceStatus: "applying",
			desiredState: "running",
			authorization: null,
			purpose: "prepare",
			drainComputeAllowed: false,
			lifecycle: null,
			sandbox,
			policy,
			deployment,
			modelProjection,
			previousObservation: null,
		};
		await receive(claim, new AbortController().signal);
		const pod = await f.client.read<V1Pod>("Pod", sandbox.resourceName);
		if (!pod?.metadata || !pod.spec) throw new Error("Expected Session Pod");
		const environment = pod.spec.containers.find(
			({ name }) => name === "runtime",
		)?.env;
		const scope = `${sandbox.agentId}:${sandbox.sessionId}`;
		expect(environment).toContainEqual({
			name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE",
			value: scope,
		});
		const reference = environment?.find(
			({ name }) =>
				name === "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION",
		)?.valueFrom?.secretKeyRef;
		assert(reference?.name);
		const attestation = await f.client.read<V1Secret>("Secret", reference.name);
		expect(attestation?.data?.[reference.key]).toBe(
			Buffer.from(
				containerBoundaryAttestationV1(
					sessionSandboxServiceTokenV1(
						"synthetic-transport",
						policy.namespace,
						sandbox.sandboxId,
					),
					scope,
				),
			).toString("base64"),
		);
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		await f.client.replace(pod);
		const observation = await receive(claim, new AbortController().signal);
		if (observation.status !== "ready")
			throw new Error("Expected ready Session receipt");
		const stored: SessionSandboxRuntimeStateV1 = {
			sandbox,
			resourceFence: claim.resourceFence,
			desiredState: "running",
			status: "ready",
			policy,
			observation:
				change === "pod-receipt"
					? {
							...observation,
							resources: observation.resources.filter(
								(resource) => resource.kind !== "Pod",
							),
						}
					: observation,
		};
		if (change === "pod-uid") {
			pod.metadata.uid = "replaced-session-pod";
			f.seed(pod);
		}

		if (change === "pod-ready") {
			pod.status.conditions = [{ type: "Ready", status: "False" }];
			f.seed(pod);
		}
		if (["pod-agent", "pod-session"].includes(change)) {
			const other = {
				...sandbox,
				...(change === "pod-agent" ? { agentId: "agent-other" } : {}),
				...(change === "pod-session"
					? { sessionId: "conversation-other" }
					: {}),
			};
			pod.metadata.labels = { ...sessionSandboxLabelsV1(other) };
			pod.metadata.annotations = {
				...pod.metadata.annotations,
				...sessionSandboxIdentityAnnotationsV1(other),
			};
			f.seed(pod);
		}
		const read = f.client.read.bind(f.client);
		if (change === "pod-read")
			vi.spyOn(f.client, "read").mockImplementation(async (kind, name) => {
				if (kind === "Pod" && name === sandbox.resourceName)
					throw new WorkloadKubernetesError("unavailable");
				return read(kind, name);
			});
		const resolver = createProductionConversationRuntimeResolverV2({
			workload: f.options,
			signing,
			serviceToken: "synthetic-transport",
			...(change === "unconfigured"
				? {}
				: {
						connectionConsumerProfile: profile,
						connectionConsumerApproval: approval,
					}),
		});
		const request = {
			agentId: ready.agentId,
			conversationId: sandbox.sessionId,
			principal:
				change === "principal-missing"
					? undefined
					: change === "principal-kind"
						? { ...sandbox.principal, kind: "application" as const }
						: change === "principal-id"
							? { ...sandbox.principal, id: "actor-other" }
							: sandbox.principal,
			actorId: sandbox.principal.id,
			channelId: sandbox.channelId,
			sessionGeneration: sandbox.generation,
			workload: readyV4,
			sandboxResource: stored,
			signal: new AbortController().signal,
		};
		const persisted = structuredClone(stored);
		const writes = f.writes.length;
		const resolution = resolver({
			...request,
			purpose: "business",
			command: "turn.supplement",
		});
		if (change === "current" || change === "unconfigured")
			await expect(resolution).resolves.toMatchObject({
				baseUrl: `http://${sandbox.resourceName}.${policy.namespace}.svc:${deployment.service.port}`,
			});
		else
			await expect(resolution).rejects.toMatchObject({
				code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			});
		await expect(
			resolver({ ...request, purpose: "control", command: "session.status" }),
		).resolves.toMatchObject({
			baseUrl: `http://${sandbox.resourceName}.${policy.namespace}.svc:${deployment.service.port}`,
		});
		expect(f.writes).toHaveLength(writes);
		expect(stored).toEqual(persisted);
	},
);

it("reuses signed readiness only inside each ready reconciliation promotion", async () => {
	const probeRuntime = vi.fn<WorkloadRuntimeOptionsV1["probeRuntime"]>(
		async () => ({ core: "passed", capabilities: {} }),
	);
	const health = vi.fn(async () => new Response("ok"));
	const f = fixture({ probeRuntime, fetch: health });
	await f.tick(8);
	expect(f.state?.phase).toBe("ready");
	const pod = [...f.resources.values()].find(
		(resource) => resource.kind === "Pod",
	);
	if (!pod?.metadata) throw new Error("Fixture Pod is missing");
	pod.metadata.resourceVersion = "ready-pod-version";
	probeRuntime.mockClear();
	health.mockClear();

	await f.tick(1);
	expect(probeRuntime).toHaveBeenCalledTimes(2);
	expect(health).toHaveBeenCalledTimes(3);
	await f.tick(1);
	expect(probeRuntime).toHaveBeenCalledTimes(4);
	expect(health).toHaveBeenCalledTimes(6);
});

describe("promotion readiness reuse (#3714)", () => {
	async function ready() {
		const probeRuntime = vi.fn<WorkloadRuntimeOptionsV1["probeRuntime"]>(
			async () => ({ core: "passed", capabilities: {} }),
		);
		const health = vi.fn(async () => new Response("ok"));
		const f = fixture({ probeRuntime, fetch: health });
		await f.tick(8);
		const state = f.state;
		if (state?.phase !== "ready" || !state.identity)
			throw new Error("Fixture did not reach ready");
		const pod = f.resources.get(
			`Pod/${workloadResourceNameV1(state.agentId)}-0`,
		) as V1Pod;
		if (!pod?.metadata) throw new Error("Fixture Pod is missing");
		pod.metadata.resourceVersion = "ready-pod-version";
		const runtime = createWorkloadRuntimeV1(f.options);
		probeRuntime.mockClear();
		health.mockClear();
		return { f, state, runtime, probeRuntime, health, pod };
	}

	it.each(["promoting", "ready", "rejected"] as const)(
		"reuses the full observation only within a real %s reconciliation step (#3735)",
		async (phase) => {
			const { f, state, runtime, probeRuntime, health } = await ready();
			const inputState = { ...state, phase };

			let next: WorkloadReconciliationStateV1 | undefined;
			const core = createWorkloadReconciliationV1({
				runtime,
				store: {
					async runNext(_workerId, step) {
						const run = () =>
							step({
								state: inputState,
								configuration: inputState.candidate.configuration,
								management: f.management,
								requestId: "step-proof-request",
								traceId: "step-proof-trace",
							});
						next = await runtime.runReconciliationStep(inputState, run);
						return "advanced";
					},
				},
			});
			// Intentionally keep both the Runtime and the exact input state across ticks.
			for (let tick = 1; tick <= 2; tick++) {
				await expect(core.tick("worker-a")).resolves.toBe("advanced");
				expect(next?.phase).toBe(phase === "promoting" ? "ready" : phase);
				expect(probeRuntime).toHaveBeenCalledTimes(tick);
				expect(health).toHaveBeenCalledTimes(tick * 3);
			}
		},
	);

	it("probes once in every standalone promotion on the same runtime", async () => {
		const { state, runtime, probeRuntime, health } = await ready();
		await expect(runtime.promote(state)).resolves.toBeUndefined();
		expect(probeRuntime).toHaveBeenCalledTimes(1);
		expect(health).toHaveBeenCalledTimes(2);
		await expect(runtime.promote(state)).resolves.toBeUndefined();
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		expect(health).toHaveBeenCalledTimes(4);
	});

	it("publishes the promoted managed Pod and refuses stale business route proofs after replacement", async () => {
		const { runtime, state, pod } = await ready();
		const registered = vi.fn();
		await runtime.runReconciliationStep(
			state,
			async () => {
				await runtime.observe(state);
				await runtime.promote(state);
			},
			registered,
		);
		const uid = pod.metadata?.uid;
		expect(uid).toBeTruthy();
		expect(registered).toHaveBeenCalledExactlyOnceWith(uid);
		if (!pod.metadata) throw new Error("Fixture Pod is missing");
		pod.metadata.uid = "replacement";
		await expect(runtime.observeForDrain(state, undefined, uid)).resolves.toBe(
			"drifted",
		);
		await runtime.runReconciliationStep(
			state,
			async () => {
				await runtime.observe(state);
				await runtime.promote(state);
			},
			registered,
		);
		expect(registered).toHaveBeenLastCalledWith("replacement");
	});

	it("consumes the step proof once and never carries it into another scope", async () => {
		const { state, runtime, probeRuntime, health } = await ready();
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			await runtime.promote(state);
			expect(probeRuntime).toHaveBeenCalledTimes(1);
			await runtime.promote(state);
			expect(probeRuntime).toHaveBeenCalledTimes(2);
		});
		await runtime.runReconciliationStep(state, () => runtime.promote(state));
		expect(probeRuntime).toHaveBeenCalledTimes(3);
		expect(health).toHaveBeenCalledTimes(7);
	});

	it.each(["return", "throw"] as const)(
		"invalidates inherited async work after the step callback %s",
		async (ending) => {
			const { state, runtime, probeRuntime } = await ready();
			const resume = Promise.withResolvers<void>();
			let child: Promise<void> | undefined;
			const scoped = runtime.runReconciliationStep(state, async () => {
				await runtime.observe(state);
				child = resume.promise.then(() => runtime.promote(state));
				if (ending === "throw") throw new Error("step failed");
			});
			if (ending === "throw")
				await expect(scoped).rejects.toThrow("step failed");
			else await scoped;
			resume.resolve();
			await child;
			expect(probeRuntime).toHaveBeenCalledTimes(2);
		},
	);

	it("does not publish a late observation after its step has returned", async () => {
		const { state: readyState, runtime, probeRuntime } = await ready();
		const state = { ...readyState, phase: "promoting" as const };
		await runtime.closeRoute(state);
		const entered = Promise.withResolvers<void>();
		const response =
			Promise.withResolvers<Awaited<ReturnType<typeof probeRuntime>>>();
		probeRuntime.mockImplementationOnce(() => {
			entered.resolve();
			return response.promise;
		});
		let observation: ReturnType<typeof runtime.observe> | undefined;
		await runtime.runReconciliationStep(state, async () => {
			observation = runtime.observe(state);
			await entered.promise;
		});
		response.resolve({ core: "passed", capabilities: {} });
		await expect(observation).resolves.toBe("healthy");
		await expect(runtime.capabilities(state)).rejects.toThrow();
		await runtime.runReconciliationStep(state, () => runtime.promote(state));
		expect(probeRuntime).toHaveBeenCalledTimes(2);
	});

	it("poisons overlapping observations so late success cannot replace a later failure", async () => {
		const { state: readyState, runtime, probeRuntime } = await ready();
		const state = { ...readyState, phase: "promoting" as const };
		await runtime.closeRoute(state);
		const entered = Promise.withResolvers<void>();
		const response =
			Promise.withResolvers<Awaited<ReturnType<typeof probeRuntime>>>();
		probeRuntime
			.mockImplementationOnce(() => {
				entered.resolve();
				return response.promise;
			})
			.mockResolvedValueOnce({ core: "failed", capabilities: {} });
		await runtime.runReconciliationStep(state, async () => {
			const late = runtime.observe(state);
			await entered.promise;
			await expect(runtime.observe(state)).resolves.toBe("unhealthy");
			response.resolve({ core: "passed", capabilities: {} });
			await expect(late).resolves.toBe("healthy");
			await expect(runtime.capabilities(state)).rejects.toThrow();
			await runtime.promote(state);
		});
		expect(probeRuntime).toHaveBeenCalledTimes(3);
	});

	it.each([
		"resource-version",
		"pod-uid",
		"missing-version",
		"expired",
		"clock-backward",
		"binding",
	] as const)("refreshes a step proof after %s changes", async (change) => {
		const { state, runtime, probeRuntime, health, pod } = await ready();
		let now = 100;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		try {
			await runtime.runReconciliationStep(state, async () => {
				await runtime.observe(state);
				if (!pod.metadata) throw new Error("Fixture Pod is missing");
				if (change === "resource-version")
					pod.metadata.resourceVersion = "new-version";
				if (change === "pod-uid") pod.metadata.uid = "new-pod";
				if (change === "missing-version") delete pod.metadata.resourceVersion;
				if (change === "expired") now += 5_001;
				if (change === "clock-backward") now--;
				// A non-deployment binding change still invalidates the complete snapshot.
				if (change === "binding") Object.assign(state, { attempts: 1 });
				await runtime.promote(state);
			});
			expect(probeRuntime).toHaveBeenCalledTimes(
				change === "missing-version" ? 3 : 2,
			);
			expect(health).toHaveBeenCalledTimes(3);
		} finally {
			clock.mockRestore();
		}
	});

	it("does not extend the signed timestamp after a reused observation", async () => {
		const { state, runtime, probeRuntime, health } = await ready();
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		try {
			await runtime.runReconciliationStep(state, async () => {
				await runtime.observe(state);
				health
					.mockImplementationOnce(async () => {
						now = 4_999;
						return new Response("ok");
					})
					.mockImplementationOnce(async () => {
						now = 5_001;
						return new Response("ok");
					});
				await runtime.promote(state);
			});
			expect(probeRuntime).toHaveBeenCalledTimes(2);
		} finally {
			clock.mockRestore();
		}
	});

	it("rechecks the consumed proof binding after promotion awaits", async () => {
		const { state, runtime, probeRuntime, health } = await ready();
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			health.mockImplementationOnce(async () => {
				Object.assign(state, { attempts: 1 });
				return new Response("ok");
			});
			await runtime.promote(state);
		});
		expect(probeRuntime).toHaveBeenCalledTimes(2);
	});

	it("does not create step proofs from drain observations or another Runtime", async () => {
		const { f, state, runtime, probeRuntime } = await ready();
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observeForDrain(state);
			await runtime.promote(state);
		});
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		const otherRuntime = createWorkloadRuntimeV1(f.options);
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			await otherRuntime.promote(state);
		});
		expect(probeRuntime).toHaveBeenCalledTimes(4);
	});

	it("isolates interleaved Agent steps on the same long-lived Runtime", async () => {
		const { f, state, runtime, probeRuntime, health } = await ready();
		const other = fixture(
			{},
			{ configuration: configurationFixture({ agentId: "agent-b" }) },
		);
		await other.tick(8);
		if (other.state?.phase !== "ready")
			throw new Error("Other Agent is not ready");
		for (const resource of other.resources.values()) {
			if (resource.kind === "Pod" && resource.metadata)
				resource.metadata.resourceVersion = "other-pod-version";
			f.seed(resource);
		}
		const entered = Promise.withResolvers<void>();
		const response =
			Promise.withResolvers<Awaited<ReturnType<typeof probeRuntime>>>();
		probeRuntime.mockImplementationOnce(() => {
			entered.resolve();
			return response.promise;
		});
		const first = runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			await runtime.promote(state);
		});
		await entered.promise;
		const otherState = other.state;
		await runtime.runReconciliationStep(otherState, async () => {
			await runtime.observe(otherState);
			await runtime.promote(otherState);
		});
		response.resolve({ core: "passed", capabilities: {} });
		await first;
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		expect(health).toHaveBeenCalledTimes(6);
	});

	it("invalidates a consumed proof if its step ends while promotion is awaiting health", async () => {
		const { state, runtime, probeRuntime, health } = await ready();
		const entered = Promise.withResolvers<void>();
		const response = Promise.withResolvers<Response>();
		let promoting: Promise<void> | undefined;
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			health.mockImplementationOnce(() => {
				entered.resolve();
				return response.promise;
			});
			promoting = runtime.promote(state);
			await entered.promise;
		});
		response.resolve(new Response("ok"));
		await promoting;
		expect(probeRuntime).toHaveBeenCalledTimes(2);
	});

	it("clears a prior observation on failure and consumes a failed promotion's proof", async () => {
		const { state, runtime, probeRuntime, health } = await ready();
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			health.mockResolvedValueOnce(new Response("bad", { status: 400 }));
			await expect(runtime.observe(state)).resolves.toBe("unhealthy");
			await runtime.promote(state);
		});
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			health.mockResolvedValueOnce(new Response("bad", { status: 400 }));
			await expect(runtime.promote(state)).rejects.toThrow();
			await runtime.promote({ ...state, phase: "promoting" });
		});
		expect(probeRuntime).toHaveBeenCalledTimes(4);
	});

	it("does not reuse an observing phase or a different state object", async () => {
		const { state, runtime, probeRuntime } = await ready();
		await runtime.runReconciliationStep(state, async () => {
			await runtime.observe(state);
			await runtime.promote(structuredClone(state));
		});
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		const observing = { ...state, phase: "observing" as const };
		await runtime.closeRoute(observing);
		await runtime.runReconciliationStep(observing, async () => {
			await runtime.observe(observing);
			await runtime.promote(observing);
		});
		expect(probeRuntime).toHaveBeenCalledTimes(4);
	});

	it("keeps monitor observations fresh on a long-lived runtime", async () => {
		const { state, runtime, probeRuntime, health } = await ready();
		for (let attempt = 1; attempt <= 2; attempt++) {
			await expect(runtime.observe(state)).resolves.toBe("healthy");
			await expect(runtime.promote(state)).resolves.toBeUndefined();
			expect(probeRuntime).toHaveBeenCalledTimes(attempt * 2);
			expect(health).toHaveBeenCalledTimes(attempt * 3);
		}
	});

	async function expectClosed(f: Awaited<ReturnType<typeof ready>>["f"]) {
		const service = await f.client.read<V1Service>(
			"Service",
			workloadResourceNameV1("agent-a"),
		);
		expect(service?.spec?.selector?.["agent-infra.agora.io/revision"]).toBe(
			"closed",
		);
	}

	it("rejects a replacement Pod whose fresh signed readiness fails", async () => {
		const { f, state, runtime, probeRuntime, health } = await ready();
		probeRuntime
			.mockImplementationOnce(async () => {
				const pod = [...f.resources.values()].find(
					(resource) => resource.kind === "Pod",
				);
				if (!pod?.metadata) throw new Error("Fixture Pod is missing");
				pod.metadata.uid = "replacement-pod";
				return { core: "passed", capabilities: {} };
			})
			.mockResolvedValueOnce({ core: "failed", capabilities: {} });
		await expect(runtime.promote(state)).rejects.toThrow();
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		expect(health).toHaveBeenCalledTimes(2);
		await expectClosed(f);
	});

	it("rejects a restarted container in the same Pod when fresh readiness fails", async () => {
		const { f, state, runtime, probeRuntime, health, pod } = await ready();
		const originalUid = pod.metadata?.uid;
		probeRuntime
			.mockImplementationOnce(async () => {
				if (!pod.metadata || !pod.status)
					throw new Error("Fixture Pod is missing");
				pod.metadata.resourceVersion = "restarted-pod-version";
				pod.status.containerStatuses = [
					{
						name: "agent",
						image: pod.spec?.containers[0]?.image ?? "",
						imageID: "runtime-image",
						containerID: "containerd://replacement-container",
						ready: true,
						restartCount: 1,
					},
				];
				return { core: "passed", capabilities: {} };
			})
			.mockResolvedValueOnce({ core: "failed", capabilities: {} });
		await expect(runtime.promote(state)).rejects.toThrow();
		expect(pod.metadata?.uid).toBe(originalUid);
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		expect(health).toHaveBeenCalledTimes(2);
		await expectClosed(f);
	});

	it.each([undefined, ""])(
		"probes every time when Pod resourceVersion is %j",
		async (resourceVersion) => {
			const { state, runtime, probeRuntime, health, pod } = await ready();
			if (!pod.metadata) throw new Error("Fixture Pod is missing");
			pod.metadata.resourceVersion = resourceVersion;
			await expect(runtime.promote(state)).resolves.toBeUndefined();
			expect(probeRuntime).toHaveBeenCalledTimes(2);
			expect(health).toHaveBeenCalledTimes(2);
		},
	);

	it("reprobes a changed Pod resourceVersion even without a container restart", async () => {
		const { state, runtime, probeRuntime, pod } = await ready();
		probeRuntime.mockImplementationOnce(async () => {
			if (!pod.metadata) throw new Error("Fixture Pod is missing");
			pod.metadata.resourceVersion = "updated-pod-version";
			return { core: "passed", capabilities: {} };
		});
		await expect(runtime.promote(state)).resolves.toBeUndefined();
		expect(probeRuntime).toHaveBeenCalledTimes(2);
	});

	it("reprobes when the second observation takes more than five seconds", async () => {
		const { f, state, runtime, probeRuntime, health } = await ready();
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		health
			.mockResolvedValueOnce(new Response("ok"))
			.mockImplementationOnce(async () => {
				now = 5_001;
				return new Response("ok");
			});
		probeRuntime
			.mockResolvedValueOnce({ core: "passed", capabilities: {} })
			.mockResolvedValueOnce({ core: "failed", capabilities: {} });
		try {
			await expect(runtime.promote(state)).rejects.toThrow();
			expect(probeRuntime).toHaveBeenCalledTimes(2);
			await expectClosed(f);
		} finally {
			clock.mockRestore();
		}
	});

	it("rejects failed HTTP health after a signed pass and probes on retry", async () => {
		const { f, state, runtime, probeRuntime, health } = await ready();
		health
			.mockResolvedValueOnce(new Response("ok"))
			.mockResolvedValueOnce(new Response("unhealthy", { status: 400 }));
		await expect(runtime.promote(state)).rejects.toThrow();
		expect(probeRuntime).toHaveBeenCalledTimes(1);
		expect(health).toHaveBeenCalledTimes(2);
		await expectClosed(f);
		await expect(
			runtime.promote({ ...state, phase: "promoting" }),
		).resolves.toBeUndefined();
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		expect(health).toHaveBeenCalledTimes(4);
	});

	it.each([
		"uid",
		"generation",
		"fence",
		"revision",
		"image",
		"configuration",
		"route",
	] as const)(
		"rejects changed Kubernetes %s after the first signed pass",
		async (change) => {
			const { f, state, runtime, probeRuntime } = await ready();
			probeRuntime.mockImplementationOnce(async () => {
				const workload = f.resources.get(
					`StatefulSet/${workloadResourceNameV1(state.agentId)}`,
				) as V1StatefulSet;
				const container = workload.spec?.template.spec?.containers[0];
				if (!workload.metadata || !container)
					throw new Error("Fixture Workload is missing");
				if (change === "uid") workload.metadata.uid = "replacement-workload";
				else if (change === "generation") workload.metadata.generation = 999;
				else if (change === "fence" || change === "revision") {
					const pod = f.resources.get(
						`Pod/${workloadResourceNameV1(state.agentId)}-0`,
					);
					if (!pod?.metadata?.annotations || !pod.metadata.labels)
						throw new Error("Fixture Pod is missing");
					if (change === "fence")
						pod.metadata.annotations["agent-infra.agora.io/fence"] = "999";
					else pod.metadata.labels["agent-infra.agora.io/revision"] = "999";
				} else if (change === "route") {
					const service = f.resources.get(
						`Service/${workloadResourceNameV1(state.agentId)}`,
					) as V1Service;
					if (!service.spec) throw new Error("Fixture Service is missing");
					service.spec.selector = { changed: "true" };
				} else if (change === "image")
					container.image = `example.invalid/runtime@sha256:${"b".repeat(64)}`;
				else container.env = [{ name: "CHANGED", value: "true" }];
				return { core: "passed", capabilities: {} };
			});
			await expect(runtime.promote(state)).rejects.toThrow();
			expect(probeRuntime).toHaveBeenCalledTimes(1);
			await expectClosed(f);
		},
	);

	it("rejects changed desired inputs instead of reusing a previous promotion", async () => {
		const { f, state, runtime, probeRuntime } = await ready();
		await runtime.promote(state);
		const changed = {
			...state,
			candidate: {
				...state.candidate,
				deployment: {
					...validateAgentWorkloadDesiredV1(state.candidate.deployment),
					env: { CHANGED: "true" },
				},
			},
		};
		await expect(runtime.promote(changed)).rejects.toThrow();
		expect(probeRuntime).toHaveBeenCalledTimes(1);
		await expectClosed(f);
	});
});

it.each(["passed", "failed", "missing", "timeout"] as const)(
	"runs one signed readiness across the real three-stage control preparation: %s (#3854)",
	async (readinessOutcome) => {
		const h = runtimeV4Harness("stop");
		const signing = h.options.signing;
		const probeRuntime = vi.fn<WorkloadRuntimeOptionsV1["probeRuntime"]>(
			async () => ({ core: "passed", capabilities: {} }),
		);
		const health = vi.fn(async () => new Response("ok"));
		const f = fixture(
			{
				workerId: signing.workerId,
				probeRuntime,
				fetch: health,
				policy: {
					...workloadTestPolicy,
					runtimeAuth: {
						workerId: signing.workerId,
						grantIssuer: signing.issuer,
						grantKeyId: signing.keyId,
						grantPublicKey: createPublicKey(signing.privateKey)
							.export({ type: "spki", format: "pem" })
							.toString(),
						serviceTokenSecret: { name: "transport", key: "token" },
					},
				},
			},
			{ configuration: configurationFixture({ agentId: h.claim.agentId }) },
		);
		await f.tick(8);
		const ready = f.state;
		if (ready?.phase !== "ready" || !ready.verified)
			throw new Error("Fixture is not ready");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.verified.deployment,
		);
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId: "sandbox-control",
			sessionId: h.claim.conversationId,
			agentId: h.claim.agentId,
			principal: { kind: "user" as const, id: h.claim.actorId },
			channelId: h.claim.channelId,
			generation: h.claim.sessionGeneration,
			resourceName: "sandbox-control",
			workspaceScope: "sandbox-control",
		};
		const labels = { ...sessionSandboxLabelsV1(sandbox) };
		const service = await f.client.create<V1Service>({
			apiVersion: "v1",
			kind: "Service",
			metadata: {
				name: sandbox.resourceName,
				namespace: f.options.policy.namespace,
				labels,
				annotations: {
					...sessionSandboxIdentityAnnotationsV1(sandbox),
					"agent-infra.agora.io/managed": "session-sandbox-v1",
					"agent-infra.agora.io/fence": "1",
				},
			},
			spec: {
				type: "ClusterIP",
				selector: labels,
				ports: [
					{
						name: "runtime",
						port: deployment.service.port,
						targetPort: deployment.service.port,
					},
				],
			},
		});
		Object.assign(h.state, {
			stopPending: true,
			sandboxResource: {
				sandbox,
				resourceFence: 1,
				desiredState: "running",
				status: "ready",
				policy: {
					namespace: f.options.policy.namespace,
					resourceConfigurationHash: workloadResourceConfigurationHashV1(
						f.options.policy,
					),
					configurationRevision: ready.sourceConfigurationRevision,
					workloadRevision: deployment.workloadRevision,
					managementFence: 1,
					imageDigest: deployment.imageDigest,
				},
				observation: {
					status: "ready",
					resources: [
						{
							kind: "Service",
							namespace: f.options.policy.namespace,
							name: sandbox.resourceName,
							uid: service.metadata?.uid,
							resourceVersion: service.metadata?.resourceVersion,
						},
					],
				},
			},
		});
		h.setRecord({ ...h.record(), workload: ready });
		const resolveRuntimeHost = vi.fn(
			createProductionConversationRuntimeResolverV2({
				workload: f.options,
				signing,
				serviceToken: "synthetic-transport",
			}),
		);
		const observations: Array<{ operationRef: string; durationMs: number }> =
			[];
		const runtime = createConversationRuntimeV2({
			...h.options,
			resolveRuntimeHost,
			recordDrainStage: (event) => observations.push(event),
		});
		let elapsed = 0;
		const clock = vi
			.spyOn(performance, "now")
			.mockImplementation(() => elapsed);
		probeRuntime.mockClear();
		health.mockClear();
		probeRuntime.mockImplementation(async () => {
			elapsed += 4000;
			if (readinessOutcome === "missing") return undefined as never;
			if (readinessOutcome === "timeout")
				throw new WorkloadProbeIncompleteErrorV1("readiness", "timeout");
			return { core: readinessOutcome, capabilities: {} };
		});
		try {
			const decision = await runtime.authorization.authorize({
				...h.claim,
				claim: h.claim,
			});
			if (decision.outcome !== "allowed")
				throw new Error("Fixture authorization failed");
			const dispatch = runtime.runtimeHost.dispatch(
				h.request(decision.authority.runtimeGrant),
			);
			if (readinessOutcome === "passed") await dispatch;
			else
				await expect(dispatch).rejects.toMatchObject({
					code: "RUNTIME_WORKLOAD_UNAVAILABLE",
					notSent: true,
				});
			expect({
				routes: resolveRuntimeHost.mock.calls.length,
				health: health.mock.calls.length,
				signedProbes: probeRuntime.mock.calls.length,
				prepareMs: observations
					.filter((event) => event.operationRef === "drain.prepare")
					.map((event) => event.durationMs),
			}).toEqual({ routes: 3, health: 3, signedProbes: 1, prepareMs: [4000] });
			if (readinessOutcome === "passed") {
				expect(h.fetcher).toHaveBeenCalledTimes(1);
				expect(h.sent().url).toContain("/stops");
			} else expect(h.fetcher).not.toHaveBeenCalled();
		} finally {
			clock.mockRestore();
			runtime.close();
			h.runtime.close();
		}
	},
);

// #1889：排空路由复核沿用同一进程内最近一次通过的签名 readiness。
describe("observeForDrain (#1889)", () => {
	async function ready(overrides: Partial<WorkloadRuntimeOptionsV1> = {}) {
		const probeRuntime = vi.fn<WorkloadRuntimeOptionsV1["probeRuntime"]>(
			async () => ({ core: "passed", capabilities: {} }),
		);
		const health = vi.fn(async () => new Response("ok"));
		const f = fixture({ probeRuntime, fetch: health, ...overrides });
		await f.tick(8);
		const state = f.state;
		if (state?.phase !== "ready" || !state.identity)
			throw new Error("Fixture did not reach ready");
		const readinessLedger = createWorkloadReadinessLedgerV1();
		// 监测与会话路由是两个实例，部署装配时共享同一份记录。
		const monitor = createWorkloadRuntimeV1({ ...f.options, readinessLedger });
		const drain = createWorkloadRuntimeV1({ ...f.options, readinessLedger });
		probeRuntime.mockClear();
		health.mockClear();
		return { f, state, monitor, drain, probeRuntime, health };
	}
	function pod(f: Awaited<ReturnType<typeof ready>>["f"]) {
		const found = [...f.resources.values()].find(
			(resource) => resource.kind === "Pod",
		);
		if (!found?.metadata) throw new Error("Fixture Pod is missing");
		return found.metadata;
	}

	it("reuses the monitor's passed readiness and still checks the route and health", async () => {
		const { state, monitor, drain, probeRuntime, health } = await ready();
		await expect(monitor.observe(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(1);
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(1);
		expect(health).toHaveBeenCalledTimes(3);
	});

	it("keeps control preflight route-only and leaves signed readiness to the final phase", async () => {
		const { state, drain, probeRuntime, health } = await ready();
		await expect(drain.observeVerifiedControlRoute(state)).resolves.toBe(
			"healthy",
		);
		expect(probeRuntime).not.toHaveBeenCalled();
		expect(health).toHaveBeenCalled();
		await expect(drain.observeVerifiedControl(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(1);
	});

	it("does not let control preflight hide a live route change", async () => {
		const { f, state, drain, probeRuntime } = await ready();
		const service = [...f.resources.values()].find(
			(resource) =>
				resource.kind === "Service" &&
				resource.metadata?.name?.startsWith("agent-a"),
		) as V1Service | undefined;
		if (!service?.spec) throw new Error("Fixture Service is missing");
		service.spec.selector = { changed: "true" };
		await expect(drain.observeVerifiedControlRoute(state)).resolves.toBe(
			"drifted",
		);
		expect(probeRuntime).not.toHaveBeenCalled();
	});

	it("records bounded health/readiness timing and reuse observations (#3303)", async () => {
		const observations: Array<Record<string, unknown>> = [];
		const { state, monitor, drain } = await ready({
			onProbe: (observation) => observations.push({ ...observation }),
		});
		observations.length = 0;
		await expect(monitor.observe(state)).resolves.toBe("healthy");
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(
			observations.map(({ stage, outcome }) => ({ stage, outcome })),
		).toEqual([
			{ stage: "health", outcome: "passed" },
			{ stage: "readiness", outcome: "passed" },
			{ stage: "health", outcome: "passed" },
			{ stage: "readiness", outcome: "reused" },
		]);
		for (const observation of observations) {
			expect(observation.agentId).toBe("agent-a");
			expect(observation.workloadRevision).toBe(state.revision);
			expect(observation.durationMs).toEqual(expect.any(Number));
			expect(observation.durationMs).toBeGreaterThanOrEqual(0);
		}
	});

	it("measures readiness separately from health duration", async () => {
		const observations: Array<{ stage: string; durationMs: number }> = [];
		const { state, monitor, drain, health, probeRuntime } = await ready({
			onProbe: (event) => observations.push(event),
		});
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		health.mockImplementation(async () => {
			now += 40;
			return new Response("ok");
		});
		probeRuntime.mockImplementation(async () => {
			now += 7;
			return { core: "passed", capabilities: {} };
		});
		observations.length = 0;
		try {
			await expect(monitor.observe(state)).resolves.toBe("healthy");
			await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
			expect(
				observations.map(({ stage, durationMs }) => ({ stage, durationMs })),
			).toEqual([
				{ stage: "health", durationMs: 40 },
				{ stage: "readiness", durationMs: 7 },
				{ stage: "health", durationMs: 40 },
				{ stage: "readiness", durationMs: 0 },
			]);
		} finally {
			clock.mockRestore();
		}
	});

	it("runs the full readiness without a passed record", async () => {
		const { state, drain, probeRuntime } = await ready();
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(1);
		// 完整探测通过后，本实例在有效期内沿用。
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(1);
	});

	it("runs the full readiness once the record is one monitor period old", async () => {
		const { state, monitor, drain, probeRuntime } = await ready();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			await monitor.observe(state);
			clock.mockReturnValue(now + drainReadinessMaxAgeMs - 1);
			await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
			expect(probeRuntime).toHaveBeenCalledTimes(1);
			clock.mockReturnValue(now + drainReadinessMaxAgeMs);
			await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
			expect(probeRuntime).toHaveBeenCalledTimes(2);
		} finally {
			clock.mockRestore();
		}
	});

	it("runs the full readiness when the Pod was replaced", async () => {
		const { f, state, monitor, drain, probeRuntime } = await ready();
		await monitor.observe(state);
		pod(f).uid = "replacement-pod";
		probeRuntime.mockResolvedValueOnce({ core: "failed", capabilities: {} });
		await expect(drain.observeForDrain(state)).resolves.toBe("unhealthy");
		expect(probeRuntime).toHaveBeenCalledTimes(2);
		// 未通过即清除记录，下一次仍做完整探测。
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(3);
	});

	it.each([
		["a monitor probe is pending", { attempts: 1 }],
		["the Workload is not ready", { phase: "observing" as const }],
		["the Workload revision changed", "revision"],
		["the fence changed", "fence"],
	] as const)("does not reuse the record when %s", async (_name, change) => {
		const { state, monitor, drain, probeRuntime } = await ready();
		await monitor.observe(state);
		const changed =
			change === "revision"
				? { ...state, revision: state.revision + 1 }
				: change === "fence"
					? { ...state, fence: state.fence + 1 }
					: { ...state, ...change };
		const result = await drain
			.observeForDrain(changed)
			.catch(() => "error" as const);
		// 绑定不一致时要么由完整观测重新探测，要么在探测前就因漂移拒绝；不会沿用。
		expect(probeRuntime.mock.calls.length === 2 || result !== "healthy").toBe(
			true,
		);
	});

	it("forgets the record after a failed full observation", async () => {
		const { state, monitor, drain, probeRuntime } = await ready();
		await monitor.observe(state);
		probeRuntime.mockResolvedValueOnce({ core: "failed", capabilities: {} });
		await expect(monitor.observe(state)).resolves.toBe("unhealthy");
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(3);
	});

	it.each(["completed", "overlapped"] as const)(
		"keeps a newer drain proof when an older %s step later fails",
		async (previous) => {
			const { state, monitor, drain, probeRuntime } = await ready();
			const entered = Promise.withResolvers<void>();
			const response =
				Promise.withResolvers<Awaited<ReturnType<typeof probeRuntime>>>();
			probeRuntime.mockImplementationOnce(() => {
				entered.resolve();
				return response.promise;
			});
			let late: ReturnType<typeof monitor.observe> | undefined;
			await monitor.runReconciliationStep(state, async () => {
				late = monitor.observe(state);
				await entered.promise;
				if (previous === "overlapped") await monitor.observe(state);
			});
			await monitor.runReconciliationStep(state, () => monitor.observe(state));
			const signedBeforeFailure = probeRuntime.mock.calls.length;
			response.resolve({ core: "failed", capabilities: {} });
			await expect(late).resolves.toBe("unhealthy");
			await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
			expect(probeRuntime).toHaveBeenCalledTimes(signedBeforeFailure);
		},
	);

	it("invalidates a pre-existing drain proof when observations overlap", async () => {
		const { state, monitor, drain, probeRuntime } = await ready();
		await monitor.observe(state);
		const entered = Promise.withResolvers<void>();
		const response =
			Promise.withResolvers<Awaited<ReturnType<typeof probeRuntime>>>();
		probeRuntime.mockImplementationOnce(() => {
			entered.resolve();
			return response.promise;
		});
		await monitor.runReconciliationStep(state, async () => {
			const late = monitor.observe(state);
			await entered.promise;
			await expect(monitor.observe(state)).resolves.toBe("healthy");
			response.resolve({ core: "failed", capabilities: {} });
			await expect(late).resolves.toBe("unhealthy");
		});
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(4);
	});

	it("invalidates a pre-existing drain proof after a current scoped failure", async () => {
		const { state, monitor, drain, probeRuntime } = await ready();
		await monitor.observe(state);
		probeRuntime.mockResolvedValueOnce({ core: "failed", capabilities: {} });
		await monitor.runReconciliationStep(state, async () => {
			await expect(monitor.observe(state)).resolves.toBe("unhealthy");
		});
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(3);
	});

	it("invalidates a drain proof when a current failed observation's input changed", async () => {
		const { state, monitor, drain, probeRuntime } = await ready();
		await monitor.observe(state);
		await monitor.runReconciliationStep(state, async () => {
			probeRuntime.mockImplementationOnce(async () => {
				Object.assign(state, { attempts: 1 });
				return { core: "failed", capabilities: {} };
			});
			await expect(monitor.observe(state)).resolves.toBe("unhealthy");
		});
		await expect(
			drain.observeForDrain({ ...state, attempts: 0 }),
		).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(3);
	});

	it("invalidates the previous drain proof when a step leaves an observation unfinished", async () => {
		const { state, monitor, drain, probeRuntime } = await ready();
		await monitor.observe(state);
		const entered = Promise.withResolvers<void>();
		const response =
			Promise.withResolvers<Awaited<ReturnType<typeof probeRuntime>>>();
		probeRuntime.mockImplementationOnce(() => {
			entered.resolve();
			return response.promise;
		});
		let late: ReturnType<typeof monitor.observe> | undefined;
		await monitor.runReconciliationStep(state, async () => {
			late = monitor.observe(state);
			await entered.promise;
		});
		response.resolve({ core: "failed", capabilities: {} });
		await expect(late).resolves.toBe("unhealthy");
		await expect(drain.observeForDrain(state)).resolves.toBe("healthy");
		expect(probeRuntime).toHaveBeenCalledTimes(3);
	});

	it("limits reuse to drain commands", () => {
		expect([...drainCacheableCommands].sort()).toEqual([
			"events.ack",
			"events.persist",
			"execution.renew",
		]);
	});
});

// #2885：旧 payload（source.modelProjection 为 null）的排空请求不得永远重试
describe("sandbox drain with legacy null modelProjection (#2885)", () => {
	it("排空接收器在 source.modelProjection 为 null 时不抛出 policy 错误", async () => {
		// 构造最小受信 runtimeAuth
		const keys = generateKeyPairSync("ed25519");
		const workerId = "worker-drain-test";
		const runtimeAuth = {
			workerId,
			grantIssuer: "platform",
			grantKeyId: "key-drain",
			grantPublicKey: keys.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			serviceTokenSecret: { name: "transport", key: "token" },
		};
		const f = fixture({ policy: { ...workloadTestPolicy, runtimeAuth } });
		await f.tick(8);
		const ready = f.state;
		if (!ready?.verified?.deployment) throw new Error("期望就绪 fixture");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.verified.deployment,
		);

		// 模拟旧 payload：source.modelProjection 为 null
		const sandboxId = "00000000-0000-4000-8000-00000000dead";
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId,
			sessionId: "conversation-drain-legacy",
			agentId: ready.agentId,
			principal: { kind: "user" as const, id: "actor-drain" },
			channelId: "web",
			generation: 1,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
		};
		const policy = {
			namespace: f.options.policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.options.policy,
			),
			configurationRevision: ready.sourceConfigurationRevision,
			workloadRevision: ready.sourceLifecycleRevision,
			managementFence: 1,
			imageDigest: deployment.imageDigest,
		};

		// 构造排空 lifecycle，source.modelProjection 故意为 null（旧 payload 形状）
		const lifecycle = {
			schemaVersion: 1 as const,
			authority: {
				kind: "management" as const,
				applicationId: "application-a",
				managementRevision: 1,
				managementFence: 1,
				workloadRevision: 1,
				targetDesiredState: "stopped" as const,
			},
			source: {
				sandbox,
				resourceFence: 2,
				policy,
				observation: null, // 源观测缺失，触发 observe 分支
				deployment, // 合法 deployment
				modelProjection: null, // 旧 payload 形状：projection 未保存
			},
			stopReceipt: null,
			deletionProgress: [],
		};

		const receive = createProductionSessionSandboxReceiverV1(f.options, {
			serviceToken: "synthetic-transport",
		});

		// 构造排空 claim
		const drainClaim: SessionSandboxReconciliationClaimV1 = {
			schemaVersion: 1,
			operation: "conversation.sandbox.reconcile.v1",
			execution: null,
			itemId: `conversation:sandbox:${sandbox.sessionId}:1`,
			leaseOwner: workerId,
			deliveryFence: 2,
			resourceFence: 3,
			resourceStatus: "applying",
			desiredState: "stopped",
			authorization: null,
			purpose: "drain",
			drainComputeAllowed: true,
			lifecycle,
			sandbox,
			policy, // drain 使用 source.policy
			deployment: null,
			modelProjection: null,
			previousObservation: null,
		};

		// 修复前：抛出 WorkloadKubernetesError("policy")
		// 修复后：正常返回 unknown 观测（k8s 中无资源可观测），不再无限重试
		const observation = await receive(drainClaim, new AbortController().signal);
		// 只要不再抛出 policy 错误即为修复成功
		expect(["unknown", "observed", "stopped"]).toContain(observation.status);
	});

	it("排空接收器在 source.modelProjection 非 null 时仍正常工作", async () => {
		// 确保修复不破坏有效 modelProjection 的排空路径
		const keys = generateKeyPairSync("ed25519");
		const workerId = "worker-drain-valid";
		const runtimeAuth = {
			workerId,
			grantIssuer: "platform",
			grantKeyId: "key-drain-valid",
			grantPublicKey: keys.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			serviceTokenSecret: { name: "transport", key: "token" },
		};
		const f = fixture({ policy: { ...workloadTestPolicy, runtimeAuth } });
		await f.tick(8);
		const ready = f.state;
		if (!ready?.verified?.deployment) throw new Error("期望就绪 fixture");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.verified.deployment,
		);

		const modelProjection = sessionSandboxModelProjectionFixture({
			agentId: ready.agentId,
			configurationRevision: deployment.configRevision,
			imageDigest: deployment.imageDigest,
		});
		Object.assign(f.options, {
			templateModelBindings: [
				sessionSandboxTemplateBindingFixture(deployment.imageDigest),
			],
		});

		const sandboxId = "00000000-0000-4000-8000-0000000valid";
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId,
			sessionId: "conversation-drain-valid",
			agentId: ready.agentId,
			principal: { kind: "user" as const, id: "actor-drain-valid" },
			channelId: "web",
			generation: 1,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
		};
		const policy = {
			namespace: f.options.policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.options.policy,
			),
			configurationRevision: ready.sourceConfigurationRevision,
			workloadRevision: ready.sourceLifecycleRevision,
			managementFence: 1,
			imageDigest: deployment.imageDigest,
		};

		// 有效 modelProjection 的排空 lifecycle
		const lifecycle = {
			schemaVersion: 1 as const,
			authority: {
				kind: "management" as const,
				applicationId: "application-a",
				managementRevision: 1,
				managementFence: 1,
				workloadRevision: 1,
				targetDesiredState: "stopped" as const,
			},
			source: {
				sandbox,
				resourceFence: 2,
				policy,
				observation: null,
				deployment,
				modelProjection, // 有效的 V4 projection
			},
			stopReceipt: null,
			deletionProgress: [],
		};

		const receive = createProductionSessionSandboxReceiverV1(f.options, {
			serviceToken: "synthetic-transport",
		});

		const drainClaim: SessionSandboxReconciliationClaimV1 = {
			schemaVersion: 1,
			operation: "conversation.sandbox.reconcile.v1",
			execution: null,
			itemId: `conversation:sandbox:${sandbox.sessionId}:1`,
			leaseOwner: workerId,
			deliveryFence: 2,
			resourceFence: 3,
			resourceStatus: "applying",
			desiredState: "stopped",
			authorization: null,
			purpose: "drain",
			drainComputeAllowed: true,
			lifecycle,
			sandbox,
			policy,
			deployment: null,
			modelProjection: null,
			previousObservation: null,
		};

		// 有效 projection 的排空也应正常工作
		const observation = await receive(drainClaim, new AbortController().signal);
		expect(["unknown", "observed", "stopped"]).toContain(observation.status);
	});

	it("把 #1481 之前准备的来源排空到 stopped：没有 Secret、规格是旧模板，按归属与 UID 删除并保留 PVC", async () => {
		const keys = generateKeyPairSync("ed25519");
		const workerId = "worker-drain-legacy-source";
		const runtimeAuth = {
			workerId,
			grantIssuer: "platform",
			grantKeyId: "key-drain-legacy-source",
			grantPublicKey: keys.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			serviceTokenSecret: { name: "transport", key: "token" },
		};
		const f = fixture({ policy: { ...workloadTestPolicy, runtimeAuth } });
		await f.tick(8);
		const ready = f.state;
		if (!ready?.verified?.deployment) throw new Error("期望就绪 fixture");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.verified.deployment,
		);
		Object.assign(f.client, {
			async deleteResult(object: KubernetesObject) {
				await f.client.delete(object);
				return "acknowledged" as const;
			},
		});
		const sandboxId = "00000000-0000-4000-8000-0000000legacy";
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId,
			sessionId: "conversation-drain-legacy-source",
			agentId: ready.agentId,
			principal: { kind: "user" as const, id: "actor-drain-legacy" },
			channelId: "web",
			generation: 1,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
		};
		const policy = {
			namespace: f.options.policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.options.policy,
			),
			configurationRevision: ready.sourceConfigurationRevision,
			workloadRevision: ready.sourceLifecycleRevision,
			managementFence: 1,
			imageDigest: deployment.imageDigest,
		};
		const name = sandbox.resourceName;
		const labels = { ...sessionSandboxLabelsV1(sandbox) };
		const metadata = () => ({
			namespace: policy.namespace,
			name,
			labels: { ...labels },
			annotations: {
				...sessionSandboxIdentityAnnotationsV1(sandbox),
				"agent-infra.agora.io/fence": "2",
				"agent-infra.agora.io/managed": "session-sandbox-v1",
			},
		});
		// 当时的模板：5 种资源，没有 Runtime Secret，Pod 与 NetworkPolicy 的规格与今天不同。
		const legacy: KubernetesObject[] = [
			{
				apiVersion: "v1",
				kind: "ServiceAccount",
				metadata: metadata(),
				automountServiceAccountToken: false,
			} as KubernetesObject,
			{
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				metadata: metadata(),
				spec: {
					accessModes: ["ReadWriteOnce"],
					resources: { requests: { storage: "1Gi" } },
				},
			} as KubernetesObject,
			{
				apiVersion: "networking.k8s.io/v1",
				kind: "NetworkPolicy",
				metadata: metadata(),
				spec: {
					podSelector: { matchLabels: labels },
					policyTypes: ["Ingress"],
				},
			} as KubernetesObject,
			{
				apiVersion: "v1",
				kind: "Service",
				metadata: metadata(),
				spec: {
					type: "ClusterIP",
					selector: labels,
					ports: [{ name: "runtime", port: 8080, targetPort: 8080 }],
				},
			} as KubernetesObject,
			{
				apiVersion: "v1",
				kind: "Pod",
				metadata: metadata(),
				spec: {
					serviceAccountName: name,
					containers: [{ name: "runtime", image: "runtime@sha256:old" }],
				},
			} as KubernetesObject,
		];
		const identities: SessionSandboxResourceIdentityV1[] = [];
		for (const object of legacy) {
			const created = await f.client.create(object);
			identities.push({
				kind: created.kind as SessionSandboxResourceIdentityV1["kind"],
				namespace: policy.namespace,
				name,
				uid: created.metadata?.uid ?? "",
				resourceVersion: created.metadata?.resourceVersion ?? "",
			});
		}
		// Pod 状态更新让 resourceVersion 前进，UID 不变。
		const pod = await f.client.read<V1Pod>("Pod", name);
		if (!pod) throw new Error("Missing legacy Pod");
		await f.client.replace({ ...pod, status: { phase: "Pending" } });

		const lifecycle = {
			schemaVersion: 1 as const,
			authority: {
				kind: "management" as const,
				applicationId: "application-a",
				managementRevision: 1,
				managementFence: 1,
				workloadRevision: 1,
				targetDesiredState: "stopped" as const,
			},
			source: {
				sandbox,
				resourceFence: 2,
				policy,
				observation: { status: "observed" as const, resources: identities },
				deployment,
				modelProjection: null,
			},
			stopReceipt: null,
			deletionProgress: [],
		};
		const claim: SessionSandboxReconciliationClaimV1 = {
			schemaVersion: 1,
			operation: "conversation.sandbox.reconcile.v1",
			execution: null,
			itemId: `conversation:sandbox:${sandbox.sessionId}:1`,
			leaseOwner: workerId,
			deliveryFence: 2,
			resourceFence: 3,
			resourceStatus: "unknown",
			desiredState: "stopped",
			authorization: null,
			purpose: "drain",
			drainComputeAllowed: true,
			lifecycle,
			sandbox,
			policy,
			deployment: null,
			modelProjection: null,
			previousObservation: lifecycle.source.observation,
		};
		const receive = createProductionSessionSandboxReceiverV1(f.options, {
			serviceToken: "synthetic-transport",
		});
		const progress: SessionSandboxDeletionProgressV1[] = [];
		const record = async (entry: SessionSandboxDeletionProgressV1) => {
			progress.push(entry);
			return "committed" as const;
		};

		// 第一次：Pod 的 resourceVersion 已前进，先刷新来源（#1523），不删除任何资源。
		const refreshed = await receive(
			claim,
			new AbortController().signal,
			record,
		);
		expect(refreshed.status).toBe("observed");
		expect(progress).toEqual([]);
		expect(
			refreshed.resources.find((resource) => resource.kind === "Pod"),
		).toMatchObject({ uid: identities.find((r) => r.kind === "Pod")?.uid });

		// Store 接受刷新后：按归属与 UID 删除 Pod、Service、NetworkPolicy、ServiceAccount，保留 PVC。
		const next = {
			...lifecycle,
			source: {
				...lifecycle.source,
				observation: {
					status: "observed" as const,
					resources: refreshed.resources,
				},
			},
		};
		const stopped = await receive(
			{
				...claim,
				lifecycle: next,
				previousObservation: next.source.observation,
			},
			new AbortController().signal,
			record,
		);
		expect(stopped.status).toBe("stopped");
		for (const kind of [
			"Pod",
			"Service",
			"NetworkPolicy",
			"ServiceAccount",
			"Secret",
		] as const)
			expect(await f.client.read(kind, name)).toBeNull();
		expect(
			(await f.client.read("PersistentVolumeClaim", name))?.metadata?.uid,
		).toBe(identities.find((r) => r.kind === "PersistentVolumeClaim")?.uid);

		// Core 接受这份逐资源停止证明（Store 据此写入 stopReceipt）。
		const latest = [
			...new Map(
				progress.map((entry) => [entry.resource.kind, entry]),
			).values(),
		];
		expect(
			decideSessionSandboxDrainObservationV1({
				sandbox,
				resourceFence: claim.resourceFence,
				lifecycle: { ...next, deletionProgress: latest },
				observation: stopped,
			}),
		).toMatchObject({ status: "stopped", finished: true });
	});
});

it("keeps signed snapshot authorization out of persisted desired workload", async () => {
	const configuration = configurationFixture();
	assert(configuration.source.kind === "custom");
	const snapshot = {
		snapshotId: "snapshot-a",
		name: "repo",
		digest: `sha256:${"b".repeat(64)}`,
		sizeBytes: 128,
		objectRef: "object-a",
		signedUrl:
			"https://objects.example.test/archive?signature=synthetic-private",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	};
	const boundConfiguration = {
		...configuration,
		source: {
			...configuration.source,
			workspaceSnapshots: [
				{ snapshotId: snapshot.snapshotId, name: snapshot.name },
			],
		},
	};
	const f = fixture(
		{ workspaceSnapshotResolver: async () => ({ inputs: [snapshot] }) },
		{ configuration: boundConfiguration },
	);
	await f.tick(1);
	assert(f.state);
	const candidate = await createWorkloadRuntimeV1(f.options).preflight(
		{
			configuration: boundConfiguration,
			state: f.state,
			management: f.management,
			requestId: "request-a",
			traceId: "trace-a",
		},
		f.state,
	);
	const deployment = validateAgentWorkloadDesiredV1(candidate.deployment);
	expect(deployment.workspaceSnapshots).toEqual([
		{
			snapshotId: snapshot.snapshotId,
			name: "repo",
			digest: snapshot.digest,
			sizeBytes: 128,
			objectRef: "object-a",
			mountPath: "/opt/agent/workspaces/repo",
		},
	]);
	expect(JSON.stringify(candidate)).not.toContain(snapshot.signedUrl);
	expect(JSON.stringify(candidate)).not.toContain(snapshot.expiresAt);
});

it.each([
	{ target: "running", snapshotEnabled: false },
	{ target: "retained", snapshotEnabled: true },
	{ target: "custom running", snapshotEnabled: false },
	{ target: "custom retained", snapshotEnabled: false },
])(
	"prepares a $target original Session using only signed V2 and read-only observation",
	async ({ target, snapshotEnabled }) => {
		const retained = target.endsWith("retained");
		const ownerSecrets = target.startsWith("custom");
		const { createWorkloadReadinessVerifierV2 } = await import(
			"@agent-infra/agent-runtime"
		);
		const {
			createWorkloadReadinessAuthorizationV1,
			createWorkloadRuntimeProbeV1,
		} = await import("./workload-deployment.js");
		const { createWorkspaceSnapshotResolverV1 } = await import(
			"./workspace-snapshot-resolver.js"
		);
		const h = runtimeV4Harness();
		const signing = h.options.signing;
		const publicKey = createPublicKey(signing.privateKey);
		const serviceToken = "synthetic-transport";
		const snapshot = {
			snapshotId: "snapshot-a",
			name: "repo",
			digest: `sha256:${"b".repeat(64)}`,
			sizeBytes: 128,
			objectRef: "object-a",
			objectVersion: "version-a",
		};
		const createReadUrl = vi.fn(async () => ({
			signedUrl: "https://objects.example.test/archive?signature=synthetic",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		}));
		const baseResolver = createWorkspaceSnapshotResolverV1({
			read: async () => [snapshot],
			createReadUrl,
			allowedOrigins: ["https://objects.example.test"],
			policy: {
				imageDigest: `registry.example.test/worker@sha256:${"c".repeat(64)}`,
				allowedOrigins: ["https://objects.example.test"],
				cacheSizeLimit: "2Gi",
				credentialSecretName: "snapshot-credentials",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
			},
		});
		const project = vi.fn(baseResolver.project);
		const workspaceSnapshotResolver = Object.assign(vi.fn(baseResolver), {
			project,
		});
		const pending = pendingSecretRecord({ agentId: h.claim.agentId });
		const secretStorage = secretCleanupStore(pending, { activation: true });
		const resolveOwner = vi.fn(async () => [secretStorage.record]);
		const auditOwner = vi.fn(async () => undefined);
		const decryptOwner = vi.fn(async () => ({
			outcome: "decrypted" as const,
			plaintext: new TextEncoder().encode("synthetic-owner-value"),
		}));
		const configuration = ownerSecrets
			? secretConfiguration({ agentId: h.claim.agentId })
			: configurationFixture({ agentId: h.claim.agentId });
		const archiveConfigurationSecrets = vi.fn(
			async (input: { agentId: string; configurationRevision: number }) => {
				expect(input).toEqual({
					agentId: configuration.agentId,
					configurationRevision: configuration.revision,
				});
				return configuration.secrets;
			},
		);
		assert(configuration.source.kind === "custom");
		const f = fixture(
			{
				workerId: signing.workerId,
				workspaceSnapshotResolver,
				...(ownerSecrets
					? {
							sessionOwnerSecrets: {
								resolve: resolveOwner,
								auditDecryption: auditOwner,
								archiveConfigurationSecrets,
							},
							decryptor: { decrypt: decryptOwner },
						}
					: {}),
				policy: {
					...workloadTestPolicy,
					...(!ownerSecrets && { codexContainerBoundaryEnabled: true }),
					workspaceSnapshotEgress: [
						{
							destination: {
								namespace: "agent-infra-d-ac-1107",
								podLabels: { app: "d-snapshot-storage" },
							},
							port: 9000,
						},
					],
					runtimeAuth: {
						workerId: signing.workerId,
						grantIssuer: signing.issuer,
						grantKeyId: signing.keyId,
						grantPublicKey: publicKey
							.export({ type: "spki", format: "pem" })
							.toString(),
						serviceTokenSecret: { name: "transport", key: "token" },
					},
				},
			},
			{
				...(ownerSecrets ? { secrets: cleanupSecrets(secretStorage) } : {}),
				configuration: {
					...configuration,
					source: {
						...configuration.source,
						workspaceSnapshots: snapshotEnabled
							? [{ snapshotId: snapshot.snapshotId, name: snapshot.name }]
							: [],
					},
				},
			},
		);
		await f.tick(10);
		const ready = f.state;
		assert(ready?.phase === "ready" && ready.verified);
		const deployment = validateAgentWorkloadDesiredV1(
			ready.verified.deployment,
		);
		const modelProjection = ownerSecrets
			? null
			: sessionSandboxModelProjectionFixture({
					agentId: ready.agentId,
					configurationRevision: deployment.configRevision,
					imageDigest: deployment.imageDigest,
				});
		const workloadState = {
			...ready,
			verified: { ...ready.verified, modelProjection },
		};
		const sandboxId = "00000000-0000-4000-8000-000000000014";
		if (snapshotEnabled) {
			expect(createReadUrl).toHaveBeenCalled();
			createReadUrl.mockClear();
			workspaceSnapshotResolver.mockClear();
			project.mockClear();
			const writes = f.writes.length;
			const probeRuntime = vi.fn(f.options.probeRuntime);
			await expect(
				createWorkloadRuntimeV1({
					...f.options,
					probeRuntime,
				}).observeVerifiedArchiveRoute(workloadState),
			).resolves.toBe("healthy");
			expect(workspaceSnapshotResolver).not.toHaveBeenCalled();
			expect(createReadUrl).not.toHaveBeenCalled();
			expect(probeRuntime).not.toHaveBeenCalled();
			expect(project).toHaveBeenCalledOnce();
			expect(project.mock.results[0]?.value.manifest).toBe("");
			expect(f.writes).toHaveLength(writes);
		}
		// An already retained Session can outlive the Agent Workload and its network policy.
		const api = retained ? fakeKubernetesApi() : f;
		const baseOptions = {
			...f.options,
			client: api.client,
			templateModelBindings: [
				sessionSandboxTemplateBindingFixture(deployment.imageDigest),
			],
		};
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId,
			sessionId: h.claim.conversationId,
			agentId: h.claim.agentId,
			principal: { kind: "user" as const, id: h.claim.actorId },
			channelId: h.claim.channelId,
			generation: h.claim.sessionGeneration,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
		};
		const policy = {
			namespace: f.options.policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.options.policy,
			),
			configurationRevision: ready.sourceConfigurationRevision,
			workloadRevision: deployment.workloadRevision,
			managementFence: 1,
			imageDigest: deployment.imageDigest,
		};
		const claim: SessionSandboxReconciliationClaimV1 = {
			schemaVersion: 1,
			operation: "conversation.sandbox.reconcile.v1",
			execution: null,
			itemId: "archive-original-session",
			leaseOwner: signing.workerId,
			deliveryFence: 1,
			resourceFence: 1,
			resourceStatus: "applying",
			desiredState: "running",
			authorization: null,
			purpose: "prepare",
			drainComputeAllowed: false,
			lifecycle: null,
			sandbox,
			policy,
			deployment,
			modelProjection,
			previousObservation: null,
		};
		const receive = createProductionSessionSandboxReceiverV1(baseOptions, {
			serviceToken,
		});
		const signal = new AbortController().signal;
		await receive(claim, signal);
		const pod = await api.client.read<V1Pod>("Pod", sandbox.resourceName);
		assert(pod?.metadata);
		if (!ownerSecrets) {
			const environment = pod.spec?.containers.find(
				({ name }) => name === "runtime",
			)?.env;
			const scope = `${sandbox.agentId}:${sandbox.sessionId}`;
			expect(environment).toContainEqual({
				name: "AGENT_INFRA_RUNTIME_ISOLATION_MODE",
				value: "container-boundary",
			});
			expect(environment).toContainEqual({
				name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE",
				value: scope,
			});
			const reference = environment?.find(
				({ name }) =>
					name === "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION",
			)?.valueFrom?.secretKeyRef;
			assert(reference?.name === sandbox.resourceName);
			const secret = await api.client.read<V1Secret>("Secret", reference.name);
			expect(secret?.data?.[reference.key]).toBe(
				Buffer.from(
					containerBoundaryAttestationV1(
						sessionSandboxServiceTokenV1(
							serviceToken,
							policy.namespace,
							sandbox.sandboxId,
						),
						scope,
					),
				).toString("base64"),
			);
		}
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		if (snapshotEnabled) {
			const image = pod.spec?.initContainers?.[0]?.image;
			assert(image);
			pod.status.initContainerStatuses = [
				{
					name: "workspace-snapshot-materializer",
					image,
					imageID: image,
					ready: true,
					restartCount: 0,
					state: { terminated: { exitCode: 0 } },
				},
			];
		}
		await api.client.replace(pod);
		const observation = await receive(claim, signal);
		expect(observation.status).toBe("ready");
		if (snapshotEnabled) expect(createReadUrl).toHaveBeenCalled();
		createReadUrl.mockClear();
		workspaceSnapshotResolver.mockClear();
		project.mockClear();
		if (ownerSecrets) {
			expect(resolveOwner).toHaveBeenCalled();
			expect(decryptOwner).toHaveBeenCalled();
			expect(auditOwner).toHaveBeenCalled();
		}
		resolveOwner.mockClear();
		decryptOwner.mockClear();
		auditOwner.mockClear();
		const readSecret = vi.fn();
		let ownerMetadata: "live" | "missing" | "replaced" = "live";
		const observeClient = ownerSecrets
			? {
					...api.client,
					async read<T extends KubernetesObject>(
						kind: Parameters<typeof api.client.read>[0],
						name: string,
					) {
						if (kind === "Secret") {
							readSecret(name);
							throw new Error("Archive cannot open an Owner Secret");
						}
						return api.client.read<T>(kind, name);
					},
					async readMetadata(_kind: "Secret", name: string) {
						const meta = api.resources.get(`Secret/${name}`)?.metadata;
						if (
							!meta ||
							(name === sandbox.resourceName && ownerMetadata === "missing")
						)
							return null;
						return {
							metadata: {
								...structuredClone(meta),
								...(name === sandbox.resourceName &&
								ownerMetadata === "replaced"
									? { uid: "replacement" }
									: {}),
							},
						};
					},
				}
			: api.client;
		const writes = api.writes.length;
		const transport = vi.fn<typeof fetch>(async (url, init) => {
			if (String(url).endsWith("/internal/runtime/v1/readiness"))
				return new Response(null, { status: 403 });
			expect(String(url)).toBe(
				`http://${sandbox.resourceName}.${policy.namespace}.svc:${deployment.service.port}/internal/runtime/v2/readiness`,
			);
			const { grant, ...binding } = JSON.parse(String(init?.body));
			const verify = createWorkloadReadinessVerifierV2({
				binding: {
					workerId: signing.workerId,
					agentId: ready.agentId,
					workloadRevision: deployment.workloadRevision,
					fence: 1,
					imageDigest: deployment.imageDigest,
				},
				expectedIssuer: signing.issuer,
				publicKeys: new Map([[signing.keyId, publicKey]]),
			});
			return Response.json({
				...binding,
				core: "passed",
				grantId: verify({ ...binding, grant }, signing.workerId).grantId,
			});
		});
		const resolve = createProductionConversationRuntimeResolverV2({
			workload: {
				...baseOptions,
				client: observeClient,
				probeRuntime: createWorkloadRuntimeProbeV1({
					namespace: policy.namespace,
					workerId: signing.workerId,
					fetch: transport,
					authorization: createWorkloadReadinessAuthorizationV1({
						...signing,
						now: undefined,
						serviceToken,
					}),
				}),
			},
			signing,
			serviceToken,
		});
		const resolveRuntimeHost = vi.fn(
			async (input: Parameters<typeof resolve>[0]) => {
				const before = transport.mock.calls.length;
				const target = await resolve(input);
				expect(transport.mock.calls.length - before).toBe(
					input.skipControlReadiness ? 0 : 1,
				);
				return target;
			},
		);
		Object.assign(h.claim, {
			archiveRecovery: { intentId: "archive-intent", preflightFence: 1 },
			executionStatus: "completed",
			stopPending: true,
		});
		Object.assign(h.state, {
			executionStatus: "completed",
			stopPending: true,
			sandboxResource: retained
				? {
						sandbox,
						policy,
						resourceFence: 2,
						desiredState: "stopped",
						status: "applying",
						observation,
						controlSource: {
							sandbox,
							policy,
							deployment,
							modelProjection,
							resourceFence: 1,
							observation,
						},
					}
				: {
						sandbox,
						policy,
						resourceFence: 1,
						desiredState: "running",
						status: "ready",
						observation,
					},
		});
		h.setRecord({ ...h.record(), workload: retained ? null : workloadState });
		h.fetcher.mockImplementation(async () => {
			expect(
				resolveRuntimeHost.mock.calls.map(
					([call]) => call.skipControlReadiness === true,
				),
			).toEqual([true, true, false]);
			expect(transport).toHaveBeenCalledTimes(1);
			return Response.json({
				schemaVersion: 3,
				executionId: h.claim.executionId,
				hostSessionRef: "host",
				outcome: "found",
				status: "completed",
			});
		});
		const runtime = createConversationRuntimeV2({
			...h.options,
			resolveRuntimeHost,
		});
		try {
			const authorization = await runtime.authorization.authorize({
				...h.claim,
				claim: h.claim,
			});
			assert(authorization.outcome === "allowed");
			const targetProof = vi.fn();
			await expect(
				runtime.runtimeHost.recoverOriginalStatus?.(
					{
						...h.events(authorization.authority.runtimeGrant),
						schemaVersion: 2,
					},
					signal,
					targetProof,
				),
			).resolves.toMatchObject({ outcome: "found", status: "completed" });
			expect(targetProof).toHaveBeenCalledOnce();
			expect(workspaceSnapshotResolver).not.toHaveBeenCalled();
			expect(createReadUrl).not.toHaveBeenCalled();
			if (snapshotEnabled) {
				expect(project).toHaveBeenCalled();
				expect(
					project.mock.results.every(
						(result) =>
							result.type === "return" && result.value.manifest === "",
					),
				).toBe(true);
			}
			if (ownerSecrets) {
				const first = resolveRuntimeHost.mock.calls[0]?.[0];
				assert(first);
				const signedBefore = transport.mock.calls.length;
				for (const state of ["missing", "replaced"] as const) {
					ownerMetadata = state;
					await expect(
						resolve({ ...first, skipControlReadiness: undefined }),
					).rejects.toMatchObject({
						code: "RUNTIME_WORKLOAD_UNAVAILABLE",
					});
				}
				ownerMetadata = "live";
				const live = api.resources.get(`Pod/${sandbox.resourceName}`) as V1Pod;
				const actual = live.spec?.containers[0]?.env?.find(
					(entry) => entry.name === "BOT_TOKEN",
				);
				assert(actual?.valueFrom?.secretKeyRef);
				actual.name = "REWRITTEN_KEY";
				actual.valueFrom.secretKeyRef.key = "REWRITTEN_KEY";
				await expect(
					resolve({ ...first, skipControlReadiness: undefined }),
				).rejects.toMatchObject({
					code: "RUNTIME_WORKLOAD_UNAVAILABLE",
				});
				expect(transport.mock.calls).toHaveLength(signedBefore);
				expect(readSecret).not.toHaveBeenCalled();
				expect(resolveOwner).not.toHaveBeenCalled();
				expect(decryptOwner).not.toHaveBeenCalled();
				expect(auditOwner).not.toHaveBeenCalled();
				expect(archiveConfigurationSecrets.mock.calls.length > 0).toBe(
					retained,
				);
			}
			expect(api.writes).toHaveLength(writes);
		} finally {
			runtime.close();
			h.runtime.close();
		}
	},
);

it("restores snapshot projection after runtime recreation and refreshes signing", async () => {
	const { projectWorkspaceSnapshotMaterializerV1 } = await import(
		"./workspace-snapshot-materializer.js"
	);
	const configuration = configurationFixture();
	assert(configuration.source.kind === "custom");
	let generation = 0;
	const resolver = vi.fn(async () => {
		const snapshot = {
			snapshotId: "snapshot-a",
			name: "repo",
			digest: `sha256:${"b".repeat(64)}`,
			sizeBytes: 128,
			objectRef: "object-a",
			signedUrl: `https://objects.example.test/archive?signature=${++generation}`,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		};
		return {
			inputs: [snapshot],
			projection: projectWorkspaceSnapshotMaterializerV1([snapshot], {
				imageDigest: `registry.example.test/worker@sha256:${"c".repeat(64)}`,
				allowedOrigins: ["https://objects.example.test"],
				cacheSizeLimit: "2Gi",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
				credentialSecretName: "snapshot-credentials",
			}),
		};
	});
	const f = fixture(
		{
			workspaceSnapshotResolver: resolver,
			policy: {
				...workloadTestPolicy,
				workspaceSnapshotEgress: [
					{
						destination: {
							namespace: "agent-infra-d-ac-1107",
							podLabels: { app: "d-snapshot-storage" },
						},
						port: 9000,
					},
				],
			},
		},
		{
			configuration: {
				...configuration,
				source: {
					...configuration.source,
					workspaceSnapshots: [{ snapshotId: "snapshot-a", name: "repo" }],
				},
			},
		},
	);
	await f.tick(10);
	expect(f.state?.phase).toBe("ready");
	const workloads = [...f.resources.values()].filter(
		(x) => x.kind === "StatefulSet",
	) as V1StatefulSet[];
	expect(workloads).toHaveLength(1);
	expect(workloads[0]?.spec?.template.spec?.initContainers?.[0]?.name).toBe(
		"workspace-snapshot-materializer",
	);
	expect(resolver.mock.calls.length).toBeGreaterThan(1);
	expect(JSON.stringify(f.state)).not.toContain("signature=");
	const state = f.state;
	assert(state);
	const secretName = workloads[0]?.spec?.template.spec?.volumes?.find(
		(v) => v.name === "workspace-snapshot-credentials",
	)?.secret?.secretName;
	if (!secretName) throw Error("missing snapshot secret");
	const prior = f.resources.get(`Secret/${secretName}`) as V1Secret;
	const oldManifest = prior.stringData?.["manifest.json"];
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
	try {
		await createWorkloadRuntimeV1(f.options).apply(state, false, {
			state,
			configuration: state.candidate.configuration,
			management: f.management,
			requestId: "retry",
			traceId: "retry",
		});
		const fresh = f.resources.get(`Secret/${secretName}`) as V1Secret;
		expect(fresh.stringData?.["manifest.json"]).not.toBe(oldManifest);
		const manifest = JSON.parse(fresh.stringData?.["manifest.json"] ?? "null");
		expect(Date.parse(manifest.snapshots[0].expiresAt)).toBeGreaterThan(
			Date.now(),
		);
		expect(
			(
				f.resources.get(
					`StatefulSet/${workloads[0]?.metadata?.name}`,
				) as V1StatefulSet
			).metadata?.generation,
		).toBe(workloads[0]?.metadata?.generation);
	} finally {
		clock.mockRestore();
	}
});

it.each([
	["current", async (): Promise<boolean> => true, true],
	["associated after start", async (): Promise<boolean> => false, false],
	[
		"source error",
		async (): Promise<boolean> => {
			throw new Error("source down");
		},
		false,
	],
] as const)(
	"delivers a startup shared Consumer to an Agent Workload only while its source is current: %s (#4157)",
	async (_label, current, delivered) => {
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			consumerId: "shared-platform-consumer",
			audience: "resource-a",
			egressProfile: { ref: "egress-a", revision: "r1" },
		};
		const snapshot = createRuntimeConnectionConsumerSnapshotV1(profile, {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "deployment-a", revision: "r1" },
		});
		const calls: string[] = [];
		const f = fixture({
			policy: {
				...workloadTestPolicy,
				connectionConsumerSnapshot: snapshot,
				connectionInstallationRevision: '["approved-export","r1"]',
			},
			connectionDeliveryCurrent: async (agentId: string): Promise<boolean> => {
				calls.push(agentId);
				return current();
			},
		});
		await f.tick(8);
		expect(calls.length).toBeGreaterThan(0);
		const workloadWrites = f.writes.filter((item) =>
			["Deployment", "StatefulSet"].includes(item.kind ?? ""),
		);
		expect(
			workloadWrites.some((item) =>
				JSON.stringify(item).includes("shared-platform-consumer"),
			),
		).toBe(delivered);
		expect(Boolean(f.state?.verified)).toBe(delivered);
	},
);

it.each(["failed", "stopped"] as const)(
	"recomposes the approved profile and both snapshots after a normal Owner restart of %s",
	async (phase) => {
		const { projectWorkspaceSnapshotMaterializerV1 } = await import(
			"./workspace-snapshot-materializer.js"
		);
		const base = configurationFixture();
		assert(base.source.kind === "custom");
		const snapshots = [
			{
				snapshotId: "snapshot-source",
				name: "source",
				digest: `sha256:${"b".repeat(64)}`,
			},
			{
				snapshotId: "snapshot-environment",
				name: "environment",
				digest: `sha256:${"c".repeat(64)}`,
			},
		].map((snapshot) => ({
			...snapshot,
			sizeBytes: 128,
			objectRef: `${snapshot.snapshotId}-object`,
			signedUrl: `https://objects.example.test/${snapshot.snapshotId}?signature=synthetic`,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		}));
		const configuration = {
			...base,
			source: {
				...base.source,
				interactionMode: "self-managed" as const,
				identityResponsibility: "self-managed" as const,
				workspaceSnapshots: snapshots.map(({ snapshotId, name }) => ({
					snapshotId,
					name,
				})),
			},
		};
		const resolver = async () => ({
			inputs: snapshots,
			projection: projectWorkspaceSnapshotMaterializerV1(snapshots, {
				imageDigest: `registry.example.test/worker@sha256:${"d".repeat(64)}`,
				allowedOrigins: ["https://objects.example.test"],
				cacheSizeLimit: "2Gi",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
				credentialSecretName: "snapshot-credentials",
			}),
		});
		const oldPolicy = {
			...workloadTestPolicy,
			resourceProfileRef: "ack-small",
			workspaceSnapshotEgress: [
				{
					destination: {
						namespace: "snapshot-storage",
						podLabels: { app: "snapshots" },
					},
					port: 9000,
				},
			],
		};
		const options = {
			policy: oldPolicy,
			workspaceSnapshotResolver: resolver,
			registry: workloadRegistryFixture(),
		};
		const original = fixture(options, { configuration });
		await original.tick(10);
		assert(original.state?.phase === "ready");
		assert(original.state.verified);
		const oldDesired = validateAgentWorkloadDesiredV1(
			original.state.verified.deployment,
		);
		expect(oldDesired.resourceProfileRef).toBe("ack-small");
		assert(oldDesired.persistentVolume);
		const originalPvc = await original.client.read(
			"PersistentVolumeClaim",
			oldDesired.persistentVolume.name,
		);
		assert(originalPvc);
		const oldState: WorkloadReconciliationStateV1 = {
			...structuredClone(original.state),
			revision: original.state.revision + 1,
			phase,
			candidate: original.state.verified,
			identity: null,
			rollback: phase === "failed",
			failureCode: phase === "failed" ? "reconciliation_failed" : null,
			attempts: 0,
			...(phase === "failed"
				? {
						lastFailure: {
							schemaVersion: 1 as const,
							reason: "kubernetes_policy" as const,
							attempts: 600,
						},
					}
				: {}),
		};
		const recovered = fixture(
			{
				...options,
				policy: { ...oldPolicy, resourceProfileRef: "ack-small-e1-v1" },
			},
			{ configuration, state: oldState },
		);
		for (const retained of await original.client.list(
			"PersistentVolumeClaim",
			"agent-infra.agora.io/agent=" + oldDesired.service.name,
		))
			recovered.seed(retained);
		const management = {
			...recovered.management,
			status:
				phase === "failed" ? ("available" as const) : ("stopped" as const),
			desiredState:
				phase === "failed" ? ("running" as const) : ("stopped" as const),
			serviceAvailability: phase === "failed" ? ("unavailable" as const) : null,
			failureCode:
				phase === "failed" ? ("reconciliation_failed" as const) : null,
		};
		recovered.setManagement(management);
		await recovered.tick(1);
		expect(
			await recovered.client.read("StatefulSet", oldDesired.service.name),
		).toBeNull();
		expect(
			validateAgentWorkloadDesiredV1(recovered.state?.candidate.deployment)
				.resourceProfileRef,
		).toBe("ack-small");
		const lifecycle = new FakeAgentManagementV1({ states: [management] });
		const restarted = await lifecycle.executeManagementCommand(
			{
				schemaVersion: 1,
				command: "restart_agent",
				agentId: management.agentId,
				expectedRevision: management.revision,
				idempotencyKey: `profile-restart-${phase}`,
				requestId: `profile-restart-${phase}`,
				traceId: "profile-restart",
			},
			{
				schemaVersion: 1,
				userId: "owner-a",
				accountStatus: "active",
				organizationIds: [],
				isAdministrator: false,
			},
		);
		assert(restarted.outcome === "accepted");
		recovered.setManagement(restarted.writePlan.state);
		await recovered.tick(2);
		assert(recovered.state);
		const candidate = validateAgentWorkloadDesiredV1(
			recovered.state.candidate.deployment,
		);
		expect(candidate.resourceProfileRef).toBe("ack-small-e1-v1");
		expect(candidate.workloadRevision).toBeGreaterThan(oldState.revision);
		expect(candidate.fence).toBeGreaterThan(oldState.fence);
		expect(candidate.agentId).toBe(oldDesired.agentId);
		expect(candidate.configRevision).toBe(oldDesired.configRevision);
		expect(candidate.imageDigest).toBe(oldDesired.imageDigest);
		expect(candidate.workspaceSnapshots).toEqual(oldDesired.workspaceSnapshots);
		expect(candidate.workspaceSnapshots).toHaveLength(2);
		expect(candidate.persistentVolume).toEqual(oldDesired.persistentVolume);
		await recovered.tick(10);
		expect(recovered.state?.lastFailure).toBeUndefined();
		expect({
			phase: recovered.state?.phase,
			lastFailure: recovered.state?.lastFailure,
		}).toMatchObject({ phase: "ready" });
		expect(
			(
				await recovered.client.read(
					"PersistentVolumeClaim",
					oldDesired.persistentVolume.name,
				)
			)?.metadata?.uid,
		).toBe(originalPvc.metadata?.uid);
		expect(JSON.stringify(recovered.state)).not.toContain("signature=");
	},
);

const hostnameTestPolicy = {
	...workloadTestPolicy,
	hostnameRoutes: {
		hostSuffix: "apps.example.test",
		platformOrigin: "https://platform.example.test",
		clusterIssuerName: "letsencrypt-http01-staging",
		agentIds: ["agent-a"],
	},
};
const hostnameWorkloadName = workloadResourceNameV1("agent-a");
const hostnameCertificateName = `${hostnameWorkloadName}-tls`;

function hostnameConfiguration(kind: "single" | "multi" = "single") {
	const base =
		kind === "multi"
			? multiServiceConfigurationFixture()
			: configurationFixture();
	assert(base.source.kind === "custom");
	return {
		...base,
		source: {
			...base.source,
			interactionMode: "self-managed",
			identityResponsibility: "self-managed",
		},
	} as const;
}

// Synthetic metadata only: these identities belong to SRE, the platform, or another Agent.
function protectSharedHostnameObjects(f: ReturnType<typeof fixture>) {
	const sentinels = [
		["ClusterIssuer", "letsencrypt-http01", undefined],
		["ClusterIssuer", "letsencrypt-http01-staging", undefined],
		["Secret", "sre-acme-account", "cert-manager"],
		["Deployment", "sre-cert-manager", "cert-manager"],
		["Certificate", "platform-tls", "workload-test"],
		["Secret", "platform-tls", "workload-test"],
		["Ingress", "platform-entry", "workload-test"],
		...[
			"StatefulSet",
			"Deployment",
			"Service",
			"Certificate",
			"Secret",
			"PersistentVolumeClaim",
		].map((kind) => [kind, "other-agent", "workload-test"] as const),
		...["Ingress", "Certificate", "Secret"].map(
			(kind) => [kind, "sre-smoke", "workload-test"] as const,
		),
	].map(
		([kind, name, namespace], index): KubernetesObject => ({
			apiVersion:
				kind === "Certificate" || kind === "ClusterIssuer"
					? "cert-manager.io/v1"
					: "v1",
			kind,
			metadata: {
				name,
				namespace,
				uid: `protected-${index}`,
				resourceVersion: `protected-rv-${index}`,
				labels: { "agent-infra.agora.io/agent": "other-agent" },
			},
		}),
	);
	for (const object of sentinels) f.seed(object);
	const create = vi.spyOn(f.client, "create");
	const replace = vi.spyOn(f.client, "replace");
	const remove = vi.spyOn(f.client, "delete");
	return () => {
		for (const object of sentinels) {
			expect(
				f.resources.get(`${object.kind}/${object.metadata?.name}`),
			).toEqual(object);
			for (const operation of [create, replace, remove])
				expect(
					operation.mock.calls.some(
						([target]) =>
							target.kind === object.kind &&
							target.metadata?.name === object.metadata?.name,
					),
				).toBe(false);
		}
	};
}

it.each([true, false])(
	"bounds CA rate-limit waiting across Worker restarts without replaying issuance (Issuing=%s)",
	async (issuing) => {
		const f = fixture(
			{ registry: workloadRegistryFixture(), policy: hostnameTestPolicy },
			{ configuration: hostnameConfiguration() },
		);
		const assertProtected = protectSharedHostnameObjects(f);
		const create = vi.spyOn(f.client, "create");
		await f.tick(4);
		const certificate = await f.client.read<WorkloadHostnameCertificateV1>(
			"Certificate",
			hostnameCertificateName,
		);
		assert(certificate);
		const start = Date.now();
		// cert-manager owns ACME HTTP retries; only its Certificate status crosses this boundary.
		f.seed({
			...certificate,
			metadata: { ...certificate.metadata, creationTimestamp: new Date(start) },
			status: {
				lastFailureTime: new Date(start).toISOString(),
				conditions: [
					{
						type: "Issuing",
						status: issuing ? "True" : "False",
						observedGeneration: certificate.metadata?.generation,
						reason: "RateLimited",
						message: "provider-canary HTTP 429 Retry-After: 86400",
					},
				],
			},
		} as KubernetesObject);
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		try {
			if (issuing) {
				for (let minute = 0; minute < 240; minute += 30) {
					clock.mockReturnValue(start + minute * 60_000);
					await f.tick(1);
					f.roundTripState();
					expect(f.state).toMatchObject({
						phase: "observing",
						attempts: 0,
						certificateWait: { attempts: Math.min(minute / 30 + 1, 5) },
					});
					expect(
						await f.client.read("Ingress", hostnameWorkloadName),
					).toBeNull();
				}
				clock.mockReturnValue(start + 240 * 60_000);
			}
			await f.tick(1);
			expect(f.state).toMatchObject({
				phase: "cleaning",
				lastFailure: {
					kind: "Certificate",
					verb: issuing ? "certificate-timeout" : "certificate-failed",
				},
			});
			await f.tick(8);
			expect(f.state?.phase).toBe("failed");
			expect(JSON.stringify(f.state)).not.toMatch(
				/provider-canary|429|86400|Retry-After|RateLimited/,
			);
			expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
			expect(
				(await f.client.read("Certificate", hostnameCertificateName))?.metadata
					?.uid,
			).toBe(certificate.metadata?.uid);
			expect(
				create.mock.calls.filter(([object]) => object.kind === "Certificate"),
			).toHaveLength(1);
			expect(
				create.mock.calls.some(([object]) =>
					["Order", "CertificateRequest"].includes(object.kind ?? ""),
				),
			).toBe(false);
			assertProtected();
		} finally {
			clock.mockRestore();
		}
	},
);

it.each(["single", "multi"] as const)(
	"publishes the normal %s self-managed hostname only after certificate readiness and closes it on expiry",
	async (kind) => {
		const f = fixture(
			{ registry: workloadRegistryFixture(), policy: hostnameTestPolicy },
			{ configuration: hostnameConfiguration(kind) },
		);
		const create = vi.spyOn(f.client, "create");
		const assertProtected = protectSharedHostnameObjects(f);
		await f.tick(4);
		const name = "agent-a51d7389ba2cb760d233154216317fce-tls";
		const certificate = await f.client.read("Certificate", name);
		assert(certificate);
		expect(
			await f.client.read("Ingress", "agent-a51d7389ba2cb760d233154216317fce"),
		).toBeNull();
		const start = new Date("2026-11-19T00:00:00Z");
		f.seed({
			...certificate,
			metadata: { ...certificate.metadata, creationTimestamp: start },
			status: null,
		} as KubernetesObject);
		const clock = vi.spyOn(Date, "now").mockReturnValue(start.getTime());
		try {
			for (let minute = 0; minute < 120; minute += 20) {
				clock.mockReturnValue(start.getTime() + minute * 60_000);
				await f.tick(1);
				f.roundTripState();
				expect(f.state).toMatchObject({ phase: "observing", attempts: 0 });
			}
			expect(
				await f.client.read(
					"Ingress",
					"agent-a51d7389ba2cb760d233154216317fce",
				),
			).toBeNull();
		} finally {
			clock.mockRestore();
		}
		f.seed({
			...certificate,
			status: {
				conditions: [
					{
						type: "Ready",
						status: "True",
						observedGeneration: certificate.metadata?.generation,
					},
				],
				notAfter: "2030-01-01T00:00:00Z",
			},
		} as KubernetesObject);
		f.seed({
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				namespace: "workload-test",
				name,
				uid: "cert-manager-secret",
				resourceVersion: "1",
			},
		});
		await f.tick(5);
		expect(f.state?.phase).toBe("ready");
		const verified = validateAgentWorkloadDesiredV1(
			f.state?.verified?.deployment,
		);
		expect(
			await f.client.list(
				"Ingress",
				"agent-infra.agora.io/agent=agent-a51d7389ba2cb760d233154216317fce",
			),
		).toHaveLength(1);
		expect(verified.route).toMatchObject({
			exposure: "self-managed",
			interactionOrigin: {
				origin:
					"https://agent-a51d7389ba2cb760d233154216317fce.apps.example.test",
			},
		});
		expect(
			"interactionPath" in verified.route && verified.route.interactionPath,
		).toBeFalsy();
		expect(
			create.mock.calls.filter(([object]) => object.kind === "Certificate"),
		).toHaveLength(1);
		expect(create.mock.calls.some(([object]) => object.kind === "Order")).toBe(
			false,
		);
		const volumes = [...f.resources].filter(([key]) =>
			key.startsWith("PersistentVolumeClaim/"),
		);
		if (kind === "single") expect(volumes.length).toBeGreaterThan(0);
		f.setManagement({
			...f.management,
			status: "available",
			revision: 2,
			workloadRevision: 2,
			fence: 2,
		});
		await f.tick(9);
		expect(f.state).toMatchObject({ phase: "ready", fence: 2, revision: 2 });
		expect(
			create.mock.calls.filter(([object]) => object.kind === "Certificate"),
		).toHaveLength(1);
		expect(create.mock.calls.some(([object]) => object.kind === "Order")).toBe(
			false,
		);
		for (const [key, volume] of volumes)
			expect(f.resources.get(key)?.metadata?.uid).toBe(volume.metadata?.uid);
		const ready = await f.client.read("Certificate", name);
		assert(ready);
		f.seed({
			...ready,
			status: {
				conditions: [
					{
						type: "Ready",
						status: "True",
						observedGeneration: ready.metadata?.generation,
					},
				],
				notAfter: "2000-01-01T00:00:00Z",
			},
		} as KubernetesObject);
		await f.tick(2);
		expect(f.state?.phase).not.toBe("ready");
		expect(
			await f.client.read("Ingress", "agent-a51d7389ba2cb760d233154216317fce"),
		).toBeNull();
		expect((await f.client.read("Certificate", name))?.metadata?.uid).toBe(
			certificate.metadata?.uid,
		);
		assertProtected();
	},
);

it.each([
	["issuance failed", "certificate-failed"],
	["deadline", "certificate-timeout"],
	["issuer", "certificate-invalid"],
	["SAN", "certificate-invalid"],
	["generation", "certificate-invalid"],
	["owner", "certificate-invalid"],
] as const)(
	"keeps the hostname closed on Certificate %s",
	async (failure, reason) => {
		const f = fixture(
			{ registry: workloadRegistryFixture(), policy: hostnameTestPolicy },
			{ configuration: hostnameConfiguration() },
		);
		const assertProtected = protectSharedHostnameObjects(f);
		await f.tick(4);
		const certificate = f.resources.get(
			`Certificate/${hostnameCertificateName}`,
		) as WorkloadHostnameCertificateV1;
		assert(certificate);
		const age = new Date(
			Date.now() - (failure === "deadline" ? 5 * 60 * 60_000 : 1000),
		);
		f.seed({
			...certificate,
			metadata: {
				...certificate.metadata,
				creationTimestamp: age,
				...(failure === "owner"
					? { annotations: { "agent-infra.agora.io/agent-id": "foreign" } }
					: {}),
			},
			spec: {
				...certificate.spec,
				...(failure === "issuer"
					? { issuerRef: { kind: "ClusterIssuer", name: "unexpected" } }
					: {}),
				...(failure === "SAN" ? { dnsNames: ["foreign.example.test"] } : {}),
			},
			status: {
				...(failure === "issuance failed"
					? {
							lastFailureTime: age.toISOString(),
							conditions: [
								{
									type: "Issuing",
									status: "False",
									observedGeneration: 1,
									message: "provider-canary",
								},
							],
						}
					: {}),
				...(failure === "generation"
					? {
							conditions: [
								{ type: "Ready", status: "True", observedGeneration: 0 },
							],
						}
					: {}),
			},
		} as WorkloadHostnameCertificateV1);
		await f.tick(1);
		expect(f.state).toMatchObject({
			phase: "cleaning",
			attempts: 0,
			lastFailure: { kind: "Certificate", verb: reason },
		});
		expect(JSON.stringify(f.state)).not.toContain("provider-canary");
		await f.tick(3);
		expect(f.state).toMatchObject({
			phase: "failed",
			lastFailure: { verb: reason },
		});
		expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
		expect(await f.client.read("StatefulSet", hostnameWorkloadName)).toBeNull();
		expect(
			(await f.client.read("Certificate", hostnameCertificateName))?.metadata
				?.uid,
		).toBe(certificate.metadata?.uid);
		assertProtected();
	},
);

it.each(["incompatible", "compatible", "newer fence"] as const)(
	"closes the route and fences resource removal during %s rollback",
	async (variant) => {
		const f = fixture(
			{ registry: workloadRegistryFixture() },
			{ configuration: hostnameConfiguration() },
		);
		const assertProtected = protectSharedHostnameObjects(f);
		await f.tick(8);
		expect(f.state?.phase).toBe("ready");
		const initial = f.state;
		assert(initial?.verified);
		const volumeName = `${hostnameWorkloadName}-data`;
		const volume = await f.client.read("PersistentVolumeClaim", volumeName);
		const workload = await f.client.read("StatefulSet", hostnameWorkloadName);
		assert(volume?.metadata?.uid && workload?.metadata?.uid);
		if (variant !== "compatible")
			Object.assign(f.options, { policy: hostnameTestPolicy });
		f.setManagement({
			...f.management,
			status: "available",
			revision: 2,
			workloadRevision: 2,
			fence: 2,
		});
		const remove = vi.spyOn(f.client, "delete");
		for (let i = 0; i < 6 && f.state?.phase !== "observing"; i++)
			await f.tick(1);
		expect(f.state?.phase).toBe("observing");
		const certificate = await f.client.read(
			"Certificate",
			hostnameCertificateName,
		);
		const certificateSecret = await f.client.read(
			"Secret",
			hostnameCertificateName,
		);
		if (variant === "compatible") {
			const fetcher = f.options.fetch;
			Object.assign(f.options, {
				fetch: async () => new Response("failure", { status: 500 }),
			});
			for (let i = 0; i < 4 && !f.state?.rollback; i++) await f.tick(1);
			expect(f.state).toMatchObject({
				phase: "applying",
				rollback: true,
				candidate: initial.verified,
			});
			Object.assign(f.options, { fetch: fetcher });
		} else {
			assert(certificate);
			f.seed({
				...certificate,
				status: { lastFailureTime: new Date().toISOString() },
			} as KubernetesObject);
			await f.tick(1);
			expect(f.state?.phase).toBe("cleaning");
			if (variant === "newer fence") {
				const service = await f.client.read("Service", hostnameWorkloadName);
				assert(service);
				f.seed({
					...service,
					metadata: {
						...service.metadata,
						annotations: {
							...service.metadata?.annotations,
							"agent-infra.agora.io/fence": "3",
						},
					},
				});
			}
		}
		await f.tick(10);
		expect(
			remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
		).toHaveLength(0);
		expect(
			(await f.client.read("StatefulSet", hostnameWorkloadName))?.metadata?.uid,
		).toBe(workload.metadata.uid);
		expect(
			(await f.client.read("PersistentVolumeClaim", volumeName))?.metadata?.uid,
		).toBe(volume.metadata.uid);
		if (variant === "compatible") {
			expect(f.state).toMatchObject({ phase: "ready", rollback: true });
			expect(
				await f.client.read("Ingress", hostnameWorkloadName),
			).not.toBeNull();
		} else {
			expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
			expect(
				(await f.client.read("Certificate", hostnameCertificateName))?.metadata
					?.uid,
			).toBe(certificate?.metadata?.uid);
			expect(f.state?.verified).toEqual(initial.verified);
			if (variant === "incompatible") {
				expect(f.state).toMatchObject({
					phase: "failed",
					retainedFailure: {
						certificate: "certificate-failed",
						rollbackRouteRejected: true,
					},
					lastFailure: {
						reason: "kubernetes_invalid",
						kind: "Certificate",
						verb: "certificate-failed",
						attempts: 1,
					},
				});
				f.setManagement({
					...f.management,
					status: "disabled",
					desiredState: "stopped",
					revision: 3,
					workloadRevision: 3,
					fence: 3,
				});
				await f.tick(4);
				expect(f.state).toMatchObject({ phase: "stopped", fence: 3 });
				expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
				expect(
					remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
				).toHaveLength(0);
				expect(
					(await f.client.read("Certificate", hostnameCertificateName))
						?.metadata?.uid,
				).toBe(certificate?.metadata?.uid);
				expect(
					(await f.client.read("Secret", hostnameCertificateName))?.metadata
						?.uid,
				).toBe(certificateSecret?.metadata?.uid);
				expect(
					(await f.client.read("PersistentVolumeClaim", volumeName))?.metadata
						?.uid,
				).toBe(volume.metadata.uid);
				expect(
					(await f.client.read("StatefulSet", hostnameWorkloadName))?.metadata
						?.uid,
				).toBe(workload.metadata.uid);
			} else expect(f.state?.phase).toBe("cleaning");
		}
		assertProtected();
	},
);

it("retains the single-service Certificate, Secret, PVC and StatefulSet after direct disable", async () => {
	const f = fixture(
		{ registry: workloadRegistryFixture(), policy: hostnameTestPolicy },
		{ configuration: hostnameConfiguration() },
	);
	await f.tick(4);
	const pendingCertificate = await f.client.read(
		"Certificate",
		hostnameCertificateName,
	);
	assert(pendingCertificate);
	f.seed({
		...pendingCertificate,
		status: {
			conditions: [
				{
					type: "Ready",
					status: "True",
					observedGeneration: pendingCertificate.metadata?.generation,
				},
			],
			notAfter: "2030-01-01T00:00:00Z",
		},
	} as KubernetesObject);
	f.seed({
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			namespace: "workload-test",
			name: hostnameCertificateName,
			uid: "direct-disable-cert-secret",
			resourceVersion: "1",
		},
	} as KubernetesObject);
	await f.tick(5);
	expect(f.state?.phase).toBe("ready");
	const volumeName = `${hostnameWorkloadName}-data`;
	const certificate = await f.client.read(
		"Certificate",
		hostnameCertificateName,
	);
	const certificateSecret = await f.client.read(
		"Secret",
		hostnameCertificateName,
	);
	const volume = await f.client.read("PersistentVolumeClaim", volumeName);
	const workload = await f.client.read("StatefulSet", hostnameWorkloadName);
	assert(certificate?.metadata?.uid && certificateSecret?.metadata?.uid);
	assert(volume?.metadata?.uid && workload?.metadata?.uid);
	const remove = vi.spyOn(f.client, "delete");
	f.setManagement({
		...f.management,
		status: "disabled",
		desiredState: "stopped",
		revision: f.management.revision + 1,
		workloadRevision: f.management.workloadRevision + 1,
		fence: f.management.fence + 1,
	});
	await f.tick(7);
	expect(f.state).toMatchObject({ phase: "stopped" });
	expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
	expect(
		remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
	).toHaveLength(0);
	expect(
		(await f.client.read("Certificate", hostnameCertificateName))?.metadata
			?.uid,
	).toBe(certificate.metadata.uid);
	expect(
		(await f.client.read("Secret", hostnameCertificateName))?.metadata?.uid,
	).toBe(certificateSecret.metadata.uid);
	expect(
		(await f.client.read("PersistentVolumeClaim", volumeName))?.metadata?.uid,
	).toBe(volume.metadata.uid);
	expect(
		(await f.client.read("StatefulSet", hostnameWorkloadName))?.metadata?.uid,
	).toBe(workload.metadata.uid);
});

it.each([
	{ kind: "single", afterPreflight: false },
	{ kind: "multi", afterPreflight: false },
	{ kind: "single", afterPreflight: true },
	{ kind: "multi", afterPreflight: true },
] as const)(
	"rejects a conflicting hostname Secret before any writes or retries: %o",
	async ({ kind, afterPreflight }) => {
		const base =
			kind === "multi"
				? multiServiceConfigurationFixture()
				: configurationFixture();
		assert(base.source.kind === "custom");
		const f = fixture(
			{
				registry: workloadRegistryFixture(),
				policy: {
					...workloadTestPolicy,
					hostnameRoutes: {
						hostSuffix: "apps.example.test",
						platformOrigin: "https://platform.example.test",
						clusterIssuerName: "letsencrypt-http01-staging",
						agentIds: ["agent-a"],
					},
				},
			},
			{
				configuration: {
					...base,
					source: {
						...base.source,
						interactionMode: "self-managed",
						identityResponsibility: "self-managed",
					},
				},
			},
		);
		const name = "agent-a51d7389ba2cb760d233154216317fce-tls";
		if (afterPreflight) {
			await f.tick(3);
			expect(f.state?.phase).toBe("applying");
			expect(f.writes).toHaveLength(0);
		}
		f.seed({
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				namespace: "workload-test",
				name,
				uid: "foreign-secret",
				resourceVersion: "1",
			},
		});
		for (let step = 0; step < 10 && !f.state?.lastFailure; step++)
			await f.tick(1);
		expect(f.writes).toHaveLength(0);
		expect(f.state?.lastFailure?.reason).toBe("preflight_rejected");
		expect(f.state).toMatchObject({
			phase: "cleaning",
			lastFailure: { reason: "preflight_rejected", attempts: 1 },
		});
		expect(await f.client.read("Certificate", name)).toBeNull();
		expect((await f.client.read("Secret", name))?.metadata?.uid).toBe(
			"foreign-secret",
		);
	},
);

async function snapshotEgressReconciliationFixture(
	policy: WorkloadRuntimeOptionsV1["policy"],
) {
	const { projectWorkspaceSnapshotMaterializerV1 } = await import(
		"./workspace-snapshot-materializer.js"
	);
	const configuration = configurationFixture();
	assert(configuration.source.kind === "custom");
	const snapshot = {
		snapshotId: "snapshot-a",
		name: "repo",
		digest: `sha256:${"b".repeat(64)}`,
		sizeBytes: 128,
		objectRef: "snapshot-object",
		signedUrl: "https://objects.example.test/archive?signature=synthetic",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	};
	return fixture(
		{
			policy,
			workspaceSnapshotResolver: async () => ({
				inputs: [snapshot],
				projection: projectWorkspaceSnapshotMaterializerV1([snapshot], {
					imageDigest: `registry.example.test/worker@sha256:${"c".repeat(64)}`,
					allowedOrigins: ["https://objects.example.test"],
					cacheSizeLimit: "2Gi",
					resources: {
						requests: { cpu: "100m", memory: "128Mi" },
						limits: { cpu: "1", memory: "512Mi" },
					},
					credentialSecretName: "snapshot-credentials",
				}),
			}),
		},
		{
			configuration: {
				...configuration,
				source: {
					...configuration.source,
					workspaceSnapshots: [{ snapshotId: "snapshot-a", name: "repo" }],
				},
			},
		},
	);
}

it.each([undefined, []])(
	"rejects a snapshot materializer without approved egress before the apply retry loop: %o",
	async (egress) => {
		const f = await snapshotEgressReconciliationFixture({
			...workloadTestPolicy,
			workspaceSnapshotEgress: egress,
		});
		await f.tick(2);
		expect(f.state).toMatchObject({
			phase: "cleaning",
			lastFailure: { reason: "preflight_rejected", attempts: 1 },
		});
		expect(f.writes).toHaveLength(0);
	},
);

it("rejects persisted snapshot apply when the approved egress disappears after preflight", async () => {
	const policy = {
		...workloadTestPolicy,
		workspaceSnapshotEgress: [
			{
				destination: {
					namespace: "snapshot-storage",
					podLabels: { app: "snapshots" },
				},
				port: 9000,
			},
		] as WorkloadRuntimeOptionsV1["policy"]["workspaceSnapshotEgress"],
	};
	const f = await snapshotEgressReconciliationFixture(policy);
	await f.tick(3);
	expect(f.state?.phase).toBe("applying");
	policy.workspaceSnapshotEgress = undefined;
	await f.tick(1);
	expect(f.state).toMatchObject({
		phase: "cleaning",
		lastFailure: { reason: "preflight_rejected", attempts: 1 },
	});
	expect(f.writes).toHaveLength(0);
});

async function readyHostnameFixture(
	configuration = hostnameConfiguration(),
	phase: "ready" | "promoting" = "ready",
) {
	const f = fixture(
		{ registry: workloadRegistryFixture(), policy: hostnameTestPolicy },
		{ configuration },
	);
	await f.tick(4);
	for (const job of f.resources.values()) {
		if (job.kind === "Job")
			f.seed({ ...job, status: { succeeded: 1 } } as KubernetesObject);
	}
	const certificate = await f.client.read<WorkloadHostnameCertificateV1>(
		"Certificate",
		hostnameCertificateName,
	);
	assert(certificate);
	const ready = {
		...certificate,
		status: {
			notAfter: "2035-01-01T00:00:00Z",
			conditions: [
				{
					type: "Ready",
					status: "True",
					observedGeneration: certificate.metadata?.generation,
				},
			],
		},
	};
	f.seed(ready);
	f.seed({
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			namespace: "workload-test",
			name: hostnameCertificateName,
			uid: "tls-secret",
			resourceVersion: "1",
		},
	});
	await f.tick(phase === "ready" ? 10 : 2);
	assert(f.state?.phase === phase);
	return { f, ready };
}

it.each([
	["hostname removed", true, false, true],
	["hostname selected", false, true, true],
	["hostname retained", true, true, true],
	["compatibility mode", true, false, false],
] as const)(
	"checks the verified multi-service route before rollback (%s)",
	async (_scenario, initialHostname, currentHostname, writes) => {
		const configuration = hostnameConfiguration("multi");
		const f = initialHostname
			? (await readyHostnameFixture(configuration)).f
			: fixture({ registry: workloadRegistryFixture() }, { configuration });
		if (!initialHostname) await f.tick(8);
		expect(f.state?.phase).toBe("ready");
		const verified = f.state?.verified;
		const originalIngress = await f.client.read<V1Ingress>(
			"Ingress",
			hostnameWorkloadName,
		);
		assert(verified && originalIngress?.metadata?.uid);
		const workloadUids = () =>
			[...f.resources]
				.filter(
					([, resource]) =>
						resource.kind === "Deployment" || resource.kind === "Service",
				)
				.map(([key, resource]) => [key, resource.metadata?.uid]);
		const originalWorkloadUids = workloadUids();
		expect(originalWorkloadUids).toHaveLength(4);
		const deleteResource = vi.spyOn(f.client, "delete");
		const createResource = vi.spyOn(f.client, "create");
		Object.assign(f.options, {
			policy: {
				...(currentHostname ? hostnameTestPolicy : workloadTestPolicy),
				platformAuthAnnotations: {},
			},
		});
		// A candidate that requires platform identity cannot start on this deployment.
		f.setConfiguration({
			...configuration,
			revision: 2,
			source: {
				...configuration.source,
				identityResponsibility: "platform-managed",
			},
		});
		f.setManagement({
			...f.management,
			status: "available",
			revision: 2,
			workloadRevision: 2,
			fence: 2,
		});

		await f.tick(2, writes);
		if (writes && initialHostname !== currentHostname) {
			expect(f.state).toMatchObject({
				phase: "closing",
				candidate: verified,
				retainedFailure: { rollbackRouteRejected: true },
			});
			await f.tick(3, writes);
			expect(f.state).toMatchObject({
				phase: "failed",
				verified,
				retainedFailure: { rollbackRouteRejected: true },
			});
			expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
			expect(
				deleteResource.mock.calls.map(([resource]) => [
					resource.kind,
					resource.metadata?.uid,
				]),
			).toEqual([["Ingress", originalIngress.metadata.uid]]);
			expect(createResource).not.toHaveBeenCalled();
		} else {
			expect(f.state).toMatchObject({
				phase: "rejected",
				rollback: true,
				candidate: verified,
			});
			expect(
				(await f.client.read("Ingress", hostnameWorkloadName))?.metadata?.uid,
			).toBe(originalIngress.metadata.uid);
			expect(deleteResource).not.toHaveBeenCalled();
			expect(createResource).not.toHaveBeenCalled();
		}
		expect(workloadUids()).toEqual(originalWorkloadUids);
	},
);

it.each([
	["single", "ready"],
	["multi", "ready"],
	["single", "promoting"],
	["multi", "promoting"],
] as const)(
	"uses the compatibility Certificate rules for %s publication from %s",
	async (kind, phase) => {
		const { f, ready } = await readyHostnameFixture(
			hostnameConfiguration(kind),
			phase,
		);
		const before = await f.client.read("Ingress", hostnameWorkloadName);
		const certificate: WorkloadHostnameCertificateV1 = {
			...ready,
			status: {
				...ready.status,
				conditions: [
					...ready.status.conditions,
					{
						type: "Issuing",
						status: "False",
						observedGeneration: (ready.metadata?.generation ?? 1) - 1,
					},
				],
			},
		};
		f.seed(certificate);
		await f.tick(1, false);
		expect(f.state).toMatchObject({ phase: "ready", revision: 1 });
		expect(f.state?.lastFailure).toBeUndefined();
		const after = await f.client.read("Ingress", hostnameWorkloadName);
		expect(after?.metadata?.uid).toBeTruthy();
		if (phase === "ready") {
			expect(before?.metadata?.uid).toBeTruthy();
			expect(after?.metadata?.uid).toBe(before?.metadata?.uid);
		}
	},
);

it.each([
	"pending",
	"pending with denied Secret metadata",
	"ready with denied Secret metadata",
] as const)(
	"closes the ready multi-service route for %s without changing the revision",
	async (scenario) => {
		const { f, ready } = await readyHostnameFixture(
			hostnameConfiguration("multi"),
		);
		expect(f.state).toMatchObject({ phase: "ready", revision: 1 });
		const ingress = await f.client.read("Ingress", hostnameWorkloadName);
		expect(ingress).not.toBeNull();
		const pending: WorkloadHostnameCertificateV1 = { ...ready, status: {} };
		if (scenario !== "ready with denied Secret metadata") f.seed(pending);
		const metadata = vi.spyOn(f.client, "readMetadata");
		if (scenario !== "pending")
			metadata.mockRejectedValue(
				new WorkloadKubernetesError("unavailable", {
					status: 403,
					kind: "Secret",
					verb: "get",
				}),
			);
		const remove = vi.spyOn(f.client, "delete");
		await f.tick(1, false);
		expect(f.state).toMatchObject({
			phase:
				scenario === "ready with denied Secret metadata"
					? "ready"
					: "observing",
			revision: 1,
		});
		expect(
			remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
		).toHaveLength(0);
		if (scenario !== "ready with denied Secret metadata")
			expect(metadata).not.toHaveBeenCalled();
		metadata.mockRestore();
		expect(f.state).not.toHaveProperty("certificateWait");
		expect(f.state).not.toHaveProperty("retainedFailure");
		expect(Boolean(await f.client.read("Ingress", hostnameWorkloadName))).toBe(
			scenario === "ready with denied Secret metadata",
		);
		f.seed(ready);
		await f.tick(3, false);
		expect(f.state).toMatchObject({ phase: "ready", revision: 1 });
		expect(await f.client.read("Ingress", hostnameWorkloadName)).not.toBeNull();
	},
);

it.each(["overdue", "failed"] as const)(
	"terminates %s issuance when Secret metadata remains forbidden",
	async (mode) => {
		const { f, ready } = await readyHostnameFixture(
			hostnameConfiguration("multi"),
		);
		const denied = vi.spyOn(f.client, "readMetadata").mockRejectedValue(
			new WorkloadKubernetesError("unavailable", {
				status: 403,
				kind: "Secret",
				verb: "get",
			}),
		);
		const remove = vi.spyOn(f.client, "delete");
		const pending: WorkloadHostnameCertificateV1 = {
			...ready,
			metadata: {
				...ready.metadata,
				creationTimestamp: new Date(
					Date.now() - (mode === "overdue" ? 5 : 1) * 3600_000,
				),
			},
			status:
				mode === "failed" ? { lastFailureTime: new Date().toISOString() } : {},
		};
		f.seed(pending);
		await f.tick(8);
		const outcome =
			mode === "overdue" ? "certificate-timeout" : "certificate-failed";
		expect(f.state).toMatchObject({
			phase: "failed",
			revision: 1,
			retainedFailure: { certificate: outcome },
			lastFailure: { kind: "Certificate", verb: outcome },
		});
		expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
		expect(denied).not.toHaveBeenCalled();
		expect(
			remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
		).toHaveLength(0);
	},
);

it.each([true, false])(
	"recovers a rejected revision without treating its closed route as drift (writes %s)",
	async (writes) => {
		const { f } = await readyHostnameFixture();
		Object.assign(f.options, { registry: rejectedRegistry() });
		f.setManagement({
			...f.management,
			status: "available",
			serviceAvailability: "ready",
			revision: 2,
			workloadRevision: 2,
		});
		await f.tick(2, writes);
		expect(f.state).toMatchObject({
			phase: "rejected",
			revision: 2,
			verifiedRevision: 1,
		});
		expect(await f.client.read("Ingress", hostnameWorkloadName)).not.toBeNull();
		const remove = vi.spyOn(f.client, "delete");
		const create = vi.spyOn(f.client, "create");
		const denied = vi.spyOn(f.client, "readMetadata").mockRejectedValue(
			new WorkloadKubernetesError("unavailable", {
				status: 403,
				kind: "Secret",
				verb: "get",
			}),
		);
		await f.tick(1, true);
		expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
		const closed = await f.managementObservation();
		expect(closed?.request).toMatchObject({
			operation: "observe_service_unavailable",
		});
		expect(closed?.decision).toMatchObject({
			outcome: "accepted",
			writePlan: { state: { serviceAvailability: "unavailable" } },
		});
		assert(closed?.decision.outcome === "accepted");
		f.setManagement(closed.decision.writePlan.state);
		for (let count = 0; count < 6; count++) {
			f.roundTripState();
			await f.tick(1, writes);
			expect(f.state).toMatchObject({
				phase: "rejected",
				revision: 2,
				verifiedRevision: 1,
			});
			expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
		}
		denied.mockRestore();
		await f.tick(2, writes);
		expect(f.state).toMatchObject({
			phase: "rejected",
			revision: 2,
			verifiedRevision: 1,
		});
		expect(await f.client.read("Ingress", hostnameWorkloadName)).not.toBeNull();
		const reopened = await f.managementObservation();
		expect(reopened?.request).toMatchObject({
			operation: "observe_service_ready",
		});
		expect(reopened?.decision).toMatchObject({
			outcome: "accepted",
			writePlan: { state: { serviceAvailability: "ready" } },
		});
		expect(
			create.mock.calls.filter(([object]) => object.kind !== "Ingress"),
		).toHaveLength(0);
		expect(
			remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
		).toHaveLength(0);
	},
);

it("keeps a rejected route compatible with the previous release while writes are disabled", async () => {
	const { f } = await readyHostnameFixture();
	Object.assign(f.options, { registry: rejectedRegistry() });
	f.setManagement({
		...f.management,
		status: "available",
		serviceAvailability: "ready",
		revision: 2,
		workloadRevision: 2,
	});
	await f.tick(2, false);
	expect(f.state).toMatchObject({
		phase: "rejected",
		revision: 2,
		verifiedRevision: 1,
	});
	const ingress = await f.client.read("Ingress", hostnameWorkloadName);
	expect(ingress).not.toBeNull();
	const metadata = vi.spyOn(f.client, "readMetadata").mockRejectedValueOnce(
		new WorkloadKubernetesError("unavailable", {
			status: 403,
			kind: "Secret",
			verb: "get",
		}),
	);
	await f.tick(1, false);
	expect(metadata).toHaveBeenCalled();
	expect(await f.client.read("Ingress", hostnameWorkloadName)).toEqual(ingress);
	expect(f.state?.lastFailure?.verb).not.toBe("certificate-unavailable");
	expect(await f.managementObservation()).toBeNull();

	const coreModule = process.env.WORKLOAD_LEGACY_CORE_MODULE;
	const workerModule = process.env.WORKLOAD_LEGACY_WORKER_MODULE;
	expect(Boolean(coreModule)).toBe(Boolean(workerModule));
	const worker =
		coreModule && workerModule
			? {
					createCore: (
						(await import(
							pathToFileURL(coreModule).href
						)) as typeof import("@agent-infra/platform-core")
					).createWorkloadReconciliationV1,
					createRuntime: (
						(await import(
							pathToFileURL(workerModule).href
						)) as typeof import("./workload-runtime.js")
					).createWorkloadRuntimeV1,
				}
			: undefined;
	const remove = vi.spyOn(f.client, "delete");
	const create = vi.spyOn(f.client, "create");
	f.roundTripState();
	await f.tick(3, false, worker);
	expect(f.state).toMatchObject({
		phase: "rejected",
		revision: 2,
		verifiedRevision: 1,
	});
	expect(
		(await f.client.read("Ingress", hostnameWorkloadName))?.metadata?.uid,
	).toBe(ingress?.metadata?.uid);
	expect(create).not.toHaveBeenCalled();
	expect(remove).not.toHaveBeenCalled();
});

it("retains a verified hostname workload after its certificate expires", async () => {
	const { f, ready } = await readyHostnameFixture();
	const retained = [
		"StatefulSet",
		"Service",
		"PersistentVolumeClaim",
		"Certificate",
	] as const;
	const names = [
		hostnameWorkloadName,
		hostnameWorkloadName,
		`${hostnameWorkloadName}-data`,
		hostnameCertificateName,
	];
	const uids = await Promise.all(
		retained.map(
			async (kind, index) =>
				(await f.client.read(kind, names[index] ?? ""))?.metadata?.uid,
		),
	);
	expect(uids.every(Boolean)).toBe(true);
	const remove = vi.spyOn(f.client, "delete");
	f.seed({
		...ready,
		status: { ...ready.status, notAfter: "2000-01-01T00:00:00Z" },
	} as WorkloadHostnameCertificateV1);
	await f.tick(1);
	expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
	expect(f.state?.phase).toBe("cleaning");
	await f.tick(13);
	expect(f.state).toMatchObject({
		phase: "failed",
		retainedFailure: { certificate: "certificate-invalid" },
		lastFailure: { kind: "Certificate", verb: "certificate-invalid" },
	});
	expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
	expect(
		await Promise.all(
			retained.map(
				async (kind, index) =>
					(await f.client.read(kind, names[index] ?? ""))?.metadata?.uid,
			),
		),
	).toEqual(uids);
	expect(
		remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
	).toHaveLength(0);
});

it("durably retries route closure and scales down after a rejected multi-service hostname preflight", async () => {
	const f = fixture(
		{ registry: workloadRegistryFixture() },
		{ configuration: hostnameConfiguration("multi") },
	);
	await f.tick(9);
	const verified = f.state?.verified;
	assert(verified?.deployment);
	const deployments = [...f.resources].filter(([key]) =>
		key.startsWith("Deployment/"),
	);
	expect(deployments.length).toBeGreaterThan(0);
	Object.assign(f.options, { policy: hostnameTestPolicy });
	f.seed({
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			namespace: "workload-test",
			name: hostnameCertificateName,
			uid: "foreign-secret",
			resourceVersion: "1",
		},
	});
	f.setManagement({
		...f.management,
		status: "available",
		revision: 2,
		workloadRevision: 2,
		fence: 2,
	});
	await f.tick(2);
	expect(f.state).toMatchObject({
		phase: "closing",
		candidate: verified,
		retainedFailure: { rollbackRouteRejected: true },
	});
	const remove = vi.spyOn(f.client, "delete");
	remove.mockRejectedValueOnce(new WorkloadKubernetesError("conflict"));
	await f.tick(1);
	expect(f.state).toMatchObject({
		phase: "closing",
		attempts: 1,
		lastFailure: { reason: "kubernetes_conflict", attempts: 1 },
	});
	f.roundTripState();
	const ingress = await f.client.read("Ingress", hostnameWorkloadName);
	assert(ingress);
	f.seed({
		...ingress,
		metadata: {
			...ingress.metadata,
			annotations: {
				...ingress.metadata?.annotations,
				"agent-infra.agora.io/fence": "4",
			},
		},
	});
	await f.tick(1);
	expect(f.state).toMatchObject({
		phase: "closing",
		attempts: 2,
		retainedFailure: { rollbackRouteRejected: true },
	});
	expect(remove).toHaveBeenCalledTimes(1);
	expect(
		(await f.client.read("Ingress", hostnameWorkloadName))?.metadata?.uid,
	).toBe(ingress.metadata?.uid);
	f.seed(ingress);
	await f.tick(3);
	expect(f.state).toMatchObject({
		phase: "failed",
		candidate: verified,
		retainedFailure: { rollbackRouteRejected: true },
	});
	f.setManagement({
		...f.management,
		status: "disabled",
		desiredState: "stopped",
		revision: 3,
		workloadRevision: 3,
		fence: 3,
	});
	await f.tick(7);
	expect(f.state).toMatchObject({ phase: "stopped", fence: 3 });
	for (const [key, original] of deployments) {
		expect(f.resources.get(key)).toMatchObject({
			metadata: {
				uid: original.metadata?.uid,
				annotations: { "agent-infra.agora.io/fence": "3" },
			},
			spec: { replicas: 0 },
		});
	}
	expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
	expect(
		remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
	).toHaveLength(0);
});

it.each(["complete", "active", "wrong owner"] as const)(
	"checks migration Pod ownership and completion during stop (%s)",
	async (mode) => {
		const base = hostnameConfiguration("multi");
		assert("manifest" in base.source);
		const manifest = JSON.parse(base.source.manifest);
		manifest.resources.push({
			apiVersion: "batch/v1",
			kind: "Job",
			metadata: { name: "migrate" },
			spec: {
				backoffLimit: 1,
				activeDeadlineSeconds: 300,
				template: {
					metadata: { labels: { app: "migration" } },
					spec: {
						restartPolicy: "Never",
						containers: [
							{ name: "migrate", image: `sha256:${"d".repeat(64)}` },
						],
					},
				},
			},
		});
		const { f, ready } = await readyHostnameFixture({
			...base,
			source: { ...base.source, manifest: JSON.stringify(manifest) },
		});
		const job = [...f.resources.values()].find(
			(object) => object.kind === "Job",
		) as V1Job;
		assert(job?.metadata?.name && job.metadata.uid);
		const complete: V1Job = {
			...job,
			status: {
				succeeded: 1,
				conditions: [{ type: "Complete", status: "True" }],
			},
		};
		f.seed(complete);
		const pod: V1Pod = {
			apiVersion: "v1",
			kind: "Pod",
			metadata: {
				name: "migration-pod",
				namespace: job.metadata.namespace,
				uid: "migration-pod-uid",
				labels: job.spec?.template.metadata?.labels,
				ownerReferences: [
					{
						apiVersion: "batch/v1",
						kind: "Job",
						name: job.metadata.name,
						uid:
							mode === "wrong owner" ? "different-job-uid" : job.metadata.uid,
						controller: true,
					},
				],
			},
			status: { phase: mode === "active" ? "Running" : "Succeeded" },
		};
		f.seed(pod);
		const expired: WorkloadHostnameCertificateV1 = {
			...ready,
			status: { ...ready.status, notAfter: "2000-01-01T00:00:00Z" },
		};
		f.seed(expired);
		await f.tick(2);
		expect(f.state).toMatchObject({
			phase: "failed",
			retainedFailure: { certificate: "certificate-invalid" },
		});
		f.setManagement({
			...f.management,
			desiredState: "stopped",
			revision: 2,
			workloadRevision: 2,
			fence: 2,
		});
		await f.tick(9);
		expect(f.state).toMatchObject({
			phase: mode === "complete" ? "stopped" : "applying",
			fence: 2,
		});
		expect(await f.client.read("Job", job.metadata.name)).toMatchObject({
			metadata: { uid: job.metadata.uid },
		});
		expect(await f.client.read("Pod", "migration-pod")).toMatchObject({
			metadata: { uid: "migration-pod-uid" },
		});
	},
);

it("does not count certificate waits as Kubernetes conflicts", async () => {
	const f = fixture(
		{ registry: workloadRegistryFixture(), policy: hostnameTestPolicy },
		{ configuration: hostnameConfiguration() },
	);
	await f.tick(4);
	const certificate = await f.client.read(
		"Certificate",
		hostnameCertificateName,
	);
	assert(certificate);
	f.seed({
		...certificate,
		metadata: { ...certificate.metadata, creationTimestamp: new Date() },
	});
	await f.tick(5);
	expect(f.state).toMatchObject({
		phase: "observing",
		attempts: 0,
		certificateWait: { attempts: 5 },
	});
	expect(f.state?.lastFailure).toBeUndefined();
	f.roundTripState();
	vi.spyOn(f.client, "readMetadata").mockRejectedValueOnce(
		new WorkloadKubernetesError("conflict"),
	);
	await f.tick(1);
	expect(f.state).toMatchObject({
		phase: "observing",
		attempts: 0,
		certificateWait: { attempts: 5 },
	});
	expect(f.state?.lastFailure).toBeUndefined();
});

it("waits on the rejected revision and restores its route without reapplying it", async () => {
	const { f, ready } = await readyHostnameFixture();
	const before = f.state?.verifiedRevision;
	Object.assign(f.options, { registry: rejectedRegistry() });
	f.setManagement({
		...f.management,
		status: "available",
		revision: 2,
		workloadRevision: 2,
	});
	await f.tick(2);
	expect(f.state).toMatchObject({
		phase: "rejected",
		verifiedRevision: before,
	});
	const create = vi.spyOn(f.client, "create");
	const remove = vi.spyOn(f.client, "delete");
	f.seed({
		...ready,
		metadata: { ...ready.metadata, creationTimestamp: new Date() },
		status: {},
	} as WorkloadHostnameCertificateV1);
	await f.tick(4);
	expect(f.state).toMatchObject({
		phase: "observing",
		attempts: 0,
		verifiedRevision: before,
		certificateWait: { attempts: 4, resumeRejected: true },
	});
	expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
	f.roundTripState();
	f.seed(ready);
	await f.tick(1);
	expect(f.state).toMatchObject({
		phase: "rejected",
		verifiedRevision: before,
	});
	expect(await f.client.read("Ingress", hostnameWorkloadName)).not.toBeNull();
	expect(
		create.mock.calls.filter(([object]) => object.kind !== "Ingress"),
	).toHaveLength(0);
	expect(
		remove.mock.calls.filter(([object]) => object.kind !== "Ingress"),
	).toHaveLength(0);
});

it("persists certificate failure when same-tick route closure conflicts", async () => {
	const { f, ready } = await readyHostnameFixture();
	const remove = vi.spyOn(f.client, "delete");
	remove.mockRejectedValueOnce(new WorkloadKubernetesError("conflict"));
	f.seed({
		...ready,
		status: { ...ready.status, notAfter: "2000-01-01T00:00:00Z" },
	} as WorkloadHostnameCertificateV1);
	await f.tick(1);
	expect(remove).toHaveBeenCalledTimes(1);
	expect(f.state).toMatchObject({
		phase: "cleaning",
		attempts: 1,
		lastFailure: { reason: "kubernetes_conflict", attempts: 1 },
		retainedFailure: { certificate: "certificate-invalid" },
	});
	f.roundTripState();
	await f.tick(2);
	expect(await f.client.read("Ingress", hostnameWorkloadName)).toBeNull();
	expect(f.state).toMatchObject({
		phase: "failed",
		lastFailure: { kind: "Certificate", verb: "certificate-invalid" },
	});
	expect(
		remove.mock.calls.every(([resource]) => resource.kind === "Ingress"),
	).toBe(true);
});

it.each([false, true])(
	"keeps the verified migration Job and policy on certificate expiry (newer fence %s)",
	async (newerFence) => {
		const configuration = hostnameConfiguration("multi");
		assert("manifest" in configuration.source);
		const manifest = JSON.parse(configuration.source.manifest as string);
		manifest.resources.push({
			apiVersion: "batch/v1",
			kind: "Job",
			metadata: { name: "migrate" },
			spec: {
				backoffLimit: 1,
				activeDeadlineSeconds: 300,
				template: {
					metadata: { labels: { app: "migration" } },
					spec: {
						restartPolicy: "Never",
						containers: [
							{ name: "migrate", image: `sha256:${"d".repeat(64)}` },
						],
					},
				},
			},
		});
		const { f, ready } = await readyHostnameFixture({
			...configuration,
			source: { ...configuration.source, manifest: JSON.stringify(manifest) },
		});
		const entry = [...f.resources.entries()].find(([key]) =>
			key.startsWith("Job/"),
		);
		assert(entry);
		const [jobKey, job] = entry;
		const policyKey = `NetworkPolicy/${job.metadata?.name}-network`;
		const policy = f.resources.get(policyKey);
		assert(policy);
		if (newerFence)
			f.seed({
				...job,
				metadata: {
					...job.metadata,
					annotations: {
						...job.metadata?.annotations,
						"agent-infra.agora.io/fence": "2",
					},
				},
			});
		const remove = vi.spyOn(f.client, "delete");
		f.seed({
			...ready,
			status: { ...ready.status, notAfter: "2000-01-01T00:00:00Z" },
		} as WorkloadHostnameCertificateV1);
		await f.tick(10);
		expect(f.state).toMatchObject({ phase: "failed" });
		expect(f.resources.get(jobKey)?.metadata?.uid).toBe(job.metadata?.uid);
		expect(f.resources.get(policyKey)?.metadata?.uid).toBe(
			policy.metadata?.uid,
		);
		expect(
			remove.mock.calls.every(([resource]) => resource.kind === "Ingress"),
		).toBe(true);
	},
);

describe("Session Service install listener port (#4199)", () => {
	const installConfiguration = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp",
		audience: "connection-api",
		egressProfile: { ref: "approved-egress", revision: "r1" },
		issuer: "https://connection.example.test/",
		oauthCallbackUrl: "https://platform.example.test/connection/callback",
	};
	const install = {
		port: 9443,
		workerOrigin: "https://install-worker.workload-test.svc:9444/",
		apiSelector: { component: "platform-api" },
		clientName: "Agent platform",
		configuration: installConfiguration,
		approval: {
			schemaVersion: 1 as const,
			configFingerprint:
				connectionSystemAccessFingerprintV1(installConfiguration),
			egressEnforced: true as const,
			source: { ref: "approval", revision: "r1" },
		},
		callbackAuthSecretRef: { name: "callback-auth", key: "auth" },
		workerCaSecretRef: { name: "worker-ca", key: "ca.crt" },
		tlsSecretForSandbox: () => ({
			name: "session-tls",
			certKey: "tls.crt",
			keyKey: "tls.key",
		}),
	};
	async function routed(
		ports: (runtimePort: number) => V1ServicePort[],
		options: { installEnabled: boolean; fence?: string; replaceUid?: boolean },
	) {
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "key",
			privateKey: keys.privateKey,
		};
		const f = fixture({
			policy: {
				...workloadTestPolicy,
				runtimeAuth: {
					workerId: signing.workerId,
					grantIssuer: signing.issuer,
					grantKeyId: signing.keyId,
					grantPublicKey: keys.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
					serviceTokenSecret: { name: "transport", key: "token" },
				},
			},
		});
		await f.tick(8);
		const ready = f.state;
		if (ready?.phase !== "ready") throw Error("Expected ready fixture");
		const deployment = validateAgentWorkloadDesiredV1(
			ready.candidate.deployment,
		);
		const sandbox = {
			schemaVersion: 1 as const,
			sandboxId: "00000000-0000-4000-8000-00000000000c",
			sessionId: "conversation-install",
			agentId: ready.agentId,
			principal: { kind: "user" as const, id: "actor-a" },
			channelId: "web",
			generation: 1,
			resourceName: "sandbox-00000000-0000-4000-8000-00000000000c",
			workspaceScope: "00000000-0000-4000-8000-00000000000c",
		};
		const labels = { ...sessionSandboxLabelsV1(sandbox) };
		const live = await f.client.create<V1Service>({
			apiVersion: "v1",
			kind: "Service",
			metadata: {
				name: sandbox.resourceName,
				namespace: f.options.policy.namespace,
				labels,
				annotations: {
					...sessionSandboxIdentityAnnotationsV1(sandbox),
					"agent-infra.agora.io/managed": "session-sandbox-v1",
					"agent-infra.agora.io/fence": options.fence ?? "1",
				},
			},
			spec: {
				type: "ClusterIP",
				selector: labels,
				ports: ports(deployment.service.port),
			},
		});
		const resolver = createProductionConversationRuntimeResolverV2({
			workload: f.options,
			signing,
			serviceToken: "synthetic-transport",
			...(options.installEnabled
				? { connectionInstallBootstrap: install }
				: {}),
		});
		return resolver({
			agentId: ready.agentId,
			conversationId: sandbox.sessionId,
			sessionGeneration: 1,
			workload: ready,
			signal: new AbortController().signal,
			purpose: "business",
			command: "session.status",
			sandboxResource: {
				sandbox,
				resourceFence: 1,
				desiredState: "running",
				status: "ready",
				policy: {
					namespace: f.options.policy.namespace,
					resourceConfigurationHash: workloadResourceConfigurationHashV1(
						f.options.policy,
					),
					configurationRevision: ready.sourceConfigurationRevision,
					workloadRevision: ready.sourceLifecycleRevision,
					managementFence: 1,
					imageDigest: deployment.imageDigest,
				},
				observation: {
					status: "ready",
					resources: [
						{
							kind: "Service",
							namespace: f.options.policy.namespace,
							name: sandbox.resourceName,
							uid: options.replaceUid
								? "replaced-service-uid"
								: (live.metadata?.uid ?? ""),
							resourceVersion: live.metadata?.resourceVersion ?? "",
						},
					],
				},
			},
		});
	}
	const runtimeOnly = (port: number) => [
		{ name: "runtime", port, targetPort: port },
	];
	// The exact port the Adapter renders from the deployment install config.
	const withInstall = (port: number) => [
		...runtimeOnly(port),
		{ name: "oauth", port: 9443, targetPort: 9443 },
	];

	it("routes a business call to a Session whose Service carries the deployed install port", async () => {
		await expect(
			routed(withInstall, { installEnabled: true }),
		).resolves.toMatchObject({
			baseUrl: expect.stringContaining(
				"sandbox-00000000-0000-4000-8000-00000000000c",
			),
		});
		// A Session without the install port still routes while the route is on.
		await expect(
			routed(runtimeOnly, { installEnabled: true }),
		).resolves.toMatchObject({ baseUrl: expect.any(String) });
	});

	it.each([
		[
			"an extra undeclared port",
			(port: number) => [
				...withInstall(port),
				{ name: "debug", port: 9229, targetPort: 9229 },
			],
		],
		[
			"a renamed install port",
			(port: number) => [
				...runtimeOnly(port),
				{ name: "admin", port: 9443, targetPort: 9443 },
			],
		],
		[
			"another install port number",
			(port: number) => [
				...runtimeOnly(port),
				{ name: "oauth", port: 9444, targetPort: 9444 },
			],
		],
		[
			"another install targetPort",
			(port: number) => [
				...runtimeOnly(port),
				{ name: "oauth", port: 9443, targetPort: 9090 },
			],
		],
		[
			"a UDP install port",
			(port: number) => [
				...runtimeOnly(port),
				{ name: "oauth", port: 9443, targetPort: 9443, protocol: "UDP" },
			],
		],
		[
			"the install port before runtime",
			(port: number) => [
				{ name: "oauth", port: 9443, targetPort: 9443 },
				...runtimeOnly(port),
			],
		],
	] as const)("still rejects %s", async (_name, ports) => {
		await expect(
			routed((port) => [...ports(port)], { installEnabled: true }),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
	});

	it("still rejects an old fence or a replaced Service UID", async () => {
		for (const options of [
			{ installEnabled: true, fence: "0" },
			{ installEnabled: true, replaceUid: true },
		])
			await expect(routed(withInstall, options)).rejects.toMatchObject({
				code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			});
	});

	it("keeps the single-port contract unchanged while the install route is off", async () => {
		await expect(
			routed(runtimeOnly, { installEnabled: false }),
		).resolves.toMatchObject({ baseUrl: expect.any(String) });
		await expect(
			routed(withInstall, { installEnabled: false }),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
	});
});

describe("SDK compatibility write admission", () => {
	it("reads retained capacity and admits only the original profile for new preparation", () => {
		const projectionInput = {
			agentId: "agent-fixture",
			configurationRevision: 1,
			imageDigest: `sha256:${"e".repeat(64)}`,
			imageRepository: "registry.example.test/codex",
			templateId: "codex",
			transport: "paseo-sdk-pod" as const,
		};
		const projection = sessionSandboxModelProjectionFixture(projectionInput);
		const binding = projection.standardTemplateBinding;
		const approved = {
			schemaVersion: 1 as const,
			imageDigest: binding.imageDigest,
			resourceProfileRef: workloadTestPolicy.resourceProfileRef,
			resourceConfigurationHash:
				workloadResourceConfigurationHashV1(workloadTestPolicy),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: "a".repeat(64),
		};
		const future = { ...approved, conformanceEvidenceHash: "b".repeat(64) };
		const state = {
			agentId: "agent-fixture",
			verified: {
				configuration: decodeAgentConfigurationRecordV3({
					schemaVersion: 3,
					agentId: projection.agentId,
					revision: projection.configurationRevision,
					source: {
						kind: "standard",
						templateId: "codex",
						imageDigest: binding.imageDigest,
						admissionRevision: "admitted",
						allowedEnvironmentKeys: [],
						allowedSecretKeys: [],
						platformManagedKeys: [],
						connectionEnabled: false,
					},
					modelConfiguration: {
						catalogRevision: projection.catalogRevision,
						defaultOptionId: projection.defaultOptionId,
						defaultReasoningLevel: projection.defaultReasoningLevel,
						options: projection.options.map(
							({ optionId, endpoint, modelId, reasoningLevels }) => ({
								optionId,
								endpointId: endpoint.endpointId,
								modelId,
								reasoningLevels,
							}),
						),
					},
					environment: [],
					secrets: [],
					channels: [],
					channelRevision: "channels-a",
				}),
			},
		} as WorkloadReconciliationStateV1;
		const newSession = (
			capacity: typeof approved,
			modelProjection?: typeof projection,
		) => {
			const worker = createSessionSandboxWorkerPolicyV1({
				policy: workloadTestPolicy,
				templateModelBindings: [binding],
				executionCapacityProfiles: [capacity],
				sdkSessionWriteApprovals: [{ binding, profile: approved }],
			});
			expect(
				worker.retainedCapacityCurrent?.(
					capacity.resourceConfigurationHash,
					capacity,
				),
			).toBe(true);
			return worker.selectCapacityResourceHash?.(
				{
					...state,
					verified: {
						...state.verified!,
						executionCapacity: capacity,
						modelProjection,
					},
				},
				1,
			);
		};
		expect(newSession(approved, projection)).toBe(
			approved.resourceConfigurationHash,
		);
		expect(newSession(future, projection)).toBeUndefined();
		expect(newSession(approved)).toBeUndefined();
		for (const change of [
			{ imageRepository: "registry.example.test/other-codex" },
			{ transport: undefined },
		]) {
			expect(
				newSession(
					approved,
					sessionSandboxModelProjectionFixture({
						...projectionInput,
						...change,
					}),
				),
			).toBeUndefined();
		}
	});
});
