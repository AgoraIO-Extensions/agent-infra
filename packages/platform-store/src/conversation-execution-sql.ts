import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	ConversationExecutionAuthorityV1,
	ConversationExecutionConversationStateV1,
	ConversationExecutionStateV1,
	ConversationMessageWritePlanV1,
	ConversationModelConfigurationV1,
	ConversationModelSelectionFallbackWriteV1,
	ConversationModelSelectionWritePlanV1,
	ConversationRegenerationWritePlanV1,
	ConversationStopWritePlanV1,
	SessionSandboxBindingV1,
	WecomAuthorityV1,
} from "@agent-infra/platform-core";
import {
	conversationAttachmentMergeMaxCountV1,
	isBoundWecomChannelV1,
	parseTaskPrincipalV1,
} from "@agent-infra/platform-core";
// 审批后的 Workload 与会话路径显式接收 V3（默认 Relay Key、无模型凭证）配置。
import { decodeVersionedAgentConfigurationRecord as decodeAgentConfigurationRecord } from "./agent-configuration-record.js";
import { awaitConversationExecutionQueryV1 } from "./conversation-execution-abort.js";
import {
	type AgentConfigurationRow,
	activeExecutionStatuses,
	type ConversationRow,
	type ExecutionRow,
	type IdempotencyRow,
	type JsonValue,
	type MessageDecide,
	type ModelSelectionDecide,
	type RegenerationDecide,
	type StopDecide,
	type StopRow,
	safeInteger,
	type Transaction,
	text,
	unavailable,
} from "./conversation-execution-common.js";
import { executionIsTerminal } from "./conversation-execution-plans.js";
import {
	conversationFromRow,
	matchesBinding,
	type parseCreatedResult,
	type parseMessageResult,
	type parseRegenerationResult,
	type parseStopResult,
} from "./conversation-execution-records.js";
import {
	conversationSandboxReadBindingSql,
	readReadySessionSandboxFence,
	readSessionSandboxBinding,
	readSessionSandboxResumable,
} from "./session-sandbox.js";

export async function lockAgentConfiguration(
	transaction: Transaction,
	agentId: string,
	mode: "lock" | "snapshot" = "lock",
): Promise<
	| {
			readonly authorizationRevision: string | null;
			readonly configuration:
				| ReturnType<typeof decodeAgentConfigurationRecord>
				| undefined;
			/**
			 * The configuration document at the current Runtime revision (ADR-0028).
			 * It equals `configuration` except for non-Runtime inputs such as channels.
			 */
			readonly runtimeConfiguration?: ReturnType<
				typeof decodeAgentConfigurationRecord
			>;
			readonly modelConfiguration: ConversationModelConfigurationV1 | undefined;
	  }
	| undefined
> {
	const rows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<AgentConfigurationRow[]>`
		select agent.current_configuration_revision, agent.authorization_revision,
			configuration.configuration, configuration.runtime_revision,
			runtime.configuration as runtime_configuration
		from platform.agents as agent
		left join platform.agent_configuration_revisions as configuration
			on configuration.agent_id = agent.id
			and configuration.revision = agent.current_configuration_revision
		left join platform.agent_configuration_revisions as runtime
			on runtime.agent_id = agent.id
			and runtime.revision = configuration.runtime_revision
		where agent.id = ${agentId}
		limit 1
		${mode === "lock" ? transaction`for share of agent` : transaction``}
	`,
	);
	const row = rows[0];
	if (!row) return undefined;
	if (row.configuration === null) {
		return {
			authorizationRevision: row.authorization_revision,
			configuration: undefined,
			modelConfiguration: undefined,
		};
	}
	try {
		const revision = safeInteger(row.current_configuration_revision, 1);
		const runtimeRevision = safeInteger(row.runtime_revision, 1);
		const configuration = decodeAgentConfigurationRecord(row.configuration);
		const runtimeConfiguration =
			runtimeRevision === revision
				? configuration
				: decodeAgentConfigurationRecord(row.runtime_configuration);
		if (
			configuration.agentId !== agentId ||
			configuration.revision !== revision ||
			runtimeConfiguration.agentId !== agentId ||
			runtimeConfiguration.revision !== runtimeRevision ||
			runtimeRevision > revision ||
			!isDeepStrictEqual(
				configuration.modelConfiguration,
				runtimeConfiguration.modelConfiguration,
			)
		) {
			return unavailable();
		}
		const model = configuration.modelConfiguration;
		return {
			authorizationRevision: row.authorization_revision,
			configuration,
			runtimeConfiguration,
			modelConfiguration: model
				? {
						// Executions pin the Runtime revision that carries this model
						// configuration, which the Workload source revision matches.
						configurationRevision: runtimeRevision,
						options: model.options.map(({ optionId, reasoningLevels }) => ({
							optionId,
							reasoningLevels,
						})),
						defaultOptionId: model.defaultOptionId,
						defaultReasoningLevel: model.defaultReasoningLevel,
					}
				: undefined,
		};
	} catch {
		return unavailable();
	}
}

export type RequestedModelDisplayNameResolverV1 = (model: {
	readonly endpointId: string;
	readonly modelId: string;
}) => Promise<string | null>;

/**
 * 为会话所选选项附上它在不晚于当前修订、且包含它的最新已应用配置修订中的模型（G-07）。
 * 只查本 Agent 的修订；选项已被删除时仍可读。记录缺失或不是有界文本时视为读不到，
 * 回退事件此时记录 null 显示名，不阻断消息受理。
 */
export async function withSelectedModelOption(
	transaction: Transaction,
	agentId: string,
	modelConfiguration: ConversationModelConfigurationV1 | undefined,
	selectedModelOptionId: string | null,
	readDisplayName?: RequestedModelDisplayNameResolverV1,
): Promise<ConversationModelConfigurationV1 | undefined> {
	if (!modelConfiguration || selectedModelOptionId === null)
		return modelConfiguration;
	const rows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<{ model_id: unknown; endpoint_id: unknown }[]>`
		select applied.option->'modelId' as model_id,
			applied.option->'endpointId' as endpoint_id
		from platform.agent_configuration_revisions as configuration
		cross join lateral jsonb_array_elements(
			case
				when jsonb_typeof(configuration.configuration->'modelConfiguration'->'options') = 'array'
					then configuration.configuration->'modelConfiguration'->'options'
				else '[]'::jsonb
			end
		) as applied(option)
		where configuration.agent_id = ${agentId}
			and configuration.revision <= ${modelConfiguration.configurationRevision}
			and applied.option->>'optionId' = ${selectedModelOptionId}
		order by configuration.revision desc
		limit 1
	`,
	);
	const modelId = rows[0]?.model_id;
	if (
		typeof modelId !== "string" ||
		modelId.length === 0 ||
		modelId.includes("\0") ||
		!String.prototype.isWellFormed.call(modelId) ||
		Buffer.byteLength(modelId, "utf8") > 1024
	)
		return modelConfiguration;
	let displayName: string | null | undefined;
	if (readDisplayName) {
		try {
			const value = await readDisplayName({
				endpointId: text(rows[0]?.endpoint_id),
				modelId,
			});
			displayName = value === null ? null : text(value);
		} catch {
			displayName = null;
		}
	}
	return {
		...modelConfiguration,
		selectedOption: {
			optionId: selectedModelOptionId,
			modelId,
			...(displayName === undefined ? {} : { displayName }),
		},
	};
}

export function createIdempotencyScopeId(
	agentId: string,
	channelId: string,
): string {
	return JSON.stringify([agentId, channelId]);
}

export function outboxId(
	operation: "conversation.turn.submit.v1" | "conversation.turn.supplement.v1",
	messageId: string,
	executionId: string,
): string {
	return operation === "conversation.turn.submit.v1"
		? `conversation:turn:${executionId}`
		: `conversation:supplement:${messageId}`;
}

export function isMessagePlan(
	decision: Awaited<ReturnType<MessageDecide>>,
): decision is ConversationMessageWritePlanV1 {
	return !Object.hasOwn(decision, "outcome");
}

export function isModelSelectionPlan(
	decision: Awaited<ReturnType<ModelSelectionDecide>>,
): decision is ConversationModelSelectionWritePlanV1 {
	return !Object.hasOwn(decision, "outcome");
}

export function isRegenerationPlan(
	decision: Awaited<ReturnType<RegenerationDecide>>,
): decision is ConversationRegenerationWritePlanV1 {
	return !Object.hasOwn(decision, "outcome");
}

export function isStopPlan(
	decision: Awaited<ReturnType<StopDecide>>,
): decision is ConversationStopWritePlanV1 {
	return !Object.hasOwn(decision, "outcome");
}

export async function readIdempotency(
	transaction: Transaction,
	input: {
		readonly scopeType: string;
		readonly scopeId: string;
		readonly actorId: string;
		readonly commandType: string;
		readonly key: string;
	},
): Promise<IdempotencyRow | undefined> {
	const rows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<IdempotencyRow[]>`
		select request_digest, status, result
		from platform.idempotency_records
		where scope_type = ${input.scopeType}
			and scope_id = ${input.scopeId}
			and actor_id = ${input.actorId}
			and command_type = ${input.commandType}
			and idempotency_key = ${input.key}
		limit 1
	`,
	);
	return rows[0];
}

export async function reserveIdempotency(
	transaction: Transaction,
	input: {
		readonly scopeType: string;
		readonly scopeId: string;
		readonly actorId: string;
		readonly commandType: string;
		readonly key: string;
		readonly requestDigest: string;
		readonly occurredAt: Date;
	},
): Promise<string | undefined> {
	const id = randomUUID();
	const inserted = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<{ id: string }[]>`
		insert into platform.idempotency_records
			(id, scope_type, scope_id, actor_id, command_type, idempotency_key,
			 request_digest, status, created_at, updated_at)
		values
			(${id}, ${input.scopeType}, ${input.scopeId}, ${input.actorId},
			 ${input.commandType}, ${input.key}, ${input.requestDigest}, 'reserved',
			 ${input.occurredAt}, ${input.occurredAt})
		on conflict (scope_type, scope_id, actor_id, command_type, idempotency_key)
		do nothing
		returning id
	`,
	);
	return inserted[0]?.id;
}

export async function completeIdempotency(
	transaction: Transaction,
	id: string,
	result: unknown,
	occurredAt: Date,
): Promise<void> {
	const completed = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<{ id: string }[]>`
		update platform.idempotency_records
		set status = 'completed', result = ${transaction.json(result as JsonValue)},
			updated_at = ${occurredAt}
		where id = ${id} and status = 'reserved'
		returning id
	`,
	);
	if (completed.length !== 1) unavailable();
}

/** 就绪与“空闲回收待恢复”两项事实；后者只在未就绪时出现（#2239）。 */
async function sandboxReadiness(
	transaction: Transaction,
	conversationId: string,
	sandbox: SessionSandboxBindingV1,
): Promise<{
	readonly sandboxReady: boolean;
	readonly sandboxResumable?: true;
}> {
	const sandboxReady =
		(await readReadySessionSandboxFence(transaction, sandbox)) !== undefined;
	if (sandboxReady) return { sandboxReady };
	return (await readSessionSandboxResumable(transaction, conversationId))
		? { sandboxReady, sandboxResumable: true }
		: { sandboxReady };
}

/** An unallocated hosted conversation cannot acquire command authority through this path. */
async function personalConversation(
	transaction: Transaction,
	conversationId: string,
	executionId?: string,
) {
	const [row] = await transaction<{ valid: boolean }[]>`
		select exists(
			select 1 from platform.conversations c
			where c.id = ${conversationId} and c.personal_runtime_target is not null
				and c.principal_type = 'user' and c.personal_runtime_target->>'ownerId' = c.actor_id
				and not exists (select 1 from platform.session_sandbox_allocations s where s.conversation_id=c.id)
				and (${executionId ?? null}::text is null or exists (
					select 1 from platform.conversation_executions e
					where e.execution_id = ${executionId ?? null} and e.conversation_id=c.id
						and e.agent_id=c.agent_id and e.actor_id=c.actor_id and e.principal_type=c.principal_type
						and e.channel_id=c.channel_id and e.sandbox_id is null
						and e.personal_runtime_target = c.personal_runtime_target
				))
		) as valid`;
	return row?.valid === true;
}

export async function lockConversation(
	transaction: Transaction,
	conversationId: string,
): Promise<ConversationExecutionConversationStateV1 | undefined> {
	const rows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<ConversationRow[]>`
		select id, agent_id, actor_id, channel_id, principal_type, status, session_generation,
			host_session_ref, authorization_revision, last_conversation_cursor,
			selected_model_option_id, selected_reasoning_level, created_at, updated_at
		from platform.conversations where id = ${conversationId} for update
	`,
	);
	const row = rows[0];
	if (!row) return undefined;
	const [pending] = await awaitConversationExecutionQueryV1(
		transaction,
		transaction`select 1 from platform.conversation_generation_tombstones where conversation_id = ${conversationId} and session_generation = ${row.session_generation} and status = 'pending'`,
	);
	const sandbox = await readSessionSandboxBinding(transaction, conversationId);
	if (!sandbox)
		return (await personalConversation(transaction, conversationId))
			? conversationFromRow(row, !!pending)
			: undefined;
	return {
		...conversationFromRow(row, !!pending),
		sandbox,
		...(await sandboxReadiness(transaction, conversationId, sandbox)),
	};
}

export async function lockConversationForRead(
	transaction: Transaction,
	conversationId: string,
): Promise<ConversationExecutionConversationStateV1 | undefined> {
	const rows = await transaction<ConversationRow[]>`
		select c.*
		from platform.conversations c
		left join platform.session_sandbox_allocations s on s.conversation_id = c.id
		where c.id = ${conversationId} and ${transaction.unsafe(conversationSandboxReadBindingSql)}
		for share of c
	`;
	const row = rows[0];
	if (!row) return undefined;
	const [pending] =
		await transaction`select 1 from platform.conversation_generation_tombstones where conversation_id = ${conversationId} and session_generation = ${row.session_generation} and status = 'pending'`;
	const sandbox = await readSessionSandboxBinding(transaction, conversationId);
	if (!sandbox) return conversationFromRow(row, !!pending);
	return {
		...conversationFromRow(row, !!pending),
		sandbox,
		...(await sandboxReadiness(transaction, conversationId, sandbox)),
	};
}

export async function readMessageState(
	transaction: Transaction,
	conversation: ConversationExecutionConversationStateV1,
	readDisplayName?: RequestedModelDisplayNameResolverV1,
	options: {
		readonly queueAdmission?: boolean;
		readonly batchInput?: {
			readonly text: string;
			readonly attachments: number;
			readonly authority: WecomAuthorityV1;
		};
	} = {},
): Promise<ConversationExecutionStateV1> {
	const agent = conversation.sandbox
		? await lockAgentConfiguration(transaction, conversation.agentId)
		: undefined;
	// 回退时要记录原选项显示名，即使该选项已从当前配置删除（G-07）。
	const modelConfiguration = await withSelectedModelOption(
		transaction,
		conversation.agentId,
		agent?.modelConfiguration,
		conversation.selectedModelOptionId,
		readDisplayName,
	);
	// 本会话的排队在 Conversation 锁内变化（受理、认领、撤回、到期均先锁会话），计数稳定。
	const [waiting] = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<{ waiting_count: string }[]>`
		select count(*)::text as waiting_count
		from platform.conversation_executions
		where conversation_id = ${conversation.conversationId} and status = 'waiting'
	`,
	);
	const waitingCount = safeInteger(waiting?.waiting_count ?? "0", 0);
	const queueAgent = async (occupied: boolean) => {
		if (!options.queueAdmission || !occupied) return { waitingCount };
		// 与任务 API 共用 Agent 等待顺序与容量：同一 Agent 锁内分配顺序（§12.5）。
		await awaitConversationExecutionQueryV1(
			transaction,
			transaction`select pg_advisory_xact_lock(pg_catalog.hashtextextended(${`task:agent:${conversation.agentId}`}, 0))`,
		);
		const [row] = await awaitConversationExecutionQueryV1(
			transaction,
			transaction<{ waiting_count: string; last_order: string | null }[]>`
			select count(*) filter (where status = 'waiting')::text as waiting_count,
				max(task_wait_order)::text as last_order
			from platform.conversation_executions where agent_id = ${conversation.agentId}
		`,
		);
		if (!row) unavailable();
		return {
			waitingCount,
			agent: {
				waitingCount: safeInteger(row.waiting_count, 0),
				lastWaitOrder: safeInteger(row.last_order ?? "0", 0),
			},
		};
	};
	const activeRows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<ExecutionRow[]>`
		select sandbox_id, execution_id, conversation_id, actor_id, principal_type, agent_id, channel_id, turn_id, session_generation,
			model_configuration_revision, model_option_id, reasoning_level,
			last_event_sequence, status
		from platform.conversation_executions
		where conversation_id = ${conversation.conversationId}
			and status in ('submitted', 'processing', 'unknown')
		limit 2
		for update
	`,
	);
	if (activeRows.length > 1) unavailable();
	const active = activeRows[0];
	if (!active) {
		return {
			conversation,
			modelConfiguration,
			sourceMessage: undefined,
			targetExecution: undefined,
			existingStop: undefined,
			activeExecution: undefined,
			queue: await queueAgent(waitingCount > 0),
		};
	}
	const status = text(active.status);
	if (
		!activeExecutionStatuses.has(status) ||
		(conversation.sandbox
			? active.sandbox_id !== conversation.sandbox.sandboxId
			: !(await personalConversation(
					transaction,
					conversation.conversationId,
					active.execution_id,
				))) ||
		active.actor_id !== conversation.actorId ||
		active.agent_id !== conversation.agentId ||
		active.channel_id !== conversation.channelId ||
		active.principal_type !== conversation.principal?.kind
	)
		unavailable();
	if (!activeExecutionStatuses.has(status)) unavailable();
	const stopRows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<StopRow[]>`
		select execution_id, stop_request_id, status
		from platform.conversation_stops
		where execution_id = ${active.execution_id}
		limit 1
	`,
	);
	const stop = stopRows[0];
	if (stop && stop.status !== "submitted" && stop.status !== "completed")
		unavailable();
	const attachmentMerge =
		status === "submitted" && isBoundWecomChannelV1(text(active.channel_id))
			? await readAttachmentMergeWindow(
					transaction,
					conversation.conversationId,
					text(active.execution_id),
					options.batchInput,
				)
			: undefined;
	const queue = await queueAgent(true);
	return {
		conversation,
		modelConfiguration,
		sourceMessage: undefined,
		targetExecution: undefined,
		existingStop: undefined,
		queue,
		activeExecution: {
			executionId: text(active.execution_id),
			conversationId: text(active.conversation_id),
			actorId: text(active.actor_id),
			principal: parseTaskPrincipalV1({
				kind: active.principal_type,
				id: active.actor_id,
			}),
			turnId: text(active.turn_id),
			sessionGeneration: safeInteger(active.session_generation, 1),
			modelConfigurationRevision:
				active.model_configuration_revision === null
					? null
					: safeInteger(active.model_configuration_revision, 1),
			modelOptionId:
				active.model_option_id === null ? null : text(active.model_option_id),
			reasoningLevel:
				active.reasoning_level === null ? null : text(active.reasoning_level),
			lastEventSequence: safeInteger(active.last_event_sequence, 0),
			stopPending: stop?.status === "submitted",
			status: status as "submitted" | "processing" | "unknown",
			...(attachmentMerge ? { attachmentMerge } : {}),
		},
	};
}

const wecomBatchMaximumBytes = 65_536;
const wecomBatchMaximumInputs = 8;
export const wecomBatchMaximumWaitMs = 3_000;

/** Read the original Turn and its admission facts while the caller owns the Conversation lock. */
async function readAttachmentMergeWindow(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
	input?: {
		readonly text: string;
		readonly attachments: number;
		readonly authority: WecomAuthorityV1;
	},
): Promise<
	NonNullable<
		ConversationExecutionStateV1["activeExecution"]
	>["attachmentMerge"]
> {
	if (!input) return undefined;
	const authority = input.authority;
	const [row] = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<
			{
				attachment_count: number;
				input_count: number;
				text_bytes: number;
				open: boolean;
				overdue: boolean;
				same_authority: boolean;
			}[]
		>`
		select (select count(*)::int from platform.files f where f.conversation_id=${conversationId}
			and f.record->>'executionId'=${executionId} and f.record->>'kind'='attachment') as attachment_count,
			m.input_count, m.text_bytes, o.available_at > clock_timestamp() as open,
			o.available_at >= o.created_at + ${wecomBatchMaximumWaitMs}::int * interval '1 millisecond'
				and o.created_at + ${wecomBatchMaximumWaitMs}::int * interval '1 millisecond' <= clock_timestamp() as overdue,
			r.channel_revision=${authority.channelRevision} and r.authorization_revision=${authority.actor.authorizationRevision}
				and r.task_boundary=${transaction.json(authority.actor.taskBoundary as unknown as JsonValue)}::jsonb
				and r.connection_authorization_fact is not distinct from
				${authority.connectionAuthorizationFact ? transaction.json(authority.connectionAuthorizationFact as unknown as JsonValue) : null}::jsonb as same_authority
		from platform.outbox_items o
		join platform.conversation_executions e on e.execution_id=${executionId} and e.conversation_id=${conversationId}
			and e.status='submitted' and e.delivery_fence=0
		join platform.wecom_receipts r on r.id=o.request_id and r.execution_id=e.execution_id
		cross join lateral (
			select count(*)::int as input_count,
				(coalesce(sum(octet_length(text)),0) + 2 * greatest(count(*) filter(where text <> '') - 1,0))::int as text_bytes
			from platform.conversation_messages where conversation_id=${conversationId} and execution_id=${executionId} and role='user'
		) m
		where o.id=${`conversation:turn:${executionId}`} and o.scope_id=${conversationId}
			and o.operation='conversation.turn.submit.v1' and o.status='pending' and o.attempt_count=0 and o.delivery_fence=0
			and o.available_at <> 'infinity'::timestamptz and m.input_count>0
	`,
	);
	if (!row) return undefined;
	const addedBytes =
		Buffer.byteLength(input.text) +
		(row.text_bytes > 0 && input.text !== "" ? 2 : 0);
	const nextBytes = row.text_bytes + addedBytes;
	const count = row.input_count + 1;
	if (
		!row.same_authority ||
		row.overdue ||
		count > wecomBatchMaximumInputs ||
		row.text_bytes >= wecomBatchMaximumBytes ||
		nextBytes > wecomBatchMaximumBytes
	) {
		if (row.open)
			await awaitConversationExecutionQueryV1(
				transaction,
				transaction`
			update platform.outbox_items set available_at=clock_timestamp(),updated_at=clock_timestamp()
			where id=${`conversation:turn:${executionId}`} and status='pending' and attempt_count=0 and delivery_fence=0
		`,
			);
		return { attachmentCount: row.attachment_count, boundary: "queue" };
	}
	if (!row.open) return undefined;
	// A refused attachment group leaves the already accepted images open for their caption.
	if (
		input.attachments > 0 &&
		row.attachment_count + input.attachments >
			conversationAttachmentMergeMaxCountV1
	)
		return { attachmentCount: row.attachment_count, boundary: "queue" };
	return {
		attachmentCount: row.attachment_count,
		...(count === wecomBatchMaximumInputs ||
		nextBytes === wecomBatchMaximumBytes
			? { boundary: "close" as const }
			: {}),
		...(row.text_bytes > 0 ? { hasText: true as const } : {}),
	};
}

export async function readModelSelectionState(
	transaction: Transaction,
	conversation: ConversationExecutionConversationStateV1,
): Promise<
	ConversationExecutionStateV1 & {
		readonly currentAuthorizationRevision: string | null | undefined;
	}
> {
	const agent = await lockAgentConfiguration(transaction, conversation.agentId);
	return {
		conversation,
		modelConfiguration:
			conversation.sandbox ||
			!(await personalConversation(transaction, conversation.conversationId))
				? agent?.modelConfiguration
				: undefined,
		sourceMessage: undefined,
		targetExecution: undefined,
		existingStop: undefined,
		activeExecution: undefined,
		currentAuthorizationRevision: agent?.authorizationRevision,
	};
}

export async function readRegenerationState(
	transaction: Transaction,
	conversation: ConversationExecutionConversationStateV1,
	sourceMessageId: string,
	readDisplayName?: RequestedModelDisplayNameResolverV1,
): Promise<ConversationExecutionStateV1> {
	const state = await readMessageState(
		transaction,
		conversation,
		readDisplayName,
	);
	const rows = await transaction<
		{
			readonly message_id: string;
			readonly conversation_id: string;
			readonly actor_id: string;
			readonly role: string;
		}[]
	>`
		select message_id, conversation_id, actor_id, role
		from platform.conversation_messages
		where conversation_id = ${conversation.conversationId}
			and message_id = ${sourceMessageId}
		limit 1
	`;
	const source = rows[0];
	if (!source) return state;
	if (source.role !== "user") unavailable();
	return {
		...state,
		sourceMessage: {
			messageId: text(source.message_id),
			conversationId: text(source.conversation_id),
			actorId: text(source.actor_id),
			role: "user",
		},
	};
}

export async function readStopState(
	transaction: Transaction,
	conversation: ConversationExecutionConversationStateV1,
	targetExecutionId: string,
): Promise<ConversationExecutionStateV1> {
	const state = await readMessageState(transaction, conversation);
	const rows = await transaction<
		{
			readonly sandbox_id: string | null;
			readonly execution_id: string;
			readonly conversation_id: string;
			readonly actor_id: string;
			readonly principal_type: string;
			readonly agent_id: string;
			readonly channel_id: string;
			readonly session_generation: string | number;
			readonly model_configuration_revision: string | number | null;
			readonly model_option_id: string | null;
			readonly reasoning_level: string | null;
			readonly status: string;
		}[]
	>`
		select sandbox_id, execution_id, conversation_id, actor_id, principal_type, agent_id, channel_id, session_generation,
			model_configuration_revision, model_option_id, reasoning_level, status
		from platform.conversation_executions
		where conversation_id = ${conversation.conversationId}
			and execution_id = ${targetExecutionId}
		limit 1
		for update
	`;
	const target = rows[0];
	if (!target) return state;
	if (
		(conversation.sandbox
			? target.sandbox_id !== conversation.sandbox.sandboxId
			: !(await personalConversation(
					transaction,
					conversation.conversationId,
					targetExecutionId,
				))) ||
		target.actor_id !== conversation.actorId ||
		target.agent_id !== conversation.agentId ||
		target.channel_id !== conversation.channelId ||
		target.principal_type !== conversation.principal?.kind
	)
		unavailable();
	const status = text(target.status);
	if (!activeExecutionStatuses.has(status) && !executionIsTerminal(status)) {
		unavailable();
	}
	const stops = await transaction<StopRow[]>`
		select execution_id, stop_request_id, status
		from platform.conversation_stops
		where execution_id = ${target.execution_id}
		limit 1
	`;
	const stop = stops[0];
	if (stop && stop.status !== "submitted" && stop.status !== "completed") {
		unavailable();
	}
	return {
		...state,
		targetExecution: {
			executionId: text(target.execution_id),
			conversationId: text(target.conversation_id),
			actorId: text(target.actor_id),
			principal: parseTaskPrincipalV1({
				kind: target.principal_type,
				id: target.actor_id,
			}),
			sessionGeneration: safeInteger(target.session_generation, 1),
			modelConfigurationRevision:
				target.model_configuration_revision === null
					? null
					: safeInteger(target.model_configuration_revision, 1),
			modelOptionId:
				target.model_option_id === null ? null : text(target.model_option_id),
			reasoningLevel:
				target.reasoning_level === null ? null : text(target.reasoning_level),
			status: status as
				| "submitted"
				| "processing"
				| "unknown"
				| "completed"
				| "failed"
				| "cancelled",
		},
		existingStop: stop
			? {
					executionId: text(stop.execution_id),
					stopRequestId: text(stop.stop_request_id),
					status: stop.status as "submitted" | "completed",
				}
			: undefined,
	};
}

export async function requireCreateReplay(
	transaction: Transaction,
	result: ReturnType<typeof parseCreatedResult>,
	authority: ConversationExecutionAuthorityV1,
): Promise<void> {
	const rows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<ConversationRow[]>`
		select id, agent_id, actor_id, channel_id, principal_type, status, session_generation,
			host_session_ref, authorization_revision, last_conversation_cursor,
			selected_model_option_id, selected_reasoning_level, created_at, updated_at
		from platform.conversations where id = ${result.conversationId} limit 1
	`,
	);
	const conversation = rows[0] && conversationFromRow(rows[0]);
	const sandbox = await readSessionSandboxBinding(
		transaction,
		result.conversationId,
	);
	if (
		!conversation ||
		(!sandbox &&
			!(await personalConversation(transaction, result.conversationId))) ||
		result.agentId !== authority.agentId ||
		!matchesBinding(conversation, authority)
	) {
		unavailable();
	}
}

export async function requireMessageReplay(
	transaction: Transaction,
	result: ReturnType<typeof parseMessageResult>,
	conversationId: string,
	authority: ConversationExecutionAuthorityV1,
): Promise<void> {
	const rows = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<
			{
				readonly message_id: string;
				readonly message_conversation_id: string;
				readonly message_actor_id: string;
				readonly execution_id: string;
				readonly execution_conversation_id: string;
				readonly execution_actor_id: string;
				readonly sandbox_id: string | null;
			}[]
		>`
		select message.message_id, message.conversation_id as message_conversation_id,
			message.actor_id as message_actor_id, execution.execution_id,
			execution.conversation_id as execution_conversation_id,
			execution.actor_id as execution_actor_id, execution.sandbox_id
		from platform.conversation_messages as message
		join platform.conversation_executions as execution
			on execution.execution_id = message.execution_id
		where message.message_id = ${result.messageId}
		limit 1
	`,
	);
	const row = rows[0];
	const sandbox = await readSessionSandboxBinding(transaction, conversationId);
	if (
		!row ||
		(sandbox
			? row.sandbox_id !== sandbox.sandboxId
			: !(await personalConversation(
					transaction,
					conversationId,
					row.execution_id,
				))) ||
		row.message_conversation_id !== conversationId ||
		row.execution_conversation_id !== conversationId ||
		row.message_actor_id !== authority.actorId ||
		row.execution_actor_id !== authority.actorId ||
		row.execution_id !== result.executionId
	) {
		unavailable();
	}
}

export async function requireRegenerationReplay(
	transaction: Transaction,
	result: ReturnType<typeof parseRegenerationResult>,
	conversationId: string,
	authority: ConversationExecutionAuthorityV1,
): Promise<void> {
	const rows = await transaction<
		{
			readonly sandbox_id: string | null;
			readonly execution_id: string;
			readonly conversation_id: string;
			readonly actor_id: string;
		}[]
	>`
		select sandbox_id, execution_id, conversation_id, actor_id
		from platform.conversation_executions
		where execution_id = ${result.executionId}
		limit 1
	`;
	const execution = rows[0];
	const sandbox = await readSessionSandboxBinding(transaction, conversationId);
	if (
		!execution ||
		!sandbox ||
		execution.sandbox_id !== sandbox.sandboxId ||
		execution.conversation_id !== conversationId ||
		execution.actor_id !== authority.actorId
	) {
		unavailable();
	}
}

export async function requireStopReplay(
	transaction: Transaction,
	result: ReturnType<typeof parseStopResult>,
	conversationId: string,
	authority: ConversationExecutionAuthorityV1,
): Promise<void> {
	const rows = await transaction<
		{
			readonly sandbox_id: string | null;
			readonly execution_id: string;
			readonly conversation_id: string;
			readonly actor_id: string;
			readonly status: string;
			readonly stop_request_id: string | null;
		}[]
	>`
		select execution.sandbox_id, execution.execution_id, execution.conversation_id, execution.actor_id,
			execution.status, stop.stop_request_id
		from platform.conversation_executions as execution
		left join platform.conversation_stops as stop
			on stop.execution_id = execution.execution_id
		where execution.execution_id = ${result.executionId}
		limit 1
	`;
	const execution = rows[0];
	const sandbox = await readSessionSandboxBinding(transaction, conversationId);
	if (
		!execution ||
		(sandbox
			? execution.sandbox_id !== sandbox.sandboxId
			: !(await personalConversation(
					transaction,
					conversationId,
					result.executionId,
				))) ||
		execution.conversation_id !== conversationId ||
		execution.actor_id !== authority.actorId ||
		(result.status === "submitted" && execution.stop_request_id === null) ||
		(result.status === "already_finished" &&
			!executionIsTerminal(execution.status))
	) {
		unavailable();
	}
}

export async function insertModelSelectionFallback(
	transaction: Transaction,
	fallback: ConversationModelSelectionFallbackWriteV1 | null,
): Promise<void> {
	if (!fallback) return;
	const timeline = fallback.timelineEvent;
	await awaitConversationExecutionQueryV1(
		transaction,
		transaction`
		insert into platform.conversation_events
			(event_id, conversation_id, execution_id, adapter_event_key, sequence,
			 conversation_cursor, event_type, event_payload, event_digest, source,
			 runtime_cursor, occurred_at)
		values
			(${timeline.eventId}, ${timeline.conversationId}, ${timeline.executionId},
			 ${`platform:${timeline.eventId}`}, ${timeline.sequence},
			 ${timeline.conversationCursor}, ${timeline.event.type},
			 ${transaction.json(timeline.event as unknown as JsonValue)},
			 ${createHash("sha256").update(JSON.stringify(timeline.event)).digest("hex")},
			 'platform', null, ${timeline.occurredAt})
	`,
	);
	const updated = await awaitConversationExecutionQueryV1(
		transaction,
		transaction<{ execution_id: string }[]>`
		update platform.conversation_executions
		set last_event_sequence = ${timeline.sequence}, updated_at = now()
		where execution_id = ${timeline.executionId}
			and conversation_id = ${timeline.conversationId}
			and last_event_sequence = ${timeline.sequence - 1}
		returning execution_id
	`,
	);
	if (updated.length !== 1) unavailable();
	await awaitConversationExecutionQueryV1(
		transaction,
		transaction`
		insert into platform.conversation_audit_events
			(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id,
			 request_id, occurred_at, details)
		values
			(${randomUUID()}, ${fallback.auditEvent.conversationId},
			 ${fallback.auditEvent.executionId},
			 ${fallback.auditEvent.agentId}, ${fallback.auditEvent.actorId},
			 ${fallback.auditEvent.action}, ${fallback.auditEvent.traceId},
			 ${fallback.auditEvent.requestId}, ${fallback.auditEvent.occurredAt},
			 ${transaction.json({
					previousModelOptionId: fallback.previousModelOptionId,
					previousReasoningLevel: fallback.previousReasoningLevel,
					modelConfigurationRevision: fallback.modelConfigurationRevision,
					modelOptionId: fallback.modelOptionId,
					reasoningLevel: fallback.reasoningLevel,
				} as JsonValue)})
	`,
	);
}
