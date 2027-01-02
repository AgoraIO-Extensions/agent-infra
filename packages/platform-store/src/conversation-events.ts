import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	RuntimeSkillEvidenceEventV1Schema,
	RuntimeSkillEvidenceJournalV1Schema,
} from "@agent-infra/contracts/runtime";
import {
	type ConversationEventCommandV1,
	type ConversationEventDecisionV1,
	ConversationEventError,
	type ConversationEventPersistenceReasonV1,
	type ConversationEventStateV1,
	type ConversationEventTransactionPortV1,
	type ConversationEventWritePlanV1,
	type ConversationNormalizedEventV1,
	type ConversationOperationFactV2,
	type ConversationPersistedEventPayloadV1,
	type ConversationSkillEvidenceWriteV1,
	type FileRecordV1,
	isBrowserCommandEventV1,
	isConfirmedResultFileV1,
	isWorkspaceReferenceV1,
	type PersistedRuntimeConversationEventV1,
	parseConversationArchiveTargetProofV1,
	parseConversationOperationEventV2,
	parseConversationOperationFactV2,
	parseConversationPersistedEventPayloadV1,
	parseStoredTaskAuthorizationBoundaryV1,
	requireConversationOperationSuccessorV2,
	type TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import { decodeVersionedAgentConfigurationRecord } from "./agent-configuration-record.js";
import { matchesOriginalSkillEvidence } from "./codex-workspace-summary.js";
import {
	lockArchiveEventGovernance,
	revalidateArchiveEvent,
} from "./conversation-archive-recovery.js";
import postgres from "./observed-postgres.js";
import { readSessionSandboxBinding } from "./session-sandbox.js";
import {
	recordUnsavedWorkspaceDetail,
	workspaceCheckpointAllowsHostTerminal,
} from "./workspace-checkpoint-dispatch.js";

// postgres.js 3.4.9 src/connection.js and src/index.js emit ordinary Error objects;
// socket errors preserve the Node system code. Only these exact codes classify transport failure.
const clientConnectionErrorCodes = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EPIPE",
	"CONNECT_TIMEOUT",
	"CONNECTION_CLOSED",
	"CONNECTION_ENDED",
	"CONNECTION_DESTROYED",
]);

type Transaction = postgres.TransactionSql;
type JsonValue = Parameters<ReturnType<typeof postgres>["json"]>[0];
type PersistRequest = Parameters<
	ConversationEventTransactionPortV1["persistEvent"]
>[0];
type PersistDecide = Parameters<
	ConversationEventTransactionPortV1["persistEvent"]
>[1];

interface ConversationRow {
	readonly id: string;
	readonly session_generation: string | number;
	readonly last_conversation_cursor: string | number;
	readonly personal: boolean;
}

interface ExecutionRow {
	readonly execution_id: string;
	readonly conversation_id: string;
	readonly session_generation: string | number;
	readonly delivery_fence: string | number;
	readonly last_event_sequence: string | number;
	readonly personal_session_ref: string | null;
	readonly personal_workspace_ref: string | null;
	readonly agent_id: string;
	readonly actor_id: string;
	readonly channel_id: string;
	readonly model_option_id: string | null;
	readonly reasoning_level: string | null;
	readonly runtime_submit_protocol: string | null;
	/** Runtime configuration pinned by the original Session Sandbox. */
	readonly runtime_configuration: unknown;
	readonly runtime_configuration_revision: string | null;
	readonly runtime_image_digest: string | null;
	readonly resource_fence: string | number;
}

interface EventRow {
	readonly event_id: string;
	readonly conversation_id: string;
	readonly execution_id: string;
	readonly sequence: string | number;
	readonly conversation_cursor: string | number;
	readonly event_type: string;
	readonly event_payload: unknown;
	readonly event_digest: string;
	readonly occurred_at: Date;
}

interface DispatchLeaseRow {
	readonly archive_recovery_intent: string | null;
	readonly archive_readiness_v2: boolean | null;
	readonly metadata_recovery: boolean;
	readonly execution_id: string | null;
	readonly operation: string;
	readonly id: string;
	readonly scope_type: string;
	readonly scope_id: string;
	readonly status: string;
	readonly lease_owner: string | null;
	readonly delivery_fence: string | number;
	readonly lease_active: boolean | null;
}

export interface PostgresConversationEventOptionsV1 {
	readonly codexWorkspaceSummary?: import("@agent-infra/model-catalog").CodexWorkspaceSummaryReleaseV1;
	readonly databaseUrl: string;
	readonly archiveUserDirectory?: TaskUserDirectoryV1;
}

function unavailable(): never {
	throw new ConversationEventError("unavailable");
}

function exactRecord(
	value: unknown,
	requiredKeys: readonly string[],
	optionalKeys: readonly string[] = [],
): Record<string, unknown> {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			return unavailable();
		}
		const allowed = new Set([...requiredKeys, ...optionalKeys]);
		const descriptors = Object.getOwnPropertyDescriptors(value);
		if (
			Reflect.ownKeys(descriptors).some(
				(key) => typeof key !== "string" || !allowed.has(key),
			) ||
			requiredKeys.some((key) => !Object.hasOwn(descriptors, key))
		) {
			return unavailable();
		}
		const result: Record<string, unknown> = {};
		for (const key of [...requiredKeys, ...optionalKeys]) {
			const descriptor = descriptors[key];
			if (descriptor === undefined) continue;
			if (
				descriptor.enumerable !== true ||
				!Object.hasOwn(descriptor, "value") ||
				Object.hasOwn(descriptor, "get") ||
				Object.hasOwn(descriptor, "set")
			) {
				return unavailable();
			}
			result[key] = descriptor.value;
		}
		return result;
	} catch {
		return unavailable();
	}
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

function timestamp(value: unknown): string {
	if (typeof value !== "string" || !text(value, 128)) return unavailable();
	try {
		const parsed = new Date(value);
		if (!Number.isFinite(parsed.getTime())) return unavailable();
		return parsed.toISOString();
	} catch {
		return unavailable();
	}
}

function timestampFromDatabase(value: unknown): string {
	try {
		if (!Number.isFinite(Date.prototype.getTime.call(value))) unavailable();
		return new Date(Date.prototype.getTime.call(value)).toISOString();
	} catch {
		return unavailable();
	}
}

function eventType(value: unknown): unknown {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			return unavailable();
		}
		const descriptor = Object.getOwnPropertyDescriptor(value, "type");
		if (
			descriptor?.enumerable !== true ||
			!Object.hasOwn(descriptor, "value") ||
			Object.hasOwn(descriptor, "get") ||
			Object.hasOwn(descriptor, "set")
		) {
			return unavailable();
		}
		return descriptor.value;
	} catch {
		return unavailable();
	}
}

function normalizedEvent(value: unknown): ConversationNormalizedEventV1 {
	const type = eventType(value);
	if (type === "browser.handoff" || type === "browser.side_effect") {
		const parsed = parseConversationPersistedEventPayloadV1(value);
		if (parsed.type !== type) return unavailable();
		return parsed;
	}
	if (type === "execution.operation") {
		try {
			return parseConversationOperationEventV2(value);
		} catch {
			return unavailable();
		}
	}
	if (type === "text.delta" || type === "text.phase") {
		const parsed = parseConversationPersistedEventPayloadV1(value);
		if (parsed.type !== type) return unavailable();
		return parsed;
	}
	if (type === "reasoning.delta") {
		const input = exactRecord(value, ["type", "kind", "text"]);
		if (input.kind !== "raw" && input.kind !== "summary") return unavailable();
		return {
			type: "reasoning.delta",
			kind: input.kind,
			text: text(input.text, 65_536),
		};
	}
	if (type === "execution.status") {
		const input = exactRecord(value, ["type", "status"]);
		if (
			input.status !== "submitted" &&
			input.status !== "processing" &&
			input.status !== "completed" &&
			input.status !== "failed" &&
			input.status !== "cancelled" &&
			input.status !== "unknown"
		) {
			return unavailable();
		}
		return { type: "execution.status", status: input.status };
	}
	if (type === "execution.detail") {
		const input = exactRecord(
			value,
			["type", "category", "summary"],
			["callId"],
		);
		if (
			(input.category !== "status" &&
				input.category !== "model_call" &&
				input.category !== "connection_call") ||
			typeof input.summary !== "string" ||
			(input.callId !== undefined && typeof input.callId !== "string")
		) {
			return unavailable();
		}
		return {
			type: "execution.detail",
			category: input.category,
			summary: text(input.summary, 4096),
			...(input.callId === undefined ? {} : { callId: text(input.callId) }),
		};
	}
	if (type === "result.file") {
		const input = exactRecord(
			value,
			["type", "fileId", "name", "mediaType", "sizeBytes"],
			["workspaceReference"],
		);
		// #3226：V2 事件带工作区引用（可为 null）；省略表示 V1。
		const hasWorkspaceReference = Object.hasOwn(input, "workspaceReference");
		if (
			hasWorkspaceReference &&
			input.workspaceReference !== null &&
			!isWorkspaceReferenceV1(input.workspaceReference)
		)
			return unavailable();
		return {
			type: "result.file",
			fileId: text(input.fileId),
			name: text(input.name, 1024),
			mediaType: text(input.mediaType, 255),
			sizeBytes: safeInteger(input.sizeBytes, 0),
			...(hasWorkspaceReference
				? { workspaceReference: input.workspaceReference as string | null }
				: {}),
		};
	}
	if (type === "conversation.error") {
		const input = exactRecord(value, ["type", "code", "message", "retryable"]);
		if (typeof input.retryable !== "boolean") return unavailable();
		return {
			type: "conversation.error",
			code: text(input.code, 128),
			message: text(input.message, 4096),
			retryable: input.retryable,
		};
	}
	return unavailable();
}

function eventTransition(
	value: unknown,
	event: ConversationNormalizedEventV1,
): NonNullable<ConversationEventCommandV1["transition"]> {
	const input = exactRecord(value, ["executionStatus", "conversationStatus"]);
	if (
		(input.executionStatus !== "submitted" &&
			input.executionStatus !== "processing" &&
			input.executionStatus !== "completed" &&
			input.executionStatus !== "failed" &&
			input.executionStatus !== "cancelled" &&
			input.executionStatus !== "unknown") ||
		(input.conversationStatus !== "ready" &&
			input.conversationStatus !== "active") ||
		event.type !== "execution.status" ||
		input.executionStatus !== event.status ||
		input.conversationStatus !==
			(["completed", "failed", "cancelled"].includes(event.status)
				? "ready"
				: "active")
	) {
		return unavailable();
	}
	return {
		executionStatus: input.executionStatus,
		conversationStatus: input.conversationStatus,
	};
}

function command(value: unknown): ConversationEventCommandV1 {
	const input = exactRecord(
		value,
		[
			"schemaVersion",
			"conversationId",
			"executionId",
			"sessionGeneration",
			"deliveryFence",
			"adapterEventKey",
			"runtimeCursor",
			"occurredAt",
			"event",
		],
		["transition", "dispatchLease", "operationMetadataOnly", "cursorSource"],
	);
	if (input.schemaVersion !== 1) return unavailable();
	const event = normalizedEvent(input.event);
	if (
		input.cursorSource !== undefined &&
		(input.cursorSource !== "browser-command" ||
			!isBrowserCommandEventV1(event))
	)
		unavailable();
	if (
		input.operationMetadataOnly !== undefined &&
		(input.operationMetadataOnly !== true ||
			event.type !== "execution.operation")
	)
		unavailable();
	const transition =
		input.transition === undefined
			? undefined
			: eventTransition(input.transition, event);
	const dispatchLease = (() => {
		if (input.dispatchLease === undefined) return undefined;
		const lease = exactRecord(
			input.dispatchLease,
			["schemaVersion", "itemId", "leaseOwner", "deliveryFence"],
			["archiveTarget"],
		);
		if (lease.schemaVersion !== 1) return unavailable();
		return {
			schemaVersion: 1 as const,
			itemId: text(lease.itemId),
			leaseOwner: text(lease.leaseOwner),
			deliveryFence: safeInteger(lease.deliveryFence, 1),
			...(lease.archiveTarget !== undefined
				? {
						archiveTarget: parseConversationArchiveTargetProofV1(
							lease.archiveTarget,
						),
					}
				: {}),
		};
	})();
	return {
		schemaVersion: 1,
		conversationId: text(input.conversationId),
		executionId: text(input.executionId),
		sessionGeneration: safeInteger(input.sessionGeneration, 1),
		deliveryFence: safeInteger(input.deliveryFence, 0),
		adapterEventKey: text(input.adapterEventKey),
		runtimeCursor: text(input.runtimeCursor),
		occurredAt: timestamp(input.occurredAt),
		event,
		...(input.cursorSource === "browser-command"
			? { cursorSource: "browser-command" as const }
			: {}),
		...(input.operationMetadataOnly === true
			? { operationMetadataOnly: true as const }
			: {}),
		...(transition ? { transition } : {}),
		...(dispatchLease ? { dispatchLease } : {}),
	};
}

function request(value: unknown): PersistRequest {
	const input = exactRecord(value, ["command", "eventDigest"]);
	if (
		typeof input.eventDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(input.eventDigest)
	) {
		return unavailable();
	}
	return { command: command(input.command), eventDigest: input.eventDigest };
}

function persistedEvent(row: EventRow): PersistedRuntimeConversationEventV1 {
	const event = normalizedEvent(row.event_payload);
	if (row.event_type !== event.type) return unavailable();
	return {
		schemaVersion: 1,
		eventId: text(row.event_id),
		conversationId: text(row.conversation_id),
		executionId: text(row.execution_id),
		sequence: safeInteger(row.sequence, 1),
		conversationCursor: safeInteger(row.conversation_cursor, 1),
		occurredAt: timestampFromDatabase(row.occurred_at),
		event,
	};
}

function conversationState(
	row: ConversationRow | undefined,
): ConversationEventStateV1["conversation"] {
	if (!row) return undefined;
	return {
		conversationId: text(row.id),
		sessionGeneration: safeInteger(row.session_generation, 1),
		lastConversationCursor: safeInteger(row.last_conversation_cursor, 0),
	};
}

function executionState(
	row: ExecutionRow | undefined,
): ConversationEventStateV1["execution"] {
	if (!row) return undefined;
	return {
		executionId: text(row.execution_id),
		conversationId: text(row.conversation_id),
		sessionGeneration: safeInteger(row.session_generation, 1),
		deliveryFence: safeInteger(row.delivery_fence, 0),
		lastSequence: safeInteger(row.last_event_sequence, 0),
	};
}

function eventState(
	row: EventRow | undefined,
): ConversationEventStateV1["existingEvent"] {
	if (!row) return undefined;
	if (
		typeof row.event_digest !== "string" ||
		!/^[a-f0-9]{64}$/.test(row.event_digest)
	) {
		return unavailable();
	}
	return { event: persistedEvent(row), eventDigest: row.event_digest };
}

function sameEvent(
	left: ConversationPersistedEventPayloadV1,
	right: ConversationPersistedEventPayloadV1,
): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function isWritePlan(
	value: ConversationEventWritePlanV1 | ConversationEventDecisionV1,
): value is ConversationEventWritePlanV1 {
	return !Object.hasOwn(value, "outcome");
}

function validatePlan(
	value: unknown,
	requestValue: PersistRequest,
	state: ConversationEventStateV1,
): ConversationEventWritePlanV1 {
	const input = exactRecord(
		value,
		[
			"schemaVersion",
			"event",
			"adapterEventKey",
			"eventDigest",
			"runtimeCursor",
			"sessionGeneration",
			"deliveryFence",
		],
		["transition"],
	);
	if (
		input.schemaVersion !== 1 ||
		input.adapterEventKey !== requestValue.command.adapterEventKey ||
		input.eventDigest !== requestValue.eventDigest ||
		input.runtimeCursor !== requestValue.command.runtimeCursor ||
		input.sessionGeneration !== requestValue.command.sessionGeneration ||
		input.deliveryFence !== requestValue.command.deliveryFence ||
		!state.conversation ||
		!state.execution ||
		state.existingEvent ||
		state.conversation.conversationId !== requestValue.command.conversationId ||
		state.execution.executionId !== requestValue.command.executionId ||
		state.execution.conversationId !== requestValue.command.conversationId ||
		state.conversation.sessionGeneration !==
			requestValue.command.sessionGeneration ||
		state.execution.sessionGeneration !==
			requestValue.command.sessionGeneration ||
		state.execution.deliveryFence !== requestValue.command.deliveryFence
	) {
		return unavailable();
	}
	const eventInput = exactRecord(input.event, [
		"schemaVersion",
		"eventId",
		"conversationId",
		"executionId",
		"sequence",
		"conversationCursor",
		"occurredAt",
		"event",
	]);
	if (eventInput.schemaVersion !== 1) return unavailable();
	const event: PersistedRuntimeConversationEventV1 = {
		schemaVersion: 1,
		eventId: text(eventInput.eventId),
		conversationId: text(eventInput.conversationId),
		executionId: text(eventInput.executionId),
		sequence: safeInteger(eventInput.sequence, 1),
		conversationCursor: safeInteger(eventInput.conversationCursor, 1),
		occurredAt: timestamp(eventInput.occurredAt),
		event: normalizedEvent(eventInput.event),
	};
	const transition =
		input.transition === undefined
			? undefined
			: eventTransition(input.transition, event.event);
	if (
		event.conversationId !== requestValue.command.conversationId ||
		event.executionId !== requestValue.command.executionId ||
		event.sequence !== state.execution.lastSequence + 1 ||
		event.conversationCursor !==
			state.conversation.lastConversationCursor + 1 ||
		event.occurredAt !== requestValue.command.occurredAt ||
		!sameEvent(event.event, requestValue.command.event) ||
		JSON.stringify(transition) !==
			JSON.stringify(requestValue.command.transition)
	) {
		return unavailable();
	}
	return {
		schemaVersion: 1,
		event,
		adapterEventKey: requestValue.command.adapterEventKey,
		eventDigest: requestValue.eventDigest,
		runtimeCursor: requestValue.command.runtimeCursor,
		sessionGeneration: requestValue.command.sessionGeneration,
		deliveryFence: requestValue.command.deliveryFence,
		...(transition ? { transition } : {}),
	};
}

function validateDecision(
	value: unknown,
	state: ConversationEventStateV1,
): ConversationEventDecisionV1 {
	const input = exactRecord(value, ["outcome"], ["event"]);
	if (input.outcome === "stale" && input.event === undefined) {
		return { outcome: "stale" };
	}
	if (input.outcome !== "replayed" || !state.existingEvent)
		return unavailable();
	const replayed = exactRecord(input.event, [
		"schemaVersion",
		"eventId",
		"conversationId",
		"executionId",
		"sequence",
		"conversationCursor",
		"occurredAt",
		"event",
	]);
	if (replayed.schemaVersion !== 1) return unavailable();
	const event: PersistedRuntimeConversationEventV1 = {
		schemaVersion: 1,
		eventId: text(replayed.eventId),
		conversationId: text(replayed.conversationId),
		executionId: text(replayed.executionId),
		sequence: safeInteger(replayed.sequence, 1),
		conversationCursor: safeInteger(replayed.conversationCursor, 1),
		occurredAt: timestamp(replayed.occurredAt),
		event: normalizedEvent(replayed.event),
	};
	if (JSON.stringify(event) !== JSON.stringify(state.existingEvent.event)) {
		return unavailable();
	}
	return { outcome: "replayed", event };
}

function refuseEventWithoutCurrentLease(decide: PersistDecide) {
	// The Core must confirm the decision, with no access to an earlier event.
	const state = {
		conversation: undefined,
		execution: undefined,
		existingEvent: undefined,
	};
	return validateDecision(decide(state), state);
}

async function lockConversation(
	transaction: Transaction,
	conversationId: string,
): Promise<ConversationRow | undefined> {
	const rows = await transaction<ConversationRow[]>`
		select id, session_generation, last_conversation_cursor, personal_runtime_target is not null as personal
		from platform.conversations
		where id = ${conversationId}
		for update
	`;
	if (rows.length > 1) unavailable();
	if (!rows[0] || rows[0].personal) return rows[0];
	const sandbox = await readSessionSandboxBinding(transaction, conversationId);
	return sandbox ? rows[0] : undefined;
}

async function readExecution(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
): Promise<ExecutionRow | undefined> {
	const rows = await transaction<ExecutionRow[]>`
		select e.execution_id, e.conversation_id, e.session_generation, e.delivery_fence,
			e.last_event_sequence, e.agent_id, e.actor_id, e.channel_id, e.personal_session_ref, e.personal_workspace_ref,
			e.model_option_id, e.reasoning_level, e.runtime_submit_protocol,
			a.resource_fence, configuration.configuration as runtime_configuration,
			a.resource_policy->>'configurationRevision' as runtime_configuration_revision,
			a.resource_policy->>'imageDigest' as runtime_image_digest
		from platform.conversation_executions e
		join platform.conversations c on c.id=e.conversation_id
		left join platform.session_sandbox_allocations a
			on a.conversation_id = e.conversation_id and a.sandbox_id = e.sandbox_id
			and a.agent_id = e.agent_id and a.actor_id = e.actor_id
			and a.principal_type = e.principal_type and a.channel_id = e.channel_id
		left join platform.agent_configuration_revisions configuration
			on configuration.agent_id = e.agent_id
			and configuration.revision::text = a.resource_policy->>'configurationRevision'
		where e.execution_id = ${executionId} and e.conversation_id = ${conversationId}
			and ((c.personal_runtime_target is null and e.personal_runtime_target is null and a.sandbox_id is not null)
				or (c.personal_runtime_target = e.personal_runtime_target
					and (c.agent_id,c.actor_id,c.principal_type,c.channel_id,c.session_generation,c.authorization_revision)
						=(e.agent_id,e.actor_id,e.principal_type,e.channel_id,e.session_generation,e.authorization_revision)
					and platform.personal_runtime_authorized(e.personal_runtime_target,e.agent_id,e.actor_id,e.principal_type)
					and e.sandbox_id is null and e.personal_submit_fence is not null and e.personal_session_ref is not null
					and not exists(select 1 from platform.session_sandbox_allocations where conversation_id=c.id)
					and not exists(select 1 from platform.task_authorization_records t where t.execution_id=e.execution_id and t.revoked_at is not null)
					and (e.channel_id not like 'wecom%' or exists(select 1 from platform.wecom_receipts r where
						r.execution_id=e.execution_id and r.actor_id=e.actor_id and r.scope->>'conversationType'='single'))))
		for update of e
	`;
	if (rows.length > 1) unavailable();
	return rows[0];
}

async function readExistingEvent(
	transaction: Transaction,
	executionId: string,
	adapterEventKey: string,
): Promise<EventRow | undefined> {
	const rows = await transaction<EventRow[]>`
		select event_id, conversation_id, execution_id, sequence, conversation_cursor,
			event_type, event_payload, event_digest, occurred_at
		from platform.conversation_events
		where execution_id = ${executionId} and adapter_event_key = ${adapterEventKey}
			and source = 'runtime'
	`;
	if (rows.length > 1) unavailable();
	const row = rows[0];
	if (row?.event_type === "execution.operation") {
		const observed = await transaction<{ details: unknown }[]>`
			select details from platform.audit_events
			where id = ${`operation-observed:${row.event_id}`}
				and action = 'execution.operation.observed' and outcome = 'succeeded'
				and target_type = 'execution' and target_id = ${executionId}
		`;
		const fact = parseConversationOperationEventV2(row.event_payload).fact;
		const details = observed[0]?.details as Record<string, unknown> | undefined;
		const authorizationRecords = await transaction<{ id: string }[]>`
			select r.id
			from platform.task_authorization_records r
			join platform.audit_events a on a.target_id = r.execution_id
				and a.target_type = 'execution'
				and a.action = 'task.authorization.accepted'
				and a.outcome = 'succeeded'
				and a.details ->> 'authorizationRecordId' = r.id
			where r.execution_id = ${executionId}
		`;
		if (
			observed.length !== 1 ||
			!details ||
			details.schemaVersion !== 2 ||
			details.eventId !== row.event_id ||
			details.executor !== "platform_worker" ||
			authorizationRecords.length !== 1 ||
			details.authorizationRecordId !== authorizationRecords[0]?.id ||
			JSON.stringify(parseConversationOperationFactV2(details.fact)) !==
				JSON.stringify(fact)
		)
			unavailable();
	}
	return rows[0];
}

async function readOperationSuccessorFacts(
	transaction: Transaction,
	executionId: string,
	nextInput: ConversationOperationFactV2,
): Promise<readonly ConversationOperationFactV2[]> {
	const next = parseConversationOperationFactV2(nextInput);
	// Include any earlier use of this attempt, but keep the latest operation fact
	// last for the domain successor check. Each lookup contributes at most one row.
	const rows = await transaction<{ event_payload: unknown }[]>`
		with candidates as (
			select event_payload
			from platform.conversation_events
			where execution_id = ${executionId}
				and event_type = 'execution.operation'
				and source = 'runtime'
				and event_payload->'fact'->>'operationRef' = ${next.operationRef}
			order by sequence desc
			limit 1
		), matching_attempt as (
			select event_payload
			from platform.conversation_events
			where execution_id = ${executionId}
				and event_type = 'execution.operation'
				and source = 'runtime'
				and event_payload->'fact'->>'attemptRef' = ${next.attemptRef}
			order by sequence desc
			limit 1
		), parent as (
			select event_payload
			from platform.conversation_events
			where execution_id = ${executionId}
				and event_type = 'execution.operation'
				and source = 'runtime'
				and ${next.parentOperationRef ?? null}::text is not null
				and event_payload->'fact'->>'operationRef' = ${next.parentOperationRef ?? null}::text
			limit 1
		)
		select event_payload from (
			select event_payload, 0 as history_order from matching_attempt
			union all
			select event_payload, 1 as history_order from parent
			union all
			select event_payload, 2 as history_order from candidates
		) successor_facts
		order by history_order
	`;
	return rows.map(
		(row) => parseConversationOperationEventV2(row.event_payload).fact,
	);
}

async function insertOperationAudit(
	transaction: Transaction,
	plan: ConversationEventWritePlanV1,
	execution: ExecutionRow,
): Promise<void> {
	if (plan.event.event.type !== "execution.operation") return;
	const { fact } = plan.event.event;
	const records = await transaction<
		{
			id: string;
			boundary: unknown;
			trace_id: string;
			request_id: string | null;
			actor_type: string;
			actor_id: string;
			agent_id: string | null;
		}[]
	>`
		select r.id, r.boundary, a.trace_id, a.request_id, a.actor_type, a.actor_id, a.agent_id
		from platform.task_authorization_records r
		join platform.audit_events a on a.target_id = r.execution_id and a.target_type = 'execution'
			and a.action = 'task.authorization.accepted' and a.outcome = 'succeeded'
			and a.details ->> 'authorizationRecordId' = r.id
		where r.execution_id = ${plan.event.executionId}
	`;
	const record = records[0];
	if (records.length !== 1 || !record) unavailable();
	const boundary = parseStoredTaskAuthorizationBoundaryV1(record.boundary);
	if (
		boundary.principal.id !== execution.actor_id ||
		boundary.agentId !== execution.agent_id ||
		boundary.channelId !== execution.channel_id ||
		record.actor_type !== boundary.principal.kind ||
		record.actor_id !== boundary.principal.id ||
		record.agent_id !== boundary.agentId
	)
		unavailable();
	if (fact.kind === "model") {
		const hasStoredSelection =
			execution.model_option_id !== null || execution.reasoning_level !== null;
		if (
			hasStoredSelection &&
			(fact.model.modelOptionId !== execution.model_option_id ||
				fact.model.reasoningLevel !== (execution.reasoning_level ?? undefined))
		)
			unavailable();
		if (!hasStoredSelection) {
			// Custom defaults belong to the admitted Runtime. Resolve its pinned
			// configuration, never the Agent's current revision or the event's claim.
			const configuration = decodeVersionedAgentConfigurationRecord(
				execution.runtime_configuration,
			);
			if (
				execution.runtime_submit_protocol !== "v2" ||
				configuration.schemaVersion !== 2 ||
				configuration.agentId !== execution.agent_id ||
				String(configuration.revision) !==
					execution.runtime_configuration_revision ||
				configuration.source.kind !== "custom" ||
				configuration.source.interactionMode !== "platform-adapter" ||
				configuration.source.imageDigest !== execution.runtime_image_digest ||
				configuration.modelConfiguration !== null
			)
				unavailable();
		}
	}
	// This outcome describes reliable observation, never model/tool success.
	// The actual operation result remains the explicit fact.phase, including unknown.
	await transaction`
		insert into platform.audit_events
			(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, occurred_at, details)
		values (${`operation-observed:${plan.event.eventId}`}, ${text(record.trace_id)}, ${boundary.principal.kind}, ${boundary.principal.id},
			'execution.operation.observed', 'execution', ${plan.event.executionId}, 'succeeded', ${text(record.request_id)}, ${boundary.agentId},
			${plan.event.occurredAt}, ${transaction.json({ schemaVersion: 2, eventId: plan.event.eventId, authorizationRecordId: text(record.id), executor: "platform_worker", fact } as unknown as JsonValue)})
	`;
}

async function currentDispatchLease(
	transaction: Transaction,
	command: Pick<
		ConversationEventCommandV1,
		| "dispatchLease"
		| "conversationId"
		| "executionId"
		| "sessionGeneration"
		| "deliveryFence"
	> &
		Partial<
			Pick<
				ConversationEventCommandV1,
				"operationMetadataOnly" | "event" | "transition"
			>
		>,
	personal: boolean,
	lockedArchiveIntent: string | undefined,
	directory: TaskUserDirectoryV1 | undefined,
): Promise<boolean> {
	if (!command.dispatchLease) return !personal;
	const rows = await transaction<DispatchLeaseRow[]>`
		select id, scope_type, scope_id, status, lease_owner, operation, payload->>'executionId' as execution_id, payload ? 'metadataRecovery' as metadata_recovery,
			payload->>'archiveRecoveryIntentId' as archive_recovery_intent,
			payload->'archiveReadinessVersion' = '2'::jsonb as archive_readiness_v2,
			delivery_fence::text,
			lease_expires_at > clock_timestamp() as lease_active
		from platform.outbox_items
		where id = ${command.dispatchLease.itemId}
		for update
	`;
	const row = rows[0];
	return (
		rows.length === 1 &&
		row?.scope_type === "conversation" &&
		row.scope_id === command.conversationId &&
		(!personal ||
			(row.execution_id === command.executionId &&
				(row.operation === "conversation.turn.submit.v1" ||
					row.operation === "conversation.turn.regenerate.v1") &&
				command.deliveryFence === command.dispatchLease.deliveryFence)) &&
		row.status === "processing" &&
		(!row.metadata_recovery ||
			(command.operationMetadataOnly === true &&
				command.event?.type === "execution.operation" &&
				command.transition === undefined)) &&
		row.lease_owner === command.dispatchLease.leaseOwner &&
		safeInteger(row.delivery_fence, 1) ===
			command.dispatchLease.deliveryFence &&
		row.lease_active === true &&
		row.archive_recovery_intent === (lockedArchiveIntent ?? null) &&
		(!lockedArchiveIntent ||
			(command.transition === undefined &&
				row.archive_readiness_v2 === true &&
				row.execution_id === command.executionId &&
				command.dispatchLease.archiveTarget !== undefined &&
				(await revalidateArchiveEvent(
					transaction,
					{
						itemId: row.id,
						conversationId: command.conversationId,
						executionId: command.executionId,
						sessionGeneration: command.sessionGeneration,
						deliveryFence: command.deliveryFence,
						intentId: lockedArchiveIntent,
						archiveTarget: command.dispatchLease.archiveTarget,
					},
					directory,
				))))
	);
}

function personalReceiptEvent(
	command: ConversationEventCommandV1,
	execution: ExecutionRow,
): boolean {
	if (
		!execution.personal_session_ref ||
		command.operationMetadataOnly ||
		command.runtimeCursor !== command.adapterEventKey
	)
		return false;
	const { event, transition } = command;
	let key: string;
	switch (event.type) {
		case "execution.detail": {
			const cwd = execution.personal_workspace_ref;
			if (
				transition ||
				event.callId !== undefined ||
				event.category !== "status" ||
				event.summary !==
					(cwd === null ? "供应方未能核实实际工作区" : `实际工作区 ${cwd}`)
			)
				return false;
			key =
				cwd === null
					? "external-workspace-unverified"
					: "external-workspace-verified";
			break;
		}
		case "text.delta":
			if (transition) return false;
			key = command.adapterEventKey.split(":", 1)[0] ?? "";
			if (!/^external-answer(-[a-f0-9]{64}-[1-9]\d*)?$/.test(key)) return false;
			break;
		case "execution.status":
			if (
				(event.status !== "completed" && event.status !== "failed") ||
				transition?.executionStatus !== event.status ||
				transition.conversationStatus !== "ready"
			)
				return false;
			key = "external-terminal";
			break;
		default:
			return false;
	}
	const session = createHash("sha256")
		.update(execution.personal_session_ref)
		.digest("hex");
	return command.adapterEventKey === `${key}:${session}`;
}

export class PostgresConversationEventTransactionV1
	implements ConversationEventTransactionPortV1
{
	readonly #client: ReturnType<typeof postgres>;
	readonly #archiveUserDirectory: TaskUserDirectoryV1 | undefined;
	readonly #codexWorkspaceSummary: PostgresConversationEventOptionsV1["codexWorkspaceSummary"];

	constructor(options: PostgresConversationEventOptionsV1) {
		this.#codexWorkspaceSummary = options.codexWorkspaceSummary;
		this.#client = postgres(options.databaseUrl, { max: 10 });
		this.#archiveUserDirectory = options.archiveUserDirectory;
	}

	async supportsSkillEvidence(): Promise<boolean> {
		const [row] = await this.#client<{ supported: boolean }[]>`
			select exists (
				select 1 from pg_attribute
				where attrelid = 'platform.conversation_executions'::regclass
					and attname = 'skill_evidence' and atttypid = 'jsonb'::regtype
					and not attisdropped
			) as supported
		`;
		return row?.supported === true;
	}

	async persistSkillEvidence(
		write: ConversationSkillEvidenceWriteV1,
	): Promise<"persisted" | "stale"> {
		const event = RuntimeSkillEvidenceEventV1Schema.parse(write.event);
		const {
			conversationId,
			sessionGeneration,
			executionDeliveryFence,
			dispatchLease,
			previousCursor,
		} = write;
		const { executionId } = event;
		const originalItemId = `conversation:native-capability:${executionId}`;
		return this.#transaction(async (transaction) => {
			const archiveIntent = await lockArchiveEventGovernance(
				transaction,
				dispatchLease.itemId,
			);
			if (!archiveIntent && dispatchLease.itemId !== originalItemId)
				return "stale";
			await transaction`lock table platform.platform_user_disables in share mode`;
			const [agent] = await transaction<{ authorized: boolean }[]>`
				select 1 as authorized from platform.agents
				where id = ${write.agentId} and authorization_revision = ${write.authorizationRevision}
				for share
			`;
			if (!agent) return "stale";
			const conversation = await lockConversation(transaction, conversationId);
			if (
				!conversation ||
				conversation.personal ||
				safeInteger(conversation.session_generation, 1) !== sessionGeneration ||
				!(await currentDispatchLease(
					transaction,
					{
						conversationId,
						executionId,
						sessionGeneration,
						dispatchLease,
						deliveryFence: executionDeliveryFence,
					},
					false,
					archiveIntent,
					this.#archiveUserDirectory,
				))
			)
				return "stale";
			const execution = await readExecution(
				transaction,
				conversationId,
				executionId,
			);
			if (
				!execution ||
				execution.agent_id !== write.agentId ||
				execution.actor_id !== write.actorId ||
				execution.runtime_submit_protocol !== "v4" ||
				execution.channel_id !== "web" ||
				safeInteger(execution.session_generation, 1) !== sessionGeneration ||
				safeInteger(execution.delivery_fence, 0) !== executionDeliveryFence
			)
				return "stale";
			const { fact, ...binding } = event.payload;
			if (
				!(await matchesOriginalSkillEvidence(
					transaction,
					conversationId,
					execution.agent_id,
					executionId,
					binding,
					this.#codexWorkspaceSummary,
				))
			)
				unavailable();
			const [authorized] = await transaction`
				select t.id from platform.task_authorization_records t
				where t.execution_id = ${executionId} and t.revoked_at is null
					and t.boundary->'principal'->>'id' = ${write.actorId}
					and t.boundary->'principal'->>'kind' = 'user'
					and t.boundary->>'agentId' = ${write.agentId}
					and t.boundary->>'channelId' = 'web'
					and t.boundary->>'agentAuthorizationRevision' = ${write.authorizationRevision}
				for share
			`;
			if (!authorized) return "stale";
			const [row] = await transaction<
				{ skill_evidence: unknown; last_runtime_cursor: string | null }[]
			>`
				select e.skill_evidence, e.last_runtime_cursor
				from platform.conversation_executions e
				join platform.outbox_items o on o.id = ${originalItemId}
					and o.scope_type = 'conversation' and o.scope_id = e.conversation_id
					and o.operation = 'conversation.native-capability.invoke.v1'
					and o.payload->>'capabilityKind' = 'skill'
					and o.payload->>'executionId' = e.execution_id
					and o.payload->>'conversationId' = e.conversation_id
					and o.payload->>'agentId' = e.agent_id and o.payload->>'actorId' = e.actor_id
					and o.payload->>'channelId' = e.channel_id and o.payload->>'turnId' = e.turn_id
					and o.payload->>'sessionGeneration' = e.session_generation::text
					and o.payload->>'capabilityId' = ${binding.capabilityId}
					and o.payload->>'capabilitySourceVersion' = ${binding.version}
					and o.payload->>'directoryRevision' = ${binding.directoryRevision}
					and o.payload->>'parametersDigest' = ${binding.parametersDigest}
				where e.execution_id = ${executionId} and e.conversation_id = ${conversationId}
					and e.authorization_revision = ${write.authorizationRevision}
					and coalesce(e.accepted_original_host_session_ref,e.original_submit_host_session_ref) = ${write.hostSessionRef}
					and not exists (select 1 from platform.platform_user_disables d where d.user_id=e.actor_id)
			`;
			if (!row) return "stale";
			const journal =
				row.skill_evidence === null
					? undefined
					: RuntimeSkillEvidenceJournalV1Schema.parse(row.skill_evidence);
			const existing =
				fact === "bytes_verified" ? journal?.bytes : journal?.native;
			if (existing) {
				if (!isDeepStrictEqual(existing, event)) unavailable();
				return "persisted";
			}
			if (
				row.last_runtime_cursor !== previousCursor ||
				event.cursor === previousCursor
			)
				unavailable();
			if (fact === "native_accepted") {
				if (!journal) unavailable();
				const { fact: previousFact, ...previousBinding } =
					journal.bytes.payload;
				if (
					previousFact !== "bytes_verified" ||
					!isDeepStrictEqual(previousBinding, binding) ||
					journal.bytes.adapterEventKey === event.adapterEventKey ||
					journal.bytes.cursor === event.cursor
				)
					unavailable();
			}
			const next =
				fact === "bytes_verified"
					? { bytes: event }
					: { bytes: journal?.bytes, native: event };
			// This fact advances only the Runtime cursor. It has no public timeline event.
			const updated = await transaction`
				update platform.conversation_executions
				set skill_evidence = ${transaction.json(next as JsonValue)}, last_runtime_cursor = ${event.cursor}, updated_at = now()
				where execution_id = ${executionId} and conversation_id = ${conversationId}
				returning execution_id
			`;
			if (updated.length !== 1) unavailable();
			return "persisted";
		});
	}

	async persistEvent(
		requestInput: PersistRequest,
		decide: PersistDecide,
	): Promise<ConversationEventDecisionV1> {
		const persistedRequest = request(requestInput);
		if (typeof decide !== "function") unavailable();
		return this.#transaction(async (transaction) => {
			const lockedArchiveIntent = await lockArchiveEventGovernance(
				transaction,
				persistedRequest.command.dispatchLease?.itemId,
			);
			const conversation = await lockConversation(
				transaction,
				persistedRequest.command.conversationId,
			);
			const leaseCurrent = await currentDispatchLease(
				transaction,
				persistedRequest.command,
				conversation?.personal === true,
				lockedArchiveIntent,
				this.#archiveUserDirectory,
			);
			if (lockedArchiveIntent && !leaseCurrent)
				return refuseEventWithoutCurrentLease(decide);
			const existing = await readExistingEvent(
				transaction,
				persistedRequest.command.executionId,
				persistedRequest.command.adapterEventKey,
			);
			const execution = conversation
				? await readExecution(
						transaction,
						conversation.id,
						persistedRequest.command.executionId,
					)
				: undefined;
			// Immutable event replay may outlive a delivery lease, never its Session binding.
			if (!conversation || !execution) unavailable();
			const event = persistedRequest.command.event;
			if (
				event.type === "browser.side_effect" &&
				(event.binding.subjectId !== execution.actor_id ||
					event.binding.agentId !== execution.agent_id ||
					event.binding.conversationId !== execution.conversation_id ||
					event.binding.executionId !== execution.execution_id ||
					event.binding.sessionGeneration !==
						safeInteger(execution.session_generation, 1) ||
					event.binding.resourceFence !==
						safeInteger(execution.resource_fence, 1))
			)
				unavailable();
			if (
				conversation.personal &&
				(!leaseCurrent ||
					!personalReceiptEvent(persistedRequest.command, execution))
			) {
				const state = {
					conversation: conversationState(conversation),
					execution: undefined,
					existingEvent: undefined,
				};
				return validateDecision(decide(state), state);
			}
			const state: ConversationEventStateV1 = {
				conversation: conversationState(conversation),
				execution: executionState(leaseCurrent ? execution : undefined),
				existingEvent: eventState(existing),
				...(persistedRequest.command.event.type === "execution.operation"
					? {
							operationHistory: await readOperationSuccessorFacts(
								transaction,
								persistedRequest.command.executionId,
								persistedRequest.command.event.fact,
							),
						}
					: {}),
			};
			const decision = decide(state);
			if (!isWritePlan(decision)) return validateDecision(decision, state);
			const currentConversation = state.conversation;
			const currentExecution = state.execution;
			if (!currentConversation || !currentExecution || state.existingEvent) {
				return unavailable();
			}
			const plan = validatePlan(decision, persistedRequest, state);
			if (
				event.type === "execution.status" &&
				["completed", "failed", "cancelled"].includes(event.status) &&
				!(await workspaceCheckpointAllowsHostTerminal(
					transaction,
					plan.event.executionId,
				))
			)
				unavailable();
			if (plan.event.event.type === "execution.operation") {
				if (!state.operationHistory || !execution) unavailable();
				requireConversationOperationSuccessorV2(
					state.operationHistory,
					plan.event.event.fact,
					persistedRequest.command.operationMetadataOnly,
				);
				await insertOperationAudit(transaction, plan, execution);
			}
			if (plan.event.event.type === "result.file") {
				const [row] = await transaction<{ record: FileRecordV1 }[]>`
                    select record from platform.files
                    where file_id = ${plan.event.event.fileId}
                      and conversation_id = ${plan.event.conversationId}
                `;
				if (
					!execution ||
					!isConfirmedResultFileV1(
						row?.record ?? null,
						{
							actorId: execution.actor_id,
							agentId: execution.agent_id,
							channelId: execution.channel_id,
							conversationId: execution.conversation_id,
							executionId: execution.execution_id,
							sessionGeneration: safeInteger(execution.session_generation, 1),
						},
						plan.event.event,
					)
				)
					unavailable();
			}

			await transaction`
					insert into platform.conversation_events
						(event_id, conversation_id, execution_id, adapter_event_key, sequence,
						 conversation_cursor, event_type, event_payload, event_digest,
						 source, runtime_cursor, occurred_at)
				values
					(${plan.event.eventId}, ${plan.event.conversationId},
					 ${plan.event.executionId}, ${plan.adapterEventKey}, ${plan.event.sequence},
						 ${plan.event.conversationCursor}, ${plan.event.event.type},
						 ${transaction.json(plan.event.event as JsonValue)}, ${plan.eventDigest},
						 'runtime', ${plan.runtimeCursor}, ${plan.event.occurredAt})
			`;
			const updatedExecution = await transaction<{ execution_id: string }[]>`
				update platform.conversation_executions
				set last_event_sequence = ${plan.event.sequence},
					last_runtime_cursor = ${persistedRequest.command.cursorSource === "browser-command" ? transaction`last_runtime_cursor` : plan.runtimeCursor},
					updated_at = now()
				where execution_id = ${plan.event.executionId}
					and conversation_id = ${plan.event.conversationId}
					and session_generation = ${plan.sessionGeneration}
					and delivery_fence = ${plan.deliveryFence}
					and last_event_sequence = ${currentExecution.lastSequence}
				returning execution_id
			`;
			if (updatedExecution.length !== 1) unavailable();
			const updatedConversation = await transaction<{ id: string }[]>`
				update platform.conversations
				set last_conversation_cursor = ${plan.event.conversationCursor},
					updated_at = now()
				where id = ${plan.event.conversationId}
					and session_generation = ${plan.sessionGeneration}
					and last_conversation_cursor = ${currentConversation.lastConversationCursor}
				returning id
			`;
			if (updatedConversation.length !== 1) unavailable();
			if (plan.transition) {
				const transitionedExecution = await transaction<
					{ execution_id: string }[]
				>`
					update platform.conversation_executions
					set status = ${plan.transition.executionStatus}, updated_at = now()
					where execution_id = ${plan.event.executionId}
						and conversation_id = ${plan.event.conversationId}
						and session_generation = ${plan.sessionGeneration}
						and delivery_fence = ${plan.deliveryFence}
						and last_event_sequence = ${plan.event.sequence}
						and (status not in ('completed', 'failed', 'cancelled')
							or status = ${plan.transition.executionStatus})
						and not (status <> 'submitted' and ${plan.transition.executionStatus} = 'submitted')
						returning execution_id
				`;
				if (transitionedExecution.length !== 1) unavailable();
				const transitionedConversation = await transaction<{ id: string }[]>`
					update platform.conversations
					set status = ${plan.transition.conversationStatus}, updated_at = now()
					where id = ${plan.event.conversationId}
						and session_generation = ${plan.sessionGeneration}
						and last_conversation_cursor = ${plan.event.conversationCursor}
						and status <> 'unavailable'
					returning id
				`;
				if (transitionedConversation.length !== 1) unavailable();
				if (
					["completed", "failed", "cancelled"].includes(
						plan.transition.executionStatus,
					)
				) {
					await recordUnsavedWorkspaceDetail(
						transaction,
						plan.event.conversationId,
						plan.event.executionId,
					);
					// Confirm the pending stop with the original Turn's persisted terminal event.
					await transaction`
						update platform.conversation_stops
						set status = 'completed', updated_at = now()
						where execution_id = ${plan.event.executionId} and status = 'submitted'
					`;
				}
			}
			if (
				lockedArchiveIntent &&
				!(await currentDispatchLease(
					transaction,
					persistedRequest.command,
					false,
					lockedArchiveIntent,
					this.#archiveUserDirectory,
				))
			)
				unavailable();
			return { outcome: "accepted", event: plan.event };
		});
	}

	/**
	 * #3378：同一 Execution 连续的 delta 事件在一个事务内持久化。锁、租约与 Execution 只读一次；
	 * 每个事件按前一个事件写入后的计数器给出状态，判定与校验与 {@link persistEvent} 相同；计数器
	 * 在批末按批首的值做一次条件更新。只接受没有状态迁移的正文与思考增量。
	 */
	async persistEvents(
		requestInputs: readonly PersistRequest[],
		decide: (
			index: number,
			state: ConversationEventStateV1,
		) => ConversationEventWritePlanV1 | ConversationEventDecisionV1,
	): Promise<readonly ConversationEventDecisionV1[]> {
		if (
			!Array.isArray(requestInputs) ||
			requestInputs.length < 1 ||
			requestInputs.length > 64 ||
			typeof decide !== "function"
		)
			unavailable();
		const requests = requestInputs.map(request);
		const first = requests[0] as PersistRequest;
		for (const item of requests)
			if (
				(item.command.event.type !== "text.delta" &&
					item.command.event.type !== "reasoning.delta") ||
				item.command.transition !== undefined ||
				item.command.operationMetadataOnly !== undefined ||
				item.command.conversationId !== first.command.conversationId ||
				item.command.executionId !== first.command.executionId ||
				JSON.stringify(item.command.dispatchLease) !==
					JSON.stringify(first.command.dispatchLease)
			)
				unavailable();
		return this.#transaction(async (transaction) => {
			const lockedArchiveIntent = await lockArchiveEventGovernance(
				transaction,
				first.command.dispatchLease?.itemId,
			);
			const conversation = await lockConversation(
				transaction,
				first.command.conversationId,
			);
			// Only the single-event path verifies the personal receipt and its original session.
			if (conversation?.personal) {
				const state = {
					conversation: conversationState(conversation),
					execution: undefined,
					existingEvent: undefined,
				};
				return requests.map((_item, index) =>
					validateDecision(decide(index, state), state),
				);
			}
			const leaseCurrent = await currentDispatchLease(
				transaction,
				first.command,
				false,
				lockedArchiveIntent,
				this.#archiveUserDirectory,
			);
			if (lockedArchiveIntent && !leaseCurrent)
				return requests.map((_item, index) =>
					refuseEventWithoutCurrentLease((state) => decide(index, state)),
				);
			const execution = conversation
				? await readExecution(
						transaction,
						conversation.id,
						first.command.executionId,
					)
				: undefined;
			if (!conversation || !execution) unavailable();
			let conversationCounter = conversationState(conversation);
			let executionCounter = executionState(
				leaseCurrent ? execution : undefined,
			);
			const initial = {
				sequence: executionCounter?.lastSequence,
				cursor: conversationCounter?.lastConversationCursor,
			};
			let last: ConversationEventWritePlanV1 | undefined;
			const decisions: ConversationEventDecisionV1[] = [];
			for (const [index, item] of requests.entries()) {
				const existing = await readExistingEvent(
					transaction,
					item.command.executionId,
					item.command.adapterEventKey,
				);
				const state: ConversationEventStateV1 = {
					conversation: conversationCounter,
					execution: executionCounter,
					existingEvent: eventState(existing),
				};
				const decision = decide(index, state);
				if (!isWritePlan(decision)) {
					decisions.push(validateDecision(decision, state));
					continue;
				}
				if (!conversationCounter || !executionCounter || state.existingEvent)
					return unavailable();
				const plan = validatePlan(decision, item, state);
				await transaction`
					insert into platform.conversation_events
						(event_id, conversation_id, execution_id, adapter_event_key, sequence,
						 conversation_cursor, event_type, event_payload, event_digest,
						 source, runtime_cursor, occurred_at)
					values
						(${plan.event.eventId}, ${plan.event.conversationId},
						 ${plan.event.executionId}, ${plan.adapterEventKey}, ${plan.event.sequence},
						 ${plan.event.conversationCursor}, ${plan.event.event.type},
						 ${transaction.json(plan.event.event as JsonValue)}, ${plan.eventDigest},
						 'runtime', ${plan.runtimeCursor}, ${plan.event.occurredAt})
				`;
				executionCounter = {
					...executionCounter,
					lastSequence: plan.event.sequence,
				};
				conversationCounter = {
					...conversationCounter,
					lastConversationCursor: plan.event.conversationCursor,
				};
				last = plan;
				decisions.push({ outcome: "accepted", event: plan.event });
			}
			if (last) {
				const updatedExecution = await transaction<{ execution_id: string }[]>`
					update platform.conversation_executions
					set last_event_sequence = ${last.event.sequence},
						last_runtime_cursor = ${last.runtimeCursor},
						updated_at = now()
					where execution_id = ${last.event.executionId}
						and conversation_id = ${last.event.conversationId}
						and session_generation = ${last.sessionGeneration}
						and delivery_fence = ${last.deliveryFence}
						and last_event_sequence = ${initial.sequence ?? -1}
					returning execution_id
				`;
				if (updatedExecution.length !== 1) unavailable();
				const updatedConversation = await transaction<{ id: string }[]>`
					update platform.conversations
					set last_conversation_cursor = ${last.event.conversationCursor},
						updated_at = now()
					where id = ${last.event.conversationId}
						and session_generation = ${last.sessionGeneration}
						and last_conversation_cursor = ${initial.cursor ?? -1}
					returning id
				`;
				if (updatedConversation.length !== 1) unavailable();
			}
			if (
				lockedArchiveIntent &&
				last &&
				!(await currentDispatchLease(
					transaction,
					first.command,
					false,
					lockedArchiveIntent,
					this.#archiveUserDirectory,
				))
			)
				unavailable();
			return decisions;
		});
	}

	async close(): Promise<void> {
		try {
			await this.#client.end();
		} catch {
			unavailable();
		}
	}

	async #transaction<T>(
		work: (transaction: Transaction) => Promise<T>,
	): Promise<T> {
		try {
			return (await this.#client.begin(async (transaction) => {
				await transaction`select set_config('lock_timeout', '5s', true)`;
				return work(transaction);
			})) as T;
		} catch (error) {
			if (error instanceof ConversationEventError) throw error;
			// Never retain the server message, constraint, query, parameters or cause.
			let reason: ConversationEventPersistenceReasonV1 | undefined;
			if (error instanceof postgres.PostgresError) {
				switch (error.code.slice(0, 2)) {
					case "23":
						reason = "EVENT_DATABASE_CONSTRAINT";
						break;
					case "22":
						reason = "EVENT_DATABASE_DATA_INVALID";
						break;
					case "40":
					case "55":
						reason = "EVENT_DATABASE_TRANSACTION";
						break;
					case "08":
					case "53":
					case "57":
						reason = "EVENT_DATABASE_UNAVAILABLE";
						break;
				}
			} else if (error instanceof Error) {
				// Do not evaluate a getter or retain the original exception and its private fields.
				const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
				if (typeof code === "string" && clientConnectionErrorCodes.has(code))
					reason = "EVENT_DATABASE_UNAVAILABLE";
			}
			throw new ConversationEventError("unavailable", reason);
		}
	}
}
