import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import type {
	ConversationExecutionAuthorityV1,
	ConversationTaskAdmissionStateV1,
	ConversationTaskAdmissionTransactionPortV1,
	ConversationTaskSubmitResultV1,
	SessionSandboxReserveConfigurationV1,
	TaskApiChannelV1,
	TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import {
	isTaskApiChannelV1,
	parseSessionSandboxBindingV1,
} from "@agent-infra/platform-core";
import {
	personalRuntimeAdmissionAllowed,
	safeInteger,
	type Transaction,
	text,
	unavailable,
	usesPersonalRuntimeAdmissionV1,
} from "./conversation-execution-common.js";
import {
	type ConfirmSavedPersonalRelayKeyV1,
	currentConversationExecutionRelayKeyBindingV1,
} from "./conversation-execution-key.js";
import {
	matchesBinding,
	parseAuthority,
} from "./conversation-execution-records.js";
import {
	completeIdempotency,
	insertModelSelectionFallback,
	lockAgentConfiguration,
	lockConversation,
	type RequestedModelDisplayNameResolverV1,
	readIdempotency,
	reserveIdempotency,
	withSelectedModelOption,
} from "./conversation-execution-sql.js";
import { requireCurrentEvaluationAdmissionV1 } from "./evaluation-task-admission.js";
import type { EvaluationCurrentPolicyReaderV1 } from "./evaluation-task-authority.js";
import {
	matchesPersonalApiTaskBoundary,
	requireCurrentPersonalApiTaskAdmissionV1,
} from "./personal-api-task-authorization.js";
import {
	insertSessionSandboxBinding,
	readSessionSandboxBinding,
	requestSessionSandboxResume,
} from "./session-sandbox.js";
import {
	admitNewSessionSandboxV1,
	adoptSessionSandboxReserveV1,
} from "./session-sandbox-reserves.js";
import { insertTaskAuthorization } from "./task-authorization.js";
import { decodePersistedWorkloadStateV1 } from "./workload-reconciliation.js";

type SubmitRequest = Parameters<
	ConversationTaskAdmissionTransactionPortV1["submitTask"]
>[0];
type SubmitDecide = Parameters<
	ConversationTaskAdmissionTransactionPortV1["submitTask"]
>[1];

async function requireCurrentApiAdmission(
	transaction: Transaction,
	authority: ConversationExecutionAuthorityV1,
	userDirectory: TaskUserDirectoryV1 | undefined,
	evaluationPolicy?: EvaluationCurrentPolicyReaderV1,
) {
	if (authority.channelId === "eval") {
		await requireCurrentEvaluationAdmissionV1(
			transaction,
			authority,
			userDirectory,
			evaluationPolicy,
		);
		return;
	}
	const boundary = authority.taskBoundary;
	if (
		!boundary ||
		!authority.personalApiAdmissionAuthority ||
		!isTaskApiChannelV1(authority.channelId, boundary.principal)
	)
		unavailable();
	const current = await requireCurrentPersonalApiTaskAdmissionV1(
		transaction,
		authority.personalApiAdmissionAuthority,
		{
			principal: boundary.principal,
			actorId: authority.actorId,
			agentId: authority.agentId,
			channelId: authority.channelId as TaskApiChannelV1,
			operation: "agent:use",
		},
		userDirectory,
	);
	if (!matchesPersonalApiTaskBoundary(current, boundary)) unavailable();
}

function replayResult(value: unknown): ConversationTaskSubmitResultV1 {
	if (
		typeof value !== "object" ||
		value === null ||
		Array.isArray(value) ||
		Object.keys(value).length !== 5
	)
		unavailable();
	const row = value as Record<string, unknown>;
	if (row.schemaVersion !== 1 || row.status !== "accepted") unavailable();
	return {
		schemaVersion: 1,
		status: "accepted",
		conversationId: text(row.conversationId),
		executionId: text(row.executionId),
		messageId: text(row.messageId),
	};
}

async function readAgent(
	transaction: Transaction,
	agentId: string,
): Promise<
	Pick<
		ConversationTaskAdmissionStateV1,
		"agent" | "modelConfiguration" | "sourceKind" | "customCapability"
	> & {
		readonly authorizationRevision: string | null;
	}
> {
	const agent = await lockAgentConfiguration(transaction, agentId);
	if (!agent)
		return {
			agent: null,
			modelConfiguration: null,
			sourceKind: null,
			authorizationRevision: null,
		};
	const [application] = await transaction<
		{
			status: string;
			desired_state: string | null;
			service_availability: string | null;
		}[]
	>`
		select status, desired_state, service_availability
		from platform.agent_applications where agent_id = ${agentId} for share
	`;
	let customCapability: ConversationTaskAdmissionStateV1["customCapability"] =
		null;
	// The verified Workload carries the Runtime-revision document, which may
	// trail the current configuration on channels only (ADR-0028). Never fall
	// back to the current document: without it there is no custom capability.
	const runtimeConfiguration = agent.runtimeConfiguration;
	// V3 只能是标准模板；自定义 Agent 始终是 V2 配置。
	if (
		runtimeConfiguration?.schemaVersion === 2 &&
		runtimeConfiguration.source.kind === "custom"
	) {
		const [row] = await transaction<{ state: unknown }[]>`
			select state from platform.workload_reconciliations
			where agent_id = ${agentId} for share
		`;
		const decoded = decodePersistedWorkloadStateV1(row?.state, agentId);
		if (decoded && !decoded.legacy && decoded.state.verified) {
			const deployment = validateAgentWorkloadDesiredV1(
				decoded.state.verified.deployment,
			);
			customCapability = {
				configuration: runtimeConfiguration,
				verified: decoded.state.verified,
				deployment: {
					agentId: deployment.agentId,
					configurationRevision: deployment.configRevision,
					interactionMode: deployment.runtimeManifest.interactionMode,
					imageDigest: deployment.imageDigest,
					resourceProfileRef: deployment.resourceProfileRef,
				},
			};
		}
	}
	return {
		authorizationRevision: agent.authorizationRevision,
		agent: application
			? {
					status: application.status,
					desiredState: application.desired_state,
					serviceAvailability: application.service_availability,
				}
			: null,
		modelConfiguration: agent.modelConfiguration ?? null,
		sourceKind: agent.configuration?.source.kind ?? null,
		customCapability,
	};
}

async function requireReplay(
	transaction: Transaction,
	result: ConversationTaskSubmitResultV1,
	request: SubmitRequest,
): Promise<void> {
	const [row] = await transaction<
		{
			conversation_agent_id: string;
			conversation_actor_id: string;
			conversation_channel_id: string;
			conversation_principal_type: string;
			execution_agent_id: string;
			execution_actor_id: string;
			execution_channel_id: string;
			execution_principal_type: string;
			message_actor_id: string;
			execution_sandbox_id: string | null;
			personal: boolean;
		}[]
	>`
		select c.agent_id as conversation_agent_id, c.actor_id as conversation_actor_id,
			c.channel_id as conversation_channel_id, c.principal_type as conversation_principal_type,
			e.principal_type as execution_principal_type, e.agent_id as execution_agent_id,
			e.actor_id as execution_actor_id, e.channel_id as execution_channel_id,
			m.actor_id as message_actor_id, e.sandbox_id as execution_sandbox_id,
			c.personal_runtime_target is not null and c.personal_runtime_target=e.personal_runtime_target as personal
		from platform.conversations c
		join platform.conversation_executions e on e.conversation_id = c.id
		join platform.conversation_messages m on m.execution_id = e.execution_id
		where c.id = ${result.conversationId} and e.execution_id = ${result.executionId}
			and m.message_id = ${result.messageId}
		limit 1
	`;
	const authority = request.authority;
	const sandbox = await readSessionSandboxBinding(
		transaction,
		result.conversationId,
	);
	if (
		!row ||
		(row.personal
			? sandbox !== undefined || row.execution_sandbox_id !== null
			: !sandbox || row.execution_sandbox_id !== sandbox.sandboxId) ||
		row.conversation_agent_id !== authority.agentId ||
		row.execution_agent_id !== authority.agentId ||
		row.conversation_actor_id !== authority.actorId ||
		row.execution_actor_id !== authority.actorId ||
		row.conversation_principal_type !==
			authority.taskBoundary?.principal.kind ||
		row.execution_principal_type !== authority.taskBoundary?.principal.kind ||
		row.message_actor_id !== authority.actorId ||
		row.conversation_channel_id !== authority.channelId ||
		row.execution_channel_id !== authority.channelId
	)
		unavailable();
}

export async function submitConversationTask(
	transaction: Transaction,
	request: SubmitRequest,
	decide: SubmitDecide,
	userDirectory: TaskUserDirectoryV1 | undefined,
	readDisplayName?: RequestedModelDisplayNameResolverV1,
	evaluationPolicy?: EvaluationCurrentPolicyReaderV1,
	sessionSandboxReserves?: SessionSandboxReserveConfigurationV1,
	relayDirectory?: import("./personal-relay-selection.js").RelayDirectoryReader,
	confirmSavedPersonalRelayKey?: ConfirmSavedPersonalRelayKeyV1,
	workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1,
	sdkSessionWriteApprovals?: readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[],
): ReturnType<ConversationTaskAdmissionTransactionPortV1["submitTask"]> {
	const authority = parseAuthority(request.authority);
	const principal = authority.taskBoundary?.principal;
	if (
		!principal ||
		(!isTaskApiChannelV1(authority.channelId, principal) &&
			authority.channelId !== "eval") ||
		principal.id !== authority.actorId ||
		request.command.agentId !== authority.agentId
	)
		return { outcome: "denied", reason: "conversation_unavailable" };
	// Preserve disable -> exact credential -> application/use -> Agent/Conversation locks.
	await requireCurrentApiAdmission(
		transaction,
		authority,
		userDirectory,
		evaluationPolicy,
	);
	const scope = {
		scopeType: "principal",
		scopeId: JSON.stringify([principal.kind, principal.id]),
		actorId: authority.actorId,
		commandType: "task.submit",
		key: text(request.command.idempotencyKey, 128),
	};
	// This lock also covers default-conversation retries before any Conversation exists.
	await transaction`select pg_advisory_xact_lock(pg_catalog.hashtextextended(${`task:principal:${scope.scopeId}`}, 0))`;
	const existing = await readIdempotency(transaction, scope);
	// Different principals share one Agent waiting capacity and order.
	await transaction`select pg_advisory_xact_lock(pg_catalog.hashtextextended(${`task:agent:${authority.agentId}`}, 0))`;
	if (existing) {
		const [agent] = await transaction<
			{ authorization_revision: string | null }[]
		>`select authorization_revision from platform.agents where id = ${authority.agentId} for share`;
		if (agent?.authorization_revision !== authority.authorizationRevision)
			return { outcome: "denied", reason: "agent_unavailable" };
		if (existing.request_digest !== request.requestDigest)
			return { outcome: "conflict", reason: "idempotency_conflict" };
		if (existing.status !== "completed") unavailable();
		const result = replayResult(existing.result);
		if (
			!(await personalRuntimeAdmissionAllowed(
				transaction,
				authority,
				result.conversationId,
			))
		)
			return { outcome: "denied", reason: "conversation_unavailable" };
		await requireReplay(transaction, result, request);
		await requireCurrentApiAdmission(
			transaction,
			authority,
			userDirectory,
			evaluationPolicy,
		);
		return { outcome: "replayed", result };
	}
	const agent = await readAgent(transaction, authority.agentId);
	const personalRuntime = await usesPersonalRuntimeAdmissionV1(
		transaction,
		authority.agentId,
	);
	if (agent.authorizationRevision !== authority.authorizationRevision)
		return { outcome: "denied", reason: "agent_unavailable" };
	const conversation = request.command.conversationId
		? await lockConversation(transaction, request.command.conversationId)
		: undefined;
	if (conversation && !matchesBinding(conversation, authority))
		return { outcome: "denied", reason: "conversation_unavailable" };
	if (
		!(await personalRuntimeAdmissionAllowed(
			transaction,
			authority,
			request.command.conversationId,
			true,
		))
	)
		return { outcome: "denied", reason: "conversation_unavailable" };
	const [queue] = await transaction<
		{ waiting_count: string; last_order: string | null }[]
	>`
		select count(*) filter (where status = 'waiting')::text as waiting_count,
			max(task_wait_order)::text as last_order
		from platform.conversation_executions where agent_id = ${authority.agentId}
	`;
	if (!queue) unavailable();
	const evaluation = authority.taskBoundary?.evaluation;
	if (evaluation) {
		const [configuration] = await transaction<
			{ revision: string }[]
		>`select current_configuration_revision::text as revision from platform.agents where id=${authority.agentId}`;
		if (
			!configuration ||
			+configuration.revision !== evaluation.configurationRevision
		)
			return { outcome: "denied", reason: "model_unavailable" };
	}
	const state: ConversationTaskAdmissionStateV1 = {
		...agent,
		...(personalRuntime ? { personalRuntime: true } : {}),
		// 任务续用已有会话时同样记录回退前的原选项显示名（G-07）。
		modelConfiguration: conversation
			? ((await withSelectedModelOption(
					transaction,
					authority.agentId,
					agent.modelConfiguration ?? undefined,
					conversation.selectedModelOptionId,
					readDisplayName,
				)) ?? null)
			: evaluation && agent.modelConfiguration && evaluation.modelOptionId
				? {
						...agent.modelConfiguration,
						defaultOptionId: evaluation.modelOptionId,
						defaultReasoningLevel:
							evaluation.reasoningLevel ??
							agent.modelConfiguration.defaultReasoningLevel,
					}
				: agent.modelConfiguration,
		conversation: conversation ?? null,
		waitingCount: safeInteger(queue.waiting_count, 0),
		lastWaitOrder: safeInteger(queue.last_order ?? "0", 0),
	};
	const decision = decide(state);
	if ("outcome" in decision) return decision;
	let plan = decision;
	if (plan.relayKeyBinding !== null) unavailable();
	const selected = await currentConversationExecutionRelayKeyBindingV1(
		transaction,
		{
			authority,
			modelOptionId: plan.modelOptionId,
			relayDirectory,
			confirmSavedPersonalRelayKey,
			userDirectory,
			personalApiAdmissionAuthority: authority.personalApiAdmissionAuthority,
		},
	);
	if (!selected) return { outcome: "denied", reason: "relay_key_unavailable" };
	if (selected.executionSource !== plan.executionSource) unavailable();
	const reservationId = await reserveIdempotency(transaction, {
		...scope,
		requestDigest: request.requestDigest,
		occurredAt: plan.acceptedAt,
	});
	if (!reservationId) unavailable();
	const admission =
		!personalRuntime && !conversation
			? await admitNewSessionSandboxV1(
					transaction,
					authority,
					parseSessionSandboxBindingV1(plan.sandbox),
					sessionSandboxReserves,
					workspaceCheckpointProfile,
					sdkSessionWriteApprovals,
				)
			: null;
	if (admission && admission.binding.sandboxId !== plan.sandbox?.sandboxId) {
		const adopted = decide({ ...state, newSandbox: admission.binding });
		if ("outcome" in adopted) unavailable();
		plan = adopted;
	}
	if (admission && !isDeepStrictEqual(plan.sandbox, admission.binding))
		unavailable();
	const statusEvent = plan.statusEvent;
	plan = { ...plan, relayKeyBinding: selected.relayKeyBinding };
	const finalCursor =
		plan.modelSelectionFallback?.timelineEvent.conversationCursor ??
		statusEvent.conversationCursor;
	if (
		(conversation && plan.conversationId !== conversation.conversationId) ||
		plan.createConversation !== !conversation ||
		plan.acceptedAt.getTime() >= plan.waitDeadline.getTime() ||
		plan.waitOrder !== state.lastWaitOrder + 1 ||
		plan.outbox.availability !== "after_dispatch" ||
		plan.outbox.id !== `conversation:turn:${plan.executionId}` ||
		plan.outbox.payload.conversationId !== plan.conversationId ||
		plan.outbox.payload.executionId !== plan.executionId ||
		plan.outbox.payload.messageId !== plan.messageId ||
		plan.outbox.payload.turnId !== plan.turnId ||
		plan.outbox.payload.sessionGeneration !==
			(conversation?.sessionGeneration ?? 1) ||
		statusEvent.conversationCursor !==
			(conversation?.lastConversationCursor ?? 0) + 1 ||
		(plan.modelSelectionFallback !== null &&
			plan.modelSelectionFallback.timelineEvent.conversationCursor !==
				statusEvent.conversationCursor + 1)
	)
		unavailable();
	const result: ConversationTaskSubmitResultV1 = {
		schemaVersion: 1,
		status: "accepted",
		conversationId: plan.conversationId,
		executionId: plan.executionId,
		messageId: plan.messageId,
	};
	if (plan.createConversation) {
		const binding = personalRuntime
			? null
			: parseSessionSandboxBindingV1(plan.sandbox);
		if (
			binding &&
			(binding.sessionId !== plan.conversationId ||
				binding.agentId !== authority.agentId ||
				binding.principal.kind !== principal.kind ||
				binding.principal.id !== principal.id ||
				binding.channelId !== authority.channelId ||
				binding.generation !== 1)
		)
			unavailable();
		await transaction`
			insert into platform.conversations
				(id, agent_id, actor_id, channel_id, principal_type, status, session_generation,
				 host_session_ref, authorization_revision, last_conversation_cursor,
				 selected_model_option_id, selected_reasoning_level, created_at, updated_at)
			values (${plan.conversationId}, ${authority.agentId}, ${authority.actorId},
				${authority.channelId}, ${principal.kind}, ${plan.conversationStatus}, 1, null, ${authority.authorizationRevision},
				${finalCursor}, ${plan.modelOptionId}, ${plan.reasoningLevel},
				${plan.acceptedAt}, ${plan.acceptedAt})
		`;
		if (binding)
			await insertSessionSandboxBinding(transaction, binding, {
				cold: admission?.profile === null,
				checkpointProfile: admission?.checkpointProfile,
				requestId: request.command.requestId,
				traceId: request.command.traceId,
				occurredAt: plan.acceptedAt,
			});
		if (admission)
			await adoptSessionSandboxReserveV1(transaction, admission, {
				requestId: request.command.requestId,
				traceId: request.command.traceId,
			});
	} else {
		await transaction`
			update platform.conversations
			set last_conversation_cursor = ${finalCursor},
				authorization_revision = ${authority.authorizationRevision},
				selected_model_option_id = ${plan.modelOptionId},
				selected_reasoning_level = ${plan.reasoningLevel},
				updated_at = ${plan.acceptedAt}
			where id = ${plan.conversationId}
		`;
	}
	if (!personalRuntime)
		await requestSessionSandboxResume(
			transaction,
			plan.conversationId,
			plan.acceptedAt,
		);
	const committedSandbox = await readSessionSandboxBinding(
		transaction,
		plan.conversationId,
	);
	if (personalRuntime ? committedSandbox !== undefined : !committedSandbox)
		unavailable();
	await transaction`
		insert into platform.conversation_executions
			(execution_id, conversation_id, sandbox_id, agent_id, actor_id, channel_id, principal_type,
			 turn_id, status, task_wait_order, task_wait_deadline, session_generation,
			 delivery_fence, authorization_revision, model_configuration_revision,
			 model_option_id, reasoning_level, execution_source, relay_key_purpose,
			 relay_key_subject_id, relay_key_id, relay_key_version, last_event_sequence,
			 created_at, updated_at)
		values (${plan.executionId}, ${plan.conversationId}, ${committedSandbox?.sandboxId ?? null}, ${authority.agentId},
			${authority.actorId}, ${authority.channelId}, ${principal.kind}, ${plan.turnId}, ${plan.executionStatus},
			${plan.waitOrder}, ${plan.waitDeadline}, ${plan.outbox.payload.sessionGeneration}, 0,
			${authority.authorizationRevision}, ${plan.modelConfigurationRevision},
			${plan.modelOptionId}, ${plan.reasoningLevel}, ${plan.executionSource},
			${plan.relayKeyBinding?.purpose ?? null}, ${plan.relayKeyBinding?.subjectId ?? null},
			${plan.relayKeyBinding?.keyId ?? null}, ${plan.relayKeyBinding?.keyVersion ?? null},
			${statusEvent.sequence},
			${plan.acceptedAt}, ${plan.acceptedAt})
	`;
	await transaction`
		insert into platform.conversation_events
			(event_id, conversation_id, execution_id, adapter_event_key, sequence,
			 conversation_cursor, event_type, event_payload, event_digest, source,
			 runtime_cursor, occurred_at)
		values (${statusEvent.eventId}, ${plan.conversationId}, ${plan.executionId},
			${`platform:${statusEvent.eventId}`}, ${statusEvent.sequence},
			${statusEvent.conversationCursor}, ${statusEvent.event.type},
			${transaction.json(statusEvent.event)},
			${createHash("sha256").update(JSON.stringify(statusEvent.event)).digest("hex")},
			'platform', null, ${plan.acceptedAt})
	`;
	await insertModelSelectionFallback(transaction, plan.modelSelectionFallback);
	await insertTaskAuthorization(transaction, {
		executionId: plan.executionId,
		boundary: authority.taskBoundary,
		traceId: request.command.traceId,
		requestId: request.command.requestId,
	});
	await transaction`
		insert into platform.conversation_messages
			(message_id, conversation_id, actor_id, role, text, execution_id,
			 status, created_at, updated_at)
		values (${plan.messageId}, ${plan.conversationId}, ${authority.actorId},
			'user', ${request.command.text}, ${plan.executionId}, ${plan.messageStatus},
			${plan.acceptedAt}, ${plan.acceptedAt})
	`;
	await transaction`
		insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id, trace_parent,
			 available_at, created_at, updated_at)
		values (${plan.outbox.id}, 'conversation',
			${plan.conversationId}, ${plan.outbox.operation},
			${transaction.json(plan.outbox.payload)},
			${request.command.traceId}, ${request.command.requestId},
			${request.command.traceParent ?? null},
			'infinity'::timestamptz, ${plan.acceptedAt}, ${plan.acceptedAt})
	`;
	await transaction`
		insert into platform.conversation_audit_events
			(id, conversation_id, execution_id, agent_id, actor_id, action,
			 trace_id, request_id, occurred_at)
		values (${randomUUID()}, ${plan.conversationId}, ${plan.executionId},
			${authority.agentId}, ${authority.actorId}, ${plan.auditAction},
			${request.command.traceId}, ${request.command.requestId}, ${plan.acceptedAt})
	`;
	await completeIdempotency(
		transaction,
		reservationId,
		result,
		plan.acceptedAt,
	);
	await requireCurrentApiAdmission(
		transaction,
		authority,
		userDirectory,
		evaluationPolicy,
	);
	return { outcome: "accepted", result };
}
