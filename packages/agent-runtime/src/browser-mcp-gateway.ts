import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { BrowserCapabilityAvailableV1 } from "@agent-infra/contracts/runtime";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type {
	CallToolResult,
	ListToolsResult,
	Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
	CallToolRequestSchema,
	isInitializeRequest,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
	type CodexBrowserToolDescriptorV1,
	createCodexBrowserToolDescriptorsV1,
} from "./codex-browser-tools.js";
import type {
	RuntimeBrowserExecutionContextV1,
	RuntimeBrowserToolExecutionRequestV1,
	RuntimeBrowserToolExecutionResultV1,
} from "./driver.js";

const maximumBodyBytes = 1_048_576;
const maximumContentBytes = 16_384;
const maximumContentItems = 64;
// A client that exits without sending DELETE holds a slot until this execution finishes.
const maximumSessionsPerExecution = 8;

export interface BrowserMcpGatewayInputV1 {
	readonly capability: BrowserCapabilityAvailableV1;
	readonly context: RuntimeBrowserExecutionContextV1;
	readonly executionId: string;
	/** Only the Pi report workflow registers a workspace writer on this execution's listener. */
	readonly writeReport?: (
		args: Record<string, unknown>,
		signal: AbortSignal,
	) => Promise<string>;
}

export interface BrowserMcpGatewayV1 {
	readonly server: {
		readonly type: "http";
		readonly name: string;
		readonly url: string;
		readonly headers: [{ name: "Authorization"; value: string }];
	};
	close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function authorized(request: IncomingMessage, token: string) {
	const value = request.headers.authorization;
	if (!value?.startsWith("Bearer ")) return false;
	const supplied = Buffer.from(value.slice("Bearer ".length), "utf8");
	const expected = Buffer.from(token, "utf8");
	return (
		supplied.length === expected.length && timingSafeEqual(supplied, expected)
	);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.byteLength;
		if (size > maximumBodyBytes)
			throw new Error("BROWSER_MCP_REQUEST_TOO_LARGE");
		chunks.push(bytes);
	}
	if (!chunks.length) return undefined;
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function mcpTool(descriptor: CodexBrowserToolDescriptorV1): Tool {
	return {
		name: descriptor.name,
		description: descriptor.description,
		inputSchema: descriptor.inputSchema as Tool["inputSchema"],
	};
}

function pageRevision(
	descriptor: CodexBrowserToolDescriptorV1,
	input: Record<string, unknown>,
): number {
	if (descriptor.operation === "navigate") return 1;
	const revision = input.pageRevision;
	if (!Number.isSafeInteger(revision) || (revision as number) < 1)
		throw new Error("BROWSER_PAGE_REFERENCE_INVALID");
	return revision as number;
}

function boundedContentItems(
	items: RuntimeBrowserToolExecutionResultV1["contentItems"],
) {
	const content: { type: "text"; text: string }[] = [];
	let remainingBytes = maximumContentBytes;
	for (const item of items) {
		if (remainingBytes === 0 || content.length >= maximumContentItems) break;
		if (item.type !== "inputText") continue;
		let text = "";
		for (const character of item.text) {
			const bytes = Buffer.byteLength(character, "utf8");
			if (bytes > remainingBytes) {
				remainingBytes = 0;
				break;
			}
			text += character;
			remainingBytes -= bytes;
		}
		if (text.length > 0) content.push({ type: "text", text });
	}
	return content;
}

function content(result: RuntimeBrowserToolExecutionResultV1): CallToolResult {
	const completed = result.phase === "completed" && result.success;
	return {
		content: completed
			? boundedContentItems(result.contentItems)
			: [
					{
						type: "text",
						text:
							result.phase === "unknown"
								? "BROWSER_EXECUTION_UNKNOWN"
								: "BROWSER_EXECUTION_FAILED",
					},
				],
		isError: !completed,
	};
}

function invalidResult(): CallToolResult {
	return {
		content: [{ type: "text", text: "BROWSER_EXECUTION_UNKNOWN" }],
		isError: true,
	};
}

/** Execute one MCP Browser call across the cancellation boundary. */
export async function executeBrowserMcpToolV1(input: {
	readonly request: RuntimeBrowserToolExecutionRequestV1;
	readonly signal: AbortSignal;
	readonly executeTool: NonNullable<
		RuntimeBrowserExecutionContextV1["executeTool"]
	>;
}): Promise<CallToolResult> {
	try {
		input.signal.throwIfAborted();
		const result = await input.executeTool(input.request, input.signal);
		input.signal.throwIfAborted();
		const bindingMatches = Object.entries(input.request.binding).every(
			([key, value]) => Reflect.get(result.binding, key) === value,
		);
		return result.actionId === input.request.actionId &&
			result.operationRef === input.request.operationRef &&
			result.attemptRef === input.request.attemptRef &&
			bindingMatches
			? content(result)
			: invalidResult();
	} catch {
		return invalidResult();
	}
}

/**
 * Serve the verified Browser descriptors over the only MCP transport supported
 * by the pinned OpenCode ACP peer. The listener is request-local and owns no
 * durable operation, scheduler or acknowledgement state.
 */
export async function createBrowserMcpGatewayV1(
	input: BrowserMcpGatewayInputV1,
): Promise<BrowserMcpGatewayV1> {
	if (
		input.capability.status !== "available" ||
		typeof input.context.executeTool !== "function" ||
		!input.executionId
	)
		throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	const executeTool = input.context.executeTool;
	if (!executeTool) throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	const descriptors = createCodexBrowserToolDescriptorsV1(input.capability);
	if (!descriptors.length) throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	const tools = descriptors.map(mcpTool);
	if (input.writeReport)
		tools.push({
			name: "write_report",
			description:
				"Create a new UTF-8 report in this conversation's workspace. Use a simple unique .txt filename and link it in the final answer using sandbox:filename.txt.",
			inputSchema: {
				type: "object",
				required: ["path", "content"],
				additionalProperties: false,
				properties: {
					path: {
						type: "string",
						pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\\.txt$",
					},
					content: { type: "string", maxLength: 65536 },
				},
			},
		});
	const descriptorMap = new Map(
		descriptors.map((descriptor) => [descriptor.name, descriptor]),
	);
	const token = randomBytes(32).toString("base64url");
	// Paseo starts independent Pi clients for its model catalog and its conversation.
	// Each connection keeps its own MCP request IDs and cancellation state.
	const sessions = new Map<string, StreamableHTTPServerTransport>();
	let closed = false;
	async function openSession() {
		const id = randomUUID();
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => id,
		});
		const mcp = new Server(
			{ name: "agent-infra-browser", version: "1" },
			{ capabilities: { tools: {} } },
		);
		mcp.setRequestHandler(
			ListToolsRequestSchema,
			() =>
				({
					tools,
				}) satisfies ListToolsResult,
		);
		mcp.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
			const name = request.params.name;
			const descriptor = descriptorMap.get(
				name as CodexBrowserToolDescriptorV1["name"],
			);
			const args = request.params.arguments;
			if (!isRecord(args)) return invalidResult();
			try {
				if (name === "write_report" && input.writeReport) {
					const path = await input.writeReport(args, extra.signal);
					return { content: [{ type: "text", text: path }] };
				}
				if (!descriptor) return invalidResult();
				const revision =
					descriptor.operation === "handoff"
						? input.context.handoff?.currentPage?.()?.pageRevision
						: pageRevision(descriptor, args);
				if (!revision) return invalidResult();
				const toolRequest = {
					tool: name,
					arguments: args,
					actionId: randomUUID(),
					operationRef: randomUUID(),
					attemptRef: randomUUID(),
					binding: {
						...input.context.binding,
						executionId: input.executionId,
						capabilityVersion: input.context.capabilityVersion,
						pageRevision: revision,
					},
				};
				return await executeBrowserMcpToolV1({
					request: toolRequest,
					signal: extra.signal,
					executeTool,
				});
			} catch {
				return invalidResult();
			}
		});
		mcp.onclose = () => {
			sessions.delete(id);
		};
		sessions.set(id, transport);
		try {
			await mcp.connect(transport);
		} catch (error) {
			sessions.delete(id);
			throw error;
		}
		return transport;
	}
	const server = createServer(async (request, response) => {
		if (request.url !== "/mcp") {
			response.writeHead(404).end();
			return;
		}
		if (!authorized(request, token)) {
			response.writeHead(401).end();
			return;
		}
		try {
			const body =
				request.method === "POST" ? await readJsonBody(request) : undefined;
			if (closed) {
				response.writeHead(503).end();
				return;
			}
			const id = request.headers["mcp-session-id"];
			if (id === undefined && isInitializeRequest(body)) {
				if (sessions.size >= maximumSessionsPerExecution) {
					response.writeHead(429).end();
					return;
				}
				const transport = await openSession();
				try {
					await transport.handleRequest(request, response, body);
				} finally {
					// An invalid initialization never hands a session ID to its client.
					if (!transport.sessionId) await transport.close();
				}
				return;
			}
			const transport = typeof id === "string" ? sessions.get(id) : undefined;
			if (!transport) {
				const missing = id === undefined;
				response
					.writeHead(missing ? 400 : 404, {
						"content-type": "application/json",
					})
					.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: null,
							error: {
								code: missing ? -32000 : -32001,
								message: missing
									? "A session ID is required"
									: "Session not found",
							},
						}),
					);
				return;
			}
			await transport.handleRequest(request, response, body);
		} catch {
			if (!response.headersSent) response.writeHead(400).end();
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	}
	return {
		server: {
			type: "http",
			name: "agent-infra-browser",
			url: `http://127.0.0.1:${address.port}/mcp`,
			headers: [{ name: "Authorization", value: `Bearer ${token}` }],
		},
		async close() {
			if (closed) return;
			closed = true;
			const closing = new Promise<void>((resolve) =>
				server.close(() => resolve()),
			);
			await Promise.allSettled(
				[...sessions.values()].map((peer) => peer.close()),
			);
			await closing;
		},
	};
}
