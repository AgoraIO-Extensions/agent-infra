import { createHash } from "node:crypto";
import {
	type SessionRecoveryBindingV1,
	type SessionRecoveryConclusionV1,
	type SessionRecoveryInstallationV1,
	sameSessionRecoveryBindingV1,
} from "@agent-infra/contracts/pilot";
import postgres from "./observed-postgres.js";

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
	live_claim: boolean;
};

function project(
	binding: SessionRecoveryBindingV1,
	facts: PolicyFact[],
	installation: SessionRecoveryInstallationV1,
	writers: WriterReadback,
	complete: boolean,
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
		if (matched && fact.live_claim) writer = "present";
		else if (writer !== "present" && (fact.intent || fact.allocation))
			writer = "unknown";
	}
	return { result: { ...binding, allocation, writer }, seen };
}

/** Read only the persisted policy fields and reconciliation fences used by this projection. */
export function createPostgresSessionComputeRecoveryReaderV1(
	databaseUrl: string,
) {
	const client = postgres(databaseUrl, { max: 2, connect_timeout: 5 });
	return {
		async read(
			bindings: SessionRecoveryBindingV1[],
			installation: SessionRecoveryInstallationV1,
			writers: WriterReadback,
		) {
			return client.begin(
				"isolation level repeatable read read only",
				async (tx) => {
					await tx`set local statement_timeout = '5000ms'`;
					const [snapshot] = await tx<{ observed_at: Date }[]>`
					select transaction_timestamp() as observed_at`;
					const facts = await tx<PolicyFact[]>`
					with current_intents as (
						select o.scope_id, o.id, o.xmin::text as version,
							o.payload#>'{lifecycle,source,policy}' as saved_policy,
							o.status in ('pending', 'retry_scheduled', 'processing') and
								(o.payload#>>'{lifecycle,authority,targetDesiredState}' is distinct from 'stopped'
									or o.payload#>>'{lifecycle,resumeRequested}' = 'true') is true as intent,
							o.status = 'processing' and o.lease_owner is not null
								and o.lease_expires_at > transaction_timestamp()
								and o.delivery_fence > 0
							and o.payload->>'schemaVersion' = '1'
							and o.payload->>'conversationId' = o.scope_id as live_claim,
							o.payload->>'sessionGeneration' as generation,
							o.payload#>>'{lifecycle,preparation,resourceFence}' as preparation_fence,
							o.payload#>>'{lifecycle,source,resourceFence}' as saved_fence,
							o.payload->'sourceSnapshot' as isolated_source
						from platform.outbox_items o where o.scope_type = 'conversation'
							and o.operation = 'conversation.sandbox.reconcile.v1'
					), policies as (
						select a.sandbox_id as id, a.xmin::text as version,
							a.resource_policy as policy,
							a.resource_fence > 0 as bound,
							true as allocation, false as intent, false as live_claim
						from platform.session_sandbox_allocations a
						union all
						select o.id, o.version || ':' || coalesce(a.xmin::text, ''),
							coalesce(o.saved_policy, a.resource_policy) as policy,
							coalesce(a.resource_fence > 0 and a.session_generation::text = o.generation
								and (o.saved_policy is null or coalesce(o.saved_fence, o.preparation_fence) = a.resource_fence::text), false),
							true, o.intent,
							coalesce(o.intent and o.live_claim and a.resource_fence > 0
								and a.session_generation::text = o.generation
								and (o.preparation_fence is null or o.preparation_fence = a.resource_fence::text), false)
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
							true, false, false
						from current_intents o
						left join platform.session_sandbox_allocations a
							on a.conversation_id = o.scope_id
						where o.isolated_source is not null
						union all
						select r.sandbox_id, r.xmin::text, r.profile->'policy',
							r.delivery_fence > 0, false, true,
							r.lease_owner is not null and coalesce(r.lease_expires_at > transaction_timestamp(), false)
								and r.delivery_fence > 0 and r.status in ('preparing', 'unknown')
						from platform.session_sandbox_reserves r
						where r.namespace = 'agent-infra' and r.retired_at is null
							and r.expires_at > transaction_timestamp()
							and r.status in ('preparing', 'unknown', 'ready')
					)
					select id, version,
						case when jsonb_typeof(policy->'namespace') = 'string'
							then policy->>'namespace' end as namespace,
						policy->>'resourceConfigurationHash' as resource_hash,
						policy->>'imageDigest' as image_digest,
						(bound and jsonb_typeof(policy->'configurationRevision') = 'number'
							and jsonb_typeof(policy->'workloadRevision') = 'number'
							and jsonb_typeof(policy->'managementFence') = 'number') is true as bound,
						allocation, intent, live_claim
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
					order by id, version, intent, live_claim
					limit 10001`;
					if (!snapshot) throw new Error("RECOVERY_SNAPSHOT_UNAVAILABLE");
					const complete = facts.length <= 10000;
					const projections = bindings.map((binding) =>
						project(binding, facts, installation, writers, complete),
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
