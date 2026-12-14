import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const statuses = [
	"running",
	"completed",
	"failed",
	"cancelled",
	"unknown",
] as const;
const recordedStatus = z.enum([...statuses, "missing", "other"]);
const operationPhase = z.enum([
	"intent",
	"started",
	"completed",
	"succeeded",
	"failed",
	"unknown",
	"cancelled",
	"other",
]);
const failureCode = z.enum([
	"request_rejected",
	"operation_failed",
	"dependency_unavailable",
	"response_incomplete",
	"interrupted",
	"recovery_unconfirmed",
	"other",
]);
const traceItem = z.strictObject({
	phase: z.enum(["request", "response-close"]),
	requestOrdinal: z.number().int().min(1).max(1024),
});
const driverEvidence = z.strictObject({
	read: z.enum(["observed", "missing", "invalid"]),
	status: recordedStatus,
	nativeCompletion: recordedStatus,
	phases: z.array(operationPhase).max(24),
	failureCodes: z.array(failureCode).max(24),
});
const nativeEvidence = z.strictObject({
	read: z.enum(["observed", "missing", "invalid"]),
	status: recordedStatus,
});
export const recoveryPoint = z.enum([
	"before-close",
	"after-close",
	"before-reopen",
	"first-read",
]);
export const recoverySnapshot = z.strictObject({
	scenario: z.enum(["close", "crash"]),
	point: recoveryPoint,
	driver: driverEvidence,
	nativeHistory: nativeEvidence,
	provider: z.array(traceItem).max(24),
	providerRequests: z.number().int().min(0).max(1024),
	closeResult: z.enum(["not-run", "returned", "threw"]),
	firstRead: z.enum([...statuses, "not-read", "threw", "other"]),
});
type Snapshot = z.infer<typeof recoverySnapshot>;

function fixedValue<T extends z.ZodType<string>>(
	schema: T,
	input: unknown,
	fallback: z.infer<T>,
): z.infer<T> {
	const parsed = schema.safeParse(input);
	return parsed.success ? parsed.data : fallback;
}

function status(input: unknown) {
	return fixedValue(recordedStatus, input, input == null ? "missing" : "other");
}

function readDriver(path: string, executionId: string) {
	const empty = {
		status: "missing",
		nativeCompletion: "missing",
		phases: [],
		failureCodes: [],
	} as const;
	try {
		if (statSync(path).size > 1024 * 1024)
			return { evidence: driverEvidence.parse({ ...empty, read: "invalid" }) };
		const state = JSON.parse(readFileSync(path, "utf8")) as {
			sessions: Record<
				string,
				{
					threadId?: string;
					executions?: Record<
						string,
						{ nativeTurnId?: string; status?: unknown }
					>;
					journals?: Record<
						string,
						{
							nativeCompletionStatus?: unknown;
							events?: {
								type?: string;
								payload?: { phase?: unknown; failureCode?: unknown };
							}[];
						}
					>;
				}
			>;
		};
		for (const session of Object.values(state.sessions)) {
			const execution = session.executions?.[executionId];
			if (!execution) continue;
			const journal = execution.nativeTurnId
				? session.journals?.[execution.nativeTurnId]
				: undefined;
			const operations = (journal?.events ?? []).filter(
				({ type }) => type === "operation",
			);
			return {
				threadId: session.threadId,
				turnId: execution.nativeTurnId,
				evidence: driverEvidence.parse({
					read: "observed",
					status: status(execution.status),
					nativeCompletion: status(journal?.nativeCompletionStatus),
					phases: operations
						.slice(-24)
						.map(({ payload }) =>
							fixedValue(operationPhase, payload?.phase, "other"),
						),
					failureCodes: operations
						.flatMap(({ payload }) =>
							payload?.failureCode === undefined
								? []
								: [fixedValue(failureCode, payload.failureCode, "other")],
						)
						.slice(-24),
				}),
			};
		}
		return { evidence: driverEvidence.parse({ ...empty, read: "missing" }) };
	} catch (error) {
		return {
			evidence: driverEvidence.parse({
				...empty,
				read: missingFile(error) ? "missing" : "invalid",
			}),
		};
	}
}

function missingFile(error: unknown) {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// These are the persisted v1 rollout event names in the pinned Codex protocol.
// Only records from the seed's own thread and Turn contribute to the projection.
export function projectNativeTurn(
	history: string,
	threadId: string,
	turnId: string,
): Snapshot["nativeHistory"] {
	let matched = false;
	let current: Snapshot["nativeHistory"]["status"] = "missing";
	for (const line of history.split("\n")) {
		if (!line) continue;
		const record = JSON.parse(line);
		const event = record?.payload;
		if (record?.type === "session_meta") matched = event?.id === threadId;
		if (!matched || record?.type !== "event_msg" || event?.turn_id !== turnId)
			continue;
		if (event.type === "task_started" && current === "missing")
			current = "running";
		if (event.type === "task_complete")
			current = event.error == null ? "completed" : "failed";
		if (event.type === "turn_aborted") current = "cancelled";
	}
	return {
		read: current === "missing" ? "missing" : "observed",
		status: current,
	};
}

function readNativeTurn(
	home: string,
	threadId?: string,
	turnId?: string,
): Snapshot["nativeHistory"] {
	if (!threadId || !turnId) return { read: "missing", status: "missing" };
	try {
		// The synthetic fixture owns a single bounded rollout for its seed.
		const names = readdirSync(home, {
			encoding: "utf8",
			recursive: true,
		}).filter((name) => name.endsWith(".jsonl"));
		if (names.length === 0) return { read: "missing", status: "missing" };
		if (names.length !== 1 || !names[0])
			return { read: "invalid", status: "missing" };
		const path = join(home, names[0]);
		if (statSync(path).size > 1024 * 1024)
			return { read: "invalid", status: "missing" };
		return projectNativeTurn(readFileSync(path, "utf8"), threadId, turnId);
	} catch (error) {
		return {
			read: missingFile(error) ? "missing" : "invalid",
			status: "missing",
		};
	}
}

export function recordRecoverySnapshot(input: {
	path: string;
	home: string;
	executionId: string;
	scenario: Snapshot["scenario"];
	point: Snapshot["point"];
	provider: readonly z.infer<typeof traceItem>[];
	providerRequests: number;
	closeResult: Snapshot["closeResult"];
	firstRead?: unknown;
}) {
	const output = process.env.AGENT_INFRA_CODEX_RECOVERY_EVIDENCE;
	if (!output) return;
	const driver = readDriver(input.path, input.executionId);
	const snapshot = recoverySnapshot.safeParse({
		scenario: input.scenario,
		point: input.point,
		driver: driver.evidence,
		nativeHistory: readNativeTurn(input.home, driver.threadId, driver.turnId),
		provider: input.provider.slice(-24),
		providerRequests: input.providerRequests,
		closeResult: input.closeResult,
		firstRead: fixedValue(
			recoverySnapshot.shape.firstRead,
			input.firstRead,
			input.firstRead === undefined ? "not-read" : "other",
		),
	});
	if (!snapshot.success) return;
	try {
		appendFileSync(output, JSON.stringify(snapshot.data) + "\n", { flag: "a" });
	} catch {
		// The collector reports missing evidence independently of the test status.
	}
}
