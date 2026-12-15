import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	type SessionRecoveryBindingV1,
	type SessionRecoveryConclusionV1,
	type SessionRecoveryInstallationV1,
	type SessionRecoveryRetainedCapacityV1,
	sameSessionRecoveryBindingV1,
} from "@agent-infra/contracts/pilot";
import { validateRuntimeModelProjectionV4 } from "@agent-infra/model-catalog";
import {
	sessionRecoveryClaimSha256V1,
	sessionSandboxReserveDigestV1,
	type TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import type postgres from "./observed-postgres.js";
import {
	readSessionRecoveryWriterObservationsV1,
	waitForRecoveryOperationV1,
} from "./session-recovery-writer-observations.js";
import { readSessionSandboxPreparationClaimV1 } from "./session-sandbox-reconciliation.js";
import { readRecoveryReserveWriterV1 } from "./session-sandbox-reserves.js";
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
	pods: readonly {
		component: "platform-api" | "platform-worker";
		sha256: string;
		podUid: string;
		configurationSha256: string;
		admissions: readonly SessionRecoveryBindingV1[];
		possibleAdmissions?: readonly SessionRecoveryBindingV1[];
		reserveAdmissions?: readonly SessionRecoveryBindingV1[];
		reserveConfigurationSha256?: string;
		retainedCapacity?: readonly SessionRecoveryRetainedCapacityV1[];
	}[];
	future: readonly {
		component: "platform-api" | "platform-worker";
		sha256: string;
	}[];
	fenced: readonly SessionRecoveryBindingV1[];
};

type VerifiedWriters = {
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
	claim_item: string | null;
	claim_state: "due" | "owned" | "new" | null;
	claim_owner: string | null;
};

function project(
	binding: SessionRecoveryBindingV1,
	facts: PolicyFact[],
	installation: SessionRecoveryInstallationV1,
	writers: VerifiedWriters,
	complete: boolean,
	confirmedClaims: ReadonlyMap<string, unknown>,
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
					knownSource &&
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
		if (
			matched &&
			fact.claim_item &&
			confirmedClaims.has(`${fact.resource_hash}:${fact.claim_item}`)
		)
			writer = "present";
		else if (writer !== "present" && (fact.intent || fact.allocation))
			writer = "unknown";
	}
	return { result: { ...binding, allocation, writer }, seen };
}

/** Keep postgres fragments lazy and stop awaiting at the request deadline. */
function boundedRecoverySnapshot(
	transaction: postgres.TransactionSql,
	signal: AbortSignal,
) {
	type Query = PromiseLike<unknown> & { cancel(): unknown };
	const bind = (query: Query) => {
		const original = query.then.bind(query);
		// biome-ignore lint/suspicious/noThenProperty: a postgres tagged query must remain a native lazy fragment.
		Object.defineProperty(query, "then", {
			configurable: true,
			value(
				complete?: (value: unknown) => unknown,
				fail?: (reason: unknown) => unknown,
			) {
				if (signal.aborted)
					return Promise.reject(signal.reason).then(complete, fail);
				const work = new Promise(
					(resolve, reject) => void original(resolve, reject),
				);
				return waitForRecoveryOperationV1(work, signal).then(complete, fail);
			},
		});
		return query;
	};
	return new Proxy(transaction, {
		apply(target, receiver, args) {
			const value = Reflect.apply(target, receiver, args);
			return typeof value?.cancel === "function" ? bind(value) : value;
		},
		get(target, property, receiver) {
			if (property === "unsafe")
				return (...args: Parameters<postgres.TransactionSql["unsafe"]>) =>
					bind(target.unsafe(...args));
			return Reflect.get(target, property, receiver);
		},
	});
}

/** Read only the persisted policy fields and reconciliation fences used by this projection. */
export function createPostgresSessionComputeRecoveryReaderV1(
	client: postgres.Sql,
	directory?: TaskUserDirectoryV1,
	workspaceCheckpointProfile?: import("@agent-infra/contracts/files").WorkspaceCheckpointPodProfileV1,
) {
	return {
		async read(
			bindings: SessionRecoveryBindingV1[],
			installation: SessionRecoveryInstallationV1,
			writers: WriterReadback,
			callerSignal?: AbortSignal,
		) {
			if (client.options.host.length !== 1)
				throw new Error("RECOVERY_WRITER_DATABASE_UNCERTAIN");
			const timeout = AbortSignal.timeout(8_000);
			const signal = callerSignal
				? AbortSignal.any([callerSignal, timeout])
				: timeout;
			const run = <T>(work: PromiseLike<T>) =>
				waitForRecoveryOperationV1(work, signal);
			const uids = writers.pods.map(({ podUid }) => podUid);
			const matchWriters = (
				observations: Awaited<
					ReturnType<typeof readSessionRecoveryWriterObservationsV1>
				>,
			) =>
				observations.flatMap((observation) => {
					const config = writers.pods.find(
						(pod) => pod.podUid === observation.podUid,
					);
					return config &&
						config.component === observation.component &&
						config.configurationSha256 === observation.configurationSha256
						? [{ ...observation, config }]
						: [];
				});
			let cutoff: string | undefined;
			if (uids.length) {
				const [start] = await run(
					client<{ at: string }[]>`select clock_timestamp()::text as at`,
				);
				cutoff = start?.at;
				if (cutoff) {
					const deadline = performance.now() + 3_250;
					// Publication creates rows after this request. Waiting must happen
					// outside the final snapshot to observe later commits.
					for (;;) {
						signal?.throwIfAborted();
						const observedAfter = cutoff;
						const rows = await run(
							client.begin("read only", async (tx) => {
								signal.throwIfAborted();
								await tx`set local statement_timeout = '2000ms'`;
								return readSessionRecoveryWriterObservationsV1(
									tx,
									uids,
									observedAfter,
									signal,
								);
							}),
						);
						if (
							matchWriters(rows).length === uids.length ||
							performance.now() >= deadline
						)
							break;
						await delay(125, undefined, { signal });
					}
				}
			}
			return run(
				client.begin(
					"isolation level repeatable read read only",
					async (transaction) => {
						signal.throwIfAborted();
						const tx = boundedRecoverySnapshot(transaction, signal);
						await run(tx`set local statement_timeout = '2000ms'`);
						const [snapshot] = await run(tx<{ observed_at: Date }[]>`
					select date_trunc('milliseconds', transaction_timestamp()) +
						(transaction_timestamp() > date_trunc('milliseconds', transaction_timestamp()))::int *
						interval '1 millisecond' as observed_at`);
						const active = cutoff
							? matchWriters(
									await readSessionRecoveryWriterObservationsV1(
										tx,
										uids,
										cutoff,
										signal,
									),
								)
							: [];
						const activeAdmissions: SessionRecoveryBindingV1[] = [];
						const reserveEvidence: unknown[] = [];
						for (const {
							config,
							podUid,
							component,
							accepting,
							leaseOwner,
							reserveState,
						} of active) {
							if (!config.reserveConfigurationSha256) continue;
							if (component === "platform-worker" && !reserveState) continue;
							for (const binding of config.reserveAdmissions ?? []) {
								const credible = await run(
									readRecoveryReserveWriterV1(tx, {
										namespace: "agent-infra",
										configurationSha256: config.reserveConfigurationSha256,
										resourceHash: binding.resourceConfigurationHash,
										imageDigest: binding.imageDigest,
										accepting:
											component === "platform-api"
												? accepting
												: reserveState?.accepting === true,
										heldClaimSha256: reserveState?.heldClaimSha256,
										createAttemptSha256: reserveState?.createAttemptSha256,
										independentCodexExecutor:
											reserveState?.independentCodexExecutor,
										workload: reserveState?.workload,
										templateBindingSha256s:
											reserveState?.templateBindingSha256s,
										leaseOwner,
										workspaceCheckpointProfile,
										directory: directory && {
											resolveUser: (...args) =>
												run(directory.resolveUser(...args)),
										},
									}),
								);
								if (credible) {
									reserveEvidence.push({ podUid, ...credible });
									activeAdmissions.push(binding);
								}
							}
						}
						const facts = await run(tx<PolicyFact[]>`
					with new_cold as (
						select a.conversation_id, a.agent_id, o.id, o.status, o.available_at
						from platform.session_sandbox_allocations a join platform.outbox_items o
							on o.scope_type = 'conversation' and o.scope_id = a.conversation_id
							and o.operation = 'conversation.sandbox.reconcile.v1'
							and o.id = 'conversation:sandbox:' || a.conversation_id || ':1'
						where a.session_generation = 1 and a.resource_fence = 0
							and a.status = 'allocated' and a.desired_state = 'running'
							and a.resource_policy is null and a.resource_observation is null
							and a.admission_profile_digest is null
							and o.status in ('pending','retry_scheduled') and o.delivery_fence = 0 and o.attempt_count = 0
							and o.payload = jsonb_build_object('schemaVersion', 1, 'conversationId', a.conversation_id, 'sessionGeneration', 1)
							and not exists(select 1 from platform.outbox_items other
								where other.scope_type = 'conversation' and other.scope_id = a.conversation_id
									and other.operation = 'conversation.sandbox.reconcile.v1' and other.id <> o.id)
					), permanently_reclaimed as (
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
						select o.scope_id, o.id, concat_ws(':', o.status, o.delivery_fence) as version,
							o.status, o.lease_owner, o.lease_expires_at, o.delivery_fence,
							((o.status in ('pending','retry_scheduled') and o.available_at <= transaction_timestamp()) or
								(o.status = 'processing' and o.lease_expires_at <= transaction_timestamp())) is true as due,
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
							and not exists(select 1 from new_cold n where n.conversation_id = o.scope_id)
					), policies as (
						select n.id, n.status::text as version,
							jsonb_build_object(
								'namespace', 'agent-infra',
								'resourceConfigurationHash', target.resource_hash,
								'imageDigest', target.image_digest) as policy,
							false as bound, false as allocation, false as intent, n.id as claim_item,
							'new'::text as claim_state, null::text as claim_owner
						from new_cold n join platform.workload_reconciliations w on w.agent_id = n.agent_id
						join (select distinct resource_hash, image_digest from unnest(
							${bindings.map((entry) => entry.resourceConfigurationHash)}::text[],
							${bindings.map((entry) => entry.imageDigest)}::text[]
						) as requested(resource_hash, image_digest)) target
							on target.image_digest = w.state#>>'{verified,executionCapacity,imageDigest}'
						where n.available_at <= transaction_timestamp()
						union all
						select a.sandbox_id as id, concat_ws(':', a.status, a.desired_state, a.session_generation, a.resource_fence) as version,
							a.resource_policy as policy,
							a.resource_fence > 0 as bound,
							true as allocation, false as intent, null::text as claim_item,
							null::text as claim_state, null::text as claim_owner
						from platform.session_sandbox_allocations a
						where not exists(select 1 from permanently_reclaimed p where p.conversation_id = a.conversation_id)
							and not exists(select 1 from new_cold n where n.conversation_id = a.conversation_id)
						union all
						select o.id, concat_ws(':', o.version, a.status, a.desired_state, a.session_generation, a.resource_fence),
							coalesce(o.saved_policy, a.resource_policy) as policy,
							coalesce(a.resource_fence > 0 and a.session_generation::text = o.generation
								and (o.saved_policy is null or coalesce(o.saved_fence, o.preparation_fence) = a.resource_fence::text), false),
							true, o.intent, null, null, null
						from current_intents o
						left join platform.session_sandbox_allocations a on a.conversation_id = o.scope_id
						where o.intent or o.saved_policy is not null
						union all
						select o.id, concat_ws(':', o.version, a.status, a.desired_state, a.session_generation, a.resource_fence),
							o.isolated_source->'policy',
							coalesce(
								o.isolated_source#>>'{sandbox,sandboxId}' = a.sandbox_id and
								o.isolated_source#>>'{sandbox,sessionId}' = a.conversation_id and
								(case when o.isolated_source#>>'{sandbox,generation}' ~ '^[1-9][0-9]{0,15}$'
									then (o.isolated_source#>>'{sandbox,generation}')::numeric end) < a.session_generation and
								(case when o.isolated_source->>'resourceFence' ~ '^[1-9][0-9]{0,15}$'
									then (o.isolated_source->>'resourceFence')::numeric end) < a.resource_fence, false
							),
							true, false, null, null, null
						from current_intents o
						left join platform.session_sandbox_allocations a
							on a.conversation_id = o.scope_id
						where o.isolated_source is not null
						union all
						select r.sandbox_id, concat_ws(':', r.status, r.delivery_fence), r.profile->'policy',
							r.delivery_fence > 0, false, true, null, null, null
						from platform.session_sandbox_reserves r
						where r.namespace = 'agent-infra' and r.retired_at is null
							and (r.status <> 'claimed' or not exists(
								select 1 from platform.session_sandbox_allocations a
								where a.sandbox_id = r.sandbox_id and a.conversation_id = r.session_id))
						union all
						select o.id, concat_ws(':', o.version, a.status, a.desired_state, a.session_generation, a.resource_fence),
							case when a.desired_state = 'stopped' then coalesce(o.saved_policy, a.resource_policy)
								else a.resource_policy end,
							a.resource_fence > 0, false, true, o.id, case when o.due then 'due' else 'owned' end,
							case when not o.due then o.lease_owner end
						from current_intents o join platform.session_sandbox_allocations a
							on a.conversation_id = o.scope_id and a.session_generation::text = o.generation
						where o.due or (o.status = 'processing' and o.delivery_fence > 0 and o.lease_owner is not null
							and o.lease_expires_at > transaction_timestamp() and a.desired_state = 'running')
					)
					select id, version,
						case when jsonb_typeof(policy->'namespace') = 'string'
							then policy->>'namespace' end as namespace,
						policy->>'resourceConfigurationHash' as resource_hash,
						policy->>'imageDigest' as image_digest,
						(bound and jsonb_typeof(policy->'configurationRevision') = 'number'
							and jsonb_typeof(policy->'workloadRevision') = 'number'
							and jsonb_typeof(policy->'managementFence') = 'number') is true as bound,
						allocation, intent, claim_item, claim_state, claim_owner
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
					order by id, version, intent, claim_item, allocation, namespace, resource_hash, image_digest
					limit 10001`);
						if (!snapshot) throw new Error("RECOVERY_SNAPSHOT_UNAVAILABLE");
						const complete = facts.length <= 10000;
						const confirmedClaims = new Map<string, unknown>();
						const workers = active.filter(
							({ component, accepting, continuing }) =>
								component === "platform-worker" && (accepting || continuing),
						);
						const candidates = facts.filter(
							(fact) =>
								fact.claim_item &&
								(fact.bound || fact.claim_state === "new") &&
								fact.namespace === "agent-infra",
						);
						for (const fact of candidates.slice(0, 48)) {
							signal?.throwIfAborted();
							if (!fact.claim_item || !fact.resource_hash) continue;
							const cold = fact.claim_state === "new";
							for (const worker of workers) {
								const selected = (
									worker.config.possibleAdmissions ?? worker.config.admissions
								).filter(
									(binding) =>
										binding.resourceConfigurationHash === fact.resource_hash &&
										binding.imageDigest === fact.image_digest,
								);
								const selector =
									(fact.claim_state === "due" || cold) && worker.accepting
										? { mode: "due" as const }
										: fact.claim_state === "owned" &&
												worker.continuing &&
												fact.claim_owner &&
												fact.claim_owner === worker.leaseOwner
											? { mode: "owned" as const, leaseOwner: fact.claim_owner }
											: undefined;
								const retained =
									worker.config.retainedCapacity?.filter(
										(capacity) =>
											capacity.resourceConfigurationHash ===
												fact.resource_hash &&
											capacity.imageDigest === fact.image_digest,
									) ?? [];
								if (
									!selector ||
									(cold
										? selected.length === 0 || !worker.conversationAdmissions
										: retained.length === 0)
								)
									continue;
								const current = await readSessionSandboxPreparationClaimV1(
									tx,
									fact.claim_item,
									{
										namespace: "agent-infra",
										resourceConfigurationHash: "",
										selectCapacityResourceHash: (state) => {
											const proof = worker.conversationAdmissions;
											const verified = state.verified;
											const capacity = verified?.executionCapacity;
											if (
												!cold ||
												!proof ||
												!verified ||
												!capacity ||
												verified.configuration.source.kind !== "standard"
											)
												return undefined;
											try {
												const model = validateRuntimeModelProjectionV4(
													verified.modelProjection,
													verified.configuration,
												);
												const catalog =
													proof.scoped[
														sessionSandboxReserveDigestV1(state.agentId)
													] ?? proof.defaults;
												const target = fact.resource_hash;
												if (!target) return undefined;
												const admission =
													target === capacity.resourceConfigurationHash
														? [capacity, model.standardTemplateBinding]
														: [capacity, model.standardTemplateBinding, target];
												return catalog.includes(
													sessionSandboxReserveDigestV1(admission),
												)
													? target
													: undefined;
											} catch {
												return undefined;
											}
										},
										retainedCapacityCurrent: (hash, verified) =>
											retained.some(
												(capacity) =>
													capacity.resourceConfigurationHash === hash &&
													capacity.imageDigest === verified.imageDigest &&
													capacity.resourceProfileRef ===
														verified.resourceProfileRef &&
													capacity.verifiedResourceHashes.includes(
														verified.resourceConfigurationHash,
													) &&
													capacity.maximumConcurrentExecutions >=
														verified.maximumConcurrentExecutions,
											),
									},
									directory && {
										resolveUser: (...args) =>
											run(directory.resolveUser(...args)),
									},
									selector,
								);
								if (
									current &&
									(selector.mode === "due" ||
										worker.conversationClaims?.includes(
											sessionRecoveryClaimSha256V1(
												fact.claim_item,
												current.deliveryFence,
											),
										)) &&
									current.policy.resourceConfigurationHash ===
										fact.resource_hash &&
									current.policy.imageDigest === fact.image_digest
								) {
									if (cold) activeAdmissions.push(...selected);
									confirmedClaims.set(
										`${fact.resource_hash}:${fact.claim_item}`,
										[
											selector.mode,
											worker.processId,
											worker.storeId,
											current.resourceFence,
											current.deliveryFence,
											current.policy.configurationRevision,
											current.policy.workloadRevision,
											current.policy.managementFence,
										],
									);
									break;
								}
							}
						}
						const confirmedWriters: VerifiedWriters = {
							admissions: activeAdmissions,
							fenced:
								active.length === uids.length &&
								active.every(
									(observer) => observer.accepting || observer.continuing,
								) &&
								writers.future.every((expected) =>
									active.some(
										({ config }) =>
											config.component === expected.component &&
											config.sha256 === expected.sha256,
									),
								)
									? writers.fenced
									: [],
						};
						const projections = bindings.map((binding) =>
							project(
								binding,
								facts,
								installation,
								confirmedWriters,
								complete,
								confirmedClaims,
							),
						);
						return {
							observedAt: snapshot.observed_at.toISOString(),
							...(active.length > 0 && {
								writerObservedFrom: new Date(
									Math.min(...active.map(({ p1At }) => p1At.getTime())),
								).toISOString(),
								writerObservedThrough: new Date(
									Math.max(...active.map(({ p2At }) => p2At.getTime())),
								).toISOString(),
							}),
							observationSha256: createHash("sha256")
								.update(
									JSON.stringify([
										complete,
										projections,
										[...confirmedClaims],
										reserveEvidence,
										active.map(
											({
												p1At: _p1,
												p2At: _p2,
												config: _config,
												reserveState: _reserveState,
												conversationClaims: _claims,
												conversationAdmissions: _admissions,
												...stable
											}) => ({
												...stable,
												// Matched held claims are already in the binding-specific evidence.
												continuing: stable.accepting
													? undefined
													: stable.continuing,
											}),
										),
									]),
								)
								.digest("hex"),
							bindings: projections.map(({ result }) => result),
						};
					},
				),
			);
		},
	};
}
