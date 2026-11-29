// Pi lifecycle adapted from Paseo PiCliRuntimeSession/buildPiLaunch at d1b705a0cd91617a5707fae25d80cb0be3057950.
// Copyright (c) 2025-present Mohamed Boudra. Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import type { FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RuntimeNativeCommandCommandV1 } from "./driver.js";
import type { NativeProcessLaunch } from "./native-process.js";
import { readPiNativeCommandsV1 } from "./pi-native-command.js";
import type { PiNativeProject } from "./pi-native-project.js";
import { openPiRpc } from "./pi-rpc.js";
import {
	legacyPiDigest,
	type PiFrame,
	PiImageDigest,
	piImageMediaTypes,
	piJsonLines,
	piRecord,
} from "./pi-rpc-frame.js";
import {
	piProjectReadTitle,
	piPublishedReadPath,
	piSettledEntryType,
	piToolId,
} from "./pi-tools.js";
import type {
	NativePromptV1,
	NativeSessionOptions,
} from "./session-runtime-driver.js";

function historyDigest(messages: unknown[]) {
	const hash = createHash("sha256").update("[");
	for (const [index, message] of messages.entries()) {
		if (index) hash.update(",");
		hash.update(JSON.stringify(message) ?? "null");
	}
	return hash.update("]").digest("hex");
}

function historyCheckpoint(messages: unknown[], version = 2) {
	return JSON.stringify({
		version,
		count: messages.length,
		digest: historyDigest(messages),
	});
}

/** Identity facts of one Pi user Turn; image bytes never persist here. */
interface PiUserContent {
	readonly text: string;
	readonly images: readonly {
		readonly mimeType: string;
		readonly digest: string;
	}[];
}

function piImageDigest(data: string) {
	return createHash("sha256").update(data).digest("hex");
}

/**
 * Reduces one outgoing or persisted Pi user message to the facts that bind a
 * Turn: its text plus the identity of every native image it carries. Anything
 * outside the pinned text-plus-image shape stays unconfirmed.
 */
function piUserContent(
	message: PiFrame | undefined,
): PiUserContent | undefined {
	const content = message?.content;
	if (!Array.isArray(content) || !content.length) return;
	const head = piRecord(content[0]);
	if (head?.type !== "text" || typeof head.text !== "string") return;
	const images: { mimeType: string; digest: string }[] = [];
	for (const part of content.slice(1)) {
		const image = piRecord(part);
		if (
			image?.type !== "image" ||
			(!(image.data instanceof PiImageDigest) &&
				typeof image.data !== "string") ||
			typeof image.mimeType !== "string" ||
			!piImageMediaTypes.has(image.mimeType)
		)
			return;
		images.push({
			mimeType: image.mimeType,
			digest:
				image.data instanceof PiImageDigest
					? image.data.sha256
					: piImageDigest(image.data),
		});
	}
	return { text: head.text, images };
}

function samePiUserContent(left: PiUserContent, right: PiUserContent) {
	return (
		left.text === right.text &&
		left.images.length === right.images.length &&
		left.images.every(
			(image, index) =>
				image.mimeType === right.images[index]?.mimeType &&
				image.digest === right.images[index]?.digest,
		)
	);
}

/** Return the durable suffix that was not observed during native streaming. */
export function missingPiTextDelta(complete: string, streamed: string) {
	if (!complete.startsWith(streamed))
		throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
	return complete.slice(streamed.length);
}

/**
 * Validates one prompt against the native Pi RPC representation: a single text
 * message plus optional structured images, never an encoded text substitute.
 */
function normalizePiPrompt(prompt: NativePromptV1): {
	readonly content: PiUserContent;
	readonly images: readonly {
		readonly type: "image";
		readonly data: string;
		readonly mimeType: string;
	}[];
} {
	if (typeof prompt === "string")
		return { content: { text: prompt, images: [] }, images: [] };
	const head = prompt[0];
	if (head?.type !== "text") throw new Error("RUNTIME_FILE_INPUT_UNAVAILABLE");
	const images: { type: "image"; data: string; mimeType: string }[] = [];
	for (const block of prompt.slice(1)) {
		if (
			block.type !== "image" ||
			!piImageMediaTypes.has(block.mimeType) ||
			// Shape only: the shared Driver already owns media type, size and digest
			// validation, and an empty payload must not block the Session here.
			!/^[A-Za-z0-9+/]*={0,2}$/.test(block.data)
		)
			throw new Error("RUNTIME_FILE_INPUT_UNAVAILABLE");
		images.push({ type: "image", data: block.data, mimeType: block.mimeType });
	}
	return {
		content: {
			text: head.text,
			images: images.map((image) => ({
				mimeType: image.mimeType,
				digest: piImageDigest(image.data),
			})),
		},
		images,
	};
}

function promptBinding(
	nativeId: string,
	checkpoint: string,
	content: PiUserContent,
) {
	return createHash("sha256")
		.update(
			JSON.stringify([nativeId, checkpoint, content.text, content.images]),
		)
		.digest("hex");
}

/** Pi 0.86 may precede one text Turn with a structured system-prompt patch. */
function piSystemPrefix(
	message: PiFrame | undefined,
	firstTurn: boolean,
	cwd: string,
) {
	const sections = piRecord(message?.sections);
	if (
		message?.role !== "system" ||
		message.content !== "" ||
		typeof message.timestamp !== "number" ||
		!Number.isFinite(message.timestamp) ||
		!sections ||
		Object.keys(sections).length === 0 ||
		!Object.entries(sections).every(
			([name, value]) =>
				[
					"preamble",
					"tools",
					"rules",
					"docs",
					"cwd",
					"addendum",
					"project_context",
					"skills",
				].includes(name) &&
				(value === null || typeof value === "string"),
		)
	)
		return false;
	const expectedCwd = `<cwd>\n${cwd.replace(/\\/g, "/")}\n</cwd>`;
	if (sections.cwd !== undefined && sections.cwd !== expectedCwd) return false;
	return (
		!firstTurn ||
		(typeof sections.preamble === "string" &&
			sections.preamble.length > 0 &&
			sections.cwd === expectedCwd)
	);
}

export async function openPiSession(
	options: NativeSessionOptions & {
		launch: NativeProcessLaunch;
		project?: PiNativeProject;
	},
) {
	const trackedModelRequests =
		options.launch.env.AGENT_INFRA_PI_TRACK_SETTLED === "true";
	const directory = join(options.directory, "native");
	try {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		if ((await realpath(directory)) !== directory)
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	} catch {
		await options.launch.close?.();
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	}
	const sessionFile = join(directory, "session.jsonl");
	const promptBindingFile = join(directory, "prompt-binding.sha256");
	async function readHistory(nativeId: string | undefined) {
		if (!(await lstat(sessionFile)).isFile())
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		const lines: PiFrame[] = [];
		const parser = piJsonLines((line) => lines.push(line), { disk: true });
		for await (const chunk of createReadStream(sessionFile))
			parser.write(chunk);
		parser.end();
		if (!lines.length) {
			if (nativeId) throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		} else {
			const header = piRecord(lines[0]);
			if (
				header?.type !== "session" ||
				header.version !== 3 ||
				typeof header.id !== "string" ||
				!header.id ||
				(nativeId && header.id !== nativeId) ||
				header.cwd !== options.cwd
			)
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			// Pi's context traversal assumes a valid tree. Reject corrupt cycles and
			// missing parents before its pure helper or CLI can follow those links.
			const ids = new Set<string>();
			for (const line of lines.slice(1)) {
				const entry = piRecord(line);
				if (
					!entry ||
					typeof entry.type !== "string" ||
					typeof entry.id !== "string" ||
					!entry.id ||
					ids.has(entry.id) ||
					(entry.parentId !== null &&
						(typeof entry.parentId !== "string" || !ids.has(entry.parentId)))
				)
					throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
				ids.add(entry.id);
			}
		}
		const { buildSessionContext, SessionManager } = await import(
			"@earendil-works/pi-coding-agent"
		);
		// Pi's context builder preserves the opaque image identities in message content.
		const entries = lines.slice(1) as unknown as SessionEntry[];
		const messages = buildSessionContext(entries).messages;
		// get_messages is Pi's model context. Compaction may remove the current
		// user from that view. The native branch retains the Turn and its result.
		const branch =
			trackedModelRequests && entries.length
				? SessionManager.inMemory(
						options.cwd,
						undefined,
						lines as unknown as FileEntry[],
					)
						.getBranch()
						.filter(
							(entry) =>
								entry.type === "message" ||
								entry.type === "compaction" ||
								entry.type === "context_edit" ||
								entry.type === "branch_summary" ||
								entry.type === "custom_message" ||
								(entry.type === "custom" &&
									entry.customType === piSettledEntryType),
						)
				: [];
		return { messages, branch };
	}
	let legacy: { count: number; digest: string; diskPrefix: string } | undefined;
	try {
		if (!options.nativeId) {
			try {
				const file = await open(sessionFile, "wx", 0o600);
				try {
					await file.sync();
				} finally {
					await file.close();
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		const history = await readHistory(options.nativeId);
		if (options.history) {
			const expected = piRecord(JSON.parse(options.history.checkpoint));
			const messages =
				expected?.version === 3 ? history.branch : history.messages;
			const count = Number(expected?.count);
			if (
				!expected ||
				!Number.isSafeInteger(count) ||
				count < 0 ||
				messages.length < count ||
				(options.history.complete && messages.length !== count) ||
				typeof expected.digest !== "string"
			)
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			const diskPrefix = historyDigest(messages.slice(0, count));
			if (expected.version === undefined) {
				legacy = { count, digest: expected.digest, diskPrefix };
			} else if (
				(expected.version !== 2 && expected.version !== 3) ||
				diskPrefix !== expected.digest
			) {
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			}
		}
	} catch {
		await options.launch.close?.();
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	}

	let updates = Promise.resolve();
	let active:
		| {
				content: PiUserContent;
				streamedText: string;
				resolve: (result: { stopReason: string; checkpoint: string }) => void;
				reject: (error: Error) => void;
		  }
		| undefined;
	let started = false;
	let currentCheckpoint: string | undefined;
	let exited = false;
	let policyReady = false;
	let currentRecordOperationFact = options.recordOperationFact;
	let currentModelFact = options.modelFact;
	let currentModelOperation:
		| {
				operationRef: string;
				attemptRef: string;
				fact: Extract<RuntimeOperationFactV2, { kind: "model" }>["model"];
				startedAt: number;
				writeFact: (fact: RuntimeOperationFactV2) => Promise<void>;
		  }
		| undefined;
	const phases = new Map<string, string>();
	const projectCalls = new Map<string, string>();
	const finishedToolCalls = new Set<string>();
	const rpc = await openPiRpc(
		options.directory,
		options.cwd,
		{
			...options.launch,
			args: [...options.launch.args, "--mode", "rpc", "--session", sessionFile],
		},
		(event) => {
			// Queue only the RPC fields the lifecycle consumes. The complete
			// transcript is checked against durable history once the native Turn settles.
			let frame: PiFrame;
			switch (event.type) {
				case "agent_start":
				case "agent_end":
				case "agent_settled":
					frame = { type: event.type };
					break;
				case "tool_execution_start":
				case "tool_execution_end":
					frame = {
						type: event.type,
						toolName: event.toolName,
						toolCallId: event.toolCallId,
						isError: event.isError,
						args: { path: piRecord(event.args)?.path },
					};
					break;
				case "extension_ui_request":
				case "message_update":
					frame = event;
					break;
				default:
					return;
			}
			if (
				options.project &&
				frame.toolName === "read" &&
				frame.type === "tool_execution_end" &&
				typeof frame.toolCallId === "string"
			)
				finishedToolCalls.add(frame.toolCallId);
			if (
				frame.type === "extension_ui_request" &&
				frame.method === "setTitle" &&
				frame.title === "agent-infra-policy-v1"
			) {
				policyReady = true;
				return;
			}
			if (
				frame.type === "extension_ui_request" &&
				typeof frame.id === "string"
			) {
				if (
					frame.method === "confirm" &&
					frame.title === piProjectReadTitle &&
					typeof frame.message === "string"
				) {
					const turn = active;
					const prompt = frame.message;
					updates = updates
						.then(async () => {
							const confirmed = await options.project?.confirmRead(
								prompt,
								projectCalls,
								(id) => !!turn && active === turn && !finishedToolCalls.has(id),
							);
							rpc.send({
								type: "extension_ui_response",
								id: frame.id,
								confirmed: confirmed === true,
							});
						})
						.catch(() => {});
					return;
				}
				rpc.send({
					type: "extension_ui_response",
					id: frame.id,
					cancelled: true,
				});
				return;
			}
			if (!active) return;
			const target = active;
			updates = updates
				.then(async () => {
					if (active !== target) return;
					if (frame.type === "agent_start") {
						started = true;
						await options.update();
					}
					if (!started) return;
					const delta = piRecord(frame.assistantMessageEvent);
					// Event dispatch adapted from OpenDesign mapPiRpcEvent, ad9078b87c2d08e537ca3e041c46c124e7380c9c (Apache-2.0).
					if (
						frame.type === "message_update" &&
						delta?.type === "text_delta" &&
						typeof delta.delta === "string"
					) {
						await options.update({
							type: "text",
							payload: { delta: delta.delta },
						});
						target.streamedText += delta.delta;
					}
					if (
						["tool_execution_start", "tool_execution_end"].includes(
							frame.type as string,
						) &&
						typeof frame.toolCallId === "string"
					) {
						const phase =
							frame.type === "tool_execution_start"
								? "started"
								: frame.isError === true
									? "failed"
									: "completed";
						if (phases.get(frame.toolCallId) !== phase) {
							phases.set(frame.toolCallId, phase);
							const path = piPublishedReadPath(piRecord(frame.args)?.path);
							if (
								phase === "started" &&
								frame.toolName === "read" &&
								path !== undefined &&
								(await options.project?.reads?.announce(frame.toolCallId, path))
							) {
								projectCalls.set(frame.toolCallId, path);
							}
							if (projectCalls.has(frame.toolCallId)) {
								if (phase !== "started") {
									await options.project?.reads?.finishTool(
										frame.toolCallId,
										phase,
									);
									projectCalls.delete(frame.toolCallId);
								}
							} else
								await options.recordToolOperation?.(
									frame.toolCallId,
									piToolId(frame.toolName),
									phase,
								);
							await options.update({
								type: "tool",
								payload: {
									toolCallId: createHash("sha256")
										.update(frame.toolCallId)
										.digest("hex"),
									name: piToolId(frame.toolName),
									phase,
								},
							});
						}
					}
					if (
						frame.type ===
						(trackedModelRequests ? "agent_settled" : "agent_end")
					) {
						await options.project?.reads?.finishPending();
						const confirmed = currentCheckpoint
							? await confirmedTerminal(currentCheckpoint, target.content)
							: undefined;
						if (!confirmed) throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
						const { stopReason, checkpoint } = confirmed;
						// The native peer may persist the complete assistant message while a
						// final text_delta is still queued (or omit intermediate deltas).
						// Reconcile only the verified durable suffix so a reused Session never
						// publishes a first-character prefix as its completed answer.
						const missing = missingPiTextDelta(
							confirmed.text,
							target.streamedText,
						);
						if (missing)
							await options.update({
								type: "text",
								payload: { delta: missing },
							});
						const persisted = await open(sessionFile, "r");
						try {
							await persisted.sync();
						} finally {
							await persisted.close();
						}
						// Pi can retain an in-memory message after a native append fails.
						// Confirm the durable tree before publishing a recoverable terminal.
						if (
							(await diskCheckpoint(confirmed.nativeId, confirmed.version)) !==
							checkpoint
						)
							throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
						const completion = active;
						const modelOperation = currentModelOperation;
						if (modelOperation) {
							const failed = ["error", "aborted"].includes(stopReason);
							await modelOperation.writeFact({
								kind: "model",
								operationRef: modelOperation.operationRef,
								attemptRef: modelOperation.attemptRef,
								phase: failed ? "failed" : "completed",
								startedAt: new Date(modelOperation.startedAt).toISOString(),
								finishedAt: new Date().toISOString(),
								durationMs: Math.max(0, Date.now() - modelOperation.startedAt),
								...(failed
									? {
											failureCode:
												stopReason === "aborted"
													? ("interrupted" as const)
													: ("operation_failed" as const),
										}
									: {}),
								model: modelOperation.fact,
							});
						}
						active = undefined;
						currentModelOperation = undefined;
						completion?.resolve({ stopReason, checkpoint });
					}
				})
				.catch(() => {
					active?.reject(new Error("RUNTIME_ACCEPTANCE_UNKNOWN"));
					active = undefined;
				});
		},
		() => {
			exited = true;
			void updates.finally(() => {
				active?.reject(new Error("RUNTIME_ACCEPTANCE_UNKNOWN"));
				active = undefined;
			});
		},
		legacy?.count,
	);
	async function getState() {
		const state = piRecord(await rpc.request("get_state"));
		if (
			!state ||
			typeof state.sessionId !== "string" ||
			state.sessionFile !== sessionFile ||
			(options.nativeId && state.sessionId !== options.nativeId)
		)
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		return state;
	}
	async function messagesFromRpc() {
		const response = piRecord(await rpc.request("get_messages"));
		if (!response || !Array.isArray(response.messages))
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		const messages: unknown[] = response.messages;
		if (
			legacy &&
			(messages.length < legacy.count ||
				legacyPiDigest(response) !== legacy.digest ||
				historyDigest(messages.slice(0, legacy.count)) !== legacy.diskPrefix)
		)
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		return messages;
	}
	async function diskCheckpoint(nativeId: string, version: number) {
		const history = await readHistory(nativeId);
		return historyCheckpoint(
			version === 3 ? history.branch : history.messages,
			version,
		);
	}
	async function verifiedBranch(messages: unknown[]) {
		const history = await readHistory(options.nativeId);
		if (historyDigest(history.messages) !== historyDigest(messages))
			throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
		return history.branch;
	}
	async function checkpointFromRpc() {
		const messages = await messagesFromRpc();
		if (
			trackedModelRequests &&
			(options.executionId ||
				(options.history &&
					JSON.parse(options.history.checkpoint).version === 3))
		) {
			currentCheckpoint = historyCheckpoint(await verifiedBranch(messages), 3);
			// The old projected prefix has been verified. A later compaction is
			// allowed to replace it; this Turn now verifies the durable branch.
			legacy = undefined;
			return currentCheckpoint;
		}
		currentCheckpoint =
			legacy && options.history?.complete && messages.length === legacy.count
				? options.history.checkpoint
				: historyCheckpoint(messages);
		return currentCheckpoint;
	}

	async function confirmedTerminal(
		checkpoint: string,
		expected?: PiUserContent,
	) {
		const before = piRecord(JSON.parse(checkpoint));
		if (
			!before ||
			!Number.isSafeInteger(before.count) ||
			Number(before.count) < 0 ||
			typeof before.digest !== "string"
		)
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		const state = await getState();
		const projected = await messagesFromRpc();
		if (state.isStreaming !== false || state.pendingMessageCount !== 0) return;
		const version = before.version === 3 ? 3 : 2;
		const branch = version === 3 ? await verifiedBranch(projected) : undefined;
		const messages = branch ?? projected;
		const count = Number(before.count);
		if (
			messages.length <= count ||
			(before.version === undefined
				? !legacy || count !== legacy.count || before.digest !== legacy.digest
				: (before.version !== 2 && before.version !== 3) ||
					historyDigest(messages.slice(0, count)) !== before.digest)
		)
			return;
		const tail = branch?.at(-1);
		if (
			branch &&
			(tail?.type !== "custom" || tail.customType !== piSettledEntryType)
		)
			return;
		const current = branch
			? branch
					.slice(count)
					.filter((entry) => entry.type === "message")
					.map((entry) => piRecord(entry.message))
			: messages.slice(count).map(piRecord);
		const hasSystemPrefix = current[0]?.role === "system";
		const userIndex = hasSystemPrefix ? 1 : 0;
		const input = piUserContent(current[userIndex]);
		// A live Turn is bound to the exact prompt this Driver dispatched; a
		// recovered Turn to the durable binding of its last observed prompt.
		let inputMatches =
			expected !== undefined &&
			input !== undefined &&
			samePiUserContent(input, expected);
		if (expected === undefined && input !== undefined) {
			try {
				if ((await lstat(promptBindingFile)).isFile()) {
					const binding = (await readFile(promptBindingFile, "utf8")).trim();
					inputMatches =
						binding ===
						promptBinding(String(state.sessionId), checkpoint, input);
				}
			} catch {
				// A missing or damaged binding leaves the original Turn unknown.
			}
		}
		if (
			(hasSystemPrefix &&
				!piSystemPrefix(current[0], count === 0, options.cwd)) ||
			current[userIndex]?.role !== "user" ||
			input === undefined ||
			current.filter((message) => message?.role === "user").length !== 1 ||
			current
				.slice(userIndex + 1)
				.some(
					(message) =>
						message?.role !== "assistant" && message?.role !== "toolResult",
				) ||
			!inputMatches
		)
			return;
		const last = current.at(-1);
		if (
			last?.role !== "assistant" ||
			!["stop", "aborted", "error", "length"].includes(String(last.stopReason))
		)
			return;
		return {
			nativeId: String(state.sessionId),
			stopReason:
				tail?.type === "custom" &&
				piRecord(tail.data)?.compactionAborted === true
					? "aborted"
					: String(last.stopReason),
			version,
			checkpoint: historyCheckpoint(messages, version),
			text: current
				.filter((message) => message?.role === "assistant")
				.flatMap((message) =>
					Array.isArray(message?.content) ? message.content : [],
				)
				.map(piRecord)
				.filter(
					(part) => part?.type === "text" && typeof part.text === "string",
				)
				.map((part) => part?.text)
				.join(""),
		};
	}

	try {
		const state = await getState();
		if (!policyReady) throw new Error("RUNTIME_WORKSPACE_POLICY_UNAVAILABLE");
		if (legacy) await messagesFromRpc();
		const nativeId = String(state.sessionId);
		const file = await open(sessionFile, "r");
		try {
			await file.sync();
		} finally {
			await file.close();
		}
		const parent = await open(directory, "r");
		try {
			await parent.sync();
		} finally {
			await parent.close();
		}
		return {
			nativeId,
			startTurn(next: {
				recordOperationFact?: (fact: RuntimeOperationFactV2) => Promise<void>;
				modelFact?: () =>
					| Extract<RuntimeOperationFactV2, { kind: "model" }>["model"]
					| undefined;
			}) {
				projectCalls.clear();
				finishedToolCalls.clear();
				currentRecordOperationFact = next.recordOperationFact;
				currentModelFact = next.modelFact;
			},
			async discoverCommands(input: {
				readonly signal: AbortSignal;
				readonly expiresAt: number;
				readonly allowedRoots: readonly string[];
			}) {
				return readPiNativeCommandsV1({
					nativeId,
					expiresAt: input.expiresAt,
					signal: input.signal,
					allowedRoots: input.allowedRoots,
					request: () => rpc.request("get_commands"),
					close: rpc.close,
				});
			},
			reusable: () =>
				!exited && rpc.reusable() && (options.launch.reusable?.() ?? true),
			checkpoint: checkpointFromRpc,
			recover: confirmedTerminal,
			async select(model: string, effort: string) {
				const slash = model.indexOf("/");
				if (slash < 1 || (await getState()).isStreaming !== false)
					throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
				const provider = model.slice(0, slash);
				const modelId = model.slice(slash + 1);
				const configured = piRecord(
					await rpc.request("set_model", { provider, modelId }),
				);
				if (configured?.provider !== provider || configured.id !== modelId)
					throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
				await rpc.request("set_thinking_level", { level: effort });
				const selected = await getState();
				const selectedModel = piRecord(selected.model);
				if (
					selected.thinkingLevel !== effort ||
					selectedModel?.provider !== provider ||
					selectedModel.id !== modelId
				)
					throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
			},
			async prompt(prompt: NativePromptV1) {
				const { content, images } = normalizePiPrompt(prompt);
				if (active || exited) throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
				if (!currentCheckpoint) throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
				const checkpoint = currentCheckpoint;
				started = false;
				phases.clear();
				const terminal = Promise.withResolvers<{
					stopReason: string;
					checkpoint: string;
				}>();
				const target = {
					content,
					streamedText: "",
					resolve: terminal.resolve,
					reject: terminal.reject,
				};
				active = target;
				// Exit may reject the reservation while persistence is still pending.
				void terminal.promise.catch(() => {});
				try {
					const binding = await open(promptBindingFile, "w", 0o600);
					try {
						await binding.writeFile(
							promptBinding(nativeId, checkpoint, content),
						);
						await binding.sync();
					} finally {
						await binding.close();
					}
					const parent = await open(directory, "r");
					try {
						await parent.sync();
					} finally {
						await parent.close();
					}
					if (exited || active !== target)
						throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
				} catch (error) {
					if (active === target) active = undefined;
					throw error;
				}
				const operationRef = randomUUID();
				const attemptRef = randomUUID();
				const fact = trackedModelRequests ? undefined : currentModelFact?.();
				const writeFact = currentRecordOperationFact;
				const startedAt = Date.now();
				if (fact && writeFact)
					currentModelOperation = {
						operationRef,
						attemptRef,
						fact,
						startedAt,
						writeFact,
					};
				try {
					if (fact && writeFact) {
						await writeFact({
							kind: "model",
							operationRef,
							attemptRef,
							phase: "intent",
							model: fact,
						});
						await writeFact({
							kind: "model",
							operationRef,
							attemptRef,
							phase: "started",
							startedAt: new Date(startedAt).toISOString(),
							model: fact,
						});
					}
				} catch (error) {
					if (active === target) active = undefined;
					throw error;
				}
				void rpc
					.request("prompt", {
						message: content.text,
						...(images.length ? { images } : {}),
					})
					.then(async () => {
						if (active === target) await options.update();
					})
					.catch(async () => {
						if (fact && writeFact)
							await writeFact({
								kind: "model",
								operationRef,
								attemptRef,
								phase: "failed",
								startedAt: new Date(startedAt).toISOString(),
								finishedAt: new Date().toISOString(),
								durationMs: Math.max(0, Date.now() - startedAt),
								failureCode: "operation_failed",
								model: fact,
							}).catch(() => undefined);
						if (active === target) {
							active?.reject(new Error("RUNTIME_ACCEPTANCE_UNKNOWN"));
							active = undefined;
						}
					});
				return terminal.promise;
			},
			async executeNativeCommand(command: RuntimeNativeCommandCommandV1) {
				if (active || exited || !currentCheckpoint)
					throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
				if (command.capabilityName === "compact") {
					if (command.parameters.length > 16 * 1024)
						throw new Error("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
					await rpc.request("compact", {
						...(command.parameters.length > 0
							? { customInstructions: command.parameters }
							: {}),
					});
					return {
						stopReason: "stop",
						checkpoint: await checkpointFromRpc(),
					};
				}
				const checkpoint = currentCheckpoint;
				const content: PiUserContent = {
					text: `/${command.capabilityName}${
						command.parameters.length > 0 ? ` ${command.parameters}` : ""
					}`,
					images: [],
				};
				started = false;
				phases.clear();
				const terminal = Promise.withResolvers<{
					stopReason: string;
					checkpoint: string;
				}>();
				const target = {
					content,
					streamedText: "",
					resolve: terminal.resolve,
					reject: terminal.reject,
				};
				active = target;
				void terminal.promise.catch(() => {});
				try {
					const binding = await open(promptBindingFile, "w", 0o600);
					try {
						await binding.writeFile(
							promptBinding(nativeId, checkpoint, content),
						);
						await binding.sync();
					} finally {
						await binding.close();
					}
					const parent = await open(directory, "r");
					try {
						await parent.sync();
					} finally {
						await parent.close();
					}
					if (exited || active !== target)
						throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
				} catch (error) {
					if (active === target) active = undefined;
					throw error;
				}
				void rpc.request("prompt", { message: content.text }).catch(() => {
					if (active === target) {
						active?.reject(new Error("RUNTIME_ACCEPTANCE_UNKNOWN"));
						active = undefined;
					}
				});
				return terminal.promise;
			},
			async cancel() {
				await rpc.request("abort");
			},
			async close() {
				await rpc.close();
				await updates;
			},
		};
	} catch {
		await rpc.close();
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	}
}
