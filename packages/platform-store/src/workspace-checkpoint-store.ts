import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	canonicalWorkspaceCheckpointChainV1,
	type WorkspaceCheckpointControlActionV1,
	WorkspaceCheckpointProofIdV1Schema,
	type WorkspaceCheckpointRestoreAdmissionV1,
	workspaceCheckpointLimitBytesV1,
} from "@agent-infra/contracts/files";
import type {
	FileReconciliationStorageV1,
	SessionSandboxFileExchangeBindingV1,
	SessionSandboxLifecycleV1,
	SessionSandboxReconciliationClaimV1,
	StoredFileObjectV1,
} from "@agent-infra/platform-core";
import { canDrainSessionSandboxComputeV1 } from "@agent-infra/platform-core";
import type { JSONValue } from "postgres";
import type { Transaction } from "./conversation-dispatch-common.js";
import postgres from "./observed-postgres.js";

const workspaceLimit = workspaceCheckpointLimitBytesV1;

export interface WorkspaceCheckpointScopeV1
	extends SessionSandboxFileExchangeBindingV1 {
	readonly agentId: string;
	readonly actorId: string;
	/** The currently admitted converter Pod resolved from the locked archive intent. */
	readonly archivePodUid?: string;
}

export interface WorkspaceCheckpointAccessV1 {
	readonly sessionId: string;
	readonly purpose: "round" | "lifecycle" | "restore" | "archive";
	readonly operationId: string;
	readonly archivePodUid?: string;
	readonly authorize: (scope: WorkspaceCheckpointScopeV1) => boolean;
}

export interface WorkspaceCheckpointPartV1 {
	readonly sizeBytes: number;
	readonly sha256: string;
}

export interface WorkspaceCheckpointLimitsV1 {
	readonly maxDeltas: number;
	readonly maxDeltaBytes: number;
	readonly maxPartBytes: number;
}

export type WorkspaceCheckpointUploadV1 =
	| {
			readonly kind: "full" | "delta";
			readonly baseSequence: number;
			readonly workspaceBytes: number;
			readonly parts: readonly WorkspaceCheckpointPartV1[];
	  }
	| {
			readonly kind: "over_limit";
			readonly baseSequence: number;
			readonly workspaceBytes: number;
	  };

type Upload = Exclude<WorkspaceCheckpointUploadV1, { kind: "over_limit" }>;
type ReservedPart = WorkspaceCheckpointPartV1 & {
	readonly objectRef: string;
	readonly stored?: StoredFileObjectV1;
};
type ConfirmedPart = ReservedPart & { readonly stored: StoredFileObjectV1 };
type RetiredPart = ReservedPart & { readonly requiresUploadFence?: true };
type Result = {
	readonly outcome: "saved" | "over_limit";
	readonly requestDigest: string;
	readonly sequence: number;
};
type Pending = {
	readonly operationId: string;
	readonly generation: number;
	readonly resourceFence: number;
	readonly sequence: number;
	readonly upload: Upload;
	readonly parts: readonly ReservedPart[];
	readonly archivePodUid?: string;
};
type Archive = {
	readonly sequence: number;
	readonly kind: Upload["kind"];
	readonly generation: number;
	readonly resourceFence: number;
	readonly workspaceBytes: number;
	readonly parts: readonly ConfirmedPart[];
};
type Checkpoint = {
	readonly sequence: number;
	readonly chain: readonly Archive[];
};
type LifecycleAdmission = {
	readonly operationId: string;
	readonly sequence: number;
	readonly generation: number;
	readonly resourceFence: number;
	readonly itemId: string;
	readonly leaseOwner: string;
	readonly deliveryFence: number;
	readonly podUid: string;
	readonly frozen: boolean;
	readonly proofId: string;
	readonly result?: Result;
};
type LifecycleControl = {
	readonly intentId: string;
	readonly itemId: string;
	readonly podUid: string;
	readonly generation: number;
	readonly resourceFence: number;
	readonly phase: "freezing" | "saving" | "resuming";
	readonly proofId?: string;
	readonly effect?: {
		readonly action: string;
		readonly digest: string;
		readonly requestId: string;
		readonly deliveryFence: number;
	};
};
type PvcArchiveAdmission = {
	readonly operationId: string;
	readonly sequence: number;
	readonly sessionId: string;
	readonly sandboxId: string;
	readonly generation: number;
	readonly resourceFence: number;
	readonly namespace: string;
	readonly uid: string;
	readonly phase: "copy" | "delete";
	readonly podUid?: string;
	readonly candidate?: Checkpoint;
	readonly result?: Result;
	readonly confirmedPodUid?: string;
};
type CheckpointExpiration = {
	readonly id: string;
	readonly agentId: string;
	readonly sessionId: string;
	readonly sandboxId: string;
	readonly sessionGeneration: number;
	readonly resourceFence: number;
	readonly namespace: string;
	readonly actor: string;
	readonly chargeApplicable: boolean;
};
type State = {
	readonly profile?: unknown;
	readonly current?: Checkpoint;
	readonly previous?: Checkpoint;
	readonly pending?: Pending;
	readonly restore?: Omit<
		LifecycleAdmission,
		"sequence" | "podUid" | "frozen" | "proofId" | "result"
	> & { readonly expected?: WorkspaceCheckpointRestoreAdmissionV1 };
	readonly lifecycle?: LifecycleAdmission;
	readonly control?: LifecycleControl;
	readonly overLimitSince?: string;
	readonly overLimitDiscardedAt?: string;
	readonly cleanup?: readonly RetiredPart[];
	readonly cleanupAttemptedAt?: string;
	readonly expiration?: CheckpointExpiration;
	readonly archive?: PvcArchiveAdmission;
};
type CheckpointSql = Transaction | postgres.ReservedSql;

type Allocation = {
	sandbox_id: string;
	agent_id: string;
	actor_id: string;
	session_generation: string;
	conversation_generation: string;
	resource_fence: string;
	authorization_revision: string;
	namespace: string | null;
	status: string;
	desired_state: string;
	observation: string | null;
	pod_uid: string | null;
	retained_pvc_uid: string | null;
	state: State | null;
};
type Operation = {
	readonly allocation: Allocation;
	readonly pvcArchive?: true;
	readonly state: State;
	readonly sequence: number;
	readonly baseSequence?: number;
	readonly executionId?: string;
	readonly result?: Result;
};

function requestDigest(upload: WorkspaceCheckpointUploadV1) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				upload.kind,
				upload.baseSequence,
				upload.workspaceBytes,
				upload.kind === "over_limit"
					? []
					: upload.parts.map(({ sizeBytes, sha256 }) => [sizeBytes, sha256]),
			]),
		)
		.digest("hex");
}

function validUpload(
	upload: WorkspaceCheckpointUploadV1,
	limits: WorkspaceCheckpointLimitsV1,
) {
	if (
		!Number.isSafeInteger(upload.baseSequence) ||
		upload.baseSequence < 0 ||
		!Number.isSafeInteger(upload.workspaceBytes) ||
		upload.workspaceBytes < 0
	)
		return false;
	if (upload.kind === "over_limit")
		return upload.workspaceBytes > workspaceLimit;
	return (
		(upload.kind === "delta" || upload.kind === "full") &&
		upload.workspaceBytes <= workspaceLimit &&
		upload.parts.length > 0 &&
		upload.parts.length <= 128 &&
		upload.parts.reduce((sum, part) => sum + part.sizeBytes, 0) <=
			11 * 1024 ** 3 &&
		upload.parts.every(
			(part) =>
				/^[a-f0-9]{64}$/.test(part.sha256) &&
				Number.isSafeInteger(part.sizeBytes) &&
				part.sizeBytes > 0 &&
				part.sizeBytes <= limits.maxPartBytes,
		)
	);
}

async function allocation(
	transaction: CheckpointSql,
	sessionId: string,
	includeStale = false,
	storage: "pvc" | "checkpoint" = "checkpoint",
) {
	const [conversation] =
		await transaction`select id from platform.conversations where id = ${sessionId} for update`;
	if (!conversation) return undefined;
	const [row] = await transaction<Allocation[]>`
		select a.sandbox_id, a.agent_id, a.actor_id, a.session_generation::text,
			a.resource_fence::text, c.session_generation::text as conversation_generation, c.authorization_revision, a.status, a.desired_state,
			a.resource_observation->>'status' as observation,
			case when ${storage}='pvc' then a.resource_observation->'sourceStop'->'retainedPVC'->>'namespace'
				else a.resource_policy->>'namespace' end as namespace,
			(select case when count(*)=1 then min(r->>'uid') end
				from jsonb_array_elements(a.resource_observation->'resources') r
				where r->>'kind'='Pod' and r->>'name'=a.resource_name
					and r->>'namespace'=a.resource_policy->>'namespace') as pod_uid,
			a.resource_observation->'sourceStop'->'retainedPVC'->>'uid' as retained_pvc_uid,
			a.checkpoint_state as state
		from platform.session_sandbox_allocations a
		join platform.conversations c on c.id=a.conversation_id and c.agent_id=a.agent_id
			and c.actor_id=a.actor_id and c.principal_type=a.principal_type
			and c.channel_id=a.channel_id
			and (${includeStale} or c.session_generation=a.session_generation)
		where a.conversation_id=${sessionId} and a.workspace_storage=${storage}
		for update of a
	`;
	return row;
}

async function currentLifecycleLease(
	transaction: Transaction,
	sessionId: string,
	admission: Pick<
		NonNullable<State["restore"]>,
		"generation" | "itemId" | "leaseOwner" | "deliveryFence"
	>,
) {
	const [lease] = await transaction<{ lease_expires_at: Date }[]>`
		select lease_expires_at from platform.outbox_items
		where id=${admission.itemId} and scope_type='conversation' and scope_id=${sessionId}
			and operation='conversation.sandbox.reconcile.v1' and status='processing'
			and payload->>'sessionGeneration'=${String(admission.generation)}
			and lease_owner=${admission.leaseOwner} and delivery_fence=${admission.deliveryFence}
			and lease_expires_at > clock_timestamp()
	`;
	return lease?.lease_expires_at.getTime();
}

/** The persisted read-only prepare survives release and reacquisition of its delivery lease. */
async function currentRestoreIntent(
	transaction: Transaction,
	sessionId: string,
	admission: NonNullable<State["restore"]>,
) {
	const [item] = await transaction`
		select 1 from platform.outbox_items
		where id=${admission.itemId} and scope_type='conversation' and scope_id=${sessionId}
		and operation='conversation.sandbox.reconcile.v1'
		and status in ('processing','retry_scheduled')
		and payload->>'sessionGeneration'=${String(admission.generation)}
	`;
	return item !== undefined;
}

type ControlLease = {
	agentId: string;
	sessionId: string;
	sandboxId: string;
	itemId: string;
	leaseOwner: string;
	deliveryFence: number;
	sessionGeneration: number;
	resourceFence: number;
};

function controlLease(
	claim: SessionSandboxReconciliationClaimV1,
): ControlLease {
	return {
		...claim.sandbox,
		sessionGeneration: claim.sandbox.generation,
		itemId: claim.itemId,
		leaseOwner: claim.leaseOwner,
		deliveryFence: claim.deliveryFence,
		resourceFence: claim.resourceFence,
	};
}

/** The outbox row serializes takeovers and this action's admission. */
async function lockControl(transaction: Transaction, request: ControlLease) {
	const [management] = await transaction<
		{
			fence: number;
			status: string;
			desired_state: string;
			authorization_revision: string;
		}[]
	>`
		select a.fence,a.status,a.desired_state,g.authorization_revision from platform.agent_applications a
		join platform.agents g on g.id=a.agent_id where a.agent_id=${request.agentId} for share of a,g`;
	if (!management) return undefined;
	const [conversation] =
		await transaction`select id from platform.conversations where id=${request.sessionId} for update skip locked`;
	if (!conversation) return undefined;
	const [item] = await transaction<
		{ lease_expires_at: Date; lifecycle: SessionSandboxLifecycleV1 | null }[]
	>`
		select lease_expires_at, payload->'lifecycle' as lifecycle from platform.outbox_items
		where id=${request.itemId} and scope_type='conversation' and scope_id=${request.sessionId}
		and operation='conversation.sandbox.reconcile.v1' and status='processing'
		and payload->>'sessionGeneration'=${String(request.sessionGeneration)}
		and lease_owner=${request.leaseOwner} and delivery_fence=${request.deliveryFence}
		and lease_expires_at > clock_timestamp() for update skip locked`;
	const lifecycle = item?.lifecycle;
	if (
		!item ||
		!lifecycle ||
		lifecycle.stopReceipt ||
		lifecycle.preparation ||
		lifecycle.checkpointDeletion ||
		lifecycle.authority.managementFence !== Number(management.fence) ||
		lifecycle.source.resourceFence !== request.resourceFence ||
		lifecycle.source.sandbox.generation !== request.sessionGeneration ||
		lifecycle.source.sandbox.sandboxId !== request.sandboxId
	)
		return undefined;
	const row = await allocation(transaction, request.sessionId);
	if (
		!row?.namespace ||
		!row.state?.profile ||
		row.agent_id !== request.agentId ||
		row.sandbox_id !== request.sandboxId ||
		Number(row.resource_fence) !== request.resourceFence ||
		Number(row.session_generation) !== request.sessionGeneration ||
		row.desired_state !== "stopped"
	)
		return undefined;
	const executions = await transaction<
		{ status: string }[]
	>`select status from platform.conversation_executions where conversation_id=${request.sessionId}`;
	if (!canDrainSessionSandboxComputeV1(executions.map(({ status }) => status)))
		return undefined;
	const [clock] = await transaction<
		{ now: Date }[]
	>`select clock_timestamp() as now`;
	const now = clock?.now.getTime() ?? Number.POSITIVE_INFINITY;
	if (item.lease_expires_at.getTime() <= now) return undefined;
	const canResume =
		lifecycle.reason === "idle_reclaim" &&
		lifecycle.resumeRequested === true &&
		management.status === "available" &&
		management.desired_state === "running" &&
		management.authorization_revision === row.authorization_revision &&
		!(
			await transaction`select 1 from platform.platform_user_disables where user_id=${row.actor_id}`
		).length;
	return {
		row,
		state: row.state,
		lifecycle,
		now,
		canResume,
		leaseExpiresAt: item.lease_expires_at.getTime(),
	};
}

async function commitCheckpointDeletion(
	transaction: Transaction,
	input: {
		request: ControlLease;
		context: NonNullable<Awaited<ReturnType<typeof lockControl>>>;
		podUid: string | null;
		outcome: "saved" | "over_limit" | "pod_lost";
	},
) {
	const { request, context, podUid, outcome } = input;
	const expiredAt =
		outcome === "over_limit" ? new Date(context.now).toISOString() : undefined;
	const lifecycle = {
		...context.lifecycle,
		checkpointDeletion: {
			podUid,
			outcome,
			sequence: context.state.current?.sequence ?? 0,
			...(outcome !== "pod_lost" && {
				operationId: context.state.lifecycle?.operationId,
				intentId: context.state.control?.intentId,
			}),
			...(expiredAt && { expiredAt }),
		},
	};
	if (expiredAt || (outcome === "pod_lost" && context.state.overLimitSince)) {
		const { overLimitSince: _expired, ...state } = context.state;
		await writeState(transaction, request.sandboxId, {
			...state,
			overLimitDiscardedAt: expiredAt ?? new Date(context.now).toISOString(),
		});
	}
	await transaction`update platform.session_sandbox_allocations set resource_fence=resource_fence+1,
		updated_at=clock_timestamp() where sandbox_id=${request.sandboxId} and resource_fence=${request.resourceFence}`;
	await transaction`update platform.outbox_items set payload=jsonb_set(payload,'{lifecycle}',${transaction.json(lifecycle as unknown as JSONValue)}::jsonb),
		status='retry_scheduled', lease_owner=null, lease_expires_at=null, available_at=clock_timestamp(), updated_at=clock_timestamp()
		where id=${request.itemId}`;
}

async function operation(
	transaction: Transaction,
	request: WorkspaceCheckpointAccessV1,
): Promise<Operation | undefined> {
	const archiveWrite = request.purpose === "archive";
	const row = await allocation(
		transaction,
		request.sessionId,
		false,
		archiveWrite ? "pvc" : "checkpoint",
	);
	const namespace = row?.namespace;
	if (!row || !namespace) return undefined;
	const generation = Number(row.session_generation);
	const resourceFence = Number(row.resource_fence);
	if (resourceFence < 1) return undefined;
	const authorize = (archivePodUid?: string) =>
		request.authorize({
			sandboxId: row.sandbox_id,
			namespace,
			generation,
			resourceFence,
			agentId: row.agent_id,
			actorId: row.actor_id,
			...(archivePodUid && { archivePodUid }),
		});
	const state = row.state ?? {};
	if (archiveWrite) {
		const archive = state.archive;
		if (
			!archive ||
			archive.phase !== "copy" ||
			archive.operationId !== request.operationId ||
			!archive.podUid ||
			archive.podUid !== request.archivePodUid ||
			(archive.result?.outcome === "saved" &&
				archive.confirmedPodUid !== archive.podUid) ||
			archive.uid !== row.retained_pvc_uid ||
			archive.generation !== generation ||
			archive.resourceFence !== resourceFence ||
			archive.sessionId !== request.sessionId ||
			archive.sandboxId !== row.sandbox_id ||
			archive.namespace !== row.namespace ||
			row.status !== "stopped" ||
			row.desired_state !== "stopped" ||
			row.observation !== "stopped" ||
			!authorize(archive.podUid)
		)
			return undefined;
		return {
			allocation: row,
			state,
			sequence: archive.sequence,
			baseSequence: 0,
			result: archive.result,
			pvcArchive: true,
		};
	}
	if (!authorize()) return undefined;
	if (request.purpose === "round") {
		if (
			row.status !== "ready" ||
			row.desired_state !== "running" ||
			row.observation !== "ready" ||
			state.lifecycle
		)
			return undefined;
		const [execution] = await transaction<
			{
				execution_id: string;
				sequence: string;
				base_sequence: string;
				result: Result | null;
			}[]
		>`
			select execution_id, required_checkpoint_sequence::text as sequence,
				checkpoint_admission->>'baseSequence' as base_sequence, checkpoint_result as result
			from platform.conversation_executions
			where conversation_id=${request.sessionId} and sandbox_id=${row.sandbox_id}
				and agent_id=${row.agent_id} and actor_id=${row.actor_id} and session_generation=${generation}
				and checkpoint_admission->>'operationId'=${request.operationId}
				and checkpoint_admission->>'authorizationRevision'=${row.authorization_revision}
				and checkpoint_admission->>'resourceFence'=${row.resource_fence}
				and managed_runtime_target->>'sessionPodUid' = ${row.pod_uid}
				and (status in ('unknown','processing') or checkpoint_result is not null)
		`;
		return (
			execution && {
				allocation: row,
				state,
				sequence: Number(execution.sequence),
				baseSequence: Number(execution.base_sequence),
				executionId: execution.execution_id,
				...(execution.result && { result: execution.result }),
			}
		);
	}
	const admission =
		request.purpose === "restore" ? state.restore : state.lifecycle;
	if (
		!admission ||
		admission.operationId !== request.operationId ||
		admission.generation !== generation ||
		admission.resourceFence !== resourceFence ||
		!(request.purpose === "restore"
			? await currentRestoreIntent(transaction, request.sessionId, admission)
			: await currentLifecycleLease(transaction, request.sessionId, admission))
	)
		return undefined;
	if (request.purpose === "restore") {
		if (row.desired_state !== "running" || row.status === "ready")
			return undefined;
		if (
			state.restore?.expected &&
			state.restore.expected.sequence !== (state.current?.sequence ?? 0)
		)
			return undefined;
		return { allocation: row, state, sequence: state.current?.sequence ?? 0 };
	}
	const lifecycle = state.lifecycle;
	if (!lifecycle?.frozen || lifecycle.podUid !== row.pod_uid) return undefined;
	if (
		state.profile &&
		(state.control?.phase !== "saving" ||
			state.control.proofId !== lifecycle.proofId ||
			state.control.effect?.action !== "save")
	)
		return undefined;
	return {
		allocation: row,
		state,
		sequence: lifecycle.sequence,
		...(lifecycle.result && { result: lifecycle.result }),
	};
}

async function writeState(
	transaction: CheckpointSql,
	sandboxId: string,
	state: State,
) {
	await transaction`update platform.session_sandbox_allocations
		set checkpoint_state=${transaction.json(state as JSONValue)} where sandbox_id=${sandboxId}`;
}

async function writeResult(
	transaction: Transaction,
	context: Operation,
	state: State,
	result: Result,
) {
	if (context.executionId) {
		await transaction`update platform.conversation_executions
			set checkpoint_result=${transaction.json(result as JSONValue)} where execution_id=${context.executionId}`;
	}
	await writeState(
		transaction,
		context.allocation.sandbox_id,
		context.pvcArchive && state.archive
			? { ...state, archive: { ...state.archive, result } }
			: !context.executionId && state.lifecycle
				? { ...state, lifecycle: { ...state.lifecycle, result } }
				: state,
	);
}

/** Release a copy Pod under the allocation lock, preserving the original fixed object versions. */
export async function releaseWorkspaceArchivePod(
	transaction: Transaction,
	sandboxId: string,
	podUid: string,
) {
	const [row] = await transaction<{ state: State }[]>`
		select checkpoint_state as state from platform.session_sandbox_allocations
		where sandbox_id=${sandboxId}`;
	const state = row?.state;
	const archive = state?.archive;
	if (
		!state ||
		!archive ||
		archive.phase !== "copy" ||
		archive.podUid !== podUid
	)
		throw new Error("WORKSPACE_ARCHIVE_POD_CONFLICT");

	const { podUid: _boundPod, ...unbound } = archive;
	if (archive.result?.outcome !== "saved") {
		await writeState(transaction, sandboxId, { ...state, archive: unbound });
		return;
	}

	const { candidate, result, confirmedPodUid, ...admission } = unbound;
	const [entry] = candidate?.chain ?? [];
	if (
		confirmedPodUid !== podUid ||
		state.pending ||
		candidate?.sequence !== admission.sequence ||
		candidate.chain.length !== 1 ||
		entry?.kind !== "full" ||
		entry.sequence !== admission.sequence ||
		entry.generation !== admission.generation ||
		entry.resourceFence !== admission.resourceFence ||
		entry.parts.length === 0 ||
		!entry.parts.every(confirmed)
	)
		throw new Error("WORKSPACE_ARCHIVE_UNCONFIRMED");
	const upload = {
		kind: "full",
		baseSequence: 0,
		workspaceBytes: entry.workspaceBytes,
		parts: entry.parts.map(({ sizeBytes, sha256 }) => ({ sizeBytes, sha256 })),
	} as const;
	if (result?.requestDigest !== requestDigest(upload))
		throw new Error("WORKSPACE_ARCHIVE_UNCONFIRMED");
	// The replacement must reserve its own source digest before confirmation
	// can verify the stored bytes. A bare confirmation cannot reuse this copy.
	await writeState(transaction, sandboxId, {
		...state,
		archive: admission,
		pending: {
			operationId: admission.operationId,
			generation: admission.generation,
			resourceFence: admission.resourceFence,
			sequence: admission.sequence,
			upload,
			parts: entry.parts,
		},
	});
}

function pendingFor(context: Operation, request: WorkspaceCheckpointAccessV1) {
	const pending = context.state.pending;
	return pending?.operationId === request.operationId &&
		(!context.pvcArchive || pending.archivePodUid === request.archivePodUid) &&
		pending.generation === Number(context.allocation.session_generation) &&
		pending.resourceFence === Number(context.allocation.resource_fence) &&
		pending.sequence === context.sequence &&
		pending.upload.baseSequence === (context.state.current?.sequence ?? 0)
		? pending
		: undefined;
}

function chainParts(checkpoint: Checkpoint | undefined) {
	return checkpoint?.chain.flatMap((archive) => archive.parts) ?? [];
}

function confirmed(part: ReservedPart): part is ConfirmedPart {
	return part.stored !== undefined;
}

function retirePending(state: State): State {
	if (!state.pending) return state;
	const { pending, ...retained } = state;
	return {
		...retained,
		cleanup: [
			...(state.cleanup ?? []),
			...pending.parts.map((part) => ({
				...part,
				requiresUploadFence: true as const,
			})),
		],
	};
}

async function retireStalePending(
	transaction: CheckpointSql,
	sessionId: string,
	row: Allocation,
	state: State,
): Promise<State> {
	const { pending } = state;
	if (!pending) return state;
	if (
		pending.generation !== Number(row.session_generation) ||
		pending.generation !== Number(row.conversation_generation) ||
		pending.resourceFence !== Number(row.resource_fence)
	)
		return retirePending(state);
	const [settled] = await transaction`
		select 1 from platform.conversation_executions
		where conversation_id=${sessionId} and sandbox_id=${row.sandbox_id}
			and checkpoint_admission->>'operationId'=${pending.operationId}
			and status in ('failed','cancelled') and checkpoint_result is null
	`;
	return settled ? retirePending(state) : state;
}

// The dispatch transaction has already proved the Runtime never submitted this Turn.
export async function retireUnsentWorkspaceCheckpoint(
	transaction: Transaction,
	sessionId: string,
	executionId: string,
) {
	const [execution] = await transaction<{ operation_id: string | null }[]>`
		select checkpoint_admission->>'operationId' as operation_id
		from platform.conversation_executions where execution_id=${executionId}
	`;
	if (!execution?.operation_id) return;
	const row = await allocation(transaction, sessionId);
	if (row?.state?.pending?.operationId === execution.operation_id)
		await writeState(transaction, row.sandbox_id, retirePending(row.state));
}

async function auditCheckpointExpiration(
	tx: CheckpointSql,
	t: CheckpointExpiration,
	phase: "started" | "completed",
) {
	await tx`insert into platform.audit_events
		(id, target_id, target_type, agent_id, actor_id, actor_type, outcome, action, trace_id, request_id, occurred_at, details)
		values (${randomUUID()},${t.sessionId},'conversation',${t.agentId},${t.actor},'system','succeeded',
			${`conversation.workspace.checkpoint.expiration.${phase}`},${t.id},${t.id},clock_timestamp(),${tx.json(t)})`;
}

/** Caller holds the current stopped binding and the deployment-budget lock. */
export async function prepareWorkspaceCheckpointExpiration(
	tx: Transaction,
	target: Omit<CheckpointExpiration, "id">,
) {
	const row = await allocation(tx, target.sessionId);
	if (!row || row.sandbox_id !== target.sandboxId || row.state?.expiration)
		throw new Error("WORKSPACE_CHECKPOINT_EXPIRATION_CONFLICT");
	const t = { ...target, id: randomUUID() };
	const { current, previous, cleanup, profile } = retirePending(
		row.state ?? {},
	);
	const parts = new Map(
		[...chainParts(current), ...chainParts(previous), ...(cleanup ?? [])].map(
			(part) => [part.objectRef, part],
		),
	);
	await tx`update platform.conversations set status='unavailable', updated_at=clock_timestamp() where id=${t.sessionId}`;
	await tx`update platform.session_sandbox_allocations set status='unavailable', updated_at=clock_timestamp() where sandbox_id=${t.sandboxId}`;
	await writeState(tx, t.sandboxId, {
		profile,
		expiration: t,
		cleanup: [...parts.values()],
	});
	await auditCheckpointExpiration(tx, t, "started");
}

function matchesCheckpointExpiration(row: Allocation, t: CheckpointExpiration) {
	return (
		row.sandbox_id === t.sandboxId &&
		row.agent_id === t.agentId &&
		row.namespace === t.namespace &&
		Number(row.session_generation) === t.sessionGeneration &&
		Number(row.conversation_generation) === t.sessionGeneration &&
		Number(row.resource_fence) === t.resourceFence &&
		row.status === "unavailable" &&
		row.desired_state === "stopped"
	);
}

async function completeCheckpointExpiration(
	tx: postgres.ReservedSql,
	t: CheckpointExpiration,
) {
	await tx`begin`;
	try {
		await tx`select id from platform.agents where id=${t.agentId} for update`;
		const row = await allocation(tx, t.sessionId);
		if (
			row?.state?.expiration?.id !== t.id ||
			!matchesCheckpointExpiration(row, t)
		)
			throw new Error("WORKSPACE_CHECKPOINT_EXPIRATION_CONFLICT");
		const [conversation] =
			await tx`select status from platform.conversations where id=${t.sessionId}`;
		if (conversation?.status !== "unavailable")
			throw new Error("WORKSPACE_CHECKPOINT_EXPIRATION_CONFLICT");
		if (!row.state.cleanup?.length) {
			await tx`select pg_advisory_xact_lock(hashtextextended('session-sandbox:deployment-budget', 0))`;
			if (t.chargeApplicable) {
				const released =
					await tx`update platform.session_sandbox_resource_charges
					set released=true where sandbox_id=${t.sandboxId} and namespace=${t.namespace}
					and compute_released and not released returning sandbox_id`;
				if (released.length !== 1) throw new Error("WORKSPACE_CHARGE_CONFLICT");
			} else {
				const conflict =
					await tx`select 1 from platform.session_sandbox_resource_charges where sandbox_id=${t.sandboxId}
					union all select 1 from platform.session_sandbox_reserves where sandbox_id=${t.sandboxId}`;
				if (conflict.length) throw new Error("WORKSPACE_CHARGE_CONFLICT");
			}
			await writeState(tx, t.sandboxId, { profile: row.state.profile });
			await auditCheckpointExpiration(tx, t, "completed");
		}
		await tx`commit`;
	} catch (error) {
		await tx`rollback`;
		throw error;
	}
}

type CleanupStorage = FileReconciliationStorageV1 & {
	fenceUpload(objectRef: string): Promise<{ readonly version: string }>;
};

async function removeRetiredPart(
	storage: CleanupStorage,
	part: RetiredPart,
	verifyAbsence: boolean,
) {
	// Deleting the last version would let a PUT admitted before retirement recreate the key.
	const fence = await storage.fenceUpload(part.objectRef);
	// Abandoned intents can leave versions absent from the confirmation record.
	if (part.stored && !part.requiresUploadFence) {
		await storage.remove(part.objectRef, part.stored.version);
		if (!verifyAbsence) return true;
	}
	const page = await storage.scan(null, 16, part.objectRef);
	for (const object of page.objects) {
		if (object.objectRef !== part.objectRef)
			throw new Error("Checkpoint cleanup scope mismatch");
		if (object.version !== fence.version)
			await storage.remove(part.objectRef, object.version);
	}
	if (!verifyAbsence) return page.cursor === null;
	const observed = await storage.scan(null, 16, part.objectRef);
	return (
		observed.cursor === null &&
		observed.objects.every(
			(object) =>
				object.objectRef === part.objectRef && object.version === fence.version,
		)
	);
}

export class PostgresWorkspaceCheckpointStoreV1 {
	readonly #client;

	constructor(databaseUrl: string) {
		this.#client = postgres(databaseUrl);
	}

	async close() {
		await this.#client.end();
	}

	async readControlLease(claim: SessionSandboxReconciliationClaimV1) {
		return this.#client.begin(async (transaction) => {
			const row = await allocation(transaction, claim.sandbox.sessionId);
			if (
				!row ||
				row.sandbox_id !== claim.sandbox.sandboxId ||
				Number(row.session_generation) !== claim.sandbox.generation ||
				Number(row.resource_fence) !== claim.resourceFence ||
				row.desired_state !==
					(claim.purpose === "prepare" ? "running" : "stopped")
			)
				return undefined;
			return currentLifecycleLease(transaction, claim.sandbox.sessionId, {
				generation: claim.sandbox.generation,
				itemId: claim.itemId,
				leaseOwner: claim.leaseOwner,
				deliveryFence: claim.deliveryFence,
			});
		});
	}

	async planLifecycleCheckpoint(
		claim: SessionSandboxReconciliationClaimV1,
		source: { podUid: string | null; absent: boolean },
	) {
		if (!claim.drainComputeAllowed || claim.purpose !== "drain")
			return undefined;
		const request = controlLease(claim);
		return this.#client.begin(async (transaction) => {
			const context = await lockControl(transaction, request);
			if (!context || context.row.pod_uid !== source.podUid) return undefined;
			const { state } = context;
			if (source.absent) {
				await commitCheckpointDeletion(transaction, {
					request,
					context,
					podUid: source.podUid,
					outcome: "pod_lost",
				});
				return undefined;
			}
			if (!source.podUid) return undefined;
			let control = state.control;
			if (!control || control.resourceFence !== request.resourceFence) {
				control = {
					intentId: randomUUID(),
					itemId: request.itemId,
					podUid: source.podUid,
					generation: request.sessionGeneration,
					resourceFence: request.resourceFence,
					phase: "freezing",
				};
				await writeState(transaction, request.sandboxId, { ...state, control });
			}
			if (
				control.itemId !== request.itemId ||
				control.podUid !== source.podUid ||
				control.generation !== request.sessionGeneration
			)
				return undefined;
			const save = state.lifecycle;
			const outcome =
				save &&
				save.podUid === control.podUid &&
				save.proofId === control.proofId &&
				save.generation === control.generation &&
				save.resourceFence === control.resourceFence &&
				save.itemId === control.itemId
					? save.result?.outcome
					: undefined;
			const frozen =
				(control.phase === "saving" && control.effect?.action === "save") ||
				(control.phase === "resuming" && !control.effect && !context.canResume);
			if (frozen && outcome) {
				const expire =
					outcome === "over_limit" &&
					state.overLimitSince &&
					context.now - Date.parse(state.overLimitSince) >= 86_400_000;
				if (outcome === "saved" || expire) {
					await commitCheckpointDeletion(transaction, {
						request,
						context,
						podUid: source.podUid,
						outcome,
					});
					return undefined;
				}
				if (!context.canResume) return undefined;
				control = { ...control, phase: "resuming", effect: undefined };
				await writeState(transaction, request.sandboxId, { ...state, control });
			}
			return {
				intentId: control.intentId,
				phase: control.phase,
				proofId: control.proofId,
			};
		});
	}

	/** Called by the original Host under its local serial guard. A duplicate asks the Host to resolve the same durable effect. */
	async admitLifecycleControl(input: {
		request: WorkspaceCheckpointControlActionV1;
		expiresAt: number;
		retryUnstarted: boolean;
		authorize(scope: WorkspaceCheckpointScopeV1): boolean;
	}) {
		const { request, expiresAt } = input;
		if (request.action === "read_restore") return undefined;
		return this.#client.begin(async (transaction) => {
			const context = await lockControl(transaction, request);
			const control = context?.state.control;
			if (
				!context ||
				!control ||
				!context.row.namespace ||
				context.row.pod_uid !== request.podUid ||
				control.intentId !== request.intentId ||
				control.podUid !== request.podUid ||
				control.phase !== request.expectedPhase ||
				control.itemId !== request.itemId ||
				control.generation !== request.sessionGeneration ||
				control.resourceFence !== request.resourceFence ||
				expiresAt <= context.now ||
				expiresAt > context.leaseExpiresAt ||
				!input.authorize({
					agentId: request.agentId,
					actorId: context.row.actor_id,
					sandboxId: request.sandboxId,
					namespace: context.row.namespace,
					generation: request.sessionGeneration,
					resourceFence: request.resourceFence,
				}) ||
				(request.action !== "freeze" && control.proofId !== request.proofId) ||
				(request.action === "save" &&
					(context.state.lifecycle?.operationId !== request.operationId ||
						context.state.lifecycle.sequence !== request.sequence))
			)
				return undefined;
			const digest = createHash("sha256")
				.update(
					JSON.stringify(
						request.action === "save"
							? [
									request.intentId,
									request.action,
									request.proofId,
									request.operationId,
									request.sequence,
								]
							: [
									request.intentId,
									request.action,
									"proofId" in request ? request.proofId : null,
								],
					),
				)
				.digest("hex");
			const mayExecute = request.action !== "resume" || context.canResume;
			if (control.effect) {
				if (
					control.effect.digest !== digest ||
					request.deliveryFence < control.effect.deliveryFence
				)
					return undefined;
				if (
					!mayExecute ||
					!input.retryUnstarted ||
					control.effect.requestId === request.requestId
				)
					return { outcome: "verify" } as const;
			}
			if (!mayExecute) return undefined;
			await writeState(transaction, request.sandboxId, {
				...context.state,
				control: {
					...control,
					effect: {
						action: request.action,
						digest,
						requestId: request.requestId,
						deliveryFence: request.deliveryFence,
					},
				},
			});
			return { outcome: "execute" } as const;
		});
	}

	async recordLifecycleControlResult(input: {
		claim: SessionSandboxReconciliationClaimV1;
		intentId: string;
		podUid: string;
		result: { action: "freeze" | "resume"; proofId: string };
	}) {
		const { claim, intentId, podUid, result } = input;
		if (!WorkspaceCheckpointProofIdV1Schema.safeParse(result.proofId).success)
			return false;
		const request = controlLease(claim);
		return this.#client.begin(async (transaction) => {
			const context = await lockControl(transaction, request);
			const state = context?.state;
			const control = state?.control;
			if (
				!context ||
				!state ||
				!control ||
				control.intentId !== intentId ||
				control.podUid !== podUid ||
				context.row.pod_uid !== podUid ||
				control.effect?.action !== result.action
			)
				return false;
			if (result.action === "freeze") {
				if (control.phase !== "freezing") return false;
				await writeState(transaction, request.sandboxId, {
					...state,
					control: {
						...control,
						proofId: result.proofId,
						phase: "saving",
						effect: undefined,
					},
				});
				return true;
			}
			if (control.phase !== "resuming" || control.proofId !== result.proofId)
				return false;
			const next =
				state.pending?.operationId === state.lifecycle?.operationId
					? retirePending(state)
					: state;
			const { lifecycle: _lifecycle, control: _control, ...resumed } = next;
			await writeState(transaction, request.sandboxId, resumed);
			if (!context.canResume) return true;
			await transaction`update platform.session_sandbox_allocations set desired_state='running', status='ready',
				updated_at=clock_timestamp() where sandbox_id=${request.sandboxId} and resource_fence=${request.resourceFence}`;
			await transaction`update platform.outbox_items set payload=payload-'lifecycle', status='succeeded',
				lease_owner=null, lease_expires_at=null, updated_at=clock_timestamp() where id=${request.itemId}`;
			return true;
		});
	}

	async reserve(
		request: WorkspaceCheckpointAccessV1,
		upload: WorkspaceCheckpointUploadV1,
		limits: WorkspaceCheckpointLimitsV1,
	) {
		return this.#client.begin(async (transaction) => {
			const context = await operation(transaction, request);
			if (!context || request.purpose === "restore") return undefined;
			const { state, sequence } = context;
			if (context.result)
				return context.result.requestDigest === requestDigest(upload)
					? ({ outcome: context.result.outcome, sequence } as const)
					: ({ outcome: "conflict" } as const);
			const cleared = await retireStalePending(
				transaction,
				request.sessionId,
				context.allocation,
				state,
			);
			if (cleared.pending) {
				const pending = cleared.pending;
				if (
					pending.operationId !== request.operationId ||
					!isDeepStrictEqual(pending.upload, upload)
				)
					return { outcome: "conflict" } as const;
				const intent =
					context.pvcArchive && pending.archivePodUid !== request.archivePodUid
						? { ...pending, archivePodUid: request.archivePodUid }
						: pending;
				if (intent !== pending)
					await writeState(transaction, context.allocation.sandbox_id, {
						...cleared,
						pending: intent,
					});
				return { outcome: "upload", intent } as const;
			}
			if (
				!validUpload(upload, limits) ||
				(context.pvcArchive && upload.kind === "delta")
			)
				return { outcome: "invalid" } as const;
			const base = state.current?.sequence ?? 0;
			if (
				upload.baseSequence !== base ||
				(context.baseSequence ?? base) !== base ||
				sequence <= base
			)
				return { outcome: "conflict" } as const;
			if (upload.kind === "over_limit") {
				const [clock] = await transaction<
					{ now: Date }[]
				>`select clock_timestamp() as now`;
				if (!clock) throw new Error("Checkpoint clock unavailable");
				await writeResult(
					transaction,
					context,
					{
						...cleared,
						overLimitSince: state.overLimitSince ?? clock.now.toISOString(),
					},
					{
						outcome: "over_limit",
						requestDigest: requestDigest(upload),
						sequence,
					},
				);
				return { outcome: "over_limit", sequence } as const;
			}
			const deltas = state.current?.chain.slice(1) ?? [];
			if (
				upload.kind === "delta" &&
				(base === 0 ||
					deltas.length + 1 >= limits.maxDeltas ||
					[...deltas.flatMap((delta) => delta.parts), ...upload.parts].reduce(
						(size, part) => size + part.sizeBytes,
						0,
					) >= limits.maxDeltaBytes)
			)
				return { outcome: "full_required" } as const;
			const intent: Pending = {
				operationId: request.operationId,
				generation: Number(context.allocation.session_generation),
				resourceFence: Number(context.allocation.resource_fence),
				sequence,
				upload,
				...(context.pvcArchive && { archivePodUid: request.archivePodUid }),
				parts: upload.parts.map((part) => ({
					...part,
					objectRef: randomUUID(),
				})),
			};
			await writeState(transaction, context.allocation.sandbox_id, {
				...cleared,
				pending: intent,
			});
			return { outcome: "upload", intent } as const;
		});
	}

	// Worker callers supply their owned reconciliation claim on the protected control plane.
	async authorizeRestore(
		claim: SessionSandboxReconciliationClaimV1,
	): Promise<WorkspaceCheckpointRestoreAdmissionV1 | undefined> {
		if (claim.purpose !== "prepare") return undefined;
		const sessionId = claim.sandbox.sessionId;
		return this.#client.begin(async (transaction) => {
			const row = await allocation(transaction, sessionId);
			if (
				!row ||
				row.sandbox_id !== claim.sandbox.sandboxId ||
				Number(row.session_generation) !== claim.sandbox.generation ||
				Number(row.resource_fence) !== claim.resourceFence ||
				row.desired_state !== "running" ||
				row.status === "ready"
			)
				return undefined;
			const state = row.state ?? {};
			const prior =
				state.restore?.generation === claim.sandbox.generation &&
				state.restore.resourceFence === claim.resourceFence
					? state.restore
					: undefined;
			const admission = {
				operationId: prior?.operationId ?? randomUUID(),
				generation: claim.sandbox.generation,
				resourceFence: claim.resourceFence,
				itemId: claim.itemId,
				leaseOwner: claim.leaseOwner,
				deliveryFence: claim.deliveryFence,
			};
			if (!(await currentLifecycleLease(transaction, sessionId, admission)))
				return undefined;
			const cleared =
				state.pending &&
				state.pending.operationId === state.lifecycle?.operationId
					? retirePending(state)
					: await retireStalePending(transaction, sessionId, row, state);
			const { lifecycle: _lifecycle, ...restorable } = cleared;
			const current = state.current;
			const expected =
				prior?.expected ??
				(current
					? {
							operationId: admission.operationId,
							sequence: current.sequence,
							chainSha256: createHash("sha256")
								.update(
									canonicalWorkspaceCheckpointChainV1({
										sequence: current.sequence,
										chain: current.chain.map(
											({ sequence, kind, workspaceBytes, parts }) => ({
												sequence,
												kind,
												workspaceBytes,
												parts: [...parts],
											}),
										),
									}),
								)
								.digest("hex"),
						}
					: { operationId: admission.operationId, sequence: 0 as const });
			await writeState(transaction, row.sandbox_id, {
				...restorable,
				restore: { ...admission, expected },
			});
			if (state.profile && expected.sequence > 0)
				await transaction`update platform.session_sandbox_allocations
					set resource_policy = resource_policy || ${transaction.json({ workspaceCheckpointRestore: expected })}
					where sandbox_id = ${row.sandbox_id}`;
			return expected;
		});
	}

	async authorizeFrozenSave(input: {
		readonly claim: SessionSandboxReconciliationClaimV1;
		readonly podUid: string;
		readonly proofId: string;
	}) {
		const { claim, podUid, proofId } = input;
		if (
			claim.purpose !== "drain" ||
			!claim.lifecycle ||
			!proofId ||
			!claim.drainComputeAllowed ||
			claim.lifecycle.source.resourceFence !== claim.resourceFence
		)
			return undefined;
		const sessionId = claim.sandbox.sessionId;
		return this.#client.begin(async (transaction) => {
			const row = await allocation(transaction, sessionId);
			if (
				!row ||
				row.sandbox_id !== claim.sandbox.sandboxId ||
				row.pod_uid !== podUid ||
				Number(row.session_generation) !== claim.sandbox.generation ||
				Number(row.resource_fence) !== claim.resourceFence ||
				row.desired_state !== "stopped"
			)
				return undefined;
			const state = await retireStalePending(
				transaction,
				sessionId,
				row,
				row.state ?? {},
			);
			if (
				state.profile &&
				(state.control?.phase !== "saving" ||
					state.control.podUid !== podUid ||
					state.control.proofId !== proofId)
			)
				return undefined;
			const original = state.lifecycle;
			const existing =
				original?.generation === claim.sandbox.generation &&
				original.resourceFence === claim.resourceFence &&
				original.podUid === podUid &&
				original.proofId === proofId;
			if (!existing && (original || state.pending)) return undefined;
			const admission = {
				operationId: existing ? original.operationId : randomUUID(),
				generation: claim.sandbox.generation,
				resourceFence: claim.resourceFence,
				itemId: claim.itemId,
				leaseOwner: claim.leaseOwner,
				deliveryFence: claim.deliveryFence,
			};
			if (!(await currentLifecycleLease(transaction, sessionId, admission)))
				return undefined;
			const sequence = existing
				? original.sequence
				: Number(
						(
							await transaction<{ sequence: string }[]>`
				update platform.session_sandbox_allocations
				set checkpoint_last_sequence=checkpoint_last_sequence+1 where sandbox_id=${row.sandbox_id}
				returning checkpoint_last_sequence::text as sequence
			`
						)[0]?.sequence,
					);
			if (!Number.isSafeInteger(sequence) || sequence < 1)
				throw new Error("Checkpoint sequence is invalid");
			await writeState(transaction, row.sandbox_id, {
				...state,
				lifecycle: {
					...(existing ? original : {}),
					...admission,
					sequence,
					podUid,
					proofId,
					frozen: true,
				},
			});
			return {
				operationId: admission.operationId,
				sequence,
				...(existing &&
					original.result && { outcome: original.result.outcome }),
				...(state.overLimitSince && { overLimitSince: state.overLimitSince }),
			};
		});
	}

	async isCurrent(request: WorkspaceCheckpointAccessV1) {
		return this.#client.begin(async (transaction) =>
			Boolean(await operation(transaction, request)),
		);
	}

	async uploadPart(request: WorkspaceCheckpointAccessV1, index: number) {
		return this.#client.begin(async (transaction) => {
			const context = await operation(transaction, request);
			if (!context || request.purpose === "restore") return undefined;
			return pendingFor(context, request)?.parts[index];
		});
	}

	async recordPart(
		request: WorkspaceCheckpointAccessV1,
		index: number,
		objectRef: string,
		stored: StoredFileObjectV1,
	) {
		return this.#client.begin(async (transaction) => {
			const context = await operation(transaction, request);
			if (!context || request.purpose === "restore") return false;
			const pending = pendingFor(context, request);
			const part = pending?.parts[index];
			if (
				!pending ||
				!part ||
				part.objectRef !== objectRef ||
				part.sha256 !== stored.sha256 ||
				part.sizeBytes !== stored.sizeBytes ||
				!stored.etag ||
				!stored.version ||
				stored.version === "null" ||
				stored.mediaType !== "application/octet-stream"
			)
				return false;
			if (part.stored) return isDeepStrictEqual(part.stored, stored);
			const parts = pending.parts.map((value, position) =>
				position === index ? { ...value, stored } : value,
			);
			await writeState(transaction, context.allocation.sandbox_id, {
				...context.state,
				pending: { ...pending, parts },
			});
			return true;
		});
	}

	async confirm(
		request: WorkspaceCheckpointAccessV1,
		verify: (parts: readonly ConfirmedPart[]) => Promise<boolean>,
	) {
		const staged = await this.#client.begin(async (transaction) => {
			const context = await operation(transaction, request);
			if (!context || request.purpose === "restore") return undefined;
			if (context.result)
				return {
					outcome: context.result.outcome,
					sequence: context.sequence,
				} as const;
			const pending = pendingFor(context, request);
			if (!pending?.parts.every(confirmed))
				return { outcome: "incomplete" } as const;
			return {
				outcome: "verify",
				pending,
				parts: [
					...(pending.upload.kind === "delta"
						? chainParts(context.state.current)
						: []),
					...pending.parts,
				],
			} as const;
		});
		if (staged?.outcome !== "verify") return staged;
		if (!(await verify(staged.parts)))
			return { outcome: "incomplete" } as const;
		return this.#client.begin(async (transaction) => {
			const context = await operation(transaction, request);
			if (!context) return undefined;
			const { state, sequence } = context;
			if (context.result)
				return { outcome: context.result.outcome, sequence } as const;
			const pending = pendingFor(context, request);
			if (
				!pending ||
				!isDeepStrictEqual(staged.pending, pending) ||
				!pending.parts.every(confirmed)
			)
				return { outcome: "incomplete" } as const;
			const archive: Archive = {
				sequence,
				kind: pending.upload.kind,
				generation: pending.generation,
				resourceFence: pending.resourceFence,
				workspaceBytes: pending.upload.workspaceBytes,
				parts: pending.parts,
			};
			const current: Checkpoint = {
				sequence,
				chain: [
					...(archive.kind === "delta" ? (state.current?.chain ?? []) : []),
					archive,
				],
			};
			const live = new Set(
				[...chainParts(current), ...chainParts(state.current)].map(
					(part) => part.objectRef,
				),
			);
			const retired = chainParts(state.previous).filter(
				(part) => !live.has(part.objectRef),
			);
			const {
				pending: _pending,
				overLimitSince: _overLimitSince,
				...retained
			} = state;
			if (context.pvcArchive && state.archive) {
				await writeState(transaction, context.allocation.sandbox_id, {
					...retained,
					archive: {
						...state.archive,
						candidate: current,
						confirmedPodUid: request.archivePodUid,
						result: {
							outcome: "saved",
							requestDigest: requestDigest(pending.upload),
							sequence,
						},
					},
				});
				return { outcome: "saved", sequence } as const;
			}
			await writeResult(
				transaction,
				context,
				{
					...retained,
					current,
					previous: state.current,
					cleanup: [...(state.cleanup ?? []), ...retired],
				},
				{
					outcome: "saved",
					requestDigest: requestDigest(pending.upload),
					sequence,
				},
			);
			return { outcome: "saved", sequence } as const;
		});
	}

	async restore(request: WorkspaceCheckpointAccessV1) {
		return this.#client.begin(async (transaction) => {
			const context =
				request.purpose === "restore" &&
				(await operation(transaction, request));
			return context
				? {
						sequence: context.sequence,
						chain: context.state.current?.chain ?? [],
					}
				: undefined;
		});
	}

	async cleanupPending(storage: CleanupStorage) {
		const [target] = await this.#client<
			{ sandbox_id: string; conversation_id: string }[]
		>`
			select a.sandbox_id, a.conversation_id from platform.session_sandbox_allocations a
			join platform.conversations c on c.id=a.conversation_id
			where a.workspace_storage='checkpoint' and (
				a.checkpoint_state ? 'expiration' or
				jsonb_array_length(coalesce(a.checkpoint_state->'cleanup','[]')) > 0 or
				(a.checkpoint_state ? 'pending' and (
					a.checkpoint_state->'pending'->>'resourceFence' <> a.resource_fence::text or
					a.checkpoint_state->'pending'->>'generation' <> a.session_generation::text or
					a.checkpoint_state->'pending'->>'generation' <> c.session_generation::text or
					exists (select 1 from platform.conversation_executions e where e.sandbox_id=a.sandbox_id
						and e.checkpoint_admission->>'operationId'=a.checkpoint_state->'pending'->>'operationId'
						and e.status in ('failed','cancelled') and e.checkpoint_result is null)
				))
			)
			order by a.checkpoint_state->>'cleanupAttemptedAt' nulls first, a.sandbox_id
			limit 1
		`;
		if (!target) return false;
		const lockKey = `workspace-checkpoint-cleanup:${target.sandbox_id}`;
		const client = await this.#client.reserve();
		try {
			const [claim] = await client<{ owned: boolean }[]>`
				select pg_try_advisory_lock(hashtextextended(${lockKey},0)) as owned`;
			if (!claim?.owned) return false;
			try {
				await client`begin`;
				let parts: readonly RetiredPart[];
				let expiration: CheckpointExpiration | undefined;
				try {
					const row = await allocation(client, target.conversation_id, true);
					if (!row || row.sandbox_id !== target.sandbox_id) {
						await client`rollback`;
						return false;
					}
					expiration = row.state?.expiration;
					if (expiration && !matchesCheckpointExpiration(row, expiration))
						throw new Error("WORKSPACE_CHECKPOINT_EXPIRATION_CONFLICT");
					const state = await retireStalePending(
						client,
						target.conversation_id,
						row,
						row.state ?? {},
					);
					await writeState(client, row.sandbox_id, {
						...state,
						cleanupAttemptedAt: new Date().toISOString(),
					});
					parts = state.cleanup?.slice(0, 16) ?? [];
					await client`commit`;
				} catch (error) {
					await client`rollback`;
					throw error;
				}
				const attempted: string[] = [];
				const removed: string[] = [];
				for (const part of parts) {
					attempted.push(part.objectRef);
					try {
						if (
							await removeRetiredPart(storage, part, expiration !== undefined)
						)
							removed.push(part.objectRef);
					} catch {
						// Keep the durable candidate so another pass can resume after I/O failure.
					}
				}
				if (attempted.length)
					await client`update platform.session_sandbox_allocations a
						set checkpoint_state=jsonb_set(a.checkpoint_state,'{cleanup}',(
							select coalesce(jsonb_agg(item order by item->>'objectRef'=any(${attempted}::text[]), ordinal),'[]')
							from jsonb_array_elements(a.checkpoint_state->'cleanup') with ordinality as entries(item,ordinal)
							where not (item->>'objectRef'=any(${removed}::text[]))
						)) where a.sandbox_id=${target.sandbox_id}`;
				if (expiration) await completeCheckpointExpiration(client, expiration);
				return parts.length > 0 || expiration !== undefined;
			} finally {
				await client`select pg_advisory_unlock(hashtextextended(${lockKey},0))`;
			}
		} finally {
			client.release();
		}
	}
}
