import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";
import {
	ordinaryManifestRevision,
	readOrdinaryProductionTls,
} from "../deploy/ack/ordinary-production-readback.ts";

test("ordinary readback proves active rollback revisions against the archived Worker manifest", () => {
	const sourceSha = "a".repeat(40);
	const release = (
		version: number,
		description: string,
		manifest = "revision-10-manifest",
	) => ({
		version,
		info: { description },
		manifest,
		values: { deploymentRelease: { source: { sha: sourceSha } } },
	});
	const archives = new Map([
		[10, release(10, "Upgrade complete")],
		[12, release(12, "Rollback to 10")],
	]);
	const readArchive = (revision: number) => archives.get(revision)!;
	assert.equal(
		ordinaryManifestRevision(release(11, "Upgrade complete"), readArchive),
		11,
	);
	assert.equal(
		ordinaryManifestRevision(release(12, "Rollback to 10"), readArchive),
		10,
	);
	assert.equal(
		ordinaryManifestRevision(release(14, "Rollback to 12"), readArchive),
		10,
	);
	assert.throws(
		() =>
			ordinaryManifestRevision(
				release(12, "Rollback to 10", "unrelated-manifest"),
				readArchive,
			),
		/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
	);
	assert.throws(
		() => ordinaryManifestRevision(release(12, "Rollback to 12"), readArchive),
		/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
	);
	assert.throws(
		() => ordinaryManifestRevision(release(12, "Rollback to 9"), readArchive),
		/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
	);
});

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
					if (options.all)
						callback(null, [{ address: "127.0.0.1", family: 4 }], 4);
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
		path: "/internal/ops/session-compute-recovery",
		headers: {
			host: `${domain}:4443`,
			authorization: "Bearer synthetic-token",
			"content-type": "application/vnd.agent-infra.ordinary-readback.v1+json",
		},
		body: "{}",
	});
	const allWorkers = Array.from({ length: 64 }, (_, index) => ({
		uid: `aabbccdd-dddd-4ddd-8ddd-${String(index).padStart(12, "0")}`,
		capacitySha256: "a".repeat(64),
	}));
	response = JSON.stringify({
		schemaVersion: 1,
		requestSha256: "b".repeat(64),
		workers: allWorkers,
	});
	assert(Buffer.byteLength(response) > 4_096);
	assert.deepEqual(JSON.parse(await read(cert)).workers, allWorkers);
	response = "€".repeat(16_384);
	await assert.rejects(read(cert), /DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u);
});

test("ordinary readback adoption preserves Helm resource names, permissions and proxy configuration", () => {
	const deploymentRelease = { source: { sha: "a".repeat(40) } };
	const automaticTemplatePublication = {
		enabled: true,
		origin: "https://agent-infra-template-publication.agent-infra.svc",
		secretRef: { name: "publication-authority", key: "bindings" },
		clusterTLS: {
			deployerPort: true,
			caConfigMapName: "publication-ca",
			serverSecretName: "publication-server",
		},
	};
	const render = (enabled: boolean) =>
		parseAllDocuments(
			execFileSync(
				"helm",
				[
					"template",
					"agent-infra",
					"deploy/ack/chart",
					"-n",
					"agent-infra",
					"--kube-version",
					"1.36.1",
					"-f",
					"-",
				],
				{
					input: JSON.stringify({
						deploymentRelease,
						automaticTemplatePublication,
						configuration: {
							enabled: true,
							api: { "configuration.mjs": "ZXhwb3J0IHt9Ow==" },
							worker: { "configuration.mjs": "ZXhwb3J0IHt9Ow==" },
						},
						...(enabled && {
							ordinaryProductionReadback: {
								enabled: true,
								namespaceUid: "aabbccdd-dddd-4ddd-8ddd-000000000001",
								directoryTokenSecretName: "ordinary-directory-fixture",
							},
						}),
					}),
					encoding: "utf8",
				},
			),
		).map((doc) => doc.toJSON());
	const previous = render(false);
	const candidate = render(true);
	assert.deepEqual(
		candidate.map((o) => [o.kind, o.metadata.name]),
		previous.map((o) => [o.kind, o.metadata.name]),
	);
	const unaffected = (objects: typeof candidate) =>
		objects.filter((o) =>
			["ConfigMap", "Role", "RoleBinding", "Service", "NetworkPolicy"].includes(
				o.kind,
			),
		);
	assert.deepEqual(unaffected(candidate), unaffected(previous));
	const owner = candidate.find(
		(o) => o.kind === "Deployment" && o.metadata.name === "agent-infra-worker",
	);
	assert.ok(
		owner.metadata.annotations[
			"agent-infra.agora.io/ordinary-readback-installation"
		],
	);
	assert.equal(
		owner.spec.template.metadata.annotations?.[
			"agent-infra.agora.io/ordinary-readback-installation"
		],
		undefined,
	);
});
