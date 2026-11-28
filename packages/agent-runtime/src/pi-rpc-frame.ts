export type PiFrame = Record<string, unknown>;

export function piRecord(value: unknown): PiFrame | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as PiFrame)
		: undefined;
}

const metadataBytes = 1_048_576;
// The pinned Anthropic models allow 32 MiB requests and 4.5 MiB of encoded
// data per image. Pi can return an additional tool result before its next send.
const imageBytes = 4_718_592;
export const piRpcMaxFrameBytes = 33_554_432 + imageBytes + metadataBytes;
export const piImageMediaTypes = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);

function contentImageBytes(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const block of content) {
		const part = piRecord(block);
		if (
			part?.type === "image" &&
			typeof part.mimeType === "string" &&
			piImageMediaTypes.has(part.mimeType) &&
			typeof part.data === "string" &&
			part.data.length <= imageBytes &&
			part.data.length % 4 === 0 &&
			/^[A-Za-z0-9+/]*={0,2}$/.test(part.data)
		)
			total += part.data.length;
	}
	return total;
}

function messageImageBytes(value: unknown): number {
	const message = piRecord(value);
	return message?.role === "toolResult" || message?.role === "user"
		? contentImageBytes(message.content)
		: 0;
}

function messagesImageBytes(value: unknown): number {
	return Array.isArray(value)
		? value.reduce((total, message) => total + messageImageBytes(message), 0)
		: 0;
}

/** Keep the existing metadata limit. Pi repeats the native image in the tool
 * result, message, turn, agent_end and get_messages history response. */
function frameImageBytes(frame: PiFrame): number {
	switch (frame.type) {
		case "tool_execution_end":
			return contentImageBytes(piRecord(frame.result)?.content);
		case "message_start":
		case "message_end":
			return messageImageBytes(frame.message);
		case "turn_end":
			return messagesImageBytes(frame.toolResults);
		case "agent_end":
			return messagesImageBytes(frame.messages);
		case "response":
			return frame.command === "get_messages"
				? messagesImageBytes(piRecord(frame.data)?.messages)
				: 0;
		default:
			return 0;
	}
}

export function parsePiRpcFrame(line: Buffer): PiFrame {
	const frame = piRecord(JSON.parse(line.toString("utf8")));
	if (
		!frame ||
		typeof frame.type !== "string" ||
		(line.length > metadataBytes &&
			line.length - frameImageBytes(frame) > metadataBytes)
	)
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	return frame;
}
