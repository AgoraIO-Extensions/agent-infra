import { AsyncLocalStorage } from "node:async_hooks";
import type { Writable } from "node:stream";
import { ROOT_CONTEXT, type Span } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import {
	defaultResource,
	resourceFromAttributes,
} from "@opentelemetry/resources";
import {
	AggregationTemporality,
	InstrumentType,
	MeterProvider,
	PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
	BasicTracerProvider,
	BatchSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import pino from "pino";
import { projectModelTransport } from "./model-transport.js";
import { projectNativeAdmission } from "./native-admission.js";
import {
	createTraceParent,
	formatTraceParent,
	parseTraceParent,
} from "./trace.js";

export {
	createTraceParent,
	formatTraceParent,
	isTraceParent,
	parseTraceParent,
	traceParentMaxLength,
} from "./trace.js";

export interface ObservabilitySpan {
	readonly traceParent: string;
	end(): void;
	run<T>(work: () => T): T;
}

export interface ObservabilitySpanOptions {
	readonly link?: string;
	readonly attributes?: Record<string, string | number | boolean>;
}

const traceParentStorage = new AsyncLocalStorage<string>();

export const operationalStages = [
	"http",
	"authorization",
	"task_admission",
	"task_wait",
	"task_dispatch",
	"worker",
	"workload",
	"runtime",
	"model",
	"tool",
	"browser",
	"result_persist",
	"sse",
	"audit_write",
	"audit_query",
	"dependency",
] as const;

export type OperationalStage = (typeof operationalStages)[number];
export type OperationalOutcome =
	| "completed"
	| "waiting"
	| "rejected"
	| "failed"
	| "unknown";

export const operationalBrowserCategories = [
	"navigation",
	"observation",
	"interaction",
	"artifact_transfer",
	"handoff",
	"recovery",
	"policy_rejection",
	"capacity_rejection",
	"unknown",
] as const;

export type OperationalBrowserCategory =
	(typeof operationalBrowserCategories)[number];

/**
 * #3378：可以进入指标 `operation` 标签的阶段引用，封闭集合。其他 operationRef 只进入日志与 Trace。
 */
export const operationalMetricOperations = [
	"conversation.queue.find",
	"drain.authorization",
	"drain.prepare",
	"drain.route",
	"drain.host_read",
	"drain.ack",
	"drain.persist",
	"drain.persist_batch",
	"sandbox.reconcile.prepare",
	"sandbox.reconcile.drain",
	"workspace.snapshot.materialize",
	"workspace.volume.sample",
	"sse.open",
	"sse.ended",
] as const;

export const operationalCodes = [
	"AUTHORIZATION_DENIED",
	"TASK_UNAVAILABLE",
	"WORKLOAD_UNAVAILABLE",
	"WORKLOAD_RECONCILIATION_FAILED",
	"WORKLOAD_HEALTH_CHECK_FAILED",
	"RUNTIME_UNAVAILABLE",
	"DEPENDENCY_UNAVAILABLE",
	"PERSISTENCE_UNAVAILABLE",
	"AUDIT_UNAVAILABLE",
	"OPERATION_UNKNOWN",
] as const;

export type OperationalCode = (typeof operationalCodes)[number];

export interface OperationalEvent {
	readonly nativeAdmission?: unknown;
	readonly modelTransport?: unknown;
	readonly volumeUsage?: {
		readonly source: "statfs";
		readonly namespace: string;
		readonly stopReason: "idle_reclaim" | "stop" | "upgrade";
		readonly sampledAt: number;
		readonly sessionAgeMs?: number;
		readonly templateId?: string;
		readonly usedBytes?: number;
		readonly usedInodes?: number;
	};
	readonly stage: OperationalStage;
	readonly outcome: OperationalOutcome;
	readonly durationMs?: number;
	readonly code?: OperationalCode;
	/** HTTP 状态码，仅 `http` 阶段的被拒绝或失败请求使用（#2569）。 */
	readonly status?: number;
	readonly upstreamStatus?: number;
	readonly termination?: "timeout" | "aborted";
	/**
	 * 响应里的协议错误码（如 `DEPENDENCY_UNAVAILABLE`），用于 `http` 阶段；`runtime` 阶段
	 * 记录 Runtime Host 返回的稳定错误码（#3276）；`task_dispatch` 阶段记录已排期重试的
	 * 原因码（#3960）；`result_persist` 只接收固定的保存失败原因。只记码，不是错误正文。
	 */
	readonly protocolCode?: string;
	/** Bounded server-side failure stage, never a free-form error message. */
	readonly failureStep?: string;
	/** Bounded error class name, without message or stack. */
	readonly errorClass?: string;
	/** Only the bounded first LDAP identity failure, never the source error. */
	readonly identityFailure?: unknown;
	/** PostgreSQL SQLSTATE, when a Store dependency exposes one. */
	readonly sqlState?: string;
	readonly requestId?: string;
	readonly traceId?: string;
	readonly agentId?: string;
	readonly conversationId?: string;
	readonly executionId?: string;
	readonly operationRef?: string;
	readonly attemptRef?: string;
	/** 1-based durable reconciliation attempt number. */
	readonly attempt?: number;
	/** Bounded Session Sandbox identity/configuration facts for lifecycle failures. */
	readonly sandboxId?: string;
	readonly sandboxResourceUid?: string;
	readonly sourceRevision?: number;
	readonly desiredRevision?: number;
	readonly configurationRevision?: number;
	readonly imageDigest?: string;
	readonly backoffMs?: number;
	/** A W3C parent retained only for a durable asynchronous operation. */
	readonly traceParent?: string;
	readonly browserCategory?: OperationalBrowserCategory;
}

/** Revalidate the complete diagnostic at the output boundary; extra properties are discarded. */
export function projectIdentityFailure(value: unknown) {
	if (!value || typeof value !== "object") return undefined;
	const { stage, reason, deadlineExpired, elapsedMs, causeCode } =
		value as Record<string, unknown>;
	if (
		typeof stage !== "string" ||
		![
			"current_status",
			"service_bind",
			"service_search",
			"resolve_account",
			"identity_id",
		].includes(stage) ||
		typeof reason !== "string" ||
		!["deadline_expired", "dependency_rejected", "invalid_result"].includes(
			reason,
		) ||
		typeof deadlineExpired !== "boolean" ||
		deadlineExpired !== (reason === "deadline_expired") ||
		typeof elapsedMs !== "number" ||
		!Number.isSafeInteger(elapsedMs) ||
		elapsedMs < 0
	)
		return undefined;
	return {
		stage,
		reason,
		deadlineExpired,
		elapsedMs,
		...(typeof causeCode === "string" &&
		[
			"ECONNRESET",
			"ECONNREFUSED",
			"ETIMEDOUT",
			"ENOTFOUND",
			"EAI_AGAIN",
			"CERT_HAS_EXPIRED",
			"ERR_TLS_CERT_ALTNAME_INVALID",
			"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
			"08001",
			"08006",
			"53300",
			"57P03",
		].includes(causeCode)
			? { causeCode }
			: {}),
	};
}

const operationalFailureSteps = new Set([
	// Browser login dependency boundaries: keep the public 503 contract while
	// recording only a bounded stage/error class/SQLSTATE in server telemetry.
	"auth.login.ldap_authenticate",
	"auth.login.directory_principal",
	"auth.login.session_store_create",
	"identity.resolve",
	"identity.timeout",
	"identity.parse",
	"identity.hydrate",
	// 准入时读取当前权限事实（目录成员与组织）失败（#2696）。
	"authority.load",
	// 浏览器目录搜索读取部署目录失败或返回不符合契约的记录（#3035）。
	"directory.search",
	"projection.read",
	// 申请拒绝只记录封闭原因码，不记录请求、Key、镜像地址或底层错误正文。
	...[
		"invalid_command",
		"not_authorized",
		"not_admitted",
		"model_profile_unsupported",
		"resource_cap_exceeded",
		"platform_identity_entry_unavailable",
		"dependency_unavailable",
		"conflict",
		"idempotency_conflict",
		"persistence_failed",
	].map((reason) => `application.submit.${reason}`),
	...[
		"image_reference_invalid",
		"image_not_found",
		"image_not_admitted",
		"oci_config_invalid",
		"runtime_manifest_missing",
		"runtime_manifest_invalid",
		"image_registry_unavailable",
		"image_admission_policy_unavailable",
	].map((reason) => `application.image.${reason}`),
	"application.model.catalog_unavailable",
	"application.model.catalog_stale",
	"application.model.selection_invalid",
	"application.template.unavailable",
	"application.template.not_ready",
	"application.template.changed",
	"model.candidates.invalid_input",
	"model.candidates.unavailable",
	"model.validation.key_invalid",
	"model.validation.access_denied",
	"model.validation.codex_client_required",
	"model.validation.incompatible",
	"model.validation.unavailable",
	"store.query",
	"store.management_transaction",
	// Session Sandbox 调谐被 Kubernetes Workload 校验或调用拒绝（WorkloadKubernetesError 的原因，#2733）。
	"workload.policy",
	"workload.conflict",
	"workload.unavailable",
	"workload.capacity",
	"workload.pod_create",
	"workload.pod_observe",
	"eci.image_pull",
	"runtime.startup",
	"runtime.configuration",
	"workspace.materialization",
	"workspace.volume.source_unapproved",
	"workspace.volume.source_unverified",
	"workspace.volume.runtime_unavailable",
	"workspace.volume.statfs_unavailable",
	"workspace.volume.response_invalid",
	"workspace.volume.timeout",
	// Session Sandbox 准备认领读回记录的 Pod 已不存在（#3985）。
	"sandbox.pod_lost",
	"runtime.execution",
	"model.execution",
	// Session Sandbox 准备任务认领等待的原因（SessionSandboxClaimWaitReasonV1，#3089）。
	"sandbox.intent_mismatch",
	"sandbox.lifecycle_stale",
	"sandbox.authorization_changed",
	"sandbox.agent_not_running",
	"sandbox.workload_not_ready",
	"sandbox.configuration_pending",
	"sandbox.capacity_mismatch",
	"sandbox.budget_configuration_unavailable",
	"sandbox.budget_exhausted",
	"sandbox.lease_ineligible",
	"sandbox.policy_changed",
	// Runtime 文件交换与执行期文件授权被拒绝的检查步骤（#3307）。对外仍是与对象不存在相同的 404。
	"file_exchange.grant",
	"file_exchange.service_identity",
	"file_exchange.credential_scope",
	"file_exchange.conversation",
	"file_exchange.execution",
	"file_exchange.delivery_fence",
	"file_exchange.task_authorization",
	"file_exchange.boundary",
	"file_exchange.authorize",
	"file_exchange.limits",
	"file_exchange.file",
	"file_exchange.store",
]);

export function isOperationalFailureStep(value: unknown): value is string {
	return typeof value === "string" && operationalFailureSteps.has(value);
}

export interface ModelTokenUsage {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cachedInputTokens?: number;
}

const tokenKinds = {
	inputTokens: "input",
	outputTokens: "output",
	cachedInputTokens: "cached_input",
} as const;

export const resourceKinds = [
	"sse_connections",
	"sse_pending_events",
	"task_waiting",
	"outbox_pending",
] as const;

export interface ResourceSnapshot {
	readonly kind: (typeof resourceKinds)[number];
	readonly value: number;
}

const services = [
	"agent-runtime-host",
	"platform-api",
	"platform-worker",
	"enterprise-directory-sync",
] as const;

export interface ObservabilityOptions {
	readonly service: (typeof services)[number];
	readonly otlpEndpoint?: string;
	readonly output?: Pick<Writable, "write" | "on" | "off">;
	readonly metricIntervalMs?: number;
}

const outcomes = new Set<OperationalOutcome>([
	"completed",
	"waiting",
	"rejected",
	"failed",
	"unknown",
]);
const stages = new Set<string>(operationalStages);
const codes = new Set<string>(operationalCodes);
const browserCategories = new Set<string>(operationalBrowserCategories);
const metricOperations = new Set<string>(operationalMetricOperations);
const knownResourceKinds = new Set<string>(resourceKinds);
const identifier =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const generatedAgentIdentifier = /^agent_(?:api_)?[0-9a-f]{64}$/;
const operationIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const protocolCodePattern = /^[A-Z][A-Z0-9_]{2,63}$/;
// #4377: a format check alone must not admit exception text as a persistence reason.
const persistenceProtocolCodes = new Set<string>([
	"EVENT_OPERATION_SUCCESSOR_INVALID",
	"EVENT_DATABASE_CONSTRAINT",
	"EVENT_DATABASE_DATA_INVALID",
	"EVENT_DATABASE_TRANSACTION",
	"EVENT_DATABASE_UNAVAILABLE",
	"EVENT_PERSISTENCE_UNKNOWN",
]);

function safeId(value: unknown) {
	return typeof value === "string" && identifier.test(value)
		? value
		: undefined;
}

function projectVolumeUsage(event: OperationalEvent) {
	const input = event.volumeUsage;
	if (
		!input ||
		event.stage !== "workload" ||
		event.operationRef !== "workspace.volume.sample"
	)
		return undefined;
	const {
		source,
		namespace,
		stopReason,
		sampledAt,
		sessionAgeMs,
		templateId,
		usedBytes,
		usedInodes,
	} = input;
	if (
		source !== "statfs" ||
		!safeOperationRef(namespace) ||
		!(
			stopReason === "idle_reclaim" ||
			stopReason === "stop" ||
			stopReason === "upgrade"
		) ||
		!Number.isSafeInteger(sampledAt) ||
		sampledAt < 0 ||
		(sessionAgeMs !== undefined &&
			(!Number.isSafeInteger(sessionAgeMs) || sessionAgeMs < 0))
	)
		return undefined;
	const counts =
		event.outcome === "completed" &&
		typeof usedBytes === "number" &&
		Number.isSafeInteger(usedBytes) &&
		usedBytes >= 0 &&
		typeof usedInodes === "number" &&
		Number.isSafeInteger(usedInodes) &&
		usedInodes >= 0
			? { usedBytes, usedInodes }
			: undefined;
	if (event.outcome === "completed" && !counts) return undefined;
	return {
		source,
		namespace,
		stopReason,
		sampledAt,
		...(typeof event.agentId === "string" &&
		generatedAgentIdentifier.test(event.agentId)
			? { agentId: event.agentId }
			: {}),
		...(sessionAgeMs === undefined ? {} : { sessionAgeMs }),
		...(safeOperationRef(templateId) ? { templateId } : {}),
		...counts,
	};
}

function safeOperationRef(value: string | undefined) {
	return typeof value === "string" && operationIdentifier.test(value)
		? value
		: undefined;
}

function signalUrl(endpoint: string, signal: "traces" | "metrics") {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		throw new TypeError("Invalid observability endpoint");
	}
	if (
		!["http:", "https:"].includes(url.protocol) ||
		!url.hostname ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new TypeError("Invalid observability endpoint");
	const base = url.href.endsWith("/") ? url.href : `${url.href}/`;
	return new URL(`v1/${signal}`, base).href;
}

export function startObservability(options: ObservabilityOptions) {
	const {
		service,
		otlpEndpoint,
		metricIntervalMs,
		output: configuredOutput,
	} = options;
	if (!services.includes(service))
		throw new TypeError("Invalid observability service");
	if (
		metricIntervalMs !== undefined &&
		(!Number.isSafeInteger(metricIntervalMs) ||
			metricIntervalMs < 1000 ||
			metricIntervalMs > 60_000)
	)
		throw new TypeError("Invalid observability metric interval");
	const traceUrl =
		otlpEndpoint !== undefined ? signalUrl(otlpEndpoint, "traces") : undefined;
	const metricUrl =
		otlpEndpoint !== undefined ? signalUrl(otlpEndpoint, "metrics") : undefined;
	const metricInterval = metricIntervalMs ?? 5000;
	const output = configuredOutput ?? process.stdout;
	let backpressured = false;
	let closingOutput = false;
	let abandonExports = false;
	let state: "active" | "closing" | "closed" = "active";
	let pendingWrites = 0;
	let errorEvents = 0;
	let awaitingWriteError = false;
	let droppedLogs = 0;
	let invalidRecords = 0;
	let captureFailures = 0;
	let exportFailures = 0;
	let lastExportFailureAt: string | undefined;
	const resourceValues = new Map<
		ResourceSnapshot["kind"],
		{ value: number; sampledAt: number }
	>();
	const onDrain = () => {
		backpressured = false;
	};
	output.on("drain", onDrain);
	const releaseErrorListener = () => {
		if (closingOutput && pendingWrites === 0 && !awaitingWriteError)
			setImmediate(() => {
				if (closingOutput && pendingWrites === 0 && !awaitingWriteError)
					output.off("error", onError);
			});
	};
	const onError = () => {
		errorEvents++;
		awaitingWriteError = false;
		backpressured = true;
		droppedLogs++;
		if (closingOutput && pendingWrites === 0) output.off("error", onError);
	};
	output.on("error", onError);
	const logger = pino(
		{
			base: { service },
			timestamp: pino.stdTimeFunctions.isoTime,
		},
		{
			write(line: string) {
				if (backpressured || closingOutput) {
					droppedLogs++;
					return;
				}
				pendingWrites++;
				const previousErrorEvents = errorEvents;
				try {
					if (
						!output.write(line, (error) => {
							pendingWrites--;
							if (error && errorEvents === previousErrorEvents)
								awaitingWriteError = true;
							releaseErrorListener();
						})
					)
						backpressured = true;
				} catch {
					pendingWrites--;
					backpressured = true;
					droppedLogs++;
				}
			},
		},
	);
	const noteExport = (code: number) => {
		if (code === ExportResultCode.SUCCESS) return;
		exportFailures++;
		lastExportFailureAt = new Date().toISOString();
	};
	let providers:
		| { tracer: BasicTracerProvider; meter: MeterProvider }
		| undefined;
	if (traceUrl && metricUrl) {
		class TraceExporter extends OTLPTraceExporter {
			override export(
				...[spans, callback]: Parameters<OTLPTraceExporter["export"]>
			) {
				if (abandonExports) {
					noteExport(ExportResultCode.FAILED);
					callback({ code: ExportResultCode.FAILED });
					return;
				}
				try {
					return super.export(spans, (result) => {
						noteExport(result.code);
						callback(result);
					});
				} catch {
					noteExport(ExportResultCode.FAILED);
					callback({ code: ExportResultCode.FAILED });
				}
			}
		}
		class MetricExporter extends OTLPMetricExporter {
			override selectAggregationTemporality(instrumentType: InstrumentType) {
				// Cumulative storage retains expired observable points indefinitely.
				return instrumentType === InstrumentType.OBSERVABLE_GAUGE
					? AggregationTemporality.DELTA
					: super.selectAggregationTemporality(instrumentType);
			}
			override export(
				...[data, callback]: Parameters<OTLPMetricExporter["export"]>
			) {
				if (abandonExports) {
					noteExport(ExportResultCode.FAILED);
					callback({ code: ExportResultCode.FAILED });
					return;
				}
				try {
					return super.export(data, (result) => {
						noteExport(result.code);
						callback(result);
					});
				} catch {
					noteExport(ExportResultCode.FAILED);
					callback({ code: ExportResultCode.FAILED });
				}
			}
		}
		const traceExporter = new TraceExporter({
			url: traceUrl,
			timeoutMillis: 2000,
			concurrencyLimit: 1,
		});
		const metricExporter = new MetricExporter({
			url: metricUrl,
			timeoutMillis: 2000,
			concurrencyLimit: 1,
		});
		const resource = defaultResource().merge(
			resourceFromAttributes({ "service.name": service }),
		);
		providers = {
			tracer: new BasicTracerProvider({
				resource,
				spanProcessors: [
					new BatchSpanProcessor(traceExporter, {
						maxQueueSize: 512,
						maxExportBatchSize: 32,
						scheduledDelayMillis: 1000,
						exportTimeoutMillis: 2000,
					}),
				],
			}),
			meter: new MeterProvider({
				resource,
				readers: [
					new PeriodicExportingMetricReader({
						exporter: metricExporter,
						exportIntervalMillis: metricInterval,
						exportTimeoutMillis: Math.min(metricInterval, 2000),
					}),
				],
			}),
		};
	}
	const meter = providers?.meter.getMeter("agent-infra-observability");
	const tracer = providers?.tracer.getTracer("agent-infra-observability");
	const startSpan = (
		name: string,
		spanOptions: ObservabilitySpanOptions = {},
	): ObservabilitySpan => {
		const link = parseTraceParent(spanOptions.link);
		const span: Span | undefined = tracer?.startSpan(
			name,
			{
				...(spanOptions.attributes === undefined
					? {}
					: { attributes: spanOptions.attributes }),
				...(link === undefined ? {} : { links: [{ context: link }] }),
			},
			ROOT_CONTEXT,
		);
		const traceParent =
			span === undefined
				? createTraceParent()
				: formatTraceParent(span.spanContext());
		const scopeParent = traceParent;
		return {
			traceParent,
			end() {
				try {
					span?.end();
				} catch {
					captureFailures++;
				}
			},
			run<T>(work: () => T): T {
				return traceParentStorage.run(scopeParent, work);
			},
		};
	};
	const operations = meter?.createCounter("agent_platform_operations_total", {
		description: "Observed platform stage outcomes",
	});
	const duration = meter?.createHistogram("agent_platform_operation_duration", {
		unit: "ms",
		description: "Observed platform stage duration",
	});
	const volumeBytes = meter?.createHistogram(
		"agent_platform_session_volume_used_bytes",
		{
			unit: "By",
			description: "Session PVC bytes used at compute stop",
			advice: {
				explicitBucketBoundaries: [
					0, 4096, 65536, 1048576, 16777216, 268435456, 1073741824, 4294967296,
					17179869184, 68719476736,
				],
			},
		},
	);
	const volumeInodes = meter?.createHistogram(
		"agent_platform_session_volume_used_inodes",
		{
			unit: "{inode}",
			description: "Session PVC inodes used at compute stop",
			advice: {
				explicitBucketBoundaries: [
					0, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576,
				],
			},
		},
	);

	const tokens = meter?.createCounter("agent_platform_model_tokens_total", {
		unit: "{token}",
		description: "First committed observations of known model token fields",
	});
	meter
		?.createObservableGauge("agent_platform_resource_count", {
			unit: "1",
			description: "Latest observed platform resource count",
		})
		.addCallback((result) => {
			if (state !== "active") return;
			try {
				const now = performance.now();
				for (const [kind, snapshot] of resourceValues) {
					if (now - snapshot.sampledAt >= metricInterval * 3) {
						resourceValues.delete(kind);
						continue;
					}
					try {
						result.observe(snapshot.value, { service, kind });
					} catch {
						captureFailures++;
					}
				}
			} catch {
				captureFailures++;
			}
		});
	let closing: Promise<void> | undefined;
	return {
		startSpan,
		recordModelUsage(usage: ModelTokenUsage) {
			if (state !== "active") return;
			try {
				const fields = Object.keys(tokenKinds) as (keyof ModelTokenUsage)[];
				const samples = fields.map((field) => [field, usage[field]] as const);
				if (
					samples.some(
						([, value]) =>
							value !== undefined &&
							(!Number.isSafeInteger(value) || value < 0),
					)
				) {
					invalidRecords++;
					return;
				}
				for (const [field, value] of samples) {
					if (value !== undefined)
						tokens?.add(value, { service, kind: tokenKinds[field] });
				}
			} catch {
				captureFailures++;
			}
		},
		observeResource(snapshot: ResourceSnapshot) {
			if (state !== "active") return;
			try {
				const { kind, value } = snapshot;
				if (
					!knownResourceKinds.has(kind) ||
					!Number.isSafeInteger(value) ||
					value < 0
				) {
					invalidRecords++;
					return;
				}
				resourceValues.set(kind, { value, sampledAt: performance.now() });
			} catch {
				captureFailures++;
			}
		},
		record(event: OperationalEvent) {
			if (state !== "active") {
				droppedLogs++;
				return;
			}
			try {
				const {
					nativeAdmission,
					modelTransport,
					stage,
					outcome,
					durationMs,
					code,
					status,
					upstreamStatus,
					termination,
					protocolCode,
					failureStep,
					errorClass,
					identityFailure,
					sqlState,
					requestId,
					traceId,
					agentId,
					conversationId,
					executionId,
					operationRef,
					attemptRef,
					attempt,
					sandboxId,
					sandboxResourceUid,
					sourceRevision,
					desiredRevision,
					configurationRevision,
					imageDigest,
					backoffMs,
					traceParent,
					browserCategory,
				} = event;
				const volumeUsage = projectVolumeUsage(event);
				if (event.volumeUsage !== undefined && !volumeUsage) {
					invalidRecords++;
					return;
				}
				const eventTraceParent = traceParent ?? traceParentStorage.getStore();
				const safeIdentityFailure =
					stage === "http"
						? projectIdentityFailure(identityFailure)
						: undefined;
				if (
					!stages.has(stage) ||
					!outcomes.has(outcome) ||
					(browserCategory !== undefined &&
						!browserCategories.has(browserCategory)) ||
					(browserCategory !== undefined && stage !== "browser")
				) {
					invalidRecords++;
					return;
				}
				if (
					durationMs !== undefined &&
					(!Number.isFinite(durationMs) ||
						durationMs < 0 ||
						durationMs > 86_400_000)
				) {
					invalidRecords++;
					return;
				}
				const boundedRevisions = [
					sourceRevision,
					desiredRevision,
					configurationRevision,
					backoffMs,
				];
				if (
					boundedRevisions.some(
						(value) =>
							value !== undefined &&
							(!Number.isSafeInteger(value) || value < 0 || value > 86_400_000),
					)
				) {
					invalidRecords++;
					return;
				}
				if (
					attempt !== undefined &&
					(!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 1_000_000)
				) {
					invalidRecords++;
					return;
				}
				if (
					(imageDigest !== undefined &&
						(imageDigest.length > 512 ||
							!/^(?:sha256:[0-9a-f]{64}|[A-Za-z0-9./:_-]+@sha256:[0-9a-f]{64})$/.test(
								imageDigest,
							))) ||
					(sandboxResourceUid !== undefined && !safeId(sandboxResourceUid))
				) {
					invalidRecords++;
					return;
				}
				const labels = {
					service,
					stage,
					outcome,
					...(browserCategory === undefined ? {} : { browserCategory }),
					...(operationRef !== undefined && metricOperations.has(operationRef)
						? { operation: operationRef }
						: {}),
				};
				const details = {
					...labels,
					...(code && codes.has(code) ? { code } : {}),
					// 状态码只对 http 阶段有意义；协议错误码对 http、runtime（Runtime Host 返回的
					// 稳定错误码，#3276）与 task_dispatch（已排期重试的原因码，#3960）阶段有意义。
					// result_persist 只接收封闭白名单；其他阶段仍沿用原过滤。
					...(stage === "http" &&
					Number.isInteger(status) &&
					(status as number) >= 100 &&
					(status as number) <= 599
						? { status }
						: {}),
					...((stage === "http" ||
						stage === "runtime" ||
						stage === "task_dispatch" ||
						(stage === "result_persist" &&
							persistenceProtocolCodes.has(protocolCode ?? ""))) &&
					typeof protocolCode === "string" &&
					protocolCodePattern.test(protocolCode)
						? { protocolCode }
						: {}),
					...(stage === "dependency" &&
					typeof upstreamStatus === "number" &&
					Number.isInteger(upstreamStatus) &&
					upstreamStatus >= 100 &&
					upstreamStatus <= 599
						? { upstreamStatus }
						: {}),
					...(stage === "dependency" &&
					(termination === "timeout" || termination === "aborted")
						? { termination }
						: {}),
					...(isOperationalFailureStep(failureStep) ? { failureStep } : {}),
					...projectNativeAdmission(nativeAdmission),
					...(stage === "model" ? projectModelTransport(modelTransport) : {}),
					...(errorClass !== undefined &&
					/^[A-Za-z][A-Za-z0-9_$.-]{0,63}$/.test(errorClass)
						? { errorClass }
						: {}),
					...(safeIdentityFailure
						? {
								identityFailureStage: safeIdentityFailure.stage,
								identityFailureReason: safeIdentityFailure.reason,
								identityFailureDeadlineExpired:
									safeIdentityFailure.deadlineExpired,
								identityFailureElapsedMs: safeIdentityFailure.elapsedMs,
								...(safeIdentityFailure.causeCode
									? { identityFailureCauseCode: safeIdentityFailure.causeCode }
									: {}),
							}
						: {}),
					...(sqlState !== undefined && /^[0-9A-Z]{5}$/.test(sqlState)
						? { sqlState }
						: {}),
					...(safeId(requestId) ? { requestId } : {}),
					...(safeId(traceId) ? { traceId } : {}),
					...(safeId(agentId) ? { agentId } : {}),
					...(safeId(conversationId) ? { conversationId } : {}),
					...(safeId(executionId) ? { executionId } : {}),
					...(safeOperationRef(operationRef) ? { operationRef } : {}),
					...(safeOperationRef(attemptRef) ? { attemptRef } : {}),
					...(attempt === undefined ? {} : { attempt }),
					...(safeId(sandboxId) ? { sandboxId } : {}),
					...(safeId(sandboxResourceUid) ? { sandboxResourceUid } : {}),
					...(sourceRevision === undefined ? {} : { sourceRevision }),
					...(desiredRevision === undefined ? {} : { desiredRevision }),
					...(configurationRevision === undefined
						? {}
						: { configurationRevision }),
					...(imageDigest === undefined ? {} : { imageDigest }),
					...(backoffMs === undefined ? {} : { backoffMs }),
					...(parseTraceParent(eventTraceParent)
						? { traceParent: eventTraceParent as string }
						: {}),
					...(browserCategory === undefined ? {} : { browserCategory }),
				};
				if (
					volumeUsage?.usedBytes !== undefined &&
					volumeUsage.usedInodes !== undefined
				) {
					const volumeLabels = { service, stopReason: volumeUsage.stopReason };
					volumeBytes?.record(volumeUsage.usedBytes, volumeLabels);
					volumeInodes?.record(volumeUsage.usedInodes, volumeLabels);
				}
				operations?.add(1, labels);
				if (durationMs !== undefined) duration?.record(durationMs, labels);
				const stageSpan = startSpan(`platform.${stage}`, {
					attributes: details,
					...(parseTraceParent(eventTraceParent)
						? { link: eventTraceParent as string }
						: {}),
				});
				stageSpan.end();
				// Stage duration is bounded metadata; logging it lets latency be
				// compared across deployments without an exporter (#1525).
				// pino 的 base 已写入 service；日志记录不再重复写，否则每行 JSON 都有
				// 两个 service 键（#2306）。指标标签与 span 属性仍带 service。
				const { service: _baseField, ...fields } = details;
				const logged = volumeUsage
					? { ...fields, ...volumeUsage }
					: durationMs === undefined
						? fields
						: { ...fields, durationMs: Math.round(durationMs) };
				if (outcome === "failed" || outcome === "unknown")
					logger.error(logged, "operation");
				else logger.info(logged, "operation");
			} catch {
				captureFailures++;
			}
		},
		status: () => ({
			enabled: providers !== undefined,
			state,
			captureFailures,
			exportFailures,
			lastExportFailureAt,
			droppedLogs,
			invalidRecords,
		}),
		close() {
			closing ??= (async () => {
				state = "closing";
				resourceValues.clear();
				closingOutput = true;
				output.off("drain", onDrain);
				if (pendingWrites === 0 && !awaitingWriteError)
					output.off("error", onError);
				let timer: ReturnType<typeof setTimeout> | undefined;
				let timedOut = false;
				try {
					const shutdown = Promise.resolve()
						.then(() =>
							Promise.allSettled([
								Promise.resolve().then(() => providers?.tracer.shutdown()),
								Promise.resolve().then(() => providers?.meter.shutdown()),
							]),
						)
						.then((results) => {
							if (
								!timedOut &&
								results.some((result) => result.status === "rejected")
							)
								noteExport(ExportResultCode.FAILED);
						})
						.finally(() => {
							state = "closed";
						});
					await Promise.race([
						shutdown,
						new Promise<void>((resolve) => {
							timer = setTimeout(() => {
								timedOut = true;
								abandonExports = true;
								noteExport(ExportResultCode.FAILED);
								resolve();
							}, 5000);
						}),
					]);
				} finally {
					clearTimeout(timer);
				}
			})();
			return closing;
		},
	};
}
