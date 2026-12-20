import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import {
	type ExecutorInstanceMutationV2,
	type ExecutorInstanceStateV2,
	ExecutorInstanceStateV2Schema,
} from "@agent-infra/contracts/runtime";
import type { AgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	allowsSdkSessionWriteV1,
	type RuntimeModelProjectionV4,
	type SdkSessionWriteApprovalV1,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import {
	type AgentManagementStateV1,
	type ConversationExecutionAuthorityV1,
	canReadySessionSandboxReserveV1,
	canReleaseSessionSandboxReserveV1,
	captureTaskAuthorizationBoundaryV1,
	createSessionSandboxBindingV1,
	parseSessionSandboxReserveConfigurationV1,
	resolveCurrentPersonalApiUserV1,
	type SessionSandboxBindingV1,
	type SessionSandboxInstanceEvidenceV1,
	type SessionSandboxObservationV1,
	type SessionSandboxReserveClaimV1,
	type SessionSandboxReserveConfigurationV1,
	type SessionSandboxReserveExecutorStartupV1,
	type SessionSandboxReserveLeaseV1,
	type SessionSandboxReserveOperationInputV1,
	type SessionSandboxReserveOperationV1,
	type SessionSandboxReserveProfileV1,
	type SessionSandboxReserveProjectionWriteV1,
	type SessionSandboxReserveStatusV1,
	type SessionSandboxReserveWorkloadV1,
	type SessionSandboxResourceBudgetV1,
	type SessionSandboxResourceIdentityV1,
	type SessionSandboxVerifiedPolicyV1,
	sessionRecoveryClaimSha256V1,
	sessionSandboxAllocationRefV1,
	sessionSandboxBudgetFitsV1,
	sessionSandboxInstanceEvidenceShapeV1,
	sessionSandboxReserveClaimRefV1,
	sessionSandboxReserveDigestV1,
	sessionSandboxReserveExecutorSettledV1,
	sessionSandboxReserveExecutorStartupRefV1,
	sessionSandboxReserveRefV1,
	sessionSandboxReserveResourceKindsV1,
	sessionSandboxReserveTargetV1,
	standardSessionSandboxReserveFitsWorkloadV1,
	standardSessionSandboxReserveSupportsDriverV1,
	type TaskUserDirectoryV1,
	transitionExecutorInstanceV2,
} from "@agent-infra/platform-core";
import { agentManagementStateJsonSql } from "./agent-management-state-sql.js";
import { hasCurrentConnectionManualAssociationV1 } from "./connection-manual-association-reader.js";
import {
	type Transaction,
	usesPersonalRuntimeAdmissionV1,
} from "./conversation-execution-common.js";
import { lockAgentConfiguration } from "./conversation-execution-sql.js";
import postgres from "./observed-postgres.js";
import { noteSessionRecoveryWriteV1 } from "./session-recovery-write-transaction.js";
import { readMaintenanceSourceAtAdmission } from "./session-sandbox.js";
import {
	decodePersistedWorkloadStateV1,
	verifiedSessionDeploymentV1,
} from "./workload-reconciliation.js";
import {
	approvedWorkspaceCheckpointProfile,
	readApprovedWorkspaceCheckpointProfile,
} from "./workspace-checkpoint-profile.js";

type Json = Parameters<Transaction["json"]>[0];
export interface SessionSandboxReserveWorkerClaimV1
	extends SessionSandboxReserveClaimV1 {
	readonly deployment: AgentWorkloadDesiredV1 | null;
	readonly modelProjection: RuntimeModelProjectionV4 | null;
}
/** Read-only reserve state; it deliberately carries no worker lease or delivery fence. */
export type SessionSandboxReserveInspectionV1 = Omit<
	SessionSandboxReserveWorkerClaimV1,
	"leaseOwner" | "deliveryFence"
> & {
	readonly currentProfileDigest: string | null;
	/** Read-only CAS version for instance evidence. It confers no resource-write lease. */
	readonly readFence?: number;
};
export type SessionSandboxReserveDeleteResponseV1 =
	| "acknowledged"
	| "absent"
	| "rejected";
interface ReserveRow {
	sandbox_id: string;
	session_id: string;
	agent_id: string;
	namespace: string;
	profile_digest: string;
	profile: SessionSandboxReserveProfileV1;
	status: SessionSandboxReserveStatusV1;
	operations: SessionSandboxReserveOperationV1[];
	lease_owner: string | null;
	delivery_fence: number | string;
	expires_at: Date;
	executor_startup: SessionSandboxReserveExecutorStartupV1 | null;
}
interface ReserveSizing {
	profileDigest: string;
	target: number;
	lowTarget: number | null;
	lowSince: number | null;
}
async function readReserveStatistics(
	tx: Transaction,
	windowMs: number,
	agentId: string | null = null,
) {
	const [clock] = await tx<
		{ observed_at: Date }[]
	>`select clock_timestamp() as observed_at`;
	const observedAt = clock?.observed_at ?? unavailable();
	const rows = await tx<
		{
			agentId: string;
			profileDigest: string | null;
			newSessionCount: string;
			claimedCount: string;
			replenishmentCount: string;
			replenishmentUpperBoundMs: string | null;
		}[]
	>`
		with demand as (
			select a.agent_id, a.admission_profile_digest as profile_digest,
				count(*) as arrivals, count(r.sandbox_id) as claims
			from platform.session_sandbox_allocations a
			left join platform.session_sandbox_reserves r on r.sandbox_id = a.sandbox_id
				and r.session_id = a.conversation_id and r.agent_id = a.agent_id
				and r.status = 'claimed' and r.profile_digest = a.admission_profile_digest
			where a.created_at >= ${observedAt}::timestamptz - ${windowMs} * interval '1 millisecond'
				and a.created_at <= ${observedAt}
				and (${agentId}::text is null or a.agent_id = ${agentId})
			group by a.agent_id, a.admission_profile_digest
		), replenishment as (
			select agent_id, profile_digest, count(*) as samples,
				max(extract(epoch from (ready_at - created_at)) * 1000) as upper_bound_ms
			from platform.session_sandbox_reserves
			where ready_at >= ${observedAt}::timestamptz - ${windowMs} * interval '1 millisecond'
				and ready_at <= ${observedAt} and ready_at >= created_at
				and (${agentId}::text is null or agent_id = ${agentId})
			group by agent_id, profile_digest
		)
		select coalesce(d.agent_id, r.agent_id) as "agentId",
			coalesce(d.profile_digest, r.profile_digest) as "profileDigest",
			coalesce(d.arrivals, 0)::text as "newSessionCount",
			coalesce(d.claims, 0)::text as "claimedCount",
			coalesce(r.samples, 0)::text as "replenishmentCount",
			r.upper_bound_ms::text as "replenishmentUpperBoundMs"
		from demand d full join replenishment r on r.agent_id = d.agent_id and r.profile_digest = d.profile_digest
		order by 1, 2 nulls last`;
	return {
		observedAt,
		windowMs,
		profiles: rows.map((row) => ({
			...row,
			newSessionCount: Number(row.newSessionCount),
			claimedCount: Number(row.claimedCount),
			replenishmentCount: Number(row.replenishmentCount),
			replenishmentUpperBoundMs:
				row.replenishmentUpperBoundMs === null
					? null
					: Number(row.replenishmentUpperBoundMs),
		})),
	};
}
async function retireReserve(
	tx: Transaction,
	sandboxId: string,
): Promise<boolean> {
	const rows =
		await tx`update platform.session_sandbox_reserves r set status = 'retiring', lease_owner = null, lease_expires_at = null, delivery_fence = delivery_fence + 1, updated_at = clock_timestamp() where sandbox_id = ${sandboxId} and status in ('preparing','ready','unknown') and retired_at is null and not exists(select 1 from platform.session_sandbox_allocations a where a.sandbox_id = r.sandbox_id) and not exists(select 1 from platform.conversations c where c.id = r.session_id) returning sandbox_id`;
	return rows.length === 1;
}
export interface SessionSandboxAdmissionV1 {
	readonly binding: SessionSandboxBindingV1;
	readonly admissionProfileDigest: string | null;
	readonly profile: SessionSandboxReserveProfileV1 | null;
	readonly checkpointProfile?: WorkspaceCheckpointPodProfileV1;
	readonly observation: SessionSandboxObservationV1 | null;
	/** Original executor startup facts handed to the business path on claim (Spec §10.1.1 G6). */
	readonly executorStartup?: SessionSandboxReserveExecutorStartupV1 | null;
}
function boundedText(value: string): boolean {
	return value.length > 0 && value.length <= 512;
}
function isProjectionIdentity(
	resource: SessionSandboxResourceIdentityV1 | null,
	row: ReserveRow,
	startup: SessionSandboxReserveExecutorStartupV1,
): resource is SessionSandboxResourceIdentityV1 {
	return (
		resource?.kind === "Secret" &&
		resource.name === startup.startupRef &&
		resource.namespace === row.namespace &&
		!!resource.uid &&
		!!resource.resourceVersion
	);
}
/** An unknown reserve returns to preparing only after every original write has its response. */
function settledStatus(
	row: ReserveRow,
	startup: SessionSandboxReserveExecutorStartupV1,
): SessionSandboxReserveStatusV1 {
	return row.status === "unknown" &&
		row.operations.every(
			(operation) => operation.writeCompletion === "response",
		) &&
		sessionSandboxReserveExecutorSettledV1(startup)
		? "preparing"
		: row.status;
}
/** The original reserve instance (generation 1, fence 1) under the current lease. */
function reserveEvidenceMatches(
	evidence: SessionSandboxInstanceEvidenceV1 | undefined,
	sandboxId: string,
	lease: Pick<SessionSandboxReserveLeaseV1, "deliveryFence">,
	instance: {
		readonly podUid: string;
		readonly hostKeyId: string;
		readonly runnerEpoch: string;
	},
): evidence is SessionSandboxInstanceEvidenceV1 {
	return (
		sessionSandboxInstanceEvidenceShapeV1(evidence) &&
		evidence.scope.phase === "reserve" &&
		evidence.scope.reserveRef === sessionSandboxReserveRefV1(sandboxId) &&
		evidence.scope.reserveDeliveryFence === lease.deliveryFence &&
		evidence.generation === 1 &&
		evidence.resourceFence === 1 &&
		evidence.podUid === instance.podUid &&
		evidence.hostKeyId === instance.hostKeyId &&
		evidence.runnerEpoch === instance.runnerEpoch
	);
}
/** Database-clock predicate for the final write: `observedAt ≤ now < expiresAt`. */
function evidenceOpenSql(
	tx: Transaction,
	evidence: SessionSandboxInstanceEvidenceV1,
) {
	return tx`${evidence.observedAtMs}::float8 <= floor(extract(epoch from clock_timestamp()) * 1000)
		and floor(extract(epoch from clock_timestamp()) * 1000) < ${evidence.expiresAtMs}::float8`;
}
/** Evidence is still valid by the database clock at commit, after the row locks. */
async function evidenceCurrent(
	tx: Transaction,
	evidence: SessionSandboxInstanceEvidenceV1,
	notBeforeMs?: number,
): Promise<boolean> {
	const [clock] = await tx<{ now_ms: number }[]>`
		select floor(extract(epoch from clock_timestamp()) * 1000)::float8 as now_ms`;
	const now = clock?.now_ms;
	return (
		typeof now === "number" &&
		evidence.observedAtMs <= now &&
		now < evidence.expiresAtMs &&
		(notBeforeMs === undefined || evidence.issuedAtMs >= notBeforeMs)
	);
}
function unavailable(): never {
	throw new Error("Session Sandbox reserve persistence is unavailable");
}

/** Current principal locks precede Agent, budget and reserve. API/Eval already own their stronger admission locks. */
export async function lockSessionSandboxCreateAuthorityV1(
	tx: Transaction,
	authority: ConversationExecutionAuthorityV1,
	directory: TaskUserDirectoryV1 | undefined,
): Promise<boolean> {
	await tx`lock table platform.platform_user_disables in share mode`;
	const disabled =
		await tx`select 1 from platform.platform_user_disables where user_id = ${authority.actorId}`;
	if (disabled.length || authority.taskBoundary?.principal.kind !== "user")
		return false;
	const agent = await lockAgentConfiguration(tx, authority.agentId);
	await tx`select id from platform.agent_applications where agent_id = ${authority.agentId} for share`;
	await tx`select owner_id from platform.agent_owners where agent_id = ${authority.agentId} for share`;
	await tx`select target_id from platform.agent_availability where agent_id = ${authority.agentId} for share`;
	const [row] = await tx<
		{ management: AgentManagementStateV1 }[]
	>`select ${tx.unsafe(agentManagementStateJsonSql("a"))} as management from platform.agent_applications a where a.agent_id = ${authority.agentId}`;
	if (!row || agent?.authorizationRevision !== authority.authorizationRevision)
		return false;
	const user = await resolveCurrentPersonalApiUserV1(
		directory,
		authority.actorId,
	);
	const current = captureTaskAuthorizationBoundaryV1({
		principal: authority.taskBoundary.principal,
		agent: row.management,
		channelId: authority.channelId,
		agentAuthorizationRevision: authority.authorizationRevision,
		user,
	});
	return current !== null && isDeepStrictEqual(current, authority.taskBoundary);
}

/** Only locked DB verified facts and trusted deployment configuration determine a claimable profile. */
export async function readCurrentSessionSandboxReserveProfileV1(
	tx: Transaction,
	agentId: string,
	config: SessionSandboxReserveConfigurationV1,
	workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1,
	mode: "lock" | "snapshot" = "lock",
) {
	const approved = config.profiles.find((p) => p.agentId === agentId);
	if (!config.enabled || !approved) return null;
	const agent = await lockAgentConfiguration(tx, agentId, mode);
	const [management] = await tx<
		{
			fence: number;
			workload_revision: number;
			status: string;
			desired_state: string;
		}[]
	>`select fence, workload_revision, status, desired_state from platform.agent_applications where agent_id = ${agentId} ${mode === "lock" ? tx`for share` : tx``}`;
	const [workload] = await tx<
		{ state: unknown }[]
	>`select state from platform.workload_reconciliations where agent_id = ${agentId} ${mode === "lock" ? tx`for share` : tx``}`;
	const decoded = decodePersistedWorkloadStateV1(workload?.state, agentId);
	if (
		management?.status !== "available" ||
		management.desired_state !== "running" ||
		!decoded ||
		decoded.legacy ||
		decoded.state.phase !== "ready" ||
		!decoded.state.verified ||
		decoded.state.verifiedRevision === null ||
		decoded.state.sourceLifecycleRevision !==
			Number(management.workload_revision)
	)
		return null;
	const verified = decoded.state.verified;
	const configuration = agent?.runtimeConfiguration;
	// #4199 C2 (Spec §13.5.6 工具声明): whether a Session Host declares the dynamic Connection
	// tools is decided when its Pod is created, from the Agent's current Owner manual
	// association and the Worker's approved publication contract; a reserve made earlier
	// cannot carry that decision. Such an Agent is not reserve-eligible: its Sessions take
	// the cold path, which decides at claim time.
	if (await hasCurrentConnectionManualAssociationV1(tx, agentId)) return null;
	// Reserves stay standard-template only (ADR-0038, #3937): custom
	// platform-adapter Agents keep the original preparation path.
	if (
		configuration?.source.kind !== "standard" ||
		configuration.secrets.length ||
		configuration.source.templateId !== approved.templateId ||
		configuration.source.imageDigest !== approved.imageDigest ||
		configuration.revision !== decoded.state.sourceConfigurationRevision ||
		verified.configuration.revision !== configuration.revision ||
		!isDeepStrictEqual(verified.configuration, configuration)
	)
		return null;
	try {
		const deployment = verifiedSessionDeploymentV1(verified);
		const projection = validateRuntimeModelProjectionV4(
			verified.modelProjection,
			configuration,
		);
		if (
			deployment.agentId !== agentId ||
			deployment.desiredState !== "running" ||
			deployment.configRevision !== configuration.revision ||
			deployment.imageDigest !== approved.imageDigest ||
			deployment.runtimeManifest.interactionMode !== "platform-adapter" ||
			// A standard SDK browser Pod receives its network policy and scheduling gate only after a real Session claim.
			(deployment.runtimeManifest.capabilities?.browser &&
				projection.standardTemplateBinding.driver !== "codex" &&
				projection.standardTemplateBinding.transport !== undefined) ||
			deployment.multiService ||
			(deployment.skills?.length && !deployment.skillDeliveryImage) ||
			verified.executionCapacity?.resourceConfigurationHash !==
				approved.resourceConfigurationHash ||
			projection.standardTemplateBinding.templateId !== approved.templateId ||
			projection.standardTemplateBinding.imageDigest !== approved.imageDigest
		)
			return null;
		const checkpoint = approvedWorkspaceCheckpointProfile(
			workspaceCheckpointProfile,
			deployment,
			projection.standardTemplateBinding,
		);
		const mount = (await readMaintenanceSourceAtAdmission(tx, agentId, mode))
			? { maintenanceView: true as const }
			: {};
		if (
			checkpoint &&
			(checkpoint.namespace !== config.namespace ||
				approved.resources.storageBytes < checkpoint.volumeBytes)
		)
			return null;
		const policy = {
			namespace: config.namespace,
			resourceConfigurationHash: approved.resourceConfigurationHash,
			configurationRevision: configuration.revision,
			workloadRevision: deployment.workloadRevision,
			managementFence: Number(management.fence),
			imageDigest: deployment.imageDigest,
			...(checkpoint && { workspaceCheckpoint: checkpoint }),
		};
		// Hash all admitted Pod inputs, including env, Skills generation and Connection consumer projection.
		const deploymentDigest = sessionSandboxReserveDigestV1(deployment);
		const modelProjectionDigest = sessionSandboxReserveDigestV1(projection);
		const environmentDigest = sessionSandboxReserveDigestV1(deployment.env);
		const skillsDigest = sessionSandboxReserveDigestV1(deployment.skills ?? []);
		const profile: SessionSandboxReserveProfileV1 = {
			...mount,
			schemaVersion: 1,
			agentId,
			configurationRevision: config.revision,
			policy,
			resources: approved.resources,
			deploymentDigest,
			modelProjectionDigest,
			environmentDigest,
			skillsDigest,
			connectionConfigurationVersion: approved.connectionConfigurationVersion,
			networkPolicyVersion: approved.networkPolicyVersion,
			signingConfigurationVersion: approved.signingConfigurationVersion,
			transportConfigurationVersion: approved.transportConfigurationVersion,
			storageConfigurationVersion: approved.storageConfigurationVersion,
			digest: sessionSandboxReserveDigestV1({
				...mount,
				policy,
				approved,
				deploymentDigest,
				modelProjectionDigest,
				environmentDigest,
				skillsDigest,
				configurationRevision: config.revision,
			}),
		};
		return { profile, deployment, modelProjection: projection };
	} catch {
		return null;
	}
}

interface StoredReservePolicy extends SessionSandboxReserveConfigurationV1 {
	/** Accounting survives disabling the reserve controller; never accepted from deployment input. */
	readonly reserveAccounting?: Pick<
		SessionSandboxReserveConfigurationV1,
		"totalBudget" | "resourceCosts"
	>;
}
function decodeReservePolicy(value: StoredReservePolicy) {
	const { reserveAccounting, ...submitted } = value;
	const policy = parseSessionSandboxReserveConfigurationV1(submitted);
	const accounting = reserveAccounting ?? policy;
	const effective = parseSessionSandboxReserveConfigurationV1({
		...policy,
		totalBudget: accounting.totalBudget,
		resourceCosts: accounting.resourceCosts,
	});
	return {
		policy,
		effective,
		hasAccounting: policy.enabled || reserveAccounting !== undefined,
	};
}
async function lockReserveBudget(tx: Transaction) {
	await tx`select pg_advisory_xact_lock(pg_catalog.hashtextextended('session-sandbox:deployment-budget', 0))`;
}
/** Persist control revision separately from the retained accounting facts. No resource charge is released here. */
async function applyReserveConfiguration(
	tx: Transaction,
	configured: SessionSandboxReserveConfigurationV1,
) {
	await lockReserveBudget(tx);
	const { reserveAccounting: _ignored, ...input } =
		configured as StoredReservePolicy;
	const config = parseSessionSandboxReserveConfigurationV1(input);
	const rows = await tx<
		{
			namespace: string;
			revision: number;
			configuration: StoredReservePolicy;
		}[]
	>`
		select namespace, revision, configuration from platform.session_sandbox_budgets for update`;
	if (rows.length > 1 || (rows[0] && rows[0].namespace !== config.namespace))
		unavailable();
	const previous = rows[0];
	const decoded = previous ? decodeReservePolicy(previous.configuration) : null;
	if (
		previous &&
		(Number(previous.revision) > config.revision ||
			(Number(previous.revision) === config.revision &&
				!isDeepStrictEqual(decoded?.policy, config)))
	)
		unavailable();
	if (previous && Number(previous.revision) === config.revision) return decoded;
	const persisted: StoredReservePolicy =
		!config.enabled && decoded?.hasAccounting
			? {
					...config,
					reserveAccounting: {
						totalBudget: decoded.effective.totalBudget,
						resourceCosts: decoded.effective.resourceCosts,
					},
				}
			: config;
	await tx`insert into platform.session_sandbox_budgets (namespace, revision, configuration, updated_at)
		values (${config.namespace}, ${config.revision}, ${tx.json(persisted as unknown as Json)}, clock_timestamp())
		on conflict(namespace) do update set revision=excluded.revision, configuration=excluded.configuration, updated_at=excluded.updated_at`;
	return decodeReservePolicy(persisted);
}
/** One transaction lock is shared by cold allocation, replenishment, claim, resume and retirement. */
async function lockBudget(
	tx: Transaction,
	configured?: SessionSandboxReserveConfigurationV1,
) {
	await lockReserveBudget(tx);
	if (configured) await applyReserveConfiguration(tx, configured);
	const config = await readPreparationBudgetConfiguration(tx, "lock");
	if (!config) return null;
	// Disabled mode fences new reserve use but never revalidates or rewrites existing allocation charges.
	if (!config.enabled) return config;
	// Existing allocation charges are retained as facts; missing historical charge
	// rows are not backfilled or used to reject ordinary cold Sessions.
	// Only the original Session lifecycle's confirmed stop receipt releases compute. PVC remains charged.
	await tx`update platform.session_sandbox_resource_charges ch set compute_released = true from platform.session_sandbox_allocations a
  where a.sandbox_id = ch.sandbox_id and a.desired_state = 'stopped' and (
   (a.status = 'stopped' and exists (
     select 1 from platform.outbox_items o where o.scope_type = 'conversation' and o.scope_id = a.conversation_id and o.operation = 'conversation.sandbox.reconcile.v1'
     and o.payload->'lifecycle'->'stopReceipt'->>'sandboxId' = a.sandbox_id
     and o.payload->'lifecycle'->'stopReceipt'->>'sessionId' = a.conversation_id
     and o.payload->'lifecycle'->'stopReceipt'->>'targetGeneration' = a.session_generation::text
     and o.payload->'lifecycle'->'stopReceipt'->>'targetResourceFence' = a.resource_fence::text))
   or (a.status = 'unavailable' and a.resource_observation->>'status' = 'stopped' and jsonb_typeof(a.resource_observation->'sourceStop'->'removed') = 'array')
  )`;
	return config;
}

async function readPreparationBudgetConfiguration(
	tx: Transaction,
	mode: "lock" | "snapshot",
) {
	const rows = await tx<
		{ configuration: StoredReservePolicy }[]
	>`select configuration from platform.session_sandbox_budgets ${mode === "lock" ? tx`for update` : tx``}`;
	if (!rows.length) return null;
	if (rows.length !== 1) unavailable();
	const { policy, effective, hasAccounting } = decodeReservePolicy(
		(rows[0] ?? unavailable()).configuration,
	);
	// Never-enabled default-off preserves the original cold path.
	return hasAccounting ? { ...effective, enabled: policy.enabled } : null;
}
async function usedBudget(
	tx: Transaction,
	namespace: string,
): Promise<SessionSandboxResourceBudgetV1> {
	const [used] = await tx<
		{ cpu: string; memory: string; storage: string }[]
	>`select
  coalesce(sum(case when compute_released then 0 else (resources->>'cpuMillis')::bigint end), 0)::text as cpu,
  coalesce(sum(case when compute_released then 0 else (resources->>'memoryBytes')::bigint end), 0)::text as memory,
  coalesce(sum((resources->>'storageBytes')::bigint), 0)::text as storage
  from platform.session_sandbox_resource_charges ch where namespace = ${namespace} and not released
   and exists(select 1 from platform.session_sandbox_reserves r where r.sandbox_id = ch.sandbox_id
     and r.status <> 'claimed' and r.retired_at is null)`;
	return {
		cpuMillis: Number(used?.cpu),
		memoryBytes: Number(used?.memory),
		storageBytes: Number(used?.storage),
	};
}
async function charge(
	tx: Transaction,
	config: SessionSandboxReserveConfigurationV1,
	sandboxId: string,
	resources: SessionSandboxResourceBudgetV1,
) {
	if (
		!sessionSandboxBudgetFitsV1(
			config.totalBudget,
			await usedBudget(tx, config.namespace),
			resources,
		)
	)
		unavailable();
	await tx`insert into platform.session_sandbox_resource_charges (sandbox_id, namespace, resources) values (${sandboxId}, ${config.namespace}, ${tx.json(resources as unknown as Json)})`;
}

/** Invoked only after authority and the original idempotency reservation, never for replay/continuation. */
export async function admitNewSessionSandboxV1(
	tx: Transaction,
	authority: ConversationExecutionAuthorityV1,
	fallback: SessionSandboxBindingV1,
	configured?: SessionSandboxReserveConfigurationV1,
	workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1,
	sdkSessionWriteApprovals?: readonly SdkSessionWriteApprovalV1[],
	forceCold = false,
): Promise<SessionSandboxAdmissionV1> {
	if (sdkSessionWriteApprovals) {
		const agent = await lockAgentConfiguration(tx, authority.agentId, "lock");
		const configuration = agent?.runtimeConfiguration;
		if (!configuration) unavailable();
		if (
			configuration.source.kind === "standard" &&
			configuration.source.templateId === "codex"
		) {
			const [workload] = await tx<{ state: unknown }[]>`
				select state from platform.workload_reconciliations
				where agent_id = ${authority.agentId} for share`;
			const decoded = decodePersistedWorkloadStateV1(
				workload?.state,
				authority.agentId,
			);
			const verified = !decoded?.legacy ? decoded?.state.verified : undefined;
			if (
				!verified ||
				!isDeepStrictEqual(configuration, verified.configuration)
			)
				unavailable();
			const binding = validateRuntimeModelProjectionV4(
				verified.modelProjection,
				configuration,
			).standardTemplateBinding;
			if (
				!allowsSdkSessionWriteV1(
					sdkSessionWriteApprovals,
					binding,
					verified.executionCapacity,
				)
			)
				unavailable();
		}
	}
	noteSessionRecoveryWriteV1(tx);
	const current = configured
		? await readCurrentSessionSandboxReserveProfileV1(
				tx,
				authority.agentId,
				configured,
				workspaceCheckpointProfile,
			)
		: null;
	const checkpointProfile = await readApprovedWorkspaceCheckpointProfile(
		tx,
		authority.agentId,
		workspaceCheckpointProfile,
	);
	const config = await lockBudget(tx, configured);
	// A live DB policy cannot silently enable new cold Sessions when the API
	// deployment did not provide the matching reserve configuration.
	if (config?.enabled && configured === undefined) unavailable();
	if (!forceCold && current && configured?.enabled && config?.enabled) {
		const row = await readClaimableReserve(
			tx,
			config.namespace,
			current.profile,
			"lock",
		);
		if (row) {
			const changed =
				await tx`update platform.session_sandbox_reserves set status = 'claimed', claimed_at = clock_timestamp(), lease_owner = null, lease_expires_at = null, delivery_fence = delivery_fence + 1, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id} and status = 'ready' returning sandbox_id`;
			if (changed.length !== 1) unavailable();
			const binding = {
				...createSessionSandboxBindingV1(authority, row.session_id),
				sandboxId: row.sandbox_id,
				resourceName: `sandbox-${row.sandbox_id}`,
				workspaceScope: row.sandbox_id,
			};
			return {
				binding,
				admissionProfileDigest: current.profile.digest,
				profile: current.profile,
				checkpointProfile: current.profile.policy.workspaceCheckpoint,
				observation: {
					status: "observed",
					resources: row.operations.map((o) => o.resource ?? unavailable()),
				},
				executorStartup: row.executor_startup,
			};
		}
	}
	// Ordinary cold-start Sessions are admitted independently of deployment-wide
	// accounting. The reserve pool is the only path that calls charge().
	return {
		binding: fallback,
		admissionProfileDigest: current?.profile.digest ?? null,
		profile: null,
		checkpointProfile,
		observation: null,
	};
}
export async function adoptSessionSandboxReserveV1(
	tx: Transaction,
	admission: SessionSandboxAdmissionV1,
	audit?: {
		readonly requestId: string;
		readonly traceId: string;
	},
): Promise<void> {
	if (admission.admissionProfileDigest !== null) {
		const rows = await tx`update platform.session_sandbox_allocations
			set admission_profile_digest = ${admission.admissionProfileDigest}
			where sandbox_id = ${admission.binding.sandboxId} and conversation_id = ${admission.binding.sessionId}
				and session_generation = 1 and admission_profile_digest is null returning sandbox_id`;
		if (rows.length !== 1) unavailable();
	}
	if (!admission.profile || !admission.observation) return;
	const changed =
		await tx`update platform.session_sandbox_allocations set resource_fence = 1, resource_policy = ${tx.json(admission.profile.policy as unknown as Json)}, resource_observation = ${tx.json(admission.observation as unknown as Json)}, status = 'allocated' where sandbox_id = ${admission.binding.sandboxId} and conversation_id = ${admission.binding.sessionId} and session_generation = 1 returning sandbox_id`;
	if (changed.length !== 1) unavailable();
	const startup = admission.executorStartup;
	if (!startup) return;
	// The business path reads the original startup record instead of signing a
	// new deadline; `source` keeps a claimed reserve out of startup-timeout retirement.
	if (!audit || !startup.projection || !startup.consumption) unavailable();
	const binding = admission.binding;
	await tx`
		insert into platform.conversation_audit_events
			(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
		values
			(${randomUUID()}, ${binding.sessionId}, null, ${binding.agentId}, ${binding.principal.id},
			'conversation.sandbox.observed', ${audit.traceId}, ${audit.requestId}, clock_timestamp(),
			${tx.json({
				checkpoint: "executor-startup",
				startupRef: startup.startupRef,
				deadlineMs: startup.deadlineMs,
				sandboxId: binding.sandboxId,
				sessionGeneration: 1,
				resourceFence: 1,
				source: "reserve",
				podUid: startup.projection.podUid,
				hostKeyId: startup.projection.hostKeyId,
				hostPublicKey: startup.projection.hostPublicKey,
				bindingDigest: startup.projection.bindingDigest,
				projectionAttemptId: startup.projection.create.attemptId,
				projectionUid: startup.consumption.projectionUid,
				runnerEpoch: startup.consumption.runnerEpoch,
			})})
	`;
}
/** Non-secret facts a Worker binds into one business promotion receipt (Spec §10.1.1). */
export interface SessionSandboxExecutorPromotionInputV1 {
	readonly sandboxId: string;
	readonly sessionId: string;
	readonly agentId: string;
	readonly principal: {
		readonly kind: "user" | "application";
		readonly id: string;
	};
	readonly channelId: string;
	readonly generation: number;
	readonly resourceFence: number;
	readonly profileDigest: string;
	readonly bindingDigest: string;
	readonly layoutDigest: string;
	readonly podUid: string;
	/** Evidence snapshot only; later admission compares Pod UID, epoch and generation/fence. */
	readonly podResourceVersion: string;
	readonly pvcUid: string;
	readonly hostKeyId: string;
	readonly runnerEpoch: string;
	/** Verified `claimed`-scope evidence issued after the claim committed. */
	readonly evidence: SessionSandboxInstanceEvidenceV1;
}
export interface SessionSandboxExecutorPromotionReceiptRefV1 {
	readonly receiptId: string;
	readonly receiptDigest: string;
}
const digestPattern = /^[0-9a-f]{64}$/;
/**
 * Persist the promotion receipt of a claimed executor reserve under the
 * current allocation binding and fence. Replay returns the original receipt;
 * a different receipt for the same generation/fence is refused.
 */
export async function recordSessionSandboxExecutorPromotionV1(
	tx: Transaction,
	input: SessionSandboxExecutorPromotionInputV1,
): Promise<SessionSandboxExecutorPromotionReceiptRefV1 | null> {
	if (
		![
			input.sandboxId,
			input.sessionId,
			input.agentId,
			input.principal?.id,
			input.channelId,
			input.podUid,
			input.podResourceVersion,
			input.pvcUid,
			input.hostKeyId,
			input.runnerEpoch,
		].every((value) => typeof value === "string" && boundedText(value)) ||
		!["user", "application"].includes(input.principal.kind) ||
		![input.generation, input.resourceFence].every(
			(value) => Number.isSafeInteger(value) && value > 0,
		) ||
		![input.profileDigest, input.bindingDigest, input.layoutDigest].every(
			(value) => digestPattern.test(value),
		)
	)
		return null;
	const evidence = input.evidence;
	if (
		!sessionSandboxInstanceEvidenceShapeV1(evidence) ||
		evidence.scope.phase !== "claimed" ||
		evidence.scope.claimRef !==
			sessionSandboxReserveClaimRefV1({
				sandboxId: input.sandboxId,
				sessionId: input.sessionId,
			}) ||
		evidence.scope.allocationRef !==
			sessionSandboxAllocationRefV1({
				sandboxId: input.sandboxId,
				sessionId: input.sessionId,
				generation: input.generation,
				resourceFence: input.resourceFence,
			}) ||
		evidence.podUid !== input.podUid ||
		evidence.hostKeyId !== input.hostKeyId ||
		evidence.runnerEpoch !== input.runnerEpoch ||
		evidence.generation !== input.generation ||
		evidence.resourceFence !== input.resourceFence
	)
		return null;
	const [allocation] = await tx<
		{
			agent_id: string;
			actor_id: string;
			principal_type: string;
			channel_id: string;
			session_generation: number | string;
			resource_fence: number | string;
			status: string;
		}[]
	>`select agent_id, actor_id, principal_type, channel_id, session_generation, resource_fence, status
		from platform.session_sandbox_allocations
		where sandbox_id = ${input.sandboxId} and conversation_id = ${input.sessionId} for update`;
	if (
		!allocation ||
		allocation.agent_id !== input.agentId ||
		allocation.actor_id !== input.principal.id ||
		allocation.principal_type !== input.principal.kind ||
		allocation.channel_id !== input.channelId ||
		Number(allocation.session_generation) !== input.generation ||
		Number(allocation.resource_fence) !== input.resourceFence ||
		["stopped", "unavailable"].includes(allocation.status)
	)
		return null;
	const [reserve] = await tx<
		(Pick<ReserveRow, "profile_digest" | "operations" | "executor_startup"> & {
			claimed_ms: number | null;
		})[]
	>`select profile_digest, operations, executor_startup,
			floor(extract(epoch from claimed_at) * 1000)::float8 as claimed_ms
		from platform.session_sandbox_reserves
		where sandbox_id = ${input.sandboxId} and session_id = ${input.sessionId} and status = 'claimed'`;
	const startup = reserve?.executor_startup;
	const projection = startup?.projection;
	const pvc = reserve?.operations.find(
		(operation) =>
			operation.kind === "PersistentVolumeClaim" &&
			operation.operation === "create",
	);
	if (
		!reserve ||
		!startup ||
		!projection ||
		!startup.consumption ||
		typeof reserve.claimed_ms !== "number" ||
		// Only the original reserve instance: its startup fixes generation 1 and this fence.
		input.generation !== 1 ||
		startup.startupRef !==
			`sandbox-${input.sandboxId}-executor-${input.resourceFence}` ||
		reserve.profile_digest !== input.profileDigest ||
		projection.bindingDigest !== input.bindingDigest ||
		projection.podUid !== input.podUid ||
		projection.hostKeyId !== input.hostKeyId ||
		startup.consumption.runnerEpoch !== input.runnerEpoch ||
		pvc?.resource?.uid !== input.pvcUid ||
		!(await evidenceCurrent(tx, evidence, reserve.claimed_ms))
	)
		return null;
	const { evidence: _evidence, ...binding } = input;
	// Replay compares the instance binding; fresh evidence of the same instance replays it.
	const receiptDigest = sessionSandboxReserveDigestV1({
		schemaVersion: 1,
		startupRef: startup.startupRef,
		...binding,
	});
	const receipt = {
		schemaVersion: 1 as const,
		startupRef: startup.startupRef,
		...binding,
		evidence,
	};
	const [existing] = await tx<{ id: string; receipt_digest: string }[]>`
		select id, receipt_digest from platform.session_sandbox_executor_promotions
		where sandbox_id = ${input.sandboxId} and session_generation = ${input.generation}
			and resource_fence = ${input.resourceFence}`;
	if (existing)
		return existing.receipt_digest === receiptDigest
			? { receiptId: existing.id, receiptDigest }
			: null;
	const receiptId = randomUUID();
	// The final write carries the evidence lifetime: a wait before it cannot commit expired evidence.
	const inserted = await tx<
		{ id: string }[]
	>`insert into platform.session_sandbox_executor_promotions
		(id, sandbox_id, conversation_id, session_generation, resource_fence, receipt, receipt_digest, created_at)
		select ${receiptId}::text, ${input.sandboxId}::text, ${input.sessionId}::text,
			${input.generation}::bigint, ${input.resourceFence}::bigint,
			${tx.json(receipt as unknown as Json)}::jsonb, ${receiptDigest}::text, clock_timestamp()
		where ${evidenceOpenSql(tx, evidence)}
		returning id`;
	return inserted.length === 1 ? { receiptId, receiptDigest } : null;
}
/** Resume the original allocation; a stopped Session is never given a reserve. */
export async function reserveSessionSandboxResumeBudgetV1(
	tx: Transaction,
	sandboxId: string,
): Promise<void> {
	const config = await lockBudget(tx);
	if (!config) return;
	const [row] = await tx<
		{ resources: SessionSandboxResourceBudgetV1; compute_released: boolean }[]
	>`select resources, compute_released from platform.session_sandbox_resource_charges where sandbox_id = ${sandboxId}`;
	if (!row?.compute_released) return;
	// An owned Session may resume even when aggregate deployment usage is high.
	await tx`update platform.session_sandbox_resource_charges set compute_released = false where sandbox_id = ${sandboxId}`;
}

export class SessionSandboxPreparationBudgetErrorV1 extends Error {
	constructor(
		readonly reason: "budget_configuration_unavailable" | "budget_exhausted",
		readonly retryDelayMs: number,
	) {
		super("Session Sandbox preparation is waiting for its deployment budget");
	}
}

/** Rechecks the deployment budget before an original Session preparation/recovery write. */
export async function reserveSessionSandboxPreparationBudgetV1(
	tx: Transaction,
	sandboxId: string,
	policy: SessionSandboxVerifiedPolicyV1,
	mode: "lock" | "snapshot" = "lock",
): Promise<void> {
	const config =
		mode === "lock"
			? await lockBudget(tx)
			: await readPreparationBudgetConfiguration(tx, mode);
	if (!config) return;
	if (policy.namespace !== config.namespace)
		throw new SessionSandboxPreparationBudgetErrorV1(
			"budget_configuration_unavailable",
			config.failureBackoffMs,
		);
	const [row] = await tx<
		{ resources: SessionSandboxResourceBudgetV1; compute_released: boolean }[]
	>`select resources, compute_released from platform.session_sandbox_resource_charges where sandbox_id = ${sandboxId}`;
	// Ordinary cold Sessions have no reserve charge. Preparation must continue
	// without creating an aggregate-budget admission record.
	if (!row) return;
	const approved = config.resourceCosts.find(
		(c) => c.resourceConfigurationHash === policy.resourceConfigurationHash,
	);
	if (!approved)
		throw new SessionSandboxPreparationBudgetErrorV1(
			"budget_configuration_unavailable",
			config.failureBackoffMs,
		);
	if (mode === "snapshot") return;
	const resources = {
		cpuMillis: Math.max(row.resources.cpuMillis, approved.resources.cpuMillis),
		memoryBytes: Math.max(
			row.resources.memoryBytes,
			approved.resources.memoryBytes,
		),
		storageBytes: Math.max(
			row.resources.storageBytes,
			approved.resources.storageBytes,
		),
	};
	// Preparation/recovery updates owned charge facts for observability; it does
	// not apply the deployment-wide reserve admission budget.
	await tx`update platform.session_sandbox_resource_charges set resources = ${tx.json(resources as unknown as Json)}, compute_released = false where sandbox_id = ${sandboxId}`;
}
/** Releases CPU/memory only after a durable stop receipt; retained PVC remains charged. */
export async function releaseSessionSandboxComputeBudgetV1(
	tx: Transaction,
	sandboxId: string,
): Promise<void> {
	await lockBudget(tx);
	await tx`update platform.session_sandbox_resource_charges ch set compute_released = true from platform.session_sandbox_allocations a where ch.sandbox_id = ${sandboxId} and a.sandbox_id = ch.sandbox_id and a.status = 'stopped' and a.desired_state = 'stopped' and exists(select 1 from platform.outbox_items o where o.scope_type = 'conversation' and o.scope_id = a.conversation_id and o.operation = 'conversation.sandbox.reconcile.v1' and o.payload->'lifecycle'->'stopReceipt'->>'sandboxId' = a.sandbox_id and o.payload->'lifecycle'->'stopReceipt'->>'sessionId' = a.conversation_id and o.payload->'lifecycle'->'stopReceipt'->>'targetGeneration' = a.session_generation::text and o.payload->'lifecycle'->'stopReceipt'->>'targetResourceFence' = a.resource_fence::text)`;
}

async function reservePreparationAvailable(
	tx: Transaction,
	config: SessionSandboxReserveConfigurationV1,
	profile: SessionSandboxReserveProfileV1,
) {
	const approved =
		config.profiles.find((p) => p.agentId === profile.agentId) ?? unavailable();
	const [count] = await tx<
		{ total: string; profile: string; preparing: string }[]
	>`select count(*)::text as total, count(*) filter(where profile_digest = ${profile.digest})::text as profile, count(*) filter(where status in ('preparing','unknown') or (status = 'retiring' and (exists(select 1 from jsonb_array_elements(operations) o where o->>'operation' = 'create' and o->>'writeCompletion' <> 'response') or executor_startup->'projection'->'create'->>'writeCompletion' = 'pending')))::text as preparing from platform.session_sandbox_reserves where status <> 'claimed' and retired_at is null`;
	if (
		!count ||
		Number(count.total) >= config.maximumReserves ||
		Number(count.profile) >= approved.maximum ||
		Number(count.preparing) >= config.maximumConcurrentCreates
	)
		return false;
	return true;
}

async function readReserveRefillDecision(
	tx: Transaction,
	config: SessionSandboxReserveConfigurationV1,
	profile: SessionSandboxReserveProfileV1,
	mode: "lock" | "snapshot",
) {
	const agentId = profile.agentId;
	const approved =
		config.profiles.find((p) => p.agentId === agentId) ?? unavailable();
	const statistics = await readReserveStatistics(tx, 60_000, agentId);
	const sample = statistics.profiles.find(
		(row) => row.profileDigest === profile.digest,
	);
	const active = await tx<
		{ sandbox_id: string }[]
	>`select sandbox_id from platform.session_sandbox_reserves where agent_id = ${agentId} and namespace = ${config.namespace} and profile_digest = ${profile.digest} and status in ('ready','preparing') and retired_at is null order by created_at desc, sandbox_id ${mode === "lock" ? tx`for update` : tx``}`;
	const [total] = await tx<
		{ count: string }[]
	>`select count(*)::text as count from platform.session_sandbox_reserves where status <> 'claimed' and retired_at is null`;
	const used = await usedBudget(tx, config.namespace);
	const capacity = Math.max(
		0,
		Math.min(
			config.maximumReserves - Number(total?.count ?? 0) + active.length,
			...(["cpuMillis", "memoryBytes", "storageBytes"] as const).map(
				(key) =>
					active.length +
					Math.floor(
						(config.totalBudget[key] - used[key]) / profile.resources[key],
					),
			),
		),
	);
	const target = Math.min(
		capacity,
		sessionSandboxReserveTargetV1({
			minimum: approved.minimum,
			maximum: approved.maximum,
			windowMs: statistics.windowMs,
			newSessionCount: sample?.newSessionCount ?? 0,
			replenishmentUpperBoundMs: sample?.replenishmentUpperBoundMs ?? null,
		}),
	);
	return { active, target, statistics };
}

async function readClaimableReserve(
	tx: Transaction,
	namespace: string,
	profile: SessionSandboxReserveProfileV1,
	mode: "snapshot" | "lock",
) {
	const rows = await tx<
		ReserveRow[]
	>`select * from platform.session_sandbox_reserves where agent_id = ${profile.agentId} and namespace = ${namespace} and profile_digest = ${profile.digest} and status = 'ready' and expires_at > clock_timestamp() and retired_at is null order by created_at ${mode === "lock" ? tx`for update skip locked` : tx``} limit 1`;
	const row = rows[0];
	if (
		row &&
		isDeepStrictEqual(row.profile, profile) &&
		canReadySessionSandboxReserveV1({
			checkpointWorkspace: Boolean(row.profile.policy.workspaceCheckpoint),
			status: "preparing",
			operations: row.operations,
			bootstrapReady: true,
			businessStateAbsent: true,
			executorStartup: row.executor_startup,
		})
	)
		return row;
	return undefined;
}

async function hasCurrentReserveOwnerAuthorityV1(
	tx: Transaction,
	agentId: string,
	directory: TaskUserDirectoryV1,
) {
	const [row] = await tx<
		{ management: AgentManagementStateV1; authorization_revision: string }[]
	>`
		select ${tx.unsafe(agentManagementStateJsonSql("a"))} as management, agent.authorization_revision
		from platform.agent_applications a join platform.agents agent on agent.id = a.agent_id where a.agent_id = ${agentId}`;
	if (!row) return false;
	const owners = await tx<{ owner_id: string }[]>`
		select owner_id from platform.agent_owners owners where owners.agent_id = ${agentId}
		and not exists(select 1 from platform.platform_user_disables disabled where disabled.user_id = owners.owner_id)
		order by owner_id limit 8`;
	for (const { owner_id } of owners) {
		const user = await resolveCurrentPersonalApiUserV1(
			directory,
			owner_id,
		).catch(() => null);
		if (
			user?.accountStatus === "active" &&
			captureTaskAuthorizationBoundaryV1({
				principal: { kind: "user", id: owner_id },
				channelId: "web",
				agent: row.management,
				agentAuthorizationRevision: row.authorization_revision,
				user,
			})
		)
			return true;
	}
	return false;
}
/** Evaluate the actual refill and due/owned reserve writers without claiming or charging anything. */
export async function readRecoveryReserveWriterV1(
	tx: Transaction,
	input: {
		namespace: string;
		configurationSha256: string;
		resourceHash: string;
		imageDigest: string;
		accepting: boolean;
		heldClaimSha256?: string;
		createAttemptSha256?: string;
		independentCodexExecutor?: boolean;
		workload?: SessionSandboxReserveWorkloadV1;
		templateBindingSha256s?: readonly string[];
		leaseOwner: string | null;
		workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
		directory?: TaskUserDirectoryV1;
	},
) {
	if (input.leaseOwner && input.createAttemptSha256) {
		// A late response is authorized by its durable original attempt, including after takeover or retirement.
		const attempts = await tx<
			{ profile_digest: string; attempt_id: string; fence: string }[]
		>`
			select r.profile_digest, op->>'attemptId' as attempt_id, op#>>'{writer,fence}' as fence
			from platform.session_sandbox_reserves r cross join lateral jsonb_array_elements(r.operations) op
			where r.namespace = ${input.namespace} and r.retired_at is null
			and r.status in ('preparing','unknown','retiring')
			and r.profile#>>'{policy,resourceConfigurationHash}' = ${input.resourceHash}
			and r.profile#>>'{policy,imageDigest}' = ${input.imageDigest}
			and op->>'operation' = 'create' and op->>'writeCompletion' = 'pending'
			and op->>'status' in ('pending','unknown') and op#>>'{writer,owner}' = ${input.leaseOwner}
			order by r.updated_at desc, r.sandbox_id, op->>'attemptId' limit 64`;
		const original = attempts.find(
			({ attempt_id, fence }) =>
				sessionRecoveryClaimSha256V1(attempt_id, fence) ===
				input.createAttemptSha256,
		);
		if (original)
			return {
				kind: "reserve-create",
				profileDigest: original.profile_digest,
				attemptSha256: input.createAttemptSha256,
			};
	}
	const [row] = await tx<{ configuration: StoredReservePolicy }[]>`
		select configuration from platform.session_sandbox_budgets where namespace = ${input.namespace}`;
	if (!row) return undefined;
	const { policy, effective } = decodeReservePolicy(row.configuration);
	if (
		!policy.enabled ||
		sessionSandboxReserveDigestV1(policy) !== input.configurationSha256
	)
		return undefined;
	for (const profile of policy.profiles.filter(
		(profile) =>
			profile.resourceConfigurationHash === input.resourceHash &&
			profile.imageDigest === input.imageDigest,
	)) {
		const current = await readCurrentSessionSandboxReserveProfileV1(
			tx,
			profile.agentId,
			policy,
			input.workspaceCheckpointProfile,
			"snapshot",
		);
		if (!current) continue;
		if (!input.leaseOwner) {
			if (
				input.accepting &&
				input.directory &&
				!(await usesPersonalRuntimeAdmissionV1(tx, profile.agentId)) &&
				(await readClaimableReserve(
					tx,
					policy.namespace,
					current.profile,
					"snapshot",
				)) &&
				(await hasCurrentReserveOwnerAuthorityV1(
					tx,
					profile.agentId,
					input.directory,
				))
			)
				return { kind: "api-ready", profileDigest: current.profile.digest };
			continue;
		}
		if (
			!input.workload ||
			!input.templateBindingSha256s?.includes(
				sessionSandboxReserveDigestV1([
					profile.agentId,
					current.modelProjection.standardTemplateBinding,
				]),
			) ||
			!standardSessionSandboxReserveFitsWorkloadV1(
				current.profile,
				input.workload,
			) ||
			input.independentCodexExecutor === undefined ||
			!standardSessionSandboxReserveSupportsDriverV1(
				current.modelProjection.standardTemplateBinding?.driver,
				input.independentCodexExecutor,
			)
		)
			continue;
		// The standard adapter never continues an independent executor startup.
		const leases = await tx<
			{
				sandbox_id: string;
				delivery_fence: string;
				lease_owner: string | null;
				due: boolean;
			}[]
		>`
			select sandbox_id, delivery_fence::text, lease_owner,
				(lease_expires_at is null or lease_expires_at <= transaction_timestamp()) as due
			from platform.session_sandbox_reserves where
			agent_id = ${profile.agentId} and profile_digest = ${current.profile.digest} and namespace = ${policy.namespace}
			and retired_at is null and status = 'preparing' and expires_at > transaction_timestamp()
			and executor_startup is null
			and not exists (select 1 from jsonb_array_elements(operations) op where
				op->>'operation' = 'create' and (op->>'writeCompletion' is distinct from 'response' or op->>'status' is distinct from 'confirmed'))
			and ((${input.accepting} and (lease_expires_at is null or lease_expires_at <= transaction_timestamp()))
				or (${Boolean(input.heldClaimSha256)} and lease_owner = ${input.leaseOwner} and delivery_fence > 0
					and lease_expires_at > transaction_timestamp() and
					jsonb_array_length(operations) = ${sessionSandboxReserveResourceKindsV1.length}::integer -
					(case when jsonb_typeof(profile#>'{policy,workspaceCheckpoint}') = 'object' then 1 else 0 end)))
			order by sandbox_id limit 64`;
		const lease = leases.find(
			(candidate) =>
				candidate.due ||
				sessionRecoveryClaimSha256V1(
					candidate.sandbox_id,
					candidate.delivery_fence,
				) === input.heldClaimSha256,
		);
		if (lease)
			return {
				kind: "reserve-lease",
				profileDigest: current.profile.digest,
				lease: {
					sandbox_id: lease.sandbox_id,
					delivery_fence: lease.delivery_fence,
					lease_owner: lease.lease_owner,
					due: lease.due,
				},
			};
		if (input.accepting) {
			const { target, active } = await readReserveRefillDecision(
				tx,
				effective,
				current.profile,
				"snapshot",
			);
			if (
				active.length < target &&
				(await reservePreparationAvailable(tx, effective, current.profile)) &&
				sessionSandboxBudgetFitsV1(
					effective.totalBudget,
					await usedBudget(tx, effective.namespace),
					current.profile.resources,
				)
			)
				return {
					kind: "refill",
					profileDigest: current.profile.digest,
					target,
					current: active.length,
				};
		}
	}
	return undefined;
}

/** Worker #3778 consumes this independent conditional store; it never receives business principals or credentials. */
export class PostgresSessionSandboxReserveStoreV1 {
	readonly #client: ReturnType<typeof postgres>;
	readonly #ownsClient: boolean;
	readonly #configuration: SessionSandboxReserveConfigurationV1;
	readonly #workspaceCheckpointProfile:
		| WorkspaceCheckpointPodProfileV1
		| undefined;
	constructor(
		options: {
			databaseUrl: string;
			configuration: SessionSandboxReserveConfigurationV1;
			workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
		},
		borrowedClient?: ReturnType<typeof postgres>,
	) {
		this.#workspaceCheckpointProfile = options.workspaceCheckpointProfile;
		this.#configuration = parseSessionSandboxReserveConfigurationV1(
			options.configuration,
		);
		this.#ownsClient = !borrowedClient;
		this.#client = borrowedClient ?? postgres(options.databaseUrl, { max: 5 });
	}
	async applyConfiguration(): Promise<void> {
		await this.#client.begin(async (tx) => {
			await applyReserveConfiguration(tx, this.#configuration);
		});
	}

	async #readConfiguration(tx: Transaction) {
		const [row] = await tx<{ configuration: StoredReservePolicy }[]>`
			select configuration from platform.session_sandbox_budgets where namespace = ${this.#configuration.namespace}`;
		return row
			? decodeReservePolicy(row.configuration).policy
			: this.#configuration;
	}

	async close() {
		if (this.#ownsClient) await this.#client.end();
	}
	async list(): Promise<
		readonly {
			sandboxId: string;
			agentId: string;
			profileDigest: string;
			status: SessionSandboxReserveStatusV1;
			expiresAt: Date;
			createdAt: Date;
			updatedAt: Date;
		}[]
	> {
		let page = await this.listPage({ limit: 100 });
		const items = [...page.items];
		while (page.nextCursor !== null) {
			page = await this.listPage({ cursor: page.nextCursor, limit: 100 });
			items.push(...page.items);
		}
		return items;
	}
	async listPage(
		input: { readonly cursor?: string; readonly limit?: number } = {},
	) {
		const limit = input.limit === undefined ? 100 : input.limit;
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) unavailable();
		const cursor = input.cursor ?? "";
		const rows = await this.#client<
			{
				sandboxId: string;
				agentId: string;
				profileDigest: string;
				status: SessionSandboxReserveStatusV1;
				expiresAt: Date;
				createdAt: Date;
				updatedAt: Date;
			}[]
		>`select sandbox_id as "sandboxId", agent_id as "agentId", profile_digest as "profileDigest", status, expires_at as "expiresAt", created_at as "createdAt", updated_at as "updatedAt" from platform.session_sandbox_reserves where status <> 'claimed' and retired_at is null and (${cursor} = '' or sandbox_id > ${cursor}) order by sandbox_id limit ${limit + 1}`;
		const hasMore = rows.length > limit;
		const items = hasMore ? rows.slice(0, limit) : rows;
		const last = items.at(-1);
		return { items, nextCursor: hasMore && last ? last.sandboxId : null };
	}
	async inspect(
		sandboxId: string,
	): Promise<SessionSandboxReserveInspectionV1 | null> {
		return this.#client.begin(async (tx) => {
			const [row] = await tx<ReserveRow[]>`
				select * from platform.session_sandbox_reserves
				where sandbox_id = ${sandboxId} and retired_at is null`;
			if (!row) return null;
			const current = await readCurrentSessionSandboxReserveProfileV1(
				tx,
				row.agent_id,
				await this.#readConfiguration(tx),
				this.#workspaceCheckpointProfile,
			);
			return {
				sandboxId: row.sandbox_id,
				sessionId: row.session_id,
				agentId: row.agent_id,
				generation: 1,
				resourceFence: 1,
				status: row.status,
				profile: row.profile,
				operations: row.operations,
				expiresAt: row.expires_at,
				deployment: current?.deployment ?? null,
				modelProjection: current?.modelProjection ?? null,
				currentProfileDigest: current?.profile.digest ?? null,
				executorStartup: row.executor_startup,
				readFence: Number(row.delivery_fence),
			};
		});
	}
	/** Keep a verified ready reserve alive while this Worker is healthy. */
	async refreshReady(
		sandboxId: string,
		ttlMs: number,
		proof?: {
			readonly readFence: number;
			readonly instanceEvidence: SessionSandboxInstanceEvidenceV1;
		},
	): Promise<boolean> {
		if (!sandboxId || !Number.isSafeInteger(ttlMs) || ttlMs < 1) unavailable();
		return this.#client.begin(async (tx) => {
			const [hint] = proof
				? await tx<
						{ agent_id: string }[]
					>`select agent_id from platform.session_sandbox_reserves where sandbox_id=${sandboxId}`
				: [];
			const current = hint
				? await readCurrentSessionSandboxReserveProfileV1(
						tx,
						hint.agent_id,
						this.#configuration,
						this.#workspaceCheckpointProfile,
					)
				: null;
			await lockBudget(tx, this.#configuration);
			if (proof) {
				const [row] = await tx<
					ReserveRow[]
				>`select * from platform.session_sandbox_reserves where sandbox_id=${sandboxId} and status='ready' and retired_at is null for update`;
				const consumed = row?.executor_startup?.consumption;
				if (
					!row ||
					!consumed ||
					!current ||
					current.profile.digest !== row.profile_digest ||
					proof.readFence !== Number(row.delivery_fence) ||
					!reserveEvidenceMatches(
						proof.instanceEvidence,
						sandboxId,
						{ deliveryFence: proof.readFence },
						consumed,
					) ||
					!canReadySessionSandboxReserveV1({
						checkpointWorkspace: Boolean(
							row.profile.policy.workspaceCheckpoint,
						),
						status: "preparing",
						operations: row.operations,
						executorStartup: row.executor_startup,
						bootstrapReady: true,
						businessStateAbsent: true,
					})
				)
					return false;
				const written =
					await tx`update platform.session_sandbox_reserves set expires_at=clock_timestamp()+${ttlMs}*interval '1 millisecond', updated_at=clock_timestamp()
					where sandbox_id=${sandboxId} and status='ready' and retired_at is null and expires_at>clock_timestamp()
					and delivery_fence=${proof.readFence} and ${evidenceOpenSql(tx, proof.instanceEvidence)} returning sandbox_id`;
				return written.length === 1;
			}
			const rows = await tx`
				update platform.session_sandbox_reserves
				set expires_at = clock_timestamp() + ${ttlMs} * interval '1 millisecond',
					updated_at = clock_timestamp()
				where sandbox_id = ${sandboxId}
					and status = 'ready'
					and executor_startup is null
					and retired_at is null
					and expires_at > clock_timestamp()
				returning sandbox_id`;
			return rows.length === 1;
		});
	}
	async statistics(input: { readonly windowMs: number }) {
		if (!Number.isSafeInteger(input.windowMs) || input.windowMs < 1)
			unavailable();
		return this.#client.begin(async (tx) => {
			const { observedAt, profiles: rows } = await readReserveStatistics(
				tx,
				input.windowMs,
			);
			const configuration = await this.#readConfiguration(tx);
			const currentDigests = new Map<string, string | null>();
			for (const agentId of [
				...new Set([
					...rows.map((row) => row.agentId),
					...configuration.profiles.map((profile) => profile.agentId),
				]),
			].sort()) {
				const current = await readCurrentSessionSandboxReserveProfileV1(
					tx,
					agentId,
					configuration,
					this.#workspaceCheckpointProfile,
				);
				currentDigests.set(agentId, current?.profile.digest ?? null);
			}
			const profiles = rows.map((row) => ({
				...row,
				currentProfileDigest: currentDigests.get(row.agentId) ?? null,
				newSessionCount: Number(row.newSessionCount),
				claimedCount: Number(row.claimedCount),
			}));
			for (const [agentId, currentProfileDigest] of currentDigests) {
				if (
					currentProfileDigest &&
					!profiles.some(
						(profile) =>
							profile.agentId === agentId &&
							profile.profileDigest === currentProfileDigest,
					)
				) {
					profiles.push({
						agentId,
						profileDigest: currentProfileDigest,
						currentProfileDigest,
						newSessionCount: 0,
						claimedCount: 0,
						replenishmentCount: 0,
						replenishmentUpperBoundMs: null,
					});
				}
			}
			return {
				observedAt,
				windowMs: input.windowMs,
				profiles,
			};
		});
	}
	/** Bounded aggregate for monitoring; never used to reject ordinary Sessions. */
	async usage() {
		return this.#client.begin(async (tx) => {
			const [charges] = await tx<
				{ cpu: string; memory: string; storage: string }[]
			>`
				select coalesce(sum(case when compute_released or released then 0 else (resources->>'cpuMillis')::bigint end), 0)::text as cpu,
				coalesce(sum(case when compute_released or released then 0 else (resources->>'memoryBytes')::bigint end), 0)::text as memory,
				coalesce(sum(case when released then 0 else (resources->>'storageBytes')::bigint end), 0)::text as storage
				from platform.session_sandbox_resource_charges where namespace = ${this.#configuration.namespace}`;
			const [sessions] = await tx<{ count: string }[]>`
				select count(*)::text as count from platform.session_sandbox_allocations
				where namespace = ${this.#configuration.namespace}`;
			const [reserves] = await tx<{ count: string; claimed: string }[]>`
				select count(*) filter (where status <> 'claimed' and retired_at is null)::text as count,
				count(*) filter (where status = 'claimed' and retired_at is null)::text as claimed
				from platform.session_sandbox_reserves where namespace = ${this.#configuration.namespace}`;
			const [unknown] = await tx<{ count: string }[]>`
				select count(*)::text as count from platform.session_sandbox_allocations a
				where a.namespace = ${this.#configuration.namespace}
				and not exists (select 1 from platform.session_sandbox_resource_charges ch where ch.sandbox_id = a.sandbox_id)`;
			return {
				cpuMillis: Number(charges?.cpu ?? 0),
				memoryBytes: Number(charges?.memory ?? 0),
				storageBytes: Number(charges?.storage ?? 0),
				sessionCount: Number(sessions?.count ?? 0),
				reserveCount: Number(reserves?.count ?? 0),
				claimedReserveCount: Number(reserves?.claimed ?? 0),
				usageUnknownAllocationCount: Number(unknown?.count ?? 0),
			};
		});
	}
	async renewLease(
		lease: SessionSandboxReserveLeaseV1,
		leaseDurationMs: number,
	): Promise<boolean> {
		if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1)
			unavailable();
		return this.#mutate(lease, async (tx, row) => {
			await tx`update platform.session_sandbox_reserves set lease_expires_at = clock_timestamp() + ${leaseDurationMs} * interval '1 millisecond' where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}

	async prepare(agentId: string): Promise<string | null> {
		return this.#client.begin(async (tx) => {
			const current = await readCurrentSessionSandboxReserveProfileV1(
				tx,
				agentId,
				this.#configuration,
				this.#workspaceCheckpointProfile,
			);
			const config = await lockBudget(tx, this.#configuration);
			if (!current || !config?.enabled) return null;
			return this.#prepare(tx, config, current.profile);
		});
	}
	async #prepare(
		tx: Transaction,
		config: SessionSandboxReserveConfigurationV1,
		profile: SessionSandboxReserveProfileV1,
	): Promise<string | null> {
		if (!(await reservePreparationAvailable(tx, config, profile))) return null;
		const sandboxId = randomUUID();
		const sessionId = randomUUID();
		await charge(tx, config, sandboxId, profile.resources);
		await tx`insert into platform.session_sandbox_reserves (sandbox_id, session_id, agent_id, namespace, profile_digest, profile, status, operations, expires_at, created_at, updated_at) values (${sandboxId}, ${sessionId}, ${profile.agentId}, ${config.namespace}, ${profile.digest}, ${tx.json(profile as unknown as Json)}, 'preparing', '[]', clock_timestamp() + ${config.ttlMs} * interval '1 millisecond', clock_timestamp(), clock_timestamp())`;
		return sandboxId;
	}
	/** One locked decision owns the target, cooldown, retire CAS and refill across Worker restarts. */
	async reconcileCapacity(
		agentId: string,
	): Promise<{ target: number; prepared: number; retired: number }> {
		return this.#client.begin(async (tx) => {
			const current = await readCurrentSessionSandboxReserveProfileV1(
				tx,
				agentId,
				this.#configuration,
				this.#workspaceCheckpointProfile,
			);
			const config = await lockBudget(tx, this.#configuration);
			if (!current || !config?.enabled)
				return { target: 0, prepared: 0, retired: 0 };
			const { active, target, statistics } = await readReserveRefillDecision(
				tx,
				config,
				current.profile,
				"lock",
			);
			const [budget] = await tx<
				{ reserve_sizing: Record<string, ReserveSizing> }[]
			>`select reserve_sizing from platform.session_sandbox_budgets where namespace = ${config.namespace}`;
			const sizing = budget?.reserve_sizing ?? {};
			const previous = sizing[agentId];
			const time = statistics.observedAt.getTime();
			const low = active.length > target;
			const lowSince = low
				? previous?.profileDigest === current.profile.digest &&
					previous.lowSince !== null &&
					previous.lowTarget !== null &&
					target === previous.lowTarget
					? previous.lowSince
					: time
				: null;
			sizing[agentId] = {
				profileDigest: current.profile.digest,
				target,
				lowTarget: low ? target : null,
				lowSince,
			};
			await tx`update platform.session_sandbox_budgets set reserve_sizing = ${tx.json(sizing as unknown as Json)} where namespace = ${config.namespace}`;
			let retired = 0;
			if (lowSince !== null && time - lowSince >= config.cooldownMs) {
				for (const row of active.slice(0, active.length - target)) {
					if (await retireReserve(tx, row.sandbox_id)) retired++;
				}
			}
			const prepared =
				active.length < target &&
				(await this.#prepare(tx, config, current.profile))
					? 1
					: 0;
			return { target, prepared, retired };
		});
	}
	async claimLease(input: {
		sandboxId: string;
		workerId: string;
		leaseDurationMs: number;
	}): Promise<SessionSandboxReserveWorkerClaimV1 | null> {
		if (
			!input.workerId ||
			!Number.isSafeInteger(input.leaseDurationMs) ||
			input.leaseDurationMs < 1
		)
			unavailable();
		return this.#client.begin(async (tx) => {
			const [hint] = await tx<
				{ agent_id: string }[]
			>`select agent_id from platform.session_sandbox_reserves where sandbox_id = ${input.sandboxId}`;
			if (!hint) return null;
			const current = await readCurrentSessionSandboxReserveProfileV1(
				tx,
				hint.agent_id,
				this.#configuration,
				this.#workspaceCheckpointProfile,
			);
			await lockBudget(tx, this.#configuration);
			const [row] = await tx<
				ReserveRow[]
			>`update platform.session_sandbox_reserves set lease_owner = ${input.workerId}, lease_expires_at = clock_timestamp() + ${input.leaseDurationMs} * interval '1 millisecond', delivery_fence = delivery_fence + 1, updated_at = clock_timestamp() where sandbox_id = ${input.sandboxId} and status in ('preparing','unknown','retiring') and retired_at is null and (lease_expires_at is null or lease_expires_at <= clock_timestamp()) and (status = 'retiring' or (profile_digest = ${current?.profile.digest ?? ""} and expires_at > clock_timestamp())) returning *`;
			if (!row) return null;
			return {
				sandboxId: row.sandbox_id,
				sessionId: row.session_id,
				agentId: row.agent_id,
				generation: 1,
				resourceFence: 1,
				status: row.status,
				profile: row.profile,
				operations: row.operations,
				expiresAt: row.expires_at,
				leaseOwner: input.workerId,
				deliveryFence: Number(row.delivery_fence),
				deployment: current?.deployment ?? null,
				modelProjection: current?.modelProjection ?? null,
				executorStartup: row.executor_startup,
			};
		});
	}
	async #mutate<T = boolean>(
		lease: SessionSandboxReserveLeaseV1,
		action: (tx: Transaction, row: ReserveRow) => Promise<T | false>,
	): Promise<T | false> {
		return this.#client.begin(async (tx) => {
			await lockBudget(tx, this.#configuration);
			const [row] = await tx<
				ReserveRow[]
			>`select * from platform.session_sandbox_reserves where sandbox_id = ${lease.sandboxId} and lease_owner = ${lease.leaseOwner} and delivery_fence = ${lease.deliveryFence} and lease_expires_at > clock_timestamp() and status <> 'claimed' and retired_at is null for update`;
			if (!row) return false;
			return action(tx, row);
		}) as Promise<T | false>;
	}
	async recordIntent(
		lease: SessionSandboxReserveLeaseV1,
		operation: SessionSandboxReserveOperationInputV1,
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			const sameOperation = row.operations.filter(
				(o) => o.kind === operation.kind && o.operation === operation.operation,
			);
			if (
				!sessionSandboxReserveResourceKindsV1.includes(operation.kind) ||
				operation.status !== "pending" ||
				operation.absent ||
				!operation.attemptId ||
				operation.name !== `sandbox-${row.sandbox_id}` ||
				row.operations.some((o) => o.attemptId === operation.attemptId)
			)
				return false;
			if (
				sameOperation.some(
					(o) =>
						operation.operation !== "delete" ||
						o.status !== "rejected" ||
						o.writeCompletion !== "response",
				)
			)
				return false;
			if (
				operation.operation === "delete" &&
				(sameOperation.length >= 3 ||
					sameOperation.some(
						(prior) =>
							prior.resource?.resourceVersion ===
							operation.resource?.resourceVersion,
					))
			)
				return false;
			if (
				operation.operation === "create"
					? row.status === "retiring" || operation.resource !== null
					: row.status !== "retiring" ||
						!operation.resource ||
						!operation.resource.uid ||
						!operation.resource.resourceVersion ||
						operation.resource.kind !== operation.kind ||
						operation.resource.name !== operation.name ||
						operation.resource.namespace !== row.namespace ||
						!row.operations.some(
							(o) =>
								o.operation === "create" &&
								o.status === "confirmed" &&
								o.writeCompletion === "response" &&
								isDeepStrictEqual(o.resource, operation.resource),
						)
			)
				return false;
			const intent: SessionSandboxReserveOperationV1 = {
				...operation,
				writeCompletion: "pending",
				writer: { owner: lease.leaseOwner, fence: lease.deliveryFence },
			};
			await tx`update platform.session_sandbox_reserves set operations = ${tx.json([...row.operations, intent] as unknown as Json)}, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}
	async recordResult(
		lease: SessionSandboxReserveLeaseV1,
		operation: SessionSandboxReserveOperationInputV1,
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			const before = row.operations.find(
				(o) => o.attemptId === operation.attemptId,
			);
			if (
				!before ||
				before.writer.owner !== lease.leaseOwner ||
				before.writer.fence !== lease.deliveryFence ||
				before.writeCompletion !== "pending" ||
				!["pending", "unknown"].includes(before.status) ||
				operation.status !== "unknown" ||
				operation.absent ||
				before.operation !== operation.operation ||
				before.kind !== operation.kind ||
				before.name !== operation.name
			)
				return false;
			if (
				operation.resource &&
				(operation.resource.kind !== operation.kind ||
					operation.resource.name !== operation.name ||
					operation.resource.namespace !== row.namespace ||
					!operation.resource.uid ||
					!operation.resource.resourceVersion)
			)
				return false;
			// A create absence never proves the attempt has finished. Only observed UID or definite create rejection does.
			if (
				operation.operation === "create" &&
				(operation.absent || operation.status !== "unknown")
			)
				return false;
			if (
				operation.operation === "delete" &&
				!isDeepStrictEqual(operation.resource, before.resource)
			)
				return false;
			const operations = row.operations.map((o) =>
				o.attemptId === operation.attemptId
					? {
							...operation,
							writer: before.writer,
							writeCompletion: before.writeCompletion,
						}
					: o,
			);
			await tx`update platform.session_sandbox_reserves set operations = ${tx.json(operations as unknown as Json)}, status = case when status = 'retiring' then status when ${operation.status} = 'unknown' then 'unknown' else status end, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}

	async recordCreateResponse(
		lease: SessionSandboxReserveLeaseV1,
		input: {
			attemptId: string;
			response: "created" | "rejected";
			resource: SessionSandboxResourceIdentityV1 | null;
		},
	): Promise<boolean> {
		return this.#client.begin(async (tx) => {
			await lockBudget(tx);
			const [row] = await tx<
				ReserveRow[]
			>`select * from platform.session_sandbox_reserves where sandbox_id = ${lease.sandboxId} and status in ('preparing','unknown','retiring') and retired_at is null for update`;
			const before = row?.operations.find(
				(o) => o.attemptId === input.attemptId,
			);
			if (
				!row ||
				!before ||
				before.operation !== "create" ||
				before.writeCompletion !== "pending" ||
				before.writer.owner !== lease.leaseOwner ||
				before.writer.fence !== lease.deliveryFence ||
				!["pending", "unknown"].includes(before.status)
			)
				return false;
			if (
				input.response === "created"
					? !input.resource ||
						input.resource.kind !== before.kind ||
						input.resource.name !== before.name ||
						input.resource.namespace !== row.namespace ||
						!input.resource.uid ||
						!input.resource.resourceVersion ||
						(before.resource && before.resource.uid !== input.resource.uid)
					: input.resource !== null || before.resource !== null
			)
				return false;
			const completed: SessionSandboxReserveOperationV1 = {
				...before,
				status: input.response === "created" ? "confirmed" : "rejected",
				resource: input.resource,
				writeCompletion: "response",
			};
			const operations = row.operations.map((o) =>
				o.attemptId === before.attemptId ? completed : o,
			);
			const settled =
				operations.every(
					(operation) => operation.writeCompletion === "response",
				) && sessionSandboxReserveExecutorSettledV1(row.executor_startup);
			const status =
				row.status === "unknown" && settled ? "preparing" : row.status;
			await tx`update platform.session_sandbox_reserves set operations = ${tx.json(operations as unknown as Json)}, status = ${status}, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}

	async recordDeleteResponse(
		lease: SessionSandboxReserveLeaseV1,
		input: {
			attemptId: string;
			response: SessionSandboxReserveDeleteResponseV1;
			resource: SessionSandboxResourceIdentityV1;
		},
	): Promise<boolean> {
		return this.#client.begin(async (tx) => {
			await lockBudget(tx);
			const [row] = await tx<ReserveRow[]>`
				select * from platform.session_sandbox_reserves
				where sandbox_id = ${lease.sandboxId}
					and status = 'retiring' and retired_at is null
				for update`;
			const before = row?.operations.find(
				(operation) => operation.attemptId === input.attemptId,
			);
			if (
				!row ||
				before?.operation !== "delete" ||
				before.writeCompletion !== "pending" ||
				!before.resource ||
				before.writer.owner !== lease.leaseOwner ||
				before.writer.fence !== lease.deliveryFence ||
				!isDeepStrictEqual(before.resource, input.resource)
			)
				return false;
			const completed: SessionSandboxReserveOperationV1 = {
				...before,
				status: input.response === "rejected" ? "rejected" : "confirmed",
				absent: input.response === "absent",
				writeCompletion: "response",
			};
			await tx`update platform.session_sandbox_reserves set operations = ${tx.json(row.operations.map((operation) => (operation.attemptId === before.attemptId ? completed : operation)) as unknown as Json)}, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}

	/** GET absence is release evidence only after the original DELETE response settles. */
	async recordDeleteObservation(
		lease: SessionSandboxReserveLeaseV1,
		input: { readonly attemptId: string },
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			const before = row.operations.find(
				(operation) => operation.attemptId === input.attemptId,
			);
			if (
				row.status !== "retiring" ||
				before?.operation !== "delete" ||
				before.absent ||
				!before.resource ||
				before.writeCompletion !== "response" ||
				!["confirmed", "rejected"].includes(before.status)
			)
				return false;
			if (
				row.operations.some(
					(operation) =>
						operation !== before &&
						operation.operation === "delete" &&
						operation.kind === before.kind &&
						(operation.status !== "rejected" ||
							operation.writeCompletion !== "response"),
				)
			)
				return false;
			const observed: SessionSandboxReserveOperationV1 = {
				...before,
				status: "confirmed",
				absent: true,
			};
			await tx`update platform.session_sandbox_reserves set operations = ${tx.json(row.operations.map((operation) => (operation.attemptId === before.attemptId ? observed : operation)) as unknown as Json)}, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}

	async recordObservation(
		lease: SessionSandboxReserveLeaseV1,
		resource: SessionSandboxResourceIdentityV1,
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			const before = row.operations.find(
				(o) => o.operation === "create" && o.kind === resource.kind,
			);
			if (
				!before ||
				!resource.uid ||
				!resource.resourceVersion ||
				resource.namespace !== row.namespace ||
				resource.name !== before.name ||
				(before.resource && before.resource.uid !== resource.uid) ||
				before.status === "rejected" ||
				row.operations.some(
					(o) =>
						o.operation === "delete" &&
						o.kind === resource.kind &&
						(o.status !== "rejected" || o.writeCompletion !== "response"),
				)
			)
				return false;
			const observed: SessionSandboxReserveOperationV1 = {
				...before,
				resource,
				status: before.writeCompletion === "response" ? "confirmed" : "unknown",
			};
			await tx`update platform.session_sandbox_reserves set operations = ${tx.json(row.operations.map((o) => (o.attemptId === before.attemptId ? observed : o)) as unknown as Json)}, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}

	async #writeExecutor(
		tx: Transaction,
		row: ReserveRow,
		startup: SessionSandboxReserveExecutorStartupV1,
		status: SessionSandboxReserveStatusV1 = row.status,
		evidence?: SessionSandboxInstanceEvidenceV1,
		intentLease?: SessionSandboxReserveLeaseV1,
	): Promise<boolean> {
		const written = intentLease
			? await tx`update platform.session_sandbox_reserves set executor_startup=${tx.json(startup as unknown as Json)}, status=${status}, updated_at=clock_timestamp()
				where sandbox_id=${row.sandbox_id} and status='preparing' and lease_owner=${intentLease.leaseOwner}
				and delivery_fence=${intentLease.deliveryFence} and lease_expires_at>clock_timestamp()
				and ${startup.deadlineMs}::float8>extract(epoch from clock_timestamp())*1000 returning sandbox_id`
			: evidence
				? await tx`update platform.session_sandbox_reserves set executor_startup = ${tx.json(startup as unknown as Json)}, status = ${status}, updated_at = clock_timestamp()
				where sandbox_id = ${row.sandbox_id} and ${evidenceOpenSql(tx, evidence)}
					and ${startup.deadlineMs}::float8 > extract(epoch from clock_timestamp()) * 1000
				returning sandbox_id`
				: await tx`update platform.session_sandbox_reserves set executor_startup = ${tx.json(startup as unknown as Json)}, status = ${status}, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id} returning sandbox_id`;
		return written.length === 1;
	}
	async #beforeExecutorDeadline(
		tx: Transaction,
		startup: SessionSandboxReserveExecutorStartupV1,
	): Promise<boolean> {
		const [clock] = await tx<{ open: boolean }[]>`
			select ${startup.deadlineMs}::float8 > extract(epoch from clock_timestamp()) * 1000 as open`;
		return clock?.open === true;
	}
	/**
	 * Freeze the startup ref and absolute deadline from the database clock before
	 * the reserve Pod create intent. Retries return the original deadline.
	 */
	async recordExecutorStartup(
		lease: SessionSandboxReserveLeaseV1,
		input: { readonly timeoutMs: number },
	): Promise<number | null> {
		if (
			!Number.isSafeInteger(input.timeoutMs) ||
			input.timeoutMs < 1000 ||
			input.timeoutMs > 900_000
		)
			throw new TypeError("Invalid executor startup timeout");
		const deadline = await this.#mutate<number>(lease, async (tx, row) => {
			const startupRef = sessionSandboxReserveExecutorStartupRefV1(
				row.sandbox_id,
			);
			const existing = row.executor_startup;
			if (existing)
				return existing.startupRef === startupRef ? existing.deadlineMs : false;
			if (
				row.status !== "preparing" ||
				row.operations.some((operation) => operation.kind === "Pod")
			)
				return false;
			const [clock] = await tx<{ deadline_ms: number }[]>`
				select floor(extract(epoch from clock_timestamp()) * 1000)::float8 + ${input.timeoutMs}::float8 as deadline_ms`;
			const deadlineMs = clock?.deadline_ms;
			if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs))
				return false;
			await this.#writeExecutor(tx, row, {
				schemaVersion: 1,
				startupRef,
				deadlineMs,
				writer: { owner: lease.leaseOwner, fence: lease.deliveryFence },
				projection: null,
				consumption: null,
			});
			return deadlineMs;
		});
		return deadline === false ? null : deadline;
	}

	/** Reserve-owned subset of the existing V2 ledger, committed before any identity delivery. */
	async transitionExecutorReserveInstanceV2(
		lease: SessionSandboxReserveLeaseV1,
		mutation: ExecutorInstanceMutationV2,
		podIntent?: SessionSandboxReserveOperationInputV1,
	): Promise<{ state: ExecutorInstanceStateV2; permit: boolean } | null> {
		const decision = await this.#mutate(lease, async (tx, row) => {
			if (!["read", "prepare", "pod-create", "bind"].includes(mutation.kind))
				return false;
			if (mutation.kind !== "read" && row.status !== "preparing") return false;
			const original = row.executor_startup;
			await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`agent-infra/executor-instance-v2/${row.namespace}`},0))`;
			// Grant the resource create and advance V2 in one commit; an expired grant leaves neither half pending.
			if (
				mutation.kind === "pod-create"
					? podIntent?.kind !== "Pod" ||
						podIntent.operation !== "create" ||
						podIntent.name !== `sandbox-${row.sandbox_id}` ||
						podIntent.status !== "pending" ||
						podIntent.resource !== null ||
						podIntent.absent ||
						!boundedText(podIntent.attemptId) ||
						podIntent.attemptId === original?.instance?.attemptId ||
						row.operations.some(
							(o) => o.kind === "Pod" || o.attemptId === podIntent.attemptId,
						)
					: podIntent !== undefined
			)
				return false;
			if (original && !original.instance) return false;
			if (
				!original &&
				(mutation.kind !== "prepare" ||
					row.operations.some((o) => o.kind === "Pod"))
			)
				return false;
			const business =
				await tx`select 1 from platform.conversations where id=${row.session_id}
				union all select 1 from platform.session_sandbox_allocations where sandbox_id=${row.sandbox_id}`;
			if (business.length) return false;
			if (
				mutation.kind === "bind" &&
				mutation.resources.some(
					(resource) =>
						!row.operations.some(
							(o) =>
								o.operation === "create" &&
								o.kind === resource.kind &&
								o.status === "confirmed" &&
								o.writeCompletion === "response" &&
								o.resource?.uid === resource.uid &&
								o.resource.namespace === resource.namespace &&
								o.resource.name === resource.name,
						),
				)
			)
				return false;
			const [clock] = await tx<
				{ now: number }[]
			>`select floor(extract(epoch from clock_timestamp()) * 1000)::float8 as now`;
			if (!clock) return false;
			const next = transitionExecutorInstanceV2({
				state: original?.instance ?? null,
				mutation,
				authority: {
					namespace: row.namespace,
					podName: `sandbox-${row.sandbox_id}`,
					sandboxId: row.sandbox_id,
					generation: 1,
					resourceFence: 1,
					configurationRevision: row.profile.policy.configurationRevision,
					imageDigest: row.profile.policy.imageDigest,
					now: clock.now,
					hasUnresolvedExecution: false,
					proofVerified: false,
				},
			});
			if (!next) return false;
			const state = ExecutorInstanceStateV2Schema.parse(next.state);
			const startup = {
				schemaVersion: 1 as const,
				startupRef: state.startupRef,
				deadlineMs: state.expiresAt,
				writer: original?.writer ?? {
					owner: lease.leaseOwner,
					fence: lease.deliveryFence,
				},
				projection: original?.projection ?? null,
				consumption: original?.consumption ?? null,
				instance: state,
			};
			const operations = podIntent
				? [
						...row.operations,
						{
							...podIntent,
							writeCompletion: "pending" as const,
							writer: { owner: lease.leaseOwner, fence: lease.deliveryFence },
						},
					]
				: row.operations;
			const written = await tx`update platform.session_sandbox_reserves
				set executor_startup=${tx.json(startup as unknown as Json)}, operations=${tx.json(operations as unknown as Json)}, updated_at=clock_timestamp()
				where sandbox_id=${row.sandbox_id} and status<>'claimed' and lease_owner=${lease.leaseOwner}
				and delivery_fence=${lease.deliveryFence} and lease_expires_at>clock_timestamp()
				and (${mutation.kind !== "pod-create"} or ${state.expiresAt}::float8>extract(epoch from clock_timestamp())*1000) returning sandbox_id`;
			if (written.length !== 1) return false;
			return { state, permit: next.permit };
		});
		return decision === false ? null : decision;
	}
	/**
	 * Fix the projection attempt and Host public identity after the actual Pod UID
	 * is read back and before the projection is created. One attempt never re-keys.
	 */
	async recordExecutorProjectionIntent(
		lease: SessionSandboxReserveLeaseV1,
		input: {
			readonly attemptId: string;
			readonly podUid: string;
			readonly hostKeyId: string;
			readonly hostPublicKey: string;
			readonly bindingDigest: string;
			/** V2 key/identity adoption and the original create intent commit atomically. */
			readonly instanceDelivery?: {
				readonly runnerPublicKey: string;
				readonly identityDigest: string;
			};
		},
	): Promise<boolean> {
		if (
			![
				input.attemptId,
				input.podUid,
				input.hostKeyId,
				input.hostPublicKey,
			].every((value) => typeof value === "string" && boundedText(value)) ||
			!/^[0-9a-f]{64}$/.test(input.bindingDigest)
		)
			return false;
		return this.#mutate(lease, async (tx, row) => {
			const startup = row.executor_startup;
			if (!startup || row.status !== "preparing") return false;
			const existing = startup.projection;
			if (existing)
				return (
					existing.create.attemptId === input.attemptId &&
					existing.podUid === input.podUid &&
					existing.hostKeyId === input.hostKeyId &&
					existing.hostPublicKey === input.hostPublicKey &&
					existing.bindingDigest === input.bindingDigest &&
					(!startup.instance ||
						(input.instanceDelivery?.runnerPublicKey ===
							startup.instance.delivery?.runnerPublicKey &&
							input.instanceDelivery?.identityDigest ===
								startup.instance.delivery?.identityDigest))
				);
			const pod = row.operations.find(
				(operation) =>
					operation.kind === "Pod" && operation.operation === "create",
			);
			if (
				pod?.status !== "confirmed" ||
				pod.writeCompletion !== "response" ||
				pod.resource?.uid !== input.podUid ||
				row.operations.some(
					(operation) => operation.attemptId === input.attemptId,
				) ||
				!(await this.#beforeExecutorDeadline(tx, startup))
			)
				return false;
			let instance = startup.instance;
			if (instance) {
				if (
					input.attemptId !== instance.attemptId ||
					!input.instanceDelivery ||
					instance.phase !== "bound" ||
					instance.podUid !== input.podUid ||
					instance.bindingDigest !== input.bindingDigest ||
					!instance.recordRef ||
					input.hostKeyId !==
						createHash("sha256").update(input.hostPublicKey).digest("hex")
				)
					return false;
				const [clock] = await tx<
					{ now: number }[]
				>`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
				if (!clock) return false;
				const next = transitionExecutorInstanceV2({
					state: instance,
					mutation: {
						kind: "delivery",
						attemptId: instance.attemptId,
						revision: instance.revision,
						hostPublicKey: input.hostPublicKey,
						runnerPublicKey: input.instanceDelivery.runnerPublicKey,
						identityDigest: input.instanceDelivery.identityDigest,
					},
					authority: {
						namespace: row.namespace,
						podName: `sandbox-${row.sandbox_id}`,
						sandboxId: row.sandbox_id,
						generation: 1,
						resourceFence: 1,
						configurationRevision: row.profile.policy.configurationRevision,
						imageDigest: row.profile.policy.imageDigest,
						now: clock.now,
						hasUnresolvedExecution: false,
						proofVerified: false,
					},
				});
				if (!next?.permit) return false;
				instance = ExecutorInstanceStateV2Schema.parse(next.state);
			}
			return this.#writeExecutor(
				tx,
				row,
				{
					...startup,
					...(instance ? { instance } : {}),
					projection: {
						podUid: input.podUid,
						hostKeyId: input.hostKeyId,
						hostPublicKey: input.hostPublicKey,
						bindingDigest: input.bindingDigest,
						create: {
							attemptId: input.attemptId,
							status: "pending",
							resource: null,
							absent: false,
							writeCompletion: "pending",
							writer: { owner: lease.leaseOwner, fence: lease.deliveryFence },
						},
						deletes: [],
					},
				},
				row.status,
				undefined,
				lease,
			);
		});
	}
	/** Original projection create response; like `recordCreateResponse`, only the original writer settles it. */
	async recordExecutorProjectionCreateResponse(
		lease: SessionSandboxReserveLeaseV1,
		input: {
			readonly attemptId: string;
			readonly response: "created" | "rejected";
			readonly resource: SessionSandboxResourceIdentityV1 | null;
		},
	): Promise<boolean> {
		return this.#client.begin(async (tx) => {
			await lockBudget(tx);
			const [row] = await tx<
				ReserveRow[]
			>`select * from platform.session_sandbox_reserves where sandbox_id = ${lease.sandboxId} and status in ('preparing','unknown','retiring') and retired_at is null for update`;
			const startup = row?.executor_startup;
			const projection = startup?.projection;
			const create = projection?.create;
			if (
				!row ||
				!startup ||
				!projection ||
				create?.attemptId !== input.attemptId ||
				create.writeCompletion !== "pending" ||
				create.writer.owner !== lease.leaseOwner ||
				create.writer.fence !== lease.deliveryFence ||
				!["pending", "unknown"].includes(create.status) ||
				(input.response === "created"
					? !isProjectionIdentity(input.resource, row, startup)
					: input.resource !== null)
			)
				return false;
			let instance = startup.instance;
			if (instance && input.response === "created" && input.resource) {
				const [clock] = await tx<
					{ now: number }[]
				>`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
				if (!clock) return false;
				const published = transitionExecutorInstanceV2({
					state: instance,
					mutation: {
						kind: "published",
						attemptId: instance.attemptId,
						revision: instance.revision,
						projection: { ...input.resource, kind: "Secret" },
					},
					authority: {
						namespace: row.namespace,
						podName: `sandbox-${row.sandbox_id}`,
						sandboxId: row.sandbox_id,
						generation: 1,
						resourceFence: 1,
						configurationRevision: row.profile.policy.configurationRevision,
						imageDigest: row.profile.policy.imageDigest,
						now: clock.now,
						hasUnresolvedExecution: false,
						proofVerified: false,
					},
				});
				if (!published) return false;
				instance = ExecutorInstanceStateV2Schema.parse(published.state);
			}
			const next: SessionSandboxReserveExecutorStartupV1 = {
				...startup,
				...(instance ? { instance } : {}),
				projection: {
					...projection,
					create: {
						...create,
						status: input.response === "created" ? "confirmed" : "rejected",
						resource: input.resource,
						writeCompletion: "response",
					},
				},
			};
			await this.#writeExecutor(tx, row, next, settledStatus(row, next));
			return true;
		});
	}
	/** A projection write whose result is unknown keeps the reserve unclaimable. */
	async recordExecutorProjectionResult(
		lease: SessionSandboxReserveLeaseV1,
		input: { readonly attemptId: string },
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			const startup = row.executor_startup;
			const projection = startup?.projection;
			if (!startup || !projection) return false;
			const before = [projection.create, ...projection.deletes].find(
				(write) => write.attemptId === input.attemptId,
			);
			if (
				!before ||
				before.writer.owner !== lease.leaseOwner ||
				before.writer.fence !== lease.deliveryFence ||
				before.writeCompletion !== "pending" ||
				!["pending", "unknown"].includes(before.status)
			)
				return false;
			const mark = (write: SessionSandboxReserveProjectionWriteV1) =>
				write.attemptId === input.attemptId
					? { ...write, status: "unknown" as const }
					: write;
			await this.#writeExecutor(
				tx,
				row,
				{
					...startup,
					projection: {
						...projection,
						create: mark(projection.create),
						deletes: projection.deletes.map(mark),
					},
				},
				row.status === "retiring" ? "retiring" : "unknown",
			);
			return true;
		});
	}
	/** Both roles consumed the original projection before the deadline (from verified Host evidence). */
	async recordExecutorConsumption(
		lease: SessionSandboxReserveLeaseV1,
		input: {
			readonly attemptId: string;
			readonly podUid: string;
			readonly projectionUid: string;
			readonly hostKeyId: string;
			readonly runnerEpoch: string;
			/** Verified `reserve`-scope instance evidence for this lease. */
			readonly evidence: SessionSandboxInstanceEvidenceV1;
		},
	): Promise<boolean> {
		if (!boundedText(input.runnerEpoch)) return false;
		const consumption = {
			attemptId: input.attemptId,
			podUid: input.podUid,
			projectionUid: input.projectionUid,
			hostKeyId: input.hostKeyId,
			runnerEpoch: input.runnerEpoch,
		};
		return this.#mutate(lease, async (tx, row) => {
			const startup = row.executor_startup;
			const projection = startup?.projection;
			if (
				!startup ||
				!projection ||
				row.status !== "preparing" ||
				!reserveEvidenceMatches(input.evidence, row.sandbox_id, lease, input) ||
				!(await evidenceCurrent(tx, input.evidence))
			)
				return false;
			if (startup.consumption)
				return isDeepStrictEqual(startup.consumption, consumption);
			const { create } = projection;
			if (
				create.attemptId !== input.attemptId ||
				create.status !== "confirmed" ||
				create.writeCompletion !== "response" ||
				create.resource?.uid !== input.projectionUid ||
				projection.podUid !== input.podUid ||
				projection.hostKeyId !== input.hostKeyId ||
				projection.deletes.length > 0 ||
				!(await this.#beforeExecutorDeadline(tx, startup))
			)
				return false;
			return this.#writeExecutor(
				tx,
				row,
				{ ...startup, consumption },
				row.status,
				input.evidence,
			);
		});
	}
	/** Persist the conditional DELETE intent of the original projection before sending it. */
	async recordExecutorProjectionDeleteIntent(
		lease: SessionSandboxReserveLeaseV1,
		input: {
			readonly attemptId: string;
			readonly resource: SessionSandboxResourceIdentityV1;
		},
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			const startup = row.executor_startup;
			const projection = startup?.projection;
			if (!startup || !projection || !boundedText(input.attemptId))
				return false;
			const { create } = projection;
			if (
				create.status !== "confirmed" ||
				create.writeCompletion !== "response" ||
				!isProjectionIdentity(input.resource, row, startup) ||
				input.resource.uid !== create.resource?.uid ||
				(row.status === "preparing"
					? !startup.consumption
					: row.status !== "retiring") ||
				projection.deletes.length >= 3 ||
				projection.deletes.some(
					(prior) =>
						prior.status !== "rejected" ||
						prior.writeCompletion !== "response" ||
						prior.resource?.resourceVersion === input.resource.resourceVersion,
				) ||
				[create, ...projection.deletes].some(
					(write) => write.attemptId === input.attemptId,
				) ||
				row.operations.some(
					(operation) => operation.attemptId === input.attemptId,
				)
			)
				return false;
			await this.#writeExecutor(tx, row, {
				...startup,
				projection: {
					...projection,
					deletes: [
						...projection.deletes,
						{
							attemptId: input.attemptId,
							status: "pending",
							resource: input.resource,
							absent: false,
							writeCompletion: "pending",
							writer: { owner: lease.leaseOwner, fence: lease.deliveryFence },
						},
					],
				},
			});
			return true;
		});
	}
	/** Original projection DELETE response; `absent` is the provider's own not-found response. */
	async recordExecutorProjectionDeleteResponse(
		lease: SessionSandboxReserveLeaseV1,
		input: {
			readonly attemptId: string;
			readonly response: SessionSandboxReserveDeleteResponseV1;
		},
	): Promise<boolean> {
		return this.#client.begin(async (tx) => {
			await lockBudget(tx);
			const [row] = await tx<
				ReserveRow[]
			>`select * from platform.session_sandbox_reserves where sandbox_id = ${lease.sandboxId} and status in ('preparing','unknown','retiring') and retired_at is null for update`;
			const startup = row?.executor_startup;
			const projection = startup?.projection;
			const before = projection?.deletes.find(
				(write) => write.attemptId === input.attemptId,
			);
			if (
				!row ||
				!startup ||
				!projection ||
				!before ||
				before.writeCompletion !== "pending" ||
				before.writer.owner !== lease.leaseOwner ||
				before.writer.fence !== lease.deliveryFence
			)
				return false;
			const completed: SessionSandboxReserveProjectionWriteV1 = {
				...before,
				status: input.response === "rejected" ? "rejected" : "confirmed",
				absent: input.response === "absent",
				writeCompletion: "response",
			};
			const next: SessionSandboxReserveExecutorStartupV1 = {
				...startup,
				projection: {
					...projection,
					deletes: projection.deletes.map((write) =>
						write.attemptId === before.attemptId ? completed : write,
					),
				},
			};
			await this.#writeExecutor(tx, row, next, settledStatus(row, next));
			return true;
		});
	}
	/** A fresh absence after the original DELETE response settled; never a DELETE acknowledgement. */
	async recordExecutorProjectionDeleteObservation(
		lease: SessionSandboxReserveLeaseV1,
		input: { readonly attemptId: string },
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			const startup = row.executor_startup;
			const projection = startup?.projection;
			const last = projection?.deletes.at(-1);
			if (
				!startup ||
				!projection ||
				last?.attemptId !== input.attemptId ||
				last.absent ||
				last.writeCompletion !== "response" ||
				!["confirmed", "rejected"].includes(last.status)
			)
				return false;
			await this.#writeExecutor(tx, row, {
				...startup,
				projection: {
					...projection,
					deletes: [
						...projection.deletes.slice(0, -1),
						{ ...last, status: "confirmed", absent: true },
					],
				},
			});
			return true;
		});
	}
	async recordExecutorPromotion(
		input: SessionSandboxExecutorPromotionInputV1,
	): Promise<SessionSandboxExecutorPromotionReceiptRefV1 | null> {
		return this.#client.begin((tx) =>
			recordSessionSandboxExecutorPromotionV1(tx, input),
		) as Promise<SessionSandboxExecutorPromotionReceiptRefV1 | null>;
	}
	async markReady(
		lease: SessionSandboxReserveLeaseV1,
		evidence: {
			bootstrapReady: boolean;
			businessStateAbsent: boolean;
			/** Required for an executor reserve: fresh `reserve`-scope evidence of the consumed instance. */
			instanceEvidence?: SessionSandboxInstanceEvidenceV1;
		},
	): Promise<boolean> {
		// Re-read current profile before budget/reserve locks. Old deployment facts cannot confer readiness.
		return this.#client.begin(async (tx) => {
			const [hint] = await tx<
				{ agent_id: string }[]
			>`select agent_id from platform.session_sandbox_reserves where sandbox_id = ${lease.sandboxId}`;
			const current = hint
				? await readCurrentSessionSandboxReserveProfileV1(
						tx,
						hint.agent_id,
						this.#configuration,
						this.#workspaceCheckpointProfile,
					)
				: null;
			await lockBudget(tx, this.#configuration);
			const [row] = await tx<
				ReserveRow[]
			>`select * from platform.session_sandbox_reserves where sandbox_id = ${lease.sandboxId} and lease_owner = ${lease.leaseOwner} and delivery_fence = ${lease.deliveryFence} and lease_expires_at > clock_timestamp() and expires_at > clock_timestamp() and retired_at is null for update`;
			if (
				!row ||
				!current ||
				row.profile_digest !== current.profile.digest ||
				!canReadySessionSandboxReserveV1({
					checkpointWorkspace: Boolean(row.profile.policy.workspaceCheckpoint),
					bootstrapReady: evidence.bootstrapReady,
					businessStateAbsent: evidence.businessStateAbsent,
					status: row.status,
					operations: row.operations,
					executorStartup: row.executor_startup,
				})
			)
				return false;
			const consumed = row.executor_startup?.consumption;
			if (
				row.executor_startup &&
				(!consumed ||
					!reserveEvidenceMatches(
						evidence.instanceEvidence,
						row.sandbox_id,
						lease,
						consumed,
					) ||
					!(await evidenceCurrent(tx, evidence.instanceEvidence)))
			)
				return false;
			const business =
				await tx`select 1 from platform.conversations where id = ${row.session_id} union all select 1 from platform.session_sandbox_allocations where sandbox_id = ${row.sandbox_id}`;
			if (business.length) return false;
			const instance = row.executor_startup
				? evidence.instanceEvidence
				: undefined;
			const readied = instance
				? await tx`update platform.session_sandbox_reserves set status = 'ready', ready_at = coalesce(ready_at, clock_timestamp()), lease_owner = null, lease_expires_at = null, delivery_fence = delivery_fence + 1, updated_at = clock_timestamp()
					where sandbox_id = ${row.sandbox_id} and ${evidenceOpenSql(tx, instance)} returning sandbox_id`
				: await tx`update platform.session_sandbox_reserves set status = 'ready', ready_at = coalesce(ready_at, clock_timestamp()), lease_owner = null, lease_expires_at = null, delivery_fence = delivery_fence + 1, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id} returning sandbox_id`;
			return readied.length === 1;
		});
	}
	async retire(sandboxId: string): Promise<boolean> {
		return this.#client.begin(async (tx) => {
			await lockBudget(tx, this.#configuration);
			return retireReserve(tx, sandboxId);
		});
	}
	async finishRetirement(
		lease: SessionSandboxReserveLeaseV1,
	): Promise<boolean> {
		return this.#mutate(lease, async (tx, row) => {
			if (
				!canReleaseSessionSandboxReserveV1({
					status: row.status,
					operations: row.operations,
					executorStartup: row.executor_startup,
				})
			)
				return false;
			const business =
				await tx`select 1 from platform.conversations where id = ${row.session_id} union all select 1 from platform.session_sandbox_allocations where sandbox_id = ${row.sandbox_id}`;
			if (business.length) return false;
			await tx`update platform.session_sandbox_reserves set retired_at = clock_timestamp(), lease_owner = null, lease_expires_at = null, delivery_fence = delivery_fence + 1, updated_at = clock_timestamp() where sandbox_id = ${row.sandbox_id}`;
			await tx`update platform.session_sandbox_resource_charges set released = true where sandbox_id = ${row.sandbox_id}`;
			return true;
		});
	}
}
