import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { expect, it } from "vitest";
import { runtimeTlsFixture } from "../../../tests/runtime-tls-fixture.ts";
import {
	objectCleanupConformanceV1,
	objectStorageConformanceV1,
	objectTextDeclarationConformanceV1,
	objectUploadFenceConformanceV1,
} from "./conformance.ts";
import { startMinioFileFixtureV1 } from "./minio.test-support.ts";
import { createS3ObjectStorageV1 } from "./s3.ts";
import { assertCheckpointAdapterConcurrentUpload } from "./s3-checkpoint-contract.test-support.ts";

it("uses an explicit deployment CA while keeping HTTPS verification enabled", async () => {
	const tls = await runtimeTlsFixture({ dnsNames: ["localhost"] });
	const server = createHttpsServer(
		{ cert: tls.cert, key: tls.key },
		(request, response) => {
			response.writeHead(200, {
				"content-length": "5",
				"content-type": "text/plain",
				etag: '"test-etag"',
				"x-amz-version-id": "v1",
			});
			if (request.method === "GET") response.end("hello");
			else response.end();
		},
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	const endpoint = `https://localhost:${address.port}`;
	const defaultTlsStorage = createS3ObjectStorageV1({
		endpoint,
		region: "us-east-1",
		credentials: { accessKeyId: "test", secretAccessKey: "test" },
		bucket: "file-contract",
		prefix: "files/",
		maxObjectBytes: 1024,
		timeoutMs: 1000,
	});
	const storage = createS3ObjectStorageV1({
		endpoint,
		ca: tls.ca,
		region: "us-east-1",
		credentials: { accessKeyId: "test", secretAccessKey: "test" },
		bucket: "file-contract",
		prefix: "files/",
		maxObjectBytes: 1024,
		timeoutMs: 1000,
	});
	try {
		await expect(defaultTlsStorage.inspect(randomUUID())).rejects.toMatchObject(
			{
				code: "unavailable",
			},
		);
		await expect(storage.inspect(randomUUID())).resolves.toMatchObject({
			version: "v1",
			etag: '"test-etag"',
		});
	} finally {
		defaultTlsStorage.close();
		storage.close();
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
		await tls.cleanup();
	}
});

it("keeps S3 service failures unavailable", async () => {
	const server = createServer((_request, response) => {
		response.writeHead(503);
		response.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	const storage = createS3ObjectStorageV1({
		endpoint: `http://127.0.0.1:${address.port}`,
		region: "us-east-1",
		credentials: { accessKeyId: "test", secretAccessKey: "test" },
		bucket: "file-contract",
		prefix: "files/",
		maxObjectBytes: 1024,
		timeoutMs: 1000,
	});
	try {
		await expect(storage.inspect(randomUUID())).rejects.toMatchObject({
			code: "unavailable",
		});
	} finally {
		storage.close();
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	}
});

it.each(["HEAD", "GET"] as const)(
	"closes an in-flight S3 verification %s when the caller cancels",
	async (stalled) => {
		const started = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<boolean>();
		const server = createServer((request, response) => {
			const headers = {
				"Content-Length": "5",
				"Content-Type": "application/octet-stream",
				ETag: '"test-etag"',
				"x-amz-version-id": "v1",
			};
			if (request.method !== stalled) {
				response.writeHead(200, headers).end();
				return;
			}
			response.once("close", () => closed.resolve(true));
			if (stalled === "GET") response.writeHead(200, headers).write("h");
			started.resolve();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Missing port");
		const storage = createS3ObjectStorageV1({
			endpoint: `http://127.0.0.1:${address.port}`,
			region: "us-east-1",
			credentials: { accessKeyId: "test", secretAccessKey: "test" },
			bucket: "file-contract",
			prefix: "workspace-checkpoints/",
			contentPolicy: "workspace-checkpoint",
			maxObjectBytes: 1024,
			timeoutMs: 10_000,
		});
		const controller = new AbortController();
		const outcome = storage.inspect(randomUUID(), "v1", controller.signal).then(
			() => null,
			(error: unknown) => error,
		);
		try {
			await started.promise;
			controller.abort();
			expect(await Promise.race([closed.promise, delay(2000, false)])).toBe(
				true,
			);
			expect(await outcome).toMatchObject({ code: "unavailable" });
		} finally {
			storage.close();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	},
);

it.each([true, false])(
	"sends both competing uploads through the Adapter's signed conditional PUT when the provider enforces the precondition: %s",
	async (enforcePrecondition) => {
		const objectRef = randomUUID();
		const key = `files/${objectRef}`;
		const versions: Buffer[] = [];
		const uploads: {
			signed: boolean;
			conditional: boolean;
			checksum: boolean;
			body: string;
		}[] = [];
		const server = createServer(async (request, response) => {
			const params = new URL(request.url ?? "/", "http://localhost")
				.searchParams;
			if (params.has("versioning")) {
				response.setHeader("content-type", "application/xml");
				response.end(
					"<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>",
				);
				return;
			}
			if (params.has("versions")) {
				response.setHeader("content-type", "application/xml");
				const listed = versions
					.map(
						(_, index) =>
							`<Version><Key>${key}</Key><VersionId>v${index + 1}</VersionId><LastModified>2026-01-01T00:00:00Z</LastModified></Version>`,
					)
					.join("");
				response.end(
					`<ListVersionsResult><IsTruncated>false</IsTruncated>${listed}</ListVersionsResult>`,
				);
				return;
			}
			if (request.method === "PUT") {
				const body = await buffer(request);
				const conditional = request.headers["if-none-match"] === "*";
				uploads.push({
					signed: params.has("X-Amz-Signature"),
					conditional,
					checksum:
						request.headers["x-amz-checksum-sha256"] ===
						createHash("sha256").update(body).digest("base64"),
					body: body.toString(),
				});
				if (versions.length && conditional && enforcePrecondition) {
					response.writeHead(412).end();
				} else {
					versions.push(body);
					response.writeHead(200).end();
				}
				return;
			}
			const current = versions.at(-1);
			if (!current) {
				response.writeHead(404).end();
				return;
			}
			response
				.writeHead(200, {
					"content-length": current.length,
					"content-type": "text/plain",
					etag: '"test-etag"',
					"x-amz-version-id": `v${versions.length}`,
				})
				.end(request.method === "GET" ? current : undefined);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Missing port");
		const storage = createS3ObjectStorageV1({
			endpoint: `http://127.0.0.1:${address.port}`,
			region: "us-east-1",
			credentials: { accessKeyId: "test", secretAccessKey: "test" },
			bucket: "file-contract",
			prefix: "files/",
			maxObjectBytes: 1024,
			timeoutMs: 2000,
		});
		try {
			const probe = assertCheckpointAdapterConcurrentUpload(storage, objectRef);
			if (enforcePrecondition) await probe;
			else await expect(probe).rejects.toThrow();
			expect(uploads).toHaveLength(2);
			expect(uploads).toEqual(
				uploads.map(({ body }) => ({
					body,
					signed: true,
					conditional: true,
					checksum: true,
				})),
			);
			expect(new Set(uploads.map(({ body }) => body)).size).toBe(2);
			expect(versions).toHaveLength(enforcePrecondition ? 1 : 2);
		} finally {
			storage.close();
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	},
);

it("rejects persisted invalid text as a content conflict", async () => {
	const fixture = await startMinioFileFixtureV1();
	try {
		const objectRef = randomUUID();
		// A rejected streaming upload can leave bytes behind before validation finishes.
		const result = await fixture.client.send(
			new PutObjectCommand({
				Bucket: fixture.bucket,
				Key: `${fixture.prefix}${objectRef}`,
				Body: Buffer.from("c3fbb3c62cbafd0a", "hex"),
				ContentType: "text/csv",
			}),
		);
		expect(result.VersionId).toBeTruthy();
		await expect(fixture.storage.inspect(objectRef)).rejects.toMatchObject({
			code: "conflict",
		});
	} finally {
		await fixture.close();
	}
}, 60000);

it("retains an actual S3 fence and refuses old conditional writes after it is current", async () => {
	const fixture = await startMinioFileFixtureV1();
	try {
		await objectUploadFenceConformanceV1(fixture.storage);
		const objectRef = randomUUID();
		const fence = await fixture.storage.fenceUpload(objectRef);
		const head = await fixture.client.send(
			new HeadObjectCommand({
				Bucket: fixture.bucket,
				Key: `${fixture.prefix}${objectRef}`,
			}),
		);
		expect(head).toMatchObject({
			VersionId: fence.version,
			ContentLength: 0,
			Metadata: { "agent-infra-upload-fence": "v1" },
		});
		await expect(
			fixture.client.send(
				new PutObjectCommand({
					Bucket: fixture.bucket,
					Key: `${fixture.prefix}${objectRef}`,
					Body: Buffer.from("late write"),
					ContentType: "text/plain",
					IfNoneMatch: "*",
				}),
			),
		).rejects.toMatchObject({ $metadata: { httpStatusCode: 412 } });
		expect(await fixture.storage.fenceUpload(objectRef)).toEqual(fence);
		// A second fence models a previously unknown fence PUT completing later.
		const successor = await fixture.client.send(
			new PutObjectCommand({
				Bucket: fixture.bucket,
				Key: `${fixture.prefix}${objectRef}`,
				Body: new Uint8Array(),
				ContentLength: 0,
				ContentType: "application/vnd.agent-infra.upload-fence",
				Metadata: { "agent-infra-upload-fence": "v1" },
			}),
		);
		expect(successor.VersionId).toBeTruthy();
		expect(await fixture.storage.fenceUpload(objectRef)).toEqual({
			version: successor.VersionId,
		});
		await fixture.storage.remove(objectRef, fence.version);
		expect(await fixture.storage.inspect(objectRef, fence.version)).toBeNull();
		await expect(
			fixture.storage.remove(objectRef, successor.VersionId ?? ""),
		).rejects.toMatchObject({ code: "conflict" });
	} finally {
		await fixture.close();
	}
}, 60000);

it("uses actual versioned S3 bytes for immutable writes, confirmation and reads", async () => {
	const fixture = await startMinioFileFixtureV1();
	const storage = fixture.storage;
	try {
		await objectStorageConformanceV1(storage);
		await objectTextDeclarationConformanceV1(storage);
		const descriptor = {
			name: "hello.txt",
			mediaType: "text/plain",
			sizeBytes: 5,
			sha256:
				"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
		};
		const request = {
			objectRef: randomUUID(),
			descriptor,
			expiresAt: new Date(Date.now() + 60000).toISOString(),
		};
		const body = () =>
			new ReadableStream<Uint8Array>({
				start(c) {
					c.enqueue(new TextEncoder().encode("hello"));
					c.close();
				},
			});
		const result = await storage.upload({ ...request, body: body() });
		expect(result).toMatchObject({
			sizeBytes: 5,
			mediaType: "text/plain",
			sha256: descriptor.sha256,
		});
		expect(await storage.inspect(request.objectRef)).toEqual(result);
		expect(await storage.upload({ ...request, body: body() })).toEqual(result);
		expect(
			await new Response(
				await storage.download({
					objectRef: request.objectRef,
					version: result.version,
					etag: result.etag,
					expiresAt: request.expiresAt,
				}),
			).text(),
		).toBe("hello");
		await expect(
			storage.upload({
				...request,
				descriptor: { ...descriptor, sha256: "0".repeat(64) },
				body: body(),
			}),
		).rejects.toMatchObject({ code: "conflict" });
		await expect(
			storage.download({
				objectRef: request.objectRef,
				version: result.version,
				etag: result.etag,
				expiresAt: "2020-01-01T00:00:00Z",
			}),
		).rejects.toMatchObject({ code: "expired" });
		await objectCleanupConformanceV1(storage);
	} finally {
		await fixture.close();
	}
}, 60000);
