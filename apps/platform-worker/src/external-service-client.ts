import { createHash } from "node:crypto";
import {
	ExternalServiceManifest,
	externalServiceOrigin,
} from "@agent-infra/contracts/pilot";
import { maximumRuntimeEventReplayPageBytesV4 } from "@agent-infra/contracts/runtime";
import { validatePlatformSecretRecordV1 } from "@agent-infra/contracts/workload";
import type { SecretActivationDecryptorPortV1 } from "@agent-infra/platform-core";

type Version = {
	id: string;
	revision: number;
	url: string;
	credential: unknown;
};
export type ExternalServiceRequest = (
	path: string,
	body?: unknown,
) => Promise<unknown>;

const controlResponseBytes = 65_536;
// A JSON escape can expand one UTF-8 byte to six; leave the control envelope its own allowance.
const resultResponseBytes =
	6 * maximumRuntimeEventReplayPageBytesV4 + controlResponseBytes;

export class ExternalServiceHttpError extends Error {
	constructor(readonly status: number) {
		super("External service request failed");
	}
}

export async function withExternalServiceClient<T>(
	version: Version,
	decryptor: SecretActivationDecryptorPortV1,
	transport: typeof fetch,
	signal: AbortSignal,
	use: (request: ExternalServiceRequest) => Promise<T>,
): Promise<T> {
	const origin = externalServiceOrigin(version.url);
	const record = validatePlatformSecretRecordV1(version.credential);
	const expected = createHash("sha256").update(version.url).digest("hex");
	if (
		record.ownerType !== "platform" ||
		record.ownerId !== version.id ||
		record.agentId !== version.id ||
		record.secretVersion !== version.revision ||
		record.configRevision !== version.revision ||
		record.secretId !== expected ||
		record.name !== "adapter-credential"
	)
		throw new Error("Invalid external service credential binding");
	const decoded = await decryptor.decrypt({
		encryptedRecord: record,
		traceId: "external-service",
	});
	if (decoded.outcome !== "decrypted")
		throw new Error("External service credential unavailable");
	try {
		const credential = Buffer.from(decoded.plaintext).toString("utf8");
		return await use(async (path, body) => {
			const url = new URL(path, origin);
			if (url.origin !== origin)
				throw new Error("Invalid external service route");
			signal.throwIfAborted();
			const response = await transport(url, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					authorization: `Bearer ${credential}`,
					accept: "application/json",
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				signal,
				redirect: "error",
				credentials: "omit",
			});
			if (
				!response.ok ||
				response.redirected ||
				!response.body ||
				!/^application\/json\b/i.test(
					response.headers.get("content-type") ?? "",
				)
			) {
				await response.body?.cancel();
				throw new ExternalServiceHttpError(response.status);
			}
			const reader = response.body.getReader();
			const isResult = path === "/v1/executions/result";
			const limit = isResult ? resultResponseBytes : controlResponseBytes;
			const chunks: Uint8Array[] = [];
			let size = 0;
			try {
				while (true) {
					const part = await reader.read();
					if (part.done) break;
					size += part.value.length;
					if (size > limit)
						throw new Error("External service response exceeds limit");
					chunks.push(part.value);
				}
			} finally {
				await reader.cancel().catch(() => {});
			}
			const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (
				isResult &&
				typeof data === "object" &&
				data !== null &&
				"text" in data &&
				typeof data.text === "string" &&
				Buffer.byteLength(data.text) > maximumRuntimeEventReplayPageBytesV4
			)
				throw new Error("External service result exceeds limit");
			if (
				JSON.stringify(data).includes(JSON.stringify(credential).slice(1, -1))
			)
				throw new Error("Invalid external service response");
			return data;
		});
	} finally {
		decoded.plaintext.fill(0);
	}
}

export async function readExternalServiceManifest(
	request: ExternalServiceRequest,
	id: string,
	required?: "discovery" | "execution" | "model-authorization",
) {
	const manifest = ExternalServiceManifest.parse(
		await request("/.well-known/agent-infra-adapter"),
	);
	if (
		manifest.instanceId !== id ||
		(required && !manifest.capabilities.includes(required))
	)
		throw new Error("Incompatible external service adapter");
	return manifest;
}
