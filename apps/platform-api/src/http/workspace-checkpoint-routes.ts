import { createHash, timingSafeEqual } from "node:crypto";
import {
	WorkspaceCheckpointOperationIdV1Schema,
	WorkspaceCheckpointUploadV1Schema,
} from "@agent-infra/contracts/files";
import {
	type ObjectStorageDataV1,
	ObjectStorageError,
} from "@agent-infra/object-storage";
import { sessionSandboxFileExchangeTokenV1 } from "@agent-infra/platform-core";
import type {
	PostgresWorkspaceCheckpointStoreV1,
	WorkspaceCheckpointAccessV1,
	WorkspaceCheckpointLimitsV1,
} from "@agent-infra/platform-store";
import type { Context, Hono } from "hono";
import { HttpProtocolError, parseJson, requestMetadata } from "./common.js";

const root =
	"/internal/v1/files/conversations/:conversationId/checkpoints/:purpose";
const mediaType = "application/octet-stream";
export interface WorkspaceCheckpointFileDeploymentV1
	extends WorkspaceCheckpointLimitsV1 {
	readonly storage: ObjectStorageDataV1;
	readonly maxConcurrentTransfers: number;
	readonly timeoutMs: number;
}

export interface WorkspaceCheckpointRoutesV1
	extends WorkspaceCheckpointFileDeploymentV1 {
	readonly store: PostgresWorkspaceCheckpointStoreV1;
	readonly services: readonly {
		readonly token: string;
		readonly agentIds: readonly string[];
	}[];
}

export function registerWorkspaceCheckpointRoutesV1(
	app: Hono,
	dependencies: WorkspaceCheckpointRoutesV1,
) {
	const { store, storage } = dependencies;
	if (
		[
			dependencies.maxConcurrentTransfers,
			dependencies.timeoutMs,
			dependencies.maxDeltas,
			dependencies.maxDeltaBytes,
			dependencies.maxPartBytes,
		].some((value) => !Number.isSafeInteger(value) || value < 1)
	)
		throw new Error("Checkpoint transfer limits are invalid");

	let active = 0;
	function fail(
		context: Context,
		code: ConstructorParameters<
			typeof HttpProtocolError
		>[0] = "RESOURCE_UNAVAILABLE",
	): never {
		throw new HttpProtocolError(code, requestMetadata(context.req.raw).traceId);
	}
	function access(
		context: Context,
		direction: "write" | "restore",
	): WorkspaceCheckpointAccessV1 {
		const sessionId = context.req.param("conversationId");
		const purpose = context.req.param("purpose");
		const operationId = context.req.header("X-Platform-Checkpoint-Operation");
		const authorization = context.req.header("Authorization");
		if (
			!sessionId ||
			sessionId.length > 256 ||
			!operationId ||
			!WorkspaceCheckpointOperationIdV1Schema.safeParse(operationId).success ||
			!authorization?.startsWith("Bearer ") ||
			authorization.length > 4096 ||
			(direction === "restore"
				? purpose !== "restore"
				: purpose !== "round" && purpose !== "lifecycle")
		)
			return fail(context);
		const presented = createHash("sha256")
			.update(authorization.slice(7))
			.digest();
		return {
			sessionId,
			operationId,
			purpose: purpose as WorkspaceCheckpointAccessV1["purpose"],
			authorize(scope) {
				let matched = false;
				for (const service of dependencies.services) {
					if (!service.agentIds.includes(scope.agentId)) continue;
					const expected = sessionSandboxFileExchangeTokenV1(
						service.token,
						scope,
					);
					matched =
						timingSafeEqual(
							presented,
							createHash("sha256").update(expected).digest(),
						) || matched;
				}
				return matched;
			},
		};
	}
	function scope(handler: (context: Context) => Promise<Response>) {
		return async (context: Context) => {
			context.header("Cache-Control", "private, no-store");
			context.header("X-Content-Type-Options", "nosniff");
			try {
				return await handler(context);
			} catch (error) {
				if (error instanceof HttpProtocolError) throw error;
				if (error instanceof ObjectStorageError) {
					if (error.code === "missing" || error.code === "expired")
						return fail(context);
					if (error.code === "conflict") return fail(context, "CONFLICT");
					if (error.code === "invalid") return fail(context, "INVALID_REQUEST");
				}
				return fail(context, "DEPENDENCY_UNAVAILABLE");
			}
		};
	}
	function partIndex(context: Context) {
		const part = context.req.param("part");
		return part && /^(?:0|[1-9]\d{0,3})$/.test(part) ? Number(part) : -1;
	}
	function transfer(context: Context) {
		if (active >= dependencies.maxConcurrentTransfers)
			return fail(context, "DEPENDENCY_UNAVAILABLE");
		active++;
		let released = false;
		const signal = AbortSignal.any([
			context.req.raw.signal,
			AbortSignal.timeout(dependencies.timeoutMs),
		]);
		const release = () => {
			if (released) return;
			released = true;
			active--;
		};
		return {
			expiresAt: new Date(Date.now() + dependencies.timeoutMs).toISOString(),
			signal,
			release,
		};
	}
	app.post(
		root,
		scope(async (context) => {
			const request = access(context, "write");
			if (!(await store.isCurrent(request))) return fail(context);
			const { value: upload } = await parseJson(
				context.req.raw,
				WorkspaceCheckpointUploadV1Schema,
				requestMetadata(context.req.raw).traceId,
			);
			const result = await store.reserve(request, upload, dependencies);
			if (!result) return fail(context);
			if (result.outcome === "invalid") return fail(context, "INVALID_REQUEST");
			if (result.outcome === "conflict") return fail(context, "CONFLICT");
			if (result.outcome === "upload")
				return context.json({
					outcome: "upload",
					sequence: result.intent.sequence,
					received: result.intent.parts.map(
						(part) => part.stored !== undefined,
					),
				});
			return context.json(result);
		}),
	);
	app.put(
		`${root}/parts/:part`,
		scope(async (context) => {
			const request = access(context, "write");
			const index = partIndex(context);
			const part = await store.uploadPart(request, index);
			if (!part) return fail(context);
			const { body } = context.req.raw;
			if (
				!body ||
				context.req.header("Content-Type") !== mediaType ||
				context.req.header("Content-Length") !== String(part.sizeBytes)
			)
				return fail(context, "INVALID_REQUEST");
			const { release, ...options } = transfer(context);
			try {
				const stored = await storage.upload({
					...options,
					objectRef: part.objectRef,
					body,
					descriptor: {
						name: "checkpoint-part",
						mediaType,
						sizeBytes: part.sizeBytes,
						sha256: part.sha256,
					},
				});
				if (!(await store.recordPart(request, index, part.objectRef, stored)))
					return fail(context);
				return context.body(null, 204);
			} finally {
				release();
			}
		}),
	);
	app.post(
		`${root}/confirm`,
		scope(async (context) => {
			const request = access(context, "write");
			const { release, signal } = transfer(context);
			try {
				const result = await store.confirm(request, async (parts) => {
					for (const part of parts) {
						if (signal.aborted) return false;
						const actual = await storage
							.inspect(part.objectRef, part.stored.version, signal)
							.catch((error: unknown) => {
								if (signal.aborted) return null;
								throw error;
							});
						if (
							!actual ||
							actual.version !== part.stored.version ||
							actual.etag !== part.stored.etag ||
							actual.sha256 !== part.sha256 ||
							actual.sizeBytes !== part.sizeBytes ||
							actual.mediaType !== mediaType
						)
							return false;
					}
					return !signal.aborted;
				});
				if (!result) return fail(context);
				if (result.outcome === "incomplete") return fail(context, "CONFLICT");
				return context.json(result);
			} finally {
				release();
			}
		}),
	);
	app.get(
		root,
		scope(async (context) => {
			const restore = await store.restore(access(context, "restore"));
			if (!restore) return fail(context);
			return context.json({
				sequence: restore.sequence,
				chain: restore.chain.map((archive) => ({
					sequence: archive.sequence,
					kind: archive.kind,
					workspaceBytes: archive.workspaceBytes,
					parts: archive.parts.map(({ sizeBytes, sha256 }) => ({
						sizeBytes,
						sha256,
					})),
				})),
			});
		}),
	);
	app.get(
		`${root}/parts/:part`,
		scope(async (context) => {
			const request = access(context, "restore");
			const index = partIndex(context);
			const restore = await store.restore(request);
			const part = restore?.chain.flatMap((archive) => archive.parts)[index];
			if (!part) return fail(context);
			const { release, ...options } = transfer(context);
			let download: ReadableStream<Uint8Array> | undefined;
			try {
				download = await storage.download({
					...options,
					objectRef: part.objectRef,
					version: part.stored.version,
					etag: part.stored.etag,
					expectedMetadata: { mediaType, sizeBytes: part.sizeBytes },
				});
				const current = await store.restore(request);
				if (options.signal.aborted || current?.sequence !== restore?.sequence)
					return fail(context);
				const reader = download.getReader();
				let interrupt: (() => void) | undefined;
				let cancellation: Promise<void> | undefined;
				const finish = () => {
					if (interrupt) options.signal.removeEventListener("abort", interrupt);
					release();
				};
				const cancelDownload = () =>
					(cancellation ??= reader
						.cancel()
						.catch(() => undefined)
						.finally(finish));
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						interrupt = () => {
							if (cancellation) return;
							void cancelDownload();
							controller.error(new Error("Checkpoint download interrupted"));
						};
						options.signal.addEventListener("abort", interrupt, { once: true });
						if (options.signal.aborted) interrupt();
					},
					async pull(controller) {
						try {
							const next = await reader.read();
							if (cancellation) return;
							if (!next.done) {
								controller.enqueue(next.value);
								return;
							}
							controller.close();
						} catch {
							if (cancellation) return;
							controller.error(new Error("Checkpoint download interrupted"));
						}
						finish();
					},
					cancel: cancelDownload,
				});
				return new Response(stream, {
					headers: {
						"Content-Type": mediaType,
						"Content-Length": String(part.sizeBytes),
						"Cache-Control": "private, no-store",
						"X-Content-Type-Options": "nosniff",
					},
				});
			} catch (error) {
				await download?.cancel().catch(() => undefined);
				release();
				throw error;
			}
		}),
	);
}
