import { setTimeout as delay } from "node:timers/promises";
import {
	BrowserCommandAcceptedProjectionV1Schema,
	BrowserCommandRequestV1Schema,
	CommandAcceptedProjectionV1Schema,
	ConversationArchiveRecoveryReceiptV1Schema,
	ConversationArchiveRecoveryRequestV1Schema,
	ConversationDetailProjectionV1Schema,
	ConversationDetailProjectionV2Schema,
	ConversationModelSelectionProjectionV1Schema,
	ConversationPageV1Schema,
	ConversationProjectionV1Schema,
	ConversationSseMessageV1Schema,
	ConversationSseMessageV2Schema,
	ConversationTitleV1Schema,
	CreateConversationRequestV1Schema,
	ExecutionDetailProjectionV1Schema,
	ExecutionDetailProjectionV2Schema,
	framePilotSseMessageV1,
	framePilotSseMessageV2,
	MessageCommandRequestV1Schema,
	MessageProjectionV1Schema,
	MessageProjectionV2Schema,
	ModelOptionProjectionV1Schema,
	ModelSelectionUpdateRequestV1Schema,
	NATIVE_INVOCATION_HEADER,
	NativeInvocationProjectionV1Schema,
	PersistedConversationEventV2Schema,
	ReasoningDeltaEventV2Schema,
	RecentPersonalConversationPageV2Schema,
	RegenerateCommandRequestV1Schema,
	resolvePilotReplaySelectorV1,
	SKILL_EVIDENCE_HEADER,
	StopCommandRequestV1Schema,
	TaskStatusEventV1Schema,
	WithdrawalAcceptedProjectionV1Schema,
	WithdrawCommandRequestV1Schema,
	WORKSPACE_CHECKPOINT_EVENTS_HEADER,
	WORKSPACE_RETENTION_HEADER,
	WorkspaceCheckpointEventV2Schema,
} from "@agent-infra/contracts/pilot";
import {
	projectIsolationEvidenceForPrincipalV1,
	type RuntimePersistedSafetyEvidenceV1,
} from "@agent-infra/contracts/runtime";
import {
	type ConversationExecutionAuthorityV1,
	type ConversationExecutionAuthorizationPortV1,
	ConversationExecutionError,
	type ConversationExecutionUseCaseV1,
	type ConversationStateResultV1,
	parseConversationOperationFactV2,
	parseConversationPersistedEventPayloadV1,
	parseTaskAuthorizationBoundaryV1,
	projectConversationExecutionV1,
	projectConversationMessagesV1,
	RecentPersonalConversationsError,
	type RecentPersonalConversationsUseCaseV1,
	type RuntimeSafetyEvidenceReadAuditV1,
	runtimeSafetyEvidenceReadAuditV1,
} from "@agent-infra/platform-core";
import type {
	ConversationExecutionDetailV1,
	ConversationQueryDetailV1,
	ConversationQueryEventV1,
	ConversationQueryPageV1,
	ConversationQueryProjectionV1,
	ConversationQueryReadOptionsV1,
	ConversationQueryScopeV1,
	ConversationReplayResultV1,
} from "@agent-infra/platform-store";
import {
	type ConversationEventWatcherV1,
	ConversationQueryError,
} from "@agent-infra/platform-store";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { SseResourceTracker } from "../sse-resource-tracker.js";
import {
	createConcurrencyLimit,
	listProjectionConcurrency,
} from "./bounded-concurrency.js";
import {
	HttpProtocolError,
	parseIdempotencyKey,
	parseJson,
	parsePageSearchParams,
	type RequestMetadata,
	requestMetadata,
} from "./common.js";
import type { FileRoutesDependenciesV1 } from "./file-routes.js";
import {
	type IdentityAdapter,
	type IdentityContext,
	resolveIdentity,
} from "./identity.js";

type AuthorizationInput =
	| {
			readonly schemaVersion: 1;
			readonly operation: "agent.read";
			readonly agentId?: string;
			readonly conversationId?: string;
	  }
	| Parameters<ConversationExecutionAuthorizationPortV1["authorize"]>[0]
	| {
			readonly schemaVersion: 1;
			readonly operation: "native-capability.invoke";
			readonly agentId?: string;
			readonly conversationId: string;
	  };

type AuthorizationDecision =
	| {
			readonly outcome: "allowed";
			readonly authority: ConversationExecutionAuthorityV1;
	  }
	| { readonly outcome: "denied" }
	| { readonly outcome: "unavailable" }
	| { readonly outcome: "revoked" };

export interface ConversationAuthorization {
	/**
	 * `channelId` 默认 `web`。只有执行期文件访问传入该执行的渠道（已由 Execution Grant 验签并与
	 * 持久 Conversation、Execution、任务授权记录核对，#3432）；浏览器请求不能选择渠道。
	 */
	authorize(
		identity: IdentityContext,
		input: AuthorizationInput,
		channelId?: string,
	): Promise<AuthorizationDecision>;
}

export interface ConversationQuery {
	getArchives?(
		scope: ConversationQueryScopeV1,
		conversationId: string,
		signal?: AbortSignal,
	): Promise<
		| readonly {
				executionId: string;
				archive:
					| import("@agent-infra/platform-core").ConversationArchiveProjectionV1
					| null;
		  }[]
		| undefined
	>;
	list(
		scope: ConversationQueryScopeV1,
		agentId: string,
		page: ConversationQueryPageV1,
	): Promise<{
		readonly items: readonly ConversationQueryProjectionV1[];
		readonly nextCursor: string | null;
	}>;
	/** An aborted signal cancels the read's database statements (#1732). */
	get(
		scope: ConversationQueryScopeV1,
		conversationId: string,
		signal?: AbortSignal,
		readOptions?: ConversationQueryReadOptionsV1,
	): Promise<ConversationQueryDetailV1 | undefined>;
	getProjection?(
		scope: ConversationQueryScopeV1,
		conversationId: string,
		signal?: AbortSignal,
	): Promise<ConversationQueryProjectionV1 | undefined>;
	getExecution(
		scope: ConversationQueryScopeV1,
		conversationId: string,
		executionId: string,
	): Promise<ConversationExecutionDetailV1 | undefined>;
	replay(
		scope: ConversationQueryScopeV1,
		conversationId: string,
		selector:
			| { readonly kind: "cursor" | "last-event-id"; readonly value: string }
			| undefined,
		signal?: AbortSignal,
	): Promise<ConversationReplayResultV1 | undefined>;
}

export interface ConversationRoutesDependencies {
	readonly recent?: RecentPersonalConversationsUseCaseV1;
	readonly files?: FileRoutesDependenciesV1;
	readonly identity: IdentityAdapter;
	readonly authorization: ConversationAuthorization;
	/** Current Runtime directory for model-capable conversations. */
	readonly modelSelection?: ConversationModelSelectionReaderV1;
	readonly commands: (
		identity: IdentityContext,
	) => Pick<
		ConversationExecutionUseCaseV1,
		| "accept"
		| "createConversation"
		| "readConversation"
		| "regenerate"
		| "selectModel"
		| "stop"
	> &
		Partial<
			Pick<
				ConversationExecutionUseCaseV1,
				"withdraw" | "renameTitle" | "requestMetadataRecovery"
			>
		>;
	/** Deployment-owned Browser command bridge; the API remains the identity authority. */
	readonly browserCommands?: ConversationBrowserCommandPortV1;
	readonly query: ConversationQuery;
	/**
	 * Spec §18.5.1: Worker-validated Runtime safety evidence of an Execution. Absent while the
	 * deployment has not enabled the reader; the route then answers like an invisible record.
	 */
	readonly runtimeEvidence?: {
		read(input: {
			readonly conversationId: string;
			readonly executionId: string;
			readonly evidenceId: string;
		}): Promise<RuntimePersistedSafetyEvidenceV1 | undefined>;
		/** Necessary persistent audit (§18.3); a failure means no 200 and no plain 404. */
		recordReadAudit(event: RuntimeSafetyEvidenceReadAuditV1): Promise<void>;
	};
	/** Idle reauthorization interval, 1–30,000 ms; default 1,000 ms. */
	readonly streamPollIntervalMs?: number;
	/** Commit wakeups for open streams (#1561); without it streams only poll. */
	readonly eventWake?: {
		watch(conversationId: string): ConversationEventWatcherV1;
	};
	/** Bound each authorization/replay read and SSE write, 1–30,000 ms; default 1,000 ms.
	 * Idle detection is bounded by poll + two reads (default 3 s).
	 * Terminal delivery adds at most two writes (default 2 s); stalls exclude event-loop starvation.
	 */
	readonly streamReadTimeoutMs?: number;
	/**
	 * Consecutive authorization checks or replay reads that may fail only
	 * transiently (timeout or dependency unavailable) before an open stream is
	 * closed, 0–100; default 10. While they fail the stream writes nothing (#1606).
	 */
	readonly streamTransientFailureLimit?: number;
	readonly sseResources?: SseResourceTracker;
}

export type ConversationBrowserCommandRequestV1 = ReturnType<
	typeof BrowserCommandRequestV1Schema.parse
>;

export type ConversationBrowserCommandDecisionV1 =
	| {
			readonly outcome: "accepted" | "replayed" | "unknown";
			readonly conversationId: string;
			readonly executionId: string;
			readonly handoffId?: string;
			readonly confirmationId?: string;
	  }
	| {
			readonly outcome: "denied" | "conflict" | "stale" | "unavailable";
			readonly conversationId: string;
			readonly executionId?: string;
	  };

export interface ConversationBrowserCommandPortV1 {
	invoke(input: {
		identity: IdentityContext;
		conversationId: string;
		command: ConversationBrowserCommandRequestV1;
		idempotencyKey: string;
		requestId: string;
		traceId: string;
		traceParent?: string;
		signal: AbortSignal;
	}): Promise<ConversationBrowserCommandDecisionV1>;
}

type ConversationProjection = ReturnType<
	typeof ConversationProjectionV1Schema.parse
>;
type SseMessage = ReturnType<typeof ConversationSseMessageV1Schema.parse>;
type ModelOptionProjection = ReturnType<
	typeof ModelOptionProjectionV1Schema.parse
>;

/** Runtime-owned model metadata; endpoint, credential and ACP session fields
 * never cross this API boundary. */
export interface ConversationModelSelectionReaderV1 {
	read(
		identity: IdentityContext,
		conversationId: string,
	): Promise<{
		readonly agentId: string;
		readonly source: "standard" | "custom-platform-adapter";
		readonly available: boolean;
		readonly options: readonly ModelOptionProjection[];
		readonly currentModelOptionId: string | null;
		readonly currentReasoningLevel: string | null;
	} | null>;
}

function fail(
	code: ConstructorParameters<typeof HttpProtocolError>[0],
	traceId: string,
): never {
	throw new HttpProtocolError(code, traceId);
}

function scope(identity: IdentityContext): ConversationQueryScopeV1 {
	return { actorId: identity.userId, channelId: "web" };
}

function conversationPageQuery(request: Request, traceId: string) {
	const search = new URL(request.url).searchParams;
	const history = search.getAll("includeReadOnly");
	if (
		history.length > 1 ||
		(history.length === 1 && history[0] !== "true" && history[0] !== "false")
	)
		return fail("INVALID_REQUEST", traceId);
	search.delete("includeReadOnly");
	return {
		...parsePageSearchParams(search, traceId),
		includeReadOnly: history[0] === "true",
	};
}

function queryFailure(error: unknown, traceId: string): never {
	if (error instanceof HttpProtocolError) throw error;
	if (
		error instanceof ConversationQueryError &&
		error.code === "invalid_request"
	) {
		return fail("INVALID_REQUEST", traceId);
	}
	return fail("DEPENDENCY_UNAVAILABLE", traceId);
}

async function query<T>(task: () => Promise<T>, traceId: string): Promise<T> {
	try {
		return await task();
	} catch (error) {
		return queryFailure(error, traceId);
	}
}

async function boundary(
	context: Context,
	task: (metadata: RequestMetadata) => Promise<Response>,
): Promise<Response> {
	const metadata = requestMetadata(context.req.raw);
	try {
		return await task(metadata);
	} catch (error) {
		let protocol: HttpProtocolError;
		if (error instanceof HttpProtocolError) protocol = error;
		else if (error instanceof ConversationExecutionError) {
			protocol = new HttpProtocolError(
				error.code === "personal_relay_key_unavailable"
					? "PERSONAL_RELAY_KEY_UNAVAILABLE"
					: error.code === "invalid_input"
						? "INVALID_REQUEST"
						: "DEPENDENCY_UNAVAILABLE",
				metadata.traceId,
			);
		} else if (error instanceof ConversationQueryError) {
			protocol = new HttpProtocolError(
				error.code === "invalid_request"
					? "INVALID_REQUEST"
					: "DEPENDENCY_UNAVAILABLE",
				metadata.traceId,
			);
		} else if (error instanceof RecentPersonalConversationsError) {
			protocol = new HttpProtocolError(
				error.code === "invalid_request"
					? "INVALID_REQUEST"
					: error.code === "revoked"
						? "AUTHORIZATION_REVOKED"
						: "DEPENDENCY_UNAVAILABLE",
				metadata.traceId,
			);
		} else protocol = new HttpProtocolError("INTERNAL_ERROR", metadata.traceId);
		return context.json(protocol.body, protocol.status);
	}
}

async function authorize(
	dependencies: ConversationRoutesDependencies,
	identity: IdentityContext,
	input: AuthorizationInput,
	traceId: string,
	status: "http" | "sse" = "http",
): Promise<ConversationExecutionAuthorityV1> {
	let decision: AuthorizationDecision;
	try {
		decision = await dependencies.authorization.authorize(identity, input);
	} catch {
		return fail("DEPENDENCY_UNAVAILABLE", traceId);
	}
	if (decision.outcome === "revoked")
		return fail("AUTHORIZATION_REVOKED", traceId);
	if (decision.outcome === "unavailable") {
		return fail("RUNTIME_UNAVAILABLE", traceId);
	}
	if (decision.outcome !== "allowed") {
		return fail(
			status === "sse" ? "FORBIDDEN" : "RESOURCE_UNAVAILABLE",
			traceId,
		);
	}
	if (!authorityMatches(decision.authority, identity, input.agentId)) {
		return fail("DEPENDENCY_UNAVAILABLE", traceId);
	}
	return decision.authority;
}

function authorityMatches(
	authority: ConversationExecutionAuthorityV1,
	identity: IdentityContext,
	agentId?: string,
): boolean {
	if (typeof authority !== "object" || authority === null) return false;
	let boundary: ConversationExecutionAuthorityV1["taskBoundary"];
	try {
		boundary =
			authority.taskBoundary === undefined
				? undefined
				: parseTaskAuthorizationBoundaryV1(authority.taskBoundary);
	} catch {
		return false;
	}
	return (
		Object.keys(authority).length === (boundary ? 7 : 6) &&
		authority.schemaVersion === 1 &&
		authority.actorId === identity.userId &&
		authority.channelId === "web" &&
		(boundary
			? boundary.principal.kind === "user" &&
				boundary.principal.id === identity.userId &&
				boundary.agentId === authority.agentId &&
				boundary.channelId === "web" &&
				boundary.agentAuthorizationRevision === authority.authorizationRevision
			: authority.authorizationRevision === identity.authorizationRevision) &&
		(agentId === undefined || authority.agentId === agentId) &&
		typeof authority.agentId === "string" &&
		authority.agentId.length > 0 &&
		typeof authority.supportsSupplementaryInstruction === "boolean"
	);
}

function conversationProjection(
	input: ConversationQueryProjectionV1,
	effective: ConversationStateResultV1,
): ConversationProjection {
	if (
		effective.conversation.conversationId !== input.conversationId ||
		effective.conversation.agentId !== input.agentId
	) {
		throw new Error("Conversation projection is inconsistent");
	}
	return ConversationProjectionV1Schema.parse({
		schemaVersion: 1,
		conversationId: input.conversationId,
		agentId: input.agentId,
		title: input.title ?? null,
		status: effective.conversation.status,
		selectedModelOptionId: effective.conversation.selectedModelOptionId,
		selectedReasoningLevel: effective.conversation.selectedReasoningLevel,
		lastConversationCursor: input.lastConversationCursor,
		createdAt: input.createdAt.toISOString(),
		updatedAt: input.updatedAt.toISOString(),
	});
}

async function effectiveConversation(
	useCase: ReturnType<ConversationRoutesDependencies["commands"]>,
	conversationId: string,
	traceId: string,
): Promise<ConversationStateResultV1> {
	const decision = await useCase.readConversation({
		schemaVersion: 1,
		conversationId,
	});
	if (decision.outcome !== "found") {
		return fail("RESOURCE_UNAVAILABLE", traceId);
	}
	return decision.result;
}

async function readRuntimeModelSelection(
	reader: ConversationModelSelectionReaderV1 | undefined,
	identity: IdentityContext,
	conversationId: string,
	traceId: string,
) {
	if (!reader) return fail("DEPENDENCY_UNAVAILABLE", traceId);
	let value: Awaited<ReturnType<ConversationModelSelectionReaderV1["read"]>>;
	try {
		value = await reader.read(identity, conversationId);
	} catch {
		return fail("DEPENDENCY_UNAVAILABLE", traceId);
	}
	if (!value || value.agentId.length === 0)
		return fail("RESOURCE_UNAVAILABLE", traceId);
	try {
		return {
			...value,
			options: value.options.map((option) =>
				ModelOptionProjectionV1Schema.parse(option),
			),
		};
	} catch {
		return fail("DEPENDENCY_UNAVAILABLE", traceId);
	}
}

async function assertCurrentRuntimeSelection(
	dependencies: ConversationRoutesDependencies,
	identity: IdentityContext,
	conversationId: string,
	useCase: ReturnType<ConversationRoutesDependencies["commands"]>,
	traceId: string,
): Promise<void> {
	const reader = dependencies.modelSelection;
	if (!reader) return;
	const decision = await useCase.readConversation({
		schemaVersion: 1,
		conversationId,
	});
	if (decision.outcome !== "found") {
		// Preserve the HTTP distinction between revoked and unavailable identity.
		await authorize(
			dependencies,
			identity,
			{ schemaVersion: 1, operation: "conversation.read", conversationId },
			traceId,
		);
		return fail("RESOURCE_UNAVAILABLE", traceId);
	}
	const effective = decision.result;
	// A newly created conversation has no selected model yet. Runtime directory
	// lookup is only meaningful once a selection exists; forcing it before the
	// first message creates a reader -> active Execution dependency cycle.
	if (
		effective.conversation.selectedModelOptionId === null &&
		effective.conversation.selectedReasoningLevel === null
	)
		return;
	const runtime = await readRuntimeModelSelection(
		reader,
		identity,
		conversationId,
		traceId,
	);
	if (runtime.source !== "custom-platform-adapter") return;
	if (!runtime.available) return fail("RUNTIME_UNAVAILABLE", traceId);
	const selected = runtime.options.find(
		(option) =>
			option.optionId === effective.conversation.selectedModelOptionId,
	);
	if (
		!selected ||
		!effective.conversation.selectedReasoningLevel ||
		!selected.reasoningLevels.includes(
			effective.conversation.selectedReasoningLevel,
		)
	)
		return fail("CONFLICT", traceId);
}

function projectRuntimeModelSelection(
	runtime: Awaited<ReturnType<typeof readRuntimeModelSelection>>,
	effective: ConversationStateResultV1,
	traceId: string,
) {
	return project(
		() =>
			ConversationModelSelectionProjectionV1Schema.parse({
				schemaVersion: 1,
				conversationId: effective.conversation.conversationId,
				agentId: effective.conversation.agentId,
				source: runtime.source,
				available: runtime.available,
				options: runtime.options,
				currentModelOptionId: runtime.currentModelOptionId,
				currentReasoningLevel: runtime.currentReasoningLevel,
				selectedModelOptionId: effective.conversation.selectedModelOptionId,
				selectedReasoningLevel: effective.conversation.selectedReasoningLevel,
			}),
		traceId,
	);
}

function project<T>(projection: () => T, traceId: string): T {
	try {
		return projection();
	} catch {
		return fail("DEPENDENCY_UNAVAILABLE", traceId);
	}
}

function checkpointEventsRequested(context: Context) {
	context.header("Vary", WORKSPACE_CHECKPOINT_EVENTS_HEADER, { append: true });
	return context.req.header(WORKSPACE_CHECKPOINT_EVENTS_HEADER) === "1";
}

function nativeInvocationRequested(context: Context) {
	context.header("Vary", NATIVE_INVOCATION_HEADER, { append: true });
	return context.req.header(NATIVE_INVOCATION_HEADER) === "1";
}

function workspaceRetentionRequested(context: Context) {
	context.header("Vary", WORKSPACE_RETENTION_HEADER, { append: true });
	return context.req.header(WORKSPACE_RETENTION_HEADER) === "1";
}

export function eventProjection(
	input: ConversationQueryEventV1,
	includeCheckpoint = false,
): ReturnType<typeof ConversationSseMessageV2Schema.parse> {
	const base = {
		schemaVersion: 1,
		kind: "event",
		eventId: input.eventId,
		conversationId: input.conversationId,
		executionId: input.executionId,
		sequence: input.sequence,
		conversationCursor: input.conversationCursor,
		occurredAt: input.occurredAt.toISOString(),
	};
	if (includeCheckpoint && input.workspaceCheckpointOverLimit)
		return WorkspaceCheckpointEventV2Schema.parse({
			...base,
			schemaVersion: 2,
			type: "execution.workspace_checkpoint",
			payload: { outcome: "over_limit" },
		});
	if (input.eventType === "execution.operation") {
		if (input.eventSchemaVersion !== 2)
			throw new Error("Operation event schema is invalid");
		return PersistedConversationEventV2Schema.parse({
			...base,
			schemaVersion: 2,
			type: "execution.operation",
			payload: parseConversationOperationFactV2(input.eventPayload),
		});
	}
	if (input.eventSchemaVersion !== undefined)
		throw new Error("Persisted event schema is invalid");
	const persisted = parseConversationPersistedEventPayloadV1(
		input.eventPayload,
	);
	if (persisted.type !== input.eventType) {
		throw new Error("Invalid persisted event type");
	}
	let projected: unknown;
	if (persisted.type === "task.status") {
		const { type, ...payload } = persisted;
		return TaskStatusEventV1Schema.parse({ ...base, type, payload });
	}
	if (persisted.type === "text.delta") {
		projected = {
			...base,
			type: "text.delta",
			payload: { text: persisted.text },
		};
	} else if (persisted.type === "reasoning.delta") {
		// #2979：思考过程只以 V2 事件进入会话读取与 V2 SSE；V1 读取方跳过它但推进游标。
		return ReasoningDeltaEventV2Schema.parse({
			...base,
			schemaVersion: 2,
			type: "reasoning.delta",
			payload: { kind: persisted.kind, text: persisted.text },
		});
	} else if (persisted.type === "execution.status") {
		projected = {
			...base,
			type: "execution.status",
			payload: { status: persisted.status },
		};
	} else if (persisted.type === "execution.detail") {
		projected = {
			...base,
			type: "execution.detail",
			payload: {
				category: persisted.category,
				summary: persisted.summary,
				...(persisted.callId === undefined ? {} : { callId: persisted.callId }),
			},
		};
	} else if (
		persisted.type === "browser.handoff" ||
		persisted.type === "browser.side_effect"
	) {
		const { type, ...payload } = persisted;
		return PersistedConversationEventV2Schema.parse({
			...base,
			schemaVersion: 2,
			type,
			payload,
		});
	} else if (persisted.type === "result.file") {
		const payload = {
			fileId: persisted.fileId,
			name: persisted.name,
			mediaType: persisted.mediaType,
			sizeBytes: persisted.sizeBytes,
		};
		// #3226：携带工作区引用（可为 null）的结果文件按 V2 进入混合版本历史；旧事件保持 V1。
		if (persisted.workspaceReference !== undefined)
			return PersistedConversationEventV2Schema.parse({
				...base,
				schemaVersion: 2,
				type: "result.file",
				payload: {
					...payload,
					workspaceReference: persisted.workspaceReference,
				},
			});
		projected = { ...base, type: "result.file", payload };
	} else if (persisted.type === "conversation.error") {
		projected = {
			...base,
			type: "conversation.error",
			payload: {
				error: {
					schemaVersion: 1,
					code: persisted.retryable
						? "RUNTIME_UNAVAILABLE"
						: "EXECUTION_FAILED",
					message: "Conversation processing failed.",
					retryable: persisted.retryable,
					traceId: input.traceId,
				},
			},
		};
	} else if (persisted.type === "model.selection.fell_back") {
		const payload = {
			modelOptionId: persisted.modelOptionId,
			reasoningLevel: persisted.reasoningLevel,
			reason: persisted.reason,
		};
		// G-07：记录了原选项的回退事件按 V2 原样进入混合版本历史；旧事件保持 V1。
		if (persisted.requestedModelOptionId !== undefined)
			return PersistedConversationEventV2Schema.parse({
				...base,
				schemaVersion: 2,
				type: "model.selection.fell_back",
				payload: {
					...payload,
					requestedModelOptionId: persisted.requestedModelOptionId,
					requestedModelDisplayName:
						persisted.requestedModelDisplayName ?? null,
				},
			});
		projected = { ...base, type: "model.selection.fell_back", payload };
	} else {
		throw new Error("Unsupported persisted event type");
	}
	return ConversationSseMessageV1Schema.parse(projected);
}

/**
 * V1 SSE 只能表示 V1 事件：带原选项的回退事件与带工作区引用的结果文件降为原 V1 形状，
 * 让旧读取方照旧看到它们；其他 V2 事实及 task.status 由调用方跳过但推进持久游标
 * （G-07、#3226）。
 */
export function eventProjectionV1(
	input: ConversationQueryEventV1,
): SseMessage | undefined {
	if (input.eventType === "text.phase") return undefined;
	const message = eventProjection(input);
	if (input.workspaceCheckpointOverLimit) return undefined;
	if (message.type === "execution.archive") return undefined;
	if (message.type === "task.status") return undefined;
	if (message.schemaVersion === 1) return message;
	if (message.type === "result.file") {
		const { workspaceReference: _workspaceReference, ...payload } =
			message.payload;
		return ConversationSseMessageV1Schema.parse({
			...message,
			schemaVersion: 1,
			payload,
		});
	}
	if (message.type !== "model.selection.fell_back") return undefined;
	const {
		requestedModelOptionId: _requestedModelOptionId,
		requestedModelDisplayName: _requestedModelDisplayName,
		...payload
	} = message.payload;
	return ConversationSseMessageV1Schema.parse({
		...message,
		schemaVersion: 1,
		payload,
	});
}

function failure(
	traceId: string | null,
	code:
		| "EXECUTION_FAILED"
		| "AUTHORIZATION_REVOKED"
		| "ORIGINAL_RESPONSE_NOT_STARTED"
		| "ORIGINAL_RESPONSE_ALREADY_FINISHED"
		| "QUEUE_FULL",
) {
	if (!traceId) throw new Error("Missing execution trace");
	return {
		schemaVersion: 1 as const,
		code,
		message: {
			AUTHORIZATION_REVOKED: "Authorization was revoked.",
			EXECUTION_FAILED: "Execution failed.",
			ORIGINAL_RESPONSE_NOT_STARTED: "Original response did not start.",
			ORIGINAL_RESPONSE_ALREADY_FINISHED: "Original response already finished.",
			QUEUE_FULL: "Conversation queue is full.",
		}[code],
		retryable: false as const,
		traceId,
	};
}

/**
 * V1 消息投影不含失败分类；V2 会话读取在失败回答上附带 Core 给出的用户可见失败分类与说明
 * （#3377，工程 Spec §16.1.1），与企微读取同一结果。
 */
function messageProjections(
	input: ConversationQueryDetailV1,
	version: 1,
): ReturnType<typeof MessageProjectionV1Schema.parse>[];
function messageProjections(
	input: ConversationQueryDetailV1,
	version: 2,
	archive?: boolean,
): ReturnType<typeof MessageProjectionV2Schema.parse>[];
function messageProjections(
	input: ConversationQueryDetailV1,
	version: 1 | 2,
	archive = false,
) {
	return projectConversationMessagesV1(input, { archive }).map(
		({
			failureTraceId,
			failureCode,
			failure: classified,
			queue: _queue,
			...item
		}) => {
			const projected = {
				...item,
				error:
					failureTraceId === null
						? null
						: failure(failureTraceId, failureCode ?? "EXECUTION_FAILED"),
				createdAt: item.createdAt.toISOString(),
			};
			return version === 2 && archive
				? MessageProjectionV2Schema.parse({
						...projected,
						...(classified && failureTraceId !== null
							? { failure: classified }
							: {}),
					})
				: version === 2 && classified && failureTraceId !== null
					? MessageProjectionV2Schema.parse({
							...projected,
							failure: classified,
						})
					: MessageProjectionV1Schema.parse(projected);
		},
	);
}

function queueProjections(input: ConversationQueryDetailV1) {
	return projectConversationMessagesV1(input).flatMap((item) =>
		item.queue
			? [
					{
						messageId: item.messageId,
						executionId: item.executionId,
						...item.queue,
					},
				]
			: [],
	);
}

function nativeInvocationProjection(
	input: ConversationExecutionDetailV1["execution"],
) {
	if (!input.nativeInvocation) return undefined;
	const { kind, name, source, version } = input.nativeInvocation;
	return NativeInvocationProjectionV1Schema.parse({
		kind,
		name,
		source,
		version,
	});
}

function executionProjection(input: ConversationExecutionDetailV1) {
	const { failureTraceId, ...projection } =
		projectConversationExecutionV1(input);
	return ExecutionDetailProjectionV1Schema.parse({
		...projection,
		schemaVersion: 1,
		processSummary: projection.processSummary.map((item) => ({
			...item,
			occurredAt: item.occurredAt.toISOString(),
		})),
		startedAt: projection.startedAt?.toISOString() ?? null,
		finishedAt: projection.finishedAt?.toISOString() ?? null,
		error:
			failureTraceId === null
				? null
				: failure(failureTraceId, "EXECUTION_FAILED"),
	});
}

async function writeSseMessage(
	stream: { writeSSE(message: { id?: string; data: string }): Promise<void> },
	message: SseMessage,
): Promise<void> {
	const frame = framePilotSseMessageV1(message);
	await stream.writeSSE({
		...(frame.id === undefined ? {} : { id: frame.id }),
		data: JSON.stringify(frame.data),
	});
}

async function writeSseMessageV2(
	stream: { writeSSE(message: { id?: string; data: string }): Promise<void> },
	message: ReturnType<typeof ConversationSseMessageV2Schema.parse>,
): Promise<void> {
	const frame = framePilotSseMessageV2(message);
	await stream.writeSSE({
		...(frame.id === undefined ? {} : { id: frame.id }),
		data: JSON.stringify(frame.data),
	});
}

function replaySelector(request: Request, traceId: string) {
	const search = new URL(request.url).searchParams;
	if (
		[...search.keys()].some((key) => key !== "cursor") ||
		search.getAll("cursor").length > 1
	) {
		return fail("INVALID_REQUEST", traceId);
	}
	try {
		return resolvePilotReplaySelectorV1({
			...(search.get("cursor") === null
				? {}
				: { cursor: search.get("cursor") as string }),
			...(request.headers.get("Last-Event-ID") === null
				? {}
				: { lastEventId: request.headers.get("Last-Event-ID") as string }),
		});
	} catch {
		return fail("INVALID_REQUEST", traceId);
	}
}

type StreamAuthorization =
	| { readonly outcome: "allowed"; readonly identity: IdentityContext }
	| {
			readonly outcome: "closed";
			readonly reason:
				| "revoked"
				| "disabled"
				| "session_invalid"
				| "subject_changed"
				| "dependency_unavailable"
				| "invalid_response"
				| "resource_unavailable";
	  };

async function stillAuthorized(
	dependencies: ConversationRoutesDependencies,
	request: Request,
	initialUserId: string,
	conversationId: string,
	traceId: string,
): Promise<StreamAuthorization> {
	// Keep dependency rejection distinct from a returned but invalid identity.
	let resolved = false;
	let identity: IdentityContext;
	try {
		identity = await resolveIdentity(
			{
				resolve: async (currentRequest) => {
					const value = await dependencies.identity.resolve(currentRequest);
					resolved = true;
					return value;
				},
				hydrateUsers: (ids) => dependencies.identity.hydrateUsers(ids),
			},
			request,
			traceId,
		);
	} catch (error) {
		const code =
			error instanceof HttpProtocolError ? error.body.code : undefined;
		return {
			outcome: "closed",
			reason:
				code === "AUTHORIZATION_REVOKED"
					? "disabled"
					: code === "AUTHENTICATION_REQUIRED"
						? "session_invalid"
						: resolved
							? "invalid_response"
							: "dependency_unavailable",
		};
	}
	if (identity.userId !== initialUserId)
		return { outcome: "closed", reason: "subject_changed" };
	let decision: AuthorizationDecision;
	try {
		decision = await dependencies.authorization.authorize(identity, {
			schemaVersion: 1,
			operation: "conversation.read",
			conversationId,
		});
	} catch {
		return { outcome: "closed", reason: "dependency_unavailable" };
	}
	if (!decision || typeof decision !== "object")
		return { outcome: "closed", reason: "invalid_response" };
	if (decision.outcome === "unavailable")
		return { outcome: "closed", reason: "dependency_unavailable" };
	if (decision.outcome === "denied" || decision.outcome === "revoked")
		return { outcome: "closed", reason: "revoked" };
	if (
		decision.outcome !== "allowed" ||
		!authorityMatches(decision.authority, identity)
	)
		return { outcome: "closed", reason: "invalid_response" };
	return { outcome: "allowed", identity };
}

/** Bounds an in-flight authorization or replay; late results never reach the stream. */
async function streamRead<T>(
	task: () => Promise<T>,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: () => void = () => {};
	const interrupted = new Promise<never>((_, reject) => {
		abort = () => reject(new Error("Stream read interrupted"));
		if (signal.aborted) return abort();
		signal.addEventListener("abort", abort, { once: true });
		timer = setTimeout(abort, timeoutMs);
	});
	try {
		return await Promise.race([
			interrupted,
			Promise.resolve().then(() => {
				if (signal.aborted) throw new Error("Stream read interrupted");
				return task();
			}),
		]);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
	}
}

async function writeAuthorizationRevoked(
	stream: { writeSSE(message: { id?: string; data: string }): Promise<void> },
	traceId: string,
): Promise<void> {
	await writeSseMessage(
		stream,
		ConversationSseMessageV1Schema.parse({
			schemaVersion: 1,
			kind: "control",
			type: "authorization.revoked",
			error: new HttpProtocolError("AUTHORIZATION_REVOKED", traceId).body,
		}),
	);
}

async function deniedCommand(
	dependencies: ConversationRoutesDependencies,
	identity: IdentityContext,
	conversationId: string,
	operation: "message" | "regenerate",
	traceId: string,
): Promise<never> {
	await authorize(
		dependencies,
		identity,
		{ schemaVersion: 1, operation, conversationId },
		traceId,
	);
	await authorize(
		dependencies,
		identity,
		{ schemaVersion: 1, operation: "conversation.read", conversationId },
		traceId,
	);
	const projection = await query(
		() =>
			dependencies.query.getProjection
				? dependencies.query.getProjection(scope(identity), conversationId)
				: dependencies.query
						.get(scope(identity), conversationId)
						.then((detail) => detail?.conversation),
		traceId,
	);
	return fail(
		projection?.status === "unavailable"
			? "CONVERSATION_UNAVAILABLE"
			: "RESOURCE_UNAVAILABLE",
		traceId,
	);
}

export function registerConversationRoutes(
	app: Hono,
	dependencies: ConversationRoutesDependencies,
): void {
	const pollIntervalMs = dependencies.streamPollIntervalMs ?? 1000;
	const readTimeoutMs = dependencies.streamReadTimeoutMs ?? 1000;
	for (const value of [pollIntervalMs, readTimeoutMs]) {
		if (!Number.isInteger(value) || value < 1 || value > 30_000)
			throw new Error(
				"Conversation stream intervals must be integers from 1 to 30000 ms",
			);
	}
	const transientFailureLimit = dependencies.streamTransientFailureLimit ?? 10;
	if (
		!Number.isInteger(transientFailureLimit) ||
		transientFailureLimit < 0 ||
		transientFailureLimit > 100
	)
		throw new Error(
			"Conversation stream transient failure limit must be an integer from 0 to 100",
		);
	app.get("/api/v2/me/conversations/recent", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const page = conversationPageQuery(context.req.raw, metadata.traceId);
			if (!dependencies.recent)
				return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			const result = await dependencies.recent.list(identity.userId, page);
			const includeRetention = workspaceRetentionRequested(context);
			context.header("Cache-Control", "no-store");
			return context.json(
				project(
					() =>
						RecentPersonalConversationPageV2Schema.parse({
							items: result.items.map((item) => ({
								schemaVersion: 1,
								conversationId: item.conversationId,
								agentId: item.agentId,
								title: item.title ?? null,
								status: item.status,
								selectedModelOptionId: item.selectedModelOptionId,
								selectedReasoningLevel: item.selectedReasoningLevel,
								lastConversationCursor: item.lastConversationCursor,
								createdAt: item.createdAt.toISOString(),
								updatedAt: item.updatedAt.toISOString(),
								...(includeRetention &&
									item.workspaceRetentionStatus && {
										workspaceRetentionStatus: item.workspaceRetentionStatus,
									}),
							})),
							nextCursor: result.nextCursor,
							// Omitted when every Agent's Web channel eligibility is confirmed.
							...(result.unavailableAgentIds.length > 0
								? { unavailableAgentIds: [...result.unavailableAgentIds] }
								: {}),
						}),
					metadata.traceId,
				),
			);
		}),
	);
	app.get("/api/v1/agents/:agentId/conversations", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const agentId = context.req.param("agentId");
			await authorize(
				dependencies,
				identity,
				{ schemaVersion: 1, operation: "agent.read", agentId },
				metadata.traceId,
			);
			const page = conversationPageQuery(context.req.raw, metadata.traceId);
			const result = await query(
				() =>
					dependencies.query.list(scope(identity), agentId, {
						...page,
						limit: page.limit ?? 50,
					}),
				metadata.traceId,
			);
			const useCase = dependencies.commands(identity);
			const limit = createConcurrencyLimit(listProjectionConcurrency);
			const includeRetention = workspaceRetentionRequested(context);
			const items = await Promise.all(
				result.items.map((item) =>
					limit(async () => {
						const effective = await effectiveConversation(
							useCase,
							item.conversationId,
							metadata.traceId,
						);
						return project(
							() => ({
								...conversationProjection(item, effective),
								...(includeRetention &&
									effective.conversation.status !== "unavailable" &&
									item.workspaceRetentionStatus && {
										workspaceRetentionStatus: item.workspaceRetentionStatus,
									}),
							}),
							metadata.traceId,
						);
					}),
				),
			);
			context.header("Cache-Control", "no-store");
			return context.json(
				ConversationPageV1Schema.parse({
					items,
					nextCursor: result.nextCursor,
				}),
			);
		}),
	);

	app.post("/api/v1/agents/:agentId/conversations", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			await parseJson(
				context.req.raw,
				CreateConversationRequestV1Schema,
				metadata.traceId,
			);
			const agentId = context.req.param("agentId");
			const useCase = dependencies.commands(identity);
			const decision = await useCase.createConversation({
				schemaVersion: 1,
				agentId,
				idempotencyKey: parseIdempotencyKey(context.req.raw, metadata.traceId),
				requestId: metadata.requestId,
				traceId: metadata.traceId,
			});
			if (decision.outcome === "denied") {
				await authorize(
					dependencies,
					identity,
					{ schemaVersion: 1, operation: "conversation.create", agentId },
					metadata.traceId,
				);
				return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
			}
			if (decision.outcome === "conflict")
				return fail("CONFLICT", metadata.traceId);
			const detail = await query(
				() =>
					dependencies.query.get(
						scope(identity),
						decision.result.conversationId,
					),
				metadata.traceId,
			);
			if (!detail) return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			context.header("Cache-Control", "no-store");
			const effective = await effectiveConversation(
				useCase,
				decision.result.conversationId,
				metadata.traceId,
			);
			return context.json(
				project(
					() => conversationProjection(detail.conversation, effective),
					metadata.traceId,
				),
				201,
			);
		}),
	);

	for (const version of [1, 2] as const)
		app.get(`/api/v${version}/conversations/:conversationId`, (context) =>
			boundary(context, async (metadata) => {
				const identity = await resolveIdentity(
					dependencies.identity,
					context.req.raw,
					metadata.traceId,
				);
				const conversationId = context.req.param("conversationId");
				const commands = dependencies.commands(identity);
				const effective = await effectiveConversation(
					commands,
					conversationId,
					metadata.traceId,
				);
				const beforeCursor = context.req.query("beforeCursor");
				const detail = await query(
					() =>
						dependencies.query.get(
							scope(identity),
							conversationId,
							context.req.raw.signal,
							beforeCursor === undefined ? undefined : { beforeCursor },
						),
					metadata.traceId,
				);
				if (!detail) return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				context.header("Cache-Control", "no-store");
				const includeInvocations =
					version === 2 && nativeInvocationRequested(context);
				if (includeInvocations) {
					const current = await effectiveConversation(
						commands,
						conversationId,
						metadata.traceId,
					);
					if (
						current.conversation.conversationId !== conversationId ||
						current.conversation.agentId !== detail.conversation.agentId ||
						current.conversation.actorId !== identity.userId ||
						current.conversation.channelId !== "web" ||
						detail.conversation.conversationId !== conversationId ||
						detail.executions.some(
							(item) =>
								item.conversationId !== conversationId ||
								(item.agentId !== undefined &&
									item.agentId !== current.conversation.agentId),
						) ||
						detail.events.some(
							(event) => event.conversationId !== conversationId,
						)
					)
						return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				}
				const v2 = version === 2;
				if (v2) {
					const includeCheckpoint = checkpointEventsRequested(context);
					return context.json(
						project(() => {
							const conversation = conversationProjection(
								detail.conversation,
								effective,
							);
							return ConversationDetailProjectionV2Schema.parse({
								schemaVersion: 2,
								conversation,
								messages: messageProjections(
									detail,
									2,
									context.req.header("x-platform-conversation-archive") === "1",
								),
								events: detail.events
									.filter((event) => event.eventType !== "text.phase")
									.map((event) => eventProjection(event, includeCheckpoint)),
								...(detail.eventWindow === undefined
									? {}
									: { eventWindow: detail.eventWindow }),
								// 排队消息的位次与结果（#3376），与 messages 按 messageId 关联。
								queue: queueProjections(detail),
								...(includeInvocations && {
									nativeInvocations: detail.executions.flatMap((execution) => {
										const invocation = nativeInvocationProjection(execution);
										return invocation
											? [
													{
														...invocation,
														executionId: execution.executionId,
														status:
															execution.status === "waiting"
																? "submitted"
																: execution.status,
													},
												]
											: [];
									}),
								}),
								...(includeCheckpoint &&
									detail.conversation.workspaceCheckpointStatus && {
										workspaceCheckpointStatus:
											detail.conversation.workspaceCheckpointStatus,
									}),
								// Same readiness fact as the Web message gate (#1534); an
								// upgrading Sandbox is shown as updating (ADR 0023). 空闲回收后
								// 等待恢复的 Sandbox 可受理下一条消息并由它触发恢复（#2239）。
								sessionAvailability:
									conversation.status === "unavailable"
										? "unavailable"
										: detail.conversation.sandbox !== undefined &&
												detail.conversation.sandboxReady !== true &&
												detail.conversation.sandboxResumable !== true
											? detail.conversation.sandboxUpdating === true
												? "updating"
												: "preparing"
											: "ready",
							});
						}, metadata.traceId),
					);
				}
				return context.json(
					project(
						() =>
							ConversationDetailProjectionV1Schema.parse({
								conversation: conversationProjection(
									detail.conversation,
									effective,
								),
								messages: messageProjections(detail, 1),
							}),
						metadata.traceId,
					),
				);
			}),
		);

	app.put("/api/v1/conversations/:conversationId/title", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const conversationId = context.req.param("conversationId");
			const { value: body } = await parseJson(
				context.req.raw,
				ConversationTitleV1Schema,
				metadata.traceId,
			);
			const commands = dependencies.commands(identity);
			if (!commands.renameTitle)
				return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			const result = await commands.renameTitle({
				...body,
				conversationId,
				idempotencyKey: parseIdempotencyKey(context.req.raw, metadata.traceId),
				traceId: metadata.traceId,
				requestId: metadata.requestId,
			});
			if (result === "denied")
				return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
			if (result === "conflict") return fail("CONFLICT", metadata.traceId);
			context.header("Cache-Control", "no-store");
			return context.json(body);
		}),
	);

	app.get("/api/v1/conversations/:conversationId/model-selection", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const conversationId = context.req.param("conversationId");
			await authorize(
				dependencies,
				identity,
				{ schemaVersion: 1, operation: "conversation.read", conversationId },
				metadata.traceId,
			);
			const runtime = await readRuntimeModelSelection(
				dependencies.modelSelection,
				identity,
				conversationId,
				metadata.traceId,
			);
			const effective = await effectiveConversation(
				dependencies.commands(identity),
				conversationId,
				metadata.traceId,
			);
			if (runtime.agentId !== effective.conversation.agentId)
				return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			return context.json(
				projectRuntimeModelSelection(runtime, effective, metadata.traceId),
			);
		}),
	);

	app.put("/api/v1/conversations/:conversationId/model-selection", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const { value: body } = await parseJson(
				context.req.raw,
				ModelSelectionUpdateRequestV1Schema,
				metadata.traceId,
			);
			const conversationId = context.req.param("conversationId");
			const useCase = dependencies.commands(identity);
			if (dependencies.modelSelection) {
				const runtime = await readRuntimeModelSelection(
					dependencies.modelSelection,
					identity,
					conversationId,
					metadata.traceId,
				);
				if (runtime.source === "custom-platform-adapter") {
					if (!runtime.available)
						return fail("RUNTIME_UNAVAILABLE", metadata.traceId);
					const option = runtime.options.find(
						(candidate) => candidate.optionId === body.modelOptionId,
					);
					if (!option?.reasoningLevels.includes(body.reasoningLevel))
						return fail("CONFLICT", metadata.traceId);
				}
			}
			const decision = await useCase.selectModel({
				schemaVersion: 1,
				command: "model.select",
				conversationId,
				modelOptionId: body.modelOptionId,
				reasoningLevel: body.reasoningLevel,
				idempotencyKey: parseIdempotencyKey(context.req.raw, metadata.traceId),
				requestId: metadata.requestId,
				traceId: metadata.traceId,
			});
			if (decision.outcome === "denied")
				return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
			if (decision.outcome === "conflict")
				return fail("CONFLICT", metadata.traceId);
			const [projection, effective] = await Promise.all([
				query(
					() =>
						dependencies.query.getProjection
							? dependencies.query.getProjection(
									scope(identity),
									conversationId,
								)
							: dependencies.query
									.get(scope(identity), conversationId)
									.then((detail) => detail?.conversation),
					metadata.traceId,
				),
				effectiveConversation(useCase, conversationId, metadata.traceId),
			]);
			if (!projection) return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			context.header("Cache-Control", "no-store");
			return context.json(
				project(
					() => conversationProjection(projection, effective),
					metadata.traceId,
				),
			);
		}),
	);

	app.post("/api/v1/conversations/:conversationId/messages", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const { value: body } = await parseJson(
				context.req.raw,
				MessageCommandRequestV1Schema,
				metadata.traceId,
			);
			if (body.attachments?.length) {
				if (!dependencies.files)
					return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				try {
					const port = dependencies.files.authorization(context.req.raw);
					await dependencies.files.service.authorizeInputs(
						context.req.param("conversationId"),
						body.attachments,
						port,
					);
				} catch {
					return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				}
			}
			const useCase = dependencies.commands(identity);
			await assertCurrentRuntimeSelection(
				dependencies,
				identity,
				context.req.param("conversationId"),
				useCase,
				metadata.traceId,
			);
			const decision = await useCase.accept({
				schemaVersion: 1,
				command: "message",
				conversationId: context.req.param("conversationId"),
				text: body.text,
				...(body.attachments === undefined
					? {}
					: { attachments: body.attachments }),
				idempotencyKey: parseIdempotencyKey(context.req.raw, metadata.traceId),
				requestId: metadata.requestId,
				traceId: metadata.traceId,
				...(metadata.traceParent === undefined
					? {}
					: { traceParent: metadata.traceParent }),
			});
			if (decision.outcome === "busy") return fail("BUSY", metadata.traceId);
			if (decision.outcome === "starting")
				return fail("AGENT_STARTING", metadata.traceId);
			if (decision.outcome === "denied") {
				return deniedCommand(
					dependencies,
					identity,
					context.req.param("conversationId"),
					"message",
					metadata.traceId,
				);
			}
			if (decision.outcome === "conflict")
				return fail("CONFLICT", metadata.traceId);
			// 排队位次由会话读取按持久等待顺序给出（#3376），受理响应保持原形状。
			const { queuePosition: _queuePosition, ...accepted } = decision.result;
			return context.json(
				CommandAcceptedProjectionV1Schema.parse(accepted),
				202,
			);
		}),
	);

	app.post("/api/v1/conversations/:conversationId/regenerations", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const { value: body } = await parseJson(
				context.req.raw,
				RegenerateCommandRequestV1Schema,
				metadata.traceId,
			);
			const decision = await dependencies.commands(identity).regenerate({
				schemaVersion: 1,
				command: "regenerate",
				conversationId: context.req.param("conversationId"),
				sourceMessageId: body.messageId,
				idempotencyKey: parseIdempotencyKey(context.req.raw, metadata.traceId),
				requestId: metadata.requestId,
				traceId: metadata.traceId,
				...(metadata.traceParent === undefined
					? {}
					: { traceParent: metadata.traceParent }),
			});
			if (decision.outcome === "busy") return fail("BUSY", metadata.traceId);
			if (decision.outcome === "starting")
				return fail("AGENT_STARTING", metadata.traceId);
			if (decision.outcome === "denied") {
				return deniedCommand(
					dependencies,
					identity,
					context.req.param("conversationId"),
					"regenerate",
					metadata.traceId,
				);
			}
			if (decision.outcome === "conflict")
				return fail("CONFLICT", metadata.traceId);
			return context.json(
				CommandAcceptedProjectionV1Schema.parse(decision.result),
				202,
			);
		}),
	);

	app.post("/api/v1/conversations/:conversationId/stops", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const { value: body } = await parseJson(
				context.req.raw,
				StopCommandRequestV1Schema,
				metadata.traceId,
			);
			const decision = await dependencies.commands(identity).stop({
				schemaVersion: 1,
				command: "stop",
				conversationId: context.req.param("conversationId"),
				targetExecutionId: body.targetExecutionId,
				idempotencyKey: parseIdempotencyKey(context.req.raw, metadata.traceId),
				requestId: metadata.requestId,
				traceId: metadata.traceId,
				...(metadata.traceParent === undefined
					? {}
					: { traceParent: metadata.traceParent }),
			});
			if (decision.outcome === "unsupported")
				throw new HttpProtocolError(
					"PERSONAL_RUNTIME_STOP_UNSUPPORTED",
					metadata.traceId,
				);
			if (decision.outcome === "denied")
				return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
			if (decision.outcome === "conflict")
				return fail("CONFLICT", metadata.traceId);
			return context.json(
				CommandAcceptedProjectionV1Schema.parse({
					...decision.result,
					messageId: null,
				}),
				202,
			);
		}),
	);

	// #3376：发送者撤回自己仍在排队的消息；已开始处理的不受影响。
	app.post("/api/v1/conversations/:conversationId/withdrawals", (context) =>
		boundary(context, async (metadata) => {
			const identity = await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			const { value: body } = await parseJson(
				context.req.raw,
				WithdrawCommandRequestV1Schema,
				metadata.traceId,
			);
			const withdraw = dependencies.commands(identity).withdraw;
			if (!withdraw) return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			const decision = await withdraw({
				schemaVersion: 1,
				command: "withdraw",
				conversationId: context.req.param("conversationId"),
				targetExecutionId: body.targetExecutionId,
				idempotencyKey: parseIdempotencyKey(context.req.raw, metadata.traceId),
				requestId: metadata.requestId,
				traceId: metadata.traceId,
				...(metadata.traceParent === undefined
					? {}
					: { traceParent: metadata.traceParent }),
			});
			if (decision.outcome === "denied")
				return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
			if (decision.outcome === "conflict")
				return fail("CONFLICT", metadata.traceId);
			return context.json(
				WithdrawalAcceptedProjectionV1Schema.parse(decision.result),
				202,
			);
		}),
	);

	app.post(
		"/api/v1/conversations/:conversationId/browser/commands",
		(context) =>
			boundary(context, async (metadata) => {
				const identity = await resolveIdentity(
					dependencies.identity,
					context.req.raw,
					metadata.traceId,
				);
				if (!dependencies.browserCommands)
					return fail("RUNTIME_UNAVAILABLE", metadata.traceId);
				await authorize(
					dependencies,
					identity,
					{
						schemaVersion: 1,
						operation: "conversation.read",
						conversationId: context.req.param("conversationId"),
					},
					metadata.traceId,
				);
				const { value: command } = await parseJson(
					context.req.raw,
					BrowserCommandRequestV1Schema,
					metadata.traceId,
				);
				const conversationId = context.req.param("conversationId");
				const decision = await dependencies.browserCommands.invoke({
					identity,
					conversationId,
					command,
					idempotencyKey: parseIdempotencyKey(
						context.req.raw,
						metadata.traceId,
					),
					requestId: metadata.requestId,
					traceId: metadata.traceId,
					...(metadata.traceParent === undefined
						? {}
						: { traceParent: metadata.traceParent }),
					signal: context.req.raw.signal,
				});
				if (decision.conversationId !== conversationId)
					return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
				if (decision.outcome === "denied")
					return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				if (decision.outcome === "conflict" || decision.outcome === "stale")
					return fail("CONFLICT", metadata.traceId);
				if (decision.outcome === "unavailable")
					return fail("RUNTIME_UNAVAILABLE", metadata.traceId);
				if (
					decision.outcome !== "accepted" &&
					decision.outcome !== "replayed" &&
					decision.outcome !== "unknown"
				)
					return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
				return context.json(
					BrowserCommandAcceptedProjectionV1Schema.parse({
						schemaVersion: 1,
						outcome: decision.outcome,
						command: command.command,
						conversationId: decision.conversationId,
						executionId: decision.executionId,
						...(decision.handoffId === undefined
							? {}
							: { handoffId: decision.handoffId }),
						...(decision.confirmationId === undefined
							? {}
							: { confirmationId: decision.confirmationId }),
					}),
					202,
				);
			}),
	);

	for (const version of [1, 2] as const)
		app.get(
			`/api/v${version}/conversations/:conversationId/executions/:executionId`,
			(context) =>
				boundary(context, async (metadata) => {
					const identity = await resolveIdentity(
						dependencies.identity,
						context.req.raw,
						metadata.traceId,
					);
					const conversationId = context.req.param("conversationId");
					const executionId = context.req.param("executionId");
					const commands = dependencies.commands(identity);
					const initial = await effectiveConversation(
						commands,
						conversationId,
						metadata.traceId,
					);
					const result = await query(
						() =>
							dependencies.query.getExecution(
								scope(identity),
								conversationId,
								executionId,
							),
						metadata.traceId,
					);
					if (
						!result ||
						result.execution.conversationId !== conversationId ||
						result.execution.executionId !== executionId ||
						(result.execution.agentId !== undefined &&
							result.execution.agentId !== initial.conversation.agentId) ||
						result.events.some(
							(event) =>
								event.conversationId !== conversationId ||
								event.executionId !== executionId,
						)
					)
						return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
					const current = await effectiveConversation(
						commands,
						conversationId,
						metadata.traceId,
					);
					if (
						current.conversation.conversationId !== conversationId ||
						current.conversation.agentId !== initial.conversation.agentId ||
						current.conversation.actorId !== identity.userId ||
						current.conversation.channelId !== "web"
					)
						return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
					context.header("Cache-Control", "no-store");
					if (version === 2) {
						const includeCheckpoint = checkpointEventsRequested(context);
						const includeInvocation = nativeInvocationRequested(context);
						context.header("Vary", SKILL_EVIDENCE_HEADER, { append: true });
						const includeSkillEvidence =
							context.req.header(SKILL_EVIDENCE_HEADER) === "1";
						const invocation = includeInvocation
							? (nativeInvocationProjection(result.execution) ??
								(result.execution.sourceMessageId === null
									? undefined
									: { kind: "message" as const }))
							: undefined;
						const projection = project(
							() => executionProjection(result),
							metadata.traceId,
						);
						return context.json(
							project(
								() =>
									ExecutionDetailProjectionV2Schema.parse({
										...projection,
										schemaVersion: 2,
										...(invocation && { invocation }),
										...(invocation?.kind === "skill" && {
											...(includeSkillEvidence && {
												skillEvidence: {
													byteVerification:
														result.skillEvidence?.byteVerification.status ===
														"verified"
															? { status: "verified" }
															: {
																	status: "unverified",
																	reason: "BYTE_VERIFICATION_UNCONFIRMED",
																},
													nativeAcceptance:
														result.skillEvidence?.nativeAcceptance.status ===
														"verified"
															? { status: "verified" }
															: {
																	status: "unverified",
																	reason: "NATIVE_ACCEPTANCE_UNCONFIRMED",
																},
												},
											}),
											skillLoad: {
												status: "LOAD_UNPROVEN",
												reason: "NO_TRUSTED_LOAD_RECEIPT",
												byteVerification: "unverified",
												nativeAcceptance: "unverified",
											},
										}),
										...(context.req.header(
											"x-platform-conversation-archive",
										) === "1" && result.execution.archive
											? { archive: result.execution.archive }
											: {}),
										events: result.events
											.filter((event) => event.eventType !== "text.phase")
											.map((event) =>
												eventProjection(event, includeCheckpoint),
											),
									}),
								metadata.traceId,
							),
						);
					}
					return context.json(
						project(() => executionProjection(result), metadata.traceId),
					);
				}),
		);

	// Spec §18.5.1/§18.5.2: the original subject's projection of one isolation observation.
	// Read permission is the Execution's current read permission, confirmed again after the
	// evidence read and before responding; a known evidence reference grants nothing. Every
	// answer is preceded by its necessary persistent audit (§18.3); none is sent without it.
	app.get(
		"/api/v2/conversations/:conversationId/executions/:executionId/runtime-evidence/:evidenceRef",
		(context) =>
			boundary(context, async (metadata) => {
				const identity = await resolveIdentity(
					dependencies.identity,
					context.req.raw,
					metadata.traceId,
				);
				const evidence = dependencies.runtimeEvidence;
				if (!evidence) return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				const conversationId = context.req.param("conversationId");
				const executionId = context.req.param("executionId");
				const evidenceRef = context.req.param("evidenceRef");
				const principal = { kind: "user" as const, id: identity.userId };
				// One audit per request; an audit failure is never followed by a second record.
				let audited = false;
				const audit = async (
					event: Parameters<typeof runtimeSafetyEvidenceReadAuditV1>[0],
				) => {
					audited = true;
					try {
						await evidence.recordReadAudit(
							runtimeSafetyEvidenceReadAuditV1(event),
						);
					} catch {
						fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
					}
				};
				const common = {
					traceId: metadata.traceId,
					requestId: metadata.requestId,
					principal,
				};
				const reject = async (): Promise<never> => {
					await audit({ ...common, outcome: "rejected" });
					return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				};
				const readable = async () => {
					await effectiveConversation(
						dependencies.commands(identity),
						conversationId,
						metadata.traceId,
					);
					return query(
						() =>
							dependencies.query.getExecution(
								scope(identity),
								conversationId,
								executionId,
							),
						metadata.traceId,
					);
				};
				const failedOutcome = (error: unknown) =>
					error instanceof HttpProtocolError &&
					error.body.code !== "DEPENDENCY_UNAVAILABLE"
						? ("rejected" as const)
						: ("failed" as const);
				let record: RuntimePersistedSafetyEvidenceV1 | undefined;
				let projection: ReturnType<
					typeof projectIsolationEvidenceForPrincipalV1
				>;
				try {
					if (
						!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(evidenceRef) ||
						!(await readable())
					)
						return await reject();
					record = await query(
						() =>
							evidence.read({
								conversationId,
								executionId,
								evidenceId: evidenceRef,
							}),
						metadata.traceId,
					);
					if (!record || !(await readable())) return await reject();
					const confirmed = record;
					projection = project(
						() => projectIsolationEvidenceForPrincipalV1(confirmed),
						metadata.traceId,
					);
				} catch (error) {
					if (!audited)
						await audit({ ...common, outcome: failedOutcome(error) });
					throw error;
				}
				await audit({
					...common,
					outcome: "succeeded",
					target: {
						evidenceRef: record.binding.evidenceId,
						agentId: record.binding.agentId,
						conversationId: record.binding.conversationId,
						executionId: record.binding.executionId,
					},
				});
				// The audit write is the last I/O before the answer, so the permission is confirmed
				// once more (§18.5.1 读取). A revocation that landed meanwhile answers like an
				// invisible record and is recorded as a second, rejected entry.
				let stillReadable: unknown;
				try {
					stillReadable = await readable();
				} catch (error) {
					await audit({ ...common, outcome: failedOutcome(error) });
					throw error;
				}
				if (!stillReadable) return await reject();
				return context.json(projection);
			}),
	);

	app.get(
		"/api/v2/conversations/:conversationId/executions/:executionId/archive-recovery",
		(context) =>
			boundary(context, async (metadata) => {
				const identity = await resolveIdentity(
					dependencies.identity,
					context.req.raw,
					metadata.traceId,
				);
				const conversationId = context.req.param("conversationId");
				const useCase = dependencies.commands(identity);
				await effectiveConversation(useCase, conversationId, metadata.traceId);
				const result = await query(
					() =>
						dependencies.query.getExecution(
							scope(identity),
							conversationId,
							context.req.param("executionId"),
						),
					metadata.traceId,
				);
				await effectiveConversation(useCase, conversationId, metadata.traceId);
				if (!result?.execution.archiveFailure)
					return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				return context.json(
					ConversationArchiveRecoveryRequestV1Schema.parse({
						schemaVersion: 1,
						kind: "original-turn-archive",
						...result.execution.archiveFailure,
					}),
				);
			}),
	);

	app.post(
		"/api/v2/conversations/:conversationId/executions/:executionId/archive-recovery",
		(context) =>
			boundary(context, async (metadata) => {
				const identity = await resolveIdentity(
					dependencies.identity,
					context.req.raw,
					metadata.traceId,
				);
				const useCase = dependencies.commands(identity);
				if (!useCase.requestMetadataRecovery)
					return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				const { value: body } = await parseJson(
					context.req.raw,
					ConversationArchiveRecoveryRequestV1Schema,
					metadata.traceId,
				);
				const decision = await useCase.requestMetadataRecovery({
					schemaVersion: 1,
					conversationId: context.req.param("conversationId"),
					executionId: context.req.param("executionId"),
					purpose: {
						schemaVersion: 1,
						kind: "original-turn-archive",
						failureRef: body.failureRef,
						failureRevision: body.failureRevision,
						idempotencyKey: parseIdempotencyKey(
							context.req.raw,
							metadata.traceId,
						),
					},
				});
				if (decision.outcome === "denied")
					return fail("RESOURCE_UNAVAILABLE", metadata.traceId);
				if (
					decision.outcome === "conflict" ||
					decision.outcome === "not_applicable"
				)
					return fail("CONFLICT", metadata.traceId);
				return context.json(
					project(
						() =>
							ConversationArchiveRecoveryReceiptV1Schema.parse({
								schemaVersion: 1,
								...decision,
							}),
						metadata.traceId,
					),
					202,
				);
			}),
	);

	for (const version of [1, 2] as const)
		app.get(
			`/api/v${version}/conversations/:conversationId/events`,
			(context) =>
				boundary(context, async (metadata) => {
					const v2 = version === 2;
					const includeCheckpoint = v2 && checkpointEventsRequested(context);
					const identity = await resolveIdentity(
						dependencies.identity,
						context.req.raw,
						metadata.traceId,
					);
					const conversationId = context.req.param("conversationId");
					await authorize(
						dependencies,
						identity,
						{
							schemaVersion: 1,
							operation: "conversation.read",
							conversationId,
						},
						metadata.traceId,
						v2 ? "http" : "sse",
					);
					const initialReplay = await query(
						() =>
							dependencies.query.replay(
								scope(identity),
								conversationId,
								replaySelector(context.req.raw, metadata.traceId),
								context.req.raw.signal,
							),
						metadata.traceId,
					);
					if (!initialReplay)
						return fail(
							v2 ? "RESOURCE_UNAVAILABLE" : "FORBIDDEN",
							metadata.traceId,
						);
					if (initialReplay.outcome === "events") {
						try {
							for (const event of initialReplay.events)
								if (event.eventType !== "text.phase")
									eventProjection(event, includeCheckpoint);
						} catch {
							return fail("DEPENDENCY_UNAVAILABLE", metadata.traceId);
						}
					}
					const request = context.req.raw;
					context.header("X-Accel-Buffering", "no");
					return streamSSE(
						context,
						async (stream) => {
							const connection = dependencies.sseResources?.open();
							const lifetime = new AbortController();
							const abort = () => lifetime.abort();
							request.signal.addEventListener("abort", abort, { once: true });
							stream.onAbort(abort);
							if (request.signal.aborted || stream.aborted) abort();
							let currentIdentity = identity;
							let checkedAt = performance.now();
							// The last check or read attempt; paused retries wait from it.
							let attemptedAt = checkedAt;
							let transientFailures = 0;
							const watcher = dependencies.eventWake?.watch(conversationId);
							const write = async <T>(task: () => Promise<T>): Promise<T> => {
								const pending = dependencies.sseResources?.beginPending();
								try {
									return await streamRead(task, readTimeoutMs, lifetime.signal);
								} catch (error) {
									// Cancel the underlying reader to discard queued writes on backpressure.
									stream.abort();
									throw error;
								} finally {
									pending?.close();
								}
							};
							const output = {
								writeSSE: (message: { id?: string; data: string }) =>
									write(() => stream.writeSSE(message)),
							};
							const terminate = async (
								reason: Extract<
									StreamAuthorization,
									{ outcome: "closed" }
								>["reason"],
							) => {
								if (lifetime.signal.aborted) return;
								// SSE comments expose only a fixed terminal reason, never identity/resource data.
								// They add no business event, cursor or new Contract Schema wire type.
								await write(() =>
									stream.write(`: conversation-stream.closed ${reason}\n\n`),
								);
								if (
									!lifetime.signal.aborted &&
									[
										"revoked",
										"disabled",
										"session_invalid",
										"subject_changed",
									].includes(reason)
								)
									await writeAuthorizationRevoked(output, metadata.traceId);
							};
							const check = async (): Promise<
								"allowed" | "paused" | "closed"
							> => {
								if (lifetime.signal.aborted) return "closed";
								attemptedAt = performance.now();
								let result: StreamAuthorization;
								try {
									result = await streamRead(
										() =>
											stillAuthorized(
												dependencies,
												request,
												identity.userId,
												conversationId,
												metadata.traceId,
											),
										readTimeoutMs,
										lifetime.signal,
									);
								} catch {
									result = {
										outcome: "closed",
										reason: "dependency_unavailable",
									};
								}
								if (lifetime.signal.aborted) return "closed";
								if (result.outcome === "closed") {
									// A slow or unavailable check proves nothing about access:
									// pause output and retry instead of closing (#1606).
									if (
										result.reason === "dependency_unavailable" &&
										transientFailure()
									)
										return "paused";
									await terminate(result.reason);
									return "closed";
								}
								currentIdentity = result.identity;
								checkedAt = attemptedAt;
								return "allowed";
							};
							/**
							 * Counts one transient check or read failure; false once the
							 * bound is spent. Only a successful replay read resets it, so
							 * neither a failing check nor a failing read can pause forever.
							 */
							const transientFailure = () => {
								transientFailures++;
								return transientFailures <= transientFailureLimit;
							};
							try {
								// A batch read but not yet written; it is written only after
								// a current authorization check succeeds (#1561, #1606).
								let pending: ConversationReplayResultV1 | undefined =
									initialReplay;
								let cursor = initialReplay.resumeCursor;
								const archiveRevisions = new Map<string, string>();
								while (!lifetime.signal.aborted) {
									if (pending) {
										const batch = pending;
										const state =
											batch.outcome === "reload" || batch.events.length > 0
												? await check()
												: "allowed";
										if (state === "closed") return;
										if (state === "allowed") {
											pending = undefined;
											if (batch.outcome === "reload") {
												await writeSseMessage(
													output,
													ConversationSseMessageV1Schema.parse({
														schemaVersion: 1,
														kind: "control",
														type: "timeline.reload",
														reason: batch.reason,
														resumeCursor: batch.resumeCursor,
													}),
												);
												return;
											}
											for (const persisted of batch.events) {
												if (persisted.eventType === "text.phase") {
													cursor = persisted.conversationCursor;
													continue;
												}
												if (v2)
													await writeSseMessageV2(
														output,
														eventProjection(persisted, includeCheckpoint),
													);
												else {
													// V1 skips V2 facts but advances the durable cursor;
													// a fallback keeps its original V1 shape (G-07).
													const message = eventProjectionV1(persisted);
													if (message) await writeSseMessage(output, message);
												}
												cursor = persisted.conversationCursor;
											}
										}
									}
									if (
										v2 &&
										context.req.header("x-platform-conversation-archive") ===
											"1" &&
										dependencies.query.getArchives
									) {
										const permission = await check();
										if (permission === "closed") return;
										if (permission === "allowed") {
											const facts = await streamRead(
												() =>
													dependencies.query.getArchives!(
														scope(currentIdentity),
														conversationId,
														lifetime.signal,
													),
												readTimeoutMs,
												lifetime.signal,
											);
											if (!facts) {
												await terminate("revoked");
												return;
											}
											// Recheck after the awaited metadata read, before emitting any original-subject fact.
											if ((await check()) !== "allowed") continue;
											const currentIds = new Set(
												facts.map((fact) => fact.executionId),
											);
											const updates = [
												...facts,
												...[...archiveRevisions.keys()]
													.filter((id) => !currentIds.has(id))
													.map((executionId) => ({
														executionId,
														archive: null,
													})),
											];
											for (const fact of updates) {
												const revision = JSON.stringify(fact.archive);
												if (
													archiveRevisions.get(fact.executionId) === revision ||
													(!archiveRevisions.has(fact.executionId) &&
														fact.archive === null)
												)
													continue;
												await writeSseMessageV2(
													output,
													ConversationSseMessageV2Schema.parse({
														schemaVersion: 1,
														kind: "control",
														type: "execution.archive",
														conversationId,
														executionId: fact.executionId,
														archive: fact.archive,
													}),
												);
												if (fact.archive === null)
													archiveRevisions.delete(fact.executionId);
												else archiveRevisions.set(fact.executionId, revision);
											}
										}
									}
									// A commit wakeup reads sooner; polling remains the guarantee.
									// Waits never extend past the next authorization deadline,
									// and a paused stream retries one interval after its attempt.
									const waitMs = Math.max(
										1,
										Math.ceil(
											pollIntervalMs - (performance.now() - attemptedAt),
										),
									);
									const woken = watcher
										? await watcher.wait(waitMs, lifetime.signal)
										: await (async () => {
												await delay(waitMs, undefined, {
													signal: lifetime.signal,
												});
												return "timeout" as const;
											})();
									if (lifetime.signal.aborted) return;
									// A paused batch is retried with its own check.
									if (pending) continue;
									if (
										woken === "timeout" ||
										performance.now() - checkedAt >= pollIntervalMs
									) {
										const state = await check();
										if (state === "closed") return;
										if (state === "paused") continue;
									}
									let next: ConversationReplayResultV1 | undefined;
									try {
										next = await streamRead(
											() =>
												dependencies.query.replay(
													scope(currentIdentity),
													conversationId,
													{ kind: "cursor", value: cursor },
													lifetime.signal,
												),
											readTimeoutMs,
											lifetime.signal,
										);
									} catch {
										if (lifetime.signal.aborted) return;
										attemptedAt = performance.now();
										if (transientFailure()) continue;
										await terminate("dependency_unavailable");
										return;
									}
									if (!next) {
										await terminate("resource_unavailable");
										return;
									}
									transientFailures = 0;
									pending = next;
								}
							} catch {
								await terminate("dependency_unavailable");
							} finally {
								connection?.close();
								watcher?.close();
								request.signal.removeEventListener("abort", abort);
								abort();
							}
						},
						async (_error, stream) => stream.close(),
					);
				}),
		);
}
