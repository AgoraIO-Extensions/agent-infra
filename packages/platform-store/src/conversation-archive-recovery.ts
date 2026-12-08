import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	AgentManagementStateV1,
	ConversationArchiveRecoveryQueryV1,
	ConversationArchiveRecoveryResultV1,
	ConversationArchiveTargetProofV1,
	ConversationDispatchClaimV1,
	ConversationExecutionAuthorityV1,
	TaskPrincipalV1,
	TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import {
	isTaskApplicationAuthorizationCurrentV1,
	isTaskAuthorizationCurrentV1,
	PersonalApiCredentialErrorV1,
	parseConversationArchiveStateV1,
	parseConversationArchiveTargetProofV1,
	parseStoredTaskAuthorizationBoundaryV1,
	parseTaskAuthorizationBoundaryV1,
	resolveCurrentPersonalApiUserV1,
} from "@agent-infra/platform-core";
import { agentManagementStateJsonSql } from "./agent-management-state-sql.js";
import {
	readCurrentTaskApiUseGrantV1,
	readCurrentTaskApplicationV1,
} from "./application-task-authorization.js";
import {
	type ConversationRow,
	type DispatchState,
	type ExecutionRow,
	executionPrincipalProjection,
	type OutboxRow,
	requireSafeCounter,
	type Transaction,
} from "./conversation-dispatch-common.js";
import {
	bindingMatches,
	lockConversation,
	lockExecution,
	lockOutbox,
	readGenerationIsolation,
} from "./conversation-dispatch-sql.js";
import {
	exactPayload,
	isTurn,
	operation,
	terminal,
} from "./conversation-dispatch-validation.js";

export const archiveRecoveryOperation = "conversation.archive.recovery.v1";
export const archiveRecoveryScope = "conversation_archive_recovery";

export async function readLatestArchive(
	tx: Transaction,
	executionId: string,
	agentId: string,
) {
	const prefix = `conversation.archive:${executionId}:`;
	const [last] = await tx<
		{
			details: {
				binding: unknown;
				archive: unknown;
				pendingCursor?: string | null;
			};
		}[]
	>`
		select details from platform.audit_events
		where target_type='execution' and target_id=${executionId} and agent_id=${agentId}
			and action='conversation.archive.observed'
			and id >= ${prefix} and id < ${prefix + "~"} order by id desc limit 1
	`;
	return (
		last && {
			...last.details,
			archive: parseConversationArchiveStateV1(last.details.archive),
		}
	);
}

export function archiveTurnCanBeResumed(
	conversation: ConversationRow,
	execution: ExecutionRow,
) {
	return (
		terminal(execution.status) &&
		execution.runtime_submit_protocol === "v4" &&
		Boolean(
			conversation.sandbox &&
				conversation.host_session_ref &&
				execution.original_operation_digest,
		) &&
		execution.accepted_original_host_session_ref ===
			conversation.host_session_ref
	);
}

export async function refuseInvalidArchiveIntents(
	tx: Transaction,
	outbox: OutboxRow,
	workerId: string,
) {
	await tx`
		with refused as (
			update platform.outbox_items set status='failed', lease_owner=null, lease_expires_at=null,
				updated_at=clock_timestamp()
			where scope_type=${archiveRecoveryScope} and scope_id=${outbox.id}
				and operation=${archiveRecoveryOperation} and status in ('pending','processing')
			returning id,payload,trace_id,request_id
		)
		insert into platform.audit_events(id,trace_id,actor_type,actor_id,action,target_type,target_id,
			outcome,request_id,agent_id,details)
		select id||':refused',trace_id,'system',${workerId},'conversation.archive.recovery.refused',
			'execution',payload->>'executionId','failed',request_id,payload->'boundary'->>'agentId',
			jsonb_build_object('intentId',id,'reason','ORIGINAL_BINDING_STALE') from refused
	`;
}

class ArchiveRecoveryReadChanged extends Error {}

export async function stageArchiveRecovery(
	tx: Transaction,
	query: ConversationArchiveRecoveryQueryV1,
	authority: ConversationExecutionAuthorityV1,
	writeEnabled: boolean,
	revalidateRead: () => Promise<ConversationExecutionAuthorityV1 | undefined>,
): Promise<ConversationArchiveRecoveryResultV1> {
	if (!authority.taskBoundary) return { outcome: "denied" };
	const boundary = parseTaskAuthorizationBoundaryV1(authority.taskBoundary);
	await tx`lock table platform.platform_user_disables in share mode`;
	const [agent] = await tx<{ authorization_revision: string }[]>`
		select authorization_revision from platform.agents
		where id=${authority.agentId} for share
	`;
	const conversation = await lockConversation(tx, query.conversationId);
	if (
		!agent ||
		agent.authorization_revision !== authority.authorizationRevision ||
		!conversation ||
		conversation.agent_id !== authority.agentId ||
		conversation.actor_id !== authority.actorId ||
		conversation.principal_type !== boundary.principal.kind ||
		boundary.principal.id !== authority.actorId ||
		conversation.channel_id !== authority.channelId ||
		boundary.agentId !== authority.agentId ||
		boundary.channelId !== authority.channelId ||
		boundary.agentAuthorizationRevision !== authority.authorizationRevision
	)
		return { outcome: "denied" };
	if (boundary.principal.kind === "user") {
		const [disabled] = await tx`
			select 1 from platform.platform_user_disables where user_id=${authority.actorId}
		`;
		if (disabled) return { outcome: "denied" };
	}
	const origins = await tx<{ id: string }[]>`
		select id from platform.outbox_items
		where scope_type='conversation' and scope_id=${query.conversationId}
			and id in (${`conversation:turn:${query.executionId}`},${`conversation:regenerate:${query.executionId}`})
		order by id
	`;
	if (origins.length !== 1) return { outcome: "denied" };
	const [origin] = origins;
	if (!origin) return { outcome: "denied" };
	const original = await lockOutbox(tx, origin.id, conversation.id);
	const execution = await lockExecution(tx, conversation.id, query.executionId);
	if (!execution || !original) return { outcome: "denied" };
	const originalOperation = operation(original.operation);
	const originalPayload =
		originalOperation && exactPayload(original.payload, originalOperation);
	const principal = executionPrincipalProjection(execution);
	if (
		!originalOperation ||
		!isTurn(originalOperation) ||
		!originalPayload ||
		originalPayload.metadataRecovery ||
		!bindingMatches(original, originalPayload, conversation, execution) ||
		principal.kind !== boundary.principal.kind ||
		principal.id !== boundary.principal.id
	)
		return { outcome: "denied" };

	const currentReadBoundary = async () => {
		const current = await revalidateRead();
		const fresh = current?.taskBoundary;
		if (
			!current ||
			!fresh ||
			current.agentId !== execution.agent_id ||
			current.actorId !== principal.id ||
			current.channelId !== execution.channel_id ||
			current.authorizationRevision !== agent.authorization_revision ||
			fresh.principal.kind !== principal.kind ||
			fresh.principal.id !== principal.id ||
			fresh.agentId !== execution.agent_id ||
			fresh.channelId !== execution.channel_id ||
			fresh.agentAuthorizationRevision !== agent.authorization_revision
		)
			return undefined;
		return fresh;
	};
	const authorizedOutcome = async (
		result: ConversationArchiveRecoveryResultV1,
	): Promise<ConversationArchiveRecoveryResultV1> =>
		(await currentReadBoundary()) ? result : { outcome: "denied" };

	const { failureRef, failureRevision, idempotencyKey } = query.purpose;
	const id = `conversation.archive.recovery:${createHash("sha256")
		.update(
			JSON.stringify([
				conversation.id,
				principal.kind,
				principal.id,
				idempotencyKey,
			]),
		)
		.digest("hex")}`;
	const [prior] = await tx<{ payload: Record<string, unknown> }[]>`
		select payload from platform.outbox_items
		where id=${id} and scope_type=${archiveRecoveryScope} and operation=${archiveRecoveryOperation}
	`;
	if (prior) {
		return authorizedOutcome(
			prior.payload.itemId === original.id &&
				prior.payload.failureRef === failureRef &&
				prior.payload.failureRevision === failureRevision
				? { outcome: "coalesced", recoveryRef: id }
				: { outcome: "conflict" },
		);
	}
	if (!writeEnabled) return authorizedOutcome({ outcome: "not_applicable" });

	const last = await readLatestArchive(
		tx,
		execution.execution_id,
		execution.agent_id,
	);
	if (
		original.status !== "failed" ||
		!archiveTurnCanBeResumed(conversation, execution) ||
		(await readGenerationIsolation(
			tx,
			conversation.id,
			requireSafeCounter(conversation.session_generation, 1),
		)) ||
		!last ||
		last.archive.status !== "unavailable"
	)
		return authorizedOutcome({ outcome: "not_applicable" });
	if (
		last.archive.ref !== failureRef ||
		last.archive.revision !== failureRevision
	)
		return authorizedOutcome({ outcome: "conflict" });
	const [activeIntent] = await tx`
		select 1 from platform.outbox_items
		where scope_type=${archiveRecoveryScope} and scope_id=${original.id}
			and operation=${archiveRecoveryOperation} and status in ('pending','processing')
		limit 1
	`;
	if (activeIntent) return authorizedOutcome({ outcome: "conflict" });
	const currentBoundary = await currentReadBoundary();
	if (!currentBoundary) return { outcome: "denied" };
	const payload = {
		schemaVersion: 1,
		readinessVersion: 2,
		itemId: original.id,
		executionId: execution.execution_id,
		conversationId: conversation.id,
		failureRef,
		failureRevision,
		failedOutboxFence: requireSafeCounter(original.delivery_fence),
		boundary: { ...currentBoundary },
	};
	try {
		await tx.savepoint(async (write) => {
			await write`
				insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id)
				values (${id},${archiveRecoveryScope},${original.id},${archiveRecoveryOperation},${write.json(payload as unknown as Parameters<typeof write.json>[0])},${original.trace_id},${original.request_id})
			`;
			await write`
				insert into platform.audit_events
					(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
				values (${id},${original.trace_id},${principal.kind},${principal.id},${archiveRecoveryOperation},
					'execution',${execution.execution_id},'succeeded',${original.request_id},${execution.agent_id},
					${write.json({ itemId: original.id, failureRef, failureRevision })})
			`;
			// Both inserts can wait. A stale decision rolls back the intent and its audit together.
			if (!isDeepStrictEqual(await currentReadBoundary(), currentBoundary))
				throw new ArchiveRecoveryReadChanged();
		});
	} catch (error) {
		if (error instanceof ArchiveRecoveryReadChanged)
			return { outcome: "denied" };
		throw error;
	}
	return { outcome: "scheduled", recoveryRef: id };
}

type ArchiveIntent = {
	id: string;
	status: string;
	lease_owner: string | null;
	fence: string;
	fresh: boolean;
	lease_expires_at: Date | null;
	payload: {
		schemaVersion?: number;
		itemId: string;
		executionId: string;
		conversationId: string;
		failureRef: string;
		failureRevision: number;
		readinessVersion?: number;
		failedOutboxFence: number;
		boundary: unknown;
	};
};

async function readIntent(tx: Transaction, itemId: string, intentId?: string) {
	const [intent] = await tx<ArchiveIntent[]>`
		select id,status,lease_owner,delivery_fence::text as fence,payload,lease_expires_at,
			lease_expires_at > clock_timestamp() as fresh
		from platform.outbox_items
		where scope_type=${archiveRecoveryScope} and scope_id=${itemId}
			and operation=${archiveRecoveryOperation}
			and (${intentId ?? null}::text is null and status in ('pending','processing') or id=${intentId ?? null})
		order by id limit 1 for update
	`;
	return intent;
}

async function openArchiveRoundMatches(
	tx: Transaction,
	intent: ArchiveIntent | undefined,
	last: Awaited<ReturnType<typeof readLatestArchive>>,
	state: DispatchState,
) {
	const { outbox, conversation, execution } = state;
	const payload = intent?.payload;
	const binding = last?.binding;
	if (
		intent?.status !== "succeeded" ||
		payload?.schemaVersion !== 1 ||
		payload.readinessVersion !== 2 ||
		payload.itemId !== outbox.id ||
		payload.conversationId !== conversation.id ||
		payload.executionId !== execution.execution_id ||
		typeof payload.failureRef !== "string" ||
		!payload.failureRef ||
		!Number.isSafeInteger(payload.failureRevision) ||
		payload.failureRevision < 1 ||
		!last ||
		!binding ||
		typeof binding !== "object" ||
		!("itemId" in binding) ||
		binding.itemId !== outbox.id ||
		!("executionId" in binding) ||
		binding.executionId !== execution.execution_id ||
		last.archive.status !== "pending" ||
		last.archive.ref !== intent.id ||
		last.archive.revision <= payload.failureRevision
	)
		return false;
	const failureAuditId = `conversation.archive:${execution.execution_id}:${String(payload.failureRevision).padStart(16, "0")}`;
	const [failedRound] = await tx`
		select 1 from platform.audit_events
		where id=${failureAuditId} and target_type='execution' and target_id=${execution.execution_id}
			and agent_id=${execution.agent_id} and action='conversation.archive.observed'
			and details->'archive'->>'ref'=${payload.failureRef}
			and details->'archive'->>'status'='unavailable'
			and details->'binding'->>'itemId'=${outbox.id}
	`;
	return Boolean(failedRound);
}

/** Claim must never consume a lease or fence for a stale or unsupported round. */
export async function openArchiveRoundCanBeClaimed(
	tx: Transaction,
	state: DispatchState,
	intentId: string,
) {
	if (!archiveTurnCanBeResumed(state.conversation, state.execution))
		return false;
	const intent = await readIntent(tx, state.outbox.id, intentId);
	const last = await readLatestArchive(
		tx,
		state.execution.execution_id,
		state.execution.agent_id,
	);
	return openArchiveRoundMatches(tx, intent, last, state);
}

export async function hasPendingArchiveRecovery(
	tx: Transaction,
	itemId: string,
) {
	const [intent] = await tx`
		select 1 from platform.outbox_items
		where scope_type=${archiveRecoveryScope} and scope_id=${itemId} and operation=${archiveRecoveryOperation}
			and payload->'readinessVersion' = '2'::jsonb
			and status in ('pending','processing') limit 1
	`;
	return Boolean(intent);
}

export async function claimArchivePreflight(
	tx: Transaction,
	original: OutboxRow,
	workerId: string,
	leaseDurationMs: number,
) {
	const intent = await readIntent(tx, original.id);
	if (
		intent?.payload.readinessVersion !== 2 ||
		(intent.status === "processing" && intent.fresh)
	)
		return undefined;
	const [lease] = await tx<{ fence: string }[]>`
		update platform.outbox_items
		set status='processing', lease_owner=${workerId}, attempt_count=attempt_count+1,
			delivery_fence=delivery_fence+1, updated_at=clock_timestamp(),
			lease_expires_at=clock_timestamp()+(${leaseDurationMs}::bigint * interval '1 millisecond')
		where id=${intent.id} and delivery_fence=${intent.fence}
		returning delivery_fence::text as fence
	`;
	return (
		lease && {
			intentId: intent.id,
			preflightFence: requireSafeCounter(lease.fence, 1),
		}
	);
}

export async function lockArchiveRecoveryGovernance(
	tx: Transaction,
	intentId: string,
) {
	await tx`lock table platform.platform_user_disables in share mode`;
	await tx`
		select a.id from platform.platform_applications a
		join platform.outbox_items i on i.payload->'boundary'->'principal'->>'id'=a.id
		where i.id=${intentId} and i.payload->'boundary'->'principal'->>'kind'='application' for share of a
	`;
	await tx`
		select g.principal_id from platform.agent_principal_grants g
		join platform.outbox_items i on i.payload->'boundary'->'principal'->>'id'=g.principal_id
			and i.payload->'boundary'->'principal'->>'kind'=g.principal_type
			and i.payload->'boundary'->>'agentId'=g.agent_id
		where i.id=${intentId} and g.grant_type='use' for share of g
	`;
	await tx`
		select a.id from platform.agents a
		join platform.outbox_items i on i.payload->'boundary'->>'agentId'=a.id
		where i.id=${intentId} for share of a
	`;
}

/** Hold revocation locks before Conversation and the dispatch lease when persisting an event. */
export async function lockArchiveEventGovernance(
	tx: Transaction,
	itemId: string | undefined,
) {
	if (!itemId) return;
	const [outbox] = await tx<{ intent_id: string | null }[]>`
		select payload->>'archiveRecoveryIntentId' as intent_id
		from platform.outbox_items where id=${itemId} and scope_type='conversation'
	`;
	if (outbox?.intent_id)
		await lockArchiveRecoveryGovernance(tx, outbox.intent_id);
	return outbox?.intent_id ?? undefined;
}

export async function revalidateArchiveEvent(
	tx: Transaction,
	input: {
		itemId: string;
		conversationId: string;
		executionId: string;
		sessionGeneration: number;
		deliveryFence: number;
		intentId: string;
		archiveTarget: ConversationArchiveTargetProofV1;
	},
	directory: TaskUserDirectoryV1 | undefined,
) {
	const outbox = await lockOutbox(tx, input.itemId, input.conversationId);
	const conversation = await lockConversation(tx, input.conversationId);
	const execution = await lockExecution(
		tx,
		input.conversationId,
		input.executionId,
	);
	if (
		!outbox ||
		!conversation ||
		!execution ||
		requireSafeCounter(conversation.session_generation, 1) !==
			input.sessionGeneration ||
		requireSafeCounter(execution.session_generation, 1) !==
			input.sessionGeneration
	)
		return false;
	return Boolean(
		await readBoundArchiveRecovery(
			tx,
			{ outbox, conversation, execution },
			{
				itemId: input.itemId,
				conversationId: input.conversationId,
				executionId: input.executionId,
				sessionGeneration: input.sessionGeneration,
				executionDeliveryFence: input.deliveryFence,
				agentId: execution.agent_id,
				channelId: execution.channel_id,
				turnId: execution.turn_id,
				executionStatus: execution.status,
				hostSessionRef: conversation.host_session_ref,
				deliveryFence: requireSafeCounter(outbox.delivery_fence, 1),
				leaseOwner: outbox.lease_owner ?? "",
				sandbox: conversation.sandbox,
				archiveRecovery: { intentId: input.intentId },
			},
			directory,
			input.archiveTarget,
		),
	);
}

export async function archiveIntentAuthorityCurrent(
	tx: Transaction,
	storedBoundary: unknown,
	principal: TaskPrincipalV1,
	directory: TaskUserDirectoryV1 | undefined,
) {
	const boundary = parseStoredTaskAuthorizationBoundaryV1(storedBoundary);
	const [management] = await tx<
		{ agent: AgentManagementStateV1; revision: string | null }[]
	>`
		select ${tx.unsafe(agentManagementStateJsonSql("a"))} as agent, g.authorization_revision as revision
		from platform.agent_applications a join platform.agents g on g.id=a.agent_id
		where a.agent_id=${boundary.agentId}
	`;
	if (
		!management ||
		management.revision !== boundary.agentAuthorizationRevision
	)
		return false;
	if (principal.kind === "application") {
		const application = await readCurrentTaskApplicationV1(tx, {
			applicationId: principal.id,
			agentId: boundary.agentId,
		});
		if (
			!application ||
			!isTaskApplicationAuthorizationCurrentV1({
				boundary,
				application,
				agent: management.agent,
			})
		)
			return false;
	} else {
		const [disabled] =
			await tx`select 1 from platform.platform_user_disables where user_id=${principal.id}`;
		if (disabled) return false;
		const useGrant = await readCurrentTaskApiUseGrantV1(tx, {
			principal,
			agentId: boundary.agentId,
		});
		let user: Awaited<ReturnType<typeof resolveCurrentPersonalApiUserV1>>;
		try {
			user = await resolveCurrentPersonalApiUserV1(directory, principal.id);
		} catch (error) {
			if (
				error instanceof PersonalApiCredentialErrorV1 &&
				error.code === "forbidden"
			)
				return false;
			throw error;
		}
		if (
			!isTaskAuthorizationCurrentV1({
				boundary,
				user,
				useGrant,
				agent: management.agent,
			})
		)
			return false;
	}
	return true;
}

/** Sample the clock against the original locked lease, even after a settlement CAS. */
export async function readArchiveLeaseClock(
	tx: Transaction,
	leaseExpiresAt: Date | null,
): Promise<number | undefined> {
	const [lease] = await tx<{ now_ms: number; active: boolean | null }[]>`
		with sample as (select clock_timestamp() as observed_at)
		select floor(extract(epoch from observed_at) * 1000)::float8 as now_ms,
			${leaseExpiresAt}::timestamptz > observed_at as active from sample
	`;
	return lease?.active ? lease.now_ms : undefined;
}

export async function readBoundArchiveRecovery(
	tx: Transaction,
	state: DispatchState,
	claim: Pick<
		ConversationDispatchClaimV1,
		| "itemId"
		| "conversationId"
		| "executionId"
		| "sessionGeneration"
		| "deliveryFence"
		| "executionDeliveryFence"
		| "agentId"
		| "channelId"
		| "turnId"
		| "executionStatus"
		| "hostSessionRef"
		| "sandbox"
		| "sandboxResourceFence"
		| "leaseOwner"
		| "archiveRecovery"
	>,
	directory: TaskUserDirectoryV1 | undefined,
	archiveTarget?: ConversationArchiveTargetProofV1,
) {
	const recovery = claim.archiveRecovery;
	if (!recovery) return undefined;
	const { execution, conversation, outbox } = state;
	const intent = await readIntent(tx, claim.itemId, recovery.intentId);
	if (
		!intent ||
		intent.payload.readinessVersion !== 2 ||
		intent.payload.executionId !== claim.executionId ||
		intent.payload.conversationId !== claim.conversationId ||
		intent.payload.itemId !== claim.itemId ||
		!conversation.sandbox ||
		!isDeepStrictEqual(claim.sandbox, conversation.sandbox) ||
		!claim.hostSessionRef ||
		claim.hostSessionRef !== conversation.host_session_ref ||
		execution.accepted_original_host_session_ref !== claim.hostSessionRef ||
		execution.runtime_submit_protocol !== "v4" ||
		!execution.original_operation_digest ||
		execution.status !== claim.executionStatus ||
		requireSafeCounter(execution.delivery_fence, 1) !==
			claim.executionDeliveryFence ||
		(await readGenerationIsolation(
			tx,
			claim.conversationId,
			claim.sessionGeneration,
		))
	)
		return undefined;
	const boundary = parseStoredTaskAuthorizationBoundaryV1(
		intent.payload.boundary,
	);
	const principal = executionPrincipalProjection(execution);
	if (
		boundary.principal.kind !== principal.kind ||
		boundary.principal.id !== principal.id ||
		boundary.agentId !== execution.agent_id ||
		boundary.channelId !== execution.channel_id
	)
		return undefined;
	const last = await readLatestArchive(tx, claim.executionId, claim.agentId);
	const binding = last?.binding;
	if (
		!last ||
		!binding ||
		typeof binding !== "object" ||
		!("itemId" in binding)
	)
		return undefined;
	const [allocation] = await tx<
		{
			name: string;
			namespace: string | null;
			pvc: unknown;
			desired_state: string;
			observation: {
				resources?: readonly {
					kind: string;
					uid: string;
					name: string;
					namespace: string;
				}[];
			} | null;
			fence: string;
		}[]
	>`
		select desired_state, resource_observation as observation, resource_name as name, resource_policy->>'namespace' as namespace, resource_fence::text as fence,
			(select jsonb_build_object('name',r->>'name','namespace',r->>'namespace','uid',r->>'uid')
			 from jsonb_array_elements(resource_observation->'resources') r where r->>'kind'='PersistentVolumeClaim' limit 1) as pvc
		from platform.session_sandbox_allocations
		where sandbox_id=${conversation.sandbox.sandboxId} and conversation_id=${conversation.id}
			and agent_id=${claim.agentId} and session_generation=${claim.sessionGeneration} for share
	`;
	const expected = {
		itemId: claim.itemId,
		principal,
		agentId: claim.agentId,
		conversationId: claim.conversationId,
		executionId: claim.executionId,
		turnId: claim.turnId,
		channelId: claim.channelId,
		sandbox: conversation.sandbox,
		generation: claim.sessionGeneration,
		executionFence: claim.executionDeliveryFence,
		hostSessionRef: claim.hostSessionRef,
		requestDigest: execution.original_operation_digest,
		businessStatus: execution.status,
	};
	const priorBinding = binding as Record<string, unknown>;
	if (
		!allocation ||
		Object.entries(expected).some(
			([key, value]) => !isDeepStrictEqual(priorBinding[key], value),
		) ||
		!isDeepStrictEqual(
			priorBinding.pvcLocation ??
				(priorBinding.pvc &&
				typeof priorBinding.pvc === "object" &&
				"name" in priorBinding.pvc &&
				"namespace" in priorBinding.pvc
					? {
							name: priorBinding.pvc.name,
							namespace: priorBinding.pvc.namespace,
						}
					: undefined),
			{
				name: allocation.name,
				namespace: allocation.namespace,
			},
		) ||
		!isDeepStrictEqual(priorBinding.pvc, allocation.pvc) ||
		(claim.sandboxResourceFence !== undefined &&
			requireSafeCounter(allocation.fence) !== claim.sandboxResourceFence)
	)
		return undefined;
	if (archiveTarget) {
		const proved = parseConversationArchiveTargetProofV1(archiveTarget);
		if (proved.resourceFence !== requireSafeCounter(allocation.fence, 1))
			return undefined;
		if (proved.sourceResourceFence !== proved.resourceFence) {
			const [source] = await tx<
				{
					source: {
						resourceFence?: number;
						sandbox?: unknown;
						observation?: unknown;
					};
				}[]
			>`
				select payload->'lifecycle'->'source' as source from platform.outbox_items
				where scope_type='conversation' and scope_id=${claim.conversationId}
					and operation='conversation.sandbox.reconcile.v1'
					and payload->'lifecycle'->>'stopReceipt' is null
					and payload->'lifecycle'->>'preparation' is null limit 1 for share
			`;
			if (
				allocation.desired_state !== "stopped" ||
				source?.source?.resourceFence !== proved.sourceResourceFence ||
				!isDeepStrictEqual(source.source.sandbox, conversation.sandbox) ||
				!isDeepStrictEqual(source.source.observation, allocation.observation)
			)
				return undefined;
		} else if (allocation.desired_state !== "running") return undefined;
		const belongsToTarget = (
			resource: { uid: string; name: string; namespace: string },
			uid: string,
		) =>
			resource.uid === uid &&
			resource.name === allocation.name &&
			resource.namespace === allocation.namespace;
		const pods =
			allocation.observation?.resources?.filter(
				(resource) => resource.kind === "Pod",
			) ?? [];
		const pvcs =
			allocation.observation?.resources?.filter(
				(resource) => resource.kind === "PersistentVolumeClaim",
			) ?? [];
		if (
			pods.length !== 1 ||
			!pods.every((resource) => belongsToTarget(resource, proved.podUid)) ||
			(proved.pvcUid === null
				? pvcs.length !== 0
				: pvcs.length !== 1 ||
					!pvcs.some(
						(resource) =>
							resource.uid === proved.pvcUid &&
							resource.name === allocation.name &&
							resource.namespace === allocation.namespace,
					))
		)
			return undefined;
	}
	const preflight =
		recovery.preflightFence !== undefined && outbox.status === "failed";
	if (preflight) {
		if (
			intent.status !== "processing" ||
			intent.lease_owner !== claim.leaseOwner ||
			requireSafeCounter(intent.fence, 1) !== recovery.preflightFence ||
			intent.payload.failedOutboxFence !==
				requireSafeCounter(outbox.delivery_fence) ||
			claim.deliveryFence !== intent.payload.failedOutboxFence + 1 ||
			last.archive.status !== "unavailable" ||
			last.archive.ref !== intent.payload.failureRef ||
			last.archive.revision !== intent.payload.failureRevision
		)
			return undefined;
	} else if (!(await openArchiveRoundMatches(tx, intent, last, state)))
		return undefined;
	if (
		!(await archiveIntentAuthorityCurrent(
			tx,
			intent.payload.boundary,
			principal,
			directory,
		))
	)
		return undefined;
	// Both lease rows are already locked. Check the clock without another table read.
	const leaseExpiresAt = preflight
		? intent.lease_expires_at
		: outbox.lease_expires_at;
	if ((await readArchiveLeaseClock(tx, leaseExpiresAt)) === undefined)
		return undefined;
	return { intent, last, priorBinding };
}
