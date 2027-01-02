import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { z } from "zod";
import { projectDiscoveredPaseoCommands } from "./native-metadata-projection.js";
import {
	type OpenCodePaseoRead,
	openPaseoReadTurn,
} from "./opencode-paseo-read.js";
import type {
	PaseoCodexCompaction,
	PaseoCodexCompactModelPermit,
	PaseoCodexSkill,
	PaseoCodexSkillModelPermit,
	PaseoCodexSkillSelection,
	PaseoCodexSkillSource,
} from "./paseo-codex-compaction.js";
import type { PaseoSessionSkill } from "./paseo-fixed-skill-invocation.js";
import type {
	PaseoSkillObservation,
	PaseoSkillParameter,
} from "./paseo-skill-observation.js";
import type { PaseoTransport } from "./paseo-transport.js";
import {
	isPaseoSubmissionConflict,
	PaseoTransportError,
} from "./paseo-transport-error.js";
import {
	piPaseoTurnText,
	piPaseoWorkspaceReadFacts,
} from "./pi-paseo-workspace-read.js";
import type {
	NativeSession,
	NativeSessionOptions,
} from "./session-runtime-driver.js";
import { boundedRuntimeSkillRead } from "./skill-hub-directory.js";

type SessionInput = {
	session: NativeSessionOptions;
	model: string;
	stdioCandidate?: boolean;
	paseoFixedSkill?: PaseoSessionSkill;
	observeCodexSkillCatalog?: (
		thread: string,
		source: PaseoCodexSkillSource,
		signal: AbortSignal,
		list: () => Promise<unknown>,
	) => Promise<boolean>;
	observeCodexCompaction?: (
		thread: string,
		signal: AbortSignal,
	) => Promise<PaseoCodexCompaction>;
	observeCodexSkill?: (
		thread: string,
		selection: PaseoCodexSkillSelection,
		signal: AbortSignal,
		expiresAt?: number,
	) => Promise<PaseoCodexSkill>;
	observeProviderSkill?: (
		nativeSessionId: string,
		parameter: PaseoSkillParameter,
		expiresAt: number,
		signal: AbortSignal,
	) => Promise<PaseoSkillObservation>;
	confirmOpenCodeReview?: PaseoTransport["confirmOpenCodeReview"];
	transport: Pick<
		PaseoTransport,
		| "ensureAgent"
		| "refetchAgent"
		| "commands"
		| "subscribe"
		| "timeline"
		| "send"
		| "cancel"
	> &
		Partial<Pick<PaseoTransport, "respondToPermission">>;
	hasConfirmedModelTurn: () => boolean;
	close: () => Promise<void>;
	exited?: Promise<void>;
	turnInterrupted?: Promise<void>;
	beginModelExecution?: (
		compactSession?: NativeSessionOptions,
		compactPermit?: PaseoCodexCompactModelPermit,
		skillPermit?: PaseoCodexSkillModelPermit,
	) => () => void;
	cancelCodexModelTurn?: (binding: CodexTurnBinding) => Promise<void>;
	assertModelIdle?: () => void;
	beginModelFreeCommand?: () => {
		assertNoAttempt(): void;
		end(): void;
	};
	compactProvider?: "claude";
	prepareSelection?: () => Promise<void>;
	openCodeRead?: OpenCodePaseoRead;
	finalAnswerFiles?: true;
	piWorkspaceRead?: {
		observedSkillReads?: ReadonlySet<string>;
		tempDirectory: string;
	};
};

type CodexTurnBinding = NonNullable<Awaited<PaseoCodexSkill["binding"]>>;
type IdleCodexSkillTurn = {
	epoch: string;
	turnId: string;
	status: "idle" | "error";
};
type CodexStop = {
	binding?: CodexTurnBinding;
	idleSkillTerminal?: PromiseWithResolvers<IdleCodexSkillTurn | undefined>;
	controlStarted: PromiseWithResolvers<void>;
	terminalObserved: PromiseWithResolvers<void>;
	hasPreparedStop?(): boolean;
	nativeTerminal?: "stop" | "error" | "aborted";
	originalTerminal?: "stop" | "error" | "aborted";
	control?: {
		binding: CodexTurnBinding | undefined;
		drained: PromiseWithResolvers<void>;
	};
	settled: PromiseWithResolvers<void>;
};

const unknown = () => new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
const codexStopObservationMs = 2_000;
const codexNativeExecutionMs = 120_000;
const codexTerminalStopReason = {
	completed: "stop",
	failed: "error",
	interrupted: "aborted",
} as const;

function hasPreparedCodexStop(stop: CodexStop): boolean {
	try {
		return stop.binding !== undefined && stop.hasPreparedStop?.() === true;
	} catch {
		return false;
	}
}

async function awaitPreparedCodexStop(stop: CodexStop, signal: AbortSignal) {
	if (!stop.control && hasPreparedCodexStop(stop)) {
		await Promise.race([
			stop.controlStarted.promise,
			delay(codexNativeExecutionMs, undefined, { ref: false, signal }),
		]);
		if (!stop.control) throw unknown();
	}
}

function awaitCodexTerminalObservation(stop: CodexStop) {
	return Promise.race([
		stop.terminalObserved.promise.then(() => true),
		stop.settled.promise.then(() => false),
		delay(codexStopObservationMs, false, { ref: false }),
	]);
}

function readIdleCodexSkillTurn(
	page: Awaited<ReturnType<PaseoTransport["timeline"]>>,
	thread: string,
	turnId: string | undefined,
): IdleCodexSkillTurn | undefined {
	if (
		!turnId ||
		!page.epoch ||
		(page.agent?.status !== "idle" && page.agent?.status !== "error") ||
		page.agent.activeTurn !== null ||
		page.agent.provider !== "codex" ||
		page.agent.persistence?.provider !== "codex" ||
		page.agent.persistence.sessionId !== thread ||
		page.entries.some(
			(row) =>
				row.turnId !== turnId &&
				!(
					page.agent?.status === "error" &&
					row.turnId === undefined &&
					row.item.type === "assistant_message"
				),
		)
	)
		return;
	return { epoch: page.epoch, turnId, status: page.agent.status };
}

function shellPhase(
	status: string,
	exitCode: number | null | undefined,
	observedStarted: boolean,
) {
	if (status === "running") return "started";
	if (status === "completed") {
		if (!Number.isSafeInteger(exitCode)) return "unknown";
		return exitCode === 0 ? "completed" : "failed";
	}
	if (status === "failed" || status === "canceled") {
		if (Number.isSafeInteger(exitCode)) return "failed";
		// A declined command and a lost exit can both appear as a failed row.
		if (observedStarted) return "unknown";
	}
}

type ConnectionPermission = Extract<
	PaseoAgentTimelineEvent["event"],
	{ type: "permission_requested" }
>["request"];
const connectionPermission = z.object({
	tool: z.object({ callID: z.string().min(1).max(256) }),
});
const connectionArguments = z.strictObject({});

type TimelinePage = Awaited<ReturnType<PaseoTransport["timeline"]>>;

function chooseOriginalPermission(
	page: TimelinePage,
	turnId: string,
	request: ConnectionPermission,
	name: string | undefined,
) {
	return (
		request.provider === "opencode" &&
		request.kind === "tool" &&
		request.name === name &&
		page.agent?.activeTurn?.turnId === turnId &&
		page.agent.pendingPermissions.filter(
			(candidate) =>
				candidate.id === request.id &&
				candidate.provider === request.provider &&
				candidate.name === name,
		).length === 1
	);
}

function readShell(row: TimelinePage["entries"][number], turnId: string) {
	const item = row.item;
	if (
		row.turnId !== turnId ||
		item.type !== "tool_call" ||
		item.name !== "shell" ||
		item.detail.type !== "shell" ||
		!item.callId
	)
		return;
	return {
		id: createHash("sha256").update(item.callId).digest("hex"),
		status: item.status,
		exitCode: item.detail.exitCode,
	};
}

// Paseo omits the original Pi extension/prompt source and skill path.
const sdkText = (limit: number) =>
	z
		.string()
		.max(limit)
		.refine(
			(value) =>
				value.isWellFormed() &&
				Buffer.byteLength(value) <= limit &&
				[...value].every(
					(c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127,
				),
		);
const sdkCommands = z
	.array(
		z.strictObject({
			name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
			description: sdkText(4096),
			argumentHint: sdkText(1024),
			kind: z.enum(["command", "skill"]).optional(),
		}),
	)
	.max(128);

export async function openPaseoNativeSession({
	session,
	transport,
	model,
	stdioCandidate,
	paseoFixedSkill,
	observeCodexSkillCatalog,
	observeCodexCompaction,
	observeCodexSkill,
	observeProviderSkill,
	confirmOpenCodeReview,
	hasConfirmedModelTurn,
	close,
	exited,
	turnInterrupted,
	beginModelExecution,
	cancelCodexModelTurn,
	assertModelIdle,
	beginModelFreeCommand,
	compactProvider,
	prepareSelection,
	openCodeRead,
	finalAnswerFiles,
	piWorkspaceRead,
}: SessionInput): Promise<
	NativeSession & {
		handleCancellationStreamLoss(): Promise<boolean>;
		isObservingCodexStop(executionId: string | undefined): boolean;
	}
> {
	// Claude lists skills alongside commands. A skill's free-form help may include
	// newlines and is outside the command directory and its revision.
	function commandRows(
		rows: Awaited<ReturnType<PaseoTransport["commands"]>>,
		approvedClaudeSkill?: string,
	) {
		if (rows.length > 128)
			throw new Error("RUNTIME_NATIVE_COMMAND_DIRECTORY_UNAVAILABLE");
		return sdkCommands.parse(
			compactProvider === "claude"
				? rows.filter(
						(row) => row.kind !== "skill" || row.name === approvedClaudeSkill,
					)
				: rows,
		);
	}
	const id = session.runtimeSessionRef;
	const nativeId = `paseo:${id}`;
	if (session.nativeId !== undefined) {
		if (session.nativeId !== nativeId)
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
		await prepareSelection?.();
		if (session.nativeId !== nativeId || !(await transport.refetchAgent(id)))
			throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	} else await transport.ensureAgent(id);
	const lifetime = new AbortController();
	let allowColdResume =
		session.executionId === undefined && !!session.codexThread?.expected;
	if (session.executionId !== undefined && session.codexThread?.expected) {
		// A completed Codex turn leaves a persisted agent behind after a Pod
		// restart. Listing its commands is Paseo's explicit cold-resume gate;
		// warm it before sending the next ordinary message.
		await transport.commands(id, lifetime.signal, undefined, () => true);
	}
	let retiring: Promise<void> | undefined;
	const retire = () => (retiring ??= Promise.resolve().then(close));
	let transportClosed = false;
	const stopObserving = () => lifetime.abort();
	const disconnected = () => {
		transportClosed = true;
		stopObserving();
	};
	void exited?.then(disconnected, disconnected);
	void turnInterrupted?.then(stopObserving, stopObserving);
	let active:
		| {
				messageId: string;
				text: string;
				codexStop?: CodexStop;
				codexCompaction?: {
					thread: string;
					epoch: string;
				};
		  }
		| undefined;
	// A model connection may close before the daemon publishes the requested stop.
	let cancellation: "requested" | "interrupted" | "confirmed" | undefined;
	let confirmedCodexStop: string | undefined;
	async function cancelWithCodexObservation(
		stop: CodexStop | undefined,
		interrupt: boolean,
	) {
		let expired = false;
		if (stop?.control) {
			const { binding, drained } = stop.control;
			drained.resolve(
				Promise.race([
					Promise.resolve().then(() => {
						if (!binding || !cancelCodexModelTurn) throw unknown();
						return cancelCodexModelTurn(binding);
					}),
					delay(codexNativeExecutionMs, undefined, { ref: false }).then(() => {
						throw unknown();
					}),
				]),
			);
		}
		try {
			if (interrupt) await transport.cancel(id);
		} finally {
			// Wait briefly for independent terminal evidence. Once seen, allow the
			// bounded native execution window for model drain and local settlement.
			if (stop && (await awaitCodexTerminalObservation(stop))) {
				const settled = await Promise.race([
					stop.settled.promise.then(() => true),
					delay(codexNativeExecutionMs, false, { ref: false }),
				]);
				if (!settled) {
					lifetime.abort();
					await retire();
					expired = true;
				}
			}
		}
		if (expired) throw unknown();
	}
	function recordCancellationTerminal(reason: string) {
		if (reason === "aborted" && cancellation) cancellation = "confirmed";
		else if (cancellation === "interrupted") throw unknown();
	}
	const codexCompact =
		beginModelExecution && observeCodexCompaction
			? ({
					codexCompactObserved: true,
					async compact(commandSession, authority, onSubmit, command) {
						const { executionId, recordCodexCompaction } = commandSession;
						const thread = commandSession.codexThread?.expected;
						if (
							active ||
							!executionId ||
							!thread ||
							!recordCodexCompaction ||
							!command ||
							command.executionId !== executionId ||
							command.nativeSessionRef !== id
						)
							throw unknown();
						const signal = AbortSignal.any([
							authority.signal,
							lifetime.signal,
							AbortSignal.timeout(120_000),
						]);
						const assertCurrent = () => {
							signal.throwIfAborted();
							authority.assertCurrent();
						};
						const revalidate = async () => {
							await authority.revalidate();
							assertCurrent();
						};
						await revalidate();
						const commands = commandRows(
							await transport.commands(id, signal, revalidate, () => true),
						);
						const catalog = projectDiscoveredPaseoCommands({
							nativeSessionRef: id,
							nativeId,
							configVersion: commandSession.modelFact?.()?.configVersion ?? "",
							directory: { nativeId, commands },
							compactVersion: command.capabilitySourceVersion,
							codexCompactObserved: true,
							stdioCandidate,
						});
						if (
							catalog.revision !== command.directoryRevision ||
							!catalog.capabilities.some(
								(row) =>
									row.id === command.capabilityId && row.name === "compact",
							)
						)
							throw unknown();
						const before = await transport.timeline(
							id,
							{ direction: "tail", limit: 1 },
							revalidate,
						);
						assertCurrent();
						if (
							before.agent?.activeTurn !== null ||
							before.agent.provider !== "codex" ||
							before.agent.persistence?.provider !== "codex" ||
							before.agent.persistence.sessionId !== thread ||
							before.agent.status !== "idle" ||
							!before.epoch ||
							!before.endCursor ||
							before.error ||
							before.reset ||
							before.staleCursor ||
							before.gap ||
							before.hasNewer
						)
							throw unknown();
						const witness = await observeCodexCompaction(thread, signal);
						const codexStop: CodexStop = {
							controlStarted: Promise.withResolvers<void>(),
							terminalObserved: Promise.withResolvers<void>(),
							settled: Promise.withResolvers<void>(),
							hasPreparedStop: () =>
								!signal.aborted && authority.hasPreparedStop?.() === true,
						};
						const request = {
							messageId: executionId,
							text: "/compact",
							codexStop,
							codexCompaction: { thread, epoch: before.epoch },
						};
						active = request;
						let submitted = false;
						let end: (() => void) | undefined;
						const bound = witness.binding.then(async (binding) => {
							if (!binding || !submitted || binding.thread !== thread) return;
							await revalidate();
							await recordCodexCompaction(binding);
							await revalidate();
							await commandSession.admit();
							assertCurrent();
							codexStop.binding = binding;
							return binding;
						});
						void bound.catch(() => {});
						const observedTerminal = Promise.all([
							bound,
							witness.terminal,
						]).then(([binding, status]) => {
							signal.throwIfAborted();
							if (!binding || !status) throw unknown();
							codexStop.nativeTerminal = codexTerminalStopReason[status];
							codexStop.terminalObserved.resolve();
							return status;
						});
						void observedTerminal.catch(() => {});
						try {
							await transport.send(id, executionId, request.text, () => {
								assertCurrent();
								end = beginModelExecution(commandSession, {
									binding: bound,
									assertCurrent() {
										witness.assertCurrent();
										assertCurrent();
									},
								});
								allowColdResume = false;
								submitted = true;
								onSubmit();
							});
							const status = await observedTerminal;
							signal.throwIfAborted();
							// Stop revokes business authority. A matching terminal still settles
							// the original operation through its already authorized control path.
							await awaitPreparedCodexStop(codexStop, signal);
							const control = codexStop.control;
							if (control) await control.drained.promise;
							else assertCurrent();
							signal.throwIfAborted();
							if (status === "failed" || status === "interrupted") {
								if (control) confirmedCodexStop = executionId;
								return {
									stopReason: status === "failed" ? "error" : "aborted",
								};
							}
							if (!hasConfirmedModelTurn()) throw unknown();
							await commandSession.update({
								type: "tool",
								payload: {
									toolCallId: executionId,
									name: "native.compact",
									phase: "completed",
								},
							});
							if (control) confirmedCodexStop = executionId;
							return { stopReason: "stop" };
						} catch (error) {
							if (submitted) {
								lifetime.abort();
								await retire().catch(() => {});
								await commandSession.markUnknown?.();
							}
							throw error;
						} finally {
							try {
								end?.();
								witness.close();
							} finally {
								if (active === request) active = undefined;
								codexStop.settled.resolve();
							}
						}
					},
				} satisfies Pick<NativeSession, "compact" | "codexCompactObserved">)
			: {};
	return {
		nativeId,
		assertModelIdle,
		transportClosed: () => transportClosed,
		supportsImagePrompt: false,
		async readShellExits(executionId) {
			const thread = session.codexThread?.expected;
			const exits = new Map<string, "completed" | "failed">();
			if (!thread) return exits;
			const page = await transport.timeline(id, {
				direction: "tail",
				limit: 1,
				wholeTurns: true,
			});
			if (
				page.agent?.provider !== "codex" ||
				page.agent.persistence?.provider !== "codex" ||
				page.agent.persistence.sessionId !== thread ||
				!page.epoch ||
				page.gap ||
				page.staleCursor ||
				page.reset ||
				page.error ||
				page.hasNewer
			)
				return exits;
			const messages = page.entries.filter(
				({ item }) =>
					item.type === "user_message" && item.clientMessageId === executionId,
			);
			const turnId = messages[0]?.turnId;
			if (messages.length !== 1 || !turnId) return exits;
			for (const row of page.entries) {
				const shell = readShell(row, turnId);
				if (!shell) continue;
				const phase = shellPhase(shell.status, shell.exitCode, true);
				if (phase !== "completed" && phase !== "failed") continue;
				if (exits.has(shell.id) && exits.get(shell.id) !== phase)
					throw unknown();
				exits.set(shell.id, phase);
			}
			return exits;
		},
		...codexCompact,
		...(compactProvider ||
		(beginModelExecution && !stdioCandidate && !observeCodexCompaction)
			? ({
					async compact(commandSession, authority, onSubmit, command) {
						const signal = AbortSignal.any([
							authority.signal,
							lifetime.signal,
							AbortSignal.timeout(120_000),
						]);
						const assertCurrent = () => {
							signal.throwIfAborted();
							authority.assertCurrent();
						};
						assertCurrent();
						if (active || !commandSession.executionId) throw unknown();
						const revalidate = async () => {
							await authority.revalidate();
							assertCurrent();
						};
						if (compactProvider) {
							if (
								!command ||
								commandSession.executionId !== session.executionId
							)
								throw unknown();
							const commands = commandRows(
								await transport.commands(id, signal, revalidate, () => true),
							);
							const catalog = projectDiscoveredPaseoCommands({
								nativeSessionRef: id,
								nativeId,
								configVersion: session.modelFact?.()?.configVersion ?? "",
								directory: { nativeId, commands },
								compactProvider,
								stdioCandidate,
								compactVersion: command.capabilitySourceVersion,
							});
							if (
								catalog.revision !== command.directoryRevision ||
								!catalog.capabilities.some(
									(row) =>
										row.id === command.capabilityId && row.name === "compact",
								)
							)
								throw unknown();
							await revalidate();
						}
						const before = await transport.timeline(
							id,
							{ direction: "tail", limit: 1 },
							revalidate,
						);
						assertCurrent();
						if (
							before.agent?.activeTurn !== null ||
							!before.epoch ||
							before.error ||
							before.reset ||
							before.staleCursor ||
							before.gap ||
							before.hasNewer ||
							(before.entries.length > 0 && !before.endCursor)
						)
							throw unknown();
						const previous = before.endCursor?.seq ?? 0;
						const compactRequest = {
							messageId: commandSession.executionId,
							text: "/compact",
						};
						active = compactRequest;
						let submitted = false;
						let endModelExecution: (() => void) | undefined;
						try {
							await transport.send(
								id,
								commandSession.executionId,
								"/compact",
								() => {
									assertCurrent();
									endModelExecution = beginModelExecution?.(commandSession);
									allowColdResume = false;
									submitted = true;
									onSubmit();
								},
							);
							await commandSession.admit();
							for (;;) {
								assertCurrent();
								const page = await transport.timeline(id, {
									direction: "tail",
									limit: 8,
								});
								assertCurrent();
								if (
									page.epoch !== before.epoch ||
									page.error ||
									page.reset ||
									page.staleCursor ||
									page.gap ||
									page.hasNewer
								)
									throw unknown();
								const rows = page.entries.filter(
									(row) => row.seqEnd > previous,
								);
								const [request, ...following] = rows;
								if (
									stdioCandidate &&
									compactProvider &&
									(page.agent?.status === "error" ||
										rows.some(
											(row, index) =>
												row.seqStart !==
												(rows[index - 1]?.seqEnd ?? previous) + 1,
										))
								)
									throw unknown();
								// Paseo appends informational notices after a completed compaction.
								const compactions = following.filter(
									(row) =>
										row.item.type !== "notification" ||
										(row.item.level !== "info" && row.item.level !== "warning"),
								);
								if (
									request &&
									(request.seqStart !== previous + 1 ||
										request.item.type !== "user_message" ||
										request.item.clientMessageId !==
											commandSession.executionId ||
										request.item.text !== "/compact")
								)
									throw unknown();
								if (
									compactions.some(
										(row) =>
											row.item.type !== "compaction" ||
											(row.item.trigger !== "manual" &&
												!(
													compactProvider === "claude" &&
													row.item.status === "loading" &&
													row.item.trigger === undefined
												)),
									)
								)
									throw unknown();
								const last = compactions.at(-1);
								if (
									last?.item.type === "compaction" &&
									last.item.status === "completed" &&
									page.agent?.activeTurn === null
								) {
									if (stdioCandidate && compactProvider) {
										const [loading] = compactions;
										if (
											page.agent.status !== "idle" ||
											!request?.turnId ||
											compactions.length !== 2 ||
											loading?.item.type !== "compaction" ||
											loading.item.status !== "loading" ||
											loading.turnId !== request.turnId ||
											last.turnId !== request.turnId
										)
											throw unknown();
									}
									if (!hasConfirmedModelTurn()) throw unknown();
									await commandSession.update({
										type: "tool",
										payload: {
											toolCallId: commandSession.executionId,
											name: "native.compact",
											phase: "completed",
										},
									});
									return { stopReason: "stop" };
								}
								await delay(150, undefined, { signal });
							}
						} catch (error) {
							if (submitted) {
								lifetime.abort();
								await retire().catch(() => {});
							}
							throw error;
						} finally {
							endModelExecution?.();
							if (active === compactRequest) active = undefined;
						}
					},
				} satisfies Pick<NativeSession, "compact">)
			: {}),
		async handleCancellationStreamLoss() {
			if (!cancellation) return false;
			if (cancellation === "requested") {
				cancellation = "interrupted";
				await session.notePendingCancellation?.();
			}
			return true;
		},
		isObservingCodexStop(executionId) {
			if (executionId === undefined) return false;
			if (confirmedCodexStop === executionId) return true;
			const stop = active?.messageId === executionId && active.codexStop;
			if (!stop) return false;
			return stop.control
				? stop.control.binding !== undefined
				: stop.nativeTerminal !== undefined &&
						(stop.nativeTerminal !== "stop" || hasConfirmedModelTurn()) &&
						hasPreparedCodexStop(stop);
		},
		async select(requested, effort) {
			if (
				requested !== model ||
				effort !== session.selection.reasoningLevel ||
				!(await transport.refetchAgent(id))
			)
				throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
		},
		async discoverCommands({
			signal,
			expiresAt,
			revalidate,
			resumeForInvocation,
			requireFixedSkillSource,
		}) {
			const remaining = expiresAt - Date.now();
			if (
				!Number.isSafeInteger(expiresAt) ||
				remaining <= 0 ||
				remaining > 2_147_483_647
			)
				throw new Error("RUNTIME_NATIVE_COMMAND_DIRECTORY_UNAVAILABLE");
			const current = AbortSignal.any([
				signal,
				lifetime.signal,
				AbortSignal.timeout(remaining),
			]);
			try {
				current.throwIfAborted();
				const list = () =>
					boundedRuntimeSkillRead({
						pending: transport.commands(
							id,
							current,
							revalidate,
							() => resumeForInvocation === true && allowColdResume,
						),
						signal: current,
						expiresAt,
					});
				let rows: Awaited<ReturnType<typeof list>>;
				if (requireFixedSkillSource && paseoFixedSkill?.template === "codex") {
					const thread = session.codexThread?.expected;
					if (!thread || !observeCodexSkillCatalog) throw unknown();
					let observed: Awaited<ReturnType<typeof list>> | undefined;
					const source = {
						name: paseoFixedSkill.name,
						path: paseoFixedSkill.entryPath,
					};
					const confirmed = await observeCodexSkillCatalog(
						thread,
						source,
						current,
						async () => {
							observed = await list();
						},
					);
					if (!observed) throw unknown();
					rows = observed.filter(
						(row) =>
							row.kind !== "skill" || (confirmed && row.name === source.name),
					);
				} else rows = await list();
				current.throwIfAborted();
				const commands = commandRows(
					rows,
					requireFixedSkillSource ? paseoFixedSkill?.name : undefined,
				);
				if (
					Date.now() >= expiresAt ||
					new Set(commands.map((row) => row.name)).size !== commands.length ||
					Buffer.byteLength(JSON.stringify(commands)) > 30_000
				)
					throw new Error();
				return { nativeId, commands, readAt: Date.now() };
			} catch {
				throw new Error("RUNTIME_NATIVE_COMMAND_DIRECTORY_UNAVAILABLE");
			}
		},
		setAutoCompaction:
			beginModelFreeCommand &&
			(async (enabled, messageId, authority, onSubmit) => {
				const signal = AbortSignal.any([
					authority.signal,
					lifetime.signal,
					AbortSignal.timeout(15_000),
				]);
				const assertCurrent = () => {
					signal.throwIfAborted();
					authority.assertCurrent();
					modelFree?.assertNoAttempt();
				};
				let modelFree:
					| ReturnType<NonNullable<typeof beginModelFreeCommand>>
					| undefined;
				const text = enabled ? "/autocompact on" : "/autocompact off";
				const confirmation = enabled
					? "Auto-compaction enabled."
					: "Auto-compaction disabled.";
				assertCurrent();
				if (active || !messageId) throw unknown();
				const before = await transport.timeline(id, {
					direction: "tail",
					limit: 1,
				});
				assertCurrent();
				if (
					before.agent?.activeTurn !== null ||
					!before.epoch ||
					before.error ||
					before.reset ||
					before.staleCursor ||
					before.gap ||
					before.hasNewer ||
					(before.entries.length > 0 && !before.endCursor)
				)
					throw unknown();
				const previous = before.endCursor?.seq ?? 0;
				await authority.revalidate();
				assertCurrent();
				modelFree = beginModelFreeCommand();
				try {
					await transport.send(id, messageId, text, () => {
						assertCurrent();
						onSubmit?.();
					});
					// Pi handles this command out of band. On the exclusive, idle daemon its
					// two ungrouped rows must immediately follow the pre-submit cursor.
					for (;;) {
						assertCurrent();
						const page = await transport.timeline(id, {
							direction: "tail",
							limit: 3,
						});
						assertCurrent();
						if (
							page.epoch !== before.epoch ||
							page.error ||
							page.reset ||
							page.staleCursor ||
							page.gap ||
							page.hasNewer ||
							page.agent?.activeTurn !== null
						)
							throw unknown();
						const rows = page.entries.filter((r) => r.seqEnd > previous);
						const [request, result] = rows;
						if (
							rows.length > 2 ||
							(request &&
								(request.seqStart !== previous + 1 ||
									request.seqEnd !== request.seqStart ||
									request.turnId ||
									request.item.type !== "user_message" ||
									request.item.clientMessageId !== messageId ||
									request.item.text !== text))
						)
							throw unknown();
						if (result) {
							if (
								!request ||
								result.seqStart !== previous + 2 ||
								result.seqEnd !== result.seqStart ||
								result.turnId ||
								result.item.type !== "assistant_message" ||
								result.item.text !== confirmation
							)
								throw unknown();
							return { stopReason: "stop" };
						}
						await delay(150, undefined, { signal });
					}
				} finally {
					modelFree?.end();
				}
			}),
		async prompt(input) {
			const prompt =
				typeof input === "string"
					? input
					: input.every((block) => block.type === "text")
						? input
								.map((block) => (block.type === "text" ? block.text : ""))
								.join("\n")
						: undefined;
			const messageId = session.executionId;
			const skill = session.paseoCodexSkill;
			const fixedSkill = session.paseoSkillInvocation;
			const providerSession = session.paseoProviderSession?.expected;
			const thread = session.codexThread?.expected;
			const skillPrompt =
				skill && `/${skill.selection.name} ${skill.selection.parameter}`;
			if (
				active ||
				!messageId ||
				typeof prompt !== "string" ||
				(skill
					? (!stdioCandidate &&
							(!paseoFixedSkill || !("revalidate" in paseoFixedSkill))) ||
						!thread ||
						!observeCodexSkill ||
						!beginModelExecution ||
						prompt !== skillPrompt ||
						session.openCodeReview !== undefined
					: fixedSkill
						? !stdioCandidate ||
							providerSession?.provider !== fixedSkill.provider ||
							!observeProviderSkill ||
							prompt !== `/${fixedSkill.name} ${fixedSkill.parameter}` ||
							session.openCodeReview !== undefined
						: prompt.trimStart().startsWith("/") &&
							!(prompt === "/review" && session.openCodeReview))
			)
				throw unknown();
			lifetime.signal.throwIfAborted();
			cancellation = undefined;
			const codexStop: CodexStop | undefined = skill && {
				controlStarted: Promise.withResolvers<void>(),
				terminalObserved: Promise.withResolvers<void>(),
				idleSkillTerminal: Promise.withResolvers<
					IdleCodexSkillTurn | undefined
				>(),
				settled: Promise.withResolvers<void>(),
			};
			const connection = session.paseoConnectionTurn;
			const connectionName = session.paseoConnectionToolName;
			const permissions = new Map<string, ConnectionPermission>();
			const request = { messageId, text: prompt, codexStop };
			active = request;
			const terminals = new Map<string, "stop" | "aborted" | "error">();
			const observation = new AbortController();
			const events = new EventTarget();
			const signal = AbortSignal.any([lifetime.signal, observation.signal]);
			if (codexStop)
				codexStop.hasPreparedStop = () =>
					!signal.aborted && skill?.authority.hasPreparedStop?.() === true;
			const stopBeforeAcceptance = () => {
				connection?.block();
				observation.abort();
			};
			fixedSkill?.authority.signal.addEventListener(
				"abort",
				stopBeforeAcceptance,
				{ once: true },
			);
			skill?.authority.signal.addEventListener("abort", stopBeforeAcceptance, {
				once: true,
			});
			const reads =
				openCodeRead && !session.openCodeReview
					? openPaseoReadTurn(session, openCodeRead, signal)
					: undefined;
			const piReads = piWorkspaceRead
				? piPaseoWorkspaceReadFacts(session, piWorkspaceRead.observedSkillReads)
				: undefined;
			let sent = false;
			let endModelExecution: (() => void) | undefined;
			let timelineChanged = false;
			const shellPhases = new Map<
				string,
				"started" | "completed" | "failed" | "unknown"
			>();
			let published = "";
			let boundTurn: string | undefined;
			let epoch: string | undefined;
			let unsubscribe: (() => Promise<void>) | undefined;
			let skillWitness: PaseoCodexSkill | undefined;
			let nativeSkillTerminal: Awaited<PaseoCodexSkill["terminal"]>;
			let providerWitness: PaseoSkillObservation | undefined;
			let providerAcceptance: Promise<void> | undefined;
			try {
				unsubscribe = await transport.subscribe(id, (message) => {
					const { event } = message;
					if (
						event.type === "subscription_restored" ||
						event.type === "error" ||
						event.type === "replacement"
					) {
						observation.abort();
						return;
					}
					if (
						piReads &&
						event.type === "timeline" &&
						event.item.type === "tool_call"
					) {
						piReads.observe(
							event.turnId,
							event.item,
							"timestamp" in message ? message.timestamp : undefined,
						);
					}
					if (
						connection &&
						event.type === "permission_requested" &&
						event.provider === "opencode"
					) {
						if (permissions.size >= 8 || !sent) {
							connection.block();
							return;
						}
						permissions.set(event.request.id, event.request);
						timelineChanged = true;
						events.dispatchEvent(new Event("change"));
					}
					if (reads && event.type === "permission_requested") {
						reads.request(event.request);
						timelineChanged = true;
						events.dispatchEvent(new Event("change"));
					}
					if (
						event.type === "timeline" &&
						(event.item.type === "assistant_message" ||
							(event.item.type === "tool_call" &&
								(reads ||
									piReads ||
									(connection && event.item.name === connectionName) ||
									(event.provider === "codex" &&
										event.item.detail.type === "shell"))))
					) {
						timelineChanged = true;
						events.dispatchEvent(new Event("change"));
					}
					if (
						event.type === "turn_completed" ||
						event.type === "turn_canceled" ||
						event.type === "turn_failed"
					) {
						if (skill) {
							// An old native turn can finish the SDK's projected foreground
							// turn. Read its timeline without consuming that projected status.
							timelineChanged = true;
							events.dispatchEvent(new Event("change"));
							return;
						}
						if (!event.turnId || terminals.size >= 32) {
							observation.abort();
							return;
						}
						terminals.set(
							event.turnId,
							event.type === "turn_completed"
								? "stop"
								: event.type === "turn_canceled"
									? "aborted"
									: "error",
						);
						events.dispatchEvent(new Event("change"));
					}
				});
				signal.throwIfAborted();
				const review = session.openCodeReview;
				let beforeReview: { epoch: string; seq: number } | undefined;
				let skillPermit: PaseoCodexSkillModelPermit | undefined;
				if (skill && thread && observeCodexSkill && codexStop) {
					const revalidate = async () => {
						signal.throwIfAborted();
						await skill.authority.revalidate();
						signal.throwIfAborted();
					};
					const skills = await transport.commands(
						id,
						signal,
						revalidate,
						() => true,
					);
					const selected = skills.filter(
						(row) => row.name === skill.selection.name,
					);
					if (
						skills.length > 128 ||
						selected.length !== 1 ||
						selected[0]?.kind !== "skill"
					)
						throw unknown();
					await revalidate();
					const witness = await observeCodexSkill(
						thread,
						skill.selection,
						signal,
						skill.authority.expiresAt,
					);
					skillWitness = witness;
					const binding = witness.binding.then(async (binding) => {
						if (!sent || !binding || binding.thread !== thread) return;
						await revalidate();
						await skill.recordNativeAcceptance(binding);
						signal.throwIfAborted();
						skill.authority.assertCurrent();
						skill.authority.signal.removeEventListener(
							"abort",
							stopBeforeAcceptance,
						);
						codexStop.binding = binding;
						return binding;
					});
					void binding.catch(() => observation.abort());
					void witness.terminal.then((terminal) => {
						if (!terminal) observation.abort();
						else {
							void binding.then(
								(accepted) => {
									if (accepted && !signal.aborted) {
										codexStop.nativeTerminal =
											codexTerminalStopReason[terminal];
										codexStop.terminalObserved.resolve();
									}
								},
								() => {},
							);
							nativeSkillTerminal = terminal;
							timelineChanged = true;
							events.dispatchEvent(new Event("change"));
						}
					});
					skillPermit = {
						binding,
						assertCurrent() {
							signal.throwIfAborted();
							witness.assertCurrent();
						},
					};
					await revalidate();
				}
				if (fixedSkill && providerSession && observeProviderSkill) {
					const revalidate = async () => {
						signal.throwIfAborted();
						await fixedSkill.authority.revalidate();
						signal.throwIfAborted();
					};
					const rows = await transport.commands(
						id,
						signal,
						revalidate,
						() => true,
					);
					const selected = rows.filter((row) => row.name === fixedSkill.name);
					if (
						rows.length > 128 ||
						selected.length !== 1 ||
						selected[0]?.kind !== "skill"
					)
						throw unknown();
					await revalidate();
					if (
						fixedSkill.parameter !== "format=brief" &&
						fixedSkill.parameter !== "format=bullets"
					)
						throw unknown();
					providerWitness = await observeProviderSkill(
						providerSession.sessionId,
						fixedSkill.parameter,
						fixedSkill.authority.expiresAt,
						AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
					);
					const submission = providerWitness.submitted.then(
						async (submitted) => {
							if (!sent || !submitted) throw unknown();
							await revalidate();
							fixedSkill.authority.assertOperationCurrent();
							fixedSkill.authority.signal.removeEventListener(
								"abort",
								stopBeforeAcceptance,
							);
							fixedSkill.markSubmitted();
						},
					);
					const witness = providerWitness;
					providerAcceptance = witness.acceptance.then(async (accepted) => {
						await submission;
						if (!accepted) throw unknown();
						witness.assertCurrent();
						await fixedSkill.recordAcceptance(accepted);
					});
					void providerAcceptance.catch(() => observation.abort());
				}
				if (reads) {
					const rows = await transport.commands(
						id,
						signal,
						undefined,
						() => true,
					);
					await reads.prepare(rows);
					signal.throwIfAborted();
				}
				if (review) {
					const { command, authority } = review;
					if (
						command.executionId !== messageId ||
						command.nativeSessionRef !== id ||
						prompt !== "/review"
					)
						throw unknown();
					const validate = async () => {
						await authority.revalidate();
					};
					const rows = await transport.commands(
						id,
						authority.signal,
						validate,
						() => true,
					);
					const commands = commandRows(rows);
					const catalog = projectDiscoveredPaseoCommands({
						nativeSessionRef: id,
						nativeId,
						configVersion: session.modelFact?.()?.configVersion ?? "",
						directory: { nativeId, commands },
						openCodeReviewVersion: command.capabilitySourceVersion,
						stdioCandidate,
					});
					if (
						catalog.revision !== command.directoryRevision ||
						!catalog.capabilities.some(
							(row) => row.id === command.capabilityId && row.name === "review",
						)
					)
						throw unknown();
					if (stdioCandidate) {
						const before = await transport.timeline(id, {
							direction: "tail",
							limit: 1,
						});
						if (
							before.agent?.activeTurn !== null ||
							!before.epoch ||
							before.error ||
							before.gap ||
							before.reset ||
							before.staleCursor ||
							before.hasNewer ||
							!before.endCursor ||
							before.endCursor.epoch !== before.epoch
						)
							throw unknown();
						beforeReview = before.endCursor;
					}
					await validate();
				}
				await transport.send(id, messageId, prompt, () => {
					signal.throwIfAborted();
					skill?.authority.assertCurrent();
					fixedSkill?.authority.assertCurrent();
					providerWitness?.assertCurrent();
					review?.authority.assertCurrent();
					review?.onSubmit();
					endModelExecution = beginModelExecution?.(
						undefined,
						undefined,
						skillPermit,
					);
					sent = true;
				});
				// SDK notices wake the reader. Only a timeline page containing this
				// exact submission may supply text or identify its terminal stream event.
				for (;;) {
					signal.throwIfAborted();
					if (!timelineChanged && !terminals.size) {
						await once(events, "change", { signal });
						continue;
					}
					timelineChanged = false;
					// Terminal events arriving during refetch require a subsequent page.
					const observedTerminals = new Map(terminals);
					terminals.clear();
					const page = await transport.timeline(id, {
						direction: "tail",
						limit: 1,
						wholeTurns: true,
					});
					signal.throwIfAborted();
					if (
						page.gap ||
						page.reset ||
						page.staleCursor ||
						page.error ||
						page.hasNewer ||
						(epoch !== undefined && page.epoch !== epoch)
					)
						throw unknown();
					const matches = page.entries.filter(
						({ item }) =>
							item.type === "user_message" &&
							item.clientMessageId === messageId &&
							item.text === prompt,
					);
					if (
						!matches.length &&
						!boundTurn &&
						(skill ? !nativeSkillTerminal : !observedTerminals.size)
					)
						continue;
					const turnId = matches[0]?.turnId;
					if (
						matches.length !== 1 ||
						!turnId ||
						(boundTurn !== undefined && boundTurn !== turnId)
					)
						throw unknown();
					boundTurn = turnId;
					if (connection) {
						connection.assertCurrent();
						const tools = page.entries.flatMap((row) => {
							const item = row.item;
							if (
								row.turnId !== turnId ||
								item.type !== "tool_call" ||
								item.status !== "running" ||
								item.name !== connectionName
							)
								return [];
							if (item.detail.type !== "unknown") throw unknown();
							const args = connectionArguments.safeParse(item.detail.input);
							if (!args.success) throw unknown();
							return [
								{
									id: item.callId,
									name: item.name,
									arguments: args.data,
									turnId,
									epoch: page.epoch,
								},
							];
						});
						if (tools.length && page.agent?.activeTurn?.turnId !== turnId)
							throw unknown();
						connection.observeTimeline({ turnId, epoch: page.epoch }, tools);
						for (const [permissionId, pending] of permissions) {
							const choice = connectionPermission.safeParse(pending.input);
							if (
								!chooseOriginalPermission(
									page,
									turnId,
									pending,
									connectionName,
								) ||
								!transport.respondToPermission ||
								!choice.success
							)
								throw unknown();
							if (
								connection.approvePermission(
									permissionId,
									choice.data.tool.callID,
									pending.name,
								)
							) {
								await transport.respondToPermission(id, permissionId, () => {
									signal.throwIfAborted();
									connection.assertCurrent();
									return { behavior: "allow" };
								});
								connection.permissionAccepted(permissionId);
							}
							permissions.delete(permissionId);
						}
					}
					if (skillPermit && !(await skillPermit.binding)) throw unknown();
					signal.throwIfAborted();
					if (piReads) {
						for (const row of page.entries)
							if (row.turnId === turnId && row.item.type === "tool_call")
								piReads.observe(turnId, row.item, row.timestamp);
						await piReads.reconcile(turnId);
					}
					epoch = page.epoch;
					if (
						reads &&
						(await reads.reconcile(page, turnId)) &&
						observedTerminals.get(turnId) === "stop" &&
						!hasConfirmedModelTurn()
					)
						observedTerminals.set(turnId, "error");
					const status = skill
						? page.agent?.activeTurn === null && nativeSkillTerminal
							? codexTerminalStopReason[nativeSkillTerminal]
							: undefined
						: observedTerminals.get(turnId);
					if (
						codexStop?.binding &&
						status &&
						(status !== "stop" || hasConfirmedModelTurn())
					) {
						codexStop.terminalObserved.resolve();
						const idle = readIdleCodexSkillTurn(
							page,
							codexStop.binding.thread,
							turnId,
						);
						if (idle && (idle.status === "idle" || status === "error"))
							codexStop.originalTerminal = status;
						codexStop.idleSkillTerminal?.resolve(
							idle?.status === "error" && status !== "error" ? undefined : idle,
						);
						if (!codexStop.originalTerminal && hasPreparedCodexStop(codexStop))
							throw unknown();
					}
					if (page.agent?.provider === "codex") {
						for (const row of page.entries) {
							const shell = readShell(row, turnId);
							if (!shell) continue;
							const toolCallId = shell.id;
							const previous = shellPhases.get(toolCallId);
							const phase = shellPhase(
								shell.status,
								shell.exitCode,
								previous === "started",
							);
							if (
								phase === undefined ||
								previous === phase ||
								(previous !== undefined && phase === "started")
							)
								continue;
							if (
								previous !== undefined &&
								previous !== "started" &&
								!(
									previous === "unknown" &&
									(phase === "completed" || phase === "failed")
								)
							)
								throw unknown();
							if (shellPhases.size >= 4096 && !previous) throw unknown();
							shellPhases.set(toolCallId, phase);
							await session.recordSandboxTool?.(toolCallId, phase);
							if (phase !== "unknown")
								await session.update({
									type: "tool",
									payload: { toolCallId, name: "shell", phase },
								});
						}
					}
					if (status === "stop" && !hasConfirmedModelTurn()) throw unknown();
					const items = page.entries
						.filter((row) => row.turnId === turnId)
						.map(({ item }) => item);
					const answer = piPaseoTurnText(items, piWorkspaceRead?.tempDirectory);
					if (!answer.startsWith(published)) throw unknown();
					if (answer.length > published.length) {
						await session.update({
							type: "text",
							payload: { delta: answer.slice(published.length) },
						});
						published = answer;
					}
					if (status) {
						await providerAcceptance;
						if (beforeReview && review && status === "stop") {
							const rows = page.entries.filter(
								({ seqEnd }) => seqEnd > beforeReview.seq,
							);
							const calls = items.filter((item) => item.type === "tool_call");
							const [call] = calls;
							if (
								page.epoch !== beforeReview.epoch ||
								!rows.length ||
								rows.some(
									(row, index) =>
										row.turnId !== turnId ||
										row.seqStart !==
											(rows[index - 1]?.seqEnd ?? beforeReview.seq) + 1,
								) ||
								calls.length !== 1 ||
								!call ||
								!confirmOpenCodeReview ||
								(call.status !== "completed" && call.status !== "failed") ||
								!call.callId ||
								call.detail.type !== "sub_agent" ||
								!call.detail.childSessionId ||
								call.metadata?.sessionId !== call.detail.childSessionId
							)
								throw unknown();
							if (call.status === "failed") return { stopReason: "error" };
							await confirmOpenCodeReview(
								id,
								call.callId,
								call.detail.childSessionId,
							);
							signal.throwIfAborted();
							review.authority.assertCurrent();
						}
						if (await piReads?.close()) throw unknown();
						recordCancellationTerminal(status);
						if (codexStop?.originalTerminal)
							await awaitPreparedCodexStop(codexStop, signal);
						if (codexStop?.control) {
							await codexStop.control.drained.promise;
							signal.throwIfAborted();
							confirmedCodexStop = messageId;
						}
						if ((session.browser || finalAnswerFiles) && status === "stop") {
							// Pre-tool progress is streamed to Web but cannot publish workspace files.
							const lastTool = items.findLastIndex(
								(item) => item.type === "tool_call",
							);
							const progress = piPaseoTurnText(
								items.slice(0, lastTool + 1),
								piWorkspaceRead?.tempDirectory,
							);
							const resultAnswerText = answer.slice(progress.length);
							return { stopReason: status, resultAnswerText };
						}
						return { stopReason: status };
					}
				}
			} catch (error) {
				if (sent) {
					try {
						if (boundTurn) await piReads?.reconcile(boundTurn);
						await piReads?.close();
					} finally {
						await session.markUnknown?.();
						if (fixedSkill || skill) {
							lifetime.abort();
							await retire().catch(() => {});
						}
					}
					// A later timeline or thread conflict cannot undo an SDK submission.
					if (isPaseoSubmissionConflict(error)) throw unknown();
				} else if (
					!session.openCodeReview &&
					!isPaseoSubmissionConflict(error)
				) {
					// The public SDK submit callback runs only after subscription and read-only checks.
					throw new PaseoTransportError("not_submitted");
				}
				throw error;
			} finally {
				endModelExecution?.();
				connection?.finish();
				fixedSkill?.authority.signal.removeEventListener(
					"abort",
					stopBeforeAcceptance,
				);
				providerWitness?.close();
				skill?.authority.signal.removeEventListener(
					"abort",
					stopBeforeAcceptance,
				);
				skillWitness?.close();
				active = undefined;
				try {
					// A release failure cannot turn a pre-send rejection into an unknown submission.
					await Promise.resolve()
						.then(unsubscribe)
						.catch(() => {
							if (sent) throw unknown();
						});
				} finally {
					try {
						await reads?.close();
					} finally {
						codexStop?.idleSkillTerminal?.resolve(undefined);
						codexStop?.settled.resolve();
					}
				}
			}
		},
		async cancel() {
			session.paseoConnectionTurn?.finish();
			// The private daemon is exclusive to this Session and is retired before another turn opens.
			const operation = active;
			if (!operation) {
				if (retiring) return retiring;
				throw unknown();
			}
			const stop = operation.codexStop;
			if (stop?.control) throw unknown();
			// Observe the bound native Turn while checking the SDK timeline.
			// Its result can arrive before the read returns or a model stream closes.
			const control = stop && {
				binding: stop.binding,
				drained: Promise.withResolvers<void>(),
			};
			if (stop && control) {
				stop.control = control;
				stop.controlStarted.resolve();
				void control.drained.promise.catch(() => {});
			}
			const isCompact = operation.text === "/compact";
			const compaction = operation.codexCompaction;
			let interrupt = true;
			try {
				const page = await transport.timeline(
					id,
					isCompact
						? { direction: "tail", limit: 8 }
						: { direction: "tail", limit: 1, wholeTurns: true },
				);
				const current = page.agent?.activeTurn?.turnId;
				const matches = page.entries.filter(
					({ item }) =>
						item.type === "user_message" &&
						item.clientMessageId === operation.messageId &&
						item.text === operation.text,
				);
				if (
					active !== operation ||
					page.error ||
					page.gap ||
					page.staleCursor ||
					page.reset ||
					page.hasNewer ||
					(compaction &&
						(page.epoch !== compaction.epoch ||
							page.agent?.provider !== "codex" ||
							page.agent.persistence?.provider !== "codex" ||
							page.agent.persistence.sessionId !== compaction.thread))
				)
					throw unknown();
				if (isCompact || current) {
					if (!matches.some(({ turnId }) => isCompact || turnId === current))
						throw unknown();
				} else {
					// The original Skill can finish before Stop reads the SDK timeline.
					// An idle page can confirm that outcome but cannot target an interrupt.
					if (
						!control?.binding ||
						!stop?.idleSkillTerminal ||
						matches.length !== 1
					)
						throw unknown();
					const idle = readIdleCodexSkillTurn(
						page,
						control.binding.thread,
						matches[0]?.turnId,
					);
					if (!idle || !(await awaitCodexTerminalObservation(stop)))
						throw unknown();
					// The original native terminal can precede the SDK send response.
					// Wait for the independent projection without interrupting an idle Agent.
					const terminal = await Promise.race([
						stop.idleSkillTerminal.promise,
						delay(codexNativeExecutionMs, undefined, {
							ref: false,
							signal: lifetime.signal,
						}),
					]);
					if (
						active !== operation ||
						terminal?.epoch !== idle.epoch ||
						terminal.turnId !== idle.turnId ||
						terminal.status !== idle.status
					)
						throw unknown();
					interrupt = false;
				}
			} catch (error) {
				if (control) {
					control.binding = undefined;
					control.drained.reject(unknown());
				}
				throw error;
			}
			if (!isCompact && interrupt) cancellation ??= "requested";
			try {
				await cancelWithCodexObservation(stop, interrupt);
			} finally {
				if (isCompact) {
					lifetime.abort();
					await retire();
				}
			}
		},
		async close() {
			lifetime.abort();
			await retire();
		},
	};
}
