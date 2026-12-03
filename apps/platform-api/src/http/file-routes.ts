import {
	type FileAccessClaimsV1,
	type FileAccessGrantV1,
	FileAccessRequestV1Schema,
	FileAccessResponseV1Schema,
	FileCompleteRequestV1Schema,
	FileExchangeRequestV1Schema,
	FileIntentRequestV1Schema,
	FileLimitsV1Schema,
	FileProjectionV1Schema,
	RuntimeFileExchangeRequestSchema,
	type RuntimeFileExchangeRequestV2,
} from "@agent-infra/contracts/files";
import {
	type ObjectStorageDataV1,
	ObjectStorageError,
} from "@agent-infra/object-storage";
import { recordHttpFailureContext } from "@agent-infra/observability/http";
import {
	type createFileAuthorityV1,
	FileAuthorityError,
	type FileAuthorizationPortV1,
	type FileRecordV1,
} from "@agent-infra/platform-core";
import type { Context, Hono } from "hono";
import type { createFileGrantCodecV1 } from "../file-grants.js";
import {
	HttpProtocolError,
	parseIdempotencyKey,
	parseJson,
	requestMetadata,
} from "./common.js";

import {
	registerWorkspaceCheckpointRoutesV1,
	type WorkspaceCheckpointRoutesV1,
} from "./workspace-checkpoint-routes.js";

export interface FileRoutesDependenciesV1 {
	readonly checkpoints?: WorkspaceCheckpointRoutesV1;
	readonly service: ReturnType<typeof createFileAuthorityV1>;
	readonly storage: ObjectStorageDataV1;
	readonly codec: ReturnType<typeof createFileGrantCodecV1>;
	readonly authorization: (
		request: Request,
		execution?: FileAccessClaimsV1,
	) => FileAuthorizationPortV1;
	readonly maxConcurrentTransfers: number;
	readonly exchange?: {
		authenticate(
			request: Request,
			grant: FileAccessGrantV1,
		): Promise<{
			conversationId: string;
			authorization: FileAuthorizationPortV1;
		}>;
	};
	readonly runtimeExchange?: {
		authenticate(
			request: Request,
			value: RuntimeFileExchangeRequestV2,
		): Promise<{
			conversationId: string;
			authorization: FileAuthorizationPortV1;
		}>;
	};
}

/** 执行期文件访问被拒绝时可记录的有界检查步骤（#3307）。 */
export type FileExchangeDenialStepV1 =
	| "grant"
	| "service_identity"
	| "credential_scope"
	| "conversation"
	| "execution"
	| "delivery_fence"
	| "task_authorization"
	| "boundary"
	| "authorize"
	| "limits"
	| "file"
	| "store";

/**
 * 把执行期文件访问的拒绝步骤记入当前 HTTP 请求的运行日志（#3307）。只写固定步骤名与错误
 * 类名，不写 token、Grant、URL 或对象引用；对外响应仍是与对象不存在相同的 404。同一请求
 * 只保留最先记录的步骤。
 */
export function recordFileExchangeDenialV1(
	step: FileExchangeDenialStepV1,
	error?: unknown,
) {
	recordHttpFailureContext({ failureStep: `file_exchange.${step}`, error });
}

export function fileProjectionV1(file: FileRecordV1) {
	return FileProjectionV1Schema.parse({
		schemaVersion: 1,
		fileId: file.fileId,
		kind: file.kind,
		descriptor: file.descriptor,
		status: file.status,
		createdAt: file.createdAt,
		expiresAt: file.expiresAt,
	});
}
export function registerFileRoutesV1(
	app: Hono,
	dependencies: FileRoutesDependenciesV1,
) {
	if (
		!Number.isSafeInteger(dependencies.maxConcurrentTransfers) ||
		dependencies.maxConcurrentTransfers < 1
	)
		throw new Error("File transfer limit is invalid");
	if (dependencies.checkpoints)
		registerWorkspaceCheckpointRoutesV1(app, dependencies.checkpoints);
	let activeTransfers = 0;
	const root = "/api/v1/conversations/:conversationId/files";
	const target = (context: Context) => ({
		conversationId: context.req.param("conversationId") ?? "",
		fileId: context.req.param("fileId") ?? "",
	});
	function denied(context: Context): never {
		throw new HttpProtocolError(
			"RESOURCE_UNAVAILABLE",
			requestMetadata(context.req.raw).traceId,
		);
	}
	function authorization(context: Context, operation: "read" | "write") {
		let claims: FileAccessClaimsV1;
		try {
			claims = dependencies.codec.verify({
				schemaVersion: 1,
				format: "compact-jws",
				token: context.req.header("X-Platform-File-Grant"),
			});
		} catch {
			return denied(context);
		}
		const binding = target(context);
		if (
			claims.conversationId !== binding.conversationId ||
			claims.fileId !== binding.fileId ||
			claims.operation !== operation
		)
			return denied(context);
		return {
			claims,
			port: dependencies.authorization(
				context.req.raw,
				claims.execution ? claims : undefined,
			),
		};
	}
	function handle(handler: (context: Context) => Promise<Response>) {
		return async (context: Context) => {
			context.header("Cache-Control", "private, no-store");
			context.header("X-Content-Type-Options", "nosniff");
			try {
				return await handler(context);
			} catch (error) {
				const traceId = requestMetadata(context.req.raw).traceId;
				if (error instanceof HttpProtocolError) throw error;
				if (
					error instanceof FileAuthorityError ||
					error instanceof ObjectStorageError
				) {
					const code =
						error.code === "denied" ||
						error.code === "expired" ||
						error.code === "missing"
							? "RESOURCE_UNAVAILABLE"
							: error.code === "conflict"
								? "CONFLICT"
								: error.code === "invalid"
									? "INVALID_REQUEST"
									: "DEPENDENCY_UNAVAILABLE";
					throw new HttpProtocolError(code, traceId);
				}
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
			}
		};
	}
	app.get(
		`${root}/limits`,
		handle(async (context) => {
			const limits = await dependencies.service.getLimits(
				target(context).conversationId,
				dependencies.authorization(context.req.raw),
			);
			return context.json(
				FileLimitsV1Schema.parse({ schemaVersion: 1, ...limits }),
			);
		}),
	);
	app.post(
		"/internal/v1/files/runtime-exchange",
		handle(async (context) => {
			if (!dependencies.runtimeExchange) return denied(context);
			const request = context.req.raw;
			const traceId = requestMetadata(request).traceId;
			const { value } = await parseJson(
				request,
				RuntimeFileExchangeRequestSchema,
				traceId,
			);
			const idempotencyKey = parseIdempotencyKey(request, traceId);
			if (idempotencyKey !== value.idempotencyKey) return denied(context);
			// The self-reported V1 wire stays rejected; only the V2 proof may
			// enter the positive exchange.
			if (value.schemaVersion === 1) {
				recordFileExchangeDenialV1("grant");
				return denied(context);
			}
			let trusted: Awaited<
				ReturnType<
					NonNullable<
						FileRoutesDependenciesV1["runtimeExchange"]
					>["authenticate"]
				>
			>;
			try {
				trusted = await dependencies.runtimeExchange.authenticate(
					request,
					value,
				);
			} catch {
				// 认证内已记录具体的拒绝步骤。
				return denied(context);
			}
			let file: FileRecordV1;
			let access: Awaited<ReturnType<typeof dependencies.service.issueAccess>>;
			try {
				file =
					value.operation === "result"
						? await dependencies.service.createResult(
								{
									conversationId: trusted.conversationId,
									idempotencyKey,
									descriptor: value.descriptor,
									// #3226：回答内 sandbox: 引用的工作区路径随结果意图写入文件记录。
									...("workspaceReference" in value &&
									value.workspaceReference !== undefined
										? { workspaceReference: value.workspaceReference }
										: {}),
								},
								trusted.authorization,
							)
						: await dependencies.service.getFile(
								{
									conversationId: trusted.conversationId,
									fileId: value.fileId,
								},
								trusted.authorization,
							);
				access = await dependencies.service.issueAccess(
					{
						conversationId: file.conversationId,
						fileId: file.fileId,
						operation: value.operation === "result" ? "write" : "read",
						idempotencyKey,
					},
					trusted.authorization,
				);
			} catch (error) {
				// 授权端口内的拒绝已先记录；这里补上文件 Core 的判定（文件、allowlist、执行状态、
				// 限制）与 Store 不可用（#3307）。
				if (error instanceof FileAuthorityError)
					recordFileExchangeDenialV1(
						error.code === "unavailable" ? "store" : "file",
						error,
					);
				throw error;
			}
			return context.json(
				FileAccessResponseV1Schema.parse({
					schemaVersion: 1,
					accessId: access.accessId,
					file: fileProjectionV1(file),
					path: `/api/v1/conversations/${encodeURIComponent(file.conversationId)}/files/${encodeURIComponent(file.fileId)}/content`,
					grant: dependencies.codec.sign(access),
					expiresAt: access.expiresAt,
				}),
			);
		}),
	);
	app.post(
		"/internal/v1/files/exchange",
		handle(async (context) => {
			if (!dependencies.exchange) return denied(context);
			const request = context.req.raw;
			const traceId = requestMetadata(request).traceId;
			const { value } = await parseJson(
				request,
				FileExchangeRequestV1Schema,
				traceId,
			);
			let trusted: Awaited<
				ReturnType<
					NonNullable<FileRoutesDependenciesV1["exchange"]>["authenticate"]
				>
			>;
			try {
				trusted = await dependencies.exchange.authenticate(
					request,
					value.executionGrant,
				);
			} catch {
				return denied(context);
			}
			const key = parseIdempotencyKey(request, traceId);
			const file =
				value.operation === "result"
					? await dependencies.service.createResult(
							{
								conversationId: trusted.conversationId,
								idempotencyKey: key,
								descriptor: value.descriptor,
							},
							trusted.authorization,
						)
					: await dependencies.service.getFile(
							{ conversationId: trusted.conversationId, fileId: value.fileId },
							trusted.authorization,
						);
			const access = await dependencies.service.issueAccess(
				{
					conversationId: file.conversationId,
					fileId: file.fileId,
					operation: value.operation === "result" ? "write" : "read",
					idempotencyKey: value.accessIdempotencyKey ?? key,
				},
				trusted.authorization,
			);
			return context.json(
				FileAccessResponseV1Schema.parse({
					schemaVersion: 1,
					accessId: access.accessId,
					file: fileProjectionV1(file),
					path: `/api/v1/conversations/${encodeURIComponent(file.conversationId)}/files/${encodeURIComponent(file.fileId)}/content`,
					grant: dependencies.codec.sign(access),
					expiresAt: access.expiresAt,
				}),
			);
		}),
	);
	app.post(
		root,
		handle(async (context) => {
			const request = context.req.raw;
			const traceId = requestMetadata(request).traceId;
			const { value } = await parseJson(
				request,
				FileIntentRequestV1Schema,
				traceId,
			);
			const file = await dependencies.service.createUpload(
				{
					conversationId: target(context).conversationId,
					descriptor: value.descriptor,
					idempotencyKey: parseIdempotencyKey(request, traceId),
				},
				dependencies.authorization(request),
			);
			return context.json(fileProjectionV1(file), 201);
		}),
	);
	app.post(
		`${root}/:fileId/access`,
		handle(async (context) => {
			const request = context.req.raw;
			const { value } = await parseJson(
				request,
				FileAccessRequestV1Schema,
				requestMetadata(request).traceId,
			);
			const idempotencyKey = parseIdempotencyKey(
				request,
				requestMetadata(request).traceId,
			);
			const port = dependencies.authorization(request);
			const access = await dependencies.service.issueAccess(
				{ ...target(context), operation: value.operation, idempotencyKey },
				port,
			);
			const file = await dependencies.service.getFile(target(context), port);
			return context.json(
				FileAccessResponseV1Schema.parse({
					schemaVersion: 1,
					accessId: access.accessId,
					file: fileProjectionV1(file),
					path: `/api/v1/conversations/${encodeURIComponent(file.conversationId)}/files/${encodeURIComponent(file.fileId)}/content`,
					grant: dependencies.codec.sign(access),
					expiresAt: access.expiresAt,
				}),
			);
		}),
	);
	app.post(
		`${root}/:fileId/complete`,
		handle(async (context) => {
			const { claims, port } = authorization(context, "write");
			const { value } = await parseJson(
				context.req.raw,
				FileCompleteRequestV1Schema,
				requestMetadata(context.req.raw).traceId,
			);
			if (value.accessId !== claims.accessId) return denied(context);
			if (activeTransfers >= dependencies.maxConcurrentTransfers)
				throw new HttpProtocolError(
					"DEPENDENCY_UNAVAILABLE",
					requestMetadata(context.req.raw).traceId,
				);
			activeTransfers++;
			try {
				const file = await dependencies.service.complete(
					{ ...target(context), accessId: claims.accessId },
					port,
				);
				return context.json(fileProjectionV1(file));
			} finally {
				activeTransfers--;
			}
		}),
	);
	app.put(
		`${root}/:fileId/content`,
		handle(async (context) => {
			const { claims, port } = authorization(context, "write");
			const request = {
				...target(context),
				accessId: claims.accessId,
				operation: "write" as const,
			};
			const { file, access } = await dependencies.service.authorizeAccess(
				request,
				port,
			);
			const contentLength = context.req.header("Content-Length");
			if (
				context.req.header("Content-Type") !== file.descriptor.mediaType ||
				(contentLength !== undefined &&
					contentLength !== String(file.descriptor.sizeBytes)) ||
				!context.req.raw.body
			)
				throw new HttpProtocolError(
					"INVALID_REQUEST",
					requestMetadata(context.req.raw).traceId,
				);
			if (activeTransfers >= dependencies.maxConcurrentTransfers)
				throw new HttpProtocolError(
					"DEPENDENCY_UNAVAILABLE",
					requestMetadata(context.req.raw).traceId,
				);
			activeTransfers++;
			try {
				await dependencies.storage.upload({
					objectRef: file.objectRef,
					descriptor: file.descriptor,
					expiresAt: access.expiresAt,
					body: context.req.raw.body,
					signal: context.req.raw.signal,
				});
				await dependencies.service.authorizeAccess(request, port);
				return context.body(null, 204);
			} finally {
				activeTransfers--;
			}
		}),
	);
	app.get(
		`${root}/:fileId/content`,
		handle(async (context) => {
			const { claims, port } = authorization(context, "read");
			const { file, access } = await dependencies.service.authorizeAccess(
				{ ...target(context), accessId: claims.accessId, operation: "read" },
				port,
			);
			if (!file.objectVersion || !file.etag) return denied(context);
			if (activeTransfers >= dependencies.maxConcurrentTransfers)
				throw new HttpProtocolError(
					"DEPENDENCY_UNAVAILABLE",
					requestMetadata(context.req.raw).traceId,
				);
			activeTransfers++;
			let released = false;
			let cancelTransfer: (() => void) | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const release = () => {
				if (!released) {
					released = true;
					if (timer) clearTimeout(timer);
					if (cancelTransfer)
						context.req.raw.signal.removeEventListener("abort", cancelTransfer);
					activeTransfers--;
				}
			};
			try {
				const body = await dependencies.storage.download({
					objectRef: file.objectRef,
					version: file.objectVersion,
					etag: file.etag,
					expiresAt: access.expiresAt,
					signal: context.req.raw.signal,
				});
				const reader = body.getReader();
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						cancelTransfer = () => {
							if (released) return;
							release();
							controller.error(new Error("File transfer interrupted"));
							void reader.cancel().catch(() => undefined);
						};
						timer = setTimeout(
							cancelTransfer,
							Math.max(
								0,
								Math.min(300000, Date.parse(access.expiresAt) - Date.now()),
							),
						);
						timer.unref();
						context.req.raw.signal.addEventListener("abort", cancelTransfer, {
							once: true,
						});
						if (context.req.raw.signal.aborted) cancelTransfer();
					},
					async pull(controller) {
						try {
							const value = await reader.read();
							if (value.done) {
								release();
								controller.close();
							} else controller.enqueue(value.value);
						} catch {
							release();
							controller.error(new Error("File transfer interrupted"));
						}
					},
					async cancel() {
						release();
						await reader.cancel();
					},
				});
				return new Response(stream, {
					headers: {
						"Content-Type": file.descriptor.mediaType,
						"Content-Length": String(file.descriptor.sizeBytes),
						"Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.descriptor.name)}`,
						"Cache-Control": "private, no-store",
						"X-Content-Type-Options": "nosniff",
					},
				});
			} catch (error) {
				release();
				throw error;
			}
		}),
	);
}
