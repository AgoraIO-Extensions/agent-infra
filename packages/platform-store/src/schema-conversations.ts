import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	foreignKey,
	index,
	integer,
	jsonb,
	text,
	timestamp,
	unique,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import {
	conversationExecutionStatus,
	conversationMessageStatus,
	conversationStatus,
	conversationStopStatus,
	platformSchema,
} from "./schema-common";
import { externalServiceVersions } from "./schema-external-services";
import { relayKeyVersions } from "./schema-relay-keys";

export const conversations = platformSchema.table(
	"conversations",
	{
		id: text("id").primaryKey(),
		agentId: text("agent_id").notNull(),
		actorId: text("actor_id").notNull(),
		channelId: text("channel_id").notNull(),
		status: conversationStatus("status").notNull(),
		sessionGeneration: bigint("session_generation", {
			mode: "number",
		}).notNull(),
		hostSessionRef: text("host_session_ref"),
		authorizationRevision: text("authorization_revision").notNull(),
		lastConversationCursor: bigint("last_conversation_cursor", {
			mode: "number",
		})
			.default(0)
			.notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		selectedModelOptionId: text("selected_model_option_id"),
		selectedReasoningLevel: text("selected_reasoning_level"),
		principalType: varchar("principal_type", { length: 16 })
			.default("user")
			.notNull(),
		personalRuntimeTarget: jsonb("personal_runtime_target"),
		wecomContentClosed: boolean("wecom_content_closed")
			.notNull()
			.default(false),
		title: text("title"),
	},
	(table) => [
		check(
			"conversation_web_title",
			sql`${table.title} IS NULL OR (${table.channelId} = 'web' AND ${table.principalType} = 'user' AND char_length(${table.title}) BETWEEN 1 AND 60)`,
		),
		check("conversation_id_non_empty", sql`char_length(${table.id}) > 0`),
		check(
			"conversation_principal_type_valid",
			sql`(${table.principalType} = 'user' AND ${table.channelId} <> 'api:application') OR (${table.principalType} = 'application' AND ${table.channelId} in ('api', 'api:application', 'eval'))`,
		),
		unique("conversation_principal_binding_unique").on(
			table.id,
			table.agentId,
			table.actorId,
			table.channelId,
			table.principalType,
		),
		check(
			"conversation_agent_id_non_empty",
			sql`char_length(${table.agentId}) > 0`,
		),
		check(
			"conversation_actor_id_non_empty",
			sql`char_length(${table.actorId}) > 0`,
		),
		check(
			"conversation_channel_id_non_empty",
			sql`char_length(${table.channelId}) > 0`,
		),
		check(
			"conversation_session_generation_safe",
			sql`${table.sessionGeneration} between 1 and 9007199254740991`,
		),
		check(
			"conversation_host_session_ref_non_empty",
			sql`${table.hostSessionRef} IS NULL OR char_length(${table.hostSessionRef}) > 0`,
		),
		check(
			"conversation_authorization_revision_non_empty",
			sql`char_length(${table.authorizationRevision}) > 0`,
		),
		check(
			"conversation_cursor_non_negative",
			sql`${table.lastConversationCursor} between 0 and 9007199254740991`,
		),
		check(
			"conversation_model_selection_pair",
			sql`(${table.selectedModelOptionId} IS NULL AND ${table.selectedReasoningLevel} IS NULL)
				OR (${table.selectedModelOptionId} IS NOT NULL
					AND ${table.selectedReasoningLevel} IS NOT NULL
					AND char_length(${table.selectedModelOptionId}) > 0
					AND char_length(${table.selectedReasoningLevel}) > 0)`,
		),
		index("conversation_actor_lookup_idx").on(
			table.actorId,
			table.agentId,
			table.channelId,
		),
	],
);

export const conversationExecutions = platformSchema.table(
	"conversation_executions",
	{
		executionId: text("execution_id").primaryKey(),
		conversationId: text("conversation_id").notNull(),
		agentId: text("agent_id").notNull(),
		actorId: text("actor_id").notNull(),
		channelId: text("channel_id").notNull(),
		turnId: text("turn_id").notNull(),
		status: conversationExecutionStatus("status").notNull(),
		sessionGeneration: bigint("session_generation", {
			mode: "number",
		}).notNull(),
		deliveryFence: bigint("delivery_fence", { mode: "number" })
			.default(0)
			.notNull(),
		authorizationRevision: text("authorization_revision").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		lastEventSequence: bigint("last_event_sequence", { mode: "number" })
			.default(0)
			.notNull(),
		lastRuntimeCursor: text("last_runtime_cursor"),
		modelConfigurationRevision: bigint("model_configuration_revision", {
			mode: "number",
		}),
		modelOptionId: text("model_option_id"),
		reasoningLevel: text("reasoning_level"),
		executionSource: text("execution_source"),
		relayKeyPurpose: text("relay_key_purpose"),
		relayKeySubjectId: text("relay_key_subject_id"),
		relayKeyId: text("relay_key_id"),
		relayKeyVersion: bigint("relay_key_version", { mode: "number" }),
		runtimeSubmitProtocol: text("runtime_submit_protocol"),
		originalOperationDigest: text("original_operation_digest"),
		originalSubmitHostSessionRef: text("original_submit_host_session_ref"),
		// Runtime acceptance is separate from the immutable originally submitted NULL.
		acceptedOriginalHostSessionRef: text("accepted_original_host_session_ref"),
		principalType: varchar("principal_type", { length: 16 })
			.default("user")
			.notNull(),
		taskWaitOrder: bigint("task_wait_order", { mode: "number" }),
		taskWaitDeadline: timestamp("task_wait_deadline", { withTimezone: true }),
		// Legacy rows remain unbound and cannot be dispatched as isolated Sessions.
		sandboxId: text("sandbox_id"),
		// #3373：本次进入 unknown 的时间，由触发器随状态迁移维护，离开 unknown 时清除；
		// 墙钟恢复预算只读这一列。
		unknownSince: timestamp("unknown_since", { withTimezone: true }),
		terminalObservedAt: timestamp("terminal_observed_at", {
			withTimezone: true,
		}),
		externalServiceId: text("external_service_id"),
		externalServiceRevision: integer("external_service_revision"),
		queuedSupplementMessageId: text("queued_supplement_message_id"),
		// The accepted personal target is resolved on the server by the admission trigger.
		personalRuntimeTarget: jsonb("personal_runtime_target"),
		personalSubmitFence: bigint("personal_submit_fence", { mode: "number" }),
		personalSessionRef: text("personal_session_ref"),
		personalWorkspaceRef: text("personal_workspace_ref"),
		managedRuntimeTarget: jsonb("managed_runtime_target"),
		personalPreviousExecutionId: text("personal_previous_execution_id"),
		requiredCheckpointSequence: bigint("required_checkpoint_sequence", {
			mode: "number",
		}),
		checkpointAdmission: jsonb("checkpoint_admission"),
		checkpointResult: jsonb("checkpoint_result"),
		skillEvidence: jsonb("skill_evidence"),
	},
	(table) => [
		check(
			"conversation_execution_checkpoint_sequence_safe",
			sql`${table.requiredCheckpointSequence} between 1 and 9007199254740991`,
		),
		check(
			"conversation_execution_checkpoint_binding",
			sql`(${table.requiredCheckpointSequence} is null or ${table.sandboxId} is not null)
				and ((${table.checkpointAdmission} is null) = (${table.requiredCheckpointSequence} is null))
				and (${table.checkpointResult} is null or ${table.requiredCheckpointSequence} is not null)`,
		),
		foreignKey({
			columns: [table.externalServiceId, table.externalServiceRevision],
			foreignColumns: [
				externalServiceVersions.id,
				externalServiceVersions.revision,
			],
			name: "execution_external_service_version_fk",
		}),
		foreignKey({
			columns: [table.conversationId],
			foreignColumns: [conversations.id],
			name: "conversation_execution_conversation_fk",
		}),
		check(
			"conversation_execution_principal_type_valid",
			sql`(${table.principalType} = 'user' AND ${table.channelId} <> 'api:application') OR (${table.principalType} = 'application' AND ${table.channelId} in ('api', 'api:application', 'eval'))`,
		),
		foreignKey({
			columns: [
				table.conversationId,
				table.agentId,
				table.actorId,
				table.channelId,
				table.principalType,
			],
			foreignColumns: [
				conversations.id,
				conversations.agentId,
				conversations.actorId,
				conversations.channelId,
				conversations.principalType,
			],
			name: "conversation_execution_principal_binding_fk",
		}),
		foreignKey({
			columns: [
				table.relayKeyPurpose,
				table.relayKeySubjectId,
				table.relayKeyVersion,
				table.relayKeyId,
			],
			foreignColumns: [
				relayKeyVersions.purpose,
				relayKeyVersions.subjectId,
				relayKeyVersions.keyVersion,
				relayKeyVersions.keyId,
			],
			name: "conversation_execution_key_version_fk",
		}),
		check(
			"conversation_execution_task_wait_binding",
			sql`(${table.taskWaitOrder} IS NULL AND ${table.taskWaitDeadline} IS NULL AND ${table.status}::text <> 'waiting') OR (${table.taskWaitOrder} IS NOT NULL AND ${table.taskWaitOrder} between 1 and 9007199254740991 AND ${table.taskWaitDeadline} IS NOT NULL AND ${table.taskWaitDeadline} > ${table.createdAt})`,
		),
		check(
			"conversation_execution_id_non_empty",
			sql`char_length(${table.executionId}) > 0`,
		),
		check(
			"conversation_execution_agent_id_non_empty",
			sql`char_length(${table.agentId}) > 0`,
		),
		check(
			"conversation_execution_actor_id_non_empty",
			sql`char_length(${table.actorId}) > 0`,
		),
		check(
			"conversation_execution_channel_id_non_empty",
			sql`char_length(${table.channelId}) > 0`,
		),
		check(
			"conversation_execution_turn_id_non_empty",
			sql`char_length(${table.turnId}) > 0`,
		),
		check(
			"conversation_execution_session_generation_safe",
			sql`${table.sessionGeneration} between 1 and 9007199254740991`,
		),
		check(
			"conversation_execution_delivery_fence_safe",
			sql`${table.deliveryFence} between 0 and 9007199254740991`,
		),
		check(
			"conversation_execution_last_event_sequence_safe",
			sql`${table.lastEventSequence} between 0 and 9007199254740991`,
		),
		check(
			"conversation_execution_last_runtime_cursor_non_empty",
			sql`${table.lastRuntimeCursor} IS NULL OR char_length(${table.lastRuntimeCursor}) > 0`,
		),
		check(
			"conversation_execution_authorization_revision_non_empty",
			sql`char_length(${table.authorizationRevision}) > 0`,
		),
		check(
			"conversation_execution_model_selection",
			sql`(
				${table.modelConfigurationRevision} IS NULL
				AND ${table.modelOptionId} IS NULL
				AND ${table.reasoningLevel} IS NULL
			) OR (
				${table.modelConfigurationRevision} IS NOT NULL
				AND ${table.modelOptionId} IS NOT NULL
				AND ${table.reasoningLevel} IS NOT NULL
				AND ${table.modelConfigurationRevision} between 1 and 9007199254740991
				AND char_length(${table.modelOptionId}) > 0
				AND char_length(${table.reasoningLevel}) > 0
			)`,
		),
		check(
			"conversation_execution_accepted_original_host",
			sql`${table.acceptedOriginalHostSessionRef} IS NULL OR (${table.runtimeSubmitProtocol} = 'v4' AND ${table.originalOperationDigest} IS NOT NULL AND char_length(${table.acceptedOriginalHostSessionRef}) > 0 AND (${table.originalSubmitHostSessionRef} IS NULL OR ${table.originalSubmitHostSessionRef} = ${table.acceptedOriginalHostSessionRef}))`,
		),
		check(
			"conversation_execution_original_digest_binding",
			sql`(${table.runtimeSubmitProtocol} IS NULL AND ${table.originalOperationDigest} IS NULL AND ${table.originalSubmitHostSessionRef} IS NULL) OR (${table.runtimeSubmitProtocol} IS NOT NULL AND ${table.originalOperationDigest} IS NOT NULL AND ${table.runtimeSubmitProtocol} in ('v2', 'v4') AND ${table.originalOperationDigest} ~ '^[A-Za-z0-9_-]{43}$' AND (${table.runtimeSubmitProtocol} <> 'v4' OR ${table.executionSource} IS NOT NULL) AND (${table.runtimeSubmitProtocol} <> 'v2' OR (${table.executionSource} IS NULL AND ${table.originalSubmitHostSessionRef} IS NULL)))`,
		),
		check(
			"conversation_execution_key_binding",
			sql`(
				${table.executionSource} IS NULL
				AND ${table.relayKeyPurpose} IS NULL
				AND ${table.relayKeySubjectId} IS NULL
				AND ${table.relayKeyId} IS NULL
				AND ${table.relayKeyVersion} IS NULL
			) OR (
				${table.executionSource} IS NOT NULL
				AND ${table.relayKeyPurpose} IS NOT NULL
				AND ${table.relayKeySubjectId} IS NOT NULL
				AND ${table.relayKeyId} IS NOT NULL
				AND ${table.relayKeyVersion} IS NOT NULL
				AND ${table.executionSource} in ('web', 'wecom', 'platform-api', 'eval')
				AND ${table.relayKeyPurpose} in ('personal', 'agent-default')
				AND char_length(${table.relayKeySubjectId}) > 0
				AND char_length(${table.relayKeyId}) > 0
				AND ${table.relayKeyVersion} between 1 and 9007199254740991
				AND ((${table.executionSource} = 'web' AND ${table.channelId} = 'web')
					OR (${table.executionSource} = 'wecom' AND (${table.channelId} = 'wecom'
						OR left(${table.channelId}, 10) = 'wecom_bot:'
						OR left(${table.channelId}, 10) = 'wecom_app:'))
					OR (${table.executionSource} = 'platform-api' AND (${table.channelId} = 'api'
						OR ${table.channelId} LIKE 'api:%'))
					OR (${table.executionSource} = 'eval' AND ${table.channelId} = 'eval'))
				AND ((${table.executionSource} in ('web', 'wecom')
					AND ${table.relayKeyPurpose} = 'personal'
					AND ${table.relayKeySubjectId} = ${table.actorId})
					OR (${table.executionSource} = 'platform-api'
					AND ${table.principalType} = 'user'
					AND ${table.relayKeyPurpose} = 'personal'
					AND ${table.relayKeySubjectId} = ${table.actorId})
					OR (${table.executionSource} in ('platform-api', 'eval')
					AND ${table.relayKeyPurpose} = 'agent-default'
					AND ${table.relayKeySubjectId} = ${table.agentId}))
			)`,
		),
		uniqueIndex("conversation_execution_id_conversation_unique").on(
			table.executionId,
			table.conversationId,
		),
		uniqueIndex("conversation_execution_id_conversation_generation_unique").on(
			table.executionId,
			table.conversationId,
			table.sessionGeneration,
		),
		uniqueIndex("conversation_execution_task_wait_order_unique")
			.on(table.agentId, table.taskWaitOrder)
			.where(sql`${table.taskWaitOrder} IS NOT NULL`),
		index("conversation_execution_agent_wait_idx").on(
			table.agentId,
			table.taskWaitOrder,
		),
		uniqueIndex("conversation_active_execution_unique")
			.on(table.conversationId)
			.where(sql`${table.status} in ('submitted', 'processing', 'unknown')`),
		index("execution_feedback_actor_window_idx")
			.on(
				table.agentId,
				table.principalType,
				table.actorId,
				table.terminalObservedAt,
				table.executionId,
			)
			.where(
				sql`${table.terminalObservedAt} is not null and ${table.status} in ('completed','failed','cancelled')`,
			),
		index("execution_feedback_owner_window_idx")
			.on(table.agentId, table.terminalObservedAt, table.executionId)
			.where(
				sql`${table.terminalObservedAt} is not null and ${table.status} in ('completed','failed','cancelled')`,
			),
		index("conversation_execution_conversation_idx").on(
			table.conversationId,
			table.createdAt,
		),
	],
);

export const conversationMessages = platformSchema.table(
	"conversation_messages",
	{
		messageId: text("message_id").primaryKey(),
		conversationId: text("conversation_id").notNull(),
		actorId: text("actor_id").notNull(),
		role: varchar("role", { length: 16 }).notNull(),
		text: text("text").notNull(),
		executionId: text("execution_id").notNull(),
		status: conversationMessageStatus("status").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		failureCode: varchar("failure_code", { length: 64 }),
		batchPosition: integer("batch_position"),
		batchAttachments: text("batch_attachments").array(),
	},
	(table) => [
		foreignKey({
			columns: [table.conversationId],
			foreignColumns: [conversations.id],
			name: "conversation_message_conversation_fk",
		}),
		foreignKey({
			columns: [table.executionId],
			foreignColumns: [conversationExecutions.executionId],
			name: "conversation_message_execution_fk",
		}),
		check(
			"conversation_message_id_non_empty",
			sql`char_length(${table.messageId}) > 0`,
		),
		check(
			"conversation_message_actor_id_non_empty",
			sql`char_length(${table.actorId}) > 0`,
		),
		check("conversation_message_role_user", sql`${table.role} = 'user'`),
		// #3227：只带附件的企微媒体消息正文为空。正文与附件至少有一项，由 Core 受理与 Store 写入时
		// 同时校验（附件绑定在另一张表，数据库约束无法表达），这里不再要求非空。
		check(
			"conversation_message_failure_binding",
			sql`(${table.status}::text = 'failed') = (${table.failureCode} is not null)`,
		),
		check(
			"conversation_message_failure_code_non_empty",
			sql`${table.failureCode} is null or char_length(${table.failureCode}) > 0`,
		),
		index("conversation_message_conversation_idx").on(
			table.conversationId,
			table.createdAt,
		),
		index("conversation_message_execution_idx").on(table.executionId),
	],
);

export const conversationStops = platformSchema.table(
	"conversation_stops",
	{
		executionId: text("execution_id").primaryKey(),
		stopRequestId: text("stop_request_id").notNull(),
		status: conversationStopStatus("status").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		confirmationDeadline: timestamp("confirmation_deadline", {
			withTimezone: true,
		})
			.default(sql`clock_timestamp() + interval '60 seconds'`)
			.notNull(),
		confirmationTimedOutAt: timestamp("confirmation_timed_out_at", {
			withTimezone: true,
		}),
		executorDrainRequired: boolean("executor_drain_required")
			.default(false)
			.notNull(),
	},
	(table) => [
		foreignKey({
			columns: [table.executionId],
			foreignColumns: [conversationExecutions.executionId],
			name: "conversation_stop_execution_fk",
		}),
		check(
			"conversation_stop_request_id_non_empty",
			sql`char_length(${table.stopRequestId}) > 0`,
		),
		uniqueIndex("conversation_stop_request_unique").on(table.stopRequestId),
	],
);

export const conversationAuditEvents = platformSchema.table(
	"conversation_audit_events",
	{
		id: text("id").primaryKey(),
		conversationId: text("conversation_id").notNull(),
		executionId: text("execution_id"),
		agentId: text("agent_id").notNull(),
		actorId: text("actor_id").notNull(),
		action: varchar("action", { length: 128 }).notNull(),
		traceId: text("trace_id").notNull(),
		requestId: text("request_id").notNull(),
		occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
		details: jsonb("details").$type<Record<string, unknown>>(),
	},
	(table) => [
		foreignKey({
			columns: [table.conversationId],
			foreignColumns: [conversations.id],
			name: "conversation_audit_conversation_fk",
		}),
		foreignKey({
			columns: [table.executionId],
			foreignColumns: [conversationExecutions.executionId],
			name: "conversation_audit_execution_fk",
		}),
		check("conversation_audit_id_non_empty", sql`char_length(${table.id}) > 0`),
		check(
			"conversation_audit_agent_id_non_empty",
			sql`char_length(${table.agentId}) > 0`,
		),
		check(
			"conversation_audit_actor_id_non_empty",
			sql`char_length(${table.actorId}) > 0`,
		),
		check(
			"conversation_audit_action_non_empty",
			sql`char_length(${table.action}) > 0`,
		),
		check(
			"conversation_audit_execution_binding",
			sql`(
					${table.executionId} IS NULL
					AND ${table.action} in ('conversation.model_selection.updated', 'conversation.sandbox.allocated', 'conversation.sandbox.observed')
				) OR (
					${table.executionId} IS NOT NULL
					AND ${table.action} not in ('conversation.model_selection.updated', 'conversation.sandbox.allocated', 'conversation.sandbox.observed')
				)`,
		),
		check(
			"conversation_audit_details_binding",
			sql`(
				${table.action} in (
					'conversation.sandbox.allocated',
					'conversation.sandbox.observed',
					'conversation.model_selection.updated',
					'conversation.model_selection.fell_back'
				)
			) = (${table.details} IS NOT NULL)`,
		),
		check(
			"conversation_audit_trace_id_non_empty",
			sql`char_length(${table.traceId}) > 0`,
		),
		check(
			"conversation_audit_request_id_non_empty",
			sql`char_length(${table.requestId}) > 0`,
		),
		index("conversation_audit_trace_idx").on(table.traceId),
		index("conversation_audit_conversation_idx").on(
			table.conversationId,
			table.occurredAt,
		),
		// The first audit record of an Execution names its trace (#1732).
		index("conversation_audit_execution_idx").on(
			table.executionId,
			table.occurredAt,
			table.id,
		),
	],
);

export const conversationEvents = platformSchema.table(
	"conversation_events",
	{
		eventId: text("event_id").primaryKey(),
		conversationId: text("conversation_id").notNull(),
		executionId: text("execution_id").notNull(),
		adapterEventKey: text("adapter_event_key").notNull(),
		sequence: bigint("sequence", { mode: "number" }).notNull(),
		conversationCursor: bigint("conversation_cursor", {
			mode: "number",
		}).notNull(),
		eventType: varchar("event_type", { length: 128 }).notNull(),
		eventPayload: jsonb("event_payload")
			.$type<Record<string, unknown>>()
			.notNull(),
		eventDigest: varchar("event_digest", { length: 64 }).notNull(),
		runtimeCursor: text("runtime_cursor"),
		occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
		source: varchar("source", { length: 16 }).notNull(),
		persistedAt: timestamp("persisted_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		foreignKey({
			columns: [table.executionId, table.conversationId],
			foreignColumns: [
				conversationExecutions.executionId,
				conversationExecutions.conversationId,
			],
			name: "conversation_event_execution_conversation_fk",
		}),
		check(
			"conversation_event_id_non_empty",
			sql`char_length(${table.eventId}) > 0`,
		),
		check(
			"conversation_event_adapter_key_non_empty",
			sql`char_length(${table.adapterEventKey}) > 0`,
		),
		check(
			"conversation_event_sequence_safe",
			sql`${table.sequence} between 1 and 9007199254740991`,
		),
		check(
			"conversation_event_cursor_safe",
			sql`${table.conversationCursor} between 1 and 9007199254740991`,
		),
		check(
			"conversation_event_type_non_empty",
			sql`char_length(${table.eventType}) > 0`,
		),
		check(
			"conversation_event_digest_format",
			sql`${table.eventDigest} ~ '^[a-f0-9]{64}$'`,
		),
		check(
			"conversation_event_source_binding",
			sql`(
					${table.source} = 'runtime'
					AND ${table.runtimeCursor} IS NOT NULL
					AND char_length(${table.runtimeCursor}) > 0
					AND ${table.eventType} not in ('model.selection.fell_back', 'task.status')
				) OR (
					${table.source} = 'platform'
					AND ${table.runtimeCursor} IS NULL
					AND (
						${table.eventType} in ('model.selection.fell_back', 'task.status')
						OR (
							${table.eventType} = 'execution.status'
							AND (${table.eventPayload}->>'status' in ('cancelled', 'failed', 'unknown')) IS TRUE
						) OR (
							${table.eventType} = 'execution.detail'
							AND ${table.adapterEventKey} = 'platform:workspace-checkpoint-over-limit'
							AND (${table.eventPayload}->>'category' = 'status'
								AND ${table.eventPayload}->>'summary' = '本轮改动未保存') IS TRUE
						)
					)
				)`,
		),
		uniqueIndex("conversation_event_execution_adapter_key_unique")
			.on(table.executionId, table.adapterEventKey)
			.where(sql`${table.source} = 'runtime'`),
		uniqueIndex("conversation_event_execution_sequence_unique").on(
			table.executionId,
			table.sequence,
		),
		uniqueIndex("conversation_event_conversation_cursor_unique").on(
			table.conversationId,
			table.conversationCursor,
		),
		index("execution_model_fact_sequence_idx")
			.on(table.executionId, table.sequence)
			.where(
				sql`${table.source}='runtime' and ${table.eventType}='execution.operation' and ${table.eventPayload}->'fact'->>'kind'='model'`,
			),
		index("conversation_event_terminal_cursor_idx")
			.on(table.conversationId, table.conversationCursor)
			.where(
				sql`${table.eventType} = 'execution.status' and ${table.eventPayload}->>'status' in ('completed', 'failed', 'cancelled')`,
			),
		index("conversation_event_conversation_cursor_idx").on(
			table.conversationId,
			table.conversationCursor,
		),
	],
);
