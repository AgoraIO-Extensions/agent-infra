import { readFile } from "node:fs/promises";
import {
	GetBucketVersioningCommand,
	ListObjectVersionsCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { createEvaluationObjectStorageV1 } from "./evaluation-storage.js";

export const evaluationStorageEndpoint = "http://agent-infra-minio:9000";
const evaluationStorageDirectory = "/var/run/agent-infra/evaluation-storage";

interface EvaluationStorageBindingV1 {
	readonly namespace: string;
	readonly bindingId: string;
}

export function parseEvaluationStorageBindingV1(
	binding: unknown,
	material: string,
) {
	try {
		const expected = binding as EvaluationStorageBindingV1;
		const supplied = JSON.parse(material);
		if (
			Object.keys(expected).length !== 2 ||
			typeof expected.namespace !== "string" ||
			!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(expected.namespace) ||
			typeof expected.bindingId !== "string" ||
			!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
				expected.bindingId,
			) ||
			Object.keys(supplied).length !== 5 ||
			supplied.schemaVersion !== 1 ||
			supplied.namespace !== expected.namespace ||
			supplied.bindingId !== expected.bindingId ||
			typeof supplied.accessKeyId !== "string" ||
			!/^eval-[a-f0-9]{32}$/.test(supplied.accessKeyId) ||
			typeof supplied.secretAccessKey !== "string" ||
			!/^[a-zA-Z0-9_-]{43}$/.test(supplied.secretAccessKey)
		)
			throw new Error();
		return {
			namespace: expected.namespace,
			bindingId: expected.bindingId,
			bucket: "agent-infra-eval",
			prefix: "eval/",
			credentials: {
				accessKeyId: supplied.accessKeyId as string,
				secretAccessKey: supplied.secretAccessKey as string,
			},
		} as const;
	} catch {
		throw new Error("EVALUATION_STORAGE_BINDING_INVALID");
	}
}

export async function loadAckEvaluationStorageBindingV1() {
	try {
		const [namespace, bindingId, runtime] = await Promise.all([
			readFile(`${evaluationStorageDirectory}/namespace`, "utf8"),
			readFile(`${evaluationStorageDirectory}/binding-id`, "utf8"),
			readFile(`${evaluationStorageDirectory}/runtime.json`, "utf8"),
		]);
		return parseEvaluationStorageBindingV1({ namespace, bindingId }, runtime);
	} catch {
		throw new Error("EVALUATION_STORAGE_BINDING_INVALID");
	}
}

export type ParsedEvaluationStorageBindingV1 = ReturnType<
	typeof parseEvaluationStorageBindingV1
>;

export function evaluationStorageS3Client(
	endpoint: string,
	credentials: ParsedEvaluationStorageBindingV1["credentials"],
) {
	return new S3Client({
		endpoint,
		credentials,
		region: "us-east-1",
		forcePathStyle: true,
		maxAttempts: 1,
		requestChecksumCalculation: "WHEN_REQUIRED",
		responseChecksumValidation: "WHEN_REQUIRED",
	});
}

export async function verifyEvaluationStorageV1(
	client: S3Client,
	binding: ParsedEvaluationStorageBindingV1,
	timeoutMs: number,
) {
	const abortSignal = AbortSignal.timeout(timeoutMs);
	try {
		const versioning = await client.send(
			new GetBucketVersioningCommand({ Bucket: binding.bucket }),
			{ abortSignal },
		);
		if (versioning.Status !== "Enabled") throw new Error();
		await client.send(
			new ListObjectVersionsCommand({
				Bucket: binding.bucket,
				Prefix: binding.prefix,
				MaxKeys: 1,
			}),
			{ abortSignal },
		);
		try {
			await client.send(
				new ListObjectVersionsCommand({ Bucket: binding.bucket, MaxKeys: 1 }),
				{ abortSignal },
			);
		} catch (error) {
			if ((error as { name?: string }).name === "AccessDenied") return;
			throw error;
		}
	} catch {
		throw new Error("EVALUATION_STORAGE_NOT_READY");
	}
	throw new Error("EVALUATION_STORAGE_NOT_READY");
}

interface EvaluationStorageLimitsV1 {
	readonly maxObjectBytes: number;
	readonly timeoutMs: number;
}

export async function createVerifiedEvaluationObjectStorageV1(
	endpoint: string,
	binding: ParsedEvaluationStorageBindingV1,
	options: EvaluationStorageLimitsV1,
) {
	const client = evaluationStorageS3Client(endpoint, binding.credentials);
	try {
		await verifyEvaluationStorageV1(client, binding, options.timeoutMs);
	} finally {
		client.destroy();
	}
	return createEvaluationObjectStorageV1({
		...options,
		endpoint,
		region: "us-east-1",
		bucket: binding.bucket,
		credentials: binding.credentials,
	});
}

/** Use from the protected API and Worker configuration modules. */
export async function createAckEvaluationObjectStorageV1(
	options: EvaluationStorageLimitsV1,
) {
	const binding = await loadAckEvaluationStorageBindingV1();
	return createVerifiedEvaluationObjectStorageV1(
		evaluationStorageEndpoint,
		binding,
		options,
	);
}
