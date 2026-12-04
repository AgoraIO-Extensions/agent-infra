import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createPreviewBrowserAcceptanceRuntime } from "../deploy/ack/preview-browser-acceptance-runtime.ts";

const runs = [
	{
		template: "claude",
		id: "6aa11dc0-fecf-43bb-af14-99a353d472b1",
		readDelayMs: 500,
	},
	{
		template: "opencode",
		id: "618ca797-fdf8-4c86-a90b-eaa6da50a42f",
		readDelayMs: 0,
	},
];

async function fixture(t) {
	let time = Date.parse("2026-12-04T14:00:00Z");
	const log = [];
	const binding = {
		slot: "p2",
		namespace: "agent-infra-preview-p2",
		namespaceUid: "fixture-namespace",
		revision: 3,
		sourceSha: "a".repeat(40),
		executorSha: "b".repeat(40),
		programSha256: "c".repeat(64),
		image: `registry.example.test/preview/p2/platform-api@sha256:${"d".repeat(64)}`,
	};
	const server = createPreviewBrowserAcceptanceRuntime(
		{ binding, runs, expiresAt: "2026-12-04T14:02:00Z" },
		"fixture-pod",
		(row) => log.push(row),
		() => time,
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	return {
		log,
		binding,
		advance: (ms) => {
			time += ms;
		},
		request: (path, options) =>
			fetch(`http://127.0.0.1:${server.address().port}${path}`, {
				redirect: "manual",
				...options,
			}),
	};
}

test("each run preserves its own Location, ETag and counters through a transient unreadable result", async (t) => {
	const f = await fixture(t);
	const path = `/runs/${runs[0].id}`;
	assert.equal((await f.request(path)).status, 200);
	assert.equal((await f.request("/runs/unregistered")).status, 404);
	const posted = await f.request(`${path}/form/submit`, { method: "POST" });
	assert.equal(posted.status, 201);
	const location = posted.headers.get("location");
	const etag = posted.headers.get("etag");
	assert.ok(location.startsWith(`${path}/form/results/`));
	const get = (options) =>
		f.request(location, { headers: { "If-Match": etag }, ...options });
	assert.equal((await get()).status, 503);
	f.advance(501);
	assert.equal((await get()).status, 200);
	assert.equal((await get()).headers.get("etag"), etag);
	assert.equal((await f.request(`/runs/${runs[1].id}/form`)).status, 200);
	const evidence = f.log.filter((row) => row.receipt?.event === "submission");
	assert.ok(
		evidence.every(
			(row) =>
				row.podUid === "fixture-pod" && row.instance === f.log[0].instance,
		),
	);
	assert.equal(
		evidence.find(
			(row) => row.receipt.action === "read" && row.receipt.status === 200,
		).receipt.postAttempts,
		1,
	);
	assert.equal(
		evidence.find((row) => row.receipt.runId === runs[1].id).receipt
			.postAttempts,
		0,
	);
	f.advance(120_000);
	assert.equal((await f.request(path)).status, 410);
});

test("the live HTTPS probe requires a trusted certificate and its registered hostname", async (t) => {
	const { execFileSync, execFile } = await import("node:child_process");
	const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
	const { createServer } = await import("node:https");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { promisify } = await import("node:util");
	const dir = mkdtempSync(join(tmpdir(), "preview-browser-tls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cert = join(dir, "certificate.pem");
	const key = join(dir, "key.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-days",
			"1",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-subj",
			"/CN=localhost",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdio: "ignore" },
	);
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		(_, response) =>
			response
				.writeHead(200, { "x-browser-acceptance-instance": "bound" })
				.end("synthetic"),
	);
	server.listen(0);
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const url = new URL(
		"../deploy/ack/preview-browser-acceptance-evidence.ts",
		import.meta.url,
	).href;
	const probe = (host, trusted) =>
		promisify(execFile)(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
		import { probeBrowserSiteHttps } from ${JSON.stringify(url)};
		const response = await probeBrowserSiteHttps(process.argv[1], "/runs/synthetic", ${server.address().port});
		process.stdout.write(JSON.stringify(response));
	`,
				host,
			],
			{
				env: { ...process.env, NODE_EXTRA_CA_CERTS: trusted ? cert : "" },
				timeout: 10_000,
			},
		);
	assert.deepEqual(JSON.parse((await probe("localhost", true)).stdout), {
		code: 200,
		instance: "bound",
		body: "synthetic",
	});
	await assert.rejects(
		probe("localhost", false),
		/DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN/,
	);
	await assert.rejects(
		probe("127.0.0.1", true),
		/ERR_TLS_CERT_ALTNAME_INVALID/,
	);
});
