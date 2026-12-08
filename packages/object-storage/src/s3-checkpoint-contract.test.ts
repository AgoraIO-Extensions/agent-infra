import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type GetBucketVersioningCommand,
	type GetBucketVersioningCommandOutput,
	type ListObjectVersionsCommand,
	type ListObjectVersionsCommandOutput,
	S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createS3ObjectStorageV1 } from "./s3.ts";
import {
	checkpointS3BlockedReceipt,
	runCheckpointS3Contract,
} from "./s3-checkpoint-contract.test-support.ts";

const configurationFile = process.env.PLATFORM_CHECKPOINT_S3_CONTRACT_FILE;

async function probeCheckpointS3(configurationFile: string) {
	const load = async () => {
		try {
			const {
				endpoint,
				region,
				bucket,
				testPrefix,
				credentialsFile,
				credentialsObject,
			} = JSON.parse(await readFile(configurationFile, "utf8"));
			const url = new URL(endpoint);
			const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1";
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
				!/^[a-zA-Z0-9_-]+\/$/.test(testPrefix) ||
				(credentialsObject !== undefined && credentialsObject !== "s3")
			)
				throw new Error();
			const supply = JSON.parse(await readFile(credentialsFile, "utf8"));
			const { accessKeyId, secretAccessKey, sessionToken } =
				credentialsObject === "s3" ? supply.s3 : supply;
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
		return await runCheckpointS3Contract({
			...options,
			storage,
			client,
		});
	} finally {
		storage.close();
		client.destroy();
	}
}

it.skipIf(configurationFile === undefined)(
	"qualifies the deployed checkpoint bucket using the S3 Adapter contract",
	async () => {
		const receipt = await probeCheckpointS3(configurationFile ?? "");
		console.log(JSON.stringify(receipt));
		expect(
			Object.values(receipt).every(({ status }) => status === "pass"),
		).toBe(true);
	},
	240000,
);

describe("checkpoint S3 probe credentials", () => {
	const sdk: {
		send(
			command: GetBucketVersioningCommand | ListObjectVersionsCommand,
		): Promise<
			GetBucketVersioningCommandOutput | ListObjectVersionsCommandOutput
		>;
	} = S3Client.prototype;
	const credentials = {
		accessKeyId: "synthetic-key",
		secretAccessKey: "synthetic-secret",
	};
	let directory: string;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "checkpoint-s3-probe-"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(directory, { recursive: true, force: true });
	});

	async function configure(supplied: unknown, credentialsObject?: unknown) {
		const credentialsFile = join(directory, "source.json");
		const probeFile = join(directory, "probe.json");
		await writeFile(credentialsFile, JSON.stringify(supplied), { mode: 0o600 });
		await writeFile(
			probeFile,
			JSON.stringify({
				endpoint: "https://s3.example.test",
				region: "us-east-1",
				bucket: "test-checkpoints",
				testPrefix: "probe-private/",
				credentialsFile,
				credentialsObject,
			}),
			{ mode: 0o600 },
		);
		return probeFile;
	}

	const temporaryCredentials = {
		...credentials,
		sessionToken: "synthetic-session",
	};

	it.each([
		{
			format: "top-level",
			source: { ...credentials, s3: temporaryCredentials },
			selection: undefined,
			selected: { ...credentials, sessionToken: undefined },
		},
		{
			format: "s3",
			source: {
				accessKeyId: "unselected-key",
				secretAccessKey: "unselected-secret",
				s3: {
					...temporaryCredentials,
					endpoint: "https://unselected.example.test",
					region: "unselected-region",
					bucket: "unselected-bucket",
					prefix: "unselected/",
				},
			},
			selection: "s3",
			selected: temporaryCredentials,
		},
	])(
		"uses $format credentials with the configured target",
		async ({ source, selection, selected }) => {
			const probeFile = await configure(source, selection);
			const send = vi.spyOn(sdk, "send").mockResolvedValue({ $metadata: {} });

			expect(await probeCheckpointS3(probeFile)).toMatchObject({
				listAccess: { status: "pass" },
				emptyPrefix: { status: "pass" },
				conditionalCreate: {
					status: "not_run",
					reason: "versioning_not_verified",
				},
			});
			expect(send.mock.calls.map(([command]) => command.input)).toEqual([
				{ Bucket: "test-checkpoints" },
				{ Bucket: "test-checkpoints", Prefix: "probe-private/", MaxKeys: 1 },
			]);
			for (const client of send.mock.contexts as S3Client[]) {
				await expect(client.config.credentials()).resolves.toMatchObject(
					selected,
				);
				await expect(client.config.region()).resolves.toBe("us-east-1");
				await expect(client.config.endpoint?.()).resolves.toMatchObject({
					hostname: "s3.example.test",
				});
			}
		},
	);

	it.each([
		{
			reason: "the selector is unknown",
			source: credentials,
			selection: "audit",
		},
		{ reason: "the selector is null", source: credentials, selection: null },
		{ reason: "s3 is missing", source: credentials, selection: "s3" },
		{
			reason: "s3 is not an object",
			source: { s3: "invalid-source" },
			selection: "s3",
		},
		{
			reason: "the selector is absent for nested credentials",
			source: { s3: credentials },
		},
		{
			reason: "the access key is missing",
			source: { s3: { secretAccessKey: "synthetic-secret" } },
			selection: "s3",
		},
		{
			reason: "the secret key has the wrong type",
			source: { s3: { ...credentials, secretAccessKey: 123 } },
			selection: "s3",
		},
		{
			reason: "the session token has the wrong type",
			source: { s3: { ...credentials, sessionToken: [] } },
			selection: "s3",
		},
	])("rejects before a request when $reason", async ({ source, selection }) => {
		const probeFile = await configure(source, selection);
		const send = vi.spyOn(sdk, "send").mockResolvedValue({ $metadata: {} });
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await expect(probeCheckpointS3(probeFile)).rejects.toThrow(
			/^checkpoint S3 probe configuration invalid$/,
		);
		expect(send).not.toHaveBeenCalled();
		expect(log.mock.calls).toEqual([
			[JSON.stringify(checkpointS3BlockedReceipt("configuration_invalid"))],
		]);
	});
});
