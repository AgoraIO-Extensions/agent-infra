import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import {
	decideSessionSandboxDrainObservationV1,
	isWorkspaceRetainedV1,
	type SessionSandboxLifecycleV1,
	type SessionSandboxObservationV1,
	type SessionWorkspaceReclamationStoreV1,
	type SessionWorkspaceReclamationTargetV1,
	type SessionWorkspaceRetentionPolicyV1,
	validateWorkspaceReclamationApprovedNamesV1,
	validateWorkspaceRetentionPolicyV1,
} from "@agent-infra/platform-core";
import type { Transaction } from "./conversation-execution-common.js";
import postgres from "./observed-postgres.js";
import { readApprovedWorkspaceCheckpointProfile } from "./workspace-checkpoint-profile.js";
import {
	prepareWorkspaceCheckpointExpiration,
	releaseWorkspaceArchivePod,
} from "./workspace-checkpoint-store.js";

export const workspaceReclamationStarted =
	"conversation.workspace.reclamation.started";
const started = workspaceReclamationStarted;
export const workspaceReclamationCompleted =
	"conversation.workspace.reclamation.completed";
const completed = workspaceReclamationCompleted;
const retentionPageSize = 50;
type ArchiveIntent = {
	readonly target: SessionWorkspaceReclamationTargetV1;
	readonly operationId: string;
	readonly sequence: number;
	readonly phase: "copy" | "delete";
	readonly result?: { readonly outcome: "saved" | "over_limit" };
	readonly profile: WorkspaceCheckpointPodProfileV1;
	readonly chargeApplicable: boolean;
	readonly podUid?: string;
	readonly confirmedPodUid?: string;
};
type WorkspaceTarget = Omit<
	SessionWorkspaceReclamationTargetV1,
	"uid" | "resourceVersion"
>;
/** Journal uses existing immutable audit rows; no new authority table or manual SQL entry point. */
export class PostgresSessionWorkspaceReclamationStoreV1
	implements SessionWorkspaceReclamationStoreV1
{
	private readonly sql: ReturnType<typeof postgres>;
	constructor(
		databaseUrl: string,
		private readonly policy: SessionWorkspaceRetentionPolicyV1,
		private readonly owner: string,
		private readonly archiveMinimumStoppedMs?: number,
	) {
		validateWorkspaceRetentionPolicyV1(policy);
		if (archiveMinimumStoppedMs !== undefined) {
			validateWorkspaceRetentionPolicyV1({
				...policy,
				minimumStoppedMs: archiveMinimumStoppedMs,
			});
			if (archiveMinimumStoppedMs >= policy.minimumStoppedMs)
				throw new Error("WORKSPACE_RETENTION_POLICY_INVALID");
		}
		if (!owner.trim()) throw new Error("WORKSPACE_DEPLOYMENT_OWNER_REQUIRED");
		this.sql = postgres(databaseUrl, {
			max: 2,
			connect_timeout: 5,
			connection: { statement_timeout: 15000, lock_timeout: 5000 },
		});
	}
	async close() {
		await this.sql.end();
	}
	private operation(t: SessionWorkspaceReclamationTargetV1) {
		return createHash("sha256")
			.update(
				JSON.stringify([
					t.sessionGeneration,
					t.resourceFence,
					t.agentId,
					t.sessionId,
					t.sandboxId,
					t.namespace,
					t.name,
					t.uid,
					t.resourceVersion,
				]),
			)
			.digest("hex");
	}
	private async stoppedRows(
		tx: Transaction,
		scope:
			| { sandboxId: string }
			| { approvedPvcNames: readonly string[] }
			| { afterSandboxId: string },
		storage: "pvc" | "checkpoint",
		minimumStoppedMs = this.policy.minimumStoppedMs,
	) {
		const operatorPreview = "approvedPvcNames" in scope;
		const target =
			"sandboxId" in scope
				? tx`a.sandbox_id = ${scope.sandboxId}`
				: "approvedPvcNames" in scope
					? tx`a.resource_name = any(${[...scope.approvedPvcNames]}::text[])`
					: tx`a.sandbox_id > ${scope.afterSandboxId}`;
		const limit = "afterSandboxId" in scope ? retentionPageSize : 1000;
		const allocations = !operatorPreview
			? tx`platform.session_sandbox_allocations`
			: tx`platform_reclamation_read.allocations`;
		const outbox = !operatorPreview
			? tx`platform.outbox_items`
			: tx`platform_reclamation_read.outbox_items`;
		const stoppedAudit = !operatorPreview
			? tx`platform.conversation_audit_events`
			: tx`platform_reclamation_read.stopped_audit`;
		const archiveSourceFence =
			storage !== "checkpoint"
				? tx`null::text`
				: operatorPreview
					? tx`a.archive_source_fence`
					: tx`case when coalesce(a.checkpoint_state #>> '{archivedSource,settledFence}', a.checkpoint_state #>> '{archivedSource,resourceFence}') = a.resource_fence::text
						and a.resource_observation->'resources'='[]'::jsonb
						and a.resource_observation->'sourceStop' = a.checkpoint_state #> '{archivedSource,observation,sourceStop}'
						then a.checkpoint_state #>> '{archivedSource,resourceFence}' end`;
		const stopFence = tx`coalesce(${archiveSourceFence}, a.resource_fence::text)`;
		const rows = await tx<
			{
				sessionGeneration: number;
				resourceFence: number;
				lifecycle: SessionSandboxLifecycleV1;
				archiveSourceFence: string | null;
				observation: SessionSandboxObservationV1;
				agentId: string;
				sessionId: string;
				sandboxId: string;
				namespace: string;
				name: string;
			}[]
		>`
   select a.session_generation::float8 as "sessionGeneration", a.resource_fence::float8 as "resourceFence", a.agent_id as "agentId", a.conversation_id as "sessionId", a.sandbox_id as "sandboxId", ${this.policy.namespace}::text as namespace, a.resource_name as name, o.payload->'lifecycle' as lifecycle,
     case when ${archiveSourceFence} is not null
          then ${operatorPreview ? tx`a.archived_observation` : tx`a.checkpoint_state #> '{archivedSource,observation}'`}
          else a.resource_observation end as observation,
     ${archiveSourceFence} as "archiveSourceFence"
   from ${allocations} a join platform.conversations c on c.id=a.conversation_id
   left join platform.session_sandbox_resource_charges ch on ch.sandbox_id=a.sandbox_id
   join lateral (
     select oi.payload ${operatorPreview ? tx`, oi.pi_source` : tx``}
     from ${outbox} oi
     where oi.scope_type='conversation' and oi.scope_id=c.id and oi.operation='conversation.sandbox.reconcile.v1'
       and oi.status='succeeded' and oi.lease_owner is null
     order by oi.updated_at desc, oi.id desc
     limit 1
   ) o on true
   where ${target}
   and ((ch.namespace=${this.policy.namespace} and not ch.released and ch.compute_released)
     or (ch.sandbox_id is null and not exists(select 1 from platform.session_sandbox_reserves origin where origin.sandbox_id=a.sandbox_id)))
   and a.resource_observation->>'status'='stopped'
   ${
			storage === "pvc"
				? tx`and exists(select 1 from jsonb_array_elements(case when jsonb_typeof(a.resource_observation->'resources') = 'array' then a.resource_observation->'resources' end) r where r->>'kind'='PersistentVolumeClaim' and r->>'namespace'=${this.policy.namespace} and r->>'name'=a.resource_name)`
				: operatorPreview
					? tx`and a.policy_namespace=${this.policy.namespace} and a.checkpoint_namespace=${this.policy.namespace}`
					: tx`and a.resource_policy->>'namespace'=${this.policy.namespace}
			and a.checkpoint_state->'profile'->>'namespace'=${this.policy.namespace}`
}
   ${
			operatorPreview
				? tx`and a.workspace_storage=${storage} and a.matches_platform_session and not a.archive_pending`
				: tx`and a.workspace_storage=${storage}
		and c.personal_runtime_target is null and not coalesce(a.checkpoint_state ? 'archive', false)
		and c.actor_id=a.actor_id and c.principal_type=a.principal_type and c.channel_id=a.channel_id`
}
   and a.status='stopped' and a.desired_state='stopped' and c.status <> 'active'
   and not exists(select 1 from platform.conversation_generation_tombstones t where t.conversation_id=c.id and t.status='pending')
   and c.agent_id=a.agent_id and c.session_generation=a.session_generation
   and o.payload->'lifecycle'->'stopReceipt'->>'sandboxId'=a.sandbox_id
   and o.payload->'lifecycle'->'stopReceipt'->>'sessionId'=c.id
   and o.payload->'lifecycle'->'stopReceipt'->>'targetGeneration'=a.session_generation::text
   and o.payload->'lifecycle'->'stopReceipt'->>'targetResourceFence'=${stopFence}
   and exists(
     select 1
     from ${stoppedAudit} stopped_at
     where stopped_at.conversation_id=c.id
       and stopped_at.action='conversation.sandbox.observed'
       and stopped_at.details->>'sandboxId'=a.sandbox_id
       and stopped_at.details->>'sessionGeneration'=a.session_generation::text
       and stopped_at.details->>'resourceFence'=${stopFence}
       and stopped_at.details->>'status'='stopped'
       having max(stopped_at.occurred_at) <= clock_timestamp()-(${minimumStoppedMs}::bigint*interval '1 millisecond')
       ${
					minimumStoppedMs !== this.policy.minimumStoppedMs
						? tx`and max(stopped_at.occurred_at) > clock_timestamp()-(${this.policy.minimumStoppedMs}::bigint*interval '1 millisecond')`
						: tx``
}
   )
   ${
			minimumStoppedMs !== this.policy.minimumStoppedMs
				? operatorPreview
					? tx`and o.pi_source and a.archive_unattempted`
					: tx`
     and a.checkpoint_last_sequence=0
     and not coalesce(
       a.checkpoint_state #>> '{archiveFailure,sessionGeneration}' = a.session_generation::text
       and a.checkpoint_state #>> '{archiveFailure,resourceFence}' = a.resource_fence::text
       and a.checkpoint_state #>> '{archiveFailure,uid}' = a.resource_observation #>> '{sourceStop,retainedPVC,uid}', false)
     and o.payload->'lifecycle'->'source'->'modelProjection'->'standardTemplateBinding'->>'templateId'='pi'
     and o.payload->'lifecycle'->'source'->'modelProjection'->'standardTemplateBinding'->>'driver'='pi'
     and o.payload->'lifecycle'->'source'->'modelProjection'->'standardTemplateBinding'->>'imageDigest'
         =o.payload->'lifecycle'->'source'->'policy'->>'imageDigest'`
				: tx``
}
   and not exists(select 1 from platform.conversation_executions e where e.conversation_id=c.id and e.status not in ('completed','failed','cancelled'))
   and not exists(select 1 from platform.outbox_items pending where pending.scope_type='conversation' and pending.scope_id=c.id and pending.status not in ('succeeded','failed'))
   and not exists(select 1 from platform.audit_events j where j.target_id=c.id and j.action=${started})
   order by a.sandbox_id limit ${limit}`;
		const candidates = rows.flatMap(
			({ lifecycle, observation, archiveSourceFence, ...row }) => {
				try {
					const source = lifecycle.source.sandbox;
					if (
						source.agentId !== row.agentId ||
						source.sessionId !== row.sessionId ||
						source.sandboxId !== row.sandboxId ||
						source.resourceName !== row.name ||
						lifecycle.preparation ||
						lifecycle.resumeRequested ||
						!isDeepStrictEqual(observation.sourceStop, lifecycle.stopReceipt)
					)
						return [];
					const decision = decideSessionSandboxDrainObservationV1({
						sandbox: { ...source, generation: row.sessionGeneration },
						resourceFence:
							archiveSourceFence === null
								? row.resourceFence
								: Number(archiveSourceFence),
						lifecycle,
						observation,
					});
					if (decision.status !== "stopped" || !decision.stopReceipt) return [];
					return [
						{
							target: row,
							stopReceipt: decision.stopReceipt,
							converted: archiveSourceFence !== null,
						},
					];
				} catch {
					return [];
				}
			},
		);
		return {
			candidates: candidates.filter(
				({ target }) => !isWorkspaceRetainedV1(this.policy, target),
			),
			next: rows.length === limit ? (rows.at(-1)?.sandboxId ?? "") : "",
		};
	}
	private async eligible(
		tx: Transaction,
		scope: Parameters<
			PostgresSessionWorkspaceReclamationStoreV1["stoppedRows"]
		>[1],
		minimumStoppedMs?: number,
	) {
		const checked = await this.stoppedRows(tx, scope, "pvc", minimumStoppedMs);
		return {
			next: checked.next,
			candidates: checked.candidates.flatMap(({ target, stopReceipt }) => {
				const pvc = stopReceipt.retainedPVC;
				return pvc?.namespace === target.namespace &&
					pvc.name === target.name &&
					pvc.uid?.trim()
					? [{ ...target, uid: pvc.uid }]
					: [];
			}),
		};
	}

	private async eligibleCheckpoints(
		tx: Transaction,
		scope: Parameters<
			PostgresSessionWorkspaceReclamationStoreV1["stoppedRows"]
		>[1],
	) {
		const checked = await this.stoppedRows(tx, scope, "checkpoint");
		return {
			next: checked.next,
			candidates: checked.candidates.flatMap(
				({ target, stopReceipt, converted }) =>
					converted ||
					(stopReceipt.retainedPVC === null && stopReceipt.checkpoint)
						? [target]
						: [],
			),
		};
	}

	async previewRetention(approvedNames: unknown) {
		const approvedPvcNames =
			validateWorkspaceReclamationApprovedNamesV1(approvedNames);
		const scope = { approvedPvcNames };
		return this.sql.begin(
			"isolation level repeatable read read only",
			async (raw) => {
				const tx = raw as unknown as Transaction;
				const archive =
					this.archiveMinimumStoppedMs === undefined
						? []
						: (await this.eligible(tx, scope, this.archiveMinimumStoppedMs))
								.candidates;
				const pvc = (await this.eligible(tx, scope)).candidates;
				const checkpoint = (await this.eligibleCheckpoints(tx, scope))
					.candidates;
				return { archive, pvc, checkpoint };
			},
		);
	}

	async dueCheckpointCandidates(afterSandboxId: string) {
		return this.sql.begin("read only", (tx) =>
			this.eligibleCheckpoints(tx as unknown as Transaction, {
				afterSandboxId,
			}),
		);
	}

	async prepareCheckpointExpiration(target: WorkspaceTarget) {
		return this.locked(target, async (tx) => {
			await tx`select pg_advisory_xact_lock(hashtextextended('session-sandbox:deployment-budget', 0))`;
			const { candidates } = await this.eligibleCheckpoints(tx, {
				sandboxId: target.sandboxId,
			});
			if (candidates.length !== 1 || !isDeepStrictEqual(candidates[0], target))
				throw new Error("WORKSPACE_NOT_ELIGIBLE");
			const [charge] =
				await tx`select sandbox_id from platform.session_sandbox_resource_charges where sandbox_id=${target.sandboxId}`;
			await prepareWorkspaceCheckpointExpiration(tx, {
				...target,
				actor: this.owner,
				chargeApplicable: !!charge,
			});
		});
	}

	async duePvcArchives(afterSandboxId: string) {
		if (this.archiveMinimumStoppedMs === undefined)
			return { candidates: [], next: "" };
		return this.sql.begin("read only", (tx) =>
			this.eligible(
				tx as unknown as Transaction,
				{ afterSandboxId },
				this.archiveMinimumStoppedMs,
			),
		);
	}

	async preparePvcArchive(
		target: SessionWorkspaceReclamationTargetV1,
		profile: WorkspaceCheckpointPodProfileV1,
	) {
		return this.locked(target, async (tx) => {
			if (
				this.archiveMinimumStoppedMs === undefined ||
				profile.namespace !== target.namespace
			)
				return undefined;
			const { candidates } = await this.eligible(
				tx,
				{ sandboxId: target.sandboxId },
				this.archiveMinimumStoppedMs,
			);
			const [expected] = candidates;
			if (
				!expected ||
				!isDeepStrictEqual(
					{ ...expected, resourceVersion: target.resourceVersion },
					target,
				)
			)
				return undefined;
			// The same Standard-template, trusted deployment, and namespace gate used for new allocations.
			const approved = await readApprovedWorkspaceCheckpointProfile(
				tx,
				target.agentId,
				profile,
			);
			if (!approved) return undefined;
			const [allocation] =
				await tx`select checkpoint_last_sequence from platform.session_sandbox_allocations where sandbox_id=${target.sandboxId}`;
			if (Number(allocation?.checkpoint_last_sequence) !== 0) return undefined;
			await tx`select pg_advisory_xact_lock(hashtextextended('session-sandbox:deployment-budget', 0))`;
			const [charge] =
				await tx`select sandbox_id from platform.session_sandbox_resource_charges where sandbox_id=${target.sandboxId}`;
			const archive: ArchiveIntent = {
				target,
				operationId: randomUUID(),
				sequence: 1,
				phase: "copy",
				profile: approved,
				chargeApplicable: !!charge,
			};
			await this.assertArchiveCharge(tx, archive);
			const persisted = {
				...archive,
				namespace: target.namespace,
				sessionId: target.sessionId,
				sandboxId: target.sandboxId,
				resourceFence: target.resourceFence,
				generation: target.sessionGeneration,
				uid: target.uid,
			};
			await tx`update platform.session_sandbox_allocations set checkpoint_last_sequence=1,
				checkpoint_state=${tx.json({ profile: approved, archive: persisted } as unknown as Parameters<typeof tx.json>[0])} where sandbox_id=${target.sandboxId}`;
			await this.auditArchive(tx, archive, "started");
			return archive;
		});
	}

	async pendingPvcArchives(afterSandboxId: string) {
		const rows = await this.sql<
			{ sandbox_id: string; archive: ArchiveIntent }[]
		>`
			select sandbox_id, checkpoint_state->'archive' as archive from platform.session_sandbox_allocations
			where workspace_storage='pvc' and checkpoint_state->'archive'->>'namespace'=${this.policy.namespace}
			  and sandbox_id > ${afterSandboxId}
			order by sandbox_id limit ${retentionPageSize}
		`;
		return {
			targets: rows
				.map((row) => row.archive)
				.filter(
					(archive) => !isWorkspaceRetainedV1(this.policy, archive.target),
				),
			next:
				rows.length === retentionPageSize
					? (rows.at(-1)?.sandbox_id ?? "")
					: "",
		};
	}

	async withPvcArchiveLock(operationId: string, apply: () => Promise<void>) {
		const client = await this.sql.reserve();
		try {
			const key = `session-workspace-archive:${operationId}`;
			const [claim] =
				await client`select pg_try_advisory_lock(hashtextextended(${key}, 0)) as owned`;
			if (!claim?.owned) return;
			try {
				await apply();
			} finally {
				await client`select pg_advisory_unlock(hashtextextended(${key}, 0))`;
			}
		} finally {
			client.release();
		}
	}

	async readPvcArchive(sandboxId: string) {
		const [row] = await this.sql<{ archive: ArchiveIntent }[]>`
			select checkpoint_state->'archive' as archive from platform.session_sandbox_allocations
			where sandbox_id=${sandboxId} and workspace_storage='pvc' and checkpoint_state ? 'archive'`;
		return row?.archive;
	}

	private async archiveState(tx: Transaction, intent: ArchiveIntent) {
		const t = intent.target;
		const [row] = await tx<
			{
				archive: ArchiveIntent;
				sequence: string | null;
				hasCheckpointState: boolean;
				lastSequence: string;
				observation: SessionSandboxObservationV1;
			}[]
		>`
			select a.checkpoint_state->'archive' as archive, a.checkpoint_state->'archive'->'candidate'->>'sequence' as sequence,
				a.checkpoint_last_sequence::text as "lastSequence",
				coalesce(a.checkpoint_state ?| array['pending','current','previous'], false) as "hasCheckpointState",
				a.resource_observation as observation
			from platform.session_sandbox_allocations a join platform.conversations c on c.id=a.conversation_id
			where a.sandbox_id=${t.sandboxId} and a.workspace_storage='pvc' and a.status='stopped' and a.desired_state='stopped'
				and a.session_generation=${t.sessionGeneration} and a.resource_fence=${t.resourceFence}
				and c.session_generation=a.session_generation and c.agent_id=a.agent_id
				and c.actor_id=a.actor_id and c.principal_type=a.principal_type and c.channel_id=a.channel_id
				and c.personal_runtime_target is null and c.status <> 'unavailable'
				and a.resource_observation->'sourceStop'->'retainedPVC'->>'uid'=${t.uid}
				and a.resource_observation->'sourceStop'->'retainedPVC'->>'namespace'=${t.namespace}
		`;
		if (
			!row ||
			row.archive?.operationId !== intent.operationId ||
			!isDeepStrictEqual(row.archive.target, t)
		)
			throw new Error("WORKSPACE_ARCHIVE_INTENT_CONFLICT");
		return row;
	}

	private async assertArchiveCharge(tx: Transaction, intent: ArchiveIntent) {
		const t = intent.target;
		const [charge] = await tx`select namespace, released, compute_released from
			platform.session_sandbox_resource_charges where sandbox_id=${t.sandboxId}`;
		if (intent.chargeApplicable) {
			if (
				!charge ||
				charge.namespace !== t.namespace ||
				charge.released !== false ||
				charge.compute_released !== true
			)
				throw new Error("WORKSPACE_CHARGE_CONFLICT");
		} else {
			const [origin] =
				await tx`select 1 from platform.session_sandbox_reserves where sandbox_id=${t.sandboxId}`;
			if (charge || origin) throw new Error("WORKSPACE_CHARGE_CONFLICT");
		}
	}

	async authorizePvcArchiveCopy(intent: ArchiveIntent, podUid: string) {
		return this.locked(intent.target, async (tx) => {
			const row = await this.archiveState(tx, intent);
			if (
				!podUid ||
				row.archive.phase !== "copy" ||
				(row.archive.podUid && row.archive.podUid !== podUid)
			)
				throw new Error("WORKSPACE_ARCHIVE_POD_CONFLICT");
			if (row.archive.podUid) return;
			await tx`update platform.session_sandbox_allocations
				set checkpoint_state=jsonb_set(checkpoint_state,'{archive,podUid}',to_jsonb(${podUid}::text))
				where sandbox_id=${intent.target.sandboxId}`;
		});
	}

	async releasePvcArchivePod(intent: ArchiveIntent, podUid: string) {
		return this.locked(intent.target, async (tx) => {
			const row = await this.archiveState(tx, intent);
			if (row.archive.phase !== "copy" || row.archive.podUid !== podUid)
				throw new Error("WORKSPACE_ARCHIVE_POD_CONFLICT");
			await releaseWorkspaceArchivePod(tx, intent.target.sandboxId, podUid);
		});
	}

	async prepareArchivedPvcDeletion(intent: ArchiveIntent, podUid: string) {
		return this.locked(intent.target, async (tx) => {
			const row = await this.archiveState(tx, intent);
			await tx`select pg_advisory_xact_lock(hashtextextended('session-sandbox:deployment-budget', 0))`;
			await this.assertArchiveCharge(tx, row.archive);
			if (!podUid || row.archive.podUid !== podUid)
				throw new Error("WORKSPACE_ARCHIVE_POD_CONFLICT");
			if (
				row.archive.result?.outcome !== "saved" ||
				row.archive.confirmedPodUid !== row.archive.podUid ||
				Number(row.sequence) !== intent.sequence
			)
				throw new Error("WORKSPACE_ARCHIVE_UNCONFIRMED");
			if (row.archive.phase === "copy") {
				await tx`update platform.session_sandbox_allocations
					set checkpoint_state=jsonb_set(checkpoint_state,'{archive,phase}','"delete"')
					where sandbox_id=${intent.target.sandboxId}`;
				await this.auditArchive(tx, intent, "delete_authorized");
			}
		});
	}

	async completePvcArchive(intent: ArchiveIntent) {
		return this.locked(intent.target, async (tx) => {
			const t = intent.target;
			const [completed] =
				await tx`select id from platform.audit_events where action='conversation.workspace.archive.completed'
				and target_id=${t.sessionId} and request_id=${intent.operationId}`;
			if (completed) return;
			const row = await this.archiveState(tx, intent);
			if (
				row.archive.phase !== "delete" ||
				!row.archive.podUid ||
				row.archive.result?.outcome !== "saved" ||
				row.archive.confirmedPodUid !== row.archive.podUid ||
				Number(row.sequence) !== intent.sequence
			)
				throw new Error("WORKSPACE_ARCHIVE_UNCONFIRMED");
			await tx`select pg_advisory_xact_lock(hashtextextended('session-sandbox:deployment-budget', 0))`;
			await this.assertArchiveCharge(tx, row.archive);
			// Keep the compute charge row attached to the original allocation.
			await tx`update platform.session_sandbox_resource_charges
				set resources=resources || '{"storageBytes":0}'::jsonb
				where sandbox_id=${t.sandboxId} and namespace=${t.namespace} and not released`;
			await tx`update platform.session_sandbox_allocations set workspace_storage='checkpoint',
				checkpoint_state=(checkpoint_state-'archive') || jsonb_build_object('current',checkpoint_state->'archive'->'candidate') || ${tx.json({ archivedSource: { resourceFence: t.resourceFence, sequence: intent.sequence, observation: row.observation } } as unknown as Parameters<typeof tx.json>[0])},
				resource_observation=jsonb_set(resource_observation,'{resources}','[]'),
				resource_policy=coalesce(resource_policy, '{}'::jsonb) || ${tx.json({ namespace: t.namespace, workspaceCheckpoint: row.archive.profile })},
				updated_at=clock_timestamp()
				where sandbox_id=${t.sandboxId}`;
			await this.auditArchive(tx, intent, "completed");
		});
	}

	/** The Worker has removed the converter and checked that the original PVC is unmounted. */
	async completePvcArchiveOverLimit(intent: ArchiveIntent) {
		return this.locked(intent.target, async (tx) => {
			const { archive, hasCheckpointState, lastSequence, sequence } =
				await this.archiveState(tx, intent);
			if (
				archive.phase !== "copy" ||
				archive.result?.outcome !== "over_limit" ||
				!archive.podUid ||
				hasCheckpointState ||
				sequence !== null ||
				Number(lastSequence) !== archive.sequence
			)
				throw new Error("WORKSPACE_ARCHIVE_UNCONFIRMED");
			const { sandboxId, sessionGeneration, resourceFence, uid } =
				intent.target;
			// This intent reserved a sequence but produced no checkpoint. A new
			// stop can archive again after receiving its own intent and credential.
			await tx`update platform.session_sandbox_allocations
				set checkpoint_state=(checkpoint_state-'archive'-'overLimitSince')
					|| jsonb_build_object('archiveFailure', ${tx.json({ outcome: "over_limit", sessionGeneration, resourceFence, uid })}::jsonb),
					checkpoint_last_sequence=0, updated_at=clock_timestamp()
				where sandbox_id=${sandboxId}`;
			await this.auditArchive(tx, archive, "over_limit");
		});
	}

	private async auditArchive(
		tx: Transaction,
		intent: ArchiveIntent,
		phase: "started" | "delete_authorized" | "completed" | "over_limit",
	) {
		const t = intent.target;
		await tx`insert into platform.audit_events(id,target_id,target_type,agent_id,actor_id,actor_type,outcome,action,trace_id,request_id,occurred_at,details)
			values(${randomUUID()},${t.sessionId},'conversation',${t.agentId},${this.owner},'system',${phase === "over_limit" ? "failed" : "succeeded"},
				${`conversation.workspace.archive.${phase}`},${intent.operationId},${intent.operationId},clock_timestamp(),${tx.json({ ...t, sequence: intent.sequence })})`;
	}

	async duePvcCandidates(afterSandboxId: string) {
		return this.sql.begin("read only", (tx) =>
			this.eligible(tx as unknown as Transaction, { afterSandboxId }),
		);
	}

	async pendingPvcTargets(afterSandboxId: string) {
		const rows = await this.sql<
			{ sandbox_id: string; details: Record<string, unknown> }[]
		>`
			select a.sandbox_id, b.details from platform.audit_events b
			join platform.session_sandbox_allocations a on a.conversation_id=b.target_id
			where b.target_type='conversation' and b.action=${started}
			  and b.actor_id=${this.owner} and b.details->>'deploymentOwner'=${this.owner}
			  and b.details->>'namespace'=${this.policy.namespace}
			  and a.sandbox_id > ${afterSandboxId}
			  and not exists (select 1 from platform.audit_events e
			    where e.target_type='conversation' and e.target_id=b.target_id
			      and e.action=${completed} and e.request_id=b.request_id)
			order by a.sandbox_id limit ${retentionPageSize}
		`;
		const targets = rows
			.map(({ details }) => {
				const {
					chargeApplicable: _charge,
					deploymentOwner: _owner,
					...target
				} = details;
				return target as unknown as SessionWorkspaceReclamationTargetV1;
			})
			.filter((t) => !isWorkspaceRetainedV1(this.policy, t));
		return {
			targets,
			next:
				rows.length === retentionPageSize
					? (rows.at(-1)?.sandbox_id ?? "")
					: "",
		};
	}

	async inspectRetention(
		t: Pick<
			WorkspaceTarget,
			"sessionId" | "sandboxId" | "agentId" | "namespace"
		>,
	) {
		if (t.namespace !== this.policy.namespace)
			throw new Error("WORKSPACE_SCOPE_CONFLICT");
		const [state] = await this.sql`select conversation_status,sandbox_status,
			workspace_storage,archive_phase,archive_copy_outcome,expiration,released,compute_released
			from platform_reclamation_read.workspace_state
			where conversation_id=${t.sessionId} and sandbox_id=${t.sandboxId}
				and agent_id=${t.agentId} and namespace=${t.namespace}`;
		const journal = await this.sql`select action,request_id,occurred_at
			from platform_reclamation_read.workspace_journal
			where target_id=${t.sessionId} and agent_id=${t.agentId}
				and sandbox_id=${t.sandboxId} and namespace=${t.namespace}
			order by occurred_at,id`;

		return { state: state ?? null, journal };
	}

	async inspect(t: SessionWorkspaceReclamationTargetV1) {
		if (t.namespace !== this.policy.namespace)
			throw new Error("WORKSPACE_SCOPE_CONFLICT");
		const journal = await this.journal(this.sql as unknown as Transaction, t);
		const rows = await this
			.sql`select c.status as conversation_status,a.status as sandbox_status,ch.released,ch.compute_released,
				(ch.sandbox_id is not null) as charge_present,
				exists(select 1 from platform.session_sandbox_reserves origin where origin.sandbox_id=a.sandbox_id) as reserve_present
				from platform.conversations c join platform.session_sandbox_allocations a on a.conversation_id=c.id
				left join platform.session_sandbox_resource_charges ch on ch.sandbox_id=a.sandbox_id
				where c.id=${t.sessionId} and a.sandbox_id=${t.sandboxId} and a.agent_id=${t.agentId}
				and (ch.namespace=${t.namespace} or (ch.sandbox_id is null
					and a.resource_observation->'sourceStop'->'retainedPVC'->>'namespace'=${t.namespace}))`;
		const start = journal.find((row) => row.action === started);
		if (rows[0]) {
			rows[0].charge_applicable = start
				? this.chargeApplicable(start.details)
				: rows[0].charge_present || rows[0].reserve_present;
			rows[0].charge_conflict =
				rows[0].charge_applicable !== rows[0].charge_present ||
				(!rows[0].charge_applicable && rows[0].reserve_present);
		}
		return { journal, state: rows[0] ?? null };
	}

	async candidates(approvedPvcNames: readonly string[]) {
		return this.sql.begin(
			"read only",
			async (tx) =>
				(
					await this.eligible(tx as unknown as Transaction, {
						approvedPvcNames,
					})
				).candidates,
		);
	}
	private async locked<T>(
		t: WorkspaceTarget,
		body: (tx: Transaction) => Promise<T>,
	): Promise<T> {
		if (
			Object.hasOwn(t, "chargeApplicable") ||
			t.namespace !== this.policy.namespace ||
			t.name !== `sandbox-${t.sandboxId}` ||
			!Number.isSafeInteger(t.sessionGeneration) ||
			t.sessionGeneration < 1 ||
			!Number.isSafeInteger(t.resourceFence) ||
			t.resourceFence < 1 ||
			isWorkspaceRetainedV1(this.policy, t)
		)
			throw new Error("WORKSPACE_RECLAMATION_DENIED");
		return this.sql.begin(async (raw) => {
			const tx = raw as unknown as Transaction;
			// Same ordering as lifecycle/admission; never hold these locks across Kubernetes I/O.
			await tx`select id from platform.agents where id=${t.agentId} for update`;
			const c =
				await tx`select id from platform.conversations where id=${t.sessionId} and agent_id=${t.agentId} for update`;
			const a =
				await tx`select sandbox_id from platform.session_sandbox_allocations where sandbox_id=${t.sandboxId} and conversation_id=${t.sessionId} and agent_id=${t.agentId} for update`;
			await tx`select id from platform.outbox_items where scope_type='conversation' and scope_id=${t.sessionId} order by id for update`;
			if (c.length !== 1 || a.length !== 1)
				throw new Error("WORKSPACE_BINDING_CONFLICT");
			return body(tx);
		}) as Promise<T>;
	}
	private async audit(
		tx: Transaction,
		t: SessionWorkspaceReclamationTargetV1,
		action: string,
		chargeApplicable?: boolean,
	) {
		await tx`insert into platform.audit_events(id,target_id,target_type,agent_id,actor_id,actor_type,outcome,action,trace_id,request_id,occurred_at,details)
  values(${randomUUID()},${t.sessionId},'conversation',${t.agentId},${this.owner},'system','succeeded',${action},${this.operation(t)},${this.operation(t)},clock_timestamp(),${tx.json({ ...t, deploymentOwner: this.owner, ...(chargeApplicable === false ? { chargeApplicable: false } : {}) })})`;
	}
	private async journal(
		tx: Transaction,
		t: SessionWorkspaceReclamationTargetV1,
	) {
		const rows = await tx<
			{ action: string; details: unknown }[]
		>`select action,details from platform.audit_events where target_type='conversation' and target_id=${t.sessionId} and action in (${started},${completed})`;
		if (rows.some((r) => !this.sameJournalIdentity(r.details, t)))
			throw new Error("WORKSPACE_OPERATION_CONFLICT");
		if (new Set(rows.map((row) => this.chargeApplicable(row.details))).size > 1)
			throw new Error("WORKSPACE_OPERATION_CONFLICT");
		return rows;
	}
	private sameJournalIdentity(
		details: unknown,
		t: SessionWorkspaceReclamationTargetV1,
	) {
		if (!details || typeof details !== "object" || Array.isArray(details))
			return false;
		const { chargeApplicable, ...identity } = details as Record<
			string,
			unknown
		>;
		return (
			(chargeApplicable === undefined ||
				typeof chargeApplicable === "boolean") &&
			isDeepStrictEqual(identity, { ...t, deploymentOwner: this.owner })
		);
	}
	private chargeApplicable(details: unknown) {
		// Published journals without the marker always required a charge.
		return (
			(details as { chargeApplicable?: boolean }).chargeApplicable !== false
		);
	}
	async prepare(t: SessionWorkspaceReclamationTargetV1) {
		if (!t.uid || !t.resourceVersion)
			throw new Error("WORKSPACE_RECLAMATION_DENIED");
		return this.locked(t, async (tx) => {
			const journal = await this.journal(tx, t);
			if (journal.some((r) => r.action === completed))
				return "completed" as const;
			if (journal.some((r) => r.action === started)) {
				const still =
					await tx`select a.sandbox_id from platform.session_sandbox_allocations a join platform.conversations c on c.id=a.conversation_id where a.sandbox_id=${t.sandboxId} and a.status='unavailable' and c.status='unavailable' and a.desired_state='stopped' and a.session_generation=${t.sessionGeneration} and a.resource_fence=${t.resourceFence} and c.session_generation=a.session_generation`;
				if (still.length !== 1) throw new Error("WORKSPACE_TOMBSTONE_CONFLICT");
				return "prepared" as const;
			}
			await tx`select pg_advisory_xact_lock(hashtextextended('session-sandbox:deployment-budget', 0))`;
			const { candidates: rows } = await this.eligible(tx, {
				sandboxId: t.sandboxId,
			});
			const pvc =
				await tx`select a.sandbox_id from platform.session_sandbox_allocations a, jsonb_array_elements(a.resource_observation->'resources') r where a.sandbox_id=${t.sandboxId} and r->>'kind'='PersistentVolumeClaim' and r->>'namespace'=${t.namespace} and r->>'name'=${t.name} and r->>'uid'=${t.uid}`;
			if (pvc.length !== 1) throw new Error("WORKSPACE_PVC_OWNERSHIP_CONFLICT");
			if (
				rows.length !== 1 ||
				!isDeepStrictEqual(rows[0], {
					sessionGeneration: t.sessionGeneration,
					resourceFence: t.resourceFence,
					agentId: t.agentId,
					sessionId: t.sessionId,
					sandboxId: t.sandboxId,
					namespace: t.namespace,
					name: t.name,
					uid: t.uid,
				})
			)
				throw new Error("WORKSPACE_NOT_ELIGIBLE");
			await tx`update platform.conversations set status='unavailable',updated_at=clock_timestamp() where id=${t.sessionId}`;
			await tx`update platform.session_sandbox_allocations set status='unavailable',updated_at=clock_timestamp() where sandbox_id=${t.sandboxId}`;
			const charge =
				await tx`select sandbox_id from platform.session_sandbox_resource_charges where sandbox_id=${t.sandboxId}`;
			await this.audit(tx, t, started, charge.length === 1);
			return "prepared" as const;
		});
	}
	async complete(t: SessionWorkspaceReclamationTargetV1) {
		if (!t.uid || !t.resourceVersion)
			throw new Error("WORKSPACE_RECLAMATION_DENIED");
		await this.locked(t, async (tx) => {
			const journal = await this.journal(tx, t);
			if (journal.some((r) => r.action === completed)) return;
			if (!journal.some((r) => r.action === started))
				throw new Error("WORKSPACE_INTENT_MISSING");
			const binding =
				await tx`select sandbox_id from platform.session_sandbox_allocations a join platform.conversations c on c.id=a.conversation_id where a.sandbox_id=${t.sandboxId} and a.status='unavailable' and c.status='unavailable' and a.desired_state='stopped' and a.session_generation=${t.sessionGeneration} and a.resource_fence=${t.resourceFence} and c.session_generation=a.session_generation`;
			if (binding.length !== 1) throw new Error("WORKSPACE_TOMBSTONE_CONFLICT");
			await tx`select pg_advisory_xact_lock(hashtextextended('session-sandbox:deployment-budget', 0))`;
			const applicable = this.chargeApplicable(
				journal.find((r) => r.action === started)?.details,
			);
			if (applicable) {
				const released =
					await tx`update platform.session_sandbox_resource_charges set released=true where sandbox_id=${t.sandboxId} and namespace=${t.namespace} and compute_released and not released returning sandbox_id`;
				if (released.length !== 1) throw new Error("WORKSPACE_CHARGE_CONFLICT");
			} else {
				const conflict =
					await tx`select 1 from platform.session_sandbox_resource_charges where sandbox_id=${t.sandboxId}
					union all select 1 from platform.session_sandbox_reserves where sandbox_id=${t.sandboxId}`;
				if (conflict.length) throw new Error("WORKSPACE_CHARGE_CONFLICT");
			}
			await this.audit(tx, t, completed, applicable);
		});
	}
}
