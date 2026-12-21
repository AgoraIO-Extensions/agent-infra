import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ProtocolErrorV1Schema } from "@agent-infra/contracts";
import type { ApprovedConnectionConsumerTargetV1 } from "@agent-infra/contracts/connection-consumer-profile";
import {
	ExecutionGrantV1Schema,
	maximumRuntimeEventReplayPageBytesV4,
	type RuntimeAuthorizationRenewRequestV3,
	RuntimeAuthorizationRenewRequestV3Schema,
	RuntimeAuthorizationRenewResponseV3Schema,
	type RuntimeBrowserHandoffRequestV3,
	RuntimeBrowserHandoffRequestV3Schema,
	RuntimeBrowserHandoffResponseV3Schema,
	type RuntimeBrowserSideEffectConfirmationRequestV3,
	RuntimeBrowserSideEffectConfirmationRequestV3Schema,
	RuntimeBrowserSideEffectConfirmationResponseV3Schema,
	type RuntimeBusinessGrantClaimsV4,
	type RuntimeBusinessGrantClaimsV6,
	type RuntimeBusinessRequestV4,
	type RuntimeEvent,
	type RuntimeEventAckRequestV3,
	RuntimeEventAckRequestV3Schema,
	type RuntimeEventAckRequestV4,
	RuntimeEventAckRequestV4Schema,
	RuntimeEventAckResponseV3Schema,
	RuntimeEventAckResponseV4Schema,
	type RuntimeEventPersistRequestV3,
	RuntimeEventPersistRequestV3Schema,
	type RuntimeEventReadRequestV4,
	RuntimeEventReadRequestV4Schema,
	RuntimeEventSchema,
	RuntimeEventV1Schema,
	type RuntimeEventV2,
	type RuntimeGenerationCancelRequestV3,
	RuntimeGenerationCancelRequestV3Schema,
	type RuntimeModelDirectoryRequestV1,
	RuntimeModelDirectoryRequestV1Schema,
	type RuntimeModelDirectoryResponseV1,
	RuntimeModelDirectoryResponseV1Schema,
	type RuntimeNativeCapabilityRequestV3,
	RuntimeNativeCapabilityRequestV3Schema,
	type RuntimeNativeCapabilityRequestV4,
	RuntimeNativeCapabilityRequestV4Schema,
	type RuntimeNativeCapabilityRequestV5,
	RuntimeNativeCapabilityRequestV5Schema,
	type RuntimeNativeCapabilityRequestV6,
	RuntimeNativeCapabilityRequestV6Schema,
	RuntimeNativeCapabilityTransportV4Schema,
	RuntimeNativeCapabilityTransportV5Schema,
	RuntimeNativeCapabilityTransportV6Schema,
	RuntimeOperationResponseV1Schema,
	RuntimeOperationResponseV2Schema,
	RuntimeOperationResponseV3Schema,
	RuntimeOperationResponseV4Schema,
	RuntimeOperationResponseV5Schema,
	RuntimeOperationResponseV6Schema,
	RuntimeOriginalBindingResponseV3Schema,
	type RuntimePinnedExecutionKeyScopeV4,
	RuntimePrivateRelayKeyFieldV1Schema,
	type RuntimeRelayKeyBindingV1,
	RuntimeRelayKeyDeliveryV1Schema,
	RuntimeReplayRequestV1Schema,
	type RuntimeRestoreExecutionKeyRequestV4,
	RuntimeRestoreExecutionKeyRequestV4Schema,
	type RuntimeRestoreExecutionKeyRequestV5,
	RuntimeRestoreExecutionKeyResponseV4Schema,
	RuntimeRestoreExecutionKeyResponseV5Schema,
	RuntimeRestoreExecutionKeyTransportV4Schema,
	RuntimeRestoreExecutionKeyTransportV5Schema,
	RuntimeSafetyEvidenceCapabilityV1,
	RuntimeSafetyEvidenceLogAckResponseV1Schema,
	type RuntimeSafetyEvidenceLogEntryV1,
	RuntimeSafetyEvidenceLogReadResponseV1Schema,
	type RuntimeSelectionV1,
	type RuntimeSkillDirectoryEntryV1,
	RuntimeSkillDirectoryEntryV1Schema,
	type RuntimeSkillDirectoryRequestV1,
	RuntimeSkillDirectoryRequestV1Schema,
	type RuntimeSkillDirectoryResponseV1,
	RuntimeSkillDirectoryResponseV1Schema,
	RuntimeSkillEvidenceNegotiationV1Schema,
	type RuntimeSkillResourceReadRequestV1,
	RuntimeSkillResourceReadRequestV1Schema,
	type RuntimeSkillResourceReadResponseV1,
	RuntimeSkillResourceReadResponseV1Schema,
	RuntimeStatusRequestV2Schema,
	type RuntimeStatusRequestV3,
	RuntimeStatusRequestV3Schema,
	RuntimeStatusResponseV2Schema,
	RuntimeStatusResponseV3Schema,
	RuntimeStopRequestV1Schema,
	type RuntimeStopRequestV3,
	RuntimeStopRequestV3Schema,
	RuntimeSubmitTurnRequestV1Schema,
	RuntimeSubmitTurnRequestV2Schema,
	type RuntimeSubmitTurnRequestV3,
	RuntimeSubmitTurnRequestV3Schema,
	RuntimeSubmitTurnRequestV4Schema,
	RuntimeSubmitTurnTransportV4Schema,
	RuntimeSupplementRequestV1Schema,
	type RuntimeSupplementRequestV3,
	RuntimeSupplementRequestV3Schema,
	RuntimeSupplementRequestV4Schema,
	RuntimeSupplementTransportV4Schema,
	runtimeNativeCommandRefusalHeader,
	runtimeNativeCommandRefusalReasonHeader,
	runtimeOperationDigestInputV6,
	runtimeOperationDigestV6,
	runtimeSkillEvidenceNegotiationPath,
	validateRuntimeBusinessBindingV4,
	validateRuntimeBusinessBindingV5,
	validateRuntimeBusinessBindingV6,
	validateRuntimePinnedExecutionKeyScopeV4,
	validateRuntimeReplayResponseV4,
} from "@agent-infra/contracts/runtime";
import {
	type ConversationOperationFactV2,
	type ConversationRuntimeDispatchRequestV1,
	type ConversationRuntimeEventRequestV1,
	ConversationRuntimeHostError,
	type ConversationRuntimeHostPortV1,
	type ConversationRuntimeOperationEventV2,
	type ConversationRuntimeStatusRequestV2,
} from "@agent-infra/platform-core";
import type { RelayKeyWorkerDecryptorV1 } from "@agent-infra/secret-store/worker";
import { runtimeFetch } from "./runtime-transport.js";

export interface WorkerRuntimeHostClientOptionsV1 {
	readonly baseUrl: string;
	readonly serviceToken: string;
	/** Trusted, approval-bound non-sensitive Connection target; never request supplied. */
	readonly connectionConsumer?: ApprovedConnectionConsumerTargetV1;
	readonly fetch?: typeof fetch;
	/** Resolved from the authorized Workload, never the event or request body. */
	readonly nativeToolTemplate?:
		| "claude"
		| "codex"
		| "pi"
		| "opencode"
		| "opencode-paseo";
	/** Only an admitted SDK browser route starts operations with projected browser metadata. */
	readonly sessionBrowserFacts?: true;
}

/** Projection of the original accepted Execution, never a subject's current Key alias. */
export interface WorkerAcceptedExecutionV4 {
	readonly scope: RuntimePinnedExecutionKeyScopeV4;
	readonly trustedHostSessionRef: string | null;
	readonly authorizationRecordId: string;
	readonly selection?: RuntimeSelectionV1;
	readonly stopPending?: true;
}

/** Bind the private Key to verified V6 claims; callers verify signature and lifetime. */
export async function createNativeCapabilityTransportV6(input: {
	readonly request: RuntimeNativeCapabilityRequestV6;
	readonly claims: RuntimeBusinessGrantClaimsV6;
	readonly relayKey: string;
}) {
	const request = RuntimeNativeCapabilityRequestV6Schema.parse(input.request);
	const claims = structuredClone(input.claims);
	const relayKey = input.relayKey;
	try {
		await validateRuntimeBusinessBindingV6(request, claims);
	} catch {
		throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_AUTHENTICATION_FAILED");
	}
	const requestDigest = claims.requestDigest;
	return RuntimeNativeCapabilityTransportV6Schema.parse({
		businessRequest: request,
		privateKeyField: {
			schemaVersion: 1,
			context: {
				requestId: request.requestId,
				grantId: claims.grantId,
				requestDigest,
				traceId: request.traceId,
				principal: request.principal,
				executionSource: request.executionSource,
				channelId: request.channelId,
				agentId: request.agentId,
				conversationId: request.conversationId,
				executionId: request.executionId,
				turnId: request.turnId,
				sessionGeneration: request.sessionGeneration,
				hostSessionRef: request.hostSessionRef,
				operation: request.operation,
				keyBinding: request.keyBinding,
			},
			keyDelivery: { relayKey },
		},
	});
}

/** Frozen Store projection plus the current delivery claim; never reconstructed from defaults. */
export interface WorkerAcceptedExecutionV6 {
	readonly schemaVersion: 6;
	readonly binding: ReturnType<typeof runtimeOperationDigestInputV6>;
	readonly operationDigest: string;
	readonly deliveryFence: number;
	readonly executionDeliveryFence: number;
	readonly authorizationRecordId: string;
	readonly stopPending: boolean;
	readonly dispatchState: "ready" | "unknown" | "accepted" | "terminal";
}

export interface WorkerExecutionKeyReaderV6 {
	readAcceptedExecution(
		request: RuntimeNativeCapabilityRequestV6,
	): Promise<WorkerAcceptedExecutionV6 | null>;
	readCiphertext: WorkerExecutionKeyReaderV4["readCiphertext"];
}

export interface WorkerRuntimeHostClientOptionsV6
	extends WorkerRuntimeHostClientOptionsV1 {
	readonly executionKeys: WorkerExecutionKeyReaderV6;
	readonly decryptor: RelayKeyWorkerDecryptorV1;
	readonly signGrant: (
		request: RuntimeNativeCapabilityRequestV6,
		authorizationRecordId: string,
	) => Promise<RuntimeNativeCapabilityRequestV6["grant"]>;
	readonly verifyGrant: (
		grant: RuntimeNativeCapabilityRequestV6["grant"],
	) => RuntimeBusinessGrantClaimsV6;
	/** Revalidate the original frozen input and current delivery lease/fence, including revocation. */
	readonly assertCurrentAuthorization: () => Promise<void>;
}

export interface WorkerExecutionKeyReaderV4 {
	readAcceptedExecution(
		request: RuntimeBusinessRequestV4 | RuntimeNativeCapabilityRequestV5,
	): Promise<WorkerAcceptedExecutionV4 | null>;
	readCiphertext(
		binding: {
			readonly purpose: "personal" | "agent-default";
			readonly subjectId: string;
			readonly keyId: string;
			readonly keyVersion: number;
		},
		executionId?: string,
	): Promise<unknown | null>;
}

export interface WorkerRuntimeHostClientOptionsV4
	extends WorkerRuntimeHostClientOptionsV1 {
	readonly verifyGrant: (
		grant: RuntimeBusinessRequestV4["grant"],
	) => RuntimeBusinessGrantClaimsV4;
	readonly executionKeys?: WorkerExecutionKeyReaderV4;
	readonly decryptor?: RelayKeyWorkerDecryptorV1;
	/** Original accepted model selection supplied by the Store claim, also checked against the Reader. */
	readonly selection?: RuntimeSelectionV1;
	readonly assertCurrentAuthorization: () => Promise<void>;
	readonly signRecovery?: (
		originalRequest: RuntimeRestoreExecutionKeyRequestV4["originalRequest"],
		acceptedHostSessionRef: string,
		acceptedOperationDigest: string,
		authorizationRecordId: string,
	) => Promise<{
		request: RuntimeRestoreExecutionKeyRequestV4;
		claims: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyGrantClaimsV4;
	}>;
	readonly verifyGrantV5?: (
		grant: RuntimeNativeCapabilityRequestV5["grant"],
	) => RuntimeBusinessGrantClaimsV4;
	readonly signRecoveryV5?: (
		originalRequest: RuntimeRestoreExecutionKeyRequestV5["originalRequest"],
		acceptedHostSessionRef: string,
		acceptedOperationDigest: string,
		acceptedAttachmentIds: readonly string[],
		authorizationRecordId: string,
	) => Promise<{
		request: RuntimeRestoreExecutionKeyRequestV5;
		claims: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyGrantClaimsV5;
	}>;
}

/** Local failure before the original Key can be delivered to RuntimeHost. */
export class RuntimeRelayKeyDeliveryError extends ConversationRuntimeHostError {
	constructor(
		code:
			| "RELAY_KEY_UNAVAILABLE"
			| "RELAY_KEY_METADATA_INVALID"
			| "RELAY_KEY_AUTHENTICATION_FAILED",
	) {
		super(code, false);
	}
}

const maximumResponseBytes = 65_536;
const maximumEventFrameBytes = 131_072;
const maximumSkillResourceBytes = 1_048_576;
const maximumSkillResourceResponseBytes =
	Math.ceil(maximumSkillResourceBytes / 3) * 4 + 4_096;

export interface WorkerRuntimeSkillResourceBindingV1 {
	/** Generation returned by the immediately preceding directory read. */
	readonly generationId: string;
	/** The exact immutable directory entry selected for this resource read. */
	readonly entry: RuntimeSkillDirectoryEntryV1;
	/** Local upper bound; never sent to RuntimeHost as caller-controlled policy. */
	readonly maximumBytes?: number;
}

export interface WorkerRuntimeHostClientV1
	extends ConversationRuntimeHostPortV1 {
	modelDirectory(
		request: RuntimeModelDirectoryRequestV1,
		signal?: AbortSignal,
	): Promise<RuntimeModelDirectoryResponseV1>;
	skillDirectory(
		request: RuntimeSkillDirectoryRequestV1,
		signal?: AbortSignal,
	): Promise<RuntimeSkillDirectoryResponseV1>;
	readSkillResource(
		request: RuntimeSkillResourceReadRequestV1,
		bindingOrSignal?: WorkerRuntimeSkillResourceBindingV1 | AbortSignal,
		signal?: AbortSignal,
	): Promise<RuntimeSkillResourceReadResponseV1>;
}

function bindConnectionConsumer(
	fetcher: typeof fetch,
	target: WorkerRuntimeHostClientOptionsV1["connectionConsumer"],
): typeof fetch {
	if (!target) return fetcher;
	const value = JSON.stringify(target);
	return (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set("x-agent-infra-connection-consumer", value);
		return fetcher(input, { ...init, headers });
	};
}

function endpoint(baseUrl: string, path: string) {
	let base: URL;
	try {
		base = new URL(baseUrl);
	} catch {
		throw new TypeError("RuntimeHost base URL is invalid");
	}
	// In-cluster plaintext only (ADR-0020); the resolver binds the exact Service.
	if (
		base.protocol !== "http:" ||
		base.username ||
		base.password ||
		base.search ||
		base.hash
	) {
		throw new TypeError("RuntimeHost base URL is invalid");
	}
	base.pathname = `${base.pathname.replace(/\/$/, "")}/`;
	return new URL(path.replace(/^\//, ""), base);
}

function failure(code: string, retryable: boolean): never {
	throw new ConversationRuntimeHostError(code, retryable);
}

/**
 * 发送之前的失败：没有任何请求到达 RuntimeHost。可重试的失败标为确定未发送，Core 据此把 Turn
 * 退回原来的等待位置，stop 已被受理时随后由 stop 在本地取消（#2713）。
 */
function unsent(error: ConversationRuntimeHostError) {
	return error.retryable && !error.notSent
		? new ConversationRuntimeHostError(error.code, true, { notSent: true })
		: error;
}

export class RuntimeExecutionKeyRestoreRefused extends ConversationRuntimeHostError {
	constructor() {
		super("RUNTIME_GRANT_INVALID", false);
	}
}

async function responseFailure(
	response: Response,
	expectedTraceId?: string,
	restore = false,
): Promise<never> {
	let text: string;
	try {
		text = await boundedResponseText(response);
	} catch {
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
	try {
		const parsed = ProtocolErrorV1Schema.parse(JSON.parse(text));
		if (
			restore &&
			response.status === 403 &&
			parsed.traceId === expectedTraceId &&
			parsed.code === "RUNTIME_GRANT_INVALID" &&
			!parsed.retryable &&
			parsed.message ===
				"Runtime authorization is unavailable or does not authorize this operation"
		)
			throw new RuntimeExecutionKeyRestoreRefused();
		// This dispatch code is derived locally from a verified original-operation refusal.
		if (parsed.code === "RUNTIME_NATIVE_COMMAND_AUTHORIZATION_EXPIRED")
			return failure("RUNTIME_RESPONSE_INVALID", true);
		if (
			parsed.code === "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED" &&
			(response.status !== 409 ||
				parsed.traceId !== expectedTraceId ||
				parsed.retryable ||
				parsed.message !== "Native command was not submitted")
		)
			return failure("RUNTIME_RESPONSE_INVALID", true);
		if (
			parsed.code === "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED" &&
			response.headers.get(runtimeNativeCommandRefusalReasonHeader) ===
				"authorization_expired"
		)
			return failure("RUNTIME_NATIVE_COMMAND_AUTHORIZATION_EXPIRED", false);
		return failure(parsed.code, parsed.retryable);
	} catch (error) {
		if (error instanceof ConversationRuntimeHostError) throw error;
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
}

export async function boundedResponseText(
	response: Response,
	limit = maximumResponseBytes,
): Promise<string> {
	const reader = response.body?.getReader();
	const length = response.headers.get("content-length");
	if (length && /^\d+$/.test(length) && Number(length) > limit) {
		await reader?.cancel().catch(() => undefined);
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const next = await reader.read();
			if (next.value) {
				bytes += next.value.byteLength;
				if (bytes > limit) {
					return failure("RUNTIME_RESPONSE_INVALID", true);
				}
				chunks.push(next.value);
			}
			if (next.done) break;
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(
			Buffer.concat(chunks, bytes),
		);
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

function skillDirectoryScopeKey(
	request: RuntimeSkillDirectoryRequestV1 | RuntimeSkillResourceReadRequestV1,
): string {
	return JSON.stringify({
		actorId: request.actorId,
		channelId: request.channelId,
		agentId: request.agentId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		deliveryFence: request.deliveryFence,
		hostSessionRef: request.hostSessionRef,
	});
}

function validateSkillRelativePath(value: string): void {
	const parts = value.split("/");
	if (
		value.includes("\0") ||
		parts.some((part) => part.length === 0 || part === "." || part === "..")
	)
		failure("RUNTIME_REQUEST_INVALID", false);
}

function parseSkillDirectoryResponse(
	request: RuntimeSkillDirectoryRequestV1,
	value: unknown,
): RuntimeSkillDirectoryResponseV1 {
	let response: RuntimeSkillDirectoryResponseV1;
	try {
		response = RuntimeSkillDirectoryResponseV1Schema.parse(value);
	} catch {
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
	if (response.hostSessionRef !== request.hostSessionRef)
		return failure("RUNTIME_RESPONSE_INVALID", true);
	const names = new Set(response.skills.map((entry) => entry.name));
	if (names.size !== response.skills.length)
		return failure("RUNTIME_RESPONSE_INVALID", true);
	return response;
}

function responseResourceBytes(
	response: RuntimeSkillResourceReadResponseV1,
	maximumBytes: number,
): Uint8Array {
	if (
		!Number.isSafeInteger(maximumBytes) ||
		maximumBytes < 1 ||
		maximumBytes > maximumSkillResourceBytes ||
		response.sizeBytes > maximumBytes
	)
		return failure("RUNTIME_RESPONSE_INVALID", true);
	const bytes = Buffer.from(response.bytesBase64, "base64");
	const digest = createHash("sha256").update(bytes).digest("hex");
	if (
		bytes.byteLength !== response.sizeBytes ||
		bytes.byteLength > maximumBytes ||
		Buffer.from(bytes).toString("base64") !== response.bytesBase64 ||
		digest !== response.sha256
	) {
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
	return bytes;
}

function parseSkillResourceResponse(
	request: RuntimeSkillResourceReadRequestV1,
	value: unknown,
	maximumBytes: number,
): RuntimeSkillResourceReadResponseV1 {
	let response: RuntimeSkillResourceReadResponseV1;
	try {
		response = RuntimeSkillResourceReadResponseV1Schema.parse(value);
	} catch {
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
	if (
		response.hostSessionRef !== request.hostSessionRef ||
		response.generationId !== request.generationId ||
		response.skillName !== request.skillName ||
		response.relativePath !== request.relativePath
	)
		return failure("RUNTIME_RESPONSE_INVALID", true);
	responseResourceBytes(response, maximumBytes);
	return response;
}

function requestInit(
	serviceToken: string,
	traceId: string,
	body: unknown,
	signal?: AbortSignal,
): RequestInit {
	return {
		method: "POST",
		headers: {
			authorization: `Bearer ${serviceToken}`,
			"content-type": "application/json",
			"x-trace-id": traceId,
		},
		body: JSON.stringify(body),
		redirect: "error" as const,
		signal,
	};
}

async function post(
	fetcher: typeof fetch,
	url: URL,
	serviceToken: string,
	traceId: string,
	body: unknown,
	signal?: AbortSignal,
) {
	const readsOriginalCommand =
		url.pathname.endsWith("/internal/runtime/v6/native-capability") ||
		url.pathname.endsWith("/internal/runtime/v3/status");
	const init = requestInit(serviceToken, traceId, body, signal);
	if (readsOriginalCommand) {
		init.headers = {
			...init.headers,
			[runtimeNativeCommandRefusalHeader.name]:
				runtimeNativeCommandRefusalHeader.value,
		};
	}
	let response: Response;
	try {
		response = await fetcher(url, init);
	} catch {
		return failure("RUNTIME_UNAVAILABLE", true);
	}
	if (!response.ok) {
		const restoresExecutionKey =
			url.pathname.endsWith("/internal/runtime/v4/execution-key/restore") ||
			url.pathname.endsWith("/internal/runtime/v5/execution-key/restore");
		return responseFailure(
			response,
			readsOriginalCommand || restoresExecutionKey ? traceId : undefined,
			restoresExecutionKey,
		);
	}
	return response;
}

function grant(value: unknown) {
	try {
		return ExecutionGrantV1Schema.parse(value);
	} catch {
		return failure("RUNTIME_GRANT_INVALID", false);
	}
}

function dispatchBody(request: ConversationRuntimeDispatchRequestV1) {
	const base = {
		schemaVersion: 1 as const,
		requestId: request.requestId,
		traceId: request.traceId,
		actorId: request.actorId,
		channelId: request.channelId,
		agentId: request.agentId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		deliveryFence: request.deliveryFence,
		grant: grant(request.runtimeGrant),
	};
	const input = request.input
		? { ...request.input, attachments: [...request.input.attachments] }
		: undefined;
	if (request.operation === "turn.submit") {
		const submit = {
			...base,
			...(request.hostSessionRef
				? { hostSessionRef: request.hostSessionRef }
				: {}),
			input,
		};
		if (request.selection) {
			return {
				path: "/internal/runtime/v2/turns",
				responseVersion: 2 as const,
				body: RuntimeSubmitTurnRequestV2Schema.parse({
					...submit,
					schemaVersion: 2,
					selection: request.selection,
				}),
			};
		}
		return {
			path: "/internal/runtime/v1/turns",
			responseVersion: 1 as const,
			body: RuntimeSubmitTurnRequestV1Schema.parse(submit),
		};
	}
	if (request.operation === "turn.supplement") {
		return {
			path: "/internal/runtime/v1/instructions",
			responseVersion: 1 as const,
			body: RuntimeSupplementRequestV1Schema.parse({
				...base,
				hostSessionRef: request.hostSessionRef,
				messageId: request.messageId,
				executionDeliveryFence: request.executionDeliveryFence,
				input,
			}),
		};
	}
	return {
		path: "/internal/runtime/v1/stops",
		responseVersion: 1 as const,
		body: RuntimeStopRequestV1Schema.parse({
			...base,
			hostSessionRef: request.hostSessionRef,
			stopRequestId: request.stopRequestId,
			executionDeliveryFence: request.executionDeliveryFence,
		}),
	};
}

function replayBody(
	request:
		| ConversationRuntimeEventRequestV1
		| ConversationRuntimeStatusRequestV2,
) {
	return RuntimeReplayRequestV1Schema.parse({
		schemaVersion: 1,
		requestId: request.requestId,
		traceId: request.traceId,
		actorId: request.actorId,
		channelId: request.channelId,
		agentId: request.agentId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		deliveryFence: request.deliveryFence,
		hostSessionRef: request.hostSessionRef,
		...("afterCursor" in request && request.afterCursor
			? { afterCursor: request.afterCursor }
			: {}),
		grant: grant(request.runtimeGrant),
	});
}

function statusBody(request: ConversationRuntimeStatusRequestV2) {
	return RuntimeStatusRequestV2Schema.parse({
		...replayBody(request),
		schemaVersion: 2,
		recovery: {
			schemaVersion: 1,
			input: request.recovery.input,
			...(request.recovery.selection
				? { selection: request.recovery.selection }
				: {}),
		},
	});
}

function parseFrame<T extends { cursor: string; type: string }>(
	value: string,
	schema: { parse(input: unknown): T },
): T {
	const fields = new Map<string, string>();
	for (const line of value.split(/\r?\n/)) {
		const separator = line.indexOf(":");
		if (separator < 0) return failure("RUNTIME_EVENT_INVALID", true);
		const name = line.slice(0, separator);
		const fieldValue = line.slice(separator + 1).replace(/^ /, "");
		if (!new Set(["id", "event", "data"]).has(name) || fields.has(name)) {
			return failure("RUNTIME_EVENT_INVALID", true);
		}
		fields.set(name, fieldValue);
	}
	try {
		const event = schema.parse(JSON.parse(fields.get("data") ?? ""));
		if (
			fields.get("id") !== event.cursor ||
			fields.get("event") !== event.type
		) {
			return failure("RUNTIME_EVENT_INVALID", true);
		}
		return event;
	} catch (error) {
		if (error instanceof ConversationRuntimeHostError) throw error;
		return failure("RUNTIME_EVENT_INVALID", true);
	}
}

async function* eventStream<T extends { cursor: string; type: string }>(
	response: Response,
	schema: { parse(input: unknown): T },
) {
	if (
		!response.headers
			.get("content-type")
			?.toLowerCase()
			.includes("text/event-stream")
	) {
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
	const reader = response.body?.getReader();
	if (!reader) return failure("RUNTIME_RESPONSE_INVALID", true);
	let frame: number[] = [];
	try {
		while (true) {
			const next = await reader.read();
			for (const byte of next.value ?? []) {
				frame.push(byte);
				const boundaryLength =
					frame.at(-1) === 10 && frame.at(-2) === 10
						? 2
						: frame.at(-1) === 10 &&
								frame.at(-2) === 13 &&
								frame.at(-3) === 10 &&
								frame.at(-4) === 13
							? 4
							: 0;
				if (boundaryLength) {
					frame.length -= boundaryLength;
					let value: string;
					try {
						value = new TextDecoder("utf-8", { fatal: true }).decode(
							Uint8Array.from(frame),
						);
					} catch {
						return failure("RUNTIME_EVENT_INVALID", true);
					}
					frame = [];
					if (value.startsWith(":")) continue;
					yield parseFrame(value, schema);
				} else if (frame.length > maximumEventFrameBytes) {
					return failure("RUNTIME_EVENT_INVALID", true);
				}
			}
			if (next.done) break;
		}
		if (frame.some((byte) => ![9, 10, 13, 32].includes(byte))) {
			return failure("RUNTIME_EVENT_INVALID", true);
		}
	} catch (error) {
		if (error instanceof ConversationRuntimeHostError) throw error;
		return failure("RUNTIME_UNAVAILABLE", true);
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

function nativeV4KeyProjection(request: RuntimeNativeCapabilityRequestV5) {
	const {
		attachments: _attachments,
		schemaVersion: _schemaVersion,
		grant: _grant,
		...rest
	} = request;
	return {
		...rest,
		schemaVersion: 4 as const,
		grant: {
			schemaVersion: 4 as const,
			format: "runtime-execution-jws" as const,
			token: "unsigned.unsigned.unsigned",
		},
	};
}

export function createWorkerRuntimeHostClientV1(
	options: WorkerRuntimeHostClientOptionsV1,
): WorkerRuntimeHostClientV1 {
	if (!options || typeof options !== "object" || !options.serviceToken) {
		throw new TypeError("RuntimeHost client options are invalid");
	}
	const dispatchBase = endpoint(options.baseUrl, "/");
	const fetcher = options.fetch ?? runtimeFetch;
	const skillDirectories = new Map<string, RuntimeSkillDirectoryResponseV1>();
	const isSignal = (
		value: WorkerRuntimeSkillResourceBindingV1 | AbortSignal | undefined,
	): value is AbortSignal =>
		!!value &&
		typeof value === "object" &&
		"aborted" in value &&
		typeof value.addEventListener === "function";
	const rememberSkillDirectory = (
		request: RuntimeSkillDirectoryRequestV1,
		response: RuntimeSkillDirectoryResponseV1,
	) => {
		const key = skillDirectoryScopeKey(request);
		skillDirectories.delete(key);
		skillDirectories.set(key, structuredClone(response));
		while (skillDirectories.size > 64) {
			const oldest = skillDirectories.keys().next().value;
			if (oldest === undefined) break;
			skillDirectories.delete(oldest);
		}
	};
	return {
		async modelDirectory(request, signal) {
			let body: RuntimeModelDirectoryRequestV1;
			try {
				body = RuntimeModelDirectoryRequestV1Schema.parse(request);
			} catch {
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
			if (signal?.aborted) return failure("RUNTIME_INTERRUPTED", true);
			try {
				const response = await interruptedDependency(
					post(
						fetcher,
						new URL("internal/runtime/v1/model-directory", dispatchBase),
						options.serviceToken,
						body.traceId,
						body,
						signal,
					),
					signal,
				);
				if (signal?.aborted) return failure("RUNTIME_INTERRUPTED", true);
				return RuntimeModelDirectoryResponseV1Schema.parse(
					JSON.parse(
						await interruptedDependency(boundedResponseText(response), signal),
					),
				);
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		},
		async dispatch(request, signal) {
			let selected: ReturnType<typeof dispatchBody>;
			try {
				selected = dispatchBody(request);
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
			const response = await post(
				fetcher,
				new URL(selected.path.replace(/^\//, ""), dispatchBase),
				options.serviceToken,
				request.traceId,
				selected.body,
				signal,
			);
			try {
				const text = await boundedResponseText(response);
				return (
					selected.responseVersion === 2
						? RuntimeOperationResponseV2Schema
						: RuntimeOperationResponseV1Schema
				).parse(JSON.parse(text));
			} catch {
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		},
		async recoverStatus(request, signal) {
			let body: ReturnType<typeof statusBody>;
			try {
				body = statusBody(request);
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
			const response = await post(
				fetcher,
				new URL("internal/runtime/v2/status", dispatchBase),
				options.serviceToken,
				request.traceId,
				body,
				signal,
			);
			try {
				return RuntimeStatusResponseV2Schema.parse(
					JSON.parse(await boundedResponseText(response)),
				);
			} catch {
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		},
		async *events(request, signal) {
			let body: ReturnType<typeof replayBody>;
			try {
				body = replayBody(request);
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
			const response = await post(
				fetcher,
				new URL("internal/runtime/v1/events/stream", dispatchBase),
				options.serviceToken,
				request.traceId,
				body,
				signal,
			);
			yield* eventStream(response, RuntimeEventV1Schema);
		},
		async skillDirectory(request, signal) {
			let body: RuntimeSkillDirectoryRequestV1;
			try {
				body = RuntimeSkillDirectoryRequestV1Schema.parse(request);
			} catch {
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
			if (signal?.aborted) return failure("RUNTIME_INTERRUPTED", true);
			try {
				const response = await interruptedDependency(
					post(
						fetcher,
						new URL("internal/runtime/v1/skills", dispatchBase),
						options.serviceToken,
						body.traceId,
						body,
						signal,
					),
					signal,
				);
				if (signal?.aborted) return failure("RUNTIME_INTERRUPTED", true);
				const value = JSON.parse(
					await interruptedDependency(boundedResponseText(response), signal),
				);
				const parsed = parseSkillDirectoryResponse(body, value);
				rememberSkillDirectory(body, parsed);
				return parsed;
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		},
		async readSkillResource(request, bindingOrSignal, signal) {
			const readSignal = isSignal(bindingOrSignal) ? bindingOrSignal : signal;
			const binding = isSignal(bindingOrSignal) ? undefined : bindingOrSignal;
			let body: RuntimeSkillResourceReadRequestV1;
			try {
				body = RuntimeSkillResourceReadRequestV1Schema.parse(request);
				validateSkillRelativePath(body.relativePath);
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
			if (readSignal?.aborted) return failure("RUNTIME_INTERRUPTED", true);
			const directory = skillDirectories.get(skillDirectoryScopeKey(body));
			const directoryEntry = directory?.skills.find(
				(candidate) => candidate.name === body.skillName,
			);
			if (!directory || !directoryEntry)
				return failure("RUNTIME_REQUEST_INVALID", false);
			if (body.generationId !== directory.generationId)
				return failure("RUNTIME_REQUEST_INVALID", false);
			let entry: RuntimeSkillDirectoryEntryV1;
			if (binding) {
				try {
					if (!/^[a-f0-9]{64}$/.test(binding.generationId))
						return failure("RUNTIME_REQUEST_INVALID", false);
					entry = RuntimeSkillDirectoryEntryV1Schema.parse(binding.entry);
				} catch {
					return failure("RUNTIME_REQUEST_INVALID", false);
				}
				if (entry.name !== body.skillName)
					return failure("RUNTIME_REQUEST_INVALID", false);
				if (directory.generationId !== binding.generationId)
					return failure("RUNTIME_REQUEST_INVALID", false);
				if (!isDeepStrictEqual(binding.entry, directoryEntry))
					return failure("RUNTIME_REQUEST_INVALID", false);
			} else {
				if (!directory || !directoryEntry)
					return failure("RUNTIME_REQUEST_INVALID", false);
				entry = directoryEntry;
			}
			const maximumBytes = binding?.maximumBytes ?? maximumSkillResourceBytes;
			if (
				!Number.isSafeInteger(maximumBytes) ||
				maximumBytes < 1 ||
				maximumBytes > maximumSkillResourceBytes
			)
				return failure("RUNTIME_REQUEST_INVALID", false);
			try {
				const response = await interruptedDependency(
					post(
						fetcher,
						new URL("internal/runtime/v1/skills/resources", dispatchBase),
						options.serviceToken,
						body.traceId,
						body,
						readSignal,
					),
					readSignal,
				);
				if (readSignal?.aborted) return failure("RUNTIME_INTERRUPTED", true);
				const value = JSON.parse(
					await interruptedDependency(
						boundedResponseText(response, maximumSkillResourceResponseBytes),
						readSignal,
					),
				);
				return parseSkillResourceResponse(body, value, maximumBytes);
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		},
	};
}

/** Project only the already schema-validated public fields into domain facts. */
// #2979：只有操作事实需要转换为平台形状；思考过程等其他 V2 事件原样交给 Core 精确校验。
function workerRuntimeEvent(
	event: RuntimeEvent,
	options: WorkerRuntimeHostClientOptionsV1,
) {
	if (
		event.schemaVersion === 2 &&
		event.type === "operation" &&
		event.payload.kind === "tool" &&
		event.payload.executionBoundary !== undefined &&
		!(
			options.nativeToolTemplate === "codex" && event.payload.toolId === "shell"
		) &&
		!(
			options.nativeToolTemplate === "pi" &&
			["Read", "Edit", "List", "Find", "Grep"].includes(event.payload.toolId)
		) &&
		!(
			options.nativeToolTemplate === "opencode" &&
			event.payload.toolId === "TodoWrite"
		) &&
		!(
			options.nativeToolTemplate === "opencode-paseo" &&
			((event.payload.toolId === "Read" && event.payload.phase === "failed") ||
				(event.payload.toolId === "TodoWrite" &&
					(event.payload.phase === "completed" ||
						event.payload.phase === "failed"))) &&
			event.payload.startedAt === undefined &&
			event.payload.durationMs === undefined
		) &&
		(options.nativeToolTemplate !== "claude" ||
			![
				"Bash",
				"Read",
				"Write",
				"Edit",
				"Glob",
				"Grep",
				"TodoWrite",
				"Skill",
			].includes(event.payload.toolId))
	)
		return failure("RUNTIME_EVENT_INVALID", true);
	return event.schemaVersion === 2 && event.type === "operation"
		? operationEvent(event, options.sessionBrowserFacts === true)
		: event;
}

function operationEvent(
	event: RuntimeEventV2,
	sessionBrowserFacts: boolean,
): ConversationRuntimeOperationEventV2 {
	const fact = event.payload;
	const base = {
		operationRef: fact.operationRef,
		attemptRef: fact.attemptRef,
		phase: fact.phase,
		...(fact.parentOperationRef === undefined
			? {}
			: { parentOperationRef: fact.parentOperationRef }),
		...(fact.startedAt === undefined ? {} : { startedAt: fact.startedAt }),
		...(fact.finishedAt === undefined ? {} : { finishedAt: fact.finishedAt }),
		...(fact.durationMs === undefined ? {} : { durationMs: fact.durationMs }),
		...(fact.failureCode === undefined
			? {}
			: { failureCode: fact.failureCode }),
	};
	let payload: ConversationOperationFactV2;
	if (fact.kind === "tool") {
		const association = fact.connection;
		payload = {
			...base,
			kind: "tool",
			toolId: fact.toolId,
			// Older Host journals lack the revision/digest pair. Only a complete binding is authoritative.
			...(sessionBrowserFacts &&
			fact.browser?.workloadRevision &&
			fact.browser.imageDigest
				? {
						browser: {
							...fact.browser,
							workloadRevision: fact.browser.workloadRevision,
							imageDigest: fact.browser.imageDigest,
						},
					}
				: {}),
			...(fact.executionBoundary === undefined
				? {}
				: { executionBoundary: fact.executionBoundary }),
			...(fact.resultRef === undefined ? {} : { resultRef: fact.resultRef }),
			...(association === undefined
				? {}
				: {
						connection:
							association.verification === "verified"
								? {
										serviceRef: association.serviceRef,
										verification: "verified",
										callRef: association.callRef,
									}
								: {
										serviceRef: association.serviceRef,
										verification: "unverified",
										...(association.callRef === undefined
											? {}
											: { callRef: association.callRef }),
										reason: association.reason,
									},
					}),
		};
	} else {
		payload = {
			...base,
			kind: "model",
			model: {
				configVersion: fact.model.configVersion,
				modelOptionId: fact.model.modelOptionId,
				modelId: fact.model.modelId,
				...(fact.model.reasoningLevel === undefined
					? {}
					: { reasoningLevel: fact.model.reasoningLevel }),
			},
			...(fact.usage === undefined
				? {}
				: {
						usage: {
							...(fact.usage.inputTokens === undefined
								? {}
								: { inputTokens: fact.usage.inputTokens }),
							...(fact.usage.outputTokens === undefined
								? {}
								: { outputTokens: fact.usage.outputTokens }),
							...(fact.usage.cachedInputTokens === undefined
								? {}
								: { cachedInputTokens: fact.usage.cachedInputTokens }),
						},
					}),
		};
	}
	return {
		schemaVersion: 2,
		adapterEventKey: event.adapterEventKey,
		executionId: event.executionId,
		cursor: event.cursor,
		occurredAt: event.occurredAt,
		type: "operation",
		payload,
	};
}

/** V3 never signs, renews, or downgrades grants: the trusted caller supplies each fresh authorization. */
export function createWorkerRuntimeHostClientV3(
	options: WorkerRuntimeHostClientOptionsV1,
) {
	if (!options || typeof options !== "object" || !options.serviceToken)
		throw new TypeError("RuntimeHost client options are invalid");
	const base = endpoint(options.baseUrl, "/");
	const connectionConsumer = options.connectionConsumer
		? structuredClone(options.connectionConsumer)
		: undefined;
	const fetcher = bindConnectionConsumer(
		options.fetch ?? runtimeFetch,
		connectionConsumer,
	);
	async function request<T extends { traceId: string }, R>(
		path: string,
		value: T,
		schema: { parse(input: unknown): T },
		responseSchema: { parse(input: unknown): R },
		signal?: AbortSignal,
		responseLimit = maximumResponseBytes,
	): Promise<R> {
		let body: T;
		try {
			body = schema.parse(value);
		} catch {
			return failure("RUNTIME_REQUEST_INVALID", false);
		}
		const response = await post(
			fetcher,
			new URL(`internal/runtime/v3/${path}`, base),
			options.serviceToken,
			body.traceId,
			body,
			signal,
		);
		try {
			return responseSchema.parse(
				JSON.parse(await boundedResponseText(response, responseLimit)),
			);
		} catch {
			return failure("RUNTIME_RESPONSE_INVALID", true);
		}
	}
	return {
		connectionConsumerTarget: () =>
			connectionConsumer ? structuredClone(connectionConsumer) : undefined,
		submitTurn: (value: RuntimeSubmitTurnRequestV3, signal?: AbortSignal) =>
			request(
				"turns",
				value,
				RuntimeSubmitTurnRequestV3Schema,
				RuntimeOperationResponseV3Schema,
				signal,
			),
		supplement: (value: RuntimeSupplementRequestV3, signal?: AbortSignal) =>
			request(
				"instructions",
				value,
				RuntimeSupplementRequestV3Schema,
				RuntimeOperationResponseV3Schema,
				signal,
			),
		stop: (value: RuntimeStopRequestV3, signal?: AbortSignal) =>
			request(
				"stops",
				value,
				RuntimeStopRequestV3Schema,
				RuntimeOperationResponseV3Schema,
				signal,
			),
		nativeCapability: (
			value: RuntimeNativeCapabilityRequestV3,
			signal?: AbortSignal,
		) =>
			request(
				"native-capability",
				value,
				RuntimeNativeCapabilityRequestV3Schema,
				RuntimeOperationResponseV3Schema,
				signal,
			),
		recoverStatus: (value: RuntimeStatusRequestV3, signal?: AbortSignal) =>
			request(
				"status",
				value,
				RuntimeStatusRequestV3Schema,
				RuntimeStatusResponseV3Schema,
				signal,
			),
		async readOriginalBinding(
			value: RuntimeStatusRequestV3,
			signal?: AbortSignal,
		) {
			if (value?.hostSessionRef !== null)
				return failure("RUNTIME_REQUEST_INVALID", false);
			const binding = await request(
				"original-binding",
				value,
				RuntimeStatusRequestV3Schema,
				RuntimeOriginalBindingResponseV3Schema,
				signal,
			);
			if (binding.executionId !== value.executionId)
				return failure("RUNTIME_RESPONSE_INVALID", true);
			return binding;
		},
		cancelGeneration: (
			value: RuntimeGenerationCancelRequestV3,
			signal?: AbortSignal,
		) =>
			request(
				"generations/cancel",
				value,
				RuntimeGenerationCancelRequestV3Schema,
				RuntimeOperationResponseV3Schema,
				signal,
			),
		browserHandoff: (
			value: RuntimeBrowserHandoffRequestV3,
			signal?: AbortSignal,
		) =>
			request(
				"browser/handoff",
				value,
				RuntimeBrowserHandoffRequestV3Schema,
				RuntimeBrowserHandoffResponseV3Schema,
				signal,
				value.handoff.kind === "page" ? 2_016_384 : maximumResponseBytes,
			),
		browserSideEffect: (
			value: RuntimeBrowserSideEffectConfirmationRequestV3,
			signal?: AbortSignal,
		) =>
			request(
				"browser/side-effect",
				value,
				RuntimeBrowserSideEffectConfirmationRequestV3Schema,
				RuntimeBrowserSideEffectConfirmationResponseV3Schema,
				signal,
			),
		renewAuthorization: (
			value: RuntimeAuthorizationRenewRequestV3,
			signal?: AbortSignal,
		) =>
			request(
				"authorizations/renew",
				value,
				RuntimeAuthorizationRenewRequestV3Schema,
				RuntimeAuthorizationRenewResponseV3Schema,
				signal,
			),
		acknowledgeEvents: (
			value: RuntimeEventAckRequestV3,
			signal?: AbortSignal,
		) =>
			request(
				"events/ack",
				value,
				RuntimeEventAckRequestV3Schema,
				RuntimeEventAckResponseV3Schema,
				signal,
			),
		async *events(value: RuntimeEventPersistRequestV3, signal?: AbortSignal) {
			let body: RuntimeEventPersistRequestV3;
			try {
				body = RuntimeEventPersistRequestV3Schema.parse(value);
			} catch {
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
			const response = await post(
				fetcher,
				new URL("internal/runtime/v3/events/stream", base),
				options.serviceToken,
				body.traceId,
				body,
				signal,
			);
			for await (const event of eventStream(response, RuntimeEventSchema)) {
				if (event.executionId !== body.executionId)
					return failure("RUNTIME_EVENT_INVALID", true);
				yield workerRuntimeEvent(event, options);
			}
		},
	};
}

async function interruptedDependency<T>(
	promise: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (!signal) return promise;
	let abort: (() => void) | undefined;
	try {
		if (signal.aborted) {
			void promise.catch(() => undefined);
			throw new ConversationRuntimeHostError("RUNTIME_INTERRUPTED", true);
		}
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				abort = () =>
					reject(new ConversationRuntimeHostError("RUNTIME_INTERRUPTED", true));
				signal.addEventListener("abort", abort, { once: true });
			}),
		]);
	} finally {
		if (abort) signal.removeEventListener("abort", abort);
	}
}

/** Sends one admitted V6 operation once; an uncertain delivery must go to original-operation recovery. */
export function createWorkerRuntimeHostClientV6(
	options: WorkerRuntimeHostClientOptionsV6,
) {
	if (
		!options.serviceToken ||
		!options.executionKeys ||
		!options.decryptor ||
		!options.signGrant ||
		!options.verifyGrant ||
		!options.assertCurrentAuthorization
	)
		throw new TypeError("RuntimeHost V6 client options are invalid");
	const base = endpoint(options.baseUrl, "/");
	const fetcher = bindConnectionConsumer(
		options.fetch ?? runtimeFetch,
		options.connectionConsumer
			? structuredClone(options.connectionConsumer)
			: undefined,
	);
	const reader = options.executionKeys;
	return {
		async nativeCapability(
			value: RuntimeNativeCapabilityRequestV6,
			signal?: AbortSignal,
		) {
			let sending = false;
			try {
				signal?.throwIfAborted();
				const request = RuntimeNativeCapabilityRequestV6Schema.parse(value);
				await interruptedDependency(
					options.assertCurrentAuthorization(),
					signal,
				);
				const original = structuredClone(
					await interruptedDependency(
						reader.readAcceptedExecution(structuredClone(request)),
						signal,
					),
				);
				if (!original) return failure("RUNTIME_GRANT_INVALID", false);
				if (original.dispatchState !== "ready")
					return failure("RUNTIME_ACCEPTANCE_UNKNOWN", true);
				if (original.stopPending) return failure("RUNTIME_STOP_PENDING", false);
				const operationDigest = await runtimeOperationDigestV6(request);
				if (
					original.schemaVersion !== 6 ||
					!original.authorizationRecordId ||
					original.operationDigest !== operationDigest ||
					original.deliveryFence !== request.operation.deliveryFence ||
					original.executionDeliveryFence !==
						request.operation.executionDeliveryFence ||
					!isDeepStrictEqual(
						original.binding,
						runtimeOperationDigestInputV6(request),
					)
				)
					return failure("RUNTIME_GRANT_INVALID", false);
				request.grant = await interruptedDependency(
					options.signGrant(
						structuredClone(request),
						original.authorizationRecordId,
					),
					signal,
				);
				const claims = structuredClone(options.verifyGrant(request.grant));
				await validateRuntimeBusinessBindingV6(request, claims);
				if (claims.authorizationRecordId !== original.authorizationRecordId)
					return failure("RUNTIME_GRANT_INVALID", false);
				const binding = {
					purpose: request.keyBinding.purpose,
					subjectId: request.keyBinding.subjectId,
					keyId: request.keyBinding.ciphertextRef,
					keyVersion: request.keyBinding.version,
				};
				const encryptedRecord = await interruptedDependency(
					reader.readCiphertext(binding, request.executionId),
					signal,
				);
				if (!encryptedRecord)
					throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
				const decryption = options.decryptor
					.decrypt({ encryptedRecord, expectedBinding: binding })
					.then((result) => {
						if (signal?.aborted && result.outcome === "decrypted")
							result.plaintext.fill(0);
						return result;
					});
				const decrypted = await interruptedDependency(decryption, signal);
				if (decrypted.outcome !== "decrypted")
					throw new RuntimeRelayKeyDeliveryError(decrypted.code);
				let relayKey: string;
				try {
					signal?.throwIfAborted();
					relayKey = new TextDecoder("utf-8", { fatal: true }).decode(
						decrypted.plaintext,
					);
					RuntimeRelayKeyDeliveryV1Schema.parse({ relayKey });
				} finally {
					decrypted.plaintext.fill(0);
				}
				const transport = await createNativeCapabilityTransportV6({
					request,
					claims,
					relayKey,
				});
				const current = await interruptedDependency(
					reader.readAcceptedExecution(structuredClone(request)),
					signal,
				);
				if (!isDeepStrictEqual(current, original))
					return failure("RUNTIME_FENCE_STALE", true);
				await interruptedDependency(
					options.assertCurrentAuthorization(),
					signal,
				);
				signal?.throwIfAborted();
				if (!isDeepStrictEqual(options.verifyGrant(request.grant), claims))
					return failure("RUNTIME_GRANT_INVALID", false);
				sending = true;
				const response = await post(
					fetcher,
					new URL("internal/runtime/v6/native-capability", base),
					options.serviceToken,
					request.traceId,
					transport,
					signal,
				);
				try {
					const result = RuntimeOperationResponseV6Schema.parse(
						JSON.parse(
							await interruptedDependency(
								boundedResponseText(response),
								signal,
							),
						),
					);
					if (
						result.operationId !== request.executionId ||
						result.hostSessionRef !== request.hostSessionRef
					)
						return failure("RUNTIME_ACCEPTANCE_UNKNOWN", true);
					await interruptedDependency(
						options.assertCurrentAuthorization(),
						signal,
					);
					const after = await interruptedDependency(
						reader.readAcceptedExecution(structuredClone(request)),
						signal,
					);
					if (!isDeepStrictEqual(after, original))
						return failure("RUNTIME_ACCEPTANCE_UNKNOWN", true);
					signal?.throwIfAborted();
					options.verifyGrant(request.grant);
					return result;
				} catch (error) {
					// Authorization revocation and cancellation are known local facts;
					// only malformed or incomplete responses become unknown acceptance.
					if (error instanceof ConversationRuntimeHostError || signal?.aborted)
						throw error;
					return failure("RUNTIME_ACCEPTANCE_UNKNOWN", true);
				}
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) {
					if (sending || error.code === "RUNTIME_ACCEPTANCE_UNKNOWN")
						throw error;
					throw unsent(error);
				}
				return failure(
					sending ? "RUNTIME_ACCEPTANCE_UNKNOWN" : "RUNTIME_REQUEST_INVALID",
					sending,
				);
			}
		},
	};
}

/** V4 business and event consumers within the existing Worker loop. Control recovery stays Key-free. */
export function createWorkerRuntimeHostClientV4(
	options: WorkerRuntimeHostClientOptionsV4,
) {
	if (
		!options.serviceToken ||
		!options.verifyGrant ||
		!options.assertCurrentAuthorization
	)
		throw new TypeError("RuntimeHost V4 client options are invalid");
	const base = endpoint(options.baseUrl, "/");
	const connectionConsumer = options.connectionConsumer
		? structuredClone(options.connectionConsumer)
		: undefined;
	const fetcher = bindConnectionConsumer(
		options.fetch ?? runtimeFetch,
		connectionConsumer,
	);

	/**
	 * 取 Key 时 Execution 不再处于可投递状态。先用发送前复核区分两种情况：准备之后状态变了（例如
	 * stop 刚被受理），复核抛出可重试的过期错误；状态没变，就是授权本身无效（不可重试）。两种情况
	 * 都还没有发出请求（#2713）。之前一律是不可重试的 RUNTIME_GRANT_INVALID，用户主动停止的回复
	 * 会被记为执行失败。
	 */
	async function acceptanceLost(signal?: AbortSignal): Promise<never> {
		await interruptedDependency(options.assertCurrentAuthorization(), signal);
		return failure("RUNTIME_GRANT_INVALID", false);
	}
	async function send(value: RuntimeBusinessRequestV4, signal?: AbortSignal) {
		// 在 post 之前置位；在此之前的失败都确定没有发出请求。下面的 return await 让复核的
		// 拒绝也经过这里的 catch。
		let sending = false;
		try {
			signal?.throwIfAborted();
			const request =
				"selection" in value
					? RuntimeSubmitTurnRequestV4Schema.parse(value)
					: "capabilityId" in value
						? RuntimeNativeCapabilityRequestV4Schema.parse(value)
						: RuntimeSupplementRequestV4Schema.parse(value);
			const claims = options.verifyGrant(request.grant);
			await validateRuntimeBusinessBindingV4(request, claims);
			const reader = options.executionKeys;
			const decryptor = options.decryptor;
			if (
				!reader ||
				!decryptor ||
				("selection" in request && !options.selection)
			)
				throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
			const accepted = await interruptedDependency(
				reader.readAcceptedExecution(request),
				signal,
			);
			if (!accepted) return await acceptanceLost(signal);
			validateRuntimePinnedExecutionKeyScopeV4(
				accepted.scope,
				request,
				accepted.trustedHostSessionRef,
			);
			if (accepted.stopPending) return failure("RUNTIME_STOP_PENDING", false);
			if (
				accepted.authorizationRecordId !== claims.authorizationRecordId ||
				("selection" in request &&
					(!options.selection ||
						!isDeepStrictEqual(accepted.selection, options.selection) ||
						!isDeepStrictEqual(accepted.selection, request.selection)))
			)
				return failure("RUNTIME_GRANT_INVALID", false);
			const original = structuredClone(accepted);
			const binding = {
				purpose: original.scope.keyBinding.purpose,
				subjectId: original.scope.keyBinding.subjectId,
				keyId: original.scope.keyBinding.ciphertextRef,
				keyVersion: original.scope.keyBinding.version,
			};
			const encryptedRecord = await interruptedDependency(
				reader.readCiphertext(binding, request.executionId),
				signal,
			);
			signal?.throwIfAborted();
			if (!encryptedRecord)
				throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
			const decryption = decryptor
				.decrypt({ encryptedRecord, expectedBinding: binding })
				.then((result) => {
					if (signal?.aborted && result.outcome === "decrypted")
						result.plaintext.fill(0);
					return result;
				});
			const decrypted = await interruptedDependency(decryption, signal);
			if (decrypted.outcome !== "decrypted")
				throw new RuntimeRelayKeyDeliveryError(decrypted.code);
			let relayKey: string;
			try {
				signal?.throwIfAborted();
				relayKey = new TextDecoder("utf-8", { fatal: true }).decode(
					decrypted.plaintext,
				);
				RuntimeRelayKeyDeliveryV1Schema.parse({ relayKey });
			} finally {
				decrypted.plaintext.fill(0);
			}
			const current = await interruptedDependency(
				reader.readAcceptedExecution(request),
				signal,
			);
			if (!current || !isDeepStrictEqual(current, original))
				return await acceptanceLost(signal);
			const privateKeyField = RuntimePrivateRelayKeyFieldV1Schema.parse({
				schemaVersion: 1,
				context: {
					requestId: request.requestId,
					grantId: claims.grantId,
					requestDigest: claims.requestDigest,
					traceId: request.traceId,
					principal: request.principal,
					executionSource: request.executionSource,
					channelId: request.channelId,
					agentId: request.agentId,
					conversationId: request.conversationId,
					executionId: request.executionId,
					turnId: request.turnId,
					sessionGeneration: request.sessionGeneration,
					hostSessionRef: request.hostSessionRef,
					operation: request.operation,
					keyBinding: request.keyBinding,
				},
				keyDelivery: { relayKey },
			});
			const transport =
				"selection" in request
					? RuntimeSubmitTurnTransportV4Schema.parse({
							businessRequest: request,
							privateKeyField,
						})
					: "capabilityId" in request
						? RuntimeNativeCapabilityTransportV4Schema.parse({
								businessRequest: request,
								privateKeyField,
							})
						: RuntimeSupplementTransportV4Schema.parse({
								businessRequest: request,
								privateKeyField,
							});
			await interruptedDependency(options.assertCurrentAuthorization(), signal);
			signal?.throwIfAborted();
			// Synchronous final cryptographic/time check follows all dependency awaits.
			const finalClaims = options.verifyGrant(request.grant);
			if (!isDeepStrictEqual(finalClaims, claims))
				return failure("RUNTIME_GRANT_INVALID", false);
			sending = true;
			const response = await post(
				fetcher,
				new URL(
					`internal/runtime/v4/${
						"selection" in request
							? "turns"
							: "capabilityId" in request
								? "native-capability"
								: "instructions"
					}`,
					base,
				),
				options.serviceToken,
				request.traceId,
				transport,
				signal,
			);
			try {
				const result = RuntimeOperationResponseV4Schema.parse(
					JSON.parse(await boundedResponseText(response)),
				);
				if (
					result.operationId !== request.operation.id ||
					(request.hostSessionRef !== null &&
						result.hostSessionRef !== request.hostSessionRef)
				)
					return failure("RUNTIME_RESPONSE_INVALID", true);
				return result;
			} catch {
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		} catch (error) {
			if (error instanceof ConversationRuntimeHostError)
				throw sending ? error : unsent(error);
			return failure("RUNTIME_REQUEST_INVALID", false);
		}
	}
	/**
	 * Native V5 Skill dispatch. The ordered attachment facts are already resolved
	 * by Platform admission; this client only forwards ids/digests/byte lengths to
	 * the Host after the same Key delivery and current-authority checks as V4.
	 */
	async function sendV5(
		value: RuntimeNativeCapabilityRequestV5,
		signal?: AbortSignal,
	) {
		let sending = false;
		try {
			signal?.throwIfAborted();
			const request = RuntimeNativeCapabilityRequestV5Schema.parse(value);
			if (!options.verifyGrantV5)
				throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
			const claims = options.verifyGrantV5(request.grant);
			await validateRuntimeBusinessBindingV5(request, claims);
			const reader = options.executionKeys;
			const decryptor = options.decryptor;
			if (!reader || !decryptor)
				throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
			const accepted = await interruptedDependency(
				reader.readAcceptedExecution(request),
				signal,
			);
			if (!accepted) return await acceptanceLost(signal);
			validateRuntimePinnedExecutionKeyScopeV4(
				accepted.scope,
				nativeV4KeyProjection(request),
				accepted.trustedHostSessionRef,
			);
			if (accepted.stopPending) return failure("RUNTIME_STOP_PENDING", false);
			if (accepted.authorizationRecordId !== claims.authorizationRecordId)
				return failure("RUNTIME_GRANT_INVALID", false);
			const original = structuredClone(accepted);
			const binding = {
				purpose: original.scope.keyBinding.purpose,
				subjectId: original.scope.keyBinding.subjectId,
				keyId: original.scope.keyBinding.ciphertextRef,
				keyVersion: original.scope.keyBinding.version,
			};
			const encryptedRecord = await interruptedDependency(
				reader.readCiphertext(binding, request.executionId),
				signal,
			);
			signal?.throwIfAborted();
			if (!encryptedRecord)
				throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
			const decryption = decryptor
				.decrypt({ encryptedRecord, expectedBinding: binding })
				.then((result) => {
					if (signal?.aborted && result.outcome === "decrypted")
						result.plaintext.fill(0);
					return result;
				});
			const decrypted = await interruptedDependency(decryption, signal);
			if (decrypted.outcome !== "decrypted")
				throw new RuntimeRelayKeyDeliveryError(decrypted.code);
			let relayKey: string;
			try {
				signal?.throwIfAborted();
				relayKey = new TextDecoder("utf-8", { fatal: true }).decode(
					decrypted.plaintext,
				);
				RuntimeRelayKeyDeliveryV1Schema.parse({ relayKey });
			} finally {
				decrypted.plaintext.fill(0);
			}
			const current = await interruptedDependency(
				reader.readAcceptedExecution(request),
				signal,
			);
			if (!current || !isDeepStrictEqual(current, original))
				return await acceptanceLost(signal);
			const privateKeyField = RuntimePrivateRelayKeyFieldV1Schema.parse({
				schemaVersion: 1,
				context: {
					requestId: request.requestId,
					grantId: claims.grantId,
					requestDigest: claims.requestDigest,
					traceId: request.traceId,
					principal: request.principal,
					executionSource: request.executionSource,
					channelId: request.channelId,
					agentId: request.agentId,
					conversationId: request.conversationId,
					executionId: request.executionId,
					turnId: request.turnId,
					sessionGeneration: request.sessionGeneration,
					hostSessionRef: request.hostSessionRef,
					operation: request.operation,
					keyBinding: request.keyBinding,
				},
				keyDelivery: { relayKey },
			});
			const transport = RuntimeNativeCapabilityTransportV5Schema.parse({
				businessRequest: request,
				privateKeyField,
			});
			await interruptedDependency(options.assertCurrentAuthorization(), signal);
			signal?.throwIfAborted();
			const finalClaims = options.verifyGrantV5(request.grant);
			if (!isDeepStrictEqual(finalClaims, claims))
				return failure("RUNTIME_GRANT_INVALID", false);
			sending = true;
			const response = await post(
				fetcher,
				new URL("internal/runtime/v5/native-capability", base),
				options.serviceToken,
				request.traceId,
				transport,
				signal,
			);
			try {
				const result = RuntimeOperationResponseV5Schema.parse(
					JSON.parse(await boundedResponseText(response)),
				);
				if (
					result.operationId !== request.operation.id ||
					(request.hostSessionRef !== null &&
						result.hostSessionRef !== request.hostSessionRef)
				)
					return failure("RUNTIME_RESPONSE_INVALID", true);
				return result;
			} catch {
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		} catch (error) {
			if (error instanceof ConversationRuntimeHostError)
				throw sending ? error : unsent(error);
			return failure("RUNTIME_REQUEST_INVALID", false);
		}
	}
	return {
		submitTurn: send,
		supplement: send,
		nativeCapability: (
			value: RuntimeNativeCapabilityRequestV4,
			signal?: AbortSignal,
		) => send(value, signal),
		nativeCapabilityV5: sendV5,
		async restoreExecutionKey(
			originalRequest: RuntimeRestoreExecutionKeyRequestV4["originalRequest"],
			acceptedHostSessionRef: string,
			acceptedOperationDigest: string,
			signal?: AbortSignal,
		) {
			try {
				if (
					!options.signRecovery ||
					!options.executionKeys ||
					!options.decryptor
				)
					throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
				const request =
					RuntimeRestoreExecutionKeyRequestV4Schema.shape.originalRequest.parse(
						originalRequest,
					);
				const accepted = await interruptedDependency(
					options.executionKeys.readAcceptedExecution(request),
					signal,
				);
				if (
					!accepted ||
					accepted.trustedHostSessionRef !== acceptedHostSessionRef ||
					accepted.authorizationRecordId.length === 0 ||
					accepted.scope.hostSessionRef !== request.hostSessionRef ||
					accepted.scope.executionId !== request.executionId ||
					accepted.scope.turnId !== request.turnId ||
					accepted.scope.agentId !== request.agentId ||
					accepted.scope.conversationId !== request.conversationId ||
					!isDeepStrictEqual(accepted.scope.keyBinding, request.keyBinding) ||
					("selection" in request
						? !isDeepStrictEqual(accepted.selection, request.selection)
						: accepted.selection !== undefined)
				)
					return failure("RUNTIME_GRANT_INVALID", false);
				if (accepted.stopPending) return failure("RUNTIME_STOP_PENDING", false);
				validateRuntimePinnedExecutionKeyScopeV4(
					accepted.scope,
					request,
					request.hostSessionRef,
				);
				const binding: RuntimeRelayKeyBindingV1 = {
					purpose: accepted.scope.keyBinding.purpose,
					subjectId: accepted.scope.keyBinding.subjectId,
					ciphertextRef: accepted.scope.keyBinding.ciphertextRef,
					version: accepted.scope.keyBinding.version,
				};
				const encryptedRecord = await interruptedDependency(
					options.executionKeys.readCiphertext(
						{
							purpose: binding.purpose,
							subjectId: binding.subjectId,
							keyId: binding.ciphertextRef,
							keyVersion: binding.version,
						},
						request.executionId,
					),
					signal,
				);
				if (!encryptedRecord)
					throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
				const decrypted = await interruptedDependency(
					options.decryptor.decrypt({
						encryptedRecord,
						expectedBinding: {
							purpose: binding.purpose,
							subjectId: binding.subjectId,
							keyId: binding.ciphertextRef,
							keyVersion: binding.version,
						},
					}),
					signal,
				);
				if (decrypted.outcome !== "decrypted")
					throw new RuntimeRelayKeyDeliveryError(decrypted.code);
				let relayKey: string;
				try {
					relayKey = new TextDecoder("utf-8", { fatal: true }).decode(
						decrypted.plaintext,
					);
					RuntimeRelayKeyDeliveryV1Schema.parse({ relayKey });
				} finally {
					decrypted.plaintext.fill(0);
				}
				const signed = await options.signRecovery(
					request,
					acceptedHostSessionRef,
					acceptedOperationDigest,
					accepted.authorizationRecordId,
				);
				const privateKeyField = RuntimePrivateRelayKeyFieldV1Schema.parse({
					schemaVersion: 1,
					context: {
						requestId: request.requestId,
						grantId: signed.claims.grantId,
						requestDigest: signed.claims.requestDigest,
						traceId: request.traceId,
						principal: request.principal,
						executionSource: request.executionSource,
						channelId: request.channelId,
						agentId: request.agentId,
						conversationId: request.conversationId,
						executionId: request.executionId,
						turnId: request.turnId,
						sessionGeneration: request.sessionGeneration,
						hostSessionRef: request.hostSessionRef,
						operation: request.operation,
						keyBinding: request.keyBinding,
					},
					keyDelivery: { relayKey },
				});
				const transport = RuntimeRestoreExecutionKeyTransportV4Schema.parse({
					recoveryRequest: signed.request,
					privateKeyField,
				});
				await interruptedDependency(
					options.assertCurrentAuthorization(),
					signal,
				);
				const response = await post(
					fetcher,
					new URL("internal/runtime/v4/execution-key/restore", base),
					options.serviceToken,
					request.traceId,
					transport,
					signal,
				);
				const result = RuntimeRestoreExecutionKeyResponseV4Schema.parse(
					JSON.parse(await boundedResponseText(response)),
				);
				if (
					result.hostSessionRef !== acceptedHostSessionRef ||
					result.operationId !== request.operation.id
				)
					return failure("RUNTIME_RESPONSE_INVALID", true);
				return result;
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
		},
		async restoreExecutionKeyV5(
			originalRequest: RuntimeRestoreExecutionKeyRequestV5["originalRequest"],
			acceptedHostSessionRef: string,
			acceptedOperationDigest: string,
			signal?: AbortSignal,
		) {
			try {
				if (
					!options.signRecoveryV5 ||
					!options.executionKeys ||
					!options.decryptor
				)
					throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
				const request =
					RuntimeNativeCapabilityRequestV5Schema.parse(originalRequest);
				const accepted = await interruptedDependency(
					options.executionKeys.readAcceptedExecution(request),
					signal,
				);
				if (
					!accepted ||
					accepted.trustedHostSessionRef !== acceptedHostSessionRef ||
					accepted.authorizationRecordId.length === 0 ||
					accepted.scope.hostSessionRef !== request.hostSessionRef ||
					accepted.scope.executionId !== request.executionId ||
					accepted.scope.turnId !== request.turnId ||
					accepted.scope.agentId !== request.agentId ||
					accepted.scope.conversationId !== request.conversationId ||
					!isDeepStrictEqual(accepted.scope.keyBinding, request.keyBinding)
				)
					return failure("RUNTIME_GRANT_INVALID", false);
				if (accepted.stopPending) return failure("RUNTIME_STOP_PENDING", false);
				validateRuntimePinnedExecutionKeyScopeV4(
					accepted.scope,
					nativeV4KeyProjection(request),
					accepted.scope.hostSessionRef,
				);
				const binding: RuntimeRelayKeyBindingV1 = {
					purpose: accepted.scope.keyBinding.purpose,
					subjectId: accepted.scope.keyBinding.subjectId,
					ciphertextRef: accepted.scope.keyBinding.ciphertextRef,
					version: accepted.scope.keyBinding.version,
				};
				const encryptedRecord = await interruptedDependency(
					options.executionKeys.readCiphertext(
						{
							purpose: binding.purpose,
							subjectId: binding.subjectId,
							keyId: binding.ciphertextRef,
							keyVersion: binding.version,
						},
						request.executionId,
					),
					signal,
				);
				if (!encryptedRecord)
					throw new RuntimeRelayKeyDeliveryError("RELAY_KEY_UNAVAILABLE");
				const decrypted = await interruptedDependency(
					options.decryptor.decrypt({
						encryptedRecord,
						expectedBinding: {
							purpose: binding.purpose,
							subjectId: binding.subjectId,
							keyId: binding.ciphertextRef,
							keyVersion: binding.version,
						},
					}),
					signal,
				);
				if (decrypted.outcome !== "decrypted")
					throw new RuntimeRelayKeyDeliveryError(decrypted.code);
				let relayKey: string;
				try {
					relayKey = new TextDecoder("utf-8", { fatal: true }).decode(
						decrypted.plaintext,
					);
					RuntimeRelayKeyDeliveryV1Schema.parse({ relayKey });
				} finally {
					decrypted.plaintext.fill(0);
				}
				const signed = await options.signRecoveryV5(
					request,
					acceptedHostSessionRef,
					acceptedOperationDigest,
					request.attachments.map((entry) => entry.attachmentId),
					accepted.authorizationRecordId,
				);
				const privateKeyField = RuntimePrivateRelayKeyFieldV1Schema.parse({
					schemaVersion: 1,
					context: {
						requestId: request.requestId,
						grantId: signed.claims.grantId,
						requestDigest: signed.claims.requestDigest,
						traceId: request.traceId,
						principal: request.principal,
						executionSource: request.executionSource,
						channelId: request.channelId,
						agentId: request.agentId,
						conversationId: request.conversationId,
						executionId: request.executionId,
						turnId: request.turnId,
						sessionGeneration: request.sessionGeneration,
						hostSessionRef: request.hostSessionRef,
						operation: request.operation,
						keyBinding: request.keyBinding,
					},
					keyDelivery: { relayKey },
				});
				const transport = RuntimeRestoreExecutionKeyTransportV5Schema.parse({
					recoveryRequest: signed.request,
					privateKeyField,
				});
				await interruptedDependency(
					options.assertCurrentAuthorization(),
					signal,
				);
				const response = await post(
					fetcher,
					new URL("internal/runtime/v5/execution-key/restore", base),
					options.serviceToken,
					request.traceId,
					transport,
					signal,
				);
				const result = RuntimeRestoreExecutionKeyResponseV5Schema.parse(
					JSON.parse(await boundedResponseText(response)),
				);
				if (
					result.hostSessionRef !== acceptedHostSessionRef ||
					result.operationId !== request.operation.id
				)
					return failure("RUNTIME_RESPONSE_INVALID", true);
				return result;
			} catch (error) {
				if (error instanceof ConversationRuntimeHostError) throw error;
				return failure("RUNTIME_REQUEST_INVALID", false);
			}
		},
		async supportsSkillEvidence(traceId: string, signal?: AbortSignal) {
			const { headers } = requestInit(
				options.serviceToken,
				traceId,
				undefined,
				signal,
			);
			const response = await interruptedDependency(
				fetcher(new URL(runtimeSkillEvidenceNegotiationPath.slice(1), base), {
					method: "GET",
					headers,
					signal,
					redirect: "error",
				}),
				signal,
			);
			if (response.status === 404) return false;
			if (!response.ok) return failure("RUNTIME_UNAVAILABLE", true);
			try {
				RuntimeSkillEvidenceNegotiationV1Schema.parse(
					JSON.parse(await boundedResponseText(response, 1024)),
				);
				return true;
			} catch {
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		},
		async readEvents(value: RuntimeEventReadRequestV4, signal?: AbortSignal) {
			const parsed = RuntimeEventReadRequestV4Schema.safeParse(value);
			if (!parsed.success) return failure("RUNTIME_REQUEST_INVALID", false);
			await interruptedDependency(options.assertCurrentAuthorization(), signal);
			signal?.throwIfAborted();
			const response = await post(
				fetcher,
				new URL("internal/runtime/v4/events/read", base),
				options.serviceToken,
				parsed.data.traceId,
				parsed.data,
				signal,
			);
			try {
				const replay = validateRuntimeReplayResponseV4(
					JSON.parse(
						await boundedResponseText(
							response,
							maximumRuntimeEventReplayPageBytesV4 + 16_384,
						),
					),
					parsed.data,
				);
				const seen = new Set<string>();
				for (const event of replay.events) {
					if (
						event.cursor === parsed.data.afterCursor ||
						seen.has(event.cursor)
					)
						return failure("RUNTIME_EVENT_INVALID", true);
					seen.add(event.cursor);
				}
				return {
					...replay,
					events: replay.events.map((event) =>
						event.type === "skill.evidence"
							? event
							: workerRuntimeEvent(event, options),
					),
				};
			} catch {
				return failure("RUNTIME_EVENT_INVALID", true);
			}
		},
		async acknowledgeEvents(
			value: RuntimeEventAckRequestV4,
			signal?: AbortSignal,
		) {
			const parsed = RuntimeEventAckRequestV4Schema.safeParse(value);
			if (!parsed.success) return failure("RUNTIME_REQUEST_INVALID", false);
			await interruptedDependency(options.assertCurrentAuthorization(), signal);
			signal?.throwIfAborted();
			const response = await post(
				fetcher,
				new URL("internal/runtime/v4/events/ack", base),
				options.serviceToken,
				parsed.data.traceId,
				parsed.data,
				signal,
			);
			try {
				const ack = RuntimeEventAckResponseV4Schema.parse(
					JSON.parse(await boundedResponseText(response)),
				);
				if (
					ack.executionId !== parsed.data.executionId ||
					ack.confirmedCursor !== parsed.data.confirmedCursor
				)
					return failure("RUNTIME_RESPONSE_INVALID", true);
				return ack;
			} catch {
				return failure("RUNTIME_RESPONSE_INVALID", true);
			}
		},
	};
}

/** One evidence page can carry up to 100 fixed records; nothing else is accepted. */
const maximumSafetyEvidencePageBytes = 1_048_576;

interface WorkerRuntimeSafetyEvidenceTargetV1 {
	readonly baseUrl: string;
	readonly serviceToken: string;
	readonly traceId: string;
	readonly fetch?: typeof fetch;
}

/**
 * Engineering Spec §18.5.1 载体与版本: reads the Host evidence log on the same resolved Session
 * route and service token as the business events, declaring the negotiated capability. The
 * log has its own cursor; this never touches the business journal or its ACK.
 */
export async function readRuntimeSafetyEvidenceV1(
	target: WorkerRuntimeSafetyEvidenceTargetV1,
	request: { readonly after: string | null; readonly limit: number },
	signal?: AbortSignal,
): Promise<readonly RuntimeSafetyEvidenceLogEntryV1[]> {
	const base = new URL(
		target.baseUrl.endsWith("/") ? target.baseUrl : `${target.baseUrl}/`,
	);
	const response = await post(
		target.fetch ?? fetch,
		new URL("internal/runtime/v1/safety-evidence/read", base),
		target.serviceToken,
		target.traceId,
		{
			schemaVersion: 1,
			capability: RuntimeSafetyEvidenceCapabilityV1,
			after: request.after,
			limit: request.limit,
		},
		signal,
	);
	try {
		const page = RuntimeSafetyEvidenceLogReadResponseV1Schema.parse(
			JSON.parse(
				await boundedResponseText(response, maximumSafetyEvidencePageBytes),
			),
		);
		const cursors = new Set(page.entries.map((entry) => entry.cursor));
		if (
			page.entries.length > request.limit ||
			cursors.size !== page.entries.length ||
			(request.after !== null && cursors.has(request.after))
		)
			return failure("RUNTIME_RESPONSE_INVALID", true);
		return page.entries;
	} catch (error) {
		if (error instanceof ConversationRuntimeHostError) throw error;
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
}

/** Confirms the Host evidence cursor only after the Worker committed every entry up to it. */
export async function acknowledgeRuntimeSafetyEvidenceV1(
	target: WorkerRuntimeSafetyEvidenceTargetV1,
	cursor: string,
	signal?: AbortSignal,
): Promise<void> {
	const base = new URL(
		target.baseUrl.endsWith("/") ? target.baseUrl : `${target.baseUrl}/`,
	);
	const response = await post(
		target.fetch ?? fetch,
		new URL("internal/runtime/v1/safety-evidence/ack", base),
		target.serviceToken,
		target.traceId,
		{
			schemaVersion: 1,
			capability: RuntimeSafetyEvidenceCapabilityV1,
			cursor,
		},
		signal,
	);
	try {
		const ack = RuntimeSafetyEvidenceLogAckResponseV1Schema.parse(
			JSON.parse(await boundedResponseText(response)),
		);
		if (ack.acknowledged !== cursor)
			return failure("RUNTIME_RESPONSE_INVALID", true);
	} catch (error) {
		if (error instanceof ConversationRuntimeHostError) throw error;
		return failure("RUNTIME_RESPONSE_INVALID", true);
	}
}
