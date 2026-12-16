import { randomUUID } from "node:crypto";
import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import type { SessionSandboxReserveConfigurationV1 } from "@agent-infra/platform-core";
import {
	ConversationExecutionError,
	conversationAttachmentMergeWindowMsV1,
	createConversationExecutionUseCaseV1,
	createWecomAuthorizationV1,
	isWecomMediaRejectionV1,
	parseCurrentTaskUserV1,
	parseTaskAuthorizationBoundaryV1,
	sameWecomConnectionAuthorizationFactV1,
	type TaskAuthorizationBoundaryV1,
	type TaskUserDirectoryV1,
	type WecomAcceptancePlanV1,
	type WecomAcceptanceV1,
	type WecomAuthorityStateV1,
	type WecomAuthorityV1,
	type WecomBusyNoticeReservationV1,
	type WecomBusyNoticeV1,
	type WecomChannelStorePortV1,
	type WecomConnectionAuthorizationFactV1,
	type WecomConnectionAuthorizationPortV1,
	type WecomConversationPreparationV1,
	type WecomDeliveryClaimV1,
	type WecomDeliveryStatusV1,
	type WecomDeliveryStorePortV1,
	type WecomIdentityPortV1,
	type WecomMediaProgressStatusV1,
	type WecomMediaRejectionV1,
	type WecomOutboundMediaV1,
	type WecomProgressCandidateV1,
	type WecomProgressSnapshotV1,
	type WecomProgressStorePortV1,
	type WecomQueueNoticeStorePortV1,
	type WecomQueueNoticeV1,
	type WecomReceiptStatusV1,
	type WecomScopeV1,
	type WecomStopStateV1,
	wecomConversationKeyForRotationV1,
	wecomNativeStreamSafeDurationMsV1,
	wecomReplyTimeoutNoticeLeadMsV1,
} from "@agent-infra/platform-core";
import { decodeVersionedAgentConfigurationRecord } from "./agent-configuration-record.js";
import { PostgresAgentManagementTransactionV1 } from "./agent-management.js";
import { agentManagementStateJsonSql } from "./agent-management-state-sql.js";
import {
	bindingMatches,
	cancelStoppedTurn,
	executionUnsent,
	failPendingSupplements,
	failUnsentTurn,
	lockConversation,
	lockExecution,
	lockUnleasedExecutionOutbox,
	readStop,
} from "./conversation-dispatch-sql.js";
import { recordTaskStatus } from "./conversation-dispatch-task.js";
import {
	exactPayload,
	isTurn,
	operation,
} from "./conversation-dispatch-validation.js";
import { PostgresConversationExecutionTransactionV1 } from "./conversation-execution.js";
import type { ConfirmSavedPersonalRelayKeyV1 } from "./conversation-execution-key.js";
import { createIdempotencyScopeId } from "./conversation-execution-sql.js";
import {
	type ExecutionFailureFactRowV1,
	executionFailureFactsSql,
	executionFailureFactsV1,
} from "./execution-failure-facts.js";
import postgres from "./observed-postgres.js";
import {
	awaitTaskAuthorizationDependencyV1,
	awaitTaskAuthorizationQueryV1,
} from "./personal-api-task-durable-use.js";
import {
	recordTaskSystemControlInTransactionV1,
	TaskAuthorizationStoreError,
} from "./task-authorization.js";

class WecomAuthorizationRevoked extends Error {}
class WecomAuthorizationDenied extends Error {}

async function revokeUserTasksInTransaction(
	transaction: postgres.TransactionSql,
	userId: string,
	metadata: { workerId: string; traceId: string; requestId: string },
	signal: AbortSignal,
) {
	const targets = await awaitTaskAuthorizationQueryV1(
		transaction<
			{
				execution_id: string;
				authorization_record_id: string;
				agent_id: string;
			}[]
		>`select e.execution_id, r.id as authorization_record_id, e.agent_id
		  from platform.conversation_executions e
		  join platform.task_authorization_records r on r.execution_id=e.execution_id
		 where e.actor_id=${userId} and e.principal_type='user'
		   and e.status in ('waiting','submitted','processing','unknown')
		 order by e.agent_id,e.conversation_id,e.execution_id,r.id`,
		signal,
	);
	for (const agentId of [
		...new Set(targets.map((target) => target.agent_id)),
	].sort())
		await awaitTaskAuthorizationQueryV1(
			transaction`select id from platform.agents where id=${agentId} for key share`,
			signal,
		);
	for (const target of targets) {
		signal.throwIfAborted();
		await recordTaskSystemControlInTransactionV1(transaction, {
			executionId: target.execution_id,
			authorizationRecordId: target.authorization_record_id,
			reason: "authorization_revoked",
			workerId: metadata.workerId,
			traceId: metadata.traceId,
			requestId: metadata.requestId,
		});
	}
}

async function audit(
	sql: postgres.Sql | postgres.TransactionSql,
	eventKey: string,
	action: string,
	metadata: { agentId: string; actorId?: string },
	component: "platform-api" | "platform-worker",
	signal?: AbortSignal,
) {
	const principal = metadata.actorId
		? { kind: "user", id: metadata.actorId }
		: { kind: "unknown", id: "unknown" };
	const outcome =
		action === "denied" ||
		action === "conflict" ||
		action === "conversation_unavailable" ||
		action === "media_rejected"
			? "rejected"
			: ["failed", "unavailable", "unknown", "expired"].includes(action)
				? "failed"
				: "succeeded";
	const query = sql`insert into platform.audit_events (id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,agent_id,details) values (${randomUUID()},${eventKey},'system',${component},${`wecom.${action}`},'agent',${metadata.agentId},${outcome},${eventKey},${metadata.agentId},${sql.json({ originalPrincipal: principal, component, receiptId: eventKey, status: action })})`;
	await (signal ? awaitTaskAuthorizationQueryV1(query, signal) : query);
}

/**
 * #3229：回执结束（或发送中断转为 unknown）时收拢媒体进度：已开始但没有结果的媒体保持未确认
 * （unknown），尚未开始的媒体不再发送（failed）。
 */
async function settleReceiptMedia(
	sql: postgres.Sql | postgres.TransactionSql,
	receiptIds: readonly string[],
) {
	await sql`update platform.wecom_receipt_media set status=case when status='sending' then 'unknown' else 'failed' end,updated_at=now() where receipt_id in ${sql(receiptIds)} and status in ('pending','sending')`;
}

interface Row {
	id: string;
	request_digest: string;
	scope: WecomScopeV1;
	actor_id: string;
	task_boundary: TaskAuthorizationBoundaryV1;
	channel_revision: string;
	authorization_revision: string;
	connection_authorization_fact: WecomConnectionAuthorizationFactV1 | null;
	acceptance_status:
		| "accepted"
		| "busy"
		| "unavailable"
		| "new_conversation"
		| "busy_mode"
		| "media_rejected";
	busy_mode: "interrupt" | "steer" | "queue" | null;
	busy_command: "query" | "set" | "invalid" | null;
	conversation_id: string | null;
	execution_id: string | null;
	reply_handle: string;
	expires_at: Date;
	stream_status: string;
	stream_revalidation_notice: boolean | null;
	connection_bot_id: string | null;
	connection_fence: string | null;
	delivery_status: WecomDeliveryStatusV1;
	fence: number;
	media_rejection_reason: string | null;
	media_rejection_max_bytes: string | null;
}
function receipt(row: Row) {
	return {
		receiptId: row.id,
		status: row.acceptance_status,
		conversationId: row.conversation_id,
		executionId: row.execution_id,
		...(row.busy_mode
			? { busyMode: row.busy_mode as "interrupt" | "steer" | "queue" }
			: {}),
		...(row.busy_command
			? { busyCommand: row.busy_command as "query" | "set" | "invalid" }
			: {}),
	};
}
/** #3227：媒体拒绝回执的原因；数据库约束之外再校验一次，不认识的值按接收失败说明。 */
function readMediaRejection(
	row: Pick<Row, "media_rejection_reason" | "media_rejection_max_bytes">,
): WecomMediaRejectionV1 {
	const value = {
		reason: row.media_rejection_reason,
		maxBytes:
			row.media_rejection_max_bytes === null
				? null
				: Number(row.media_rejection_max_bytes),
	};
	return isWecomMediaRejectionV1(value)
		? value
		: { reason: "failed", maxBytes: null };
}
/** 末条正文承担批次回复。纯附件批次由末条附件承担，同一选择用于进度、结果和文件。 */
function answerReceipt(sql: postgres.ISql) {
	return sql`(select candidate.id, coalesce(m.text <> '',false) as has_text
		from platform.wecom_receipts candidate
		left join platform.idempotency_records i on i.scope_type='conversation'
			and i.scope_id=candidate.conversation_id and i.actor_id=candidate.actor_id
			and i.command_type='message' and i.idempotency_key=candidate.id and i.status='completed'
		left join platform.conversation_messages m on m.message_id=i.result->>'messageId'
			and m.execution_id=candidate.execution_id and m.conversation_id=candidate.conversation_id
		where candidate.execution_id=r.execution_id and candidate.acceptance_status='accepted'
			and not exists (select 1 from platform.outbox_items s where s.request_id=candidate.id
				and s.operation='conversation.turn.supplement.v1' and s.payload->>'executionId'=candidate.execution_id)
		order by has_text desc, m.batch_position desc nulls last, candidate.created_at desc, candidate.id desc limit 1)`;
}

/** /new closes business delivery for the whole rotated Conversation, including completed executions. */
export function wecomContentOpen(sql: postgres.ISql) {
	return sql`not exists (select 1 from platform.conversations closed
		where closed.id=r.conversation_id and closed.wecom_content_closed)`;
}
/** A completed Runtime answer is ready only once its terminal event is durable. */
function wecomAnswerReady(sql: postgres.ISql) {
	return sql`coalesce(e.status in ('failed','cancelled') or (e.status='completed' and exists (
		select 1 from platform.conversation_events t
		where t.conversation_id=e.conversation_id and t.execution_id=e.execution_id
			and t.source='runtime' and t.event_type='execution.status'
			and t.event_payload->>'status'='completed' and t.runtime_cursor is not null
	)),false)`;
}

/** Follow the same unresolved predecessor as Conversation dispatch. */
function wecomStopState(sql: postgres.ISql) {
	return sql`case when p.status not in ('submitted','processing','unknown') then null
		when s.status is distinct from 'submitted' or s.confirmation_timed_out_at is not null
			or s.confirmation_deadline<=clock_timestamp() then 'unknown'
		else 'stopping' end`;
}

/** A waiting Execution may be behind a stop in its own or a previous /new conversation. */
function wecomWaitingStop(sql: postgres.ISql) {
	return sql`(
		select p.execution_id, ${wecomStopState(sql)} as state
		from platform.conversation_executions p
		left join platform.conversation_stops s on s.execution_id=p.execution_id
		where p.status in ('submitted','processing','unknown')
			and (
				p.execution_id=(select predecessor_execution_id
					from platform.wecom_conversation_predecessors where conversation_id=e.conversation_id)
				or (e.status='waiting' and p.conversation_id=e.conversation_id and p.execution_id<>e.execution_id
					and s.status='submitted')
			)
		order by (p.conversation_id=e.conversation_id),p.execution_id limit 1
	)`;
}

/** Legacy reservations have no start timestamp. Use their original receipt time conservatively. */
function wecomStreamDeadline(
	sql: postgres.ISql,
	start = sql`coalesce(r.stream_started_at,
		case when r.connection_bot_id is not null and r.stream_frame_seq>0 then r.created_at end)`,
) {
	return sql`least(r.expires_at, ${start}
		+ (${wecomNativeStreamSafeDurationMsV1}::bigint * interval '1 millisecond'))`;
}

function wecomProviderReplyDeadline(sql: postgres.ISql) {
	return sql`coalesce(r.provider_reply_expires_at,r.expires_at)`;
}

function reserveWecomStreamWindow(sql: postgres.ISql) {
	const start = sql`coalesce(r.stream_started_at, case when r.stream_frame_seq>0
		then r.created_at else statement_timestamp() end)`;
	const providerDeadline = wecomProviderReplyDeadline(sql);
	// Older Workers use expires_at both to claim unsubmitted results and to authorize passive media.
	return sql`stream_started_at=${start},provider_reply_expires_at=${providerDeadline},
		expires_at=case when r.delivery_status='sending' and r.final_route='passive'
			then ${providerDeadline} else ${wecomStreamDeadline(sql, start)} end`;
}

/** A live socket on the original binding. Only a closed stream can move to its successor socket. */
function receiptConnectionCurrent(
	sql: postgres.ISql,
	holderId: string | null,
	allowSuccessor = false,
) {
	return sql`(r.connection_bot_id is null or exists (
        select 1 from platform.wecom_connections w where w.bot_id=r.connection_bot_id
          and w.agent_id=r.scope->>'agentId' and w.binding_reference=r.scope->>'bindingReference'
          and w.holder_id=${holderId} and w.lease_until>clock_timestamp()
          and ${allowSuccessor ? sql`w.status='connected' and (w.fence=r.connection_fence or r.stream_status<>'open' or r.stream_revalidation_notice is not null or ${wecomStreamDeadline(sql)}<=clock_timestamp())` : sql`w.status<>'auth_failed' and w.fence=r.connection_fence`}
    ))`;
}

function wecomReceiptRevisionsCurrent(sql: postgres.ISql) {
	return sql`exists (select 1 from platform.agents a join platform.agent_configuration_revisions c
		on c.agent_id=a.id and c.revision=a.current_configuration_revision
		where a.id=r.scope->>'agentId' and a.authorization_revision=r.authorization_revision
			and c.configuration->>'channelRevision'=r.channel_revision)`;
}

/** The write-ahead route, socket lease and original authorization are checked on each content send. */
function receiptSendCurrent(
	sql: postgres.Sql | postgres.TransactionSql,
	holderId: string | null,
	claim: WecomDeliveryClaimV1,
	media = false,
) {
	return sql`r.id=${claim.receiptId} and r.fence=${claim.fence}
      and r.actor_id=${claim.actorId} and r.scope=${sql.json({ ...claim.scope })}
      and r.delivery_status='sending' and r.lease_until>clock_timestamp()
      and (r.final_route='active' or ${media ? sql`(r.final_route='passive' and ${wecomProviderReplyDeadline(sql)}>clock_timestamp())` : sql`${wecomStreamDeadline(sql)}>clock_timestamp()`})
      and ${receiptConnectionCurrent(sql, holderId)}
      and platform.personal_runtime_reply_allowed(r.execution_id,r.actor_id,r.scope->>'conversationType')
      and ${wecomContentOpen(sql)}
      and exists (select 1 from platform.agents a join platform.agent_configuration_revisions c
        on c.agent_id=a.id and c.revision=a.current_configuration_revision
        where a.id=r.scope->>'agentId' and a.authorization_revision=r.authorization_revision
        and c.configuration->>'channelRevision'=r.channel_revision)`;
}
/** Applies only when the sender has confirmed the business final was never submitted. */
function unsubmittedReceipt(sql: postgres.ISql, allowActive = false) {
	return sql`((r.final_route='passive' and r.stream_status='open')
		or (${allowActive} and r.final_route='active' and r.stream_status<>'open'))
		and r.delivery_status='sending'
		and not exists (select 1 from platform.wecom_receipt_media m
			where m.receipt_id=r.id and m.status<>'pending')`;
}

function progressReceiptEligible(sql: postgres.ISql, holderId: string) {
	// A merge window postpones availability past creation. Immediate submissions use one application timestamp.
	return sql`r.delivery_status='pending' and r.stream_status='open' and r.stream_revalidation_notice is null and r.acceptance_status='accepted'
      and ${wecomStreamDeadline(sql)}>clock_timestamp()+(${wecomReplyTimeoutNoticeLeadMsV1}::bigint*interval '1 millisecond')
      and e.status in ('submitted','processing','unknown')
      and not exists (select 1 from ${wecomWaitingStop(sql)} predecessor)
      and not exists (select 1 from platform.conversation_stops s where s.execution_id=e.execution_id and s.status='submitted')
      and platform.personal_runtime_reply_allowed(r.execution_id,r.actor_id,r.scope->>'conversationType')
      and ${wecomContentOpen(sql)}
      and r.id=(select id from ${answerReceipt(sql)} owner)
      and w.fence=r.connection_fence
      and w.agent_id=r.scope->>'agentId' and w.binding_reference=r.scope->>'bindingReference'
      and w.status='connected'
      and (e.status<>'submitted' or not exists (select 1 from platform.outbox_items o
        where o.id='conversation:turn:' || r.execution_id and o.status='pending'
          and o.attempt_count=0 and o.delivery_fence=0
          and o.available_at>greatest(o.created_at,clock_timestamp())))
      and exists (select 1 from platform.agents a join platform.agent_configuration_revisions c
        on c.agent_id=a.id and c.revision=a.current_configuration_revision
        where a.id=r.scope->>'agentId' and a.authorization_revision=r.authorization_revision
        and c.configuration->>'channelRevision'=r.channel_revision)
      and w.holder_id=${holderId} and w.lease_until>clock_timestamp()`;
}

/**
 * 读取有界的正文。长连接留出原始标签和隐藏块的预算，企微正文上限应用于清洗后可见的文字。
 * `complete` 表示已经读完正文；原始截断前缀不能当作完整终态。
 */
async function readTextPrefix(
	sql: postgres.Sql | postgres.TransactionSql,
	executionId: string,
	nativeStream: boolean,
): Promise<{ readonly rows: string[]; readonly complete: boolean }> {
	const sourceBytes = nativeStream ? 1024 * 1024 : 20_480;
	const rows = await sql<
		{ text: string | null; total: string }[]
	>`select left(text,${sourceBytes + 1}) as text,total from (
			select e.event_payload->>'text' as text,
				e.sequence,
				coalesce(sum(octet_length(e.event_payload->>'text')) over (order by e.sequence rows between unbounded preceding and 1 preceding),0) as before_bytes,
				count(*) over () as total
			from platform.conversation_events e
			where e.execution_id=${executionId}
				and e.event_type='text.delta'
					and (not ${nativeStream} or e.event_payload->>'phase' is null or
						(e.event_payload->>'phase'='pending' and (
							select classified.event_payload->>'phase'
							from platform.conversation_events classified
							where classified.execution_id=e.execution_id and classified.event_type='text.phase'
								and classified.event_payload->>'itemRef'=e.event_payload->>'itemRef'
							order by classified.sequence desc limit 1
						)='final_answer'))
		) answer where before_bytes<${sourceBytes} order by sequence limit 10000`;
	const texts = rows.map((row) => row.text ?? "");
	return {
		rows: texts,
		complete:
			rows.length === Number(rows[0]?.total ?? 0) &&
			Buffer.byteLength(texts.join("")) <= sourceBytes,
	};
}

import { ExternalServiceStore } from "./external-services.js";

export class PostgresWecomChannelV1
	implements
		WecomChannelStorePortV1,
		WecomDeliveryStorePortV1,
		WecomProgressStorePortV1,
		WecomQueueNoticeStorePortV1
{
	readonly #confirmSavedPersonalRelayKey:
		| ConfirmSavedPersonalRelayKeyV1
		| undefined;
	readonly #relayDirectory: ExternalServiceStore;
	readonly #sql: ReturnType<typeof postgres>;
	readonly #databaseUrl: string;
	readonly #workspaceCheckpointProfile:
		| WorkspaceCheckpointPodProfileV1
		| undefined;
	readonly #sdkSessionWriteApprovals:
		| readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[]
		| undefined;
	readonly #sessionSandboxReserves:
		| SessionSandboxReserveConfigurationV1
		| undefined;
	readonly #acceptSettlements = new Set<Promise<void>>();
	#closed = false;
	readonly #management: PostgresAgentManagementTransactionV1;
	readonly #connectionHolderId: string | null;
	readonly #userDirectory: TaskUserDirectoryV1 | undefined;
	readonly #identity: WecomIdentityPortV1;
	readonly #candidateAgentId: string | undefined;
	readonly #maximumWaitingTasksPerAgent: number | undefined;
	readonly #connectionAuthorization:
		| WecomConnectionAuthorizationPortV1
		| undefined;
	readonly #observe: (status: WecomDeliveryStatusV1) => void;
	constructor(options: {
		readonly workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
		readonly sessionSandboxReserves?: SessionSandboxReserveConfigurationV1;
		readonly sdkSessionWriteApprovals?: readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[];
		readonly databaseUrl: string;
		readonly userDirectory?: TaskUserDirectoryV1;
		readonly identity: WecomIdentityPortV1;
		readonly candidateAgentId?: string;
		readonly confirmSavedPersonalRelayKey?: ConfirmSavedPersonalRelayKeyV1;
		readonly maximumWaitingTasksPerAgent?: number;
		readonly connectionAuthorization?: WecomConnectionAuthorizationPortV1;
		readonly connectionHolderId?: string;
		readonly observe?: (status: WecomDeliveryStatusV1) => void;
	}) {
		if (!options.identity) throw new Error("WeCom identity is required");
		this.#sdkSessionWriteApprovals = options.sdkSessionWriteApprovals;
		this.#sessionSandboxReserves = options.sessionSandboxReserves;
		this.#workspaceCheckpointProfile = options.workspaceCheckpointProfile;
		this.#connectionHolderId = options.connectionHolderId ?? null;
		this.#userDirectory = options.userDirectory;
		this.#identity = options.identity;
		this.#candidateAgentId = options.candidateAgentId;
		this.#maximumWaitingTasksPerAgent = options.maximumWaitingTasksPerAgent;
		this.#connectionAuthorization = options.connectionAuthorization;
		this.#observe = (status) => {
			try {
				options.observe?.(status);
			} catch {
				/* Observation cannot change persisted results. */
			}
		};
		this.#relayDirectory = new ExternalServiceStore(options.databaseUrl);
		this.#confirmSavedPersonalRelayKey = options.confirmSavedPersonalRelayKey;
		this.#sql = postgres(options.databaseUrl, { max: 5 });
		this.#databaseUrl = options.databaseUrl;
		this.#management = new PostgresAgentManagementTransactionV1(options);
	}
	async close() {
		this.#closed = true;
		const pools = await Promise.allSettled([
			this.#sql.end(),
			this.#relayDirectory.close(),
			this.#management.close(),
		]);
		const cancellations = await Promise.allSettled(this.#acceptSettlements);
		for (const result of [...pools, ...cancellations])
			if (result.status === "rejected") throw result.reason;
	}
	async readAuthorityState(agentId: string) {
		const management = await this.#management.resolveAgentAccessState(agentId);
		if (!management) return null;
		const [row] = await this.#sql<
			{
				configuration: unknown;
				authorization_revision: string;
				personal: boolean;
			}[]
		>`select c.configuration,a.authorization_revision,platform.current_personal_runtime(a.id) is not null as personal from platform.agents a join platform.agent_configuration_revisions c on c.agent_id=a.id and c.revision=a.current_configuration_revision where a.id=${agentId}`;
		return row
			? {
					management,
					personalRuntime: row.personal,
					configuration: decodeVersionedAgentConfigurationRecord(
						row.configuration,
					),
					authorizationRevision: row.authorization_revision,
				}
			: null;
	}
	async reject(
		eventKey: string,
		outcome: "denied" | "unavailable" | "conflict",
		metadata: { agentId: string; actorId?: string },
	) {
		await audit(
			this.#sql,
			eventKey,
			outcome,
			metadata,
			this.#connectionHolderId ? "platform-worker" : "platform-api",
		);
	}

	async list(actorId: string, cursor: string | undefined) {
		const rows = await this.#sql<
			{ id: string }[]
		>`select id from platform.wecom_receipts where actor_id=${actorId} and id>${cursor ?? ""} order by id limit 25`;
		return {
			receiptIds: rows.map((row) => row.id),
			nextCursor: rows.length === 25 ? (rows.at(-1)?.id ?? null) : null,
		};
	}
	async #readAdmissionAuthorityState(
		transaction: postgres.TransactionSql,
		agentId: string,
		signal: AbortSignal,
	): Promise<WecomAuthorityStateV1 | null> {
		const [row] = await awaitTaskAuthorizationQueryV1(
			transaction<
				{
					configuration: unknown;
					authorization_revision: string;
					management: WecomAuthorityStateV1["management"];
					personal: boolean;
				}[]
			>`
				select c.configuration, a.authorization_revision, platform.current_personal_runtime(a.id) is not null as personal,
					${transaction.unsafe(agentManagementStateJsonSql("app"))} as management
				from platform.agents a
				join platform.agent_applications app on app.agent_id = a.id
				join platform.agent_configuration_revisions c on c.agent_id = a.id and c.revision = a.current_configuration_revision
				where a.id = ${agentId}
			`,
			signal,
		);
		return row
			? {
					management: row.management,
					personalRuntime: row.personal,
					configuration: decodeVersionedAgentConfigurationRecord(
						row.configuration,
					),
					authorizationRevision: row.authorization_revision,
				}
			: null;
	}
	async #currentAuthorityInTransaction(
		transaction: postgres.TransactionSql,
		plan: WecomAcceptancePlanV1,
		boundary: TaskAuthorizationBoundaryV1,
		signal: AbortSignal,
	): Promise<
		| { readonly outcome: "allowed"; readonly authority: WecomAuthorityV1 }
		| { readonly outcome: "revoked"; readonly userId: string }
		| { readonly outcome: "denied" | "unavailable" }
	> {
		const run = <T extends readonly (object | undefined)[]>(
			query: postgres.PendingQuery<T>,
		) => awaitTaskAuthorizationQueryV1(query, signal);
		const resolved = await awaitTaskAuthorizationDependencyV1(
			() => this.#identity.resolveSender(plan.message),
			signal,
		);
		const user = resolved ? parseCurrentTaskUserV1(resolved) : null;
		if (!user || user.userId !== boundary.principal.id)
			return { outcome: "denied" };
		const [platformDisabled] = await run(
			transaction<{ user_id: string }[]>`
				select user_id from platform.platform_user_disables
				where user_id=${user.userId}
			`,
		);
		if (user.accountStatus === "disabled" || platformDisabled)
			return { outcome: "revoked", userId: user.userId };
		if (user.authorizationRevision !== boundary.identityRevision)
			return { outcome: "denied" };
		const authorization = createWecomAuthorizationV1({
			identity: {
				resolveSender: async () => user,
				activeUsers: async (ids) => {
					if (ids.length === 0) return [];
					const active = await awaitTaskAuthorizationDependencyV1(
						() => this.#identity.activeUsers(ids),
						signal,
					);
					const disabled = await run(
						transaction<{ user_id: string }[]>`
							select user_id from platform.platform_user_disables
							where user_id in ${transaction(ids)}
						`,
					);
					const disabledIds = new Set(disabled.map((row) => row.user_id));
					return active.filter((id) => !disabledIds.has(id));
				},
			},
			state: {
				readAuthorityState: (currentAgentId) =>
					this.#readAdmissionAuthorityState(
						transaction,
						currentAgentId,
						signal,
					),
			},
			connectionAuthorization: this.#connectionAuthorization,
		});
		const current = await awaitTaskAuthorizationDependencyV1(
			() =>
				authorization.authorize(
					plan.message,
					"use",
					boundary,
					plan.message.providerId,
				),
			signal,
		);
		if (current.outcome !== "allowed") return current;
		if (
			current.authority.actor.actorId !== plan.authority.actor.actorId ||
			current.authority.actor.agentId !== plan.authority.actor.agentId ||
			current.authority.actor.channelId !== plan.authority.actor.channelId ||
			current.authority.actor.authorizationRevision !==
				plan.authority.actor.authorizationRevision ||
			current.authority.channelRevision !== plan.authority.channelRevision ||
			current.authority.managementRevision !==
				plan.authority.managementRevision ||
			!sameWecomConnectionAuthorizationFactV1(
				current.authority.connectionAuthorizationFact,
				plan.authority.connectionAuthorizationFact,
			)
		)
			return { outcome: "denied" };
		return current;
	}
	async accept(
		plan: WecomAcceptancePlanV1,
		execute: Parameters<WecomChannelStorePortV1["accept"]>[1],
		callerSignal?: AbortSignal,
	): Promise<WecomAcceptanceV1> {
		return (await this.#admit(
			plan,
			{ execute },
			callerSignal,
		)) as WecomAcceptanceV1;
	}
	/**
	 * #3227：入站媒体在受理事务之外写入附件前，按与受理相同的授权复核、映射锁与当前轮次，
	 * 经同一幂等 createConversation 路径确定并提交当前 Conversation。不写回执，也不能轮换映射。
	 */
	async prepareConversation(
		plan: WecomAcceptancePlanV1,
		prepare: Parameters<
			NonNullable<WecomChannelStorePortV1["prepareConversation"]>
		>[1],
		callerSignal?: AbortSignal,
	): Promise<WecomConversationPreparationV1> {
		return (await this.#admit(
			plan,
			{ prepare },
			callerSignal,
		)) as WecomConversationPreparationV1;
	}
	async #admit(
		plan: WecomAcceptancePlanV1,
		work:
			| { readonly execute: Parameters<WecomChannelStorePortV1["accept"]>[1] }
			| {
					readonly prepare: Parameters<
						NonNullable<WecomChannelStorePortV1["prepareConversation"]>
					>[1];
			  },
		callerSignal?: AbortSignal,
	): Promise<WecomAcceptanceV1 | WecomConversationPreparationV1> {
		if (this.#candidateAgentId === plan.authority.actor.agentId)
			return { outcome: "denied" };
		if (this.#closed) throw new TaskAuthorizationStoreError();
		const deadlineAt = Date.now() + 10_000;
		const deadline = AbortSignal.timeout(10_000);
		const signal = callerSignal
			? AbortSignal.any([callerSignal, deadline])
			: deadline;
		signal.throwIfAborted();
		while (this.#acceptSettlements.size >= 5)
			await awaitTaskAuthorizationDependencyV1(
				() => Promise.race(this.#acceptSettlements),
				signal,
			);
		if (this.#closed) throw new TaskAuthorizationStoreError();
		// Keep the backend exclusive until every in-flight cancellation has settled.
		// A shared pool releases it before begin's Promise continuation can run.
		const admissionSql = postgres(this.#databaseUrl, {
			max: 1,
			connect_timeout: 1,
		});
		const cancelSql = postgres(this.#databaseUrl, {
			max: 1,
			connect_timeout: 1,
			connection: { statement_timeout: 1000 },
		});
		let backendPid: number | undefined;
		let transactionStartedAt: string | undefined;
		let cancellation: Promise<void> | undefined;
		let transactionSettled = false;
		// Follow only this original transaction through active SQL and queued COMMIT.
		// Never cancel rollback; await its native settlement. Each probe is server bounded.
		const cancelOriginalTransaction = () => {
			cancellation = (async () => {
				while (!transactionSettled) {
					if (backendPid !== undefined && transactionStartedAt !== undefined)
						await cancelSql`select pg_cancel_backend(pid) from pg_stat_activity where pid=${backendPid} and xact_start::text=${transactionStartedAt} and state='active' and lower(query) not like 'rollback%'`.catch(
							() => undefined,
						);
					if (!transactionSettled)
						await new Promise((resolve) => setTimeout(resolve, 10));
				}
			})();
		};
		signal.addEventListener("abort", cancelOriginalTransaction, { once: true });
		const committed = admissionSql.begin(async (sql) => {
			const run = <T extends readonly (object | undefined)[]>(
				query: postgres.PendingQuery<T>,
			) => awaitTaskAuthorizationQueryV1(query, signal);
			const [backend] = await run(
				sql<
					{ pid: number; started_at: string }[]
				>`select pid,xact_start::text as started_at from pg_stat_activity where pid=pg_backend_pid()`,
			);
			backendPid = backend?.pid;
			transactionStartedAt = backend?.started_at;
			await run(sql`select set_config('statement_timeout','10s',true)`);
			await run(sql`select set_config('lock_timeout','5s',true)`);
			// Admission and revocation serialize through the same governance locks.
			await run(
				sql`lock table platform.platform_user_disables in share row exclusive mode`,
			);
			await run(sql`lock table platform.agent_principal_grants in share mode`);
			// All original accepted/replayed/rejected exits bound the ensuing driver COMMIT.
			const readyToCommit = async <T>(value: T) => {
				signal.throwIfAborted();
				await run(
					sql`select set_config('statement_timeout', ${`${Math.max(1, deadlineAt - Date.now())}ms`}, true)`,
				);
				return { value };
			};
			const reject = async (outcome: "denied" | "conflict" | "unavailable") => {
				await audit(
					sql,
					plan.eventKey,
					outcome,
					{
						agentId: plan.message.agentId,
						actorId: plan.authority.actor.actorId,
					},
					plan.connectionFence ? "platform-worker" : "platform-api",
					signal,
				);
				return readyToCommit({ outcome });
			};
			if (plan.connectionFence) {
				const fence = plan.connectionFence;
				const [lease] = await run(
					sql`select 1 from platform.wecom_connections where bot_id=${fence.botId} and bot_id=${plan.message.providerId} and agent_id=${plan.message.agentId} and binding_reference=${plan.message.bindingReference} and holder_id=${fence.holderId} and fence=${fence.fence} and lease_until>clock_timestamp() for share`,
				);
				if (!lease) return reject("unavailable");
			}
			await run(
				sql`select pg_advisory_xact_lock(hashtextextended(${plan.eventKey},0))`,
			);
			const [agent] = await run(
				sql<
					{
						configuration: unknown;
						authorization_revision: string;
						personal: boolean;
					}[]
				>`select c.configuration,a.authorization_revision,platform.current_personal_runtime(a.id) is not null as personal from platform.agents a join platform.agent_configuration_revisions c on c.agent_id=a.id and c.revision=a.current_configuration_revision where a.id=${plan.message.agentId} and not exists(select 1 from jsonb_array_elements(c.configuration->'channels') channel where channel->>'kind'=${plan.message.kind} and channel->>'bindingReference'=${plan.message.bindingReference} and channel->>'enabled'='false') for share of a`,
			);
			if (
				!agent ||
				(agent.personal && plan.message.conversationType !== "single")
			)
				return reject("denied");
			const [management] = await run(
				sql<
					{
						management_revision: string;
						desired_state: string;
						status: string;
						service_availability: string;
					}[]
				>`select management_revision,status,desired_state,service_availability from platform.agent_applications where agent_id=${plan.message.agentId} for share`,
			);
			if (
				!management ||
				Number(management.management_revision) !==
					plan.authority.managementRevision ||
				management.status !== "available" ||
				(agent.personal
					? management.desired_state !== "running"
					: management.service_availability !== "ready")
			)
				return reject("denied");
			const config = decodeVersionedAgentConfigurationRecord(
				agent.configuration,
			);
			if (
				config.channelRevision !== plan.authority.channelRevision ||
				agent.authorization_revision !==
					plan.authority.actor.authorizationRevision ||
				!config.channels.some(
					(b) =>
						b.kind === plan.message.kind &&
						b.bindingReference === plan.message.bindingReference,
				) ||
				(config.source.kind === "custom" &&
					config.source.interactionMode === "self-managed")
			)
				return reject("denied");
			const boundary = parseTaskAuthorizationBoundaryV1(
				plan.authority.actor.taskBoundary,
			);
			const current = await this.#currentAuthorityInTransaction(
				sql,
				plan,
				boundary,
				signal,
			);
			if (current.outcome === "revoked") {
				await revokeUserTasksInTransaction(
					sql,
					current.userId,
					{
						workerId: this.#connectionHolderId ?? "platform-api",
						traceId: plan.eventKey,
						requestId: plan.eventKey,
					},
					signal,
				);
				return readyToCommit({ outcome: "denied" as const });
			}
			if (current.outcome !== "allowed") return reject(current.outcome);
			const conversationUseCase = (business: postgres.TransactionSql) =>
				createConversationExecutionUseCaseV1(
					{
						transaction: new PostgresConversationExecutionTransactionV1({
							transaction: business,
							wecomBatchAuthority: plan.authority,
							wecomReceivedText: plan.message.text,
							relayDirectory: this.#relayDirectory,
							confirmSavedPersonalRelayKey: this.#confirmSavedPersonalRelayKey,
							sessionSandboxReserves: this.#sessionSandboxReserves,
							sdkSessionWriteApprovals: this.#sdkSessionWriteApprovals,
							workspaceCheckpointProfile: this.#workspaceCheckpointProfile,
							userDirectory: this.#userDirectory,
							signal,
						}),
						authorization: {
							async authorize() {
								return {
									outcome: "allowed",
									authority: plan.authority.actor,
								};
							},
						},
					},
					{ maximumWaitingTasksPerAgent: this.#maximumWaitingTasksPerAgent },
				);
			// #3184：同一映射的消息与 `/new` 在事务内串行，轮次读写与 Conversation 创建原子提交。
			const lockMapping = async (business: postgres.TransactionSql) => {
				await run(
					business`select pg_advisory_xact_lock(hashtextextended(${`wecom-conversation:${plan.conversationKey}`},0))`,
				);
				const [stored] = await run(
					business<
						{ rotation: number }[]
					>`select rotation from platform.wecom_conversation_rotations where mapping_key=${plan.conversationKey}`,
				);
				return stored?.rotation ?? 0;
			};
			const requireFinalAuthority = async (
				business: postgres.TransactionSql,
			) => {
				const final = await this.#currentAuthorityInTransaction(
					business,
					plan,
					boundary,
					signal,
				);
				if (final.outcome === "revoked") throw new WecomAuthorizationRevoked();
				if (final.outcome === "denied") throw new WecomAuthorizationDenied();
				if (final.outcome !== "allowed")
					throw new TaskAuthorizationStoreError();
			};
			if ("prepare" in work) {
				// 已有回执时由受理路径重放，这里不再创建或读取会话。
				const [received] = await run(
					sql<
						{ id: string }[]
					>`select id from platform.wecom_receipts where id=${plan.eventKey}`,
				);
				if (received) return readyToCommit({ outcome: "received" as const });
				let prepared: { conversationId: string; unavailable: boolean } | null =
					null;
				try {
					await sql.savepoint(async (business) => {
						const rotation = await lockMapping(business);
						const result = await awaitTaskAuthorizationDependencyV1(
							() =>
								work.prepare(conversationUseCase(business), {
									conversationKey: wecomConversationKeyForRotationV1(
										plan.conversationKey,
										rotation,
									),
									// 映射只在受理事务里轮换。
									startNewConversation: async () => {
										throw new TaskAuthorizationStoreError();
									},
								}),
							signal,
						);
						if (
							typeof result?.conversationId !== "string" ||
							!result.conversationId ||
							typeof result.unavailable !== "boolean"
						)
							throw new TaskAuthorizationStoreError();
						prepared = {
							conversationId: result.conversationId,
							unavailable: result.unavailable,
						};
						await requireFinalAuthority(business);
					});
				} catch (error) {
					if (error instanceof WecomAuthorizationDenied)
						return reject("denied");
					if (!(error instanceof WecomAuthorizationRevoked)) throw error;
					await revokeUserTasksInTransaction(
						sql,
						plan.authority.actor.actorId,
						{
							workerId: this.#connectionHolderId ?? "platform-api",
							traceId: plan.eventKey,
							requestId: plan.eventKey,
						},
						signal,
					);
					return readyToCommit({ outcome: "denied" as const });
				}
				if (!prepared) throw new TaskAuthorizationStoreError();
				return readyToCommit({
					outcome: "prepared" as const,
					...(prepared as { conversationId: string; unavailable: boolean }),
				});
			}
			const execute = work.execute;
			const [old] = await run(
				sql<
					Row[]
				>`select * from platform.wecom_receipts where id=${plan.eventKey} for update`,
			);
			if (old) {
				if (old.request_digest !== plan.requestDigest)
					return reject("conflict");
				const previouslyFenced = old.connection_bot_id !== null;
				if (
					previouslyFenced !== Boolean(plan.connectionFence) ||
					(previouslyFenced &&
						old.connection_bot_id !== plan.connectionFence?.botId)
				)
					return reject("conflict");
				const current = await this.#currentAuthorityInTransaction(
					sql,
					plan,
					boundary,
					signal,
				);
				if (current.outcome === "denied") return reject("denied");
				if (current.outcome === "revoked") {
					await revokeUserTasksInTransaction(
						sql,
						plan.authority.actor.actorId,
						{
							workerId: this.#connectionHolderId ?? "platform-api",
							traceId: plan.eventKey,
							requestId: plan.eventKey,
						},
						signal,
					);
					return readyToCommit({ outcome: "denied" as const });
				}
				if (current.outcome !== "allowed")
					throw new TaskAuthorizationStoreError();
				return readyToCommit({
					outcome: "replayed",
					receipt: receipt(old),
				} as const);
			}
			let acceptedResult:
				| {
						status: WecomReceiptStatusV1;
						conversationId: string | null;
						executionId: string | null;
						queuePosition?: number;
						interrupt?: true;
						supplement?: true;
						busyMode?: "interrupt" | "steer" | "queue";
						busyCommand?: "query" | "set" | "invalid";
				  }
				| undefined;
			try {
				await sql.savepoint(async (business) => {
					const rotation = await lockMapping(business);
					const mappingKey = wecomConversationKeyForRotationV1(
						plan.conversationKey,
						rotation,
					);
					const [priorRejection] = await run(business<
						(Pick<
							Row,
							"media_rejection_reason" | "media_rejection_max_bytes"
						> & { id: string; eligible: boolean })[]
					>`
						select r.id,r.media_rejection_reason,r.media_rejection_max_bytes,
							(r.created_at + ${conversationAttachmentMergeWindowMsV1}::int * interval '1 millisecond' > clock_timestamp()
							and ${wecomStreamDeadline(business)}>clock_timestamp() and r.actor_id=${plan.authority.actor.actorId}
							and r.authorization_revision=${plan.authority.actor.authorizationRevision}
							and r.channel_revision=${plan.authority.channelRevision} and r.task_boundary=${business.json(boundary as unknown as postgres.JSONValue)}
							and r.connection_authorization_fact is not distinct from ${plan.authority.connectionAuthorizationFact ? business.json(plan.authority.connectionAuthorizationFact as unknown as postgres.JSONValue) : null}::jsonb) as eligible
						from platform.wecom_receipts r where r.pending_media_hint_key=${mappingKey}`);
					let rotated = false;
					const [rotationState] = await run(
						business<{ predecessor_execution_id: string | null }[]>`
							select predecessor_execution_id from platform.wecom_conversation_rotations
							where mapping_key=${plan.conversationKey}
						`,
					);
					let predecessorExecutionId: string | null =
						rotationState?.predecessor_execution_id ?? null;
					const getBusyMode = async () => {
						const [row] = await run(
							business<{ mode: string }[]>`
								select mode from platform.wecom_conversation_busy_modes
								where mapping_key=${plan.conversationKey} and rotation=${rotation}
								limit 1
							`,
						);
						return row?.mode === "steer" || row?.mode === "queue"
							? row.mode
							: ("interrupt" as const);
					};
					const setBusyMode = async (mode: "interrupt" | "steer" | "queue") => {
						await run(
							business`insert into platform.wecom_conversation_busy_modes
								(mapping_key,rotation,agent_id,mode,created_at,updated_at)
								values (${plan.conversationKey},${rotation},${plan.message.agentId},${mode},now(),now())
								on conflict (mapping_key,rotation) do update set mode=${mode},updated_at=now()`,
						);
					};
					const executionResult = await awaitTaskAuthorizationDependencyV1(
						() =>
							execute(conversationUseCase(business), {
								conversationKey: mappingKey,
								...(priorRejection?.eligible
									? {
											previousMediaRejection:
												readMediaRejection(priorRejection),
										}
									: {}),
								startNewConversation: async () => {
									if (rotated) throw new TaskAuthorizationStoreError();
									rotated = true;
									const oldKey = wecomConversationKeyForRotationV1(
										plan.conversationKey,
										rotation,
									);
									const [oldConversation] = await run(
										business<{ id: string }[]>`
								select c.id from platform.conversations c
								join platform.idempotency_records i on i.result->>'conversationId'=c.id
								where i.scope_type='agent'
									and i.scope_id=${createIdempotencyScopeId(plan.message.agentId, plan.authority.actor.channelId)}
									and i.command_type='conversation.create' and i.idempotency_key=${oldKey}
									and i.actor_id=${plan.authority.actor.actorId} and i.status='completed'
									and c.channel_id=${plan.authority.actor.channelId}
								for update of c
							`,
									);
									if (oldConversation) {
										const tasks = await run(business<
											{ execution_id: string; status: string }[]
										>`
  select execution_id, status from platform.conversation_executions
  where conversation_id=${oldConversation.id} and status in ('waiting','submitted','processing','unknown')
  order by task_wait_order nulls last, execution_id`);
										const controls = conversationUseCase(business);
										for (const task of tasks) {
											const stopped = await controls.stop({
												schemaVersion: 1,
												command: "stop",
												conversationId: oldConversation.id,
												targetExecutionId: task.execution_id,
												idempotencyKey: task.execution_id,
												traceId: plan.eventKey,
												requestId: plan.eventKey,
											});
											if (
												stopped.outcome !== "accepted" &&
												stopped.outcome !== "replayed" &&
												stopped.outcome !== "unsupported"
											)
												throw new TaskAuthorizationStoreError();
											if (task.status === "waiting") continue;
											const execution = await lockExecution(
												business,
												oldConversation.id,
												task.execution_id,
											);
											if (!execution) throw new TaskAuthorizationStoreError();
											await failPendingSupplements(
												business,
												oldConversation.id,
												task.execution_id,
												Number(execution.session_generation),
												true,
											);
											if (task.status === "submitted") {
												const outbox = await lockUnleasedExecutionOutbox(
													business,
													oldConversation.id,
													task.execution_id,
												);
												const conversation = await lockConversation(
													business,
													oldConversation.id,
												);
												const stop = await readStop(
													business,
													task.execution_id,
												);
												const turnOperation =
													outbox && operation(outbox.operation);
												const payload =
													outbox && turnOperation && isTurn(turnOperation)
														? exactPayload(outbox.payload, turnOperation)
														: undefined;
												if (
													conversation &&
													outbox &&
													outbox.status === "pending" &&
													outbox.attempt_count === 0 &&
													Number(outbox.delivery_fence) === 0 &&
													payload &&
													bindingMatches(
														outbox,
														payload,
														conversation,
														execution,
													) &&
													executionUnsent(execution, conversation)
												) {
													if (stop?.status === "submitted") {
														await cancelStoppedTurn(
															business,
															outbox,
															conversation,
															execution,
															stop,
															payload,
															true,
														);
													} else if (stopped.outcome === "unsupported") {
														// A personal Session cannot be interrupted remotely. This Turn is proven unsent.
														if (
															!(await failUnsentTurn(
																business,
																outbox,
																conversation,
																execution,
																payload,
																"TASK_CANCELLED",
																"cancelled",
																true,
															))
														)
															throw new TaskAuthorizationStoreError();
													} else {
														throw new TaskAuthorizationStoreError();
													}
													await recordTaskStatus(
														business,
														{ outbox, conversation, execution },
														"cancelled",
														this.#connectionHolderId ?? "platform-api",
													);
													continue;
												}
											}
											predecessorExecutionId = task.execution_id;
										}
										await run(business`
								update platform.conversations set wecom_content_closed=true where id=${oldConversation.id}
								`);
										await run(business`
								update platform.wecom_receipts set delivery_status='cancelled',lease_until=null,updated_at=clock_timestamp()
								where conversation_id=${oldConversation.id} and delivery_status in ('pending','claimed')
							`);
									}
									const changed = await run(
										business<
											{ rotation: number }[]
										>`insert into platform.wecom_conversation_rotations (mapping_key,agent_id,rotation,predecessor_execution_id,created_at,updated_at) values (${plan.conversationKey},${plan.message.agentId},${rotation + 1},${predecessorExecutionId},now(),now())
    on conflict (mapping_key) do update set rotation=${rotation + 1},predecessor_execution_id=${predecessorExecutionId},updated_at=now() where platform.wecom_conversation_rotations.rotation=${rotation} returning rotation`,
									);
									// 映射锁之外有人改过轮次时失败关闭，不静默丢掉这次 /new。
									if (changed.length !== 1)
										throw new TaskAuthorizationStoreError();
									await run(
										business`insert into platform.wecom_conversation_busy_modes
												(mapping_key,rotation,agent_id,mode,created_at,updated_at)
												values (${plan.conversationKey},${rotation + 1},${plan.message.agentId},'interrupt',now(),now())
												on conflict (mapping_key,rotation) do update set mode='interrupt',updated_at=now()`,
									);
								},
								getBusyMode,
								setBusyMode,
								closeMessageMergeWindow: async () => {
									const key = wecomConversationKeyForRotationV1(
										plan.conversationKey,
										rotation,
									);
									// Match the Worker's lockOutbox order: lock the Conversation before its Turn.
									const [current] = await run(business<{ id: string }[]>`
										select c.id from platform.conversations c
										join platform.idempotency_records i on i.result->>'conversationId' = c.id
										where i.scope_type = 'agent' and i.scope_id = ${createIdempotencyScopeId(plan.message.agentId, plan.authority.actor.channelId)}
											and i.command_type = 'conversation.create' and i.idempotency_key = ${key}
											and i.actor_id = ${plan.authority.actor.actorId}
											and c.channel_id = ${plan.authority.actor.channelId}
											and i.status = 'completed'
										for update of c
									`);
									if (!current) return;
									await run(business`
										update platform.outbox_items set available_at = clock_timestamp(), updated_at = clock_timestamp()
										where scope_type = 'conversation' and scope_id = ${current.id}
											and operation = 'conversation.turn.submit.v1' and status = 'pending'
											and attempt_count = 0 and delivery_fence = 0
											and available_at > clock_timestamp() and available_at <> 'infinity'::timestamptz
									`);
								},
							}).catch((error: unknown) => {
								if (
									error instanceof ConversationExecutionError &&
									error.code === "personal_relay_key_unavailable"
								)
									return error;
								throw error;
							}),
						signal,
					);
					if (executionResult instanceof ConversationExecutionError)
						throw executionResult;
					// 新会话与入站媒体拒绝（#3227）的回执不关联 Conversation；其余状态都必须关联映射到的
					// Conversation。只有媒体拒绝带原因，且原因必须完整。
					const mediaRejection = executionResult.mediaRejection;
					if (
						executionResult.status === "new_conversation"
							? !rotated ||
								executionResult.conversationId !== null ||
								executionResult.executionId !== null ||
								mediaRejection !== undefined
							: executionResult.status === "busy_mode"
								? rotated ||
									executionResult.conversationId !== null ||
									executionResult.executionId !== null ||
									mediaRejection !== undefined ||
									!executionResult.busyMode ||
									!executionResult.busyCommand
								: executionResult.status === "media_rejected"
									? rotated ||
										executionResult.conversationId !== null ||
										executionResult.executionId !== null ||
										!isWecomMediaRejectionV1(mediaRejection)
									: rotated ||
										!executionResult.conversationId ||
										mediaRejection !== undefined
					)
						throw new TaskAuthorizationStoreError();
					// 排队位次只随本次受理响应返回，用于长连接首帧提示；不写入回执（§12.5）。
					const queuePosition = executionResult.queuePosition;
					if (
						queuePosition !== undefined &&
						(executionResult.status !== "accepted" ||
							!executionResult.executionId ||
							!Number.isSafeInteger(queuePosition) ||
							queuePosition < 1)
					)
						throw new TaskAuthorizationStoreError();
					// #3437：本次受理写入的是绑定当前 Execution 的补充指令时，长连接首帧说明正在补充。
					const [supplementRow] =
						executionResult.status === "accepted" &&
						executionResult.executionId &&
						queuePosition === undefined
							? await run(
									business<
										{ supplement: boolean }[]
									>`select exists (select 1 from platform.outbox_items s where s.request_id=${plan.eventKey} and s.operation='conversation.turn.supplement.v1' and s.payload->>'executionId'=${executionResult.executionId}) as supplement`,
								)
							: [];
					acceptedResult = {
						status: executionResult.status,
						conversationId: executionResult.conversationId,
						executionId: executionResult.executionId,
						...(queuePosition === undefined ? {} : { queuePosition }),
						...(supplementRow?.supplement ? { supplement: true as const } : {}),
						...(executionResult.busyMode === undefined
							? {}
							: { busyMode: executionResult.busyMode }),
						...(executionResult.busyCommand === undefined
							? {}
							: { busyCommand: executionResult.busyCommand }),
					};
					if (
						acceptedResult.status === "accepted" &&
						acceptedResult.conversationId &&
						predecessorExecutionId
					) {
						await run(business`
								insert into platform.wecom_conversation_predecessors
									(conversation_id, predecessor_execution_id, created_at)
								values (${acceptedResult.conversationId}, ${predecessorExecutionId}, clock_timestamp())
								on conflict (conversation_id) do nothing
							`);
					}
					if (queuePosition !== undefined) {
						const [interrupt] = await run(business<{ present: boolean }[]>`
							select exists (select 1 from platform.outbox_items
								where request_id = ${plan.eventKey} and operation = 'conversation.turn.stop.v1') as present`);
						if (interrupt?.present) acceptedResult.interrupt = true;
					}
					const {
						agentId,
						bindingReference,
						kind,
						senderId,
						peerId,
						conversationType,
						threadId,
					} = plan.message;
					const scope = {
						agentId,
						bindingReference,
						kind,
						senderId,
						peerId,
						conversationType,
						threadId,
					};
					const accepted = acceptedResult;
					if (!accepted) throw new TaskAuthorizationStoreError();
					if (
						priorRejection &&
						(!priorRejection.eligible ||
							mediaRejection ||
							accepted.status === "new_conversation" ||
							accepted.status === "busy_mode" ||
							(accepted.status === "accepted" && plan.message.text))
					) {
						await run(
							business`update platform.wecom_receipts set pending_media_hint_key=null where id=${priorRejection.id}`,
						);
					}
					const [busyQueue] =
						plan.connectionFence &&
						queuePosition !== undefined &&
						!accepted.interrupt &&
						(plan.message.media?.length ||
							plan.message.nativeNonText ||
							(await getBusyMode()) === "steer")
							? await run(business<{ execution_id: string }[]>`
								select execution_id from platform.conversation_executions
								where conversation_id=${accepted.conversationId}
									and status in ('submitted','processing','unknown')
								order by created_at,execution_id limit 1`)
							: [];
					const controlExecutionId =
						accepted.status === "new_conversation"
							? predecessorExecutionId
							: (busyQueue?.execution_id ?? null);
					// 回执只保存拒绝原因与上限，不保存下载地址、aeskey 或媒体内容。
					await run(business`insert into platform.wecom_receipts (id,request_digest,scope,actor_id,task_boundary,channel_revision,authorization_revision,connection_authorization_fact,acceptance_status,busy_mode,busy_command,conversation_id,execution_id,reply_handle,expires_at,created_at,updated_at,connection_bot_id,connection_fence,media_rejection_reason,media_rejection_max_bytes,pending_media_hint_key,control_execution_id,queue_reply_limited)
    values (${plan.eventKey},${plan.requestDigest},${business.json(scope)},${plan.authority.actor.actorId},${business.json(parseTaskAuthorizationBoundaryV1(plan.authority.actor.taskBoundary) as unknown as postgres.JSONValue)},${plan.authority.channelRevision},${plan.authority.actor.authorizationRevision},${plan.authority.connectionAuthorizationFact ? business.json(plan.authority.connectionAuthorizationFact as unknown as postgres.JSONValue) : null},${accepted.status},${accepted.busyMode ?? null},${accepted.busyCommand ?? null},${accepted.conversationId},${accepted.executionId},${plan.message.replyHandle},${new Date(plan.message.replyExpiresAt)},now(),now(),${plan.connectionFence?.botId ?? null},${plan.connectionFence?.fence ?? null},${mediaRejection?.reason ?? null},${mediaRejection?.maxBytes ?? null},${mediaRejection ? mappingKey : null},${controlExecutionId},${plan.limitQueueToReplyWindow === true})`);
					await audit(
						business,
						plan.eventKey,
						accepted.status === "unavailable"
							? "conversation_unavailable"
							: accepted.status === "new_conversation"
								? "conversation_started"
								: accepted.status === "media_rejected"
									? "media_rejected"
									: "accepted",
						{
							agentId: plan.message.agentId,
							actorId: plan.authority.actor.actorId,
						},
						plan.connectionFence ? "platform-worker" : "platform-api",
						signal,
					);
					await requireFinalAuthority(business);
				});
			} catch (error) {
				let caughtError = error;
				if (
					error instanceof ConversationExecutionError &&
					error.code === "personal_relay_key_unavailable"
				) {
					// The business savepoint rolled back all task/idempotency writes.
					// Recheck sender/channel authority after the Key wait before disclosing a reason.
					try {
						await requireFinalAuthority(sql);
						return readyToCommit({
							outcome: "unavailable" as const,
							reason: "personal_relay_key_unavailable" as const,
						});
					} catch (currentError) {
						caughtError = currentError;
					}
				}
				if (caughtError instanceof WecomAuthorizationDenied)
					return reject("denied");
				if (!(caughtError instanceof WecomAuthorizationRevoked))
					throw caughtError;
				await revokeUserTasksInTransaction(
					sql,
					plan.authority.actor.actorId,
					{
						workerId: this.#connectionHolderId ?? "platform-api",
						traceId: plan.eventKey,
						requestId: plan.eventKey,
					},
					signal,
				);
				return readyToCommit({ outcome: "denied" as const });
			}
			if (!acceptedResult) throw new TaskAuthorizationStoreError();
			return readyToCommit({
				outcome: "accepted",
				receipt: { receiptId: plan.eventKey, ...acceptedResult },
			} as const);
		});
		const finishCancellation = async () => {
			transactionSettled = true;
			signal.removeEventListener("abort", cancelOriginalTransaction);
			try {
				await cancelSql.end({ timeout: 1 });
			} finally {
				try {
					await cancellation;
				} finally {
					await admissionSql.end();
				}
			}
		};
		const cancellationSettled = committed.then(
			finishCancellation,
			finishCancellation,
		);
		this.#acceptSettlements.add(cancellationSettled);
		try {
			return (await committed).value;
		} catch (error) {
			if (signal.aborted) throw new TaskAuthorizationStoreError();
			throw error;
		} finally {
			try {
				await cancellationSettled;
			} finally {
				this.#acceptSettlements.delete(cancellationSettled);
			}
		}
	}
	async claim(): Promise<WecomDeliveryClaimV1 | null> {
		let unknown = 0;
		const claim = await this.#sql.begin(async (sql) => {
			// No external send occurs until prepare changes claimed to sending.
			// Preserve the original stream fence. A successor can claim after the stream closes.
			await sql`update platform.wecom_receipts r
			 set delivery_status='pending',lease_until=null,updated_at=now()
			 where r.id in (
				select candidate.id
				from platform.wecom_receipts candidate
				where candidate.connection_bot_id is not null
				  and candidate.delivery_status = 'claimed'
				  and candidate.stream_revalidation_notice is null
				  and not exists (
						select 1
						from platform.wecom_connections w
						where w.bot_id=candidate.connection_bot_id
						  and w.fence=candidate.connection_fence
						  and w.lease_until>clock_timestamp()
				  )
				order by candidate.created_at
				limit 25
				for update skip locked
			 )`;
			// A crashed window notice is ambiguous only for the notice. The final can still be delivered.
			await sql`update platform.wecom_receipts set stream_status='notice_unknown',stream_revalidation_notice=null,delivery_status='pending',lease_until=null,updated_at=now()
                where id in (select id from platform.wecom_receipts where stream_status='notice_sending' and delivery_status='sending' and lease_until<=now() order by created_at limit 25 for update skip locked)`;
			const expired = await sql<
				{ id: string; actor_id: string; scope: WecomScopeV1 }[]
			>`update platform.wecom_receipts set delivery_status='unknown',updated_at=now() where id in (select id from platform.wecom_receipts where delivery_status='sending' and stream_status<>'notice_sending' and lease_until<=now() order by created_at limit 25 for update skip locked) returning id,actor_id,scope`;
			unknown = expired.length;
			// #3229：发送中断的回执里，已开始的媒体保持未确认，尚未开始的媒体不再发送。
			if (expired.length)
				await settleReceiptMedia(
					sql,
					expired.map((row) => row.id),
				);
			for (const row of expired)
				await audit(
					sql,
					row.id,
					"unknown",
					{ agentId: row.scope.agentId, actorId: row.actor_id },
					"platform-worker",
				);
			// #3076：状态响应或恢复路径可能先把执行记为 completed，Runtime 事件稍后才排空入库。
			// 答案只来自已落库的 text.delta，所以 completed 要等 Runtime 的终态事件落库（它之前的
			// 正文与结果文件都已按序提交，同 #1524 关闭 outbox 的判据）；failed、cancelled 只发固定
			// 文案，不必等待。
			// #3077：回答未就绪的已受理回执在有效期最后 30 秒内领取，由 Core 发送超时提示；已过期的照旧领取。
			// #3374：同一 Execution 有更晚受理的回执时，这条附件消息已与随后的消息合并为一个任务，立即领取，
			// 由 Core 以“已合并”说明结束它的 stream；回复只由最晚受理的回执承担。
			// #3437：补充指令也绑定原 Execution，但不承担回复，也不让原消息算作已合并。它在被 Runtime
			// 接受或失败后立即领取，由 Core 发补充指令说明；转入排队时回执已改绑新 Execution，按普通
			// 排队消息处理。
			const [row] = await sql<
				(Row &
					ExecutionFailureFactRowV1 & {
						execution_status: string | null;
						predecessor_stop: WecomStopStateV1 | null;
						execution_stop: WecomStopStateV1 | null;
						confirmed_stop: boolean;
						answer_ready: boolean;
						reply_deadline: Date;
						merged: boolean;
						has_text: boolean | null;
						supplement_state: "pending" | "accepted" | "failed" | null;
						supplement_failure_code: string | null;
						conversation_status: string | null;
						conversation_isolation_pending: boolean;
						trace_id: string | null;
						queued: boolean;
						queue_failure_code: string | null;
						queued_count: string | null;
					})[]
			>`select r.*,${wecomStreamDeadline(sql)} as reply_deadline,e.status as execution_status,ready.answer_ready,merging.merged,owner.has_text,supplementing.supplement_state,supplementing.supplement_failure_code,c.status as conversation_status,exists (select 1 from platform.conversation_generation_tombstones t where t.conversation_id=r.conversation_id and t.status='pending') as conversation_isolation_pending,(select a.trace_id from platform.conversation_audit_events a where a.execution_id=r.execution_id order by a.occurred_at,a.id limit 1) as trace_id,${executionFailureFactsSql(sql)},
    case when r.acceptance_status='new_conversation' then (
      select ${wecomStopState(sql)} from platform.conversation_executions p
      left join platform.conversation_stops s on s.execution_id=p.execution_id
      where p.execution_id=r.control_execution_id
    ) else waiting_stop.state end as predecessor_stop,
    (select ${wecomStopState(sql)} from platform.conversation_executions p
      join platform.conversation_stops s on s.execution_id=p.execution_id
      where p.execution_id=e.execution_id and s.status='submitted'
    ) as execution_stop,
    exists (select 1 from platform.conversation_stops s where s.execution_id=e.execution_id and s.status='completed') as confirmed_stop,
    coalesce(e.task_wait_order is not null,false) as queued,
    (select m.failure_code from platform.conversation_messages m where m.execution_id=e.execution_id and m.conversation_id=e.conversation_id order by m.created_at,m.message_id limit 1) as queue_failure_code,
    case when r.acceptance_status='busy' then (select count(*)::text from platform.conversation_executions q where q.conversation_id=r.conversation_id and q.status='waiting') end as queued_count
    from platform.wecom_receipts r left join platform.conversation_executions e on e.execution_id=r.execution_id left join platform.conversations c on c.id=r.conversation_id
    left join lateral ${wecomWaitingStop(sql)} waiting_stop on true
    cross join lateral (select ${wecomAnswerReady(sql)} as answer_ready) ready
    left join lateral ${answerReceipt(sql)} owner on true
    cross join lateral (select r.acceptance_status='accepted' and r.id<>owner.id
      and not exists (select 1 from platform.outbox_items s where s.request_id=r.id
        and s.operation='conversation.turn.supplement.v1' and s.payload->>'executionId'=r.execution_id) as merged) merging
    left join lateral (select case when m.status='failed' or s.status='failed' then 'failed' when s.status='succeeded' then 'accepted' else 'pending' end as supplement_state,m.failure_code as supplement_failure_code from platform.outbox_items s left join platform.conversation_messages m on m.message_id=s.payload->>'messageId' and m.conversation_id=r.conversation_id where s.request_id=r.id and s.operation='conversation.turn.supplement.v1' and s.payload->>'executionId'=r.execution_id limit 1) supplementing on true
    where platform.personal_runtime_reply_allowed(r.execution_id,r.actor_id,r.scope->>'conversationType')
      and ${wecomContentOpen(sql)}
      and ${receiptConnectionCurrent(sql, this.#connectionHolderId, true)} and (r.delivery_status='pending' or (r.delivery_status='claimed' and r.lease_until<=now())) and (r.acceptance_status!='accepted' or (supplementing.supplement_state is not null and supplementing.supplement_state<>'pending') or (supplementing.supplement_state is null and ((merging.merged and (owner.has_text or not exists (select 1 from platform.outbox_items o where o.id='conversation:turn:' || r.execution_id and o.status='pending' and o.attempt_count=0 and o.delivery_fence=0 and o.available_at>clock_timestamp()))) or ready.answer_ready)) or (r.stream_status='open' and (r.stream_revalidation_notice is not null or ${wecomStreamDeadline(sql)}<=now()+(${wecomReplyTimeoutNoticeLeadMsV1}::bigint*interval '1 millisecond')))) order by r.created_at limit 1 for update of r skip locked`;
			if (!row) return null;
			if (
				row.scope.kind === "wecom_bot" &&
				row.stream_status === "open" &&
				row.stream_revalidation_notice === null &&
				row.acceptance_status === "accepted" &&
				!row.answer_ready &&
				!row.merged &&
				!row.supplement_state &&
				row.execution_status === "submitted" &&
				row.execution_id
			) {
				// 临近回执截止时，和受理共用 Conversation 锁：先复核承担者，再结束其未认领窗口。
				const [conversation] = await sql`select id from platform.conversations
					where id=${row.conversation_id} for update skip locked`;
				if (!conversation) return null;
				const [owner] = await sql`select r.id from platform.wecom_receipts r
					where r.id=${row.id} and r.id=(select id from ${answerReceipt(sql)} owner)`;
				if (!owner) return null;
				await sql`update platform.outbox_items set available_at=clock_timestamp(), updated_at=clock_timestamp()
					where id=${`conversation:turn:${row.execution_id}`} and operation='conversation.turn.submit.v1'
					and status='pending' and attempt_count=0 and delivery_fence=0
					and isfinite(available_at) and available_at>clock_timestamp()`;
			}
			const projectDeadline =
				row.stream_status === "open" && row.connection_bot_id !== null;
			const [leased] = await sql<
				{ stream_status: string }[]
			>`update platform.wecom_receipts r set delivery_status='claimed',fence=fence+1,lease_until=now()+interval '30 seconds',updated_at=now(),
                provider_reply_expires_at=case when ${projectDeadline} then ${wecomProviderReplyDeadline(sql)} else r.provider_reply_expires_at end,
                expires_at=case when ${projectDeadline} then ${wecomStreamDeadline(sql)} else r.expires_at end,
                stream_status=case when stream_status='open' and ${wecomStreamDeadline(sql)}<=now()
                    then case when stream_revalidation_notice is null then 'expired' else 'notice_failed' end else stream_status end,
                stream_revalidation_notice=case when ${wecomStreamDeadline(sql)}<=now() then null else stream_revalidation_notice end,
                connection_fence=case when connection_bot_id is not null and (stream_status<>'open' or stream_revalidation_notice is not null or ${wecomStreamDeadline(sql)}<=clock_timestamp())
                    then (select w.fence from platform.wecom_connections w where w.bot_id=r.connection_bot_id and w.agent_id=r.scope->>'agentId'
                      and w.binding_reference=r.scope->>'bindingReference' and w.holder_id=${this.#connectionHolderId} and w.lease_until>clock_timestamp())
                    else connection_fence end
                where id=${row.id} and ${receiptConnectionCurrent(sql, this.#connectionHolderId, true)} returning stream_status`;
			if (!leased) return null;
			// 合并和补充回执不承担原任务答案。
			const answerExecutionId =
				row.merged || row.supplement_state ? null : row.execution_id;
			const nativeStream = row.connection_bot_id !== null;
			const deltas = answerExecutionId
				? await readTextPrefix(sql, answerExecutionId, nativeStream)
				: { rows: [], complete: true };
			const unready = row.acceptance_status === "accepted" && !row.answer_ready;
			const resultFiles =
				answerExecutionId && row.execution_status === "completed"
					? await sql<
							{
								file_id: string;
								name: string;
								media_type: string;
								size_bytes: string;
								workspace_reference: string | null;
								sequence: string;
							}[]
						>`select file_id,name,media_type,size_bytes,workspace_reference,sequence from (
							select distinct on (e.event_payload->>'fileId')
								e.event_payload->>'fileId' as file_id,
								e.event_payload->>'name' as name,
								e.event_payload->>'mediaType' as media_type,
								e.event_payload->>'sizeBytes' as size_bytes,
								e.event_payload->>'workspaceReference' as workspace_reference,
								e.sequence::text as sequence
							from platform.conversation_events e
							join platform.files f
								on f.file_id=e.event_payload->>'fileId'
								and f.conversation_id=e.conversation_id
								and f.record->>'executionId'=e.execution_id
								and f.record->>'kind'='result'
								and f.record->>'status'='available'
								and coalesce(f.record->>'objectVersion','')<>''
								and coalesce(f.record->>'etag','')<>''
								and f.record->'descriptor'->>'name'=e.event_payload->>'name'
								and f.record->'descriptor'->>'mediaType'=e.event_payload->>'mediaType'
								and f.record->'descriptor'->>'sizeBytes'=e.event_payload->>'sizeBytes'
								and coalesce(f.record->>'workspaceReference','')=coalesce(e.event_payload->>'workspaceReference','')
							where e.execution_id=${row.execution_id}
								and e.event_type='result.file'
							order by e.event_payload->>'fileId',e.sequence
						) confirmed order by sequence::bigint`
					: [];
			return {
				receiptId: row.id,
				fence: row.fence + 1,
				scope: row.scope,
				actorId: row.actor_id,
				channelRevision: row.channel_revision,
				replyHandle: row.reply_handle,
				replyExpiresAt: row.reply_deadline.toISOString(),
				...(leased.stream_status !== "open" ? { streamClosed: true } : {}),
				...(leased.stream_status === "open" &&
				row.stream_revalidation_notice !== null
					? {
							noticeUnsubmitted: row.stream_revalidation_notice
								? ("revalidation" as const)
								: ("window" as const),
						}
					: {}),
				taskBoundary: parseTaskAuthorizationBoundaryV1(row.task_boundary),
				...(row.connection_authorization_fact
					? { connectionAuthorizationFact: row.connection_authorization_fact }
					: {}),
				acceptanceStatus: row.acceptance_status,
				...(row.busy_mode
					? { busyMode: row.busy_mode as "interrupt" | "steer" | "queue" }
					: {}),
				...(row.busy_command
					? { busyCommand: row.busy_command as "query" | "set" | "invalid" }
					: {}),
				...(row.acceptance_status === "media_rejected"
					? { mediaRejection: readMediaRejection(row) }
					: {}),
				executionStatus: row.execution_status,
				...(row.predecessor_stop
					? { predecessorStop: row.predecessor_stop }
					: {}),
				...(row.execution_stop ? { executionStop: row.execution_stop } : {}),
				...(row.confirmed_stop ? { confirmedStop: true as const } : {}),
				answerReady: row.answer_ready,
				...(row.merged
					? { merged: true, mergedIntoAttachment: row.has_text === false }
					: {}),
				...(row.supplement_state
					? {
							supplement: {
								status: row.supplement_state,
								failureCode: row.supplement_failure_code,
							},
						}
					: {}),
				// #3376：经排队受理的执行带上未开始即结束的原因，Core 据此给出排队结果；繁忙回执
				// 带当前排队条数，用于“排队已满”提示。
				...(row.queued && row.acceptance_status === "accepted"
					? { queue: { failureCode: row.queue_failure_code } }
					: {}),
				...(row.acceptance_status === "busy" && row.queued_count !== null
					? { queuedCount: Number(row.queued_count) }
					: {}),
				// #3184：失败文案按回执所属会话的当前状态附带 /new 指引；代次隔离与
				// status=unavailable 一样拒绝后续消息（ConversationExecutionTask 的提交判据），
				// 所以同样算作会话不可用。
				...(row.conversation_status === "unavailable" ||
				row.conversation_isolation_pending
					? { conversationUnavailable: true }
					: {}),
				textDeltas: deltas.complete || unready ? deltas.rows : [],
				...(!deltas.complete ? { answerTooLong: true } : {}),
				...(nativeStream ? { nativeStream: true as const } : {}),
				conversationId: row.conversation_id,
				executionId: row.execution_id,
				media: resultFiles.flatMap((file) => {
					const sizeBytes = Number(file.size_bytes);
					return Number.isSafeInteger(sizeBytes) && sizeBytes >= 0
						? [
								{
									fileId: file.file_id,
									name: file.name,
									mediaType: file.media_type,
									sizeBytes,
									workspaceReference: file.workspace_reference ?? null,
								},
							]
						: [];
				}),
				// #3377：失败说明按已持久的受限原因分类；内部错误附执行的追踪编号。
				...(row.execution_status === "failed"
					? { failure: executionFailureFactsV1(row) }
					: {}),
				traceId: row.trace_id ?? null,
			};
		});
		for (let i = 0; i < unknown; i++) this.#observe("unknown");
		return claim;
	}
	/**
	 * #3377：把仍由本次领取持有的回执延迟到 `delayMs` 之后再领取。
	 * 已进入发送状态时，只有确认未提交终帧才撤销发送意图和待发送的媒体计划。
	 * ACK 待核实的原流保留到期时间，后续领取仅可重新判定主动结果路径。
	 */
	async defer(
		claim: WecomDeliveryClaimV1,
		delayMs: number,
		mode?: "unsubmitted" | "notice_unsubmitted" | "stream_ack_unknown",
	): Promise<void> {
		if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 60_000)
			throw new TaskAuthorizationStoreError();
		if (mode === "notice_unsubmitted") {
			// Older Workers see an ordinary unsubmitted receipt. Only sending + notice_sending is ambiguous.
			await this
				.#sql`update platform.wecom_receipts r set delivery_status='claimed',stream_status='open',
				provider_reply_expires_at=${wecomProviderReplyDeadline(this.#sql)},expires_at=${wecomStreamDeadline(this.#sql)},
				lease_until=least(${wecomStreamDeadline(this.#sql)},now()+(${delayMs}::bigint*interval '1 millisecond')),updated_at=now()
				where r.id=${claim.receiptId} and r.fence=${claim.fence}
					and r.actor_id=${claim.actorId} and r.scope=${this.#sql.json({ ...claim.scope })}
					and r.final_route is null
					and ((r.delivery_status='sending' and r.stream_status='notice_sending' and r.stream_revalidation_notice is not null)
						or (r.delivery_status='claimed' and r.stream_status='open'))`;
			return;
		}
		if (mode) {
			const blockedByStreamAck = mode === "stream_ack_unknown";
			await this.#sql.begin(async (sql) => {
				const [receipt] = await sql`
					update platform.wecom_receipts r
					set delivery_status='claimed',final_route=null,
						provider_reply_expires_at=case when r.connection_bot_id is not null and r.final_route='passive'
							then ${wecomProviderReplyDeadline(sql)} else r.provider_reply_expires_at end,
						expires_at=case when r.final_route='passive' then ${wecomStreamDeadline(sql)} else r.expires_at end,
						lease_until=case when ${blockedByStreamAck} then greatest(${wecomStreamDeadline(sql)},now())
							else now()+(${delayMs}::bigint*interval '1 millisecond') end, updated_at=now()
					where r.id=${claim.receiptId} and r.fence=${claim.fence}
						and r.actor_id=${claim.actorId} and r.scope=${sql.json({ ...claim.scope })}
						and ${unsubmittedReceipt(sql, !blockedByStreamAck)}
					returning r.id`;
				if (receipt)
					await sql`delete from platform.wecom_receipt_media where receipt_id=${claim.receiptId} and status='pending'`;
			});
			return;
		}
		await this
			.#sql`update platform.wecom_receipts set lease_until=now()+(${delayMs}::bigint*interval '1 millisecond'),updated_at=now() where id=${claim.receiptId} and fence=${claim.fence} and delivery_status='claimed'`;
	}
	async #canPrepareNativeWindowNotice(
		sql: postgres.TransactionSql,
		claim: WecomDeliveryClaimV1,
		unsubmitted?: "unsubmitted",
	): Promise<boolean> {
		if (
			!claim.nativeStream ||
			!claim.executionId ||
			claim.answerReady !== false
		)
			return true;
		const [execution] =
			await sql`select execution_id from platform.conversation_executions
			where execution_id=${claim.executionId} for share skip locked`;
		if (execution) {
			const [snapshot] = await sql<
				{ ready: boolean }[]
			>`select ${wecomAnswerReady(sql)} as ready
				from platform.conversation_executions e where e.execution_id=${claim.executionId}`;
			if (snapshot && !snapshot.ready) return true;
		}
		// Release only this claim. The next read can use the exact terminal on the same open stream.
		const [released] = await sql`update platform.wecom_receipts r
			set delivery_status='pending',final_route=null,lease_until=null,updated_at=clock_timestamp()
			where r.id=${claim.receiptId} and r.execution_id=${claim.executionId}
				and r.fence=${claim.fence} and r.actor_id=${claim.actorId} and r.scope=${sql.json({ ...claim.scope })}
				and ${unsubmitted ? unsubmittedReceipt(sql) : sql`r.delivery_status='claimed' and r.stream_status='open'`}
			returning r.id`;
		if (released && unsubmitted)
			await sql`delete from platform.wecom_receipt_media where receipt_id=${claim.receiptId} and status='pending'`;
		return false;
	}

	/**
	 * #3377：有效期将尽仍不能完成复核时，为不含业务内容的固定失败说明推进到 `sending`。只核对已持久
	 * 的事实：本次领取仍持有回执、未过期且长连接持有者未变；Agent 授权修订与渠道修订仍是受理时的值。
	 * 不要求 Agent 服务就绪，也不登记媒体。
	 */
	async prepareNotice(
		claim: WecomDeliveryClaimV1,
		intent?: "window_notice",
		unsubmitted?: "unsubmitted",
	): Promise<"prepared" | "changed" | "stale"> {
		const noticeRequiresRevalidation = claim.noticeUnsubmitted
			? claim.noticeUnsubmitted === "revalidation"
			: null;
		return this.#sql.begin(async (sql) => {
			if (
				intent === "window_notice" &&
				!claim.noticeUnsubmitted &&
				!(await this.#canPrepareNativeWindowNotice(sql, claim, unsubmitted))
			)
				return "stale";
			const [row] = await sql<{ current: boolean }[]>`select exists (
    select 1 from platform.agents a join platform.agent_configuration_revisions c on c.agent_id=a.id and c.revision=a.current_configuration_revision
    where a.id=r.scope->>'agentId' and a.authorization_revision=r.authorization_revision and c.configuration->>'channelRevision'=${claim.channelRevision} and r.channel_revision=${claim.channelRevision}
   ) as current from platform.wecom_receipts r where r.id=${claim.receiptId} and r.fence=${claim.fence} and r.actor_id=${claim.actorId} and r.scope=${sql.json({ ...claim.scope })}
     and ${unsubmitted ? unsubmittedReceipt(sql) : sql`r.delivery_status='claimed'`}
     and ${wecomContentOpen(sql)} and r.lease_until>now() and r.stream_status='open' and r.stream_revalidation_notice is not distinct from ${noticeRequiresRevalidation}::boolean and ${wecomStreamDeadline(sql)}>now() and (r.connection_bot_id is null or exists (select 1 from platform.wecom_connections w where w.bot_id=r.connection_bot_id and w.fence=r.connection_fence and w.holder_id=${this.#connectionHolderId} and w.lease_until>clock_timestamp())) for update of r`;
			if (!row) return "stale";
			if (!row.current) return "changed";
			if (unsubmitted)
				await sql`delete from platform.wecom_receipt_media where receipt_id=${claim.receiptId} and status='pending'`;
			await sql`update platform.wecom_receipts r set delivery_status='sending',final_route=null,
				provider_reply_expires_at=case when ${intent === "window_notice"} then ${wecomProviderReplyDeadline(sql)} else r.provider_reply_expires_at end,
				expires_at=case when ${intent === "window_notice"} then ${wecomStreamDeadline(sql)} else r.expires_at end,
				stream_status=case when ${intent === "window_notice"} then 'notice_sending' else stream_status end,
				stream_revalidation_notice=${intent === "window_notice" ? true : null},
				lease_until=now()+(case when scope->>'kind'='wecom_app' then interval '3 minutes' else interval '30 seconds' end),updated_at=now() where id=${claim.receiptId} and fence=${claim.fence}`;
			await audit(
				sql,
				claim.receiptId,
				"sending",
				{ agentId: claim.scope.agentId, actorId: claim.actorId },
				"platform-worker",
			);
			return "prepared";
		});
	}
	/**
	 * #3377：当前连接持有者仍在处理、尚未进入终态回复、且距回复有效期结束超过 30 秒的长连接回执
	 * （工程 Spec §14.2.4）。最后 30 秒由终态回复定稿，不再发进度帧。
	 */
	async progressCandidates(): Promise<WecomProgressCandidateV1[]> {
		if (!this.#connectionHolderId) return [];
		const rows = await this.#sql<
			{
				id: string;
				execution_id: string;
				scope: WecomScopeV1;
				actor_id: string;
				channel_revision: string;
				task_boundary: TaskAuthorizationBoundaryV1;
				connection_authorization_fact: WecomConnectionAuthorizationFactV1 | null;
				reply_handle: string;
				stream_frame_seq: number;
				native_waiting_reserved: boolean;
				last_sequence: string | null;
			}[]
		>`select r.id,r.execution_id,r.scope,r.actor_id,r.channel_revision,r.task_boundary,r.connection_authorization_fact,r.reply_handle,r.stream_frame_seq,
    r.stream_frame_seq>r.control_frame_count as native_waiting_reserved,(select max(t.sequence) from platform.conversation_events t where t.execution_id=e.execution_id and (t.event_type='text.phase' or (t.event_type='text.delta' and t.event_payload->>'phase' is distinct from 'commentary')))::text as last_sequence
    from platform.wecom_receipts r join platform.conversation_executions e on e.execution_id=r.execution_id
    join platform.wecom_connections w on w.bot_id=r.connection_bot_id
    where ${progressReceiptEligible(this.#sql, this.#connectionHolderId)}
    order by r.created_at limit 64`;
		return rows.map((row) => ({
			receiptId: row.id,
			executionId: row.execution_id,
			scope: row.scope,
			actorId: row.actor_id,
			channelRevision: row.channel_revision,
			taskBoundary: parseTaskAuthorizationBoundaryV1(row.task_boundary),
			...(row.connection_authorization_fact
				? { connectionAuthorizationFact: row.connection_authorization_fact }
				: {}),
			replyHandle: row.reply_handle,
			streamFrameSeq: row.stream_frame_seq,
			nativeWaitingReserved: row.native_waiting_reserved,
			revision: row.last_sequence ?? "",
		}));
	}
	/** 只读取该轮的正文增量，不查询阶段、工具或推理事件。 */
	async progressSnapshot(
		candidate: WecomProgressCandidateV1,
	): Promise<WecomProgressSnapshotV1 | null> {
		const [execution] = await this.#sql`
			select r.id from platform.wecom_receipts r
			where r.id=${candidate.receiptId} and r.execution_id=${candidate.executionId}
			and r.reply_handle=${candidate.replyHandle} and r.actor_id=${candidate.actorId}
			and r.channel_revision=${candidate.channelRevision}
			and r.scope=${this.#sql.json({ ...candidate.scope })}
			and platform.personal_runtime_reply_allowed(r.execution_id,r.actor_id,r.scope->>'conversationType')
			and ${wecomContentOpen(this.#sql)}`;
		if (!execution) return null;
		const text = await readTextPrefix(this.#sql, candidate.executionId, true);
		return { textDeltas: text.rows, answerComplete: text.complete };
	}
	/** 预留进度帧时复核原执行仍在处理、终态回复窗口尚未开始，以及回执路由和连接租约仍有效。 */
	async reserveStreamFrame(
		candidate: WecomProgressCandidateV1,
	): Promise<number | null> {
		const holderId = this.#connectionHolderId;
		if (!holderId) return null;
		return this.#sql.begin("isolation level read committed", async (sql) => {
			// 合并与终态写入都会锁住原执行。任一行忙时跳过进度帧，下一条语句以新快照复核资格。
			const [locked] =
				await sql`select r.id from platform.conversation_executions e
				join platform.wecom_receipts r on r.execution_id=e.execution_id
				join platform.wecom_connections w on w.bot_id=r.connection_bot_id
				where e.execution_id=${candidate.executionId} and r.id=${candidate.receiptId}
				for share of e,w skip locked for update of r skip locked`;
			if (!locked) return null;
			const [row] = await sql<{ stream_frame_seq: number }[]>`
				update platform.wecom_receipts r set stream_frame_seq=r.stream_frame_seq+1,${reserveWecomStreamWindow(sql)}
				from platform.conversation_executions e, platform.wecom_connections w
				where r.id=${candidate.receiptId} and r.reply_handle=${candidate.replyHandle}
					and r.actor_id=${candidate.actorId} and r.scope=${sql.json({ ...candidate.scope })}
					and r.channel_revision=${candidate.channelRevision}
					and e.execution_id=${candidate.executionId}
					and e.execution_id=r.execution_id and w.bot_id=r.connection_bot_id
					and (r.stream_frame_seq>r.control_frame_count) = ${candidate.nativeWaitingReserved}
					and ${progressReceiptEligible(sql, holderId)}
				returning r.stream_frame_seq`;
			return row ? row.stream_frame_seq : null;
		});
	}
	async maySendContent(
		claim: WecomDeliveryClaimV1,
		purpose?: true | "media",
	): Promise<boolean> {
		const sql = this.#sql;
		const eligible = receiptSendCurrent(
			sql,
			this.#connectionHolderId,
			claim,
			purpose === "media",
		);
		const [row] =
			purpose === true
				? await sql`update platform.wecom_receipts r
				set stream_frame_seq=r.stream_frame_seq+1,${reserveWecomStreamWindow(sql)}
				where r.final_route='passive' and r.connection_bot_id is not null and ${eligible}
				returning id`
				: await sql`select id from platform.wecom_receipts r where ${eligible}`;
		return Boolean(row);
	}
	async prepare(
		claim: WecomDeliveryClaimV1,
		authority: WecomAuthorityV1,
		media: readonly WecomOutboundMediaV1[] = [],
		intent?: "active" | "window_notice",
	): Promise<boolean> {
		if (
			authority.actor.agentId !== claim.scope.agentId ||
			authority.actor.actorId !== claim.actorId ||
			authority.channelRevision !== claim.channelRevision ||
			!sameWecomConnectionAuthorizationFactV1(
				authority.connectionAuthorizationFact,
				claim.connectionAuthorizationFact,
			)
		)
			return false;
		// #3229：每次回复最多 10 个媒体，按发送顺序记录；文件引用必须是本次领取给出的结果文件。
		const claimed = new Set((claim.media ?? []).map((file) => file.fileId));
		if (
			(intent === "window_notice" && media.length > 0) ||
			media.length > 10 ||
			new Set(media.map((file) => file.fileId)).size !== media.length ||
			media.some(
				(file) =>
					!claimed.has(file.fileId) ||
					!["image", "video", "file"].includes(file.kind),
			)
		)
			throw new TaskAuthorizationStoreError();
		const resumingWindowNotice =
			intent === "window_notice" && claim.noticeUnsubmitted === "window";
		return this.#sql.begin(async (sql) => {
			if (
				intent === "window_notice" &&
				!resumingWindowNotice &&
				!(await this.#canPrepareNativeWindowNotice(sql, claim))
			)
				return false;
			// 20,480 bytes can need eleven UTF-8 parts with 10-second sends.
			const rows =
				await sql`update platform.wecom_receipts r set delivery_status='sending',
                    final_route=${intent === "window_notice" ? null : (intent ?? "passive")},
                    expires_at=case when ${intent === undefined} then ${wecomProviderReplyDeadline(sql)} else r.expires_at end,
                    stream_status=case when ${intent === "window_notice"} then 'notice_sending' else stream_status end,
                    stream_revalidation_notice=${intent === "window_notice" ? false : null},
                    lease_until=now()+(case when scope->>'kind'='wecom_app' then interval '3 minutes' else interval '30 seconds' end),updated_at=now() where id=${claim.receiptId} and fence=${claim.fence} and actor_id=${authority.actor.actorId} and scope=${sql.json({ ...claim.scope })} and delivery_status='claimed' and lease_until>now() and final_route is null and ${intent === "active" ? sql`stream_status<>'open'` : sql`stream_status='open' and stream_revalidation_notice is not distinct from ${resumingWindowNotice ? false : null}::boolean and ${wecomStreamDeadline(sql)}>clock_timestamp()`} and ${receiptConnectionCurrent(sql, this.#connectionHolderId)} and platform.personal_runtime_reply_allowed(execution_id,actor_id,scope->>'conversationType') and ${wecomContentOpen(sql)} and exists (
    select 1 from platform.agents a join platform.agent_applications m on m.agent_id=a.id join platform.agent_configuration_revisions c on c.agent_id=a.id and c.revision=a.current_configuration_revision
				where a.id=${claim.scope.agentId} and a.authorization_revision=${authority.actor.authorizationRevision} and a.authorization_revision=r.authorization_revision and c.configuration->>'channelRevision'=r.channel_revision and m.management_revision=${authority.managementRevision} and m.status='available' and (m.service_availability='ready' or (m.desired_state='running' and exists(select 1 from platform.conversation_executions e where e.execution_id=r.execution_id and e.personal_runtime_target is not null))) and c.configuration->>'channelRevision'=${claim.channelRevision}
   ) returning id`;
			if (rows.length) {
				for (const [ordinal, file] of media.entries())
					await sql`insert into platform.wecom_receipt_media (receipt_id,ordinal,file_id,kind,status,created_at,updated_at) values (${claim.receiptId},${ordinal},${file.fileId},${file.kind},'pending',now(),now())`;
				if (intent !== "window_notice")
					await audit(
						sql,
						claim.receiptId,
						"sending",
						{
							agentId: claim.scope.agentId,
							actorId: claim.actorId,
						},
						"platform-worker",
					);
			}
			return rows.length === 1;
		});
	}
	/**
	 * #3229：按文件记录发送进度。`sending` 要求回执仍由本次领取持有（fence、发送中、租约与回复
	 * 有效期、长连接持有者）且该文件尚未开始，同时延长发送租约，覆盖读取与分片上传；结果只能跟在
	 * `sending` 之后。回执行锁与 claim 的租约到期处理互斥。
	 */
	async progressMedia(
		claim: WecomDeliveryClaimV1,
		ordinal: number,
		status: WecomMediaProgressStatusV1,
	): Promise<boolean> {
		if (
			!Number.isSafeInteger(ordinal) ||
			ordinal < 0 ||
			ordinal > 9 ||
			!["sending", "sent", "failed", "unknown"].includes(status)
		)
			throw new TaskAuthorizationStoreError();
		const starting = status === "sending";
		return this.#sql.begin(async (sql) => {
			const [receipt] = starting
				? await sql`select id from platform.wecom_receipts r where ${receiptSendCurrent(sql, this.#connectionHolderId, claim, true)} and r.stream_status<>'notice_sending' for update`
				: await sql`select id from platform.wecom_receipts where id=${claim.receiptId} and fence=${claim.fence} and delivery_status='sending' for update`;
			if (!receipt) return false;
			const changed =
				await sql`update platform.wecom_receipt_media set status=${status},updated_at=now() where receipt_id=${claim.receiptId} and ordinal=${ordinal} and status=${starting ? "pending" : "sending"} returning ordinal`;
			if (changed.length !== 1) return false;
			if (starting)
				await sql`update platform.wecom_receipts set lease_until=greatest(lease_until,now()+interval '300 seconds'),updated_at=now() where id=${claim.receiptId}`;
			return true;
		});
	}
	/** Only branches with a user-visible control receipt enter this list. */
	#busyNotices(sql: postgres.ISql) {
		return sql`
			from platform.wecom_receipts r
			join platform.conversation_executions e on e.execution_id=r.execution_id
			left join lateral ${wecomWaitingStop(sql)} stop on true
			left join lateral (
				select o.operation,o.payload->>'executionId' as execution_id,o.payload->>'messageId' as message_id
				from platform.outbox_items o
				where o.scope_type='conversation' and o.scope_id=e.conversation_id and o.request_id=r.id
					and o.operation in ('conversation.turn.stop.v1','conversation.turn.supplement.v1')
					and o.payload->>'executionId'<>e.execution_id
				order by o.operation limit 1
			) source on true
			left join platform.conversation_executions busy on busy.execution_id=coalesce(source.execution_id,r.control_execution_id)
			cross join lateral (select case
				when stop.state='unknown' and not r.stop_unknown_notice_handled then 'stop_unknown'
				when r.busy_notice_execution_id is null and source.operation='conversation.turn.stop.v1'
					and stop.state='stopping' and stop.execution_id=busy.execution_id then 'interrupt'
				when r.busy_notice_execution_id is null and stop.state is distinct from 'unknown'
					and e.status='waiting'
					and (busy.status in ('submitted','processing','unknown')
						or (source.operation='conversation.turn.supplement.v1'
							and source.message_id=e.queued_supplement_message_id))
					and source.operation is distinct from 'conversation.turn.stop.v1' then 'queued'
				end as kind) notice
			where notice.kind is not null and r.acceptance_status='accepted'
				and e.status in ('waiting','submitted')
				and r.connection_bot_id is not null and r.delivery_status='pending' and r.stream_status='open'
				and ${wecomStreamDeadline(sql)}>clock_timestamp()
				and platform.personal_runtime_reply_allowed(r.execution_id,r.actor_id,r.scope->>'conversationType')
				and ${wecomContentOpen(sql)}
				and ${receiptConnectionCurrent(sql, this.#connectionHolderId)}
				and ${wecomReceiptRevisionsCurrent(sql)}
		`;
	}

	async listQueueNotices(): Promise<WecomQueueNoticeV1[]> {
		if (!this.#connectionHolderId) return [];
		const rows = await this.#sql<
			{
				id: string;
				scope: WecomScopeV1;
				reply_handle: string;
				actor_id: string;
				task_boundary: TaskAuthorizationBoundaryV1;
				channel_revision: string;
				connection_authorization_fact: WecomConnectionAuthorizationFactV1 | null;
				execution_id: string;
				kind: WecomQueueNoticeV1["kind"];
			}[]
		>`
			select r.id,r.scope,r.reply_handle,r.actor_id,r.task_boundary,r.channel_revision,
				r.connection_authorization_fact,case when notice.kind='stop_unknown' then stop.execution_id else busy.execution_id end as execution_id,notice.kind
			${this.#busyNotices(this.#sql)}
			order by r.created_at,r.id limit 200
		`;
		return rows.map((row) => ({
			receiptId: row.id,
			scope: row.scope,
			replyHandle: row.reply_handle,
			actorId: row.actor_id,
			taskBoundary: parseTaskAuthorizationBoundaryV1(row.task_boundary),
			channelRevision: row.channel_revision,
			...(row.connection_authorization_fact
				? { connectionAuthorizationFact: row.connection_authorization_fact }
				: {}),
			executionId: row.execution_id,
			kind: row.kind,
		}));
	}

	async reserveBusyNotice(
		notice: WecomBusyNoticeV1,
	): Promise<WecomBusyNoticeReservationV1> {
		if (!this.#connectionHolderId) return "stale";
		return this.#sql.begin(async (sql) => {
			// Competing receipts share one cooldown per original Execution.
			await sql`select pg_advisory_xact_lock(pg_catalog.hashtextextended(${`wecom:busy-notice:${notice.executionId}`},0))`;
			const [eligible] =
				notice.kind === "steered"
					? await sql`select r.id from platform.wecom_receipts r
					where r.id=${notice.receiptId} and r.execution_id=${notice.executionId} and r.fence=${notice.fence ?? -1}
						and r.delivery_status='sending' and r.final_route='passive'
						and r.lease_until>clock_timestamp() and ${wecomStreamDeadline(sql)}>clock_timestamp()
						and r.stream_status='open' and r.busy_notice_execution_id is null
						and platform.personal_runtime_reply_allowed(r.execution_id,r.actor_id,r.scope->>'conversationType')
						and ${wecomContentOpen(sql)} and ${receiptConnectionCurrent(sql, this.#connectionHolderId)}
						and ${wecomReceiptRevisionsCurrent(sql)}
					for update of r`
					: await sql`select r.id ${this.#busyNotices(sql)}
					and r.id=${notice.receiptId} and notice.kind=${notice.kind}
					and case when notice.kind='stop_unknown' then stop.execution_id else busy.execution_id end=${notice.executionId}
					for update of r,e skip locked`;
			if (!eligible) return "stale";
			if (notice.kind === "stop_unknown") {
				await sql`update platform.wecom_receipts r set stop_unknown_notice_handled=true,
					stream_frame_seq=stream_frame_seq+1,control_frame_count=control_frame_count+1,
					${reserveWecomStreamWindow(sql)}
					where id=${notice.receiptId}`;
				await this.#limitQueueToStream(sql, notice.receiptId);
				return "send";
			}
			const [previous] = await sql<{ delivery_status: string }[]>`
				select previous.delivery_status from platform.wecom_receipts previous
				join platform.conversation_executions busy on busy.execution_id=previous.busy_notice_execution_id
				where previous.busy_notice_execution_id=${notice.executionId}
					and busy.status in ('submitted','processing','unknown')
					and previous.busy_notice_started_at>clock_timestamp()-interval '30 seconds'
				limit 1`;
			// A steer is reserved before SDK submission. Keep this receipt eligible
			// until the earlier attempt settles or its lease is recovered as unknown.
			if (previous?.delivery_status === "sending") return "pending";
			const frames = !previous && notice.kind !== "steered" ? 1 : 0;
			await sql`update platform.wecom_receipts r set busy_notice_execution_id=${notice.executionId},
				busy_notice_started_at=case when ${!previous} then clock_timestamp() end,
				stream_frame_seq=stream_frame_seq+${frames},control_frame_count=control_frame_count+${frames}
				${frames ? sql`,${reserveWecomStreamWindow(sql)}` : sql``}
				where id=${notice.receiptId}`;
			if (frames) await this.#limitQueueToStream(sql, notice.receiptId);
			return previous ? "suppressed" : "send";
		});
	}

	async #limitQueueToStream(sql: postgres.TransactionSql, receiptId: string) {
		await sql`update platform.conversation_executions e
			set task_wait_deadline=least(e.task_wait_deadline, ${wecomStreamDeadline(sql)}
				- (${wecomReplyTimeoutNoticeLeadMsV1}::bigint * interval '1 millisecond'))
			from platform.wecom_receipts r where r.id=${receiptId} and r.execution_id=e.execution_id
				and r.queue_reply_limited and e.status='waiting' and e.task_wait_deadline is not null`;
	}

	async finish(
		claim: WecomDeliveryClaimV1,
		status:
			| "sent"
			| "failed"
			| "unknown"
			| "cancelled"
			| "expired"
			| "expired_unaccepted",
	): Promise<void> {
		const settled = await this.#sql.begin(async (sql) => {
			const [row] = await sql<
				{
					stream_status: string;
					stream_revalidation_notice: boolean | null;
					final_route: "active" | "passive" | null;
					delivery_status: string;
				}[]
			>`select stream_status,stream_revalidation_notice,final_route,delivery_status from platform.wecom_receipts
                where id=${claim.receiptId} and fence=${claim.fence} and actor_id=${claim.actorId} and scope=${sql.json({ ...claim.scope })}
                and delivery_status in ('claimed','sending') for update`;
			if (!row) return null;
			const metadata = { agentId: claim.scope.agentId, actorId: claim.actorId };
			if (
				row.stream_status === "notice_sending" ||
				(row.stream_status === "open" &&
					row.delivery_status === "claimed" &&
					row.stream_revalidation_notice !== null)
			) {
				const notice =
					status === "sent"
						? "notice_sent"
						: status === "unknown"
							? "notice_unknown"
							: "notice_failed";
				await sql`update platform.wecom_receipts set stream_status=${notice},stream_revalidation_notice=null,delivery_status='pending',lease_until=null,updated_at=now() where id=${claim.receiptId}`;
				return null;
			}

			if (status === "expired_unaccepted") {
				if (row.final_route !== "passive" || row.delivery_status !== "sending")
					return null;
				const [started] =
					await sql`select 1 from platform.wecom_receipt_media where receipt_id=${claim.receiptId} and status<>'pending' limit 1`;
				if (!started) {
					// The platform explicitly rejected the original text before accepting it. No media has begun.
					await sql`delete from platform.wecom_receipt_media where receipt_id=${claim.receiptId} and status='pending'`;
					await sql`update platform.wecom_receipts set delivery_status='pending',stream_status='expired',final_route=null,lease_until=null,updated_at=now() where id=${claim.receiptId}`;
					return null;
				}
			}
			const terminal = status === "expired_unaccepted" ? "unknown" : status;
			const steerNotSubmitted =
				status === "cancelled" && claim.supplement?.status === "accepted";
			await sql`update platform.wecom_receipts set delivery_status=${terminal},lease_until=null,
				busy_notice_started_at=case when ${steerNotSubmitted} then null else busy_notice_started_at end,
				updated_at=now() where id=${claim.receiptId}`;
			await settleReceiptMedia(sql, [claim.receiptId]);
			await audit(sql, claim.receiptId, terminal, metadata, "platform-worker");
			return terminal;
		});
		if (settled) this.#observe(settled);
	}
	async scopeForExecution(
		executionId: string,
		actorId: string,
		channelId: string,
	) {
		// 和进度、结果及附件发送使用同一条固定回执。
		const [row] = await this.#sql<
			Row[]
		>`select r.* from platform.wecom_receipts r join platform.conversation_executions e on e.execution_id=r.execution_id where r.execution_id=${executionId} and r.actor_id=${actorId} and e.channel_id=${channelId} and r.id=(select id from ${answerReceipt(this.#sql)} owner)`;
		return row
			? {
					scope: row.scope,
					channelRevision: row.channel_revision,
					connectionAuthorizationFact: row.connection_authorization_fact,
				}
			: null;
	}
	async read(receiptId: string, actorId: string) {
		const [row] = await this.#sql<
			Row[]
		>`select * from platform.wecom_receipts where id=${receiptId} and actor_id=${actorId}`;
		return row
			? {
					...receipt(row),
					deliveryStatus: row.delivery_status,
					scope: row.scope,
				}
			: null;
	}
	async abandon(receiptId: string, actorId: string): Promise<boolean> {
		return await this.#sql.begin(async (sql) => {
			const rows =
				await sql`update platform.wecom_receipts set delivery_status='abandoned',updated_at=now() where id=${receiptId} and actor_id=${actorId} and delivery_status='unknown' returning id,scope`;
			if (rows.length)
				await audit(
					sql,
					receiptId,
					"abandoned",
					{ agentId: rows[0]?.scope.agentId, actorId },
					"platform-api",
				);
			return rows.length === 1;
		});
	}
}
