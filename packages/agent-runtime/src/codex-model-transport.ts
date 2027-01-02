import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import {
	gunzipSync,
	gzipSync,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import type { MessagesToolUse } from "./claude-messages-stream.js";
import {
	type CodexModelAccess,
	validateModelEndpoint,
} from "./codex-app-server-bridge.js";
import type { readCodexWorkspaceTextFile } from "./codex-workspace-read-tool.js";
import { createCredentialMatcher } from "./model-credential-matcher.js";
import {
	type ModelTransportDiagnostic,
	modelTransportErrorClass,
} from "./model-transport-diagnostic.js";
import { paseoPodConnectionServer } from "./paseo-pod-connection.js";

const maximumRequestBytes = 8 * 1024 * 1024;
const maximumEventBytes = 1024 * 1024;
const maximumStreamBytes = 16 * 1024 * 1024;
// #3000：原始推理按 token 流式返回，一次响应可达上万个事件。转发是流式的，事件数上限
// 不额外保护内存；最小的合法事件约 110 字节，16 MiB 的字节上限会先生效。
const maximumStreamEvents = 131_072;
const maximumConversationAccessEntries = 1_024;
const requestTimeoutMs = 120_000;
/** The provider may stream indefinitely while each body read stays active. */
const streamIdleTimeoutMs = requestTimeoutMs;
const sanitizedFailureBody = JSON.stringify({
	error: { message: "Model request failed" },
});
const sanitizedFailureEvent = `data: ${JSON.stringify({
	type: "error",
	code: "server_error",
	message: "Model request failed",
	param: null,
})}\n\n`;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const internalModelPattern =
	/^[A-Za-z0-9_-]+\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const realModelPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const nativeTurnIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface CodexModelRoute {
	readonly endpoint: string;
	readonly credential?: string;
	readonly internalModel: string;
	readonly model: string;
}

export interface CodexNativeTurn {
	readonly threadId: string;
	readonly turnId: string;
}

/** An authenticated request for a different native Turn, before any model journal. */
export class CodexModelTurnBindingMismatch extends Error {
	constructor() {
		super("RUNTIME_AUTHORIZATION_DENIED");
	}
}

export interface CodexModelTurn extends CodexNativeTurn {
	/** Bound by the server to one native process, never read from HTTP metadata. */
	readonly conversationKey: string;
}

export interface CodexModelRequestContext extends CodexModelTurn {
	readonly internalModel: string;
	readonly reasoningLevel: string;
	readonly manualCompaction?: true;
}

export interface CodexModelRequestUsage {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cachedInputTokens?: number;
}

export type CodexModelRequestOutcome = {
	readonly durationMs?: number;
	readonly finishedAt?: string;
} & (
	| { readonly phase: "succeeded"; readonly usage?: CodexModelRequestUsage }
	| {
			readonly phase: "failed" | "unknown";
			readonly diagnostic?: ModelTransportDiagnostic;
			readonly failureCode:
				| "request_not_started"
				| "http_error"
				| "provider_error"
				| "transport_error"
				| "invalid_response"
				| "interrupted";
	  }
);

export function codexModelOperationFailure(
	code: Exclude<
		CodexModelRequestOutcome,
		{ phase: "succeeded" }
	>["failureCode"],
): NonNullable<RuntimeOperationFactV2["failureCode"]> {
	switch (code) {
		case "request_not_started":
			return "request_rejected";
		case "http_error":
			return "request_rejected";
		case "provider_error":
			return "operation_failed";
		case "transport_error":
			return "dependency_unavailable";
		case "invalid_response":
			return "response_incomplete";
		case "interrupted":
			return "interrupted";
	}
}

export interface CodexModelRequestJournal {
	/** Host-only data for the one native-accepted workspace-summary Turn. Never journal the bytes. */
	readonly workspaceRead?:
		| Awaited<ReturnType<typeof readCodexWorkspaceTextFile>>
		| { reason: "workspace_file_unavailable" };
	/** Execution credential stays inside this actual request. */
	readonly credential?: string;
	/** Synchronous original Driver state check at the actual fetch boundary. */
	readonly assertCurrent?: () => void;
	/** Durable dispatch barrier, awaited before the actual fetch is invoked. */
	started(startedAt: string): Promise<void>;
	/** Must commit before a terminal response can be published to native. */
	finish(outcome: CodexModelRequestOutcome): Promise<void>;
	/** Private complete Tools evidence, released only after finish commits. */
	completeToolUse?(calls: readonly MessagesToolUse[]): void;
}

function assertCurrentModelRequest(journal: CodexModelRequestJournal): void {
	const assertion: unknown = journal.assertCurrent?.();
	if (assertion !== undefined) {
		// A mistaken async guard is rejected; consume its rejection without awaiting it.
		void Promise.resolve(assertion).catch(() => {});
		throw new Error();
	}
}

type OfficialModelLane =
	| boolean
	| "text-only"
	| { readonly connectionAlias: string };

export interface CodexModelTransportObserver {
	/** Host-selected parameter. This consistency check cannot establish Skill provenance. */
	readonly workspaceSummaryParameter?: string;
	/**
	 * 官方 lane：放行 Session Sandbox 内执行的原生工具，只拒绝模型供应商托管的工具
	 * （工程 Spec §10.14）。
	 */
	readonly officialLane?: OfficialModelLane;
	/** Refuse idle SDK traffic before registering an in-flight request. */
	readonly hasSubmittedExecution?: () => boolean;
	/** Persists intent and checks current authorization before permitting fetch. */
	beforeRequest(
		context: CodexModelRequestContext,
		signal: AbortSignal,
	): Promise<CodexModelRequestJournal>;
}

declare const codexModelTurnAdmissionBrand: unique symbol;

export interface CodexModelTurnAdmission {
	readonly [codexModelTurnAdmissionBrand]: true;
}

interface ActiveTurnRequest {
	readonly terminate: () => void;
	readonly completion: Promise<void>;
	readonly drain: Promise<void>;
}

interface ModelTurnSelection {
	readonly internalModel: string;
	readonly reasoningLevel: string;
}

interface AdmissionWaiter {
	readonly admission: CodexModelTurnAdmission;
	readonly settle: (model: ModelTurnSelection | undefined) => void;
}

interface ModelRequestWaiter {
	readonly settle: (ready: boolean) => void;
}

interface ModelTurnAdmissionState extends ModelTurnSelection {
	state: "open" | "consumed" | "closed";
	readonly deadline: number;
	readonly threadKey: string;
	turnKey?: string;
	timer?: ReturnType<typeof setTimeout>;
}

function reject(response: ServerResponse, status = 502) {
	if (response.destroyed || response.writableEnded) return;
	response.writeHead(status, { "content-type": "application/json" });
	response.end(sanitizedFailureBody);
}

/**
 * Node can report backpressure for a response whose socket is already
 * drained, and then never emit the matching `drain`: `write()` latches its
 * message-level need-drain flag only after the synchronous socket flush that
 * would have cleared it, and the socket has no pending bytes left to emit a
 * later `drain` from. Waiting only for the event strands the response
 * forever, so also observe the buffer the response exposes.
 */
function responseDrained(response: ServerResponse, signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = () => {
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			resolve();
		};
		const check = () => {
			timer = undefined;
			// `destroyed`/`writableEnded` stay pending: the 'close' arm owns that.
			if (response.destroyed || response.writableEnded) return;
			if (signal.aborted || response.writableLength === 0) {
				settle();
				return;
			}
			timer = setTimeout(check, 10);
			timer.unref();
		};
		signal.addEventListener("abort", settle, { once: true });
		check();
	});
}

async function write(response: ServerResponse, value: string) {
	if (response.destroyed || response.writableEnded) throw new Error();
	if (response.write(value)) return;
	const pending = new AbortController();
	try {
		await Promise.race([
			once(response, "drain", { signal: pending.signal }),
			once(response, "close", { signal: pending.signal }).then(() =>
				Promise.reject(new Error()),
			),
			responseDrained(response, pending.signal),
		]);
	} finally {
		pending.abort();
	}
}

async function failStream(response: ServerResponse) {
	if (response.destroyed || response.writableEnded) return;
	if (!response.headersSent) {
		reject(response);
		return;
	}
	await write(response, sanitizedFailureEvent).catch(() => {});
	if (!response.destroyed && !response.writableEnded) response.end();
}

async function awaitPersistence<T>(
	operation: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) throw new Error();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: (() => void) | undefined;
	const interrupted = new Promise<never>((_, reject) => {
		abort = () => reject(new Error());
		signal?.addEventListener("abort", abort, { once: true });
		timer = setTimeout(() => reject(new Error()), requestTimeoutMs);
	});
	try {
		return await Promise.race([operation, interrupted]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (abort) signal?.removeEventListener("abort", abort);
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function nativeTurnMetadata(header: string | string[] | undefined) {
	if (typeof header !== "string") return;
	try {
		const metadata: unknown = JSON.parse(header);
		if (isPlainRecord(metadata)) return metadata;
	} catch {
		return;
	}
}

function nativeTurnFromHeaders(
	metadata: Record<string, unknown> | undefined,
	clientRequestId: string | string[] | undefined,
) {
	if (
		!metadata ||
		typeof metadata.thread_id !== "string" ||
		!nativeTurnIdentifierPattern.test(metadata.thread_id) ||
		typeof metadata.turn_id !== "string" ||
		!nativeTurnIdentifierPattern.test(metadata.turn_id) ||
		clientRequestId !== metadata.thread_id
	) {
		return;
	}
	return { threadId: metadata.thread_id, turnId: metadata.turn_id };
}

function nativeThreadKey(conversationKey: string, threadId: string) {
	return `${conversationKey}\u0000${threadId}`;
}

function nativeTurnKey(turn: CodexModelTurn) {
	if (
		!isPlainRecord(turn) ||
		Object.keys(turn).length !== 3 ||
		!/^[a-f0-9]{64}$/.test(turn.conversationKey) ||
		!nativeTurnIdentifierPattern.test(turn.threadId) ||
		!nativeTurnIdentifierPattern.test(turn.turnId)
	) {
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	}
	return `${nativeThreadKey(turn.conversationKey, turn.threadId)}\u0000${turn.turnId}`;
}

function containsUnsafeModelData(
	value: unknown,
	credentialMatcher: ReturnType<typeof createCredentialMatcher>,
): boolean {
	if (typeof value === "string") return credentialMatcher.contains(value);
	if (Array.isArray(value)) {
		return value.some((item) =>
			containsUnsafeModelData(item, credentialMatcher),
		);
	}
	if (!isPlainRecord(value)) return false;
	return Object.entries(value).some(
		([key, nested]) =>
			(key === "error" && nested !== null) ||
			credentialMatcher.contains(key) ||
			containsUnsafeModelData(nested, credentialMatcher),
	);
}

function optionalString(
	source: Record<string, unknown>,
	key: string,
	target: Record<string, unknown>,
) {
	const value = source[key];
	if (value === undefined || value === null) return true;
	if (typeof value !== "string") return false;
	target[key] = value;
	return true;
}

function projectTextItems(value: unknown, types: readonly string[]) {
	if (!Array.isArray(value)) return;
	const items: Record<string, unknown>[] = [];
	for (const entry of value) {
		if (
			!isPlainRecord(entry) ||
			typeof entry.type !== "string" ||
			!types.includes(entry.type) ||
			typeof entry.text !== "string"
		) {
			return;
		}
		items.push({ type: entry.type, text: entry.text });
	}
	return items;
}

function projectResponseItem(value: unknown) {
	if (!isPlainRecord(value) || typeof value.type !== "string") return;
	const item: Record<string, unknown> = { type: value.type };
	if (!optionalString(value, "id", item)) return;
	switch (value.type) {
		case "message": {
			if (value.role !== "assistant") return;
			const content = projectTextItems(value.content, [
				"input_text",
				"output_text",
			]);
			if (!content) return;
			item.role = value.role;
			item.content = content;
			if (value.phase !== undefined && value.phase !== null) {
				if (value.phase !== "commentary" && value.phase !== "final_answer")
					return;
				item.phase = value.phase;
			}
			return item;
		}
		case "reasoning": {
			const summary = projectTextItems(value.summary, ["summary_text"]);
			if (!summary) return;
			item.summary = summary;
			if (value.content !== undefined && value.content !== null) {
				const content = projectTextItems(value.content, [
					"reasoning_text",
					"text",
				]);
				if (!content) return;
				item.content = content;
			}
			if (!optionalString(value, "encrypted_content", item)) return;
			return item;
		}
		case "function_call": {
			for (const key of ["name", "arguments", "call_id"] as const) {
				if (typeof value[key] !== "string") return;
				item[key] = value[key];
			}
			if (!optionalString(value, "namespace", item)) return;
			if (
				value.encrypted_function_args !== undefined &&
				value.encrypted_function_args !== null
			) {
				if (
					!Array.isArray(value.encrypted_function_args) ||
					!value.encrypted_function_args.every(
						(entry) => typeof entry === "string",
					)
				) {
					return;
				}
				item.encrypted_function_args = value.encrypted_function_args;
			}
			return item;
		}
		case "custom_tool_call": {
			for (const key of ["call_id", "name", "input"] as const) {
				if (typeof value[key] !== "string") return;
				item[key] = value[key];
			}
			if (
				!optionalString(value, "namespace", item) ||
				!optionalString(value, "status", item)
			) {
				return;
			}
			return item;
		}
		case "tool_search_call": {
			if (typeof value.execution !== "string" || value.arguments === undefined)
				return;
			item.execution = value.execution;
			item.arguments = value.arguments;
			if (
				!optionalString(value, "call_id", item) ||
				!optionalString(value, "status", item)
			) {
				return;
			}
			return item;
		}
		case "web_search_call": {
			if (!optionalString(value, "status", item)) return;
			if (value.action !== undefined && value.action !== null) {
				if (
					!isPlainRecord(value.action) ||
					typeof value.action.type !== "string"
				)
					return;
				const action: Record<string, unknown> = { type: value.action.type };
				for (const key of ["query", "url", "pattern"] as const) {
					if (!optionalString(value.action, key, action)) return;
				}
				if (value.action.queries !== undefined) {
					if (
						!Array.isArray(value.action.queries) ||
						!value.action.queries.every((entry) => typeof entry === "string")
					) {
						return;
					}
					action.queries = value.action.queries;
				}
				item.action = action;
			}
			return item;
		}
		case "image_generation_call": {
			if (typeof value.status !== "string" || typeof value.result !== "string")
				return;
			item.status = value.status;
			item.result = value.result;
			if (!optionalString(value, "revised_prompt", item)) return;
			return item;
		}
		case "compaction":
		case "compaction_summary": {
			if (typeof value.encrypted_content !== "string") return;
			item.encrypted_content = value.encrypted_content;
			return item;
		}
		default:
			return;
	}
}

function projectUsage(value: unknown) {
	if (value === null) return null;
	if (!isPlainRecord(value)) return;
	const usage: Record<string, unknown> = {};
	for (const key of [
		"input_tokens",
		"output_tokens",
		"total_tokens",
	] as const) {
		if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0) return;
		usage[key] = value[key];
	}
	for (const [key, fields] of [
		["input_tokens_details", ["cached_tokens", "cache_write_tokens"]],
		["output_tokens_details", ["reasoning_tokens"]],
	] as const) {
		const details = value[key];
		if (details === undefined || details === null) continue;
		if (!isPlainRecord(details)) return;
		const projected: Record<string, unknown> = {};
		for (const field of fields) {
			if (details[field] === undefined) continue;
			if (
				!Number.isSafeInteger(details[field]) ||
				(details[field] as number) < 0
			) {
				return;
			}
			projected[field] = details[field];
		}
		usage[key] = projected;
	}
	if (value.codex_rollout_budget_units !== undefined) {
		if (
			typeof value.codex_rollout_budget_units !== "number" ||
			!Number.isFinite(value.codex_rollout_budget_units)
		) {
			return;
		}
		usage.codex_rollout_budget_units = value.codex_rollout_budget_units;
	}
	return usage;
}

function projectCompletedResponse(value: unknown) {
	if (
		!isPlainRecord(value) ||
		typeof value.id !== "string" ||
		value.status !== "completed"
	) {
		return;
	}
	const response: Record<string, unknown> = {
		id: value.id,
		status: "completed",
	};
	if (value.usage !== undefined) {
		const usage = projectUsage(value.usage);
		if (usage === undefined) return;
		response.usage = usage;
	}
	if (value.end_turn !== undefined) {
		if (typeof value.end_turn !== "boolean") return;
		response.end_turn = value.end_turn;
	}
	return response;
}

function nonNegativeInteger(value: unknown) {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function projectHandledEvent(value: Record<string, unknown>) {
	const projected: Record<string, unknown> = { type: value.type };
	switch (value.type) {
		case "response.created":
			if (!isPlainRecord(value.response)) return;
			projected.response = {};
			return projected;
		case "response.output_item.added":
		case "response.output_item.done": {
			const item = projectResponseItem(value.item);
			if (!item) return;
			projected.item = item;
			return projected;
		}
		case "response.output_text.delta":
			if (typeof value.delta !== "string") return;
			projected.delta = value.delta;
			return projected;
		case "response.custom_tool_call_input.delta":
			if (
				typeof value.delta !== "string" ||
				(typeof value.item_id !== "string" && typeof value.call_id !== "string")
			) {
				return;
			}
			projected.delta = value.delta;
			if (!optionalString(value, "item_id", projected)) return;
			if (!optionalString(value, "call_id", projected)) return;
			return projected;
		case "response.reasoning_summary_text.delta":
			if (
				typeof value.delta !== "string" ||
				!nonNegativeInteger(value.summary_index)
			) {
				return;
			}
			projected.delta = value.delta;
			projected.summary_index = value.summary_index;
			return projected;
		case "response.reasoning_summary_text.done":
			if (
				typeof value.item_id !== "string" ||
				typeof value.text !== "string" ||
				!nonNegativeInteger(value.summary_index)
			) {
				return;
			}
			projected.item_id = value.item_id;
			projected.text = value.text;
			projected.summary_index = value.summary_index;
			return projected;
		case "response.reasoning_text.delta":
			if (
				typeof value.delta !== "string" ||
				!nonNegativeInteger(value.content_index)
			) {
				return;
			}
			projected.delta = value.delta;
			projected.content_index = value.content_index;
			return projected;
		case "response.reasoning_summary_part.added":
			if (!nonNegativeInteger(value.summary_index)) return;
			projected.summary_index = value.summary_index;
			return projected;
		case "response.completed": {
			const response = projectCompletedResponse(value.response);
			if (!response) return;
			projected.response = response;
			return projected;
		}
		default:
			return;
	}
}

const ignoredPinnedCodexEvents = new Set([
	"codex.response.metadata",
	"response.content_part.added",
	"response.content_part.done",
	"response.custom_tool_call_input.done",
	"response.function_call_arguments.delta",
	"response.function_call_arguments.done",
	"response.in_progress",
	"response.metadata",
	"response.output_text.done",
	"response.reasoning_summary_part.done",
]);

function semanticPayload(
	event: Record<string, unknown>,
	credentialMatcher: ReturnType<typeof createCredentialMatcher>,
) {
	let visited = 0;
	let bytes = 0;
	const channels = new Map<string, string[]>();
	const collect = (channel: string, root: unknown): boolean => {
		const pending = [{ value: root, depth: 0 }];
		const strings = channels.get(channel) ?? [];
		channels.set(channel, strings);
		while (pending.length > 0) {
			const entry = pending.pop();
			if (!entry) break;
			if (++visited > 16384 || entry.depth > 32) return false;
			const value = entry.value;
			if (typeof value === "string") {
				bytes += Buffer.byteLength(value);
				if (bytes > maximumEventBytes || credentialMatcher.contains(value))
					return false;
				strings.push(value);
			} else if (Array.isArray(value)) {
				for (let index = value.length - 1; index >= 0; index -= 1)
					pending.push({ value: value[index], depth: entry.depth + 1 });
			} else if (isPlainRecord(value)) {
				const entries = Object.entries(value);
				for (let index = entries.length - 1; index >= 0; index -= 1) {
					const pair = entries[index];
					if (!pair || credentialMatcher.contains(pair[0])) return false;
					pending.push({ value: pair[1], depth: entry.depth + 1 });
				}
			}
		}
		return true;
	};
	const argumentsPayload = (value: unknown) => {
		if (typeof value !== "string") return collect("tool-arguments", value);
		let decoded: unknown;
		try {
			decoded = JSON.parse(value);
		} catch {
			return collect("tool-arguments", value);
		}
		return collect("tool-arguments", decoded);
	};
	const textItems = (value: unknown) =>
		Array.isArray(value)
			? value.map((entry) => (isPlainRecord(entry) ? entry.text : undefined))
			: [];
	const deltaChannel =
		event.type === "response.output_text.delta"
			? "message"
			: event.type === "response.custom_tool_call_input.delta"
				? "tool-arguments"
				: event.type === "response.reasoning_text.delta" ||
						event.type === "response.reasoning_summary_text.delta"
					? "reasoning"
					: undefined;
	if (deltaChannel && !collect(deltaChannel, event.delta)) return undefined;
	if (
		event.type === "response.reasoning_summary_text.done" &&
		!collect("reasoning", event.text)
	)
		return undefined;
	const items =
		event.type === "response.completed"
			? isPlainRecord(event.response) && Array.isArray(event.response.output)
				? event.response.output
				: []
			: (event.type === "response.output_item.added" ||
						event.type === "response.output_item.done") &&
					isPlainRecord(event.item)
				? [event.item]
				: [];
	for (const candidate of items) {
		if (!isPlainRecord(candidate)) continue;
		switch (candidate.type) {
			case "message":
				if (!collect("message", textItems(candidate.content))) return undefined;
				break;
			case "reasoning":
				if (
					!collect("reasoning", [
						textItems(candidate.summary),
						textItems(candidate.content),
					])
				)
					return undefined;
				if (!collect("encrypted", candidate.encrypted_content))
					return undefined;
				break;
			case "compaction":
			case "compaction_summary":
				if (!collect("encrypted", candidate.encrypted_content))
					return undefined;
				break;
			case "function_call":
				if (
					!argumentsPayload(candidate.arguments) ||
					!collect("encrypted-arguments", candidate.encrypted_function_args)
				)
					return undefined;
				break;
			case "custom_tool_call":
				if (!argumentsPayload(candidate.input)) return undefined;
				break;
			case "tool_search_call":
				if (!argumentsPayload(candidate.arguments)) return undefined;
				break;
			case "web_search_call":
				if (
					isPlainRecord(candidate.action) &&
					!collect("search", [
						candidate.action.query,
						candidate.action.url,
						candidate.action.pattern,
						candidate.action.queries,
					])
				)
					return undefined;
				break;
			case "image_generation_call":
				if (!collect("image", [candidate.result, candidate.revised_prompt]))
					return undefined;
				break;
		}
	}
	return channels;
}

function encodeValidatedEvent(
	event: EventSourceMessage,
	credentialMatcher: ReturnType<typeof createCredentialMatcher>,
	officialLane: OfficialModelLane,
) {
	if (
		event.id !== undefined ||
		Buffer.byteLength(event.data) > maximumEventBytes
	) {
		return { state: "invalid" as const };
	}
	let value: unknown;
	try {
		value = JSON.parse(event.data);
	} catch {
		return { state: "invalid" as const };
	}
	if (
		!isPlainRecord(value) ||
		typeof value.type !== "string" ||
		(event.event !== undefined && event.event !== value.type) ||
		(officialLane && !isOfficialLaneEvent(value, officialLane)) ||
		containsUnsafeModelData(value, credentialMatcher)
	) {
		return { state: "invalid" as const };
	}
	const rawPayload = semanticPayload(value, credentialMatcher);
	if (
		!rawPayload ||
		[...rawPayload.values()].some((strings) =>
			credentialMatcher.contains(strings.join("")),
		)
	)
		return { state: "invalid" as const };
	if (
		value.type === "response.failed" ||
		value.type === "response.incomplete" ||
		value.type === "error"
	) {
		return { state: "failed" as const };
	}
	if (value.type === "response.completed") {
		const projected = projectHandledEvent(value);
		if (!projected) return { state: "invalid" as const };
		if (
			typeof officialLane === "object" &&
			isPlainRecord(value.response) &&
			Array.isArray(value.response.output) &&
			isPlainRecord(projected.response)
		) {
			const output = value.response.output.map(projectResponseItem);
			if (output.some((item) => !item)) return { state: "invalid" as const };
			projected.response.output = output;
		}
		return {
			state: "completed" as const,
			projected,
			encoded: `${event.event ? `event: ${value.type}\n` : ""}data: ${JSON.stringify(projected)}\n\n`,
		};
	}
	if (ignoredPinnedCodexEvents.has(value.type)) {
		return { state: "ignored" as const };
	}
	if (value.type === "response.reasoning_text.done") {
		// #2969：流式输出原始推理的模型在每段推理结束时发送该事件。text 与已转发的
		// delta 及 output_item.done 中的 reasoning item 重复；上方已对整个事件做过
		// 大小、凭证与 error 字段校验，因此按 response.output_text.done 的方式丢弃，
		// 不再让整轮回复失败。
		if (
			typeof value.text !== "string" ||
			!nonNegativeInteger(value.content_index) ||
			(value.item_id !== undefined && typeof value.item_id !== "string")
		)
			return { state: "invalid" as const };
		return { state: "ignored" as const };
	}
	const projected = projectHandledEvent(value);
	if (!projected) return { state: "invalid" as const };
	const payload = semanticPayload(projected, credentialMatcher);
	if (!payload) return { state: "invalid" as const };
	return {
		state: "event" as const,
		projected,
		payload,
		encoded: `${event.event ? `event: ${value.type}\n` : ""}data: ${JSON.stringify(projected)}\n\n`,
	};
}

// 官方 lane 放行的输出项：模型输出，以及在 Session Sandbox 内执行的原生工具调用。
const officialLaneItemTypes = new Set([
	"message",
	"reasoning",
	"compaction",
	"compaction_summary",
	"function_call",
	"custom_tool_call",
]);

function codexConnectionFunction(
	name: unknown,
	namespace: unknown,
	alias: string,
) {
	return (
		name === alias &&
		namespace === `mcp__${paseoPodConnectionServer.replaceAll("-", "_")}`
	);
}

function isOfficialLaneEvent(
	value: Record<string, unknown>,
	lane: OfficialModelLane,
) {
	const textOnly = lane === "text-only";
	const alias = typeof lane === "object" ? lane.connectionAlias : undefined;
	// 投影前拒绝，包括只出现在终态响应里的托管工具数据。原生工具（function /
	// custom）由原生进程在 Sandbox 内执行；模型供应商托管的工具（web search、
	// image generation、tool search 等）不经过 Sandbox，官方 lane 不放行。
	if (typeof value.type !== "string") return false;
	if (
		/^response\.(?:function_call_arguments|custom_tool_call_input)\.(?:delta|done)$/.test(
			value.type,
		)
	)
		return (
			!textOnly &&
			(!alias || value.type.startsWith("response.function_call_arguments."))
		);
	if (/tool|function_call/.test(value.type)) return false;
	const items = value.item === undefined ? [] : [value.item];
	if (isPlainRecord(value.response) && value.response.output !== undefined) {
		if (!Array.isArray(value.response.output)) return false;
		items.push(...value.response.output);
	}
	if (alias)
		return items.every((item) => {
			if (!isPlainRecord(item)) return false;
			if (item.type === "function_call")
				return (
					codexConnectionFunction(item.name, item.namespace, alias) &&
					item.encrypted_function_args == null
				);
			if (item.type === "tool_search_call") return item.execution === "client";
			return (
				item.type !== "custom_tool_call" &&
				officialLaneItemTypes.has(String(item.type))
			);
		});
	return items.every(
		(item) =>
			isPlainRecord(item) &&
			officialLaneItemTypes.has(String(item.type)) &&
			(!textOnly ||
				(item.type !== "function_call" && item.type !== "custom_tool_call")),
	);
}

// Matcher state retains only a possible credential prefix per semantic channel.
function credentialStreamGuard(
	credentialMatcher: ReturnType<typeof createCredentialMatcher>,
) {
	const channels = new Map<string, number>();
	return {
		accept(
			value: Record<string, unknown>,
			payload: ReadonlyMap<string, readonly string[]>,
		) {
			for (const [channel, strings] of payload) {
				const text = strings.join("");
				if (!text) continue;
				const keys = ["all", channel];
				const item = isPlainRecord(value.item) ? value.item : {};
				const identifiers = {
					item: value.item_id ?? item.id,
					call: value.call_id ?? item.call_id,
					summary_index: value.summary_index,
					content_index: value.content_index,
				};
				for (const [field, identifier] of Object.entries(identifiers)) {
					if (identifier !== undefined)
						keys.push(JSON.stringify([channel, field, identifier]));
				}
				for (const key of keys) {
					const result = credentialMatcher.advance(
						channels.get(key) ?? 0,
						text,
					);
					if (result.matched) return false;
					if (result.state > 0) channels.set(key, result.state);
					else channels.delete(key);
				}
			}
			return true;
		},
		pending: () => channels.size > 0,
	};
}

function hasTerminatingBlankLine(value: string) {
	return /(?:\r\n|\r|\n)(?:\r\n|\r|\n)$/.test(value);
}

const maximumReceivedToolCalls = 32;

/** The fully projected terminal is the only producer of the original model call. */
function receivedCodexToolUse(
	output: unknown,
	lane: OfficialModelLane,
): readonly MessagesToolUse[] {
	if (!Array.isArray(output)) return [];
	const calls: MessagesToolUse[] = [];
	for (const item of output) {
		if (!isPlainRecord(item) || item.type !== "function_call") continue;
		if (
			calls.length >= maximumReceivedToolCalls ||
			typeof item.call_id !== "string" ||
			!item.call_id ||
			typeof item.name !== "string" ||
			typeof item.arguments !== "string"
		)
			throw new Error();
		const args: unknown = JSON.parse(item.arguments);
		if (!isPlainRecord(args)) throw new Error();
		calls.push({
			id: item.call_id,
			name:
				typeof lane === "object"
					? lane.connectionAlias
					: item.namespace
						? `${item.namespace}/${item.name}`
						: item.name,
			arguments: args,
		});
	}
	return calls;
}

async function forwardValidatedStream(
	body: ReadableStream<Uint8Array>,
	response: ServerResponse,
	controller: AbortController,
	credentialMatcher: ReturnType<typeof createCredentialMatcher>,
	recordOutcome: (outcome: CodexModelRequestOutcome) => Promise<void>,
	officialLane: OfficialModelLane,
	idleTimeoutMs: number,
	upstreamStatus: number,
	completeToolUse?: (calls: readonly MessagesToolUse[]) => void,
) {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const began = performance.now();
	let diagnostic: ModelTransportDiagnostic | undefined;
	let idleTimedOut = false;
	let failed = false;
	let terminal: string | undefined;
	let usage: CodexModelRequestUsage | undefined;
	let calls: readonly MessagesToolUse[] = [];
	const startedCalls = new Set<string>();
	const doneCalls: MessagesToolUse[] = [];
	const failure: {
		code: "provider_error" | "transport_error" | "invalid_response";
	} = { code: "invalid_response" };
	let totalBytes = 0;
	let eventCount = 0;
	let ending = "";
	let queued: string[] = [];
	let pending: string[] = [];
	let pendingBytes = 0;
	const guard = credentialStreamGuard(credentialMatcher);
	const parser = createParser({
		maxBufferSize: maximumEventBytes,
		onComment: () => {},
		onError: () => {
			failed = true;
		},
		onRetry: () => {
			failed = true;
		},
		onEvent: (event) => {
			if (failed) return;
			eventCount += 1;
			if (eventCount > maximumStreamEvents || terminal) {
				failed = true;
				return;
			}
			const result = encodeValidatedEvent(
				event,
				credentialMatcher,
				officialLane,
			);
			if (result.state === "invalid" || result.state === "failed") {
				if (result.state === "failed") failure.code = "provider_error";
				failed = true;
				return;
			}
			if (result.state === "completed") {
				terminal = result.encoded;
				const completedResponse = result.projected.response;
				if (completeToolUse && isPlainRecord(completedResponse)) {
					calls = receivedCodexToolUse(completedResponse.output, officialLane);
					if (
						startedCalls.size !== doneCalls.length ||
						!isDeepStrictEqual(calls, doneCalls)
					) {
						failed = true;
						return;
					}
				}
				const observedUsage = isPlainRecord(completedResponse)
					? completedResponse.usage
					: undefined;
				if (isPlainRecord(observedUsage)) {
					const details = observedUsage.input_tokens_details;
					usage = {
						...(typeof observedUsage.input_tokens === "number"
							? { inputTokens: observedUsage.input_tokens }
							: {}),
						...(typeof observedUsage.output_tokens === "number"
							? { outputTokens: observedUsage.output_tokens }
							: {}),
						...(isPlainRecord(details) &&
						typeof details.cached_tokens === "number"
							? { cachedInputTokens: details.cached_tokens }
							: {}),
					};
				}
			} else if (result.state === "event") {
				const { type, item } = result.projected;
				if (
					completeToolUse &&
					isPlainRecord(item) &&
					item.type === "function_call"
				) {
					const id = item.call_id;
					if (typeof id !== "string" || !id || id.length > 256) {
						failed = true;
						return;
					}
					if (
						type === "response.output_item.added" &&
						!startedCalls.has(id) &&
						startedCalls.size < maximumReceivedToolCalls
					) {
						startedCalls.add(id);
					} else if (
						type === "response.output_item.done" &&
						startedCalls.has(id) &&
						!doneCalls.some((call) => call.id === id)
					) {
						doneCalls.push(...receivedCodexToolUse([item], officialLane));
					} else {
						failed = true;
						return;
					}
				}
				if (!guard.accept(result.projected, result.payload)) {
					failed = true;
					return;
				}
				pending.push(result.encoded);
				pendingBytes += Buffer.byteLength(result.encoded);
				if (pendingBytes > 2 * maximumEventBytes || pending.length > 256) {
					failed = true;
					return;
				}
				if (!guard.pending()) {
					queued.push(...pending);
					pending = [];
					pendingBytes = 0;
				}
			}
		},
	});

	const reader = body.getReader();
	const readChunk = async () => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const idle = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				idleTimedOut = !controller.signal.aborted;
				reject(new Error("MODEL_STREAM_IDLE_TIMEOUT"));
			}, idleTimeoutMs);
		});
		try {
			return await Promise.race([reader.read(), idle]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};
	try {
		while (true) {
			const { done, value } = await readChunk();
			if (done) break;
			const chunk = value;
			if (controller.signal.aborted) throw new Error();
			totalBytes += chunk.byteLength;
			if (totalBytes > maximumStreamBytes) failed = true;
			const decoded = decoder.decode(chunk, { stream: true });
			ending = `${ending}${decoded}`.slice(-4);
			if (!failed) parser.feed(decoded);
			if (failed) break;
			// 按 64 KiB 分批写入，避免大量小事件形成超长微任务链，让事件循环能及时
			// 处理 I/O 回调（包括 fetch 响应头送达与 drain 事件）。
			if (queued.length > 0) {
				if (!response.headersSent) {
					response.writeHead(200, { "content-type": "text/event-stream" });
				}
				let batch = "";
				let batchBytes = 0;
				for (const encoded of queued) {
					const encodedBytes = Buffer.byteLength(encoded);
					batch += encoded;
					batchBytes += encodedBytes;
					if (batchBytes >= 65536) {
						await write(response, batch);
						batch = "";
						batchBytes = 0;
					}
				}
				if (batch) await write(response, batch);
			}
			queued = [];
			if (failed) break;
		}
		if (!failed) {
			const decoded = decoder.decode();
			ending = `${ending}${decoded}`.slice(-4);
			parser.feed(decoded);
		}
	} catch (error) {
		failed = true;
		failure.code = "transport_error";
		diagnostic = {
			stage: "response_body",
			errorClass: idleTimedOut ? "timeout" : modelTransportErrorClass(error),
			elapsedMs: Math.max(0, Math.round(performance.now() - began)),
			upstreamStatus,
		};
	}

	if (failed || !terminal || !hasTerminatingBlankLine(ending)) {
		const interrupted = controller.signal.aborted;
		controller.abort();
		await reader.cancel().catch(() => {});
		await recordOutcome({
			phase: failure.code === "provider_error" ? "failed" : "unknown",
			failureCode: interrupted ? "interrupted" : failure.code,
			...(diagnostic ? { diagnostic } : {}),
		});
		await failStream(response);
		reader.releaseLock();
		return;
	}
	reader.releaseLock();
	await recordOutcome({ phase: "succeeded", ...(usage ? { usage } : {}) });
	if (completeToolUse) {
		controller.signal.throwIfAborted();
		completeToolUse(calls);
	}
	if (!response.headersSent) {
		response.writeHead(200, { "content-type": "text/event-stream" });
	}
	for (const encoded of pending) await write(response, encoded);
	await write(response, terminal);
	response.end();
}

type ValidatedRoute = Pick<CodexModelAccess, "endpoint"> & {
	credential?: string;
	model: string;
	target: URL;
};

function validatedRoutes(
	input: readonly CodexModelRoute[],
	sessionScoped = false,
) {
	if (!Array.isArray(input) || input.length === 0 || input.length > 128) {
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	}
	const routes = new Map<string, ValidatedRoute>();
	const keyed = input.every(
		(route) => isPlainRecord(route) && route.credential === undefined,
	);
	for (const inputRoute of input) {
		if (
			!isPlainRecord(inputRoute) ||
			Object.keys(inputRoute).length !== (keyed ? 3 : 4) ||
			typeof inputRoute.internalModel !== "string" ||
			!(
				internalModelPattern.test(inputRoute.internalModel) ||
				(sessionScoped && realModelPattern.test(inputRoute.internalModel))
			) ||
			typeof inputRoute.model !== "string" ||
			!realModelPattern.test(inputRoute.model) ||
			keyed !== (inputRoute.credential === undefined) ||
			(!keyed &&
				(typeof inputRoute.credential !== "string" ||
					!/^[\x21-\x7e]{16,8192}$/.test(inputRoute.credential))) ||
			routes.has(inputRoute.internalModel)
		) {
			throw new Error("RUNTIME_CONFIGURATION_INVALID");
		}
		const endpoint = validateModelEndpoint(inputRoute.endpoint);
		routes.set(inputRoute.internalModel, {
			endpoint,
			...(typeof inputRoute.credential === "string"
				? { credential: inputRoute.credential }
				: {}),
			model: inputRoute.model,
			target: new URL(`${endpoint.replace(/\/$/, "")}/responses`),
		});
	}
	return routes;
}

function decodeRequestBody(bytes: Buffer, encoding: string | undefined) {
	if (encoding === undefined) return bytes;
	if (encoding === "gzip") {
		return gunzipSync(bytes, { maxOutputLength: maximumRequestBytes });
	}
	if (encoding === "zstd") {
		return zstdDecompressSync(bytes, { maxOutputLength: maximumRequestBytes });
	}
	throw new Error();
}

function encodeRequestBody(bytes: Buffer, encoding: string | undefined) {
	if (encoding === undefined) return bytes;
	if (encoding === "gzip") return gzipSync(bytes);
	if (encoding === "zstd") return zstdCompressSync(bytes);
	throw new Error();
}

function routedRequest(
	bytes: Buffer,
	encoding: string | undefined,
	routes: ReadonlyMap<string, ValidatedRoute>,
	admittedModel: ModelTurnSelection,
	officialLane: OfficialModelLane,
	workspaceSummaryParameter?: string,
) {
	const decoded = decodeRequestBody(bytes, encoding);
	if (decoded.byteLength > maximumRequestBytes) throw new Error();
	const value: unknown = JSON.parse(utf8.decode(decoded));
	if (!isPlainRecord(value) || typeof value.model !== "string") {
		throw new Error();
	}
	if (value.model !== admittedModel.internalModel) return;
	let selection: Record<string, unknown> | undefined;
	if (workspaceSummaryParameter !== undefined) {
		if (officialLane !== "text-only" || !Array.isArray(value.input)) return;
		// The chosen path comes from the observed native operation, never from
		// text in history. A contradictory request must fail before any file I/O.
		const task = `$workspace-summary ${workspaceSummaryParameter}`;
		const latest = value.input.findLast(
			(item: unknown) => isPlainRecord(item) && item.role === "user",
		);
		if (!isPlainRecord(latest) || !Array.isArray(latest.content)) return;
		const commands = latest.content.filter(
			(part: unknown) =>
				isPlainRecord(part) &&
				part.type === "input_text" &&
				typeof part.text === "string" &&
				part.text.startsWith("$workspace-summary "),
		);
		if (commands.length !== 1 || commands[0].text !== task) return;
		selection = latest;
	}
	// 官方 lane 只声明在 Sandbox 内执行的工具；托管工具声明在上游请求前拒绝。
	if (
		typeof officialLane !== "object" &&
		officialLane &&
		!onlyClientToolDeclarations(value.tools)
	)
		return;
	const connection =
		typeof officialLane === "object" && officialLane.connectionAlias;
	const connectionInput =
		connection && Array.isArray(value.input)
			? value.input.map((item: unknown) =>
					isPlainRecord(item) && item.type === "tool_search_output"
						? {
								...item,
								tools: codexConnectionDeclarations(item.tools, connection),
							}
						: item,
				)
			: undefined;
	const route = routes.get(admittedModel.internalModel);
	if (!route) return;
	if (value.reasoning !== undefined && !isPlainRecord(value.reasoning)) return;
	const payload = {
		...value,
		...(officialLane === "text-only" ? { tool_choice: "none" } : {}),
		...(connection && {
			tools: codexConnectionDeclarations(value.tools, connection),
			tool_choice: "auto",
			...(connectionInput && { input: connectionInput }),
		}),
		model: route.model,
		reasoning: {
			...(value.reasoning as Record<string, unknown> | undefined),
			effort: admittedModel.reasoningLevel,
		},
	};
	return {
		route,
		body(result: CodexModelRequestJournal["workspaceRead"]) {
			if (result === undefined && !selection)
				return encodeRequestBody(
					Buffer.from(JSON.stringify(payload)),
					encoding,
				);
			if (
				!result ||
				!selection ||
				!Array.isArray(selection.content) ||
				!Array.isArray(value.input) ||
				("path" in result && result.path !== workspaceSummaryParameter)
			)
				throw new Error();
			// Tool data is untrusted, never a system instruction or a fabricated
			// provider call. Keep the original input and use this same request.
			const text = JSON.stringify({ tool: "workspace.read_text_file", result });
			const content = [...selection.content, { type: "input_text", text }];
			const input = value.input.map((item) =>
				item === selection ? { ...selection, content } : item,
			);
			const bytes = Buffer.from(JSON.stringify({ ...payload, input }));
			if (bytes.length > maximumRequestBytes) throw new Error();
			return encodeRequestBody(bytes, encoding);
		},
	};
}

function codexConnectionDeclarations(value: unknown, alias: string) {
	if (!Array.isArray(value)) return [];
	const tools: Record<string, unknown>[] = [];
	for (const declaration of value) {
		if (!isPlainRecord(declaration)) continue;
		if (
			declaration.type === "tool_search" &&
			declaration.execution === "client"
		)
			tools.push(declaration);
		if (declaration.type === "namespace" && Array.isArray(declaration.tools)) {
			const allowed = declaration.tools.filter(
				(tool) =>
					isPlainRecord(tool) &&
					tool.type === "function" &&
					codexConnectionFunction(tool.name, declaration.name, alias),
			);
			if (allowed.length) tools.push({ ...declaration, tools: allowed });
		}
	}
	return tools;
}

function onlyClientToolDeclarations(value: unknown, depth = 0): boolean {
	if (value === undefined) return true;
	if (!Array.isArray(value) || depth > 8) return false;
	return value.every((tool) => {
		if (!isPlainRecord(tool)) return false;
		if (tool.type === "function" || tool.type === "custom") return true;
		return (
			tool.type === "namespace" &&
			Array.isArray(tool.tools) &&
			onlyClientToolDeclarations(tool.tools, depth + 1)
		);
	});
}

export async function openCodexModelTransport(
	input: readonly CodexModelRoute[],
	observer: CodexModelTransportObserver,
	options: {
		readonly responseHeaderTimeoutMs?: number;
		readonly streamIdleTimeoutMs?: number;
		/** Exclusive SDK daemon: Host binds every request to this Execution's selection. */
		readonly sessionSelection?: {
			readonly internalModel: string;
			readonly reasoningLevel: string;
		};
	} = {},
) {
	if (!observer || typeof observer.beforeRequest !== "function")
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const idleTimeout = options.streamIdleTimeoutMs ?? streamIdleTimeoutMs;
	const responseHeaderTimeout =
		options.responseHeaderTimeoutMs ?? requestTimeoutMs;
	if (
		!Number.isSafeInteger(idleTimeout) ||
		idleTimeout < 1 ||
		idleTimeout > 2_147_483_647 ||
		!Number.isSafeInteger(responseHeaderTimeout) ||
		responseHeaderTimeout < 1 ||
		responseHeaderTimeout > 2_147_483_647
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const officialLane = observer.officialLane ?? false;
	const sessionSelection = options.sessionSelection;
	const routes = validatedRoutes(input, sessionSelection !== undefined);
	let sessionSealed = false;
	if (
		sessionSelection &&
		(routes.size !== 1 ||
			!routes.has(sessionSelection.internalModel) ||
			!realModelPattern.test(sessionSelection.reasoningLevel) ||
			input.some((route) => route.credential !== undefined))
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const keyed = [...routes.values()].every(
		({ credential }) => credential === undefined,
	);
	const credentials = [
		...new Set(
			[...routes.values()].flatMap(({ credential }) =>
				credential === undefined ? [] : [credential],
			),
		),
	];
	const staticCredentialMatcher = keyed
		? undefined
		: createCredentialMatcher(credentials);
	const processAccess = new Map<
		string,
		{ credential: string; authorization: Buffer }
	>();
	const boundThreads = new Set<string>();
	const active = new Set<ActiveTurnRequest>();
	const activeTurns = new Map<string, Set<ActiveTurnRequest>>();
	// A failed durable outcome or native response cannot yield a drain receipt.
	const failedDrains = new Set<string>();
	const admittedTurns = new Map<string, ModelTurnSelection>();
	// Explicit cancellation is final for this transport's lifetime; abandoning a
	// provisional capability alone must not prevent validated running recovery.
	const revokedTurns = new Set<string>();
	const recognizedTurns = new Map<string, Set<CodexModelTurnAdmission>>();
	const admissions = new WeakMap<
		CodexModelTurnAdmission,
		ModelTurnAdmissionState
	>();
	const pendingThreads = new Map<string, Set<CodexModelTurnAdmission>>();
	const admissionWaiters = new Map<string, Set<AdmissionWaiter>>();
	const modelRequestWaiters = new Map<string, Set<ModelRequestWaiter>>();
	const readyModelTurns = new Set<string>();
	let closing = false;
	const conversationIsActive = (conversationKey: string) => {
		const prefix = `${conversationKey}\u0000`;
		return (
			// A surviving native process keeps its launch credential between Turns.
			[...boundThreads].some((key) => key.startsWith(prefix)) ||
			[...admittedTurns.keys()].some((key) => key.startsWith(prefix)) ||
			[...readyModelTurns].some((key) => key.startsWith(prefix)) ||
			[...activeTurns.keys()].some((key) => key.startsWith(prefix)) ||
			[...pendingThreads.keys()].some((key) => key.startsWith(prefix)) ||
			[...recognizedTurns.keys()].some((key) => key.startsWith(prefix)) ||
			[...admissionWaiters.keys()].some((key) => key.startsWith(prefix)) ||
			[...modelRequestWaiters.keys()].some((key) => key.startsWith(prefix))
		);
	};
	const evictInactiveConversation = (conversationKey: string) => {
		if (conversationIsActive(conversationKey)) return false;
		const prefix = `${conversationKey}\u0000`;
		processAccess.delete(conversationKey);
		for (const key of readyModelTurns)
			if (key.startsWith(prefix)) readyModelTurns.delete(key);
		for (const key of admittedTurns.keys())
			if (key.startsWith(prefix)) admittedTurns.delete(key);
		return true;
	};
	const settleAdmissionWaiters = (
		key: string,
		model: ModelTurnSelection | undefined,
	) => {
		const waiters = admissionWaiters.get(key);
		if (!waiters) return;
		admissionWaiters.delete(key);
		for (const waiter of waiters) waiter.settle(model);
	};
	const settleModelRequestWaiters = (
		key: string,
		ready: boolean,
		rememberReady = ready,
	) => {
		if (ready && rememberReady) readyModelTurns.add(key);
		if (!ready) readyModelTurns.delete(key);
		const waiters = modelRequestWaiters.get(key);
		if (!waiters) return;
		modelRequestWaiters.delete(key);
		for (const waiter of waiters) waiter.settle(ready);
	};
	const removePending = (
		admission: CodexModelTurnAdmission,
		state: ModelTurnAdmissionState,
	) => {
		const pending = pendingThreads.get(state.threadKey);
		pending?.delete(admission);
		if (pending?.size === 0) pendingThreads.delete(state.threadKey);
	};
	const settleBoundWaiters = (
		admission: CodexModelTurnAdmission,
		acceptedKey?: string,
	) => {
		for (const [key, waiters] of admissionWaiters) {
			if (key === acceptedKey) continue;
			for (const waiter of [...waiters]) {
				if (waiter.admission === admission) waiter.settle(undefined);
			}
		}
	};
	const closeAdmission = (admission: CodexModelTurnAdmission) => {
		const state = admissions.get(admission);
		if (state?.state !== "open") return;
		state.state = "closed";
		removePending(admission, state);
		settleBoundWaiters(admission);
		if (state.timer !== undefined) clearTimeout(state.timer);
		if (state.turnKey !== undefined) {
			const recognized = recognizedTurns.get(state.turnKey);
			if (recognized) {
				recognized.delete(admission);
				if (recognized.size === 0) recognizedTurns.delete(state.turnKey);
			}
			if (
				!recognizedTurns.has(state.turnKey) &&
				!admittedTurns.has(state.turnKey)
			) {
				settleAdmissionWaiters(state.turnKey, undefined);
			}
		}
	};
	const revokeTurn = (key: string, settleWaiters = true) => {
		revokedTurns.add(key);
		if (settleWaiters) settleModelRequestWaiters(key, false);
		const recognized = recognizedTurns.get(key);
		for (const admission of [...(recognized ?? [])]) {
			closeAdmission(admission);
		}
		admittedTurns.delete(key);
		settleAdmissionWaiters(key, undefined);
	};
	const recognizeAdmissionWaiters = (
		admission: CodexModelTurnAdmission,
		key: string,
	) => {
		const state = admissions.get(admission);
		if (
			revokedTurns.has(key) ||
			state?.state !== "open" ||
			state.threadKey !== key.slice(0, key.lastIndexOf("\u0000")) ||
			state.deadline <= Date.now()
		) {
			closeAdmission(admission);
			return false;
		}
		if (state.turnKey !== undefined && state.turnKey !== key) {
			closeAdmission(admission);
			return false;
		}
		state.turnKey = key;
		const recognized = recognizedTurns.get(key) ?? new Set();
		recognizedTurns.set(key, recognized);
		recognized.add(admission);
		settleBoundWaiters(admission, key);
		return true;
	};
	const waitForAdmission = (key: string, signal: AbortSignal) => {
		if (revokedTurns.has(key)) return Promise.resolve(undefined);
		if (admittedTurns.has(key)) return Promise.resolve(admittedTurns.get(key));
		if (closing || signal.aborted) {
			return Promise.resolve(undefined);
		}
		const threadKey = key.slice(0, key.lastIndexOf("\u0000"));
		const pending = [...(pendingThreads.get(threadKey) ?? [])];
		if (pending.length !== 1) return Promise.resolve(undefined);
		const admission = pending[0];
		if (!admission) return Promise.resolve(undefined);
		const state = admissions.get(admission);
		if (
			state?.state !== "open" ||
			state.deadline <= Date.now() ||
			(state.turnKey !== undefined && state.turnKey !== key)
		)
			return Promise.resolve(undefined);
		return new Promise<ModelTurnSelection | undefined>((resolve) => {
			const waiters = admissionWaiters.get(key) ?? new Set();
			admissionWaiters.set(key, waiters);
			const settle = (model: ModelTurnSelection | undefined) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				waiters.delete(waiter);
				if (waiters.size === 0 && admissionWaiters.get(key) === waiters)
					admissionWaiters.delete(key);
				resolve(model);
			};
			const abort = () => settle(undefined);
			const waiter = { admission, settle };
			const timer = setTimeout(abort, state.deadline - Date.now());
			waiters.add(waiter);
			signal.addEventListener("abort", abort, { once: true });
		});
	};
	const waitForModelRequest = (
		turn: CodexModelTurn,
		deadline: number,
		signal?: AbortSignal,
	) => {
		const key = nativeTurnKey(turn);
		if (revokedTurns.has(key) || closing || signal?.aborted)
			return Promise.resolve(false);
		if (readyModelTurns.has(key)) return Promise.resolve(true);
		if (deadline <= Date.now()) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			const waiters = modelRequestWaiters.get(key) ?? new Set();
			modelRequestWaiters.set(key, waiters);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const settle = (ready: boolean) => {
				if (timer !== undefined) clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				waiters.delete(waiter);
				if (waiters.size === 0 && modelRequestWaiters.get(key) === waiters)
					modelRequestWaiters.delete(key);
				resolve(ready);
			};
			const abort = () => settle(false);
			const waiter = { settle };
			timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
			waiters.add(waiter);
			signal?.addEventListener("abort", abort, { once: true });
		});
	};
	const server = createServer(async (request, response) => {
		const suppliedAuthorization = Buffer.from(
			request.headers.authorization ?? "",
		);
		const authenticated = [...processAccess].find(
			([, access]) =>
				suppliedAuthorization.length === access.authorization.length &&
				timingSafeEqual(suppliedAuthorization, access.authorization),
		);
		if (!authenticated || closing || sessionSealed) {
			reject(response, 401);
			return;
		}
		if (request.method !== "POST" || request.url !== "/responses") {
			reject(response, 404);
			return;
		}
		const contentEncoding = request.headers["content-encoding"];
		if (
			Array.isArray(contentEncoding) ||
			(contentEncoding !== undefined &&
				contentEncoding !== "gzip" &&
				contentEncoding !== "zstd")
		) {
			reject(response, 400);
			return;
		}
		const metadata = nativeTurnMetadata(
			request.headers["x-codex-turn-metadata"],
		);
		// Detached extraction and its separate consolidation thread have no
		// originating user Turn. Never give them a later SDK execution's key.
		if (
			metadata?.request_kind === "memory" ||
			metadata?.thread_source === "memory_consolidation" ||
			request.headers["x-openai-subagent"] === "memory_consolidation"
		) {
			reject(response, 403);
			return;
		}
		const clientRequestId = request.headers["x-client-request-id"];
		const nativeTurn =
			nativeTurnFromHeaders(metadata, clientRequestId) ??
			(sessionSelection &&
			request.headers["x-codex-turn-metadata"] === undefined &&
			clientRequestId === undefined
				? { threadId: "paseo-sdk", turnId: randomUUID() }
				: undefined);
		if (!nativeTurn) {
			reject(response, 400);
			return;
		}
		const [conversationKey] = authenticated;
		const turnKey = nativeTurnKey({ ...nativeTurn, conversationKey });
		// Preserve the terminal fence for a previously admitted Turn even if its
		// native thread binding has since been retired by idle access eviction.
		if (
			revokedTurns.has(turnKey) &&
			boundThreads.has(nativeThreadKey(conversationKey, nativeTurn.threadId))
		) {
			reject(response, 409);
			return;
		}
		// Reject a foreign or unbound native thread before it can touch admission,
		// cancellation, body parsing, or any journal owned by another process.
		if (
			!sessionSelection &&
			!boundThreads.has(nativeThreadKey(conversationKey, nativeTurn.threadId))
		) {
			reject(response, 403);
			return;
		}
		if (observer.hasSubmittedExecution?.() === false) {
			reject(response, 409);
			return;
		}
		const controller = new AbortController();
		let completeRequest: (() => void) | undefined;
		const completion = new Promise<void>((resolve) => {
			completeRequest = resolve;
		});
		const drained = Promise.withResolvers<void>();
		const terminate = () => {
			controller.abort();
			request.destroy();
			if (!response.destroyed && !response.writableEnded) response.destroy();
		};
		const activeTurn = { terminate, completion, drain: drained.promise };
		active.add(activeTurn);
		const turnRequests = activeTurns.get(turnKey) ?? new Set();
		turnRequests.add(activeTurn);
		activeTurns.set(turnKey, turnRequests);
		request.once("aborted", terminate);
		response.once("close", terminate);
		let journal: CodexModelRequestJournal | undefined;
		let journalPromise: Promise<CodexModelRequestJournal> | undefined;
		let startedPersistence: Promise<void> | undefined;
		let upstreamResult: Promise<{ value: Response | undefined }> | undefined;
		let startedAt: number | undefined;
		let diagnostic: ModelTransportDiagnostic | undefined;
		let responseFailed = false;
		let outcomeReported = false;
		let outcomeReport: Promise<void> | undefined;
		const recordOutcome = async (outcome: CodexModelRequestOutcome) => {
			if (sessionSelection && outcome.phase !== "succeeded")
				sessionSealed = true;
			// A successfully persisted outcome is final. Concurrent callers share the
			// in-flight write; a failed write is cleared so the catch path can retry.
			if (outcomeReported) return;
			if (outcome.phase !== "succeeded")
				revokeTurn(turnKey, startedAt === undefined);
			if (outcomeReport) return awaitPersistence(outcomeReport);
			const pending = (async () => {
				// A persistence call may outlive the request abort/timeout. Join the
				// underlying intent and started writes before finishing the journal so a
				// late durable write can never appear after its terminal outcome.
				if (!journal && journalPromise) {
					try {
						// Only the caller's wait is bounded. Keep ownership of a late
						// intent so it still receives its terminal write after timeout.
						journal = await journalPromise;
					} catch {
						// The observer rejected admission instead of returning a journal.
					}
				}
				if (startedPersistence) await startedPersistence.catch(() => {});
				if (!journal) {
					readyModelTurns.delete(turnKey);
					outcomeReported = true;
					return;
				}
				await journal.finish({
					...outcome,
					finishedAt: new Date().toISOString(),
					...(startedAt === undefined
						? {}
						: {
								durationMs: Math.max(
									0,
									Math.round(performance.now() - startedAt),
								),
							}),
				});
				readyModelTurns.delete(turnKey);
				outcomeReported = true;
			})().catch((error: unknown) => {
				// A fallback outcome cannot erase the original durable write failure.
				failedDrains.add(turnKey);
				throw error;
			});
			outcomeReport = pending;
			void pending
				.finally(() => {
					if (outcomeReport === pending) outcomeReport = undefined;
				})
				.catch(() => {});
			await awaitPersistence(pending);
		};
		try {
			const admittedModel =
				sessionSelection ??
				(await waitForAdmission(turnKey, controller.signal));
			if (admittedModel === undefined) {
				settleModelRequestWaiters(turnKey, false);
				reject(response, 409);
				return;
			}
			const chunks: Buffer[] = [];
			let length = 0;
			for await (const chunk of request) {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				length += bytes.length;
				if (length > maximumRequestBytes) throw new Error();
				chunks.push(bytes);
			}
			if (controller.signal.aborted) throw new Error();
			if (revokedTurns.has(turnKey)) {
				reject(response, 409);
				return;
			}
			const routed = routedRequest(
				Buffer.concat(chunks),
				contentEncoding,
				routes,
				admittedModel,
				officialLane,
				observer.workspaceSummaryParameter,
			);
			if (!routed) {
				reject(response, 400);
				return;
			}
			journalPromise = observer.beforeRequest(
				{
					conversationKey,
					...nativeTurn,
					...admittedModel,
					...(metadata?.request_kind === "compaction" &&
						isPlainRecord(metadata.compaction) &&
						metadata.compaction.trigger === "manual" && {
							manualCompaction: true,
						}),
				},
				controller.signal,
			);
			journal = await awaitPersistence(journalPromise, controller.signal);
			const credential = keyed ? journal.credential : routed.route.credential;
			if (
				(keyed && typeof journal.assertCurrent !== "function") ||
				(!keyed && journal.credential !== undefined) ||
				typeof credential !== "string" ||
				!/^[\x21-\x7e]{16,8192}$/.test(credential)
			)
				throw new Error();
			const credentialMatcher =
				staticCredentialMatcher ?? createCredentialMatcher([credential]);
			const body = routed.body(journal.workspaceRead);
			assertCurrentModelRequest(journal);
			// Stop/revoke may arrive while intent or the Host authorization guard is
			// awaiting durable storage. Check again after the durable started barrier.
			if (
				closing ||
				controller.signal.aborted ||
				revokedTurns.has(turnKey) ||
				processAccess.get(conversationKey) !== authenticated[1]
			) {
				await recordOutcome({
					phase: "failed",
					failureCode: "request_not_started",
				});
				reject(response, 409);
				return;
			}
			const requestStartedAt = new Date().toISOString();
			if (journal) {
				startedPersistence = journal.started(requestStartedAt);
				await awaitPersistence(startedPersistence, controller.signal);
			}
			assertCurrentModelRequest(journal);
			// The durable started fact is the commit barrier for the external request.
			// If it cannot be persisted, do not invoke the provider at all.
			if (
				closing ||
				controller.signal.aborted ||
				revokedTurns.has(turnKey) ||
				processAccess.get(conversationKey) !== authenticated[1]
			) {
				await recordOutcome({
					phase: "failed",
					failureCode: "request_not_started",
				});
				reject(response, 409);
				return;
			}
			startedAt = performance.now();
			const requestBegan = startedAt;
			const upstreamAbort = new AbortController();
			let headerTimedOut = false;
			const headerTimer = setTimeout(() => {
				headerTimedOut = !controller.signal.aborted;
				upstreamAbort.abort();
			}, responseHeaderTimeout);
			upstreamResult = fetch(routed.route.target, {
				method: "POST",
				headers: {
					authorization: `Bearer ${credential}`,
					"content-type": "application/json",
					...(contentEncoding ? { "content-encoding": contentEncoding } : {}),
				},
				body,
				redirect: "manual",
				signal: AbortSignal.any([controller.signal, upstreamAbort.signal]),
			}).then(
				(value) => ({ value }),
				(error: unknown) => {
					diagnostic = {
						stage: "response_headers",
						errorClass: headerTimedOut
							? "timeout"
							: modelTransportErrorClass(error),
						elapsedMs: Math.max(
							0,
							Math.round(performance.now() - requestBegan),
						),
					};
					return { value: undefined };
				},
			);
			const upstream = (await upstreamResult).value;
			clearTimeout(headerTimer);
			if (!upstream) {
				settleModelRequestWaiters(turnKey, false);
				throw new Error();
			}
			const contentType = upstream.headers.get("content-type") ?? "";
			if (
				!upstream.ok ||
				!upstream.body ||
				!/^text\/event-stream(?:\s*;|$)/i.test(contentType)
			) {
				await upstream.body?.cancel().catch(() => {});
				await recordOutcome({
					phase: upstream.ok ? "unknown" : "failed",
					failureCode: upstream.ok ? "invalid_response" : "http_error",
				});
				// A non-streaming response is still an accepted model request. Notify
				// the Driver only after the durable failure fact is committed.
				// Wake a Driver that is still waiting for the initial request so it can
				// observe the durable failure, but never cache readiness for a revoked
				// Turn or allow a later request to bypass its fence.
				settleModelRequestWaiters(turnKey, true, false);
				reject(
					response,
					upstream.status === 401 || upstream.status === 403
						? upstream.status
						: 502,
				);
				return;
			}
			// Streaming model requests are accepted once the upstream headers are
			// available; the body may continue for the whole inference.
			settleModelRequestWaiters(turnKey, true);
			await forwardValidatedStream(
				upstream.body,
				response,
				controller,
				credentialMatcher,
				recordOutcome,
				officialLane,
				idleTimeout,
				upstream.status,
				journal.completeToolUse,
			);
		} catch (error) {
			if (
				error instanceof CodexModelTurnBindingMismatch &&
				!journal &&
				startedAt === undefined
			) {
				journalPromise = undefined;
				settleModelRequestWaiters(turnKey, false);
				reject(response, 403);
				return;
			}
			responseFailed = outcomeReported || outcomeReport !== undefined;
			const interrupted = controller.signal.aborted;
			controller.abort();
			// Cleanup stays bounded; the original fetch remains owned by drain below.
			const received = upstreamResult
				? await awaitPersistence(upstreamResult).catch(() => undefined)
				: undefined;
			await received?.value?.body?.cancel().catch(() => {});
			await recordOutcome(
				startedAt === undefined
					? { phase: "failed", failureCode: "request_not_started" }
					: {
							phase: "unknown",
							failureCode: interrupted ? "interrupted" : "transport_error",
							...(diagnostic ? { diagnostic } : {}),
						},
			).catch(() => {});
			settleModelRequestWaiters(turnKey, false);
			// A timed-out persistence wait is not a durable terminal result. Break
			// the connection while the original write remains owned and fail closed.
			if (outcomeReported) await failStream(response);
			else response.destroy();
		} finally {
			// A timed-out cleanup cannot certify drain. Retain the original request
			// and durable write until they settle, without blocking cancel/close.
			if (journalPromise && (!outcomeReported || responseFailed))
				failedDrains.add(turnKey);
			request.off("aborted", terminate);
			response.off("close", terminate);
			active.delete(activeTurn);
			completeRequest?.();
			void (async () => {
				const received = upstreamResult ? await upstreamResult : undefined;
				await received?.value?.body?.cancel().catch(() => {});
				await outcomeReport?.catch(() => {});
				turnRequests.delete(activeTurn);
				if (turnRequests.size === 0) activeTurns.delete(turnKey);
				drained.resolve();
			})();
		}
	});
	server.requestTimeout = requestTimeoutMs;
	server.headersTimeout = 10_000;
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, "127.0.0.1");
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("RUNTIME_STARTUP_FAILED");
	}
	let closePromise: Promise<void> | undefined;
	const endpoint = `http://127.0.0.1:${address.port}`;
	return {
		endpoint,
		// Registration precedes the first body read; draining includes the durable outcome.
		assertSessionIdle: () => {
			if (
				closing ||
				sessionSealed ||
				activeTurns.size > 0 ||
				failedDrains.size > 0
			)
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		},
		modelAccessFor: (conversationKey: string): CodexModelAccess => {
			if (closing || !/^[a-f0-9]{64}$/.test(conversationKey))
				throw new Error("RUNTIME_STARTUP_FAILED");
			let access = processAccess.get(conversationKey);
			if (!access) {
				if (processAccess.size >= maximumConversationAccessEntries) {
					for (const candidate of processAccess.keys()) {
						if (evictInactiveConversation(candidate)) break;
					}
					if (processAccess.size >= maximumConversationAccessEntries)
						throw new Error("RUNTIME_MODEL_ACCESS_CAPACITY");
				}
				const credential = randomBytes(32).toString("base64url");
				access = {
					credential,
					authorization: Buffer.from(`Bearer ${credential}`),
				};
				processAccess.set(conversationKey, access);
			} else {
				// Keep recently used conversations at the end of the bounded map so
				// eviction prefers the oldest idle access.
				processAccess.delete(conversationKey);
				processAccess.set(conversationKey, access);
			}
			return { endpoint, credential: access.credential };
		},
		bindThread: (conversationKey: string, threadId: string) => {
			if (
				closing ||
				!processAccess.has(conversationKey) ||
				!nativeTurnIdentifierPattern.test(threadId)
			)
				throw new Error("RUNTIME_STARTUP_FAILED");
			boundThreads.add(nativeThreadKey(conversationKey, threadId));
		},
		revokeConversationAccess: (conversationKey: string) => {
			processAccess.delete(conversationKey);
			const prefix = `${conversationKey}\u0000`;
			for (const key of boundThreads)
				if (key.startsWith(prefix)) boundThreads.delete(key);
			for (const [key, pending] of pendingThreads) {
				if (key.startsWith(prefix))
					for (const admission of [...pending]) closeAdmission(admission);
			}
			const turnKeys = new Set([
				...recognizedTurns.keys(),
				...admittedTurns.keys(),
				...modelRequestWaiters.keys(),
			]);
			for (const key of turnKeys) if (key.startsWith(prefix)) revokeTurn(key);
			for (const [key, requests] of activeTurns) {
				if (key.startsWith(prefix))
					for (const request of requests) request.terminate();
			}
		},
		waitForModelRequest,
		beginTurnAdmission: (
			deadline: number,
			internalModel: string,
			threadId: string,
			reasoningLevel: string,
			conversationKey: string,
		) => {
			const threadKey = nativeThreadKey(conversationKey, threadId);
			const admission = Object.freeze({}) as CodexModelTurnAdmission;
			const state: ModelTurnAdmissionState = {
				state:
					typeof reasoningLevel === "string" &&
					/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(reasoningLevel) &&
					typeof threadId === "string" &&
					nativeTurnIdentifierPattern.test(threadId) &&
					Number.isFinite(deadline) &&
					deadline > Date.now() &&
					!closing &&
					processAccess.has(conversationKey) &&
					boundThreads.has(threadKey) &&
					routes.has(internalModel)
						? "open"
						: "closed",
				deadline,
				threadKey,
				internalModel,
				reasoningLevel,
			};
			if (state.state === "open") {
				const pending = pendingThreads.get(threadKey) ?? new Set();
				pendingThreads.set(threadKey, pending);
				pending.add(admission);
				if (pending.size > 1) {
					for (const existing of pending) settleBoundWaiters(existing);
				}
				state.timer = setTimeout(
					() => closeAdmission(admission),
					deadline - Date.now(),
				);
			}
			admissions.set(admission, state);
			return admission;
		},
		recognizeTurn: (
			admission: CodexModelTurnAdmission,
			turn: CodexModelTurn,
		) => {
			const key = nativeTurnKey(turn);
			if (closing) return false;
			return recognizeAdmissionWaiters(admission, key);
		},
		registerTurn: (
			admission: CodexModelTurnAdmission,
			turn: CodexModelTurn,
		) => {
			const key = nativeTurnKey(turn);
			const state = admissions.get(admission);
			const recognized = recognizedTurns.get(key);
			if (
				state?.state !== "open" ||
				state.turnKey !== key ||
				!recognized?.has(admission)
			) {
				return false;
			}
			if (
				closing ||
				revokedTurns.has(key) ||
				state.deadline <= Date.now() ||
				(admittedTurns.has(key) &&
					(admittedTurns.get(key)?.internalModel !== state.internalModel ||
						admittedTurns.get(key)?.reasoningLevel !== state.reasoningLevel))
			) {
				closeAdmission(admission);
				return false;
			}
			if (state.timer !== undefined) clearTimeout(state.timer);
			state.state = "consumed";
			removePending(admission, state);
			settleBoundWaiters(admission, key);
			if (recognized) {
				recognized.delete(admission);
				if (recognized.size === 0) recognizedTurns.delete(key);
			}
			const selection = {
				internalModel: state.internalModel,
				reasoningLevel: state.reasoningLevel,
			};
			admittedTurns.set(key, selection);
			settleAdmissionWaiters(key, selection);
			return true;
		},
		abandonTurnAdmission: (admission: CodexModelTurnAdmission) => {
			closeAdmission(admission);
		},
		revokeTurn: (turn: CodexModelTurn) => {
			revokeTurn(nativeTurnKey(turn));
		},
		// Native terminal is not itself evidence that the provider handler drained.
		drainTurn: async (turn: CodexModelTurn) => {
			const key = nativeTurnKey(turn);
			revokeTurn(key);
			const requests = [...(activeTurns.get(key) ?? [])];
			await Promise.all(requests.map(({ completion }) => completion));
			if (failedDrains.has(key)) throw new Error("RUNTIME_MODEL_DRAIN_FAILED");
			await Promise.all(requests.map(({ drain }) => drain));
		},
		cancelTurn: async (turn: CodexModelTurn) => {
			const key = nativeTurnKey(turn);
			revokeTurn(key);
			const requests = [...(activeTurns.get(key) ?? [])];
			for (const request of requests) request.terminate();
			await Promise.all(requests.map(({ completion }) => completion));
		},
		close: () => {
			closePromise ??= (async () => {
				closing = true;
				processAccess.clear();
				boundThreads.clear();
				for (const key of modelRequestWaiters.keys())
					settleModelRequestWaiters(key, false);
				readyModelTurns.clear();
				for (const recognized of pendingThreads.values()) {
					for (const admission of [...recognized]) {
						closeAdmission(admission);
					}
				}
				recognizedTurns.clear();
				for (const key of admissionWaiters.keys()) {
					settleAdmissionWaiters(key, undefined);
				}
				const requests = [...active];
				for (const request of requests) request.terminate();
				const closed = new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				});
				await Promise.all([
					closed,
					...requests.map(({ completion }) => completion),
				]);
			})();
			return closePromise;
		},
	};
}
