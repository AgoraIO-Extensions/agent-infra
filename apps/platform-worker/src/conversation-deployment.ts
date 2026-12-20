import { createPublicKey } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	codexSessionExecutorAttestationV1,
	codexSessionExecutorBindingDigestV1,
	createCodexSessionExecutorBindingV1,
	discoverRuntimeBrowserCapabilityV1,
	registeredSessionPodToken,
	selectProviderDeploymentBinding,
	supportsPaseoSessionBrowser,
} from "@agent-infra/agent-runtime";
import {
	type ApprovedConnectionConsumerTargetV1,
	resolveApprovedConnectionConsumerProfileV1,
} from "@agent-infra/contracts/connection-consumer-profile";
import type { BrowserCapabilityBindingV1 } from "@agent-infra/contracts/runtime";
import {
	type ExecutorInstanceStateV2,
	ExecutorInstanceStateV2Schema,
	RuntimeCapabilitiesV1Schema,
} from "@agent-infra/contracts/runtime";
import {
	type AgentWorkloadDesiredV1,
	type PlatformSecretRecordV1,
	validateAgentWorkloadDesiredV1,
	validatePlatformSecretRecordV1,
} from "@agent-infra/contracts/workload";
import {
	allowsSdkSessionWriteV1,
	consumesMaintenanceViewV1,
	type RuntimeModelProjectionV4,
	runtimeModelInjectionV4,
	type StandardTemplateModelBindingV1,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import type { OperationalEvent } from "@agent-infra/observability";
import type {
	SessionSandboxDeletionProgressV1,
	SessionSandboxResourceIdentityV1,
	SessionSandboxStopReceiptV1,
} from "@agent-infra/platform-core";
import {
	ConversationRuntimeHostError,
	openCodeCompanionResourceProfileRefV1,
	type SessionSandboxObservationV1,
	type SessionSandboxReconciliationClaimV1,
	sessionSandboxFileExchangeTokenV1,
} from "@agent-infra/platform-core";
import {
	type CoreSandboxPodProbeV1,
	verifiedSessionDeploymentV1,
} from "@agent-infra/platform-store";
import type {
	V1Pod,
	V1Secret,
	V1Service,
	V1ServicePort,
} from "@kubernetes/client-node";
import { deniedStandardBrowserRelease } from "./browser-release-admission.js";
import {
	sessionExecutorAttestationSecretKeyV1,
	sessionExecutorBindingSecretKeyV1,
	validateCodexSessionExecutorPolicyV1,
} from "./codex-session-executor.js";
import {
	runtimeConnectionConsumerSnapshotForAgentV1,
	runtimeConnectionInstallationOAuthPublicationForAgentV1,
	runtimeConnectionInstallationRevisionForAgentV1,
	runtimeConnectionUnconfiguredForAgentV1,
} from "./connection-consumer-projection.js";
import type { ConnectionInstallBootstrapDeploymentV1 } from "./connection-install-bootstrap.js";
import { sessionSandboxConnectionInstallTokenV1 } from "./connection-install-readback-server.js";
import {
	type ConnectionManualPublicationV1,
	connectionManualPublicationProofV1,
	withConnectionManualPublicationV1,
} from "./connection-manual-publication.js";
import {
	containerBoundaryAttestationV1,
	sessionScopeAttestationV1,
} from "./container-boundary-attestation.js";
import type { ConversationRuntimeOptionsV2 } from "./conversation-runtime.js";
import {
	createExecutorInstanceControlV2,
	type ExecutorInstanceLedgerV2,
} from "./executor-instance-startup.js";
import { WorkloadKubernetesError } from "./kubernetes-client.js";
import { workloadResourceNameV1 } from "./kubernetes-runtime-adapter.js";
import { skillHubRuntimeBindingV1 } from "./kubernetes-runtime-skill-mount.js";
import { isOpenCodePaseoPodBinding } from "./pi-pod.js";
import { selectSessionOAuthProvisioningV1 } from "./session-oauth-provisioning-selection.js";
import { collectSessionVolumeUsageV1 } from "./session-volume-observation.js";
import {
	bindSessionSandboxCustomSecretMaterializationV1,
	createSessionSandboxWorkloadAdapterV1,
	hasSessionSandboxIdentityV1,
	isNativeMetadataWorkerOriginV1,
	isOwnedCoreSessionPodV1,
	nativeProjectTemplate,
	SessionExecutorStartupExpiredV1,
	type SessionSandboxAllocationV1,
	type SessionSandboxCustomSecretMaterializationV1,
	type SessionSandboxOAuthProvisioningV1,
	type SessionSandboxResourceInputV1,
	type SessionSandboxRuntimeInputV1,
	sessionSandboxContainerBoundaryAttestationSecretKey,
	sessionSandboxFileExchangeSecretKey,
	sessionSandboxIdentityAnnotationsV1,
	sessionSandboxLabelsMatchV1,
	sessionSandboxLabelsV1,
	sessionSandboxRuntimeContainerName,
	sessionSandboxSelectorMatchesV1,
	sessionSandboxServiceTokenV1,
	sessionSandboxSessionScopeAttestationSecretKey,
	sessionSnapshotSecretNameV1,
} from "./session-workload-adapter.js";
import {
	matchesSigCoreSdkTrialBinding,
	runtimeTextOnlyEnv,
	sigCoreSdkTrialImageFromDeployment,
} from "./sig-core-sdk-trial.js";
import {
	readNamedPaseoConfigurationRevisionV1,
	workerTemplateBindingsForAgentV1,
} from "./single-agent-template-binding.js";
import { workloadEgressRulesV1 } from "./workload-network.js";
import {
	createWorkloadRuntimeV1,
	drainCacheableCommands,
	isRetainedSessionCapacityCurrentV1,
	isWorkloadExecutionCapacityCurrentV1,
	originalSessionResourcePolicy,
	resolveWorkloadExecutionCapacityV1,
	type WorkloadRuntimeOptionsV1,
} from "./workload-runtime.js";
import { validateWorkloadRuntimeAuthV1 } from "./workload-runtime-auth.js";
import {
	confirmWorkspaceCheckpointRestoreV1,
	requestWorkspaceCheckpointControlV1,
} from "./workspace-checkpoint-control.js";

function ordinarySessionCapacity(
	workload: WorkloadRuntimeOptionsV1,
	resourceHash: string,
	binding: StandardTemplateModelBindingV1,
) {
	const policy = originalSessionResourcePolicy(workload.policy, resourceHash);
	if (
		!policy ||
		!/^agent-infra-preview-p[2-5]$/u.test(policy.namespace) ||
		binding.paseoStdioCandidate ||
		binding.claudePaseoScope ||
		!workload.templateModelBindings.some((formal) =>
			isDeepStrictEqual(formal, binding),
		)
	)
		return undefined;
	const capacity = resolveWorkloadExecutionCapacityV1(
		{ ...workload, policy },
		binding.imageDigest,
		binding,
	);
	return capacity &&
		allowsSdkSessionWriteV1(
			workload.sdkSessionWriteApprovals,
			binding,
			capacity,
		)
		? capacity
		: undefined;
}

type ConnectionConsumerTargetV1 = ApprovedConnectionConsumerTargetV1;
type ConnectionConsumerRuntimeTargetV1 = ConnectionConsumerTargetV1 & {
	readonly oauthClientId?: string;
};

function approvedConnectionConsumerTarget(
	profile: unknown,
	approval: unknown,
	required = false,
): ConnectionConsumerTargetV1 | undefined {
	const hasProfile = profile !== undefined;
	const hasApproval = approval !== undefined;
	if (!hasProfile && !hasApproval) {
		if (!required) return undefined;
		throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
	}
	if (!hasProfile || !hasApproval)
		throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
	const result = resolveApprovedConnectionConsumerProfileV1(profile, approval);
	if (result.status !== "available")
		throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
	return {
		...result,
		url: result.profile.publicOrigin + result.profile.mcpPath,
	};
}

function missingSessionConnectionSelection(
	policy: WorkloadRuntimeOptionsV1["policy"],
	agentId: string,
) {
	return (
		policy.connectionConsumerSnapshot !== null &&
		policy.connectionInstallationRevision !== null &&
		runtimeConnectionUnconfiguredForAgentV1(
			policy.connectionConsumerSnapshotsByAgent,
			policy.connectionInstallationRevisionsByAgent,
			agentId,
			runtimeConnectionInstallationOAuthPublicationForAgentV1(
				policy.connectionInstallationOAuthPublication,
				policy.connectionInstallationOAuthPublicationsByAgent,
				agentId,
			),
		)
	);
}

async function currentManualEmptyConnection(
	workload: Pick<
		WorkloadRuntimeOptionsV1,
		"policy" | "connectionManualCurrent"
	>,
	agentId: string,
) {
	return (
		missingSessionConnectionSelection(workload.policy, agentId) &&
		(await workload.connectionManualCurrent?.(agentId)) === true
	);
}

async function currentUnconfiguredSessionConnection(
	workload: WorkloadRuntimeOptionsV1,
	agentId: string,
) {
	if (!missingSessionConnectionSelection(workload.policy, agentId))
		return false;
	try {
		return (await workload.connectionUnconfiguredCurrent?.(agentId)) === true;
	} catch {
		throw new WorkloadKubernetesError("unavailable");
	}
}

/** Resolve the immutable target prepared from a deployment-owned profile. */
export function resolveApprovedConnectionConsumerTargetV1(
	profile: unknown,
	approval: unknown,
): ConnectionConsumerTargetV1 | undefined {
	return approvedConnectionConsumerTarget(profile, approval);
}

/**
 * A Session Service routes only its `runtime` port, plus (#4199) the single
 * install listener port the Adapter renders from deployment configuration
 * when the install receiver is enabled (Spec §13.5.6). Any other or extra
 * port, or the install port while the receiver is disabled, is drift.
 */
function sessionServicePortsMatchV1(
	ports: readonly V1ServicePort[] | undefined,
	runtimePort: number,
	installPort: number | undefined,
) {
	const tcp = (protocol: string | undefined) =>
		protocol === undefined || protocol === "TCP";
	const [runtime, install, ...extra] = ports ?? [];
	if (
		runtime?.name !== "runtime" ||
		runtime.port !== runtimePort ||
		runtime.targetPort !== runtimePort ||
		!tcp(runtime.protocol) ||
		extra.length > 0
	)
		return false;
	return (
		install === undefined ||
		(installPort !== undefined &&
			install.name === "oauth" &&
			install.port === installPort &&
			install.targetPort === installPort &&
			tcp(install.protocol))
	);
}

/** Resolve only a currently observed Workload through the existing deployment adapter. */
function usesPaseoSdkRuntime(modelProjection: unknown): boolean {
	if (
		!modelProjection ||
		typeof modelProjection !== "object" ||
		!("schemaVersion" in modelProjection) ||
		modelProjection.schemaVersion !== 4
	)
		return false;
	return (
		validateRuntimeModelProjectionV4(modelProjection).standardTemplateBinding
			.transport === "paseo-sdk-pod"
	);
}

function sdkBrowserTemplate(
	deployment: AgentWorkloadDesiredV1,
	projection: unknown,
) {
	if (!usesPaseoSdkRuntime(projection)) return undefined;
	const modelBinding =
		validateRuntimeModelProjectionV4(projection).standardTemplateBinding;
	const browserDeclaration = deployment.runtimeManifest.capabilities?.browser;
	return supportsPaseoSessionBrowser(modelBinding.driver) && browserDeclaration
		? {
				templateId: modelBinding.templateId,
				imageDigest: deployment.imageDigest,
				modelBinding,
				browserDeclaration,
			}
		: undefined;
}

export function createProductionConversationRuntimeResolverV2(options: {
	readonly workload: WorkloadRuntimeOptionsV1;
	readonly signing: ConversationRuntimeOptionsV2["signing"];
	readonly serviceToken: string;
	readonly withdrawalValidUntil?: number;
	readonly executorDrainStartupTimeoutMs?: number;
	readonly connectionConsumerProfile?: unknown;
	readonly connectionConsumerApproval?: unknown;
	readonly connectionConsumerProfilesByAgent?: Readonly<
		Record<
			string,
			{
				readonly profile: unknown;
				readonly approval: unknown;
				readonly oauthClientBinding?: unknown;
			}
		>
	>;
	readonly requireConnectionConsumerProfile?: boolean;
	/**
	 * #4199: the deployment's install receiver. Eligible Sessions carry its one
	 * listener port on their Service (Spec §13.5.6), so routing accepts exactly
	 * that port and the observed allocation renders the same receiver.
	 */
	readonly connectionInstallBootstrap?: ConnectionInstallBootstrapDeploymentV1;
}): ConversationRuntimeOptionsV2["resolveRuntimeHost"] {
	const { workload, signing, serviceToken } = options;
	const staticProfile = structuredClone(options.connectionConsumerProfile);
	const staticApproval = structuredClone(options.connectionConsumerApproval);
	const perAgentProfiles = options.connectionConsumerProfilesByAgent
		? structuredClone(options.connectionConsumerProfilesByAgent)
		: undefined;
	if (!perAgentProfiles) {
		approvedConnectionConsumerTarget(
			staticProfile,
			staticApproval,
			options.requireConnectionConsumerProfile,
		);
	}
	const connectionConsumerFor = async (
		agentId: string,
		ordinarySession: boolean,
	) => {
		const perAgent = perAgentProfiles?.[agentId];
		const perAgentSnapshots =
			workload.policy?.connectionConsumerSnapshotsByAgent;
		if (
			(perAgentProfiles || perAgentSnapshots) &&
			!perAgent &&
			(perAgentSnapshots === undefined ||
				!Object.hasOwn(perAgentSnapshots, agentId))
		) {
			if (
				!options.requireConnectionConsumerProfile &&
				((options.connectionInstallBootstrap &&
					(await currentManualEmptyConnection(workload, agentId))) ||
					(ordinarySession &&
						(await currentUnconfiguredSessionConnection(workload, agentId))))
			)
				return undefined;
			throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
		}
		let profile = perAgent?.profile;
		let approval = perAgent?.approval;
		if (!perAgent && perAgentSnapshots) {
			try {
				const parsed = JSON.parse(perAgentSnapshots[agentId] ?? "null");
				profile = parsed?.profile;
				approval = parsed?.approval;
			} catch {
				throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
			}
		}
		if (!perAgent && !perAgentSnapshots) {
			profile = staticProfile;
			approval = staticApproval;
		}
		const target = approvedConnectionConsumerTarget(
			profile,
			approval,
			options.requireConnectionConsumerProfile,
		);
		if (perAgent?.oauthClientBinding !== undefined) {
			const binding = perAgent.oauthClientBinding;
			if (
				!binding ||
				typeof binding !== "object" ||
				Array.isArray(binding) ||
				Object.keys(binding).sort().join(",") !==
					"clientId,profileFingerprint,source"
			)
				throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
			const value = binding as Record<string, unknown>;
			const source = value.source;
			if (
				!target ||
				typeof value.clientId !== "string" ||
				value.clientId.length === 0 ||
				value.profileFingerprint !== target.configFingerprint ||
				!source ||
				typeof source !== "object" ||
				Array.isArray(source) ||
				typeof (source as Record<string, unknown>).ref !== "string" ||
				typeof (source as Record<string, unknown>).revision !== "string" ||
				(source as Record<string, unknown>).ref !== target.source.ref ||
				(source as Record<string, unknown>).revision !== target.source.revision
			)
				throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
			return {
				...target,
				oauthClientId: value.clientId,
			} satisfies ConnectionConsumerRuntimeTargetV1;
		}
		return target;
	};
	const auth = workload.policy?.runtimeAuth;
	try {
		if (!auth) throw new Error();
		validateWorkloadRuntimeAuthV1(auth);
		if (
			auth.workerId !== signing.workerId ||
			auth.grantIssuer !== signing.issuer ||
			auth.grantKeyId !== signing.keyId ||
			createPublicKey(signing.privateKey)
				.export({ type: "spki", format: "pem" })
				.toString()
				.trim() !== auth.grantPublicKey.trim() ||
			typeof serviceToken !== "string" ||
			!/^[\x21-\x7e]{1,8192}$/.test(serviceToken)
		)
			throw new Error();
	} catch {
		throw new TypeError(
			"Conversation Runtime deployment authorization is invalid",
		);
	}
	const runtime = createWorkloadRuntimeV1(workload);
	const installPort = options.connectionInstallBootstrap?.port;
	const allocationFor = createSessionSandboxAllocationResolverV1(workload, {
		serviceToken,
		executorDrainStartupTimeoutMs: options.executorDrainStartupTimeoutMs,
		...(options.connectionInstallBootstrap
			? { connectionInstallBootstrap: options.connectionInstallBootstrap }
			: {}),
	});
	const sandboxAdapter = createSessionSandboxWorkloadAdapterV1({
		fetch: workload.fetch,
		client: workload.client,
		...(options.connectionInstallBootstrap
			? { connectionPublicationProofKey: serviceToken }
			: {}),
	});
	const connectionDeliveryConfigured =
		workload.policy.connectionConsumerSnapshot !== undefined ||
		workload.policy.connectionInstallationRevision !== undefined ||
		workload.policy.connectionConsumerSnapshotsByAgent !== undefined ||
		workload.policy.connectionInstallationRevisionsByAgent !== undefined;
	const sessionTransport = (
		name: string,
		namespace: string,
		port: number,
		sandboxId: string,
		nativeCore: boolean,
		podUid: string | undefined,
		registeredUid: string | undefined,
	) => {
		const baseUrl = `http://${name}.${namespace}.svc:${port}`;
		const key = sessionSandboxServiceTokenV1(
			serviceToken,
			namespace,
			sandboxId,
		);
		if (registeredUid !== undefined && registeredUid !== podUid)
			throw new Error("Session target replaced");
		if (nativeCore) throw new Error("Runtime isolation mode is unavailable");
		return {
			baseUrl,
			// 独立 TLS OAuth listener 沿用已受理安装的原授权。
			...(registeredUid ? { oauthServiceToken: key } : {}),
			serviceToken: registeredUid
				? registeredSessionPodToken(key, registeredUid)
				: key,
		};
	};
	async function archiveOwnerEnvironmentNames(
		allocation: SessionSandboxAllocationV1,
		deployment: AgentWorkloadDesiredV1,
		original?: {
			readonly agentId: string;
			readonly revision: number;
			readonly secrets: readonly {
				readonly name: string;
				readonly secretId: string;
				readonly version: number;
				readonly isSet: boolean;
			}[];
		},
	) {
		const custom = allocation.runtime?.custom;
		if (!custom) return undefined;
		const metadata =
			original?.agentId === deployment.agentId &&
			original.revision === deployment.configRevision
				? original.secrets
				: await workload.sessionOwnerSecrets?.archiveConfigurationSecrets?.({
						agentId: deployment.agentId,
						configurationRevision: deployment.configRevision,
					});
		if (!metadata) throw new WorkloadKubernetesError("policy");
		const names = custom.secretRefs.map((ref) => {
			const matches = metadata.filter(
				(secret) =>
					secret.isSet === true &&
					secret.secretId === ref.secretId &&
					secret.version === ref.secretVersion,
			);
			const name = matches[0]?.name;
			if (
				matches.length !== 1 ||
				!name ||
				!ownerSecretNamePattern.test(name) ||
				name.startsWith("AGENT_INFRA_") ||
				sessionPlatformSecretKeys.has(name)
			)
				throw new WorkloadKubernetesError("policy");
			return name;
		});
		if (new Set(names).size !== names.length)
			throw new WorkloadKubernetesError("policy");
		return names.toSorted();
	}

	async function probeOriginalSession(
		input: Parameters<ConversationRuntimeOptionsV2["resolveRuntimeHost"]>[0],
		deployment: ReturnType<typeof validateAgentWorkloadDesiredV1>,
		identity: {
			sandboxId: string;
			resourceFence: number;
			sourceResourceFence: number;
		},
		resources: readonly SessionSandboxResourceIdentityV1[],
		target: { baseUrl: string; serviceToken: string },
	) {
		const pods = resources.filter((resource) => resource.kind === "Pod");
		const pod = pods[0];
		if (pods.length !== 1 || !pod?.uid)
			throw new Error("Missing verified archive Pod");
		if (input.skipControlReadiness !== true) {
			const probe = await workload.probeRuntime({
				agentId: input.agentId,
				workloadRevision: deployment.workloadRevision,
				fence: identity.sourceResourceFence,
				imageDigest: deployment.imageDigest,
				baseUrl: target.baseUrl,
				manifest: deployment.runtimeManifest,
				archiveSession: {
					sandboxId: identity.sandboxId,
					serviceToken: target.serviceToken,
					...(options.withdrawalValidUntil === undefined
						? {}
						: { minimumIssuedAt: options.withdrawalValidUntil }),
				},
				signal: input.signal,
			});
			input.signal.throwIfAborted();
			if (probe.core !== "passed")
				throw new Error("Original Session failed signed readiness");
		}
		return {
			podUid: pod.uid,
			pvcUid:
				resources.find((resource) => resource.kind === "PersistentVolumeClaim")
					?.uid ?? null,
			resourceFence: identity.resourceFence,
			sourceResourceFence: identity.sourceResourceFence,
		};
	}
	return async (input) => {
		try {
			if (
				input.archiveRecovery &&
				(input.purpose !== "control" || !input.conversationId)
			)
				throw new Error("Original Session control route is required");
			const state = input.workload;
			let currentConfigurationRevision: number | undefined;
			const ordinarySession =
				input.purpose === "business" &&
				input.conversationId !== undefined &&
				state?.candidate.configuration.source.kind === "standard" &&
				input.sandboxResource?.status === "ready" &&
				!!input.sandboxResource.policy &&
				input.sandboxResource.policy.podController === undefined &&
				input.sandboxResource.executorInstance === undefined;
			const connectionConsumer =
				input.purpose === "control"
					? undefined
					: await connectionConsumerFor(input.agentId, ordinarySession);
			input.signal.throwIfAborted();
			const controlSource = input.sandboxResource?.controlSource;
			if (
				input.purpose === "control" &&
				input.conversationId &&
				controlSource
			) {
				const sourceDeployment = validateAgentWorkloadDesiredV1(
					controlSource.deployment,
				);
				const service = controlSource.observation?.resources.find(
					(resource) => resource.kind === "Service",
				);
				if (
					sourceDeployment.agentId !== input.agentId ||
					controlSource.sandbox.sessionId !== input.conversationId ||
					controlSource.sandbox.agentId !== input.agentId ||
					controlSource.sandbox.generation !== input.sessionGeneration ||
					controlSource.sandbox.workspaceScope !==
						controlSource.sandbox.sandboxId ||
					!controlSource.policy ||
					controlSource.policy.namespace !== workload.policy.namespace ||
					controlSource.policy.imageDigest !== sourceDeployment.imageDigest ||
					controlSource.policy.configurationRevision !==
						sourceDeployment.configRevision ||
					controlSource.policy.workloadRevision !==
						sourceDeployment.workloadRevision ||
					controlSource.resourceFence >= input.sandboxResource.resourceFence ||
					!service ||
					service.name !== controlSource.sandbox.resourceName ||
					service.namespace !== controlSource.policy.namespace ||
					input.sandboxResource.status === "ready" ||
					input.sandboxResource.desiredState !== "stopped"
				)
					throw new Error();
				const liveService = await workload.client.read<V1Service>(
					"Service",
					service.name,
				);
				input.signal.throwIfAborted();
				const expectedLabels = sessionSandboxLabelsV1(controlSource.sandbox);
				const expectedIdentity = sessionSandboxIdentityAnnotationsV1(
					controlSource.sandbox,
				);
				if (
					workload.client.namespace !== service.namespace ||
					!service.uid ||
					liveService?.metadata?.uid !== service.uid ||
					!liveService.metadata.resourceVersion ||
					liveService.metadata.namespace !== service.namespace ||
					liveService.metadata.name !== service.name ||
					liveService.metadata.deletionTimestamp ||
					liveService.metadata.annotations?.["agent-infra.agora.io/managed"] !==
						"session-sandbox-v1" ||
					liveService.metadata.annotations?.["agent-infra.agora.io/fence"] !==
						String(controlSource.resourceFence) ||
					// 升级前创建的 Service 没有 managed 标签和 selector 项（#2691）。
					!sessionSandboxLabelsMatchV1(
						liveService.metadata?.labels,
						expectedLabels,
					) ||
					!sessionSandboxSelectorMatchesV1(
						liveService.spec?.selector,
						expectedLabels,
					) ||
					Object.entries(expectedIdentity).some(
						([key, value]) =>
							liveService.metadata?.annotations?.[key] !== value,
					) ||
					liveService.spec?.type !== "ClusterIP" ||
					!sessionServicePortsMatchV1(
						liveService.spec.ports,
						sourceDeployment.service.port,
						installPort,
					)
				)
					throw new Error();
				let observedResources = controlSource.observation?.resources;
				if (input.archiveRecovery) {
					if (
						!input.principal ||
						!isDeepStrictEqual(
							input.principal,
							controlSource.sandbox.principal,
						) ||
						!observedResources
					)
						throw new Error("Original Session control identity is unavailable");
					const allocation = await allocationFor(
						controlSource.sandbox,
						controlSource.policy,
						sourceDeployment,
						controlSource.modelProjection,
						"running",
						controlSource.sandbox.generation,
						controlSource.resourceFence,
						false,
						observedResources.find((resource) => resource.kind === "Secret"),
						{
							archiveReadOnly: true,
							maintenanceBinding:
								(await workload.readMaintenanceBinding?.(
									controlSource.sandbox,
								)) ?? null,
						},
						observedResources.find((resource) => resource.kind === "Sandbox"),
					);
					const observed = await sandboxAdapter.observe(
						allocation,
						observedResources,
						"archive-original",
						async (proof) =>
							isDeepStrictEqual(
								proof,
								controlSource.observation?.workspaceCheckpointRestore,
							),
						await archiveOwnerEnvironmentNames(allocation, sourceDeployment),
					);
					input.signal.throwIfAborted();
					if (observed.status !== "ready")
						throw new Error("Original Session resources are unavailable");
					observedResources = observed.resources;
				}
				const target = sessionTransport(
					service.name,
					service.namespace,
					sourceDeployment.service.port,
					controlSource.sandbox.sandboxId,
					!!controlSource.policy.podController &&
						!usesPaseoSdkRuntime(controlSource.modelProjection),
					observedResources?.find((r) => r.kind === "Pod")?.uid,
					input.registeredRuntime?.sessionPodUid,
				);
				return {
					...target,
					...(input.archiveRecovery && observedResources
						? {
								archiveTarget: await probeOriginalSession(
									input,
									sourceDeployment,
									{
										sandboxId: controlSource.sandbox.sandboxId,
										resourceFence: input.sandboxResource.resourceFence,
										sourceResourceFence: controlSource.resourceFence,
									},
									observedResources,
									target,
								),
							}
						: {}),
					workerId: signing.workerId,
					...(sdkBrowserTemplate(
						sourceDeployment,
						controlSource.modelProjection,
					)
						? { sessionBrowserFacts: true as const }
						: {}),
					connectionConsumer,
				};
			}
			const sandboxResourceForDrain = input.sandboxResource;
			const frozen = sandboxResourceForDrain?.retainedPaseoSource;
			const retainedOrdinaryBusiness =
				sandboxResourceForDrain?.retainedOrdinaryBusiness === true;
			const firstSend =
				input.purpose === "business" &&
				["turn.submit", "turn.supplement", "native-capability.invoke"].includes(
					input.command,
				);
			if (
				frozen &&
				!input.archiveRecovery &&
				(input.registeredRuntime || retainedOrdinaryBusiness) &&
				((retainedOrdinaryBusiness && firstSend) ||
					(drainCacheableCommands as ReadonlySet<string>).has(input.command) ||
					input.command === "session.status" ||
					(input.purpose === "control" &&
						(input.command === "turn.stop" ||
							input.command === "generation.cancel")))
			) {
				const deployment = validateAgentWorkloadDesiredV1(frozen.deployment);
				const browser = sdkBrowserTemplate(deployment, frozen.modelProjection);
				const originalBinding = validateRuntimeModelProjectionV4(
					frozen.modelProjection,
				).standardTemplateBinding;
				const originalStdio = originalBinding.paseoStdioCandidate;
				const namedBrowser =
					originalBinding.claudePaseoScope ||
					(originalBinding.driver === "claude" &&
						originalBinding.transport === "paseo-sdk-pod");
				const ordinary = !originalStdio && !namedBrowser;
				const { sandbox, policy, observation, resourceFence } = frozen;
				const needsBusinessAuthority =
					firstSend ||
					(input.purpose === "business" &&
						(input.command === "execution.renew" ||
							input.command === "session.status"));
				const originalCapacity =
					needsBusinessAuthority &&
					ordinary &&
					retainedOrdinaryBusiness &&
					policy
						? ordinarySessionCapacity(
								workload,
								policy.resourceConfigurationHash,
								originalBinding,
							)
						: undefined;
				const currentCapacity = state?.verified?.executionCapacity;
				const currentPolicy =
					currentCapacity &&
					originalSessionResourcePolicy(
						workload.policy,
						currentCapacity.resourceConfigurationHash,
					);
				const selected =
					originalCapacity &&
					state?.verified &&
					validateRuntimeModelProjectionV4(
						state.verified.modelProjection,
						state.verified.configuration,
					).standardTemplateBinding;
				const ordinaryBusiness = Boolean(
					originalCapacity &&
						currentCapacity &&
						currentPolicy &&
						state?.phase === "ready" &&
						state.agentId === input.agentId &&
						state.sourceConfigurationRevision ===
							policy?.configurationRevision &&
						selected?.paseoStdioCandidate &&
						selected.templateId === originalBinding.templateId &&
						selected.driver === originalBinding.driver &&
						selected.imageDigest === originalBinding.imageDigest &&
						originalCapacity.maximumConcurrentExecutions >=
							currentCapacity.maximumConcurrentExecutions &&
						isWorkloadExecutionCapacityCurrentV1(
							{ ...workload, policy: currentPolicy },
							state,
							await readNamedPaseoConfigurationRevisionV1(
								workload,
								input.agentId,
							),
						) &&
						(await runtime.observeForDrain(
							state,
							undefined,
							firstSend ? input.registeredRuntime?.hostPodUid : undefined,
						)) === "healthy",
				);
				if (firstSend && !ordinaryBusiness)
					throw new ConversationRuntimeHostError(
						"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
						true,
						{ notSent: true },
					);
				if (
					!policy ||
					!observation ||
					!isDeepStrictEqual(
						originalStdio,
						sandboxResourceForDrain.paseoStdioCandidate,
					) ||
					sandbox.agentId !== input.agentId ||
					sandbox.sessionId !== input.conversationId ||
					sandbox.generation !== input.sessionGeneration ||
					sandbox.workspaceScope !== sandbox.sandboxId ||
					!isDeepStrictEqual(input.principal, sandbox.principal) ||
					!isDeepStrictEqual(sandbox, sandboxResourceForDrain.sandbox) ||
					!isDeepStrictEqual(policy, sandboxResourceForDrain.policy) ||
					!isDeepStrictEqual(
						observation,
						sandboxResourceForDrain.observation,
					) ||
					resourceFence !== sandboxResourceForDrain.resourceFence ||
					policy.namespace !== workload.policy.namespace ||
					policy.imageDigest !== deployment.imageDigest ||
					policy.configurationRevision !== deployment.configRevision ||
					policy.workloadRevision !== deployment.workloadRevision ||
					observation.status !== "ready"
				)
					throw new Error("Original Paseo Session is unavailable");
				const currentCandidateDeadline = async () => {
					const currentConfigurationRevision =
						await readNamedPaseoConfigurationRevisionV1(
							workload,
							sandbox.agentId,
						);
					const active =
						workload.paseoStdioCandidate ?? workload.claudePaseoCandidate;
					const original =
						originalStdio ?? browser?.modelBinding.claudePaseoScope;
					if (
						!original ||
						original.validUntil <= Date.now() ||
						active?.target.agentId !== sandbox.agentId ||
						active.target.configurationRevision !==
							currentConfigurationRevision ||
						active.scope.validUntil <= Date.now() ||
						sandbox.principal.kind !== "user" ||
						!active.scope.userIds.includes(sandbox.principal.id) ||
						!workerTemplateBindingsForAgentV1(
							workload,
							sandbox.agentId,
							currentConfigurationRevision,
						).some((binding) => isDeepStrictEqual(binding, originalBinding))
					)
						return undefined;
					if (originalStdio && !input.candidateBusinessDecision)
						return undefined;
					if (originalStdio && originalBinding.driver !== "claude")
						return original.validUntil;
					if (!browser) return undefined;
					const binding = {
						agentId: sandbox.agentId,
						sessionId: sandbox.sessionId,
						sessionGeneration: sandbox.generation,
						resourceFence,
						workloadRevision: deployment.workloadRevision,
						imageDigest: deployment.imageDigest,
						configurationRevision: deployment.configRevision,
						currentConfigurationRevision,
					};
					const release = await workload.readStandardBrowserRelease?.(
						browser,
						sandbox.principal.id,
						binding,
					);
					if (
						!release ||
						release.candidateUserId !== sandbox.principal.id ||
						release.validUntil <= Date.now() ||
						release.validUntil > original.validUntil
					)
						return undefined;
					return release.validUntil;
				};
				const renew = input.command === "execution.renew";
				const businessStatus =
					input.command === "session.status" &&
					input.purpose === "business" &&
					(!workload.holdCandidateDecision ||
						input.candidateBusinessDecision === true);
				const businessRenewalValidUntil =
					!ordinary && (renew || businessStatus)
						? await currentCandidateDeadline()
						: undefined;
				if (
					renew &&
					(ordinary
						? !ordinaryBusiness
						: businessRenewalValidUntil === undefined)
				)
					throw new ConversationRuntimeHostError(
						"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
						true,
					);

				const pod = observation.resources.find(
					(resource) => resource.kind === "Pod",
				);
				const service = observation.resources.find(
					(resource) => resource.kind === "Service",
				);
				if (
					!pod?.uid ||
					(input.registeredRuntime &&
						pod.uid !== input.registeredRuntime.sessionPodUid) ||
					pod.namespace !== policy.namespace ||
					pod.name !== sandbox.resourceName ||
					!service?.uid ||
					service.name !== sandbox.resourceName ||
					service.namespace !== policy.namespace
				)
					throw new Error("Original Paseo resources changed");
				const allocation = await allocationFor(
					sandbox,
					policy,
					deployment,
					frozen.modelProjection,
					"running",
					sandbox.generation,
					resourceFence,
					false,
					observation.resources.find((resource) => resource.kind === "Secret"),
					{
						retainedPaseo: true,
						maintenanceBinding:
							(await workload.readMaintenanceBinding?.(sandbox)) ?? null,
					},
					observation.resources.find((resource) => resource.kind === "Sandbox"),
				);
				const observed = await sandboxAdapter.observe(
					allocation,
					observation.resources,
					"business",
					async (proof) =>
						isDeepStrictEqual(proof, observation.workspaceCheckpointRestore),
				);
				input.signal.throwIfAborted();
				if (observed.status !== "ready")
					throw new Error("Original Paseo Session is unavailable");
				const target = sessionTransport(
					service.name,
					service.namespace,
					deployment.service.port,
					sandbox.sandboxId,
					!!policy.podController &&
						!usesPaseoSdkRuntime(frozen.modelProjection),
					pod.uid,
					input.registeredRuntime?.sessionPodUid,
				);
				await probeOriginalSession(
					input,
					deployment,
					{
						sandboxId: sandbox.sandboxId,
						resourceFence,
						sourceResourceFence: resourceFence,
					},
					observed.resources,
					target,
				);
				return {
					...target,
					workerId: signing.workerId,
					retainedRuntimeRoute: true as const,
					...(browser && { sessionBrowserFacts: true as const }),
					...(businessRenewalValidUntil === undefined
						? {}
						: { businessRenewalValidUntil }),
					...(input.command === "session.status" &&
					(ordinary
						? !ordinaryBusiness
						: businessRenewalValidUntil === undefined)
						? { originalStatusOnly: true as const }
						: {}),
					connectionConsumer,
				};
			}
			if (
				!state ||
				state.agentId !== input.agentId ||
				!state.identity ||
				(input.purpose === "business" &&
					(state.phase !== "ready" ||
						(workload.policy.sigCoreSdkTrialImage &&
							(!input.conversationId ||
								input.sandboxResource?.policy?.podController !==
									"sig-core-v1.0.12"))))
			)
				throw new Error();
			const deployment = validateAgentWorkloadDesiredV1(
				input.purpose === "control"
					? state.verified?.deployment
					: state.candidate.deployment,
			);
			const modelProjection =
				input.purpose === "business"
					? state.candidate.modelProjection
					: state.verified?.modelProjection;
			const sessionBrowser = sdkBrowserTemplate(deployment, modelProjection);
			const namedClaudeStdio =
				input.sandboxResource?.paseoStdioCandidate?.provider === "claude";
			if (namedClaudeStdio && firstSend && !sessionBrowser)
				throw new ConversationRuntimeHostError(
					"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
					true,
					{ notSent: true },
				);
			if (input.purpose === "business") {
				const active = workload.paseoStdioCandidate;
				const projection =
					modelProjection &&
					(modelProjection as { schemaVersion?: unknown }).schemaVersion === 4
						? validateRuntimeModelProjectionV4(modelProjection)
						: undefined;
				const frozen = projection?.standardTemplateBinding.paseoStdioCandidate;
				if (frozen || input.sandboxResource?.paseoStdioCandidate) {
					currentConfigurationRevision =
						await readNamedPaseoConfigurationRevisionV1(
							workload,
							input.agentId,
						);
					if (
						!frozen ||
						!isDeepStrictEqual(
							frozen,
							input.sandboxResource?.paseoStdioCandidate,
						) ||
						!active ||
						input.candidateBusinessDecision !== true ||
						input.principal?.kind !== "user" ||
						!active.scope.userIds.includes(input.principal.id) ||
						input.sandboxResource?.policy?.configurationRevision !==
							active.target.runtimeRevision ||
						!workerTemplateBindingsForAgentV1(
							workload,
							input.agentId,
							currentConfigurationRevision,
						).some((binding) =>
							isDeepStrictEqual(binding, projection?.standardTemplateBinding),
						)
					)
						throw new ConversationRuntimeHostError(
							"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
							true,
							{ notSent: true },
						);
				}
			}

			if (
				input.command === "execution.renew" &&
				(sessionBrowser?.modelBinding.claudePaseoScope ||
					input.sandboxResource?.paseoStdioCandidate?.provider === "claude")
			)
				throw new ConversationRuntimeHostError(
					"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
					true,
				);

			if (
				deployment.agentId !== input.agentId ||
				deployment.runtimeManifest.interactionMode !== "platform-adapter"
			)
				throw new Error();
			let sessionBrowserBinding:
				| (BrowserCapabilityBindingV1 & { sessionUserId?: string })
				| undefined;
			const sessionResourcePolicy =
				input.conversationId && input.sandboxResource?.policy
					? originalSessionResourcePolicy(
							workload.policy,
							input.sandboxResource.policy.resourceConfigurationHash,
						)
					: undefined;
			if (input.purpose === "business" && input.conversationId) {
				const sandboxResource = input.sandboxResource;
				if (
					sandboxResource?.status !== "ready" ||
					sandboxResource.desiredState !== "running" ||
					!sandboxResource.policy ||
					sandboxResource.sandbox.sessionId !== input.conversationId ||
					sandboxResource.sandbox.agentId !== input.agentId ||
					sandboxResource.sandbox.generation !== input.sessionGeneration ||
					sandboxResource.sandbox.workspaceScope !==
						sandboxResource.sandbox.sandboxId ||
					sandboxResource.policy.imageDigest !== deployment.imageDigest ||
					sandboxResource.policy.configurationRevision !==
						state.sourceConfigurationRevision ||
					sandboxResource.policy.workloadRevision !==
						deployment.workloadRevision ||
					!sessionResourcePolicy
				)
					throw new Error();
				sessionBrowserBinding = {
					...(sandboxResource.sandbox.principal.kind === "user"
						? { sessionUserId: sandboxResource.sandbox.principal.id }
						: {}),
					agentId: input.agentId,
					sessionId: input.conversationId,
					sessionGeneration: sandboxResource.sandbox.generation,
					resourceFence: sandboxResource.resourceFence,
					workloadRevision: deployment.workloadRevision,
					imageDigest: deployment.imageDigest,
				};
				if (
					sessionBrowser?.modelBinding.driver === "claude" &&
					[
						"turn.submit",
						"turn.supplement",
						"native-capability.invoke",
					].includes(input.command) &&
					!workload.templateModelBindings.some((binding) =>
						isDeepStrictEqual(binding, sessionBrowser.modelBinding),
					)
				) {
					const scope = workload.claudePaseoCandidate;
					currentConfigurationRevision =
						await readNamedPaseoConfigurationRevisionV1(
							workload,
							input.agentId,
						);
					if (
						scope?.target.agentId !== input.agentId ||
						scope.scope.validUntil <= Date.now() ||
						scope.target.configurationRevision !==
							currentConfigurationRevision ||
						!scope.scope.userIds.includes(
							sessionBrowserBinding.sessionUserId ?? "",
						) ||
						!workerTemplateBindingsForAgentV1(
							workload,
							input.agentId,
							currentConfigurationRevision,
						).some((binding) =>
							isDeepStrictEqual(binding, sessionBrowser.modelBinding),
						)
					)
						throw new Error();
				}
			}
			// observe checks actual ownership, UID/generation, Pod/spec/Secret/network
			// drift and health; the final control resolution adds signed Runtime readiness.
			// 排空路径（business purpose + events.persist/events.ack/execution.renew）
			// 与同一次准备内的前置解析复用最近一次通过的签名 readiness，仅核对 K8s 路由与
			// Pod 就绪；提交等命令和 control 用途的发送前最后一次解析做完整签名探测。
			const isDrainPath =
				input.purpose === "business" &&
				((drainCacheableCommands as ReadonlySet<string>).has(input.command) ||
					// 同一次准备内的前置解析；发送前最后一次解析仍做完整探测（#2134）。
					input.reuseSignedReadiness === true);
			// 只有新业务需要当前登记的 Workload Pod。已受理任务排空、控制仍绑定原 Session Pod。
			const expectedHostPod = [
				"turn.submit",
				"turn.supplement",
				"native-capability.invoke",
			].includes(input.command)
				? input.registeredRuntime?.hostPodUid
				: undefined;
			const health = await (input.archiveRecovery
				? runtime.observeVerifiedArchiveRoute(state)
				: input.purpose === "control"
					? input.skipControlReadiness === true
						? runtime.observeVerifiedControlRoute(state)
						: runtime.observeVerifiedControl(state)
					: isDrainPath
						? runtime.observeForDrain(
								state,
								sessionBrowserBinding,
								expectedHostPod,
							)
						: sessionBrowserBinding
							? runtime.observeSession(
									state,
									sessionBrowserBinding,
									expectedHostPod,
								)
							: runtime.observe(state));
			if (health !== "healthy") throw new Error();
			if (input.purpose === "business" && input.command === "turn.submit") {
				const capacity = state.verified?.executionCapacity;
				const agentPolicy =
					capacity &&
					originalSessionResourcePolicy(
						workload.policy,
						capacity.resourceConfigurationHash,
					);
				if (
					!agentPolicy ||
					!isWorkloadExecutionCapacityCurrentV1(
						{ ...workload, policy: agentPolicy },
						state,
						currentConfigurationRevision ??
							(await readNamedPaseoConfigurationRevisionV1(
								workload,
								input.agentId,
							)),
					)
				)
					throw new Error();
				// Admission reserves against the verified Agent's limit. A retained Session
				// on the other compute must still have an approval covering that many slots.
				const sessionHash =
					input.sandboxResource?.policy?.resourceConfigurationHash;
				if (
					sessionHash &&
					sessionHash !== capacity.resourceConfigurationHash &&
					!isRetainedSessionCapacityCurrentV1(workload, sessionHash, capacity)
				)
					throw new Error();
			}
			// Session runtime routing consumes the Store's locked, ready resource
			// receipt. This resolver never mutates Kubernetes or trusts request fields.
			const sandboxResource = input.sandboxResource;
			if (input.conversationId) {
				const service = sandboxResource?.observation?.resources.find(
					(resource) => resource.kind === "Service",
				);
				if (
					sandboxResource?.status !== "ready" ||
					sandboxResource.desiredState !== "running" ||
					sandboxResource.sandbox.sessionId !== input.conversationId ||
					sandboxResource.sandbox.agentId !== input.agentId ||
					sandboxResource.sandbox.generation !== input.sessionGeneration ||
					sandboxResource.sandbox.workspaceScope !==
						sandboxResource.sandbox.sandboxId ||
					!service ||
					service.name !== sandboxResource.sandbox.resourceName ||
					service.namespace !== workload.policy.namespace ||
					!sandboxResource.policy ||
					sandboxResource.policy.imageDigest !== deployment.imageDigest ||
					sandboxResource.policy.configurationRevision !==
						state.sourceConfigurationRevision ||
					// The verified Workload revision, not the lifecycle revision (#1480).
					sandboxResource.policy.workloadRevision !==
						deployment.workloadRevision ||
					!sessionResourcePolicy
				)
					throw new Error();
				const liveService = await workload.client.read<V1Service>(
					"Service",
					service.name,
				);
				input.signal.throwIfAborted();
				const expectedLabels = sessionSandboxLabelsV1(sandboxResource.sandbox);
				const expectedIdentity = sessionSandboxIdentityAnnotationsV1(
					sandboxResource.sandbox,
				);
				if (
					!service.uid ||
					liveService?.metadata?.uid !== service.uid ||
					!liveService.metadata.resourceVersion ||
					liveService.metadata.deletionTimestamp ||
					liveService.metadata.namespace !== service.namespace ||
					liveService.metadata.name !== service.name ||
					liveService.metadata.annotations?.["agent-infra.agora.io/managed"] !==
						"session-sandbox-v1" ||
					liveService.metadata.annotations?.["agent-infra.agora.io/fence"] !==
						String(sandboxResource.resourceFence) ||
					// 升级前创建的 Service 没有 managed 标签和 selector 项（#2691）。
					!sessionSandboxLabelsMatchV1(
						liveService.metadata?.labels,
						expectedLabels,
					) ||
					!sessionSandboxSelectorMatchesV1(
						liveService.spec?.selector,
						expectedLabels,
					) ||
					Object.entries(expectedIdentity).some(
						([key, value]) =>
							liveService.metadata?.annotations?.[key] !== value,
					) ||
					liveService.spec?.type !== "ClusterIP" ||
					!sessionServicePortsMatchV1(
						liveService.spec.ports,
						deployment.service.port,
						installPort,
					) ||
					liveService.spec.externalIPs?.length ||
					liveService.spec.externalName
				)
					throw new Error();
				let observedResources = sandboxResource.observation?.resources;
				const requireSandboxObservation =
					input.purpose === "control" &&
					(input.requireSandboxObservation === true ||
						input.archiveRecovery === true);
				const maintenanceBinding =
					input.purpose === "business" || requireSandboxObservation
						? ((await workload.readMaintenanceBinding?.(
								sandboxResource.sandbox,
							)) ?? null)
						: null;
				if (
					(input.purpose === "business" &&
						(maintenanceBinding ||
							connectionDeliveryConfigured ||
							sessionBrowser ||
							sandboxResource.policy.podController !== undefined ||
							sandboxResource.executorInstance !== undefined)) ||
					requireSandboxObservation
				) {
					// Both principal facts come from the server's original execution/Store.
					if (
						!input.principal ||
						input.principal.kind !== sandboxResource.sandbox.principal.kind ||
						input.principal.id !== sandboxResource.sandbox.principal.id
					)
						throw new Error();
					// A ready Store receipt does not attest today's Session Pod delivery.
					const resources = sandboxResource.observation?.resources;
					const pods = resources?.filter((resource) => resource.kind === "Pod");
					const pod = pods?.[0];
					if (
						pods?.length !== 1 ||
						!pod?.uid ||
						pod.namespace !== workload.policy.namespace ||
						pod.name !== sandboxResource.sandbox.resourceName
					)
						throw new Error();
					const sessionVersion = requireSandboxObservation
						? state.verified
						: state.candidate;
					const sessionDeployment = verifiedSessionDeploymentV1(sessionVersion);
					let observedAllocation = await allocationFor(
						sandboxResource.sandbox,
						sandboxResource.policy,
						sessionDeployment,
						sessionVersion?.modelProjection,
						"running",
						sandboxResource.sandbox.generation,
						sandboxResource.resourceFence,
						true,
						// The recorded Session Secret is re-checked by identity (#3938).
						resources?.find((resource) => resource.kind === "Secret"),
						{
							maintenanceBinding,
							...(input.archiveRecovery
								? { archiveReadOnly: true as const }
								: {}),
						},
						resources?.find((resource) => resource.kind === "Sandbox"),
					);
					if (sandboxResource.executorInstance) {
						const instance = sandboxResource.executorInstance;
						if (
							instance.phase !== "adopted" ||
							!instance.adoption ||
							instance.cleanup !== "absent"
						)
							throw new Error();
						if (
							input.purpose === "business" &&
							[
								"turn.submit",
								"turn.supplement",
								"native-capability.invoke",
							].includes(input.command) &&
							!workload.policy.executorInstanceStartupApprovals?.some(
								(x) =>
									x.schemaVersion === 2 &&
									x.imageDigest.endsWith(`@${deployment.imageDigest}`) &&
									x.verificationRef,
							)
						)
							throw new Error();
						observedAllocation = {
							...observedAllocation,
							executorDrainIdentity: true,
							executorStartupDeadline: instance.expiresAt,
							executorInstance: instance,
						};
					}
					const observed = await sandboxAdapter.observe(
						observedAllocation,
						resources,
						input.archiveRecovery
							? "archive-original"
							: input.recoverPreRegistrationPod
								? "recover-original"
								: "business",
						async (proof) =>
							isDeepStrictEqual(
								proof,
								sandboxResource.observation?.workspaceCheckpointRestore,
							),
						input.archiveRecovery
							? await archiveOwnerEnvironmentNames(
									observedAllocation,
									sessionDeployment,
									sessionVersion?.configuration,
								)
							: undefined,
					);
					input.signal.throwIfAborted();
					if (observed.status !== "ready") throw new Error();
					if (input.archiveRecovery) observedResources = observed.resources;
				}
				const target = sessionTransport(
					service.name,
					service.namespace,
					deployment.service.port,
					sandboxResource.sandbox.sandboxId,
					!!sandboxResource.policy.podController &&
						!usesPaseoSdkRuntime(
							input.purpose === "control"
								? state.verified?.modelProjection
								: state.candidate.modelProjection,
						),
					observedResources?.find((r) => r.kind === "Pod")?.uid,
					input.registeredRuntime?.sessionPodUid,
				);
				if (
					sessionBrowser &&
					input.purpose === "business" &&
					sessionBrowserBinding &&
					(input.command === "turn.submit" ||
						(namedClaudeStdio && firstSend)) &&
					input.reuseSignedReadiness !== true
				) {
					const { sessionUserId, ...binding } = sessionBrowserBinding;
					const browserRelease =
						state.candidate.configuration.source.kind === "standard" &&
						workload.readStandardBrowserRelease
							? await workload.readStandardBrowserRelease(
									sessionBrowser,
									sessionUserId,
									{
										...binding,
										configurationRevision: deployment.configRevision,
										currentConfigurationRevision,
									},
								)
							: deniedStandardBrowserRelease;
					if (
						namedClaudeStdio &&
						(!sessionUserId ||
							!("candidateUserId" in browserRelease) ||
							browserRelease.candidateUserId !== sessionUserId ||
							browserRelease.validUntil <= Date.now() ||
							browserRelease.validUntil >
								(input.sandboxResource?.paseoStdioCandidate?.validUntil ?? 0))
					)
						throw new ConversationRuntimeHostError(
							"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
							true,
							{ notSent: true },
						);
					const probe = await workload.probeRuntime({
						agentId: input.agentId,
						workloadRevision: deployment.workloadRevision,
						fence: sandboxResource.resourceFence,
						imageDigest: deployment.imageDigest,
						baseUrl: target.baseUrl,
						manifest: deployment.runtimeManifest,
						sessionSandboxId: sandboxResource.sandbox.sandboxId,
						registeredSessionPodUid: input.registeredRuntime?.sessionPodUid,
						browserBinding: binding,
						browserRelease,
						candidateReadinessDecision: input.candidateReadinessDecision,
						signal: input.signal,
					});
					if (namedClaudeStdio && browserRelease.validUntil <= Date.now())
						throw new ConversationRuntimeHostError(
							"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
							true,
							{ notSent: true },
						);
					if (probe.core !== "passed") throw new Error();
					const evidence = RuntimeCapabilitiesV1Schema.parse(
						probe.capabilities,
					).browser;
					// Validate the returned probe. The Host enforces release expiry at dispatch,
					// including when it expires in transit while the text runtime stays ready.
					if (evidence) {
						const capability = discoverRuntimeBrowserCapabilityV1(
							{ schemaVersion: 1 },
							{
								declaration: sessionBrowser.browserDeclaration,
								manifestDigest: deployment.imageDigest,
								probe: evidence,
							},
						);
						if (
							!isDeepStrictEqual(evidence.binding, binding) ||
							!("operations" in capability) ||
							capability.provenance.imageDigest !== deployment.imageDigest ||
							!(["navigate", "observe", "interact"] as const).some((op) =>
								capability.operations.includes(op),
							)
						)
							throw new Error();
					}
				}
				return {
					...target,
					...(input.archiveRecovery && observedResources
						? {
								archiveTarget: await probeOriginalSession(
									input,
									deployment,
									{
										sandboxId: sandboxResource.sandbox.sandboxId,
										resourceFence: sandboxResource.resourceFence,
										sourceResourceFence: sandboxResource.resourceFence,
									},
									observedResources,
									target,
								),
							}
						: {}),
					...(sessionBrowser ? { sessionBrowserFacts: true as const } : {}),
					...(input.command === "session.status" &&
						input.sandboxResource?.paseoStdioCandidate?.provider ===
							"claude" && { originalStatusOnly: true as const }),
					workerId: signing.workerId,
					connectionConsumer,
				};
			}
			input.signal.throwIfAborted();
			const service = `${workloadResourceNameV1(input.agentId)}${input.purpose === "control" ? "-probe" : ""}`;
			return {
				baseUrl: `http://${service}.${workload.policy.namespace}.svc:${deployment.service.port}`,
				serviceToken,
				workerId: signing.workerId,
				connectionConsumer,
			};
		} catch (error) {
			input.signal.throwIfAborted();
			if (
				error instanceof ConversationRuntimeHostError &&
				error.code === "RUNTIME_CANDIDATE_RENEWAL_REVOKED"
			)
				throw error;
			throw new ConversationRuntimeHostError(
				"RUNTIME_WORKLOAD_UNAVAILABLE",
				true,
			);
		}
	};
}

/** Picks the deployment-approved egress fields; other policy fields never widen it. */
function sessionSandboxEgressPolicyV1(
	policy: WorkloadRuntimeOptionsV1["policy"],
	standard: boolean,
	browserSession: boolean,
	snapshotEnabled = false,
): SessionSandboxAllocationV1["egress"] {
	return {
		...(standard &&
		policy.nativeEgress &&
		(policy.nativeEgress.mode !== "public-web" || browserSession)
			? { nativeEgress: policy.nativeEgress }
			: {}),
		...(policy.modelEgress ? { modelEgress: policy.modelEgress } : {}),
		...(policy.connectionEgress
			? { connectionEgress: policy.connectionEgress }
			: {}),
		...(policy.nativeMetadataWorkerEgress
			? { nativeMetadataWorkerEgress: policy.nativeMetadataWorkerEgress }
			: {}),
		// #3289：与 Agent Workload 同一条部署声明；只在配置了文件交换 origin 时存在。
		...(policy.fileExchangeEgress
			? { fileExchangeEgress: policy.fileExchangeEgress }
			: {}),
		...(policy.workspaceSnapshotEgress && snapshotEnabled
			? { workspaceSnapshotEgress: policy.workspaceSnapshotEgress }
			: {}),
		...(policy.dnsEgress ? { dnsEgress: policy.dnsEgress } : {}),
	};
}

/** Shared immutable resource inputs for real Sessions and unclaimed reserves. */
export function createSessionSandboxResourceInputResolverV1(
	workload: Pick<
		WorkloadRuntimeOptionsV1,
		| "policy"
		| "templateModelBindings"
		| "singleAgentTemplateRelease"
		| "claudePaseoCandidate"
		| "paseoStdioCandidate"
		| "committedTemplateReleases"
		| "maintenanceViews"
	>,
	options: {
		readonly serviceToken: string;
		readonly oauthProvisioning?: SessionSandboxOAuthProvisioningV1;
		readonly connectionInstallBootstrap?: ConnectionInstallBootstrapDeploymentV1;
		readonly executorDrainStartupTimeoutMs?: number;
	},
) {
	const trialImage = sigCoreSdkTrialImageFromDeployment(
		workload.policy.sigCoreSdkTrialImage,
		workload.policy.namespace,
	);
	const egressPolicy = structuredClone(workload.policy);
	const install = options.connectionInstallBootstrap;
	if (workload.policy.codexSessionExecutor !== undefined)
		validateCodexSessionExecutorPolicyV1(workload.policy.codexSessionExecutor);
	workloadEgressRulesV1(egressPolicy);
	const connection = structuredClone({
		snapshot: workload.policy.connectionConsumerSnapshot,
		snapshotsByAgent: workload.policy.connectionConsumerSnapshotsByAgent,
		revision: workload.policy.connectionInstallationRevision,
		revisionsByAgent: workload.policy.connectionInstallationRevisionsByAgent,
		publication: workload.policy.connectionInstallationOAuthPublication,
		publicationsByAgent:
			workload.policy.connectionInstallationOAuthPublicationsByAgent,
	});
	/**
	 * Session Runtime inputs come only from the Store-verified V4 projection and
	 * the Worker's runtime auth (#1466). Anything else fails before any write.
	 */
	const runtimeFor = (
		binding: Omit<
			SessionSandboxReconciliationClaimV1["sandbox"],
			"principal" | "channelId"
		>,
		policy: SessionSandboxReconciliationClaimV1["policy"],
		deployment: AgentWorkloadDesiredV1,
		modelProjection: unknown,
		requireCurrentTemplateTrust: boolean,
		generation: number,
		resourceFence: number,
		trustedBindings: readonly StandardTemplateModelBindingV1[],
	): SessionSandboxRuntimeInputV1 | null => {
		const auth = workload.policy.runtimeAuth;
		// #3276：文件交换 origin 与 Agent Workload 同源（policy.runtimeAuth，已合并固定环境的
		// PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN）。Sandbox 不拿部署 token，只拿按本分配
		// （namespace、Sandbox、代次、resourceFence）派生的值；未配置 origin 时不注入。
		const fileExchange = () => {
			if (auth?.fileExchangeOrigin === undefined) return {};
			try {
				return {
					fileExchange: {
						origin: auth.fileExchangeOrigin,
						serviceToken: sessionSandboxFileExchangeTokenV1(
							options.serviceToken,
							{
								namespace: policy.namespace,
								sandboxId: binding.sandboxId,
								generation,
								resourceFence,
							},
						),
					},
				};
			} catch {
				throw new WorkloadKubernetesError("policy");
			}
		};
		// Custom platform-adapter runtimes deliberately have no standard V4 model
		// projection. Their Owner secrets are copied by the Session adapter into a
		// Session-specific Secret; the claim carries references only.
		if (
			!modelProjection &&
			deployment.runtimeManifest.interactionMode === "platform-adapter" &&
			deployment.secretRefs.length > 0 &&
			deployment.secretRefs.every(
				(ref) =>
					ref.ownerType === "agent-owner" && ref.agentId === deployment.agentId,
			)
		) {
			if (
				!auth ||
				deployment.agentId !== binding.agentId ||
				(workload.policy.nativeMetadataWorkerEgress !== undefined &&
					!isNativeMetadataWorkerOriginV1(auth.nativeMetadataWorkerOrigin)) ||
				!deployment.secretRefs.length
			)
				throw new WorkloadKubernetesError("policy");
			validateWorkloadRuntimeAuthV1(auth);
			return {
				driver: "acp",
				modelConfiguration: "",
				workerId: auth.workerId,
				grantKeyId: auth.grantKeyId,
				grantPublicKey: auth.grantPublicKey,
				grantIssuer: auth.grantIssuer,
				nativeMetadataWorkerOrigin: auth.nativeMetadataWorkerOrigin,
				serviceToken: sessionSandboxServiceTokenV1(
					options.serviceToken,
					policy.namespace,
					binding.sandboxId,
				),
				...fileExchange(),
				custom: { secretRefs: deployment.secretRefs },
			};
		}
		let projection: RuntimeModelProjectionV4;
		try {
			if (
				!auth ||
				!modelProjection ||
				typeof modelProjection !== "object" ||
				(modelProjection as { schemaVersion?: unknown }).schemaVersion !== 4
			)
				throw new Error();
			validateWorkloadRuntimeAuthV1(auth);
			projection = validateRuntimeModelProjectionV4(modelProjection);
		} catch {
			// 排空（drain）路径不要求当前模板信任，且原 payload 未保存 modelProjection
			// （旧 payload 形状）时，返回 null runtime；adapter 的 cleanup/observe
			// 在 stopped 状态下不依赖 runtime 字段，可按标签与 UID 完成资源删除。
			// 工程 Spec §10.1.1：模板撤销不得阻断已获管理授权的原资源回收。
			if (!requireCurrentTemplateTrust && !modelProjection) return null;
			throw new WorkloadKubernetesError("policy");
		}
		const templateBinding = projection.standardTemplateBinding;
		const weightedCompanion =
			deployment.resourceProfileRef ===
			openCodeCompanionResourceProfileRefV1(workload.policy.resourceProfileRef);
		if (
			!auth ||
			projection.agentId !== deployment.agentId ||
			projection.agentId !== binding.agentId ||
			projection.configurationRevision !== deployment.configRevision ||
			templateBinding.imageDigest !== deployment.imageDigest ||
			(weightedCompanion && !isOpenCodePaseoPodBinding(templateBinding)) ||
			deployment.runtimeManifest.interactionMode !== "platform-adapter" ||
			(workload.policy.nativeMetadataWorkerEgress !== undefined &&
				!isNativeMetadataWorkerOriginV1(auth.nativeMetadataWorkerOrigin)) ||
			(requireCurrentTemplateTrust &&
				!trustedBindings.some((trusted) =>
					isDeepStrictEqual(trusted, templateBinding),
				)) ||
			// Agent-level Secrets are never mounted into a Session Sandbox.
			deployment.secretRefs.length > 0
		)
			throw new WorkloadKubernetesError("policy");
		const serviceToken = sessionSandboxServiceTokenV1(
			options.serviceToken,
			policy.namespace,
			binding.sandboxId,
		);
		const executorBinding =
			templateBinding.driver === "codex" &&
			templateBinding.transport === undefined &&
			workload.policy.codexSessionExecutor !== undefined
				? createCodexSessionExecutorBindingV1({
						namespace: policy.namespace,
						podName: binding.resourceName,
						agentId: binding.agentId,
						conversationId: binding.sessionId,
						sessionGeneration: generation,
						sandboxId: binding.sandboxId,
						resourceFence,
						imageDigest: `${templateBinding.imageRepository ?? workload.policy.imageRepository}@${deployment.imageDigest}`,
					})
				: undefined;
		const providerBinding = selectProviderDeploymentBinding(
			workload.policy.providerCapabilityEvidence,
			templateBinding.driver,
			deployment.imageDigest,
			`configuration-${projection.configurationRevision}-${projection.fingerprint}`,
			templateBinding.transport,
		);
		return {
			...(templateBinding.transport
				? {
						transport: templateBinding.transport,
						...(weightedCompanion && {
							companionCpuLimitPercent: 80 as const,
						}),
					}
				: {}),
			...(!templateBinding.paseoStdioCandidate &&
			providerBinding &&
			(!templateBinding.transport ||
				supportsPaseoSessionBrowser(templateBinding.driver))
				? { providerBinding }
				: {}),
			driver: templateBinding.driver,
			...(templateBinding.transport &&
			supportsPaseoSessionBrowser(templateBinding.driver) &&
			deployment.runtimeManifest.capabilities?.browser
				? { browserWorkloadRevision: deployment.workloadRevision }
				: {}),
			...(executorBinding
				? {
						sessionExecutor: {
							binding: executorBinding,
							attestation: codexSessionExecutorAttestationV1(
								executorBinding,
								serviceToken,
							),
						},
					}
				: {}),
			...(templateBinding.driver === "codex" &&
			templateBinding.transport === undefined &&
			!executorBinding &&
			!policy.podController
				? {
						codexContainerBoundaryEnabled:
							workload.policy.codexContainerBoundaryEnabled === true,
						...(workload.policy.codexContainerBoundaryEnabled === true
							? {
									codexContainerBoundaryAttestation:
										containerBoundaryAttestationV1(
											sessionSandboxServiceTokenV1(
												options.serviceToken,
												policy.namespace,
												binding.sandboxId,
											),
											`${deployment.agentId}:${binding.sessionId}`,
										),
								}
							: {}),
					}
				: {}),
			...(templateBinding.driver !== "codex" ||
			templateBinding.transport === "paseo-sdk-pod"
				? {
						sessionScopeAttestation: sessionScopeAttestationV1(
							serviceToken,
							`${deployment.agentId}:${binding.sessionId}`,
						),
					}
				: {}),
			modelConfiguration: runtimeModelInjectionV4(projection).configuration,
			workerId: auth.workerId,
			grantKeyId: auth.grantKeyId,
			grantPublicKey: auth.grantPublicKey,
			grantIssuer: auth.grantIssuer,
			nativeMetadataWorkerOrigin: auth.nativeMetadataWorkerOrigin,
			serviceToken,
			...fileExchange(),
		};
	};
	const resourceFor = (
		binding: Omit<
			SessionSandboxReconciliationClaimV1["sandbox"],
			"principal" | "channelId"
		>,
		policy: SessionSandboxReconciliationClaimV1["policy"],
		deployment: AgentWorkloadDesiredV1,
		modelProjection: unknown,
		desiredState: "running" | "stopped",
		generation: number,
		resourceFence: number,
		requireCurrentTemplateTrust = true,
		retainedTextOnly = false,
		retainedPaseo = false,
		currentConfigurationRevision?: number,
		ordinaryBinding?: StandardTemplateModelBindingV1,
	): SessionSandboxResourceInputV1 => {
		const projectedTemplateId =
			modelProjection &&
			typeof modelProjection === "object" &&
			"standardTemplateBinding" in modelProjection &&
			modelProjection.standardTemplateBinding &&
			typeof modelProjection.standardTemplateBinding === "object" &&
			"templateId" in modelProjection.standardTemplateBinding &&
			typeof modelProjection.standardTemplateBinding.templateId === "string"
				? modelProjection.standardTemplateBinding.templateId
				: undefined;
		const trustedBindings = ordinaryBinding
			? [ordinaryBinding]
			: workerTemplateBindingsForAgentV1(
					workload,
					binding.agentId,
					currentConfigurationRevision,
				);
		const templateBinding = retainedPaseo
			? validateRuntimeModelProjectionV4(modelProjection)
					.standardTemplateBinding
			: trustedBindings.find(
					(candidate) =>
						candidate.templateId === projectedTemplateId &&
						candidate.imageDigest === deployment.imageDigest,
				);
		const sessionTrialImage = retainedTextOnly
			? workload.policy.sigCoreRetainedSdkImage
			: trialImage;
		const trialBinding =
			sessionTrialImage !== undefined &&
			matchesSigCoreSdkTrialBinding(
				sessionTrialImage,
				workload.policy.imageRepository,
				templateBinding,
			);
		if (
			trialImage &&
			requireCurrentTemplateTrust &&
			desiredState === "running" &&
			(!trialBinding ||
				workload.templateModelBindings.length !== 1 ||
				policy.namespace !== workload.policy.namespace ||
				policy.podController !== "sig-core-v1.0.12")
		)
			throw new WorkloadKubernetesError("policy");
		if (retainedTextOnly && !trialBinding)
			throw new WorkloadKubernetesError("policy");
		const skillSource = policy.frozenSkillSource ?? deployment;
		if (
			requireCurrentTemplateTrust &&
			desiredState === "running" &&
			templateBinding?.paseoStdioCandidate
		) {
			const active = workload.paseoStdioCandidate;
			const principal = "principal" in binding ? binding.principal : undefined;
			if (
				!active ||
				active.target.agentId !== binding.agentId ||
				policy.configurationRevision !== active.target.runtimeRevision ||
				!principal ||
				typeof principal !== "object" ||
				!("kind" in principal) ||
				principal.kind !== "user" ||
				!("id" in principal) ||
				typeof principal.id !== "string" ||
				!active.scope.userIds.includes(principal.id)
			)
				throw new WorkloadKubernetesError("policy");
		}

		if (
			requireCurrentTemplateTrust &&
			desiredState === "running" &&
			templateBinding?.driver === "claude" &&
			templateBinding.transport === "paseo-sdk-pod" &&
			!workload.templateModelBindings.some((entry) =>
				isDeepStrictEqual(entry, templateBinding),
			)
		) {
			const principal = "principal" in binding ? binding.principal : undefined;
			const scope = workload.claudePaseoCandidate;
			if (
				!scope ||
				!principal ||
				typeof principal !== "object" ||
				!("kind" in principal) ||
				principal.kind !== "user" ||
				!("id" in principal) ||
				typeof principal.id !== "string" ||
				!scope.scope.userIds.includes(principal.id)
			)
				throw new WorkloadKubernetesError("policy");
		}
		if (skillSource.agentId !== binding.agentId)
			throw new WorkloadKubernetesError("policy");
		const skillHub = skillHubRuntimeBindingV1(skillSource);
		if (
			skillHub &&
			!skillSource.skillDeliveryImage &&
			skillSource.persistentVolume?.name !==
				`${workloadResourceNameV1(binding.agentId)}-data`
		)
			throw new WorkloadKubernetesError("policy");
		const runtimeInput = runtimeFor(
			binding,
			policy,
			deployment,
			modelProjection,
			requireCurrentTemplateTrust,
			generation,
			resourceFence,
			trustedBindings,
		);
		const runtime = runtimeInput && {
			...runtimeInput,
			archiveReadinessWorkloadRevision: deployment.workloadRevision,
		};
		const originalPolicy = originalSessionResourcePolicy(
			workload.policy,
			policy.resourceConfigurationHash,
		);
		if (
			policy.workspaceCheckpoint &&
			desiredState === "running" &&
			requireCurrentTemplateTrust &&
			(!workload.policy.piSessionPlacement ||
				workload.policy.piSessionPlacement.compute === "acs")
		)
			throw new WorkloadKubernetesError("policy");
		if (
			!originalPolicy &&
			desiredState === "running" &&
			requireCurrentTemplateTrust
		)
			throw new Error("SessionSandbox verified policy is unavailable");
		const allocation: SessionSandboxResourceInputV1 = {
			...(policy.workspaceCheckpoint && {
				checkpoint: {
					volumeBytes: policy.workspaceCheckpoint.volumeBytes,
					ephemeralStorageBytes:
						policy.workspaceCheckpoint.ephemeralStorageBytes,
					initImage: policy.workspaceCheckpoint.initImage,
					restore: policy.workspaceCheckpointRestore,
				},
			}),
			...(originalPolicy?.sessionRuntimePlacement
				? { sessionRuntimePlacement: originalPolicy.sessionRuntimePlacement }
				: {}),
			...(runtime &&
			!runtime.custom &&
			runtime.transport === "paseo-sdk-pod" &&
			workload.policy.piSessionPlacement
				? { piSessionPlacement: workload.policy.piSessionPlacement }
				: {}),
			...(policy.podController
				? {
						podController: policy.podController,
						corePlacement: workload.policy.agentWorkloadPlacement,
					}
				: {}),
			...(install &&
			runtime &&
			templateBinding &&
			!runtime.custom &&
			(!requireCurrentTemplateTrust ||
				runtime.driver !== "codex" ||
				runtime.transport !== undefined ||
				runtime.sessionExecutor)
				? {
						connectionInstallBootstrap: {
							port: install.port,
							workerOrigin: install.workerOrigin,
							apiSelector: install.apiSelector,
							clientName: install.clientName,
							configuration: install.configuration,
							approval: install.approval,
							tlsSecretRef: install.tlsSecretForSandbox(binding.resourceName),
							callbackAuthSecretRef: install.callbackAuthSecretRef,
							workerCaSecretRef: install.workerCaSecretRef,
							installToken: sessionSandboxConnectionInstallTokenV1(
								options.serviceToken,
								policy.namespace,
								binding.sandboxId,
							),
							// #4199 C2: this Pod declares no dynamic tools unless the claim-time
							// decision replaces this proof (withConnectionManualPublicationV1).
							publicationProof: connectionManualPublicationProofV1(
								options.serviceToken,
								{
									namespace: policy.namespace,
									sandboxId: binding.sandboxId,
									generation,
									resourceFence,
								},
							),
							templateBinding: {
								driver: templateBinding.driver,
								templateId: templateBinding.templateId,
							},
						},
					}
				: {}),
			...(runtime?.sessionExecutor &&
			workload.policy.codexSessionExecutor !== undefined
				? {
						codexSessionExecutor: workload.policy.codexSessionExecutor,
						...(options.executorDrainStartupTimeoutMs === undefined
							? {}
							: { executorDrainIdentity: true as const }),
					}
				: {}),
			...(skillHub ? { skillHub } : {}),
			...(skillHub && skillSource.skillDeliveryImage
				? { skillDeliveryImage: skillSource.skillDeliveryImage }
				: {}),
			schemaVersion: binding.schemaVersion,
			agentId: binding.agentId,
			sessionId: binding.sessionId,
			sandboxId: binding.sandboxId,
			resourceName: binding.resourceName,
			workspaceScope: binding.workspaceScope,
			generation,
			resourceFence,
			namespace: policy.namespace,
			podName: binding.resourceName,
			serviceName: binding.resourceName,
			serviceAccountName: binding.resourceName,
			pvcName: binding.resourceName,
			networkPolicyName: binding.resourceName,
			secretName: binding.resourceName,
			// The deployed public Web policy belongs to admitted browser Sessions.
			egress: sessionSandboxEgressPolicyV1(
				egressPolicy,
				templateBinding !== undefined,
				"principal" in binding &&
					"channelId" in binding &&
					desiredState === "running" &&
					!trialBinding &&
					runtime?.browserWorkloadRevision !== undefined &&
					!deployment.workspaceSnapshots?.length,
				Boolean(deployment.workspaceSnapshots?.length),
			),
			imageDigest:
				runtime?.sessionExecutor?.binding.imageDigest ??
				`${templateBinding?.imageRepository ?? workload.policy.imageRepository}@${deployment.imageDigest}`,
			// SIG Core trial images are public GHCR digests. The empty-auth pull
			// Secret would make Core's automatic ImageCache admission fail.
			imagePullSecretName: trialBinding
				? undefined
				: workload.policy.imagePullSecretName,
			containerPort: deployment.service.port,
			env: deployment.env,
			// V4-only: a static-key or missing projection fails before any write.
			runtime:
				runtime?.transport === "paseo-sdk-pod" && trialBinding
					? { ...runtime, browserWorkloadRevision: undefined, textOnly: true }
					: runtime,
			connectionConsumerSnapshot: runtimeConnectionConsumerSnapshotForAgentV1(
				connection.snapshot,
				connection.snapshotsByAgent,
				binding.agentId,
			),
			connectionInstallationRevision:
				runtimeConnectionInstallationRevisionForAgentV1(
					connection.revision,
					connection.revisionsByAgent,
					binding.agentId,
				),
			connectionInstallationOAuthPublication:
				runtimeConnectionInstallationOAuthPublicationForAgentV1(
					connection.publication,
					connection.publicationsByAgent,
					binding.agentId,
				),
			authorizedIngressSelector: workload.policy.workerSelector,
			resources: workload.policy.resources,
			storageSize: workload.policy.storageSize,
			storageClassName: workload.policy.storageClassName,
			...(workload.maintenanceViews &&
			consumesMaintenanceViewV1(templateBinding) &&
			workload.maintenanceViews.consumerDigests.has(deployment.imageDigest)
				? { maintenanceView: true as const }
				: {}),
			workspaceMountPath: "/workspace",
			desiredState,
		};
		return allocation;
	};
	return resourceFor;
}

const ownerSecretNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const sessionPlatformSecretKeys: ReadonlySet<string> = new Set([
	"token",
	"model-config",
	sessionSandboxFileExchangeSecretKey,
	sessionSandboxContainerBoundaryAttestationSecretKey,
	sessionSandboxSessionScopeAttestationSecretKey,
	sessionExecutorBindingSecretKeyV1,
	sessionExecutorAttestationSecretKeyV1,
]);

function ownerSecretRecordMatches(
	record: PlatformSecretRecordV1,
	reference: AgentWorkloadDesiredV1["secretRefs"][number] | undefined,
): boolean {
	return (
		reference !== undefined &&
		record.ownerType === "agent-owner" &&
		reference.ownerType === "agent-owner" &&
		record.ownerId === reference.ownerId &&
		record.agentId === reference.agentId &&
		record.secretId === reference.secretId &&
		record.secretVersion === reference.secretVersion &&
		record.configRevision === reference.configRevision &&
		record.crypto.algorithmVersion === reference.algorithmVersion &&
		record.crypto.wrappingAlgorithmVersion ===
			reference.wrappingAlgorithmVersion &&
		record.crypto.wrappingKeyVersion === reference.wrappingKeyVersion
	);
}

/**
 * Owner values for one custom Session Secret (Engineering Spec §10.1.1, #3938).
 * Values come only from Platform DB ciphertext decrypted with the Worker
 * keyring; every decryption is audited and its plaintext buffer is zeroed. A
 * Session Secret already recorded for this Sandbox keeps its immutable
 * values, so steady-state observation re-checks the binding without
 * decrypting again.
 */
async function sessionOwnerSecretMaterializationV1(
	workload: WorkloadRuntimeOptionsV1,
	allocation: SessionSandboxAllocationV1,
	deployment: AgentWorkloadDesiredV1,
	recordedSecret: SessionSandboxResourceIdentityV1 | undefined,
): Promise<SessionSandboxCustomSecretMaterializationV1> {
	const references = allocation.runtime?.custom?.secretRefs ?? [];
	const store = workload.sessionOwnerSecrets;
	if (!store || !references.length) throw new WorkloadKubernetesError("policy");
	const audit = (
		target: { readonly secretId: string; readonly wrappingKeyVersion: string },
		outcome: "succeeded" | "rejected",
	) =>
		store.auditDecryption({
			agentId: deployment.agentId,
			secretId: target.secretId,
			wrappingKeyVersion: target.wrappingKeyVersion,
			outcome,
			traceId: deployment.traceId,
			requestId: deployment.requestId,
			workerId: workload.workerId,
		});
	const reject = async (
		targets: readonly {
			readonly secretId: string;
			readonly wrappingKeyVersion: string;
		}[],
	): Promise<never> => {
		// The rejection stands even when its audit cannot be written.
		await Promise.allSettled(
			targets.map((target) => audit(target, "rejected")),
		);
		throw new WorkloadKubernetesError("policy");
	};
	let records: PlatformSecretRecordV1[];
	try {
		records = (
			await store.resolve({ agentId: deployment.agentId, references })
		).map((record) => validatePlatformSecretRecordV1(record));
		if (
			records.length !== references.length ||
			records.some(
				(record, index) =>
					record.agentId !== deployment.agentId ||
					!ownerSecretRecordMatches(record, references[index]),
			)
		)
			throw new Error();
	} catch {
		return reject(references);
	}
	const names = records.map((record) => record.name);
	if (
		new Set(names).size !== names.length ||
		names.some(
			(name) =>
				!ownerSecretNamePattern.test(name) ||
				name.startsWith("AGENT_INFRA_") ||
				sessionPlatformSecretKeys.has(name),
		)
	)
		return reject(references);
	const environmentNames = names.toSorted();
	if (
		recordedSecret?.kind === "Secret" &&
		recordedSecret.namespace === allocation.namespace &&
		recordedSecret.name === allocation.secretName
	) {
		const live = await workload.client.read<V1Secret>(
			"Secret",
			allocation.secretName,
		);
		if (
			live?.metadata?.uid === recordedSecret.uid &&
			live.metadata.namespace === allocation.namespace &&
			live.metadata.name === allocation.secretName &&
			!live.metadata.deletionTimestamp &&
			live.immutable === true &&
			hasSessionSandboxIdentityV1(live, allocation)
		) {
			const data: Record<string, string> = {};
			for (const name of names) {
				const encoded = live.data?.[name];
				const decoded =
					typeof encoded === "string" ? Buffer.from(encoded, "base64") : null;
				if (!decoded || decoded.toString("base64") !== encoded) break;
				data[name] = decoded.toString("utf8");
			}
			if (Object.keys(data).length === names.length)
				return { data, environmentNames };
		}
	}
	const data: Record<string, string> = {};
	for (const record of records) {
		const target = {
			secretId: record.secretId,
			wrappingKeyVersion: record.crypto.wrappingKeyVersion,
		};
		const decryption = await workload.decryptor.decrypt({
			encryptedRecord: record,
			traceId: deployment.traceId,
		});
		if (decryption.outcome !== "decrypted") return reject([target]);
		try {
			let plaintext: string;
			try {
				plaintext = new TextDecoder("utf-8", { fatal: true }).decode(
					decryption.plaintext,
				);
			} catch {
				// Unusable plaintext is a rejected decryption, never a success.
				return await reject([target]);
			}
			await audit(target, "succeeded");
			data[record.name] = plaintext;
		} catch {
			throw new WorkloadKubernetesError("policy");
		} finally {
			decryption.plaintext.fill(0);
		}
	}
	return { data, environmentNames };
}

function createSessionSandboxAllocationResolverV1(
	workload: WorkloadRuntimeOptionsV1,
	options: {
		readonly serviceToken: string;
		readonly oauthProvisioning?: SessionSandboxOAuthProvisioningV1;
		readonly connectionInstallBootstrap?: ConnectionInstallBootstrapDeploymentV1;
		readonly connectionManualPublication?: ConnectionManualPublicationV1;
		readonly executorDrainStartupTimeoutMs?: number;
	},
) {
	const provisioning =
		options.oauthProvisioning === undefined
			? undefined
			: structuredClone(options.oauthProvisioning);
	const resourceFor = createSessionSandboxResourceInputResolverV1(
		workload,
		options,
	);
	return async (
		binding: SessionSandboxReconciliationClaimV1["sandbox"],
		policy: SessionSandboxReconciliationClaimV1["policy"],
		deployment: AgentWorkloadDesiredV1,
		modelProjection: unknown,
		desiredState: "running" | "stopped",
		generation: number,
		resourceFence: number,
		requireCurrentTemplateTrust = true,
		/** Store-recorded identity of this Sandbox's Session Secret, if any. */
		recordedSecret?: SessionSandboxResourceIdentityV1,
		observation?: {
			archiveReadOnly?: true;
			retainedPaseo?: true;
			maintenanceBinding: Awaited<
				ReturnType<
					NonNullable<WorkloadRuntimeOptionsV1["readMaintenanceBinding"]>
				>
			>;
		},
		originalCore?: SessionSandboxResourceIdentityV1,
		ordinaryBinding?: StandardTemplateModelBindingV1,
	): Promise<SessionSandboxAllocationV1> => {
		let retainedTextOnly = false;
		const retainedImage = workload.policy.sigCoreRetainedSdkImage;
		if (
			retainedImage &&
			policy.podController &&
			requireCurrentTemplateTrust &&
			desiredState === "running" &&
			usesPaseoSdkRuntime(modelProjection) &&
			validateRuntimeModelProjectionV4(modelProjection).standardTemplateBinding
				.driver === "codex"
		) {
			const original = originalCore;
			if (
				!original ||
				original.kind !== "Sandbox" ||
				original?.name !== binding.resourceName ||
				original?.namespace !== policy.namespace
			)
				throw new WorkloadKubernetesError("unavailable");
			if (original.sdkTextOnly !== undefined)
				retainedTextOnly = original.sdkTextOnly;
			else {
				const live = await workload.client.read<{
					metadata?: V1Pod["metadata"];
					spec?: { podTemplate?: V1Pod };
				}>("Sandbox", binding.resourceName);
				if (
					!live ||
					live.metadata?.uid !== original.uid ||
					live.metadata.deletionTimestamp
				)
					throw new WorkloadKubernetesError("unavailable");
				retainedTextOnly =
					live.spec?.podTemplate?.spec?.containers
						.find((c) => c.name === sessionSandboxRuntimeContainerName)
						?.env?.some(
							(e) => e.name === runtimeTextOnlyEnv && e.value === "true",
						) === true;
			}
		}
		const snapshots = deployment.workspaceSnapshots ?? [];
		let snapshotProjection: Awaited<
			ReturnType<
				NonNullable<WorkloadRuntimeOptionsV1["workspaceSnapshotResolver"]>
			>
		>["projection"];
		if (
			snapshots.length &&
			desiredState === "running" &&
			requireCurrentTemplateTrust &&
			!observation?.archiveReadOnly
		) {
			if (!workload.workspaceSnapshotResolver)
				throw new WorkloadKubernetesError("policy");
			const resolved = await workload.workspaceSnapshotResolver({
				agentId: binding.agentId,
				configurationRevision: deployment.configRevision,
				workloadRevision: deployment.workloadRevision,
				fence: deployment.fence,
				bindings: snapshots.map((x) => ({
					snapshotId: x.snapshotId,
					name: x.name,
				})),
			});
			const metadata = resolved.inputs.map((x) => ({
				snapshotId: x.snapshotId,
				name: x.name,
				digest: x.digest,
				sizeBytes: x.sizeBytes,
				objectRef: x.objectRef,
				mountPath: `/opt/agent/workspaces/${x.name}`,
			}));
			const sort = (items: typeof metadata) =>
				[...items].sort((a, b) => a.name.localeCompare(b.name));
			if (
				!resolved.projection ||
				!isDeepStrictEqual(sort(metadata), sort([...snapshots]))
			)
				throw new WorkloadKubernetesError("policy");
			snapshotProjection = {
				...resolved.projection,
				volumes: resolved.projection.volumes.map((v) =>
					v.name === "workspace-snapshot-credentials"
						? {
								...v,
								secret: {
									...v.secret,
									secretName: sessionSnapshotSecretNameV1({
										sandboxId: binding.sandboxId,
										generation,
										resourceFence,
									}),
								},
							}
						: v,
				),
			};
		}
		if (
			snapshots.length &&
			(!requireCurrentTemplateTrust || observation?.archiveReadOnly)
		) {
			const project = workload.workspaceSnapshotResolver?.project;
			if (!project) throw new WorkloadKubernetesError("policy");
			const shape = project(snapshots, {
				agentId: binding.agentId,
				configurationRevision: deployment.configRevision,
			});
			if (observation?.archiveReadOnly && shape.manifest !== "")
				throw new WorkloadKubernetesError("policy");
			snapshotProjection = {
				...shape,
				volumes: shape.volumes.map((v) =>
					v.name === "workspace-snapshot-credentials"
						? {
								...v,
								secret: {
									...v.secret,
									secretName: sessionSnapshotSecretNameV1({
										sandboxId: binding.sandboxId,
										generation,
										resourceFence,
									}),
								},
							}
						: v,
				),
			};
		}

		const selectedProvisioning = selectSessionOAuthProvisioningV1(
			binding,
			policy.namespace,
			desiredState,
			provisioning,
		);
		let resource = resourceFor(
			binding,
			policy,
			deployment,
			modelProjection,
			desiredState,
			generation,
			resourceFence,
			requireCurrentTemplateTrust,
			retainedTextOnly,
			observation?.retainedPaseo,
			requireCurrentTemplateTrust
				? await readNamedPaseoConfigurationRevisionV1(workload, binding.agentId)
				: undefined,
			ordinaryBinding,
		);
		if (
			selectedProvisioning &&
			requireCurrentTemplateTrust &&
			resource.runtime?.driver === "codex" &&
			!resource.runtime.transport &&
			!resource.runtime.sessionExecutor
		)
			throw new WorkloadKubernetesError("policy");
		if (desiredState === "running" && requireCurrentTemplateTrust) {
			let omitConnection = false;
			if (resource.connectionInstallBootstrap) {
				// The manual receiver gets its own source at begin.
				omitConnection = await currentManualEmptyConnection(
					workload,
					binding.agentId,
				);
			}
			if (
				!omitConnection &&
				resource.runtime &&
				!resource.runtime.custom &&
				!resource.runtime.sessionExecutor &&
				!resource.podController &&
				!selectedProvisioning
			) {
				// Ordinary Sessions need a current absence proof before omitting Connection.
				omitConnection = await currentUnconfiguredSessionConnection(
					workload,
					binding.agentId,
				);
			}
			if (omitConnection) {
				resource = {
					...resource,
					connectionConsumerSnapshot: undefined,
					connectionInstallationRevision: undefined,
				};
			}
		}
		const allocationInput: SessionSandboxAllocationV1 = {
			...(selectedProvisioning
				? { oauthProvisioning: structuredClone(selectedProvisioning) }
				: {}),
			...(snapshotProjection
				? { workspaceSnapshotProjection: snapshotProjection }
				: {}),
			...resource,
			principal: binding.principal,
			channelId: binding.channelId,
		};
		if (observation?.archiveReadOnly && resource.runtime?.custom) {
			// The archive observer binds to the original Pod and Secret metadata.
			if (observation.maintenanceBinding)
				throw new WorkloadKubernetesError("policy");
			return allocationInput;
		}
		const material: SessionSandboxAllocationV1 =
			await withConnectionManualPublicationV1(
				allocationInput,
				options.connectionManualPublication,
				{ desiredState, requireCurrentTemplateTrust },
				() => {
					throw new WorkloadKubernetesError("unavailable");
				},
				options.serviceToken,
			);
		const boundView = observation
			? observation.maintenanceBinding
			: await workload.readMaintenanceBinding?.(binding);
		if (boundView && !workload.maintenanceViews && desiredState === "running")
			throw new WorkloadKubernetesError("unavailable");
		const allocation: SessionSandboxAllocationV1 = {
			...material,
			maintenanceView: boundView ? true : undefined,
		};
		if (boundView && !material.maintenanceView && requireCurrentTemplateTrust)
			throw new WorkloadKubernetesError("policy");

		if (
			allocation.maintenanceView &&
			workload.maintenanceViews &&
			desiredState === "running" &&
			requireCurrentTemplateTrust
		) {
			const ready =
				observation && boundView
					? await workload.maintenanceViews.isPublished(
							binding.agentId,
							boundView,
						)
					: await workload.maintenanceViews.bind(
							{
								agentId: binding.agentId,
								sessionId: binding.sessionId,
								sandboxId: binding.sandboxId,
							},
							resourceFence,
							nativeProjectTemplate(allocation.runtime),
						);
			if (!ready) throw new WorkloadKubernetesError("unavailable");
		}
		if (
			allocation.runtime?.custom &&
			desiredState === "running" &&
			requireCurrentTemplateTrust
		)
			bindSessionSandboxCustomSecretMaterializationV1(
				allocation,
				await sessionOwnerSecretMaterializationV1(
					workload,
					allocation,
					deployment,
					recordedSecret,
				),
			);
		// A cached static or shared Consumer snapshot reaches a new running Sandbox only while
		// the Agent still has no persistent association (Spec §13.5.7). Drain, stop and
		// cleanup renders keep their original inputs so existing resources can be removed.
		if (
			desiredState === "running" &&
			requireCurrentTemplateTrust &&
			typeof allocation.connectionConsumerSnapshot === "string" &&
			workload.connectionDeliveryCurrent
		) {
			let current: boolean;
			try {
				current = await workload.connectionDeliveryCurrent(binding.agentId);
			} catch {
				throw new WorkloadKubernetesError("unavailable");
			}
			if (!current) throw new WorkloadKubernetesError("policy");
		}
		// Drain and stopped renders never carry Owner values: the Session Secret
		// is an absent kind there and is deleted by recorded identity.
		return allocation;
	};
}

/** 停止回执保留的资源：从未记录 PVC 的部分准备来源没有（#2918）。 */
function retainedResources(receipt: SessionSandboxStopReceiptV1) {
	return receipt.retainedPVC ? [receipt.retainedPVC] : [];
}

/** Production resource receiver; invoked only under the original Store lease. */
export async function isCoreSandboxPodReplacedV1(
	client: WorkloadRuntimeOptionsV1["client"],
	binding: CoreSandboxPodProbeV1,
) {
	if (client.namespace !== binding.pod.namespace) return false;
	const live = await client.read("Pod", binding.pod.name);
	return (
		!!live &&
		live.metadata?.uid !== binding.pod.uid &&
		isOwnedCoreSessionPodV1(
			live,
			{ ...binding, namespace: client.namespace, podName: binding.pod.name },
			binding.sandbox,
		)
	);
}

export function createProductionSessionSandboxReceiverV1(
	workload: WorkloadRuntimeOptionsV1,
	options: {
		readonly serviceToken: string;
		readonly oauthProvisioning?: SessionSandboxOAuthProvisioningV1;
		readonly connectionInstallBootstrap?: ConnectionInstallBootstrapDeploymentV1;
		/** #4199 C2: the approved publication contract and the per-Agent association read. */
		readonly connectionManualPublication?: ConnectionManualPublicationV1;
		readonly executorDrainStartupTimeoutMs?: number;
		readonly executorIdentityIssuer?: ConversationRuntimeOptionsV2["signing"]["privateKey"];
		readonly checkpoints?: Pick<
			import("@agent-infra/platform-store").PostgresWorkspaceCheckpointStoreV1,
			| "authorizeRestore"
			| "readControlLease"
			| "planLifecycleCheckpoint"
			| "authorizeFrozenSave"
			| "recordLifecycleControlResult"
		>;
		readonly checkpointSigning?: ConversationRuntimeOptionsV2["signing"];
	},
) {
	if (
		workload.policy.codexSessionExecutor !== undefined &&
		options.executorDrainStartupTimeoutMs !== undefined &&
		workload.policy.executorInstanceStartupApprovals === undefined
	)
		throw new Error("WORKER_EXECUTOR_V2_APPROVALS_REQUIRED");
	const adapterOptions = {
		fetch: workload.fetch,
		client: workload.client,
		executorIdentityIssuer: options.executorIdentityIssuer,
		connectionPublicationProofKey: options.serviceToken,
	};
	const defaultAdapter = createSessionSandboxWorkloadAdapterV1(adapterOptions);
	const allocationFor = createSessionSandboxAllocationResolverV1(
		workload,
		options,
	);
	return async (
		claim: SessionSandboxReconciliationClaimV1,
		signal: AbortSignal,
		recordDeletionProgress?: (
			progress: SessionSandboxDeletionProgressV1,
		) => Promise<"committed" | "stale" | "unknown">,
		recordExecutorStartup?: (
			startupRef: string,
			timeoutMs: number,
		) => Promise<number | null>,
		recordExecutorRetirement?: (
			resources: readonly SessionSandboxResourceIdentityV1[],
		) => Promise<readonly SessionSandboxResourceIdentityV1[] | null>,
		readExecutorRetirement?: () => Promise<boolean>,
		executorInstances?: ExecutorInstanceLedgerV2,
		observeVolumeUsage?: (event: OperationalEvent) => void,
		beforeCandidateWrite?: () => void,
	): Promise<SessionSandboxObservationV1> => {
		signal.throwIfAborted();
		const client = workload.client;
		const adapter = beforeCandidateWrite
			? createSessionSandboxWorkloadAdapterV1({
					...adapterOptions,
					client: {
						namespace: client.namespace,
						read: client.read.bind(client),
						readMetadata: client.readMetadata?.bind(client),
						list: client.list.bind(client),
						create(object) {
							beforeCandidateWrite();
							return client.create(object);
						},
						replace(object) {
							beforeCandidateWrite();
							return client.replace(object);
						},
						delete(object) {
							beforeCandidateWrite();
							return client.delete(object);
						},
						deleteResult:
							client.deleteResult &&
							((object) => {
								beforeCandidateWrite();
								return client.deleteResult!(object);
							}),
					},
				})
			: defaultAdapter;
		if (claim.execution !== null)
			throw new Error("Sandbox reconcile has no execution");
		const projectedBinding = (
			claim.modelProjection as Partial<RuntimeModelProjectionV4> | null
		)?.standardTemplateBinding;
		if (
			claim.purpose === "prepare" &&
			claim.desiredState === "running" &&
			projectedBinding?.paseoStdioCandidate &&
			!beforeCandidateWrite
		)
			throw new WorkloadKubernetesError("policy");

		if (claim.purpose === "drain") {
			const lifecycle = claim.lifecycle;
			const source = lifecycle?.source;
			if (!lifecycle || !source?.policy || !source.deployment)
				throw new Error("Sandbox drain source is unavailable");
			const checkpointReceipt = (receipt: SessionSandboxStopReceiptV1) =>
				lifecycle.checkpointDeletion
					? { ...receipt, checkpoint: lifecycle.checkpointDeletion }
					: receipt;
			const sourceDeployment = validateAgentWorkloadDesiredV1(
				source.deployment,
			);
			// The source keeps the projection it was prepared with (#1466).
			let sourceAllocation = await allocationFor(
				source.sandbox,
				source.policy,
				sourceDeployment,
				source.modelProjection,
				"running",
				source.sandbox.generation,
				source.resourceFence,
				// Drain validates the captured source, not today's preparation allowlist.
				false,
			);
			// Reconstruct the text restriction on the original Core template for
			// drain observation only. A rollout can change it between prepare and
			// stop. The adapter still checks the original ownership, PVC and spec.
			if (
				sourceAllocation.podController &&
				sourceAllocation.runtime?.driver === "codex" &&
				sourceAllocation.runtime.transport === "paseo-sdk-pod"
			) {
				const sandbox = await workload.client.read<{
					kind?: string;
					spec?: { podTemplate?: V1Pod };
				}>("Sandbox", sourceAllocation.podName);
				const runtimeHost = sandbox?.spec?.podTemplate?.spec?.containers.find(
					(c) => c.name === sessionSandboxRuntimeContainerName,
				);
				const textOnly = runtimeHost?.env?.some(
					(entry) =>
						entry.name === runtimeTextOnlyEnv && entry.value === "true",
				);
				sourceAllocation = {
					...sourceAllocation,
					runtime: {
						...sourceAllocation.runtime,
						textOnly: textOnly || undefined,
					},
				};
			}
			const sourceInstance = executorInstances
				? await executorInstances({ kind: "read" })
				: null;
			if (sourceInstance)
				sourceAllocation = {
					...sourceAllocation,
					executorDrainIdentity: true,
					executorStartupDeadline: sourceInstance.state.expiresAt,
					executorInstance: sourceInstance.state,
				};
			let sourceResources = source.observation?.resources ?? [];
			let deletionProgress = lifecycle.deletionProgress;
			const observeSource = async (
				previous: readonly SessionSandboxResourceIdentityV1[],
			) => {
				const observed = await adapter.observe(
					sourceAllocation,
					previous,
					"control",
				);
				signal.throwIfAborted();
				if (
					sourceInstance?.state.resources.some((original) =>
						observed.resources.some(
							(current) =>
								current.kind === original.kind &&
								current.namespace === original.namespace &&
								current.name === original.name &&
								current.uid !== original.uid,
						),
					)
				)
					throw new WorkloadKubernetesError("conflict");
				return observed;
			};
			const hasRetirementAbsence = (
				entry: ExecutorInstanceStateV2["retirement"][number],
				progress: readonly SessionSandboxDeletionProgressV1[] | undefined,
			) =>
				progress?.some(
					(recorded) =>
						recorded.deleteAttemptId === entry.deleteAttemptId &&
						recorded.state === "absent" &&
						recorded.preconditions.uid === entry.resource.uid &&
						recorded.preconditions.resourceVersion ===
							entry.resource.resourceVersion,
				) === true;
			const closeSourceInstance = async (
				collectVolumeUsage?: () => Promise<() => void>,
			) => {
				if (!sourceInstance) return;
				const restoreDeletionProgress =
					!lifecycle.stopReceipt &&
					source.observation?.status !== "stopped" &&
					sourceInstance.state.retirement.some(
						(entry) => !hasRetirementAbsence(entry, deletionProgress),
					);
				if (
					sourceInstance.state.phase === "retired" &&
					!restoreDeletionProgress
				) {
					if (
						!workload.client.readMetadata ||
						(await workload.client.readMetadata(
							"Secret",
							sourceInstance.state.startupRef,
						))
					)
						throw new WorkloadKubernetesError("unavailable");
					return;
				}
				if (
					!executorInstances ||
					!options.executorIdentityIssuer ||
					!claim.drainComputeAllowed
				)
					throw new WorkloadKubernetesError("unavailable");
				await createExecutorInstanceControlV2({
					client: workload.client,
					issuer: options.executorIdentityIssuer,
					allocation: sourceAllocation,
					ledger: executorInstances,
					signal,
				}).retire({ collectVolumeUsage, syncDeletionProgress: true });
				const recorded = await executorInstances({ kind: "read" });
				if (
					recorded?.state.phase !== "retired" ||
					recorded.state.retirement.some(
						(entry) => !hasRetirementAbsence(entry, recorded.deletionProgress),
					)
				)
					throw new WorkloadKubernetesError("unavailable");
				deletionProgress = recorded.deletionProgress;
				// The Store can recover original identities pruned by prepare retirement.
				sourceResources = [
					...sourceResources,
					...(deletionProgress ?? [])
						.filter(
							(progress) =>
								recorded.state.retirement.some(
									(entry) => entry.deleteAttemptId === progress.deleteAttemptId,
								) &&
								!sourceResources.some(
									(resource) => resource.kind === progress.resource.kind,
								),
						)
						.map((progress) => progress.resource),
				];
			};
			if (sourceAllocation.checkpoint && !lifecycle.checkpointDeletion) {
				const held = { status: "unknown" as const, resources: sourceResources };
				const checkpoints = options.checkpoints;
				const signing = options.checkpointSigning;
				if (
					!checkpoints ||
					!signing ||
					!claim.drainComputeAllowed ||
					claim.resourceFence !== source.resourceFence
				)
					return held;
				const prior = sourceResources.find(
					(resource) => resource.kind === "Pod",
				);
				const pod = await workload.client.read<V1Pod>(
					"Pod",
					sourceAllocation.podName,
				);
				if (
					pod &&
					((prior && pod.metadata?.uid !== prior.uid) ||
						pod.metadata?.deletionTimestamp)
				)
					return held;
				if (pod) {
					const observed = await observeSource(sourceResources);
					if (
						observed.status === "unknown" ||
						!observed.resources.some(
							(resource) =>
								resource.kind === "Pod" && resource.uid === pod.metadata?.uid,
						)
					)
						return held;
					if (!prior) return observed;
				}
				signal.throwIfAborted();
				const plan = await checkpoints.planLifecycleCheckpoint(claim, {
					podUid: prior?.uid ?? null,
					absent: !pod,
				});
				if (!plan || !prior) return held;
				const dispatch = (
					action: Parameters<
						typeof requestWorkspaceCheckpointControlV1
					>[0]["action"],
				) =>
					requestWorkspaceCheckpointControlV1({
						allocation: sourceAllocation,
						claim,
						intentId: plan.intentId,
						podUid: prior.uid,
						action,
						signing,
						client: workload.client,
						getLeaseExpiry: () => checkpoints.readControlLease(claim),
						fetch: workload.fetch ?? fetch,
						signal,
					}).catch(() => undefined);
				if (plan.phase === "freezing") {
					const result = await dispatch({
						action: "freeze",
						expectedPhase: "freezing",
					});
					if (result && "proofId" in result)
						await checkpoints.recordLifecycleControlResult({
							claim,
							intentId: plan.intentId,
							podUid: prior.uid,
							result: { action: "freeze", proofId: result.proofId },
						});
				} else if (plan.proofId && plan.phase === "saving") {
					const save = await checkpoints.authorizeFrozenSave({
						claim,
						podUid: prior.uid,
						proofId: plan.proofId,
					});
					if (save && !save.outcome)
						await dispatch({
							action: "save",
							expectedPhase: "saving",
							proofId: plan.proofId,
							operationId: save.operationId,
							sequence: save.sequence,
						});
				} else if (plan.proofId && plan.phase === "resuming") {
					const result = await dispatch({
						action: "resume",
						expectedPhase: "resuming",
						proofId: plan.proofId,
					});
					if (
						isDeepStrictEqual(result, {
							outcome: "resumed",
							proofId: plan.proofId,
						})
					)
						await checkpoints.recordLifecycleControlResult({
							claim,
							intentId: plan.intentId,
							podUid: prior.uid,
							result: { action: "resume", proofId: plan.proofId },
						});
				}
				return held;
			}
			const recordSourceVolumeUsage = sourceAllocation.checkpoint
				? undefined
				: observeVolumeUsage;
			const collectVolumeUsage =
				recordSourceVolumeUsage &&
				(() =>
					collectSessionVolumeUsageV1({
						allocation: sourceAllocation,
						resources: sourceResources,
						sessionCreatedAt: claim.sessionCreatedAt,
						modelProjection: source.modelProjection,
						stopReason:
							lifecycle.reason === "idle_reclaim"
								? "idle_reclaim"
								: lifecycle.authority.targetDesiredState === "stopped"
									? "stop"
									: "upgrade",
						verifySource: async () =>
							sourceDeployment.agentId === source.sandbox.agentId &&
							sourceDeployment.imageDigest === source.policy?.imageDigest &&
							sourceDeployment.workloadRevision ===
								source.policy.workloadRevision &&
							sourceDeployment.configRevision ===
								source.policy.configurationRevision &&
							(!sourceInstance ||
								sourceInstance.state.resources.every((original) =>
									sourceResources.some(
										(recorded) =>
											recorded.kind === original.kind &&
											recorded.namespace === original.namespace &&
											recorded.name === original.name &&
											recorded.uid === original.uid,
									),
								)) &&
							adapter.verifyVolumeSource(sourceAllocation, sourceResources),
						record: recordSourceVolumeUsage,
						fetch: workload.fetch ?? fetch,
						signal,
					}));
			const executorRetiresCompute = !!sourceInstance?.state.resources.length;
			const collectBeforeExecutorRetirement = executorRetiresCompute
				? collectVolumeUsage
				: undefined;
			const collectBeforeCleanup = executorRetiresCompute
				? undefined
				: collectVolumeUsage;
			if (lifecycle.stopReceipt) {
				await closeSourceInstance();
				return {
					status: "stopped" as const,
					sourceStop: lifecycle.stopReceipt,
					resources: retainedResources(lifecycle.stopReceipt),
				};
			}
			// #2917：上一轮排空已完成、只剩 PVC 的沙箱被管理转换重新当作来源。没有可删除的资源，
			// 只读证明停止；与正常排空一样，执行未终态或已进入准备时不下结论。
			if (source.observation?.status === "stopped") {
				if (!claim.drainComputeAllowed || lifecycle.preparation)
					return { status: "unknown" as const, resources: sourceResources };
				// #2995：停止发生在替换准备期间时，准备可能已在来源 fence 下建出资源（PVC 也被改写到
				// 该 fence），但观测没来得及提交，来源仍是上一轮的停止观测。读到这些归属资源、且仍包含
				// 记录的同一 PVC 时，交给 Core 补全来源证据（只是证据，不是停止证明），下一次按完整或
				// 部分来源逐个删除。fence 不符、不归属本沙箱的同名资源不算，仍由下面失败关闭。
				const owned = await observeSource(sourceResources);
				if (
					owned.resources.some(
						(resource) => resource.kind !== "PersistentVolumeClaim",
					) &&
					sourceResources.every((recorded) =>
						owned.resources.some(
							(resource) =>
								resource.kind === recorded.kind &&
								resource.namespace === recorded.namespace &&
								resource.name === recorded.name &&
								resource.uid === recorded.uid,
						),
					)
				)
					return { status: "observed" as const, resources: owned.resources };
				await closeSourceInstance();
				const stopReceipt = await adapter.confirmStoppedSource(
					await allocationFor(
						claim.sandbox,
						source.policy,
						sourceDeployment,
						source.modelProjection,
						"stopped",
						source.sandbox.generation,
						source.resourceFence,
						false,
					),
					sourceResources,
					{
						sourceGeneration: source.sandbox.generation,
						sourceResourceFence: source.resourceFence,
						targetGeneration: claim.sandbox.generation,
						targetResourceFence: claim.resourceFence,
					},
				);
				signal.throwIfAborted();
				return {
					status: "stopped" as const,
					sourceStop: checkpointReceipt(stopReceipt),
					resources: retainedResources(stopReceipt),
				};
			}
			// #1481（按 Sandbox 投影 Runtime 输入）之前准备的来源没有模型投影（runtime 为 null），
			// 当时也不创建 Runtime Secret：其余 5 种资源就是完整来源（#2885）。
			const sourceKinds = [
				...(sourceAllocation.podController ? ["Sandbox"] : []),
				"Pod",
				"Service",
				"ServiceAccount",
				...(sourceAllocation.checkpoint ? [] : ["PersistentVolumeClaim"]),
				"NetworkPolicy",
				...(sourceAllocation.runtime === null ? [] : ["Secret"]),
			];
			const completeSource =
				sourceResources.length >= sourceKinds.length &&
				sourceKinds.every((kind) =>
					sourceResources.some((resource) => resource.kind === kind),
				);
			if (!completeSource) {
				const observed = await observeSource(sourceResources);
				// #2918：准备中断留下的部分来源（未就绪、只记录了部分资源）。
				if (
					source.observation &&
					source.observation.status !== "ready" &&
					observed.status === "unknown"
				) {
					const same = (
						left: readonly SessionSandboxResourceIdentityV1[],
						right: SessionSandboxResourceIdentityV1,
						version: boolean,
					) =>
						left.some(
							(item) =>
								item.kind === right.kind &&
								item.uid === right.uid &&
								(!version ||
									(item.resourceVersion === right.resourceVersion &&
										item.sdkTextOnly === right.sdkTextOnly)),
						);
					// Keep identities with existing retirement evidence through partial readback.
					// The receiver rereads the name and checks the original attempt before using it.
					const readbackResources = [
						...observed.resources,
						...sourceResources.filter((resource) => {
							const matches = (original: SessionSandboxResourceIdentityV1) =>
								original.kind === resource.kind &&
								original.namespace === resource.namespace &&
								original.name === resource.name &&
								original.uid === resource.uid;
							return (
								!observed.resources.some(
									(entry) => entry.kind === resource.kind,
								) &&
								(deletionProgress?.some(
									(progress) =>
										progress.state === "absent" && matches(progress.resource),
								) ||
									sourceInstance?.state.retirement.some((progress) =>
										matches(progress.resource),
									))
							);
						}),
					];
					const keepsRecorded = sourceResources.every((resource) =>
						same(readbackResources, resource, false),
					);
					const unchanged =
						keepsRecorded &&
						readbackResources.length === sourceResources.length &&
						readbackResources.every((resource) =>
							same(sourceResources, resource, true),
						);
					// 读到了新的归属资源，或记录的资源版本已前进：交给 Core 补全来源证据
					// （只是证据，不是就绪或停止证明）。
					if (keepsRecorded && !unchanged)
						return {
							status: "observed" as const,
							resources: readbackResources,
						};
					// 证据稳定：按记录的 UID 删除，未记录且不存在的种类视为从未创建。
					if (unchanged) {
						if (!claim.drainComputeAllowed || lifecycle.preparation)
							return { status: "unknown" as const, resources: sourceResources };
						if (!recordDeletionProgress)
							throw new Error("Session Sandbox deletion CAS is unavailable");
						await closeSourceInstance(collectBeforeExecutorRetirement);
						const stopReceipt = await adapter.cleanup(
							await allocationFor(
								claim.sandbox,
								source.policy,
								sourceDeployment,
								source.modelProjection,
								"stopped",
								source.sandbox.generation,
								source.resourceFence,
								false,
							),
							sourceResources,
							{
								sourceGeneration: source.sandbox.generation,
								sourceResourceFence: source.resourceFence,
								targetGeneration: claim.sandbox.generation,
								targetResourceFence: claim.resourceFence,
								managementFence: lifecycle.authority.managementFence,
								deletionProgress,
								recordDeletionProgress,
								collectVolumeUsage: collectBeforeCleanup,
								partialSource: true,
							},
						);
						signal.throwIfAborted();
						return {
							status: "stopped" as const,
							sourceStop: checkpointReceipt(stopReceipt),
							resources: retainedResources(stopReceipt),
						};
					}
				}
				return {
					status:
						observed.status === "unknown"
							? ("unknown" as const)
							: ("observed" as const),
					resources:
						observed.status === "unknown" && source.observation
							? sourceResources
							: observed.resources,
				};
			}
			if (!claim.drainComputeAllowed || lifecycle.preparation)
				return {
					status: "unknown" as const,
					resources: sourceResources,
				};
			// A Pod's resourceVersion advances with each status update after its
			// ready observation, and a delete precondition must be an observed
			// version. Refresh the captured source once before the first delete;
			// the Store refines it and the next attempt deletes (#1523).
			if (!lifecycle.deletionProgress?.length) {
				const observed = await observeSource(sourceResources);
				// A controller can recreate a Pod during formal recovery. Re-read
				// without the previous snapshot so the adapter can check ownership
				// and policy and the Store can verify the new controller-owned UID.
				// An executor's persisted identity still pins the original UID.
				if (observed.status === "unknown") {
					const refreshed = await observeSource([]);
					const sameResourceSet =
						refreshed.resources.length === sourceResources.length &&
						refreshed.resources.every((resource) =>
							sourceResources.some(
								(prior) =>
									prior.kind === resource.kind &&
									prior.namespace === resource.namespace &&
									prior.name === resource.name,
							),
						) &&
						sourceResources.every((prior) =>
							refreshed.resources.some(
								(resource) =>
									resource.kind === prior.kind &&
									resource.namespace === prior.namespace &&
									resource.name === prior.name,
							),
						);
					if (
						sourceAllocation.podController &&
						sourceAllocation.runtime?.transport !== "paseo-sdk-pod"
					)
						throw new WorkloadKubernetesError("conflict");
					if (refreshed.status !== "unknown" && sameResourceSet)
						return {
							status: "observed" as const,
							resources: refreshed.resources,
						};
				}
				if (
					observed.status !== "unknown" &&
					observed.resources.length === sourceResources.length &&
					observed.resources.every((resource) =>
						sourceResources.some(
							(prior) =>
								prior.kind === resource.kind && prior.uid === resource.uid,
						),
					) &&
					observed.resources.some(
						(resource) =>
							!sourceResources.some(
								(prior) =>
									prior.kind === resource.kind &&
									prior.resourceVersion === resource.resourceVersion &&
									prior.sdkTextOnly === resource.sdkTextOnly,
							),
					)
				)
					return { status: "observed" as const, resources: observed.resources };
			}
			const allocation = await allocationFor(
				claim.sandbox,
				source.policy,
				sourceDeployment,
				source.modelProjection,
				"stopped",
				source.sandbox.generation,
				source.resourceFence,
				false,
			);
			if (!recordDeletionProgress)
				throw new Error("Session Sandbox deletion CAS is unavailable");
			await closeSourceInstance(collectBeforeExecutorRetirement);
			const stopReceipt = await adapter.cleanup(allocation, sourceResources, {
				sourceGeneration: source.sandbox.generation,
				sourceResourceFence: source.resourceFence,
				targetGeneration: claim.sandbox.generation,
				targetResourceFence: claim.resourceFence,
				managementFence: lifecycle.authority.managementFence,
				deletionProgress,
				recordDeletionProgress,
				collectVolumeUsage: collectBeforeCleanup,
			});
			signal.throwIfAborted();
			return {
				status: "stopped" as const,
				sourceStop: checkpointReceipt(stopReceipt),
				resources: retainedResources(stopReceipt),
			};
		}
		const deployment = validateAgentWorkloadDesiredV1(claim.deployment);
		if (
			claim.operation !== "conversation.sandbox.reconcile.v1" ||
			deployment.agentId !== claim.sandbox.agentId ||
			deployment.configRevision !== claim.policy.configurationRevision ||
			deployment.workloadRevision !== claim.policy.workloadRevision ||
			deployment.imageDigest !== claim.policy.imageDigest ||
			claim.policy.namespace !== workload.policy.namespace ||
			!originalSessionResourcePolicy(
				workload.policy,
				claim.policy.resourceConfigurationHash,
			)
		)
			throw new Error("SessionSandbox verified policy is unavailable");
		const previous = claim.previousObservation?.resources ?? [];
		const preparedCheckpoint =
			claim.policy.workspaceCheckpoint && claim.desiredState === "running"
				? await options.checkpoints?.authorizeRestore(claim)
				: undefined;
		if (
			claim.policy.workspaceCheckpoint &&
			claim.desiredState === "running" &&
			!preparedCheckpoint
		)
			throw new WorkloadKubernetesError("policy");
		const retainedPVC = claim.lifecycle?.stopReceipt?.retainedPVC;
		if (retainedPVC && preparedCheckpoint?.sequence === 0)
			throw new WorkloadKubernetesError("policy");
		const policy =
			preparedCheckpoint && preparedCheckpoint.sequence > 0
				? { ...claim.policy, workspaceCheckpointRestore: preparedCheckpoint }
				: claim.policy;
		let ordinaryBinding: StandardTemplateModelBindingV1 | undefined;
		const source = claim.lifecycle?.source;
		const active = workload.paseoStdioCandidate;
		if (
			claim.desiredState === "running" &&
			claim.lifecycle?.stopReceipt &&
			source &&
			isDeepStrictEqual(source.sandbox, claim.sandbox) &&
			isDeepStrictEqual(source.deployment, deployment) &&
			isDeepStrictEqual(source.modelProjection, claim.modelProjection) &&
			active?.target.agentId === claim.sandbox.agentId &&
			active.target.runtimeRevision === policy.configurationRevision &&
			active.target.imageDigest === deployment.imageDigest &&
			active.target.configurationRevision ===
				(await readNamedPaseoConfigurationRevisionV1(
					workload,
					claim.sandbox.agentId,
				))
		) {
			const binding = validateRuntimeModelProjectionV4(
				claim.modelProjection,
			).standardTemplateBinding;
			const capacity = ordinarySessionCapacity(
				workload,
				policy.resourceConfigurationHash,
				binding,
			);
			if (
				binding.templateId === active.target.templateId &&
				binding.driver === active.driver &&
				capacity &&
				capacity.maximumConcurrentExecutions >=
					active.capacity.maximumConcurrentExecutions
			)
				ordinaryBinding = binding;
		}
		const allocation = await allocationFor(
			claim.sandbox,
			policy,
			deployment,
			claim.modelProjection,
			claim.desiredState,
			claim.sandbox.generation,
			claim.resourceFence,
			claim.desiredState === "running",
			previous.find((resource) => resource.kind === "Secret"),
			undefined,
			previous.find((resource) => resource.kind === "Sandbox") ??
				claim.lifecycle?.stopReceipt?.removed.find(
					({ resource }) => resource.kind === "Sandbox",
				)?.resource,
			ordinaryBinding,
		);
		if (claim.desiredState === "stopped") {
			if (!recordDeletionProgress)
				throw new Error("Session Sandbox deletion CAS is unavailable");
			const stopReceipt = await adapter.cleanup(allocation, previous, {
				sourceGeneration: claim.sandbox.generation,
				sourceResourceFence: claim.resourceFence,
				targetGeneration: claim.sandbox.generation,
				targetResourceFence: claim.resourceFence,
				managementFence: claim.lifecycle?.authority.managementFence,
				deletionProgress: claim.lifecycle?.deletionProgress,
				recordDeletionProgress,
				collectVolumeUsage:
					observeVolumeUsage &&
					(() => {
						const running = { ...allocation, desiredState: "running" as const };
						return collectSessionVolumeUsageV1({
							allocation: running,
							resources: previous,
							sessionCreatedAt: claim.sessionCreatedAt,
							modelProjection: claim.modelProjection,
							stopReason: "stop",
							verifySource: () => adapter.verifyVolumeSource(running, previous),
							record: observeVolumeUsage,
							fetch: workload.fetch ?? fetch,
							signal,
						});
					}),
			});
			signal.throwIfAborted();
			return {
				status: "stopped" as const,
				sourceStop: stopReceipt,
				resources: retainedResources(stopReceipt),
			};
		}
		const existingInstance =
			allocation.executorDrainIdentity && executorInstances
				? await executorInstances({ kind: "read" })
				: null;
		const approvals = workload.policy.executorInstanceStartupApprovals;
		if (
			allocation.executorDrainIdentity &&
			(existingInstance || approvals !== undefined)
		) {
			if (
				!executorInstances ||
				!options.executorIdentityIssuer ||
				!options.executorDrainStartupTimeoutMs ||
				!allocation.runtime?.sessionExecutor ||
				!approvals
			)
				throw new WorkloadKubernetesError("policy");
			if (
				!Array.isArray(approvals) ||
				approvals.length > 128 ||
				new Set(approvals.map((x) => x.imageDigest)).size !== approvals.length
			)
				throw new WorkloadKubernetesError("policy");
			const approval = approvals
				.map((x) => ExecutorInstanceStateV2Schema.shape.approval.parse(x))
				.find(
					(x) =>
						x.imageDigest ===
						allocation.runtime?.sessionExecutor?.binding.imageDigest,
				);
			if (!approval) throw new WorkloadKubernetesError("policy");
			const live = await workload.client.read<V1Pod>("Pod", allocation.podName);
			if (!existingInstance && live)
				throw new WorkloadKubernetesError("conflict");
			if (existingInstance?.state.phase === "retired") {
				if (
					live ||
					!workload.client.readMetadata ||
					(await workload.client.readMetadata(
						"Secret",
						existingInstance.state.startupRef,
					))
				)
					throw new WorkloadKubernetesError("conflict");
			}
			const prepared = await executorInstances({
				kind: "prepare",
				bindingDigest: codexSessionExecutorBindingDigestV1(
					allocation.runtime.sessionExecutor.binding,
				),
				configurationVersion: JSON.parse(allocation.runtime.modelConfiguration)
					.configVersion,
				timeoutMs: options.executorDrainStartupTimeoutMs,
				approval,
			});
			if (!prepared) throw new WorkloadKubernetesError("conflict");
			let instanceAllocation = {
				...allocation,
				executorInstance: prepared.state,
				executorStartupDeadline: prepared.state.expiresAt,
			};
			const control = createExecutorInstanceControlV2({
				client: workload.client,
				issuer: options.executorIdentityIssuer,
				allocation: instanceAllocation,
				ledger: executorInstances,
				signal,
			});
			if (
				live &&
				prepared.state.podUid &&
				live.metadata?.uid !== prepared.state.podUid
			)
				throw new WorkloadKubernetesError("conflict");
			if (
				prepared.state.phase === "closing" ||
				(prepared.state.podUid && !live) ||
				(!prepared.state.adoption && Date.now() >= prepared.state.expiresAt)
			) {
				if (live && !prepared.state.podUid) await control.bindForCleanup(live);
				await control.retire();
				return {
					status: "unknown",
					failureCode: "runtime.executor_identity_timeout",
					resources: previous.filter((r) => r.kind === "PersistentVolumeClaim"),
				};
			}
			if (claim.lifecycle?.stopReceipt?.retainedPVC && !preparedCheckpoint)
				await adapter.prepareRetainedPVC(allocation, claim.lifecycle, previous);
			await adapter.apply(instanceAllocation, previous, control);
			const current = control.current();
			if (!current) throw new WorkloadKubernetesError("unavailable");
			instanceAllocation = { ...instanceAllocation, executorInstance: current };
			if (!current.adoption && Date.now() >= current.expiresAt) {
				await control.retire();
				return {
					status: "unknown",
					failureCode: "runtime.executor_identity_timeout",
					resources: previous.filter((r) => r.kind === "PersistentVolumeClaim"),
				};
			}
			return adapter.observe(instanceAllocation, previous);
		}

		const recordedPod = previous.find((resource) => resource.kind === "Pod");
		// A ready replacement owns its current UIDs; an older stop receipt cannot replace them again.
		const preparedReplacement =
			claim.previousObservation?.status === "ready" &&
			claim.lifecycle?.preparation?.generation === claim.sandbox.generation &&
			claim.lifecycle.preparation.resourceFence === claim.resourceFence &&
			!claim.lifecycle.stopReceipt?.removed.some(
				({ resource }) =>
					resource.kind === "Pod" && resource.uid === recordedPod?.uid,
			);
		if (
			(!claim.lifecycle || preparedReplacement) &&
			recordedPod &&
			(!allocation.executorDrainIdentity ||
				claim.previousObservation?.status === "ready")
		) {
			const livePod = await workload.client.read("Pod", recordedPod.name);
			if (
				!livePod ||
				(allocation.podController && livePod.metadata?.uid !== recordedPod.uid)
			) {
				signal.throwIfAborted();
				if (livePod) {
					const sandbox = previous.find(
						(resource) => resource.kind === "Sandbox",
					);
					if (
						!sandbox ||
						recordedPod.controllerUid !== sandbox.uid ||
						!isOwnedCoreSessionPodV1(livePod, allocation, sandbox)
					)
						throw new WorkloadKubernetesError("conflict");
				}
				return {
					status: "unknown" as const,
					failureCode: "sandbox.pod_lost" as const,
					resources: previous,
				};
			}
			signal.throwIfAborted();
		}
		let previousForApply = previous;
		let deploymentAllocation = allocation;
		if (allocation.executorDrainIdentity) {
			const timeout = options.executorDrainStartupTimeoutMs;
			if (!timeout || !recordExecutorStartup)
				throw new WorkloadKubernetesError("policy");
			const executorStartupDeadline = await recordExecutorStartup(
				`${allocation.podName}-executor-${allocation.resourceFence}`,
				timeout,
			);
			signal.throwIfAborted();
			if (executorStartupDeadline === null)
				throw new WorkloadKubernetesError("conflict");
			deploymentAllocation = { ...allocation, executorStartupDeadline };
		}
		const retireExpired = async () => {
			if (
				!recordExecutorRetirement ||
				claim.previousObservation?.status === "ready"
			)
				throw new WorkloadKubernetesError("conflict");
			const resources = await adapter.retireExpiredExecutorStartup(
				deploymentAllocation,
				previousForApply,
				recordExecutorRetirement,
				signal,
			);
			signal.throwIfAborted();
			return {
				status: "unknown" as const,
				failureCode: "runtime.executor_identity_timeout" as const,
				resources,
			};
		};
		const firstExecutorDeadline =
			claim.previousObservation?.status === "ready"
				? undefined
				: deploymentAllocation.executorStartupDeadline;
		if (firstExecutorDeadline !== undefined) {
			const retirementPending = await readExecutorRetirement?.();
			signal.throwIfAborted();
			if (retirementPending || Date.now() >= firstExecutorDeadline)
				return retireExpired();
			const pod = await workload.client.read<V1Pod>("Pod", allocation.podName);
			if (recordedPod && !pod)
				return {
					status: "unknown" as const,
					failureCode: "sandbox.pod_lost" as const,
					resources: previous,
				};
		}
		// 没有保留 PVC 的回执（#2918）按新建准备；旧来源 UID 只在首次替换时排除。
		if (claim.lifecycle?.stopReceipt?.retainedPVC && !preparedCheckpoint) {
			await adapter.prepareRetainedPVC(allocation, claim.lifecycle, previous);
			signal.throwIfAborted();
			previousForApply = preparedReplacement ? previous : [];
		}

		try {
			await adapter.apply(deploymentAllocation, previousForApply);
		} catch (error) {
			if (!(error instanceof SessionExecutorStartupExpiredV1)) throw error;
			return retireExpired();
		}

		signal.throwIfAborted();
		// One complete observe per claim; normal prepare pacing is durable in Store.
		// Keep the lease/abort/CAS boundary here and let the next claim use the
		// persisted generation/fence audit anchor instead of a hot in-lease loop.
		const observed = await adapter.observe(
			deploymentAllocation,
			previousForApply,
			"business",
			preparedCheckpoint && options.checkpointSigning && options.checkpoints
				? (proof) =>
						confirmWorkspaceCheckpointRestoreV1({
							allocation: deploymentAllocation,
							claim,
							intentId: preparedCheckpoint.operationId,
							proof,
							signing:
								options.checkpointSigning as ConversationRuntimeOptionsV2["signing"],
							client: workload.client,
							getLeaseExpiry: async () =>
								options.checkpoints?.readControlLease(claim),
							fetch: workload.fetch ?? fetch,
							signal,
						})
				: undefined,
		);
		if (
			firstExecutorDeadline !== undefined &&
			Date.now() >= firstExecutorDeadline
		)
			return retireExpired();
		return observed;
	};
}
