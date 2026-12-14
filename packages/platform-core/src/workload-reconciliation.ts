import { isDeepStrictEqual } from "node:util";
import type { AgentConfigurationRecord } from "./agent-configuration.js";
import {
	type AgentManagementDecisionV1,
	type AgentManagementStateV1,
	type AgentManagementTransactionRequestV1,
	type AgentManagementWorkloadObservationV1,
	createAgentManagementV1,
} from "./agent-management.js";
import type { SecretActivationStorePortV1 } from "./secret-activation.js";
import { SkillSyncErrorV1 } from "./skill-sync-failure.js";
import type { WorkloadExecutionCapacityV1 } from "./workload-resource-configuration.js";
import {
	hasUnverifiedWorkloadSecretRecoveryV1,
	syncVerifiedWorkloadSecretUidReceiptsV1,
	type WorkloadSecretRecoveryV1,
} from "./workload-secret-recovery.js";

export type WorkloadPhaseV1 =
	| "preflight"
	| "closing"
	| "applying"
	| "observing"
	| "activating"
	| "promoting"
	| "ready"
	| "rejected"
	| "stopped"
	| "cleaning"
	| "failed";

export interface WorkloadIdentityV1 {
	readonly uid: string;
	readonly generation: number;
}

/** Credential-free Runtime Skill metadata carried with the verified Workload. */
export interface WorkloadSkillCapabilityV1 {
	readonly schemaVersion: 1;
	readonly name: string;
	readonly version: string;
	readonly manifestSha256: string;
	readonly packageDigest: string;
	readonly readOnly: true;
}

export {
	parseWorkloadExecutionCapacityV1,
	type WorkloadExecutionCapacityV1,
} from "./workload-resource-configuration.js";

export interface WorkloadVersionV1 {
	/** Main claim observed during a successful single Workload promotion. */
	readonly persistentVolumeUid?: string;
	readonly secretRecoveries?: readonly WorkloadSecretRecoveryV1[];
	readonly configuration: AgentConfigurationRecord;
	/** Validated, credential-free deployment contract; never a Kubernetes object. */
	readonly deployment: unknown;
	/** Private Worker projection, persisted with candidate/verified; never public desired state. */
	readonly modelProjection?: unknown;
	/** Absent on legacy or unverified deployments; never inferred from loop limits. */
	readonly executionCapacity?: WorkloadExecutionCapacityV1;
}

/** A promotion can add a storage observation to the verified version. */
export function matchesVerifiedWorkloadVersionV1(
	candidate: WorkloadVersionV1,
	verified: WorkloadVersionV1,
): boolean {
	if (candidate.persistentVolumeUid !== undefined)
		return isDeepStrictEqual(candidate, verified);
	const { persistentVolumeUid: _observedVolumeUid, ...verifiedVersion } =
		verified;
	return isDeepStrictEqual(candidate, verifiedVersion);
}

export interface WorkloadCapabilitiesV1 {
	readonly modelSelection?: boolean;
	readonly attachments?: boolean;
	readonly resultFiles?: boolean;
	readonly connection?: boolean;
	readonly supplementaryInstruction?: boolean;
	readonly skills?: readonly WorkloadSkillCapabilityV1[];
	readonly browser?: WorkloadBrowserCapabilityProjectionV1;
	readonly [key: string]:
		| boolean
		| readonly WorkloadSkillCapabilityV1[]
		| WorkloadBrowserCapabilityProjectionV1
		| undefined;
}

/** Decode persisted, credential-free Runtime capability facts strictly. */
export function parseWorkloadCapabilitiesV1(
	input: unknown,
): WorkloadCapabilitiesV1 {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new TypeError("Workload capabilities are invalid");
	const value = input as Record<string, unknown>;
	const capabilities: Record<string, unknown> = {};
	for (const [name, item] of Object.entries(value)) {
		if (name === "skills") {
			if (!Array.isArray(item) || item.length > 150)
				throw new TypeError("Workload Skill capabilities are invalid");
			const skills = item.map((skill) => {
				if (!skill || typeof skill !== "object" || Array.isArray(skill))
					throw new TypeError("Workload Skill capability is invalid");
				const entry = skill as Record<string, unknown>;
				const keys = Object.keys(entry).sort();
				if (
					keys.join(",") !==
						"manifestSha256,name,packageDigest,readOnly,schemaVersion,version" ||
					entry.schemaVersion !== 1 ||
					typeof entry.name !== "string" ||
					entry.name.length < 1 ||
					entry.name.length > 128 ||
					typeof entry.version !== "string" ||
					entry.version.length < 1 ||
					entry.version.length > 128 ||
					typeof entry.manifestSha256 !== "string" ||
					!/^[a-f0-9]{64}$/.test(entry.manifestSha256) ||
					typeof entry.packageDigest !== "string" ||
					!/^[a-f0-9]{64}$/.test(entry.packageDigest) ||
					entry.readOnly !== true
				)
					throw new TypeError("Workload Skill capability is invalid");
				return entry as unknown as WorkloadSkillCapabilityV1;
			});
			if (new Set(skills.map((skill) => skill.name)).size !== skills.length)
				throw new TypeError("Workload Skill capabilities are duplicated");
			capabilities.skills = skills;
			continue;
		}
		if (name === "browser") {
			if (
				!item ||
				typeof item !== "object" ||
				Array.isArray(item) ||
				typeof (item as Record<string, unknown>).status !== "string"
			)
				throw new TypeError("Workload Browser capability is invalid");
			capabilities.browser = item;
			continue;
		}
		if (typeof item !== "boolean")
			throw new TypeError("Workload capabilities are invalid");
		capabilities[name] = item;
	}
	return capabilities as WorkloadCapabilitiesV1;
}

/** Opaque, server-validated Browser projection retained by Workload state. */
export interface WorkloadBrowserCapabilityProjectionV1 {
	readonly status: string;
	readonly [key: string]: unknown;
}

export interface WorkloadReconciliationStateV1 {
	readonly schemaVersion: 1;
	readonly agentId: string;
	/**
	 * 本状态所依据的 Runtime 修订（ADR-0028）。字段名沿用旧称；只改渠道等非 Runtime
	 * 输入的配置修订不改变它，Workload 因此不会重新调谐。
	 */
	readonly sourceConfigurationRevision: number;
	readonly sourceLifecycleRevision: number;
	readonly revision: number;
	/** Management-owned fencing token; independent from the local Workload revision. */
	readonly fence: number;
	readonly phase: WorkloadPhaseV1;
	/** Deployment binding whose bounded preflight/apply budget this input has used. */
	readonly attemptedDeploymentBinding?: string;
	readonly candidate: WorkloadVersionV1;
	readonly verified: WorkloadVersionV1 | null;
	readonly verifiedRevision: number | null;
	readonly identity: WorkloadIdentityV1 | null;
	readonly rollback: boolean;
	/** A newer accepted intent is waiting for failed-candidate Secret cleanup. */
	readonly cleanupInterrupted?: true;
	/** This preflight was opened by a formal Agent restart. */
	readonly restartWorkspaceAdoption?: true;
	readonly failureCode: "reconciliation_failed" | "health_check_failed" | null;
	readonly attempts: number;
	/** Latest bounded swallowed-step failure; absent on legacy states. */
	readonly lastFailure?: WorkloadReconciliationFailureV1;
	/** Issuance polling does not count as a failed Kubernetes operation. */
	readonly certificateWait?: {
		readonly attempts: number;
		readonly resumeRejected?: true;
	};
	/** A fenced route must close, but the verified workload is retained. */
	readonly retainedFailure?: {
		readonly certificate?: WorkloadCertificateFailureV1;
		readonly rollbackRouteRejected?: true;
	};
	readonly capabilities?: WorkloadCapabilitiesV1;
}

/**
 * Store-derived material for the exact configuration the reconciler may mount.
 * Historical material is only reusable after it has completed its own
 * activation; the Worker never selects arbitrary Secret history.
 */
export interface WorkloadSecretBindingV1 {
	readonly materialization: "current" | "active-origin";
	/** The Worker validates the Store-derived record before materializing it. */
	readonly record: unknown;
}

export interface WorkloadReconciliationInputV1 {
	readonly management: AgentManagementStateV1;
	/**
	 * Agent 当前 Runtime 修订对应的配置文档，不一定是当前配置修订：只改渠道等非 Runtime
	 * 输入时，Workload 继续以 Runtime 修订那一份为输入（ADR-0028）。
	 */
	readonly configuration: AgentConfigurationRecord;
	readonly state: WorkloadReconciliationStateV1 | null;
	readonly requestId: string;
	readonly traceId: string;
	readonly secrets?: {
		readonly bindings: readonly WorkloadSecretBindingV1[];
		readonly store: SecretActivationStorePortV1;
		auditDecryption(
			secretId: string,
			wrappingKeyVersion: string,
			outcome: "succeeded" | "rejected",
		): Promise<void>;
	};
}

/**
 * The Store runs at most one step per Agent, without an open transaction or
 * Agent row lock while the step performs external I/O, and persists the result
 * only when the management, configuration and Workload inputs it read are
 * still current. A discarded step is retried from the stored state.
 */
export interface WorkloadReconciliationStorePortV1 {
	runNext(
		workerId: string,
		step: (
			input: WorkloadReconciliationInputV1,
		) => Promise<
			WorkloadReconciliationStateV1 & { readonly registeredPodUid?: string }
		>,
	): Promise<"idle" | "advanced">;
}

export class WorkloadPreflightRejectedErrorV1 extends Error {
	readonly stage:
		| "secret-bindings"
		| "registry-admission"
		| "model-projection"
		| "snapshot-materialization"
		| "desired-workload"
		| undefined;
	constructor(
		stage?:
			| "secret-bindings"
			| "registry-admission"
			| "model-projection"
			| "snapshot-materialization"
			| "desired-workload",
	) {
		super("Workload preflight rejected");
		this.stage = stage;
	}
}

/** One exception swallowed by a reconciliation step, for diagnostics only. */
export interface WorkloadStepFailureV1 {
	readonly agentId: string;
	/** The phase whose step threw. */
	readonly phase: WorkloadPhaseV1;
	/** Consecutive failed attempts in this phase, including this one. */
	readonly attempts: number;
	/** The failure ended the run: the Workload moves to cleanup or the candidate is rejected. */
	readonly terminal: boolean;
	readonly error: unknown;
}

export type WorkloadFailureReasonCodeV1 =
	| "kubernetes_unauthorized"
	| "kubernetes_forbidden"
	| "kubernetes_not_found"
	| "kubernetes_conflict"
	| "kubernetes_invalid"
	| "kubernetes_throttled"
	| "kubernetes_server_error"
	| "kubernetes_unreachable"
	| "kubernetes_policy"
	| "preflight_rejected"
	| "capabilities_unavailable"
	| "configuration_mismatch"
	| "unexpected_error";

/** Credential-free persisted explanation of a swallowed Workload step failure. */
export interface WorkloadReconciliationFailureV1 {
	readonly schemaVersion: 1;
	readonly reason: WorkloadFailureReasonCodeV1;
	readonly attempts: number;
	readonly status?: number;
	readonly kind?: string;
	readonly verb?: string;
}

export function isRejectedWorkloadRouteClosedForCertificateV1(
	state: WorkloadReconciliationStateV1,
): boolean {
	return (
		state.phase === "rejected" &&
		state.lastFailure?.kind === "Certificate" &&
		state.lastFailure.verb === "certificate-unavailable"
	);
}

function classifyWorkloadFailureReasonV1(
	error: unknown,
): WorkloadFailureReasonCodeV1 {
	if (error instanceof WorkloadPreflightRejectedErrorV1)
		return "preflight_rejected";
	if (!error || typeof error !== "object") return "unexpected_error";
	const value = error as Record<string, unknown>;
	if (value.reason === "capabilities_unavailable")
		return "capabilities_unavailable";
	if (
		value.constructor?.name === "ModelConfigurationErrorV1" &&
		value.retryable === false
	)
		return "configuration_mismatch";
	const code = value.code;
	if (code === "policy") return "kubernetes_policy";
	if (code === "conflict") return "kubernetes_conflict";
	if (code !== "unavailable") return "unexpected_error";
	const details = value.details;
	const status =
		details && typeof details === "object"
			? (details as Record<string, unknown>).status
			: undefined;
	if (typeof status !== "number") return "kubernetes_unreachable";
	if (status === 401) return "kubernetes_unauthorized";
	if (status === 403) return "kubernetes_forbidden";
	if (status === 404) return "kubernetes_not_found";
	if (status === 409) return "kubernetes_conflict";
	if (status === 400 || status === 422) return "kubernetes_invalid";
	if (status === 429) return "kubernetes_throttled";
	if (status >= 500) return "kubernetes_server_error";
	return "kubernetes_unreachable";
}

function classifyWorkloadFailureDetailsV1(
	error: unknown,
	reason: WorkloadFailureReasonCodeV1,
	attempts: number,
): WorkloadReconciliationFailureV1 {
	const value =
		error && typeof error === "object"
			? (error as Record<string, unknown>)
			: {};
	const details =
		value.details && typeof value.details === "object"
			? (value.details as Record<string, unknown>)
			: {};
	const status =
		typeof details.status === "number" &&
		Number.isSafeInteger(details.status) &&
		details.status >= 100 &&
		details.status <= 599
			? details.status
			: undefined;
	const kind =
		typeof details.kind === "string" &&
		/^[A-Za-z][A-Za-z0-9.-]{0,63}$/.test(details.kind)
			? details.kind
			: undefined;
	const verb =
		typeof details.verb === "string" && /^[a-z][a-z-]{0,31}$/.test(details.verb)
			? details.verb
			: undefined;
	return {
		schemaVersion: 1,
		reason,
		attempts,
		...(status === undefined ? {} : { status }),
		...(kind === undefined ? {} : { kind }),
		...(verb === undefined ? {} : { verb }),
	};
}

export type WorkloadCertificateFailureV1 =
	| "certificate-failed"
	| "certificate-timeout"
	| "certificate-invalid";

export type WorkloadObservationV1 =
	| "pending"
	| "healthy"
	| "unhealthy"
	| "unreachable"
	| "drifted"
	| "certificate-pending"
	| "certificate-unavailable"
	| WorkloadCertificateFailureV1;

export interface WorkloadRuntimePortV1 {
	/** Installed deployment facts can require another preflight at the current Agent configuration. */
	deploymentBindingChanged?(
		state: WorkloadReconciliationStateV1,
	): boolean | Promise<boolean>;
	deploymentBindingFingerprint?(
		state: WorkloadReconciliationStateV1,
	): string | undefined | Promise<string | undefined>;
	/** Pure check of the retained deployment against the current public route policy. */
	rollbackRouteCompatible?(state: WorkloadReconciliationStateV1): boolean;
	capabilities(
		state: WorkloadReconciliationStateV1,
	): Promise<WorkloadCapabilitiesV1>;
	preflight(
		input: WorkloadReconciliationInputV1,
		state: WorkloadReconciliationStateV1,
	): Promise<WorkloadVersionV1>;
	closeRoute(state: WorkloadReconciliationStateV1): Promise<void>;
	apply(
		state: WorkloadReconciliationStateV1,
		stopped: boolean,
		input: WorkloadReconciliationInputV1,
	): Promise<WorkloadIdentityV1 | WorkloadPreparationV1 | "pending" | null>;
	observe(
		state: WorkloadReconciliationStateV1,
		reconcileCertificateState?: boolean,
	): Promise<WorkloadObservationV1>;
	activateSecrets(
		state: WorkloadReconciliationStateV1,
		input: WorkloadReconciliationInputV1,
	): Promise<
		| "pending"
		| "active"
		| "failed"
		| {
				readonly status: "pending" | "active" | "failed";
				readonly identity: WorkloadIdentityV1;
		  }
	>;
	promote(
		state: WorkloadReconciliationStateV1,
		reconcileCertificateState?: boolean,
	): Promise<void>;
	discardUnactivatedSecrets(
		state: WorkloadReconciliationStateV1,
		input: WorkloadReconciliationInputV1,
	): Promise<boolean | WorkloadPreparationV1>;
	cleanup(
		state: WorkloadReconciliationStateV1,
		deleteNewVolume: boolean,
		input: WorkloadReconciliationInputV1,
	): Promise<boolean | WorkloadPreparationV1>;
}

/** Persist a resource intention or observed identity before its next side effect. */
export interface WorkloadPreparationV1 {
	readonly status: "prepared";
	readonly candidate: WorkloadVersionV1;
	readonly identity: WorkloadIdentityV1 | null;
}

function nextRevision(revision: number): number {
	if (
		!Number.isSafeInteger(revision) ||
		revision < 0 ||
		revision === Number.MAX_SAFE_INTEGER
	) {
		throw new Error("Workload revision is unavailable");
	}
	return revision + 1;
}

export function createWorkloadReconciliationV1(dependencies: {
	readonly store: WorkloadReconciliationStorePortV1;
	readonly runtime: WorkloadRuntimePortV1;
	readonly observePersistentVolumeUid?: (
		state: WorkloadReconciliationStateV1,
	) => Promise<string | undefined>;
	/** Introduce certificate/route reconciliation state after the compatible release is healthy. */
	readonly certificateReconciliationWrites?: boolean;
	readonly maximumAttempts?: number;
	/** Maximum attempts while Kubernetes resources are being applied. */
	readonly maximumApplyAttempts?: number;
	/** Maximum attempts while an applied Workload is becoming healthy. */
	readonly maximumObserveAttempts?: number;
	/** Consecutive Kubernetes 401/403 failures before existing failure cleanup. */
	readonly authorizationFailureThreshold?: number;
	/**
	 * Consecutive monitor probes of a serving Workload that may fail to
	 * complete before its route closes (#2046). An unhealthy answer, drift or a
	 * changed Pod still closes it at once.
	 */
	readonly probeFailureThreshold?: number;
	/**
	 * Observes an exception that a step swallowed (the run retries or ends).
	 * Purely diagnostic: its exceptions are ignored and nothing it receives is
	 * persisted, so the raw error must not be stored by the caller.
	 */
	readonly onStepFailure?: (failure: WorkloadStepFailureV1) => void;
}) {
	const maximumAttempts = dependencies.maximumAttempts ?? 60;
	if (!Number.isSafeInteger(maximumAttempts) || maximumAttempts < 1)
		throw new TypeError("Invalid Workload retry limit");
	const maximumApplyAttempts =
		dependencies.maximumApplyAttempts ?? maximumAttempts;
	if (!Number.isSafeInteger(maximumApplyAttempts) || maximumApplyAttempts < 1)
		throw new TypeError("Invalid Workload apply retry limit");
	// A Workload that has reached the observe phase has already created its
	// resources. Keep this budget independently configurable so a deterministic
	// readiness failure can be bounded without changing existing deployments.
	const maximumObserveAttempts =
		dependencies.maximumObserveAttempts ?? maximumAttempts;
	if (
		!Number.isSafeInteger(maximumObserveAttempts) ||
		maximumObserveAttempts < 1
	)
		throw new TypeError("Invalid Workload observe retry limit");
	const attemptBudget = (phase: WorkloadPhaseV1) =>
		phase === "applying"
			? maximumApplyAttempts
			: phase === "observing" || phase === "promoting"
				? maximumObserveAttempts
				: maximumAttempts;
	const configuredAuthorizationFailureThreshold =
		dependencies.authorizationFailureThreshold ?? 3;
	if (
		!Number.isSafeInteger(configuredAuthorizationFailureThreshold) ||
		configuredAuthorizationFailureThreshold < 1
	)
		throw new TypeError("Invalid Workload authorization failure threshold");
	const authorizationFailureThreshold = Math.min(
		configuredAuthorizationFailureThreshold,
		maximumAttempts,
	);
	const probeFailureThreshold = dependencies.probeFailureThreshold ?? 3;
	if (
		!Number.isSafeInteger(probeFailureThreshold) ||
		probeFailureThreshold < 1 ||
		probeFailureThreshold > 100
	)
		throw new TypeError("Invalid Workload probe failure threshold");
	// In a serving phase `attempts` counts consecutive monitor probes that did
	// not complete; the route stays as it was until the run reaches the
	// threshold (#2046). Any other unhealthy result closes it at once.
	const servingProbeTolerated = (
		state: WorkloadReconciliationStateV1,
		health: Awaited<ReturnType<WorkloadRuntimePortV1["observe"]>>,
	) => health === "unreachable" && state.attempts + 1 < probeFailureThreshold;
	const servingProbeCompleted = (state: WorkloadReconciliationStateV1) => {
		const { lastFailure: _, ...retained } = state;
		return state.attempts === 0 && state.lastFailure === undefined
			? state
			: { ...retained, attempts: 0 };
	};
	const runtime = dependencies.runtime;
	return {
		async tick(workerId: string): Promise<"idle" | "advanced"> {
			if (!workerId || workerId.includes("\0"))
				throw new TypeError("Invalid Worker identity");
			return dependencies.store.runNext(workerId, async (input) => {
				const { management, configuration } = input;
				if (!Number.isSafeInteger(management.fence) || management.fence < 1)
					throw new Error("Workload fence is unavailable");
				let startingState = input.state;
				const stopped =
					management.desiredState === "stopped" ||
					management.status === "disabled";
				if (
					!startingState ||
					startingState.sourceConfigurationRevision !==
						configuration.revision ||
					startingState.sourceLifecycleRevision !==
						management.workloadRevision ||
					startingState.fence !== management.fence
				) {
					const restartWorkspaceAdoption =
						!stopped &&
						management.status === "available" &&
						configuration.source.kind === "standard" &&
						startingState &&
						management.workloadRevision >
							startingState.sourceLifecycleRevision &&
						management.fence > startingState.fence;
					const supersedesUnverifiedCandidate =
						startingState &&
						startingState.candidate.deployment !== null &&
						(startingState.candidate.configuration.revision !==
							startingState.verified?.configuration.revision ||
							hasUnverifiedWorkloadSecretRecoveryV1(
								startingState.candidate,
								startingState.verified,
							)) &&
						[
							"closing",
							"applying",
							"observing",
							"activating",
							"promoting",
						].includes(startingState.phase);
					if (
						startingState &&
						(startingState.phase === "cleaning" ||
							hasUnverifiedWorkloadSecretRecoveryV1(
								startingState.candidate,
								startingState.verified,
							) ||
							(!startingState.rollback && supersedesUnverifiedCandidate))
					) {
						const {
							certificateWait: _,
							restartWorkspaceAdoption: __,
							attemptedDeploymentBinding: ___,
							...retained
						} = startingState;
						const interruptedState: WorkloadReconciliationStateV1 = {
							...retained,
							phase: "cleaning",
							sourceConfigurationRevision: configuration.revision,
							sourceLifecycleRevision: management.workloadRevision,
							fence: management.fence,
							cleanupInterrupted: true,
							...(restartWorkspaceAdoption
								? { restartWorkspaceAdoption: true as const }
								: {}),
						};
						await runtime.closeRoute(interruptedState);
						return interruptedState;
					}
					startingState = {
						schemaVersion: 1,
						agentId: management.agentId,
						sourceConfigurationRevision: configuration.revision,
						sourceLifecycleRevision: management.workloadRevision,
						revision: nextRevision(startingState?.revision ?? 0),
						fence: management.fence,
						phase: stopped ? "closing" : "preflight",
						...(restartWorkspaceAdoption
							? { restartWorkspaceAdoption: true as const }
							: {}),
						candidate:
							stopped && startingState
								? startingState.candidate.deployment === null
									? (startingState.verified ?? startingState.candidate)
									: startingState.candidate
								: startingState?.rollback &&
										startingState.verified !== null &&
										startingState.sourceConfigurationRevision ===
											configuration.revision &&
										startingState.verified.configuration.revision ===
											configuration.revision &&
										startingState.verified
									? startingState.verified
									: { configuration, deployment: null },
						verified: startingState?.verified ?? null,
						verifiedRevision: startingState?.verifiedRevision ?? null,
						identity: startingState?.identity ?? null,
						rollback:
							startingState?.sourceConfigurationRevision ===
								configuration.revision &&
							startingState?.verified?.configuration.revision ===
								configuration.revision &&
							startingState.rollback,
						failureCode: null,
						attempts: 0,
						capabilities: startingState?.capabilities,
					};
					return startingState;
				}
				let state: WorkloadReconciliationStateV1 = startingState;
				const advance = (
					phase: WorkloadPhaseV1,
					changes: Partial<WorkloadReconciliationStateV1> = {},
				) => {
					const { certificateWait: _, ...retained } = state;
					const next = { ...retained, phase, attempts: 0, ...changes };
					if (!Object.hasOwn(changes, "lastFailure"))
						delete (next as { lastFailure?: WorkloadReconciliationFailureV1 })
							.lastFailure;
					return next;
				};
				const failed = (
					failureCode: "reconciliation_failed" | "health_check_failed",
					lastFailure?: WorkloadReconciliationFailureV1,
				) =>
					advance("cleaning", {
						failureCode,
						...(lastFailure ? { lastFailure } : {}),
					});
				// A rollback to the compatible release still drains records already
				// written by the enabled release. Only entry into new work is gated.
				const reconcileCertificateState =
					dependencies.certificateReconciliationWrites === true ||
					state.certificateWait !== undefined ||
					state.retainedFailure !== undefined ||
					isRejectedWorkloadRouteClosedForCertificateV1(state);
				const observeWorkload = () =>
					runtime.observe(state, reconcileCertificateState);
				const waitForCertificate = () =>
					advance("observing", {
						attempts: state.phase === "observing" ? state.attempts : 0,
						certificateWait: {
							attempts: Math.min((state.certificateWait?.attempts ?? 0) + 1, 5),
							...(state.phase === "rejected" ||
							state.certificateWait?.resumeRejected
								? { resumeRejected: true }
								: {}),
						},
					});
				const certificateDiagnostic = (
					certificate: WorkloadCertificateFailureV1,
				): WorkloadReconciliationFailureV1 => ({
					schemaVersion: 1,
					reason:
						certificate === "certificate-invalid"
							? "kubernetes_policy"
							: "kubernetes_invalid",
					kind: "Certificate",
					verb: certificate,
					attempts: 1,
				});
				const certificateFailure = (observation: WorkloadObservationV1) => {
					if (
						observation !== "certificate-failed" &&
						observation !== "certificate-timeout" &&
						observation !== "certificate-invalid"
					)
						return undefined;
					const next = failed(
						"health_check_failed",
						certificateDiagnostic(observation),
					);
					if (!state.verified) return next;
					return {
						...next,
						retainedFailure: {
							certificate: observation,
							...(incompatibleRollback()
								? { rollbackRouteRejected: true as const }
								: {}),
						},
					};
				};
				const rollbackRejected = { rollbackRouteRejected: true } as const;
				const finishRetainedFailure = (
					retainedFailure: NonNullable<
						WorkloadReconciliationStateV1["retainedFailure"]
					>,
				) =>
					advance("failed", {
						retainedFailure,
						failureCode: retainedFailure.certificate
							? "health_check_failed"
							: "reconciliation_failed",
						lastFailure: retainedFailure.certificate
							? certificateDiagnostic(retainedFailure.certificate)
							: {
									schemaVersion: 1,
									reason: "kubernetes_policy",
									kind: "Ingress",
									verb: "rollback",
									attempts: 1,
								},
					});
				const incompatibleRollback = () =>
					state.verified !== null &&
					runtime.rollbackRouteCompatible?.({
						...state,
						candidate: state.verified,
					}) === false;
				let failedClosure: WorkloadReconciliationStateV1 | undefined;
				let closingUnreadableCertificate = false;
				const closeUnreadableCertificate = async () => {
					closingUnreadableCertificate = true;
					await runtime.closeRoute(state);
					if (state.phase === "ready") return advance("observing");
					if (state.phase !== "rejected") return state;
					// Keep the original verified revision and use fields that the
					// existing V1 state reader already persists in both rollout modes.
					return {
						...state,
						lastFailure: {
							schemaVersion: 1 as const,
							reason: "kubernetes_unreachable" as const,
							kind: "Certificate",
							verb: "certificate-unavailable",
							attempts: 1,
						},
					};
				};
				try {
					const attemptedBinding = state.attemptedDeploymentBinding;
					const deploymentBinding =
						state.phase === "ready" ||
						state.phase === "failed" ||
						state.phase === "rejected"
							? await runtime.deploymentBindingFingerprint?.(state)
							: undefined;
					const needsBindingPreflight =
						state.phase === "failed" || state.phase === "rejected"
							? deploymentBinding !== undefined &&
								deploymentBinding !== attemptedBinding
							: state.phase === "ready" &&
								(deploymentBinding === undefined ||
									deploymentBinding !== attemptedBinding) &&
								(await runtime.deploymentBindingChanged?.(state));
					if (!stopped && !state.retainedFailure && needsBindingPreflight)
						return advance("preflight", {
							candidate: {
								configuration: state.candidate.configuration,
								deployment: null,
							},
							revision: nextRevision(state.revision),
							failureCode: null,
							rollback: false,
							...(deploymentBinding === undefined
								? {}
								: { attemptedDeploymentBinding: deploymentBinding }),
						});
					// A persisted rejection means the route was closed and no resource
					// teardown is owed. New lifecycle intent still takes the normal path.
					if (
						state.phase === "failed" &&
						(state.retainedFailure ||
							(state.lastFailure?.kind === "Ingress" &&
								state.lastFailure.verb === "rollback" &&
								state.lastFailure.reason === "kubernetes_policy"))
					)
						return state;
					// Protect older rows that entered rollback before the policy check.
					if (
						reconcileCertificateState &&
						!stopped &&
						state.rollback &&
						state.verified &&
						!state.cleanupInterrupted &&
						!state.retainedFailure &&
						[
							"applying",
							"observing",
							"activating",
							"promoting",
							"rejected",
							"cleaning",
							"failed",
						].includes(state.phase) &&
						(state.phase === "cleaning" || state.phase === "failed"
							? incompatibleRollback()
							: runtime.rollbackRouteCompatible?.(state) === false)
					) {
						return advance("cleaning", { retainedFailure: rollbackRejected });
					}
					switch (state.phase) {
						case "preflight": {
							if (
								deploymentBinding !== undefined &&
								deploymentBinding !== attemptedBinding
							)
								state = {
									...state,
									attemptedDeploymentBinding: deploymentBinding,
								};
							const candidate = await runtime.preflight(input, state);
							if (
								!isDeepStrictEqual(
									candidate.configuration,
									state.candidate.configuration,
								)
							)
								throw new WorkloadPreflightRejectedErrorV1();
							const previous = state.verified?.configuration.source;
							const current = candidate.configuration.source;
							const mode = (source: typeof current) =>
								source.kind === "standard"
									? "platform-adapter"
									: source.interactionMode;
							if (previous && mode(previous) !== mode(current))
								throw new WorkloadPreflightRejectedErrorV1();
							return advance("closing", { candidate });
						}
						case "closing":
							await runtime.closeRoute(state);
							return state.retainedFailure
								? finishRetainedFailure(state.retainedFailure)
								: advance("applying");
						case "applying": {
							const identity = await runtime.apply(state, stopped, input);
							if (
								identity &&
								typeof identity === "object" &&
								"status" in identity
							)
								return advance("applying", {
									candidate: identity.candidate,
									identity: identity.identity,
									verified: syncVerifiedWorkloadSecretUidReceiptsV1(
										state,
										identity,
										management,
									),
								});
							if (identity === "pending") {
								if (!stopped && state.attempts + 1 >= maximumApplyAttempts)
									return failed("reconciliation_failed");
								return {
									...state,
									attempts: Math.min(state.attempts + 1, maximumApplyAttempts),
								};
							}
							if (!identity && !stopped) throw new Error();
							const { restartWorkspaceAdoption: _, ...applied } = advance(
								stopped ? "stopped" : "observing",
								{ identity },
							);
							return applied;
						}
						case "observing": {
							const health = await observeWorkload();
							if (health === "certificate-unavailable")
								return await closeUnreadableCertificate();
							if (health === "healthy") {
								if (state.certificateWait?.resumeRejected) {
									await runtime.promote(state, reconcileCertificateState);
									return advance("rejected");
								}
								return advance("activating");
							}
							if (health === "certificate-pending") return waitForCertificate();
							const certificate = certificateFailure(health);
							if (certificate) return certificate;
							if (health === "drifted") {
								await runtime.closeRoute(state);
								return state.certificateWait?.resumeRejected
									? advance("closing", {
											revision: nextRevision(state.revision),
										})
									: advance("applying");
							}
							// A probe that did not complete is retried like a Pod not yet
							// ready, within the same budget; only an answer fails it (#2046).
							if (
								health === "unhealthy" ||
								state.attempts + 1 >= maximumObserveAttempts
							)
								return failed("health_check_failed");
							return {
								...state,
								attempts: Math.min(state.attempts + 1, maximumObserveAttempts),
							};
						}
						case "activating": {
							const result = await runtime.activateSecrets(state, input);
							if (typeof result === "object") {
								if (
									!state.identity ||
									result.identity.uid !== state.identity.uid ||
									!Number.isSafeInteger(result.identity.generation) ||
									result.identity.generation < state.identity.generation
								)
									throw new Error("Secret activation identity drifted");
							}
							const identity =
								typeof result === "object" ? result.identity : state.identity;
							const activation =
								typeof result === "object" ? result.status : result;
							if (activation === "active")
								return advance("promoting", { identity });
							if (
								activation === "failed" ||
								state.attempts + 1 >= maximumAttempts
							)
								return { ...failed("reconciliation_failed"), identity };
							return { ...state, identity, attempts: state.attempts + 1 };
						}
						case "promoting": {
							// Re-establish a closed route before rechecking a partially published candidate.
							await runtime.closeRoute(state);
							const previousVolumeUid = state.verified?.persistentVolumeUid;
							const observeVolumeUid = dependencies.observePersistentVolumeUid;
							const volumeUid =
								previousVolumeUid ?? (await observeVolumeUid?.(state));
							const health = await observeWorkload();
							if (health === "certificate-unavailable")
								return await closeUnreadableCertificate();
							if (health === "certificate-pending") return waitForCertificate();
							const certificate = certificateFailure(health);
							if (certificate) return certificate;
							if (health !== "healthy") {
								if (
									health === "unreachable" &&
									state.attempts + 1 < maximumObserveAttempts
								)
									return { ...state, attempts: state.attempts + 1 };
								return failed("health_check_failed");
							}
							const capabilities = await runtime.capabilities(state);
							const persistentVolumeUid =
								previousVolumeUid ??
								(volumeUid && volumeUid === (await observeVolumeUid?.(state))
									? volumeUid
									: undefined);
							await runtime.promote(state, reconcileCertificateState);
							return advance("ready", {
								verified: persistentVolumeUid
									? { ...state.candidate, persistentVolumeUid }
									: state.candidate,
								verifiedRevision: state.revision,
								capabilities,
							});
						}
						case "ready": {
							const health = await observeWorkload();
							if (health === "certificate-unavailable")
								return await closeUnreadableCertificate();
							if (health === "healthy") {
								await runtime.promote(state, reconcileCertificateState);
								return servingProbeCompleted(state);
							}
							if (servingProbeTolerated(state, health))
								return { ...state, attempts: state.attempts + 1 };
							const certificate = certificateFailure(health);
							if (certificate) {
								// Persist the cleaning intent through the normal catch if this
								// first attempt to close the serving route fails.
								failedClosure = certificate;
								await runtime.closeRoute(state);
								return certificate;
							}
							await runtime.closeRoute(state);
							if (health === "certificate-pending") return waitForCertificate();
							// 漂移只推进 Workload revision，candidate 保留原 verified 部署及其 workloadRevision：
							// Session Sandbox policy 绑定该值，改写会使已就绪 Sandbox 失效（#1480、#3304）。
							return health === "drifted"
								? advance("applying", {
										revision: nextRevision(state.revision),
									})
								: advance("observing");
						}
						case "rejected": {
							const health = await observeWorkload();
							if (health === "certificate-unavailable")
								return await closeUnreadableCertificate();
							if (health === "healthy") {
								await runtime.promote(state, reconcileCertificateState);
								return servingProbeCompleted(state);
							}
							if (servingProbeTolerated(state, health))
								return { ...state, attempts: state.attempts + 1 };
							const certificate = certificateFailure(health);
							if (certificate) {
								// Persist the cleaning intent through the normal catch if this
								// first attempt to close the serving route fails.
								failedClosure = certificate;
								await runtime.closeRoute(state);
								return certificate;
							}
							await runtime.closeRoute(state);
							if (health === "certificate-pending") return waitForCertificate();
							if (
								health === "pending" &&
								isRejectedWorkloadRouteClosedForCertificateV1(state)
							)
								return state;
							return advance("closing", {
								revision: nextRevision(state.revision),
							});
						}
						case "cleaning": {
							await runtime.closeRoute(state);
							const preservesResources =
								state.verified !== null &&
								(state.retainedFailure !== undefined ||
									!state.rollback ||
									(reconcileCertificateState &&
										state.cleanupInterrupted &&
										incompatibleRollback()));
							const cleaned = preservesResources
								? await runtime.discardUnactivatedSecrets(state, input)
								: await runtime.cleanup(state, state.verified === null, input);
							if (typeof cleaned === "object")
								return advance("cleaning", {
									candidate: cleaned.candidate,
									identity: cleaned.identity,
								});
							if (!cleaned) return state;
							const preservesIdentity =
								preservesResources &&
								!hasUnverifiedWorkloadSecretRecoveryV1(
									state.candidate,
									state.verified,
								);
							if (state.cleanupInterrupted) {
								const {
									cleanupInterrupted: _,
									retainedFailure: __,
									...retained
								} = state;
								return {
									...retained,
									identity: preservesIdentity ? state.identity : null,
									phase: stopped ? "closing" : "preflight",
									candidate: stopped
										? state.candidate
										: { configuration, deployment: null },
									revision: nextRevision(state.revision),
									rollback: false,
									failureCode: null,
									attempts: 0,
								};
							}
							if (state.retainedFailure)
								return finishRetainedFailure(state.retainedFailure);
							if (state.verified && !state.rollback) {
								if (
									reconcileCertificateState &&
									!stopped &&
									incompatibleRollback()
								)
									return finishRetainedFailure(rollbackRejected);
								return advance("applying", {
									candidate: state.verified,
									identity: preservesIdentity ? state.identity : null,
									revision: nextRevision(state.revision),
									rollback: true,
								});
							}
							return advance("failed", {
								identity: null,
								...(state.lastFailure
									? { lastFailure: state.lastFailure }
									: {}),
							});
						}
						case "stopped":
							await runtime.closeRoute(state);
							await runtime.apply(state, true, input);
							return state;
						case "failed":
							await runtime.closeRoute(state);
							{
								const cleaned = await runtime.cleanup(
									state,
									state.verified === null,
									input,
								);
								if (typeof cleaned === "object")
									return advance("cleaning", {
										candidate: cleaned.candidate,
										identity: cleaned.identity,
									});
								return cleaned ? state : advance("cleaning");
							}
					}
				} catch (error) {
					const failedState = failedClosure ?? state;
					const reason = classifyWorkloadFailureReasonV1(error);
					const previousFailure = failedState.lastFailure;
					const consecutiveAttempts =
						previousFailure?.reason === reason
							? Math.min(
									previousFailure.attempts + 1,
									attemptBudget(failedState.phase),
								)
							: 1;
					const lastFailure = classifyWorkloadFailureDetailsV1(
						error,
						reason,
						consecutiveAttempts,
					);
					const authorizationTerminal =
						(reason === "kubernetes_unauthorized" ||
							reason === "kubernetes_forbidden") &&
						consecutiveAttempts >= authorizationFailureThreshold;
					const retrying = {
						...failedState,
						attempts: Math.min(
							failedState.attempts + 1,
							attemptBudget(failedState.phase),
						),
						lastFailure,
					};
					// 步骤里的异常被吞掉后只会让 attempts 加一或进入失败处理；这里把它交给
					// 观测回调，由调用方决定记录什么（正文不进入持久状态）。
					const observe = (next: WorkloadReconciliationStateV1) => {
						try {
							dependencies.onStepFailure?.({
								agentId: failedState.agentId,
								phase: failedState.phase,
								attempts: Math.min(
									failedState.attempts + 1,
									attemptBudget(failedState.phase),
								),
								terminal: next.phase !== failedState.phase,
								error,
							});
						} catch {
							// 观测只用于诊断，不能改变调谐结果。
						}
						return next;
					};
					if (failedState.phase === "preflight") {
						// 部署策略不匹配与 preflight 拒绝同为确定性结果（#3034）：立即进入既有失败
						// 处理，不再消耗重试预算；临时异常仍在预算内重试。
						const permanent =
							error instanceof WorkloadPreflightRejectedErrorV1 ||
							(error instanceof SkillSyncErrorV1 && !error.failure.retryable) ||
							reason === "kubernetes_policy";
						if (
							!permanent &&
							failedState.attempts + 1 < maximumAttempts &&
							!authorizationTerminal
						)
							return observe(retrying);
						if (
							reconcileCertificateState &&
							failedState.verified &&
							!stopped &&
							incompatibleRollback()
						) {
							return observe(
								advance("closing", {
									candidate: failedState.verified,
									retainedFailure: rollbackRejected,
									failureCode: "reconciliation_failed",
									lastFailure,
								}),
							);
						}
						if (failedState.verified)
							return observe(
								advance("rejected", {
									candidate: failedState.verified,
									rollback: true,
									failureCode: "reconciliation_failed",
									lastFailure,
								}),
							);
						return observe(failed("reconciliation_failed", lastFailure));
					}
					// A deterministic rejection can also be discovered while applying a
					// previously accepted candidate (for example, a migration Job that
					// has reached Failed). Do not treat it as an image/PVC readiness wait.
					if (isRejectedWorkloadRouteClosedForCertificateV1(failedState))
						return observe({
							...retrying,
							lastFailure: failedState.lastFailure,
						});
					if (error instanceof WorkloadPreflightRejectedErrorV1)
						return observe(failed("reconciliation_failed", lastFailure));
					// Cleanup and route closure are retried durably, even after the
					// bounded candidate budget is exhausted. Never report clean early.
					if (
						closingUnreadableCertificate ||
						failedState.phase === "cleaning" ||
						failedState.phase === "closing" ||
						failedState.phase === "stopped"
					)
						return observe(retrying);
					if (
						reason === "configuration_mismatch" ||
						failedState.attempts + 1 >= attemptBudget(failedState.phase) ||
						authorizationTerminal
					)
						return observe(failed("reconciliation_failed", lastFailure));
					return observe(retrying);
				}
			});
		},
	};
}

export async function workloadManagementObservationV1(
	input: WorkloadReconciliationInputV1,
	next: WorkloadReconciliationStateV1,
): Promise<{
	request: AgentManagementTransactionRequestV1;
	decision: AgentManagementDecisionV1;
} | null> {
	const management = input.management;
	if (management.status !== "creating" && management.status !== "available")
		return null;
	const servingPhase = next.phase === "ready" || next.phase === "rejected";
	let observation: AgentManagementWorkloadObservationV1["observation"];
	if (management.status === "creating") {
		if (servingPhase) observation = "creation_succeeded";
		else if (next.phase === "failed") observation = "creation_failed";
		else return null;
	} else {
		const availability = management.serviceAvailability;
		// A stopped Agent retains its verified version and can retain its StatefulSet UID.
		// A successful probe and promotion clear lastFailure and reset attempts.
		const awaitingRecovery =
			next.phase === "rejected" &&
			availability !== "ready" &&
			(next.lastFailure !== undefined || next.attempts > 0);
		if (
			next.phase === "failed" ||
			isRejectedWorkloadRouteClosedForCertificateV1(next) ||
			awaitingRecovery
		) {
			if (availability === "unavailable") return null;
			observation = "service_unavailable";
		} else if (servingPhase) {
			if (availability === "ready") return null;
			observation = "service_ready";
		} else {
			// Preflight validates the candidate before touching the serving workload.
			if (
				next.phase === "preflight" ||
				availability === "starting" ||
				availability === "updating"
			)
				return null;
			observation = "service_updating";
		}
	}
	let result: {
		request: AgentManagementTransactionRequestV1;
		decision: AgentManagementDecisionV1;
	} | null = null;
	await createAgentManagementV1({
		async resolveAgentAccessState() {
			return management;
		},
		async executeAgentManagementTransaction(request, decide) {
			const decision = decide(management);
			result = { request, decision };
			return decision;
		},
	}).recordWorkloadObservation({
		schemaVersion: 1,
		observationId: `workload.${next.revision}.${next.phase}.${management.revision}`,
		agentId: management.agentId,
		expectedRevision: management.revision,
		workloadRevision: management.workloadRevision,
		fence: management.fence,
		requestId: input.requestId,
		traceId: input.traceId,
		...(observation === "creation_failed" ||
		observation === "service_unavailable"
			? {
					observation,
					failureCode: next.failureCode ?? "reconciliation_failed",
				}
			: { observation }),
	});
	return result;
}
