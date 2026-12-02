import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	ExternalAgentRelayAuthorizationReceiptV3,
	ExternalRelayAuthorizationReceiptV2,
	ExternalRuntimeDirectoryReceipt,
	type ExternalServiceCommand,
	ExternalServiceReceipt,
	PersonalRelayAuthorizationServices,
	type PersonalRelayAuthorizationUpdate,
	type PersonalRuntimeBindingUpdate,
	PersonalRuntimeBindingView,
} from "@agent-infra/contracts/pilot";
import type { ConversationDispatchClaimV1 } from "@agent-infra/platform-core";
import type { JSONValue, TransactionSql } from "postgres";
import { ownedState } from "./conversation-dispatch-sql.js";
import {
	lockWaitingTaskAuthority,
	recordTaskStatus,
} from "./conversation-dispatch-task.js";
import postgres from "./observed-postgres.js";
import {
	lockPersonalRelayPreference,
	readAgentRelayPreference,
	selectedPersonalRelay,
} from "./personal-relay-selection.js";
import { currentRelayKeyVersionInTransaction } from "./relay-key-versions.js";

type Actor = { actorId: string; traceId: string };
export class ExternalServiceConflict extends Error {}
export class PersonalRuntimeForbidden extends Error {}
export function isPersonalRuntimeScopeConflict(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if (
		"constraint_name" in error &&
		error.constraint_name === "personal_runtime_owner_scope"
	)
		return true;
	return (
		error instanceof Error &&
		error.cause !== error &&
		isPersonalRuntimeScopeConflict(error.cause)
	);
}

type PersonalExecutionTarget = {
	ownerId: string;
	serviceId: string;
	serviceRevision: number;
	bindingRevision: number;
	deviceRef: string;
	runtimeRef: string;
};

type PersonalReceipt = {
	sessionRef: string | null;
	workspaceCwd: string | null;
};

async function lockPersonalOperation(
	tx: TransactionSql,
	claim: ConversationDispatchClaimV1,
) {
	await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`platform_user_disable:${claim.actorId}`},0))`;
	await lockWaitingTaskAuthority(tx, claim.itemId);
	await tx`select id from platform.agents where id=${claim.agentId} for update`;
	const state = await ownedState(tx, claim);
	if (
		!state ||
		claim.metadataRecovery ||
		(claim.operation !== "conversation.turn.submit.v1" &&
			claim.operation !== "conversation.turn.regenerate.v1")
	)
		throw new PersonalRuntimeForbidden();
	await tx`select s.id from platform.external_services s join platform.agent_personal_runtime_bindings b
		on b.service_id=s.id where b.agent_id=${claim.agentId} for share of b,s`;
	const [row] = await tx<
		(PersonalReceipt & {
			firstSubmit: boolean;
			previous: {
				executionId: string;
				sessionRef: string;
				workspaceCwd: string;
			} | null;
		})[]
	>`
		select e.personal_submit_fence is null as "firstSubmit",
			e.personal_session_ref as "sessionRef", e.personal_workspace_ref as "workspaceCwd",
			case when p.execution_id is not null then jsonb_build_object('executionId',p.execution_id,
				'sessionRef',p.personal_session_ref,'workspaceCwd',p.personal_workspace_ref) end as previous
		from platform.conversation_executions e
		left join platform.conversation_executions p on p.execution_id = case when e.personal_submit_fence is null
			then platform.personal_runtime_predecessor(e.conversation_id,e.execution_id) else e.personal_previous_execution_id end
		where e.execution_id=${claim.executionId}
			and platform.personal_runtime_authorized(e.personal_runtime_target,e.agent_id,e.actor_id,e.principal_type)
			and (e.personal_submit_fence is not null or e.personal_runtime_target=platform.current_personal_runtime(e.agent_id))
			and not exists(select 1 from platform.task_authorization_records a where a.execution_id=e.execution_id and a.revoked_at is not null)
			and (e.channel_id not in ('api','api:user') or exists(select 1 from platform.agent_principal_grants g
				where (g.agent_id,g.principal_type,g.principal_id)=(e.agent_id,e.principal_type,e.actor_id)
				and g.grant_type='use' and g.revoked_at is null))
			and (e.channel_id not like 'wecom%' or exists (select 1 from platform.wecom_receipts r
				where r.execution_id=e.execution_id and r.actor_id=e.actor_id and r.scope->>'conversationType'='single'))
	`;
	if (!row) throw new PersonalRuntimeForbidden();
	return { ...row, state };
}
type Version = {
	id: string;
	revision: number;
	url: string;
	credential: unknown;
};
type Summary = {
	id: string;
	revision: number;
	active: number | null;
	verified: number | null;
	url: string;
	activeUrl: string | null;
	modelEndpointId: string | null;
};

async function audit(
	tx: TransactionSql,
	actor: Actor,
	id: string,
	revision: number,
	action: string,
	ok: boolean,
	agentId?: string,
) {
	await tx`insert into platform.audit_events (id,agent_id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,details)
 values(${randomUUID()},${agentId ?? null},${actor.traceId},'user',${actor.actorId},${`external_service.${action}`},'configuration',${id},${ok ? "succeeded" : "rejected"},${tx.json({ revision })})`;
}

export class ExternalServiceStore {
	private readonly sql;
	constructor(databaseUrl: string) {
		this.sql = postgres(databaseUrl, { max: 2 });
	}
	close() {
		return this.sql.end();
	}
	async view() {
		const services = await this.sql<
			Summary[]
		>`select s.id,s.revision,s.active,s.verified,s.model_endpoint_id as "modelEndpointId",c.url, a.url as "activeUrl" from platform.external_services s join platform.external_service_versions c on (c.id,c.revision)=(s.id,s.revision) left join platform.external_service_versions a on (a.id,a.revision)=(s.id,s.active) order by s.id`;
		const history = await this.sql<
			{
				actor: string;
				action: string;
				id: string;
				revision: number;
				outcome: string;
				time: string;
			}[]
		>`select actor_id as actor,action,target_id as id,(details->>'revision')::integer as revision,outcome,occurred_at::text as time from platform.audit_events where action like 'external\\_service.%' order by occurred_at desc,id desc limit 50`;
		return { services, history };
	}
	async candidate(
		id: string,
		expected: number,
		url: string,
		encrypt: (revision: number) => unknown,
		actor: Actor,
		modelEndpointId: string | null = null,
	) {
		return this.sql.begin(async (tx) => {
			await tx`insert into platform.external_services(id,model_endpoint_id) values(${id},${modelEndpointId}) on conflict do nothing`;
			const [next] = await tx<
				{ revision: number }[]
			>`update platform.external_services set revision=revision+1,verified=null where id=${id} and revision=${expected} and model_endpoint_id is not distinct from ${modelEndpointId} returning revision`;
			if (!next) throw new ExternalServiceConflict();
			await tx`insert into platform.external_service_versions(id,revision,url,credential) values(${id},${next.revision},${url},${tx.json(encrypt(next.revision) as JSONValue)})`;
			await audit(tx, actor, id, next.revision, "candidate", true);
			return next.revision;
		});
	}
	async version(id: string, revision: number) {
		const [version] = await this.sql<
			Version[]
		>`select * from platform.external_service_versions where id=${id} and revision=${revision}`;
		return version ?? null;
	}
	async activeRevision(id: string) {
		const [row] = await this.sql<
			{ active: number | null }[]
		>`select active from platform.external_services where id=${id}`;
		return row?.active ?? null;
	}
	async active(id: string) {
		const [version] = await this.sql<
			Version[]
		>`select v.* from platform.external_services s join platform.external_service_versions v on (v.id,v.revision)=(s.id,s.active) where s.id=${id}`;
		return version ?? null;
	}
	async tested(
		id: string,
		revision: number,
		ok: boolean,
		actor: Actor,
		runtimeDiscovery?: boolean,
	) {
		return this.sql.begin(async (tx) => {
			const result =
				await tx`update platform.external_services set verified=${ok ? revision : null} where id=${id} and revision=${revision}`;
			if (!result.count) throw new ExternalServiceConflict();
			if (ok && runtimeDiscovery !== undefined)
				await tx`update platform.external_service_versions set runtime_discovery=${runtimeDiscovery} where id=${id} and revision=${revision}`;
			await audit(tx, actor, id, revision, "test", ok);
			return true;
		});
	}
	async change(
		id: string,
		revision: number,
		action: "enable" | "disable",
		actor: Actor,
	) {
		await this.sql.begin(async (tx) => {
			// Explicit disable engages admission checks even before the first enable.
			const changed =
				await tx`update platform.external_services set enabled_once=true,active=${action === "enable" ? revision : null}
    where id=${id} and revision=${revision} and (${action}='disable' or verified=${revision}) returning id`;
			if (!changed.length) throw new ExternalServiceConflict();
			await audit(tx, actor, id, revision, action, true);
		});
	}
	async query(
		command: ReturnType<typeof ExternalServiceCommand.parse>,
		actor: Actor,
		signal: AbortSignal,
	) {
		return ExternalServiceReceipt.parse(
			await this.enqueueQuery(command, actor.actorId, signal),
		);
	}
	async runtimeTargets(
		id: string,
		revision: number,
		actor: Actor,
		signal: AbortSignal,
	) {
		const receipt = ExternalRuntimeDirectoryReceipt.parse(
			await this.enqueueQuery(
				{ action: "targets", id, revision },
				actor.actorId,
				signal,
			),
		);
		if (
			receipt.revision !== revision ||
			receipt.directory.instanceId !== id ||
			receipt.directory.subjectId !== actor.actorId
		)
			throw new Error("Invalid runtime directory scope");
		return receipt;
	}

	async relayAuthorizations(
		id: string,
		revision: number,
		actor: Actor,
		signal: AbortSignal,
	) {
		const receipt = ExternalRelayAuthorizationReceiptV2.parse(
			await this.enqueueQuery(
				{ action: "relay-authorizations", id, revision },
				actor.actorId,
				signal,
			),
		);
		if (
			receipt.revision !== revision ||
			receipt.directory.instanceId !== id ||
			receipt.directory.subjectId !== actor.actorId
		)
			throw new Error("Invalid relay authorization scope");
		return receipt;
	}

	async agentRelayAuthorizations(
		id: string,
		revision: number,
		subjectId: string,
		signal: AbortSignal,
	) {
		const receipt = ExternalAgentRelayAuthorizationReceiptV3.parse(
			await this.enqueueQuery(
				{ action: "agent-relay-authorizations", id, revision },
				subjectId,
				signal,
			),
		);
		if (
			receipt.revision !== revision ||
			receipt.directory.instanceId !== id ||
			receipt.directory.subjectId !== subjectId
		)
			throw new Error("Invalid agent authorization scope");
		return receipt;
	}

	async relayServices() {
		return PersonalRelayAuthorizationServices.parse({
			services: await this
				.sql`select s.id,s.model_endpoint_id as "modelEndpointId" from platform.external_services s join platform.external_service_versions v on(v.id,v.revision)=(s.id,s.active) where v.relay_authorization and s.model_endpoint_id is not null order by s.model_endpoint_id`,
		});
	}
	private async ownedRelayServices(
		tx: TransactionSql,
		agentId: string,
		actor: Actor,
		write = false,
	) {
		await tx`lock table platform.platform_user_disables in share mode`;
		const [owner] =
			await tx`select a.id from platform.agents a join platform.agent_owners o on o.agent_id=a.id
			where a.id=${agentId} and o.owner_id=${actor.actorId} and not exists (select 1 from platform.platform_user_disables where user_id=o.owner_id)
			${write ? tx`for update of a` : tx`for share of a`} for share of o`;
		if (!owner) throw new PersonalRuntimeForbidden();
		return tx<
			{ id: string; modelEndpointId: string; revision: number }[]
		>`select s.id,s.model_endpoint_id as "modelEndpointId",s.active as revision
			from platform.external_services s join platform.external_service_versions v on(v.id,v.revision)=(s.id,s.active)
			where v.relay_authorization and exists(
				select 1 from platform.agents a join platform.agent_configuration_revisions c on(c.agent_id,c.revision)=(a.id,a.current_configuration_revision)
				cross join lateral jsonb_array_elements(c.configuration->'modelConfiguration'->'options') opt
				where a.id=${agentId} and c.configuration->'source'->>'kind'='standard' and opt->>'endpointId'=s.model_endpoint_id
			) order by s.model_endpoint_id for share of s`;
	}

	async agentRelayServices(agentId: string, actor: Actor) {
		const services = await this.sql.begin((tx) =>
			this.ownedRelayServices(tx, agentId, actor),
		);
		return PersonalRelayAuthorizationServices.parse({
			services: services.map(({ id, modelEndpointId }) => ({
				id,
				modelEndpointId,
			})),
		});
	}
	async agentRelaySelection(
		agentId: string,
		id: string,
		actor: Actor,
		signal: AbortSignal,
		update?: ReturnType<typeof PersonalRelayAuthorizationUpdate.parse>,
	) {
		const services = await this.sql.begin((tx) =>
			this.ownedRelayServices(tx, agentId, actor),
		);
		const service = services.find((item) => item.id === id);
		if (!service) throw new PersonalRuntimeForbidden();
		const { directory } = await this.agentRelayAuthorizations(
			id,
			service.revision,
			agentId,
			signal,
		);
		return this.sql.begin(async (tx) => {
			const current = await this.ownedRelayServices(
				tx,
				agentId,
				actor,
				!!update,
			);
			if (
				!current.some(
					(item) => item.id === id && item.revision === service.revision,
				)
			)
				throw new ExternalServiceConflict();
			return this.applyRelaySelection(
				tx,
				id,
				service.revision,
				actor,
				directory,
				update,
				agentId,
			);
		});
	}

	async personalRelaySelection(
		id: string,
		actor: Actor,
		signal: AbortSignal,
		update?: ReturnType<typeof PersonalRelayAuthorizationUpdate.parse>,
	) {
		const revision = await this.activeRevision(id);
		if (!revision) throw new ExternalServiceConflict();
		const { directory } = await this.relayAuthorizations(
			id,
			revision,
			actor,
			signal,
		);
		return this.sql.begin(async (tx) => {
			await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`platform_user_disable:${actor.actorId}`},0))`;
			const [available] =
				await tx`select s.id from platform.external_services s join platform.external_service_versions v on (v.id,v.revision)=(s.id,s.active) where s.id=${id} and s.active=${revision} and v.relay_authorization and not exists(select 1 from platform.platform_user_disables where user_id=${actor.actorId}) for share of s`;
			if (!available) throw new ExternalServiceConflict();
			return this.applyRelaySelection(
				tx,
				id,
				revision,
				actor,
				directory,
				update,
			);
		});
	}
	private async applyRelaySelection(
		tx: TransactionSql,
		id: string,
		revision: number,
		actor: Actor,
		directory: Parameters<typeof selectedPersonalRelay>[0],
		update:
			| ReturnType<typeof PersonalRelayAuthorizationUpdate.parse>
			| undefined,
		agentId?: string,
	) {
		let saved = agentId
			? await readAgentRelayPreference(tx, agentId, id)
			: await lockPersonalRelayPreference(tx, actor.actorId, id);
		let manualActive =
			(!saved || saved.manual) &&
			!!(await currentRelayKeyVersionInTransaction(tx, {
				purpose: agentId ? "agent-default" : "personal",
				subjectId: agentId ?? actor.actorId,
			}));
		if (update) {
			if ((saved?.revision ?? 0) !== update.expectedRevision)
				throw new ExternalServiceConflict();
			if (
				update.ref !== null &&
				!directory.items.some((item) => item.ref === update.ref)
			)
				throw new PersonalRuntimeForbidden();
			if (
				manualActive ||
				(saved?.override_ref ?? null) !== update.ref ||
				(update.ref !== null && saved?.service_revision !== revision)
			) {
				[saved] = await tx<
					(typeof saved)[]
				>`insert into platform.${tx(agentId ? "agent_relay_selections" : "personal_relay_selections")}(${tx(agentId ? "agent_id" : "subject_id")},service_id,service_revision,revision,override_ref) values(${agentId ?? actor.actorId},${id},${revision},${update.expectedRevision + 1},${update.ref}) on conflict(${tx(agentId ? "agent_id" : "subject_id")},service_id) do update set service_revision=excluded.service_revision, revision=excluded.revision,override_ref=excluded.override_ref,manual=false returning revision,service_revision,override_ref,manual`;
				manualActive = false;
				await audit(
					tx,
					actor,
					id,
					revision,
					update.ref === null
						? "clear_relay_selection"
						: "select_relay_authorization",
					true,
					agentId,
				);
			}
		}
		return selectedPersonalRelay(
			directory,
			revision,
			saved,
			manualActive && directory.items.length > 0,
		).view;
	}

	// Settlement needs only durable routing and acceptance facts, including after revocation.
	async personalExecutionReceipt(executionId: string) {
		const [row] = await this.sql<
			{ state: "hosted" | "unconfirmed" | "continuation" | "accepted" }[]
		>`
			select case when personal_runtime_target is null then 'hosted'
				when personal_session_ref is not null then 'accepted'
				when personal_previous_execution_id is not null then 'continuation' else 'unconfirmed' end as state
			from platform.conversation_executions where execution_id=${executionId}`;
		if (!row) throw new Error("Missing Execution");
		return row.state;
	}

	async personalExecutionBinding(executionId: string) {
		const [row] = await this.sql<
			{ target: PersonalExecutionTarget | null; allowed: boolean }[]
		>`
			select e.personal_runtime_target as target,
				platform.personal_runtime_authorized(e.personal_runtime_target,e.agent_id,e.actor_id,e.principal_type)
				and (e.channel_id not like 'wecom%' or exists(select 1 from platform.wecom_receipts r where
					r.execution_id=e.execution_id and r.actor_id=e.actor_id and r.scope->>'conversationType'='single')) as allowed
			from platform.conversation_executions e where e.execution_id=${executionId}`;
		if (!row || (row.target && !row.allowed))
			throw new PersonalRuntimeForbidden();
		return row.target;
	}

	async reservePersonalRuntimeSubmit(
		claim: ConversationDispatchClaimV1,
		supportsResume = false,
	) {
		return this.sql.begin(async (tx) => {
			const { firstSubmit, sessionRef, workspaceCwd, state, previous } =
				await lockPersonalOperation(tx, claim);
			if (firstSubmit) {
				if (claim.stopPending) throw new PersonalRuntimeForbidden();
				if (previous && !supportsResume) throw new PersonalRuntimeForbidden();
				// Reserving the outbound call occupies this conversation. A lost reply
				// leaves the same Execution unknown, so a reclaimed lease only queries.
				const [reserved] = await tx`update platform.conversation_executions e
					set status='unknown', personal_previous_execution_id=${previous?.executionId ?? null}, personal_submit_fence=${claim.deliveryFence}, updated_at=clock_timestamp()
					where e.execution_id=${claim.executionId} and e.status in ('submitted','waiting')
					and e.delivery_fence=${claim.executionDeliveryFence}
					and exists(select 1 from platform.agent_applications a where a.agent_id=e.agent_id and a.status='available' and a.desired_state='running')
					and (e.task_wait_deadline is null or e.task_wait_deadline>clock_timestamp())
					and not exists(select 1 from platform.conversation_executions p where p.conversation_id=e.conversation_id
						and p.execution_id<>e.execution_id and (p.status in ('submitted','processing','unknown')
						or (p.status='waiting' and p.task_wait_order<e.task_wait_order)))
					returning e.execution_id`;
				if (!reserved) throw new ExternalServiceConflict();
				await recordTaskStatus(tx, state, "unknown", claim.leaseOwner);
			}
			return {
				...(previous ? { previous } : {}),
				firstSubmit,
				sessionRef,
				workspaceCwd,
			};
		});
	}

	async recordPersonalRuntimeSession(
		claim: ConversationDispatchClaimV1,
		receipt: { sessionRef: string; workspaceCwd: string | null },
	) {
		return this.sql.begin(async (tx) => {
			const existing = await lockPersonalOperation(tx, claim);
			if (
				existing.firstSubmit ||
				(existing.previous &&
					(existing.previous.sessionRef !== receipt.sessionRef ||
						existing.previous.workspaceCwd !== receipt.workspaceCwd)) ||
				!receipt.sessionRef ||
				(existing.sessionRef !== null &&
					(existing.sessionRef !== receipt.sessionRef ||
						(existing.workspaceCwd !== null &&
							existing.workspaceCwd !== receipt.workspaceCwd)))
			)
				throw new PersonalRuntimeForbidden();
			await tx`update platform.conversation_executions set personal_session_ref=${receipt.sessionRef},
				personal_workspace_ref=${receipt.workspaceCwd} where execution_id=${claim.executionId}`;
			// The supplier has no event clock. Preserve the Worker's first observation on replay.
			const previous = await tx<{ key: string; at: Date }[]>`
				select adapter_event_key as key, occurred_at as at from platform.conversation_events
				where conversation_id=${claim.conversationId} and execution_id=${claim.executionId} and source='runtime'`;
			return new Map(previous.map((row) => [row.key, row.at.toISOString()]));
		});
	}

	async personalBinding(agentId: string, actor: Actor) {
		return this.sql.begin((tx) => this.readBinding(tx, agentId, actor));
	}
	async usesPersonalRuntime(
		agentId: string,
		ownerId: string,
		conversationId?: string,
	) {
		const [row] = await this.sql<{ selected: boolean }[]>`
			select coalesce((case when ${conversationId ?? null}::text is null
				then platform.current_personal_runtime(${agentId})
				else (select personal_runtime_target from platform.conversations
					where id=${conversationId ?? null} and agent_id=${agentId}
						and actor_id=${ownerId} and principal_type='user')
			end)->>'ownerId' = ${ownerId}, false) as selected`;
		return row?.selected === true;
	}
	private async readBinding(tx: TransactionSql, agentId: string, actor: Actor) {
		const [row] = await tx<{ revision: number; target: unknown }[]>`
			select coalesce(b.revision,0) as revision,
				case when b.target is not null then b.target || jsonb_build_object('serviceId',r.registration->'serviceId') end as target
			from platform.agent_owners o left join platform.agent_personal_runtime_bindings b on b.agent_id=o.agent_id
			left join platform.runtime_target_registrations r on r.agent_id=o.agent_id and r.source='personal'
			where o.agent_id=${agentId} and o.owner_id=${actor.actorId}
				and (b.target is null or (r.registration->>'ownerId'=o.owner_id and r.registration->'revision'=to_jsonb(b.revision)))
				and (b.owner_id is null or b.owner_id=o.owner_id)
				and not exists(select 1 from platform.platform_user_disables where user_id=o.owner_id)`;
		if (!row) throw new PersonalRuntimeForbidden();
		const services = await tx<{ id: string }[]>`
			select s.id from platform.external_services s join platform.external_service_versions v
			on (v.id,v.revision)=(s.id,s.active) where v.runtime_discovery order by s.id`;
		return PersonalRuntimeBindingView.parse({
			...row,
			services: services.map((item) => item.id),
		});
	}
	async savePersonalBinding(
		agentId: string,
		change: ReturnType<typeof PersonalRuntimeBindingUpdate.parse>,
		actor: Actor,
		signal: AbortSignal,
	) {
		const current = await this.personalBinding(agentId, actor);
		if (current.revision !== change.expectedRevision)
			throw new ExternalServiceConflict();
		const requested = change.target;
		let providerRevision: number | null = null;
		let selection: {
			deviceRef: string;
			runtimeRef: string;
			deviceName: string;
			runtimeName: string;
		} | null = null;
		if (requested) {
			providerRevision = await this.activeRevision(requested.serviceId);
			if (!providerRevision || !current.services.includes(requested.serviceId))
				throw new ExternalServiceConflict();
			const { directory } = await this.runtimeTargets(
				requested.serviceId,
				providerRevision,
				actor,
				signal,
			);
			const device = directory.devices.find(
				(item) => item.ref === requested.deviceRef,
			);
			const runtime = device?.runtimes.find(
				(item) => item.ref === requested.runtimeRef,
			);
			if (!device || !runtime || !runtime.capabilities.includes("execute"))
				throw new PersonalRuntimeForbidden();
			selection = {
				deviceRef: device.ref,
				runtimeRef: runtime.ref,
				deviceName: device.displayName,
				runtimeName: runtime.displayName,
			};
		}
		try {
			return await this.sql.begin(async (tx) => {
				await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`platform_user_disable:${actor.actorId}`},0))`;
				await tx`select id from platform.agents where id=${agentId} for update`;
				const locked = await this.readBinding(tx, agentId, actor);
				if (locked.revision !== change.expectedRevision)
					throw new ExternalServiceConflict();
				if (requested) {
					const [service] =
						await tx`select id from platform.external_services where id=${requested.serviceId} and active=${providerRevision} for share`;
					if (!service) throw new ExternalServiceConflict();
				}
				if (!requested && !locked.target) return locked;
				await tx`insert into platform.agent_personal_runtime_bindings (agent_id,revision,owner_id,service_id,target)
					values (${agentId},${locked.revision + 1},${selection ? actor.actorId : null},${requested?.serviceId ?? null},${selection ? tx.json(selection) : null})
					on conflict (agent_id) do update set revision=excluded.revision, owner_id=excluded.owner_id, service_id=excluded.service_id, target=excluded.target`;
				await tx`insert into platform.audit_events(id,trace_id,agent_id,actor_type,actor_id,action,target_type,target_id,outcome,details)
					values(${randomUUID()},${actor.traceId},${agentId},'user',${actor.actorId},${requested ? "personal_runtime.bind" : "personal_runtime.unbind"},'configuration',${agentId},'succeeded',${tx.json({ revision: locked.revision + 1 })})`;
				return this.readBinding(tx, agentId, actor);
			});
		} catch (error) {
			if (isPersonalRuntimeScopeConflict(error))
				throw new ExternalServiceConflict();
			throw error;
		}
	}
	private async enqueueQuery(
		command: { id: string; revision: number; action: string },
		actorId: string,
		signal: AbortSignal,
	) {
		const operationId = randomUUID();
		const inserted = await this
			.sql`insert into platform.external_service_queries(operation_id,instance_id,revision,actor_id,action,expires_at)
    select ${operationId},id,${command.revision},${actorId},${command.action},clock_timestamp()+interval '15 seconds'
    from platform.external_services where id=${command.id} and (case when ${command.action}='test' then revision else active end)=${command.revision} for share`;
		if (!inserted.count) throw new ExternalServiceConflict();
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(14000)]);
		for (;;) {
			await delay(150, undefined, { signal: deadline });
			const [row] = await this.sql<
				{ receipt: unknown }[]
			>`delete from platform.external_service_queries where operation_id=${operationId} and actor_id=${actorId} and receipt is not null returning receipt`;
			if (row) return row.receipt;
		}
	}
	async processQuery(
		run: (
			command: {
				id: string;
				revision: number;
				actorId: string;
				action: string;
			},
			version: Version & { modelEndpointId: string | null },
		) => Promise<unknown>,
	) {
		await this.sql.begin(async (tx) => {
			await tx`delete from platform.external_service_queries where expires_at < clock_timestamp()`;
			const [job] = await tx<
				{
					operationId: string;
					id: string;
					actorId: string;
					revision: number;
					action: string;
				}[]
			>`select operation_id as "operationId",instance_id as id,actor_id as "actorId",revision,action from platform.external_service_queries where receipt is null and expires_at>clock_timestamp() order by expires_at limit 1 for update skip locked`;
			if (!job) return;
			// Agent IDs and employee IDs are separate namespaces, even when their values match.
			let allowed: boolean;
			if (job.action === "agent-relay-authorizations") {
				const [agent] =
					await tx`select id from platform.agents where id=${job.actorId}`;
				allowed = !!agent;
			} else {
				// Read after the lock so a concurrent employee disable has committed.
				await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`platform_user_disable:${job.actorId}`},0))`;
				const [disabled] =
					await tx`select user_id from platform.platform_user_disables where user_id=${job.actorId}`;
				allowed = !disabled;
			}
			const [version] = await tx<
				(Version & { modelEndpointId: string | null })[]
			>`select v.*, s.model_endpoint_id as "modelEndpointId"
			  from platform.external_service_versions v
			  join platform.external_services s on s.id = v.id
			  where v.id = ${job.id} and v.revision = ${job.revision}
			    and (${job.action} <> 'agent-relay-authorizations' or v.relay_authorization)`;
			let receipt: unknown = null;
			try {
				if (!allowed) throw new Error("EXTERNAL_SERVICE_ACTOR_REVOKED");
				if (!version) throw new Error();
				let result = await run(job, version);
				if (
					job.action === "test" &&
					typeof result === "object" &&
					result !== null &&
					"relayAuthorization" in result
				) {
					const { relayAuthorization, ...projection } = result;
					const checked = ExternalServiceReceipt.parse(projection);
					if (
						checked.revision !== job.revision ||
						checked.manifest?.instanceId !== job.id ||
						typeof relayAuthorization !== "boolean"
					)
						throw new Error("Invalid probe");
					await tx`update platform.external_service_versions set relay_authorization=${relayAuthorization} where id=${job.id} and revision=${job.revision}`;
					result = checked;
				}
				receipt =
					job.action === "targets"
						? ExternalRuntimeDirectoryReceipt.parse(result)
						: job.action === "relay-authorizations"
							? ExternalRelayAuthorizationReceiptV2.parse(result)
							: job.action === "agent-relay-authorizations"
								? ExternalAgentRelayAuthorizationReceiptV3.parse(result)
								: ExternalServiceReceipt.parse(result);
			} catch {
				receipt = { failed: true };
			}
			await tx`update platform.external_service_queries set receipt=${tx.json(receipt as JSONValue)} where operation_id=${job.operationId}`;
		});
	}
	async denied(actor: Actor) {
		await this.sql.begin((tx) =>
			audit(tx, actor, "external-services", 0, "access", false),
		);
	}
}
