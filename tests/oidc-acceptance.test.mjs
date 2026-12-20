import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import {
	acceptanceCancellation,
	closeAcceptanceBrowsers,
} from "../deploy/ack/acceptance-lifecycle.ts";
import { openAcceptanceEventStream } from "../deploy/ack/acceptance-session-stream.ts";
import {
	browserCall,
	browserStreamRequest,
	oidcAcceptanceTransport,
	signInEmployee,
} from "../deploy/ack/oidc-acceptance.ts";

test("browser SSE delivers only the bound main-frame response and closes the isolated page on completion", async () => {
	const origin = "https://example.invalid";
	const contexts = [];
	const opens = [];
	const closed = [];
	const hosted = [];
	const foreign = { url: () => "https://unrelated.invalid/" };
	const browser = {
		newContext: async (options) => {
			contexts.push(options);
			const newPage = async (startingUrl = origin) => {
				const pageId = opens.length;
				opens.push(pageId);
				let url = startingUrl;
				let send;
				let pendingPopup;
				const main = { url: () => url };
				const nested = { url: main.url };
				return {
					bringToFront: async () => {},
					goto: async (next) => {
						url = next;
					},
					waitForURL: async (check) =>
						assert.equal(check(new URL(origin)), true),
					url: main.url,
					waitForEvent: (event, { predicate }) => {
						assert.equal(event, "popup");
						const result = Promise.withResolvers();
						pendingPopup = { predicate, result };
						return result.promise;
					},
					mainFrame: () => main,
					exposeBinding: async (_name, binding) => {
						send = binding;
					},
					evaluate: async (_callback, options) => {
						if (pendingPopup) {
							const { predicate, result } = pendingPopup;
							pendingPopup = undefined;
							assert.equal(
								predicate({ url: () => "about:blank#unrelated" }),
								false,
							);
							const popup = await newPage(options.document);
							assert.equal(predicate(popup), true);
							result.resolve(popup);
							return;
						}
						if (!options.url) return options.document === url;
						if (pageId === 1)
							return {
								status: 200,
								headers: {},
								json: { user: { userId: "employee-a" } },
							};
						assert.equal(options.cursor, "confirmed");
						send({ frame: nested }, { type: "headers", status: 403 });
						send(
							{ frame: main },
							{ type: "headers", status: 200, requestId: "public-request" },
						);
						send({ frame: foreign }, { type: "chunk", text: "ignore" });
						send({ frame: main }, { type: "chunk", text: "visible" });
						send({ frame: main }, { type: "headers", status: 403 });
					},
					close: async () => {
						closed.push(pageId);
					},
				};
			};
			return { newPage };
		},
		close: async () => {
			closed.push("browser");
		},
	};
	const chromium = { launch: async () => assert.fail("local launch") };
	const desktop = {
		launch: async (options) => {
			hosted.push(options);
			return browser;
		},
		signedIn: (name) => hosted.push(name),
		close: async () => {
			closed.push("desktop");
		},
	};
	const browsers = [];
	const employee = await signInEmployee({
		chromium,
		origin,
		name: "other",
		address: "192.0.2.1",
		expectedUserId: "employee-a",
		desktop,
		browsers,
	});
	assert.deepEqual(hosted, [
		{ chromium, name: "other", address: "192.0.2.1" },
		"other",
	]);
	assert.deepEqual(contexts, [
		{ viewport: { width: 390, height: 844 }, serviceWorkers: "block" },
	]);
	const chunks = [];
	let headers = 0;
	let result;
	const ready = new Promise((resolve, reject) => {
		const request = browserStreamRequest(
			employee.context,
			origin,
			"/events",
			"confirmed",
			(response) => {
				headers++;
				result = response;
				response.on("data", (chunk) => chunks.push(chunk.toString()));
				response.on("end", resolve);
			},
		);
		request.on("error", reject);
		request.end();
		request.end();
	});
	await ready;
	assert.equal(headers, 1);
	assert.deepEqual(chunks, ["visible"]);
	assert.equal(result.statusCode, 200);
	assert.equal(result.complete, true);
	assert.equal(result.headers["x-request-id"], "public-request");
	const unused = browserStreamRequest(
		employee.context,
		origin,
		"/events",
		undefined,
		() => assert.fail("closed stream started"),
	);
	unused.destroy();
	unused.end();
	await closeAcceptanceBrowsers(browsers, desktop, {});
	assert.deepEqual(opens, [0, 1, 2]);
	assert.deepEqual(closed, [2, "browser", "desktop"]);
});

const realBrowser = process.env.AGENT_INFRA_TEST_REAL_OIDC_BROWSER === "1";
const requireFromWeb = createRequire(
	new URL("../apps/web/package.json", import.meta.url),
);
const frame = (eventId, type) =>
	`id: ${eventId}\ndata: ${JSON.stringify({
		kind: "event",
		eventId,
		type,
		conversationId: "conversation-fixture",
		executionId: "execution-fixture",
		...(type === "execution.status" && { payload: { status: "completed" } }),
	})}\n\n`;

async function loopback(t, serve) {
	const server = createServer(serve);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	return `http://127.0.0.1:${server.address().port}`;
}

test("isolated employees keep browser Cookie state while the existing SSE parser resumes and closes", {
	skip: !realBrowser,
	timeout: 45_000,
}, async (t) => {
	const { chromium } = requireFromWeb("@playwright/test");
	const launcher = {
		launch: (options) =>
			chromium.launch({
				...options,
				headless: true,
				args: [...options.args, "--no-proxy-server"],
			}),
	};
	const browsers = [];
	let loginAs = "owner";
	let parallelStarts = 0;
	let redirectHits = 0;
	let redirectSession = false;
	const otherOrigin = await loopback(t, (_req, res) => {
		redirectHits++;
		res.end();
	});
	const streamRequests = [];
	const streamClosed = Promise.withResolvers();
	const readStarted = Promise.withResolvers();
	const readClosed = Promise.withResolvers();
	const writeStarted = Promise.withResolvers();
	const releaseWrite = Promise.withResolvers();
	const origin = await loopback(t, (req, res) => {
		const role = req.headers.cookie?.match(
			/(?:^|; )fixture-session=(owner|other)(?:;|$)/u,
		)?.[1];
		const response = (value, status = 200) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		if (req.url === "/auth/oidc/login") {
			res.writeHead(303, {
				location: "/",
				"set-cookie": `fixture-session=${loginAs}; HttpOnly; Path=/; SameSite=Lax`,
			});
			return res.end();
		}
		if (req.url === "/") {
			res.writeHead(200, { "content-type": "text/html" });
			return res.end("<!doctype html>");
		}
		if (req.url === "/api/v1/session") {
			if (redirectSession) {
				res.writeHead(302, { location: otherOrigin });
				return res.end();
			}
			return role
				? response({ user: { userId: role + "-employee" } })
				: response({}, 401);
		}
		if (req.url === "/redirect") {
			res.writeHead(302, { location: otherOrigin });
			return res.end();
		}
		if (req.url === "/slow") return;
		if (req.url === "/cancel-read") {
			readStarted.resolve();
			res.once("close", readClosed.resolve);
			return;
		}
		if (req.url === "/slow-write") {
			writeStarted.resolve();
			void releaseWrite.promise.then(() => response({}, 202));
			return;
		}
		if (req.url === "/events") {
			streamRequests.push([role, req.method, req.headers["last-event-id"]]);
			if (role !== "owner") return response({}, 403);
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"x-request-id": "f".repeat(32),
			});
			if (!req.headers["last-event-id"])
				return res.end(frame("cursor-1", "text.delta"));
			res.write(frame("cursor-2", "execution.status"));
			res.once("close", streamClosed.resolve);
			return;
		}
		if (req.url === "/parallel-events") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			return res.end(frame("parallel-" + ++parallelStarts, "execution.status"));
		}
		response({}, 404);
	});
	t.after(() => closeAcceptanceBrowsers(browsers, undefined, {}));
	const signIn = (name) =>
		signInEmployee({
			chromium: launcher,
			origin,
			name,
			expectedUserId: name + "-employee",
			browsers,
			address: "127.0.0.1",
		});
	const owner = await signIn("owner");
	loginAs = "other";
	const other = await signIn("other");
	await assert.rejects(
		signIn("owner"),
		/^Error: ACCEPTANCE_EMPLOYEE_MISMATCH$/u,
	);
	redirectSession = true;
	await assert.rejects(
		signIn("other"),
		/^Error: ACCEPTANCE_COMPANY_SIGN_IN_INCOMPLETE$/u,
	);
	redirectSession = false;
	const transport = oidcAcceptanceTransport(origin);
	assert.throws(
		() =>
			transport.authenticatedHeaders({
				...owner,
				requestPage: other.requestPage,
			}),
		/ACCEPTANCE_ORIGIN_INVALID/u,
	);
	const request = (user, method, path, options = {}) =>
		transport.request(method, path, {
			...options,
			headers: { ...transport.authenticatedHeaders(user), ...options.headers },
		});
	const ownerCheck = await request(owner, "GET", "/api/v1/session", {
		headers: { Cookie: "fixture-session=other" },
	});
	assert.equal(ownerCheck.json.user.userId, "owner-employee");
	assert.deepEqual(ownerCheck.headers, {});
	assert.equal(
		(await request(other, "GET", "/api/v1/session")).json.user.userId,
		"other-employee",
	);
	await assert.rejects(
		request(owner, "GET", otherOrigin),
		/ACCEPTANCE_ORIGIN_INVALID/u,
	);
	await assert.rejects(
		request(owner, "GET", "/redirect"),
		/^Error: ACCEPTANCE_BROWSER_REQUEST_FAILED$/u,
	);
	assert.equal(redirectHits, 0);
	await assert.rejects(
		request(owner, "GET", "/slow", { timeoutMs: 30 }),
		/^Error: ACCEPTANCE_BROWSER_REQUEST_FAILED$/u,
	);

	const readSignal = new AbortController();
	const slowRead = request(owner, "GET", "/cancel-read", {
		signal: readSignal.signal,
	});
	await readStarted.promise;
	readSignal.abort(new Error("fixture private details"));
	await assert.rejects(slowRead, /^Error: ACCEPTANCE_CANCELLED$/u);
	await readClosed.promise;
	assert.equal((await request(owner, "GET", "/api/v1/session")).status, 200);

	const open = (user) =>
		openAcceptanceEventStream(
			(lastEventId, receive) =>
				transport.openEvents(
					user,
					"/events",
					{ method: "GET", lastEventId },
					receive,
				),
			"conversation-fixture",
		);
	const denied = open(other);
	await assert.rejects(
		denied.wait(() => true, 5000),
		/SSE_HTTP_STATUS/u,
	);
	assert.equal(denied.diagnostics().status, 403);
	const stream = open(owner);
	const terminal = await stream.wait(
		(event) => event.type === "execution.status",
		5000,
	);
	assert.equal(terminal.eventId, "cursor-2");
	assert.equal(stream.diagnostics().confirmedCursor, "cursor-2");
	assert.equal(stream.diagnostics().reconnects, 1);
	stream.close();
	await streamClosed.promise;
	assert.deepEqual(streamRequests, [
		["other", "GET", undefined],
		["owner", "GET", undefined],
		["owner", "GET", "cursor-1"],
	]);
	const parallel = Array.from({ length: 2 }, () =>
		openAcceptanceEventStream(
			(lastEventId, receive) =>
				transport.openEvents(
					owner,
					"/parallel-events",
					{ method: "GET", lastEventId },
					receive,
				),
			"conversation-fixture",
		),
	);
	try {
		const observed = await Promise.all(
			parallel.map((events) =>
				events.wait((event) => event.type === "execution.status", 5000),
			),
		);
		assert.deepEqual(
			new Set(observed.map((event) => event.eventId)),
			new Set(["parallel-1", "parallel-2"]),
		);
	} finally {
		for (const events of parallel) events.close();
	}

	const cancellation = acceptanceCancellation();
	const managed = oidcAcceptanceTransport(origin, cancellation);
	const write = cancellation.request("POST", () =>
		managed.request("POST", "/slow-write", {
			headers: managed.authenticatedHeaders(owner),
			body: {},
		}),
	);
	await writeStarted.promise;
	cancellation.cancel();
	const settled = cancellation.settleWrites();
	releaseWrite.resolve();
	assert.equal((await write).status, 202);
	await settled;
	await assert.rejects(
		browserCall(owner.requestPage, otherOrigin, "GET", "/api/v1/session", {
			headers: {},
		}),
		/ACCEPTANCE_ORIGIN_INVALID/u,
	);
});
