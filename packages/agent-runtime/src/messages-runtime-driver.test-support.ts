import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { vi } from "vitest";
import { ClaudeRuntimeDriver } from "./claude-runtime-driver.js";
import type {
	RuntimeDriverCommand,
	RuntimeExternalActionAuthorization,
	RuntimeExternalActionAuthorizationResult,
} from "./driver.js";
import { openOpenCodeRuntime } from "./opencode-bootstrap.js";
import { openPiRuntime } from "./pi-bootstrap.js";

export async function openMessagesRuntimeDriverConformanceFixture(
	path: string,
	loseFirstResult = false,
	runtime: "claude" | "opencode" | "pi" = "claude",
	authorizeModelAction?: (
		action: RuntimeExternalActionAuthorization,
	) => Promise<RuntimeExternalActionAuthorizationResult | undefined>,
	primaryModel = "claude-opus-5",
) {
	let loseResult = loseFirstResult;
	const pendingTools: { name: string; input: Record<string, unknown> }[] = [];
	let textInputTokens = 10;
	let piSummary: string | undefined;
	const requests: Record<string, unknown>[] = [];
	let calls = 0;
	const selections: {
		schemaVersion: 1;
		modelOptionId: string;
		reasoningLevel: string;
	}[] = [];
	const responses = new Set<ServerResponse>();
	const servers = ["primary", "alternate"].map((id) =>
		createServer((request, response) => {
			let body = "";
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				const value = JSON.parse(body);
				requests.push(value);
				if (
					request.headers.authorization !==
						`Bearer synthetic-${id}-credential` ||
					value.model !==
						(id === "primary" ? primaryModel : "claude-sonnet-4-6")
				) {
					response.writeHead(403).end();
					return;
				}
				calls++;
				const tool = value.tools?.length ? pendingTools.shift() : undefined;
				selections.push({
					schemaVersion: 1,
					modelOptionId:
						value.model === primaryModel
							? "model-option-primary"
							: "model-option-alternate",
					reasoningLevel: value.output_config.effort,
				});
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					encode({
						type: "message_start",
						message: {
							id: `msg_${calls}`,
							type: "message",
							role: "assistant",
							model: value.model,
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: {
								input_tokens: tool ? 10 : textInputTokens,
								output_tokens: 0,
							},
						},
					}),
				);
				if (tool) {
					for (const event of [
						{
							type: "content_block_start",
							index: 0,
							content_block: {
								type: "tool_use",
								id: `tool_${calls}`,
								name: tool.name,
								input: {},
							},
						},
						{
							type: "content_block_delta",
							index: 0,
							delta: {
								type: "input_json_delta",
								partial_json: JSON.stringify(tool.input),
							},
						},
						{ type: "content_block_stop", index: 0 },
						{
							type: "message_delta",
							delta: { stop_reason: "tool_use", stop_sequence: null },
							usage: { output_tokens: 2 },
						},
						{ type: "message_stop" },
					])
						response.write(encode(event));
					response.end();
					return;
				}
				if (piSummary !== undefined && !value.tools?.length) {
					finishText(piSummary, "end_turn", [response]);
					return;
				}
				responses.add(response);
				response.on("close", () => responses.delete(response));
			});
		}),
	);
	await Promise.all(
		servers.map(
			(server) =>
				new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
		),
	);
	const ports = servers.map((server) => {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error();
		return address.port;
	});
	const options = {
		path,
		...(authorizeModelAction ? { authorizeModelAction } : {}),
		configVersion: "conformance-1",
		defaultModelOptionId: "model-option-primary",
		defaultReasoningLevel: "high",
		modelOptions: ["primary", "alternate"].map((id, index) => ({
			modelOptionId: `model-option-${id}`,
			model: id === "primary" ? primaryModel : "claude-sonnet-4-6",
			reasoningLevels: ["low", "high"],
			endpoint: `http://127.0.0.1:${ports[index]}`,
			...(authorizeModelAction
				? {}
				: { credential: `synthetic-${id}-credential` }),
			authentication: "bearer" as const,
		})),
	};
	const open = () =>
		runtime === "claude"
			? ClaudeRuntimeDriver.open(options)
			: runtime === "pi"
				? openPiRuntime(options)
				: openOpenCodeRuntime({
						...options,
						executable:
							process.env.OPENCODE_EXECUTABLE ?? "/opt/opencode/opencode",
					});
	let raw = await open();
	const commands: { command: RuntimeDriverCommand; ref: string }[] = [];
	function decorate() {
		const execute = raw.execute.bind(raw);
		raw.execute = async (command: RuntimeDriverCommand) => {
			const previousCalls = calls;
			const record = await execute(command);
			if (
				record.result.outcome === "accepted" &&
				command.kind === "submit-turn" &&
				!commands.some(
					(entry) => entry.command.operationId === command.operationId,
				)
			) {
				commands.push({ command, ref: record.nativeSessionRef });
				await vi.waitFor(
					() => {
						if (calls <= previousCalls)
							throw new Error("Waiting for native model request");
					},
					{ timeout: 10_000 },
				);
				if (loseResult) {
					loseResult = false;
					await forgetResult(command.operationId);
					throw new Error("Synthetic lost acceptance response");
				}
			}
			return record;
		};
	}
	async function forgetResult(operationId: string) {
		// Simulate loss of the durable acceptance acknowledgement at the filesystem boundary.
		await raw.close();
		for (const directory of await readdir(path, { withFileTypes: true })) {
			if (!directory.isDirectory()) continue;
			const file = join(path, directory.name, "state.json");
			const state = JSON.parse(await readFile(file, "utf8"));
			for (const operation of state.operations)
				if (operation.record?.operationId === operationId)
					delete operation.record;
			await writeFile(file, JSON.stringify(state), { mode: 0o600 });
		}
	}
	decorate();
	let closed = false;
	function finishText(
		text: string,
		reason: "end_turn" | "max_tokens",
		pending: Iterable<ServerResponse> = responses,
	) {
		for (const response of pending) {
			for (const event of [
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				},
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text },
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: reason, stop_sequence: null },
					usage: { output_tokens: 2 },
				},
				{ type: "message_stop" },
			])
				response.write(encode(event));
			responses.delete(response);
			response.end();
		}
	}
	const fixture = {
		nextTool(name: string, input: Record<string, unknown>) {
			pendingTools.push({ name, input });
		},
		enablePiSummary(text: string, reportedInputTokens: number) {
			piSummary = text;
			textInputTokens = reportedInputTokens;
		},
		async finishNextText(
			text: string,
			reason: "end_turn" | "max_tokens" = "end_turn",
		) {
			await vi.waitFor(
				() => {
					if (!responses.size)
						throw new Error("Waiting for next native model request");
				},
				{ timeout: 10_000 },
			);
			finishText(text, reason);
		},
		modelRequests: () => structuredClone(requests),
		get driver() {
			return raw;
		},
		recoveryStatus: "unknown" as const,
		emitRunningEvent: async () => {},
		submitWithPreStartEvent: async <T>(submit: () => Promise<T>) => submit(),
		completeStopAsCancelled: () => {},
		async completeStopAsCompleted() {
			finishText("synthetic completion", "end_turn");
			await vi.waitFor(
				async () => {
					for (const { command, ref } of commands)
						if ((await raw.getStatus(ref, command.executionId)) !== "completed")
							throw new Error("Waiting for completion");
				},
				{ timeout: 10_000 },
			);
		},
		createdTurnCount: async () => calls,
		turnSelections: () => structuredClone(selections),
		rejectNextSelectedTurn: () => {},
		async restart() {
			await raw.close();
			raw = await open();
			decorate();
			return fixture;
		},
		makeOperationUnknown: forgetResult,
		delegatedToolWasDeniedAndRedacted: async () => false,
		async close() {
			if (closed) return;
			closed = true;
			await raw.close();
			await Promise.all(
				servers.map(async (server) => {
					server.closeAllConnections();
					await new Promise<void>((resolve) => server.close(() => resolve()));
				}),
			);
		},
	};
	return fixture;
}

function encode(value: unknown) {
	return `data: ${JSON.stringify(value)}\n\n`;
}
