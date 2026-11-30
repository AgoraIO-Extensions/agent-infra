import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	ConversationDispatchClaimV1,
	ConversationDispatchStateTransitionV1,
	ConversationGenerationIsolationV1,
	TaskAuthorizationBoundaryV1,
} from "@agent-infra/platform-core";
import { decideConversationStopConfirmationStatusV1 } from "@agent-infra/platform-core";
import {
	type Client,
	type ConversationPayload,
	type ConversationRow,
	type DispatchState,
	databaseOperation,
	type ExecutionRow,
	executionKeyProjection,
	executionPrincipalProjection,
	type GenerationTombstoneRow,
	type MessageRow,
	maximumSafeCounter,
	type OutboxRow,
	StaleDispatchLease,
	type StopRow,
	safeCounter,
	type Transaction,
	validText,
} from "./conversation-dispatch-common.js";
import { observeStopConfirmationTimeout } from "./conversation-dispatch-task.js";
import {
	exactPayload,
	operation,
	terminal,
} from "./conversation-dispatch-validation.js";
import {
	readReadySessionSandboxFence,
	readSessionSandboxBinding,
} from "./session-sandbox.js";
import { insertTaskAuthorization } from "./task-authorization.js";

export async function readGenerationIsolation(
	transaction: Transaction,
	conversationId: string,
	generation: number,
) {
	const [row] = await transaction<GenerationTombstoneRow[]>`
    select * from platform.conversation_generation_tombstones
    where conversation_id = ${conversationId} and session_generation = ${generation} and status = 'pending'
  `;
	if (!row) return undefined;
	if (
		row.operation_id !== `generation:${conversationId}:${generation}` ||
		!row.control_record_id ||
		(row.original_principal?.kind !== "user" &&
			row.original_principal?.kind !== "application") ||
		!row.original_principal.id ||
		!row.host_session_ref
	)
		throw new TypeError("Stored generation isolation is invalid");
	return row;
}

export function isolationProjection(
	row: GenerationTombstoneRow,
): ConversationGenerationIsolationV1 {
	return {
		operationId: row.operation_id,
		controlRecordId: row.control_record_id,
		originalPrincipal: row.original_principal,
	};
}

export async function lockOutbox(
	transaction: Transaction,
	itemId: string,
	expectedConversationId?: string,
): Promise<OutboxRow | undefined> {
	// The unlocked row only locates the mutex; never use it as authority.
	const [location] = await transaction<
		{ scope_type: string; scope_id: string }[]
	>`
		select scope_type, scope_id from platform.outbox_items where id = ${itemId}
	`;
	if (
		location?.scope_type !== "conversation" ||
		(expectedConversationId !== undefined &&
			location.scope_id !== expectedConversationId)
	)
		return undefined;
	// Recovery and control already hold Conversation before their original Outbox.
	// Separate statements enforce the same order for claim/read/renew/finish.
	if (!(await lockConversation(transaction, location.scope_id)))
		return undefined;
	const rows = await transaction<OutboxRow[]>`
		select id, scope_type, scope_id, operation, payload, status, attempt_count,
			available_at, available_at <= clock_timestamp() as available_now,
			available_at = 'infinity'::timestamptz as waiting_available,
			lease_owner, lease_expires_at, delivery_fence::text,
			trace_id, request_id, trace_parent, clock_timestamp() as decision_at
		from platform.outbox_items where id = ${itemId} for update
	`;
	const outbox = rows[0];
	return outbox?.scope_type === location.scope_type &&
		outbox.scope_id === location.scope_id
		? outbox
		: undefined;
}

export async function lockConversation(
	transaction: Transaction,
	conversationId: string,
): Promise<ConversationRow | undefined> {
	const rows = await transaction<ConversationRow[]>`
		select id, agent_id, actor_id, principal_type, channel_id, status, session_generation::text,
			host_session_ref, authorization_revision, personal_runtime_target
		from platform.conversations where id = ${conversationId} for update
	`;
	const row = rows[0];
	if (!row) return undefined;
	if (row.personal_runtime_target !== null) {
		const allocations =
			await transaction`select 1 from platform.session_sandbox_allocations where conversation_id = ${conversationId}`;
		return allocations.length ? undefined : { ...row, sandbox_ready: false };
	}
	const sandbox = await readSessionSandboxBinding(transaction, conversationId);
	if (!sandbox) return undefined;
	const sandboxResourceFence = await readReadySessionSandboxFence(
		transaction,
		sandbox,
	);
	return {
		...row,
		sandbox,
		sandbox_ready: sandboxResourceFence !== undefined,
		sandboxResourceFence,
	};
}

export async function lockExecution(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
): Promise<ExecutionRow | undefined> {
	const rows = await transaction<ExecutionRow[]>`
		select execution_id, conversation_id, sandbox_id, agent_id, actor_id, principal_type, channel_id, turn_id,
			status, session_generation::text, delivery_fence::text,
			authorization_revision, last_runtime_cursor,
			model_configuration_revision::text, model_option_id, reasoning_level,
			external_service_id, external_service_revision, execution_source, relay_key_purpose, relay_key_subject_id, relay_key_id,
			relay_key_version::text, runtime_submit_protocol, original_operation_digest, managed_runtime_target#>>'{registration,podUid}' as registered_host_pod_uid, managed_runtime_target->>'sessionPodUid' as registered_session_pod_uid,
			original_submit_host_session_ref, accepted_original_host_session_ref,
			task_wait_order::text, task_wait_deadline, personal_runtime_target, personal_submit_fence::text
		from platform.conversation_executions
		where execution_id = ${executionId} and conversation_id = ${conversationId}
		for update
	`;
	const execution = rows[0];
	if (!execution?.last_runtime_cursor?.startsWith("browser-command:"))
		return execution;
	// Before Worker control cursors were separated, an accepted command could replace the Host checkpoint.
	// Recognize the actual outbox and timeline entry before restoring the preceding Host cursor.
	const [checkpoint] = await transaction<{ runtime_cursor: string | null }[]>`
		with browser_commands as (
			select 'browser-command:' || id || ':' as prefix from platform.outbox_items
			where scope_type='conversation' and scope_id=${conversationId} and operation='conversation.browser.handoff.v1'
			and payload->>'executionId'=${executionId}
		), local_events as (
			select e.sequence from platform.conversation_events e where e.execution_id=${executionId}
			and e.runtime_cursor=e.adapter_event_key and e.event_type in ('browser.handoff','browser.side_effect','execution.operation')
			and exists(select 1 from browser_commands b where starts_with(e.adapter_event_key,b.prefix))
		)
		select (select e.runtime_cursor from platform.conversation_events e where e.execution_id=m.execution_id and e.sequence<m.sequence
			and e.source='runtime' and not exists(select 1 from local_events l where l.sequence=e.sequence)
			order by e.sequence desc limit 1) as runtime_cursor
		from platform.conversation_events m where m.execution_id=${executionId} and m.runtime_cursor=${execution.last_runtime_cursor}
			and exists(select 1 from local_events l where l.sequence=m.sequence) limit 1`;
	if (checkpoint) {
		await transaction`update platform.conversation_executions set last_runtime_cursor=${checkpoint.runtime_cursor} where execution_id=${executionId}`;
		execution.last_runtime_cursor = checkpoint.runtime_cursor;
	}
	return execution;
}

export async function readMessage(
	transaction: Transaction,
	conversationId: string,
	messageId: string,
): Promise<MessageRow | undefined> {
	const rows = await transaction<MessageRow[]>`
		select message_id, conversation_id, actor_id, role, text, execution_id, status
		from platform.conversation_messages
		where message_id = ${messageId} and conversation_id = ${conversationId}
	`;
	return rows[0];
}

/**
 * #3374：新消息 Turn 的初始输入（工程 Spec §14.2.4）。文字按受理顺序拼接在前，附件按消息顺序
 * 排列，由 Runtime 在用户消息之后追加附件清单。只有源消息时结果与原先只读源消息完全相同，已固化的
 * 原始操作摘要不受影响。认领与首次分发的原始操作绑定必须共用这一读取。
 *
 * 把用户消息绑定到已有 Execution 的写入只有两种：补充指令（各自带 `conversation:supplement:` outbox，
 * 不属于初始输入）与合并窗口内的并入（不建 outbox，且只在该 Turn 从未被认领时写入）。新增其他
 * 绑定到已有 Execution 的写入时，必须给它自己的 outbox 或在这里显式排除。
 */
export async function readInitialTurnInput(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
	source: Pick<MessageRow, "message_id" | "text">,
): Promise<{ readonly text: string; readonly attachments: string[] }> {
	const merged = await transaction<{ message_id: string; text: string }[]>`
		select m.message_id, m.text
		from platform.conversation_messages m
		where m.conversation_id = ${conversationId}
			and m.execution_id = ${executionId}
			and m.role = 'user'
			and m.message_id <> ${source.message_id}
			and not exists (
				select 1 from platform.outbox_items s
				where s.id = 'conversation:supplement:' || m.message_id
			)
		order by m.created_at, m.message_id
	`;
	const messageIds = [
		source.message_id,
		...merged.map((row) => row.message_id),
	];
	const files = await transaction<{ file_id: string }[]>`
		select file_id from platform.files
		where conversation_id = ${conversationId}
			and record->>'messageId' = any(${messageIds}::text[])
			and record->>'kind' = 'attachment' and record->>'status' = 'available'
		order by array_position(${messageIds}::text[], record->>'messageId'), file_id
	`;
	return {
		text: [source.text, ...merged.map((row) => row.text)]
			.filter((part) => part !== "")
			.join("\n\n"),
		attachments: files.map((file) => file.file_id),
	};
}

export async function sessionRequiresExecutorDrain(
	transaction: Transaction,
	conversationId: string,
	generation: number,
) {
	const [row] = await transaction<{ required: boolean }[]>`
		select exists (
			select 1 from platform.session_sandbox_allocations a
			where a.conversation_id = ${conversationId}
				and a.session_generation = ${generation}
				and (
					a.resource_observation->'executorDrainRequired' = 'true'::jsonb or exists (
						select 1 from platform.conversation_audit_events e
						where e.conversation_id = a.conversation_id
							and e.action = 'conversation.sandbox.observed'
							and e.details->'executorDrainRequired' = 'true'::jsonb
							and e.details->>'sandboxId' = a.sandbox_id
							and e.details->>'sessionGeneration' = a.session_generation::text
							and e.details->>'resourceFence' = a.resource_fence::text
					)
				)
		) as required
	`;
	return row?.required === true;
}

export async function readStop(
	transaction: Transaction,
	executionId: string,
): Promise<StopRow | undefined> {
	const rows = await transaction<StopRow[]>`
		select execution_id, stop_request_id, status, confirmation_deadline,
			confirmation_timed_out_at, executor_drain_required
		from platform.conversation_stops where execution_id = ${executionId}
	`;
	return rows[0];
}

export async function failPendingSupplements(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
	sessionGeneration: number,
) {
	const [result] = await transaction<
		{ outbox_count: number; message_count: number }[]
	>`
		with failed_outboxes as (
			update platform.outbox_items
			set status = 'failed', lease_owner = null, lease_expires_at = null,
				updated_at = clock_timestamp()
			where scope_type = 'conversation' and scope_id = ${conversationId}
				and operation = 'conversation.turn.supplement.v1'
				and status in ('pending', 'processing', 'retry_scheduled')
				and payload->>'conversationId' = ${conversationId}
				and payload->>'executionId' = ${executionId}
				and payload->>'sessionGeneration' = ${String(sessionGeneration)}
			returning payload->>'messageId' as message_id
		), failed_messages as (
			update platform.conversation_messages as message
			set status = 'failed', failure_code = 'ORIGINAL_RESPONSE_NOT_STARTED',
				updated_at = clock_timestamp()
			from failed_outboxes
			where message.message_id = failed_outboxes.message_id
				and message.conversation_id = ${conversationId}
				and message.execution_id = ${executionId}
				and message.status = 'submitted'
			returning message.message_id
		)
		select (select count(*)::int from failed_outboxes) as outbox_count,
			(select count(*)::int from failed_messages) as message_count
	`;
	if (!result || result.outbox_count !== result.message_count) {
		throw new StaleDispatchLease();
	}
}

/** /new 在旧回复尚未开始投递时关闭初始 Turn，防止 Worker 在轮次切换后继续派发旧内容。 */
export async function failPendingInitialTurn(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
	sessionGeneration: number,
) {
	const [result] = await transaction<
		{ outbox_count: number; message_count: number }[]
	>`
		with failed_outboxes as (
			update platform.outbox_items
			set status = 'failed', lease_owner = null, lease_expires_at = null,
				updated_at = clock_timestamp()
			where scope_type = 'conversation' and scope_id = ${conversationId}
				and operation = 'conversation.turn.submit.v1'
				and status in ('pending', 'retry_scheduled')
				and attempt_count = 0 and delivery_fence = 0
				and payload->>'conversationId' = ${conversationId}
				and payload->>'executionId' = ${executionId}
				and payload->>'sessionGeneration' = ${String(sessionGeneration)}
			returning payload->>'messageId' as message_id
		), failed_messages as (
			update platform.conversation_messages as message
			set status = 'failed', failure_code = 'ORIGINAL_RESPONSE_NOT_STARTED',
				updated_at = clock_timestamp()
			from failed_outboxes
			where message.message_id = failed_outboxes.message_id
				and message.conversation_id = ${conversationId}
				and message.execution_id = ${executionId}
				and message.status = 'submitted'
			returning message.message_id
		)
		select (select count(*)::int from failed_outboxes) as outbox_count,
			(select count(*)::int from failed_messages) as message_count
	`;
	if (!result || result.outbox_count !== result.message_count) {
		throw new StaleDispatchLease();
	}
}

/** /new 只关闭尚未被 Worker 领取的补充指令，在途或结果不明的投递保留原状态。 */
export async function failUnsentSupplements(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
	sessionGeneration: number,
) {
	const [result] = await transaction<
		{ outbox_count: number; message_count: number }[]
	>`
		with failed_outboxes as (
			update platform.outbox_items
			set status = 'failed', lease_owner = null, lease_expires_at = null,
				updated_at = clock_timestamp()
			where scope_type = 'conversation' and scope_id = ${conversationId}
				and operation = 'conversation.turn.supplement.v1'
				and status = 'pending' and attempt_count = 0 and delivery_fence = 0
				and payload->>'conversationId' = ${conversationId}
				and payload->>'executionId' = ${executionId}
				and payload->>'sessionGeneration' = ${String(sessionGeneration)}
			returning payload->>'messageId' as message_id
		), failed_messages as (
			update platform.conversation_messages as message
			set status = 'failed', failure_code = 'ORIGINAL_RESPONSE_NOT_STARTED',
				updated_at = clock_timestamp()
			from failed_outboxes
			where message.message_id = failed_outboxes.message_id
				and message.conversation_id = ${conversationId}
				and message.execution_id = ${executionId}
				and message.status = 'submitted'
			returning message.message_id
		)
		select (select count(*)::int from failed_outboxes) as outbox_count,
			(select count(*)::int from failed_messages) as message_count
	`;
	if (!result || result.outbox_count !== result.message_count) {
		throw new StaleDispatchLease();
	}
}

/**
 * Runtime 明确拒绝本次初始 Turn、Execution 在被 Runtime 接受前失败时（HLD §8.1），在同一事务内
 * 收敛绑定本次 Execution 的待处理工作：
 * - RUNTIME_SESSION_BLOCKED 且会话转为不可用（ADR-0029）：之后的认领会因绑定不匹配返回 stale，
 *   若不在此收敛，补充指令与 stop 会永久停在待处理；
 * - RUNTIME_FILE_INPUT_REJECTED（#3314）：附件读取在原生副作用前被平台明确拒绝，会话保持可用，
 *   在此收敛使补充指令得到正确的失败原因、stop 不必再绕一轮认领。
 * 收敛内容：
 * - 补充指令：Runtime 未接受初始 Turn，按“投递失败：原回复未开始”终结；
 * - stop：目标 Execution 已失败且未被 Runtime 接受，stop 请求完成、outbox 置为成功终态。
 */
export async function settleUnacceptedExecutionWork(
	transaction: Transaction,
	claim: ConversationDispatchClaimV1,
) {
	await failPendingSupplements(
		transaction,
		claim.conversationId,
		claim.executionId,
		claim.sessionGeneration,
	);
	await transaction`
		update platform.conversation_stops
		set status = 'completed', updated_at = clock_timestamp()
		where execution_id = ${claim.executionId} and status = 'submitted'
	`;
	await transaction`
		update platform.outbox_items
		set status = 'succeeded', lease_owner = null, lease_expires_at = null,
			updated_at = clock_timestamp()
		where scope_type = 'conversation' and scope_id = ${claim.conversationId}
			and id <> ${claim.itemId}
			and operation = 'conversation.turn.stop.v1'
			and status in ('pending', 'processing', 'retry_scheduled')
			and payload->>'executionId' = ${claim.executionId}
			and payload->>'sessionGeneration' = ${String(claim.sessionGeneration)}
	`;
}

export async function cancelStoppedTurn(
	transaction: Transaction,
	outbox: OutboxRow,
	conversation: ConversationRow,
	execution: ExecutionRow,
	stop: StopRow,
	payload: ConversationPayload,
) {
	const stopOutbox = await lockOutbox(
		transaction,
		`conversation:stop:${stop.stop_request_id}`,
		conversation.id,
	);
	const stopPayload = stopOutbox
		? exactPayload(stopOutbox.payload, "conversation.turn.stop.v1")
		: undefined;
	if (
		!stopOutbox ||
		!stopPayload ||
		stopOutbox.operation !== "conversation.turn.stop.v1" ||
		(stopOutbox.status !== "pending" &&
			stopOutbox.status !== "processing" &&
			stopOutbox.status !== "retry_scheduled") ||
		stopPayload.stopRequestId !== stop.stop_request_id ||
		!bindingMatches(stopOutbox, stopPayload, conversation, execution)
	) {
		throw new StaleDispatchLease();
	}
	const cancelled = await transaction<{ execution_id: string }[]>`
		update platform.conversation_executions
		set status = 'cancelled', updated_at = clock_timestamp()
		where execution_id = ${execution.execution_id}
			and conversation_id = ${conversation.id}
			and status = ${execution.status}
			and delivery_fence = ${execution.delivery_fence}
		returning execution_id
	`;
	const readied = await transaction<{ id: string }[]>`
		update platform.conversations
		set status = 'ready', updated_at = clock_timestamp()
		where id = ${conversation.id}
			and session_generation = ${payload.sessionGeneration}
			and authorization_revision = ${execution.authorization_revision}
		returning id
	`;
	const completedTurn = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set status = 'succeeded', lease_owner = null, lease_expires_at = null,
			updated_at = clock_timestamp()
		where id = ${outbox.id} and status = ${outbox.status}
			and delivery_fence = ${outbox.delivery_fence}
		returning id
	`;
	const completedStop = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set status = 'succeeded', lease_owner = null, lease_expires_at = null,
			updated_at = clock_timestamp()
		where id = ${stopOutbox.id} and status = ${stopOutbox.status}
			and delivery_fence = ${stopOutbox.delivery_fence}
		returning id
	`;
	const completedStopRequest = await transaction<{ execution_id: string }[]>`
		update platform.conversation_stops
		set status = 'completed', updated_at = clock_timestamp()
		where execution_id = ${execution.execution_id}
			and stop_request_id = ${stop.stop_request_id}
			and status = 'submitted'
		returning execution_id
	`;
	await failPendingSupplements(
		transaction,
		conversation.id,
		execution.execution_id,
		payload.sessionGeneration,
	);
	if (
		cancelled.length !== 1 ||
		readied.length !== 1 ||
		completedTurn.length !== 1 ||
		completedStop.length !== 1 ||
		completedStopRequest.length !== 1
	) {
		throw new StaleDispatchLease();
	}
	// The Runtime never accepted this Turn, so no Runtime terminal event will
	// arrive. Record the Platform's own cancellation in the timeline (HLD §8.1).
	await insertPlatformExecutionStatus(
		transaction,
		conversation.id,
		execution.execution_id,
		"cancelled",
	);
}

/** Cancel only never-delivered native work under the original locked ownership. */
export async function cancelNeverSentNativeForStoppedAgent(
	transaction: Transaction,
	outbox: OutboxRow,
	conversation: ConversationRow,
	execution: ExecutionRow,
	payload: ConversationPayload,
): Promise<boolean> {
	const native = payload.nativeCapabilityV6 ?? payload.nativeCapability;
	if (
		!isNativeOperation(outbox.operation) ||
		!native ||
		native.actorId !== execution.actor_id ||
		native.agentId !== execution.agent_id ||
		native.channelId !== execution.channel_id ||
		native.turnId !== execution.turn_id ||
		!["pending", "retry_scheduled"].includes(outbox.status) ||
		execution.status !== "submitted" ||
		outbox.attempt_count !== 0 ||
		safeCounter(outbox.delivery_fence) !== 0 ||
		safeCounter(execution.delivery_fence) !== 0 ||
		execution.runtime_submit_protocol !== null ||
		execution.original_operation_digest !== null ||
		execution.original_submit_host_session_ref !== null ||
		execution.accepted_original_host_session_ref !== null ||
		execution.last_runtime_cursor !== null ||
		!bindingMatches(outbox, payload, conversation, execution)
	)
		return false;
	const [stopped] =
		await transaction`select 1 from platform.agent_applications a
 join platform.session_sandbox_allocations s on s.agent_id=a.agent_id
 where a.agent_id=${execution.agent_id} and a.status='stopped' and a.desired_state='stopped'
 and s.sandbox_id=${execution.sandbox_id} and s.conversation_id=${conversation.id}
 and s.session_generation=${execution.session_generation}
 and not coalesce(s.status='ready' and s.desired_state='running' and s.resource_fence>0 and s.resource_observation->>'status'='ready',false) for update of s`;
	if (!stopped) return false;
	return failUnsentTurn(
		transaction,
		outbox,
		conversation,
		execution,
		payload,
		"TASK_CANCELLED",
		"cancelled",
	);
}

function isNativeOperation(operation: string) {
	return (
		operation === "conversation.native-capability.invoke.v1" ||
		operation === "conversation.native-capability.invoke.v2"
	);
}

/**
 * #4077：Agent 已停止、停用或故障未恢复时，以原因终结已占位但确认未发送的 Turn（Runtime HLD
 * §8.4），不再按 `AUTHORIZATION_UNAVAILABLE` 无限重试。调用方持有 Agent、Conversation、Outbox
 * 与 Execution 锁，条目当前没有有效租约，且不存在待处理的 stop。不符合条件时返回 false，不写入。
 * 终态与 Core 的 reject 一致：Execution failed、会话 ready、条目 failed 并记录原因码；
 * 用户消息保持不变。
 */
export async function failUnsentTurn(
	transaction: Transaction,
	outbox: OutboxRow,
	conversation: ConversationRow,
	execution: ExecutionRow,
	payload: ConversationPayload,
	errorCode: string,
	terminalStatus: "failed" | "cancelled" = "failed",
): Promise<boolean> {
	const previousFence = safeCounter(outbox.delivery_fence);
	if (
		execution.status !== "submitted" ||
		payload.metadataRecovery !== undefined ||
		previousFence === undefined ||
		previousFence >= maximumSafeCounter ||
		safeCounter(execution.delivery_fence) !== previousFence ||
		!executionUnsent(execution, conversation)
	)
		return false;
	const failed = await transaction<{ execution_id: string }[]>`
		update platform.conversation_executions
		set status = ${terminalStatus}, updated_at = clock_timestamp()
		where execution_id = ${execution.execution_id}
			and conversation_id = ${conversation.id}
			and session_generation = ${payload.sessionGeneration}
			and delivery_fence = ${execution.delivery_fence}
			and status = 'submitted'
		returning execution_id
	`;
	const readied = await transaction<{ id: string }[]>`
		update platform.conversations
		set status = 'ready', updated_at = clock_timestamp()
		where id = ${conversation.id}
			and session_generation = ${payload.sessionGeneration}
			and authorization_revision = ${execution.authorization_revision}
		returning id
	`;
	// 上一次重试已在当前 fence 写过尝试事件，失败事件使用下一个 fence。
	const fence = previousFence + 1;
	const closed = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set status = ${terminalStatus === "cancelled" ? "succeeded" : "failed"}, lease_owner = null, lease_expires_at = null,
			delivery_fence = ${fence}, updated_at = clock_timestamp()
		where id = ${outbox.id} and status = ${outbox.status}
			and delivery_fence = ${outbox.delivery_fence}
		returning id
	`;
	if (failed.length !== 1 || readied.length !== 1 || closed.length !== 1)
		throw new StaleDispatchLease();
	await failPendingSupplements(
		transaction,
		conversation.id,
		execution.execution_id,
		payload.sessionGeneration,
	);
	await insertPlatformExecutionStatus(
		transaction,
		conversation.id,
		execution.execution_id,
		terminalStatus,
	);
	await transaction`
		insert into platform.persisted_events
			(event_id, stream_id, sequence, stream_cursor, event_type, payload,
			 trace_id, occurred_at)
		values
			(${`outbox:${outbox.id}:${fence}`}, ${`outbox:${outbox.id}`}, ${fence},
			 ${fence}, ${terminalStatus === "cancelled" ? "outbox.succeeded" : "outbox.failed"},
			 jsonb_build_object(
				'attemptCount', ${outbox.attempt_count}::int,
				'deliveryFence', ${String(fence)}::text,
				'errorCode', ${errorCode}::text
			 ), ${outbox.trace_id}, clock_timestamp())
	`;
	return true;
}

/**
 * Cancel a Turn whose Runtime submission was already prepared when a stop was
 * accepted, but whose key delivery was rejected by that stop. The submit claim
 * still owns its processing outbox; the stop outbox must remain unclaimed so
 * this transaction can settle both records together.
 */
export async function cancelAcceptedTurn(
	transaction: Transaction,
	state: DispatchState,
	claim: ConversationDispatchClaimV1,
) {
	const payload = exactPayload(state.outbox.payload, claim.operation);
	const stop = await readStop(transaction, claim.executionId);
	if (
		stop?.status === "submitted" &&
		(stop.executor_drain_required ||
			(await sessionRequiresExecutorDrain(
				transaction,
				claim.conversationId,
				claim.sessionGeneration,
			)))
	)
		throw new StaleDispatchLease();
	const stopOutbox = stop
		? await lockOutbox(
				transaction,
				`conversation:stop:${stop.stop_request_id}`,
				claim.conversationId,
			)
		: undefined;
	const stopPayload = stopOutbox
		? exactPayload(stopOutbox.payload, "conversation.turn.stop.v1")
		: undefined;
	if (
		!payload ||
		!stop ||
		stop.status !== "submitted" ||
		!stopOutbox ||
		!stopPayload ||
		stopOutbox.operation !== "conversation.turn.stop.v1" ||
		(stopOutbox.status !== "pending" &&
			stopOutbox.status !== "retry_scheduled") ||
		stopPayload.stopRequestId !== stop.stop_request_id ||
		!bindingMatches(
			stopOutbox,
			stopPayload,
			state.conversation,
			state.execution,
		) ||
		state.outbox.status !== "processing" ||
		(state.execution.status !== "unknown" &&
			state.execution.status !== "processing") ||
		(safeCounter(state.execution.delivery_fence, 1) ?? 0) < 1
	)
		throw new StaleDispatchLease();
	const cancelled = await transaction<{ execution_id: string }[]>`
		update platform.conversation_executions
		set status = 'cancelled', updated_at = clock_timestamp()
		where execution_id = ${state.execution.execution_id}
			and conversation_id = ${state.conversation.id}
			and status = ${state.execution.status}
			and delivery_fence = ${state.execution.delivery_fence}
		returning execution_id
	`;
	const readied = await transaction<{ id: string }[]>`
		update platform.conversations
		set status = 'ready', updated_at = clock_timestamp()
		where id = ${state.conversation.id}
			and session_generation = ${payload.sessionGeneration}
			and authorization_revision = ${state.execution.authorization_revision}
		returning id
	`;
	const completedTurn = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set status = 'succeeded', lease_owner = null, lease_expires_at = null,
			updated_at = clock_timestamp()
		where id = ${state.outbox.id} and status = 'processing'
			and lease_owner = ${claim.leaseOwner}
			and delivery_fence = ${state.outbox.delivery_fence}
		returning id
	`;
	const completedStop = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set status = 'succeeded', lease_owner = null, lease_expires_at = null,
			updated_at = clock_timestamp()
		where id = ${stopOutbox.id} and status = ${stopOutbox.status}
			and delivery_fence = ${stopOutbox.delivery_fence}
		returning id
	`;
	const completedStopRequest = await transaction<{ execution_id: string }[]>`
		update platform.conversation_stops
		set status = 'completed', updated_at = clock_timestamp()
		where execution_id = ${state.execution.execution_id}
			and stop_request_id = ${stop.stop_request_id}
			and status = 'submitted'
		returning execution_id
	`;
	await failPendingSupplements(
		transaction,
		state.conversation.id,
		state.execution.execution_id,
		payload.sessionGeneration,
	);
	if (
		cancelled.length !== 1 ||
		readied.length !== 1 ||
		completedTurn.length !== 1 ||
		completedStop.length !== 1 ||
		completedStopRequest.length !== 1
	)
		throw new StaleDispatchLease();
	await insertPlatformExecutionStatus(
		transaction,
		state.conversation.id,
		state.execution.execution_id,
		"cancelled",
	);
}

/** Append a Platform-sourced execution.status event with no Runtime cursor. */
async function insertPlatformExecutionStatus(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
	status: "cancelled" | "failed" | "unknown",
) {
	const [existing] = await transaction<{ event_id: string }[]>`
		select event_id
		from platform.conversation_events
		where conversation_id = ${conversationId}
			and execution_id = ${executionId}
			and event_type = 'execution.status'
			and event_payload->>'status' = ${status}
		limit 1
	`;
	if (existing) return;
	const [sequence] = await transaction<{ value: string }[]>`
		update platform.conversation_executions
		set last_event_sequence = last_event_sequence + 1
		where execution_id = ${executionId} and conversation_id = ${conversationId}
		returning last_event_sequence::text as value
	`;
	const [cursor] = await transaction<{ value: string }[]>`
		update platform.conversations
		set last_conversation_cursor = last_conversation_cursor + 1,
			updated_at = greatest(updated_at, clock_timestamp())
		where id = ${conversationId}
		returning last_conversation_cursor::text as value
	`;
	if (!sequence || !cursor) throw new StaleDispatchLease();
	const eventId = randomUUID();
	const event = { type: "execution.status", status } as const;
	await transaction`
		insert into platform.conversation_events
			(event_id, conversation_id, execution_id, adapter_event_key, sequence,
			 conversation_cursor, event_type, event_payload, event_digest, source,
			 runtime_cursor, occurred_at)
		values (${eventId}, ${conversationId}, ${executionId}, ${`platform:${eventId}`},
			${sequence.value}, ${cursor.value}, ${event.type}, ${transaction.json(event)},
			${createHash("sha256").update(JSON.stringify(event)).digest("hex")},
			'platform', null, clock_timestamp())
	`;
}

/**
 * 等待收敛（到期失败、撤权或取消）只处理确认尚未交给 Runtime 的等待任务。等待中的
 * Execution 有两种合法形态：
 * - 受理后从未准备投递，没有原操作 pin；
 * - 首次投递前已写入 pin，Worker 证明请求没有发出后由 releaseUnsentDispatch 退回原等待
 *   位置（HLD §8.4）。pin 继续作为下一次尝试的原操作（#1522），本身不表示请求已发出（#3173）。
 * 这里选择接受后一种形态，而不是在退回时清除 pin：清除后下一次投递会从可变的消息/附件
 * 重建摘要，与 #1522 让 pin 保持权威的约束相冲突。
 * 续接已有 Host 会话时，pin 在发送前就记录了目标 Host 会话（等于会话当前的
 * host_session_ref），这只说明请求将发往哪里，不说明已经发出。
 * 已受理原操作 Host、Runtime 游标，或目标 Host 会话与会话当前引用不一致的执行，
 * 可能已经到达 Runtime，仍不在本地收敛。
 * #4077：已占位（`submitted`）但尚未交给 Runtime 的 Turn 用同一判断。写入 pin 的投递准备
 * 会在同一更新中把状态改为 `unknown`，所以带 pin 的 `submitted` 只来自 releaseUnsentDispatch。
 */
function executionUnsent(
	execution: ExecutionRow,
	conversation: ConversationRow,
) {
	if (
		execution.personal_submit_fence != null ||
		(execution.original_submit_host_session_ref !== null &&
			execution.original_submit_host_session_ref !==
				conversation.host_session_ref) ||
		execution.accepted_original_host_session_ref !== null ||
		execution.last_runtime_cursor !== null
	)
		return false;
	return execution.runtime_submit_protocol === null
		? execution.original_operation_digest === null &&
				execution.original_submit_host_session_ref === null
		: (execution.runtime_submit_protocol === "v2" ||
				execution.runtime_submit_protocol === "v4") &&
				validText(execution.original_operation_digest);
}

function dispatchTargetMatches(
	conversation: ConversationRow,
	execution: ExecutionRow,
	operation: string,
	payload: ConversationPayload,
) {
	const target = conversation.personal_runtime_target;
	if (target == null && execution.personal_runtime_target == null)
		return (
			!!conversation.sandbox &&
			execution.sandbox_id === conversation.sandbox.sandboxId
		);
	if (!target || typeof target !== "object" || Array.isArray(target))
		return false;
	const fields = target as Record<string, unknown>;
	return (
		(operation === "conversation.turn.submit.v1" ||
			operation === "conversation.turn.regenerate.v1") &&
		payload.metadataRecovery === undefined &&
		payload.turnId === execution.turn_id &&
		payload.conversationId === conversation.id &&
		payload.executionId === execution.execution_id &&
		conversation.sandbox === undefined &&
		execution.sandbox_id === null &&
		conversation.principal_type === "user" &&
		fields.ownerId === conversation.actor_id &&
		(["web", "api", "api:user"].includes(conversation.channel_id) ||
			conversation.channel_id.startsWith("wecom_app:") ||
			conversation.channel_id.startsWith("wecom_bot:")) &&
		[fields.serviceId, fields.deviceRef, fields.runtimeRef].every((ref) =>
			validText(ref),
		) &&
		[fields.serviceRevision, fields.bindingRevision].every(
			(value) =>
				typeof value === "number" && Number.isSafeInteger(value) && value > 0,
		) &&
		isDeepStrictEqual(target, execution.personal_runtime_target)
	);
}

export function bindingMatches(
	outbox: OutboxRow,
	payload: ConversationPayload,
	conversation: ConversationRow,
	execution: ExecutionRow,
	purpose:
		| "business"
		| "waiting-cancellation"
		| "waiting-settlement" = "business",
	readOnlyBrowserReceipt = false,
) {
	if (
		!dispatchTargetMatches(conversation, execution, outbox.operation, payload)
	)
		return false;
	const waitingCancellation = purpose !== "business";
	if (
		waitingCancellation &&
		(execution.status !== "waiting" ||
			safeCounter(execution.task_wait_order, 1) === undefined ||
			safeCounter(execution.delivery_fence) === undefined ||
			safeCounter(execution.delivery_fence) !==
				safeCounter(outbox.delivery_fence) ||
			!executionUnsent(execution, conversation) ||
			outbox.operation !== "conversation.turn.submit.v1" ||
			payload.metadataRecovery !== undefined ||
			payload.turnId !== execution.turn_id)
	)
		return false;
	const generation = safeCounter(conversation.session_generation, 1);
	const executionGeneration = safeCounter(execution.session_generation, 1);
	const executionModelRevision =
		execution.model_configuration_revision === null
			? null
			: safeCounter(execution.model_configuration_revision, 1);
	const selectedOperation = operation(outbox.operation);
	const browserHandoff =
		selectedOperation === "conversation.browser.handoff.v1";
	const executionSelectionValid =
		executionModelRevision !== undefined &&
		new Set([
			executionModelRevision === null,
			execution.model_option_id === null,
			execution.reasoning_level === null,
		]).size === 1 &&
		(execution.model_option_id === null ||
			validText(execution.model_option_id)) &&
		(execution.reasoning_level === null ||
			validText(execution.reasoning_level));
	return (
		outbox.scope_type === "conversation" &&
		outbox.scope_id === payload.conversationId &&
		outbox.operation === selectedOperation &&
		conversation.id === payload.conversationId &&
		execution.execution_id === payload.executionId &&
		execution.conversation_id === conversation.id &&
		conversation.agent_id === execution.agent_id &&
		conversation.actor_id === execution.actor_id &&
		conversation.principal_type === execution.principal_type &&
		conversation.channel_id === execution.channel_id &&
		(!browserHandoff ||
			(payload.agentId === execution.agent_id &&
				payload.actorId === execution.actor_id &&
				payload.channelId === execution.channel_id &&
				payload.turnId === execution.turn_id &&
				(payload.deliveryFence === safeCounter(execution.delivery_fence) ||
					(readOnlyBrowserReceipt &&
						payload.deliveryFence !== undefined &&
						payload.deliveryFence < Number(execution.delivery_fence))) &&
				payload.browserHandoff !== undefined)) &&
		(waitingCancellation ||
			payload.metadataRecovery !== undefined ||
			conversation.authorization_revision ===
				execution.authorization_revision) &&
		generation === payload.sessionGeneration &&
		executionGeneration === payload.sessionGeneration &&
		(waitingCancellation ||
			payload.metadataRecovery !== undefined ||
			conversation.status !== "unavailable") &&
		validText(outbox.trace_id) &&
		validText(outbox.request_id) &&
		executionSelectionValid &&
		(browserHandoff ||
			// Legacy native payloads do not carry model selection. The immutable
			// Execution row owns the Skill's frozen default tuple.
			(selectedOperation === "conversation.native-capability.invoke.v1" &&
				payload.nativeCapability?.capabilityKind === "skill") ||
			selectedOperation === "conversation.turn.stop.v1" ||
			(payload.modelConfigurationRevision === executionModelRevision &&
				payload.modelOptionId === execution.model_option_id &&
				payload.reasoningLevel === execution.reasoning_level))
	);
}

function claimMatchesState(
	claim: ConversationDispatchClaimV1,
	state: DispatchState,
) {
	const payload = exactPayload(state.outbox.payload, claim.operation);
	const key = executionKeyProjection(state.execution);
	const principal = executionPrincipalProjection(state.execution);
	if (
		!payload ||
		!dispatchTargetMatches(
			state.conversation,
			state.execution,
			claim.operation,
			payload,
		) ||
		!isDeepStrictEqual(claim.sandbox, state.conversation.sandbox) ||
		principal.kind !== (claim.principal?.kind ?? "user") ||
		principal.id !== (claim.principal?.id ?? claim.actorId) ||
		state.conversation.principal_type !== principal.kind ||
		claim.executionSource !== key.executionSource ||
		!isDeepStrictEqual(claim.relayKeyBinding, key.relayKeyBinding) ||
		!isDeepStrictEqual(
			claim.externalServiceBinding,
			key.externalServiceBinding,
		) ||
		JSON.stringify(payload.metadataRecovery) !==
			JSON.stringify(claim.metadataRecovery) ||
		(claim.metadataRecovery &&
			(!terminal(state.execution.status) ||
				!state.execution.last_runtime_cursor))
	)
		return false;
	const outboxFence = safeCounter(state.outbox.delivery_fence, 1);
	const browserHandoff = claim.operation === "conversation.browser.handoff.v1";
	const generation = safeCounter(state.conversation.session_generation, 1);
	const executionGeneration = safeCounter(
		state.execution.session_generation,
		1,
	);
	const executionFence = safeCounter(state.execution.delivery_fence);
	const modelConfigurationRevision =
		state.execution.model_configuration_revision === null
			? null
			: safeCounter(state.execution.model_configuration_revision, 1);
	return (
		state.outbox.status === "processing" &&
		state.outbox.lease_owner === claim.leaseOwner &&
		state.outbox.lease_expires_at !== null &&
		state.outbox.lease_expires_at.getTime() >
			state.outbox.decision_at.getTime() &&
		outboxFence === claim.deliveryFence &&
		state.outbox.operation === claim.operation &&
		state.outbox.scope_type === "conversation" &&
		state.outbox.scope_id === claim.conversationId &&
		state.conversation.id === claim.conversationId &&
		state.conversation.agent_id === claim.agentId &&
		state.conversation.actor_id === claim.actorId &&
		state.conversation.channel_id === claim.channelId &&
		(claim.metadataRecovery !== undefined ||
			state.conversation.authorization_revision ===
				claim.authorizationRevision) &&
		state.execution.execution_id === claim.executionId &&
		state.execution.conversation_id === claim.conversationId &&
		state.execution.agent_id === claim.agentId &&
		state.execution.actor_id === claim.actorId &&
		state.execution.channel_id === claim.channelId &&
		state.execution.turn_id === claim.turnId &&
		state.execution.authorization_revision === claim.authorizationRevision &&
		generation === claim.sessionGeneration &&
		executionGeneration === claim.sessionGeneration &&
		executionFence === claim.executionDeliveryFence &&
		(browserHandoff ||
			(modelConfigurationRevision === claim.modelConfigurationRevision &&
				state.execution.model_option_id === claim.modelOptionId &&
				state.execution.reasoning_level === claim.reasoningLevel)) &&
		(claim.nativeCapability === undefined ||
			(claim.nativeCapability.agentId === claim.agentId &&
				claim.nativeCapability.actorId === claim.actorId &&
				claim.nativeCapability.channelId === claim.channelId &&
				claim.nativeCapability.turnId === claim.turnId)) &&
		(claim.browserHandoff === undefined ||
			isDeepStrictEqual(claim.browserHandoff, payload.browserHandoff))
	);
}

export async function ownedState(
	transaction: Transaction,
	claim: ConversationDispatchClaimV1,
	allowStopChange = false,
): Promise<DispatchState | undefined> {
	const outbox = await lockOutbox(
		transaction,
		claim.itemId,
		claim.conversationId,
	);
	if (!outbox) return undefined;
	const conversation = await lockConversation(
		transaction,
		claim.conversationId,
	);
	const execution = await lockExecution(
		transaction,
		claim.conversationId,
		claim.executionId,
	);
	if (!conversation || !execution) return undefined;
	const state = { outbox, conversation, execution };
	if (!claimMatchesState(claim, state)) return undefined;
	await observeStopConfirmationTimeout(transaction, state, claim.leaseOwner);
	const stop = await readStop(transaction, claim.executionId);
	return allowStopChange ||
		claim.metadataRecovery !== undefined ||
		(stop?.status === "submitted") === claim.stopPending
		? state
		: undefined;
}

function transitionAllowed(
	state: DispatchState,
	transition: ConversationDispatchStateTransitionV1,
) {
	// Only prepareRuntimeDispatch can reserve new Agent capacity. A later event
	// or retry must never turn an occupied execution back into unreserved waiting.
	if (
		((state.execution.status === "submitted" ||
			state.execution.status === "waiting") &&
			(transition.executionStatus === "unknown" ||
				transition.executionStatus === "processing")) ||
		(state.execution.status !== "submitted" &&
			transition.executionStatus === "submitted")
	)
		return false;
	if (
		terminal(state.execution.status) &&
		transition.executionStatus !== undefined &&
		transition.executionStatus !== state.execution.status
	) {
		return false;
	}
	if (
		state.conversation.status === "unavailable" &&
		transition.conversationStatus !== undefined &&
		transition.conversationStatus !== "unavailable"
	) {
		return false;
	}
	return true;
}

export async function applyTransition(
	transaction: Transaction,
	state: DispatchState,
	claim: ConversationDispatchClaimV1,
	transition: ConversationDispatchStateTransitionV1,
) {
	if (!transitionAllowed(state, transition)) throw new StaleDispatchLease();
	let effectiveTransition = transition;
	if (effectiveTransition.executionStatus === "processing") {
		const [stop] = await transaction<{ confirmation_timed_out: boolean }[]>`
			select confirmation_timed_out_at is not null as confirmation_timed_out
			from platform.conversation_stops
			where execution_id = ${claim.executionId}
		`;
		effectiveTransition = {
			...effectiveTransition,
			executionStatus: decideConversationStopConfirmationStatusV1({
				executionStatus: effectiveTransition.executionStatus,
				confirmationTimedOut: stop?.confirmation_timed_out === true,
			}),
		};
	}
	if (effectiveTransition.executionStatus !== undefined) {
		const rows = await transaction<{ execution_id: string }[]>`
			update platform.conversation_executions
			set status = ${effectiveTransition.executionStatus}, updated_at = clock_timestamp()
			where execution_id = ${claim.executionId}
				and conversation_id = ${claim.conversationId}
				and session_generation = ${claim.sessionGeneration}
				and delivery_fence = ${claim.executionDeliveryFence}
				and status = ${state.execution.status}
			returning execution_id
		`;
		if (rows.length !== 1) throw new StaleDispatchLease();
		state.execution.status = effectiveTransition.executionStatus;
		if (
			effectiveTransition.executionStatus === "failed" ||
			effectiveTransition.executionStatus === "unknown"
		)
			await insertPlatformExecutionStatus(
				transaction,
				claim.conversationId,
				claim.executionId,
				effectiveTransition.executionStatus,
			);
	}
	if (effectiveTransition.conversationStatus !== undefined) {
		const rows = await transaction<{ id: string }[]>`
			update platform.conversations
			set status = ${effectiveTransition.conversationStatus}, updated_at = clock_timestamp()
			where id = ${claim.conversationId}
				and session_generation = ${claim.sessionGeneration}
				and authorization_revision = ${claim.authorizationRevision}
				and status = ${state.conversation.status}
			returning id
		`;
		if (rows.length !== 1) throw new StaleDispatchLease();
		state.conversation.status = effectiveTransition.conversationStatus;
	}
}

async function insertAttemptEvent(
	transaction: Transaction,
	state: DispatchState,
	status: "retry_scheduled" | "succeeded" | "failed",
	errorCode?: string,
) {
	await transaction`
		insert into platform.persisted_events
			(event_id, stream_id, sequence, stream_cursor, event_type, payload,
			 trace_id, occurred_at)
		values
			(${`outbox:${state.outbox.id}:${state.outbox.delivery_fence}`},
			 ${`outbox:${state.outbox.id}`}, ${state.outbox.delivery_fence},
			 ${state.outbox.delivery_fence}, ${`outbox.${status}`},
			 jsonb_strip_nulls(jsonb_build_object(
				'attemptCount', ${state.outbox.attempt_count}::int,
				'deliveryFence', ${String(state.outbox.delivery_fence)}::text,
				'errorCode', ${errorCode ?? null}::text
			 )), ${state.outbox.trace_id}, clock_timestamp())
	`;
}

export async function closeOutbox(
	transaction: Transaction,
	state: DispatchState,
	claim: ConversationDispatchClaimV1,
	status: "succeeded" | "failed",
	errorCode?: string,
) {
	const rows = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set status = ${status}, lease_owner = null, lease_expires_at = null,
			updated_at = clock_timestamp()
		where id = ${claim.itemId} and status = 'processing'
			and lease_owner = ${claim.leaseOwner}
			and delivery_fence = ${claim.deliveryFence}
			and lease_expires_at > clock_timestamp()
		returning id
	`;
	if (rows.length !== 1) throw new StaleDispatchLease();
	await insertAttemptEvent(transaction, state, status, errorCode);
}

export async function insertPlatformExecutionStatusForFailure(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
	status: "failed" | "unknown",
) {
	await insertPlatformExecutionStatus(
		transaction,
		conversationId,
		executionId,
		status,
	);
}

export async function retryOutbox(
	transaction: Transaction,
	state: DispatchState,
	claim: ConversationDispatchClaimV1,
	retryDelayMs: number,
	errorCode: string,
) {
	const rows = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set status = 'retry_scheduled',
			available_at = clock_timestamp() +
				(${retryDelayMs}::bigint * interval '1 millisecond'),
			lease_owner = null, lease_expires_at = null, updated_at = clock_timestamp()
		where id = ${claim.itemId} and status = 'processing'
			and lease_owner = ${claim.leaseOwner}
			and delivery_fence = ${claim.deliveryFence}
			and lease_expires_at > clock_timestamp()
		returning id
	`;
	if (rows.length !== 1) throw new StaleDispatchLease();
	await insertAttemptEvent(transaction, state, "retry_scheduled", errorCode);
}

export async function renewLease(
	transaction: Transaction,
	claim: ConversationDispatchClaimV1,
	leaseDurationMs: number,
) {
	const rows = await transaction<{ id: string }[]>`
		update platform.outbox_items
		set lease_expires_at = greatest(
			lease_expires_at,
			clock_timestamp() +
				(${leaseDurationMs}::bigint * interval '1 millisecond')
		), updated_at = clock_timestamp()
		where id = ${claim.itemId} and status = 'processing'
			and lease_owner = ${claim.leaseOwner}
			and delivery_fence = ${claim.deliveryFence}
			and lease_expires_at > clock_timestamp()
		returning id
	`;
	if (rows.length !== 1) throw new StaleDispatchLease();
}

export async function transactionResult(
	client: Client,
	work: (transaction: Transaction) => Promise<void>,
) {
	try {
		await databaseOperation(() =>
			client.begin(async (transaction) => {
				await transaction`select set_config('lock_timeout', '5s', true)`;
				await work(transaction);
			}),
		);
		return true;
	} catch (error) {
		if (error instanceof StaleDispatchLease) return false;
		throw error;
	}
}

/** #3375：数据库返回的计数与顺序；非法值按租约失效处理，不做猜测。 */
function queueCount(value: string | number): number {
	const count = Number(value);
	if (!Number.isSafeInteger(count) || count < 0) throw new StaleDispatchLease();
	return count;
}

/**
 * #3375：补充指令转入排队（工程 Spec §12.5）。调用方已持有本次补充指令的租约、Conversation 与原
 * Execution 锁（`ownedState`）。本 Execution 当前认领的补充指令与之后仍待投递的补充指令按受理顺序逐条
 * 转换：为每条消息新建等待 Execution（新的等待顺序与期限，写入与受理排队消息相同），把 Message、附件
 * 与企微回执改为绑定新 Execution，补充指令 outbox 以“已转排队”终结。排队已满或企微回复期限不足以
 * 排队的消息按“排队已满”投递失败；原任务授权已撤销或不再是当前 Agent 授权时按“权限已失效”投递
 * 失败。认领中的那一条不存在或已不是 `submitted` 时视为租约失效。返回认领中那一条的结果；它的
 * outbox 由调用方终结。
 */
export async function queueSupplementMessages(
	transaction: Transaction,
	state: Pick<DispatchState, "execution">,
	claim: Pick<ConversationDispatchClaimV1, "itemId"> | undefined,
	limits: {
		readonly capacity: number;
		readonly agentCapacity?: number;
		readonly waitMs: number;
		readonly replyLeadMs: number;
	},
): Promise<"queued" | "QUEUE_FULL" | "AUTHORIZATION_REVOKED"> {
	const original = state.execution;
	const conversationId = original.conversation_id;
	const sessionGeneration = queueCount(original.session_generation);
	// 与受理排队消息相同的锁顺序：Conversation 锁之后取 Agent 等待顺序锁（§12.5）。
	await transaction`select pg_advisory_xact_lock(pg_catalog.hashtextextended(${`task:agent:${original.agent_id}`}, 0))`;
	const supplements = await transaction<
		{
			id: string;
			trace_id: string;
			request_id: string | null;
			trace_parent: string | null;
			message_id: string;
		}[]
	>`
		select id, trace_id, request_id, trace_parent, payload->>'messageId' as message_id
		from platform.outbox_items
		where scope_type = 'conversation' and scope_id = ${conversationId}
			and operation = 'conversation.turn.supplement.v1'
			and payload->>'executionId' = ${original.execution_id}
			and payload->>'sessionGeneration' = ${String(sessionGeneration)}
			and (id = ${claim?.itemId ?? ""} or status in ('pending', 'retry_scheduled'))
			and (${claim !== undefined} or (status = 'pending' and attempt_count = 0 and delivery_fence = 0))
		order by created_at, id
		for update
	`;
	if (claim && !supplements.some((row) => row.id === claim.itemId))
		throw new StaleDispatchLease();
	const [authorization] = await transaction<
		{ boundary: unknown; current: boolean }[]
	>`
		select record.boundary,
			record.revoked_at is null
				and record.boundary->>'agentAuthorizationRevision' = agent.authorization_revision
				and record.boundary->>'agentAuthorizationRevision' = ${original.authorization_revision}
				as current
		from platform.task_authorization_records record
		join platform.agents agent on agent.id = ${original.agent_id}
		where record.execution_id = ${original.execution_id}
		order by record.id limit 1
	`;
	const [waiting] = await transaction<{ count: string }[]>`
		select count(*)::text as count from platform.conversation_executions
		where conversation_id = ${conversationId} and status = 'waiting'
	`;
	let waitingCount = queueCount(waiting?.count ?? "0");
	const [agentQueue] = await transaction<
		{ last_order: string | null; count: string }[]
	>`
		select max(task_wait_order)::text as last_order,
			count(*) filter (where status = 'waiting')::text as count
		from platform.conversation_executions where agent_id = ${original.agent_id}
	`;
	let lastOrder = queueCount(agentQueue?.last_order ?? "0");
	let agentWaitingCount = queueCount(agentQueue?.count ?? "0");
	let claimedOutcome: "queued" | "QUEUE_FULL" | "AUTHORIZATION_REVOKED" =
		"QUEUE_FULL";
	for (const supplement of supplements) {
		const claimed = supplement.id === claim?.itemId;
		const [message] = await transaction<{ message_id: string }[]>`
			select message_id from platform.conversation_messages
			where message_id = ${supplement.message_id}
				and conversation_id = ${conversationId}
				and execution_id = ${original.execution_id}
				and status = 'submitted'
			for update
		`;
		if (!message) {
			if (claimed) throw new StaleDispatchLease();
			continue;
		}
		// 企微消息的排队期限不晚于该消息回复有效期结束前 30 秒（§14.2.4）；其他渠道为 10 分钟。
		const [deadline] = await transaction<{ value: Date; open: boolean }[]>`
			select limit_at as value, limit_at > clock_timestamp() as open
			from (select least(
				clock_timestamp() + ${limits.waitMs}::bigint * interval '1 millisecond',
				coalesce((select r.expires_at - ${limits.replyLeadMs}::bigint * interval '1 millisecond'
					from platform.wecom_receipts r
					where r.id = ${supplement.request_id ?? ""}
						and r.execution_id = ${original.execution_id}), 'infinity'::timestamptz)
			) as limit_at) bounded
		`;
		const failure =
			authorization?.current !== true
				? ("AUTHORIZATION_REVOKED" as const)
				: waitingCount >= limits.capacity ||
						(limits.agentCapacity !== undefined &&
							agentWaitingCount >= limits.agentCapacity) ||
						deadline?.open !== true
					? ("QUEUE_FULL" as const)
					: undefined;
		if (failure) {
			if (claimed) claimedOutcome = failure;
			await transaction`
				update platform.conversation_messages
				set status = 'failed', failure_code = ${failure},
					updated_at = clock_timestamp()
				where message_id = ${message.message_id} and conversation_id = ${conversationId}
			`;
			if (!claimed)
				await transaction`
					update platform.outbox_items
					set status = 'failed', lease_owner = null, lease_expires_at = null,
						updated_at = clock_timestamp()
					where id = ${supplement.id}
				`;
			continue;
		}
		if (!deadline || !authorization) throw new StaleDispatchLease();
		const executionId = randomUUID();
		const turnId = randomUUID();
		lastOrder += 1;
		waitingCount += 1;
		agentWaitingCount += 1;
		const inserted = await transaction<{ execution_id: string }[]>`
			insert into platform.conversation_executions
				(execution_id, conversation_id, sandbox_id, agent_id, actor_id, principal_type,
				 channel_id, turn_id, status, session_generation, delivery_fence,
				 authorization_revision, model_configuration_revision, model_option_id,
				 reasoning_level, execution_source, relay_key_purpose, relay_key_subject_id,
				 relay_key_id, relay_key_version, task_wait_order, task_wait_deadline,
				 queued_supplement_message_id, last_event_sequence, created_at, updated_at)
			select ${executionId}, conversation_id, sandbox_id, agent_id, actor_id, principal_type,
				channel_id, ${turnId}, 'waiting', session_generation, 0,
				authorization_revision, model_configuration_revision, model_option_id,
				reasoning_level, execution_source, relay_key_purpose, relay_key_subject_id,
				relay_key_id, relay_key_version, ${lastOrder}, ${deadline.value},
				${message.message_id}, 1, clock_timestamp(), clock_timestamp()
			from platform.conversation_executions
			where execution_id = ${original.execution_id}
			returning execution_id
		`;
		if (inserted.length !== 1) throw new StaleDispatchLease();
		// 与受理排队消息相同：新 Execution 带上原发送者已核对的任务授权边界与审计。
		await insertTaskAuthorization(transaction, {
			executionId,
			boundary: authorization.boundary as TaskAuthorizationBoundaryV1,
			traceId: supplement.trace_id,
			requestId: supplement.request_id ?? supplement.trace_id,
		});
		const [cursor] = await transaction<{ value: string }[]>`
			update platform.conversations
			set last_conversation_cursor = last_conversation_cursor + 1,
				updated_at = greatest(updated_at, clock_timestamp())
			where id = ${conversationId}
			returning last_conversation_cursor::text as value
		`;
		if (!cursor) throw new StaleDispatchLease();
		const eventId = randomUUID();
		const event = { type: "task.status", status: "waiting" } as const;
		await transaction`
			insert into platform.conversation_events
				(event_id, conversation_id, execution_id, adapter_event_key, sequence,
				 conversation_cursor, event_type, event_payload, event_digest, source,
				 runtime_cursor, occurred_at)
			values (${eventId}, ${conversationId}, ${executionId}, ${`platform:${eventId}`},
				1, ${cursor.value}, ${event.type}, ${transaction.json(event)},
				${createHash("sha256").update(JSON.stringify(event)).digest("hex")},
				'platform', null, clock_timestamp())
		`;
		await transaction`
			update platform.conversation_messages
			set execution_id = ${executionId}, updated_at = clock_timestamp()
			where message_id = ${message.message_id} and conversation_id = ${conversationId}
		`;
		await transaction`
			update platform.files
			set record = jsonb_set(jsonb_set(record, '{executionId}', to_jsonb(${executionId}::text)),
					'{revision}', to_jsonb((record->>'revision')::bigint + 1)),
				updated_at = clock_timestamp()
			where conversation_id = ${conversationId}
				and record->>'messageId' = ${message.message_id}
				and record->>'executionId' = ${original.execution_id}
		`;
		await transaction`
			insert into platform.outbox_items
				(id, scope_type, scope_id, operation, payload, trace_id, request_id, trace_parent,
				 available_at, created_at, updated_at)
			values (${`conversation:turn:${executionId}`}, 'conversation', ${conversationId},
				'conversation.turn.submit.v1', ${transaction.json({
					schemaVersion: 1,
					conversationId,
					executionId,
					messageId: message.message_id,
					turnId,
					sessionGeneration,
					modelConfigurationRevision:
						original.model_configuration_revision === null
							? null
							: queueCount(original.model_configuration_revision),
					modelOptionId: original.model_option_id,
					reasoningLevel: original.reasoning_level,
				})}, ${supplement.trace_id}, ${supplement.request_id}, ${supplement.trace_parent},
				'infinity'::timestamptz, clock_timestamp(), clock_timestamp())
		`;
		await transaction`
			insert into platform.conversation_audit_events
				(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id,
				 request_id, occurred_at)
			values (${randomUUID()}, ${conversationId}, ${executionId},
				${original.agent_id}, ${original.actor_id}, 'conversation.message.queued',
				${supplement.trace_id}, ${supplement.request_id}, clock_timestamp())
		`;
		// 企微回执随消息改绑新 Execution：原消息的回执不再被视为已合并，各自承担自己的回复。
		await transaction`
			update platform.wecom_receipts
			set execution_id = ${executionId}, updated_at = clock_timestamp()
			where id = ${supplement.request_id ?? ""} and execution_id = ${original.execution_id}
		`;
		if (claimed) claimedOutcome = "queued";
		else
			await transaction`
				update platform.outbox_items
				set status = 'succeeded', lease_owner = null, lease_expires_at = null,
					updated_at = clock_timestamp()
				where id = ${supplement.id}
			`;
	}
	return claimedOutcome;
}
