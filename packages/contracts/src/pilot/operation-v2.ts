import { z } from "zod";
import {
	BrowserHandoffPayloadV2Schema,
	BrowserSideEffectPayloadV2Schema,
} from "../browser-request.ts";

import {
	IdempotencyKeyV1Schema,
	OpaqueCursorV1Schema,
	OpaqueIdV1Schema,
	Rfc3339TimestampV1Schema,
} from "../index.ts";
import {
	RuntimeConnectionAssociationV1Schema,
	RuntimeOperationFactV2Schema,
	RuntimeOperationFailureV2Schema,
} from "../runtime/events-v2.ts";
import { SandboxWorkspaceReferenceV1Schema } from "../workspace-reference.ts";
import {
	ConversationDetailProjectionV1Schema,
	ConversationPageV1Schema,
	ExecutionDetailProjectionV1Schema,
	MessageProjectionV1Schema,
	pilotBrowserOpenApiPathsV1,
} from "./browser.ts";
import {
	ExecutionFailureCategoryV1Schema,
	ExecutionFailureProjectionV1Schema,
} from "./execution-progress.ts";
import {
	AuthorizationRevokedSignalV1Schema,
	HeartbeatSignalV1Schema,
	PersistedConversationEventV1Schema,
	pilotBrowserSseOpenApiPathsV1,
	pilotSseSchemasV1,
	ResultFileEventV1Schema,
	SseEventIdV1Schema,
	TaskStatusEventV1Schema,
	TimelineReloadSignalV1Schema,
} from "./sse.ts";

export const BrowserHandoffEventV2Schema = z.strictObject({
	schemaVersion: z.literal(2),
	kind: z.literal("event"),
	eventId: SseEventIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sequence: z.number().int().positive().safe(),
	conversationCursor: OpaqueCursorV1Schema,
	occurredAt: Rfc3339TimestampV1Schema,
	type: z.literal("browser.handoff"),
	payload: BrowserHandoffPayloadV2Schema,
});

export const BrowserSideEffectEventV2Schema = z
	.strictObject({
		schemaVersion: z.literal(2),
		kind: z.literal("event"),
		eventId: SseEventIdV1Schema,
		conversationId: OpaqueIdV1Schema,
		executionId: OpaqueIdV1Schema,
		sequence: z.number().int().positive().safe(),
		conversationCursor: OpaqueCursorV1Schema,
		occurredAt: Rfc3339TimestampV1Schema,
		type: z.literal("browser.side_effect"),
		payload: BrowserSideEffectPayloadV2Schema,
	})
	.superRefine((value, context) => {
		if (
			value.conversationId !== value.payload.binding.conversationId ||
			value.executionId !== value.payload.binding.executionId ||
			value.payload.confirmationId !== value.payload.binding.confirmationId
		) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: "Browser side-effect binding scope does not match event scope",
			});
		}
	});

/** The same public operation fact contract is used across Runtime and browser transports. */
export const ExecutionOperationEventV2Schema = z.strictObject({
	schemaVersion: z.literal(2),
	kind: z.literal("event"),
	eventId: SseEventIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sequence: z.number().int().positive().safe(),
	conversationCursor: OpaqueCursorV1Schema,
	occurredAt: Rfc3339TimestampV1Schema,
	type: z.literal("execution.operation"),
	payload: RuntimeOperationFactV2Schema,
});

/**
 * G-07：回退事件 V2 在 V1 payload 之外记录会话原所选选项及受理时的显示名。
 * 显示名读不到时为 null；V1 读取方仍收到不含原选项的 V1 事件，旧事件保持 V1。
 */
export const ModelSelectionFallbackEventV2Schema = z.strictObject({
	schemaVersion: z.literal(2),
	kind: z.literal("event"),
	eventId: SseEventIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sequence: z.number().int().positive().safe(),
	conversationCursor: OpaqueCursorV1Schema,
	occurredAt: Rfc3339TimestampV1Schema,
	type: z.literal("model.selection.fell_back"),
	payload: z.strictObject({
		modelOptionId: OpaqueIdV1Schema,
		reasoningLevel: z.string().min(1),
		reason: z.literal("selection_unavailable"),
		requestedModelOptionId: OpaqueIdV1Schema,
		requestedModelDisplayName: z.string().min(1).max(1024).nullable(),
	}),
});

/**
 * #3226：结果文件事件 V2 在 V1 payload 之外携带规范化的工作区相对路径
 * `workspaceReference`：由回答内 `sandbox:` 引用发布的文件为该路径，其他来源为 null。
 * 该值与结果文件记录一致；V1 读取方仍收到不含该字段的 V1 事件，旧事件保持 V1。
 */
export const ResultFileEventV2Schema = z.strictObject({
	schemaVersion: z.literal(2),
	kind: z.literal("event"),
	eventId: SseEventIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sequence: z.number().int().positive().safe(),
	conversationCursor: OpaqueCursorV1Schema,
	occurredAt: Rfc3339TimestampV1Schema,
	type: z.literal("result.file"),
	payload: ResultFileEventV1Schema.shape.payload.extend({
		workspaceReference: SandboxWorkspaceReferenceV1Schema.nullable(),
	}),
});

export const WORKSPACE_CHECKPOINT_EVENTS_HEADER =
	"x-platform-workspace-checkpoint-events";

/** Published from a committed over-limit receipt for readers opting in to these facts. */
export const WorkspaceCheckpointEventV2Schema =
	ExecutionOperationEventV2Schema.extend({
		type: z.literal("execution.workspace_checkpoint"),
		payload: z.strictObject({ outcome: z.literal("over_limit") }),
	});

/** Mixed history preserves each original event version and stable reference. */
export const PersistedConversationEventV2Schema = z.union([
	PersistedConversationEventV1Schema,
	ExecutionOperationEventV2Schema,
	BrowserHandoffEventV2Schema,
	BrowserSideEffectEventV2Schema,
	ModelSelectionFallbackEventV2Schema,
	ResultFileEventV2Schema,
]);

/**
 * #2979：模型提供的思考过程增量（原始推理或推理摘要），属于会话正文。只出现在 V2 会话
 * 读取、执行详情与 V2 SSE；V1 SSE 跳过它但推进持久游标。任务投影沿用
 * PersistedConversationEventV2，不包含思考过程。
 */
export const ReasoningDeltaEventV2Schema = z.strictObject({
	schemaVersion: z.literal(2),
	kind: z.literal("event"),
	eventId: SseEventIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sequence: z.number().int().positive().safe(),
	conversationCursor: OpaqueCursorV1Schema,
	occurredAt: Rfc3339TimestampV1Schema,
	type: z.literal("reasoning.delta"),
	payload: z.strictObject({
		kind: z.enum(["raw", "summary"]),
		text: z.string().min(1),
	}),
});

/** 会话读取方看到的事件：混合版本历史加上思考过程。 */
const conversationEvents = z.array(
	z.union([
		PersistedConversationEventV2Schema,
		ReasoningDeltaEventV2Schema,
		TaskStatusEventV1Schema,
		WorkspaceCheckpointEventV2Schema,
	]),
);

export const ConversationArchiveRecoveryRequestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	kind: z.literal("original-turn-archive"),
	failureRef: z.string().min(1).max(128),
	failureRevision: z.int().positive(),
});

export const ConversationArchiveRecoveryReceiptV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	outcome: z.enum(["scheduled", "coalesced"]),
	recoveryRef: z.string().min(1).max(128),
});

export const ConversationArchiveProjectionV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	status: z.enum(["pending", "unavailable"]),
	deadlineAt: z.string().datetime(),
});
export const ConversationArchiveSignalV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	kind: z.literal("control"),
	type: z.literal("execution.archive"),
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	archive: ConversationArchiveProjectionV1Schema.nullable(),
});
export const ConversationSseMessageV2Schema = z.union([
	ConversationArchiveSignalV1Schema,
	PersistedConversationEventV2Schema,
	ReasoningDeltaEventV2Schema,
	TaskStatusEventV1Schema,
	HeartbeatSignalV1Schema,
	TimelineReloadSignalV1Schema,
	AuthorizationRevokedSignalV1Schema,
	WorkspaceCheckpointEventV2Schema,
]);

export const ConversationEventWindowV1Schema = z.strictObject({
	hasEarlier: z.boolean(),
	beforeCursor: OpaqueCursorV1Schema.nullable(),
});

export function framePilotSseMessageV2(input: unknown) {
	const data = ConversationSseMessageV2Schema.parse(input);
	return data.kind === "event" ? { id: data.eventId, data } : { data };
}

/**
 * #3376：执行中再发、进入排队的用户消息状态。位次从持久等待顺序派生；开始处理后不再出现，
 * 未开始即结束的给出结果（撤回、排队超时或取消原因）。按 messageId 关联 messages。
 */
const queuedMessageShape = {
	messageId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
};
export const QueuedMessageStateV2Schema = z.discriminatedUnion("status", [
	z.strictObject({
		...queuedMessageShape,
		status: z.literal("waiting"),
		position: z.number().int().positive().safe(),
	}),
	z.strictObject({ ...queuedMessageShape, status: z.literal("withdrawn") }),
	z.strictObject({ ...queuedMessageShape, status: z.literal("timed_out") }),
	z.strictObject({
		...queuedMessageShape,
		status: z.literal("cancelled"),
		reason: z.enum([
			"AGENT_UNAVAILABLE",
			"CONVERSATION_UNAVAILABLE",
			"AUTHORIZATION_REVOKED",
		]),
	}),
]);

/**
 * #3377：V2 会话读取中失败的回答带用户可见失败分类（工程 Spec §16.1.1）。分类与说明由 Core
 * 按已持久的受限原因给出，与企微读取同一结果；旧服务端不返回该字段，用户消息也不带它。
 */
export const MessageProjectionV2Schema = z.discriminatedUnion("status", [
	MessageProjectionV1Schema.options[0].extend({
		archive: ConversationArchiveProjectionV1Schema.optional(),
	}),
	MessageProjectionV1Schema.options[1].extend({
		failure: ExecutionFailureProjectionV1Schema.optional(),
		archive: ConversationArchiveProjectionV1Schema.optional(),
	}),
]);

/** Negotiated separately so clients with strict V2 decoders can keep reading older projections. */
export const NATIVE_INVOCATION_HEADER = "x-platform-native-invocation";
export const SKILL_EVIDENCE_HEADER = "x-platform-skill-evidence";

const invocationLabel = z
	.string()
	.max(128)
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.+ -]*$/u);
export const NativeInvocationProjectionV1Schema = z.strictObject({
	kind: z.enum(["command", "skill", "unknown"]),
	name: invocationLabel.optional(),
	source: invocationLabel.optional(),
	version: invocationLabel.optional(),
});
export type NativeInvocationProjectionV1 = z.infer<
	typeof NativeInvocationProjectionV1Schema
>;

const NativeInvocationReceiptProjectionV1Schema =
	NativeInvocationProjectionV1Schema.extend({
		executionId: OpaqueIdV1Schema,
		status: z.enum([
			"submitted",
			"processing",
			"completed",
			"failed",
			"cancelled",
			"unknown",
		]),
	});

const verifiedSkillFact = z.strictObject({ status: z.literal("verified") });

export const SkillEvidenceProjectionV1Schema = z.strictObject({
	byteVerification: z.discriminatedUnion("status", [
		verifiedSkillFact,
		z.strictObject({
			status: z.literal("unverified"),
			reason: z.literal("BYTE_VERIFICATION_UNCONFIRMED"),
		}),
	]),
	nativeAcceptance: z.discriminatedUnion("status", [
		verifiedSkillFact,
		z.strictObject({
			status: z.literal("unverified"),
			reason: z.literal("NATIVE_ACCEPTANCE_UNCONFIRMED"),
		}),
	]),
});

export type SkillEvidenceProjectionV1 = z.infer<
	typeof SkillEvidenceProjectionV1Schema
>;

const SkillLoadProjectionV1Schema = z.strictObject({
	status: z.literal("LOAD_UNPROVEN"),
	reason: z.literal("NO_TRUSTED_LOAD_RECEIPT"),
	byteVerification: z.literal("unverified"),
	nativeAcceptance: z.literal("unverified"),
});

export const ConversationDetailProjectionV2Schema =
	ConversationDetailProjectionV1Schema.extend({
		schemaVersion: z.literal(2),
		messages: z.array(MessageProjectionV2Schema),
		events: conversationEvents,
		/** Present on current servers; omitted by older detail responses. */
		eventWindow: ConversationEventWindowV1Schema.optional(),
		/** Whether the Conversation's own Session Sandbox can take messages yet.
		 * Absent from older servers, which the Web treats as "ready" (#1534);
		 * "updating" while the Sandbox upgrades to a new deployment (ADR 0023). */
		sessionAvailability: z
			.enum(["preparing", "ready", "unavailable", "updating"])
			.optional(),
		workspaceCheckpointStatus: z
			.enum(["over_limit", "discarded", "restore_failed"])
			.optional(),
		/** 排队消息的状态（#3376）；旧服务端不返回，Web 按没有排队处理。 */
		queue: z.array(QueuedMessageStateV2Schema).optional(),
		nativeInvocations: z
			.array(NativeInvocationReceiptProjectionV1Schema)
			.optional(),
	});

const executionAdditions = {
	invocation: z
		.union([
			NativeInvocationProjectionV1Schema,
			z.strictObject({ kind: z.literal("message") }),
		])
		.optional(),
	skillLoad: SkillLoadProjectionV1Schema.optional(),
	skillEvidence: SkillEvidenceProjectionV1Schema.optional(),
	schemaVersion: z.literal(2),
	events: conversationEvents,
};
export const ExecutionDetailProjectionV2Schema = z.discriminatedUnion(
	"status",
	[
		ExecutionDetailProjectionV1Schema.options[0].extend({
			...executionAdditions,
			archive: ConversationArchiveProjectionV1Schema.optional(),
		}),
		ExecutionDetailProjectionV1Schema.options[1].extend({
			...executionAdditions,
			archive: ConversationArchiveProjectionV1Schema.optional(),
		}),
	],
);

const conversationList =
	pilotBrowserOpenApiPathsV1["/api/v1/agents/{agentId}/conversations"].get;
/** Maximum Agents listed when their Web channel eligibility cannot be confirmed. */
const recentUnavailableAgentIdsMaximum = 100;
/**
 * Recent personal Web page (#3379). Agents whose current Web channel eligibility
 * cannot be confirmed are omitted from `items` and listed once here instead of
 * failing the page; absent when no Agent is omitted (and from older servers).
 */
export const RecentPersonalConversationPageV2Schema =
	ConversationPageV1Schema.extend({
		unavailableAgentIds: z
			.array(OpaqueIdV1Schema)
			.min(1)
			.max(recentUnavailableAgentIdsMaximum)
			.optional(),
	});
const personalConversationSecurity: Record<string, never[]>[] = [
	{ PlatformSession: [] },
];

const conversationRead =
	pilotBrowserOpenApiPathsV1["/api/v1/conversations/{conversationId}"].get;
const executionRead =
	pilotBrowserOpenApiPathsV1[
		"/api/v1/conversations/{conversationId}/executions/{executionId}"
	].get;
const streamRead =
	pilotBrowserSseOpenApiPathsV1["/api/v1/conversations/{conversationId}/events"]
		.get;

export const pilotOperationOpenApiPathsV2 = {
	"/api/v2/me/conversations/recent": {
		get: {
			...conversationList,
			operationId: "listRecentPersonalConversationsV2",
			description:
				"Current personal Web conversation metadata ordered by updatedAt DESC, id DESC after authorization filtering",
			security: personalConversationSecurity,
			requestParams: {
				header: conversationList.requestParams.header,
				query: conversationList.requestParams.query.extend({
					limit: conversationList.requestParams.query.shape.limit.default(50),
				}),
			},
			responses: {
				...conversationList.responses,
				"200": {
					...conversationList.responses["200"],
					content: {
						"application/json": {
							schema: RecentPersonalConversationPageV2Schema,
						},
					},
				},
			},
		},
	},
	"/api/v2/conversations/{conversationId}": {
		get: {
			...conversationRead,
			operationId: "getConversationV2",
			requestParams: {
				...conversationRead.requestParams,
				header: z.object({
					"x-platform-conversation-archive": z.literal("1").optional(),
					[NATIVE_INVOCATION_HEADER]: z.literal("1").optional(),
					[WORKSPACE_CHECKPOINT_EVENTS_HEADER]: z.literal("1").optional(),
				}),
				query: z.strictObject({
					beforeCursor: OpaqueCursorV1Schema.optional(),
				}),
			},
			responses: {
				...conversationRead.responses,
				"200": {
					description:
						"Conversation messages and a bounded mixed-version event window",
					content: {
						"application/json": {
							schema: ConversationDetailProjectionV2Schema,
						},
					},
				},
			},
		},
	},
	"/api/v2/conversations/{conversationId}/executions/{executionId}/archive-recovery":
		{
			get: {
				...executionRead,
				security: personalConversationSecurity,
				operationId: "readOriginalTurnArchiveFailureV1",
				responses: {
					...executionRead.responses,
					"200": {
						description:
							"Current failed archive reference for an authorized original execution",
						content: {
							"application/json": {
								schema: ConversationArchiveRecoveryRequestV1Schema,
							},
						},
					},
				},
			},
			post: {
				...executionRead,
				security: personalConversationSecurity,
				operationId: "requestOriginalTurnArchiveRecoveryV1",
				requestParams: {
					...executionRead.requestParams,
					header: z.object({ "Idempotency-Key": IdempotencyKeyV1Schema }),
				},
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: ConversationArchiveRecoveryRequestV1Schema,
						},
					},
				},
				responses: {
					"202": {
						description:
							"Durable control intent for the original failed archive",
						content: {
							"application/json": {
								schema: ConversationArchiveRecoveryReceiptV1Schema,
							},
						},
					},
					"400": executionRead.responses["400"],
					"401": executionRead.responses["401"],
					"403": executionRead.responses["403"],
					"404": executionRead.responses["404"],
					"409": {
						...executionRead.responses["400"],
						description:
							"Failed archive reference changed or a control intent already exists",
					},
					"503": executionRead.responses["503"],
				},
			},
		},
	"/api/v2/conversations/{conversationId}/executions/{executionId}": {
		get: {
			...executionRead,
			operationId: "getExecutionDetailV2",
			requestParams: {
				...executionRead.requestParams,
				header: z.object({
					"x-platform-conversation-archive": z.literal("1").optional(),
					[NATIVE_INVOCATION_HEADER]: z.literal("1").optional(),
					[SKILL_EVIDENCE_HEADER]: z.literal("1").optional(),
					[WORKSPACE_CHECKPOINT_EVENTS_HEADER]: z.literal("1").optional(),
				}),
			},
			responses: {
				...executionRead.responses,
				"200": {
					description:
						"Execution detail with original structured operation facts and event history",
					content: {
						"application/json": { schema: ExecutionDetailProjectionV2Schema },
					},
				},
			},
		},
	},
	"/api/v2/conversations/{conversationId}/events": {
		get: {
			...streamRead,
			operationId: "streamConversationEventsV2",
			requestParams: {
				...streamRead.requestParams,
				header: streamRead.requestParams.header.extend({
					"x-platform-conversation-archive": z.literal("1").optional(),
					[WORKSPACE_CHECKPOINT_EVENTS_HEADER]: z.literal("1").optional(),
				}),
			},
			responses: {
				...streamRead.responses,
				"404": conversationRead.responses["404"],
				"200": {
					description:
						"Original V1 events, V2 operation facts and bounded V1 controls",
					content: {
						"text/event-stream": { schema: ConversationSseMessageV2Schema },
					},
				},
			},
		},
	},
} as const;

export const pilotOperationSseSchemasV2 = {
	...pilotSseSchemasV1,
	RuntimeConnectionAssociationV1: RuntimeConnectionAssociationV1Schema,
	RuntimeOperationFailureV2: RuntimeOperationFailureV2Schema,
	RuntimeOperationFactV2: RuntimeOperationFactV2Schema,
	ExecutionOperationEventV2: ExecutionOperationEventV2Schema,
	BrowserHandoffEventV2: BrowserHandoffEventV2Schema,
	BrowserSideEffectEventV2: BrowserSideEffectEventV2Schema,
	ModelSelectionFallbackEventV2: ModelSelectionFallbackEventV2Schema,
	ResultFileEventV2: ResultFileEventV2Schema,
	PersistedConversationEventV2: PersistedConversationEventV2Schema,
	ReasoningDeltaEventV2: ReasoningDeltaEventV2Schema,
	TaskStatusEventV1: TaskStatusEventV1Schema,
	ConversationSseMessageV2: ConversationSseMessageV2Schema,
};

export const pilotOperationSchemasV2 = {
	...pilotOperationSseSchemasV2,
	ExecutionFailureCategoryV1: ExecutionFailureCategoryV1Schema,
	ExecutionFailureProjectionV1: ExecutionFailureProjectionV1Schema,
	ConversationEventWindowV1: ConversationEventWindowV1Schema,
	ConversationDetailProjectionV2: ConversationDetailProjectionV2Schema,
	QueuedMessageStateV2: QueuedMessageStateV2Schema,
	ExecutionDetailProjectionV2: ExecutionDetailProjectionV2Schema,
};

export type ExecutionOperationEventV2 = z.infer<
	typeof ExecutionOperationEventV2Schema
>;
export type BrowserHandoffEventV2 = z.infer<typeof BrowserHandoffEventV2Schema>;
export type BrowserSideEffectEventV2 = z.infer<
	typeof BrowserSideEffectEventV2Schema
>;
export type ModelSelectionFallbackEventV2 = z.infer<
	typeof ModelSelectionFallbackEventV2Schema
>;
export type ResultFileEventV2 = z.infer<typeof ResultFileEventV2Schema>;
export type PersistedConversationEventV2 = z.infer<
	typeof PersistedConversationEventV2Schema
>;
export type ReasoningDeltaEventV2 = z.infer<typeof ReasoningDeltaEventV2Schema>;
export type ConversationSseMessageV2 = z.infer<
	typeof ConversationSseMessageV2Schema
>;
export type ConversationEventWindowV1 = z.infer<
	typeof ConversationEventWindowV1Schema
>;
export type MessageProjectionV2 = z.infer<typeof MessageProjectionV2Schema>;
