import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent } from "node:http";
import { setTimeout } from "node:timers/promises";
import {
	CreateBucketCommand,
	DeleteBucketCommand,
	DeleteObjectCommand,
	GetBucketVersioningCommand,
	GetObjectCommand,
	ListObjectVersionsCommand,
	PutBucketVersioningCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { expect, it } from "vitest";
import {
	evaluationMinioAdminRequest,
	provisionEvaluationMinioV1,
} from "./evaluation-minio-bootstrap.js";
import { bindEvaluationMinioTestDocker } from "./evaluation-minio-test-docker.js";
import {
	createVerifiedEvaluationObjectStorageV1,
	evaluationStorageS3Client,
	parseEvaluationStorageBindingV1,
	verifyEvaluationStorageV1,
} from "./evaluation-storage-deployment.js";

const dockerfile = readFileSync(
	new URL("../../../apps/platform-api/Dockerfile", import.meta.url),
	"utf8",
);
const image = /^FROM (\S+@sha256:[a-f0-9]{64}) AS skill-object-storage$/m.exec(
	dockerfile,
)?.[1];
if (!image) throw new Error("Missing digest-pinned ACK MinIO source");

it("provisions and verifies only the approved versioned Eval storage and runtime identity", async (test) => {
	if (!process.env.PLATFORM_LOCAL_DOCKER_CONTEXT) return test.skip();
	const docker = await bindEvaluationMinioTestDocker();
	const name = `agent-infra-eval-storage-${randomUUID()}`;
	const admin = {
		accessKeyId: randomBytes(16).toString("hex"),
		secretAccessKey: randomBytes(32).toString("base64url"),
	};
	const scope = { namespace: "agent-infra-fixture", bindingId: randomUUID() };
	const binding = parseEvaluationStorageBindingV1(
		scope,
		JSON.stringify({
			schemaVersion: 1,
			...scope,
			accessKeyId: `eval-${randomBytes(16).toString("hex")}`,
			secretAccessKey: randomBytes(32).toString("base64url"),
		}),
	);
	await docker(
		[
			"run",
			"--detach",
			"--rm",
			"--name",
			name,
			"--publish",
			"127.0.0.1::9000",
			"--env",
			"MINIO_ROOT_USER",
			"--env",
			"MINIO_ROOT_PASSWORD",
			"--entrypoint",
			"/usr/bin/minio",
			image,
			"server",
			"/data",
		],
		{
			MINIO_ROOT_USER: admin.accessKeyId,
			MINIO_ROOT_PASSWORD: admin.secretAccessKey,
		},
	).catch(() => {
		throw new Error("Cannot start the isolated MinIO fixture");
	});
	try {
		const { stdout } = await docker(["port", name, "9000/tcp"]);
		const endpoint = `http://127.0.0.1:${stdout.trim().split(":").at(-1)}`;
		let consecutiveReady = 0;
		for (let attempt = 0; attempt < 120; attempt++) {
			if (
				await fetch(`${endpoint}/minio/health/ready`, {
					signal: AbortSignal.timeout(1000),
				})
					.then((response) => response.ok)
					.catch(() => false)
			) {
				consecutiveReady++;
				if (consecutiveReady >= 3) break;
			} else {
				consecutiveReady = 0;
			}
			await setTimeout(100);
		}
		if (consecutiveReady < 3)
			throw new Error(
				"MinIO fixture did not become ready before the test deadline",
			);
		await setTimeout(250);
		const root = evaluationStorageS3Client(endpoint, admin);
		const runtime = new S3Client({
			endpoint,
			region: "us-east-1",
			forcePathStyle: true,
			credentials: binding.credentials,
			maxAttempts: 1,
			// The pinned server closes connections after rejected writes.
			requestHandler: new NodeHttpHandler({
				httpAgent: new Agent({ keepAlive: false }),
			}),
			expectContinueHeader: false,
			requestChecksumCalculation: "WHEN_REQUIRED",
		});
		try {
			const create = (bucket: string) =>
				root.send(new CreateBucketCommand({ Bucket: bucket }));
			const other = "fixture-adjacent";
			await create(other);
			await expect(
				verifyEvaluationStorageV1(runtime, binding, 5000),
			).rejects.toThrow("EVALUATION_STORAGE_NOT_READY");
			const bucket = binding.bucket;
			await create(bucket);
			await expect(
				provisionEvaluationMinioV1(endpoint, admin, binding),
			).rejects.toThrow(/^EVALUATION_STORAGE_BINDING_CONFLICT$/);
			expect(
				(await root.send(new GetBucketVersioningCommand({ Bucket: bucket })))
					.Status,
			).toBeUndefined();
			await root.send(new DeleteBucketCommand({ Bucket: bucket }));
			await provisionEvaluationMinioV1(endpoint, admin, binding);
			await provisionEvaluationMinioV1(endpoint, admin, binding);
			const store = await createVerifiedEvaluationObjectStorageV1(
				endpoint,
				binding,
				{
					maxObjectBytes: 1024,
					timeoutMs: 5000,
				},
			);
			try {
				expect((await store.scan(null, 10)).objects).toEqual([]);
				const objectRef = randomUUID();
				const bytes = Buffer.from('{"sample":1}');
				const written = await store.upload({
					objectRef,
					descriptor: {
						name: "sample.json",
						mediaType: "application/json",
						sizeBytes: bytes.length,
						sha256: createHash("sha256").update(bytes).digest("hex"),
					},
					expiresAt: new Date(Date.now() + 5000).toISOString(),
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(bytes);
							controller.close();
						},
					}),
				});
				expect(await store.inspect(objectRef, written.version)).toEqual(
					written,
				);
				await store.remove(objectRef, written.version);
			} finally {
				store.close();
			}
			const adminProbe = await evaluationMinioAdminRequest(
				runtime,
				endpoint,
				"GET",
				"user-info",
				{
					accessKey: binding.credentials.accessKeyId,
				},
			);
			expect(adminProbe.status).toBe(403);
			const key = `eval/${randomUUID()}`;
			const put = (value: string) =>
				runtime.send(
					new PutObjectCommand({ Bucket: bucket, Key: key, Body: value }),
				);
			const first = (await put("first")).VersionId;
			const latest = (await put("latest")).VersionId;
			expect(typeof first).toBe("string");
			expect(first).not.toBe(latest);
			const get = (versionId?: string) =>
				runtime.send(
					new GetObjectCommand({
						Bucket: bucket,
						Key: key,
						VersionId: versionId,
					}),
				);
			expect(await (await get(first)).Body?.transformToString()).toBe("first");
			const page = await runtime.send(
				new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key }),
			);
			expect(page.Versions?.map((entry) => entry.VersionId)).toEqual([
				latest,
				first,
			]);
			await runtime.send(
				new DeleteObjectCommand({
					Bucket: bucket,
					Key: key,
					VersionId: first,
				}),
			);
			await expect(get(first)).rejects.toMatchObject({
				name: "NoSuchVersion",
			});
			expect(await (await get(latest)).Body?.transformToString()).toBe(
				"latest",
			);

			for (const [target, prefix] of [
				[bucket, "files/"],
				[bucket, "skill-packages/"],
				[bucket, "evaluation/"],
				[other, "eval/"],
			]) {
				const adjacentKey = `${prefix}${randomUUID()}`;
				await root.send(
					new PutObjectCommand({
						Bucket: target,
						Key: adjacentKey,
						Body: "fixture",
					}),
				);
				await expect(
					runtime.send(
						new GetObjectCommand({ Bucket: target, Key: adjacentKey }),
					),
				).rejects.toMatchObject({ name: "AccessDenied" });
				await expect(
					runtime.send(
						new PutObjectCommand({
							Bucket: target,
							Key: adjacentKey,
							Body: "changed",
						}),
					),
				).rejects.toMatchObject({ name: "AccessDenied" });
				await expect(
					runtime.send(
						new ListObjectVersionsCommand({ Bucket: target, Prefix: prefix }),
					),
				).rejects.toMatchObject({ name: "AccessDenied" });
			}
			await expect(
				runtime.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
			).rejects.toMatchObject({ name: "AccessDenied" });
			await expect(
				runtime.send(
					new PutBucketVersioningCommand({
						Bucket: bucket,
						VersioningConfiguration: { Status: "Suspended" },
					}),
				),
			).rejects.toMatchObject({ name: "AccessDenied" });
			const wrong = {
				...binding,
				credentials: {
					...binding.credentials,
					secretAccessKey: randomBytes(32).toString("base64url"),
				},
			};
			await expect(
				provisionEvaluationMinioV1(endpoint, admin, wrong),
			).rejects.toThrow(/^EVALUATION_STORAGE_BINDING_CONFLICT$/);
			const excludedPrefix = new PutBucketVersioningCommand({
				Bucket: bucket,
				VersioningConfiguration: { Status: "Enabled" },
			});
			excludedPrefix.middlewareStack.add(
				(next) => (args) => {
					const request = args.request as { body: string };
					request.body =
						'<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
						"<Status>Enabled</Status><ExcludedPrefixes><Prefix>eval/</Prefix></ExcludedPrefixes>" +
						"</VersioningConfiguration>";
					return next(args);
				},
				{
					name: "setFixtureMinioExcludedPrefix",
					step: "serialize",
					priority: "low",
				},
			);
			await root.send(excludedPrefix);
			expect(
				(await root.send(new GetBucketVersioningCommand({ Bucket: bucket })))
					.Status,
			).toBe("Enabled");
			const readiness = await Promise.allSettled([
				verifyEvaluationStorageV1(runtime, binding, 5000),
				createVerifiedEvaluationObjectStorageV1(endpoint, binding, {
					maxObjectBytes: 1024,
					timeoutMs: 5000,
				}).then((storage) => storage.close()),
				provisionEvaluationMinioV1(endpoint, admin, binding),
			]);
			expect(
				readiness.map((result) =>
					result.status === "rejected" ? result.reason.message : result.status,
				),
			).toEqual([
				"EVALUATION_STORAGE_NOT_READY",
				"EVALUATION_STORAGE_NOT_READY",
				"EVALUATION_STORAGE_VERSIONING_UNAVAILABLE",
			]);
			const probe = await runtime.send(
				new PutObjectCommand({
					Bucket: bucket,
					Key: `eval/${randomUUID()}`,
					Body: "fixture",
				}),
			);
			expect(probe.VersionId).toBeUndefined();
			await root.send(
				new PutBucketVersioningCommand({
					Bucket: bucket,
					VersioningConfiguration: { Status: "Suspended" },
				}),
			);
			await expect(
				provisionEvaluationMinioV1(endpoint, admin, binding),
			).rejects.toThrow(/^EVALUATION_STORAGE_VERSIONING_UNAVAILABLE$/);
			expect(
				(await root.send(new GetBucketVersioningCommand({ Bucket: bucket })))
					.Status,
			).toBe("Suspended");
		} finally {
			runtime.destroy();
			root.destroy();
		}
	} finally {
		await docker(["rm", "--force", "--volumes", name]);
	}
}, 60000);
