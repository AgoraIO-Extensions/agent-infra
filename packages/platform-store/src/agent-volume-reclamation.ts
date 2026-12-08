import { createHash, randomUUID } from "node:crypto";
import type {
	AgentVolumeReclamationStoreV1,
	AgentVolumeReclamationTargetV1,
	LockedAgentVolumeReclamationV1,
	StoppedAgentVolumeBindingV1,
} from "@agent-infra/platform-core";
import type { Transaction } from "./conversation-execution-common.js";
import postgres from "./observed-postgres.js";

const started = "agent.volume.reclamation.started";
const completed = "agent.volume.reclamation.completed";

export class PostgresAgentVolumeReclamationStoreV1
	implements AgentVolumeReclamationStoreV1
{
	private readonly sql: ReturnType<typeof postgres>;
	constructor(
		databaseUrl: string,
		private readonly namespaceRef: string,
		private readonly owner: string,
		ssl?: false | "require" | { servername: string; rejectUnauthorized: true },
	) {
		if (!namespaceRef.trim() || !owner.trim())
			throw new Error("AGENT_VOLUME_OPERATOR_CONTEXT_REQUIRED");
		this.sql = postgres(databaseUrl, {
			max: 1,
			...(ssl !== undefined && { ssl }),
			onnotice: () => undefined,
			connect_timeout: 5,
			connection: { statement_timeout: 15000, lock_timeout: 5000 },
		});
	}
	async close() {
		await this.sql.end();
	}
	private async eligible(tx: Transaction, agentId: string) {
		const [row] = await tx<StoppedAgentVolumeBindingV1[]>`
			select a.id as "agentId", coalesce(w.state #>> '{verified,deployment,persistentVolume,name}',
				(w.state #>> '{verified,deployment,service,name}') || '-data') as name,
				w.state #>> '{verified,persistentVolumeUid}' as uid,
				w.state #>> '{identity,uid}' as "controllerUid",
				w.revision::float8 as "workloadRevision", ap.fence::float8 as fence
			from platform.agents a join platform.agent_applications ap on ap.agent_id = a.id
			join platform.workload_reconciliations w on w.agent_id = a.id
			join platform.agent_configuration_revisions cr on cr.agent_id = a.id and cr.revision = a.current_configuration_revision
			where a.id = ${agentId} and ap.status in ('stopped','disabled') and ap.desired_state = 'stopped'
			and w.state->>'phase' = 'stopped' and w.state->>'fence' = ap.fence::text
			and w.state->>'sourceLifecycleRevision' = ap.workload_revision::text
			and cr.configuration #>> '{source,kind}' = 'standard'
			and w.state #>> '{candidate,configuration,source,kind}' = 'standard'
			and w.state #>> '{verified,configuration,source,kind}' = 'standard'
			and w.state #>> '{verified,deployment,agentId}' = a.id
			and w.state #>> '{verified,deployment,namespaceRef}' = ${this.namespaceRef}
			and w.state #>> '{verified,deployment,route,exposure}' = 'internal-only'
			and w.state #> '{verified,deployment,multiService}' is null
			and not exists (select 1 from platform.session_sandbox_allocations s where s.agent_id = a.id
				and (s.status not in ('stopped','unavailable') or s.desired_state <> 'stopped'))
			and not exists (
				select 1 from platform.conversation_executions e join platform.conversations c on c.id = e.conversation_id
				where c.agent_id = a.id and e.status not in ('completed', 'failed', 'cancelled'))
			and not exists (
				select 1 from platform.outbox_items o join platform.conversations c on c.id = o.scope_id
				where c.agent_id = a.id and o.scope_type = 'conversation'
				and (o.status not in ('succeeded','failed') or o.lease_owner is not null))
			and not exists (
				select 1 from platform.conversation_generation_tombstones t join platform.conversations c on c.id = t.conversation_id
				where c.agent_id = a.id and t.status = 'pending')
			and (
				w.state #>> '{verified,deployment,persistentVolume,retention}' = 'retain'
				or w.state #> '{verified,deployment,persistentVolume}' = 'null'::jsonb)
			and not exists (
				select 1 from platform.conversations c where c.agent_id = a.id and c.status <> 'unavailable'
				and (exists (select 1 from platform.session_sandbox_allocations sa where sa.conversation_id = c.id
					and sa.session_generation = c.session_generation
					and sa.resource_policy #>> '{frozenSkillSource,skillGenerationId}' is not null
					and sa.resource_policy #>> '{frozenSkillSource,skillDeliveryImage}' is null)
					or w.state #>> '{verified,deployment,skillGenerationId}' is not null
					and w.state #>> '{verified,deployment,skillDeliveryImage}' is null
					or exists (select 1 from platform.outbox_items o where o.scope_id = c.id and o.scope_type = 'conversation'
						and o.operation = 'conversation.sandbox.reconcile.v1'
						and ((o.payload #>> '{deployment,skillGenerationId}' is not null
							and o.payload #>> '{deployment,skillDeliveryImage}' is null)
							or (o.payload #>> '{lifecycle,source,deployment,skillGenerationId}' is not null
							and o.payload #>> '{lifecycle,source,deployment,skillDeliveryImage}' is null)))
					or not exists (select 1 from platform.outbox_items o where o.scope_id = c.id and o.scope_type = 'conversation'
						and o.operation = 'conversation.sandbox.reconcile.v1' and o.payload->>'sessionGeneration' = c.session_generation::text
						and jsonb_typeof(o.payload->'deployment') = 'object')))`;
		if (!row?.uid || !row.name || !row.controllerUid) return null;
		return row;
	}
	async find(agentId: string) {
		return this.sql.begin("read only", (tx) =>
			this.eligible(tx as unknown as Transaction, agentId),
		);
	}
	private operation(target: AgentVolumeReclamationTargetV1) {
		return createHash("sha256")
			.update(
				JSON.stringify([
					target.agentId,
					target.namespace,
					target.name,
					target.uid,
					target.resourceVersion,
				]),
			)
			.digest("hex");
	}
	private async journal(
		tx: Transaction,
		target: AgentVolumeReclamationTargetV1,
	) {
		const operation = this.operation(target);
		const entries = await tx<
			{ action: string; request_id: string }[]
		>`select action, request_id from platform.audit_events
			where target_type = 'agent' and target_id = ${target.agentId} and action in (${started}, ${completed})
			and details->>'uid' = ${target.uid}`;
		if (
			entries.some((entry) => entry.request_id !== operation) ||
			new Set(entries.map(({ action }) => action)).size !== entries.length
		)
			throw new Error("AGENT_VOLUME_AUDIT_CONFLICT");
		if (entries.some(({ action }) => action === completed)) {
			if (entries.length !== 2) throw new Error("AGENT_VOLUME_AUDIT_CONFLICT");
			return "completed" as const;
		}
		return entries.length ? ("started" as const) : null;
	}
	async inspect(target: AgentVolumeReclamationTargetV1) {
		return this.sql.begin("read only", (tx) =>
			this.journal(tx as unknown as Transaction, target),
		);
	}
	async locked<T>(
		target: AgentVolumeReclamationTargetV1,
		run: (state: LockedAgentVolumeReclamationV1) => Promise<T>,
	): Promise<T> {
		return this.sql.begin(async (raw) => {
			const tx = raw as unknown as Transaction;
			// Admission and Sandbox preparation use these same rows, Agent first.
			await tx`select id from platform.agents where id = ${target.agentId} for update`;
			await tx`select id from platform.agent_applications where agent_id = ${target.agentId} for update`;
			const journal = await this.journal(tx, target);
			const operation = this.operation(target);
			return run({
				binding: await this.eligible(tx, target.agentId),
				journal,
				record: async (status) => {
					const action = status === "started" ? started : completed;
					await tx`insert into platform.audit_events(id,target_id,target_type,agent_id,actor_id,actor_type,outcome,action,trace_id,request_id,occurred_at,details)
						values(${randomUUID()},${target.agentId},'agent',${target.agentId},${this.owner},'system','succeeded',${action},${operation},${operation},clock_timestamp(),${tx.json({ ...target })})`;
				},
			});
		}) as Promise<T>;
	}
}
