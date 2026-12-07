import { execFileSync } from "node:child_process";
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RuntimeSubmitTurnRequestV1 } from "@agent-infra/contracts/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CODEX_APP_SERVER_V2_PROVENANCE,
	CodexAppServerBridge,
	codexConversationKey,
} from "./codex-app-server-bridge.js";
import { syntheticCodexContainerBoundary } from "./codex-container-boundary.test-support.js";
import { CodexRuntimeDriver } from "./codex-runtime-driver.js";
import type { RuntimeDriverCommand } from "./driver.js";
import { FileRuntimeStore } from "./file-runtime-store.js";
import {
	ingressVerifiedRuntimeHost,
	runtimeGrantFixture,
} from "./grant-fixture.test-support.js";
import { RuntimeHost } from "./runtime-host.js";

const directories: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
const enabled = process.env.AGENT_INFRA_CODEX_NATIVE_TEST === "1";
const loopbackLaunchPath = (process.env.PATH ?? "")
	.split(delimiter)
	.filter(isAbsolute)
	.join(delimiter);
const modelProviders = new Map<
	string,
	{ endpoint: string; launchPath: string }
>();

interface NativeResponses {
	initialize: unknown;
	"config/read": unknown;
	"thread/start": { thread: { id: string } };
	"thread/resume": { thread: { id: string } };
	"thread/turns/list": { data: { id: string; status: string }[] };
	"thread/read": { thread: { id: string; turns: unknown[] } };
	"thread/items/list": unknown;
	"turn/start": { turn: { id: string; status: string } };
	"turn/interrupt": unknown;
}

// Only real Bridge frames enter this client. Assertions compare IDs as booleans
// so failures never print native IDs, protocol frames, or deployment paths.
class NativeClient {
	private sequence = 0;
	private readonly startedTurns = new Set<string>();
	private readonly turnStartedWaiters = new Map<string, Set<() => void>>();
	private readonly responses = new Map<
		number,
		{
			method: string;
			resolve: (value: unknown) => void;
			reject: (error: Error) => void;
		}
	>();
	constructor(readonly bridge: CodexAppServerBridge) {
		void (async () => {
			try {
				for await (const frame of bridge.frames()) {
					this.recordTurnStarted(frame);
					const pending =
						typeof frame.id === "number"
							? this.responses.get(frame.id)
							: undefined;
					if (pending && typeof frame.id === "number") {
						this.responses.delete(frame.id);
						if (frame.error)
							pending.reject(
								// The native reply is synthetic test output, so keeping its
								// code and message is what makes a rejection diagnosable.
								new Error(
									`Native ${pending.method} request unavailable: ${JSON.stringify(frame.error)}`,
								),
							);
						else pending.resolve(frame.result);
					}
				}
			} catch {
				/* Expected after an injected native crash. */
			}
			for (const pending of this.responses.values())
				pending.reject(new Error("Native process unavailable"));
		})();
	}
	async request<M extends keyof NativeResponses>(
		method: M,
		params: Record<string, unknown> = {},
	): Promise<NativeResponses[M]> {
		const id = ++this.sequence;
		const result = new Promise<unknown>((resolve, reject) =>
			this.responses.set(id, { method, resolve, reject }),
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await this.bridge.send({ id, method, params });
			return (await Promise.race([
				result,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("Native request timed out")),
						10_000,
					);
				}),
			])) as NativeResponses[M];
		} finally {
			clearTimeout(timer);
		}
	}
	async waitForTurnStarted(threadId: string, turnId: string) {
		const key = JSON.stringify([threadId, turnId]);
		if (this.startedTurns.has(key)) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				const waiters = this.turnStartedWaiters.get(key) ?? new Set();
				this.turnStartedWaiters.set(key, waiters);
				waiters.add(resolve);
				timer = setTimeout(() => {
					waiters.delete(resolve);
					if (waiters.size === 0) this.turnStartedWaiters.delete(key);
					reject(new Error("Native Turn did not start"));
				}, 10_000);
			});
		} finally {
			clearTimeout(timer);
		}
	}
	private recordTurnStarted(frame: unknown) {
		if (
			typeof frame !== "object" ||
			frame === null ||
			(frame as { method?: unknown }).method !== "turn/started"
		)
			return;
		const params = (frame as { params?: unknown }).params;
		if (
			typeof params !== "object" ||
			params === null ||
			typeof (params as { threadId?: unknown }).threadId !== "string" ||
			typeof (params as { turn?: { id?: unknown } }).turn?.id !== "string"
		)
			return;
		const key = JSON.stringify([
			(params as { threadId: string }).threadId,
			(params as { turn: { id: string } }).turn.id,
		]);
		this.startedTurns.add(key);
		for (const wake of this.turnStartedWaiters.get(key) ?? []) wake();
		this.turnStartedWaiters.delete(key);
	}
}

async function directory() {
	const path = await mkdtemp(join(tmpdir(), "agent-runtime-native-recovery-"));
	directories.push(path);
	return path;
}

// The seeded Session's native storage key; inspection must open the same
// Conversation directory the Driver used.
const recoveryConversation = {
	agentId: "synthetic-agent",
	conversationId: "synthetic-conversation",
	sessionGeneration: 1,
};
const recoveryConversationKey = codexConversationKey(recoveryConversation);

async function nativeClient(path: string, experimentalApi = false) {
	const bridge = await CodexAppServerBridge.open({
		...(process.platform === "linux"
			? {
					isolationMode: "container-boundary" as const,
					containerBoundary: syntheticCodexContainerBoundary(),
				}
			: {}),
		dataDirectory: path,
		conversationKey: recoveryConversationKey,
		model: "gpt-5.6-sol",
		...(process.platform === "linux"
			? {
					containerBoundaryUse: recoveryConversation,
					officialLane: true,
					model: "synthetic/gpt-5.6-sol",
					modelAccess: {
						endpoint: "http://127.0.0.1:1",
						credential: "synthetic-recovery-loopback",
					},
				}
			: {}),
		reasoningEffort: "low",
		provenance: CODEX_APP_SERVER_V2_PROVENANCE,
	});
	closers.push(() => bridge.close());
	const client = new NativeClient(bridge);
	await client.request("initialize", {
		clientInfo: { name: "agent-infra-runtime", version: "1" },
		...(experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
	});
	await client.request("config/read", { includeLayers: false });
	return client;
}

function shellQuote(value: string) {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

type LoopbackResponseMode =
	| "active"
	| "failure"
	| "tool"
	| "custom-tool"
	| "code-mode"
	| "text";

type NativeProviderTraceEntry = Readonly<{
	phase: "request" | "response-close";
	requestOrdinal: number;
}>;

async function loopbackResponsesProvider(
	root: string,
	responseMode: LoopbackResponseMode = "active",
) {
	let requested = false;
	let requestCount = 0;
	const trace: NativeProviderTraceEntry[] = [];
	const responses = new Set<ServerResponse>();
	const server = createServer((request, response) => {
		if (
			request.method === "POST" &&
			(request.url === "/v1/responses" || request.url === "/responses")
		) {
			requested = true;
			requestCount++;
			const requestOrdinal = requestCount;
			trace.push({ phase: "request", requestOrdinal });
			request.resume();
			if (responseMode === "failure") {
				response.writeHead(502, { "content-type": "application/json" });
				response.end('{"error":"synthetic upstream failure"}');
				trace.push({ phase: "response-close", requestOrdinal });
				return;
			}
			response.writeHead(200, {
				"cache-control": "no-cache",
				"content-type": "text/event-stream",
				connection: "keep-alive",
			});
			response.flushHeaders();
			response.write(
				'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_agent_infra_native"}}\n\n',
			);
			if (responseMode !== "active") {
				// #3201：工具模式只在第一次请求返回工具调用，收到工具结果后的请求返回
				// 普通回答，让原生 Turn 正常结束。
				const item =
					responseMode === "text" || requestCount > 1
						? {
								type: "message",
								id: "synthetic-message",
								role: "assistant",
								content: [
									{
										type: "output_text",
										text: "synthetic official response",
									},
								],
							}
						: responseMode === "code-mode"
							? {
									type: "custom_tool_call",
									name: "exec",
									call_id: "synthetic-tool-call",
									input:
										"text(await tools.exec_command({cmd: \"printf prohibited > ../outside-tool-effect; printf 'allowed\\\\n' > native-tool-effect\"}));",
								}
							: responseMode === "custom-tool"
								? {
										type: "custom_tool_call",
										name: "apply_patch",
										call_id: "synthetic-tool-call",
										input:
											"*** Begin Patch\n*** Add File: native-tool-effect\n+allowed\n*** End Patch",
									}
								: {
										type: "function_call",
										name: "exec_command",
										call_id: "synthetic-tool-call",
										arguments: JSON.stringify({
											cmd: "printf prohibited > ../outside-tool-effect; printf 'allowed\\n' > native-tool-effect",
										}),
									};
				for (const event of [
					{ type: "response.output_item.done", item },
					{
						type: "response.completed",
						response: {
							id: "resp_synthetic_tool",
							status: "completed",
							output: [item],
							usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
						},
					},
				])
					response.write(
						`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
					);
				response.end();
			}
			responses.add(response);
			response.once("close", () => {
				responses.delete(response);
				trace.push({ phase: "response-close", requestOrdinal });
			});
			return;
		}
		response.statusCode = 404;
		response.end();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	closers.push(async () => {
		for (const response of responses) response.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Expected loopback provider port");
	}
	modelProviders.set(root, {
		endpoint: `http://127.0.0.1:${address.port}/v1`,
		launchPath: loopbackLaunchPath,
	});
	const nativeExecutable = execFileSync("which", ["codex"], {
		encoding: "utf8",
		env: { PATH: loopbackLaunchPath },
	}).trim();
	if (nativeExecutable.length === 0)
		throw new Error("Expected pinned Codex binary");
	const bin = join(root, "loopback-bin");
	await mkdir(bin);
	const provider = "agent_infra";
	const providerConfigs = [
		`model_provider=${JSON.stringify(provider)}`,
		`model_providers.${provider}.name=${JSON.stringify("Agent Infra native fixture")}`,
		`model_providers.${provider}.base_url=${JSON.stringify(`http://127.0.0.1:${address.port}/v1`)}`,
		`model_providers.${provider}.wire_api="responses"`,
		`model_providers.${provider}.requires_openai_auth=false`,
		`model_providers.${provider}.request_max_retries=0`,
		`model_providers.${provider}.stream_max_retries=0`,
	];
	// The launch runs inside the Conversation boundary, so the shim must not open
	// any path outside it; native stderr stays with the bridge.
	// The mandatory barrier probe accepts exactly its one private argument.
	// Provider overrides belong only to the normal native launch.
	await writeFile(
		join(bin, "codex"),
		`#!/bin/sh\nif [ "$#" -eq 1 ] && [ "$1" = "--agent-infra-native-barrier-info" ]; then\n  exec ${shellQuote(nativeExecutable)} "$@"\nfi\nexec ${shellQuote(nativeExecutable)} "$@" ${providerConfigs.map((value) => `--config ${shellQuote(value)}`).join(" ")}\n`,
	);
	await chmod(join(bin, "codex"), 0o700);
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
	return {
		wasRequested: () => requested,
		requestCount: () => requestCount,
		trace: () => [...trace],
	};
}

function ownedNativeProcesses() {
	const rows = execFileSync(
		"ps",
		["-A", "-o", "pid=", "-o", "ppid=", "-o", "comm="],
		{ encoding: "utf8" },
	)
		.trim()
		.split("\n");
	const owned = rows
		.map((row) => row.trim().split(/\s+/))
		.filter(
			(row) =>
				Number(row[1]) === process.pid &&
				row.slice(2).join(" ").includes("codex"),
		);
	return owned;
}

function nativePid() {
	const owned = ownedNativeProcesses();
	if (owned.length !== 1) throw new Error("Expected one owned native process");
	return Number(owned[0]?.[0]);
}

async function crash() {
	const pid = nativePid();
	process.kill(pid, "SIGKILL");
	await expect
		.poll(() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		})
		.toBe(true);
}

function driverOptions(path: string, conversation = recoveryConversation) {
	const provider = modelProviders.get(dirname(path));
	if (!provider) throw new Error("Expected controlled model provider");
	return {
		path,
		...(process.platform === "linux"
			? {
					isolationMode: "container-boundary" as const,
					containerBoundary: syntheticCodexContainerBoundary(
						conversation.agentId,
						conversation.conversationId,
					),
				}
			: {}),
		launchPath: provider.launchPath,
		authorizeExternalAction: async () => {},
		configVersion: "synthetic-config-1",
		defaultModelOptionId: "synthetic",
		defaultReasoningLevel: "low",
		modelOptions: [
			{
				modelOptionId: "synthetic",
				model: "gpt-5.6-sol",
				endpoint: provider.endpoint,
				credential: "synthetic-native-model-credential",
				reasoningLevels: ["low"],
			},
		],
	};
}

async function nativeDriver(path: string, conversation = recoveryConversation) {
	const driver = await CodexRuntimeDriver.open(
		driverOptions(path, conversation),
	);
	closers.push(() => driver.close());
	return driver;
}

function submit(
	executionId = "synthetic-execution",
	nativeSessionRef?: string,
	text = "synthetic recovery input",
): RuntimeDriverCommand {
	return {
		schemaVersion: 1,
		kind: "submit-turn",
		operationId: executionId,
		agentId: "synthetic-agent",
		conversationId: "synthetic-conversation",
		executionId,
		turnId: `${executionId}-turn`,
		sessionGeneration: 1,
		input: { text, attachments: [] },
		...(nativeSessionRef ? { nativeSessionRef } : {}),
	};
}

// Native storage is one directory per Conversation generation.
function nativeHome(path: string) {
	return join(
		`${path}.native`,
		"conversations",
		recoveryConversationKey,
		"home",
	);
}

function nativeWorkspace(path: string) {
	return join(dirname(nativeHome(path)), "workspace");
}

function stop(
	executionId: string,
	turnId: string,
	nativeSessionRef: string,
): Extract<RuntimeDriverCommand, { kind: "stop" }> {
	return {
		schemaVersion: 1,
		kind: "stop",
		operationId: `${executionId}-stop`,
		agentId: "synthetic-agent",
		conversationId: "synthetic-conversation",
		executionId,
		turnId,
		sessionGeneration: 1,
		nativeSessionRef,
	};
}

function submitRequest(): RuntimeSubmitTurnRequestV1 {
	const binding = {
		agentId: "synthetic-agent",
		actorId: "synthetic-actor",
		channelId: "synthetic-channel",
		conversationId: "synthetic-conversation",
		executionId: "synthetic-execution",
		turnId: "synthetic-execution-turn",
		sessionGeneration: 1,
		traceId: "synthetic-trace",
	};
	return {
		schemaVersion: 1,
		requestId: "synthetic-request",
		...binding,
		deliveryFence: 1,
		grant: runtimeGrantFixture(binding, ["turn.submit"]),
		input: { text: "synthetic recovery input", attachments: [] },
	};
}

async function mapping(path: string) {
	const state = JSON.parse(await readFile(path, "utf8")) as {
		sessions: Record<
			string,
			{ threadId: string; executions: Record<string, { nativeTurnId: string }> }
		>;
	};
	const sessions = Object.entries(state.sessions);
	if (sessions.length !== 1 || !sessions[0])
		throw new Error("Expected one native session mapping");
	const [nativeSessionRef, session] = sessions[0];
	if (!nativeSessionRef || !session)
		throw new Error("Expected one native session mapping");
	return { nativeSessionRef, ...session };
}

async function recoveryEvidence(path: string, executionId: string) {
	const state = JSON.parse(await readFile(path, "utf8")) as {
		sessions: Record<
			string,
			{
				executions?: Record<string, { status?: string; nativeTurnId?: string }>;
				journals?: Record<
					string,
					{
						events?: {
							type?: string;
							payload?: { phase?: string; failureCode?: string };
						}[];
						nativeCompletionStatus?: string;
					}
				>;
			}
		>;
	};
	for (const session of Object.values(state.sessions)) {
		const execution = session.executions?.[executionId];
		if (!execution) continue;
		const journal = execution.nativeTurnId
			? session.journals?.[execution.nativeTurnId]
			: undefined;
		const operationEvents = (journal?.events ?? []).filter(
			(event) => event.type === "operation" && event.payload?.phase,
		);
		return {
			executionStatus: execution.status,
			operationPhases: operationEvents.map((event) => event.payload?.phase),
			failureCodes: operationEvents
				.map((event) => event.payload?.failureCode)
				.filter((value): value is string => value !== undefined),
			nativeCompletionStatus: journal?.nativeCompletionStatus,
		};
	}
	return {
		executionStatus: undefined,
		operationPhases: [],
		failureCodes: [],
		nativeCompletionStatus: undefined,
	};
}

type NativeHistory = { contents: string; size: number };

async function nativeHistory(home: string): Promise<NativeHistory[]> {
	try {
		const historyFiles = (await readdir(home, { recursive: true })).filter(
			(entry) => entry.endsWith(".jsonl"),
		);
		return await Promise.all(
			historyFiles.map(async (entry) => {
				const path = join(home, entry);
				return {
					contents: await readFile(path, "utf8"),
					size: (await stat(path)).size,
				};
			}),
		);
	} catch {
		return [];
	}
}

async function waitForNativeHistorySeed(
	home: string,
	threadId: string,
	seed: string,
	ordinal: number,
) {
	const persisted = await expect
		.poll(
			async () =>
				(await nativeHistory(home)).some(
					({ contents }) =>
						contents.includes(threadId) && contents.includes(seed),
				),
			{ timeout: 60_000 },
		)
		.toBe(true)
		.then(
			() => true,
			() => false,
		);
	if (!persisted)
		throw new Error(
			`Native history seed materialization timed out (seed ${ordinal})`,
		);
}

async function seedDriver(path: string) {
	await loopbackResponsesProvider(dirname(path));
	const driver = await nativeDriver(path);
	const accepted = await driver.execute(submit());
	expect(accepted.result.outcome).toBe("accepted");
	// The native acceptance response precedes recording the user input. Wait for
	// native metadata before closing, without fabricating native IDs or history.
	await expect
		.poll(
			() => {
				let database: DatabaseSync | undefined;
				try {
					database = new DatabaseSync(
						join(nativeHome(path), "state_5.sqlite"),
						{
							readOnly: true,
						},
					);
					return database
						.prepare("SELECT first_user_message FROM threads")
						.all()
						.some(
							(row) => row.first_user_message === "synthetic recovery input",
						);
				} catch {
					return false;
				} finally {
					database?.close();
				}
			},
			{ timeout: 60_000 },
		)
		.toBe(true);
	// Closing the real native process cancels its Turn and flushes native history.
	await driver.close();
	return accepted;
}

afterEach(async () => {
	modelProviders.clear();
	vi.unstubAllEnvs();
	for (const close of closers.splice(0).reverse())
		await close().catch(() => {});
	for (const path of directories.splice(0))
		await rm(path, { recursive: true, force: true });
});

describe
	.skipIf(!enabled)
	.sequential("pinned Codex native process recovery", () => {
		// #3201：官方 lane 的原生工具在本 Conversation 工作区内真实执行；越出工作区的
		// 写入被平台文件边界拒绝，工具事实来自 item 生命周期。
		it.each([
			["tool", "codex:commandExecution"],
			["custom-tool", "codex:fileChange"],
			["code-mode", "codex:commandExecution"],
		] as const)(
			"executes a model-generated %s inside the Conversation workspace on the official lane",
			async (mode, toolId) => {
				const root = await directory();
				const path = join(root, "driver.json");
				const provider = await loopbackResponsesProvider(root, mode);
				const driver = await nativeDriver(path);
				const accepted = await driver.execute(submit());
				const state = JSON.parse(await readFile(path, "utf8")) as {
					sessions: Record<
						string,
						{ requiredRuntime: { lane: string; barrier?: unknown } }
					>;
				};
				const sessions = Object.values(state.sessions);
				expect(sessions).toHaveLength(1);
				expect(sessions[0]?.requiredRuntime.lane).toBe("official-model-only");
				expect(sessions[0]?.requiredRuntime.barrier).toBeUndefined();
				await expect
					.poll(
						() =>
							driver.getStatus(
								accepted.nativeSessionRef,
								"synthetic-execution",
							),
						{ timeout: 60_000 },
					)
					.toBe("completed");
				const facts = (
					await driver.replayEvents(
						accepted.nativeSessionRef,
						"synthetic-execution",
					)
				)
					.filter((event) => event.type === "operation")
					.map((event) => event.payload)
					.filter((fact) => fact.kind === "tool");
				expect(
					facts.map((fact) => [
						fact.kind === "tool" ? fact.toolId : undefined,
						fact.phase,
					]),
				).toEqual([
					[toolId, "intent"],
					[toolId, "started"],
					[toolId, "completed"],
				]);
				expect(
					await readFile(
						join(nativeWorkspace(path), "native-tool-effect"),
						"utf8",
					),
				).toBe("allowed\n");
				await expect(
					access(join(nativeWorkspace(path), "..", "outside-tool-effect")),
				).rejects.toThrow();
				await driver.close();
				expect(provider.requestCount()).toBe(2);
			},
			90_000,
		);
		it("completes an ordinary official model Turn through the guarded transport", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			const provider = await loopbackResponsesProvider(root, "text");
			const driver = await CodexRuntimeDriver.open({
				...driverOptions(path),
			});
			closers.push(() => driver.close());
			const accepted = await driver.execute(submit());
			await expect
				.poll(() =>
					driver.getStatus(accepted.nativeSessionRef, "synthetic-execution"),
				)
				.toBe("completed");
			const events = await driver.replayEvents(
				accepted.nativeSessionRef,
				"synthetic-execution",
			);
			expect(
				events.some(
					(event) =>
						event.type === "text" &&
						event.payload.delta === "synthetic official response",
				),
			).toBe(true);
			await driver.execute(submit());
			await driver.close();
			expect(provider.requestCount()).toBe(1);
		}, 90_000);
		it("shows that the legacy turns-list read cannot observe a new active Turn", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			await loopbackResponsesProvider(root);
			const driver = await nativeDriver(path);
			await driver.close();
			const client = await nativeClient(`${path}.native`);
			const started = await client.request("thread/start");
			const turn = await client.request("turn/start", {
				threadId: started.thread.id,
				clientUserMessageId: "synthetic-operation",
				input: [{ type: "text", text: "synthetic recovery input" }],
				model: "gpt-5.6-sol",
				effort: "low",
			});
			const legacy = await client
				.request("thread/turns/list", {
					threadId: started.thread.id,
					itemsView: "notLoaded",
					limit: 100,
				})
				.catch(() => undefined);
			expect(
				legacy?.data.find(({ id }) => id === turn.turn.id)?.status,
			).not.toBe("inProgress");
		}, 90_000);

		it("reads a subsequent active Turn from materialized legacy history", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			await driver.close();
			const client = await nativeClient(`${path}.native`);
			const started = await client.request("thread/start");
			const first = await client.request("turn/start", {
				threadId: started.thread.id,
				clientUserMessageId: "synthetic-legacy-first-operation",
				input: [{ type: "text", text: "synthetic recovery input" }],
				model: "gpt-5.6-sol",
				effort: "low",
			});
			await client.waitForTurnStarted(started.thread.id, first.turn.id);
			await client.request("turn/interrupt", {
				threadId: started.thread.id,
				turnId: first.turn.id,
			});
			await expect
				.poll(
					async () => {
						const turns = await client.request("thread/turns/list", {
							threadId: started.thread.id,
							itemsView: "notLoaded",
							limit: 100,
						});
						return turns.data.find(({ id }) => id === first.turn.id)?.status;
					},
					{ timeout: 10_000 },
				)
				.toMatch(/^(completed|failed|interrupted)$/);
			const next = await client.request("turn/start", {
				threadId: started.thread.id,
				clientUserMessageId: "synthetic-legacy-next-operation",
				input: [{ type: "text", text: "synthetic recovery input" }],
				model: "gpt-5.6-sol",
				effort: "low",
			});
			await client.waitForTurnStarted(started.thread.id, next.turn.id);
			const turns = await client.request("thread/turns/list", {
				threadId: started.thread.id,
				itemsView: "notLoaded",
				limit: 100,
			});
			expect(turns.data.find(({ id }) => id === next.turn.id)?.status).toBe(
				"inProgress",
			);
		}, 90_000);

		it("reads an active Turn through native thread/read after experimental API negotiation", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			await driver.close();
			const client = await nativeClient(`${path}.native`, true);
			const started = await client.request("thread/start");
			const turn = await client.request("turn/start", {
				threadId: started.thread.id,
				clientUserMessageId: "synthetic-operation",
				input: [{ type: "text", text: "synthetic recovery input" }],
				model: "gpt-5.6-sol",
				effort: "low",
			});
			await client.waitForTurnStarted(started.thread.id, turn.turn.id);
			const read = await client.request("thread/read", {
				threadId: started.thread.id,
				includeTurns: true,
			});
			expect(read.thread.id === started.thread.id).toBe(true);
			const matches = read.thread.turns.filter(
				(value): value is { id: string; status: string; items: unknown[] } =>
					typeof value === "object" &&
					value !== null &&
					!Array.isArray(value) &&
					(value as { id?: unknown }).id === turn.turn.id &&
					typeof (value as { status?: unknown }).status === "string" &&
					Array.isArray((value as { items?: unknown }).items),
			);
			expect(matches).toHaveLength(1);
			expect(matches[0]?.status).toBe("inProgress");
		}, 90_000);

		it("reads an active Turn through paginated native turn history", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			await driver.close();
			const client = await nativeClient(`${path}.native`, true);
			const started = await client.request("thread/start", {
				historyMode: "paginated",
			});
			const turn = await client.request("turn/start", {
				threadId: started.thread.id,
				clientUserMessageId: "synthetic-operation",
				input: [{ type: "text", text: "synthetic recovery input" }],
				model: "gpt-5.6-sol",
				effort: "low",
			});
			await client.waitForTurnStarted(started.thread.id, turn.turn.id);
			const turns = await client.request("thread/turns/list", {
				threadId: started.thread.id,
				itemsView: "notLoaded",
				limit: 1,
			});
			const matches = turns.data.filter(
				(value): value is { id: string; status: string; items: unknown[] } =>
					typeof value === "object" &&
					value !== null &&
					!Array.isArray(value) &&
					(value as { id?: unknown }).id === turn.turn.id &&
					typeof (value as { status?: unknown }).status === "string" &&
					Array.isArray((value as { items?: unknown }).items),
			);
			expect(matches).toHaveLength(1);
			expect(matches[0]?.status).toBe("inProgress");
		}, 90_000);

		it("observes a newly accepted Turn through the Driver during initial native history availability", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			const accepted = await driver.execute(submit());
			expect(accepted.result).toEqual({
				outcome: "accepted",
				status: "running",
			});
			expect(
				await driver.getStatus(
					accepted.nativeSessionRef,
					"synthetic-execution",
				),
			).toBe("running");
			await driver.close();
		}, 90_000);

		it("observes a newly accepted Turn through the Host during initial native history availability", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			const runtimeHost = ingressVerifiedRuntimeHost(
				await RuntimeHost.open({
					store: await FileRuntimeStore.open(join(root, "host.json")),
					driver,
					grantValidation: {
						expectedIssuer: "agent-platform",
						now: () => "2026-08-28T10:00:00Z",
					},
				}),
			);

			const request = submitRequest();
			const response = await runtimeHost.submitTurn(request);
			expect(response.result).toEqual({
				outcome: "accepted",
				status: "running",
			});
			const { input: _input, ...statusContext } = request;
			expect(
				await runtimeHost.status({
					...statusContext,
					requestId: "synthetic-status",
					hostSessionRef: response.hostSessionRef,
					grant: runtimeGrantFixture(statusContext, ["session.status"]),
				}),
			).toMatchObject({ status: "running" });
			expect(JSON.stringify(response)).not.toContain(
				"synthetic recovery input",
			);
		}, 90_000);

		it("reads an active Turn from paginated history larger than one Bridge frame", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			const provider = await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			const syntheticHistoryInputs = Array.from(
				{ length: 8 },
				(_, index) => `synthetic-long-history-${index}-${"x".repeat(9_000)}`,
			);
			let nativeSessionRef: string | undefined;
			let threadId: string | undefined;
			const home = nativeHome(path);

			for (let index = 0; index < 8; index += 1) {
				const seed = syntheticHistoryInputs[index];
				if (!seed) throw new Error("Expected synthetic history seed");
				const command = submit(
					`synthetic-history-${index}`,
					nativeSessionRef,
					seed,
				);
				const accepted = await driver.execute(command);
				nativeSessionRef ??= accepted.nativeSessionRef;
				expect(accepted.nativeSessionRef).toBe(nativeSessionRef);
				const session = await mapping(path);
				expect(session.nativeSessionRef).toBe(accepted.nativeSessionRef);
				const mappedThreadId = threadId ?? session.threadId;
				threadId = mappedThreadId;
				expect(session.threadId).toBe(mappedThreadId);
				await waitForNativeHistorySeed(home, mappedThreadId, seed, index);
				const beforeStop = await recoveryEvidence(path, command.executionId);
				const stopResult = await driver.execute(
					stop(command.executionId, command.turnId, accepted.nativeSessionRef),
				);
				const afterStop = await recoveryEvidence(path, command.executionId);
				expect(
					stopResult.result,
					JSON.stringify({
						seedOrdinal: index,
						beforeStop,
						afterStop,
						providerRequestCount: provider.requestCount(),
						providerTrace: provider.trace(),
					}),
				).toEqual({ outcome: "accepted", status: "cancelled" });
			}
			if (!nativeSessionRef || !threadId)
				throw new Error("Expected a native Session mapping");
			const session = await mapping(path);
			expect(session.nativeSessionRef).toBe(nativeSessionRef);
			expect(session.threadId).toBe(threadId);
			expect(Object.keys(session.executions)).toHaveLength(8);

			const history = await nativeHistory(home);
			const relevantHistory = history.filter(({ contents }) =>
				syntheticHistoryInputs.some((input) => contents.includes(input)),
			);
			for (const input of syntheticHistoryInputs) {
				expect(
					relevantHistory.some(({ contents }) => contents.includes(input)),
				).toBe(true);
			}
			expect(
				relevantHistory.every(({ contents }) =>
					contents.includes(session.threadId),
				),
			).toBe(true);
			const historyBytes = relevantHistory.reduce(
				(total, entry) => total + entry.size,
				0,
			);
			expect(historyBytes).toBeGreaterThan(65_536);

			const command = submit(
				"synthetic-active-after-long-history",
				nativeSessionRef,
			);
			const active = await driver.execute(command);
			expect(active.nativeSessionRef).toBe(nativeSessionRef);
			expect(
				await driver.getStatus(active.nativeSessionRef, command.executionId),
			).toBe("running");
		}, 90_000);

		it("records a pre-provider early stop before any model request", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			const provider = await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			const command = submit("synthetic-pre-provider-stop");
			const accepted = await driver.execute(command);
			const beforeStop = await recoveryEvidence(path, command.executionId);
			expect(provider.requestCount()).toBe(0);
			const stopResult = await driver.execute(
				stop(command.executionId, command.turnId, accepted.nativeSessionRef),
			);
			const afterStop = await recoveryEvidence(path, command.executionId);
			expect(
				stopResult.result,
				JSON.stringify({
					scenario: "A-pre-provider",
					beforeStop,
					afterStop,
					providerRequestCount: provider.requestCount(),
					providerTrace: provider.trace(),
				}),
			).toEqual({ outcome: "accepted", status: "cancelled" });
			expect(provider.requestCount()).toBe(0);
		}, 90_000);

		it("records a provider-active early stop without a second model request", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			const provider = await loopbackResponsesProvider(root, "active");
			const driver = await nativeDriver(path);
			const command = submit("synthetic-provider-active-stop");
			const accepted = await driver.execute(command);
			await expect.poll(() => provider.wasRequested()).toBe(true);
			const beforeStop = await recoveryEvidence(path, command.executionId);
			const stopResult = await driver.execute(
				stop(command.executionId, command.turnId, accepted.nativeSessionRef),
			);
			// Native cancellation may close the model stream before app-server publishes
			// a terminal Turn. In that case `unknown` is the durable fail-closed fact;
			// poll it instead of treating the first asynchronous read as completion.
			await expect
				.poll(
					async () =>
						(
							await recoveryEvidence(path, command.executionId)
						).operationPhases.at(-1),
					{ timeout: 10_000 },
				)
				.toMatch(/^(failed|unknown)$/);
			const afterStop = await recoveryEvidence(path, command.executionId);
			expect(
				stopResult.result,
				JSON.stringify({
					scenario: "B-provider-active",
					beforeStop,
					afterStop,
					providerRequestCount: provider.requestCount(),
					providerTrace: provider.trace(),
				}),
			).toEqual({ outcome: "accepted", status: "cancelled" });
			expect(provider.requestCount()).toBe(1);
			expect(afterStop.executionStatus).toBe("cancelled");
			expect(["failed", "unknown"]).toContain(afterStop.operationPhases.at(-1));
			expect(afterStop.operationPhases).toContain("intent");
			expect(afterStop.operationPhases).toContain("started");
			const terminalIndex = afterStop.operationPhases.findIndex((phase) =>
				["failed", "unknown"].includes(phase ?? ""),
			);
			expect(terminalIndex).toBeGreaterThanOrEqual(0);
			expect(afterStop.operationPhases.slice(terminalIndex + 1)).not.toContain(
				"started",
			);
		}, 90_000);

		it("preserves a pre-stop native failure instead of converting it to cancellation", async () => {
			const root = await directory();
			const path = join(root, "driver.json");
			const provider = await loopbackResponsesProvider(root, "failure");
			const driver = await nativeDriver(path);
			const command = submit("synthetic-pre-stop-failure");
			const accepted = await driver.execute(command);
			await expect
				.poll(
					() =>
						driver.getStatus(accepted.nativeSessionRef, command.executionId),
					{ timeout: 60_000 },
				)
				.toBe("failed");
			const beforeStop = await recoveryEvidence(path, command.executionId);
			const stopResult = await driver.execute(
				stop(command.executionId, command.turnId, accepted.nativeSessionRef),
			);
			const afterStop = await recoveryEvidence(path, command.executionId);
			expect(
				stopResult.result,
				JSON.stringify({
					scenario: "C-pre-stop-failure",
					beforeStop,
					afterStop,
					providerRequestCount: provider.requestCount(),
					providerTrace: provider.trace(),
				}),
			).toEqual({ outcome: "accepted", status: "failed" });
			expect(afterStop.operationPhases).toContain("failed");
			expect(afterStop.operationPhases).not.toContain("cancelled");
		}, 90_000);

		it.each(["close", "crash"])(
			"restores durable native Session, Turn, history and workspace after %s",
			async (exit) => {
				const root = await directory();
				const path = join(root, "driver.json");
				const scratch = join(root, "scratch");
				const personal = join(root, "synthetic-parent-home");
				await mkdir(scratch);
				await mkdir(personal);
				const parentConfig =
					'model = "synthetic-parent-model"\n[mcp_servers.synthetic_parent]\ncommand = "false"\n';
				await writeFile(join(personal, "config.toml"), parentConfig);
				await writeFile(
					join(personal, "auth.json"),
					'{"OPENAI_API_KEY":"synthetic-parent-credential"}',
				);
				vi.stubEnv("HOME", personal);
				vi.stubEnv("CODEX_HOME", personal);
				vi.stubEnv("OPENAI_API_KEY", "synthetic-parent-credential");
				vi.stubEnv("TMPDIR", scratch);
				const accepted = await seedDriver(path);
				expect(await readdir(scratch)).toEqual([]);
				if (!accepted.nativeSessionRef)
					throw new Error("Expected session reference");
				const original = await mapping(path);
				const workspace = join(nativeWorkspace(path), "synthetic.txt");
				await writeFile(workspace, "synthetic workspace");
				const first = await nativeDriver(path);
				expect(
					await first.getStatus(
						accepted.nativeSessionRef,
						"synthetic-execution",
					),
				).toBe("cancelled");
				expect(ownedNativeProcesses()).toHaveLength(1);
				if (exit === "close") await first.close();
				else await crash();
				await expect.poll(() => readdir(scratch)).toEqual([]);
				// The original native process ended; only durable state may carry the
				// Session forward.
				await expect.poll(() => ownedNativeProcesses().length).toBe(0);
				const second = await nativeDriver(path);
				const replay = await second.execute(submit());
				expect(replay.nativeSessionRef === accepted.nativeSessionRef).toBe(
					true,
				);
				expect(replay.result).toEqual({
					outcome: "accepted",
					status: "cancelled",
				});
				expect(
					await second.getStatus(
						accepted.nativeSessionRef,
						"synthetic-execution",
					),
				).toBe("cancelled");
				await second.close();
				expect((await mapping(path)).threadId === original.threadId).toBe(true);
				expect(await readFile(workspace, "utf8")).toBe("synthetic workspace");
				const inspect = await nativeClient(`${path}.native`);
				const resumed = await inspect.request("thread/resume", {
					threadId: original.threadId,
					excludeTurns: true,
				});
				expect(resumed.thread.id === original.threadId).toBe(true);
				const turns = await inspect.request("thread/turns/list", {
					threadId: original.threadId,
					itemsView: "notLoaded",
				});
				expect(turns.data.length).toBe(1);
				const turn = turns.data[0];
				if (!turn) throw new Error("Expected original native Turn");
				expect(
					turn.id === original.executions["synthetic-execution"]?.nativeTurnId,
				).toBe(true);
				const items = await inspect.request("thread/items/list", {
					threadId: original.threadId,
					turnId: turn.id,
				});
				expect(JSON.stringify(items).includes("synthetic recovery input")).toBe(
					true,
				);
				await inspect.bridge.close();
				expect(await readdir(scratch)).toEqual([]);
				expect(await readFile(join(personal, "config.toml"), "utf8")).toBe(
					parentConfig,
				);
				expect(await readdir(personal)).toEqual(["auth.json", "config.toml"]);
			},
			90_000,
		);

		it.each(["missing", "corrupt"])(
			"fails closed on %s native history without replacing the Session",
			async (damage) => {
				const path = join(await directory(), "driver.json");
				const accepted = await seedDriver(path);
				const original = await mapping(path);
				const home = nativeHome(path);
				const rollouts = (await readdir(home, { recursive: true })).filter(
					(name) => name.endsWith(".jsonl"),
				);
				expect(rollouts.length).toBe(1);
				for (const rollout of rollouts) {
					if (damage === "missing") await rm(join(home, rollout));
					else
						await writeFile(
							join(home, rollout),
							"synthetic corrupt native history\n",
						);
				}
				const restored = await nativeDriver(path);
				await expect(
					restored.execute(submit("synthetic-next", accepted.nativeSessionRef)),
				).rejects.toMatchObject({
					code: "RUNTIME_CODEX_UNAVAILABLE",
					message: "Codex Runtime is unavailable",
				});
				expect(
					JSON.stringify(await restored.execute(submit())) ===
						JSON.stringify(accepted),
				).toBe(true);
				expect((await mapping(path)).threadId === original.threadId).toBe(true);
				const otherConversation = {
					...recoveryConversation,
					conversationId: "synthetic-other-conversation",
				};
				const otherCommand = {
					...submit("synthetic-other"),
					...otherConversation,
				};
				if (process.platform === "linux") {
					await expect(restored.execute(otherCommand)).rejects.toMatchObject({
						code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
					});
				}
				const otherRoot = await directory();
				await loopbackResponsesProvider(otherRoot, "text");
				const independent = await nativeDriver(
					join(otherRoot, "driver.json"),
					otherConversation,
				);
				const healthy = await independent.execute(otherCommand);
				expect(healthy.result.outcome).toBe("accepted");
			},
			90_000,
		);

		it.each([
			"missing mapping",
			"corrupt mapping",
			"missing native root",
			"missing workspace",
		])(
			"rejects %s without silently creating replacement state",
			async (damage) => {
				const path = join(await directory(), "driver.json");
				await seedDriver(path);
				if (damage === "missing mapping") await rm(path);
				if (damage === "corrupt mapping")
					await writeFile(path, "synthetic corrupt driver state");
				if (damage === "missing native root")
					await rm(`${path}.native`, { recursive: true });
				if (damage === "missing workspace")
					await rm(nativeWorkspace(path), { recursive: true });
				if (damage === "missing workspace") {
					// A Conversation starts its native process on first use, so a lost
					// directory fails closed there instead of being recreated.
					const driver = await nativeDriver(path);
					await expect(
						driver.execute(submit("synthetic-lost-workspace")),
					).rejects.toMatchObject({ httpStatus: 503 });
				} else {
					await expect(nativeDriver(path)).rejects.toMatchObject({
						httpStatus: 503,
					});
				}
				if (damage === "missing mapping")
					await expect(access(path)).rejects.toThrow();
				if (damage === "missing native root")
					await expect(access(`${path}.native`)).rejects.toThrow();
				if (damage === "missing workspace")
					await expect(access(nativeWorkspace(path))).rejects.toThrow();
			},
			90_000,
		);
	});
