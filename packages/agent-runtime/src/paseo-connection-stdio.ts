import type { Duplex } from "node:stream";
import {
	CallToolRequestSchema,
	CancelledNotificationSchema,
	InitializedNotificationSchema,
	InitializeRequestSchema,
	JSONRPCNotificationSchema,
	JSONRPCRequestSchema,
	ListToolsRequestSchema,
	ListToolsResultSchema,
	SUPPORTED_PROTOCOL_VERSIONS,
	type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const maximumFrameBytes = 65_536;
const maximumRequests = 128;
const maximumTools = 32;
const handshakeTimeout = 10_000;
const frameTimeout = 5_000;
const callTimeout = 45_000;
const rpcIdSchema = z.union([
	z.string().min(1).max(128),
	z.int().nonnegative(),
]);
const callParamsSchema = CallToolRequestSchema.shape.params
	.pick({ name: true, arguments: true, _meta: true })
	.strict();
const toolResultSchema = z.strictObject({
	content: z.array(
		z.strictObject({ type: z.literal("text"), text: z.string() }),
	),
	isError: z.boolean(),
});

export type PaseoConnectionToolCall = {
	rpcId: z.infer<typeof rpcIdSchema>;
	name: string;
	arguments: Record<string, unknown>;
	metadata?: Record<string, unknown>;
};

type ConnectionStdio = {
	signal: AbortSignal;
	tools: readonly Tool[];
	onClosed?(): void;
	call(
		request: PaseoConnectionToolCall,
		signal: AbortSignal,
	): Promise<z.infer<typeof toolResultSchema>>;
};

function unavailable(): never {
	throw new Error("RUNTIME_PASEO_CONNECTION_STDIO_UNAVAILABLE");
}

/** Serve MCP on one stream already admitted by the Host's protected launch.
 * The tool callback must bind the frame to the original execution and await
 * confirmation before returning a response. Start serving synchronously so
 * launcher admission does not wait for protocol traffic.
 */
export function servePaseoConnectionStdio(
	stream: Duplex,
	options: ConnectionStdio,
) {
	const closed = Promise.withResolvers<void>();
	const drained = Promise.withResolvers<void>();
	const active = new AbortController();
	const seen = new Set<string | number>();
	const answeredTools = new Set<string | number>();
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const frame = Buffer.alloc(maximumFrameBytes);
	let length = 0;
	let state: "initialize" | "initialized" | "ready" = "initialize";
	let pendingCall: Promise<void> | undefined;
	let frameTimer: ReturnType<typeof setTimeout> | undefined;
	let operationTimer: ReturnType<typeof setTimeout> | undefined;

	function close() {
		if (active.signal.aborted) return;
		active.abort();
		options.onClosed?.();
		clearTimeout(operationTimer);
		clearTimeout(frameTimer);
		options.signal.removeEventListener("abort", close);
		stream.destroy();
		closed.resolve();
		if (pendingCall) void pendingCall.then(() => drained.resolve());
		else drained.resolve();
	}

	function respond(id: string | number, result: unknown) {
		if (active.signal.aborted || stream.destroyed) unavailable();
		const payload = `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;
		const size = Buffer.byteLength(payload);
		if (
			size > maximumFrameBytes ||
			stream.writableLength + size > 2 * maximumFrameBytes
		)
			unavailable();
		stream.write(payload);
	}

	function receive(value: unknown) {
		const request = JSONRPCRequestSchema.safeParse(value);
		if (!request.success) {
			const notification = JSONRPCNotificationSchema.parse(value);
			if (state === "initialized") {
				InitializedNotificationSchema.parse(notification);
				state = "ready";
				clearTimeout(operationTimer);
				return;
			}
			if (state === "ready") {
				// OpenCode can cancel its already answered request while discarding the
				// native handle. It must not erase the confirmed original result.
				const { params } = CancelledNotificationSchema.parse(notification);
				if (
					params.requestId !== undefined &&
					answeredTools.delete(params.requestId)
				)
					return;
			}
			unavailable();
		}
		const id = rpcIdSchema.parse(request.data.id);
		if (pendingCall || seen.has(id) || seen.size >= maximumRequests)
			unavailable();
		seen.add(id);
		if (state === "initialize") {
			const { params } = InitializeRequestSchema.parse(request.data);
			if (
				params.protocolVersion === "2024-10-07" ||
				!SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion)
			)
				unavailable();
			state = "initialized";
			respond(id, {
				protocolVersion: params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "agent-infra-connection", version: "1" },
			});
			return;
		}
		if (state !== "ready") unavailable();
		if (request.data.method === "tools/list") {
			const list = ListToolsRequestSchema.parse(request.data);
			if (list.params?.cursor !== undefined) unavailable();
			respond(id, catalog);
			return;
		}
		if (request.data.method !== "tools/call") unavailable();
		const params = callParamsSchema.parse(request.data.params);
		if (!names.has(params.name)) unavailable();
		const call = {
			rpcId: id,
			name: params.name,
			arguments: params.arguments ?? {},
			...(params._meta && { metadata: params._meta }),
		};
		operationTimer = setTimeout(close, callTimeout);
		pendingCall = Promise.resolve()
			.then(() => {
				active.signal.throwIfAborted();
				return options.call(call, active.signal);
			})
			.then((result) => {
				respond(id, toolResultSchema.parse(result));
				answeredTools.add(id);
				clearTimeout(operationTimer);
				pendingCall = undefined;
			})
			.catch(close);
	}

	function read(chunk: Buffer) {
		try {
			if (!Buffer.isBuffer(chunk)) unavailable();
			for (let start = 0; start < chunk.length; ) {
				if (active.signal.aborted) return;
				const newline = chunk.indexOf(0x0a, start);
				const end = newline < 0 ? chunk.length : newline;
				if (length + end - start >= frame.length) unavailable();
				chunk.copy(frame, length, start, end);
				length += end - start;
				if (newline < 0) {
					frameTimer ??= setTimeout(close, frameTimeout);
					return;
				}
				clearTimeout(frameTimer);
				frameTimer = undefined;
				const message: unknown = JSON.parse(
					decoder.decode(frame.subarray(0, length)),
				);
				length = 0;
				receive(message);
				start = end + 1;
			}
		} catch {
			close();
		}
	}

	const catalog = ListToolsResultSchema.parse({
		tools: options.tools.map(({ name, description, inputSchema }) => ({
			name,
			description,
			inputSchema,
		})),
	});
	const names = new Set(catalog.tools.map((tool) => tool.name));
	if (
		names.size !== catalog.tools.length ||
		names.size === 0 ||
		names.size > maximumTools ||
		Buffer.byteLength(JSON.stringify(catalog)) >= maximumFrameBytes
	)
		unavailable();
	stream.on("error", close);
	stream.once("close", close);
	stream.once("end", close);
	stream.once("finish", close);
	options.signal.addEventListener("abort", close, { once: true });
	if (options.signal.aborted || stream.destroyed) close();
	else {
		operationTimer = setTimeout(close, handshakeTimeout);
		stream.on("data", read);
	}
	return {
		closed: closed.promise,
		// Settlement includes in-flight journal writes. It never reinstates admission.
		drained: drained.promise,
	};
}
