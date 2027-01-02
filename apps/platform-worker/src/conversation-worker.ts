import { randomUUID } from "node:crypto";
import type {
	ExecutorInstanceMutationV2,
	ExecutorInstanceStateV2,
} from "@agent-infra/contracts/runtime";
import type { RuntimeModelProjectionV4 } from "@agent-infra/model-catalog";
import type {
	ObservabilitySpan,
	OperationalEvent,
	startObservability,
} from "@agent-infra/observability";
import { createObservedConversationEvents } from "@agent-infra/observability/worker";
import {
	type ConversationBrowserHandoffExecutorV1,
	ConversationRuntimeHostError,
	createConversationDispatchUseCaseV1,
	createConversationEventUseCaseV1,
	parseConversationPersistedEventPayloadV1,
	type SessionRecoveryConversationAdmissionsV1,
	type SessionRecoveryReserveWriterStateV1,
	type SessionSandboxDeletionProgressV1,
	type SessionSandboxObservationV1,
	type SessionSandboxReconciliationClaimV1,
	type SessionSandboxResourceIdentityV1,
	sessionRecoveryClaimSha256V1,
	sessionRecoveryWriterPodUidV1,
	sessionSandboxRetryDelayMsV1,
} from "@agent-infra/platform-core";
import {
	type CoreSandboxPodProbeV1,
	ExternalServiceStore,
	openPostgresConversationDispatchStoreV1,
	outboxWakeChannelV1,
	PostgresCommitWakeupListenerV1,
	PostgresConversationEventTransactionV1,
	PostgresLegacyTaskRecoveryReaderV1,
	PostgresRuntimeSafetyEvidenceStoreV1,
	PostgresTaskAuthorizationStoreV1,
	platformQueueResourceSnapshotTimeoutMs,
	type SessionSandboxClaimWaitReasonV1,
	type SessionSandboxWorkerPolicyV1,
} from "@agent-infra/platform-store";
import {
	type BrowserHandoffCommandInvocationV1,
	type BrowserHandoffOperationCommandV1,
	browserHandoffFromRuntimeSnapshotV1,
	createBrowserHandoffCommandExecutorV1,
} from "./browser-handoff-command.js";
import { createBrowserHandoffEventAdapterV1 } from "./browser-handoff-events.js";
import {
	type BrowserSideEffectCommandInvocationV1,
	createBrowserSideEffectCommandExecutorV1,
	createBrowserSideEffectOperationAdapterV1,
} from "./browser-side-effect-operation.js";
import type { ConversationRuntimeBrowserSideEffectRequestV1 } from "./conversation-runtime.js";
import {
	type ConversationRuntimeBrowserHandoffRequestV1,
	type ConversationRuntimeOptionsV2,
	createConversationRuntimeV2,
} from "./conversation-runtime.js";
import { withExternalServiceClient } from "./external-service-client.js";
import { WorkloadKubernetesError } from "./kubernetes-client.js";
import { createPersonalRuntimeDispatch } from "./personal-runtime-dispatch.js";
import type { RuntimeSafetyEvidenceDrainV1 } from "./runtime-safety-evidence-reader.js";
import { readWorkerRuntimeSafetyEvidenceWindowV1 } from "./runtime-safety-evidence-window.js";
import { createWorkspaceSnapshotObserverV1 } from "./workspace-snapshot-observation.js";

export interface PlatformConversationWorkerOptionsV2
	extends Omit<
		ConversationRuntimeOptionsV2,
		| "dispatchStore"
		| "taskAuthorizationStore"
		| "legacyControlStore"
		| "resolveCurrentApplication"
		| "resolveCurrentApiUseGrant"
	> {
	readonly databaseUrl: string;
	/** Only the explicit original Turn archive uses independent directory reads. */
	readonly archiveUserDirectory?: ConversationRuntimeOptionsV2["directory"];
	readonly externalServiceDecryptor?: import("@agent-infra/platform-core").SecretActivationDecryptorPortV1;
	readonly maximumWaitingTasksPerAgent?: number;
	readonly dispatchStore?: ReturnType<
		typeof openPostgresConversationDispatchStoreV1
	>;
	readonly sessionRecoveryConfigurationSha256?: string;
	readonly sessionRecoveryConversationAdmissions?: SessionRecoveryConversationAdmissionsV1;
	readonly sessionRecoveryScopedConfigurationSha256?: string;
	readonly ordinaryCapacitySha256?: string;
	readonly readNetworkMount?: () =>
		| import("@agent-infra/platform-core").WorkerNetworkMountV1
		| undefined;
	readonly ordinaryNamespaceUid?: string;
	readonly readOrdinaryRevision?: () => Promise<number | null>;
	readonly readSessionRecoveryReserveState?: () =>
		| SessionRecoveryReserveWriterStateV1
		| undefined;
	/** Default off: the acceptance window that enables reading Host safety evidence. */
	readonly safetyEvidenceWindow?: import("@agent-infra/contracts/runtime").RuntimeSafetyEvidenceWindowV1;
	/** Closes deployment-owned stores assembled outside the Worker process. */
	readonly closeDeployment?: () => Promise<void>;
	readonly sandboxPolicy: SessionSandboxWorkerPolicyV1;
	readonly workspaceRetention?: (signal: AbortSignal) => {
		close(): Promise<void>;
	};
	readonly isCoreSandboxPodReplaced?: (
		binding: CoreSandboxPodProbeV1,
	) => Promise<boolean>;
	readonly receiveSandbox: (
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
		executorInstances?: (
			mutation: ExecutorInstanceMutationV2,
		) => Promise<{ state: ExecutorInstanceStateV2; permit: boolean } | null>,
		observeVolumeUsage?: (event: OperationalEvent) => void,
		beforeCandidateWrite?: () => void,
	) => Promise<SessionSandboxObservationV1>;
	readonly pollIntervalMs?: number;
	/** Discover work as soon as an outbox commit wakes the Worker (#1561);
	 * polling stays the delivery guarantee. Defaults to enabled. */
	readonly commitWakeups?: boolean;
	readonly maximumConcurrentDispatches?: number;
	readonly leaseDurationMs?: number;
	readonly retryDelayMs?: number;
	/** #3373：unknown 恢复的墙钟预算（毫秒），缺省为 Core 默认的 5 分钟。 */
	readonly recoveryBudgetMs?: number;
	/** Deployment supplies only the current Browser binding snapshot; Runtime
	 * grants and lease ownership remain Worker authorities. */
	readonly resolveBrowserHandoff?: (
		input: BrowserHandoffCommandInvocationV1,
	) => Promise<ConversationRuntimeBrowserHandoffRequestV1["handoff"] | null>;
	/** Deployment supplies the current Browser side-effect binding. */
	readonly resolveBrowserSideEffect?: (
		input: BrowserSideEffectCommandInvocationV1,
	) => Promise<ConversationRuntimeBrowserSideEffectRequestV1 | null>;
	readonly log?: (message: string) => void;
	readonly observability?: Pick<
		ReturnType<typeof startObservability>,
		"record"
	> &
		Partial<
			Pick<
				ReturnType<typeof startObservability>,
				"observeResource" | "status" | "startSpan"
			>
		>;
}

type Telemetry = Pick<ReturnType<typeof startObservability>, "record">;
type ConversationRuntime = ReturnType<typeof createConversationRuntimeV2>;

export type PlatformConversationBrowserHandoffInputV1 = Readonly<{
	readonly request: ConversationRuntimeBrowserHandoffRequestV1;
	readonly occurredAt: string;
	readonly adapterEventKeyPrefix: string;
	readonly runtimeCursorPrefix: string;
	readonly signal?: AbortSignal;
}>;
const resourceSnapshotOperation = "platform.resource_snapshot";
const slowQueueQueryOperation = "conversation.queue.find.slow";
const defaultSlowQueryThresholdMs = 250;

function slowQueryThresholdMs() {
	const configured = Number(process.env.AGENT_INFRA_SLOW_QUERY_THRESHOLD_MS);
	return Number.isInteger(configured) && configured >= 1 && configured <= 2_000
		? configured
		: defaultSlowQueryThresholdMs;
}

function boundedResourceSnapshotDuration(
	value: unknown,
	startedAt: number,
): number {
	const measured =
		typeof value === "number" && Number.isFinite(value)
			? value
			: performance.now() - startedAt;
	return Math.min(
		platformQueueResourceSnapshotTimeoutMs,
		Math.max(0, measured),
	);
}

/** Bounded stage timings between a claim and the Runtime submit (#1561);
 * only identifiers and durations are recorded. */
function timedAuthorization(
	authorization: ConversationRuntime["authorization"],
	telemetry: Telemetry,
): ConversationRuntime["authorization"] {
	return {
		...authorization,
		async authorize(input) {
			const began = performance.now();
			const decision = await authorization.authorize(input);
			record(telemetry, {
				stage: "authorization",
				outcome: decision.outcome === "allowed" ? "completed" : "rejected",
				durationMs: performance.now() - began,
				operationRef: "drain.authorization",
				conversationId: input.conversationId,
				executionId: input.executionId,
			});
			return decision;
		},
	};
}

function timedRuntimeSubmit(
	runtimeHost: ConversationRuntime["runtimeHost"],
	telemetry: Telemetry,
): ConversationRuntime["runtimeHost"] {
	return {
		...runtimeHost,
		async dispatch(request, signal) {
			const began = performance.now();
			let outcome: "completed" | "failed" = "failed";
			let protocolCode: string | undefined;
			let failureStep: "runtime.execution" | "model.execution" | undefined;
			try {
				const response = await runtimeHost.dispatch(request, signal);
				outcome = "completed";
				return response;
			} catch (error) {
				// #3276：失败日志只带 Runtime 返回的稳定错误码，不带消息、正文或凭证；
				// 观测层再按有界格式过滤。
				if (error instanceof ConversationRuntimeHostError)
					protocolCode = error.code;
				if (protocolCode?.startsWith("RUNTIME_MODEL_"))
					failureStep = "model.execution";
				else failureStep = "runtime.execution";
				throw error;
			} finally {
				record(telemetry, {
					stage: "runtime",
					outcome,
					durationMs: performance.now() - began,
					conversationId: request.conversationId,
					executionId: request.executionId,
					...(protocolCode === undefined ? {} : { protocolCode }),
					...(failureStep === undefined ? {} : { failureStep }),
				});
			}
		},
	};
}

function record(
	telemetry: Telemetry,
	event: Parameters<Telemetry["record"]>[0],
) {
	try {
		telemetry.record(event);
	} catch {
		// Timing is observational; it never changes dispatch.
	}
}

function sandboxFailureStep(
	error: unknown,
):
	| "workload.policy"
	| "workload.conflict"
	| "workload.unavailable"
	| "workload.capacity"
	| "workload.pod_create"
	| "workload.pod_observe" {
	if (!(error instanceof WorkloadKubernetesError))
		return "workload.unavailable";
	if (error.code === "policy") return "workload.policy";
	if (error.code === "conflict") return "workload.conflict";
	if (error.details.quota) return "workload.capacity";
	if (error.details.kind === "Pod" && error.details.verb === "create")
		return "workload.pod_create";
	if (
		error.details.kind === "Pod" &&
		(error.details.verb === "get" || error.details.verb === "list")
	)
		return "workload.pod_observe";
	return "workload.unavailable";
}

function sandboxTelemetryFields(claim: SessionSandboxReconciliationClaimV1): {
	readonly sandboxId?: string;
	readonly sandboxResourceUid?: string;
	readonly sourceRevision?: number;
	readonly desiredRevision?: number;
	readonly configurationRevision?: number;
	readonly imageDigest?: string;
	readonly attempt?: number;
	readonly backoffMs?: number;
} {
	const source = claim.lifecycle?.source?.policy;
	const podUid = claim.previousObservation?.resources.find(
		(resource) => resource.kind === "Pod",
	)?.uid;
	const attempt = claim.attemptCount;
	return {
		...(claim.sandbox?.sandboxId === undefined
			? {}
			: { sandboxId: claim.sandbox.sandboxId }),
		...(podUid === undefined ? {} : { sandboxResourceUid: podUid }),
		...(source?.workloadRevision === undefined
			? {}
			: { sourceRevision: source.workloadRevision }),
		...(claim.policy?.workloadRevision === undefined
			? {}
			: { desiredRevision: claim.policy.workloadRevision }),
		...(claim.policy?.configurationRevision === undefined
			? {}
			: { configurationRevision: claim.policy.configurationRevision }),
		...(claim.policy?.imageDigest === undefined
			? {}
			: { imageDigest: claim.policy.imageDigest }),
		...(attempt === undefined || attempt < 1 ? {} : { attempt }),
		...(attempt === undefined || attempt < 1
			? {}
			: { backoffMs: sessionSandboxRetryDelayMsV1(attempt) }),
	};
}

export type PlatformConversationWorkerLifecycleStatusV1 =
	| "not_started"
	| "running"
	| "stopping"
	| "stopped";

export function createPlatformConversationWorkerV2(
	options: PlatformConversationWorkerOptionsV2,
) {
	const interval = options.pollIntervalMs ?? 1000;
	const maximum = options.maximumConcurrentDispatches ?? 8;
	if (
		!Number.isSafeInteger(interval) ||
		interval < 1 ||
		interval > 30_000 ||
		!Number.isSafeInteger(maximum) ||
		maximum < 1 ||
		maximum > 128
	)
		throw new TypeError("Conversation Worker polling options are invalid");
	const controller = new AbortController();
	const signal = options.signal
		? AbortSignal.any([controller.signal, options.signal])
		: controller.signal;
	const store =
		options.dispatchStore ??
		openPostgresConversationDispatchStoreV1({
			databaseUrl: options.databaseUrl,
			archiveReadinessVersion: 2,
			userDirectory: options.directory,
			archiveUserDirectory: options.archiveUserDirectory,
			evaluationPolicy: options.evaluationPolicy,
			sandboxPolicy: options.sandboxPolicy,
			maximumWaitingTasksPerAgent: options.maximumWaitingTasksPerAgent,
		});
	const externalServices = new ExternalServiceStore(options.databaseUrl);
	const taskAuthorizationStore = new PostgresTaskAuthorizationStoreV1({
		databaseUrl: options.databaseUrl,
	});
	const legacyControlStore = new PostgresLegacyTaskRecoveryReaderV1({
		databaseUrl: options.databaseUrl,
	});
	const transaction = new PostgresConversationEventTransactionV1({
		databaseUrl: options.databaseUrl,
		codexWorkspaceSummary: options.codexWorkspaceSummary,
		archiveUserDirectory: options.archiveUserDirectory,
	});
	// Spec §18.5.1: a deployment-injected, default-off acceptance window. An invalid document
	// keeps evidence off with one fixed code and never stops the Worker. The evidence records
	// are separate and append-only; nothing is assembled without a valid window.
	const configuredWindow = options.safetyEvidenceWindow
		? ({ status: "enabled", window: options.safetyEvidenceWindow } as const)
		: readWorkerRuntimeSafetyEvidenceWindowV1(process.env);
	if (configuredWindow.status === "invalid")
		console.warn(
			JSON.stringify({
				service: "platform-worker",
				code: "RUNTIME_SAFETY_EVIDENCE_WINDOW_INVALID",
			}),
		);
	const safetyEvidenceStore =
		configuredWindow.status === "enabled"
			? new PostgresRuntimeSafetyEvidenceStoreV1({
					databaseUrl: options.databaseUrl,
				})
			: undefined;
	// Loaded only for an enabled window, so the default-off Worker never loads the reader.
	const safetyEvidenceReader =
		configuredWindow.status === "enabled" && safetyEvidenceStore
			? import("./runtime-safety-evidence-reader.js").then((module) =>
					module.createRuntimeSafetyEvidenceReaderV1({
						window: configuredWindow.window,
						store: safetyEvidenceStore,
						...(options.fetch ? { fetch: options.fetch } : {}),
					}),
				)
			: undefined;
	// A reader that fails to load leaves evidence UNPROVEN; business is unaffected.
	void safetyEvidenceReader?.catch(() => undefined);
	const safetyEvidence = safetyEvidenceReader
		? {
				afterAcknowledge(input: RuntimeSafetyEvidenceDrainV1) {
					void safetyEvidenceReader.then(
						(reader) => reader.afterAcknowledge(input),
						() => undefined,
					);
				},
				async close() {
					await safetyEvidenceReader.then(
						(reader) => reader.close(),
						() => undefined,
					);
				},
			}
		: undefined;
	const telemetry = options.observability;
	const observeVolumeUsage = telemetry
		? (event: OperationalEvent) => record(telemetry, event)
		: undefined;
	const observeSnapshot = createWorkspaceSnapshotObserverV1((event) => {
		if (options.observability) record(options.observability, event);
	});
	const conversationEvents = options.observability
		? createObservedConversationEvents({
				transaction,
				telemetry: options.observability,
			})
		: createConversationEventUseCaseV1({ transaction });
	const browserHandoffEvents = createBrowserHandoffEventAdapterV1({
		events: conversationEvents,
	});
	let runtime: ReturnType<typeof createConversationRuntimeV2> | undefined;
	let dispatch: ReturnType<typeof createConversationDispatchUseCaseV1>;
	try {
		const telemetry = options.observability;
		const skillEvidence =
			typeof transaction.persistSkillEvidence === "function" &&
			typeof transaction.supportsSkillEvidence === "function"
				? {
						persistSkillEvidence:
							transaction.persistSkillEvidence.bind(transaction),
						supportsSkillEvidence:
							transaction.supportsSkillEvidence.bind(transaction),
					}
				: undefined;
		runtime = createConversationRuntimeV2({
			...options,
			supportsSkillEvidence: skillEvidence?.supportsSkillEvidence,
			...(safetyEvidence ? { safetyEvidence } : {}),
			signal,
			recordDrainStage: telemetry
				? (observation) =>
						record(telemetry, {
							stage: "worker",
							outcome: observation.outcome,
							durationMs: observation.durationMs,
							operationRef: observation.operationRef,
							conversationId: observation.conversationId,
							executionId: observation.executionId,
						})
				: undefined,
			dispatchStore: store,
			taskAuthorizationStore,
			legacyControlStore,
			resolveCurrentApplication: async (applicationId, agentId, signal) => {
				signal.throwIfAborted();
				const current = await taskAuthorizationStore.readCurrentApplication({
					applicationId,
					agentId,
				});
				signal.throwIfAborted();
				return current;
			},
			resolveCurrentApiUseGrant: async (principal, agentId, signal) => {
				signal.throwIfAborted();
				const current = await taskAuthorizationStore.readCurrentApiUseGrant({
					principal,
					agentId,
				});
				signal.throwIfAborted();
				return current;
			},
		});
		const browserCommandExecutor = createBrowserHandoffCommandExecutorV1({
			resolver: {
				resolve: async (invocation) => {
					if (
						!invocation.agentId ||
						!invocation.channelId ||
						!invocation.executionId ||
						!invocation.turnId ||
						invocation.sessionGeneration === undefined ||
						invocation.deliveryFence === undefined ||
						// Runtime V3 Event requests require a live Host session. The
						// Core claim parser rejects Browser claims without this binding.
						!invocation.hostSessionRef ||
						invocation.runtimeGrant === undefined
					)
						return null;
					let handoff:
						| ConversationRuntimeBrowserHandoffRequestV1["handoff"]
						| null;
					if (options.resolveBrowserHandoff) {
						handoff = await options.resolveBrowserHandoff(invocation);
					} else if (invocation.claim && store.readBrowserHandoffBinding) {
						const snapshot = await store.readBrowserHandoffBinding({
							claim: invocation.claim,
						});
						handoff = browserHandoffFromRuntimeSnapshotV1({
							command: invocation.command as BrowserHandoffOperationCommandV1,
							operatorId: invocation.identity.userId,
							snapshot,
						});
					} else {
						return null;
					}
					if (!handoff) return null;
					return {
						schemaVersion: 1,
						requestId: invocation.requestId,
						traceId: invocation.traceId,
						agentId: invocation.agentId,
						actorId: invocation.identity.userId,
						channelId: invocation.channelId,
						conversationId: invocation.conversationId,
						executionId: invocation.executionId,
						turnId: invocation.turnId,
						sessionGeneration: invocation.sessionGeneration,
						deliveryFence: invocation.deliveryFence,
						hostSessionRef: invocation.hostSessionRef,
						runtimeGrant: invocation.runtimeGrant,
						handoff,
					};
				},
			},
			worker: {
				browserHandoff: async (input) => {
					const dispatched = await runtime?.browserHandoff(
						input.request,
						input.signal,
					);
					if (!dispatched)
						throw new Error("BROWSER_HANDOFF_RUNTIME_UNAVAILABLE");
					return browserHandoffEvents.persist({
						request: dispatched.request,
						response: dispatched.response,
						occurredAt: input.occurredAt,
						adapterEventKeyPrefix: input.adapterEventKeyPrefix,
						runtimeCursorPrefix: input.runtimeCursorPrefix,
					});
				},
			},
		});
		const browserSideEffectOperation =
			createBrowserSideEffectOperationAdapterV1({
				events: conversationEvents,
				runtime: {
					browserSideEffect: async (request, commandSignal) => {
						const runtimeRequest: ConversationRuntimeBrowserSideEffectRequestV1 =
							{
								schemaVersion: 1,
								requestId: request.requestId,
								traceId: request.traceId,
								agentId: request.agentId,
								actorId: request.principal.id,
								channelId: request.channelId,
								conversationId: request.conversationId,
								executionId: request.executionId,
								turnId: request.turnId,
								sessionGeneration: request.sessionGeneration,
								deliveryFence: request.operation.deliveryFence,
								hostSessionRef: request.hostSessionRef,
								runtimeGrant: request.grant,
								command: request.command,
								...(request.verifyOnly ? { verifyOnly: true as const } : {}),
								binding: request.binding,
								...(request.confirmation
									? { confirmation: request.confirmation }
									: {}),
							};
						const dispatched = await runtime?.browserSideEffect(
							runtimeRequest,
							commandSignal,
						);
						if (!dispatched)
							throw new Error("BROWSER_SIDE_EFFECT_RUNTIME_UNAVAILABLE");
						return dispatched.response;
					},
				},
			});
		const browserSideEffectExecutor = createBrowserSideEffectCommandExecutorV1({
			resolver: {
				resolve: async (invocation) => {
					if (
						!invocation.agentId ||
						!invocation.channelId ||
						!invocation.executionId ||
						!invocation.turnId ||
						invocation.sessionGeneration === undefined ||
						invocation.deliveryFence === undefined ||
						!invocation.hostSessionRef ||
						invocation.runtimeGrant === undefined
					)
						return null;
					if (options.resolveBrowserSideEffect)
						return options.resolveBrowserSideEffect(invocation);
					if (!invocation.claim || !store.readBrowserSideEffectBinding)
						return null;
					const event = await store.readBrowserSideEffectBinding({
						claim: invocation.claim,
						confirmationId: invocation.command.confirmationId,
					});
					if (!event) return null;
					const sideEffectEvent = parseConversationPersistedEventPayloadV1(
						event.event,
					);
					if (
						sideEffectEvent.type !== "browser.side_effect" ||
						sideEffectEvent.binding.subjectId !== invocation.identity.userId
					)
						return null;
					const {
						subjectId: _,
						capabilityRevision: __,
						...runtimeBinding
					} = sideEffectEvent.binding;
					const confirmation = sideEffectEvent;
					const command =
						invocation.command.command === "confirm_side_effect"
							? ("confirm" as const)
							: invocation.command.command === "reject_side_effect"
								? ("reject" as const)
								: ("cancel" as const);
					return {
						schemaVersion: 1,
						requestId: invocation.requestId,
						traceId: invocation.traceId,
						agentId: invocation.agentId,
						actorId: invocation.identity.userId,
						channelId: invocation.channelId,
						conversationId: invocation.conversationId,
						executionId: invocation.executionId,
						turnId: invocation.turnId,
						sessionGeneration: invocation.sessionGeneration,
						deliveryFence: invocation.deliveryFence,
						hostSessionRef: invocation.hostSessionRef,
						runtimeGrant: invocation.runtimeGrant,
						command,
						binding: runtimeBinding,
						acceptedAt: event.acceptedAt,
						previous: event.previous,
						confirmation: {
							requestedAt: confirmation.requestedAt,
							expiresAt: confirmation.expiresAt,
							operation: confirmation.operation,
							targetOrigin: confirmation.targetOrigin,
							redactedTargetSummary: confirmation.redactedTargetSummary,
						},
					};
				},
			},
			operation: browserSideEffectOperation,
		});
		const browserHandoffExecutor: ConversationBrowserHandoffExecutorV1 = {
			invoke: async ({ claim, authority, signal }) => {
				if (!claim.browserHandoff) return { outcome: "unavailable" };
				const command = claim.browserHandoff;
				const run = async (): ReturnType<
					ConversationBrowserHandoffExecutorV1["invoke"]
				> => {
					if (
						command.command === "confirm_side_effect" ||
						command.command === "reject_side_effect" ||
						command.command === "cancel_side_effect"
					) {
						const result = await browserSideEffectExecutor.invoke({
							identity: { userId: claim.actorId },
							conversationId: claim.conversationId,
							command: command,
							idempotencyKey: claim.itemId,
							requestId: claim.requestId,
							traceId: claim.traceId,
							signal: signal ?? AbortSignal.timeout(30_000),
							agentId: claim.agentId,
							channelId: claim.channelId,
							executionId: claim.executionId,
							turnId: claim.turnId,
							sessionGeneration: claim.sessionGeneration,
							deliveryFence: claim.executionDeliveryFence,
							hostSessionRef: claim.hostSessionRef,
							runtimeGrant: authority.runtimeGrant,
							claim,
						});
						return result.outcome === "accepted" ||
							result.outcome === "replayed"
							? { outcome: result.outcome }
							: result.outcome === "unknown"
								? { outcome: "unknown" as const }
								: { outcome: "unavailable" as const };
					}
					const result = await browserCommandExecutor.invoke({
						identity: { userId: claim.actorId },
						conversationId: claim.conversationId,
						command: command,
						idempotencyKey: claim.itemId,
						requestId: claim.requestId,
						traceId: claim.traceId,
						...(claim.traceParent ? { traceParent: claim.traceParent } : {}),
						signal: signal ?? AbortSignal.timeout(30_000),
						agentId: claim.agentId,
						channelId: claim.channelId,
						executionId: claim.executionId,
						turnId: claim.turnId,
						sessionGeneration: claim.sessionGeneration,
						deliveryFence: claim.executionDeliveryFence,
						hostSessionRef: claim.hostSessionRef,
						runtimeGrant: authority.runtimeGrant,
						claim,
					});
					return result.outcome === "accepted" || result.outcome === "replayed"
						? { outcome: result.outcome }
						: result.outcome === "unknown"
							? { outcome: "unknown" as const }
							: { outcome: "unavailable" as const };
				};
				const candidateAction =
					command.command === "take_over" ||
					command.command === "return_to_agent" ||
					command.command === "confirm_side_effect";
				if (!candidateAction || !options.holdCandidateDecision) return run();
				let release: Awaited<
					ReturnType<NonNullable<typeof options.holdCandidateDecision>>
				>;
				try {
					release = await options.holdCandidateDecision({
						agentId: claim.agentId,
						actorId: claim.actorId,
						principalKind: claim.principal?.kind ?? "user",
						operation: "browser.handoff",
						session:
							(await store.readRuntimeState({ claim }))?.sandboxResource ??
							undefined,
					});
				} catch {
					return { outcome: "unavailable" };
				}
				return release
					? runtime!.withCandidateTransport(
							release,
							run,
							(result) =>
								result.outcome === "accepted" || result.outcome === "replayed",
						)
					: run();
			},
		};
		dispatch = createConversationDispatchUseCaseV1(
			{
				store,
				authorization: telemetry
					? timedAuthorization(runtime.authorization, telemetry)
					: runtime.authorization,
				runtimeHost: telemetry
					? timedRuntimeSubmit(runtime.runtimeHost, telemetry)
					: runtime.runtimeHost,
				browserHandoff: browserHandoffExecutor,
				personalRuntime: createPersonalRuntimeDispatch(
					externalServices,
					runtime.authorizePersonalRuntime,
					async (binding, active, use) => {
						const version = await externalServices.version(
							binding.serviceId,
							binding.serviceRevision,
						);
						if (!version || !options.externalServiceDecryptor)
							throw new Error("External service version unavailable");
						return withExternalServiceClient(
							version,
							options.externalServiceDecryptor,
							options.fetch ?? fetch,
							AbortSignal.any([active, signal, AbortSignal.timeout(5000)]),
							use,
						);
					},
					conversationEvents,
				),
				events: skillEvidence
					? {
							...conversationEvents,
							persistSkillEvidence: skillEvidence.persistSkillEvidence,
						}
					: conversationEvents,
			},
			{
				leaseDurationMs: options.leaseDurationMs,
				retryDelayMs: options.retryDelayMs,
				recoveryBudgetMs: options.recoveryBudgetMs,
			},
		);
	} catch (error) {
		controller.abort();
		const runtimeForCleanup = runtime;
		void Promise.allSettled([
			...(runtimeForCleanup
				? [Promise.resolve().then(() => runtimeForCleanup.close())]
				: []),
			Promise.resolve().then(() => transaction.close()),
			Promise.resolve().then(() =>
				options.dispatchStore ? undefined : store.close(),
			),
			Promise.resolve().then(() => taskAuthorizationStore.close()),
			Promise.resolve().then(() => legacyControlStore.close()),
			Promise.resolve().then(() => externalServices.close()),
			Promise.resolve().then(async () => {
				await safetyEvidence?.close();
				await safetyEvidenceStore?.close();
			}),
			Promise.resolve().then(() => options.closeDeployment?.()),
		]);
		throw error;
	}
	const running = new Map<
		string,
		{ control: boolean; sandbox: boolean; promise: Promise<void> }
	>();
	const sandboxClaims = new Map<string, string>();
	// #3089：Session Sandbox 准备任务认领等待的最近原因。同一任务每轮轮询都会重试认领，
	// 只在原因变化时记录一次；记录只有固定标签，不含任务或会话 ID。
	const sandboxWaits = new Map<string, SessionSandboxClaimWaitReasonV1>();
	const sandboxConversationId = (itemId: string) =>
		/^conversation:sandbox:([0-9a-f-]{36}):[0-9]+$/i.exec(itemId)?.[1];
	function observeSandboxWait(
		item: { readonly itemId: string; readonly operation: string },
		reason: SessionSandboxClaimWaitReasonV1,
	) {
		if (sandboxWaits.get(item.itemId) === reason) return;
		sandboxWaits.delete(item.itemId);
		sandboxWaits.set(item.itemId, reason);
		if (sandboxWaits.size > 1024) {
			const oldest = sandboxWaits.keys().next().value;
			if (oldest !== undefined) sandboxWaits.delete(oldest);
		}
		if (options.observability)
			record(options.observability, {
				stage: "workload",
				outcome: "waiting",
				code: "WORKLOAD_UNAVAILABLE",
				failureStep: `sandbox.${reason}`,
				...(sandboxConversationId(item.itemId)
					? { conversationId: sandboxConversationId(item.itemId) }
					: {}),
				operationRef: item.operation,
			});
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let polling: Promise<number> | undefined;
	let probing: Promise<void> | undefined;
	let nextProbe = 0;
	let resourceTimer: ReturnType<typeof setTimeout> | undefined;
	let sampling: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	let started = false;
	let stopped = false;
	let lifecycleStatus: PlatformConversationWorkerLifecycleStatusV1 =
		"not_started";
	let afterItemId: string | undefined;
	let rescan = false;
	// #3378：最近一次发现是否因槽位已满推迟了工作。
	let deferredForCapacity = false;
	const wakeups =
		options.commitWakeups === false
			? undefined
			: new PostgresCommitWakeupListenerV1({
					databaseUrl: options.databaseUrl,
					channel: outboxWakeChannelV1,
					onWake: () => wake(),
				});
	function log(code: string) {
		try {
			(options.log ?? console.info)(
				JSON.stringify({
					service: "platform-worker",
					component: "conversation",
					code,
				}),
			);
		} catch {
			/* observational only */
		}
	}
	function canSampleResources() {
		if (stopped || !started || signal.aborted) return false;
		const telemetry = options.observability;
		if (!telemetry?.observeResource || !telemetry.status) return false;
		try {
			const status = telemetry.status();
			return status.enabled && status.state === "active";
		} catch {
			return false;
		}
	}
	function sampleResources() {
		if (sampling || !canSampleResources()) return;
		const telemetry = options.observability;
		if (!telemetry) return;
		const startedAt = performance.now();
		let snapshotRead = false;
		sampling = Promise.resolve()
			.then(async () => {
				if (!canSampleResources()) return;
				const snapshot = await store.readResourceSnapshot(signal);
				if (!canSampleResources()) return;
				snapshotRead = true;
				record(telemetry, {
					stage: "dependency",
					outcome: "completed",
					durationMs: boundedResourceSnapshotDuration(
						snapshot.queryDurationMs,
						startedAt,
					),
					operationRef: resourceSnapshotOperation,
				});
				telemetry.observeResource?.({
					kind: "task_waiting",
					value: snapshot.taskWaiting,
				});
				telemetry.observeResource?.({
					kind: "outbox_pending",
					value: snapshot.outboxPending,
				});
			})
			.catch(() => {
				if (!stopped && !signal.aborted) {
					if (!snapshotRead)
						record(telemetry, {
							stage: "dependency",
							outcome: "failed",
							code: "DEPENDENCY_UNAVAILABLE",
							durationMs: boundedResourceSnapshotDuration(undefined, startedAt),
							operationRef: resourceSnapshotOperation,
						});
					log("CONVERSATION_RESOURCE_SNAPSHOT_UNAVAILABLE");
				}
			})
			.finally(() => {
				sampling = undefined;
				if (canSampleResources())
					resourceTimer = setTimeout(sampleResources, 1000);
			});
	}
	async function dispatchItemCore(item: {
		readonly itemId: string;
		readonly operation: string;
		readonly traceParent?: string;
	}) {
		if (item.operation !== "conversation.sandbox.reconcile.v1") {
			const began = performance.now();
			try {
				const decision = await dispatch.dispatch({
					schemaVersion: 1,
					itemId: item.itemId,
					workerId: options.workerId,
				});
				if (options.observability) {
					const outcome =
						decision.outcome === "accepted"
							? "completed"
							: decision.outcome === "unknown"
								? "unknown"
								: decision.outcome === "busy"
									? "waiting"
									: decision.outcome === "retry"
										? "failed"
										: "rejected";
					record(options.observability, {
						stage: "task_dispatch",
						outcome,
						durationMs: performance.now() - began,
						...(decision.outcome === "retry"
							? { code: "TASK_UNAVAILABLE" as const }
							: {}),
						// #3960：已排期重试的有界原因码（与 Store attempt event 相同），用于把
						// 受理到模型开始之间的等待按原因归因；观测层再按协议码格式过滤。
						...("errorCode" in decision && decision.errorCode !== undefined
							? { protocolCode: decision.errorCode }
							: {}),
						// The operation is a bounded Store value. Item IDs stay out of
						// telemetry to avoid high-cardinality labels and logs.
						operationRef: item.operation,
					});
				}
				return decision;
			} catch (error) {
				if (options.observability)
					record(options.observability, {
						stage: "task_dispatch",
						outcome: "failed",
						durationMs: performance.now() - began,
						code: "TASK_UNAVAILABLE",
						operationRef: item.operation,
					});
				throw error;
			}
		}
		signal.throwIfAborted();
		const leaseDurationMs = options.leaseDurationMs ?? 30_000;
		const initialClaim = await store.claimSandboxReconciliation(
			{
				schemaVersion: 1,
				itemId: item.itemId,
				workerId: options.workerId,
				leaseDurationMs,
			},
			(reason) => observeSandboxWait(item, reason),
		);
		if (!initialClaim) return;
		sandboxWaits.delete(item.itemId);
		let claim: NonNullable<typeof initialClaim> = initialClaim;
		signal.throwIfAborted();
		if (
			!(await store.prepareSandboxReconciliation({
				claim,
				leaseDurationMs,
			}))
		)
			return;
		let releaseCandidateDecision: Awaited<
			ReturnType<NonNullable<typeof options.holdCandidateDecision>>
		>;
		let issuedCandidateWrite = false;
		if (claim.purpose === "prepare" && claim.desiredState === "running") {
			try {
				releaseCandidateDecision = await options.holdCandidateDecision?.({
					agentId: claim.sandbox.agentId,
					actorId: claim.sandbox.principal.id,
					principalKind: claim.sandbox.principal.kind,
					operation: "session.prepare",
					session: {
						paseoStdioCandidate: (
							claim.modelProjection as Partial<RuntimeModelProjectionV4> | null
						)?.standardTemplateBinding?.paseoStdioCandidate,
					},
				});
			} catch {
				return;
			}
		}
		let observation: SessionSandboxObservationV1;
		let renewal: ReturnType<typeof setInterval> | undefined;
		let reconciliationFailed = false;
		const began = performance.now();
		try {
			// Renew the original Store lease immediately before and after the Kubernetes
			// mutation and periodically while it runs; a lost lease never gets to
			// submit a committed observation. Kubernetes mutations are not cancellable
			// by the client, so the receiver is allowed to finish its receipt.
			if (
				!(await store.prepareSandboxReconciliation({
					claim,
					leaseDurationMs,
				}))
			) {
				await releaseCandidateDecision?.();
				return;
			}
			let leaseLost = false;
			sandboxClaims.set(
				item.itemId,
				sessionRecoveryClaimSha256V1(item.itemId, claim.deliveryFence),
			);
			renewal = setInterval(
				() => {
					void store
						.prepareSandboxReconciliation({
							claim,
							leaseDurationMs,
						})
						.then((held) => {
							if (!held) {
								leaseLost = true;
								sandboxClaims.delete(item.itemId);
							}
						})
						.catch(() => {
							leaseLost = true;
							sandboxClaims.delete(item.itemId);
						});
				},
				Math.max(100, Math.floor(leaseDurationMs / 3)),
			);
			try {
				releaseCandidateDecision?.assertCurrent();
			} catch {
				clearInterval(renewal);
				renewal = undefined;
				await releaseCandidateDecision?.();
				return;
			}
			observation = await options.receiveSandbox(
				claim,
				// Kubernetes mutations are not cancellable by the client. Keep the
				// logical operation alive until the receiver returns a complete receipt;
				// lease renewal and the subsequent CAS decide whether it may commit.
				signal,
				async (progress) => {
					const result = await store.recordSandboxDeletionProgress({
						claim,
						progress,
						leaseDurationMs,
					});
					if (result.status === "committed")
						claim = result.claim as typeof claim;
					return result.status;
				},
				(startupRef, timeoutMs) =>
					store.recordSandboxExecutorStartup({ claim, startupRef, timeoutMs }),
				(resources) =>
					store.recordSandboxExecutorRetirement({ claim, resources }),
				() => store.hasSandboxExecutorRetirement(claim),
				async (mutation) => {
					const result = await store.transitionSandboxExecutorInstance({
						claim,
						mutation,
					});
					if (result) claim = result.claim as typeof claim;
					return result
						? {
								state: result.state,
								permit: result.permit,
								deletionProgress: result.claim.lifecycle?.deletionProgress,
							}
						: null;
				},
				observeVolumeUsage,
				releaseCandidateDecision &&
					(() => {
						releaseCandidateDecision!.assertCurrent();
						issuedCandidateWrite = true;
					}),
			);
			clearInterval(renewal);
			renewal = undefined;
			if (leaseLost) {
				observation = {
					status: "unknown",
					resources: claim.previousObservation?.resources ?? [],
				};
			}
			if (
				!(await store.prepareSandboxReconciliation({
					claim,
					leaseDurationMs,
				}))
			)
				return;
		} catch (error) {
			reconciliationFailed = true;
			if (renewal) clearInterval(renewal);
			if (
				!issuedCandidateWrite &&
				error instanceof ConversationRuntimeHostError &&
				error.notSent
			)
				await releaseCandidateDecision?.().catch(() => {});
			// 只记录有界的类名与失败原因，不记录消息、栈或资源名（#2733）。之前这里静默吞掉，
			// 调谐一直失败时 Worker 日志里一行都没有。
			try {
				if (options.observability)
					record(options.observability, {
						stage: "workload",
						outcome: "failed",
						code: "WORKLOAD_RECONCILIATION_FAILED",
						...(claim.sandbox?.agentId
							? { agentId: claim.sandbox.agentId }
							: {}),
						...(claim.sandbox?.sessionId
							? { conversationId: claim.sandbox.sessionId }
							: {}),
						...sandboxTelemetryFields(claim),
						...(item.traceParent === undefined
							? {}
							: { traceParent: item.traceParent }),
						// Delivery fence is the bounded reconciliation attempt reference;
						// item IDs and Kubernetes names stay out of telemetry.
						...(Number.isSafeInteger(claim.deliveryFence)
							? { attemptRef: String(claim.deliveryFence) }
							: {}),
						failureStep: sandboxFailureStep(error),
						// 与 recordHttpFailureContext 相同：只取类名，sink 再按有界模式过滤。
						// JavaScript 允许抛出非 Error 值；用固定类别保留可聚合性，
						// 不读取它的内容或调用方自定义的 toString。
						errorClass:
							error instanceof Error
								? error.constructor.name
								: "NonErrorThrown",
						operationRef: item.operation,
						durationMs: performance.now() - began,
					});
			} catch {
				// 遥测只是观测：构造或写入失败都不能妨碍下面记录 unknown 观测。
			}
			// Keep the original binding and occupancy; the same outbox owns recovery.
			observation = {
				status: "unknown",
				resources: claim.previousObservation?.resources ?? [],
			};
		}
		signal.throwIfAborted();
		if (
			!(await store.prepareSandboxReconciliation({
				claim,
				leaseDurationMs,
			}))
		)
			return;
		sandboxClaims.set(
			item.itemId,
			sessionRecoveryClaimSha256V1(item.itemId, claim.deliveryFence),
		);
		await store.recordSandboxObservation({ claim, observation });
		if (!reconciliationFailed && observation.status !== "unknown")
			await releaseCandidateDecision?.();
		if (!reconciliationFailed && observation.workspaceSnapshot)
			observeSnapshot({
				...observation.workspaceSnapshot,
				agentId: claim.sandbox.agentId,
			});
		if (options.observability && !reconciliationFailed)
			record(options.observability, {
				stage: "workload",
				outcome:
					observation.status === "unknown"
						? "unknown"
						: observation.status === "observed"
							? "waiting"
							: "completed",
				// One reconciliation attempt; observed resources may still be starting.
				durationMs: performance.now() - began,
				agentId: claim.sandbox?.agentId,
				conversationId: claim.sandbox?.sessionId,
				...sandboxTelemetryFields(claim),
				...(observation.failureCode === undefined
					? {}
					: { failureStep: observation.failureCode }),
				...(item.traceParent === undefined
					? {}
					: { traceParent: item.traceParent }),
				...(Number.isSafeInteger(claim.deliveryFence)
					? { attemptRef: String(claim.deliveryFence) }
					: {}),
				operationRef:
					claim.purpose === "drain"
						? "sandbox.reconcile.drain"
						: "sandbox.reconcile.prepare",
			});
	}
	async function dispatchItem(item: {
		readonly itemId: string;
		readonly operation: string;
		readonly traceParent?: string;
	}) {
		let span: ObservabilitySpan | undefined;
		try {
			span = options.observability?.startSpan?.("platform.worker.dispatch", {
				...(item.traceParent === undefined ? {} : { link: item.traceParent }),
				attributes: { operation: item.operation },
			});
		} catch {
			span = undefined;
		}
		try {
			return span
				? await span.run(() => dispatchItemCore(item))
				: await dispatchItemCore(item);
		} finally {
			span?.end();
		}
	}
	async function drainInstallationCommands() {
		const commandStore = options.connectionInstallation?.commandStore;
		const manual = options.connectionInstallation?.manual;
		if ((!commandStore && !manual) || !runtime) return 0;
		let drained = 0;
		if (manual) {
			try {
				drained += await manual.drain([], signal);
			} catch {
				// Manual install storage failures never block other installation work.
			}
		}
		if (!commandStore) return drained;
		const pending = await commandStore.listPending(
			32,
			runtime.connectionInstallation.activeExecutionIds(),
		);
		for (const item of pending) {
			if (
				!runtime.connectionInstallation.canDrain(
					item.authorization.reference.executionId,
				)
			)
				continue;
			const attemptId = randomUUID();
			const claimed = await commandStore.claimPending({
				commandId: item.command.commandId,
				attemptId,
				attemptOwner: options.workerId,
			});
			if (!claimed) continue;
			try {
				const result = await runtime.connectionInstallation.drain(
					{
						authorization: {
							authorizationId: claimed.authorization.authorizationId,
							reference: claimed.authorization.reference,
						},
						command: {
							commandId: claimed.command.commandId,
							command: claimed.command.command as
								| "begin"
								| "confirm"
								| "status",
						},
						attemptId,
						attemptOwner: options.workerId,
					},
					signal,
				);
				await commandStore.settle({
					commandId: claimed.command.commandId,
					attemptId,
					attemptOwner: options.workerId,
					status: result ? "completed" : "unknown",
					...(result?.authorizationUrl
						? { authorizationUrl: result.authorizationUrl }
						: {}),
					...(result?.expiresAt
						? { authorizationExpiresAt: result.expiresAt }
						: {}),
					...(result?.callbackStateHash
						? { callbackStateHash: result.callbackStateHash }
						: {}),
				});
				drained++;
			} catch {
				await commandStore.settle({
					commandId: claimed.command.commandId,
					attemptId,
					attemptOwner: options.workerId,
					status: "unknown",
				});
			}
		}
		return drained;
	}
	async function discover() {
		if (stopped || signal.aborted) return 0;
		if (
			options.connectionInstallation?.commandStore ||
			options.connectionInstallation?.manual
		) {
			try {
				await drainInstallationCommands();
			} catch {
				// Installation storage failures never block ordinary conversation dispatch.
			}
		}
		const limit = 256;
		const began = performance.now();
		let items: Awaited<ReturnType<typeof store.findDispatchable>>;
		try {
			items = await store.findDispatchable({
				limit,
				...(afterItemId ? { afterItemId } : {}),
				signal,
			});
		} catch (error) {
			if (options.observability)
				record(options.observability, {
					stage: "task_wait",
					outcome: "failed",
					durationMs: performance.now() - began,
					code: "TASK_UNAVAILABLE",
					operationRef: "conversation.queue.find",
				});
			throw error;
		}
		// An empty discovery (or a page containing only maintenance work) is an
		// idle poll, not a task wait. Emit one bounded observation for a returned
		// task page so timer sleeps do not create events.
		if (
			items.some(
				(item) => item.operation !== "conversation.sandbox.reconcile.v1",
			) &&
			options.observability
		)
			record(options.observability, {
				stage: "task_wait",
				outcome: "completed",
				durationMs: performance.now() - began,
				operationRef: "conversation.queue.find",
			});
		const discoveryDurationMs = performance.now() - began;
		if (options.observability && discoveryDurationMs >= slowQueryThresholdMs())
			record(options.observability, {
				stage: "dependency",
				outcome: "completed",
				durationMs: Math.min(2_000, discoveryDurationMs),
				operationRef: slowQueueQueryOperation,
			});
		let launched = 0;
		let lastBusinessItemId: string | undefined;
		deferredForCapacity = false;
		// #3378：Sandbox 修复使用独立预算，不占业务投递槽位。Sandbox 重试可能持续到期，
		// 共享槽位时新提交的 Turn 要等它们让出。单槽位 Worker 没有可拆分的容量，保持共享。
		const sharedSlot = maximum === 1;
		const maximumConcurrentSandboxes = Math.max(1, maximum - 1);
		const orderedItems = [
			...items.filter(
				(item) =>
					item.operation !== "conversation.sandbox.reconcile.v1" &&
					item.operation !== "conversation.turn.stop.v1" &&
					item.operation !== "conversation.browser.handoff.v1",
			),
			...items.filter(
				(item) =>
					item.operation === "conversation.turn.stop.v1" ||
					item.operation === "conversation.browser.handoff.v1",
			),
			...items.filter(
				(item) => item.operation === "conversation.sandbox.reconcile.v1",
			),
		];
		for (const item of orderedItems) {
			if (stopped || signal.aborted) break;
			// Advance after every scanned item; the Store wraps deferred work on the next lap.
			afterItemId = item.itemId;
			if (running.has(item.itemId)) continue;
			const control =
				item.operation === "conversation.turn.stop.v1" ||
				item.operation === "conversation.browser.handoff.v1";
			const sandbox = item.operation === "conversation.sandbox.reconcile.v1";
			const entries = [...running.values()];
			const sandboxes = entries.filter((entry) => entry.sandbox).length;
			const business = entries.filter(
				(entry) => !entry.control && !entry.sandbox,
			).length;
			const controls = entries.filter((entry) => entry.control).length;
			// A busy streaming Turn cannot consume the capacity needed to stop it.
			const full = control
				? controls >= 2
				: sandbox
					? sandboxes >= maximumConcurrentSandboxes ||
						(sharedSlot && business > 0)
					: business + (sharedSlot ? sandboxes : 0) >= maximum;
			if (full) {
				deferredForCapacity = true;
				continue;
			}
			const promise = dispatchItem(item)
				.then(
					() => undefined,
					() => {
						log("CONVERSATION_DISPATCH_UNAVAILABLE");
					},
				)
				.finally(() => {
					running.delete(item.itemId);
					sandboxClaims.delete(item.itemId);
					// #3378：因容量推迟的工作在槽位释放时立即重新发现，不等下一次轮询。
					if (deferredForCapacity) {
						deferredForCapacity = false;
						wake();
					}
				});
			running.set(item.itemId, { control, sandbox, promise });
			if (!control) lastBusinessItemId = item.itemId;
			launched += 1;
		}
		// Resume after the last business attempt, including a busy claim.
		// When saturated, keep scanning pages so stop work remains reachable.
		if (lastBusinessItemId) afterItemId = lastBusinessItemId;
		return launched;
	}
	function tick() {
		if (stopped || signal.aborted) return Promise.resolve(0);
		if (polling) return polling;
		polling = discover().finally(() => {
			polling = undefined;
			// Work committed during a scan may sort before the scan cursor.
			if (rescan) {
				rescan = false;
				wake();
			}
		});
		return polling;
	}
	function wake() {
		if (stopped || signal.aborted || !started) return;
		if (polling) {
			rescan = true;
			return;
		}
		void tick().catch(() => log("CONVERSATION_DISCOVERY_UNAVAILABLE"));
	}
	function poll() {
		if (stopped || signal.aborted) return;
		const read = options.isCoreSandboxPodReplaced;
		if (read && !probing && performance.now() >= nextProbe) {
			nextProbe = performance.now() + 5000;
			probing = store
				.probeReadyCoreSandboxPod(async (binding) => {
					signal.throwIfAborted();
					const replaced = await read(binding);
					signal.throwIfAborted();
					return replaced;
				})
				.then((reopened) => {
					if (reopened) wake();
				})
				.catch(() => {
					if (!signal.aborted) log("CORE_SANDBOX_POD_PROBE_UNAVAILABLE");
				})
				.finally(() => {
					probing = undefined;
				});
		}
		if (!polling)
			void tick().catch(() => log("CONVERSATION_DISCOVERY_UNAVAILABLE"));
		if (!stopped && !signal.aborted)
			timer = setTimeout(() => {
				void poll();
			}, interval);
	}
	let workspaceRetention:
		| ReturnType<
				NonNullable<PlatformConversationWorkerOptionsV2["workspaceRetention"]>
		  >
		| undefined;
	let stopWriterObservation: (() => Promise<void>) | undefined;
	return {
		tick,
		async browserHandoff(input: PlatformConversationBrowserHandoffInputV1) {
			if (!runtime) throw new Error("BROWSER_HANDOFF_RUNTIME_UNAVAILABLE");
			const dispatched = await runtime.browserHandoff(
				input.request,
				input.signal ?? signal,
			);
			return browserHandoffEvents.persist({
				request: dispatched.request,
				response: dispatched.response,
				occurredAt: input.occurredAt,
				adapterEventKeyPrefix: input.adapterEventKeyPrefix,
				runtimeCursorPrefix: input.runtimeCursorPrefix,
			});
		},
		start() {
			if (started || stopped) return;
			workspaceRetention = options.workspaceRetention?.(signal);
			started = true;
			lifecycleStatus = "running";
			const podUid = sessionRecoveryWriterPodUidV1(process.env);
			if (podUid && options.sessionRecoveryConfigurationSha256) {
				stopWriterObservation = store.observeSessionComputeRecovery(
					{
						podUid,
						leaseOwner: options.workerId,
						configurationSha256: options.sessionRecoveryConfigurationSha256,
						scopedConfigurationSha256:
							options.sessionRecoveryScopedConfigurationSha256,
						ordinaryCapacitySha256: options.ordinaryCapacitySha256,
						readNetworkMount: options.readNetworkMount,
						ordinaryNamespaceUid: options.ordinaryNamespaceUid,
						readOrdinaryRevision: options.readOrdinaryRevision,
					},
					() => ({
						accepting: !signal.aborted,
						continuing: sandboxClaims.size > 0,
						conversationClaims: [...sandboxClaims.values()].sort(),
						conversationAdmissions:
							options.sessionRecoveryConversationAdmissions,
						reserveState: options.readSessionRecoveryReserveState?.(),
					}),
				);
			}
			log("CONVERSATION_DISPATCH_STARTED");
			void poll();
			sampleResources();
			void wakeups?.start().catch(() => {
				if (!stopped && !signal.aborted)
					log("CONVERSATION_COMMIT_WAKEUP_UNAVAILABLE");
			});
		},
		status() {
			return lifecycleStatus;
		},
		stop() {
			if (closing) return closing;
			stopped = true;
			lifecycleStatus = "stopping";
			log("CONVERSATION_DISPATCH_STOPPING");
			clearTimeout(timer);
			clearTimeout(resourceTimer);
			controller.abort();
			const runtimeClose = Promise.resolve().then(() => runtime.close());
			closing = (async () => {
				const runningResults = await Promise.allSettled([
					runtimeClose,
					Promise.resolve().then(() => workspaceRetention?.close()),
					polling,
					probing,
					sampling,
					...[...running.values()].map((entry) => entry.promise),
				]);
				const closeResults = await Promise.allSettled([
					Promise.resolve()
						.then(() => stopWriterObservation?.())
						.catch(() => undefined),
					Promise.resolve().then(() => wakeups?.close()),
					Promise.resolve().then(() => transaction.close()),
					Promise.resolve().then(() =>
						options.dispatchStore ? undefined : store.close(),
					),
					Promise.resolve().then(() => taskAuthorizationStore.close()),
					Promise.resolve().then(() => legacyControlStore.close()),
					Promise.resolve().then(() => externalServices.close()),
					Promise.resolve().then(async () => {
						await safetyEvidence?.close();
						await safetyEvidenceStore?.close();
					}),
					Promise.resolve().then(() => options.closeDeployment?.()),
				]);
				const failure = [...runningResults, ...closeResults].find(
					(result): result is PromiseRejectedResult =>
						result.status === "rejected",
				);
				if (failure) {
					log("CONVERSATION_DISPATCH_STOP_FAILED");
					throw failure.reason;
				}
				lifecycleStatus = "stopped";
				log("CONVERSATION_DISPATCH_STOPPED");
			})();
			return closing;
		},
	};
}

export async function startPlatformConversationWorkerFromDeploymentV2(
	moduleSpecifier = process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE,
	signal?: AbortSignal,
	observability?: PlatformConversationWorkerOptionsV2["observability"],
) {
	if (!moduleSpecifier)
		throw new Error("PLATFORM_WORKER_DEPLOYMENT_MODULE is required");
	const assemblySignal = signal ?? new AbortController().signal;
	let options: PlatformConversationWorkerOptionsV2;
	try {
		assemblySignal.throwIfAborted();
		const deployment = (await import(moduleSpecifier)) as {
			createPlatformConversationWorkerOptionsV2(
				signal: AbortSignal,
			):
				| PlatformConversationWorkerOptionsV2
				| Promise<PlatformConversationWorkerOptionsV2>;
		};
		assemblySignal.throwIfAborted();
		options =
			await deployment.createPlatformConversationWorkerOptionsV2(
				assemblySignal,
			);
	} catch {
		throw new Error(
			"Conversation Worker deployment dependencies are unavailable",
		);
	}
	const worker = createPlatformConversationWorkerV2({
		...options,
		signal: assemblySignal,
		observability,
	});
	if (assemblySignal.aborted) await worker.stop();
	else worker.start();
	return worker;
}
