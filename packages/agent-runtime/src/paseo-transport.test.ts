import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { GenericAcpRuntimeDriver } from "./acp-runtime-driver.js";
import { projectDiscoveredPaseoCommands } from "./native-metadata-projection.js";
import * as openCode from "./opencode-installation.js";
import { openPaseoNativeSession } from "./paseo-native-session.js";
import * as pod from "./paseo-pod.js";
import type {
	PaseoProviderSessionBinding,
	PaseoProviderSessionV1,
} from "./paseo-provider-session.js";
import { openPaseoRuntime } from "./paseo-runtime.js";
import { PaseoTransport } from "./paseo-transport.js";
import { PiRuntimeDriver } from "./pi-runtime-driver.js";
import { SessionRuntimeDriver } from "./session-runtime-driver.js";

const options = {
	url: "ws://127.0.0.1:6767/ws",
	template: "codex" as const,
	cwd: "/workspace",
	model: "model-id",
};

it.each([
	"wss://example.com/ws",
	"ws://localhost.example/ws",
	"ws://127.0.0.1/ws?relay=1",
	"ws://secret@127.0.0.1/ws",
])("rejects a non-local or credential-bearing URL", (url) => {
	expect(() => new PaseoTransport({ ...options, url })).toThrow(
		"binding_mismatch",
	);
});

const messageId = "client-turn-1";

async function sdkServer(
	template: "pi" | "codex" | "opencode" | "claude",
	beforeReply?: (requestType: string) => void | Promise<void>,
	expectedModel = options.model,
	candidate?: {
		source: "builtin" | "custom";
		anotherProviderEnabled?: boolean;
		version?: string;
		review?: "matching" | "failed" | "foreign-call" | "missing-output";
		codexCompact?: boolean;
	},
) {
	const http = createServer();
	const server = new WebSocketServer({ server: http });
	const socketPath = `/tmp/paseo-${randomUUID()}.sock`;
	http.listen(socketPath);
	await once(http, "listening");

	const connect = (
		codexThread?: { expected?: string; bind(id: string): Promise<void> },
		nativeSession?: PaseoProviderSessionBinding,
	) =>
		new PaseoTransport({
			...options,
			template,
			url: undefined,
			socketPath,
			thinkingOptionId: "high",
			codexThread,
			nativeSession,
			...(candidate
				? { stdioCandidate: { validUntil: Date.now() + 60_000 } }
				: {}),
		});
	const requests: Record<string, unknown>[] = [];
	const provider =
		template === "opencode" && !candidate ? "agent-infra-opencode" : template;
	const agent = {
		id: "",
		provider,
		cwd: options.cwd,
		model: expectedModel,
		thinkingOptionId: "high",
		status: "idle",
		activeTurn: null as
			| null
			| undefined
			| { turnId: string; startedAt: string },
		createdAt: "2026-11-24T00:00:00Z",
		updatedAt: "2026-11-24T00:00:00Z",
		lastUserMessageAt: null,
		capabilities: {
			supportsStreaming: true,
			supportsSessionPersistence: true,
			supportsDynamicModes: false,
			supportsMcpServers: false,
			supportsReasoningStream: false,
			supportsToolInvocations: false,
		},
		currentModeId: null as string | null,
		options: {} as Record<string, unknown>,
		availableModes: [],
		pendingPermissions: [],
		persistence: null as null | { provider: string; sessionId: string },
		title: null,
	};

	let snapshots = 0;
	let subscriptionId: string | undefined;
	let current: { text: string; clientMessageId: string } | undefined;
	const currentTurnId = "sdk-current-turn";
	server.on("connection", (socket) =>
		socket.on("message", async (bytes) => {
			const frame = JSON.parse(bytes.toString());
			const msg = frame.message;
			const reply = (type: string, payload: unknown) =>
				socket.send(
					JSON.stringify({ type: "session", message: { type, payload } }),
				);
			if (frame.type === "hello")
				return reply("status", {
					status: "server_info",
					serverId: "fixture",
					...(candidate ? { version: candidate.version ?? "0.17.4" } : {}),
					features: {
						ownedSubscriptions: true,
						creationLifecycle: true,
						providersSnapshot: true,
						...(candidate
							? {
									providerOptionControls: true,
									projectedSubagentTimeline: true,
								}
							: {}),
					},
				});
			if (frame.type === "ping")
				return socket.send(JSON.stringify({ type: "pong" }));
			if (!msg) return;
			requests.push(msg);
			await beforeReply?.(msg.type);
			const agentId = msg.agentId ?? agent.id;
			const payload = { requestId: msg.requestId, agentId, error: null };
			switch (msg.type) {
				case "agent.timeline.set_subscription.request":
					subscriptionId = msg.subscriptionId ?? "sub";
					return reply("agent.timeline.set_subscription.response", {
						...payload,
						subscriptionId,
						agentIds: [agentId],
					});
				case "subscription.release.request":
					return reply("subscription.release.response", {
						...payload,
						subscriptionId: msg.subscriptionId,
						success: true,
					});
				case "get_providers_snapshot_request":
					return reply("get_providers_snapshot_response", {
						requestId: msg.requestId,
						generatedAt: agent.createdAt,
						entries: [
							{
								provider,
								source:
									candidate?.source ??
									(template === "opencode" ? "custom" : "builtin"),
								enabled: true,
								status: snapshots++ === 0 ? "loading" : "ready",
								models: [{ provider, id: expectedModel, label: "model" }],
							},
							...(candidate?.anotherProviderEnabled
								? [
										{
											provider: "pi",
											source: "builtin",
											enabled: true,
											status: "unavailable",
										},
									]
								: []),
						],
					});
				case "fetch_agent_request":
					return reply("fetch_agent_response", {
						...payload,
						agent: agent.id === agentId ? agent : null,
						project: null,
					});
				case "agent.create.request":
					agent.id = msg.agentId;
					agent.cwd = msg.config.cwd;
					if (candidate && msg.config.providerOptions)
						agent.options = msg.config.providerOptions;
					return reply("agent.create.response", { ...payload, agent });
				case "fetch_agent_timeline_request": {
					if (!current) return socket.terminate();
					const rows = [
						{
							turnId: "older-turn",
							item: { type: "assistant_message", text: "old response" },
						},
						{
							turnId: currentTurnId,
							item: { type: "user_message", ...current },
						},
						{
							turnId: currentTurnId,
							item: { type: "assistant_message", text: "current response" },
						},
					];
					return reply("fetch_agent_timeline_response", {
						...payload,
						agent,
						direction: "tail",
						projection: "projected",
						epoch: "test-epoch",
						reset: false,
						staleCursor: false,
						gap: false,
						window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
						startCursor: null,
						endCursor: null,
						hasOlder: false,
						hasNewer: false,
						entries: rows.map((row, index) => ({
							...row,
							provider,
							timestamp: agent.createdAt,
							seqStart: index + 1,
							seqEnd: index + 1,
							sourceSeqRanges: [],
							collapsed: [],
						})),
					});
				}
				case "list_commands_request":
					return reply("list_commands_response", {
						...payload,
						commands: [
							{ name: "help", description: "Help", argumentHint: "[topic]" },
							...(candidate?.codexCompact
								? [
										{
											name: "compact",
											description: "Compact",
											argumentHint: "",
											kind: "command",
										},
									]
								: []),
						],
					});
				case "agent.provider_subagents.list.request":
					return reply("agent.provider_subagents.list.response", {
						requestId: msg.requestId,
						parentAgentId: msg.parentAgentId,
						error: null,
						subagents: [
							{
								id: "review-child",
								parentAgentId: msg.parentAgentId,
								parentSubagentId: null,
								provider,
								title: null,
								description: null,
								status: "completed",
								createdAt: agent.createdAt,
								updatedAt: agent.updatedAt,
								toolCallId:
									candidate?.review === "foreign-call"
										? "earlier-call"
										: "review-call",
							},
						],
					});
				case "agent.provider_subagents.timeline.get.request":
					return reply("agent.provider_subagents.timeline.get.response", {
						requestId: msg.requestId,
						parentAgentId: msg.parentAgentId,
						subagentId: msg.subagentId,
						provider,
						direction: "tail",
						epoch: "review-epoch",
						reset: false,
						staleCursor: false,
						gap: false,
						window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
						hasOlder: false,
						hasNewer: false,
						error: null,
						rows: [
							{
								seq: 1,
								timestamp: agent.updatedAt,
								item: { type: "user_message", text: "Current child operation" },
							},
							...(candidate?.review === "matching"
								? [
										{
											seq: 2,
											timestamp: agent.updatedAt,
											item: {
												type: "assistant_message",
												text: "This review's result",
											},
										},
									]
								: []),
						],
					});
				case "set_agent_model_request":
					agent.model = msg.modelId;
					return reply("set_agent_model_response", {
						...payload,
						accepted: true,
					});
				case "set_agent_thinking_request":
					agent.thinkingOptionId = msg.thinkingOptionId;
					return reply("set_agent_thinking_response", {
						...payload,
						accepted: true,
					});
				case "send_agent_message_request":
					if (msg.text === "cancel this turn") {
						current = { text: msg.text, clientMessageId: msg.messageId };
						agent.activeTurn = {
							turnId: currentTurnId,
							startedAt: agent.createdAt,
						};
					}
					if (msg.text === "drop after ACK")
						setTimeout(() => socket.close(), 30);
					if (msg.text === "disconnect") return socket.terminate();
					return reply("send_agent_message_response", {
						...payload,
						accepted: true,
					});
				case "cancel_agent_request":
					reply("cancel_agent_response", { ...payload, agent });
					if (current) {
						agent.activeTurn = null;
						reply("agent_stream", {
							subscriptionId,
							agentId,
							timestamp: agent.createdAt,
							event: {
								type: "turn_canceled",
								provider,
								turnId: currentTurnId,
								reason: "cancelled",
							},
						});
					}
					return;
			}
		}),
	);
	return {
		socketPath,
		connect,
		requests,
		agent,
		provider,
		close() {
			for (const socket of server.clients) socket.terminate();
			server.close();
			http.close();
		},
	};
}

it.each([
	{ source: "builtin" as const, allowed: true },
	{ source: "custom" as const, allowed: false },
	{ source: "builtin" as const, version: "0.17.3", allowed: false },
	{ source: "builtin" as const, anotherProviderEnabled: true, allowed: false },
])(
	"uses only the candidate OpenCode built-in in the original SDK session (%j)",
	async ({ allowed, ...candidate }) => {
		const server = await sdkServer(
			"opencode",
			undefined,
			options.model,
			candidate,
		);
		const transport = server.connect();
		const agentId = randomUUID();
		try {
			if (!allowed) {
				await expect(transport.ensureAgent(agentId)).rejects.toThrow(
					"unavailable",
				);
				expect(server.agent.id).toBe("");
				return;
			}
			await transport.ensureAgent(agentId);
			await expect(transport.commands(agentId)).resolves.toHaveLength(1);
			server.agent.persistence = {
				provider: "opencode",
				sessionId: "original-native",
			};
			await expect(transport.refetchAgent(agentId)).resolves.toBe(true);
			server.agent.persistence.sessionId = "another-native";
			await expect(
				transport.send(agentId, messageId, "new turn"),
			).rejects.toThrow("binding_mismatch");
			expect(
				server.requests.some(
					(request) => request.type === "send_agent_message_request",
				),
			).toBe(false);
		} finally {
			await transport.close();
			server.close();
		}
	},
);

it.each(["matching", "failed", "foreign-call", "missing-output"] as const)(
	"requires this OpenCode review's child association, completion and output (%s)",
	async (review) => {
		const server = await sdkServer("opencode", undefined, options.model, {
			source: "builtin",
			review,
		});
		const transport = server.connect();
		const id = randomUUID();
		try {
			await transport.ensureAgent(id);
			server.agent.persistence = {
				provider: "opencode",
				sessionId: "original-native",
			};
			const result = transport.confirmOpenCodeReview(
				id,
				"review-call",
				"review-child",
			);
			if (review === "matching") await expect(result).resolves.toBeUndefined();
			else await expect(result).rejects.toThrow();
		} finally {
			await transport.close();
			server.close();
		}
	},
);

it("requires the pinned built-in Codex on the formal Session socket before creating or resuming an agent", async () => {
	for (const advertised of [
		{ source: "custom" as const },
		{ source: "builtin" as const, version: "0.17.3" },
		{ source: "builtin" as const, anotherProviderEnabled: true },
		{ source: "builtin" as const },
	]) {
		const server = await sdkServer(
			"codex",
			undefined,
			options.model,
			advertised,
		);
		const transport = new PaseoTransport({
			...options,
			url: undefined,
			socketPath: server.socketPath,
			thinkingOptionId: "high",
			pilotCodexSession: true,
		});
		const id = randomUUID();
		try {
			if (
				advertised.source === "builtin" &&
				!advertised.version &&
				!advertised.anotherProviderEnabled
			) {
				await transport.ensureAgent(id);
				expect(server.agent.id).toBe(id);
			} else {
				await expect(transport.ensureAgent(id)).rejects.toThrow("unavailable");
				expect(server.agent.id).toBe("");
				expect(
					server.requests.some(
						({ type }) => type === "send_agent_message_request",
					),
				).toBe(false);
			}
		} finally {
			await transport.close();
			server.close();
		}
	}
});

it("keeps candidate Codex compact discoverable without accepting the SDK's ambiguous terminal", async () => {
	const server = await sdkServer("codex", undefined, options.model, {
		source: "builtin",
		codexCompact: true,
	});
	const transport = server.connect();
	const id = randomUUID();
	const beginModelExecution = vi.fn(() => () => {});
	const native = await openPaseoNativeSession({
		session: { runtimeSessionRef: id, executionId: messageId },
		stdioCandidate: true,
		model: options.model,
		transport,
		close: () => transport.close(),
		beginModelExecution,
		hasConfirmedModelTurn: () => true,
	} as never);
	try {
		const directory = await native.discoverCommands?.({
			signal: AbortSignal.timeout(5000),
			expiresAt: Date.now() + 5000,
			allowedRoots: [],
		});
		const projection = projectDiscoveredPaseoCommands({
			nativeSessionRef: id,
			nativeId: native.nativeId,
			configVersion: "runtime-config",
			directory,
			stdioCandidate: true,
			compactVersion: "0.153.0",
		});
		expect(projection.capabilities).toEqual([]);
		expect(projection.discoveredCommands).toContainEqual({
			name: "compact",
			description: "Compact",
			argumentHint: "",
		});
		expect(native.compact).toBeUndefined();
		await expect(native.prompt("/compact")).rejects.toThrow(
			"RUNTIME_ACCEPTANCE_UNKNOWN",
		);
		expect(beginModelExecution).not.toHaveBeenCalled();
		expect(
			server.requests.filter(
				({ type }) => type === "send_agent_message_request",
			),
		).toHaveLength(0);
	} finally {
		await native.close();
		server.close();
	}
});

it.each(["claude", "pi", "opencode"] as const)(
	"reattaches only the persisted %s native session after rebuilding the SDK client",
	async (provider) => {
		const server = await sdkServer(provider, undefined, options.model, {
			source: "builtin",
		});
		const agentId = randomUUID();
		const original = { provider, sessionId: "original-native" };
		let stored: PaseoProviderSessionV1 | undefined;
		const bind = vi.fn(async (value: PaseoProviderSessionV1) => {
			stored = value;
		});
		const first = server.connect(undefined, { bind });
		const clients = [first];
		try {
			await first.ensureAgent(agentId);
			server.agent.persistence = original;
			await expect(first.commands(agentId)).resolves.toHaveLength(1);
			expect(bind).toHaveBeenCalledExactlyOnceWith(original);
			await first.close();

			server.agent.status = "closed";
			server.agent.activeTurn = undefined;
			const recovered = server.connect(undefined, { expected: stored, bind });
			clients.push(recovered);
			await expect(recovered.refetchAgent(agentId)).resolves.toBe(true);
			await expect(
				recovered.commands(agentId, undefined, undefined, () => true),
			).resolves.toHaveLength(1);
			await recovered.close();

			const replaced = server.connect(undefined, { expected: stored, bind });
			clients.push(replaced);
			server.agent.persistence = { provider, sessionId: "replacement-native" };
			await expect(
				replaced.commands(agentId, undefined, undefined, () => true),
			).rejects.toMatchObject({ code: "binding_mismatch" });
			await expect(
				replaced.send(agentId, messageId, "unexpected send"),
			).rejects.toMatchObject({ code: "binding_mismatch" });
			server.agent.id = "";
			await expect(replaced.ensureAgent(agentId)).rejects.toMatchObject({
				code: "binding_mismatch",
			});
			expect(bind).toHaveBeenCalledTimes(1);
			expect(
				server.requests.filter((row) => row.type === "agent.create.request"),
			).toHaveLength(1);
			expect(
				server.requests.filter((row) => row.type === "list_commands_request"),
			).toHaveLength(2);
			expect(
				server.requests.filter(
					(row) => row.type === "send_agent_message_request",
				),
			).toHaveLength(0);
		} finally {
			await Promise.all(clients.map((client) => client.close()));
			server.close();
		}
	},
);

it.each(["codex", "claude", "pi", "opencode"] as const)(
	"restores the candidate SDK agent and rejects unselected native input (%s)",
	async (template) => {
		const server = await sdkServer(template, undefined, options.model, {
			source: "builtin",
		});
		const id = randomUUID();
		const transport = server.connect();
		const reconnect = server.connect();
		try {
			await transport.ensureAgent(id);
			server.agent.persistence = {
				provider: template,
				sessionId: "original-native",
			};
			await transport.close();
			const native = await openPaseoNativeSession({
				session: {
					runtimeSessionRef: id,
					nativeId: `paseo:${id}`,
					executionId: messageId,
				},
				stdioCandidate: true,
				model: options.model,
				transport: reconnect,
				close: () => reconnect.close(),
				hasConfirmedModelTurn: () => false,
			} as never);
			try {
				const directory = await native.discoverCommands?.({
					signal: AbortSignal.timeout(5000),
					expiresAt: Date.now() + 5000,
					allowedRoots: [],
				});
				expect(directory).toMatchObject({
					nativeId: `paseo:${id}`,
					commands: [{ name: "help" }],
				});
				for (const input of [
					"/goal",
					"/goal change settings",
					"/skill:connection-result format=brief",
					"/connection-result format=brief",
				]) {
					await expect(native.prompt(input)).rejects.toThrow(
						"RUNTIME_ACCEPTANCE_UNKNOWN",
					);
				}
				expect(
					server.requests.filter(({ type }) => type === "agent.create.request"),
				).toHaveLength(1);
				expect(
					server.requests.some(
						({ type }) => type === "send_agent_message_request",
					),
				).toBe(false);
			} finally {
				await native.close();
			}
		} finally {
			await transport.close();
			await reconnect.close();
			server.close();
		}
	},
);

it("waits for cold ACP restoration when verifying a command on the original OpenCode agent", async () => {
	const listing = Promise.withResolvers<void>();
	const restored = Promise.withResolvers<void>();
	const server = await sdkServer("opencode", async (requestType) => {
		if (requestType !== "list_commands_request") return;
		listing.resolve();
		await restored.promise;
	});
	const transport = server.connect();
	const agentId = randomUUID();
	try {
		await transport.ensureAgent(agentId);
		server.agent.status = "closed";
		server.agent.activeTurn = undefined;
		server.agent.persistence = {
			provider: server.provider,
			sessionId: "original-acp",
		};
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const directory = transport.commands(
			agentId,
			undefined,
			async () => {},
			() => true,
		);
		await Promise.all([
			expect(directory).resolves.toHaveLength(1),
			listing.promise.then(async () => {
				await vi.advanceTimersByTimeAsync(16_000);
				restored.resolve();
			}),
		]);
	} finally {
		restored.resolve();
		vi.useRealTimers();
		await transport.close();
		server.close();
	}
});

it("waits for the original cold OpenCode prompt receipt without resending", async () => {
	const sending = Promise.withResolvers<void>();
	const acknowledge = Promise.withResolvers<void>();
	const server = await sdkServer("opencode", async (requestType) => {
		if (requestType !== "send_agent_message_request") return;
		sending.resolve();
		await acknowledge.promise;
	});
	const transport = server.connect();
	const agentId = randomUUID();
	const messageId = randomUUID();
	try {
		await transport.ensureAgent(agentId);
		server.agent.status = "closed";
		server.agent.activeTurn = undefined;
		server.agent.persistence = {
			provider: server.provider,
			sessionId: "original-acp",
		};
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const submitted = transport.send(agentId, messageId, "Continue");
		await Promise.all([
			expect(submitted).resolves.toBeUndefined(),
			sending.promise.then(async () => {
				await vi.advanceTimersByTimeAsync(35_000);
				acknowledge.resolve();
			}),
		]);
		expect(
			server.requests.filter(
				(row) => row.type === "send_agent_message_request",
			),
		).toMatchObject([{ agentId, messageId }]);
	} finally {
		acknowledge.resolve();
		vi.useRealTimers();
		await transport.close();
		server.close();
	}
});

it("updates an idle original SDK agent to the saved model and reasoning without creating or prompting", async () => {
	const server = await sdkServer("codex");
	const transport = server.connect();
	const id = "81a25b60-63c2-47b1-9007-fa867c1daba9";
	try {
		await transport.ensureAgent(id);
		server.agent.model = "old-model";
		server.agent.thinkingOptionId = "low";
		await transport.selectAgent(id);
		expect(server.agent).toMatchObject({
			id,
			model: "model-id",
			thinkingOptionId: "high",
		});
		expect(
			server.requests.filter((row) => row.type === "agent.create.request"),
		).toHaveLength(1);
		expect(
			server.requests.filter(
				(row) => row.type === "send_agent_message_request",
			),
		).toHaveLength(0);
		server.agent.cwd = "/foreign";
		await expect(transport.selectAgent(id)).rejects.toMatchObject({
			code: "binding_mismatch",
		});
	} finally {
		await transport.close();
		server.close();
	}
});

it.each(["closed", "idle"])(
	"requires a thread handle for a stored %s Codex agent",
	async (status) => {
		const server = await sdkServer("codex");
		const transport = server.connect();
		const id = randomUUID();
		try {
			await transport.ensureAgent(id);
			server.agent.status = status;
			server.agent.activeTurn = undefined;
			for (const persistence of [
				null,
				{ provider: "pi", sessionId: "other" },
			]) {
				server.agent.persistence = persistence;
				await expect(transport.selectAgent(id)).rejects.toMatchObject({
					code: "binding_mismatch",
				});
			}
			server.agent.persistence = { provider: "codex", sessionId: "original" };
			await transport.selectAgent(id);
			expect(
				server.requests.filter(
					(request) => request.type === "agent.create.request",
				),
			).toHaveLength(1);
		} finally {
			await transport.close();
			server.close();
		}
	},
);

it("checks the original Codex thread before sending or cancelling on a restarted daemon", async () => {
	const server = await sdkServer("codex");
	const id = randomUUID();
	const thread = randomUUID();
	const bind = vi.fn(async (_id: string) => {});
	const first = server.connect({ bind });
	const restarted = server.connect({ expected: thread, bind });
	try {
		await first.ensureAgent(id);
		await first.bindCodexModelThread("paseo-sdk");
		expect(bind).not.toHaveBeenCalled();
		await first.bindCodexModelThread(thread);
		await expect(first.bindCodexModelThread("paseo-sdk")).rejects.toMatchObject(
			{ code: "thread_conflict" },
		);
		expect(bind).toHaveBeenCalledWith(thread);
		await first.close();
		server.agent.status = "closed";
		server.agent.activeTurn = undefined;
		server.agent.persistence = { provider: "codex", sessionId: thread };
		await restarted.selectAgent(id);
		server.agent.persistence.sessionId = randomUUID();
		await expect(restarted.send(id, "one", "one")).rejects.toMatchObject({
			code: "thread_conflict",
		});
		await expect(restarted.cancel(id)).rejects.toMatchObject({
			code: "thread_conflict",
		});
		server.agent.persistence.sessionId = thread;
		await restarted.send(id, "two", "two");
		expect(
			server.requests.filter(
				(row) => row.type === "send_agent_message_request",
			),
		).toMatchObject([{ messageId: "two" }]);
		expect(
			server.requests.filter((row) => row.type === "cancel_agent_request"),
		).toHaveLength(0);
	} finally {
		await first.close();
		await restarted.close();
		server.close();
	}
});

it("pins a retained SDK thread on the first selection of an older Host journal", async () => {
	const server = await sdkServer("codex");
	const id = randomUUID();
	const thread = randomUUID();
	const bind = vi.fn(async (_id: string) => {});
	const client = server.connect({ bind });
	try {
		server.agent.id = id;
		server.agent.persistence = { provider: "codex", sessionId: thread };
		await client.selectAgent(id);
		expect(bind).toHaveBeenCalledExactlyOnceWith(thread);
		await expect(
			client.bindCodexModelThread(randomUUID()),
		).rejects.toMatchObject({ code: "thread_conflict" });
		server.agent.id = randomUUID();
		await expect(client.send(id, "missing", "probe")).rejects.toMatchObject({
			code: "thread_conflict",
		});
		expect(
			server.requests.filter(
				(row) => row.type === "send_agent_message_request",
			),
		).toHaveLength(0);
	} finally {
		await client.close();
		server.close();
	}
});

it("remembers the native thread on the first SDK refresh that includes it", async () => {
	const server = await sdkServer("codex");
	const id = randomUUID();
	const thread = randomUUID();
	const bind = vi.fn(async (_id: string) => {});
	const client = server.connect({ bind });
	try {
		await client.ensureAgent(id);
		await client.bindCodexModelThread("paseo-sdk");
		server.agent.persistence = { provider: "codex", sessionId: thread };
		await client.refetchAgent(id);
		expect(bind).toHaveBeenCalledExactlyOnceWith(thread);
		server.agent.persistence.sessionId = randomUUID();
		await expect(client.send(id, "another", "read")).rejects.toMatchObject({
			code: "thread_conflict",
		});
	} finally {
		await client.close();
		server.close();
	}
});
it("refuses a Codex turn with contradictory provider permissions before submission and still permits cancellation", async () => {
	const server = await sdkServer("codex");
	const transport = server.connect();
	const id = randomUUID();
	try {
		await transport.ensureAgent(id);
		server.agent.currentModeId = "full-access";
		for (const options of [
			{ sandbox_mode: "workspace-write" },
			{ approval_policy: "on-request" },
		] as Record<string, string>[]) {
			server.agent.options = options;
			await expect(
				transport.send(id, messageId, "hello"),
			).rejects.toMatchObject({ code: "permission_conflict" });
		}
		expect(
			server.requests.filter(
				(row) => row.type === "send_agent_message_request",
			),
		).toHaveLength(0);
		await transport.cancel(id);
		expect(
			server.requests.filter((row) => row.type === "cancel_agent_request"),
		).toHaveLength(1);
	} finally {
		await transport.close();
		server.close();
	}
});

it("refuses retained Full Access or an explicit unrestricted sandbox on the shared companion", async () => {
	const server = await sdkServer("codex");
	const transport = server.connect();
	const id = randomUUID();
	try {
		await transport.ensureAgent(id);
		for (const [mode, options] of [
			["full-access", {}],
			["auto", { sandbox_mode: "danger-full-access" }],
		] as const) {
			server.agent.currentModeId = mode;
			server.agent.options = { ...options };
			await expect(transport.selectAgent(id)).rejects.toMatchObject({
				code: "permission_conflict",
			});
			await expect(
				transport.send(id, messageId, "hello"),
			).rejects.toMatchObject({ code: "permission_conflict" });
			expect(await transport.refetchAgent(id)).toBe(true);
		}
		expect(
			server.requests.filter(
				(row) => row.type === "send_agent_message_request",
			),
		).toHaveLength(0);
	} finally {
		await transport.close();
		server.close();
	}
});

it("keeps a stored idle Codex agent cold while reading a Shell receipt", async () => {
	const server = await sdkServer("codex");
	const thread = randomUUID();
	const transport = server.connect({ expected: thread, bind: vi.fn() });
	server.agent.id = randomUUID();
	server.agent.activeTurn = undefined;
	server.agent.persistence = { provider: "codex", sessionId: thread };
	try {
		expect(await transport.refetchAgent(server.agent.id)).toBe(true);
		await expect(transport.timeline(server.agent.id)).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(
			server.requests.some(
				(row) => row.type === "fetch_agent_timeline_request",
			),
		).toBe(false);
	} finally {
		await transport.close();
		server.close();
	}
});

it("checks extra Codex writable roots before sending, restoring commands or reading provider history", async () => {
	const server = await sdkServer("codex");
	const id = randomUUID();
	const transport = server.connect();
	try {
		await transport.ensureAgent(id);
		server.agent.options = {
			sandbox_mode: "workspace-write",
			sandbox_workspace_write: {
				writable_roots: ["/synthetic-other-workspace"],
			},
		};
		for (const run of [
			() => transport.send(id, messageId, "hello"),
			() => transport.commands(id),
			() => transport.timeline(id),
		])
			await expect(run()).rejects.toMatchObject({
				code: "permission_conflict",
			});
		expect(
			server.requests.filter((r) =>
				[
					"send_agent_message_request",
					"list_commands_request",
					"fetch_agent_timeline_request",
				].includes(String(r.type)),
			),
		).toHaveLength(0);
		server.agent.options = {
			sandbox_workspace_write: { writable_roots: [options.cwd] },
		};
		await transport.send(id, messageId, "hello");
	} finally {
		await transport.close();
		server.close();
	}
});

it("checks the retained Codex permissions before command discovery may restore the provider", async () => {
	const server = await sdkServer("codex");
	const transport = server.connect();
	const id = randomUUID();
	try {
		await transport.ensureAgent(id);
		server.agent.activeTurn = undefined;
		server.agent.status = "closed";
		server.agent.persistence = { provider: "codex", sessionId: randomUUID() };
		let canResume = true;
		await expect(
			transport.commands(
				id,
				undefined,
				async () => {
					canResume = false;
				},
				() => canResume,
			),
		).rejects.toMatchObject({ code: "unavailable" });
		server.agent.currentModeId = "full-access";
		await expect(
			transport.commands(id, undefined, undefined, () => true),
		).rejects.toMatchObject({
			code: "permission_conflict",
		});
		expect(
			server.requests.filter(
				(request) => request.type === "list_commands_request",
			),
		).toHaveLength(0);
		expect(await transport.refetchAgent(id)).toBe(true);
	} finally {
		await transport.close();
		server.close();
	}
});

it.each(["codex", "claude", "pi", "opencode"] as const)(
	"does not return a %s directory after the candidate expires during the read",
	async (template) => {
		const realNow = Date.now;
		const now = vi.spyOn(Date, "now");
		const server = await sdkServer(
			template,
			(type) => {
				if (type === "list_commands_request")
					now.mockReturnValue(realNow() + 120_000);
			},
			options.model,
			{ source: "builtin" },
		);
		const transport = server.connect();
		const id = randomUUID();
		try {
			await transport.ensureAgent(id);
			await expect(transport.commands(id)).rejects.toMatchObject({
				code: "unavailable",
			});
			await expect(
				transport.send(id, messageId, "hello"),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(
				server.requests.filter((r) => r.type === "list_commands_request"),
			).toHaveLength(1);
			expect(
				server.requests.filter((r) => r.type === "send_agent_message_request"),
			).toHaveLength(0);
		} finally {
			now.mockRestore();
			await transport.close();
			server.close();
		}
	},
);

it.each(
	(["codex", "claude", "pi", "opencode"] as const).flatMap(
		(template) =>
			[
				[template, "fetch_agent_request"],
				[template, "agent.create.request"],
			] as const,
	),
)(
	"does not return an open %s candidate when its lease expires during %s",
	async (template, responseType) => {
		const realNow = Date.now;
		const now = vi.spyOn(Date, "now");
		let expire = false;
		const server = await sdkServer(
			template,
			(type) => {
				if (expire && type === responseType)
					now.mockReturnValue(realNow() + 120_000);
			},
			options.model,
			{ source: "builtin" },
		);
		const transport = server.connect();
		const id = randomUUID();
		try {
			if (responseType === "fetch_agent_request")
				await transport.ensureAgent(id);
			expire = true;
			await expect(transport.ensureAgent(id)).rejects.toMatchObject({
				code: "unavailable",
			});
			await expect(
				transport.send(id, messageId, "hello"),
			).rejects.toMatchObject({
				code: "unavailable",
			});
			expect(
				server.requests.filter((r) => r.type === "agent.create.request"),
			).toHaveLength(1);
			expect(
				server.requests.filter((r) => r.type === "send_agent_message_request"),
			).toHaveLength(0);
		} finally {
			now.mockRestore();
			await transport.close();
			server.close();
		}
	},
);

it.each(["codex", "claude", "pi", "opencode"] as const)(
	"uses the public SDK to create and reattach the selected %s agent",
	async (template) => {
		const agentId = "81a25b60-63c2-47b1-9007-fa867c1daba9";
		const { agent, provider, connect, requests, close } =
			await sdkServer(template);
		const transport = connect();
		try {
			expect(await transport.refetchAgent(agentId)).toBe(false);
			await expect(transport.commands(agentId)).rejects.toMatchObject({
				code: "unavailable",
			});
			expect(requests.some((r) => r.type === "agent.create.request")).toBe(
				false,
			);
			await transport.ensureAgent(agentId);
			await transport.ensureAgent(agentId);
			expect(
				requests.filter((r) => r.type === "agent.create.request"),
			).toMatchObject([
				{
					agentId,
					idempotencyKey: agentId,
					config: {
						provider,
						model: "model-id",
						cwd: "/workspace",
						thinkingOptionId: "high",
					},
				},
			]);
			await expect(
				transport.commands(agentId, undefined, async () => {
					throw new Error("revoked");
				}),
			).rejects.toThrow("revoked");
			expect(
				requests.filter((r) => r.type === "list_commands_request"),
			).toHaveLength(0);
			expect(await transport.commands(agentId)).toEqual([
				{ name: "help", description: "Help", argumentHint: "[topic]" },
			]);
			agent.activeTurn = undefined;
			await expect(transport.commands(agentId)).rejects.toMatchObject({
				code: "unavailable",
			});
			expect(
				requests.filter((r) => r.type === "list_commands_request"),
			).toHaveLength(1);
			if (template === "opencode") {
				agent.status = "closed";
				agent.persistence = { provider, sessionId: "original-acp" };
				await expect(transport.commands(agentId)).rejects.toMatchObject({
					code: "unavailable",
				});
				expect(
					await transport.commands(
						agentId,
						undefined,
						async () => {},
						() => true,
					),
				).toHaveLength(1);
				agent.status = "idle";
			}
			agent.activeTurn = null;
			const release = await transport.subscribe(agentId, () => {});
			await transport.send(agentId, messageId, "hello");
			await release();
			expect(
				requests.filter((r) => r.type === "send_agent_message_request"),
			).toMatchObject([{ agentId, messageId, text: "hello" }]);
			await transport.cancel(agentId);
			expect(
				requests.filter((r) => r.type === "cancel_agent_request"),
			).toHaveLength(1);
			agent.model = "changed";
			await expect(
				transport.send(agentId, "wrong", "ignored"),
			).rejects.toMatchObject({ code: "binding_mismatch" });
			agent.model = options.model;
			await expect(
				transport.send(agentId, "uncertain", "disconnect"),
			).rejects.toMatchObject({
				message: "acceptance_unknown",
				code: "acceptance_unknown",
			});
			expect(
				requests.filter((r) => r.type === "send_agent_message_request"),
			).toHaveLength(2);
		} finally {
			close();
			await transport.close();
		}
	},
);
const sdkProfiles = [
	["codex", "model-id"],
	["claude", "model-id"],
	["pi", "configured/model-id"],
	["opencode", "anthropic/model-id"],
] as const;

it.each(
	sdkProfiles.flatMap(([template, model]) => [
		[template, "drop after ACK", model, "unknown"] as const,
		[template, "cancel this turn", model, "cancelled"] as const,
	]),
)(
	"submits a %s turn once and preserves %s across recovery",
	async (template, text, expectedModel, status) => {
		const { socketPath, requests, close } = await sdkServer(
			template,
			undefined,
			expectedModel,
		);
		const path = await realpath(
			await mkdtemp(join(tmpdir(), "paseo-sdk-driver-")),
		);
		const originalWorkspaceRoot = pod.piPodPaths.workspaces;
		Reflect.set(pod.piPodPaths, "workspaces", join(path, "workspaces"));
		vi.spyOn(openCode, "verifyOpenCodeInstallation").mockImplementation(
			async (executable) => ({
				...openCode.OPENCODE_NATIVE_PROVENANCE,
				executable,
				executableSha256: "fixture",
			}),
		);
		const nativePi = vi
			.spyOn(PiRuntimeDriver, "open")
			.mockRejectedValue(new Error("unexpected Pi startup"));
		const nativeAcp = vi
			.spyOn(GenericAcpRuntimeDriver, "open")
			.mockRejectedValue(new Error("unexpected ACP startup"));
		const closeDaemon = vi.fn(async () => {});
		const companion = vi.spyOn(pod, "openPiPodDaemon").mockResolvedValue({
			socketPath,
			password: "test",
			exited: new Promise<void>(() => {}),
			close: closeDaemon,
			writeOpenCodeInstructions: async () => {},
		});
		const openDriver = () =>
			openPaseoRuntime(template, {
				path: join(path, "driver"),
				configVersion: "configuration-a",
				defaultModelOptionId: "primary",
				defaultReasoningLevel: "high",
				authorizeModelAction: vi.fn(),
				modelOptions: [
					{
						modelOptionId: "primary",
						model: "model-id",
						reasoningLevels: ["high"],
						endpoint: "https://models.example.test/v1",
						authentication: "bearer",
					},
				],
			});
		const sessionDriver = vi.spyOn(SessionRuntimeDriver, "open");
		let driver: Awaited<ReturnType<typeof openDriver>> | undefined;
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "pi",
			conversationId: "conv",
			sessionGeneration: 1,
			executionId: "acked",
			turnId: "turn-a",
			operationId: "op-a",
			input: { text, attachments: [] },
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		};
		try {
			driver = await openDriver();
			if (status === "cancelled") {
				const openSession = sessionDriver.mock.calls[0]?.[0].openSession;
				if (!openSession) throw new Error("missing SDK session");
				const ref = randomUUID();
				const update = vi.fn();
				const session = {
					directory: path,
					cwd: path,
					runtimeSessionRef: ref,
					executionId: "cancelled-execution",
					selection: command.selection,
					admit: async () => {},
					update,
					codexThread: { bind: async () => {} },
				};
				const native = await openSession(session);
				try {
					const prompt = native.prompt(text);
					void prompt.catch(() => {});
					await vi.waitFor(() =>
						expect(
							requests.filter(
								(request) => request.type === "send_agent_message_request",
							),
						).toMatchObject([
							{ agentId: ref, messageId: "cancelled-execution", text },
						]),
					);
					await native.cancel();
					await expect(prompt).resolves.toMatchObject({
						stopReason: "aborted",
					});
					expect(update).toHaveBeenCalledExactlyOnceWith({
						type: "text",
						payload: { delta: "current response" },
					});
					expect(
						requests.filter(
							(request) => request.type === "cancel_agent_request",
						),
					).toHaveLength(1);
				} finally {
					await native.close();
				}
				await expect(
					openSession({ ...session, nativeId: `paseo:${randomUUID()}` }),
				).rejects.toThrow("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
				const reopened = await openSession({
					...session,
					executionId: undefined,
					nativeId: native.nativeId,
				});
				try {
					expect(reopened.nativeId).toBe(native.nativeId);
					expect(
						requests.filter(
							(request) => request.type === "agent.create.request",
						),
					).toHaveLength(1);
					expect(
						requests.filter(
							(request) => request.type === "send_agent_message_request",
						),
					).toHaveLength(1);
				} finally {
					await reopened.close();
				}
				expect(companion).toHaveBeenCalledTimes(2);
				expect(closeDaemon).toHaveBeenCalledTimes(2);
				expect(nativePi).not.toHaveBeenCalled();
				expect(nativeAcp).not.toHaveBeenCalled();
				return;
			}
			const unsupported = {
				...command,
				input: { text: "   /clear", attachments: [] },
			};
			await expect(driver.execute(unsupported)).rejects.toMatchObject({
				code: "RUNTIME_TURN_NOT_SUBMITTED",
			});
			expect(await driver.lookupOperation(unsupported)).toEqual({
				state: "missing",
			});
			expect(requests).toHaveLength(0);
			const result = await driver.execute(command);
			expect(result.result.outcome).toBe("unknown");
			expect(
				await driver.replayEvents(result.nativeSessionRef, command.executionId),
			).toMatchObject([{ type: "status", payload: { status: "unknown" } }]);
			await driver.close();
			driver = await openDriver();
			expect(
				await driver.getStatus(result.nativeSessionRef, command.executionId),
			).toBe(status);
			expect((await driver.execute(command)).result.outcome).toBe(
				result.result.outcome,
			);
			expect(
				requests.filter((request) => request.type === "agent.create.request"),
			).toHaveLength(1);
			expect(
				requests.filter(
					(request) => request.type === "send_agent_message_request",
				),
			).toMatchObject([{ messageId: "acked", text }]);
			expect(
				requests
					.filter((request) => request.type === "fetch_agent_request")
					.every((request) => request.agentId === result.nativeSessionRef),
			).toBe(true);
			await driver.close();
			expect(closeDaemon).toHaveBeenCalled();
			expect(nativePi).not.toHaveBeenCalled();
			expect(nativeAcp).not.toHaveBeenCalled();
		} finally {
			await driver?.close();
			close();
			vi.restoreAllMocks();
			Reflect.set(pod.piPodPaths, "workspaces", originalWorkspaceRoot);
			await rm(path, { recursive: true, force: true });
		}
	},
);

it.each([
	["fetch_agent_request", 0],
	["send_agent_message_request", 1],
] as const)(
	"handles companion loss during %s at the SDK submission boundary",
	async (disconnectAt, expectedSubmissions) => {
		const exited = Promise.withResolvers<void>();
		let subscribed = false;
		const server = await sdkServer("codex", (requestType) => {
			if (requestType === "agent.timeline.set_subscription.request")
				subscribed = true;
			if (subscribed && requestType === disconnectAt) exited.resolve();
		});
		const transport = server.connect();
		const markUnknown = vi.fn(async () => {});
		try {
			const native = await openPaseoNativeSession({
				session: {
					runtimeSessionRef: randomUUID(),
					executionId: messageId,
					cwd: options.cwd,
					directory: options.cwd,
					selection: {
						schemaVersion: 1,
						modelOptionId: "primary",
						reasoningLevel: "high",
					},
					admit: vi.fn(),
					update: vi.fn(),
					markUnknown,
				},
				model: options.model,
				transport,
				close: () => transport.close(),
				hasConfirmedModelTurn: () => false,
				exited: exited.promise,
			});
			await expect(native.prompt("hello")).rejects.toThrow();
			await exited.promise;
			expect(
				server.requests.filter(
					(request) => request.type === "send_agent_message_request",
				),
			).toHaveLength(expectedSubmissions);
			if (expectedSubmissions) expect(markUnknown).toHaveBeenCalledOnce();
		} finally {
			await transport.close();
			server.close();
		}
	},
);
