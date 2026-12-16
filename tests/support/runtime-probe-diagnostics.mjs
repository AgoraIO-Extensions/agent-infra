const probeStages = new Set([
	"orphan-process-reaping",
	"model-substitute",
	"provenance-rejection",
	"entrypoint-configuration-rejections",
	"default-turn",
	"execution-selection",
	"grant-rejections",
	"process-restart",
	"model-stop",
	"model-stop-request",
	"model-stop-close-before-confirmation",
	"model-stop-result",
	"model-stop-independent",
	"model-stop-target-open",
	"model-stop-independent-open",
	"model-stop-independent-closed",
	"model-stop-independent-release",
	"model-cancellation-request-closed",
	"model-cancellation",
	"model-cancellation-request",
	"model-cancellation-close-before-confirmation",
	"model-cancellation-result",
	"model-cancellation-status",
	"model-cancellation-restart",
	"native-sandbox-tools",
	"native-workspace-write-qualification",
	"native-sandbox-controls",
	"native-sandbox-host-start",
	"native-sandbox-host-identity",
	"native-sandbox-host-protection",
	"native-sandbox-host-liveness",
	"native-sandbox-host-restart",
	"native-sandbox-host-stop",
	"tool-probe-shell",
	"tool-probe-apply-patch",
	"tool-probe-code-mode",
	"recursive-native-storage-redaction",
	"probe-cleanup",
	// #3230：FileBridge origin 资格的固定阶段名。
	"file-bridge-origin",
	"file-bridge-origin-resolution",
	"file-bridge-startup-rejection",
	"file-bridge-session-executor",
	"file-bridge-session-startup",
	"file-bridge-session-round-trip",
	"file-bridge-exchange-rejected",
	"file-bridge-exchange-redirect",
	"file-bridge-content-redirect",
	"file-bridge-content-oversize",
	"file-bridge-content-digest",
	"file-bridge-session-stop",
	"file-bridge-agent-startup",
	"file-bridge-agent-readiness-only",
	"file-bridge-agent-round-trip",
	"file-bridge-agent-stop",
	"file-bridge-redaction",
	"file-bridge-paseo-companion",
	"file-bridge-paseo-no-browser",
	"file-bridge-paseo-readiness",
	"file-bridge-paseo-screenshot-limit",
	"file-bridge-paseo-wrong-session",
	"file-bridge-paseo-wrong-subject",
	"file-bridge-paseo-result",
	"file-bridge-paseo-restart",
	"file-bridge-paseo-recovery",
	...[
		"default",
		"selected",
		"resumed",
		"stop",
		"stop-independent",
		"stop-follow-up",
		"cancel",
		"http-401",
		"http-403",
		"http-503",
		"redirect",
		"wrong-content-type",
		"response-failed",
		"response-incomplete",
		"error-event",
		"malformed",
		"oversized",
		"unterminated",
		"post-terminal",
		"unknown-event",
		"wrong-shape",
		"extra-error",
		"nested-error",
		"credential-echo",
		"tool-probe-shell",
		"tool-probe-apply-patch",
		"tool-probe-code-mode",
	].flatMap((name) =>
		["submit", "events", "status", "failure", "stream-failure"].map(
			(suffix) => `${name}-${suffix}`,
		),
	),
]);
const progressPrefix = "RUNTIME_PROBE_STAGE ";
const fileBridgeStartupOutcomes = [
	"configuration-accepted",
	"configuration-version",
	"output-limit",
	"runtime-exited-before-ready",
	"startup-code",
	"startup-timeout",
	"unexpected-request",
];
const fileBridgeStopOutcomes = [
	"cleanup-unconfirmed",
	"forced-cleanup-confirmed",
	"port-still-open",
	"unexpected-exit",
];
const fileBridgeRoundTripOutcomes = [
	"submit-http-status",
	"submit-outcome",
	"terminal-status",
	"file-event-count",
	"file-event-payload",
	"model-requests",
	"redirect-followed",
	"fixture-violation",
	"unexpected-request",
	"round-trip-file-requests",
	"attachment-manifest",
	"event-read-http-status",
	"event-replay-response",
	"event-execution-binding",
];
const fileBridgeRejectionOutcomes = [
	"model-requests",
	"redirect-followed",
	"fixture-violation",
	"unexpected-request",
	"result-publication",
	"terminal-status",
	"turn-left-open",
	"exchange-read",
	"content-read",
	"event-read-http-status",
	"event-replay-response",
	"event-execution-binding",
];
const fileBridgeOutcomes = new Map([
	["file-bridge-origin", ["invalid-evidence"]],
	[
		"file-bridge-startup-rejection",
		[
			...fileBridgeStartupOutcomes,
			...fileBridgeStopOutcomes,
			"credentials-in-output",
		],
	],
	["file-bridge-session-startup", fileBridgeStartupOutcomes],
	["file-bridge-agent-startup", fileBridgeStartupOutcomes],
	[
		"file-bridge-session-executor",
		[
			...fileBridgeStopOutcomes,
			"startup-code",
			"startup-timeout",
			"unexpected-request",
		],
	],
	[
		"file-bridge-agent-readiness-only",
		[
			"readiness-response",
			"business-request-rejection",
			"unexpected-request",
			"model-requests",
		],
	],
	["file-bridge-session-round-trip", fileBridgeRoundTripOutcomes],
	["file-bridge-agent-round-trip", fileBridgeRoundTripOutcomes],
	["file-bridge-session-stop", fileBridgeStopOutcomes],
	["file-bridge-agent-stop", fileBridgeStopOutcomes],
	["file-bridge-redaction", ["credentials-in-output", "unexpected-request"]],
	...[
		"exchange-rejected",
		"exchange-redirect",
		"content-redirect",
		"content-oversize",
		"content-digest",
	].map((mode) => [`file-bridge-${mode}`, fileBridgeRejectionOutcomes]),
]);
const probeCodes = new Set([
	"RUNTIME_CONFIGURATION_INVALID",
	"RUNTIME_CODEX_CONFIGURATION_INVALID",
	"RUNTIME_CODEX_PROTOCOL_INVALID",
	"RUNTIME_CODEX_PROVENANCE_MISMATCH",
	"RUNTIME_CODEX_STATE_INVALID",
	"RUNTIME_CODEX_UNAVAILABLE",
	"RUNTIME_DRIVER_INVALID",
	"RUNTIME_STARTUP_FAILED",
	"RUNTIME_GENERATION_CANCELLED",
	"RUNTIME_MODEL_SELECTION_UNSUPPORTED",
	"RUNTIME_REQUEST_INVALID",
	"RUNTIME_GRANT_INVALID",
	"RUNTIME_OPERATION_CONFLICT",
	"RUNTIME_SESSION_BINDING_MISMATCH",
	"RUNTIME_SESSION_BLOCKED",
	"RUNTIME_EXECUTION_BINDING_MISMATCH",
	"RUNTIME_FENCE_STALE",
	"RUNTIME_SESSION_NOT_FOUND",
	"RUNTIME_SESSION_UNAVAILABLE",
	"RUNTIME_SESSION_REQUIRED",
	"RUNTIME_TURN_NOT_ACTIVE",
	"RUNTIME_FILE_EXCHANGE_CONFIGURATION_INVALID",
	"RUNTIME_FILE_INPUT_UNAVAILABLE",
	"RUNTIME_FILE_INPUT_REJECTED",
	"RUNTIME_TURN_NOT_SUBMITTED",
	"RUNTIME_READINESS_UNAVAILABLE",
	"RUNTIME_READINESS_GRANT_INVALID",
	"RUNTIME_ACCEPTANCE_UNKNOWN",
	"RUNTIME_INTERNAL_ERROR",
	"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
]);

export function safeRuntimeProbeFailure(stderr) {
	if (typeof stderr !== "string" || Buffer.byteLength(stderr) > 4096) return;
	let value;
	try {
		value = JSON.parse(stderr);
	} catch {
		return;
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.status !== "failed" ||
		Object.keys(value).some(
			(key) =>
				![
					"status",
					"stage",
					"startupCode",
					"httpStatus",
					"responseCode",
					"responseReason",
					"resultStatus",
					"isolationFileKind",
					"qualificationOutcome",
					"modelRequests",
					"fileBridgeRequests",
					"authenticated",
				].includes(key),
		)
	)
		return;
	const safe = { status: "failed" };
	if (probeStages.has(value.stage)) safe.stage = value.stage;
	if (fileBridgeOutcomes.get(value.stage)?.includes(value.qualificationOutcome))
		safe.qualificationOutcome = value.qualificationOutcome;
	if (
		value.stage === "native-workspace-write-qualification" &&
		[
			"timeout",
			"command-error",
			"signal",
			"unexpected-exit",
			"unexpected-output",
		].includes(value.qualificationOutcome)
	)
		safe.qualificationOutcome = value.qualificationOutcome;
	if (
		value.stage === "file-bridge-paseo-readiness" &&
		[
			"browser-evidence-missing",
			"browser-binding-mismatch",
			"browser-files-missing",
		].includes(value.qualificationOutcome)
	)
		safe.qualificationOutcome = value.qualificationOutcome;
	if (
		value.responseCode === "RUNTIME_TURN_NOT_SUBMITTED" &&
		[
			"session_preparation_failed",
			"file_input_unavailable",
			"authorization_expired",
		].includes(value.responseReason)
	)
		safe.responseReason = value.responseReason;
	if (typeof value.authenticated === "boolean")
		safe.authenticated = value.authenticated;
	if (
		["running", "completed", "failed", "cancelled"].includes(value.resultStatus)
	)
		safe.resultStatus = value.resultStatus;
	for (const key of ["startupCode", "responseCode"])
		if (probeCodes.has(value[key])) safe[key] = value[key];
	if (
		Number.isInteger(value.httpStatus) &&
		value.httpStatus >= 100 &&
		value.httpStatus <= 599
	)
		safe.httpStatus = value.httpStatus;
	if (
		Number.isInteger(value.modelRequests) &&
		value.modelRequests >= 0 &&
		value.modelRequests <= 1000
	)
		safe.modelRequests = value.modelRequests;
	if (
		Number.isInteger(value.fileBridgeRequests) &&
		value.fileBridgeRequests >= 0 &&
		value.fileBridgeRequests <= 1000
	)
		safe.fileBridgeRequests = value.fileBridgeRequests;
	if (
		[
			"native-history:rollout",
			"native-history:other-jsonl",
			"native-database",
			"other",
		].includes(value.isolationFileKind)
	)
		safe.isolationFileKind = value.isolationFileKind;
	return JSON.stringify(safe);
}

export function runtimeProbeProgressRecord(stage) {
	if (probeStages.has(stage)) return `${progressPrefix}${stage}`;
}

export function safeRuntimeProbeReport({ outcome, exitStatus, stderr }) {
	const report = {};
	if (["timeout", "startup", "signal", "exit"].includes(outcome))
		report.runnerOutcome = outcome;
	if (
		outcome === "exit" &&
		Number.isInteger(exitStatus) &&
		exitStatus > 0 &&
		exitStatus <= 255
	)
		report.exitStatus = exitStatus;
	if (typeof stderr !== "string" || Buffer.byteLength(stderr) > 16384)
		return report;
	const details = [];
	for (const line of stderr.trim().split("\n")) {
		if (line.startsWith(progressPrefix)) {
			const stage = line.slice(progressPrefix.length);
			if (probeStages.has(stage)) report.stage = stage;
		} else details.push(line);
	}
	const failure = safeRuntimeProbeFailure(details.join("\n"));
	if (!failure) return report;
	const diagnostic = JSON.parse(failure);
	return {
		...report,
		...diagnostic,
		...(report.stage && diagnostic.stage && report.stage !== diagnostic.stage
			? { lastProgressStage: report.stage }
			: {}),
	};
}

export class ProbeStepFailure extends Error {
	constructor(diagnostic) {
		super("Runtime image probe step failed");
		this.diagnostic = Object.freeze(diagnostic);
	}
}

export async function probeStep(stage, operation, details = () => ({})) {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof ProbeStepFailure) throw error;
		let fields;
		try {
			fields = details();
		} catch {
			fields = {};
		}
		const serialized = safeRuntimeProbeFailure(
			JSON.stringify({ ...fields, status: "failed", stage }),
		);
		throw new ProbeStepFailure(
			serialized ? JSON.parse(serialized) : { status: "failed" },
		);
	}
}
