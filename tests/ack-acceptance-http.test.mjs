import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createAcceptanceHttpTransport } from "../deploy/ack/acceptance-http.ts";
import { browserSession } from "../deploy/ack/oidc-acceptance.ts";

test("only a selected HTTPS origin and relative routes can use the native transport", async () => {
	for (const origin of [
		"http://fixture.invalid",
		"https://x@fixture.invalid",
		"https://fixture.invalid/path",
		"https://fixture.invalid/?x",
	]) {
		assert.throws(() => createAcceptanceHttpTransport(origin), {
			message: "ACCEPTANCE_ORIGIN_INVALID",
		});
	}
	const transport = createAcceptanceHttpTransport("https://fixture.invalid");
	for (const path of [
		"https://fixture.invalid/a",
		"//other.invalid/a",
		"/\\other.invalid/a",
		"/a#fragment",
		"/a\r\n",
	]) {
		await assert.rejects(transport.request("GET", path), {
			message: "ACCEPTANCE_ORIGIN_INVALID",
		});
	}
	for (const headers of [
		{ [browserSession]: {} },
		{ Host: "other.invalid" },
		{ origin: "http://fixture.invalid" },
	]) {
		await assert.rejects(
			transport.request("GET", "/api/fixture", { headers }),
			{ message: "ACCEPTANCE_HTTP_HEADERS_INVALID" },
		);
	}
	assert.throws(
		() =>
			transport.openEvents(
				{ cookie: "fixture", context: {} },
				"/events",
				{ method: "GET" },
				() => {},
			),
		{ message: "ACCEPTANCE_HTTP_HEADERS_INVALID" },
	);
});

const execute = promisify(execFile);
const moduleUrl = (name) =>
	new URL(`../deploy/ack/${name}.ts`, import.meta.url).href;

async function tlsFixture(t, handle) {
	const dir = mkdtempSync(join(tmpdir(), "acceptance-https-"));
	const key = join(dir, "key.pem");
	const cert = join(dir, "cert.pem");
	try {
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=localhost",
				"-addext",
				"subjectAltName=DNS:localhost,IP:127.0.0.1",
				"-keyout",
				key,
				"-out",
				cert,
			],
			{ stdio: "ignore" },
		);
	} catch {
		rmSync(dir, { recursive: true, force: true });
		throw new Error("SYNTHETIC_TLS_SETUP_FAILED");
	}
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		handle,
	);
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = server.address().port;
	return async (script, trusted = true) => {
		const env = { ...process.env };
		delete env.NODE_EXTRA_CA_CERTS;
		delete env.NODE_TLS_REJECT_UNAUTHORIZED;
		if (trusted) env.NODE_EXTRA_CA_CERTS = cert;
		const context = `import assert from "node:assert/strict";
		import { createAcceptanceHttpTransport } from ${JSON.stringify(moduleUrl("acceptance-http"))};
		import { acceptanceCancellation, withAcceptanceCredential } from ${JSON.stringify(moduleUrl("acceptance-lifecycle"))};
		import { createAcceptanceSessionFlow } from ${JSON.stringify(moduleUrl("acceptance-session"))};
		import { openAcceptanceEventStream } from ${JSON.stringify(moduleUrl("acceptance-session-stream"))};
		const origin = "https://127.0.0.1:${port}";
		const port = ${port};\n`;
		await execute(
			process.execPath,
			["--input-type=module", "-e", context + script],
			{ env, timeout: 20_000 },
		);
	};
}

test("native HTTPS keeps JSON, raw bytes, cookies, redirects, deadlines and certificate verification", async (t) => {
	const counts = new Map();
	let jsonMatched = false;
	let rawMatched = false;
	const run = await tlsFixture(t, (request, response) => {
		const { url } = request;
		counts.set(url, (counts.get(url) ?? 0) + 1);
		if (url === "/json" || url === "/raw") {
			const chunks = [];
			request.on("data", (chunk) => chunks.push(chunk));
			request.on("end", () => {
				const bytes = Buffer.concat(chunks);
				if (url === "/json") {
					jsonMatched =
						request.method === "POST" &&
						request.headers["content-type"] === "application/json" &&
						request.headers.cookie === "synthetic=1" &&
						bytes.equals(Buffer.from('{"synthetic":true}'));
					response.writeHead(201, {
						"set-cookie": ["synthetic=2; Secure", "synthetic=3; Secure"],
					});
					response.end('{"code":"SYNTHETIC_CODE"}');
				} else {
					rawMatched =
						request.method === "PUT" &&
						request.headers["content-type"] === "application/octet-stream" &&
						bytes.equals(Buffer.from([0, 127, 255]));
					response.writeHead(202).end("synthetic non-json");
				}
			});
		} else if (url === "/redirect")
			response.writeHead(302, { location: "/do-not-follow" }).end();
		else if (url === "/truncated") {
			response.writeHead(202, { "content-length": 4096 });
			response.write("synthetic partial");
			setTimeout(() => response.destroy(), 30);
		} else if (url !== "/hang") response.writeHead(204).end();
	});
	await run(`
		const transport = createAcceptanceHttpTransport(origin);
		const json = await transport.request("POST", "/json", {body:{synthetic:true}, headers:{cookie:"synthetic=1"}});
		assert.equal(json.status, 201);
		assert.ok(json.code === "SYNTHETIC_CODE" && json.json?.code === json.code);
		assert.ok(json.headers["set-cookie"].length === 2 && json.headers["set-cookie"][0].startsWith("synthetic=2;"));
		const raw = await transport.request("PUT", "/raw", {raw:Uint8Array.of(0,127,255), headers:{"Content-Type":"application/octet-stream"}});
		assert.equal(raw.status, 202);
		assert.ok(raw.json === undefined);
		const redirect = await transport.request("GET", "/redirect");
		assert.equal(redirect.status, 302);
		await assert.rejects(transport.request("POST", "/truncated"), {message:"ACCEPTANCE_HTTP_RESPONSE_INTERRUPTED"});
		await assert.rejects(transport.request("GET", "/hang", {timeoutMs:100}), {message:"ACCEPTANCE_HTTP_TIMEOUT"});
		const abort = AbortSignal.timeout(100);
		await assert.rejects(transport.request("GET", "/hang", {signal:abort}), {message:"ACCEPTANCE_CANCELLED"});
		const seen = [];
		const resolver = {
			async resolve4(host) { assert.equal(host, "localhost"); seen.push("resolve"); throw new Error("synthetic DNS failure"); },
			async wait(ms) { seen.push(ms); },
			lookup(host, options, done) { assert.equal(host, "localhost"); seen.push("system");
				if (options.all) done(null, [{address:"127.0.0.1",family:4}]); else done(null,"127.0.0.1",4); },
		};
		const fallback = createAcceptanceHttpTransport("https://localhost:" + port, {resolver});
		assert.equal((await fallback.request("GET", "/fallback")).status, 204);
		assert.deepEqual(seen, ["resolve",500,"resolve",1000,"resolve",1500,"resolve",2000,"resolve","system"]);
		const mismatch = createAcceptanceHttpTransport("https://mismatch.invalid:" + port, {
			resolver: {...resolver, resolve4: async () => ["127.0.0.1"]},
		});
		await assert.rejects(mismatch.request("GET", "/tls-rejected"), {message:"ACCEPTANCE_HTTP_REQUEST_FAILED"});
	`);
	await run(
		`await assert.rejects(createAcceptanceHttpTransport(origin).request("GET", "/tls-rejected"),
		{message:"ACCEPTANCE_HTTP_REQUEST_FAILED"});`,
		false,
	);
	assert.ok(jsonMatched && rawMatched);
	assert.equal(counts.get("/truncated"), 1);
	assert.equal(counts.get("/do-not-follow"), undefined);
	assert.equal(counts.get("/tls-rejected"), undefined);
	assert.equal(counts.get("/fallback"), 1);
});

test("the existing acceptance session resumes only GET from a confirmed SSE cursor", async (t) => {
	const received = [];
	let first;
	let submitted = false;
	const event = (id, type, payload) =>
		`id: ${id}\ndata: ${JSON.stringify({
			kind: "event",
			type,
			eventId: id,
			executionId: "test-execution",
			conversationId: "test-conversation",
			payload,
		})}\n\n`;
	const progress = () => {
		if (!first || !submitted) return;
		const response = first;
		first = undefined;
		response.write(event("fixture-one", "text.delta", {}));
		setTimeout(() => response.destroy(), 50);
	};
	const run = await tlsFixture(t, (request, response) => {
		const { method, url, headers } = request;
		request.resume();
		if (
			method === "GET" &&
			url === "/api/v2/conversations/test-conversation/events"
		) {
			if (
				headers.accept !== "text/event-stream" ||
				headers.cookie !== "synthetic=1"
			) {
				response.writeHead(400).end();
				return;
			}
			received.push(
				headers["last-event-id"] === undefined
					? "initial"
					: headers["last-event-id"] === "fixture-one"
						? "resume"
						: "invalid",
			);
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.flushHeaders();
			if (headers["last-event-id"] === "fixture-one")
				response.write(
					event("fixture-two", "execution.status", { status: "completed" }),
				);
			else {
				first = response;
				progress();
			}
		} else if (
			method === "POST" &&
			url === "/api/v1/agents/fixture/conversations"
		) {
			response.writeHead(201).end('{"conversationId":"test-conversation"}');
		} else if (
			method === "GET" &&
			url === "/api/v2/conversations/test-conversation"
		) {
			response.end(
				'{"sessionAvailability":"ready","messages":[{"role":"assistant","executionId":"test-execution","status":"completed","text":"synthetic"}]}',
			);
		} else if (
			method === "POST" &&
			url === "/api/v1/conversations/test-conversation/messages"
		) {
			received.push("submit");
			submitted = true;
			response.writeHead(202).end('{"executionId":"test-execution"}');
			progress();
		} else response.writeHead(404).end();
	});
	await run(`
		const cancellation = acceptanceCancellation();
		const {request,openEvents} = createAcceptanceHttpTransport(origin,{cancellation});
		const authenticatedHeaders = user => ({cookie:user.cookie});
		const flow = createAcceptanceSessionFlow({request,openEvents,authenticatedHeaders,ownedHeaders:authenticatedHeaders,cancellation});
		const user = {userId:"fixture",cookie:"synthetic=1"};
		const conversation = await flow.openConversation(user,"fixture");
		const result = await flow.sendAndWait(user,conversation,"synthetic");
		assert.ok(result.text === "synthetic");
		assert.equal(result.sse.reconnects,1);
		assert.ok(result.sse.confirmedCursor === "fixture-two");
	`);
	assert.equal(
		received.filter((eventName) => eventName === "submit").length,
		1,
	);
	assert.deepEqual(
		received.filter((eventName) => eventName !== "submit"),
		["initial", "resume"],
	);
});

test("a dropped unconfirmed SSE frame or a cancelled confirmed stream opens no further connection", async (t) => {
	const opened = new Map();
	const run = await tlsFixture(t, (request, response) => {
		opened.set(request.url, (opened.get(request.url) ?? 0) + 1);
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(
			'id: confirmed\ndata: {"kind":"event","type":"text.delta","eventId":"confirmed","executionId":"fixture"}' +
				(request.url === "/confirmed" ? "\n\n" : "\n"),
		);
		if (request.url === "/partial") setTimeout(() => response.destroy(), 30);
	});
	await run(`
		const cancellation = acceptanceCancellation();
		const transport = createAcceptanceHttpTransport(origin,{cancellation});
		const user = {cookie:"synthetic=1"};
		const stream = path => openAcceptanceEventStream((lastEventId,receive) => transport.openEvents(user,path,{method:"GET",lastEventId},receive));
		const partial = stream("/partial");
		await assert.rejects(partial.wait(()=>true,2000),{message:"SSE_RESPONSE_ABORTED"});
		assert.equal(partial.diagnostics().confirmedCursor,null);
		const confirmed = stream("/confirmed");
		await confirmed.wait(()=>true,2000);
		const stopped = assert.rejects(confirmed.wait(()=>false,2000),{message:"SSE_REQUEST_ERROR"});
		cancellation.cancel();
		await stopped;
	`);
	assert.deepEqual(
		[...opened],
		[
			["/partial", 1],
			["/confirmed", 1],
		],
	);
});

test("cancellation stops new reads and writes, waits for an issued write and allows the existing release", async (t) => {
	const actions = [];
	let ready;
	let arrived = false;
	let finished = false;
	const run = await tlsFixture(t, (request, response) => {
		request.resume();
		if (request.url === "/write") {
			actions.push("write");
			arrived = true;
			ready?.writeHead(204).end();
			setTimeout(() => {
				finished = true;
				response.writeHead(202).end();
			}, 300);
		} else if (request.url === "/ready") {
			if (arrived) response.writeHead(204).end();
			else ready = response;
		} else if (
			request.method === "DELETE" &&
			request.url === "/release" &&
			finished
		) {
			actions.push("release");
			response.end();
		} else {
			actions.push("unexpected");
			response.writeHead(400).end();
		}
	});
	await run(`
		const cancellation = acceptanceCancellation();
		const transport = createAcceptanceHttpTransport(origin,{cancellation});
		const unscoped = createAcceptanceHttpTransport(origin);
		const work = withAcceptanceCredential({cancellation,issue:async()=>null,
			exercise:() => cancellation.request("POST",()=>transport.request("POST","/write")),
			release:async()=>assert.equal((await transport.releaseRequest("DELETE","/release")).status,200),
		});
		const outcome = assert.rejects(work,{message:"ACCEPTANCE_CANCELLED"});
		await unscoped.request("GET","/ready");
		cancellation.cancel();
		await assert.rejects(transport.request("GET","/new"),{message:"ACCEPTANCE_CANCELLED"});
		await assert.rejects(transport.request("POST","/new"),{message:"ACCEPTANCE_CANCELLED"});
		assert.throws(()=>transport.openEvents({cookie:"synthetic=1"},"/events",{method:"GET"},()=>{}),{message:"ACCEPTANCE_CANCELLED"});
		await outcome;
	`);
	assert.deepEqual(actions, ["write", "release"]);
});
