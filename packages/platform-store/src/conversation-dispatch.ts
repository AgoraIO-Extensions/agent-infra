import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExecutorInstanceMutationV2 } from "@agent-infra/contracts/runtime";
import type { ConversationArchiveTargetProofV1 } from "@agent-infra/platform-core";
import {
	advanceConversationArchiveV1,
	type ConversationDispatchClaimDecisionV1,
	type ConversationDispatchClaimV1,
	type ConversationDispatchOperationV1,
	type ConversationDispatchStateTransitionV1,
	type ConversationDispatchStorePortV1,
	conversationQueueCapacityV1,
	conversationQueueReplyLeadMsV1,
	conversationQueueWaitMsV1,
	decideConversationDispatchCapacityV1,
	decideConversationDispatchRetryTransitionV1,
	parseConversationArchiveStateV1,
	parseConversationPersistedEventPayloadV1,
	parseStoredTaskAuthorizationBoundaryV1,
	planConversationGenerationConfirmationV1,
	planConversationGenerationIsolationV1,
	planTaskSystemControlV1,
	type SessionSandboxDeletionProgressV1,
	type SessionSandboxObservationV1,
	type SessionSandboxReconciliationClaimV1,
	type SessionSandboxResourceIdentityV1,
	type TaskPrincipalV1,
	type TaskUserDirectoryV1,
	type WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import { readCodexWorkspaceSummaryAllocation } from "./codex-workspace-summary.js";
import {
	archiveIntentAuthorityCurrent,
	archiveRecoveryOperation,
	archiveRecoveryScope,
	lockArchiveRecoveryGovernance,
	readArchiveLeaseClock,
	readBoundArchiveRecovery,
} from "./conversation-archive-recovery.js";
import {
	browserReceiptRequired,
	canRecoverBrowserReceipt,
	readBrowserSideEffect,
} from "./conversation-browser-receipt.js";
import { claimWork } from "./conversation-dispatch-claim.js";
import {
	type Client,
	DispatchCapacityUnavailable,
	databaseOperation,
	executionPrincipalProjection,
	requireSafeCounter,
	StaleDispatchLease,
	symbolicCode,
	type Transaction,
	validText,
} from "./conversation-dispatch-common.js";
import { originalOperationBinding } from "./conversation-dispatch-operation-binding.js";
import {
	applyTransition,
	cancelAcceptedTurn,
	cancelStoppedTurn,
	claimMatchesState,
	closeOutbox,
	insertPlatformExecutionStatusForFailure,
	isolationProjection,
	lockConversation,
	lockExecution,
	lockOutbox,
	lockUnleasedExecutionOutbox,
	ownedState,
	queueSupplementMessages,
	readGenerationIsolation,
	readStop,
	renewLease,
	retryOutbox,
	sessionRequiresExecutorDrain,
	settleUnacceptedExecutionWork,
	transactionResult,
} from "./conversation-dispatch-sql.js";
import {
	finishConversationWaitingTasks,
	finishWaitingTask,
	lockWaitingTaskAuthority,
	recordTaskStatus,
	revalidateWaitingTask,
	waitingDecision,
} from "./conversation-dispatch-task.js";
import {
	exactPayload,
	isExecutionOperation,
	isTurn,
	operation,
	requireClaim,
	requireCommand,
	requireLeaseDuration,
	requireTransition,
	terminal,
} from "./conversation-dispatch-validation.js";
import type { EvaluationCurrentPolicyReaderV1 } from "./evaluation-task-authority.js";
import { platformDatabaseUrlFromEnvironment } from "./migrate.ts";
import {
	type PlatformQueueResourceSnapshot,
	readPlatformQueueResourceSnapshot,
} from "./observability-snapshot.js";
import postgres from "./observed-postgres.js";
import {
	type SessionRecoveryWriterStateV1,
	startSessionRecoveryWriterObservationV1,
} from "./session-recovery-writer-observations.js";
import {
	isSessionSandboxCapacityCurrentV1,
	isSessionSandboxPolicyCurrentV1,
	readSessionSandboxRuntimeState,
	readSessionSandboxUpgrading,
	type SessionSandboxWorkerPolicyV1,
} from "./session-sandbox.js";
import {
	claimSandboxReconciliation,
	hasSandboxExecutorRetirement,
	prepareSandboxReconciliation,
	recordSandboxDeletionProgress,
	recordSandboxExecutorRetirement,
	recordSandboxExecutorStartup,
	recordSandboxObservation,
	type SandboxClaimRequest,
	type SessionSandboxClaimWaitReasonV1,
	transitionSandboxExecutorInstance,
} from "./session-sandbox-reconciliation.js";
import { PostgresSessionSandboxReserveStoreV1 } from "./session-sandbox-reserves.js";
import { readLegacyControlRecoveryInTransaction } from "./task-authorization-migration.ts";
import {
	decodePersistedWorkloadStateV1,
	verifiedSessionDeploymentV1,
} from "./workload-reconciliation.ts";
import {
	pinWorkspaceCheckpointForExecution,
	recordUnsavedWorkspaceDetail,
	workspaceCheckpointAllowsHostTerminal,
} from "./workspace-checkpoint-dispatch.js";
import { retireUnsentWorkspaceCheckpoint } from "./workspace-checkpoint-store.js";
export interface PostgresConversationDispatchOptionsV1 {
	/** This Worker has the signed V2 transport and can process an already written archive round. */
	readonly archiveReadinessVersion?: 2;
	readonly maximumWaitingTasksPerAgent?: number;
	readonly evaluationPolicy?: EvaluationCurrentPolicyReaderV1;
	readonly sandboxPolicy?: SessionSandboxWorkerPolicyV1;
	readonly userDirectory?: TaskUserDirectoryV1;
	readonly archiveUserDirectory?: TaskUserDirectoryV1;
	readonly databaseUrl: string;
}

export interface CoreSandboxPodProbeV1 {
	readonly agentId: string;
	readonly sessionId: string;
	readonly sandboxId: string;
	readonly generation: number;
	readonly resourceFence: number;
	readonly pod: SessionSandboxResourceIdentityV1;
	readonly sandbox: SessionSandboxResourceIdentityV1;
}

/**
 * A live Sandbox route can disappear after its reconcile intent has already
 * succeeded. Reopen that same intent so the next Worker pass recreates the
 * Pod/PVC-bound route instead of retrying the Turn forever.
 */
async function reopenSandboxReconciliationForRuntimeUnavailable(
	transaction: Transaction,
	claim: ConversationDispatchClaimV1,
): Promise<boolean> {
	const [row] = await transaction<
		{
			id: string;
			status: string;
			desired_state: string;
			session_generation: string;
		}[]
	>`
		select o.id, o.status, s.desired_state, s.session_generation::text
		from platform.outbox_items o
		join platform.session_sandbox_allocations s on s.conversation_id = o.scope_id
		where o.scope_type = 'conversation'
			and o.scope_id = ${claim.conversationId}
			and o.operation = 'conversation.sandbox.reconcile.v1'
			and o.payload->>'sessionGeneration' = ${String(claim.sessionGeneration)}
			and s.sandbox_id = ${claim.sandbox?.sandboxId ?? null}
			and s.session_generation = ${claim.sessionGeneration}
		for update of o, s
	`;
	if (
		!row ||
		row.session_generation !== String(claim.sessionGeneration) ||
		row.desired_state !== "running" ||
		row.status === "processing"
	)
		return false;
	const updated = await transaction`
		update platform.outbox_items
		set status = case when status in ('succeeded', 'failed') then 'pending' else status end,
			available_at = clock_timestamp(), lease_owner = null,
			lease_expires_at = null, updated_at = clock_timestamp()
		where id = ${row.id}
			and status in ('pending', 'retry_scheduled', 'succeeded', 'failed')
		returning id
	`;
	return updated.length === 1;
}

export class PostgresConversationDispatchStoreV1
	implements ConversationDispatchStorePortV1
{
	readonly #evaluationPolicy: EvaluationCurrentPolicyReaderV1 | undefined;
	readonly #client: Client;
	readonly #userDirectory: TaskUserDirectoryV1 | undefined;
	readonly #archiveUserDirectory: TaskUserDirectoryV1 | undefined;
	readonly #sandboxPolicy: SessionSandboxWorkerPolicyV1 | undefined;
	readonly #maximumWaitingTasksPerAgent: number | undefined;
	readonly #archiveReadinessVersion: 2 | undefined;

	constructor(options: PostgresConversationDispatchOptionsV1) {
		if (!options || typeof options !== "object") {
			throw new TypeError("Conversation dispatch Store options are invalid");
		}
		this.#userDirectory = options.userDirectory;
		this.#archiveUserDirectory = options.archiveUserDirectory;
		this.#archiveReadinessVersion =
			typeof this.#archiveUserDirectory?.resolveUser === "function"
				? options.archiveReadinessVersion
				: undefined;
		this.#maximumWaitingTasksPerAgent = options.maximumWaitingTasksPerAgent;
		this.#evaluationPolicy = options.evaluationPolicy;
		if (
			options.sandboxPolicy &&
			(!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(
				options.sandboxPolicy.namespace,
			) ||
				!/^[a-f0-9]{64}$/.test(options.sandboxPolicy.resourceConfigurationHash))
		)
			throw new TypeError("Sandbox policy is invalid");
		this.#sandboxPolicy = options.sandboxPolicy
			? { ...options.sandboxPolicy }
			: undefined;
		this.#client = postgres(
			platformDatabaseUrlFromEnvironment({
				PLATFORM_DATABASE_URL: options.databaseUrl,
			}),
			// #3447：发现查询的相关子查询让估算成本超过 jit_above_cost，每次轮询 JIT 编译约 1.9 s，
			// 执行本身只要几十毫秒；这个 Store 只做短事务，JIT 没有收益。
			{ connection: { jit: "off" } },
		);
	}

	openSessionReserveStore(
		options: ConstructorParameters<
			typeof PostgresSessionSandboxReserveStoreV1
		>[0],
	) {
		return new PostgresSessionSandboxReserveStoreV1(options, this.#client);
	}

	observeSessionComputeRecovery(
		writer: {
			podUid: string;
			leaseOwner: string;
			configurationSha256: string;
			scopedConfigurationSha256?: string;
			ordinaryCapacitySha256?: string;
			readNetworkMount?: () =>
				| import("@agent-infra/platform-core").WorkerNetworkMountV1
				| undefined;
			ordinaryNamespaceUid?: string;
			readOrdinaryRevision?: () => Promise<number | null>;
		},
		readState: () => SessionRecoveryWriterStateV1,
	) {
		return startSessionRecoveryWriterObservationV1(
			this.#client,
			{ ...writer, component: "platform-worker" },
			readState,
		);
	}

	readResourceSnapshot(
		signal: AbortSignal,
	): Promise<PlatformQueueResourceSnapshot> {
		return readPlatformQueueResourceSnapshot(this.#client, signal);
	}

	/** Observe one settled Core allocation. Its succeeded intent remains eligible for management and idle reclaim during the GET. */
	async probeReadyCoreSandboxPod(
		isReplaced: (binding: CoreSandboxPodProbeV1) => Promise<boolean>,
	): Promise<boolean> {
		const namespace = this.#sandboxPolicy?.namespace;
		if (!namespace) return false;
		const sql = this.#client;
		const eligible = sql`
			o.id = 'conversation:sandbox:' || s.conversation_id || ':' || s.session_generation
			and o.scope_type = 'conversation' and o.scope_id = s.conversation_id
			and o.operation = 'conversation.sandbox.reconcile.v1' and o.status = 'succeeded'
			and s.desired_state = 'running' and s.status = 'ready' and s.resource_fence > 0
			and s.resource_policy->>'podController' = 'sig-core-v1.0.12'
			and s.resource_policy->>'namespace' = ${namespace} and s.resource_observation->>'status' = 'ready'
			and exists (select 1 from platform.conversation_executions e
				where e.conversation_id = s.conversation_id and e.status = 'completed')
			and not exists (select 1 from platform.conversation_executions e
				where e.conversation_id = s.conversation_id and e.status not in ('completed', 'failed', 'cancelled'))`;
		const [row] = await databaseOperation(
			() => sql<
				{
					id: string;
					probe_token: string;
					delivery_fence: string;
					agent_id: string;
					conversation_id: string;
					sandbox_id: string;
					session_generation: string;
					resource_fence: string;
					resource_name: string;
					resource_observation: SessionSandboxObservationV1;
				}[]
			>`
			with due as (
				select o.id, s.agent_id, s.conversation_id, s.sandbox_id, s.session_generation,
					s.resource_fence, s.resource_name, s.resource_observation
				from platform.session_sandbox_allocations s join platform.outbox_items o on ${eligible}
				where o.available_at <= now()
				order by o.available_at, o.id limit 1 for update of o skip locked
			)
			update platform.outbox_items o set available_at = clock_timestamp() + interval '1 minute',
				updated_at = clock_timestamp()
			from due where o.id = due.id
			returning due.*, o.updated_at::text as probe_token, o.delivery_fence`,
		);
		if (!row) return false;
		const resources = row.resource_observation.resources;
		const pod = resources.find((resource) => resource.kind === "Pod");
		const sandbox = resources.find((resource) => resource.kind === "Sandbox");
		if (
			!pod?.uid ||
			!sandbox?.uid ||
			pod.name !== row.resource_name ||
			sandbox.name !== pod.name ||
			pod.namespace !== namespace ||
			sandbox.namespace !== namespace ||
			pod.controllerUid !== sandbox.uid
		)
			return false;
		const podControllerUid = pod.controllerUid;
		if (!podControllerUid) return false;
		const replaced = await isReplaced({
			agentId: row.agent_id,
			sessionId: row.conversation_id,
			sandboxId: row.sandbox_id,
			generation: Number(row.session_generation),
			resourceFence: Number(row.resource_fence),
			pod,
			sandbox,
		});
		if (!replaced) return false;
		// The GET ran outside the transaction. A newer appointment, claim or binding supersedes it.
		const reopened = await databaseOperation(
			() => sql`
			update platform.outbox_items o set status = 'pending', available_at = clock_timestamp(), updated_at = clock_timestamp()
			from platform.session_sandbox_allocations s
			where ${eligible} and o.id = ${row.id} and o.delivery_fence = ${row.delivery_fence}
				and o.updated_at::text = ${row.probe_token}
				and s.sandbox_id = ${row.sandbox_id} and s.resource_fence = ${row.resource_fence}
				and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(s.resource_observation->'resources') = 'array' then s.resource_observation->'resources' else '[]'::jsonb end) r
					where r->>'kind' = 'Pod' and r->>'name' = ${pod.name} and r->>'namespace' = ${pod.namespace}
						and r->>'uid' = ${pod.uid} and r->>'controllerUid' = ${podControllerUid})
				and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(s.resource_observation->'resources') = 'array' then s.resource_observation->'resources' else '[]'::jsonb end) r
					where r->>'kind' = 'Sandbox' and r->>'name' = ${sandbox.name} and r->>'namespace' = ${sandbox.namespace}
						and r->>'uid' = ${sandbox.uid})
			returning o.id`,
		);
		return reopened.length === 1;
	}

	/** #3089：`onWait` 在认领返回 null 时报告固定原因码，只用于观测。 */
	async claimSandboxReconciliation(
		input: Omit<SandboxClaimRequest, "onWait"> & { readonly schemaVersion: 1 },
		onWait?: (reason: SessionSandboxClaimWaitReasonV1) => void,
	) {
		requireCommand(input);
		const policy = this.#sandboxPolicy;
		if (!policy) return null;
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				claimSandboxReconciliation(
					transaction,
					{ ...input, ...(onWait ? { onWait } : {}) },
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async prepareSandboxReconciliation(input: {
		readonly claim: SessionSandboxReconciliationClaimV1;
		readonly leaseDurationMs: number;
	}) {
		requireLeaseDuration(input.leaseDurationMs);
		const policy = this.#sandboxPolicy;
		if (!policy) return false;
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				prepareSandboxReconciliation(
					transaction,
					input.claim,
					input.leaseDurationMs,
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async recordSandboxObservation(input: {
		readonly claim: SessionSandboxReconciliationClaimV1;
		readonly observation: SessionSandboxObservationV1;
	}) {
		const policy = this.#sandboxPolicy;
		if (!policy) return "stale" as const;
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				recordSandboxObservation(
					transaction,
					input.claim,
					input.observation,
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async hasSandboxExecutorRetirement(
		claim: SessionSandboxReconciliationClaimV1,
	) {
		const policy = this.#sandboxPolicy;
		if (!policy) throw new Error("Sandbox policy is unavailable");
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				hasSandboxExecutorRetirement(
					transaction,
					claim,
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async recordSandboxExecutorRetirement(input: {
		readonly claim: SessionSandboxReconciliationClaimV1;
		readonly resources: readonly SessionSandboxResourceIdentityV1[];
	}) {
		const policy = this.#sandboxPolicy;
		if (!policy) return null;
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				recordSandboxExecutorRetirement(
					transaction,
					input.claim,
					input.resources,
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async transitionSandboxExecutorInstance(input: {
		claim: SessionSandboxReconciliationClaimV1;
		mutation: ExecutorInstanceMutationV2;
	}) {
		const policy = this.#sandboxPolicy;
		if (!policy) return null;
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				transitionSandboxExecutorInstance(
					transaction,
					input.claim,
					input.mutation,
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async recordSandboxExecutorStartup(input: {
		readonly claim: SessionSandboxReconciliationClaimV1;
		readonly startupRef: string;
		readonly timeoutMs: number;
	}): Promise<number | null> {
		const policy = this.#sandboxPolicy;
		if (!policy) return null;
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				recordSandboxExecutorStartup(
					transaction,
					input.claim,
					input.startupRef,
					input.timeoutMs,
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async recordSandboxDeletionProgress(input: {
		readonly claim: SessionSandboxReconciliationClaimV1;
		readonly progress: SessionSandboxDeletionProgressV1;
		readonly leaseDurationMs: number;
	}) {
		requireLeaseDuration(input.leaseDurationMs);
		const policy = this.#sandboxPolicy;
		if (!policy) return { status: "stale" as const };
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				recordSandboxDeletionProgress(
					transaction,
					input.claim,
					input.progress,
					input.leaseDurationMs,
					policy,
					this.#userDirectory,
				),
			),
		);
	}

	async #archivePreflightState(
		tx: Transaction,
		claim: ConversationDispatchClaimV1,
	) {
		const conversation = await lockConversation(tx, claim.conversationId);
		const outbox = await lockOutbox(tx, claim.itemId, claim.conversationId);
		const execution = await lockExecution(
			tx,
			claim.conversationId,
			claim.executionId,
		);
		if (!outbox || !conversation || !execution || outbox.status !== "failed")
			return undefined;
		const state = { outbox, conversation, execution };
		const leaseState = {
			...state,
			outbox: {
				...outbox,
				status: "processing" as const,
				lease_owner: claim.leaseOwner,
				lease_expires_at: new Date(outbox.decision_at.getTime() + 1),
				delivery_fence: String(claim.deliveryFence),
			},
		};
		return claimMatchesState(claim, leaseState) ? state : undefined;
	}

	async settleArchiveRecoveryProof(
		input: Parameters<
			NonNullable<ConversationDispatchStorePortV1["settleArchiveRecoveryProof"]>
		>[0],
	) {
		const claim = input.claim;
		const recovery = claim.archiveRecovery;
		const preflightFence = recovery?.preflightFence;
		if (
			!recovery ||
			!preflightFence ||
			!Number.isSafeInteger(input.budgetMs) ||
			input.budgetMs < 1
		)
			return false;
		let reopened = false;
		const committed = await transactionResult(this.#client, async (tx) => {
			let archiveDeadline: number | undefined;
			await lockArchiveRecoveryGovernance(tx, recovery.intentId);
			const state = await this.#archivePreflightState(tx, claim);
			const verified =
				input.proof !== "refused" &&
				state &&
				(await readBoundArchiveRecovery(
					tx,
					state,
					claim,
					this.#archiveUserDirectory,
					input.proof,
				));
			if (verified && state) {
				const { last, priorBinding } = verified;
				const terminalSourceRef =
					priorBinding.terminalSourceRef ??
					`conversation.runtime.terminal:${claim.executionId}:${claim.executionDeliveryFence}`;
				if (priorBinding.terminalSourceRef == null) {
					await tx`
						insert into platform.audit_events (id,trace_id,actor_type,actor_id,action,
							target_type,target_id,outcome,request_id,agent_id,details)
						values (${String(terminalSourceRef)},${claim.traceId},'system',${claim.leaseOwner},
							'conversation.runtime.terminal.observed','execution',${claim.executionId},'succeeded',
							${claim.requestId},${claim.agentId},${tx.json({
								schemaVersion: 1,
								hostSessionRef: claim.hostSessionRef,
								status: claim.executionStatus,
								generation: claim.sessionGeneration,
								executionFence: claim.executionDeliveryFence,
								requestDigest: state.execution.original_operation_digest,
							})})
					`;
				}
				const [clock] = await tx<{ now: number }[]>`
					select floor(extract(epoch from clock_timestamp())*1000)::float8 as now
				`;
				if (!clock) throw new StaleDispatchLease();
				const archive = {
					...advanceConversationArchiveV1({
						ref: recovery.intentId,
						nowMs: clock.now,
						budgetMs: input.budgetMs,
						cursor: state.execution.last_runtime_cursor,
					}),
					revision: last.archive.revision + 1,
				};
				archiveDeadline = archive.deadlineAtMs;
				await tx`
					insert into platform.audit_events (id,trace_id,actor_type,actor_id,action,
						target_type,target_id,outcome,request_id,agent_id,details)
					values (${`conversation.archive:${claim.executionId}:${String(archive.revision).padStart(16, "0")}`},
						${claim.traceId},'system',${claim.leaseOwner},'conversation.archive.observed','execution',
						${claim.executionId},'succeeded',${claim.requestId},${claim.agentId},
						${tx.json({
							binding: { ...priorBinding, terminalSourceRef },
							archive,
							pendingCursor: last.pendingCursor ?? null,
							targetUnavailable: false,
						} as unknown as Parameters<typeof tx.json>[0])})
				`;
				const rows = await tx`
					update platform.outbox_items set status='pending', available_at=clock_timestamp(),
						payload=payload || jsonb_build_object('archiveRecoveryIntentId',${recovery.intentId}::text,'archiveReadinessVersion',2),
						updated_at=clock_timestamp()
					where id=${claim.itemId} and status='failed'
						and delivery_fence=${verified.intent.payload.failedOutboxFence}
					returning id
				`;
				if (rows.length !== 1) throw new StaleDispatchLease();
				reopened = true;
			} else {
				await tx`
					insert into platform.audit_events (id, trace_id, actor_type, actor_id, action,
						target_type, target_id, outcome, request_id, agent_id, details)
					values (${recovery.intentId + ":refused"},${claim.traceId},'system',${claim.leaseOwner},
						'conversation.archive.recovery.refused','execution',${claim.executionId},'failed',
						${claim.requestId},${claim.agentId},${tx.json({ intentId: recovery.intentId })})
				`;
			}
			const [settled] = await tx`
				update platform.outbox_items set status=${reopened ? "succeeded" : "failed"},
					lease_owner=null, lease_expires_at=null, updated_at=clock_timestamp()
				where id=${recovery.intentId} and scope_type=${archiveRecoveryScope}
					and operation=${archiveRecoveryOperation} and scope_id=${claim.itemId}
					and status='processing' and lease_owner=${claim.leaseOwner}
					and delivery_fence=${preflightFence} and lease_expires_at>clock_timestamp()
				returning id
			`;
			if (!settled) throw new StaleDispatchLease();
			if (verified && state) {
				if (
					!(await archiveIntentAuthorityCurrent(
						tx,
						verified.intent.payload.boundary,
						executionPrincipalProjection(state.execution),
						this.#archiveUserDirectory,
					))
				)
					throw new StaleDispatchLease();
				const now = await readArchiveLeaseClock(
					tx,
					verified.intent.lease_expires_at,
				);
				if (
					now === undefined ||
					archiveDeadline === undefined ||
					now >= archiveDeadline
				)
					throw new StaleDispatchLease();
			}
		});
		return committed && reopened;
	}

	/** Recheck the live lease and derive recovery metadata from the original accepted task. */
	async readRuntimeState(input: {
		readonly claim: ConversationDispatchClaimV1;
	}) {
		requireClaim(input.claim);
		const claim = input.claim;
		return databaseOperation(() =>
			this.#client.begin(async (transaction) => {
				await transaction`select set_config('lock_timeout', '5s', true)`;
				if (claim.archiveRecovery)
					await lockArchiveRecoveryGovernance(
						transaction,
						claim.archiveRecovery.intentId,
					);
				const state =
					claim.archiveRecovery?.preflightFence !== undefined
						? await this.#archivePreflightState(transaction, claim)
						: await ownedState(transaction, claim, true);
				if (!state) return null;
				const payload = exactPayload(state.outbox.payload, claim.operation);
				if (!payload) return null;
				const [checkpoint] = await transaction<
					{
						sequence: string;
						operation_id: string | null;
						base_sequence: string | null;
					}[]
				>`
					select e.required_checkpoint_sequence::text as sequence,
						case when e.checkpoint_admission->>'resourceFence'=a.resource_fence::text
							then e.checkpoint_admission->>'operationId' end as operation_id,
						e.checkpoint_admission->>'baseSequence' as base_sequence
					from platform.conversation_executions e
					join platform.session_sandbox_allocations a on a.sandbox_id=e.sandbox_id
					where e.execution_id=${claim.executionId} and e.required_checkpoint_sequence is not null
					and a.workspace_storage='checkpoint'
				`;
				const stop = await readStop(transaction, claim.executionId);
				// 最近一次签发的 stop/撤权控制记录即 Host 当前的闩锁（#2152）。
				const [latched] = await transaction<{ reason: string }[]>`
					select reason from platform.task_control_records
					where execution_id = ${claim.executionId}
						and reason in ('stop', 'authorization_revoked')
					order by created_at desc, id desc
					limit 1
				`;
				const original = await originalOperationBinding(
					transaction,
					state,
					claim,
				);
				if (!original) return null;
				if (
					(claim.operation === "conversation.native-capability.invoke.v1" ||
						claim.operation === "conversation.native-capability.invoke.v2") &&
					terminal(claim.executionStatus) &&
					state.execution.runtime_submit_protocol === "v4" &&
					(state.execution.status !== claim.executionStatus ||
						state.outbox.request_id !== claim.requestId ||
						state.outbox.trace_id !== claim.traceId ||
						!claim.hostSessionRef ||
						claim.hostSessionRef !== state.conversation.host_session_ref ||
						claim.hostSessionRef !== original.originalSubmitHostSessionRef ||
						claim.hostSessionRef !== claim.acceptedOriginalHostSessionRef ||
						claim.hostSessionRef !==
							state.execution.accepted_original_host_session_ref)
				)
					return null;
				const isolation = await readGenerationIsolation(
					transaction,
					claim.conversationId,
					claim.sessionGeneration,
				);
				if (
					isolation &&
					((isolation.execution_id !== claim.executionId &&
						!claim.metadataRecovery) ||
						isolation.original_principal.id !== claim.actorId)
				)
					return null;
				// An in-flight first send writes unknown before contacting Runtime.
				// Its route still needs capacity until the original acceptance is pinned.
				const originalExecutionRecovery =
					(claim.operation === "conversation.turn.stop.v1" ||
						isExecutionOperation(claim.operation)) &&
					(state.execution.accepted_original_host_session_ref !== null ||
						claim.executionStatus === "processing" ||
						claim.executionStatus === "unknown" ||
						claim.metadataRecovery !== undefined);
				const runtimeState = {
					...(state.execution.registered_host_pod_uid &&
					state.execution.registered_session_pod_uid
						? {
								registeredRuntime: {
									hostPodUid: state.execution.registered_host_pod_uid,
									sessionPodUid: state.execution.registered_session_pod_uid,
								},
							}
						: {}),
					sandboxResource:
						state.conversation.sandbox && this.#sandboxPolicy
							? await readSessionSandboxRuntimeState(
									transaction,
									state.conversation.sandbox,
									this.#sandboxPolicy,
									originalExecutionRecovery,
								)
							: null,
					hostSessionRef: state.conversation.host_session_ref,
					...(isolation
						? { generationIsolation: isolationProjection(isolation) }
						: {}),
					runtimeCursor: state.execution.last_runtime_cursor,
					...(payload.metadataRecovery
						? { metadataRecovery: payload.metadataRecovery }
						: {}),
					originalOperationDigest: original.originalOperationDigest,
					...(checkpoint && {
						requiredCheckpointSequence: requireSafeCounter(
							checkpoint.sequence,
							1,
						),
						...(checkpoint.operation_id &&
							checkpoint.base_sequence !== null && {
								workspaceCheckpoint: {
									operationId: checkpoint.operation_id,
									sequence: requireSafeCounter(checkpoint.sequence, 1),
									baseSequence: requireSafeCounter(checkpoint.base_sequence),
								},
							}),
					}),
					...(state.execution.runtime_submit_protocol === null
						? {}
						: {
								runtimeSubmitProtocol: original.runtimeSubmitProtocol,
								originalSubmitHostSessionRef:
									original.originalSubmitHostSessionRef,
							}),
					executionStatus: state.execution.status,
					stopPending: stop?.status === "submitted",
					...(latched?.reason === "stop" ||
					latched?.reason === "authorization_revoked"
						? {
								latchedControlReason: latched.reason as
									| "stop"
									| "authorization_revoked",
							}
						: {}),
				};
				const sandbox = runtimeState.sandboxResource;
				if (
					sandbox?.policy?.namespace === "agent-infra" &&
					!sandbox.paseoStdioCandidate &&
					claim.operation === "conversation.native-capability.invoke.v1" &&
					claim.nativeCapability?.capabilityKind === "skill"
				) {
					const original = await readCodexWorkspaceSummaryAllocation(
						transaction,
						claim.conversationId,
						claim.agentId,
						claim.executionId,
					);
					if (original)
						runtimeState.sandboxResource = {
							...sandbox,
							codexWorkspaceSummaryRef: original.reference,
						};
				}
				// Status, event and ACK sends use this final read after route waits.
				if (
					claim.archiveRecovery &&
					!(await readBoundArchiveRecovery(
						transaction,
						state,
						claim,
						this.#archiveUserDirectory,
					))
				)
					return null;
				return runtimeState;
			}),
		);
	}

	/**
	 * Resolve only the latest authenticated Browser binding already persisted in
	 * Conversation events. This is a read projection under the current outbox
	 * lease; it does not create another Browser or Runtime authority.
	 */
	async readBrowserHandoffBinding(input: {
		readonly claim: ConversationDispatchClaimV1;
	}): Promise<unknown | null> {
		if (input.claim.operation !== "conversation.browser.handoff.v1")
			return null;
		return databaseOperation(() =>
			this.#client.begin(async (transaction) => {
				const state = await ownedState(transaction, input.claim, true);
				if (!state) return null;
				const [row] = await transaction<{ event_payload: unknown }[]>`
					select event_payload
					from platform.conversation_events
					where conversation_id = ${input.claim.conversationId}
						and execution_id = ${input.claim.executionId}
						and event_type = 'browser.handoff'
					order by conversation_cursor desc, event_id desc
					limit 1
				`;
				if (!row) return null;
				let event: ReturnType<typeof parseConversationPersistedEventPayloadV1>;
				try {
					event = parseConversationPersistedEventPayloadV1(row.event_payload);
				} catch {
					return null;
				}
				if (
					event.type !== "browser.handoff" ||
					event.binding.subjectId !== input.claim.actorId ||
					event.binding.agentId !== input.claim.agentId ||
					event.binding.conversationId !== input.claim.conversationId ||
					event.binding.executionId !== input.claim.executionId ||
					event.binding.sessionGeneration !== input.claim.sessionGeneration ||
					event.binding.resourceFence !==
						state.conversation.sandboxResourceFence
				)
					return null;
				return {
					browserAlive: event.status !== "crashed",
					authorized: !["revoked", "expired", "crashed"].includes(event.status),
					subjectId: event.binding.subjectId,
					agentId: event.binding.agentId,
					conversationId: event.binding.conversationId,
					executionId: event.binding.executionId,
					sessionGeneration: event.binding.sessionGeneration,
					resourceFence: event.binding.resourceFence,
					workloadRevision: event.binding.workloadRevision,
					imageDigest: event.binding.imageDigest,
					capabilityVersion: event.binding.capabilityVersion,
					pageRevision: event.binding.pageRevision,
				};
			}),
		);
	}

	async readBrowserSideEffectBinding(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly confirmationId: string;
	}): ReturnType<
		NonNullable<ConversationDispatchStorePortV1["readBrowserSideEffectBinding"]>
	> {
		const command = input.claim.browserHandoff;
		if (
			input.claim.operation !== "conversation.browser.handoff.v1" ||
			!command ||
			!("confirmationId" in command) ||
			command.confirmationId !== input.confirmationId
		)
			return null;
		return databaseOperation(() =>
			this.#client.begin(async (transaction) => {
				const state = await ownedState(transaction, input.claim, true);
				if (
					!state ||
					state.conversation.host_session_ref !== input.claim.hostSessionRef
				)
					return null;
				const original = await readBrowserSideEffect(
					transaction,
					state,
					input.confirmationId,
				);
				if (!original) return null;
				if (
					browserReceiptRequired(state, command) &&
					!canRecoverBrowserReceipt(state, original)
				)
					return null;
				return original;
			}),
		);
	}

	/** Discovery grants no lease; claim rechecks eligibility under database locks. */
	async findDispatchable(input: {
		readonly limit: number;
		readonly afterItemId?: string;
		readonly signal?: AbortSignal;
	}): Promise<
		readonly {
			readonly itemId: string;
			readonly operation:
				| ConversationDispatchOperationV1
				| "conversation.sandbox.reconcile.v1";
			readonly traceParent?: string;
		}[]
	> {
		if (
			!Number.isSafeInteger(input.limit) ||
			input.limit < 1 ||
			input.limit > 256 ||
			(input.afterItemId !== undefined && !validText(input.afterItemId))
		) {
			throw new TypeError("Conversation dispatch discovery is invalid");
		}
		return databaseOperation(async () => {
			const query = this.#client<
				{
					id: string;
					operation:
						| ConversationDispatchOperationV1
						| "conversation.sandbox.reconcile.v1";
					trace_parent: string | null;
				}[]
			>`
				select id, operation, trace_parent
				from platform.outbox_items
				where scope_type = 'conversation'
					and (not (payload ? 'archiveRecoveryIntentId')
						or (${this.#archiveReadinessVersion === 2}
							and payload->'archiveReadinessVersion' = '2'::jsonb))
					and (operation not in ('conversation.turn.submit.v1', 'conversation.turn.regenerate.v1') or not exists (
						select 1 from platform.wecom_conversation_predecessors p
						join platform.conversation_executions e on e.execution_id=p.predecessor_execution_id
						where p.conversation_id=outbox_items.scope_id and e.status not in ('completed','failed','cancelled')
					))
					and operation in (
						'conversation.turn.submit.v1',
						'conversation.turn.regenerate.v1',
						'conversation.turn.supplement.v1',
						'conversation.turn.stop.v1',
						'conversation.native-capability.invoke.v1',
						'conversation.native-capability.invoke.v2',
						'conversation.browser.handoff.v1',
						'conversation.sandbox.reconcile.v1'
					)
					and (
						(status in ('pending', 'retry_scheduled') and available_at <= now())
						or (${this.#archiveReadinessVersion === 2} and status = 'failed' and exists (
							select 1 from platform.outbox_items i
							where i.scope_type=${archiveRecoveryScope} and i.scope_id=outbox_items.id
								and i.operation=${archiveRecoveryOperation}
								and i.payload->'readinessVersion' = '2'::jsonb
								and (i.status='pending' or (i.status='processing' and i.lease_expires_at<=now()))
						))
						or (status = 'processing' and lease_expires_at <= now())
						or (status in ('pending', 'retry_scheduled') and exists (
							select 1 from platform.conversation_executions e
							where e.execution_id = outbox_items.payload->>'executionId'
								and e.conversation_id = outbox_items.scope_id and e.status = 'waiting'
								and ((outbox_items.status = 'pending' and outbox_items.available_at = 'infinity'::timestamptz)
									or e.task_wait_deadline <= now())
						))
						or (status in ('pending', 'retry_scheduled', 'processing')
							and operation = 'conversation.turn.stop.v1'
							and exists (
								select 1 from platform.conversation_stops s
								where s.execution_id = outbox_items.payload->>'executionId'
									and s.confirmation_deadline <= now()
									and s.confirmation_timed_out_at is null
							))
						or (status in ('succeeded', 'failed') and exists (
							select 1 from platform.conversation_generation_tombstones t
							where t.item_id = outbox_items.id and t.status = 'pending'
						))
					)
					and (
						-- Control and terminal recovery are never gated on business readiness.
						operation = 'conversation.turn.stop.v1'
						or (operation in ('conversation.turn.submit.v1', 'conversation.turn.regenerate.v1')
							and not (payload ? 'metadataRecovery') and exists (
								select 1 from platform.conversation_executions e
								join platform.conversations c on c.id = e.conversation_id
								where e.execution_id = outbox_items.payload->>'executionId'
									and c.id = outbox_items.scope_id and e.sandbox_id is null
									and e.personal_runtime_target = c.personal_runtime_target
									and c.principal_type = 'user' and c.actor_id = e.personal_runtime_target->>'ownerId'
							))
						or (operation in ('conversation.turn.submit.v1', 'conversation.turn.regenerate.v1')
							and not (payload ? 'metadataRecovery')
							-- HLD §8.4: discover local never-sent settlement even after Sandbox stop.
							and exists (
								select 1 from platform.conversation_executions e
								join platform.conversations c on c.id=e.conversation_id
									and c.agent_id=e.agent_id and c.actor_id=e.actor_id
									and c.principal_type=e.principal_type and c.channel_id=e.channel_id
									and c.session_generation=e.session_generation
								join platform.agent_applications a on a.agent_id=e.agent_id
								join platform.session_sandbox_allocations s on s.sandbox_id=e.sandbox_id
									and s.conversation_id=c.id and s.agent_id=e.agent_id and s.session_generation=e.session_generation
								where e.execution_id=outbox_items.payload->>'executionId' and c.id=outbox_items.scope_id
									and outbox_items.payload->>'conversationId'=c.id
									and outbox_items.payload->>'sessionGeneration'=e.session_generation::text
									and c.authorization_revision=e.authorization_revision and c.status<>'unavailable'
									and e.status='submitted' and e.delivery_fence=outbox_items.delivery_fence
									and a.status in ('stopped','disabled') and a.desired_state='stopped'
									and e.accepted_original_host_session_ref is null and e.last_runtime_cursor is null
									and (e.original_submit_host_session_ref is null or e.original_submit_host_session_ref=c.host_session_ref)
									and ((e.runtime_submit_protocol is null and e.original_operation_digest is null and e.original_submit_host_session_ref is null)
										or (e.runtime_submit_protocol in ('v2','v4') and length(e.original_operation_digest)>0))
									and not exists (select 1 from platform.conversation_stops st where st.execution_id=e.execution_id and st.status='submitted')
							))
 or (operation in ('conversation.native-capability.invoke.v1','conversation.native-capability.invoke.v2')
 and status in ('pending','retry_scheduled') and attempt_count=0 and delivery_fence=0
 and exists(select 1 from platform.conversation_executions e
 join platform.conversations c on c.id=e.conversation_id and c.agent_id=e.agent_id and c.actor_id=e.actor_id and c.principal_type=e.principal_type and c.channel_id=e.channel_id and c.session_generation=e.session_generation
 join platform.agent_applications a on a.agent_id=e.agent_id
 join platform.session_sandbox_allocations s on s.sandbox_id=e.sandbox_id and s.conversation_id=e.conversation_id and s.session_generation=e.session_generation
 where e.execution_id=outbox_items.payload->>'executionId' and e.conversation_id=outbox_items.scope_id
 and outbox_items.payload->>'conversationId'=c.id and outbox_items.payload->>'actorId'=e.actor_id and e.status='submitted' and e.delivery_fence=0 and e.runtime_submit_protocol is null
 and e.original_operation_digest is null and e.original_submit_host_session_ref is null and e.accepted_original_host_session_ref is null and e.last_runtime_cursor is null
 and a.status='stopped' and a.desired_state='stopped'
 and not coalesce(s.status='ready' and s.desired_state='running' and s.resource_fence>0 and s.resource_observation->>'status'='ready',false)))
						or (status = 'processing' and lease_expires_at <= now())
						or (status in ('succeeded', 'failed') and exists (
							select 1 from platform.conversation_generation_tombstones t
							where t.item_id = outbox_items.id and t.status = 'pending'
						))
						or (
							operation in (
								'conversation.turn.submit.v1',
								'conversation.turn.regenerate.v1',
								'conversation.turn.supplement.v1',
								'conversation.native-capability.invoke.v1',
								'conversation.native-capability.invoke.v2',
								'conversation.browser.handoff.v1'
							)
							and (
								payload ? 'metadataRecovery'
								or exists (
									select 1 from platform.conversation_executions e
									where e.execution_id = outbox_items.payload->>'executionId'
										and e.conversation_id = outbox_items.scope_id
										and e.status = 'waiting'
										and e.task_wait_deadline <= now()
								)
								or exists (
									select 1
									from platform.conversations c
									join platform.session_sandbox_allocations s
										on s.conversation_id = c.id
									where c.id = outbox_items.scope_id
										and s.status = 'ready'
										and s.desired_state = 'running'
										and s.resource_fence > 0
										and s.resource_observation->>'status' = 'ready'
								)
								or (
									-- #3373：只核实状态的恢复不以 Sandbox 就绪为前置。原生能力调用只有记录了
									-- Host Session Ref 时才沿原操作查询。
									operation in (
										'conversation.turn.submit.v1',
										'conversation.turn.regenerate.v1',
									'conversation.native-capability.invoke.v1',
									'conversation.native-capability.invoke.v2'
									)
									and exists (
										select 1
										from platform.conversation_executions e
										join platform.conversations c on c.id = e.conversation_id
										where e.execution_id = outbox_items.payload->>'executionId'
											and e.conversation_id = outbox_items.scope_id
											and (
												e.status in ('processing', 'unknown')
												or (e.status in ('completed', 'failed', 'cancelled')
													and (
												outbox_items.operation in ('conversation.turn.submit.v1', 'conversation.turn.regenerate.v1')
												or (e.runtime_submit_protocol = 'v4'
													and c.host_session_ref = e.original_submit_host_session_ref
													and c.host_session_ref = e.accepted_original_host_session_ref)
											)
													and e.delivery_fence > 0 and e.delivery_fence <= outbox_items.delivery_fence
													and c.host_session_ref is not null)
											)
											and (
												outbox_items.operation not in ('conversation.native-capability.invoke.v1', 'conversation.native-capability.invoke.v2')
												or c.host_session_ref is not null
											)
									)
								)
							)
						)
						or (
							operation = 'conversation.sandbox.reconcile.v1'
							and (
								payload ? 'lifecycle'
								or not exists (
									select 1
									from platform.agent_applications a
									join platform.conversations c on c.agent_id = a.agent_id
									where c.id = outbox_items.scope_id
								)
								or exists (
									select 1
									from platform.agent_applications a
									join platform.conversations c on c.agent_id = a.agent_id
									where c.id = outbox_items.scope_id
										and (
										a.status is distinct from 'stopped'
										and a.status is distinct from 'disabled'
										or a.desired_state is distinct from 'stopped'
											or a.service_availability is not null
										)
									)
							)
						)
					)
				order by
					case when ${input.afterItemId ?? null}::text is null
						or id > ${input.afterItemId ?? null} then 0 else 1 end,
					case when operation = 'conversation.sandbox.reconcile.v1' then 1 else 0 end,
					id
				limit ${input.limit}
			`;
			// 已中止时不触碰这条查询：postgres-js 对尚未执行的查询 cancel() 后再 await，会把
			// 它交给一个连接，连接什么也不发却被标成「已满」，从此不再归还连接池（#2664）。
			if (input.signal?.aborted) return [];
			const onAbort = () => query.cancel();
			input.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const rows = await query;
				return rows.map((row) => ({
					itemId: row.id,
					operation: row.operation,
					...(row.trace_parent ? { traceParent: row.trace_parent } : {}),
				}));
			} catch (error) {
				if (
					input.signal?.aborted &&
					error instanceof postgres.PostgresError &&
					error.code === "57014"
				)
					return [];
				throw error;
			} finally {
				input.signal?.removeEventListener("abort", onAbort);
			}
		});
	}

	async claim(input: {
		readonly schemaVersion: 1;
		readonly itemId: string;
		readonly workerId: string;
		readonly leaseDurationMs: number;
	}): Promise<ConversationDispatchClaimDecisionV1> {
		requireCommand(input);
		try {
			return await databaseOperation(() =>
				this.#client.begin(async (transaction) => {
					await transaction`select set_config('lock_timeout', '5s', true)`;
					return claimWork(
						transaction,
						input,
						this.#userDirectory,
						this.#evaluationPolicy,
						this.#archiveReadinessVersion,
					);
				}),
			);
		} catch (error) {
			if (error instanceof StaleDispatchLease) return { outcome: "stale" };
			throw error;
		}
	}

	async beginGenerationIsolation(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly failureCode: "RUNTIME_SESSION_RECOVERY_FAILED";
		readonly hostSessionRef: string;
	}): Promise<boolean> {
		requireClaim(input.claim);
		return transactionResult(this.#client, async (transaction) => {
			const claim = input.claim;
			const state = await ownedState(transaction, claim, true);
			if (!state) throw new StaleDispatchLease();
			if (
				!validText(input.hostSessionRef) ||
				(state.conversation.host_session_ref !== null &&
					state.conversation.host_session_ref !== input.hostSessionRef)
			)
				throw new StaleDispatchLease();
			const existing = await readGenerationIsolation(
				transaction,
				claim.conversationId,
				claim.sessionGeneration,
			);
			if (existing) {
				if (
					existing.item_id !== claim.itemId ||
					existing.execution_id !== claim.executionId
				)
					throw new StaleDispatchLease();
				return;
			}
			const [authorization] = await transaction<
				{ id: string; boundary: unknown }[]
			>`
        select id, boundary from platform.task_authorization_records where execution_id = ${claim.executionId} for update
      `;
			let originalPrincipal: TaskPrincipalV1;
			let controlSourceId: string;
			let authorizationRecordId: string;
			if (authorization) {
				const boundary = parseStoredTaskAuthorizationBoundaryV1(
					authorization.boundary,
				);
				planTaskSystemControlV1({
					reason: "generation_isolation",
					workerId: claim.leaseOwner,
					boundary,
					execution: {
						executionId: claim.executionId,
						conversationId: claim.conversationId,
						sessionGeneration: claim.sessionGeneration,
						actorId: claim.actorId,
						principal: executionPrincipalProjection(state.execution),
						agentId: claim.agentId,
						channelId: claim.channelId,
						authorizationRevision: claim.authorizationRevision,
						status: state.execution.status,
					},
				});
				const principal = boundary.principal;
				if (
					principal.kind !== state.execution.principal_type ||
					principal.id !== claim.actorId
				)
					throw new StaleDispatchLease();
				originalPrincipal = principal;
				controlSourceId = authorization.id;
				authorizationRecordId = authorization.id;
			} else {
				await readLegacyControlRecoveryInTransaction(
					transaction,
					claim.executionId,
				);
				// A generation isolation control must be bound to a persisted
				// authorization record. Legacy evidence without that record cannot
				// satisfy the integrity foreign key and therefore fails closed.
				throw new StaleDispatchLease();
			}
			const plan = planConversationGenerationIsolationV1({
				claim: { ...claim, hostSessionRef: input.hostSessionRef },
				originalPrincipal,
				controlSourceId,
				failureCode: input.failureCode,
			});
			const controlRecordId = randomUUID();
			await transaction`
        insert into platform.task_control_records (id, execution_id, authorization_record_id, reason)
        values (${controlRecordId}, ${claim.executionId}, ${authorizationRecordId}, 'generation_isolation')
      `;
			await transaction`
        insert into platform.conversation_generation_tombstones
          (operation_id, conversation_id, session_generation, execution_id, item_id, control_record_id, control_source_id, original_principal, host_session_ref, failure_code)
        values (${plan.operationId}, ${claim.conversationId}, ${claim.sessionGeneration}, ${claim.executionId}, ${claim.itemId}, ${controlRecordId},
          ${plan.controlSourceId}, ${transaction.json(plan.originalPrincipal)}, ${input.hostSessionRef}, ${plan.failureCode})
      `;
			await transaction`
				insert into platform.audit_events (id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
				values (${randomUUID()}, ${claim.traceId}, 'system', ${claim.leaseOwner}, ${plan.auditAction}, 'conversation', ${claim.conversationId}, 'succeeded',
					${claim.requestId}, ${claim.agentId}, ${transaction.json({
						originalPrincipal: plan.originalPrincipal,
						controlSourceId,
						authorizationRecordId,
						controlRecordId,
						operationId: plan.operationId,
						reason: plan.reason,
						failureCode: plan.failureCode,
						executionId: claim.executionId,
						sessionGeneration: claim.sessionGeneration,
					})})
      `;
			await transaction`update platform.conversations set host_session_ref = ${input.hostSessionRef}, updated_at = clock_timestamp() where id = ${claim.conversationId}`;
		});
	}

	async confirmGenerationIsolation(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly operationId: string;
		readonly hostSessionRef: string;
	}): Promise<boolean> {
		requireClaim(input.claim);
		return transactionResult(this.#client, async (transaction) => {
			const claim = input.claim;
			const state = await ownedState(transaction, claim, true);
			if (!state) throw new StaleDispatchLease();
			const isolation = await readGenerationIsolation(
				transaction,
				claim.conversationId,
				claim.sessionGeneration,
			);
			if (
				!isolation ||
				isolation.operation_id !== input.operationId ||
				isolation.item_id !== claim.itemId ||
				isolation.execution_id !== claim.executionId ||
				isolation.original_principal.id !== claim.actorId ||
				isolation.host_session_ref !== input.hostSessionRef ||
				state.conversation.host_session_ref !== input.hostSessionRef ||
				claim.generationIsolation?.controlRecordId !==
					isolation.control_record_id
			)
				throw new StaleDispatchLease();
			const [pendingMetadata] =
				await transaction`select 1 from platform.outbox_items where scope_type = 'conversation' and scope_id = ${claim.conversationId}
				and id <> ${claim.itemId} and payload->>'sessionGeneration' = ${String(claim.sessionGeneration)} and payload ? 'metadataRecovery'
				and status in ('pending', 'retry_scheduled', 'processing') limit 1`;
			if (pendingMetadata) throw new StaleDispatchLease();
			const plan = planConversationGenerationConfirmationV1({
				...claim,
				executionStatus: state.execution.status,
			});
			// 尚未开始的等待 Execution（含排队消息）随会话不可用一并终结，不留下永远等待的消息。
			await finishConversationWaitingTasks(
				transaction,
				claim.conversationId,
				claim.sessionGeneration,
				claim.leaseOwner,
			);
			const failed = await transaction<{ execution_id: string }[]>`
        update platform.conversation_executions set status = 'failed', updated_at = clock_timestamp()
        where conversation_id = ${claim.conversationId} and session_generation = ${claim.sessionGeneration}
          and status::text = any(${plan.executionStatusesToFail}) returning execution_id
      `;
			for (const execution of failed)
				await insertPlatformExecutionStatusForFailure(
					transaction,
					claim.conversationId,
					execution.execution_id,
					"failed",
				);
			await transaction`
        update platform.outbox_items set status = 'failed', lease_owner = null, lease_expires_at = null, updated_at = clock_timestamp()
        where scope_type = 'conversation' and scope_id = ${claim.conversationId} and id <> ${claim.itemId}
          and operation = any(${plan.businessOperations})
          and payload->>'sessionGeneration' = ${String(claim.sessionGeneration)} and status in ('pending', 'retry_scheduled', 'processing')
      `;
			await transaction`
        update platform.conversation_messages set status = 'failed', failure_code = ${plan.failureCode}, updated_at = clock_timestamp()
        where conversation_id = ${claim.conversationId} and status = 'submitted' and message_id in (select payload->>'messageId' from platform.outbox_items where scope_type = 'conversation' and scope_id = ${claim.conversationId} and operation = 'conversation.turn.supplement.v1' and payload->>'sessionGeneration' = ${String(claim.sessionGeneration)})
          and execution_id in (select execution_id from platform.conversation_executions where conversation_id = ${claim.conversationId} and session_generation = ${claim.sessionGeneration})
      `;
			await transaction`
        update platform.conversation_stops set status = 'completed', updated_at = clock_timestamp()
        where execution_id in (select execution_id from platform.conversation_executions where conversation_id = ${claim.conversationId} and session_generation = ${claim.sessionGeneration})
          and status = 'submitted'
      `;
			for (const execution of failed)
				await transaction`
        insert into platform.audit_events (id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
        values (${randomUUID()}, ${claim.traceId}, 'system', ${claim.leaseOwner}, ${plan.executionAuditAction}, 'execution', ${execution.execution_id}, 'succeeded',
          ${claim.requestId}, ${claim.agentId}, ${transaction.json({
						operationId: isolation.operation_id,
						originalPrincipal: isolation.original_principal,
						reason: plan.failureCode,
						sessionGeneration: claim.sessionGeneration,
					})})
      `;
			await closeOutbox(
				transaction,
				state,
				claim,
				plan.originalOutboxStatus,
				plan.failureCode,
			);
			await transaction`
        update platform.conversations set session_generation = ${plan.nextGeneration}, status = ${plan.conversationStatus}, updated_at = clock_timestamp()
        where id = ${claim.conversationId} and session_generation = ${claim.sessionGeneration}
      `;
			// Capture the source before changing the allocation generation/fence. The
			// same durable intent is resumed by later management; no second allocation.
			await transaction`update platform.outbox_items o set payload = o.payload || jsonb_build_object('sourceSnapshot',
				jsonb_build_object('sandbox', ${transaction.json(claim.sandbox as unknown as Parameters<typeof transaction.json>[0])},
					'resourceFence', a.resource_fence, 'policy', a.resource_policy, 'observation', a.resource_observation, 'deployment', o.payload->'deployment',
					'modelProjection', o.payload->'modelProjection'))
				from platform.session_sandbox_allocations a where a.conversation_id = ${claim.conversationId}
					and o.scope_type = 'conversation' and o.scope_id = a.conversation_id
					and o.operation = 'conversation.sandbox.reconcile.v1'
					and o.payload->>'sessionGeneration' = ${String(claim.sessionGeneration)}`;
			const rebound = await transaction<{ sandbox_id: string }[]>`
				update platform.session_sandbox_allocations
				set session_generation = ${plan.nextGeneration}, resource_fence = resource_fence + 1,
					status = 'unavailable', updated_at = clock_timestamp()
				where conversation_id = ${claim.conversationId} and sandbox_id = ${claim.sandbox?.sandboxId ?? null}
					and session_generation = ${claim.sessionGeneration}
				returning sandbox_id
			`;
			if (rebound.length !== 1)
				throw new Error("Sandbox generation binding changed");
			// The confirmed Runtime barrier invalidates the source resource lease too.
			// Retain its identities/PVC as evidence; it does not prove resource absence.
			await transaction`update platform.outbox_items
				set status = 'failed', lease_owner = null, lease_expires_at = null, updated_at = clock_timestamp()
				where scope_type = 'conversation' and scope_id = ${claim.conversationId}
					and operation = 'conversation.sandbox.reconcile.v1'
					and payload->>'sessionGeneration' = ${String(claim.sessionGeneration)}
					and status in ('pending', 'retry_scheduled', 'processing')`;
			await transaction`update platform.conversation_generation_tombstones set status = 'confirmed', confirmed_at = clock_timestamp() where operation_id = ${isolation.operation_id}`;
			await transaction`
        insert into platform.audit_events (id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
        values (${randomUUID()}, ${claim.traceId}, 'system', ${claim.leaseOwner}, ${plan.confirmationAuditAction}, 'conversation', ${claim.conversationId}, 'succeeded',
          ${claim.requestId}, ${claim.agentId}, ${transaction.json({
						operationId: isolation.operation_id,
						originalPrincipal: isolation.original_principal,
						previousGeneration: claim.sessionGeneration,
						sessionGeneration: plan.nextGeneration,
					})})
      `;
		});
	}

	async renew(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly leaseDurationMs: number;
	}): Promise<boolean> {
		requireClaim(input.claim);
		requireLeaseDuration(input.leaseDurationMs);
		return transactionResult(this.#client, async (transaction) => {
			// Stop changes authority, not ownership of the original event drain.
			const state = await ownedState(transaction, input.claim, true);
			if (!state) throw new StaleDispatchLease();
			await renewLease(transaction, input.claim, input.leaseDurationMs);
		});
	}

	async prepareRuntimeDispatch(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly leaseDurationMs: number;
	}): Promise<
		| boolean
		| "capacity_wait"
		| "capacity_unavailable"
		| "sandbox_wait"
		| "stop_changed"
	> {
		requireClaim(input.claim);
		if (input.claim.metadataRecovery)
			throw new TypeError("Metadata recovery cannot dispatch business work");
		requireLeaseDuration(input.leaseDurationMs);
		let settledWaiting = false;
		let releasedForStopChange = false;
		try {
			const prepared = await transactionResult(
				this.#client,
				async (transaction) => {
					// 回调若被重试，上一次尝试留下的标志不能带到这一次。
					releasedForStopChange = false;
					await lockWaitingTaskAuthority(transaction, input.claim.itemId);
					// Governance precedes Agent; management uses this same Agent row.
					// Never hold another Conversation's execution lock while waiting for it.
					await transaction`select id from platform.agents where id = ${input.claim.agentId} for update`;
					// Read only after acquiring the lock: a join evaluated while waiting could
					// retain a pre-lock snapshot of application or reconciliation state.
					const [agent] = await transaction<
						{
							runtime_revision: string;
							status: string | null;
							desired_state: string | null;
							service_availability: string | null;
							workload_revision: string | null;
							fence: string | null;
							registered_target: import("postgres").JSONValue | null;
							state: unknown;
						}[]
					>`
				select coalesce(cr.runtime_revision, a.current_configuration_revision)::text as runtime_revision,
					ap.status, ap.desired_state,
					ap.service_availability, ap.workload_revision::text, ap.fence::text, w.state, r.registration as registered_target
				from platform.agents a
				left join platform.agent_configuration_revisions cr
					on cr.agent_id = a.id and cr.revision = a.current_configuration_revision
				left join platform.agent_applications ap on ap.agent_id = a.id
				left join platform.workload_reconciliations w on w.agent_id = a.id
				left join platform.runtime_target_registrations r on r.agent_id = a.id and r.source = 'managed'
					where a.id = ${input.claim.agentId}
				`;
					if (!agent)
						throw new DispatchCapacityUnavailable("capacity_unavailable");
					const state = await ownedState(transaction, input.claim);
					if (!state) {
						// 认领之后 stop 才被受理：认领作废，但并没有丢失租约（放开 stop 比较后
						// 其余认领条件仍成立）。立即把条目释放为可重新认领，让下一次认领看到
						// stop；否则它会一直持有租约到期，而 stop 工作项在原始响应开始之前只能
						// 重试，整个停止被拖满一个租约（#2534）。
						const changed = await ownedState(transaction, input.claim, true);
						if (changed) {
							await retryOutbox(
								transaction,
								changed,
								input.claim,
								0,
								"DISPATCH_STOP_CHANGED",
							);
							releasedForStopChange = true;
							return;
						}
						throw new StaleDispatchLease();
					}
					const pendingIsolation = await readGenerationIsolation(
						transaction,
						input.claim.conversationId,
						input.claim.sessionGeneration,
					);
					if (state.execution.status === "waiting") {
						if (
							!(await revalidateWaitingTask(
								transaction,
								state,
								input.claim.leaseOwner,
								this.#userDirectory,
								this.#evaluationPolicy,
							))
						) {
							settledWaiting = true;
							return;
						}
						const decision = await waitingDecision(
							transaction,
							state,
							agent,
							Boolean(pendingIsolation),
						);
						if (decision.outcome === "fail") {
							await finishWaitingTask(
								transaction,
								state,
								"failed",
								decision.reason,
								input.claim.leaseOwner,
							);
							settledWaiting = true;
							return;
						}
						if (decision.outcome === "wait")
							throw new DispatchCapacityUnavailable("capacity_wait");
					}
					// #3373：只核实状态的恢复不以 Sandbox 就绪为前置（与认领一致）。
					const statusRecovery =
						isExecutionOperation(input.claim.operation) &&
						(input.claim.executionStatus === "processing" ||
							input.claim.executionStatus === "unknown") &&
						(isTurn(input.claim.operation) ||
							state.conversation.host_session_ref !== null);
					if (
						!state.conversation.sandbox_ready &&
						input.claim.operation !== "conversation.turn.stop.v1" &&
						!statusRecovery
					)
						// An upgrading Sandbox is this Session's own wait, not
						// Agent capacity (ADR 0023).
						throw new DispatchCapacityUnavailable(
							(await readSessionSandboxUpgrading(
								transaction,
								input.claim.conversationId,
							))
								? "sandbox_wait"
								: "capacity_wait",
						);
					if (
						pendingIsolation &&
						input.claim.operation !== "conversation.turn.stop.v1"
					)
						throw new StaleDispatchLease();
					if (
						(input.claim.operation ===
							"conversation.native-capability.invoke.v1" ||
							input.claim.operation ===
								"conversation.native-capability.invoke.v2") &&
						state.execution.status === "submitted" &&
						state.conversation.status !== "ready"
					)
						throw new DispatchCapacityUnavailable("capacity_wait");
					if (
						isExecutionOperation(input.claim.operation) &&
						(state.execution.status === "submitted" ||
							state.execution.status === "waiting")
					) {
						let workload: WorkloadReconciliationStateV1;
						let desired: ReturnType<typeof verifiedSessionDeploymentV1>;
						try {
							const decoded = decodePersistedWorkloadStateV1(
								agent?.state,
								input.claim.agentId,
							);
							if (!agent?.registered_target || !decoded || decoded.legacy)
								throw new Error();
							workload = decoded.state;
							desired = verifiedSessionDeploymentV1(workload.verified);
						} catch {
							throw new DispatchCapacityUnavailable("capacity_unavailable");
						}
						const [occupancy] = await transaction<
							{ processing: string; unknown: string }[]
						>`
							select count(*) filter (where status = 'processing')::text as processing,
									count(*) filter (where status = 'unknown' or (status <> 'processing' and exists (
										select 1 from platform.conversation_generation_tombstones t
										where t.execution_id = conversation_executions.execution_id
											and t.status = 'pending'
									)))::text as unknown
							from platform.conversation_executions where agent_id = ${input.claim.agentId}
								and (status in ('processing', 'unknown') or exists (select 1 from platform.conversation_generation_tombstones t where t.execution_id = conversation_executions.execution_id and t.status = 'pending'))
						`;
						let capacityDecision: ReturnType<
							typeof decideConversationDispatchCapacityV1
						>;
						try {
							// The Core decision consumes this locked snapshot, before any occupied state is written.
							capacityDecision = decideConversationDispatchCapacityV1({
								operation: input.claim.operation,
								agentId: input.claim.agentId,
								modelConfigurationRevision:
									input.claim.modelConfigurationRevision,
								// 投递就绪比较 Runtime 修订：只改渠道不让已受理任务等待（ADR-0028）。
								runtimeRevision: requireSafeCounter(agent.runtime_revision, 1),
								status: agent.status,
								desiredState: agent.desired_state,
								serviceAvailability: agent.service_availability,
								workloadRevision: requireSafeCounter(
									agent.workload_revision,
									1,
								),
								fence: requireSafeCounter(agent.fence, 1),
								workload,
								deployment: {
									agentId: desired.agentId,
									configurationRevision: desired.configRevision,
									interactionMode: desired.runtimeManifest.interactionMode,
									imageDigest: desired.imageDigest,
									resourceProfileRef: desired.resourceProfileRef,
								},
								occupancy: {
									processing: requireSafeCounter(occupancy?.processing),
									unknown: requireSafeCounter(occupancy?.unknown),
								},
							});
						} catch (error) {
							if (error instanceof DispatchCapacityUnavailable) throw error;
							throw new DispatchCapacityUnavailable("capacity_unavailable");
						}
						if (capacityDecision !== "admit")
							throw new DispatchCapacityUnavailable(capacityDecision);
						// A Sandbox prepared for an earlier Runtime or Workload
						// revision cannot serve this Turn. Keep it waiting without
						// reserving capacity; never write unknown for work that is
						// not going to be sent (HLD §8.4).
						const binding = state.conversation.sandbox;
						const [allocation] = binding
							? await transaction<
									{
										resource_policy: unknown;
										pod_uid: string | null;
										workspace_storage: string;
									}[]
								>`
								select resource_policy, workspace_storage, (select case when count(*)=1 then min(r->>'uid') end from jsonb_array_elements(resource_observation->'resources') as r
							where r->>'kind'='Pod' and r->>'name'=resource_name and r->>'namespace'=resource_policy->>'namespace') as pod_uid
							from platform.session_sandbox_allocations
								where sandbox_id = ${binding.sandboxId}
									and conversation_id = ${binding.sessionId}
									and session_generation = ${binding.generation}
							`
							: [];
						const policy = (allocation?.resource_policy ?? null) as Parameters<
							typeof isSessionSandboxPolicyCurrentV1
						>[0]["policy"];
						let sandboxCurrent: boolean;
						try {
							sandboxCurrent =
								!!binding &&
								(!this.#sandboxPolicy ||
									policy?.namespace === this.#sandboxPolicy.namespace) &&
								isSessionSandboxPolicyCurrentV1({
									agentId: input.claim.agentId,
									policy,
									runtimeRevision: requireSafeCounter(
										agent.runtime_revision,
										1,
									),
									managementFence: requireSafeCounter(agent.fence, 1),
									lifecycleRevision: requireSafeCounter(
										agent.workload_revision,
										1,
									),
									workloadState: agent.state,
									capacityCurrent: (hash, capacity) =>
										isSessionSandboxCapacityCurrentV1(
											hash,
											capacity,
											this.#sandboxPolicy,
										),
								});
						} catch {
							throw new DispatchCapacityUnavailable("capacity_unavailable");
						}
						if (!sandboxCurrent && binding && this.#sandboxPolicy) {
							const originalSession = await readSessionSandboxRuntimeState(
								transaction,
								binding,
								this.#sandboxPolicy,
							);
							sandboxCurrent =
								originalSession?.retainedOrdinaryBusiness === true;
						}
						if (!sandboxCurrent || !policy || !allocation?.pod_uid)
							throw new DispatchCapacityUnavailable("sandbox_wait");
						if (input.claim.channelId === "eval") {
							const preparedRuntime = {
								configurationRevision: desired.configRevision,
								imageDigest: desired.imageDigest,
								resourceConfigurationHash: policy.resourceConfigurationHash,
							};
							const bound =
								await transaction`update platform.evaluation_sample_tasks set data=jsonb_set(data,'{preparedRuntime}',${transaction.json(preparedRuntime)}) where execution_id=${input.claim.executionId} and (data->'preparedRuntime' is null or data->'preparedRuntime'=${transaction.json(preparedRuntime)}) returning id`;
							if (bound.length !== 1) throw new StaleDispatchLease();
						}
						const original = await originalOperationBinding(
							transaction,
							state,
							input.claim,
						);
						if (
							!original ||
							(workload.verified?.configuration.source.kind === "standard"
								? original.runtimeSubmitProtocol !== "v4" &&
									!(
										input.claim.channelId === "web" &&
										original.runtimeSubmitProtocol === "v2"
									)
								: original.runtimeSubmitProtocol !== "v2")
						)
							throw new DispatchCapacityUnavailable("capacity_unavailable");
						const checkpointSequence =
							allocation.workspace_storage === "checkpoint"
								? await pinWorkspaceCheckpointForExecution(
										transaction,
										input.claim,
									)
								: null;
						const rows = await transaction<{ execution_id: string }[]>`
					update platform.conversation_executions
					set status = 'unknown', runtime_submit_protocol = ${original.runtimeSubmitProtocol},
							required_checkpoint_sequence = ${checkpointSequence},
								checkpoint_admission = case when ${checkpointSequence}::bigint is null then null
									else coalesce(checkpoint_admission, jsonb_build_object(
										'operationId', ${randomUUID()}::text,
										'resourceFence', ${input.claim.sandboxResourceFence ?? null}::bigint,
										'baseSequence', coalesce((select (checkpoint_state->'current'->>'sequence')::bigint
											from platform.session_sandbox_allocations where sandbox_id = ${binding?.sandboxId ?? null}), 0),
										'authorizationRevision', ${input.claim.authorizationRevision}::text
									)) end,
							managed_runtime_target = jsonb_build_object('registration',${transaction.json(agent.registered_target)}::jsonb,'sessionPodUid',${allocation.pod_uid}::text),
						original_operation_digest = ${original.originalOperationDigest},
						original_submit_host_session_ref = ${original.originalSubmitHostSessionRef},
						updated_at = clock_timestamp()
					where execution_id = ${input.claim.executionId}
						and conversation_id = ${input.claim.conversationId}
						and session_generation = ${input.claim.sessionGeneration}
						and delivery_fence = ${input.claim.executionDeliveryFence}
						and status = ${state.execution.status}
						and (managed_runtime_target is null or managed_runtime_target = jsonb_build_object('registration',${transaction.json(agent.registered_target)}::jsonb,'sessionPodUid',${allocation.pod_uid}::text))
							and runtime_submit_protocol is not distinct from ${state.execution.runtime_submit_protocol}
						and original_operation_digest is not distinct from ${state.execution.original_operation_digest}
						and original_submit_host_session_ref is not distinct from ${state.execution.original_submit_host_session_ref}
					returning execution_id
				`;
						if (rows.length !== 1) throw new StaleDispatchLease();
						await recordTaskStatus(
							transaction,
							state,
							"unknown",
							input.claim.leaseOwner,
						);
					}
					await renewLease(transaction, input.claim, input.leaseDurationMs);
				},
			);
			if (releasedForStopChange) return "stop_changed";
			return prepared && !settledWaiting;
		} catch (error) {
			if (error instanceof DispatchCapacityUnavailable) return error.outcome;
			throw error;
		}
	}

	/** Read original checkpoint authority after the dispatch write-ahead. */
	async readWorkspaceCheckpointDispatch(claim: ConversationDispatchClaimV1) {
		requireClaim(claim);
		return databaseOperation(() =>
			this.#client.begin(async (transaction) => {
				const state = await ownedState(transaction, claim, true);
				if (
					!state ||
					claim.metadataRecovery ||
					!isExecutionOperation(claim.operation) ||
					!state.conversation.sandbox
				)
					return undefined;
				const [admission] = await transaction<
					{ operation_id: string; sequence: string; base_sequence: string }[]
				>`
				select e.checkpoint_admission->>'operationId' as operation_id,
					e.required_checkpoint_sequence::text as sequence,
					e.checkpoint_admission->>'baseSequence' as base_sequence
				from platform.conversation_executions e join platform.session_sandbox_allocations a on a.sandbox_id=e.sandbox_id
				where e.execution_id=${claim.executionId} and e.required_checkpoint_sequence is not null
					and e.checkpoint_admission->>'resourceFence' = a.resource_fence::text
					and a.workspace_storage='checkpoint'
			`;
				return admission
					? {
							operationId: admission.operation_id,
							sequence: requireSafeCounter(admission.sequence, 1),
							baseSequence: requireSafeCounter(admission.base_sequence),
						}
					: undefined;
			}),
		);
	}

	/**
	 * Undo prepareRuntimeDispatch's unknown write-ahead for a Turn whose Runtime
	 * request was provably never sent. Only the same lease and delivery fence may
	 * do this; the pinned original operation stays authoritative for the retry.
	 */
	async releaseUnsentDispatch(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly retryDelayMs: number;
		readonly errorCode: string;
		readonly hostSessionRef?: string;
	}): Promise<boolean> {
		requireClaim(input.claim);
		const recoveringUnacceptedTurn =
			input.claim.executionStatus === "unknown" &&
			!input.claim.metadataRecovery &&
			isExecutionOperation(input.claim.operation);
		const original = recoveringUnacceptedTurn
			? input.claim.taskWaitOrder === undefined
				? "submitted"
				: "waiting"
			: input.claim.executionStatus;
		if (
			input.claim.metadataRecovery ||
			!isExecutionOperation(input.claim.operation) ||
			(!recoveringUnacceptedTurn &&
				input.claim.executionStatus !== "submitted" &&
				input.claim.executionStatus !== "waiting") ||
			!Number.isSafeInteger(input.retryDelayMs) ||
			input.retryDelayMs < 0 ||
			input.retryDelayMs > 86_400_000 ||
			!symbolicCode.test(input.errorCode) ||
			(input.hostSessionRef !== undefined && !validText(input.hostSessionRef))
		)
			throw new TypeError("Conversation dispatch release is invalid");
		return transactionResult(this.#client, async (transaction) => {
			// 请求确实没有发出，stop 在认领之后才被受理不影响这个事实：放开 stop 比较，
			// 否则释放失败，条目一直持有租约，stop 工作项只能等它到期（#2534）。
			const state = await ownedState(transaction, input.claim, true);
			if (
				state?.execution.status !== "unknown" ||
				state.execution.accepted_original_host_session_ref !== null ||
				state.execution.last_runtime_cursor !== null ||
				state.conversation.host_session_ref !== input.claim.hostSessionRef ||
				(input.hostSessionRef !== undefined &&
					state.conversation.host_session_ref !== null &&
					state.conversation.host_session_ref !== input.hostSessionRef)
			)
				throw new StaleDispatchLease();
			// #3373：未提交结果带回 Host Session Ref；尚未记录时一并保存，之后的状态核实可以沿它查询。
			if (
				input.hostSessionRef !== undefined &&
				state.conversation.host_session_ref === null
			) {
				const recorded = await transaction<{ id: string }[]>`
					update platform.conversations
					set host_session_ref = ${input.hostSessionRef}, updated_at = clock_timestamp()
					where id = ${input.claim.conversationId}
						and session_generation = ${input.claim.sessionGeneration}
						and authorization_revision = ${input.claim.authorizationRevision}
						and host_session_ref is null
					returning id
				`;
				if (recorded.length !== 1) throw new StaleDispatchLease();
			}
			await retireUnsentWorkspaceCheckpoint(
				transaction,
				input.claim.conversationId,
				input.claim.executionId,
			);
			const rows = await transaction<{ execution_id: string }[]>`
				update platform.conversation_executions
				set status = ${original}, managed_runtime_target = null,
					required_checkpoint_sequence=null, checkpoint_admission=null, updated_at = clock_timestamp()
				where execution_id = ${input.claim.executionId}
					and conversation_id = ${input.claim.conversationId}
					and session_generation = ${input.claim.sessionGeneration}
					and delivery_fence = ${input.claim.executionDeliveryFence}
					and status = 'unknown' and checkpoint_result is null
				returning execution_id
			`;
			if (rows.length !== 1) throw new StaleDispatchLease();
			state.execution.status = original;
			await recordTaskStatus(
				transaction,
				state,
				original,
				input.claim.leaseOwner,
			);
			await retryOutbox(
				transaction,
				state,
				input.claim,
				input.retryDelayMs,
				input.errorCode,
			);
		});
	}

	async cancelUnaccepted(input: {
		readonly claim: ConversationDispatchClaimV1;
	}): Promise<boolean> {
		requireClaim(input.claim);
		return transactionResult(this.#client, async (transaction) => {
			const state = await ownedState(transaction, input.claim);
			// stop 认领（授权被拒时 Core 用它本地取消，#2662）要结算的是原 Turn 的条目（#2674）。
			const turnOutbox =
				state && input.claim.operation === "conversation.turn.stop.v1"
					? await lockUnleasedExecutionOutbox(
							transaction,
							input.claim.conversationId,
							input.claim.executionId,
						)
					: state?.outbox;
			const turnOperation = turnOutbox
				? operation(turnOutbox.operation)
				: undefined;
			const payload =
				turnOutbox && turnOperation && isExecutionOperation(turnOperation)
					? exactPayload(turnOutbox.payload, turnOperation)
					: undefined;
			const stop = state
				? await readStop(transaction, input.claim.executionId)
				: undefined;
			if (
				!state ||
				!turnOutbox ||
				!payload ||
				(state.execution.status !== "unknown" &&
					state.execution.status !== "submitted" &&
					state.execution.status !== "waiting") ||
				stop?.status !== "submitted"
			) {
				throw new StaleDispatchLease();
			}
			await cancelStoppedTurn(
				transaction,
				turnOutbox,
				state.conversation,
				state.execution,
				stop,
				payload,
			);
			await recordTaskStatus(
				transaction,
				state,
				"cancelled",
				input.claim.leaseOwner,
			);
		});
	}

	async cancelAccepted(input: {
		readonly claim: ConversationDispatchClaimV1;
	}): Promise<boolean> {
		requireClaim(input.claim);
		if (
			!isExecutionOperation(input.claim.operation) ||
			input.claim.executionDeliveryFence < 1
		)
			return false;
		return transactionResult(this.#client, async (transaction) => {
			const state = await ownedState(transaction, input.claim, true);
			if (!state) throw new StaleDispatchLease();
			await cancelAcceptedTurn(transaction, state, input.claim);
		});
	}

	async recordRuntimeResponse(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly hostSessionRef: string;
		readonly originalOperationAccepted?: true;
		readonly transition: ConversationDispatchStateTransitionV1;
	}): Promise<boolean> {
		requireClaim(input.claim);
		requireTransition(input.transition);
		if (input.claim.metadataRecovery)
			throw new TypeError(
				"Metadata recovery cannot record a business response",
			);
		if (!validText(input.hostSessionRef)) {
			throw new TypeError("RuntimeHost Session reference is invalid");
		}
		if (
			input.originalOperationAccepted &&
			!isExecutionOperation(input.claim.operation)
		)
			throw new TypeError(
				"Only original executions can record Runtime acceptance",
			);
		return transactionResult(this.#client, async (transaction) => {
			// 提交/重新生成认领时没有 stop、现在有了：「Runtime 已受理这次提交」这个事实不受 stop
			// 影响，照常记录，让已经在重试的 stop 工作项把停止送到 Runtime。否则本次认领作废、
			// 租约一直占到期，stop 被拖约 40 秒后只能按已完成收口（#2675）。stop 认领仍严格比较。
			const state = await ownedState(
				transaction,
				input.claim,
				isExecutionOperation(input.claim.operation) && !input.claim.stopPending,
			);
			if (
				!state ||
				(state.conversation.host_session_ref !== null &&
					state.conversation.host_session_ref !== input.hostSessionRef)
			) {
				throw new StaleDispatchLease();
			}
			if (
				["completed", "failed", "cancelled"].includes(
					input.transition.executionStatus ?? "",
				) &&
				!(await workspaceCheckpointAllowsHostTerminal(
					transaction,
					input.claim.executionId,
				))
			)
				throw new StaleDispatchLease();
			if (
				input.originalOperationAccepted &&
				state.execution.runtime_submit_protocol === "v4"
			) {
				// The owned original claim and pinned digest identify the accepted
				// operation. Never infer this fact from Conversation's current Host.
				const accepted = await transaction<{ execution_id: string }[]>`
					update platform.conversation_executions
					set accepted_original_host_session_ref = ${input.hostSessionRef}
					where execution_id = ${input.claim.executionId}
						and conversation_id = ${input.claim.conversationId}
						and session_generation = ${input.claim.sessionGeneration}
						and authorization_revision = ${input.claim.authorizationRevision}
						and runtime_submit_protocol = 'v4'
						and original_operation_digest = ${state.execution.original_operation_digest}
						and (original_submit_host_session_ref is null or original_submit_host_session_ref = ${input.hostSessionRef})
						and (accepted_original_host_session_ref is null or accepted_original_host_session_ref = ${input.hostSessionRef})
					returning execution_id
				`;
				if (accepted.length !== 1) throw new StaleDispatchLease();
			}
			await applyTransition(transaction, state, input.claim, input.transition);
			if (
				isTurn(input.claim.operation) &&
				["completed", "failed", "cancelled"].includes(
					input.transition.executionStatus ?? "",
				)
			) {
				await recordUnsavedWorkspaceDetail(
					transaction,
					input.claim.conversationId,
					input.claim.executionId,
				);
				// Only this positive Runtime response transaction can attest its source.
				// Legacy enum-only rows never acquire a fabricated source on re-claim.
				const proofId = `conversation.runtime.terminal:${input.claim.executionId}:${input.claim.executionDeliveryFence}`;
				const proof = {
					schemaVersion: 1,
					hostSessionRef: input.hostSessionRef,
					status: input.transition.executionStatus,
					generation: input.claim.sessionGeneration,
					executionFence: input.claim.executionDeliveryFence,
					requestDigest: state.execution.original_operation_digest,
				};
				if (
					state.execution.original_operation_digest &&
					(input.originalOperationAccepted ||
						state.execution.accepted_original_host_session_ref ===
							input.hostSessionRef)
				) {
					await transaction`insert into platform.audit_events(id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,agent_id,details)
					values (${proofId},${input.claim.traceId},'system',${input.claim.leaseOwner},'conversation.runtime.terminal.observed','execution',${input.claim.executionId},'succeeded',${input.claim.requestId},${input.claim.agentId},${transaction.json(proof)}) on conflict(id) do nothing`;
					const [saved] = await transaction<
						{ details: unknown }[]
					>`select details from platform.audit_events where id=${proofId} and action='conversation.runtime.terminal.observed' and target_id=${input.claim.executionId} and agent_id=${input.claim.agentId}`;
					if (!saved || !isDeepStrictEqual(saved.details, proof))
						throw new StaleDispatchLease();
				}
			}
			const rows = await transaction<{ id: string }[]>`
				update platform.conversations
				set host_session_ref = ${input.hostSessionRef}, updated_at = clock_timestamp()
				where id = ${input.claim.conversationId}
					and session_generation = ${input.claim.sessionGeneration}
					and authorization_revision = ${input.claim.authorizationRevision}
					and (host_session_ref is null or host_session_ref = ${input.hostSessionRef})
				returning id
			`;
			if (rows.length !== 1) throw new StaleDispatchLease();
		});
	}

	/**
	 * #3375：补充指令转入排队（工程 Spec §12.5）。在本次补充指令的 Conversation 锁事务内转换它与
	 * 同一 Execution 之后仍待投递的补充指令；进入排队时 outbox 以“已转排队”终结，否则按“排队已满”
	 * 或“权限已失效”失败。
	 */
	async queueSupplement(input: {
		readonly claim: ConversationDispatchClaimV1;
	}): Promise<boolean> {
		requireClaim(input.claim);
		if (input.claim.operation !== "conversation.turn.supplement.v1")
			throw new TypeError("Only a supplementary instruction can be queued");
		return transactionResult(this.#client, async (transaction) => {
			const state = await ownedState(transaction, input.claim, true);
			if (!state) throw new StaleDispatchLease();
			const outcome = await queueSupplementMessages(
				transaction,
				state,
				input.claim,
				{
					capacity: conversationQueueCapacityV1,
					agentCapacity: this.#maximumWaitingTasksPerAgent,
					waitMs: conversationQueueWaitMsV1,
					replyLeadMs: conversationQueueReplyLeadMsV1,
				},
			);
			await closeOutbox(
				transaction,
				state,
				input.claim,
				outcome === "queued" ? "succeeded" : "failed",
				outcome === "queued" ? "SUPPLEMENT_QUEUED" : outcome,
			);
		});
	}

	/** Serialized with the original Turn lease; never transitions the business Execution. */
	async archiveOriginalTurn(input: {
		claim: ConversationDispatchClaimV1;
		budgetMs: number;
		archiveTarget?: ConversationArchiveTargetProofV1;
		acknowledgedCursor?: string;
		pendingCursor?: string;
		targetUnavailable?: boolean;
		complete?: true;
	}): Promise<{
		status: "pending" | "unavailable" | "complete" | "ineligible";
		remainingMs: number;
		terminalSourceVerified?: boolean;
	} | null> {
		requireClaim(input.claim);
		if (!Number.isSafeInteger(input.budgetMs) || input.budgetMs < 1)
			throw new TypeError("Invalid archive budget");
		if (
			input.targetUnavailable !== undefined &&
			typeof input.targetUnavailable !== "boolean"
		)
			throw new TypeError("Invalid archive target observation");
		return databaseOperation(() =>
			this.#client.begin(async (tx) => {
				const claim = input.claim;
				if (claim.archiveRecovery)
					await lockArchiveRecoveryGovernance(
						tx,
						claim.archiveRecovery.intentId,
					);
				const state = await ownedState(tx, claim, true);
				if (!state) return null;
				if (
					!isTurn(claim.operation) ||
					claim.metadataRecovery ||
					!["completed", "failed", "cancelled"].includes(
						state.execution.status,
					) ||
					!state.conversation.host_session_ref ||
					state.execution.accepted_original_host_session_ref !==
						state.conversation.host_session_ref
				)
					return { status: "ineligible" as const, remainingMs: 0 };
				const original = await originalOperationBinding(tx, state, claim);
				if (!original || !original.originalOperationDigest) return null;
				const [terminalProof] = await tx<
					{ ref: string | null }[]
				>`select coalesce(
					(select id from platform.audit_events where id=${`conversation.runtime.terminal:${claim.executionId}:${claim.executionDeliveryFence}`}
						and action='conversation.runtime.terminal.observed' and target_type='execution' and target_id=${claim.executionId} and agent_id=${claim.agentId}
						and details->>'hostSessionRef'=${state.conversation.host_session_ref} and details->>'requestDigest'=${original.originalOperationDigest}
						and details->>'generation'=${String(claim.sessionGeneration)} and details->>'executionFence'=${String(claim.executionDeliveryFence)} and details->>'status'=${state.execution.status}),
					(select event_id from platform.conversation_events where execution_id=${claim.executionId} and conversation_id=${claim.conversationId} and source='runtime'
						and event_type='execution.status' and event_payload->>'status'=${state.execution.status} order by sequence limit 1)) as ref`;
				// HLD §8.2.1: missing source fixes a control budget, never an event/ACK permission.
				if (
					!terminalProof?.ref &&
					(input.acknowledgedCursor !== undefined ||
						input.pendingCursor !== undefined ||
						input.complete)
				)
					return null;
				const [allocation] = await tx<
					{
						pvc: { name: string; namespace: string; uid: string } | null;
						name: string;
						namespace: string | null;
					}[]
				>`select resource_name as name, resource_policy->>'namespace' as namespace, (select jsonb_build_object('name',r->>'name','namespace',r->>'namespace','uid',r->>'uid') from jsonb_array_elements(resource_observation->'resources') r where r->>'kind'='PersistentVolumeClaim' limit 1) as pvc from platform.session_sandbox_allocations where sandbox_id=${claim.sandbox?.sandboxId ?? null} and conversation_id=${claim.conversationId}`;
				const binding = {
					itemId: claim.itemId,
					principal: executionPrincipalProjection(state.execution),
					agentId: claim.agentId,
					conversationId: claim.conversationId,
					executionId: claim.executionId,
					turnId: claim.turnId,
					channelId: claim.channelId,
					sandbox: state.conversation.sandbox ?? null,
					generation: claim.sessionGeneration,
					executionFence: claim.executionDeliveryFence,
					hostSessionRef: state.conversation.host_session_ref,
					requestDigest: original.originalOperationDigest,
					businessStatus: state.execution.status,
					terminalSourceRef: terminalProof?.ref ?? null,
					pvcLocation: {
						name: allocation?.name ?? null,
						namespace: allocation?.namespace ?? null,
					},
					pvc: allocation?.pvc ?? null,
				};
				const [last] = await tx<
					{
						details: {
							binding: unknown;
							archive: unknown;
							lease?: unknown;
							pendingCursor?: string | null;
							targetUnavailable?: boolean;
						};
					}[]
				>`select details from platform.audit_events
				where target_type='execution' and target_id=${claim.executionId} and agent_id=${claim.agentId}
				and action='conversation.archive.observed'
				and id >= ${`conversation.archive:${claim.executionId}:`} and id < ${`conversation.archive:${claim.executionId}:~`} order by id desc limit 1`;
				const priorBinding = last?.details.binding as
					| typeof binding
					| undefined;
				if (
					last &&
					(!priorBinding ||
						!isDeepStrictEqual(
							{
								...priorBinding,
								pvcLocation:
									priorBinding.pvcLocation ??
									(priorBinding.pvc
										? {
												name: priorBinding.pvc.name,
												namespace: priorBinding.pvc.namespace,
											}
										: binding.pvcLocation),
								pvc: null,
								terminalSourceRef: null,
							},
							{ ...binding, pvc: null, terminalSourceRef: null },
						))
				)
					return null;
				// A real source may enrich the original missing fact, never replace a previously pinned source.
				if (
					priorBinding?.terminalSourceRef &&
					priorBinding.terminalSourceRef !== binding.terminalSourceRef
				)
					return null;
				const targetUnavailable =
					input.targetUnavailable ?? last?.details.targetUnavailable === true;
				const observed = allocation?.pvc;
				if (
					observed &&
					(!validText(observed.uid) ||
						observed.name !== allocation.name ||
						observed.namespace !== allocation.namespace)
				)
					return null;
				const retained = priorBinding?.pvc;
				if (retained && observed && !isDeepStrictEqual(retained, observed))
					return null;
				// Missing observation is not replacement evidence; enrich only the original allocation's PVC.
				binding.pvc = retained ?? observed ?? null;
				const [clock] = await tx<
					{ now: number }[]
				>`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
				if (!clock) return null;
				const previous = last
					? parseConversationArchiveStateV1(last.details.archive)
					: undefined;
				const hasNewProgress =
					(input.acknowledgedCursor !== undefined &&
						input.acknowledgedCursor !== previous?.acknowledgedCursor) ||
					(input.pendingCursor !== undefined &&
						input.pendingCursor !== last?.details.pendingCursor);
				const currentRecovery =
					claim.archiveRecovery && hasNewProgress && input.archiveTarget
						? await readBoundArchiveRecovery(
								tx,
								state,
								claim,
								this.#archiveUserDirectory,
								input.archiveTarget,
							)
						: undefined;
				if (claim.archiveRecovery && hasNewProgress && !currentRecovery)
					return null;
				const currentCursor = state.execution.last_runtime_cursor;
				if (
					input.acknowledgedCursor !== undefined &&
					input.acknowledgedCursor !== currentCursor &&
					input.acknowledgedCursor !== previous?.acknowledgedCursor
				)
					return null;

				const [terminal] = await tx<
					{ found: boolean }[]
				>`select exists(select 1 from platform.conversation_events
				where execution_id=${claim.executionId} and conversation_id=${claim.conversationId} and source='runtime'
				and event_type='execution.status' and event_payload->>'status'=${state.execution.status}) as found`;
				// Timestamp new progress only after the first strict directory read.
				const progressClock = currentRecovery
					? await readArchiveLeaseClock(tx, state.outbox.lease_expires_at)
					: clock.now;
				if (
					progressClock === undefined ||
					(currentRecovery &&
						progressClock >= currentRecovery.last.archive.deadlineAtMs)
				)
					return null;
				const acknowledgedCursor =
					input.acknowledgedCursor ?? previous?.acknowledgedCursor ?? null;
				let pendingCursor =
					input.pendingCursor ?? last?.details.pendingCursor ?? null;
				if (pendingCursor !== null && !validText(pendingCursor, 8192))
					throw new TypeError("Invalid pending archive cursor");
				if (
					input.acknowledgedCursor &&
					pendingCursor === input.acknowledgedCursor
				)
					pendingCursor = null;
				const completed =
					pendingCursor === null &&
					terminal?.found === true &&
					currentCursor !== null &&
					acknowledgedCursor === currentCursor;
				if (input.complete && !completed) return null;
				const committedAckBeforeDeadline =
					previous?.acknowledgedCursor === currentCursor &&
					previous?.lastProgressAtMs !== null &&
					previous?.lastProgressAtMs !== undefined &&
					previous.lastProgressAtMs < previous.deadlineAtMs;
				const completionProven =
					completed &&
					(committedAckBeforeDeadline ||
						(input.complete &&
							(!claim.archiveRecovery || currentRecovery !== undefined) &&
							(!previous || progressClock < previous.deadlineAtMs)));
				const sourceFacts = {
					terminalSourceVerified: binding.terminalSourceRef !== null,
					targetUnavailable,
				};
				let decisionAt = progressClock;
				let archive = advanceConversationArchiveV1({
					...sourceFacts,
					...(previous ? { previous } : {}),
					ref: previous?.ref ?? randomUUID(),
					nowMs: progressClock,
					budgetMs: input.budgetMs,
					cursor: currentCursor,
					...(input.acknowledgedCursor
						? { acknowledgedCursor: input.acknowledgedCursor }
						: {}),
					...(completionProven ? { complete: true as const } : {}),
				});
				const writeObservation = async () => {
					const written = await tx`insert into platform.audit_events
					(id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,agent_id,details)
					select ${`conversation.archive:${claim.executionId}:${String(archive.revision).padStart(16, "0")}`},${claim.traceId},'system',${claim.leaseOwner},'conversation.archive.observed','execution',${claim.executionId},${archive.status === "unavailable" ? "failed" : "succeeded"},${claim.requestId},${claim.agentId},
					${tx.json({ binding, archive, pendingCursor, targetUnavailable, lease: { owner: claim.leaseOwner, fence: claim.deliveryFence } } as unknown as Parameters<typeof tx.json>[0])}
					from platform.outbox_items where id=${claim.itemId} and status='processing' and lease_owner=${claim.leaseOwner}
					and delivery_fence=${claim.deliveryFence} and lease_expires_at>clock_timestamp()
					and (${archive.status === "complete"} or
					 (${archive.status === "pending"} and (clock_timestamp()<to_timestamp(${String(archive.deadlineAtMs)}::float8/1000) or ${decisionAt >= archive.deadlineAtMs})) or
					 (${archive.status === "unavailable"} and clock_timestamp()>=to_timestamp(${String(archive.deadlineAtMs)}::float8/1000))) returning id`;
					return written.length === 1;
				};
				const changed =
					!previous ||
					(last?.details.pendingCursor ?? null) !== pendingCursor ||
					(last?.details.targetUnavailable ?? false) !== targetUnavailable ||
					!isDeepStrictEqual(last?.details.binding, binding) ||
					!isDeepStrictEqual(last?.details.lease, {
						owner: claim.leaseOwner,
						fence: claim.deliveryFence,
					}) ||
					!isDeepStrictEqual(
						{ ...archive, revision: previous.revision },
						previous,
					);
				let written = false;
				if (changed) {
					archive = {
						...archive,
						revision: previous ? previous.revision + 1 : 1,
					};
					written = await writeObservation();
				}
				// INSERT/locks may consume the entire remainder. Recheck after every wait,
				// retaining the original deadline and any earlier proven completion.
				const [finalClock] = await tx<
					{ now: number; owned: boolean }[]
				>`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now,
				 exists(select 1 from platform.outbox_items where id=${claim.itemId} and status='processing' and lease_owner=${claim.leaseOwner}
				 and delivery_fence=${claim.deliveryFence} and lease_expires_at>clock_timestamp()) as owned`;
				if (!finalClock?.owned) throw new StaleDispatchLease();
				if (currentRecovery && finalClock.now >= archive.deadlineAtMs)
					throw new StaleDispatchLease();
				decisionAt = finalClock.now;
				const settled = advanceConversationArchiveV1({
					...sourceFacts,
					previous: archive,
					ref: archive.ref,
					nowMs: finalClock.now,
					budgetMs: input.budgetMs,
					cursor: currentCursor,
					...(input.acknowledgedCursor
						? { acknowledgedCursor: input.acknowledgedCursor }
						: {}),
					...(completionProven ? { complete: true as const } : {}),
				});
				if (settled.status !== archive.status || (changed && !written)) {
					archive = {
						...settled,
						revision: archive.revision + (written ? 1 : 0),
					};
					if (!(await writeObservation())) throw new StaleDispatchLease();
					written = true;
				}
				if (changed && !written) throw new StaleDispatchLease();
				const status = archive.status;
				if (status === "unavailable" || status === "complete") {
					if (claim.archiveRecovery)
						await tx`
						update platform.outbox_items set payload=payload-'archiveRecoveryIntentId'-'archiveReadinessVersion'
						where id=${claim.itemId} and delivery_fence=${claim.deliveryFence}
					`;
					await closeOutbox(
						tx,
						state,
						claim,
						status === "complete" ? "succeeded" : "failed",
						status === "unavailable"
							? "RUNTIME_EVENT_ARCHIVE_UNAVAILABLE"
							: undefined,
					);
				}
				// An ACK already committed in an earlier transaction can settle the
				// round on restart. Accepting new progress still needs current authority.
				if (currentRecovery) {
					if (
						!(await archiveIntentAuthorityCurrent(
							tx,
							currentRecovery.intent.payload.boundary,
							executionPrincipalProjection(state.execution),
							this.#archiveUserDirectory,
						))
					)
						throw new StaleDispatchLease();
					const now = await readArchiveLeaseClock(
						tx,
						state.outbox.lease_expires_at,
					);
					if (now === undefined || now >= archive.deadlineAtMs)
						throw new StaleDispatchLease();
					decisionAt = now;
				}
				return {
					status,
					terminalSourceVerified: sourceFacts.terminalSourceVerified,
					remainingMs:
						status === "pending"
							? Math.max(0, archive.deadlineAtMs - decisionAt)
							: 0,
				};
			}),
		);
	}

	async finish(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly status: "succeeded" | "failed";
		readonly transition: ConversationDispatchStateTransitionV1;
		readonly errorCode?: string;
	}): Promise<boolean> {
		requireClaim(input.claim);
		requireTransition(input.transition);
		if (input.claim.archiveRecovery)
			throw new TypeError(
				"Explicit archive work must settle in its archive transaction",
			);
		if (
			input.claim.metadataRecovery &&
			Object.keys(input.transition).length !== 0
		)
			throw new TypeError("Metadata recovery cannot transition business state");
		if (
			(input.status === "failed") !== (input.errorCode !== undefined) ||
			(input.errorCode !== undefined && !symbolicCode.test(input.errorCode))
		) {
			throw new TypeError("Conversation dispatch outcome is invalid");
		}
		return transactionResult(this.#client, async (transaction) => {
			const state = await ownedState(transaction, input.claim, true);
			if (!state) throw new StaleDispatchLease();
			if (
				input.transition.executionStatus === "failed" ||
				input.transition.executionStatus === "cancelled" ||
				input.transition.executionStatus === "completed"
			) {
				const stop = await readStop(transaction, state.execution.execution_id);
				if (
					stop?.status === "submitted" &&
					(stop.executor_drain_required ||
						(await sessionRequiresExecutorDrain(
							transaction,
							input.claim.conversationId,
							input.claim.sessionGeneration,
						)))
				)
					throw new StaleDispatchLease();
			}
			await applyTransition(transaction, state, input.claim, input.transition);
			// 只有 RUNTIME_SESSION_BLOCKED 的 rejected 收敛会经 finish 把会话置为不可用（ADR-0029）；
			// 代次隔离走 confirmGenerationIsolation，不经过这里。两个条件同时满足才收敛，避免其他
			// 路径将来复用 unavailable 迁移时误终结本次 Execution 的补充指令与 stop。
			if (
				input.errorCode === "RUNTIME_SESSION_BLOCKED" &&
				input.transition.conversationStatus === "unavailable"
			)
				await settleUnacceptedExecutionWork(transaction, input.claim);
			// #3314：附件读取在原生副作用前被平台明确拒绝，初始 Turn 未被 Runtime 接受即失败
			// （HLD §8.1）：同一事务终结本次 Execution 的待处理补充指令与 stop，会话保持可用。
			// #3373：Runtime 报告未提交且重提用尽时同样如此。
			const unsubmittedTurn =
				isTurn(input.claim.operation) &&
				(input.errorCode === "RUNTIME_FILE_INPUT_REJECTED" ||
					input.errorCode === "RUNTIME_FILE_INPUT_UNAVAILABLE" ||
					input.errorCode === "RUNTIME_SESSION_PREPARATION_FAILED");
			const unsubmittedCommand =
				input.claim.operation === "conversation.native-capability.invoke.v2" &&
				(input.errorCode === "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED" ||
					input.errorCode === "RUNTIME_NATIVE_COMMAND_AUTHORIZATION_EXPIRED");
			if (
				(unsubmittedTurn || unsubmittedCommand) &&
				input.transition.executionStatus === "failed"
			)
				await settleUnacceptedExecutionWork(transaction, input.claim);
			if (
				input.claim.operation === "conversation.turn.stop.v1" &&
				input.status === "succeeded" &&
				!["completed", "failed", "cancelled"].includes(state.execution.status)
			)
				throw new StaleDispatchLease();
			if (
				input.claim.operation === "conversation.turn.supplement.v1" &&
				input.status === "failed"
			) {
				const failureCode =
					input.errorCode === "AUTHORIZATION_REVOKED" ||
					input.errorCode === "ORIGINAL_RESPONSE_NOT_STARTED" ||
					input.errorCode === "ORIGINAL_RESPONSE_ALREADY_FINISHED"
						? input.errorCode
						: "EXECUTION_FAILED";
				const messages = await transaction<{ message_id: string }[]>`
					update platform.conversation_messages
					set status = 'failed', failure_code = ${failureCode},
						updated_at = clock_timestamp()
					where message_id = ${input.claim.messageId}
						and conversation_id = ${input.claim.conversationId}
						and execution_id = ${input.claim.executionId}
						and status = 'submitted'
					returning message_id
				`;
				if (messages.length !== 1) throw new StaleDispatchLease();
			}
			if (
				input.claim.operation === "conversation.turn.stop.v1" &&
				input.status === "succeeded"
			) {
				const rows = await transaction<{ execution_id: string }[]>`
					update platform.conversation_stops
					set status = 'completed', updated_at = clock_timestamp()
					where execution_id = ${input.claim.executionId}
						and stop_request_id = ${input.claim.stopRequestId}
					returning execution_id
				`;
				if (rows.length !== 1) throw new StaleDispatchLease();
			}
			if (
				input.claim.operation === "conversation.turn.stop.v1" &&
				input.status === "failed" &&
				input.errorCode === "RUNTIME_RECOVERY_TIMEOUT"
			) {
				const rows = await transaction<{ execution_id: string }[]>`
						update platform.conversation_stops
						set status = 'completed', updated_at = clock_timestamp()
						where execution_id = ${input.claim.executionId}
							and stop_request_id = ${input.claim.stopRequestId}
							and status = 'submitted'
						returning execution_id
					`;
				if (rows.length !== 1) throw new StaleDispatchLease();
			}
			await closeOutbox(
				transaction,
				state,
				input.claim,
				input.claim.metadataRecovery?.originalStatus ?? input.status,
				input.errorCode,
			);
		});
	}

	async retry(input: {
		readonly claim: ConversationDispatchClaimV1;
		readonly retryDelayMs: number;
		readonly errorCode: string;
		readonly transition: ConversationDispatchStateTransitionV1;
	}): Promise<boolean> {
		requireClaim(input.claim);
		requireTransition(input.transition);
		if (
			input.claim.metadataRecovery &&
			Object.keys(input.transition).length !== 0
		)
			throw new TypeError("Metadata recovery cannot transition business state");
		if (
			!Number.isSafeInteger(input.retryDelayMs) ||
			input.retryDelayMs < 0 ||
			input.retryDelayMs > 86_400_000 ||
			!symbolicCode.test(input.errorCode)
		) {
			throw new TypeError("Conversation dispatch retry is invalid");
		}
		return transactionResult(this.#client, async (transaction) => {
			const state = await ownedState(transaction, input.claim, true);
			if (!state) throw new StaleDispatchLease();
			// A concurrent stop can commit a terminal response before the original
			// event stream fails. Release its lease without undoing that response or
			// changing the Conversation now owned by a later Execution.
			const transition = decideConversationDispatchRetryTransitionV1({
				operation: input.claim.operation,
				executionStatus: state.execution.status,
				transition: input.transition,
			});
			await applyTransition(transaction, state, input.claim, transition);
			await retryOutbox(
				transaction,
				state,
				input.claim,
				input.retryDelayMs,
				input.errorCode,
			);
		});
	}

	async requestSandboxReconciliation(input: {
		readonly claim: ConversationDispatchClaimV1;
	}): Promise<boolean> {
		requireClaim(input.claim);
		return databaseOperation(() =>
			this.#client.begin((transaction) =>
				reopenSandboxReconciliationForRuntimeUnavailable(
					transaction,
					input.claim,
				),
			),
		);
	}

	async close(): Promise<void> {
		await databaseOperation(() => this.#client.end({ timeout: 5 }));
	}
}

export function openPostgresConversationDispatchStoreV1(
	options: PostgresConversationDispatchOptionsV1,
) {
	return new PostgresConversationDispatchStoreV1(options);
}

export { ConversationDispatchStoreError } from "./conversation-dispatch-common.js";
