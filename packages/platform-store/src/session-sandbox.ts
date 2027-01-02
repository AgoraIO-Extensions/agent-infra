import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import {
	ExecutorInstanceStateV2Schema,
	type PaseoStdioCandidateIdentityV1,
	PaseoStdioCandidateIdentityV1Schema,
} from "@agent-infra/contracts/runtime";
import { AgentWorkloadDesiredV1Schema } from "@agent-infra/contracts/workload";
import {
	type CodexWorkspaceSummaryReleaseV1,
	type PaseoStdioCandidateBindingV1,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import {
	isSessionSandboxObservationValidV1,
	isSessionSandboxReadyV1,
	parseSessionSandboxBindingV1,
	type SessionSandboxBindingV1,
	type SessionSandboxLifecycleV1,
	type SessionSandboxPolicyV1,
	type SessionSandboxRuntimeStateV1,
	type WorkloadExecutionCapacityV1,
	type WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import type { Transaction } from "./conversation-execution-common.js";
import postgres from "./observed-postgres.js";
import {
	paseoStdioSessionBindingMatchesV1,
	readPaseoStdioSessionBindingV1,
} from "./preview-candidate-admission.js";
import { noteSessionRecoveryWriteV1 } from "./session-recovery-write-transaction.js";
import { reserveSessionSandboxResumeBudgetV1 } from "./session-sandbox-reserves.js";
import {
	decodePersistedWorkloadStateV1,
	supportsMaintenanceConsumerV1,
} from "./workload-reconciliation.js";

/** Read-only history: missing allocation is not Runtime readiness or command authority.
 * Fixed aliases: c is Conversation; s is the allocation joined only by conversation_id.
 * A present but mismatched allocation must never fall through as legacy history.
 */
export const conversationSandboxReadBindingSql = `
 ((s.sandbox_id is null and not exists (
   select 1 from platform.conversation_audit_events allocation
   where allocation.conversation_id = c.id
     and allocation.action = 'conversation.sandbox.allocated'
 )) or (
   s.agent_id = c.agent_id and s.actor_id = c.actor_id
   and s.principal_type = c.principal_type and s.channel_id = c.channel_id
   and s.session_generation = c.session_generation
 ))
 and not exists (
   select 1 from platform.conversation_executions binding
   where binding.conversation_id = c.id
     and (binding.sandbox_id is distinct from s.sandbox_id
       or (binding.personal_runtime_target is not null and (
         c.principal_type <> 'user'
         or binding.personal_runtime_target->>'ownerId' is distinct from c.actor_id
       )))
 )
`;

export interface SessionSandboxWorkerPolicyV1 extends SessionSandboxPolicyV1 {
	/** The resource hash selected from current deployment approvals for a new allocation. */
	readonly selectCapacityResourceHash?: (
		state: WorkloadReconciliationStateV1,
		currentConfigurationRevision: number,
	) => string | undefined;
	/** Compatibility with the current Worker even after a capacity approval is withdrawn. */
	readonly sessionComputeCompatible?: (
		retained: string,
		verified: string,
	) => boolean;
	/** Checks the Worker deployment's approval and resource compatibility for retained compute. */
	readonly retainedCapacityCurrent?: (
		resourceConfigurationHash: string,
		verifiedCapacity: WorkloadExecutionCapacityV1,
	) => boolean;
}

export function isSessionSandboxCapacityCurrentV1(
	resourceConfigurationHash: string,
	verifiedCapacity: WorkloadExecutionCapacityV1,
	workerPolicy?: SessionSandboxWorkerPolicyV1,
): boolean {
	if (
		resourceConfigurationHash === verifiedCapacity.resourceConfigurationHash &&
		(!workerPolicy ||
			resourceConfigurationHash === workerPolicy.resourceConfigurationHash)
	)
		return true;
	return (
		workerPolicy?.retainedCapacityCurrent?.(
			resourceConfigurationHash,
			verifiedCapacity,
		) ?? false
	);
}

/**
 * Whether a prepared Sandbox policy still matches the Agent's current Runtime
 * revision, management fence and verified ready deployment. A Sandbox prepared
 * before a Runtime or Workload change is stale until upgraded; a configuration
 * revision that only changes channels keeps it current (ADR-0028). The policy's
 * `configurationRevision` field keeps its name and records the Runtime revision.
 */
export function isSessionSandboxPolicyCurrentV1(input: {
	readonly agentId: string;
	readonly policy: SessionSandboxRuntimeStateV1["policy"] | null;
	/** The Runtime revision of the Agent's current configuration revision row. */
	readonly runtimeRevision: number;
	readonly managementFence: number;
	readonly lifecycleRevision: number;
	readonly workloadState: unknown;
	readonly capacityCurrent?: (
		resourceConfigurationHash: string,
		verifiedCapacity: WorkloadExecutionCapacityV1,
	) => boolean;
}): boolean {
	const { policy } = input;
	if (!policy) return false;
	const decoded = decodePersistedWorkloadStateV1(
		input.workloadState,
		input.agentId,
	);
	if (!decoded || decoded.legacy || !decoded.state.verified) return false;
	const verified = decoded.state.verified;
	const capacity = verified.executionCapacity;
	if (!capacity) return false;
	const parsed = AgentWorkloadDesiredV1Schema.safeParse(verified.deployment);
	if (!parsed.success) return false;
	const deployment = parsed.data;
	return !(
		policy.configurationRevision !== input.runtimeRevision ||
		policy.managementFence !== input.managementFence ||
		// The policy binds the verified deployment's Workload revision (checked
		// below); the management lifecycle has its own source (#1480).
		decoded.state.sourceLifecycleRevision !== input.lifecycleRevision ||
		decoded.state.phase !== "ready" ||
		decoded.state.verifiedRevision === null ||
		decoded.state.sourceConfigurationRevision !==
			policy.configurationRevision ||
		verified.configuration.revision !== policy.configurationRevision ||
		deployment.agentId !== input.agentId ||
		deployment.configRevision !== policy.configurationRevision ||
		deployment.workloadRevision !== policy.workloadRevision ||
		deployment.imageDigest !== policy.imageDigest ||
		!(input.capacityCurrent ?? isSessionSandboxCapacityCurrentV1)(
			policy.resourceConfigurationHash,
			capacity,
		)
	);
}

/** The verified stdio overlay changes transport for new allocations of this same Runtime. */
export function isOrdinarySessionUnderStdioOverlay(
	state: WorkloadReconciliationStateV1,
	originalProjection: unknown,
): boolean {
	const verified = state.verified;
	if (!verified?.executionCapacity) return false;
	try {
		const ordinary = validateRuntimeModelProjectionV4(
			originalProjection,
			verified.configuration,
		).standardTemplateBinding;
		const selected = validateRuntimeModelProjectionV4(
			verified.modelProjection,
			verified.configuration,
		).standardTemplateBinding;
		return Boolean(
			selected.paseoStdioCandidate &&
				!ordinary.paseoStdioCandidate &&
				!ordinary.claudePaseoScope &&
				!(
					ordinary.driver === "claude" && ordinary.transport === "paseo-sdk-pod"
				) &&
				selected.driver === ordinary.driver &&
				selected.templateId === ordinary.templateId &&
				selected.imageDigest === ordinary.imageDigest,
		);
	} catch {
		return false;
	}
}

const runStatement = <T>(statement: Promise<T>) => statement;

/** Uses the caller's transaction. Dispatch callers hold the original outbox lease and Conversation lock. */
export async function readSessionSandboxRuntimeState(
	transaction: Transaction,
	sandbox: SessionSandboxBindingV1,
	workerPolicy: SessionSandboxWorkerPolicyV1,
	originalExecutionRecovery = false,
	run = runStatement,
): Promise<SessionSandboxRuntimeStateV1 | null> {
	const [row] = await run(transaction<
		{
			resource_fence: string;
			runtime_revision: number;
			management_fence: string;
			workload_revision: number;
			workload_state: unknown;
			application_id: string;
			management_revision: number;
			management_desired_state: string;
			desired_state: SessionSandboxRuntimeStateV1["desiredState"];
			status: SessionSandboxRuntimeStateV1["status"];
			resource_policy: SessionSandboxRuntimeStateV1["policy"];
			resource_observation: SessionSandboxRuntimeStateV1["observation"];
		}[]
	>`
		select s.resource_fence::text, s.desired_state, s.status, s.resource_policy, s.resource_observation,
			coalesce(cr.runtime_revision, a.current_configuration_revision) as runtime_revision,
			m.fence::text as management_fence, m.workload_revision, w.state as workload_state,
			m.id as application_id, m.management_revision, m.desired_state as management_desired_state
		from platform.session_sandbox_allocations s
		join platform.agents a on a.id = s.agent_id
		left join platform.agent_configuration_revisions cr
			on cr.agent_id = a.id and cr.revision = a.current_configuration_revision
		join platform.agent_applications m on m.agent_id = s.agent_id
		join platform.workload_reconciliations w on w.agent_id = s.agent_id
		where s.sandbox_id = ${sandbox.sandboxId} and s.conversation_id = ${sandbox.sessionId}
			and s.session_generation = ${sandbox.generation}
	`);
	if (!row) return null;
	const resourceFence = Number(row.resource_fence);
	const policy = row.resource_policy;
	// A management transition closes business readiness while the original
	// Execution may still require its signed stop/status route. Only persisted
	// preparation facts survive here; current configuration cannot recreate them.
	if (row.desired_state === "stopped") {
		const intents = await run(transaction<
			{ payload: { lifecycle?: SessionSandboxLifecycleV1 } }[]
		>`
			select payload from platform.outbox_items where scope_type = 'conversation'
				and scope_id = ${sandbox.sessionId} and operation = 'conversation.sandbox.reconcile.v1'`);
		const lifecycle =
			intents.length === 1 ? intents[0]?.payload.lifecycle : null;
		const source = lifecycle?.source;
		const authority = lifecycle?.authority;
		const parsedSource = AgentWorkloadDesiredV1Schema.safeParse(
			source?.deployment,
		);
		if (
			lifecycle?.schemaVersion !== 1 ||
			!source?.policy ||
			!source.observation ||
			!authority ||
			lifecycle.stopReceipt ||
			lifecycle.preparation ||
			authority.kind !== "management" ||
			authority.applicationId !== row.application_id ||
			authority.managementRevision > Number(row.management_revision) ||
			authority.managementFence !== Number(row.management_fence) ||
			authority.workloadRevision !== Number(row.workload_revision) ||
			authority.targetDesiredState !== row.management_desired_state ||
			!isDeepStrictEqual(source.sandbox, sandbox) ||
			!Number.isSafeInteger(source.resourceFence) ||
			source.resourceFence < 1 ||
			!Number.isSafeInteger(resourceFence) ||
			source.resourceFence >= resourceFence ||
			source.policy.namespace !== workerPolicy.namespace ||
			(!isDeepStrictEqual(source.policy, policy) &&
				!(lifecycle.stopReceipt && row.desired_state === "stopped")) ||
			!isDeepStrictEqual(source.observation, row.resource_observation) ||
			!isSessionSandboxObservationValidV1(
				{ sandbox, policy: source.policy, desiredState: "running" },
				{ ...source.observation, status: "ready" },
			) ||
			!parsedSource.success
		)
			return null;
		const deployment = parsedSource.data;
		if (
			deployment.agentId !== sandbox.agentId ||
			deployment.desiredState !== "running" ||
			deployment.runtimeManifest.interactionMode !== "platform-adapter" ||
			deployment.configRevision !== source.policy.configurationRevision ||
			deployment.workloadRevision !== source.policy.workloadRevision ||
			deployment.imageDigest !== source.policy.imageDigest
		)
			return null;
		return {
			sandbox,
			resourceFence,
			desiredState: row.desired_state,
			status: row.status === "unknown" ? "unknown" : "unavailable",
			policy,
			observation: row.resource_observation,
			controlSource: { ...source, deployment },
		};
	}
	if (
		!Number.isSafeInteger(resourceFence) ||
		resourceFence < 1 ||
		!policy ||
		policy.namespace !== workerPolicy.namespace
	)
		return null;
	const observation = row.resource_observation;
	const paseoStdioCandidate = await readPaseoStdioSessionBindingV1(
		transaction,
		sandbox.sessionId,
		sandbox.agentId,
		run,
	);
	let retainedPaseoSource: SessionSandboxRuntimeStateV1["retainedPaseoSource"];
	let retainedOrdinaryBusiness = false;
	const capacityCurrent = (
		hash: string,
		capacity: WorkloadExecutionCapacityV1,
	) => isSessionSandboxCapacityCurrentV1(hash, capacity, workerPolicy);
	const currentPolicy = isSessionSandboxPolicyCurrentV1({
		agentId: sandbox.agentId,
		policy,
		runtimeRevision: Number(row.runtime_revision),
		managementFence: Number(row.management_fence),
		lifecycleRevision: Number(row.workload_revision),
		workloadState: row.workload_state,
		capacityCurrent: (hash, capacity) =>
			(originalExecutionRecovery &&
				workerPolicy.sessionComputeCompatible?.(
					hash,
					capacity.resourceConfigurationHash,
				)) ||
			capacityCurrent(hash, capacity),
	});
	if (
		/^agent-infra-preview-p[2-5]$/u.test(policy.namespace) &&
		row.status === "ready" &&
		observation?.status === "ready"
	) {
		const preparations = await run(transaction<
			{ deployment: unknown; model_projection: unknown }[]
		>`
			select payload->'deployment' as deployment, payload->'modelProjection' as model_projection
			from platform.outbox_items where scope_type = 'conversation' and scope_id = ${sandbox.sessionId}
				and operation = 'conversation.sandbox.reconcile.v1'
				and payload->>'sessionGeneration' = ${String(sandbox.generation)}
				and payload #>> '{modelProjection,schemaVersion}' = '4'
			limit 2`);
		const prepared = preparations.length === 1 ? preparations[0] : undefined;
		const original = AgentWorkloadDesiredV1Schema.safeParse(
			prepared?.deployment,
		);
		if (
			original.success &&
			original.data.agentId === sandbox.agentId &&
			original.data.imageDigest === policy.imageDigest &&
			original.data.configRevision === policy.configurationRevision &&
			original.data.workloadRevision === policy.workloadRevision &&
			original.data.desiredState === "running" &&
			original.data.runtimeManifest.interactionMode === "platform-adapter" &&
			paseoStdioSessionBindingMatchesV1(
				paseoStdioCandidate,
				prepared?.model_projection,
			)
		) {
			// Scoped executions can retain the original route for recovery. A
			// ready ordinary Session may keep serving business across a candidate
			// rollout only under the same Runtime revision and management fence.
			let retain = false;
			try {
				const projection = validateRuntimeModelProjectionV4(
					prepared?.model_projection,
				);
				const binding = projection.standardTemplateBinding;
				if (
					projection.agentId !== sandbox.agentId ||
					projection.configurationRevision !== policy.configurationRevision ||
					binding.imageDigest !== policy.imageDigest
				)
					return null;
				if (
					binding.paseoStdioCandidate ||
					binding.claudePaseoScope ||
					(binding.driver === "claude" && binding.transport === "paseo-sdk-pod")
				) {
					retain = originalExecutionRecovery;
				} else {
					const decoded = decodePersistedWorkloadStateV1(
						row.workload_state,
						sandbox.agentId,
					);
					const verified =
						decoded && !decoded.legacy ? decoded.state.verified : null;
					retainedOrdinaryBusiness = Boolean(
						decoded &&
							!decoded.legacy &&
							decoded.state.phase === "ready" &&
							decoded.state.verifiedRevision !== null &&
							decoded.state.sourceConfigurationRevision ===
								policy.configurationRevision &&
							decoded.state.sourceLifecycleRevision ===
								Number(row.workload_revision) &&
							verified?.executionCapacity &&
							isOrdinarySessionUnderStdioOverlay(decoded.state, projection) &&
							policy.configurationRevision === Number(row.runtime_revision) &&
							policy.managementFence === Number(row.management_fence) &&
							row.management_desired_state === "running" &&
							capacityCurrent(
								policy.resourceConfigurationHash,
								verified.executionCapacity,
							),
					);
					retain =
						retainedOrdinaryBusiness ||
						(originalExecutionRecovery && !currentPolicy);
				}
			} catch {
				// A missing or unreadable original projection cannot authorize the route.
			}
			if (retain)
				retainedPaseoSource = {
					sandbox,
					resourceFence,
					policy,
					observation,
					deployment: original.data,
					modelProjection: prepared?.model_projection,
				};
		}
	}
	// Read current facts without acquiring Agent locks after the Conversation mutex.
	// The allocation retains its verified resource policy when a deployment default changes.
	// This receipt never replaces the original prepareRuntimeDispatch authority recheck.
	if (!retainedPaseoSource && !currentPolicy) return null;
	if (
		row.status === "ready" &&
		(observation?.status !== "ready" ||
			!isSessionSandboxObservationValidV1(
				{ sandbox, policy, desiredState: row.desired_state },
				observation,
			))
	)
		return null;
	if (paseoStdioCandidate && !retainedPaseoSource) {
		const decoded = decodePersistedWorkloadStateV1(
			row.workload_state,
			sandbox.agentId,
		);
		if (
			!decoded ||
			decoded.legacy ||
			!paseoStdioSessionBindingMatchesV1(
				paseoStdioCandidate,
				decoded.state.verified?.modelProjection,
			)
		)
			return null;
	}
	const executorInstance = observation?.executorInstance
		? await readSessionExecutorInstanceStateV2(
				transaction,
				sandbox,
				resourceFence,
				policy.namespace,
				run,
			)
		: null;
	return {
		sandbox,
		resourceFence,
		desiredState: row.desired_state,
		status: row.status,
		policy,
		observation,
		...(executorInstance ? { executorInstance } : {}),
		...(retainedPaseoSource ? { retainedPaseoSource } : {}),
		...(retainedOrdinaryBusiness && {
			retainedOrdinaryBusiness: true as const,
		}),
		...(paseoStdioCandidate ? { paseoStdioCandidate } : {}),
	};
}

/**
 * Close the affected original Host set after the candidate signer has stopped.
 * The frozen Scope identifies the affected preparation. The Session's resource
 * policy carries its Runtime revision (ADR-0028).
 */
export async function readClaudePaseoWithdrawalSessionsV1(input: {
	databaseUrl: string;
	agentId: string;
	namespace: string;
	imageDigest: string;
	scope: { sha256: string; validUntil: number };
}) {
	const client = postgres(input.databaseUrl, { max: 1 });
	try {
		return await client.begin(
			"read only isolation level repeatable read",
			async (tx) => {
				const rows = await tx<
					{
						conversation_id: string;
						resource_hash: string | null;
						bindings: {
							driver: string | null;
							transport: string | null;
							scope: unknown;
						}[];
						registrations: { hostPodUid: string; sessionPodUid: string }[];
					}[]
				>`
				select a.conversation_id, a.resource_policy->>'resourceConfigurationHash' as resource_hash, coalesce(preparation.bindings, '[]'::jsonb) as bindings,
					coalesce(registration.pods, '[]'::jsonb) as registrations
				from platform.session_sandbox_allocations a
				left join lateral (
					select jsonb_agg(distinct jsonb_build_object(
						'driver', model#>>'{standardTemplateBinding,driver}',
						'transport', model#>>'{standardTemplateBinding,transport}',
						'scope', model#>'{standardTemplateBinding,claudePaseoScope}')) as bindings
					from (
						select coalesce(o.payload#>'{lifecycle,source,modelProjection}', o.payload->'modelProjection') as model
						from platform.outbox_items o
						where o.scope_type = 'conversation' and o.scope_id = a.conversation_id
						  and o.operation = 'conversation.sandbox.reconcile.v1'
						  and o.payload->>'sessionGeneration' = a.session_generation::text
					) original
				) preparation on true
				left join lateral (
					select jsonb_agg(distinct jsonb_build_object(
						'hostPodUid', e.managed_runtime_target #>> '{registration,podUid}',
						'sessionPodUid', e.managed_runtime_target->>'sessionPodUid')) as pods
					from platform.conversation_executions e
					where e.sandbox_id = a.sandbox_id and e.session_generation = a.session_generation
					  and e.managed_runtime_target is not null
				) registration on true
				where a.agent_id = ${input.agentId}
				  and (
				    (a.resource_policy->>'namespace' = ${input.namespace}
				       and a.resource_policy->>'imageDigest' = ${input.imageDigest})
				    or (a.resource_policy is null and registration.pods is not null)
				  )
				order by a.conversation_id`;
				const sessions = [];
				for (const row of rows) {
					const [binding] = row.bindings;
					if (row.bindings.length !== 1 || binding?.driver !== "claude") {
						if (row.registrations.length)
							throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
						continue;
					}
					if (binding.transport === null) continue;
					if (binding.transport !== "paseo-sdk-pod")
						throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					const scope = binding.scope as {
						sha256?: unknown;
						validUntil?: unknown;
					} | null;
					if (
						!scope ||
						typeof scope.sha256 !== "string" ||
						!/^[a-f0-9]{64}$/u.test(scope.sha256) ||
						typeof scope.validUntil !== "number" ||
						!Number.isSafeInteger(scope.validUntil) ||
						scope.validUntil < 1
					)
						throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					if (
						scope.sha256 !== input.scope.sha256 ||
						scope.validUntil !== input.scope.validUntil
					)
						continue;
					if (!row.resource_hash)
						throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					const sandbox = await readSessionSandboxBinding(
						tx,
						row.conversation_id,
					);
					const state =
						sandbox &&
						(await readSessionSandboxRuntimeState(
							tx,
							sandbox,
							{
								namespace: input.namespace,
								resourceConfigurationHash: row.resource_hash,
							},
							true,
						));
					const source = state?.retainedPaseoSource ?? state?.controlSource;
					const pods = source?.observation?.resources.filter(
						(resource) => resource.kind === "Pod",
					);
					if (
						!state ||
						!source ||
						!pods ||
						pods.length !== 1 ||
						!pods[0]?.uid ||
						row.registrations.length !== 1 ||
						!row.registrations[0]?.hostPodUid ||
						row.registrations[0].sessionPodUid !== pods[0].uid
					)
						throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					sessions.push({ state, registeredRuntime: row.registrations[0] });
				}
				return sessions;
			},
		);
	} finally {
		await client.end();
	}
}

/** Read the original closed cohort, including records retained for control. */
export async function readPaseoStdioWithdrawalSessionsV1(input: {
	readonly databaseUrl: string;
	readonly sourceCommit: string;
	readonly target: PaseoStdioCandidateBindingV1["target"];
	readonly scope: { readonly sha256: string; readonly validUntil: number };
}) {
	const { scope, target } = input;
	const namespace = `agent-infra-preview-${target.slot}`;
	const unavailable = () => new Error("PASEO_STDIO_WITHDRAWAL_UNAVAILABLE");
	const client = postgres(input.databaseUrl, { max: 1 });
	try {
		return await client.begin(
			"read only isolation level repeatable read",
			async (tx) => {
				const [configuration] = await tx`
				select 1 from platform.agent_configuration_revisions
				where agent_id = ${target.agentId} and revision = ${target.configurationRevision}
					and runtime_revision = ${target.runtimeRevision}
					and configuration #>> '{source,kind}' = 'standard'
					and configuration #>> '{source,templateId}' = ${target.templateId}
					and configuration #>> '{source,imageDigest}' = ${target.imageDigest}`;
				if (!configuration) throw unavailable();

				// A caller cannot turn a known scope into an empty cohort by supplying another Agent.
				const [mismatchedAgent] = await tx`
					select 1 from platform.conversations c
					where c.agent_id <> ${target.agentId} and (
						exists (select 1 from platform.conversation_audit_events x
							where x.conversation_id = c.id and x.action = 'conversation.sandbox.allocated'
								and x.details #>> '{paseoStdioCandidate,sha256}' = ${scope.sha256})
						or exists (select 1 from platform.outbox_items o
							where o.scope_type = 'conversation' and o.scope_id = c.id
								and o.operation = 'conversation.sandbox.reconcile.v1'
								and (o.payload #>> '{modelProjection,standardTemplateBinding,paseoStdioCandidate,sha256}' = ${scope.sha256}
									or o.payload #>> '{lifecycle,source,modelProjection,standardTemplateBinding,paseoStdioCandidate,sha256}' = ${scope.sha256}))
					) limit 1`;
				if (mismatchedAgent) throw unavailable();

				// Start from the Conversation rather than filtering by the allocation's
				// image or generation. Those facts can disagree and still require proof.
				const rows = await tx<
					{
						id: string;
						resource_policy: Pick<
							NonNullable<SessionSandboxRuntimeStateV1["policy"]>,
							| "resourceConfigurationHash"
							| "configurationRevision"
							| "imageDigest"
						> | null;
						unregistered_managed_hosts: {
							sandboxId: string;
							generation: string;
						}[];
						has_missing_registration: boolean;
						audits: {
							agentId: string;
							actorId: string;
							details: {
								sandboxId?: string;
								sessionGeneration?: number;
								paseoStdioCandidate?: unknown;
							} | null;
						}[];
						preparations: {
							conversationId?: string;
							sessionGeneration?: number;
							modelProjection?: unknown;
							lifecycle?: { source?: { modelProjection?: unknown } };
						}[];
						registrations: {
							sandboxId: string | null;
							generation: string;
							target: {
								sessionPodUid?: string;
								registration?: {
									schemaVersion?: number;
									serviceId?: string;
									deviceRef?: string;
									runtimeRef?: string;
									revision?: number;
									fence?: number;
									podUid?: string;
									instance?: { uid?: string; generation?: number };
								};
							} | null;
						}[];
					}[]
				>`
				select c.id, a.resource_policy,
					array(select jsonb_build_object('agentId', x.agent_id, 'actorId', x.actor_id, 'details', x.details)
						from platform.conversation_audit_events x
						where x.conversation_id = c.id and x.action = 'conversation.sandbox.allocated') as audits,
					array(select o.payload from platform.outbox_items o
						where o.scope_type = 'conversation' and o.scope_id = c.id
							and o.operation = 'conversation.sandbox.reconcile.v1') as preparations,
					array(select distinct jsonb_build_object('sandboxId', e.sandbox_id,
						'generation', e.session_generation::text, 'target', e.managed_runtime_target)
						from platform.conversation_executions e
						where e.conversation_id = c.id and e.managed_runtime_target is not null) as registrations,
					array(select distinct jsonb_build_object('sandboxId', e.sandbox_id, 'generation', e.session_generation::text)
						from platform.conversation_executions e
						where e.conversation_id = c.id and e.sandbox_id is not null and e.managed_runtime_target is null
							and not coalesce(e.personal_runtime_target = c.personal_runtime_target
								and e.personal_runtime_target->>'ownerId' = c.actor_id and c.principal_type = 'user', false)
							and (e.accepted_original_host_session_ref is not null
								or (c.host_session_ref is not null and
									(e.status in ('unknown', 'processing') or e.last_runtime_cursor is not null)))) as unregistered_managed_hosts,
					exists (select 1 from platform.conversation_executions e
						where e.conversation_id = c.id and e.managed_runtime_target is null
							and (e.status in ('unknown', 'processing') or e.accepted_original_host_session_ref is not null
								or e.last_runtime_cursor is not null)) as has_missing_registration
				from platform.conversations c
				left join platform.session_sandbox_allocations a on a.conversation_id = c.id
				where c.agent_id = ${target.agentId}
				order by c.id`;

				const sessions = [];
				for (const row of rows) {
					const [audit] = row.audits;
					const [preparation] = row.preparations;
					const model = preparation?.lifecycle
						? preparation.lifecycle.source?.modelProjection
						: preparation?.modelProjection;
					const allocated = audit?.details?.paseoStdioCandidate;
					const original =
						PaseoStdioCandidateIdentityV1Schema.safeParse(allocated);
					if (
						row.audits.length > 1 ||
						row.preparations.length > 1 ||
						(allocated !== undefined && !original.success) ||
						!paseoStdioSessionBindingMatchesV1(original.data, model) ||
						(preparation?.lifecycle &&
							preparation.modelProjection != null &&
							!paseoStdioSessionBindingMatchesV1(
								original.data,
								preparation.modelProjection,
							))
					)
						throw unavailable();
					const requiresAttribution = row.unregistered_managed_hosts.length > 0;
					const resourceHash = row.resource_policy?.resourceConfigurationHash;
					if (requiresAttribution && (!model || !resourceHash))
						throw unavailable();
					const projection =
						row.registrations.length > 0 ||
						resourceHash !== undefined ||
						original.success ||
						requiresAttribution
							? validateRuntimeModelProjectionV4(model)
							: undefined;
					const matchesScope =
						original.success && original.data.sha256 === scope.sha256;
					const sandbox =
						requiresAttribution || matchesScope
							? await readSessionSandboxBinding(tx, row.id)
							: undefined;

					// An accepted managed execution cannot disappear from the cohort
					// merely because the evidence that would identify its scope is absent.
					if (
						requiresAttribution &&
						(!sandbox ||
							preparation?.conversationId !== sandbox.sessionId ||
							preparation.sessionGeneration !== sandbox.generation ||
							projection?.agentId !== sandbox.agentId ||
							projection.configurationRevision !==
								row.resource_policy?.configurationRevision ||
							projection.standardTemplateBinding.imageDigest !==
								row.resource_policy.imageDigest ||
							row.unregistered_managed_hosts.some(
								(host) =>
									host.sandboxId !== sandbox.sandboxId ||
									host.generation !== String(sandbox.generation),
							))
					)
						throw unavailable();
					if (!matchesScope) continue;

					if (
						!sandbox ||
						!resourceHash ||
						row.has_missing_registration ||
						(original.data.sourceCommit !== undefined &&
							original.data.sourceCommit !== input.sourceCommit) ||
						original.data.validUntil !== scope.validUntil ||
						original.data.provider !== target.provider ||
						audit?.agentId !== sandbox.agentId ||
						audit.actorId !== sandbox.principal.id ||
						audit.details?.sandboxId !== sandbox.sandboxId ||
						audit.details?.sessionGeneration !== sandbox.generation ||
						preparation?.conversationId !== sandbox.sessionId ||
						preparation.sessionGeneration !== sandbox.generation
					)
						throw unavailable();

					const state = await readSessionSandboxRuntimeState(
						tx,
						sandbox,
						{ namespace, resourceConfigurationHash: resourceHash },
						true,
					);
					const source = state?.retainedPaseoSource ?? state?.controlSource;
					const binding = projection?.standardTemplateBinding;
					if (
						!state ||
						!source?.policy ||
						!isDeepStrictEqual(source.modelProjection, model) ||
						projection?.agentId !== target.agentId ||
						projection.configurationRevision !== target.runtimeRevision ||
						source.policy.configurationRevision !== target.runtimeRevision ||
						source.policy.imageDigest !== target.imageDigest ||
						binding?.templateId !== target.templateId ||
						binding.imageDigest !== target.imageDigest ||
						binding.transport !== target.transport ||
						binding.claudePaseoScope?.sha256 !== target.browserScopeSha256
					)
						throw unavailable();

					const pod = source.observation?.resources.find(
						(resource) =>
							resource.kind === "Pod" &&
							resource.name === sandbox.resourceName &&
							resource.namespace === namespace,
					);
					const [registered] = row.registrations;
					const registration = registered?.target?.registration;
					if (
						!pod?.uid ||
						row.registrations.length !== 1 ||
						registered?.sandboxId !== sandbox.sandboxId ||
						registered.generation !== String(sandbox.generation) ||
						registered.target?.sessionPodUid !== pod.uid ||
						registration?.schemaVersion !== 1 ||
						registration.serviceId !== "platform-managed" ||
						registration.deviceRef !== sandbox.agentId ||
						registration.runtimeRef !== sandbox.agentId ||
						registration.revision !== source.policy.workloadRevision ||
						registration.fence !== source.policy.managementFence ||
						typeof registration.podUid !== "string" ||
						!registration.podUid.trim() ||
						typeof registration.instance?.uid !== "string" ||
						!registration.instance.uid.trim() ||
						!Number.isSafeInteger(registration.instance.generation) ||
						(registration.instance.generation ?? 0) < 1
					)
						throw unavailable();
					sessions.push({
						state,
						registeredRuntime: {
							hostPodUid: registration.podUid,
							sessionPodUid: pod.uid,
						},
						registration,
					});
				}
				return sessions;
			},
		);
	} finally {
		await client.end();
	}
}

/** Read after locking Conversation so a resource observation cannot race this snapshot. */
export async function readReadySessionSandboxFence(
	transaction: Transaction,
	binding: SessionSandboxBindingV1,
): Promise<number | undefined> {
	const [row] = await transaction<
		{
			status: string;
			desired_state: string;
			resource_fence: string | number;
			observation_status: string | null;
		}[]
	>`
   select status, desired_state, resource_fence, resource_observation->>'status' as observation_status
   from platform.session_sandbox_allocations
   where sandbox_id = ${binding.sandboxId} and conversation_id = ${binding.sessionId}
     and session_generation = ${binding.generation}
 `;
	return row &&
		isSessionSandboxReadyV1({
			status: row.status,
			desiredState: row.desired_state,
			resourceFence: Number(row.resource_fence),
			observationStatus: row.observation_status,
		})
		? Number(row.resource_fence)
		: undefined;
}

/**
 * The Conversation's own reconcile intent carries an unfinished upgrade
 * lifecycle (ADR 0023). `c` is the Conversation alias. Display and wait
 * reason only; readiness and authority are decided elsewhere.
 */
export const sessionSandboxUpgradingSql = `exists (
 select 1 from platform.outbox_items upgrade
 where upgrade.scope_type = 'conversation' and upgrade.scope_id = c.id
   and upgrade.operation = 'conversation.sandbox.reconcile.v1'
   and upgrade.status <> 'succeeded'
   and upgrade.payload->'lifecycle'->>'reason' = 'upgrade'
)`;

/**
 * A user message is the only authority that resumes an idle-reclaimed
 * Sandbox. This runs after the caller has locked the Conversation, and only
 * reopens the existing reconcile outbox; it never creates a new allocation or
 * changes a management stop.
 */
export async function requestSessionSandboxResume(
	transaction: Transaction,
	conversationId: string,
	occurredAt: Date,
): Promise<boolean> {
	const [row] = await transaction<
		{
			id: string;
			status: string;
			payload: { lifecycle?: SessionSandboxLifecycleV1 };
		}[]
	>`
		select id, status, payload from platform.outbox_items
		where scope_type = 'conversation' and scope_id = ${conversationId}
			and operation = 'conversation.sandbox.reconcile.v1'
		for update`;
	const lifecycle = row?.payload?.lifecycle;
	if (!row || lifecycle?.reason !== "idle_reclaim") return false;
	if (lifecycle.resumeRequested === true && row.status !== "succeeded")
		return true;
	if (lifecycle.resumeRequested === true && lifecycle.preparation) return false;
	const reopened =
		row.status === "succeeded" || row.status === "retry_scheduled";
	if (!reopened && !["pending", "processing"].includes(row.status))
		return false;
	noteSessionRecoveryWriteV1(transaction);
	// Older idle-reclaim receipts may only carry the generation. Use the bound allocation.
	const [allocation] = await transaction<
		{ sandbox_id: string; archive_pending: boolean }[]
	>`
		select sandbox_id, coalesce(checkpoint_state ? 'archive', false) as archive_pending
		from platform.session_sandbox_allocations where conversation_id=${conversationId}`;
	if (allocation && !allocation.archive_pending)
		await reserveSessionSandboxResumeBudgetV1(
			transaction,
			allocation.sandbox_id,
		);
	const updated = await transaction`
		update platform.outbox_items
		set payload = payload || ${transaction.json({
			schemaVersion: 1,
			conversationId,
			sessionGeneration: lifecycle.source.sandbox.generation,
			lifecycle: { ...lifecycle, resumeRequested: true },
		} as unknown as Parameters<typeof transaction.json>[0])},
			status = ${reopened ? "pending" : row.status},
			lease_owner = case when ${reopened} then null else lease_owner end,
			lease_expires_at = case when ${reopened} then null else lease_expires_at end,
			available_at = case when ${reopened} then ${occurredAt} else available_at end,
			updated_at = ${occurredAt}
		where id = ${row.id} and status = ${row.status}
		returning id`;
	return updated.length === 1;
}

/**
 * 空闲回收后尚未收到恢复请求，或管理停止已完成回收的 Sandbox（Spec §10.1.1）。`c` 是 Conversation 别名。
 * 空闲回收分支可由下一条消息触发恢复；管理停止分支只清除“准备中”展示，Agent
 * 仍未恢复时不会授予任何执行权。
 */
export const sessionSandboxResumableSql = `exists (
 select 1 from platform.outbox_items resume
 join platform.session_sandbox_allocations reclaimed
   on reclaimed.conversation_id = resume.scope_id
 where resume.scope_type = 'conversation' and resume.scope_id = c.id
   and resume.operation = 'conversation.sandbox.reconcile.v1'
   and reclaimed.desired_state = 'stopped'
   and resume.payload->'lifecycle'->>'reason' = 'idle_reclaim'
   and resume.payload->'lifecycle'->'authority'->>'targetDesiredState' = 'running'
   and coalesce(resume.payload->'lifecycle'->>'resumeRequested', 'false') <> 'true'
) or exists (
 select 1 from platform.outbox_items stopped
 join platform.session_sandbox_allocations reclaimed
   on reclaimed.conversation_id = stopped.scope_id
 where stopped.scope_type = 'conversation' and stopped.scope_id = c.id
   and stopped.operation = 'conversation.sandbox.reconcile.v1'
   and stopped.status = 'succeeded'
   and reclaimed.desired_state = 'stopped'
   and stopped.payload->'lifecycle'->'authority'->>'targetDesiredState' = 'stopped'
   and stopped.payload->'lifecycle' ? 'stopReceipt'
   and not exists (
     select 1
     from platform.outbox_items newer
     where newer.scope_type = 'conversation'
       and newer.scope_id = stopped.scope_id
       and newer.operation = 'conversation.sandbox.reconcile.v1'
       and (newer.created_at > stopped.created_at
         or (newer.created_at = stopped.created_at and newer.id > stopped.id))
   )
)`;

// List facts read the current allocation, never the previous fence's restore receipt.
const restorableWorkspaceSql = `
 s.workspace_storage = 'checkpoint' and c.status <> 'unavailable'
 and s.checkpoint_state->'current'->'chain'->0 is not null
`;
const restoringWorkspaceSql = `
 ${restorableWorkspaceSql}
 and s.desired_state = 'running' and s.status in ('applying', 'observed')
 and s.checkpoint_state->'restore'->'generation' = to_jsonb(s.session_generation)
 and s.checkpoint_state->'restore'->'resourceFence' = to_jsonb(s.resource_fence)
 and s.checkpoint_state->'restore'->'expected'->'sequence' = s.checkpoint_state->'current'->'sequence'
 and exists (
   select 1 from platform.outbox_items restore
   where restore.id = s.checkpoint_state->'restore'->>'itemId'
     and restore.scope_type = 'conversation' and restore.scope_id = c.id
     and restore.operation = 'conversation.sandbox.reconcile.v1'
     and restore.status in ('processing', 'retry_scheduled')
     and restore.payload->>'sessionGeneration' = s.session_generation::text
 )
`;
export const workspaceRetentionStatusSql = `case
 when ${restorableWorkspaceSql} and s.status = 'stopped' and s.desired_state = 'stopped'
   and s.resource_observation->>'status' = 'stopped' then 'archived'
 when ${restoringWorkspaceSql} then 'restoring'
end`;

/** Current Web admission facts for history lists. Aliases: c = Conversation, s = Sandbox, a = Agent application. */
export const webConversationContinuableSql = `
 a.status = 'available' and c.status <> 'unavailable'
 and not exists (select 1 from platform.conversation_generation_tombstones t
   where t.conversation_id = c.id and t.session_generation = c.session_generation and t.status = 'pending')
 and (
   (s.sandbox_id is not null and a.service_availability = 'ready'
     and platform.current_personal_runtime(c.agent_id) is null and c.personal_runtime_target is null
     and ((s.status = 'ready' and s.desired_state = 'running'
       and s.resource_fence between 1 and 9007199254740991 and s.resource_observation->>'status' = 'ready')
       or (${sessionSandboxResumableSql}) or (${restoringWorkspaceSql})))
   or (s.sandbox_id is null and c.personal_runtime_target is not null
     and platform.personal_runtime_admission_allowed(
       platform.current_personal_runtime(c.agent_id), c.agent_id, c.actor_id, c.principal_type, c.channel_id, c.id))
 )
`;

export async function readSessionSandboxResumable(
	transaction: Transaction,
	conversationId: string,
): Promise<boolean> {
	const [row] = await transaction<{ resumable: boolean }[]>`
		select ${transaction.unsafe(sessionSandboxResumableSql)} as resumable
		from platform.conversations c where c.id = ${conversationId}
	`;
	return row?.resumable === true;
}

export async function readSessionSandboxUpgrading(
	transaction: Transaction,
	conversationId: string,
): Promise<boolean> {
	const [row] = await transaction<{ upgrading: boolean }[]>`
		select ${transaction.unsafe(sessionSandboxUpgradingSql)} as upgrading
		from platform.conversations c where c.id = ${conversationId}
	`;
	return row?.upgrading === true;
}

/** Missing/legacy/mismatched bindings are unavailable, never allocated during a read. */
export async function readSessionSandboxBinding(
	transaction: Transaction,
	conversationId: string,
): Promise<SessionSandboxBindingV1 | undefined> {
	const [row] = await transaction<
		{
			sandbox_id: string;
			conversation_id: string;
			agent_id: string;
			actor_id: string;
			principal_type: string;
			channel_id: string;
			session_generation: number | string;
			resource_name: string;
			workspace_scope: string;
		}[]
	>`
		select a.sandbox_id, a.conversation_id, a.agent_id, a.actor_id, a.principal_type,
			a.channel_id, a.session_generation, a.resource_name, a.workspace_scope
		from platform.session_sandbox_allocations a
		join platform.conversations c on c.id = a.conversation_id
			and c.agent_id = a.agent_id and c.actor_id = a.actor_id
			and c.principal_type = a.principal_type and c.channel_id = a.channel_id
			and c.session_generation = a.session_generation
		where a.conversation_id = ${conversationId}
	`;
	if (!row) return undefined;
	return parseSessionSandboxBindingV1({
		schemaVersion: 1,
		sandboxId: row.sandbox_id,
		sessionId: row.conversation_id,
		agentId: row.agent_id,
		principal: { kind: row.principal_type, id: row.actor_id },
		channelId: row.channel_id,
		generation: Number(row.session_generation),
		resourceName: row.resource_name,
		workspaceScope: row.workspace_scope,
	});
}

/** Bind the Agent directory under the same admission lock as the verified Workload. */
export async function readMaintenanceSourceAtAdmission(
	transaction: Transaction,
	agentId: string,
	mode: "lock" | "snapshot" = "lock",
) {
	const image = process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE;
	if (!image) return null;
	const [source] = await transaction<
		{ directory: string; active: boolean; state: unknown }[]
	>`select a.maintenance_directory_id as directory, a.maintenance_activated_at is not null as active, w.state
		from platform.agents a join platform.workload_reconciliations w on w.agent_id=a.id
		where a.id=${agentId} ${mode === "lock" ? transaction`for share of a,w` : transaction``}`;
	if (!source || !supportsMaintenanceConsumerV1(source.state, agentId, image))
		return null;
	return { directory: source.directory, active: source.active };
}

/** Called only inside the existing Conversation/Task admission transaction. */
export async function insertSessionSandboxBinding(
	transaction: Transaction,
	input: SessionSandboxBindingV1,
	audit: {
		readonly cold: boolean;
		readonly requestId: string;
		readonly traceId: string;
		readonly occurredAt: Date;
		readonly checkpointProfile?: WorkspaceCheckpointPodProfileV1;
		readonly paseoStdioCandidate?: PaseoStdioCandidateIdentityV1;
		readonly codexWorkspaceSummary?: {
			reference: string;
			release: CodexWorkspaceSummaryReleaseV1;
		};
	},
): Promise<void> {
	const binding = parseSessionSandboxBindingV1(input);
	noteSessionRecoveryWriteV1(transaction);
	const maintenance = await readMaintenanceSourceAtAdmission(
		transaction,
		binding.agentId,
	);
	const { checkpointProfile } = audit;
	const pilot =
		audit.cold &&
		!checkpointProfile &&
		process.env.PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE ===
			"ack-community-m1-4405";
	await transaction`
		insert into platform.session_sandbox_allocations
			(sandbox_id, conversation_id, agent_id, actor_id, principal_type, channel_id,
			 session_generation, resource_name, workspace_scope, status, created_at, updated_at, maintenance_directory_id, maintenance_view_enabled, workspace_storage, checkpoint_state)
		values (${binding.sandboxId}, ${binding.sessionId}, ${binding.agentId}, ${binding.principal.id},
			${binding.principal.kind}, ${binding.channelId}, ${binding.generation},
			${binding.resourceName}, ${binding.workspaceScope}, 'allocated', ${audit.occurredAt}, ${audit.occurredAt}, ${maintenance?.active ? maintenance.directory : null}, ${Boolean(maintenance)}, ${checkpointProfile ? "checkpoint" : "pvc"},
			${checkpointProfile ? transaction.json({ profile: checkpointProfile }) : null})
	`;
	await transaction`
		insert into platform.conversation_audit_events
			(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
		values (${randomUUID()}, ${binding.sessionId}, null, ${binding.agentId}, ${binding.principal.id},
			'conversation.sandbox.allocated', ${audit.traceId}, ${audit.requestId}, ${audit.occurredAt},
			${transaction.json({ sandboxId: binding.sandboxId, sessionGeneration: binding.generation, ...(audit.paseoStdioCandidate && { paseoStdioCandidate: audit.paseoStdioCandidate }), ...(audit.codexWorkspaceSummary && { codexWorkspaceSummary: audit.codexWorkspaceSummary }) })})
	`;
	await transaction`
		insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id,
			 available_at, created_at, updated_at)
		values (${`conversation:sandbox:${binding.sessionId}:${binding.generation}`},
			'conversation', ${binding.sessionId}, 'conversation.sandbox.reconcile.v1',
			${transaction.json({ schemaVersion: 1, conversationId: binding.sessionId, sessionGeneration: binding.generation, ...(pilot ? { podController: "sig-core-v1.0.12" } : {}) })},
			${audit.traceId}, ${audit.requestId}, ${audit.occurredAt}, ${audit.occurredAt}, ${audit.occurredAt})
	`;
}

/** The caller owns current Session authority; a lookup alone never grants execution. */
export async function readSessionExecutorInstanceStateV2(
	transaction: Transaction,
	sandbox: SessionSandboxBindingV1,
	fence: number,
	namespace: string,
	run = runStatement,
) {
	const [row] = await run(transaction<
		{ details: unknown }[]
	>`select details->'state' as details from platform.conversation_audit_events
 where conversation_id=${sandbox.sessionId} and action='conversation.sandbox.observed' and details->>'checkpoint'='executor-instance-v2'
 and details->>'sandboxId'=${sandbox.sandboxId} and details->>'sessionGeneration'=${String(sandbox.generation)} and details->>'resourceFence'=${String(fence)}
 order by (details->'state'->>'sequence')::numeric desc limit 1`);
	if (!row) return null;
	const state = ExecutorInstanceStateV2Schema.parse(row.details);
	if (
		state.namespace !== namespace ||
		state.sandboxId !== sandbox.sandboxId ||
		state.generation !== sandbox.generation ||
		state.resourceFence !== fence ||
		state.podName !== sandbox.resourceName
	)
		throw new Error("Executor instance scope is unavailable");
	return state;
}
