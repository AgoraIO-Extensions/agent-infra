import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: this integration test runs directly or via test:meta, outside Turbo.
const crane = process.env.MIRROR_TEST_CRANE;
const cli = fileURLToPath(
	new URL("../deploy/release/image-mirror.ts", import.meta.url),
);
const sha256 = (bytes) =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const imageName = "platform-api";
const mediaType = "application/vnd.oci.image.manifest.v1+json";
const config = Buffer.from('{"os":"linux","architecture":"amd64"}');
const layer = Buffer.from("synthetic-layer");
const configDigest = sha256(config);
const layerDigest = sha256(layer);
const manifest = JSON.stringify({
	schemaVersion: 2,
	mediaType,
	config: {
		mediaType: "application/vnd.oci.image.config.v1+json",
		digest: configDigest,
		size: config.length,
	},
	layers: [
		{
			mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
			digest: layerDigest,
			size: layer.length,
		},
	],
});
const imageDigest = sha256(manifest);
const privatePath = "fixture-private-registry-path";
const uploadID = "fixture-private-upload-location";
const fixtureUsername = "fixture-private-username";
const fixturePassword = "fixture-private-password";
const fixtureError = "fixture-private-error-body";
const repo = `/v2/${privatePath}/${imageName}`;

async function registry(t, route, observe = () => {}) {
	const server = createServer((request, response) => {
		observe(request);
		const url = new URL(request.url, "http://localhost");
		if (url.pathname === "/v2/") return response.end("{}");
		request.resume();
		route(request, response, url);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	return `127.0.0.1:${server.address().port}`;
}

function serveManifest(response) {
	response.writeHead(200, {
		"Content-Type": mediaType,
		"Docker-Content-Digest": imageDigest,
	});
	response.end(manifest);
}

function sourceRegistry(
	t,
	onLayer = (_request, response) => response.end(layer),
) {
	return registry(t, (request, response, { pathname }) => {
		if (pathname === `${repo}/manifests/${imageDigest}`)
			return serveManifest(response);
		if (pathname === `${repo}/blobs/${configDigest}`)
			return response.end(config);
		if (pathname === `${repo}/blobs/${layerDigest}`)
			return onLayer(request, response);
		response.writeHead(404).end();
	});
}

function destinationRegistry(t, intercept = () => false) {
	let committed = false;
	const uploadPath = `${repo}/blobs/uploads/${uploadID}`;
	const uploadLocation = `${uploadPath}?opaque=fixture-private-query`;
	return registry(t, (request, response, url) => {
		if (intercept(request, response, url, committed)) return;
		const { pathname } = url;
		if (request.method === "POST" && pathname === `${repo}/blobs/uploads/`)
			return response.writeHead(202, { Location: uploadLocation }).end();
		if (request.method === "PATCH" && pathname === uploadPath)
			return request.on("end", () =>
				response.writeHead(202, { Location: uploadLocation }).end(),
			);
		if (request.method === "PUT" && pathname === uploadPath)
			return response.writeHead(201).end();
		if (
			request.method === "PUT" &&
			pathname === `${repo}/manifests/sha256-${imageDigest.slice(7)}`
		) {
			committed = true;
			return response.writeHead(201).end();
		}
		if (committed && pathname === `${repo}/manifests/${imageDigest}`)
			return serveManifest(response);
		response.writeHead(404).end();
	});
}

async function copy(t, sources, target, preload, selection) {
	const directory = await mkdtemp(join(tmpdir(), "image-mirror-crane-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const plan = join(directory, "plan.json");
	const receiptPath = join(directory, "receipt.json");
	const summaryPath = join(directory, "summary.md");
	const digest = selection?.digest ?? imageDigest;
	const reference = `ghcr.io/agoraio-extensions/agent-infra/${imageName}@${digest}`;
	if (selection) {
		await execute(process.execPath, [cli, "plan", plan], {
			env: { MIRROR_REFERENCES: reference, MIRROR_SOURCE_MODE: selection.mode },
		});
	} else {
		await writeFile(
			plan,
			JSON.stringify({
				schemaVersion: 1,
				status: "planned",
				images: [{ name: imageName, digest, source: reference }],
			}),
		);
	}
	const args = [cli, "copy", plan, receiptPath];
	if (preload) {
		const preloadPath = join(directory, "clock.mjs");
		await writeFile(preloadPath, preload);
		args.unshift("--import", preloadPath);
	}
	const result = await execute(process.execPath, args, {
		env: {
			PATH: process.env.PATH,
			TMPDIR: directory,
			CRANE_BIN: crane,
			MIRROR_SOURCE_PREFIXES: sources
				.map((host) => `${host}/${privatePath}`)
				.join(" "),
			MIRROR_REPOSITORY_PREFIX: `${target}/${privatePath}`,
			MIRROR_REGISTRY_USERNAME: fixtureUsername,
			MIRROR_REGISTRY_PASSWORD: fixturePassword,
			GITHUB_STEP_SUMMARY: summaryPath,
		},
		timeout: 30000,
	}).catch((error) => error);
	const receipt = await readFile(receiptPath, "utf8");
	const summary = await readFile(summaryPath, "utf8");
	const publicOutput = result.stdout + result.stderr + receipt + summary;
	assert.equal(
		/127\.0\.0\.1|fixture-private-|Authorization/u.test(publicOutput),
		false,
	);
	assert.ok(
		!(await readdir(directory)).some((name) =>
			name.startsWith("image-mirror-auth-"),
		),
	);
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	return {
		code: result.code ?? 0,
		receipt: JSON.parse(receipt),
		rows,
		diagnostics: rows.filter((row) => row.event === "mirror_copy_diagnostic"),
	};
}

test("pinned crane attributes a source layer disconnect independently of a later successful source", {
	skip: !crane,
}, async (t) => {
	assert.equal((await execute(crane, ["version"])).stdout.trim(), "0.22.1");
	let disconnected = 0;
	const broken = await sourceRegistry(t, (request) => {
		disconnected++;
		request.socket.end();
	});
	const healthy = await sourceRegistry(t);
	const target = await destinationRegistry(t);
	const { code, receipt, diagnostics } = await copy(
		t,
		[broken, healthy],
		target,
	);
	assert.ok(disconnected > 0);
	assert.equal(code, 0);
	assert.equal(receipt.images[0].status, "copied");
	assert.ok(
		diagnostics.some(
			(row) =>
				row.name === imageName &&
				row.source === 1 &&
				row.attempt === 1 &&
				row.side === "source" &&
				row.phase === "read" &&
				row.status === "failed" &&
				row.object === layerDigest,
		),
	);
	assert.ok(
		diagnostics.some(
			(row) =>
				row.source === 2 &&
				row.attempt === 1 &&
				row.side === "target" &&
				row.phase === "readback" &&
				row.status === "succeeded" &&
				row.object === imageDigest,
		),
	);
});

test("pinned crane backfills one selected source and transfers only the missing layer", {
	skip: !crane,
}, async (t) => {
	assert.equal((await execute(crane, ["version"])).stdout.trim(), "0.22.1");
	const existing = Buffer.from("synthetic-existing-layer");
	const existingDigest = sha256(existing);
	const parsed = JSON.parse(manifest);
	parsed.layers.unshift({
		...parsed.layers[0],
		digest: existingDigest,
		size: existing.length,
	});
	const manifestBytes = JSON.stringify(parsed, null, 2);
	const digest = sha256(manifestBytes);
	const tagPath = `${repo}/manifests/sha256-${digest.slice(7)}`;
	const digestPath = `${repo}/manifests/${digest}`;
	const uploadPath = `${repo}/blobs/uploads/${uploadID}`;
	const firstRequests = [];
	const unused = await registry(
		t,
		(_request, response) => response.writeHead(403).end(fixtureError),
		(request) => firstRequests.push(request.url),
	);
	const sourceBlobGets = [];
	const second = await registry(t, (request, response, { pathname }) => {
		if (pathname === digestPath) {
			response.writeHead(200, {
				"Content-Type": mediaType,
				"Docker-Content-Digest": digest,
			});
			return response.end(manifestBytes);
		}
		if (pathname.startsWith(`${repo}/blobs/`) && request.method === "GET") {
			const object = pathname.split("/").at(-1);
			sourceBlobGets.push(object);
			if (object === configDigest) return response.end(config);
			if (object === layerDigest) return response.end(layer);
		}
		response.writeHead(404).end();
	});
	const uploads = [];
	const blobCommits = [];
	let committedManifest;
	let readBack = false;
	const target = await registry(t, (request, response, url) => {
		const { pathname } = url;
		if (
			request.method === "HEAD" &&
			[existingDigest, configDigest].some(
				(object) => pathname === `${repo}/blobs/${object}`,
			)
		)
			return response.end();
		if (request.method === "POST" && pathname === `${repo}/blobs/uploads/`)
			return response.writeHead(202, { Location: uploadPath }).end();
		if (request.method === "PATCH" && pathname === uploadPath) {
			request.on("data", (chunk) => uploads.push(chunk));
			return request.on("end", () =>
				response.writeHead(202, { Location: uploadPath }).end(),
			);
		}
		if (request.method === "PUT" && pathname === uploadPath) {
			blobCommits.push(url.searchParams.get("digest"));
			return response.writeHead(201).end();
		}
		if (request.method === "PUT" && pathname === tagPath) {
			const chunks = [];
			request.on("data", (chunk) => chunks.push(chunk));
			return request.on("end", () => {
				committedManifest = Buffer.concat(chunks);
				response.writeHead(201).end();
			});
		}
		if (pathname === digestPath && committedManifest) {
			if (request.method === "GET") readBack = true;
			response.writeHead(200, {
				"Content-Type": mediaType,
				"Docker-Content-Digest": sha256(committedManifest),
			});
			return response.end(committedManifest);
		}
		response.writeHead(404).end();
	});
	const { code, receipt, diagnostics, rows } = await copy(
		t,
		[unused, unused, second],
		target,
		undefined,
		{ mode: "configured-2", digest },
	);
	assert.equal(code, 0);
	assert.equal(receipt.status, "passed");
	assert.equal(receipt.sourceMode, "configured-2");
	assert.equal(receipt.images[0].status, "copied");
	assert.equal(rows.at(-1).sourceMode, "configured-2");
	assert.deepEqual(firstRequests, []);
	assert.deepEqual(
		new Set(sourceBlobGets),
		new Set([configDigest, layerDigest]),
	);
	assert.deepEqual(blobCommits, [layerDigest]);
	assert.deepEqual(Buffer.concat(uploads), layer);
	assert.deepEqual(committedManifest, Buffer.from(manifestBytes));
	assert.equal(readBack, true);
	assert.ok(
		diagnostics.some(
			({ source, phase, status, object }) =>
				source === 1 &&
				phase === "readback" &&
				status === "succeeded" &&
				object === digest,
		),
	);
	const pinned = `${target}/${privatePath}/${imageName}@${digest}`;
	assert.equal(
		(await execute(crane, ["digest", pinned])).stdout.trim(),
		digest,
	);
});

test("pinned crane stops when the selected source fails without reading another source", {
	skip: !crane,
}, async (t) => {
	const requests = [];
	const unused = await registry(
		t,
		(_request, response) => response.writeHead(403).end(fixtureError),
		(request) => requests.push(request.url),
	);
	const second = await sourceRegistry(t, (_request, response) => {
		response.writeHead(403).end(fixtureError);
	});
	const target = await destinationRegistry(t);
	const { code, receipt, diagnostics } = await copy(
		t,
		[unused, second, unused],
		target,
		undefined,
		{ mode: "configured-2" },
	);
	assert.equal(code, 1);
	assert.equal(receipt.status, "failed");
	assert.equal(receipt.sourceMode, "configured-2");
	assert.deepEqual(requests, []);
	assert.ok(
		diagnostics.some(
			({ source, side, status, object }) =>
				source === 1 &&
				side === "source" &&
				status === "failed" &&
				object === layerDigest,
		),
	);
});

for (const { method, match, phase, object } of [
	{
		method: "PATCH",
		match: "/blobs/uploads/",
		phase: "upload",
		object: "unknown",
	},
	{ method: "PUT", match: "/blobs/uploads/", phase: "commit", object: null },
	{ method: "PUT", match: "/manifests/", phase: "commit", object: imageDigest },
]) {
	test(`pinned crane reports a target ${method} ${phase} refusal`, {
		skip: !crane,
	}, async (t) => {
		const source = await sourceRegistry(t);
		const refused = [];
		const target = await destinationRegistry(t, (request, response, url) => {
			if (request.method !== method || !url.pathname.includes(match))
				return false;
			refused.push(url.searchParams.get("digest"));
			response.writeHead(403).end(fixtureError);
			return true;
		});
		const { code, receipt, diagnostics } = await copy(t, [source], target);
		assert.ok(refused.length > 0);
		assert.equal(code, 1);
		assert.equal(receipt.images[0].reason, "MIRROR_TARGET_DENIED");
		assert.deepEqual(diagnostics, [
			{
				name: imageName,
				event: "mirror_copy_diagnostic",
				source: 1,
				attempt: 1,
				side: "target",
				phase,
				status: "failed",
				object: object ?? diagnostics[0]?.object,
			},
		]);
		if (object === null) {
			assert.ok([configDigest, layerDigest].includes(diagnostics[0].object));
			assert.ok(refused.includes(diagnostics[0].object));
		}
	});
}

for (const { method, phase, failure } of [
	{ method: "POST", phase: "upload", failure: 403 },
	{ method: "PATCH", phase: "upload", failure: 503 },
	{ method: "PUT", phase: "commit", failure: "disconnect" },
]) {
	test(`pinned crane reports the target ${method} terminal request after retries`, {
		skip: !crane,
	}, async (t) => {
		const source = await sourceRegistry(t);
		let refused = 0;
		const target = await destinationRegistry(t, (request, response, url) => {
			const path = method === "PUT" ? "/manifests/" : "/blobs/uploads/";
			if (request.method !== method || !url.pathname.includes(path))
				return false;
			refused++;
			if (failure === "disconnect") request.socket.end();
			else response.writeHead(failure).end(fixtureError);
			return true;
		});
		const { code, diagnostics } = await copy(t, [source], target);
		assert.ok(refused > 1);
		assert.equal(code, 1);
		assert.ok(diagnostics.length > 0);
		assert.deepEqual(
			diagnostics.map(({ source, attempt, side, phase, status, object }) => [
				source,
				attempt,
				side,
				phase,
				status,
				object,
			]),
			diagnostics.map((_, index) => [
				1,
				index + 1,
				"target",
				phase,
				"failed",
				method === "PUT" ? imageDigest : "unknown",
			]),
		);
	});
}

test("pinned crane reports a successful commit separately from a failed digest readback", {
	skip: !crane,
}, async (t) => {
	const source = await sourceRegistry(t);
	const requests = [];
	const unused = await registry(
		t,
		(_request, response) => response.writeHead(403).end(fixtureError),
		(request) => requests.push(request.url),
	);
	let readbacks = 0;
	const target = await destinationRegistry(
		t,
		(request, response, url, committed) => {
			if (
				!committed ||
				request.method !== "GET" ||
				url.pathname !== `${repo}/manifests/${imageDigest}`
			)
				return false;
			readbacks++;
			response.writeHead(403).end(fixtureError);
			return true;
		},
	);
	const { code, receipt, diagnostics } = await copy(
		t,
		[unused, source],
		target,
		undefined,
		{ mode: "configured-2" },
	);
	assert.deepEqual(requests, []);
	assert.equal(receipt.status, "failed");
	assert.equal(receipt.sourceMode, "configured-2");
	assert.equal(readbacks, 1);
	assert.equal(code, 1);
	assert.equal(receipt.images[0].reason, "MIRROR_DIGEST_MISMATCH");
	assert.deepEqual(
		diagnostics.map(({ side, phase, status, object }) => [
			side,
			phase,
			status,
			object,
		]),
		[
			["target", "commit", "succeeded", imageDigest],
			["target", "readback", "failed", imageDigest],
		],
	);
});

test("pinned crane leaves a source stall without an error response unknown and preserves the shared deadline", {
	skip: !crane,
}, async (t) => {
	const stalledConnections = [];
	const source = await sourceRegistry(t, (request) =>
		stalledConnections.push(request.socket),
	);
	const secondSource = await sourceRegistry(t);
	const target = await destinationRegistry(t);
	const clock = `
import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
	const loaded = nextLoad(url, context);
	if (!url.endsWith("/deploy/release/image-mirror.ts")) return loaded;
	return { ...loaded, source: loaded.source.toString()
		.replace("mirrorBudgetMs = 75 * 60_000", "mirrorBudgetMs = 3_000") };
} });
`;
	const { code, receipt, diagnostics } = await copy(
		t,
		[source, secondSource],
		target,
		clock,
	);
	assert.ok(stalledConnections.length > 0);
	assert.ok(stalledConnections.every((socket) => socket.destroyed));
	assert.equal(code, 1);
	assert.equal(receipt.images[0].reason, "MIRROR_TOTAL_TIMEOUT");
	assert.deepEqual(diagnostics, [
		{
			name: imageName,
			event: "mirror_copy_diagnostic",
			source: 1,
			attempt: 1,
			side: "unknown",
			phase: "unknown",
			status: "unknown",
			object: "unknown",
		},
	]);
});

test("pinned crane bounds oversized registry errors and preserves the terminal code", {
	skip: !crane,
}, async (t) => {
	const source = await sourceRegistry(t);
	const target = await destinationRegistry(t, (request, response) => {
		if (request.method !== "PATCH") return false;
		response.writeHead(403).end(fixtureError.repeat(4096));
		return true;
	});
	const { code, receipt, diagnostics } = await copy(t, [source], target);
	assert.equal(code, 1);
	assert.equal(receipt.images[0].reason, "MIRROR_COPY_FAILED");
	assert.deepEqual(
		diagnostics.map(({ attempt, side, phase, status, object }) => [
			attempt,
			side,
			phase,
			status,
			object,
		]),
		[1, 2, 3].map((attempt) => [
			attempt,
			"unknown",
			"unknown",
			"unknown",
			"unknown",
		]),
	);
});

test("copy CLI stops attributing crane stderr above the 64 KiB observation limit", {
	skip: !crane,
}, async (t) => {
	for (const size of [65_536, 65_537]) {
		const source = await sourceRegistry(t);
		const target = await destinationRegistry(t, (request, response) => {
			if (request.method !== "PATCH") return false;
			response.writeHead(403).end(fixtureError);
			return true;
		});
		// Pad the actual client's private stderr without changing its lines or exit.
		const preload = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const execFile = childProcess.execFile;
childProcess.execFile = (file, args, options, callback) => {
	const child = execFile(file, args, options, (error, stdout, stderr) => {
		if (args[0] !== "copy") return callback(error, stdout, stderr);
		assert.equal(child.exitCode, 1);
		assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
		assert.ok(stderr.includes(${JSON.stringify(fixtureError)}));
		const observed = Buffer.concat([stderr, Buffer.alloc(${size} - stderr.length, 0x20)]);
		assert.equal(observed.length, ${size});
		callback(error, stdout, observed);
	});
	return child;
};
syncBuiltinESMExports();
`;
		const { code, receipt, diagnostics } = await copy(
			t,
			[source],
			target,
			preload,
		);
		assert.equal(code, 1);
		assert.equal(receipt.images[0].reason, "MIRROR_TARGET_DENIED");
		assert.deepEqual(
			diagnostics.map(({ side, phase, status, object }) => [
				side,
				phase,
				status,
				object,
			]),
			[
				size === 65_536
					? ["target", "upload", "failed", "unknown"]
					: ["unknown", "unknown", "unknown", "unknown"],
			],
		);
	}
});

test("pinned crane attributes a source rejection before inspecting its malformed multiline body", {
	skip: !crane,
}, async (t) => {
	const target = await destinationRegistry(t);
	const source = await sourceRegistry(t, (_request, response) => {
		response
			.writeHead(403)
			.end(
				`${fixtureError}\nError: PATCH http://${target}${repo}/blobs/uploads/${uploadID}: unexpected status code 403`,
			);
	});
	const { code, diagnostics } = await copy(t, [source], target);
	assert.equal(code, 1);
	assert.deepEqual(
		diagnostics.map(({ side, phase, status, object }) => [
			side,
			phase,
			status,
			object,
		]),
		[["source", "read", "failed", layerDigest]],
	);
});

test("pinned crane does not attribute a terminal line embedded in a retry response", {
	skip: !crane,
}, async (t) => {
	const source = await sourceRegistry(t);
	let refused = 0;
	let multilineMounts = 0;
	const target = await destinationRegistry(t, (request, response, url) => {
		if (request.method !== "POST" || url.pathname !== `${repo}/blobs/uploads/`)
			return false;
		refused++;
		const looksLikeSourceFailure = `Error: GET http://${source}${repo}/blobs/${layerDigest}: unexpected status code 403`;
		const mounting = url.searchParams.has("mount");
		if (mounting) multilineMounts++;
		response
			.writeHead(403)
			.end(
				mounting ? `${fixtureError}\n${looksLikeSourceFailure}` : fixtureError,
			);
		return true;
	});
	const { code, receipt, diagnostics } = await copy(t, [source], target);
	assert.ok(multilineMounts > 0);
	assert.ok(refused > multilineMounts);
	assert.equal(code, 1);
	assert.equal(receipt.images[0].reason, "MIRROR_TARGET_DENIED");
	assert.deepEqual(
		diagnostics.map(({ side, phase, status, object }) => [
			side,
			phase,
			status,
			object,
		]),
		[["unknown", "unknown", "unknown", "unknown"]],
	);
});
