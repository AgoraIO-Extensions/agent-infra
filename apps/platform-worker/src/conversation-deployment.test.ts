import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as runtimeIdentity from "@agent-infra/agent-runtime";
import {
	createAppliedRuntimeSkillDirectoryV1,
	pinCodexSessionExecutorEpochV1,
	registeredSessionPodToken,
	signExecutorControlV1,
	verifyCodexSessionExecutorBindingV1,
	verifyExecutorControlV1,
	verifyExecutorStartIdentityV1,
} from "@agent-infra/agent-runtime";
import {
	connectionConsumerProfileFingerprintV1,
	connectionSystemAccessFingerprintV1,
} from "@agent-infra/contracts/connection-consumer-profile";
import {
	type ExecutorInstanceMutationV2,
	type ExecutorInstanceStateV2,
	executorInstanceStartV2,
	RuntimeModelConfigurationV4Schema,
	RuntimeSkillHubBindingV1Schema,
} from "@agent-infra/contracts/runtime";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	claudePaseoScopeIdentityV1,
	createFakeModelCatalogAdapterV1,
	paseoStdioCandidateIdentityV1,
	previewCandidateAdoptionCoordinator,
	previewCandidateAdoptionMarker,
	previewCandidateReceiptDigest,
	projectRuntimeModelConfigurationV4,
	resolvePaseoStdioCandidateModelBindingV1,
	runtimeModelInjectionV4,
	validateRuntimeModelProjectionV4,
	writePreviewCandidateDecisionsV1,
} from "@agent-infra/model-catalog";
import {
	createWorkloadReconciliationV1,
	decideSessionSandboxDrainObservationV1,
	openCodeCompanionResourceProfileRefV1,
	type SessionSandboxDeletionProgressV1,
	type SessionSandboxObservationV1,
	type SessionSandboxReconciliationClaimV1,
	sessionSandboxFileExchangeTokenV1,
	transitionExecutorInstanceV2,
	type WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import { createSecretEncryptorV1 } from "@agent-infra/secret-store";
import { createWorkloadSecretKeyringDecryptorV1 } from "@agent-infra/secret-store/worker";
import type {
	KubernetesObject,
	V1ConfigMap,
	V1ContainerPort,
	V1NetworkPolicy,
	V1Pod,
	V1Secret,
	V1Service,
} from "@kubernetes/client-node";
import { describe, expect, it, vi } from "vitest";
import {
	assembleRuntimeHost,
	createRuntimeHostApp,
} from "../../agent-runtime-host/src/index.js";
import {
	sessionExecutorAttestationSecretKeyV1,
	sessionExecutorBindingSecretKeyV1,
} from "./codex-session-executor.js";
import {
	createRuntimeConnectionConsumerSnapshotV1,
	isRuntimeConnectionEnvironmentV1,
	runtimeConnectionConsumerAnnotation,
	runtimeConnectionInstallationRevisionEnvironment,
} from "./connection-consumer-projection.js";
import { sessionScopeAttestationV1 } from "./container-boundary-attestation.js";
import {
	createProductionConversationRuntimeResolverV2,
	createProductionSessionSandboxReceiverV1,
	createSessionSandboxResourceInputResolverV1,
	isCoreSandboxPodReplacedV1,
} from "./conversation-deployment.js";
import {
	fakeKubernetesApi,
	workloadDesiredFixture,
	workloadRegistryFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { createKubernetesRuntimeAdapterV1 } from "./kubernetes-runtime-adapter.js";
import { workloadResourceNameV1 } from "./kubernetes-runtime-comparison.js";
import { verifyPaseoStdioWithdrawalHostsV1 } from "./paseo-stdio-withdrawal.js";
import {
	sessionSandboxIdentityAnnotationsV1,
	sessionSandboxLabelsV1,
	sessionSandboxServiceTokenV1,
} from "./session-workload-adapter.js";
import { skillHubDeliveryIdentityV1 } from "./skill-hub-delivery.js";
import { nativeEgressFixture } from "./test-support/native-egress.js";
import { ordinarySessionStoreFixture } from "./test-support/ordinary-session-store.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxModelProjectionFixture,
	sessionSandboxRuntimeAuthFixture,
	sessionSandboxTemplateBindingFixture,
} from "./test-support/session-sandbox-v4.js";
import {
	createWorkloadReadinessAuthorizationV1,
	createWorkloadRuntimeProbeV1,
} from "./workload-deployment.js";
import { workloadEgressRulesV1 } from "./workload-network.js";
import {
	createWorkloadRuntimeV1,
	type SessionOwnerSecretSourceV1,
	type WorkloadRuntimeOptionsV1,
	workloadResourceConfigurationHashV1,
} from "./workload-runtime.js";

// Vitest runs outside the protected RuntimeHost launcher.
vi.mock("../../agent-runtime-host/src/process-protection.js", () => ({
	assertRuntimeProcessProtection: vi.fn(),
}));

/** 与 Agent Workload 共用的部署文件交换 origin（#3276）。 */
const fileExchangeOriginFixture = "http://platform-api.agent-infra.svc:3000";
// #3289：与 origin 成对的部署声明，端口等于 origin 端口。
const fileExchangeEgressFixture = [
	{
		destination: {
			namespace: "agent-infra",
			podLabels: { "app.kubernetes.io/component": "platform-api" },
		},
		port: 3000,
	},
];

it.each([
	"original",
	"replacement-pod",
	"replacement-pvc",
	"readiness",
	"old-host",
	"wrong-grant",
] as const)(
	"checks the live retained archive target and session readiness (%s)",
	async (change) => {
		const f = fixture();
		const signal = new AbortController().signal;
		const key = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "archive-fixture",
			privateKey: key.privateKey,
		};
		const fetchReadiness = vi.fn<typeof fetch>(async (url, init) => {
			const { grant, ...binding } = JSON.parse(String(init?.body));
			expect(String(url)).toMatch(/\/internal\/runtime\/v2\/readiness$/);
			expect(grant.token).toMatch(/^[^.]+[.][^.]+[.][^.]+$/);
			expect(binding).not.toHaveProperty("browserBinding");
			const verify = runtimeIdentity.createWorkloadReadinessVerifierV2({
				binding: {
					workerId: binding.workerId,
					agentId: binding.agentId,
					workloadRevision: binding.workloadRevision,
					fence: binding.fence,
					imageDigest: binding.imageDigest,
				},
				expectedIssuer: signing.issuer,
				publicKeys: new Map([[signing.keyId, key.publicKey]]),
			});
			const { grantId } = verify({ ...binding, grant }, signing.workerId);
			return Response.json({
				...binding,
				grantId: change === "wrong-grant" ? "another-grant" : grantId,
				core: "passed",
			});
		});
		const probeRuntime = vi.fn(
			createWorkloadRuntimeProbeV1({
				namespace: f.options.policy.namespace,
				workerId: signing.workerId,
				authorization: createWorkloadReadinessAuthorizationV1({
					...signing,
					serviceToken: sessionSandboxDeploymentTokenFixture,
				}),
				fetch: fetchReadiness,
			}),
		);
		const workload = {
			...f.options,
			probeRuntime,
			policy: {
				...f.options.policy,
				runtimeAuth: {
					...sessionSandboxRuntimeAuthFixture,
					workerId: signing.workerId,
					grantIssuer: signing.issuer,
					grantKeyId: signing.keyId,
					grantPublicKey: key.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
				},
			},
		};
		const receive = createProductionSessionSandboxReceiverV1(
			{ ...workload, probeRuntime: f.options.probeRuntime },
			{
				serviceToken: sessionSandboxDeploymentTokenFixture,
			},
		);
		await receive(f.claim, signal);
		const pod = await f.client.read<V1Pod>("Pod", f.claim.sandbox.resourceName);
		if (!pod?.metadata) throw new Error("Expected prepared Pod");
		const bindingVariable = pod.spec?.containers[0]?.env?.find(
			(variable) =>
				variable.name === "AGENT_INFRA_RUNTIME_ARCHIVE_READINESS_BINDING",
		);
		expect(JSON.parse(bindingVariable?.value ?? "{}")).toMatchObject({
			agentId: f.claim.sandbox.agentId,
			workerId: signing.workerId,
			fence: f.claim.resourceFence,
		});
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		await f.client.replace(pod);
		const observation = await receive(f.claim, signal);
		expect(observation.status).toBe("ready");
		probeRuntime.mockClear();
		const resolver = createProductionConversationRuntimeResolverV2({
			workload,
			signing,
			serviceToken: sessionSandboxDeploymentTokenFixture,
		});
		const resourceKind =
			change === "replacement-pod"
				? "Pod"
				: change === "replacement-pvc"
					? "PersistentVolumeClaim"
					: undefined;
		if (resourceKind) {
			const resource = f.resources.get(
				`${resourceKind}/${f.claim.sandbox.resourceName}`,
			);
			if (!resource?.metadata?.uid)
				throw new Error("Expected original observed resource");
			resource.metadata.uid = "same-name-replacement";
		}
		if (change === "readiness")
			fetchReadiness.mockResolvedValue(new Response(null, { status: 403 }));
		if (change === "old-host")
			fetchReadiness.mockResolvedValue(new Response(null, { status: 404 }));
		const target = resolver({
			signal,
			purpose: "control",
			command: "session.status",
			requireSandboxObservation: true,
			archiveRecovery: true,
			agentId: f.claim.sandbox.agentId,
			conversationId: f.claim.sandbox.sessionId,
			principal: f.claim.sandbox.principal,
			sessionGeneration: f.claim.sandbox.generation,
			workload: null,
			sandboxResource: {
				sandbox: f.claim.sandbox,
				policy: f.claim.policy,
				observation,
				resourceFence: f.claim.resourceFence + 1,
				desiredState: "stopped",
				status: "observed",
				controlSource: {
					sandbox: f.claim.sandbox,
					policy: f.claim.policy,
					observation,
					resourceFence: f.claim.resourceFence,
					deployment: f.claim.deployment,
					modelProjection: f.claim.modelProjection,
				},
			},
		});
		if (change === "original") {
			const verified = await target;
			expect(fetchReadiness.mock.calls[0]?.[0]).toBe(
				`${verified.baseUrl}/internal/runtime/v2/readiness`,
			);
			expect(verified.archiveTarget).toMatchObject({
				resourceFence: f.claim.resourceFence + 1,
				sourceResourceFence: f.claim.resourceFence,
				podUid: expect.any(String),
				pvcUid: expect.any(String),
			});
			expect(probeRuntime).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					archiveSession: expect.objectContaining({
						sandboxId: f.claim.sandbox.sandboxId,
					}),
				}),
			);
		} else {
			await expect(target).rejects.toMatchObject({
				code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			});
			expect(probeRuntime).toHaveBeenCalledTimes(resourceKind ? 0 : 1);
			expect(fetchReadiness).toHaveBeenCalledTimes(resourceKind ? 0 : 1);
			if (!resourceKind)
				expect(String(fetchReadiness.mock.calls[0]?.[0])).toMatch(
					/\/internal\/runtime\/v2\/readiness$/,
				);
		}
	},
);

function fixture(driver: "codex" | "claude" = "codex") {
	const api = fakeKubernetesApi();
	let podReads = 0;
	const client = {
		...api.client,
		async read<T extends KubernetesObject>(
			kind: Parameters<typeof api.client.read>[0],
			name: string,
		): Promise<T | null> {
			if (kind === "Pod") podReads += 1;
			return api.client.read<T>(kind, name);
		},
		async deleteResult(resource: Parameters<typeof api.client.delete>[0]) {
			await api.client.delete(resource);
			return "acknowledged" as const;
		},
	};
	const deployment = workloadDesiredFixture(1, "agent-a", "internal-only");
	const options: WorkloadRuntimeOptionsV1 = {
		workerId: "worker-a",
		client,
		policy: {
			...workloadTestPolicy,
			codexContainerBoundaryEnabled: true,
			runtimeAuth: sessionSandboxRuntimeAuthFixture,
		},
		registry: workloadRegistryFixture(),
		admissionPolicyRef: "policy-a",
		registrySubjectRef: "subject-a",
		templateModelBindings: [
			sessionSandboxTemplateBindingFixture(deployment.imageDigest, driver),
		],
		decryptor: {
			decrypt: async () => ({
				outcome: "failed",
				code: "SECRET_KEY_UNAVAILABLE",
			}),
		},
		probeRuntime: async () => ({ core: "passed", capabilities: {} }),
	};
	const modelProjection = sessionSandboxModelProjectionFixture({
		agentId: deployment.agentId,
		configurationRevision: deployment.configRevision,
		imageDigest: deployment.imageDigest,
		driver,
	});
	const claim: SessionSandboxReconciliationClaimV1 = {
		schemaVersion: 1,
		operation: "conversation.sandbox.reconcile.v1",
		execution: null,
		itemId: "resource-intent-a",
		leaseOwner: "worker-a",
		deliveryFence: 7,
		resourceFence: 3,
		resourceStatus: "applying",
		desiredState: "running",
		authorization: null,
		purpose: "prepare",
		drainComputeAllowed: false,
		lifecycle: null,
		sandbox: {
			schemaVersion: 1,
			agentId: "agent-a",
			sessionId: "conversation-a",
			sandboxId: "allocation-a",
			principal: { kind: "user", id: "actor-a" },
			channelId: "web",
			generation: 2,
			resourceName: "sandbox-allocation-a",
			workspaceScope: "allocation-a",
		},
		policy: {
			namespace: workloadTestPolicy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				options.policy,
			),
			configurationRevision: 1,
			workloadRevision: 1,
			managementFence: 1,
			imageDigest: deployment.imageDigest,
		},
		deployment,
		modelProjection,
		previousObservation: null,
	};
	return {
		...api,
		client,
		claim,
		options,
		podReads: () => podReads,
		receive: createProductionSessionSandboxReceiverV1(options, {
			serviceToken: sessionSandboxDeploymentTokenFixture,
		}),
	};
}

const browserSessionDeclaration = {
	schemaVersion: 1 as const,
	capabilityVersion: 1,
	operations: ["navigate", "observe", "interact"] as (
		| "navigate"
		| "observe"
		| "interact"
	)[],
	policy: {
		allowedOrigins: ["https://example.test/"],
		maxContexts: 1,
		maxTabs: 1,
		maxPages: 1,
		maxViewportWidth: 1280,
		maxViewportHeight: 800,
		maxConcurrentActions: 1,
		maxDownloads: 0,
		maxDownloadBytes: 0,
		maxUploadBytes: 0,
		maxScreenshotBytes: 0,
		maxBrowserDurationMs: 60000,
		maxRetainedProfileBytes: 8192,
		navigationTimeoutMs: 15000,
		actionTimeoutMs: 5000,
		requireSideEffectConfirmation: true as const,
		allowUserHandoff: false,
	},
};

const stdioMonitoringScenarios = [
	{ change: "unchanged", expired: false, channelChanged: false },
	{ change: "expired", expired: true, channelChanged: false },
	{ change: "channels", expired: false, channelChanged: true },
	{ change: "expired and channels", expired: true, channelChanged: true },
] as const;

it.each(
	(["codex", "claude", "pi", "opencode"] as const).flatMap((provider) =>
		stdioMonitoringScenarios.flatMap((scenario) =>
			(["before tick", "after observe"] as const).map((timing) => ({
				provider,
				...scenario,
				timing,
			})),
		),
	),
)(
	"Worker prepares and routes $provider stdio with $change $timing",
	async ({ provider, change, expired, channelChanged, timing }) => {
		const { previewCandidateAdoptionFixtureV1 } = await import(
			"./preview-candidate-adoption.fixture.js"
		);
		const f = fixture();
		const originalDeployment = validateAgentWorkloadDesiredV1(
			f.claim.deployment,
		);
		const runtimeManifest =
			provider === "claude"
				? {
						...originalDeployment.runtimeManifest,
						capabilities: {
							modelSelection: false,
							attachments: false,
							connection: false,
							resultFiles: true,
							supplementaryInstruction: false,
							browser: browserSessionDeclaration,
						},
					}
				: originalDeployment.runtimeManifest;
		const deployment = {
			...originalDeployment,
			runtimeManifest,
			registryAdmission: {
				...originalDeployment.registryAdmission,
				runtimeManifest,
			},
		};
		const signingKeys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "grant-key-a",
			privateKey: signingKeys.privateKey,
		};
		const policy = {
			...f.options.policy,
			namespace: "agent-infra-preview-p2",
			runtimeAuth: {
				...sessionSandboxRuntimeAuthFixture,
				grantPublicKey: signingKeys.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
			},
		};
		const time = Date.now();
		const preview = await previewCandidateAdoptionFixtureV1({
			agentId: deployment.agentId,
			userId: f.claim.sandbox.principal.id,
			imageDigest: deployment.imageDigest,
			configurationRevision: deployment.configRevision + 1,
			runtimeRevision: deployment.configRevision,
			validUntil: time + 60_000,
			time,
			stdioProvider: provider,
			capacityProfile: {
				resourceProfileRef: policy.resourceProfileRef,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			},
		});
		if (!preview.stdio) throw Error("Missing test binding");
		const installed = preview.stdio;
		const capacity = installed.capacity;
		const identity = paseoStdioCandidateIdentityV1(installed);
		const driver = provider === "opencode" ? "acp" : provider;
		const plainProjection = sessionSandboxModelProjectionFixture({
			agentId: deployment.agentId,
			configurationRevision: deployment.configRevision,
			imageDigest: deployment.imageDigest,
			templateId: provider,
			driver,
			...(provider !== "claude" && { transport: "paseo-sdk-pod" }),
		});
		const browserOnlyProjection =
			provider === "claude"
				? sessionSandboxModelProjectionFixture({
						agentId: deployment.agentId,
						configurationRevision: deployment.configRevision,
						imageDigest: deployment.imageDigest,
						templateId: provider,
						driver,
						transport: "paseo-sdk-pod",
						claudePaseoScope: claudePaseoScopeIdentityV1(preview.claude),
					})
				: plainProjection;
		const authority = {
			outcome: "found" as const,
			authorizationRevision: "scope-a",
			configurationRevision: deployment.configRevision + 1,
			runtimeRevision: deployment.configRevision,
			source: {
				kind: "standard" as const,
				templateId: provider,
				imageDigest: deployment.imageDigest,
				admissionRevision: "admitted",
				allowedEnvironmentKeys: [],
				allowedSecretKeys: [],
				platformManagedKeys: [],
				connectionEnabled: false,
			},
		};
		const readAuthority = vi.fn(async (input?: { expiresAtMs?: number }) => {
			if (input?.expiresAtMs !== undefined && input.expiresAtMs <= Date.now())
				return { outcome: "unavailable" as const };
			return authority;
		});
		const options: WorkloadRuntimeOptionsV1 = {
			...f.options,
			policy,
			client: { ...f.client, namespace: policy.namespace },
			templateModelBindings: [plainProjection.standardTemplateBinding],
			paseoStdioCandidate: installed,
			executionCapacityProfiles: [capacity],
			...(provider === "claude" && { claudePaseoCandidate: preview.claude }),
			readStandardTemplateReleaseAuthority: readAuthority,
		};
		const signal = new AbortController().signal;
		const configuration = {
			schemaVersion: 3 as const,
			agentId: deployment.agentId,
			revision: deployment.configRevision,
			source: authority.source,
			modelConfiguration: {
				catalogRevision: plainProjection.catalogRevision,
				defaultOptionId: plainProjection.defaultOptionId,
				defaultReasoningLevel: plainProjection.defaultReasoningLevel,
				options: plainProjection.options.map(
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
			channelRevision: "channels-1",
		};
		const modelCatalog = createFakeModelCatalogAdapterV1({
			schemaVersion: 1,
			revision: plainProjection.catalogRevision,
			validUntil: time + 600_000,
			endpoints: plainProjection.options.map((option) => option.endpoint),
		});
		const resolved = resolvePaseoStdioCandidateModelBindingV1(
			installed,
			options.templateModelBindings ?? [],
			{
				agentId: configuration.agentId,
				revision: authority.configurationRevision,
				runtimeRevision: authority.runtimeRevision,
				userId: f.claim.sandbox.principal.id,
				source: authority.source,
			},
			time,
		);
		if (!resolved) throw new Error("Missing admitted template binding");
		const projection = await projectRuntimeModelConfigurationV4({
			configuration,
			catalog: modelCatalog,
			standardTemplateBinding: resolved,
			signal,
		});
		const { fingerprint, ...content } = projection;
		const changedSource = (sourceCommit?: string) => {
			const tampered = {
				...content,
				standardTemplateBinding: {
					...projection.standardTemplateBinding,
					paseoStdioCandidate: { ...identity, sourceCommit },
				},
			};
			return {
				...tampered,
				fingerprint: createHash("sha256")
					.update(JSON.stringify(tampered))
					.digest("hex"),
			};
		};
		const otherSource = changedSource("c".repeat(40));
		const missingSource = changedSource();
		expect(otherSource.fingerprint).not.toBe(fingerprint);
		expect(() =>
			validateRuntimeModelProjectionV4({ ...otherSource, fingerprint }),
		).toThrow();
		const historical = JSON.parse(JSON.stringify(missingSource));
		expect(validateRuntimeModelProjectionV4(historical)).toEqual(historical);
		await expect(
			projectRuntimeModelConfigurationV4({
				configuration,
				catalog: modelCatalog,
				standardTemplateBinding: missingSource.standardTemplateBinding,
				signal,
			}),
		).rejects.toThrow();
		const claim = {
			...f.claim,
			deployment,
			modelProjection: projection,
			policy: {
				...f.claim.policy,
				namespace: policy.namespace,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			},
		};
		const receiver = (input: WorkloadRuntimeOptionsV1) =>
			createProductionSessionSandboxReceiverV1(input, {
				serviceToken: sessionSandboxDeploymentTokenFixture,
			});
		for (const rejected of [
			{ ...claim, modelProjection: plainProjection },
			{ ...claim, modelProjection: browserOnlyProjection },
			{ ...claim, modelProjection: missingSource },
			{ ...claim, modelProjection: otherSource },
			{ ...claim, modelProjection: changedSource("0".repeat(40)) },
			{
				...claim,
				sandbox: {
					...claim.sandbox,
					principal: { kind: "user" as const, id: "other-user" },
				},
			},
		])
			await expect(
				receiver(options)(
					rejected,
					signal,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					() => {},
				),
			).rejects.toMatchObject({
				code: "policy",
			});
		await expect(
			receiver({
				...options,
				paseoStdioCandidate: undefined,
				claudePaseoCandidate: undefined,
			})(claim, signal),
		).rejects.toMatchObject({ code: "policy" });
		expect(f.writes).toHaveLength(0);
		await expect(receiver(options)(claim, signal)).rejects.toMatchObject({
			code: "policy",
		});
		const beforeWrite = vi.fn();
		const initial = await receiver(options)(
			claim,
			signal,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			beforeWrite,
		);
		expect(beforeWrite).toHaveBeenCalled();
		const secret = f.resources.get(
			`Secret/${claim.sandbox.resourceName}`,
		) as V1Secret;
		const encodedModel = secret.data?.["model-config"];
		const model =
			secret.stringData?.["model-config"] ??
			(encodedModel && Buffer.from(encodedModel, "base64").toString("utf8"));
		const decoded = RuntimeModelConfigurationV4Schema.parse(
			JSON.parse(model ?? "null"),
		);
		expect(decoded).toMatchObject({
			paseoStdioCandidate: {
				...identity,
				sourceCommit: "a".repeat(40),
			},
		});
		for (const binding of [plainProjection, browserOnlyProjection]) {
			expect(
				RuntimeModelConfigurationV4Schema.parse(
					JSON.parse(runtimeModelInjectionV4(binding).configuration),
				),
			).not.toHaveProperty("paseoStdioCandidate");
		}
		for (const sourceCommit of [
			"0".repeat(40),
			identity.sha256,
			"a".repeat(39),
		]) {
			expect(
				RuntimeModelConfigurationV4Schema.safeParse({
					...decoded,
					paseoStdioCandidate: { ...identity, sourceCommit },
				}).success,
			).toBe(false);
		}

		const pod = f.resources.get(`Pod/${claim.sandbox.resourceName}`) as V1Pod;
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const ready = await receiver(options)(
			{ ...claim, previousObservation: initial },
			signal,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			beforeWrite,
		);
		expect(ready.status).toBe("ready");
		const agent = createKubernetesRuntimeAdapterV1({
			client: options.client,
			policy,
			modelProjection: projection,
			standardTemplateBinding: projection.standardTemplateBinding,
			probe: async () => true,
		});
		const agentIdentity = await agent.apply(deployment);
		if (!agentIdentity || agentIdentity === "pending")
			throw Error("Missing Agent workload");
		await agent.promote(deployment, agentIdentity);

		const version = {
			configuration,
			deployment,
			modelProjection: projection,
			executionCapacity: capacity,
		};
		const workload: WorkloadReconciliationStateV1 = {
			schemaVersion: 1,
			agentId: deployment.agentId,
			sourceConfigurationRevision: deployment.configRevision,
			sourceLifecycleRevision: 1,
			revision: 1,
			fence: 1,
			phase: "ready",
			candidate: version,
			verified: version,
			verifiedRevision: 1,
			identity: agentIdentity,
			rollback: false,
			failureCode: null,
			attempts: 0,
		};
		const route = (worker: WorkloadRuntimeOptionsV1) =>
			createProductionConversationRuntimeResolverV2({
				workload: {
					...worker,
					fetch: async () => new Response("ok"),
					modelCatalog: modelCatalog,
				},
				signing,
				serviceToken: sessionSandboxDeploymentTokenFixture,
			});
		const browserDeadline = time + 30_000;
		const readBrowserRelease = vi.fn(async () => ({
			kind: "standard" as const,
			validUntil: browserDeadline,
			candidateUserId: f.claim.sandbox.principal.id,
		}));
		const resolve = route({
			...options,
			readStandardBrowserRelease: readBrowserRelease,
		});
		const podUid = ready.resources.find(
			(resource) => resource.kind === "Pod",
		)?.uid;
		if (!podUid) throw Error("Missing registered Session Pod");
		const sandboxResource = {
			sandbox: claim.sandbox,
			resourceFence: claim.resourceFence,
			status: "ready" as const,
			desiredState: "running" as const,
			policy: claim.policy,
			observation: ready,
			paseoStdioCandidate: identity,
		};
		const request = {
			agentId: claim.sandbox.agentId,
			conversationId: claim.sandbox.sessionId,
			sessionGeneration: claim.sandbox.generation,
			purpose: "business" as const,
			command: "turn.submit" as const,
			principal: claim.sandbox.principal,
			workload,
			signal,
			sandboxResource,
			candidateBusinessDecision: true as const,
			reuseSignedReadiness: true as const,
		};
		for (const denied of [
			{ ...request, candidateBusinessDecision: undefined },
			{ ...request, principal: { kind: "user" as const, id: "other-user" } },
			{
				...request,
				sandboxResource: { ...sandboxResource, paseoStdioCandidate: undefined },
			},
			{
				...request,
				workload: {
					...workload,
					candidate: { ...version, modelProjection: browserOnlyProjection },
				},
			},
		])
			await expect(resolve(denied)).rejects.toMatchObject({
				code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
				notSent: true,
			});
		const acceptedRoute = await resolve(request);
		expect(acceptedRoute.baseUrl).toContain(claim.sandbox.resourceName);

		if (provider === "claude") {
			const browserProbe = vi.fn(async () => ({
				core: "passed" as const,
				capabilities: {
					modelSelection: false,
					attachments: false,
					resultFiles: true,
					connection: false,
					supplementaryInstruction: false,
				},
			}));
			const finalRequest = { ...request, reuseSignedReadiness: undefined };
			await expect(
				route({
					...options,
					probeRuntime: browserProbe,
					readStandardBrowserRelease: readBrowserRelease,
				})(finalRequest),
			).resolves.toMatchObject({ baseUrl: acceptedRoute.baseUrl });
			const readDeniedRelease = vi.fn(async () => ({
				kind: "standard" as const,
				validUntil: 1,
			}));
			browserProbe.mockClear();
			const denied = route({
				...options,
				probeRuntime: browserProbe,
				readStandardBrowserRelease: readDeniedRelease,
			});
			await expect(denied(finalRequest)).rejects.toMatchObject({
				code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
				notSent: true,
			});
			expect(readDeniedRelease).toHaveBeenCalledWith(
				expect.objectContaining({ templateId: "claude" }),
				f.claim.sandbox.principal.id,
				expect.objectContaining({
					currentConfigurationRevision: deployment.configRevision + 1,
				}),
			);
			expect(browserProbe).not.toHaveBeenCalledWith(
				expect.objectContaining({ sessionSandboxId: claim.sandbox.sandboxId }),
			);
		}

		// The same Agent retains an ordinary Session under its own frozen
		// Driver and Pod while a newly created Session uses the candidate.
		const originalSandboxId = "31ee8baa-4570-41de-b748-4d52ab0f88d2";
		const oldSandbox = {
			...claim.sandbox,
			sessionId: "ordinary-conversation",
			sandboxId: originalSandboxId,
			resourceName: `sandbox-${originalSandboxId}`,
			workspaceScope: originalSandboxId,
		};
		const ordinaryWorker = {
			...options,
			paseoStdioCandidate: undefined,
			claudePaseoCandidate: undefined,
		};
		const receiveOld = receiver(ordinaryWorker);
		const oldClaim = {
			...claim,
			sandbox: oldSandbox,
			modelProjection: plainProjection,
		};
		const oldInitial = await receiveOld(oldClaim, signal);
		const oldPod = f.resources.get(`Pod/${oldSandbox.resourceName}`) as V1Pod;
		oldPod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const oldReady = await receiveOld(
			{ ...oldClaim, previousObservation: oldInitial },
			signal,
		);
		const oldSource = {
			sandbox: oldSandbox,
			resourceFence: oldClaim.resourceFence,
			policy: oldClaim.policy,
			observation: oldReady,
			deployment,
			modelProjection: plainProjection,
		};
		const agentPod = f.resources.get(
			`Pod/${workloadResourceNameV1(deployment.agentId)}-0`,
		) as V1Pod;
		const hostPodUid = agentPod.metadata?.uid;
		if (!hostPodUid) throw Error("Missing registered Agent Pod");
		const oldRequest = {
			...request,
			conversationId: oldSandbox.sessionId,
			candidateBusinessDecision: undefined,
			sandboxResource: {
				...oldSource,
				status: "ready" as const,
				desiredState: "running" as const,
				retainedPaseoSource: oldSource,
				retainedOrdinaryBusiness: true as const,
			},
		};
		await expect(resolve(oldRequest)).resolves.toMatchObject({
			baseUrl: expect.stringContaining(oldSandbox.resourceName),
		});
		await expect(
			route({ ...options, executionCapacityProfiles: [] })(oldRequest),
		).rejects.toMatchObject({ notSent: true });

		await expect(
			resolve({ ...oldRequest, command: "session.status" }),
		).resolves.not.toHaveProperty("originalStatusOnly");
		await expect(
			resolve({ ...oldRequest, purpose: "control", command: "turn.stop" }),
		).resolves.toMatchObject({
			baseUrl: expect.stringContaining(oldSandbox.resourceName),
		});
		await expect(
			resolve({
				...oldRequest,
				sandboxResource: {
					...oldRequest.sandboxResource,
					retainedPaseoSource: undefined,
				},
			}),
		).rejects.toMatchObject({ notSent: true });
		let agentReady = true;
		const agentProbe = vi.fn(async ({ baseUrl }: { baseUrl: string }) => ({
			core:
				baseUrl.includes(workloadResourceNameV1(deployment.agentId)) &&
				!agentReady
					? ("failed" as const)
					: ("passed" as const),
			capabilities: {},
		}));
		const cachedRoute = route({ ...options, probeRuntime: agentProbe });
		if (!oldPod.metadata?.uid) throw new Error("Missing original ordinary Pod");
		const registered = {
			...oldRequest,
			registeredRuntime: { hostPodUid, sessionPodUid: oldPod.metadata.uid },
		};
		for (const command of [
			"turn.submit",
			"turn.supplement",
			"native-capability.invoke",
			"session.status",
		] as const) {
			agentReady = true;
			await expect(
				cachedRoute({ ...registered, command }),
			).resolves.not.toHaveProperty("originalStatusOnly");
			await expect(
				cachedRoute({ ...registered, command }),
			).resolves.not.toHaveProperty("originalStatusOnly");
			agentProbe.mockClear();
			agentReady = false;
			const final = cachedRoute({
				...registered,
				command,
				reuseSignedReadiness: undefined,
			});
			if (command === "session.status")
				await expect(final).resolves.toMatchObject({
					originalStatusOnly: true,
				});
			else await expect(final).rejects.toMatchObject({ notSent: true });
			expect
				.soft(
					agentProbe.mock.calls.some(([probe]) =>
						probe.baseUrl.includes(workloadResourceNameV1(deployment.agentId)),
					),
				)
				.toBe(true);
		}

		const candidateRenewalRequest = {
			...request,
			registeredRuntime: { hostPodUid, sessionPodUid: podUid },
			workload: null,
			sandboxResource: {
				...sandboxResource,
				retainedPaseoSource: {
					...sandboxResource,
					deployment,
					modelProjection: projection,
				},
			},
		};
		const withdrawnApprovals: readonly Partial<WorkloadRuntimeOptionsV1>[] = [
			{ templateModelBindings: [] },
			{ executionCapacityProfiles: [] },
			{
				readStandardTemplateReleaseAuthority: async () => ({
					...authority,
					runtimeRevision: authority.runtimeRevision + 1,
				}),
			},
			{
				readStandardTemplateReleaseAuthority: async () => ({
					...authority,
					source: {
						...authority.source,
						imageDigest: `sha256:${"f".repeat(64)}`,
					},
				}),
			},
		];
		const monitorRuntime = createWorkloadRuntimeV1({
			...options,
			fetch: async () => new Response("ok"),
			modelCatalog,
		});
		const observeWorkload = vi.spyOn(monitorRuntime, "observe");
		const promote = monitorRuntime.promote;
		const promoteWorkload = vi.spyOn(monitorRuntime, "promote");
		const management = {
			schemaVersion: 1,
			agentId: deployment.agentId,
			applicationId: "application-a",
			applicantId: "owner-a",
			ownerIds: [oldSandbox.principal.id],
			availability: [],
			decisionReason: null,
			revision: 1,
			workloadRevision: 1,
			fence: 1,
			status: "available",
			desiredState: "running",
			serviceAvailability: "ready",
			approvalRevision: 1,
			failureCode: null,
		} as const;
		let monitored = workload;
		const monitor = createWorkloadReconciliationV1({
			runtime: monitorRuntime,
			store: {
				async runNext(_workerId, step) {
					monitored = await monitorRuntime.runReconciliationStep(
						monitored,
						() =>
							step({
								state: monitored,
								configuration,
								management,
								traceId: "expiry-monitor-trace",
								requestId: "expiry-monitor-request",
							}),
					);
					return "advanced";
				},
			},
		});
		const resolveMonitoredCandidate = route({
			...options,
			readStandardBrowserRelease: async () => ({
				...(await readBrowserRelease()),
				validUntil: identity.validUntil,
			}),
		});
		const wallClock = vi
			.spyOn(Date, "now")
			.mockReturnValue(identity.validUntil - 1);
		try {
			const applyChange = () => {
				if (channelChanged) authority.configurationRevision += 1;
				if (expired) wallClock.mockReturnValue(identity.validUntil + 1);
			};
			for (const tick of [1, 2, 3, 4]) {
				if (tick === 2) {
					if (timing === "before tick") applyChange();
					else {
						promoteWorkload.mockImplementationOnce(async (...args) => {
							applyChange();
							return promote(...args);
						});
					}
				}
				const candidateAllowed = tick === 1 || (!expired && !channelChanged);
				await expect(monitor.tick("worker-a")).resolves.toBe("advanced");
				expect(
					monitored,
					`Workload on tick ${tick} with ${change} ${timing}`,
				).toMatchObject({
					phase: "ready",
					identity: agentIdentity,
					verified: version,
				});
				const store = await ordinarySessionStoreFixture({
					claim: oldClaim,
					observation: oldReady,
					workload: monitored,
					management,
					configurationRevision: authority.configurationRevision,
				});
				const ordinaryState = await store.readRuntimeState(false);
				const originalExecutionState = await store.readRuntimeState(true);
				if (!ordinaryState || !originalExecutionState)
					throw new Error("Missing original ordinary state");
				for (const retained of [ordinaryState, originalExecutionState]) {
					expect(retained).toMatchObject({
						retainedOrdinaryBusiness: true,
						retainedPaseoSource: {
							sandbox: oldSandbox,
							modelProjection: plainProjection,
							observation: oldReady,
						},
					});
				}
				for (const command of [
					"turn.submit",
					"execution.renew",
					"session.status",
				] as const) {
					const ordinaryRoute = await resolve({
						...registered,
						workload: monitored,
						sandboxResource:
							command === "turn.submit"
								? ordinaryState
								: originalExecutionState,
						command,
						reuseSignedReadiness: undefined,
					});
					expect(ordinaryRoute.baseUrl).toContain(oldSandbox.resourceName);
					expect(ordinaryRoute).not.toHaveProperty("originalStatusOnly");
				}
				await expect(
					resolve({
						...registered,
						workload: monitored,
						sandboxResource: originalExecutionState,
						purpose: "control",
						command: "turn.stop",
					}),
				).resolves.toMatchObject({
					baseUrl: expect.stringContaining(oldSandbox.resourceName),
				});
				const submitCandidate = resolveMonitoredCandidate({
					...request,
					workload: monitored,
				});
				const renewCandidate = () =>
					resolveMonitoredCandidate({
						...candidateRenewalRequest,
						workload: monitored,
						command: "execution.renew",
					});
				if (candidateAllowed) {
					await expect(submitCandidate).resolves.toMatchObject({
						baseUrl: acceptedRoute.baseUrl,
					});
					await expect(renewCandidate()).resolves.toMatchObject({
						businessRenewalValidUntil: identity.validUntil,
					});
				} else {
					await expect(submitCandidate).rejects.toMatchObject({
						code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
						notSent: true,
					});
					await expect(renewCandidate()).rejects.toMatchObject({
						code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
					});
					await expect(
						resolveMonitoredCandidate({
							...candidateRenewalRequest,
							workload: monitored,
							command: "session.status",
						}),
					).resolves.toMatchObject({
						baseUrl: acceptedRoute.baseUrl,
						originalStatusOnly: true,
					});
					await expect(
						resolveMonitoredCandidate({
							...candidateRenewalRequest,
							workload: monitored,
							purpose: "control",
							command: "turn.stop",
						}),
					).resolves.toMatchObject({ baseUrl: acceptedRoute.baseUrl });
				}
			}
			for (const invalid of withdrawnApprovals) {
				const denyOrdinary = route({ ...options, ...invalid });
				for (const command of ["turn.submit", "execution.renew"] as const)
					await expect(
						denyOrdinary({
							...registered,
							workload: monitored,
							command,
							reuseSignedReadiness: undefined,
						}),
					).rejects.toMatchObject({
						code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
					});
				await expect(
					denyOrdinary({
						...registered,
						workload: monitored,
						command: "session.status",
						reuseSignedReadiness: undefined,
					}),
				).resolves.toMatchObject({ originalStatusOnly: true });
				await expect(
					denyOrdinary({
						...registered,
						workload: monitored,
						purpose: "control",
						command: "turn.stop",
					}),
				).resolves.toMatchObject({
					baseUrl: expect.stringContaining(oldSandbox.resourceName),
				});
			}
			if (expired || channelChanged)
				await expect(
					createWorkloadRuntimeV1({ ...options, modelCatalog }).promote({
						...monitored,
						phase: "promoting",
					}),
				).rejects.toThrow("MODEL_CONFIGURATION_UNAVAILABLE");

			expect(observeWorkload).toHaveBeenCalledTimes(4);
			expect(promoteWorkload).toHaveBeenCalledTimes(4);
		} finally {
			wallClock.mockRestore();
		}

		const drain = {
			...drainClaim({ ...f, claim: oldClaim }, oldReady),
			sandbox: oldSandbox,
		};
		if (!drain.lifecycle) throw new Error("Missing original lifecycle");
		const lifecycle = {
			...drain.lifecycle,
			authority: {
				...drain.lifecycle.authority,
				managementRevision: management.revision,
				managementFence: management.fence,
				workloadRevision: management.workloadRevision,
			},
			reason: "idle_reclaim" as const,
			resumeRequested: true,
		};
		const progress = new Map<string, SessionSandboxDeletionProgressV1>();
		const stopped = await receiver(options)(
			{ ...drain, lifecycle },
			signal,
			async (entry) => {
				progress.set(entry.resource.kind, entry);
				return "committed";
			},
		);
		if (stopped.status !== "stopped" || !stopped.sourceStop?.retainedPVC)
			throw new Error("Expected original PVC");
		const resume: SessionSandboxReconciliationClaimV1 = {
			...oldClaim,
			resourceFence: drain.resourceFence,
			previousObservation: stopped,
			lifecycle: {
				...lifecycle,
				stopReceipt: stopped.sourceStop,
				deletionProgress: [...progress.values()],
			},
		};
		const writesBeforeResume = f.writes.length;
		const resumeClock = vi
			.spyOn(Date, "now")
			.mockReturnValue(identity.validUntil + (expired ? 1 : -1));
		try {
			const onWait = vi.fn();
			const stoppedStore = await ordinarySessionStoreFixture({
				claim: resume,
				observation: stopped,
				workload: monitored,
				management,
				configurationRevision: authority.configurationRevision,
			});
			const recovery = await stoppedStore.claimResume(onWait);
			expect(
				onWait,
				"Store waits instead of claiming the original PVC",
			).not.toHaveBeenCalled();
			expect(recovery).toMatchObject({
				modelProjection: plainProjection,
				lifecycle: {
					preparation: {
						generation: oldSandbox.generation,
						resourceFence: drain.resourceFence,
					},
				},
			});
			if (!recovery) throw new Error("Missing original PVC claim");
			for (const invalid of withdrawnApprovals)
				await expect(
					receiver({ ...options, ...invalid })(recovery, signal),
				).rejects.toMatchObject({ code: "policy" });
			expect(f.writes).toHaveLength(writesBeforeResume);
			const resumed = await receiver(options)(recovery, signal);
			expect(resumed).toMatchObject({
				status: "observed",
				resources: expect.arrayContaining([
					expect.objectContaining({
						kind: "PersistentVolumeClaim",
						uid: stopped.sourceStop.retainedPVC.uid,
					}),
				]),
			});
		} finally {
			resumeClock.mockRestore();
			authority.configurationRevision = deployment.configRevision + 1;
		}

		const rejectedRevisions = route({
			...options,
			readStandardTemplateReleaseAuthority: async () => ({
				...authority,
				runtimeRevision: deployment.configRevision + 1,
			}),
		});
		const replaced = route({
			...options,
			paseoStdioCandidate: {
				...installed,
				target: {
					...installed.target,
					installedAttempt: installed.target.installedAttempt + 1,
				},
			},
		});
		const withdrawn = route({
			...options,
			paseoStdioCandidate: undefined,
			claudePaseoCandidate: undefined,
		});
		for (const invalid of [rejectedRevisions, replaced, withdrawn])
			await expect(invalid(request)).rejects.toMatchObject({
				code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
				notSent: true,
			});

		await expect(
			resolve({ ...candidateRenewalRequest, command: "execution.renew" }),
		).resolves.toMatchObject({
			businessRenewalValidUntil:
				provider === "claude" ? browserDeadline : identity.validUntil,
		});
		for (const modelProjection of [missingSource, otherSource]) {
			await expect(
				resolve({
					...candidateRenewalRequest,
					command: "execution.renew",
					sandboxResource: {
						...candidateRenewalRequest.sandboxResource,
						paseoStdioCandidate:
							modelProjection.standardTemplateBinding.paseoStdioCandidate,
						retainedPaseoSource: {
							...candidateRenewalRequest.sandboxResource.retainedPaseoSource,
							modelProjection,
						},
					},
				}),
			).rejects.toMatchObject({ code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED" });
		}
		if (provider === "claude") {
			expect(readBrowserRelease).toHaveBeenCalledWith(
				expect.objectContaining({ templateId: "claude" }),
				f.claim.sandbox.principal.id,
				expect.objectContaining({
					resourceFence: claim.resourceFence,
					currentConfigurationRevision: deployment.configRevision + 1,
				}),
			);
			const missingBrowser = route(options);
			await expect(
				missingBrowser({
					...candidateRenewalRequest,
					command: "execution.renew",
				}),
			).rejects.toMatchObject({
				code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
			});
			await expect(
				missingBrowser({
					...candidateRenewalRequest,
					command: "session.status",
				}),
			).resolves.toMatchObject({ originalStatusOnly: true });
			await expect(
				missingBrowser({
					...candidateRenewalRequest,
					purpose: "control",
					command: "turn.stop",
				}),
			).resolves.toMatchObject({ baseUrl: acceptedRoute.baseUrl });
		}
		await expect(
			withdrawn({ ...candidateRenewalRequest, command: "execution.renew" }),
		).rejects.toMatchObject({
			code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
		});
		await expect(
			withdrawn({ ...candidateRenewalRequest, command: "session.status" }),
		).resolves.toMatchObject({
			baseUrl: acceptedRoute.baseUrl,
			originalStatusOnly: true,
		});
		await expect(
			withdrawn({
				...candidateRenewalRequest,
				purpose: "control",
				command: "turn.stop",
			}),
		).resolves.toMatchObject({
			baseUrl: acceptedRoute.baseUrl,
		});
		await expect(
			withdrawn({
				...candidateRenewalRequest,
				command: "session.status",
				registeredRuntime: {
					...candidateRenewalRequest.registeredRuntime,
					sessionPodUid: "replacement",
				},
			}),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });

		const { sha256: scopeSha256, validUntil } = identity;
		const original = {
			state: candidateRenewalRequest.sandboxResource,
			registeredRuntime: candidateRenewalRequest.registeredRuntime,
			registration: { podUid: hostPodUid },
		};
		const readOriginals = vi.fn(async () => [original]);
		let wrongGrant = false;
		const fetchOriginal = vi.fn<typeof fetch>(async (url, init) => {
			expect(url).toBe(
				`${acceptedRoute.baseUrl}/internal/runtime/v2/readiness`,
			);
			const { grant, ...request } = JSON.parse(String(init?.body));
			const verify = runtimeIdentity.createWorkloadReadinessVerifierV2({
				binding: {
					workerId: signing.workerId,
					agentId: deployment.agentId,
					workloadRevision: deployment.workloadRevision,
					fence: claim.resourceFence,
					imageDigest: deployment.imageDigest,
				},
				expectedIssuer: signing.issuer,
				publicKeys: new Map([[signing.keyId, signingKeys.publicKey]]),
			});
			const { grantId, issuedAt } = verify(
				{ ...request, grant },
				signing.workerId,
			);
			expect(issuedAt).toBeGreaterThanOrEqual(validUntil);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				`Bearer ${registeredSessionPodToken(
					sessionSandboxServiceTokenV1(
						sessionSandboxDeploymentTokenFixture,
						policy.namespace,
						claim.sandbox.sandboxId,
					),
					podUid,
				)}`,
			);
			return Response.json({
				...request,
				grantId: wrongGrant ? randomUUID() : grantId,
				core: "passed",
			});
		});
		const probeRuntime = createWorkloadRuntimeProbeV1({
			namespace: policy.namespace,
			workerId: signing.workerId,
			authorization: createWorkloadReadinessAuthorizationV1({
				...signing,
				serviceToken: sessionSandboxDeploymentTokenFixture,
			}),
			fetch: fetchOriginal,
		});
		const withdrawal = {
			workload: { ...ordinaryWorker, modelCatalog, probeRuntime },
			signing,
			serviceToken: sessionSandboxDeploymentTokenFixture,
			targetInput: installed.target,
			scope: { sha256: scopeSha256, validUntil },
			signal,
			readOriginals,
		};
		const { receipt } = preview;
		const withdrawalRecord = {
			exit: new Date(time).toISOString(),
			scope: {
				namespace: policy.namespace,
				paseoStdio: installed.target,
				identitySha256: scopeSha256,
				stdioBindingSha256: receipt.bindingSha256,
				validUntil,
			},
		};
		const encode = (data: unknown) =>
			Buffer.from(JSON.stringify(data)).toString("base64");
		const withdrawalMarker: V1Secret = {
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				name: previewCandidateAdoptionMarker,
				namespace: policy.namespace,
				uid: receipt.markerUid,
				resourceVersion: "2",
			},
			data: {
				state: Buffer.from("changing").toString("base64"),
				namespaceUid: Buffer.from(receipt.namespaceUid).toString("base64"),
				previousClaudePaseoAdoption: encode(receipt),
				claudePaseoWithdrawal: encode(withdrawalRecord),
			},
		};
		f.seed(withdrawalMarker);
		const retiredCoordinator: V1ConfigMap = {
			apiVersion: "v1",
			kind: "ConfigMap",
			metadata: {
				name: previewCandidateAdoptionCoordinator,
				namespace: policy.namespace,
				uid: "retired-coordinator",
				resourceVersion: "1",
				ownerReferences: [
					{
						apiVersion: "v1",
						kind: "Namespace",
						name: policy.namespace,
						uid: receipt.namespaceUid,
					},
				],
			},
			data: writePreviewCandidateDecisionsV1({
				gate: {
					namespaceUid: receipt.namespaceUid,
					installationId: receipt.installationId,
					markerUid: receipt.markerUid,
					markerVersion: "1",
					receiptSha256: previewCandidateReceiptDigest(receipt),
					scopeSha256,
				},
				open: false,
				retired: true,
				decisions: {},
			}),
		};
		f.seed(retiredCoordinator);
		const unavailable = "PASEO_STDIO_WITHDRAWAL_UNAVAILABLE";
		await expect(
			verifyPaseoStdioWithdrawalHostsV1({ ...withdrawal, workload: options }),
		).rejects.toThrow(unavailable);
		const writesBeforeWithdrawal = f.writes.length;
		const { sha256, checked } =
			await verifyPaseoStdioWithdrawalHostsV1(withdrawal);
		expect(checked).toBe(1);
		expect(readOriginals).toHaveBeenCalledWith({
			target: installed.target,
			scope: withdrawal.scope,
			sourceCommit: receipt.source,
		});
		expect(fetchOriginal).not.toHaveBeenCalled();
		const marker = f.resources.get(`Secret/${previewCandidateAdoptionMarker}`);
		if (!marker?.metadata)
			throw Error("Expected the protected withdrawal marker");
		marker.metadata.resourceVersion = "3";
		await expect(
			verifyPaseoStdioWithdrawalHostsV1({
				...withdrawal,
				expectedHostSet: sha256,
			}),
		).rejects.toThrow(unavailable);
		const withdrawalClock = vi.spyOn(Date, "now").mockReturnValue(validUntil);
		try {
			const mismatchedScope = { ...withdrawal.scope, sha256: "f".repeat(64) };
			const wrongInitialScope = {
				...withdrawal,
				scope: mismatchedScope,
				readOriginals: vi.fn(async () => []),
			};
			// Before the fix the same wrong input produced this empty host-set proof twice.
			const emptyWrongSet = createHash("sha256")
				.update(
					JSON.stringify({
						target: installed.target,
						scope: mismatchedScope,
						originals: [],
					}),
				)
				.digest("hex");
			await expect(
				verifyPaseoStdioWithdrawalHostsV1(wrongInitialScope),
			).rejects.toThrow(unavailable);
			await expect(
				verifyPaseoStdioWithdrawalHostsV1({
					...wrongInitialScope,
					expectedHostSet: emptyWrongSet,
				}),
			).rejects.toThrow(unavailable);
			expect(wrongInitialScope.readOriginals).not.toHaveBeenCalled();
			await expect(
				verifyPaseoStdioWithdrawalHostsV1({
					...withdrawal,
					targetInput: {
						...installed.target,
						installedAttempt: installed.target.installedAttempt + 1,
					},
				}),
			).rejects.toThrow(unavailable);
			const emptyWithdrawal = {
				...withdrawal,
				readOriginals: vi.fn(async () => []),
			};
			const coordinator = f.resources.get(
				`ConfigMap/${previewCandidateAdoptionCoordinator}`,
			) as V1ConfigMap | undefined;
			if (!coordinator?.data) throw Error("Expected the original coordinator");
			const closed = coordinator.data;
			coordinator.data = { gate: closed.gate ?? "", open: "true" };
			await expect(
				verifyPaseoStdioWithdrawalHostsV1(emptyWithdrawal),
			).rejects.toThrow(unavailable);
			expect(emptyWithdrawal.readOriginals).not.toHaveBeenCalled();
			coordinator.data = closed;
			const empty = await verifyPaseoStdioWithdrawalHostsV1(emptyWithdrawal);
			expect(empty.checked).toBe(0);
			await expect(
				verifyPaseoStdioWithdrawalHostsV1({
					...emptyWithdrawal,
					expectedHostSet: empty.sha256,
				}),
			).resolves.toEqual(empty);
			expect(fetchOriginal).not.toHaveBeenCalled();
			await expect(
				verifyPaseoStdioWithdrawalHostsV1({
					...withdrawal,
					expectedHostSet: sha256,
					targetInput: {
						...installed.target,
						installedAttempt: installed.target.installedAttempt + 1,
					},
				}),
			).rejects.toThrow(unavailable);
			if (provider === "claude")
				await expect(
					verifyPaseoStdioWithdrawalHostsV1({
						...withdrawal,
						expectedHostSet: sha256,
						workload: {
							...withdrawal.workload,
							claudePaseoCandidate: preview.claude,
						},
					}),
				).rejects.toThrow(unavailable);
			readOriginals.mockResolvedValueOnce([original]).mockResolvedValueOnce([]);
			await expect(
				verifyPaseoStdioWithdrawalHostsV1({
					...withdrawal,
					expectedHostSet: sha256,
				}),
			).rejects.toThrow(unavailable);
			expect(fetchOriginal).toHaveBeenCalledTimes(1);
			wrongGrant = true;
			await expect(
				verifyPaseoStdioWithdrawalHostsV1({
					...withdrawal,
					expectedHostSet: sha256,
				}),
			).rejects.toThrow(unavailable);
			wrongGrant = false;
			await expect(
				verifyPaseoStdioWithdrawalHostsV1({
					...withdrawal,
					expectedHostSet: sha256,
				}),
			).resolves.toEqual({ sha256, checked: 1 });
			expect(fetchOriginal).toHaveBeenCalledTimes(3);
			expect(f.writes).toHaveLength(writesBeforeWithdrawal);
		} finally {
			withdrawalClock.mockRestore();
		}
	},
);

it("renders only the named Claude candidate Session and retains its original Pod on withdrawal", async () => {
	const f = fixture("claude");
	const policy = { ...f.options.policy, namespace: "agent-infra-preview-p2" };
	const deployment = validateAgentWorkloadDesiredV1(f.claim.deployment);
	const uid = "12345678-abcd-1234-abcd-123456abcdef";
	const claudePaseoCandidate: NonNullable<
		WorkloadRuntimeOptionsV1["claudePaseoCandidate"]
	> = {
		schemaVersion: 1,
		imageRepository: "registry.example/preview/p2/agent-runtime-claude",
		target: {
			slot: "p2",
			clusterUid: uid,
			namespaceUid: uid,
			installationId: uid,
			agentId: deployment.agentId,
			configurationRevision: deployment.configRevision + 1,
			templateId: "claude",
			transport: "paseo-sdk-pod",
			imageDigest: deployment.imageDigest,
			browserDeclarationSha256: "c".repeat(64),
		},
		scope: {
			schemaVersion: 1,
			namespace: policy.namespace,
			source: "b".repeat(40),
			releaseRun: 123,
			attempt: 1,
			validUntil: Date.now() + 100_000,
			userIds: ["actor-a"],
		},
		capacity: {
			schemaVersion: 1,
			imageDigest: deployment.imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: "a".repeat(64),
		},
		preflight: "fixture",
		validation: {},
	};
	const modelProjection = sessionSandboxModelProjectionFixture({
		agentId: deployment.agentId,
		configurationRevision: deployment.configRevision,
		imageDigest: deployment.imageDigest,
		templateId: "claude",
		driver: "claude",
		transport: "paseo-sdk-pod",
		claudePaseoScope: claudePaseoScopeIdentityV1(claudePaseoCandidate),
	});
	const {
		transport: _,
		claudePaseoScope: _scope,
		...native
	} = modelProjection.standardTemplateBinding;
	const options: WorkloadRuntimeOptionsV1 = {
		...f.options,
		policy,
		client: { ...f.client, namespace: policy.namespace },
		templateModelBindings: [native],
		claudePaseoCandidate,
		readStandardTemplateReleaseAuthority: async () => ({
			outcome: "found",
			authorizationRevision: "scope-a",
			configurationRevision: deployment.configRevision + 1,
			source: {
				kind: "standard",
				templateId: "claude",
				imageDigest: deployment.imageDigest,
				admissionRevision: "admitted",
				allowedEnvironmentKeys: [],
				allowedSecretKeys: [],
				platformManagedKeys: [],
				connectionEnabled: false,
			},
		}),
	};
	const claim = {
		...f.claim,
		modelProjection,
		policy: {
			...f.claim.policy,
			namespace: policy.namespace,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		},
	};
	const signal = new AbortController().signal;
	const receiver = (input: WorkloadRuntimeOptionsV1) =>
		createProductionSessionSandboxReceiverV1(input, {
			serviceToken: sessionSandboxDeploymentTokenFixture,
		});
	await expect(
		receiver(options)(
			{
				...claim,
				sandbox: {
					...claim.sandbox,
					principal: { kind: "user", id: "other-user" },
				},
			},
			signal,
		),
	).rejects.toMatchObject({ code: "policy" });
	expect(f.writes).toHaveLength(0);
	await receiver(options)(claim, signal);
	const key = `Pod/${claim.sandbox.resourceName}`;
	const pod = structuredClone(f.resources.get(key)) as V1Pod;
	expect(pod.spec?.containers.map((container) => container.name)).toEqual([
		"runtime",
		"claude-paseo",
	]);
	const allocatedWrites = f.writes.length;
	await expect(
		receiver({ ...options, claudePaseoCandidate: undefined })(claim, signal),
	).rejects.toMatchObject({ code: "policy" });
	expect(f.writes).toHaveLength(allocatedWrites);
	expect(f.resources.get(key)).toEqual(pod);
});

it("only reports a replaced Core Pod when the recorded Sandbox identity still owns it", async () => {
	const f = fixture();
	const namespace = f.client.namespace;
	const identity = {
		agentId: "agent-a",
		sessionId: "conversation-a",
		sandboxId: "allocation-a",
		generation: 2,
	};
	const name = "sandbox-allocation-a";
	f.seed({
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			name,
			namespace,
			uid: "replacement-pod",
			resourceVersion: "1",
			labels: sessionSandboxLabelsV1(identity),
			annotations: {
				...sessionSandboxIdentityAnnotationsV1(identity),
				"agent-infra.agora.io/fence": "3",
				"agent-infra.agora.io/managed": "session-sandbox-v1",
			},
			ownerReferences: [
				{
					apiVersion: "agents.x-k8s.io/v1beta1",
					kind: "Sandbox",
					name,
					uid: "sandbox-uid",
					controller: true,
				},
			],
		},
	});
	const binding = {
		...identity,
		resourceFence: 3,
		pod: {
			kind: "Pod" as const,
			namespace,
			name,
			uid: "original-pod",
			resourceVersion: "1",
		},
		sandbox: {
			kind: "Sandbox" as const,
			namespace,
			name,
			uid: "sandbox-uid",
			resourceVersion: "1",
		},
	};

	await expect(isCoreSandboxPodReplacedV1(f.client, binding)).resolves.toBe(
		true,
	);
	const live = f.resources.get(`Pod/${name}`);
	if (!live?.metadata) throw new Error("Expected live Core Pod");
	live.metadata.uid = "original-pod";
	await expect(isCoreSandboxPodReplacedV1(f.client, binding)).resolves.toBe(
		false,
	);
	live.metadata.uid = "replacement-pod";
	if (!live.metadata.annotations) throw new Error("Expected Pod annotations");
	live.metadata.annotations["agent-infra.agora.io/fence"] = "4";
	await expect(isCoreSandboxPodReplacedV1(f.client, binding)).resolves.toBe(
		false,
	);
});

it.each([
	{ templateId: "opencode", driver: "acp", weighted: false },
	{ templateId: "opencode", driver: "acp", weighted: true },
	{ templateId: "opencode", driver: "acp", weighted: false, native: true },
	{ templateId: "claude", driver: "claude", weighted: false },
	{ templateId: "claude", driver: "claude", weighted: false, native: true },
	{ templateId: "pi", driver: "pi", weighted: false, native: true },
	{ templateId: "codex", driver: "codex", weighted: false },
	{ templateId: "codex", driver: "codex", weighted: false, native: true },
] as const)(
	"mounts the deployment files in the admitted $templateId runtime (weighted $weighted)",
	async (testCase) => {
		const { templateId, driver, weighted } = testCase;
		const native = "native" in testCase;
		const f = fixture();
		let nativeProject: string | undefined;
		const policy = {
			...f.options.policy,
			resources: {
				requests: { cpu: "100m", memory: "128Mi" },
				limits: { cpu: "1", memory: "2Gi" },
			},
		};
		const base = validateAgentWorkloadDesiredV1(f.claim.deployment);
		const deployment = {
			...base,
			resourceProfileRef: weighted
				? openCodeCompanionResourceProfileRefV1(policy.resourceProfileRef)
				: policy.resourceProfileRef,
		};
		const modelProjection = sessionSandboxModelProjectionFixture({
			agentId: deployment.agentId,
			configurationRevision: deployment.configRevision,
			imageDigest: deployment.imageDigest,
			templateId,
			driver,
			...(native ? {} : { transport: "paseo-sdk-pod" as const }),
		});
		const receive = createProductionSessionSandboxReceiverV1(
			{
				...f.options,
				policy,
				templateModelBindings: [modelProjection.standardTemplateBinding],
				maintenanceViews: {
					consumerDigests: new Set([
						`sha256:${"0".repeat(64)}`,
						deployment.imageDigest,
					]),
					reserve: async () => "claim-uid",
					isPublished: async () => true,
					bind: async (_scope, _fence, template) => {
						nativeProject = template;
						return true;
					},
				},
				readMaintenanceBinding: async () => ({
					directoryId: "agent-directory",
					receipt: null,
				}),
			},
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		await receive(
			{
				...f.claim,
				deployment,
				modelProjection,
				policy: {
					...f.claim.policy,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(policy),
				},
			},
			new AbortController().signal,
		);
		const pod = f.resources.get(`Pod/${f.claim.sandbox.resourceName}`) as
			| V1Pod
			| undefined;
		const projected =
			native || templateId === "opencode" || templateId === "codex";
		const nativeCodex = native && templateId === "codex";
		expect(nativeProject).toBe(projected ? templateId : undefined);
		expect(
			pod?.spec?.containers[0]?.env?.find(
				(item) =>
					item.name ===
					`AGENT_INFRA_${templateId.toUpperCase()}_PROJECT_INSTRUCTIONS`,
			)?.value,
		).toBe(projected && !nativeCodex ? "true" : undefined);
		if (native) {
			expect(pod?.spec?.containers.map((c) => c.name)).toEqual(["runtime"]);
			expect(
				pod?.spec?.containers[0]?.volumeMounts?.filter(
					(m) => m.name === "deployment-view",
				),
			).toEqual([
				{
					name: "deployment-view",
					mountPath: nativeCodex
						? `/opt/agent/deployment-view/${runtimeIdentity.codexConversationKey(
								{
									agentId: f.claim.sandbox.agentId,
									conversationId: f.claim.sandbox.sessionId,
									sessionGeneration: f.claim.sandbox.generation,
								},
							)}`
						: "/opt/agent/deployment-view/published/files",
					subPath: `${f.claim.sandbox.sandboxId}/${templateId}-project`,
					readOnly: true,
				},
			]);
			return;
		}
		const companionName =
			templateId === "codex" ? "pi-paseo" : `${templateId}-paseo`;
		expect(
			pod?.spec?.containers.map((c) => [c.name, c.resources?.limits?.cpu]),
		).toEqual([
			["runtime", weighted ? "200m" : "500m"],
			[companionName, weighted ? "800m" : "500m"],
		]);
		const mount = {
			name: "deployment-view",
			mountPath: projected
				? "/opt/agent/deployment-view/published/files"
				: "/opt/agent/deployment-view",
			subPath: projected
				? `${f.claim.sandbox.sandboxId}/${templateId}-project`
				: f.claim.sandbox.sandboxId,
			readOnly: true,
		};
		expect(
			pod?.spec?.containers.find((c) => c.name === companionName)?.volumeMounts,
		).toContainEqual(mount);
		expect(
			pod?.spec?.containers
				.find((c) => c.name === "runtime")
				?.volumeMounts?.filter((m) => m.name === mount.name),
		).toEqual(projected ? [mount] : []);
	},
);

it("rejects an unsupported Core Native allocation before creating resources", async () => {
	const f = fixture();
	const namespace = "ack-community-m1-4405";
	const policy = {
		...f.options.policy,
		namespace,
		agentWorkloadPlacement: {
			architecture: "amd64",
			legacyUnplaced: "reject",
		} as const,
	};
	const receive = createProductionSessionSandboxReceiverV1(
		{ ...f.options, policy, client: { ...f.client, namespace } },
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	await expect(
		receive(
			{
				...f.claim,
				policy: {
					...f.claim.policy,
					namespace,
					podController: "sig-core-v1.0.12",
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(policy),
				},
			},
			new AbortController().signal,
		),
	).rejects.toMatchObject({ code: "policy" });
	expect(f.resources.size).toBe(0);
});

it.each([false, true])(
	"prepares a Core SDK Session with ordinary RuntimeHost authentication (trial %s)",
	(trial) => prepareCoreSdkSession(trial),
);

it.each(["pi", "codex", "claude", "acp"] as const)(
	"probes the observed %s browser Session before ordinary Web submit and rejects expired evidence",
	(driver) => prepareCoreSdkSession(false, driver, true),
);

it("drains and acknowledges the original Claude Paseo Pod after a Native rollback", () =>
	prepareCoreSdkSession(false, "claude", true, true));

async function prepareCoreSdkSession(
	trial: boolean,
	driver: "codex" | "pi" | "claude" | "acp" = "codex",
	browser = false,
	scopedDrain = false,
) {
	const browserAvailableForDriver = browser && driver !== "codex";
	const template = driver === "acp" ? "opencode" : driver;
	const f = fixture();
	const namespace = scopedDrain
		? "agent-infra-preview-p2"
		: "ack-community-m1-4405";
	const base = workloadDesiredFixture(1, "agent-a", "internal-only");
	const declaration = browserSessionDeclaration;
	const flags = {
		modelSelection: false,
		attachments: false,
		connection: false,
		resultFiles: true,
		supplementaryInstruction: false,
	};
	const runtimeManifest = {
		...base.runtimeManifest,
		capabilities: { ...flags, browser: declaration },
	};
	const deployment = browser
		? {
				...base,
				runtimeManifest,
				registryAdmission: { ...base.registryAdmission, runtimeManifest },
			}
		: base;
	const candidateA = scopedDrain
		? ({
				scope: { validUntil: Date.now() + 120_000, userIds: ["actor-a"] },
				target: {
					agentId: deployment.agentId,
					configurationRevision: deployment.configRevision + 1,
					templateId: "claude",
					imageDigest: deployment.imageDigest,
					transport: "paseo-sdk-pod",
				},
				imageRepository:
					"registry.example.test/preview/p2/agent-runtime-claude",
			} as NonNullable<WorkloadRuntimeOptionsV1["claudePaseoCandidate"]>)
		: undefined;
	const frozenScope = candidateA && claudePaseoScopeIdentityV1(candidateA);
	const projection = sessionSandboxModelProjectionFixture({
		agentId: deployment.agentId,
		configurationRevision: deployment.configRevision,
		imageDigest: deployment.imageDigest,
		transport: "paseo-sdk-pod",
		claudePaseoScope: frozenScope,
		driver,
		templateId: template,
	});
	const reportEvidence = {
		runtimeDriverBinding: runtimeIdentity.resolveProviderRegistration(
			template,
			"paseo-sdk-pod",
		).runtimeDriverBinding,
		imageDigest: deployment.imageDigest,
		configurationRevision: projection.configurationRevision,
		configVersion: `configuration-${projection.configurationRevision}-${projection.fingerprint}`,
		conformance: "passed",
		probe: "passed",
		recovery: "supported",
		result: "confirmed",
		resultFiles: "passed",
	} as const;
	const policy = {
		...f.options.policy,
		imagePullSecretName: trial ? "ack-ghcr-pull" : undefined,
		nativeEgress: {
			mode: "public-web" as const,
			protectedNetworks: nativeEgressFixture().protectedNetworks,
		},
		...(browser ? { providerCapabilityEvidence: [reportEvidence] } : {}),
		resources: {
			requests: { cpu: "1", memory: "2Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		codexContainerBoundaryEnabled: trial,
		imageRepository:
			"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-" + template,
		...(trial
			? {
					sigCoreSdkTrialImage: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@${deployment.imageDigest}`,
				}
			: {}),
		namespace,
		agentWorkloadPlacement: {
			architecture: "amd64",
			legacyUnplaced: "reject",
		} as const,
	};
	const signingKeys = generateKeyPairSync("ed25519");
	const signing = {
		workerId: "worker-a",
		issuer: "platform",
		keyId: "grant-key-a",
		privateKey: signingKeys.privateKey,
	};
	policy.runtimeAuth = {
		...policy.runtimeAuth!,
		grantPublicKey: signingKeys.publicKey
			.export({ type: "spki", format: "pem" })
			.toString(),
	};
	const legacyAdmission = vi.fn(
		async () => new Response(null, { status: 401 }),
	);
	const receive = createProductionSessionSandboxReceiverV1(
		{
			...f.options,
			policy,
			templateModelBindings: [projection.standardTemplateBinding!],
			client: { ...f.client, namespace },
			fetch: legacyAdmission,
		},
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	const claim = {
		...f.claim,
		deployment,
		modelProjection: projection,
		policy: {
			...f.claim.policy,
			namespace,
			...(!browser && driver === "codex"
				? { podController: "sig-core-v1.0.12" as const }
				: {}),
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		},
	};
	const resourceFor = createSessionSandboxResourceInputResolverV1(
		{ policy, templateModelBindings: [projection.standardTemplateBinding!] },
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	if (trial) {
		const allocation = await resourceFor(
			claim.sandbox,
			claim.policy,
			validateAgentWorkloadDesiredV1(deployment),
			projection,
			"running",
			1,
			1,
		);
		expect(allocation.imagePullSecretName).toBeUndefined();
	}
	if (browser) {
		const {
			principal: _principal,
			channelId: _channel,
			...reserve
		} = claim.sandbox;
		for (const [binding, snapshots] of [
			[reserve, []],
			[
				claim.sandbox,
				[
					{
						snapshotId: "sample",
						name: "repo",
						sizeBytes: 8,
						digest: "sha256:" + "a".repeat(64),
						objectRef: "object-a",
						mountPath: "/opt/agent/workspaces/repo",
					},
				],
			],
		] as const) {
			const input = resourceFor(
				binding,
				claim.policy,
				validateAgentWorkloadDesiredV1({
					...deployment,
					workspaceSnapshots: [...snapshots],
				}),
				projection,
				"running",
				1,
				1,
			);
			expect(input.egress.nativeEgress).toBeUndefined();
		}
	}
	const signal = new AbortController().signal;
	const initial = await receive(claim, signal);
	const name = claim.sandbox.resourceName;
	expect(initial.status).toBe("observed");
	let pod: V1Pod;
	const network = f.resources.get("NetworkPolicy/" + name) as V1NetworkPolicy;
	expect(
		network.spec?.egress?.some((rule) =>
			rule.to?.some((peer) => peer.ipBlock?.cidr === "0.0.0.0/0"),
		),
	).toBe(browserAvailableForDriver);
	let controllerUid: string | undefined;
	let corePort: V1ContainerPort | undefined;
	if (browser) {
		pod = f.resources.get("Pod/" + name) as V1Pod;
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
	} else {
		expect(f.resources.has(`Pod/${name}`)).toBe(false);
		const sandbox = f.resources.get(`Sandbox/${name}`) as KubernetesObject & {
			spec: { podTemplate: V1Pod };
		};
		expect(sandbox.spec.podTemplate.spec?.imagePullSecrets ?? []).toEqual([]);
		corePort = sandbox.spec.podTemplate.spec?.containers[0]?.ports?.[0];
		if (!corePort) throw new Error("Missing RuntimeHost port");
		// The Sandbox CRD defaults ContainerPort.protocol on API readback.
		corePort.protocol ??= "TCP";
		controllerUid = sandbox.metadata?.uid;
		if (!controllerUid) throw new Error("Missing Core Sandbox UID");
		pod = await f.client.create<V1Pod>({
			...sandbox.spec.podTemplate,
			apiVersion: "v1",
			kind: "Pod",
			metadata: {
				...sandbox.spec.podTemplate.metadata,
				name,
				namespace,
				ownerReferences: [
					{
						apiVersion: "agents.x-k8s.io/v1beta1",
						kind: "Sandbox",
						name,
						uid: controllerUid,
						controller: true,
					},
				],
			},
			status: {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			},
		});
	}
	const ready = await receive(
		{ ...claim, previousObservation: initial },
		signal,
	);
	expect(ready.status).toBe("ready");
	if (corePort) {
		corePort.protocol = "UDP";
		await expect(
			receive({ ...claim, previousObservation: ready }, signal),
		).rejects.toMatchObject({ code: "conflict" });
		corePort.protocol = "TCP";
	}
	expect(legacyAdmission).not.toHaveBeenCalled();
	expect(ready.resources.find((r) => r.kind === "Pod")).toMatchObject({
		uid: pod.metadata!.uid,
		...(controllerUid ? { controllerUid } : {}),
	});
	const env = pod.spec!.containers[0]!.env!;
	expect(
		env.filter((entry) => entry.name === "AGENT_INFRA_RUNTIME_TRANSPORT"),
	).toEqual([
		{ name: "AGENT_INFRA_RUNTIME_TRANSPORT", value: "paseo-sdk-pod" },
	]);
	expect(env.filter((e) => e.name === "AGENT_INFRA_RUNTIME_TEXT_ONLY")).toEqual(
		trial ? [{ name: "AGENT_INFRA_RUNTIME_TEXT_ONLY", value: "true" }] : [],
	);
	expect(pod.spec?.containers).toHaveLength(2);
	expect(pod.spec?.containers[1]?.env).toEqual(
		driver === "codex" || driver === "claude"
			? [{ name: "AGENT_INFRA_PASEO_PROVIDER", value: template }]
			: undefined,
	);
	expect(env).toContainEqual({
		name: "AGENT_INFRA_RUNTIME_SESSION_SCOPE",
		value: "agent-a:conversation-a",
	});
	expect(env.some((entry) => entry.name.startsWith("AGENT_INFRA_CORE_"))).toBe(
		false,
	);
	const agentAdapter = createKubernetesRuntimeAdapterV1({
		client: { ...f.client, namespace },
		policy,
		modelProjection: projection,
		standardTemplateBinding: projection.standardTemplateBinding,
		probe: async () => true,
	});
	const identity = await agentAdapter.apply(deployment);
	if (!identity || identity === "pending")
		throw new Error("Agent fixture is not ready");
	const agentSet = [...f.resources.values()].find(
		(resource) => resource.kind === "StatefulSet",
	) as import("@kubernetes/client-node").V1StatefulSet;
	expect(
		agentSet.spec?.template.spec?.containers[0]?.env?.filter(
			(e) => e.name === "AGENT_INFRA_RUNTIME_TEXT_ONLY",
		),
	).toEqual(
		driver === "codex" || trial
			? [{ name: "AGENT_INFRA_RUNTIME_TEXT_ONLY", value: "true" }]
			: [],
	);
	if (browserAvailableForDriver) {
		for (const variables of [
			env,
			agentSet.spec?.template.spec?.containers[0]?.env,
		]) {
			expect(variables).toContainEqual({
				name: runtimeIdentity.providerEvidenceEnv,
				value: JSON.stringify(reportEvidence),
			});
			expect(variables).toContainEqual({
				name: runtimeIdentity.providerImageEnv,
				value: deployment.imageDigest,
			});
		}
	}
	if (trial) {
		expect(agentSet.spec?.template.metadata?.annotations).toMatchObject({
			"k8s.aliyun.com/imc-match-count-request": "2",
		});
		const spec = agentSet.spec?.template.spec;
		if (!spec) throw new Error("Missing candidate Pod template");
		expect(spec.imagePullSecrets ?? []).toEqual([]);
		expect(spec.containers).toHaveLength(2);
		expect(spec.volumes?.some((v) => v.persistentVolumeClaim)).toBe(false);
		expect(spec.volumes).toContainEqual({ name: "data", emptyDir: {} });
		expect(spec.containers.map((c) => c.resources?.limits)).toEqual([
			{ cpu: "500m", memory: "1073741824" },
			{ cpu: "500m", memory: "1073741824" },
		]);
		const [host, companion] = spec.containers;
		expect(companion?.env).toEqual([
			{ name: "AGENT_INFRA_PASEO_PROVIDER", value: "codex" },
		]);
		expect(companion?.envFrom).toBeUndefined();
		expect(
			companion?.volumeMounts?.some((v) => v.name === "data" && !v.subPath),
		).toBe(false);
		expect(
			host?.env?.filter(
				(e) =>
					e.name.includes("SESSION_SCOPE") ||
					e.name.includes("CONTAINER_BOUNDARY"),
			),
		).toEqual([]);
		expect(
			JSON.parse(
				host?.env?.find(
					(e) => e.name === "AGENT_INFRA_RUNTIME_READINESS_BINDING",
				)?.value ?? "null",
			),
		).toEqual({
			workerId: "worker-a",
			agentId: deployment.agentId,
			workloadRevision: deployment.workloadRevision,
			fence: deployment.fence,
			imageDigest: deployment.imageDigest,
		});
		const environment: NodeJS.ProcessEnv = {};
		for (const entry of host?.env ?? []) {
			if (entry.value !== undefined) {
				environment[entry.name] = entry.value;
				continue;
			}
			const ref = entry.valueFrom?.secretKeyRef;
			if (!ref) throw new Error(`Unresolved candidate env: ${entry.name}`);
			const transportRef = policy.runtimeAuth.serviceTokenSecret;
			if (ref.name === transportRef.name && ref.key === transportRef.key) {
				environment[entry.name] = sessionSandboxDeploymentTokenFixture;
				continue;
			}
			const secret = f.resources.get(`Secret/${ref.name}`) as
				| V1Secret
				| undefined;
			const encoded = secret?.data?.[ref.key];
			if (!encoded)
				throw new Error(`Missing candidate secret for ${entry.name}`);
			environment[entry.name] = Buffer.from(encoded, "base64").toString("utf8");
		}
		const directory = await realpath(
			await mkdtemp(join(tmpdir(), "worker-candidate-")),
		);
		environment.AGENT_INFRA_RUNTIME_DATA_DIR = directory;
		try {
			for (const invalid of [
				{ AGENT_INFRA_RUNTIME_READINESS_BINDING: undefined },
				{ AGENT_INFRA_RUNTIME_TEXT_ONLY: undefined },
				{ AGENT_INFRA_RUNTIME_ISOLATION_MODE: "container-boundary" },
			]) {
				await expect(
					assembleRuntimeHost({ ...environment, ...invalid }),
				).rejects.toThrow("RUNTIME_CONFIGURATION_INVALID");
			}
			const runtime = await assembleRuntimeHost(environment);
			try {
				expect(runtime.validationPurpose).toBe("agent-revision");
				const app = createRuntimeHostApp(runtime);
				expect((await app.request("/healthz")).status).toBe(200);
				const probe = createWorkloadRuntimeProbeV1({
					namespace,
					workerId: signing.workerId,
					authorization: createWorkloadReadinessAuthorizationV1({
						...signing,
						serviceToken: sessionSandboxDeploymentTokenFixture,
					}),
					fetch: (url, init) => Promise.resolve(app.request(String(url), init)),
				});
				const input = {
					agentId: deployment.agentId,
					workloadRevision: deployment.workloadRevision,
					fence: deployment.fence,
					imageDigest: deployment.imageDigest,
					manifest: deployment.runtimeManifest,
					baseUrl: `http://${workloadResourceNameV1(deployment.agentId)}-probe.${namespace}.svc:${deployment.service.port}`,
					signal: new AbortController().signal,
				};
				await expect(probe(input)).resolves.toMatchObject({ core: "passed" });
				await expect(
					probe({ ...input, fence: input.fence + 1 }),
				).rejects.toThrow();
				expect(
					(
						await app.request("/internal/runtime/v4/turns", {
							method: "POST",
							headers: {
								authorization: `Bearer ${sessionSandboxDeploymentTokenFixture}`,
							},
						})
					).status,
				).toBe(403);
			} finally {
				await runtime.close();
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
	await agentAdapter.promote(deployment, identity);
	if (trial) {
		const candidateName = agentSet.metadata?.name;
		const service = f.resources.get(`Service/${candidateName}`) as V1Service;
		expect(Object.values(service.spec?.selector ?? {})).toContain("closed");
		const pod = f.resources.get(`Pod/${candidateName}-0`) as V1Pod;
		const companion = pod.spec?.containers[1];
		if (!companion?.env) throw new Error("Candidate companion is missing");
		companion.env.push({
			name: "UNDECLARED_AUTH",
			valueFrom: { secretKeyRef: { name: "foreign", key: "token" } },
		});
		await expect(
			agentAdapter.promote(deployment, identity),
		).rejects.toMatchObject({ code: "conflict" });
		companion.env.pop();
		await expect(
			agentAdapter.apply({
				...deployment,
				env: { AGENT_INFRA_RUNTIME_SESSION_SCOPE: "owner-asserted" },
			}),
		).rejects.toMatchObject({ code: "policy" });
	}
	const capacity = {
		schemaVersion: 1 as const,
		imageDigest: deployment.imageDigest,
		resourceProfileRef: policy.resourceProfileRef,
		resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		conformanceEvidenceHash: "c".repeat(64),
		maximumConcurrentExecutions: 1,
	};
	const configuration = {
		schemaVersion: 3 as const,
		agentId: deployment.agentId,
		revision: 1,
		source: {
			kind: "standard" as const,
			templateId: projection.standardTemplateBinding.templateId,
			imageDigest: deployment.imageDigest,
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
		channelRevision: "channels-1",
	};
	const version = {
		configuration,
		deployment,
		modelProjection: projection,
		executionCapacity: capacity,
	};
	const state: WorkloadReconciliationStateV1 = {
		schemaVersion: 1,
		agentId: deployment.agentId,
		sourceConfigurationRevision: 1,
		sourceLifecycleRevision: 1,
		revision: 1,
		fence: 1,
		phase: "ready",
		candidate: version,
		verified: version,
		verifiedRevision: 1,
		identity,
		rollback: false,
		failureCode: null,
		attempts: 0,
	};
	let sessionReceiptTime = new Date().toISOString();
	let onSessionProbeResponse: (() => void) | undefined;
	let probedOperations = declaration.operations;
	let sessionCore: "passed" | "failed" = "passed";
	let browserAvailable = true;
	const probeRuntime = vi.fn<WorkloadRuntimeOptionsV1["probeRuntime"]>(
		async (input) => {
			if (input.archiveSession)
				return { core: sessionCore, capabilities: flags };
			if (!input.sessionSandboxId)
				return { core: "passed", capabilities: flags };
			if (!browserAvailable) return { core: sessionCore, capabilities: flags };
			onSessionProbeResponse?.();
			return {
				core: "passed",
				capabilities: {
					...flags,
					browser: {
						capabilityVersion: 1,
						operations: probedOperations,
						binding: input.browserBinding,
						provenance: {
							browser: "chromium",
							chromiumVersion: "153",
							playwrightVersion: "1.63.0",
							imageDigest: deployment.imageDigest,
						},
						conformance: {
							schemaVersion: 1,
							receiptId: "test-receipt",
							probeVersion: "v1",
							verifiedAt: sessionReceiptTime,
							manifestDigest: deployment.imageDigest,
							evidenceHash: "a".repeat(64),
							operations: probedOperations,
						},
					},
				},
			};
		},
	);
	const browserRelease = {
		kind: "standard",
		validUntil: Date.now() + 60_000,
		candidateUserId: claim.sandbox.principal.id,
	} as const;
	const readStandardBrowserRelease = vi.fn(async () => browserRelease);
	const businessOptions = {
		workload: {
			...f.options,
			readStandardBrowserRelease,
			probeRuntime,
			policy,
			client: { ...f.client, namespace },
			templateModelBindings: [projection.standardTemplateBinding],
			executionCapacityProfiles: [capacity],
			modelCatalog: createFakeModelCatalogAdapterV1({
				schemaVersion: 1,
				revision: projection.catalogRevision,
				validUntil: Date.now() + 60_000,
				endpoints: projection.options.map((option) => option.endpoint),
			}),
			fetch: async () => new Response("ok"),
		},
		signing,
		serviceToken: sessionSandboxDeploymentTokenFixture,
	} satisfies Parameters<
		typeof createProductionConversationRuntimeResolverV2
	>[0];
	const businessResolver =
		createProductionConversationRuntimeResolverV2(businessOptions);
	const businessRequest: Parameters<typeof businessResolver>[0] = {
		agentId: claim.sandbox.agentId,
		conversationId: claim.sandbox.sessionId,
		sessionGeneration: claim.sandbox.generation,
		purpose: "business" as const,
		command: "turn.submit" as const,
		principal: claim.sandbox.principal,
		workload: state,
		signal,
		sandboxResource: {
			sandbox: claim.sandbox,
			resourceFence: claim.resourceFence,
			desiredState: "running" as const,
			status: "ready" as const,
			policy: claim.policy,
			observation: ready,
		},
	};
	if (scopedDrain) {
		const podUid = ready.resources.find(
			(resource) => resource.kind === "Pod",
		)?.uid;
		if (!podUid)
			throw new Error("Original registered Session Pod UID is required");
		const {
			transport: _,
			claudePaseoScope: _scope,
			...nativeBinding
		} = projection.standardTemplateBinding;
		const expired = {
			scope: {
				validUntil: Date.now() - 1,
				userIds: [claim.sandbox.principal.id],
			},
			target: {
				agentId: claim.sandbox.agentId,
				configurationRevision: deployment.configRevision,
			},
		} as NonNullable<WorkloadRuntimeOptionsV1["claudePaseoCandidate"]>;
		const resolver = (
			claudePaseoCandidate?: typeof expired,
			currentRevision?: number,
		) =>
			createProductionConversationRuntimeResolverV2({
				...businessOptions,
				workload: {
					...businessOptions.workload,
					templateModelBindings: [nativeBinding],
					claudePaseoCandidate: claudePaseoCandidate && {
						...claudePaseoCandidate,
						capacity,
					},
					readStandardTemplateReleaseAuthority: async () => ({
						outcome: "found",
						authorizationRevision: "scope-a",
						configurationRevision:
							currentRevision ??
							candidateA?.target.configurationRevision ??
							deployment.configRevision,
						source: configuration.source,
					}),
				},
			});
		const rollback = resolver();
		const expiredMounted = resolver(expired);
		const replay = {
			...businessRequest,
			workload: null,
			registeredRuntime: { hostPodUid: "original-host", sessionPodUid: podUid },
			sandboxResource: {
				...businessRequest.sandboxResource!,
				retainedPaseoSource: {
					sandbox: claim.sandbox,
					resourceFence: claim.resourceFence,
					policy: claim.policy,
					observation: ready,
					deployment,
					modelProjection: projection,
				},
			},
		};
		const writes = f.writes.length;
		const read = await rollback({ ...replay, command: "events.persist" });
		if (!candidateA) throw new Error("Expected the original candidate");
		const scopedSubmit = await resolver(candidateA)(businessRequest);
		expect(scopedSubmit).toMatchObject({ sessionBrowserFacts: true });
		await expect(
			resolver(candidateA, deployment.configRevision)(businessRequest),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
		expect(
			await resolver(candidateA)({ ...replay, command: "execution.renew" }),
		).toMatchObject({ businessRenewalValidUntil: browserRelease.validUntil });
		expect(
			await resolver(candidateA)({ ...replay, command: "session.status" }),
		).toMatchObject({ businessRenewalValidUntil: browserRelease.validUntil });
		expect(
			await rollback({ ...replay, command: "session.status" }),
		).toMatchObject({ originalStatusOnly: true });

		const candidateB = {
			...candidateA,
			scope: {
				...candidateA.scope,
				validUntil: candidateA.scope.validUntil + 60_000,
			},
		};
		for (const resolve of [
			rollback,
			expiredMounted,
			resolver(candidateB),
			resolver(candidateA, deployment.configRevision),
		]) {
			await expect(
				resolve({ ...replay, command: "execution.renew" }),
			).rejects.toMatchObject({ code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED" });
			expect(await resolve({ ...replay, command: "events.persist" })).toEqual(
				read,
			);
		}
		const ack = await rollback({ ...replay, command: "events.ack" });
		expect(read).toMatchObject({ sessionBrowserFacts: true });
		expect(ack).toEqual(read);
		expect(
			await expiredMounted({ ...replay, command: "events.persist" }),
		).toEqual(read);
		expect(
			await expiredMounted({
				...replay,
				purpose: "control",
				command: "turn.stop",
			}),
		).toEqual(read);
		const originalNetworkRules = structuredClone(network.spec!.egress);
		network.spec!.egress = [];
		await expect(
			expiredMounted({ ...replay, command: "events.persist" }),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		network.spec!.egress = originalNetworkRules;
		for (const command of ["turn.stop", "generation.cancel"] as const) {
			await expect(
				rollback({ ...replay, purpose: "control", command }),
			).resolves.toMatchObject({
				baseUrl: read.baseUrl,
				serviceToken: read.serviceToken,
			});
		}
		expect(probeRuntime).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: claim.sandbox.agentId,
				fence: claim.resourceFence,
				workloadRevision: deployment.workloadRevision,
				imageDigest: deployment.imageDigest,
				archiveSession: {
					sandboxId: claim.sandbox.sandboxId,
					serviceToken: read.serviceToken,
				},
			}),
		);
		sessionCore = "failed";
		await expect(
			rollback({
				...replay,
				command: "events.persist",
				reuseSignedReadiness: true,
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		await expect(
			rollback({ ...replay, purpose: "control", command: "turn.stop" }),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		await expect(
			rollback({ ...replay, purpose: "control", command: "session.status" }),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		sessionCore = "passed";
		await expect(rollback(replay)).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		await expect(
			rollback({
				...replay,
				command: "events.persist",
				registeredRuntime: {
					hostPodUid: "original-host",
					sessionPodUid: "replacement",
				},
			}),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
		const original = pod.status;
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "False" }],
		};
		await expect(
			rollback({ ...replay, command: "events.ack" }),
		).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
		pod.status = original;
		expect(f.writes).toHaveLength(writes);
		return;
	}
	const businessTarget = await businessResolver(businessRequest);
	const drainOptions = {
		...businessOptions,
		workload: {
			...businessOptions.workload,
			policy: {
				...policy,
				imagePullSecretName: undefined,
				sigCoreSdkTrialImage: undefined,
				sigCoreRetainedSdkImage: `${policy.imageRepository}@${deployment.imageDigest}`,
			},
		},
	};
	const legacyReady = {
		...ready,
		resources: ready.resources.map(
			({ sdkTextOnly: _mode, ...recorded }) => recorded,
		),
	};
	if (controllerUid) {
		const resolver =
			createProductionConversationRuntimeResolverV2(drainOptions);
		expect(
			await resolver({
				...businessRequest,
				sandboxResource: {
					...businessRequest.sandboxResource!,
					observation: legacyReady,
				},
			}),
		).toEqual(businessTarget);
		const reconcile = createProductionSessionSandboxReceiverV1(
			drainOptions.workload,
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		const upgrade = await reconcile(
			{ ...claim, previousObservation: legacyReady },
			signal,
		);
		expect(upgrade.status).toBe("ready");
		expect(
			upgrade.resources.find((r) => r.kind === "Sandbox")?.sdkTextOnly,
		).toBe(trial);
		await expect(reconcile(claim, signal)).rejects.toMatchObject({
			code: "unavailable",
		});
		await expect(
			reconcile(
				{
					...claim,
					previousObservation: {
						...legacyReady,
						resources: legacyReady.resources.map((r) =>
							r.kind === "Sandbox" ? { ...r, uid: "other-uid" } : r,
						),
					},
				},
				signal,
			),
		).rejects.toMatchObject({ code: "unavailable" });
		if (trial) {
			const direct = {
				...claim,
				policy: { ...claim.policy, podController: undefined },
				sandbox: {
					...claim.sandbox,
					sessionId: "conversation-b",
					sandboxId: "allocation-b",
					workspaceScope: "allocation-b",
					resourceName: "sandbox-allocation-b",
				},
			};
			const first = await reconcile(direct, signal);
			const directPod = await f.client.read<V1Pod>(
				"Pod",
				direct.sandbox.resourceName,
			);
			if (!directPod) throw new Error("Missing direct Session Pod");
			expect(f.resources.has(`Sandbox/${direct.sandbox.resourceName}`)).toBe(
				false,
			);
			expect(
				directPod.spec?.containers[0]?.env?.some(
					(e) => e.name === "AGENT_INFRA_RUNTIME_TEXT_ONLY",
				),
			).toBe(false);
			directPod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			await f.client.replace(directPod);
			const observed = await reconcile(
				{ ...direct, previousObservation: first },
				signal,
			);
			expect(observed.status).toBe("ready");
			expect(
				await resolver({
					...businessRequest,
					conversationId: direct.sandbox.sessionId,
					sandboxResource: {
						...businessRequest.sandboxResource!,
						sandbox: direct.sandbox,
						policy: direct.policy,
						observation: observed,
					},
				}),
			).toMatchObject({
				baseUrl: `http://${direct.sandbox.resourceName}.${namespace}.svc:8080`,
			});
		}
	}
	for (const previous of [
		{ ...capacity, maximumConcurrentExecutions: 4 },
		{ ...capacity, conformanceEvidenceHash: "d".repeat(64) },
	]) {
		await expect(
			businessResolver({
				...businessRequest,
				workload: {
					...state,
					verified: { ...version, executionCapacity: previous },
				},
			}),
		).rejects.toThrow();
	}
	expect(businessTarget.sessionBrowserFacts).toBe(
		browserAvailableForDriver ? true : undefined,
	);
	if (browser && !browserAvailableForDriver) {
		expect(readStandardBrowserRelease).not.toHaveBeenCalled();
		expect(probeRuntime).not.toHaveBeenCalledWith(
			expect.objectContaining({ browserDeclaration: declaration }),
		);
		return;
	}
	if (browserAvailableForDriver) {
		expect(readStandardBrowserRelease).toHaveBeenCalledTimes(1);
		expect(readStandardBrowserRelease).toHaveBeenCalledWith(
			{
				templateId: projection.standardTemplateBinding.templateId,
				imageDigest: deployment.imageDigest,
				modelBinding: projection.standardTemplateBinding,
				browserDeclaration: declaration,
			},
			claim.sandbox.principal.id,
			expect.objectContaining({
				agentId: claim.sandbox.agentId,
				sessionId: claim.sandbox.sessionId,
				configurationRevision: deployment.configRevision,
				resourceFence: claim.resourceFence,
			}),
		);
		expect(probeRuntime).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionSandboxId: claim.sandbox.sandboxId,
				baseUrl: businessTarget.baseUrl,
				fence: claim.resourceFence,
				browserRelease,
				browserBinding: {
					agentId: claim.sandbox.agentId,
					sessionId: claim.sandbox.sessionId,
					sessionGeneration: claim.sandbox.generation,
					resourceFence: claim.resourceFence,
					workloadRevision: deployment.workloadRevision,
					imageDigest: deployment.imageDigest,
				},
			}),
		);
		{
			using clock = vi.spyOn(Date, "now");
			const validUntil = Date.now() + 1000;
			readStandardBrowserRelease.mockResolvedValueOnce({
				...browserRelease,
				validUntil,
			});
			onSessionProbeResponse = () => clock.mockReturnValue(validUntil);
			await expect(businessResolver(businessRequest)).resolves.toEqual(
				businessTarget,
			);
			onSessionProbeResponse = undefined;
		}
		probedOperations = ["observe"];
		await expect(businessResolver(businessRequest)).resolves.toMatchObject({
			baseUrl: businessTarget.baseUrl,
		});
		browserAvailable = false;
		await expect(businessResolver(businessRequest)).resolves.toEqual(
			businessTarget,
		);
		sessionCore = "failed";
		await expect(businessResolver(businessRequest)).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		sessionCore = "passed";
		browserAvailable = true;
		sessionReceiptTime = new Date(0).toISOString();
		await expect(businessResolver(businessRequest)).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
		return;
	}
	expect(businessTarget.serviceToken).toBe(
		sessionSandboxServiceTokenV1(
			sessionSandboxDeploymentTokenFixture,
			namespace,
			claim.sandbox.sandboxId,
		),
	);
	expect(businessTarget).not.toHaveProperty("corePodAdmission");
	expect(legacyAdmission).not.toHaveBeenCalled();
	const resolver = createProductionConversationRuntimeResolverV2({
		workload: {
			...f.options,
			policy,
			client: { ...f.client, namespace },
			fetch: legacyAdmission,
		},
		signing,
		serviceToken: sessionSandboxDeploymentTokenFixture,
	});
	const originalControl: Parameters<typeof resolver>[0] = {
		agentId: claim.sandbox.agentId,
		conversationId: claim.sandbox.sessionId,
		sessionGeneration: claim.sandbox.generation,
		purpose: "control",
		command: "turn.stop",
		workload: null,
		signal,
		sandboxResource: {
			sandbox: claim.sandbox,
			resourceFence: claim.resourceFence + 1,
			desiredState: "stopped",
			status: "observed",
			policy: claim.policy,
			observation: ready,
			controlSource: {
				sandbox: claim.sandbox,
				resourceFence: claim.resourceFence,
				policy: claim.policy,
				observation: ready,
				deployment: claim.deployment,
				modelProjection: projection,
			},
		},
	};
	const target = await resolver(originalControl);
	expect(target).toMatchObject({
		baseUrl: `http://${name}.${namespace}.svc:8080`,
		serviceToken: sessionSandboxServiceTokenV1(
			sessionSandboxDeploymentTokenFixture,
			namespace,
			claim.sandbox.sandboxId,
		),
	});
	expect(target).not.toHaveProperty("corePodAdmission");
	expect(legacyAdmission).not.toHaveBeenCalled();
	const sessionPodUid = ready.resources.find((r) => r.kind === "Pod")?.uid;
	if (!sessionPodUid) throw new Error("Missing observed Session Pod");
	const registeredRuntime = { hostPodUid: "original-host", sessionPodUid };
	const sourceTarget = await resolver({
		...originalControl,
		registeredRuntime,
	});
	expect(sourceTarget.oauthServiceToken).toBe(target.serviceToken);
	expect(sourceTarget.serviceToken).toBe(
		runtimeIdentity.registeredSessionPodToken(
			target.serviceToken,
			sessionPodUid,
		),
	);
	await expect(
		resolver({
			...originalControl,
			registeredRuntime: { ...registeredRuntime, sessionPodUid: "replacement" },
		}),
	).rejects.toThrow();
	const livePod = f.resources.get(`Pod/${name}`) as V1Pod;
	if (!livePod.metadata) throw new Error("Missing SDK Pod metadata");
	livePod.metadata.uid = "sdk-rebuilt-pod";
	const controllers = livePod.metadata.ownerReferences;
	if (!controllers?.[0]) throw new Error("Missing SDK Pod controller");
	livePod.metadata.ownerReferences = [
		{ ...controllers[0], uid: "other-sandbox" },
	];
	await expect(
		receive({ ...claim, previousObservation: ready }, signal),
	).rejects.toMatchObject({ code: "conflict" });
	livePod.metadata.ownerReferences = controllers;
	await expect(
		receive(
			{
				...claim,
				previousObservation: {
					...ready,
					resources: ready.resources.filter((r) => r.kind !== "Sandbox"),
				},
			},
			signal,
		),
	).rejects.toMatchObject({ code: "conflict" });
	expect(
		await receive({ ...claim, previousObservation: ready }, signal),
	).toMatchObject({
		status: "unknown",
		failureCode: "sandbox.pod_lost",
	});
	const drain = drainClaim({ ...f, claim }, legacyReady);
	// A rollout may enable the trial after this source Session was created.
	const drainReceiver = createProductionSessionSandboxReceiverV1(
		{
			...f.options,
			policy: {
				...policy,
				sigCoreSdkTrialImage: `${policy.imageRepository}@${deployment.imageDigest}`,
			},
			templateModelBindings: [projection.standardTemplateBinding],
			client: { ...f.client, namespace },
		},
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	const refreshed = await drainReceiver(drain, signal);
	expect(refreshed.status).toBe("observed");
	expect(
		refreshed.resources.find((resource) => resource.kind === "Pod")?.uid,
	).toBe("sdk-rebuilt-pod");
	// Older receipts did not record the SDK restriction. Refresh it from the
	// original CR before deleting it and carrying its identity into the next fence.
	if (!drain.lifecycle) throw new Error("Missing source lifecycle");
	const lifecycle = {
		...drain.lifecycle,
		source: { ...drain.lifecycle.source, observation: refreshed },
	};
	const retainedReceiver = createProductionSessionSandboxReceiverV1(
		{
			...drainOptions.workload,
			client: {
				...drainOptions.workload.client,
				async deleteResult(object) {
					const result = await f.client.deleteResult(object);
					if (
						object.kind === "Sandbox" &&
						object.metadata?.uid === controllerUid
					)
						f.resources.delete(`Pod/${name}`);
					return result;
				},
			},
		},
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	const progress = new Map<string, SessionSandboxDeletionProgressV1>();
	const stopped = await retainedReceiver(
		{ ...drain, lifecycle },
		signal,
		async (entry) => {
			progress.set(entry.resource.kind, entry);
			return "committed";
		},
	);
	if (!stopped.sourceStop) throw new Error("Missing Core stop receipt");
	expect(
		stopped.sourceStop.removed.find((r) => r.resource.kind === "Sandbox")
			?.resource.sdkTextOnly,
	).toBe(trial);
	const replacement: SessionSandboxReconciliationClaimV1 = {
		...drain,
		purpose: "prepare",
		desiredState: "running",
		drainComputeAllowed: false,
		policy: { ...claim.policy, workloadRevision: 2, managementFence: 2 },
		deployment: { ...deployment, workloadRevision: 2 },
		previousObservation: stopped,
		lifecycle: {
			...lifecycle,
			stopReceipt: stopped.sourceStop,
			deletionProgress: [...progress.values()],
			preparation: {
				generation: drain.sandbox.generation,
				resourceFence: drain.resourceFence,
			},
		},
	};
	expect(f.resources.has(`Sandbox/${name}`)).toBe(false);
	const restored = await retainedReceiver(replacement, signal);
	expect(
		restored.resources.find((r) => r.kind === "PersistentVolumeClaim")?.uid,
	).toBe(stopped.sourceStop.retainedPVC?.uid);
	expect(
		restored.resources.find((r) => r.kind === "Sandbox")?.sdkTextOnly,
	).toBe(trial);

	expect(legacyAdmission).not.toHaveBeenCalled();
	await expect(
		receive(
			{
				...claim,
				deployment: {
					...deployment,
					env: { AGENT_INFRA_RUNTIME_TRANSPORT: "native" },
				},
			},
			signal,
		),
	).rejects.toThrow();
	const changedProjection = {
		...projection,
		standardTemplateBinding: {
			...projection.standardTemplateBinding,
			transport: undefined,
		},
	};
	await expect(
		receive({ ...claim, modelProjection: changedProjection }, signal),
	).rejects.toThrow();
	if (trial) {
		await agentAdapter.scaleDownAgent(
			deployment.agentId,
			deployment.workloadRevision,
			deployment.fence,
		);
		expect(
			(
				f.resources.get(
					`StatefulSet/${agentSet.metadata?.name}`,
				) as typeof agentSet
			).spec?.replicas,
		).toBe(0);
		expect(
			f.resources.has(
				`PersistentVolumeClaim/${deployment.persistentVolume.name}`,
			),
		).toBe(false);
		expect(f.resources.get(`PersistentVolumeClaim/${name}`)).toBeDefined();
	}
}

it.each([
	"namespace",
	"repository",
	"digest",
	"native",
	"driver",
	"custom",
	"mixed",
	"bootstrap",
	"legacy-controller",
	"restored-native",
] as const)(
	"rejects %s at the marked Session receiver before changing resources",
	async (scenario) => {
		const f = fixture();
		const namespace =
			scenario === "namespace"
				? "ack-community-m1-4403"
				: "ack-community-m1-4405";
		const deployment = workloadDesiredFixture(1, "agent-a", "internal-only");
		const repo = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
		const policy = {
			...f.options.policy,
			namespace,
			imageRepository:
				scenario === "repository" ? "other.example/runtime" : repo,
			sigCoreSdkTrialImage: `${repo}@${scenario === "digest" ? "sha256:" + "b".repeat(64) : deployment.imageDigest}`,
		};
		const projection = sessionSandboxModelProjectionFixture({
			agentId: deployment.agentId,
			configurationRevision: deployment.configRevision,
			imageDigest: deployment.imageDigest,
			templateId: "codex",
			driver: "codex",
			transport:
				scenario === "native" || scenario === "restored-native"
					? undefined
					: "paseo-sdk-pod",
		});
		const bindings =
			scenario === "bootstrap"
				? []
				: [
						scenario === "driver"
							? sessionSandboxTemplateBindingFixture(
									deployment.imageDigest,
									"pi",
								)
							: projection.standardTemplateBinding,
					];
		if (scenario === "mixed")
			bindings.push(
				sessionSandboxTemplateBindingFixture(deployment.imageDigest, "pi"),
			);
		const start = async () =>
			createProductionSessionSandboxReceiverV1(
				{
					...f.options,
					policy,
					templateModelBindings: bindings,
					client: { ...f.client, namespace },
				},
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			)(
				{
					...f.claim,
					deployment,
					modelProjection: scenario === "custom" ? undefined : projection,
					policy: {
						...f.claim.policy,
						namespace,
						resourceConfigurationHash:
							workloadResourceConfigurationHashV1(policy),
						podController:
							scenario === "legacy-controller" ? undefined : "sig-core-v1.0.12",
					},
					previousObservation:
						scenario === "restored-native"
							? { status: "stopped", resources: [] }
							: null,
				},
				new AbortController().signal,
			);
		await expect(start()).rejects.toMatchObject({ code: "policy" });
		expect(f.resources.size).toBe(0);
	},
);

function oauthProvisioningFixture(f: ReturnType<typeof fixture>) {
	const profile = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp",
		consumerId: "consumer-a",
		audience: "mcp",
		egressProfile: { ref: "egress", revision: "r1" },
	};
	const fingerprint = connectionConsumerProfileFingerprintV1(profile);
	const source = { ref: "approved", revision: "r1" };
	const provisioning = {
		schemaVersion: 1 as const,
		agentId: f.claim.sandbox.agentId,
		sessionId: f.claim.sandbox.sessionId,
		sandboxId: f.claim.sandbox.sandboxId,
		sessionGeneration: f.claim.sandbox.generation,
		principal: { kind: "user" as const, id: f.claim.sandbox.principal.id },
		configuration: {
			schemaVersion: 1 as const,
			ref: "oauth",
			revision: "r1",
			clientId: "client-a",
			issuer: "https://connection.example.test/",
			authorizationEndpoint: "https://connection.example.test/oauth/authorize",
			tokenEndpoint: "https://connection.example.test/oauth/token",
			revocationEndpoint: "https://connection.example.test/oauth/revoke",
			callbackUrl: "https://platform.example.test/callback",
			runtimeOrigin: `https://${f.claim.sandbox.resourceName}.${f.claim.policy.namespace}.svc:3443/`,
			resource: "https://connection.example.test/mcp",
			scope: "mcp" as const,
			configFingerprint: fingerprint,
			source,
		},
		tlsSecretRef: {
			name: "approved-tls",
			certKey: "tls.crt",
			keyKey: "tls.key",
		},
		callbackAuthSecretRef: { name: "approved-callback", key: "callback.auth" },
		apiSelector: { component: "platform-api" },
	};
	return {
		provisioning,
		options: {
			...f.options,
			policy: {
				...f.options.policy,
				connectionConsumerSnapshot: createRuntimeConnectionConsumerSnapshotV1(
					profile,
					{
						schemaVersion: 1,
						configFingerprint: fingerprint,
						source,
						egressEnforced: true,
					},
				),
				connectionInstallationRevision: '["approved-supply","r1"]',
				connectionInstallationOAuthPublication: true,
			},
		},
	};
}

it("captures approved OAuth provisioning through the production Session receiver", async () => {
	const f = fixture("claude");
	const { provisioning, options } = oauthProvisioningFixture(f);
	const receive = createProductionSessionSandboxReceiverV1(options, {
		serviceToken: sessionSandboxDeploymentTokenFixture,
		oauthProvisioning: provisioning,
	});
	provisioning.tlsSecretRef.name = "later-mutation";
	await receive(f.claim, new AbortController().signal);
	const pod = f.resources.get(`Pod/${f.claim.sandbox.resourceName}`) as V1Pod;
	expect(
		pod.spec?.initContainers?.some((c) => c.name === "runtime-oauth-provision"),
	).toBe(true);
	expect(
		pod.spec?.volumes?.find((v) => v.name === "runtime-oauth-tls-source")
			?.secret?.secretName,
	).toBe("approved-tls");
});

it("rejects protected OAuth material before preparing a Codex container-boundary Session", async () => {
	const f = fixture();
	const { provisioning, options } = oauthProvisioningFixture(f);
	const receive = createProductionSessionSandboxReceiverV1(options, {
		serviceToken: sessionSandboxDeploymentTokenFixture,
		oauthProvisioning: provisioning,
	});
	await expect(
		receive(f.claim, new AbortController().signal),
	).rejects.toMatchObject({ code: "policy" });
	expect(f.resources.size).toBe(0);
});

it.each([
	"another Agent",
	"another user",
	"another Session",
	"another Sandbox",
	"wrong hostname",
])(
	"keeps ordinary business resources for %s outside provisioning selection",
	async (other) => {
		const f = fixture();
		const { provisioning, options } = oauthProvisioningFixture(f);
		if (other === "another Sandbox")
			provisioning.sandboxId = "another-allocation";
		if (other === "wrong hostname")
			provisioning.configuration.runtimeOrigin =
				"https://other.workload-test.svc:3443/";
		let claim = structuredClone(f.claim);
		if (other === "another Agent") {
			const deployment = workloadDesiredFixture(1, "agent-b", "internal-only");
			claim = {
				...claim,
				sandbox: { ...claim.sandbox, agentId: "agent-b" },
				policy: { ...claim.policy, imageDigest: deployment.imageDigest },
				deployment,
				modelProjection: sessionSandboxModelProjectionFixture({
					agentId: "agent-b",
					configurationRevision: deployment.configRevision,
					imageDigest: deployment.imageDigest,
				}),
			};
		}
		if (other === "another user")
			claim = {
				...claim,
				sandbox: {
					...claim.sandbox,
					principal: { kind: "user", id: "actor-b" },
				},
			};
		if (other === "another Session") {
			claim = {
				...claim,
				sandbox: {
					...claim.sandbox,
					sessionId: "conversation-b",
					sandboxId: "allocation-b",
					resourceName: "sandbox-allocation-b",
					workspaceScope: "allocation-b",
				},
			};
		}
		const receive = createProductionSessionSandboxReceiverV1(options, {
			serviceToken: sessionSandboxDeploymentTokenFixture,
			oauthProvisioning: provisioning,
		});
		await receive(claim, new AbortController().signal);
		const pod = f.resources.get(`Pod/${claim.sandbox.resourceName}`) as V1Pod;
		expect(
			pod.spec?.containers[0]?.env?.some(
				(e) => e.name === "AGENT_INFRA_RUNTIME_MODEL_CONFIG",
			),
		).toBe(true);
		expect(
			pod.spec?.initContainers?.some(
				(c) => c.name === "runtime-oauth-provision",
			) ?? false,
		).toBe(false);
		expect(
			pod.spec?.volumes?.some((v) => v.name.startsWith("runtime-oauth-")) ??
				false,
		).toBe(false);
		const service = f.resources.get(
			`Service/${claim.sandbox.resourceName}`,
		) as V1Service;
		expect(service.spec?.ports?.some((p) => p.name === "oauth")).toBe(false);
	},
);

it("derives the executor only from independent Worker policy and authoritative Conversation/fence", async () => {
	const f = fixture();
	const policy = {
		...f.options.policy,
		codexContainerBoundaryEnabled: true,
		codexSessionExecutor: {
			resources: {
				requests: { cpu: "100m", memory: "64Mi" },
				limits: { cpu: "500m", memory: "256Mi" },
			},
		},
	};
	const claim = {
		...f.claim,
		policy: {
			...f.claim.policy,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		},
	};
	const receive = createProductionSessionSandboxReceiverV1(
		{ ...f.options, policy },
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	const observation = await receive(claim, new AbortController().signal);
	const secret = f.resources.get("Secret/sandbox-allocation-a") as V1Secret;
	const binding = verifyCodexSessionExecutorBindingV1(
		JSON.parse(
			Buffer.from(
				secret.data?.[sessionExecutorBindingSecretKeyV1] ?? "",
				"base64",
			).toString(),
		),
		Buffer.from(
			secret.data?.[sessionExecutorAttestationSecretKeyV1] ?? "",
			"base64",
		).toString(),
		sessionSandboxServiceTokenV1(
			sessionSandboxDeploymentTokenFixture,
			policy.namespace,
			claim.sandbox.sandboxId,
		),
	);
	expect(binding).toMatchObject({
		namespace: policy.namespace,
		podName: claim.sandbox.resourceName,
		agentId: claim.sandbox.agentId,
		conversationId: claim.sandbox.sessionId,
		sessionGeneration: claim.sandbox.generation,
		sandboxId: claim.sandbox.sandboxId,
		resourceFence: claim.resourceFence,
		imageDigest: `${policy.imageRepository}@${claim.policy.imageDigest}`,
	});
	const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
	expect(pod.spec?.containers).toHaveLength(2);
	expect(JSON.stringify(pod)).not.toContain('"value":"container-boundary"');
	pod.status = {
		phase: "Running",
		conditions: [{ type: "Ready", status: "True" }],
	};
	expect(
		(
			await receive(
				{ ...claim, previousObservation: observation },
				new AbortController().signal,
			)
		).status,
	).toBe("ready");
	Object.assign(pod.spec?.containers[1] ?? {}, {
		envFrom: [{ secretRef: { name: "owner-credential" } }],
	});
	await expect(
		receive(
			{ ...claim, previousObservation: observation },
			new AbortController().signal,
		),
	).rejects.toThrow();
});

async function skillFixture() {
	const f = fixture();
	const projection = {
		schemaVersion: 1,
		agentId: f.claim.sandbox.agentId,
		agentVersion: "agent-version-1",
		skillVersion: {
			schemaVersion: 1,
			skillId: "skill-a",
			skillVersionId: "skill-version-a",
			provider: "my_library",
			version: "1.0.0",
			packageObjectVersion: "object-a",
			packageDigest: "a".repeat(64),
			manifestDigest: "b".repeat(64),
			signatureDigest: "c".repeat(64),
		},
		manifest: {
			schemaVersion: 1,
			name: "session-notes",
			version: "1.0.0",
			entryPath: "SKILL.md",
			files: [
				{
					path: "SKILL.md",
					sizeBytes: 1,
					sha256: createHash("sha256").update("x").digest("hex"),
				},
			],
			packageDigest: "a".repeat(64),
		},
		targetPath: ".agents/skills/session-notes",
		readOnly: true,
		grant: {
			schemaVersion: 1,
			tools: [],
			connections: [],
			fileRoots: [],
			networkOrigins: [],
			scripts: false,
		},
	};
	const binding = RuntimeSkillHubBindingV1Schema.parse({
		schemaVersion: 1,
		agentId: projection.agentId,
		agentVersion: projection.agentVersion,
		configurationRevision: 1,
		generationId: "e".repeat(64),
		projections: [projection],
		appliedBindings: [
			{
				schemaVersion: 1,
				agentId: projection.agentId,
				agentVersion: projection.agentVersion,
				skillName: projection.manifest.name,
				skillVersion: projection.skillVersion,
				grant: projection.grant,
				configurationRevision: 1,
				syncRevision: 1,
				state: "synced",
				failureReason: null,
				appliedReceipt: {
					schemaVersion: 1,
					agentId: projection.agentId,
					agentVersion: projection.agentVersion,
					skillName: projection.manifest.name,
					configurationRevision: 1,
					syncRevision: 1,
					skillVersionId: projection.skillVersion.skillVersionId,
					generationId: "e".repeat(64),
					packageDigest: projection.skillVersion.packageDigest,
					manifestDigest: projection.skillVersion.manifestDigest,
					targetPath: projection.targetPath,
					readOnly: true,
				},
			},
		],
	});
	const claim = {
		...f.claim,
		deployment: {
			...workloadDesiredFixture(1, projection.agentId, "internal-only"),
			skillGenerationId: binding.generationId,
			skills: binding.projections,
			skillAppliedBindings: JSON.stringify(binding.appliedBindings),
		},
	};
	const sourceName = `${workloadResourceNameV1(projection.agentId)}-data`;
	await f.client.create({
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: {
			name: sourceName,
			namespace: workloadTestPolicy.namespace,
			labels: {
				"agent-infra.agora.io/agent": workloadResourceNameV1(
					projection.agentId,
				),
			},
			annotations: { "agent-infra.agora.io/agent-id": projection.agentId },
		},
	});
	return { ...f, claim, binding, sourceName };
}

function drainClaim(
	f: ReturnType<typeof fixture>,
	observation: SessionSandboxObservationV1,
): SessionSandboxReconciliationClaimV1 {
	return {
		...f.claim,
		purpose: "drain",
		desiredState: "stopped",
		drainComputeAllowed: true,
		resourceFence: f.claim.resourceFence + 1,
		sandbox: { ...f.claim.sandbox, generation: f.claim.sandbox.generation + 1 },
		lifecycle: {
			schemaVersion: 1,
			authority: {
				kind: "management",
				applicationId: "application-a",
				managementRevision: 2,
				managementFence: 2,
				workloadRevision: 2,
				targetDesiredState: "running",
			},
			source: {
				sandbox: f.claim.sandbox,
				resourceFence: f.claim.resourceFence,
				policy: f.claim.policy,
				deployment: f.claim.deployment,
				modelProjection: f.claim.modelProjection,
				observation,
			},
			stopReceipt: null,
		},
	};
}

it.each([
	["idle_reclaim", 200],
	["stop", 503],
	["stop", 409],
] as const)(
	"samples Session volume usage before %s and preserves cleanup",
	async (reason, status) => {
		const f = fixture();
		const signal = new AbortController().signal;
		const ready = await f.receive(f.claim, signal);
		const pod = ready.resources.find((r) => r.kind === "Pod");
		if (!pod) throw new Error("Missing source Pod");
		const drain = drainClaim(f, ready);
		if (!drain.lifecycle) throw new Error("Missing lifecycle");
		const observe = vi.fn();
		const recordDelete = vi.fn(async () => "committed" as const);
		const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
			expect(f.resources.has(`Pod/${pod.name}`)).toBe(true);
			expect(
				new Headers(init?.headers).get("x-agent-infra-session-pod-uid"),
			).toBe(pod.uid);
			const live = await f.client.read<V1Pod>("Pod", pod.name);
			if (!live) throw new Error("Expected live Pod");
			await f.client.replace(live);

			return status === 200
				? Response.json({ schemaVersion: 1, usedBytes: 4096, usedInodes: 3 })
				: new Response("private filesystem details", { status });
		});
		const receive = createProductionSessionSandboxReceiverV1(
			{ ...f.options, fetch },
			{
				serviceToken: sessionSandboxDeploymentTokenFixture,
			},
		);
		const stopped = await receive(
			{
				...drain,
				sessionCreatedAt: Date.now() - 60_000,
				lifecycle: {
					...drain.lifecycle,
					...(reason === "idle_reclaim" ? { reason } : {}),
					authority: {
						...drain.lifecycle.authority,
						targetDesiredState: "stopped",
					},
				},
			},
			signal,
			recordDelete,
			undefined,
			undefined,
			undefined,
			undefined,
			observe,
		);
		expect(stopped.status).toBe("stopped");
		expect(f.resources.has(`Pod/${pod.name}`)).toBe(false);
		expect(fetch).toHaveBeenCalledOnce();
		expect(observe.mock.invocationCallOrder[0]).toBeGreaterThan(
			recordDelete.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
		);
		expect(observe).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				operationRef: "workspace.volume.sample",
				agentId: f.claim.sandbox.agentId,
				sandboxResourceUid: pod.uid,
				outcome: status === 200 ? "completed" : "failed",
				volumeUsage: expect.objectContaining({
					stopReason: reason,
					sessionAgeMs: expect.any(Number),
					...(status === 200 ? { usedBytes: 4096, usedInodes: 3 } : {}),
				}),
				...(status === 503
					? { failureStep: "workspace.volume.statfs_unavailable" }
					: {}),
				...(status === 409
					? { failureStep: "workspace.volume.source_unverified" }
					: {}),
			}),
		);
		expect(JSON.stringify(observe.mock.calls)).not.toContain(
			"private filesystem details",
		);
	},
);

let ownerSecretKeys:
	| { readonly publicDer: Buffer; readonly privateDer: Buffer }
	| undefined;
function ownerSecretKeyPair() {
	if (!ownerSecretKeys) {
		const { privateKey, publicKey } = generateKeyPairSync("rsa", {
			modulusLength: 3072,
		});
		ownerSecretKeys = {
			publicDer: publicKey.export({ format: "der", type: "spki" }),
			privateDer: privateKey.export({ format: "der", type: "pkcs8" }),
		};
	}
	return ownerSecretKeys;
}

/** Real Platform DB ciphertext for one active custom Owner Secret (#3938). */
function encryptedOwnerSecret(
	input: {
		readonly ownerId?: string;
		readonly name?: string;
		readonly plaintext?: string;
	} = {},
) {
	const { publicDer } = ownerSecretKeyPair();
	const ownerId = input.ownerId ?? "actor-a";
	const pending = createSecretEncryptorV1({
		encryptionKeys: {
			schemaVersion: 1,
			activeWrappingKeyVersion: "key-a",
			keys: [
				{
					schemaVersion: 1,
					keyVersion: "key-a",
					wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
					publicKeySpkiDerBase64: publicDer.toString("base64"),
					publicKeyFingerprint: createHash("sha256")
						.update(publicDer)
						.digest("hex"),
					rsaModulusBits: 3072,
					status: "active",
				},
			],
		},
	}).encrypt({
		schemaVersion: 1,
		secretId: "owner-secret",
		ownerType: "agent-owner",
		ownerId,
		agentId: "agent-a",
		name: input.name ?? "MODEL_API_KEY",
		secretVersion: 1,
		configRevision: 1,
		plaintext: input.plaintext ?? "owner-value",
		occurredAt: "2026-11-05T00:00:00.000Z",
	});
	const reference = {
		schemaVersion: 1 as const,
		ownerType: "agent-owner" as const,
		ownerId,
		agentId: "agent-a",
		secretId: "owner-secret",
		secretVersion: 1,
		configRevision: 1,
		algorithmVersion: "aes-256-gcm:v1" as const,
		wrappingAlgorithmVersion: "rsa-oaep-sha256:v1" as const,
		wrappingKeyVersion: "key-a",
		name: "agent-owner-secret-v1-r1",
	};
	return {
		reference,
		record: {
			...pending,
			lifecycleState: "active" as const,
			kubernetesSecretRef: reference,
			activationFence: {
				schemaVersion: 1 as const,
				agentId: "agent-a",
				secretId: "owner-secret",
				secretVersion: 1,
				configRevision: 1,
				kubernetesSecretName: reference.name,
				workloadUid: "workload-a",
				workloadGeneration: 1,
				fence: 1,
			},
		},
	};
}

/** Custom platform-adapter receiver whose Owner values come only from ciphertext. */
function customOwnerSecretFixture(
	f: ReturnType<typeof fixture>,
	secret: ReturnType<typeof encryptedOwnerSecret> = encryptedOwnerSecret(),
	reference: ReturnType<
		typeof encryptedOwnerSecret
	>["reference"] = secret.reference,
) {
	const reads: string[] = [];
	const decryptions: Uint8Array[] = [];
	const audits: Parameters<SessionOwnerSecretSourceV1["auditDecryption"]>[0][] =
		[];
	const resolved: unknown[] = [];
	const behavior: {
		resolve?: () => Promise<readonly unknown[]>;
		audit?: (outcome: "succeeded" | "rejected") => Promise<void>;
		plaintext?: Uint8Array;
	} = {};
	const keyring = createWorkloadSecretKeyringDecryptorV1({
		keys: [
			{
				keyVersion: "key-a",
				privateKeyPkcs8DerBase64:
					ownerSecretKeyPair().privateDer.toString("base64"),
			},
		],
	});
	const deployment = workloadDesiredFixture(1, "agent-a", "internal-only");
	(deployment as { secretRefs: (typeof reference)[] }).secretRefs = [reference];
	const options: WorkloadRuntimeOptionsV1 = {
		...f.options,
		client: {
			...f.client,
			async read<T extends KubernetesObject>(
				kind: Parameters<typeof f.client.read>[0],
				name: string,
			): Promise<T | null> {
				reads.push(`${kind}/${name}`);
				return f.client.read<T>(kind, name);
			},
		},
		policy: { ...f.options.policy, nativeEgress: nativeEgressFixture() },
		decryptor: {
			async decrypt(input) {
				const result = await keyring.decrypt(input);
				if (result.outcome !== "decrypted") return result;
				const plaintext = behavior.plaintext ?? result.plaintext;
				if (plaintext !== result.plaintext) result.plaintext.fill(0);
				decryptions.push(plaintext);
				return { outcome: "decrypted", plaintext };
			},
		},
		sessionOwnerSecrets: {
			async resolve(input) {
				resolved.push(input.references);
				return behavior.resolve ? behavior.resolve() : [secret.record];
			},
			async auditDecryption(input) {
				audits.push(input);
				await behavior.audit?.(input.outcome);
			},
		},
	};
	const claim = { ...f.claim, deployment, modelProjection: null };
	return {
		secret,
		reads,
		decryptions,
		audits,
		resolved,
		behavior,
		options,
		claim,
		receive: createProductionSessionSandboxReceiverV1(options, {
			serviceToken: sessionSandboxDeploymentTokenFixture,
		}),
	};
}

it("rejects V1-only identity startup during assembly before any Pod, signing or retry", () => {
	const f = fixture();
	const workload = {
		...f.options,
		policy: {
			...f.options.policy,
			codexSessionExecutor: {
				resources: {
					requests: { cpu: "100m", memory: "64Mi" },
					limits: { cpu: "500m", memory: "256Mi" },
				},
			},
		},
	};
	const signing = vi.spyOn(runtimeIdentity, "issueExecutorStartIdentityV1");
	const issuer = generateKeyPairSync("ed25519");
	try {
		expect(() =>
			createProductionSessionSandboxReceiverV1(workload, {
				serviceToken: sessionSandboxDeploymentTokenFixture,
				executorIdentityIssuer: issuer.privateKey,
				executorDrainStartupTimeoutMs: 1000,
			}),
		).toThrow("WORKER_EXECUTOR_V2_APPROVALS_REQUIRED");
		expect(f.writes).toHaveLength(0);
		expect(f.resources.size).toBe(0);
		expect(signing).not.toHaveBeenCalled();
	} finally {
		signing.mockRestore();
	}
});

it("preserves ordinary executor deployment without an identity startup timeout or ref", async () => {
	const f = fixture();
	const policy = {
		...f.options.policy,
		codexSessionExecutor: {
			resources: {
				requests: { cpu: "100m", memory: "64Mi" },
				limits: { cpu: "500m", memory: "256Mi" },
			},
		},
	};
	const signing = vi.spyOn(runtimeIdentity, "issueExecutorStartIdentityV1");
	try {
		const receive = createProductionSessionSandboxReceiverV1(
			{ ...f.options, policy },
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		const observed = await receive(
			{
				...f.claim,
				policy: {
					...f.claim.policy,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(policy),
				},
			},
			new AbortController().signal,
		);
		expect(observed.status).toBe("observed");
		const pod = f.resources.get(`Pod/${f.claim.sandbox.resourceName}`) as V1Pod;
		expect(
			pod.spec?.containers.some(
				(container) => container.name === "codex-session-executor",
			),
		).toBe(true);
		for (const container of [
			...(pod.spec?.initContainers ?? []),
			...(pod.spec?.containers ?? []),
		])
			expect(
				container.env?.some(
					(entry) => entry.name === "AGENT_INFRA_EXECUTOR_STARTUP_REF",
				),
			).not.toBe(true);
		expect(signing).not.toHaveBeenCalled();
	} finally {
		signing.mockRestore();
	}
});

async function executorInstanceFixtureV2() {
	const f = fixture();
	const directory = await mkdtemp(join(tmpdir(), "worker-instance-"));
	const issuer = generateKeyPairSync("ed25519");
	const policy = {
		...f.options.policy,
		codexSessionExecutor: {
			resources: {
				requests: { cpu: "100m", memory: "64Mi" },
				limits: { cpu: "500m", memory: "256Mi" },
			},
		},
		executorInstanceStartupApprovals: [] as {
			schemaVersion: 2;
			imageDigest: string;
			verificationRef: string;
		}[],
	};
	const claim = {
		...f.claim,
		policy: {
			...f.claim.policy,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		},
	};
	const workload = { ...f.options, policy };
	const allocation = createSessionSandboxResourceInputResolverV1(workload, {
		serviceToken: sessionSandboxDeploymentTokenFixture,
		executorDrainStartupTimeoutMs: 10000,
	})(
		claim.sandbox,
		claim.policy,
		validateAgentWorkloadDesiredV1(claim.deployment),
		claim.modelProjection,
		"running",
		claim.sandbox.generation,
		claim.resourceFence,
	);
	const binding = allocation.runtime?.sessionExecutor?.binding;
	if (!binding) throw new Error("missing executor fixture binding");
	policy.executorInstanceStartupApprovals.push({
		schemaVersion: 2,
		imageDigest: binding.imageDigest,
		verificationRef: "contract-verified-image",
	});
	let state: ExecutorInstanceStateV2 | null = null;
	let drainLifecycle: NonNullable<
		SessionSandboxReconciliationClaimV1["lifecycle"]
	> | null = null;
	let deletionProgress: SessionSandboxDeletionProgressV1[] = [];
	const saveDeletionProgress = (progress: SessionSandboxDeletionProgressV1) => {
		deletionProgress = [
			...deletionProgress.filter(
				(existing) => existing.resource.kind !== progress.resource.kind,
			),
			progress,
		];
	};
	const history: ExecutorInstanceStateV2[] = [];
	const behavior = {
		unresolved: false,
		volumeStatus: 200,
		loseRetirementAcknowledgement: false,
		interruptPrepareRetirement: false,
		interruptAfterPreparePodAbsence: false,
	};
	let sampledPodResourceVersion: string | undefined;
	const ledger = async (mutation: ExecutorInstanceMutationV2) => {
		if (
			behavior.interruptPrepareRetirement &&
			!drainLifecycle &&
			mutation.kind === "retired"
		) {
			behavior.interruptPrepareRetirement = false;
			throw new Error("Worker stopped before committing executor retirement");
		}
		if (
			behavior.loseRetirementAcknowledgement &&
			mutation.kind === "retirement-progress" &&
			mutation.progress.resource.kind === "Pod" &&
			mutation.progress.callResult === "acknowledged"
		) {
			behavior.loseRetirementAcknowledgement = false;
			throw new Error(
				"Worker stopped before committing DELETE acknowledgement",
			);
		}
		const previousState = state;
		const replayingRetiredAbsence =
			drainLifecycle !== null &&
			mutation.kind === "retirement-progress" &&
			previousState?.phase === "retired" &&
			mutation.revision === previousState.revision &&
			previousState.retirement.some((item) =>
				isDeepStrictEqual(item, mutation.progress),
			);
		const result = replayingRetiredAbsence
			? { state: previousState, permit: false }
			: transitionExecutorInstanceV2({
					state,
					mutation,
					authority: {
						namespace: claim.policy.namespace,
						podName: claim.sandbox.resourceName,
						sandboxId: claim.sandbox.sandboxId,
						generation: claim.sandbox.generation,
						resourceFence: claim.resourceFence,
						configurationRevision: claim.policy.configurationRevision,
						imageDigest: claim.policy.imageDigest,
						now: Date.now(),
						hasUnresolvedExecution: behavior.unresolved,
						proofVerified: true,
					},
				});
		if (!result) return null;
		state = result.state;
		history.push(structuredClone(state));
		if (
			behavior.interruptAfterPreparePodAbsence &&
			!drainLifecycle &&
			mutation.kind === "retirement-progress" &&
			mutation.progress.resource.kind === "Pod" &&
			mutation.progress.state === "absent"
		) {
			behavior.interruptAfterPreparePodAbsence = false;
			throw new Error("Worker stopped after committing original Pod absence");
		}
		if (drainLifecycle && mutation.kind === "retirement-progress") {
			const { resource, deleteAttemptId, callResult, state } =
				mutation.progress;
			saveDeletionProgress({
				schemaVersion: 1,
				state,
				deleteAttemptId,
				deleteAttempted: callResult !== "not-attempted",
				deleteCallResult: callResult,
				sourceGeneration: drainLifecycle.source.sandbox.generation,
				resourceFence: drainLifecycle.source.resourceFence,
				managementFence: drainLifecycle.authority.managementFence,
				resource,
				preconditions: {
					uid: resource.uid,
					resourceVersion: resource.resourceVersion,
				},
				...(state === "absent"
					? {
							absence: {
								kind: resource.kind,
								namespace: resource.namespace,
								name: resource.name,
							},
						}
					: {}),
			});
		}
		return { state, permit: result.permit, deletionProgress };
	};
	const receiver = () =>
		createProductionSessionSandboxReceiverV1(workload, {
			serviceToken: sessionSandboxDeploymentTokenFixture,
			executorIdentityIssuer: issuer.privateKey,
			executorDrainStartupTimeoutMs: 10000,
		});
	let receive = receiver();
	const run = (previous: SessionSandboxObservationV1 | null = null) =>
		receive(
			{ ...claim, previousObservation: previous },
			new AbortController().signal,
			undefined,
			undefined,
			undefined,
			undefined,
			ledger,
		);
	let runner: ReturnType<typeof verifyExecutorStartIdentityV1> | undefined;
	let epoch = randomUUID();
	let pin: Awaited<ReturnType<typeof pinCodexSessionExecutorEpochV1>>;
	const transport = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (url, init) => {
			const path = new URL(String(url)).pathname;
			if (path === "/internal/runtime/v1/session-volume-usage") {
				expect(state?.phase).toBe("closing");
				expect(f.resources.has(`Pod/${claim.sandbox.resourceName}`)).toBe(true);
				expect(f.resources.has(`Service/${claim.sandbox.resourceName}`)).toBe(
					true,
				);
				expect(
					new Headers(init?.headers).get("x-agent-infra-session-pod-uid"),
				).toBe(state?.podUid);
				const live = await f.client.read<V1Pod>(
					"Pod",
					claim.sandbox.resourceName,
				);
				if (!live) throw new Error("Expected live executor Pod");
				sampledPodResourceVersion = (await f.client.replace(live)).metadata
					?.resourceVersion;

				return behavior.volumeStatus === 200
					? Response.json({ schemaVersion: 1, usedBytes: 4096, usedInodes: 3 })
					: new Response("private filesystem details", {
							status: behavior.volumeStatus,
						});
			}
			if (path === "/control/status") {
				if (!runner) throw new Error("missing original runner");
				const request = verifyExecutorControlV1(
					runner,
					path,
					JSON.parse(String(init?.body)),
				);
				if (!request)
					throw new Error("invalid original control authentication");
				return Response.json(
					signExecutorControlV1(
						runner,
						`${path}/result`,
						{ epoch },
						request.requestId,
						request.deadline,
					),
				);
			}
			if (path !== "/internal/runtime/v2/executor-startup/read" || !pin)
				throw new Error("unexpected fixture destination");
			const request = JSON.parse(String(init?.body));
			const sandboxToken = sessionSandboxServiceTokenV1(
				sessionSandboxDeploymentTokenFixture,
				workload.policy.namespace,
				claim.sandbox.sandboxId,
			);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				`Bearer ${runtimeIdentity.registeredSessionPodToken(sandboxToken, request.podUid)}`,
			);
			return Response.json(await pin.read(request.challenge));
		});
	return {
		...f,
		claim,
		workload,
		behavior,
		history,
		binding,
		run,
		async drain(
			ready: SessionSandboxObservationV1,
			reason: "stop" | "idle_reclaim",
			observe: NonNullable<Parameters<typeof receive>[7]>,
			drainComputeAllowed = true,
		) {
			const claimToStop = drainClaim({ ...f, claim }, ready);
			const lifecycle = claimToStop.lifecycle;
			if (!lifecycle) throw new Error("Missing drain lifecycle");
			drainLifecycle = {
				...lifecycle,
				...(reason === "idle_reclaim" ? { reason } : {}),
				authority: {
					...lifecycle.authority,
					targetDesiredState: "stopped",
				},
				deletionProgress,
			};
			try {
				return await receive(
					{ ...claimToStop, drainComputeAllowed, lifecycle: drainLifecycle },
					new AbortController().signal,
					async (progress) => {
						saveDeletionProgress(progress);
						return "committed";
					},
					undefined,
					undefined,
					undefined,
					ledger,
					observe,
				);
			} finally {
				drainLifecycle = null;
			}
		},
		deletionProgress: () => deletionProgress,
		state: () => state,
		sampledVersion: () => sampledPodResourceVersion,
		restartWorker() {
			receive = receiver();
		},
		async boot() {
			if (!state) throw new Error("missing persisted startup");
			const secret = f.resources.get(`Secret/${state.startupRef}`) as V1Secret;
			const start = executorInstanceStartV2(state);
			const host = verifyExecutorStartIdentityV1(
				JSON.parse(Buffer.from(secret.data?.host ?? "", "base64").toString()),
				{
					...start,
					role: "host",
					now: Date.now(),
					issuerKey: issuer.publicKey,
				},
			);
			runner = verifyExecutorStartIdentityV1(
				JSON.parse(Buffer.from(secret.data?.runner ?? "", "base64").toString()),
				{
					...start,
					role: "runner",
					now: Date.now(),
					issuerKey: issuer.publicKey,
				},
			);
			epoch = randomUUID();
			pin = await pinCodexSessionExecutorEpochV1(
				directory,
				{
					binding,
					podUid: state.podUid ?? "",
					epoch,
					assertCurrent: async () => {},
					onFailure: () => () => {},
					close: async () => {},
				},
				host,
				state.configurationVersion,
			);
			const pod = f.resources.get(`Pod/${claim.sandbox.resourceName}`) as V1Pod;
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
				initContainerStatuses: [
					{
						name: "codex-session-workspace-init",
						image: "fixture",
						imageID: "fixture",
						ready: false,
						restartCount: 0,
						state: { terminated: { exitCode: 0 } },
					},
				],
			};
			await f.client.replace(pod);
		},
		driftEpoch() {
			epoch = randomUUID();
		},
		async close() {
			transport.mockRestore();
			await rm(directory, { recursive: true, force: true });
		},
	};
}

describe("production SessionSandbox resource receiver", () => {
	it.each([
		"retired-pvc",
		"closing-pvc",
		"closing-pod-and-pvc",
		"closing-pod-delete-ack-lost",
	] as const)(
		"uses prepare retirement evidence to stop a Sandbox with a %s source",
		async (source) => {
			const f = await executorInstanceFixtureV2();
			const clock = Date.now;
			try {
				const first = await f.run();
				const original = f.state();
				if (!original) throw new Error("Expected prepared instance");
				Date.now = () => original.expiresAt + 1;
				const interrupted = source !== "retired-pvc";
				const lostDelete = source === "closing-pod-delete-ack-lost";
				if (lostDelete) {
					f.behavior.loseRetirementAcknowledgement = true;
					await expect(f.run(first)).rejects.toThrow(
						"Worker stopped before committing DELETE acknowledgement",
					);
				} else if (interrupted) {
					f.behavior.interruptPrepareRetirement = true;
					await expect(f.run(first)).rejects.toThrow(
						"Worker stopped before committing executor retirement",
					);
				} else {
					await expect(f.run(first)).resolves.toMatchObject({
						status: "unknown",
					});
				}
				Date.now = clock;
				const previous = f.state();
				expect(previous?.phase).toBe(interrupted ? "closing" : "retired");
				expect(
					previous?.retirement.map((entry) => entry.resource.kind).sort(),
				).toEqual(lostDelete ? ["Pod"] : ["Pod", "Service"]);
				if (lostDelete)
					expect(previous?.retirement[0]).toMatchObject({
						state: "delete-requested",
						callResult: "not-attempted",
					});
				const pvc = first.resources.find(
					(resource) => resource.kind === "PersistentVolumeClaim",
				);
				if (!pvc) throw new Error("Expected prepared PVC");
				const capturesPod = source === "closing-pod-and-pvc" || lostDelete;
				const sourceObservation: SessionSandboxObservationV1 = {
					status: "unknown",
					resources: first.resources.filter(
						(resource) =>
							resource.kind === "PersistentVolumeClaim" ||
							(capturesPod && resource.kind === "Pod"),
					),
				};
				expect(sourceObservation.resources).toHaveLength(capturesPod ? 2 : 1);
				expect(f.deletionProgress()).toEqual([]);
				const deleteResult = vi.spyOn(f.client, "deleteResult");
				const retireDelete = vi.spyOn(f.client, "delete");
				const observed = await f.drain(sourceObservation, "stop", vi.fn());
				expect(observed.status).toBe("observed");
				const stopped = await f.drain(observed, "stop", vi.fn());
				expect(stopped).toMatchObject({
					status: "stopped",
					resources: [pvc],
				});
				for (const entry of previous?.retirement ?? []) {
					expect(stopped.sourceStop?.removed).toContainEqual(
						expect.objectContaining({
							resource: entry.resource,
							preconditions: {
								uid: entry.resource.uid,
								resourceVersion: entry.resource.resourceVersion,
							},
						}),
					);
					expect(f.deletionProgress()).toContainEqual(
						expect.objectContaining({
							deleteAttemptId: entry.deleteAttemptId,
							state: "absent",
						}),
					);
				}
				expect(
					deleteResult.mock.calls.map(([resource]) => resource.kind),
				).not.toContain("Pod");
				expect(
					deleteResult.mock.calls.map(([resource]) => resource.kind),
				).not.toContain("Service");
				expect(
					retireDelete.mock.calls
						.map(([resource]) => resource.kind)
						.filter((kind) => kind === "Pod" || kind === "Service"),
				).toEqual(lostDelete ? ["Service"] : []);
			} finally {
				Date.now = clock;
				await f.close();
			}
		},
	);

	it.each(["remaining Service", "absent Service"] as const)(
		"rejects a same-name replacement during prepare retirement takeover with a %s",
		async (serviceState) => {
			const f = await executorInstanceFixtureV2();
			const clock = Date.now;
			try {
				const first = await f.run();
				const original = f.state();
				const name = f.claim.sandbox.resourceName;
				const pod = await f.client.read<V1Pod>("Pod", name);
				if (!original || !pod) throw new Error("Expected prepared Pod");
				Date.now = () => original.expiresAt + 1;
				const serviceRemains = serviceState === "remaining Service";
				f.behavior.interruptPrepareRetirement = !serviceRemains;
				f.behavior.interruptAfterPreparePodAbsence = serviceRemains;
				await expect(f.run(first)).rejects.toThrow(
					serviceRemains
						? "Worker stopped after committing original Pod absence"
						: "Worker stopped before committing executor retirement",
				);
				Date.now = clock;
				const originalAttempt = f
					.state()
					?.retirement.find((entry) => entry.resource.kind === "Pod");
				if (!originalAttempt)
					throw new Error("Expected original Pod deletion attempt");
				expect(originalAttempt.state).toBe("absent");
				expect(await f.client.read("Pod", name)).toBeNull();
				expect((await f.client.read("Service", name)) !== null).toBe(
					serviceRemains,
				);
				const replacement = await f.client.create(pod);
				expect(replacement.metadata?.uid).not.toBe(original.podUid);
				const deleteResult = vi.spyOn(f.client, "deleteResult");
				const source: SessionSandboxObservationV1 = {
					status: "unknown",
					resources: first.resources.filter(
						(entry) => entry.kind === "PersistentVolumeClaim",
					),
				};

				await expect(async () => {
					const readback = await f.drain(source, "stop", vi.fn());
					expect(readback.resources.map((entry) => entry.uid)).not.toContain(
						replacement.metadata?.uid,
					);
					await f.drain(readback, "stop", vi.fn());
				}).rejects.toMatchObject({ code: "conflict" });
				expect(f.state()?.phase).toBe("closing");
				expect(
					f.deletionProgress().some((entry) => entry.resource.kind === "Pod"),
				).toBe(false);
				expect(
					deleteResult.mock.calls.map(([resource]) => resource.kind),
				).not.toContain("Pod");
				expect((await f.client.read("Pod", name))?.metadata?.uid).toBe(
					replacement.metadata?.uid,
				);

				await f.client.delete(replacement);
				f.restartWorker();
				const observed = await f.drain(source, "stop", vi.fn());
				expect(observed.status).toBe("observed");
				const stopped = await f.drain(observed, "stop", vi.fn());
				expect(stopped).toMatchObject({
					status: "stopped",
					resources: source.resources,
				});
				expect(stopped.sourceStop?.removed).toContainEqual(
					expect.objectContaining({
						resource: originalAttempt.resource,
						preconditions: {
							uid: originalAttempt.resource.uid,
							resourceVersion: originalAttempt.resource.resourceVersion,
						},
					}),
				);
				expect(f.deletionProgress()).toContainEqual(
					expect.objectContaining({
						deleteAttemptId: originalAttempt.deleteAttemptId,
						state: "absent",
					}),
				);
				expect(
					deleteResult.mock.calls.map(([resource]) => resource.kind),
				).not.toContain("Pod");
			} finally {
				Date.now = clock;
				await f.close();
			}
		},
	);

	it("resumes Sandbox stop after the Pod DELETE outcome was lost before persistence", async () => {
		const f = await executorInstanceFixtureV2();
		try {
			const first = await f.run();
			await f.boot();
			const ready = await f.run(first);
			const pod = ready.resources.find((r) => r.kind === "Pod");
			const pvc = ready.resources.find(
				(r) => r.kind === "PersistentVolumeClaim",
			);
			if (!pod || !pvc) throw new Error("Missing original Pod or PVC");
			const name = f.claim.sandbox.resourceName;
			const remove = f.client.delete;
			const deletePod = vi
				.spyOn(f.client, "delete")
				.mockImplementation(async (resource) => {
					if (resource.kind === "Pod")
						expect(
							f
								.deletionProgress()
								.find((entry) => entry.resource.kind === "Pod"),
						).toMatchObject({
							state: "delete-requested",
							deleteCallResult: "not-attempted",
							preconditions: {
								uid: pod.uid,
								resourceVersion: resource.metadata?.resourceVersion,
							},
						});
					await remove(resource);
				});
			f.behavior.loseRetirementAcknowledgement = true;

			await expect(f.drain(ready, "stop", vi.fn())).rejects.toThrow(
				"Worker stopped before committing DELETE acknowledgement",
			);
			expect(await f.client.read("Pod", name)).toBeNull();
			expect(f.state()?.phase).toBe("closing");
			const intent = f
				.state()
				?.retirement.find((r) => r.resource.kind === "Pod");
			expect(intent).toMatchObject({
				state: "delete-requested",
				callResult: "not-attempted",
				resource: { uid: pod.uid },
			});

			f.restartWorker();
			const held = await f.drain(ready, "stop", vi.fn(), false);
			expect(held).toEqual({ status: "unknown", resources: ready.resources });
			expect(f.state()?.retirement).toEqual([intent]);

			const stopped = await f.drain(ready, "stop", vi.fn());
			expect(stopped).toMatchObject({
				status: "stopped",
				sourceStop: { retainedPVC: { uid: pvc.uid } },
			});
			const actualPodDelete = deletePod.mock.calls.find(
				([resource]) => resource.kind === "Pod",
			)?.[0];
			expect(actualPodDelete?.metadata?.resourceVersion).not.toBe(
				pod.resourceVersion,
			);
			expect(
				f.deletionProgress().find((entry) => entry.resource.kind === "Pod"),
			).toMatchObject({
				state: "absent",
				deleteAttemptId: intent?.deleteAttemptId,
				deleteCallResult: "unknown",
				preconditions: {
					uid: pod.uid,
					resourceVersion: actualPodDelete?.metadata?.resourceVersion,
				},
			});
			expect(
				stopped.sourceStop?.removed.find(
					(entry) => entry.resource.kind === "Pod",
				)?.preconditions,
			).toEqual({
				uid: pod.uid,
				resourceVersion: actualPodDelete?.metadata?.resourceVersion,
			});
			expect(f.state()?.phase).toBe("retired");
			expect(
				f.state()?.retirement.find((r) => r.resource.kind === "Pod"),
			).toEqual({
				...intent,
				state: "absent",
				callResult: "unknown",
			});
			expect(
				deletePod.mock.calls.filter(([resource]) => resource.kind === "Pod"),
			).toHaveLength(1);
			expect(
				(await f.client.read("PersistentVolumeClaim", name))?.metadata?.uid,
			).toBe(pvc.uid);
		} finally {
			await f.close();
		}
	});

	it.each([
		["idle_reclaim", 200],
		["stop", 503],
	] as const)(
		"samples volume before retiring a persisted executor for %s (HTTP %s)",
		async (reason, status) => {
			const f = await executorInstanceFixtureV2();
			try {
				const first = await f.run();
				await f.boot();
				const ready = await f.run(first);
				expect(ready.status).toBe("ready");
				expect(f.state()?.phase).toBe("adopted");
				f.behavior.volumeStatus = status;
				let publishedAfterDeleteIntent = false;
				const observe = vi.fn(() => {
					publishedAfterDeleteIntent =
						f
							.state()
							?.retirement.some(
								(entry) => entry.callResult === "not-attempted",
							) === true;
				});
				const stopped = await f.drain(ready, reason, observe);
				expect(stopped.status).toBe("stopped");
				expect(publishedAfterDeleteIntent).toBe(true);
				expect(f.state()?.phase).toBe("retired");
				expect(f.sampledVersion()).toBeTypeOf("string");
				expect(
					f.state()?.retirement.find((entry) => entry.resource.kind === "Pod")
						?.resource.resourceVersion,
				).toBe(f.sampledVersion());
				expect(observe).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining(
						status === 200
							? {
									outcome: "completed",
									volumeUsage: expect.objectContaining({
										usedBytes: 4096,
										usedInodes: 3,
									}),
								}
							: {
									outcome: "failed",
									failureStep: "workspace.volume.statfs_unavailable",
								},
					),
				);
				expect(JSON.stringify(observe.mock.calls)).not.toContain(
					"private filesystem details",
				);
				expect(
					f.resources.has(
						`PersistentVolumeClaim/${f.claim.sandbox.resourceName}`,
					),
				).toBe(true);
			} finally {
				await f.close();
			}
		},
	);

	it("rebuilds an authorized executor on the same fence with a fresh reference and preserves the original deadline/history", async () => {
		const f = await executorInstanceFixtureV2();
		try {
			const first = await f.run();
			expect(first.status).toBe("observed");
			await f.boot();
			const ready = await f.run(first);
			expect(ready.status).toBe("ready");
			const original = structuredClone(f.state());
			if (!original) throw new Error("missing original");
			expect(original.phase).toBe("adopted");
			expect(original.cleanup).toBe("absent");
			expect(JSON.stringify(original)).not.toContain("privateKey");
			f.resources.delete(`Pod/${f.claim.sandbox.resourceName}`);
			const retired = await f.run(ready);
			expect(f.state()?.phase).toBe("retired");
			f.restartWorker();
			const next = await f.run(retired);
			expect(next.status).toBe("observed");
			const replacement = f.state();
			expect(replacement?.startupRef).not.toBe(original.startupRef);
			expect(replacement?.attemptId).not.toBe(original.attemptId);
			expect(replacement?.podUid).not.toBe(original.podUid);
			expect(replacement?.resourceFence).toBe(original.resourceFence);
			expect(
				f.history.some(
					(row) =>
						row.attemptId === original.attemptId &&
						row.adoption?.epoch === original.adoption?.epoch,
				),
			).toBe(true);
			await f.boot();
			const nextReady = await f.run(next);
			expect(nextReady.status).toBe("ready");
			expect(nextReady.executorInstance?.startupRef).toBe(
				replacement?.startupRef,
			);
		} finally {
			await f.close();
		}
	});
	it.each(["Pod", "Secret"])(
		"recovers a lost %s create response without new keys, reference or a second create",
		async (kind) => {
			const f = await executorInstanceFixtureV2();
			const create = f.client.create;
			let lost = false;
			let calls = 0;
			f.client.create = async (object) => {
				const result = await create(object);
				if (
					object.kind === kind &&
					(kind !== "Secret" ||
						object.metadata?.name?.startsWith("executor-v2-"))
				) {
					calls++;
					if (!lost) {
						lost = true;
						throw new Error("lost response");
					}
				}
				return result;
			};
			try {
				await expect(f.run()).rejects.toThrow();
				const original = structuredClone(f.state());
				f.restartWorker();
				const recovered = await f.run();
				expect(recovered.status).toBe("observed");
				expect(calls).toBe(1);
				expect(f.state()?.attemptId).toBe(original?.attemptId);
				expect(f.state()?.expiresAt).toBe(original?.expiresAt);
				if (kind === "Secret")
					expect(f.state()?.delivery).toEqual(original?.delivery);
			} finally {
				await f.close();
			}
		},
	);
	it("retains the original instance and stops replacement when its execution is unresolved", async () => {
		const f = await executorInstanceFixtureV2();
		try {
			const first = await f.run();
			await f.boot();
			const ready = await f.run(first);
			const original = structuredClone(f.state());
			f.behavior.unresolved = true;
			f.resources.delete(`Pod/${f.claim.sandbox.resourceName}`);
			const writes = f.writes.length;
			await expect(f.run(ready)).rejects.toThrow();
			expect(f.state()).toEqual(original);
			expect(f.writes.length).toBe(writes);
		} finally {
			await f.close();
		}
	});
	it("rejects a replacement epoch without changing adoption or minting a new pin", async () => {
		const f = await executorInstanceFixtureV2();
		try {
			const first = await f.run();
			await f.boot();
			const ready = await f.run(first);
			const original = structuredClone(f.state());
			f.driftEpoch();
			await expect(f.run(ready)).rejects.toThrow();
			expect(f.state()).toEqual(original);
		} finally {
			await f.close();
		}
	});

	it("holds a residual old projection before authorizing another startup intent", async () => {
		const f = await executorInstanceFixtureV2();
		try {
			const first = await f.run();
			const originalProjection = structuredClone(
				f.resources.get(`Secret/${f.state()?.startupRef}`),
			);
			await f.boot();
			const ready = await f.run(first);
			f.resources.delete(`Pod/${f.claim.sandbox.resourceName}`);
			const retired = await f.run(ready);
			const old = structuredClone(f.state());
			if (!originalProjection) throw new Error("missing original projection");
			f.resources.set(`Secret/${old?.startupRef}`, originalProjection);
			const writes = f.writes.length;
			await expect(f.run(retired)).rejects.toThrow();
			expect(f.state()).toEqual(old);
			expect(f.writes.length).toBe(writes);
			f.resources.delete(`Secret/${old?.startupRef}`);
			expect((await f.run(retired)).status).toBe("observed");
			expect(f.state()?.attemptId).not.toBe(old?.attemptId);
		} finally {
			await f.close();
		}
	});
	it("does not reuse late Ready or the expired startup deadline for a replacement", async () => {
		const f = await executorInstanceFixtureV2();
		const clock = Date.now;
		try {
			const first = await f.run();
			await f.boot();
			const original = structuredClone(f.state());
			if (!original) throw new Error("missing startup");
			const pod = f.resources.get(
				`Pod/${f.claim.sandbox.resourceName}`,
			) as V1Pod;
			if (!pod.status) throw new Error("missing fixture status");
			pod.status.conditions = [
				{
					type: "Ready",
					status: "True",
					lastTransitionTime: new Date(original.expiresAt + 1),
				},
			];
			Date.now = () => original.expiresAt + 5;
			const retired = await f.run(first);
			expect(retired.status).toBe("unknown");
			expect(f.state()?.phase).toBe("retired");
			expect(f.state()?.adoption).toBeNull();
			const next = await f.run(retired);
			expect(next.status).toBe("observed");
			expect(f.state()?.startupRef).not.toBe(original.startupRef);
			expect(f.state()?.expiresAt).toBeGreaterThan(original.expiresAt);
			expect(f.state()?.adoption).toBeNull();
		} finally {
			Date.now = clock;
			await f.close();
		}
	});
	it("refuses an undeclared V2 consumer before creating a Pod or issuing material", async () => {
		const f = await executorInstanceFixtureV2();
		try {
			f.workload.policy.executorInstanceStartupApprovals = [];
			await expect(f.run()).rejects.toThrow();
			expect(f.state()).toBeNull();
			expect(f.writes).toHaveLength(0);
		} finally {
			await f.close();
		}
	});

	it.each(["unknown", "acknowledged-visible"])(
		"closes the original Service independently while Pod DELETE is %s",
		async (outcome) => {
			const f = await executorInstanceFixtureV2();
			const clock = Date.now;
			const remove = f.client.delete;
			const deletes = { Pod: 0, Service: 0 };
			try {
				await f.run();
				const original = structuredClone(f.state());
				if (!original) throw new Error("missing original instance");
				f.client.delete = async (object) => {
					if (object.kind === "Pod") {
						deletes.Pod++;
						if (outcome === "unknown")
							throw new Error("Pod DELETE outcome unknown");
						return;
					}
					if (object.kind === "Service") deletes.Service++;
					return remove(object);
				};
				Date.now = () => original.expiresAt + 1;
				await expect(f.run()).rejects.toThrow();
				await expect(f.run()).rejects.toThrow();
				expect(deletes).toEqual({ Pod: 1, Service: 1 });
				expect(f.resources.has(`Service/${f.claim.sandbox.resourceName}`)).toBe(
					false,
				);
				expect(
					f.resources.get(`Pod/${f.claim.sandbox.resourceName}`)?.metadata?.uid,
				).toBe(original.podUid);
				expect(f.state()?.phase).toBe("closing");
				expect(f.state()?.attemptId).toBe(original.attemptId);
				expect(f.state()?.expiresAt).toBe(original.expiresAt);
				expect(
					f.state()?.retirement.find((item) => item.resource.kind === "Pod"),
				).toMatchObject({
					state: "delete-requested",
					callResult: outcome === "unknown" ? "unknown" : "acknowledged",
				});
				expect(
					f.state()?.retirement.find((item) => item.resource.kind === "Service")
						?.state,
				).toBe("absent");
			} finally {
				Date.now = clock;
				await f.close();
			}
		},
	);
	it("retains an unknown Service DELETE without resending or declaring retirement", async () => {
		const f = await executorInstanceFixtureV2();
		const clock = Date.now;
		const remove = f.client.delete;
		const deletes = { Pod: 0, Service: 0 };
		try {
			await f.run();
			const original = structuredClone(f.state());
			if (!original) throw new Error("missing original instance");
			f.client.delete = async (object) => {
				if (object.kind === "Service") {
					deletes.Service++;
					throw new Error("Service DELETE outcome unknown");
				}
				if (object.kind === "Pod") deletes.Pod++;
				return remove(object);
			};
			Date.now = () => original.expiresAt + 1;
			await expect(f.run()).rejects.toThrow();
			await expect(f.run()).rejects.toThrow();
			expect(deletes).toEqual({ Pod: 1, Service: 1 });
			expect(f.resources.has(`Pod/${f.claim.sandbox.resourceName}`)).toBe(
				false,
			);
			expect(f.resources.has(`Service/${f.claim.sandbox.resourceName}`)).toBe(
				true,
			);
			expect(f.state()?.phase).toBe("closing");
			expect(
				f.state()?.retirement.find((item) => item.resource.kind === "Service"),
			).toMatchObject({ state: "delete-requested", callResult: "unknown" });
			expect(f.state()?.attemptId).toBe(original.attemptId);
		} finally {
			Date.now = clock;
			await f.close();
		}
	});
	it.each([
		["Pod", "uid"],
		["Service", "uid"],
		["Pod", "generation"],
		["Pod", "fence"],
		["Service", "fence"],
	])(
		"never deletes a %s with mismatched %s while closing other original resources",
		async (kind, drift) => {
			const f = await executorInstanceFixtureV2();
			const clock = Date.now;
			const read = f.client.read;
			const remove = f.client.delete;
			const deleted: string[] = [];
			try {
				await f.run();
				const original = structuredClone(f.state());
				if (!original) throw new Error("missing original instance");
				f.client.read = async <T extends KubernetesObject>(
					resourceKind: Parameters<typeof read>[0],
					name: string,
				): Promise<T | null> => {
					const object = await read<T>(resourceKind, name);
					if (
						!object?.metadata ||
						resourceKind !== kind ||
						f.state()?.phase !== "closing"
					)
						return object;
					if (drift === "uid") object.metadata.uid = "replacement-uid";
					else if (drift === "generation" && object.metadata.labels)
						object.metadata.labels["agent-infra.agora.io/generation"] = "0";
					else if (object.metadata.annotations)
						object.metadata.annotations["agent-infra.agora.io/fence"] = "0";
					return object;
				};
				f.client.delete = async (object) => {
					deleted.push(object.kind ?? "");
					return remove(object);
				};
				Date.now = () => original.expiresAt + 1;
				await expect(f.run()).rejects.toThrow();
				expect(deleted).not.toContain(kind);
				expect(deleted).toContain(kind === "Pod" ? "Service" : "Pod");
				expect(f.state()?.phase).toBe("closing");
				expect(f.state()?.attemptId).toBe(original.attemptId);
			} finally {
				Date.now = clock;
				await f.close();
			}
		},
	);
	it("closes expired Pod and route while an unobserved identity write stays unknown", async () => {
		const f = await executorInstanceFixtureV2();
		const clock = Date.now;
		const create = f.client.create;
		f.client.create = async (object) => {
			if (
				object.kind === "Secret" &&
				object.metadata?.name?.startsWith("executor-v2-")
			)
				throw new Error("identity write outcome unknown");
			return create(object);
		};
		try {
			await expect(f.run()).rejects.toThrow();
			const original = structuredClone(f.state());
			if (!original) throw new Error("missing original intent");
			Date.now = () => original.expiresAt + 1;
			await expect(f.run()).rejects.toThrow();
			expect(f.resources.has(`Pod/${f.claim.sandbox.resourceName}`)).toBe(
				false,
			);
			expect(f.resources.has(`Service/${f.claim.sandbox.resourceName}`)).toBe(
				false,
			);
			expect(
				f.resources.has(
					`PersistentVolumeClaim/${f.claim.sandbox.resourceName}`,
				),
			).toBe(true);
			expect(f.state()?.phase).toBe("closing");
			expect(f.state()?.attemptId).toBe(original.attemptId);
			expect(f.state()?.cleanup).not.toBe("absent");
			const writes = f.writes.length;
			await expect(f.run()).rejects.toThrow();
			expect(f.writes.length).toBe(writes);
			expect(f.state()?.expiresAt).toBe(original.expiresAt);
		} finally {
			Date.now = clock;
			await f.close();
		}
	});
	it.each(["unready", "late-ready"])(
		"retires the approved V2 executor on deadline expiry (%s)",
		async (readiness) => {
			const f = await executorInstanceFixtureV2();
			const clock = Date.now;
			try {
				const first = await f.run();
				if (readiness === "late-ready") await f.boot();
				const original = structuredClone(f.state());
				if (!original) throw new Error("missing original V2 intent");
				if (readiness === "late-ready") {
					const pod = f.resources.get(
						`Pod/${f.claim.sandbox.resourceName}`,
					) as V1Pod;
					if (!pod.status) throw new Error("missing original Pod status");
					pod.status.conditions = [
						{
							type: "Ready",
							status: "True",
							lastTransitionTime: new Date(original.expiresAt + 1),
						},
					];
				}
				Date.now = () => original.expiresAt + 1;
				const expired = await f.run(first);
				expect(expired).toMatchObject({
					status: "unknown",
					failureCode: "runtime.executor_identity_timeout",
				});
				expect(f.state()?.phase).toBe("retired");
				expect(f.state()?.adoption).toBeNull();
				expect(f.state()?.attemptId).toBe(original.attemptId);
				expect(f.resources.has(`Service/${f.claim.sandbox.resourceName}`)).toBe(
					false,
				);
				expect(f.resources.has(`Pod/${f.claim.sandbox.resourceName}`)).toBe(
					false,
				);
				expect(
					f.resources.has(
						`PersistentVolumeClaim/${f.claim.sandbox.resourceName}`,
					),
				).toBe(true);
			} finally {
				Date.now = clock;
				await f.close();
			}
		},
	);

	it("takes the image pull Secret only from deployment policy", async () => {
		const f = fixture();
		const receive = createProductionSessionSandboxReceiverV1(
			{
				...f.options,
				policy: { ...f.options.policy, imagePullSecretName: "registry-pull" },
			},
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		const forgedClaim = { ...f.claim, imagePullSecretName: "untrusted-pull" };
		expect(
			(await receive(forgedClaim, new AbortController().signal)).status,
		).toBe("observed");
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		expect(pod.spec?.imagePullSecrets).toEqual([{ name: "registry-pull" }]);
		expect(JSON.stringify(pod.spec?.containers)).not.toContain("registry-pull");
	});

	it("performs one full observe after apply instead of a hot 100ms loop (#3739)", async () => {
		const f = fixture();
		const observed = await f.receive(f.claim, new AbortController().signal);
		expect(observed.status).toBe("observed");
		// One read can come from apply's ownership check; no 100ms observe loop follows.
		expect(f.podReads()).toBeLessThanOrEqual(2);
	});

	it("carries the verified Hub generation to the Session without sharing its workspace", async () => {
		const f = await skillFixture();
		const signal = new AbortController().signal;
		const observation = await f.receive(f.claim, signal);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		const container = pod.spec?.containers[0];
		expect(container?.volumeMounts).toContainEqual({
			name: "skill-hub",
			mountPath: "/opt/agent-infra-skill-hub/.agents",
			subPath: `generations/${f.binding.generationId}/.agents`,
			readOnly: true,
		});
		expect(pod.spec?.volumes).toContainEqual({
			name: "skill-hub",
			persistentVolumeClaim: { claimName: f.sourceName, readOnly: true },
		});
		expect(pod.spec?.volumes).toContainEqual({
			name: "workspace",
			persistentVolumeClaim: { claimName: "sandbox-allocation-a" },
		});
		expect(
			JSON.parse(
				container?.env?.find(
					(e) => e.name === "AGENT_INFRA_RUNTIME_SKILL_HUB_BINDING",
				)?.value ?? "null",
			),
		).toEqual(f.binding);
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		expect(
			(
				await f.receive(
					{ ...f.claim, previousObservation: observation },
					signal,
				)
			).status,
		).toBe("ready");
	});

	it("delivers a sealed Skill generation to Session nodes without mounting the Agent RWO volume", async () => {
		const f = await skillFixture();
		const image = `registry.example.test/worker@sha256:${"f".repeat(64)}`;
		const claim = {
			...f.claim,
			deployment: {
				...f.claim.deployment,
				persistentVolume: null,
				skillDeliveryImage: image,
			},
		};
		const receive = createProductionSessionSandboxReceiverV1(
			{
				...f.options,
				policy: {
					...f.options.policy,
					skillDeliveryImage: `registry.example.test/worker@sha256:${"a".repeat(64)}`,
				},
			},
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		const { name, digest, manifest } = skillHubDeliveryIdentityV1(f.binding);
		const index = Buffer.from(
			`# Skills\n\n- session-notes@1.0.0 (${"a".repeat(64)})\n`,
		);
		await f.client.create<V1Secret>({
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				name,
				namespace: workloadTestPolicy.namespace,
				annotations: {
					"agent-infra.agora.io/agent-id": f.binding.agentId,
					"agent-infra.agora.io/skill-delivery": digest,
				},
			},
			immutable: true,
			type: "Opaque",
			data: {
				"manifest.json": Buffer.from(JSON.stringify(manifest)).toString(
					"base64",
				),
				...Object.fromEntries(
					manifest.files.map((file) => [
						file.key,
						(file.path === "SKILLS.md" ? index : Buffer.from("x")).toString(
							"base64",
						),
					]),
				),
			},
		});
		f.resources.delete(`PersistentVolumeClaim/${f.sourceName}`);
		const observed = await receive(claim, new AbortController().signal);
		expect(observed.status).toBe("observed");
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		expect(pod.spec?.initContainers?.[0]?.image).toBe(image);
		expect(pod.spec?.containers[0]?.volumeMounts).toContainEqual({
			name: "skill-files",
			mountPath: "/opt/agent-infra-skill-hub/.agents",
			subPath: ".agents",
			readOnly: true,
		});
		expect(
			pod.spec?.volumes?.some(
				(v) => v.persistentVolumeClaim?.claimName === f.sourceName,
			),
		).toBe(false);
		expect(
			pod.spec?.containers[0]?.volumeMounts?.some(
				(m) => m.name === "skill-package",
			),
		).toBe(false);
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		expect(
			(
				await receive(
					{ ...claim, previousObservation: observed },
					new AbortController().signal,
				)
			).status,
		).toBe("ready");
		const init = pod.spec?.initContainers?.[0];
		if (!init) throw new Error();
		init.args = ["0".repeat(64)];
		await expect(
			receive(
				{ ...claim, previousObservation: observed },
				new AbortController().signal,
			),
		).rejects.toThrow();
	});

	it("prepares a resumed Session from its frozen Skill PVC after the Agent adopts emptyDir", async () => {
		const f = await skillFixture();
		const {
			agentId,
			configRevision,
			persistentVolume,
			skills,
			skillGenerationId,
			skillAppliedBindings,
		} = f.claim.deployment;
		const claim = {
			...f.claim,
			deployment: {
				...f.claim.deployment,
				persistentVolume: null,
				skillDeliveryImage: `registry.example.test/worker@sha256:${"f".repeat(64)}`,
			},
			policy: {
				...f.claim.policy,
				frozenSkillSource: {
					agentId,
					configRevision,
					persistentVolume,
					skills,
					skillGenerationId,
					skillAppliedBindings,
				},
			},
		};
		const observed = await f.receive(claim, new AbortController().signal);
		expect(observed.status).toBe("observed");
		const pod = await f.client.read<V1Pod>("Pod", claim.sandbox.resourceName);
		expect(pod?.spec?.volumes).toContainEqual({
			name: "skill-hub",
			persistentVolumeClaim: { claimName: f.sourceName, readOnly: true },
		});
		expect(pod?.spec?.containers[0]?.volumeMounts).toContainEqual({
			name: "skill-hub",
			mountPath: "/opt/agent-infra-skill-hub/.agents",
			subPath: `generations/${f.binding.generationId}/.agents`,
			readOnly: true,
		});
		expect(
			pod?.spec?.initContainers?.some(
				({ name }) => name === "skill-materializer",
			),
		).toBeFalsy();
	});

	it("keeps the approved Skill projection read-only in the executor without Connection mounts", async () => {
		const f = await skillFixture();
		const policy = {
			...f.options.policy,
			codexSessionExecutor: {
				resources: {
					requests: { cpu: "100m", memory: "64Mi" },
					limits: { cpu: "500m", memory: "256Mi" },
				},
			},
		};
		const receive = createProductionSessionSandboxReceiverV1(
			{ ...f.options, policy },
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		await receive(
			{
				...f.claim,
				policy: {
					...f.claim.policy,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(policy),
				},
			},
			new AbortController().signal,
		);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		const executor = pod.spec?.containers[1];
		expect(executor?.volumeMounts).toContainEqual({
			name: "skill-hub",
			mountPath: "/opt/agent-infra-skill-hub/.agents",
			subPath: `generations/${f.binding.generationId}/.agents`,
			readOnly: true,
		});
		expect(executor?.volumeMounts?.map((mount) => mount.name)).toEqual([
			"workspace",
			"executor-tmp",
			"skill-hub",
		]);
		expect(executor?.env?.map((entry) => entry.name)).toEqual([
			"AGENT_INFRA_CODEX_SESSION_EXECUTOR_BINDING",
			"AGENT_INFRA_RUNTIME_POD_UID",
		]);
	});

	it("mount layout is discoverable by the real Runtime Skill directory", async () => {
		const f = await skillFixture();
		await f.receive(f.claim, new AbortController().signal);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		const mount = pod.spec?.containers[0]?.volumeMounts?.find(
			(m) => m.name === "skill-hub",
		);
		if (!mount) throw new Error("missing Skill mount");
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "session-skill-layout-")),
		);
		try {
			expect(mount.mountPath).toBe("/opt/agent-infra-skill-hub/.agents");
			const mounted = join(root, ".agents");
			await mkdir(join(mounted, "skills/session-notes"), { recursive: true });
			const skillFile = join(mounted, "skills/session-notes/SKILL.md");
			await writeFile(skillFile, "x", { mode: 0o444 });
			for (const path of [
				root,
				mounted,
				join(mounted, "skills"),
				join(mounted, "skills/session-notes"),
			])
				await chmod(path, 0o555);
			const directory = createAppliedRuntimeSkillDirectoryV1({
				...f.binding,
				root,
			});
			expect(directory.nativeSkillPaths?.()).toEqual([
				join(await realpath(root), ".agents/skills/session-notes/SKILL.md"),
			]);
		} finally {
			for (const path of [
				root,
				join(root, ".agents"),
				join(root, ".agents/skills"),
				join(root, ".agents/skills/session-notes"),
			])
				await chmod(path, 0o755).catch(() => {});
			await rm(root, { recursive: true, force: true });
		}
	});

	it("shares only immutable packages between independent Session workspaces", async () => {
		const f = await skillFixture();
		const signal = new AbortController().signal;
		await f.receive(f.claim, signal);
		const otherClaim = {
			...f.claim,
			sandbox: {
				...f.claim.sandbox,
				sessionId: "conversation-b",
				sandboxId: "allocation-b",
				resourceName: "sandbox-allocation-b",
				workspaceScope: "allocation-b",
			},
		};
		await f.receive(otherClaim, signal);
		const podA = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		const podB = f.resources.get("Pod/sandbox-allocation-b") as V1Pod;
		expect(podA.spec?.volumes?.find((v) => v.name === "skill-hub")).toEqual(
			podB.spec?.volumes?.find((v) => v.name === "skill-hub"),
		);
		expect(podB.spec?.volumes?.find((v) => v.name === "workspace")).toEqual({
			name: "workspace",
			persistentVolumeClaim: { claimName: "sandbox-allocation-b" },
		});
		expect(podA.spec?.volumes?.find((v) => v.name === "workspace")).not.toEqual(
			podB.spec?.volumes?.find((v) => v.name === "workspace"),
		);
	});

	it("drains its recorded Session resources even after the Skill source volume disappears", async () => {
		const f = await skillFixture();
		const signal = new AbortController().signal;
		const observed = await f.receive(f.claim, signal);
		f.resources.delete(`PersistentVolumeClaim/${f.sourceName}`);
		const result = await f.receive(
			drainClaim(f, observed),
			signal,
			async () => "committed",
		);
		expect(result.status).toBe("stopped");
		expect(f.resources.get("Pod/sandbox-allocation-a")).toBeUndefined();
		expect(
			f.resources.get("PersistentVolumeClaim/sandbox-allocation-a"),
		).toBeDefined();
	});

	it("refreshes source identities after a same-name Pod replacement before draining", async () => {
		const f = fixture();
		const signal = new AbortController().signal;
		await f.receive(f.claim, signal);
		const pod = await f.client.read<V1Pod>("Pod", f.claim.sandbox.resourceName);
		if (!pod?.metadata) throw new Error("Expected prepared Pod");
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		await f.client.replace(pod);
		const ready = await f.receive(f.claim, signal);
		const drain = drainClaim(f, ready);
		const currentPod = await f.client.read<V1Pod>(
			"Pod",
			f.claim.sandbox.resourceName,
		);
		if (!currentPod) throw new Error("Expected current Pod");
		const oldPodUid = currentPod.metadata?.uid;
		await f.client.delete(currentPod);
		await f.client.create({
			...structuredClone(pod),
			metadata: {
				...pod.metadata,
				uid: "replacement-pod",
				resourceVersion: "99",
			},
		});

		const observed = await f.receive(drain, signal, async () => "committed");
		expect(observed.status).toBe("observed");
		const refreshedPod = observed.resources.find(
			(resource) => resource.kind === "Pod",
		);
		expect(refreshedPod?.uid).toBeDefined();
		expect(refreshedPod?.uid).not.toBe(oldPodUid);
	});

	it.each(["missing", "other-agent", "terminating"])(
		"rejects a %s source PVC before creating Session resources",
		async (mutation) => {
			const f = await skillFixture();
			const key = `PersistentVolumeClaim/${f.sourceName}`;
			const source = f.resources.get(key);
			if (!source?.metadata) throw new Error("missing fixture PVC");
			if (mutation === "missing") f.resources.delete(key);
			if (mutation === "other-agent")
				source.metadata.annotations = {
					"agent-infra.agora.io/agent-id": "agent-b",
				};
			if (mutation === "terminating")
				source.metadata.deletionTimestamp = new Date();
			await expect(
				f.receive(f.claim, new AbortController().signal),
			).rejects.toThrow();
			expect(
				[...f.resources.keys()].filter((key) => key.includes("sandbox-")),
			).toEqual([]);
		},
	);

	it.each([
		"missing-applied",
		"stale-applied",
		"other-agent",
		"missing-generation",
	])("rejects %s Skill input before resource writes", async (mutation) => {
		const f = await skillFixture();
		const deployment = structuredClone(f.claim.deployment);
		if (mutation === "missing-applied") deployment.skillAppliedBindings = "[]";
		if (mutation === "stale-applied") {
			const bindings = JSON.parse(deployment.skillAppliedBindings);
			bindings[0].configurationRevision = 2;
			deployment.skillAppliedBindings = JSON.stringify(bindings);
		}
		if (mutation === "other-agent" && deployment.skills[0])
			deployment.skills[0].agentId = "agent-b";
		if (mutation === "missing-generation")
			Object.assign(deployment, { skillGenerationId: undefined });
		await expect(
			f.receive({ ...f.claim, deployment }, new AbortController().signal),
		).rejects.toThrow();
		expect(
			[...f.resources.keys()].filter((key) => key.includes("sandbox-")),
		).toEqual([]);
	});

	it.each([
		"writable-mount",
		"other-generation",
		"writable-volume",
		"missing-binding",
	])("rejects %s drift without replacing the Session Pod", async (mutation) => {
		const f = await skillFixture();
		const signal = new AbortController().signal;
		const observation = await f.receive(f.claim, signal);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		const container = pod.spec?.containers[0];
		const mount = container?.volumeMounts?.find((m) => m.name === "skill-hub");
		if (!mount) throw new Error("missing Skill mount");
		if (mutation === "writable-mount") mount.readOnly = false;
		if (mutation === "other-generation")
			mount.subPath = `generations/${"f".repeat(64)}/.agents`;
		if (mutation === "writable-volume") {
			const volume = pod.spec?.volumes?.find((v) => v.name === "skill-hub");
			if (volume?.persistentVolumeClaim)
				volume.persistentVolumeClaim.readOnly = false;
		}
		if (mutation === "missing-binding" && container)
			container.env = container.env?.filter(
				(e) => e.name !== "AGENT_INFRA_RUNTIME_SKILL_HUB_BINDING",
			);
		const uid = pod.metadata?.uid;
		await expect(
			f.receive({ ...f.claim, previousObservation: observation }, signal),
		).rejects.toThrow();
		expect(f.resources.get("Pod/sandbox-allocation-a")?.metadata?.uid).toBe(
			uid,
		);
	});

	describe("custom Owner Secret materialization (#3938)", () => {
		const sessionSecret = "Secret/sandbox-allocation-a";
		const decoded = (secret: V1Secret | undefined, name: string) =>
			Buffer.from(secret?.data?.[name] ?? "", "base64").toString();

		it("decrypts Platform DB ciphertext into the Session Secret without reading the Agent Secret", async () => {
			const f = fixture();
			const o = customOwnerSecretFixture(f);
			await o.receive(o.claim, new AbortController().signal);
			const secret = f.resources.get(sessionSecret) as V1Secret;
			const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
			expect(decoded(secret, "MODEL_API_KEY")).toBe("owner-value");
			expect(
				JSON.stringify(
					(
						f.resources.get(
							"NetworkPolicy/sandbox-allocation-a",
						) as V1NetworkPolicy
					).spec?.egress,
				),
			).not.toContain("8.8.8.8");
			expect(
				pod.spec?.containers[0]?.env?.find(
					(entry) => entry.name === "MODEL_API_KEY",
				)?.valueFrom?.secretKeyRef,
			).toEqual({
				name: "sandbox-allocation-a",
				key: "MODEL_API_KEY",
				optional: false,
			});
			expect(o.reads).not.toContain(`Secret/${o.secret.reference.name}`);
			expect(o.resolved).toEqual([[o.secret.reference]]);
			expect(o.audits).toEqual([
				{
					agentId: "agent-a",
					secretId: "owner-secret",
					wrappingKeyVersion: "key-a",
					outcome: "succeeded",
					traceId: o.claim.deployment.traceId,
					requestId: o.claim.deployment.requestId,
					workerId: "worker-a",
				},
			]);
			expect(o.decryptions).toHaveLength(1);
			expect(o.decryptions[0]?.every((byte) => byte === 0)).toBe(true);
			for (const value of [o.claim, pod, o.audits])
				expect(JSON.stringify(value)).not.toContain("owner-value");
		});

		it("re-checks a recorded Session Secret by identity without decrypting again", async () => {
			const f = fixture();
			const o = customOwnerSecretFixture(f);
			const signal = new AbortController().signal;
			const first = await o.receive(o.claim, signal);
			const uid = (f.resources.get(sessionSecret) as V1Secret).metadata?.uid;
			const second = await o.receive(
				{ ...o.claim, previousObservation: first },
				signal,
			);
			expect(o.resolved).toHaveLength(2);
			expect(o.decryptions).toHaveLength(1);
			expect(o.audits).toHaveLength(1);
			expect(
				second.resources.find((resource) => resource.kind === "Secret")?.uid,
			).toBe(uid);
			expect(
				decoded(f.resources.get(sessionSecret) as V1Secret, "MODEL_API_KEY"),
			).toBe("owner-value");
		});

		it("decrypts again instead of trusting a replaced Session Secret", async () => {
			const f = fixture();
			const o = customOwnerSecretFixture(f);
			const signal = new AbortController().signal;
			const first = await o.receive(o.claim, signal);
			const original = f.resources.get(sessionSecret) as V1Secret;
			await f.client.delete(original);
			await f.client.create({
				...original,
				metadata: {
					name: original.metadata?.name,
					namespace: original.metadata?.namespace,
					labels: original.metadata?.labels,
					annotations: original.metadata?.annotations,
				},
				data: {
					...original.data,
					MODEL_API_KEY: Buffer.from("forged-value").toString("base64"),
				},
			});
			await expect(
				o.receive({ ...o.claim, previousObservation: first }, signal),
			).rejects.toThrow();
			expect(o.decryptions).toHaveLength(2);
			expect(
				decoded(f.resources.get(sessionSecret) as V1Secret, "MODEL_API_KEY"),
			).toBe("forged-value");
		});

		it.each([
			[
				"the Store cannot resolve the verified references",
				(o: ReturnType<typeof customOwnerSecretFixture>) => {
					o.behavior.resolve = async () => {
						throw new Error("unavailable");
					};
				},
			],
			[
				"the Store returns a record for another Owner",
				(o: ReturnType<typeof customOwnerSecretFixture>) => {
					const foreign = encryptedOwnerSecret({ ownerId: "actor-b" }).record;
					o.behavior.resolve = async () => [foreign];
				},
			],
			[
				"an Owner Secret name is reserved for the platform",
				(o: ReturnType<typeof customOwnerSecretFixture>) => {
					const reserved = encryptedOwnerSecret({
						name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
					}).record;
					o.behavior.resolve = async () => [reserved];
				},
			],
		])(
			"rejects before decryption when %s and audits the rejection",
			async (_name, arrange) => {
				const f = fixture();
				const o = customOwnerSecretFixture(f);
				arrange(o);
				await expect(
					o.receive(o.claim, new AbortController().signal),
				).rejects.toThrow();
				expect(o.decryptions).toEqual([]);
				expect(
					o.audits.map(({ secretId, outcome }) => ({ secretId, outcome })),
				).toEqual([{ secretId: "owner-secret", outcome: "rejected" }]);
				expect(f.resources.has(sessionSecret)).toBe(false);
				expect(f.resources.has("Pod/sandbox-allocation-a")).toBe(false);
			},
		);

		it("rejects ciphertext authenticated for another Owner and audits the failed decryption", async () => {
			const f = fixture();
			const sealed = encryptedOwnerSecret();
			// The reference and record both claim actor-b; the AEAD tag was sealed for actor-a.
			const relabeled = {
				...sealed.record,
				ownerId: "actor-b",
				kubernetesSecretRef: { ...sealed.reference, ownerId: "actor-b" },
				crypto: {
					...sealed.record.crypto,
					aadBinding: {
						...sealed.record.crypto.aadBinding,
						ownerId: "actor-b",
					},
				},
			};
			const o = customOwnerSecretFixture(
				f,
				{ reference: relabeled.kubernetesSecretRef, record: relabeled },
				relabeled.kubernetesSecretRef,
			);
			await expect(
				o.receive(o.claim, new AbortController().signal),
			).rejects.toThrow();
			expect(o.decryptions).toEqual([]);
			expect(o.audits.map(({ outcome }) => outcome)).toEqual(["rejected"]);
			expect(f.resources.has(sessionSecret)).toBe(false);
		});

		it("records unusable plaintext as a rejected decryption and zeroes it", async () => {
			const f = fixture();
			const o = customOwnerSecretFixture(f);
			o.behavior.plaintext = Uint8Array.from([0xff, 0xfe, 0xfd]);
			await expect(
				o.receive(o.claim, new AbortController().signal),
			).rejects.toThrow();
			expect(o.audits.map(({ outcome }) => outcome)).toEqual(["rejected"]);
			expect(o.decryptions[0]?.every((byte) => byte === 0)).toBe(true);
			expect(f.resources.has(sessionSecret)).toBe(false);
		});

		it("fails closed and zeroes the plaintext when the success audit cannot be written", async () => {
			const f = fixture();
			const o = customOwnerSecretFixture(f);
			o.behavior.audit = async (outcome) => {
				if (outcome === "succeeded") throw new Error("audit unavailable");
			};
			await expect(
				o.receive(o.claim, new AbortController().signal),
			).rejects.toThrow();
			expect(o.decryptions).toHaveLength(1);
			expect(o.decryptions[0]?.every((byte) => byte === 0)).toBe(true);
			expect(f.resources.has(sessionSecret)).toBe(false);
		});

		it("rejects a custom Session when the Owner Secret Store is not configured", async () => {
			const f = fixture();
			const o = customOwnerSecretFixture(f);
			const { sessionOwnerSecrets: _absent, ...options } = o.options;
			const receive = createProductionSessionSandboxReceiverV1(options, {
				serviceToken: sessionSandboxDeploymentTokenFixture,
			});
			await expect(
				receive(o.claim, new AbortController().signal),
			).rejects.toThrow();
			expect(o.decryptions).toEqual([]);
			expect(f.resources.has(sessionSecret)).toBe(false);
		});

		it("keeps custom volume self-reports out of trusted metrics and continues cleanup", async () => {
			const f = fixture();
			const o = customOwnerSecretFixture(f);
			const signal = new AbortController().signal;
			const first = await o.receive(o.claim, signal);
			const pod = await f.client.read<V1Pod>("Pod", "sandbox-allocation-a");
			if (!pod) throw new Error("Expected prepared Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			await f.client.replace(pod);
			const ready = await o.receive(
				{ ...o.claim, previousObservation: first },
				signal,
			);
			expect(ready.status).toBe("ready");
			const reads = o.reads.length;
			const fetch = vi.fn<typeof globalThis.fetch>(async () =>
				Response.json({ schemaVersion: 1, usedBytes: 4096, usedInodes: 3 }),
			);
			const observe = vi.fn();
			const receive = createProductionSessionSandboxReceiverV1(
				{ ...o.options, fetch },
				{
					serviceToken: sessionSandboxDeploymentTokenFixture,
				},
			);
			const stopped = await receive(
				drainClaim({ ...f, claim: o.claim }, ready),
				signal,
				async () => "committed",
				undefined,
				undefined,
				undefined,
				undefined,
				observe,
			);
			expect(stopped.status).toBe("stopped");
			expect(fetch).not.toHaveBeenCalled();
			expect(observe).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					outcome: "failed",
					failureStep: "workspace.volume.source_unapproved",
				}),
			);
			expect(o.decryptions).toHaveLength(1);
			expect(o.resolved).toHaveLength(2);
			expect(o.reads.slice(reads)).not.toContain(
				`Secret/${o.secret.reference.name}`,
			);
			expect(f.resources.has(sessionSecret)).toBe(false);
		});
	});
	it("materializes snapshots through the production custom Session receiver with isolated Secrets", async () => {
		const f = fixture();
		const { createWorkspaceSnapshotResolverV1 } = await import(
			"./workspace-snapshot-resolver.js"
		);
		const snapshot = {
			snapshotId: "snapshot-a",
			name: "repo",
			digest: `sha256:${"b".repeat(64)}`,
			sizeBytes: 128,
			objectRef: "object-a",
			objectVersion: "version-a",
		};
		const resolver = createWorkspaceSnapshotResolverV1({
			read: async () => [snapshot],
			createReadUrl: async () => ({
				signedUrl:
					"https://objects.example.test/archive?signature=synthetic-only",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			}),
			allowedOrigins: ["https://objects.example.test"],
			policy: {
				imageDigest: `registry.example.test/worker@sha256:${"c".repeat(64)}`,
				allowedOrigins: ["https://objects.example.test"],
				cacheSizeLimit: "2Gi",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
				credentialSecretName: "snapshot-credentials",
			},
		});
		const o = customOwnerSecretFixture(f);
		const customDeployment = o.claim.deployment;
		Object.assign(customDeployment, {
			workspaceSnapshots: [
				{
					snapshotId: snapshot.snapshotId,
					name: snapshot.name,
					digest: snapshot.digest,
					sizeBytes: snapshot.sizeBytes,
					objectRef: snapshot.objectRef,
					mountPath: "/opt/agent/workspaces/repo",
				},
			],
		});
		let customClaim = o.claim;
		const snapshotEgress = [
			{
				destination: {
					namespace: "agent-infra-d-ac-1107",
					podLabels: { app: "d-snapshot-storage" },
				},
				port: 9000,
			},
		] as const;
		customClaim = {
			...o.claim,
			policy: {
				...o.claim.policy,
				resourceConfigurationHash: workloadResourceConfigurationHashV1({
					...o.options.policy,
					workspaceSnapshotEgress: snapshotEgress,
				}),
			},
		};
		const receive = createProductionSessionSandboxReceiverV1(
			{
				...o.options,
				policy: {
					...o.options.policy,
					workspaceSnapshotEgress: snapshotEgress,
				},
				workspaceSnapshotResolver: resolver,
			},
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		await receive(customClaim, new AbortController().signal);
		const first = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		expect(first.spec?.initContainers?.[0]?.name).toBe(
			"workspace-snapshot-materializer",
		);
		expect(
			first.spec?.containers[0]?.volumeMounts?.find(
				(m) => m.mountPath === "/opt/agent/workspaces/repo",
			)?.readOnly,
		).toBe(true);
		const firstName = first.spec?.volumes?.find(
			(v) => v.name === "workspace-snapshot-credentials",
		)?.secret?.secretName;
		expect(firstName).toBeDefined();
		expect(f.resources.has(`Secret/${firstName}`)).toBe(true);
		await receive(
			{
				...customClaim,
				sandbox: {
					...customClaim.sandbox,
					sandboxId: "allocation-b",
					sessionId: "conversation-b",
					resourceName: "sandbox-allocation-b",
					workspaceScope: "allocation-b",
				},
			},
			new AbortController().signal,
		);
		const second = f.resources.get("Pod/sandbox-allocation-b") as V1Pod;
		expect(
			second.spec?.volumes?.find(
				(v) => v.name === "workspace-snapshot-credentials",
			)?.secret?.secretName,
		).not.toBe(firstName);
		expect(JSON.stringify(customClaim)).not.toContain("synthetic-only");

		const customNetwork = f.resources.get(
			"NetworkPolicy/sandbox-allocation-a",
		) as V1NetworkPolicy;
		expect(JSON.stringify(customNetwork.spec?.egress)).not.toContain("8.8.8.8");
		const sandboxSecret = f.resources.get(
			"Secret/sandbox-allocation-a",
		) as V1Secret;
		const sandboxPod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		expect(
			Buffer.from(sandboxSecret.data?.MODEL_API_KEY ?? "", "base64").toString(),
		).toBe("owner-value");
		expect(JSON.stringify(customClaim)).not.toContain("owner-value");
		expect(JSON.stringify(sandboxPod)).not.toContain("owner-value");
		expect(
			sandboxPod.spec?.containers[0]?.env?.some(
				(entry) => entry.name === "MODEL_API_KEY",
			),
		).toBe(true);
	});
	it("selects each Session's approved publication, snapshot and supply without shared fallback or later mutation", async () => {
		const f = fixture();
		const deployment = validateAgentWorkloadDesiredV1(f.claim.deployment);
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			consumerId: "consumer-a",
			audience: "mcp",
			egressProfile: { ref: "egress", revision: "r1" },
		};
		const snapshotA = createRuntimeConnectionConsumerSnapshotV1(profile, {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "approved", revision: "r1" },
		});
		const profileB = { ...profile, consumerId: "consumer-b" };
		const snapshotB = createRuntimeConnectionConsumerSnapshotV1(profileB, {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profileB),
			egressEnforced: true,
			source: { ref: "approved", revision: "r2" },
		});
		if (!snapshotA || !snapshotB) throw Error("Missing approved snapshot");
		const policy = {
			...f.options.policy,
			connectionConsumerSnapshot: snapshotA,
			connectionInstallationRevision: '["shared","r0"]',
			connectionInstallationOAuthPublication: true,
			connectionConsumerSnapshotsByAgent: {
				"agent-a": snapshotA,
				"agent-b": snapshotB,
			},
			connectionInstallationRevisionsByAgent: {
				"agent-a": '["supply-a","r1"]',
				"agent-b": '["supply-b","r2"]',
			},
			connectionInstallationOAuthPublicationsByAgent: {
				"agent-a": true,
				"agent-b": false,
			},
		};
		const resourceFor = createSessionSandboxResourceInputResolverV1(
			{ ...f.options, policy },
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		policy.connectionInstallationOAuthPublicationsByAgent["agent-a"] = false;
		policy.connectionInstallationRevisionsByAgent["agent-a"] =
			'["changed","r9"]';
		const a = resourceFor(
			f.claim.sandbox,
			f.claim.policy,
			deployment,
			f.claim.modelProjection,
			"running",
			f.claim.sandbox.generation,
			f.claim.resourceFence,
		);
		expect(a).toMatchObject({
			connectionConsumerSnapshot: snapshotA,
			connectionInstallationRevision: '["supply-a","r1"]',
			connectionInstallationOAuthPublication: true,
		});
		const b = resourceFor(
			{ ...f.claim.sandbox, agentId: "agent-b" },
			f.claim.policy,
			{ ...deployment, agentId: "agent-b" },
			sessionSandboxModelProjectionFixture({
				agentId: "agent-b",
				configurationRevision: deployment.configRevision,
				imageDigest: deployment.imageDigest,
			}),
			"running",
			f.claim.sandbox.generation,
			f.claim.resourceFence,
		);
		expect(b).toMatchObject({
			connectionConsumerSnapshot: snapshotB,
			connectionInstallationRevision: '["supply-b","r2"]',
			connectionInstallationOAuthPublication: false,
		});
		const missing = resourceFor(
			{ ...f.claim.sandbox, agentId: "agent-c" },
			f.claim.policy,
			{ ...deployment, agentId: "agent-c" },
			sessionSandboxModelProjectionFixture({
				agentId: "agent-c",
				configurationRevision: deployment.configRevision,
				imageDigest: deployment.imageDigest,
			}),
			"running",
			f.claim.sandbox.generation,
			f.claim.resourceFence,
		);
		expect(missing).toMatchObject({
			connectionConsumerSnapshot: null,
			connectionInstallationRevision: null,
		});
		expect(missing.connectionInstallationOAuthPublication).toBeUndefined();
	});

	it.each([false, true])(
		"prepares and routes a turn to the original Codex container-boundary Session without Connection (bootstrap %s)",
		async (bootstrap) => {
			const f = fixture();
			const installConfiguration = {
				schemaVersion: 1 as const,
				publicOrigin: "https://connection.example.test",
				mcpPath: "/mcp",
				audience: "connection-api",
				egressProfile: { ref: "approved-egress", revision: "r1" },
				issuer: "https://connection.example.test/",
				oauthCallbackUrl: "https://platform.example.test/connection/callback",
			};
			const connectionInstallBootstrap = bootstrap
				? {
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
					}
				: undefined;
			const keys = generateKeyPairSync("ed25519");
			const signing = {
				workerId: sessionSandboxRuntimeAuthFixture.workerId,
				issuer: sessionSandboxRuntimeAuthFixture.grantIssuer,
				keyId: sessionSandboxRuntimeAuthFixture.grantKeyId,
				privateKey: keys.privateKey,
			};
			const policy = {
				...f.options.policy,
				runtimeAuth: {
					...sessionSandboxRuntimeAuthFixture,
					grantPublicKey: keys.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
				},
				codexContainerBoundaryEnabled: true,
				connectionConsumerSnapshotsByAgent: {},
				connectionInstallationRevisionsByAgent: {},
			};
			const deployment = validateAgentWorkloadDesiredV1(f.claim.deployment);
			const projection = sessionSandboxModelProjectionFixture({
				agentId: deployment.agentId,
				configurationRevision: deployment.configRevision,
				imageDigest: deployment.imageDigest,
			});
			const resourceConfigurationHash =
				workloadResourceConfigurationHashV1(policy);
			const capacity = {
				schemaVersion: 1 as const,
				imageDigest: deployment.imageDigest,
				resourceProfileRef: policy.resourceProfileRef,
				resourceConfigurationHash,
				conformanceEvidenceHash: "c".repeat(64),
				maximumConcurrentExecutions: 1,
			};
			let connectionState: "unconfigured" | "associated" | "unavailable" =
				"unconfigured";
			const connectionUnconfiguredCurrent = async (agentId: string) => {
				if (connectionState === "unavailable")
					throw new Error("association read failed");
				return (
					agentId === deployment.agentId && connectionState === "unconfigured"
				);
			};
			const workload = {
				...f.options,
				policy,
				connectionUnconfiguredCurrent,
				connectionManualCurrent: async () => false,
				containerBoundaryServiceToken: sessionSandboxDeploymentTokenFixture,
				executionCapacityProfiles: [capacity],
				modelCatalog: createFakeModelCatalogAdapterV1({
					schemaVersion: 1,
					revision: projection.catalogRevision,
					validUntil: Date.now() + 60_000,
					endpoints: projection.options.map((option) => option.endpoint),
				}),
				fetch: async () => new Response("ok"),
			};
			const resolverOptions = {
				workload,
				signing,
				connectionConsumerProfilesByAgent: {},
				serviceToken: sessionSandboxDeploymentTokenFixture,
				connectionInstallBootstrap,
			};
			const receive = createProductionSessionSandboxReceiverV1(
				workload,
				resolverOptions,
			);
			const signal = new AbortController().signal;
			const claim = {
				...f.claim,
				policy: { ...f.claim.policy, resourceConfigurationHash },
			};
			const initial = await receive(claim, signal);
			const pod = f.resources.get(`Pod/${claim.sandbox.resourceName}`) as
				| V1Pod
				| undefined;
			if (!pod) throw new Error("Session Pod was not prepared");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			const ready = await receive(
				{ ...claim, previousObservation: initial },
				signal,
			);
			expect(ready.status).toBe("ready");
			const service = f.resources.get(
				`Service/${claim.sandbox.resourceName}`,
			) as V1Service;
			expect(service.spec?.ports?.map(({ name }) => name)).toEqual(["runtime"]);
			expect(
				pod?.metadata?.annotations?.[runtimeConnectionConsumerAnnotation],
			).toBeUndefined();
			expect(pod?.spec?.volumes?.map((volume) => volume.name)).not.toContain(
				"connection-consumer",
			);
			const env = pod?.spec?.containers[0]?.env;
			expect(env).toContainEqual({
				name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE",
				value: "agent-a:conversation-a",
			});
			expect(
				env?.filter(({ name }) => isRuntimeConnectionEnvironmentV1(name)),
			).toEqual([]);

			const agentAdapter = createKubernetesRuntimeAdapterV1({
				client: f.client,
				policy,
				connectionUnconfiguredCurrent,
				containerBoundaryServiceToken: sessionSandboxDeploymentTokenFixture,
				modelProjection: projection,
				standardTemplateBinding: projection.standardTemplateBinding,
				probe: async () => true,
			});
			const identity = await agentAdapter.apply(deployment);
			if (!identity || identity === "pending")
				throw new Error("Agent was not prepared");
			await agentAdapter.promote(deployment, identity);
			const version = {
				configuration: {
					schemaVersion: 3 as const,
					agentId: deployment.agentId,
					revision: deployment.configRevision,
					source: {
						kind: "standard" as const,
						templateId: projection.standardTemplateBinding.templateId,
						imageDigest: deployment.imageDigest,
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
					channelRevision: "channels-1",
				},
				deployment,
				modelProjection: projection,
				executionCapacity: capacity,
			};
			const resolve =
				createProductionConversationRuntimeResolverV2(resolverOptions);
			const turn: Parameters<typeof resolve>[0] = {
				agentId: claim.sandbox.agentId,
				conversationId: claim.sandbox.sessionId,
				sessionGeneration: claim.sandbox.generation,
				purpose: "business",
				command: "turn.submit",
				principal: claim.sandbox.principal,
				signal,
				workload: {
					schemaVersion: 1,
					agentId: deployment.agentId,
					sourceConfigurationRevision: deployment.configRevision,
					sourceLifecycleRevision: 1,
					revision: 1,
					fence: 1,
					phase: "ready",
					candidate: version,
					verified: version,
					verifiedRevision: 1,
					identity,
					rollback: false,
					failureCode: null,
					attempts: 0,
				},
				sandboxResource: {
					sandbox: claim.sandbox,
					resourceFence: claim.resourceFence,
					desiredState: "running",
					status: "ready",
					policy: claim.policy,
					observation: ready,
				},
			};
			await expect(resolve(turn)).resolves.toMatchObject({
				baseUrl: `http://${claim.sandbox.resourceName}.${policy.namespace}.svc:${deployment.service.port}`,
				connectionConsumer: undefined,
			});
			await expect(
				resolve({ ...turn, conversationId: undefined }),
			).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
			const requireProfile = createProductionConversationRuntimeResolverV2({
				...resolverOptions,
				requireConnectionConsumerProfile: true,
			});
			await expect(requireProfile(turn)).rejects.toMatchObject({
				code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			});
			for (const state of ["associated", "unavailable"] as const) {
				connectionState = state;
				await expect(resolve(turn)).rejects.toMatchObject({
					code: "RUNTIME_WORKLOAD_UNAVAILABLE",
				});
			}
			const stopped = await receive(
				drainClaim({ ...f, claim }, ready),
				signal,
				async () => "committed",
			);
			expect(stopped.status).toBe("stopped");
			expect(await f.client.read("Pod", claim.sandbox.resourceName)).toBeNull();
		},
	);

	it.each<{
		reason: string;
		policy?: Partial<WorkloadRuntimeOptionsV1["policy"]>;
		current?: WorkloadRuntimeOptionsV1["connectionUnconfiguredCurrent"];
		code?: "unavailable";
	}>([
		{ reason: "no live association check is configured" },
		{
			reason: "the live check finds existing or historical association state",
			current: async () => false,
		},
		{
			reason: "the live check only proves absence for another Agent",
			current: async (agentId) => agentId === "agent-other",
		},
		{
			reason: "the live association read fails",
			current: async () => {
				throw new Error("association read failed");
			},
			code: "unavailable",
		},
		{
			reason: "the Agent snapshot is explicitly invalid",
			policy: { connectionConsumerSnapshotsByAgent: { "agent-a": null } },
			current: async () => true,
		},
		{
			reason: "the Agent installation revision is explicitly invalid",
			policy: { connectionInstallationRevisionsByAgent: { "agent-a": null } },
			current: async () => true,
		},
		{
			reason: "the shared snapshot is explicitly invalid",
			policy: { connectionConsumerSnapshot: null },
			current: async () => true,
		},
		{
			reason: "the shared installation revision is explicitly invalid",
			policy: { connectionInstallationRevision: null },
			current: async () => true,
		},
		{
			reason: "the authoritative snapshot map is missing",
			policy: { connectionConsumerSnapshotsByAgent: undefined },
			current: async () => true,
		},
		{
			reason: "the authoritative installation map is missing",
			policy: { connectionInstallationRevisionsByAgent: undefined },
			current: async () => true,
		},
		{
			reason: "OAuth publication is requested for the Agent",
			policy: {
				connectionInstallationOAuthPublicationsByAgent: { "agent-a": true },
			},
			current: async () => true,
		},
	])(
		"rejects the ordinary Session before writes when $reason",
		async ({ policy: overrides, current, code = "policy" }) => {
			const f = fixture();
			const policy = {
				...f.options.policy,
				codexContainerBoundaryEnabled: true,
				connectionConsumerSnapshotsByAgent: {},
				connectionInstallationRevisionsByAgent: {},
				...overrides,
			};
			const receive = createProductionSessionSandboxReceiverV1(
				{ ...f.options, policy, connectionUnconfiguredCurrent: current },
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
			await expect(
				receive(
					{
						...f.claim,
						policy: {
							...f.claim.policy,
							resourceConfigurationHash:
								workloadResourceConfigurationHashV1(policy),
						},
					},
					new AbortController().signal,
				),
			).rejects.toMatchObject({ code });
			expect(f.resources.size).toBe(0);
		},
	);

	it("preserves the approved Connection snapshot through the production control resolver", async () => {
		const f = fixture();
		const signal = new AbortController().signal;
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "worker-a",
			issuer: "platform",
			keyId: "connection-profile-test",
			privateKey: keys.privateKey,
		};
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp/v1",
			consumerId: "platform-worker",
			audience: "connection-api",
			egressProfile: { ref: "egress-platform", revision: "r1" },
		};
		const approval = {
			schemaVersion: 1 as const,
			configFingerprint:
				"26062a8f8e5a003ff8047fead83d76c254d9b54834ca5348fb7e4ceee67d205b",
			egressEnforced: true as const,
			source: { ref: "platform-deployment", revision: "r1" },
		};
		const snapshot = createRuntimeConnectionConsumerSnapshotV1(
			profile,
			approval,
		);
		const selectedWorkload = {
			...f.options,
			policy: {
				...f.options.policy,
				connectionConsumerSnapshot: snapshot,
				connectionInstallationRevision: JSON.stringify([
					"approved-session-export",
					"r7",
				]),
			},
		};
		const receive = createProductionSessionSandboxReceiverV1(selectedWorkload, {
			serviceToken: sessionSandboxDeploymentTokenFixture,
		});
		// Later dependency mutation and Store claims cannot replace the captured selector.
		selectedWorkload.policy.connectionInstallationRevision = '["mutated","r8"]';
		const observation = await receive(
			{ ...f.claim, ...{ connectionInstallationRevision: '["caller","r9"]' } },
			signal,
		);
		const pod = await f.client.read<V1Pod>("Pod", "sandbox-allocation-a");
		expect(
			pod?.metadata?.annotations?.[runtimeConnectionConsumerAnnotation],
		).toBe(snapshot);
		expect(pod?.spec?.containers[0]?.env).toContainEqual({
			name: runtimeConnectionInstallationRevisionEnvironment,
			value: '["approved-session-export","r7"]',
		});
		const resolver = createProductionConversationRuntimeResolverV2({
			workload: {
				...selectedWorkload,
				policy: {
					...selectedWorkload.policy,
					runtimeAuth: {
						workerId: signing.workerId,
						grantIssuer: signing.issuer,
						grantKeyId: signing.keyId,
						grantPublicKey: keys.publicKey
							.export({ type: "spki", format: "pem" })
							.toString(),
						serviceTokenSecret: { name: "transport", key: "token" },
						nativeMetadataWorkerOrigin:
							"http://platform-worker-native-metadata",
					},
				},
			},
			signing,
			serviceToken: "synthetic-transport-proof",
			connectionConsumerProfile: profile,
			connectionConsumerApproval: approval,
		});
		profile.audience = "changed-input";
		approval.source.revision = "changed-input";
		const target = await resolver({
			agentId: f.claim.sandbox.agentId,
			conversationId: f.claim.sandbox.sessionId,
			sessionGeneration: f.claim.sandbox.generation,
			purpose: "control",
			command: "turn.stop",
			workload: null,
			signal,
			sandboxResource: {
				sandbox: f.claim.sandbox,
				resourceFence: f.claim.resourceFence + 1,
				desiredState: "stopped",
				status: "observed",
				policy: f.claim.policy,
				observation,
				controlSource: {
					sandbox: f.claim.sandbox,
					resourceFence: f.claim.resourceFence,
					policy: f.claim.policy,
					observation,
					deployment: f.claim.deployment,
					modelProjection: f.claim.modelProjection,
				},
			},
			...{
				url: "https://caller.example.test/mcp",
				headers: { Authorization: "synthetic-caller-proof" },
				consumerId: "caller-consumer",
				audience: "caller-audience",
				connectionConsumerProfile: profile,
			},
		});
		expect(target.connectionConsumer).toBeUndefined();
		expect(target.baseUrl).toBe(
			"http://sandbox-allocation-a.workload-test.svc:8080",
		);
		// The control route uses the source Sandbox's own token (#1466).
		expect(target.serviceToken).toBe(
			sessionSandboxServiceTokenV1(
				"synthetic-transport-proof",
				"workload-test",
				f.claim.sandbox.sandboxId,
			),
		);
		expect(target.serviceToken).not.toBe("synthetic-transport-proof");
	});
	it("compiles Session egress only from the Worker deployment policy (#1445)", async () => {
		const f = fixture();
		const approved = {
			nativeEgress: nativeEgressFixture(),
			dnsEgress: [
				{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
			],
			modelEgress: [{ destination: { ip: "203.0.113.10" }, port: 443 }],
			nativeMetadataWorkerEgress: [
				{
					destination: {
						namespace: workloadTestPolicy.namespace,
						podLabels: { "app.kubernetes.io/component": "platform-worker" },
					},
					port: 3004,
				},
			],
		};
		const receive = createProductionSessionSandboxReceiverV1(
			{
				...f.options,
				policy: { ...f.options.policy, ...approved },
			},
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		await receive(
			{
				...f.claim,
				// A Store claim cannot widen the deployment-approved destinations.
				policy: {
					...f.claim.policy,
					modelEgress: [{ destination: { ip: "198.51.100.7" }, port: 443 }],
					nativeEgress: {
						...nativeEgressFixture(),
						destinations: [{ destination: { ip: "1.1.1.1" }, port: 443 }],
					},
				} as typeof f.claim.policy,
			},
			new AbortController().signal,
		);
		const policy = f.resources.get(
			"NetworkPolicy/sandbox-allocation-a",
		) as V1NetworkPolicy;
		expect(policy.spec?.egress).toEqual(workloadEgressRulesV1(approved));
	});
	it("rejects an arbitrary native metadata destination before writing a Sandbox", async () => {
		const f = fixture();
		const receive = createProductionSessionSandboxReceiverV1(
			{
				...f.options,
				policy: {
					...f.options.policy,
					nativeMetadataWorkerEgress: [
						{ destination: { ip: "203.0.113.10" }, port: 3004 },
					],
				},
			},
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		await expect(
			receive(f.claim, new AbortController().signal),
		).rejects.toThrow();
		expect(f.resources.size).toBe(0);
	});
	it("denies all Session egress when the deployment approves none", async () => {
		const f = fixture();
		await f.receive(f.claim, new AbortController().signal);
		const policy = f.resources.get(
			"NetworkPolicy/sandbox-allocation-a",
		) as V1NetworkPolicy;
		expect(policy.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(policy.spec?.egress).toEqual([]);
	});
	it("applies the Store allocation using Worker policy and records readiness with the resource fence", async () => {
		const f = fixture();
		const signal = new AbortController().signal;
		const observed = await f.receive(f.claim, signal);
		expect(observed.status).toBe("observed");
		expect(observed.resources).toHaveLength(6);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		expect(pod.metadata?.annotations?.["agent-infra.agora.io/fence"]).toBe("3");
		expect(pod.spec?.containers[0]?.resources).toEqual(
			workloadTestPolicy.resources,
		);
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const ready = await f.receive(
			{ ...f.claim, previousObservation: observed },
			signal,
		);
		expect(ready.status).toBe("ready");
		expect(ready.resources.map(({ uid }) => uid)).toEqual(
			observed.resources.map(({ uid }) => uid),
		);
	});
	it("returns one observed Pod check to durable pacing instead of a hot loop", async () => {
		const f = fixture();
		let podReads = 0;
		const originalRead = f.client.read.bind(f.client);
		f.client.read = (async (kind, name) => {
			const current = await originalRead(kind, name);
			if (kind === "Pod" && current) {
				podReads++;
			}
			return current;
		}) as typeof f.client.read;
		const observed = await f.receive(f.claim, new AbortController().signal);
		expect(observed.status).toBe("observed");
		expect(podReads).toBeLessThanOrEqual(2);
	});

	it.each([
		["claude", undefined],
		["acp", undefined],
		["pi", undefined],
		["pi", "paseo-sdk-pod"],
		["codex", "paseo-sdk-pod"],
	] as const)(
		"projects the deployment-trusted %s Driver (%s) into its own Session Pod",
		async (driver, selectedTransport) => {
			const f = fixture();
			const modelProjection = sessionSandboxModelProjectionFixture({
				agentId: f.claim.sandbox.agentId,
				configurationRevision: 1,
				imageDigest: f.claim.policy.imageDigest,
				driver,
				...(selectedTransport && { transport: selectedTransport }),
				...(driver === "pi" &&
					selectedTransport === "paseo-sdk-pod" && { templateId: "pi" }),
			});
			const receive = createProductionSessionSandboxReceiverV1(
				{
					...f.options,
					templateModelBindings: [
						modelProjection.standardTemplateBinding,
						// Retain the other Pi release while its existing Sessions drain.
						...(driver === "pi"
							? [
									{
										...sessionSandboxTemplateBindingFixture(
											`sha256:${"e".repeat(64)}`,
											"pi",
										),
										...(!selectedTransport && {
											transport: "paseo-sdk" as const,
										}),
									},
								]
							: []),
					],
					...(driver === "pi" &&
						selectedTransport === "paseo-sdk-pod" && {
							maintenanceViews: {
								consumerDigests: new Set([f.claim.policy.imageDigest]),
								reserve: async () => "claim-uid",
								isPublished: async () => true,
								bind: async () => true,
							},
							readMaintenanceBinding: async () => ({
								directoryId: "agent-directory",
								receipt: null,
							}),
						}),
				},
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
			await receive(
				{ ...f.claim, modelProjection },
				new AbortController().signal,
			);
			const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
			if (driver === "pi" && selectedTransport === "paseo-sdk-pod") {
				const mount = {
					name: "deployment-view",
					mountPath: "/opt/agent/deployment-view",
					subPath: f.claim.sandbox.sandboxId,
					readOnly: true,
				};
				expect(pod.spec?.containers.map((container) => container.name)).toEqual(
					["runtime", "pi-paseo"],
				);
				for (const container of pod.spec?.containers ?? [])
					expect(container.volumeMounts).toContainEqual(mount);
			}
			expect(pod.spec?.containers[0]?.env).toContainEqual({
				name: "AGENT_INFRA_RUNTIME_DRIVER",
				value: driver,
			});
			const transport = pod.spec?.containers[0]?.env?.find(
				(entry) => entry.name === "AGENT_INFRA_RUNTIME_TRANSPORT",
			);
			expect(transport?.value).toBe(selectedTransport);
			const secret = [...f.resources.values()].find(
				(resource) => resource.kind === "Secret",
			) as V1Secret;
			expect(
				Buffer.from(secret.data?.["model-config"] ?? "", "base64").toString(),
			).toBe(runtimeModelInjectionV4(modelProjection).configuration);
			// #4349: the Worker attests the Session scope `agentId:sessionId`.
			const scope = `${f.claim.sandbox.agentId}:${f.claim.sandbox.sessionId}`;
			const env = new Map(
				(pod.spec?.containers[0]?.env ?? []).map((entry) => [
					entry.name,
					entry,
				]),
			);
			expect(env.get("AGENT_INFRA_RUNTIME_SESSION_SCOPE")?.value).toBe(scope);
			expect(
				env.get("AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION")?.valueFrom,
			).toEqual({
				secretKeyRef: {
					name: f.claim.sandbox.resourceName,
					key: "session-scope-attestation",
					optional: false,
				},
			});
			expect(
				Buffer.from(
					secret.data?.["session-scope-attestation"] ?? "",
					"base64",
				).toString(),
			).toBe(
				sessionScopeAttestationV1(
					sessionSandboxServiceTokenV1(
						sessionSandboxDeploymentTokenFixture,
						f.claim.policy.namespace,
						f.claim.sandbox.sandboxId,
					),
					scope,
				),
			);
			// It is not a Codex isolation mode and is not valid as one.
			expect(env.has("AGENT_INFRA_RUNTIME_ISOLATION_MODE")).toBe(false);
			expect(env.has("AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE")).toBe(
				false,
			);
		},
	);

	it("does not issue the non-Codex Session scope attestation to a Codex Session Pod", async () => {
		const f = fixture();
		await f.receive(f.claim, new AbortController().signal);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		expect(
			pod.spec?.containers[0]?.env?.some((entry) =>
				entry.name.startsWith("AGENT_INFRA_RUNTIME_SESSION_SCOPE"),
			),
		).toBe(false);
		const secret = [...f.resources.values()].find(
			(resource) => resource.kind === "Secret",
		) as V1Secret;
		expect(secret.data?.["session-scope-attestation"]).toBeUndefined();
	});

	// #4349 / §13.5.6: the manual-installation receiver is rendered for every
	// standard template Session Pod, not only Codex.
	it.each(["claude", "acp", "pi"] as const)(
		"renders the Connection install receiver into the %s Session Pod",
		async (driver) => {
			const f = fixture();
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
			const modelProjection = sessionSandboxModelProjectionFixture({
				agentId: f.claim.sandbox.agentId,
				configurationRevision: 1,
				imageDigest: f.claim.policy.imageDigest,
				driver,
			});
			const receive = createProductionSessionSandboxReceiverV1(
				{
					...f.options,
					templateModelBindings: [modelProjection.standardTemplateBinding],
				},
				{
					serviceToken: sessionSandboxDeploymentTokenFixture,
					connectionInstallBootstrap: install,
				},
			);
			await receive(
				{ ...f.claim, modelProjection },
				new AbortController().signal,
			);
			const service = f.resources.get(
				"Service/sandbox-allocation-a",
			) as V1Service;
			expect(service.spec?.ports).toContainEqual({
				name: "oauth",
				port: 9443,
				targetPort: 9443,
			});
			const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
			expect(pod.spec?.containers[0]?.env).toContainEqual({
				name: "AGENT_INFRA_RUNTIME_DRIVER",
				value: driver,
			});
			expect(
				pod.spec?.containers[0]?.env?.some((entry) =>
					entry.name.startsWith("AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_"),
				),
			).toBe(true);
		},
	);

	it("rejects a mismatched persisted policy before any resource write", async () => {
		const f = fixture();
		await expect(
			f.receive(
				{
					...f.claim,
					policy: {
						...f.claim.policy,
						resourceConfigurationHash: "stale-policy",
					},
				},
				new AbortController().signal,
			),
		).rejects.toThrow("verified policy");
		expect(f.writes).toHaveLength(0);
	});

	it.each([
		["Native", "eci"],
		["SDK", "eci"],
		["SDK", "acs"],
	] as const)(
		"keeps an existing %s Session on %s after the default changes",
		async (runtime, original) => {
			const f = fixture();
			const projection = sessionSandboxModelProjectionFixture({
				agentId: "agent-a",
				configurationRevision: 1,
				imageDigest: f.claim.policy.imageDigest,
				...(runtime === "SDK" ? { transport: "paseo-sdk-pod" } : {}),
			});
			const originalPolicy = {
				...f.options.policy,
				...(original === "acs"
					? {
							sessionRuntimePlacement: {
								architecture: "amd64" as const,
								compute: "acs" as const,
							},
						}
					: {}),
			};
			const claim = {
				...f.claim,
				modelProjection: projection,
				policy: {
					...f.claim.policy,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(originalPolicy),
				},
			};
			const input = {
				...f.options,
				policy: originalPolicy,
				templateModelBindings: [projection.standardTemplateBinding],
			};
			const signal = new AbortController().signal;
			const first = await createProductionSessionSandboxReceiverV1(input, {
				serviceToken: sessionSandboxDeploymentTokenFixture,
			})(claim, signal);
			const next = {
				...input,
				policy: {
					...f.options.policy,
					...(original === "eci"
						? {
								sessionRuntimePlacement: {
									architecture: "amd64" as const,
									compute: "acs" as const,
								},
							}
						: {}),
				},
			};
			const receive = createProductionSessionSandboxReceiverV1(next, {
				serviceToken: sessionSandboxDeploymentTokenFixture,
			});
			const second = await receive(
				{ ...claim, previousObservation: first },
				signal,
			);
			expect(second.resources.map(({ uid }) => uid)).toEqual(
				first.resources.map(({ uid }) => uid),
			);
			const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
			expect(pod.metadata?.labels?.["alibabacloud.com/acs"]).toBe(
				original === "acs" ? "true" : undefined,
			);
			expect(pod.spec?.containers.map(({ name }) => name)).toEqual(
				runtime === "SDK" ? ["runtime", "pi-paseo"] : ["runtime"],
			);
			if (runtime === "Native") {
				await expect(
					receive(
						{
							...claim,
							policy: {
								...claim.policy,
								resourceConfigurationHash: workloadResourceConfigurationHashV1(
									next.policy,
								),
							},
						},
						signal,
					),
				).rejects.toThrow();
			}
			const changedResources = createProductionSessionSandboxReceiverV1(
				{
					...next,
					policy: {
						...next.policy,
						resources: {
							...next.policy.resources,
							limits: { cpu: "19", memory: "19Gi" },
						},
					},
				},
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
			await expect(changedResources(claim, signal)).rejects.toThrow(
				"verified policy",
			);
		},
	);

	it("prepares Session resources without any Session TLS input (ADR-0020)", async () => {
		const f = fixture();
		await f.receive(f.claim, new AbortController().signal);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		const container = pod.spec?.containers[0];
		expect(container?.readinessProbe?.httpGet?.scheme).toBe("HTTP");
		expect(
			container?.volumeMounts?.some((mount) =>
				mount.mountPath.startsWith("/var/run/agent-infra/runtime-tls"),
			),
		).toBe(false);
		expect(pod.spec?.volumes?.some((volume) => volume.secret)).toBe(false);
		// Only this Sandbox's own Runtime Secret (#1466); no TLS material.
		expect(
			[...f.resources.keys()].filter((key) => key.startsWith("Secret/")),
		).toEqual(["Secret/sandbox-allocation-a"]);
	});

	it("writes only the derived Sandbox token and verified V4 configuration (#1466)", async () => {
		const f = fixture();
		await f.receive(f.claim, new AbortController().signal);
		const secret = f.resources.get("Secret/sandbox-allocation-a") as V1Secret;
		const decoded = (key: string) =>
			Buffer.from(secret.data?.[key] ?? "", "base64").toString();
		expect(decoded("token")).toBe(
			sessionSandboxServiceTokenV1(
				sessionSandboxDeploymentTokenFixture,
				"workload-test",
				"allocation-a",
			),
		);
		expect(decoded("model-config")).toBe(
			runtimeModelInjectionV4(
				f.claim.modelProjection as Parameters<
					typeof runtimeModelInjectionV4
				>[0],
			).configuration,
		);
		const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
		const env = pod.spec?.containers[0]?.env ?? [];
		expect(env.find(({ name }) => name === "LOG_LEVEL")?.value).toBe("info");
		expect(
			env.find(({ name }) => name === "AGENT_INFRA_RUNTIME_WORKER_ID")?.value,
		).toBe(sessionSandboxRuntimeAuthFixture.workerId);
		expect(JSON.stringify(pod)).not.toContain(
			sessionSandboxDeploymentTokenFixture,
		);
		expect(JSON.stringify(pod)).not.toContain(
			sessionSandboxRuntimeAuthFixture.serviceTokenSecret.name,
		);
	});

	describe("Runtime file exchange injection (#3276)", () => {
		const withOrigin = (
			f: ReturnType<typeof fixture>,
			fileExchangeOrigin: string,
		): WorkloadRuntimeOptionsV1 => ({
			...f.options,
			policy: {
				...f.options.policy,
				runtimeAuth: {
					...sessionSandboxRuntimeAuthFixture,
					fileExchangeOrigin,
				},
				fileExchangeEgress: fileExchangeEgressFixture,
			},
		});

		it("adds exactly the declared file exchange egress to the Session NetworkPolicy (#3289 AC-1)", async () => {
			const disabled = fixture();
			await disabled.receive(disabled.claim, new AbortController().signal);
			const f = fixture();
			const options = withOrigin(f, fileExchangeOriginFixture);
			await createProductionSessionSandboxReceiverV1(options, {
				serviceToken: sessionSandboxDeploymentTokenFixture,
			})(f.claim, new AbortController().signal);
			const egressOf = (resources: typeof f.resources) =>
				(resources.get("NetworkPolicy/sandbox-allocation-a") as V1NetworkPolicy)
					.spec?.egress ?? [];
			const before = egressOf(disabled.resources);
			const after = egressOf(f.resources);
			expect(after).toEqual(workloadEgressRulesV1(options.policy));
			expect(after).toHaveLength(before.length + 1);
			expect(
				after.filter(
					(rule) => !before.some((old) => isDeepStrictEqual(old, rule)),
				),
			).toEqual([
				{
					to: [
						{
							namespaceSelector: {
								matchLabels: { "kubernetes.io/metadata.name": "agent-infra" },
							},
							podSelector: {
								matchLabels: { "app.kubernetes.io/component": "platform-api" },
							},
						},
					],
					ports: [{ protocol: "TCP", port: 3000 }],
				},
			]);
		});

		it("rejects an origin without its declared egress before any write (#3289 AC-2)", async () => {
			const f = fixture();
			const options = withOrigin(f, fileExchangeOriginFixture);
			const receive = createProductionSessionSandboxReceiverV1(
				{
					...options,
					policy: { ...options.policy, fileExchangeEgress: undefined },
				},
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
			const writes = f.writes.length;
			await expect(
				receive(f.claim, new AbortController().signal),
			).rejects.toMatchObject({ code: "policy" });
			expect(f.writes.length).toBe(writes);
		});

		it("injects the Agent Workload origin and a token derived from this allocation", async () => {
			const f = fixture();
			const receive = createProductionSessionSandboxReceiverV1(
				withOrigin(f, fileExchangeOriginFixture),
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
			await receive(f.claim, new AbortController().signal);
			const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
			const secret = f.resources.get("Secret/sandbox-allocation-a") as V1Secret;
			const env = pod.spec?.containers[0]?.env ?? [];
			expect(
				env.find(
					({ name }) => name === "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN",
				),
			).toEqual({
				name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN",
				value: fileExchangeOriginFixture,
			});
			expect(
				env.find(
					({ name }) =>
						name === "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN",
				),
			).toEqual({
				name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN",
				valueFrom: {
					secretKeyRef: {
						name: "sandbox-allocation-a",
						key: "file-exchange-token",
						optional: false,
					},
				},
			});
			const derived = sessionSandboxFileExchangeTokenV1(
				sessionSandboxDeploymentTokenFixture,
				{
					namespace: f.claim.policy.namespace,
					sandboxId: f.claim.sandbox.sandboxId,
					generation: f.claim.sandbox.generation,
					resourceFence: f.claim.resourceFence,
				},
			);
			expect(
				Buffer.from(
					secret.data?.["file-exchange-token"] ?? "",
					"base64",
				).toString(),
			).toBe(derived);
			// AC-3：部署 token（哨兵）不出现在 Pod 或 Secret 的任何值中，Pod 也不引用部署 Secret。
			const values = Object.values(secret.data ?? {}).map((value) =>
				Buffer.from(value, "base64").toString(),
			);
			expect(JSON.stringify(values)).not.toContain(
				sessionSandboxDeploymentTokenFixture,
			);
			expect(JSON.stringify(pod)).not.toContain(
				sessionSandboxDeploymentTokenFixture,
			);
			expect(JSON.stringify(pod)).not.toContain(derived);
			expect(JSON.stringify(pod)).not.toContain(
				sessionSandboxRuntimeAuthFixture.serviceTokenSecret.name,
			);
		});

		it("injects nothing when the deployment configures no origin", async () => {
			const f = fixture();
			await f.receive(f.claim, new AbortController().signal);
			const pod = f.resources.get("Pod/sandbox-allocation-a") as V1Pod;
			const secret = f.resources.get("Secret/sandbox-allocation-a") as V1Secret;
			expect(
				(pod.spec?.containers[0]?.env ?? []).filter(({ name }) =>
					name.startsWith("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_"),
				),
			).toEqual([]);
			expect(Object.keys(secret.data ?? {})).not.toContain(
				"file-exchange-token",
			);
		});

		it.each([
			"http://10.0.0.1:3000",
			"https://platform-api.example.test/path",
			"ftp://platform-api",
		])("rejects origin %s before any Kubernetes write", async (origin) => {
			const f = fixture();
			const receive = createProductionSessionSandboxReceiverV1(
				withOrigin(f, origin),
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
			await expect(
				receive(f.claim, new AbortController().signal),
			).rejects.toMatchObject({ code: "policy" });
			expect(f.writes).toHaveLength(0);
		});
	});

	it.each([
		["a missing projection", () => ({ modelProjection: null })],
		[
			"a static-key V1 projection",
			(f: ReturnType<typeof fixture>) => ({
				modelProjection: {
					...(f.claim.modelProjection as Record<string, unknown>),
					schemaVersion: 1,
				},
			}),
		],
		[
			"a tampered projection fingerprint",
			(f: ReturnType<typeof fixture>) => ({
				modelProjection: {
					...(f.claim.modelProjection as Record<string, unknown>),
					defaultReasoningLevel: "high",
				},
			}),
		],
		[
			"another Agent's projection",
			(f: ReturnType<typeof fixture>) => ({
				modelProjection: sessionSandboxModelProjectionFixture({
					agentId: "agent-b",
					configurationRevision: 1,
					imageDigest: (f.claim.deployment as { imageDigest: string })
						.imageDigest,
				}),
			}),
		],
		[
			"an Agent-level Secret reference",
			(f: ReturnType<typeof fixture>) => ({
				deployment: {
					...(f.claim.deployment as Record<string, unknown>),
					secretRefs: [
						{
							schemaVersion: 1,
							agentId: "agent-a",
							ownerType: "agent-owner",
							ownerId: "owner-a",
							secretId: "secret-a",
							secretVersion: 1,
							configRevision: 1,
							algorithmVersion: "aes-256-gcm:v1",
							wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
							wrappingKeyVersion: "key-a",
							name: "agent-secret-1",
						},
					],
				},
			}),
		],
	])(
		"fails Session prepare with policy before any write for %s (AC-5)",
		async (_name, override) => {
			const f = fixture();
			await expect(
				f.receive(
					{ ...f.claim, ...override(f) } as SessionSandboxReconciliationClaimV1,
					new AbortController().signal,
				),
			).rejects.toMatchObject({ code: "policy" });
			expect(f.writes).toHaveLength(0);
		},
	);

	it("fails before any write when the Worker no longer trusts the template binding", async () => {
		const f = fixture();
		const receive = createProductionSessionSandboxReceiverV1(
			{ ...f.options, templateModelBindings: [] },
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		);
		await expect(
			receive(f.claim, new AbortController().signal),
		).rejects.toMatchObject({ code: "policy" });
		expect(f.writes).toHaveLength(0);
	});

	it.each([
		"template-revoked",
		"token-rotated",
		"both",
		"file-exchange-enabled",
	] as const)(
		"drains the captured Sandbox under management authority after %s",
		async (change) => {
			const f = fixture();
			const signal = new AbortController().signal;
			await f.receive(f.claim, signal);
			const pod = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			if (!pod) throw new Error("Expected prepared Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			await f.client.replace(pod);
			const observation = await f.receive(f.claim, signal);
			const originalSecret = await f.client.read<V1Secret>(
				"Secret",
				f.claim.sandbox.resourceName,
			);
			const rotatedToken =
				change === "template-revoked" || change === "file-exchange-enabled"
					? sessionSandboxDeploymentTokenFixture
					: "synthetic-rotated-deployment-token";
			// #3276：Worker 以新增的文件交换 origin 重新部署，已有 Sandbox 的 env 与 Secret 键不同。
			const receive = createProductionSessionSandboxReceiverV1(
				{
					...f.options,
					policy:
						change === "file-exchange-enabled"
							? {
									...f.options.policy,
									runtimeAuth: {
										...sessionSandboxRuntimeAuthFixture,
										fileExchangeOrigin: fileExchangeOriginFixture,
									},
									fileExchangeEgress: fileExchangeEgressFixture,
								}
							: f.options.policy,
					templateModelBindings:
						change === "token-rotated" || change === "file-exchange-enabled"
							? f.options.templateModelBindings
							: [],
				},
				{ serviceToken: rotatedToken },
			);
			const claim = drainClaim(f, observation);
			const writes = f.writes.length;
			await expect(
				receive({ ...f.claim, previousObservation: observation }, signal),
			).rejects.toMatchObject({
				code:
					change === "token-rotated" || change === "file-exchange-enabled"
						? "conflict"
						: "policy",
			});
			expect(f.writes).toHaveLength(writes);
			await expect(
				receive({ ...claim, drainComputeAllowed: false }, signal),
			).resolves.toEqual({
				status: "unknown",
				resources: observation.resources,
			});
			expect(f.writes).toHaveLength(writes);
			if (!claim.lifecycle) throw new Error("Expected management lifecycle");
			const progress = new Map<string, SessionSandboxDeletionProgressV1>();
			const stopped = await receive(claim, signal, async (entry) => {
				progress.set(entry.resource.kind, entry);
				return "committed";
			});
			expect(stopped.status).toBe("stopped");
			if (!("sourceStop" in stopped) || !stopped.sourceStop)
				throw new Error("Expected complete source stop proof");
			expect(
				stopped.sourceStop.removed.map(({ resource }) => resource.kind),
			).toEqual([
				"Pod",
				"Secret",
				"Service",
				"NetworkPolicy",
				"ServiceAccount",
			]);
			expect(
				await f.client.read("Pod", f.claim.sandbox.resourceName),
			).toBeNull();
			expect(
				await f.client.read("Secret", f.claim.sandbox.resourceName),
			).toBeNull();
			const sourcePVC = observation.resources.find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			);
			expect(stopped.sourceStop.retainedPVC?.uid).toBe(sourcePVC?.uid);
			if (change !== "token-rotated" && change !== "file-exchange-enabled")
				return;
			const replacement: SessionSandboxReconciliationClaimV1 = {
				...claim,
				purpose: "prepare",
				desiredState: "running",
				drainComputeAllowed: false,
				policy: { ...f.claim.policy, workloadRevision: 2, managementFence: 2 },
				deployment: {
					...(f.claim.deployment as ReturnType<typeof workloadDesiredFixture>),
					workloadRevision: 2,
				},
				// A live route-loss retry can still carry the allocation's stale
				// pre-drain observation even though the stop receipt proves those
				// resources were removed.
				previousObservation: { ...stopped, resources: observation.resources },
				lifecycle: {
					...claim.lifecycle,
					stopReceipt: stopped.sourceStop,
					deletionProgress: [...progress.values()],
					preparation: {
						generation: claim.sandbox.generation,
						resourceFence: claim.resourceFence,
					},
				},
			};
			const replacementObservation = await receive(replacement, signal);
			expect(replacementObservation.status).toBe("observed");
			const secret = await f.client.read<V1Secret>(
				"Secret",
				f.claim.sandbox.resourceName,
			);
			expect(secret?.metadata?.uid).not.toBe(originalSecret?.metadata?.uid);
			expect(secret?.data?.token).toBe(
				Buffer.from(
					sessionSandboxServiceTokenV1(
						rotatedToken,
						f.claim.policy.namespace,
						f.claim.sandbox.sandboxId,
					),
				).toString("base64"),
			);
			const replacementPod = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			expect(replacementPod?.metadata?.uid).not.toBe(pod.metadata?.uid);
			expect(
				(
					await f.client.read(
						"PersistentVolumeClaim",
						f.claim.sandbox.resourceName,
					)
				)?.metadata?.uid,
			).toBe(sourcePVC?.uid);
			if (change === "file-exchange-enabled") {
				// AC-2：替换后的 Pod 带上文件交换变量，Secret 中是按新代次与 fence 派生的值。
				const env = replacementPod?.spec?.containers[0]?.env ?? [];
				expect(
					env.find(
						({ name }) => name === "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN",
					)?.value,
				).toBe(fileExchangeOriginFixture);
				expect(
					env.find(
						({ name }) =>
							name === "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN",
					)?.valueFrom?.secretKeyRef?.key,
				).toBe("file-exchange-token");
				expect(
					Buffer.from(
						secret?.data?.["file-exchange-token"] ?? "",
						"base64",
					).toString(),
				).toBe(
					sessionSandboxFileExchangeTokenV1(rotatedToken, {
						namespace: f.claim.policy.namespace,
						sandboxId: f.claim.sandbox.sandboxId,
						generation: replacement.sandbox.generation,
						resourceFence: replacement.resourceFence,
					}),
				);
				expect(originalSecret?.data?.["file-exchange-token"]).toBeUndefined();
				return;
			}
			expect(secret?.data?.token).not.toBe(originalSecret?.data?.token);
		},
	);

	describe("resources created before the managed selector label (#2691)", () => {
		const managedLabel = "agent-infra.agora.io/managed";
		/** 模拟 #2684 之前的 Worker 创建的资源：只有 managed 注解，没有同名标签和 selector 项。 */
		const asLegacy = (f: ReturnType<typeof fixture>) => {
			for (const object of f.resources.values()) {
				if (object.metadata?.name !== f.claim.sandbox.resourceName) continue;
				delete object.metadata.labels?.[managedLabel];
				if (object.kind === "Service")
					delete (object as V1Service).spec?.selector?.[managedLabel];
				if (object.kind === "NetworkPolicy")
					delete (object as V1NetworkPolicy).spec?.podSelector?.matchLabels?.[
						managedLabel
					];
			}
		};
		const readyRunning = async (f: ReturnType<typeof fixture>) => {
			const signal = new AbortController().signal;
			await f.receive(f.claim, signal);
			const pod = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			if (!pod) throw new Error("Expected prepared Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			await f.client.replace(pod);
			return signal;
		};
		/** 空闲回收（drain）之后用保留的 PVC 恢复的认领（与上面 token-rotated 的恢复一致）。 */
		const resumeAfterDrain = async (
			f: ReturnType<typeof fixture>,
			observation: SessionSandboxObservationV1,
			signal: AbortSignal,
		) => {
			const claim = drainClaim(f, observation);
			if (!claim.lifecycle) throw new Error("Expected management lifecycle");
			const progress = new Map<string, SessionSandboxDeletionProgressV1>();
			const stopped = await f.receive(claim, signal, async (entry) => {
				progress.set(entry.resource.kind, entry);
				return "committed";
			});
			if (stopped.status !== "stopped" || !("sourceStop" in stopped))
				throw new Error(`Expected a complete stop, got ${stopped.status}`);
			const replacement: SessionSandboxReconciliationClaimV1 = {
				...claim,
				purpose: "prepare",
				desiredState: "running",
				drainComputeAllowed: false,
				policy: { ...f.claim.policy, workloadRevision: 2, managementFence: 2 },
				deployment: {
					...(f.claim.deployment as ReturnType<typeof workloadDesiredFixture>),
					workloadRevision: 2,
				},
				previousObservation: stopped,
				lifecycle: {
					...claim.lifecycle,
					stopReceipt: stopped.sourceStop ?? null,
					deletionProgress: [...progress.values()],
					preparation: {
						generation: claim.sandbox.generation,
						resourceFence: claim.resourceFence,
					},
				},
			};
			return { claim, stopped, replacement };
		};

		it("keeps a running legacy Sandbox ready, reclaims it and resumes it from the retained PVC", async () => {
			const f = fixture();
			const signal = await readyRunning(f);
			asLegacy(f);
			// 升级前创建、仍在运行的 Sandbox：观测仍为 ready，apply 不判冲突。
			const observation = await f.receive(f.claim, signal);
			expect(observation.status).toBe("ready");
			const sourcePVC = observation.resources.find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			);
			// 空闲回收删除旧资源、保留 PVC；随后从保留的 PVC 恢复。
			const { claim, stopped, replacement } = await resumeAfterDrain(
				f,
				observation,
				signal,
			);
			expect(stopped.status).toBe("stopped");
			expect(
				await f.client.read("Pod", f.claim.sandbox.resourceName),
			).toBeNull();
			await f.receive(replacement, signal);
			const pvc = await f.client.read<KubernetesObject>(
				"PersistentVolumeClaim",
				f.claim.sandbox.resourceName,
			);
			expect(pvc?.metadata?.uid).toBe(sourcePVC?.uid);
			expect(pvc?.metadata?.labels?.[managedLabel]).toBe("session-sandbox-v1");
			expect(pvc?.metadata?.annotations?.["agent-infra.agora.io/fence"]).toBe(
				String(claim.resourceFence),
			);
			const pod = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			expect(pod?.metadata?.labels?.[managedLabel]).toBe("session-sandbox-v1");
		});

		it("reports an externally deleted Pod as lost instead of recreating it, then recovers through the reclaim drain (#3985)", async () => {
			const f = fixture();
			const signal = await readyRunning(f);
			const observation = await f.receive(f.claim, signal);
			expect(observation.status).toBe("ready");
			const sourcePVC = observation.resources.find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			);
			const original = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			if (!original?.metadata?.uid) throw new Error("Expected prepared Pod");
			// Eviction, node loss or `kubectl delete pod`: no Store lifecycle authorizes it.
			await f.client.delete(original);
			const writes = f.writes.length;
			// The reopened reconcile (#3987) is an ordinary prepare with the stale ready receipt.
			const lost = await f.receive(
				{ ...f.claim, previousObservation: observation },
				signal,
			);
			expect(lost).toEqual({
				status: "unknown",
				failureCode: "sandbox.pod_lost",
				resources: observation.resources,
			});
			// The evidence goes to the Store; nothing is recreated under the old fence.
			expect(f.writes.length).toBe(writes);
			expect(
				await f.client.read("Pod", f.claim.sandbox.resourceName),
			).toBeNull();
			// A Pod with the same name but another identity is not "lost"; apply still refuses it.
			const impostor = await f.client.create<V1Pod>({
				...original,
				metadata: {
					...original.metadata,
					uid: undefined,
					resourceVersion: undefined,
				},
			});
			await expect(
				f.receive({ ...f.claim, previousObservation: observation }, signal),
			).rejects.toMatchObject({ code: "conflict" });
			await f.client.delete(impostor);
			// The Store-authorized reclaim drain records the vanished Pod as absent and keeps the PVC.
			const { stopped, replacement } = await resumeAfterDrain(
				f,
				observation,
				signal,
			);
			if (stopped.status !== "stopped" || !stopped.sourceStop)
				throw new Error("Expected a stop receipt");
			expect(stopped.sourceStop.removed).toContainEqual(
				expect.objectContaining({
					resource: expect.objectContaining({
						kind: "Pod",
						uid: original.metadata.uid,
					}),
					absence: expect.objectContaining({ kind: "Pod" }),
				}),
			);
			expect(stopped.sourceStop.retainedPVC?.uid).toBe(sourcePVC?.uid);
			// The replacement preparation recreates the Pod on the same PVC.
			await f.receive(replacement, signal);
			const recreated = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			expect(recreated?.metadata?.uid).toBeDefined();
			expect(recreated?.metadata?.uid).not.toBe(original.metadata.uid);
			const pvc = await f.client.read<KubernetesObject>(
				"PersistentVolumeClaim",
				f.claim.sandbox.resourceName,
			);
			expect(pvc?.metadata?.uid).toBe(sourcePVC?.uid);

			if (!recreated) throw new Error("Expected replacement Pod");
			recreated.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			await f.client.replace(recreated);
			const ready = await f.receive(replacement, signal);
			expect(ready.status).toBe("ready");
			const running = await f.client.read("Pod", f.claim.sandbox.resourceName);
			if (!running) throw new Error("Expected running replacement");
			await f.client.delete(running);
			const retry = { ...replacement, previousObservation: ready };
			const beforeRetry = f.writes.length;
			// The first recovery's receipt cannot authorize a second Pod replacement.
			await expect(f.receive(retry, signal)).resolves.toEqual({
				status: "unknown",
				failureCode: "sandbox.pod_lost",
				resources: ready.resources,
			});
			expect(f.writes).toHaveLength(beforeRetry);
			expect(
				await f.client.read("Pod", f.claim.sandbox.resourceName),
			).toBeNull();
			const foreign = await f.client.create<V1Pod>({
				...recreated,
				metadata: {
					...recreated.metadata,
					uid: undefined,
					resourceVersion: undefined,
				},
			});
			await expect(f.receive(retry, signal)).rejects.toMatchObject({
				code: "conflict",
			});
			expect(
				(await f.client.read("Pod", f.claim.sandbox.resourceName))?.metadata
					?.uid,
			).toBe(foreign.metadata?.uid);
		});

		it.each([
			["a foreign managed label", "label"],
			["no managed annotation", "annotation"],
		] as const)(
			"still refuses to resume from a retained PVC with %s",
			async (_name, drift) => {
				const f = fixture();
				const signal = await readyRunning(f);
				const observation = await f.receive(f.claim, signal);
				const { replacement } = await resumeAfterDrain(f, observation, signal);
				const pvc = f.resources.get(
					`PersistentVolumeClaim/${f.claim.sandbox.resourceName}`,
				);
				if (!pvc?.metadata) throw new Error("Expected retained PVC");
				if (drift === "label")
					pvc.metadata.labels = {
						...pvc.metadata.labels,
						[managedLabel]: "someone-else",
					};
				else delete pvc.metadata.annotations?.[managedLabel];
				const writes = f.writes.length;
				await expect(f.receive(replacement, signal)).rejects.toMatchObject({
					code: "conflict",
				});
				expect(f.writes).toHaveLength(writes);
				expect(
					await f.client.read("Pod", f.claim.sandbox.resourceName),
				).toBeNull();
			},
		);
	});

	// #2917：上一轮排空完成、只剩 PVC 的沙箱被管理转换重新当作来源（resourceFence 已前进，
	// PVC 的 fence 注解仍是最初准备时的值），之前永远停在 unknown。
	describe("drain of a source that was already stopped (#2917)", () => {
		const fence = "agent-infra.agora.io/fence";
		/** 准备 → 就绪 → 完整排空，得到只剩 PVC 的沙箱；再构造把它当作来源的新排空认领。 */
		const stoppedSourceClaim = async (f: ReturnType<typeof fixture>) => {
			const signal = new AbortController().signal;
			await f.receive(f.claim, signal);
			const pod = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			if (!pod) throw new Error("Expected prepared Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			await f.client.replace(pod);
			const ready = await f.receive(f.claim, signal);
			const first = drainClaim(f, ready);
			const stopped = await f.receive(first, signal, async () => "committed");
			if (stopped.status !== "stopped" || !first.lifecycle)
				throw new Error(`Expected a complete stop, got ${stopped.status}`);
			// 管理转换：来源取当时已停止的分配，resourceFence 前进，回执丢失。
			const sourceFence = first.resourceFence + 1;
			const claim: SessionSandboxReconciliationClaimV1 = {
				...first,
				resourceFence: sourceFence + 1,
				resourceStatus: "unknown",
				previousObservation: {
					status: "stopped",
					resources: stopped.resources,
				},
				lifecycle: {
					...first.lifecycle,
					authority: {
						...first.lifecycle.authority,
						targetDesiredState: "stopped",
					},
					source: {
						...first.lifecycle.source,
						sandbox: first.sandbox,
						resourceFence: sourceFence,
						observation: { status: "stopped", resources: stopped.resources },
					},
					stopReceipt: null,
					deletionProgress: [],
				},
			};
			return { claim, signal, pvc: stopped.resources[0] };
		};

		it("stops with an empty removal set, the same PVC and a proof Core accepts", async () => {
			const f = fixture();
			const { claim, signal, pvc } = await stoppedSourceClaim(f);
			const writes = f.writes.length;
			const observation = await f.receive(
				claim,
				signal,
				async () => "committed",
			);
			expect(observation.status).toBe("stopped");
			expect(observation.sourceStop?.removed).toEqual([]);
			expect(observation.sourceStop?.retainedPVC?.uid).toBe(pvc?.uid);
			expect(f.writes).toHaveLength(writes);
			if (!claim.lifecycle) throw new Error("Expected lifecycle");
			expect(
				decideSessionSandboxDrainObservationV1({
					sandbox: claim.sandbox,
					resourceFence: claim.resourceFence,
					lifecycle: claim.lifecycle,
					observation,
				}),
			).toMatchObject({ status: "stopped", finished: true });
		});

		it("prepares the same Sandbox again from that proof and moves the PVC to the new fence", async () => {
			const f = fixture();
			const { claim, signal, pvc } = await stoppedSourceClaim(f);
			const stopped = await f.receive(claim, signal, async () => "committed");
			if (!claim.lifecycle || !stopped.sourceStop)
				throw new Error("Expected stop");
			const replacement: SessionSandboxReconciliationClaimV1 = {
				...claim,
				purpose: "prepare",
				desiredState: "running",
				drainComputeAllowed: false,
				resourceStatus: "applying",
				policy: { ...f.claim.policy, workloadRevision: 2, managementFence: 2 },
				deployment: {
					...(f.claim.deployment as ReturnType<typeof workloadDesiredFixture>),
					workloadRevision: 2,
				},
				previousObservation: stopped,
				lifecycle: {
					...claim.lifecycle,
					authority: {
						...claim.lifecycle.authority,
						targetDesiredState: "running",
					},
					stopReceipt: stopped.sourceStop,
					preparation: {
						generation: claim.sandbox.generation,
						resourceFence: claim.resourceFence,
					},
				},
			};
			await f.receive(replacement, signal);
			const retained = await f.client.read<KubernetesObject>(
				"PersistentVolumeClaim",
				claim.sandbox.resourceName,
			);
			expect(retained?.metadata?.uid).toBe(pvc?.uid);
			expect(retained?.metadata?.annotations?.[fence]).toBe(
				String(replacement.resourceFence),
			);
			expect(
				await f.client.read("Pod", claim.sandbox.resourceName),
			).not.toBeNull();
		});

		it("does not conclude while executions still hold the Sandbox or a preparation started", async () => {
			const f = fixture();
			const { claim, signal } = await stoppedSourceClaim(f);
			if (!claim.lifecycle) throw new Error("Expected lifecycle");
			for (const held of [
				{ ...claim, drainComputeAllowed: false },
				{
					...claim,
					lifecycle: {
						...claim.lifecycle,
						preparation: {
							generation: claim.sandbox.generation,
							resourceFence: claim.resourceFence,
						},
					},
				},
			])
				await expect(
					f.receive(held, signal, async () => "committed"),
				).resolves.toMatchObject({ status: "unknown" });
		});

		it("fails closed without deleting when another same-name resource exists or the PVC is not the recorded one", async () => {
			for (const drift of ["pod", "pvc-fence", "pvc-uid"] as const) {
				const f = fixture();
				const { claim, signal } = await stoppedSourceClaim(f);
				const name = claim.sandbox.resourceName;
				if (drift === "pod")
					f.seed({
						apiVersion: "v1",
						kind: "Pod",
						metadata: {
							name,
							namespace: claim.policy.namespace,
							uid: "late-pod",
							resourceVersion: "1",
						},
					});
				const pvc = f.resources.get(`PersistentVolumeClaim/${name}`);
				if (!pvc?.metadata?.annotations) throw new Error("Expected PVC");
				if (drift === "pvc-fence")
					pvc.metadata.annotations[fence] = String(
						(claim.lifecycle?.source.resourceFence ?? 0) + 1,
					);
				if (drift === "pvc-uid") pvc.metadata.uid = "replaced-pvc";
				const writes = f.writes.length;
				await expect(
					f.receive(claim, signal, async () => "committed"),
				).rejects.toMatchObject({ code: "conflict" });
				expect(f.writes).toHaveLength(writes);
				if (drift === "pod")
					expect(await f.client.read("Pod", name)).not.toBeNull();
			}
		});

		// #2995：重启后替换准备已在来源 fence 下建出资源（PVC 也被改写到该 fence），观测未提交时
		// 又停止。管理转换的来源仍是上一轮的停止观测，排空之前每次都在 confirmStoppedSource 冲突，
		// 替换 Pod 一直运行。
		describe("stop during an unobserved replacement preparation (#2995)", () => {
			/** 停止 → 回执 → 替换准备建出资源（观测未提交）→ 再停止的排空认领。 */
			const interruptedReplacementClaim = async (
				f: ReturnType<typeof fixture>,
			) => {
				const {
					claim: stoppedSource,
					signal,
					pvc,
				} = await stoppedSourceClaim(f);
				const stopped = await f.receive(
					stoppedSource,
					signal,
					async () => "committed",
				);
				if (!stoppedSource.lifecycle || !stopped.sourceStop)
					throw new Error("Expected stop");
				const sourceFence = stoppedSource.resourceFence + 1;
				const policy = {
					...f.claim.policy,
					workloadRevision: 2,
					managementFence: 2,
				};
				const deployment = {
					...(f.claim.deployment as ReturnType<typeof workloadDesiredFixture>),
					workloadRevision: 2,
				};
				await f.receive(
					{
						...stoppedSource,
						purpose: "prepare",
						desiredState: "running",
						drainComputeAllowed: false,
						resourceFence: sourceFence,
						resourceStatus: "applying",
						policy,
						deployment,
						previousObservation: stopped,
						lifecycle: {
							...stoppedSource.lifecycle,
							authority: {
								...stoppedSource.lifecycle.authority,
								targetDesiredState: "running",
							},
							stopReceipt: stopped.sourceStop,
							preparation: {
								generation: stoppedSource.sandbox.generation,
								resourceFence: sourceFence,
							},
						},
					},
					signal,
				);
				// 管理停止转换：上一个生命周期还在准备，来源取当时的分配——fence 是替换准备的
				// fence，观测仍是上一轮的停止观测；回执与准备都不保留。
				const claim: SessionSandboxReconciliationClaimV1 = {
					...stoppedSource,
					resourceFence: sourceFence + 1,
					resourceStatus: "unknown",
					policy,
					previousObservation: stopped,
					lifecycle: {
						...stoppedSource.lifecycle,
						source: {
							...stoppedSource.lifecycle.source,
							resourceFence: sourceFence,
							policy,
							deployment,
							observation: stopped,
						},
						stopReceipt: null,
						deletionProgress: [],
					},
				};
				return { claim, signal, pvc };
			};
			/** 模拟 Store：按 Core 判定写回来源证据与分配观测。 */
			const refined = (
				claim: SessionSandboxReconciliationClaimV1,
				observation: SessionSandboxObservationV1,
			): SessionSandboxReconciliationClaimV1 => {
				if (!claim.lifecycle) throw new Error("Expected lifecycle");
				const decision = decideSessionSandboxDrainObservationV1({
					sandbox: claim.sandbox,
					resourceFence: claim.resourceFence,
					lifecycle: claim.lifecycle,
					observation,
				});
				expect(decision.finished).toBe(false);
				return {
					...claim,
					previousObservation: decision.observation,
					lifecycle: {
						...claim.lifecycle,
						source: {
							...claim.lifecycle.source,
							observation: decision.observation,
						},
					},
				};
			};

			it("records the replacement resources as source evidence, then removes them and keeps the same PVC", async () => {
				const f = fixture();
				const { claim, signal, pvc } = await interruptedReplacementClaim(f);
				const name = claim.sandbox.resourceName;
				expect(await f.client.read("Pod", name)).not.toBeNull();
				const progress = new Map<string, SessionSandboxDeletionProgressV1>();
				const record = async (entry: SessionSandboxDeletionProgressV1) => {
					progress.set(entry.resource.kind, entry);
					return "committed" as const;
				};
				const writes = f.writes.length;
				const first = await f.receive(claim, signal, record);
				expect(first.status).toBe("observed");
				expect(f.writes).toHaveLength(writes);
				expect(
					first.resources.find(
						(resource) => resource.kind === "PersistentVolumeClaim",
					)?.uid,
				).toBe(pvc?.uid);
				let next = refined(claim, first);
				expect(next.lifecycle?.source.observation?.status).toBe("observed");
				let observation = first;
				for (let attempt = 0; attempt < 3; attempt += 1) {
					observation = await f.receive(next, signal, record);
					if (observation.status === "stopped") break;
					next = refined(next, observation);
				}
				expect(observation.status).toBe("stopped");
				expect(
					observation.sourceStop?.removed
						.map((proof) => proof.resource.kind)
						.sort(),
				).toEqual(
					[
						"NetworkPolicy",
						"Pod",
						"Secret",
						"Service",
						"ServiceAccount",
					].sort(),
				);
				expect(observation.sourceStop?.retainedPVC?.uid).toBe(pvc?.uid);
				for (const kind of [
					"Pod",
					"Secret",
					"Service",
					"ServiceAccount",
					"NetworkPolicy",
				] as const)
					expect(await f.client.read(kind, name)).toBeNull();
				expect(
					(await f.client.read("PersistentVolumeClaim", name))?.metadata?.uid,
				).toBe(pvc?.uid);
				if (!next.lifecycle) throw new Error("Expected lifecycle");
				expect(
					decideSessionSandboxDrainObservationV1({
						sandbox: next.sandbox,
						resourceFence: next.resourceFence,
						lifecycle: {
							...next.lifecycle,
							deletionProgress: [...progress.values()],
						},
						observation,
					}),
				).toMatchObject({ status: "stopped", finished: true });
			});

			it("proves the stop directly when the interrupted preparation only moved the PVC", async () => {
				const f = fixture();
				const { claim, signal, pvc } = await interruptedReplacementClaim(f);
				const name = claim.sandbox.resourceName;
				for (const key of [...f.resources.keys()])
					if (
						key.endsWith(`/${name}`) &&
						key !== `PersistentVolumeClaim/${name}`
					)
						f.resources.delete(key);
				const writes = f.writes.length;
				const observation = await f.receive(
					claim,
					signal,
					async () => "committed",
				);
				expect(observation.status).toBe("stopped");
				expect(observation.sourceStop?.removed).toEqual([]);
				expect(observation.sourceStop?.retainedPVC?.uid).toBe(pvc?.uid);
				expect(f.writes).toHaveLength(writes);
				if (!claim.lifecycle) throw new Error("Expected lifecycle");
				expect(
					decideSessionSandboxDrainObservationV1({
						sandbox: claim.sandbox,
						resourceFence: claim.resourceFence,
						lifecycle: claim.lifecycle,
						observation,
					}),
				).toMatchObject({ status: "stopped", finished: true });
			});

			it("still fails closed without deleting when the leftovers carry a newer fence or the PVC was replaced", async () => {
				for (const drift of ["fence", "pvc-uid"] as const) {
					const f = fixture();
					const { claim, signal } = await interruptedReplacementClaim(f);
					const name = claim.sandbox.resourceName;
					for (const [key, resource] of f.resources) {
						if (!key.endsWith(`/${name}`) || !resource.metadata?.annotations)
							continue;
						if (drift === "fence")
							resource.metadata.annotations[fence] = String(
								claim.resourceFence + 1,
							);
						if (
							drift === "pvc-uid" &&
							resource.kind === "PersistentVolumeClaim"
						)
							resource.metadata.uid = "replaced-pvc";
					}
					const writes = f.writes.length;
					await expect(
						f.receive(claim, signal, async () => "committed"),
					).rejects.toMatchObject({ code: "conflict" });
					expect(f.writes).toHaveLength(writes);
					expect(await f.client.read("Pod", name)).not.toBeNull();
				}
			});
		});
	});

	// #2918：准备中断，只建出了 ServiceAccount、观测从未提交。来源 observation 为 unknown 且没有资源，
	// 之前永远停在 unknown，ServiceAccount 一直留在集群里。
	describe("drain of a partially prepared source (#2918)", () => {
		const partialClaim = async (f: ReturnType<typeof fixture>) => {
			const signal = new AbortController().signal;
			await f.receive(f.claim, signal);
			for (const key of [...f.resources.keys()])
				if (key !== `ServiceAccount/${f.claim.sandbox.resourceName}`)
					f.resources.delete(key);
			const claim = drainClaim(f, { status: "unknown", resources: [] });
			if (!claim.lifecycle) throw new Error("Expected lifecycle");
			return {
				signal,
				claim: {
					...claim,
					resourceStatus: "unknown" as const,
					previousObservation: { status: "unknown" as const, resources: [] },
					lifecycle: {
						...claim.lifecycle,
						authority: {
							...claim.lifecycle.authority,
							targetDesiredState: "stopped" as const,
						},
						deletionProgress: [],
					},
				},
			};
		};
		/** 模拟 Store 按 Core 的补全规则写回来源证据。 */
		const refined = (
			claim: SessionSandboxReconciliationClaimV1,
			observation: SessionSandboxObservationV1,
		): SessionSandboxReconciliationClaimV1 => {
			if (!claim.lifecycle) throw new Error("Expected lifecycle");
			const decision = decideSessionSandboxDrainObservationV1({
				sandbox: claim.sandbox,
				resourceFence: claim.resourceFence,
				lifecycle: claim.lifecycle,
				observation,
			});
			return {
				...claim,
				previousObservation: decision.observation,
				lifecycle: {
					...claim.lifecycle,
					source: {
						...claim.lifecycle.source,
						observation: decision.observation,
					},
				},
			};
		};

		it("records the owned leftover as evidence, then removes it by UID without a retained PVC", async () => {
			const f = fixture();
			const { claim, signal } = await partialClaim(f);
			const name = claim.sandbox.resourceName;
			const progress = new Map<string, SessionSandboxDeletionProgressV1>();
			const record = async (entry: SessionSandboxDeletionProgressV1) => {
				progress.set(entry.resource.kind, entry);
				return "committed" as const;
			};
			const first = await f.receive(claim, signal, record);
			expect(first).toMatchObject({ status: "observed" });
			expect(first.resources.map((resource) => resource.kind)).toEqual([
				"ServiceAccount",
			]);
			expect(await f.client.read("ServiceAccount", name)).not.toBeNull();
			const next = refined(claim, first);
			expect(next.lifecycle?.source.observation?.resources).toHaveLength(1);
			const stopped = await f.receive(next, signal, record);
			expect(stopped.status).toBe("stopped");
			expect(
				stopped.sourceStop?.removed.map((proof) => proof.resource.kind),
			).toEqual(["ServiceAccount"]);
			expect(stopped.sourceStop?.retainedPVC).toBeNull();
			expect(stopped.resources).toEqual([]);
			expect(await f.client.read("ServiceAccount", name)).toBeNull();
			if (!next.lifecycle) throw new Error("Expected lifecycle");
			expect(
				decideSessionSandboxDrainObservationV1({
					sandbox: next.sandbox,
					resourceFence: next.resourceFence,
					lifecycle: {
						...next.lifecycle,
						deletionProgress: [...progress.values()],
					},
					observation: stopped,
				}),
			).toMatchObject({ status: "stopped", finished: true });
		});

		it("does not remove anything while executions still hold the Sandbox or a preparation started", async () => {
			const f = fixture();
			const { claim, signal } = await partialClaim(f);
			const first = await f.receive(claim, signal, async () => "committed");
			const next = refined(claim, first);
			if (!next.lifecycle) throw new Error("Expected lifecycle");
			for (const held of [
				{ ...next, drainComputeAllowed: false },
				{
					...next,
					lifecycle: {
						...next.lifecycle,
						preparation: {
							generation: next.sandbox.generation,
							resourceFence: next.resourceFence,
						},
					},
				},
			])
				await expect(
					f.receive(held, signal, async () => "committed"),
				).resolves.toMatchObject({ status: "unknown" });
			expect(
				await f.client.read("ServiceAccount", next.sandbox.resourceName),
			).not.toBeNull();
		});

		it("fails closed without deleting when a same-name object is not the recorded one", async () => {
			for (const leftover of ["Pod", "PersistentVolumeClaim"] as const) {
				const f = fixture();
				const { claim, signal } = await partialClaim(f);
				const name = claim.sandbox.resourceName;
				const first = await f.receive(claim, signal, async () => "committed");
				const next = refined(claim, first);
				f.seed({
					apiVersion: "v1",
					kind: leftover,
					metadata: {
						name,
						namespace: claim.policy.namespace,
						uid: `foreign-${leftover}`,
						resourceVersion: "1",
					},
				});
				const writes = f.writes.length;
				await expect(
					f.receive(next, signal, async () => "committed"),
				).rejects.toMatchObject({
					code: "conflict",
				});
				expect(f.writes).toHaveLength(writes);
				expect(await f.client.read("ServiceAccount", name)).not.toBeNull();
				expect(await f.client.read(leftover, name)).not.toBeNull();
			}
		});

		it("prepares the same Sandbox from scratch after a stop without a retained PVC", async () => {
			const f = fixture();
			const { claim, signal } = await partialClaim(f);
			const first = await f.receive(claim, signal, async () => "committed");
			const next = refined(claim, first);
			const stopped = await f.receive(next, signal, async () => "committed");
			if (!next.lifecycle || !stopped.sourceStop)
				throw new Error("Expected stop");
			const replacement: SessionSandboxReconciliationClaimV1 = {
				...next,
				purpose: "prepare",
				desiredState: "running",
				drainComputeAllowed: false,
				resourceStatus: "applying",
				policy: { ...f.claim.policy, workloadRevision: 2, managementFence: 2 },
				deployment: {
					...(f.claim.deployment as ReturnType<typeof workloadDesiredFixture>),
					workloadRevision: 2,
				},
				previousObservation: stopped,
				lifecycle: {
					...next.lifecycle,
					authority: {
						...next.lifecycle.authority,
						targetDesiredState: "running",
					},
					stopReceipt: stopped.sourceStop,
					preparation: {
						generation: next.sandbox.generation,
						resourceFence: next.resourceFence,
					},
				},
			};
			await f.receive(replacement, signal);
			const name = next.sandbox.resourceName;
			expect(await f.client.read("PersistentVolumeClaim", name)).not.toBeNull();
			expect(await f.client.read("Pod", name)).not.toBeNull();
		});
	});

	it("replays a persisted stop receipt as stopped", async () => {
		const f = fixture();
		const claim = drainClaim(f, { status: "ready", resources: [] });
		if (!claim.lifecycle) throw new Error("Expected management lifecycle");
		const retainedPVC = {
			kind: "PersistentVolumeClaim" as const,
			namespace: claim.policy.namespace,
			name: claim.sandbox.resourceName,
			uid: "retained-pvc",
			resourceVersion: "1",
		};
		const receipt = {
			schemaVersion: 1 as const,
			sandboxId: claim.sandbox.sandboxId,
			sessionId: claim.sandbox.sessionId,
			sourceGeneration: claim.lifecycle.source.sandbox.generation,
			sourceResourceFence: claim.lifecycle.source.resourceFence,
			targetGeneration: claim.sandbox.generation,
			targetResourceFence: claim.resourceFence,
			removed: [],
			retainedPVC,
		};
		const receive = createProductionSessionSandboxReceiverV1(f.options, {
			serviceToken: "synthetic-token",
		});
		await expect(
			receive(
				{
					...claim,
					lifecycle: { ...claim.lifecycle, stopReceipt: receipt },
				},
				new AbortController().signal,
			),
		).resolves.toEqual({
			status: "stopped",
			sourceStop: receipt,
			resources: [retainedPVC],
		});
	});

	it("refreshes a source whose Pod resourceVersion moved before any delete (#1523)", async () => {
		const f = fixture();
		const signal = new AbortController().signal;
		await f.receive(f.claim, signal);
		const ready = async () => {
			const pod = await f.client.read<V1Pod>(
				"Pod",
				f.claim.sandbox.resourceName,
			);
			if (!pod) throw new Error("Expected prepared Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			await f.client.replace(pod);
		};
		await ready();
		const observation = await f.receive(f.claim, signal);
		// A later status update moves only the Pod's resourceVersion.
		await ready();
		const writes = f.writes.length;
		const progress: SessionSandboxDeletionProgressV1[] = [];
		const record = async (entry: SessionSandboxDeletionProgressV1) => {
			progress.push(entry);
			return "committed" as const;
		};
		const refreshed = await f.receive(
			drainClaim(f, observation),
			signal,
			record,
		);
		expect(refreshed.status).toBe("observed");
		const before = observation.resources.find(
			(resource) => resource.kind === "Pod",
		);
		const after = refreshed.resources.find(
			(resource) => resource.kind === "Pod",
		);
		expect(after?.uid).toBe(before?.uid);
		expect(after?.resourceVersion).not.toBe(before?.resourceVersion);
		expect(progress).toHaveLength(0);
		expect(f.writes).toHaveLength(writes);
		expect(
			await f.receive(
				drainClaim(f, { ...observation, resources: refreshed.resources }),
				signal,
				record,
			),
		).toMatchObject({ status: "stopped" });
		expect(progress[0]).toMatchObject({
			resource: { kind: "Pod", resourceVersion: after?.resourceVersion },
		});
	});

	it("rejects a tampered captured projection before drain writes", async () => {
		const f = fixture();
		const signal = new AbortController().signal;
		const observation = await f.receive(f.claim, signal);
		const claim = drainClaim(f, observation);
		if (!claim.lifecycle) throw new Error("Expected management lifecycle");
		const writes = f.writes.length;
		await expect(
			f.receive(
				{
					...claim,
					lifecycle: {
						...claim.lifecycle,
						source: {
							...claim.lifecycle.source,
							modelProjection: {
								...(f.claim.modelProjection as Record<string, unknown>),
								agentId: "other-agent",
							},
						},
					},
				},
				signal,
			),
		).rejects.toMatchObject({ code: "policy" });
		expect(f.writes).toHaveLength(writes);
	});

	it("keeps source resources and returns unknown while an original execution prevents drain", async () => {
		const f = fixture();
		const signal = new AbortController().signal;
		const observation = await f.receive(f.claim, signal);
		const before = structuredClone([...f.resources]);
		const result = await f.receive(
			{
				...f.claim,
				purpose: "drain",
				desiredState: "stopped",
				resourceFence: 4,
				lifecycle: {
					schemaVersion: 1,
					authority: {
						kind: "management",
						applicationId: "application-a",
						managementRevision: 2,
						managementFence: 2,
						workloadRevision: 2,
						targetDesiredState: "stopped",
					},
					source: {
						sandbox: f.claim.sandbox,
						resourceFence: 3,
						policy: f.claim.policy,
						deployment: f.claim.deployment,
						modelProjection: f.claim.modelProjection,
						observation,
					},
					stopReceipt: null,
				},
			},
			signal,
		);
		expect(result).toEqual({
			status: "unknown",
			resources: observation.resources,
		});
		expect([...f.resources]).toEqual(before);
	});
});

it("rejects incomplete native deployment policy before Session writes", () => {
	const f = fixture();
	const nativeEgress = nativeEgressFixture();
	nativeEgress.protectedNetworks.kubernetesApi = [];
	expect(() =>
		createProductionSessionSandboxReceiverV1(
			{ ...f.options, policy: { ...f.options.policy, nativeEgress } },
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		),
	).toThrow();
	expect(f.resources.size).toBe(0);
});
it("production Session native egress rejects an overlapping allow policy before writing", async () => {
	const f = fixture();
	f.client.list = async (kind) =>
		structuredClone(
			[...f.resources.values()].filter((value) => value.kind === kind),
		) as never;
	f.resources.set("NetworkPolicy/foreign", {
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name: "foreign", namespace: f.options.policy.namespace },
		spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] },
	} as V1NetworkPolicy);
	const before = structuredClone([...f.resources]);
	const receive = createProductionSessionSandboxReceiverV1(
		{
			...f.options,
			policy: { ...f.options.policy, nativeEgress: nativeEgressFixture() },
		},
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	await expect(
		receive(f.claim, new AbortController().signal),
	).rejects.toThrow();
	expect([...f.resources]).toEqual(before);
});
it("native Session policy clones deployment input and detects protected-only policy drift", async () => {
	const f = fixture();
	const nativeEgress = nativeEgressFixture();
	const receive = createProductionSessionSandboxReceiverV1(
		{ ...f.options, policy: { ...f.options.policy, nativeEgress } },
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	nativeEgress.destinations[0].destination.ip = "1.1.1.1";
	await receive(f.claim, new AbortController().signal);
	const policy = f.resources.get(
		"NetworkPolicy/sandbox-allocation-a",
	) as V1NetworkPolicy;
	expect(JSON.stringify(policy.spec?.egress)).toContain("8.8.8.8/32");
	expect(JSON.stringify(policy.spec?.egress)).not.toContain("1.1.1.1/32");
	const changed = nativeEgressFixture();
	changed.protectedNetworks.platformDatabase = ["10.0.1.0/24"];
	const next = createProductionSessionSandboxReceiverV1(
		{ ...f.options, policy: { ...f.options.policy, nativeEgress: changed } },
		{ serviceToken: sessionSandboxDeploymentTokenFixture },
	);
	await expect(next(f.claim, new AbortController().signal)).rejects.toThrow();
});

it("never provisions a startup shared Consumer snapshot after the Agent is associated (#4157)", async () => {
	const { startPostgresTestDatabase } = await import(
		"../../../packages/platform-store/src/postgres-test.js"
	);
	const { migratePlatformDatabase } = await import(
		"../../../packages/platform-store/src/migrate.js"
	);
	const { PostgresConnectionAssociationSourceV1 } = await import(
		"@agent-infra/platform-store"
	);
	const { createStartupConnectionSelectionGuardV1 } = await import(
		"./connection-registration-bindings.js"
	);
	const { default: postgres } = await import("postgres");
	const database = await startPostgresTestDatabase("connection-delivery");
	const sql = postgres(database.databaseUrl, { max: 1, onnotice: () => {} });
	const source = new PostgresConnectionAssociationSourceV1({
		databaseUrl: database.databaseUrl,
	});
	try {
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		await sql`insert into platform.agents (id) values ('agent-a')`;
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			consumerId: "shared-platform-consumer",
			audience: "connection-api",
			egressProfile: { ref: "egress", revision: "r1" },
		};
		const snapshot = createRuntimeConnectionConsumerSnapshotV1(profile, {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "platform-deployment", revision: "r1" },
		});
		if (!snapshot) throw new Error("Missing approved snapshot");
		// Worker started with the shared selection: every Agent was legacy at startup.
		const guard = createStartupConnectionSelectionGuardV1({ source });
		const receiver = (f: ReturnType<typeof fixture>, current = guard) =>
			createProductionSessionSandboxReceiverV1(
				{
					...f.options,
					policy: {
						...f.options.policy,
						connectionConsumerSnapshot: snapshot,
						connectionInstallationRevision: '["shared","r1"]',
					},
					connectionDeliveryCurrent: current,
				},
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
		const signal = new AbortController().signal;
		const pod = (f: ReturnType<typeof fixture>) =>
			f.client.read<V1Pod>("Pod", f.claim.sandbox.resourceName);

		// Before association the shared Consumer is still delivered.
		const before = fixture();
		const receiveBefore = receiver(before);
		const observed = await receiveBefore(before.claim, signal);
		expect(
			(await pod(before))?.metadata?.annotations?.[
				runtimeConnectionConsumerAnnotation
			],
		).toBe(snapshot);

		// The Owner associates agent-a after Worker start (generation row persists).
		await sql`insert into platform.connection_association_generations(agent_id,last_revision) values ('agent-a',1)`;
		const after = fixture();
		await expect(receiver(after)(after.claim, signal)).rejects.toThrow();
		expect(await pod(after)).toBeNull();
		expect(
			[...after.resources.values()].some((resource) =>
				JSON.stringify(resource).includes("shared-platform-consumer"),
			),
		).toBe(false);

		// Disconnect keeps the generation: the shared Consumer stays closed.
		await sql`update platform.connection_association_generations set last_revision=2`;
		const disconnected = fixture();
		await expect(
			receiver(disconnected)(disconnected.claim, signal),
		).rejects.toThrow();
		expect(await pod(disconnected)).toBeNull();

		// A source error fails closed instead of delivering the startup Consumer.
		const broken = fixture();
		await expect(
			receiver(broken, async () => {
				throw new Error("source down");
			})(broken.claim, signal),
		).rejects.toThrow();
		expect(await pod(broken)).toBeNull();

		// Draining and stopping the earlier Sandbox still runs: stop renders never consult
		// the source, so existing resources can always be removed after association.
		// Re-preparing the same running claim after association is closed too.
		await expect(receiveBefore(before.claim, signal)).rejects.toThrow();
		const stopped = await receiveBefore(
			drainClaim(before, observed),
			signal,
			async () => "committed",
		);
		expect(stopped.status).toBe("stopped");
		expect(await pod(before)).toBeNull();
	} finally {
		await source.close();
		await sql.end();
		await database.stop();
	}
}, 180_000);

it("routes the original Session the production receiver rendered with the install listener (#4199)", async () => {
	const f = fixture("claude");
	const signal = new AbortController().signal;
	let manualSource: "current" | "revoked" | "unavailable" = "current";
	const manualCurrent = vi.fn(async () => {
		if (manualSource === "unavailable") throw new Error("source unavailable");
		return manualSource === "current";
	});
	const manualWorkload = {
		...f.options,
		policy: {
			...f.options.policy,
			connectionConsumerSnapshotsByAgent: {},
			connectionInstallationRevisionsByAgent: {},
		},
		connectionManualCurrent: manualCurrent,
	};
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
	// The Agent has no Connection association; the receiver still renders the
	// empty install receiver for every eligible Claude Session (Spec §13.5.6).
	const receive = createProductionSessionSandboxReceiverV1(f.options, {
		serviceToken: sessionSandboxDeploymentTokenFixture,
		connectionInstallBootstrap: install,
	});
	const observation = await receive(f.claim, signal);
	// The empty listener grants no installation: each route still needs its own current source.
	for (const route of [
		"manual",
		"manual-other",
		"ordinary",
		"ordinary-other",
	]) {
		const otherAutomaticAgent = route.endsWith("-other");
		const manual = fixture("claude");
		const receiveManual = createProductionSessionSandboxReceiverV1(
			{
				...manual.options,
				policy: {
					...manual.options.policy,
					connectionConsumerSnapshotsByAgent: otherAutomaticAgent
						? { "agent-other": null }
						: {},
					connectionInstallationRevisionsByAgent: otherAutomaticAgent
						? { "agent-other": null }
						: {},
				},
				connectionManualCurrent: async (agentId) =>
					route.startsWith("manual") &&
					agentId === manual.claim.sandbox.agentId,
				connectionUnconfiguredCurrent: async (agentId) => {
					if (route.startsWith("manual"))
						throw new Error("Manual source must not depend on an absence read");
					return agentId === manual.claim.sandbox.agentId;
				},
			},
			{
				serviceToken: sessionSandboxDeploymentTokenFixture,
				connectionInstallBootstrap: install,
			},
		);
		await expect(receiveManual(manual.claim, signal)).resolves.toMatchObject({
			status: "observed",
		});
		expect(
			JSON.stringify(
				manual.resources.get(`Pod/${manual.claim.sandbox.resourceName}`),
			),
		).not.toContain("connection-consumer");
	}
	const rejectedManual: {
		policy?: Partial<WorkloadRuntimeOptionsV1["policy"]>;
		current?: NonNullable<WorkloadRuntimeOptionsV1["connectionManualCurrent"]>;
		receiver?: boolean;
	}[] = [
		{ current: async () => false },
		{
			current: async () => {
				throw new Error("current source unavailable");
			},
		},
		{ current: async (agentId) => agentId === "agent-other" },
		{ policy: { connectionConsumerSnapshotsByAgent: { "agent-a": null } } },
		{ policy: { connectionInstallationRevisionsByAgent: { "agent-a": null } } },
		{ policy: { connectionConsumerSnapshot: null } },
		{ policy: { connectionInstallationOAuthPublication: true } },
		{ receiver: false },
	];
	for (const rejected of rejectedManual) {
		const denied = fixture("claude");
		const receiveDenied = createProductionSessionSandboxReceiverV1(
			{
				...denied.options,
				policy: {
					...denied.options.policy,
					connectionConsumerSnapshotsByAgent: {},
					connectionInstallationRevisionsByAgent: {},
					...rejected.policy,
				},
				connectionManualCurrent: rejected.current ?? (async () => true),
				connectionUnconfiguredCurrent: async () => false,
			},
			{
				serviceToken: sessionSandboxDeploymentTokenFixture,
				...(rejected.receiver === false
					? {}
					: { connectionInstallBootstrap: install }),
			},
		);
		await expect(receiveDenied(denied.claim, signal)).rejects.toThrow();
		expect(
			denied.resources.has(`Pod/${denied.claim.sandbox.resourceName}`),
		).toBe(false);
	}
	const service = await f.client.read<V1Service>(
		"Service",
		f.claim.sandbox.resourceName,
	);
	expect(service?.spec?.ports).toEqual([
		expect.objectContaining({ name: "runtime" }),
		{ name: "oauth", port: 9443, targetPort: 9443 },
	]);
	const keys = generateKeyPairSync("ed25519");
	const signing = {
		workerId: "worker-a",
		issuer: "platform",
		keyId: "install-port-test",
		privateKey: keys.privateKey,
	};
	const workload = {
		...manualWorkload,
		policy: {
			...manualWorkload.policy,
			runtimeAuth: {
				workerId: signing.workerId,
				grantIssuer: signing.issuer,
				grantKeyId: signing.keyId,
				grantPublicKey: keys.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				serviceTokenSecret: { name: "transport", key: "token" },
				nativeMetadataWorkerOrigin: "http://platform-worker-native-metadata",
			},
		},
	};
	const request = {
		agentId: f.claim.sandbox.agentId,
		conversationId: f.claim.sandbox.sessionId,
		sessionGeneration: f.claim.sandbox.generation,
		purpose: "control" as const,
		command: "session.status" as const,
		workload: null,
		signal,
		sandboxResource: {
			sandbox: f.claim.sandbox,
			resourceFence: f.claim.resourceFence + 1,
			desiredState: "stopped" as const,
			status: "observed" as const,
			policy: f.claim.policy,
			observation,
			controlSource: {
				sandbox: f.claim.sandbox,
				resourceFence: f.claim.resourceFence,
				policy: f.claim.policy,
				observation,
				deployment: f.claim.deployment,
				modelProjection: f.claim.modelProjection,
			},
		},
	};
	const enabled = createProductionConversationRuntimeResolverV2({
		workload,
		signing,
		serviceToken: sessionSandboxDeploymentTokenFixture,
		connectionInstallBootstrap: install,
	});
	await expect(enabled(request)).resolves.toMatchObject({
		baseUrl: `http://${f.claim.sandbox.resourceName}.${f.claim.policy.namespace}.svc:8080`,
	});
	const manualResolver = createProductionConversationRuntimeResolverV2({
		workload: {
			...workload,
			policy: {
				...workload.policy,
				connectionConsumerSnapshotsByAgent: {},
				connectionInstallationRevisionsByAgent: {},
			},
			connectionManualCurrent: async () => true,
		},
		signing,
		serviceToken: sessionSandboxDeploymentTokenFixture,
		connectionInstallBootstrap: install,
	});
	await expect(manualResolver(request)).resolves.toMatchObject({
		baseUrl: `http://${f.claim.sandbox.resourceName}.${f.claim.policy.namespace}.svc:8080`,
	});
	for (const source of ["current", "revoked", "unavailable"] as const) {
		manualSource = source;
		for (const command of ["session.status", "turn.stop"] as const) {
			const target = await enabled({ ...request, command });
			expect(target.baseUrl).toBe(
				`http://${f.claim.sandbox.resourceName}.${f.claim.policy.namespace}.svc:8080`,
			);
			expect(target.connectionConsumer).toBeUndefined();
		}
	}
	// Connection availability never substitutes for the original resource/fence checks.
	for (const bad of [
		{ agentId: "agent-other" },
		{ conversationId: "conversation-other" },
		{ sessionGeneration: f.claim.sandbox.generation + 1 },
		{
			sandboxResource: {
				...request.sandboxResource,
				resourceFence: f.claim.resourceFence,
			},
		},
		{
			sandboxResource: {
				...request.sandboxResource,
				controlSource: {
					...request.sandboxResource.controlSource,
					observation: {
						...observation,
						resources: observation.resources.map((resource) =>
							resource.kind === "Service"
								? { ...resource, uid: "foreign-uid" }
								: resource,
						),
					},
				},
			},
		},
	]) {
		await expect(enabled({ ...request, ...bad })).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
		});
	}
	// With the install route off the resolver keeps the single-port contract.
	const disabled = createProductionConversationRuntimeResolverV2({
		workload,
		signing,
		serviceToken: sessionSandboxDeploymentTokenFixture,
	});
	await expect(disabled(request)).rejects.toMatchObject({
		code: "RUNTIME_WORKLOAD_UNAVAILABLE",
	});
	for (const source of ["revoked", "unavailable"] as const) {
		manualSource = "current";
		const retained = fixture("claude");
		const receiveRetained = createProductionSessionSandboxReceiverV1(
			{
				...retained.options,
				policy: { ...retained.options.policy, ...f.options.policy },
				connectionManualCurrent: manualCurrent,
			},
			{
				serviceToken: sessionSandboxDeploymentTokenFixture,
				connectionInstallBootstrap: install,
			},
		);
		const ready = await receiveRetained(retained.claim, signal);
		manualSource = source;
		await expect(
			receiveRetained(
				drainClaim(retained, ready),
				signal,
				async () => "committed",
			),
		).resolves.toMatchObject({ status: "stopped" });
		expect(
			retained.resources.has(`Pod/${retained.claim.sandbox.resourceName}`),
		).toBe(false);
	}
});
