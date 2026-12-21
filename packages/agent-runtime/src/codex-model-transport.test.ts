import dns from "node:dns";
import { once } from "node:events";
import {
	createServer,
	request as httpRequest,
	IncomingMessage,
	Server,
	ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import {
	gunzipSync,
	gzipSync,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeTlsFixture } from "../../../tests/runtime-tls-fixture.js";

import {
	type CodexModelRequestOutcome,
	type CodexModelTransportObserver,
	type CodexModelTurnAdmission,
	CodexModelTurnBindingMismatch,
	type CodexNativeTurn,
	openCodexModelTransport as openProductionModelTransport,
} from "./codex-model-transport.js";

// Existing protocol cases use one explicitly bound synthetic native process.
// Cross-process cases below call the production factory directly.
const testConversationKey = "a".repeat(64);
const testObserver: CodexModelTransportObserver = {
	beforeRequest: async () => ({
		started: async () => {},
		finish: async () => {},
	}),
};
async function openCodexModelTransport(
	input: Parameters<typeof openProductionModelTransport>[0],
	observer: CodexModelTransportObserver = testObserver,
	options?: Parameters<typeof openProductionModelTransport>[2],
) {
	const value = await openProductionModelTransport(input, observer, options);
	const modelAccess = value.modelAccessFor(testConversationKey);
	value.bindThread(testConversationKey, "thread-synthetic");
	return {
		...value,
		modelAccess,
		beginTurnAdmission: (
			deadline: number,
			model: string,
			threadId: string,
			reasoning: string,
		) => {
			value.bindThread(testConversationKey, threadId);
			return value.beginTurnAdmission(
				deadline,
				model,
				threadId,
				reasoning,
				testConversationKey,
			);
		},
		recognizeTurn: (
			admission: CodexModelTurnAdmission,
			turn: CodexNativeTurn,
		) =>
			value.recognizeTurn(admission, {
				...turn,
				conversationKey: testConversationKey,
			}),
		registerTurn: (admission: CodexModelTurnAdmission, turn: CodexNativeTurn) =>
			value.registerTurn(admission, {
				...turn,
				conversationKey: testConversationKey,
			}),
		revokeTurn: (turn: CodexNativeTurn) =>
			value.revokeTurn({ ...turn, conversationKey: testConversationKey }),
		drainTurn: (turn: CodexNativeTurn) =>
			value.drainTurn({ ...turn, conversationKey: testConversationKey }),
		cancelTurn: (turn: CodexNativeTurn) =>
			value.cancelTurn({ ...turn, conversationKey: testConversationKey }),
	};
}

const credential = "synthetic-model-credential";
const sensitiveMarker = "synthetic-sensitive-model-failure";
const selectedInternalModel = "option_a/synthetic-selected";
const defaultNativeTurn = {
	threadId: "thread-synthetic",
	turnId: "turn-synthetic",
} as const;
const close: (() => Promise<void>)[] = [];

describe("official lane transport", () => {
	// #3201：官方 lane 放行 Session Sandbox 内执行的原生工具（function / custom），
	// 只拒绝由模型供应商托管的工具调用。
	const nativeToolItems = [
		{
			type: "function_call",
			id: "native-item",
			name: "exec_command",
			call_id: "native-call",
			arguments: '{"cmd":"ls"}',
		},
		{
			type: "custom_tool_call",
			id: "native-item",
			name: "apply_patch",
			call_id: "native-call",
			input: "*** Begin Patch",
		},
	];
	it.each(nativeToolItems)(
		"delivers the native $type $name to native",
		async (item) => {
			const target = await listen(
				createServer((_request, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(
						event({ type: "response.output_item.added", item }) +
							event(
								item.type === "function_call"
									? {
											type: "response.function_call_arguments.delta",
											item_id: "native-item",
											delta: "{}",
										}
									: {
											type: "response.custom_tool_call_input.delta",
											item_id: "native-item",
											delta: "*** Begin Patch",
										},
							) +
							event({ type: "response.output_item.done", item }) +
							event({
								type: "response.completed",
								response: {
									id: "native-response",
									status: "completed",
									output: [item],
								},
							}),
					);
				}),
			);
			const value = await transport(target, true, {
				...testObserver,
				officialLane: true,
			});
			const response = await request(value.modelAccess);
			expect(response.status).toBe(200);
			const body = await response.text();
			expect(body).toContain("native-call");
			expect(body).toContain(item.name);
		},
	);

	it.each([
		"response.output_item.added",
		"response.output_item.done",
		"response.completed",
	])(
		"blocks native tool execution for the text-only SDK trial in %s",
		async (type) => {
			const item = nativeToolItems[0];
			let requestedChoice: unknown;
			const target = await listen(
				createServer(async (req, res) => {
					let body = "";
					for await (const chunk of req) body += chunk;
					requestedChoice = JSON.parse(body).tool_choice;
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(
						type === "response.completed"
							? event({
									type,
									response: {
										id: "synthetic",
										status: "completed",
										output: [item],
									},
								})
							: event({ type, item }) + completedEvent(),
					);
				}),
			);
			const value = await transport(target, true, {
				...testObserver,
				officialLane: "text-only",
			});
			const response = await request(value.modelAccess);
			expect(response.status).toBe(502);
			expect(await response.text()).not.toContain("exec_command");
			expect(requestedChoice).toBe("none");
		},
	);

	it("streams text before a later tool frame closes the text-only SDK response", async () => {
		const release = Promise.withResolvers<void>();
		const target = await listen(
			createServer(async (_req, res) => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(
					event({ type: "response.output_text.delta", delta: "Visible!" }),
				);
				await release.promise;
				res.end(
					event({
						type: "response.output_item.added",
						item: nativeToolItems[0],
					}) + completedEvent(),
				);
			}),
		);
		const value = await transport(target, true, {
			...testObserver,
			officialLane: "text-only",
		});
		try {
			const response = await request(value.modelAccess);
			expect(response.status).toBe(200);
			const reader = response.body?.getReader();
			if (!reader) throw new Error("Missing SSE body");
			const decoder = new TextDecoder();
			expect(decoder.decode((await reader.read()).value)).toContain(
				'"delta":"Visible!"',
			);
			release.resolve();
			let tail = "";
			for (;;) {
				const next = await reader.read();
				if (next.done) break;
				tail += decoder.decode(next.value);
			}
			expect(tail).toContain('"type":"error"');
			expect(tail).not.toMatch(/exec_command|response\.completed/);
		} finally {
			release.resolve();
		}
	});

	const hostedToolItems = [
		{ type: "tool_search_call", execution: "client", arguments: {} },
		{ type: "web_search_call", action: { type: "search", query: "synthetic" } },
		{ type: "image_generation_call", status: "completed", result: "synthetic" },
	];
	it.each(
		hostedToolItems.flatMap((item) =>
			[
				"response.output_item.added",
				"response.output_item.done",
				"response.completed",
			].map((type) => ({ type, item })),
		),
	)(
		"rejects hosted $item.type in $type before native delivery",
		async ({ type, item }) => {
			const target = await listen(
				createServer((_request, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(
						event(
							type === "response.completed"
								? {
										type,
										response: {
											id: "synthetic-response",
											status: "completed",
											output: [item],
										},
									}
								: { type, item },
						) + (type === "response.completed" ? "" : completedEvent()),
					);
				}),
			);
			const value = await transport(target, true, {
				...testObserver,
				officialLane: true,
			});
			const response = await request(value.modelAccess);
			expect(response.status).toBe(502);
			expect(await response.text()).toBe(
				'{"error":{"message":"Model request failed"}}',
			);
		},
	);

	it.each([
		"response.function_call_arguments.delta",
		"response.function_call_arguments.done",
		"response.custom_tool_call_input.delta",
		"response.custom_tool_call_input.done",
	])("accepts native tool input %s", async (type) => {
		const target = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type, delta: "synthetic-tool-input", item_id: "native" }) +
						completedEvent(),
				);
			}),
		);
		const value = await transport(target, true, {
			...testObserver,
			officialLane: true,
		});
		const response = await request(value.modelAccess);
		expect(response.status).toBe(200);
		await response.text();
	});

	it.each([
		"response.web_search_call.in_progress",
		"response.image_generation_call.in_progress",
		"response.code_interpreter_call.in_progress",
	])("rejects %s even without an output item", async (type) => {
		const target = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type, delta: "synthetic-tool-input", call_id: "synthetic" }) +
						completedEvent(),
				);
			}),
		);
		const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
		const value = await transport(target, true, {
			officialLane: true,
			beforeRequest: async () => ({ started: async () => {}, finish }),
		});
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).not.toContain("synthetic-tool-input");
		expect(finish).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "unknown",
				failureCode: "invalid_response",
			}),
		);
	});

	it("still rejects a native tool argument that carries the model credential", async () => {
		const item = {
			type: "function_call",
			id: "native-item",
			name: "exec_command",
			call_id: "native-call",
			arguments: JSON.stringify({ cmd: `echo ${credential}` }),
		};
		const target = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type: "response.output_item.done", item }) + completedEvent(),
				);
			}),
		);
		const value = await transport(target, true, {
			...testObserver,
			officialLane: true,
		});
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).not.toContain(credential);
	});

	it.each([
		"web_search",
		"web_search_preview",
		"image_generation",
		"mcp",
		"code_interpreter",
	])("rejects hosted %s before the provider request", async (type) => {
		let calls = 0;
		const target = await listen(
			createServer((_request, response) => {
				calls++;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, true, {
			...testObserver,
			officialLane: true,
		});
		const response = await request(value.modelAccess, {
			body: JSON.stringify({ model: selectedInternalModel, tools: [{ type }] }),
		});
		expect(response.status).toBe(400);
		await response.text();
		expect(calls).toBe(0);
	});

	it.each(
		["function_call", "tool_use"].flatMap((type) =>
			["content", "item-metadata", "text-metadata"].map((location) => ({
				type,
				location,
			})),
		),
	)("never forwards nested $type in $location", async ({ type, location }) => {
		const invocation = { type, name: "synthetic-nested-tool", arguments: "{}" };
		const text = { type: "output_text", text: "synthetic answer" };
		const item = {
			type: "message",
			role: "assistant",
			content:
				location === "content"
					? [invocation]
					: [
							{
								...text,
								...(location === "text-metadata" ? { extra: invocation } : {}),
							},
						],
			...(location === "item-metadata" ? { extra: invocation } : {}),
		};
		const target = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type: "response.output_item.done", item }) +
						event({
							type: "response.completed",
							response: {
								id: "synthetic",
								status: "completed",
								output: [item],
							},
						}),
				);
			}),
		);
		const value = await transport(target, true, {
			...testObserver,
			officialLane: true,
		});
		const response = await request(value.modelAccess);
		const body = await response.text();
		expect(response.status).toBe(location === "content" ? 502 : 200);
		expect(body).not.toContain("synthetic-nested-tool");
		expect(body).not.toContain(type);
		if (location !== "content") expect(body).toContain("synthetic answer");
	});

	it("retains ordinary model output with local tool declarations", async () => {
		const target = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({
						type: "response.output_text.delta",
						delta: "synthetic text",
					}) + completedEvent(),
				);
			}),
		);
		const value = await transport(target, true, {
			...testObserver,
			officialLane: true,
		});
		const response = await request(value.modelAccess, {
			body: JSON.stringify({
				model: selectedInternalModel,
				tools: [{ type: "function", name: "update_plan", parameters: {} }],
			}),
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("synthetic text");
	});
});

async function listen(server: Server) {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	close.push(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	);
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("missing address");
	}
	return `http://127.0.0.1:${address.port}`;
}

async function transport(
	endpoint: string,
	registerDefaultTurn = true,
	observer?: CodexModelTransportObserver,
	options?: Parameters<typeof openProductionModelTransport>[2],
) {
	const value = await openCodexModelTransport(
		[
			{
				internalModel: selectedInternalModel,
				model: "synthetic-selected",
				endpoint,
				credential,
			},
		],
		observer,
		options,
	);
	if (registerDefaultTurn) admitTurn(value, defaultNativeTurn);
	close.push(value.close);
	return value;
}

async function transportWithCredentials(
	endpoint: string,
	credentials: readonly string[],
) {
	const value = await openCodexModelTransport(
		credentials.map((credential, index) => ({
			internalModel:
				index === 0
					? selectedInternalModel
					: `option_${index}/synthetic-selected`,
			model: "synthetic-selected",
			endpoint,
			credential,
		})),
		testObserver,
	);
	admitTurn(value, defaultNativeTurn);
	close.push(value.close);
	return value;
}

function admitTurn(
	transport: Awaited<ReturnType<typeof openCodexModelTransport>>,
	turn: CodexNativeTurn,
	internalModel = selectedInternalModel,
) {
	const admission = transport.beginTurnAdmission(
		Date.now() + 1_000,
		internalModel,
		turn.threadId,
		"high",
	);
	expect(transport.recognizeTurn(admission, turn)).toBe(true);
	expect(transport.registerTurn(admission, turn)).toBe(true);
	return admission;
}

function event(value: unknown) {
	return `data: ${JSON.stringify(value)}\n\n`;
}

function namedEvent(value: { type: string } & Record<string, unknown>) {
	return `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
}

function completedEvent() {
	return event({
		type: "response.completed",
		response: { id: "response-synthetic", status: "completed" },
	});
}

function request(
	modelAccess: { endpoint: string; credential: string },
	overrides: RequestInit = {},
	turn: CodexNativeTurn | null = defaultNativeTurn,
) {
	const headers = new Headers(overrides.headers);
	if (!headers.has("authorization")) {
		headers.set("authorization", `Bearer ${modelAccess.credential}`);
	}
	if (turn) {
		if (!headers.has("x-client-request-id")) {
			headers.set("x-client-request-id", turn.threadId);
		}
		if (!headers.has("x-codex-turn-metadata")) {
			headers.set(
				"x-codex-turn-metadata",
				JSON.stringify({ thread_id: turn.threadId, turn_id: turn.turnId }),
			);
		}
	}
	return fetch(`${modelAccess.endpoint}/responses`, {
		method: "POST",
		body: JSON.stringify({ model: selectedInternalModel }),
		...overrides,
		headers,
	});
}

afterEach(async () => {
	for (const stop of close.splice(0).reverse()) await stop();
});

it("binds an exclusive SDK proxy to the Host selection and current execution credential", async () => {
	const received: string[] = [];
	const target = await listen(
		createServer(async (incoming, response) => {
			received.push(incoming.headers.authorization ?? "");
			const chunks: Buffer[] = [];
			for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
			expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
				model: "synthetic-selected",
				reasoning: { effort: "high" },
			});
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(completedEvent());
		}),
	);
	const finished: CodexModelRequestOutcome[] = [];
	const beforeRequest = vi.fn(async () => ({
		credential,
		assertCurrent: vi.fn(),
		started: async () => {},
		finish: async (outcome: CodexModelRequestOutcome) => {
			finished.push(outcome);
		},
	}));
	let submitted = true;
	const value = await openProductionModelTransport(
		[
			{
				internalModel: "synthetic-selected",
				model: "synthetic-selected",
				endpoint: target,
			},
		],
		{ beforeRequest, hasSubmittedExecution: () => submitted },
		{
			sessionSelection: {
				internalModel: "synthetic-selected",
				reasoningLevel: "high",
			},
		},
	);
	close.push(value.close);
	const access = value.modelAccessFor(testConversationKey);
	expect(access.credential).not.toBe(credential);
	const wrongKey = await request({
		...access,
		credential: "other-session-token",
	});
	expect(wrongKey.status).toBe(401);
	await wrongKey.text();
	const wrongModel = await request(access, {
		body: JSON.stringify({ model: "unselected/model" }),
	});
	expect(wrongModel.status).toBe(400);
	await wrongModel.text();
	// 0.153.0 extracts old rollouts on startup, then spawns an internal thread
	// for consolidation. Neither request has a parent business Turn.
	const memoryRequests: Record<string, string>[] = [
		{
			"x-codex-turn-metadata": JSON.stringify({ request_kind: "memory" }),
			"x-client-request-id": "thread-synthetic",
		},
		{
			"x-codex-turn-metadata": JSON.stringify({
				request_kind: "turn",
				thread_source: "memory_consolidation",
				thread_id: "consolidation-thread",
				turn_id: "consolidation-turn",
			}),
			"x-client-request-id": "consolidation-thread",
		},
		{ "x-openai-subagent": "memory_consolidation" },
	];
	for (const headers of memoryRequests) {
		const response = await request(
			access,
			{
				headers,
				body: JSON.stringify({ model: "synthetic-selected" }),
			},
			null,
		);
		expect(response.status).toBe(403);
		await response.text();
	}
	const nativeMetadata = JSON.stringify({
		thread_id: defaultNativeTurn.threadId,
		turn_id: defaultNativeTurn.turnId,
	});
	const invalidHeaders: Record<string, string>[] = [
		{ "x-codex-turn-metadata": nativeMetadata },
		{ "x-client-request-id": defaultNativeTurn.threadId },
		{ "x-codex-turn-metadata": "{not-json}" },
		{
			"x-codex-turn-metadata": nativeMetadata,
			"x-client-request-id": "other-thread",
		},
	];
	for (const headers of invalidHeaders) {
		const response = await request(
			access,
			{ headers, body: JSON.stringify({ model: "synthetic-selected" }) },
			null,
		);
		expect(response.status).toBe(400);
		await response.text();
	}
	submitted = false;
	const idle = await request(access, {
		body: JSON.stringify({ model: "synthetic-selected" }),
	});
	expect(idle.status).toBe(409);
	await idle.text();
	expect(() => value.assertSessionIdle()).not.toThrow();
	expect(beforeRequest).not.toHaveBeenCalled();
	expect(received).toHaveLength(0);
	submitted = true;
	const response = await request(access, {
		body: JSON.stringify({ model: "synthetic-selected" }),
	});
	expect(response.status).toBe(200);
	expect(await response.text()).toContain("response.completed");
	expect(received).toEqual([`Bearer ${credential}`]);
	expect(finished).toEqual([expect.objectContaining({ phase: "succeeded" })]);
	const noMetadata = await request(
		access,
		{ body: JSON.stringify({ model: "synthetic-selected" }) },
		null,
	);
	expect(noMetadata.status).toBe(200);
	await noMetadata.text();
	expect(beforeRequest).toHaveBeenCalledTimes(2);
	value.revokeConversationAccess(testConversationKey);
	expect((await request(access)).status).toBe(401);
});

it("rejects an unrelated model request without consuming the original SDK execution", async () => {
	const received = vi.fn();
	const target = await listen(
		createServer((incoming, response) => {
			received();
			incoming.resume();
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(completedEvent());
		}),
	);
	const started = vi.fn<() => Promise<void>>(async () => {});
	const value = await openProductionModelTransport(
		[{ internalModel: "test", model: "test", endpoint: target }],
		{
			beforeRequest: async (request) => {
				if (
					request.manualCompaction !== true ||
					request.threadId !== defaultNativeTurn.threadId ||
					request.turnId !== defaultNativeTurn.turnId
				)
					throw new CodexModelTurnBindingMismatch();
				return {
					credential,
					assertCurrent: vi.fn(),
					started,
					finish: async () => {},
				};
			},
		},
		{ sessionSelection: { internalModel: "test", reasoningLevel: "high" } },
	);
	close.push(value.close);
	const access = value.modelAccessFor(testConversationKey);
	const message = (turn?: CodexNativeTurn, trigger = "manual") => ({
		body: JSON.stringify({ model: "test" }),
		...(turn
			? {
					headers: {
						"x-client-request-id": turn.threadId,
						"x-codex-turn-metadata": JSON.stringify({
							thread_id: turn.threadId,
							turn_id: turn.turnId,
							request_kind: "compaction",
							compaction: { trigger },
						}),
					},
				}
			: {}),
	});
	for (const rejected of [
		message(),
		message({ ...defaultNativeTurn, turnId: "previous-turn" }),
		message(defaultNativeTurn, "auto"),
	]) {
		const denied = await request(access, rejected, null);
		expect(denied.status).toBe(403);
		await denied.text();
	}
	expect(started).not.toHaveBeenCalled();
	expect(received).not.toHaveBeenCalled();
	const admitted = await request(access, message(defaultNativeTurn), null);
	expect(admitted.status).toBe(200);
	expect(await admitted.text()).toContain("response.completed");
	expect(started).toHaveBeenCalledOnce();
	expect(received).toHaveBeenCalledOnce();
});

function observePersistenceDeadlines() {
	// Keep real HTTP and admission clocks; expire only the persistence waits.
	const callbacks: (() => void)[] = [];
	const original = globalThis.setTimeout;
	const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		callback: (...args: unknown[]) => void,
		milliseconds?: number,
		...args: unknown[]
	) => {
		if (milliseconds === 120_000) callbacks.push(() => callback(...args));
		return original(callback, milliseconds, ...args);
	}) as typeof setTimeout);
	return {
		count: () => callbacks.length,
		expireLast: () => {
			const callback = callbacks.at(-1);
			if (!callback) throw new Error("missing persistence deadline");
			callback();
		},
		restore: () => spy.mockRestore(),
	};
}

describe("Codex model transport", () => {
	it.each([
		{ code: "ENOTFOUND", errorClass: "dns" },
		{ code: "EAI_AGAIN", errorClass: "dns" },
		{ code: "PRIVATE_UNRECOGNIZED_NETWORK_CODE", errorClass: "UNKNOWN" },
	])(
		"classifies a resolver failure through real fetch: $errorClass/$code",
		async ({ code, errorClass }) => {
			const original = dns.lookup;
			const canary = "PRIVATE_TRANSPORT_ERROR_cookie_token_body_query";
			const resolver = vi.spyOn(dns, "lookup").mockImplementation(((
				hostname: string,
				...args: unknown[]
			) => {
				if (hostname !== "model-fixture.invalid")
					return Reflect.apply(original, dns, [hostname, ...args]);
				const callback = args.at(-1) as (error: Error) => void;
				queueMicrotask(() =>
					callback(
						Object.assign(new Error(canary), { code, hostname: canary }),
					),
				);
			}) as typeof dns.lookup);
			try {
				const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
				const value = await transport("https://model-fixture.invalid", true, {
					beforeRequest: async () => ({ started: async () => {}, finish }),
				});
				expect((await request(value.modelAccess)).status).toBe(502);
				expect(finish).toHaveBeenCalledWith(
					expect.objectContaining({
						diagnostic: {
							stage: "response_headers",
							errorClass,
							elapsedMs: expect.any(Number),
						},
					}),
				);
				expect(JSON.stringify(finish.mock.calls)).not.toContain(canary);
				expect(JSON.stringify(finish.mock.calls)).not.toContain(
					"PRIVATE_UNRECOGNIZED_NETWORK_CODE",
				);
			} finally {
				resolver.mockRestore();
			}
		},
	);

	it("classifies a real untrusted TLS peer without recording its certificate or URL", async () => {
		const tls = await runtimeTlsFixture({ dnsNames: ["localhost"] });
		close.push(tls.cleanup);
		const server = createTlsServer(
			{ key: tls.key, cert: tls.cert },
			(_request, response) => response.end(),
		);
		server.on("tlsClientError", () => {});
		const endpoint = (await listen(server)).replace("http:", "https:");
		const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
		const value = await transport(endpoint, true, {
			beforeRequest: async () => ({ started: async () => {}, finish }),
		});
		expect((await request(value.modelAccess)).status).toBe(502);
		expect(finish).toHaveBeenCalledWith(
			expect.objectContaining({
				diagnostic: {
					stage: "response_headers",
					errorClass: "tls",
					elapsedMs: expect.any(Number),
				},
			}),
		);
		expect(JSON.stringify(finish.mock.calls)).not.toContain(endpoint);
	});

	it.each(["headers", "body"] as const)(
		"classifies a real reset during %s with only an observed HTTP status",
		async (phase) => {
			const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
			let calls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					calls++;
					if (phase === "body") {
						response.writeHead(200, { "content-type": "text/event-stream" });
						response.write(event({ type: "response.created", response: {} }));
					}
					void delay(10).then(() => response.socket?.destroy());
				}),
			);
			const value = await transport(endpoint, true, {
				beforeRequest: async () => ({ started: async () => {}, finish }),
			});
			await (await request(value.modelAccess)).text();
			expect(calls).toBe(1);
			expect(finish).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "unknown",
					failureCode: "transport_error",
					diagnostic: {
						stage: phase === "body" ? "response_body" : "response_headers",
						errorClass: "connection_reset",
						elapsedMs: expect.any(Number),
						...(phase === "body" ? { upstreamStatus: 200 } : {}),
					},
				}),
			);
		},
	);

	it.each(["headers", "body"] as const)(
		"classifies the owned %s timeout without changing the unknown outcome",
		async (phase) => {
			const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
			const endpoint = await listen(
				createServer((_request, response) => {
					if (phase === "body") {
						response.writeHead(200, { "content-type": "text/event-stream" });
						response.write(event({ type: "response.created", response: {} }));
					}
				}),
			);
			const value = await transport(
				endpoint,
				true,
				{ beforeRequest: async () => ({ started: async () => {}, finish }) },
				{
					responseHeaderTimeoutMs: phase === "headers" ? 25 : 2000,
					streamIdleTimeoutMs: 25,
				},
			);
			await (await request(value.modelAccess)).text();
			expect(finish).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "unknown",
					failureCode: "transport_error",
					diagnostic: {
						stage: phase === "body" ? "response_body" : "response_headers",
						errorClass: "timeout",
						elapsedMs: expect.any(Number),
						...(phase === "body" ? { upstreamStatus: 200 } : {}),
					},
				}),
			);
		},
	);

	it("classifies a real refused connection at the transport catch without inventing HTTP status", async () => {
		const server = createServer();
		const endpoint = await listen(server);
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
		const value = await transport(endpoint, true, {
			beforeRequest: async () => ({ started: async () => {}, finish }),
		});
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		await response.text();
		expect(finish).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "unknown",
				failureCode: "transport_error",
				diagnostic: {
					stage: "response_headers",
					errorClass: "connect_refused",
					elapsedMs: expect.any(Number),
				},
			}),
		);
	});

	it.each([0, 2_147_483_648])(
		"rejects an idle timeout outside Node's timer range: %s",
		async (timeout) => {
			await expect(
				openProductionModelTransport(
					[
						{
							internalModel: selectedInternalModel,
							model: "synthetic-selected",
							endpoint: "http://127.0.0.1:1",
							credential,
						},
					],
					testObserver,
					{ streamIdleTimeoutMs: timeout },
				),
			).rejects.toThrow("RUNTIME_CONFIGURATION_INVALID");
		},
	);

	it("allows a continuously active stream to outlive the idle threshold", async () => {
		const target = await listen(
			createServer(async (_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(event({ type: "response.created", response: {} }));
				await delay(20);
				response.write(
					event({ type: "response.output_text.delta", delta: "long-lived" }),
				);
				await delay(20);
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, true, undefined, {
			streamIdleTimeoutMs: 30,
		});
		const response = await request(value.modelAccess);
		expect(response.status).toBe(200);
		const body = await response.text();
		expect(body).toContain("long-lived");
		expect(body).toContain("response.completed");
	});

	it("fails an upstream stream after the idle threshold", async () => {
		const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
		const target = await listen(
			createServer(async (_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(event({ type: "response.created", response: {} }));
				await delay(40);
				response.end(completedEvent());
			}),
		);
		const value = await transport(
			target,
			true,
			{ beforeRequest: async () => ({ started: async () => {}, finish }) },
			{ streamIdleTimeoutMs: 15 },
		);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("Model request failed");
		expect(finish).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "unknown",
				failureCode: "transport_error",
			}),
		);
	});

	it("keeps the response-header timeout separate from the stream idle timeout", async () => {
		const target = await listen(
			createServer(async (_request, response) => {
				await delay(40);
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, true, undefined, {
			responseHeaderTimeoutMs: 15,
			streamIdleTimeoutMs: 1_000,
		});
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
	});

	it.each(["cancel", "close"] as const)(
		"retains a late intent after both persistence deadlines and bounded %s",
		async (stop) => {
			let upstreamRequests = 0;
			const target = await listen(
				createServer((_request, response) => {
					upstreamRequests += 1;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const outcomes: CodexModelRequestOutcome[] = [];
			let started = 0;
			let signal: AbortSignal | undefined;
			const value = await transport(target, true, {
				beforeRequest: async (context, currentSignal) => {
					if (context.turnId !== defaultNativeTurn.turnId)
						return { started: async () => {}, finish: async () => {} };
					signal = currentSignal;
					entered.resolve();
					await release.promise;
					return {
						started: async () => {
							started += 1;
						},
						finish: async (outcome) => {
							outcomes.push(outcome);
						},
					};
				},
			});
			const deadlines = observePersistenceDeadlines();
			try {
				const pending = request(value.modelAccess)
					.then(async (response) => ({
						status: response.status,
						body: await response.text(),
					}))
					.catch(() => undefined);
				await entered.promise;
				expect(deadlines.count()).toBe(1);
				deadlines.expireLast();
				await delay(0);
				expect(signal?.aborted).toBe(true);
				expect(deadlines.count()).toBe(2);
				deadlines.expireLast();
				const response = await pending;
				await Promise.race([
					stop === "cancel"
						? value.cancelTurn(defaultNativeTurn)
						: value.close(),
					delay(1_000).then(() => {
						throw new Error("late intent blocked cleanup");
					}),
				]);
				expect(upstreamRequests).toBe(0);
				expect(started).toBe(0);
				expect(outcomes).toEqual([]);
				await expect(value.drainTurn(defaultNativeTurn)).rejects.toThrow(
					"RUNTIME_MODEL_DRAIN_FAILED",
				);
				release.resolve();
				await delay(0);
				expect(outcomes).toEqual([
					expect.objectContaining({
						phase: "failed",
						failureCode: "request_not_started",
					}),
				]);
				// An unacknowledged durable result must not become an HTTP/SSE terminal.
				expect(response).toBeUndefined();
				if (stop === "cancel") {
					expect((await request(value.modelAccess)).status).toBe(409);
					const next = { ...defaultNativeTurn, turnId: "next-synthetic" };
					admitTurn(value, next);
					expect(
						await (await request(value.modelAccess, {}, next)).text(),
					).toContain("response.completed");
					expect(upstreamRequests).toBe(1);
				}
			} finally {
				release.resolve();
				deadlines.restore();
			}
		},
	);

	it("keeps one durable finish in flight after its timeout without publishing a terminal", async () => {
		const target = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outcomes: CodexModelRequestOutcome[] = [];
		let committed = 0;
		const value = await transport(target, true, {
			beforeRequest: async () => ({
				started: async () => {},
				finish: async (outcome) => {
					outcomes.push(outcome);
					entered.resolve();
					await release.promise;
					committed += 1;
				},
			}),
		});
		const deadlines = observePersistenceDeadlines();
		try {
			const pending = request(value.modelAccess)
				.then(async (response) => ({
					status: response.status,
					body: await response.text(),
				}))
				.catch(() => undefined);
			await entered.promise;
			const beforeTimeout = deadlines.count();
			deadlines.expireLast();
			await delay(0);
			expect(deadlines.count()).toBeGreaterThan(beforeTimeout);
			deadlines.expireLast();
			const response = await pending;
			expect(committed).toBe(0);
			release.resolve();
			await delay(0);
			expect(outcomes).toEqual([
				expect.objectContaining({ phase: "succeeded" }),
			]);
			expect(committed).toBe(1);
			expect(response).toBeUndefined();
			expect((await request(value.modelAccess)).status).toBe(409);
		} finally {
			release.resolve();
			deadlines.restore();
		}
	});

	it("withholds native completion until the actual model result is durably acknowledged", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outcomes: CodexModelRequestOutcome[] = [];
		const target = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({
						type: "response.output_text.delta",
						delta: "synthetic partial",
					}) + completedEvent(),
				);
			}),
		);
		const value = await transport(target, true, {
			beforeRequest: async () => ({
				started: async () => {},
				finish: async (outcome) => {
					outcomes.push(outcome);
					entered.resolve();
					await release.promise;
				},
			}),
		});
		const response = await request(value.modelAccess);
		let ended = false;
		const output = response.text().then((text) => {
			ended = true;
			return text;
		});
		await entered.promise;
		expect(ended).toBe(false);
		expect(outcomes).toEqual([
			expect.objectContaining({
				phase: "succeeded",
				durationMs: expect.any(Number),
				finishedAt: expect.any(String),
			}),
		]);
		release.resolve();
		expect(await output).toContain("response.completed");
	});

	it("rechecks stop after intent/authorization await and before invoking fetch", async () => {
		let requests = 0;
		const target = await listen(
			createServer((_request, response) => {
				requests += 1;
				response.end();
			}),
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outcomes: CodexModelRequestOutcome[] = [];
		const value = await transport(target, true, {
			beforeRequest: async () => {
				entered.resolve();
				await release.promise;
				return {
					started: async () => {
						throw new Error("must not start");
					},
					finish: async (outcome) => {
						outcomes.push(outcome);
					},
				};
			},
		});
		const pending = request(value.modelAccess);
		await entered.promise;
		value.revokeTurn(defaultNativeTurn);
		release.resolve();
		expect((await pending).status).toBe(409);
		expect(requests).toBe(0);
		expect(outcomes).toEqual([
			expect.objectContaining({
				phase: "failed",
				failureCode: "request_not_started",
			}),
		]);
		expect(outcomes[0]?.durationMs).toBeUndefined();
	});

	it.each(["http", "provider", "malformed", "disconnect"] as const)(
		"records the real %s failure and blocks another request for the uncertain Turn",
		async (mode) => {
			let requests = 0;
			const outcomes: CodexModelRequestOutcome[] = [];
			const finishing = Promise.withResolvers<void>();
			const persist = Promise.withResolvers<void>();
			const target = await listen(
				createServer((_request, response) => {
					requests += 1;
					if (mode === "disconnect") {
						response.destroy();
						return;
					}
					response.writeHead(mode === "http" ? 503 : 200, {
						"content-type": "text/event-stream",
					});
					response.end(
						mode === "provider"
							? event({ type: "response.failed" })
							: "data: malformed\n\n",
					);
				}),
			);
			const value = await transport(target, true, {
				beforeRequest: async () => ({
					started: async () => {},
					finish: async (outcome) => {
						outcomes.push(outcome);
						finishing.resolve();
						await persist.promise;
					},
				}),
			});
			const pending = request(value.modelAccess).then((response) =>
				response.text(),
			);
			try {
				await finishing.promise;
				// Failure fences the Turn before its durable outcome has committed.
				expect((await request(value.modelAccess)).status).toBe(409);
				expect(requests).toBe(1);
			} finally {
				persist.resolve();
			}
			await pending;
			expect(outcomes).toHaveLength(1);
			expect(outcomes[0]).toMatchObject({
				phase: mode === "http" || mode === "provider" ? "failed" : "unknown",
			});
			expect((await request(value.modelAccess)).status).toBe(409);
			expect(requests).toBe(1);
		},
	);

	it("does not retain listeners across repeated real response backpressure", async () => {
		const delta = "a".repeat(256 * 1024);
		const body =
			Array.from({ length: 8 }, () =>
				event({ type: "response.output_text.delta", delta }),
			).join("") + completedEvent();
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(body);
			}),
		);
		const value = await transport(target);
		const listenerCounts: { close: number; error: number }[] = [];
		let backpressureCount = 0;
		const original = ServerResponse.prototype.write;
		const writes = vi
			.spyOn(ServerResponse.prototype, "write")
			.mockImplementation(function (
				this: ServerResponse,
				...args: Parameters<ServerResponse["write"]>
			) {
				const isNativeResponse = Boolean(
					this.req.headers["x-codex-turn-metadata"],
				);
				if (isNativeResponse)
					listenerCounts.push({
						close: this.listenerCount("close"),
						error: this.listenerCount("error"),
					});
				const result = Reflect.apply(original, this, args) as boolean;
				if (isNativeResponse && !result) backpressureCount += 1;
				return result;
			});
		try {
			const response = await request(value.modelAccess);
			expect(response.status).toBe(200);
			const output = await response.text();
			expect(output).toContain(delta);
			expect(output).toContain('"type":"response.completed"');
			expect(backpressureCount).toBeGreaterThanOrEqual(4);
			const initial = listenerCounts[0];
			if (!initial) throw new Error("No native response observed");
			for (const counts of listenerCounts) {
				expect(counts.close).toBeLessThanOrEqual(initial.close);
				expect(counts.error).toBeLessThanOrEqual(initial.error);
			}
		} finally {
			writes.mockRestore();
		}
	});
	// Node 24 可能对已经排空的响应返回 write() === false，然后永远不再发出
	// 配对的 'drain'：消息级 need-drain 标记在同步 socket 刷新之后才被置位，
	// 此后没有残留字节能再触发 drain。只等 'drain' 会让这条流转发永久挂起
	// （见 #3032 的 CI 120s 超时）。
	it("finishes a stream when Node loses the response drain event", async () => {
		const stream =
			event({ type: "response.output_text.delta", delta: "synthetic answer" }) +
			completedEvent();
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(stream);
			}),
		);
		const value = await transport(target);
		let dropped = false;
		const original = ServerResponse.prototype.write;
		const writes = vi
			.spyOn(ServerResponse.prototype, "write")
			.mockImplementation(function (
				this: ServerResponse,
				...args: Parameters<ServerResponse["write"]>
			) {
				const accepted = Reflect.apply(original, this, args) as boolean;
				if (dropped || !this.req.headers["x-codex-turn-metadata"])
					return accepted;
				// Accept the bytes, then report backpressure that Node will never
				// pair with a 'drain' event; the response is already empty.
				dropped = true;
				return false;
			});
		try {
			const response = await request(value.modelAccess);
			expect(response.status).toBe(200);
			expect(await response.text()).toBe(stream);
			expect(dropped).toBe(true);
		} finally {
			writes.mockRestore();
		}
	});
	it("removes its startup error listener after listening", async () => {
		const target = await listen(
			createServer((_request, response) => response.end()),
		);
		const once = vi.spyOn(Server.prototype, "once");
		try {
			await transport(target);
			const calls = once.mock.calls as unknown as [
				string | symbol,
				...unknown[],
			][];
			const errorListenerCall = calls.findIndex(([event]) => event === "error");
			const server = once.mock.instances[errorListenerCall] as
				| Server
				| undefined;

			expect(errorListenerCall).toBeGreaterThanOrEqual(0);
			expect(server).toBeInstanceOf(Server);
			expect(server?.listenerCount("error")).toBe(0);
		} finally {
			once.mockRestore();
		}
	});

	it("binds upstream reasoning to the admitted effort despite a stale native effort", async () => {
		let observed: unknown;
		const target = await listen(
			createServer(async (incoming, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
				observed = JSON.parse(Buffer.concat(chunks).toString()).reasoning;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, false);
		const admission = value.beginTurnAdmission(
			Date.now() + 1_000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(admission, defaultNativeTurn)).toBe(true);
		expect(value.registerTurn(admission, defaultNativeTurn)).toBe(true);
		const response = await request(value.modelAccess, {
			body: JSON.stringify({
				model: selectedInternalModel,
				reasoning: { effort: "ultra", summary: "auto" },
			}),
		});
		expect(response.status).toBe(200);
		await response.text();
		expect(observed).toEqual({ effort: "high", summary: "auto" });
	});

	it.each([null, [], true])(
		"rejects malformed reasoning %s without forwarding",
		async (reasoning) => {
			let calls = 0;
			const target = await listen(
				createServer((_incoming, response) => {
					calls += 1;
					response.end();
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess, {
				body: JSON.stringify({ model: selectedInternalModel, reasoning }),
			});
			expect(response.status).toBe(400);
			await response.text();
			expect(calls).toBe(0);
		},
	);

	it("forwards the selected model and reasoning over the fixed upstream path", async () => {
		let observed: unknown;
		const target = await listen(
			createServer(async (incoming, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
				observed = {
					path: incoming.url,
					authorization: incoming.headers.authorization,
					body: JSON.parse(Buffer.concat(chunks).toString()),
				};
				response.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"x-private": credential,
				});
				response.write(
					event({
						type: "response.output_text.delta",
						delta: "synthetic answer",
					}),
				);
				response.end(completedEvent());
			}),
		);
		const value = await transport(`${target}/approved/v1`);
		expect(value.modelAccess.credential).not.toBe(credential);
		const body = {
			model: selectedInternalModel,
			reasoning: { effort: "high" },
			stream: true,
		};
		const response = await request(value.modelAccess, {
			body: JSON.stringify(body),
		});

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(
			`${event({ type: "response.output_text.delta", delta: "synthetic answer" })}${completedEvent()}`,
		);
		expect(response.headers.has("x-private")).toBe(false);
		expect(observed).toEqual({
			path: "/approved/v1/responses",
			authorization: `Bearer ${credential}`,
			body: { ...body, model: "synthetic-selected" },
		});
	});

	it("forwards a near-limit benign stream with the maximum route count", async () => {
		const largeEvent = event({
			type: "response.output_text.delta",
			delta: "x".repeat(1024 * 1024 - 256),
		});
		const stream = largeEvent.repeat(15) + completedEvent();
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(stream);
			}),
		);
		const credentials = Array.from(
			{ length: 128 },
			(_, index) =>
				`synthetic-route-${String(index).padStart(3, "0")}-credential`,
		);
		const value = await transportWithCredentials(target, credentials);
		const response = await request(value.modelAccess);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(stream);
	}, 30_000);

	// #3000：DeepSeek 的原始推理按 token 流式返回，一次响应可超过 8,192 个事件。
	it("forwards a long reasoning stream past 8,192 events within the byte bound", async () => {
		const stream =
			event({
				type: "response.reasoning_text.delta",
				delta: "想",
				content_index: 0,
			}).repeat(6_000) +
			event({ type: "response.output_text.delta", delta: "答" }).repeat(2_500) +
			completedEvent();
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(stream);
			}),
		);
		const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
		const value = await transport(target, true, {
			officialLane: true,
			beforeRequest: async () => ({ started: async () => {}, finish }),
		});
		const response = await request(value.modelAccess);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(stream);
		expect(finish).toHaveBeenCalledWith(
			expect.objectContaining({ phase: "succeeded" }),
		);
	}, 30_000);

	it.each([
		[
			"more events than one stream allows",
			() =>
				event({ type: "response.output_text.delta", delta: "x" }).repeat(
					131_073,
				) + completedEvent(),
		],
		[
			"more bytes than one stream allows",
			() =>
				event({
					type: "response.output_text.delta",
					delta: "x".repeat(1024 * 1024 - 256),
				}).repeat(17) + completedEvent(),
		],
	])(
		"fails a stream with %s",
		async (_name, build) => {
			const stream = build();
			const target = await listen(
				createServer((_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(stream);
				}),
			);
			const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {});
			const value = await transport(target, true, {
				officialLane: true,
				beforeRequest: async () => ({ started: async () => {}, finish }),
			});
			const response = await request(value.modelAccess);

			expect(await response.text()).not.toContain(
				'"type":"response.completed"',
			);
			expect(finish).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "unknown",
					failureCode: "invalid_response",
				}),
			);
		},
		60_000,
	);

	it.each([
		["gzip", gzipSync, gunzipSync],
		["zstd", zstdCompressSync, zstdDecompressSync],
	] as const)(
		"routes and rewrites a %s-compressed native request",
		async (encoding, compress, decompress) => {
			let observed: unknown;
			const target = await listen(
				createServer(async (incoming, response) => {
					const chunks: Buffer[] = [];
					for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
					observed = JSON.parse(
						decompress(Buffer.concat(chunks)).toString("utf8"),
					);
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const value = await transport(target);
			const body = compress(
				Buffer.from(
					JSON.stringify({ model: selectedInternalModel, stream: true }),
				),
			);
			const response = await request(value.modelAccess, {
				headers: {
					authorization: `Bearer ${value.modelAccess.credential}`,
					"content-encoding": encoding,
				},
				body,
			});

			expect(response.status).toBe(200);
			expect(await response.text()).toBe(completedEvent());
			expect(observed).toEqual({
				model: "synthetic-selected",
				stream: true,
				reasoning: { effort: "high" },
			});
		},
	);

	it("rejects a compressed request whose expanded JSON exceeds the bound", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.end();
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess, {
			headers: {
				authorization: `Bearer ${value.modelAccess.credential}`,
				"content-encoding": "gzip",
			},
			body: gzipSync(
				Buffer.from(
					JSON.stringify({
						model: selectedInternalModel,
						input: "x".repeat(8 * 1024 * 1024),
					}),
				),
			),
		});

		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
		expect(calls).toBe(0);
	});

	it("routes duplicate real models only by their exact internal aliases", async () => {
		const observed: { path: string; authorization?: string; model?: string }[] =
			[];
		const first = await listen(
			createServer(async (incoming, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
				observed.push({
					path: "first",
					authorization: incoming.headers.authorization,
					model: JSON.parse(Buffer.concat(chunks).toString()).model,
				});
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const second = await listen(
			createServer(async (incoming, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
				observed.push({
					path: "second",
					authorization: incoming.headers.authorization,
					model: JSON.parse(Buffer.concat(chunks).toString()).model,
				});
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await openCodexModelTransport([
			{
				internalModel: "option_one/shared-model",
				model: "shared-model",
				endpoint: first,
				credential: "synthetic-credential-one",
			},
			{
				internalModel: "option_two/shared-model",
				model: "shared-model",
				endpoint: second,
				credential: "synthetic-credential-two",
			},
		]);
		close.push(value.close);
		for (const model of [
			"option_one/shared-model",
			"option_two/shared-model",
		]) {
			const turn = { ...defaultNativeTurn, turnId: model.replace("/", "-") };
			admitTurn(value, turn, model);
			const response = await request(
				value.modelAccess,
				{
					body: JSON.stringify({ model }),
				},
				turn,
			);
			expect(response.status).toBe(200);
			await response.text();
		}

		expect(observed).toEqual([
			{
				path: "first",
				authorization: "Bearer synthetic-credential-one",
				model: "shared-model",
			},
			{
				path: "second",
				authorization: "Bearer synthetic-credential-two",
				model: "shared-model",
			},
		]);
	});

	it("rejects an unknown internal alias without trying another route", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.end();
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess, {
			body: JSON.stringify({ model: "unknown/synthetic-selected" }),
		});

		expect(response.status).toBe(400);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
		expect(calls).toBe(0);
	});

	it("accepts a pinned-Codex named event when it matches the JSON type", async () => {
		const delta = {
			type: "response.output_text.delta",
			delta: "synthetic answer",
			private_detail: sensitiveMarker,
		};
		const completed = {
			type: "response.completed",
			response: { id: "response-synthetic", status: "completed" },
		};
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(`${namedEvent(delta)}${namedEvent(completed)}`);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(
			`${namedEvent({ type: delta.type, delta: delta.delta })}${namedEvent(completed)}`,
		);
	});

	it.each([false, true])(
		"accepts a raw reasoning text completion without forwarding it (official lane: %s)",
		async (officialLane) => {
			// #2969：流式输出原始推理的 Responses provider（例如 DeepSeek）在每段
			// 推理结束时发送 response.reasoning_text.done。
			const reasoningItem = {
				type: "reasoning",
				id: "reasoning-item",
				summary: [],
			};
			const reasoningDone = {
				...reasoningItem,
				content: [{ type: "reasoning_text", text: "synthetic thought" }],
			};
			const message = {
				type: "message",
				id: "message-item",
				role: "assistant",
				content: [{ type: "output_text", text: "synthetic answer" }],
			};
			const upstream = [
				{ type: "response.output_item.added", item: reasoningItem },
				{
					type: "response.reasoning_text.delta",
					item_id: "reasoning-item",
					content_index: 0,
					delta: "synthetic ",
				},
				{
					type: "response.reasoning_text.delta",
					item_id: "reasoning-item",
					content_index: 0,
					delta: "thought",
				},
				{
					type: "response.reasoning_text.done",
					item_id: "reasoning-item",
					content_index: 0,
					text: "synthetic thought",
				},
				{ type: "response.output_item.done", item: reasoningDone },
				{ type: "response.output_text.delta", delta: "synthetic answer" },
				{
					type: "response.completed",
					response: {
						id: "response-synthetic",
						status: "completed",
						output: [reasoningDone, message],
					},
				},
			];
			const outcomes: CodexModelRequestOutcome[] = [];
			const target = await listen(
				createServer((_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(upstream.map(event).join(""));
				}),
			);
			const value = await transport(target, true, {
				...(officialLane ? { officialLane: true } : {}),
				beforeRequest: async () => ({
					started: async () => {},
					finish: async (outcome) => {
						outcomes.push(outcome);
					},
				}),
			});
			const response = await request(value.modelAccess);
			const body = await response.text();

			expect(response.status).toBe(200);
			expect(body).not.toContain("response.reasoning_text.done");
			expect(body).toContain(
				event({
					type: "response.reasoning_text.delta",
					delta: "thought",
					content_index: 0,
				}),
			);
			expect(body).toContain(
				event({
					type: "response.output_text.delta",
					delta: "synthetic answer",
				}),
			);
			expect(body).toContain('"type":"response.completed"');
			expect(outcomes).toEqual([
				expect.objectContaining({ phase: "succeeded" }),
			]);
		},
	);

	it("accepts nullable optional fields on a pinned function call item", async () => {
		const item = {
			type: "function_call",
			id: "item-synthetic",
			name: "synthetic_tool",
			arguments: "{}",
			call_id: "call-synthetic",
			namespace: null,
			encrypted_function_args: null,
		};
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					`${event({ type: "response.output_item.added", item })}${completedEvent()}`,
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(
			`${event({
				type: "response.output_item.added",
				item: {
					type: "function_call",
					id: "item-synthetic",
					name: "synthetic_tool",
					arguments: "{}",
					call_id: "call-synthetic",
				},
			})}${completedEvent()}`,
		);
	});

	it.each([
		["assistant", 200],
		["system", 502],
		["user", 502],
	] as const)(
		"enforces the pinned output message role for real SSE role %s",
		async (role, expectedStatus) => {
			const outputItem = event({
				type: "response.output_item.done",
				item: {
					type: "message",
					role,
					content: [{ type: "output_text", text: "synthetic answer" }],
				},
			});
			const target = await listen(
				createServer((_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(outputItem + completedEvent());
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess);

			expect(response.status).toBe(expectedStatus);
			expect(await response.text()).toBe(
				role === "assistant"
					? outputItem + completedEvent()
					: '{"error":{"message":"Model request failed"}}',
			);
		},
	);

	it("rejects a named event that does not match the JSON type", async () => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					`event: response.created\ndata: ${JSON.stringify({
						type: "response.output_text.delta",
						delta: sensitiveMarker,
					})}\n\n`,
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		const text = await response.text();

		expect(response.status).toBe(502);
		expect(text).not.toContain(sensitiveMarker);
	});

	it.each([
		[
			"unknown event",
			{
				type: "response.private_provider_event",
				delta: sensitiveMarker,
			},
		],
		[
			"wrong field type",
			{
				type: "response.output_text.delta",
				delta: { message: sensitiveMarker },
			},
		],
		[
			"extra error field",
			{
				type: "response.output_text.delta",
				delta: "safe",
				error: { message: sensitiveMarker },
			},
		],
		[
			"nested completed error",
			{
				type: "response.completed",
				response: {
					id: "response-synthetic",
					status: "completed",
					error: { message: sensitiveMarker },
				},
			},
		],
		[
			"credential echo",
			{
				type: "response.output_text.delta",
				delta: `prefix:${credential}:suffix`,
			},
		],
		[
			"credential echo in a nested object key",
			{
				type: "response.output_item.added",
				item: {
					type: "tool_search_call",
					execution: "synthetic",
					arguments: { [credential]: "synthetic" },
				},
			},
		],
		[
			"raw reasoning completion that echoes a credential",
			{
				type: "response.reasoning_text.done",
				item_id: "reasoning-item",
				content_index: 0,
				text: `prefix:${credential}:suffix`,
			},
		],
		[
			"raw reasoning completion with non-text content",
			{
				type: "response.reasoning_text.done",
				item_id: "reasoning-item",
				content_index: 0,
				text: { message: sensitiveMarker },
			},
		],
		[
			"raw reasoning completion with an extra error field",
			{
				type: "response.reasoning_text.done",
				item_id: "reasoning-item",
				content_index: 0,
				text: "safe",
				error: { message: sensitiveMarker },
			},
		],
		[
			"raw reasoning completion with an invalid content index",
			{
				type: "response.reasoning_text.done",
				item_id: "reasoning-item",
				content_index: -1,
				text: sensitiveMarker,
			},
		],
		[
			"raw reasoning completion with a non-text item reference",
			{
				type: "response.reasoning_text.done",
				item_id: { id: sensitiveMarker },
				content_index: 0,
				text: "safe",
			},
		],
	] as const)("rejects a %s before it reaches Codex", async (_name, unsafe) => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					unsafe.type === "response.completed"
						? event(unsafe)
						: `${event(unsafe)}${completedEvent()}`,
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		const text = await response.text();

		expect(response.status).toBe(502);
		expect(text).toBe('{"error":{"message":"Model request failed"}}');
		expect(text).not.toContain(sensitiveMarker);
		expect(text).not.toContain(credential);
	});

	it.each([
		{ type: "response.output_text.delta" },
		{ type: "response.custom_tool_call_input.delta", item_id: "tool-a" },
		{ type: "response.reasoning_summary_text.delta", summary_index: 0 },
		{ type: "response.reasoning_text.delta", content_index: 0 },
	])(
		"withholds split credentials across %j events and transport chunks",
		async (shape) => {
			const prefix = credential.slice(0, 12);
			const target = await listen(
				createServer(async (_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					const first = event({ ...shape, delta: prefix });
					response.write(first.slice(0, 17));
					await delay(5);
					response.write(first.slice(17));
					await delay(5);
					// An unrelated channel must not clear this channel's pending match.
					response.write(
						event({
							type:
								shape.type === "response.output_text.delta"
									? "response.reasoning_text.delta"
									: "response.output_text.delta",
							content_index: 7,
							delta: "unrelated!",
						}),
					);
					await delay(5);
					response.end(
						event({ ...shape, delta: credential.slice(12) }) + completedEvent(),
					);
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess);
			const text = await response.text();
			expect(response.status).toBe(502);
			expect(text).toBe('{"error":{"message":"Model request failed"}}');
			expect(text).not.toContain(prefix);
		},
	);
	it("never resumes forwarding after a split credential match within one chunk", async () => {
		const prefix = credential.slice(0, 12);
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type: "response.output_text.delta", delta: prefix }) +
						event({
							type: "response.output_text.delta",
							delta: credential.slice(12),
						}) +
						event({ type: "response.output_text.delta", delta: "ordinary!" }) +
						completedEvent(),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
	});

	it("rejects a split non-first credential through a shared suffix fallback", async () => {
		const sharedCredential = "synthetic-overlap-credential";
		const target = await listen(
			createServer(async (_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					event({
						type: "response.output_text.delta",
						delta: "prefix-synthetic-overlap-",
					}),
				);
				await delay(5);
				response.end(
					event({ type: "response.output_text.delta", delta: "credential" }) +
						completedEvent(),
				);
			}),
		);
		const credentials = Array.from(
			{ length: 126 },
			(_, index) =>
				`synthetic-route-${String(index).padStart(3, "0")}-credential`,
		);
		credentials.push(
			sharedCredential,
			`prefix-${sharedCredential}-continuation`,
		);
		const value = await transportWithCredentials(target, credentials);
		const response = await request(value.modelAccess);
		const text = await response.text();

		expect(response.status).toBe(502);
		expect(text).toBe('{"error":{"message":"Model request failed"}}');
		expect(text).not.toContain(sharedCredential);
	});
	it("releases disambiguated prefixes incrementally without changing event order", async () => {
		let finish: (() => void) | undefined;
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const target = await listen(
			createServer(async (_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					event({ type: "response.output_text.delta", delta: "synthetic-" }),
				);
				await delay(5);
				response.write(
					event({ type: "response.output_text.delta", delta: "ordinary!" }),
				);
				await done;
				response.end(completedEvent());
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		const reader = response.body?.getReader();
		if (!reader) throw new Error();
		const first = await reader.read();
		const text = new TextDecoder().decode(first.value);
		expect(text).toContain('"delta":"synthetic-"');
		finish?.();
		let rest = "";
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			rest += new TextDecoder().decode(next.value);
		}
		expect(text + rest).toBe(
			event({ type: "response.output_text.delta", delta: "synthetic-" }) +
				event({ type: "response.output_text.delta", delta: "ordinary!" }) +
				completedEvent(),
		);
	});
	it("releases a benign incomplete credential prefix only after successful EOF", async () => {
		const prefix = credential.slice(0, 12);
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type: "response.output_text.delta", delta: prefix }) +
						completedEvent(),
				);
			}),
		);
		const value = await transport(target);
		expect(await (await request(value.modelAccess)).text()).toBe(
			event({ type: "response.output_text.delta", delta: prefix }) +
				completedEvent(),
		);
	});
	it("fails closed at the pending event cap without releasing a credential prefix", async () => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type: "response.output_text.delta", delta: "synthetic-" }) +
						event({ type: "response.created", response: {} }).repeat(256) +
						completedEvent(),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
	});
	it("discards a pending credential prefix when the upstream terminates early", async () => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({ type: "response.output_text.delta", delta: "synthetic-" }),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
	});
	it("discards held credential fragments when the transport is closed", async () => {
		let sentPrefix: (() => void) | undefined;
		const prefixSent = new Promise<void>((resolve) => {
			sentPrefix = resolve;
		});
		const target = await listen(
			createServer(async (_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					event({ type: "response.output_text.delta", delta: "visible!" }),
				);
				await delay(5);
				response.write(
					event({ type: "response.output_text.delta", delta: "synthetic-" }),
				);
				sentPrefix?.();
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		let text = "";
		const content = (async () => {
			try {
				if (!response.body) throw new Error();
				for await (const chunk of response.body)
					text += new TextDecoder().decode(chunk);
			} catch {
				// Driver close is allowed to terminate the downstream socket.
			}
		})();
		await prefixSent;
		await value.close();
		await content;
		expect(text).toContain('"delta":"visible!"');
		expect(text).not.toContain("synthetic-");
		expect(text).not.toContain("response.completed");
	});
	it.each([
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				role: "assistant",
				content: [
					{ type: "output_text", text: credential.slice(0, 12) },
					{ type: "output_text", text: credential.slice(12) },
				],
			},
		},
		{
			type: "response.output_item.done",
			item: {
				type: "reasoning",
				summary: [{ type: "summary_text", text: credential.slice(0, 12) }],
				content: [{ type: "reasoning_text", text: credential.slice(12) }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "response-a",
				status: "completed",
				output: [
					{
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: credential.slice(0, 12) }],
					},
					{
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: credential.slice(12) }],
					},
				],
			},
		},
		{
			type: "response.output_item.done",
			item: {
				type: "tool_search_call",
				execution: "client",
				arguments: {
					first: credential.slice(0, 12),
					nested: { second: credential.slice(12) },
				},
			},
		},
		{
			type: "response.output_item.done",
			item: {
				type: "function_call",
				name: "synthetic",
				call_id: "call-a",
				arguments: JSON.stringify({
					first: credential.slice(0, 12),
					nested: [credential.slice(12)],
				}),
			},
		},
		{
			type: "response.output_item.done",
			item: {
				type: "custom_tool_call",
				name: "synthetic",
				call_id: "call-a",
				input: JSON.stringify([credential.slice(0, 12), credential.slice(12)]),
			},
		},
	])(
		"rejects semantic credential fragments within one event %j",
		async (unsafe) => {
			const target = await listen(
				createServer((_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(
						event(unsafe) +
							(unsafe.type === "response.completed" ? "" : completedEvent()),
					);
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess);
			expect(response.status).toBe(502);
			expect(await response.text()).toBe(
				'{"error":{"message":"Model request failed"}}',
			);
		},
	);
	it("does not let an extra item mask completed output credential fragments", async () => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({
						type: "response.completed",
						item: {
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: "benign" }],
						},
						response: {
							id: "response-a",
							status: "completed",
							output: [
								{
									type: "message",
									role: "assistant",
									content: [
										{ type: "output_text", text: credential.slice(0, 12) },
										{ type: "output_text", text: credential.slice(12) },
									],
								},
							],
						},
					}),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
	});
	it("does not concatenate protocol identifiers into semantic content", async () => {
		const valid = {
			type: "response.output_item.done",
			item: {
				type: "message",
				id: credential.slice(0, 12),
				role: "assistant",
				content: [{ type: "output_text", text: credential.slice(12) }],
			},
		};
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(event(valid) + completedEvent());
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(event(valid) + completedEvent());
	});
	it("preserves adjacent benign text parts without subsequence matching", async () => {
		const valid = {
			type: "response.output_item.done",
			item: {
				type: "message",
				role: "assistant",
				content: [
					{ type: "output_text", text: credential.slice(0, 12) },
					{ type: "output_text", text: "!" },
					{ type: "output_text", text: credential.slice(12) },
				],
			},
		};
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(event(valid) + completedEvent());
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(event(valid) + completedEvent());
	});
	it("bounds decoded tool argument nesting before native delivery", async () => {
		let nested: unknown = "ordinary";
		for (let i = 0; i < 34; i += 1) nested = { value: nested };
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					event({
						type: "response.output_item.done",
						item: {
							type: "function_call",
							name: "synthetic",
							call_id: "call-a",
							arguments: JSON.stringify(nested),
						},
					}) + completedEvent(),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
	});
	it.each(["message", "function_call", "custom_tool_call", "tool_search_call"])(
		"withholds credentials split across forwarded %s items",
		async (type) => {
			const itemEvent = (text: string) =>
				event({
					type: "response.output_item.done",
					item:
						type === "message"
							? {
									type,
									id: "item-a",
									role: "assistant",
									content: [{ type: "output_text", text }],
								}
							: type === "tool_search_call"
								? {
										type,
										id: "item-a",
										execution: "client",
										arguments: { text },
									}
								: {
										type,
										id: "item-a",
										name: "synthetic",
										call_id: "call-a",
										...(type === "function_call"
											? { arguments: JSON.stringify({ text }) }
											: { input: text }),
									},
				});
			const target = await listen(
				createServer(async (_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.write(itemEvent(credential.slice(0, 12)));
					await delay(5);
					response.write(
						event({
							type: "response.reasoning_text.delta",
							content_index: 0,
							delta: "unrelated!",
						}),
					);
					await delay(5);
					response.end(itemEvent(credential.slice(12)) + completedEvent());
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess);
			expect(response.status).toBe(502);
			expect(await response.text()).toBe(
				'{"error":{"message":"Model request failed"}}',
			);
		},
	);
	it("shares semantic protection across delta and completed item text", async () => {
		const target = await listen(
			createServer(async (_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					event({
						type: "response.output_text.delta",
						delta: credential.slice(0, 12),
					}),
				);
				await delay(5);
				response.end(
					event({
						type: "response.output_item.done",
						item: {
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: credential.slice(12) }],
						},
					}) + completedEvent(),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
	});
	it("does not add discarded completed output to the forwarded semantic stream", async () => {
		const first = event({
			type: "response.output_text.delta",
			delta: credential.slice(0, 12),
		});
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					first +
						event({
							type: "response.completed",
							response: {
								id: "response-synthetic",
								status: "completed",
								output: [
									{
										type: "message",
										role: "assistant",
										content: [
											{ type: "output_text", text: credential.slice(12) },
										],
									},
								],
							},
						}),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(first + completedEvent());
	});
	it("drops SSE comments without changing the validated event stream", async () => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(`: keepalive\n\n${completedEvent()}`);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(completedEvent());
	});

	it("rejects the wrong loopback token and caller-controlled paths before upstream contact", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.end();
			}),
		);
		const value = await transport(target);
		const unauthorized = await request(value.modelAccess, {
			headers: { authorization: "Bearer other-agent" },
		});
		expect(unauthorized.status).toBe(401);
		expect(await unauthorized.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
		const wrongPath = await fetch(`${value.modelAccess.endpoint}/arbitrary`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${value.modelAccess.credential}`,
			},
			body: "{}",
		});
		expect(wrongPath.status).toBe(404);
		await wrongPath.text();
		expect(calls).toBe(0);
	});

	it.each([
		["missing metadata", {}, null],
		[
			"malformed metadata",
			{
				"x-client-request-id": defaultNativeTurn.threadId,
				"x-codex-turn-metadata": "{not-json}",
			},
			null,
		],
		[
			"missing native IDs",
			{
				"x-client-request-id": defaultNativeTurn.threadId,
				"x-codex-turn-metadata": "{}",
			},
			null,
		],
		[
			"conflicting client request ID",
			{ "x-client-request-id": "other-thread" },
			defaultNativeTurn,
		],
	] as const)(
		"rejects %s before upstream contact",
		async (_name, headers, turn) => {
			let calls = 0;
			const target = await listen(
				createServer((_incoming, response) => {
					calls += 1;
					response.end();
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess, { headers }, turn);

			expect(response.status).toBe(400);
			expect(await response.text()).toBe(
				'{"error":{"message":"Model request failed"}}',
			);
			expect(calls).toBe(0);
		},
	);

	it.each([
		[undefined, "model"],
		["gzip", "model"],
		["zstd", "model"],
		[undefined, "effort"],
		["gzip", "effort"],
		["zstd", "effort"],
	] as const)(
		"keeps the admitted selection with %s encoding despite conflicting %s",
		async (encoding, conflict) => {
			const observed: string[] = [];
			const efforts: string[] = [];
			const target = await listen(
				createServer(async (incoming, response) => {
					const chunks: Buffer[] = [];
					for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
					const bytes = Buffer.concat(chunks);
					const decoded =
						incoming.headers["content-encoding"] === "gzip"
							? gunzipSync(bytes)
							: incoming.headers["content-encoding"] === "zstd"
								? zstdDecompressSync(bytes)
								: bytes;
					efforts.push(JSON.parse(decoded.toString()).reasoning.effort);
					observed.push(incoming.headers.authorization ?? "");
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const alternate = "option_b/synthetic-selected";
			const value = await openCodexModelTransport([
				{
					internalModel: selectedInternalModel,
					model: "synthetic-selected",
					endpoint: target,
					credential,
				},
				{
					internalModel: alternate,
					model: "synthetic-selected",
					endpoint: target,
					credential: "synthetic-alternate-credential",
				},
			]);
			close.push(value.close);
			admitTurn(value, defaultNativeTurn);
			const conflicting = value.beginTurnAdmission(
				Date.now() + 1_000,
				conflict === "model" ? alternate : selectedInternalModel,
				defaultNativeTurn.threadId,
				conflict === "effort" ? "low" : "high",
			);
			expect(value.recognizeTurn(conflicting, defaultNativeTurn)).toBe(true);
			expect(value.registerTurn(conflicting, defaultNativeTurn)).toBe(false);
			const body = Buffer.from(JSON.stringify({ model: alternate }));
			const rejected = await request(value.modelAccess, {
				body:
					encoding === "gzip"
						? gzipSync(body)
						: encoding === "zstd"
							? zstdCompressSync(body)
							: body,
				headers: encoding ? { "content-encoding": encoding } : {},
			});
			expect(rejected.status).toBe(400);
			expect(await rejected.text()).toBe(
				'{"error":{"message":"Model request failed"}}',
			);
			expect(observed).toEqual([]);
			// Recovery can reauthorize the same still-running Turn with its original model.
			admitTurn(value, defaultNativeTurn);
			const accepted = await request(value.modelAccess);
			expect(accepted.status).toBe(200);
			await accepted.text();
			expect(observed).toEqual([`Bearer ${credential}`]);
			expect(efforts).toEqual(["high"]);
		},
	);

	it("rejects an admission for an unconfigured model before recognition", async () => {
		const target = await listen(
			createServer((_incoming, response) => response.end()),
		);
		const value = await transport(target, false);
		const admission = value.beginTurnAdmission(
			Date.now() + 1_000,
			"unknown/model",
			defaultNativeTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(admission, defaultNativeTurn)).toBe(false);
		expect(value.registerTurn(admission, defaultNativeTurn)).toBe(false);
	});

	it("waits for native lifecycle admission when HTTP arrives before JSON-RPC", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, false);
		const admission = value.beginTurnAdmission(
			Date.now() + 1_000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
		);
		const pending = request(value.modelAccess);
		await delay(25);
		expect(calls).toBe(0);

		expect(value.recognizeTurn(admission, defaultNativeTurn)).toBe(true);
		expect(value.registerTurn(admission, defaultNativeTurn)).toBe(true);
		const response = await pending;
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(completedEvent());
		expect(calls).toBe(1);
	});

	it.each([
		"abandon",
		"expire",
		"cancel",
		"close",
		"other-turn",
		"ambiguous",
	] as const)(
		"rejects a parked request on %s without borrowing a later admission",
		async (failure) => {
			let calls = 0;
			const target = await listen(
				createServer((_incoming, response) => {
					calls += 1;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const value = await transport(target, false);
			const admission = value.beginTurnAdmission(
				Date.now() + (failure === "expire" ? 100 : 5_000),
				selectedInternalModel,
				defaultNativeTurn.threadId,
				"high",
			);
			let settled = false;
			const pending = request(value.modelAccess).then(
				(response) => {
					settled = true;
					return response;
				},
				(error: unknown) => {
					if (failure !== "cancel" && failure !== "close") throw error;
					settled = true;
					return undefined;
				},
			);
			await delay(25);
			expect(settled).toBe(false);
			expect(calls).toBe(0);
			if (failure === "abandon") value.abandonTurnAdmission(admission);
			if (failure === "cancel") await value.cancelTurn(defaultNativeTurn);
			if (failure === "close") await value.close();
			if (failure === "other-turn")
				expect(
					value.recognizeTurn(admission, {
						...defaultNativeTurn,
						turnId: "different-turn",
					}),
				).toBe(true);
			if (failure === "ambiguous") {
				const second = value.beginTurnAdmission(
					Date.now() + 5_000,
					selectedInternalModel,
					defaultNativeTurn.threadId,
					"high",
				);
				value.abandonTurnAdmission(second);
				expect(value.recognizeTurn(admission, defaultNativeTurn)).toBe(true);
				expect(value.registerTurn(admission, defaultNativeTurn)).toBe(true);
			}
			const rejected = await pending;
			if (rejected) {
				expect(rejected.status).toBe(409);
				await rejected.text();
			}
			value.abandonTurnAdmission(admission);
			if (failure !== "cancel" && failure !== "close") {
				admitTurn(value, defaultNativeTurn);
				const accepted = await request(value.modelAccess);
				expect(accepted.status).toBe(200);
				await accepted.text();
				expect(calls).toBe(1);
			} else expect(calls).toBe(0);
		},
	);

	it("rejects an unknown Thread despite another Thread's pending admission", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.end();
			}),
		);
		const value = await transport(target, false);
		const admission = value.beginTurnAdmission(
			Date.now() + 5_000,
			selectedInternalModel,
			"another-thread",
			"high",
		);
		const rejected = await request(value.modelAccess);
		expect(rejected.status).toBe(409);
		await rejected.text();
		expect(value.recognizeTurn(admission, defaultNativeTurn)).toBe(false);
		expect(calls).toBe(0);
	});

	it("rejects a well-formed but unknown native Turn", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.end();
			}),
		);
		const value = await transport(target, false);
		const response = await request(value.modelAccess);

		expect(response.status).toBe(409);
		expect(await response.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
		expect(calls).toBe(0);
	});

	it("blocks an expired recognized Turn without affecting another Thread", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, false);
		const expiringTurn = { threadId: "thread-expiring", turnId: "turn-one" };
		const unrelatedTurn = { threadId: "thread-unrelated", turnId: "turn-one" };
		const deadline = Date.now() + 50;
		const admission = value.beginTurnAdmission(
			deadline,
			selectedInternalModel,
			expiringTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(admission, expiringTurn)).toBe(true);
		const expiringRequest = request(value.modelAccess, {}, expiringTurn);
		admitTurn(value, unrelatedTurn);

		const unrelatedResponse = await request(
			value.modelAccess,
			{},
			unrelatedTurn,
		);
		expect(unrelatedResponse.status).toBe(200);
		expect(await unrelatedResponse.text()).toBe(completedEvent());
		const expiredResponse = await expiringRequest;
		expect(expiredResponse.status).toBe(409);
		// The HTTP waiter's timer can settle before the wall-clock deadline.
		// Check late admission with that original absolute deadline reached.
		const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
		try {
			expect(value.registerTurn(admission, expiringTurn)).toBe(false);
			expect(value.recognizeTurn(admission, expiringTurn)).toBe(false);
			const lateResponse = await request(value.modelAccess, {}, expiringTurn);
			expect(lateResponse.status).toBe(409);
			expect(calls).toBe(1);
		} finally {
			clock.mockRestore();
		}
	});

	it("never reuses concurrent pending admissions after cancellation", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, false);
		const firstAdmission = value.beginTurnAdmission(
			Date.now() + 5_000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
		);
		const secondAdmission = value.beginTurnAdmission(
			Date.now() + 5_000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(firstAdmission, defaultNativeTurn)).toBe(true);
		expect(value.recognizeTurn(secondAdmission, defaultNativeTurn)).toBe(true);

		await value.cancelTurn(defaultNativeTurn);

		expect(value.registerTurn(firstAdmission, defaultNativeTurn)).toBe(false);
		expect(value.registerTurn(secondAdmission, defaultNativeTurn)).toBe(false);
		expect(value.recognizeTurn(firstAdmission, defaultNativeTurn)).toBe(false);
		const freshAdmission = value.beginTurnAdmission(
			Date.now() + 5_000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(freshAdmission, defaultNativeTurn)).toBe(false);
		expect(value.registerTurn(freshAdmission, defaultNativeTurn)).toBe(false);
		const late = await request(value.modelAccess);
		expect(late.status).toBe(409);
		expect(calls).toBe(0);
	});

	it("never reuses an abandoned admission", async () => {
		const target = await listen(
			createServer((_incoming, response) => response.end()),
		);
		const value = await transport(target, false);
		const admission = value.beginTurnAdmission(
			Date.now() + 5_000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
		);

		value.abandonTurnAdmission(admission);

		expect(value.recognizeTurn(admission, defaultNativeTurn)).toBe(false);
		expect(value.registerTurn(admission, defaultNativeTurn)).toBe(false);
	});

	it("allows a fresh capability after provisional recognition was abandoned", async () => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await transport(target, false);
		const provisional = value.beginTurnAdmission(
			Date.now() + 1_000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(provisional, defaultNativeTurn)).toBe(true);
		value.abandonTurnAdmission(provisional);
		admitTurn(value, defaultNativeTurn);
		const response = await request(value.modelAccess);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(completedEvent());
	});

	it.each([
		[401, "application/json", 401],
		[403, "application/json", 403],
		[503, "application/json", 502],
		[302, "text/event-stream", 502],
		[200, "application/json", 502],
	] as const)(
		"normalizes provider HTTP %s with content type %s",
		async (status, contentType, expectedStatus) => {
			let calls = 0;
			const target = await listen(
				createServer((_incoming, response) => {
					calls += 1;
					response.writeHead(status, {
						"content-type": contentType,
						location: `/private/${sensitiveMarker}`,
						"x-private": credential,
					});
					response.end(JSON.stringify({ error: { message: sensitiveMarker } }));
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess);
			const text = await response.text();
			expect(response.status).toBe(expectedStatus);
			expect(text).toBe('{"error":{"message":"Model request failed"}}');
			expect(text).not.toContain(sensitiveMarker);
			expect(response.headers.has("location")).toBe(false);
			expect(response.headers.has("x-private")).toBe(false);
			expect(calls).toBe(1);
		},
	);

	it.each(["response.failed", "response.incomplete", "error"])(
		"suppresses a sensitive HTTP-200 %s event",
		async (type) => {
			const target = await listen(
				createServer((_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(
						event({
							type,
							error: { message: `${sensitiveMarker}:${credential}` },
						}),
					);
				}),
			);
			const value = await transport(target);
			const response = await request(value.modelAccess);
			const text = await response.text();
			expect(response.status).toBe(502);
			expect(text).toBe('{"error":{"message":"Model request failed"}}');
			expect(text).not.toContain(sensitiveMarker);
			expect(text).not.toContain(credential);
		},
	);

	it("replaces a failure after safe events with a sanitized SSE error", async () => {
		let sendFailure: (() => void) | undefined;
		const ready = new Promise<void>((resolve) => {
			sendFailure = resolve;
		});
		const target = await listen(
			createServer(async (_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(event({ type: "response.created", response: {} }));
				await ready;
				response.end(
					event({
						type: "response.failed",
						error: { message: sensitiveMarker },
					}),
				);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		sendFailure?.();
		const text = await response.text();
		expect(response.status).toBe(200);
		expect(text).toContain('"type":"response.created"');
		expect(text).toContain(
			'"type":"error","code":"server_error","message":"Model request failed"',
		);
		expect(text).not.toContain(sensitiveMarker);
	});

	it.each([
		["malformed", "data: {not-json}\n\n"],
		[
			"oversized",
			`data: ${JSON.stringify({
				type: "response.output_text.delta",
				delta: "x".repeat(1024 * 1024),
			})}\n\n`,
		],
		[
			"oversized raw reasoning completion",
			`data: ${JSON.stringify({
				type: "response.reasoning_text.done",
				item_id: "reasoning-item",
				content_index: 0,
				text: "x".repeat(1024 * 1024),
			})}\n\n${completedEvent()}`,
		],
		["unterminated", completedEvent().trimEnd()],
		[
			"post-terminal",
			`${completedEvent()}${event({
				type: "response.output_text.delta",
				delta: sensitiveMarker,
			})}`,
		],
	] as const)("rejects a %s SSE stream", async (_name, stream) => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(stream);
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		const text = await response.text();
		expect(response.status).toBe(502);
		expect(text).toBe('{"error":{"message":"Model request failed"}}');
		expect(text).not.toContain(sensitiveMarker);
	});

	it("cancels only the exact native Turn and rejects its late requests", async () => {
		const firstTurn = { threadId: "thread-one", turnId: "turn-one" };
		const otherTurn = { threadId: "thread-two", turnId: "turn-one" };
		const laterTurn = { threadId: "thread-one", turnId: "turn-two" };
		const streams = new Map<
			string,
			{ response: ServerResponse; closed: boolean }
		>();
		const target = await listen(
			createServer(async (incoming, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
				const tag = JSON.parse(Buffer.concat(chunks).toString()).tag as string;
				const stream = { response, closed: false };
				streams.set(tag, stream);
				response.once("close", () => {
					stream.closed = true;
				});
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(event({ type: "response.created", response: {} }));
			}),
		);
		const value = await transport(target, false);
		const cancelledAdmission = value.beginTurnAdmission(
			Date.now() + 1_000,
			selectedInternalModel,
			firstTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(cancelledAdmission, firstTurn)).toBe(true);
		expect(value.registerTurn(cancelledAdmission, firstTurn)).toBe(true);
		admitTurn(value, otherTurn);
		const firstResponsePromise = request(
			value.modelAccess,
			{
				body: JSON.stringify({ model: selectedInternalModel, tag: "first" }),
			},
			firstTurn,
		);
		const otherResponsePromise = request(
			value.modelAccess,
			{
				body: JSON.stringify({ model: selectedInternalModel, tag: "other" }),
			},
			otherTurn,
		);
		await vi.waitFor(() => expect(streams.size).toBe(2));
		const [firstResponse, otherResponse] = await Promise.all([
			firstResponsePromise,
			otherResponsePromise,
		]);

		await value.cancelTurn(firstTurn);
		await vi.waitFor(() => expect(streams.get("first")?.closed).toBe(true));
		expect(streams.get("other")?.closed).toBe(false);
		await firstResponse.body?.cancel().catch(() => {});
		streams.get("other")?.response.end(completedEvent());
		expect(await otherResponse.text()).toContain('"type":"response.completed"');

		const late = await request(value.modelAccess, {}, firstTurn);
		expect(late.status).toBe(409);
		expect(await late.text()).toBe(
			'{"error":{"message":"Model request failed"}}',
		);
		expect(value.registerTurn(cancelledAdmission, firstTurn)).toBe(false);
		expect(value.recognizeTurn(cancelledAdmission, firstTurn)).toBe(false);
		const reused = value.beginTurnAdmission(
			Date.now() + 1_000,
			selectedInternalModel,
			firstTurn.threadId,
			"high",
		);
		expect(value.recognizeTurn(reused, firstTurn)).toBe(false);
		expect(value.registerTurn(reused, firstTurn)).toBe(false);

		admitTurn(value, laterTurn);
		const laterResponsePromise = request(
			value.modelAccess,
			{
				body: JSON.stringify({ model: selectedInternalModel, tag: "later" }),
			},
			laterTurn,
		);
		await vi.waitFor(() => expect(streams.has("later")).toBe(true));
		streams.get("later")?.response.end(completedEvent());
		const laterResponse = await laterResponsePromise;
		expect(laterResponse.status).toBe(200);
		expect(await laterResponse.text()).toContain('"type":"response.completed"');
	});

	it("finishes exact-Turn cancellation while its request body is still open", async () => {
		let calls = 0;
		const target = await listen(
			createServer((_incoming, response) => {
				calls += 1;
				response.end();
			}),
		);
		const value = await transport(target);
		const client = httpRequest(`${value.modelAccess.endpoint}/responses`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${value.modelAccess.credential}`,
				"content-length": String(1024 * 1024),
				expect: "100-continue",
				"x-client-request-id": defaultNativeTurn.threadId,
				"x-codex-turn-metadata": JSON.stringify({
					thread_id: defaultNativeTurn.threadId,
					turn_id: defaultNativeTurn.turnId,
				}),
			},
		});
		client.on("error", () => {});
		const continued = once(client, "continue");
		const closed = new Promise<void>((resolve) =>
			client.once("close", resolve),
		);
		client.flushHeaders();
		await continued;
		client.write(`{"model":"${selectedInternalModel}","input":"`);
		await delay(25);

		await expect(
			Promise.race([
				value.cancelTurn(defaultNativeTurn),
				delay(1_000).then(() => Promise.reject(new Error("cancel timeout"))),
			]),
		).resolves.toBeUndefined();
		await closed;
		expect(calls).toBe(0);
	});

	it("aborts the upstream request when the native client cancels", async () => {
		let contacted: (() => void) | undefined;
		let upstreamClosed: (() => void) | undefined;
		const contactedPromise = new Promise<void>((resolve) => {
			contacted = resolve;
		});
		const upstreamClosedPromise = new Promise<void>((resolve) => {
			upstreamClosed = resolve;
		});
		const target = await listen(
			createServer((_incoming, response) => {
				contacted?.();
				response.once("close", () => upstreamClosed?.());
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(event({ type: "response.created", response: {} }));
			}),
		);
		const value = await transport(target);
		const controller = new AbortController();
		const response = await request(value.modelAccess, {
			signal: controller.signal,
		});
		await contactedPromise;
		controller.abort();
		await response.body?.cancel().catch(() => {});
		await vi.waitFor(() =>
			expect(upstreamClosedPromise).resolves.toBeUndefined(),
		);
	});

	it("normalizes an upstream stream abort", async () => {
		const target = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(event({ type: "response.created", response: {} }));
				void delay(10).then(() => response.socket?.destroy());
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		const text = await response.text();
		expect(response.status).toBe(200);
		expect(text).toContain("Model request failed");
		expect(text).not.toContain(sensitiveMarker);
	});

	it("aborts active upstream work and revokes the token on close", async () => {
		let contacted: (() => void) | undefined;
		let upstreamClosed: (() => void) | undefined;
		const contactedPromise = new Promise<void>((resolve) => {
			contacted = resolve;
		});
		const upstreamClosedPromise = new Promise<void>((resolve) => {
			upstreamClosed = resolve;
		});
		const target = await listen(
			createServer((_incoming, response) => {
				contacted?.();
				response.once("close", () => upstreamClosed?.());
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(event({ type: "response.created", response: {} }));
			}),
		);
		const value = await transport(target);
		const response = await request(value.modelAccess);
		await contactedPromise;
		await value.close();
		await response.body?.cancel().catch(() => {});
		await expect(upstreamClosedPromise).resolves.toBeUndefined();
		await expect(request(value.modelAccess)).rejects.toThrow();
	});
});

it("revokes late admission before draining only the target Thread", async () => {
	const responses: import("node:http").ServerResponse[] = [];
	const closed: boolean[] = [];
	const target = await listen(
		createServer((_req, res) => {
			const i = responses.length;
			responses.push(res);
			closed.push(false);
			res.once("close", () => {
				closed[i] = true;
			});
			if (i === 0) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(event({ type: "response.created", response: {} }));
			}
		}),
	);
	const value = await transport(target);
	const other = {
		threadId: "independent-thread",
		turnId: defaultNativeTurn.turnId,
	};
	admitTurn(value, other);
	const first = await request(value.modelAccess);
	const second = request(value.modelAccess, {}, other);
	await vi.waitFor(() => expect(responses).toHaveLength(2));
	value.revokeTurn(defaultNativeTurn);
	expect(closed).toEqual([false, false]);
	const late = await request(value.modelAccess);
	expect(late.status).toBe(409);
	expect(responses).toHaveLength(2);
	expect(closed).toEqual([false, false]);
	await value.cancelTurn(defaultNativeTurn);
	await vi.waitFor(() => expect(closed[0]).toBe(true));
	expect(closed[1]).toBe(false);
	responses[1]?.writeHead(200, { "content-type": "text/event-stream" });
	responses[1]?.end(completedEvent());
	expect(await (await second).text()).toContain("response.completed");
	await first.body?.cancel().catch(() => {});
});

it("fences an admitted request whose body completes after revocation", async () => {
	let calls = 0;
	const target = await listen(
		createServer((_req, res) => {
			calls++;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(completedEvent());
		}),
	);
	const value = await transport(target);
	expect(() => value.assertSessionIdle()).not.toThrow();
	let reading!: () => void;
	const bodyReading = new Promise<void>((resolve) => {
		reading = resolve;
	});
	const iterate = IncomingMessage.prototype[Symbol.asyncIterator];
	const spy = vi
		.spyOn(IncomingMessage.prototype, Symbol.asyncIterator)
		.mockImplementation(function (this: IncomingMessage) {
			if (this.url === "/responses") reading();
			return iterate.call(this);
		});
	const body = JSON.stringify({ model: selectedInternalModel });
	const client = httpRequest(`${value.modelAccess.endpoint}/responses`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${value.modelAccess.credential}`,
			"content-length": Buffer.byteLength(body),
			"x-client-request-id": defaultNativeTurn.threadId,
			"x-codex-turn-metadata": JSON.stringify({
				thread_id: defaultNativeTurn.threadId,
				turn_id: defaultNativeTurn.turnId,
			}),
		},
	});
	const received = new Promise<number | undefined>((resolve, reject) => {
		client.once("response", (response) => {
			response.resume();
			response.once("end", () => resolve(response.statusCode));
		});
		client.once("error", reject);
	});
	try {
		client.write(body.slice(0, 1));
		await bodyReading;
		expect(() => value.assertSessionIdle()).toThrow(
			"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
		);
		value.revokeTurn(defaultNativeTurn);
		client.end(body.slice(1));
		expect(await received).toBe(409);
		expect(calls).toBe(0);
	} finally {
		spy.mockRestore();
		client.destroy();
	}
});

it("binds HTTP credentials to the owning Conversation before touching foreign admission", async () => {
	let upstreamCalls = 0;
	const observed: string[] = [];
	const target = await listen(
		createServer((_request, response) => {
			upstreamCalls++;
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(completedEvent());
		}),
	);
	const value = await openProductionModelTransport(
		[
			{
				internalModel: selectedInternalModel,
				model: "synthetic-selected",
				endpoint: target,
				credential,
			},
		],
		{
			beforeRequest: async (context) => {
				observed.push(context.conversationKey);
				return { started: async () => {}, finish: async () => {} };
			},
		},
	);
	close.push(value.close);
	const owner = "a".repeat(64);
	const sibling = "b".repeat(64);
	const ownerAccess = value.modelAccessFor(owner);
	const siblingAccess = value.modelAccessFor(sibling);
	expect(siblingAccess.credential).not.toBe(ownerAccess.credential);
	value.bindThread(owner, defaultNativeTurn.threadId);
	const admission = value.beginTurnAdmission(
		Date.now() + 5000,
		selectedInternalModel,
		defaultNativeTurn.threadId,
		"high",
		owner,
	);
	const turn = { ...defaultNativeTurn, conversationKey: owner };
	expect(value.recognizeTurn(admission, turn)).toBe(true);
	expect(value.registerTurn(admission, turn)).toBe(true);
	// Even valid foreign IDs, parent metadata and malformed body cannot revoke
	// another process's actual admission or create a model intent for it.
	const forged = await request(siblingAccess, {
		body: "{",
		headers: {
			"x-codex-parent-thread-id": defaultNativeTurn.threadId,
		},
	});
	expect(forged.status).toBe(403);
	await forged.text();
	expect(upstreamCalls).toBe(0);
	expect(observed).toEqual([]);
	const accepted = await request(ownerAccess);
	expect(accepted.status).toBe(200);
	await accepted.text();
	expect(upstreamCalls).toBe(1);
	expect(observed).toEqual([owner]);
	value.revokeConversationAccess(owner);
	const retired = await request(ownerAccess);
	expect(retired.status).toBe(401);
	await retired.text();
	expect(upstreamCalls).toBe(1);
});

it("partitions identical native IDs and cancellation between Conversation processes", async () => {
	const observed: string[] = [];
	const target = await listen(
		createServer((_request, response) => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(completedEvent());
		}),
	);
	const value = await openProductionModelTransport(
		[
			{
				internalModel: selectedInternalModel,
				model: "synthetic-selected",
				endpoint: target,
				credential,
			},
		],
		{
			beforeRequest: async (context) => {
				observed.push(context.conversationKey);
				return { started: async () => {}, finish: async () => {} };
			},
		},
	);
	close.push(value.close);
	const first = "c".repeat(64);
	const second = "d".repeat(64);
	const accesses = [first, second].map((key) => {
		const access = value.modelAccessFor(key);
		value.bindThread(key, defaultNativeTurn.threadId);
		const admission = value.beginTurnAdmission(
			Date.now() + 5000,
			selectedInternalModel,
			defaultNativeTurn.threadId,
			"high",
			key,
		);
		const turn = { ...defaultNativeTurn, conversationKey: key };
		expect(value.recognizeTurn(admission, turn)).toBe(true);
		expect(value.registerTurn(admission, turn)).toBe(true);
		return access;
	});
	const [firstAccess, secondAccess] = accesses;
	if (!firstAccess || !secondAccess) throw new Error("missing process access");
	await value.cancelTurn({ ...defaultNativeTurn, conversationKey: first });
	const cancelled = await request(firstAccess);
	expect(cancelled.status).toBe(409);
	await cancelled.text();
	const live = await request(secondAccess);
	expect(live.status).toBe(200);
	await live.text();
	expect(observed).toEqual([second]);
	const renewed = value.modelAccessFor(first);
	expect(renewed.credential).toBe(firstAccess.credential);
	value.revokeConversationAccess(first);
	const reopened = value.modelAccessFor(first);
	expect(reopened.credential).not.toBe(renewed.credential);
	expect((await request(renewed)).status).toBe(401);
	expect((await request(reopened)).status).toBe(403);
});

it("revokes recognized but not yet registered admissions with Conversation access", async () => {
	const value = await openProductionModelTransport(
		[
			{
				internalModel: selectedInternalModel,
				model: "synthetic-selected",
				endpoint: "http://127.0.0.1:1",
				credential,
			},
		],
		testObserver,
	);
	close.push(value.close);
	const conversationKey = "e".repeat(64);
	const threadId = "thread-recognized";
	const turn = {
		conversationKey,
		threadId,
		turnId: "turn-recognized",
	};
	value.modelAccessFor(conversationKey);
	value.bindThread(conversationKey, threadId);
	const admission = value.beginTurnAdmission(
		Date.now() + 5000,
		selectedInternalModel,
		threadId,
		"high",
		conversationKey,
	);
	expect(value.recognizeTurn(admission, turn)).toBe(true);
	value.revokeConversationAccess(conversationKey);
	expect(value.registerTurn(admission, turn)).toBe(false);
});

it("evicts the oldest idle Conversation access at the bounded capacity", async () => {
	const value = await openProductionModelTransport(
		[
			{
				internalModel: selectedInternalModel,
				model: "synthetic-selected",
				endpoint: "http://127.0.0.1:1",
				credential,
			},
		],
		testObserver,
	);
	close.push(value.close);
	const first = "f".repeat(64);
	const accesses = [first];
	for (let index = 1; index < 1024; index++)
		accesses.push(index.toString(16).padStart(64, "0"));
	const firstAccess = value.modelAccessFor(first);
	for (const conversationKey of accesses.slice(1))
		value.modelAccessFor(conversationKey);
	const replacement = value.modelAccessFor("e".repeat(64));
	expect(replacement.credential).toBeTruthy();
	// Eviction invalidates only the idle credential; no active request is
	// evicted, and the conversation can acquire a fresh credential later.
	expect((await request(firstAccess)).status).toBe(401);
	const reopened = value.modelAccessFor(first);
	expect(reopened.credential).not.toBe(firstAccess.credential);
});

it("retains access for an admitted native Turn while capacity fills", async () => {
	const value = await openProductionModelTransport(
		[
			{
				internalModel: selectedInternalModel,
				model: "synthetic-selected",
				endpoint: "http://127.0.0.1:1",
				credential,
			},
		],
		testObserver,
	);
	close.push(value.close);
	const first = "f".repeat(64);
	const firstAccess = value.modelAccessFor(first);
	const turn = {
		conversationKey: first,
		threadId: "thread-live",
		turnId: "turn-live",
	};
	value.bindThread(first, turn.threadId);
	const admission = value.beginTurnAdmission(
		Date.now() + 5000,
		selectedInternalModel,
		"thread-live",
		"high",
		first,
	);
	expect(value.recognizeTurn(admission, turn)).toBe(true);
	expect(value.registerTurn(admission, turn)).toBe(true);
	for (let index = 1; index < 1024; index++)
		value.modelAccessFor(index.toString(16).padStart(64, "0"));
	// The admitted Turn keeps its credential and native thread binding alive;
	// an unrelated Conversation cannot evict it at the access limit.
	value.modelAccessFor("e".repeat(64));
	expect(value.modelAccessFor(first)).toEqual(firstAccess);
});

it("keeps a bound idle process credential usable for its next Turn at capacity", async () => {
	let upstreamCalls = 0;
	const target = await listen(
		createServer((_request, response) => {
			upstreamCalls++;
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(completedEvent());
		}),
	);
	const authorize = vi.fn(testObserver.beforeRequest);
	const value = await openProductionModelTransport(
		[
			{
				internalModel: selectedInternalModel,
				model: "synthetic-selected",
				endpoint: target,
				credential,
			},
		],
		{ beforeRequest: authorize },
	);
	close.push(value.close);
	const conversationKey = "f".repeat(64);
	const access = value.modelAccessFor(conversationKey);
	const turn = {
		conversationKey,
		threadId: "thread-live",
		turnId: "turn-next",
	};
	value.bindThread(conversationKey, turn.threadId);
	for (let index = 1; index < 1024; index++) {
		const key = index.toString(16).padStart(64, "0");
		value.modelAccessFor(key);
		value.bindThread(key, "thread-bound");
	}
	expect
		.soft(() => value.modelAccessFor("e".repeat(64)))
		.toThrow("RUNTIME_MODEL_ACCESS_CAPACITY");
	// The Driver touches access and binds the thread on the next Turn, but a
	// surviving native process still authenticates with its launch credential.
	expect
		.soft(
			value.modelAccessFor(conversationKey).credential === access.credential,
		)
		.toBe(true);
	value.bindThread(conversationKey, turn.threadId);
	const admission = value.beginTurnAdmission(
		Date.now() + 5000,
		selectedInternalModel,
		turn.threadId,
		"high",
		conversationKey,
	);
	expect(value.recognizeTurn(admission, turn)).toBe(true);
	expect(value.registerTurn(admission, turn)).toBe(true);
	const response = await request(access, {}, turn);
	expect.soft(response.status).toBe(200);
	await response.text();
	expect.soft(upstreamCalls).toBe(1);
	expect.soft(authorize).toHaveBeenCalledTimes(1);
	value.revokeConversationAccess(conversationKey);
	const retired = await request(access, {}, turn);
	expect(retired.status).toBe(401);
	await retired.text();
	expect(() => value.modelAccessFor("e".repeat(64))).not.toThrow();
});

it.each(["explicit access revoke", "LRU eviction"] as const)(
	"retains cancelled Turn revocation across %s of Conversation access",
	async (retirement) => {
		let upstreamCalls = 0;
		const target = await listen(
			createServer((_request, response) => {
				upstreamCalls++;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const value = await openProductionModelTransport(
			[
				{
					internalModel: selectedInternalModel,
					model: "synthetic-selected",
					endpoint: target,
					credential,
				},
			],
			testObserver,
		);
		close.push(value.close);
		const conversationKey = "a".repeat(64);
		const threadId = "thread-cancelled";
		const cancelledTurn = {
			conversationKey,
			threadId,
			turnId: "turn-cancelled",
		};
		const firstAccess = value.modelAccessFor(conversationKey);
		value.bindThread(conversationKey, threadId);
		const admission = value.beginTurnAdmission(
			Date.now() + 5000,
			selectedInternalModel,
			threadId,
			"high",
			conversationKey,
		);
		expect(value.recognizeTurn(admission, cancelledTurn)).toBe(true);
		expect(value.registerTurn(admission, cancelledTurn)).toBe(true);
		await value.cancelTurn(cancelledTurn);
		if (retirement === "explicit access revoke") {
			value.revokeConversationAccess(conversationKey);
		} else {
			// Only an unbound entry is idle: retire the native process first, then
			// exercise eviction of access prepared for its eventual replacement.
			value.revokeConversationAccess(conversationKey);
			const unbound = value.modelAccessFor(conversationKey);
			for (let index = 1; index < 1024; index++)
				value.modelAccessFor(index.toString(16).padStart(64, "0"));
			expect(() => value.modelAccessFor("b".repeat(64))).not.toThrow();
			const evicted = await request(unbound, {}, cancelledTurn);
			expect(evicted.status).toBe(401);
			await evicted.text();
		}
		const reopened = value.modelAccessFor(conversationKey);
		expect(reopened.credential).not.toBe(firstAccess.credential);
		const retired = await request(firstAccess, {}, cancelledTurn);
		expect(retired.status).toBe(401);
		await retired.text();

		value.bindThread(conversationKey, threadId);
		const freshAdmission = value.beginTurnAdmission(
			Date.now() + 5000,
			selectedInternalModel,
			threadId,
			"high",
			conversationKey,
		);
		expect.soft(value.recognizeTurn(freshAdmission, cancelledTurn)).toBe(false);
		expect.soft(value.registerTurn(freshAdmission, cancelledTurn)).toBe(false);
		const late = await request(reopened, {}, cancelledTurn);
		expect.soft(late.status).toBe(409);
		await late.text();
		expect.soft(upstreamCalls).toBe(0);

		const nextTurn = { ...cancelledTurn, turnId: "turn-next" };
		const nextAdmission = value.beginTurnAdmission(
			Date.now() + 5000,
			selectedInternalModel,
			threadId,
			"high",
			conversationKey,
		);
		expect(value.recognizeTurn(nextAdmission, nextTurn)).toBe(true);
		expect(value.registerTurn(nextAdmission, nextTurn)).toBe(true);
		const live = await request(reopened, {}, nextTurn);
		expect(live.status).toBe(200);
		await live.text();
		expect(upstreamCalls).toBe(1);
	},
);

describe("original model request drain", () => {
	it.each(["none", "always", "first"] as const)(
		"joins pending original outcome persistence before drain, failure=%s",
		async (failureMode) => {
			const failure = failureMode !== "none";
			const outcomes: CodexModelRequestOutcome[] = [];
			const endpoint = await listen(
				createServer((_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const value = await transport(endpoint, true, {
				beforeRequest: async () => ({
					started: async () => {},
					finish: async (outcome) => {
						outcomes.push(outcome);
						entered.resolve();
						await release.promise;
						if (failureMode === "always" || (failure && outcomes.length === 1))
							throw new Error("store failed");
					},
				}),
			});
			const pending = request(value.modelAccess).then(
				(response) => response.text(),
				() => "closed",
			);
			await entered.promise;
			let drained = false;
			const draining = value.drainTurn(defaultNativeTurn).then(() => {
				drained = true;
			});
			const checked = failure
				? expect(draining).rejects.toThrow("RUNTIME_MODEL_DRAIN_FAILED")
				: expect(draining).resolves.toBeUndefined();
			try {
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(drained).toBe(false);
			} finally {
				release.resolve();
			}
			await checked;
			await pending;
			if (failureMode === "first") {
				expect(outcomes.map(({ phase }) => phase)).toEqual([
					"succeeded",
					"unknown",
				]);
			}
			const retry = await request(value.modelAccess);
			expect(retry.status).toBe(409);
			await retry.text();
			if (failure) {
				await expect(
					value.cancelTurn(defaultNativeTurn),
				).resolves.toBeUndefined();
				await expect(value.drainTurn(defaultNativeTurn)).rejects.toThrow(
					"RUNTIME_MODEL_DRAIN_FAILED",
				);
			}
		},
	);
});

describe("Codex model started persistence guard", () => {
	it.each([
		["before started", "resolved"],
		["before started", "rejected"],
		["after started", "resolved"],
		["after started", "rejected"],
	] as const)(
		"rejects an asynchronous Driver guard %s (%s Promise) without invoking the provider",
		async (boundary, outcome) => {
			let calls = 0;
			const endpoint = await listen(
				createServer((_incoming, response) => {
					calls++;
					response.end();
				}),
			);
			let started = false;
			const finish = vi.fn(async () => {});
			const value = await transport(endpoint, true, {
				beforeRequest: async () => ({
					assertCurrent: () => {
						if (boundary === "before started" || started)
							return outcome === "resolved"
								? Promise.resolve()
								: Promise.reject(new Error("mistaken async guard"));
					},
					started: async () => {
						started = true;
					},
					finish,
				}),
			});
			const response = await request(value.modelAccess);
			await response.text();
			expect(response.status).not.toBe(200);
			expect(calls).toBe(0);
			expect(finish).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "failed",
					failureCode: "request_not_started",
				}),
			);
		},
	);
	it.each([
		"Driver guard invalidation",
		"Turn revoke",
		"process revoke",
	] as const)(
		"rechecks %s after the original durable started await",
		async (mode) => {
			let calls = 0;
			const endpoint = await listen(
				createServer((_incoming, response) => {
					calls++;
					response.end();
				}),
			);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let revoked = false;
			const finish = vi.fn(async () => {});
			const value = await transport(endpoint, true, {
				beforeRequest: async () => ({
					assertCurrent: () => {
						if (revoked) throw new Error("revoked");
					},
					started: async () => {
						entered.resolve();
						await release.promise;
					},
					finish,
				}),
			});
			const pending = request(value.modelAccess).then(
				async (response) => {
					await response.text();
					return response.status;
				},
				() => 0,
			);
			await entered.promise;
			if (mode === "Driver guard invalidation") revoked = true;
			else if (mode === "Turn revoke") value.revokeTurn(defaultNativeTurn);
			else value.revokeConversationAccess(testConversationKey);
			release.resolve();
			expect(await pending).not.toBe(200);
			expect(calls).toBe(0);
			expect(finish).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "failed",
					failureCode: "request_not_started",
				}),
			);
		},
	);
});

it.each([
	"approved",
	"omitted-final-call",
	"hosted-search",
	"32 completed calls",
	"33rd start rejected",
] as const)(
	"binds the candidate's local Codex search and complete tool result (%s)",
	async (scenario) => {
		const alias = `mcp_${"a".repeat(32)}`;
		const namespace = "mcp__agent_infra_connection";
		const search = {
			type: "tool_search_call",
			id: "search-fixture",
			execution: scenario === "hosted-search" ? "server" : "client",
			arguments: { query: "read current" },
		};
		const item = {
			type: "function_call",
			id: "fixture-call-item",
			call_id: "fixture-original-id",
			name: alias,
			namespace,
			arguments: "{}",
		};
		const items = Array.from(
			{
				length:
					scenario === "32 completed calls" ||
					scenario === "33rd start rejected"
						? 32
						: 1,
			},
			(_, index) => ({
				...item,
				id: `${item.id}-${index}`,
				call_id: `${item.call_id}-${index}`,
			}),
		);
		const received = vi.fn();
		const target = await listen(
			createServer(async (incoming, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
				received(JSON.parse(Buffer.concat(chunks).toString()));
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					[
						namedEvent({
							type: "response.output_item.added",
							output_index: 0,
							item: search,
						}),
						namedEvent({
							type: "response.output_item.done",
							output_index: 0,
							item: search,
						}),
						...items.flatMap((call, index) => [
							namedEvent({
								type: "response.output_item.added",
								output_index: index + 1,
								item: { ...call, arguments: "" },
							}),
							namedEvent({
								type: "response.output_item.done",
								output_index: index + 1,
								item: call,
							}),
						]),
					].join(""),
				);
				if (scenario === "33rd start rejected") {
					response.write(
						namedEvent({
							type: "response.output_item.added",
							output_index: 33,
							item: {
								...item,
								id: "over-limit-start",
								call_id: "over-limit-start",
								arguments: "",
							},
						}),
					);
					// Without an early limit, the proxy waits for the upstream stream to finish.
					return;
				}
				response.end(
					namedEvent({
						type: "response.completed",
						response: {
							id: "p3-complete",
							status: "completed",
							output:
								scenario === "omitted-final-call"
									? [search]
									: [search, ...items],
						},
					}),
				);
			}),
		);
		const receipt = vi.fn();
		const finish = vi.fn(async (_outcome: CodexModelRequestOutcome) => {
			expect(receipt).not.toHaveBeenCalled();
		});
		const proxy = await openProductionModelTransport(
			[
				{
					internalModel: "synthetic-selected",
					model: "synthetic-selected",
					endpoint: target,
				},
			],
			{
				officialLane: { connectionAlias: alias },
				hasSubmittedExecution: () => true,
				beforeRequest: async () => ({
					credential,
					assertCurrent() {},
					started: async () => {},
					finish,
					completeToolUse: receipt,
				}),
			},
			{
				streamIdleTimeoutMs: 500,
				sessionSelection: {
					internalModel: "synthetic-selected",
					reasoningLevel: "high",
				},
			},
		);
		close.push(proxy.close);
		const declaration = {
			type: "namespace",
			name: namespace,
			tools: [{ type: "function", name: alias }],
		};
		const localSearch = { type: "tool_search", execution: "client" };
		const response = await request(proxy.modelAccessFor(testConversationKey), {
			body: JSON.stringify({
				model: "synthetic-selected",
				tools: [declaration, localSearch, { type: "web_search" }],
			}),
		});
		const payload = await response.text().catch(() => "");
		expect(
			received.mock.calls.length,
			`${response.status} ${payload.slice(0, 180)}`,
		).toBe(1);
		expect(received).toHaveBeenCalledWith(
			expect.objectContaining({ tools: [declaration, localSearch] }),
		);
		if (scenario === "approved" || scenario === "32 completed calls") {
			expect(receipt).toHaveBeenCalledExactlyOnceWith(
				items.map((call) => ({ id: call.call_id, name: alias, arguments: {} })),
			);
			expect(finish).toHaveBeenCalledWith(
				expect.objectContaining({ phase: "succeeded" }),
			);
		} else {
			if (scenario === "33rd start rejected")
				expect(payload).not.toContain("over-limit-start");
			expect(receipt).not.toHaveBeenCalled();
			expect(finish).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "unknown",
					...(scenario === "33rd start rejected" && {
						failureCode: "invalid_response",
					}),
				}),
			);
		}
	},
);
