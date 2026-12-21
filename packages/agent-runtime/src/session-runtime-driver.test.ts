import { createHash, randomUUID } from "node:crypto";
import {
	chmod,
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type {
	RuntimeDriverCommand,
	RuntimeExternalActionAuthorization,
	RuntimeNativeCommandCommandV1,
	RuntimeNativeMetadataReadContextV1,
	RuntimeNativeSkillCommandV1,
} from "./driver.js";
import { DurableJsonFile } from "./durable-json.js";
import { RuntimeHostError } from "./errors.js";
import * as diagnosticFiles from "./messages-diagnostic-file.js";
import { MessagesDiagnosticFile } from "./messages-diagnostic-file.js";
import type {
	RuntimeMessagesDiagnosticReceipt,
	RuntimeMessagesTransportDiagnostic,
} from "./messages-model-transport.js";
import * as fixedSkillVerifier from "./paseo-fixed-skill.js";
import fixedSkillManifest from "./paseo-fixed-skill.manifest.json" with {
	type: "json",
};
import { openPaseoNativeSession } from "./paseo-native-session.js";
import { PiCompanionNotReady } from "./paseo-pod.js";
import { PaseoTransportError } from "./paseo-transport.js";
import { paseoMessagesSupportsInput } from "./pi-paseo-browser.js";
import {
	createRuntimeFileResultReceiptV1,
	type RuntimeFileBridgePortV1,
} from "./runtime-file-bridge.js";
import { sandboxAttachmentRefV1 } from "./sandbox-attachments.js";
import {
	type NativeSession,
	type NativeSessionOptions,
	SessionRuntimeDriver,
	type SessionRuntimeDriverOptions,
} from "./session-runtime-driver.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function command(
	attachments: readonly string[],
): Extract<RuntimeDriverCommand, { kind: "submit-turn" }> {
	return {
		schemaVersion: 2,
		kind: "submit-turn",
		agentId: "agent-a",
		conversationId: "conversation-a",
		sessionGeneration: 1,
		executionId: "execution-a",
		turnId: "turn-a",
		operationId: "operation-a",
		input: { text: "describe this image", attachments: [...attachments] },
		selection: {
			schemaVersion: 1,
			modelOptionId: "primary",
			reasoningLevel: "high",
		},
	};
}

function fileBridge(onRevalidate?: (call: number) => void): {
	port: RuntimeFileBridgePortV1;
	readInput: ReturnType<typeof vi.fn>;
	revalidate: ReturnType<typeof vi.fn>;
} {
	let revocations = 0;
	const readInput = vi.fn(async (fileId: string) => ({
		fileId,
		descriptor: {
			name: "screen.png",
			mediaType: "image/png",
			sizeBytes: imageBytes.byteLength,
			sha256: createHash("sha256").update(imageBytes).digest("hex"),
		},
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(imageBytes);
				controller.close();
			},
		}),
	}));
	const revalidate = vi.fn(() => {
		revocations += 1;
		onRevalidate?.(revocations);
	});
	return {
		readInput,
		revalidate,
		port: {
			readInput,
			revalidate,
			writeResult: async () => {
				throw new Error("unused");
			},
		},
	};
}

const pngBytes = Buffer.from(
	"89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
		"1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
	"hex",
);
const pdfBytes = Buffer.from(
	"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\n",
);
const resultBinding = {
	actorId: "actor-a",
	channelId: "web",
	agentId: "agent-a",
	conversationId: "conversation-a",
	executionId: "execution-a",
	sessionGeneration: 1,
	grantId: "grant-a",
	expiresAt: Date.now() + 60_000,
	inputFileIds: [],
};
function resultWriter(onWrite?: () => Promise<void>) {
	let count = 0;
	return vi.fn(
		async (
			descriptor: Parameters<RuntimeFileBridgePortV1["writeResult"]>[0],
			body: Parameters<RuntimeFileBridgePortV1["writeResult"]>[1],
			options?: Parameters<RuntimeFileBridgePortV1["writeResult"]>[2],
		) => {
			for await (const _chunk of body);
			await onWrite?.();
			count += 1;
			return createRuntimeFileResultReceiptV1(
				resultBinding,
				{
					schemaVersion: 1,
					fileId: `result-file-${count}`,
					kind: "result",
					descriptor,
					status: "available",
					createdAt: new Date().toISOString(),
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
				options,
			);
		},
	);
}
function referenceSession(answer: string, stopReason = "completed") {
	return vi.fn(async (options: NativeSessionOptions) => ({
		nativeId: "native-a",
		select: async () => {},
		prompt: async () => {
			await mkdir(join(options.cwd, "out"), { recursive: true });
			await writeFile(join(options.cwd, "out", "chart.png"), pngBytes);
			await writeFile(join(options.cwd, "out", "report.pdf"), pdfBytes);
			await options.update({ type: "text", payload: { delta: answer } });
			return { stopReason };
		},
		cancel: async () => {},
		close: async () => {},
	}));
}
async function turnState(path: string) {
	const index = JSON.parse(
		await readFile(join(path, "index.json"), "utf8"),
	) as {
		sessions: { ref: string }[];
	};
	const ref = index.sessions[0]?.ref ?? "";
	const state = JSON.parse(
		await readFile(join(path, ref, "state.json"), "utf8"),
	) as {
		turns: {
			status: string;
			operationFacts?: {
				toolId?: string;
				phase: string;
				failureCode?: string;
				resultRef?: string;
			}[];
			resultPublication?: {
				plan: { settled?: true; entries: { phase: string }[] };
			};
		}[];
	};
	return state.turns[0];
}
const referenceAnswer = [
	"Report: [report](sandbox:out/report.pdf) and ![chart](sandbox:/out/chart.png).",
	"",
	"```",
	"[code](sandbox:out/code.png)",
	"```",
	"",
	"Source `[x](sandbox:out/inline.png)` and [app.ts](src/app.ts).",
].join("\n");

it("publishes sandbox: references from the final answer before the terminal event (#3226)", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-result-file-"));
	const writeResult = resultWriter();
	const runtime = await driver(path, referenceSession(referenceAnswer), {
		sandboxReferences: true,
	});
	try {
		const accepted = await runtime.execute(command([]), {
			fileBridge: {
				readInput: async () => {
					throw new Error("unused");
				},
				writeResult,
				revalidate: () => {},
			},
		});
		await vi.waitFor(
			async () =>
				expect(
					await runtime.getStatus(accepted.nativeSessionRef, "execution-a"),
				).toBe("completed"),
			{ timeout: 10_000 },
		);
		expect(writeResult.mock.calls.map((call) => call[2])).toEqual([
			{ workspaceReference: "out/report.pdf" },
			{ workspaceReference: "out/chart.png" },
		]);
		expect(writeResult.mock.calls.map((call) => call[0].mediaType)).toEqual([
			"application/pdf",
			"image/png",
		]);
		const events = await runtime.replayEvents(
			accepted.nativeSessionRef,
			"execution-a",
		);
		const files = events.filter((event) => event.type === "file");
		expect(files.map((event) => [event.schemaVersion, event.payload])).toEqual([
			[
				2,
				{
					fileId: "result-file-1",
					name: "report.pdf",
					mimeType: "application/pdf",
					sizeBytes: pdfBytes.byteLength,
					workspaceReference: "out/report.pdf",
				},
			],
			[
				2,
				{
					fileId: "result-file-2",
					name: "chart.png",
					mimeType: "image/png",
					sizeBytes: pngBytes.byteLength,
					workspaceReference: "out/chart.png",
				},
			],
		]);
		// 结果文件事件都在终态事件之前。
		expect(events.at(-1)?.type).toBe("completed");
		const turn = await turnState(path);
		const facts = turn?.operationFacts?.filter(
			(fact) => fact.toolId === "workspace.publish_result_file",
		);
		expect(facts?.map((fact) => fact.phase)).toEqual([
			"intent",
			"started",
			"completed",
			"intent",
			"started",
			"completed",
		]);
		expect(
			events
				.filter((event) => event.type === "operation")
				.map((event) => event.payload),
		).toEqual(turn?.operationFacts);
		expect(turn?.resultPublication?.plan.settled).toBe(true);
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("does not publish for failed Turns or for adapters without the reference protocol (#3226)", async () => {
	for (const [stopReason, sandboxReferences] of [
		["failed", true],
		["completed", false],
	] as const) {
		const path = await mkdtemp(join(tmpdir(), "session-result-skip-"));
		const writeResult = resultWriter();
		const runtime = await driver(
			path,
			referenceSession(referenceAnswer, stopReason),
			{
				sandboxReferences,
				completionStatus: (reason) =>
					reason === "completed" ? "completed" : "failed",
			},
		);
		try {
			const accepted = await runtime.execute(command([]), {
				fileBridge: {
					readInput: async () => {
						throw new Error("unused");
					},
					writeResult,
					revalidate: () => {},
				},
			});
			await vi.waitFor(
				async () =>
					expect(
						await runtime.getStatus(accepted.nativeSessionRef, "execution-a"),
					).toBe(stopReason === "completed" ? "completed" : "failed"),
				{ timeout: 10_000 },
			);
			expect(writeResult).not.toHaveBeenCalled();
			expect((await turnState(path))?.resultPublication).toBeUndefined();
		} finally {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	}
});

it("settles an interrupted publication on restart without republishing (#3226)", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-result-restart-"));
	const restarted = await mkdtemp(join(tmpdir(), "session-result-restored-"));
	const writing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writeResult = resultWriter(async () => {
		writing.resolve();
		await release.promise;
	});
	const runtime = await driver(path, referenceSession(referenceAnswer), {
		sandboxReferences: true,
	});
	try {
		const accepted = await runtime.execute(command([]), {
			fileBridge: {
				readInput: async () => {
					throw new Error("unused");
				},
				writeResult,
				revalidate: () => {},
			},
		});
		await writing.promise;
		// 第一份 writeResult 已开始时的持久状态，相当于此刻 Driver 崩溃。
		await cp(path, restarted, { recursive: true });
		const recovered = await driver(
			restarted,
			vi.fn(async () => {
				throw new Error("native recovery is not needed");
			}),
			{ sandboxReferences: true },
		);
		try {
			expect(
				await recovered.getStatus(accepted.nativeSessionRef, "execution-a"),
			).toBe("completed");
			const events = await recovered.replayEvents(
				accepted.nativeSessionRef,
				"execution-a",
			);
			expect(events.some((event) => event.type === "file")).toBe(false);
			expect(
				events
					.filter((event) => event.type === "operation")
					.map((event) => event.payload),
			).toEqual((await turnState(restarted))?.operationFacts);
			const facts = (await turnState(restarted))?.operationFacts?.filter(
				(fact) => fact.toolId === "workspace.publish_result_file",
			);
			expect(
				facts
					?.filter((fact) => !["intent", "started"].includes(fact.phase))
					.map((fact) => [fact.phase, fact.failureCode]),
			).toEqual([
				["unknown", "recovery_unconfirmed"],
				["failed", "dependency_unavailable"],
			]);
		} finally {
			await recovered.close();
		}
		expect(writeResult).toHaveBeenCalledOnce();
	} finally {
		release.resolve();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
		await rm(restarted, { recursive: true, force: true });
	}
});

async function driver(
	path: string,
	openSession: (options: NativeSessionOptions) => Promise<NativeSession>,
	options: {
		workspaceRoot?: string;
		cursorPrefix?: string;
		configVersion?: string;
		modelOptions?: SessionRuntimeDriverOptions["modelOptions"];
		supportsAttachments?: boolean;
		supportsConnection?: boolean;
		paseoCommandDiscovery?: boolean;
		paseoStdioCandidate?: boolean;
		openCodeReviewVersion?: string;
		nativeCommandSourceVersion?: string;
		attachmentsNegotiated?: () => boolean;
		skillDirectory?: RuntimeFilesystemSkillDirectoryV1;
		nativeSkillPrompt?: (name: string, parameters: string) => string;
		paseoFixedSkill?: SessionRuntimeDriverOptions["paseoFixedSkill"];
		authorizeModelAction?: SessionRuntimeDriverOptions["authorizeModelAction"];
		sandboxReferences?: boolean;
		completionStatus?: SessionRuntimeDriverOptions["completionStatus"];
		supportsInput?: SessionRuntimeDriverOptions["supportsInput"];
	} = {},
): Promise<SessionRuntimeDriver> {
	return SessionRuntimeDriver.open({
		path,
		configVersion: options.configVersion ?? "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: options.modelOptions ?? [
			{
				modelOptionId: "primary",
				nativeModelId: "configured/model",
				reasoningLevels: ["high"],
			},
		],
		workspaceRoot: options.workspaceRoot,
		paseoStdioCandidate: options.paseoStdioCandidate,
		paseoFixedSkill: options.paseoFixedSkill,
		workspaceAttachments: !!options.workspaceRoot,
		supportsAttachments: options.supportsAttachments ?? true,
		supportsConnection: options.supportsConnection,
		supportsInput: options.supportsInput,
		...(options.attachmentsNegotiated
			? { attachmentsNegotiated: options.attachmentsNegotiated }
			: {}),
		...(options.skillDirectory
			? { skillDirectory: options.skillDirectory }
			: {}),
		...(options.nativeSkillPrompt
			? { nativeSkillPrompt: options.nativeSkillPrompt }
			: {}),
		cursorPrefix: options.cursorPrefix ?? "test",
		paseoCommandDiscovery: options.paseoCommandDiscovery,
		openCodeReviewVersion: options.openCodeReviewVersion,
		...(options.paseoCommandDiscovery
			? {
					nativeCommandSourceVersion:
						options.nativeCommandSourceVersion ??
						options.openCodeReviewVersion ??
						"0.99.0",
				}
			: {}),
		retireSession: async () => {},
		completionStatus: options.completionStatus ?? (() => "completed"),
		...(options.sandboxReferences ? { sandboxReferences: true } : {}),
		...(options.authorizeModelAction
			? { authorizeModelAction: options.authorizeModelAction }
			: {}),
		openSession,
	});
}

it("binds first and reused model Key delivery to the Driver Session and durable native attempt", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-model-authority-"));
	const outcomes: unknown[] = [];
	const attempts = new Map<
		string,
		{ operationRef: string; attemptRef: string }
	>();
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let runtime: SessionRuntimeDriver;
	let firstSessionRef: string | undefined;
	const authorizeModelAction = vi.fn(
		async (action: RuntimeExternalActionAuthorization) => {
			await runtime.validateExternalAction(action);
			for (const override of [
				{ nativeSessionRef: "vendor-session-a" },
				...(firstSessionRef && firstSessionRef !== action.nativeSessionRef
					? [{ nativeSessionRef: firstSessionRef }]
					: []),
				{ executionId: "other-execution" },
				{ runtimeOperationId: "other-operation" },
				{ attemptRef: randomUUID() },
			])
				await expect(
					runtime.validateExternalAction({ ...action, ...override }),
				).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
			return { relayKey: "synthetic-execution-key" };
		},
	);
	runtime = await driver(
		path,
		async (opened) => {
			let current = opened;
			return {
				nativeId: "vendor-session-a",
				select: async () => {},
				startTurn: (next: NativeSessionOptions) => {
					current = next;
				},
				reusable: () => true,
				prompt: async () => {
					const options = current;
					const identity = {
						operationRef: randomUUID(),
						attemptRef: randomUUID(),
					};
					attempts.set(options.executionId ?? "", identity);
					const model = options.modelFact?.();
					if (!model) throw new Error("Missing model fixture");
					await options.recordOperationFact?.({
						kind: "model",
						...identity,
						phase: "intent",
						model,
					});
					await options.recordOperationFact?.({
						kind: "model",
						...identity,
						phase: "started",
						startedAt: new Date().toISOString(),
						model,
					});
					await options.admit();
					try {
						outcomes.push(await options.resolveModelCredential?.());
					} catch (error) {
						outcomes.push(error);
					}
					await released;
					await options.recordOperationFact?.({
						kind: "model",
						...identity,
						phase: "completed",
						finishedAt: new Date().toISOString(),
						durationMs: 1,
						model,
					});
					return { stopReason: "completed" };
				},
				cancel: async () => {},
				close: async () => {},
			};
		},
		{ authorizeModelAction },
	);
	try {
		const first = await runtime.execute(command([]));
		firstSessionRef = first.nativeSessionRef;
		await vi.waitFor(() => expect(outcomes).toHaveLength(1));
		expect(outcomes).toEqual(["synthetic-execution-key"]);
		const firstAction = authorizeModelAction.mock.calls[0]?.[0];
		expect(firstAction).toMatchObject({
			nativeSessionRef: first.nativeSessionRef,
			...attempts.get("execution-a"),
		});
		release();
		for await (const _event of await runtime.subscribeEvents(
			first.nativeSessionRef,
			"execution-a",
			undefined,
			AbortSignal.timeout(1000),
		)) {
			/* Wait for its durable terminal. */
		}
		await expect(
			runtime.validateExternalAction(
				firstAction as RuntimeExternalActionAuthorization,
			),
		).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
		const second = await runtime.execute({
			...command([]),
			nativeSessionRef: first.nativeSessionRef,
			executionId: "execution-b",
			operationId: "operation-b",
			turnId: "turn-b",
		} as RuntimeDriverCommand);
		await vi.waitFor(() => expect(outcomes).toHaveLength(2));
		expect(outcomes).toEqual([
			"synthetic-execution-key",
			"synthetic-execution-key",
		]);
		expect(second.nativeSessionRef).toBe(first.nativeSessionRef);
		expect(authorizeModelAction.mock.calls[1]?.[0]).toMatchObject({
			nativeSessionRef: second.nativeSessionRef,
			...attempts.get("execution-b"),
		});
		const other = await runtime.execute({
			...command([]),
			conversationId: "conversation-b",
			executionId: "execution-c",
			operationId: "operation-c",
			turnId: "turn-c",
		} as RuntimeDriverCommand);
		await vi.waitFor(() => expect(outcomes).toHaveLength(3));
		expect(outcomes[2]).toBe("synthetic-execution-key");
		expect(other.nativeSessionRef).not.toBe(first.nativeSessionRef);
	} finally {
		release();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each(["missing", "ambiguous", "completed"] as const)(
	"refuses model Key delivery with %s native attempt evidence",
	async (state) => {
		const path = await mkdtemp(join(tmpdir(), "session-model-evidence-"));
		const authorizeModelAction = vi.fn(async () => ({
			relayKey: "synthetic-execution-key",
		}));
		const outcomes: unknown[] = [];
		const runtime = await driver(
			path,
			async (options) => ({
				nativeId: "vendor-session-a",
				select: async () => {},
				prompt: async () => {
					const model = options.modelFact?.();
					if (!model) throw new Error("Missing model fixture");
					if (state !== "missing")
						for (
							let index = 0;
							index < (state === "ambiguous" ? 2 : 1);
							index++
						) {
							const identity = {
								operationRef: randomUUID(),
								attemptRef: randomUUID(),
							};
							await options.recordOperationFact?.({
								kind: "model",
								...identity,
								phase: "intent",
								model,
							});
							await options.recordOperationFact?.({
								kind: "model",
								...identity,
								phase: "started",
								startedAt: new Date().toISOString(),
								model,
							});
							if (state === "completed")
								await options.recordOperationFact?.({
									kind: "model",
									...identity,
									phase: "completed",
									finishedAt: new Date().toISOString(),
									durationMs: 1,
									model,
								});
						}
					await options.admit();
					try {
						outcomes.push(await options.resolveModelCredential?.());
					} catch (error) {
						outcomes.push(error);
					}
					return { stopReason: "completed" };
				},
				cancel: async () => {},
				close: async () => {},
			}),
			{ authorizeModelAction },
		);
		try {
			await runtime.execute(command([]));
			await vi.waitFor(() => expect(outcomes).toHaveLength(1));
			expect(outcomes[0]).toBeInstanceOf(Error);
			expect(authorizeModelAction).not.toHaveBeenCalled();
		} finally {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it.each([true, false])(
	"admits the mounted Pi Skill only on the original Driver path (candidate=%s)",
	async (paseoStdioCandidate) => {
		const path = await mkdtemp(join(tmpdir(), "session-native-skill-command-"));
		const skillDirectory: RuntimeFilesystemSkillDirectoryV1 = {
			generationId: "a".repeat(64),
			findSkills: () => [
				{
					schemaVersion: 1,
					name: "workspace-summary",
					version: "1.0.0",
					packageDigest: "b".repeat(64),
					manifestDigest: "c".repeat(64),
					targetPath: ".agents/skills/workspace-summary",
					readOnly: true,
				},
			],
			readSkill: async () => new Uint8Array(),
		};
		const runtime = await driver(
			path,
			async () => ({
				nativeId: "native-a",
				select: async () => {},
				prompt: async () => ({ stopReason: "completed" }),
				cancel: async () => {},
				close: async () => {},
			}),
			{
				skillDirectory,
				paseoStdioCandidate,
				nativeSkillPrompt: (name, parameters) => `/skill:${name} ${parameters}`,
			},
		);
		try {
			const selection = {
				schemaVersion: 1,
				kind: "native-capability",
				operationId: "execution-a",
				agentId: "agent-a",
				conversationId: "conversation-a",
				executionId: "execution-a",
				turnId: "turn-a",
				sessionGeneration: 1,
				nativeSessionRef: "native-a",
				capabilityId: "d".repeat(64),
				directoryRevision: "e".repeat(64),
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				parameters: "summarize files",
				parametersDigest: "f".repeat(64),
				capabilityName: "workspace-summary",
				capabilitySourceVersion: "1.0.0",
			} satisfies RuntimeNativeSkillCommandV1;
			const invoke = () => runtime.createNativeSkillCommand(selection);
			if (paseoStdioCandidate) {
				expect(invoke).toThrow();
				expect(() => runtime.resolveNativeSkillBinding(selection)).toThrow();
				return;
			}
			const command = invoke();
			expect(command).toMatchObject({
				kind: "submit-turn",
				operationId: "execution-a",
				input: {
					text: "/skill:workspace-summary summarize files",
					attachments: [],
				},
			});
		} finally {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("refuses a Skill-tagged candidate command before it can run as an ordinary prompt", async () => {
	const path = await mkdtemp(
		join(tmpdir(), "session-native-skill-untethered-"),
	);
	const prompt = vi.fn(async () => ({ stopReason: "completed" }));
	const openSession = vi.fn(async () => ({
		nativeId: "original-session",
		select: async () => {},
		prompt,
		cancel: async () => {},
		close: async () => {},
	}));
	const runtime = await driver(path, openSession, {
		paseoStdioCandidate: true,
	});
	try {
		const ordinary = command([]);
		if (ordinary.kind !== "submit-turn") throw new Error("Expected submit");
		const tagged = {
			...ordinary,
			nativeSkill: {
				capabilityId: "a".repeat(64),
				directoryRevision: "b".repeat(64),
				name: "connection-result",
				version: "1.0.0",
				packageDigest: "c".repeat(64),
				manifestDigest: "d".repeat(64),
			},
		};
		await expect(runtime.execute(tagged)).rejects.toMatchObject({
			code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
		});
		expect(openSession).not.toHaveBeenCalled();
		await runtime.execute(ordinary);
		expect(prompt).toHaveBeenCalledExactlyOnceWith("describe this image");
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each(
	(
		[
			["pi", "0.99.0", "skill:connection-result"],
			["codex", "0.153.0", "connection-result"],
			["claude", "2.1.246", "connection-result"],
			["opencode", "1.19.6", "connection-result"],
		] as const
	).flatMap((entry) =>
		[false, true].map((connection) => [...entry, connection] as const),
	),
)(
	"keeps the verified %s %s Skill selection %s and native acceptance in the original operation journal (Connection %s)",
	async (provider, nativeVersion, nativeName, connection) => {
		const path = await mkdtemp(join(tmpdir(), "paseo-fixed-skill-invocation-"));
		const approved: NonNullable<
			SessionRuntimeDriverOptions["paseoFixedSkill"]
		> = {
			schemaVersion: 1,
			template: provider,
			nativeVersion,
			name: fixedSkillManifest.name,
			version: fixedSkillManifest.version,
			source: { ...fixedSkillManifest.source, kind: "fixed-deployment" },
			sourceRevision: "a".repeat(40),
			manifestSha256: "b".repeat(64),
			packageSha256: fixedSkillManifest.packageSha256,
			files: fixedSkillManifest.files,
			parameter: fixedSkillManifest.parameter,
			packageRoot: "/opt/agent-infra-paseo-skills/connection-result",
			entryPath: "/opt/agent-infra-paseo-skills/connection-result/SKILL.md",
		};
		const verify = vi
			.spyOn(fixedSkillVerifier, "verifyPaseoFixedSkill")
			.mockResolvedValue(approved);
		const calls: string[] = [];
		const nativeSessionId =
			provider === "codex" ? randomUUID() : `genuine-${provider}-native`;
		const process = randomUUID();
		const open = () =>
			driver(
				path,
				async (session) => {
					const nativeId = `paseo:${session.runtimeSessionRef}`;
					if (provider === "codex")
						await session.codexThread?.bind(nativeSessionId);
					else
						await session.paseoProviderSession?.bind({
							provider,
							sessionId: nativeSessionId,
						});
					return {
						nativeId,
						select: async () => {},
						close: async () => {},
						cancel: async () => {},
						discoverCommands: async ({ requireFixedSkillSource }) => {
							expect(requireFixedSkillSource).toBe(true);
							return {
								nativeId,
								commands: [{ name: nativeName, kind: "skill" }],
							};
						},
						async prompt(text) {
							const codex = session.paseoCodexSkill;
							if (codex) {
								expect(text).toBe(`/${nativeName} format=bullets`);
								expect(codex.selection.path).toBe(approved.entryPath);
								await codex.recordNativeAcceptance({
									thread: nativeSessionId,
									turn: "native-prompt-1",
									process,
								});
								calls.push(codex.selection.parameter);
							}
							const skill = session.paseoSkillInvocation;
							if (skill) {
								expect(text).toBe(`/${nativeName} format=bullets`);
								await skill.authority.revalidate();
								skill.markSubmitted();
								await skill.recordAcceptance({
									nativeSessionId,
									requestId: "native-prompt-1",
								});
								calls.push(skill.parameter);
							}
							return { stopReason: "completed" };
						},
					};
				},
				{
					cursorPrefix: provider,
					paseoStdioCandidate: true,
					paseoFixedSkill: approved,
					supportsConnection: connection,
					supportsInput: (input, _nativeId, browser) =>
						paseoMessagesSupportsInput(input, browser, undefined),
				},
			);
		let runtime = await open();
		try {
			expect(await runtime.getCapabilities()).toMatchObject({ connection });
			const { nativeSessionRef } = await runtime.execute(command([]));
			const principal = { kind: "user" as const, id: "user-a" };
			const scope = {
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				executionId: "skill-a",
			};
			const authority = {
				nativeSessionRef,
				signal: AbortSignal.timeout(5_000),
				expiresAt: Date.now() + 5_000,
				assertCurrent: () => ({ principal, scope }),
				revalidate: async () => ({ principal, scope }),
				assertOperationCurrent: vi.fn(),
			};
			const directory = await runtime.readNativeMetadataV1("skills", authority);
			if (
				directory.selector !== "skills" ||
				directory.capabilities.length !== 1
			)
				throw new Error("missing native fixed Skill");
			const capability = directory.capabilities[0];
			if (!capability) throw new Error("missing fixed Skill");
			const chosen: RuntimeNativeSkillCommandV1 = {
				...scope,
				schemaVersion: 1,
				kind: "native-capability",
				nativeSessionRef,
				operationId: scope.executionId,
				turnId: "skill-turn",
				capabilityId: capability.id,
				directoryRevision: directory.revision,
				capabilityName: capability.name,
				capabilitySourceVersion: capability.source.version,
				packageDigest: approved.packageSha256,
				manifestDigest: approved.manifestSha256,
				parameters: "format=bullets",
				parametersDigest: createHash("sha256")
					.update("format=bullets")
					.digest("hex"),
			};
			for (const change of [
				{ parameters: "format=brief" },
				{ packageDigest: "c".repeat(64) },
				{ directoryRevision: "d".repeat(64) },
			]) {
				expect(() =>
					runtime.createNativeSkillCommand({ ...chosen, ...change }),
				).toThrow();
			}
			const selected = runtime.createNativeSkillCommand(chosen);
			await expect(runtime.execute(selected)).rejects.toMatchObject({
				code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
			});
			await expect(
				runtime.execute({
					...command([]),
					executionId: "unselected-slash",
					turnId: "unselected-slash-turn",
					operationId: "unselected-slash",
					nativeSessionRef,
					input: selected.input,
				}),
			).rejects.toMatchObject({ code: "RUNTIME_TURN_NOT_SUBMITTED" });
			verify.mockResolvedValueOnce({
				...approved,
				packageSha256: "e".repeat(64),
			});
			await expect(
				runtime.execute(selected, {
					nativeSkill: { ...authority, skillEvidenceVersion: 1 },
				}),
			).rejects.toThrow();
			expect(calls).toEqual([]);
			const result = await runtime.execute(selected, {
				nativeSkill: { ...authority, skillEvidenceVersion: 1 },
			});
			expect(result.result).toEqual({ outcome: "accepted", status: "running" });
			await runtime.close();
			runtime = await open();
			const state = JSON.parse(
				await readFile(join(path, nativeSessionRef, "state.json"), "utf8"),
			);
			expect(state.turns.at(-1).paseoSkill).toEqual({
				schemaVersion: 1,
				provider,
				sourceCommit: approved.sourceRevision,
				packageDigest: approved.packageSha256,
				manifestDigest: approved.manifestSha256,
				load: "LOAD_UNPROVEN",
				reason: "NO_TRUSTED_LOAD_RECEIPT",
				...(!connection && { connection: "CONNECTION_NOT_CONFIGURED" }),
				acceptance: {
					nativeSessionId,
					requestId: "native-prompt-1",
					...(provider === "codex" ? { process } : {}),
				},
			});
			expect(await runtime.getStatus(nativeSessionRef, scope.executionId)).toBe(
				"completed",
			);
			expect(await runtime.lookupOperation(selected)).toEqual({
				state: "found",
				record: result,
			});
			const evidence = (
				await runtime.replayJournalEvents(nativeSessionRef, scope.executionId)
			).filter((event) => event.type === "skill.evidence");
			expect(evidence.map((event) => event.payload.fact)).toEqual([
				"bytes_verified",
				"native_accepted",
			]);
			for (const event of evidence) {
				expect(event.payload).toMatchObject({
					provider,
					sourceCommit: approved.sourceRevision,
					packageDigest: approved.packageSha256,
					manifestDigest: approved.manifestSha256,
					parametersDigest: chosen.parametersDigest,
				});
				expect(JSON.stringify(event)).not.toContain(nativeSessionId);
				expect(JSON.stringify(event)).not.toContain(approved.entryPath);
			}
			expect(
				await runtime.replayJournalEvents(
					nativeSessionRef,
					scope.executionId,
					evidence[0]?.cursor,
				),
			).toContainEqual(evidence[1]);
			expect(verify).toHaveBeenCalledTimes(2);
			await runtime.execute(selected);
			expect(calls).toEqual(["format=bullets"]);
			await runtime.close();
			const statePath = join(path, nativeSessionRef, "state.json");
			for (const flaw of [
				"missing acceptance",
				"wrong native request",
				"wrong attempt",
				"wrong package",
				"wrong key",
				"wrong operation",
			] as const) {
				const altered = structuredClone(state);
				const turn = altered.turns.at(-1);
				if (flaw === "missing acceptance") delete turn.paseoSkill.acceptance;
				if (flaw === "wrong native request")
					turn.paseoSkill.acceptance.requestId = "other-native-request";
				for (const event of turn.events) {
					if (event.type !== "skill.evidence") continue;
					if (flaw === "wrong attempt")
						event.payload.attemptRef = "other-attempt";
					if (flaw === "wrong package")
						event.payload.packageDigest = "e".repeat(64);
					if (flaw === "wrong key") event.adapterEventKey += ":foreign";
					if (flaw === "wrong operation")
						event.payload.operationRef = "other-operation";
				}
				await writeFile(statePath, JSON.stringify(altered));
				runtime = await open();
				expect(
					await runtime.getStatus(nativeSessionRef, scope.executionId),
				).toBe("completed");
				await expect(
					runtime.replayJournalEvents(nativeSessionRef, scope.executionId),
					flaw,
				).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
				await runtime.close();
			}
		} finally {
			verify.mockRestore();
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it.each(["claude", "pi", "opencode"] as const)(
	"recovers the original durable %s identity without replacing it or resubmitting the first turn",
	async (provider) => {
		const path = await mkdtemp(join(tmpdir(), "paseo-provider-session-"));
		const original = { provider, sessionId: "original-native" };
		let reported = original;
		const prompt = vi.fn(async () => ({ stopReason: "completed" }));
		const open = vi.fn(async (session: NativeSessionOptions) => {
			const binding = session.paseoProviderSession;
			if (!binding)
				throw new Error("missing durable provider identity binding");
			if (session.nativeId) expect(binding.expected).toEqual(original);
			await binding.bind(reported);
			return {
				nativeId: `paseo:${session.runtimeSessionRef}`,
				select: async () => {},
				prompt,
				close: async () => {},
				cancel: async () => {},
			};
		});
		const restore = () => driver(path, open, { paseoStdioCandidate: true });
		let runtime = await restore();
		try {
			const first = command([]);
			const result = await runtime.execute(first);
			await runtime.close();
			runtime = await restore();
			expect(
				await runtime.getStatus(result.nativeSessionRef, "execution-a"),
			).toBe("completed");
			expect(open).toHaveBeenCalledTimes(1);
			expect(prompt).toHaveBeenCalledTimes(1);

			const next = {
				...first,
				executionId: "execution-b",
				turnId: "turn-b",
				operationId: "operation-b",
			};
			reported = { provider, sessionId: "replacement-native" };
			await expect(runtime.execute(next)).rejects.toMatchObject({
				code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE",
			});
			expect(prompt).toHaveBeenCalledTimes(1);
			reported = original;
			await runtime.execute(next);
			expect(prompt).toHaveBeenCalledTimes(2);
		} finally {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("reads a discovery-only directory on the original handle before projecting callable commands", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-discovery-only-"));
	const discoverCommands = vi.fn(async () => ({
		nativeId: "paseo:original",
		commands: [
			{
				name: "compact",
				description: "Compact",
				argumentHint: "[instructions]",
				kind: "command",
			},
		],
	}));
	const open = () =>
		driver(
			path,
			async () => ({
				nativeId: "paseo:original",
				select: async () => {},
				prompt: async () => ({ stopReason: "completed" }),
				discoverCommands,
				cancel: async () => {},
				close: async () => {},
			}),
			{ paseoCommandDiscovery: true },
		);
	let runtime = await open();
	try {
		const turn = await runtime.execute(command([]));
		const authority = {
			principal: { kind: "user" as const, id: "user-a" },
			scope: {
				agentId: "agent-a",
				conversationId: "conversation-a",
				executionId: "execution-a",
				sessionGeneration: 1,
			},
		};
		const read = {
			nativeSessionRef: turn.nativeSessionRef,
			signal: new AbortController().signal,
			expiresAt: Date.now() + 30_000,
			assertCurrent: () => authority,
			revalidate: vi.fn(async () => authority),
		};
		const projection = await runtime.readNativeMetadataV1("commands", read);
		expect(projection).toMatchObject({ capabilities: [] });
		expect(discoverCommands).toHaveBeenCalledOnce();
		expect(read.revalidate).toHaveBeenCalledTimes(2);
		const directory = await runtime.readNativeMetadataV2?.("commands", read);
		expect(directory).toMatchObject({
			capabilities: [],
			discoveredCommands: [
				{
					name: "compact",
					description: "Compact",
					argumentHint: "[instructions]",
				},
			],
		});
		expect(directory?.discoveredCommands?.[0]).not.toHaveProperty("id");
		discoverCommands.mockRejectedValueOnce(new Error("unavailable"));
		await expect(
			runtime.readNativeMetadataV1("commands", read),
		).rejects.toThrow();
		await runtime.close();
		runtime = await open();
		await expect(
			runtime.readNativeMetadataV1("commands", read),
		).rejects.toMatchObject({
			code: "RUNTIME_NATIVE_METADATA_SESSION_NOT_LOADED",
		});
		await expect(
			runtime.readNativeMetadataV2?.("commands", read),
		).rejects.toMatchObject({
			code: "RUNTIME_NATIVE_METADATA_SESSION_NOT_LOADED",
		});
		expect(discoverCommands).toHaveBeenCalledTimes(3);
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("keeps terminal history readable but rejects a new Turn after configuration drift", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-config-drift-"));
	const openSession = referenceSession("original answer");
	let runtime = await driver(path, openSession);
	try {
		const first = await runtime.execute(command([]));
		await vi.waitFor(async () =>
			expect(
				await runtime.getStatus(first.nativeSessionRef, "execution-a"),
			).toBe("completed"),
		);
		const history = await runtime.replayEvents(
			first.nativeSessionRef,
			"execution-a",
		);
		await runtime.close();
		runtime = await driver(path, openSession, {
			configVersion: "configuration-b",
		});
		expect(
			await runtime.replayEvents(first.nativeSessionRef, "execution-a"),
		).toEqual(history);
		await expect(
			runtime.execute({
				...command([]),
				operationId: "next-operation",
				executionId: "next-execution",
				turnId: "next-turn",
				nativeSessionRef: first.nativeSessionRef,
			}),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(openSession).toHaveBeenCalledOnce();
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

async function reviewAfterAdmission(submitted: boolean) {
	const path = await mkdtemp(join(tmpdir(), "opencode-review-admission-"));
	const restoring = Promise.withResolvers<void>();
	const restored = Promise.withResolvers<void>();
	const send = vi.fn();
	const open = () =>
		driver(
			path,
			async (session) => ({
				nativeId: `paseo:${session.runtimeSessionRef}`,
				select: async () => {},
				discoverCommands: async () => ({
					nativeId: `paseo:${session.runtimeSessionRef}`,
					commands: [
						{
							kind: "command",
							name: "review",
							description: "review changes",
							argumentHint: "",
						},
					],
				}),
				prompt: async () => {
					if (session.openCodeReview) {
						restoring.resolve();
						await restored.promise;
						await session.openCodeReview.authority.revalidate();
						session.openCodeReview.onSubmit();
						send();
						throw new PaseoTransportError("thread_conflict");
					}
					return { stopReason: "stop" };
				},
				cancel: async () => {},
				close: async () => {},
			}),
			{ paseoCommandDiscovery: true, openCodeReviewVersion: "1.19.0" },
		);
	let runtime = await open();
	try {
		const { nativeSessionRef } = await runtime.execute(command([]));
		const executionId = "review-b";
		let current = true;
		const evidence = {
			principal: { kind: "user" as const, id: "user-a" },
			scope: {
				agentId: "agent-a",
				conversationId: "conversation-a",
				executionId,
				sessionGeneration: 1,
			},
		};
		const read = {
			nativeSessionRef,
			signal: new AbortController().signal,
			expiresAt: Date.now() + 60_000,
			assertCurrent: () => evidence,
			revalidate: async () => {
				if (!current) throw new Error("Expired original business grant");
				return evidence;
			},
		};
		const directory = await runtime.readNativeMetadataV2?.("commands", read);
		const row = directory?.capabilities.find((r) => r.name === "review");
		if (!row || !directory) throw new Error("Missing review capability");
		const request = runtime.createNativeCommandCommandV2({
			schemaVersion: 2,
			kind: "native-command",
			agentId: "agent-a",
			conversationId: "conversation-a",
			turnId: "turn-review",
			sessionGeneration: 1,
			nativeSessionRef,
			operationId: executionId,
			executionId,
			capabilityId: row.id,
			capabilityName: row.name,
			capabilitySourceVersion: row.source.version,
			directoryRevision: directory.revision,
			parameters: "",
			parametersDigest: createHash("sha256").update("").digest("hex"),
			effect: "state_changing",
			authorizationRecordId: "review-authorization",
			keyBinding: {
				purpose: "agent-default",
				subjectId: "agent-a",
				ciphertextRef: "key",
				version: 1,
			},
			selection: {
				schemaVersion: 1,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const first = runtime.execute(request, { nativeCommand: read });
		await restoring.promise;
		await vi.advanceTimersByTimeAsync(30_000);
		expect((await first).result.outcome).toBe("unknown");
		current = submitted;
		restored.resolve();
		vi.useRealTimers();
		await runtime.close();
		runtime = await open();
		if (submitted) {
			expect(await runtime.getStatus(nativeSessionRef, executionId)).toBe(
				"unknown",
			);
			expect(
				(await runtime.execute(request, { nativeCommand: read })).result
					.outcome,
			).toBe("unknown");
			expect(send).toHaveBeenCalledOnce();
			return;
		}
		const rejected = {
			outcome: "rejected",
			code: "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED",
			retryable: false,
		};
		expect(await runtime.lookupOperation(request)).toMatchObject({
			state: "found",
			record: { result: rejected },
		});
		expect(
			await runtime.execute(request, { nativeCommand: read }),
		).toMatchObject({ result: rejected });
		expect(send).not.toHaveBeenCalled();
	} finally {
		restored.resolve();
		vi.useRealTimers();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
}

it("recovers a review rejected before SDK send after the admission timer", () =>
	reviewAfterAdmission(false));

it("retains an unknown review after an SDK conflict following send", () =>
	reviewAfterAdmission(true));

async function compactInvocation(
	runtime: SessionRuntimeDriver,
	nativeSessionRef: string,
	modelOptionId: string,
	parameters = "",
) {
	const auth = {
		principal: { kind: "user" as const, id: "u" },
		scope: {
			agentId: "agent-a",
			conversationId: "conversation-a",
			executionId: "compact-b",
			sessionGeneration: 1,
		},
	};
	const read = {
		nativeSessionRef,
		signal: AbortSignal.timeout(10000),
		expiresAt: Date.now() + 10000,
		assertCurrent: () => auth,
		revalidate: async () => auth,
	};
	const directory = await runtime.readNativeMetadataV2?.("commands", read);
	const row = directory?.capabilities[0];
	if (!row || !directory) throw new Error("missing compact");
	const request = runtime.createNativeCommandCommandV2({
		schemaVersion: 2,
		kind: "native-command",
		operationId: "compact-b",
		executionId: "compact-b",
		agentId: "agent-a",
		conversationId: "conversation-a",
		sessionGeneration: 1,
		turnId: "compact-turn",
		nativeSessionRef,
		capabilityId: row.id,
		directoryRevision: directory.revision,
		capabilityName: row.name,
		capabilitySourceVersion: row.source.version,
		parameters,
		parametersDigest: createHash("sha256").update(parameters).digest("hex"),
		effect: "state_changing",
		authorizationRecordId: "auth",
		keyBinding: {
			purpose: "agent-default",
			subjectId: "agent-a",
			ciphertextRef: "key-ref",
			version: 1,
		},
		selection: {
			schemaVersion: 1,
			modelOptionId,
			reasoningLevel: "high",
		},
	});
	return { read, request };
}

it.each([
	["codex", "codex", "compact", "0.153.0", ""],
	["claude", "claude", "compact", "2.1.246", ""],
	["pi", "pi", "autocompact", "0.99.0", "off"],
	["opencode", "acp", "review", "1.19.6", ""],
] as const)(
	"passes the actual %s Driver directory identity to the SDK invocation",
	async (template, cursorPrefix, name, version, parameters) => {
		const path = await realpath(
			await mkdtemp(join(tmpdir(), "paseo-native-invocation-")),
		);
		const thread = randomUUID();
		const send = vi.fn(
			async (
				_id: string,
				_execution: string,
				_text: string,
				before: () => void,
			) => {
				before();
				throw new PaseoTransportError("acceptance_unknown");
			},
		);
		const runtime = await driver(
			path,
			async (session) => {
				const native = await openPaseoNativeSession({
					session,
					model: "configured/model",
					stdioCandidate: true,
					close: async () => {},
					hasConfirmedModelTurn: () => false,
					...(template === "codex" && {
						beginModelExecution: () => () => {},
						observeCodexCompaction: async () => ({
							binding: Promise.resolve(undefined),
							terminal: Promise.resolve(undefined),
							assertCurrent() {},
							close() {},
						}),
					}),
					...(template === "claude" && { compactProvider: "claude" }),
					...(template === "pi" && {
						beginModelFreeCommand: () => ({ assertNoAttempt() {}, end() {} }),
					}),
					transport: {
						ensureAgent: async () => {},
						refetchAgent: async () => true,
						commands: async () => [
							{
								name,
								description: "Native command",
								argumentHint: "",
								kind: "command",
							},
						],
						timeline: async () => ({
							agent: {
								provider: template,
								activeTurn: null,
								status: "idle",
								persistence: { provider: template, sessionId: thread },
							},
							epoch: "same-daemon",
							endCursor: { epoch: "same-daemon", seq: 4 },
							entries: [],
						}),
						subscribe: async () => async () => {},
						send,
					},
				} as never);
				return session.ordinaryTurn
					? {
							...native,
							async prompt() {
								if (template === "codex")
									await session.codexThread?.bind(thread);
								return { stopReason: "completed" };
							},
						}
					: native;
			},
			{
				cursorPrefix,
				paseoCommandDiscovery: true,
				paseoStdioCandidate: true,
				nativeCommandSourceVersion: version,
				...(template === "opencode" && { openCodeReviewVersion: version }),
			},
		);
		try {
			const { nativeSessionRef } = await runtime.execute(command([]));
			const { read, request } = await compactInvocation(
				runtime,
				nativeSessionRef,
				"primary",
				parameters,
			);
			expect(request.capabilityName).toBe(name);
			await runtime.execute(request, { nativeCommand: read }).catch(() => {});
			expect(send).toHaveBeenCalledExactlyOnceWith(
				nativeSessionRef,
				request.executionId,
				parameters ? `/${name} ${parameters}` : `/${name}`,
				expect.any(Function),
			);
		} finally {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it.each(["unknown", "cancelled", "terminal persistence failure"])(
	"keeps the original candidate Codex compaction binding across %s recovery",
	async (expected) => {
		const path = await mkdtemp(join(tmpdir(), "codex-candidate-compact-"));
		const proof = {
			process: randomUUID(),
			thread: randomUUID(),
			turn: randomUUID(),
			item: randomUUID(),
		};
		const finish = Promise.withResolvers<void>();
		const modelStarted = Promise.withResolvers<void>();
		const submit = vi.fn();
		const cancel = vi.fn(async () => {
			finish.resolve();
		});
		const persistence = DurableJsonFile.prototype as unknown as {
			persist(serialized: string): Promise<void>;
		};
		const persist = persistence.persist;
		let failedCommit = false;
		const write = vi.spyOn(persistence, "persist").mockImplementation(function (
			this: typeof persistence,
			serialized,
		) {
			if (
				expected === "terminal persistence failure" &&
				!failedCommit &&
				serialized.includes('"status":"cancelled"')
			) {
				failedCommit = true;
				return Promise.reject(new Error("fixture terminal commit failed"));
			}
			return persist.call(this, serialized);
		});
		const open = () =>
			driver(
				path,
				async (session) => {
					const nativeId = `paseo:${session.runtimeSessionRef}`;
					return {
						nativeId,
						codexCompactObserved: true,
						select: async () => {},
						prompt: async () => {
							if (session.executionId === "after-stop")
								expect(session.codexThread?.expected).toBe(proof.thread);
							await session.codexThread?.bind(proof.thread);
							return { stopReason: "stop" };
						},
						discoverCommands: async () => ({
							nativeId,
							commands: [
								{
									name: "compact",
									description: "Compact",
									argumentHint: "",
									kind: "command",
								},
							],
						}),
						compact: async (commandSession, _authority, onSubmit) => {
							const bind = commandSession.recordCodexCompaction;
							if (!bind) throw new Error("Missing compaction journal");
							onSubmit();
							submit();
							await expect(
								bind({ ...proof, thread: randomUUID() }),
							).rejects.toMatchObject({
								code: "RUNTIME_OPERATION_CONFLICT",
							});
							await bind(proof);
							await commandSession.admit();
							const model = {
								kind: "model" as const,
								operationRef: randomUUID(),
								attemptRef: randomUUID(),
								model: {
									configVersion: "test-v1",
									modelOptionId: "primary",
									modelId: "model-a",
								},
							};
							await commandSession.recordOperationFact?.({
								...model,
								phase: "intent",
							});
							await commandSession.recordOperationFact?.({
								...model,
								phase: "started",
								startedAt: new Date().toISOString(),
							});
							modelStarted.resolve();
							await finish.promise;
							if (expected !== "unknown") return { stopReason: "aborted" };
							await commandSession.markUnknown?.();
							throw new Error("Compaction proof channel disappeared");
						},
						cancel,
						close: async () => {},
					};
				},
				{
					cursorPrefix: "codex",
					paseoCommandDiscovery: true,
					paseoStdioCandidate: true,
					completionStatus: (reason) =>
						reason === "aborted" ? "cancelled" : "completed",
				},
			);
		let runtime = await open();
		try {
			const { nativeSessionRef } = await runtime.execute(command([]));
			await vi.waitFor(async () =>
				expect(await runtime.getStatus(nativeSessionRef, "execution-a")).toBe(
					"completed",
				),
			);
			const { read, request } = await compactInvocation(
				runtime,
				nativeSessionRef,
				"primary",
			);
			expect(
				(await runtime.execute(request, { nativeCommand: read })).result,
			).toEqual({ outcome: "accepted", status: "running" });
			await modelStarted.promise;
			const state = JSON.parse(
				await readFile(join(path, nativeSessionRef, "state.json"), "utf8"),
			);
			expect(state.turns).toContainEqual(
				expect.objectContaining({
					executionId: request.executionId,
					codexCompaction: proof,
				}),
			);
			const stop = {
				schemaVersion: 1 as const,
				kind: "stop" as const,
				operationId: "compact-stop",
				executionId: request.executionId,
				turnId: request.turnId,
				agentId: request.agentId,
				conversationId: request.conversationId,
				sessionGeneration: request.sessionGeneration,
				nativeSessionRef,
			};
			if (expected === "cancelled") {
				expect((await runtime.execute(stop)).result).toEqual({
					outcome: "accepted",
					status: "cancelled",
				});
			} else if (expected === "terminal persistence failure") {
				const result = await runtime.execute(stop).then(
					(value) => value.result,
					() => undefined,
				);
				expect(failedCommit).toBe(true);
				expect(result).not.toEqual({
					outcome: "accepted",
					status: "cancelled",
				});
			} else finish.resolve();
			await runtime.close();
			runtime = await open();
			expect(
				await runtime.getStatus(nativeSessionRef, request.executionId),
			).toBe(expected === "cancelled" ? "cancelled" : "unknown");
			const replay = await runtime.execute(request, { nativeCommand: read });
			if (expected === "cancelled") {
				expect(replay.result).toEqual({
					outcome: "accepted",
					status: "cancelled",
				});
				expect((await runtime.execute(stop)).result).toEqual({
					outcome: "accepted",
					status: "cancelled",
				});
				const events = await runtime.replayEvents(
					nativeSessionRef,
					request.executionId,
				);
				expect(
					events
						.filter((event) => event.type === "operation")
						.map((event) => event.payload.phase),
				).toEqual(["intent", "started", "unknown"]);
				expect(events.at(-1)).toMatchObject({
					type: "completed",
					payload: { status: "cancelled" },
				});
				expect(cancel).toHaveBeenCalledOnce();
				const next = await runtime.execute({
					...command([]),
					nativeSessionRef,
					operationId: "after-stop",
					executionId: "after-stop",
					turnId: "after-stop",
				});
				expect(next.nativeSessionRef).toBe(nativeSessionRef);
				await vi.waitFor(async () =>
					expect(await runtime.getStatus(nativeSessionRef, "after-stop")).toBe(
						"completed",
					),
				);
			} else if (expected === "terminal persistence failure") {
				expect(replay.result).not.toEqual({
					outcome: "accepted",
					status: "cancelled",
				});
				expect((await runtime.execute(stop)).result.outcome).toBe("unknown");
				expect(cancel).toHaveBeenCalledOnce();
			} else expect(replay.result.outcome).toBe("unknown");
			expect(submit).toHaveBeenCalledOnce();
		} finally {
			finish.resolve();
			write.mockRestore();
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("admits the renewed Claude model request only after its compact is submitted", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-sdk-compact-"));
	const modelRequest = vi.fn();
	const runtime = await driver(
		path,
		async (opened) => {
			const nativeId = `paseo:${opened.runtimeSessionRef}`;
			return {
				nativeId,
				select: async () => {},
				prompt: async () => ({ stopReason: "stop" }),
				discoverCommands: async () => ({
					nativeId,
					commands: [
						{
							name: "compact",
							kind: "command",
							argumentHint: "",
							description: "Compact",
						},
					],
				}),
				compact: async (commandSession, _authority, onSubmit) => {
					expect(opened.executionId).toBe(commandSession.executionId);
					await expect(opened.admit()).rejects.toThrow(
						"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
					);
					onSubmit();
					await opened.admit();
					modelRequest();
					return { stopReason: "stop" };
				},
				cancel: async () => {},
				close: async () => {},
			};
		},
		{ paseoCommandDiscovery: true, cursorPrefix: "claude" },
	);
	try {
		const { nativeSessionRef } = await runtime.execute(command([]));
		const { read, request } = await compactInvocation(
			runtime,
			nativeSessionRef,
			"primary",
		);
		const execution = await runtime.execute(request, { nativeCommand: read });
		expect(execution.result.outcome).toBe("accepted");
		await vi.waitFor(async () =>
			expect(
				await runtime.getStatus(nativeSessionRef, request.executionId),
			).toBe("completed"),
		);
		expect(modelRequest).toHaveBeenCalledOnce();
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("restores the original Codex thread after busy and failed compact selection attempts", async () => {
	const path = await mkdtemp(join(tmpdir(), "codex-sdk-compact-"));
	const finish = Promise.withResolvers<void>();
	const opened: NativeSessionOptions[] = [];
	let rejectBusy = true;
	let failSelection = true;
	const thread = randomUUID();
	const compact = vi.fn(
		async (session: NativeSessionOptions, _authority, onSubmit) => {
			onSubmit();
			await session.admit();
			await finish.promise;
			return { stopReason: "stop" };
		},
	);
	const open = () =>
		driver(
			path,
			async (session) => {
				opened.push(session);
				let stored = !session.executionId;
				if (session.selection.modelOptionId === "secondary") {
					await expect(session.admit()).rejects.toThrow(
						"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
					);
				}
				if (session.selection.modelOptionId === "secondary" && failSelection) {
					failSelection = false;
					throw new Error("selection unavailable");
				}
				return {
					assertModelIdle: () => {
						if (rejectBusy) {
							rejectBusy = false;
							throw new Error("model still active");
						}
					},
					nativeId: `paseo:${session.runtimeSessionRef}`,
					select: async () => {},
					prompt: async () => {
						await session.codexThread?.bind(thread);
						return { stopReason: "stop" };
					},
					discoverCommands: async ({ resumeForInvocation }) => {
						if (stored && !resumeForInvocation)
							throw new Error("cold directory");
						stored = false;
						return {
							nativeId: `paseo:${session.runtimeSessionRef}`,
							commands: [
								{
									name: "compact",
									kind: "command",
									argumentHint: "",
									description: "Compact",
								},
							],
						};
					},
					compact,
					cancel: async () => {
						finish.resolve();
					},
					close: async () => {},
				};
			},
			{
				paseoCommandDiscovery: true,
				cursorPrefix: "codex",
				modelOptions: [
					{
						modelOptionId: "primary",
						nativeModelId: "model-a",
						reasoningLevels: ["high"],
					},
					{
						modelOptionId: "secondary",
						nativeModelId: "model-b",
						reasoningLevels: ["high"],
					},
				],
			},
		);
	let runtime = await open();
	try {
		const original = await runtime.execute(command([]));
		const { read, request } = await compactInvocation(
			runtime,
			original.nativeSessionRef,
			"secondary",
		);
		await expect(
			runtime.execute(request, {
				nativeCommand: { ...read, resumeForInvocation: true },
			}),
		).rejects.toThrow();
		expect(opened).toHaveLength(1);
		await expect(
			runtime.execute(request, {
				nativeCommand: { ...read, resumeForInvocation: true },
			}),
		).rejects.toThrow();
		expect(opened).toHaveLength(3);
		expect(opened[2]).toMatchObject({
			nativeId: `paseo:${original.nativeSessionRef}`,
			selection: opened[0]?.selection,
			codexThread: { expected: thread },
		});
		expect(opened[2]?.executionId).toBeUndefined();
		await expect(
			runtime.readNativeMetadataV2?.("commands", read),
		).rejects.toThrow("cold directory");
		expect(compact).not.toHaveBeenCalled();
		const accepted = await runtime.execute(request, {
			nativeCommand: { ...read, resumeForInvocation: true },
		});
		expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
		expect(opened).toHaveLength(4);
		expect(opened[3]).toMatchObject({
			runtimeSessionRef: original.nativeSessionRef,
			nativeId: `paseo:${original.nativeSessionRef}`,
			selection: request.selection,
			codexThread: { expected: thread },
		});
		expect(await runtime.lookupOperation(request)).toMatchObject({
			state: "found",
			record: { result: { status: "running" } },
		});
		finish.resolve();
		await vi.waitFor(async () =>
			expect(
				await runtime.getStatus(original.nativeSessionRef, "compact-b"),
			).toBe("completed"),
		);
		await runtime.close();
		runtime = await open();
		expect(
			await runtime.execute(request, {
				nativeCommand: { ...read, resumeForInvocation: true },
			}),
		).toMatchObject({ result: { status: "completed" } });
		expect(compact).toHaveBeenCalledOnce();
	} finally {
		finish.resolve();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each([
	"codex",
	"codex-after-scoped-skill",
	"codex-missing-terminal",
	"claude-expired",
	"claude-sent",
	"claude-before-driver",
] as const)(
	"keeps the original SDK compact receipt across reopen (%s)",
	async (scenario) => {
		const path = await mkdtemp(join(tmpdir(), "codex-sdk-compact-"));
		const finish = Promise.withResolvers<void>();
		const opened: NativeSessionOptions[] = [];
		const startedAt = Date.now();
		let now = startedAt;
		const send = vi.fn();
		const compact = vi.fn(
			async (session: NativeSessionOptions, authority, onSubmit) => {
				authority.assertCurrent();
				onSubmit();
				send();
				if (scenario === "claude-sent") {
					now += 31_000;
					authority.assertCurrent();
				}
				await session.admit();
				await finish.promise;
				if (scenario === "codex-missing-terminal")
					throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
				return { stopReason: "stop" };
			},
		);
		const open = () =>
			driver(
				path,
				async (session) => {
					opened.push(session);
					if (
						session.executionId === "compact-b" &&
						scenario === "claude-expired"
					)
						now += 31_000;
					return {
						nativeId: `paseo:${session.runtimeSessionRef}`,
						select: async () => {},
						prompt: async () => ({ stopReason: "stop" }),
						discoverCommands: async () => ({
							nativeId: `paseo:${session.runtimeSessionRef}`,
							commands: [
								{
									name: "compact",
									kind: "command",
									argumentHint: "",
									description: "Compact",
								},
							],
						}),
						compact,
						...(scenario === "codex-after-scoped-skill" &&
							opened.length === 1 && { compactRequiresReopen: true as const }),
						cancel: async () => {
							finish.resolve();
						},
						close: async () => {},
					};
				},
				{
					paseoCommandDiscovery: true,
					cursorPrefix: scenario.startsWith("codex") ? "codex" : "claude",
					modelOptions: [
						{
							modelOptionId: "primary",
							nativeModelId: "model-a",
							reasoningLevels: ["high"],
						},
						{
							modelOptionId: "secondary",
							nativeModelId: "model-b",
							reasoningLevels: ["high"],
						},
					],
				},
			);
		let runtime = await open();
		try {
			const original = await runtime.execute(command([]));
			const auth = {
				principal: { kind: "user" as const, id: "u" },
				scope: {
					agentId: "agent-a",
					conversationId: "conversation-a",
					executionId: "compact-b",
					sessionGeneration: 1,
				},
			};
			const read = {
				nativeSessionRef: original.nativeSessionRef,
				signal: AbortSignal.timeout(10000),
				expiresAt: startedAt + 30_000,
				assertCurrent() {
					if (now >= this.expiresAt)
						throw new RuntimeHostError(
							"RUNTIME_GRANT_INVALID",
							"Execution authorization expired",
							403,
							false,
							undefined,
							"operation-business-expired",
						);
					return auth;
				},
				revalidate: async () => auth,
			};
			const directory = await runtime.readNativeMetadataV2?.("commands", read);
			const row = directory?.capabilities[0];
			if (!row || !directory) throw new Error("missing compact");
			const request = runtime.createNativeCommandCommandV2({
				schemaVersion: 2,
				kind: "native-command",
				operationId: "compact-b",
				executionId: "compact-b",
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				turnId: "compact-turn",
				nativeSessionRef: original.nativeSessionRef,
				capabilityId: row.id,
				directoryRevision: directory.revision,
				capabilityName: row.name,
				capabilitySourceVersion: row.source.version,
				parameters: "",
				parametersDigest: createHash("sha256").update("").digest("hex"),
				effect: "state_changing",
				authorizationRecordId: "auth",
				keyBinding: {
					purpose: "agent-default",
					subjectId: "agent-a",
					ciphertextRef: "key-ref",
					version: 1,
				},
				selection: {
					schemaVersion: 1,
					modelOptionId:
						scenario === "codex-after-scoped-skill" ? "primary" : "secondary",
					reasoningLevel: "high",
				},
			});
			if (scenario === "claude-before-driver") {
				const expected = {
					outcome: "rejected",
					reason: "authorization_expired",
				};
				expect(await runtime.recordExpiredNativeCommand(request)).toMatchObject(
					{ result: expected },
				);
				expect(
					await runtime.recordExpiredNativeCommand(request),
				).toBeUndefined();
				await runtime.close();
				runtime = await open();
				expect(await runtime.lookupOperation(request)).toMatchObject({
					state: "found",
					record: { result: expected },
				});
				expect(
					await runtime.execute(request, { nativeCommand: read }),
				).toMatchObject({ result: expected });
				expect(send).not.toHaveBeenCalled();
				return;
			}
			const accepted = await runtime.execute(request, { nativeCommand: read });
			expect(await runtime.recordExpiredNativeCommand(request)).toBeUndefined();
			if (!scenario.startsWith("codex")) {
				const expected =
					scenario === "claude-expired"
						? {
								outcome: "rejected",
								code: "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED",
								reason: "authorization_expired",
								retryable: false,
							}
						: { outcome: "unknown", code: "RUNTIME_ACCEPTANCE_UNKNOWN" };
				expect(accepted.result).toMatchObject(expected);
				await runtime.close();
				runtime = await open();
				expect(await runtime.lookupOperation(request)).toMatchObject({
					state: "found",
					record: { result: expected },
				});
				expect(
					(await runtime.execute(request, { nativeCommand: read })).result,
				).toMatchObject(expected);
				expect(send).toHaveBeenCalledTimes(
					scenario === "claude-expired" ? 0 : 1,
				);
				return;
			}
			expect(accepted.result).toEqual({
				outcome: "accepted",
				status: "running",
			});
			expect(opened).toHaveLength(2);
			expect(opened[1]).toMatchObject({
				runtimeSessionRef: original.nativeSessionRef,
				nativeId: `paseo:${original.nativeSessionRef}`,
				selection: request.selection,
			});
			expect(await runtime.lookupOperation(request)).toMatchObject({
				state: "found",
				record: { result: { status: "running" } },
			});
			finish.resolve();
			if (scenario === "codex-missing-terminal") {
				await runtime.close();
				runtime = await open();
				const refused = {
					outcome: "unknown",
					code: "RUNTIME_ACCEPTANCE_UNKNOWN",
				};
				expect(await runtime.lookupOperation(request)).toMatchObject({
					state: "found",
					record: { result: refused },
				});
				expect(
					await runtime.execute(request, { nativeCommand: read }),
				).toMatchObject({ result: refused });
				expect(send).toHaveBeenCalledOnce();
				return;
			}
			await vi.waitFor(async () =>
				expect(
					await runtime.getStatus(original.nativeSessionRef, "compact-b"),
				).toBe("completed"),
			);
			const settled = await runtime.lookupOperation(request);
			expect(settled).toMatchObject({
				state: "found",
				record: {
					schemaVersion: 2,
					kind: "native-command",
					nativeSessionRef: original.nativeSessionRef,
					operationId: request.operationId,
					result: { outcome: "accepted", status: "completed" },
				},
			});
			await runtime.close();
			runtime = await open();
			expect(await runtime.lookupOperation(request)).toEqual(settled);
			expect(
				await runtime.getStatus(original.nativeSessionRef, request.executionId),
			).toBe("completed");
			expect(
				await runtime.execute(request, { nativeCommand: read }),
			).toMatchObject({ result: { status: "completed" } });
			expect(compact).toHaveBeenCalledOnce();
		} finally {
			finish.resolve();
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("persists exactly one authorized Pi command and reads the same receipt after restart", async () => {
	const path = await mkdtemp(join(tmpdir(), "pi-sdk-command-"));
	const setAutoCompaction = vi.fn(async () => ({ stopReason: "stop" }));
	const open = () =>
		driver(
			path,
			async ({ runtimeSessionRef }) => ({
				nativeId: "paseo:" + runtimeSessionRef,
				select: async () => {},
				prompt: async () => ({ stopReason: "stop" }),
				discoverCommands: async () => ({
					nativeId: "paseo:" + runtimeSessionRef,
					commands: [
						{
							name: "autocompact",
							kind: "command",
							argumentHint: "[on|off|toggle]",
							description: "automatic compaction",
						},
					],
				}),
				setAutoCompaction,
				cancel: async () => {},
				close: async () => {},
			}),
			{ paseoCommandDiscovery: true },
		);
	let runtime = await open();
	try {
		const turn = await runtime.execute(command([]));
		const auth = {
			principal: { kind: "user" as const, id: "u" },
			scope: {
				agentId: "agent-a",
				conversationId: "conversation-a",
				executionId: "pi-control",
				sessionGeneration: 1,
			},
		};
		const read = {
			nativeSessionRef: turn.nativeSessionRef,
			signal: AbortSignal.timeout(10000),
			expiresAt: Date.now() + 10000,
			assertCurrent: () => auth,
			revalidate: async () => auth,
		};
		const directory = await runtime.readNativeMetadataV2!("commands", read);
		const row = directory.capabilities[0]!;
		const request = runtime.createNativeCommandCommandV2({
			schemaVersion: 2,
			kind: "native-command",
			operationId: "pi-control",
			executionId: "pi-control",
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			turnId: "ctl-turn",
			nativeSessionRef: turn.nativeSessionRef,
			capabilityId: row.id,
			directoryRevision: directory.revision,
			capabilityName: row.name,
			capabilitySourceVersion: row.source.version,
			parameters: "off",
			parametersDigest: createHash("sha256").update("off").digest("hex"),
			effect: "state_changing",
			authorizationRecordId: "auth",
			keyBinding: {
				purpose: "agent-default",
				subjectId: "agent-a",
				ciphertextRef: "key-ref",
				version: 1,
			},
			selection: {
				schemaVersion: 1,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		});
		await expect(runtime.execute(request)).rejects.toThrow();
		expect(setAutoCompaction).not.toHaveBeenCalled();
		setAutoCompaction.mockRejectedValueOnce(
			new Error("original timeline unavailable"),
		);
		await expect(
			runtime.execute(request, { nativeCommand: read }),
		).rejects.toThrow("original timeline unavailable");
		expect(await runtime.lookupOperation(request)).toMatchObject({
			state: "missing",
		});
		const receipt = await runtime.execute(request, { nativeCommand: read });
		expect(receipt.result).toEqual({
			outcome: "accepted",
			status: "completed",
		});
		await runtime.close();
		// Simulate a process exit after terminal persistence and before the operation receipt.
		const statePath = join(path, turn.nativeSessionRef, "state.json");
		const state = JSON.parse(await readFile(statePath, "utf8"));
		delete state.operations.find(
			(op: { record?: { operationId: string } }) =>
				op.record?.operationId === request.operationId,
		).record;
		await writeFile(statePath, JSON.stringify(state));
		runtime = await open();
		expect(await runtime.lookupOperation(request)).toMatchObject({
			state: "found",
			record: receipt,
		});
		expect(await runtime.execute(request, { nativeCommand: read })).toEqual(
			receipt,
		);
		expect(setAutoCompaction).toHaveBeenCalledTimes(2);
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("executes a bound native command once and rejects directory drift", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-native-command-"));
	const executeNativeCommand = vi.fn(async () => ({ stopReason: "completed" }));
	const runtime = await driver(path, async () => ({
		nativeId: "native-a",
		select: async () => {},
		prompt: async () => ({ stopReason: "completed" }),
		discoverCommands: async () => ({
			nativeId: "native-a",
			commands: [{ name: "compact", description: "Compact", source: "acp" }],
			readAt: Date.now(),
		}),
		executeNativeCommand,
		cancel: async () => {},
		close: async () => {},
	}));
	try {
		const turn = await runtime.execute(command([]));
		const binding: RuntimeNativeMetadataReadContextV1 = {
			nativeSessionRef: turn.nativeSessionRef,
			signal: new AbortController().signal,
			expiresAt: Date.now() + 30_000,
			assertCurrent: () => ({
				principal: { kind: "user", id: "user-a" },
				scope: {
					agentId: "agent-a",
					conversationId: "conversation-a",
					executionId: "metadata-a",
					sessionGeneration: 1,
				},
			}),
			revalidate: async () => ({
				principal: { kind: "user", id: "user-a" },
				scope: {
					agentId: "agent-a",
					conversationId: "conversation-a",
					executionId: "metadata-a",
					sessionGeneration: 1,
				},
			}),
		};
		const projection = await runtime.readNativeMetadataV1("commands", binding);
		expect(projection.selector).toBe("commands");
		if (projection.selector !== "commands") throw new Error("wrong selector");
		const capability = projection.capabilities[0];
		if (!capability) throw new Error("missing compact command");
		const native = {
			schemaVersion: 1 as const,
			kind: "native-command" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "native-execution-a",
			turnId: "native-turn-a",
			operationId: "native-execution-a",
			nativeSessionRef: turn.nativeSessionRef,
			capabilityId: capability.id,
			directoryRevision: projection.revision,
			capabilityName: capability.name,
			capabilitySourceVersion: capability.source.version,
			parameters: "",
			parametersDigest: createHash("sha256").update("").digest("hex"),
		} satisfies RuntimeNativeCommandCommandV1;
		expect(runtime.createNativeCommandCommand(native)).toEqual(native);
		const accepted = await runtime.execute(native);
		expect(accepted.result).toEqual({
			outcome: "accepted",
			status: "completed",
		});
		expect(executeNativeCommand).toHaveBeenCalledOnce();
		expect(await runtime.execute(native)).toEqual(accepted);
		expect(executeNativeCommand).toHaveBeenCalledOnce();
		const stale = {
			...native,
			executionId: "native-execution-stale",
			turnId: "native-turn-stale",
			operationId: "native-execution-stale",
			directoryRevision: "f".repeat(64),
		};
		await expect(runtime.execute(stale)).rejects.toMatchObject({
			code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
		});
		expect(executeNativeCommand).toHaveBeenCalledOnce();
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("rejects attachments before opening a Session the Driver does not declare support for", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-attachment-declared-"));
	const { port, readInput, revalidate } = fileBridge();
	const openSession = vi.fn(async () => ({
		nativeId: "native-a",
		select: async () => {},
		prompt: async () => ({ stopReason: "completed" }),
		cancel: async () => {},
		close: async () => {},
	}));
	const runtime = await driver(path, openSession, {
		supportsAttachments: false,
	});
	try {
		await expect(
			runtime.execute(command(["file-1"]), { fileBridge: port }),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(openSession).not.toHaveBeenCalled();
		expect(readInput).not.toHaveBeenCalled();
		expect(revalidate).not.toHaveBeenCalled();
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("rejects attachments before any bridge read or Session side effect when the peer did not negotiate image input", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-attachment-gate-"));
	const { port, readInput, revalidate } = fileBridge();
	const openSession = vi.fn(async () => ({
		nativeId: "native-a",
		select: async () => {},
		prompt: async () => ({ stopReason: "completed" }),
		cancel: async () => {},
		close: async () => {},
	}));
	const runtime = await driver(path, openSession, {
		attachmentsNegotiated: () => false,
	});
	try {
		await expect(
			runtime.execute(command(["file-1"]), { fileBridge: port }),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(readInput).not.toHaveBeenCalled();
		expect(revalidate).not.toHaveBeenCalled();
		expect(openSession).not.toHaveBeenCalled();
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("rejects attachments before model selection when the opened Session refuses image input", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-attachment-refused-"));
	const { port, readInput, revalidate } = fileBridge();
	const select = vi.fn(async () => {});
	const close = vi.fn(async () => {});
	const prompt = vi.fn(async () => ({ stopReason: "completed" }));
	const runtime = await driver(path, async () => ({
		nativeId: "native-a",
		supportsImagePrompt: false,
		select,
		prompt,
		cancel: async () => {},
		close,
	}));
	try {
		await expect(
			runtime.execute(command(["file-1"]), { fileBridge: port }),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(readInput).toHaveBeenCalledWith("file-1");
		expect(revalidate).toHaveBeenCalledTimes(1);
		expect(select).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("reads and revalidates bridge bytes for a native session that supports image input", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-attachment-support-"));
	const { port, readInput, revalidate } = fileBridge();
	const select = vi.fn(async () => {});
	const prompt = vi.fn(async () => ({ stopReason: "completed" }));
	const runtime = await driver(path, async () => ({
		nativeId: "native-a",
		supportsImagePrompt: true,
		select,
		prompt,
		cancel: async () => {},
		close: async () => {},
	}));
	try {
		const record = await runtime.execute(command(["file-1"]), {
			fileBridge: port,
		});
		expect(record.result).toMatchObject({ outcome: "accepted" });
		expect(readInput).toHaveBeenCalledWith("file-1");
		// After acquisition, before Turn admission, and at the native boundary.
		expect(revalidate).toHaveBeenCalledTimes(3);
		expect(select).toHaveBeenCalledWith("configured/model", "high");
		expect(prompt).toHaveBeenCalledWith([
			{ type: "text", text: "describe this image" },
			{
				type: "image",
				data: Buffer.from(imageBytes).toString("base64"),
				mimeType: "image/png",
			},
		]);
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each([
	{
		label: "after the bytes are acquired",
		revokeAt: 1,
		selected: false,
		opened: false,
	},
	{
		label: "before Turn admission",
		revokeAt: 2,
		selected: true,
		opened: true,
	},
	{
		label: "at the native boundary",
		revokeAt: 3,
		selected: true,
		opened: true,
	},
])(
	"keeps an attachment Turn undispatched when authority lapses $label",
	async ({ revokeAt, selected, opened }) => {
		const path = await mkdtemp(join(tmpdir(), "session-attachment-authority-"));
		const { port, readInput } = fileBridge((call) => {
			if (call === revokeAt)
				throw new RuntimeHostError(
					"RUNTIME_AUTHORIZATION_DENIED",
					"Runtime authorization was denied",
					403,
					false,
				);
		});
		const select = vi.fn(async () => {});
		const prompt = vi.fn(async () => ({ stopReason: "completed" }));
		const openSession = vi.fn(async () => ({
			nativeId: "native-a",
			supportsImagePrompt: true,
			select,
			prompt,
			cancel: async () => {},
			close: async () => {},
		}));
		const runtime = await driver(path, openSession);
		try {
			const execution = runtime.execute(command(["file-1"]), {
				fileBridge: port,
			});
			// A pre-dispatch authorization failure is definite: no prompt ran, so
			// the request must not be retained as a possibly accepted Turn. #3373:
			// the Driver declares it not submitted; the lapsed authority is the cause.
			await expect(execution).rejects.toMatchObject({
				code: "RUNTIME_TURN_NOT_SUBMITTED",
				driverFailureKind: "not_submitted",
				reason: "session_preparation_failed",
				cause: expect.objectContaining({
					code: "RUNTIME_AUTHORIZATION_DENIED",
				}),
			});
			expect(readInput).toHaveBeenCalledTimes(1);
			expect(openSession.mock.calls.length > 0).toBe(opened);
			expect(prompt).not.toHaveBeenCalled();
			expect(select.mock.calls.length > 0).toBe(selected);
			expect(await runtime.lookupOperation(command(["file-1"]))).toEqual({
				state: "missing",
			});
		} finally {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it.each(["open", "send"] as const)(
	"keeps an SDK permission conflict at %s out of the durable Turn",
	async (stage) => {
		const path = await mkdtemp(join(tmpdir(), "session-paseo-conflict-"));
		const conflict = new PaseoTransportError("permission_conflict");
		let denied = true;
		const prompt = vi.fn(async () => ({ stopReason: "completed" }));
		const runtime = await driver(path, async (session) => {
			if (!denied)
				return {
					nativeId: `paseo:${session.runtimeSessionRef}`,
					select: async () => {},
					prompt,
					cancel: async () => {},
					close: async () => {},
				};
			if (stage === "open") throw conflict;
			return openPaseoNativeSession({
				session,
				model: "configured/model",
				hasConfirmedModelTurn: () => false,
				close: async () => {},
				transport: {
					ensureAgent: vi.fn(),
					refetchAgent: async () => true,
					subscribe: async () => async () => {},
					send: async () => {
						throw conflict;
					},
					commands: vi.fn(),
					cancel: vi.fn(),
					timeline: vi.fn(),
				},
			});
		});
		try {
			const first = command([]);
			await expect(runtime.execute(first)).rejects.toMatchObject({
				code: "RUNTIME_TURN_NOT_SUBMITTED",
				reason: "session_preparation_failed",
				cause: conflict,
			});
			expect(await runtime.lookupOperation(first)).toEqual({
				state: "missing",
			});
			denied = false;
			const later = {
				...command([]),
				operationId: "operation-b",
				executionId: "execution-b",
				turnId: "turn-b",
			};
			expect((await runtime.execute(later)).result.outcome).toBe("accepted");
			expect(prompt).toHaveBeenCalledOnce();
		} finally {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("keeps text-only turns working without a file bridge", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-attachment-text-"));
	const prompt = vi.fn(async () => ({ stopReason: "completed" }));
	const runtime = await driver(path, async () => ({
		nativeId: "native-a",
		supportsImagePrompt: false,
		select: async () => {},
		prompt,
		cancel: async () => {},
		close: async () => {},
	}));
	try {
		const record = await runtime.execute(command([]));
		expect(record.result).toMatchObject({ outcome: "accepted" });
		expect(prompt).toHaveBeenCalledWith("describe this image");
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("resumes a bound Codex Session only after its workspace is available again", async () => {
	const path = await realpath(
		await mkdtemp(join(tmpdir(), "session-codex-workspace-")),
	);
	const workspaceRoot = join(path, "workspaces");
	const options = { workspaceRoot, cursorPrefix: "codex" };
	const openSession = vi.fn(async (session: NativeSessionOptions) => ({
		nativeId: `paseo:${session.runtimeSessionRef}`,
		select: async () => {},
		prompt: async () => {
			await session.admit();
			if (session.nativeId) {
				expect(await readFile(join(session.cwd, "result.txt"), "utf8")).toBe(
					"original",
				);
				expect(
					await readFile(
						join(
							session.cwd,
							".agent-infra",
							"attachments",
							sandboxAttachmentRefV1("original-file"),
							"screen.png",
						),
					),
				).toEqual(Buffer.from(imageBytes));
			} else {
				await writeFile(join(session.cwd, "result.txt"), "original");
			}
			return { stopReason: "completed" };
		},
		cancel: async () => {},
		close: async () => {},
	}));
	const journal = join(path, "journal");
	let runtime = await driver(journal, openSession, options);
	try {
		const first = command(["original-file"]);
		const { nativeSessionRef } = await runtime.execute(first, {
			fileBridge: fileBridge().port,
		});
		await vi.waitFor(async () =>
			expect(await runtime.getStatus(nativeSessionRef, first.executionId)).toBe(
				"completed",
			),
		);
		await runtime.close();
		const workspace = join(workspaceRoot, nativeSessionRef, "workspace");
		const retained = join(path, "retained");
		await rename(workspace, retained);
		runtime = await driver(journal, openSession, options);
		const bridge = fileBridge();
		const next = (attachments: string[]) => ({
			...command(attachments),
			nativeSessionRef,
			executionId: `next-execution-${attachments.length}`,
			operationId: `next-operation-${attachments.length}`,
			turnId: `next-turn-${attachments.length}`,
		});
		for (const attachments of [[], ["file-1"]]) {
			await expect(
				runtime.execute(next(attachments), { fileBridge: bridge.port }),
			).rejects.toMatchObject({
				code: "RUNTIME_TURN_NOT_SUBMITTED",
				reason: "session_preparation_failed",
			});
			await expect(lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
		}
		expect(bridge.readInput).not.toHaveBeenCalled();
		expect(openSession).toHaveBeenCalledTimes(1);
		await rename(retained, workspace);
		const retry = next(["file-1"]);
		expect(
			(await runtime.execute(retry, { fileBridge: bridge.port }))
				.nativeSessionRef,
		).toBe(nativeSessionRef);
		await vi.waitFor(async () =>
			expect(await runtime.getStatus(nativeSessionRef, retry.executionId)).toBe(
				"completed",
			),
		);
		expect(openSession.mock.calls[1]?.[0]).toMatchObject({
			cwd: workspace,
			nativeId: `paseo:${nativeSessionRef}`,
		});
		expect(bridge.readInput).toHaveBeenCalledOnce();
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("retains the original Codex model thread in the Host journal after restart", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-codex-thread-"));
	const thread = "5b5e2b4b-8d0b-49ee-8268-04ca1b93900a";
	const other = "8cfed730-5d88-438a-bd30-adda582acbdf";
	const seen: (string | undefined)[] = [];
	const openSession = async (opts: NativeSessionOptions) => ({
		nativeId: "paseo:" + opts.runtimeSessionRef,
		select: async () => {},
		prompt: async () => {
			const binding = opts.codexThread;
			if (!binding) throw new Error("missing binding");
			seen.push(binding.expected);
			await opts.admit();
			await binding.bind(thread);
			if (binding.expected) await expect(binding.bind(other)).rejects.toThrow();
			return { stopReason: "completed" };
		},
		cancel: async () => {},
		close: async () => {},
	});
	let runtime = await driver(path, openSession);
	try {
		const first = command([]);
		const { nativeSessionRef } = await runtime.execute(first);
		await vi.waitFor(async () =>
			expect(await runtime.getStatus(nativeSessionRef, first.executionId)).toBe(
				"completed",
			),
		);
		await runtime.close();
		runtime = await driver(path, openSession);
		const next = {
			...first,
			operationId: "next-op",
			turnId: "next-turn",
			executionId: "next-execution",
		};
		await runtime.execute(next);
		await vi.waitFor(async () =>
			expect(await runtime.getStatus(nativeSessionRef, next.executionId)).toBe(
				"completed",
			),
		);
		expect(seen).toEqual([undefined, thread]);
		expect(
			JSON.parse(
				await readFile(join(path, nativeSessionRef, "state.json"), "utf8"),
			).codexThreadId,
		).toBe(thread);
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each([
	{ terminalPhase: "completed", upstreamAvailable: true },
	{ terminalPhase: "completed", upstreamAvailable: false },
	{ terminalPhase: "unknown", upstreamAvailable: false },
	{ terminalPhase: "started", upstreamAvailable: true },
	{ terminalPhase: "started", upstreamAvailable: false },
	{ terminalPhase: "unrecorded", upstreamAvailable: true },
	{ terminalPhase: "unrecorded", upstreamAvailable: false },
] as const)(
	"keeps the original thread and Shell facts after restart ($terminalPhase, upstream available $upstreamAvailable)",
	async ({ terminalPhase, upstreamAvailable }) => {
		const path = await mkdtemp(join(tmpdir(), "paseo-shell-fact-"));
		const copy = await mkdtemp(join(tmpdir(), "paseo-shell-recovery-"));
		const thread = randomUUID();
		const callId = createHash("sha256")
			.update("synthetic-native-call")
			.digest("hex");
		const recorded = Promise.withResolvers<void>();
		const stop = Promise.withResolvers<void>();
		const original = await driver(path, async (session) => ({
			nativeId: `paseo:${session.runtimeSessionRef}`,
			select: async () => {},
			prompt: async () => {
				await session.admit();
				await session.codexThread?.bind(thread);
				if (terminalPhase !== "unrecorded")
					await session.recordSandboxTool?.(callId, terminalPhase);
				recorded.resolve();
				await stop.promise;
				return { stopReason: "stop" };
			},
			close: async () => {},
			cancel: async () => {},
		}));
		try {
			const first = command([]);
			const { nativeSessionRef } = await original.execute(first);
			await recorded.promise;
			await cp(path, copy, { recursive: true });
			const send = vi.fn();
			let available = upstreamAvailable;
			const openRecovery = vi.fn(async (session: NativeSessionOptions) => {
				expect(session.codexThread?.expected).toBe(thread);
				if (!available) throw new Error("Paseo agent unavailable");
				return openPaseoNativeSession({
					session,
					model: "configured/model",
					close: async () => {},
					hasConfirmedModelTurn: () => false,
					transport: {
						refetchAgent: async () => true,
						send,
						timeline: async () => ({
							agent: {
								provider: "codex",
								persistence: { provider: "codex", sessionId: thread },
							},
							epoch: "original-epoch",
							entries: [
								{
									turnId: "native-turn",
									item: {
										type: "user_message",
										clientMessageId: first.executionId,
									},
								},
								{
									turnId: "other-turn",
									item: {
										type: "tool_call",
										name: "shell",
										callId: "synthetic-native-call",
										status: "failed",
										detail: { type: "shell", exitCode: 1 },
									},
								},
								{
									turnId: "native-turn",
									item: {
										type: "tool_call",
										name: "shell",
										callId: "synthetic-native-call",
										status: "completed",
										detail: { type: "shell", exitCode: 0 },
									},
								},
							],
						}),
					},
				} as unknown as Parameters<typeof openPaseoNativeSession>[0]);
			});
			const recovered = await driver(copy, openRecovery);
			try {
				expect(
					await recovered.getStatus(nativeSessionRef, first.executionId),
				).toBe("unknown");
				expect(openRecovery).toHaveBeenCalledOnce();
				expect(await recovered.lookupOperation(first)).toMatchObject({
					state: "found",
					record: { nativeSessionRef },
				});
				const facts = (
					await recovered.replayEvents(nativeSessionRef, first.executionId)
				)
					.filter((event) => event.type === "operation")
					.map((event) => event.payload);
				expect(facts.map((f) => f.phase)).toEqual(
					terminalPhase === "unrecorded"
						? upstreamAvailable
							? ["started", "completed"]
							: []
						: terminalPhase === "started"
							? upstreamAvailable
								? ["started", "unknown", "completed"]
								: ["started", "unknown"]
							: ["started", terminalPhase],
				);
				if (!upstreamAvailable && terminalPhase === "unrecorded") {
					available = true;
					const clock = vi
						.spyOn(Date, "now")
						.mockReturnValue(Date.now() + 60_000);
					try {
						await Promise.all([
							recovered.lookupOperation(first),
							recovered.lookupOperation(first),
						]);
						const late = await recovered.replayEvents(
							nativeSessionRef,
							first.executionId,
						);
						expect(
							late
								.filter((e) => e.type === "operation")
								.map((e) => e.payload.phase),
						).toEqual(["started", "completed"]);
						expect(
							await recovered.getStatus(nativeSessionRef, first.executionId),
						).toBe("unknown");
						expect(openRecovery).toHaveBeenCalledTimes(2);
					} finally {
						clock.mockRestore();
					}
				}
				expect(send).not.toHaveBeenCalled();
				for (const fact of facts) {
					expect(fact).toMatchObject({
						kind: "tool",
						toolId: "shell",
						operationRef: callId,
						attemptRef: callId,
						executionBoundary: "sandbox-local",
					});
					expect(fact).not.toHaveProperty("startedAt");
					expect(fact).not.toHaveProperty("finishedAt");
					expect(fact).not.toHaveProperty("durationMs");
				}
			} finally {
				await recovered.close();
			}
		} finally {
			stop.resolve();
			await original.close();
			await rm(copy, { recursive: true, force: true });
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("reads an original Shell exit after its Paseo daemon exits while the Host is still running", async () => {
	const path = await mkdtemp(join(tmpdir(), "paseo-shell-reconnect-"));
	const thread = randomUUID();
	const call = createHash("sha256").update("synthetic-shell").digest("hex");
	const unknown = Promise.withResolvers<void>();
	const end = Promise.withResolvers<void>();
	const deadRead = vi.fn(async () => {
		throw new Error("closed transport");
	});
	const exitRead = vi.fn(async () => new Map([[call, "completed" as const]]));
	const recoveredClose = vi.fn(async () => {});
	const prompt = vi.fn(async (session: NativeSessionOptions) => {
		await session.admit();
		await session.codexThread!.bind(thread);
		await session.recordSandboxTool!(call, "unknown");
		await session.markUnknown!();
		unknown.resolve();
		await end.promise;
		return { stopReason: "unknown" };
	});
	const openSession = vi.fn(async (session: NativeSessionOptions) => {
		const recovery = session.executionId === undefined;
		if (recovery) {
			expect(session.codexThread?.expected).toBe(thread);
			await expect(session.admit()).rejects.toThrow();
		}
		return {
			nativeId: `paseo:${session.runtimeSessionRef}`,
			select: async () => {},
			prompt: () => prompt(session),
			cancel: async () => {},
			close: recovery ? recoveredClose : async () => {},
			transportClosed: () => !recovery,
			readShellExits: recovery ? exitRead : deadRead,
		};
	});
	const runtime = await driver(path, openSession);
	try {
		const first = command([]);
		const { nativeSessionRef } = await runtime.execute(first);
		await unknown.promise;
		const events = await runtime.replayEvents(
			nativeSessionRef,
			first.executionId,
		);
		expect(
			events.filter((e) => e.type === "operation").map((e) => e.payload.phase),
		).toEqual(["started", "unknown", "completed"]);
		expect(await runtime.getStatus(nativeSessionRef, first.executionId)).toBe(
			"unknown",
		);
		expect(deadRead).not.toHaveBeenCalled();
		expect(exitRead).toHaveBeenCalledExactlyOnceWith(first.executionId);
		expect(prompt).toHaveBeenCalledOnce();
		expect(recoveredClose).toHaveBeenCalledOnce();
	} finally {
		end.resolve();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each(["completed", "interrupted"] as const)(
	"reopens the original %s sandbox-local Read without resending the Turn",
	async (outcome) => {
		const path = await mkdtemp(join(tmpdir(), "session-local-read-"));
		const recorded = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const started = {
			kind: "tool",
			phase: "started",
			toolId: "Read",
			executionBoundary: "sandbox-local",
			operationRef: randomUUID(),
			attemptRef: randomUUID(),
			startedAt: "2026-01-01T00:00:00.000Z",
		} as const;
		const prompt = vi.fn(async (options: NativeSessionOptions) => {
			await options.admit();
			await options.recordOperationFact?.(started);
			if (outcome === "completed") {
				await options.recordOperationFact?.({
					...started,
					phase: "completed",
					finishedAt: "2026-01-01T00:00:01.000Z",
				});
			}
			recorded.resolve();
			await release.promise;
			return { stopReason: "completed" };
		});
		const openSession = async (options: NativeSessionOptions) => ({
			nativeId: "native-local-read",
			select: async () => {},
			prompt: () => prompt(options),
			cancel: async () => {},
			close: async () => {},
		});
		let runtime = await driver(path, openSession);
		try {
			const { nativeSessionRef } = await runtime.execute(command([]));
			await recorded.promise;
			const statePath = join(path, nativeSessionRef, "state.json");
			if (outcome === "completed") {
				release.resolve();
				await vi.waitFor(async () =>
					expect(await runtime.getStatus(nativeSessionRef, "execution-a")).toBe(
						"completed",
					),
				);
			}
			const durable = await readFile(statePath);
			const original = await runtime.replayEvents(
				nativeSessionRef,
				"execution-a",
			);
			release.resolve();
			await runtime.close();
			// Reopen the bytes committed at the selected cutoff, under the original Session.
			await writeFile(statePath, durable);
			runtime = await driver(path, openSession);
			const restored = await runtime.replayEvents(
				nativeSessionRef,
				"execution-a",
			);
			expect(restored.slice(0, original.length)).toEqual(original);
			if (outcome === "completed") {
				expect(restored).toEqual(original);
			} else {
				const operations = restored.filter(
					(event) => event.type === "operation",
				);
				expect(operations.map((event) => event.payload)).toEqual([
					started,
					{ ...started, phase: "unknown", failureCode: "recovery_unconfirmed" },
				]);
				expect(operations[1]?.occurredAt).not.toBe(started.startedAt);
				expect(await runtime.getStatus(nativeSessionRef, "execution-a")).toBe(
					"unknown",
				);
			}
			await runtime.close();
			runtime = await driver(path, openSession);
			expect(
				await runtime.replayEvents(nativeSessionRef, "execution-a"),
			).toEqual(restored);
			expect(prompt).toHaveBeenCalledOnce();
			// The same observation without the sandbox boundary still requires an earlier intent.
			const unbound = JSON.parse(durable.toString());
			for (const fact of unbound.turns[0].operationFacts)
				delete fact.executionBoundary;
			for (const event of unbound.turns[0].events)
				if (event.type === "operation") delete event.payload.executionBoundary;
			await runtime.close();
			await writeFile(statePath, JSON.stringify(unbound));
			runtime = await driver(path, openSession);
			await expect(
				runtime.replayEvents(nativeSessionRef, "execution-a"),
			).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		} finally {
			release.resolve();
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("replays committed operation facts with stable cursors across restart", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-fact-replay-"));
	let release = () => {};
	const openSession = vi.fn(async (options: NativeSessionOptions) => ({
		nativeId: "native-facts",
		select: async () => {},
		prompt: async () => {
			await options.admit();
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { stopReason: "completed" };
		},
		cancel: async () => {},
		close: async () => {},
	}));
	let runtime = await driver(path, openSession);
	try {
		const accepted = await runtime.execute(command([]));
		const input = {
			nativeSessionRef: accepted.nativeSessionRef,
			executionId: "execution-a",
		};
		const model = {
			kind: "model" as const,
			operationRef: "model-operation",
			attemptRef: "model-attempt",
			model: {
				configVersion: "configuration-a",
				modelOptionId: "primary",
				modelId: "fixture-model",
			},
		};
		const facts = [
			{ ...model, phase: "intent" as const },
			{
				...model,
				phase: "started" as const,
				startedAt: "2026-01-01T00:00:00.000Z",
			},
			{
				...model,
				phase: "completed" as const,
				startedAt: "2026-01-01T00:00:00.000Z",
				finishedAt: "2026-01-01T00:00:01.000Z",
				durationMs: 1000,
			},
		] as const;
		for (const fact of facts)
			await runtime.recordOperationFact({ ...input, fact });
		await runtime.recordOperationFact({ ...input, fact: facts[2] });
		const replay = await runtime.replayEvents(
			input.nativeSessionRef,
			input.executionId,
		);
		const operations = replay.filter((event) => event.type === "operation");
		expect(operations.map((event) => event.payload)).toEqual(facts);
		const firstOperation = operations[0];
		if (!firstOperation) throw new Error("missing operation event");
		expect(new Set(replay.map((event) => event.cursor)).size).toBe(
			replay.length,
		);
		expect(new Set(replay.map((event) => event.adapterEventKey)).size).toBe(
			replay.length,
		);
		const journal = JSON.parse(
			await readFile(join(path, input.nativeSessionRef, "state.json"), "utf8"),
		);
		expect(journal.turns[0].operationFacts).toEqual(facts);
		expect(journal.turns[0].events).toEqual(replay);
		release();
		await vi.waitFor(async () =>
			expect(
				await runtime.getStatus(input.nativeSessionRef, input.executionId),
			).toBe("completed"),
		);
		const completedReplay = await runtime.replayEvents(
			input.nativeSessionRef,
			input.executionId,
		);
		await runtime.close();
		runtime = await driver(path, openSession);
		expect(
			await runtime.replayEvents(input.nativeSessionRef, input.executionId),
		).toEqual(completedReplay);
		expect(
			await runtime.replayEvents(
				input.nativeSessionRef,
				input.executionId,
				firstOperation.cursor,
			),
		).toEqual(
			completedReplay.slice(
				completedReplay.findIndex(
					(event) => event.cursor === firstOperation.cursor,
				) + 1,
			),
		);
		await expect(
			runtime.recordOperationFact({ ...input, fact: facts[2] }),
		).rejects.toMatchObject({ code: "RUNTIME_OPERATION_CONFLICT" });
		expect(openSession).toHaveBeenCalledTimes(1);
		const secondCommand = {
			...command([]),
			nativeSessionRef: input.nativeSessionRef,
			executionId: "execution-b",
			turnId: "turn-b",
			operationId: "operation-b",
		};
		await runtime.execute(secondCommand);
		for (const fact of facts)
			await runtime.recordOperationFact({
				...input,
				executionId: secondCommand.executionId,
				fact,
			});
		release();
		await vi.waitFor(async () =>
			expect(
				await runtime.getStatus(
					input.nativeSessionRef,
					secondCommand.executionId,
				),
			).toBe("completed"),
		);
		const secondReplay = await runtime.replayEvents(
			input.nativeSessionRef,
			secondCommand.executionId,
		);
		await runtime.close();
		runtime = await driver(path, openSession);
		expect(
			await runtime.replayEvents(input.nativeSessionRef, input.executionId),
		).toEqual(completedReplay);
		expect(
			await runtime.replayEvents(
				input.nativeSessionRef,
				secondCommand.executionId,
			),
		).toEqual(secondReplay);
		const file = join(path, input.nativeSessionRef, "state.json");
		await runtime.close();
		const legacy = JSON.parse(await readFile(file, "utf8"));
		let sequence = 0;
		for (const turn of legacy.turns) {
			turn.events = turn.events.filter(
				(event: { type: string }) => event.type !== "operation",
			);
			for (const event of turn.events) event.cursor = `test-${++sequence}`;
		}
		legacy.sequence = sequence;
		await writeFile(file, `${JSON.stringify(legacy)}\n`);
		const legacyBytes = await readFile(file, "utf8");
		runtime = await driver(path, openSession);
		expect(
			(
				await runtime.replayEvents(input.nativeSessionRef, input.executionId)
			).every((event) => event.type !== "operation"),
		).toBe(true);
		expect(await readFile(file, "utf8")).toBe(legacyBytes);
		await runtime.close();
		// A previous unsealed Turn cannot precede an already accepted later Turn.
		legacy.turns[0].events.pop();
		legacy.turns[0].status = "running";
		delete legacy.turns[0].nativeStopReason;
		sequence = 0;
		for (const turn of legacy.turns)
			for (const event of turn.events) event.cursor = `test-${++sequence}`;
		legacy.sequence = sequence;
		await writeFile(file, `${JSON.stringify(legacy)}\n`);
		const invalidBytes = await readFile(file, "utf8");
		runtime = await driver(path, openSession);
		await expect(
			runtime.replayEvents(input.nativeSessionRef, input.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(await readFile(file, "utf8")).toBe(invalidBytes);
	} finally {
		release();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("wakes a fact subscriber only after the same journal commit is acknowledged", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-fact-subscription-"));
	let releasePrompt = () => {};
	const runtime = await driver(path, async (options) => ({
		nativeId: "native-subscription",
		select: async () => {},
		prompt: async () => {
			await options.admit();
			await new Promise<void>((resolve) => {
				releasePrompt = resolve;
			});
			return { stopReason: "completed" };
		},
		cancel: async () => {},
		close: async () => {},
	}));
	const persistence = DurableJsonFile.prototype as unknown as {
		persist: (serialized: string) => Promise<void>;
	};
	const original = persistence.persist;
	let enterCommit = () => {};
	const commitEntered = new Promise<void>((resolve) => {
		enterCommit = resolve;
	});
	let releaseCommit = () => {};
	const commitGate = new Promise<void>((resolve) => {
		releaseCommit = resolve;
	});
	const controller = new AbortController();
	let persist: ReturnType<typeof vi.spyOn> | undefined;
	try {
		const accepted = await runtime.execute(command([]));
		const before = await runtime.replayEvents(
			accepted.nativeSessionRef,
			"execution-a",
		);
		const subscription = await runtime.subscribeEvents(
			accepted.nativeSessionRef,
			"execution-a",
			before.at(-1)?.cursor,
			controller.signal,
		);
		const iterator = subscription[Symbol.asyncIterator]();
		let visible = false;
		const next = iterator.next().then((value) => {
			visible = true;
			return value;
		});
		persist = vi
			.spyOn(persistence, "persist")
			.mockImplementation(async function (
				this: DurableJsonFile<unknown>,
				serialized,
			) {
				if (serialized.includes("model-pending-commit")) {
					enterCommit();
					await commitGate;
				}
				return original.call(this, serialized);
			});
		const write = runtime.recordOperationFact({
			nativeSessionRef: accepted.nativeSessionRef,
			executionId: "execution-a",
			fact: {
				kind: "model",
				operationRef: "model-pending-commit",
				attemptRef: "attempt",
				phase: "intent",
				model: {
					configVersion: "configuration-a",
					modelOptionId: "primary",
					modelId: "fixture",
				},
			},
		});
		await commitEntered;
		expect(
			await runtime.replayEvents(accepted.nativeSessionRef, "execution-a"),
		).toEqual(before);
		expect(visible).toBe(false);
		releaseCommit();
		await write;
		await vi.waitFor(() => expect(visible).toBe(true));
		expect((await next).value).toMatchObject({
			schemaVersion: 2,
			type: "operation",
			payload: { operationRef: "model-pending-commit" },
		});
		controller.abort();
		await iterator.return?.();
	} finally {
		controller.abort();
		releaseCommit();
		releasePrompt();
		persist?.mockRestore();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("does not expose a fact or consume a cursor when its durable commit fails", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-fact-persistence-"));
	let releasePrompt = () => {};
	const runtime = await driver(path, async (options) => ({
		nativeId: "native-persistence",
		select: async () => {},
		prompt: async () => {
			await options.admit();
			await new Promise<void>((resolve) => {
				releasePrompt = resolve;
			});
			return { stopReason: "completed" };
		},
		cancel: async () => {},
		close: async () => {},
	}));
	const persistence = DurableJsonFile.prototype as unknown as {
		persist: (serialized: string) => Promise<void>;
	};
	const original = persistence.persist;
	let persist: ReturnType<typeof vi.spyOn> | undefined;
	try {
		const accepted = await runtime.execute(command([]));
		const file = join(path, accepted.nativeSessionRef, "state.json");
		const before = await readFile(file, "utf8");
		persist = vi.spyOn(persistence, "persist").mockImplementation(function (
			this: DurableJsonFile<unknown>,
			serialized,
		) {
			if (serialized.includes("model-failed-commit"))
				return Promise.reject(new Error("synthetic commit failure"));
			return original.call(this, serialized);
		});
		await expect(
			runtime.recordOperationFact({
				nativeSessionRef: accepted.nativeSessionRef,
				executionId: "execution-a",
				fact: {
					kind: "model",
					operationRef: "model-failed-commit",
					attemptRef: "attempt",
					phase: "intent",
					model: {
						configVersion: "configuration-a",
						modelOptionId: "primary",
						modelId: "fixture",
					},
				},
			}),
		).rejects.toThrow("synthetic commit failure");
		expect(await readFile(file, "utf8")).toBe(before);
		await expect(
			runtime.replayEvents(accepted.nativeSessionRef, "execution-a"),
		).rejects.toThrow("requires recovery");
	} finally {
		releasePrompt();
		persist?.mockRestore();
		await runtime.close().catch(() => {});
		await rm(path, { recursive: true, force: true });
	}
});

it("durably acknowledges non-Codex operation facts with ordered phase transitions", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-operation-facts-"));
	let sessionOptions: NativeSessionOptions | undefined;
	let releasePrompt!: () => void;
	const runtime = await driver(path, async (options) => {
		sessionOptions = options;
		return {
			nativeId: "native-a",
			select: async () => {},
			prompt: async () => {
				await options.admit();
				await new Promise<void>((resolve) => {
					releasePrompt = resolve;
				});
				return { stopReason: "completed" };
			},
			cancel: async () => {},
			close: async () => {},
		};
	});
	const execution = runtime.execute(command([]));
	try {
		await vi.waitFor(() => expect(sessionOptions).toBeDefined());
		expect(sessionOptions?.recordOperationFact).toBeTypeOf("function");
		const record = await execution;
		const input = {
			nativeSessionRef: record.nativeSessionRef,
			executionId: "execution-a",
		};
		const requestIdentity = {
			rpcRequestId: 7,
			requestDigest: "a".repeat(64),
		};
		await sessionOptions?.recordOperationFact?.({
			kind: "tool",
			operationRef: "11111111-1111-4111-8111-111111111111",
			attemptRef: "22222222-2222-4222-8222-222222222222",
			phase: "intent",
			toolId: "filesystem.read",
			...requestIdentity,
		});
		await sessionOptions?.recordOperationFact?.({
			kind: "tool",
			operationRef: "11111111-1111-4111-8111-111111111111",
			attemptRef: "22222222-2222-4222-8222-222222222222",
			phase: "started",
			startedAt: new Date().toISOString(),
			toolId: "filesystem.read",
			...requestIdentity,
		});
		await runtime.recordOperationFact({
			...input,
			fact: {
				kind: "tool",
				operationRef: "33333333-3333-4333-8333-333333333333",
				attemptRef: "44444444-4444-4444-8444-444444444444",
				phase: "intent",
				toolId: "filesystem.write",
			},
		});
		await expect(
			runtime.recordOperationFact({
				...input,
				fact: {
					kind: "tool",
					operationRef: "33333333-3333-4333-8333-333333333333",
					attemptRef: "44444444-4444-4444-8444-444444444444",
					phase: "started",
					startedAt: new Date().toISOString(),
					toolId: "filesystem.write",
				},
			}),
		).resolves.toBeUndefined();
		let rejected = false;
		for (let index = 0; index < 200; index++) {
			const operationRef = `${String(index + 10).padStart(8, "0")}-1111-4111-8111-111111111111`;
			const attemptRef = `${String(index + 10).padStart(8, "0")}-2222-4222-8222-222222222222`;
			try {
				await runtime.recordOperationFact({
					...input,
					fact: {
						kind: "tool",
						operationRef,
						attemptRef,
						phase: "intent",
						toolId: "filesystem.read",
					},
				});
				await runtime.recordOperationFact({
					...input,
					fact: {
						kind: "tool",
						operationRef,
						attemptRef,
						phase: "started",
						startedAt: new Date().toISOString(),
						toolId: "filesystem.read",
					},
				});
			} catch (error) {
				expect(error).toMatchObject({ code: "RUNTIME_OPERATION_CONFLICT" });
				rejected = true;
				break;
			}
		}
		expect(rejected).toBe(true);
		releasePrompt();
		await runtime.close();
		const state = JSON.parse(
			await readFile(join(path, record.nativeSessionRef, "state.json"), "utf8"),
		) as {
			turns: {
				operationFacts?: {
					phase: string;
					rpcRequestId?: string | number;
					requestDigest?: string;
				}[];
			}[];
		};
		const facts = state.turns[0]?.operationFacts ?? [];
		expect(facts.length).toBeLessThanOrEqual(256);
		expect(facts.slice(0, 4).map((fact) => fact.phase)).toEqual([
			"intent",
			"started",
			"intent",
			"started",
		]);
		expect(facts.at(-1)?.phase).toBe("started");
		expect(
			facts.slice(0, 2).map((fact) => ({
				rpcRequestId: fact.rpcRequestId,
				requestDigest: fact.requestDigest,
			})),
		).toEqual([requestIdentity, requestIdentity]);
	} finally {
		releasePrompt?.();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("keeps a protected cancellation as an unknown Turn hold after a persistence retry", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-protected-unknown-"));
	let sessionOptions: NativeSessionOptions | undefined;
	let entered!: () => void;
	const enteredPrompt = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const releasePrompt = new Promise<void>((resolve) => {
		release = resolve;
	});
	const runtime = await driver(path, async (options) => {
		sessionOptions = options;
		return {
			nativeId: "native-protected",
			select: async () => {},
			prompt: async () => {
				entered();
				await releasePrompt;
				return { stopReason: "cancelled" };
			},
			cancel: async () => {},
			close: async () => {},
		};
	});
	const originalPersist = (
		DurableJsonFile.prototype as unknown as {
			persist: (serialized: string) => Promise<void>;
		}
	).persist;
	let failNextPersist = false;
	const persistFailure = vi
		.spyOn(
			DurableJsonFile.prototype as unknown as {
				persist: (serialized: string) => Promise<void>;
			},
			"persist",
		)
		.mockImplementation(function (this: DurableJsonFile<unknown>, serialized) {
			if (failNextPersist) {
				failNextPersist = false;
				return Promise.reject(new Error("synthetic persistence failure"));
			}
			return originalPersist.call(this, serialized);
		});
	const pending = runtime.execute(command([]));
	try {
		await vi.waitFor(() => expect(sessionOptions).toBeDefined());
		await enteredPrompt;
		await sessionOptions?.recordOperationFact?.({
			kind: "tool",
			operationRef: "11111111-1111-4111-8111-111111111111",
			attemptRef: "22222222-2222-4222-8222-222222222222",
			phase: "intent",
			toolId: "filesystem.read",
		});
		failNextPersist = true;
		await sessionOptions?.markUnknown?.();
		await expect(
			sessionOptions?.recordOperationFact?.({
				kind: "tool",
				operationRef: "33333333-3333-4333-8333-333333333333",
				attemptRef: "44444444-4444-4444-8444-444444444444",
				phase: "intent",
				toolId: "filesystem.write",
			}),
		).rejects.toMatchObject({ code: "RUNTIME_OPERATION_CONFLICT" });
		release();
		await pending;
		const state = JSON.parse(
			await readFile(join(path, "index.json"), "utf8"),
		) as { sessions: { ref: string }[] };
		const ref = state.sessions[0]?.ref;
		if (!ref) throw new Error("missing session ref");
		const persisted = JSON.parse(
			await readFile(join(path, ref, "state.json"), "utf8"),
		) as {
			turns: {
				status: string;
				events: { type: string }[];
				operationFacts?: { phase: string; failureCode?: string }[];
			}[];
		};
		expect(persisted.turns[0]?.status).toBe("unknown");
		expect(persisted.turns[0]?.operationFacts?.at(-1)).toMatchObject({
			phase: "unknown",
			failureCode: "recovery_unconfirmed",
		});
		expect(
			persisted.turns[0]?.events.some((event) => event.type === "completed"),
		).toBe(false);
	} finally {
		release();
		persistFailure.mockRestore();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("lets a protected unknown hold supersede a racing terminal status", async () => {
	const path = await mkdtemp(
		join(tmpdir(), "session-protected-terminal-race-"),
	);
	let sessionOptions: NativeSessionOptions | undefined;
	const runtime = await driver(path, async (options) => {
		sessionOptions = options;
		return {
			nativeId: "native-protected",
			select: async () => {},
			prompt: async () => ({ stopReason: "completed" }),
			cancel: async () => {},
			close: async () => {},
		};
	});
	try {
		const record = await runtime.execute(command([]));
		await sessionOptions?.markUnknown?.();
		const persisted = JSON.parse(
			await readFile(join(path, record.nativeSessionRef, "state.json"), "utf8"),
		) as { turns: { status: string; events: { type: string }[] }[] };
		expect(persisted.turns[0]?.status).toBe("unknown");
		expect(
			persisted.turns[0]?.events.some((event) => event.type === "completed"),
		).toBe(true);
		expect(persisted.turns[0]?.events.at(-1)?.type).toBe("status");
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("preserves sealed legacy event cursors while retaining a recovered unknown hold", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-sealed-legacy-hold-"));
	let options: NativeSessionOptions | undefined;
	let runtime = await driver(path, async (input) => {
		options = input;
		return {
			nativeId: "native-legacy",
			select: async () => {},
			prompt: async () => ({ stopReason: "completed" }),
			cancel: async () => {},
			close: async () => {},
		};
	});
	try {
		const accepted = await runtime.execute(command([]));
		await vi.waitFor(async () =>
			expect(
				await runtime.getStatus(accepted.nativeSessionRef, "execution-a"),
			).toBe("completed"),
		);
		await options?.markUnknown?.();
		await runtime.close();
		const file = join(path, accepted.nativeSessionRef, "state.json");
		const legacy = JSON.parse(await readFile(file, "utf8"));
		legacy.turns[0].operationFacts = [
			{
				kind: "tool",
				operationRef: "legacy-tool",
				attemptRef: "legacy-attempt",
				phase: "intent",
				toolId: "filesystem.write",
			},
		];
		await writeFile(file, `${JSON.stringify(legacy)}\n`);
		const events = structuredClone(legacy.turns[0].events);
		const openSession = vi.fn(async (input: NativeSessionOptions) => {
			await expect(input.admit()).rejects.toThrow();
			return {
				nativeId: "native-legacy",
				select: async () => {},
				prompt: async () => {
					throw new Error("must not replay a protected operation");
				},
				cancel: async () => {},
				close: async () => {},
			};
		});
		runtime = await driver(path, openSession);
		expect(
			await runtime.getStatus(accepted.nativeSessionRef, "execution-a"),
		).toBe("unknown");
		expect(
			await runtime.replayEvents(accepted.nativeSessionRef, "execution-a"),
		).toEqual(events);
		const recovered = JSON.parse(await readFile(file, "utf8"));
		expect(recovered.turns[0].unknownHold).toBe(true);
		expect(recovered.turns[0].operationFacts.at(-1)).toMatchObject({
			phase: "unknown",
			failureCode: "recovery_unconfirmed",
		});
		expect(recovered.sequence).toBe(legacy.sequence);
		await runtime.close();
		runtime = await driver(path, openSession);
		expect(
			await runtime.replayEvents(accepted.nativeSessionRef, "execution-a"),
		).toEqual(events);
		expect(
			await runtime.getStatus(accepted.nativeSessionRef, "execution-a"),
		).toBe("unknown");
	} finally {
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("normalizes an interrupted Turn into an unknown hold before recovery", async () => {
	const path = await mkdtemp(join(tmpdir(), "session-recovery-unknown-hold-"));
	let sessionOptions: NativeSessionOptions | undefined;
	let release!: () => void;
	const releasePrompt = new Promise<void>((resolve) => {
		release = resolve;
	});
	const runtime = await driver(path, async (options) => {
		sessionOptions = options;
		return {
			nativeId: "native-interrupted",
			select: async () => {},
			prompt: async () => {
				await options.admit();
				await releasePrompt;
				return { stopReason: "completed" };
			},
			cancel: async () => {},
			close: async () => {},
		};
	});
	const pending = runtime.execute(command([]));
	try {
		await vi.waitFor(() => expect(sessionOptions).toBeDefined());
		const record = await pending;
		await sessionOptions?.recordOperationFact?.({
			kind: "tool",
			operationRef: "11111111-1111-4111-8111-111111111111",
			attemptRef: "22222222-2222-4222-8222-222222222222",
			phase: "intent",
			toolId: "filesystem.write",
		});
		const recoverCall = vi.fn(async () => undefined);
		const recoveredOpen = vi.fn(async (options: NativeSessionOptions) => {
			await expect(options.admit()).rejects.toThrow();
			expect(options.resolveModelCredential).toBeTypeOf("function");
			await expect(options.resolveModelCredential?.()).rejects.toThrow();
			return {
				nativeId: "native-reopened",
				select: async () => {},
				prompt: async () => ({ stopReason: "completed" }),
				recover: recoverCall,
				cancel: async () => {},
				close: async () => {},
			};
		});
		const recovered = await driver(path, recoveredOpen);
		try {
			expect(
				await recovered.getStatus(record.nativeSessionRef, "execution-a"),
			).toBe("unknown");
			expect(recoveredOpen).toHaveBeenCalledOnce();
			expect(recoverCall).not.toHaveBeenCalled();
			const persisted = JSON.parse(
				await readFile(
					join(path, record.nativeSessionRef, "state.json"),
					"utf8",
				),
			) as {
				sequence: number;
				turns: {
					status: string;
					unknownHold?: true;
					events: { type: string; payload?: { status?: string } }[];
					operationFacts?: { phase: string; failureCode?: string }[];
				}[];
			};
			expect(persisted.turns[0]?.unknownHold).toBe(true);
			expect(persisted.turns[0]?.events.at(-1)).toMatchObject({
				type: "status",
				payload: { status: "unknown" },
			});
			expect(persisted.turns[0]?.operationFacts?.at(-1)).toMatchObject({
				phase: "unknown",
				failureCode: "recovery_unconfirmed",
			});
			expect(
				(await recovered.replayEvents(record.nativeSessionRef, "execution-a"))
					.filter((event) => event.type === "operation")
					.map((event) => event.payload.phase),
			).toEqual(["intent", "unknown"]);

			await recovered.close();
			const legacyUnknown = persisted;
			if (!legacyUnknown.turns[0]) throw new Error("missing recovered turn");
			legacyUnknown.turns[0].status = "unknown";
			delete legacyUnknown.turns[0].unknownHold;
			const legacyFact = legacyUnknown.turns[0].operationFacts?.at(-1);
			if (!legacyFact) throw new Error("missing recovered operation fact");
			legacyFact.phase = "started";
			delete legacyFact.failureCode;
			legacyUnknown.turns[0].events.pop();
			// Legacy facts were journal-only; remove the new projection as well.
			legacyUnknown.turns[0].events = legacyUnknown.turns[0].events.filter(
				(event) => event.type !== "operation",
			);
			legacyUnknown.sequence = legacyUnknown.turns[0].events.length;
			await writeFile(
				join(path, record.nativeSessionRef, "state.json"),
				JSON.stringify(legacyUnknown),
			);
			const recoveredLegacy = await driver(path, recoveredOpen);
			try {
				expect(
					await recoveredLegacy.getStatus(
						record.nativeSessionRef,
						"execution-a",
					),
				).toBe("unknown");
				expect(recoverCall).not.toHaveBeenCalled();
				const legacyPersisted = JSON.parse(
					await readFile(
						join(path, record.nativeSessionRef, "state.json"),
						"utf8",
					),
				) as { turns: { operationFacts?: { phase: string }[] }[] };
				expect(legacyPersisted.turns[0]?.operationFacts?.at(-1)?.phase).toBe(
					"unknown",
				);
			} finally {
				await recoveredLegacy.close();
			}
			const beforeRepeat = JSON.parse(
				await readFile(
					join(path, record.nativeSessionRef, "state.json"),
					"utf8",
				),
			) as { sequence: number };
			const recoveredAgain = await driver(path, recoveredOpen);
			try {
				expect(
					await recoveredAgain.getStatus(
						record.nativeSessionRef,
						"execution-a",
					),
				).toBe("unknown");
				const afterRepeat = JSON.parse(
					await readFile(
						join(path, record.nativeSessionRef, "state.json"),
						"utf8",
					),
				) as { sequence: number };
				expect(afterRepeat.sequence).toBe(beforeRepeat.sequence);
			} finally {
				await recoveredAgain.close();
			}
		} finally {
			await recovered.close();
		}
	} finally {
		release();
		await runtime.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each([false, true])(
	"converges the original interrupted turn after a transient startup failure (%s)",
	async (delayed) => {
		const path = await mkdtemp(join(tmpdir(), "session-recovery-no-evidence-"));
		let sessionOptions: NativeSessionOptions | undefined;
		let release!: () => void;
		const releasePrompt = new Promise<void>((resolve) => {
			release = resolve;
		});
		const runtime = await driver(path, async (options) => {
			sessionOptions = options;
			return {
				nativeId: "native-interrupted",
				select: async () => {},
				prompt: async () => {
					await options.admit();
					await releasePrompt;
					return { stopReason: "completed" };
				},
				cancel: async () => {},
				close: async () => {},
			};
		});
		const pending = runtime.execute(command([]));
		try {
			await vi.waitFor(() => expect(sessionOptions).toBeDefined());
			const record = await pending;
			const recoveredOpen = vi.fn(async () => ({
				nativeId: "native-reopened",
				select: async () => {},
				prompt: async () => ({ stopReason: "completed" }),
				cancel: async () => {},
				close: async () => {},
			}));
			if (delayed)
				recoveredOpen.mockRejectedValueOnce(new PiCompanionNotReady());
			const recovered = await driver(path, recoveredOpen);
			try {
				if (delayed)
					await expect(
						recovered.getStatus(record.nativeSessionRef, "execution-a"),
					).rejects.toThrow();
				expect(
					await recovered.getStatus(record.nativeSessionRef, "execution-a"),
				).toBe("unknown");
				expect(recoveredOpen).toHaveBeenCalledTimes(delayed ? 2 : 1);
			} finally {
				await recovered.close();
			}
		} finally {
			release();
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

const transportDiagnostic: RuntimeMessagesTransportDiagnostic = {
	stage: "upstream_http",
	sent: true,
	statusCode: 502,
	statusClass: "5xx",
	durationMs: 12,
};
async function diagnosticFixture() {
	const path = await mkdtemp(join(tmpdir(), "session-messages-diagnostic-"));
	const receipts: {
		executionId: string;
		operationRef: string;
		attemptRef: string;
		receipt: RuntimeMessagesDiagnosticReceipt;
		options: NativeSessionOptions;
	}[] = [];
	let prompts = 0;
	const openSession = async (
		initial: NativeSessionOptions,
	): Promise<NativeSession> => {
		let current = initial;
		return {
			nativeId: "diagnostic-native",
			select: async () => {},
			cancel: async () => {},
			close: async () => {},
			reusable: () => true,
			startTurn: (next) => {
				current = next;
			},
			prompt: async () => {
				const options = current;
				expect(options.openDiagnosticReceipt?.()).toBeUndefined();
				const model = options.modelFact?.();
				if (!model) throw Error("missing trusted model");
				const operationRef = randomUUID();
				const attemptRef = randomUUID();
				await options.recordOperationFact?.({
					kind: "model",
					operationRef,
					attemptRef,
					phase: "intent",
					model,
				});
				await options.recordOperationFact?.({
					kind: "model",
					operationRef,
					attemptRef,
					phase: "started",
					model,
				});
				const receipt = options.openDiagnosticReceipt?.();
				if (!receipt || !options.executionId)
					throw Error("missing diagnostic binding");
				receipts.push({
					executionId: options.executionId,
					operationRef,
					attemptRef,
					receipt,
					options,
				});
				await options.admit();
				prompts++;
				await options.recordOperationFact?.({
					kind: "model",
					operationRef,
					attemptRef,
					phase: "completed",
					model,
				});
				expect(options.openDiagnosticReceipt?.()).toBeUndefined();
				return { stopReason: "completed" };
			},
		};
	};
	let runtime = await driver(path, openSession);
	let ref: string | undefined;
	return {
		path,
		receipts,
		get runtime() {
			return runtime;
		},
		get prompts() {
			return prompts;
		},
		async turn(index: number) {
			const request = command([]);
			if (request.kind !== "submit-turn") throw Error();
			const result = await runtime.execute({
				...request,
				...(ref ? { nativeSessionRef: ref } : {}),
				executionId: `execution-${index}`,
				turnId: `turn-${index}`,
				operationId: `operation-${index}`,
			});
			ref = result.nativeSessionRef;
			await vi.waitFor(async () =>
				expect(await runtime.getStatus(ref ?? "", `execution-${index}`)).toBe(
					"completed",
				),
			);
			return {
				state: join(path, ref, "state.json"),
				diagnostics: join(path, ref, "messages-diagnostics.json"),
			};
		},
		async restart() {
			await runtime.close();
			runtime = await driver(path, openSession);
		},
		async close() {
			await runtime.close();
			await rm(path, { recursive: true, force: true });
		},
	};
}

it("keeps late Messages diagnostics bound to the original Turn across reuse and restart", async () => {
	const fixture = await diagnosticFixture();
	try {
		const files = await fixture.turn(1);
		await fixture.turn(2);
		const before = await readFile(files.state, "utf8");
		const first = fixture.receipts[0];
		const second = fixture.receipts[1];
		if (!first || !second) throw Error();
		await second.receipt("unknown", false, transportDiagnostic);
		await first.receipt("unknown", false, transportDiagnostic);
		await first.receipt("sent", false, {
			stage: "upstream_http",
			sent: false,
			durationMs: 0,
		});
		let saved = JSON.parse(await readFile(files.diagnostics, "utf8"));
		expect(
			saved.entries.map((entry: { executionId: string }) => entry.executionId),
		).toEqual(["execution-2", "execution-1"]);
		expect(saved.entries[1]).toMatchObject({
			operationRef: first.operationRef,
			attemptRef: first.attemptRef,
		});
		expect(saved.entries[0]).toMatchObject({
			operationRef: second.operationRef,
			attemptRef: second.attemptRef,
		});
		expect((await lstat(files.diagnostics)).mode & 0o077).toBe(0);
		expect(await readFile(files.state, "utf8")).toBe(before);
		await fixture.restart();
		await fixture.turn(3);
		await fixture.receipts[2]?.receipt("unknown", false, transportDiagnostic);
		saved = JSON.parse(await readFile(files.diagnostics, "utf8"));
		expect(
			saved.entries.map((entry: { executionId: string }) => entry.executionId),
		).toEqual(["execution-2", "execution-1", "execution-3"]);
		expect(fixture.prompts).toBe(3);
	} finally {
		await fixture.close();
	}
});

it("rejects arbitrary Messages diagnostic fields while preserving authoritative facts", async () => {
	const fixture = await diagnosticFixture();
	try {
		const files = await fixture.turn(1);
		const captured = fixture.receipts[0];
		if (!captured) throw Error();
		const before = await readFile(files.state, "utf8");
		for (const invalid of [
			{
				...transportDiagnostic,
				headers: { Authorization: "synthetic-secret" },
			},
			{ ...transportDiagnostic, stage: "https://key@private.invalid" },
			{ ...transportDiagnostic, statusClass: "2xx" },
			{ ...transportDiagnostic, durationMs: Number.POSITIVE_INFINITY },
		])
			await captured.receipt(
				"unknown",
				false,
				invalid as RuntimeMessagesTransportDiagnostic,
			);
		await captured.receipt("unknown", false, {
			...transportDiagnostic,
			usage: { inputTokens: 1 },
		});
		const raw = await readFile(files.diagnostics, "utf8");
		expect(raw).not.toMatch(/synthetic-secret|private\.invalid|headers|usage/);
		expect(JSON.parse(raw).entries).toHaveLength(1);
		expect(await readFile(files.state, "utf8")).toBe(before);
	} finally {
		await fixture.close();
	}
});

it.each([
	"symlink",
	"malformed",
	"oversized",
	"foreign-binding",
	"too-many",
	"public-mode",
	"read-only-mode",
	"writable-directory",
] as const)(
	"disables the %s Messages sidecar without blocking the next Turn",
	async (mode) => {
		const fixture = await diagnosticFixture();
		try {
			const files = await fixture.turn(1);
			const captured = fixture.receipts[0];
			if (!captured) throw Error();
			const before = await readFile(files.state, "utf8");
			const foreign = join(fixture.path, "foreign.json");
			const entry = {
				requestRef: randomUUID(),
				executionId: captured.executionId,
				operationRef: captured.operationRef,
				attemptRef: captured.attemptRef,
				state: "unknown",
				diagnostic: transportDiagnostic,
			};
			if (mode === "symlink") {
				await writeFile(foreign, "unchanged", { mode: 0o600 });
				await symlink(foreign, files.diagnostics);
			} else
				await writeFile(
					files.diagnostics,
					mode === "malformed"
						? "{}"
						: mode === "oversized"
							? "界".repeat(90_000)
							: JSON.stringify({
									schemaVersion: 1,
									entries:
										mode === "too-many"
											? Array.from({ length: 129 }, () => ({
													...entry,
													requestRef: randomUUID(),
												}))
											: [
													{
														...entry,
														...(mode === "foreign-binding"
															? { executionId: "other-execution" }
															: {}),
													},
												],
								}),
					{ mode: 0o600 },
				);
			if (mode === "public-mode") await chmod(files.diagnostics, 0o644);
			if (mode === "read-only-mode") await chmod(files.diagnostics, 0o400);
			if (mode === "writable-directory")
				await chmod(captured.options.directory, 0o777);
			const original = await readFile(files.diagnostics, "utf8");
			await captured.receipt("unknown", false, transportDiagnostic);
			expect(await readFile(files.diagnostics, "utf8")).toBe(original);
			expect(await readFile(files.state, "utf8")).toBe(before);
			await fixture.turn(2);
			await fixture.receipts[1]?.receipt("unknown", false, transportDiagnostic);
			expect(await readFile(files.diagnostics, "utf8")).toBe(original);
			expect(fixture.prompts).toBe(2);
		} finally {
			await fixture.close();
		}
	},
);

it("contains a poisoned Messages sidecar without poisoning the execution journal", async () => {
	const fixture = await diagnosticFixture();
	try {
		const files = await fixture.turn(1);
		const captured = fixture.receipts[0];
		if (!captured) throw Error();
		await captured.receipt("sent", false, {
			stage: "upstream_http",
			sent: false,
			durationMs: 0,
		});
		const prototype = MessagesDiagnosticFile.prototype as unknown as {
			path: string;
			persist(serialized: string): Promise<void>;
		};
		const failing = vi
			.spyOn(prototype, "persist")
			.mockRejectedValue(Error("synthetic-secret https://private.invalid"));
		try {
			await captured.receipt("unknown", false, transportDiagnostic);
			await fixture.turn(2);
			await fixture.receipts[1]?.receipt("unknown", false, transportDiagnostic);
			expect(fixture.prompts).toBe(2);
			expect(
				await fixture.runtime.getStatus(
					captured.options.runtimeSessionRef,
					"execution-1",
				),
			).toBe("completed");
			expect(await readFile(files.diagnostics, "utf8")).not.toMatch(
				/synthetic-secret|private.invalid/,
			);
		} finally {
			failing.mockRestore();
		}
	} finally {
		await fixture.close();
	}
});

it("bounds admitted Messages diagnostics while the observation sink is occupied", async () => {
	const fixture = await diagnosticFixture();
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	try {
		const files = await fixture.turn(1);
		const captured = fixture.receipts[0];
		if (!captured) throw Error();
		await captured.receipt("sent", false, {
			stage: "upstream_http",
			sent: false,
			durationMs: 0,
		});
		let updates = 0;
		const prototype = MessagesDiagnosticFile.prototype as unknown as {
			path: string;
			update(change: unknown): Promise<void>;
		};
		const blocked = vi.spyOn(prototype, "update").mockImplementation(() => {
			updates++;
			return held;
		});
		const receipts = Array.from({ length: 40 }, () =>
			captured.receipt("unknown", false, transportDiagnostic),
		);
		try {
			await vi.waitFor(() => expect(updates).toBe(16));
			await fixture.turn(2);
			await fixture.runtime.close();
			expect(captured.options.openDiagnosticReceipt?.()).toBeUndefined();
			await captured.receipt("unknown", false, transportDiagnostic);
			expect(updates).toBe(16);
		} finally {
			release();
			await Promise.all(receipts);
			blocked.mockRestore();
		}
		expect(
			JSON.parse(await readFile(files.diagnostics, "utf8")).entries,
		).toHaveLength(1);
	} finally {
		release?.();
		await fixture.close();
	}
});

it("bounds Messages sidecar records across restart without rewriting the main journal", async () => {
	const fixture = await diagnosticFixture();
	try {
		const files = await fixture.turn(1);
		const captured = fixture.receipts[0];
		if (!captured) throw Error();
		const original = await readFile(files.state, "utf8");
		await captured.receipt("unknown", false, transportDiagnostic);
		const saved = JSON.parse(await readFile(files.diagnostics, "utf8"));
		const entries = Array.from({ length: 128 }, () => ({
			...saved.entries[0],
			requestRef: randomUUID(),
		}));
		await fixture.restart();
		await writeFile(
			files.diagnostics,
			JSON.stringify({ schemaVersion: 1, entries }),
			{ mode: 0o600 },
		);
		await fixture.turn(2);
		await fixture.receipts[1]?.receipt("unknown", false, transportDiagnostic);
		const next = JSON.parse(await readFile(files.diagnostics, "utf8"));
		expect(next.entries).toHaveLength(128);
		expect(next.entries[0].requestRef).toBe(entries[1].requestRef);
		expect(next.entries.at(-1).executionId).toBe("execution-2");
		expect((await lstat(files.diagnostics)).size).toBeLessThanOrEqual(262_144);
		const after = JSON.parse(await readFile(files.state, "utf8"));
		expect(after.turns[0]).toEqual(JSON.parse(original).turns[0]);
	} finally {
		await fixture.close();
	}
});

it.each(["initialization", "persist"] as const)(
	"does not overwrite a reopened Session diagnostic with older detached %s",
	async (stage) => {
		const fixture = await diagnosticFixture();
		let entered!: () => void;
		const blocked = new Promise<void>((resolve) => {
			entered = resolve;
		});
		try {
			const files = await fixture.turn(1);
			const first = fixture.receipts[0];
			if (!first) throw Error();
			if (stage === "persist")
				await first.receipt("sent", false, {
					stage: "upstream_http",
					sent: false,
					durationMs: 0,
				});
			const prototype = MessagesDiagnosticFile.prototype as unknown as {
				path: string;
				signal: AbortSignal;
				persist(serialized: string): Promise<void>;
			};
			const persist = prototype.persist;
			let oldWrite = true;
			const pending = vi
				.spyOn(prototype, "persist")
				.mockImplementation(async function (
					this: typeof prototype,
					serialized,
				) {
					if (stage === "persist" && oldWrite) {
						oldWrite = false;
						entered();
						await new Promise<void>((resolve) => {
							this.signal.addEventListener("abort", () => resolve(), {
								once: true,
							});
						});
					}
					await persist.call(this, serialized);
				});
			const opener = MessagesDiagnosticFile.open;
			const pendingOpen = vi
				.spyOn(MessagesDiagnosticFile, "open")
				.mockImplementation(async (directory, initial, signal) => {
					if (stage === "initialization" && oldWrite) {
						oldWrite = false;
						entered();
						await new Promise<void>((resolve) => {
							signal?.addEventListener("abort", () => resolve(), {
								once: true,
							});
						});
					}
					return opener(directory, initial, signal);
				});
			let late: Promise<void> | undefined;
			try {
				late = first.receipt("unknown", false, transportDiagnostic);
				await blocked;
				await fixture.restart();
				await fixture.turn(2);
				await fixture.receipts[1]?.receipt(
					"unknown",
					false,
					transportDiagnostic,
				);
				expect(
					JSON.parse(await readFile(files.diagnostics, "utf8")).entries.map(
						(entry: { executionId: string }) => entry.executionId,
					),
				).toContain("execution-2");
				expect(fixture.prompts).toBe(2);
				await late;
				await vi.waitFor(async () => {
					await fixture.receipts[1]?.receipt(
						"unknown",
						false,
						transportDiagnostic,
					);
					expect(
						JSON.parse(await readFile(files.diagnostics, "utf8")).entries.map(
							(entry: { executionId: string }) => entry.executionId,
						),
					).toContain("execution-2");
				});
				expect(
					JSON.parse(await readFile(files.diagnostics, "utf8")).entries.map(
						(entry: { executionId: string }) => entry.executionId,
					),
				).toContain("execution-2");
			} finally {
				await late;
				pending.mockRestore();
				pendingOpen.mockRestore();
			}
		} finally {
			await fixture.close();
		}
	},
);

it("does not redirect a diagnostic write after the checked Session directory is replaced", async () => {
	const fixture = await diagnosticFixture();
	const outside = await mkdtemp(join(tmpdir(), "diagnostic-outside-"));
	let displaced: string | undefined;
	let originalDirectory: string | undefined;
	const open = MessagesDiagnosticFile.open;
	try {
		await fixture.turn(1);
		const captured = fixture.receipts[0];
		if (!captured) throw Error();
		const original = JSON.stringify({ schemaVersion: 1, entries: [] });
		await writeFile(join(outside, "messages-diagnostics.json"), original, {
			mode: 0o600,
		});
		const swapping = vi
			.spyOn(MessagesDiagnosticFile, "open")
			.mockImplementation(async (target, initial) => {
				if (target.sessionRef === captured.options.runtimeSessionRef) {
					originalDirectory = captured.options.directory;
					displaced = `${originalDirectory}-before-swap`;
					await rename(originalDirectory, displaced);
					await symlink(outside, originalDirectory);
				}
				return open(target, initial);
			});
		try {
			await captured.receipt("unknown", false, transportDiagnostic);
			expect(originalDirectory).toBe(captured.options.directory);
			expect(
				await readFile(join(outside, "messages-diagnostics.json"), "utf8"),
			).toBe(original);
		} finally {
			swapping.mockRestore();
		}
	} finally {
		if (originalDirectory && displaced) {
			await rm(originalDirectory);
			await rename(displaced, originalDirectory);
		}
		await fixture.close();
		await rm(outside, { recursive: true });
	}
});

it.each(["captured", "initial-failure"] as const)(
	"does not recapture diagnostic identity after authoritative reopen: %s",
	async (mode) => {
		const path = await mkdtemp(join(tmpdir(), "session-diagnostic-reopen-"));
		let options: NativeSessionOptions | undefined;
		let receipt: RuntimeMessagesDiagnosticReceipt | undefined;
		let entered!: () => void;
		const ready = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const capture = diagnosticFiles.captureMessagesDiagnosticDirectory;
		const capturing = vi
			.spyOn(diagnosticFiles, "captureMessagesDiagnosticDirectory")
			.mockImplementation(async (...args) => {
				if (mode === "initial-failure" && capturing.mock.calls.length === 1)
					throw Error("initial diagnostic capture rejected");
				return capture(...args);
			});
		const runtime = await driver(path, async (session) => {
			options = session;
			return {
				nativeId: "same-original-native",
				select: async () => {},
				cancel: async () => {},
				close: async () => {},
				prompt: async () => {
					await session.admit();
					const model = session.modelFact?.();
					if (!model) throw Error();
					const operationRef = randomUUID();
					const attemptRef = randomUUID();
					await session.recordOperationFact?.({
						kind: "model",
						operationRef,
						attemptRef,
						phase: "intent",
						model,
					});
					await session.recordOperationFact?.({
						kind: "model",
						operationRef,
						attemptRef,
						phase: "started",
						model,
					});
					receipt = session.openDiagnosticReceipt?.();
					entered();
					await held;
					return { stopReason: "cancelled" };
				},
			};
		});
		const original = (
			DurableJsonFile.prototype as unknown as {
				path: string;
				persist(serialized: string): Promise<void>;
			}
		).persist;
		let moved: string | undefined;
		const pending = runtime.execute(command([]));
		try {
			await ready;
			const accepted = await pending;
			if (!options || !receipt) throw Error();
			const originalDirectory = options.directory;
			moved = originalDirectory + "-original";
			let failed = false;
			const breaking = vi
				.spyOn(
					DurableJsonFile.prototype as unknown as {
						path: string;
						persist(serialized: string): Promise<void>;
					},
					"persist",
				)
				.mockImplementation(async function (
					this: { path: string },
					serialized,
				) {
					if (!failed && this.path === join(originalDirectory, "state.json")) {
						failed = true;
						await rename(originalDirectory, moved ?? "");
						await cp(moved ?? "", originalDirectory, { recursive: true });
						throw Error("synthetic main-journal persistence failure");
					}
					return original.call(this, serialized);
				});
			try {
				await options.markUnknown?.();
				await receipt("unknown", false, transportDiagnostic);
				expect(capturing).toHaveBeenCalledTimes(1);
				await expect(
					readFile(join(originalDirectory, "messages-diagnostics.json")),
				).rejects.toMatchObject({ code: "ENOENT" });
				expect(
					await runtime.getStatus(accepted.nativeSessionRef, "execution-a"),
				).toBe("unknown");
			} finally {
				breaking.mockRestore();
			}
		} finally {
			release();
			await pending;
			await runtime.close();
			capturing.mockRestore();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it.each(["completed", "failed"] as const)(
	"keeps a tool %s terminal valid after wall-clock rollback (S2 #4377)",
	async (phase) => {
		const path = await mkdtemp(join(tmpdir(), "session-tool-clock-"));
		const startedAt = "2026-11-22T00:00:00.000Z";
		let runtime: SessionRuntimeDriver | undefined;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(startedAt));
		try {
			runtime = await driver(path, async (options) => ({
				nativeId: "native-tool-clock",
				select: async () => {},
				prompt: async () => {
					await options.admit();
					await options.recordToolOperation?.(
						"original-tool",
						"pi.read",
						"started",
					);
					vi.setSystemTime(new Date("2026-11-21T23:59:00.000Z"));
					await options.recordToolOperation?.(
						"original-tool",
						"pi.read",
						phase,
					);
					return { stopReason: "completed" };
				},
				cancel: async () => {},
				close: async () => {},
			}));
			const activeRuntime = runtime;
			const result = await activeRuntime.execute(command([]));
			await vi.waitFor(async () =>
				expect(
					await activeRuntime.getStatus(result.nativeSessionRef, "execution-a"),
				).toBe("completed"),
			);
			const events = await activeRuntime.replayEvents(
				result.nativeSessionRef,
				"execution-a",
			);
			const facts = events.flatMap((event) =>
				event.type === "operation" && event.payload.kind === "tool"
					? [event.payload]
					: [],
			);
			expect(facts.map((fact) => fact.phase)).toEqual([
				"intent",
				"started",
				phase,
			]);
			expect(facts.at(-1)).toMatchObject({
				phase,
				operationRef: facts[1]?.operationRef,
				attemptRef: facts[1]?.attemptRef,
				startedAt,
				finishedAt: startedAt,
				durationMs: 0,
			});
		} finally {
			vi.useRealTimers();
			await runtime?.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);
