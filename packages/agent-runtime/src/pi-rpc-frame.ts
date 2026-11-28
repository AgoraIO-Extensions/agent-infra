import { createHash } from "node:crypto";
import { JSONParser, type ParsedElementInfo } from "@streamparser/json";

export type PiFrame = Record<string, unknown>;

export function piRecord(value: unknown): PiFrame | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as PiFrame)
		: undefined;
}

const metadataBytes = 1_048_576;
const imageBytes = 4_718_592;
export const piImageMediaTypes = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);

/** Digest of the native base64 string, used in the Host's projected history. */
export class PiImageDigest {
	constructor(readonly sha256: string) {}
}

const legacyDigests = new WeakMap<object, string>();
export function legacyPiDigest(response: object) {
	return legacyDigests.get(response);
}

function historyIndex(stack: ParsedElementInfo["stack"], index: unknown) {
	const frame = piRecord(stack[1]?.value);
	if (
		typeof index === "number" &&
		frame?.type === "response" &&
		frame.command === "get_messages" &&
		stack[1]?.key === "data" &&
		stack[2]?.key === "messages"
	)
		return index;
}

function imageDigest(data: string) {
	return new PiImageDigest(createHash("sha256").update(data).digest("hex"));
}

function imageLocation(stack: ParsedElementInfo["stack"], disk: boolean) {
	const frame = piRecord(stack[1]?.value);
	const owner = stack.at(-1);
	if (owner?.key !== "content") return false;
	const role = piRecord(owner.value)?.role;
	const message = role === "toolResult" || role === "user";
	if (disk)
		return (
			stack.length === 3 &&
			((frame?.type === "message" && stack[1]?.key === "message" && message) ||
				(frame?.type === "context_edit" && stack[1]?.key === "replacement"))
		);
	switch (frame?.type) {
		case "tool_execution_end":
			return stack.length === 3 && stack[1]?.key === "result";
		case "message_start":
		case "message_end":
			return message && stack.length === 3 && stack[1]?.key === "message";
		case "turn_end":
		case "agent_end":
			return (
				message &&
				stack.length === 4 &&
				typeof stack[2]?.key === "number" &&
				stack[1]?.key ===
					(frame.type === "turn_end" ? "toolResults" : "messages")
			);
		case "response":
			return (
				message &&
				stack.length === 5 &&
				frame.command === "get_messages" &&
				stack[1]?.key === "data" &&
				stack[2]?.key === "messages" &&
				typeof stack[3]?.key === "number"
			);
		default:
			return false;
	}
}

/** Parse one Pi JSONL record at a time. A completed native image frees its own
 * allowance immediately; the frame retains at most 1 MiB of other fields. */
export function piJsonLines(
	onRecord: (frame: PiFrame) => void,
	options: {
		disk?: boolean;
		legacyCount?: number;
	} = {},
) {
	let decoder: JSONParser | undefined;
	let result: PiFrame | undefined;
	let bytes = 0;
	const legacyCount = options.legacyCount;
	let legacy: ReturnType<typeof createHash> | undefined;
	let legacyMessageBytes = 0;
	const start = () => {
		const parser = new JSONParser({ stringBufferSize: 65_536 });
		parser.onValue = (info) => {
			const { key, stack, value } = info;
			if (key === undefined) {
				result = piRecord(value);
				if (
					legacyCount !== undefined &&
					result?.type === "response" &&
					result.command === "get_messages"
				) {
					const data = piRecord(result.data);
					if (data && legacy)
						legacyDigests.set(data, legacy.update("]").digest("hex"));
				}
				return;
			}
			const index = stack.length === 3 ? historyIndex(stack, key) : undefined;
			if (
				legacy &&
				index !== undefined &&
				legacyCount !== undefined &&
				index < legacyCount
			) {
				// Old checkpoints hashed JSON.stringify(messages). Recompute only this
				// prefix, one original message at a time, before projecting its images.
				if (index) legacy.update(",");
				legacy.update(JSON.stringify(value));
				const message = piRecord(value);
				if (
					(message?.role === "user" || message?.role === "toolResult") &&
					Array.isArray(message.content)
				) {
					for (const part of message.content) {
						if (part?.type === "image" && typeof part.data === "string")
							part.data = imageDigest(part.data);
					}
				}
				legacyMessageBytes = 0;
				return;
			}
			if (
				typeof key !== "number" ||
				!imageLocation(stack, options.disk === true)
			)
				return;
			const part = piRecord(value);
			if (part?.type !== "image") return;
			if (
				typeof part.data !== "string" ||
				typeof part.mimeType !== "string" ||
				!piImageMediaTypes.has(part.mimeType) ||
				part.data.length > imageBytes ||
				part.data.length % 4 !== 0 ||
				!/^[A-Za-z0-9+/]*={0,2}$/.test(part.data)
			)
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			bytes -= part.data.length;
			const messageIndex =
				stack.length === 5 ? historyIndex(stack, stack[3]?.key) : undefined;
			if (
				legacyCount !== undefined &&
				messageIndex !== undefined &&
				messageIndex < legacyCount
			) {
				legacyMessageBytes += part.data.length;
				// A message which produced an old checkpoint fit its old RPC frame.
				if (legacyMessageBytes > 33_554_432 + imageBytes)
					throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			} else part.data = imageDigest(part.data);
		};
		legacy =
			legacyCount === undefined ? undefined : createHash("sha256").update("[");
		return parser;
	};
	function finish() {
		if (!decoder && options.disk) return;
		if (!decoder?.isEnded) decoder?.end();
		if (!result || typeof result.type !== "string" || bytes > metadataBytes)
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		const frame = result;
		decoder = undefined;
		result = undefined;
		bytes = 0;
		onRecord(frame);
	}
	return {
		write(chunk: Buffer) {
			let offset = 0;
			while (offset < chunk.length) {
				const newline = chunk.indexOf(10, offset);
				const end = Math.min(
					newline < 0 ? chunk.length : newline,
					offset + 65_536,
				);
				if (end > offset) {
					bytes += end - offset;
					decoder ??= start();
					decoder.write(chunk.subarray(offset, end));
					if (bytes > metadataBytes + imageBytes)
						throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
				}
				if (newline === end) {
					finish();
					offset = end + 1;
				} else offset = end;
			}
		},
		end() {
			if (decoder) finish();
		},
	};
}
