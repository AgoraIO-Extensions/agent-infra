import { randomUUID } from "node:crypto";
import {
	type ConversationDispatchExecutionStatusV1,
	type CurrentTaskApiUseGrantV1,
	type CurrentTaskApplicationV1,
	type CurrentTaskUserV1,
	captureTaskAuthorizationBoundaryV1,
	conversationStopConfirmationTimeoutMsV1,
	isTaskApiChannelV1,
	parseCurrentTaskUserV1,
	parseStoredTaskAuthorizationBoundaryV1,
	parseTaskAuthorizationBoundaryV1,
	parseTaskPrincipalV1,
	parseTimedOutUnknownStopResolutionInputV1,
	planTaskSystemControlV1,
	planTimedOutUnknownStopResolutionV1,
	type TaskAuthorizationBoundaryV1,
	type TaskPrincipalV1,
	type TimedOutUnknownStopResolutionInputV1,
} from "@agent-infra/platform-core";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { readAgentManagementState } from "./agent-management.js";
import {
	readCurrentTaskApiUseGrantV1,
	readCurrentTaskApplicationV1,
} from "./application-task-authorization.js";
import {
	lockConversation,
	lockExecution,
	lockOutbox,
	sessionRequiresExecutorDrain,
} from "./conversation-dispatch-sql.js";
import { finishWaitingTask } from "./conversation-dispatch-task.js";
import { awaitConversationExecutionQueryV1 } from "./conversation-execution-abort.js";
import {
	completeIdempotency,
	readIdempotency,
	reserveIdempotency,
} from "./conversation-execution-sql.js";
import postgres from "./observed-postgres.js";
import {
	agentConfigurationRevisions,
	agents,
	conversationExecutions,
	conversations,
	taskAuthorizationRecords,
	workloadReconciliations,
} from "./schema.js";
import { persistTaskControl } from "./task-control-record.js";
import { decodePersistedWorkloadStateV1 } from "./workload-reconciliation.js";

export type { TimedOutUnknownStopResolutionInputV1 } from "@agent-infra/platform-core";

export class TaskAuthorizationStoreError extends Error {
	readonly code: "idempotency_conflict" | undefined;
	constructor(code?: "idempotency_conflict") {
		super("Task authorization persistence is unavailable");
		this.code = code;
	}
}

type JsonValue = Parameters<ReturnType<typeof postgres>["json"]>[0];

/** Part of the existing task acceptance transaction, before its result is returned. */
export async function insertTaskAuthorization(
	transaction: postgres.TransactionSql,
	input: {
		executionId: string;
		boundary: TaskAuthorizationBoundaryV1 | undefined;
		traceId: string;
		requestId: string;
	},
): Promise<void> {
	// Old callers keep their original records. Trusted dispatch rejects missing provenance.
	if (input.boundary === undefined) return;
	const boundary = parseTaskAuthorizationBoundaryV1(input.boundary);
	const [binding] = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<
			{
				agent_id: string;
				actor_id: string;
				channel_id: string;
				principal_type: string;
				execution_authorization_revision: string;
				authorization_revision: string;
			}[]
		>`
		select execution.agent_id, execution.actor_id, execution.channel_id, execution.principal_type,
			execution.authorization_revision as execution_authorization_revision, agent.authorization_revision
		from platform.conversation_executions execution
		join platform.agents agent on agent.id = execution.agent_id
		join platform.conversations conversation on conversation.id = execution.conversation_id
			and conversation.agent_id = execution.agent_id
			and conversation.actor_id = execution.actor_id
			and conversation.channel_id = execution.channel_id
			and conversation.principal_type = execution.principal_type
		where execution.execution_id = ${input.executionId}
		for share of agent
	`,
	);
	if (
		!binding ||
		boundary.principal.kind !== binding.principal_type ||
		(boundary.principal.kind === "application" &&
			!isTaskApiChannelV1(boundary.channelId, boundary.principal) &&
			boundary.channelId !== "eval") ||
		boundary.principal.id !== binding.actor_id ||
		boundary.agentId !== binding.agent_id ||
		boundary.channelId !== binding.channel_id ||
		boundary.agentAuthorizationRevision !== binding.authorization_revision ||
		boundary.agentAuthorizationRevision !==
			binding.execution_authorization_revision
	)
		throw new TaskAuthorizationStoreError();
	const recordId = randomUUID();
	await awaitConversationExecutionQueryV1(
		transaction,
		transaction`
		insert into platform.task_authorization_records (id, execution_id, boundary)
		values (${recordId}, ${input.executionId}, ${transaction.json(boundary as unknown as JsonValue)})
	`,
	);
	await awaitConversationExecutionQueryV1(
		transaction,
		transaction`
		insert into platform.audit_events (id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
		values (${randomUUID()}, ${input.traceId}, ${boundary.principal.kind}, ${boundary.principal.id}, 'task.authorization.accepted', 'execution', ${input.executionId}, 'succeeded', ${input.requestId}, ${boundary.agentId}, ${transaction.json({ authorizationRecordId: recordId, identityRevision: boundary.identityRevision, agentAuthorizationRevision: boundary.agentAuthorizationRevision })})
	`,
	);
}

/** Uses a trusted caller's existing READ COMMITTED transaction and lock budget.
 * The caller owns authorization, commit and rollback; no transaction is opened here.
 */
export async function recordTaskSystemControlInTransactionV1(
	transaction: postgres.TransactionSql,
	input: Parameters<PostgresTaskAuthorizationStoreV1["recordControl"]>[0],
): Promise<{ controlRecordId: string }> {
	const [isolation] = await transaction`show transaction_isolation`;
	if (isolation?.transaction_isolation !== "read committed")
		throw new TaskAuthorizationStoreError();
	await transaction`
					select a.id from platform.agents a join platform.conversation_executions e on e.agent_id = a.id
					where e.execution_id = ${input.executionId} for share of a
				`;
	const [initialExecution] = await transaction<{ status: string }[]>`
					select status from platform.conversation_executions where execution_id = ${input.executionId}
				`;
	const [original] = await transaction<{ id: string }[]>`
					select id from platform.outbox_items
					where scope_type = 'conversation' and payload->>'executionId' = ${input.executionId}
						and operation in ('conversation.turn.submit.v1', 'conversation.turn.regenerate.v1')
				`;
	// Waiting dispatch and cancellation lock Conversation before the original Outbox.
	const outbox =
		initialExecution?.status === "waiting" && original
			? await lockOutbox(transaction, original.id)
			: undefined;
	if (outbox) {
		// READ COMMITTED: dispatch may finish while this command waits for O.
		const [waitingExecution] = await transaction<{ status: string }[]>`
						select status from platform.conversation_executions where execution_id = ${input.executionId}
					`;
		if (waitingExecution?.status !== "waiting")
			throw new TaskAuthorizationStoreError();
	}
	const [conversation] = await transaction<
		{
			id: string;
			principal_type: string;
			actor_id: string;
			agent_id: string;
			channel_id: string;
		}[]
	>`select conversation.id, conversation.principal_type, conversation.actor_id,
					conversation.agent_id, conversation.channel_id
					from platform.conversations conversation
					join platform.conversation_executions execution on execution.conversation_id = conversation.id
					where execution.execution_id = ${input.executionId} for update of conversation`;
	if (!conversation) throw new TaskAuthorizationStoreError();
	const [execution] = await transaction<
		{
			conversation_id: string;
			session_generation: number | string;
			status: ConversationDispatchExecutionStatusV1 | "waiting";
			agent_id: string;
			actor_id: string;
			principal_type: string;
			channel_id: string;
			authorization_revision: string;
		}[]
	>`select conversation_id, session_generation, status, agent_id, actor_id, principal_type, channel_id, authorization_revision from platform.conversation_executions where execution_id = ${input.executionId} for update`;
	if (
		!execution ||
		execution.conversation_id !== conversation.id ||
		execution.principal_type !== conversation.principal_type ||
		execution.actor_id !== conversation.actor_id ||
		execution.agent_id !== conversation.agent_id ||
		execution.channel_id !== conversation.channel_id
	)
		throw new TaskAuthorizationStoreError();
	const principal = parseTaskPrincipalV1({
		kind: execution.principal_type,
		id: execution.actor_id,
	});
	const [record] = await transaction<{ id: string; boundary: unknown }[]>`
					select id, boundary from platform.task_authorization_records
					where execution_id = ${input.executionId} and id = ${input.authorizationRecordId} for update
				`;
	if (!record) throw new TaskAuthorizationStoreError();
	const boundary = parseStoredTaskAuthorizationBoundaryV1(record.boundary);
	const plan = planTaskSystemControlV1({
		reason: input.reason,
		workerId: input.workerId,
		boundary,
		execution: {
			executionId: input.executionId,
			conversationId: execution.conversation_id,
			sessionGeneration: Number(execution.session_generation),
			actorId: execution.actor_id,
			principal,
			agentId: execution.agent_id,
			channelId: execution.channel_id,
			authorizationRevision: execution.authorization_revision,
			status: execution.status,
		},
	});
	if (plan.workerId !== input.workerId) throw new TaskAuthorizationStoreError();
	if (
		execution.status === "waiting" &&
		["stop", "authorization_revoked"].includes(input.reason)
	) {
		const waitingConversation = await lockConversation(
			transaction,
			execution.conversation_id,
		);
		const waiting = await lockExecution(
			transaction,
			execution.conversation_id,
			input.executionId,
		);
		if (!outbox || !waitingConversation || !waiting)
			throw new TaskAuthorizationStoreError();
		await finishWaitingTask(
			transaction,
			{ outbox, conversation: waitingConversation, execution: waiting },
			"cancelled",
			input.reason === "stop" ? "TASK_CANCELLED" : "AUTHORIZATION_REVOKED",
			input.workerId,
		);
	}
	if (plan.ensureStop) {
		const [stop] = await transaction<
			{ stop_request_id: string }[]
		>`select stop_request_id from platform.conversation_stops where execution_id = ${input.executionId}`;
		const executorDrainRequired = await sessionRequiresExecutorDrain(
			transaction,
			execution.conversation_id,
			Number(execution.session_generation),
		);
		if (stop && executorDrainRequired)
			await transaction`update platform.conversation_stops set executor_drain_required = true
				where execution_id = ${input.executionId} and status = 'submitted' and not executor_drain_required`;
		if (!stop) {
			const stopRequestId = randomUUID();
			await transaction`insert into platform.conversation_stops
				(execution_id, stop_request_id, status, confirmation_deadline, created_at, updated_at, executor_drain_required)
				values (${input.executionId}, ${stopRequestId}, 'submitted', now() + (${conversationStopConfirmationTimeoutMsV1}::bigint * interval '1 millisecond'), now(), now(), ${executorDrainRequired})`;
			await transaction`
							insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id)
							values (${`conversation:stop:${stopRequestId}`}, 'conversation', ${execution.conversation_id}, 'conversation.turn.stop.v1', ${transaction.json({ schemaVersion: 1, conversationId: execution.conversation_id, executionId: input.executionId, sessionGeneration: Number(execution.session_generation), stopRequestId })}, ${input.traceId}, ${input.requestId})
						`;
		}
	}
	return persistTaskControl(transaction, {
		plan,
		authorizationRecordId: record.id,
		agentId: boundary.agentId,
		traceId: input.traceId,
		requestId: input.requestId,
	});
}

export interface TimedOutUnknownStopResolutionResultV1 {
	readonly schemaVersion: 1;
	readonly status: "resolved";
	readonly conversationId: string;
	readonly executionId: string;
	readonly stopRequestId: string;
	readonly controlRecordId: string;
	readonly replayed: boolean;
}

const timedOutUnknownStopCommand = "conversation.unknown-stop.resolve";

/**
 * Resolve one timed-out unknown stop using the existing Task system-control
 * writer. The caller must already have established the operator identity; all
 * target facts and writes are checked in this transaction.
 */
export async function resolveTimedOutUnknownStopInTransactionV1(
	transaction: postgres.TransactionSql,
	rawInput: TimedOutUnknownStopResolutionInputV1,
): Promise<TimedOutUnknownStopResolutionResultV1> {
	const input = parseTimedOutUnknownStopResolutionInputV1(rawInput);
	const [isolation] = await transaction<{ transaction_isolation: string }[]>`
		show transaction_isolation
	`;
	if (isolation?.transaction_isolation !== "read committed")
		throw new TaskAuthorizationStoreError();
	const scope = {
		scopeType: "conversation",
		scopeId: input.conversationId,
		actorId: input.operatorId,
		commandType: timedOutUnknownStopCommand,
		key: input.idempotencyKey,
	};
	const existing = await readIdempotency(transaction, scope);
	if (existing) {
		if (existing.request_digest !== input.requestDigest)
			throw new TaskAuthorizationStoreError("idempotency_conflict");
		if (existing.status !== "completed" || !existing.result)
			throw new TaskAuthorizationStoreError();
		return {
			...(existing.result as TimedOutUnknownStopResolutionResultV1),
			replayed: true,
		};
	}
	const occurredAt = new Date();
	const reservationId = await reserveIdempotency(transaction, {
		...scope,
		requestDigest: input.requestDigest,
		occurredAt,
	});
	if (!reservationId) {
		const raced = await readIdempotency(transaction, scope);
		if (
			!raced ||
			raced.request_digest !== input.requestDigest ||
			raced.status !== "completed" ||
			!raced.result
		)
			throw new TaskAuthorizationStoreError(
				raced?.request_digest !== input.requestDigest
					? "idempotency_conflict"
					: undefined,
			);
		return {
			...(raced.result as TimedOutUnknownStopResolutionResultV1),
			replayed: true,
		};
	}
	const [conversation] = await transaction<
		{
			id: string;
			agent_id: string;
			actor_id: string;
			principal_type: string;
			channel_id: string;
			status: string;
		}[]
	>`
		select id, agent_id, actor_id, principal_type, channel_id, status
		from platform.conversations where id = ${input.conversationId} for update
	`;
	const [execution] = await transaction<
		{
			execution_id: string;
			conversation_id: string;
			agent_id: string;
			actor_id: string;
			principal_type: string;
			channel_id: string;
			session_generation: string;
			status: ConversationDispatchExecutionStatusV1;
			authorization_revision: string;
		}[]
	>`
		select execution_id, conversation_id, agent_id, actor_id, principal_type,
			channel_id, session_generation::text, status, authorization_revision
		from platform.conversation_executions
		where execution_id = ${input.executionId} for update
	`;
	const [agent] = await transaction<{ id: string }[]>`
		select id from platform.agents where id = ${execution?.agent_id ?? ""} for update
	`;
	const [stop] = await transaction<
		{
			stop_request_id: string;
			status: string;
			confirmation_timed_out_at: Date | null;
			executor_drain_required: boolean;
		}[]
	>`
		select stop_request_id, status, confirmation_timed_out_at, executor_drain_required
		from platform.conversation_stops
		where execution_id = ${input.executionId}
			and stop_request_id = ${input.stopRequestId}
		for update
	`;
	if (!conversation || !execution || !agent || !stop)
		throw new TaskAuthorizationStoreError();
	// A timeout is not an executor proof. Only Runtime terminal evidence or
	// the existing verified retirement flow may release a held execution.
	if (
		stop.executor_drain_required ||
		(await sessionRequiresExecutorDrain(
			transaction,
			input.conversationId,
			input.sessionGeneration,
		))
	)
		throw new TaskAuthorizationStoreError();
	const resolution = planTimedOutUnknownStopResolutionV1({
		command: input,
		agentId: agent.id,
		conversation: {
			id: conversation.id,
			agentId: conversation.agent_id,
			actorId: conversation.actor_id,
			principalType: conversation.principal_type,
			channelId: conversation.channel_id,
			status: conversation.status,
		},
		execution: {
			executionId: execution.execution_id,
			conversationId: execution.conversation_id,
			agentId: execution.agent_id,
			actorId: execution.actor_id,
			principalType: execution.principal_type,
			channelId: execution.channel_id,
			sessionGeneration: Number(execution.session_generation),
			status: execution.status,
		},
		stop: {
			stopRequestId: stop.stop_request_id,
			status: stop.status,
			confirmationTimedOut: stop.confirmation_timed_out_at !== null,
		},
	});
	const [record] = await transaction<{ id: string; boundary: unknown }[]>`
		select id, boundary from platform.task_authorization_records
		where execution_id = ${input.executionId} for update
	`;
	if (!record) throw new TaskAuthorizationStoreError();
	const principal = parseTaskPrincipalV1({
		kind: execution.principal_type,
		id: execution.actor_id,
	});
	const boundary = parseStoredTaskAuthorizationBoundaryV1(record.boundary);
	const plan = planTaskSystemControlV1({
		reason: "recovery",
		workerId: `platform-ops:${input.operatorId}`,
		boundary,
		execution: {
			executionId: execution.execution_id,
			conversationId: execution.conversation_id,
			sessionGeneration: Number(execution.session_generation),
			actorId: execution.actor_id,
			principal,
			agentId: execution.agent_id,
			channelId: execution.channel_id,
			authorizationRevision: execution.authorization_revision,
			status: execution.status,
		},
	});
	const control = await persistTaskControl(transaction, {
		plan,
		authorizationRecordId: record.id,
		agentId: execution.agent_id,
		traceId: input.traceId,
		requestId: input.requestId,
	});
	const [failed] = await transaction<{ execution_id: string }[]>`
		update platform.conversation_executions
		set status = 'failed', updated_at = clock_timestamp()
		where execution_id = ${input.executionId}
			and status = 'unknown'
			and session_generation = ${input.sessionGeneration}
		returning execution_id
	`;
	if (!failed) throw new TaskAuthorizationStoreError();
	const [unavailable] = await transaction<{ id: string }[]>`
		update platform.conversations
		set status = 'unavailable', updated_at = clock_timestamp()
		where id = ${input.conversationId}
			and session_generation = ${input.sessionGeneration}
		returning id
	`;
	if (!unavailable) throw new TaskAuthorizationStoreError();
	const [completedStop] = await transaction<{ execution_id: string }[]>`
		update platform.conversation_stops
		set status = 'completed', updated_at = clock_timestamp()
		where execution_id = ${input.executionId}
			and stop_request_id = ${input.stopRequestId}
			and status = 'submitted'
		returning execution_id
	`;
	if (!completedStop) throw new TaskAuthorizationStoreError();
	await transaction`
		update platform.outbox_items
		set status = 'failed', lease_owner = null, lease_expires_at = null,
			updated_at = clock_timestamp()
		where scope_type = 'conversation'
			and scope_id = ${input.conversationId}
			and payload->>'executionId' = ${input.executionId}
			and status in ('pending', 'processing', 'retry_scheduled')
	`;
	const result: TimedOutUnknownStopResolutionResultV1 = {
		schemaVersion: 1,
		status: "resolved",
		conversationId: resolution.conversationId,
		executionId: resolution.executionId,
		stopRequestId: resolution.stopRequestId,
		controlRecordId: control.controlRecordId,
		replayed: false,
	};
	await completeIdempotency(transaction, reservationId, result, occurredAt);
	return result;
}

export class PostgresTaskAuthorizationStoreV1 {
	readonly #client;
	readonly #queryClient;
	readonly #database;
	constructor(options: { databaseUrl: string }) {
		this.#client = postgres(options.databaseUrl, { max: 5 });
		// Drizzle configures JSON codecs for its own values; raw postgres transactions
		// keep a separate pool so json() retains the postgres serialization contract.
		this.#queryClient = postgres(options.databaseUrl, { max: 5 });
		this.#database = drizzle(this.#queryClient);
	}

	async resolveTimedOutUnknownStop(
		input: TimedOutUnknownStopResolutionInputV1,
	): Promise<TimedOutUnknownStopResolutionResultV1> {
		try {
			return await this.#client.begin((transaction) =>
				resolveTimedOutUnknownStopInTransactionV1(transaction, input),
			);
		} catch (error) {
			if (error instanceof TaskAuthorizationStoreError) throw error;
			throw new TaskAuthorizationStoreError();
		}
	}

	/** Capture current access and its Agent revision from one consistent database snapshot. */
	async captureUserBoundary(input: {
		user: CurrentTaskUserV1;
		agentId: string;
		channelId: string;
	}): Promise<TaskAuthorizationBoundaryV1 | null> {
		const user = parseCurrentTaskUserV1(input.user);
		try {
			return await this.#database.transaction(
				async (transaction) => {
					const management = await readAgentManagementState(
						transaction,
						input.agentId,
					);
					const [agent] = await transaction
						.select({ authorizationRevision: agents.authorizationRevision })
						.from(agents)
						.where(eq(agents.id, input.agentId));
					if (!management || !agent?.authorizationRevision) return null;
					return captureTaskAuthorizationBoundaryV1({
						principal: { kind: "user", id: user.userId },
						user,
						agent: management,
						channelId: input.channelId,
						agentAuthorizationRevision: agent.authorizationRevision,
					});
				},
				{ isolationLevel: "repeatable read", accessMode: "read only" },
			);
		} catch {
			throw new TaskAuthorizationStoreError();
		}
	}

	/** Current metadata for the original application; the Store owns its existing connection. */
	async readCurrentApplication(input: {
		readonly applicationId: string;
		readonly agentId: string;
	}): Promise<CurrentTaskApplicationV1 | null> {
		try {
			return await this.#client.begin("read only", (transaction) =>
				readCurrentTaskApplicationV1(transaction, input),
			);
		} catch {
			throw new TaskAuthorizationStoreError();
		}
	}

	/** Current explicit API use grant; no credential or Owner lifetime is projected. */
	async readCurrentApiUseGrant(input: {
		readonly principal: TaskPrincipalV1;
		readonly agentId: string;
	}): Promise<CurrentTaskApiUseGrantV1 | null> {
		try {
			return await this.#client.begin("read only", (transaction) =>
				readCurrentTaskApiUseGrantV1(transaction, input),
			);
		} catch {
			throw new TaskAuthorizationStoreError();
		}
	}

	/** Background callers receive metadata only; no task inputs or browser credentials. */
	async readExecution(executionId: string) {
		try {
			return await this.#database.transaction(
				async (transaction) => {
					const [record] = await transaction
						.select()
						.from(taskAuthorizationRecords)
						.where(eq(taskAuthorizationRecords.executionId, executionId));
					if (!record) return null;
					const boundary = parseStoredTaskAuthorizationBoundaryV1(
						record.boundary,
					);
					const agent = await readAgentManagementState(
						transaction,
						boundary.agentId,
					);
					const [execution] = await transaction
						.select({
							// Historical executions can finish on their existing grant and route.
							staleRegistration: sql<boolean>`coalesce(${conversationExecutions.managedRuntimeTarget} is not null and not exists (
								select 1 from platform.runtime_target_registrations r
								where r.agent_id=${conversationExecutions.agentId} and r.source='managed'
									and r.registration=${conversationExecutions.managedRuntimeTarget}->'registration'
							),false)`,
							actorId: conversationExecutions.actorId,
							principalType: conversationExecutions.principalType,
							agentId: conversationExecutions.agentId,
							channelId: conversationExecutions.channelId,
							authorizationRevision:
								conversationExecutions.authorizationRevision,
						})
						.from(conversationExecutions)
						.innerJoin(
							conversations,
							and(
								eq(conversations.id, conversationExecutions.conversationId),
								eq(conversations.agentId, conversationExecutions.agentId),
								eq(conversations.actorId, conversationExecutions.actorId),
								eq(conversations.channelId, conversationExecutions.channelId),
								eq(
									conversations.principalType,
									conversationExecutions.principalType,
								),
							),
						)
						.where(eq(conversationExecutions.executionId, record.executionId));
					if (
						!execution ||
						boundary.principal.kind !== execution.principalType ||
						(boundary.principal.kind === "application" &&
							boundary.channelId !== "eval" &&
							!isTaskApiChannelV1(boundary.channelId, boundary.principal)) ||
						boundary.principal.id !== execution.actorId ||
						boundary.agentId !== execution.agentId ||
						boundary.channelId !== execution.channelId ||
						boundary.agentAuthorizationRevision !==
							execution.authorizationRevision
					)
						throw new TaskAuthorizationStoreError();
					if (!agent) return null;
					// 运行授权按 Runtime 修订比较 Workload：只改渠道的配置修订不使已受理任务
					// 失去运行资格（ADR-0028）。
					const [deployment] = await transaction
						.select({
							// 缺少当前修订行时按“改变了 Runtime 输入”解释，退回配置修订。
							configurationRevision:
								sql<number>`coalesce(${agentConfigurationRevisions.runtimeRevision}, ${agents.currentConfigurationRevision})`.mapWith(
									Number,
								),
							workload: workloadReconciliations.state,
						})
						.from(agents)
						.leftJoin(
							agentConfigurationRevisions,
							and(
								eq(agentConfigurationRevisions.agentId, agents.id),
								eq(
									agentConfigurationRevisions.revision,
									agents.currentConfigurationRevision,
								),
							),
						)
						.leftJoin(
							workloadReconciliations,
							eq(workloadReconciliations.agentId, agents.id),
						)
						.where(eq(agents.id, boundary.agentId));
					if (!deployment) return null;
					const decoded = decodePersistedWorkloadStateV1(
						deployment.workload,
						boundary.agentId,
					);
					return {
						...(execution.staleRegistration
							? { staleManagedRegistration: true as const }
							: {}),
						authorizationRecordId: record.id,
						executionId: record.executionId,
						principal: parseTaskPrincipalV1({
							kind: execution.principalType,
							id: execution.actorId,
						}),
						boundary,
						revokedAt: record.revokedAt,
						agent,
						configurationRevision: deployment.configurationRevision,
						workload: decoded && !decoded.legacy ? decoded.state : null,
					};
				},
				{ isolationLevel: "repeatable read", accessMode: "read only" },
			);
		} catch {
			throw new TaskAuthorizationStoreError();
		}
	}

	/** Persist a system control authority and its required audit atomically. Revocation is permanent. */
	async recordControl(input: {
		executionId: string;
		authorizationRecordId: string;
		reason:
			| "stop"
			| "authorization_revoked"
			| "recovery"
			| "generation_isolation";
		workerId: string;
		traceId: string;
		requestId: string;
	}): Promise<{ controlRecordId: string }> {
		try {
			return await this.#client.begin(async (transaction) => {
				await transaction`set transaction isolation level read committed`;
				await transaction`select set_config('lock_timeout', '5s', true)`;
				return recordTaskSystemControlInTransactionV1(transaction, input);
			});
		} catch {
			throw new TaskAuthorizationStoreError();
		}
	}

	async close(): Promise<void> {
		await Promise.all([this.#client.end(), this.#queryClient.end()]);
	}
}
