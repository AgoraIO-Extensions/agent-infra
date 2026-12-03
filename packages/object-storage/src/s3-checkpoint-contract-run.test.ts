import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { expect, it } from "vitest";
import { startMinioFileFixtureV1 } from "./minio.test-support.ts";
import { runCheckpointS3Contract } from "./s3-checkpoint-contract.test-support.ts";

it("reports each capability and cleans all pages of separately versioned probe objects", async () => {
	const { storage, client, bucket, prefix, close } =
		await startMinioFileFixtureV1();
	try {
		const result = await runCheckpointS3Contract({
			storage,
			client,
			bucket,
			prefix,
			timeoutMs: 10000,
		});
		expect(result).toMatchObject({
			versioning: { status: "pass" },
			listAccess: { status: "pass" },
			emptyPrefix: { status: "pass" },
			conditionalCreate: { status: "pass" },
			sdkConcurrentConflict: { status: "pass" },
			adapterConcurrentUpload: { status: "pass" },
			versionRead: { status: "pass" },
			versionListing: { status: "pass" },
			versionDeletion: { status: "pass" },
			replay: { status: "pass" },
			cleanupConfirmation: { status: "pass" },
		});
		expect(await storage.scan(null, 1)).toEqual({ objects: [], cursor: null });
	} finally {
		await close();
	}
}, 60000);

it("continues independent checks after a replay failure and leaves late writes unconfirmed", async () => {
	const { storage, client, bucket, prefix, close } =
		await startMinioFileFixtureV1();
	try {
		let uploads = 0;
		let lateObjectRef = "";
		const result = await runCheckpointS3Contract({
			storage: {
				...storage,
				async upload(request) {
					if (++uploads === 2) {
						lateObjectRef = request.objectRef;
						throw new Error("simulated lost response during PUT");
					}
					return storage.upload(request);
				},
			},
			client,
			bucket,
			prefix,
			timeoutMs: 10000,
		});
		expect(result).toMatchObject({
			replay: { status: "failed" },
			versionRead: { status: "pass" },
			versionListing: { status: "pass" },
			versionDeletion: { status: "pass" },
			observedVersionCleanup: { status: "pass" },
			cleanupConfirmation: {
				status: "not_run",
				reason: "write_outcome_unknown",
			},
		});
		expect(lateObjectRef).toBeTruthy();
		const Key = `${prefix}${lateObjectRef}`;
		const late = await client.send(
			new PutObjectCommand({ Bucket: bucket, Key, Body: "late write" }),
		);
		const readback = await runCheckpointS3Contract({
			storage,
			client,
			bucket,
			prefix,
			timeoutMs: 10000,
		});
		expect(readback).toMatchObject({
			listAccess: { status: "pass" },
			emptyPrefix: { status: "failed" },
			versionRead: { status: "not_run", reason: "prefix_not_empty" },
			cleanupConfirmation: { status: "not_run", reason: "prefix_not_empty" },
		});
		expect((await storage.scan(null, 10)).objects).toEqual([
			expect.objectContaining({
				objectRef: lateObjectRef,
				version: late.VersionId,
			}),
		]);
		await client.send(
			new DeleteObjectCommand({
				Bucket: bucket,
				Key,
				VersionId: late.VersionId,
			}),
		);
	} finally {
		await close();
	}
}, 60000);
