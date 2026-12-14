import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	validateAgentWorkloadDesiredV1,
	validatePlatformSecretRecordV1,
} from "@agent-infra/contracts/workload";
import {
	consumesMaintenanceViewV1,
	maintenanceConsumerDigestsV1,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import {
	type AgentManagementStateV1,
	openCodeCompanionResourceProfileRefV1,
	parseWorkloadCapabilitiesV1,
	parseWorkloadExecutionCapacityV1,
	parseWorkloadSecretRecoveriesV1,
	type WorkloadReconciliationFailureV1,
	type WorkloadReconciliationInputV1,
	type WorkloadReconciliationStateV1,
	type WorkloadReconciliationStorePortV1,
	type WorkloadSecretBindingV1,
	type WorkloadVersionV1,
	workloadManagementObservationV1,
} from "@agent-infra/platform-core";
import { PgDialect } from "drizzle-orm/pg-core";
import {
	PostgresJsSession,
	PostgresJsTransaction,
} from "drizzle-orm/postgres-js";
// 审批后的 Workload 与会话路径显式接收 V3（默认 Relay Key、无模型凭证）配置。
import { decodeVersionedAgentConfigurationRecord as decodeAgentConfigurationRecord } from "./agent-configuration-record.js";
import {
	persistAcceptedAgentManagement,
	readAgentManagementState,
} from "./agent-management.js";
import { platformDatabaseUrlFromEnvironment } from "./migrate.js";
import postgres from "./observed-postgres.js";
import { PostgresSecretActivationStoreV1 } from "./secret-activation.js";
import { persistSessionSandboxUpgradeIntents } from "./session-sandbox-upgrade.js";

const defaultWorkloadLeaseMs = 300_000;

/** A maintenance view can be attached only to the Agent's admitted native consumer. */
export function supportsMaintenanceConsumerV1(
	state: unknown,
	agentId: string,
	images: string,
): boolean {
	try {
		const decoded = decodePersistedWorkloadStateV1(state, agentId);
		const verified = decoded && !decoded.legacy ? decoded.state.verified : null;
		if (
			!verified ||
			verified.configuration.source.kind !== "standard" ||
			!maintenanceConsumerDigestsV1(images).has(
				verified.configuration.source.imageDigest,
			) ||
			validateAgentWorkloadDesiredV1(verified.deployment).imageDigest !==
				verified.configuration.source.imageDigest
		)
			return false;
		const binding = validateRuntimeModelProjectionV4(
			verified.modelProjection,
			verified.configuration,
		).standardTemplateBinding;
		return consumesMaintenanceViewV1(binding);
	} catch {
		// An unverified or legacy projection cannot authorize a deployment volume.
		return false;
	}
}

/** The Agent control deployment keeps its original profile. Only a Session uses the
 * companion layout approved for this exact image and verified model configuration. */
export function verifiedSessionDeploymentV1(
	verified: WorkloadVersionV1 | null | undefined,
) {
	const deployment = validateAgentWorkloadDesiredV1(verified?.deployment);
	const capacity = verified?.executionCapacity;
	if (
		!verified ||
		!capacity ||
		capacity.resourceProfileRef !==
			openCodeCompanionResourceProfileRefV1(deployment.resourceProfileRef)
	)
		return deployment;
	const source = verified.configuration.source;
	const projection = validateRuntimeModelProjectionV4(
		verified.modelProjection,
		verified.configuration,
	);
	const binding = projection.standardTemplateBinding;
	if (
		capacity.imageDigest !== deployment.imageDigest ||
		source.kind !== "standard" ||
		source.templateId !== "opencode" ||
		source.imageDigest !== deployment.imageDigest ||
		binding.templateId !== source.templateId ||
		binding.imageDigest !== deployment.imageDigest ||
		binding.driver !== "acp" ||
		binding.transport !== "paseo-sdk-pod"
	)
		throw new TypeError("Invalid OpenCode Session capacity binding");
	return { ...deployment, resourceProfileRef: capacity.resourceProfileRef };
}

function parsePersistedWorkloadReconciliationFailureV1(
	input: unknown,
): WorkloadReconciliationFailureV1 {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error();
	const value = input as Record<string, unknown>;
	const reasons = [
		"kubernetes_unauthorized",
		"kubernetes_forbidden",
		"kubernetes_not_found",
		"kubernetes_conflict",
		"kubernetes_invalid",
		"kubernetes_throttled",
		"kubernetes_server_error",
		"kubernetes_unreachable",
		"kubernetes_policy",
		"preflight_rejected",
		"capabilities_unavailable",
		"configuration_mismatch",
		"unexpected_error",
	];
	if (
		Object.keys(value).some(
			(key) =>
				![
					"schemaVersion",
					"reason",
					"attempts",
					"status",
					"kind",
					"verb",
				].includes(key),
		) ||
		value.schemaVersion !== 1 ||
		typeof value.reason !== "string" ||
		!reasons.includes(value.reason) ||
		!Number.isSafeInteger(value.attempts) ||
		(value.attempts as number) < 1 ||
		(Object.hasOwn(value, "status") &&
			(!Number.isSafeInteger(value.status) ||
				(value.status as number) < 100 ||
				(value.status as number) > 599)) ||
		(Object.hasOwn(value, "kind") &&
			(typeof value.kind !== "string" ||
				!/^[A-Za-z][A-Za-z0-9.-]{0,63}$/.test(value.kind))) ||
		(Object.hasOwn(value, "verb") &&
			(typeof value.verb !== "string" ||
				!/^[a-z][a-z-]{0,31}$/.test(value.verb)))
	)
		throw new Error();
	return {
		schemaVersion: 1,
		reason: value.reason as WorkloadReconciliationFailureV1["reason"],
		attempts: value.attempts as number,
		...(Object.hasOwn(value, "status")
			? { status: value.status as number }
			: {}),
		...(Object.hasOwn(value, "kind") ? { kind: value.kind as string } : {}),
		...(Object.hasOwn(value, "verb") ? { verb: value.verb as string } : {}),
	};
}

type LegacyWorkloadReconciliationStateV1 = Omit<
	WorkloadReconciliationStateV1,
	"fence"
>;

function persistedWorkloadVersion(input: unknown, agentId: string) {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error();
	const value = input as Record<string, unknown>;
	const keys = Object.keys(value);
	if (
		!Object.hasOwn(value, "configuration") ||
		!Object.hasOwn(value, "deployment") ||
		keys.some(
			(key) =>
				![
					"configuration",
					"deployment",
					"modelProjection",
					"executionCapacity",
					"secretRecoveries",
					"persistentVolumeUid",
				].includes(key),
		)
	)
		throw new Error();
	const configuration = decodeAgentConfigurationRecord(value.configuration);
	if (configuration.agentId !== agentId) throw new Error();
	const persistentVolumeUid = value.persistentVolumeUid;
	if (
		Object.hasOwn(value, "persistentVolumeUid") &&
		(typeof persistentVolumeUid !== "string" ||
			!/^[a-zA-Z0-9_.:-]{1,128}$/u.test(persistentVolumeUid))
	)
		throw new Error("Invalid persisted Workload PVC UID");
	return {
		configuration,
		deployment: value.deployment,
		...(typeof persistentVolumeUid === "string" ? { persistentVolumeUid } : {}),
		...(Object.hasOwn(value, "secretRecoveries")
			? {
					secretRecoveries: parseWorkloadSecretRecoveriesV1(
						value.secretRecoveries,
						agentId,
					),
				}
			: {}),
		...(Object.hasOwn(value, "executionCapacity")
			? {
					executionCapacity: parseWorkloadExecutionCapacityV1(
						value.executionCapacity,
					),
				}
			: {}),
		...(Object.hasOwn(value, "modelProjection")
			? { modelProjection: value.modelProjection }
			: {}),
	};
}

export function decodePersistedWorkloadStateV1(
	input: unknown,
	agentId: string,
):
	| { readonly state: WorkloadReconciliationStateV1; readonly legacy: false }
	| {
			readonly state: LegacyWorkloadReconciliationStateV1;
			readonly legacy: true;
	  }
	| null {
	if (input === null || input === undefined) return null;
	if (typeof input !== "object" || Array.isArray(input)) throw new Error();
	const value = input as Record<string, unknown>;
	const required = [
		"schemaVersion",
		"agentId",
		"sourceConfigurationRevision",
		"sourceLifecycleRevision",
		"revision",
		"phase",
		"candidate",
		"verified",
		"verifiedRevision",
		"identity",
		"rollback",
		"failureCode",
		"attempts",
	];
	const optional = [
		"fence",
		"cleanupInterrupted",
		"restartWorkspaceAdoption",
		"capabilities",
		"lastFailure",
	];
	if (
		required.some((key) => !Object.hasOwn(value, key)) ||
		Object.keys(value).some(
			(key) => !required.includes(key) && !optional.includes(key),
		)
	)
		throw new Error();
	if (
		![
			"preflight",
			"closing",
			"applying",
			"observing",
			"activating",
			"promoting",
			"ready",
			"rejected",
			"stopped",
			"cleaning",
			"failed",
		].includes(String(value.phase)) ||
		typeof value.rollback !== "boolean" ||
		![null, "reconciliation_failed", "health_check_failed"].includes(
			value.failureCode as never,
		) ||
		!Number.isSafeInteger(value.sourceConfigurationRevision) ||
		(value.sourceConfigurationRevision as number) < 1 ||
		!Number.isSafeInteger(value.sourceLifecycleRevision) ||
		(value.sourceLifecycleRevision as number) < 0 ||
		!Number.isSafeInteger(value.attempts) ||
		(value.attempts as number) < 0 ||
		(value.verifiedRevision !== null &&
			(!Number.isSafeInteger(value.verifiedRevision) ||
				(value.verifiedRevision as number) < 1))
	)
		throw new Error();
	if (value.identity !== null) {
		const identity = value.identity as Record<string, unknown>;
		if (
			!identity ||
			typeof identity !== "object" ||
			Array.isArray(identity) ||
			Object.keys(identity).length !== 2 ||
			typeof identity.uid !== "string" ||
			identity.uid.length === 0 ||
			!Number.isSafeInteger(identity.generation) ||
			(identity.generation as number) < 1
		)
			throw new Error();
	}
	const capabilities = Object.hasOwn(value, "capabilities")
		? parseWorkloadCapabilitiesV1(value.capabilities)
		: undefined;
	const lastFailure = Object.hasOwn(value, "lastFailure")
		? parsePersistedWorkloadReconciliationFailureV1(value.lastFailure)
		: undefined;
	const normalized = {
		...value,
		...(capabilities ? { capabilities } : {}),
		...(lastFailure ? { lastFailure } : {}),
		candidate: persistedWorkloadVersion(value.candidate, agentId),
		verified:
			value.verified === null
				? null
				: persistedWorkloadVersion(value.verified, agentId),
	};
	for (const version of [normalized.candidate, normalized.verified]) {
		if (!version?.secretRecoveries) continue;
		const deployment = validateAgentWorkloadDesiredV1(version.deployment);
		if (
			deployment.agentId !== agentId ||
			deployment.configRevision !== version.configuration.revision ||
			version.secretRecoveries.some(
				(recovery) =>
					recovery.workloadRevision > (value.revision as number) ||
					!Number.isSafeInteger(value.fence) ||
					recovery.fence > (value.fence as number) ||
					recovery.sourceReference.configRevision >
						version.configuration.revision ||
					!deployment.secretRefs.some((reference) =>
						isDeepStrictEqual(reference, recovery.reference),
					),
			)
		)
			throw new Error("Invalid persisted Workload recovery binding");
	}
	if ((normalized.verified === null) !== (value.verifiedRevision === null))
		throw new Error();
	if (
		value.schemaVersion !== 1 ||
		value.agentId !== agentId ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 1 ||
		(Object.hasOwn(value, "cleanupInterrupted") &&
			value.cleanupInterrupted !== true) ||
		(Object.hasOwn(value, "restartWorkspaceAdoption") &&
			value.restartWorkspaceAdoption !== true)
	)
		throw new Error();
	if (!Object.hasOwn(value, "fence"))
		return {
			state: normalized as unknown as LegacyWorkloadReconciliationStateV1,
			legacy: true,
		};
	if (!Number.isSafeInteger(value.fence) || (value.fence as number) < 1)
		throw new Error();
	return {
		state: normalized as unknown as WorkloadReconciliationStateV1,
		legacy: false,
	};
}

function legacyTakeoverFence(
	managementFence: number,
	workloadRevision: number,
) {
	const current = Math.max(managementFence, workloadRevision);
	if (
		!Number.isSafeInteger(managementFence) ||
		managementFence < 0 ||
		!Number.isSafeInteger(workloadRevision) ||
		workloadRevision < 1 ||
		current === Number.MAX_SAFE_INTEGER
	)
		throw new Error();
	return current + 1;
}

function secretReferenceKey(input: {
	readonly name: string;
	readonly secretId: string;
	readonly secretVersion: number;
}) {
	return `${input.name}\0${input.secretId}\0${input.secretVersion}`;
}

function expectedSecretReferences(
	configuration: {
		readonly secrets: readonly {
			readonly name: string;
			readonly secretId: string;
			readonly version: number;
			readonly isSet: boolean;
		}[];
		readonly modelConfiguration: {
			readonly options: readonly {
				readonly optionId: string;
				readonly credential?: {
					readonly secretId: string;
					readonly version: number;
					readonly isSet: boolean;
				};
			}[];
		} | null;
	},
	includeModelCredentials: boolean,
) {
	const references = [
		...configuration.secrets
			.filter(({ isSet }) => isSet)
			.map(({ name, secretId, version }) => ({
				name,
				secretId,
				secretVersion: version,
			})),
		...(includeModelCredentials
			? (configuration.modelConfiguration?.options.flatMap(
					({ optionId, credential }) =>
						credential?.isSet
							? [
									{
										name: `model:${optionId}`,
										secretId: credential.secretId,
										secretVersion: credential.version,
									},
								]
							: [],
				) ?? [])
			: []),
	];
	if (
		references.length > 160 ||
		new Set(references.map(secretReferenceKey)).size !== references.length
	)
		throw new Error();
	return references;
}

function resolveSecretBindings(
	records: readonly ReturnType<typeof validatePlatformSecretRecordV1>[],
	configuration: {
		readonly revision: number;
		readonly secrets: readonly {
			readonly name: string;
			readonly secretId: string;
			readonly version: number;
			readonly isSet: boolean;
		}[];
		readonly modelConfiguration: {
			readonly options: readonly {
				readonly optionId: string;
				readonly credential?: {
					readonly secretId: string;
					readonly version: number;
					readonly isSet: boolean;
				};
			}[];
		} | null;
	},
	ownerIds: readonly string[],
	retiredWrappingKeys: ReadonlySet<string>,
	includeModelCredentials: boolean,
): readonly WorkloadSecretBindingV1[] {
	const references = expectedSecretReferences(
		configuration,
		includeModelCredentials,
	);
	return references.map((reference) => {
		const matches = records.filter(
			(record) =>
				record.secretId === reference.secretId &&
				record.secretVersion === reference.secretVersion,
		);
		if (matches.length !== 1) throw new Error();
		const record = matches[0];
		if (
			!record ||
			record.name !== reference.name ||
			record.ownerType !== "agent-owner" ||
			!ownerIds.includes(record.ownerId) ||
			retiredWrappingKeys.has(record.crypto.wrappingKeyVersion) ||
			record.configRevision > configuration.revision
		)
			throw new Error();
		if (record.configRevision < configuration.revision) {
			if (record.lifecycleState !== "active") throw new Error();
			return { materialization: "active-origin", record } as const;
		}
		return { materialization: "current", record } as const;
	});
}

interface ClaimedWorkloadTaskV1 {
	readonly id: string;
	readonly trace_id: string;
	readonly request_id: string | null;
	readonly operation: string;
	readonly payload: Record<string, unknown>;
	readonly delivery_fence: string;
}

interface PersistedWorkloadRowV1 {
	readonly revision: string;
	readonly state: unknown;
	readonly certificate_reconciliation: unknown;
	readonly attempted_deployment_binding: string | null;
	readonly updated_at: string;
}

// Keep the state JSON readable by deployed V1 readers. A legacy writer
// changes updated_at without touching this column, invalidating its receipt.
const currentCertificateReconciliationV1 = `
	case when certificate_reconciliation->'updatedAt' = to_jsonb(extract(epoch from updated_at))
		then certificate_reconciliation->'data' else null end
`;

const currentAttemptedDeploymentBindingV1 = `
	case when attempted_deployment_binding->'updatedAt' = to_jsonb(extract(epoch from updated_at))
		then attempted_deployment_binding->>'fingerprint' else null end
`;

function withCertificateReconciliationV1(
	state: WorkloadReconciliationStateV1,
	input: unknown,
): WorkloadReconciliationStateV1 {
	if (input === null || input === undefined) return state;
	if (typeof input !== "object" || Array.isArray(input))
		throw new Error("Invalid Certificate reconciliation");
	const value = input as Record<string, unknown>;
	if (
		Object.keys(value).some(
			(key) =>
				!["certificateWait", "retainedFailure", "preservedCleaning"].includes(
					key,
				),
		) ||
		Object.hasOwn(value, "certificateWait") ===
			Object.hasOwn(value, "retainedFailure")
	)
		throw new Error("Invalid Certificate reconciliation");
	const preservedCleaning = value.preservedCleaning;
	if (
		Object.hasOwn(value, "preservedCleaning") &&
		(!Object.hasOwn(value, "retainedFailure") ||
			state.phase !== "closing" ||
			(preservedCleaning !== "cleaning" && preservedCleaning !== "interrupted"))
	)
		throw new Error("Invalid persisted retained Workload cleanup");

	if (Object.hasOwn(value, "certificateWait")) {
		const wait = value.certificateWait as Record<string, unknown>;
		if (
			!wait ||
			typeof wait !== "object" ||
			Array.isArray(wait) ||
			Object.keys(wait).some(
				(key) => key !== "attempts" && key !== "resumeRejected",
			) ||
			!Number.isSafeInteger(wait.attempts) ||
			(wait.attempts as number) < 1 ||
			(wait.attempts as number) > 5 ||
			state.phase !== "observing" ||
			(Object.hasOwn(wait, "resumeRejected") &&
				(wait.resumeRejected !== true || state.verifiedRevision === null))
		)
			throw new Error("Invalid persisted Certificate wait");
	}
	if (Object.hasOwn(value, "retainedFailure")) {
		const retained = value.retainedFailure as Record<string, unknown>;
		if (
			!retained ||
			typeof retained !== "object" ||
			Array.isArray(retained) ||
			Object.keys(retained).some(
				(key) => key !== "certificate" && key !== "rollbackRouteRejected",
			) ||
			Object.keys(retained).length === 0 ||
			state.verified === null ||
			!["closing", "cleaning", "failed"].includes(String(state.phase)) ||
			(Object.hasOwn(retained, "certificate") &&
				(typeof retained.certificate !== "string" ||
					![
						"certificate-failed",
						"certificate-timeout",
						"certificate-invalid",
					].includes(retained.certificate))) ||
			(Object.hasOwn(retained, "rollbackRouteRejected") &&
				retained.rollbackRouteRejected !== true)
		)
			throw new Error("Invalid persisted retained Workload failure");
	}

	return {
		...state,
		...(preservedCleaning ? { phase: "cleaning" as const } : {}),
		...(preservedCleaning === "interrupted"
			? { cleanupInterrupted: true as const }
			: {}),
		...(value.certificateWait
			? {
					certificateWait: value.certificateWait as NonNullable<
						WorkloadReconciliationStateV1["certificateWait"]
					>,
				}
			: {}),
		...(value.retainedFailure
			? {
					retainedFailure: value.retainedFailure as NonNullable<
						WorkloadReconciliationStateV1["retainedFailure"]
					>,
				}
			: {}),
	};
}

interface PreparedWorkloadStepV1 {
	readonly agentId: string;
	readonly management: AgentManagementStateV1;
	readonly configuration: ReturnType<typeof decodeAgentConfigurationRecord>;
	readonly persisted: PersistedWorkloadRowV1 | null;
	readonly state: WorkloadReconciliationStateV1 | null;
	readonly task: ClaimedWorkloadTaskV1 | undefined;
	readonly bindings: readonly WorkloadSecretBindingV1[];
}

/** Session advisory lock namespace that admits one Workload step per Agent. */
const workloadStepLockNamespace = "agent-infra:workload-reconciliation:";
/** Agent writers hold the row briefly; a slower write-back retries later. */
const workloadWriteBackLockTimeout = "5s";
/** Bound how many in-flight Agents one poll skips before reporting idle. */
const maximumBusyWorkloadSelections = 8;
/** Give due monitors a turn even while lifecycle work remains due. */
const maximumLifecycleSelections = 4;

function workloadMadeProgress(
	previous: WorkloadReconciliationStateV1 | null,
	next: WorkloadReconciliationStateV1,
): boolean {
	// Attempt counts and refreshed observations alone must not create a hot loop.
	return (
		next.attempts === 0 &&
		(previous === null ||
			next.phase !== previous.phase ||
			next.revision !== previous.revision ||
			next.fence !== previous.fence ||
			next.sourceConfigurationRevision !==
				previous.sourceConfigurationRevision ||
			next.sourceLifecycleRevision !== previous.sourceLifecycleRevision ||
			!isDeepStrictEqual(next.identity, previous.identity) ||
			!isDeepStrictEqual(next.candidate, previous.candidate))
	);
}

function applicationSubmissionPayloadMatches(
	payload: Record<string, unknown>,
	management: AgentManagementStateV1,
	configurationRevision: number,
): boolean {
	return (
		Object.keys(payload).length === 4 &&
		payload.schemaVersion === 1 &&
		payload.applicationId === management.applicationId &&
		payload.agentId === management.agentId &&
		payload.configurationRevision === configurationRevision
	);
}

function transactionDatabase(sql: postgres.TransactionSql) {
	const dialect = new PgDialect();
	// Drizzle's session uses the transaction's query API; its public
	// generic incorrectly requires pool-only methods as well.
	return new PostgresJsTransaction(
		dialect,
		new PostgresJsSession(
			sql as postgres.Sql & postgres.TransactionSql,
			dialect,
			undefined,
		),
		undefined,
	);
}

/** 清理与路由关闭的重试间隔上限。 */
const durableRetryDelayCapMsV1 = 60_000;

/**
 * 下一次调谐的重试间隔。清理（cleaning）与路由关闭（closing）在重试预算耗尽后仍会
 * 持久重试，失败原因（如 Kubernetes 权限不足）不会自己消失，所以不能一直按固定间隔去打
 * apiserver：连续失败 5 次之后按 2、4、8、16、32 秒退避，上限 60 秒（与 #2456 一致）。
 * 其余阶段的 attempts 表示等待就绪或有限的重试预算，保持固定间隔，避免拖慢就绪检测。
 */
export function workloadRetryDelayMsV1(
	next: Pick<
		WorkloadReconciliationStateV1,
		"phase" | "attempts" | "certificateWait"
	>,
	baseDelayMs: number,
): number {
	if (next.phase === "observing" && next.certificateWait)
		return Math.max(
			baseDelayMs,
			Math.min(
				durableRetryDelayCapMsV1,
				5_000 * 2 ** Math.min(next.certificateWait.attempts - 1, 4),
			),
		);
	if (
		(next.phase !== "cleaning" && next.phase !== "closing") ||
		next.attempts <= 5 ||
		baseDelayMs <= 0
	)
		return baseDelayMs;
	return Math.max(
		baseDelayMs,
		Math.min(
			durableRetryDelayCapMsV1,
			baseDelayMs * 2 ** Math.min(next.attempts - 5, 16),
		),
	);
}

export function openPostgresWorkloadReconciliationStoreV1(options: {
	readonly databaseUrl: string;
	/** Fixed Worker lanes; omitted selection retains mixed scheduling. */
	readonly selection?: "lifecycle" | "monitor";
	readonly runtimeModelVersion?: 4;
	readonly retryDelayMs?: number;
	readonly monitorDelayMs?: number;
	readonly workloadLeaseMs?: number;
	/** Defaults to 30 minutes; `null` disables automatic idle reclaim. */
	readonly idleSandboxReclaimAfterMs?: number | null;
	readonly sessionComputeCompatible?: (
		retained: string,
		verified: string,
	) => boolean;
}): WorkloadReconciliationStorePortV1 & { close(): Promise<void> } {
	if (
		options.selection !== undefined &&
		options.selection !== "lifecycle" &&
		options.selection !== "monitor"
	)
		throw new TypeError("Invalid Workload selection");
	const activeSelection =
		options.selection === undefined ? null : options.selection === "lifecycle";
	if (
		options.runtimeModelVersion !== undefined &&
		options.runtimeModelVersion !== 4
	)
		throw new TypeError("Invalid Workload runtime model version");
	const databaseUrl = platformDatabaseUrlFromEnvironment({
		PLATFORM_DATABASE_URL: options.databaseUrl,
	});
	// Short read, Secret activation, audit and write-back transactions.
	const client = postgres(databaseUrl, { max: 2 });
	// A dedicated, non-recycled session holds the per-Agent step locks. If it
	// ends, PostgreSQL releases the locks and another Worker may take over.
	const lockClient = postgres(databaseUrl, { max: 1, max_lifetime: null });
	// Session advisory locks are re-entrant, so this poller also tracks its own.
	const inFlight = new Set<string>();
	const retryDelayMs = options.retryDelayMs ?? 1000;
	const monitorDelayMs = options.monitorDelayMs ?? 30_000;
	const workloadLeaseMs = options.workloadLeaseMs ?? defaultWorkloadLeaseMs;
	const idleSandboxReclaimAfterMs =
		options.idleSandboxReclaimAfterMs === null
			? undefined
			: (options.idleSandboxReclaimAfterMs ?? 30 * 60 * 1000);
	if (
		![retryDelayMs, monitorDelayMs].every(
			(n) => Number.isSafeInteger(n) && n >= 0 && n <= 300_000,
		) ||
		!Number.isSafeInteger(workloadLeaseMs) ||
		workloadLeaseMs < 1 ||
		workloadLeaseMs > 300_000 ||
		(idleSandboxReclaimAfterMs !== undefined &&
			(!Number.isSafeInteger(idleSandboxReclaimAfterMs) ||
				idleSandboxReclaimAfterMs < 1 ||
				idleSandboxReclaimAfterMs > 30 * 24 * 60 * 60 * 1000))
	)
		throw new TypeError("Invalid Workload poll interval");
	// Fairness is local to this live poller; restart begins a new rotation.
	let lastLifecycleAgentId: string | null = null;
	let lastMonitorAgentId: string | null = null;
	let lifecycleSelections = 0;

	/**
	 * Short Agent-locked read: select a due Agent, take its step lock, read the
	 * authoritative inputs and claim the wake-up task. Nothing here waits on
	 * Kubernetes, so the Agent row lock is held only for these statements.
	 */
	async function prepare(
		workerId: string,
		excluded: readonly string[],
		onLocked: (key: string, agentId: string) => void,
	): Promise<
		| null
		| { readonly busy: string }
		| { readonly prepared: PreparedWorkloadStepV1 }
	> {
		return client.begin(async (sql) => {
			// The same Agent row is locked by management, configuration and
			// Secret activation. SKIP LOCKED lets other Workers progress.
			// Workload 只消费 Runtime 输入：调谐读取当前配置修订行指向的 Runtime 修订，
			// 只改渠道等非 Runtime 输入的配置修订不产生新的调谐意图（ADR-0028）。
			const [agent] = await sql<
				{ id: string; runtime_revision: string; active: boolean }[]
			>`
				select a.id, coalesce((select cr.runtime_revision from platform.agent_configuration_revisions cr
					where cr.agent_id = a.id and cr.revision = a.current_configuration_revision
				), a.current_configuration_revision)::text as runtime_revision, schedule.active from platform.agents a
				join platform.agent_applications ap on ap.agent_id = a.id
				left join platform.workload_reconciliations w on w.agent_id = a.id
				cross join lateral (
					select exists (select 1 from platform.outbox_items o where o.scope_type = 'agent'
						and o.scope_id = a.id
						and o.operation in ('agent.application.submitted.v1', 'agent.workload.reconcile.v1', 'agent.configuration.revised.v1')
						and ((o.status in ('pending', 'retry_scheduled') and o.available_at <= clock_timestamp())
							or (o.status = 'processing' and o.lease_expires_at <= clock_timestamp()))) as has_intent
				) wakeup
				cross join lateral (
					select w.agent_id is null or wakeup.has_intent
						or coalesce(w.state->>'phase', '') not in ('ready', 'rejected', 'stopped', 'failed') as active
				) schedule
				where (ap.approval_revision is not null or ap.creation_channel = 'api')
				and a.id <> all(${sql.array(excluded as string[])}::text[])
				and (${activeSelection}::boolean is null or schedule.active = ${activeSelection}::boolean)
				and (
					(w.agent_id is null and ap.status <> 'creation_failed')
					or (
					case when w.certificate_reconciliation->'updatedAt' = to_jsonb(extract(epoch from w.updated_at))
						then coalesce(to_timestamp((w.certificate_reconciliation->>'dueAt')::double precision), 'infinity'::timestamptz)
						else w.next_attempt_at end
				) <= clock_timestamp()
					or wakeup.has_intent
				) order by
					case when schedule.active = ${lifecycleSelections < maximumLifecycleSelections} then 0 else 1 end,
					case when schedule.active then
						case when ${lastLifecycleAgentId}::text is null or a.id > ${lastLifecycleAgentId} then 0 else 1 end
					else
						case when ${lastMonitorAgentId}::text is null or a.id > ${lastMonitorAgentId} then 0 else 1 end
					end,
					a.id
				limit 1 for update of a skip locked
			`;
			if (!agent) return null;
			// Selection advances even when decoding or persistence rolls back,
			// so a malformed Agent cannot starve the rest of this poller.
			if (agent.active) {
				lastLifecycleAgentId = agent.id;
				lifecycleSelections = Math.min(
					lifecycleSelections + 1,
					maximumLifecycleSelections,
				);
			} else {
				lastMonitorAgentId = agent.id;
				lifecycleSelections = 0;
			}
			if (inFlight.has(agent.id)) return { busy: agent.id };
			const key = `${workloadStepLockNamespace}${agent.id}`;
			const [lock] = await lockClient<
				{ acquired: boolean }[]
			>`select pg_try_advisory_lock(hashtextextended(${key}, 0)) as acquired`;
			// Another Worker is running this Agent's step outside any transaction.
			if (!lock?.acquired) return { busy: agent.id };
			inFlight.add(agent.id);
			onLocked(key, agent.id);
			const database = transactionDatabase(sql);
			let management = await readAgentManagementState(database, agent.id);
			if (!management) throw new Error();
			const [configurationRow] = await sql<
				{ configuration: unknown }[]
			>`select configuration from platform.agent_configuration_revisions where agent_id = ${agent.id} and revision = ${agent.runtime_revision}`;
			const configuration = decodeAgentConfigurationRecord(
				configurationRow?.configuration,
			);
			if (
				configuration.agentId !== agent.id ||
				configuration.revision !== Number(agent.runtime_revision)
			)
				throw new Error();
			const [persistedRow] = await sql<
				PersistedWorkloadRowV1[]
			>`select revision::text, state, updated_at::text,
				${sql.unsafe(currentCertificateReconciliationV1)} as certificate_reconciliation,
				${sql.unsafe(currentAttemptedDeploymentBindingV1)} as attempted_deployment_binding
				from platform.workload_reconciliations where agent_id = ${agent.id}`;
			let persisted = persistedRow ?? null;
			const decodedState = decodePersistedWorkloadStateV1(
				persisted?.state,
				agent.id,
			);
			if (decodedState) {
				const versions = [
					decodedState.state.candidate,
					...(decodedState.state.verified ? [decodedState.state.verified] : []),
				];
				const revisions = [
					...new Set(versions.map((version) => version.configuration.revision)),
				];
				const rows = await sql<
					{ configuration: unknown }[]
				>`select configuration from platform.agent_configuration_revisions where agent_id = ${agent.id} and revision = any(${sql.array(revisions)}::bigint[])`;
				const historical = rows.map((row) =>
					decodeAgentConfigurationRecord(row.configuration),
				);
				if (
					versions.some(
						(version) =>
							!historical.some(
								(record) =>
									record.agentId === agent.id &&
									record.revision === version.configuration.revision &&
									isDeepStrictEqual(record, version.configuration),
							),
					)
				)
					throw new Error();
			}
			let state: WorkloadReconciliationStateV1 | null = null;
			if (decodedState?.legacy) {
				// Legacy rows used the local Workload revision as the Kubernetes
				// fence. Advance management authority under the same Agent lock
				// before exposing a normalized state to the reconciler.
				const fence = legacyTakeoverFence(
					management.fence,
					decodedState.state.revision,
				);
				const [updated] = await sql<{ id: string }[]>`
					update platform.agent_applications set fence = ${fence}
					where id = ${management.applicationId}
						and agent_id = ${agent.id}
						and management_revision = ${management.revision}
						and workload_revision = ${management.workloadRevision}
						and fence = ${management.fence}
					returning id
				`;
				if (!updated) throw new Error();
				state = { ...decodedState.state, fence };
				// Commit both fences together before any Kubernetes operation uses
				// the new epoch, independent of the step that follows.
				const [normalized] = await sql<PersistedWorkloadRowV1[]>`
					update platform.workload_reconciliations
					set state = ${sql.json(state as unknown as postgres.JSONValue)}, updated_at = clock_timestamp()
					where agent_id = ${agent.id} and revision = ${persisted?.revision ?? null}
						and state = ${sql.json(persisted?.state as postgres.JSONValue)}
					returning revision::text, state, updated_at::text,
						null as certificate_reconciliation, null as attempted_deployment_binding
				`;
				if (!normalized) throw new Error();
				persisted = normalized;
				// Re-read so the write-back compares the exact committed snapshot.
				management = await readAgentManagementState(database, agent.id);
				if (management?.fence !== fence) throw new Error();
			} else if (decodedState) {
				state = withCertificateReconciliationV1(
					decodedState.state,
					persisted?.certificate_reconciliation,
				);
				const fingerprint = persisted?.attempted_deployment_binding;
				if (fingerprint !== null && fingerprint !== undefined) {
					if (!/^[a-f0-9]{64}$/u.test(fingerprint))
						throw new Error("Invalid attempted Workload deployment binding");
					state = { ...state, attemptedDeploymentBinding: fingerprint };
				}
				if (state.fence > management.fence) throw new Error();
			}
			const [candidate] = await sql<{ id: string; delivery_fence: string }[]>`
				select id, operation, payload, delivery_fence::text from platform.outbox_items where scope_type = 'agent'
				and scope_id = ${agent.id}
				and operation in ('agent.application.submitted.v1', 'agent.workload.reconcile.v1', 'agent.configuration.revised.v1')
				and ((status in ('pending', 'retry_scheduled') and available_at <= clock_timestamp())
					or (status = 'processing' and lease_expires_at <= clock_timestamp()))
				order by created_at, id limit 1 for update
			`;
			let task: ClaimedWorkloadTaskV1 | undefined;
			if (candidate) {
				const [claimed] = await sql<ClaimedWorkloadTaskV1[]>`
					with decision_time as materialized (
						select clock_timestamp() as decision_at
					)
					update platform.outbox_items
					set status = 'processing', attempt_count = attempt_count + 1,
						lease_owner = ${workerId}, lease_expires_at = decision_time.decision_at +
							${workloadLeaseMs} * interval '1 millisecond',
						delivery_fence = delivery_fence + 1, updated_at = decision_time.decision_at
					from decision_time
					where id = ${candidate.id} and delivery_fence = ${candidate.delivery_fence}
						and ((status in ('pending', 'retry_scheduled') and available_at <= decision_time.decision_at)
							or (status = 'processing' and lease_expires_at <= decision_time.decision_at))
					returning id, trace_id, request_id, operation, payload, delivery_fence::text
				`;
				if (!claimed) throw new Error();
				task = claimed;
			}
			let secretConfiguration = configuration;
			if (
				state?.phase === "activating" &&
				state.candidate.configuration.revision !== configuration.revision
			) {
				// Secret activation belongs to the candidate revision. A concurrent
				// environment-only configuration revision must not make the still
				// applying Secret record look stale before the candidate is verified.
				secretConfiguration = state.candidate.configuration;
			} else if (
				state?.rollback ||
				(state?.phase === "cleaning" && !state.rollback)
			) {
				if (
					state.rollback &&
					(!state.verified ||
						state.candidate.configuration.revision !==
							state.verified.configuration.revision)
				)
					throw new Error();
				const [candidateConfigurationRow] = await sql<
					{ configuration: unknown }[]
				>`select configuration from platform.agent_configuration_revisions where agent_id = ${agent.id} and revision = ${state.candidate.configuration.revision}`;
				const candidateConfiguration = decodeAgentConfigurationRecord(
					candidateConfigurationRow?.configuration,
				);
				if (
					!isDeepStrictEqual(
						candidateConfiguration,
						state.candidate.configuration,
					)
				)
					throw new Error();
				secretConfiguration = candidateConfiguration;
			}
			const rows = await sql<
				{ record: unknown }[]
			>`select record from platform.secret_records where agent_id = ${agent.id}`;
			const records = rows.map((row) =>
				validatePlatformSecretRecordV1(row.record),
			);
			const wrappingKeyVersions = [
				...new Set(records.map((record) => record.crypto.wrappingKeyVersion)),
			];
			const retired = wrappingKeyVersions.length
				? await sql<{ key_version: string }[]>`
						select key_version from platform.retired_secret_wrapping_keys
						where key_version = any(${sql.array(wrappingKeyVersions)})
					`
				: [];
			// Cleanup follows the original candidate, including its V1 model
			// bindings. New V4 standard Workloads never consume model Keys;
			// their pending records therefore need no Kubernetes activation.
			const historical = state?.rollback || state?.phase === "cleaning";
			const projection = state?.candidate.modelProjection;
			const persistedKeyless =
				projection !== null &&
				typeof projection === "object" &&
				"schemaVersion" in projection
					? projection.schemaVersion === 4
					: options.runtimeModelVersion === 4;
			// V3 配置本身不含模型凭证：一律不收集模型 Key。Worker 未启用 V4
			// keyless 投影时，由预检显式拒绝 V3，不会退回物化模型 Key。
			const keyless =
				secretConfiguration.schemaVersion === 3 ||
				(secretConfiguration.source.kind === "standard" &&
					(historical
						? persistedKeyless
						: options.runtimeModelVersion === 4 ||
							(state?.candidate.configuration.revision ===
								configuration.revision &&
								persistedKeyless)));
			const bindings = resolveSecretBindings(
				records,
				secretConfiguration,
				management.ownerIds,
				new Set(retired.map(({ key_version }) => key_version)),
				!keyless,
			);
			return {
				prepared: {
					agentId: agent.id,
					management,
					configuration,
					persisted,
					state,
					task,
					bindings,
				},
			};
		}) as Promise<
			| null
			| { readonly busy: string }
			| { readonly prepared: PreparedWorkloadStepV1 }
		>;
	}

	/** Return an unfinished wake-up task so any Worker can claim it at once. */
	async function releaseTask(workerId: string, task: ClaimedWorkloadTaskV1) {
		await client`
			update platform.outbox_items
			set status = 'retry_scheduled', available_at = clock_timestamp(),
				lease_owner = null, lease_expires_at = null, updated_at = clock_timestamp()
			where id = ${task.id} and status = 'processing'
				and lease_owner = ${workerId} and delivery_fence = ${task.delivery_fence}
		`;
	}

	async function finishApplicationSubmission(
		workerId: string,
		task: ClaimedWorkloadTaskV1,
		agentId: string,
		applicationId: string,
		status: "succeeded" | "failed",
		errorCode?: string,
	) {
		await client.begin(async (sql) => {
			const [completed] = await sql<
				{
					id: string;
					trace_id: string;
					attempt_count: number;
					delivery_fence: string;
				}[]
			>`
				update platform.outbox_items
				set status = ${status}, lease_owner = null, lease_expires_at = null,
					updated_at = clock_timestamp()
				where id = ${task.id} and status = 'processing'
					and lease_owner = ${workerId} and delivery_fence = ${task.delivery_fence}
				returning id, trace_id, attempt_count, delivery_fence::text
			`;
			if (!completed) throw new Error();
			await sql`insert into platform.persisted_events (event_id, stream_id, sequence, stream_cursor, event_type, payload, trace_id)
				values (${`outbox:${completed.id}:${completed.delivery_fence}`}, ${`outbox:${completed.id}`}, ${completed.delivery_fence}, ${completed.delivery_fence}, ${`outbox.${status}`}, ${sql.json(
					{
						operation: task.operation,
						agentId,
						applicationId,
						attemptCount: completed.attempt_count,
						deliveryFence: completed.delivery_fence,
						...(errorCode ? { errorCode } : {}),
					},
				)}, ${completed.trace_id})`;
		});
	}

	return {
		async close() {
			await Promise.all([client.end(), lockClient.end()]);
		},
		async runNext(workerId, step) {
			let lockedKey = null as string | null;
			let lockedAgentId = null as string | null;
			let pendingTask: ClaimedWorkloadTaskV1 | undefined;
			try {
				const excluded: string[] = [];
				let prepared: PreparedWorkloadStepV1 | undefined;
				while (!prepared) {
					const selection = await prepare(workerId, excluded, (key, id) => {
						lockedKey = key;
						lockedAgentId = id;
					});
					if (!selection) return "idle" as const;
					if ("busy" in selection) {
						excluded.push(selection.busy);
						if (excluded.length >= maximumBusyWorkloadSelections)
							return "idle" as const;
						continue;
					}
					prepared = selection.prepared;
				}
				const { agentId, management, configuration, persisted, state, task } =
					prepared;
				pendingTask = task;
				const bindings = prepared.bindings;
				const requestId = task?.request_id ?? `workload-${agentId}`;
				const traceId = task?.trace_id ?? requestId;
				if (task?.operation === "agent.application.submitted.v1") {
					const valid = applicationSubmissionPayloadMatches(
						task.payload,
						management,
						configuration.revision,
					);
					await finishApplicationSubmission(
						workerId,
						task,
						agentId,
						management.applicationId,
						valid ? "succeeded" : "failed",
						valid ? undefined : "INVALID_APPLICATION_SUBMISSION_PAYLOAD",
					);
					pendingTask = undefined;
					return "advanced" as const;
				}
				const input: WorkloadReconciliationInputV1 = {
					management,
					configuration,
					state,
					requestId,
					traceId,
					secrets: {
						bindings,
						// Activation keeps its own lease and conditional transitions.
						store: new PostgresSecretActivationStoreV1({ client }),
						async auditDecryption(secretId, wrappingKeyVersion, outcome) {
							if (
								!bindings.some(({ record }) => {
									const binding = validatePlatformSecretRecordV1(record);
									return (
										binding.agentId === agentId &&
										binding.secretId === secretId &&
										binding.crypto.wrappingKeyVersion === wrappingKeyVersion
									);
								})
							)
								throw new Error();
							await client`insert into platform.audit_events (id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details) values (${randomUUID()}, ${traceId}, 'system', ${workerId}, 'secret.decrypt', 'secret', ${secretId}, ${outcome}, ${requestId}, ${agentId}, ${client.json({ wrappingKeyVersion, operation: "decrypt", result: outcome })})`;
						},
					},
				};
				// Kubernetes, Registry and probe I/O run here without an open
				// transaction or Agent row lock; only the step lock is held.
				const { registeredPodUid, ...next } = await step(input);
				if (
					next.agentId !== agentId ||
					next.sourceConfigurationRevision !== configuration.revision ||
					next.sourceLifecycleRevision !== management.workloadRevision ||
					next.revision < (state?.revision ?? 1) ||
					next.fence !== management.fence ||
					(next.cleanupInterrupted === true && next.phase !== "cleaning")
				)
					throw new Error();
				const outcome = await client.begin(async (sql) => {
					const key = lockedKey;
					if (key === null) return "stale" as const;
					try {
						const [released] = await lockClient<
							{ released: boolean }[]
						>`select pg_advisory_unlock(hashtextextended(${key}, 0)) as released`;
						if (!released?.released) return "stale" as const;
						// 会话锁已释放，finally 不再重复释放；否则 PostgreSQL 每次写回
						// 都会告警 "you don't own a lock"（#2287）。
						lockedKey = null;
					} catch {
						return "stale" as const;
					}
					const [writeBackLock] = await sql<
						{ acquired: boolean }[]
					>`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`;
					if (!writeBackLock?.acquired) return "stale" as const;
					await sql`select set_config('lock_timeout', ${workloadWriteBackLockTimeout}, true)`;
					const [locked] = await sql<{ runtime_revision: string }[]>`
						select coalesce((select cr.runtime_revision from platform.agent_configuration_revisions cr
							where cr.agent_id = a.id and cr.revision = a.current_configuration_revision
						), a.current_configuration_revision)::text as runtime_revision
						from platform.agents a where a.id = ${agentId} for update of a`;
					const database = transactionDatabase(sql);
					const current = await readAgentManagementState(database, agentId);
					const [row] = await sql<
						PersistedWorkloadRowV1[]
					>`select revision::text, state, updated_at::text,
				${sql.unsafe(currentCertificateReconciliationV1)} as certificate_reconciliation,
				${sql.unsafe(currentAttemptedDeploymentBindingV1)} as attempted_deployment_binding
				from platform.workload_reconciliations where agent_id = ${agentId} for update`;
					// Writers may commit while the step runs. Persist only a result
					// derived from inputs that are still current; otherwise the next
					// step converges on the newer intent from the stored state. A
					// configuration revision that keeps the Runtime revision (for
					// example a channel change) leaves this step valid (ADR-0028).
					if (
						!locked ||
						Number(locked.runtime_revision) !== configuration.revision ||
						!isDeepStrictEqual(current, management) ||
						(persisted === null
							? row !== undefined
							: !row ||
								row.revision !== persisted.revision ||
								row.updated_at !== persisted.updated_at ||
								row.attempted_deployment_binding !==
									persisted.attempted_deployment_binding ||
								!isDeepStrictEqual(row.state, persisted.state) ||
								!isDeepStrictEqual(
									row.certificate_reconciliation,
									persisted.certificate_reconciliation,
								))
					)
						return "stale" as const;
					const observation = await workloadManagementObservationV1(
						input,
						next,
					);
					if (observation) {
						if (observation.decision.outcome !== "accepted") throw new Error();
						await persistAcceptedAgentManagement(
							database,
							observation.request,
							management,
							observation.decision,
						);
					}
					const delay = ["ready", "rejected", "stopped", "failed"].includes(
						next.phase,
					)
						? monitorDelayMs
						: workloadMadeProgress(state, next)
							? 0
							: workloadRetryDelayMsV1(next, retryDelayMs);
					const {
						certificateWait,
						retainedFailure,
						cleanupInterrupted,
						attemptedDeploymentBinding,
						...stateWithoutCertificate
					} = next;
					const preservingCleanup =
						next.phase === "cleaning" && retainedFailure !== undefined;
					// Legacy Workers must re-enter through the incoming lifecycle intent.
					// A legacy "cleaning" row would trigger teardown before processing stop.
					const baseState = preservingCleanup
						? { ...stateWithoutCertificate, phase: "closing" }
						: {
								...stateWithoutCertificate,
								...(cleanupInterrupted ? { cleanupInterrupted } : {}),
							};
					const certificateReconciliation = certificateWait
						? { certificateWait }
						: retainedFailure
							? {
									retainedFailure,
									...(preservingCleanup
										? {
												preservedCleaning: cleanupInterrupted
													? "interrupted"
													: "cleaning",
											}
										: {}),
								}
							: null;
					// A consumed stop outbox leaves the persisted deadline as the only
					// way for a legacy Worker to resume its fenced scale-down.
					const continuingStop =
						preservingCleanup &&
						cleanupInterrupted === true &&
						(management.desiredState === "stopped" ||
							management.status === "disabled");
					const parkLegacyWorker =
						certificateReconciliation !== null && !continuingStop;
					await sql`
						insert into platform.workload_reconciliations
							(agent_id, revision, state, registered_pod_uid, next_attempt_at, updated_at, certificate_reconciliation, attempted_deployment_binding)
						values (
							${agentId}, ${next.revision}, ${sql.json(baseState as unknown as postgres.JSONValue)}, ${registeredPodUid ?? null},
							case when ${parkLegacyWorker} then 'infinity'::timestamptz
								else statement_timestamp() + ${delay} * interval '1 millisecond' end,
							statement_timestamp(),
							case when ${certificateReconciliation !== null} then jsonb_build_object(
								'updatedAt', extract(epoch from statement_timestamp()),
								'dueAt', case when ${next.phase !== "failed"}
									then extract(epoch from statement_timestamp() + ${delay} * interval '1 millisecond') end,
								'data', ${sql.json(certificateReconciliation as unknown as postgres.JSONValue)}
							) end,
							case when ${attemptedDeploymentBinding ?? null}::text is not null then jsonb_build_object(
								'updatedAt', extract(epoch from statement_timestamp()),
								'fingerprint', ${attemptedDeploymentBinding ?? null}::text
							) end
						)
						on conflict (agent_id) do update set revision = excluded.revision,
							state = excluded.state, registered_pod_uid = excluded.registered_pod_uid, next_attempt_at = excluded.next_attempt_at,
							updated_at = excluded.updated_at, certificate_reconciliation = excluded.certificate_reconciliation,
							attempted_deployment_binding = excluded.attempted_deployment_binding
					`;
					// Idle Session Sandboxes follow a ready verified deployment in
					// this same transaction; periodic monitor write-backs retry the
					// ones that were busy (ADR 0023). 空闲回收在任何阶段的写回中都执行
					// （#2239，与 Magic 对齐）；升级仍只在 ready 时由函数内部判定。
					await persistSessionSandboxUpgradeIntents(sql, {
						agentId,
						workerId,
						traceId,
						requestId,
						idleSandboxReclaimAfterMs,
						sessionComputeCompatible: options.sessionComputeCompatible,
					});
					// Outbox deliveries only wake reconciliation. The durable Workload
					// row owns subsequent recovery steps and periodic observations.
					if (task) {
						const [completed] = await sql<
							{
								id: string;
								trace_id: string;
								attempt_count: number;
								delivery_fence: string;
							}[]
						>`
							update platform.outbox_items
							set status = 'succeeded', lease_owner = null, lease_expires_at = null,
								updated_at = clock_timestamp()
							where id = ${task.id} and status = 'processing'
								and lease_owner = ${workerId} and delivery_fence = ${task.delivery_fence}
							returning id, trace_id, attempt_count, delivery_fence::text
						`;
						if (!completed) throw new Error();
						await sql`insert into platform.persisted_events (event_id, stream_id, sequence, stream_cursor, event_type, payload, trace_id) values (${`outbox:${completed.id}:${completed.delivery_fence}`}, ${`outbox:${completed.id}`}, ${completed.delivery_fence}, ${completed.delivery_fence}, 'outbox.succeeded', ${sql.json({ attemptCount: completed.attempt_count, deliveryFence: completed.delivery_fence })}, ${completed.trace_id})`;
					}
					return "persisted" as const;
				});
				if (outcome === "persisted") {
					pendingTask = undefined;
					return "advanced" as const;
				}
				// The discarded step leaves the stored state untouched; wake the
				// next step now instead of waiting for the monitor interval.
				await client`update platform.workload_reconciliations set next_attempt_at = least(next_attempt_at, clock_timestamp()) where agent_id = ${agentId} and (certificate_reconciliation->'updatedAt' is distinct from to_jsonb(extract(epoch from updated_at)))`;
				return "advanced" as const;
			} catch {
				throw new Error("Workload reconciliation persistence failed");
			} finally {
				if (pendingTask)
					await releaseTask(workerId, pendingTask).catch(() => undefined);
				const key = lockedKey;
				if (key !== null)
					await lockClient`select pg_advisory_unlock(hashtextextended(${key}, 0))`.catch(
						() => undefined,
					);
				if (lockedAgentId !== null) inFlight.delete(lockedAgentId);
			}
		},
	};
}

export interface PostgresWorkloadStateReaderV1 {
	readCurrentState(
		agentId: string,
		signal?: AbortSignal,
	): Promise<WorkloadReconciliationStateV1 | null>;
	close(): Promise<void>;
}

/** Read the current Store-owned Workload state without starting a reconciliation poller. */
export function openPostgresWorkloadStateReaderV1(options: {
	readonly databaseUrl: string;
}): PostgresWorkloadStateReaderV1 {
	if (
		typeof options?.databaseUrl !== "string" ||
		options.databaseUrl.length === 0
	)
		throw new TypeError("Workload state reader database URL is invalid");
	const client = postgres(
		platformDatabaseUrlFromEnvironment({
			PLATFORM_DATABASE_URL: options.databaseUrl,
		}),
		{ max: 1 },
	);
	return {
		async readCurrentState(agentId, signal) {
			if (
				typeof agentId !== "string" ||
				agentId.length === 0 ||
				agentId.includes("\0")
			)
				throw new TypeError("Workload state reader Agent ID is invalid");
			signal?.throwIfAborted();
			return client.begin(async (sql) => {
				const [row] = await sql<
					{ state: unknown; certificate_reconciliation: unknown }[]
				>`
					select state, ${sql.unsafe(currentCertificateReconciliationV1)} as certificate_reconciliation
					from platform.workload_reconciliations
					where agent_id = ${agentId}
				`;
				signal?.throwIfAborted();
				const decoded = decodePersistedWorkloadStateV1(row?.state, agentId);
				return decoded && !decoded.legacy
					? withCertificateReconciliationV1(
							decoded.state,
							row?.certificate_reconciliation,
						)
					: null;
			});
		},
		async close() {
			await client.end({ timeout: 5 });
		},
	};
}
