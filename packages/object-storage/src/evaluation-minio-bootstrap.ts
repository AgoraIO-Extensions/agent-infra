import {
	createCipheriv,
	createHash,
	createHmac,
	pbkdf2Sync,
	randomBytes,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	CreateBucketCommand,
	GetBucketTaggingCommand,
	GetBucketVersioningCommand,
	HeadBucketCommand,
	PutBucketTaggingCommand,
	PutBucketVersioningCommand,
	type S3Client,
} from "@aws-sdk/client-s3";
import {
	evaluationStorageEndpoint,
	evaluationStorageS3Client,
	type ParsedEvaluationStorageBindingV1,
	parseEvaluationStorageBindingV1,
	verifyEvaluationStorageV1,
} from "./evaluation-storage-deployment.js";

import {
	readEvaluationStorageVersioning,
	UnapprovedEvaluationVersioning,
} from "./evaluation-storage-versioning.js";

type Credentials = ParsedEvaluationStorageBindingV1["credentials"];

function evalPolicy(binding: ParsedEvaluationStorageBindingV1) {
	const bucket = `arn:aws:s3:::${binding.bucket}`;
	return {
		Version: "2012-10-17",
		Statement: [
			{ Effect: "Deny", Action: ["admin:*"], Resource: ["arn:aws:s3:::*"] },
			{
				// A copy-source version does not identify the object being deleted.
				Effect: "Deny",
				Action: ["s3:*"],
				Resource: ["arn:aws:s3:::*"],
				Condition: { Null: { "s3:x-amz-copy-source": [false] } },
			},
			{
				Effect: "Allow",
				Action: ["s3:GetBucketVersioning"],
				Resource: [bucket],
			},
			{
				Effect: "Allow",
				Action: ["s3:ListBucketVersions"],
				Resource: [bucket],
				Condition: { StringLike: { "s3:prefix": [`${binding.prefix}*`] } },
			},
			{
				Effect: "Allow",
				Action: ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject"],
				Resource: [`${bucket}/${binding.prefix}*`],
			},
			{
				// MinIO authorizes versioned DELETE using DeleteObject and the request version.
				Effect: "Allow",
				Action: ["s3:DeleteObject"],
				Resource: [`${bucket}/${binding.prefix}*`],
				Condition: {
					StringLike: { "s3:versionid": ["?*"] },
					StringNotEquals: { "s3:versionid": ["null"] },
				},
			},
		],
	};
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).sort().join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

// MinIO Admin v3 madmin/sio single final frame (algorithm 0x02).
// https://github.com/minio/madmin-go/blob/main/encrypt.go
function userPayload(password: string, secretAccessKey: string) {
	const salt = randomBytes(32);
	const nonce = randomBytes(8);
	const key = pbkdf2Sync(password, salt, 8192, 32, "sha256");
	try {
		const header = createCipheriv(
			"aes-256-gcm",
			key,
			Buffer.concat([nonce, Buffer.alloc(4)]),
		);
		header.final();
		const message = createCipheriv(
			"aes-256-gcm",
			key,
			Buffer.concat([nonce, Buffer.from([1, 0, 0, 0])]),
		);
		message.setAAD(Buffer.concat([Buffer.from([0x80]), header.getAuthTag()]));
		return Buffer.concat([
			salt,
			Buffer.from([2]),
			nonce,
			message.update(
				JSON.stringify({ secretKey: secretAccessKey, status: "enabled" }),
			),
			message.final(),
			message.getAuthTag(),
		]);
	} finally {
		key.fill(0);
	}
}

type AdminRoute =
	| "user-info"
	| "info-canned-policy"
	| "add-canned-policy"
	| "add-user"
	| "set-user-or-group-policy";
/** Uses the existing SDK signer without passing keys to any child process. */
export async function evaluationMinioAdminRequest(
	client: S3Client,
	endpoint: string,
	method: "GET" | "PUT",
	route: AdminRoute,
	query: Record<string, string>,
	body?: Uint8Array,
) {
	const url = new URL(endpoint);
	const signer = await client.config.signer();
	const request = await signer.sign({
		protocol: url.protocol,
		hostname: url.hostname,
		port: Number(url.port) || undefined,
		path: `/minio/admin/v3/${route}`,
		query,
		method,
		headers: {
			host: url.host,
			...(body && {
				"content-length": String(body.length),
				"content-type": "application/octet-stream",
			}),
		},
		body,
	});
	const { response } = await client.config.requestHandler.handle(request, {
		abortSignal: AbortSignal.timeout(10000),
	});
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of response.body ?? []) {
		const bytes = Buffer.from(chunk);
		size += bytes.length;
		if (size > 65536)
			throw new Error("EVALUATION_STORAGE_ADMIN_RESPONSE_INVALID");
		chunks.push(bytes);
	}
	const result: unknown = size
		? JSON.parse(Buffer.concat(chunks).toString())
		: null;
	return { status: response.statusCode, result };
}

class ProvisionError extends Error {
	constructor(
		code:
			| "BINDING_CONFLICT"
			| "VERSIONING_UNAVAILABLE"
			| "ADMIN_UNAVAILABLE"
			| "IDENTITY_CONFLICT"
			| "NOT_READY"
			| "SKILL_STORE_NOT_READY",
	) {
		super(`EVALUATION_STORAGE_${code}`);
	}
}
function absent(error: unknown, name?: string) {
	return (
		(error as { $metadata?: { httpStatusCode?: number }; name?: string })
			.$metadata?.httpStatusCode === 404 &&
		(!name || (error as Error).name === name)
	);
}

export async function provisionEvaluationMinioV1(
	endpoint: string,
	admin: Credentials,
	binding: ParsedEvaluationStorageBindingV1,
): Promise<void> {
	const { credentials, prefix, namespace, bindingId, bucket } = binding;
	if (
		!admin.accessKeyId ||
		!admin.secretAccessKey ||
		admin.accessKeyId === credentials.accessKeyId ||
		admin.secretAccessKey === credentials.secretAccessKey ||
		bucket !== "agent-infra-eval" ||
		prefix !== "eval/"
	) {
		throw new ProvisionError("BINDING_CONFLICT");
	}

	const root = evaluationStorageS3Client(endpoint, admin);
	const runtime = evaluationStorageS3Client(endpoint, credentials);
	try {
		const adminCall = (
			method: "GET" | "PUT",
			route: AdminRoute,
			query: Record<string, string>,
			body?: Uint8Array,
		) =>
			evaluationMinioAdminRequest(root, endpoint, method, route, query, body);
		const accessKey = credentials.accessKeyId;
		const policyName = `agent-infra-eval-${bindingId}`;
		const policy = evalPolicy(binding);
		const seal = createHmac("sha256", credentials.secretAccessKey)
			.update(JSON.stringify([namespace, bindingId, bucket, prefix, accessKey]))
			.digest("hex");
		const tags = [
			{ Key: "agent-infra-eval-namespace", Value: namespace },
			{ Key: "agent-infra-eval-binding", Value: bindingId },
			{ Key: "agent-infra-eval-identity", Value: seal },
		];
		const readTags = async () =>
			root
				.send(new GetBucketTaggingCommand({ Bucket: bucket }), {
					abortSignal: AbortSignal.timeout(10000),
				})
				.then(({ TagSet }) => TagSet)
				.catch((error) => {
					if (absent(error, "NoSuchTagSet")) return undefined;
					throw error;
				});
		const identity = async () => {
			const { status, result } = await adminCall("GET", "user-info", {
				accessKey,
			});
			if (
				status === 404 &&
				(result as { Code?: string })?.Code === "XMinioAdminNoSuchUser"
			)
				return undefined;
			if (status !== 200 || !result || typeof result !== "object")
				throw new ProvisionError("ADMIN_UNAVAILABLE");
			return result as {
				status?: string;
				policyName?: string;
				memberOf?: unknown[];
			};
		};
		const readPolicy = async () => {
			const { status, result } = await adminCall("GET", "info-canned-policy", {
				name: policyName,
			});
			if (
				status === 404 &&
				(result as { Code?: string })?.Code === "XMinioAdminNoSuchPolicy"
			)
				return undefined;
			if (status !== 200 || !result || typeof result !== "object")
				throw new ProvisionError("ADMIN_UNAVAILABLE");
			return result;
		};
		function requireExactUser(user: Awaited<ReturnType<typeof identity>>) {
			if (
				user?.status !== "enabled" ||
				user.policyName !== policyName ||
				(user.memberOf !== undefined &&
					(!Array.isArray(user.memberOf) || user.memberOf.length !== 0))
			) {
				throw new ProvisionError("IDENTITY_CONFLICT");
			}
		}
		function requireWritten(status: number) {
			if (status !== 200 && status !== 204)
				throw new ProvisionError("ADMIN_UNAVAILABLE");
		}

		const found = await root
			.send(new HeadBucketCommand({ Bucket: bucket }), {
				abortSignal: AbortSignal.timeout(10000),
			})
			.then(() => true)
			.catch((error) => {
				if (absent(error)) return false;
				throw error;
			});
		if (found && canonical(await readTags()) !== canonical(tags))
			throw new ProvisionError("BINDING_CONFLICT");

		const [existingUser, existingPolicy] = await Promise.all([
			identity(),
			readPolicy(),
		]);
		if (!found && (existingUser || existingPolicy))
			throw new ProvisionError("IDENTITY_CONFLICT");
		if (existingUser) requireExactUser(existingUser);
		if (
			(existingPolicy && canonical(existingPolicy) !== canonical(policy)) ||
			(existingUser && !existingPolicy)
		) {
			throw new ProvisionError("IDENTITY_CONFLICT");
		}

		if (!found) {
			await root.send(new CreateBucketCommand({ Bucket: bucket }), {
				abortSignal: AbortSignal.timeout(10000),
			});
			await root.send(
				new PutBucketTaggingCommand({
					Bucket: bucket,
					Tagging: { TagSet: tags },
				}),
				{
					abortSignal: AbortSignal.timeout(10000),
				},
			);
			if (canonical(await readTags()) !== canonical(tags))
				throw new ProvisionError("BINDING_CONFLICT");
		}
		const readVersioning = () =>
			readEvaluationStorageVersioning(
				root,
				bucket,
				AbortSignal.timeout(10000),
			).catch((error) => {
				if (error instanceof UnapprovedEvaluationVersioning)
					throw new ProvisionError("VERSIONING_UNAVAILABLE");
				throw error;
			});
		const versioning = await readVersioning();
		if (versioning === "Unconfigured" && !existingUser) {
			await root.send(
				new PutBucketVersioningCommand({
					Bucket: bucket,
					VersioningConfiguration: { Status: "Enabled" },
				}),
				{ abortSignal: AbortSignal.timeout(10000) },
			);
		}
		if ((await readVersioning()) !== "Enabled")
			throw new ProvisionError("VERSIONING_UNAVAILABLE");

		if (!existingPolicy) {
			requireWritten(
				(
					await adminCall(
						"PUT",
						"add-canned-policy",
						{ name: policyName },
						Buffer.from(JSON.stringify(policy)),
					)
				).status,
			);
			if (canonical(await readPolicy()) !== canonical(policy))
				throw new ProvisionError("IDENTITY_CONFLICT");
		}
		if (!existingUser) {
			requireWritten(
				(
					await adminCall(
						"PUT",
						"add-user",
						{ accessKey },
						userPayload(admin.secretAccessKey, credentials.secretAccessKey),
					)
				).status,
			);
			requireWritten(
				(
					await adminCall("PUT", "set-user-or-group-policy", {
						policyName,
						userOrGroup: accessKey,
						isGroup: "false",
					})
				).status,
			);
		}
		requireExactUser(await identity());
		await verifyEvaluationStorageV1(runtime, binding, 10000);
	} catch (error) {
		if (error instanceof ProvisionError) throw error;
		throw new ProvisionError("NOT_READY");
	} finally {
		runtime.destroy();
		root.destroy();
	}
}

/** Invoked by the ACK Helm hook with mounted, namespace-local inputs. */
export async function provisionAckEvaluationObjectStorageV1() {
	const directory = "/var/run/agent-infra/evaluation-storage";
	let binding: ParsedEvaluationStorageBindingV1;
	try {
		const [namespace, bindingId, expectedDigest, runtime] = await Promise.all([
			readFile(`${directory}/namespace`, "utf8"),
			readFile(`${directory}/binding-id`, "utf8"),
			readFile(`${directory}/material-digest`, "utf8"),
			readFile(`${directory}/runtime.json`),
		]);
		binding = parseEvaluationStorageBindingV1(
			{ namespace, bindingId },
			runtime.toString("utf8"),
		);
		const digest = createHash("sha256")
			.update(runtime)
			.digest("hex")
			.slice(0, 48);
		if (expectedDigest !== digest)
			throw new Error("EVALUATION_STORAGE_STAGING_MISMATCH");
	} catch (error) {
		if (
			error instanceof Error &&
			error.message === "EVALUATION_STORAGE_STAGING_MISMATCH"
		)
			throw error;
		throw new Error("EVALUATION_STORAGE_BINDING_INVALID");
	}
	let admin: Credentials;
	try {
		const [accessKeyId, secretAccessKey] = await Promise.all([
			readFile(
				"/var/run/agent-infra/evaluation-storage-bootstrap/access-key",
				"utf8",
			),
			readFile(
				"/var/run/agent-infra/evaluation-storage-bootstrap/secret-key",
				"utf8",
			),
		]);
		admin = { accessKeyId, secretAccessKey };
	} catch {
		throw new ProvisionError("ADMIN_UNAVAILABLE");
	}
	if (!admin.accessKeyId || !admin.secretAccessKey)
		throw new ProvisionError("ADMIN_UNAVAILABLE");
	const skillBucket = process.env.MINIO_BUCKET;
	if (!skillBucket || skillBucket === binding.bucket)
		throw new ProvisionError("BINDING_CONFLICT");
	// The disabled release stages the credentials and runs the existing Skill hook.
	const root = evaluationStorageS3Client(evaluationStorageEndpoint, admin);
	try {
		const skill = await root.send(
			new GetBucketVersioningCommand({ Bucket: skillBucket }),
			{ abortSignal: AbortSignal.timeout(10000) },
		);
		if (skill.Status !== "Enabled") throw new Error();
	} catch {
		throw new ProvisionError("SKILL_STORE_NOT_READY");
	} finally {
		root.destroy();
	}
	await provisionEvaluationMinioV1(evaluationStorageEndpoint, admin, binding);
}
