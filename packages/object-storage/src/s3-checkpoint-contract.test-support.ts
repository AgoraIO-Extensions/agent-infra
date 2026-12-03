import { createHash, randomUUID } from "node:crypto";
import {
	DeleteObjectCommand,
	GetBucketVersioningCommand,
	PutObjectCommand,
	type S3Client,
} from "@aws-sdk/client-s3";
import { expect } from "vitest";
import {
	assertObjectStoragePinnedReadV1,
	assertObjectStorageReplayV1,
	assertObjectStorageUploadV1,
	createObjectStorageConformanceFixtureV1,
	listObjectStorageConformanceVersionsV1,
} from "./conformance.ts";
import type { ObjectStorageDataV1 } from "./types.ts";

const steps = [
	"versioning",
	"listAccess",
	"emptyPrefix",
	"conditionalCreate",
	"sdkConcurrentConflict",
	"adapterConcurrentUpload",
	"adapterUpload",
	"replay",
	"versionFixture",
	"versionRead",
	"versionListing",
	"versionDeletion",
	"observedVersionCleanup",
	"cleanupConfirmation",
] as const;
type Step = (typeof steps)[number];
type BlockedReason =
	| "configuration_invalid"
	| "versioning_not_verified"
	| "list_access_not_verified"
	| "prefix_not_empty"
	| "upload_fixture_unavailable"
	| "version_fixture_unavailable"
	| "write_outcome_unknown"
	| "cleanup_not_verified";
type Outcome =
	| { status: "pass" | "failed" }
	| { status: "not_run"; reason: BlockedReason };

export function checkpointS3BlockedReceipt(reason: BlockedReason) {
	return Object.fromEntries(
		steps.map((step) => [step, { status: "not_run", reason }]),
	) as Record<Step, Outcome>;
}

function providerStatus(error: unknown) {
	return (error as { $metadata?: { httpStatusCode?: number } } | null)
		?.$metadata?.httpStatusCode;
}

export async function assertCheckpointAdapterConcurrentUpload(
	storage: ObjectStorageDataV1,
	objectRef: string,
) {
	const {
		request: { descriptor, expiresAt },
	} = createObjectStorageConformanceFixtureV1();
	const bothStarted = Promise.withResolvers<boolean>();
	const releaseBodies = Promise.withResolvers<void>();
	let started = 0;
	const input = (text: string) => {
		const bytes = Buffer.from(text);
		return {
			objectRef,
			expiresAt,
			descriptor: {
				...descriptor,
				sizeBytes: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
			body: new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						// The Adapter consumes the body after its existence check and presigning.
						if (++started === 2) bothStarted.resolve(true);
						await releaseBodies.promise;
						controller.enqueue(bytes);
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			),
		};
	};

	const firstInput = input("first contract contender");
	const secondInput = input("second contract contender");
	const attempts = [
		storage.upload(firstInput),
		storage.upload(secondInput),
	] as const;
	const raced = await Promise.race([
		bothStarted.promise,
		...attempts.map((attempt) =>
			attempt.then(
				() => false,
				() => false,
			),
		),
	]);
	releaseBodies.resolve();
	const [first, second] = await Promise.allSettled(attempts);
	expect(raced).toBe(true);

	const [winner, loser, winningInput] =
		first.status === "fulfilled"
			? [first, second, firstInput]
			: [second, first, secondInput];
	expect(loser).toMatchObject({
		status: "rejected",
		reason: { code: "conflict" },
	});
	if (winner.status !== "fulfilled")
		throw new Error("No successful Adapter upload");
	expect(winner.value.sha256).toBe(winningInput.descriptor.sha256);
	expect(winner.value.version).toBeTruthy();
	expect(await storage.scan(null, 2, objectRef)).toEqual({
		objects: [
			expect.objectContaining({ objectRef, version: winner.value.version }),
		],
		cursor: null,
	});
}

export async function runCheckpointS3Contract({
	storage,
	client,
	bucket: Bucket,
	prefix,
	timeoutMs,
}: {
	storage: ObjectStorageDataV1;
	client: S3Client;
	bucket: string;
	prefix: string;
	timeoutMs: number;
}) {
	const outcomes = checkpointS3BlockedReceipt("versioning_not_verified");
	async function check<T>(step: Step, run: () => Promise<T>) {
		try {
			const result = await run();
			outcomes[step] = { status: "pass" };
			return result;
		} catch {
			outcomes[step] = { status: "failed" };
			return undefined;
		}
	}

	const requestOptions = () => ({
		abortSignal: AbortSignal.timeout(timeoutMs),
	});
	const versioning = await check("versioning", async () => {
		const result = await client.send(
			new GetBucketVersioningCommand({ Bucket }),
			requestOptions(),
		);
		expect(result.Status).toBe("Enabled");
		return true;
	});
	const page = await check("listAccess", () => storage.scan(null, 1));
	const emptyPrefix =
		page &&
		(await check("emptyPrefix", async () => {
			expect(page).toEqual({ objects: [], cursor: null });
			return true;
		}));
	if (!versioning || !emptyPrefix) {
		const reason = !page
			? "list_access_not_verified"
			: !emptyPrefix
				? "prefix_not_empty"
				: "versioning_not_verified";
		const blocked = checkpointS3BlockedReceipt(reason);
		return {
			...blocked,
			versioning: outcomes.versioning,
			listAccess: outcomes.listAccess,
			emptyPrefix: page ? outcomes.emptyPrefix : blocked.emptyPrefix,
		};
	}

	const written = new Set<string>();
	let unknownWrite = false;
	async function put(
		objectRef: string,
		Body: string | Buffer,
		conditional = false,
	) {
		written.add(objectRef);
		try {
			return await client.send(
				new PutObjectCommand({
					Bucket,
					Key: `${prefix}${objectRef}`,
					Body,
					ContentType: "text/plain",
					IfNoneMatch: conditional ? "*" : undefined,
				}),
				requestOptions(),
			);
		} catch (error) {
			if (!conditional || ![409, 412].includes(providerStatus(error) ?? 0))
				unknownWrite = true;
			throw error;
		}
	}
	const upload: ObjectStorageDataV1["upload"] = async (input) => {
		written.add(input.objectRef);
		try {
			return await storage.upload(input);
		} catch (error) {
			// The Adapter can report a failure after the provider received the PUT.
			unknownWrite = true;
			throw error;
		}
	};

	try {
		await check("conditionalCreate", async () => {
			const objectRef = randomUUID();
			const winner = await put(objectRef, "first", true);
			expect(winner.VersionId).toBeTruthy();
			await expect(put(objectRef, "second", true)).rejects.toMatchObject({
				$metadata: { httpStatusCode: 412 },
			});
			expect((await storage.scan(null, 2, objectRef)).objects).toEqual([
				expect.objectContaining({ version: winner.VersionId }),
			]);
		});
		await check("sdkConcurrentConflict", async () => {
			const objectRef = randomUUID();
			const [first, second] = await Promise.allSettled([
				put(objectRef, "first", true),
				put(objectRef, "second", true),
			]);
			const [winner, loser] =
				first.status === "fulfilled" ? [first, second] : [second, first];
			expect(winner.status).toBe("fulfilled");
			expect(loser.status).toBe("rejected");
			if (winner.status !== "fulfilled" || loser.status !== "rejected")
				throw new Error();
			expect(winner.value.VersionId).toBeTruthy();
			expect([409, 412]).toContain(providerStatus(loser.reason));
			expect((await storage.scan(null, 2, objectRef)).objects).toEqual([
				expect.objectContaining({ version: winner.value.VersionId }),
			]);
		});
		const replayFixture = createObjectStorageConformanceFixtureV1();
		const trackedStorage = { ...storage, upload };
		const stored = await check("adapterUpload", () =>
			assertObjectStorageUploadV1(trackedStorage, replayFixture),
		);
		if (stored) {
			await check("replay", () =>
				assertObjectStorageReplayV1(trackedStorage, replayFixture, stored),
			);
		} else {
			outcomes.replay = {
				status: "not_run",
				reason: "upload_fixture_unavailable",
			};
		}

		await check("adapterConcurrentUpload", async () => {
			const objectRef = randomUUID();
			written.add(objectRef);
			try {
				await assertCheckpointAdapterConcurrentUpload(storage, objectRef);
			} catch (error) {
				// An unexpected Adapter outcome may hide a PUT accepted by the provider.
				unknownWrite = true;
				throw error;
			}
		});

		const fixture = createObjectStorageConformanceFixtureV1();
		const {
			bytes,
			request: { objectRef, expiresAt },
		} = fixture;
		const versions = await check("versionFixture", async () => {
			const original = await put(objectRef, bytes);
			const superseded = await put(objectRef, "superseded");
			const current = await put(objectRef, "current");
			if (!original.VersionId || !superseded.VersionId || !current.VersionId)
				throw new Error();
			const ids = [original.VersionId, superseded.VersionId, current.VersionId];
			expect(new Set(ids).size).toBe(3);
			return {
				version: original.VersionId,
				etag: original.ETag,
				superseded: superseded.VersionId,
				current: current.VersionId,
				ids,
			};
		});
		if (versions) {
			await check("versionRead", async () => {
				if (!versions.etag) throw new Error();
				expect(await storage.inspect(objectRef)).toMatchObject({
					version: versions.current,
				});
				await assertObjectStoragePinnedReadV1(
					storage,
					{
						objectRef,
						expiresAt,
						version: versions.version,
						etag: versions.etag,
					},
					bytes,
				);
			});
			await check("versionListing", async () => {
				const listed = await listObjectStorageConformanceVersionsV1(
					storage,
					objectRef,
				);
				expect(listed.map(({ version }) => version).sort()).toEqual(
					versions.ids.toSorted(),
				);
			});
			await check("versionDeletion", async () => {
				await storage.remove(objectRef, versions.superseded);
				await storage.remove(objectRef, versions.superseded);
				expect(
					await storage.inspect(objectRef, versions.superseded),
				).toBeNull();
				expect(await storage.inspect(objectRef)).toMatchObject({
					version: versions.current,
				});
			});
		} else {
			for (const step of [
				"versionRead",
				"versionListing",
				"versionDeletion",
			] as const)
				outcomes[step] = {
					status: "not_run",
					reason: "version_fixture_unavailable",
				};
		}
	} finally {
		await check("observedVersionCleanup", async () => {
			const cleaned = await Promise.allSettled(
				Array.from(written, async (objectRef) => {
					// Collect every page before deleting, so removed versions cannot invalidate a cursor.
					const versions = await listObjectStorageConformanceVersionsV1(
						storage,
						objectRef,
					);
					for (const { version: VersionId } of versions) {
						await client.send(
							new DeleteObjectCommand({
								Bucket,
								Key: `${prefix}${objectRef}`,
								VersionId,
							}),
							requestOptions(),
						);
					}
				}),
			);
			expect(cleaned.every(({ status }) => status === "fulfilled")).toBe(true);
		});
	}
	if (unknownWrite) {
		outcomes.cleanupConfirmation = {
			status: "not_run",
			reason: "write_outcome_unknown",
		};
	} else if (outcomes.observedVersionCleanup.status === "pass") {
		await check("cleanupConfirmation", async () => {
			expect(await storage.scan(null, 1)).toEqual({
				objects: [],
				cursor: null,
			});
		});
	} else {
		outcomes.cleanupConfirmation = {
			status: "not_run",
			reason: "cleanup_not_verified",
		};
	}
	return outcomes;
}
