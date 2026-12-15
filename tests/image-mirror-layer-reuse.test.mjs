import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const exec = promisify(execFile);
const cli = fileURLToPath(
	new URL("../deploy/release/image-mirror.ts", import.meta.url),
);
// Set MIRROR_TEST_CRANE to the pinned crane binary to run without downloading tools in tests.
const crane = process.env.MIRROR_TEST_CRANE;
const source = "source/agent-runtime-codex";
const target = "project/agent-runtime-codex";
const donor = "project/agent-runtime-opencode";
const mediaType = "application/vnd.oci.image.manifest.v1+json";
const digestOf = (bytes) =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const layer = gzipSync("synthetic layer");
const layerDigest = digestOf(layer);
const config = Buffer.from(
	JSON.stringify({
		os: "linux",
		architecture: "amd64",
		rootfs: { type: "layers", diff_ids: [digestOf("synthetic layer")] },
	}),
);
const configDigest = digestOf(config);
// Formatting is significant: a copy must preserve these bytes verbatim.
const manifest = Buffer.from(
	JSON.stringify(
		{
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
		},
		null,
		2,
	),
);
const digest = digestOf(manifest);
const official = `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@${digest}`;

async function registry(t, tls, mode) {
	const calls = [];
	const uploads = new Map();
	let targetLayer = mode === "present";
	let targetManifest = mode === "present" ? manifest : undefined;
	const handle = async (req, res) => {
		const url = new URL(req.url, "https://localhost");
		const { pathname } = url;
		const { method } = req;
		calls.push({
			method,
			pathname,
			mount: url.searchParams.get("mount"),
			from: url.searchParams.get("from"),
		});
		const send = (status, headers, body) => {
			res.writeHead(status, headers ?? {});
			res.end(body);
		};
		if (pathname === "/v2/") return send(200);
		if (pathname.startsWith(`/v2/${target}/blobs/uploads/`)) {
			const explicitMount = url.searchParams.get("from") === donor;
			if (method === "POST" && explicitMount && mode !== "fallback") {
				if (url.searchParams.get("mount") !== layerDigest) return send(400);
				targetLayer = true;
				return send(201, { "Docker-Content-Digest": layerDigest });
			}
			if (method === "POST") {
				const path = pathname + (explicitMount ? "declined" : "copy");
				uploads.set(path, []);
				return send(202, { Location: path });
			}
			if (method === "DELETE") {
				uploads.delete(pathname);
				return send(204);
			}
			const chunks = uploads.get(pathname);
			if (!chunks) return send(404);
			for await (const chunk of req) chunks.push(chunk);
			if (method === "PATCH") return send(202, { Location: pathname });
			if (
				method === "PUT" &&
				Buffer.concat(chunks).equals(layer) &&
				url.searchParams.get("digest") === layerDigest
			) {
				targetLayer = true;
				return send(201, { "Docker-Content-Digest": layerDigest });
			}
			return send(400);
		}
		if (pathname.startsWith(`/v2/${target}/manifests/`) && method === "PUT") {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			targetManifest = Buffer.concat(chunks);
			return send(201, { "Docker-Content-Digest": digestOf(targetManifest) });
		}
		if (
			pathname.startsWith(`/v2/${source}/manifests/`) ||
			pathname.startsWith(`/v2/${target}/manifests/`)
		) {
			const isSource = pathname.startsWith(`/v2/${source}/`);
			const bytes = isSource ? manifest : targetManifest;
			if (!bytes) return send(404);
			const body =
				(isSource && mode === "source-tampered") ||
				(!isSource && mode === "readback-tampered")
					? Buffer.concat([bytes, Buffer.from("\n")])
					: bytes;
			return send(
				200,
				{
					"Content-Type": mediaType,
					"Content-Length": body.length,
					"Docker-Content-Digest": digest,
				},
				body,
			);
		}
		const path = pathname.split("/blobs/");
		if (
			path.length === 2 &&
			[`/v2/${source}`, `/v2/${target}`].includes(path[0])
		) {
			const onTarget = path[0] === `/v2/${target}`;
			const blob =
				path[1] === configDigest
					? config
					: path[1] === layerDigest &&
							(onTarget ? targetLayer : mode === "fallback")
						? layer
						: undefined;
			if (blob)
				return send(
					200,
					{ "Content-Length": blob.length, "Docker-Content-Digest": path[1] },
					blob,
				);
		}
		send(
			404,
			{ "Content-Type": "application/json" },
			'{"errors":[{"code":"BLOB_UNKNOWN","message":"fixture-private-response"}]}',
		);
	};
	// The workstation's Go TLS client falls back to HTTP on loopback when the OS
	// trust store ignores SSL_CERT_FILE. The manual mount still uses trusted HTTPS.
	const https = createHttpsServer({ ...tls, keepAliveTimeout: 50 }, handle);
	const http = createHttpServer({ keepAliveTimeout: 50 }, handle);
	const listen = async (server) => {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => new Promise((resolve) => server.close(resolve)));
		return server.address().port;
	};
	const [httpsPort, httpPort] = await Promise.all([
		listen(https),
		listen(http),
	]);
	const dual = createServer((socket) => {
		socket.once("data", (bytes) => {
			const upstream = connect(
				bytes[0] === 22 ? httpsPort : httpPort,
				"127.0.0.1",
			);
			socket.on("error", () => upstream.destroy());
			upstream.on("error", () => socket.destroy());
			upstream.write(bytes);
			socket.pipe(upstream).pipe(socket);
		});
	});
	const targetPort = await listen(dual);
	return {
		host: `127.0.0.1:${targetPort}`,
		sourceHost: `127.0.0.1:${httpPort}`,
		calls,
		targetManifest: () => targetManifest,
	};
}

test("the CLI uses pinned crane against an OCI Registry with one missing source layer", {
	skip: !crane,
}, async (t) => {
	assert.equal(
		execFileSync(crane, ["version"], { encoding: "utf8" }).trim(),
		"0.22.1",
	);
	const directory = mkdtempSync(join(tmpdir(), "mirror-reuse-test-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const key = join(directory, "key.pem");
	const cert = join(directory, "cert.pem");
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
			"/CN=127.0.0.1",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdio: "ignore" },
	);
	const tls = { key: readFileSync(key), cert: readFileSync(cert) };

	for (const [mode, status, reason] of [
		["mounted", "copied"],
		["fallback", "copied"],
		["readback-tampered", "failed", "MIRROR_DIGEST_MISMATCH"],
		["source-tampered", "failed", "MIRROR_SOURCE_UNREADABLE"],
		["config", "failed", "MIRROR_REUSE_LAYER_INVALID"],
		["nonmember", "failed", "MIRROR_REUSE_LAYER_INVALID"],
		["present", "present"],
	]) {
		await t.test(mode, async (sub) => {
			const wire = await registry(sub, tls, mode);
			const env = {
				...process.env,
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_REF: "refs/heads/main",
				PUBLISH_RUN_ID: "",
				PUBLISH_ATTEMPT: "",
				MIRROR_REFERENCES: official,
				MIRROR_SOURCE_MODE: "configured-1",
				MIRROR_REUSE_FROM: "agent-runtime-opencode",
				MIRROR_REUSE_LAYER:
					mode === "config"
						? configDigest
						: mode === "nonmember"
							? digestOf("absent")
							: layerDigest,
				MIRROR_REPOSITORY_PREFIX: `${wire.host}/project`,
				MIRROR_SOURCE_PREFIXES: `${wire.sourceHost}/source`,
				NO_PROXY: "127.0.0.1",
				MIRROR_REGISTRY_USERNAME: "fixture-private-user",
				MIRROR_REGISTRY_PASSWORD: "fixture-private-password",
				CRANE_BIN: crane,
				NODE_EXTRA_CA_CERTS: cert,
				SSL_CERT_FILE: cert,
			};
			const plan = join(directory, `${mode}-plan.json`);
			const output = join(directory, `${mode}-receipt.json`);
			await exec(process.execPath, [cli, "plan", plan], {
				env,
				timeout: 10_000,
			});
			const {
				stdout,
				stderr,
				code = 0,
			} = await exec(process.execPath, [cli, "copy", plan, output], {
				env,
				timeout: 15_000,
			}).catch((error) => error);
			assert.ok(
				stdout?.includes("target_manifest"),
				[code, stderr, stdout, JSON.stringify(wire.calls)].join("\n"),
			);
			const saved = readFileSync(output, "utf8");
			const receipt = JSON.parse(saved);
			assert.equal(code, status === "failed" ? 1 : 0, stdout + stderr);
			assert.deepEqual(
				receipt.images.map((image) => [
					image.name,
					image.digest,
					image.status,
					image.reason,
				]),
				[["agent-runtime-codex", digest, status, reason]],
			);
			assert.doesNotMatch(
				stdout + stderr + saved,
				/127\.0\.0\.1|fixture-private|\/project|\/source/u,
			);
			const progress = stdout.trim().split("\n").map(JSON.parse);
			const mounted = ["mounted", "readback-tampered"].includes(mode);
			assert.deepEqual(
				progress
					.filter((row) => row.event === "mirror_mount_result")
					.map((row) => row.status),
				mounted ? ["mounted"] : mode === "fallback" ? ["fallback"] : [],
			);
			assert.equal(
				wire.calls.filter(
					(call) => call.from === donor && call.mount === layerDigest,
				).length,
				mounted || mode === "fallback" ? 1 : 0,
			);
			assert.equal(
				wire.calls.some(
					({ method, pathname }) =>
						method === "GET" &&
						pathname === `/v2/${source}/blobs/${layerDigest}`,
				),
				mode === "fallback",
			);
			assert.equal(
				wire.calls.some(
					({ method, pathname }) =>
						method === "DELETE" &&
						pathname === `/v2/${target}/blobs/uploads/declined`,
				),
				mode === "fallback",
			);
			assert.ok(
				wire.calls.every(
					({ method, pathname }) =>
						["GET", "HEAD"].includes(method) ||
						pathname.startsWith(`/v2/${target}/`),
				),
			);
			if (status !== "failed" || mode === "readback-tampered")
				assert.deepEqual(wire.targetManifest(), manifest);
			else assert.equal(wire.targetManifest(), undefined);
		});
	}
});
