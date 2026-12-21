import { RuntimeSkillEvidenceEventV1Schema } from "@agent-infra/contracts/runtime";
import type { ConversationArchiveTargetProofV1 } from "./conversation-archive.js";
import {
	parseAuthority,
	parseClaim,
	parseCommand,
} from "./conversation-dispatch-input.js";
import {
	isNativeCapabilityOperation,
	isNativeTerminalControlDrain,
	isRuntimeEventOperation,
	isTurnOperation,
	operationId,
	parseRuntimeEvent,
	parseRuntimeResponse,
	parseRuntimeStatusResponse,
	runtimeRequest,
} from "./conversation-dispatch-runtime.js";
import {
	acceptedTransition,
	decideConversationDispatchRejectedTransitionV1,
	executionTerminal,
	heartbeat,
	normalizedEvent,
	reject,
	rejectedTransition,
	retry,
	retryTransition,
	runtimeFailure,
	terminalStatus,
	transitionFromEvent,
} from "./conversation-dispatch-transition.js";
import {
	type ConversationBrowserHandoffExecutorV1,
	type ConversationDispatchAuthorityV1,
	type ConversationDispatchAuthorizationPortV1,
	type ConversationDispatchClaimDecisionV1,
	type ConversationDispatchClaimV1,
	type ConversationDispatchDecisionV1,
	ConversationDispatchError,
	type ConversationDispatchStorePortV1,
	type ConversationDispatchUseCaseV1,
	type ConversationRuntimeEventRequestV1,
	ConversationRuntimeHostError,
	type ConversationRuntimeHostPortV1,
	type ConversationRuntimeOperationResponseV1,
	type ConversationRuntimeStatusResponseV2,
	type ConversationRuntimeStatusV1,
	type ConversationRuntimeTurnNotSubmittedReasonV1,
} from "./conversation-dispatch-types.js";
import { exactObject, unavailable } from "./conversation-dispatch-values.js";
import {
	type ConversationEventCommandV1,
	type ConversationEventDecisionV1,
	type ConversationEventUseCaseV1,
	conversationEventBatchLimitV1,
	isBatchableConversationEventV1,
} from "./conversation-events.js";
import { isConversationGenerationBarrierConfirmedV1 } from "./conversation-generation-isolation.js";

export { parseConversationMetadataRecoveryV1 } from "./conversation-dispatch-input.js";
export {
	decideConversationDispatchRetryTransitionV1,
	decideConversationStopConfirmationStatusV1,
	decideConversationStopConfirmationTimeoutV1,
} from "./conversation-dispatch-transition.js";
export {
	type ConversationBrowserHandoffExecutorV1,
	type ConversationDispatchAuthorityV1,
	type ConversationDispatchAuthorizationPortV1,
	type ConversationDispatchClaimDecisionV1,
	type ConversationDispatchClaimV1,
	type ConversationDispatchDecisionV1,
	ConversationDispatchError,
	type ConversationDispatchExecutionStatusV1,
	type ConversationDispatchOperationV1,
	type ConversationDispatchStateTransitionV1,
	type ConversationDispatchStorePortV1,
	type ConversationDispatchUseCaseV1,
	type ConversationMetadataRecoveryV1,
	type ConversationNativeCapabilityBindingV1,
	type ConversationRuntimeDispatchRequestV1,
	type ConversationRuntimeEvent,
	type ConversationRuntimeEventRequestV1,
	type ConversationRuntimeEventV1,
	type ConversationRuntimeFileEventV2,
	ConversationRuntimeHostError,
	type ConversationRuntimeHostPortV1,
	type ConversationRuntimeOperationEventV2,
	type ConversationRuntimeOperationResponseV1,
	type ConversationRuntimeOperationResultV1,
	type ConversationRuntimeReasoningEventV2,
	type ConversationRuntimeStatusRequestV2,
	type ConversationRuntimeStatusResponseV2,
	type ConversationRuntimeStatusV1,
	type DispatchConversationCommandV1,
} from "./conversation-dispatch-types.js";

/** A reliable business terminal still owns its original event/ACK control work.
 * Adapters must additionally validate the persisted original binding and lease. */
export function isConversationTerminalControlDrainV1(
	input: Pick<
		ConversationDispatchClaimV1,
		| "operation"
		| "executionStatus"
		| "executionDeliveryFence"
		| "hostSessionRef"
	>,
): boolean {
	return (
		isTurnOperation(input.operation) &&
		executionTerminal(input.executionStatus) &&
		Number.isSafeInteger(input.executionDeliveryFence) &&
		input.executionDeliveryFence > 0 &&
		typeof input.hostSessionRef === "string" &&
		input.hostSessionRef.length > 0
	);
}

/** Far below the Host bound of 256 delivered but unacknowledged cursors. */
const acknowledgementBatchSize = 32;

/** #3378：缓冲的增量在没有新事件时最多等待 50 ms 再提交。 */
const bufferedEventIdleMs = 50;

/**
 * #3373：Runtime 报告未提交后最多重提 3 次，且只在首次重提起 2 分钟内重提（Runtime HLD §7.3）。
 */
const notSubmittedResubmitLimit = 3;
const notSubmittedResubmitWindowMs = 120_000;

/** A standard tool call waits for its persisted fact to be acknowledged before
 * the Runtime calls the tool or reports its result. The terminal event closes
 * the batch, so acknowledging it costs no extra round trip. */
function acknowledgeNow(event: ReturnType<typeof normalizedEvent>) {
	return (
		(event.type === "execution.operation" && event.fact.kind === "tool") ||
		terminalStatus(event) !== undefined
	);
}

function isNativeCommandRefusal(
	error: unknown,
): error is ConversationRuntimeHostError & {
	code:
		| "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED"
		| "RUNTIME_NATIVE_COMMAND_AUTHORIZATION_EXPIRED";
} {
	return (
		error instanceof ConversationRuntimeHostError &&
		(error.code === "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED" ||
			error.code === "RUNTIME_NATIVE_COMMAND_AUTHORIZATION_EXPIRED") &&
		!error.retryable
	);
}

export function createConversationDispatchUseCaseV1(
	dependencies: {
		readonly store: ConversationDispatchStorePortV1;
		readonly authorization: ConversationDispatchAuthorizationPortV1;
		readonly runtimeHost: ConversationRuntimeHostPortV1;
		readonly browserHandoff?: ConversationBrowserHandoffExecutorV1;
		readonly personalRuntime?: (
			claim: ConversationDispatchClaimV1,
			signal: AbortSignal,
		) => Promise<
			| "hosted"
			| "denied"
			| "unavailable"
			| "unknown"
			| "continuation_unknown"
			| "result_unknown"
			| "running"
			| "completed"
			| "failed"
			| "terminal"
			| "stale"
		>;
		readonly events: {
			readonly persistSkillEvidence?: import("./conversation-events.js").ConversationEventTransactionPortV1["persistSkillEvidence"];
			persist(
				command: ConversationEventCommandV1 & {
					readonly dispatchLease: NonNullable<
						ConversationEventCommandV1["dispatchLease"]
					>;
				},
			): ReturnType<ConversationEventUseCaseV1["persist"]>;
			/** #3378：未提供时逐个持久化。 */
			persistBatch?(
				commands: readonly (ConversationEventCommandV1 & {
					readonly dispatchLease: NonNullable<
						ConversationEventCommandV1["dispatchLease"]
					>;
				})[],
			): Promise<readonly ConversationEventDecisionV1[]>;
		};
	},
	options: {
		readonly leaseDurationMs?: number;
		readonly retryDelayMs?: number;
		/** Maximum durable claims spent recovering terminal Execution metadata. */
		readonly maxRecoveryAttempts?: number;
		/**
		 * #3373：Execution 处于 `unknown` 后恢复的墙钟预算（毫秒），用尽时以
		 * `RUNTIME_RECOVERY_TIMEOUT` 收敛为失败。默认 5 分钟，由部署配置。
		 */
		readonly recoveryBudgetMs?: number;
	} = {},
): ConversationDispatchUseCaseV1 {
	const leaseDurationMs = options.leaseDurationMs ?? 30_000;
	const retryDelayMs = options.retryDelayMs ?? 1_000;
	const maxRecoveryAttempts = options.maxRecoveryAttempts ?? 120;
	const recoveryBudgetMs = options.recoveryBudgetMs ?? 300_000;
	if (
		!Number.isSafeInteger(leaseDurationMs) ||
		leaseDurationMs < 3 ||
		leaseDurationMs > 300_000 ||
		!Number.isSafeInteger(retryDelayMs) ||
		retryDelayMs < 0 ||
		retryDelayMs > 86_400_000 ||
		!Number.isSafeInteger(maxRecoveryAttempts) ||
		maxRecoveryAttempts < 1 ||
		maxRecoveryAttempts > 1_000_000 ||
		!Number.isSafeInteger(recoveryBudgetMs) ||
		recoveryBudgetMs < 1 ||
		recoveryBudgetMs > 86_400_000
	) {
		throw new ConversationDispatchError("invalid_input");
	}
	// 元数据恢复仍按认领次数；接受结果不确定的恢复按 Execution 进入 unknown 以来的墙钟时间
	// （#3373，Runtime HLD §7.3）。
	const recoveryExhausted = (claim: ConversationDispatchClaimV1) =>
		claim.metadataRecovery !== undefined
			? claim.attemptCount !== undefined &&
				claim.attemptCount >= maxRecoveryAttempts
			: claim.executionStatus === "unknown" &&
				claim.recoveryElapsedMs !== undefined &&
				claim.recoveryElapsedMs >= recoveryBudgetMs &&
				(isRuntimeEventOperation(claim.operation) ||
					claim.operation === "conversation.turn.stop.v1");
	/**
	 * #3375：补充指令无法进入原回复时转入排队（工程 Spec §12.5）。Store 在同一 Conversation 锁事务
	 * 内完成转换并终结本次补充指令；未装配转换时沿用原规则标记“原回复已结束”。
	 */
	async function queueSupplement(
		claim: ConversationDispatchClaimV1,
	): Promise<ConversationDispatchDecisionV1> {
		if (!dependencies.store.queueSupplement)
			return reject(
				dependencies.store,
				claim,
				"ORIGINAL_RESPONSE_ALREADY_FINISHED",
			);
		return (await dependencies.store.queueSupplement({ claim }))
			? { schemaVersion: 1, outcome: "rejected" }
			: { schemaVersion: 1, outcome: "stale" };
	}
	/**
	 * #3373：Runtime 已核实本次 Turn 在原生提交点之前未提交。2 分钟内最多重提 3 次：
	 * Execution 退回投递前状态，下一次认领重新授权、提升 fence 并签发新的 Grant；
	 * 次数或窗口用尽后按阶段明确失败（Runtime HLD §7.3）。
	 */
	async function settleUnsubmittedTurn(
		claim: ConversationDispatchClaimV1,
		hostSessionRef: string,
		reason: ConversationRuntimeTurnNotSubmittedReasonV1,
	): Promise<ConversationDispatchDecisionV1> {
		const previous = claim.notSubmittedResubmissions;
		const resubmissions = previous?.count ?? 0;
		if (
			resubmissions < notSubmittedResubmitLimit &&
			(previous === undefined ||
				previous.elapsedMs < notSubmittedResubmitWindowMs) &&
			dependencies.store.releaseUnsentDispatch
		) {
			try {
				return (await dependencies.store.releaseUnsentDispatch({
					claim,
					// 退避给暂时不可达的依赖留出恢复时间，总时长仍在窗口之内；不超过 Store 接受的
					// 最大延迟（部署配置的重试间隔可达 24 小时）。
					retryDelayMs: Math.min(retryDelayMs * 3 ** resubmissions, 86_400_000),
					errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
					hostSessionRef,
				}))
					? {
							schemaVersion: 1,
							outcome: "retry",
							retryScheduled: true,
							errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
						}
					: { schemaVersion: 1, outcome: "stale" };
			} catch {
				return { schemaVersion: 1, outcome: "retry", retryScheduled: false };
			}
		}
		return reject(
			dependencies.store,
			claim,
			reason === "file_input_unavailable"
				? "RUNTIME_FILE_INPUT_UNAVAILABLE"
				: "RUNTIME_SESSION_PREPARATION_FAILED",
		);
	}
	// An original-operation refusal is authoritative for this native Execution. A pending
	// Stop can atomically cancel it using the existing unaccepted-operation transaction.
	async function settleUnsubmittedCommand(
		claim: ConversationDispatchClaimV1,
		failure: ConversationRuntimeHostError,
	): Promise<ConversationDispatchDecisionV1> {
		if (claim.stopPending) {
			return (await dependencies.store.cancelUnaccepted({ claim }))
				? { schemaVersion: 1, outcome: "already_completed" }
				: { schemaVersion: 1, outcome: "stale" };
		}
		return reject(dependencies.store, claim, failure.code);
	}
	async function persistRuntimeEvents(
		claim: ConversationDispatchClaimV1,
		authority: ConversationDispatchAuthorityV1,
		hostSessionRef: string,
		responseStatus: ConversationRuntimeStatusV1,
	): Promise<ConversationDispatchDecisionV1> {
		const responseFinalStatus =
			responseStatus === "completed" ||
			responseStatus === "failed" ||
			responseStatus === "cancelled"
				? responseStatus
				: undefined;
		let finalStatus = responseFinalStatus;
		// Host-confirmed terminal status for a Turn that finished while its
		// events were still being drained (#1554); it guards later transitions
		// exactly like a terminal status response does.
		let confirmedFinalStatus: typeof responseFinalStatus;
		// The Host refused renewing the business authority. That alone is
		// ambiguous (finished, stopped, revoked or fenced); the drain loop
		// resolves it before persisting the next event.
		let renewalRefused = false;
		let terminalEventSeen =
			claim.runtimeTerminalEventSeen === true ||
			claim.metadataRecovery !== undefined;
		// A terminal event may have committed even if persistence lost its response.
		let terminalCommitPossible =
			executionTerminal(claim.executionStatus) ||
			responseFinalStatus !== undefined;
		const eventRequest: ConversationRuntimeEventRequestV1 = {
			schemaVersion: 1,
			requestId: claim.metadataRecovery?.id ?? claim.requestId,
			traceId: claim.traceId,
			agentId: claim.agentId,
			actorId: claim.actorId,
			channelId: claim.channelId,
			conversationId: claim.conversationId,
			executionId: claim.executionId,
			turnId: claim.turnId,
			sessionGeneration: claim.sessionGeneration,
			deliveryFence: claim.executionDeliveryFence,
			hostSessionRef: hostSessionRef,
			...(claim.runtimeCursor ? { afterCursor: claim.runtimeCursor } : {}),
			runtimeGrant: authority.runtimeGrant,
		};
		// A pending stop drains under control authority and only renews its Store lease.
		// Business renewal refusals are resolved below rather than failing the Turn.
		const renewBusinessAuthority =
			!claim.metadataRecovery &&
			!claim.stopPending &&
			!authority.controlOnly &&
			dependencies.runtimeHost.renewAuthorization
				? async (signal: AbortSignal) => {
						if (terminalCommitPossible || renewalRefused) return;
						try {
							await dependencies.runtimeHost.renewAuthorization?.(
								eventRequest,
								signal,
							);
						} catch (error) {
							if (
								error instanceof ConversationRuntimeHostError &&
								error.code === "RUNTIME_CANDIDATE_RENEWAL_REVOKED"
							) {
								// Scope expiry only denies business renewal. Original status must
								// prove a terminal outcome before the control drain can begin.
								renewalRefused = true;
								return;
							}
							// The Host renews only a running Turn. A Turn that finished
							// before its events were read is drained in this same claim
							// once the Host confirms the finish (Spec §9.3).
							if (
								!isRuntimeEventOperation(claim.operation) ||
								!dependencies.runtimeHost.recoverOriginalStatus ||
								!(error instanceof ConversationRuntimeHostError) ||
								error.code !== "RUNTIME_GRANT_INVALID"
							)
								throw error;
							renewalRefused = true;
						}
					}
				: undefined;
		const eventHeartbeat = heartbeat(
			dependencies.store,
			claim,
			leaseDurationMs,
			renewBusinessAuthority,
		);
		let archiveTimer: ReturnType<typeof setTimeout> | undefined;
		const archiveDeadline = new AbortController();
		const archiveSignal = AbortSignal.any([
			eventHeartbeat.signal,
			archiveDeadline.signal,
		]);
		let archiveManaged = false;
		let lastAcknowledgedCursor: string | undefined;
		let lastAcknowledgedTarget: ConversationArchiveTargetProofV1 | undefined;
		let targetUnavailable: boolean | undefined;
		const archiveEligible = () =>
			!claim.metadataRecovery &&
			isTurnOperation(claim.operation) &&
			terminalCommitPossible;
		const archiveCheckpoint = async (
			complete = false,
			pendingCursor?: string,
			eventTarget?: ConversationArchiveTargetProofV1,
		) => {
			if (!archiveEligible() || !dependencies.store.archiveOriginalTurn)
				return undefined;
			const started = performance.now();
			const archiveTarget = eventTarget ?? lastAcknowledgedTarget;
			const result = await dependencies.store.archiveOriginalTurn({
				claim,
				budgetMs: recoveryBudgetMs,
				...(archiveTarget ? { archiveTarget } : {}),
				...(targetUnavailable !== undefined ? { targetUnavailable } : {}),
				...(lastAcknowledgedCursor
					? { acknowledgedCursor: lastAcknowledgedCursor }
					: {}),
				...(pendingCursor ? { pendingCursor } : {}),
				...(complete ? { complete: true as const } : {}),
			});
			if (result?.status === "ineligible") return undefined;
			archiveManaged = true;
			// Conservatively include the checkpoint round trip; a returned budget
			// must never start a new Runtime read after the original DB cutoff.
			const bounded = result
				? {
						...result,
						remainingMs: Math.max(
							0,
							result.remainingMs - Math.ceil(performance.now() - started),
						),
					}
				: result;
			if (bounded?.status === "pending" && !archiveTimer) {
				if (bounded.remainingMs <= 0) archiveDeadline.abort();
				else {
					archiveTimer = setTimeout(
						() => archiveDeadline.abort(),
						bounded.remainingMs,
					);
					archiveTimer.unref?.();
				}
			}
			return bounded;
		};
		async function settleArchiveFailure(
			errorCode: string,
		): Promise<ConversationDispatchDecisionV1> {
			const archive = await archiveCheckpoint();
			if (!archive) return { schemaVersion: 1, outcome: "stale" };
			if (archive.status === "unavailable")
				return { schemaVersion: 1, outcome: "rejected" };
			if (archive.status === "complete")
				return { schemaVersion: 1, outcome: "accepted" };
			// Keep the same lease-bound archive pending until its fixed deadline. The
			// next claim settles the round under the archive transaction and audit.
			return retry(
				dependencies.store,
				claim,
				archive.remainingMs,
				errorCode,
				"retry",
				{},
			);
		}
		// #4038: a Host that reports the original Turn as unknown (for example a
		// Runtime-held Execution) may never end its event stream. The drain then
		// keeps its lease, so the #3373 budget is never checked again. Stop
		// reading once the budget is spent; the re-claim settles the Execution.
		// The budget starts with the status response or with a persisted unknown
		// status event, whichever comes first.
		const recoveryDeadline =
			!claim.metadataRecovery && isRuntimeEventOperation(claim.operation)
				? new AbortController()
				: undefined;
		let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
		const armRecoveryDeadline = (elapsedMs: number) => {
			if (!recoveryDeadline || recoveryTimer) return;
			recoveryTimer = setTimeout(
				() => recoveryDeadline.abort(),
				Math.max(0, recoveryBudgetMs - elapsedMs),
			);
			recoveryTimer.unref?.();
		};
		if (responseStatus === "unknown")
			armRecoveryDeadline(
				claim.executionStatus === "unknown"
					? (claim.recoveryElapsedMs ?? 0)
					: 0,
			);
		// Positive Host proof that the original Turn finished. It is persisted
		// under the live lease like a terminal status response, so the Worker
		// continues the drain with the control-purpose recovery Grant.
		const confirmFinished = async (): Promise<"drain" | "interrupted"> => {
			const recover = dependencies.runtimeHost.recoverOriginalStatus;
			if (!recover) return "interrupted";
			let status: ConversationRuntimeStatusResponseV2;
			try {
				status = parseRuntimeStatusResponse(
					await recover(
						{
							schemaVersion: 2,
							requestId: claim.requestId,
							traceId: claim.traceId,
							agentId: claim.agentId,
							actorId: claim.actorId,
							channelId: claim.channelId,
							conversationId: claim.conversationId,
							executionId: claim.executionId,
							turnId: claim.turnId,
							sessionGeneration: claim.sessionGeneration,
							deliveryFence: claim.executionDeliveryFence,
							hostSessionRef,
							runtimeGrant: authority.runtimeGrant,
						},
						archiveSignal,
					),
					{ ...claim, hostSessionRef },
				);
			} catch (error) {
				if (
					isNativeCommandRefusal(error) &&
					claim.operation === "conversation.native-capability.invoke.v2"
				)
					throw error;
				return "interrupted";
			}
			if (
				status.outcome !== "found" ||
				(status.status !== "completed" &&
					status.status !== "failed" &&
					status.status !== "cancelled")
			)
				return "interrupted";
			const transition = acceptedTransition(status.status);
			try {
				if (
					!transition ||
					!(await dependencies.store.recordRuntimeResponse({
						claim,
						hostSessionRef,
						...(isRuntimeEventOperation(claim.operation)
							? { originalOperationAccepted: true as const }
							: {}),
						transition,
					}))
				)
					return "interrupted";
			} catch {
				return "interrupted";
			}
			confirmedFinalStatus = status.status;
			finalStatus = status.status;
			terminalCommitPossible = true;
			return "drain";
		};
		// An authorization renewal can fail after the lease was renewed, notably
		// when stop changes the stream to control-only recovery. The Store must
		// recheck ownership before releasing it; heartbeat failure alone is not
		// evidence that another Worker owns the lease.
		const retryInterruptedDrain = () =>
			retry(
				dependencies.store,
				claim,
				retryDelayMs,
				"RUNTIME_HEARTBEAT_INTERRUPTED",
				"retry",
				{},
			);
		// Host acknowledgement is cumulative, so one ACK of the last committed
		// cursor confirms every earlier event (#1525). Batch it, except for facts
		// the Runtime waits on before continuing, and stay far below the Host's
		// bound on delivered but unacknowledged cursors.
		let unacknowledgedCursor: string | undefined;
		let persistedCursor = claim.runtimeCursor;
		let unacknowledgedEvents = 0;
		const acknowledgeArchiveCursor = async (confirmedCursor: string) => {
			let archiveTarget: ConversationArchiveTargetProofV1 | undefined;
			await dependencies.runtimeHost.acknowledge?.(
				{ ...eventRequest, confirmedCursor },
				archiveSignal,
				claim.archiveRecovery
					? (proof) => {
							archiveTarget = proof;
						}
					: undefined,
			);
			if (claim.archiveRecovery && !archiveTarget)
				throw new ConversationRuntimeHostError("RUNTIME_FENCE_STALE", true);
			lastAcknowledgedCursor = confirmedCursor;
			lastAcknowledgedTarget = archiveTarget;
		};
		const acknowledgeCommitted = async () => {
			if (!unacknowledgedCursor || !dependencies.runtimeHost.acknowledge)
				return;
			const confirmedCursor = unacknowledgedCursor;
			unacknowledgedCursor = undefined;
			unacknowledgedEvents = 0;
			await acknowledgeArchiveCursor(confirmedCursor);
			const checkpoint = await archiveCheckpoint();
			if (claim.archiveRecovery && !checkpoint)
				throw new ConversationRuntimeHostError("AUTHORIZATION_REVOKED", true);
		};
		try {
			if (isNativeTerminalControlDrain(claim)) {
				const recover = dependencies.runtimeHost.recoverOriginalStatus;
				// The committed event/cursor belongs to the original operation.
				// Prove its terminal result on the same Host before sending any ACK.
				if (!recover || !dependencies.runtimeHost.acknowledge)
					return retryInterruptedDrain();
				const verified = parseRuntimeStatusResponse(
					await recover({ ...eventRequest, schemaVersion: 2 }, archiveSignal),
					claim,
				);
				if (
					verified.outcome !== "found" ||
					verified.operationOutcome === "busy" ||
					verified.status !== claim.executionStatus
				)
					return retryInterruptedDrain();
			}
			const initialArchive = await archiveCheckpoint();
			if (archiveManaged) {
				if (!initialArchive) return { schemaVersion: 1, outcome: "stale" };
				if (initialArchive.status === "unavailable")
					return { schemaVersion: 1, outcome: "rejected" };
				if (initialArchive.status === "complete")
					return { schemaVersion: 1, outcome: "accepted" };
				if (initialArchive.remainingMs <= 0)
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"RUNTIME_STREAM_INCOMPLETE",
						"retry",
						{},
					);
			}
			// HLD §8.2.1: source-unconfirmed rows fix their budget before any original-target I/O.
			// Only a positive original status response can unlock the existing event/ACK path.
			if (initialArchive?.terminalSourceVerified === false) {
				const recover = dependencies.runtimeHost.recoverOriginalStatus;
				if (!recover)
					throw new ConversationRuntimeHostError(
						"RUNTIME_ACCEPTANCE_UNKNOWN",
						true,
					);
				const status = parseRuntimeStatusResponse(
					await recover(
						{
							...eventRequest,
							schemaVersion: 2,
						},
						archiveSignal,
					),
					claim,
				);
				targetUnavailable = false;
				if (
					status.outcome !== "found" ||
					status.operationOutcome === "busy" ||
					status.status !== claim.executionStatus
				)
					throw new ConversationRuntimeHostError(
						"RUNTIME_ACCEPTANCE_UNKNOWN",
						true,
					);
				if (
					!(await dependencies.store.recordRuntimeResponse({
						claim,
						hostSessionRef,
						transition: { executionStatus: claim.executionStatus },
					}))
				)
					return { schemaVersion: 1, outcome: "stale" };
				const verified = await archiveCheckpoint();
				if (!verified) return { schemaVersion: 1, outcome: "stale" };
				if (verified.status === "unavailable")
					return { schemaVersion: 1, outcome: "rejected" };
				if (verified.status === "complete")
					return { schemaVersion: 1, outcome: "accepted" };
			}
			// Cold startup can consume the submit grant before the first drain heartbeat.
			// Renew the original running execution before its first event read.
			try {
				if (
					claim.executionStatus === "processing" ||
					claim.executionStatus === "unknown" ||
					(isRuntimeEventOperation(claim.operation) &&
						responseStatus === "running")
				)
					await renewBusinessAuthority?.(archiveSignal);
			} catch (error) {
				// Business authority is no longer current, for example after a
				// stop or revocation: the drain continues under its control Grant.
				// Any other failure is like a failed heartbeat renewal; it never
				// fails the Turn, and the same outbox item re-claims the drain.
				if (
					!(error instanceof ConversationRuntimeHostError) ||
					error.code !== "AUTHORIZATION_REVOKED"
				)
					return retryInterruptedDrain();
			}
			if (
				renewalRefused &&
				!terminalCommitPossible &&
				(await confirmFinished()) === "interrupted"
			)
				return retryInterruptedDrain();
			// Recover a committed event whose acknowledgement was lost, including
			// the last metadata event when the remaining stream is empty.
			if (claim.runtimeCursor && dependencies.runtimeHost.acknowledge) {
				await acknowledgeArchiveCursor(claim.runtimeCursor);
				if (archiveManaged) {
					const checkpoint = await archiveCheckpoint();
					if (claim.archiveRecovery && !checkpoint)
						return { schemaVersion: 1, outcome: "stale" };
				}
			}
			const dispatchLease = {
				schemaVersion: 1 as const,
				itemId: claim.itemId,
				leaseOwner: claim.leaseOwner,
				deliveryFence: claim.deliveryFence,
			};
			let eventTarget: ConversationArchiveTargetProofV1 | undefined;
			const eventCommand = (
				runtimeEvent: ReturnType<typeof parseRuntimeEvent>,
				event: ReturnType<typeof normalizedEvent>,
				transition: ReturnType<typeof transitionFromEvent>,
				eventFinalStatus: ReturnType<typeof terminalStatus>,
			) => ({
				schemaVersion: 1 as const,
				conversationId: claim.conversationId,
				executionId: claim.executionId,
				sessionGeneration: claim.sessionGeneration,
				deliveryFence: claim.executionDeliveryFence,
				adapterEventKey: runtimeEvent.adapterEventKey,
				runtimeCursor: runtimeEvent.cursor,
				occurredAt: runtimeEvent.occurredAt,
				event,
				// The transaction checks the original persisted attempt and outcome.
				...(terminalEventSeen ? { operationMetadataOnly: true as const } : {}),
				...(!claim.archiveRecovery &&
				transition &&
				(!(responseFinalStatus ?? confirmedFinalStatus) ||
					terminalEventSeen ||
					eventFinalStatus)
					? { transition }
					: {}),
				dispatchLease: {
					...dispatchLease,
					...(eventTarget ? { archiveTarget: eventTarget } : {}),
				},
			});
			// #3378：连续的正文与思考增量在一个事务内持久化，避免每个事件一次往返。批次在
			// 遇到其他事件、达到上限、空闲 50 ms 或流结束时提交；提交后才确认游标。
			const batching = dependencies.events.persistBatch !== undefined;
			const buffered: ReturnType<typeof eventCommand>[] = [];
			// #3443：Host 在读取前提交缓冲时，不再按空闲计时提交，避免提交与进行中的读取并发、
			// 改变读取发送前复核的 fenced state。
			let hostCommitsBeforeRead = false;
			let staleBeforeRead = false;
			// 提交按顺序串行，读取前回调与消费方的提交不会交错。
			let flushing: Promise<unknown> = Promise.resolve();
			const flushBuffered = (): Promise<"stale" | undefined> => {
				const run = flushing.then(flushBufferedNow);
				flushing = run.catch(() => undefined);
				return run;
			};
			const beforeRead = async () => {
				hostCommitsBeforeRead = true;
				if ((await flushBuffered()) === "stale") {
					staleBeforeRead = true;
					throw new ConversationRuntimeHostError(
						"EVENT_PERSISTENCE_UNAVAILABLE",
						true,
					);
				}
			};
			const flushBufferedNow = async (): Promise<"stale" | undefined> => {
				if (buffered.length === 0) return undefined;
				const commands = buffered.splice(0);
				let decisions: readonly ConversationEventDecisionV1[];
				try {
					const result = await dependencies.events.persistBatch?.(commands);
					if (!result) throw new Error("unavailable");
					decisions = result;
				} catch {
					throw new ConversationRuntimeHostError(
						"EVENT_PERSISTENCE_UNAVAILABLE",
						true,
					);
				}
				if (
					decisions.length !== commands.length ||
					decisions.some((decision) => decision.outcome === "stale")
				)
					return "stale";
				unacknowledgedCursor = commands.at(-1)?.runtimeCursor;
				persistedCursor = unacknowledgedCursor ?? persistedCursor;
				unacknowledgedEvents += commands.length;
				if (unacknowledgedEvents >= acknowledgementBatchSize)
					await acknowledgeCommitted();
				return undefined;
			};
			const iterator = dependencies.runtimeHost
				.events(
					eventRequest,
					recoveryDeadline
						? AbortSignal.any([archiveSignal, recoveryDeadline.signal])
						: archiveSignal,
					{
						...(batching ? { beforeRead } : {}),
						...(claim.archiveRecovery
							? {
									archiveTarget: (proof: ConversationArchiveTargetProofV1) => {
										eventTarget = proof;
									},
								}
							: {}),
					},
				)
				[Symbol.asyncIterator]();
			let pending: Promise<IteratorResult<unknown>> | undefined;
			try {
				while (true) {
					if (!pending) {
						eventTarget = undefined;
						pending = iterator.next();
					}
					let step: IteratorResult<unknown> | "idle";
					try {
						step =
							buffered.length === 0 || hostCommitsBeforeRead
								? await pending
								: await new Promise<IteratorResult<unknown> | "idle">(
										(resolve, reject) => {
											const timer = setTimeout(
												() => resolve("idle"),
												bufferedEventIdleMs,
											);
											pending?.then(
												(value) => {
													clearTimeout(timer);
													resolve(value);
												},
												(error: unknown) => {
													clearTimeout(timer);
													reject(error);
												},
											);
										},
									);
					} catch (error) {
						// 流中断前已读到的增量照常提交，恢复时从已提交游标继续。提交失败或已失去
						// 租约时以提交结果为准，不用流错误掩盖。
						pending = undefined;
						if (staleBeforeRead || (await flushBuffered()) === "stale")
							return { schemaVersion: 1, outcome: "stale" };
						throw error;
					}
					if (step === "idle") {
						if ((await flushBuffered()) === "stale")
							return { schemaVersion: 1, outcome: "stale" };
						continue;
					}
					pending = undefined;
					if (step.done) break;
					if (claim.archiveRecovery && !eventTarget)
						throw new ConversationRuntimeHostError("RUNTIME_FENCE_STALE", true);
					const skillEvidence = RuntimeSkillEvidenceEventV1Schema.safeParse(
						step.value,
					);
					if (skillEvidence.success) {
						const evidence = skillEvidence.data;
						const skill = claim.nativeCapability;
						if (
							evidence.executionId !== claim.executionId ||
							skill?.capabilityKind !== "skill" ||
							evidence.payload.capabilityId !== skill.capabilityId ||
							evidence.payload.directoryRevision !== skill.directoryRevision ||
							evidence.payload.version !== skill.capabilitySourceVersion ||
							evidence.payload.parametersDigest !== skill.parametersDigest ||
							terminalEventSeen ||
							!dependencies.events.persistSkillEvidence
						)
							throw new ConversationRuntimeHostError(
								"RUNTIME_EVENT_INVALID",
								true,
							);
						if ((await flushBuffered()) === "stale")
							return { schemaVersion: 1, outcome: "stale" };
						if (
							renewalRefused &&
							!terminalCommitPossible &&
							(await confirmFinished()) === "interrupted"
						)
							return retryInterruptedDrain();
						const persisted = await dependencies.events
							.persistSkillEvidence({
								event: evidence,
								hostSessionRef,
								agentId: authority.agentId,
								actorId: authority.actorId,
								authorizationRevision: authority.authorizationRevision,
								conversationId: claim.conversationId,
								sessionGeneration: claim.sessionGeneration,
								executionDeliveryFence: claim.executionDeliveryFence,
								previousCursor: persistedCursor,
								dispatchLease: {
									...dispatchLease,
									...(eventTarget ? { archiveTarget: eventTarget } : {}),
								},
							})
							.catch(() => {
								throw new ConversationRuntimeHostError(
									"EVENT_PERSISTENCE_UNAVAILABLE",
									true,
								);
							});
						if (persisted === "stale")
							return { schemaVersion: 1, outcome: "stale" };
						persistedCursor = unacknowledgedCursor = evidence.cursor;
						await acknowledgeCommitted();
						continue;
					}
					const runtimeEvent = parseRuntimeEvent(step.value, claim);
					const event = normalizedEvent(runtimeEvent);
					const transition = transitionFromEvent(event);
					const eventFinalStatus = terminalStatus(event);
					if (batching && !(renewalRefused && !terminalCommitPossible)) {
						const command = eventCommand(
							runtimeEvent,
							event,
							transition,
							eventFinalStatus,
						);
						if (isBatchableConversationEventV1(command)) {
							buffered.push(command);
							if (
								buffered.length >= conversationEventBatchLimitV1 &&
								(await flushBuffered()) === "stale"
							)
								return { schemaVersion: 1, outcome: "stale" };
							continue;
						}
					}
					// 其他事件改变执行状态或操作历史，先提交此前的增量以保持顺序。
					if ((await flushBuffered()) === "stale")
						return { schemaVersion: 1, outcome: "stale" };
					if (
						renewalRefused &&
						!terminalCommitPossible &&
						!eventFinalStatus &&
						(await confirmFinished()) === "interrupted"
					)
						return retryInterruptedDrain();
					const connectionMetadata =
						event.type === "execution.operation" &&
						event.fact.kind === "tool" &&
						event.fact.connection !== undefined &&
						["completed", "failed", "unknown"].includes(event.fact.phase);
					if (
						(terminalEventSeen && !connectionMetadata) ||
						(finalStatus &&
							eventFinalStatus &&
							eventFinalStatus !== finalStatus)
					) {
						if (claim.archiveRecovery)
							return settleArchiveFailure("RUNTIME_EVENT_CONFLICT");
						const finished = await dependencies.store.finish({
							claim,
							status: "failed",
							transition: {},
							errorCode: "RUNTIME_EVENT_CONFLICT",
						});
						return finished
							? { schemaVersion: 1, outcome: "rejected" }
							: { schemaVersion: 1, outcome: "stale" };
					}
					if (eventFinalStatus) terminalCommitPossible = true;
					if (connectionMetadata && archiveEligible()) {
						const obligation = await archiveCheckpoint(
							false,
							runtimeEvent.cursor,
							eventTarget,
						);
						if (archiveManaged && !obligation)
							return { schemaVersion: 1, outcome: "stale" };
						if (obligation?.status === "unavailable")
							return { schemaVersion: 1, outcome: "rejected" };
					}
					let persisted: ConversationEventDecisionV1;
					try {
						persisted = await dependencies.events.persist(
							eventCommand(runtimeEvent, event, transition, eventFinalStatus),
						);
					} catch {
						throw new ConversationRuntimeHostError(
							"EVENT_PERSISTENCE_UNAVAILABLE",
							true,
						);
					}
					if (persisted.outcome === "stale") {
						return { schemaVersion: 1, outcome: "stale" };
					}
					if (eventFinalStatus) {
						terminalEventSeen = true;
						finalStatus = eventFinalStatus;
					}
					if (
						transition?.executionStatus === "unknown" &&
						!terminalCommitPossible
					)
						armRecoveryDeadline(0);
					persistedCursor = unacknowledgedCursor = runtimeEvent.cursor;
					unacknowledgedEvents++;
					if (
						acknowledgeNow(event) ||
						unacknowledgedEvents >= acknowledgementBatchSize
					)
						await acknowledgeCommitted();
				}
				if ((await flushBuffered()) === "stale")
					return { schemaVersion: 1, outcome: "stale" };
			} finally {
				// 提前结束时关闭 Host 事件流。仍有未完成的读取时，生成器的 return 会排在它之后，
				// 不等待它；随后停止心跳会中止该读取。
				if (pending) {
					pending.catch(() => undefined);
					void Promise.resolve(iterator.return?.()).catch(() => undefined);
				} else await iterator.return?.()?.catch?.(() => undefined);
			}
			await acknowledgeCommitted();
		} catch (error) {
			const current = await eventHeartbeat.stop();
			if (
				current &&
				!claim.metadataRecovery &&
				claim.operation === "conversation.native-capability.invoke.v2" &&
				isNativeCommandRefusal(error)
			)
				return settleUnsubmittedCommand(claim, error);
			if (
				error instanceof ConversationRuntimeHostError &&
				error.code === "RUNTIME_WORKLOAD_UNAVAILABLE"
			)
				targetUnavailable = true;
			if (archiveManaged && current) {
				const archive = await archiveCheckpoint();
				if (!archive) return { schemaVersion: 1, outcome: "stale" };
				if (archive.status === "unavailable")
					return { schemaVersion: 1, outcome: "rejected" };
				if (archive.status === "complete")
					return { schemaVersion: 1, outcome: "accepted" };
			}
			// An unresolved refusal keeps today's recovery path; it never turns
			// an expired business read into a failed Turn.
			if (!current || (renewalRefused && !terminalCommitPossible))
				return retryInterruptedDrain();
			// The re-claim measures the budget again and closes the Execution.
			if (recoveryDeadline?.signal.aborted && !terminalCommitPossible)
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"RUNTIME_ACCEPTANCE_UNKNOWN",
					"unknown",
					{},
				);
			const failure = runtimeFailure(error);
			if (
				claim.archiveRecovery &&
				!failure.retryable &&
				failure.code !== "RUNTIME_GRANT_INVALID"
			)
				return settleArchiveFailure(failure.code);

			// A refused event read/ACK does not prove the accepted Turn failed.
			// Re-claim with fresh authority and resume only its committed cursor.
			return failure.retryable || failure.code === "RUNTIME_GRANT_INVALID"
				? retry(
						dependencies.store,
						claim,
						retryDelayMs,
						failure.code,
						"retry",
						terminalCommitPossible ? {} : retryTransition(claim),
					)
				: reject(
						dependencies.store,
						claim,
						failure.code,
						terminalCommitPossible ? {} : rejectedTransition(claim),
					);
		} finally {
			clearTimeout(recoveryTimer);
			clearTimeout(archiveTimer);
			await eventHeartbeat.stop();
		}
		if (archiveSignal.aborted || (renewalRefused && !terminalCommitPossible)) {
			return retryInterruptedDrain();
		}
		if (!finalStatus) {
			return retry(
				dependencies.store,
				claim,
				retryDelayMs,
				"RUNTIME_STREAM_INCOMPLETE",
				"retry",
			);
		}
		// A status response proves the Runtime finished, not that its journal was
		// drained. Close the item only after the terminal event itself persisted;
		// otherwise resume from the committed cursor (#1524).
		if (!terminalEventSeen) {
			return retry(
				dependencies.store,
				claim,
				retryDelayMs,
				"RUNTIME_STREAM_INCOMPLETE",
				"retry",
				{},
			);
		}
		if (archiveManaged) {
			const archive = await archiveCheckpoint(true);
			return archive?.status === "complete"
				? { schemaVersion: 1, outcome: "accepted" }
				: archive?.status === "unavailable"
					? { schemaVersion: 1, outcome: "rejected" }
					: { schemaVersion: 1, outcome: "stale" };
		}
		const finished = await dependencies.store.finish({
			claim,
			status: "succeeded",
			// The terminal response or event already committed the business state.
			// A later Execution may now own the Conversation's active status.
			transition: {},
		});
		return finished
			? { schemaVersion: 1, outcome: "accepted" }
			: { schemaVersion: 1, outcome: "stale" };
	}
	async function resumeArchive(
		claim: ConversationDispatchClaimV1,
	): Promise<ConversationDispatchDecisionV1> {
		const preflight = claim.archiveRecovery?.preflightFence !== undefined;
		const settle = dependencies.store.settleArchiveRecoveryProof?.bind(
			dependencies.store,
		);
		const archive = dependencies.store.archiveOriginalTurn?.bind(
			dependencies.store,
		);
		const recover = dependencies.runtimeHost.recoverOriginalStatus;
		let authority: ConversationDispatchAuthorityV1 | undefined;
		let verified = false;
		let archiveTarget: ConversationArchiveTargetProofV1 | undefined;
		try {
			const decision = await dependencies.authorization.authorize({
				claim,
				schemaVersion: 1,
				operation: claim.operation,
				agentId: claim.agentId,
				actorId: claim.actorId,
				channelId: claim.channelId,
				conversationId: claim.conversationId,
				executionId: claim.executionId,
				turnId: claim.turnId,
				sessionGeneration: claim.sessionGeneration,
				authorizationRevision: claim.authorizationRevision,
				traceId: claim.traceId,
			});
			if (decision.outcome === "allowed")
				authority = parseAuthority(decision.authority, claim);
			if (
				preflight &&
				authority?.controlOnly &&
				recover &&
				claim.hostSessionRef
			) {
				const response = parseRuntimeStatusResponse(
					await recover(
						{
							schemaVersion: 2,
							requestId: claim.requestId,
							traceId: claim.traceId,
							agentId: claim.agentId,
							actorId: claim.actorId,
							channelId: claim.channelId,
							conversationId: claim.conversationId,
							executionId: claim.executionId,
							turnId: claim.turnId,
							sessionGeneration: claim.sessionGeneration,
							deliveryFence: claim.executionDeliveryFence,
							hostSessionRef: claim.hostSessionRef,
							runtimeGrant: authority.runtimeGrant,
						},
						AbortSignal.timeout(leaseDurationMs),
						(proof) => {
							archiveTarget = proof;
						},
					),
					claim,
				);
				verified =
					response.outcome === "found" &&
					response.operationOutcome !== "busy" &&
					response.status === claim.executionStatus &&
					response.hostSessionRef === claim.hostSessionRef;
			}
		} catch {
			// The explicit request did not present a verified current original-operation proof.
		}
		if (preflight) {
			const reopened =
				settle &&
				(await settle({
					claim,
					budgetMs: recoveryBudgetMs,
					proof: verified && archiveTarget ? archiveTarget : "refused",
				}));
			return reopened
				? { schemaVersion: 1, outcome: "retry", retryScheduled: true }
				: { schemaVersion: 1, outcome: "rejected" };
		}
		if (
			authority?.controlOnly &&
			claim.hostSessionRef &&
			archive &&
			(claim.executionStatus === "completed" ||
				claim.executionStatus === "failed" ||
				claim.executionStatus === "cancelled")
		)
			return persistRuntimeEvents(
				claim,
				authority,
				claim.hostSessionRef,
				claim.executionStatus,
			);
		const current = await archive?.({ claim, budgetMs: recoveryBudgetMs });
		if (current?.status === "unavailable")
			return { schemaVersion: 1, outcome: "rejected" };
		if (current?.status === "complete")
			return { schemaVersion: 1, outcome: "accepted" };
		return retry(
			dependencies.store,
			claim,
			retryDelayMs,
			"AUTHORIZATION_UNAVAILABLE",
			"retry",
			{},
		);
	}

	return {
		async dispatch(commandInput) {
			const command = parseCommand(commandInput);
			let claimDecision: ConversationDispatchClaimDecisionV1;
			try {
				claimDecision = await dependencies.store.claim({
					...command,
					leaseDurationMs,
				});
			} catch {
				return { schemaVersion: 1, outcome: "retry", retryScheduled: false };
			}
			const claimResult = exactObject(claimDecision, ["outcome"], ["claim"]);
			if (claimResult.outcome !== "claimed") {
				if (claimResult.claim !== undefined) return unavailable();
				if (claimResult.outcome === "busy") {
					return { schemaVersion: 1, outcome: "busy", retryScheduled: false };
				}
				if (claimResult.outcome === "succeeded") {
					return { schemaVersion: 1, outcome: "already_completed" };
				}
				if (claimResult.outcome === "stale") {
					return { schemaVersion: 1, outcome: "stale" };
				}
				if (claimResult.outcome === "failed") {
					return { schemaVersion: 1, outcome: "rejected" };
				}
				return unavailable();
			}
			if (claimResult.claim === undefined) return unavailable();
			const claim = parseClaim(claimResult.claim);
			if (
				claim.itemId !== command.itemId ||
				claim.leaseOwner !== command.workerId
			) {
				return unavailable();
			}

			if (claim.archiveRecovery) return resumeArchive(claim);

			if (dependencies.personalRuntime) {
				const lease = heartbeat(dependencies.store, claim, leaseDurationMs);
				let outcome: Awaited<ReturnType<typeof dependencies.personalRuntime>>;
				try {
					outcome = await dependencies.personalRuntime(claim, lease.signal);
				} finally {
					await lease.stop();
				}
				if (outcome === "stale") return { schemaVersion: 1, outcome: "stale" };
				if (outcome === "unknown" && recoveryExhausted(claim))
					return reject(dependencies.store, claim, "RUNTIME_RECOVERY_TIMEOUT");
				if (outcome === "denied" || outcome === "failed")
					return reject(
						dependencies.store,
						claim,
						outcome === "denied"
							? "PERSONAL_RUNTIME_FORBIDDEN"
							: "PERSONAL_RUNTIME_EXECUTION_FAILED",
					);
				if (
					outcome === "unavailable" ||
					outcome === "unknown" ||
					outcome === "continuation_unknown" ||
					outcome === "result_unknown" ||
					outcome === "running"
				) {
					// A reserved continuation keeps its original outbox until its own send or result can be reconciled.
					const unknown =
						outcome === "unknown" ||
						outcome === "continuation_unknown" ||
						outcome === "result_unknown";
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						outcome === "result_unknown"
							? "PERSONAL_RUNTIME_RESULT_UNKNOWN"
							: unknown
								? "PERSONAL_RUNTIME_ACCEPTANCE_UNKNOWN"
								: outcome === "running"
									? "PERSONAL_RUNTIME_RUNNING"
									: "PERSONAL_RUNTIME_UNAVAILABLE",
						unknown ? "unknown" : "retry",
						outcome === "unavailable"
							? {}
							: {
									executionStatus: unknown ? "unknown" : "processing",
									conversationStatus: "active",
								},
					);
				}
				if (outcome === "completed" || outcome === "terminal") {
					const finished = await dependencies.store.finish({
						claim,
						status: "succeeded",
						transition: {},
					});
					return { schemaVersion: 1, outcome: finished ? "accepted" : "stale" };
				}
			}

			let authorityDecision: Awaited<
				ReturnType<ConversationDispatchAuthorizationPortV1["authorize"]>
			>;
			try {
				authorityDecision = await dependencies.authorization.authorize({
					claim,
					schemaVersion: 1,
					operation: claim.operation,
					agentId: claim.agentId,
					actorId: claim.actorId,
					channelId: claim.channelId,
					conversationId: claim.conversationId,
					executionId: claim.executionId,
					turnId: claim.turnId,
					sessionGeneration: claim.sessionGeneration,
					authorizationRevision: claim.authorizationRevision,
					traceId: claim.traceId,
				});
			} catch {
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"AUTHORIZATION_UNAVAILABLE",
					"retry",
					{},
				);
			}
			const authorization = exactObject(
				authorityDecision,
				["outcome"],
				["authority"],
			);
			if (authorization.outcome === "unavailable") {
				if (authorization.authority !== undefined) return unavailable();
				// 执行已终态、且从未被 Runtime 受理（没有 hostSessionRef）的 native capability
				// 没有可续读的事件，也不再需要授权：直接按已完成关闭，不再无限重试（#2919）。
				if (
					!claim.metadataRecovery &&
					claim.hostSessionRef === null &&
					executionTerminal(claim.executionStatus) &&
					isNativeCapabilityOperation(claim.operation)
				) {
					const finished = await dependencies.store.finish({
						claim,
						status: "succeeded",
						transition: {},
					});
					return finished
						? { schemaVersion: 1, outcome: "already_completed" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"AUTHORIZATION_UNAVAILABLE",
					"retry",
					{},
				);
			}
			// A stop on a submitted/waiting Turn may be authorized as a durable
			// control record (for example after Agent lifecycle stop/revocation),
			// rather than as an outright denied decision. The Runtime has never
			// accepted this Turn, so settle it locally before the generic
			// control-only recovery barrier turns it into an endless retry.
			if (
				authorization.outcome === "allowed" &&
				authorization.authority !== undefined &&
				typeof authorization.authority === "object" &&
				authorization.authority !== null &&
				"controlOnly" in authorization.authority &&
				authorization.authority.controlOnly === true &&
				claim.operation === "conversation.turn.stop.v1" &&
				claim.stopPending &&
				(claim.executionStatus === "submitted" ||
					claim.executionStatus === "waiting")
			) {
				const cancelled = await dependencies.store.cancelUnaccepted({
					claim,
				});
				return cancelled
					? { schemaVersion: 1, outcome: "already_completed" }
					: { schemaVersion: 1, outcome: "stale" };
			}
			if (authorization.outcome === "denied") {
				if (authorization.authority !== undefined) return unavailable();
				if (
					claim.operation === "conversation.turn.stop.v1" &&
					claim.stopPending &&
					(claim.executionStatus === "submitted" ||
						claim.executionStatus === "waiting")
				) {
					const cancelled = await dependencies.store.cancelUnaccepted({
						claim,
					});
					return cancelled
						? { schemaVersion: 1, outcome: "already_completed" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				if (
					!claim.metadataRecovery &&
					!claim.executorDrainPending &&
					recoveryExhausted(claim) &&
					(claim.operation === "conversation.turn.submit.v1" ||
						claim.operation === "conversation.turn.regenerate.v1" ||
						claim.operation === "conversation.turn.stop.v1" ||
						isNativeCapabilityOperation(claim.operation))
				) {
					const finished = await dependencies.store.finish({
						claim,
						status: "failed",
						transition: {
							executionStatus: "failed",
							conversationStatus: "ready",
						},
						errorCode: "RUNTIME_RECOVERY_TIMEOUT",
					});
					return finished
						? { schemaVersion: 1, outcome: "rejected" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				// 同上：已终态且从未被 Runtime 受理的 native capability 授权被拒时直接关闭（#2919）。
				if (
					!claim.metadataRecovery &&
					claim.hostSessionRef === null &&
					executionTerminal(claim.executionStatus) &&
					isNativeCapabilityOperation(claim.operation)
				) {
					const finished = await dependencies.store.finish({
						claim,
						status: "succeeded",
						transition: {},
					});
					return finished
						? { schemaVersion: 1, outcome: "already_completed" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				if (
					claim.executionStatus === "processing" ||
					claim.executionStatus === "unknown" ||
					executionTerminal(claim.executionStatus)
				)
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"AUTHORIZATION_REVOKED",
						"retry",
						{},
					);
				return reject(dependencies.store, claim, "AUTHORIZATION_REVOKED");
			}
			if (
				authorization.outcome !== "allowed" ||
				authorization.authority === undefined
			) {
				return unavailable();
			}
			const authority = parseAuthority(authorization.authority, claim);

			if (claim.operation === "conversation.browser.handoff.v1") {
				const executor = dependencies.browserHandoff;
				if (!executor || !claim.browserHandoff) {
					const finished = await dependencies.store.finish({
						claim,
						status: "failed",
						transition: {},
						errorCode: "BROWSER_HANDOFF_UNAVAILABLE",
					});
					return finished
						? { schemaVersion: 1, outcome: "rejected" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				const handoffHeartbeat = heartbeat(
					dependencies.store,
					claim,
					leaseDurationMs,
				);
				let outcome: Awaited<
					ReturnType<ConversationBrowserHandoffExecutorV1["invoke"]>
				>;
				try {
					outcome = await executor.invoke({
						claim,
						authority,
						signal: handoffHeartbeat.signal,
					});
				} catch {
					outcome = { outcome: "unknown" };
				} finally {
					await handoffHeartbeat.stop();
				}
				if (outcome.outcome === "accepted" || outcome.outcome === "replayed") {
					const finished = await dependencies.store.finish({
						claim,
						status: "succeeded",
						transition: {},
					});
					return finished
						? {
								schemaVersion: 1,
								outcome:
									outcome.outcome === "replayed"
										? "already_completed"
										: "accepted",
							}
						: { schemaVersion: 1, outcome: "stale" };
				}
				if (outcome.outcome === "unavailable") {
					const finished = await dependencies.store.finish({
						claim,
						status: "failed",
						transition: {},
						errorCode: "BROWSER_HANDOFF_UNAVAILABLE",
					});
					return finished
						? { schemaVersion: 1, outcome: "rejected" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"BROWSER_HANDOFF_ACCEPTANCE_UNKNOWN",
					"unknown",
					{},
				);
			}
			if (claim.generationIsolation) {
				const isolation = claim.generationIsolation;
				const hostSessionRef = claim.hostSessionRef;
				if (
					!hostSessionRef ||
					!dependencies.runtimeHost.cancelGeneration ||
					!dependencies.runtimeHost.drainGenerationEvents ||
					!dependencies.store.confirmGenerationIsolation
				)
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"GENERATION_ISOLATION_UNAVAILABLE",
						"retry",
						{},
					);
				const request: ConversationRuntimeEventRequestV1 = {
					schemaVersion: 1,
					requestId: claim.requestId,
					traceId: claim.traceId,
					agentId: claim.agentId,
					actorId: claim.actorId,
					channelId: claim.channelId,
					conversationId: claim.conversationId,
					executionId: claim.executionId,
					turnId: claim.turnId,
					sessionGeneration: claim.sessionGeneration,
					deliveryFence: claim.executionDeliveryFence,
					hostSessionRef,
					runtimeGrant: authority.runtimeGrant,
				};
				const isolationHeartbeat = heartbeat(
					dependencies.store,
					claim,
					leaseDurationMs,
				);
				try {
					const barrier = await dependencies.runtimeHost.cancelGeneration(
						request,
						isolationHeartbeat.signal,
					);
					if (
						!isConversationGenerationBarrierConfirmedV1({
							operationId: isolation.operationId,
							hostSessionRef,
							response: barrier,
						})
					)
						throw new ConversationRuntimeHostError(
							"GENERATION_BARRIER_UNCONFIRMED",
							true,
						);
					// A prior drain may have committed its last event before ACK delivery failed.
					if (claim.runtimeCursor)
						await dependencies.runtimeHost.acknowledge?.(
							{ ...request, confirmedCursor: claim.runtimeCursor },
							isolationHeartbeat.signal,
						);
					// The barrier closes all producers; archive its remaining original events before fencing the DB generation.
					let terminalEventSeen = claim.runtimeTerminalEventSeen === true;
					for await (const raw of dependencies.runtimeHost.drainGenerationEvents(
						request,
						isolationHeartbeat.signal,
					)) {
						const runtimeEvent = parseRuntimeEvent(raw, claim);
						const event = normalizedEvent(runtimeEvent);
						const transition = transitionFromEvent(event);
						const eventFinalStatus = terminalStatus(event);
						const connectionMetadata =
							event.type === "execution.operation" &&
							event.fact.kind === "tool" &&
							event.fact.connection !== undefined &&
							["completed", "failed", "unknown"].includes(event.fact.phase);
						if (terminalEventSeen && !connectionMetadata)
							throw new ConversationRuntimeHostError(
								"RUNTIME_EVENT_CONFLICT",
								true,
							);
						const persisted = await dependencies.events.persist({
							schemaVersion: 1,
							conversationId: claim.conversationId,
							executionId: claim.executionId,
							sessionGeneration: claim.sessionGeneration,
							deliveryFence: claim.executionDeliveryFence,
							adapterEventKey: runtimeEvent.adapterEventKey,
							runtimeCursor: runtimeEvent.cursor,
							occurredAt: runtimeEvent.occurredAt,
							event,
							...(terminalEventSeen ? { operationMetadataOnly: true } : {}),
							...(transition && (!terminalEventSeen || eventFinalStatus)
								? { transition }
								: {}),
							dispatchLease: {
								schemaVersion: 1,
								itemId: claim.itemId,
								leaseOwner: claim.leaseOwner,
								deliveryFence: claim.deliveryFence,
							},
						});
						if (eventFinalStatus) terminalEventSeen = true;
						if (persisted.outcome === "stale")
							return { schemaVersion: 1, outcome: "stale" };
						await dependencies.runtimeHost.acknowledge?.(
							{ ...request, confirmedCursor: runtimeEvent.cursor },
							isolationHeartbeat.signal,
						);
					}
					if (!(await isolationHeartbeat.stop()))
						return { schemaVersion: 1, outcome: "stale" };
					return (await dependencies.store.confirmGenerationIsolation({
						claim,
						operationId: isolation.operationId,
						hostSessionRef,
					}))
						? { schemaVersion: 1, outcome: "accepted" }
						: await retry(
								dependencies.store,
								claim,
								retryDelayMs,
								"GENERATION_BARRIER_UNCONFIRMED",
								"retry",
								{},
							);
				} catch {
					if (!(await isolationHeartbeat.stop()))
						return { schemaVersion: 1, outcome: "stale" };
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"GENERATION_BARRIER_UNCONFIRMED",
						"retry",
						{},
					);
				} finally {
					await isolationHeartbeat.stop();
				}
			}
			if (
				!claim.metadataRecovery &&
				!claim.executorDrainPending &&
				recoveryExhausted(claim) &&
				(claim.operation === "conversation.turn.submit.v1" ||
					claim.operation === "conversation.turn.regenerate.v1" ||
					claim.operation === "conversation.turn.stop.v1" ||
					isNativeCapabilityOperation(claim.operation))
			) {
				const finished = await dependencies.store.finish({
					claim,
					status: "failed",
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					errorCode: "RUNTIME_RECOVERY_TIMEOUT",
				});
				return finished
					? { schemaVersion: 1, outcome: "rejected" }
					: { schemaVersion: 1, outcome: "stale" };
			}
			if (
				authority.controlOnly &&
				(claim.operation === "conversation.turn.supplement.v1" ||
					claim.executionStatus === "waiting" ||
					claim.executionStatus === "submitted" ||
					(!executionTerminal(claim.executionStatus) &&
						!dependencies.runtimeHost.recoverOriginalStatus))
			) {
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"AUTHORIZATION_UNAVAILABLE",
					"retry",
					{},
				);
			}
			if (
				claim.stopPending &&
				claim.operation === "conversation.turn.supplement.v1"
			) {
				// #3375：原回复出现待确认的 stop，补充指令转入排队（§12.5）。
				return queueSupplement(claim);
			}
			const recoveringOriginalTurn =
				(claim.stopPending ||
					authority.controlOnly ||
					((claim.executionStatus === "unknown" ||
						claim.executionStatus === "processing") &&
						dependencies.runtimeHost.recoverOriginalStatus !== undefined)) &&
				(claim.operation === "conversation.turn.submit.v1" ||
					claim.operation === "conversation.turn.regenerate.v1");
			const recoveringNativeCapability =
				isNativeCapabilityOperation(claim.operation) &&
				(claim.executionStatus === "unknown" ||
					claim.executionStatus === "processing") &&
				claim.hostSessionRef !== null;
			if (
				recoveringOriginalTurn &&
				(claim.executionStatus === "waiting" ||
					claim.executionStatus === "submitted" ||
					(claim.hostSessionRef === null &&
						!dependencies.runtimeHost.recoverOriginalStatus))
			) {
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"RUNTIME_ACCEPTANCE_UNKNOWN",
					"unknown",
					claim.executionStatus === "submitted" ? {} : retryTransition(claim),
				);
			}
			if (claim.metadataRecovery) {
				if (recoveryExhausted(claim)) {
					const finished = await dependencies.store.finish({
						claim,
						status: "failed",
						transition: {},
						errorCode: "RUNTIME_METADATA_RECOVERY_TIMEOUT",
					});
					return finished
						? { schemaVersion: 1, outcome: "rejected" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				const recover = dependencies.runtimeHost.recoverOriginalStatus;
				if (!recover || !claim.hostSessionRef)
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"RUNTIME_ACCEPTANCE_UNKNOWN",
						"retry",
						{},
					);
				const recoveryHeartbeat = heartbeat(
					dependencies.store,
					claim,
					leaseDurationMs,
				);
				try {
					const result = parseRuntimeStatusResponse(
						await recover(
							{
								schemaVersion: 2,
								requestId: claim.metadataRecovery.id,
								traceId: claim.traceId,
								agentId: claim.agentId,
								actorId: claim.actorId,
								channelId: claim.channelId,
								conversationId: claim.conversationId,
								executionId: claim.executionId,
								turnId: claim.turnId,
								sessionGeneration: claim.sessionGeneration,
								deliveryFence: claim.executionDeliveryFence,
								hostSessionRef: claim.hostSessionRef,
								runtimeGrant: authority.runtimeGrant,
							},
							recoveryHeartbeat.signal,
						),
						claim,
					);
					if (result.outcome !== "found")
						throw new ConversationRuntimeHostError(
							"RUNTIME_ACCEPTANCE_UNKNOWN",
							true,
						);
					const expectedStatus = (() => {
						switch (claim.executionStatus) {
							case "completed":
							case "failed":
							case "cancelled":
								return claim.executionStatus;
							default:
								return unavailable();
						}
					})();
					if (result.status !== expectedStatus) {
						if (!(await recoveryHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						const finished = await dependencies.store.finish({
							claim,
							status: "failed",
							transition: {},
							errorCode: "RUNTIME_STATUS_CONFLICT",
						});
						return finished
							? { schemaVersion: 1, outcome: "rejected" }
							: { schemaVersion: 1, outcome: "stale" };
					}
					if (!(await recoveryHeartbeat.stop()))
						return { schemaVersion: 1, outcome: "stale" };
				} catch {
					if (!(await recoveryHeartbeat.stop()))
						return { schemaVersion: 1, outcome: "stale" };
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"RUNTIME_STATUS_UNAVAILABLE",
						"retry",
						{},
					);
				} finally {
					await recoveryHeartbeat.stop();
				}
				return persistRuntimeEvents(
					claim,
					authority,
					claim.hostSessionRef,
					executionTerminal(claim.executionStatus)
						? claim.executionStatus
						: unavailable(),
				);
			}
			const executionFinished = executionTerminal(claim.executionStatus);
			if (executionFinished) {
				if (claim.operation === "conversation.turn.supplement.v1") {
					// #3375：原回复已在补充指令投递前结束，补充指令转入排队（§12.5）。
					return queueSupplement(claim);
				}
				if (isRuntimeEventOperation(claim.operation) && claim.hostSessionRef) {
					return persistRuntimeEvents(
						claim,
						authority,
						claim.hostSessionRef,
						claim.executionStatus,
					);
				}
				const finished = await dependencies.store.finish({
					claim,
					status: "succeeded",
					transition: {},
				});
				return finished
					? { schemaVersion: 1, outcome: "already_completed" }
					: { schemaVersion: 1, outcome: "stale" };
			}
			const recoveringMissingStop =
				claim.operation === "conversation.turn.stop.v1" &&
				claim.hostSessionRef === null &&
				(claim.executionStatus === "unknown" ||
					claim.executionStatus === "processing") &&
				dependencies.runtimeHost.recoverOriginalStatus !== undefined;
			const acceptedStop =
				claim.operation === "conversation.turn.stop.v1" &&
				claim.stopPending &&
				claim.acceptedOriginalHostSessionRef !== undefined &&
				claim.acceptedOriginalHostSessionRef === claim.hostSessionRef;
			const recoveringStop =
				claim.operation === "conversation.turn.stop.v1" &&
				(claim.stopConfirmationTimedOut === true ||
					(acceptedStop && claim.executionStatus === "unknown")) &&
				claim.hostSessionRef !== null &&
				dependencies.runtimeHost.recoverOriginalStatus !== undefined;
			// #3375：已被 Runtime 接受的原回复在补充指令投递前转为 unknown，补充指令转入排队（§12.5）。
			if (
				claim.operation === "conversation.turn.supplement.v1" &&
				claim.executionStatus === "unknown"
			)
				return queueSupplement(claim);
			if (
				(claim.operation === "conversation.turn.supplement.v1" ||
					claim.operation === "conversation.turn.stop.v1") &&
				claim.executionStatus !== "processing" &&
				!recoveringMissingStop &&
				!recoveringStop
			) {
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"ORIGINAL_RESPONSE_NOT_STARTED",
					"retry",
				);
			}
			try {
				const preparation = await dependencies.store.prepareRuntimeDispatch({
					claim,
					leaseDurationMs,
				});
				if (
					preparation === "capacity_wait" ||
					preparation === "capacity_unavailable" ||
					preparation === "sandbox_wait"
				) {
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						preparation === "capacity_wait"
							? "AGENT_CAPACITY_FULL"
							: preparation === "sandbox_wait"
								? "SESSION_SANDBOX_UPDATING"
								: "AGENT_CAPACITY_UNVERIFIED",
						"retry",
						{},
					);
				}
				// false：租约已被别人拿走；"stop_changed"：认领之后 stop 才被受理，Store 已把
				// 条目释放为可立即重新认领（下一次认领会看到 stop）。两种情况这里都只是放弃本次认领。
				if (preparation !== true) {
					return { schemaVersion: 1, outcome: "stale" };
				}
			} catch {
				return { schemaVersion: 1, outcome: "retry", retryScheduled: false };
			}
			let response: ConversationRuntimeOperationResponseV1;
			const dispatchHeartbeat = heartbeat(
				dependencies.store,
				claim,
				leaseDurationMs,
			);
			try {
				if (
					recoveringOriginalTurn ||
					recoveringNativeCapability ||
					recoveringStop ||
					recoveringMissingStop
				) {
					const status = parseRuntimeStatusResponse(
						dependencies.runtimeHost.recoverOriginalStatus
							? await dependencies.runtimeHost.recoverOriginalStatus(
									{
										schemaVersion: 2,
										requestId: claim.requestId,
										traceId: claim.traceId,
										agentId: claim.agentId,
										actorId: claim.actorId,
										channelId: claim.channelId,
										conversationId: claim.conversationId,
										executionId: claim.executionId,
										turnId: claim.turnId,
										sessionGeneration: claim.sessionGeneration,
										deliveryFence: claim.executionDeliveryFence,
										hostSessionRef: claim.hostSessionRef,
										runtimeGrant: authority.runtimeGrant,
									},
									dispatchHeartbeat.signal,
								)
							: await dependencies.runtimeHost.recoverStatus(
									{
										schemaVersion: 2,
										requestId: claim.requestId,
										traceId: claim.traceId,
										agentId: claim.agentId,
										actorId: claim.actorId,
										channelId: claim.channelId,
										conversationId: claim.conversationId,
										executionId: claim.executionId,
										turnId: claim.turnId,
										sessionGeneration: claim.sessionGeneration,
										deliveryFence: claim.executionDeliveryFence,
										hostSessionRef: claim.hostSessionRef ?? unavailable(),
										recovery: {
											schemaVersion: 1,
											input: claim.input ?? unavailable(),
											...(claim.modelOptionId && claim.reasoningLevel
												? {
														selection: {
															schemaVersion: 1 as const,
															modelOptionId: claim.modelOptionId,
															reasoningLevel: claim.reasoningLevel,
														},
													}
												: {}),
										},
										runtimeGrant: authority.runtimeGrant,
									},
									dispatchHeartbeat.signal,
								),
						claim,
					);
					if (status.outcome === "binding_found") {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						if (
							!(await dependencies.store.recordRuntimeResponse({
								claim,
								hostSessionRef: status.hostSessionRef,
								transition: {},
							}))
						)
							return { schemaVersion: 1, outcome: "stale" };
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"RUNTIME_ACCEPTANCE_UNKNOWN",
							"unknown",
							{},
						);
					}
					if (status.outcome === "recovery_failed" && recoveringStop) {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							status.code,
							"unknown",
							{ executionStatus: "unknown", conversationStatus: "active" },
						);
					}
					if (recoveringMissingStop) {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"RUNTIME_ACCEPTANCE_UNKNOWN",
							"unknown",
							{},
						);
					}
					if (status.outcome === "evidence_missing") {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"RUNTIME_CHECKPOINT_EVIDENCE_MISSING",
							"unknown",
							{ executionStatus: "unknown", conversationStatus: "active" },
						);
					}
					if (status.outcome === "not_found" && recoveringStop) {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"RUNTIME_ACCEPTANCE_UNKNOWN",
							"unknown",
							{ executionStatus: "unknown", conversationStatus: "active" },
						);
					}
					if (status.outcome === "recovery_failed") {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						const started = await dependencies.store.beginGenerationIsolation?.(
							{
								claim,
								hostSessionRef: status.hostSessionRef,
								failureCode: status.code,
							},
						);
						if (!started)
							return {
								schemaVersion: 1,
								outcome: "retry",
								retryScheduled: false,
							};
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"GENERATION_ISOLATION_PENDING",
							"retry",
							{},
						);
					}
					if (status.outcome === "not_found") {
						if (!(await dispatchHeartbeat.stop())) {
							return { schemaVersion: 1, outcome: "stale" };
						}
						if (
							!claim.stopPending &&
							!authority.controlOnly &&
							!claim.metadataRecovery &&
							isRuntimeEventOperation(claim.operation)
						) {
							if (!dependencies.store.releaseUnsentDispatch)
								return retry(
									dependencies.store,
									claim,
									retryDelayMs,
									"RUNTIME_ACCEPTANCE_UNKNOWN",
									"unknown",
									retryTransition(claim),
								);
							try {
								return (await dependencies.store.releaseUnsentDispatch({
									claim,
									retryDelayMs,
									errorCode: "RUNTIME_ACCEPTANCE_NOT_SENT",
								}))
									? {
											schemaVersion: 1,
											outcome: "retry",
											retryScheduled: true,
											errorCode: "RUNTIME_ACCEPTANCE_NOT_SENT",
										}
									: { schemaVersion: 1, outcome: "stale" };
							} catch {
								return {
									schemaVersion: 1,
									outcome: "retry",
									retryScheduled: false,
								};
							}
						}
						if (!claim.stopPending)
							return retry(
								dependencies.store,
								claim,
								retryDelayMs,
								"RUNTIME_ACCEPTANCE_UNKNOWN",
								"unknown",
								retryTransition(claim),
							);
						const cancelled = await dependencies.store.cancelUnaccepted({
							claim,
						});
						return cancelled
							? { schemaVersion: 1, outcome: "already_completed" }
							: { schemaVersion: 1, outcome: "stale" };
					}
					if (
						(recoveringOriginalTurn || recoveringNativeCapability) &&
						status.outcome === "found" &&
						status.operationOutcome === "busy"
					) {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						const finished = await dependencies.store.finish({
							claim,
							status: "failed",
							transition: {
								executionStatus: "failed",
								conversationStatus: "ready",
							},
							errorCode: "RUNTIME_BUSY",
						});
						return finished
							? { schemaVersion: 1, outcome: "rejected" }
							: { schemaVersion: 1, outcome: "stale" };
					}
					// Finding the journal entry proves identity, not native acceptance. Wait for
					// the original receipt before opening a stream or recording an accepted ref.
					if (
						(recoveringOriginalTurn ||
							(recoveringNativeCapability &&
								claim.operation ===
									"conversation.native-capability.invoke.v2")) &&
						status.status === "unknown" &&
						claim.acceptedOriginalHostSessionRef === undefined
					) {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						// Older Turns can have a running transition or committed events before a receipt was stored.
						if (
							recoveringOriginalTurn &&
							(claim.runtimeCursor || claim.executionStatus === "processing")
						)
							return persistRuntimeEvents(
								claim,
								authority,
								status.hostSessionRef ?? unavailable(),
								status.status,
							);
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"RUNTIME_ACCEPTANCE_UNKNOWN",
							"unknown",
							retryTransition(claim),
						);
					}
					if (status.status === "unavailable") {
						throw new ConversationRuntimeHostError("RUNTIME_UNAVAILABLE", true);
					}
					// 接受回执允许控制原执行；unknown 和 stop ACK 均不是终态（#3315）。
					const stopAcceptedUnknown =
						acceptedStop &&
						status.status === "unknown" &&
						status.operationOutcome !== "busy";
					if (
						recoveringStop &&
						status.status === "unknown" &&
						!stopAcceptedUnknown
					) {
						if (!(await dispatchHeartbeat.stop()))
							return { schemaVersion: 1, outcome: "stale" };
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"RUNTIME_ACCEPTANCE_UNKNOWN",
							"unknown",
							{},
						);
					}
					if (
						recoveringStop &&
						(status.status === "running" || stopAcceptedUnknown)
					) {
						response = parseRuntimeResponse(
							await dependencies.runtimeHost.dispatch(
								runtimeRequest(claim, authority),
								dispatchHeartbeat.signal,
							),
							claim,
						);
					} else {
						response = {
							schemaVersion:
								isTurnOperation(claim.operation) && claim.modelOptionId !== null
									? 2
									: 1,
							hostSessionRef: status.hostSessionRef ?? unavailable(),
							operationId: operationId(claim),
							result: { outcome: "accepted", status: status.status },
						};
					}
				} else {
					response = parseRuntimeResponse(
						await dependencies.runtimeHost.dispatch(
							runtimeRequest(claim, authority),
							dispatchHeartbeat.signal,
						),
						claim,
					);
				}
			} catch (error) {
				const current = await dispatchHeartbeat.stop();
				if (!current) return { schemaVersion: 1, outcome: "stale" };
				if (
					recoveringOriginalTurn &&
					error instanceof ConversationRuntimeHostError &&
					error.code === "RUNTIME_SESSION_RECOVERY_FAILED"
				) {
					if (!claim.hostSessionRef)
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"RUNTIME_ACCEPTANCE_UNKNOWN",
							"retry",
							{},
						);
					try {
						const started = await dependencies.store.beginGenerationIsolation?.(
							{
								claim,
								hostSessionRef: claim.hostSessionRef,
								failureCode: "RUNTIME_SESSION_RECOVERY_FAILED",
							},
						);
						if (!started)
							return {
								schemaVersion: 1,
								outcome: "retry",
								retryScheduled: false,
							};
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"GENERATION_ISOLATION_PENDING",
							"retry",
							{},
						);
					} catch {
						return {
							schemaVersion: 1,
							outcome: "retry",
							retryScheduled: false,
						};
					}
				}
				const failure = runtimeFailure(error);
				if (isNativeCommandRefusal(failure)) {
					if (
						!claim.metadataRecovery &&
						(claim.operation === "conversation.native-capability.invoke.v2" ||
							(recoveringStop &&
								claim.stopPending &&
								claim.hostSessionRef !== null))
					)
						return settleUnsubmittedCommand(claim, failure);
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"RUNTIME_RESPONSE_INVALID",
						"retry",
					);
				}
				if (
					failure.code === "RUNTIME_WORKLOAD_UNAVAILABLE" &&
					dependencies.store.requestSandboxReconciliation
				) {
					try {
						await dependencies.store.requestSandboxReconciliation({ claim });
					} catch {
						// Reconciliation is best-effort here; the Turn retry remains authoritative.
					}
				}
				if (
					failure.code === "RUNTIME_STOP_PENDING" &&
					isRuntimeEventOperation(claim.operation) &&
					claim.executionDeliveryFence > 0
				) {
					if (!dependencies.store.cancelAccepted)
						return retry(
							dependencies.store,
							claim,
							retryDelayMs,
							"STOP_PENDING",
							"retry",
							{},
						);
					try {
						if (
							await dependencies.store.cancelAccepted({
								claim,
							})
						)
							return { schemaVersion: 1, outcome: "already_completed" };
					} catch {
						// A concurrently claimed stop keeps ownership of the decision;
						// retry until either side can settle the pair atomically.
					}
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"STOP_PENDING",
						"retry",
						{},
					);
				}
				// The Store wrote unknown before the request as a write-ahead of
				// possible delivery. When the Worker proves nothing was sent, return
				// the Turn to its original waiting position instead (HLD §8.4).
				if (
					failure.retryable &&
					failure.notSent &&
					!recoveringOriginalTurn &&
					!recoveringNativeCapability &&
					isRuntimeEventOperation(claim.operation) &&
					(claim.executionStatus === "submitted" ||
						claim.executionStatus === "waiting") &&
					dependencies.store.releaseUnsentDispatch
				) {
					try {
						return (await dependencies.store.releaseUnsentDispatch({
							claim,
							retryDelayMs,
							errorCode: failure.code,
						}))
							? {
									schemaVersion: 1,
									outcome: "retry",
									retryScheduled: true,
									errorCode: failure.code,
								}
							: { schemaVersion: 1, outcome: "stale" };
					} catch {
						return {
							schemaVersion: 1,
							outcome: "retry",
							retryScheduled: false,
						};
					}
				}
				return failure.retryable
					? retry(
							dependencies.store,
							claim,
							retryDelayMs,
							failure.code,
							"retry",
						)
					: reject(dependencies.store, claim, failure.code);
			}
			if (!(await dispatchHeartbeat.stop())) {
				return { schemaVersion: 1, outcome: "stale" };
			}

			if (
				response.result.outcome === "rejected" &&
				response.result.code === "RUNTIME_TURN_NOT_SUBMITTED"
			)
				// 解析只对普通 Turn 的 submit V2 结果接受该成员。
				return settleUnsubmittedTurn(
					claim,
					response.hostSessionRef,
					response.result.reason,
				);

			const responseTransition =
				response.result.outcome === "accepted"
					? acceptedTransition(response.result.status)
					: response.result.outcome === "unknown"
						? retryTransition(claim)
						: {};
			if (
				response.result.outcome === "accepted" &&
				responseTransition === undefined
			) {
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"RUNTIME_RESPONSE_INVALID",
					"retry",
				);
			}
			if (
				!(await dependencies.store.recordRuntimeResponse({
					claim,
					hostSessionRef: response.hostSessionRef,
					...(response.result.outcome === "accepted" &&
					isRuntimeEventOperation(claim.operation)
						? { originalOperationAccepted: true as const }
						: {}),
					transition: responseTransition ?? {},
				}))
			) {
				return { schemaVersion: 1, outcome: "stale" };
			}

			if (response.result.outcome === "busy") {
				const finished = await dependencies.store.finish({
					claim,
					status: "failed",
					transition: rejectedTransition(claim),
					errorCode: "RUNTIME_BUSY",
				});
				return finished
					? { schemaVersion: 1, outcome: "rejected" }
					: { schemaVersion: 1, outcome: "stale" };
			}
			if (response.result.outcome === "unknown") {
				return retry(
					dependencies.store,
					claim,
					retryDelayMs,
					"RUNTIME_ACCEPTANCE_UNKNOWN",
					"unknown",
				);
			}
			if (response.result.outcome === "rejected") {
				if (
					claim.operation === "conversation.turn.stop.v1" &&
					response.result.code === "RUNTIME_TURN_NOT_ACTIVE"
				) {
					const finished = await dependencies.store.finish({
						claim,
						status: "succeeded",
						transition: {},
					});
					return finished
						? { schemaVersion: 1, outcome: "already_completed" }
						: { schemaVersion: 1, outcome: "stale" };
				}
				if (claim.operation === "conversation.turn.stop.v1") {
					return retry(
						dependencies.store,
						claim,
						retryDelayMs,
						"RUNTIME_STOP_REJECTED",
						"retry",
						{},
					);
				}
				// #3375：Runtime 明确拒绝补充指令（无活跃 Turn、Turn 不符或不接受 steer），转入排队。
				if (
					claim.operation === "conversation.turn.supplement.v1" &&
					response.result.code === "RUNTIME_TURN_NOT_ACTIVE"
				)
					return queueSupplement(claim);
				return reject(
					dependencies.store,
					claim,
					response.result.code,
					decideConversationDispatchRejectedTransitionV1({
						operation: claim.operation,
						code: response.result.code,
					}),
				);
			}
			if (
				claim.operation === "conversation.turn.stop.v1" &&
				!["completed", "failed", "cancelled"].includes(response.result.status)
			) {
				// Stop acceptance is an ACK; retain its work until the original Turn confirms a terminal result.
				const scheduled = await dependencies.store.retry({
					claim,
					retryDelayMs,
					errorCode: "STOP_CONFIRMATION_PENDING",
					transition: {},
				});
				return scheduled
					? { schemaVersion: 1, outcome: "accepted" }
					: { schemaVersion: 1, outcome: "stale" };
			}
			if (
				claim.operation === "conversation.turn.supplement.v1" ||
				claim.operation === "conversation.turn.stop.v1"
			) {
				const finished = await dependencies.store.finish({
					claim,
					status: "succeeded",
					transition: responseTransition ?? {},
				});
				return finished
					? { schemaVersion: 1, outcome: "accepted" }
					: { schemaVersion: 1, outcome: "stale" };
			}

			return persistRuntimeEvents(
				claim,
				authority,
				response.hostSessionRef,
				response.result.status,
			);
		},
	};
}
