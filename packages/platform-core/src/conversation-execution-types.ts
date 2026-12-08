import type { ConversationMetadataRecoveryV1 } from "./conversation-dispatch.js";
import type { PersistedConversationEventV1 } from "./conversation-events.js";
import type { ConversationOperationFactV2 } from "./conversation-operation-facts.js";
import type { PersonalApiTaskAdmissionAuthorityV1 } from "./personal-api-task-authorization.js";
import type { SessionSandboxBindingV1 } from "./session-sandbox.js";
import {
	type CurrentTaskApplicationV1,
	type CurrentTaskUserV1,
	isTaskApiChannelV1,
	parseCurrentTaskApplicationV1,
	parseCurrentTaskUserV1,
	parseTaskAuthorizationBoundaryV1,
	type TaskAuthorizationBoundaryV1,
	type TaskPrincipalV1,
} from "./task-authorization.js";

export type ConversationExecutionSourceV1 =
	| "web"
	| "wecom"
	| "platform-api"
	| "eval";

export function isBoundWecomChannelV1(channelId: string): boolean {
	return (
		(channelId.startsWith("wecom_bot:") &&
			channelId.length > "wecom_bot:".length) ||
		(channelId.startsWith("wecom_app:") &&
			channelId.length > "wecom_app:".length)
	);
}

/** The channel comes from the server authorization port, never the command. */
export function conversationExecutionSourceV1(
	channelId: string,
): ConversationExecutionSourceV1 {
	if (channelId === "web") return "web";
	if (channelId === "wecom" || isBoundWecomChannelV1(channelId)) return "wecom";
	if (
		channelId === "api" ||
		channelId === "api:user" ||
		channelId === "api:application"
	)
		return "platform-api";
	if (channelId === "eval") return "eval";
	throw new TypeError("Execution source cannot be confirmed");
}

/** Personal API tasks use the authenticated user's Relay Key. */
export function conversationExecutionUsesPersonalRelayKeyV1(
	source: ConversationExecutionSourceV1,
	channelId: string,
	principal: TaskPrincipalV1,
): boolean {
	return (
		source === "web" ||
		source === "wecom" ||
		(source === "platform-api" &&
			principal.kind === "user" &&
			isTaskApiChannelV1(channelId, principal))
	);
}

/** Current Agent access is protected by its locked revision in the Store. */
export function conversationExecutionKeySubjectV1(
	authority: ConversationExecutionAuthorityV1,
	sourceKind: "standard" | "custom" | null | undefined,
	currentPrincipal: CurrentTaskUserV1 | CurrentTaskApplicationV1,
): {
	readonly executionSource: ConversationExecutionSourceV1;
	readonly purpose: "personal" | "agent-default";
	readonly subjectId: string;
} | null {
	if (sourceKind === "custom") return null;
	if (sourceKind !== "standard")
		throw new TypeError("Execution source cannot be confirmed");
	let boundary: TaskAuthorizationBoundaryV1;
	try {
		boundary = parseTaskAuthorizationBoundaryV1(authority.taskBoundary);
	} catch {
		throw new TypeError("Execution Key authority cannot be confirmed");
	}
	if (
		boundary.principal.id !== authority.actorId ||
		boundary.agentId !== authority.agentId ||
		boundary.channelId !== authority.channelId ||
		boundary.agentAuthorizationRevision !== authority.authorizationRevision
	) {
		throw new TypeError("Execution Key authority cannot be confirmed");
	}
	if (boundary.principal.kind === "application") {
		const application = parseCurrentTaskApplicationV1(currentPrincipal);
		const grant = application.useGrant;
		if (
			application.applicationId !== boundary.principal.id ||
			application.status !== "active" ||
			application.authorizationRevision !== boundary.identityRevision ||
			!grant ||
			grant.revoked ||
			grant.agentId !== boundary.agentId ||
			boundary.accessSources.length !== 1 ||
			(boundary.accessSources[0]?.kind !== "api-use" &&
				boundary.accessSources[0]?.kind !== "eval-use") ||
			boundary.accessSources[0].useGrantRevision !== grant.authorizationRevision
		)
			return null;
		return {
			executionSource: boundary.channelId === "eval" ? "eval" : "platform-api",
			purpose: "agent-default",
			subjectId: boundary.agentId,
		};
	}
	const user = parseCurrentTaskUserV1(currentPrincipal);
	if (user.userId !== boundary.principal.id)
		throw new TypeError("Execution Key authority cannot be confirmed");
	if (
		user.accountStatus !== "active" ||
		user.authorizationRevision !== boundary.identityRevision ||
		!boundary.accessSources.some(
			(source) =>
				source.kind !== "organization" ||
				user.organizationIds.includes(source.organizationId),
		)
	) {
		return null;
	}
	if (
		isTaskApiChannelV1(boundary.channelId, boundary.principal) &&
		(boundary.accessSources.length !== 1 ||
			boundary.accessSources[0]?.kind !== "api-use")
	)
		return null;
	const executionSource = conversationExecutionSourceV1(boundary.channelId);
	return conversationExecutionUsesPersonalRelayKeyV1(
		executionSource,
		boundary.channelId,
		boundary.principal,
	)
		? { executionSource, purpose: "personal", subjectId: boundary.principal.id }
		: {
				executionSource,
				purpose: "agent-default",
				subjectId: boundary.agentId,
			};
}

export interface ConversationExecutionAuthorityV1 {
	readonly schemaVersion: 1;
	readonly actorId: string;
	readonly agentId: string;
	readonly channelId: string;
	readonly authorizationRevision: string;
	readonly supportsSupplementaryInstruction: boolean;
	/**
	 * 企微机器人及自建应用的入站合并窗口（工程 Spec §14.2.4），由服务端渠道授权设置。
	 */
	readonly attachmentMergeWindow?: true;
	readonly taskBoundary?: TaskAuthorizationBoundaryV1;
	/** Transient server authority; never part of the accepted durable boundary. */
	readonly personalApiAdmissionAuthority?: PersonalApiTaskAdmissionAuthorityV1;
}

/** #4585：附件消息初始批次的 Hermes 等待窗口。 */
export const conversationAttachmentMergeWindowMsV1 = 800;
/** #3374：一个 Execution 经合并最多带的附件数；超出时新消息不再并入。 */
export const conversationAttachmentMergeMaxCountV1 = 10;

export interface ConversationExecutionAuthorizationPortV1 {
	authorize(
		input: {
			readonly schemaVersion: 1;
			readonly operation:
				| "conversation.read"
				| "conversation.create"
				| "message"
				| "model.select"
				| "regenerate"
				| "stop"
				| "withdraw";
			readonly agentId?: string;
			readonly conversationId?: string;
		},
		options?: { readonly revalidateOriginalTurnArchive?: true },
	): Promise<
		| {
				readonly outcome: "allowed";
				readonly authority: ConversationExecutionAuthorityV1;
		  }
		| { readonly outcome: "denied" }
	>;
}

export interface CreateConversationCommandV1 {
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly traceParent?: string;
}

export interface ConversationMessageCommandV1 {
	readonly schemaVersion: 1;
	readonly command: "message";
	readonly conversationId: string;
	readonly text: string;
	readonly attachments?: readonly string[];
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly traceParent?: string;
	/**
	 * 渠道回复时限给出的排队期限上限（RFC 3339，工程 Spec §12.5）。只由服务端渠道入口设置，
	 * 例如企微取回复有效期结束前 30 秒；HTTP 请求不能提交它，也不进入幂等摘要。
	 */
	readonly queueDeadlineLimit?: string;
	/** Trusted channel policy for this admission; omitted by Web/API callers. */
	readonly interactionMode?: "interrupt" | "steer" | "queue";
}

/** Web 发送者撤回自己仍在排队的消息（工程 Spec §12.5）；企微不提供撤回入口。 */
export interface ConversationWithdrawCommandV1 {
	readonly schemaVersion: 1;
	readonly command: "withdraw";
	readonly conversationId: string;
	readonly targetExecutionId: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly traceParent?: string;
}

export interface ConversationRegenerateCommandV1 {
	readonly schemaVersion: 1;
	readonly command: "regenerate";
	readonly conversationId: string;
	readonly sourceMessageId: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly traceParent?: string;
}

export interface ConversationStopCommandV1 {
	readonly schemaVersion: 1;
	readonly command: "stop";
	readonly conversationId: string;
	readonly targetExecutionId: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly traceParent?: string;
}

export interface ConversationModelSelectionCommandV1 {
	readonly schemaVersion: 1;
	readonly command: "model.select";
	readonly conversationId: string;
	readonly modelOptionId: string;
	readonly reasoningLevel: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly traceParent?: string;
}

export interface ConversationStateQueryV1 {
	readonly schemaVersion: 1;
	readonly conversationId: string;
}

export interface ConversationMetadataRecoveryQueryV1
	extends ConversationStateQueryV1 {
	readonly executionId?: string;
}

export interface ConversationArchiveRecoveryQueryV1
	extends ConversationStateQueryV1 {
	readonly executionId: string;
	readonly purpose: {
		readonly schemaVersion: 1;
		readonly kind: "original-turn-archive";
		readonly failureRef: string;
		readonly failureRevision: number;
		readonly idempotencyKey: string;
	};
}

export interface ConversationArchiveRecoveryResultV1 {
	readonly outcome:
		| "scheduled"
		| "coalesced"
		| "not_applicable"
		| "denied"
		| "conflict";
	readonly recoveryRef?: string;
}

export interface ConversationMetadataRecoveryResultV1 {
	readonly outcome: "scheduled" | "coalesced" | "not_applicable" | "denied";
}

export interface ConversationMetadataRecoveryStateV1 {
	readonly conversation: ConversationExecutionConversationStateV1 | undefined;
	readonly candidates: readonly {
		readonly execution: {
			readonly executionId: string;
			readonly conversationId: string;
			readonly agentId: string;
			readonly actorId: string;
			readonly channelId: string;
			readonly turnId: string;
			readonly sessionGeneration: number;
			readonly deliveryFence: number;
			readonly runtimeCursor: string | null;
			readonly authorizationRevision: string;
			readonly status: string;
		};
		readonly originalOutboxes: readonly {
			readonly itemId: string;
			readonly operation: string;
			readonly status: string;
			readonly payload: unknown;
		}[];
		readonly boundary: unknown;
		readonly latestToolFacts: readonly ConversationOperationFactV2[];
	}[];
}

export interface ConversationMetadataRecoveryWritePlanV1 {
	readonly result: ConversationMetadataRecoveryResultV1;
	readonly updates: readonly {
		readonly itemId: string;
		readonly metadataRecovery: ConversationMetadataRecoveryV1;
	}[];
}

export interface ConversationModelConfigurationV1 {
	readonly configurationRevision: number;
	readonly options: readonly {
		readonly optionId: string;
		readonly reasoningLevels: readonly string[];
	}[];
	readonly defaultOptionId: string;
	readonly defaultReasoningLevel: string;
	/**
	 * 会话当前所选选项在不晚于本修订、且包含它的最新已应用修订中的模型（G-07）。
	 * 该选项已被删除时仍可读，只用于回退事件记录请求模型的显示名；读不到时缺省。
	 */
	readonly selectedOption?: {
		readonly optionId: string;
		readonly modelId: string;
		readonly displayName?: string | null;
	};
}

export interface ConversationExecutionConversationStateV1 {
	readonly sandbox?: SessionSandboxBindingV1;
	/** Required with a persisted Sandbox binding; independent of Conversation task status. */
	readonly sandboxReady?: boolean;
	/** 空闲回收后等待新消息恢复（#2239）；只在未就绪时出现，表示可受理消息以触发恢复。 */
	readonly sandboxResumable?: true;
	/** Persisted C/E identity; legacy non-API user states may omit it. */
	readonly principal?: TaskPrincipalV1;
	readonly isolationPending?: true;
	readonly schemaVersion: 1;
	readonly conversationId: string;
	readonly agentId: string;
	readonly actorId: string;
	readonly channelId: string;
	readonly status: "ready" | "active" | "unavailable";
	readonly sessionGeneration: number;
	readonly hostSessionRef: string | null;
	readonly authorizationRevision: string;
	readonly lastConversationCursor: number;
	readonly selectedModelOptionId: string | null;
	readonly selectedReasoningLevel: string | null;
	readonly createdAt: Date;
	readonly updatedAt: Date;
}

export interface ConversationModelSelectionFallbackV1 {
	readonly previousModelOptionId: string;
	readonly previousReasoningLevel: string;
	readonly modelConfigurationRevision: number;
	readonly modelOptionId: string;
	readonly reasoningLevel: string;
}

export interface ConversationExecutionStateV1 {
	readonly conversation: ConversationExecutionConversationStateV1 | undefined;
	readonly modelConfiguration: ConversationModelConfigurationV1 | undefined;
	readonly sourceMessage:
		| {
				readonly messageId: string;
				readonly conversationId: string;
				readonly actorId: string;
				readonly role: "user";
		  }
		| undefined;
	readonly targetExecution:
		| {
				readonly executionId: string;
				readonly conversationId: string;
				readonly actorId: string;
				readonly principal?: TaskPrincipalV1;
				readonly sessionGeneration: number;
				readonly modelConfigurationRevision: number | null;
				readonly modelOptionId: string | null;
				readonly reasoningLevel: string | null;
				readonly status:
					| "submitted"
					| "processing"
					| "unknown"
					| "completed"
					| "failed"
					| "cancelled";
		  }
		| undefined;
	readonly existingStop:
		| {
				readonly executionId: string;
				readonly stopRequestId: string;
				readonly status: "submitted" | "completed";
		  }
		| undefined;
	readonly activeExecution:
		| {
				readonly executionId: string;
				readonly conversationId: string;
				readonly actorId: string;
				readonly principal?: TaskPrincipalV1;
				readonly turnId: string;
				readonly sessionGeneration: number;
				readonly modelConfigurationRevision: number | null;
				readonly modelOptionId: string | null;
				readonly reasoningLevel: string | null;
				readonly lastEventSequence: number;
				readonly stopPending: boolean;
				readonly status: "submitted" | "processing" | "unknown";
				/**
				 * #3374：Store 在 Conversation 锁内按 Platform DB 判定的合并窗口：Turn outbox 从未被认领、
				 * 窗口未到期，且已绑定的消息都只含附件。只有窗口打开时出现，给出已绑定的附件数。
				 */
				readonly attachmentMerge?: {
					readonly attachmentCount: number;
					readonly boundary?: "queue" | "close";
					readonly hasText?: true;
				};
		  }
		| undefined;
	/**
	 * 本 Conversation 的排队（等待中的 Execution，工程 Spec §12.5）。`agent` 只在会话被占用、
	 * 需要判定排队时于 Agent 等待顺序锁内读取：Agent 全部等待数与已分配的最大等待顺序。
	 */
	readonly queue?: {
		readonly waitingCount: number;
		readonly agent?: {
			readonly waitingCount: number;
			readonly lastWaitOrder: number;
		};
	};
}

export interface ConversationWithdrawStateV1 {
	readonly conversation: ConversationExecutionConversationStateV1 | undefined;
	readonly target:
		| {
				readonly executionId: string;
				readonly conversationId: string;
				readonly actorId: string;
				readonly status: ConversationTaskExecutionStatusV1;
				/** 该 Execution 是否经排队受理（持久等待顺序存在）。 */
				readonly queued: boolean;
		  }
		| undefined;
}

export type ConversationTaskExecutionStatusV1 =
	| "waiting"
	| "submitted"
	| "processing"
	| "unknown"
	| "completed"
	| "failed"
	| "cancelled";

export interface ConversationWithdrawResultV1 {
	readonly schemaVersion: 1;
	readonly status: "withdrawn" | "already_started" | "already_finished";
	readonly executionId: string;
}

export type ConversationWithdrawDecisionV1 =
	| {
			readonly outcome: "accepted" | "replayed";
			readonly result: ConversationWithdrawResultV1;
	  }
	| { readonly outcome: "denied" }
	| { readonly outcome: "conflict"; readonly reason: "idempotency_conflict" };

export interface ConversationWithdrawPlanV1 {
	readonly schemaVersion: 1;
	readonly result: ConversationWithdrawResultV1;
	readonly idempotency: {
		readonly scopeType: "conversation";
		readonly scopeId: string;
		readonly actorId: string;
		readonly commandType: "withdraw";
		readonly key: string;
		readonly requestDigest: string;
	};
}

export interface ConversationCreatedResultV1 {
	readonly schemaVersion: 1;
	readonly conversationId: string;
	readonly agentId: string;
	readonly status: "ready";
}

export interface ConversationCommandResultV1 {
	readonly schemaVersion: 1;
	readonly status: "submitted";
	readonly messageId: string | null;
	readonly executionId: string;
	/** 受理为排队消息时的入队位次（第 N 位）；之后的位次从持久等待顺序派生。 */
	readonly queuePosition?: number;
}

export interface ConversationStopResultV1 {
	readonly schemaVersion: 1;
	readonly status: "submitted" | "already_finished";
	readonly executionId: string;
}

export interface ConversationModelSelectionResultV1 {
	readonly schemaVersion: 1;
	readonly conversationId: string;
}

export interface ConversationStateResultV1 {
	readonly schemaVersion: 1;
	readonly conversation: ConversationExecutionConversationStateV1;
	readonly modelSelectionFallback: ConversationModelSelectionFallbackV1 | null;
}

export type CreateConversationDecisionV1 =
	| {
			readonly outcome: "accepted" | "replayed";
			readonly result: ConversationCreatedResultV1;
	  }
	| { readonly outcome: "denied" }
	| { readonly outcome: "conflict"; readonly reason: "idempotency_conflict" };

export type ConversationCommandDecisionV1 =
	| {
			readonly outcome: "accepted" | "replayed";
			readonly result: ConversationCommandResultV1;
	  }
	/** 排队已满等原因不能接收；`queuedCount` 为本会话当前排队条数（§12.5）。 */
	| { readonly outcome: "busy"; readonly queuedCount?: number }
	/** The Web Conversation's own Session Sandbox is still preparing (#1534). */
	| { readonly outcome: "starting" }
	| { readonly outcome: "denied" }
	| { readonly outcome: "conflict"; readonly reason: "idempotency_conflict" };

export type ConversationStopDecisionV1 =
	| {
			readonly outcome: "accepted" | "replayed";
			readonly result: ConversationStopResultV1;
	  }
	| { readonly outcome: "unsupported" }
	| { readonly outcome: "denied" }
	| { readonly outcome: "conflict"; readonly reason: "idempotency_conflict" };

export type ConversationModelSelectionDecisionV1 =
	| {
			readonly outcome: "accepted" | "replayed";
			readonly result: ConversationModelSelectionResultV1;
	  }
	| { readonly outcome: "denied" }
	| { readonly outcome: "conflict"; readonly reason: "idempotency_conflict" };

export type ConversationStateDecisionV1 =
	| { readonly outcome: "found"; readonly result: ConversationStateResultV1 }
	| { readonly outcome: "denied" };

export interface CreateConversationWritePlanV1 {
	readonly schemaVersion: 1;
	readonly sandbox: SessionSandboxBindingV1;
	readonly conversation: ConversationExecutionConversationStateV1;
	readonly result: ConversationCreatedResultV1;
	readonly idempotency: {
		readonly scopeType: "agent";
		readonly scopeId: string;
		readonly actorId: string;
		readonly channelId: string;
		readonly commandType: "conversation.create";
		readonly key: string;
		readonly requestDigest: string;
	};
}

export interface ConversationMessageWritePlanV1 {
	readonly schemaVersion: 1;
	/**
	 * `merge`（#3374/#4585）：消息作为新 Message 绑定到合并窗口内尚未认领的 Execution，
	 * 组成同一个初始 Turn；不新建 Execution 或 outbox。
	 */
	readonly kind: "initial" | "supplement" | "merge" | "queued";
	/**
	 * #3374/#4585：消息合并窗口的变化。`open` 用于初始消息；`extend` 用于窗口内的每条
	 * 后续消息，Store 按 Hermes 的文本或附件等待时长重新计时。`close` 仅保留用于旧计划回放。
	 */
	readonly attachmentWindow?: "open" | "close" | "extend";
	readonly conversation: ConversationExecutionConversationStateV1;
	readonly message: {
		readonly messageId: string;
		readonly conversationId: string;
		readonly actorId: string;
		readonly text: string;
		readonly executionId: string;
		readonly status: "submitted";
		readonly createdAt: Date;
	};
	readonly execution?: {
		readonly executionId: string;
		readonly conversationId: string;
		readonly agentId: string;
		readonly actorId: string;
		readonly channelId: string;
		readonly turnId: string;
		/** `waiting` 只用于排队消息，并且必须带等待顺序与期限。 */
		readonly status: "submitted" | "waiting";
		readonly sessionGeneration: number;
		readonly deliveryFence: number;
		readonly authorizationRevision: string;
		readonly modelConfigurationRevision: number | null;
		readonly modelOptionId: string | null;
		readonly reasoningLevel: string | null;
		readonly createdAt: Date;
		readonly taskWaitOrder?: number;
		readonly taskWaitDeadline?: Date;
	};
	/** 排队消息入队时写入的平台来源 `task.status: waiting` 事件（§12.5）。 */
	readonly statusEvent?: {
		readonly eventId: string;
		readonly sequence: 1;
		readonly conversationCursor: number;
		readonly event: {
			readonly type: "task.status";
			readonly status: "waiting";
		};
	};
	/** Interrupt admission persists the old execution's stop intent in the same transaction. */
	readonly stopIntent?: ConversationStopWritePlanV1;
	readonly outboxIntent: {
		readonly operation:
			| "conversation.turn.submit.v1"
			| "conversation.turn.supplement.v1";
		readonly conversationId: string;
		readonly executionId: string;
		readonly messageId: string;
		readonly turnId: string;
		readonly sessionGeneration: number;
		readonly modelConfigurationRevision: number | null;
		readonly modelOptionId: string | null;
		readonly reasoningLevel: string | null;
		readonly traceId: string;
		readonly requestId: string;
		readonly traceParent?: string;
		readonly occurredAt: Date;
	};
	readonly auditEvent: {
		readonly action:
			| "conversation.message.accepted"
			| "conversation.message.supplemented"
			| "conversation.message.queued";
		readonly actorId: string;
		readonly agentId: string;
		readonly conversationId: string;
		readonly executionId: string;
		readonly traceId: string;
		readonly requestId: string;
		readonly occurredAt: Date;
	};
	readonly modelSelectionFallback: ConversationModelSelectionFallbackWriteV1 | null;
	readonly result: ConversationCommandResultV1;
	readonly idempotency: {
		readonly scopeType: "conversation";
		readonly scopeId: string;
		readonly actorId: string;
		readonly commandType: "message";
		readonly key: string;
		readonly requestDigest: string;
	};
}

export interface ConversationRegenerationWritePlanV1 {
	readonly schemaVersion: 1;
	readonly kind: "regenerate";
	readonly conversation: ConversationExecutionConversationStateV1;
	readonly execution: {
		readonly executionId: string;
		readonly conversationId: string;
		readonly agentId: string;
		readonly actorId: string;
		readonly channelId: string;
		readonly turnId: string;
		readonly status: "submitted";
		readonly sessionGeneration: number;
		readonly deliveryFence: number;
		readonly authorizationRevision: string;
		readonly modelConfigurationRevision: number | null;
		readonly modelOptionId: string | null;
		readonly reasoningLevel: string | null;
		readonly createdAt: Date;
	};
	readonly outboxIntent: {
		readonly operation: "conversation.turn.regenerate.v1";
		readonly conversationId: string;
		readonly executionId: string;
		readonly messageId: string;
		readonly turnId: string;
		readonly sessionGeneration: number;
		readonly modelConfigurationRevision: number | null;
		readonly modelOptionId: string | null;
		readonly reasoningLevel: string | null;
		readonly traceId: string;
		readonly requestId: string;
		readonly traceParent?: string;
		readonly occurredAt: Date;
	};
	readonly auditEvent: {
		readonly action: "conversation.regeneration.accepted";
		readonly actorId: string;
		readonly agentId: string;
		readonly conversationId: string;
		readonly executionId: string;
		readonly traceId: string;
		readonly requestId: string;
		readonly occurredAt: Date;
	};
	readonly modelSelectionFallback: ConversationModelSelectionFallbackWriteV1 | null;
	readonly result: ConversationCommandResultV1;
	readonly idempotency: {
		readonly scopeType: "conversation";
		readonly scopeId: string;
		readonly actorId: string;
		readonly commandType: "regenerate";
		readonly key: string;
		readonly requestDigest: string;
	};
}

export interface ConversationStopWritePlanV1 {
	readonly schemaVersion: 1;
	readonly targetExecution: {
		readonly executionId: string;
		readonly conversationId: string;
		readonly actorId: string;
	};
	readonly stopRequestId: string;
	readonly confirmationDeadline: Date;
	readonly outboxIntent: {
		readonly operation: "conversation.turn.stop.v1";
		readonly conversationId: string;
		readonly executionId: string;
		readonly sessionGeneration: number;
		readonly stopRequestId: string;
		readonly traceId: string;
		readonly requestId: string;
		readonly traceParent?: string;
		readonly occurredAt: Date;
	};
	readonly auditEvent: {
		readonly action: "conversation.stop.accepted";
		readonly actorId: string;
		readonly agentId: string;
		readonly conversationId: string;
		readonly executionId: string;
		readonly traceId: string;
		readonly requestId: string;
		readonly occurredAt: Date;
	};
	readonly result: ConversationStopResultV1;
	readonly idempotency: {
		readonly scopeType: "conversation";
		readonly scopeId: string;
		readonly actorId: string;
		readonly commandType: "stop";
		readonly key: string;
		readonly requestDigest: string;
	};
}

export interface ConversationModelSelectionWritePlanV1 {
	readonly schemaVersion: 1;
	readonly conversation: ConversationExecutionConversationStateV1;
	readonly auditEvent: {
		readonly action: "conversation.model_selection.updated";
		readonly actorId: string;
		readonly agentId: string;
		readonly conversationId: string;
		readonly traceId: string;
		readonly requestId: string;
		readonly occurredAt: Date;
		readonly modelConfigurationRevision: number;
		readonly modelOptionId: string;
		readonly reasoningLevel: string;
	};
	readonly result: ConversationModelSelectionResultV1;
	readonly idempotency: {
		readonly scopeType: "conversation";
		readonly scopeId: string;
		readonly actorId: string;
		readonly commandType: "model.select";
		readonly key: string;
		readonly requestDigest: string;
	};
}

export interface ConversationModelSelectionFallbackWriteV1
	extends ConversationModelSelectionFallbackV1 {
	readonly timelineEvent: PersistedConversationEventV1 & {
		readonly event: {
			readonly type: "model.selection.fell_back";
			readonly modelOptionId: string;
			readonly reasoningLevel: string;
			readonly reason: "selection_unavailable";
			/** 会话原所选选项；与 previousModelOptionId 相同（G-07）。 */
			readonly requestedModelOptionId: string;
			/** 受理时原选项的显示名；读不到时为 null，界面改用中性文案（G-07）。 */
			readonly requestedModelDisplayName: string | null;
		};
	};
	readonly auditEvent: {
		readonly action: "conversation.model_selection.fell_back";
		readonly executionId: string;
		readonly actorId: string;
		readonly agentId: string;
		readonly conversationId: string;
		readonly traceId: string;
		readonly requestId: string;
		readonly occurredAt: Date;
	};
}

export const conversationTitleRenamedActionV1 = "conversation.title.renamed";

export interface ConversationTitleRenameCommandV1 {
	readonly schemaVersion: 1;
	readonly conversationId: string;
	readonly title: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
}

export type ConversationTitleRenameDecisionV1 =
	| "accepted"
	| "replayed"
	| "conflict"
	| "denied";

export interface ConversationExecutionTransactionPortV1 {
	executeTitleRename?(request: {
		readonly command: ConversationTitleRenameCommandV1;
		readonly authority: ConversationExecutionAuthorityV1;
		readonly requestDigest: string;
		readonly action: typeof conversationTitleRenamedActionV1;
		readonly occurredAt: Date;
	}): Promise<ConversationTitleRenameDecisionV1>;
	requestArchiveRecovery?(
		request: {
			readonly query: ConversationArchiveRecoveryQueryV1;
			readonly authority: ConversationExecutionAuthorityV1;
		},
		revalidateRead: () => Promise<ConversationExecutionAuthorityV1 | undefined>,
	): Promise<ConversationArchiveRecoveryResultV1>;
	requestMetadataRecovery(
		request: {
			readonly query: ConversationMetadataRecoveryQueryV1;
			readonly authority: ConversationExecutionAuthorityV1;
		},
		decide: (
			state: ConversationMetadataRecoveryStateV1,
		) => ConversationMetadataRecoveryWritePlanV1,
	): Promise<ConversationMetadataRecoveryResultV1>;
	/**
	 * Existing Conversation commands validate the persisted authority binding
	 * before replay, then inspect active execution only after a replay miss.
	 */
	createConversation(
		request: {
			readonly command: CreateConversationCommandV1;
			readonly authority: ConversationExecutionAuthorityV1;
			readonly requestDigest: string;
		},
		decide: (
			sandbox?: SessionSandboxBindingV1,
		) => CreateConversationWritePlanV1,
	): Promise<CreateConversationDecisionV1>;
	readConversation(
		request: {
			readonly query: ConversationStateQueryV1;
			readonly authority: ConversationExecutionAuthorityV1;
		},
		project: (
			state: ConversationExecutionStateV1,
		) => ConversationStateDecisionV1,
	): Promise<ConversationStateDecisionV1>;
	executeMessage(
		request: {
			readonly command: ConversationMessageCommandV1;
			readonly maximumWaitingTasksPerAgent?: number;
			readonly authority: ConversationExecutionAuthorityV1;
			readonly requestDigest: string;
		},
		decide: (
			state: ConversationExecutionStateV1,
		) =>
			| ConversationMessageWritePlanV1
			| Extract<
					ConversationCommandDecisionV1,
					{ outcome: "busy" | "starting" | "denied" }
			  >,
	): Promise<ConversationCommandDecisionV1>;
	executeModelSelection(
		request: {
			readonly command: ConversationModelSelectionCommandV1;
			readonly authority: ConversationExecutionAuthorityV1;
			readonly requestDigest: string;
		},
		decide: (
			state: ConversationExecutionStateV1,
		) => ConversationModelSelectionWritePlanV1 | { readonly outcome: "denied" },
	): Promise<ConversationModelSelectionDecisionV1>;
	executeRegeneration(
		request: {
			readonly command: ConversationRegenerateCommandV1;
			readonly authority: ConversationExecutionAuthorityV1;
			readonly requestDigest: string;
		},
		decide: (
			state: ConversationExecutionStateV1,
		) =>
			| ConversationRegenerationWritePlanV1
			| Extract<
					ConversationCommandDecisionV1,
					{ outcome: "busy" | "starting" | "denied" }
			  >,
	): Promise<ConversationCommandDecisionV1>;
	executeStop(
		request: {
			readonly command: ConversationStopCommandV1;
			readonly authority: ConversationExecutionAuthorityV1;
			readonly requestDigest: string;
		},
		decide: (
			state: ConversationExecutionStateV1,
		) =>
			| ConversationStopWritePlanV1
			| Extract<
					ConversationStopDecisionV1,
					{ outcome: "accepted" | "replayed" | "denied" }
			  >,
	): Promise<ConversationStopDecisionV1>;
	/**
	 * #3373：新消息到达时 Conversation 被受理不明的 Execution 占用，立即唤醒该 Execution 的
	 * 恢复工作项，让 Worker 先按 Host 的真实状态核实一次。只调整已排定恢复的可认领时间，
	 * 不释放占用，也不改变 Execution 状态；Execution 已不是 unknown 时不做任何事。
	 */
	wakeUnknownExecutionRecovery?(input: {
		readonly conversationId: string;
		readonly executionId: string;
	}): Promise<void>;
	/** 撤回排队消息；与认领、到期和撤权在同一 Conversation 锁与原 outbox 锁内互斥。 */
	executeWithdrawal?(
		request: {
			readonly command: ConversationWithdrawCommandV1;
			readonly authority: ConversationExecutionAuthorityV1;
			readonly requestDigest: string;
		},
		decide: (
			state: ConversationWithdrawStateV1,
		) => ConversationWithdrawPlanV1 | { readonly outcome: "denied" },
	): Promise<ConversationWithdrawDecisionV1>;
}

export interface ConversationExecutionUseCaseV1 {
	renameTitle(
		command: ConversationTitleRenameCommandV1,
	): Promise<ConversationTitleRenameDecisionV1>;
	requestMetadataRecovery(
		query:
			| ConversationMetadataRecoveryQueryV1
			| ConversationArchiveRecoveryQueryV1,
	): Promise<
		ConversationMetadataRecoveryResultV1 | ConversationArchiveRecoveryResultV1
	>;
	readConversation(
		query: ConversationStateQueryV1,
	): Promise<ConversationStateDecisionV1>;
	createConversation(
		command: CreateConversationCommandV1,
	): Promise<CreateConversationDecisionV1>;
	accept(
		command: ConversationMessageCommandV1,
	): Promise<ConversationCommandDecisionV1>;
	selectModel(
		command: ConversationModelSelectionCommandV1,
	): Promise<ConversationModelSelectionDecisionV1>;
	regenerate(
		command: ConversationRegenerateCommandV1,
	): Promise<ConversationCommandDecisionV1>;
	stop(command: ConversationStopCommandV1): Promise<ConversationStopDecisionV1>;
	withdraw(
		command: ConversationWithdrawCommandV1,
	): Promise<ConversationWithdrawDecisionV1>;
}

export interface ConversationExecutionUseCaseDependenciesV1 {
	readonly authorization: ConversationExecutionAuthorizationPortV1;
	readonly transaction: ConversationExecutionTransactionPortV1;
}

export interface ConversationExecutionUseCaseOptionsV1 {
	readonly now?: () => Date;
	readonly newId?: () => string;
	/**
	 * 与任务 API 共用的 Agent 等待容量（`maximumWaitingTasksPerAgent`，§12.5）。缺省时只受
	 * 每会话 3 条的上限约束。
	 */
	readonly maximumWaitingTasksPerAgent?: number;
}

export class ConversationExecutionError extends Error {
	readonly code:
		| "invalid_input"
		| "unavailable"
		| "personal_relay_key_unavailable";

	constructor(
		code: "invalid_input" | "unavailable" | "personal_relay_key_unavailable",
		readonly sqlState?: "55P03",
	) {
		super(
			code === "personal_relay_key_unavailable"
				? "Personal Relay Key is unavailable"
				: code === "invalid_input"
					? "Invalid conversation command"
					: "Conversation persistence is unavailable",
		);
		this.name = "ConversationExecutionError";
		this.code = code;
	}
}
