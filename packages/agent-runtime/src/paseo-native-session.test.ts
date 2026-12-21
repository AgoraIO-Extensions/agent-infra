import { createHash } from "node:crypto";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { projectDiscoveredPaseoCommands } from "./native-metadata-projection.js";
import {
	openPaseoCodexCompactionChannel,
	type PaseoCodexCompactModelPermit,
	type PaseoCodexSkillSelection,
} from "./paseo-codex-compaction.js";
import { openPaseoNativeSession } from "./paseo-native-session.js";
import { openPaseoSkillChannel } from "./paseo-skill-observation.js";
import { PaseoTransportError } from "./paseo-transport.js";

it("accepts only the ordered Pi Skill reply bound to the current native session", async () => {
	const socket = new Socket();
	const write = vi.spyOn(socket, "write").mockReturnValue(true);
	const connect = openPaseoSkillChannel(socket, "pi");
	const send = (frame: Record<string, unknown>) =>
		socket.emit("data", Buffer.from(`${JSON.stringify(frame)}\n`));
	try {
		const signal = AbortSignal.timeout(3000);
		const setup = connect(
			"original-pi",
			"format=bullets",
			Date.now() + 3000,
			signal,
		);
		const { token } = JSON.parse(String(write.mock.calls[0]?.[0]));
		send({ type: "pi-skill-armed", token });
		const witness = await setup;
		send({ type: "pi-skill-sent", token });
		await expect(witness.submitted).resolves.toBe(true);
		send({
			type: "pi-skill-accepted",
			token,
			nativeSessionId: "different-pi",
			requestId: "old-request",
		});
		await expect(witness.acceptance).resolves.toBeUndefined();
		witness.close();

		const follow = connect(
			"original-pi",
			"format=brief",
			Date.now() + 3000,
			signal,
		);
		const next = JSON.parse(String(write.mock.lastCall?.[0])).token;
		send({ type: "pi-skill-armed", token: next });
		const reopened = await follow;
		send({
			type: "pi-skill-accepted",
			token,
			nativeSessionId: "original-pi",
			requestId: "old-request",
		});
		send({ type: "pi-skill-sent", token: next });
		send({
			type: "pi-skill-accepted",
			token: next,
			nativeSessionId: "original-pi",
			requestId: "new-request",
		});
		await expect(reopened.acceptance).resolves.toEqual({
			nativeSessionId: "original-pi",
			requestId: "new-request",
		});
		reopened.close();
	} finally {
		socket.destroy();
	}
});

it("does not promote a late disarmed Skill receipt or close the original read-only connection", async () => {
	const socket = new Socket();
	const thread = "native-thread";
	const process = "1205cf8c-fa96-4ccb-ac6f-d5a928383fdd";
	const selection: PaseoCodexSkillSelection = {
		name: "connection-result",
		path: "/opt/agent-infra-paseo-skills/connection-result/SKILL.md",
		parameter: "format=bullets",
	};
	let token = "";
	const frame = (event: Record<string, string>) =>
		socket.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
	vi.spyOn(socket, "write").mockImplementation((value) => {
		const command = JSON.parse(String(value));
		if (command.type === "arm") {
			token = command.token;
			frame({ type: "armed", token });
		}
		return true;
	});
	try {
		const channel = openPaseoCodexCompactionChannel(socket);
		const original = await channel.skill(
			thread,
			selection,
			AbortSignal.timeout(5000),
		);
		const retired = token;
		original.close();
		frame({
			type: "skill-accepted",
			token: retired,
			thread,
			turn: "original-turn",
			process,
		});
		frame({ type: "unproven", token: retired });
		await expect(original.binding).resolves.toBeUndefined();
		expect(socket.destroyed).toBe(false);
		const current = await channel.skill(
			thread,
			selection,
			AbortSignal.timeout(5000),
		);
		frame({
			type: "skill-accepted",
			token,
			thread,
			turn: "current-turn",
			process,
		});
		frame({
			type: "skill-terminal",
			token,
			thread,
			turn: "current-turn",
			process,
			status: "completed",
		});
		await expect(current.binding).resolves.toEqual({
			thread,
			turn: "current-turn",
			process,
		});
		await expect(current.terminal).resolves.toBe("completed");
		current.close();
	} finally {
		socket.destroy();
	}
});

it.each([
	["completed", true, "stop", false, undefined],
	["interrupted", true, "aborted", false, undefined],
	["interrupted", true, "aborted", true, undefined],
	["interrupted", true, "aborted", true, "active"],
	["completed", true, "stop", true, "idle"],
	["failed", true, "error", true, "idle"],
	["interrupted", true, "aborted", true, "idle"],
	["interrupted", true, "aborted", true, "prepared model loss"],
	["failed", true, "error", true, "prepared model loss"],
	["completed", true, "stop", true, "prepared model loss"],
	["interrupted", true, "aborted", true, "prepared delayed projection"],
	["interrupted", true, "aborted", true, "prepared delayed send"],
	["interrupted", true, "aborted", true, "slow idle send"],
	["interrupted", true, undefined, true, "slow conflicting idle projection"],
	["completed", true, "stop", true, "slow text"],
	["failed", true, "error", true, "sdk failure"],
	["completed", true, undefined, true, "wrong turn"],
	["completed", true, undefined, true, "wrong epoch"],
	["completed", true, undefined, true, "wrong thread"],
	["completed", true, undefined, true, "not idle"],
	["completed", true, undefined, true, "absent active"],
	["completed", true, undefined, true, "duplicate"],
	["failed", true, "error", false, undefined],
	[undefined, false, undefined, false, undefined],
] as const)(
	"uses the original native Skill receipt independently from SDK completion (%s, %s, %s, stopped %s, SDK page %s)",
	async (terminal, accepted, stopReason, stopped, stopPageState) => {
		const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const executionId = "execution-skill";
		const expiresAt = Date.now() + 30000;
		const selection = {
			name: "connection-result",
			path: "/opt/agent-infra-paseo-skills/connection-result/SKILL.md",
			parameter: "format=bullets",
		};
		const prompt = `/${selection.name} ${selection.parameter}`;
		const thread = "native-original";
		const original = {
			thread,
			turn: "native-skill-turn",
			process: "private-process",
		};
		const binding = Promise.withResolvers<typeof original | undefined>();
		const nativeTerminal = Promise.withResolvers<typeof terminal>();
		const submitted = Promise.withResolvers<void>();
		const update = vi.fn(async () => {
			if (stopPageState === "slow text")
				await new Promise<void>((resolve) => setTimeout(resolve, 2120));
		});
		const recordNativeAcceptance = vi.fn();
		const markUnknown = vi.fn();
		const cancel = vi.fn(async () => {});
		const drain = Promise.withResolvers<void>();
		const idlePage = Promise.withResolvers<void>();
		const stopPage = Promise.withResolvers<void>();
		const promptPage = Promise.withResolvers<void>();
		const sendAcknowledgement = Promise.withResolvers<void>();
		const sendPending =
			stopPageState === "prepared delayed send" ||
			stopPageState === "slow idle send" ||
			stopPageState === "slow conflicting idle projection";
		const modelLoss = Promise.withResolvers<void>();
		const invalidStopPage = stopped && stopReason === undefined;
		const interruptExpected =
			stopped &&
			!invalidStopPage &&
			(!stopPageState || stopPageState === "active");
		let nextPageIsStop = false;
		let terminalSent = false;
		let preparedStop = false;
		const cancelCodexModelTurn = vi.fn(() => drain.promise);
		const close = vi.fn();
		const revalidate = vi.fn();
		let notify = (_: unknown) => {};
		const observeCodexSkill = vi.fn(async () => ({
			binding: binding.promise,
			terminal: nativeTerminal.promise,
			assertCurrent: vi.fn(),
			close,
		}));
		const send = vi.fn(
			async (
				_id: string,
				_message: string,
				_text: string,
				onSubmit: () => void,
			) => {
				onSubmit();
				notify({ event: { type: "turn_completed", turnId: "sdk-current" } });
				notify({ event: { type: "turn_completed" } });
				submitted.resolve();
				if (sendPending) await sendAcknowledgement.promise;
			},
		);
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: id,
				executionId,
				codexThread: { expected: thread },
				admit: vi.fn(),
				update,
				markUnknown,
				paseoCodexSkill: {
					selection,
					authority: {
						expiresAt,
						signal: AbortSignal.timeout(5_000),
						assertCurrent: vi.fn(),
						revalidate,
						hasPreparedStop: () => preparedStop,
					},
					recordNativeAcceptance,
				},
			},
			model: "configured/test",
			stdioCandidate: true,
			observeCodexSkill,
			cancelCodexModelTurn,
			beginModelExecution: () => () => {},
			hasConfirmedModelTurn: () => true,
			close: vi.fn(),
			turnInterrupted: modelLoss.promise,
			transport: {
				ensureAgent: vi.fn(),
				cancel,
				commands: async () => [{ name: selection.name, kind: "skill" }],
				send,
				subscribe: async (_: string, callback: (message: unknown) => void) => {
					notify = callback;
					return async () => {};
				},
				timeline: async () => {
					const stopping = nextPageIsStop;
					nextPageIsStop = false;
					if (stopping) await stopPage.promise;
					else if (
						stopPageState === "prepared delayed projection" &&
						terminalSent
					)
						await promptPage.promise;
					if (stopped && cancel.mock.calls.length) await idlePage.promise;
					const turnId =
						stopping && stopPageState === "wrong turn"
							? "other-sdk-turn"
							: "sdk-current";
					const user = {
						turnId,
						item: {
							type: "user_message",
							text: prompt,
							clientMessageId: executionId,
						},
					};
					return {
						epoch:
							(stopping && stopPageState === "wrong epoch") ||
							(!stopping &&
								stopPageState === "slow conflicting idle projection")
								? "other-daemon"
								: "same-daemon",
						agent: {
							provider: "codex",
							persistence: {
								provider: "codex",
								sessionId:
									stopping && stopPageState === "wrong thread"
										? "other-thread"
										: thread,
							},
							status:
								stopPageState === "sdk failure" ||
								(stopping && stopPageState === "not idle")
									? "error"
									: "idle",
							activeTurn:
								stopping && stopPageState === "absent active"
									? undefined
									: (
												stopping
													? stopPageState === "active"
													: stopped &&
														send.mock.calls.length &&
														!terminalSent &&
														!cancel.mock.calls.length
											)
										? { turnId: "sdk-current" }
										: null,
						},
						entries: [
							user,
							...(stopping && stopPageState === "duplicate" ? [user] : []),
							...(stopPageState === "slow text" && !terminalSent
								? []
								: [
										{
											turnId,
											item: {
												type: "assistant_message",
												text: "fixture answer",
											},
										},
									]),
							...(stopPageState === "sdk failure"
								? [
										{
											item: {
												type: "assistant_message",
												text: "unbound diagnosis",
											},
										},
									]
								: []),
						],
					};
				},
			},
		} as never);
		try {
			await expect(
				native.prompt(`/${selection.name} format=brief`),
			).rejects.toThrow();
			expect(send).not.toHaveBeenCalled();
			const outcome = native.prompt(prompt);
			const observed = outcome.catch((error: unknown) => error);
			await submitted.promise;
			expect(observeCodexSkill).toHaveBeenCalledWith(
				thread,
				selection,
				expect.any(AbortSignal),
				expiresAt,
			);
			expect(recordNativeAcceptance).not.toHaveBeenCalled();
			binding.resolve(accepted ? original : undefined);
			let stopping: Promise<void> | undefined;
			if (stopped) {
				expect(native.isObservingCodexStop(executionId)).toBe(false);
				await vi.waitFor(() =>
					expect(recordNativeAcceptance).toHaveBeenCalled(),
				);
				if (stopPageState?.startsWith("prepared")) {
					preparedStop = true;
					terminalSent = true;
					nativeTerminal.resolve(terminal);
					await new Promise<void>((resolve) => setTimeout(resolve, 5));
					const observing = native.isObservingCodexStop(executionId);
					if (!observing) modelLoss.resolve();
					expect(observing).toBe(true);
					expect(native.isObservingCodexStop("other-execution")).toBe(false);
					expect(cancelCodexModelTurn).not.toHaveBeenCalled();
					expect(cancel).not.toHaveBeenCalled();
					promptPage.resolve();
				}
				nextPageIsStop = stopPageState !== undefined;
				stopping = native.cancel();
				void stopping.catch(() => {});
				if (stopPageState) {
					expect(native.isObservingCodexStop(executionId)).toBe(true);
					expect(cancelCodexModelTurn).not.toHaveBeenCalled();
					terminalSent = true;
					nativeTerminal.resolve(terminal);
					await new Promise<void>((resolve) => setTimeout(resolve, 5));
					expect(markUnknown).not.toHaveBeenCalled();
					expect(cancel).not.toHaveBeenCalled();
					stopPage.resolve();
				}
				if (sendPending) {
					if (stopPageState !== "prepared delayed send")
						await new Promise<void>((resolve) => setTimeout(resolve, 2350));
					sendAcknowledgement.resolve();
				}
				if (!invalidStopPage) {
					await vi.waitFor(() =>
						expect(cancelCodexModelTurn).toHaveBeenCalledExactlyOnceWith(
							original,
						),
					);
					if (interruptExpected)
						expect(cancel).toHaveBeenCalledExactlyOnceWith(id);
					else expect(cancel).not.toHaveBeenCalled();
					expect(native.isObservingCodexStop(executionId)).toBe(true);
					expect(native.isObservingCodexStop("other-execution")).toBe(false);
				}
			}
			nativeTerminal.resolve(terminal);
			if (invalidStopPage) {
				await expect(stopping).rejects.toThrow("RUNTIME_ACCEPTANCE_UNKNOWN");
				expect(cancelCodexModelTurn).not.toHaveBeenCalled();
				expect(cancel).not.toHaveBeenCalled();
			} else if (stopped) {
				expect(native.isObservingCodexStop(executionId)).toBe(true);
				idlePage.resolve();
				const settled = vi.fn();
				void observed.then(settled);
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
				expect(settled).not.toHaveBeenCalled();
				drain.resolve();
				await stopping;
			}
			if (accepted && !invalidStopPage) {
				await expect(observed).resolves.toMatchObject({ stopReason });
				expect(recordNativeAcceptance).toHaveBeenCalledExactlyOnceWith(
					original,
				);
				expect(update).toHaveBeenCalledExactlyOnceWith({
					type: "text",
					payload: { delta: "fixture answer" },
				});
				expect(markUnknown).not.toHaveBeenCalled();
			} else {
				expect(await observed).toBeInstanceOf(Error);
				expect(markUnknown).toHaveBeenCalledOnce();
				if (!invalidStopPage) expect(update).not.toHaveBeenCalled();
			}
			expect(native.isObservingCodexStop(executionId)).toBe(
				stopped && !invalidStopPage,
			);
			expect(native.isObservingCodexStop("other-execution")).toBe(false);
			expect(send).toHaveBeenCalledExactlyOnceWith(
				id,
				executionId,
				prompt,
				expect.any(Function),
			);
			expect(close).toHaveBeenCalledOnce();
		} finally {
			stopPage.resolve();
			promptPage.resolve();
			sendAcknowledgement.resolve();
			idlePage.resolve();
			drain.resolve();
			await native.close();
		}
	},
);

it.each([
	["completed", true, "stop"],
	["failed", true, "error"],
	["interrupted", true, "aborted"],
	["completed", false, undefined],
	[undefined, true, undefined],
] as const)(
	"uses a separate original Codex compaction receipt (%s, model confirmed %s)",
	async (terminal, modelConfirmed, stopReason) => {
		const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const nativeId = `paseo:${id}`;
		const original = {
			thread: "native-thread",
			turn: "current-turn",
			item: "native-compaction",
			process: "1205cf8c-fa96-4ccb-ac6f-d5a928383fdd",
		};
		const entries = [
			{
				name: "compact",
				description: "Compact",
				argumentHint: "",
				kind: "command",
			},
		];
		const submitted = Promise.withResolvers<void>();
		const observed = Promise.withResolvers<typeof original>();
		const observedTerminal = Promise.withResolvers<typeof terminal>();
		const order: string[] = [];
		const now = {
			runtimeSessionRef: id,
			nativeId,
			executionId: "compact-a",
			codexThread: { expected: original.thread },
			modelFact: () => ({ configVersion: "configuration-a" }),
			recordCodexCompaction: vi.fn(async () => {
				order.push("native-binding");
			}),
			admit: vi.fn(async () => {
				order.push("admission");
			}),
			update: vi.fn(),
		};
		const end = vi.fn();
		let modelBinding: Promise<typeof original | undefined> | undefined;
		const observeCodexCompaction = vi.fn(async () => ({
			binding: observed.promise,
			terminal: observedTerminal.promise,
			assertCurrent: vi.fn(),
			close: vi.fn(),
		}));
		const timeline = vi.fn(async () => ({
			agent: {
				provider: "codex",
				activeTurn: null,
				status: "idle",
				persistence: { provider: "codex", sessionId: original.thread },
			},
			epoch: "same-daemon",
			endCursor: { epoch: "same-daemon", seq: 4 },
		}));
		const native = await openPaseoNativeSession({
			session: now,
			model: "configured",
			stdioCandidate: true,
			observeCodexCompaction,
			close: vi.fn(),
			beginModelExecution: (
				_session: unknown,
				permit: PaseoCodexCompactModelPermit,
			) => {
				modelBinding = permit.binding;
				return end;
			},
			hasConfirmedModelTurn: () => modelConfirmed,
			transport: {
				refetchAgent: async () => true,
				commands: async () => entries,
				timeline,
				send: async (
					_id: string,
					_messageId: string,
					_text: string,
					before: () => void,
				) => {
					before();
					submitted.resolve();
				},
			},
		} as never);
		const catalog = projectDiscoveredPaseoCommands({
			nativeSessionRef: id,
			nativeId,
			configVersion: "configuration-a",
			directory: { nativeId, commands: entries },
			stdioCandidate: true,
			codexCompactObserved: native.codexCompactObserved,
			compactVersion: "0.153.0",
		});
		const command = {
			executionId: now.executionId,
			nativeSessionRef: id,
			capabilityId: catalog.capabilities[0]?.id,
			directoryRevision: catalog.revision,
			capabilitySourceVersion: "0.153.0",
		};
		expect(native.codexCompactObserved).toBe(true);
		expect(catalog.capabilities[0]?.name).toBe("compact");
		try {
			const result = native.compact?.(
				now as never,
				{
					signal: AbortSignal.timeout(5000),
					assertCurrent: vi.fn(),
					revalidate: vi.fn(),
				} as never,
				() => {
					order.push("sdk-send");
				},
				command as never,
			);
			// Even if the SDK already returned its successful projection, the
			// pre-send snapshot cannot sign the effect without the raw original Turn.
			await submitted.promise;
			expect(now.admit).not.toHaveBeenCalled();
			expect(now.update).not.toHaveBeenCalled();
			observed.resolve(original);
			await expect(modelBinding).resolves.toEqual(original);
			expect(order).toEqual(["sdk-send", "native-binding", "admission"]);
			expect(now.update).not.toHaveBeenCalled();
			observedTerminal.resolve(terminal);
			if (stopReason) await expect(result).resolves.toEqual({ stopReason });
			else await expect(result).rejects.toThrow("RUNTIME_ACCEPTANCE_UNKNOWN");
			expect(now.update).toHaveBeenCalledTimes(stopReason === "stop" ? 1 : 0);
			expect(timeline).toHaveBeenCalledOnce();
			expect(end).toHaveBeenCalledOnce();
		} finally {
			await native.close();
		}
	},
);

it.each([
	["before ACK", "interrupted", "aborted"],
	["send pending", "interrupted", "aborted"],
	["slow send acknowledgement", "interrupted", "aborted"],
	["failed send acknowledgement", "interrupted", undefined],
	["after ACK", "interrupted", "aborted"],
	["missing", undefined, undefined],
	["RPC only", undefined, undefined],
	["after ACK", "completed", "stop"],
	["after ACK", "failed", "error"],
	["drain failed", "interrupted", undefined],
	["slow drain", "interrupted", "aborted"],
	["no stop", "interrupted", undefined],
	["prepared stop", "completed", "stop"],
	["prepared stop", "failed", "error"],
	["prepared stop", "interrupted", "aborted"],
	["prepared stop with model loss", "interrupted", "aborted"],
	["prepared stop with model loss", "failed", "error"],
	["prepared stop with model loss", "completed", "stop"],
	["prepared stop with unconfirmed model", "completed", undefined],
	["prepared stop after observation window", "interrupted", "aborted"],
	["prepared stop with no dispatch", "completed", undefined],
	["wrong epoch", "interrupted", undefined],
	["pending timeline", "completed", "stop"],
	["pending timeline", "failed", "error"],
	["pending timeline", "interrupted", "aborted"],
	["pending wrong epoch", "completed", undefined],
] as const)(
	"settles a revoked Codex compact only with its stopped original terminal (%s, %s)",
	async (timing, terminal, stopReason) => {
		const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const nativeId = `paseo:${id}`;
		const binding = {
			thread: "original-thread",
			turn: "original-turn",
			item: "original-item",
			process: "1205cf8c-fa96-4ccb-ac6f-d5a928383fdd",
		};
		const entries = [
			{
				name: "compact",
				description: "Compact",
				argumentHint: "",
				kind: "command",
			},
		];
		const original = Promise.withResolvers<typeof binding>();
		const interrupted = Promise.withResolvers<typeof terminal>();
		const sent = Promise.withResolvers<void>();
		const canceled = Promise.withResolvers<void>();
		const ack = Promise.withResolvers<void>();
		const sendAck = Promise.withResolvers<void>();
		const modelLoss = Promise.withResolvers<void>();
		const stopPage = Promise.withResolvers<void>();
		const pendingTimeline = timing.startsWith("pending");
		const cancelCodexModelTurn = vi.fn(async () => {
			if (timing === "slow drain")
				await new Promise<void>((resolve) => setTimeout(resolve, 2120));
			if (timing === "drain failed")
				throw new Error("RUNTIME_MODEL_DRAIN_FAILED");
		});
		let revoked = false;
		let submitted = false;
		let modelPermit: PaseoCodexCompactModelPermit | undefined;
		const close = vi.fn(async () => {});
		const commandLifetime = new AbortController();
		const cancel = vi.fn(async () => {
			canceled.resolve();
			await ack.promise;
		});
		const assertCurrent = vi.fn(() => {
			if (revoked) throw new Error("RUNTIME_AUTHORIZATION_DENIED");
		});
		const options = {
			runtimeSessionRef: id,
			nativeId,
			executionId: "compact-operation",
			codexThread: { expected: binding.thread },
			modelFact: () => ({ configVersion: "configuration-a" }),
			recordCodexCompaction: vi.fn(async () => {}),
			admit: vi.fn(async () => {}),
			update: vi.fn(),
			markUnknown: vi.fn(async () => {}),
		};
		const native = await openPaseoNativeSession({
			session: options,
			model: "configured",
			stdioCandidate: true,
			observeCodexCompaction: async (_thread: string, signal: AbortSignal) => {
				signal.addEventListener("abort", () => interrupted.resolve(undefined), {
					once: true,
				});
				return {
					binding: original.promise,
					terminal: interrupted.promise,
					assertCurrent: vi.fn(),
					close: vi.fn(),
				};
			},
			close,
			turnInterrupted: modelLoss.promise,
			cancelCodexModelTurn,
			beginModelExecution: (
				_session: unknown,
				permit: PaseoCodexCompactModelPermit,
			) => {
				modelPermit = permit;
			},
			hasConfirmedModelTurn: () =>
				timing !== "prepared stop with unconfirmed model",
			transport: {
				refetchAgent: async () => true,
				commands: async () => entries,
				timeline: async () => {
					if (submitted && pendingTimeline) await stopPage.promise;
					return {
						agent: {
							provider: "codex",
							activeTurn: null,
							status: "idle",
							persistence: { provider: "codex", sessionId: binding.thread },
						},
						epoch:
							submitted &&
							(timing === "wrong epoch" || timing === "pending wrong epoch")
								? "other-epoch"
								: "original-epoch",
						endCursor: { epoch: "original-epoch", seq: 3 },
						entries: submitted
							? [
									{
										item: {
											type: "user_message",
											text: "/compact",
											clientMessageId: options.executionId,
										},
									},
								]
							: [],
					};
				},
				send: async (
					_id: string,
					_operation: string,
					_input: string,
					before: () => void,
				) => {
					before();
					submitted = true;
					sent.resolve();
					if (
						timing === "send pending" ||
						timing === "slow send acknowledgement" ||
						timing === "failed send acknowledgement"
					) {
						await sendAck.promise;
						if (timing === "failed send acknowledgement")
							throw new Error("fixture failed SDK acknowledgement");
					}
				},
				cancel,
			},
		} as never);
		const catalog = projectDiscoveredPaseoCommands({
			nativeSessionRef: id,
			nativeId,
			configVersion: "configuration-a",
			directory: { nativeId, commands: entries },
			stdioCandidate: true,
			codexCompactObserved: true,
			compactVersion: "0.153.0",
		});
		try {
			const pending = native.compact?.(
				options as never,
				{
					signal: AbortSignal.any([
						AbortSignal.timeout(5000),
						commandLifetime.signal,
					]),
					assertCurrent,
					revalidate: vi.fn(),
					hasPreparedStop: () => revoked && timing.startsWith("prepared stop"),
				} as never,
				() => {},
				{
					executionId: options.executionId,
					nativeSessionRef: id,
					capabilityId: catalog.capabilities[0]?.id,
					directoryRevision: catalog.revision,
					capabilitySourceVersion: "0.153.0",
				} as never,
			);
			const result = pending?.then(
				(value) => value.stopReason,
				() => undefined,
			);
			await sent.promise;
			original.resolve(binding);
			await expect(modelPermit?.binding).resolves.toEqual(binding);
			revoked = true;
			expect(() => modelPermit?.assertCurrent()).toThrow(
				"RUNTIME_AUTHORIZATION_DENIED",
			);
			if (
				timing === "no stop" ||
				timing === "wrong epoch" ||
				timing === "prepared stop with no dispatch" ||
				timing === "prepared stop with unconfirmed model"
			) {
				if (timing === "wrong epoch") {
					await expect(native.cancel()).rejects.toThrow(
						"RUNTIME_ACCEPTANCE_UNKNOWN",
					);
					expect(cancel).not.toHaveBeenCalled();
				}
				interrupted.resolve(terminal);
				if (timing === "prepared stop with unconfirmed model") {
					await new Promise<void>((resolve) => setTimeout(resolve, 5));
					expect(native.isObservingCodexStop(options.executionId)).toBe(false);
					modelLoss.resolve();
				}
				if (timing === "prepared stop with no dispatch") {
					await new Promise<void>((resolve) => setTimeout(resolve, 5));
					commandLifetime.abort();
				}
			} else {
				if (timing.startsWith("prepared stop")) {
					interrupted.resolve(terminal);
					await new Promise<void>((resolve) =>
						setTimeout(
							resolve,
							timing === "prepared stop after observation window" ? 2120 : 5,
						),
					);
					expect(options.markUnknown).not.toHaveBeenCalled();
					expect(cancel).not.toHaveBeenCalled();
					if (timing === "prepared stop with model loss") {
						const observing = native.isObservingCodexStop(options.executionId);
						if (!observing) modelLoss.resolve();
						expect(observing).toBe(true);
						expect(native.isObservingCodexStop("other-execution")).toBe(false);
					}
				}
				const stopped = native.cancel();
				void stopped.catch(() => {});
				if (pendingTimeline) {
					expect(native.isObservingCodexStop(options.executionId)).toBe(true);
					expect(cancelCodexModelTurn).not.toHaveBeenCalled();
					const settled = vi.fn();
					void result?.then(settled);
					interrupted.resolve(terminal);
					await new Promise<void>((resolve) => setTimeout(resolve, 5));
					expect(settled).not.toHaveBeenCalled();
					expect(cancel).not.toHaveBeenCalled();
					stopPage.resolve();
				}
				if (timing === "pending wrong epoch") {
					await expect(stopped).rejects.toThrow("RUNTIME_ACCEPTANCE_UNKNOWN");
					expect(cancel).not.toHaveBeenCalled();
					expect(cancelCodexModelTurn).not.toHaveBeenCalled();
				} else {
					await canceled.promise;
					expect(native.isObservingCodexStop(options.executionId)).toBe(true);
					expect(native.isObservingCodexStop("other-execution")).toBe(false);
					expect(cancelCodexModelTurn).toHaveBeenCalledExactlyOnceWith(binding);
					if (timing === "after ACK") {
						ack.resolve();
						await new Promise<void>((resolve) => setTimeout(resolve, 5));
					}
					if (timing !== "RPC only") interrupted.resolve(terminal);
					if (timing === "send pending") {
						expect(native.isObservingCodexStop(options.executionId)).toBe(true);
						sendAck.resolve();
					}
					ack.resolve();
					if (timing.endsWith("send acknowledgement")) {
						if (timing === "slow send acknowledgement")
							await new Promise<void>((resolve) => setTimeout(resolve, 2350));
						sendAck.resolve();
					}
					await stopped;
				}
			}
			await expect(result).resolves.toBe(stopReason);
			expect(options.markUnknown).toHaveBeenCalledTimes(stopReason ? 0 : 1);
			expect(options.update).toHaveBeenCalledTimes(
				stopReason === "stop" ? 1 : 0,
			);
			expect(options.recordCodexCompaction).toHaveBeenCalledExactlyOnceWith(
				binding,
			);
		} finally {
			stopPage.resolve();
			sendAck.resolve();
			ack.resolve();
			await native.close();
		}
	},
);

it("warms a persisted Codex agent before a post-restart turn", async () => {
	const commands = vi.fn(
		async (
			_id: string,
			_signal: AbortSignal,
			_revalidate: unknown,
			canResume: () => boolean,
		) => {
			expect(canResume()).toBe(true);
			return [];
		},
	);
	const native = await openPaseoNativeSession({
		session: {
			runtimeSessionRef: "8a09d2ce-a488-44f8-999f-431117a1d900",
			nativeId: "paseo:8a09d2ce-a488-44f8-999f-431117a1d900",
			executionId: "recovery-execution",
			codexThread: { expected: "5b5e2b4b-8d0b-49ee-8268-04ca1b93900a" },
		},
		model: "model-a",
		close: vi.fn(async () => {}),
		transport: {
			refetchAgent: vi.fn(async () => true),
			commands,
			ensureAgent: vi.fn(async () => {}),
		} as never,
	} as never);
	try {
		expect(commands).toHaveBeenCalledOnce();
	} finally {
		await native.close();
	}
});

it.each(["stop", "revoked"])(
	"retires the original pending compact on %s before publishing a result",
	async (mode) => {
		let sent = false;
		let revoked = false;
		const admitted = Promise.withResolvers<void>();
		const cancel = vi.fn(async () => {});
		const close = vi.fn(async () => {});
		const update = vi.fn();
		const native = await openPaseoNativeSession({
			session: { runtimeSessionRef: "8a09d2ce-a488-44f8-999f-431117a1d900" },
			model: "model-a",
			close,
			beginModelExecution: () => {},
			hasConfirmedModelTurn: () => false,
			transport: {
				ensureAgent: vi.fn(),
				cancel,
				send: async (
					_id: string,
					_message: string,
					_text: string,
					assertCurrent: () => void,
				) => {
					assertCurrent();
					sent = true;
				},
				timeline: async () => ({
					epoch: "one",
					agent: { activeTurn: null },
					endCursor: { epoch: "one", seq: sent ? 2 : 0 },
					entries: sent
						? [
								{
									seqStart: 1,
									seqEnd: 1,
									item: {
										type: "user_message",
										clientMessageId: "compact-a",
										text: "/compact",
									},
								},
								{
									seqStart: 2,
									seqEnd: 2,
									item: {
										type: "compaction",
										status: "loading",
										trigger: "manual",
									},
								},
							]
						: [],
				}),
			},
		} as never);
		const pending = native.compact?.(
			{
				executionId: "compact-a",
				update,
				admit: async () => admitted.resolve(),
			} as never,
			{
				signal: new AbortController().signal,
				assertCurrent: () => {
					if (revoked) throw new Error("revoked");
				},
			} as never,
			() => {},
		);
		const rejected = expect(pending).rejects.toThrow();
		await admitted.promise;
		if (mode === "revoked") {
			revoked = true;
			await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
		}
		await native.cancel();
		await rejected;
		if (mode === "stop")
			expect(cancel).toHaveBeenCalledWith(
				"8a09d2ce-a488-44f8-999f-431117a1d900",
			);
		expect(close).toHaveBeenCalledOnce();
		expect(update).not.toHaveBeenCalled();
	},
);

it.each(["history", "send-preflight"])(
	"does not admit or bind compact while %s can still fail before submission",
	async (failure) => {
		const close = vi.fn();
		const admit = vi.fn(async () => {});
		const beginModelExecution = vi.fn();
		const onSubmit = vi.fn();
		const revalidate = vi.fn(async () => {});
		const native = await openPaseoNativeSession({
			session: { runtimeSessionRef: "8a09d2ce-a488-44f8-999f-431117a1d900" },
			model: "model-a",
			close,
			hasConfirmedModelTurn: () => false,
			beginModelExecution,
			transport: {
				ensureAgent: vi.fn(),
				timeline: async (
					_id: string,
					_query: unknown,
					authorize: () => Promise<void>,
				) => {
					await authorize();
					if (failure === "history") throw new Error("history");
					return {
						epoch: "original",
						agent: { activeTurn: null },
						entries: [],
					};
				},
				send: async () => {
					throw new Error("send-preflight");
				},
			},
		} as never);
		try {
			await expect(
				native.compact?.(
					{ executionId: "compact-a", admit } as never,
					{
						signal: new AbortController().signal,
						assertCurrent: vi.fn(),
						revalidate,
					} as never,
					onSubmit,
				),
			).rejects.toThrow(failure);
			expect(admit).not.toHaveBeenCalled();
			expect(beginModelExecution).not.toHaveBeenCalled();
			expect(onSubmit).not.toHaveBeenCalled();
			expect(close).not.toHaveBeenCalled();
			expect(revalidate).toHaveBeenCalledOnce();
		} finally {
			await native.close();
		}
	},
);

it.each([
	"manual",
	"manual-info",
	"manual-warning",
	"manual-error",
	"auto",
	"unconfirmed",
	"foreign-message",
])(
	"confirms SDK compact only after its own manual event and model receipt (%s)",
	async (mode) => {
		let sent = false;
		const update = vi.fn();
		const onSubmit = vi.fn();
		const endModelExecution = vi.fn();
		const beginModelExecution = vi.fn(() => endModelExecution);
		const send = vi.fn(async (_id, _messageId, _text, assertCurrent) => {
			assertCurrent();
			sent = true;
		});
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: "8a09d2ce-a488-44f8-999f-431117a1d900",
				nativeId: "paseo:8a09d2ce-a488-44f8-999f-431117a1d900",
				codexThread: { expected: "original" },
			},
			model: "configured/test",
			close: vi.fn(),
			beginModelExecution,
			hasConfirmedModelTurn: () => mode !== "unconfirmed",
			transport: {
				refetchAgent: async () => true,
				commands: async (
					_id: string,
					_signal: AbortSignal,
					_revalidate: unknown,
					canResume: () => boolean,
				) => {
					if (!canResume()) throw new Error("stored");
					return [];
				},
				send,
				timeline: async () => ({
					epoch: "original",
					agent: { activeTurn: null },
					endCursor: {
						epoch: "original",
						seq: sent ? (mode.startsWith("manual-") ? 7 : 6) : 4,
					},
					entries: sent
						? [
								{
									seqStart: 5,
									seqEnd: 5,
									item: {
										type: "user_message",
										clientMessageId:
											mode === "foreign-message"
												? "foreign"
												: "execution-compact",
										text: "/compact",
									},
								},
								{
									seqStart: 6,
									seqEnd: 6,
									item: {
										type: "compaction",
										status: "completed",
										trigger: mode === "auto" ? "auto" : "manual",
									},
								},
								...(mode.startsWith("manual-")
									? [
											{
												seqStart: 7,
												seqEnd: 7,
												item: {
													type: "notification",
													level: mode.slice("manual-".length),
													message:
														"Repeated compaction can reduce model accuracy",
												},
											},
										]
									: []),
							]
						: [],
				}),
			},
		} as never);
		const directoryRead = {
			signal: AbortSignal.timeout(1000),
			expiresAt: Date.now() + 1000,
			allowedRoots: [],
			resumeForInvocation: true as const,
		};
		expect(await native.discoverCommands?.(directoryRead)).toMatchObject({
			commands: [],
		});
		const pending = native.compact?.(
			{
				executionId: "execution-compact",
				update,
				admit: vi.fn(async () => {}),
			} as never,
			{ signal: new AbortController().signal, assertCurrent: vi.fn() } as never,
			onSubmit,
		);
		if (["manual", "manual-info", "manual-warning"].includes(mode)) {
			expect(await pending).toEqual({ stopReason: "stop" });
			await expect(native.discoverCommands?.(directoryRead)).rejects.toThrow(
				"UNAVAILABLE",
			);
			expect(update).toHaveBeenCalledWith({
				type: "tool",
				payload: {
					toolCallId: "execution-compact",
					name: "native.compact",
					phase: "completed",
				},
			});
		} else {
			await expect(pending).rejects.toThrow("RUNTIME_ACCEPTANCE_UNKNOWN");
			expect(update).not.toHaveBeenCalled();
		}
		expect(send).toHaveBeenCalledOnce();
		expect(onSubmit).toHaveBeenCalledOnce();
		expect(beginModelExecution).toHaveBeenCalledOnce();
		expect(endModelExecution).toHaveBeenCalledOnce();
		await native.close();
	},
);

it.each([
	"manual",
	"changed-directory",
	"wrong-execution",
	"automatic",
	"older-completion",
	"failed-agent",
	"missing-turn",
	"missing-loading",
] as const)(
	"binds Claude compact to the renewed execution and its live catalog (%s)",
	async (mode) => {
		const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const nativeId = "paseo:" + id;
		const executionId = "compact-execution";
		const commands = [
			{
				name: "compact",
				description: "Compact",
				argumentHint: "",
				kind: "command",
			},
			{
				name: "claude-api",
				description: "Multi-line\nhelp",
				argumentHint: "",
				kind: "skill",
			},
		];
		const submit = vi.fn();
		const session = {
			runtimeSessionRef: id,
			nativeId,
			executionId,
			modelFact: () => ({ configVersion: "r1" }),
			update: vi.fn(),
			admit: vi.fn(),
		};
		const authority = {
			signal: new AbortController().signal,
			expiresAt: Date.now() + 30000,
			revalidate: vi.fn(),
			assertCurrent: vi.fn(),
		};
		const native = await openPaseoNativeSession({
			session,
			model: "configured",
			stdioCandidate: true,
			compactProvider: "claude",
			hasConfirmedModelTurn: () => true,
			close: vi.fn(),
			transport: {
				refetchAgent: async () => true,
				commands: async () => commands,
				send: async (
					_id: string,
					_message: string,
					_text: string,
					before: () => void,
				) => before(),
				timeline: async () => ({
					epoch: "one",
					agent: {
						status:
							submit.mock.calls.length && mode === "failed-agent"
								? "error"
								: "idle",
						activeTurn: null,
					},
					entries: submit.mock.calls.length
						? [
								{
									seqStart: 1,
									seqEnd: 1,
									turnId: "original-turn",
									item: {
										type: "user_message",
										clientMessageId: executionId,
										text: "/compact",
									},
								},
								...(mode === "missing-loading"
									? []
									: [
											{
												seqStart: 2,
												seqEnd: 2,
												turnId: "original-turn",
												item: { type: "compaction", status: "loading" },
											},
										]),
								{
									seqStart: mode === "missing-loading" ? 2 : 3,
									seqEnd: mode === "missing-loading" ? 2 : 3,
									turnId:
										mode === "older-completion"
											? "older-turn"
											: mode === "missing-turn"
												? undefined
												: "original-turn",
									item: {
										type: "compaction",
										status: "completed",
										trigger: mode === "automatic" ? "auto" : "manual",
									},
								},
							]
						: [],
				}),
			},
		} as never);
		const directory = await native.discoverCommands?.({
			...authority,
			allowedRoots: [],
		});
		const projection = projectDiscoveredPaseoCommands({
			nativeSessionRef: id,
			nativeId,
			configVersion: "r1",
			directory,
			compactVersion: "2.1.246",
			compactProvider: "claude",
			stdioCandidate: true,
		});
		const capability = projection.capabilities[0];
		expect(capability?.name).toBe("compact");
		if (mode === "changed-directory") commands.splice(0, 1);
		const pending = native.compact?.(
			{
				...session,
				executionId: mode === "wrong-execution" ? "older" : executionId,
			} as never,
			authority as never,
			submit,
			{
				directoryRevision: projection.revision,
				capabilityId: capability?.id,
				capabilitySourceVersion: "2.1.246",
			} as never,
		);
		if (mode === "manual") {
			await expect(pending).resolves.toEqual({ stopReason: "stop" });
			expect(session.update).toHaveBeenCalledOnce();
		} else {
			await expect(pending).rejects.toThrow("RUNTIME_ACCEPTANCE_UNKNOWN");
			expect(session.update).not.toHaveBeenCalled();
		}
		expect(submit).toHaveBeenCalledTimes(
			mode === "changed-directory" || mode === "wrong-execution" ? 0 : 1,
		);
		await native.close();
	},
);

it("requires the original SDK agent on resume and never recreates an absent one", async () => {
	const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
	const ensureAgent = vi.fn();
	const close = vi.fn(async () => {});
	const transport = {
		refetchAgent: vi.fn(async () => false),
		ensureAgent,
		close,
	};
	await expect(
		openPaseoNativeSession({
			session: { runtimeSessionRef: id, nativeId: `paseo:${id}` },
			model: "configured/test",
			transport,
			close,
		} as never),
	).rejects.toThrow("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	expect(transport.refetchAgent).toHaveBeenCalledWith(id);
	expect(ensureAgent).not.toHaveBeenCalled();
});

it("resumes a stored Codex directory only for the granted invocation on the read-only original handle", async () => {
	const agent = "8a09d2ce-a488-44f8-999f-431117a1d900";
	for (const executionId of [undefined, "active-execution"]) {
		const commands = vi.fn(async (_id, _signal, _revalidate, canResume) => {
			if (!canResume()) throw new Error("stored");
			return [{ name: "compact", description: "Compact", argumentHint: "" }];
		});
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: agent,
				nativeId: `paseo:${agent}`,
				codexThread: { expected: "original-thread" },
				executionId,
			},
			transport: { refetchAgent: async () => true, commands },
			close: vi.fn(),
		} as never);
		try {
			const read = {
				signal: AbortSignal.timeout(1000),
				expiresAt: Date.now() + 1000,
				allowedRoots: [],
				revalidate: vi.fn(async () => {}),
			};
			await expect(native.discoverCommands?.(read)).rejects.toThrow(
				"UNAVAILABLE",
			);
			const invoke = native.discoverCommands?.({
				...read,
				resumeForInvocation: true,
			});
			if (executionId) await expect(invoke).rejects.toThrow("UNAVAILABLE");
			else expect(await invoke).toMatchObject({ nativeId: `paseo:${agent}` });
		} finally {
			await native.close();
		}
	}
});

it("discovers commands through the original Paseo agent without opening a turn", async () => {
	const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
	const commands = vi.fn(async () => [
		{ name: "compact", description: "Compact", argumentHint: "[instructions]" },
		{
			name: "skill:docs",
			description: "Docs",
			argumentHint: "",
			kind: "skill",
		},
	]);
	const transport = {
		ensureAgent: vi.fn(async () => {}),
		commands,
		refetchAgent: vi.fn(async () => true),
	};
	const native = await openPaseoNativeSession({
		session: { runtimeSessionRef: id },
		model: "configured/test",
		transport,
		close: vi.fn(async () => {}),
	} as never);
	const directory = await native.discoverCommands?.({
		signal: new AbortController().signal,
		expiresAt: Date.now() + 10_000,
		allowedRoots: [],
	});
	expect(directory).toMatchObject({
		nativeId: `paseo:${id}`,
		commands: [
			{ name: "compact", argumentHint: "[instructions]" },
			{ name: "skill:docs", kind: "skill" },
		],
	});
	expect(commands).toHaveBeenCalledOnce();
	expect(native.executeNativeCommand).toBeUndefined();
	await native.close();
	await expect(
		native.discoverCommands?.({
			signal: new AbortController().signal,
			expiresAt: Date.now() + 1000,
			allowedRoots: [],
		}),
	).rejects.toThrow("RUNTIME_NATIVE_COMMAND_DIRECTORY_UNAVAILABLE");
	expect(commands).toHaveBeenCalledOnce();
});

it.each([true, false])(
	"binds the terminal to the original message and the confirmed model reply (%s)",
	async (confirmed) => {
		const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const executionId = "execution-a";
		const update = vi.fn();
		const endModelExecution = vi.fn();
		const beginModelExecution = vi.fn(() => endModelExecution);
		let fire: (value: unknown) => void = () => {};
		const unsubscribe = vi.fn();
		let messageId = "";
		const transport = {
			ensureAgent: vi.fn(),
			subscribe: vi.fn(async (_: string, f: typeof fire) => {
				fire = f;
				return unsubscribe;
			}),
			send: vi.fn(
				async (_: string, msg: string, _text: string, onSubmit: () => void) => {
					expect(beginModelExecution).not.toHaveBeenCalled();
					onSubmit();
					expect(beginModelExecution).toHaveBeenCalledOnce();
					messageId = msg;
					fire({
						agentId: id,
						event: { type: "turn_completed", turnId: "wrong" },
					});
					fire({
						agentId: id,
						event: { type: "turn_completed", turnId: "original" },
					});
				},
			),
			timeline: vi.fn(async () => ({
				agentId: id,
				epoch: "a",
				entries: [
					{
						seqStart: 1,
						turnId: "original",
						item: {
							type: "user_message",
							text: "hello",
							clientMessageId: messageId,
						},
					},
					{
						seqStart: 2,
						turnId: "wrong",
						item: { type: "assistant_message", text: "unrelated" },
					},
					{
						seqStart: 3,
						turnId: "original",
						item: { type: "assistant_message", text: "answer" },
					},
				],
			})),
		};
		const native = await openPaseoNativeSession({
			session: { runtimeSessionRef: id, executionId, admit: vi.fn(), update },
			model: "configured/test",
			transport,
			beginModelExecution,
			close: vi.fn(),
			hasConfirmedModelTurn: () => confirmed,
		} as never);
		if (!confirmed) {
			await expect(native.prompt("hello")).rejects.toThrow(
				"RUNTIME_ACCEPTANCE_UNKNOWN",
			);
			expect(update).not.toHaveBeenCalled();
			expect(endModelExecution).toHaveBeenCalledOnce();
			return;
		}
		expect(
			await native.prompt([{ type: "text", text: "hello" }]),
		).toMatchObject({ stopReason: "stop" });
		expect(update).toHaveBeenCalledWith({
			type: "text",
			payload: { delta: "answer" },
		});
		expect(update).not.toHaveBeenCalledWith({
			type: "text",
			payload: { delta: "unrelated" },
		});
		expect(unsubscribe).toHaveBeenCalled();
		expect(endModelExecution).toHaveBeenCalledOnce();
	},
);

it.each(["pi", "opencode"])(
	"publishes only sandbox links after the final %s tool in the confirmed answer",
	async (provider) => {
		const executionId = "execution-pi-report";
		const tempDirectory = "/state/session/tmp";
		const preview = `\n\n![Image](file://${tempDirectory}/paseo-attachments-abc123/${"a".repeat(64)}.png)\n\n`;
		const update = vi.fn();
		let complete = () => {};
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: "pi-ref",
				executionId,
				...(provider === "pi" ? { browser: {} } : {}),
				admit: vi.fn(),
				update,
			},
			...(provider === "pi"
				? { piWorkspaceRead: { tempDirectory } }
				: { finalAnswerFiles: true }),
			model: "configured/test",
			close: vi.fn(),
			hasConfirmedModelTurn: () => true,
			transport: {
				ensureAgent: vi.fn(),
				subscribe: async (_: string, callback: (message: unknown) => void) => {
					complete = () =>
						callback({ event: { type: "turn_completed", turnId: "turn" } });
					return async () => {};
				},
				send: async () => complete(),
				timeline: async () => ({
					epoch: "one",
					entries: [
						{
							turnId: "turn",
							item: {
								type: "user_message",
								clientMessageId: executionId,
								text: "run",
							},
						},
						{
							turnId: "turn",
							item: {
								type: "assistant_message",
								text: "I plan to write [draft](sandbox:draft.txt).",
							},
						},
						{
							turnId: "turn",
							item: {
								type: "tool_call",
								name: "write_report",
								status: "completed",
							},
						},
						{
							turnId: "turn",
							item: {
								type: "tool_call",
								name: "read",
								callId: "read-chart",
								status: "completed",
								detail: {
									type: "read",
									filePath: "chart.png",
									content: "Read image file [image/png]\n[image]",
								},
							},
						},
						{
							turnId: "turn",
							item: {
								type: "assistant_message",
								text: `${provider === "pi" ? preview : ""}[Report](sandbox:report.txt)`,
							},
						},
					],
				}),
			},
		} as never);
		try {
			expect(await native.prompt("run")).toMatchObject({
				stopReason: "stop",
				resultAnswerText: "[Report](sandbox:report.txt)",
			});
			expect(update).toHaveBeenCalledWith({
				type: "text",
				payload: {
					delta:
						"I plan to write [draft](sandbox:draft.txt).[Report](sandbox:report.txt)",
				},
			});
		} finally {
			await native.close();
		}
	},
);

it("publishes the bound assistant prefix before terminal and only the remaining suffix on completion", async () => {
	const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
	const executionId = "execution-live";
	const subscribed = Promise.withResolvers<void>();
	const sent = Promise.withResolvers<void>();
	const firstOutput = Promise.withResolvers<void>();
	let fire: (message: unknown) => void = () => {};
	let answer = "first";
	const deltas: string[] = [];
	const transport = {
		ensureAgent: vi.fn(),
		subscribe: async (_id: string, handler: typeof fire) => {
			fire = handler;
			subscribed.resolve();
			return async () => {};
		},
		send: async () => {
			sent.resolve();
		},
		timeline: async () => ({
			epoch: "original-epoch",
			entries: [
				{
					turnId: "our-turn",
					item: {
						type: "user_message",
						clientMessageId: executionId,
						text: "hello",
					},
				},
				{
					turnId: "foreign-turn",
					item: { type: "assistant_message", text: "foreign" },
				},
				{
					turnId: "our-turn",
					item: { type: "assistant_message", text: answer },
				},
			],
		}),
	};
	const session = await openPaseoNativeSession({
		session: {
			runtimeSessionRef: id,
			executionId,
			update: async (e: { payload: { delta: string } }) => {
				deltas.push(e.payload.delta);
				firstOutput.resolve();
			},
		},
		model: "configured/test",
		transport,
		hasConfirmedModelTurn: () => true,
		close: async () => {},
	} as never);
	const done = session.prompt("hello");
	await subscribed.promise;
	await sent.promise;
	const textNotice = {
		event: {
			type: "timeline",
			turnId: "our-turn",
			item: { type: "assistant_message", text: "first" },
		},
	};
	fire(textNotice);
	try {
		await firstOutput.promise;
		expect(deltas).toEqual(["first"]);
		fire(textNotice);
		answer = "first second";
		fire({ event: { type: "turn_completed", turnId: "our-turn" } });
		expect((await done).stopReason).toBe("stop");
		expect(deltas.join("")).toBe(answer);
	} finally {
		await session.close();
	}
});

it.each(["completed", "failed"] as const)(
	"uses the current OpenCode review call instead of the successful parent terminal (%s)",
	async (phase) => {
		const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const nativeId = `paseo:${id}`;
		const executionId = "review-execution";
		const commands = [
			{
				name: "review",
				kind: "command",
				description: "Review",
				argumentHint: "",
			},
		];
		const catalog = projectDiscoveredPaseoCommands({
			nativeSessionRef: id,
			nativeId,
			configVersion: "test-config",
			directory: { nativeId, commands },
			openCodeReviewVersion: "1.19.6",
			stdioCandidate: true,
		});
		let onEvent: (event: unknown) => void = () => {};
		let submitted = false;
		const confirmOpenCodeReview = vi.fn(async () => {});
		const cursor = { epoch: "original", seq: 2 };
		const rows = [
			{ type: "user_message", clientMessageId: executionId, text: "/review" },
			{
				type: "tool_call",
				status: phase,
				callId: "current-call",
				detail: { type: "sub_agent", childSessionId: "current-child" },
				metadata: { sessionId: "current-child" },
			},
			{ type: "assistant_message", text: "Parent output" },
		];
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: id,
				nativeId,
				executionId,
				modelFact: () => ({ configVersion: "test-config" }),
				update: vi.fn(),
				openCodeReview: {
					command: {
						executionId,
						nativeSessionRef: id,
						capabilityId: catalog.capabilities[0]?.id,
						capabilitySourceVersion: "1.19.6",
						directoryRevision: catalog.revision,
					},
					authority: {
						signal: new AbortController().signal,
						assertCurrent: vi.fn(),
						revalidate: vi.fn(),
					},
					onSubmit: vi.fn(),
				},
			},
			model: "anthropic/fixture",
			stdioCandidate: true,
			confirmOpenCodeReview,
			hasConfirmedModelTurn: () => true,
			close: vi.fn(),
			transport: {
				refetchAgent: async () => true,
				commands: async () => commands,
				subscribe: async (_id: string, handler: (event: unknown) => void) => {
					onEvent = handler;
					return vi.fn();
				},
				send: async (
					_id: string,
					_message: string,
					_text: string,
					assertCurrent: () => void,
				) => {
					assertCurrent();
					submitted = true;
					onEvent({
						event: { type: "turn_completed", turnId: "current-turn" },
					});
				},
				timeline: async () => ({
					epoch: cursor.epoch,
					endCursor: cursor,
					agent: { activeTurn: null, provider: "opencode" },
					entries: submitted
						? rows.map((item, index) => ({
								seqStart: index + 3,
								seqEnd: index + 3,
								turnId: "current-turn",
								item,
							}))
						: [],
				}),
			},
		} as never);
		try {
			const response = await native.prompt("/review");
			if (phase === "completed") {
				expect(response.stopReason).toBe("stop");
				expect(confirmOpenCodeReview).toHaveBeenCalledExactlyOnceWith(
					id,
					"current-call",
					"current-child",
				);
			} else {
				expect(response.stopReason).toBe("error");
				expect(confirmOpenCodeReview).not.toHaveBeenCalled();
			}
		} finally {
			await native.close();
		}
	},
);

it.each(["same-operation", "different-operation", "unexpected-model-request"])(
	"Pi auto-compaction requires the confirmation immediately after this SDK message (%s)",
	async (scenario) => {
		const original = scenario !== "different-operation";
		const id = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const msg = "execution-command";
		const before = {
			agentId: id,
			epoch: "one",
			agent: { activeTurn: null },
			endCursor: { epoch: "one", seq: 4 },
			entries: [],
		};
		const after = {
			...before,
			endCursor: { epoch: "one", seq: 6 },
			entries: [
				{
					seqStart: 5,
					seqEnd: 5,
					item: {
						type: "user_message",
						text: "/autocompact off",
						clientMessageId: original ? msg : "foreign",
					},
				},
				{
					seqStart: 6,
					seqEnd: 6,
					item: {
						type: "assistant_message",
						text: "Auto-compaction disabled.",
					},
				},
			],
		};
		let unexpectedModelRequest = false;
		const transport = {
			ensureAgent: vi.fn(),
			send: vi.fn(async () => {
				unexpectedModelRequest = scenario === "unexpected-model-request";
			}),
			timeline: vi.fn().mockResolvedValueOnce(before).mockResolvedValue(after),
		};
		const native = await openPaseoNativeSession({
			session: { runtimeSessionRef: id },
			model: "configured/test",
			transport,
			beginModelFreeCommand: () => ({
				assertNoAttempt: () => {
					if (unexpectedModelRequest)
						throw new Error("UNEXPECTED_MODEL_REQUEST");
				},
				end: vi.fn(),
			}),
			close: vi.fn(),
		} as never);
		const execute = () =>
			native.setAutoCompaction!(false, msg, {
				signal: new AbortController().signal,
				assertCurrent: vi.fn(),
				revalidate: vi.fn(),
			});
		if (scenario === "same-operation")
			await expect(execute()).resolves.toEqual({ stopReason: "stop" });
		else await expect(execute()).rejects.toThrow();
		expect(transport.send).toHaveBeenCalledTimes(1);
		await native.close();
	},
);

it.each(["turn_canceled", "turn_failed", "error"] as const)(
	"keeps observing the original stopped turn after the model disconnects (%s)",
	async (terminal) => {
		const sent = Promise.withResolvers<void>();
		const pending = vi.fn();
		const stopping = Promise.withResolvers<void>();
		let fire: (message: unknown) => void = () => {};
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: "agent",
				executionId: "execution",
				update: vi.fn(),
				notePendingCancellation: pending,
			},
			transport: {
				ensureAgent: vi.fn(),
				subscribe: async (_id: string, handler: typeof fire) => {
					fire = handler;
					return async () => {};
				},
				send: async () => sent.resolve(),
				timeline: async () => ({
					agent: { activeTurn: { turnId: "original" } },
					entries: [
						{
							turnId: "original",
							item: {
								type: "user_message",
								clientMessageId: "execution",
								text: "hello",
							},
						},
					],
				}),
				cancel: async () => stopping.resolve(),
			},
			close: vi.fn(),
			hasConfirmedModelTurn: () => false,
		} as never);
		expect(await native.handleCancellationStreamLoss()).toBe(false);
		const reply = native.prompt("hello");
		await sent.promise;
		await native.cancel();
		await stopping.promise;
		expect(await native.handleCancellationStreamLoss()).toBe(true);
		expect(pending).toHaveBeenCalledTimes(1);
		fire({ event: { type: "turn_canceled", turnId: "other" } });
		await new Promise((resolve) => setImmediate(resolve));
		if (terminal !== "turn_canceled") {
			await native.cancel();
			const rejected = expect(reply).rejects.toThrow();
			fire({
				event: { type: terminal, turnId: "original", error: "unavailable" },
			});
			await rejected;
			return;
		}
		fire({ event: { type: "turn_canceled", turnId: "original" } });
		expect(await reply).toMatchObject({ stopReason: "aborted" });
	},
);

it("keeps a submitted turn unknown if the native thread changes during readback", async () => {
	let notify: (event: unknown) => void = () => {};
	const markUnknown = vi.fn();
	const native = await openPaseoNativeSession({
		session: {
			runtimeSessionRef: "native",
			executionId: "exec-a",
			markUnknown,
		},
		model: "primary",
		close: vi.fn(),
		hasConfirmedModelTurn: () => true,
		transport: {
			ensureAgent: vi.fn(),
			subscribe: async (_id: string, callback: typeof notify) => {
				notify = callback;
				return async () => {};
			},
			send: async (
				_id: string,
				_mid: string,
				_text: string,
				submit: () => void,
			) => {
				submit();
				notify({ event: { type: "turn_completed", turnId: "paseo-turn" } });
			},
			timeline: async () => {
				throw new PaseoTransportError("thread_conflict");
			},
		},
	} as never);
	await expect(native.prompt("read")).rejects.toThrow(
		"RUNTIME_ACCEPTANCE_UNKNOWN",
	);
	expect(markUnknown).toHaveBeenCalledOnce();
	await native.close();
});

it.each([
	["completed", 0, "completed", true, true],
	["completed", 0, "completed", true, false],
	["completed", 0, "completed", false, false],
	["completed", 3, "failed", true, false],
	["completed", null, "unknown", true, false],
	["failed", null, undefined, true, false],
] as const)(
	"publishes only the bound native Shell receipt for %s exit %s (phase %s, model confirmed %s)",
	async (status, exitCode, expected, confirmed, lateExit) => {
		let notify: (message: unknown) => void = () => {};
		const callId = "private-call-id";
		const turnId = "owned-turn";
		const shell = {
			type: "tool_call",
			name: "shell",
			callId,
			status,
			detail: {
				type: "shell",
				command: "private-command",
				cwd: "private-path",
				output: "private-output",
				exitCode,
			},
		};
		const update = vi.fn();
		const recordSandboxTool = vi.fn();
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: "8a09d2ce-a488-44f8-999f-431117a1d900",
				executionId: "exec-1",
				recordSandboxTool,
				update,
			},
			model: "model-a",
			close: async () => {},
			hasConfirmedModelTurn: () => confirmed,
			transport: {
				ensureAgent: vi.fn(),
				subscribe: async (_id: string, handler: typeof notify) => {
					notify = handler;
					return async () => {};
				},
				send: async (
					_id: string,
					_mid: string,
					_text: string,
					check: () => void,
				) => {
					check();
					notify({ event: { type: "turn_completed", turnId } });
				},
				timeline: async () => ({
					agent: { provider: "codex" },
					epoch: "one",
					entries: [
						{
							turnId,
							item: {
								type: "user_message",
								clientMessageId: "exec-1",
								text: "run",
							},
						},
						{ turnId: "other", item: { ...shell, callId: "foreign-call" } },
						...(lateExit
							? [
									{
										turnId,
										item: {
											...shell,
											detail: { ...shell.detail, exitCode: null },
										},
									},
								]
							: []),
						{ turnId, item: shell },
						{ turnId, item: shell },
					],
				}),
			},
		} as never);
		if (confirmed)
			expect(await native.prompt("run")).toMatchObject({ stopReason: "stop" });
		else
			await expect(native.prompt("run")).rejects.toThrow(
				"RUNTIME_ACCEPTANCE_UNKNOWN",
			);
		if (expected !== undefined)
			expect(recordSandboxTool).toHaveBeenCalledWith(
				createHash("sha256").update(callId).digest("hex"),
				expected,
			);
		else expect(recordSandboxTool).not.toHaveBeenCalled();
		const calls = update.mock.calls
			.map(([e]) => e)
			.filter((e) => e?.type === "tool");
		expect(calls).toEqual(
			expected !== undefined && expected !== "unknown"
				? [
						{
							type: "tool",
							payload: {
								toolCallId: createHash("sha256").update(callId).digest("hex"),
								name: "shell",
								phase: expected,
							},
						},
					]
				: [],
		);
		await native.close();
	},
);

it.each([
	"foreign-agent-thread",
	"foreign-message",
	"foreign-turn",
	"gap",
	"conflicting-exits",
	"missing-exit",
])(
	"reads no terminal Shell fact from %s during a cold restore",
	async (variation) => {
		const ref = "8a09d2ce-a488-44f8-999f-431117a1d900";
		const thread = "5b5e2b4b-8d0b-49ee-8268-04ca1b93900a";
		const send = vi.fn();
		const shell = {
			turnId: variation === "foreign-turn" ? "other" : "original",
			item: {
				type: "tool_call",
				name: "shell",
				callId: "synthetic-call",
				status: "completed",
				detail: {
					type: "shell",
					exitCode: variation === "missing-exit" ? null : 0,
				},
			},
		};
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: ref,
				nativeId: "paseo:" + ref,
				codexThread: { expected: thread },
			},
			close: async () => {},
			hasConfirmedModelTurn: () => false,
			transport: {
				refetchAgent: async () => true,
				send,
				timeline: async () => ({
					epoch: "known",
					agent: {
						provider: "codex",
						persistence: {
							provider: "codex",
							sessionId:
								variation === "foreign-agent-thread" ? "other" : thread,
						},
					},
					gap: variation === "gap",
					entries: [
						{
							turnId: "original",
							item: {
								type: "user_message",
								clientMessageId:
									variation === "foreign-message" ? "foreign" : "execution",
							},
						},
						shell,
						...(variation === "conflicting-exits"
							? [
									{
										...shell,
										item: {
											...shell.item,
											detail: { type: "shell", exitCode: 1 },
										},
									},
								]
							: []),
					],
				}),
			},
		} as never);
		try {
			const result = native.readShellExits!("execution");
			if (variation === "conflicting-exits")
				await expect(result).rejects.toThrow("RUNTIME_ACCEPTANCE_UNKNOWN");
			else expect(await result).toEqual(new Map());
			expect(send).not.toHaveBeenCalled();
		} finally {
			await native.close();
		}
	},
);

it.each(["permission_conflict", "unavailable"] as const)(
	"preserves a pre-submit %s result if releasing the subscription fails",
	async (code) => {
		const release = vi.fn(async () => {
			throw new PaseoTransportError("unavailable");
		});
		const markUnknown = vi.fn();
		const native = await openPaseoNativeSession({
			session: {
				runtimeSessionRef: "8a09d2ce-a488-44f8-999f-431117a1d900",
				executionId: "exec-1",
				markUnknown,
			},
			model: "model-a",
			close: async () => {},
			hasConfirmedModelTurn: () => false,
			transport: {
				ensureAgent: vi.fn(),
				subscribe: async () => release,
				send: async () => {
					throw new PaseoTransportError(code);
				},
			},
		} as never);
		try {
			await expect(native.prompt("read")).rejects.toMatchObject({
				code: code === "permission_conflict" ? code : "not_submitted",
			});
			expect(release).toHaveBeenCalledOnce();
			expect(markUnknown).not.toHaveBeenCalled();
		} finally {
			await native.close();
		}
	},
);

it("reports a subscription failure before the SDK send as unsubmitted", async () => {
	const send = vi.fn();
	const markUnknown = vi.fn();
	const native = await openPaseoNativeSession({
		session: {
			runtimeSessionRef: "8a09d2ce-a488-44f8-999f-431117a1d900",
			executionId: "exec-1",
			markUnknown,
		},
		model: "model-a",
		close: async () => {},
		hasConfirmedModelTurn: () => false,
		transport: {
			ensureAgent: vi.fn(),
			send,
			subscribe: async () => {
				throw new Error("subscription unavailable");
			},
		},
	} as never);
	try {
		await expect(native.prompt("read")).rejects.toMatchObject({
			code: "not_submitted",
		});
		expect(send).not.toHaveBeenCalled();
		expect(markUnknown).not.toHaveBeenCalled();
	} finally {
		await native.close();
	}
});
