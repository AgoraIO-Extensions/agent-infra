import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { probeMirrorSources } from "../deploy/release/image-mirror-source-check.ts";

const digestOf = (value) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;
const mediaType = "application/vnd.oci.image.manifest.v1+json";
const image = "platform-api";
const repository = "/v2/private-fixture/platform-api";
const configDigest = digestOf("fixture-config");
const blob = Buffer.from("private-fixture-payload");
const blobDigest = digestOf(blob);
const manifest = Buffer.from(
	JSON.stringify({
		schemaVersion: 2,
		mediaType,
		config: { digest: configDigest },
		layers: [{ digest: blobDigest }],
	}),
);
const manifestDigest = digestOf(manifest);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: integration test selects a locally installed pinned crane.
const crane = process.env.MIRROR_TEST_CRANE;
const execute = promisify(execFile);

async function registry(t, serve) {
	const requests = [];
	const server = createServer((request, response) => {
		requests.push([request.method, request.url]);
		serve(request, response);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	return { host: `127.0.0.1:${server.address().port}`, requests };
}

function source(t, serveBlob = (_req, res) => res.end(blob)) {
	return registry(t, (request, response) => {
		if (request.url === "/v2/") return response.end("{}");
		if (request.url === `${repository}/manifests/${manifestDigest}`) {
			response.writeHead(200, { "Content-Type": mediaType });
			return response.end(manifest);
		}
		if (request.url === `${repository}/blobs/${blobDigest}`) {
			return serveBlob(request, response);
		}
		response.writeHead(404).end();
	});
}

function probe(sources, options = {}, objects = [blobDigest]) {
	return probeMirrorSources(
		{ name: image, digest: manifestDigest, objects },
		sources.map(({ host }) => `${host}/private-fixture`).join(","),
		{ sourceProtocol: "http:", ...options },
	);
}

test("the source check reads just the approved manifest and requested object in source order", async (t) => {
	const first = await source(t);
	const second = await source(t);
	const { rows, status } = await probe([first, second]);
	const expected = [
		["GET", `${repository}/manifests/${manifestDigest}`],
		["GET", `${repository}/blobs/${blobDigest}`],
	];
	assert.deepEqual(first.requests, expected);
	assert.deepEqual(second.requests, expected);
	assert.equal(status, "verified");
	assert.deepEqual(
		rows.map(({ source, phase, bytes, integrity, observation }) => [
			source,
			phase,
			bytes,
			integrity,
			observation,
		]),
		[
			[1, "manifest", manifest.length, "verified", "complete"],
			[1, "object", blob.length, "verified", "complete"],
			[2, "manifest", manifest.length, "verified", "complete"],
			[2, "object", blob.length, "verified", "complete"],
		],
	);
	assert.doesNotMatch(JSON.stringify(rows), /private-fixture|127\.0\.0\.1/u);
});

test("pinned crane independently verifies the same OCI manifest and blob on a synthetic Registry", {
	skip: !crane,
}, async (t) => {
	assert.equal((await execute(crane, ["version"])).stdout.trim(), "0.22.1");
	const approved = await source(t);
	const reference = `${approved.host}/private-fixture/platform-api@`;
	assert.equal(
		(await execute(crane, ["manifest", reference + manifestDigest])).stdout,
		manifest.toString(),
	);
	assert.equal(
		(await execute(crane, ["blob", reference + blobDigest])).stdout,
		blob.toString(),
	);
	assert.deepEqual(
		approved.requests.filter(([, path]) => path !== "/v2/"),
		[
			["GET", `${repository}/manifests/${manifestDigest}`],
			["GET", `${repository}/blobs/${blobDigest}`],
		],
	);
	assert.ok(approved.requests.every(([method]) => method === "GET"));
});

test("unlisted objects stop the batch before any blob read or second source", async (t) => {
	const first = await source(t);
	const second = await source(t);
	const result = await probe([first, second], {}, [digestOf("unlisted")]);
	assert.equal(result.reason, "object_not_listed");
	assert.equal(first.requests.length, 1);
	assert.deepEqual(second.requests, []);
});

test("a source serving different manifest bytes cannot authorize a blob read", async (t) => {
	const wrong = await registry(t, (_request, response) => {
		response.end("private-fixture-unapproved-manifest");
	});
	const { rows } = await probe([wrong]);
	assert.equal(wrong.requests.length, 1);
	assert.equal(rows[0].reason, "digest_mismatch");
	assert.equal(rows[0].integrity, "mismatch");
	assert.equal(rows[0].observation, "complete");
});

test("denials, blocked redirects, and unknown bytes never reach the target or evidence", async (t) => {
	const target = await registry(t, () => assert.fail("target was contacted"));
	const denied = await source(t, (_request, response) => {
		response.writeHead(403, {
			"x-poison": "Authorization: private-fixture-token",
		});
		response.end("private-fixture-stderr");
	});
	const redirect = await source(t, (_request, response) => {
		response
			.writeHead(307, {
				location: `http://${target.host}/private-fixture-redirect`,
			})
			.end();
	});
	const { rows } = await probe([denied, redirect]);
	assert.deepEqual(
		rows
			.filter(({ phase }) => phase === "object")
			.map(({ reason, observation, integrity }) => [
				reason,
				observation,
				integrity,
			]),
		[
			["denied", "none", "unknown"],
			["redirect_blocked", "none", "unknown"],
		],
	);
	assert.deepEqual(target.requests, []);
	assert.doesNotMatch(
		JSON.stringify(rows),
		/private-fixture|127\.0\.0\.1|Authorization/u,
	);
});

test("wrong blob bytes and a closed partial response have distinct integrity states", async (t) => {
	const wrong = await source(t, (_request, response) =>
		response.end("different-bytes"),
	);
	const partial = await source(t, (_request, response) => {
		response.writeHead(200, { "Content-Length": blob.length });
		response.write(blob.subarray(0, 5), () =>
			setTimeout(() => response.destroy(), 30),
		);
	});
	const { rows } = await probe([wrong, partial]);
	assert.deepEqual(
		rows
			.filter(({ phase }) => phase === "object")
			.map(({ reason, observation, integrity, bytes }) => [
				reason,
				observation,
				integrity,
				bytes,
			]),
		[
			[
				"digest_mismatch",
				"complete",
				"mismatch",
				Buffer.byteLength("different-bytes"),
			],
			["interrupted", "partial", "unknown", 5],
		],
	);
});

test("real chunked object and cumulative response limits cut off the stream", async (t) => {
	const oversized = await source(t, (_request, response) => {
		response.writeHead(200);
		response.write(Buffer.alloc(2048));
		response.end();
	});
	const limit = await probe([oversized], { limits: { objectBytes: 1024 } });
	assert.deepEqual(
		limit.rows
			.slice(1)
			.map(({ reason, observation, integrity, bytes }) => [
				reason,
				observation,
				integrity,
				bytes,
			]),
		[["response_limit", "partial", "unknown", 1024]],
	);
	const healthy = await source(t);
	const untouched = await source(t);
	const batch = await probe([oversized, healthy, untouched], {
		limits: { batchBytes: manifest.length + 100 },
	});
	assert.equal(batch.reason, "batch_bytes");
	assert.equal(batch.bytes, manifest.length + 100);
	assert.equal(batch.rows[1].integrity, "unknown");
	assert.deepEqual(healthy.requests, []);
	assert.deepEqual(untouched.requests, []);
});

test("per-request timeout, batch timeout, and cancellation preserve partial outcomes", async (t) => {
	const cancel = new AbortController();
	const stalled = await source(t, (_request, response) =>
		response.write(blob.subarray(0, 4)),
	);
	const cancelled = await source(t, (_request, response) => {
		response.write(blob.subarray(0, 4));
		setTimeout(() => cancel.abort(), 40);
	});
	const request = await probe([stalled], { limits: { requestMs: 150 } });
	const batch = await probe([stalled], { limits: { batchMs: 150 } });
	const aborted = await probe([cancelled], { signal: cancel.signal });
	assert.deepEqual(
		[request, batch, aborted].map(({ rows }) => {
			const { reason, observation, integrity, bytes } = rows.at(-1);
			return [reason, observation, integrity, bytes];
		}),
		[
			["request_deadline", "partial", "unknown", 4],
			["batch_deadline", "partial", "unknown", 4],
			["cancelled", "partial", "unknown", 4],
		],
	);
});
const workflowToken = "private-fixture-workflow";

async function runCheckCli(
	t,
	upstream,
	objects,
	cdn,
	{ sourceMode, configured, exitCode = 1 } = {},
) {
	const directory = await mkdtemp(join(tmpdir(), "mirror-source-check-cli-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const preload = join(directory, "transport.mjs");
	await writeFile(
		preload,
		[
			'import https from "node:https";',
			'import http from "node:http";',
			'import { syncBuiltinESMExports } from "node:module";',
			"https.get = (url, options, callback) => {",
			'  const host = url.host === "ghcr.io" ? process.env.FIXTURE_UPSTREAM :',
			'    url.host === "pkg-containers.githubusercontent.com" ? process.env.FIXTURE_CDN :',
			'    url.hostname === "127.0.0.1" ? url.host : undefined;',
			'  if (!host) throw Error("fixture expected a known origin");',
			'  return http.get("http://" + host + url.pathname + url.search, options, callback);',
			"};",
			"syncBuiltinESMExports();",
		].join("\n"),
	);
	const selection = join(directory, "selection.json");
	const result = join(directory, "result.json");
	const summary = join(directory, "summary.md");
	await writeFile(
		selection,
		JSON.stringify({
			producer: {
				run: "9876",
				attempt: "2",
				sourceSha: "a".repeat(40),
				slot: "p1",
			},
			image: { name: image, digest: manifestDigest, objects },
			sourceMode,
		}),
	);
	const run = await execute(
		process.execPath,
		[
			"--import",
			preload,
			"deploy/release/image-mirror-source-check.ts",
			"read",
			selection,
			result,
		],
		{
			env: {
				GITHUB_SHA: "b".repeat(40),
				GITHUB_RUN_ID: "12345",
				GITHUB_RUN_ATTEMPT: "1",
				GITHUB_STEP_SUMMARY: summary,
				GHCR_TOKEN: workflowToken,
				FIXTURE_UPSTREAM: upstream.host,
				FIXTURE_CDN: cdn?.host,
				MIRROR_SOURCE_PREFIXES: configured,
			},
		},
	).catch((error) => error);
	assert.equal(run.code ?? 0, exitCode, run.stderr);
	const [artifact, stepSummary] = await Promise.all([
		readFile(result, "utf8"),
		readFile(summary, "utf8"),
	]);
	assert.doesNotMatch(
		run.stdout + run.stderr + artifact + stepSummary,
		/private-fixture|127\.0\.0\.1|githubusercontent|Authorization/u,
	);
	return {
		artifact,
		stdout: run.stdout,
		stderr: run.stderr,
		summary: stepSummary,
	};
}

test("the approved source mode selects just GHCR despite a configured source", async (t) => {
	const configured = await source(t);
	const upstream = await registry(t, (request, response) => {
		if (request.url.endsWith("/manifests/" + manifestDigest))
			return response.end(manifest);
		if (request.url.endsWith("/blobs/" + blobDigest)) return response.end(blob);
		response.writeHead(404).end();
	});
	const { artifact } = await runCheckCli(t, upstream, [blobDigest], undefined, {
		sourceMode: "ghcr",
		configured: configured.host + "/private-fixture",
		exitCode: 0,
	});
	const result = JSON.parse(artifact);
	assert.equal(result.sourceMode, "ghcr");
	assert.equal(result.status, "verified");
	assert.deepEqual(
		result.rows.map(({ source, reason }) => [source, reason]),
		[
			[1, "ok"],
			[1, "ok"],
		],
	);
	assert.deepEqual(configured.requests, []);
	assert.deepEqual(upstream.requests, [
		[
			"GET",
			"/v2/agoraio-extensions/agent-infra/platform-api/manifests/" +
				manifestDigest,
		],
		[
			"GET",
			"/v2/agoraio-extensions/agent-infra/platform-api/blobs/" + blobDigest,
		],
	]);
});

test("the read CLI selects just the second distinct configured source", async (t) => {
	const first = await registry(t, (_request, response) => {
		response.writeHead(403).end("private-fixture-error");
	});
	const second = await source(t);
	const upstream = await source(t);
	const configured = [first, first, second]
		.map(({ host }) => host + "/private-fixture")
		.join(", ");
	const { artifact } = await runCheckCli(t, upstream, [blobDigest], undefined, {
		sourceMode: "configured-2",
		configured,
		exitCode: 0,
	});
	const result = JSON.parse(artifact);
	assert.equal(result.sourceMode, "configured-2");
	assert.equal(result.status, "verified");
	assert.deepEqual(
		result.rows.map(({ source }) => source),
		[1, 1],
	);
	assert.deepEqual(first.requests, []);
	assert.deepEqual(upstream.requests, []);
	assert.deepEqual(second.requests, [
		["GET", repository + "/manifests/" + manifestDigest],
		["GET", repository + "/blobs/" + blobDigest],
	]);
});

test("the read CLI does not fall back when the selected source fails integrity", async (t) => {
	const first = await source(t);
	const second = await source(t, (_request, response) => {
		response.end(Buffer.alloc(blob.length, 0));
	});
	const third = await source(t);
	const upstream = await source(t);
	const { artifact } = await runCheckCli(t, upstream, [blobDigest], undefined, {
		sourceMode: "configured-2",
		configured: [first, second, third]
			.map(({ host }) => host + "/private-fixture")
			.join(" "),
	});
	const result = JSON.parse(artifact);
	assert.equal(result.sourceMode, "configured-2");
	assert.equal(result.status, "incomplete");
	assert.deepEqual(
		result.rows.map(({ source, integrity }) => [source, integrity]),
		[
			[1, "verified"],
			[1, "mismatch"],
		],
	);
	assert.deepEqual(second.requests, [
		["GET", repository + "/manifests/" + manifestDigest],
		["GET", repository + "/blobs/" + blobDigest],
	]);
	for (const unused of [first, third, upstream])
		assert.deepEqual(unused.requests, []);
});

test("the read CLI rejects invalid or absent configured positions before making requests", async (t) => {
	const first = await source(t);
	const upstream = await source(t);
	const prefix = first.host + "/private-fixture";
	for (const [sourceMode, configured] of [
		["configured-2", ""],
		["configured-2", prefix + " " + prefix],
		["configured-1", prefix + " https://invalid.example/private-fixture"],
	]) {
		const { artifact } = await runCheckCli(t, upstream, [], undefined, {
			sourceMode,
			configured,
		});
		const result = JSON.parse(artifact);
		assert.equal(result.sourceMode, sourceMode);
		assert.equal(result.status, "incomplete");
		assert.equal(result.reason, "invalid_source_configuration");
		assert.deepEqual(result.rows, []);
	}
	assert.deepEqual(first.requests, []);
	assert.deepEqual(upstream.requests, []);
});

test("the CLI scopes GHCR authentication and keeps transport data out of all three reports", async (t) => {
	const challengeBody = "private-fixture-challenge";
	const redirectBody = "private-fixture-redirect-body";
	const errorBody = "private-fixture-error";
	const tokenBody = JSON.stringify({ token: "private-fixture-bearer" });
	const authorization = [];
	const cdn = await registry(t, (request, response) => {
		authorization.push(request.headers.authorization);
		response
			.writeHead(403, { "x-poison": "private-fixture-header" })
			.end(errorBody);
	});
	const upstream = await registry(t, (request, response) => {
		authorization.push(request.headers.authorization);
		const url = new URL(request.url, "http://localhost");
		if (url.pathname === "/token") {
			assert.equal(
				url.searchParams.get("scope"),
				"repository:agoraio-extensions/agent-infra/platform-api:pull",
			);
			return response.end(tokenBody);
		}
		if (!request.headers.authorization) {
			return response
				.writeHead(401, {
					"www-authenticate":
						'Bearer realm="",service="ghcr.io",scope="repository:private-fixture-wrong:push"',
				})
				.end(challengeBody);
		}
		if (url.pathname.endsWith(`/manifests/${manifestDigest}`))
			return response.end(manifest);
		response
			.writeHead(307, {
				location: `https://pkg-containers.githubusercontent.com/ghcr1/blobs/${blobDigest}?private-fixture-redirect`,
			})
			.end(redirectBody);
	});
	const { artifact } = await runCheckCli(t, upstream, [blobDigest], cdn);
	const parsed = JSON.parse(artifact);
	assert.equal(parsed.kind, "mirror-source-check");
	assert.equal(parsed.status, "incomplete");
	assert.equal(
		parsed.bytes,
		manifest.length +
			2 * (challengeBody.length + tokenBody.length) +
			redirectBody.length +
			errorBody.length,
	);
	assert.deepEqual(
		parsed.rows.map(({ reason, integrity }) => [reason, integrity]),
		[
			["ok", "verified"],
			["denied", "unknown"],
		],
	);
	const basic = `Basic ${Buffer.from(`github-actions:${workflowToken}`).toString("base64")}`;
	assert.deepEqual(authorization, [
		undefined,
		basic,
		"Bearer private-fixture-bearer",
		undefined,
		basic,
		"Bearer private-fixture-bearer",
		undefined,
	]);
	assert.ok(
		[...upstream.requests, ...cdn.requests].every(
			([method]) => method === "GET",
		),
	);
});

test("an exhausted response budget stops the authentication chain before another GET", async (t) => {
	const challenge = "challenge body";
	const token = JSON.stringify({ token: "fixture-token" });
	const upstream = await registry(t, (request, response) => {
		const route = new URL(request.url, "http://localhost").pathname;
		if (route === "/token") return response.end(token);
		if (request.headers.authorization) return response.end(manifest);
		response.writeHead(401, { "www-authenticate": 'Bearer realm="/token"' });
		response.end(challenge);
	});
	for (const [batchBytes, expectedRequests] of [
		[challenge.length, 1],
		[challenge.length + token.length, 2],
	]) {
		upstream.requests.length = 0;
		const result = await probe([upstream], { limits: { batchBytes } });
		assert.equal(result.status, "incomplete");
		assert.equal(result.reason, "batch_bytes");
		assert.equal(result.bytes, batchBytes);
		assert.equal(upstream.requests.length, expectedRequests);
		assert.equal(result.rows[0].integrity, "unknown");
	}
});

test("discarded error bodies run through the shared byte budget", async (t) => {
	const denied = await registry(t, (_request, response) => {
		response.writeHead(403);
		response.write(Buffer.alloc(1000));
		response.end();
	});
	const untouched = await source(t);
	const { status, reason, bytes, rows } = await probe([denied, untouched], {
		limits: { batchBytes: 300 },
	});
	assert.equal(status, "incomplete");
	assert.equal(reason, "batch_bytes");
	assert.equal(bytes, 300);
	assert.equal(rows[0].integrity, "unknown");
	assert.deepEqual(untouched.requests, []);
});

test("the CLI reports approved digests even when a manifest or selection fails validation", async (t) => {
	const rejected = digestOf("unapproved-input");
	for (const [body, reason, requested] of [
		[manifest, "object_not_listed", [blobDigest, rejected]],
		[Buffer.from("different manifest"), "digest_mismatch", [blobDigest]],
	]) {
		const upstream = await registry(t, (_request, response) =>
			response.end(body),
		);
		const { artifact, stdout, stderr, summary } = await runCheckCli(
			t,
			upstream,
			requested,
		);
		assert.equal(JSON.parse(artifact).reason, reason);
		for (const digest of requested) {
			assert.ok(
				[artifact, stdout, stderr, summary].every(
					(output) => !output.includes(digest),
				),
			);
		}
		assert.equal(upstream.requests.length, 1);
	}
});
