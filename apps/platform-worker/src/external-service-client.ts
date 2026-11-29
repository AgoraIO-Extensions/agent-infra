import { createHash } from "node:crypto";
import {
	ExternalRuntimeResultHeaderV2,
	ExternalRuntimeResultQuery,
	ExternalServiceManifest,
	externalRuntimeResultPageUnits,
	externalRuntimeResultRecordBytes,
	externalRuntimeResultStreamType,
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

// Fetch chunks and JSON records have independent boundaries, including inside UTF-8 scalars.
async function* resultRecords(body: ReadableStream<Uint8Array>) {
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let pieces: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const part = await reader.read();
			if (part.done) break;
			let offset = 0;
			while (offset < part.value.length) {
				const newline = part.value.indexOf(10, offset);
				const end = newline < 0 ? part.value.length : newline;
				const piece = part.value.subarray(offset, end);
				size += piece.length;
				if (size >= externalRuntimeResultRecordBytes)
					throw new Error("External result page exceeds limit");
				pieces.push(piece);
				if (newline < 0) break;
				yield JSON.parse(
					decoder.decode(Buffer.concat(pieces, size)),
				) as unknown;
				pieces = [];
				size = 0;
				offset = end + 1;
			}
		}
		if (size) throw new Error("Truncated external result");
	} finally {
		await reader.cancel().catch(() => {});
	}
}

async function readResultStream(
	body: ReadableStream<Uint8Array>,
	input: unknown,
) {
	const query = ExternalRuntimeResultQuery.parse(input);
	let header:
		| ReturnType<typeof ExternalRuntimeResultHeaderV2.parse>
		| undefined;
	const parts: string[] = [];
	const digest = createHash("sha256");
	let bytes = 0;
	for await (const record of resultRecords(body)) {
		if (!header) {
			header = ExternalRuntimeResultHeaderV2.parse(record);
			if (
				header.instanceId !== query.instanceId ||
				header.subjectId !== query.subjectId ||
				header.deviceRef !== query.deviceRef ||
				header.runtimeRef !== query.runtimeRef ||
				header.conversationId !== query.conversationId ||
				header.executionId !== query.executionId ||
				(query.sessionRef !== undefined &&
					query.sessionRef !== header.sessionRef)
			)
				throw new Error("Invalid external result scope");
		} else {
			if (
				typeof record !== "string" ||
				!record.length ||
				record.length > externalRuntimeResultPageUnits ||
				!record.isWellFormed()
			)
				throw new Error("Invalid external result page");
			bytes += Buffer.byteLength(record);
			if (bytes > header.textBytes)
				throw new Error("External result length mismatch");
			digest.update(record);
			parts.push(record);
		}
	}
	if (
		!header ||
		bytes !== header.textBytes ||
		digest.digest("hex") !== header.sha256
	)
		throw new Error("Incomplete external result");
	const { textBytes, sha256, ...receipt } = header;
	return { ...receipt, schemaVersion: 1, text: parts.join("") };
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
			const isResult = path === "/v1/executions/result";
			const response = await transport(url, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					authorization: `Bearer ${credential}`,
					accept: isResult
						? `${externalRuntimeResultStreamType}, application/json`
						: "application/json",
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				signal,
				redirect: "error",
				credentials: "omit",
			});
			const streaming =
				isResult &&
				response.headers.get("content-type")?.split(";", 1)[0]?.trim() ===
					externalRuntimeResultStreamType;
			if (
				!response.ok ||
				response.redirected ||
				!response.body ||
				(!streaming &&
					!/^application\/json\b/i.test(
						response.headers.get("content-type") ?? "",
					))
			) {
				await response.body?.cancel();
				throw new ExternalServiceHttpError(response.status);
			}
			if (streaming) {
				const result = await readResultStream(response.body, body);
				const { text, ...scope } = result;
				if (
					text.includes(credential) ||
					JSON.stringify(scope).includes(
						JSON.stringify(credential).slice(1, -1),
					)
				)
					throw new Error("Invalid external service response");
				return result;
			}
			const reader = response.body.getReader();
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
