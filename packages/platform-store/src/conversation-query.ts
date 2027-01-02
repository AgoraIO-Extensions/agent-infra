import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import {
	type NativeInvocationProjectionV1,
	NativeInvocationProjectionV1Schema,
	type SkillEvidenceProjectionV1,
	type WorkspaceRetentionStatusV1,
} from "@agent-infra/contracts/pilot";
import {
	type NativeMetadataObjectScopeV1,
	NativeMetadataObjectScopeV1Schema,
	type RuntimeModelDirectoryDispatchRequestV1,
	RuntimeModelDirectoryDispatchRequestV1Schema,
	RuntimeSkillEvidenceJournalV1Schema,
} from "@agent-infra/contracts/runtime";
import type {
	ConversationArchiveProjectionV1,
	ExecutionFailureFactsV1,
	RecentPersonalConversationsQueryV1,
	TaskRuntimeRecoveryStateV1,
} from "@agent-infra/platform-core";
import {
	isSessionSandboxReadyV1,
	isTaskApiChannelV1,
	parseConversationArchiveStateV1,
	parseConversationOperationEventV2,
	parseConversationPersistedEventPayloadV1,
	parseSessionSandboxBindingV1,
	parseTaskPrincipalV1,
	projectConversationArchiveV1,
	type SessionSandboxBindingV1,
	type SessionSandboxRuntimeStateV1,
	type TaskPrincipalV1,
	type WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import { matchesOriginalSkillEvidence } from "./codex-workspace-summary.js";
import { exactRecord } from "./conversation-execution-common.js";
import { readRecentPersonalConversations } from "./conversation-recent-query.js";
import {
	type ExecutionFailureFactRowV1,
	executionFailureFactsSql,
	executionFailureFactsV1,
} from "./execution-failure-facts.js";
import { platformDatabaseUrlFromEnvironment } from "./migrate.js";
import postgres from "./observed-postgres.js";
import {
	conversationSandboxReadBindingSql,
	readSessionSandboxRuntimeState,
	type SessionSandboxWorkerPolicyV1,
	sessionSandboxResumableSql,
	sessionSandboxUpgradingSql,
	webConversationContinuableSql,
	workspaceRetentionStatusSql,
} from "./session-sandbox.js";
import { decodePersistedWorkloadStateV1 } from "./workload-reconciliation.js";

type Database = ReturnType<typeof postgres> | postgres.TransactionSql;

const defaultReplayWindowMs = 5 * 60 * 1000;
/** 首屏与每个更早页的事件总数上限（工程 Spec §8.2，#3068）。 */
const defaultEventWindowMaxEvents = 2_000;
const maximumReplayWindowMs = 31 * 24 * 60 * 60 * 1000;

export interface ConversationQueryScopeV1 {
	/** Required at the API boundary; never resolved from actorId or an Owner role. */
	readonly principal?: TaskPrincipalV1;
	readonly actorId: string;
	readonly channelId: string;
}

export interface ConversationQueryPageV1 {
	readonly limit: number;
	readonly cursor?: string;
	readonly includeReadOnly?: boolean;
}

export interface ConversationQueryProjectionV1 {
	readonly title?: string | null;
	readonly sandbox?: SessionSandboxBindingV1;
	readonly sandboxReady?: boolean;
	/** Present only while the not-ready Sandbox is being upgraded (ADR 0023). */
	readonly sandboxUpdating?: true;
	/** 空闲回收后等待新消息恢复（#2239）；Web 据此允许发送下一条消息。 */
	readonly sandboxResumable?: true;
	readonly workspaceRetentionStatus?: WorkspaceRetentionStatusV1;
	readonly workspaceCheckpointStatus?:
		| "over_limit"
		| "discarded"
		| "restore_failed";
	readonly conversationId: string;
	readonly agentId: string;
	readonly status: "ready" | "active" | "unavailable";
	readonly lastConversationCursor: string | null;
	readonly createdAt: Date;
	readonly updatedAt: Date;
}

export interface ConversationQueryMessageV1 {
	readonly messageId: string;
	readonly text: string;
	readonly executionId: string;
	readonly status: string;
	readonly failureCode: string | null;
	readonly createdAt: Date;
}

export interface ConversationQueryExecutionV1 {
	readonly archive?: ConversationArchiveProjectionV1;
	readonly archiveFailure?: {
		readonly failureRef: string;
		readonly failureRevision: number;
	};
	readonly executionId: string;
	readonly conversationId: string;
	readonly agentId?: string;
	readonly sourceMessageId: string | null;
	readonly nativeSkill?: true;
	readonly nativeInvocation?: NativeInvocationProjectionV1;
	readonly status: string;
	readonly createdAt: Date;
	readonly updatedAt: Date;
	readonly traceId: string | null;
	/** Whether this execution has persisted events before the current event page. */
	readonly hasEarlierEvents?: boolean;
	/** Whether the journal confirms this execution's terminal status beyond the page. */
	readonly hasLaterTerminalEvent?: boolean;
	/** 经排队受理的 Execution 的等待顺序（§12.5）；只用于派生同会话内位次，不对外暴露。 */
	readonly taskWaitOrder?: number | null;
	/** #3377：失败执行已持久的受限原因；其他状态为空。 */
	readonly failure?: Omit<ExecutionFailureFactsV1, "conversationUnavailable">;
}

export interface ConversationQueryEventV1 {
	readonly eventSchemaVersion?: 2;
	readonly workspaceCheckpointOverLimit?: true;
	readonly eventId: string;
	readonly conversationId: string;
	readonly executionId: string;
	readonly sequence: number;
	readonly conversationCursor: string;
	readonly eventType: string;
	readonly eventPayload: unknown;
	readonly occurredAt: Date;
	readonly traceId: string | null;
}

export interface ConversationEventWindowV1 {
	readonly hasEarlier: boolean;
	readonly beforeCursor: string | null;
}

export interface ConversationQueryDetailV1 {
	readonly conversation: ConversationQueryProjectionV1;
	readonly messages: readonly ConversationQueryMessageV1[];
	readonly executions: readonly ConversationQueryExecutionV1[];
	readonly events: readonly ConversationQueryEventV1[];
	readonly eventWindow?: ConversationEventWindowV1;
}

export interface ConversationQueryReadOptionsV1 {
	readonly beforeCursor?: string;
}

/**
 * The only Store input needed to resolve the original native metadata scope.
 *
 * The query deliberately carries the Conversation and Execution identities
 * separately: the database must prove that they belong to the same persisted
 * principal/Agent/channel tuple before returning the Execution's own
 * generation and authorization revision.
 */
export interface NativeMetadataObjectScopeRequestV1 {
	readonly scope: ConversationQueryScopeV1;
	readonly conversationId: string;
	readonly executionId: string;
	readonly signal?: AbortSignal;
}

export type NativeMetadataObjectScopeResponseV1 =
	NativeMetadataObjectScopeV1 & {
		/** Internal-only immutable Host binding from the requested Execution. */
		readonly originalHostScopeRef: string | null;
	};

/**
 * Store-owned current scope for native capability admission.  The selected
 * Execution is returned only after the database proves it belongs to the
 * current Conversation generation, authorization revision and Host binding.
 */
export interface NativeCapabilityCurrentScopeRequestV1 {
	readonly scope: ConversationQueryScopeV1;
	readonly agentId: string;
	readonly conversationId: string;
	readonly signal?: AbortSignal;
}

export interface NativeCapabilityCurrentScopeResponseV1 {
	readonly agentId: string;
	readonly actorId: string;
	readonly channelId: string;
	readonly conversationId: string;
	readonly executionId: string;
	readonly sessionGeneration: number;
	readonly authorizationRevision: string;
	readonly currentHostScopeRef: string;
}

/**
 * Internal callback credential scope for one already-bound native metadata
 * request.  Sandbox identity never enters the public metadata scope DTO.
 */
export interface NativeMetadataCallbackCredentialScopeRequestV1 {
	readonly scope: ConversationQueryScopeV1;
	readonly agentId: string;
	readonly conversationId: string;
	readonly executionId: string;
	readonly signal?: AbortSignal;
}

export interface NativeMetadataCallbackCredentialScopeResponseV1 {
	/** Persisted Session Sandbox identity, not caller-provided metadata. */
	readonly sandboxId: string | null;
	/** Namespace captured by the authoritative Sandbox resource policy. */
	readonly namespace: string | null;
	/** Original Host binding re-read with the credential scope. */
	readonly originalHostScopeRef: string | null;
}

/**
 * Runtime 文件交换服务身份校验所需的执行 Sandbox 绑定（#3276）。字段全部来自已验证的
 * V4 Execution Grant claims；Store 只按这些事实重新读取 Platform DB 的当前分配。
 */
export interface RuntimeFileExchangeCredentialScopeRequestV1 {
	readonly agentId: string;
	readonly actorId: string;
	readonly channelId: string;
	readonly conversationId: string;
	readonly executionId: string;
	readonly sessionGeneration: number;
	readonly signal?: AbortSignal;
}

/**
 * `sandbox: null` 表示该执行没有绑定会话 Sandbox（Agent 级执行，使用部署服务身份）；
 * 否则是当前就绪分配的派生输入。Sandbox 标识、namespace 不进入任何公开投影。
 */
export type RuntimeFileExchangeCredentialScopeResponseV1 =
	| { readonly sandbox: null }
	| {
			readonly sandbox: {
				readonly sandboxId: string;
				readonly namespace: string;
				readonly generation: number;
				readonly resourceFence: number;
			};
	  };

/**
 * Read-only current Runtime target scope for the Worker native-metadata route.
 * The optional policy is deployment-owned and is required only for Session
 * Sandbox rows; it is never taken from the native metadata request.
 */
export interface NativeMetadataRuntimeTargetScopeRequestV1 {
	readonly scope: ConversationQueryScopeV1;
	readonly agentId: string;
	readonly conversationId: string;
	readonly executionId: string;
	readonly sandboxPolicy: SessionSandboxWorkerPolicyV1;
	readonly signal?: AbortSignal;
}

export interface NativeMetadataRuntimeTargetScopeResponseV1 {
	readonly registeredRuntime?: TaskRuntimeRecoveryStateV1["registeredRuntime"];
	readonly agentId: string;
	readonly actorId: string;
	readonly channelId: string;
	readonly principal: TaskPrincipalV1;
	readonly conversationId: string;
	readonly executionId: string;
	readonly sessionGeneration: number;
	readonly authorizationRevision: string;
	readonly originalHostScopeRef: string;
	readonly workloadState: WorkloadReconciliationStateV1;
	readonly sandboxResource: SessionSandboxRuntimeStateV1 | null;
}

export interface RuntimeModelDirectoryDispatchRequestInputV1 {
	readonly scope: ConversationQueryScopeV1;
	readonly conversationId: string;
	readonly signal?: AbortSignal;
}

export type RuntimeModelDirectoryDispatchRequestResponseV1 =
	RuntimeModelDirectoryDispatchRequestV1;

export interface ConversationExecutionDetailV1 {
	readonly execution: ConversationQueryExecutionV1;
	readonly skillEvidence?: SkillEvidenceProjectionV1;
	readonly events: readonly ConversationQueryEventV1[];
}

export type ConversationReplayResultV1 =
	| {
			readonly outcome: "events";
			readonly events: readonly ConversationQueryEventV1[];
			readonly resumeCursor: string;
	  }
	| {
			readonly outcome: "reload";
			readonly reason:
				| "unknown_event_id"
				| "cross_conversation_cursor"
				| "cross_conversation_event_id"
				| "cursor_expired";
			readonly resumeCursor: string;
	  };

export interface PostgresConversationQueryOptionsV1 {
	readonly codexWorkspaceSummary?: import("@agent-infra/model-catalog").CodexWorkspaceSummaryReleaseV1;
	readonly evaluationCurrent?: (
		scope: ConversationQueryScopeV1,
		conversationId: string,
	) => Promise<boolean>;
	readonly databaseUrl: string;
	readonly replayWindow?: number;
	readonly replayWindowMs?: number;
	/** Recent event window for detail reads; omitted keeps historical full reads. */
	readonly eventWindow?: number;
	/**
	 * 每页事件总数上限（#3068）。`eventWindow` 不计 `reasoning.delta`，本上限计入全部事件，
	 * 约束首屏与每个更早页的响应大小；默认 2,000 条。
	 */
	readonly eventWindowMaxEvents?: number;
}

export interface PlatformQueueResourceSnapshot {
	/** Existing submitted Turns still awaiting dispatch reservation; not the full Task waiting contract. */
	readonly taskWaiting: number;
	/** All pending or retry-scheduled outbox rows, including non-task control work. */
	readonly outboxPending: number;
	/** Earliest submitted Execution in the same waiting set, when available. */
	readonly oldestWaitingAt?: string | null;
	/** Bounded duration of this read-only snapshot, in milliseconds. */
	readonly queryDurationMs?: number;
}

interface ConversationRow {
	readonly title: string | null;
	readonly sandbox_status: string | null;
	readonly sandbox_desired_state: string | null;
	readonly sandbox_resource_fence: number | string | null;
	readonly sandbox_observation_status: string | null;
	/** Selected only by the Conversation detail/list reads. */
	readonly sandbox_upgrading?: boolean | null;
	readonly sandbox_resumable?: boolean | null;
	readonly workspace_retention_status?: WorkspaceRetentionStatusV1 | null;
	readonly workspace_checkpoint_status?:
		| "over_limit"
		| "discarded"
		| "restore_failed"
		| null;
	readonly sandbox_id: string | null;
	readonly resource_name: string | null;
	readonly workspace_scope: string | null;
	readonly actor_id: string;
	readonly principal_type: string;
	readonly channel_id: string;
	readonly session_generation: number | string;
	readonly id: string;
	readonly agent_id: string;
	readonly status: "ready" | "active" | "unavailable";
	readonly last_conversation_cursor: string | number;
	readonly created_at: Date;
	readonly updated_at: Date;
}

interface MessageRow {
	readonly message_id: string;
	readonly text: string;
	readonly execution_id: string;
	readonly status: string;
	readonly failure_code: string | null;
	readonly created_at: Date;
}

interface ExecutionRow extends ExecutionFailureFactRowV1 {
	readonly archive_state: unknown;
	readonly execution_id: string;
	readonly conversation_id: string;
	readonly agent_id: string;
	readonly source_message_id: string | null;
	readonly native_kind: NativeInvocationProjectionV1["kind"] | null;
	readonly native_name: unknown;
	readonly native_source: unknown;
	readonly native_version: unknown;
	readonly status: string;
	readonly created_at: Date;
	readonly updated_at: Date;
	readonly trace_id: string | null;
	readonly task_wait_order: string | number | null;
	readonly has_earlier_events: boolean;
	readonly has_later_terminal_event: boolean | null;
}

interface EventRow {
	readonly event_id: string;
	readonly conversation_id: string;
	readonly execution_id: string;
	readonly sequence: string | number;
	readonly conversation_cursor: string | number;
	readonly event_type: string;
	readonly workspace_checkpoint_over_limit?: boolean;
	readonly event_payload: unknown;
	readonly occurred_at: Date;
	readonly trace_id: string | null;
}

interface NativeMetadataObjectScopeRow {
	readonly conversation_id: string;
	readonly conversation_agent: string;
	readonly conversation_actor: string;
	readonly conversation_channel: string;
	readonly conversation_principal_type: string;
	readonly execution_id: string;
	readonly execution_conversation: string;
	readonly execution_agent: string;
	readonly execution_actor: string;
	readonly execution_channel: string;
	readonly execution_principal_type: string;
	readonly session_generation: string | number;
	readonly authorization_revision: string;
	readonly original_host_scope_ref: string | null;
}

interface NativeCapabilityCurrentScopeRow {
	readonly conversation_id: string;
	readonly conversation_agent: string;
	readonly conversation_actor: string;
	readonly conversation_channel: string;
	readonly conversation_principal_type: string;
	readonly conversation_session_generation: string | number;
	readonly conversation_authorization_revision: string;
	readonly conversation_host_scope_ref: string | null;
	readonly execution_id: string;
	readonly execution_conversation: string;
	readonly execution_agent: string;
	readonly execution_actor: string;
	readonly execution_channel: string;
	readonly execution_principal_type: string;
	readonly execution_session_generation: string | number;
	readonly execution_authorization_revision: string;
	readonly execution_host_scope_ref: string | null;
}

interface NativeMetadataCallbackCredentialScopeRow {
	readonly conversation_id: string;
	readonly conversation_agent: string;
	readonly conversation_actor: string;
	readonly conversation_channel: string;
	readonly conversation_principal_type: string;
	readonly execution_id: string;
	readonly execution_conversation: string;
	readonly execution_agent: string;
	readonly execution_actor: string;
	readonly execution_channel: string;
	readonly execution_principal_type: string;
	readonly execution_sandbox_id: string | null;
	readonly allocation_sandbox_id: string | null;
	readonly allocation_namespace: string | null;
	readonly allocation_status: string | null;
	readonly allocation_desired_state: string | null;
	readonly allocation_observation_status: string | null;
	readonly original_host_scope_ref: string | null;
}

interface RuntimeFileExchangeCredentialScopeRow {
	readonly conversation_id: string;
	readonly conversation_agent: string;
	readonly conversation_actor: string;
	readonly conversation_channel: string;
	readonly conversation_principal_type: string;
	readonly execution_id: string;
	readonly execution_conversation: string;
	readonly execution_agent: string;
	readonly execution_actor: string;
	readonly execution_channel: string;
	readonly execution_principal_type: string;
	readonly execution_generation: string | number;
	readonly execution_sandbox_id: string | null;
	readonly allocation_sandbox_id: string | null;
	readonly allocation_generation: string | number | null;
	readonly allocation_resource_fence: string | number | null;
	readonly allocation_namespace: string | null;
	readonly allocation_status: string | null;
	readonly allocation_desired_state: string | null;
	readonly allocation_observation_status: string | null;
}

interface NativeMetadataRuntimeTargetScopeRow {
	readonly registered_host_pod_uid: string | null;
	readonly registered_session_pod_uid: string | null;
	readonly conversation_id: string;
	readonly conversation_agent: string;
	readonly conversation_actor: string;
	readonly conversation_channel: string;
	readonly conversation_principal_type: string;
	readonly conversation_session_generation: string | number;
	readonly conversation_authorization_revision: string;
	readonly conversation_host_scope_ref: string | null;
	readonly execution_id: string;
	readonly execution_conversation: string;
	readonly execution_agent: string;
	readonly execution_actor: string;
	readonly execution_channel: string;
	readonly execution_principal_type: string;
	readonly execution_session_generation: string | number;
	readonly execution_authorization_revision: string;
	readonly execution_host_scope_ref: string | null;
	readonly execution_sandbox_id: string | null;
	readonly allocation_sandbox_id: string | null;
	readonly allocation_resource_name: string | null;
	readonly allocation_workspace_scope: string | null;
	readonly allocation_principal_type: string | null;
	readonly allocation_actor: string | null;
	readonly allocation_channel: string | null;
	readonly allocation_agent: string | null;
	readonly allocation_generation: string | number | null;
	readonly workload_state: unknown;
	readonly allocation_resource_fence: string | number | null;
	readonly allocation_desired_state: string | null;
	readonly allocation_status: string | null;
	readonly allocation_resource_policy: SessionSandboxRuntimeStateV1["policy"];
	readonly allocation_resource_observation: SessionSandboxRuntimeStateV1["observation"];
}

interface RuntimeModelDirectoryDispatchRow {
	readonly conversation_id: string;
	readonly conversation_agent: string;
	readonly conversation_actor: string;
	readonly conversation_channel: string;
	readonly conversation_principal_type: string;
	readonly conversation_host_session_ref: string | null;
	readonly conversation_session_generation: string | number;
	readonly execution_id: string;
	readonly execution_conversation: string;
	readonly execution_agent: string;
	readonly execution_actor: string;
	readonly execution_channel: string;
	readonly execution_principal_type: string;
	readonly turn_id: string;
	readonly session_generation: string | number;
	readonly delivery_fence: string | number;
	readonly trace_id: string | null;
}

interface EventIdentityRow {
	readonly conversation_cursor: string | number;
}

interface EventWindowRow {
	readonly within_window: boolean;
}

interface EventReadOptions {
	readonly afterCursor?: number;
	readonly beforeCursor?: number;
	readonly executionId?: string;
	readonly limit?: number;
}

export class ConversationQueryError extends Error {
	readonly code: "invalid_request" | "unavailable";

	constructor(code: "invalid_request" | "unavailable") {
		super(
			code === "invalid_request"
				? "Conversation query is invalid"
				: "Conversation query is unavailable",
		);
		this.name = "ConversationQueryError";
		this.code = code;
	}
}

function invalidRequest(): never {
	throw new ConversationQueryError("invalid_request");
}

function unavailable(): never {
	throw new ConversationQueryError("unavailable");
}

function text(value: unknown, maximum = 1024): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.includes("\0") ||
		!String.prototype.isWellFormed.call(value) ||
		Buffer.byteLength(value, "utf8") > maximum
	) {
		return unavailable();
	}
	return value;
}

function requestText(value: unknown, maximum = 1024): string {
	try {
		return text(value, maximum);
	} catch {
		return invalidRequest();
	}
}

function safeInteger(value: unknown, minimum: number): number {
	const normalized = typeof value === "string" ? Number(value) : value;
	if (
		typeof normalized !== "number" ||
		!Number.isSafeInteger(normalized) ||
		normalized < minimum
	) {
		return unavailable();
	}
	return normalized;
}

function timestamp(value: unknown): Date {
	try {
		const milliseconds = Date.prototype.getTime.call(value);
		if (!Number.isFinite(milliseconds)) return unavailable();
		return new Date(milliseconds);
	} catch {
		return unavailable();
	}
}

function scope(input: ConversationQueryScopeV1): ConversationQueryScopeV1 {
	try {
		if (types.isProxy(input)) return invalidRequest();
		const value = exactRecord(input, ["actorId", "channelId"], ["principal"]);
		const actorId = requestText(value.actorId);
		const channelId = requestText(value.channelId);
		const principal =
			value.principal === undefined
				? undefined
				: parseTaskPrincipalV1(value.principal);
		const api = channelId === "api" || channelId.startsWith("api:");
		if (
			(api && (!principal || !isTaskApiChannelV1(channelId, principal))) ||
			(principal &&
				(principal.id !== actorId ||
					(!api && channelId !== "eval" && principal.kind !== "user")))
		)
			return invalidRequest();
		return { actorId, channelId, ...(principal ? { principal } : {}) };
	} catch (error) {
		if (error instanceof ConversationQueryError) throw error;
		return invalidRequest();
	}
}

function parsePage(input: ConversationQueryPageV1): ConversationQueryPageV1 {
	try {
		if (
			typeof input !== "object" ||
			input === null ||
			Array.isArray(input) ||
			Object.keys(input).some(
				(key) =>
					key !== "limit" && key !== "cursor" && key !== "includeReadOnly",
			) ||
			(input.includeReadOnly !== undefined &&
				typeof input.includeReadOnly !== "boolean") ||
			!Number.isSafeInteger(input.limit) ||
			input.limit < 1 ||
			input.limit > 100
		) {
			return invalidRequest();
		}
		return {
			limit: input.limit,
			...(input.includeReadOnly === undefined
				? {}
				: { includeReadOnly: input.includeReadOnly }),
			...(input.cursor === undefined
				? {}
				: { cursor: requestText(input.cursor, 4096) }),
		};
	} catch (error) {
		if (error instanceof ConversationQueryError) throw error;
		return invalidRequest();
	}
}

function replaySelector(
	input:
		| { readonly kind: "cursor" | "last-event-id"; readonly value: string }
		| undefined,
) {
	if (input === undefined) return undefined;
	try {
		if (
			typeof input !== "object" ||
			input === null ||
			Array.isArray(input) ||
			Object.keys(input).length !== 2 ||
			(input.kind !== "cursor" && input.kind !== "last-event-id")
		) {
			return invalidRequest();
		}
		return { kind: input.kind, value: requestText(input.value, 4096) };
	} catch (error) {
		if (error instanceof ConversationQueryError) throw error;
		return invalidRequest();
	}
}

type CursorPayload =
	| readonly ["conversation", string, number]
	| readonly ["list", string, string, string, string];

function encodeCursor(payload: CursorPayload): string {
	return `v1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
}

function decodeCursor(value: string): CursorPayload {
	try {
		const encoded = requestText(value, 4096);
		if (!encoded.startsWith("v1.")) return invalidRequest();
		const payload = JSON.parse(
			Buffer.from(encoded.slice(3), "base64url").toString("utf8"),
		) as unknown;
		if (
			!Array.isArray(payload) ||
			encodeCursor(payload as unknown as CursorPayload) !== value
		) {
			return invalidRequest();
		}
		if (
			payload.length === 3 &&
			payload[0] === "conversation" &&
			typeof payload[1] === "string" &&
			typeof payload[2] === "number" &&
			Number.isSafeInteger(payload[2]) &&
			payload[2] >= 0
		) {
			return ["conversation", requestText(payload[1]), payload[2]];
		}
		if (
			payload.length === 5 &&
			payload[0] === "list" &&
			payload.slice(1).every((item) => typeof item === "string")
		) {
			return [
				"list",
				requestText(payload[1], 1024 + "application:".length),
				requestText(payload[2]),
				requestText(payload[3]),
				requestText(payload[4]),
			];
		}
		return invalidRequest();
	} catch (error) {
		if (error instanceof ConversationQueryError) throw error;
		return invalidRequest();
	}
}

function conversationCursor(conversationId: string, cursor: number): string {
	return encodeCursor(["conversation", conversationId, cursor]);
}

function projection(row: ConversationRow): ConversationQueryProjectionV1 {
	const cursor = safeInteger(row.last_conversation_cursor, 0);
	const sandboxReady = isSessionSandboxReadyV1({
		status: row.sandbox_status,
		desiredState: row.sandbox_desired_state,
		resourceFence: Number(row.sandbox_resource_fence),
		observationStatus: row.sandbox_observation_status,
	});
	return {
		conversationId: text(row.id),
		title: row.channel_id === "web" ? row.title : null,
		agentId: text(row.agent_id),
		...(row.sandbox_id === null
			? {}
			: {
					sandbox: parseSessionSandboxBindingV1({
						schemaVersion: 1,
						sandboxId: row.sandbox_id,
						sessionId: row.id,
						agentId: row.agent_id,
						principal: { kind: row.principal_type, id: row.actor_id },
						channelId: row.channel_id,
						generation: Number(row.session_generation),
						resourceName: row.resource_name,
						workspaceScope: row.workspace_scope,
					}),
				}),
		status: row.status,
		sandboxReady,
		...(row.workspace_retention_status && {
			workspaceRetentionStatus: row.workspace_retention_status,
		}),
		...(row.workspace_checkpoint_status && {
			workspaceCheckpointStatus: row.workspace_checkpoint_status,
		}),
		...(!sandboxReady && row.sandbox_upgrading === true
			? { sandboxUpdating: true as const }
			: {}),
		...(!sandboxReady && row.sandbox_resumable === true
			? { sandboxResumable: true as const }
			: {}),
		lastConversationCursor:
			cursor === 0 ? null : conversationCursor(row.id, cursor),
		createdAt: timestamp(row.created_at),
		updatedAt: timestamp(row.updated_at),
	};
}

function message(row: MessageRow): ConversationQueryMessageV1 {
	return {
		messageId: text(row.message_id),
		text: typeof row.text === "string" ? row.text : unavailable(),
		executionId: text(row.execution_id),
		status: text(row.status, 64),
		failureCode: row.failure_code === null ? null : text(row.failure_code, 64),
		createdAt: timestamp(row.created_at),
	};
}

function execution(row: ExecutionRow): ConversationQueryExecutionV1 {
	const nativeFields = NativeInvocationProjectionV1Schema.shape;
	const name = nativeFields.name.safeParse(row.native_name);
	const source = nativeFields.source.safeParse(row.native_source);
	const version = nativeFields.version.safeParse(row.native_version);
	const state =
		row.archive_state == null
			? undefined
			: parseConversationArchiveStateV1(row.archive_state);
	const archive = projectConversationArchiveV1(state);
	return {
		...(archive ? { archive } : {}),
		...(state?.status === "unavailable"
			? {
					archiveFailure: {
						failureRef: state.ref,
						failureRevision: state.revision,
					},
				}
			: {}),
		executionId: text(row.execution_id),
		conversationId: text(row.conversation_id),
		agentId: text(row.agent_id),
		sourceMessageId:
			row.source_message_id === null ? null : text(row.source_message_id),
		...(row.native_kind === "skill" && { nativeSkill: true as const }),
		...(row.native_kind === null || row.native_kind === undefined
			? {}
			: {
					nativeInvocation: {
						kind: row.native_kind,
						...(name.success && name.data ? { name: name.data } : {}),
						...(source.success && source.data ? { source: source.data } : {}),
						...(version.success && version.data
							? { version: version.data }
							: {}),
					},
				}),
		status: text(row.status, 64),
		createdAt: timestamp(row.created_at),
		updatedAt: timestamp(row.updated_at),
		traceId: row.trace_id === null ? null : text(row.trace_id),
		...(row.has_earlier_events ? { hasEarlierEvents: true } : {}),
		...(row.has_later_terminal_event ? { hasLaterTerminalEvent: true } : {}),
		taskWaitOrder:
			row.task_wait_order === null || row.task_wait_order === undefined
				? null
				: safeInteger(row.task_wait_order, 1),
		...(row.status === "failed"
			? { failure: executionFailureFactsV1(row) }
			: {}),
	};
}

function event(row: EventRow): ConversationQueryEventV1 {
	const cursor = safeInteger(row.conversation_cursor, 1);
	const operation =
		row.event_type === "execution.operation"
			? parseConversationOperationEventV2(row.event_payload)
			: undefined;
	return {
		...(operation ? { eventSchemaVersion: 2 as const } : {}),
		...(row.workspace_checkpoint_over_limit
			? { workspaceCheckpointOverLimit: true as const }
			: {}),
		eventId: text(row.event_id),
		conversationId: text(row.conversation_id),
		executionId: text(row.execution_id),
		sequence: safeInteger(row.sequence, 1),
		conversationCursor: conversationCursor(row.conversation_id, cursor),
		eventType: text(row.event_type, 128),
		eventPayload: operation?.fact ?? structuredClone(row.event_payload),
		occurredAt: timestamp(row.occurred_at),
		traceId: row.trace_id === null ? null : text(row.trace_id),
	};
}

const conversationSelection = (additionalFilter = "") => `
 select id, agent_id, status, title, last_conversation_cursor, created_at, updated_at,
   sandbox_id, resource_name, workspace_scope, sandbox_status, sandbox_desired_state, sandbox_resource_fence, sandbox_observation_status, sandbox_upgrading, sandbox_resumable, workspace_checkpoint_status, workspace_retention_status, actor_id, principal_type, channel_id, session_generation
 from (select c.*, s.sandbox_id, s.resource_name, s.workspace_scope,
   s.status as sandbox_status, s.desired_state as sandbox_desired_state,
   s.resource_fence as sandbox_resource_fence, s.resource_observation->>'status' as sandbox_observation_status,
   ${sessionSandboxUpgradingSql} as sandbox_upgrading,
   ${sessionSandboxResumableSql} as sandbox_resumable,
   ${workspaceRetentionStatusSql} as workspace_retention_status,
   case when s.workspace_storage = 'checkpoint' then case
     when s.resource_observation->>'failureCode' = 'workspace.checkpoint_restore' then 'restore_failed'
     when s.checkpoint_state ? 'overLimitSince' then 'over_limit'
     when s.checkpoint_state ? 'overLimitDiscardedAt' then 'discarded'
   end end as workspace_checkpoint_status
   from platform.conversations c left join platform.session_sandbox_allocations s
     on s.conversation_id = c.id
   where ${conversationSandboxReadBindingSql} ${additionalFilter}
 ) as conversations
`;

type RunStatement = <T>(statement: Promise<T>) => Promise<T>;

const runStatement: RunStatement = (statement) => statement;

const retiringReads = new WeakMap<
	ReturnType<typeof postgres>,
	Map<number, () => void>
>();

function retireReadConnection(
	client: ReturnType<typeof postgres>,
	connection: { id: number; terminate(): void },
): Promise<void> {
	let retiring = retiringReads.get(client);
	if (!retiring) {
		const waiters = new Map<number, () => void>();
		const onclose = client.options.onclose;
		client.options.onclose = (id) => {
			const notify = waiters.get(id);
			waiters.delete(id);
			notify?.();
			onclose?.(id);
		};
		retiringReads.set(client, waiters);
		retiring = waiters;
	}
	const closed = Promise.withResolvers<void>();
	retiring.set(connection.id, closed.resolve);
	connection.terminate();
	return closed.promise;
}

function cancellableStatements(signal: AbortSignal, retire: () => void) {
	let active = false;
	let previous: Promise<unknown> = Promise.resolve();
	const cancel = () => {
		// postgres.js flushes the lazy query with setImmediate before Node 24's timer phase.
		setTimeout(() => {
			if (active) retire();
		}, 0);
	};
	signal.addEventListener("abort", cancel, { once: true });
	const run: RunStatement = (statement) => {
		const result = previous.then(async () => {
			if (signal.aborted) return unavailable();
			active = true;
			try {
				const value = await statement;
				if (signal.aborted) return unavailable();
				return value;
			} finally {
				active = false;
			}
		});
		previous = result.catch(() => undefined);
		return result;
	};
	return {
		run,
		dispose: () => signal.removeEventListener("abort", cancel),
	};
}

async function readConversation(
	database: Database,
	readScope: ConversationQueryScopeV1,
	conversationId: string,
	run: RunStatement = runStatement,
): Promise<ConversationRow | undefined> {
	const rows = await run(
		database.unsafe<ConversationRow[]>(
			`${conversationSelection()}
		 where id = $1 and actor_id = $2 and channel_id = $3 and principal_type = $4
		 limit 1`,
			[
				conversationId,
				readScope.actorId,
				readScope.channelId,
				readScope.principal?.kind ?? "user",
			],
		),
	);
	if (rows.length > 1) return unavailable();
	return rows[0];
}

async function readMessages(
	database: Database,
	conversationId: string,
	run: RunStatement = runStatement,
): Promise<ConversationQueryMessageV1[]> {
	const rows = await run(database<MessageRow[]>`
		select message_id, text, execution_id, status, failure_code, created_at
		from platform.conversation_messages
		where conversation_id = ${conversationId}
		order by created_at, message_id
	`);
	return rows.map(message);
}

async function readExecutions(
	database: Database,
	conversationId: string,
	executionId?: string,
	run: RunStatement = runStatement,
	beforeEventCursor?: number,
	upperEventCursor?: number,
): Promise<ConversationQueryExecutionV1[]> {
	const rows = await run(database<ExecutionRow[]>`
		select e.execution_id, e.conversation_id, e.agent_id, e.status, e.created_at, e.updated_at,
			e.task_wait_order::text as task_wait_order,
			(
				select o.payload ->> 'messageId'
				from platform.outbox_items o
				where o.scope_type = 'conversation'
					and o.scope_id = e.conversation_id
					and o.payload ->> 'executionId' = e.execution_id
					and o.operation in (
						'conversation.turn.submit.v1',
						'conversation.turn.regenerate.v1'
					)
				order by o.created_at, o.id
				limit 1
			) as source_message_id,
			case
				when invoke.operation = 'conversation.native-capability.invoke.v2' then 'command'
				when invoke.payload ->> 'capabilityKind' in ('skill', 'command') then invoke.payload ->> 'capabilityKind'
				when invoke.id is not null or exists (
					select 1 from platform.conversation_audit_events a
					where a.conversation_id = e.conversation_id and a.execution_id = e.execution_id
						and a.agent_id = e.agent_id and a.actor_id = e.actor_id
						and a.action = 'conversation.native_capability.accepted'
				) then 'unknown'
			end as native_kind,
			admitted.name as native_name, admitted.source as native_source,
			invoke.payload ->> 'capabilitySourceVersion' as native_version,
			(
				select a.trace_id
				from platform.conversation_audit_events a
				where a.execution_id = e.execution_id
				order by a.occurred_at, a.id
				limit 1
			) as trace_id,
			${
				beforeEventCursor === undefined
					? database`false`
					: database`exists (
					-- One bounded boolean per already-returned Execution. Do not aggregate
					-- every historical execution ID into the page result.
					select 1
					from platform.conversation_events earlier
					where earlier.conversation_id = e.conversation_id
						and earlier.execution_id = e.execution_id
						and earlier.conversation_cursor < ${beforeEventCursor}
				)`
			} as has_earlier_events,
			${
				upperEventCursor === undefined
					? database`false`
					: database`
				(e.execution_id, e.status::text) in (
					select execution_id, event_payload ->> 'status'
					from platform.conversation_events
					where conversation_id = ${conversationId}
						and conversation_cursor >= ${upperEventCursor}
						and event_type = 'execution.status'
						and event_payload ->> 'status' in ('completed', 'failed', 'cancelled')
				)
			`
			} as has_later_terminal_event,
			(select a.details->'archive' from platform.audit_events a
			 where a.target_type='execution' and a.target_id=e.execution_id and a.agent_id=e.agent_id
			 and a.action='conversation.archive.observed' and a.id >= ('conversation.archive:' || e.execution_id || ':') and a.id < ('conversation.archive:' || e.execution_id || ':~')
			 and a.details->'binding'->>'conversationId'=e.conversation_id
			 and a.details->'binding'->>'executionId'=e.execution_id
			 and a.details->'binding'->'principal'->>'id'=e.actor_id
			 and a.details->'binding'->'principal'->>'kind'=e.principal_type
			 and a.details->'binding'->>'generation'=e.session_generation::text
			 and a.details->'binding'->>'executionFence'=e.delivery_fence::text
			 and a.details->'binding'->>'hostSessionRef'=coalesce(e.accepted_original_host_session_ref,e.original_submit_host_session_ref)
			 and a.details->'binding'->>'requestDigest'=e.original_operation_digest
			 order by a.id desc limit 1) as archive_state,
			${executionFailureFactsSql(database)}
		from platform.conversation_executions e
		join platform.conversations c on c.id = e.conversation_id
			and c.agent_id = e.agent_id and c.actor_id = e.actor_id
			and c.channel_id = e.channel_id and c.principal_type = e.principal_type
		left join platform.outbox_items invoke on invoke.id = 'conversation:native-capability:' || e.execution_id
			and invoke.scope_type = 'conversation' and invoke.scope_id = e.conversation_id
			and invoke.operation in ('conversation.native-capability.invoke.v1', 'conversation.native-capability.invoke.v2')
			and invoke.payload ->> 'executionId' = e.execution_id and invoke.payload ->> 'conversationId' = e.conversation_id
			and invoke.payload ->> 'agentId' = e.agent_id and invoke.payload ->> 'actorId' = e.actor_id
			and invoke.payload ->> 'channelId' = e.channel_id and invoke.payload ->> 'turnId' = e.turn_id
			and invoke.payload ->> 'sessionGeneration' = e.session_generation::text
		left join lateral (
			select
				min(case when invoke.operation = 'conversation.native-capability.invoke.v1'
					then i.result #>> '{plan,capability,name}' else i.result #>> '{commandDisplay,name}' end) as name,
				min(case when invoke.operation = 'conversation.native-capability.invoke.v1'
					then i.result #>> '{plan,capability,source,name}' else i.result #>> '{commandDisplay,source}' end) as source
			from platform.idempotency_records i
			where invoke.id is not null and i.scope_type = 'conversation'
				and i.scope_id = e.conversation_id and i.actor_id = e.actor_id and i.status = 'completed'
				and i.result #>> '{plan,executionId}' = e.execution_id and i.result #>> '{plan,conversationId}' = e.conversation_id
				and i.result #>> '{plan,agentId}' = e.agent_id and i.result #>> '{plan,actorId}' = e.actor_id
				and i.result #>> '{plan,channelId}' = e.channel_id and i.result #>> '{plan,turnId}' = e.turn_id
				and i.result #>> '{plan,outbox,id}' = invoke.id
				and (
					(invoke.operation = 'conversation.native-capability.invoke.v1'
						and i.command_type = 'native-capability.invoke'
						and i.result #>> '{plan,capability,id}' = invoke.payload ->> 'capabilityId'
						and i.result #>> '{plan,capability,kind}' = invoke.payload ->> 'capabilityKind'
						and i.result #>> '{plan,capability,directoryRevision}' = invoke.payload ->> 'directoryRevision'
						and i.result #>> '{plan,capability,source,version}' = invoke.payload ->> 'capabilitySourceVersion')
					or (invoke.operation = 'conversation.native-capability.invoke.v2'
						and i.command_type = 'native-capability.invoke.v2'
						and i.idempotency_key = invoke.payload ->> 'idempotencyKey'
						and i.result #>> '{plan,operationDigest}' = invoke.payload ->> 'operationDigest')
				)
			having count(*) = 1
		) admitted on true
		where e.conversation_id = ${conversationId}
			and (${executionId ?? null}::text is null or e.execution_id = ${executionId ?? null})
		order by e.created_at, e.execution_id
	`);
	return rows.map(execution);
}

/** Only project private facts from the original admission. A journal may survive a restore. */
async function readSkillEvidence(
	transaction: postgres.TransactionSql,
	scope: ConversationQueryScopeV1,
	execution: ConversationQueryExecutionV1,
	release: PostgresConversationQueryOptionsV1["codexWorkspaceSummary"],
): Promise<SkillEvidenceProjectionV1 | undefined> {
	const { agentId, conversationId, executionId } = execution;
	if (!agentId || execution.nativeInvocation?.kind !== "skill") return;
	const [row] = await transaction<{ skill_evidence: unknown }[]>`
		select e.skill_evidence from platform.conversation_executions e
		join platform.outbox_items o on o.id = 'conversation:native-capability:' || e.execution_id
			and o.operation = 'conversation.native-capability.invoke.v1'
			and o.payload->>'capabilityId' = e.skill_evidence #>> '{bytes,payload,capabilityId}'
			and o.payload->>'directoryRevision' = e.skill_evidence #>> '{bytes,payload,directoryRevision}'
			and o.payload->>'parametersDigest' = e.skill_evidence #>> '{bytes,payload,parametersDigest}'
		join platform.task_authorization_records t on t.execution_id = e.execution_id and t.revoked_at is null
			and t.boundary #>> '{principal,id}' = e.actor_id
			and t.boundary #>> '{principal,kind}' = 'user'
			and t.boundary->>'agentId' = e.agent_id and t.boundary->>'channelId' = e.channel_id
			and t.boundary->>'agentAuthorizationRevision' = e.authorization_revision
		where e.conversation_id = ${conversationId} and e.execution_id = ${executionId}
			and e.runtime_submit_protocol = 'v4' and e.channel_id = 'web' and e.principal_type = 'user'
			and e.actor_id = ${scope.actorId} and e.channel_id = ${scope.channelId}
			and e.principal_type = ${scope.principal?.kind ?? "user"}
			and not exists (select 1 from platform.platform_user_disables d where d.user_id=e.actor_id)
	`;
	const journal = RuntimeSkillEvidenceJournalV1Schema.safeParse(
		row?.skill_evidence,
	);
	if (!journal.success) return;
	const { bytes, native } = journal.data;
	const { fact, ...binding } = bytes.payload;
	if (
		bytes.executionId !== executionId ||
		fact !== "bytes_verified" ||
		binding.version !== execution.nativeInvocation.version
	)
		return;
	// The optional receipt cannot make an independently authorized result unreadable.
	if (
		!(await matchesOriginalSkillEvidence(
			transaction,
			conversationId,
			agentId,
			executionId,
			binding,
			release,
		).catch(() => false))
	)
		return;
	const accepted =
		native?.executionId === executionId &&
		native.adapterEventKey !== bytes.adapterEventKey &&
		native.cursor !== bytes.cursor &&
		isDeepStrictEqual(native.payload, { ...binding, fact: "native_accepted" });
	return {
		byteVerification: { status: "verified" },
		nativeAcceptance: accepted
			? { status: "verified" }
			: { status: "unverified", reason: "NATIVE_ACCEPTANCE_UNCONFIRMED" },
	};
}

async function readEvents(
	database: Database,
	conversationId: string,
	options: EventReadOptions = {},
	run: RunStatement = runStatement,
): Promise<ConversationQueryEventV1[]> {
	// Every event of an Execution carries the same trace: its first audit
	// record. Look it up once per Execution in the page, not once per event,
	// so an incremental replay costs only the Executions it returns (#1732).
	const rows = await run(database<EventRow[]>`
		with page as materialized (
			select e.event_id, e.conversation_id, e.execution_id, e.sequence,
				e.conversation_cursor, e.event_type, e.event_payload, e.occurred_at,
				(e.source='platform' and e.event_type='execution.detail'
					and e.adapter_event_key='platform:workspace-checkpoint-over-limit'
					and x.checkpoint_result->>'outcome'='over_limit'
					and x.checkpoint_result->>'sequence'=x.required_checkpoint_sequence::text
					and x.status in ('completed','failed','cancelled')) as workspace_checkpoint_over_limit
			from platform.conversation_events e
			join platform.conversation_executions x
				on x.execution_id = e.execution_id and x.conversation_id = e.conversation_id
			join platform.conversations c on c.id = x.conversation_id
				and c.agent_id = x.agent_id and c.actor_id = x.actor_id
				and c.principal_type = x.principal_type and c.channel_id = x.channel_id
			where e.conversation_id = ${conversationId}
				and e.conversation_cursor > ${options.afterCursor ?? 0}
				${options.beforeCursor === undefined ? database`` : database`and e.conversation_cursor < ${options.beforeCursor}`}
				${options.executionId === undefined ? database`` : database`and e.execution_id = ${options.executionId}`}
			order by e.conversation_cursor
			${options.limit === undefined ? database`` : database`limit ${options.limit}`}
		), traces as materialized (
			select executions.execution_id,
				(
					select a.trace_id
					from platform.conversation_audit_events a
					where a.execution_id = executions.execution_id
					order by a.occurred_at, a.id
					limit 1
				) as trace_id
			from (select distinct execution_id from page) executions
		)
		select page.*, traces.trace_id
		from page
		left join traces on traces.execution_id = page.execution_id
		order by page.conversation_cursor
	`);
	return rows.map(event);
}

/**
 * 会话详情的一页事件（工程 Spec §8.2，#1812、#3068）。每页是连续的游标区间、由完整 Execution
 * 组成：从最近的 Execution 往前加入，`reasoning.delta` 以外的事件累计到 `limit` 条为止（跨过的
 * 那个 Execution 仍完整加入）；页内事件总数不超过 `maxEvents`，加入后会超出的 Execution 留给
 * 更早的页。最近开始的 Execution 自身超过上限时只返回它，单轮回复不被切断。
 */
async function readEventPage(
	database: Database,
	conversationId: string,
	options: {
		readonly beforeCursor?: number;
		readonly limit: number;
		readonly maxEvents: number;
	},
	run: RunStatement = runStatement,
): Promise<{
	readonly events: readonly ConversationQueryEventV1[];
	readonly eventWindow: ConversationEventWindowV1;
	readonly eventBoundary?: number;
}> {
	// 只扫描最近的 maxEvents + 1 条：超过这个范围的起点必然超出总上限。
	const [boundary] = await run(database<
		{
			counted_start: string | number | null;
			first_start: string | number | null;
			overflow_cursor: string | number | null;
			capped_start: string | number | null;
			latest_start: string | number | null;
		}[]
	>`
		with recent as materialized (
			select e.conversation_cursor, e.execution_id, e.event_type
			from platform.conversation_events e
			where e.conversation_id = ${conversationId}
				${options.beforeCursor === undefined ? database`` : database`and e.conversation_cursor < ${options.beforeCursor}`}
			order by e.conversation_cursor desc
			limit ${options.maxEvents + 1}
		), starts as materialized (
			select r.execution_id, (
				select min(e.conversation_cursor)
				from platform.conversation_events e
				where e.conversation_id = ${conversationId}
					and e.execution_id = r.execution_id
			) as execution_start
			from (select distinct execution_id from recent) r
		), counted as (
			select r.execution_id
			from recent r
			where r.event_type not in ('reasoning.delta', 'text.phase')
			order by r.conversation_cursor desc
			offset ${Math.max(0, options.limit - 1)}
			limit 1
		), overflow as (
			select r.conversation_cursor
			from recent r
			order by r.conversation_cursor desc
			offset ${options.maxEvents}
			limit 1
		)
		select
			(select s.execution_start from starts s
				join counted c on c.execution_id = s.execution_id) as counted_start,
			(select min(r.conversation_cursor) from recent r) as first_start,
			(select o.conversation_cursor from overflow o) as overflow_cursor,
			(select min(s.execution_start) from starts s cross join overflow o
				where s.execution_start > o.conversation_cursor) as capped_start,
			(select max(s.execution_start) from starts s) as latest_start
	`);
	const position = (value: string | number | null | undefined) =>
		value === null || value === undefined ? undefined : safeInteger(value, 1);
	const overflowCursor = position(boundary?.overflow_cursor);
	// 计数窗口的起点：第 limit 条非思考事件所在 Execution 的开头；不足 limit 条且没有超出总上限时
	// 读到最早的事件。
	const countedStart =
		position(boundary?.counted_start) ??
		(overflowCursor === undefined
			? position(boundary?.first_start)
			: undefined);
	// 总上限的起点：完全落在最近 maxEvents 条之内的最早 Execution；没有时只保留最近开始的 Execution。
	const cappedStart =
		overflowCursor === undefined
			? undefined
			: (position(boundary?.capped_start) ?? position(boundary?.latest_start));
	const pageStart = Math.max(countedStart ?? 0, cappedStart ?? 0);
	const events =
		pageStart === 0
			? []
			: await readEvents(
					database,
					conversationId,
					{
						afterCursor: pageStart - 1,
						limit: undefined,
						...(options.beforeCursor === undefined
							? {}
							: { beforeCursor: options.beforeCursor }),
					},
					run,
				);
	const [earlier] = await run(database<{ cursor: string | number | null }[]>`
		select max(e.conversation_cursor) as cursor
		from platform.conversation_events e
		where e.conversation_id = ${conversationId}
			and e.conversation_cursor < ${pageStart}
	`);
	const beforeCursor =
		earlier?.cursor === null || earlier?.cursor === undefined
			? null
			: conversationCursor(conversationId, pageStart);
	return {
		events,
		eventWindow: { hasEarlier: beforeCursor !== null, beforeCursor },
		eventBoundary: pageStart,
	};
}

async function isWithinReplayTimeWindow(
	database: Database,
	conversationId: string,
	afterCursor: number,
	latestCursor: number,
	replayWindowMs: number,
	executionId?: string,
	run: RunStatement = runStatement,
): Promise<boolean> {
	if (afterCursor === latestCursor) return true;
	const anchorCursor = afterCursor + 1;
	const rows = await run(database<EventWindowRow[]>`
		select persisted_at >= now() - (${replayWindowMs}::bigint * interval '1 millisecond')
			as within_window
		from platform.conversation_events
		where conversation_id = ${conversationId}
			${executionId === undefined ? database`and conversation_cursor = ${anchorCursor}` : database`and execution_id = ${executionId} and conversation_cursor > ${afterCursor}`}
		order by conversation_cursor
		limit 1
	`);
	return rows[0]?.within_window === true;
}

/** Exported for tests only; not part of the package surface. */
export async function repeatableRead<T>(
	client: ReturnType<typeof postgres>,
	read: (transaction: postgres.TransactionSql, run: RunStatement) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) return unavailable();
	let retirement: Promise<void> | undefined;
	try {
		const result = await client.begin(
			"isolation level repeatable read read only",
			async (transaction) => {
				if (!signal) return read(transaction, runStatement);
				if (signal.aborted) return unavailable();
				let retire: (() => void) | undefined;
				// Use the dispatch hook postgres.js 3.4.9 uses to reserve the transaction's
				// connection. On abort, only this connection is retired. PostgreSQL checks
				// for its disconnect even while the query is running.
				const captureConnection = {
					prepare: false,
					onexecute(connection: { id: number; terminate(): void }) {
						retire = () => {
							retirement = retireReadConnection(client, connection);
						};
						return true;
					},
				};
				await transaction.unsafe(
					"set local client_connection_check_interval = '100ms'",
					[],
					captureConnection,
				);
				if (!retire || signal.aborted) return unavailable();
				const statements = cancellableStatements(signal, retire);
				try {
					const value = await read(transaction, statements.run);
					if (signal.aborted) return unavailable();
					return value;
				} finally {
					statements.dispose();
				}
			},
		);
		if (signal?.aborted) return unavailable();
		return result as T;
	} finally {
		// Let begin reject and process the rollback before waiting for the socket
		// close. A late rollback would move the already closed slot out of the pool.
		if (retirement) await retirement;
	}
}

function countResource(value: unknown): number {
	if (typeof value !== "string" || !/^\d+$/.test(value))
		throw new Error("Platform resource snapshot is unavailable");
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed))
		throw new Error("Platform resource snapshot is unavailable");
	return parsed;
}

const activeResourceSnapshots = new WeakSet<postgres.Sql>();

/** The Store query and both process samplers share this bounded timeout. */
export const platformQueueResourceSnapshotTimeoutMs = 2_000;

function boundedResourceSnapshotDuration(startedAt: number): number {
	const duration = performance.now() - startedAt;
	if (!Number.isFinite(duration)) return platformQueueResourceSnapshotTimeoutMs;
	return Math.min(
		platformQueueResourceSnapshotTimeoutMs,
		Math.max(0, duration),
	);
}

/** Read one bounded, read-only resource snapshot for the observability consumer. */
export async function readPlatformQueueResourceSnapshot(
	client: postgres.Sql,
	signal: AbortSignal,
): Promise<PlatformQueueResourceSnapshot> {
	const startedAt = performance.now();
	const unavailable = () =>
		new Error("Platform resource snapshot is unavailable");
	if (signal.aborted) throw unavailable();
	if (activeResourceSnapshots.has(client)) throw unavailable();
	activeResourceSnapshots.add(client);
	const controller = new AbortController();
	const operationSignal = controller.signal;
	let callerAborted: boolean = signal.aborted;
	const onAbort = () => {
		callerAborted = true;
		controller.abort();
	};
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	const timer = setTimeout(
		() => controller.abort(),
		platformQueueResourceSnapshotTimeoutMs,
	);
	let rejectOnAbort: () => void = () => {};
	let removeOperationAbortListener = () => {};
	let began = false;
	let snapshot: Promise<PlatformQueueResourceSnapshot> | undefined;
	const releaseClient = () => {
		removeOperationAbortListener();
		activeResourceSnapshots.delete(client);
	};
	try {
		const cancelled = new Promise<never>((_, reject) => {
			rejectOnAbort = () => reject(unavailable());
			operationSignal.addEventListener("abort", rejectOnAbort, {
				once: true,
			});
			if (operationSignal.aborted) rejectOnAbort();
		});
		let currentQuery: { cancel(): void } | undefined;
		const onOperationAbort = () => currentQuery?.cancel();
		operationSignal.addEventListener("abort", onOperationAbort);
		removeOperationAbortListener = () =>
			operationSignal.removeEventListener("abort", onOperationAbort);
		const runQuery = async <T>(
			query: Promise<T> & { cancel(): void },
		): Promise<T> => {
			currentQuery = query;
			try {
				if (operationSignal.aborted) query.cancel();
				return await query;
			} finally {
				if (currentQuery === query) currentQuery = undefined;
			}
		};
		snapshot = client.begin("read only", async (transaction) => {
			if (operationSignal.aborted) throw unavailable();
			await runQuery(transaction`set local statement_timeout = '2000ms'`);
			if (operationSignal.aborted) throw unavailable();
			const rows = await runQuery(transaction<
				{
					task_waiting: string;
					outbox_pending: string;
					oldest_waiting_at?: string | null;
				}[]
			>`
		with waiting as (
			select distinct e.execution_id, e.created_at
				from platform.conversation_executions e
				join platform.conversations c
					on c.id = e.conversation_id
					and c.agent_id = e.agent_id
					and c.actor_id = e.actor_id
					and c.channel_id = e.channel_id
					and c.session_generation = e.session_generation
					and c.authorization_revision = e.authorization_revision
				where e.status = 'submitted'
					and c.status <> 'unavailable'
					and exists (
						select 1
						from platform.outbox_items o
						where o.scope_type = 'conversation'
							and o.scope_id = c.id
							and o.operation in (
								'conversation.turn.submit.v1',
								'conversation.turn.regenerate.v1'
							)
							and o.status in ('pending', 'retry_scheduled', 'processing')
							and o.payload->>'schemaVersion' = '1'
							and o.payload->>'conversationId' = e.conversation_id
							and o.payload->>'executionId' = e.execution_id
							and o.payload->>'sessionGeneration' = e.session_generation::text
							and o.payload->>'turnId' = e.turn_id
							and not (o.payload ? 'metadataRecovery')
							and exists (
								select 1
								from platform.conversation_messages m
								where m.message_id = o.payload->>'messageId'
									and m.conversation_id = e.conversation_id
									and m.actor_id = e.actor_id
									and m.role = 'user'
									and m.status = 'submitted'
									and (
										o.operation = 'conversation.turn.regenerate.v1'
										or m.execution_id = e.execution_id
									)
							)
					)
					and not exists (
						select 1
						from platform.conversation_stops s
						where s.execution_id = e.execution_id
					)
					and not exists (
						select 1
						from platform.task_authorization_records a
						where a.execution_id = e.execution_id
							and a.revoked_at is not null
					)
					and not exists (
						select 1
						from platform.conversation_generation_tombstones t
						where t.execution_id = e.execution_id
							and t.conversation_id = e.conversation_id
							and t.session_generation = e.session_generation
							and t.status = 'pending'
					))
		select (select count(*)::text from waiting) as task_waiting,
			(select min(created_at)::text from waiting) as oldest_waiting_at,
			(select count(*)::text from platform.outbox_items
				where status in ('pending', 'retry_scheduled')) as outbox_pending
	`);
			if (operationSignal.aborted) throw unavailable();
			if (rows.length !== 1) throw unavailable();
			return {
				taskWaiting: countResource(rows[0]?.task_waiting),
				outboxPending: countResource(rows[0]?.outbox_pending),
				oldestWaitingAt: rows[0]?.oldest_waiting_at
					? new Date(rows[0].oldest_waiting_at).toISOString()
					: null,
				queryDurationMs: boundedResourceSnapshotDuration(startedAt),
			};
		});
		began = true;
		const queueSnapshot = await Promise.race([snapshot, cancelled]);
		if (operationSignal.aborted) {
			if (callerAborted) throw unavailable();
			return queueSnapshot;
		}
		// Keep the existing mock/adapter behavior for an empty transaction result;
		// a real Store transaction always returns the complete queue snapshot.
		if (!queueSnapshot) {
			releaseClient();
			return queueSnapshot as PlatformQueueResourceSnapshot;
		}

		return queueSnapshot;
	} catch {
		if (!began) {
			releaseClient();
		}
		// Sampling errors never expose driver messages, connection details or raw data.
		throw unavailable();
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
		operationSignal.removeEventListener("abort", rejectOnAbort);
		if (!began) {
			releaseClient();
		} else {
			void Promise.allSettled(
				[snapshot].filter((value) => value !== undefined),
			).then(() => {
				releaseClient();
			});
		}
	}
}

export class PostgresConversationQueryV1 {
	readonly #evaluationCurrent: PostgresConversationQueryOptionsV1["evaluationCurrent"];
	readonly #codexWorkspaceSummary: PostgresConversationQueryOptionsV1["codexWorkspaceSummary"];
	readonly #client: ReturnType<typeof postgres>;
	readonly #replayWindow: number;
	readonly #replayWindowMs: number;
	readonly #eventWindow: number | undefined;
	readonly #eventWindowMaxEvents: number;

	constructor(options: PostgresConversationQueryOptionsV1) {
		this.#codexWorkspaceSummary = options.codexWorkspaceSummary;
		this.#evaluationCurrent = options.evaluationCurrent;
		try {
			if (
				!Number.isSafeInteger(options.replayWindow ?? 100) ||
				(options.replayWindow ?? 100) < 1 ||
				(options.replayWindow ?? 100) > 1000 ||
				!Number.isSafeInteger(
					options.replayWindowMs ?? defaultReplayWindowMs,
				) ||
				(options.replayWindowMs ?? defaultReplayWindowMs) < 1 ||
				(options.replayWindowMs ?? defaultReplayWindowMs) >
					maximumReplayWindowMs ||
				(options.eventWindow !== undefined &&
					(!Number.isSafeInteger(options.eventWindow) ||
						options.eventWindow < 1 ||
						options.eventWindow > 10_000)) ||
				(options.eventWindowMaxEvents !== undefined &&
					(!Number.isSafeInteger(options.eventWindowMaxEvents) ||
						options.eventWindowMaxEvents < 1 ||
						options.eventWindowMaxEvents > 10_000))
			) {
				invalidRequest();
			}
			const databaseUrl = platformDatabaseUrlFromEnvironment({
				PLATFORM_DATABASE_URL: options.databaseUrl,
			});
			this.#client = postgres(databaseUrl, { max: 10 });
			this.#replayWindow = options.replayWindow ?? 100;
			this.#replayWindowMs = options.replayWindowMs ?? defaultReplayWindowMs;
			this.#eventWindow = options.eventWindow;
			this.#eventWindowMaxEvents =
				options.eventWindowMaxEvents ?? defaultEventWindowMaxEvents;
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			unavailable();
		}
	}

	readResourceSnapshot(
		signal: AbortSignal,
	): Promise<PlatformQueueResourceSnapshot> {
		return readPlatformQueueResourceSnapshot(this.#client, signal);
	}

	readRecentPersonalConversations(input: RecentPersonalConversationsQueryV1) {
		return readRecentPersonalConversations(this.#client, input, projection);
	}

	async readNativeMetadataObjectScopeV1(
		inputScope: ConversationQueryScopeV1,
		conversationIdInput: string,
		executionIdInput: string,
		signal?: AbortSignal,
	): Promise<NativeMetadataObjectScopeResponseV1 | undefined>;
	async readNativeMetadataObjectScopeV1(
		request: NativeMetadataObjectScopeRequestV1,
	): Promise<NativeMetadataObjectScopeResponseV1 | undefined>;
	async readNativeMetadataObjectScopeV1(
		inputOrRequest:
			| ConversationQueryScopeV1
			| NativeMetadataObjectScopeRequestV1,
		conversationIdInput?: string,
		executionIdInput?: string,
		signal?: AbortSignal,
	): Promise<NativeMetadataObjectScopeResponseV1 | undefined> {
		const request =
			"scope" in inputOrRequest
				? inputOrRequest
				: {
						scope: inputOrRequest,
						conversationId: conversationIdInput,
						executionId: executionIdInput,
						signal,
					};
		const readScope = scope(request.scope);
		const conversationId = requestText(request.conversationId);
		const executionId = requestText(request.executionId);
		// API/application metadata reads remain closed until their current
		// credential contract is connected. Web uses the original-user policy.
		if (readScope.channelId !== "web") return undefined;
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const rows = await run(
						transaction<NativeMetadataObjectScopeRow[]>`
							/* native_metadata_read.original_execution */
							select
								c.id as conversation_id,
								c.agent_id as conversation_agent,
								c.actor_id as conversation_actor,
								c.channel_id as conversation_channel,
								c.principal_type as conversation_principal_type,
								e.execution_id,
								e.conversation_id as execution_conversation,
								e.agent_id as execution_agent,
								e.actor_id as execution_actor,
								e.channel_id as execution_channel,
								e.principal_type as execution_principal_type,
								e.session_generation::text,
								e.authorization_revision,
								coalesce(e.accepted_original_host_session_ref, e.original_submit_host_session_ref) as original_host_scope_ref
							from platform.conversations c
							join platform.conversation_executions e
								on e.conversation_id = c.id
								and e.agent_id = c.agent_id
								and e.actor_id = c.actor_id
								and e.channel_id = c.channel_id
								and e.principal_type = c.principal_type
								and e.execution_id = ${executionId}
							where c.id = ${conversationId}
								and c.actor_id = ${readScope.actorId}
								and c.channel_id = ${readScope.channelId}
								and c.principal_type = ${readScope.principal?.kind ?? "user"}
							limit 2
						`,
					);
					if (rows.length === 0) return undefined;
					const row = rows[0];
					if (
						rows.length !== 1 ||
						!row ||
						row.conversation_id !== conversationId ||
						row.execution_id !== executionId ||
						row.execution_conversation !== row.conversation_id ||
						row.conversation_agent !== row.execution_agent ||
						row.conversation_actor !== row.execution_actor ||
						row.conversation_channel !== row.execution_channel ||
						row.conversation_principal_type !== row.execution_principal_type ||
						(row.execution_principal_type !== "user" &&
							row.execution_principal_type !== "application") ||
						row.execution_actor !== readScope.actorId ||
						row.execution_channel !== readScope.channelId
					)
						return unavailable();
					return {
						...NativeMetadataObjectScopeV1Schema.parse({
							schemaVersion: 1,
							principal: {
								kind:
									row.execution_principal_type === "application"
										? "application"
										: "user",
								id: row.execution_actor,
							},
							agentId: row.execution_agent,
							channelId: row.execution_channel,
							conversationId: row.execution_conversation,
							executionId: row.execution_id,
							sessionGeneration: safeInteger(row.session_generation, 1),
							authorizationRevision: row.authorization_revision,
						}),
						originalHostScopeRef: row.original_host_scope_ref,
					};
				},
				request.signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	/**
	 * Resolve the current Web Host execution used to revalidate a native
	 * capability.  Every identity/fence comparison is intentionally repeated in
	 * SQL and in the result guard so cross-scope, generation, revision, or Host
	 * drift returns no scope.
	 */
	async readNativeCapabilityCurrentScopeV1(
		request: NativeCapabilityCurrentScopeRequestV1,
	): Promise<NativeCapabilityCurrentScopeResponseV1 | undefined> {
		const readScope = scope(request.scope);
		const agentId = requestText(request.agentId);
		const conversationId = requestText(request.conversationId);
		if (readScope.channelId !== "web") return undefined;
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const rows = await run(
						transaction<NativeCapabilityCurrentScopeRow[]>`
							/* native_capability_admission.current_scope */
							select
								c.id as conversation_id,
								c.agent_id as conversation_agent,
								c.actor_id as conversation_actor,
								c.channel_id as conversation_channel,
								c.principal_type as conversation_principal_type,
								c.session_generation as conversation_session_generation,
								c.authorization_revision as conversation_authorization_revision,
								c.host_session_ref as conversation_host_scope_ref,
								e.execution_id,
								e.conversation_id as execution_conversation,
								e.agent_id as execution_agent,
								e.actor_id as execution_actor,
								e.channel_id as execution_channel,
								e.principal_type as execution_principal_type,
								e.session_generation as execution_session_generation,
								e.authorization_revision as execution_authorization_revision,
								coalesce(e.accepted_original_host_session_ref, e.original_submit_host_session_ref) as execution_host_scope_ref
							from platform.conversations c
							join platform.conversation_executions e
								on e.conversation_id = c.id
								and e.agent_id = c.agent_id
								and e.actor_id = c.actor_id
								and e.channel_id = c.channel_id
								and e.principal_type = c.principal_type
								and e.session_generation = c.session_generation
								and e.authorization_revision = c.authorization_revision
								and e.accepted_original_host_session_ref = c.host_session_ref
							where c.id = ${conversationId}
								and c.agent_id = ${agentId}
								and c.actor_id = ${readScope.actorId}
								and c.channel_id = ${readScope.channelId}
								and c.principal_type = ${readScope.principal?.kind ?? "user"}
								and c.channel_id = 'web'
								and c.principal_type = 'user'
								and c.host_session_ref is not null
							order by e.updated_at desc, e.execution_id
							limit 1
						`,
					);
					if (rows.length !== 1) return undefined;
					const row = rows[0];
					if (
						!row ||
						row.conversation_id !== conversationId ||
						row.execution_conversation !== row.conversation_id ||
						row.conversation_agent !== row.execution_agent ||
						row.conversation_actor !== row.execution_actor ||
						row.conversation_channel !== row.execution_channel ||
						row.conversation_principal_type !== row.execution_principal_type ||
						row.conversation_agent !== agentId ||
						row.conversation_actor !== readScope.actorId ||
						row.conversation_channel !== readScope.channelId ||
						row.conversation_principal_type !== "user" ||
						row.conversation_host_scope_ref === null ||
						row.execution_host_scope_ref !== row.conversation_host_scope_ref ||
						row.execution_session_generation !==
							row.conversation_session_generation ||
						row.execution_authorization_revision !==
							row.conversation_authorization_revision
					)
						return undefined;
					return {
						agentId: row.conversation_agent,
						actorId: row.conversation_actor,
						channelId: row.conversation_channel,
						conversationId: row.conversation_id,
						executionId: row.execution_id,
						sessionGeneration: safeInteger(
							row.conversation_session_generation,
							1,
						),
						authorizationRevision: row.conversation_authorization_revision,
						currentHostScopeRef: row.conversation_host_scope_ref,
					};
				},
				request.signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	/**
	 * Read the current Runtime target for one already-authorized native metadata
	 * binding.  The query proves the persisted Conversation/Execution identity
	 * and current generation/revision/Host binding in SQL, then reuses the
	 * Session Sandbox receipt validator for policy, observation, and resource
	 * fence checks.  It never returns a caller-selected URL or token.
	 */
	async readNativeMetadataRuntimeTargetScopeV1(
		request: NativeMetadataRuntimeTargetScopeRequestV1,
	): Promise<NativeMetadataRuntimeTargetScopeResponseV1 | undefined> {
		const readScope = scope(request.scope);
		const agentId = requestText(request.agentId);
		const conversationId = requestText(request.conversationId);
		const executionId = requestText(request.executionId);
		if (readScope.channelId !== "web") return undefined;
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const rows = await run(
						transaction<NativeMetadataRuntimeTargetScopeRow[]>`
							/* native_metadata_read.current_runtime_target */
							select
								c.id as conversation_id,
								c.agent_id as conversation_agent,
								c.actor_id as conversation_actor,
								c.channel_id as conversation_channel,
								c.principal_type as conversation_principal_type,
								c.session_generation as conversation_session_generation,
								c.authorization_revision as conversation_authorization_revision,
								c.host_session_ref as conversation_host_scope_ref,
								e.execution_id,
								e.conversation_id as execution_conversation,
								e.agent_id as execution_agent,
								e.actor_id as execution_actor,
								e.channel_id as execution_channel,
								e.principal_type as execution_principal_type,
								e.session_generation as execution_session_generation,
								e.authorization_revision as execution_authorization_revision,
								coalesce(e.accepted_original_host_session_ref, e.original_submit_host_session_ref) as execution_host_scope_ref,
								e.managed_runtime_target#>>'{registration,podUid}' as registered_host_pod_uid,
								e.managed_runtime_target->>'sessionPodUid' as registered_session_pod_uid,
								e.sandbox_id as execution_sandbox_id,
								s.sandbox_id as allocation_sandbox_id,
								s.resource_name as allocation_resource_name,
								s.workspace_scope as allocation_workspace_scope,
								s.principal_type as allocation_principal_type,
								s.actor_id as allocation_actor,
								s.channel_id as allocation_channel,
								s.agent_id as allocation_agent,
								s.session_generation as allocation_generation,
								s.resource_fence as allocation_resource_fence,
								s.desired_state as allocation_desired_state,
								s.status as allocation_status,
								s.resource_policy as allocation_resource_policy,
								s.resource_observation as allocation_resource_observation,
								w.state as workload_state
							from platform.conversations c
							join platform.conversation_executions e
								on e.conversation_id = c.id
								and e.agent_id = c.agent_id
								and e.actor_id = c.actor_id
								and e.channel_id = c.channel_id
								and e.principal_type = c.principal_type
								and e.session_generation = c.session_generation
								and e.authorization_revision = c.authorization_revision
								and coalesce(e.accepted_original_host_session_ref, e.original_submit_host_session_ref) = c.host_session_ref
								and e.execution_id = ${executionId}
							left join platform.session_sandbox_allocations s
								on s.sandbox_id = e.sandbox_id
								and s.conversation_id = c.id
								and s.agent_id = c.agent_id
								and s.actor_id = c.actor_id
								and s.channel_id = c.channel_id
								and s.principal_type = c.principal_type
								and s.session_generation = e.session_generation
							join platform.workload_reconciliations w on w.agent_id = c.agent_id
							where c.id = ${conversationId}
								and c.agent_id = ${agentId}
								and c.actor_id = ${readScope.actorId}
								and c.channel_id = ${readScope.channelId}
								and c.principal_type = ${readScope.principal?.kind ?? "user"}
								and c.channel_id = 'web'
								and c.principal_type = 'user'
								and c.host_session_ref is not null
							limit 2
						`,
					);
					if (rows.length !== 1) return undefined;
					const row = rows[0];
					if (
						!row ||
						row.conversation_id !== conversationId ||
						row.execution_id !== executionId ||
						row.conversation_agent !== agentId ||
						row.execution_agent !== agentId ||
						row.execution_conversation !== row.conversation_id ||
						row.conversation_agent !== row.execution_agent ||
						row.conversation_actor !== row.execution_actor ||
						row.conversation_channel !== row.execution_channel ||
						row.conversation_principal_type !== row.execution_principal_type ||
						row.conversation_actor !== readScope.actorId ||
						row.conversation_channel !== readScope.channelId ||
						row.conversation_principal_type !== "user" ||
						row.conversation_host_scope_ref === null ||
						row.execution_host_scope_ref !== row.conversation_host_scope_ref ||
						row.execution_session_generation !==
							row.conversation_session_generation ||
						row.execution_authorization_revision !==
							row.conversation_authorization_revision
					)
						return undefined;
					const decoded = decodePersistedWorkloadStateV1(
						row.workload_state,
						agentId,
					);
					if (!decoded || decoded.legacy) return undefined;
					const workload = decoded.state;
					let sandboxResource: SessionSandboxRuntimeStateV1 | null = null;
					if (row.execution_sandbox_id !== null) {
						if (
							row.allocation_sandbox_id !== row.execution_sandbox_id ||
							row.allocation_resource_name === null ||
							row.allocation_workspace_scope === null ||
							row.allocation_principal_type === null ||
							row.allocation_actor === null ||
							row.allocation_channel === null ||
							row.allocation_agent === null ||
							row.allocation_generation === null
						)
							return undefined;
						const sandbox = parseSessionSandboxBindingV1({
							schemaVersion: 1,
							sandboxId: row.allocation_sandbox_id,
							sessionId: row.conversation_id,
							agentId: row.allocation_agent,
							principal: {
								kind: row.allocation_principal_type,
								id: row.allocation_actor,
							},
							channelId: row.allocation_channel,
							generation: safeInteger(row.allocation_generation, 1),
							resourceName: row.allocation_resource_name,
							workspaceScope: row.allocation_workspace_scope,
						});
						if (
							sandbox.agentId !== row.execution_agent ||
							sandbox.principal.id !== row.execution_actor ||
							sandbox.principal.kind !== row.execution_principal_type ||
							sandbox.channelId !== row.execution_channel ||
							sandbox.generation !==
								safeInteger(row.execution_session_generation, 1)
						)
							return undefined;
						sandboxResource = await readSessionSandboxRuntimeState(
							transaction,
							sandbox,
							request.sandboxPolicy,
							false,
							run,
						);
						const service = sandboxResource?.observation?.resources.find(
							(resource) => resource.kind === "Service",
						);
						if (
							sandboxResource?.status !== "ready" ||
							sandboxResource.desiredState !== "running" ||
							sandboxResource.observation?.status !== "ready" ||
							!service ||
							service.name !== sandbox.resourceName ||
							service.namespace !== request.sandboxPolicy.namespace
						)
							return undefined;
					}
					return {
						agentId: row.execution_agent,
						actorId: row.execution_actor,
						channelId: row.execution_channel,
						principal: parseTaskPrincipalV1({
							kind: row.execution_principal_type,
							id: row.execution_actor,
						}),
						conversationId: row.execution_conversation,
						executionId: row.execution_id,
						sessionGeneration: safeInteger(row.execution_session_generation, 1),
						authorizationRevision: row.execution_authorization_revision,
						originalHostScopeRef: row.execution_host_scope_ref,
						workloadState: workload,
						sandboxResource,
						...(row.registered_host_pod_uid && row.registered_session_pod_uid
							? {
									registeredRuntime: {
										hostPodUid: row.registered_host_pod_uid,
										sessionPodUid: row.registered_session_pod_uid,
									},
								}
							: {}),
					};
				},
				request.signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	/**
	 * Resolve only the current persisted Session Sandbox needed to authenticate
	 * a Runtime Host callback.  This is a private credential seam: the Sandbox
	 * id and namespace are never added to the public native metadata scope.
	 */
	async readNativeMetadataCallbackCredentialScopeV1(
		request: NativeMetadataCallbackCredentialScopeRequestV1,
	): Promise<NativeMetadataCallbackCredentialScopeResponseV1 | undefined> {
		const readScope = scope(request.scope);
		const agentId = requestText(request.agentId);
		const conversationId = requestText(request.conversationId);
		const executionId = requestText(request.executionId);
		if (readScope.channelId !== "web") return undefined;
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const rows = await run(
						transaction<NativeMetadataCallbackCredentialScopeRow[]>`
							/* native_metadata_read.current_sandbox_credential */
							select
								c.id as conversation_id,
								c.agent_id as conversation_agent,
								c.actor_id as conversation_actor,
								c.channel_id as conversation_channel,
								c.principal_type as conversation_principal_type,
								e.execution_id,
								e.conversation_id as execution_conversation,
								e.agent_id as execution_agent,
								e.actor_id as execution_actor,
								e.channel_id as execution_channel,
								e.principal_type as execution_principal_type,
								e.sandbox_id as execution_sandbox_id,
								s.sandbox_id as allocation_sandbox_id,
								s.resource_policy->>'namespace' as allocation_namespace,
								s.status as allocation_status,
								s.desired_state as allocation_desired_state,
								s.resource_observation->>'status' as allocation_observation_status,
								coalesce(e.accepted_original_host_session_ref, e.original_submit_host_session_ref) as original_host_scope_ref
							from platform.conversations c
							join platform.conversation_executions e
								on e.conversation_id = c.id
								and e.agent_id = c.agent_id
								and e.actor_id = c.actor_id
								and e.channel_id = c.channel_id
								and e.principal_type = c.principal_type
								and e.execution_id = ${executionId}
							left join platform.session_sandbox_allocations s
								on s.sandbox_id = e.sandbox_id
								and s.conversation_id = c.id
								and s.agent_id = c.agent_id
								and s.actor_id = c.actor_id
								and s.channel_id = c.channel_id
								and s.principal_type = c.principal_type
								and s.session_generation = e.session_generation
							where c.id = ${conversationId}
								and c.agent_id = ${agentId}
								and c.actor_id = ${readScope.actorId}
								and c.channel_id = ${readScope.channelId}
								and c.principal_type = ${readScope.principal?.kind ?? "user"}
							limit 2
						`,
					);
					if (rows.length !== 1) return undefined;
					const row = rows[0];
					if (
						!row ||
						row.conversation_id !== conversationId ||
						row.execution_id !== executionId ||
						row.conversation_agent !== agentId ||
						row.execution_agent !== agentId ||
						row.execution_conversation !== row.conversation_id ||
						row.conversation_agent !== row.execution_agent ||
						row.conversation_actor !== row.execution_actor ||
						row.conversation_channel !== row.execution_channel ||
						row.conversation_principal_type !== row.execution_principal_type ||
						row.execution_actor !== readScope.actorId ||
						row.execution_channel !== readScope.channelId ||
						row.execution_principal_type !== "user" ||
						(row.execution_sandbox_id !== null &&
							(row.execution_sandbox_id !== row.allocation_sandbox_id ||
								row.allocation_namespace === null ||
								row.allocation_namespace.length === 0 ||
								row.allocation_status !== "ready" ||
								row.allocation_desired_state !== "running" ||
								row.allocation_observation_status !== "ready"))
					)
						return undefined;
					return {
						sandboxId: row.execution_sandbox_id,
						namespace:
							row.execution_sandbox_id === null
								? null
								: row.allocation_namespace,
						originalHostScopeRef: row.original_host_scope_ref,
					};
				},
				request.signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	/**
	 * #3276：Runtime 文件交换按执行重新读取当前 Session Sandbox 分配，供 Platform API
	 * 重新计算本 Sandbox 的派生凭据。分配谓词与 native metadata 回调凭据范围相同
	 * （同一 Conversation/Execution/代次、ready/running、观测 ready、namespace 来自
	 * 资源策略），但不限渠道：文件交换服务 Web、API 与企微执行。范围无法唯一确认时返回
	 * undefined，调用方据此拒绝。
	 */
	async readRuntimeFileExchangeCredentialScopeV1(
		request: RuntimeFileExchangeCredentialScopeRequestV1,
	): Promise<RuntimeFileExchangeCredentialScopeResponseV1 | undefined> {
		const agentId = requestText(request.agentId);
		const actorId = requestText(request.actorId, 1024 + "application:".length);
		const channelId = requestText(request.channelId);
		const conversationId = requestText(request.conversationId);
		const executionId = requestText(request.executionId);
		const sessionGeneration = request.sessionGeneration;
		if (!Number.isSafeInteger(sessionGeneration) || sessionGeneration < 1)
			return invalidRequest();
		const counter = (value: string | number | null) => {
			const parsed = Number(value);
			return value !== null && Number.isSafeInteger(parsed) && parsed >= 1
				? parsed
				: undefined;
		};
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const rows = await run(
						transaction<RuntimeFileExchangeCredentialScopeRow[]>`
							/* runtime_file_exchange.current_sandbox_credential */
							select
								c.id as conversation_id,
								c.agent_id as conversation_agent,
								c.actor_id as conversation_actor,
								c.channel_id as conversation_channel,
								c.principal_type as conversation_principal_type,
								e.execution_id,
								e.conversation_id as execution_conversation,
								e.agent_id as execution_agent,
								e.actor_id as execution_actor,
								e.channel_id as execution_channel,
								e.principal_type as execution_principal_type,
								e.session_generation as execution_generation,
								e.sandbox_id as execution_sandbox_id,
								s.sandbox_id as allocation_sandbox_id,
								s.session_generation as allocation_generation,
								s.resource_fence as allocation_resource_fence,
								s.resource_policy->>'namespace' as allocation_namespace,
								s.status as allocation_status,
								s.desired_state as allocation_desired_state,
								s.resource_observation->>'status' as allocation_observation_status
							from platform.conversations c
							join platform.conversation_executions e
								on e.conversation_id = c.id
								and e.agent_id = c.agent_id
								and e.actor_id = c.actor_id
								and e.channel_id = c.channel_id
								and e.principal_type = c.principal_type
								and e.execution_id = ${executionId}
							left join platform.session_sandbox_allocations s
								on s.sandbox_id = e.sandbox_id
								and s.conversation_id = c.id
								and s.agent_id = c.agent_id
								and s.actor_id = c.actor_id
								and s.channel_id = c.channel_id
								and s.principal_type = c.principal_type
								and s.session_generation = e.session_generation
							where c.id = ${conversationId}
								and c.agent_id = ${agentId}
								and c.actor_id = ${actorId}
								and c.channel_id = ${channelId}
								-- 会话代次已推进时，旧代次执行不再对应任何当前 Sandbox 凭据。
								and c.session_generation = ${sessionGeneration}
							limit 2
						`,
					);
					if (rows.length !== 1) return undefined;
					const row = rows[0];
					if (
						!row ||
						row.conversation_id !== conversationId ||
						row.execution_id !== executionId ||
						row.execution_conversation !== conversationId ||
						row.conversation_agent !== agentId ||
						row.execution_agent !== agentId ||
						row.conversation_actor !== actorId ||
						row.execution_actor !== actorId ||
						row.conversation_channel !== channelId ||
						row.execution_channel !== channelId ||
						row.conversation_principal_type !== row.execution_principal_type ||
						counter(row.execution_generation) !== sessionGeneration
					)
						return undefined;
					if (row.execution_sandbox_id === null) return { sandbox: null };
					const generation = counter(row.allocation_generation);
					const resourceFence = counter(row.allocation_resource_fence);
					if (
						row.allocation_sandbox_id !== row.execution_sandbox_id ||
						generation !== sessionGeneration ||
						resourceFence === undefined ||
						row.allocation_namespace === null ||
						row.allocation_namespace.length === 0 ||
						row.allocation_status !== "ready" ||
						row.allocation_desired_state !== "running" ||
						row.allocation_observation_status !== "ready"
					)
						return undefined;
					return {
						sandbox: {
							sandboxId: row.execution_sandbox_id,
							namespace: row.allocation_namespace,
							generation,
							resourceFence,
						},
					};
				},
				request.signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	/**
	 * Resolve the current Web execution for the API → Worker model-directory
	 * dispatch. The Store proves the Conversation/Execution/Session/fence
	 * relationship; the Worker remains responsible for issuing the Host Grant.
	 */
	async readRuntimeModelDirectoryDispatchRequestV1(
		request: RuntimeModelDirectoryDispatchRequestInputV1,
	): Promise<RuntimeModelDirectoryDispatchRequestResponseV1 | undefined> {
		const readScope = scope(request.scope);
		const conversationId = requestText(request.conversationId);
		if (readScope.channelId !== "web") return undefined;
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const rows = await run(
						transaction<RuntimeModelDirectoryDispatchRow[]>`
							/* runtime_model_directory.current_dispatch */
							select
								c.id as conversation_id,
								c.agent_id as conversation_agent,
								c.actor_id as conversation_actor,
								c.channel_id as conversation_channel,
								c.principal_type as conversation_principal_type,
								c.host_session_ref as conversation_host_session_ref,
								c.session_generation as conversation_session_generation,
								e.execution_id,
								e.conversation_id as execution_conversation,
								e.agent_id as execution_agent,
								e.actor_id as execution_actor,
								e.channel_id as execution_channel,
								e.principal_type as execution_principal_type,
								e.turn_id,
								e.session_generation,
								e.delivery_fence,
								(
									select a.trace_id
									from platform.conversation_audit_events a
									where a.execution_id = e.execution_id
									order by a.occurred_at, a.id
									limit 1
								) as trace_id
							from platform.conversations c
							join platform.conversation_executions e
								on e.conversation_id = c.id
								and e.agent_id = c.agent_id
								and e.actor_id = c.actor_id
								and e.channel_id = c.channel_id
								and e.principal_type = c.principal_type
							where c.id = ${conversationId}
								and c.actor_id = ${readScope.actorId}
								and c.channel_id = ${readScope.channelId}
								and c.principal_type = ${readScope.principal?.kind ?? "user"}
								and c.channel_id = 'web'
								and c.principal_type = 'user'
								and c.host_session_ref is not null
								and c.session_generation = e.session_generation
								and e.delivery_fence > 0
								and e.status in ('submitted', 'processing', 'unknown')
							order by e.updated_at desc, e.execution_id
							limit 2
						`,
					);
					if (rows.length !== 1) return undefined;
					const row = rows[0];
					if (
						!row ||
						row.conversation_id !== conversationId ||
						row.execution_conversation !== row.conversation_id ||
						row.conversation_agent !== row.execution_agent ||
						row.conversation_actor !== row.execution_actor ||
						row.conversation_channel !== row.execution_channel ||
						row.conversation_principal_type !== row.execution_principal_type ||
						row.conversation_channel !== "web" ||
						row.conversation_principal_type !== "user" ||
						row.conversation_host_session_ref === null
					)
						return undefined;
					return RuntimeModelDirectoryDispatchRequestV1Schema.parse({
						schemaVersion: 1,
						requestId: randomUUID(),
						traceId: row.trace_id ?? randomUUID(),
						actorId: row.conversation_actor,
						channelId: row.conversation_channel,
						agentId: row.conversation_agent,
						conversationId: row.conversation_id,
						executionId: row.execution_id,
						turnId: row.turn_id,
						sessionGeneration: safeInteger(row.session_generation, 1),
						deliveryFence: safeInteger(row.delivery_fence, 1),
						hostSessionRef: row.conversation_host_session_ref,
					});
				},
				request.signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	async getAuthorizationTarget(
		inputScope: ConversationQueryScopeV1,
		conversationIdInput: string,
	): Promise<{ readonly agentId: string } | undefined> {
		const readScope = scope(inputScope);
		const conversationId = requestText(conversationIdInput);
		try {
			// Authorization needs ownership, not the expensive upgrade/recovery UI projection.
			const [row] = await this.#client.unsafe<{ agent_id: string }[]>(
				`select c.agent_id
				 from platform.conversations c
				 left join platform.session_sandbox_allocations s on s.conversation_id = c.id
				 where c.id = $1 and c.actor_id = $2 and c.channel_id = $3 and c.principal_type = $4
				   and ${conversationSandboxReadBindingSql}
				 limit 1`,
				[
					conversationId,
					readScope.actorId,
					readScope.channelId,
					readScope.principal?.kind ?? "user",
				],
			);
			return row ? { agentId: text(row.agent_id) } : undefined;
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	async list(
		inputScope: ConversationQueryScopeV1,
		agentIdInput: string,
		pageInput: ConversationQueryPageV1,
	): Promise<{
		readonly items: readonly ConversationQueryProjectionV1[];
		readonly nextCursor: string | null;
	}> {
		const readScope = scope(inputScope);
		const agentId = requestText(agentIdInput);
		const cursorActor =
			readScope.channelId === "api"
				? `${readScope.principal?.kind}:${readScope.actorId}`
				: readScope.actorId;
		const page = parsePage(pageInput);
		let afterId: string | undefined;
		if (page.cursor !== undefined) {
			const cursor = decodeCursor(page.cursor);
			if (
				cursor[0] !== "list" ||
				cursor[1] !== cursorActor ||
				cursor[2] !== readScope.channelId ||
				cursor[3] !== agentId
			) {
				return invalidRequest();
			}
			afterId = cursor[4];
		}
		try {
			const rows = await this.#client.unsafe<ConversationRow[]>(
				`${conversationSelection(`and ($7::boolean or exists (
					select 1 from platform.agent_applications a
					where a.agent_id = c.agent_id and ${webConversationContinuableSql}
				))`)}
				 where actor_id = $1 and channel_id = $2 and agent_id = $3 and principal_type = $6
					and ($4::text is null or id > $4)
				 order by id
				 limit $5`,
				[
					readScope.actorId,
					readScope.channelId,
					agentId,
					afterId ?? null,
					page.limit + 1,
					readScope.principal?.kind ?? "user",
					readScope.channelId !== "web" || page.includeReadOnly === true,
				],
			);
			const items = rows.slice(0, page.limit).map(projection);
			const nextId =
				rows.length > page.limit ? items.at(-1)?.conversationId : null;
			return {
				items,
				nextCursor: nextId
					? encodeCursor([
							"list",
							cursorActor,
							readScope.channelId,
							agentId,
							nextId,
						])
					: null,
			};
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	async #readEvaluation<T>(
		input: ConversationQueryScopeV1,
		conversationId: string,
		read: () => Promise<T>,
	): Promise<T | undefined> {
		const currentScope = scope(input);
		if (currentScope.channelId !== "eval") return read();
		if (
			!this.#evaluationCurrent ||
			!(await this.#evaluationCurrent(currentScope, conversationId))
		)
			return undefined;
		const value = await read();
		if (!(await this.#evaluationCurrent(currentScope, conversationId)))
			return undefined;
		return value;
	}
	async get(
		input: ConversationQueryScopeV1,
		id: string,
		signal?: AbortSignal,
		options?: ConversationQueryReadOptionsV1,
	) {
		return this.#readEvaluation(input, id, () =>
			this.#get(input, id, signal, options),
		);
	}
	async getProjection(
		input: ConversationQueryScopeV1,
		id: string,
		signal?: AbortSignal,
	) {
		return this.#readEvaluation(input, id, () =>
			this.#getProjection(input, id, signal),
		);
	}
	/** Metadata-only target check after caller cancellation scope/use authorization; never returns content. */
	async getEvalExecutionControlReference(
		input: ConversationQueryScopeV1,
		conversationIdInput: string,
		executionIdInput: string,
	) {
		const trusted = scope(input);
		if (trusted.channelId !== "eval" || !trusted.principal) return undefined;
		const conversationId = requestText(conversationIdInput);
		const executionId = requestText(executionIdInput);
		const [row] = await this.#client<
			{ executionId: string; conversationId: string }[]
		>`select e.execution_id as "executionId",e.conversation_id as "conversationId" from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id and c.actor_id=e.actor_id and c.principal_type=e.principal_type and c.agent_id=e.agent_id and c.channel_id=e.channel_id where e.execution_id=${executionId} and c.id=${conversationId} and e.actor_id=${trusted.actorId} and e.principal_type=${trusted.principal.kind} and e.channel_id='eval' and e.execution_source='eval'`;
		return row;
	}

	/** Metadata-only archive notifications; the original read scope still authorizes every snapshot. */
	async getArchives(
		inputScope: ConversationQueryScopeV1,
		conversationId: string,
		signal?: AbortSignal,
	) {
		const readScope = scope(inputScope);
		return this.#readEvaluation(inputScope, conversationId, () =>
			repeatableRead(
				this.#client,
				async (tx, run) => {
					if (
						!(await readConversation(
							tx,
							readScope,
							requestText(conversationId),
							run,
						))
					)
						return undefined;
					const rows = await run(tx<
						{ execution_id: string; archive_state: unknown }[]
					>`
			 select e.execution_id,a.details->'archive' as archive_state
			 from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id
			 cross join lateral (select ar.details from platform.audit_events ar
			   where ar.target_type='execution' and ar.target_id=e.execution_id and ar.agent_id=e.agent_id
			     and ar.action='conversation.archive.observed' and ar.id >= ('conversation.archive:' || e.execution_id || ':') and ar.id < ('conversation.archive:' || e.execution_id || ':~')
			   order by ar.id desc limit 1) a
			 where a.details->'archive'->>'status' in ('pending','unavailable')
			 and e.conversation_id=${conversationId} and e.actor_id=${readScope.actorId} and e.channel_id=${readScope.channelId}
			 and e.principal_type=${readScope.principal?.kind ?? "user"}
			 and a.details->'binding'->>'conversationId'=e.conversation_id
			 and a.details->'binding'->>'generation'=e.session_generation::text
			 and a.details->'binding'->>'executionFence'=e.delivery_fence::text
			 and a.details->'binding'->>'agentId'=e.agent_id
			 and a.details->'binding'->'principal'->>'id'=e.actor_id
			 and a.details->'binding'->'principal'->>'kind'=e.principal_type
			 and a.details->'binding'->>'hostSessionRef'=coalesce(e.accepted_original_host_session_ref,e.original_submit_host_session_ref)
			 and a.details->'binding'->>'requestDigest'=e.original_operation_digest
			 order by e.execution_id limit 1001`);
					if (rows.length > 1000) return unavailable();
					return rows.map((row) => ({
						executionId: row.execution_id,
						archive: projectConversationArchiveV1(row.archive_state) ?? null,
					}));
				},
				signal,
			),
		);
	}

	/** Current browser handoff and the durable control record for this original Web turn. */
	async readBrowserHandoffPageBinding(input: {
		actorId: string;
		agentId: string;
		conversationId: string;
		executionId: string;
		handoffId: string;
	}) {
		const [row] = await this.#client<
			{
				event_payload: unknown;
				turn_id: string;
				delivery_fence: number | string;
				resource_fence: number | string;
				session_generation: number | string;
				authorization_revision: string;
				authorization_id: string;
				control_id: string | null;
				host_session_ref: string;
			}[]
		>`
			select last_event.event_payload, e.turn_id, e.delivery_fence, e.session_generation, s.resource_fence,
				c.authorization_revision, a.id as authorization_id, control.id as control_id, c.host_session_ref
			from platform.conversations c
			join platform.conversation_executions e on e.conversation_id = c.id
				and e.agent_id = c.agent_id and e.actor_id = c.actor_id and e.channel_id = c.channel_id
				and e.principal_type = c.principal_type and e.session_generation = c.session_generation
				and e.authorization_revision = c.authorization_revision
			join platform.session_sandbox_allocations s on s.conversation_id=c.id and s.agent_id=c.agent_id
				and s.actor_id=c.actor_id and s.principal_type=c.principal_type and s.channel_id=c.channel_id
				and s.session_generation=e.session_generation and s.resource_fence>0
			join platform.task_authorization_records a on a.execution_id = e.execution_id and a.revoked_at is null
			left join platform.task_control_records control on control.execution_id = e.execution_id
				and control.authorization_record_id = a.id and control.reason = 'recovery'
			cross join lateral (
				select event_payload from platform.conversation_events
				where execution_id = e.execution_id and conversation_id = c.id and event_type = 'browser.handoff'
				order by conversation_cursor desc limit 1
			) last_event
			where c.id = ${input.conversationId} and c.actor_id = ${input.actorId} and c.agent_id = ${input.agentId}
				and c.channel_id = 'web' and c.principal_type = 'user' and c.status = 'active'
				and e.execution_id = ${input.executionId} and e.status = 'processing'
				and c.host_session_ref = coalesce(e.accepted_original_host_session_ref, e.original_submit_host_session_ref)
				and not exists (select 1 from platform.conversation_stops where execution_id = e.execution_id)
		`;
		if (!row) return undefined;
		const event = parseConversationPersistedEventPayloadV1(row.event_payload);
		if (
			event.type !== "browser.handoff" ||
			event.handoffId !== input.handoffId ||
			event.binding.subjectId !== input.actorId ||
			event.binding.agentId !== input.agentId ||
			event.binding.conversationId !== input.conversationId ||
			event.binding.executionId !== input.executionId ||
			event.binding.sessionGeneration !==
				safeInteger(row.session_generation, 1) ||
			event.binding.resourceFence !== safeInteger(row.resource_fence, 1)
		)
			return undefined;
		return {
			event,
			turnId: row.turn_id,
			deliveryFence: safeInteger(row.delivery_fence, 1),
			hostSessionRef: row.host_session_ref,
			authorizationRevision: row.authorization_revision,
			authorizationRecordId: row.authorization_id,
			controlRecordId: row.control_id,
		};
	}

	async getExecution(
		input: ConversationQueryScopeV1,
		id: string,
		executionId: string,
	) {
		return this.#readEvaluation(input, id, () =>
			this.#getExecution(input, id, executionId),
		);
	}
	async #get(
		inputScope: ConversationQueryScopeV1,
		conversationIdInput: string,
		signal?: AbortSignal,
		readOptionsInput?: ConversationQueryReadOptionsV1,
	): Promise<ConversationQueryDetailV1 | undefined> {
		const readScope = scope(inputScope);
		const conversationId = requestText(conversationIdInput);
		let beforeCursor: number | undefined;
		if (readOptionsInput?.beforeCursor !== undefined) {
			const decoded = decodeCursor(
				requestText(readOptionsInput.beforeCursor, 4096),
			);
			if (decoded[0] !== "conversation" || decoded[1] !== conversationId)
				return invalidRequest();
			beforeCursor = decoded[2];
		}
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const row = await readConversation(
						transaction,
						readScope,
						conversationId,
						run,
					);
					if (!row) return undefined;
					const page =
						this.#eventWindow === undefined && beforeCursor === undefined
							? await readEvents(transaction, conversationId, {}, run).then(
									(events) => ({
										events,
										eventWindow: { hasEarlier: false, beforeCursor: null },
										eventBoundary: undefined,
									}),
								)
							: await readEventPage(
									transaction,
									conversationId,
									{
										limit: this.#eventWindow ?? 200,
										maxEvents: this.#eventWindowMaxEvents,
										...(beforeCursor === undefined ? {} : { beforeCursor }),
									},
									run,
								);
					const [messages, executions] = await Promise.all([
						readMessages(transaction, conversationId, run),
						readExecutions(
							transaction,
							conversationId,
							undefined,
							run,
							page.eventBoundary,
							beforeCursor,
						),
					]);
					return {
						conversation: projection(row),
						messages,
						executions,
						events: page.events,
						eventWindow: page.eventWindow,
					};
				},
				signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	async #getProjection(
		inputScope: ConversationQueryScopeV1,
		conversationIdInput: string,
		signal?: AbortSignal,
	): Promise<ConversationQueryProjectionV1 | undefined> {
		const readScope = scope(inputScope);
		const conversationId = requestText(conversationIdInput);
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const row = await readConversation(
						transaction,
						readScope,
						conversationId,
						run,
					);
					return row === undefined ? undefined : projection(row);
				},
				signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	async #getExecution(
		inputScope: ConversationQueryScopeV1,
		conversationIdInput: string,
		executionIdInput: string,
	): Promise<ConversationExecutionDetailV1 | undefined> {
		const readScope = scope(inputScope);
		const conversationId = requestText(conversationIdInput);
		const executionId = requestText(executionIdInput);
		try {
			return await repeatableRead(this.#client, async (transaction) => {
				if (!(await readConversation(transaction, readScope, conversationId))) {
					return undefined;
				}
				const [executionItem, events] = await Promise.all([
					readExecutions(transaction, conversationId, executionId).then(
						(items) => items[0],
					),
					readEvents(transaction, conversationId, { executionId }),
				]);
				if (!executionItem) return undefined;
				const skillEvidence = await readSkillEvidence(
					transaction,
					readScope,
					executionItem,
					this.#codexWorkspaceSummary,
				);
				return {
					execution: executionItem,
					events,
					...(skillEvidence && { skillEvidence }),
				};
			});
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	async replay(
		inputScope: ConversationQueryScopeV1,
		conversationIdInput: string,
		selectorInput:
			| { readonly kind: "cursor" | "last-event-id"; readonly value: string }
			| undefined,
		signal?: AbortSignal,
	): Promise<ConversationReplayResultV1 | undefined> {
		return this.#replay(
			inputScope,
			conversationIdInput,
			selectorInput,
			undefined,
			signal,
		);
	}

	async #replay(
		input: ConversationQueryScopeV1,
		id: string,
		selector:
			| { readonly kind: "cursor" | "last-event-id"; readonly value: string }
			| undefined,
		executionId?: string,
		signal?: AbortSignal,
	) {
		return this.#readEvaluation(input, id, () =>
			this.#replayUnchecked(input, id, selector, executionId, signal),
		);
	}
	async #replayUnchecked(
		inputScope: ConversationQueryScopeV1,
		conversationIdInput: string,
		selectorInput:
			| { readonly kind: "cursor" | "last-event-id"; readonly value: string }
			| undefined,
		executionIdInput: string | undefined,
		signal: AbortSignal | undefined,
	): Promise<ConversationReplayResultV1 | undefined> {
		const readScope = scope(inputScope);
		const conversationId = requestText(conversationIdInput);
		const selector = replaySelector(selectorInput);
		const executionId =
			executionIdInput === undefined
				? undefined
				: requestText(executionIdInput);
		try {
			return await repeatableRead(
				this.#client,
				async (transaction, run) => {
					const conversation = await readConversation(
						transaction,
						readScope,
						conversationId,
						run,
					);
					if (!conversation) return undefined;
					if (
						executionId !== undefined &&
						(
							await readExecutions(
								transaction,
								conversationId,
								executionId,
								run,
							)
						).length !== 1
					)
						return undefined;
					const latest = safeInteger(conversation.last_conversation_cursor, 0);
					let resumePosition = latest;
					if (executionId !== undefined) {
						const [last] = await run(transaction<EventIdentityRow[]>`
						select conversation_cursor from platform.conversation_events
						where conversation_id = ${conversationId} and execution_id = ${executionId}
						order by conversation_cursor desc limit 1
					`);
						resumePosition = last
							? safeInteger(last.conversation_cursor, 1)
							: 0;
					}
					const resumeCursor = conversationCursor(
						conversationId,
						resumePosition,
					);
					let after = 0;
					if (selector?.kind === "cursor") {
						const decoded = decodeCursor(selector.value);
						if (
							decoded[0] !== "conversation" ||
							decoded[1] !== conversationId
						) {
							return {
								outcome: "reload",
								reason: "cross_conversation_cursor",
								resumeCursor,
							};
						}
						after = decoded[2];
						if (executionId !== undefined && after !== 0) {
							const [anchor] = await run(transaction<EventIdentityRow[]>`
							select conversation_cursor from platform.conversation_events
							where conversation_id = ${conversationId} and execution_id = ${executionId}
								and conversation_cursor = ${after}
						`);
							if (!anchor)
								return {
									outcome: "reload",
									reason: "cursor_expired",
									resumeCursor,
								};
						}
					} else if (selector?.kind === "last-event-id") {
						const rows = await run(transaction<EventIdentityRow[]>`
						select conversation_cursor
						from platform.conversation_events
						where event_id = ${selector.value}
							and conversation_id = ${conversationId}
							${executionId === undefined ? transaction`` : transaction`and execution_id = ${executionId}`}
						limit 1
					`);
						const identity = rows[0];
						if (!identity) {
							return {
								outcome: "reload",
								reason: "unknown_event_id",
								resumeCursor,
							};
						}
						after = safeInteger(identity.conversation_cursor, 1);
					}
					let exceedsWindow = after < Math.max(0, latest - this.#replayWindow);
					if (executionId !== undefined) {
						const [pending] = await run(transaction<{ count: number }[]>`
						select count(*)::int as count from platform.conversation_events
						where conversation_id = ${conversationId} and execution_id = ${executionId}
							and conversation_cursor > ${after}
					`);
						if (!pending) return unavailable();
						exceedsWindow = pending.count > this.#replayWindow;
					}
					if (
						after > resumePosition ||
						exceedsWindow ||
						!(await isWithinReplayTimeWindow(
							transaction,
							conversationId,
							after,
							resumePosition,
							this.#replayWindowMs,
							executionId,
							run,
						))
					) {
						return {
							outcome: "reload",
							reason: "cursor_expired",
							resumeCursor,
						};
					}
					return {
						outcome: "events",
						events: await readEvents(
							transaction,
							conversationId,
							{
								afterCursor: after,
								limit: this.#replayWindow,
								...(executionId === undefined ? {} : { executionId }),
							},
							run,
						),
						resumeCursor,
					};
				},
				signal,
			);
		} catch (error) {
			if (error instanceof ConversationQueryError) throw error;
			return unavailable();
		}
	}

	async replayExecution(
		inputScope: ConversationQueryScopeV1,
		conversationId: string,
		executionId: string,
		selector:
			| { readonly kind: "cursor" | "last-event-id"; readonly value: string }
			| undefined,
		signal?: AbortSignal,
	): Promise<ConversationReplayResultV1 | undefined> {
		return this.#replay(
			inputScope,
			conversationId,
			selector,
			executionId,
			signal,
		);
	}

	async close(): Promise<void> {
		try {
			// A retired slot can retain driver query state until the pool reopens it.
			await this.#client.end(
				retiringReads.has(this.#client) ? { timeout: 5 } : undefined,
			);
		} catch {
			return unavailable();
		}
	}
}
