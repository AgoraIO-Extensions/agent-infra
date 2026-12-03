import { readFile } from "node:fs/promises";
import { S3Client } from "@aws-sdk/client-s3";
import { expect, it } from "vitest";
import { createS3ObjectStorageV1 } from "./s3.ts";
import {
	checkpointS3BlockedReceipt,
	runCheckpointS3Contract,
} from "./s3-checkpoint-contract.test-support.ts";

const configurationFile = process.env.PLATFORM_CHECKPOINT_S3_CONTRACT_FILE;

it.skipIf(configurationFile === undefined)(
	"qualifies the deployed checkpoint bucket using the S3 Adapter contract",
	async () => {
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
				return undefined;
			}
		};
		const options = await load();
		if (!options) {
			console.log(
				JSON.stringify(checkpointS3BlockedReceipt("configuration_invalid")),
			);
			throw new Error("checkpoint S3 probe configuration invalid");
		}
		const { endpoint, region, credentials } = options;
		const client = new S3Client({
			endpoint,
			region,
			credentials,
			forcePathStyle: true,
			maxAttempts: 1,
			requestChecksumCalculation: "WHEN_REQUIRED",
		});
		const storage = createS3ObjectStorageV1(options);
		try {
			const receipt = await runCheckpointS3Contract({
				...options,
				storage,
				client,
			});
			console.log(JSON.stringify(receipt));
			expect(
				Object.values(receipt).every(({ status }) => status === "pass"),
			).toBe(true);
		} finally {
			storage.close();
			client.destroy();
		}
	},
	240000,
);
