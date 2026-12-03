import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	DeleteObjectCommand,
	GetBucketVersioningCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { expect, it } from "vitest";
import {
	objectCleanupConformanceV1,
	objectStorageConformanceV1,
	objectUploadFenceConformanceV1,
} from "./conformance.ts";
import { createS3ObjectStorageV1 } from "./s3.ts";

const configurationFile = process.env.PLATFORM_CHECKPOINT_S3_CONTRACT_FILE;

it.skipIf(configurationFile === undefined)(
	"qualifies the deployed checkpoint bucket using the S3 Adapter contract",
	async () => {
		const outcomes: Record<string, "pass" | "failed"> = {};
		// Only the fixed step names and outcomes are safe to report from live probes.
		async function check(step: string, run: () => Promise<void>) {
			try {
				await run();
				outcomes[step] = "pass";
				return true;
			} catch {
				outcomes[step] = "failed";
				return false;
			}
		}

		const load = async () => {
			try {
				const { endpoint, region, bucket, testPrefix, credentialsFile } =
					JSON.parse(await readFile(configurationFile ?? "", "utf8"));
				const url = new URL(endpoint);
				const loopback =
					url.protocol === "http:" && url.hostname === "127.0.0.1";
				if (
					!(url.protocol === "https:" || loopback) ||
					url.username ||
					url.password ||
					url.search ||
					url.hash ||
					typeof region !== "string" ||
					!region ||
					typeof bucket !== "string" ||
					!bucket ||
					typeof testPrefix !== "string" ||
					!/^[a-zA-Z0-9_-]+\/$/.test(testPrefix)
				)
					throw new Error();
				const { accessKeyId, secretAccessKey, sessionToken } = JSON.parse(
					await readFile(credentialsFile, "utf8"),
				);
				if (
					typeof accessKeyId !== "string" ||
					!accessKeyId ||
					typeof secretAccessKey !== "string" ||
					!secretAccessKey ||
					(sessionToken !== undefined && typeof sessionToken !== "string")
				)
					throw new Error();
				return {
					endpoint: url.href,
					region,
					bucket,
					prefix: testPrefix,
					credentials: { accessKeyId, secretAccessKey, sessionToken },
					maxObjectBytes: 1024 * 1024,
					timeoutMs: 10000,
				};
			} catch {
				throw new Error("checkpoint S3 probe configuration invalid");
			}
		};
		const options = await load();
		const {
			bucket: Bucket,
			prefix,
			endpoint,
			region,
			credentials,
			timeoutMs,
		} = options;
		const client = new S3Client({
			endpoint,
			region,
			credentials,
			forcePathStyle: true,
			maxAttempts: 1,
			requestChecksumCalculation: "WHEN_REQUIRED",
		});
		const storage = createS3ObjectStorageV1(options);
		const written = new Set<string>();
		const scoped = {
			...storage,
			upload: (request: Parameters<typeof storage.upload>[0]) => {
				written.add(request.objectRef);
				return storage.upload(request);
			},
			fenceUpload: (objectRef: string) => {
				written.add(objectRef);
				return storage.fenceUpload(objectRef);
			},
			remove: async (objectRef: string, version: string) => {
				expect(written.has(objectRef)).toBe(true);
				await storage.remove(objectRef, version);
			},
		};
		try {
			const versioning = await check("versioning", async () => {
				const result = await client.send(
					new GetBucketVersioningCommand({ Bucket }),
					{
						abortSignal: AbortSignal.timeout(timeoutMs),
					},
				);
				expect(result.Status).toBe("Enabled");
			});
			const emptyPrefix = await check(
				"versionListingAndEmptyPrefix",
				async () => {
					expect(await storage.scan(null, 1)).toEqual({
						objects: [],
						cursor: null,
					});
				},
			);
			if (versioning && emptyPrefix) {
				await check("conditionalCreateAndConcurrentConflict", async () => {
					const objectRef = randomUUID();
					written.add(objectRef);
					const Key = `${prefix}${objectRef}`;
					const create = (body: string) =>
						client.send(
							new PutObjectCommand({
								Bucket,
								Key,
								Body: body,
								ContentType: "text/plain",
								IfNoneMatch: "*",
							}),
							{ abortSignal: AbortSignal.timeout(timeoutMs) },
						);
					const results = await Promise.allSettled([
						create("one"),
						create("two"),
					]);
					const [success] = results.filter(
						(result) => result.status === "fulfilled",
					);
					const [conflict] = results.filter(
						(result) => result.status === "rejected",
					);
					expect(success?.value.VersionId).toBeTruthy();
					expect([409, 412]).toContain(
						conflict?.reason?.$metadata?.httpStatusCode,
					);
					await expect(create("three")).rejects.toMatchObject({
						$metadata: { httpStatusCode: 412 },
					});
					expect((await storage.scan(null, 2, objectRef)).objects).toHaveLength(
						1,
					);
				});
				await check("adapterReadAndReplay", () =>
					objectStorageConformanceV1(scoped),
				);
				await check("adapterVersionListingAndDeletion", () =>
					objectCleanupConformanceV1(scoped),
				);
				await check("adapterNoncurrentReadsAndDeletion", () =>
					objectUploadFenceConformanceV1(scoped),
				);
			}
		} finally {
			if (written.size)
				await check("cleanupAndReadback", async () => {
					const results = await Promise.allSettled(
						Array.from(written, async (objectRef) => {
							const page = await storage.scan(null, 100, objectRef);
							expect(page.cursor).toBeNull();
							for (const { version } of page.objects) {
								await client.send(
									new DeleteObjectCommand({
										Bucket,
										Key: `${prefix}${objectRef}`,
										VersionId: version,
									}),
									{ abortSignal: AbortSignal.timeout(timeoutMs) },
								);
							}
						}),
					);
					const remaining = await storage.scan(null, 1);
					expect(results.every(({ status }) => status === "fulfilled")).toBe(
						true,
					);
					expect(remaining).toEqual({ objects: [], cursor: null });
				});
			storage.close();
			client.destroy();
		}
		console.log(JSON.stringify(outcomes));
		expect(Object.values(outcomes)).not.toContain("failed");
	},
	240000,
);
