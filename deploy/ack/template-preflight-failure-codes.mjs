// Fixed errors emitted by the protected template preflight and its checked-out App.
// Only these exact codes may pass through the production CLI.
export const productionTemplatePreflightFailureCodes = new Set([
	"ACS_PREFLIGHT_UNSUPPORTED",
	"ACS_WORKER_PLACEMENT_UNPROVEN",
	"CAPACITY_INPUT_INVALID",
	"CAPACITY_MEASUREMENT_INVALID",
	"CODEX_NATIVE_RESOURCE_PROFILE_REQUIRED",
	"CODEX_SESSION_EXECUTOR_INVALID",
	"CODEX_SESSION_EXECUTOR_POLICY_INVALID",
	"EXECUTOR_CAPACITY_IMAGE_INVALID",
	"EXECUTOR_CAPACITY_INPUT_INVALID",
	"EXECUTOR_CAPACITY_PLACEMENT_INVALID",
	"EXECUTOR_INSTANCE_DRIFT",
	// Layout codes: engineering Spec 「预检 Pod 布局回读」. CONTAINER_KEYS and IMAGE_PULL_SECRETS are no longer thrown (#5507);
	// they stay so this list keeps matching the deployment repository's fixed layout-code list (#5475).
	"EXECUTOR_LAYOUT_DRIFT",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINERS",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINER_ENV",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINER_KEYS",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINER_PORTS",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINER_RESOURCES",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINER_SECURITY_CONTEXT",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINER_SPEC",
	"EXECUTOR_LAYOUT_DRIFT_CONTAINER_VOLUME_MOUNTS",
	"EXECUTOR_LAYOUT_DRIFT_IMAGE_PULL_SECRETS",
	"EXECUTOR_LAYOUT_DRIFT_NETWORK_LABELS",
	"EXECUTOR_LAYOUT_DRIFT_NODE_SELECTOR",
	"EXECUTOR_LAYOUT_DRIFT_POD_IDENTITY",
	"EXECUTOR_LAYOUT_DRIFT_POD_ISOLATION",
	"EXECUTOR_LAYOUT_DRIFT_POD_LABELS",
	"EXECUTOR_LAYOUT_DRIFT_POD_SECURITY_CONTEXT",
	"EXECUTOR_LAYOUT_DRIFT_POD_SPEC",
	"EXECUTOR_LAYOUT_DRIFT_POD_UID",
	"EXECUTOR_LAYOUT_DRIFT_RUNTIME_CLASS",
	"EXECUTOR_LAYOUT_DRIFT_TOLERATIONS",
	"EXECUTOR_LAYOUT_DRIFT_VOLUMES",
	"EXECUTOR_LAYOUT_NODE_DRIFT",
	"EXECUTOR_LAYOUT_NOT_READY",
	"EXECUTOR_PVC_DRIFT",
	"GRANT_KEY_FILE_INVALID",
	"GRANT_KEY_PATH_INVALID",
	"JOB_FILE_INVALID",
	"JOB_INVALID",
	"JOB_PATH_INVALID",
	"JOB_REQUIRED",
	"JOB_UNBOUNDED",
	"MEASUREMENT_FILE_INVALID",
	"MEASUREMENT_PATH_INVALID",
	"MODEL_CREDENTIAL_FILE_INVALID",
	"MODEL_CREDENTIAL_INVALID",
	"MODEL_CREDENTIAL_PATH_INVALID",
	"PI_POD_LAYOUT_INVALID",
	"PI_POD_RESOURCES_INVALID",
	"PI_POD_RESOURCE_PROFILE_REQUIRED",
	"POD_NAME_INVALID",
	"POD_READY_TIMEOUT_INVALID",
	"PORT_FORWARD_FAILED",
	"PORT_FORWARD_TIMEOUT",
	"PREFLIGHT_ACS_JOB_INVALID",
	"PREFLIGHT_APP_SOURCE_UNSUPPORTED",
	"PREFLIGHT_ATTEMPT_ADOPTION_RUN_MISMATCH",
	"PREFLIGHT_ATTEMPT_ARCHIVE_SOURCE_MISMATCH",
	"PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED",
	"PREFLIGHT_ATTEMPT_BINDING_INVALID",
	"PREFLIGHT_ATTEMPT_EVIDENCE_MOVED",
	"PREFLIGHT_ATTEMPT_LIMIT_REACHED",
	"PREFLIGHT_ATTEMPT_ORIGIN_INVALID",
	"PREFLIGHT_ATTEMPT_ORIGIN_MOVED",
	"PREFLIGHT_ATTEMPT_ORIGIN_REUSED",
	"PREFLIGHT_ATTEMPT_STORE_FULL",
	"PREFLIGHT_ATTEMPT_STORE_INVALID",
	"PREFLIGHT_ATTEMPT_STORE_MOVED",
	"PREFLIGHT_ATTEMPT_TERMINAL_INVALID",
	"PREFLIGHT_ATTEMPT_WRITE_UNCONFIRMED",
	"PREFLIGHT_CACHE_INVALID",
	"PREFLIGHT_CLEANUP_FAILED",
	"PREFLIGHT_CLEANUP_IDENTITY_DRIFT",
	"PREFLIGHT_CLEANUP_OWNER_DRIFT",
	"PREFLIGHT_COMPUTE_DRIFT",
	"PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED",
	"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE",
	"PREFLIGHT_EGRESS_INVALID",
	"PREFLIGHT_JOB_BINDING_INVALID",
	"PREFLIGHT_JOB_HASH_INVALID",
	"PREFLIGHT_LEGACY_EVIDENCE_INVALID",
	"PREFLIGHT_LEGACY_EVIDENCE_MOVED",
	"PREFLIGHT_LEGACY_RETIREMENT_ALREADY_RESERVED",
	"PREFLIGHT_LEGACY_RETIREMENT_REQUIRES_NEW_PLAN",
	"PREFLIGHT_MEASUREMENT_TUPLE_INVALID",
	"PREFLIGHT_NETWORK_DRIFT",
	"PREFLIGHT_OUTPUT_NOT_PRIVATE",
	"PREFLIGHT_OWNER_INVALID",
	"PREFLIGHT_POD_IDENTITY_DRIFT",
	"PREFLIGHT_PORT_INVALID",
	"PREFLIGHT_PRIVATE_CLEANUP_FAILED",
	"PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED",
	"PREFLIGHT_PROTECTED_APP_DRIFT",
	"PREFLIGHT_PROTECTED_APP_UNSUPPORTED",
	"PREFLIGHT_PROTECTED_EXECUTOR_REQUIRED",
	"PREFLIGHT_PROTECTED_PLAN_DRIFT",
	"PREFLIGHT_PROTECTED_REQUEST_DRIFT",
	"PREFLIGHT_PROTECTED_TOOL_DRIFT",
	"PREFLIGHT_RESOURCE_CREATE_INVALID",
	"PREFLIGHT_RESOURCE_POLICY_DRIFT",
	"PREFLIGHT_RETAINED_ECI_JOB_INVALID",
	"PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED",
	"PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED",
	"PREFLIGHT_TARGET_INVALID",
	"PREFLIGHT_TEMPLATE_BINDING_INVALID",
	"PREFLIGHT_TEMPLATE_TRANSPORT_MISMATCH",
	"PREFLIGHT_TERMINAL_CAPACITY_DRIFT",
	"PREFLIGHT_TOPOLOGY_DRIFT",
	"PREFLIGHT_TOPOLOGY_INVALID",
	"PREFLIGHT_TRANSPORT_INVALID",
	"PREFLIGHT_TRIAL_JOB_INVALID",
	"PREFLIGHT_TRIAL_WORKER_INVALID",
	"PREVIEW_ARTIFACT_DIGEST_INVALID",
	"PREVIEW_ARTIFACT_INVALID",
	"RELAY_ORIGIN_INVALID",
	"SERVICE_TOKEN_INVALID",
	"SESSION_PLACEMENT_UNPROVEN",
	"SESSION_RUNTIME_PLACEMENT_INVALID",
	"STARTUP_RECEIPT_BINDING_INVALID",
	"TEMPLATE_EXECUTION_RENEWAL_INVALID",
	"TEMPLATE_EXECUTION_RENEWAL_TIMEOUT",
	"TEMPLATE_PLACEMENT_INVALID",
	"TEMPLATE_POD_READINESS_FAILED",
	"TEMPLATE_PREFLIGHT_FAILED",
	"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
	"TEMPLATE_REAL_MODEL_PREFLIGHT_REJECTED",
	"TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED",
	"TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW",
	"TEMPLATE_RUNTIME_REPLAY_INVALID",
	"WORKER_PLACEMENT_INVALID",
	"WORKLOAD_RESOURCE_INVALID",
]);

const nativeFailureCategories = new Map([
	["ENOENT", "NOT_FOUND"], ["EACCES", "PERMISSION_DENIED"], ["EPERM", "PERMISSION_DENIED"],
	["EEXIST", "ALREADY_EXISTS"], ["ENOSPC", "NO_SPACE"], ["ETIMEDOUT", "TIMEOUT"],
	["ECONNRESET", "CONNECTION_ERROR"], ["ECONNREFUSED", "CONNECTION_ERROR"],
	["UND_ERR_SOCKET", "CONNECTION_ERROR"], ["UND_ERR_CONNECT_TIMEOUT", "TIMEOUT"],
	// Node's own AbortError (for example from node:timers/promises) is not a DOMException.
	["ABORT_ERR", "ABORTED"],
]);

export function nativeFailureCategory(error) {
	if (error instanceof DOMException) {
		if (error.name === "TimeoutError") return "TIMEOUT";
		if (error.name === "AbortError") return "ABORTED";
		return;
	}
	if (!(error instanceof Error)) return;
	const systemCategory = nativeFailureCategories.get(error.code);
	if (systemCategory) return systemCategory;
	if (error instanceof SyntaxError) return "SYNTAX_ERROR";
	if (error instanceof TypeError) return nativeFailureCategories.get(error.cause?.code) ?? "TYPE_ERROR";
	if (Number.isInteger(error.status) && error.status !== 0) return "CHILD_EXIT";
}

const qualificationStages = new Set([
	"input-preparation", "pod-startup", "runtime-submit", "terminal-evidence", "cleanup",
]);
const qualificationNativeCodes = new Set([
	...nativeFailureCategories.values(), "ABORTED", "SYNTAX_ERROR", "TYPE_ERROR", "CHILD_EXIT", "UNKNOWN",
]);
export const qualificationLifecycleFailureCodes = new Set([
	"ACK_4405_QUALIFICATION_POD_IMAGE_MISMATCH",
	"ACK_4405_QUALIFICATION_PULL_REFERENCE_MISMATCH",
	"ACK_4405_QUALIFICATION_SCOPE_INVALID",
	"ACK_4405_QUALIFICATION_READBACK",
	"ACK_4405_QUALIFICATION_WINDOW_EXPIRED",
]);
const qualificationCode = (code) => productionTemplatePreflightFailureCodes.has(code) ||
	qualificationNativeCodes.has(code) || qualificationLifecycleFailureCodes.has(code);

function diagnosticCode(error) {
	return error instanceof Error &&
		(productionTemplatePreflightFailureCodes.has(error.message) || qualificationLifecycleFailureCodes.has(error.message))
		? error.message
		: nativeFailureCategory(error) ??
			(error?.code === "ABORT_ERR" || error?.signal ? "ABORTED" : "UNKNOWN");
}

export function qualificationFailure(stage, error, cleanup = new Map()) {
	return formatQualificationFailure(stage, diagnosticCode(error), cleanup);
}

const resourceCleanupSteps = ["create-unconfirmed", "initial-read", "identity-drift", "delete-unconfirmed",
	"readback-unconfirmed", "absence-timeout", "ledger-write"];
const qualificationCleanupSteps = new Map([
	["Pod", resourceCleanupSteps], ["Secret", resourceCleanupSteps], ["PersistentVolumeClaim", resourceCleanupSteps],
	["NetworkPolicy", resourceCleanupSteps], ["ServiceAccount", resourceCleanupSteps],
	["PrivateDirectory", ["remove"]], ["MaintenanceDirectory", ["remove"]],
]);

/** @param {Map<string, string>} cleanup */
function cleanupSuffix(cleanup) {
	const fields = [...qualificationCleanupSteps].flatMap(([resource, steps]) => {
		const step = cleanup.get(resource);
		return step && steps.includes(step) ? [resource + ":" + step] : [];
	});
	return fields.length ? " cleanup=" + fields.join(",") : "";
}

export function qualificationCleanupFailureCode(cleanup) {
	return cleanup.size === 1 && cleanup.has("PrivateDirectory")
		? "PREFLIGHT_PRIVATE_CLEANUP_FAILED" : "PREFLIGHT_CLEANUP_FAILED";
}

export function formatQualificationFailure(stage, code, cleanup = new Map()) {
	return "ACK_4405_QUALIFICATION_FAILED stage=" + stage + " code=" + code + cleanupSuffix(cleanup);
}

export function withMaintenanceDirectoryFailure(diagnostic) {
	return diagnostic + (diagnostic.includes(" cleanup=") ? "," : " cleanup=") + "MaintenanceDirectory:remove";
}

export const preflightDiagnosticMaxLength = 192;
const previewStages = new Set([...qualificationStages, "port-forward", "unknown"]);

export const previewTerminalEvidenceCodes = Object.freeze({
	runtimeFailed: "TEMPLATE_PREFLIGHT_RUNTIME_FAILED",
	runtimeUnknown: "TEMPLATE_PREFLIGHT_RUNTIME_UNKNOWN",
	runtimeCancelled: "TEMPLATE_PREFLIGHT_RUNTIME_CANCELLED",
	eventsReadFailed: "TEMPLATE_PREFLIGHT_EVENTS_READ_FAILED",
	replayInvalid: "TEMPLATE_RUNTIME_REPLAY_INVALID",
	modelFailed: "TEMPLATE_PREFLIGHT_MODEL_FACT_FAILED",
	modelUnknown: "TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN",
	modelUnknownUpstreamHttp5xx: "TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN_UPSTREAM_HTTP_5XX",
	modelUnknownTransport: "TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN_TRANSPORT",
	modelUnknownResponseValidation: "TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN_RESPONSE_VALIDATION",
	modelMissing: "TEMPLATE_PREFLIGHT_MODEL_FACT_MISSING",
	modelReadFailed: "TEMPLATE_PREFLIGHT_MODEL_FACT_READ_FAILED",
	replyMismatch: "TEMPLATE_PREFLIGHT_REPLY_MISMATCH",
	bindingInvalid: "TEMPLATE_PREFLIGHT_BINDING_INVALID",
	evidenceReadFailed: "TEMPLATE_PREFLIGHT_EVIDENCE_READ_FAILED",
	evidenceWriteFailed: "TEMPLATE_PREFLIGHT_EVIDENCE_WRITE_FAILED",
});
const previewTerminalCodes = new Set(Object.values(previewTerminalEvidenceCodes));

export class PreviewTerminalEvidenceError extends Error {
	/** @param {keyof typeof previewTerminalEvidenceCodes} kind */
	constructor(kind) {
		super(previewTerminalEvidenceCodes[kind]);
	}
}

// Decode only a complete record from a checked-out child.
function readDiagnostic(status, output, pattern, stages, allowedCode) {
	if (status !== 1 || typeof output !== "string" || output.length > preflightDiagnosticMaxLength || !output.endsWith("\n")) return;
	const line = output.slice(0, -1);
	const fields = pattern.exec(line);
	if (fields?.[0] === line && stages.has(fields[1]) && allowedCode(fields[2], fields[1]))
		return { stage: fields[1], code: fields[2] };
}

export const qualificationDiagnosticMaxLength = 384;

export function readQualificationFailure(status, stderr) {
	if (status !== 1 || typeof stderr !== "string" || stderr.length > qualificationDiagnosticMaxLength || !stderr.endsWith("\n")) return;
	const line = stderr.slice(0, -1);
	const fields = /^ACK_4405_QUALIFICATION_FAILED stage=([a-z-]+) code=([A-Z0-9_]+)(?: cleanup=([A-Za-z:,-]+))?$/u.exec(line);
	if (fields?.[0] !== line || !qualificationStages.has(fields[1]) || !qualificationCode(fields[2])) return;
	const [, stage, code, details] = fields;
	if (details === undefined) return { stage, code };
	const cleanup = new Map(details.split(",").map(entry => entry.split(":")));
	if (cleanup.has("MaintenanceDirectory") || cleanupSuffix(cleanup) !== " cleanup=" + details) return;
	const podStep = cleanup.get("Pod");
	if (podStep && podStep !== "ledger-write" &&
		[...cleanup.keys()].some(resource => resource !== "Pod" && resource !== "PrivateDirectory")) return;
	if (stage === "cleanup") {
		if (code !== qualificationCleanupFailureCode(cleanup)) return;
	} else if (code === "PREFLIGHT_CLEANUP_FAILED" || code === "PREFLIGHT_PRIVATE_CLEANUP_FAILED") return;
	return { stage, code, cleanup };
}

export function formatPreviewPreflightFailure(stage, code) {
	return "TEMPLATE_PREFLIGHT_FAILED stage=" + stage + " code=" + code;
}

export function previewPreflightFailure(stage, error) {
	if (stage === "runtime-submit" && error instanceof Error && error.message === "PREVIEW_INITIAL_DISPATCH_ORDER_UNPROVEN")
		return formatPreviewPreflightFailure(stage, error.message);
	if (stage === "terminal-evidence" && error instanceof PreviewTerminalEvidenceError)
		return formatPreviewPreflightFailure(stage, error.message);
	const code = diagnosticCode(error);
	return formatPreviewPreflightFailure(stage, qualificationLifecycleFailureCodes.has(code) ? "UNKNOWN" : code);
}

export function readPreviewPreflightFailure(status, output) {
	return readDiagnostic(status, output, /^TEMPLATE_PREFLIGHT_FAILED stage=([a-z-]+) code=([A-Z0-9_]+)$/u,
		previewStages, (code, stage) => (stage === "terminal-evidence" && previewTerminalCodes.has(code)) ||
			(stage === "runtime-submit" && code === "PREVIEW_INITIAL_DISPATCH_ORDER_UNPROVEN") ||
			productionTemplatePreflightFailureCodes.has(code) || qualificationNativeCodes.has(code));
}
