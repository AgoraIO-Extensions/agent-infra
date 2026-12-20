import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { discoverRuntimeBrowserCapabilityV1 } from "@agent-infra/agent-runtime";
import { MultiServiceManifestDocumentV1Schema } from "@agent-infra/contracts/pilot";
import {
	type BrowserCapabilityBindingV1,
	BrowserCapabilityBindingV1Schema,
	BrowserCapabilityProjectionV1Schema,
	RuntimeCapabilitiesV1Schema,
	type WorkloadReadinessRequestV1,
} from "@agent-infra/contracts/runtime";
import {
	type AgentWorkloadDesiredV1,
	type PlatformSecretRecordV1,
	RuntimeCapabilitySetV1Schema,
	resolveRuntimeManifestCapabilitiesV1,
	validateAgentWorkloadDesiredV1,
	validateImageRegistryAdmissionResultV1,
	validatePlatformSecretRecordV1,
} from "@agent-infra/contracts/workload";
import type { ImageRegistryAdapterV1 } from "@agent-infra/image-registry";
import {
	allowsSdkSessionWriteV1,
	type ClaudePaseoCandidateBindingV1,
	isCodexSdkSessionBindingV1,
	type ModelAccessValidatorV1,
	type ModelCatalogAdapterV1,
	ModelConfigurationErrorV1,
	type PaseoStdioCandidateBindingV1,
	paseoStdioCandidateIdentityV1,
	projectRuntimeModelConfigurationV1,
	projectRuntimeModelConfigurationV4,
	resolveClaudePaseoCandidateModelBindingV1,
	revalidateRuntimeModelCatalogV1,
	revalidateRuntimeModelCatalogV4,
	type SdkSessionWriteApprovalV1,
	type StandardTemplateModelBindingV1,
	standardTemplateModelBindingV1,
	validateRuntimeModelProjectionV1,
	validateRuntimeModelProjectionV4,
	validateStandardTemplateModelBindingsV1,
} from "@agent-infra/model-catalog";
import {
	cleanupUnactivatedSecretCandidateV1,
	createSecretActivationUseCaseV1,
	hasUnverifiedWorkloadSecretRecoveryV1,
	immutableSecretNameV1,
	inheritWorkloadSecretRecoveriesV1,
	isRejectedWorkloadRouteClosedForCertificateV1,
	matchingWorkloadExecutionCapacityV1,
	openCodeCompanionResourceProfileRefV1,
	parseWorkloadExecutionCapacityV1,
	parseWorkloadSecretRecoveriesV1,
	planMissingWorkloadSecretRecoveryV1,
	resolveNewSessionCapacityV1,
	resolveWorkloadCapacityForTemplateV1,
	type SecretActivationDecryptorPortV1,
	type SecretActivationReferenceV1,
	type SessionRecoveryConversationAdmissionsV1,
	sessionSandboxReserveDigestV1,
	workloadResourceConfigurationHashV1 as sharedWorkloadResourceConfigurationHashV1,
	validateWorkloadSecretRecoverySourcesV1,
	type WorkloadCapabilitiesV1,
	type WorkloadExecutionCapacityV1,
	WorkloadPreflightRejectedErrorV1,
	type WorkloadReconciliationInputV1,
	type WorkloadReconciliationStateV1,
	type WorkloadRuntimePortV1,
	type WorkloadSecretBindingV1,
	type WorkloadSecretRecoverySourceV1,
	type WorkloadSecretRecoveryV1,
	workloadSecretRecoveriesV1,
} from "@agent-infra/platform-core";
import type { V1Secret, V1StatefulSet } from "@kubernetes/client-node";
import { parseAllDocuments } from "yaml";
import { composeSingleImageAgentWorkloadDesiredV1 } from "./agent-workload-desired.js";
import {
	deniedStandardBrowserRelease,
	type ReadStandardBrowserRelease,
} from "./browser-release-admission.js";
import { validateCodexSessionExecutorPolicyV1 } from "./codex-session-executor.js";
import {
	type WorkerKubernetesClientV1,
	WorkloadKubernetesError,
} from "./kubernetes-client.js";
import {
	createKubernetesRuntimeAdapterV1,
	type KubernetesWorkloadPolicyV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-adapter.js";
import { frozenSkillHubDeliveryImageV1 } from "./kubernetes-runtime-skill-mount.js";
import type { createSessionMaintenanceViews } from "./maintenance-session-view.js";
import type { MultiServiceHealthDiagnosticV1 } from "./multi-service-runtime.js";
import {
	createMultiServiceRuntimeOperations,
	isMultiService,
	type MultiServiceDesired,
} from "./multi-service-runtime.js";
import { runtimeFetch } from "./runtime-transport.js";
import { matchesSigCoreSdkTrialBinding } from "./sig-core-sdk-trial.js";
import {
	readNamedPaseoConfigurationRevisionV1,
	readStdioWorkloadBindingForOrdinarySessionV1,
	type WorkerSingleAgentTemplateReleaseV1,
	type WorkerTemplateBindingSourceV1,
	workerTemplateBindingsForAgentV1,
} from "./single-agent-template-binding.js";
import {
	validateWorkloadSkillMaterializationV1,
	type WorkloadSkillMaterializationResultV1,
	type WorkloadSkillMaterializerV1,
} from "./skill-materialization.js";
import { createWorkloadHostnameCertificatesV1 } from "./workload-hostname-certificates.js";
import { requireWorkspaceSnapshotEgressV1 } from "./workload-network.js";
import {
	isTransientProbeStatusV1,
	WorkloadProbeIncompleteErrorV1,
	workloadProbeIncompleteReasonV1,
} from "./workload-probe-failure.js";
import {
	assertWorkloadPublicRouteV1,
	publicBasePathEnvironmentV1,
	workloadInteractionRouteV1,
	workloadPublicRouteV1,
} from "./workload-public-route.js";
import { WorkloadStepErrorV1 } from "./workload-step-failure.js";
import type {
	WorkspaceSnapshotMaterializerInputV1,
	WorkspaceSnapshotPodProjectionV1,
} from "./workspace-snapshot-materializer.js";
import type { WorkspaceSnapshotObservationCallbackV1 } from "./workspace-snapshot-observation.js";
import { writeWorkspaceSnapshotSecretV1 } from "./workspace-snapshot-secret.js";

type SessionBrowserScope = BrowserCapabilityBindingV1 & {
	readonly sessionUserId?: string;
};

export type WorkloadBrowserBindingResolverV1 = (input: {
	readonly agentId: string;
	readonly workloadRevision: number;
	readonly fence: number;
	readonly imageDigest: string;
	readonly manifest: AgentWorkloadDesiredV1["runtimeManifest"];
}) => BrowserCapabilityBindingV1 | undefined;

/**
 * Platform DB ciphertext for custom Session Owner Secrets (Engineering Spec
 * §10.1.1, #3938). It returns encrypted records only; the Worker decrypts.
 */
export interface SessionOwnerSecretSourceV1 {
	archiveConfigurationSecrets?(input: {
		readonly agentId: string;
		readonly configurationRevision: number;
	}): Promise<
		readonly {
			readonly name: string;
			readonly secretId: string;
			readonly version: number;
			readonly isSet: boolean;
		}[]
	>;

	resolve(input: {
		readonly agentId: string;
		readonly references: readonly AgentWorkloadDesiredV1["secretRefs"][number][];
	}): Promise<readonly unknown[]>;
	auditDecryption(input: {
		readonly agentId: string;
		readonly secretId: string;
		readonly wrappingKeyVersion: string;
		readonly outcome: "succeeded" | "rejected";
		readonly traceId: string;
		readonly requestId: string;
		readonly workerId: string;
	}): Promise<void>;
}

export interface WorkloadRuntimeOptionsV1 {
	readonly holdCandidateDecision?: import("./conversation-runtime.js").ConversationRuntimeOptionsV2["holdCandidateDecision"];
	readonly readStandardTemplateReleaseAuthority?: WorkerTemplateBindingSourceV1["readStandardTemplateReleaseAuthority"];
	readonly maintenanceViews?: ReturnType<typeof createSessionMaintenanceViews>;
	readonly readMaintenanceBinding?: import("@agent-infra/platform-store").PostgresAgentConfigurationQueryV1["readSessionMaintenanceBinding"];
	/** Deployment-owned service token used only for Codex container-boundary attestations. */
	readonly containerBoundaryServiceToken?: string;
	readonly workerId: string;
	readonly client: WorkerKubernetesClientV1;
	readonly policy: KubernetesWorkloadPolicyV1;
	/**
	 * Current persistent Connection source check (Spec §13.5.7). Called before a cached
	 * static or shared Consumer snapshot is delivered to a running Pod; false or a
	 * thrown error closes that delivery. Stop, drain, cleanup and control never call it.
	 */
	readonly connectionDeliveryCurrent?: (agentId: string) => Promise<boolean>;
	/** A successful current read proves this Agent never selected a persistent Consumer. */
	readonly connectionUnconfiguredCurrent?: (
		agentId: string,
	) => Promise<boolean>;
	/** Current verified Owner manual route with the approved empty install receiver. */
	readonly connectionManualCurrent?: (agentId: string) => Promise<boolean>;
	readonly registry: ImageRegistryAdapterV1;
	readonly admissionPolicyRef: string;
	readonly registrySubjectRef: string;
	/** Workload-only decryptor supports Store-authorized current and active-origin records. */
	readonly decryptor: SecretActivationDecryptorPortV1;
	/** Without it, custom platform-adapter Sessions fail closed. */
	readonly sessionOwnerSecrets?: SessionOwnerSecretSourceV1;
	readonly modelCatalog?: ModelCatalogAdapterV1;
	readonly modelAccess?: ModelAccessValidatorV1;
	/** Explicit trusted deployment rollout for keyless Codex configurations. */
	readonly runtimeModelVersion?: 4;
	/** Trusted template/digest profiles; an explicit empty list supports custom Agents only. */
	readonly singleAgentTemplateRelease?: WorkerSingleAgentTemplateReleaseV1;
	readonly claudePaseoCandidate?: ClaudePaseoCandidateBindingV1;
	readonly paseoStdioCandidate?: PaseoStdioCandidateBindingV1;
	readonly committedTemplateReleases?: ReadonlyMap<
		string,
		WorkerSingleAgentTemplateReleaseV1
	>;
	readonly templateModelBindings: readonly StandardTemplateModelBindingV1[];
	readonly executionCapacityProfiles?: readonly WorkloadExecutionCapacityV1[];
	readonly sdkSessionWriteApprovals?: readonly SdkSessionWriteApprovalV1[];
	/** Trusted deployment-owned fixed Skill materialization; failures reject preflight. */
	readonly skillMaterializer?: WorkloadSkillMaterializerV1;
	readonly fetch?: typeof fetch;
	/** Deployment-owned Session binding for the current Browser Sandbox. */
	readonly browserBinding?: WorkloadBrowserBindingResolverV1;
	readonly readStandardBrowserRelease?: ReadStandardBrowserRelease;
	/** Server-derived snapshot projection; request/runtime/annotation inputs are never accepted. */
	readonly workspaceSnapshotProjection?: WorkspaceSnapshotPodProjectionV1;
	readonly onWorkspaceSnapshot?: WorkspaceSnapshotObservationCallbackV1;
	/** Resolves persisted snapshot bindings to immutable materializer inputs. */
	readonly workspaceSnapshotResolver?: ((input: {
		readonly agentId: string;
		readonly configurationRevision: number;
		readonly workloadRevision: number;
		readonly fence: number;
		readonly bindings: readonly { snapshotId: string; name: string }[];
	}) => Promise<{
		readonly inputs: readonly WorkspaceSnapshotMaterializerInputV1[];
		readonly projection?: WorkspaceSnapshotPodProjectionV1;
	}>) & {
		readonly project?: (
			snapshots: readonly Omit<
				WorkspaceSnapshotMaterializerInputV1,
				"signedUrl" | "expiresAt"
			>[],
			scope: { agentId: string; configurationRevision: number },
		) => WorkspaceSnapshotPodProjectionV1;
	};
	/** Bounded multi-service health facts; recording is observational only. */
	readonly onHealthDiagnostic?: (
		diagnostic: MultiServiceHealthDiagnosticV1,
	) => void;
	readonly probeRuntime: (input: {
		readonly agentId: string;
		readonly workloadRevision: number;
		readonly baseUrl: string;
		readonly fence: number;
		readonly imageDigest: string;
		readonly manifest: AgentWorkloadDesiredV1["runtimeManifest"];
		readonly browserRelease?: WorkloadReadinessRequestV1["browserRelease"];
		readonly candidateReadinessDecision?: import("./conversation-runtime.js").CandidateReadinessDecisionV1;
		/** Store-owned Sandbox identifier supplied only after live Service identity verification. */
		readonly sessionSandboxId?: string;
		readonly registeredSessionPodUid?: string;
		/** Original Session target and its live transport authentication, supplied by the archive resolver. */
		readonly archiveSession?: {
			readonly sandboxId: string;
			readonly serviceToken: string;
			readonly minimumIssuedAt?: number;
		};
		readonly browserBinding?: {
			readonly agentId: string;
			readonly sessionId: string;
			readonly sessionGeneration: number;
			readonly resourceFence: number;
			readonly workloadRevision: number;
			readonly imageDigest: string;
		};
		readonly signal: AbortSignal;
	}) => Promise<{
		readonly core: "passed" | "failed";
		readonly capabilities: unknown;
	}>;
	/** Credential-free record of each failed Workload probe (#2046). */
	readonly onProbeFailure?: (failure: WorkloadProbeFailureV1) => void;
	/** Credential-free timing/count evidence for readiness CPU investigation (#3303). */
	readonly onProbe?: (observation: WorkloadProbeObservationV1) => void;
	/**
	 * 同一 Worker 进程内 Workload 监测与会话路由共享的 readiness 记录（#1889）。
	 * 未提供时每个实例使用自己的记录，只复用本实例最近一次完整探测的结果。
	 */
	readonly readinessLedger?: WorkloadReadinessLedgerV1;
}

/** 一次通过的签名 readiness 所绑定的实际 Workload（#1889）。 */
export interface WorkloadReadinessBindingV1 {
	readonly agentId: string;
	readonly workloadUid: string;
	readonly workloadGeneration: number;
	readonly workloadRevision: number;
	readonly fence: number;
}

export interface WorkloadReadinessPassV1 {
	readonly podUid: string;
	readonly passedAt: number;
}

function parseMultiServiceManifest(input: string) {
	const documents = parseAllDocuments(input, {
		prettyErrors: false,
		maxAliasCount: 0,
	} as never);
	if (documents.length !== 1 || documents[0]?.errors.length) throw new Error();
	return MultiServiceManifestDocumentV1Schema.parse(documents[0]?.toJSON());
}

/**
 * 记录每个 Agent 最近一次通过的签名 readiness 及其 Pod。每个 Agent 只保留一条，
 * Workload 绑定不一致即视为没有记录；任何一次未通过的观测都会清除该 Agent 的记录。
 */
export interface WorkloadReadinessLedgerV1 {
	record(
		binding: WorkloadReadinessBindingV1,
		pass: WorkloadReadinessPassV1,
	): void;
	lookup(
		binding: WorkloadReadinessBindingV1,
	): WorkloadReadinessPassV1 | undefined;
	forget(agentId: string): void;
}

export function createWorkloadReadinessLedgerV1(): WorkloadReadinessLedgerV1 {
	const entries = new Map<
		string,
		{
			readonly binding: WorkloadReadinessBindingV1;
			readonly pass: WorkloadReadinessPassV1;
		}
	>();
	return {
		record(binding, pass) {
			entries.set(binding.agentId, {
				binding: { ...binding },
				pass: { ...pass },
			});
		},
		lookup(binding) {
			const entry = entries.get(binding.agentId);
			return entry && isDeepStrictEqual(entry.binding, binding)
				? { ...entry.pass }
				: undefined;
		},
		forget(agentId) {
			entries.delete(agentId);
		},
	};
}

/**
 * 排空复用 readiness 的有效期：不超过一个 Workload 监测周期，与 Store
 * 默认 `monitorDelayMs`（30 s）一致。
 */
export const drainReadinessMaxAgeMs = 30_000;

export interface WorkloadProbeFailureV1 {
	readonly agentId: string;
	readonly workloadRevision: number;
	readonly stage: "health" | "readiness";
	/** `timeout`/`connection` never answered; `unavailable` answered 5xx;
	 * `response` answered unhealthy. */
	readonly reason: "timeout" | "connection" | "unavailable" | "response";
}

export interface WorkloadProbeObservationV1 {
	readonly agentId: string;
	readonly workloadRevision: number;
	readonly stage: "health" | "readiness";
	readonly outcome: "passed" | "failed" | "reused";
	readonly durationMs: number;
	readonly reason?: WorkloadProbeFailureV1["reason"];
}

export function workloadResourceConfigurationHashV1(
	policy: WorkloadRuntimeOptionsV1["policy"],
): string {
	if (policy.codexSessionExecutor !== undefined)
		validateCodexSessionExecutorPolicyV1(policy.codexSessionExecutor);
	return sharedWorkloadResourceConfigurationHashV1(policy);
}

/** A compute default changes new allocations; the verified hash retains old placement. */
export function originalSessionResourcePolicy(
	policy: WorkloadRuntimeOptionsV1["policy"],
	hash: string,
): WorkloadRuntimeOptionsV1["policy"] | undefined {
	if (workloadResourceConfigurationHashV1(policy) === hash) return policy;
	const { sessionRuntimePlacement: _placement, ...base } = policy;
	for (const placement of [
		undefined,
		{ architecture: "amd64", compute: "acs" },
	] as const) {
		const candidate = {
			...base,
			...(placement ? { sessionRuntimePlacement: placement } : {}),
		};
		if (workloadResourceConfigurationHashV1(candidate) === hash)
			return candidate;
	}
	return undefined;
}

export function resolveWorkloadExecutionCapacityV1(
	options: WorkerCapacityPolicy,
	imageDigest: string,
	templateBinding?: StandardTemplateModelBindingV1,
): WorkloadExecutionCapacityV1 | undefined {
	workloadResourceConfigurationHashV1(options.policy);
	return resolveWorkloadCapacityForTemplateV1(
		options,
		imageDigest,
		templateBinding,
	);
}

type WorkerCapacityPolicy = Pick<
	WorkloadRuntimeOptionsV1,
	| "policy"
	| "executionCapacityProfiles"
	| "claudePaseoCandidate"
	| "paseoStdioCandidate"
	| "sdkSessionWriteApprovals"
>;

function capacityForBinding(
	options: WorkerCapacityPolicy,
	binding: StandardTemplateModelBindingV1 | undefined,
) {
	const candidate = binding?.paseoStdioCandidate
		? options.paseoStdioCandidate
		: options.claudePaseoCandidate;
	if (
		candidate &&
		binding?.templateId === candidate.target.templateId &&
		binding.imageDigest === candidate.target.imageDigest &&
		binding.transport === candidate.target.transport
	) {
		const profile = parseWorkloadExecutionCapacityV1(candidate.capacity);
		return { ...options, executionCapacityProfiles: [profile] };
	}
	return options;
}

export function isRetainedSessionCapacityCurrentV1(
	workload: WorkerCapacityPolicy,
	hash: string,
	verified: WorkloadExecutionCapacityV1,
): boolean {
	const policy = originalSessionResourcePolicy(workload.policy, hash);
	if (
		!policy ||
		!originalSessionResourcePolicy(
			workload.policy,
			verified.resourceConfigurationHash,
		)
	)
		return false;
	const baseRef = policy.resourceProfileRef;
	if (
		verified.resourceProfileRef !== baseRef &&
		verified.resourceProfileRef !==
			openCodeCompanionResourceProfileRefV1(baseRef)
	)
		return false;
	// The verified Agent already binds the measured profile (including its
	// companion class). Only the retained Session's resource hash can differ.
	const approval = matchingWorkloadExecutionCapacityV1(
		{ ...workload, policy },
		verified.imageDigest,
		[verified.resourceProfileRef],
	);
	return (
		!!approval &&
		approval.maximumConcurrentExecutions >= verified.maximumConcurrentExecutions
	);
}

/** Store admission and read-only Runtime queries use the same deployment inputs. */
export function createSessionSandboxWorkerPolicyV1(
	workload: WorkerCapacityPolicy & WorkerTemplateBindingSourceV1,
): import("@agent-infra/platform-store").SessionSandboxWorkerPolicyV1 {
	const sessionComputeCompatible = (retained: string, verified: string) =>
		!!originalSessionResourcePolicy(workload.policy, retained) &&
		!!originalSessionResourcePolicy(workload.policy, verified);
	return {
		namespace: workload.policy.namespace,
		resourceConfigurationHash: workloadResourceConfigurationHashV1(
			workload.policy,
		),
		sessionComputeCompatible,
		selectCapacityResourceHash(state, currentConfigurationRevision) {
			const verified = state.verified;
			const capacity = verified?.executionCapacity;
			if (
				!capacity ||
				capacity.imageDigest !== verified.configuration.source.imageDigest
			)
				return undefined;
			const bindings = workerTemplateBindingsForAgentV1(
				workload,
				state.agentId,
				currentConfigurationRevision,
			);
			const binding = verifiedCapacityTemplateBinding(bindings, state);
			if (
				(verified.configuration.source.kind === "standard" && !binding) ||
				!verifiedPreviewBindingCurrent(verified, binding)
			)
				return undefined;
			try {
				if (
					workload.sdkSessionWriteApprovals &&
					verified.configuration.source.kind === "standard" &&
					verified.configuration.source.templateId === "codex" &&
					!isDeepStrictEqual(
						binding,
						validateRuntimeModelProjectionV4(
							verified.modelProjection,
							verified.configuration,
						).standardTemplateBinding,
					)
				)
					return undefined;
				const selected = resolveNewSessionCapacityV1(
					capacityForBinding(workload, binding),
					capacity.imageDigest,
					binding,
					bindings,
				);
				if (
					!selected ||
					!allowsSdkSessionWriteV1(
						workload.sdkSessionWriteApprovals,
						binding,
						selected,
					) ||
					!allowsSdkSessionWriteV1(
						workload.sdkSessionWriteApprovals,
						binding,
						capacity,
					)
				)
					return undefined;
				if (isDeepStrictEqual(capacity, selected))
					return selected.resourceConfigurationHash;

				// A compute change can use a separately measured approval for a
				// new Session. The Agent's Dispatch limit remains its verified limit.
				if (
					(workload.sdkSessionWriteApprovals &&
						isCodexSdkSessionBindingV1(binding)) ||
					!isDeepStrictEqual(
						capacity,
						alternateCodexSessionCapacity(
							workload,
							binding,
							bindings,
							selected,
						),
					) ||
					!isDeepStrictEqual(
						binding,
						validateRuntimeModelProjectionV4(
							verified.modelProjection,
							verified.configuration,
						).standardTemplateBinding,
					)
				)
					return undefined;
				return selected.resourceConfigurationHash;
			} catch {
				return undefined;
			}
		},
		retainedCapacityCurrent: (hash, verified) =>
			isRetainedSessionCapacityCurrentV1(workload, hash, verified),
	};
}

function alternateCodexSessionCapacity(
	workload: WorkerCapacityPolicy,
	binding: StandardTemplateModelBindingV1 | undefined,
	bindings: readonly StandardTemplateModelBindingV1[],
	selected: WorkloadExecutionCapacityV1,
) {
	if (
		binding?.templateId !== "codex" ||
		binding.driver !== "codex" ||
		binding.transport !== "paseo-sdk-pod" ||
		workload.policy.codexSessionExecutor !== undefined ||
		bindings.filter(
			(entry) =>
				entry.templateId === binding.templateId &&
				entry.imageDigest === binding.imageDigest,
		).length !== 1
	)
		return undefined;
	const { sessionRuntimePlacement, ...eciPolicy } = workload.policy;
	const alternatePolicy = sessionRuntimePlacement
		? eciPolicy
		: {
				...eciPolicy,
				sessionRuntimePlacement: {
					compute: "acs",
					architecture: "amd64",
				} as const,
			};
	const alternate = resolveNewSessionCapacityV1(
		{ ...workload, policy: alternatePolicy },
		binding.imageDigest,
		binding,
		bindings,
	);
	return alternate &&
		selected.resourceProfileRef === alternate.resourceProfileRef &&
		selected.maximumConcurrentExecutions >=
			alternate.maximumConcurrentExecutions
		? alternate
		: undefined;
}

/** Only record exact capacity and template pairs accepted by the selected-capacity policy. */
export function sessionRecoveryConversationAdmissionsV1(
	workload: WorkerCapacityPolicy & WorkerTemplateBindingSourceV1,
): SessionRecoveryConversationAdmissionsV1 | undefined {
	const admissions = (bindings: readonly StandardTemplateModelBindingV1[]) => {
		const selected = new Set<string>();
		const results: string[] = [];
		for (const binding of bindings) {
			const key = JSON.stringify([binding.templateId, binding.imageDigest]);
			if (selected.has(key)) continue;
			selected.add(key);
			try {
				const capacity = resolveNewSessionCapacityV1(
					capacityForBinding(workload, binding),
					binding.imageDigest,
					binding,
					bindings,
				);
				if (
					capacity &&
					allowsSdkSessionWriteV1(
						workload.sdkSessionWriteApprovals,
						binding,
						capacity,
					)
				) {
					results.push(sessionSandboxReserveDigestV1([capacity, binding]));
					if (
						workload.sdkSessionWriteApprovals &&
						isCodexSdkSessionBindingV1(binding)
					)
						continue;
					const alternate = alternateCodexSessionCapacity(
						workload,
						binding,
						bindings,
						capacity,
					);
					if (alternate)
						results.push(
							sessionSandboxReserveDigestV1([
								alternate,
								binding,
								capacity.resourceConfigurationHash,
							]),
						);
				}
			} catch {
				// Invalid or ambiguous capacity provides no observation evidence.
			}
		}
		return results.sort();
	};
	const agentIds = new Set(workload.committedTemplateReleases?.keys());
	if (workload.singleAgentTemplateRelease)
		agentIds.add(workload.singleAgentTemplateRelease.target.agentId);
	const previewCandidate =
		workload.paseoStdioCandidate ?? workload.claudePaseoCandidate;
	if (previewCandidate) agentIds.add(previewCandidate.target.agentId);
	const defaults = admissions(workload.templateModelBindings ?? []);
	const scoped = Object.fromEntries(
		[...agentIds]
			.sort()
			.map((agentId) => [
				sessionSandboxReserveDigestV1(agentId),
				admissions(
					workerTemplateBindingsForAgentV1(
						workload,
						agentId,
						previewCandidate?.target.configurationRevision,
					),
				),
			]),
	);
	// Unbounded or unavailable proof cannot establish a current writer.
	const counts = Object.values(scoped);
	if (
		counts.length +
			counts.reduce(
				(total, entries) => total + entries.length,
				defaults.length,
			) >
		512
	)
		return undefined;
	return { defaults, scoped };
}

function verifiedCapacityTemplateBinding(
	bindings: readonly StandardTemplateModelBindingV1[],
	state: WorkloadReconciliationStateV1,
) {
	const source = state.verified?.configuration.source;
	return source?.kind === "standard"
		? bindings.find(
				(entry) =>
					entry.templateId === source.templateId &&
					entry.imageDigest === source.imageDigest,
			)
		: undefined;
}

function verifiedPreviewBindingCurrent(
	verified: WorkloadReconciliationStateV1["verified"],
	selected: StandardTemplateModelBindingV1 | undefined,
) {
	if (verified?.configuration.source.kind !== "standard") return true;
	try {
		const frozen = validateRuntimeModelProjectionV4(
			verified.modelProjection,
			verified.configuration,
		).standardTemplateBinding;
		return (
			(!frozen.claudePaseoScope &&
				!selected?.claudePaseoScope &&
				!frozen.paseoStdioCandidate &&
				!selected?.paseoStdioCandidate) ||
			isDeepStrictEqual(frozen, selected)
		);
	} catch {
		return !selected?.claudePaseoScope && !selected?.paseoStdioCandidate;
	}
}

/** Capacity approval can be withdrawn without preventing the original execution's controls. */
export function isWorkloadExecutionCapacityCurrentV1(
	options: WorkerCapacityPolicy & WorkerTemplateBindingSourceV1,
	state: WorkloadReconciliationStateV1,
	currentConfigurationRevision?: number,
): boolean {
	const binding = verifiedCapacityTemplateBinding(
		workerTemplateBindingsForAgentV1(
			options,
			state.agentId,
			currentConfigurationRevision,
		),
		state,
	);
	return verifiedWorkloadCapacityMatchesV1(options, state, binding);
}

function verifiedWorkloadCapacityMatchesV1(
	options: WorkerCapacityPolicy,
	state: WorkloadReconciliationStateV1,
	binding: StandardTemplateModelBindingV1 | undefined,
) {
	const persisted = state.verified?.executionCapacity;
	return (
		!!persisted &&
		verifiedPreviewBindingCurrent(state.verified, binding) &&
		isDeepStrictEqual(
			persisted,
			resolveWorkloadExecutionCapacityV1(
				capacityForBinding(options, binding),
				state.verified?.configuration.source.imageDigest ?? "",
				binding,
			),
		)
	);
}

function recordReference(
	record: PlatformSecretRecordV1,
): SecretActivationReferenceV1 {
	return {
		schemaVersion: 1,
		ownerType: record.ownerType,
		ownerId: record.ownerId,
		agentId: record.agentId,
		secretId: record.secretId,
		secretVersion: record.secretVersion,
		configRevision: record.configRevision,
		algorithmVersion: record.crypto.algorithmVersion,
		wrappingAlgorithmVersion: record.crypto.wrappingAlgorithmVersion,
		wrappingKeyVersion: record.crypto.wrappingKeyVersion,
		name: immutableSecretNameV1({
			...record,
			wrappingKeyVersion: record.crypto.wrappingKeyVersion,
			encryptedRecord: record,
			failureRetryable: null,
		}),
	};
}

function referencesMatch(
	expected: SecretActivationReferenceV1,
	actual: SecretActivationReferenceV1,
): boolean {
	return (
		expected.schemaVersion === actual.schemaVersion &&
		expected.ownerType === actual.ownerType &&
		expected.ownerId === actual.ownerId &&
		expected.agentId === actual.agentId &&
		expected.secretId === actual.secretId &&
		expected.secretVersion === actual.secretVersion &&
		expected.configRevision === actual.configRevision &&
		expected.algorithmVersion === actual.algorithmVersion &&
		expected.wrappingAlgorithmVersion === actual.wrappingAlgorithmVersion &&
		expected.wrappingKeyVersion === actual.wrappingKeyVersion &&
		expected.name === actual.name
	);
}

function recoverySourcesFor(
	bindings: readonly ResolvedWorkloadSecretBindingV1[],
): readonly WorkloadSecretRecoverySourceV1[] {
	return bindings.map(({ record }) => ({
		reference: recordReference(record),
		lifecycleState: record.lifecycleState,
		activationFence: activeSecretFence(record, recordReference(record)),
	}));
}

const recoveriesFor = workloadSecretRecoveriesV1;

function recoveryForReference(
	recoveries: readonly WorkloadSecretRecoveryV1[],
	reference: SecretActivationReferenceV1,
) {
	return recoveries.find((recovery) =>
		referencesMatch(recovery.sourceReference, reference),
	);
}

function pendingSecretRecoveries(state: WorkloadReconciliationStateV1) {
	return recoveriesFor(state).filter(
		(value) =>
			!(state.verified?.secretRecoveries ?? []).some((verified) =>
				referencesMatch(verified.reference, value.reference),
			),
	);
}

function recoveryActivationFence(recovery: WorkloadSecretRecoveryV1) {
	return recovery.identity
		? {
				...recovery.sourceActivationFence,
				kubernetesSecretName: recovery.reference.name,
				workloadUid: recovery.identity.uid,
				workloadGeneration: recovery.identity.generation,
				fence: recovery.fence,
			}
		: null;
}

function candidateWithRecoveries(
	candidate: WorkloadReconciliationStateV1["candidate"],
	values: readonly WorkloadSecretRecoveryV1[],
) {
	const secretRecoveries = parseWorkloadSecretRecoveriesV1(
		values,
		candidate.configuration.agentId,
	);
	const replaceReference = <
		T extends {
			secretId: string;
			secretVersion: number;
			configRevision: number;
			name: string;
		},
	>(
		reference: T,
	): T => {
		const match = secretRecoveries.find(
			({ sourceReference }) =>
				sourceReference.secretId === reference.secretId &&
				sourceReference.secretVersion === reference.secretVersion &&
				sourceReference.configRevision === reference.configRevision,
		);
		return match ? { ...reference, name: match.reference.name } : reference;
	};
	const deployment = validateAgentWorkloadDesiredV1(candidate.deployment);
	let modelProjection = candidate.modelProjection;
	if (
		modelProjection !== undefined &&
		validateRuntimeModelProjectionVersion(modelProjection) === 1
	) {
		const { fingerprint: _, ...content } = validateRuntimeModelProjectionV1(
			modelProjection,
			candidate.configuration.schemaVersion === 2
				? candidate.configuration
				: undefined,
		);
		const next = {
			...content,
			options: content.options.map((option) => ({
				...option,
				secretRef: replaceReference(option.secretRef),
			})),
		};
		modelProjection = validateRuntimeModelProjectionV1(
			{
				...next,
				fingerprint: createHash("sha256")
					.update(JSON.stringify(next))
					.digest("hex"),
			},
			candidate.configuration.schemaVersion === 2
				? candidate.configuration
				: undefined,
		);
	}
	return {
		...candidate,
		secretRecoveries,
		deployment: validateAgentWorkloadDesiredV1({
			...deployment,
			secretRefs: deployment.secretRefs.map(replaceReference),
		}),
		...(modelProjection !== undefined ? { modelProjection } : {}),
	};
}

function validateRuntimeModelProjectionVersion(projection: unknown) {
	return projection &&
		typeof projection === "object" &&
		"schemaVersion" in projection
		? projection.schemaVersion
		: undefined;
}

function cleanupActivationFence(
	record: PlatformSecretRecordV1,
	reference: SecretActivationReferenceV1,
) {
	if (record.lifecycleState === "pending") return undefined;
	if (
		record.lifecycleState !== "applying" &&
		record.lifecycleState !== "observed"
	)
		return null;
	const { kubernetesSecretRef, activationFence } = record;
	if (
		!referencesMatch(reference, kubernetesSecretRef) ||
		activationFence.agentId !== reference.agentId ||
		activationFence.secretId !== reference.secretId ||
		activationFence.secretVersion !== reference.secretVersion ||
		activationFence.configRevision !== reference.configRevision ||
		activationFence.kubernetesSecretName !== reference.name
	)
		return null;
	return activationFence;
}

function activeSecretFence(
	record: PlatformSecretRecordV1,
	reference: SecretActivationReferenceV1,
) {
	if (record.lifecycleState !== "active") return null;
	const { kubernetesSecretRef, activationFence } = record;
	if (
		!referencesMatch(reference, kubernetesSecretRef) ||
		activationFence.agentId !== reference.agentId ||
		activationFence.secretId !== reference.secretId ||
		activationFence.secretVersion !== reference.secretVersion ||
		activationFence.configRevision !== reference.configRevision ||
		activationFence.kubernetesSecretName !== reference.name
	)
		return null;
	return activationFence;
}

function expectedSecrets(
	state: WorkloadReconciliationStateV1,
	keylessModel = false,
): readonly {
	readonly secretId: string;
	readonly version: number;
	readonly name: string;
}[] {
	const configuration = state.candidate.configuration;
	return [
		...configuration.secrets
			.filter((secret) => secret.isSet)
			.map((secret) => ({
				secretId: secret.secretId,
				version: secret.version,
				name: secret.name,
			})),
		...(keylessModel
			? []
			: configuration.schemaVersion === 2
				? (configuration.modelConfiguration?.options
						.filter((option) => option.credential.isSet)
						.map((option) => ({
							secretId: option.credential.secretId,
							version: option.credential.version,
							name: `model:${option.optionId}`,
						})) ?? [])
				: []),
	];
}

type ResolvedWorkloadSecretBindingV1 = {
	readonly materialization: WorkloadSecretBindingV1["materialization"];
	readonly record: PlatformSecretRecordV1;
};

function secretDataKey(name: string): string {
	if (!name.startsWith("model:")) return name;
	return `MODEL_CREDENTIAL_${createHash("sha256")
		.update(name)
		.digest("hex")
		.toUpperCase()}`;
}

function validateSecretDataKeys(
	configuration: WorkloadReconciliationStateV1["candidate"]["configuration"],
	bindings: readonly ResolvedWorkloadSecretBindingV1[],
): void {
	// Owner-supplied environment, including Secret-backed names, must not alter
	// the native loader before the trusted Runtime launcher can run. NODE_ENV is
	// an ordinary application setting and remains allowed.
	if (
		[
			...configuration.environment,
			...configuration.secrets,
			...bindings.map(({ record }) => record),
		].some(
			({ name }) =>
				name.startsWith("LD_") ||
				name.startsWith("DYLD_") ||
				[
					"NODE_OPTIONS",
					"NODE_DEBUG",
					"NODE_DEBUG_NATIVE",
					"NODE_V8_COVERAGE",
					"NODE_PATH",
					"PATH",
				].includes(name),
		)
	)
		throw new WorkloadPreflightRejectedErrorV1();
	const environmentNames = new Set(
		configuration.environment.map(({ name }) => name),
	);
	const secretDataKeys = new Set<string>();
	for (const { record } of bindings) {
		const key = secretDataKey(record.name);
		if (environmentNames.has(key) || secretDataKeys.has(key))
			throw new WorkloadPreflightRejectedErrorV1();
		secretDataKeys.add(key);
	}
}

function bindingsFor(
	state: WorkloadReconciliationStateV1,
	input: WorkloadReconciliationInputV1,
	keylessModel = false,
): ResolvedWorkloadSecretBindingV1[] {
	const configuration = state.candidate.configuration;
	const expected = expectedSecrets(state, keylessModel);
	const bindings = (input.secrets?.bindings ?? []).map(
		({ materialization, record }) => ({
			materialization,
			record: validatePlatformSecretRecordV1(record),
		}),
	);
	const resolved = [
		...new Map(
			expected.map((secret) => {
				const matches = bindings.filter(
					({ record }) =>
						record.agentId === state.agentId &&
						record.secretId === secret.secretId &&
						record.secretVersion === secret.version &&
						record.name === secret.name,
				);
				if (matches.length !== 1)
					throw new Error("Workload Secret is unavailable");
				const binding = matches[0];
				if (!binding) throw new Error("Workload Secret is unavailable");
				const record = binding.record;
				if (
					(binding.materialization === "current" &&
						record.configRevision !== configuration.revision) ||
					(binding.materialization === "active-origin" &&
						(record.configRevision >= configuration.revision ||
							record.lifecycleState !== "active"))
				)
					throw new Error("Workload Secret is unavailable");
				return [
					`${record.secretId}:${record.secretVersion}:${record.name}`,
					{ ...binding, record },
				] as const;
			}),
		).values(),
	];
	validateWorkloadSecretRecoverySourcesV1(
		state,
		input.management,
		recoverySourcesFor(resolved),
	);
	return resolved;
}

/**
 * 排空路径可复用 Monitor readiness 缓存的命令白名单。
 * 这些命令在同一 Execution 排空中反复执行，签名 readiness 是性能瓶颈；
 * turn.submit / turn.supplement / session.status / control 用途始终做完整探测。
 */
export const drainCacheableCommands = new Set([
	"events.persist",
	"events.ack",
	"execution.renew",
] as const);

export function createWorkloadRuntimeV1(
	options: WorkloadRuntimeOptionsV1,
): WorkloadRuntimePortV1 & {
	runReconciliationStep<T>(
		state: WorkloadReconciliationStateV1 | null,
		step: () => Promise<T>,
		onRegisteredPod?: (uid: string) => void,
	): Promise<T>;
	observeVerifiedControl(
		state: WorkloadReconciliationStateV1,
	): ReturnType<WorkloadRuntimePortV1["observe"]>;
	/** Bounded control preflight: route/health only, without a readiness Grant. */
	observeVerifiedControlRoute(
		state: WorkloadReconciliationStateV1,
	): ReturnType<WorkloadRuntimePortV1["observe"]>;
	observeVerifiedArchiveRoute(
		state: WorkloadReconciliationStateV1,
	): ReturnType<WorkloadRuntimePortV1["observe"]>;
	observeSession(
		state: WorkloadReconciliationStateV1,
		browserBinding: SessionBrowserScope,
		expectedPodUid?: string,
	): ReturnType<WorkloadRuntimePortV1["observe"]>;
	observeInstalledStdioForOrdinarySession(
		state: WorkloadReconciliationStateV1,
		installedBinding: StandardTemplateModelBindingV1,
		expectedPodUid?: string,
	): ReturnType<WorkloadRuntimePortV1["observe"]>;
	/**
	 * 排空路径轻量路由复核：缓存命中时跳过签名 readiness，仅核对 Kubernetes
	 * 实际路由、所有权/漂移与 Pod 就绪（保留 /healthz）。
	 * 记录来自同进程 Workload 监测（或本实例）最近一次通过的签名 readiness，
	 * 绑定 Pod UID、generation、Workload revision 和 fence，有效期不超过
	 * drainReadinessMaxAgeMs（一个监测周期，30 s）。任何绑定不匹配、超期、phase 非
	 * ready、attempts 非 0 或缺失记录时退回完整签名 readiness（fail-closed）。
	 * 仅供 business purpose 排空命令（events.persist / events.ack /
	 * execution.renew）使用；turn.submit / supplement / control 不得调用此方法。
	 */
	observeForDrain(
		state: WorkloadReconciliationStateV1,
		browserBinding?: SessionBrowserScope,
		expectedPodUid?: string,
	): ReturnType<WorkloadRuntimePortV1["observe"]>;
} {
	if (!Array.isArray(options.templateModelBindings))
		throw new TypeError("Template model bindings are required");
	const templateModelBindings = validateStandardTemplateModelBindingsV1(
		options.templateModelBindings,
	);
	if (templateModelBindings.some((binding) => binding.paseoStdioCandidate))
		throw new TypeError(
			"Standard template bindings cannot select the preview candidate",
		);
	const catalog = {
		policy: options.policy,
		templateModelBindings,
		committedTemplateReleases: options.committedTemplateReleases,
		singleAgentTemplateRelease: structuredClone(
			options.singleAgentTemplateRelease,
		),
		claudePaseoCandidate: options.claudePaseoCandidate,
		paseoStdioCandidate: options.paseoStdioCandidate,
		readStandardTemplateReleaseAuthority:
			options.readStandardTemplateReleaseAuthority,
	};
	const previewCandidate =
		options.paseoStdioCandidate ?? options.claudePaseoCandidate;
	const currentNamedPaseoRevision = (agentId: string) =>
		readNamedPaseoConfigurationRevisionV1(catalog, agentId);
	const bindingsForAgent = (
		agentId: string,
		currentConfigurationRevision?: number,
	) =>
		workerTemplateBindingsForAgentV1(
			catalog,
			agentId,
			currentConfigurationRevision,
		);

	const multiServiceFor = (state: WorkloadReconciliationStateV1) =>
		createMultiServiceRuntimeOperations({
			client: options.client,
			policy: {
				...options.policy,
				workspaceSnapshotProjection:
					snapshotProjections.get(state) ?? options.workspaceSnapshotProjection,
			},
			onHealthDiagnostic: options.onHealthDiagnostic,
			onWorkspaceSnapshot: options.onWorkspaceSnapshot,
		});
	const hostnameCertificates = createWorkloadHostnameCertificatesV1({
		client: options.client,
		policy: options.policy,
	});
	const fetcher = options.fetch ?? globalThis.fetch;
	const snapshotProjections = new WeakMap<
		object,
		WorkspaceSnapshotPodProjectionV1
	>();
	function assertSnapshotDeploymentPolicy() {
		try {
			requireWorkspaceSnapshotEgressV1(options.policy.workspaceSnapshotEgress);
		} catch (error) {
			if (error instanceof WorkloadKubernetesError && error.code === "policy")
				throw new WorkloadPreflightRejectedErrorV1("snapshot-materialization");
			throw error;
		}
	}
	async function restoreSnapshotProjection(
		state: WorkloadReconciliationStateV1,
	) {
		const source = state.candidate.configuration.source;
		const bindings =
			source.kind === "custom" ? (source.workspaceSnapshots ?? []) : [];
		if (!bindings.length) {
			snapshotProjections.delete(state);
			return;
		}
		if (!options.workspaceSnapshotResolver)
			throw new WorkloadPreflightRejectedErrorV1("snapshot-materialization");
		const resolved = await options.workspaceSnapshotResolver({
			agentId: state.agentId,
			configurationRevision: state.candidate.configuration.revision,
			workloadRevision: state.revision,
			fence: state.fence,
			bindings,
		});
		if (!resolved.projection)
			throw new WorkloadPreflightRejectedErrorV1("snapshot-materialization");
		const metadata = resolved.inputs.map((x) => ({
			snapshotId: x.snapshotId,
			name: x.name,
			digest: x.digest,
			sizeBytes: x.sizeBytes,
			objectRef: x.objectRef,
			mountPath: `/opt/agent/workspaces/${x.name}`,
		}));
		const persisted =
			validateAgentWorkloadDesiredV1(state.candidate.deployment)
				.workspaceSnapshots ?? [];
		const sorted = (items: typeof metadata) =>
			[...items].sort((a, b) => a.name.localeCompare(b.name));
		if (!isDeepStrictEqual(sorted(metadata), sorted([...persisted])))
			throw new WorkloadPreflightRejectedErrorV1("snapshot-materialization");
		assertSnapshotDeploymentPolicy();
		snapshotProjections.set(state, resolved.projection);
	}
	const observedCapabilities = new WeakMap<
		WorkloadReconciliationStateV1,
		WorkloadCapabilitiesV1
	>();
	type ReadinessPass = {
		podUid: string;
		podResourceVersion: string;
		passedAt: number;
	};
	type StepScope = {
		state: WorkloadReconciliationStateV1 | null;
		snapshot: WorkloadReconciliationStateV1 | null;
		active: boolean;
		sequence: number;
		observing: number;
		promoted: boolean;
		registeredPodUid?: string;
		pass?: ReadinessPass;
	};
	const stepScope = new AsyncLocalStorage<StepScope>();
	const matchesStep = (
		scope: StepScope,
		state: WorkloadReconciliationStateV1,
	) => scope.state === state && isDeepStrictEqual(scope.snapshot, state);
	// 排空复用的签名 readiness 记录；部署装配时与 Workload 监测共享（#1889）。
	const readinessLedger =
		options.readinessLedger ?? createWorkloadReadinessLedgerV1();
	function readinessBinding(
		state: WorkloadReconciliationStateV1,
	): WorkloadReadinessBindingV1 | null {
		if (!state.identity) return null;
		return {
			agentId: state.agentId,
			workloadUid: state.identity.uid,
			workloadGeneration: state.identity.generation,
			workloadRevision: state.revision,
			fence: state.fence,
		};
	}
	function candidateKeyless(
		state: Pick<WorkloadReconciliationStateV1, "candidate">,
	): boolean {
		if (state.candidate.configuration.source.kind !== "standard") return false;
		const projection = state.candidate.modelProjection;
		if (
			projection &&
			typeof projection === "object" &&
			"schemaVersion" in projection
		)
			return projection.schemaVersion === 4;
		return options.runtimeModelVersion === 4;
	}

	function assertTrialSourceAllowed(state: WorkloadReconciliationStateV1) {
		const trialImage = options.policy.sigCoreSdkTrialImage;
		if (!trialImage) return;
		const source = state.candidate.configuration.source;
		const binding = templateModelBindings[0];
		if (
			templateModelBindings.length !== 1 ||
			source.kind !== "standard" ||
			source.templateId !== binding?.templateId ||
			source.imageDigest !== binding.imageDigest ||
			!candidateKeyless(state) ||
			!matchesSigCoreSdkTrialBinding(
				trialImage,
				options.policy.imageRepository,
				binding,
			)
		)
			throw new WorkloadPreflightRejectedErrorV1();
	}

	function assertCandidateMaterializationAllowed(
		state: WorkloadReconciliationStateV1,
	) {
		assertTrialSourceAllowed(state);
		if (
			options.runtimeModelVersion === 4 &&
			state.candidate.configuration.source.kind === "standard" &&
			!candidateKeyless(state)
		)
			throw new ModelConfigurationErrorV1();
	}

	function createAdapter(
		recordCapabilities: (value: WorkloadCapabilitiesV1) => void = () => {},
		state?: Pick<WorkloadReconciliationStateV1, "candidate">,
		purpose: "authorize" | "cleanup" = "authorize",
		connectionConsumerControl = false,
		browserBinding?: SessionBrowserScope,
		/**
		 * 签名 readiness 的复用与记录（#1889）：`reuse` 对本次观测到的 Pod 返回
		 * true 时跳过签名 readiness；完整探测通过时以该 Pod 调用 `passed`。
		 */
		readiness?: {
			/** A control preparation's preflight has no signed readiness result. */
			readonly defer?: true;
			readonly archiveReadOnly?: true;
			readonly installedStdioReadback?: StandardTemplateModelBindingV1;
			readonly retainScopedClaude?: boolean;
			readonly reuse?: (podUid: string, podResourceVersion?: string) => boolean;
			readonly passed?: (podUid: string, podResourceVersion?: string) => void;
		},
		currentConfigurationRevision?: number,
	) {
		const agentBindings =
			state && purpose === "authorize"
				? bindingsForAgent(
						state.candidate.configuration.agentId,
						currentConfigurationRevision,
					)
				: templateModelBindings;
		const modelProjection =
			state?.candidate.configuration.source.kind === "standard"
				? candidateKeyless(state)
					? validateRuntimeModelProjectionV4(
							state.candidate.modelProjection,
							state.candidate.configuration,
						)
					: validateRuntimeModelProjectionV1(
							state.candidate.modelProjection,
							state.candidate.configuration.schemaVersion === 2
								? state.candidate.configuration
								: undefined,
						)
				: undefined;
		const frozenBinding = modelProjection?.standardTemplateBinding;
		const scopedClaudeReadback =
			readiness?.retainScopedClaude &&
			state &&
			frozenBinding?.driver === "claude" &&
			/^agent-infra-preview-p[2-5]$/u.test(options.policy.namespace) &&
			(frozenBinding.transport === "paseo-sdk-pod" ||
				options.claudePaseoCandidate?.target.agentId ===
					state.candidate.configuration.agentId);
		const standardTemplateBinding =
			state?.candidate.configuration.source.kind === "standard" &&
			purpose === "authorize"
				? (readiness?.installedStdioReadback ??
					(scopedClaudeReadback
						? frozenBinding
						: standardTemplateModelBindingV1(
								state.candidate.configuration.source,
								agentBindings,
							)))
				: undefined;
		if (
			modelProjection &&
			purpose === "authorize" &&
			!isDeepStrictEqual(frozenBinding, standardTemplateBinding)
		)
			throw new ModelConfigurationErrorV1();
		return createKubernetesRuntimeAdapterV1({
			connectionConsumerControl:
				purpose === "cleanup" || connectionConsumerControl,
			client: options.client,
			policy: options.policy,
			...(options.connectionDeliveryCurrent
				? { connectionDeliveryCurrent: options.connectionDeliveryCurrent }
				: {}),
			...(options.connectionUnconfiguredCurrent
				? {
						connectionUnconfiguredCurrent:
							options.connectionUnconfiguredCurrent,
					}
				: {}),
			...(options.connectionManualCurrent
				? { connectionManualCurrent: options.connectionManualCurrent }
				: {}),
			onHealthDiagnostic: options.onHealthDiagnostic,
			archiveReadOnly: readiness?.archiveReadOnly,
			onWorkspaceSnapshot: readiness?.archiveReadOnly
				? undefined
				: options.onWorkspaceSnapshot,
			modelProjection,
			standardTemplateBinding,
			workspaceSnapshotProjection:
				(state && snapshotProjections.get(state)) ??
				(readiness?.archiveReadOnly
					? undefined
					: options.workspaceSnapshotProjection),
			containerBoundaryServiceToken: options.containerBoundaryServiceToken,
			async probe({ desired, serviceOrigin, podUid, podResourceVersion }) {
				let probeStartedAt = performance.now();
				const observed = (
					stage: WorkloadProbeObservationV1["stage"],
					outcome: WorkloadProbeObservationV1["outcome"],
					reason?: WorkloadProbeFailureV1["reason"],
				) => {
					try {
						options.onProbe?.({
							agentId: desired.agentId,
							workloadRevision: desired.workloadRevision,
							stage,
							outcome,
							durationMs: performance.now() - probeStartedAt,
							...(reason ? { reason } : {}),
						});
					} catch {
						// Probe telemetry is observational and never changes readiness.
					}
				};
				const baseUrl = serviceOrigin;
				const healthFetch =
					desired.runtimeManifest.interactionMode === "self-managed"
						? fetcher
						: (options.fetch ?? runtimeFetch);
				const failed = (
					stage: WorkloadProbeFailureV1["stage"],
					reason: WorkloadProbeFailureV1["reason"],
				) => {
					try {
						options.onProbeFailure?.({
							agentId: desired.agentId,
							workloadRevision: desired.workloadRevision,
							stage,
							reason,
						});
					} catch {
						// Recording a failure is observational and never changes it.
					}
					observed(stage, "failed", reason);
				};
				// Only a probe that never answered is incomplete; every answer
				// that fails validation stays an unhealthy result (#2046).
				const rethrown = (
					stage: WorkloadProbeFailureV1["stage"],
					error: unknown,
				) => {
					const reason = workloadProbeIncompleteReasonV1(error);
					failed(stage, reason ?? "response");
					return reason
						? new WorkloadProbeIncompleteErrorV1(stage, reason)
						: error;
				};
				let response: Response;
				try {
					response = await healthFetch(`${baseUrl}${desired.health.path}`, {
						redirect: "error",
						signal: AbortSignal.timeout(desired.health.timeoutSeconds * 1000),
					});
					await response.body?.cancel();
				} catch (error) {
					throw rethrown("health", error);
				}
				if (!response.ok) {
					// 5xx 是暂时性故障，与未完成的探测同样按阈值容忍（#2252）。
					if (isTransientProbeStatusV1(response.status)) {
						failed("health", "unavailable");
						throw new WorkloadProbeIncompleteErrorV1("health", "unavailable");
					}
					failed("health", "response");
					return false;
				}
				if (desired.runtimeManifest.interactionMode === "self-managed") {
					observed("health", "passed");
					recordCapabilities(RuntimeCapabilitySetV1Schema.parse({}));
					return true;
				}
				observed("health", "passed");
				if (readiness?.defer) return true;
				probeStartedAt = performance.now();
				// 同一 Pod 在有效期内已通过签名 readiness：只保留上面的 /healthz。
				if (podUid && readiness?.reuse?.(podUid, podResourceVersion)) {
					observed("readiness", "reused");
					return true;
				}
				const controller = new AbortController();
				// A standard SDK template exposes browser operations only after probing the actual Session.
				const manifest = desired.runtimeManifest;
				const probeManifest =
					manifest.capabilities?.browser &&
					modelProjection?.standardTemplateBinding?.transport !== undefined
						? {
								...manifest,
								capabilities: { ...manifest.capabilities, browser: undefined },
							}
						: manifest;
				const { sessionUserId, ...sessionBinding } = browserBinding ?? {};
				const resolvedBrowserBinding =
					(browserBinding
						? BrowserCapabilityBindingV1Schema.parse(sessionBinding)
						: undefined) ??
					(probeManifest.capabilities?.browser && options.browserBinding
						? options.browserBinding({
								agentId: desired.agentId,
								workloadRevision: desired.workloadRevision,
								fence: desired.fence,
								imageDigest: desired.imageDigest,
								manifest: probeManifest,
							})
						: undefined);
				const declaration = probeManifest.capabilities?.browser;
				const source = state?.candidate.configuration.source;
				let browserRelease: WorkloadReadinessRequestV1["browserRelease"];
				if (declaration && source) {
					if (source.kind === "custom") browserRelease = { kind: "custom" };
					else if (
						standardTemplateBinding &&
						options.readStandardBrowserRelease
					) {
						browserRelease = await options.readStandardBrowserRelease(
							{
								templateId: source.templateId,
								imageDigest: desired.imageDigest,
								modelBinding: standardTemplateBinding,
								browserDeclaration: declaration,
							},
							sessionUserId,
						);
					} else browserRelease = deniedStandardBrowserRelease;
				}
				const timer = setTimeout(() => controller.abort(), 10_000);
				let probe: Awaited<
					ReturnType<WorkloadRuntimeOptionsV1["probeRuntime"]>
				>;
				try {
					probe = await Promise.race([
						options.probeRuntime({
							agentId: desired.agentId,
							workloadRevision: desired.workloadRevision,
							fence: desired.fence,
							imageDigest: desired.imageDigest,
							baseUrl,
							manifest: probeManifest,
							...(browserRelease ? { browserRelease } : {}),
							...(resolvedBrowserBinding
								? { browserBinding: resolvedBrowserBinding }
								: {}),
							signal: controller.signal,
						}),
						new Promise<never>((_resolve, reject) =>
							controller.signal.addEventListener(
								"abort",
								() =>
									reject(
										new WorkloadProbeIncompleteErrorV1("readiness", "timeout"),
									),
								{ once: true },
							),
						),
					]);
				} catch (error) {
					throw rethrown("readiness", error);
				} finally {
					clearTimeout(timer);
				}
				const runtimeCapabilities = RuntimeCapabilitiesV1Schema.safeParse(
					probe.capabilities,
				);
				const optional = RuntimeCapabilitySetV1Schema.safeParse(
					probe.capabilities,
				);
				const detected = runtimeCapabilities.success
					? {
							modelSelection: runtimeCapabilities.data.modelSelection,
							attachments: runtimeCapabilities.data.attachments,
							resultFiles: runtimeCapabilities.data.resultFiles,
							connection: runtimeCapabilities.data.connection,
							supplementaryInstruction:
								runtimeCapabilities.data.supplementaryInstruction,
						}
					: optional.success
						? optional.data
						: RuntimeCapabilitySetV1Schema.parse({});
				const declared = resolveRuntimeManifestCapabilitiesV1(
					desired.runtimeManifest,
				);
				const browserDeclaration = manifest.capabilities?.browser;
				const browserResult = browserDeclaration
					? discoverRuntimeBrowserCapabilityV1(
							{ schemaVersion: 1 },
							probeManifest.capabilities?.browser
								? {
										declaration: browserDeclaration,
										manifestDigest: desired.imageDigest,
										probe: runtimeCapabilities.success
											? runtimeCapabilities.data.browser
											: undefined,
									}
								: {
										failure: {
											status: "unavailable",
											errorCode: "BROWSER_CAPABILITY_UNAVAILABLE",
											reason:
												"Browser readiness is checked in the current Session",
											retryable: true,
										},
									},
						)
					: undefined;
				const browser = browserResult
					? BrowserCapabilityProjectionV1Schema.parse(browserResult)
					: undefined;
				recordCapabilities({
					...Object.fromEntries(
						Object.entries(declared).map(([name, value]) => [
							name,
							value && detected[name as keyof typeof detected],
						]),
					),
					...(runtimeCapabilities.success && runtimeCapabilities.data.skills
						? { skills: runtimeCapabilities.data.skills }
						: {}),
					...(browser ? { browser } : {}),
				});
				if (probe.core !== "passed") failed("readiness", "response");
				else {
					observed("readiness", "passed");
					if (podUid) readiness?.passed?.(podUid, podResourceVersion);
				}
				return probe.core === "passed";
			},
		});
	}
	const adapter = createAdapter();
	function isUnmaterializedInitialWorkload(
		state: WorkloadReconciliationStateV1,
	) {
		return (
			state.candidate.deployment === null &&
			state.identity === null &&
			state.verified === null
		);
	}
	function desired(
		state: WorkloadReconciliationStateV1,
		stopped = false,
	): AgentWorkloadDesiredV1 {
		const deployment = validateAgentWorkloadDesiredV1(
			state.candidate.deployment,
		);
		if (
			deployment.agentId !== state.agentId ||
			deployment.configRevision !== state.candidate.configuration.revision ||
			deployment.imageDigest !==
				state.candidate.configuration.source.imageDigest
		)
			throw new Error("Workload deployment correlation mismatch");
		if (state.phase === "rejected" || state.certificateWait?.resumeRejected)
			return validateAgentWorkloadDesiredV1({
				...deployment,
				workloadRevision: state.verifiedRevision,
				fence: state.fence,
				expectedWorkload: state.identity
					? {
							state: "present",
							workloadUid: state.identity.uid,
							workloadGeneration: state.identity.generation,
						}
					: { state: "absent" },
			});
		return validateAgentWorkloadDesiredV1({
			...deployment,
			workloadRevision: state.revision,
			fence: state.fence,
			desiredState: stopped ? "stopped" : "running",
			replicas: stopped ? 0 : 1,
			expectedWorkload: state.identity
				? {
						state: "present",
						workloadUid: state.identity.uid,
						workloadGeneration: state.identity.generation,
					}
				: { state: "absent" },
		});
	}
	async function revalidateCandidateCatalog(
		state: WorkloadReconciliationStateV1,
		currentConfigurationRevision: number | undefined,
		force = false,
		installedStdioReadback?: StandardTemplateModelBindingV1,
	) {
		if (
			state.candidate.configuration.source.kind !== "standard" ||
			(!force &&
				!candidateKeyless(state) &&
				state.candidate.configuration.revision ===
					state.verified?.configuration.revision)
		)
			return;
		if (!options.modelCatalog) throw new ModelConfigurationErrorV1();
		if (candidateKeyless(state)) {
			const projection = validateRuntimeModelProjectionV4(
				state.candidate.modelProjection,
				state.candidate.configuration,
			);
			const binding =
				installedStdioReadback ??
				standardTemplateModelBindingV1(
					state.candidate.configuration.source,
					bindingsForAgent(state.agentId, currentConfigurationRevision),
				);
			if (!isDeepStrictEqual(projection.standardTemplateBinding, binding))
				throw new ModelConfigurationErrorV1();
			await revalidateRuntimeModelCatalogV4(
				projection,
				options.modelCatalog,
				AbortSignal.timeout(60_000),
			);
		} else {
			const projection = validateRuntimeModelProjectionV1(
				state.candidate.modelProjection,
				state.candidate.configuration.schemaVersion === 2
					? state.candidate.configuration
					: undefined,
			);
			await revalidateRuntimeModelCatalogV1(
				projection,
				options.modelCatalog,
				AbortSignal.timeout(60_000),
			);
		}
	}
	async function cleanupModelConfiguration(
		state: WorkloadReconciliationStateV1,
	) {
		if (
			state.candidate.configuration.source.kind !== "standard" ||
			state.candidate.deployment === null ||
			(state.candidate.configuration.revision ===
				state.verified?.configuration.revision &&
				(pendingSecretRecoveries(state).length === 0 ||
					isDeepStrictEqual(
						state.candidate.modelProjection,
						state.verified?.modelProjection,
					)))
		)
			return true;
		return createAdapter(undefined, state, "cleanup").removeModelConfiguration(
			desired(state),
		);
	}
	function routeSelectorMode(
		state: WorkloadReconciliationStateV1,
	): "closed" | "open" {
		return state.phase === "ready" ||
			(state.phase === "rejected" &&
				!isRejectedWorkloadRouteClosedForCertificateV1(state))
			? "open"
			: "closed";
	}
	async function cleanupUnactivatedSecrets(
		state: WorkloadReconciliationStateV1,
		input: WorkloadReconciliationInputV1,
	): Promise<boolean> {
		const resolvedBindings = bindingsFor(state, input, candidateKeyless(state));
		if (state.candidate.deployment === null) {
			// Preflight has not materialized a Kubernetes Secret. Retain the exact
			// current pending record so retry_agent_creation can activate it later.
			return resolvedBindings.every(
				({ materialization, record }) =>
					materialization === "current" &&
					record.lifecycleState === "pending" &&
					record.ownerType === "agent-owner" &&
					input.management.ownerIds.includes(record.ownerId),
			);
		}
		const bindings = resolvedBindings.filter(
			({ materialization, record }) =>
				materialization === "current" &&
				["pending", "applying", "observed"].includes(record.lifecycleState),
		);
		if (!bindings.length) return true;
		if (!input.secrets) return false;
		const workload = desired(state);
		const multiServiceRuntime = isMultiService(workload)
			? multiServiceFor(state)
			: undefined;
		for (const { record } of bindings) {
			const reference = recordReference(record);
			const activationFence = cleanupActivationFence(record, reference);
			if (activationFence === null) return false;
			const removed = await cleanupUnactivatedSecretCandidateV1(
				{
					store: input.secrets.store,
					kubernetes: {
						async removeCandidate(candidate) {
							if (
								candidate.agentId !== record.agentId ||
								candidate.secretId !== record.secretId ||
								candidate.secretVersion !== record.secretVersion ||
								candidate.configRevision !== record.configRevision ||
								candidate.ownerType !== record.ownerType ||
								candidate.ownerId !== record.ownerId ||
								candidate.name !== record.name ||
								candidate.wrappingKeyVersion !==
									record.crypto.wrappingKeyVersion ||
								candidate.lifecycleState !== record.lifecycleState
							)
								return false;
							let verifiedSecretUid: string | undefined;
							if (
								multiServiceRuntime &&
								activationFence &&
								state.verified === null &&
								(await options.client.read("Secret", reference.name))
							) {
								// Deleted consumers no longer witness the Secret UID. Re-establish it from trusted bytes.
								const decryption = await options.decryptor.decrypt({
									encryptedRecord: record,
									traceId: input.traceId,
								});
								if (decryption.outcome !== "decrypted") {
									await input.secrets?.auditDecryption(
										record.secretId,
										record.crypto.wrappingKeyVersion,
										"rejected",
									);
									return false;
								}
								try {
									await input.secrets?.auditDecryption(
										record.secretId,
										record.crypto.wrappingKeyVersion,
										"succeeded",
									);
									verifiedSecretUid =
										await multiServiceRuntime.materializeSecret(
											workload as MultiServiceDesired,
											reference.name,
											secretDataKey(record.name),
											decryption.plaintext,
										);
								} finally {
									decryption.plaintext.fill(0);
								}
							}
							return multiServiceRuntime
								? multiServiceRuntime.removeImmutableSecret(
										workload as MultiServiceDesired,
										reference,
										activationFence ?? undefined,
										verifiedSecretUid,
									)
								: adapter.removeImmutableSecret(
										workload,
										reference,
										activationFence,
									);
						},
					},
				},
				{
					schemaVersion: 1,
					agentId: record.agentId,
					secretId: record.secretId,
					secretVersion: record.secretVersion,
					configRevision: record.configRevision,
					ownerType: record.ownerType,
					ownerId: record.ownerId,
					name: record.name,
					wrappingKeyVersion: record.crypto.wrappingKeyVersion,
					workerId: options.workerId,
					traceId: input.traceId,
				},
			);
			if (!removed) return false;
		}
		return true;
	}
	function prepared(
		state: WorkloadReconciliationStateV1,
		values: readonly WorkloadSecretRecoveryV1[],
		identity = state.identity,
	) {
		return {
			status: "prepared" as const,
			candidate: candidateWithRecoveries(state.candidate, values),
			identity,
		};
	}
	function desiredForRecovery(state: WorkloadReconciliationStateV1) {
		const workload = desired(state);
		const first = pendingSecretRecoveries(state)[0];
		if (!first) return workload;
		return validateAgentWorkloadDesiredV1({
			...workload,
			workloadRevision: first.workloadRevision,
			fence: first.fence,
			expectedWorkload: first.identity
				? {
						state: "present",
						workloadUid: first.identity.uid,
						workloadGeneration: first.identity.generation,
					}
				: { state: "absent" },
		});
	}
	async function cleanupSecretRecoveries(
		state: WorkloadReconciliationStateV1,
		input: WorkloadReconciliationInputV1,
	) {
		if (!hasUnverifiedWorkloadSecretRecoveryV1(state.candidate, state.verified))
			return true;
		const bindings = bindingsFor(state, input, candidateKeyless(state));
		const values = recoveriesFor(state);
		const pending = pendingSecretRecoveries(state);
		if (!pending.length) return true;
		const first = pending[0];
		if (
			!first ||
			pending.some(
				(value) =>
					value.workloadRevision !== first.workloadRevision ||
					value.fence !== first.fence ||
					!isDeepStrictEqual(value.identity, first.identity),
			)
		)
			return false;
		const currentAdapter = createAdapter(undefined, state, "cleanup");
		const workload = desired(state);
		if (
			!(await currentAdapter.closeAgent(
				state.agentId,
				state.revision,
				state.fence,
			))
		)
			return false;
		const creation = {
			...workload,
			workloadRevision: first.workloadRevision,
			fence: first.fence,
			expectedWorkload: first.identity
				? {
						state: "present" as const,
						workloadUid: first.identity.uid,
						workloadGeneration: first.identity.generation,
					}
				: { state: "absent" as const },
		};

		// A creation can succeed before the Secret UID receipt commits. Recover that
		// receipt by authenticated value verification, never by its name alone.
		for (const recovery of pending) {
			if (recovery.secretUid) continue;
			if (
				!(await options.client.read<V1Secret>(
					"Secret",
					recovery.reference.name,
				))
			)
				continue;
			const binding = bindings.find(({ record }) =>
				referencesMatch(recordReference(record), recovery.sourceReference),
			);
			if (!binding) return false;
			const decrypted = await options.decryptor.decrypt({
				encryptedRecord: binding.record,
				traceId: input.traceId,
			});
			if (decrypted.outcome !== "decrypted") {
				await input.secrets?.auditDecryption(
					binding.record.secretId,
					binding.record.crypto.wrappingKeyVersion,
					"rejected",
				);
				return false;
			}
			try {
				await input.secrets?.auditDecryption(
					binding.record.secretId,
					binding.record.crypto.wrappingKeyVersion,
					"succeeded",
				);
				const secretUid = await currentAdapter.applyImmutableSecret(
					creation,
					recovery.reference.name,
					secretDataKey(binding.record.name),
					decrypted.plaintext,
				);
				return prepared(
					state,
					values.map((value) =>
						value === recovery ? { ...value, secretUid } : value,
					),
				);
			} finally {
				decrypted.plaintext.fill(0);
			}
		}
		if (!first.identity) {
			const live = await currentAdapter.observeRecoveryWorkload(
				creation,
				null,
				{ revision: state.revision, fence: state.fence },
			);
			if (live)
				return prepared(
					state,
					values.map((value) =>
						pending.includes(value) ? { ...value, identity: live } : value,
					),
					live,
				);
		}
		if (
			!(await currentAdapter.removeRecoveryWorkload(workload, first.identity, {
				revision: first.workloadRevision,
				fence: first.fence,
			}))
		)
			return false;
		for (const recovery of pending) {
			if (
				recovery.secretUid &&
				!(await currentAdapter.removeRecoverySecret(
					workload,
					recovery.reference,
					recovery.secretUid,
					{ revision: recovery.workloadRevision, fence: recovery.fence },
				))
			)
				return false;
		}
		return true;
	}
	async function observeRecoveryBindings(
		state: WorkloadReconciliationStateV1,
		installedStdioReadback?: StandardTemplateModelBindingV1,
	) {
		const values = recoveriesFor(state);
		if (!values.length) return true;
		const workload = desiredForRecovery(state);
		const currentAdapter = createAdapter(
			undefined,
			state,
			"authorize",
			false,
			undefined,
			installedStdioReadback ? { installedStdioReadback } : undefined,
			installedStdioReadback
				? undefined
				: await currentNamedPaseoRevision(state.agentId),
		);
		for (const recovery of values) {
			const activationFence = recoveryActivationFence(recovery);
			if (
				!activationFence ||
				!state.identity ||
				recovery.identity?.uid !== state.identity.uid ||
				state.identity.generation < recovery.identity.generation ||
				(await options.client.read<V1Secret>("Secret", recovery.reference.name))
					?.metadata?.uid !== recovery.secretUid ||
				!(await currentAdapter.observeActiveImmutableSecret(
					workload,
					recovery.reference,
					activationFence,
				))
			)
				return false;
		}
		return true;
	}

	/** The ready route may serve ordinary Sessions after the candidate's business admission expires. */
	async function readReadyStdioWorkload(state: WorkloadReconciliationStateV1) {
		const installed = options.paseoStdioCandidate;
		const { verified, candidate } = state;
		const capacity = verified?.executionCapacity;
		if (
			state.phase !== "ready" ||
			!state.identity ||
			state.verifiedRevision === null ||
			installed?.target.agentId !== state.agentId ||
			!verified?.deployment ||
			!capacity ||
			verified.configuration.source.kind !== "standard" ||
			!isDeepStrictEqual(candidate.configuration, verified.configuration) ||
			!isDeepStrictEqual(candidate.deployment, verified.deployment) ||
			!isDeepStrictEqual(candidate.modelProjection, verified.modelProjection)
		)
			return undefined;

		const policy = originalSessionResourcePolicy(
			options.policy,
			capacity.resourceConfigurationHash,
		);
		if (!policy) return undefined;
		try {
			const formal = standardTemplateModelBindingV1(
				verified.configuration.source,
				templateModelBindings,
			);
			const binding = await readStdioWorkloadBindingForOrdinarySessionV1(
				catalog,
				state.agentId,
				state.sourceConfigurationRevision,
				formal,
				installed.target.configurationRevision,
			);
			return binding &&
				verifiedWorkloadCapacityMatchesV1(
					{ ...options, policy },
					state,
					binding,
				)
				? binding
				: undefined;
		} catch {
			// Missing formal or installed authority must take the usual reconciliation path.
			return undefined;
		}
	}

	async function observe(
		state: WorkloadReconciliationStateV1,
		browserBinding?: SessionBrowserScope,
		reconciliationObservation = false,
		reconcileCertificateState = true,
		expectedPodUid?: string,
		installedStdioReadback?: StandardTemplateModelBindingV1,
	) {
		const scope = stepScope.getStore();
		const sequence = scope ? ++scope.sequence : 0;
		if (scope) {
			scope.pass = undefined;
			// Overlapping observations invalidate reuse for the rest of this step.
			if (++scope.observing > 1 && scope.active) {
				readinessLedger.forget(scope.state?.agentId ?? state.agentId);
				scope.active = false;
			}
		}
		try {
			observedCapabilities.delete(state);
			assertTrialSourceAllowed(state);
			if (!state.identity) return "pending" as const;
			const readback =
				installedStdioReadback ??
				(reconciliationObservation
					? await readReadyStdioWorkload(state)
					: undefined);
			await restoreSnapshotProjection(state);
			if (!(await observeRecoveryBindings(state, readback)))
				return "drifted" as const;
			const snapshotProjection = snapshotProjections.get(state);
			if (
				reconciliationObservation &&
				state.phase === "observing" &&
				snapshotProjection
			)
				await writeWorkspaceSnapshotSecretV1(
					options.client,
					snapshotProjection,
					{ annotations: { "agent-infra.agora.io/agent-id": state.agentId } },
				);
			const observedWorkload = desiredForRecovery(state);
			if (isMultiService(observedWorkload)) {
				const health = await multiServiceFor(state).observe(
					observedWorkload,
					state.identity,
					reconcileCertificateState,
				);
				// 多服务 Agent 是自有交互入口，没有平台适配能力；与单镜像 self-managed
				// 一致，只对完全相同的一次健康晋升尝试保留空能力集。
				if (
					health === "healthy" &&
					state.phase === "promoting" &&
					(!scope ||
						(scope.active &&
							scope.sequence === sequence &&
							matchesStep(scope, state)))
				)
					observedCapabilities.set(
						state,
						RuntimeCapabilitySetV1Schema.parse({}),
					);
				return health;
			}
			const currentConfigurationRevision = readback
				? undefined
				: await currentNamedPaseoRevision(state.agentId);
			if (state.phase === "ready" && candidateKeyless(state))
				await revalidateCandidateCatalog(
					state,
					currentConfigurationRevision,
					true,
					readback,
				);
			let capabilities: WorkloadCapabilitiesV1 | undefined;
			let passedPodUid: string | undefined;
			let passed: ReadinessPass | undefined;
			const observation = createAdapter(
				(value) => {
					capabilities = value;
				},
				state,
				"authorize",
				false,
				browserBinding,
				{
					installedStdioReadback: readback,
					passed(podUid, podResourceVersion) {
						passedPodUid = podUid;
						if (podResourceVersion)
							passed = {
								podUid,
								podResourceVersion,
								passedAt: performance.now(),
							};
					},
				},
				currentConfigurationRevision,
			);
			const health = await observation.observe(
				desiredForRecovery(state),
				state.identity,
				routeSelectorMode(state),
				state.phase === "observing" ? "activation" : "required",
				undefined,
				reconcileCertificateState,
			);
			const current =
				!scope ||
				(scope.active &&
					scope.sequence === sequence &&
					matchesStep(scope, state));
			if (
				current &&
				health === "healthy" &&
				state.phase === "promoting" &&
				capabilities
			)
				observedCapabilities.set(state, capabilities);
			// 只有 ready 阶段的完整观测（含签名 readiness）通过才记录；
			// 当前观测失败即清除记录；失效步骤的晚到失败不能清除后来建立的记录。
			const binding = readinessBinding(state);
			if (health !== "healthy") {
				if (!scope || (scope.active && scope.sequence === sequence))
					readinessLedger.forget(state.agentId);
			} else if (
				current &&
				state.phase === "ready" &&
				binding &&
				passedPodUid &&
				capabilities
			)
				readinessLedger.record(binding, {
					podUid: passedPodUid,
					passedAt: Date.now(),
				});
			if (
				reconciliationObservation &&
				scope?.active &&
				!scope.promoted &&
				scope.sequence === sequence &&
				health === "healthy" &&
				passed &&
				browserBinding === undefined &&
				["promoting", "ready", "rejected"].includes(state.phase) &&
				matchesStep(scope, state)
			)
				scope.pass = passed;
			return expectedPodUid && expectedPodUid !== passedPodUid
				? ("drifted" as const)
				: health;
		} finally {
			if (scope) scope.observing--;
		}
	}
	/**
	 * 排空路径的路由复核（#1889）：Workload 为 ready、attempts 为 0，且同一
	 * Pod UID/generation、Workload revision 与 fence 在一个监测周期内通过过签名
	 * readiness 时，只做 Kubernetes 实际路由、漂移、Pod 就绪与 `/healthz` 核对，
	 * 不再发签名 readiness；其余情况一律走完整观测。
	 */
	async function observeForDrain(
		state: WorkloadReconciliationStateV1,
		browserBinding?: SessionBrowserScope,
		expectedPodUid?: string,
	) {
		const binding = readinessBinding(state);
		const pass =
			binding && state.phase === "ready" && state.attempts === 0
				? readinessLedger.lookup(binding)
				: undefined;
		const age = pass ? Date.now() - pass.passedAt : -1;
		if (!binding || !pass || age < 0 || age >= drainReadinessMaxAgeMs)
			return observe(state, browserBinding, false, true, expectedPodUid);
		observedCapabilities.delete(state);
		let capabilities: WorkloadCapabilitiesV1 | undefined;
		let passedPodUid: string | undefined;
		// 观测到的 Pod 与记录不一致时，适配器在本次观测内执行完整签名 readiness。
		await restoreSnapshotProjection(state);
		const health = await createAdapter(
			(value) => {
				capabilities = value;
			},
			state,
			"authorize",
			false,
			browserBinding,
			{
				reuse: (podUid) =>
					podUid === pass.podUid &&
					(!expectedPodUid || expectedPodUid === podUid),
				passed(podUid) {
					passedPodUid = podUid;
				},
			},
			await currentNamedPaseoRevision(state.agentId),
		).observe(
			desired(state),
			{ uid: binding.workloadUid, generation: binding.workloadGeneration },
			routeSelectorMode(state),
			"required",
		);
		if (health !== "healthy") readinessLedger.forget(state.agentId);
		else if (passedPodUid && capabilities)
			readinessLedger.record(binding, {
				podUid: passedPodUid,
				passedAt: Date.now(),
			});
		return expectedPodUid && expectedPodUid !== (passedPodUid ?? pass.podUid)
			? ("drifted" as const)
			: health;
	}
	async function observeVerifiedControl(
		state: WorkloadReconciliationStateV1,
		mode: "signed" | "route" | "archive",
	) {
		if (!state.identity || !state.verified || state.verifiedRevision === null)
			return "pending" as const;
		const deployment = validateAgentWorkloadDesiredV1(
			state.verified.deployment,
		);
		if (
			deployment.agentId !== state.agentId ||
			state.verified.configuration.agentId !== state.agentId ||
			deployment.configRevision !== state.verified.configuration.revision ||
			deployment.imageDigest !== state.verified.configuration.source.imageDigest
		)
			return "drifted" as const;
		const verifiedState = { ...state, candidate: state.verified };
		const archiveReadOnly = mode === "archive";
		if (archiveReadOnly) {
			const source = verifiedState.candidate.configuration.source;
			const bindings =
				source.kind === "custom" ? (source.workspaceSnapshots ?? []) : [];
			const snapshots = deployment.workspaceSnapshots ?? [];
			const key = ({
				snapshotId,
				name,
			}: {
				snapshotId: string;
				name: string;
			}) => JSON.stringify([snapshotId, name]);
			if (
				!isDeepStrictEqual(bindings.map(key).sort(), snapshots.map(key).sort())
			)
				return "drifted" as const;
			if (snapshots.length) {
				const shape = options.workspaceSnapshotResolver?.project?.(snapshots, {
					agentId: deployment.agentId,
					configurationRevision: deployment.configRevision,
				});
				if (!shape || shape.manifest !== "")
					throw new WorkloadPreflightRejectedErrorV1(
						"snapshot-materialization",
					);
				snapshotProjections.set(verifiedState, shape);
			}
		} else await restoreSnapshotProjection(verifiedState);
		const observation = createAdapter(
			undefined,
			verifiedState,
			"authorize",
			true,
			undefined,
			{
				retainScopedClaude: true,
				...(mode === "signed" ? {} : { defer: true as const }),
				...(archiveReadOnly ? { archiveReadOnly: true as const } : {}),
			},
		);
		const original = validateAgentWorkloadDesiredV1({
			...deployment,
			workloadRevision: state.verifiedRevision,
			expectedWorkload: {
				state: "present",
				workloadUid: state.identity.uid,
				workloadGeneration: state.identity.generation,
			},
		});
		// Before route closure, controls use the verified business route directly.
		if (state.phase === "ready" || state.phase === "preflight")
			return observation.observe(
				original,
				state.identity,
				"open",
				"required",
				undefined,
				!archiveReadOnly,
			);
		const health = await observation.observe(
			original,
			state.identity,
			"closed",
			"required",
			{ workloadRevision: state.revision, fence: state.fence },
			!archiveReadOnly,
		);
		return state.phase === "closing" && health === "drifted"
			? observation.observe(
					original,
					state.identity,
					"open",
					"required",
					undefined,
					!archiveReadOnly,
				)
			: health;
	}
	return {
		async runReconciliationStep(state, step, onRegisteredPod) {
			const scope: StepScope = {
				state,
				snapshot: structuredClone(state),
				active: true,
				sequence: 0,
				observing: 0,
				promoted: false,
			};
			try {
				const result = await stepScope.run(scope, step);
				if (scope.active && scope.observing === 0 && scope.registeredPodUid)
					onRegisteredPod?.(scope.registeredPodUid);
				return result;
			} finally {
				// Async children inherit ALS after the callback returns; invalidate them too.
				if (scope.active && scope.observing > 0 && scope.state)
					readinessLedger.forget(scope.state.agentId);
				scope.active = false;
				scope.sequence++;
				scope.pass = undefined;
				scope.state = null;
				scope.snapshot = null;
			}
		},
		async capabilities(state) {
			const capabilities = observedCapabilities.get(state);
			if (!capabilities)
				throw new WorkloadStepErrorV1(
					"capabilities_unavailable",
					"Runtime capabilities are unavailable",
				);
			observedCapabilities.delete(state);
			return capabilities;
		},
		deploymentBindingFingerprint(state) {
			const source = state.candidate.configuration.source;
			if (
				source.kind !== "standard" ||
				(source.templateId !== "claude" &&
					previewCandidate?.target.agentId !== state.agentId &&
					state.attemptedDeploymentBinding === undefined) ||
				!/^agent-infra-preview-p[2-5]$/u.test(options.policy.namespace)
			)
				return undefined;
			const stdio = options.paseoStdioCandidate;
			if (stdio?.target.agentId === state.agentId)
				return paseoStdioCandidateIdentityV1(stdio).sha256;
			const fingerprint = (currentConfigurationRevision?: number) => {
				try {
					const binding = standardTemplateModelBindingV1(
						source,
						bindingsForAgent(state.agentId, currentConfigurationRevision),
					);
					return createHash("sha256")
						.update(JSON.stringify(binding))
						.digest("hex");
				} catch {
					return undefined;
				}
			};
			return previewCandidate?.target.agentId === state.agentId
				? currentNamedPaseoRevision(state.agentId).then(fingerprint)
				: fingerprint();
		},
		async deploymentBindingChanged(state) {
			const original = state.verified ?? state.candidate;
			const { configuration, modelProjection: projection } = original;
			if (
				!configuration ||
				configuration.source.kind !== "standard" ||
				!projection ||
				!/^agent-infra-preview-p[2-5]$/u.test(options.policy.namespace)
			)
				return false;
			try {
				const frozen = validateRuntimeModelProjectionV4(
					projection,
					configuration,
				).standardTemplateBinding;
				const current = standardTemplateModelBindingV1(
					configuration.source,
					bindingsForAgent(
						state.agentId,
						await currentNamedPaseoRevision(state.agentId),
					),
				);
				return (
					(frozen.paseoStdioCandidate ||
						current.paseoStdioCandidate ||
						(configuration.source.templateId === "claude" &&
							(frozen.transport === "paseo-sdk-pod" ||
								current.transport === "paseo-sdk-pod"))) &&
					!isDeepStrictEqual(frozen, current)
				);
			} catch {
				return false;
			}
		},
		async preflight(input, state) {
			if (input.management.desiredState === "running")
				assertTrialSourceAllowed(state);
			if (options.policy.hostnameRoutes?.agentIds.includes(state.agentId))
				await hostnameCertificates.preflight({
					agentId: state.agentId,
					replicas: input.management.desiredState === "running" ? 1 : 0,
				});
			snapshotProjections.delete(state);
			const configuration = state.candidate.configuration;
			if (
				options.policy.pathRoutes?.agentIds.includes(state.agentId) &&
				[...configuration.environment, ...configuration.secrets].some(
					({ name }) => name === publicBasePathEnvironmentV1,
				)
			)
				throw new WorkloadKubernetesError("policy");
			const snapshotBindings =
				configuration.source.kind === "custom"
					? (configuration.source.workspaceSnapshots ?? [])
					: [];
			let snapshotMaterialization:
				| Awaited<
						ReturnType<
							NonNullable<WorkloadRuntimeOptionsV1["workspaceSnapshotResolver"]>
						>
				  >
				| undefined;
			if (snapshotBindings.length > 0) {
				if (!options.workspaceSnapshotResolver)
					throw new WorkloadPreflightRejectedErrorV1(
						"snapshot-materialization",
					);
				try {
					snapshotMaterialization = await options.workspaceSnapshotResolver({
						agentId: state.agentId,
						configurationRevision: configuration.revision,
						workloadRevision: state.revision,
						fence: state.fence,
						bindings: snapshotBindings,
					});
					if (snapshotMaterialization.projection) {
						assertSnapshotDeploymentPolicy();
						snapshotProjections.set(state, snapshotMaterialization.projection);
					}
				} catch {
					throw new WorkloadPreflightRejectedErrorV1(
						"snapshot-materialization",
					);
				}
			}
			// 平台身份入口需要部署提供可信的路由集成；没有时是确定性的策略拒绝（#3034）。
			// 在 Registry 准入、模型投影和任何 Kubernetes 写入之前结束，不消耗重试预算。
			if (
				configuration.source.kind === "custom" &&
				configuration.source.interactionMode === "self-managed" &&
				configuration.source.identityResponsibility === "platform-managed" &&
				Object.keys(options.policy.platformAuthAnnotations).length === 0
			)
				throw new WorkloadKubernetesError("policy");
			let secretBindings: ResolvedWorkloadSecretBindingV1[];
			try {
				secretBindings = bindingsFor(state, input, candidateKeyless(state));
				validateSecretDataKeys(configuration, secretBindings);
			} catch (error) {
				if (error instanceof WorkloadPreflightRejectedErrorV1) throw error;
				throw new WorkloadPreflightRejectedErrorV1("secret-bindings");
			}
			const secretRecoverySources = recoverySourcesFor(secretBindings);
			const inheritedSecretRecoveries =
				state.candidate.secretRecoveries !== undefined
					? recoveriesFor(state)
					: state.verified
						? inheritWorkloadSecretRecoveriesV1(state, secretRecoverySources)
						: [];
			if ("manifest" in configuration.source) {
				try {
					const multiServiceManifest = parseMultiServiceManifest(
						configuration.source.manifest,
					);
					const entryService = multiServiceManifest.resources.find(
						(resource) =>
							resource.kind === "Service" &&
							resource.metadata.name === multiServiceManifest.entryServiceName,
					);
					if (entryService?.kind !== "Service") throw new Error();
					const port = entryService.spec.ports[0]?.port;
					if (!port) throw new Error();
					const runtimeManifest = {
						schemaVersion: 1 as const,
						interactionMode: "self-managed" as const,
						service: { port },
						health: { path: "/" },
					};
					const deployment = validateAgentWorkloadDesiredV1({
						schemaVersion: 1,
						requestId: input.requestId,
						traceId: input.traceId,
						agentId: state.agentId,
						configRevision: configuration.revision,
						workloadRevision: state.revision,
						fence: state.fence,
						expectedWorkload: state.identity
							? {
									state: "present",
									workloadUid: state.identity.uid,
									workloadGeneration: state.identity.generation,
								}
							: { state: "absent" },
						namespaceRef: options.policy.namespaceRef,
						imageDigest: configuration.source.imageDigest,
						registryAdmission: {
							schemaVersion: 1,
							immutableDigest: configuration.source.imageDigest,
							runtimeManifest,
							policyEvidence: {
								schemaVersion: 1,
								policyRef: options.admissionPolicyRef,
								decisionRef: configuration.source.admissionRevision,
								subjectRef: options.registrySubjectRef,
								agentId: state.agentId,
								imageDigest: configuration.source.imageDigest,
								evaluatedAt: new Date().toISOString(),
							},
							runtimeManifestParsingEvidence: {
								schemaVersion: 1,
								labelName: "io.agora.agent.runtime.manifest",
								utf8ByteLength: 1,
								maxDepth: 1,
								duplicateKeysDetected: false,
								unknownFieldsDetected: false,
							},
						},
						runtimeManifest,
						resourceProfileRef: options.policy.resourceProfileRef,
						env: Object.fromEntries(
							configuration.environment.map((entry) => [
								entry.name,
								entry.value,
							]),
						),
						service: {
							name: workloadResourceNameV1(state.agentId),
							port,
						},
						health: { path: "/", timeoutSeconds: 5, failureThreshold: 3 },
						persistentVolume: {
							name: `${workloadResourceNameV1(state.agentId)}-data`,
							mountPath: "/workspace",
							storageProfileRef: options.policy.storageProfileRef,
							accessMode: "ReadWriteOnce",
							retention: "retain",
						},
						serviceAccount: {
							name: workloadResourceNameV1(state.agentId),
							kubernetesApiAccess: false,
						},
						networkPolicy: {
							deploymentPolicyRef: options.policy.networkPolicyRef,
							ingressMode: "self-managed-route",
							kubernetesApiAccess: false,
							platformDatabaseAccess: false,
							connectionDatabaseAccess: false,
							decryptionKeyringAccess: false,
						},
						route: {
							name: workloadResourceNameV1(state.agentId),
							exposure: "self-managed",
							tlsRequired: true,
							...workloadInteractionRouteV1(options.policy, state.agentId),
						},
						secretRefs: secretBindings.map(({ record }) =>
							recordReference(record),
						),
						desiredState: "running",
						replicas: 1,
						multiService: multiServiceManifest,
						...(snapshotMaterialization
							? {
									workspaceSnapshots: snapshotMaterialization.inputs.map(
										(input) => ({
											snapshotId: input.snapshotId,
											name: input.name,
											digest: input.digest,
											sizeBytes: input.sizeBytes,
											objectRef: input.objectRef,
											mountPath: `/opt/agent/workspaces/${input.name}`,
										}),
									),
								}
							: {}),
					});
					assertWorkloadPublicRouteV1(options.policy, deployment);
					return inheritedSecretRecoveries.length
						? candidateWithRecoveries(
								{ configuration, deployment },
								inheritedSecretRecoveries,
							)
						: { configuration, deployment };
				} catch {
					throw new WorkloadPreflightRejectedErrorV1();
				}
			}
			const source = configuration.source;
			const scoped =
				previewCandidate?.target.agentId === state.agentId
					? previewCandidate
					: undefined;
			const currentConfigurationRevision = scoped
				? await currentNamedPaseoRevision(state.agentId)
				: undefined;
			const agentBindings = bindingsForAgent(
				state.agentId,
				currentConfigurationRevision,
			);
			const templateBinding =
				source.kind === "standard"
					? agentBindings.find(
							(binding) =>
								binding.templateId === source.templateId &&
								binding.imageDigest === source.imageDigest,
						)
					: undefined;
			if (source.kind === "standard" && templateBinding === undefined)
				throw new WorkloadPreflightRejectedErrorV1();
			if (
				scoped &&
				"driver" in scoped &&
				(!templateBinding?.paseoStdioCandidate || !candidateKeyless(state))
			)
				throw new WorkloadPreflightRejectedErrorV1("model-projection");
			const request = {
				schemaVersion: 1 as const,
				requestId: input.requestId,
				traceId: input.traceId,
				subjectRef: options.registrySubjectRef,
				agentId: state.agentId,
				imageReference: `${templateBinding?.imageRepository ?? options.policy.imageRepository}@${configuration.source.imageDigest}`,
				usage:
					configuration.source.kind === "standard"
						? ("standard-template" as const)
						: ("custom-agent" as const),
				admissionPolicyRef: options.admissionPolicyRef,
			};
			const controller = new AbortController();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(new Error("Workload admission is unavailable"));
				}, 60_000);
			});
			let result: Awaited<ReturnType<typeof options.registry.admit>>;
			try {
				result = await Promise.race([
					options.registry.admit(request, { signal: controller.signal }),
					deadline,
				]);
			} finally {
				clearTimeout(timer);
			}
			let admission: ReturnType<typeof validateImageRegistryAdmissionResultV1>;
			try {
				admission = validateImageRegistryAdmissionResultV1(request, result);
			} catch {
				throw new WorkloadPreflightRejectedErrorV1("registry-admission");
			}
			if (admission.status === "rejected") {
				if (admission.error.retryable)
					throw new Error("Workload admission is unavailable");
				throw new WorkloadPreflightRejectedErrorV1("registry-admission");
			}
			if (admission.immutableDigest !== configuration.source.imageDigest)
				throw new WorkloadPreflightRejectedErrorV1("registry-admission");
			const mode =
				configuration.source.kind === "standard"
					? "platform-adapter"
					: configuration.source.interactionMode;
			if (admission.runtimeManifest.interactionMode !== mode)
				throw new WorkloadPreflightRejectedErrorV1("registry-admission");
			const claude = options.claudePaseoCandidate;
			if (
				claude?.target.agentId === state.agentId &&
				configuration.source.kind === "standard" &&
				configuration.source.templateId === "claude"
			) {
				let valid = false;
				try {
					const latestConfigurationRevision = await currentNamedPaseoRevision(
						state.agentId,
					);
					const binding =
						latestConfigurationRevision === undefined
							? undefined
							: resolveClaudePaseoCandidateModelBindingV1(
									claude,
									templateModelBindings,
									{
										agentId: state.agentId,
										revision: latestConfigurationRevision,
										source: configuration.source,
									},
								);
					const declaration = admission.runtimeManifest.capabilities?.browser;
					valid =
						!!binding &&
						!!declaration &&
						createHash("sha256")
							.update(JSON.stringify(declaration))
							.digest("hex") === claude.target.browserDeclarationSha256;
				} catch {}
				if (!valid)
					throw new WorkloadPreflightRejectedErrorV1("registry-admission");
			}
			let modelProjection: unknown;
			if (configuration.source.kind === "standard") {
				if (!options.modelCatalog)
					throw new WorkloadPreflightRejectedErrorV1("model-projection");
				try {
					if (candidateKeyless(state)) {
						modelProjection = await projectRuntimeModelConfigurationV4({
							configuration,
							standardTemplateBinding: standardTemplateModelBindingV1(
								configuration.source,
								agentBindings,
							),
							catalog: options.modelCatalog,
							signal: AbortSignal.timeout(60_000),
						});
					} else {
						if (!options.modelAccess)
							throw new WorkloadPreflightRejectedErrorV1("model-projection");
						modelProjection = await projectRuntimeModelConfigurationV1({
							configuration:
								configuration.schemaVersion === 2
									? configuration
									: (() => {
											throw new WorkloadPreflightRejectedErrorV1(
												"model-projection",
											);
										})(),
							standardTemplateBinding: standardTemplateModelBindingV1(
								configuration.source,
								agentBindings,
							),
							catalog: options.modelCatalog,
							access: options.modelAccess,
							signal: AbortSignal.timeout(60_000),
							async credentialFor(option) {
								const binding = secretBindings.find(
									({ record }) => record.name === `model:${option.optionId}`,
								);
								if (!binding)
									throw new WorkloadPreflightRejectedErrorV1(
										"model-projection",
									);
								const { record } = binding;
								const decrypted = await options.decryptor.decrypt({
									encryptedRecord: record,
									traceId: input.traceId,
								});
								if (decrypted.outcome !== "decrypted") {
									await input.secrets?.auditDecryption(
										record.secretId,
										record.crypto.wrappingKeyVersion,
										"rejected",
									);
									throw new WorkloadPreflightRejectedErrorV1(
										"model-projection",
									);
								}
								try {
									await input.secrets?.auditDecryption(
										record.secretId,
										record.crypto.wrappingKeyVersion,
										"succeeded",
									);
								} catch {
									decrypted.plaintext.fill(0);
									throw new WorkloadPreflightRejectedErrorV1(
										"model-projection",
									);
								}
								const ref = recordReference(record);
								return {
									reference: {
										name: ref.name,
										secretId: ref.secretId,
										secretVersion: ref.secretVersion,
										configRevision: ref.configRevision,
									},
									key: secretDataKey(record.name),
									plaintext: decrypted.plaintext,
								};
							},
						});
					}
				} catch (error) {
					if (error instanceof ModelConfigurationErrorV1 && error.retryable)
						throw new Error("Workload model configuration is unavailable");
					throw new WorkloadPreflightRejectedErrorV1("model-projection");
				}
			}
			let materializedSkills: WorkloadSkillMaterializationResultV1 | undefined;
			if (options.skillMaterializer) {
				materializedSkills = validateWorkloadSkillMaterializationV1(
					{
						agentId: state.agentId,
						configurationRevision: configuration.revision,
						workloadRevision: state.revision,
						fence: state.fence,
					},
					await options.skillMaterializer.materialize({
						agentId: state.agentId,
						configurationRevision: configuration.revision,
						workloadRevision: state.revision,
						fence: state.fence,
					}),
				);
			}
			const persistedDeployment =
				state.candidate.deployment === null
					? null
					: validateAgentWorkloadDesiredV1(state.candidate.deployment);
			const verifiedDeployment =
				state.verified?.deployment == null
					? null
					: validateAgentWorkloadDesiredV1(state.verified.deployment);
			const ephemeralWorkspace =
				configuration.source.kind === "standard" &&
				(persistedDeployment
					? persistedDeployment.persistentVolume === null
					: verifiedDeployment
						? verifiedDeployment.persistentVolume === null ||
							state.restartWorkspaceAdoption === true
						: state.identity === null);
			const frozenSkillDeliveryImage = frozenSkillHubDeliveryImageV1({
				configuredImage: options.policy.skillDeliveryImage,
				candidate: persistedDeployment,
				verified: verifiedDeployment,
				workloadExists: state.identity !== null,
				replaceLegacySource:
					state.restartWorkspaceAdoption === true ||
					verifiedDeployment?.configRevision !== configuration.revision,
			});
			if (
				materializedSkills?.skills.length &&
				!frozenSkillDeliveryImage &&
				(ephemeralWorkspace ||
					!verifiedDeployment?.skillGenerationId ||
					verifiedDeployment.skillGenerationId !==
						materializedSkills.generationId)
			)
				throw new WorkloadPreflightRejectedErrorV1("desired-workload");
			try {
				const executionCapacity = resolveNewSessionCapacityV1(
					capacityForBinding(options, templateBinding),
					configuration.source.imageDigest,
					templateBinding,
					agentBindings,
				);
				if (
					!allowsSdkSessionWriteV1(
						options.sdkSessionWriteApprovals,
						templateBinding,
						executionCapacity,
					)
				)
					throw new WorkloadPreflightRejectedErrorV1("desired-workload");
				const deployment = composeSingleImageAgentWorkloadDesiredV1({
					requestId: input.requestId,
					traceId: input.traceId,
					agentId: state.agentId,
					workloadRevision: state.revision,
					fence: state.fence,
					identity: state.identity,
					configuration,
					policy: options.policy,
					ephemeralWorkspace,
					admission,
					secretRefs: secretBindings.map(({ record }) =>
						recordReference(record),
					),
					...(materializedSkills ? { materializedSkills } : {}),
					...(frozenSkillDeliveryImage ? { frozenSkillDeliveryImage } : {}),
					...(snapshotMaterialization
						? { workspaceSnapshots: snapshotMaterialization.inputs }
						: {}),
				});
				const candidate = {
					configuration,
					deployment,
					...(executionCapacity ? { executionCapacity } : {}),
					...(modelProjection ? { modelProjection } : {}),
				};
				return inheritedSecretRecoveries.length
					? candidateWithRecoveries(candidate, inheritedSecretRecoveries)
					: candidate;
			} catch {
				throw new WorkloadPreflightRejectedErrorV1("desired-workload");
			}
		},
		rollbackRouteCompatible(state) {
			// Validate the verified route as stored. Re-composing it here would hide
			// an incompatible rollback target and could serve an unverified route.
			if (!state.candidate.deployment) return false;
			const value = desired(state);
			try {
				assertWorkloadPublicRouteV1(options.policy, value);
				if (value.route.exposure !== "self-managed") return true;
				const expected = workloadPublicRouteV1(options.policy, value.agentId);
				return (
					value.route.interactionOrigin?.origin ===
						expected.interactionOrigin.origin &&
					value.route.interactionPath === expected.interactionPath
				);
			} catch (error) {
				if (error instanceof WorkloadKubernetesError && error.code === "policy")
					return false;
				throw error;
			}
		},
		async closeRoute(state) {
			if ("manifest" in state.candidate.configuration.source) {
				if (isUnmaterializedInitialWorkload(state)) return;
				const workload = desired(state);
				if (
					!isMultiService(workload) ||
					!(await multiServiceFor(state).closeRoute(workload, {
						allowOwnershipTransition: true,
					}))
				)
					throw new Error("Workload route is closing");
				return;
			}
			const revision =
				state.phase === "rejected" || state.certificateWait?.resumeRejected
					? state.verifiedRevision
					: state.revision;
			if (
				revision === null ||
				!(await adapter.closeAgent(state.agentId, revision, state.fence))
			)
				throw new Error("Workload route is closing");
		},
		async discardUnactivatedSecrets(state, input) {
			const recovered = await cleanupSecretRecoveries(state, input);
			if (recovered !== true) return recovered;
			if (!(await cleanupUnactivatedSecrets(state, input))) return false;
			if (!(await cleanupModelConfiguration(state))) return false;
			if ("manifest" in state.candidate.configuration.source) {
				if (isUnmaterializedInitialWorkload(state)) return true;
				const workload = desired(state);
				if (!isMultiService(workload)) return false;
				// A retained deployment may need its completed Job again on restart.
				if (state.retainedFailure) return true;
				return multiServiceFor(state).cleanupMigration(workload);
			}
			return true;
		},
		async apply(state, stopped, input) {
			if (stopped && "manifest" in state.candidate.configuration.source) {
				if (isUnmaterializedInitialWorkload(state)) return null;
				const workload = desired(state);
				if (!isMultiService(workload)) return null;
				await multiServiceFor(state).closeRoute(workload, {
					allowOwnershipTransition: true,
				});
				return multiServiceFor(state).scaleDown(workload);
			}
			if (stopped)
				return createAdapter().scaleDownAgent(
					state.agentId,
					state.revision,
					state.fence,
				);
			assertCandidateMaterializationAllowed(state);
			if (options.policy.hostnameRoutes?.agentIds.includes(state.agentId))
				await hostnameCertificates.preflight({
					agentId: state.agentId,
					replicas: 1,
				});
			await restoreSnapshotProjection(state);
			const currentConfigurationRevision = await currentNamedPaseoRevision(
				state.agentId,
			);
			const adapter = createAdapter(
				undefined,
				state,
				"authorize",
				false,
				undefined,
				undefined,
				currentConfigurationRevision,
			);
			await revalidateCandidateCatalog(state, currentConfigurationRevision);
			const bindings = bindingsFor(state, input, candidateKeyless(state));
			const sources = recoverySourcesFor(bindings);
			const recoveries = recoveriesFor(state);
			const pendingRecovery = pendingSecretRecoveries(state).length > 0;
			if (
				!pendingRecovery &&
				state.verified &&
				sources.some((source) => source.lifecycleState === "active") &&
				!("manifest" in state.candidate.configuration.source)
			) {
				const current = await options.client.read<V1StatefulSet>(
					"StatefulSet",
					workloadResourceNameV1(state.agentId),
				);
				if (!current) {
					if (
						!(await adapter.closeAgent(
							state.agentId,
							state.revision,
							state.fence,
						)) ||
						(await adapter.observeRecoveryWorkload(desired(state), null)) !==
							null
					)
						throw new WorkloadKubernetesError("conflict");
					const values = planMissingWorkloadSecretRecoveryV1(
						state,
						input.management,
						sources,
					);
					if (values?.length) return prepared(state, values, null);
				}
			}
			const workload = desiredForRecovery(state);
			if (pendingRecovery) {
				const first = recoveries[0];
				if (
					!first ||
					isMultiService(workload) ||
					first.fence !== state.fence ||
					input.management.agentId !== state.agentId ||
					input.management.fence !== state.fence ||
					input.management.desiredState !== "running" ||
					input.management.status === "disabled" ||
					recoveries.some(
						(value) =>
							value.workloadRevision !== first.workloadRevision ||
							value.fence !== first.fence ||
							!isDeepStrictEqual(value.identity, first.identity),
					)
				)
					throw new WorkloadKubernetesError("conflict");
				const live = await adapter.observeRecoveryWorkload(
					workload,
					first.identity,
					{ revision: state.revision, fence: state.fence },
				);
				if (first.identity && !live)
					throw new WorkloadKubernetesError("conflict");
				if (!first.identity && live) {
					if (recoveries.some((value) => !value.secretUid))
						throw new WorkloadKubernetesError("conflict");
					return prepared(
						state,
						recoveries.map((value) => ({ ...value, identity: live })),
						live,
					);
				}
			}
			const nextRecoveries = [...recoveries];
			const multiServiceRuntime = isMultiService(workload)
				? multiServiceFor(state)
				: undefined;
			const multiWorkload = multiServiceRuntime
				? (workload as MultiServiceDesired)
				: undefined;
			const requireMultiWorkload = () => {
				if (!multiWorkload)
					throw new Error("multi-service workload unavailable");
				return multiWorkload;
			};
			if (!multiServiceRuntime)
				await adapter.assertStandardTemplateSelector(workload);
			const activeBindingsToRepair: {
				readonly reference: SecretActivationReferenceV1;
				readonly activationFence: NonNullable<
					ReturnType<typeof activeSecretFence>
				>;
				readonly secretUid: string;
			}[] = [];
			for (const { record } of bindings) {
				const recovery = recoveryForReference(
					recoveries,
					recordReference(record),
				);
				const reference = recovery?.reference ?? recordReference(record);
				const activationFence = recovery
					? recoveryActivationFence(recovery)
					: activeSecretFence(record, reference);
				if (record.lifecycleState === "active" && !activationFence && !recovery)
					throw new Error("Active Workload Secret fence is unavailable");
				if (activationFence && !pendingRecovery) {
					const active = multiServiceRuntime
						? await multiServiceRuntime.observeActiveImmutableSecret(
								requireMultiWorkload(),
								reference,
								activationFence,
							)
						: await adapter.observeActiveImmutableSecret(
								workload,
								reference,
								activationFence,
							);
					// A prior CAS can commit before its UID receipt; revalidate bytes to recover it.
					if (
						active &&
						(!recovery ||
							(await options.client.read<V1Secret>("Secret", reference.name))
								?.metadata?.uid === recovery.secretUid)
					)
						continue;
				}
				const decryption = await options.decryptor.decrypt({
					encryptedRecord: record,
					traceId: input.traceId,
				});
				if (decryption.outcome !== "decrypted") {
					await input.secrets?.auditDecryption(
						record.secretId,
						record.crypto.wrappingKeyVersion,
						"rejected",
					);
					throw new Error("Workload Secret is unavailable");
				}
				try {
					await input.secrets?.auditDecryption(
						record.secretId,
						record.crypto.wrappingKeyVersion,
						"succeeded",
					);
					const secretUid = multiServiceRuntime
						? await multiServiceRuntime.materializeSecret(
								requireMultiWorkload(),
								reference.name,
								secretDataKey(record.name),
								decryption.plaintext,
							)
						: await adapter.applyImmutableSecret(
								workload,
								reference.name,
								secretDataKey(record.name),
								decryption.plaintext,
								pendingRecovery && recovery
									? undefined
									: (activationFence ?? undefined),
							);
					if (recovery) {
						if (
							pendingRecovery &&
							recovery.secretUid &&
							recovery.secretUid !== secretUid
						)
							throw new WorkloadKubernetesError("conflict");
						nextRecoveries[recoveries.indexOf(recovery)] = {
							...recovery,
							secretUid,
						};
					}
					if (activationFence)
						activeBindingsToRepair.push({
							reference,
							activationFence,
							secretUid,
						});
				} finally {
					decryption.plaintext.fill(0);
				}
			}
			if (!isDeepStrictEqual(nextRecoveries, recoveries))
				return prepared(state, nextRecoveries);
			let identity: { uid: string; generation: number };
			if (isMultiService(workload)) {
				const applied = await multiServiceFor(state).apply(workload, {
					allowOwnershipTransition: true,
				});
				if (applied === "pending") return "pending";
				identity = {
					uid: applied.uid,
					generation: applied.generation as number,
				};
			} else {
				const result = await adapter.reconcile(
					workload,
					pendingRecovery,
					state.restartWorkspaceAdoption
						? {
								volumeUid: state.verified?.persistentVolumeUid,
							}
						: undefined,
				);
				if (result.status !== "applied") return "pending";
				identity = {
					uid: result.workloadUid,
					generation: result.workloadGeneration,
				};
			}
			if (
				pendingRecovery &&
				recoveries.some((value) => value.identity === null)
			)
				return prepared(
					state,
					recoveries.map((value) => ({ ...value, identity })),
					identity,
				);
			if (pendingRecovery)
				for (const recovery of recoveries) {
					if (
						recovery.identity?.uid !== identity.uid ||
						identity.generation < recovery.identity.generation ||
						!recovery.secretUid
					)
						throw new WorkloadKubernetesError("conflict");
					await adapter.bindSecretFence(
						workload,
						identity,
						recovery.reference.name,
						recovery.fence,
						recovery.secretUid,
					);
				}
			for (const repaired of activeBindingsToRepair) {
				if (
					repaired.activationFence.workloadUid !== identity.uid ||
					identity.generation < repaired.activationFence.workloadGeneration
				)
					throw new Error("Active Workload Secret fence is unavailable");
				if (multiServiceRuntime)
					await multiServiceRuntime.bindSecretFence(
						requireMultiWorkload(),
						identity,
						repaired.reference.name,
						repaired.activationFence.fence,
						repaired.secretUid,
					);
				else
					await adapter.bindSecretFence(
						workload,
						identity,
						repaired.reference.name,
						repaired.activationFence.fence,
						repaired.secretUid,
					);
			}
			return identity;
		},
		async observeVerifiedControl(state) {
			return observeVerifiedControl(state, "signed");
		},
		async observeVerifiedControlRoute(state) {
			return observeVerifiedControl(state, "route");
		},
		async observeVerifiedArchiveRoute(state) {
			return observeVerifiedControl(state, "archive");
		},
		async observeSession(state, browserBinding, expectedPodUid) {
			// A newly started Runtime Host can miss the first bounded /healthz
			// window while its bridge is still starting. Retry one incomplete probe
			// for Session delivery; any second timeout remains fail-closed and is
			// handled by the existing reconciliation retry/route closure policy.
			const health = await observe(
				state,
				browserBinding,
				false,
				true,
				expectedPodUid,
			);
			return health === "unreachable"
				? observe(state, browserBinding, false, true, expectedPodUid)
				: health;
		},
		async observe(state, reconcileCertificateState) {
			return observe(state, undefined, true, reconcileCertificateState);
		},
		async observeInstalledStdioForOrdinarySession(
			state,
			installedBinding,
			expectedPodUid,
		) {
			const capacity = state.verified?.executionCapacity;
			const policy =
				capacity &&
				originalSessionResourcePolicy(
					options.policy,
					capacity.resourceConfigurationHash,
				);
			if (
				!installedBinding.paseoStdioCandidate ||
				state.phase !== "ready" ||
				!policy ||
				!verifiedWorkloadCapacityMatchesV1(
					{ ...options, policy },
					state,
					installedBinding,
				)
			)
				return "drifted";
			// This is only a signed readback of the existing Agent, never a candidate authorization.
			return observe(
				state,
				undefined,
				false,
				true,
				expectedPodUid,
				installedBinding,
			);
		},
		async observeForDrain(state, browserBinding, expectedPodUid) {
			return observeForDrain(state, browserBinding, expectedPodUid);
		},
		async activateSecrets(state, input) {
			assertCandidateMaterializationAllowed(state);
			await restoreSnapshotProjection(state);
			const currentConfigurationRevision = await currentNamedPaseoRevision(
				state.agentId,
			);
			const adapter = createAdapter(
				undefined,
				state,
				"authorize",
				false,
				undefined,
				undefined,
				currentConfigurationRevision,
			);
			await revalidateCandidateCatalog(state, currentConfigurationRevision);
			const bindings = bindingsFor(state, input, candidateKeyless(state));
			if (!bindings.length) return "active";
			if (!input.secrets || !state.identity) return "failed";
			if (!(await observeRecoveryBindings(state))) return "pending";
			if (state.rollback)
				return bindings.every(
					({ record }) => record.lifecycleState === "active",
				)
					? "active"
					: "failed";
			const pending = bindings
				.filter(
					({ materialization, record }) =>
						materialization === "current" && record.lifecycleState !== "active",
				)
				.map(({ record }) => record);
			if (!pending.length) return "active";
			const workload = desiredForRecovery(state);
			const multiServiceRuntime = isMultiService(workload)
				? multiServiceFor(state)
				: undefined;
			const multiWorkload = multiServiceRuntime
				? (workload as MultiServiceDesired)
				: undefined;
			const requireMultiWorkload = () => {
				if (!multiWorkload)
					throw new Error("multi-service workload unavailable");
				return multiWorkload;
			};
			let identity = state.identity;
			const resultWithIdentity = (status: "pending" | "active" | "failed") =>
				multiServiceRuntime ? { status, identity } : status;
			const activation = createSecretActivationUseCaseV1({
				store: input.secrets.store,
				decryptor: options.decryptor,
				kubernetes: {
					async applyCandidate(candidate) {
						const secretUid = multiServiceRuntime
							? await multiServiceRuntime.materializeSecret(
									requireMultiWorkload(),
									candidate.kubernetesSecretRef.name,
									secretDataKey(candidate.secretKey),
									candidate.plaintext,
								)
							: await adapter.applyImmutableSecret(
									workload,
									candidate.kubernetesSecretRef.name,
									secretDataKey(candidate.secretKey),
									candidate.plaintext,
								);
						let updatedIdentity = identity;
						if (multiServiceRuntime) {
							updatedIdentity = await multiServiceRuntime.bindSecretFence(
								requireMultiWorkload(),
								identity,
								candidate.kubernetesSecretRef.name,
								candidate.fence,
								secretUid,
							);
							identity = updatedIdentity;
						} else
							await adapter.bindSecretFence(
								workload,
								identity,
								candidate.kubernetesSecretRef.name,
								candidate.fence,
								secretUid,
							);
						return {
							outcome: "applied",
							workloadUid: updatedIdentity.uid,
							workloadGeneration: updatedIdentity.generation,
						};
					},
					async observeCandidate(candidate) {
						if (
							!(await (multiServiceRuntime
								? multiServiceRuntime.observeSecretFence(
										requireMultiWorkload(),
										{
											uid: candidate.activationFence.workloadUid,
											generation: candidate.activationFence.workloadGeneration,
										},
										candidate.kubernetesSecretRef.name,
										candidate.activationFence.fence,
									)
								: adapter.observeSecretFence(
										workload,
										identity,
										candidate.kubernetesSecretRef.name,
										candidate.activationFence.fence,
									)))
						)
							return { status: "pending" };
						return {
							schemaVersion: 1,
							status: "observed",
							kubernetesSecretRef: candidate.kubernetesSecretRef,
							activationFence: candidate.activationFence,
							health: "healthy",
						};
					},
				},
			});
			for (const record of pending) {
				const result = await activation.activate({
					schemaVersion: 1,
					agentId: state.agentId,
					secretId: record.secretId,
					secretVersion: record.secretVersion,
					configRevision: record.configRevision,
					workerId: options.workerId,
					traceId: input.traceId,
				});
				if (result.outcome === "failed" || result.outcome === "stale")
					return resultWithIdentity("failed");
				if (result.outcome !== "active") return resultWithIdentity("pending");
			}
			return resultWithIdentity("active");
		},
		async promote(state, reconcileCertificateState) {
			await restoreSnapshotProjection(state);
			const scope = stepScope.getStore();
			let pass =
				scope?.active &&
				!scope.promoted &&
				scope.observing === 0 &&
				matchesStep(scope, state)
					? scope.pass
					: undefined;
			const sequence = scope ? ++scope.sequence : 0;
			let scopedPass = pass !== undefined;
			if (scope) {
				scope.pass = undefined;
				scope.promoted = true;
			}
			assertCandidateMaterializationAllowed(state);
			if ("manifest" in state.candidate.configuration.source) {
				const workload = desiredForRecovery(state);
				if (isMultiService(workload))
					await multiServiceFor(state).promote(
						workload,
						reconcileCertificateState,
					);
				return;
			}
			// 只在本次晋升的短窗口内复用未变化 Pod 的证明；仍核对资源与 HTTP health。
			const installedStdioReadback = await readReadyStdioWorkload(state);
			const currentConfigurationRevision = installedStdioReadback
				? undefined
				: await currentNamedPaseoRevision(state.agentId);
			const adapter = createAdapter(
				undefined,
				state,
				"authorize",
				false,
				undefined,
				{
					installedStdioReadback,
					reuse(podUid, podResourceVersion) {
						const age = pass ? performance.now() - pass.passedAt : -1;
						return (
							pass !== undefined &&
							(!scopedPass ||
								(scope?.active === true &&
									scope.sequence === sequence &&
									matchesStep(scope, state))) &&
							podUid === pass.podUid &&
							podResourceVersion === pass.podResourceVersion &&
							age >= 0 &&
							age <= 5_000
						);
					},
					passed(podUid, podResourceVersion) {
						scopedPass = false;
						pass = podResourceVersion
							? { podUid, podResourceVersion, passedAt: performance.now() }
							: undefined;
					},
				},
				currentConfigurationRevision,
			);
			await revalidateCandidateCatalog(
				state,
				currentConfigurationRevision,
				false,
				installedStdioReadback,
			);
			if (
				!state.identity ||
				!(await observeRecoveryBindings(state, installedStdioReadback))
			)
				throw new WorkloadKubernetesError("conflict");
			if (
				state.phase === "promoting" &&
				!(await adapter.closeAgent(state.agentId, state.revision, state.fence))
			)
				throw new Error("Workload route is closing");
			const rememberPod = () => {
				if (
					scope?.active &&
					scope.sequence === sequence &&
					matchesStep(scope, state) &&
					pass
				)
					scope.registeredPodUid = pass.podUid;
			};
			const workload = desiredForRecovery(state);
			if (options.policy.sigCoreSdkTrialImage) {
				await adapter.promote(
					workload,
					state.identity,
					"closed",
					reconcileCertificateState,
				);
				rememberPod();
				return;
			}
			const result = await adapter.switchRoute(
				{
					schemaVersion: 1,
					requestId: workload.requestId,
					traceId: workload.traceId,
					agentId: workload.agentId,
					fence: workload.fence,
					action: "promote",
					candidateValidated: true,
					candidateRoute: {
						routeRef: workload.route.name,
						workloadUid: state.identity.uid,
						workloadGeneration: state.identity.generation,
						workloadRevision: workload.workloadRevision,
					},
				},
				routeSelectorMode(state),
				workload,
				reconcileCertificateState,
			);
			if (result.status !== "completed")
				throw new Error("Workload route is unavailable");
			rememberPod();
		},
		async cleanup(state, deleteNewVolume, input) {
			if (
				hasUnverifiedWorkloadSecretRecoveryV1(state.candidate, state.verified)
			) {
				const recovered = await cleanupSecretRecoveries(state, input);
				return recovered === true
					? cleanupModelConfiguration(state)
					: recovered;
			}
			// Unactivated Secrets cannot be removed while their initial consumers exist.
			if (
				deleteNewVolume &&
				"manifest" in state.candidate.configuration.source &&
				state.candidate.deployment !== null &&
				bindingsFor(state, input, candidateKeyless(state)).length > 0 &&
				bindingsFor(state, input, candidateKeyless(state)).every(
					({ materialization, record }) =>
						materialization === "current" &&
						["pending", "applying", "observed"].includes(record.lifecycleState),
				)
			) {
				const workload = desired(state);
				if (!isMultiService(workload)) return false;
				if (
					!(await multiServiceFor(state).cleanupAgent(
						workload,
						deleteNewVolume,
						{
							allowOwnershipTransition: true,
						},
					))
				)
					return false;
				return cleanupUnactivatedSecrets(state, input);
			}
			if (deleteNewVolume && !(await cleanupUnactivatedSecrets(state, input)))
				return false;
			const deleteAgentVolume =
				deleteNewVolume &&
				(state.candidate.deployment === null
					? state.candidate.configuration.source.kind !== "standard"
					: desired(state).persistentVolume !== null);
			let resourcesRemoved: boolean;
			if ("manifest" in state.candidate.configuration.source) {
				if (isUnmaterializedInitialWorkload(state)) return true;
				const workload = desired(state);
				if (!isMultiService(workload)) return false;
				resourcesRemoved = await multiServiceFor(state).cleanupAgent(
					workload,
					deleteNewVolume,
					{ allowOwnershipTransition: true },
				);
				return resourcesRemoved;
			}
			if (state.identity) {
				// An apply can advance generation before its database step commits.
				// Refresh only this UID; cleanup still fences every resource revision.
				const current = await options.client.read<V1StatefulSet>(
					"StatefulSet",
					workloadResourceNameV1(state.agentId),
				);
				if (current && current.metadata?.uid !== state.identity.uid)
					return false;
				const result = await adapter.cleanup({
					schemaVersion: 1,
					requestId: `cleanup-${state.agentId}-${state.revision}`,
					traceId: `workload-${state.agentId}`,
					agentId: state.agentId,
					configRevision: state.candidate.configuration.revision,
					workloadRevision: state.revision,
					fence: state.fence,
					workloadUid: state.identity.uid,
					workloadGeneration:
						current?.metadata?.generation ?? state.identity.generation,
					persistentVolumeIntent: deleteAgentVolume
						? "delete-new"
						: "retain-existing",
				});
				resourcesRemoved = result.status === "completed";
			} else {
				resourcesRemoved = await adapter.cleanupAgent(
					state.agentId,
					state.revision,
					state.fence,
					deleteAgentVolume,
				);
			}
			return resourcesRemoved && (await cleanupModelConfiguration(state));
		},
	};
}
