import {
	createHash,
	type KeyObject,
	timingSafeEqual,
	verify,
} from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	WorkspaceCheckpointControlAdmissionV1Schema,
	WorkspaceCheckpointControlGrantClaimsV1Schema,
	WorkspaceCheckpointOperationIdV1Schema,
	WorkspaceCheckpointUploadV1Schema,
	workspaceCheckpointControlAdmissionPathV1,
} from "@agent-infra/contracts/files";
import {
	type ObjectStorageDataV1,
	ObjectStorageError,
} from "@agent-infra/object-storage";
import {
	sessionSandboxArchiveTokenV1,
	sessionSandboxFileExchangeTokenV1,
	sessionSandboxTransportTokenV1,
} from "@agent-infra/platform-core";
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
	readonly controlGrant?: {
		readonly issuer: string;
		readonly publicKeys: ReadonlyMap<string, KeyObject>;
	};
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
		const archivePodUid = context.req.header("X-Platform-Archive-Pod-Uid");
		const authorization = context.req.header("Authorization");
		if (
			!sessionId ||
			sessionId.length > 256 ||
			!operationId ||
			!WorkspaceCheckpointOperationIdV1Schema.safeParse(operationId).success ||
			(purpose === "archive" &&
				!WorkspaceCheckpointOperationIdV1Schema.safeParse(archivePodUid)
					.success) ||
			!authorization?.startsWith("Bearer ") ||
			authorization.length > 4096 ||
			(direction === "restore"
				? purpose !== "restore"
				: purpose !== "round" &&
					purpose !== "lifecycle" &&
					purpose !== "archive")
		)
			return fail(context);
		const presented = createHash("sha256")
			.update(authorization.slice(7))
			.digest();
		return {
			sessionId,
			operationId,
			purpose: purpose as WorkspaceCheckpointAccessV1["purpose"],
			...(purpose === "archive" && { archivePodUid }),
			authorize(scope) {
				let matched = false;
				for (const service of dependencies.services) {
					if (!service.agentIds.includes(scope.agentId)) continue;
					const expected =
						purpose === "archive"
							? scope.archivePodUid &&
								sessionSandboxArchiveTokenV1(
									service.token,
									scope,
									operationId,
									scope.archivePodUid,
								)
							: sessionSandboxFileExchangeTokenV1(service.token, scope);
					if (!expected) return false;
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
	function transferDeadline(context: Context) {
		return {
			expiresAt: new Date(Date.now() + dependencies.timeoutMs).toISOString(),
			signal: AbortSignal.any([
				context.req.raw.signal,
				AbortSignal.timeout(dependencies.timeoutMs),
			]),
		};
	}
	function acquireTransfer(context: Context, signal: AbortSignal) {
		signal.throwIfAborted();
		if (active >= dependencies.maxConcurrentTransfers)
			return fail(context, "DEPENDENCY_UNAVAILABLE");
		active++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			active--;
		};
	}
	app.post(
		workspaceCheckpointControlAdmissionPathV1,
		scope(async (context) => {
			const trust = dependencies.controlGrant;
			const authorization = context.req.header("Authorization");
			if (
				!trust ||
				!authorization?.startsWith("Bearer ") ||
				authorization.length > 4096
			)
				return fail(context);
			const { value } = await parseJson(
				context.req.raw,
				WorkspaceCheckpointControlAdmissionV1Schema,
				requestMetadata(context.req.raw).traceId,
			);
			const [headerPart, claimsPart, signature] = value.grant.split(".");
			if (!headerPart || !claimsPart || !signature) return fail(context);
			let expiresAt: number;
			try {
				const header = JSON.parse(
					Buffer.from(headerPart, "base64url").toString("utf8"),
				);
				const key =
					typeof header.kid === "string"
						? trust.publicKeys.get(header.kid)
						: undefined;
				if (
					header.alg !== "EdDSA" ||
					key?.asymmetricKeyType !== "ed25519" ||
					!verify(
						null,
						Buffer.from(`${headerPart}.${claimsPart}`, "ascii"),
						key,
						Buffer.from(signature, "base64url"),
					)
				)
					return fail(context);
				const claims = WorkspaceCheckpointControlGrantClaimsV1Schema.parse(
					JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8")),
				);
				if (
					claims.issuer !== trust.issuer ||
					!isDeepStrictEqual(claims.request, value.request) ||
					claims.issuedAt > Date.now() + 1_000 ||
					claims.expiresAt <= Date.now() ||
					claims.expiresAt <= claims.issuedAt ||
					claims.expiresAt - claims.issuedAt > 30_000
				)
					return fail(context);
				expiresAt = claims.expiresAt;
			} catch {
				return fail(context);
			}
			const presented = createHash("sha256")
				.update(authorization.slice(7))
				.digest();
			const admitted = await store.admitLifecycleControl({
				request: value.request,
				expiresAt,
				retryUnstarted: value.retryUnstarted === true,
				authorize: (scope) =>
					dependencies.services.some(
						(service) =>
							service.agentIds.includes(scope.agentId) &&
							timingSafeEqual(
								presented,
								createHash("sha256")
									.update(
										sessionSandboxTransportTokenV1(
											service.token,
											scope.namespace,
											scope.sandboxId,
										),
									)
									.digest(),
							),
					),
			});
			return admitted ? context.json(admitted) : fail(context);
		}),
	);
	async function transfer<T>(
		context: Context,
		signal: AbortSignal,
		run: () => Promise<T>,
	) {
		const release = acquireTransfer(context, signal);
		try {
			return await run();
		} finally {
			release();
		}
	}
	async function waitForStore<T>(signal: AbortSignal, run: () => Promise<T>) {
		signal.throwIfAborted();
		const aborted = Promise.withResolvers<never>();
		const interrupt = () => aborted.reject(signal.reason);
		signal.addEventListener("abort", interrupt, { once: true });
		try {
			return await Promise.race([run(), aborted.promise]);
		} finally {
			signal.removeEventListener("abort", interrupt);
		}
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
			const options = transferDeadline(context);
			const part = await waitForStore(options.signal, () =>
				store.uploadPart(request, index),
			);
			if (!part) return fail(context);
			const { body } = context.req.raw;
			if (
				!body ||
				context.req.header("Content-Type") !== mediaType ||
				context.req.header("Content-Length") !== String(part.sizeBytes)
			)
				return fail(context, "INVALID_REQUEST");
			const stored = await transfer(context, options.signal, () =>
				storage.upload({
					...options,
					objectRef: part.objectRef,
					body,
					descriptor: {
						name: "checkpoint-part",
						mediaType,
						sizeBytes: part.sizeBytes,
						sha256: part.sha256,
					},
				}),
			);
			if (
				!(await waitForStore(options.signal, () =>
					store.recordPart(request, index, part.objectRef, stored),
				))
			)
				return fail(context);
			return context.body(null, 204);
		}),
	);
	app.post(
		`${root}/confirm`,
		scope(async (context) => {
			const request = access(context, "write");
			const { signal } = transferDeadline(context);
			const result = await waitForStore(signal, () =>
				store.confirm(request, (parts) =>
					transfer(context, signal, async () => {
						for (const part of parts) {
							signal.throwIfAborted();
							const actual = await storage.inspect(
								part.objectRef,
								part.stored.version,
								signal,
							);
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
						signal.throwIfAborted();
						return true;
					}),
				),
			);
			if (!result) return fail(context);
			if (result.outcome === "incomplete") return fail(context, "CONFLICT");
			return context.json(result);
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
			const options = transferDeadline(context);
			const restore = await waitForStore(options.signal, () =>
				store.restore(request),
			);
			const part = restore?.chain.flatMap((archive) => archive.parts)[index];
			if (!part) return fail(context);
			const release = acquireTransfer(context, options.signal);
			let download: ReadableStream<Uint8Array> | undefined;
			try {
				download = await storage.download({
					...options,
					objectRef: part.objectRef,
					version: part.stored.version,
					etag: part.stored.etag,
					expectedMetadata: { mediaType, sizeBytes: part.sizeBytes },
				});
				const current = await waitForStore(options.signal, () =>
					store.restore(request),
				);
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
