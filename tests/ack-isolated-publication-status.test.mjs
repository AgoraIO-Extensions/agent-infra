import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createTemplatePublicationServiceTransportV1,
	createTemplatePublicationServiceVerifierV1,
} from "@agent-infra/platform-core";
import { statusOverPortForward } from "../deploy/ack/isolated-publication-assembly.ts";

const host = "agent-infra-template-publication.ack-community-m1-4405.svc";
const publicationId = "fixture-codex";
const path =
	"/internal/ops/standard-template-releases/" +
	publicationId +
	"/status-automatic";

test("the releaser reads the same signed record over the fixed service TLS identity on a loopback tunnel", async (t) => {
	const fixture = mkdtempSync(join(tmpdir(), "isolated-publication-status-"));
	t.after(() => rmSync(fixture, { recursive: true, force: true }));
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
			"/CN=" + host,
			"-addext",
			"subjectAltName=DNS:" + host,
			"-keyout",
			join(fixture, "key.pem"),
			"-out",
			join(fixture, "ca.pem"),
		],
		{ stdio: "ignore" },
	);
	const ca = readFileSync(join(fixture, "ca.pem"), "utf8");
	const key = readFileSync(join(fixture, "key.pem"));
	const material = {
		principalRef: "ack4405-codex-publisher",
		issuer: "ack4405-publication",
		keyVersion: "fixture",
		key: Buffer.alloc(32, 39),
		publicationId,
		deploymentRef: "original-installation",
	};
	const verifier = createTemplatePublicationServiceVerifierV1({
		currentKey: async () => material,
		consumeNonce: async () => true,
	});
	const received = [];
	const listener = createServer(
		{ key, cert: ca },
		async (request, response) => {
			try {
				const record = await verifier.resolveService(
					new Request("https://" + request.headers.host + request.url, {
						method: request.method,
						headers: request.headers,
					}),
				);
				received.push({
					remote: request.socket.remoteAddress,
					servername: request.socket.servername,
					method: request.method,
					path: request.url,
					publicationId: record?.publicationId,
					purpose: record?.purpose,
				});
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ publicationId, status: "prepared" }));
			} catch {
				response.writeHead(403).end();
			}
		},
	);
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	t.after(() => new Promise((resolve) => listener.close(resolve)));
	const port = listener.address().port;
	const sender = createTemplatePublicationServiceTransportV1({
		currentKey: async () => material,
		fetch: (request) => statusOverPortForward(publicationId, ca, port, request),
	});
	const response = await sender.request(new Request("https://" + host + path));
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		publicationId,
		status: "prepared",
	});
	assert.deepEqual(received, [
		{
			remote: "127.0.0.1",
			servername: host,
			method: "GET",
			path,
			publicationId,
			purpose: "read",
		},
	]);
	assert.throws(
		() =>
			statusOverPortForward(
				publicationId,
				ca,
				port,
				new Request(
					"https://" +
						host +
						path.replace("status-automatic", "prepare-automatic"),
					{ method: "POST" },
				),
			),
		/STATUS_ROUTE_MISMATCH/,
	);
	assert.throws(
		() =>
			statusOverPortForward(
				publicationId,
				ca,
				port,
				new Request("https://localhost" + path),
			),
		/STATUS_ROUTE_MISMATCH/,
	);
	const previousDefault = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
	try {
		await assert.rejects(
			statusOverPortForward(
				publicationId,
				"wrong-ca",
				port,
				new Request("https://" + host + path, {
					headers: { "x-platform-template-publication": "fixture" },
				}),
			),
			{ code: "DEPTH_ZERO_SELF_SIGNED_CERT" },
		);
	} finally {
		if (previousDefault === undefined)
			delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousDefault;
	}

	assert.equal(received.length, 1);
});
