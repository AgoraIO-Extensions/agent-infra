import { execFile as callback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
	CreateBucketCommand,
	PutBucketVersioningCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { createEvaluationObjectStorageV1 } from "./evaluation-storage.js";
import { createS3ObjectStorageV1 } from "./s3.ts";

const execFile = promisify(callback);
export async function startMinioFileFixtureV1(
	contentPolicy: "file" | "skill-package" | "workspace-checkpoint" = "file",
	purpose?: "eval",
	maxObjectBytes = 1024 * 1024,
) {
	const prefix =
		purpose === "eval"
			? "eval/"
			: contentPolicy === "skill-package"
				? "skill-packages/"
				: contentPolicy === "workspace-checkpoint"
					? "workspace-checkpoints/"
					: "files/";

	const name = `agent-infra-442-s3-${randomUUID()}`;
	const credentials = {
		accessKeyId: "file_contract",
		secretAccessKey: "file_contract_password",
	};
	await execFile("docker", [
		"run",
		"--detach",
		"--rm",
		"--name",
		name,
		"--publish",
		"127.0.0.1::9000",
		"--env",
		`MINIO_ROOT_USER=${credentials.accessKeyId}`,
		"--env",
		`MINIO_ROOT_PASSWORD=${credentials.secretAccessKey}`,
		"cgr.dev/chainguard/minio@sha256:4d397a26fe49d7f9ed39b8b566534848936f7efa50ab6328ac97b2a44eeabf4c",
		"server",
		"/data",
	]);
	let client: S3Client | undefined;
	try {
		const { stdout } = await execFile("docker", ["port", name, "9000/tcp"]);
		const endpoint = `http://127.0.0.1:${stdout.trim().split(":").at(-1)}`;
		for (let attempt = 0; attempt < 60; attempt++) {
			if (
				await fetch(`${endpoint}/minio/health/ready`)
					.then((r) => r.ok)
					.catch(() => false)
			)
				break;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		client = new S3Client({
			endpoint,
			region: "us-east-1",
			forcePathStyle: true,
			credentials,
			// Startup may still return XMinioServerNotInitialized (503). Use the
			// SDK's bounded transient-error retries only for fixture provisioning.
			maxAttempts: 5,
		});
		await client.send(new CreateBucketCommand({ Bucket: "file-contract" }));
		await client.send(
			new PutBucketVersioningCommand({
				Bucket: "file-contract",
				VersioningConfiguration: { Status: "Enabled" },
			}),
		);
		const storage = (
			purpose === "eval"
				? createEvaluationObjectStorageV1
				: createS3ObjectStorageV1
		)({
			endpoint,
			region: "us-east-1",
			credentials,
			bucket: "file-contract",
			prefix,
			contentPolicy,
			maxObjectBytes,
			timeoutMs: 10000,
		});
		return {
			containerName: name,
			configuration: {
				endpoint,
				region: "us-east-1",
				credentials,
				bucket: "file-contract",
				maxObjectBytes,
				timeoutMs: 10000,
			},
			storage,
			client,
			bucket: "file-contract",
			prefix,
			async replace(objectRef: string, body: Buffer, mediaType: string) {
				if (!client) throw new Error("Missing fixture client");
				await client.send(
					new PutObjectCommand({
						Bucket: "file-contract",
						Key: `${prefix}${objectRef}`,
						Body: body,
						ContentType: mediaType,
					}),
				);
			},
			async close() {
				storage.close();
				client?.destroy();
				await execFile("docker", ["rm", "--force", "--volumes", name]);
			},
		};
	} catch (error) {
		client?.destroy();
		await execFile("docker", ["rm", "--force", "--volumes", name]);
		throw error;
	}
}
