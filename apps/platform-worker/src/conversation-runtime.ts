import { AsyncLocalStorage } from "node:async_hooks";
import type { KeyObject } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import type { ApprovedConnectionConsumerTargetV1 } from "@agent-infra/contracts/connection-consumer-profile";
import type {
	RuntimeBrowserHandoffRequestV3,
	RuntimeBrowserHandoffResponseV3,
	RuntimeBrowserSideEffectConfirmationRequestV3,
	RuntimeBrowserSideEffectConfirmationResponseV3,
	RuntimeBusinessCommandV2,
	RuntimeBusinessRequestV4,
	RuntimeControlCommandV2,
	RuntimeControlReasonV2,
	RuntimeEventAckRequestV4,
	RuntimeEventReadRequestV4,
	RuntimeNativeCapabilityRequestV5,
	RuntimeNativeCapabilityRequestV6,
	RuntimeRestoreExecutionKeyRequestV4,
	RuntimeStatusResponseV3,
	RuntimeStatusV1,
} from "@agent-infra/contracts/runtime";
import {
	RuntimeEventAckRequestV4Schema,
	RuntimeEventReadRequestV4Schema,
	type RuntimeOAuthAuthorizedRequestV1,
	RuntimeOAuthAuthorizedRequestV1Schema,
	RuntimeOAuthConfigurationV1Schema,
	RuntimeOAuthGrantClaimsV1Schema,
	type RuntimeOAuthResponseV1,
	runtimeSkillEvidenceNegotiationPath,
} from "@agent-infra/contracts/runtime";
import { parseRuntimeOAuthConfigurationsByAgentAndPrincipalV1 } from "@agent-infra/contracts/runtime/oauth-installation-node";
import { AgentWorkloadDesiredV1Schema } from "@agent-infra/contracts/workload";
import { resolveCurrentTaskUserV1 } from "@agent-infra/identity";
import {
	type CodexWorkspaceSummaryReleaseV1,
	codexWorkspaceSummaryRefV1,
	matchesWorkspaceSummaryEvidenceV1,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import {
	type ConversationArchiveTargetProofV1,
	type ConversationDispatchAuthorizationPortV1,
	type ConversationDispatchClaimV1,
	type ConversationRuntimeDispatchRequestV1,
	type ConversationRuntimeEventRequestV1,
	ConversationRuntimeHostError,
	type ConversationRuntimeHostPortV1,
	type ConversationRuntimeStatusRequestV2,
	type CurrentTaskApiUseGrantV1,
	type CurrentTaskApplicationV1,
	createTaskRuntimeAuthorizationUseCaseV1,
	isNativeTerminalControlDrain,
	type LegacyTaskControlRecoveryV1,
	matchesVerifiedWorkloadVersionV1,
	type SessionSandboxRuntimeStateV1,
	type TaskPrincipalV1,
	type TaskRuntimeAuthorizationContextV1,
	type TaskRuntimeAuthorizationRecordV1,
	type TaskRuntimeRecoveryStateV1,
	type TaskUserDirectoryV1,
	type WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import type { RelayKeyWorkerDecryptorV1 } from "@agent-infra/secret-store/worker";
import {
	createWorkerRuntimeGrantSignerV2,
	runtimeGrantLifetimeMs,
} from "./runtime-grant-signer.js";
import { createWorkerRuntimeGrantSignerV4 } from "./runtime-grant-signer-v4.js";
import {
	createWorkerRuntimeHostClientV3,
	createWorkerRuntimeHostClientV4,
	createWorkerRuntimeHostClientV6,
	RuntimeExecutionKeyRestoreRefused,
	type WorkerExecutionKeyReaderV4,
	type WorkerExecutionKeyReaderV6,
	type WorkerRuntimeHostClientOptionsV1,
} from "./runtime-host-client.js";
import {
	installationUnavailable,
	sendRuntimeOAuthRequest,
	type WorkerConnectionInstallationOptions,
} from "./runtime-oauth-request.js";
import type { RuntimeSafetyEvidenceDrainV1 } from "./runtime-safety-evidence-reader.js";

export type ConversationRuntimeStateV2 = TaskRuntimeRecoveryStateV1 & {
	/** Immutable Store pin; absent on historical, Key-free control recovery. */
	readonly runtimeSubmitProtocol?: string;
	readonly originalSubmitHostSessionRef?: string | null;
	readonly requiredCheckpointSequence?: number;
	readonly workspaceCheckpoint?: import("@agent-infra/contracts/files").WorkspaceCheckpointRoundBindingV1;
};

/** Bind Pi and OpenCode observations to the verified standard Runtime projection. */
function nativeToolTemplate(
	workload: WorkloadReconciliationStateV1 | null | undefined,
) {
	const version = workload?.candidate;
	if (version?.configuration.source.kind !== "standard") return undefined;
	const template = version.configuration.source.templateId;
	if (
		(template !== "pi" && template !== "opencode") ||
		!workload?.verified?.modelProjection ||
		!matchesVerifiedWorkloadVersionV1(version, workload.verified)
	)
		return undefined;
	try {
		const { standardTemplateBinding } = validateRuntimeModelProjectionV4(
			workload.verified.modelProjection,
			workload.verified.configuration,
		);
		if (standardTemplateBinding.templateId === template)
			return projectedNativeToolTemplate(standardTemplateBinding);
	} catch {
		return undefined;
	}
}

function executionStatusTerminal(
	status: ConversationRuntimeStateV2["executionStatus"] | RuntimeStatusV1,
) {
	return (
		status === "completed" || status === "failed" || status === "cancelled"
	);
}

function stopPreparationBinding(state: ConversationRuntimeStateV2) {
	// Stop has its own fence; committed events may advance the original cursor.
	return { ...state, runtimeCursor: null };
}

export type ConversationDrainStageOutcomeV1 =
	| "completed"
	| "failed"
	| "unknown";

export interface ConversationDrainStageObservationV1 {
	readonly operationRef:
		| "drain.prepare"
		| "drain.route"
		| "drain.host_read"
		| "drain.ack";
	readonly outcome: ConversationDrainStageOutcomeV1;
	readonly durationMs: number;
	readonly conversationId: string;
	readonly executionId: string;
}

export interface ConversationTaskAuthorizationStoreV2 {
	readExecution(
		executionId: string,
	): Promise<TaskRuntimeAuthorizationRecordV1 | null>;
	recordControl(input: {
		readonly executionId: string;
		readonly authorizationRecordId: string;
		readonly reason: RuntimeControlReasonV2;
		readonly workerId: string;
		readonly traceId: string;
		readonly requestId: string;
	}): Promise<{ readonly controlRecordId: string }>;
}

/** Read-only projection of already verified system migration evidence. */
export type ConversationLegacyControlRecoveryV2 = LegacyTaskControlRecoveryV1;

export interface ConversationLegacyControlStoreV2 {
	readLegacyControlRecovery(
		executionId: string,
	): Promise<ConversationLegacyControlRecoveryV2 | null>;
}

export type CandidateDecisionHoldV1 = ((
	assertReleaseCurrent?: () => Promise<void>,
) => Promise<void>) & {
	assertCurrent(): void;
};

export interface CandidateReadinessDecisionV1 {
	assertCurrent(): void;
	sent(): () => void;
}

export interface ConversationRuntimeOptionsV2 {
	readonly codexWorkspaceSummary?: CodexWorkspaceSummaryReleaseV1;
	readonly supportsSkillEvidence?: () => Promise<boolean>;
	readonly holdCandidateDecision?: (input: {
		readonly agentId: string;
		readonly operation: string;
		readonly principalKind: string;
		readonly actorId: string;
		readonly session?: Pick<
			SessionSandboxRuntimeStateV1,
			"paseoStdioCandidate"
		>;
	}) => Promise<CandidateDecisionHoldV1 | undefined>;
	/** Bounded drain timing; identifiers and durations only. */
	readonly recordDrainStage?: (
		observation: ConversationDrainStageObservationV1,
	) => void;
	readonly connectionInstallation?: WorkerConnectionInstallationOptions;
	readonly evaluationPolicy?: {
		data: () => Promise<
			import("@agent-infra/platform-core").EvaluationPolicyV1
		>;
		experiment: () => Promise<unknown>;
	};
	readonly channelAuthorizationCurrent?: (
		record: TaskRuntimeAuthorizationRecordV1,
		signal: AbortSignal,
	) => Promise<boolean>;
	/** Instance identity owning the PostgreSQL dispatch lease. */
	readonly workerId: string;
	readonly signing: {
		readonly issuer: string;
		/** Identity provisioned with the Runtime transport token and verification key. */
		readonly workerId: string;
		readonly keyId: string;
		readonly privateKey: KeyObject;
		readonly now?: () => number;
	};
	readonly directory: TaskUserDirectoryV1;
	readonly resolveCurrentApplication?: (
		applicationId: string,
		agentId: string,
		signal: AbortSignal,
	) => Promise<CurrentTaskApplicationV1 | null>;
	readonly resolveCurrentApiUseGrant?: (
		principal: TaskPrincipalV1,
		agentId: string,
		signal: AbortSignal,
	) => Promise<CurrentTaskApiUseGrantV1 | null>;
	readonly taskAuthorizationStore: ConversationTaskAuthorizationStoreV2;
	readonly legacyControlStore?: ConversationLegacyControlStoreV2;
	readonly dispatchStore: {
		readRuntimeState(input: {
			readonly claim: ConversationDispatchClaimV1;
		}): Promise<ConversationRuntimeStateV2 | null>;
	};
	readonly resolveRuntimeHost: (input: {
		readonly registeredRuntime?: ConversationRuntimeStateV2["registeredRuntime"];
		readonly recoverPreRegistrationPod?: true;
		readonly agentId: string;
		readonly conversationId?: string;
		readonly actorId?: string;
		readonly channelId?: string;
		readonly principal?: TaskPrincipalV1;
		readonly sessionGeneration?: number;
		readonly deliveryFence?: number;
		readonly signal: AbortSignal;
		readonly workload: WorkloadReconciliationStateV1 | null;
		readonly sandboxResource?: SessionSandboxRuntimeStateV1 | null;
		readonly purpose: "business" | "control";
		readonly command: RuntimeBusinessCommandV2 | RuntimeControlCommandV2;
		readonly candidateReadinessDecision?: CandidateReadinessDecisionV1;
		readonly candidateBusinessDecision?: true;
		/**
		 * 同一次准备中，发送前最后一次解析之外的解析可沿用同进程最近一次通过的签名
		 * readiness（#2134）；未设置时按命令执行完整观测。
		 */
		readonly reuseSignedReadiness?: true;
		/** Control preparation preflight: verify the live route without readiness signing. */
		readonly skipControlReadiness?: true;
		/** Require a fresh Session Sandbox resource receipt for a control route. */
		readonly requireSandboxObservation?: true;
		readonly archiveRecovery?: true;
	}) => Promise<{
		readonly baseUrl: string;
		readonly archiveTarget?: ConversationArchiveTargetProofV1;
		readonly sessionBrowserFacts?: true;
		readonly businessRenewalValidUntil?: number;
		readonly originalStatusOnly?: true;
		readonly retainedRuntimeRoute?: true;
		readonly oauthServiceToken?: string;
		readonly serviceToken: string;
		readonly workerId: string;
		readonly connectionConsumer?: ApprovedConnectionConsumerTargetV1;
	}>;
	readonly executionKeys?: WorkerExecutionKeyReaderV4 & {
		readonly readAcceptedExecutionV6?: WorkerExecutionKeyReaderV6["readAcceptedExecution"];
	};
	readonly relayKeyDecryptor?: RelayKeyWorkerDecryptorV1;
	/**
	 * Default off (Spec §18.5.1): after a business event ACK of a Session Sandbox Execution, hand
	 * the same resolved route and committed scope to the evidence reader. It never throws into or
	 * waits on the business path.
	 */
	readonly safetyEvidence?: {
		afterAcknowledge(input: RuntimeSafetyEvidenceDrainV1): void;
	};
	readonly fetch?: typeof fetch;
	readonly reconnectDelayMs?: number;
	readonly signal?: AbortSignal;
}

type Context = TaskRuntimeAuthorizationContextV1;
type OriginalStatusRequest = Omit<
	ConversationRuntimeStatusRequestV2,
	"hostSessionRef" | "recovery"
> & { readonly hostSessionRef: string | null };
type Request =
	| ConversationRuntimeDispatchRequestV1
	| ConversationRuntimeEventRequestV1
	| ConversationRuntimeStatusRequestV2
	| OriginalStatusRequest
	| ConversationRuntimeBrowserHandoffRequestV1;

export type ConversationRuntimeBrowserHandoffRequestV1 =
	ConversationRuntimeEventRequestV1 & {
		readonly handoff: RuntimeBrowserHandoffRequestV3["handoff"];
	};

export type ConversationRuntimeBrowserSideEffectRequestV1 =
	ConversationRuntimeEventRequestV1 &
		Pick<
			RuntimeBrowserSideEffectConfirmationRequestV3,
			"command" | "binding" | "verifyOnly"
		> & {
			readonly acceptedAt?: string;
			readonly previous?: import("@agent-infra/platform-core").ConversationOperationFactV2;
			readonly confirmation?: {
				readonly requestedAt: string;
				readonly expiresAt: string;
				readonly operation: string;
				readonly targetOrigin: string;
				readonly redactedTargetSummary: string;
			};
		};

export type ConversationRuntimeBrowserSideEffectDispatchV1 = Readonly<{
	readonly request: RuntimeBrowserSideEffectConfirmationRequestV3;
	readonly response: RuntimeBrowserSideEffectConfirmationResponseV3;
}>;

export type ConversationRuntimeBrowserHandoffDispatchV1 = Readonly<{
	readonly request: RuntimeBrowserHandoffRequestV3;
	readonly response: RuntimeBrowserHandoffResponseV3;
}>;
// Browser handoff is a Host-only V3 control command. It is admitted only by
// the explicit browserHandoff receiver below, never by turn dispatch.
type Command = RuntimeBusinessCommandV2 | RuntimeControlCommandV2;

/** The Store pinned new submissions before sending. Only a previously dispatched
 * Execution can recover an unregistered Pod using the pre-rollout layout. */
function executionPodBinding(
	state: ConversationRuntimeStateV2,
	command: Command,
) {
	if (
		state.registeredRuntime &&
		!state.sandboxResource?.policy?.workspaceCheckpoint
	)
		return { registeredRuntime: state.registeredRuntime };
	const dispatched =
		state.runtimeSubmitProtocol !== undefined ||
		(state.executionStatus === "processing" && state.hostSessionRef !== null) ||
		state.metadataRecovery !== undefined;
	if (
		dispatched &&
		[
			"session.status",
			"events.persist",
			"events.ack",
			"execution.renew",
			"turn.stop",
			"generation.cancel",
		].includes(command)
	)
		return { recoverPreRegistrationPod: true as const };
	return {};
}

/** Bounded reuse of one drain's live Kubernetes route observation (#1611). */
const eventRouteProofMaxAgeMs = 2_000;
const eventCommands: readonly Command[] = ["events.persist", "events.ack"];
/** 一次事件读取或 ACK 在停止翻转后最多准备几次（首次 + 2 次重试，#2712）。 */
const eventPreparationAttempts = 3;
/**
 * #3227：只带附件的消息（例如企微图片、文件、视频）正文为空，按 Runtime 输入契约只发送附件；
 * 其他消息照旧发送正文与附件。
 */
function runtimeInputV1(input: {
	readonly text: string;
	readonly attachments: readonly string[];
}) {
	return input.text === "" && input.attachments.length > 0
		? { attachments: [...input.attachments] }
		: { text: input.text, attachments: [...input.attachments] };
}

function unavailable(code = "AUTHORIZATION_UNAVAILABLE"): never {
	throw new ConversationRuntimeHostError(code, true);
}
function denied(code = "AUTHORIZATION_REVOKED"): never {
	throw new ConversationRuntimeHostError(code, true);
}

/** A failure before any Runtime request leaves the original operation unsent. */
function unsentFailure(error: unknown): unknown {
	return error instanceof ConversationRuntimeHostError &&
		error.retryable &&
		!error.notSent
		? new ConversationRuntimeHostError(error.code, true, { notSent: true })
		: error;
}

async function bounded<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	let abort: (() => void) | undefined;
	try {
		signal.throwIfAborted();
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				abort = () =>
					reject(new ConversationRuntimeHostError("RUNTIME_INTERRUPTED", true));
				signal.addEventListener("abort", abort, { once: true });
			}),
		]);
	} finally {
		if (abort) signal.removeEventListener("abort", abort);
	}
}

function projectedNativeToolTemplate(
	binding: ReturnType<
		typeof validateRuntimeModelProjectionV4
	>["standardTemplateBinding"],
): WorkerRuntimeHostClientOptionsV1["nativeToolTemplate"] {
	if (
		(binding.driver === "codex" || binding.driver === "claude") &&
		binding.templateId === binding.driver &&
		(binding.transport === undefined || binding.transport === "paseo-sdk-pod")
	)
		return binding.driver;
	if (
		binding.templateId === "pi" &&
		binding.driver === "pi" &&
		binding.transport === "paseo-sdk-pod"
	)
		return "pi";
	if (
		binding.driver === "acp" &&
		binding.templateId === "opencode" &&
		(binding.transport === undefined || binding.transport === "paseo-sdk-pod")
	)
		return binding.transport === "paseo-sdk-pod"
			? "opencode-paseo"
			: "opencode";
}

function nativeToolTemplateForRoute(
	purpose: "business" | "control",
	workload: WorkloadReconciliationStateV1 | null,
	original: SessionSandboxRuntimeStateV1["controlSource"],
): WorkerRuntimeHostClientOptionsV1["nativeToolTemplate"] {
	if (original) {
		if (!original.policy || !original.modelProjection) return;
		// The resolver verified this original Service against its stored deployment.
		// Old allocations without a model projection cannot attest native tool events.
		try {
			const projection = validateRuntimeModelProjectionV4(
				original.modelProjection,
			);
			const binding = projection.standardTemplateBinding;
			if (
				projection.agentId === original.sandbox.agentId &&
				projection.configurationRevision ===
					original.policy.configurationRevision &&
				binding.imageDigest === original.policy.imageDigest
			)
				return projectedNativeToolTemplate(binding);
		} catch {
			// Other control operations can still use the verified route.
		}
		return;
	}
	const source = (
		purpose === "control" ? workload?.verified : workload?.candidate
	)?.configuration.source;
	if (
		source?.kind === "standard" &&
		(source.templateId === "codex" || source.templateId === "claude")
	)
		return source.templateId;
	return nativeToolTemplate(workload);
}

/** Trusted in-process authorization context is never serialized as an Execution Grant. */
export function createConversationRuntimeV2(
	options: ConversationRuntimeOptionsV2,
) {
	if (!options.workerId || !options.signing.workerId)
		throw new TypeError("Conversation Worker identity is invalid");
	// An empty V4 page costs one authorization check and, at most once per
	// route window, one route observation, not a full preparation, so a short
	// pause keeps the drain close to the Runtime.
	const reconnectDelayMs = options.reconnectDelayMs ?? 250;
	if (
		!Number.isSafeInteger(reconnectDelayMs) ||
		reconnectDelayMs < 1 ||
		reconnectDelayMs > 30_000
	)
		throw new TypeError("Conversation reconnect interval is invalid");
	type CandidateTransport = {
		hold: CandidateDecisionHoldV1;
		sent: boolean;
		pendingReadiness: number;
		closed: boolean;
		nativeSent: boolean;
		nativeItemId?: string;
	};
	const candidateDecision = new AsyncLocalStorage<CandidateTransport>();
	// Only the transport that registered and sent the original native operation
	// can settle it. A new process has no release capability for these entries.
	const nativeCandidateDispatches = new Map<
		string,
		{
			decision: CandidateTransport;
			binding: ReturnType<typeof nativeCandidateBinding>;
			deliveryFence: number;
			executionDeliveryFence: number;
			settling?: boolean;
		}
	>();

	function assertCandidateCurrent() {
		const decision = candidateDecision.getStore();
		if (decision?.closed)
			throw new ConversationRuntimeHostError(
				"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
				true,
				{ notSent: true },
			);
		decision?.hold.assertCurrent();
	}
	function readinessDecision(): CandidateReadinessDecisionV1 | undefined {
		const decision = candidateDecision.getStore();
		return (
			decision && {
				assertCurrent: assertCandidateCurrent,
				sent() {
					assertCandidateCurrent();
					decision.pendingReadiness++;
					return () => {
						decision.pendingReadiness--;
					};
				},
			}
		);
	}
	const fetchWithCandidateDeadline: typeof fetch = (input, init) => {
		const decision = candidateDecision.getStore();
		const path = decision
			? new URL(input instanceof Request ? input.url : String(input)).pathname
			: undefined;
		if (decision && !path?.endsWith("/internal/runtime/v3/status")) {
			assertCandidateCurrent();
			if (!path?.endsWith(runtimeSkillEvidenceNegotiationPath)) {
				decision.sent = true;
				if (path?.endsWith("/native-capability")) decision.nativeSent = true;
			}
		}
		return (options.fetch ?? fetch)(input, init);
	};
	const contexts = new WeakMap<object, Context>();
	const activeInstallations = new Map<
		string,
		{ readonly execution: ConversationRuntimeEventRequestV1 }
	>();
	// The latest event-drain preparation per claim context, reused by its ACKs.
	const drains = new WeakMap<Context, Awaited<ReturnType<typeof prepare>>>();
	const now = options.signing.now ?? Date.now;
	const controller = new AbortController();
	const lifetime = options.signal
		? AbortSignal.any([controller.signal, options.signal])
		: controller.signal;
	const signRuntimeRequest = createWorkerRuntimeGrantSignerV2(options.signing);
	const signRequest: typeof signRuntimeRequest = (...args) => {
		if (args[2] !== "session.status") assertCandidateCurrent();
		return signRuntimeRequest(...args);
	};
	const signV4 = createWorkerRuntimeGrantSignerV4(options.signing);
	const installation = options.connectionInstallation;
	const installationAuthorize = installation?.authorize;
	const installationSigning = { ...options.signing };
	const installationConfiguration = installation
		? RuntimeOAuthConfigurationV1Schema.safeParse(installation.configuration)
		: undefined;
	const installationConfigurationsByAgent =
		installation?.configurationsByAgent === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(
						structuredClone(installation.configurationsByAgent),
					).map(([agentId, value]) => [
						agentId,
						RuntimeOAuthConfigurationV1Schema.safeParse(value),
					]),
				);
	let installationConfigurationsByAgentAndPrincipal:
		| import("@agent-infra/contracts/runtime").RuntimeOAuthConfigurationsByAgentAndPrincipalV1
		| undefined;
	try {
		if (installation?.configurationsByAgentAndPrincipal !== undefined)
			installationConfigurationsByAgentAndPrincipal =
				parseRuntimeOAuthConfigurationsByAgentAndPrincipalV1(
					installation.configurationsByAgentAndPrincipal,
				);
	} catch {
		// Keep this explicit source selected but unusable; never fall back.
	}
	const combined = (signal?: AbortSignal) =>
		signal ? AbortSignal.any([lifetime, signal]) : lifetime;
	function recordDrainStage(
		request: Pick<Request, "conversationId" | "executionId">,
		operationRef: ConversationDrainStageObservationV1["operationRef"],
		startedAt: number,
		outcome: ConversationDrainStageOutcomeV1,
	) {
		try {
			options.recordDrainStage?.({
				operationRef,
				outcome,
				durationMs: performance.now() - startedAt,
				conversationId: request.conversationId,
				executionId: request.executionId,
			});
		} catch {
			// Timing is observational; it never changes Runtime authorization or I/O.
		}
	}
	async function observeDrainStage<T>(
		request: Pick<Request, "conversationId" | "executionId">,
		operationRef: ConversationDrainStageObservationV1["operationRef"],
		signal: AbortSignal,
		task: () => Promise<T>,
	): Promise<T> {
		const startedAt = performance.now();
		let outcome: ConversationDrainStageOutcomeV1 = "completed";
		try {
			return await task();
		} catch (error) {
			outcome = signal.aborted ? "unknown" : "failed";
			throw error;
		} finally {
			recordDrainStage(request, operationRef, startedAt, outcome);
		}
	}

	const keyDependencies = new Set<Promise<unknown>>();
	function trackKeyDependency<T>(work: () => Promise<T>): Promise<T> {
		if (lifetime.aborted)
			throw new ConversationRuntimeHostError("RUNTIME_INTERRUPTED", true);
		const promise = work();
		keyDependencies.add(promise);
		void promise.then(
			() => keyDependencies.delete(promise),
			() => keyDependencies.delete(promise),
		);
		return promise;
	}
	const originalExecutionKeys = options.executionKeys;
	const executionKeys:
		| (WorkerExecutionKeyReaderV4 & {
				readonly readAcceptedExecutionV6?: WorkerExecutionKeyReaderV6["readAcceptedExecution"];
		  })
		| undefined = originalExecutionKeys && {
		readAcceptedExecution: (request) => {
			const readV6 = originalExecutionKeys.readAcceptedExecutionV6;
			const candidate = request as unknown as { schemaVersion?: number };
			if (candidate.schemaVersion === 6 && readV6)
				return trackKeyDependency(() =>
					readV6(
						request as unknown as Parameters<
							WorkerExecutionKeyReaderV6["readAcceptedExecution"]
						>[0],
					),
				) as never;
			return trackKeyDependency(() =>
				originalExecutionKeys.readAcceptedExecution(request),
			);
		},
		readCiphertext: (binding, id) =>
			trackKeyDependency(() =>
				originalExecutionKeys.readCiphertext(binding, id),
			),
		...(originalExecutionKeys.readAcceptedExecutionV6
			? {
					readAcceptedExecutionV6:
						originalExecutionKeys.readAcceptedExecutionV6,
				}
			: {}),
	};
	const originalDecryptor = options.relayKeyDecryptor;
	const decryptor: RelayKeyWorkerDecryptorV1 | undefined =
		originalDecryptor && {
			decrypt: (input) =>
				trackKeyDependency(() => originalDecryptor.decrypt(input)),
		};

	const legacyControlStore = options.legacyControlStore;
	const resolveCurrentApplication = options.resolveCurrentApplication;
	const resolveCurrentApiUseGrant = options.resolveCurrentApiUseGrant;
	const taskAuthorization = createTaskRuntimeAuthorizationUseCaseV1({
		workerId: options.workerId,
		channelAuthorizationCurrent: (record, signal) =>
			options.channelAuthorizationCurrent
				? bounded(options.channelAuthorizationCurrent(record, signal), signal)
				: unavailable("CHANNEL_AUTHORIZATION_UNAVAILABLE"),
		readRuntimeState: (claim, signal) =>
			bounded(options.dispatchStore.readRuntimeState({ claim }), signal),
		readAuthorization: (executionId, signal) =>
			bounded(
				options.taskAuthorizationStore.readExecution(executionId),
				signal,
			),
		...(legacyControlStore
			? {
					readLegacyRecovery: (executionId: string, signal: AbortSignal) =>
						bounded(
							legacyControlStore.readLegacyControlRecovery(executionId),
							signal,
						),
				}
			: {}),
		resolveCurrentUser: (userId, signal) =>
			bounded(resolveCurrentTaskUserV1(options.directory, userId), signal),
		...(resolveCurrentApplication
			? {
					resolveCurrentApplication: (
						applicationId: string,
						agentId: string,
						signal: AbortSignal,
					) =>
						bounded(
							resolveCurrentApplication(applicationId, agentId, signal),
							signal,
						),
				}
			: {}),
		...(resolveCurrentApiUseGrant
			? {
					resolveCurrentApiUseGrant: (
						principal: TaskPrincipalV1,
						agentId: string,
						signal: AbortSignal,
					) =>
						bounded(
							resolveCurrentApiUseGrant(principal, agentId, signal),
							signal,
						),
				}
			: {}),
		recordControl: (input, signal) =>
			bounded(options.taskAuthorizationStore.recordControl(input), signal),
	});
	const {
		current,
		recordSystemControl: control,
		readRuntimeState: stateFor,
	} = taskAuthorization;
	function contextFor(request: Request) {
		const reference = request.runtimeGrant;
		if (reference === null || typeof reference !== "object")
			denied("TASK_AUTHORIZATION_CONTEXT_INVALID");
		const context = contexts.get(reference);
		if (!context) denied("TASK_AUTHORIZATION_CONTEXT_INVALID");
		if (
			request.requestId !== context.claim.requestId &&
			request.requestId !== context.claim.metadataRecovery?.id
		)
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		for (const key of [
			"agentId",
			"actorId",
			"channelId",
			"conversationId",
			"executionId",
			"turnId",
			"sessionGeneration",
			"traceId",
		] as const)
			if (request[key] !== context.claim[key])
				denied("TASK_AUTHORIZATION_BINDING_INVALID");
		if (context.claim.leaseOwner !== options.workerId)
			denied("RUNTIME_FENCE_STALE");
		return context;
	}
	async function prepare(
		request: Request,
		command: Command,
		signal: AbortSignal,
	) {
		return observeDrainStage(request, "drain.prepare", signal, () =>
			prepareCore(request, command, signal),
		);
	}
	async function prepareCore(
		request: Request,
		command: Command,
		signal: AbortSignal,
	) {
		const context = contextFor(request);
		let state = await stateFor(context, signal);
		const beforeRoute = await current(context, state, command, signal);
		let authority = beforeRoute.authority;
		const target = await bounded(
			options.resolveRuntimeHost({
				candidateReadinessDecision: readinessDecision(),
				...(candidateDecision.getStore()
					? { candidateBusinessDecision: true as const }
					: {}),
				agentId: context.claim.agentId,
				conversationId: context.claim.conversationId,
				actorId: context.claim.actorId,
				channelId: context.claim.channelId,
				principal: context.claim.principal,
				sessionGeneration: context.claim.sessionGeneration,
				deliveryFence: context.claim.deliveryFence,
				signal,
				workload: beforeRoute.record.workload,
				sandboxResource: state.sandboxResource,
				...executionPodBinding(state, command),
				...(context.claim.archiveRecovery
					? {
							requireSandboxObservation: true as const,
							archiveRecovery: true as const,
						}
					: {}),
				purpose: authority.purpose,
				command,
				// 签名 readiness 只要求在发送前最后一次解析执行（#2134）：通常是 postTarget，
				// Session Sandbox 复用分支是 finalTarget（#3966）。
				reuseSignedReadiness: true,
				...(authority.purpose === "control"
					? { skipControlReadiness: true as const }
					: {}),
			}),
			signal,
		);
		if (target.workerId !== options.signing.workerId)
			denied("RUNTIME_WORKER_BINDING_INVALID");
		// Directory, route and control persistence all cross asynchronous boundaries.
		// Recheck the authorization and route after the first resolution. Two rounds
		// used to run here back to back, with no resolution or send between them; a
		// change landing after this round is still caught by the round that follows
		// the next resolution, before anything is sent (#3960).
		state = await stateFor(context, signal);
		const finalRoute = await current(context, state, command, signal);
		if (finalRoute.authority.purpose !== beforeRoute.authority.purpose) {
			if (finalRoute.authority.purpose === "control")
				await control(context, finalRoute.authority.reason, signal);
			unavailable("RUNTIME_ROUTE_STALE");
		}
		if (
			beforeRoute.record.configurationRevision !==
				finalRoute.record.configurationRevision ||
			!isDeepStrictEqual(beforeRoute.record.agent, finalRoute.record.agent) ||
			!isDeepStrictEqual(
				beforeRoute.record.workload,
				finalRoute.record.workload,
			)
		)
			unavailable("RUNTIME_ROUTE_STALE");
		authority = finalRoute.authority;
		// A Session Sandbox business submit may send to this observation without a
		// third resolution (#3347). It is then the last resolution before the send,
		// so it runs the full signed readiness (HLD §8.2, #3966).
		const reusableFinalTarget =
			finalRoute.authority.purpose === "business" &&
			state.sandboxResource != null &&
			(command === "turn.submit" ||
				command === "turn.supplement" ||
				command === "native-capability.invoke");
		const finalTarget = await bounded(
			options.resolveRuntimeHost({
				candidateReadinessDecision: readinessDecision(),
				...(candidateDecision.getStore()
					? { candidateBusinessDecision: true as const }
					: {}),
				agentId: context.claim.agentId,
				conversationId: context.claim.conversationId,
				actorId: context.claim.actorId,
				channelId: context.claim.channelId,
				principal: context.claim.principal,
				sessionGeneration: context.claim.sessionGeneration,
				deliveryFence: context.claim.deliveryFence,
				signal,
				workload: finalRoute.record.workload,
				sandboxResource: state.sandboxResource,
				...executionPodBinding(state, command),
				...(context.claim.archiveRecovery
					? {
							requireSandboxObservation: true as const,
							archiveRecovery: true as const,
						}
					: {}),
				purpose: finalRoute.authority.purpose,
				command,
				...(reusableFinalTarget ? {} : { reuseSignedReadiness: true as const }),
				...(finalRoute.authority.purpose === "control"
					? { skipControlReadiness: true as const }
					: {}),
			}),
			signal,
		);
		if (finalTarget.workerId !== options.signing.workerId)
			denied("RUNTIME_WORKER_BINDING_INVALID");
		const finalTargetObservedAt = now();
		state = await stateFor(context, signal);
		const postTargetRoute = await current(context, state, command, signal);
		if (postTargetRoute.authority.purpose !== finalRoute.authority.purpose) {
			if (postTargetRoute.authority.purpose === "control")
				await control(context, postTargetRoute.authority.reason, signal);
			unavailable("RUNTIME_ROUTE_STALE");
		}
		if (
			postTargetRoute.record.configurationRevision !==
				finalRoute.record.configurationRevision ||
			!isDeepStrictEqual(
				postTargetRoute.record.agent,
				finalRoute.record.agent,
			) ||
			!isDeepStrictEqual(
				postTargetRoute.record.workload,
				finalRoute.record.workload,
			)
		)
			unavailable("RUNTIME_ROUTE_STALE");
		authority = postTargetRoute.authority;
		if (state.stopPending && authority.purpose === "business") {
			await control(context, "stop", signal);
			unavailable("RUNTIME_ROUTE_STALE");
		}
		const beforeFinalControl =
			command === "turn.stop" ? structuredClone(state) : undefined;
		let routeObservedAt = finalTargetObservedAt;
		let postTarget = finalTarget;
		const canReuseFinalTarget =
			reusableFinalTarget &&
			state.sandboxResource != null &&
			isDeepStrictEqual(postTargetRoute.record, finalRoute.record);
		if (
			!canReuseFinalTarget ||
			now() - finalTargetObservedAt >= eventRouteProofMaxAgeMs
		) {
			routeObservedAt = now();
			postTarget = await bounded(
				options.resolveRuntimeHost({
					candidateReadinessDecision: readinessDecision(),
					...(candidateDecision.getStore()
						? { candidateBusinessDecision: true as const }
						: {}),
					agentId: context.claim.agentId,
					conversationId: context.claim.conversationId,
					actorId: context.claim.actorId,
					channelId: context.claim.channelId,
					principal: context.claim.principal,
					sessionGeneration: context.claim.sessionGeneration,
					deliveryFence: context.claim.deliveryFence,
					signal,
					workload: postTargetRoute.record.workload,
					sandboxResource: state.sandboxResource,
					...executionPodBinding(state, command),
					...(context.claim.archiveRecovery
						? {
								requireSandboxObservation: true as const,
								archiveRecovery: true as const,
							}
						: {}),
					purpose: postTargetRoute.authority.purpose,
					command,
				}),
				signal,
			);
		}
		if (
			postTarget.workerId !== options.signing.workerId ||
			(context.claim.archiveRecovery && !postTarget.archiveTarget) ||
			!isDeepStrictEqual(postTarget, finalTarget)
		)
			unavailable("RUNTIME_ROUTE_STALE");
		state = await stateFor(context, signal);
		if (
			beforeFinalControl &&
			!isDeepStrictEqual(
				stopPreparationBinding(state),
				stopPreparationBinding(beforeFinalControl),
			)
		)
			unavailable("RUNTIME_FENCE_STALE");
		const afterTargetRoute = await current(context, state, command, signal);
		if (
			afterTargetRoute.authority.purpose !== postTargetRoute.authority.purpose
		) {
			if (afterTargetRoute.authority.purpose === "control")
				await control(context, afterTargetRoute.authority.reason, signal);
			unavailable("RUNTIME_ROUTE_STALE");
		}
		if (
			afterTargetRoute.record.configurationRevision !==
				postTargetRoute.record.configurationRevision ||
			!isDeepStrictEqual(
				afterTargetRoute.record.agent,
				postTargetRoute.record.agent,
			) ||
			!isDeepStrictEqual(
				afterTargetRoute.record.workload,
				postTargetRoute.record.workload,
			)
		)
			unavailable("RUNTIME_ROUTE_STALE");
		authority = afterTargetRoute.authority;
		const nativeToolTemplate = nativeToolTemplateForRoute(
			authority.purpose,
			afterTargetRoute.record.workload,
			postTarget.retainedRuntimeRoute
				? state.sandboxResource?.retainedPaseoSource
				: authority.purpose === "control"
					? state.sandboxResource?.controlSource
					: undefined,
		);
		const client = createWorkerRuntimeHostClientV3({
			...postTarget,
			nativeToolTemplate,
			fetch: options.holdCandidateDecision
				? fetchWithCandidateDeadline
				: options.fetch,
		});
		const base = {
			schemaVersion: 3 as const,
			requestId: context.claim.metadataRecovery?.id ?? context.claim.requestId,
			traceId: context.claim.traceId,
			principal: context.principal,
			agentId: context.claim.agentId,
			channelId: context.claim.channelId,
			conversationId: context.claim.conversationId,
			executionId: context.claim.executionId,
			turnId: context.claim.turnId,
			sessionGeneration: context.claim.sessionGeneration,
			hostSessionRef: state.hostSessionRef,
			operation: {
				kind: "execution" as const,
				id: context.claim.executionId,
				deliveryFence: context.claim.executionDeliveryFence,
				executionDeliveryFence: context.claim.executionDeliveryFence,
			},
		};
		return {
			context,
			state: structuredClone(state) as ConversationRuntimeStateV2,
			authority,
			client,
			nativeToolTemplate,
			base,
			target: postTarget,
			route: structuredClone(afterTargetRoute.record),
			// Shared by every continuation of this preparation, so a refreshed
			// observation also covers the drain's later reads and ACKs.
			routeProof: { observedAt: routeObservedAt },
		};
	}
	function customBusiness(prepared: Awaited<ReturnType<typeof prepare>>) {
		const source = prepared.route.workload?.candidate.configuration.source;
		if (
			prepared.state.runtimeSubmitProtocol !== undefined &&
			prepared.state.runtimeSubmitProtocol !== "v2" &&
			prepared.state.runtimeSubmitProtocol !== "v4"
		)
			unavailable("RELAY_KEY_UNAVAILABLE");
		if (source?.kind === "standard") {
			// The persisted Store protocol is the V4 rollout authority. Historical
			// or V2 records must never fall back to a static business Key.
			if (prepared.state.runtimeSubmitProtocol === "v4") return false;
			unavailable("RELAY_KEY_UNAVAILABLE");
		}
		if (
			source?.kind !== "custom" ||
			source.interactionMode !== "platform-adapter"
		)
			unavailable("RUNTIME_WORKLOAD_UNAVAILABLE");
		if (
			prepared.state.runtimeSubmitProtocol === "v4" ||
			prepared.context.claim.executionSource != null ||
			prepared.context.claim.relayKeyBinding != null
		)
			unavailable("RUNTIME_REQUEST_INVALID");
		return true;
	}
	function keyedIdentity(prepared: Awaited<ReturnType<typeof prepare>>) {
		const claim = prepared.context.claim;
		const binding = claim.relayKeyBinding;
		if (
			prepared.state.runtimeSubmitProtocol !== "v4" ||
			!claim.executionSource ||
			!binding
		)
			unavailable("RELAY_KEY_UNAVAILABLE");
		return {
			executionSource: claim.executionSource,
			keyBinding: {
				purpose: binding.purpose,
				subjectId: binding.subjectId,
				ciphertextRef: binding.keyId,
				version: binding.keyVersion,
			},
		};
	}
	async function assertCurrentPrepared(
		prepared: Awaited<ReturnType<typeof prepare>>,
		command: Command,
		signal: AbortSignal,
		allowCursorProgress = false,
		options?: { skipControlReadiness: true },
	) {
		return observeDrainStage(
			prepared.context.claim,
			"drain.route",
			signal,
			() =>
				assertCurrentPreparedCore(
					prepared,
					command,
					signal,
					allowCursorProgress,
					options,
				),
		);
	}
	async function assertCurrentPreparedCore(
		prepared: Awaited<ReturnType<typeof prepare>>,
		command: Command,
		signal: AbortSignal,
		allowCursorProgress = false,
		checks?: { skipControlReadiness: true },
	) {
		const state = await stateFor(prepared.context, signal);
		const decision = await current(prepared.context, state, command, signal);
		if (!isDeepStrictEqual(decision.authority, prepared.authority))
			unavailable("RUNTIME_ROUTE_STALE");
		if (!isDeepStrictEqual(decision.record, prepared.route))
			unavailable("RUNTIME_ROUTE_STALE");
		// Authorization, the Platform route record and the fenced state are
		// checked on every request. Only the live Kubernetes route observation
		// of an event drain is reused, and only within a bounded window (#1611).
		// The age is taken after the authorization check, so only the fenced
		// state read below separates it from the send. A fresh observation is
		// timed from before it starts and is followed by the same checks as
		// before #1611; expiring during them never aborts the drain.
		const age = now() - prepared.routeProof.observedAt;
		const reuseRoute =
			!prepared.context.claim.archiveRecovery &&
			eventCommands.includes(command) &&
			age >= 0 &&
			age < eventRouteProofMaxAgeMs;
		let routeObservedAt: number | undefined;
		if (!reuseRoute) {
			routeObservedAt = now();
			const target = await bounded(
				options.resolveRuntimeHost({
					candidateReadinessDecision: readinessDecision(),
					...(candidateDecision.getStore()
						? { candidateBusinessDecision: true as const }
						: {}),
					agentId: prepared.context.claim.agentId,
					conversationId: prepared.context.claim.conversationId,
					actorId: prepared.context.claim.actorId,
					channelId: prepared.context.claim.channelId,
					principal: prepared.context.claim.principal,
					sessionGeneration: prepared.context.claim.sessionGeneration,
					deliveryFence: prepared.context.claim.deliveryFence,
					signal,
					workload: decision.record.workload,
					sandboxResource: state.sandboxResource,
					...executionPodBinding(state, command),
					...(prepared.context.claim.archiveRecovery
						? {
								requireSandboxObservation: true as const,
								archiveRecovery: true as const,
							}
						: {}),
					purpose: decision.authority.purpose,
					command,
					...checks,
					// 准备阶段最后一次解析已对同一 Pod 完成签名 readiness，发送前复核沿用（#2134）。
					...(!prepared.context.claim.archiveRecovery
						? { reuseSignedReadiness: true as const }
						: {}),
				}),
				signal,
			);
			if (!isDeepStrictEqual(target, prepared.target))
				unavailable("RUNTIME_ROUTE_STALE");
			const latestState = await stateFor(prepared.context, signal);
			const latest = await current(
				prepared.context,
				latestState,
				command,
				signal,
			);
			if (
				!isDeepStrictEqual(latest.authority, prepared.authority) ||
				!isDeepStrictEqual(latest.record, prepared.route)
			)
				unavailable("RUNTIME_ROUTE_STALE");
		}
		// The last await revalidates the owned lease/fence after directory and route waits.
		const fenced = await stateFor(prepared.context, signal);
		// #3445：补充指令与原 Turn 的事件排空是两个 outbox item，排空提交事件会并发推进 Runtime
		// 游标；补充指令不读取事件，只忽略游标的变化，其他字段仍逐一复核。
		const comparable = (value: ConversationRuntimeStateV2) =>
			command === "turn.supplement" || allowCursorProgress
				? { ...value, runtimeCursor: null }
				: value;
		if (!isDeepStrictEqual(comparable(fenced), comparable(prepared.state)))
			unavailable("RUNTIME_FENCE_STALE");
		signal.throwIfAborted();
		if (routeObservedAt !== undefined)
			prepared.routeProof.observedAt = routeObservedAt;
	}
	async function assertStopPrepared(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
	) {
		const state = await stateFor(prepared.context, signal);
		const decision = await current(
			prepared.context,
			state,
			"turn.stop",
			signal,
		);
		if (
			!isDeepStrictEqual(decision.authority, prepared.authority) ||
			!isDeepStrictEqual(decision.record, prepared.route)
		)
			unavailable("RUNTIME_ROUTE_STALE");
		// Store revalidates the original claim's lease and both delivery fences
		// after the authorization await. Only committed cursor progress may differ.
		const fenced = await stateFor(prepared.context, signal);
		if (
			executionStatusTerminal(fenced.executionStatus) ||
			!isDeepStrictEqual(
				stopPreparationBinding(fenced),
				stopPreparationBinding(prepared.state),
			)
		)
			unavailable("RUNTIME_FENCE_STALE");
		signal.throwIfAborted();
	}

	/** Continue an event drain with the route it already proved (#1525). Each
	 * V4 read or ACK re-checks the current authorization, Platform route record
	 * and fenced state in `assertCurrentPrepared` before it leaves the Worker,
	 * and re-observes the live route once its proof is older than the bounded
	 * window (#1611); only the committed cursor may advance between requests.
	 * Anything else takes the full path. */
	async function continuePrepared(
		previous: Awaited<ReturnType<typeof prepare>>,
		request: Request,
		command: "events.persist" | "events.ack",
		signal: AbortSignal,
	) {
		if (previous.state.runtimeSubmitProtocol !== "v4")
			return prepare(request, command, signal);
		const state = await stateFor(previous.context, signal);
		if (
			!isDeepStrictEqual(
				{ ...state, runtimeCursor: null },
				{ ...previous.state, runtimeCursor: null },
			)
		)
			return prepare(request, command, signal);
		return {
			...previous,
			state: structuredClone(state) as ConversationRuntimeStateV2,
		};
	}
	/**
	 * 事件读取或 ACK 的这一步是否因 stop 而过期（#2712）。stop 在一次准备的多个 await 之间（或
	 * 准备与发送之间）被受理时，授权目的会从 business 变成 control，prepareCore / 发送前复核以
	 * RUNTIME_ROUTE_STALE / RUNTIME_FENCE_STALE 结束这一步。这只说明这一步过期，不是排空失败：
	 * 只要 Turn 的 stop 待处理、已送达（锁存了 stop 控制记录）或 Turn 已经结束，就用同一个租约重新准备，按当前授权继续，
	 * 和流中途遇到 stop 时一样（见 events）。其他失败照旧交还 Core 重试。
	 */
	async function stopInvalidated(
		error: unknown,
		request: Request,
		signal: AbortSignal,
	) {
		if (
			signal.aborted ||
			!(error instanceof ConversationRuntimeHostError) ||
			!error.retryable ||
			(error.code !== "RUNTIME_ROUTE_STALE" &&
				error.code !== "RUNTIME_FENCE_STALE")
		)
			return false;
		const state = await stateFor(contextFor(request), signal);
		return (
			state.stopPending ||
			// stop 已送达：Store 把 stop 记为 completed，stopPending 翻为 false，但 Execution 要等
			// Runtime 的终态事件落库才结束；锁存的 stop 控制记录说明这次过期仍是 stop 引起的（#2720）。
			state.latchedControlReason === "stop" ||
			["completed", "failed", "cancelled"].includes(state.executionStatus)
		);
	}
	/**
	 * 准备一次事件读取或 ACK；因 stop 过期时重新准备，最多 eventPreparationAttempts 次（#2712）。
	 * 之前这个失败会让整次排空退回 Core 按退避重试，并把 Execution 记为 unknown；这段时间 stop
	 * 送不到 Runtime，Turn 会照常跑完。
	 */
	async function prepareEventStep(
		request: Request,
		command: "events.persist" | "events.ack",
		signal: AbortSignal,
		previous?: Awaited<ReturnType<typeof prepare>>,
	) {
		for (let attempt = 1; ; attempt++) {
			try {
				return previous && attempt === 1
					? await continuePrepared(previous, request, command, signal)
					: await prepare(request, command, signal);
			} catch (error) {
				if (
					attempt >= eventPreparationAttempts ||
					!(await stopInvalidated(error, request, signal))
				)
					throw error;
			}
		}
	}
	function v4Client(
		prepared: Awaited<ReturnType<typeof prepare>>,
		command: Command,
		signal: AbortSignal,
		assertCurrent = () => assertCurrentPrepared(prepared, command, signal),
	) {
		const claim = prepared.context.claim;
		return createWorkerRuntimeHostClientV4({
			...prepared.target,
			nativeToolTemplate: prepared.nativeToolTemplate,
			fetch: options.holdCandidateDecision
				? fetchWithCandidateDeadline
				: options.fetch,
			verifyGrant: signV4.verify,
			verifyGrantV5: signV4.verifyV5,
			executionKeys,
			decryptor,
			...(claim.modelOptionId && claim.reasoningLevel
				? {
						selection: {
							schemaVersion: 1 as const,
							modelOptionId: claim.modelOptionId,
							reasoningLevel: claim.reasoningLevel,
						},
					}
				: {}),
			assertCurrentAuthorization: assertCurrent,
			signRecovery: (
				originalRequest,
				acceptedHostSessionRef,
				acceptedOperationDigest,
				authorizationRecordId,
			) => {
				assertCandidateCurrent();
				return signV4.signRecovery(
					originalRequest,
					acceptedHostSessionRef,
					acceptedOperationDigest,
					authorizationRecordId,
				);
			},
			signRecoveryV5: (
				originalRequest,
				acceptedHostSessionRef,
				acceptedOperationDigest,
				acceptedAttachmentIds,
				authorizationRecordId,
			) => {
				assertCandidateCurrent();
				return signV4.signRecoveryV5(
					originalRequest,
					acceptedHostSessionRef,
					acceptedOperationDigest,
					acceptedAttachmentIds,
					authorizationRecordId,
				);
			},
		});
	}
	function v6Client(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
		assertCurrent = () =>
			assertCurrentPrepared(prepared, "native-capability.invoke", signal),
	) {
		const keys = executionKeys as unknown as
			| WorkerExecutionKeyReaderV6
			| undefined;
		if (!keys || !decryptor) unavailable("RUNTIME_KEY_UNAVAILABLE");
		return createWorkerRuntimeHostClientV6({
			...prepared.target,
			fetch: options.holdCandidateDecision
				? fetchWithCandidateDeadline
				: options.fetch,
			executionKeys: keys,
			decryptor,
			signGrant: (request, authorizationRecordId) => {
				assertCandidateCurrent();
				return signV4.signV6(request, authorizationRecordId);
			},
			verifyGrant: signV4.verifyV6,
			assertCurrentAuthorization: assertCurrent,
		});
	}
	function workspaceSummaryApproval(
		prepared: Awaited<ReturnType<typeof prepare>>,
	) {
		const release = options.codexWorkspaceSummary;
		const { state, context, route } = prepared;
		const { claim } = context;
		const resource = state.sandboxResource;
		const native = claim.nativeCapability;
		const verified = route.workload?.verified;
		if (
			!release ||
			!resource?.codexWorkspaceSummaryRef ||
			resource.paseoStdioCandidate ||
			resource.status !== "ready" ||
			resource.desiredState !== "running" ||
			!resource.policy ||
			resource.policy.namespace !== release.target.namespace ||
			resource.policy.imageDigest !== release.binding.imageDigest ||
			// A reclaimed terminal can only drain the original journal, never submit.
			(prepared.authority.purpose === "control" &&
				(prepared.authority.reason !== "recovery" ||
					!isNativeTerminalControlDrain(claim))) ||
			!("revokedAt" in route) ||
			route.revokedAt ||
			!verified ||
			state.runtimeSubmitProtocol !== "v4" ||
			claim.executionSource !== "web" ||
			claim.channelId !== "web" ||
			claim.operation !== "conversation.native-capability.invoke.v1" ||
			native?.capabilityKind !== "skill" ||
			native.attachments !== undefined ||
			native.capabilitySourceVersion !== release.skill.version
		)
			return;
		const { sandbox, policy } = resource;
		if (
			sandbox.agentId !== claim.agentId ||
			sandbox.sessionId !== claim.conversationId ||
			sandbox.generation !== claim.sessionGeneration ||
			sandbox.principal.id !== claim.actorId ||
			sandbox.channelId !== claim.channelId ||
			context.principal.kind !== "user" ||
			context.principal.id !== claim.actorId ||
			(claim.sandbox && !isDeepStrictEqual(sandbox, claim.sandbox))
		)
			return;
		try {
			const deployment = AgentWorkloadDesiredV1Schema.parse(
				verified.deployment,
			);
			const projection = validateRuntimeModelProjectionV4(
				verified.modelProjection,
				verified.configuration,
			);
			if (
				deployment.agentId !== claim.agentId ||
				deployment.desiredState !== "running" ||
				deployment.configRevision !== policy.configurationRevision ||
				deployment.workloadRevision !== policy.workloadRevision ||
				deployment.imageDigest !== policy.imageDigest ||
				projection.agentId !== claim.agentId ||
				projection.configurationRevision !== policy.configurationRevision ||
				!isDeepStrictEqual(projection.standardTemplateBinding, release.binding)
			)
				return;
			const reference = codexWorkspaceSummaryRefV1(
				release,
				sandbox,
				claim.authorizationRevision,
				policy.configurationRevision,
				policy.workloadRevision,
			);
			if (reference === resource.codexWorkspaceSummaryRef) return release;
		} catch {
			return;
		}
	}
	async function skillEvidenceVersion(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
	) {
		if (
			(!prepared.state.sandboxResource?.paseoStdioCandidate &&
				!workspaceSummaryApproval(prepared)) ||
			prepared.context.claim.nativeCapability?.capabilityKind !== "skill" ||
			!(await options.supportsSkillEvidence?.())
		)
			return undefined;
		const supported = await v4Client(
			prepared,
			"events.persist",
			signal,
		).supportsSkillEvidence(prepared.base.traceId, signal);
		return supported ? (1 as const) : undefined;
	}

	async function dispatchBusinessV4(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
	) {
		const { context, state, authority, base } = prepared;
		assertCandidateCurrent();
		if (authority.purpose !== "business")
			denied("TASK_AUTHORIZATION_CONTROL_ONLY");
		const claim = context.claim;
		const native =
			claim.operation === "conversation.native-capability.invoke.v1";
		if (native) {
			if (!claim.nativeCapability || !state.hostSessionRef)
				unavailable("RUNTIME_REQUEST_INVALID");
			const identity = keyedIdentity(prepared);
			if (claim.nativeCapability.attachments !== undefined) {
				if (claim.nativeCapability.capabilityKind !== "skill")
					unavailable("RUNTIME_REQUEST_INVALID");
				const unsigned: RuntimeNativeCapabilityRequestV5 = {
					...(state.workspaceCheckpoint && {
						workspaceCheckpoint: state.workspaceCheckpoint,
					}),
					...base,
					schemaVersion: 5,
					...identity,
					hostSessionRef: state.hostSessionRef,
					operation: {
						kind: "execution",
						id: claim.executionId,
						deliveryFence: claim.deliveryFence,
						executionDeliveryFence: claim.executionDeliveryFence,
					},
					capabilityId: claim.nativeCapability.capabilityId,
					capabilityKind: "skill",
					directoryRevision: claim.nativeCapability.directoryRevision,
					parameters: claim.nativeCapability.parameters,
					parametersDigest: claim.nativeCapability.parametersDigest,
					capabilitySourceVersion:
						claim.nativeCapability.capabilitySourceVersion,
					attachments: claim.nativeCapability.attachments.map((attachment) => ({
						attachmentId: attachment.fileId,
						sha256: attachment.sha256,
						byteLength: attachment.byteLength,
						mediaType: attachment.mediaType,
					})),
					grant: {
						schemaVersion: 4,
						format: "runtime-execution-jws",
						token: "unsigned.unsigned.unsigned",
					},
				};
				const response = await v4Client(
					prepared,
					"native-capability.invoke",
					signal,
				).nativeCapabilityV5(
					{
						...unsigned,
						grant: await signV4.signV5(
							unsigned,
							authority.authorizationRecordId,
						),
					},
					signal,
				);
				return { ...response, schemaVersion: 1 as const };
			}
			const factVersion = await skillEvidenceVersion(prepared, signal);
			const unsigned: RuntimeBusinessRequestV4 = {
				...(factVersion && { skillEvidenceVersion: factVersion }),
				...(state.workspaceCheckpoint && {
					workspaceCheckpoint: state.workspaceCheckpoint,
				}),
				...base,
				schemaVersion: 4,
				...identity,
				hostSessionRef: state.hostSessionRef,
				operation: {
					kind: "execution",
					id: claim.executionId,
					deliveryFence: claim.deliveryFence,
					executionDeliveryFence: claim.executionDeliveryFence,
				},
				capabilityId: claim.nativeCapability.capabilityId,
				capabilityKind: claim.nativeCapability.capabilityKind,
				directoryRevision: claim.nativeCapability.directoryRevision,
				parameters: claim.nativeCapability.parameters,
				parametersDigest: claim.nativeCapability.parametersDigest,
				capabilitySourceVersion: claim.nativeCapability.capabilitySourceVersion,
				grant: {
					schemaVersion: 4,
					format: "runtime-execution-jws",
					token: "unsigned.unsigned.unsigned",
				},
			};
			const client = v4Client(prepared, "native-capability.invoke", signal);
			const response = await client.nativeCapability(
				{
					...unsigned,
					grant: signV4.sign(unsigned, authority.authorizationRecordId),
				},
				signal,
			);
			return { ...response, schemaVersion: 1 as const };
		}
		if (!claim.input || !claim.modelOptionId || !claim.reasoningLevel)
			unavailable("RUNTIME_REQUEST_INVALID");
		const identity = keyedIdentity(prepared);
		const submit = claim.operation !== "conversation.turn.supplement.v1";
		if (
			submit &&
			state.requiredCheckpointSequence &&
			!state.workspaceCheckpoint
		)
			unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		if (submit && state.originalSubmitHostSessionRef === undefined)
			unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		if (!submit && (!state.hostSessionRef || !claim.messageId))
			unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		const unsigned: RuntimeBusinessRequestV4 = submit
			? {
					...base,
					schemaVersion: 4,
					...identity,
					hostSessionRef: state.originalSubmitHostSessionRef as string | null,
					...(state.workspaceCheckpoint && {
						workspaceCheckpoint: state.workspaceCheckpoint,
					}),
					input: runtimeInputV1(claim.input),
					selection: {
						schemaVersion: 1,
						modelOptionId: claim.modelOptionId,
						reasoningLevel: claim.reasoningLevel,
					},
					grant: {
						schemaVersion: 4,
						format: "runtime-execution-jws",
						token: "unsigned.unsigned.unsigned",
					},
				}
			: {
					...base,
					schemaVersion: 4,
					...identity,
					hostSessionRef: state.hostSessionRef as string,
					operation: {
						kind: "message",
						id: claim.messageId as string,
						deliveryFence: claim.deliveryFence,
						executionDeliveryFence: claim.executionDeliveryFence,
					},
					input: runtimeInputV1(claim.input),
					grant: {
						schemaVersion: 4,
						format: "runtime-execution-jws",
						token: "unsigned.unsigned.unsigned",
					},
				};
		const command = submit ? "turn.submit" : "turn.supplement";
		const client = v4Client(prepared, command, signal);
		const request = {
			...unsigned,
			grant: signV4.sign(unsigned, authority.authorizationRecordId),
		};
		const response = await (submit
			? client.submitTurn(request, signal)
			: client.supplement(request, signal));
		return { ...response, schemaVersion: submit ? (2 as const) : (1 as const) };
	}
	async function* readPreparedEvents(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
	) {
		const startedAt = performance.now();
		let outcome: ConversationDrainStageOutcomeV1 = "completed";
		try {
			yield* readPreparedEventsCore(prepared, signal);
		} catch (error) {
			outcome = signal.aborted ? "unknown" : "failed";
			throw error;
		} finally {
			recordDrainStage(
				prepared.context.claim,
				"drain.host_read",
				startedAt,
				outcome,
			);
		}
	}
	async function* readPreparedEventsCore(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
	) {
		const { state, authority, client, base } = prepared;
		if (!state.hostSessionRef) unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		const body = {
			...base,
			hostSessionRef: state.hostSessionRef,
			consumer: "platform_worker_persistence" as const,
			afterCursor: state.runtimeCursor,
		};
		if (state.runtimeSubmitProtocol !== "v4") {
			yield* client.events(
				{ ...body, grant: signRequest(body, authority, "events.persist") },
				signal,
			);
			return;
		}
		const factVersion = await skillEvidenceVersion(prepared, signal);
		const request: RuntimeEventReadRequestV4 =
			RuntimeEventReadRequestV4Schema.parse({
				...body,
				schemaVersion: 4,
				...(factVersion && { skillEvidenceVersion: factVersion }),
				...keyedIdentity(prepared),
				grant: {
					schemaVersion: 2,
					format: "runtime-execution-jws",
					token: "unsigned.unsigned.unsigned",
				},
			});
		const grant = await signV4.signEvent(request, authority);
		const replay = await v4Client(
			prepared,
			"events.persist",
			signal,
		).readEvents({ ...request, grant }, signal);
		for (const event of replay.events) {
			if (
				event.type === "skill.evidence" &&
				!state.sandboxResource?.paseoStdioCandidate
			) {
				const release = workspaceSummaryApproval(prepared);
				const skill = prepared.context.claim.nativeCapability;
				if (
					!factVersion ||
					!release ||
					!skill ||
					!matchesWorkspaceSummaryEvidenceV1(release, event.payload) ||
					event.payload.capabilityId !== skill.capabilityId ||
					event.payload.directoryRevision !== skill.directoryRevision ||
					event.payload.parametersDigest !== skill.parametersDigest
				)
					unavailable("RUNTIME_EVENT_INVALID");
				await assertCurrentPrepared(prepared, "events.persist", signal, true);
			}
			yield event;
		}
	}
	function continueSafetyEvidence(
		prepared: Awaited<ReturnType<typeof prepare>>,
	) {
		const reader = options.safetyEvidence;
		const { context, state, target } = prepared;
		if (
			!reader ||
			context.kind !== "business" ||
			!state.sandboxResource ||
			state.runtimeSubmitProtocol !== "v4"
		)
			return;
		try {
			reader.afterAcknowledge({
				baseUrl: target.baseUrl,
				serviceToken: target.serviceToken,
				traceId: context.claim.traceId,
				claim: {
					agentId: context.claim.agentId,
					conversationId: context.claim.conversationId,
					executionId: context.claim.executionId,
					sessionGeneration: context.claim.sessionGeneration,
					executionDeliveryFence: context.claim.executionDeliveryFence,
					authorizationRevision: context.claim.authorizationRevision,
				},
				sandboxResource: state.sandboxResource,
			});
		} catch {
			// Evidence stays UNPROVEN; the business ACK already succeeded.
		}
	}
	async function acknowledgePrepared(
		prepared: Awaited<ReturnType<typeof prepare>>,
		request: ConversationRuntimeEventRequestV1 & { confirmedCursor: string },
		signal: AbortSignal,
		assertCurrent?: () => Promise<void>,
	) {
		const startedAt = performance.now();
		let outcome: ConversationDrainStageOutcomeV1 = "completed";
		try {
			await acknowledgePreparedCore(
				prepared,
				request.confirmedCursor,
				signal,
				assertCurrent,
			);
		} catch (error) {
			outcome = signal.aborted ? "unknown" : "failed";
			throw error;
		} finally {
			recordDrainStage(prepared.context.claim, "drain.ack", startedAt, outcome);
		}
		if (prepared.state.runtimeCursor === request.confirmedCursor)
			await recheckNativeCandidateAfterAcknowledgement(
				prepared,
				request,
				signal,
			);
	}
	async function acknowledgePreparedCore(
		prepared: Awaited<ReturnType<typeof prepare>>,
		confirmedCursor: string,
		signal: AbortSignal,
		assertCurrent?: () => Promise<void>,
	) {
		const { state, authority, client, base } = prepared;
		if (state.runtimeCursor !== confirmedCursor) return;
		if (!state.hostSessionRef) unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		const body = {
			...base,
			hostSessionRef: state.hostSessionRef,
			consumer: "platform_worker_persistence" as const,
			confirmedCursor,
		};
		if (state.runtimeSubmitProtocol !== "v4") {
			await client.acknowledgeEvents(
				{ ...body, grant: signRequest(body, authority, "events.ack") },
				signal,
			);
			return;
		}
		const factVersion = await skillEvidenceVersion(prepared, signal);
		const v4: RuntimeEventAckRequestV4 = RuntimeEventAckRequestV4Schema.parse({
			...body,
			schemaVersion: 4,
			...(factVersion && { skillEvidenceVersion: factVersion }),
			...keyedIdentity(prepared),
			grant: {
				schemaVersion: 2,
				format: "runtime-execution-jws",
				token: "unsigned.unsigned.unsigned",
			},
		});
		const grant = await signV4.signEvent(v4, authority);
		await v4Client(
			prepared,
			"events.ack",
			signal,
			assertCurrent,
		).acknowledgeEvents({ ...v4, grant }, signal);
	}
	function originalStatusBody(prepared: Awaited<ReturnType<typeof prepare>>) {
		return {
			...prepared.base,
			originalOperationDigest: prepared.state.originalOperationDigest,
			...(prepared.state.requiredCheckpointSequence && {
				requiredCheckpointSequence: prepared.state.requiredCheckpointSequence,
			}),
		};
	}
	function nativeCandidateBinding(
		prepared: Awaited<ReturnType<typeof prepare>>,
	) {
		const { state, target, base } = prepared;
		const sandbox = state.sandboxResource;
		const { operation, ...scope } = base;
		return {
			scope,
			operationId: operation.id,
			digest: state.originalOperationDigest,
			originalHostSessionRef: state.originalSubmitHostSessionRef,
			checkpoint: state.requiredCheckpointSequence,
			candidate: sandbox?.paseoStdioCandidate,
			sandbox: sandbox?.sandbox,
			resourceFence: sandbox?.resourceFence,
			podUid: sandbox?.observation?.resources.find(
				(resource) => resource.kind === "Pod",
			)?.uid,
			registeredRuntime: state.registeredRuntime,
			host: {
				baseUrl: target.baseUrl,
				serviceToken: target.serviceToken,
				workerId: target.workerId,
			},
		};
	}

	function trackNativeCandidateDispatch(
		prepared: Awaited<ReturnType<typeof prepare>>,
	) {
		const decision = candidateDecision.getStore();
		if (!decision || !prepared.state.sandboxResource?.paseoStdioCandidate)
			return;
		const { claim } = prepared.context;
		if (nativeCandidateDispatches.has(claim.itemId))
			unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		const binding = nativeCandidateBinding(prepared);
		if (
			!binding.digest ||
			!binding.scope.hostSessionRef ||
			(!binding.podUid && !binding.registeredRuntime) ||
			binding.originalHostSessionRef !== binding.scope.hostSessionRef
		)
			return;
		decision.nativeItemId = claim.itemId;
		nativeCandidateDispatches.set(claim.itemId, {
			decision,
			binding,
			deliveryFence: claim.deliveryFence,
			executionDeliveryFence: claim.executionDeliveryFence,
		});
	}

	function forgetNativeCandidateDispatch(decision: CandidateTransport) {
		const itemId = decision.nativeItemId;
		if (
			itemId !== undefined &&
			nativeCandidateDispatches.get(itemId)?.decision === decision
		)
			nativeCandidateDispatches.delete(itemId);
	}

	function pendingNativeCandidateDispatch(
		prepared: Awaited<ReturnType<typeof prepare>>,
	) {
		const { claim } = prepared.context;
		const original = nativeCandidateDispatches.get(claim.itemId);
		if (
			!original ||
			original.settling ||
			!original.decision.closed ||
			!original.decision.nativeSent ||
			original.decision.pendingReadiness !== 0 ||
			claim.metadataRecovery ||
			claim.archiveRecovery ||
			(claim.operation !== "conversation.native-capability.invoke.v1" &&
				claim.operation !== "conversation.native-capability.invoke.v2") ||
			claim.deliveryFence < original.deliveryFence ||
			claim.executionDeliveryFence < original.executionDeliveryFence ||
			claim.deliveryFence < claim.executionDeliveryFence ||
			!isDeepStrictEqual(nativeCandidateBinding(prepared), original.binding)
		)
			return;
		return original;
	}

	function queryOriginalStatus(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
	) {
		const body = originalStatusBody(prepared);
		return prepared.client.recoverStatus(
			{
				...body,
				grant: signRequest(body, prepared.authority, "session.status"),
			},
			signal,
		);
	}

	async function settleNativeCandidateDispatch(
		prepared: Awaited<ReturnType<typeof prepare>>,
		response: RuntimeStatusResponseV3,
		statusStartedAt: number,
		signal: AbortSignal,
	) {
		const original = pendingNativeCandidateDispatch(prepared);
		if (
			!original ||
			response.outcome !== "found" ||
			response.operationOutcome === "busy" ||
			!executionStatusTerminal(response.status) ||
			(executionStatusTerminal(prepared.state.executionStatus) &&
				response.status !== prepared.state.executionStatus) ||
			response.executionId !== prepared.context.claim.executionId ||
			response.hostSessionRef !== original.binding.scope.hostSessionRef
		)
			return;

		original.settling = true;
		try {
			// Recheck the current recovery lease and live Host route after the read.
			// A new outbox claim can advance the fence but must prove the same operation.
			await original.decision.hold(async () => {
				await assertCurrentPrepared(prepared, "session.status", signal, true, {
					skipControlReadiness: true,
				});
				signal.throwIfAborted();
				const age = now() - statusStartedAt;
				if (age < 0 || age >= runtimeGrantLifetimeMs)
					unavailable("RUNTIME_FENCE_STALE");
				original.decision.hold.assertCurrent();
			});
			forgetNativeCandidateDispatch(original.decision);
		} catch {
			// Keep the original capability for a later, independently verified read.
			// Recovery of the execution and its events does not depend on this CAS.
		} finally {
			original.settling = false;
		}
	}

	async function recheckNativeCandidateAfterAcknowledgement(
		acknowledgement: Awaited<ReturnType<typeof prepare>>,
		request: ConversationRuntimeEventRequestV1,
		signal: AbortSignal,
	) {
		if (
			!executionStatusTerminal(acknowledgement.state.executionStatus) ||
			!nativeCandidateDispatches.has(acknowledgement.context.claim.itemId)
		)
			return;
		// The committed cursor only prompts an independent Host read. The ACK is
		// already complete and must remain so if the original proof is unavailable.
		const active = AbortSignal.any([
			signal,
			AbortSignal.timeout(runtimeGrantLifetimeMs),
		]);
		try {
			const prepared = await prepare(request, "session.status", active);
			if (
				prepared.state.executionStatus !==
					acknowledgement.state.executionStatus ||
				prepared.state.runtimeCursor !== acknowledgement.state.runtimeCursor ||
				!pendingNativeCandidateDispatch(prepared)
			)
				return;
			const startedAt = now();
			const status = await bounded(
				queryOriginalStatus(prepared, active),
				active,
			);
			await bounded(
				settleNativeCandidateDispatch(prepared, status, startedAt, active),
				active,
			);
		} catch {
			// Keep the registration for a later verified read by its original owner.
		}
	}

	async function latch(
		prepared: Awaited<ReturnType<typeof prepare>>,
		signal: AbortSignal,
	) {
		await queryOriginalStatus(prepared, signal);
	}
	async function recover(
		request: OriginalStatusRequest | ConversationRuntimeStatusRequestV2,
		signal?: AbortSignal,
		archiveTarget?: (proof: ConversationArchiveTargetProofV1) => void,
	) {
		const active = combined(signal);
		const prepared = await prepare(request, "session.status", active);
		const { context, state, authority, client, route } = prepared;
		const canRestoreOriginalKey =
			!nativeCandidateDispatches.has(context.claim.itemId) &&
			state.runtimeSubmitProtocol === "v4" &&
			state.executionStatus === "processing" &&
			authority.purpose === "business" &&
			!context.claim.metadataRecovery &&
			context.claim.executionSource &&
			context.claim.relayKeyBinding &&
			state.hostSessionRef !== null &&
			state.originalSubmitHostSessionRef !== undefined &&
			Boolean(state.originalOperationDigest);
		async function restoreOriginalKey(
			target: Awaited<ReturnType<typeof prepare>>,
		) {
			const { context, state, authority, base } = target;
			if (
				target.target.originalStatusOnly ||
				(target.target.businessRenewalValidUntil !== undefined &&
					target.target.businessRenewalValidUntil <= now()) ||
				authority.purpose !== "business" ||
				state.hostSessionRef === null ||
				state.originalSubmitHostSessionRef === undefined ||
				!state.originalOperationDigest
			)
				return false;
			const claim = context.claim;
			const originalHostSessionRef = state.originalSubmitHostSessionRef;
			const common = () => ({
				...base,
				schemaVersion: 4 as const,
				...keyedIdentity(target),
				hostSessionRef: originalHostSessionRef,
				grant: {
					schemaVersion: 4 as const,
					format: "runtime-execution-jws" as const,
					token: "unsigned.unsigned.unsigned",
				},
			});
			if (
				claim.operation === "conversation.native-capability.invoke.v1" &&
				claim.nativeCapability?.attachments !== undefined &&
				claim.nativeCapability.capabilityKind === "skill" &&
				state.originalSubmitHostSessionRef !== null
			) {
				const originalV5: RuntimeNativeCapabilityRequestV5 = {
					...common(),
					schemaVersion: 5,
					hostSessionRef: state.originalSubmitHostSessionRef,
					capabilityId: claim.nativeCapability.capabilityId,
					capabilityKind: "skill",
					directoryRevision: claim.nativeCapability.directoryRevision,
					parameters: claim.nativeCapability.parameters,
					parametersDigest: claim.nativeCapability.parametersDigest,
					capabilitySourceVersion:
						claim.nativeCapability.capabilitySourceVersion,
					attachments: claim.nativeCapability.attachments.map((attachment) => ({
						attachmentId: attachment.fileId,
						sha256: attachment.sha256,
						byteLength: attachment.byteLength,
						mediaType: attachment.mediaType,
					})),
				};
				try {
					await v4Client(target, "native-capability.invoke", active, () =>
						assertCurrentPrepared(target, "session.status", active),
					).restoreExecutionKeyV5(
						originalV5,
						state.hostSessionRef,
						state.originalOperationDigest,
						active,
					);
				} catch (error) {
					if (error instanceof RuntimeExecutionKeyRestoreRefused)
						return "refused";
					if (!(error instanceof ConversationRuntimeHostError)) throw error;
					return false;
				}
			}
			let originalRequest:
				| RuntimeRestoreExecutionKeyRequestV4["originalRequest"]
				| undefined;
			if (claim.nativeCapability?.attachments === undefined) {
				if (
					claim.operation === "conversation.native-capability.invoke.v1" &&
					claim.nativeCapability?.capabilityKind === "skill" &&
					state.originalSubmitHostSessionRef !== null
				) {
					originalRequest = {
						...common(),
						hostSessionRef: state.originalSubmitHostSessionRef,
						capabilityId: claim.nativeCapability.capabilityId,
						capabilityKind: "skill",
						directoryRevision: claim.nativeCapability.directoryRevision,
						parameters: claim.nativeCapability.parameters,
						parametersDigest: claim.nativeCapability.parametersDigest,
						capabilitySourceVersion:
							claim.nativeCapability.capabilitySourceVersion,
					};
				} else if (
					(claim.operation === "conversation.turn.submit.v1" ||
						claim.operation === "conversation.turn.regenerate.v1") &&
					claim.input &&
					claim.modelOptionId &&
					claim.reasoningLevel
				) {
					originalRequest = {
						...common(),
						input: runtimeInputV1(claim.input),
						selection: {
							schemaVersion: 1,
							modelOptionId: claim.modelOptionId,
							reasoningLevel: claim.reasoningLevel,
						},
					};
				}
				if (originalRequest) {
					try {
						await v4Client(
							target,
							"capabilityId" in originalRequest
								? "native-capability.invoke"
								: "turn.submit",
							active,
							() => assertCurrentPrepared(target, "session.status", active),
						).restoreExecutionKey(
							originalRequest,
							state.hostSessionRef,
							state.originalOperationDigest,
							active,
						);
					} catch (error) {
						// A terminal transition can race this read-only Key restore. The
						// following status query is authoritative and must still reconcile it.
						if (error instanceof RuntimeExecutionKeyRestoreRefused)
							return "refused";
						if (!(error instanceof ConversationRuntimeHostError)) throw error;
						return false;
					}
				}
			}
			return true;
		}
		const body = originalStatusBody(prepared);
		let confirmedStatus:
			| Awaited<ReturnType<typeof client.recoverStatus>>
			| undefined;
		if (canRestoreOriginalKey) {
			if (prepared.target.originalStatusOnly && options.holdCandidateDecision) {
				const claim = context.claim;
				const hold = await options
					.holdCandidateDecision({
						agentId: claim.agentId,
						actorId: claim.actorId,
						principalKind: claim.principal?.kind ?? "user",
						operation: "execution.restore-key",
						session: state.sandboxResource ?? undefined,
					})
					.catch(() => undefined);
				if (hold) {
					await withCandidateTransport(
						hold,
						async () => {
							const current = await prepare(request, "session.status", active);
							if (
								current.state.hostSessionRef !== state.hostSessionRef ||
								current.state.originalOperationDigest !==
									state.originalOperationDigest ||
								current.state.originalSubmitHostSessionRef !==
									state.originalSubmitHostSessionRef ||
								current.state.executionStatus !== "processing" ||
								!isDeepStrictEqual(current.route, route) ||
								!isDeepStrictEqual(originalStatusBody(current), body)
							)
								return false;
							const restored = await restoreOriginalKey(current);
							if (restored !== "refused") return restored;
							const status = await candidateDecision.exit(() =>
								client.recoverStatus(
									{
										...body,
										grant: signRequest(body, authority, "session.status"),
									},
									active,
								),
							);
							// A verified refusal leaves no installed Key. Settle it only
							// after the same fenced operation reports a terminal outcome.
							if (
								status.outcome !== "found" ||
								!executionStatusTerminal(status.status) ||
								status.executionId !== context.claim.executionId ||
								status.hostSessionRef !== state.hostSessionRef
							)
								return false;
							confirmedStatus = status;
							return true;
						},
						(result) => result,
					).catch((error: unknown) => {
						if (!(error instanceof ConversationRuntimeHostError)) throw error;
					});
				}
			} else await restoreOriginalKey(prepared);
		}
		if (
			state.hostSessionRef === null &&
			authority.purpose === "control" &&
			!state.requiredCheckpointSequence
		) {
			// Only the Host's durable V4 facts can establish the missing ref.
			const binding = await client.readOriginalBinding(
				{ ...body, grant: signRequest(body, authority, "session.status") },
				active,
			);
			if (binding.executionId !== context.claim.executionId)
				unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
			const latestState = await stateFor(context, active);
			const latest = await current(
				context,
				latestState,
				"session.status",
				active,
			);
			if (
				!isDeepStrictEqual(latest.authority, authority) ||
				latestState.originalOperationDigest !== state.originalOperationDigest ||
				(latestState.hostSessionRef !== null &&
					latestState.hostSessionRef !== binding.hostSessionRef)
			)
				unavailable("RUNTIME_FENCE_STALE");
			if (
				latest.record.configurationRevision !== route.configurationRevision ||
				!isDeepStrictEqual(latest.record.agent, route.agent) ||
				!isDeepStrictEqual(latest.record.workload, route.workload)
			)
				unavailable("RUNTIME_ROUTE_STALE");
			return { ...binding, schemaVersion: 2 as const };
		}
		const statusStartedAt = now();
		const response =
			confirmedStatus ?? (await queryOriginalStatus(prepared, active));
		if (context.claim.archiveRecovery?.preflightFence !== undefined) {
			// Match the original signed route and durable operation again after the remote wait.
			const afterProof = await prepare(request, "session.status", active);
			if (
				!isDeepStrictEqual(afterProof.target, prepared.target) ||
				!isDeepStrictEqual(afterProof.authority, prepared.authority) ||
				!isDeepStrictEqual(originalStatusBody(afterProof), body) ||
				!isDeepStrictEqual(
					afterProof.state.sandboxResource,
					state.sandboxResource,
				)
			)
				unavailable("RUNTIME_ROUTE_STALE");
		}

		if (!confirmedStatus)
			await settleNativeCandidateDispatch(
				prepared,
				response,
				statusStartedAt,
				active,
			);

		if (
			archiveTarget &&
			response.outcome === "found" &&
			prepared.target.archiveTarget
		)
			archiveTarget(prepared.target.archiveTarget);
		if (response.outcome === "found" && !state.hostSessionRef)
			return {
				schemaVersion: 2 as const,
				outcome: "binding_found" as const,
				executionId: response.executionId,
				hostSessionRef: response.hostSessionRef,
			};
		return {
			...response,
			schemaVersion: 2 as const,
		};
	}

	const authorization: ConversationDispatchAuthorizationPortV1 = {
		async authorize(input) {
			try {
				const claim = input.claim;
				const decision = await taskAuthorization.authorizeClaim(
					claim,
					lifetime,
				);
				if (decision.outcome !== "allowed") return decision;
				const { context } = decision;
				// A business stop claimed while the Turn is still submitted/waiting
				// can only precede Runtime acceptance: dispatch commits an `unknown`
				// write-ahead before it may send anything, and a pending stop blocks
				// later sends. Classify it control-only so Platform Core settles it
				// locally instead of retrying against a Runtime that never accepted it.
				const controlOnlyStop =
					context.kind === "business" &&
					claim.operation === "conversation.turn.stop.v1" &&
					claim.stopPending &&
					(claim.executionStatus === "submitted" ||
						claim.executionStatus === "waiting");
				const reference = Object.freeze({
					...(context.kind === "business"
						? { authorizationRecordId: context.authorizationRecordId }
						: { migrationRecordId: context.migrationRecordId }),
					principal: context.principal,
				});
				contexts.set(reference, context);
				return {
					outcome: "allowed",
					authority: {
						schemaVersion: 1,
						agentId: claim.agentId,
						actorId: context.principal.id,
						channelId: claim.channelId,
						conversationId: claim.conversationId,
						executionId: claim.executionId,
						turnId: claim.turnId,
						sessionGeneration: claim.sessionGeneration,
						authorizationRevision: claim.authorizationRevision,
						runtimeGrant: reference,
						...(context.kind === "legacy-control" ||
						claim.metadataRecovery ||
						claim.archiveRecovery ||
						controlOnlyStop
							? { controlOnly: true as const }
							: {}),
					},
				};
			} catch (error) {
				return {
					outcome:
						error instanceof ConversationRuntimeHostError &&
						error.code.startsWith("TASK_AUTHORIZATION_")
							? "denied"
							: "unavailable",
				};
			}
		},
	};
	async function withCandidateTransport<T>(
		hold: CandidateDecisionHoldV1,
		action: () => Promise<T>,
		completed: (result: T) => boolean,
	): Promise<T> {
		const decision: CandidateTransport = {
			hold,
			sent: false,
			pendingReadiness: 0,
			closed: false,
			nativeSent: false,
		};
		async function release() {
			try {
				await hold();
				forgetNativeCandidateDispatch(decision);
			} catch {
				// An exact original-operation read can settle a native registration.
			}
		}
		let result: T;
		try {
			result = await candidateDecision.run(decision, action);
		} catch (error) {
			if (!decision.sent && decision.pendingReadiness === 0) {
				decision.closed = true;
				await release();
				throw unsentFailure(error);
			}
			// Seal the original transport before any later status read can settle it.
			if (decision.nativeItemId !== undefined) decision.closed = true;
			if (error instanceof ConversationRuntimeHostError && error.notSent)
				throw new ConversationRuntimeHostError(error.code, error.retryable);
			throw error;
		}
		if (decision.nativeItemId !== undefined) decision.closed = true;
		if (
			decision.pendingReadiness === 0 &&
			(!decision.sent || completed(result))
		) {
			decision.closed = true;
			await release();
		}
		return result;
	}

	async function confirmCandidateDispatch<T>(
		input: Parameters<
			NonNullable<ConversationRuntimeOptionsV2["holdCandidateDecision"]>
		>[0],
		action: () => Promise<T>,
	): Promise<T> {
		const release = await options.holdCandidateDecision?.(input).catch(() => {
			throw new ConversationRuntimeHostError(
				"RUNTIME_WORKLOAD_UNAVAILABLE",
				true,
				{ notSent: true },
			);
		});
		return release
			? withCandidateTransport(release, action, () => true)
			: action();
	}

	const runtimeHost: ConversationRuntimeHostPortV1 = {
		async dispatch(request, signal) {
			const active = combined(signal);
			const context = contextFor(request);
			const expectedOperation: ConversationRuntimeDispatchRequestV1["operation"] =
				context.claim.operation ===
					"conversation.native-capability.invoke.v1" ||
				context.claim.operation === "conversation.native-capability.invoke.v2"
					? "native-capability.invoke"
					: context.claim.operation === "conversation.turn.stop.v1"
						? "turn.stop"
						: context.claim.operation === "conversation.turn.supplement.v1"
							? "turn.supplement"
							: "turn.submit";
			if (
				request.operation !== expectedOperation ||
				request.deliveryFence !== context.claim.deliveryFence ||
				(request.executionDeliveryFence ??
					context.claim.executionDeliveryFence) !==
					context.claim.executionDeliveryFence
			)
				denied("RUNTIME_FENCE_STALE");
			const send = async (): Promise<
				Awaited<ReturnType<ConversationRuntimeHostPortV1["dispatch"]>>
			> => {
				// prepare() only reads authority, routes and Kubernetes state; nothing
				// reaches the Runtime Host until the request below is sent.
				const prepared = await prepare(
					request,
					expectedOperation,
					active,
				).catch((error: unknown) => {
					throw candidateDecision.getStore() ? error : unsentFailure(error);
				});
				const { state, authority, client, base } = prepared;
				assertCandidateCurrent();
				if (
					authority.purpose === "control" &&
					request.operation !== "turn.stop"
				) {
					try {
						await latch(prepared, active);
					} catch (error) {
						// 会话从未原生绑定、原执行也没有提交引用：latch 因未绑定被拒，但这次业务请求
						// 确定没有发出。按未发送交还 Core，由已受理的 stop 收敛为取消，不判为失败（#3199）。
						if (
							error instanceof ConversationRuntimeHostError &&
							error.code === "RUNTIME_SESSION_UNAVAILABLE" &&
							state.hostSessionRef === null &&
							state.originalSubmitHostSessionRef == null
						)
							throw new ConversationRuntimeHostError(
								"AUTHORIZATION_REVOKED",
								true,
								{ notSent: true },
							);
						throw error;
					}
					denied();
				}
				if (request.operation === "native-capability.invoke") {
					trackNativeCandidateDispatch(prepared);
					if (context.claim.nativeCapabilityV6) {
						const binding = context.claim.nativeCapabilityV6;
						if (!state.hostSessionRef || authority.purpose !== "business")
							unavailable("RUNTIME_REQUEST_INVALID");
						const unsigned: RuntimeNativeCapabilityRequestV6 = {
							...(state.workspaceCheckpoint && {
								workspaceCheckpoint: state.workspaceCheckpoint,
							}),
							...base,
							schemaVersion: 6,
							principal: context.claim
								.principal as RuntimeNativeCapabilityRequestV6["principal"],
							executionSource: binding.executionSource,
							channelId: context.claim.channelId,
							agentId: context.claim.agentId,
							conversationId: context.claim.conversationId,
							executionId: context.claim.executionId,
							turnId: context.claim.turnId,
							sessionGeneration: context.claim.sessionGeneration,
							hostSessionRef: state.hostSessionRef,
							operation: {
								...binding.operation,
								deliveryFence: context.claim.deliveryFence,
								executionDeliveryFence: context.claim.executionDeliveryFence,
							},
							grant: {
								schemaVersion: 6,
								format: "runtime-execution-jws",
								token: "unsigned.unsigned.unsigned",
							},
							keyBinding: binding.keyBinding,
							capabilityId: binding.capabilityId,
							capabilityKind: "command",
							directoryRevision: binding.directoryRevision,
							parameters: binding.parameters,
							parametersDigest: binding.parametersDigest,
							capabilitySourceVersion: binding.capabilitySourceVersion,
							selection: {
								schemaVersion: 1,
								modelOptionId: binding.modelOptionId,
								reasoningLevel: binding.reasoningLevel,
							},
							configVersion: binding.configVersion,
						};
						const response = await v6Client(prepared, active).nativeCapability(
							unsigned,
							active,
						);
						return { ...response, schemaVersion: 1 };
					}
					if (state.runtimeSubmitProtocol === "v4")
						return dispatchBusinessV4(prepared, active);
					if (
						!state.hostSessionRef ||
						!context.claim.nativeCapability ||
						!request.nativeCapability ||
						JSON.stringify(request.nativeCapability) !==
							JSON.stringify(context.claim.nativeCapability)
					)
						unavailable("RUNTIME_REQUEST_INVALID");
					if (
						context.claim.nativeCapability.capabilityKind !== "skill" &&
						context.claim.nativeCapability.capabilityKind !== "command"
					)
						unavailable("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
					const body = {
						...base,
						hostSessionRef: state.hostSessionRef,
						capabilityId: context.claim.nativeCapability.capabilityId,
						capabilityKind: context.claim.nativeCapability.capabilityKind,
						directoryRevision: context.claim.nativeCapability.directoryRevision,
						capabilitySourceVersion:
							context.claim.nativeCapability.capabilitySourceVersion,
						parameters: context.claim.nativeCapability.parameters,
						parametersDigest: context.claim.nativeCapability.parametersDigest,
					};
					return {
						...(await client.nativeCapability(
							{
								...body,
								grant: signRequest(body, authority, "native-capability.invoke"),
							},
							active,
						)),
						schemaVersion: 1,
					};
				}
				if (request.operation === "turn.submit") {
					if (!customBusiness(prepared))
						return dispatchBusinessV4(prepared, active);
					if (!context.claim.input) unavailable("RUNTIME_REQUEST_INVALID");
					const body = {
						...base,
						input: runtimeInputV1(context.claim.input),
						...(context.claim.modelOptionId && context.claim.reasoningLevel
							? {
									selection: {
										schemaVersion: 1 as const,
										modelOptionId: context.claim.modelOptionId,
										reasoningLevel: context.claim.reasoningLevel,
									},
								}
							: {}),
					};
					const response = await client.submitTurn(
						{ ...body, grant: signRequest(body, authority, "turn.submit") },
						active,
					);
					return { ...response, schemaVersion: body.selection ? 2 : 1 };
				}
				if (!state.hostSessionRef) unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
				if (request.operation === "turn.stop")
					await assertStopPrepared(prepared, active).catch((error: unknown) => {
						throw unsentFailure(error);
					});
				if (request.operation === "turn.supplement") {
					if (
						!context.claim.input ||
						!context.claim.messageId ||
						request.messageId !== context.claim.messageId
					)
						unavailable("RUNTIME_REQUEST_INVALID");
					if (!customBusiness(prepared))
						return dispatchBusinessV4(prepared, active);
					const body = {
						...base,
						hostSessionRef: state.hostSessionRef,
						operation: {
							kind: "message" as const,
							id: context.claim.messageId,
							deliveryFence: context.claim.deliveryFence,
							executionDeliveryFence: context.claim.executionDeliveryFence,
						},
						input: runtimeInputV1(context.claim.input),
					};
					return {
						...(await client.supplement(
							{
								...body,
								grant: signRequest(body, authority, "turn.supplement"),
							},
							active,
						)),
						schemaVersion: 1,
					};
				}
				if (
					!context.claim.stopRequestId ||
					request.stopRequestId !== context.claim.stopRequestId
				)
					unavailable("RUNTIME_REQUEST_INVALID");
				const body = {
					...base,
					hostSessionRef: state.hostSessionRef,
					operation: {
						kind: "stop" as const,
						id: context.claim.stopRequestId,
						deliveryFence: context.claim.deliveryFence,
						executionDeliveryFence: context.claim.executionDeliveryFence,
					},
				};
				return {
					...(await client.stop(
						{ ...body, grant: signRequest(body, authority, "turn.stop") },
						active,
					)),
					schemaVersion: 1,
				};
			};
			if (expectedOperation === "turn.stop" || !options.holdCandidateDecision)
				return send();
			return confirmCandidateDispatch(
				{
					agentId: context.claim.agentId,
					actorId: context.claim.actorId,
					principalKind: context.claim.principal?.kind ?? "user",
					operation: expectedOperation,
					session:
						(await stateFor(context, active)).sandboxResource ?? undefined,
				},
				send,
			);
		},
		async cancelGeneration(request, signal) {
			const active = combined(signal);
			const { context, state, authority, client, base } = await prepare(
				request,
				"generation.cancel",
				active,
			);
			const isolation = state.generationIsolation;
			if (
				!isolation ||
				!state.hostSessionRef ||
				authority.purpose !== "control" ||
				authority.reason !== "generation_isolation"
			)
				denied("TASK_AUTHORIZATION_CONTROL_ONLY");
			const body = {
				...base,
				hostSessionRef: state.hostSessionRef,
				operation: {
					kind: "generation" as const,
					id: isolation.operationId,
					deliveryFence: context.claim.deliveryFence,
					executionDeliveryFence: context.claim.executionDeliveryFence,
				},
			};
			return {
				...(await client.cancelGeneration(
					{ ...body, grant: signRequest(body, authority, "generation.cancel") },
					active,
				)),
				schemaVersion: 2,
			};
		},
		async *drainGenerationEvents(request, signal) {
			const active = combined(signal);
			const prepared = await prepare(request, "events.persist", active);
			if (
				!prepared.state.generationIsolation ||
				!prepared.state.hostSessionRef ||
				prepared.authority.purpose !== "control"
			)
				denied("TASK_AUTHORIZATION_CONTROL_ONLY");
			for await (const event of readPreparedEvents(prepared, active)) {
				if (event.type === "skill.evidence")
					unavailable("RUNTIME_EVENT_INVALID");
				yield event;
			}
		},
		recoverOriginalStatus: recover,
		recoverStatus: recover,
		async renewAuthorization(request, signal) {
			const active = combined(signal);
			// A stopped or revoked Turn has no business authority left to renew.
			// Latch the Host through a control status read, without asking for a
			// renewal route, and refuse (#1888).
			const context = contextFor(request);
			const state = await stateFor(context, active);
			const decision = await current(context, state, "execution.renew", active);
			if (decision.authority.purpose === "control") {
				await latch(await prepare(request, "session.status", active), active);
				denied();
			}
			return confirmCandidateDispatch(
				{
					agentId: context.claim.agentId,
					actorId: context.claim.actorId,
					principalKind: context.claim.principal?.kind ?? "user",
					operation: "execution.renew",
					session: state.sandboxResource ?? undefined,
				},
				async () => {
					const prepared = await prepare(
						request,
						"execution.renew",
						active,
					).catch((error: unknown) => {
						throw candidateDecision.getStore() ? error : unsentFailure(error);
					});
					if (prepared.authority.purpose === "control") {
						await latch(prepared, active);
						denied();
					}
					const renewalDeadline = prepared.target.businessRenewalValidUntil;
					if (renewalDeadline !== undefined && renewalDeadline <= Date.now())
						throw new ConversationRuntimeHostError(
							"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
							true,
							{ notSent: true },
						);
					assertCandidateCurrent();
					if (!prepared.state.hostSessionRef)
						unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
					const body = {
						...prepared.base,
						hostSessionRef: prepared.state.hostSessionRef,
					};
					await prepared.client.renewAuthorization(
						{
							...body,
							grant: signRequest(body, prepared.authority, "execution.renew"),
						},
						active,
					);
				},
			);
		},
		async acknowledge(request, signal, archiveTarget) {
			const active = combined(signal);
			const proven = drains.get(contextFor(request));
			if (proven) {
				// An ACK inside a drain continues the preparation its reads proved;
				// the V4 client still re-checks it before sending (#1611).
				const prepared = await prepareEventStep(
					request,
					"events.ack",
					active,
					proven,
				);
				const reusing = prepared.routeProof === proven.routeProof;
				let reuseRejected = false;
				try {
					await acknowledgePrepared(prepared, request, active, () =>
						assertCurrentPrepared(prepared, "events.ack", active).catch(
							(error: unknown) => {
								reuseRejected = reusing;
								throw error;
							},
						),
					);
					drains.set(prepared.context, prepared);
					if (prepared.context.claim.archiveRecovery)
						await assertCurrentPrepared(prepared, "events.ack", active);
					if (prepared.target.archiveTarget)
						archiveTarget?.(prepared.target.archiveTarget);
					continueSafetyEvidence(prepared);
					return;
				} catch (error) {
					// Nothing was sent. A changed authority, such as a revocation or a
					// stop since the last read, is signed by a full preparation below.
					if (
						prepared.context.claim.archiveRecovery ||
						active.aborted ||
						(!reuseRejected && !(await stopInvalidated(error, request, active)))
					)
						throw error;
				}
			}
			for (let attempt = 1; ; attempt++) {
				const prepared = await prepareEventStep(request, "events.ack", active);
				drains.set(prepared.context, prepared);
				try {
					await acknowledgePrepared(prepared, request, active);
					if (prepared.context.claim.archiveRecovery)
						await assertCurrentPrepared(prepared, "events.ack", active);
					if (prepared.target.archiveTarget)
						archiveTarget?.(prepared.target.archiveTarget);
					continueSafetyEvidence(prepared);
					return;
				} catch (error) {
					// The pre-send check failed, so nothing was sent; a stop that landed
					// after this preparation is signed by the next one (#2712).
					if (
						prepared.context.claim.archiveRecovery ||
						attempt >= eventPreparationAttempts ||
						!(await stopInvalidated(error, request, active))
					)
						throw error;
				}
			}
		},
		async *events(request, signal, hooks) {
			const active = combined(signal);
			const pause = async () => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await bounded(
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, reconnectDelayMs);
						}),
						active,
					);
				} finally {
					clearTimeout(timer);
				}
			};
			activeInstallations.set(request.executionId, {
				execution: structuredClone(request),
			});
			try {
				let previous: Awaited<ReturnType<typeof prepare>> | undefined;
				let controlReprepareAttempts = 0;
				let emptyTerminalPages = 0;
				for (;;) {
					active.throwIfAborted();
					// #3443：先让消费方提交已缓冲的事件，读取起点与发送前复核的 fenced state 都是已提交游标。
					await hooks?.beforeRead?.();
					active.throwIfAborted();
					const prepared = await prepareEventStep(
						request,
						"events.persist",
						active,
						previous,
					);
					previous = undefined;
					drains.set(prepared.context, prepared);
					const { state, authority } = prepared;
					if (!state.hostSessionRef) unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
					let terminal = false;
					let delivered = 0;
					let streamFailure: ConversationRuntimeHostError | undefined;
					try {
						for await (const event of readPreparedEvents(prepared, active)) {
							if (prepared.context.claim.archiveRecovery)
								await assertCurrentPrepared(
									prepared,
									"events.persist",
									active,
									true,
								);
							if (prepared.target.archiveTarget)
								hooks?.archiveTarget?.(prepared.target.archiveTarget);
							delivered++;
							yield event;
							if (event.type === "completed") terminal = true;
						}
					} catch (error) {
						if (
							!(error instanceof ConversationRuntimeHostError) ||
							!error.retryable
						)
							throw error;
						streamFailure = error;
					}
					if (!streamFailure) controlReprepareAttempts = 0;
					if (authority.purpose === "control" && streamFailure) {
						if (await stopInvalidated(streamFailure, request, active)) {
							controlReprepareAttempts++;
							if (controlReprepareAttempts > eventPreparationAttempts)
								throw streamFailure;
							continue;
						}
					}
					if (authority.purpose === "business" && !terminal) {
						// Stop invalidates the old business stream. Re-enter the existing
						// preparation boundary using the live lease and committed cursor;
						// only that boundary may mint the new control grant.
						const currentState = await stateFor(contextFor(request), active);
						if (
							currentState.stopPending ||
							["completed", "failed", "cancelled"].includes(
								currentState.executionStatus,
							)
						) {
							if (delivered === 0 && !streamFailure) await pause();
							continue;
						}
					}
					if (streamFailure) throw streamFailure;
					if (terminal) return;
					previous = prepared;
					// The Host replays a bounded page per read. A non-empty page without
					// the terminal event may hide later events even when the Platform
					// already recorded a terminal status from a status response (#1524).
					if (delivered > 0) {
						emptyTerminalPages = 0;
						continue;
					}
					if (
						["completed", "failed", "cancelled"].includes(state.executionStatus)
					) {
						// Business completion does not prove journal archival. Only a
						// committed terminal cursor permits an empty control read to end.
						if (
							prepared.context.claim.runtimeTerminalEventSeen ||
							prepared.context.claim.metadataRecovery
						)
							return;
						if (++emptyTerminalPages >= eventPreparationAttempts)
							throw new ConversationRuntimeHostError(
								"RUNTIME_STREAM_INCOMPLETE",
								true,
							);
					}
					await pause();
				}
			} finally {
				activeInstallations.delete(request.executionId);
			}
		},
	};
	async function browserHandoff(
		request: ConversationRuntimeBrowserHandoffRequestV1,
		signal?: AbortSignal,
	): Promise<ConversationRuntimeBrowserHandoffDispatchV1> {
		const active = combined(signal);
		const context = contextFor(request);
		if (request.deliveryFence !== context.claim.executionDeliveryFence)
			denied("RUNTIME_FENCE_STALE");
		const prepared = await prepare(request, "browser.handoff", active);
		const { state, authority, client, base } = prepared;
		if (
			state.sandboxResource?.resourceFence !==
			request.handoff.runtime.resourceFence
		)
			denied("RUNTIME_FENCE_STALE");
		if (authority.purpose !== "control") {
			await latch(prepared, active);
			denied("TASK_AUTHORIZATION_CONTROL_ONLY");
		}
		if (
			authority.reason !== "recovery" ||
			request.hostSessionRef !== state.hostSessionRef ||
			state.stopPending
		)
			denied("TASK_AUTHORIZATION_CONTROL_ONLY");
		if (!state.hostSessionRef) unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		// The existing recovery control record remains the persistence authority;
		// only the short-lived Runtime grant names the Host command explicitly.
		const browserAuthority = {
			...authority,
			reason: "browser_handoff" as const,
		};
		const wire = {
			...base,
			hostSessionRef: state.hostSessionRef,
			handoff: request.handoff,
			grant: signRequest(
				{
					...base,
					hostSessionRef: state.hostSessionRef,
					handoff: request.handoff,
				},
				browserAuthority,
				"browser.handoff",
			),
		} as RuntimeBrowserHandoffRequestV3;
		return {
			request: wire,
			response: await client.browserHandoff(wire, active),
		};
	}
	async function browserSideEffect(
		request: ConversationRuntimeBrowserSideEffectRequestV1,
		signal?: AbortSignal,
	): Promise<ConversationRuntimeBrowserSideEffectDispatchV1> {
		const active = combined(signal);
		const context = contextFor(request);
		if (request.deliveryFence !== context.claim.executionDeliveryFence)
			denied("RUNTIME_FENCE_STALE");
		const prepared = await prepare(request, "browser.side_effect", active);
		const { state, authority, client, base } = prepared;
		if (authority.purpose !== "control") {
			await latch(prepared, active);
			denied("TASK_AUTHORIZATION_CONTROL_ONLY");
		}
		if (
			authority.reason !== "recovery" ||
			request.hostSessionRef !== state.hostSessionRef ||
			state.stopPending ||
			(request.verifyOnly !== true &&
				state.executionStatus !== "submitted" &&
				state.executionStatus !== "processing")
		)
			denied("TASK_AUTHORIZATION_CONTROL_ONLY");
		if (request.binding.resourceFence !== state.sandboxResource?.resourceFence)
			denied("RUNTIME_FENCE_STALE");
		if (!state.hostSessionRef) unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		const browserAuthority = {
			...authority,
			reason: "browser_side_effect" as const,
		};
		if (!client.browserSideEffect) unavailable("RUNTIME_ACCEPTANCE_UNKNOWN");
		const wire = {
			...base,
			hostSessionRef: state.hostSessionRef,
			command: request.command,
			...(request.verifyOnly ? { verifyOnly: true as const } : {}),
			binding: request.binding,
			grant: signRequest(
				{
					...base,
					hostSessionRef: state.hostSessionRef,
					command: request.command,
					...(request.verifyOnly ? { verifyOnly: true as const } : {}),
					binding: request.binding,
				},
				browserAuthority,
				"browser.side_effect",
			),
		} as RuntimeBrowserSideEffectConfirmationRequestV3;
		return {
			request: wire,
			response: (await client.browserSideEffect(
				wire,
				active,
			)) as RuntimeBrowserSideEffectConfirmationResponseV3,
		};
	}
	const connectionInstallationTransport = {
		activeExecutionIds() {
			return [...activeInstallations.keys()];
		},
		canDrain(executionId: string) {
			return activeInstallations.has(executionId);
		},
		async drain(
			input: {
				readonly authorization: {
					authorizationId: string;
					reference: { executionId: string };
				};
				readonly command: {
					commandId: string;
					command: "begin" | "confirm" | "status";
				};
				readonly attemptId: string;
				readonly attemptOwner: string;
			},
			signal?: AbortSignal,
		) {
			const active = activeInstallations.get(
				input.authorization.reference.executionId,
			);
			if (!active) return null;
			return connectionInstallation.request(
				{
					execution: active.execution,
					authorizationId: input.authorization.authorizationId,
					command: input.command.command,
					commandId: input.command.commandId,
					attemptId: input.attemptId,
					attemptOwner: input.attemptOwner,
				},
				signal,
			) as Promise<RuntimeOAuthResponseV1>;
		},
		async request(
			input: {
				execution: ConversationRuntimeEventRequestV1;
				authorizationId: string;
				command: "begin" | "confirm" | "status";
				commandId?: string;
				attemptId?: string;
				attemptOwner?: string;
			},
			signal?: AbortSignal,
		) {
			try {
				if (
					!installation ||
					typeof installationAuthorize !== "function" ||
					[
						installation.configuration,
						installation.configurationsByAgent,
						installation.configurationsByAgentAndPrincipal,
					].filter((value) => value !== undefined).length !== 1 ||
					(installation.configurationsByAgentAndPrincipal !== undefined &&
						!installationConfigurationsByAgentAndPrincipal)
				)
					installationUnavailable();
				if (
					Boolean(input.commandId) !== Boolean(input.attemptId) ||
					Boolean(input.attemptId) !== Boolean(input.attemptOwner)
				)
					installationUnavailable();
				if (
					typeof input.authorizationId !== "string" ||
					!input.authorizationId ||
					!(["begin", "confirm", "status"] as const).includes(input.command)
				)
					installationUnavailable();
				const { runtimeGrant, ...execution } = input.execution;
				const snapshot = {
					...structuredClone(input),
					execution: { ...structuredClone(execution), runtimeGrant },
				};
				const active = AbortSignal.any([
					combined(signal),
					AbortSignal.timeout(10_000),
				]);
				const inputKeys = Object.keys(input).sort().join(",");
				const expectedInputKeys = [
					"authorizationId",
					"command",
					"execution",
					...(input.commandId ? ["commandId"] : []),
					...(input.attemptId ? ["attemptId"] : []),
					...(input.attemptOwner ? ["attemptOwner"] : []),
				]
					.sort()
					.join(",");
				if (inputKeys !== expectedInputKeys) installationUnavailable();
				const prepared = await prepare(
					snapshot.execution,
					"session.status",
					active,
				);
				prepared.target = structuredClone(prepared.target);
				const context = prepared.context;
				const sandbox = prepared.state.sandboxResource;
				const pods = sandbox?.observation?.resources.filter(
					(resource) => resource.kind === "Pod",
				);
				const pod = pods?.[0];
				const target = prepared.target.connectionConsumer;
				if (context.kind !== "business" || context.principal.kind !== "user")
					installationUnavailable();
				const principalConfigurations =
					installationConfigurationsByAgentAndPrincipal &&
					Object.hasOwn(
						installationConfigurationsByAgentAndPrincipal,
						context.claim.agentId,
					)
						? installationConfigurationsByAgentAndPrincipal[
								context.claim.agentId
							]
						: undefined;
				const selectedConfiguration =
					installation.configurationsByAgentAndPrincipal !== undefined
						? RuntimeOAuthConfigurationV1Schema.safeParse(
								principalConfigurations &&
									Object.hasOwn(principalConfigurations, context.principal.id)
									? principalConfigurations[context.principal.id]
									: undefined,
							)
						: installationConfigurationsByAgent === undefined
							? installationConfiguration
							: Object.hasOwn(
										installationConfigurationsByAgent,
										context.claim.agentId,
									)
								? installationConfigurationsByAgent[context.claim.agentId]
								: undefined;
				if (!selectedConfiguration?.success) installationUnavailable();
				const configuration = selectedConfiguration.data;
				if (
					context.kind !== "business" ||
					context.principal.kind !== "user" ||
					context.claim.metadataRecovery ||
					prepared.authority.purpose !== "business" ||
					prepared.state.executionStatus !== "processing" ||
					prepared.state.stopPending ||
					prepared.state.generationIsolation ||
					prepared.state.runtimeSubmitProtocol !== "v4" ||
					prepared.target.originalStatusOnly ||
					!prepared.state.hostSessionRef ||
					sandbox?.status !== "ready" ||
					sandbox.desiredState !== "running" ||
					sandbox.observation?.status !== "ready" ||
					pods?.length !== 1 ||
					!pod?.uid ||
					pod.name !== sandbox.sandbox.resourceName ||
					sandbox.sandbox.agentId !== context.claim.agentId ||
					sandbox.sandbox.sessionId !== context.claim.conversationId ||
					sandbox.sandbox.generation !== context.claim.sessionGeneration ||
					sandbox.sandbox.workspaceScope !== sandbox.sandbox.sandboxId ||
					!isDeepStrictEqual(sandbox.sandbox.principal, context.principal) ||
					!target ||
					target.configFingerprint !== configuration.configFingerprint ||
					!isDeepStrictEqual(target.source, configuration.source) ||
					target.url !== configuration.resource ||
					new URL(configuration.issuer).origin !== target.profile.publicOrigin
				)
					installationUnavailable();
				const base = new URL(prepared.target.baseUrl);
				const origin = new URL(configuration.runtimeOrigin);
				if (
					origin.hostname !== base.hostname ||
					!origin.port ||
					Number(origin.port) < 1024 ||
					origin.port ===
						(base.port || (base.protocol === "https:" ? "443" : "80")) ||
					origin.pathname !== "/"
				)
					installationUnavailable();
				const issuer = new URL(configuration.issuer);
				const endpoints = [
					configuration.authorizationEndpoint,
					configuration.tokenEndpoint,
					configuration.revocationEndpoint,
				].map((value) => new URL(value));
				if (
					issuer.pathname !== "/" ||
					issuer.search ||
					issuer.hash ||
					endpoints.some((endpoint) => endpoint.origin !== issuer.origin)
				)
					installationUnavailable();
				const reference = {
					agentId: context.claim.agentId,
					conversationId: context.claim.conversationId,
					executionId: context.claim.executionId,
					sessionGeneration: context.claim.sessionGeneration,
				};
				const scope = {
					agentId: context.claim.agentId,
					sandboxId: sandbox.sandbox.sandboxId,
					podUid: pod.uid,
					sessionGeneration: context.claim.sessionGeneration,
					configFingerprint: target.configFingerprint,
					source: target.source,
					oauthConfiguration: {
						ref: configuration.ref,
						revision: configuration.revision,
					},
				};
				const approvalInput = {
					scope,
					principal: context.principal,
					reference,
					authorizationId: snapshot.authorizationId,
					command: snapshot.command,
					...(snapshot.commandId && snapshot.attemptId && snapshot.attemptOwner
						? {
								commandId: snapshot.commandId,
								attemptId: snapshot.attemptId,
								attemptOwner: snapshot.attemptOwner,
							}
						: {}),
				};
				let initialCheckCalled = false;
				let initialCheckPromise: Promise<void> | undefined;
				const approval = await bounded(
					installationAuthorize(
						structuredClone(approvalInput),
						active,
						async () => {
							initialCheckCalled = true;
							initialCheckPromise = assertCurrentPrepared(
								prepared,
								"session.status",
								active,
							);
							await initialCheckPromise;
						},
					),
					active,
				);
				if (!initialCheckCalled) installationUnavailable();
				if (initialCheckPromise) await bounded(initialCheckPromise, active);
				if (
					!approval ||
					Object.keys(approval).sort().join(",") !==
						[
							"authorizationId",
							"command",
							"principal",
							"reference",
							"revision",
							"scope",
							...(configuration.patBinding ||
							approval.connectionPrincipalId !== undefined
								? ["connectionPrincipalId"]
								: []),
							...(snapshot.commandId ? ["commandId"] : []),
							...(snapshot.attemptId ? ["attemptId"] : []),
							...(snapshot.attemptOwner ? ["attemptOwner"] : []),
						]
							.sort()
							.join(",") ||
					typeof approval.revision !== "string" ||
					!approval.revision ||
					!isDeepStrictEqual(
						{
							scope: approval.scope,
							principal: approval.principal,
							reference: approval.reference,
							authorizationId: approval.authorizationId,
							command: approval.command,
							...(approval.commandId ? { commandId: approval.commandId } : {}),
							...(approval.attemptId ? { attemptId: approval.attemptId } : {}),
							...(approval.attemptOwner
								? { attemptOwner: approval.attemptOwner }
								: {}),
						},
						approvalInput,
					) ||
					(configuration.patBinding &&
						approval.connectionPrincipalId === undefined) ||
					!RuntimeOAuthGrantClaimsV1Schema.shape.connectionPrincipalId.safeParse(
						approval.connectionPrincipalId,
					).success
				)
					installationUnavailable();
				const approved = structuredClone(approval);
				const request: RuntimeOAuthAuthorizedRequestV1 =
					RuntimeOAuthAuthorizedRequestV1Schema.parse({
						schemaVersion: 1,
						agentId: context.claim.agentId,
						sandboxId: sandbox.sandbox.sandboxId,
						podUid: pod.uid,
						sessionGeneration: context.claim.sessionGeneration,
						configFingerprint: target.configFingerprint,
						source: target.source,
						oauthConfiguration: {
							ref: configuration.ref,
							revision: configuration.revision,
						},
						reference,
						authorizationId: snapshot.authorizationId,
						confirmationRevision: approval.revision,
						command: snapshot.command,
						grant: {
							schemaVersion: 1,
							format: "runtime-connection-installation-jws",
							token: "unsigned.unsigned.unsigned",
						},
					});
				return await sendRuntimeOAuthRequest({
					request,
					principal: context.principal,
					configuration,
					serviceToken:
						prepared.target.oauthServiceToken ?? prepared.target.serviceToken,
					signing: installationSigning,
					signal: active,
					fetch: candidateDecision.getStore()
						? fetchWithCandidateDeadline
						: options.fetch,
					...(approved.connectionPrincipalId
						? { connectionPrincipalId: approved.connectionPrincipalId }
						: {}),
					assertCurrent: async () => {
						let finalCheckCalled = false;
						let finalCheckPromise: Promise<void> | undefined;
						const currentApproval = await bounded(
							installationAuthorize(
								structuredClone(approvalInput),
								active,
								async () => {
									finalCheckCalled = true;
									finalCheckPromise = assertCurrentPrepared(
										prepared,
										"session.status",
										active,
									);
									await finalCheckPromise;
								},
							),
							active,
						);
						if (!isDeepStrictEqual(currentApproval, approved))
							installationUnavailable();
						if (!finalCheckCalled) installationUnavailable();
						if (finalCheckPromise) await bounded(finalCheckPromise, active);
					},
				});
			} catch (error) {
				if (
					error instanceof ConversationRuntimeHostError &&
					error.code !== "CONNECTION_INSTALLATION_UNAVAILABLE"
				)
					throw error;
				installationUnavailable();
			}
		},
	};
	const connectionInstallation = {
		...connectionInstallationTransport,
		async request(
			input: Parameters<typeof connectionInstallationTransport.request>[0],
			signal?: AbortSignal,
		) {
			const context = contextFor(input.execution);
			const { claim, principal } = context;
			const state =
				options.holdCandidateDecision &&
				(await stateFor(context, combined(signal)));
			return confirmCandidateDispatch(
				{
					agentId: claim.agentId,
					actorId: principal.id,
					principalKind: principal.kind,
					operation: "connection.installation",
					session: state ? (state.sandboxResource ?? undefined) : undefined,
				},
				() => connectionInstallationTransport.request(input, signal),
			);
		},
	};
	return {
		connectionInstallation,
		authorization,
		authorizePersonalRuntime: taskAuthorization.authorizePersonalRuntime,
		runtimeHost,
		browserHandoff,
		browserSideEffect,
		withCandidateTransport,
		async close() {
			controller.abort();
			await Promise.allSettled([...keyDependencies]);
		},
	};
}
