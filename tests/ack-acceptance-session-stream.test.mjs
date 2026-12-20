import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import test from "node:test";
import { openAcceptanceEventStream } from "../deploy/ack/acceptance-session-stream.ts";

const executionId = "11366939-6175-4380-84f7-679822b8a422";

function reader(request) {
	return (user, path) =>
		openAcceptanceEventStream((lastEventId, receive) =>
			request(
				{
					path,
					method: "GET",
					headers: {
						cookie: user.cookie,
						accept: "text/event-stream",
						...(lastEventId ? { "last-event-id": lastEventId } : {}),
					},
				},
				receive,
			),
		);
}
const context = { executionId, sentAt: Date.now() };
const terminal = (e) =>
	e.executionId === executionId &&
	e.type === "execution.status" &&
	e.payload?.status === "completed";
async function server(t, handler) {
	const received = [];
	const local = http.createServer((req, res) => {
		received.push({
			method: req.method,
			url: req.url,
			lastEventId: req.headers["last-event-id"],
		});
		handler(req, res, received.length);
	});
	await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		local.closeAllConnections();
		return new Promise((resolve) => local.close(resolve));
	});
	const open = reader((options, callback) =>
		http.request(
			{ ...options, host: "127.0.0.1", port: local.address().port },
			callback,
		),
	);
	return { open, received };
}
async function rejected(stream, expected, timeout = 2000) {
	let captured;
	try {
		await assert.rejects(stream.wait(terminal, timeout, context), (error) => {
			captured = error;
			return error.message === expected;
		});
		return captured;
	} finally {
		stream.close();
	}
}

test("initial non-200 is HTTP failure, not SSE_WAIT_TIMEOUT", async (t) => {
	const { open } = await server(t, (_req, res) => {
		res.writeHead(503, {
			"x-trace-id": "9e07f981-1d93-4c60-8b78-f84ba4ad4761",
		});
		res.end("body-must-not-be-recorded");
	});
	await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_HTTP_STATUS",
	);
});

test("response error is classified, not SSE_WAIT_TIMEOUT", async () => {
	const open = reader((_options, callback) => {
		const req = new EventEmitter();
		req.destroy = () => {};
		req.end = () =>
			queueMicrotask(() => {
				const res = new EventEmitter();
				Object.assign(res, {
					statusCode: 200,
					headers: {},
					setEncoding() {},
					destroy() {},
					resume() {},
				});
				callback(res);
				res.emit("error", new Error("must-not-log-raw-error"));
			});
		return req;
	});
	await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_RESPONSE_ERROR",
	);
});

test("aborted response is classified, not SSE_WAIT_TIMEOUT", async (t) => {
	const { open } = await server(t, (_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.flushHeaders();
		setTimeout(() => res.destroy(), 15);
	});
	await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_RESPONSE_ABORTED",
	);
});

const event = (
	id,
	type = "text.delta",
	payload = { text: "body-must-not-be-recorded" },
) => ({
	schemaVersion: 2,
	kind: "event",
	eventId: id,
	executionId,
	conversationId: "conversation-original",
	sequence: 1,
	conversationCursor: "conversation-cursor",
	occurredAt: "2026-11-20T00:00:00Z",
	type,
	payload,
});
const frame = (value) =>
	`id: ${value.eventId}\ndata: ${JSON.stringify(value)}\n\n`;

test("HTTP failure preserves only safe status and correlation references, including failure before wait", async (t) => {
	const { open, received } = await server(t, (_req, res) => {
		res.writeHead(503, {
			"x-trace-id": "9e07f981-1d93-4c60-8b78-f84ba4ad4761",
			"x-request-id": "not-a-reference-cookie-secret",
			"set-cookie": "response-cookie-secret",
		});
		res.end("response-body-secret");
	});
	const stream = open({ cookie: "request-cookie-secret" }, "/events");
	await new Promise((resolve) => setTimeout(resolve, 25));
	const error = await rejected(stream, "SSE_HTTP_STATUS");
	assert.equal(error.sse.executionId, executionId);
	assert.equal(error.sse.sentAt, context.sentAt);
	assert.equal(error.sse.status, 503);
	assert.equal(
		error.sse.attempts[0].traceId,
		"9e07f981-1d93-4c60-8b78-f84ba4ad4761",
	);
	assert.equal(error.sse.attempts[0].requestId, null);
	assert.equal(received.length, 1);
	assert(!/cookie-secret|body-secret/u.test(JSON.stringify(error.sse)));
});

test("a real deadline is distinct from response failure and destroys the pending transport", async (t) => {
	const { open } = await server(t, (_req, res) => {
		res.writeHead(200);
		res.flushHeaders();
	});
	const stream = open({ cookie: "synthetic-cookie" }, "/events");
	const error = await rejected(stream, "SSE_WAIT_TIMEOUT", 40);
	assert.equal(error.sse.outcome, "SSE_WAIT_TIMEOUT");
	assert(error.sse.endedAt >= error.sse.deadlineAt);
	assert.equal(stream.closed, true);
	assert.equal(error.sse.reconnects, 0);
});

test("explicit client close rejects the waiter immediately", async (t) => {
	const { open } = await server(t, (_req, res) => {
		res.writeHead(200);
		res.flushHeaders();
	});
	const stream = open({ cookie: "synthetic-cookie" }, "/events");
	const waiting = rejected(stream, "SSE_CLIENT_CLOSED");
	setTimeout(() => stream.close(), 10);
	const error = await waiting;
	assert.equal(error.sse.executionId, executionId);
	assert.equal(error.sse.reconnects, 0);
});

test("EOF resumes only the confirmed frame, ignores a partial cursor, and completes the same Execution without POST", async (t) => {
	const { open, received } = await server(t, (_req, res, index) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (index === 1)
			res.end(
				frame(event("event-confirmed")) +
					'id: not-confirmed\ndata: {"kind":"event"',
			);
		else
			res.write(
				frame(
					event("event-terminal", "execution.status", { status: "completed" }),
				),
			);
	});
	const stream = open({ cookie: "request-cookie-secret" }, "/events");
	try {
		const result = await stream.wait(terminal, 2000, context);
		assert.equal(result.executionId, executionId);
		assert.deepEqual(
			received.map((r) => r.method),
			["GET", "GET"],
		);
		assert.deepEqual(
			received.map((r) => r.lastEventId),
			[undefined, "event-confirmed"],
		);
		assert(received.every((r) => r.url === "/events"));
		const safe = stream.diagnostics();
		assert.equal(safe.reconnects, 1);
		assert.equal(safe.outcome, "SSE_MATCHED");
		assert.equal(safe.confirmedCursor, "event-terminal");
		assert.equal(safe.frames.length, 2);
		assert(
			safe.frames.every(
				(f) => Number.isFinite(f.receivedAt) && f.receivedAt >= safe.startedAt,
			),
		);
		assert(
			!/body-must-not-be-recorded|cookie-secret|not-confirmed/u.test(
				JSON.stringify(safe),
			),
		);
		assert(
			!JSON.stringify(stream.events).includes("body-must-not-be-recorded"),
		);
	} finally {
		stream.close();
	}
});

test("cursor_expired after reconnect is a gap, never permission to adopt a server reset cursor", async (t) => {
	const { open, received } = await server(t, (_req, res, index) => {
		res.writeHead(200);
		res.end(
			index === 1
				? frame(event("event-confirmed"))
				: `data: ${JSON.stringify({ kind: "control", type: "timeline.reload", reason: "cursor_expired", resumeCursor: "server-reset-not-confirmed" })}\n\n`,
		);
	});
	const error = await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_CURSOR_EXPIRED",
	);
	assert.equal(error.sse.confirmedCursor, "event-confirmed");
	assert.equal(error.sse.reloads, 1);
	assert.equal(error.sse.reconnects, 1);
	assert.equal(received.length, 2);
	assert(!JSON.stringify(error.sse).includes("server-reset-not-confirmed"));
});

test("non-200 on a resumed connection preserves failure, original Execution, and prior confirmed cursor", async (t) => {
	const { open, received } = await server(t, (_req, res, index) => {
		if (index === 1) {
			res.writeHead(200);
			res.end(frame(event("event-confirmed")));
		} else {
			res.writeHead(503);
			res.end("not-recorded");
		}
	});
	const error = await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_HTTP_STATUS",
	);
	assert.equal(error.sse.status, 503);
	assert.equal(error.sse.executionId, executionId);
	assert.equal(error.sse.reconnects, 1);
	assert.equal(error.sse.confirmedCursor, "event-confirmed");
	assert.equal(received.length, 2);
});

test("endless EOF is bounded to three GET reconnects, never another message", async (t) => {
	const { open, received } = await server(t, (_req, res) => {
		res.writeHead(200);
		res.end(frame(event("event-confirmed")));
	});
	const error = await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_RESPONSE_ENDED",
		3000,
	);
	assert.equal(error.sse.reconnects, 3);
	assert.equal(error.sse.attempts.length, 4);
	assert.equal(received.length, 4);
	assert(received.every((r) => r.method === "GET"));
});

test("request errors do not log arbitrary exception details or retry without a confirmed cursor", async () => {
	let calls = 0;
	const open = reader(() => {
		calls++;
		const req = new EventEmitter();
		req.destroy = () => {};
		req.end = () =>
			queueMicrotask(() =>
				req.emit(
					"error",
					Object.assign(new Error("credential-secret-error"), {
						code: "ECONNRESET",
						extra: "key-secret",
					}),
				),
			);
		return req;
	});
	const error = await rejected(
		open({ cookie: "cookie-secret" }, "/events"),
		"SSE_REQUEST_ERROR",
	);
	assert.equal(calls, 1);
	assert.equal(error.sse.attempts[0].causeCode, "ECONNRESET");
	assert(
		!/credential-secret|key-secret|cookie-secret/u.test(
			JSON.stringify(error.sse),
		),
	);
});

test("authorization revocation stops rather than reconnecting as a new business request", async (t) => {
	const { open, received } = await server(t, (_req, res) => {
		res.writeHead(200);
		res.end(
			`data: ${JSON.stringify({ kind: "control", type: "authorization.revoked" })}\n\n`,
		);
	});
	const error = await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_AUTHORIZATION_REVOKED",
	);
	assert.equal(received.length, 1);
	assert.equal(error.sse.reconnects, 0);
});

test("Last-Event-ID keeps the protocol's opaque characters unchanged", async (t) => {
	const cursor = "opaque+cursor/value=";
	const { open, received } = await server(t, (_req, res, index) => {
		res.writeHead(200);
		if (index === 1) res.end(frame(event(cursor)));
		else
			res.write(
				frame(event("terminal", "execution.status", { status: "completed" })),
			);
	});
	const stream = open({ cookie: "synthetic-cookie" }, "/events");
	try {
		await stream.wait(terminal, 2000, context);
		assert.equal(received[1].lastEventId, cursor);
	} finally {
		stream.close();
	}
});

test("invalid parsed metadata cannot advance the confirmed cursor", async (t) => {
	const { open } = await server(t, (_req, res) => {
		res.writeHead(200);
		res.write(
			frame({
				...event("untrusted-cursor", "execution.status"),
				payload: { status: "body-secret-not-a-status" },
			}),
		);
	});
	const error = await rejected(
		open({ cookie: "synthetic-cookie" }, "/events"),
		"SSE_FRAME_INVALID",
	);
	assert.equal(error.sse.confirmedCursor, null);
	assert(!JSON.stringify(error.sse).includes("body-secret-not-a-status"));
});

test("synchronous transport failure is safe and never escapes as raw exception text", async () => {
	const open = reader(() => {
		throw new Error("credential-secret-transport-error");
	});
	const error = await rejected(
		open({ cookie: "cookie-secret" }, "/events"),
		"SSE_REQUEST_ERROR",
	);
	assert.equal(error.sse.reconnects, 0);
	assert(!JSON.stringify(error).includes("credential-secret-transport-error"));
});

test("aborted recovery retains its cause and the original deadline rather than resetting it", async (t) => {
	const { open, received } = await server(t, (_req, res, index) => {
		res.writeHead(200);
		res.flushHeaders();
		if (index === 1) {
			res.write(frame(event("event-confirmed")));
			setTimeout(() => res.destroy(), 15);
		}
	});
	const stream = open({ cookie: "synthetic-cookie" }, "/events");
	const error = await rejected(stream, "SSE_WAIT_TIMEOUT", 650);
	assert.equal(error.sse.reconnects, 1);
	assert.equal(received.length, 2);
	assert.equal(error.sse.attempts[0].outcome, "SSE_RESPONSE_ABORTED");
	assert.equal(error.sse.attempts[1].outcome, "SSE_WAIT_TIMEOUT");
	assert.equal(error.sse.confirmedCursor, "event-confirmed");
	assert(error.sse.attempts[1].startedAt < error.sse.deadlineAt);
	assert(error.sse.endedAt >= error.sse.deadlineAt);
});

test("response error recovery keeps the original error classification and succeeds from the confirmed cursor", async () => {
	const calls = [];
	const open = reader((options, callback) => {
		calls.push(options);
		const index = calls.length;
		const req = new EventEmitter();
		req.destroy = () => {};
		req.end = () =>
			queueMicrotask(() => {
				const res = new EventEmitter();
				Object.assign(res, {
					statusCode: 200,
					headers: {},
					setEncoding() {},
					destroy() {},
					resume() {},
				});
				callback(res);
				res.emit(
					"data",
					frame(
						index === 1
							? event("event-confirmed")
							: event("terminal", "execution.status", { status: "completed" }),
					),
				);
				if (index === 1)
					res.emit("error", new Error("must-not-record-response-error"));
			});
		return req;
	});
	const stream = open({ cookie: "synthetic-cookie" }, "/events");
	try {
		await stream.wait(terminal, 2000, context);
		assert.equal(calls.length, 2);
		assert.equal(calls[1].headers["last-event-id"], "event-confirmed");
		assert.equal(
			stream.diagnostics().attempts[0].outcome,
			"SSE_RESPONSE_ERROR",
		);
		assert.equal(stream.diagnostics().outcome, "SSE_MATCHED");
		assert(
			!JSON.stringify(stream.diagnostics()).includes(
				"must-not-record-response-error",
			),
		);
	} finally {
		stream.close();
	}
});

test("split CRLF frames are confirmed only after the complete delimiter", async (t) => {
	const { open } = await server(t, (_req, res) => {
		res.writeHead(200);
		res.write("id: terminal\r");
		setTimeout(() => {
			res.write(
				`\ndata: ${JSON.stringify(event("terminal", "execution.status", { status: "completed" }))}\r\n\r`,
			);
			setTimeout(() => res.write("\n"), 5);
		}, 5);
	});
	const stream = open({ cookie: "synthetic-cookie" }, "/events");
	try {
		await stream.wait(terminal, 2000, context);
		assert.equal(stream.diagnostics().frames.length, 1);
		assert.equal(stream.diagnostics().confirmedCursor, "terminal");
	} finally {
		stream.close();
	}
});
