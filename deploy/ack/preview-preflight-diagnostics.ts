import { fstatSync, lstatSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

// These allowlists describe the existing attempt log format, including retained runner versions.
const stages = new Set([
	"configuration", "ack-pod-image-source-check", "runtime-configuration-check", "signer-load",
	"private-inputs-check", "turn-request-schema", "sign-and-verify", "private-key-context-schema",
	"actual-runtime-submit", "original-runtime-submit-unconfirmed", "actual-runtime-events",
	"sdk-session-readback", "evidence-write",
]);
const modelFailures = new Set([
	"authorization_denied", "authorization_unavailable", "dependency_unavailable", "request_rejected",
	"response_incomplete", "operation_failed", "persistence_unavailable", "interrupted", "recovery_unconfirmed",
]);
const protocolCodes = new Set(["RUNTIME_REQUEST_INVALID", "RUNTIME_GRANT_EXPIRED", "RUNTIME_SESSION_UNAVAILABLE"]);
const terminalCodes = new Set([
	"ACK_TEMPLATE_PREFLIGHT_FAILED", "TEMPLATE_PREFLIGHT_FAILED", "TEMPLATE_POD_READINESS_FAILED",
	"PORT_FORWARD_FAILED", "PORT_FORWARD_TIMEOUT", "PREFLIGHT_NETWORK_DRIFT", "PREFLIGHT_TARGET_INVALID",
	"PREFLIGHT_TOPOLOGY_DRIFT", "CAPACITY_MEASUREMENT_INVALID", "PREFLIGHT_CLEANUP_FAILED",
]);
const templates = new Set(["codex", "claude", "opencode", "pi"]);

type AttemptDetails = {
	code: string;
	checkpoint?: string;
	runnerCode?: string;
	stage?: string;
	lastHttpStatus?: number;
	lastProtocolCode?: string;
	modelPhase?: string;
	failureCode?: string;
	durationMs?: number;
	runtimeStatus?: string;
	completedStatus?: string;
	eventCode?: string;
};

const known = (value: unknown, allowed: ReadonlySet<string>): value is string =>
	typeof value === "string" && allowed.has(value);

function hasPrivateCommandLog(path: string) {
	const uid = process.getuid?.();
	if (!isAbsolute(path) || uid === undefined) return false;
	try {
		const expected = lstatSync(path, { bigint: true });
		return expected.isFile() && [1, 2].every(fd => {
			const actual = fstatSync(fd, { bigint: true });
			return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino &&
				actual.uid === BigInt(uid) && actual.nlink === 1n && (actual.mode & 0o7777n) === 0o600n;
		});
	} catch {
		return false;
	}
}

function attemptDetails(output: Buffer): AttemptDetails {
	const start = Math.max(0, output.length - 64 * 1024);
	const lines = output.toString("utf8", start).trimEnd().split("\n");
	if (start > 0 && output[start - 1] !== 0x0a) lines.shift();
	const last = lines.at(-1);
	const details: AttemptDetails = { code: known(last, terminalCodes) ? last : "ACK_TEMPLATE_PREFLIGHT_FAILED" };
	for (const line of lines) {
		if (!line.startsWith("{")) continue;
		let row: Record<string, unknown>;
		try {
			row = JSON.parse(line);
		} catch {
			continue;
		}
		if (row.stage === "grant-host-clock" || row.stage === "reply-check") details.checkpoint = row.stage;
		if (row.status === "failed" && row.code === "TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED") {
			details.runnerCode = row.code;
			if (known(row.stage, stages)) details.stage = row.stage;
			if (typeof row.lastHttpStatus === "number" && Number.isInteger(row.lastHttpStatus) &&
				row.lastHttpStatus >= 100 && row.lastHttpStatus <= 599) details.lastHttpStatus = row.lastHttpStatus;
			if (known(row.lastProtocolCode, protocolCodes)) details.lastProtocolCode = row.lastProtocolCode;
		}
		if (row.eventType === "operation" && row.kind === "model" && (row.phase === "failed" || row.phase === "unknown")) {
			details.modelPhase = row.phase;
			if (known(row.failureCode, modelFailures)) details.failureCode = row.failureCode;
			if (typeof row.durationMs === "number" && Number.isSafeInteger(row.durationMs) && row.durationMs >= 0)
				details.durationMs = row.durationMs;
		}
		if (row.runtimeStatus === "failed" || row.runtimeStatus === "cancelled" || row.runtimeStatus === "unknown")
			details.runtimeStatus = row.runtimeStatus;
		if (row.completedStatus === "failed" || row.completedStatus === "cancelled")
			details.completedStatus = row.completedStatus;
		if (row.eventType === "error" && (row.code === "RUNTIME_EXECUTION_FAILED" || row.code === "RUNTIME_DEPENDENCY_UNAVAILABLE"))
			details.eventCode = row.code;
	}
	return details;
}

/** Preview callers supply their private command log explicitly. */
export function startPreviewAttempt(logPath: string | undefined, template: unknown, attempt: number) {
	if (!logPath || !hasPrivateCommandLog(logPath)) return;
	const base = {
		kind: "template-preflight-attempt",
		template: known(template, templates) ? template : undefined,
		attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : undefined,
	};
	// Use the inherited descriptor to share its file offset with the lifecycle writer.
	const write = (fields: object) => writeFileSync(1, JSON.stringify({ ...base, ...fields }) + "\n");
	const started = performance.now();
	write({ status: "started" });
	return (result: { signal?: string | null; status: number | null }, output: Buffer) => {
		if (!hasPrivateCommandLog(logPath)) return;
		const elapsedMs = Math.round(performance.now() - started);
		const { code, ...details } = attemptDetails(output);
		const status = result.signal ? "interrupted" : result.status === 0 ? "passed" : "failed";
		write({ status, elapsedMs, ...details, code: status === "passed" ? undefined : code });
	};
}
