import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import { NativeInvocationProjectionV1Schema } from "@agent-infra/contracts/pilot";
import type {
	RuntimeBusinessRequestV4,
	RuntimeNativeCapabilityRequestV5,
} from "@agent-infra/contracts/runtime";
import {
	type CodexWorkspaceSummaryReleaseV1,
	runtimeModelInjectionV4,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import {
	bindInputFileV1,
	bindNativeTextInputFileV1,
	type ConversationCommandDecisionV1,
	type ConversationExecutionAuthorityV1,
	ConversationExecutionError,
	type ConversationExecutionTransactionPortV1,
	type ConversationMetadataRecoveryStateV1,
	type ConversationModelSelectionDecisionV1,
	type ConversationStateDecisionV1,
	type ConversationStopDecisionV1,
	type ConversationTaskAdmissionTransactionPortV1,
	type ConversationTaskExecutionStatusV1,
	type ConversationWithdrawDecisionV1,
	type CreateConversationDecisionV1,
	conversationAttachmentMergeWindowMsV1,
	conversationExecutionSourceV1,
	conversationQueueCapacityV1,
	conversationQueueReplyLeadMsV1,
	conversationQueueWaitMsV1,
	conversationStopConfirmationTimeoutMsV1,
	EvaluationDataErrorV1,
	type FileRecordV1,
	isNativeCapabilityModelSelectionCurrentV6,
	type NativeCapabilityAdmissionDecisionV1,
	type NativeCapabilityAdmissionRequestV3,
	type NativeCapabilityAdmissionTransactionPortV1,
	type NativeCapabilityAdmissionTransactionPortV6,
	type NativeCapabilityAdmissionV6AuthorityBinding,
	type NativeCapabilityAdmissionV6AuthorizationReader,
	type NativeCapabilityAdmissionV6AuthorizationSnapshot,
	type NativeCapabilityAdmissionV6Decision,
	type NativeCapabilityInvocationPlanV1,
	type NativeCapabilityInvocationPlanV6,
	type NativeTextInputV1,
	nativeCapabilityAdmissionReplayDigestV6,
	nativeCapabilityAdmissionRequestDigest,
	nativeCapabilityParametersDigestV1,
	observeNativeAdmissionV1,
	PersonalApiCredentialErrorV1,
	parseConversationOperationEventV2,
	parseNativeCapabilityAdmissionRequest,
	parseNativeCapabilityAdmissionRequestV3,
	parseNativeCapabilityAttachmentsV1,
	parseSessionSandboxReserveConfigurationV1,
	parseStoredTaskAuthorizationBoundaryV1,
	parseTaskAuthorizationBoundaryV1,
	parseTaskPrincipalV1,
	planTaskSystemControlV1,
	type SessionSandboxReserveConfigurationV1,
	sessionRecoveryEffectiveConfigurationSha256V1,
	sessionSandboxReserveDigestV1,
	type TaskApiAuditPlanV1,
	type TaskApiChannelV1,
	type TaskUserDirectoryV1,
	validateNativeCapabilityInvocationPlanV6,
	validateNativeCapabilityReplayPlanV6,
	type WecomAuthorityV1,
} from "@agent-infra/platform-core";
import { readCurrentTaskApiUseGrantV1 } from "./application-task-authorization.js";
import { captureCodexWorkspaceSummaryAllocation } from "./codex-workspace-summary.js";
import { stageArchiveRecovery } from "./conversation-archive-recovery.js";
import {
	lockConversation as lockDispatchConversation,
	lockExecution as lockDispatchExecution,
	lockOutbox as lockDispatchOutbox,
	queueSupplementMessages,
	sessionRequiresExecutorDrain,
} from "./conversation-dispatch-sql.js";
import { finishWaitingTask } from "./conversation-dispatch-task.js";
import {
	awaitConversationExecutionQueryV1,
	bindConversationExecutionSignalV1,
} from "./conversation-execution-abort.js";
import {
	type AcceptedExecutionKeyProjectionV4,
	type AcceptedExecutionKeyProjectionV6,
	readAcceptedExecutionKeyInTransactionV4,
	readAcceptedExecutionKeyInTransactionV6,
} from "./conversation-execution-accepted-key.js";
import {
	type ConversationQueryProject,
	type ConversationQueryRequest,
	type CreateDecide,
	type CreateRequest,
	type JsonValue,
	type MessageDecide,
	type MessageRequest,
	type ModelSelectionDecide,
	type ModelSelectionRequest,
	personalRuntimeAdmissionAllowed,
	type RegenerationDecide,
	type RegenerationRequest,
	type StopDecide,
	type StopRequest,
	safeInteger,
	type Transaction,
	text,
	unavailable,
	usesPersonalRuntimeAdmissionV1,
	type WithdrawDecide,
	type WithdrawRequest,
} from "./conversation-execution-common.js";
import {
	type ConfirmSavedPersonalRelayKeyV1,
	currentConversationExecutionRelayKeyBindingV1,
} from "./conversation-execution-key.js";
import {
	validateCreatePlan,
	validateMessagePlan,
	validateModelSelectionPlan,
	validateRegenerationPlan,
	validateStopNoop,
	validateStopPlan,
} from "./conversation-execution-plans.js";
import {
	matchesBinding,
	parseAuthority,
	parseCreatedResult,
	parseMessageResult,
	parseModelSelectionResult,
	parseRegenerationResult,
	parseStopResult,
	parseWithdrawResult as parseWithdrawCommandResult,
} from "./conversation-execution-records.js";
import {
	completeIdempotency,
	createIdempotencyScopeId,
	insertModelSelectionFallback,
	isMessagePlan,
	isModelSelectionPlan,
	isRegenerationPlan,
	isStopPlan,
	lockAgentConfiguration,
	lockConversation,
	lockConversationForRead,
	outboxId,
	type RequestedModelDisplayNameResolverV1,
	readIdempotency,
	readMessageState,
	readModelSelectionState,
	readRegenerationState,
	readStopState,
	requireCreateReplay,
	requireMessageReplay,
	requireRegenerationReplay,
	requireStopReplay,
	reserveIdempotency,
	wecomBatchMaximumWaitMs,
} from "./conversation-execution-sql.js";
import { submitConversationTask } from "./conversation-execution-task.js";
import { PostgresEvaluationDataStoreV1 } from "./evaluation-data.js";
import { requireCurrentEvaluationAdmissionV1 } from "./evaluation-task-admission.js";
import type { EvaluationCurrentPolicyReaderV1 } from "./evaluation-task-authority.js";
import { platformDatabaseUrlFromEnvironment } from "./migrate.js";
import postgres from "./observed-postgres.js";
import {
	matchesPersonalApiTaskBoundary,
	requireCurrentPersonalApiTaskAdmissionV1,
	resolvePersonalApiTaskAdmissionAuthorityV1,
} from "./personal-api-task-authorization.js";
import {
	type CandidateAdmission,
	readPaseoStdioSessionBindingV1,
	runCandidateAdmissionTransaction,
} from "./preview-candidate-admission.js";
import {
	type RelayKeyVersionBindingV1,
	type RelayKeyVersionCiphertextV1,
	readRelayKeyVersionInTransaction,
} from "./relay-key-versions.js";
import { createPostgresSessionComputeRecoveryReaderV1 } from "./session-compute-recovery.js";
import { observeSessionRecoveryTransactionV1 } from "./session-recovery-write-transaction.js";
import {
	type SessionRecoveryWriterStateV1,
	startSessionRecoveryWriterObservationV1,
	waitForRecoveryOperationV1,
} from "./session-recovery-writer-observations.js";
import {
	insertSessionSandboxBinding,
	requestSessionSandboxResume,
} from "./session-sandbox.js";
import {
	admitNewSessionSandboxV1,
	adoptSessionSandboxReserveV1,
	lockSessionSandboxCreateAuthorityV1,
} from "./session-sandbox-reserves.js";
import { writeTaskApiAuditV1 } from "./task-api-audit.js";
import { insertTaskAuthorization } from "./task-authorization.js";
import { decodePersistedWorkloadStateV1 } from "./workload-reconciliation.js";

/** Hermes 的企微入站批次等待窗口，按当前消息类型重新计时。 */
const conversationTextMergeLongThresholdV1 = 3_900;
const conversationTextMergeWindowMsV1 = 600;
const conversationLongTextMergeWindowMsV1 = 2_000;

function conversationMergeWindowMsV1(
	textValue: string,
	attachmentCount: number,
	batchHasText = false,
): number {
	if (textValue.length > 0)
		return Array.from(textValue).length >= conversationTextMergeLongThresholdV1
			? conversationLongTextMergeWindowMsV1
			: conversationTextMergeWindowMsV1;
	if (batchHasText) return conversationTextMergeWindowMsV1;
	return attachmentCount > 0 ? conversationAttachmentMergeWindowMsV1 : 0;
}

function legacyWebExecutionBinding(
	authority: ConversationExecutionAuthorityV1,
) {
	return authority.channelId === "web" && !authority.taskBoundary
		? { executionSource: null, relayKeyBinding: null }
		: undefined;
}

type NativeAdmissionRequest = Parameters<
	NativeCapabilityAdmissionTransactionPortV1["admitNativeCapability"]
>[0];
type NativeAdmissionDecide = Parameters<
	NativeCapabilityAdmissionTransactionPortV1["admitNativeCapability"]
>[1];
type NativeAdmissionCurrent = Parameters<
	NativeCapabilityAdmissionTransactionPortV1["admitNativeCapability"]
>[2];
type NativeAdmissionAuthorized = Parameters<
	NativeCapabilityAdmissionTransactionPortV1["admitNativeCapability"]
>[3];

function nativePlanAttachments(
	value: unknown,
): readonly NativeTextInputV1[] | undefined {
	if (value === undefined) return undefined;
	try {
		return parseNativeCapabilityAttachmentsV1(value);
	} catch {
		return unavailable();
	}
}

function nativeAdmissionPlan(
	value: unknown,
	request: NativeAdmissionRequest,
	purpose: "admission" | "replay" = "admission",
): NativeCapabilityInvocationPlanV1 {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		unavailable();
	const envelope = value as Record<string, unknown>;
	const plan = envelope.plan;
	if (typeof plan !== "object" || plan === null || Array.isArray(plan))
		unavailable();
	const candidate = plan as Record<string, unknown>;
	const capability =
		typeof candidate.capability === "object" &&
		candidate.capability !== null &&
		!Array.isArray(candidate.capability)
			? (candidate.capability as Record<string, unknown>)
			: undefined;
	const outbox =
		typeof candidate.outbox === "object" &&
		candidate.outbox !== null &&
		!Array.isArray(candidate.outbox)
			? (candidate.outbox as Record<string, unknown>)
			: undefined;
	const outboxPayload =
		outbox &&
		typeof outbox.payload === "object" &&
		outbox.payload !== null &&
		!Array.isArray(outbox.payload)
			? (outbox.payload as Record<string, unknown>)
			: undefined;
	const idempotency =
		typeof candidate.idempotency === "object" &&
		candidate.idempotency !== null &&
		!Array.isArray(candidate.idempotency)
			? (candidate.idempotency as Record<string, unknown>)
			: undefined;
	const result =
		typeof candidate.result === "object" &&
		candidate.result !== null &&
		!Array.isArray(candidate.result)
			? (candidate.result as Record<string, unknown>)
			: undefined;
	const capabilitySource =
		capability &&
		typeof capability.source === "object" &&
		capability.source !== null &&
		!Array.isArray(capability.source)
			? (capability.source as Record<string, unknown>)
			: undefined;
	const command = request.command;
	const attachments = nativePlanAttachments(candidate.attachments);
	const outboxAttachments = nativePlanAttachments(outboxPayload?.attachments);
	if (
		candidate.schemaVersion !== 1 ||
		candidate.kind !== "native-capability" ||
		candidate.conversationId !== command.conversationId ||
		candidate.executionStatus !== "submitted" ||
		typeof candidate.executionId !== "string" ||
		candidate.parameters !== command.parameters ||
		(candidate.parametersDigest !==
			nativeCapabilityParametersDigestV1(command.parameters) &&
			(purpose !== "replay" ||
				candidate.parametersDigest !==
					createHash("sha256")
						.update(JSON.stringify(command.parameters))
						.digest("hex"))) ||
		capability?.id !== command.capabilityId ||
		(capability?.kind !== "command" && capability?.kind !== "skill") ||
		capability?.directoryRevision !== command.directoryRevision ||
		typeof capabilitySource?.name !== "string" ||
		typeof capabilitySource?.version !== "string" ||
		(command.schemaVersion === 2
			? !attachments ||
				attachments.length !== command.attachments.length ||
				attachments.some(
					(entry, index) => entry.fileId !== command.attachments[index],
				) ||
				!isDeepStrictEqual(outboxAttachments, attachments) ||
				capability?.kind !== "skill"
			: attachments !== undefined || outboxAttachments !== undefined) ||
		outbox?.id !== `conversation:native-capability:${candidate.executionId}` ||
		outbox?.operation !== "conversation.native-capability.invoke.v1" ||
		outboxPayload?.parameters !== command.parameters ||
		outboxPayload?.parametersDigest !== candidate.parametersDigest ||
		outboxPayload?.executionId !== candidate.executionId ||
		outboxPayload?.conversationId !== candidate.conversationId ||
		outboxPayload?.capabilityId !== capability?.id ||
		outboxPayload?.capabilityKind !== capability?.kind ||
		outboxPayload?.directoryRevision !== capability?.directoryRevision ||
		outboxPayload?.capabilitySourceVersion !== capabilitySource?.version ||
		result?.executionId !== candidate.executionId ||
		result?.conversationId !== candidate.conversationId ||
		result?.capabilityId !== capability?.id ||
		result?.capabilityKind !== capability?.kind ||
		result?.directoryRevision !== capability?.directoryRevision ||
		idempotency?.key !== command.idempotencyKey ||
		idempotency?.requestDigest !== request.requestDigest ||
		envelope.result === undefined
	)
		unavailable();
	return structuredClone(
		candidate,
	) as unknown as NativeCapabilityInvocationPlanV1;
}

function nativeAdmissionAuthorityMatches(
	plan: NativeCapabilityInvocationPlanV1,
	authority: ConversationExecutionAuthorityV1,
): boolean {
	return (
		plan.agentId === authority.agentId &&
		plan.actorId === authority.actorId &&
		plan.channelId === authority.channelId &&
		plan.authorizationRevision === authority.authorizationRevision
	);
}

function validateNativeAdmissionPlan(
	plan: NativeCapabilityInvocationPlanV1,
	request: NativeAdmissionRequest,
): void {
	nativeAdmissionPlan({ plan, result: plan.result }, request);
}

import type { RelayDirectoryReader } from "./personal-relay-selection.js";

export interface PostgresConversationExecutionOptionsV1 {
	readonly codexWorkspaceSummary?: CodexWorkspaceSummaryReleaseV1;
	readonly candidateAdmission?: CandidateAdmission;
	readonly archiveRecoveryWriteEnabled?: boolean;
	readonly relayDirectory?: RelayDirectoryReader;
	readonly confirmSavedPersonalRelayKey?: ConfirmSavedPersonalRelayKeyV1;
	readonly sessionSandboxReserves?: SessionSandboxReserveConfigurationV1;
	readonly sdkSessionWriteApprovals?: readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[];
	readonly workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
	readonly evaluationPolicy?: EvaluationCurrentPolicyReaderV1;
	readonly databaseUrl: string;
	readonly userDirectory?: TaskUserDirectoryV1;
	readonly readRequestedModelDisplayName?: RequestedModelDisplayNameResolverV1;
}

export class PostgresConversationExecutionTransactionV1
	implements
		ConversationExecutionTransactionPortV1,
		NativeCapabilityAdmissionTransactionPortV6
{
	readonly #confirmSavedPersonalRelayKey:
		| ConfirmSavedPersonalRelayKeyV1
		| undefined;
	readonly #relayDirectory: RelayDirectoryReader | undefined;
	readonly #workspaceCheckpointProfile:
		| WorkspaceCheckpointPodProfileV1
		| undefined;
	readonly #sdkSessionWriteApprovals:
		| readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[]
		| undefined;
	readonly #sessionSandboxReserves:
		| SessionSandboxReserveConfigurationV1
		| undefined;
	readonly #evaluationPolicy: EvaluationCurrentPolicyReaderV1 | undefined;
	readonly #archiveRecoveryWriteEnabled: boolean;
	readonly #candidateAdmission: CandidateAdmission | undefined;
	readonly #codexWorkspaceSummary: CodexWorkspaceSummaryReleaseV1 | undefined;
	readonly #client: ReturnType<typeof postgres> | undefined;
	#activeSessionRecoveryWrites = 0;
	readonly #existingTransaction: Transaction | undefined;
	readonly #wecomBatchAuthority?: WecomAuthorityV1;
	readonly #wecomReceivedText?: string;
	readonly #userDirectory: TaskUserDirectoryV1 | undefined;
	readonly #readRequestedModelDisplayName:
		| RequestedModelDisplayNameResolverV1
		| undefined;
	readonly #acceptedKeyReads = new Set<Promise<unknown>>();
	#acceptedKeyClosing = false;

	constructor(
		options:
			| PostgresConversationExecutionOptionsV1
			| {
					readonly transaction: Transaction;
					readonly wecomBatchAuthority?: WecomAuthorityV1;
					readonly wecomReceivedText?: string;
					readonly relayDirectory?: RelayDirectoryReader;
					readonly confirmSavedPersonalRelayKey?: ConfirmSavedPersonalRelayKeyV1;
					readonly sessionSandboxReserves?: SessionSandboxReserveConfigurationV1;
					readonly sdkSessionWriteApprovals?: readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[];
					readonly workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
					readonly evaluationPolicy?: EvaluationCurrentPolicyReaderV1;
					readonly userDirectory?: TaskUserDirectoryV1;
					readonly readRequestedModelDisplayName?: RequestedModelDisplayNameResolverV1;
					readonly signal?: AbortSignal;
			  },
	) {
		this.#candidateAdmission =
			"candidateAdmission" in options ? options.candidateAdmission : undefined;
		this.#codexWorkspaceSummary =
			"codexWorkspaceSummary" in options
				? options.codexWorkspaceSummary
				: undefined;
		this.#archiveRecoveryWriteEnabled =
			!("transaction" in options) &&
			options.archiveRecoveryWriteEnabled !== false;
		this.#relayDirectory = options.relayDirectory;
		this.#confirmSavedPersonalRelayKey = options.confirmSavedPersonalRelayKey;
		this.#workspaceCheckpointProfile = options.workspaceCheckpointProfile;
		this.#sdkSessionWriteApprovals = options.sdkSessionWriteApprovals;
		this.#sessionSandboxReserves = options.sessionSandboxReserves
			? parseSessionSandboxReserveConfigurationV1(
					options.sessionSandboxReserves,
				)
			: undefined;
		this.#userDirectory = options.userDirectory;
		this.#evaluationPolicy = options.evaluationPolicy;
		this.#readRequestedModelDisplayName = options.readRequestedModelDisplayName;
		if ("transaction" in options) {
			bindConversationExecutionSignalV1(options.transaction, options.signal);
			this.#existingTransaction = options.transaction;
			this.#wecomBatchAuthority = options.wecomBatchAuthority;
			this.#wecomReceivedText = options.wecomReceivedText;
			return;
		}
		try {
			this.#client = postgres(
				platformDatabaseUrlFromEnvironment({
					PLATFORM_DATABASE_URL: options.databaseUrl,
				}),
				{ max: 10 },
			);
		} catch {
			unavailable();
		}
	}

	async readOrdinaryDeploymentState(parent: AbortSignal) {
		const unknown = { migrationTime: null, activeExecutions: null };
		const client = this.#client;
		if (!client || client.options.host.length !== 1 || parent.aborted)
			return unknown;
		const signal = AbortSignal.any([parent, AbortSignal.timeout(5_000)]);
		const count = (value: string | null | undefined) => {
			if (value == null) return null;
			const parsed = Number(value);
			return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
		};
		try {
			return await waitForRecoveryOperationV1(
				client.begin(
					"isolation level repeatable read read only",
					async (tx) => {
						signal.throwIfAborted();
						await tx`SET LOCAL statement_timeout = '2s'`;
						const migrationTime = await tx
							.savepoint(async (read) => {
								const [row] = await read<{ value: string | null }[]>`
							SELECT (CASE WHEN count(*) = 0 THEN 0 ELSE max(created_at) END)::text AS value
							FROM platform_migrations.history
						`;
								return count(row?.value);
							})
							.catch(() => null);
						signal.throwIfAborted();
						const activeExecutions = await tx
							.savepoint(async (read) => {
								const [row] = await read<{ value: string }[]>`
							SELECT count(*)::text AS value
							FROM platform.conversation_executions
							WHERE status IN ('submitted', 'processing')
						`;
								return count(row?.value);
							})
							.catch(() => null);
						return { migrationTime, activeExecutions };
					},
				),
				signal,
			);
		} catch {
			return unknown;
		}
	}

	async readOrdinaryWorkerCapacity(
		namespaceUid: string,
		revision: number,
		replicas: number,
		parent: AbortSignal,
	) {
		const client = this.#client;
		if (client?.options.host.length !== 1)
			throw new Error("ORDINARY_WORKER_CAPACITY_UNAVAILABLE");
		const signal = AbortSignal.any([parent, AbortSignal.timeout(7_000)]);
		const [start] = await waitForRecoveryOperationV1(
			client<{ cutoff: string }[]>`SELECT clock_timestamp()::text AS cutoff`,
			signal,
		);
		if (!start) throw new Error("ORDINARY_WORKER_CAPACITY_UNAVAILABLE");
		await delay(2_600, undefined, { signal });
		let bindings: string[] | undefined;
		while (true) {
			signal.throwIfAborted();
			const rows = await waitForRecoveryOperationV1(
				client.begin(
					"isolation level repeatable read read only",
					async (read) => {
						signal.throwIfAborted();
						await read`SET LOCAL statement_timeout = '2s'`;
						return read<
							{
								uid: string;
								capacitySha256: string;
								binding: string;
								fresh: boolean;
							}[]
						>`
					WITH observed AS (
						SELECT *, count(*) OVER (PARTITION BY pod_uid) AS occupants
						FROM platform.session_recovery_writer_observations
						WHERE ordinary_namespace_uid = ${namespaceUid}::uuid AND component = 'platform-worker'
						AND last_at <= transaction_timestamp() AND expires_at > transaction_timestamp()
					)
					SELECT pod_uid AS uid, ordinary_capacity_sha256 AS "capacitySha256",
						jsonb_build_array(pod_uid, process_id, store_id, publication_id, ordinary_capacity_sha256)::text AS binding,
						ordinary_previous_at > ${start.cutoff}::timestamptz AS fresh
					FROM observed
					WHERE occupants = 1 AND sequence >= 2 AND ordinary_capacity_sha256 IS NOT NULL
					AND (SELECT count(*) FROM observed) = ${replicas}::bigint
					AND ordinary_revision = ${revision}::bigint
					AND last_at > ${start.cutoff}::timestamptz AND ordinary_previous_at < last_at
					AND (ordinary_previous_at <= ${start.cutoff}::timestamptz
						OR ordinary_previous_at > transaction_timestamp() - interval '6 seconds')
					ORDER BY pod_uid
				`;
					},
				),
				signal,
			);
			const currentBindings = rows.map(({ binding }) => binding);
			if (
				rows.length !== replicas ||
				(bindings && !isDeepStrictEqual(bindings, currentBindings))
			)
				throw new Error("ORDINARY_WORKER_CAPACITY_UNAVAILABLE");
			if (rows.every(({ fresh }) => fresh))
				return rows.map(({ uid, capacitySha256 }) => ({ uid, capacitySha256 }));

			// All replicas have a valid latest publication after the cutoff. Wait for
			// its successor outside the transaction, then recheck the complete proof.
			bindings = currentBindings;
			await delay(125, undefined, { signal });
		}
	}

	async readWorkerNetworkMounts(namespaceUid: string, parent: AbortSignal) {
		const unavailable = () => new Error("ORDINARY_NETWORK_MOUNTS_UNAVAILABLE");
		const client = this.#client;
		if (!client || client.options.host.length !== 1) throw unavailable();
		const signal = AbortSignal.any([parent, AbortSignal.timeout(7_000)]);
		const [start] = await waitForRecoveryOperationV1(
			client<{ cutoff: string }[]>`SELECT clock_timestamp()::text AS cutoff`,
			signal,
		);
		if (!start) throw unavailable();
		await delay(2_600, undefined, { signal });
		const rows = await waitForRecoveryOperationV1(
			client.begin(
				"isolation level repeatable read read only",
				async (read) => {
					signal.throwIfAborted();
					await read`SET LOCAL statement_timeout = '2s'`;
					return read<
						{
							uid: string;
							processId: string;
							storeId: string;
							mount:
								| import("@agent-infra/platform-core").WorkerNetworkMountV1
								| null;
							from: Date | null;
						}[]
					>`
					SELECT pod_uid AS uid, process_id AS "processId", store_id AS "storeId",
						worker_network_mount AS mount, date_trunc('milliseconds', worker_network_mount_previous_at) AS "from"
					FROM platform.session_recovery_writer_observations
					WHERE ordinary_namespace_uid = ${namespaceUid}::uuid AND component = 'platform-worker'
					AND last_at <= transaction_timestamp() AND expires_at > transaction_timestamp()
					AND sequence >= 2 AND worker_network_mount_previous_at > ${start.cutoff}::timestamptz
					AND worker_network_mount_previous_at < last_at
					AND worker_network_mount_previous_at > transaction_timestamp() - interval '6 seconds'
					AND NOT EXISTS (
						SELECT 1 FROM platform.session_recovery_writer_observations AS other
						WHERE other.pod_uid = session_recovery_writer_observations.pod_uid
						AND other.store_id <> session_recovery_writer_observations.store_id
						AND other.last_at <= transaction_timestamp() AND other.expires_at > transaction_timestamp()
					)
					ORDER BY pod_uid
					LIMIT 65
				`;
				},
			),
			signal,
		);
		if (rows.length === 0 || rows.length > 64) throw unavailable();
		return rows.map(({ uid, processId, storeId, mount, from }) => {
			if (!mount || !from) throw unavailable();
			return { uid, processId, storeId, mount, observedAt: from.getTime() };
		});
	}

	/** Share the exact pool used by the API's admission transaction. */
	get sessionComputeRecovery() {
		const client = this.#client;
		if (!client) return undefined;
		const configuration = this.#sessionSandboxReserves;
		return {
			...createPostgresSessionComputeRecoveryReaderV1(
				client,
				this.#userDirectory,
				this.#workspaceCheckpointProfile,
			),
			observe: (podUid: string, isAccepting: () => boolean) =>
				startSessionRecoveryWriterObservationV1(
					client,
					{
						component: "platform-api",
						podUid,
						configurationSha256: sessionRecoveryEffectiveConfigurationSha256V1({
							component: "platform-api",
							reserveSha256: configuration
								? sessionSandboxReserveDigestV1(configuration)
								: null,
						}),
					},
					(): SessionRecoveryWriterStateV1 => ({
						accepting: isAccepting(),
						continuing: this.#activeSessionRecoveryWrites > 0,
					}),
				),
		};
	}

	async admitNativeCapability(
		request: NativeAdmissionRequest,
		decide: NativeAdmissionDecide,
		isCurrent: NativeAdmissionCurrent,
		isAuthorized: NativeAdmissionAuthorized,
	): Promise<NativeCapabilityAdmissionDecisionV1> {
		const work = async (
			transaction: Transaction,
		): Promise<NativeCapabilityAdmissionDecisionV1> => {
			const authority = parseAuthority(request.authority);
			const command = request.command;
			const conversation = await observeNativeAdmissionV1(
				request.observe,
				"store.lock",
				async () => {
					await transaction`
  select id from platform.agents where id = ${authority.agentId} for share
 `;
					return lockConversation(transaction, text(command.conversationId));
				},
			);
			if (
				!conversation ||
				!matchesBinding(conversation, authority) ||
				conversation.authorizationRevision !== authority.authorizationRevision
			)
				return { outcome: "denied", reason: "authorization_lost" };

			const idempotencyScope = {
				scopeType: "conversation",
				scopeId: command.conversationId,
				actorId: authority.actorId,
				commandType: "native-capability.invoke",
				key: command.idempotencyKey,
			};
			const replay = await this.#readNativeCapabilityReplay(
				transaction,
				request,
				isAuthorized,
			);
			if (replay) return replay;

			const state = await observeNativeAdmissionV1(
				request.observe,
				"store.query",
				() => readMessageState(transaction, conversation),
			);
			// 原生命令与 Skill 不进入排队：有排队消息时同样按占用处理（§12.5）。
			const [waiting] =
				state.activeExecution || (state.queue?.waitingCount ?? 0) === 0
					? []
					: await transaction<{ execution_id: string }[]>`
						select execution_id from platform.conversation_executions
						where conversation_id = ${conversation.conversationId} and status = 'waiting'
						order by task_wait_order limit 1
					`;
			const inputFiles =
				command.schemaVersion === 2
					? {
							async getFile(fileId: string) {
								const [row] = await transaction<{ record: FileRecordV1 }[]>`
								select record from platform.files
								where file_id = ${fileId}
									and conversation_id = ${command.conversationId}
							`;
								return row?.record ?? null;
							},
						}
					: null;
			const decision = await decide({
				conversation,
				activeExecution:
					state.activeExecution ??
					(waiting
						? {
								executionId: waiting.execution_id,
								status: "waiting" as const,
							}
						: null),
				authorizationRevision: conversation.authorizationRevision,
				inputFiles,
			});
			if ("outcome" in decision) return decision;
			const plan = decision;
			validateNativeAdmissionPlan(plan, request);
			if (!nativeAdmissionAuthorityMatches(plan, authority))
				return { outcome: "denied", reason: "authorization_lost" };
			if (
				conversation.authorizationRevision !== authority.authorizationRevision
			)
				return { outcome: "denied", reason: "authorization_lost" };
			if (!(await isAuthorized()))
				return { outcome: "denied", reason: "authorization_lost" };
			if (!isCurrent(plan, conversation)) return { outcome: "stale" };
			const executionBinding = await observeNativeAdmissionV1(
				request.observe,
				"precommit",
				() =>
					currentConversationExecutionRelayKeyBindingV1(transaction, {
						authority,
						modelOptionId: state.modelConfiguration?.defaultOptionId,
						relayDirectory: this.#relayDirectory,
						confirmSavedPersonalRelayKey: this.#confirmSavedPersonalRelayKey,
						userDirectory: this.#userDirectory,
						...(authority.channelId === "web"
							? { reportMissingPersonalKey: true as const }
							: {}),
						personalApiAdmissionAuthority:
							authority.personalApiAdmissionAuthority,
					}),
			);
			if (!executionBinding)
				return { outcome: "denied", reason: "authorization_lost" };

			// Legacy Skill requests carry no selection; the native Driver uses the
			// verified Runtime defaults. Freeze those fields for operation audit matching.
			const nativeModel =
				plan.capability.kind === "skill" ? state.modelConfiguration : undefined;
			const occurredAt = new Date();
			const reservationId = await reserveIdempotency(transaction, {
				...idempotencyScope,
				requestDigest: request.requestDigest,
				occurredAt,
			});
			if (!reservationId) unavailable();
			const principalType = conversation.principal?.kind ?? "user";
			await transaction`
			insert into platform.conversation_executions
				(execution_id, conversation_id, sandbox_id, agent_id, actor_id,
				 channel_id, turn_id, status, session_generation, delivery_fence,
				 authorization_revision, model_configuration_revision, model_option_id,
				 reasoning_level, execution_source, relay_key_purpose,
				 relay_key_subject_id, relay_key_id, relay_key_version,
				 runtime_submit_protocol, original_operation_digest,
				 original_submit_host_session_ref, principal_type, created_at, updated_at)
			values
				(${plan.executionId}, ${plan.conversationId},
				 ${conversation.sandbox?.sandboxId ?? null}, ${plan.agentId},
				 ${plan.actorId}, ${plan.channelId}, ${plan.turnId}, 'submitted',
				 ${plan.sessionGeneration}, 0, ${plan.authorizationRevision},
				 ${nativeModel?.configurationRevision ?? null},
				 ${nativeModel?.defaultOptionId ?? null},
				 ${nativeModel?.defaultReasoningLevel ?? null}, ${executionBinding.executionSource},
				 ${executionBinding.relayKeyBinding?.purpose ?? null},
				 ${executionBinding.relayKeyBinding?.subjectId ?? null},
				 ${executionBinding.relayKeyBinding?.keyId ?? null},
				 ${executionBinding.relayKeyBinding?.keyVersion ?? null}, null, null, null,
				 ${principalType}, ${occurredAt}, ${occurredAt})
		`;
			if (authority.taskBoundary) {
				await insertTaskAuthorization(transaction, {
					executionId: plan.executionId,
					boundary: authority.taskBoundary,
					traceId: command.traceId,
					requestId: command.requestId,
				});
			}
			if (plan.attachments !== undefined) {
				// SPEC §15.4.1: bind the accepted ordered file ids to this Execution
				// once, in the same transaction that persists the Plan. A file already
				// bound to a Message or another Execution fails closed.
				if (command.schemaVersion !== 2) unavailable();
				const fileScope = {
					actorId: conversation.actorId,
					agentId: conversation.agentId,
					channelId: conversation.channelId,
					conversationId: conversation.conversationId,
				};
				for (let index = 0; index < plan.attachments.length; index += 1) {
					const attachment = plan.attachments[index];
					if (!attachment || attachment.fileId !== command.attachments[index])
						unavailable();
					const [row] = await transaction<{ record: FileRecordV1 }[]>`
					select record from platform.files
					where file_id = ${attachment.fileId}
						and conversation_id = ${plan.conversationId}
					for update
				`;
					const file = bindNativeTextInputFileV1(
						row?.record ?? null,
						fileScope,
						{
							executionId: plan.executionId,
							sessionGeneration: plan.sessionGeneration,
						},
						occurredAt,
					);
					if (
						file.descriptor.sha256 !== attachment.sha256 ||
						file.descriptor.sizeBytes !== attachment.byteLength ||
						file.descriptor.mediaType !== attachment.mediaType
					)
						unavailable();
					await transaction`
					update platform.files
					set record = ${transaction.json(file as unknown as JsonValue)},
						updated_at = ${occurredAt}
					where file_id = ${attachment.fileId}
				`;
				}
			}
			await transaction`
			insert into platform.outbox_items
				(id, scope_type, scope_id, operation, payload, trace_id, request_id,
				 available_at, created_at, updated_at)
			values
				(${plan.outbox.id}, 'conversation', ${plan.conversationId},
				 ${plan.outbox.operation}, ${transaction.json(
						plan.outbox.payload as unknown as JsonValue,
					)}, ${plan.outbox.traceId}, ${plan.outbox.requestId},
				 ${occurredAt}, ${occurredAt}, ${occurredAt})
		`;
			await transaction`
			insert into platform.conversation_audit_events
				(id, conversation_id, execution_id, agent_id, actor_id, action,
				 trace_id, request_id, occurred_at)
			values
				(${randomUUID()}, ${plan.conversationId}, ${plan.executionId},
				 ${plan.agentId}, ${plan.actorId},
				 'conversation.native_capability.accepted', ${plan.outbox.traceId},
				 ${plan.outbox.requestId}, ${occurredAt})
		`;
			await completeIdempotency(
				transaction,
				reservationId,
				{ schemaVersion: 1, result: plan.result, plan },
				occurredAt,
			);
			return {
				outcome: "accepted",
				result: structuredClone(plan.result),
				plan,
			};
		};
		return observeNativeAdmissionV1(request.observe, "store.transaction", () =>
			this.#candidateTransaction(
				request.authority,
				"native-capability.invoke",
				request.command.conversationId,
			)(work),
		);
	}

	async #readNativeCapabilityReplay(
		transaction: Transaction,
		request: NativeAdmissionRequest,
		isAuthorized?: NativeAdmissionAuthorized,
	): Promise<NativeCapabilityAdmissionDecisionV1 | null> {
		const { command, authority } = request;
		const existing = await observeNativeAdmissionV1(
			request.observe,
			"store.query",
			() =>
				readIdempotency(transaction, {
					scopeType: "conversation",
					scopeId: command.conversationId,
					actorId: authority.actorId,
					commandType: "native-capability.invoke",
					key: command.idempotencyKey,
				}),
		);
		if (!existing) return null;
		if (existing.request_digest !== request.requestDigest)
			return { outcome: "conflict", reason: "idempotency_conflict" };
		if (existing.status !== "completed" || existing.result === null)
			return { outcome: "unavailable", reason: "idempotency_in_progress" };
		if (isAuthorized && !(await isAuthorized()))
			return { outcome: "denied", reason: "authorization_lost" };
		// Historical results are read verbatim. Old digests never enter new admission.
		const plan = nativeAdmissionPlan(existing.result, request, "replay");
		if (!nativeAdmissionAuthorityMatches(plan, authority))
			return { outcome: "unavailable", reason: "metadata_unavailable" };
		return { outcome: "replayed", result: structuredClone(plan.result), plan };
	}

	/** Verify one accepted Skill call without entering admission or updating its outbox. */
	async readNativeCapabilityReplay(
		input: NativeAdmissionRequest["command"],
		currentAuthority: ConversationExecutionAuthorityV1,
	): Promise<NativeCapabilityAdmissionDecisionV1 | null> {
		const command = parseNativeCapabilityAdmissionRequest(input);
		const authority = parseAuthority(currentAuthority);
		return this.#transaction(async (transaction) => {
			const [agent] = await transaction<
				{ authorization_revision: string | null }[]
			>`
				select authorization_revision from platform.agents
				where id = ${authority.agentId} for share
			`;
			if (agent?.authorization_revision !== authority.authorizationRevision)
				return { outcome: "denied", reason: "authorization_lost" };
			const conversation = await lockConversationForRead(
				transaction,
				command.conversationId,
			);
			if (
				!conversation ||
				!matchesBinding(conversation, authority) ||
				conversation.authorizationRevision !== authority.authorizationRevision
			)
				return { outcome: "denied", reason: "authorization_lost" };
			const receipt = await this.#readNativeCapabilityReplay(transaction, {
				command,
				authority,
				requestDigest: nativeCapabilityAdmissionRequestDigest(command),
			});
			if (receipt?.outcome !== "replayed") return receipt;
			const { plan } = receipt;
			const [execution] = await transaction`
				select 1 from platform.conversation_executions
				where execution_id = ${plan.executionId}
					and conversation_id = ${command.conversationId} and turn_id = ${plan.turnId}
					and actor_id = ${authority.actorId} and agent_id = ${authority.agentId}
					and channel_id = ${authority.channelId}
					and principal_type = ${conversation.principal?.kind ?? "user"}
			`;
			return execution ? receipt : null;
		});
	}

	/** Read accepted V3 retries using only the current authorized conversation scope. */
	async readNativeCapabilityV6Replay(
		publicInput: NativeCapabilityAdmissionRequestV3,
		currentAuthority: ConversationExecutionAuthorityV1,
	): Promise<NativeCapabilityAdmissionV6Decision | null> {
		const invocation = parseNativeCapabilityAdmissionRequestV3(publicInput);
		const taskAuthority = parseAuthority(currentAuthority);
		return this.#transaction(async (transaction) => {
			const [agent] = await transaction<
				{ authorization_revision: string | null }[]
			>`
				select authorization_revision from platform.agents
				where id = ${taskAuthority.agentId} for share
			`;
			if (
				!agent ||
				agent.authorization_revision !== taskAuthority.authorizationRevision
			)
				return { outcome: "denied", reason: "authorization_lost" };
			const conversation = await lockConversationForRead(
				transaction,
				invocation.conversationId,
			);
			if (
				!conversation ||
				!matchesBinding(conversation, taskAuthority) ||
				conversation.authorizationRevision !==
					taskAuthority.authorizationRevision
			)
				return { outcome: "denied", reason: "authorization_lost" };
			// A new, never-executed conversation follows normal admission.
			if (!conversation.hostSessionRef || !conversation.principal) return null;
			return this.#readNativeCapabilityV6Replay(
				transaction,
				invocation,
				{
					conversationId: conversation.conversationId,
					principal: conversation.principal,
					executionSource: conversationExecutionSourceV1(
						conversation.channelId,
					),
					agentId: conversation.agentId,
					actorId: conversation.actorId,
					channelId: conversation.channelId,
					authorizationRevision: conversation.authorizationRevision,
					sessionGeneration: conversation.sessionGeneration,
					hostSessionRef: conversation.hostSessionRef,
				},
				taskAuthority,
			);
		});
	}

	async #readNativeCapabilityV6Replay(
		transaction: Transaction,
		invocation: NativeCapabilityAdmissionRequestV3,
		authority: NativeCapabilityAdmissionV6AuthorityBinding,
		taskAuthority: ConversationExecutionAuthorityV1,
	): Promise<NativeCapabilityAdmissionV6Decision | null> {
		const existing = await readIdempotency(transaction, {
			scopeType: "conversation",
			scopeId: invocation.conversationId,
			actorId: authority.actorId,
			commandType: "native-capability.invoke.v2",
			key: invocation.idempotencyKey,
		});
		if (!existing) return null;
		const requestDigest = nativeCapabilityAdmissionReplayDigestV6(
			invocation,
			authority,
		);
		if (existing.request_digest !== requestDigest)
			return { outcome: "conflict", reason: "idempotency_conflict" };
		if (existing.status !== "completed" || existing.result === null)
			return { outcome: "unavailable", reason: "idempotency_in_progress" };
		const envelope = existing.result;
		if (
			typeof envelope !== "object" ||
			Array.isArray(envelope) ||
			!("plan" in envelope) ||
			typeof envelope.plan !== "object" ||
			envelope.plan === null ||
			Array.isArray(envelope.plan)
		)
			return unavailable();
		const saved = envelope.plan as NativeCapabilityInvocationPlanV6;
		if (!isDeepStrictEqual(saved.taskBoundary, taskAuthority.taskBoundary))
			return { outcome: "denied", reason: "authorization_lost" };
		const payload = saved.outbox?.payload;
		if (
			!payload ||
			typeof payload.requestId !== "string" ||
			typeof payload.traceId !== "string"
		)
			return unavailable();
		validateNativeCapabilityReplayPlanV6(saved, {
			invocation,
			taskAuthority,
			authority,
			requestDigest,
		});
		return { outcome: "replayed", plan: structuredClone(saved) };
	}

	/** Persists a pre-validated V6 plan atomically with idempotency and outbox state. */
	async admitNativeCapabilityV6(
		candidate: Parameters<
			NativeCapabilityAdmissionTransactionPortV6["admitNativeCapabilityV6"]
		>[0],
		isAuthorized: (
			readAuthorization: NativeCapabilityAdmissionV6AuthorizationReader,
		) => Promise<boolean>,
	): Promise<NativeCapabilityAdmissionV6Decision> {
		const input = structuredClone(candidate);
		// Validate the frozen plan before opening a transaction or holding a preview decision.
		try {
			validateNativeCapabilityInvocationPlanV6(input.plan, input);
		} catch {
			return unavailable();
		}
		return this.#candidateTransaction(
			input.taskAuthority,
			"native-capability.invoke",
			input.request.conversationId,
		)(async (transaction) => {
			// Governance and ordinary execution admission lock Agent before Conversation.
			const agent = await lockAgentConfiguration(
				transaction,
				input.authority.agentId,
			);
			if (
				!agent ||
				agent.authorizationRevision !== input.authority.authorizationRevision
			)
				return { outcome: "denied", reason: "authorization_lost" };
			const conversation = await lockConversation(
				transaction,
				input.request.conversationId,
			);
			if (
				!conversation ||
				conversation.agentId !== input.authority.agentId ||
				conversation.actorId !== input.authority.actorId ||
				!isDeepStrictEqual(conversation.principal, input.authority.principal) ||
				conversation.channelId !== input.authority.channelId ||
				conversation.authorizationRevision !==
					input.authority.authorizationRevision ||
				conversation.sessionGeneration !== input.authority.sessionGeneration ||
				conversation.hostSessionRef !== input.authority.hostSessionRef
			)
				return { outcome: "denied", reason: "authorization_lost" };
			if (
				agent.runtimeConfiguration &&
				agent.runtimeConfiguration.revision !==
					input.plan.modelConfigurationRevision
			)
				return { outcome: "stale" };
			// Recheck current authority with this transaction's already locked rows.
			const readAuthorization: NativeCapabilityAdmissionV6AuthorizationReader =
				(authorization) =>
					this.#readNativeCapabilityV6Authorization(
						transaction,
						authorization,
						agent,
						conversation,
					);
			if (!(await isAuthorized(readAuthorization)))
				return { outcome: "denied", reason: "authorization_lost" };
			const scope = {
				scopeType: "conversation",
				scopeId: input.request.conversationId,
				actorId: input.authority.actorId,
				commandType: "native-capability.invoke.v2",
				key: input.request.idempotencyKey,
			};
			const replay = await this.#readNativeCapabilityV6Replay(
				transaction,
				input.invocation,
				input.authority,
				input.taskAuthority,
			);
			if (replay) return replay;
			if (conversation.status !== "ready" || conversation.isolationPending)
				return { outcome: "denied", reason: "conversation_unavailable" };
			if (conversation.sandboxReady !== true)
				return { outcome: "unavailable", reason: "conversation_unavailable" };
			// Waiting tasks also own the Conversation queue; they must not be overtaken.
			const [occupied] = await transaction<{ status: string }[]>`
    select status from platform.conversation_executions
    where conversation_id = ${conversation.conversationId}
     and status in ('waiting','submitted','processing','unknown')
    order by (status = 'unknown') desc, execution_id
    limit 1 for update
   `;
			if (occupied)
				return { outcome: occupied.status === "unknown" ? "unknown" : "busy" };
			if (!agent.modelConfiguration)
				return { outcome: "unavailable", reason: "metadata_unavailable" };
			if (
				agent.runtimeConfiguration?.revision !==
					input.plan.modelConfigurationRevision ||
				!isNativeCapabilityModelSelectionCurrentV6(
					input.plan,
					agent.modelConfiguration,
				)
			)
				return { outcome: "stale" };
			// New operations require the current Key; replay retains its frozen tuple.
			const executionBinding =
				await currentConversationExecutionRelayKeyBindingV1(transaction, {
					authority: input.taskAuthority,
					modelOptionId: input.plan.modelOptionId,
					relayDirectory: this.#relayDirectory,
					confirmSavedPersonalRelayKey: this.#confirmSavedPersonalRelayKey,
					userDirectory: this.#userDirectory,
					...(input.taskAuthority.channelId === "web"
						? { reportMissingPersonalKey: true as const }
						: {}),
					personalApiAdmissionAuthority:
						input.taskAuthority.personalApiAdmissionAuthority,
				});
			const currentKey = executionBinding?.relayKeyBinding;
			if (
				!currentKey ||
				executionBinding?.executionSource !== input.plan.executionSource ||
				currentKey.keyId !== input.keyBinding.ciphertextRef ||
				currentKey.keyVersion !== input.keyBinding.version ||
				!(await isAuthorized(readAuthorization))
			)
				return { outcome: "denied", reason: "authorization_lost" };
			const occurredAt = new Date();
			const reservationId = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: input.requestDigest,
				occurredAt,
			});
			if (!reservationId)
				return { outcome: "unavailable", reason: "idempotency_in_progress" };
			await transaction`
				insert into platform.conversation_executions
					(execution_id, conversation_id, sandbox_id, agent_id, actor_id,
					 channel_id, turn_id, status, session_generation, delivery_fence,
					 authorization_revision, execution_source, relay_key_purpose,
					 relay_key_subject_id, relay_key_id, relay_key_version,
					 model_configuration_revision, model_option_id, reasoning_level,
					 principal_type, created_at, updated_at)
				values
					(${input.plan.executionId}, ${input.plan.conversationId},
					 ${conversation.sandbox?.sandboxId ?? null}, ${input.plan.agentId},
					 ${input.plan.actorId}, ${input.plan.channelId}, ${input.plan.turnId},
					 'submitted', ${input.plan.sessionGeneration}, 0,
					 ${input.plan.authorizationRevision}, ${input.plan.executionSource},
					 ${input.keyBinding.purpose}, ${input.keyBinding.subjectId},
					 ${input.keyBinding.ciphertextRef}, ${input.keyBinding.version},
					 ${input.plan.modelConfigurationRevision}, ${input.plan.modelOptionId}, ${input.plan.reasoningLevel},
					 ${input.plan.principal.kind}, ${occurredAt}, ${occurredAt})
			`;
			await insertTaskAuthorization(transaction, {
				executionId: input.plan.executionId,
				boundary: input.plan.taskBoundary,
				traceId: input.request.traceId,
				requestId: input.request.requestId,
			});
			await transaction`
				insert into platform.outbox_items
					(id, scope_type, scope_id, operation, payload, trace_id, request_id,
					 available_at, created_at, updated_at)
				values
					(${input.plan.outbox.id}, 'conversation', ${input.plan.conversationId},
					 ${input.plan.outbox.operation}, ${transaction.json(input.plan.outbox.payload as unknown as JsonValue)},
					 ${input.request.traceId}, ${input.request.requestId}, ${occurredAt}, ${occurredAt}, ${occurredAt})
			`;
			await transaction`
				insert into platform.conversation_audit_events
					(id, conversation_id, execution_id, agent_id, actor_id, action,
					 trace_id, request_id, occurred_at)
				values
					(${randomUUID()}, ${input.plan.conversationId}, ${input.plan.executionId},
					 ${input.plan.agentId}, ${input.plan.actorId},
					 'conversation.native_capability.accepted', ${input.request.traceId},
					 ${input.request.requestId}, ${occurredAt})
			`;
			const commandDisplay = NativeInvocationProjectionV1Schema.pick({
				name: true,
				source: true,
			}).safeParse(input.commandDisplay);
			await completeIdempotency(
				transaction,
				reservationId,
				{
					plan: input.plan,
					...(commandDisplay.success && {
						commandDisplay: commandDisplay.data,
					}),
				},
				occurredAt,
			);
			return { outcome: "accepted", plan: input.plan };
		});
	}

	/** Resolve the trusted V6 admission tuple before Core freezes a new operation. */
	readNativeCapabilityV6Authorization: NativeCapabilityAdmissionV6AuthorizationReader =
		(input) =>
			this.#transaction(async (transaction) => {
				const authority = parseAuthority(input.authority);
				const agent = await lockAgentConfiguration(
					transaction,
					authority.agentId,
				);
				const conversation = await lockConversation(
					transaction,
					text(input.conversationId),
				);
				return this.#readNativeCapabilityV6Authorization(
					transaction,
					input,
					agent,
					conversation,
				);
			});

	async #readNativeCapabilityV6Authorization(
		transaction: Transaction,
		input: Parameters<NativeCapabilityAdmissionV6AuthorizationReader>[0],
		agent: Awaited<ReturnType<typeof lockAgentConfiguration>>,
		conversation: Awaited<ReturnType<typeof lockConversation>>,
	): Promise<NativeCapabilityAdmissionV6AuthorizationSnapshot | null> {
		const authority = parseAuthority(input.authority);
		if (
			!agent ||
			!conversation ||
			conversation.conversationId !== input.conversationId ||
			!matchesBinding(conversation, authority) ||
			conversation.authorizationRevision !== authority.authorizationRevision ||
			conversation.status !== "ready" ||
			conversation.sandboxReady !== true ||
			!conversation.hostSessionRef ||
			!agent.runtimeConfiguration
		)
			return null;
		const state = await readMessageState(transaction, conversation);
		const [metadataExecution] = await transaction<{ execution_id: string }[]>`
			select e.execution_id
			from platform.conversation_executions e
			where e.conversation_id = ${conversation.conversationId}
				and e.agent_id = ${conversation.agentId}
				and e.actor_id = ${conversation.actorId}
				and e.channel_id = ${conversation.channelId}
				and e.principal_type = ${conversation.principal?.kind ?? "user"}
				and e.session_generation = ${conversation.sessionGeneration}
				and e.authorization_revision = ${conversation.authorizationRevision}
				and e.accepted_original_host_session_ref = ${conversation.hostSessionRef}
			order by e.updated_at desc, e.execution_id
			limit 1
		`;
		if (!metadataExecution?.execution_id) return null;
		const executionBinding =
			await currentConversationExecutionRelayKeyBindingV1(transaction, {
				authority,
				modelOptionId: conversation.selectedModelOptionId,
				metadataOnly: true,
				relayDirectory: this.#relayDirectory,
				userDirectory: this.#userDirectory,
				...(authority.channelId === "web"
					? { reportMissingPersonalKey: true as const }
					: {}),
				personalApiAdmissionAuthority: authority.personalApiAdmissionAuthority,
			});
		if (
			!executionBinding?.relayKeyBinding ||
			!executionBinding.executionSource ||
			!state.modelConfiguration
		)
			return null;
		const [workload] = await transaction<
			{ state: unknown }[]
		>`select state from platform.workload_reconciliations where agent_id=${authority.agentId} for share`;
		const decoded = decodePersistedWorkloadStateV1(
			workload?.state,
			authority.agentId,
		);
		if (
			!decoded ||
			decoded.legacy ||
			!decoded.state.verified ||
			decoded.state.sourceConfigurationRevision !==
				agent.runtimeConfiguration.revision ||
			decoded.state.verified.configuration.revision !==
				agent.runtimeConfiguration.revision
		)
			return null;
		const projection = validateRuntimeModelProjectionV4(
			decoded.state.verified.modelProjection,
			agent.runtimeConfiguration,
		);
		const configVersion = (
			JSON.parse(runtimeModelInjectionV4(projection).configuration) as {
				configVersion: string;
			}
		).configVersion;

		const keyBinding = executionBinding.relayKeyBinding;
		return {
			authority: {
				conversationId: conversation.conversationId,
				principal: parseTaskPrincipalV1(
					authority.taskBoundary?.principal ?? {
						kind: "user",
						id: authority.actorId,
					},
				),
				executionSource: executionBinding.executionSource,
				agentId: authority.agentId,
				actorId: authority.actorId,
				channelId: authority.channelId,
				authorizationRevision: authority.authorizationRevision,
				sessionGeneration: conversation.sessionGeneration,
				hostSessionRef: conversation.hostSessionRef,
			},
			taskAuthority: authority,
			modelConfigurationRevision:
				state.modelConfiguration.configurationRevision,
			keyBinding: {
				purpose: keyBinding.purpose,
				subjectId: keyBinding.subjectId,
				ciphertextRef: keyBinding.keyId,
				version: keyBinding.keyVersion,
			},
			executionSource: executionBinding.executionSource,
			sessionGeneration: conversation.sessionGeneration,
			hostSessionRef: conversation.hostSessionRef,
			configVersion,
			metadataExecutionId: metadataExecution.execution_id,
		} satisfies NativeCapabilityAdmissionV6AuthorizationSnapshot;
	}

	/** Reads the saved operation and Key tuple using this original Store instance. */
	async readAcceptedExecution(
		request: RuntimeBusinessRequestV4 | RuntimeNativeCapabilityRequestV5,
	): Promise<AcceptedExecutionKeyProjectionV4 | null> {
		if (this.#acceptedKeyClosing) unavailable();
		const pending = this.#transaction((transaction) =>
			readAcceptedExecutionKeyInTransactionV4(transaction, request),
		);
		this.#acceptedKeyReads.add(pending);
		try {
			return await pending;
		} finally {
			this.#acceptedKeyReads.delete(pending);
		}
	}

	async readAcceptedExecutionV6(
		request: import("@agent-infra/contracts/runtime").RuntimeNativeCapabilityRequestV6,
	): Promise<AcceptedExecutionKeyProjectionV6 | null> {
		if (this.#acceptedKeyClosing) unavailable();
		const pending = this.#transaction((transaction) =>
			readAcceptedExecutionKeyInTransactionV6(transaction, request),
		);
		this.#acceptedKeyReads.add(pending);
		try {
			return await pending;
		} finally {
			this.#acceptedKeyReads.delete(pending);
		}
	}

	/**
	 * Reads only the immutable ciphertext tuple pinned by an accepted Execution.
	 * Callers must obtain the accepted projection first; this method never follows
	 * a subject's mutable current-version alias.
	 */
	async readCiphertext(
		binding: RelayKeyVersionBindingV1,
	): Promise<RelayKeyVersionCiphertextV1 | null> {
		if (this.#acceptedKeyClosing) unavailable();
		const pending = this.#transaction((transaction) =>
			readRelayKeyVersionInTransaction(transaction, binding),
		);
		this.#acceptedKeyReads.add(pending);
		try {
			return await pending;
		} finally {
			this.#acceptedKeyReads.delete(pending);
		}
	}

	async requestArchiveRecovery(
		request: Parameters<
			NonNullable<
				ConversationExecutionTransactionPortV1["requestArchiveRecovery"]
			>
		>[0],
		revalidateRead: Parameters<
			NonNullable<
				ConversationExecutionTransactionPortV1["requestArchiveRecovery"]
			>
		>[1],
	) {
		return this.#transaction((transaction) =>
			stageArchiveRecovery(
				transaction,
				request.query,
				parseAuthority(request.authority),
				this.#archiveRecoveryWriteEnabled,
				async () => {
					const current = await revalidateRead();
					return current && parseAuthority(current);
				},
			),
		);
	}

	async requestMetadataRecovery(
		request: Parameters<
			ConversationExecutionTransactionPortV1["requestMetadataRecovery"]
		>[0],
		decide: Parameters<
			ConversationExecutionTransactionPortV1["requestMetadataRecovery"]
		>[1],
	) {
		return this.#transaction(async (transaction) => {
			const authority = parseAuthority(request.authority);
			// API governance locks Agent before Conversation, matching Worker dispatch.
			await transaction`select id from platform.agents where id = ${authority.agentId} for share`;
			const conversation = await lockConversation(
				transaction,
				text(request.query.conversationId),
			);
			if (!conversation) return decide({ conversation, candidates: [] }).result;
			// Lock order matches dispatch: Conversation, original outbox, Execution.
			const candidates = await transaction<
				{
					id: string;
					payload: Record<string, unknown>;
					status: string;
					execution_id: string;
					authorization_revision: string;
				}[]
			>`
				select o.id, o.payload, o.status, e.execution_id, e.authorization_revision
				from platform.outbox_items o join platform.conversation_executions e on e.execution_id = o.payload->>'executionId'
				where o.scope_type = 'conversation' and o.scope_id = ${conversation.conversationId}
					and o.operation in ('conversation.turn.submit.v1', 'conversation.turn.regenerate.v1')
					and o.id in ('conversation:turn:' || e.execution_id, 'conversation:regenerate:' || e.execution_id)
					and e.conversation_id = ${conversation.conversationId} and e.agent_id = ${authority.agentId}
					and e.actor_id = ${authority.actorId} and e.channel_id = ${authority.channelId}
					and e.session_generation = ${conversation.sessionGeneration}
					and o.payload->>'sessionGeneration' = ${String(conversation.sessionGeneration)}
					and o.payload->>'turnId' = e.turn_id and e.delivery_fence > 0 and e.last_runtime_cursor is not null
					and e.status in ('completed', 'failed', 'cancelled')
					and exists (
						select 1 from platform.conversation_events terminal
						where terminal.execution_id=e.execution_id and terminal.conversation_id=e.conversation_id
							and terminal.source='runtime' and terminal.event_type='execution.status'
							and terminal.event_payload->>'status'=e.status::text and terminal.runtime_cursor is not null
					)
					and (o.status in ('succeeded', 'failed') or o.payload ? 'metadataRecovery')
					and not coalesce((select ar.details->'archive'->>'status' from platform.audit_events ar
					 where ar.target_type='execution' and ar.target_id=e.execution_id and ar.action='conversation.archive.observed' and ar.id >= ('conversation.archive:' || e.execution_id || ':') and ar.id < ('conversation.archive:' || e.execution_id || ':~')
					 order by ar.id desc limit 1) in ('pending','unavailable'),false)
					and (${request.query.executionId ?? null}::text is null or e.execution_id = ${request.query.executionId ?? null})
					and exists (select 1 from platform.conversation_events ev where ev.execution_id = e.execution_id
						and ev.source = 'runtime' and ev.event_type = 'execution.operation'
						and ev.event_payload->'fact'->>'kind' = 'tool'
						and ev.event_payload->'fact'->'connection'->>'verification' = 'unverified'
						and not exists (select 1 from platform.conversation_events newer where newer.execution_id = e.execution_id
							and newer.event_type = 'execution.operation' and newer.sequence > ev.sequence
							and newer.event_payload->'fact'->>'operationRef' = ev.event_payload->'fact'->>'operationRef'
							and newer.event_payload->'fact'->>'attemptRef' = ev.event_payload->'fact'->>'attemptRef'))
				order by (o.payload->'metadataRecovery'->>'requestedAt')::bigint nulls first, o.id limit 16
				for update of o
			`;
			const recoveryCandidates: ConversationMetadataRecoveryStateV1["candidates"][number][] =
				[];
			const originalPayloads = new Map<string, unknown>();
			for (const candidate of candidates) {
				const [execution] = await transaction<
					{
						execution_id: string;
						conversation_id: string;
						agent_id: string;
						actor_id: string;
						channel_id: string;
						turn_id: string;
						session_generation: number | string;
						delivery_fence: number | string;
						last_runtime_cursor: string | null;
						authorization_revision: string;
						status: string;
					}[]
				>`select execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id, session_generation,
					delivery_fence, last_runtime_cursor, authorization_revision, status from platform.conversation_executions
					where execution_id = ${candidate.execution_id} for update`;
				if (!execution) continue;
				const origins = await transaction<
					{ id: string; operation: string; status: string; payload: unknown }[]
				>`
					select id, operation, status, payload from platform.outbox_items
					where id in (${`conversation:turn:${candidate.execution_id}`}, ${`conversation:regenerate:${candidate.execution_id}`})`;
				for (const origin of origins)
					originalPayloads.set(origin.id, origin.payload);
				const [record] = await transaction<
					{ boundary: unknown }[]
				>`select boundary from platform.task_authorization_records where execution_id = ${candidate.execution_id}`;
				const facts = await transaction<{ event_payload: unknown }[]>`
					select distinct on (event_payload->'fact'->>'operationRef', event_payload->'fact'->>'attemptRef') event_payload
					from platform.conversation_events where execution_id = ${candidate.execution_id} and source = 'runtime'
						and event_type = 'execution.operation' and event_payload->'fact'->>'kind' = 'tool'
					order by event_payload->'fact'->>'operationRef', event_payload->'fact'->>'attemptRef', sequence desc`;
				recoveryCandidates.push({
					execution: {
						executionId: execution.execution_id,
						conversationId: execution.conversation_id,
						agentId: execution.agent_id,
						actorId: execution.actor_id,
						channelId: execution.channel_id,
						turnId: execution.turn_id,
						sessionGeneration: safeInteger(execution.session_generation, 1),
						deliveryFence: safeInteger(execution.delivery_fence, 0),
						runtimeCursor: execution.last_runtime_cursor,
						authorizationRevision: execution.authorization_revision,
						status: execution.status,
					},
					originalOutboxes: origins.map((origin) => ({
						itemId: origin.id,
						operation: origin.operation,
						status: origin.status,
						payload: origin.payload,
					})),
					boundary: record?.boundary ?? null,
					latestToolFacts: facts.map(
						(row) => parseConversationOperationEventV2(row.event_payload).fact,
					),
				});
			}
			const plan = decide({ conversation, candidates: recoveryCandidates });
			for (const update of plan.updates) {
				const payload = originalPayloads.get(update.itemId);
				if (!payload || typeof payload !== "object" || Array.isArray(payload))
					unavailable();
				await transaction`update platform.outbox_items set status = 'pending', available_at = clock_timestamp(), lease_owner = null,
					lease_expires_at = null, payload = ${transaction.json({ ...payload, metadataRecovery: { ...update.metadataRecovery } })}, updated_at = clock_timestamp()
					where id = ${update.itemId}`;
			}
			return plan.result;
		});
	}

	async readConversation(
		request: ConversationQueryRequest,
		project: ConversationQueryProject,
	): Promise<ConversationStateDecisionV1> {
		return this.#transaction(async (transaction) => {
			const authority = parseAuthority(request.authority);
			// Agent 先于 Conversation：生命周期命令先锁 Agent 再逐个锁会话（FOR UPDATE），
			// 这里如果先持有会话的共享锁、再等 Agent 的共享锁，两边会互相等待，
			// PostgreSQL 终止其中一个，读取就返回 503（#2629）。
			await transaction`select id from platform.agents where id = ${authority.agentId} for share`;
			const conversation = await lockConversationForRead(
				transaction,
				text(request.query.conversationId),
			);
			if (!conversation || !matchesBinding(conversation, authority)) {
				return { outcome: "denied" };
			}
			const selectionState = await readModelSelectionState(
				transaction,
				conversation,
			);
			const { currentAuthorizationRevision, ...state } = selectionState;
			if (
				currentAuthorizationRevision !== undefined &&
				currentAuthorizationRevision !== authority.authorizationRevision
			) {
				return { outcome: "denied" };
			}
			return project(state);
		});
	}

	async createConversation(
		request: CreateRequest,
		decide: CreateDecide,
	): Promise<CreateConversationDecisionV1> {
		return this.#candidateTransaction(
			request.authority,
			"conversation.create",
		)(async (transaction, candidate) => {
			const authority = parseAuthority(request.authority);
			if (request.command.agentId !== authority.agentId) {
				return { outcome: "denied" };
			}
			if (
				this.#sessionSandboxReserves?.enabled &&
				!(await lockSessionSandboxCreateAuthorityV1(
					transaction,
					authority,
					this.#userDirectory,
				))
			)
				return { outcome: "denied" };
			const scope = {
				scopeType: "agent",
				scopeId: createIdempotencyScopeId(
					authority.agentId,
					authority.channelId,
				),
				actorId: authority.actorId,
				commandType: "conversation.create",
				key: text(request.command.idempotencyKey, 128),
			};
			const existing = await readIdempotency(transaction, scope);
			if (existing) {
				if (existing.request_digest !== request.requestDigest) {
					return { outcome: "conflict", reason: "idempotency_conflict" };
				}
				if (existing.status !== "completed") unavailable();
				const result = parseCreatedResult(existing.result);
				await requireCreateReplay(transaction, result, authority);
				return { outcome: "replayed", result };
			}
			await transaction`select id from platform.agents where id=${authority.agentId} for share`;
			if (
				!(await personalRuntimeAdmissionAllowed(
					transaction,
					authority,
					undefined,
				))
			)
				return { outcome: "denied" };
			const personalRuntime = await usesPersonalRuntimeAdmissionV1(
				transaction,
				authority.agentId,
			);
			if (candidate && personalRuntime) return unavailable();
			let plan = validateCreatePlan(decide(), request);
			const occurredAt = plan.conversation.createdAt;
			const reservationId = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: request.requestDigest,
				occurredAt,
			});
			if (!reservationId) {
				const raced = await readIdempotency(transaction, scope);
				if (!raced) unavailable();
				if (raced.request_digest !== request.requestDigest) {
					return { outcome: "conflict", reason: "idempotency_conflict" };
				}
				if (raced.status !== "completed") unavailable();
				const result = parseCreatedResult(raced.result);
				await requireCreateReplay(transaction, result, authority);
				return { outcome: "replayed", result };
			}
			const admission = personalRuntime
				? null
				: await admitNewSessionSandboxV1(
						transaction,
						authority,
						plan.sandbox,
						this.#sessionSandboxReserves,
						this.#workspaceCheckpointProfile,
						this.#sdkSessionWriteApprovals,
						Boolean(candidate),
					);
			if (admission && admission.binding.sandboxId !== plan.sandbox.sandboxId)
				plan = validateCreatePlan(
					decide(admission.binding),
					request,
					admission.binding,
				);

			await awaitConversationExecutionQueryV1(
				transaction,
				transaction`
					insert into platform.conversations
						(id, agent_id, actor_id, channel_id, status, session_generation,
						 host_session_ref, authorization_revision, last_conversation_cursor,
						 selected_model_option_id, selected_reasoning_level,
						 created_at, updated_at)
				values
					(${plan.conversation.conversationId}, ${plan.conversation.agentId},
					 ${plan.conversation.actorId}, ${plan.conversation.channelId},
					 ${plan.conversation.status}, ${plan.conversation.sessionGeneration},
					 ${plan.conversation.hostSessionRef},
						 ${plan.conversation.authorizationRevision},
						 ${plan.conversation.lastConversationCursor},
						 ${plan.conversation.selectedModelOptionId},
						 ${plan.conversation.selectedReasoningLevel}, ${occurredAt}, ${occurredAt})
			`,
			);
			if (admission) {
				await insertSessionSandboxBinding(transaction, plan.sandbox, {
					cold: admission.profile === null,
					paseoStdioCandidate: candidate,
					codexWorkspaceSummary:
						!candidate && this.#codexWorkspaceSummary
							? await captureCodexWorkspaceSummaryAllocation(
									transaction,
									authority,
									plan.sandbox,
									this.#codexWorkspaceSummary,
								)
							: undefined,
					checkpointProfile: admission.checkpointProfile,
					requestId: request.command.requestId,
					traceId: request.command.traceId,
					occurredAt,
				});
				await adoptSessionSandboxReserveV1(transaction, admission, {
					requestId: request.command.requestId,
					traceId: request.command.traceId,
				});
			}
			await completeIdempotency(
				transaction,
				reservationId,
				plan.result,
				occurredAt,
			);
			return { outcome: "accepted", result: plan.result };
		});
	}

	async executeMessage(
		request: MessageRequest,
		decide: MessageDecide,
	): Promise<ConversationCommandDecisionV1> {
		return this.#candidateTransaction(
			request.authority,
			"turn.submit",
			request.command.conversationId,
		)(async (transaction) => {
			const authority = parseAuthority(request.authority);
			// API governance locks precede Agent; Agent still precedes Conversation.
			await this.#requireCurrentPersonalApiAdmission(transaction, authority);
			await transaction`select id from platform.agents where id = ${authority.agentId} for share`;
			const conversation = await lockConversation(
				transaction,
				text(request.command.conversationId),
			);
			if (!conversation || !matchesBinding(conversation, authority))
				return { outcome: "denied" };
			const scope = {
				scopeType: "conversation",
				scopeId: conversation.conversationId,
				actorId: authority.actorId,
				commandType: "message",
				key: text(request.command.idempotencyKey, 128),
			};
			const existing = await readIdempotency(transaction, scope);
			if (
				!(await personalRuntimeAdmissionAllowed(
					transaction,
					authority,
					conversation.conversationId,
					!existing,
				))
			)
				return { outcome: "denied" };
			if (existing) {
				if (existing.request_digest !== request.requestDigest) {
					return { outcome: "conflict", reason: "idempotency_conflict" };
				}
				if (existing.status !== "completed") unavailable();
				const result = parseMessageResult(existing.result);
				await requireMessageReplay(
					transaction,
					result,
					conversation.conversationId,
					authority,
				);
				await this.#requireCurrentPersonalApiAdmission(transaction, authority);
				return { outcome: "replayed", result };
			}
			let state = await readMessageState(
				transaction,
				conversation,
				this.#readRequestedModelDisplayName,
				{
					queueAdmission: true,
					...(authority.attachmentMergeWindow && this.#wecomBatchAuthority
						? {
								batchInput: {
									text: request.command.text,
									attachments: request.command.attachments?.length ?? 0,
									authority: this.#wecomBatchAuthority,
								},
							}
						: {}),
				},
			);
			let decision = decide(state);
			if (!isMessagePlan(decision)) {
				return decision;
			}
			if (decision.stopIntent && state.activeExecution) {
				const stopIntent = decision.stopIntent;
				const [pending] = await transaction<{ count: number }[]>`
					select count(*)::int as count from platform.outbox_items
					where scope_id=${conversation.conversationId} and operation='conversation.turn.supplement.v1'
						and payload->>'executionId'=${state.activeExecution.executionId}
						and status='pending' and attempt_count=0 and delivery_fence=0`;
				if ((pending?.count ?? 0) > 0) {
					// A dispatch claim locks outbox before Conversation. Never wait for
					// that row while holding Conversation; reject/retry admission instead.
					const locked = await transaction<{ id: string }[]>`
						select id from platform.outbox_items
						where scope_id=${conversation.conversationId} and operation='conversation.turn.supplement.v1'
							and payload->>'executionId'=${state.activeExecution.executionId}
							and status='pending' and attempt_count=0 and delivery_fence=0
						order by created_at,id for update skip locked`;
					if (locked.length !== pending?.count)
						return {
							outcome: "busy",
							queuedCount: state.queue?.waitingCount ?? 0,
						};
					const needed = (pending?.count ?? 0) + 1;
					if (
						(state.queue?.waitingCount ?? 0) + needed >
							conversationQueueCapacityV1 ||
						(request.maximumWaitingTasksPerAgent !== undefined &&
							(state.queue?.agent?.waitingCount ?? 0) + needed >
								request.maximumWaitingTasksPerAgent)
					)
						return {
							outcome: "busy",
							queuedCount: state.queue?.waitingCount ?? 0,
						};
					const execution = await lockDispatchExecution(
						transaction,
						conversation.conversationId,
						state.activeExecution.executionId,
					);
					if (!execution) unavailable();
					await queueSupplementMessages(transaction, { execution }, undefined, {
						capacity: conversationQueueCapacityV1,
						agentCapacity: request.maximumWaitingTasksPerAgent,
						waitMs: conversationQueueWaitMsV1,
						replyLeadMs: conversationQueueReplyLeadMsV1,
					});
					const refreshed = await lockConversation(
						transaction,
						conversation.conversationId,
					);
					if (!refreshed) unavailable();
					state = await readMessageState(
						transaction,
						refreshed,
						this.#readRequestedModelDisplayName,
						{ queueAdmission: true },
					);
					const queued = decide(state);
					if (!isMessagePlan(queued) || queued.kind !== "queued") unavailable();
					const occurredAt = queued.message.createdAt;
					decision = {
						...queued,
						stopIntent: {
							...stopIntent,
							outboxIntent: { ...stopIntent.outboxIntent, occurredAt },
							auditEvent: { ...stopIntent.auditEvent, occurredAt },
							confirmationDeadline: new Date(
								occurredAt.getTime() + conversationStopConfirmationTimeoutMsV1,
							),
						},
					};
				}
			}
			const plan = validateMessagePlan(decision, request, state);
			const executionBinding = plan.execution
				? (legacyWebExecutionBinding(authority) ??
					(await currentConversationExecutionRelayKeyBindingV1(transaction, {
						authority,
						modelOptionId: plan.execution.modelOptionId,
						relayDirectory: this.#relayDirectory,
						confirmSavedPersonalRelayKey: this.#confirmSavedPersonalRelayKey,
						userDirectory: this.#userDirectory,
						...(authority.channelId === "web" ||
						authority.channelId.startsWith("wecom_bot:") ||
						authority.channelId.startsWith("wecom_app:")
							? { reportMissingPersonalKey: true as const }
							: {}),
						personalApiAdmissionAuthority:
							authority.personalApiAdmissionAuthority,
					})))
				: undefined;
			if (plan.execution && !executionBinding) {
				// An interrupt may already have converted earlier unsent supplements.
				// Roll back that conversion together with the rejected new input.
				if (plan.stopIntent) unavailable();
				return { outcome: "denied" };
			}
			const reservationId = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: request.requestDigest,
				occurredAt: plan.message.createdAt,
			});
			if (!reservationId) unavailable();
			const updated = await awaitConversationExecutionQueryV1(
				transaction,
				transaction<{ id: string }[]>`
				update platform.conversations
				set status = ${plan.conversation.status},
					authorization_revision = ${plan.conversation.authorizationRevision},
					last_conversation_cursor = ${plan.conversation.lastConversationCursor},
					selected_model_option_id = ${plan.conversation.selectedModelOptionId},
					selected_reasoning_level = ${plan.conversation.selectedReasoningLevel},
					updated_at = ${plan.message.createdAt}
				where id = ${conversation.conversationId}
				returning id
			`,
			);
			if (updated.length !== 1) unavailable();
			await requestSessionSandboxResume(
				transaction,
				conversation.conversationId,
				plan.message.createdAt,
			);
			if (plan.stopIntent) {
				const stop = plan.stopIntent;
				const executorDrainRequired = await sessionRequiresExecutorDrain(
					transaction,
					stop.outboxIntent.conversationId,
					stop.outboxIntent.sessionGeneration,
				);
				await transaction`
					insert into platform.conversation_stops
						(execution_id, stop_request_id, status, confirmation_deadline, created_at, updated_at,
						 executor_drain_required)
					values
						(${stop.targetExecution.executionId}, ${stop.stopRequestId}, 'submitted',
						 ${stop.confirmationDeadline}, ${stop.outboxIntent.occurredAt}, ${stop.outboxIntent.occurredAt},
						 ${executorDrainRequired})
				`;
				await transaction`
					insert into platform.outbox_items
						(id, scope_type, scope_id, operation, payload, trace_id, request_id, trace_parent,
						 available_at, created_at, updated_at)
					values
						(${`conversation:stop:${stop.stopRequestId}`}, 'conversation',
						 ${stop.outboxIntent.conversationId}, ${stop.outboxIntent.operation},
						 ${transaction.json({
								schemaVersion: 1,
								conversationId: stop.outboxIntent.conversationId,
								executionId: stop.outboxIntent.executionId,
								sessionGeneration: stop.outboxIntent.sessionGeneration,
								stopRequestId: stop.outboxIntent.stopRequestId,
							} as JsonValue)}, ${stop.outboxIntent.traceId},
						 ${stop.outboxIntent.requestId}, ${stop.outboxIntent.traceParent ?? null},
						 ${stop.outboxIntent.occurredAt}, ${stop.outboxIntent.occurredAt}, ${stop.outboxIntent.occurredAt})
				`;
				await transaction`
					insert into platform.conversation_audit_events
						(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id,
						 request_id, occurred_at)
					values
						(${randomUUID()}, ${stop.auditEvent.conversationId},
						 ${stop.auditEvent.executionId}, ${stop.auditEvent.agentId},
						 ${stop.auditEvent.actorId}, ${stop.auditEvent.action},
						 ${stop.auditEvent.traceId}, ${stop.auditEvent.requestId},
						 ${stop.auditEvent.occurredAt})
				`;
			}
			if (plan.execution) {
				await awaitConversationExecutionQueryV1(
					transaction,
					transaction`
					insert into platform.conversation_executions
						(execution_id, conversation_id, sandbox_id, agent_id, actor_id, channel_id,
						 turn_id, status, session_generation, delivery_fence,
						 authorization_revision, model_configuration_revision,
						 model_option_id, reasoning_level, execution_source,
						relay_key_purpose, relay_key_subject_id, relay_key_id, relay_key_version,
						task_wait_order, task_wait_deadline, last_event_sequence,
						created_at, updated_at)
					values
						(${plan.execution.executionId}, ${plan.execution.conversationId}, ${conversation.sandbox?.sandboxId ?? null},
						 ${plan.execution.agentId}, ${plan.execution.actorId},
						 ${plan.execution.channelId}, ${plan.execution.turnId},
						 ${plan.execution.status}, ${plan.execution.sessionGeneration},
						 ${plan.execution.deliveryFence},
						 ${plan.execution.authorizationRevision},
						 ${plan.execution.modelConfigurationRevision},
						 ${plan.execution.modelOptionId}, ${plan.execution.reasoningLevel},
						${executionBinding?.executionSource ?? null},
						${executionBinding?.relayKeyBinding?.purpose ?? null},
						${executionBinding?.relayKeyBinding?.subjectId ?? null},
						${executionBinding?.relayKeyBinding?.keyId ?? null},
						${executionBinding?.relayKeyBinding?.keyVersion ?? null},
						${plan.execution.taskWaitOrder ?? null},
						${plan.execution.taskWaitDeadline ?? null},
						${plan.statusEvent?.sequence ?? 0},
						 ${plan.execution.createdAt},
						 ${plan.execution.createdAt})
				`,
				);
				await insertTaskAuthorization(transaction, {
					executionId: plan.execution.executionId,
					boundary: authority.taskBoundary,
					traceId: request.command.traceId,
					requestId: request.command.requestId,
				});
			}
			if (plan.statusEvent) {
				// 入队写平台来源的 task.status: waiting 事件，与 Execution 同事务（§12.5）。
				const statusEvent = plan.statusEvent;
				await awaitConversationExecutionQueryV1(
					transaction,
					transaction`
					insert into platform.conversation_events
						(event_id, conversation_id, execution_id, adapter_event_key, sequence,
						 conversation_cursor, event_type, event_payload, event_digest, source,
						 runtime_cursor, occurred_at)
					values (${statusEvent.eventId}, ${conversation.conversationId}, ${plan.message.executionId},
						${`platform:${statusEvent.eventId}`}, ${statusEvent.sequence},
						${statusEvent.conversationCursor}, ${statusEvent.event.type},
						${transaction.json(statusEvent.event as unknown as JsonValue)},
						${createHash("sha256").update(JSON.stringify(statusEvent.event)).digest("hex")},
						'platform', null, ${plan.message.createdAt})
				`,
				);
			}
			for (const fileId of request.command.attachments ?? []) {
				const [row] = await awaitConversationExecutionQueryV1(
					transaction,
					transaction<{ record: FileRecordV1 }[]>`
                    select record from platform.files where file_id = ${fileId} and conversation_id = ${conversation.conversationId}
                `,
				);
				const file = bindInputFileV1(
					row?.record ?? null,
					{
						actorId: conversation.actorId,
						agentId: conversation.agentId,
						channelId: conversation.channelId,
						conversationId: conversation.conversationId,
					},
					{
						messageId: plan.message.messageId,
						executionId: plan.message.executionId,
						sessionGeneration: plan.conversation.sessionGeneration,
					},
					plan.message.createdAt,
				);
				await awaitConversationExecutionQueryV1(
					transaction,
					transaction`update platform.files set record = ${transaction.json(file as unknown as JsonValue)}, updated_at = ${plan.message.createdAt} where file_id = ${fileId}`,
				);
			}
			// Conversation 锁内分配并入顺序，即使受理时钟相同，也能恢复批次输入。
			let batchPosition: number | ReturnType<typeof transaction> | null = null;
			if (plan.attachmentWindow === "open") batchPosition = 0;
			if (plan.kind === "merge")
				batchPosition = transaction`(select coalesce(max(batch_position), -1) + 1 from platform.conversation_messages where execution_id=${plan.message.executionId})`;
			await awaitConversationExecutionQueryV1(
				transaction,
				transaction`
				insert into platform.conversation_messages
					(message_id, conversation_id, actor_id, role, text, execution_id,
					 status, created_at, updated_at, batch_position, batch_attachments)
				values
					(${plan.message.messageId}, ${plan.message.conversationId},
					 ${plan.message.actorId}, 'user', ${plan.message.text},
					 ${plan.message.executionId}, ${plan.message.status},
					 ${plan.message.createdAt}, ${plan.message.createdAt},
					 ${batchPosition},
					 ${plan.attachmentWindow ? transaction.array([...(request.command.attachments ?? [])]) : null}::text[])
			`,
			);
			const mergeWindowMs =
				plan.attachmentWindow === undefined ||
				(plan.kind === "merge" &&
					state.activeExecution?.attachmentMerge?.boundary === "close")
					? 0
					: conversationMergeWindowMsV1(
							this.#wecomReceivedText ?? plan.message.text,
							request.command.attachments?.length ?? 0,
							state.activeExecution?.attachmentMerge?.hasText,
						);
			if (plan.kind === "merge") {
				// #3374/#4585：并入的消息不新建 outbox。按当前消息的 Hermes 等待时长
				// 重新计时。原 Turn 必须从未被认领。
				const reopened = await awaitConversationExecutionQueryV1(
					transaction,
					transaction<{ id: string }[]>`
					update platform.outbox_items
					set available_at = ${
						plan.attachmentWindow === "extend"
							? transaction`least(created_at + ${wecomBatchMaximumWaitMs}::int * interval '1 millisecond', clock_timestamp() + ${mergeWindowMs}::int * interval '1 millisecond')`
							: transaction`clock_timestamp()`
					},
						updated_at = clock_timestamp()
					where id = ${outboxId(
						"conversation.turn.submit.v1",
						plan.outboxIntent.messageId,
						plan.outboxIntent.executionId,
					)}
						and scope_type = 'conversation'
						and scope_id = ${plan.outboxIntent.conversationId}
						and operation = 'conversation.turn.submit.v1'
						and status = 'pending' and attempt_count = 0 and delivery_fence = 0
					returning id
				`,
				);
				if (reopened.length !== 1) unavailable();
			} else
				await awaitConversationExecutionQueryV1(
					transaction,
					transaction`
				insert into platform.outbox_items
					(id, scope_type, scope_id, operation, payload, trace_id, request_id, trace_parent,
					 available_at, created_at, updated_at)
				values
					(${outboxId(
						plan.outboxIntent.operation,
						plan.outboxIntent.messageId,
						plan.outboxIntent.executionId,
					)}, 'conversation', ${plan.outboxIntent.conversationId},
					 ${plan.outboxIntent.operation}, ${transaction.json({
							schemaVersion: 1,
							conversationId: plan.outboxIntent.conversationId,
							executionId: plan.outboxIntent.executionId,
							messageId: plan.outboxIntent.messageId,
							turnId: plan.outboxIntent.turnId,
							sessionGeneration: plan.outboxIntent.sessionGeneration,
							modelConfigurationRevision:
								plan.outboxIntent.modelConfigurationRevision,
							modelOptionId: plan.outboxIntent.modelOptionId,
							reasoningLevel: plan.outboxIntent.reasoningLevel,
						} as JsonValue)}, ${plan.outboxIntent.traceId},
					 ${plan.outboxIntent.requestId}, ${plan.outboxIntent.traceParent ?? null},
					 ${
							// 排队消息的 Turn 只能由认领的等待判定准入（与任务 API 相同）。
							plan.kind === "queued"
								? transaction`'infinity'::timestamptz`
								: // #3374/#4585：企微消息打开合并窗口，Turn 在 Hermes 等待时长内不可认领。
									plan.attachmentWindow === "open"
									? transaction`clock_timestamp() + ${mergeWindowMs}::bigint * interval '1 millisecond'`
									: plan.outboxIntent.occurredAt
},
					 ${plan.attachmentWindow === "open" ? transaction`clock_timestamp()` : plan.outboxIntent.occurredAt}, ${plan.outboxIntent.occurredAt})
			`,
				);
			await awaitConversationExecutionQueryV1(
				transaction,
				transaction`
				insert into platform.conversation_audit_events
					(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id,
					 request_id, occurred_at)
				values
					(${randomUUID()}, ${plan.auditEvent.conversationId},
					 ${plan.auditEvent.executionId}, ${plan.auditEvent.agentId},
					 ${plan.auditEvent.actorId}, ${plan.auditEvent.action},
					 ${plan.auditEvent.traceId}, ${plan.auditEvent.requestId},
					 ${plan.auditEvent.occurredAt})
			`,
			);
			await insertModelSelectionFallback(
				transaction,
				plan.modelSelectionFallback,
			);
			await completeIdempotency(
				transaction,
				reservationId,
				plan.result,
				plan.message.createdAt,
			);
			await this.#requireCurrentPersonalApiAdmission(transaction, authority);
			return { outcome: "accepted", result: plan.result };
		});
	}

	async executeTitleRename(
		request: Parameters<
			NonNullable<ConversationExecutionTransactionPortV1["executeTitleRename"]>
		>[0],
	) {
		return this.#transaction(async (transaction) => {
			const { command, occurredAt } = request;
			const authority = parseAuthority(request.authority);
			const [agent] = await transaction<{ authorization_revision: string }[]>`
				select authorization_revision from platform.agents where id = ${authority.agentId} for share
			`;
			if (agent?.authorization_revision !== authority.authorizationRevision)
				return "denied" as const;
			const [conversation] = await transaction<{ id: string }[]>`
				select id from platform.conversations where id = ${command.conversationId}
					and agent_id = ${authority.agentId} and actor_id = ${authority.actorId}
					and channel_id = 'web' and principal_type = 'user' for update
			`;
			if (!conversation) return "denied" as const;
			const scope = {
				scopeType: "conversation",
				scopeId: conversation.id,
				actorId: authority.actorId,
				commandType: "title.rename",
				key: command.idempotencyKey,
			};
			const existing = await readIdempotency(transaction, scope);
			if (existing) {
				if (existing.request_digest !== request.requestDigest)
					return "conflict" as const;
				if (
					existing.status !== "completed" ||
					parseModelSelectionResult(existing.result).conversationId !==
						conversation.id
				)
					return unavailable();
				return "replayed" as const;
			}
			const reservation = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: request.requestDigest,
				occurredAt,
			});
			if (!reservation) return unavailable();
			await transaction`update platform.conversations set title = ${command.title} where id = ${conversation.id}`;
			await transaction`
				insert into platform.audit_events
					(id, target_id, target_type, agent_id, actor_id, actor_type, outcome,
					 action, trace_id, request_id, occurred_at)
				values (${randomUUID()}, ${conversation.id}, 'conversation', ${authority.agentId},
					${authority.actorId}, 'user', 'succeeded', ${request.action}, ${command.traceId},
					${command.requestId}, ${occurredAt})
			`;
			await completeIdempotency(
				transaction,
				reservation,
				{
					schemaVersion: 1,
					conversationId: conversation.id,
				},
				occurredAt,
			);
			return "accepted" as const;
		});
	}

	async executeModelSelection(
		request: ModelSelectionRequest,
		decide: ModelSelectionDecide,
	): Promise<ConversationModelSelectionDecisionV1> {
		return this.#transaction(async (transaction) => {
			const authority = parseAuthority(request.authority);
			// Agent must be locked before Conversation to match Worker dispatch.
			await transaction`select id from platform.agents where id = ${authority.agentId} for share`;
			const conversation = await lockConversation(
				transaction,
				text(request.command.conversationId),
			);
			if (!conversation || !matchesBinding(conversation, authority)) {
				return { outcome: "denied" };
			}
			const selectionState = await readModelSelectionState(
				transaction,
				conversation,
			);
			const { currentAuthorizationRevision, ...state } = selectionState;
			if (currentAuthorizationRevision !== authority.authorizationRevision) {
				return { outcome: "denied" };
			}
			const scope = {
				scopeType: "conversation",
				scopeId: conversation.conversationId,
				actorId: authority.actorId,
				commandType: "model.select",
				key: text(request.command.idempotencyKey, 128),
			};
			const existing = await readIdempotency(transaction, scope);
			if (existing) {
				if (existing.request_digest !== request.requestDigest) {
					return { outcome: "conflict", reason: "idempotency_conflict" };
				}
				if (existing.status !== "completed") unavailable();
				const result = parseModelSelectionResult(existing.result);
				if (result.conversationId !== conversation.conversationId)
					unavailable();
				return { outcome: "replayed", result };
			}
			const decision = decide(state);
			if (!isModelSelectionPlan(decision)) return decision;
			const plan = validateModelSelectionPlan(decision, request, state);
			const reservationId = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: request.requestDigest,
				occurredAt: plan.auditEvent.occurredAt,
			});
			if (!reservationId) unavailable();
			const updated = await transaction<{ id: string }[]>`
				update platform.conversations
				set authorization_revision = ${plan.conversation.authorizationRevision},
					selected_model_option_id = ${plan.conversation.selectedModelOptionId},
					selected_reasoning_level = ${plan.conversation.selectedReasoningLevel},
					updated_at = ${plan.auditEvent.occurredAt}
				where id = ${conversation.conversationId}
				returning id
			`;
			if (updated.length !== 1) unavailable();
			await transaction`
				insert into platform.conversation_audit_events
					(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id,
					 request_id, occurred_at, details)
				values
					(${randomUUID()}, ${plan.auditEvent.conversationId}, null,
					 ${plan.auditEvent.agentId}, ${plan.auditEvent.actorId},
					 ${plan.auditEvent.action}, ${plan.auditEvent.traceId},
					 ${plan.auditEvent.requestId}, ${plan.auditEvent.occurredAt},
					 ${transaction.json({
							modelConfigurationRevision:
								plan.auditEvent.modelConfigurationRevision,
							modelOptionId: plan.auditEvent.modelOptionId,
							reasoningLevel: plan.auditEvent.reasoningLevel,
						} as JsonValue)})
			`;
			await completeIdempotency(
				transaction,
				reservationId,
				plan.result,
				plan.auditEvent.occurredAt,
			);
			return { outcome: "accepted", result: plan.result };
		});
	}

	async executeRegeneration(
		request: RegenerationRequest,
		decide: RegenerationDecide,
	): Promise<ConversationCommandDecisionV1> {
		return this.#candidateTransaction(
			request.authority,
			"turn.regenerate",
			request.command.conversationId,
		)(async (transaction) => {
			const authority = parseAuthority(request.authority);
			// API governance locks precede Agent; Agent still precedes Conversation.
			await this.#requireCurrentPersonalApiAdmission(transaction, authority);
			await transaction`select id from platform.agents where id = ${authority.agentId} for share`;
			const conversation = await lockConversation(
				transaction,
				text(request.command.conversationId),
			);
			if (!conversation || !matchesBinding(conversation, authority))
				return { outcome: "denied" };
			const scope = {
				scopeType: "conversation",
				scopeId: conversation.conversationId,
				actorId: authority.actorId,
				commandType: "regenerate",
				key: text(request.command.idempotencyKey, 128),
			};
			const existing = await readIdempotency(transaction, scope);
			if (
				!(await personalRuntimeAdmissionAllowed(
					transaction,
					authority,
					conversation.conversationId,
					!existing,
				))
			)
				return { outcome: "denied" };
			if (existing) {
				if (existing.request_digest !== request.requestDigest) {
					return { outcome: "conflict", reason: "idempotency_conflict" };
				}
				if (existing.status !== "completed") unavailable();
				const result = parseRegenerationResult(existing.result);
				await requireRegenerationReplay(
					transaction,
					result,
					conversation.conversationId,
					authority,
				);
				await this.#requireCurrentPersonalApiAdmission(transaction, authority);
				return { outcome: "replayed", result };
			}
			const state = await readRegenerationState(
				transaction,
				conversation,
				text(request.command.sourceMessageId),
				this.#readRequestedModelDisplayName,
			);
			const decision = decide(state);
			if (!isRegenerationPlan(decision)) return decision;
			const plan = validateRegenerationPlan(decision, request, state);
			const executionBinding =
				legacyWebExecutionBinding(authority) ??
				(await currentConversationExecutionRelayKeyBindingV1(transaction, {
					authority,
					modelOptionId: plan.execution.modelOptionId,
					relayDirectory: this.#relayDirectory,
					confirmSavedPersonalRelayKey: this.#confirmSavedPersonalRelayKey,
					userDirectory: this.#userDirectory,
					...(authority.channelId === "web"
						? { reportMissingPersonalKey: true as const }
						: {}),
					personalApiAdmissionAuthority:
						authority.personalApiAdmissionAuthority,
				}));
			if (!executionBinding) return { outcome: "denied" };
			const reservationId = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: request.requestDigest,
				occurredAt: plan.execution.createdAt,
			});
			if (!reservationId) unavailable();
			const updated = await transaction<{ id: string }[]>`
				update platform.conversations
				set status = ${plan.conversation.status},
					authorization_revision = ${plan.conversation.authorizationRevision},
					last_conversation_cursor = ${plan.conversation.lastConversationCursor},
					selected_model_option_id = ${plan.conversation.selectedModelOptionId},
					selected_reasoning_level = ${plan.conversation.selectedReasoningLevel},
					updated_at = ${plan.execution.createdAt}
				where id = ${conversation.conversationId}
				returning id
			`;
			if (updated.length !== 1) unavailable();
			await requestSessionSandboxResume(
				transaction,
				conversation.conversationId,
				plan.execution.createdAt,
			);
			await transaction`
				insert into platform.conversation_executions
					(execution_id, conversation_id, sandbox_id, agent_id, actor_id, channel_id,
					 turn_id, status, session_generation, delivery_fence,
					 authorization_revision, model_configuration_revision,
					 model_option_id, reasoning_level, execution_source,
						relay_key_purpose, relay_key_subject_id, relay_key_id, relay_key_version,
						created_at, updated_at)
				values
					(${plan.execution.executionId}, ${plan.execution.conversationId}, ${conversation.sandbox?.sandboxId ?? null},
					 ${plan.execution.agentId}, ${plan.execution.actorId},
					 ${plan.execution.channelId}, ${plan.execution.turnId},
					 ${plan.execution.status}, ${plan.execution.sessionGeneration},
					 ${plan.execution.deliveryFence},
					 ${plan.execution.authorizationRevision},
					 ${plan.execution.modelConfigurationRevision},
					 ${plan.execution.modelOptionId}, ${plan.execution.reasoningLevel},
						${executionBinding?.executionSource ?? null},
						${executionBinding?.relayKeyBinding?.purpose ?? null},
						${executionBinding?.relayKeyBinding?.subjectId ?? null},
						${executionBinding?.relayKeyBinding?.keyId ?? null},
						${executionBinding?.relayKeyBinding?.keyVersion ?? null},
					 ${plan.execution.createdAt},
					 ${plan.execution.createdAt})
			`;
			await insertTaskAuthorization(transaction, {
				executionId: plan.execution.executionId,
				boundary: authority.taskBoundary,
				traceId: request.command.traceId,
				requestId: request.command.requestId,
			});
			await transaction`
				insert into platform.outbox_items
					(id, scope_type, scope_id, operation, payload, trace_id, request_id, trace_parent,
					 available_at, created_at, updated_at)
				values
					(${`conversation:regenerate:${plan.execution.executionId}`},
					 'conversation', ${plan.outboxIntent.conversationId},
					 ${plan.outboxIntent.operation}, ${transaction.json({
							schemaVersion: 1,
							conversationId: plan.outboxIntent.conversationId,
							executionId: plan.outboxIntent.executionId,
							messageId: plan.outboxIntent.messageId,
							turnId: plan.outboxIntent.turnId,
							sessionGeneration: plan.outboxIntent.sessionGeneration,
							modelConfigurationRevision:
								plan.outboxIntent.modelConfigurationRevision,
							modelOptionId: plan.outboxIntent.modelOptionId,
							reasoningLevel: plan.outboxIntent.reasoningLevel,
						} as JsonValue)}, ${plan.outboxIntent.traceId},
					 ${plan.outboxIntent.requestId}, ${plan.outboxIntent.traceParent ?? null}, ${plan.outboxIntent.occurredAt},
					 ${plan.outboxIntent.occurredAt}, ${plan.outboxIntent.occurredAt})
			`;
			await transaction`
				insert into platform.conversation_audit_events
					(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id,
					 request_id, occurred_at)
				values
					(${randomUUID()}, ${plan.auditEvent.conversationId},
					 ${plan.auditEvent.executionId}, ${plan.auditEvent.agentId},
					 ${plan.auditEvent.actorId}, ${plan.auditEvent.action},
					 ${plan.auditEvent.traceId}, ${plan.auditEvent.requestId},
					 ${plan.auditEvent.occurredAt})
			`;
			await insertModelSelectionFallback(
				transaction,
				plan.modelSelectionFallback,
			);
			await completeIdempotency(
				transaction,
				reservationId,
				plan.result,
				plan.execution.createdAt,
			);
			await this.#requireCurrentPersonalApiAdmission(transaction, authority);
			return { outcome: "accepted", result: plan.result };
		});
	}

	async executeStop(
		request: StopRequest,
		decide: StopDecide,
	): Promise<ConversationStopDecisionV1> {
		return this.#transaction(async (transaction) => {
			const authority = parseAuthority(request.authority);
			await this.#requireCurrentPersonalApiAdmission(transaction, authority);
			await transaction`select id from platform.agents where id = ${authority.agentId} for share`;
			const executionId = text(request.command.targetExecutionId);
			const [initialExecution] = await transaction<{ status: string }[]>`
				select status from platform.conversation_executions where execution_id = ${executionId}
			`;
			// Waiting transitions share the Worker's original outbox lock. Terminal/replay
			// paths keep Conversation first, matching historical metadata recovery.
			let originalOutbox: Awaited<ReturnType<typeof lockDispatchOutbox>>;
			if (initialExecution?.status === "waiting") {
				originalOutbox = await lockDispatchOutbox(
					transaction,
					`conversation:turn:${executionId}`,
				);
				const [currentExecution] = await transaction<{ status: string }[]>`
					select status from platform.conversation_executions where execution_id = ${executionId}
				`;
				// Never carry Outbox -> Conversation into a non-waiting legacy path.
				if (currentExecution?.status !== "waiting") unavailable();
			}
			const conversation = await lockConversation(
				transaction,
				text(request.command.conversationId),
			);
			if (!conversation || !matchesBinding(conversation, authority)) {
				return { outcome: "denied" };
			}
			if (
				!conversation.sandbox &&
				!(await personalRuntimeAdmissionAllowed(
					transaction,
					authority,
					conversation.conversationId,
				))
			)
				return { outcome: "denied" };
			const scope = {
				scopeType: "conversation",
				scopeId: conversation.conversationId,
				actorId: authority.actorId,
				commandType: "stop",
				key: text(request.command.idempotencyKey, 128),
			};
			const existing = await readIdempotency(transaction, scope);
			if (existing) {
				if (existing.request_digest !== request.requestDigest) {
					return { outcome: "conflict", reason: "idempotency_conflict" };
				}
				if (existing.status !== "completed") unavailable();
				const result = parseStopResult(existing.result);
				await requireStopReplay(
					transaction,
					result,
					conversation.conversationId,
					authority,
				);
				await this.#requireCurrentPersonalApiAdmission(transaction, authority);
				return { outcome: "replayed", result };
			}
			const dispatchConversation = await lockDispatchConversation(
				transaction,
				conversation.conversationId,
			);
			const execution = await lockDispatchExecution(
				transaction,
				conversation.conversationId,
				text(request.command.targetExecutionId),
			);
			if (execution?.status === "waiting") {
				if (!originalOutbox || !dispatchConversation || !authority.taskBoundary)
					unavailable();
				if (
					execution.principal_type !== authority.taskBoundary.principal.kind ||
					execution.actor_id !== authority.actorId ||
					execution.agent_id !== authority.agentId ||
					execution.channel_id !== authority.channelId
				)
					unavailable();
				const [record] = await transaction<{ boundary: unknown }[]>`
     select boundary from platform.task_authorization_records
     where execution_id = ${execution.execution_id} for update
    `;
				if (!record) unavailable();
				const control = planTaskSystemControlV1({
					reason: "stop",
					workerId: "platform-api",
					boundary: parseStoredTaskAuthorizationBoundaryV1(record.boundary),
					execution: {
						executionId: execution.execution_id,
						conversationId: execution.conversation_id,
						sessionGeneration: safeInteger(execution.session_generation, 1),
						actorId: execution.actor_id,
						principal: authority.taskBoundary.principal,
						agentId: execution.agent_id,
						channelId: execution.channel_id,
						authorizationRevision: execution.authorization_revision,
						status: execution.status,
					},
				});
				if (control.ensureStop || control.revokeAuthorization) unavailable();
				const occurredAt = new Date();
				const reservationId = await reserveIdempotency(transaction, {
					...scope,
					requestDigest: request.requestDigest,
					occurredAt,
				});
				if (!reservationId) unavailable();
				await finishWaitingTask(
					transaction,
					{
						outbox: originalOutbox,
						conversation: dispatchConversation,
						execution,
					},
					"cancelled",
					"TASK_CANCELLED",
					control.workerId,
				);
				await transaction`
     insert into platform.conversation_stops
      (execution_id, stop_request_id, status, created_at, updated_at)
     values (${execution.execution_id}, ${randomUUID()}, 'completed', ${occurredAt}, ${occurredAt})
    `;
				await transaction`
     insert into platform.conversation_audit_events
      (id, conversation_id, execution_id, agent_id, actor_id, action, trace_id, request_id, occurred_at)
     values (${randomUUID()}, ${conversation.conversationId}, ${execution.execution_id},
      ${authority.agentId}, ${authority.actorId}, 'conversation.stop.accepted',
      ${request.command.traceId}, ${request.command.requestId}, ${occurredAt})
    `;
				const result = {
					schemaVersion: 1 as const,
					status: "submitted" as const,
					executionId: execution.execution_id,
				};
				await completeIdempotency(
					transaction,
					reservationId,
					result,
					occurredAt,
				);
				await this.#requireCurrentPersonalApiAdmission(transaction, authority);
				return { outcome: "accepted", result };
			}
			const state = await readStopState(
				transaction,
				conversation,
				text(request.command.targetExecutionId),
			);
			const decision = decide(state);
			if (!isStopPlan(decision)) {
				const validated = validateStopNoop(decision, request, state);
				if (validated.outcome === "denied") return validated;
				const occurredAt = new Date();
				const reservationId = await reserveIdempotency(transaction, {
					...scope,
					requestDigest: request.requestDigest,
					occurredAt,
				});
				if (!reservationId) unavailable();
				await completeIdempotency(
					transaction,
					reservationId,
					validated.result,
					occurredAt,
				);
				await this.#requireCurrentPersonalApiAdmission(transaction, authority);
				return validated;
			}
			// External personal Sessions can also receive local desktop turns. The supplier
			// exposes a Session-wide interrupt, with no condition on the original operation.
			if (execution?.personal_runtime_target) return { outcome: "unsupported" };
			const plan = validateStopPlan(decision, request, state);
			const reservationId = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: request.requestDigest,
				occurredAt: plan.outboxIntent.occurredAt,
			});
			if (!reservationId) unavailable();
			const executorDrainRequired = await sessionRequiresExecutorDrain(
				transaction,
				plan.outboxIntent.conversationId,
				plan.outboxIntent.sessionGeneration,
			);
			await transaction`
				insert into platform.conversation_stops
					(execution_id, stop_request_id, status, confirmation_deadline, created_at, updated_at,
					 executor_drain_required)
				values
					(${plan.targetExecution.executionId}, ${plan.stopRequestId}, 'submitted',
					 ${plan.confirmationDeadline}, ${plan.outboxIntent.occurredAt}, ${plan.outboxIntent.occurredAt},
					 ${executorDrainRequired})
			`;
			await transaction`
				insert into platform.outbox_items
					(id, scope_type, scope_id, operation, payload, trace_id, request_id, trace_parent,
					 available_at, created_at, updated_at)
				values
					(${`conversation:stop:${plan.stopRequestId}`}, 'conversation',
					 ${plan.outboxIntent.conversationId}, ${plan.outboxIntent.operation},
					 ${transaction.json({
							schemaVersion: 1,
							conversationId: plan.outboxIntent.conversationId,
							executionId: plan.outboxIntent.executionId,
							sessionGeneration: plan.outboxIntent.sessionGeneration,
							stopRequestId: plan.outboxIntent.stopRequestId,
						} as JsonValue)}, ${plan.outboxIntent.traceId},
					 ${plan.outboxIntent.requestId}, ${plan.outboxIntent.traceParent ?? null}, ${plan.outboxIntent.occurredAt},
					 ${plan.outboxIntent.occurredAt}, ${plan.outboxIntent.occurredAt})
			`;
			await transaction`
				insert into platform.conversation_audit_events
					(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id,
					 request_id, occurred_at)
				values
					(${randomUUID()}, ${plan.auditEvent.conversationId},
					 ${plan.auditEvent.executionId}, ${plan.auditEvent.agentId},
					 ${plan.auditEvent.actorId}, ${plan.auditEvent.action},
					 ${plan.auditEvent.traceId}, ${plan.auditEvent.requestId},
					 ${plan.auditEvent.occurredAt})
			`;
			await completeIdempotency(
				transaction,
				reservationId,
				plan.result,
				plan.outboxIntent.occurredAt,
			);
			await this.#requireCurrentPersonalApiAdmission(transaction, authority);
			return { outcome: "accepted", result: plan.result };
		});
	}

	/**
	 * 撤回排队消息（工程 Spec §12.5）。等待中的 Execution 与认领、到期和撤权一样先锁原 Turn
	 * outbox（其内先锁 Conversation），在同一事务中以 `cancelled`/`WITHDRAWN` 终结并写入
	 * task.status 事件；已离开等待的返回已开始或已结束，不影响执行。
	 */
	async executeWithdrawal(
		request: WithdrawRequest,
		decide: WithdrawDecide,
	): Promise<ConversationWithdrawDecisionV1> {
		return this.#transaction(async (transaction) => {
			const authority = parseAuthority(request.authority);
			await transaction`select id from platform.agents where id = ${authority.agentId} for share`;
			const executionId = text(request.command.targetExecutionId);
			const [initialExecution] = await transaction<
				{ status: string; conversation_id: string }[]
			>`
				select status, conversation_id from platform.conversation_executions
				where execution_id = ${executionId}
			`;
			let originalOutbox: Awaited<ReturnType<typeof lockDispatchOutbox>>;
			if (
				initialExecution?.status === "waiting" &&
				initialExecution.conversation_id === request.command.conversationId
			)
				originalOutbox = await lockDispatchOutbox(
					transaction,
					`conversation:turn:${executionId}`,
				);
			const conversation = await lockConversation(
				transaction,
				text(request.command.conversationId),
			);
			if (!conversation || !matchesBinding(conversation, authority))
				return { outcome: "denied" };
			const scope = {
				scopeType: "conversation",
				scopeId: conversation.conversationId,
				actorId: authority.actorId,
				commandType: "withdraw",
				key: text(request.command.idempotencyKey, 128),
			};
			const existing = await readIdempotency(transaction, scope);
			if (existing) {
				if (existing.request_digest !== request.requestDigest)
					return { outcome: "conflict", reason: "idempotency_conflict" };
				if (existing.status !== "completed") unavailable();
				const result = parseWithdrawCommandResult(existing.result, executionId);
				return { outcome: "replayed", result };
			}
			const execution = await lockDispatchExecution(
				transaction,
				conversation.conversationId,
				executionId,
			);
			const decision = decide({
				conversation,
				target:
					execution && execution.actor_id === authority.actorId
						? {
								executionId: execution.execution_id,
								conversationId: execution.conversation_id,
								actorId: execution.actor_id,
								status: execution.status as ConversationTaskExecutionStatusV1,
								queued: execution.task_wait_order !== null,
							}
						: undefined,
			});
			if (!("result" in decision)) return { outcome: "denied" };
			const result = parseWithdrawCommandResult(decision.result, executionId);
			if (
				decision.idempotency.scopeId !== conversation.conversationId ||
				decision.idempotency.actorId !== authority.actorId ||
				decision.idempotency.commandType !== "withdraw" ||
				decision.idempotency.key !== request.command.idempotencyKey ||
				decision.idempotency.requestDigest !== request.requestDigest
			)
				unavailable();
			const occurredAt = new Date();
			const reservationId = await reserveIdempotency(transaction, {
				...scope,
				requestDigest: request.requestDigest,
				occurredAt,
			});
			if (!reservationId) unavailable();
			if (result.status === "withdrawn") {
				const dispatchConversation = await lockDispatchConversation(
					transaction,
					conversation.conversationId,
				);
				if (
					!originalOutbox ||
					!dispatchConversation ||
					!execution ||
					execution.status !== "waiting"
				)
					unavailable();
				await finishWaitingTask(
					transaction,
					{
						outbox: originalOutbox,
						conversation: dispatchConversation,
						execution,
					},
					"cancelled",
					"WITHDRAWN",
					"platform-api",
				);
				await transaction`
					insert into platform.conversation_audit_events
						(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id, request_id, occurred_at)
					values (${randomUUID()}, ${conversation.conversationId}, ${executionId},
						${authority.agentId}, ${authority.actorId}, 'conversation.message.withdrawn',
						${request.command.traceId}, ${request.command.requestId}, ${occurredAt})
				`;
			}
			await completeIdempotency(transaction, reservationId, result, occurredAt);
			return { outcome: "accepted", result };
		});
	}

	/** Resolve actual request Bearer using the original Store transaction and lock order. */
	async authorizeTaskApi(input: {
		readonly material: string;
		readonly operation: "agent:use" | "agent:read";
		readonly requestId?: string;
		readonly traceId?: string;
		readonly agentId?: string;
		readonly conversationId?: string;
	}): Promise<ConversationExecutionAuthorityV1 | null> {
		return this.#transaction(async (transaction) => {
			if (input.operation !== "agent:use" && input.operation !== "agent:read")
				unavailable();
			// This unlocked lookup supplies only the target binding. No authority escapes it.
			const [target] =
				input.conversationId === undefined
					? []
					: await transaction<
							{
								agent_id: string;
								channel_id: string;
							}[]
						>`select agent_id, channel_id from platform.conversations where id = ${text(input.conversationId)}`;
			if (input.conversationId !== undefined && !target) return null;
			if (
				target &&
				input.agentId !== undefined &&
				target.agent_id !== input.agentId
			)
				return null;
			const agentId = text(input.agentId ?? target?.agent_id);
			const channelId = target?.channel_id ?? "api";

			if (
				channelId === "eval" &&
				input.conversationId &&
				this.#evaluationPolicy
			) {
				const evaluationStore = new PostgresEvaluationDataStoreV1({
					databaseUrl: "postgres://transaction-only",
					transaction,
					directory: this.#userDirectory,
				});
				const request = {
					authentication: {
						kind: "credential" as const,
						material: input.material,
					},
					credentialScope: "eval:run" as const,
					requestId: input.requestId ?? randomUUID(),
					traceId: input.traceId ?? randomUUID(),
				};
				const actor = await evaluationStore.authenticate(request);
				const use = await readCurrentTaskApiUseGrantV1(transaction, {
					principal: actor,
					agentId,
				});
				if (!use || use.revoked) return null;
				const [row] = await transaction<
					{ boundary: unknown; revoked_at: Date | null }[]
				>`select a.boundary,a.revoked_at from platform.task_authorization_records a join platform.conversation_executions e on e.execution_id=a.execution_id where e.conversation_id=${input.conversationId} and e.actor_id=${actor.id} and e.principal_type=${actor.kind} order by e.created_at desc limit 1 for share of a`;
				if (!row) return null;
				const boundary = parseTaskAuthorizationBoundaryV1(row.boundary);
				const authority = {
					schemaVersion: 1 as const,
					actorId: actor.id,
					agentId,
					channelId: "eval",
					authorizationRevision: boundary.agentAuthorizationRevision,
					supportsSupplementaryInstruction: false,
					taskBoundary: boundary,
				};
				if (input.operation === "agent:read") {
					if (row.revoked_at) return null;
					try {
						await requireCurrentEvaluationAdmissionV1(
							transaction,
							authority,
							this.#userDirectory,
							this.#evaluationPolicy,
						);
					} catch (error) {
						if (
							error instanceof EvaluationDataErrorV1 &&
							error.code === "denied"
						)
							return null;
						throw error;
					}
				}
				await evaluationStore.authenticate(request);
				const finalUse = await readCurrentTaskApiUseGrantV1(transaction, {
					principal: actor,
					agentId,
				});
				if (!finalUse || finalUse.revoked) return null;
				return authority;
			}
			if (!["api", "api:user", "api:application"].includes(channelId))
				return null;
			const admission = await resolvePersonalApiTaskAdmissionAuthorityV1(
				transaction,
				{
					material: input.material,
					agentId,
					channelId: channelId as TaskApiChannelV1,
					operation: input.operation,
				},
				this.#userDirectory,
			);
			const [agent] = await transaction<
				{ authorization_revision: string | null }[]
			>`
				select authorization_revision from platform.agents where id = ${agentId} for share
			`;
			if (!agent?.authorization_revision) return null;
			if (input.conversationId !== undefined) {
				const conversation =
					input.operation === "agent:read"
						? await lockConversationForRead(transaction, input.conversationId)
						: await lockConversation(transaction, input.conversationId);
				if (
					!conversation ||
					conversation.agentId !== agentId ||
					conversation.channelId !== channelId ||
					conversation.actorId !== admission.principal.id ||
					conversation.principal?.kind !== admission.principal.kind
				)
					return null;
			}
			const current = await requireCurrentPersonalApiTaskAdmissionV1(
				transaction,
				admission,
				{
					principal: admission.principal,
					actorId: admission.principal.id,
					agentId,
					channelId: admission.channelId,
					operation: input.operation,
				},
				this.#userDirectory,
			);
			return parseAuthority({
				schemaVersion: 1,
				actorId: admission.principal.id,
				agentId,
				channelId,
				authorizationRevision: agent.authorization_revision,
				supportsSupplementaryInstruction: false,
				personalApiAdmissionAuthority: admission,
				taskBoundary: {
					schemaVersion: 1,
					principal: admission.principal,
					agentId,
					channelId,
					identityRevision: current.identityRevision,
					...(current.directorySnapshotBinding
						? { directorySnapshotBinding: current.directorySnapshotBinding }
						: {}),
					agentAuthorizationRevision: agent.authorization_revision,
					accessSources: [
						{ kind: "api-use", useGrantRevision: current.useGrantRevision },
					],
				},
			});
		}).catch((error: unknown) => {
			// Initial and final credential checks share the missing-resource response.
			if (
				input.conversationId !== undefined &&
				error instanceof PersonalApiCredentialErrorV1
			)
				return null;
			throw error;
		});
	}

	async submitTask(
		request: Parameters<
			ConversationTaskAdmissionTransactionPortV1["submitTask"]
		>[0],
		decide: Parameters<
			ConversationTaskAdmissionTransactionPortV1["submitTask"]
		>[1],
	) {
		return this.#candidateTransaction(
			request.authority,
			"execution.submit",
			request.command.conversationId,
		)((transaction) =>
			submitConversationTask(
				transaction,
				request,
				decide,
				this.#userDirectory,
				this.#readRequestedModelDisplayName,
				this.#evaluationPolicy,
				this.#sessionSandboxReserves,
				this.#relayDirectory,
				this.#confirmSavedPersonalRelayKey,
				this.#workspaceCheckpointProfile,
				this.#sdkSessionWriteApprovals,
			),
		);
	}

	async writeTaskApiAudit(plan: TaskApiAuditPlanV1): Promise<void> {
		await this.#transaction((transaction) =>
			writeTaskApiAuditV1(transaction, plan),
		);
	}

	async close(): Promise<void> {
		this.#acceptedKeyClosing = true;
		// Caller abort does not settle SQL reads; join them before closing their pool.
		await Promise.allSettled([...this.#acceptedKeyReads]);
		try {
			// The API drains its listener before closing the Store. Bound native pool
			// teardown even if the server never returns an observation COMMIT response.
			await this.#client?.end({ timeout: 5 });
		} catch {
			unavailable();
		}
	}

	/** Entry and both successful exits use the original transaction and fresh policy clock. */
	async #requireCurrentPersonalApiAdmission(
		transaction: Transaction,
		authority: ConversationExecutionAuthorityV1,
	) {
		if (!["api", "api:user", "api:application"].includes(authority.channelId))
			return;
		if (!authority.personalApiAdmissionAuthority || !authority.taskBoundary)
			unavailable();
		const current = await requireCurrentPersonalApiTaskAdmissionV1(
			transaction,
			authority.personalApiAdmissionAuthority,
			{
				principal: authority.taskBoundary.principal,
				actorId: authority.actorId,
				agentId: authority.agentId,
				channelId: authority.channelId as TaskApiChannelV1,
				operation: "agent:use",
			},
			this.#userDirectory,
		);
		if (!matchesPersonalApiTaskBoundary(current, authority.taskBoundary))
			unavailable();
	}

	/**
	 * #3373：新消息到达时 Conversation 被受理不明的 Execution 占用，把该 Execution 已排定的
	 * 恢复工作项提前到当前时刻（提交唤醒随之通知 Worker）。只在 Execution 仍为 unknown 时生效，
	 * 不改变 Execution、占用或工作项状态。
	 */
	async wakeUnknownExecutionRecovery(input: {
		readonly conversationId: string;
		readonly executionId: string;
	}): Promise<void> {
		const conversationId = text(input.conversationId);
		const executionId = text(input.executionId);
		await this.#transaction(async (transaction) => {
			await transaction`
				update platform.outbox_items
				set available_at = clock_timestamp(), updated_at = clock_timestamp()
				where scope_type = 'conversation' and scope_id = ${conversationId}
					and operation in (
						'conversation.turn.submit.v1',
						'conversation.turn.regenerate.v1',
						'conversation.native-capability.invoke.v1'
					)
					and payload->>'executionId' = ${executionId}
					and status = 'retry_scheduled' and available_at > clock_timestamp()
					and exists (
						select 1 from platform.conversation_executions e
						where e.execution_id = ${executionId}
							and e.conversation_id = ${conversationId}
							and e.status = 'unknown'
					)
			`;
		});
	}

	#candidateTransaction(
		input: unknown,
		operation: string,
		conversationId?: string,
	) {
		return async <T>(
			work: (
				transaction: Transaction,
				candidate?: import("@agent-infra/contracts/runtime").PaseoStdioCandidateIdentityV1,
			) => Promise<T>,
		): Promise<T> => {
			if (!this.#candidateAdmission && !conversationId)
				return this.#transaction(work);
			const authority = parseAuthority(input);
			const session =
				conversationId && this.#candidateAdmission
					? {
							paseoStdioCandidate: await this.#transaction((transaction) =>
								readPaseoStdioSessionBindingV1(
									transaction,
									conversationId,
									authority.agentId,
								),
							),
						}
					: undefined;
			const admission = await this.#candidateAdmission?.({
				agentId: authority.agentId,
				actorId: authority.actorId,
				principalKind: authority.taskBoundary?.principal.kind,
				operation,
				session,
			}).catch(() => unavailable());
			return runCandidateAdmissionTransaction(
				(callback) => this.#transaction(callback),
				admission,
				authority.agentId,
				async (transaction) => {
					const candidate = admission?.paseoStdioCandidate;
					if (conversationId) {
						const original = await readPaseoStdioSessionBindingV1(
							transaction,
							conversationId,
							authority.agentId,
						);
						if (!isDeepStrictEqual(original, candidate)) return unavailable();
					} else if (candidate && operation !== "conversation.create") {
						return unavailable();
					}
					return work(transaction, candidate);
				},
			).catch((error: unknown) => {
				if (
					error instanceof ConversationExecutionError ||
					error instanceof PersonalApiCredentialErrorV1
				)
					throw error;
				return unavailable();
			});
		};
	}

	async #transaction<T>(
		work: (transaction: Transaction) => Promise<T>,
	): Promise<T> {
		let marked = false;
		let stopObserving: (() => void) | undefined;
		try {
			if (this.#existingTransaction)
				return await work(this.#existingTransaction);
			if (!this.#client) return unavailable();
			return (await this.#client.begin(async (transaction) => {
				stopObserving = observeSessionRecoveryTransactionV1(transaction, () => {
					if (marked) return;
					marked = true;
					this.#activeSessionRecoveryWrites++;
				});
				await transaction`select set_config('lock_timeout', '5s', true)`;
				return work(transaction);
			})) as T;
		} catch (error) {
			if (
				error instanceof ConversationExecutionError ||
				error instanceof PersonalApiCredentialErrorV1
			)
				throw error;
			if (error instanceof postgres.PostgresError && error.code === "55P03")
				throw new ConversationExecutionError("unavailable", "55P03");
			return unavailable();
		} finally {
			stopObserving?.();
			if (marked) this.#activeSessionRecoveryWrites--;
		}
	}
}
