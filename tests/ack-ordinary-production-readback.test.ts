import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readOrdinaryProductionTls } from "../deploy/ack/ordinary-production-readback.ts";

test("ordinary production readback sends only its fixed request over the pinned TLS service identity", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ordinary-production-tls-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const domain = "agent-infra-template-publication.agent-infra.svc";
	const keyFile = join(directory, "server.key");
	const certFile = join(directory, "server.crt");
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
			`/CN=${domain}`,
			"-addext",
			`subjectAltName=DNS:${domain}`,
			"-keyout",
			keyFile,
			"-out",
			certFile,
		],
		{ stdio: "ignore" },
	);
	const [key, cert] = await Promise.all([
		readFile(keyFile),
		readFile(certFile, "utf8"),
	]);
	const received: unknown[] = [];
	let response = JSON.stringify({ schemaVersion: 1 });
	const server = createServer({ key, cert }, async (req, res) => {
		let body = "";
		for await (const part of req) body += part;
		received.push({
			method: req.method,
			path: req.url,
			headers: req.headers,
			body,
		});
		res.end(response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(
		() =>
			new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			),
	);
	const { port } = server.address() as AddressInfo;
	let hostname = "";
	const read = (ca: string) =>
		readOrdinaryProductionTls(
			ca,
			"{}",
			"synthetic-token",
			AbortSignal.timeout(3_000),
			{
				port,
				lookup(host, options, callback) {
					hostname = host;
					if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }], 4);
					else callback(null, "127.0.0.1", 4);
				},
			},
		);
	await assert.rejects(read(""));
	assert.deepEqual(JSON.parse(await read(cert)), { schemaVersion: 1 });
	assert.equal(received.length, 1);
	assert.equal(hostname, domain);
	assert.partialDeepStrictEqual(received[0], {
		method: "POST",
		path: "/internal/ops/ordinary-deployment-readback",
		headers: {
			host: `${domain}:4443`,
			authorization: "Bearer synthetic-token",
			"content-type": "application/json",
		},
		body: "{}",
	});
	const allWorkers = Array.from({ length: 64 }, (_, index) => ({
		uid: `aabbccdd-dddd-4ddd-8ddd-${String(index).padStart(12, "0")}`,
		capacitySha256: "a".repeat(64),
	}));
	response = JSON.stringify({ schemaVersion: 1, requestSha256: "b".repeat(64), workers: allWorkers });
	assert(Buffer.byteLength(response) > 4_096);
	assert.deepEqual(JSON.parse(await read(cert)).workers, allWorkers);
	response = "€".repeat(16_384);
	await assert.rejects(read(cert), /DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u);
});
