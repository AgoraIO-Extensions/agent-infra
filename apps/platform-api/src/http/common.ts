import { createHash, randomUUID } from "node:crypto";
import {
	IdempotencyKeyV1Schema,
	OpaqueCursorV1Schema,
} from "@agent-infra/contracts";
import {
	nativeMetadataUnavailableMessagesV1,
	type PilotProtocolErrorV1,
} from "@agent-infra/contracts/pilot";
import { currentRequestMetadata } from "@agent-infra/observability/http";

export type HttpErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;

type ProtocolErrorCode = PilotProtocolErrorV1["code"];

const protocolErrors = {
	NATIVE_METADATA_PROJECTION_UNSUPPORTED: [
		409,
		"ACTION_UNAVAILABLE",
		nativeMetadataUnavailableMessagesV1.projection_unsupported,
		false,
	],
	NATIVE_METADATA_SESSION_NOT_LOADED: [
		409,
		"ACTION_UNAVAILABLE",
		nativeMetadataUnavailableMessagesV1.session_not_loaded,
		false,
	],
	PERSONAL_RUNTIME_STOP_UNSUPPORTED: [
		409,
		"ACTION_UNAVAILABLE",
		"The personal runtime cannot cancel an individual turn.",
		false,
	],
	CONNECTION_INSTALLATION_UNSUPPORTED_SESSION: [
		409,
		"ACTION_UNAVAILABLE",
		"This Session does not support Connection tools.",
		false,
	],
	CONNECTION_INSTALLATION_PIN_BLOCKED: [
		409,
		"ACTION_UNAVAILABLE",
		"Contact your platform administrator to review your Connection installations.",
		false,
	],
	PERSONAL_RELAY_KEY_UNAVAILABLE: [
		409,
		"ACTION_UNAVAILABLE",
		"Personal Relay Key is unavailable. Configure it in personal settings.",
		false,
	],
	RELAY_KEY_REJECTED: [
		400,
		"PROVIDER_REJECTED",
		"Relay 拒绝了模型验证请求（上游 HTTP 401）。请检查 Agent 默认 Relay Key。",
		false,
	],
	RELAY_ACCESS_DENIED: [
		403,
		"PROVIDER_REJECTED",
		"Relay 拒绝了模型验证请求（上游 HTTP 403）。请检查默认 Relay Key 的模型调用权限。",
		false,
	],
	RELAY_SUBJECT_DENIED: [
		403,
		"PROVIDER_REJECTED",
		"该 Agent 未获准将此 Relay Key 用于默认付费。请检查供应方授权。",
		false,
	],
	RELAY_CODEX_CLIENT_REQUIRED: [
		403,
		"PROVIDER_REJECTED",
		"Relay 拒绝了模型验证请求（上游 HTTP 403）。当前 Relay 账号仅允许官方 Codex 客户端，请使用允许平台执行模型验证的 Relay Key。",
		false,
	],
	INVALID_REQUEST: [400, "INVALID_REQUEST", "Request is invalid.", false],
	VERSION_RETIRED: [
		400,
		"INVALID_REQUEST",
		"This Agent management API version is retired. Use /api/v2.",
		false,
	],
	CONFLICT: [
		409,
		"INVALID_REQUEST",
		"Request conflicts with current state.",
		false,
	],
	CODEX_MODEL_PROFILE_UNSUPPORTED: [
		409,
		"MODEL_SELECTION_INVALID",
		"The selected model or reasoning level failed verification with the Agent default Relay Key.",
		false,
	],
	MULTI_SERVICE_RESOURCE_CAP_EXCEEDED: [
		409,
		"MULTI_SERVICE_RESOURCE_CAP_EXCEEDED",
		"The multi-service Agent exceeds the deployment resource cap.",
		false,
	],
	// 部署未装配平台身份入口时拒绝「自有交互入口 + 平台校验」（#3034）；沿用既有终态错误码，
	// 不扩展公共错误枚举。
	PLATFORM_IDENTITY_ENTRY_UNAVAILABLE: [
		409,
		"ACTION_UNAVAILABLE",
		"The platform identity entry is not available in this deployment.",
		false,
	],
	BUSY: [409, "AGENT_BUSY", "The conversation is busy.", true],
	// Owner Connection 关联（Spec §13.5.7）：沿用既有线上错误码，用独立消息区分原因，
	// 均不含所填 Agent ID 或服务凭据。
	CONNECTION_ALREADY_ASSOCIATED: [
		409,
		"INVALID_REQUEST",
		"The Connection Agent or service credential is already associated with another Agent.",
		false,
	],
	CONNECTION_CREDENTIAL_REJECTED: [
		409,
		"PROVIDER_REJECTED",
		"Connection did not accept the service credential for this Connection Agent ID.",
		false,
	],
	CONNECTION_CONSUMER_UNAVAILABLE: [
		409,
		"ACTION_UNAVAILABLE",
		"The Connection Agent is not currently enabled.",
		false,
	],
	CONNECTION_AUTOMATIC_REGISTRATION_UNAVAILABLE: [
		409,
		"ACTION_UNAVAILABLE",
		"Automatic Connection registration is not available in this deployment.",
		false,
	],
	CONNECTION_VERIFICATION_UNAVAILABLE: [
		503,
		"CONNECTION_UNAVAILABLE",
		"Connection could not confirm the association; nothing was saved.",
		true,
	],
	UPLOAD_RATE_LIMITED: [
		429,
		"UPLOAD_RATE_LIMITED",
		"Snapshot upload capacity is temporarily exhausted.",
		true,
	],
	AGENT_STARTING: [
		409,
		"AGENT_STARTING",
		"The conversation is still preparing.",
		true,
	],
	CONVERSATION_UNAVAILABLE: [
		409,
		"CONVERSATION_UNAVAILABLE",
		"The conversation is unavailable.",
		false,
	],
	FORBIDDEN: [403, "RESOURCE_UNAVAILABLE", "Request is not authorized.", false],
	AUTHENTICATION_REQUIRED: [
		401,
		"AUTHENTICATION_REQUIRED",
		"Authentication is required.",
		false,
	],
	RESOURCE_UNAVAILABLE: [
		404,
		"RESOURCE_UNAVAILABLE",
		"Resource is unavailable.",
		false,
	],
	AUTHORIZATION_REVOKED: [
		403,
		"AUTHORIZATION_REVOKED",
		"Authorization is no longer valid.",
		false,
	],
	DEPENDENCY_UNAVAILABLE: [
		503,
		"DEPENDENCY_UNAVAILABLE",
		"A required service is temporarily unavailable.",
		true,
	],
	RUNTIME_UNAVAILABLE: [
		503,
		"RUNTIME_UNAVAILABLE",
		"The Agent runtime is temporarily unavailable.",
		true,
	],
	INTERNAL_ERROR: [
		500,
		"INTERNAL_ERROR",
		"The request could not be completed.",
		true,
	],
} as const satisfies Partial<
	Record<
		| ProtocolErrorCode
		| "BUSY"
		| "CONFLICT"
		| "FORBIDDEN"
		| "VERSION_RETIRED"
		| "RELAY_KEY_REJECTED"
		| "RELAY_ACCESS_DENIED"
		| "RELAY_SUBJECT_DENIED"
		| "RELAY_CODEX_CLIENT_REQUIRED"
		| "CODEX_MODEL_PROFILE_UNSUPPORTED"
		| "PLATFORM_IDENTITY_ENTRY_UNAVAILABLE"
		| "NATIVE_METADATA_PROJECTION_UNSUPPORTED"
		| "NATIVE_METADATA_SESSION_NOT_LOADED"
		| "PERSONAL_RELAY_KEY_UNAVAILABLE"
		| "CONNECTION_INSTALLATION_PIN_BLOCKED"
		| "CONNECTION_INSTALLATION_UNSUPPORTED_SESSION"
		| "PERSONAL_RUNTIME_STOP_UNSUPPORTED"
		| "CONNECTION_ALREADY_ASSOCIATED"
		| "CONNECTION_CREDENTIAL_REJECTED"
		| "CONNECTION_CONSUMER_UNAVAILABLE"
		| "CONNECTION_AUTOMATIC_REGISTRATION_UNAVAILABLE"
		| "CONNECTION_VERIFICATION_UNAVAILABLE",
		readonly [HttpErrorStatus, ProtocolErrorCode, string, boolean]
	>
>;

export class HttpProtocolError extends Error {
	readonly body: PilotProtocolErrorV1;
	readonly status: HttpErrorStatus;

	constructor(
		code: keyof typeof protocolErrors,
		traceId: string,
		options?: ErrorOptions,
	) {
		const [status, wireCode, message, retryable] = protocolErrors[code];
		super(message, options);
		this.name = "HttpProtocolError";
		this.status = status;
		this.body = {
			schemaVersion: 1,
			code: wireCode,
			message,
			retryable,
			traceId,
		} as PilotProtocolErrorV1;
	}
}

/**
 * 投影所依据的 Agent 快照在读取期间过期：Agent 的管理状态或配置修订刚刚变化（#2661）。
 * 对外仍是可重试的 DEPENDENCY_UNAVAILABLE；读取路由可以用同一个查询重读后再投影。
 */
export class StaleProjectionError extends HttpProtocolError {
	constructor(traceId: string) {
		super("DEPENDENCY_UNAVAILABLE", traceId);
		this.name = "StaleProjectionError";
	}
}

export interface RequestMetadata {
	requestId: string;
	traceId: string;
	/** W3C context from the server-owned observability middleware. */
	traceParent?: string;
}

export function requestMetadata(_request: Request): RequestMetadata {
	return (
		currentRequestMetadata() ?? {
			requestId: randomUUID(),
			traceId: randomUUID(),
		}
	);
}

export function parseIdempotencyKey(request: Request, traceId: string): string {
	const parsed = IdempotencyKeyV1Schema.safeParse(
		request.headers.get("Idempotency-Key"),
	);
	if (!parsed.success) throw new HttpProtocolError("INVALID_REQUEST", traceId);
	return parsed.data;
}

export function parseOptionalIdempotencyKey(
	request: Request,
	traceId: string,
): string | undefined {
	const value = request.headers.get("Idempotency-Key");
	if (value === null) return undefined;
	const parsed = IdempotencyKeyV1Schema.safeParse(value);
	if (!parsed.success) throw new HttpProtocolError("INVALID_REQUEST", traceId);
	return parsed.data;
}

export interface PageQuery {
	cursor?: string;
	limit?: number;
}

export function parsePageQuery(request: Request, traceId: string): PageQuery {
	return parsePageSearchParams(new URL(request.url).searchParams, traceId);
}

export function parsePageSearchParams(
	search: URLSearchParams,
	traceId: string,
): PageQuery {
	if (
		[...search.keys()].some((key) => key !== "cursor" && key !== "limit") ||
		search.getAll("cursor").length > 1 ||
		search.getAll("limit").length > 1
	) {
		throw new HttpProtocolError("INVALID_REQUEST", traceId);
	}

	const cursorValue = search.get("cursor");
	const cursor =
		cursorValue === null
			? undefined
			: OpaqueCursorV1Schema.safeParse(cursorValue);
	const limitValue = search.get("limit");
	const limit = limitValue === null ? undefined : Number(limitValue);
	if (
		(cursor !== undefined && !cursor.success) ||
		(limit !== undefined &&
			(!Number.isInteger(limit) || limit < 1 || limit > 100))
	) {
		throw new HttpProtocolError("INVALID_REQUEST", traceId);
	}

	return {
		...(cursor === undefined ? {} : { cursor: cursor.data }),
		...(limit === undefined ? {} : { limit }),
	};
}

export interface JsonSchema<T> {
	safeParse(
		value: unknown,
	): { success: true; data: T } | { success: false; error: unknown };
}

const maximumJsonBytes = 1_048_576;

async function readBoundedBody(request: Request): Promise<Uint8Array> {
	const declaredLength = request.headers.get("content-length");
	if (declaredLength !== null) {
		const length = Number(declaredLength);
		if (
			!Number.isSafeInteger(length) ||
			length < 0 ||
			length > maximumJsonBytes
		) {
			await request.body?.cancel().catch(() => {});
			throw new Error();
		}
	}

	const reader = request.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maximumJsonBytes) {
				await reader.cancel().catch(() => {});
				throw new Error();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** Node HTTP adapters can represent an empty POST as a non-null zero-byte stream. */
export async function parseEmptyBody(
	request: Request,
	traceId: string,
): Promise<void> {
	try {
		if ((await readBoundedBody(request)).byteLength !== 0) throw new Error();
	} catch {
		throw new HttpProtocolError("INVALID_REQUEST", traceId);
	}
}

export async function parseJson<T>(
	request: Request,
	schema: JsonSchema<T>,
	traceId: string,
): Promise<{ value: T; rawRequestDigest: string }> {
	if (
		request.headers
			.get("content-type")
			?.split(";", 1)[0]
			?.trim()
			.toLowerCase() !== "application/json"
	) {
		throw new HttpProtocolError("INVALID_REQUEST", traceId);
	}
	let bytes: Uint8Array;
	let value: unknown;
	try {
		bytes = await readBoundedBody(request);
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new HttpProtocolError("INVALID_REQUEST", traceId);
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new HttpProtocolError("INVALID_REQUEST", traceId);
	return {
		value: parsed.data,
		rawRequestDigest: createHash("sha256").update(bytes).digest("hex"),
	};
}
