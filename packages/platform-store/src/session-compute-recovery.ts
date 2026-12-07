import { createHash } from "node:crypto";
import {
	type SessionRecoveryBindingV1,
	type SessionRecoveryConclusionV1,
	type SessionRecoveryInstallationV1,
	type SessionRecoveryRetainedCapacityV1,
	sameSessionRecoveryBindingV1,
} from "@agent-infra/contracts/pilot";
import type { TaskUserDirectoryV1 } from "@agent-infra/platform-core";
import postgres from "./observed-postgres.js";
import { readSessionSandboxPreparationClaimV1 } from "./session-sandbox-reconciliation.js";
import {
	workspaceReclamationCompleted,
	workspaceReclamationStarted,
} from "./session-workspace-reclamation.js";

const matchesPolicy = (
	left: Pick<
		SessionRecoveryBindingV1,
		"resourceConfigurationHash" | "imageDigest"
	>,
	right: Pick<
		SessionRecoveryBindingV1,
		"resourceConfigurationHash" | "imageDigest"
	>,
) =>
	left.resourceConfigurationHash === right.resourceConfigurationHash &&
	left.imageDigest === right.imageDigest;

type WriterReadback = {
	admissions: readonly SessionRecoveryBindingV1[];
	fenced: readonly SessionRecoveryBindingV1[];
	retainedCapacity?: readonly SessionRecoveryRetainedCapacityV1[];
};

type PolicyFact = {
	id: string;
	version: string;
	namespace: string | null;
	resource_hash: string | null;
	image_digest: string | null;
	bound: boolean;
	allocation: boolean;
	intent: boolean;
	claim_item: string | null;
};

function project(
	binding: SessionRecoveryBindingV1,
	facts: PolicyFact[],
	installation: SessionRecoveryInstallationV1,
	writers: WriterReadback,
	complete: boolean,
	confirmedClaims: ReadonlySet<string>,
) {
	const historicalSources = installation.history.filter((entry) =>
		matchesPolicy(entry, binding),
	);
	const knownSource =
		installation.historyComplete &&
		historicalSources.every((entry) =>
			sameSessionRecoveryBindingV1(entry, binding),
		);
	let allocation: SessionRecoveryConclusionV1 =
		complete && installation.historyComplete ? "absent" : "unknown";
	let writer: SessionRecoveryConclusionV1 =
		knownSource &&
		writers.admissions.some((entry) =>
			sameSessionRecoveryBindingV1(entry, binding),
		)
			? "present"
			: complete &&
					writers.fenced.some((entry) =>
						sameSessionRecoveryBindingV1(entry, binding),
					)
				? "absent"
				: "unknown";
	const seen: PolicyFact[] = [];
	for (const fact of facts) {
		const exactNamespace = fact.namespace === "agent-infra";
		if (
			fact.namespace &&
			/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(fact.namespace) &&
			!exactNamespace
		)
			continue;
		const hashKnown =
			fact.resource_hash && /^[a-f0-9]{64}$/.test(fact.resource_hash);
		const imageKnown =
			fact.image_digest && /^sha256:[a-f0-9]{64}$/.test(fact.image_digest);
		if (
			(hashKnown && fact.resource_hash !== binding.resourceConfigurationHash) ||
			(imageKnown && fact.image_digest !== binding.imageDigest)
		)
			continue;
		seen.push(fact);
		const matched =
			exactNamespace && fact.bound && hashKnown && imageKnown && knownSource;
		if (fact.allocation) {
			if (matched) allocation = "present";
			else if (allocation !== "present") allocation = "unknown";
		}
		if (matched && fact.claim_item && confirmedClaims.has(fact.claim_item))
			writer = "present";
		else if (writer !== "present" && (fact.intent || fact.allocation))
			writer = "unknown";
	}
	return { result: { ...binding, allocation, writer }, seen };
}

/** Read only the persisted policy fields and reconciliation fences used by this projection. */
export function createPostgresSessionComputeRecoveryReaderV1(
	databaseUrl: string,
	directory?: TaskUserDirectoryV1,
) {
	const client = postgres(databaseUrl, { max: 2, connect_timeout: 5 });
	return {
		async read(
			bindings: SessionRecoveryBindingV1[],
			installation: SessionRecoveryInstallationV1,
			writers: WriterReadback,
			signal?: AbortSignal,
		) {
			return client.begin(
				"isolation level repeatable read read only",
				async (tx) => {
					await tx`set local statement_timeout = '5000ms'`;
					const [snapshot] = await tx<{ observed_at: Date }[]>`
					select transaction_timestamp() as observed_at`;
					const facts = await tx<PolicyFact[]>`
					with permanently_reclaimed as (
						select a.conversation_id
						from platform.session_sandbox_allocations a
						join platform.conversations c on c.id = a.conversation_id
							and c.agent_id = a.agent_id and c.session_generation = a.session_generation
						join platform.audit_events finish on finish.target_id = c.id
							and finish.target_type = 'conversation' and finish.agent_id = a.agent_id
							and finish.action = ${workspaceReclamationCompleted}
							and finish.actor_type = 'system' and finish.outcome = 'succeeded'
						where a.status = 'unavailable' and c.status = 'unavailable' and a.desired_state = 'stopped'
							and finish.details->>'sandboxId' = a.sandbox_id
							and finish.details->>'sessionId' = c.id
							and finish.details->>'agentId' = a.agent_id
							and finish.details->>'namespace' = 'agent-infra'
							and finish.details->>'sessionGeneration' = a.session_generation::text
							and finish.details->>'resourceFence' = a.resource_fence::text
							and exists (select 1 from platform.audit_events start
								where start.target_id = c.id and start.target_type = 'conversation'
								and start.action = ${workspaceReclamationStarted}
								and start.actor_type = 'system' and start.outcome = 'succeeded'
								and start.details = finish.details)
							and not exists (select 1 from platform.outbox_items active
								where active.scope_type = 'conversation' and active.scope_id = c.id
								and active.operation = 'conversation.sandbox.reconcile.v1'
								and active.status in ('pending', 'retry_scheduled', 'processing'))
					), current_intents as (
						select o.scope_id, o.id, o.xmin::text as version,
							o.status, o.lease_owner, o.lease_expires_at, o.delivery_fence,
							o.payload#>'{lifecycle,source,policy}' as saved_policy,
							o.status in ('pending', 'retry_scheduled', 'processing') and
								(o.payload#>>'{lifecycle,authority,targetDesiredState}' is distinct from 'stopped'
									or o.payload#>>'{lifecycle,resumeRequested}' = 'true') is true as intent,
							o.payload->>'sessionGeneration' as generation,
							o.payload#>>'{lifecycle,preparation,resourceFence}' as preparation_fence,
							o.payload#>>'{lifecycle,source,resourceFence}' as saved_fence,
							o.payload->'sourceSnapshot' as isolated_source
						from platform.outbox_items o where o.scope_type = 'conversation'
							and o.operation = 'conversation.sandbox.reconcile.v1'
							and not exists(select 1 from permanently_reclaimed p where p.conversation_id = o.scope_id)
					), policies as (
						select a.sandbox_id as id, a.xmin::text as version,
							a.resource_policy as policy,
							a.resource_fence > 0 as bound,
							true as allocation, false as intent, null::text as claim_item
						from platform.session_sandbox_allocations a
						where not exists(select 1 from permanently_reclaimed p where p.conversation_id = a.conversation_id)
						union all
						select o.id, o.version || ':' || coalesce(a.xmin::text, ''),
							coalesce(o.saved_policy, a.resource_policy) as policy,
							coalesce(a.resource_fence > 0 and a.session_generation::text = o.generation
								and (o.saved_policy is null or coalesce(o.saved_fence, o.preparation_fence) = a.resource_fence::text), false),
							true, o.intent, null
						from current_intents o
						left join platform.session_sandbox_allocations a on a.conversation_id = o.scope_id
						where o.intent or o.saved_policy is not null
						union all
						select o.id, o.version || ':' || coalesce(a.xmin::text, ''),
							o.isolated_source->'policy',
							coalesce(
								o.isolated_source#>>'{sandbox,sandboxId}' = a.sandbox_id and
								o.isolated_source#>>'{sandbox,sessionId}' = a.conversation_id and
								(case when o.isolated_source#>>'{sandbox,generation}' ~ '^[1-9][0-9]{0,15}$'
									then (o.isolated_source#>>'{sandbox,generation}')::numeric end) < a.session_generation and
								(case when o.isolated_source->>'resourceFence' ~ '^[1-9][0-9]{0,15}$'
									then (o.isolated_source->>'resourceFence')::numeric end) < a.resource_fence, false
							),
							true, false, null
						from current_intents o
						left join platform.session_sandbox_allocations a
							on a.conversation_id = o.scope_id
						where o.isolated_source is not null
						union all
						select r.sandbox_id, r.xmin::text, r.profile->'policy',
							r.delivery_fence > 0, false, true, null
						from platform.session_sandbox_reserves r
						where r.namespace = 'agent-infra' and r.retired_at is null
							and (r.status <> 'claimed' or not exists(
								select 1 from platform.session_sandbox_allocations a
								where a.sandbox_id = r.sandbox_id and a.conversation_id = r.session_id))
						union all
						select o.id, o.version || ':' || a.xmin::text, a.resource_policy,
							a.resource_fence > 0, false, true, o.id
						from current_intents o join platform.session_sandbox_allocations a
							on a.conversation_id = o.scope_id and a.session_generation::text = o.generation
						where o.status = 'processing' and o.delivery_fence > 0 and o.lease_owner is not null
							and o.lease_expires_at > transaction_timestamp() and a.desired_state = 'running'
					)
					select id, version,
						case when jsonb_typeof(policy->'namespace') = 'string'
							then policy->>'namespace' end as namespace,
						policy->>'resourceConfigurationHash' as resource_hash,
						policy->>'imageDigest' as image_digest,
						(bound and jsonb_typeof(policy->'configurationRevision') = 'number'
							and jsonb_typeof(policy->'workloadRevision') = 'number'
							and jsonb_typeof(policy->'managementFence') = 'number') is true as bound,
						allocation, intent, claim_item
					from policies
					where (
						jsonb_typeof(policy->'namespace') is distinct from 'string'
						or policy->>'namespace' = 'agent-infra'
						or policy->>'namespace' !~ '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'
					) and (
						(policy->>'resourceConfigurationHash' ~ '^[a-f0-9]{64}$') is not true
						or policy->>'resourceConfigurationHash' = any(${bindings.map((entry) => entry.resourceConfigurationHash)}::text[])
					) and (
						(policy->>'imageDigest' ~ '^sha256:[a-f0-9]{64}$') is not true
						or policy->>'imageDigest' = any(${bindings.map((entry) => entry.imageDigest)}::text[])
					)
					order by id, version, intent
					limit 10001`;
					if (!snapshot) throw new Error("RECOVERY_SNAPSHOT_UNAVAILABLE");
					const complete = facts.length <= 10000;
					const confirmedClaims = new Set<string>();
					const retainedCapacity = (writers.retainedCapacity ?? []).filter(
						(capacity) =>
							bindings.some((binding) =>
								sameSessionRecoveryBindingV1(capacity, binding),
							),
					);
					const candidates = facts.filter(
						(fact) =>
							fact.claim_item &&
							fact.bound &&
							fact.namespace === "agent-infra" &&
							retainedCapacity.some(
								(capacity) =>
									capacity.resourceConfigurationHash === fact.resource_hash &&
									capacity.imageDigest === fact.image_digest,
							),
					);
					for (const {
						claim_item,
						resource_hash,
						image_digest,
					} of candidates.slice(0, 48)) {
						signal?.throwIfAborted();
						if (!claim_item || !resource_hash) continue;
						const current = await readSessionSandboxPreparationClaimV1(
							tx,
							claim_item,
							{
								namespace: "agent-infra",
								resourceConfigurationHash: "",
								retainedCapacityCurrent: (hash, verified) =>
									retainedCapacity.some(
										(capacity) =>
											capacity.resourceConfigurationHash === hash &&
											hash === resource_hash &&
											capacity.imageDigest === verified.imageDigest &&
											image_digest === verified.imageDigest &&
											capacity.resourceProfileRef ===
												verified.resourceProfileRef &&
											capacity.verifiedResourceHashes.includes(
												verified.resourceConfigurationHash,
											) &&
											capacity.maximumConcurrentExecutions >=
												verified.maximumConcurrentExecutions,
									),
							},
							directory,
						);
						if (current) confirmedClaims.add(claim_item);
					}
					const projections = bindings.map((binding) =>
						project(
							binding,
							facts,
							installation,
							writers,
							complete,
							confirmedClaims,
						),
					);
					return {
						observedAt: snapshot.observed_at.toISOString(),
						observationSha256: createHash("sha256")
							.update(JSON.stringify([complete, projections]))
							.digest("hex"),
						bindings: projections.map(({ result }) => result),
					};
				},
			);
		},
		close: () => client.end({ timeout: 5 }),
	};
}
