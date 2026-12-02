// Lifecycle adapted from Paseo acp-agent.ts at d1b705a0cd91617a5707fae25d80cb0be3057950.
// Copyright (c) 2025-present Mohamed Boudra. Apache-2.0; see THIRD_PARTY_NOTICES.md.

import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import {
	type ContentBlock,
	client,
	type McpServer,
	PROTOCOL_VERSION,
	type SessionConfigOption,
	type SessionNotification,
	type ToolCall,
} from "@agentclientprotocol/sdk";
import {
	type AcpNativeCommandDirectoryV1,
	type AcpNativeCommandV1,
	createAcpNativeCommandDirectoryV1,
} from "./acp-native-command.js";
import { spawnAcpProcess } from "./acp-process.js";
import { acpStream } from "./acp-stream.js";
import type { RuntimeNativeCommandCommandV1 } from "./driver.js";
import type { NativePromptV1 } from "./session-runtime-driver.js";

const deadlineElapsed = Symbol("deadline elapsed");
// OpenCode 1.19 bounds response headers and idle SSE reads to five minutes in timeoutFetch.
const openCodeModelIdleTimeoutMs = 300_000;

async function waitWithin<T>(
	pending: Promise<T>,
	timeoutMs: number,
	nextWait?: () => number,
): Promise<T | typeof deadlineElapsed> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			pending,
			new Promise<typeof deadlineElapsed>((resolve) => {
				const onTimeout = () => {
					const remaining = nextWait?.() ?? 0;
					if (remaining > 0) timer = setTimeout(onTimeout, remaining);
					else resolve(deadlineElapsed);
				};
				timer = setTimeout(onTimeout, timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function incompleteToolInput(value: unknown) {
	return (
		value == null ||
		(typeof value === "object" &&
			!Array.isArray(value) &&
			Object.keys(value).length === 0)
	);
}

type AcpPermissionTool = Pick<
	ToolCall,
	"toolCallId" | "kind" | "rawInput" | "title"
>;

export interface AcpLaunch {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	/** Explicit absolute prompt deadline, including time spent on an active model. */
	promptTimeoutMs?: number;
	close?: () => Promise<void>;
	/** Reset per-execution transport state before reusing this native session. */
	beginTurn?: () => void;
	/** A launch can retire reuse after a transport or process failure. */
	reusable?: () => boolean;
	authorize?: (tool: AcpPermissionTool) => Promise<boolean>;
	/** Only an unclaimed path delegates to the ordinary tool policy. */
	authorizeDeploymentRead?: (
		tool: AcpPermissionTool,
		commands?: readonly AcpNativeCommandV1[],
	) => Promise<false | (() => void) | undefined>;
	preparePrompt?: (commands?: readonly AcpNativeCommandV1[]) => Promise<void>;
	finishTool?: (
		toolCallId: string,
		status: "completed" | "failed",
	) => Promise<void>;
	assertUnambiguousSkill?: (name?: string) => void;
	/** Session-scoped MCP servers assembled by the trusted Runtime adapter. */
	mcpServers?: readonly McpServer[];
	/** OpenCode exposes command and compaction RPCs beyond generic ACP prompt. */
	nativeCommandMode?: "opencode";
	/** Some native peers send display metadata, not tool arguments, in permissions. */
	permissionInputSource?: "announced";
}

export async function openAcpSession(options: {
	launch: AcpLaunch;
	modelIdleMs?: () => number | undefined;
	directory: string;
	cwd: string;
	nativeId?: string;
	/** Cancel initialization before a native Session handle is available. */
	signal?: AbortSignal;
	update: (
		notification: SessionNotification,
		observedAt?: { wall: number; monotonic: number },
	) => Promise<void>;
	/** Batch only the durable write; each notification remains an independent journal event. */
	updateBatch?: (
		notifications: readonly SessionNotification[],
	) => Promise<void>;
	recordOperationFact?: (fact: RuntimeOperationFactV2) => Promise<void>;
	modelFact?: () =>
		| Extract<RuntimeOperationFactV2, { kind: "model" }>["model"]
		| undefined;
}) {
	if (options.signal?.aborted) {
		await options.launch.close?.();
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	}
	const native = await spawnAcpProcess(
		options.directory,
		options.cwd,
		options.launch,
	).catch(async () => {
		await options.launch.close?.();
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	});
	let processExited = false;
	void native.exited.then(() => {
		processExited = true;
	});
	const { child, exited } = native;
	let updates = Promise.resolve();
	let pendingText:
		| { notifications: SessionNotification[]; text: string; bytes: number }
		| undefined;
	let loading = true;
	let commandDirectory: AcpNativeCommandDirectoryV1 | undefined;
	let commandDirectoryUnavailable = false;
	const pendingCommandUpdates = new Map<string, AcpNativeCommandDirectoryV1>();
	let commandDirectoryReady: () => void = () => {};
	const commandsReady = new Promise<void>((resolve) => {
		commandDirectoryReady = resolve;
	});
	const tools = new Map<
		string,
		Pick<ToolCall, "toolCallId" | "kind" | "rawInput" | "title"> & {
			announcement: object;
		}
	>();
	let activeSessionId: string | undefined;
	let cancelRequested = false;
	let notePromptThought: ((sessionId: string) => void) | undefined;
	let currentRecordOperationFact = options.recordOperationFact;
	async function authorizePermission(
		tool: AcpPermissionTool,
		commands?: readonly AcpNativeCommandV1[],
	) {
		const decision = await options.launch.authorizeDeploymentRead?.(
			tool,
			commands,
		);
		return decision ?? options.launch.authorize?.(tool);
	}
	const connection = client({ name: "agent-infra" })
		.onNotification("session/update", async ({ params }) => {
			const update = params.update;
			if (
				params.sessionId === activeSessionId &&
				update.sessionUpdate !== "agent_message_chunk"
			)
				pendingText = undefined;
			if (update.sessionUpdate === "available_commands_update") {
				if (activeSessionId === undefined) {
					if (commandDirectoryUnavailable) return;
					try {
						if (
							!pendingCommandUpdates.has(params.sessionId) &&
							pendingCommandUpdates.size >= 16
						)
							throw new Error("RUNTIME_NATIVE_COMMAND_DIRECTORY_UNAVAILABLE");
						pendingCommandUpdates.set(
							params.sessionId,
							createAcpNativeCommandDirectoryV1({
								nativeId: params.sessionId,
								commands: update.availableCommands,
							}),
						);
					} catch {
						pendingCommandUpdates.clear();
						commandDirectoryUnavailable = true;
						commandDirectoryReady();
					}
					return;
				}
				if (params.sessionId !== activeSessionId) return;
				try {
					commandDirectory = createAcpNativeCommandDirectoryV1({
						nativeId: params.sessionId,
						commands: update.availableCommands,
					});
				} catch {
					commandDirectoryUnavailable = true;
				}
				commandDirectoryReady();
				return;
			}
			if (loading || params.sessionId !== activeSessionId) return;
			if (
				update.sessionUpdate === "tool_call" ||
				update.sessionUpdate === "tool_call_update"
			) {
				const previous = tools.get(update.toolCallId);
				if (update.status === "completed" || update.status === "failed")
					tools.delete(update.toolCallId);
				else
					tools.set(update.toolCallId, {
						announcement:
							update.sessionUpdate === "tool_call"
								? {}
								: (previous?.announcement ?? {}),
						toolCallId: update.toolCallId,
						title: previous?.title ?? update.title ?? "",
						kind: update.kind ?? previous?.kind,
						rawInput: update.rawInput ?? previous?.rawInput,
					});
			}

			// 只合并尚未开始保存的连续文本；acpStream 已限定输入字段，其他通知保留顺序屏障。
			const text =
				update.sessionUpdate === "agent_message_chunk" &&
				update.content.type === "text" &&
				update.content.text.length > 0
					? update.content.text
					: undefined;
			const bytes = text === undefined ? 0 : Buffer.byteLength(text, "utf8");
			if (text !== undefined && bytes <= 16 * 1024) {
				if (pendingText && pendingText.bytes + bytes <= 16 * 1024) {
					pendingText.notifications.push(params);
					pendingText.text += text;
					pendingText.bytes += bytes;
				} else {
					const queued = { notifications: [params], text, bytes };
					pendingText = queued;
					updates = updates.then(async () => {
						if (pendingText === queued) pendingText = undefined;
						if (options.updateBatch)
							return options.updateBatch(queued.notifications);
						for (const notification of queued.notifications)
							await options.update(notification);
					});
				}
			} else {
				pendingText = undefined;
				const observedAt = { wall: Date.now(), monotonic: performance.now() };
				updates = updates.then(async () => {
					if (
						(update.sessionUpdate === "tool_call" ||
							update.sessionUpdate === "tool_call_update") &&
						(update.status === "completed" || update.status === "failed")
					)
						await options.launch.finishTool?.(update.toolCallId, update.status);
					await options.update(params, observedAt);
				});
			}
			await updates.catch(() => {});
		})
		.onRequest("session/request_permission", async ({ params }) => {
			if (params.sessionId === activeSessionId) pendingText = undefined;
			await updates.catch(() => {});
			const requestedInput =
				options.launch.permissionInputSource === "announced"
					? undefined
					: params.toolCall.rawInput;
			let tool = tools.get(params.toolCall.toolCallId);
			const announcement = tool?.announcement;
			const deadline = performance.now() + 1000;
			while (
				!processExited &&
				!loading &&
				params.sessionId === activeSessionId &&
				tool &&
				tool.announcement === announcement &&
				incompleteToolInput(tool.rawInput) &&
				incompleteToolInput(requestedInput) &&
				performance.now() < deadline
			) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				await updates.catch(() => {});
				tool = tools.get(params.toolCall.toolCallId);
			}
			const previousInput = tool?.rawInput;
			const incomplete = incompleteToolInput(previousInput);
			const requestIncomplete = incompleteToolInput(requestedInput);
			const inputMatches =
				requestIncomplete ||
				incomplete ||
				isDeepStrictEqual(previousInput, requestedInput);
			const kindMatches =
				params.toolCall.kind == null || params.toolCall.kind === tool?.kind;
			// The announced identity remains authoritative. ACP permission requests can
			// complete arguments before the corresponding tool notification arrives.
			const permissionTool = tool && {
				toolCallId: tool.toolCallId,
				title: tool.title,
				kind: tool.kind,
				rawInput: structuredClone(
					incomplete && !requestIncomplete ? requestedInput : previousInput,
				),
			};
			const once = params.options.find(
				(option) => option.kind === "allow_once",
			);
			const sourceCommands = commandDirectoryUnavailable
				? undefined
				: commandDirectory;
			const authorized =
				!processExited &&
				!loading &&
				params.sessionId === activeSessionId &&
				tool?.announcement === announcement &&
				permissionTool &&
				once &&
				inputMatches &&
				kindMatches &&
				(await authorizePermission(
					permissionTool,
					sourceCommands?.commands,
				).catch(() => false));
			const current = tools.get(params.toolCall.toolCallId);
			const allowed =
				authorized &&
				!processExited &&
				!loading &&
				params.sessionId === activeSessionId &&
				current &&
				current.announcement === announcement &&
				current.title === permissionTool.title &&
				current.kind === permissionTool.kind &&
				(isDeepStrictEqual(current.rawInput, permissionTool.rawInput) ||
					(incompleteToolInput(current.rawInput) && incomplete));
			let permitted = Boolean(allowed);
			if (permitted && typeof authorized === "function") {
				try {
					if (
						commandDirectoryUnavailable ||
						commandDirectory !== sourceCommands
					)
						throw new Error("RUNTIME_SKILL_DIRECTORY_UNAVAILABLE");
					authorized();
				} catch {
					permitted = false;
				}
			}
			const rejected = params.options.find(
				(option) => option.kind === "reject_once",
			);
			return {
				outcome:
					permitted && once
						? { outcome: "selected" as const, optionId: once.optionId }
						: rejected
							? { outcome: "selected" as const, optionId: rejected.optionId }
							: { outcome: "cancelled" as const },
			};
		})
		.connect(
			acpStream(
				Writable.toWeb(child.stdin),
				Readable.toWeb(child.stdout),
				(id) => notePromptThought?.(id),
			),
		);

	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= (async () => {
			commandDirectoryUnavailable = true;
			commandDirectoryReady();
			connection.close();
			await native.close();
			await options.launch.close?.();
			await updates.catch(() => {});
		})();
		return closing;
	};
	const handshakeDeadline = setTimeout(
		() => connection.close(new Error("RUNTIME_ACP_HANDSHAKE_TIMEOUT")),
		30_000,
	);
	const abortHandshake = () =>
		connection.close(new Error("RUNTIME_ACP_HANDSHAKE_INTERRUPTED"));
	options.signal?.addEventListener("abort", abortHandshake, { once: true });
	try {
		if (options.signal?.aborted) throw new Error();
		const initialized = await connection.agent.request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
			clientInfo: { name: "agent-infra", version: "1" },
		});
		if (
			initialized.protocolVersion !== PROTOCOL_VERSION ||
			!initialized.agentCapabilities?.loadSession
		)
			throw new Error();
		// ACP image input is optional. Successful initialization and Session
		// creation do not establish support, so only the negotiated capability
		// may enable Driver media.
		const supportsImagePrompt =
			initialized.agentCapabilities?.promptCapabilities?.image === true;
		const session = options.nativeId
			? await connection.agent.request("session/load", {
					sessionId: options.nativeId,
					cwd: options.cwd,
					mcpServers: [...(options.launch.mcpServers ?? [])],
				})
			: await connection.agent.request("session/new", {
					cwd: options.cwd,
					mcpServers: [...(options.launch.mcpServers ?? [])],
				});
		if (options.signal?.aborted) throw new Error();
		const nativeId =
			options.nativeId ??
			("sessionId" in session ? session.sessionId : undefined);
		if (typeof nativeId !== "string" || !nativeId) throw new Error();
		let configOptions = session.configOptions ?? [];
		activeSessionId = nativeId;
		loading = false;
		if (pendingCommandUpdates.has(nativeId)) {
			commandDirectory = pendingCommandUpdates.get(nativeId);
			pendingCommandUpdates.delete(nativeId);
			commandDirectoryReady();
		}
		async function discoverCommands(input: {
			readonly signal: AbortSignal;
			readonly expiresAt: number;
			readonly allowedRoots: readonly string[];
		}) {
			if (
				input.signal.aborted ||
				input.expiresAt <= Date.now() ||
				commandDirectoryUnavailable
			)
				throw new Error("RUNTIME_NATIVE_COMMAND_DIRECTORY_UNAVAILABLE");
			if (!commandDirectory) {
				const remaining = input.expiresAt - Date.now();
				let timer: ReturnType<typeof setTimeout> | undefined;
				let abort: (() => void) | undefined;
				try {
					const interrupted = new Promise<void>((resolve) => {
						const onAbort = () => resolve();
						abort = onAbort;
						input.signal.addEventListener("abort", onAbort, { once: true });
						timer = setTimeout(onAbort, remaining);
					});
					await Promise.race([commandsReady, interrupted]);
				} finally {
					if (timer) clearTimeout(timer);
					if (abort) input.signal.removeEventListener("abort", abort);
				}
			}
			if (
				input.signal.aborted ||
				input.expiresAt <= Date.now() ||
				commandDirectoryUnavailable ||
				!commandDirectory
			)
				throw new Error("RUNTIME_NATIVE_COMMAND_DIRECTORY_UNAVAILABLE");
			return commandDirectory;
		}
		return {
			assertUnambiguousSkill: options.launch.assertUnambiguousSkill,
			nativeId,
			startTurn(next: {
				recordOperationFact?: (fact: RuntimeOperationFactV2) => Promise<void>;
			}) {
				currentRecordOperationFact = next.recordOperationFact;
			},
			supportsImagePrompt,
			reusable: () =>
				!closing &&
				!processExited &&
				child.exitCode === null &&
				child.signalCode === null &&
				(options.launch.reusable?.() ?? true),
			modelSelection: () => {
				const model = configOptions.find(
					(option) => option.category === "model" || option.id === "model",
				);
				const reasoning = configOptions.find(
					(option) =>
						option.category === "thought_level" || option.id === "effort",
				);
				return {
					models: model ? selectValues(model) : [],
					currentModel:
						typeof model?.currentValue === "string" ? model.currentValue : null,
					reasoningLevels: reasoning ? selectValues(reasoning) : [],
					currentReasoning:
						typeof reasoning?.currentValue === "string"
							? reasoning.currentValue
							: null,
				};
			},
			close,
			exited,
			async select(model: string, effort: string) {
				const deadline = setTimeout(
					() =>
						connection.close(new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED")),
					30_000,
				);
				try {
					const set = async (category: string, id: string, value: string) => {
						const option = configOptions.find(
							(option) => option.category === category || option.id === id,
						);
						if (
							option?.type !== "select" ||
							!selectValues(option).includes(value)
						)
							throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
						const response = await connection.agent.request(
							"session/set_config_option",
							{ sessionId: nativeId, configId: option.id, value },
						);
						configOptions = response.configOptions;
						if (
							configOptions.find((entry) => entry.id === option.id)
								?.currentValue !== value
						)
							throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
					};
					await set("model", "model", model);
					await set("thought_level", "effort", effort);
					if (
						configOptions.find(
							(option) => option.category === "model" || option.id === "model",
						)?.currentValue !== model
					)
						throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
				} finally {
					clearTimeout(deadline);
				}
			},
			async prompt(
				prompt: NativePromptV1,
			): Promise<{ stopReason: string; checkpoint?: string }> {
				tools.clear();
				cancelRequested = false;
				if (options.launch.preparePrompt) {
					const directory = await discoverCommands({
						signal: AbortSignal.timeout(2000),
						expiresAt: Date.now() + 2000,
						allowedRoots: [],
					}).catch(() => undefined);
					await options.launch.preparePrompt(directory?.commands);
				}
				const content: ContentBlock[] =
					typeof prompt === "string"
						? [{ type: "text", text: prompt }]
						: prompt.map((block) =>
								block.type === "text"
									? { type: "text" as const, text: block.text }
									: {
											type: "image" as const,
											data: block.data,
											mimeType: block.mimeType,
										},
							);
				// The pinned ACP peer resolves a leading slash by name before its tool layer.
				if (options.launch.assertUnambiguousSkill) {
					const text = content
						.flatMap((block) => (block.type === "text" ? [block.text] : []))
						.join("")
						.trim();
					const name = /^\/([^\s]+)/.exec(text)?.[1];
					if (name) options.launch.assertUnambiguousSkill(name);
				}
				if (
					!supportsImagePrompt &&
					content.some((block) => block.type === "image")
				)
					throw new Error("RUNTIME_FILE_INPUT_UNAVAILABLE");
				const operationRef = randomUUID();
				const attemptRef = randomUUID();
				const fact = options.modelFact?.();
				const writeFact = currentRecordOperationFact;
				if (fact && writeFact)
					await writeFact({
						kind: "model",
						operationRef,
						attemptRef,
						phase: "intent",
						model: fact,
					});
				const startedAt = Date.now();
				if (fact && writeFact)
					await writeFact({
						kind: "model",
						operationRef,
						attemptRef,
						phase: "started",
						startedAt: new Date(startedAt).toISOString(),
						model: fact,
					});
				try {
					const timeoutMs = options.launch.promptTimeoutMs ?? 30_000;
					if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
						throw new Error("RUNTIME_ACP_PROMPT_TIMEOUT_INVALID");
					let waitingForPeer = true;
					let lastThoughtAt: number | undefined;
					notePromptThought = (sessionId) => {
						if (sessionId === nativeId && waitingForPeer && !cancelRequested)
							lastThoughtAt = performance.now();
					};
					const nativeResult = connection.agent
						.request("session/prompt", {
							sessionId: nativeId,
							prompt: content,
						})
						.then((response) => {
							waitingForPeer = false;
							return { response, finishedAt: Date.now() };
						});
					const drainedResult = nativeResult.then(async (result) => {
						await updates;
						return result;
					});
					// Poll the current grant even while OpenCode's model has idle time left.
					let result = await waitWithin(drainedResult, timeoutMs, () => {
						if (
							options.launch.promptTimeoutMs !== undefined ||
							!waitingForPeer ||
							cancelRequested ||
							closing
						)
							return 0;
						const modelIdle = options.modelIdleMs?.();
						if (modelIdle === undefined) return 0;
						const idle =
							lastThoughtAt === undefined
								? modelIdle
								: Math.min(modelIdle, performance.now() - lastThoughtAt);
						return Math.min(
							timeoutMs,
							Math.ceil(openCodeModelIdleTimeoutMs - idle),
						);
					});
					if (result === deadlineElapsed) {
						// The notification confirms only a write. Wait for the peer's original
						// response, then retire the peer and drain the journal before release.
						if (!cancelRequested)
							void Promise.resolve()
								.then(() =>
									connection.agent.notify("session/cancel", {
										sessionId: nativeId,
									}),
								)
								.catch(() => undefined);
						const received = await waitWithin(nativeResult, 1_000).catch(
							() => undefined,
						);
						const retired = await waitWithin(
							close().then(() => updates),
							5_000,
						).catch(() => deadlineElapsed);
						if (
							!received ||
							received === deadlineElapsed ||
							retired === deadlineElapsed
						)
							throw new Error("RUNTIME_ACP_PROMPT_TIMEOUT");
						result = received;
					}
					if (fact && writeFact)
						await writeFact({
							kind: "model",
							operationRef,
							attemptRef,
							phase: "completed",
							startedAt: new Date(startedAt).toISOString(),
							finishedAt: new Date(result.finishedAt).toISOString(),
							durationMs: Math.max(0, result.finishedAt - startedAt),
							model: fact,
						});
					return result.response as { stopReason: string; checkpoint?: string };
				} catch (error) {
					if (fact && writeFact)
						await writeFact({
							kind: "model",
							operationRef,
							attemptRef,
							phase: "unknown",
							startedAt: new Date(startedAt).toISOString(),
							finishedAt: new Date().toISOString(),
							durationMs: Math.max(0, Date.now() - startedAt),
							failureCode: "recovery_unconfirmed",
							model: fact,
						});
					throw error;
				} finally {
					notePromptThought = undefined;
				}
			},
			async executeNativeCommand(command: RuntimeNativeCommandCommandV1) {
				if (
					commandDirectoryUnavailable ||
					!commandDirectory?.commands.some(
						(entry) => entry.name === command.capabilityName,
					)
				)
					throw new Error("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
				const response =
					options.launch.nativeCommandMode === "opencode"
						? await (
								connection.agent.request as unknown as (
									method: string,
									params: Record<string, unknown>,
								) => Promise<unknown>
							)(
								command.capabilityName === "compact"
									? "session/summarize"
									: "session/command",
								{
									sessionId: nativeId,
									...(command.capabilityName === "compact"
										? {
												customInstructions:
													command.parameters.length > 0
														? command.parameters
														: undefined,
											}
										: {
												name: command.capabilityName,
												args: command.parameters,
											}),
								},
							)
						: await connection.agent.request("session/prompt", {
								sessionId: nativeId,
								prompt: [
									{
										type: "text",
										text: `/${command.capabilityName}${
											command.parameters.length > 0
												? ` ${command.parameters}`
												: ""
										}`,
									},
								],
							});
				await updates;
				return {
					stopReason:
						response &&
						typeof response === "object" &&
						"stopReason" in response &&
						typeof response.stopReason === "string"
							? response.stopReason
							: "end_turn",
					...(response &&
					typeof response === "object" &&
					"checkpoint" in response &&
					typeof response.checkpoint === "string"
						? { checkpoint: response.checkpoint }
						: {}),
				};
			},
			discoverCommands,
			cancel: () => {
				cancelRequested = true;
				return connection.agent.notify("session/cancel", {
					sessionId: nativeId,
				});
			},
		};
	} catch {
		await close();
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	} finally {
		clearTimeout(handshakeDeadline);
		options.signal?.removeEventListener("abort", abortHandshake);
	}
}

// OpenDesign models.ts parsing pattern, without its default-model fallback.
function selectValues(option: SessionConfigOption): string[] {
	if (option.type !== "select") return [];
	return option.options.flatMap((value) =>
		"options" in value
			? value.options.map((entry) => entry.value)
			: [value.value],
	);
}
