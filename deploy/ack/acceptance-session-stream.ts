export type AcceptanceEventRequest = {
	on(event: "error", listener: (error: unknown) => void): unknown;
	end(): unknown;
	destroy(): unknown;
};
type EventResponse = {
	statusCode?: number;
	headers: Record<string, unknown>;
	complete?: boolean;
	on(event: "data", listener: (chunk: string) => void): unknown;
	on(event: "error", listener: (error: unknown) => void): unknown;
	on(event: "aborted" | "end" | "close", listener: () => void): unknown;
	setEncoding(encoding: "utf8"): unknown;
	resume(): unknown;
	destroy(): unknown;
};
export type AcceptanceEventConnect = (
	cursor: string | undefined,
	receive: (response: EventResponse) => void,
) => AcceptanceEventRequest;

const eventTypes = new Set([
	"text.delta", "reasoning.delta", "execution.status", "execution.detail", "execution.operation",
	"result.file", "conversation.error", "model.selection.fell_back", "timeline.reload", "heartbeat", "authorization.revoked",
]);
const executionStatuses = ["waiting", "submitted", "processing", "completed", "failed", "cancelled", "unknown"] as const;
type ExecutionStatus = typeof executionStatuses[number];
type ObservedEvent = {
	eventId: string;
	executionId: string;
	type: string;
	receivedAt: number;
	payload?: { status: ExecutionStatus };
};
type Waiter = {
	test: (event: ObservedEvent) => boolean;
	resolve: (event: ObservedEvent) => void;
	reject: (reason: Error) => void;
};
type Attempt = {
	startedAt: number;
	cursor: string | null;
	status: number | null;
	traceId: string | null;
	requestId: string | null;
	endedAt?: number;
	outcome?: string;
	causeCode?: string;
};
export type AcceptanceSseDiagnostics = {
	status: number | null; executionId: string | null; startedAt: number; sentAt: number | null;
	deadlineAt: number | null; endedAt: number | null; outcome: string;
	confirmedCursor: string | null; cursorKind: "Last-Event-ID"; reconnects: number; reconnectLimit: number; reloads: number;
	attempts: Attempt[]; frames: { receivedAt: number; type: string }[];
};

export class AcceptanceSseError extends Error {
	readonly sse: AcceptanceSseDiagnostics;
	constructor(code: string, diagnostics: AcceptanceSseDiagnostics) {
		super(code);
		this.sse = diagnostics;
	}
}

const causeCodes = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
const submissionStops = new Set(["SSE_AUTHORIZATION_REVOKED", "SSE_CURSOR_EXPIRED", "SSE_RELOAD_REQUIRED"]);
const maxReconnects = 3;
const reference = (value: unknown): value is string => typeof value === "string" && value.length > 0 && !/[\r\n\0]/u.test(value);
const trace = (value: unknown) => typeof value === "string" &&
	/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.test(value) ? value : null;
const safeType = (value: unknown) => typeof value === "string" && eventTypes.has(value) ? value : "other";

/** Read conversation SSE and allow only bounded GET resume at a fully validated frame. */
export function openAcceptanceEventStream(open: AcceptanceEventConnect, conversationId?: string) {
	const startedAt = Date.now();
	const attempts: Attempt[] = [];
	const frames: { receivedAt: number; type: string }[] = [];
	const events: ObservedEvent[] = [];
	const seen = new Set<string>();
	const waiters: Waiter[] = [];
	let status: number | null = null;
	let reconnects = 0;
	let reloads = 0;
	let closed = false;
	let lastEventId: string | undefined;
	let current: AcceptanceEventRequest | undefined;
	let response: EventResponse | undefined;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let failure: { code: string; at: number } | undefined;
	let executionId: string | undefined;
	let sentAt: number | undefined;
	let deadlineAt: number | undefined;
	let matchedAt: number | undefined;

	function diagnostics(): AcceptanceSseDiagnostics {
		return {
			status, executionId: executionId ?? null, startedAt, sentAt: sentAt ?? null,
			deadlineAt: deadlineAt ?? null, endedAt: failure?.at ?? matchedAt ?? null,
			outcome: matchedAt === undefined ? failure?.code ?? "waiting" : "SSE_MATCHED",
			confirmedCursor: lastEventId ?? null, cursorKind: "Last-Event-ID", reconnects, reconnectLimit: maxReconnects, reloads,
			attempts: attempts.map(item => ({ ...item })), frames: frames.map(item => ({ ...item })),
		};
	}
	const error = (code: string) => new AcceptanceSseError(code, diagnostics());

	function fail(code: string) {
		if (closed) return;
		failure = { code, at: Date.now() };
		const attempt = attempts.at(-1);
		if (attempt && attempt.endedAt === undefined) Object.assign(attempt, { endedAt: failure.at, outcome: code });
		closed = true;
		clearTimeout(reconnectTimer);
		current?.destroy();
		response?.destroy();
		for (const waiter of waiters.splice(0)) waiter.reject(error(code));
	}

	function connect(reconnecting = false) {
		if (closed) return;
		if (deadlineAt !== undefined && Date.now() >= deadlineAt) return fail("SSE_WAIT_TIMEOUT");
		if (reconnecting) reconnects++;
		let buffer = "";
		let finished = false;
		let activeRequest: AcceptanceEventRequest | undefined;
		let activeResponse: EventResponse | undefined;
		const attempt: Attempt = { startedAt: Date.now(), cursor: lastEventId ?? null, status: null, traceId: null, requestId: null };
		attempts.push(attempt);

		function finish(code: string, retryable: boolean, cause?: unknown) {
			if (finished || closed) return;
			finished = true;
			Object.assign(attempt, { endedAt: Date.now(), outcome: code });
			const nativeCode = (cause as { code?: unknown } | undefined)?.code;
			if (typeof nativeCode === "string" && causeCodes.has(nativeCode)) attempt.causeCode = nativeCode;
			if (!retryable || !lastEventId || reconnects >= maxReconnects) return fail(code);
			activeRequest?.destroy();
			activeResponse?.destroy();
			reconnectTimer = setTimeout(() => connect(true), 500);
		}

		function receive(res: EventResponse) {
			if (finished || closed) { res.destroy(); return; }
			response = activeResponse = res;
			status = res.statusCode ?? null;
			Object.assign(attempt, { status, traceId: trace(res.headers["x-trace-id"]), requestId: trace(res.headers["x-request-id"]) });
			res.on("error", cause => finish("SSE_RESPONSE_ERROR", true, cause));
			res.on("aborted", () => finish("SSE_RESPONSE_ABORTED", true));
			res.on("end", () => finish("SSE_RESPONSE_ENDED", true));
			res.on("close", () => { if (!res.complete) finish("SSE_RESPONSE_ABORTED", true); });
			if (status !== 200) { res.resume(); finish("SSE_HTTP_STATUS", false); return; }
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				if (finished || closed) return;
				if (deadlineAt !== undefined && Date.now() >= deadlineAt) return fail("SSE_WAIT_TIMEOUT");
				buffer = (buffer + chunk).replaceAll("\r\n", "\n");
				if (buffer.length > 1_048_576) return finish("SSE_FRAME_INVALID", false);
				for (let index = buffer.indexOf("\n\n"); index >= 0; index = buffer.indexOf("\n\n")) {
					const lines = buffer.slice(0, index).split("\n");
					buffer = buffer.slice(index + 2);
					const receivedAt = Date.now();
					const id = lines.find(line => line.startsWith("id:"))?.slice(3).trim();
					const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
					if (!data) { frames.push({ receivedAt, type: "comment" }); continue; }
					let event: { kind?: unknown; type?: unknown; eventId?: unknown; executionId?: unknown; conversationId?: unknown; reason?: unknown;
						payload?: { status?: unknown } };
					try { event = JSON.parse(data); } catch { return finish("SSE_FRAME_INVALID", false); }
					if (!event || typeof event !== "object") return finish("SSE_FRAME_INVALID", false);
					frames.push({ receivedAt, type: safeType(event.type) });
					if (event.kind === "control" && event.type === "timeline.reload") {
						reloads++;
						return finish(event.reason === "cursor_expired" ? "SSE_CURSOR_EXPIRED" : "SSE_RELOAD_REQUIRED", false);
					}
					if (event.kind === "control" && event.type === "authorization.revoked")
						return finish("SSE_AUTHORIZATION_REVOKED", false);
					if (event.kind !== "event") continue;
					if (!reference(event.eventId) || typeof event.executionId !== "string" || typeof event.type !== "string" ||
						(conversationId !== undefined && event.conversationId !== conversationId) ||
						(id && id !== event.eventId)) return finish("SSE_FRAME_INVALID", false);
					if (!reference(id)) return finish("SSE_CURSOR_INVALID", false);
					const executionStatus = event.type === "execution.status"
						? executionStatuses.find(value => value === event.payload?.status) : undefined;
					if (event.type === "execution.status" && !executionStatus) return finish("SSE_FRAME_INVALID", false);
					lastEventId = id;
					if (seen.has(id)) continue;
					seen.add(id);
					const observed = {
						eventId: id, executionId: event.executionId, type: safeType(event.type), receivedAt,
						...(executionStatus ? { payload: { status: executionStatus } } : {}),
					};
					events.push(observed);
					for (const waiter of [...waiters]) if (waiter.test(observed)) {
						waiters.splice(waiters.indexOf(waiter), 1);
						matchedAt = receivedAt;
						waiter.resolve(observed);
					}
				}
			});
		}

		try {
			current = activeRequest = open(lastEventId, receive);
			current.on("error", cause => finish("SSE_REQUEST_ERROR", true, cause));
			if (finished || closed) current.destroy();
			else current.end();
		} catch (cause) {
			finish("SSE_REQUEST_ERROR", false, cause);
		}
	}

	function wait(test: Waiter["test"], timeoutMs: number, context: { executionId?: string; sentAt?: number } = {}) {
		return new Promise<ObservedEvent>((resolve, reject) => {
			executionId = context.executionId;
			sentAt = context.sentAt;
			const deadline = Date.now() + timeoutMs;
			deadlineAt = deadline;
			const found = events.find(test);
			if (found) { matchedAt = found.receivedAt; resolve(found); return; }
			if (failure) { reject(error(failure.code)); return; }
			let timer: ReturnType<typeof setTimeout>;
			const expire = () => {
				const remaining = deadline - Date.now();
				if (remaining > 0) timer = setTimeout(expire, remaining);
				else fail("SSE_WAIT_TIMEOUT");
			};
			timer = setTimeout(expire, timeoutMs);
			waiters.push({ test,
				resolve: event => { clearTimeout(timer); resolve(event); },
				reject: reason => { clearTimeout(timer); reject(reason); },
			});
		});
	}

	function throwIfSubmissionBlocked(submissionTime?: number) {
		if (!failure || (submissionTime === undefined && !submissionStops.has(failure.code))) return;
		sentAt = submissionTime;
		throw error(failure.code);
	}

	connect();
	return { events: events as readonly ObservedEvent[], wait, diagnostics, throwIfSubmissionBlocked,
		get closed() { return closed; },
		close: () => fail("SSE_CLIENT_CLOSED"),
	};
}
