import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeManifestV1Schema } from "@agent-infra/contracts/workload";
import { expect, it, vi } from "vitest";
import { GenericAcpRuntimeDriver } from "./acp-runtime-driver.js";
import type {
	RuntimeModelCredentialResolver,
	RuntimeNativeSkillCommandV1,
} from "./driver.js";
import { DurableJsonFile } from "./durable-json.js";
import { DynamicConnectionRefusalV1 } from "./dynamic-connection.js";
import {
	createRuntimeFileResultReceiptV1,
	RuntimeFileInputRejectedError,
} from "./runtime-file-bridge.js";
import {
	closeStandardMcpFixtures,
	reference,
	standardMcpFixture,
} from "./standard-mcp.fixture.js";

// Controlled fixture for #2648; it is development evidence, not real Registry/ACP acceptance.
it("runs a controlled custom ACP peer through the platform-adapter contract", async () => {
	const manifest = RuntimeManifestV1Schema.parse({
		schemaVersion: 1,
		interactionMode: "platform-adapter",
		protocol: "acp",
		service: { port: 3003 },
		health: { path: "/healthz" },
		capabilities: { modelSelection: true },
	});
	expect(manifest.interactionMode).toBe("platform-adapter");
	if (manifest.interactionMode !== "platform-adapter") throw new Error();
	expect(manifest.protocol).toBe("acp");
	const path = await mkdtemp(join(tmpdir(), "controlled-custom-acp-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "controlled-custom-acp-v1",
		defaultModelOptionId: "custom-primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "custom-primary",
				nativeModelId: "fixture/custom-model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "custom-acp", NATIVE_PEER_KEEP_ALIVE: "true" },
		}),
	});
	try {
		const accepted = await driver.execute({
			schemaVersion: 2,
			kind: "submit-turn",
			agentId: "custom-agent-fixture",
			conversationId: "custom-conversation",
			sessionGeneration: 1,
			executionId: "custom-execution",
			turnId: "custom-turn",
			operationId: "custom-operation",
			input: { text: "controlled fixture prompt", attachments: [] },
			selection: {
				schemaVersion: 1,
				modelOptionId: "custom-primary",
				reasoningLevel: "high",
			},
		});
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(accepted.nativeSessionRef, "custom-execution"),
			).toBe("completed"),
		);
		expect(
			(await driver.replayEvents(accepted.nativeSessionRef, "custom-execution"))
				.filter((event) => event.type === "text")
				.map((event) => event.payload.delta)
				.join(""),
		).toContain("controlled custom ACP result");
		expect(
			await driver.getModelDirectory(accepted.nativeSessionRef),
		).toMatchObject({
			current: { modelOptionId: "custom-primary", reasoningLevel: "high" },
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("forwards the controlled native Skill prompt through the Generic ACP driver", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-native-skill-prompt-"));
	const nativeSkillPrompt = vi.fn(
		(name: string, parameters: string) =>
			`/${name}${parameters.length > 0 ? ` ${parameters}` : ""}`,
	);
	const skillDirectory = {
		generationId: "a".repeat(64),
		findSkills: () => [
			{
				schemaVersion: 1 as const,
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				targetPath: ".agents/skills/workspace-summary",
				readOnly: true as const,
			},
		],
		readSkill: async () => new Uint8Array(),
	};
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		skillDirectory,
		nativeSkillPrompt,
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: {},
		}),
	});
	try {
		const command = driver.createNativeSkillCommand({
			schemaVersion: 1,
			kind: "native-capability",
			operationId: "operation-a",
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
		} satisfies RuntimeNativeSkillCommandV1);
		expect(nativeSkillPrompt).toHaveBeenCalledWith(
			"workspace-summary",
			"summarize files",
		);
		expect(command.input).toEqual({
			text: "/workspace-summary summarize files",
			attachments: [],
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("passes only a local bearer to an ACP protected MCP session", async () => {
	const fixture = await standardMcpFixture();
	const path = await mkdtemp(join(tmpdir(), "acp-connection-bridge-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		standardConnectionClient: {
			target: fixture.target,
			resolveInput: async () => fixture.input,
			fetch: fixture.fetch,
		},
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "mcp-servers" },
		}),
	});
	try {
		expect(await driver.getCapabilities()).toMatchObject({ connection: true });
		const accepted = await driver.execute({
			schemaVersion: 2,
			kind: "submit-turn",
			agentId: reference.agentId,
			conversationId: reference.conversationId,
			sessionGeneration: reference.sessionGeneration,
			executionId: reference.executionId,
			turnId: "turn-connection",
			operationId: "operation-connection",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		});
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(
					accepted.nativeSessionRef,
					reference.executionId,
				),
			).toBe("completed"),
		);
		const session = JSON.parse(
			await readFile(
				join(path, accepted.nativeSessionRef, "workspace", "session.json"),
				"utf8",
			),
		) as { mcpServers: { url: string; headers?: unknown }[] };
		expect(session.mcpServers).toHaveLength(1);
		expect(session.mcpServers[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
		expect(JSON.stringify(session)).not.toContain(fixture.input.token);
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
		await closeStandardMcpFixtures();
	}
});

it.each([
	["an installation backs the Execution", undefined],
	["the reader refuses with authorization required", "authorization_required"],
] as const)(
	"declares the dynamic Connection tools to an ACP session when %s (§13.5.6)",
	async (_label, refusal) => {
		const fixture = await standardMcpFixture();
		const path = await mkdtemp(join(tmpdir(), "acp-connection-dynamic-"));
		const seen: unknown[] = [];
		const driver = await GenericAcpRuntimeDriver.open({
			path,
			configVersion: "configuration-a",
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "primary",
					nativeModelId: "provider/model",
					reasoningLevels: ["high"],
				},
			],
			dynamicConnectionClient: {
				declared: {
					contract: { ref: "fixture-mcp-contract", revision: "r1" },
					tools: [
						{
							name: "write_note",
							description: "Write a note",
							inputSchema: {
								type: "object",
								properties: { text: { type: "string" } },
								required: ["text"],
								additionalProperties: false,
							},
						},
					],
				},
				resolveTarget: async (ref) => {
					seen.push(ref);
					if (refusal) throw new DynamicConnectionRefusalV1(refusal);
					return fixture.target;
				},
				resolveInput: async (ref) => ({
					...fixture.input,
					scope: { ...ref },
				}),
				fetch: fixture.fetch,
			},
			launch: async () => ({
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL("./acp-peer.test-support.mjs", import.meta.url),
					),
				],
				env: { ACP_TEST_MODE: "mcp-servers" },
			}),
		});
		try {
			expect(await driver.getCapabilities()).toMatchObject({
				connection: true,
			});
			const accepted = await driver.execute({
				schemaVersion: 2,
				kind: "submit-turn",
				agentId: reference.agentId,
				conversationId: reference.conversationId,
				sessionGeneration: reference.sessionGeneration,
				executionId: reference.executionId,
				turnId: "turn-connection",
				operationId: "operation-connection",
				input: { text: "synthetic input", attachments: [] },
				selection: {
					schemaVersion: 1,
					modelOptionId: "primary",
					reasoningLevel: "high",
				},
			});
			await vi.waitFor(async () =>
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						reference.executionId,
					),
				).toBe("completed"),
			);
			const session = JSON.parse(
				await readFile(
					join(path, accepted.nativeSessionRef, "workspace", "session.json"),
					"utf8",
				),
			) as { mcpServers: { url: string }[] };
			expect(session.mcpServers).toHaveLength(1);
			expect(session.mcpServers[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
			expect(JSON.stringify(session)).not.toContain(fixture.input.token);
			// The reader sees this Execution's own reference, never a native field.
			expect(seen).toEqual([
				expect.objectContaining({
					agentId: reference.agentId,
					conversationId: reference.conversationId,
					executionId: reference.executionId,
					sessionGeneration: reference.sessionGeneration,
				}),
			]);
		} finally {
			await driver.close();
			await rm(path, { recursive: true, force: true });
			await closeStandardMcpFixtures();
		}
	},
);

function acpResultWriter() {
	let count = 0;
	return vi.fn(
		async (
			descriptor: {
				name: string;
				mediaType: string;
				sizeBytes: number;
				sha256: string;
			},
			body: ReadableStream<Uint8Array>,
			options?: { workspaceReference: string | null },
		) => {
			for await (const _chunk of body);
			count += 1;
			return createRuntimeFileResultReceiptV1(
				{
					actorId: "actor-a",
					channelId: "web",
					agentId: "agent-a",
					conversationId: "conversation-a",
					executionId: "execution-a",
					sessionGeneration: 1,
					grantId: "grant-a",
					expiresAt: Date.now() + 60_000,
					inputFileIds: [],
				},
				{
					schemaVersion: 1,
					fileId: `result-file-acp-${count}`,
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

async function runAcpResultTurn(
	mode: string,
	options: { sandboxReferences?: boolean; nativeCommandMode?: "opencode" } = {},
) {
	const path = await mkdtemp(join(tmpdir(), "acp-result-file-"));
	const writeResult = acpResultWriter();
	const openDriver = () =>
		GenericAcpRuntimeDriver.open({
			path,
			configVersion: "configuration-a",
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "primary",
					nativeModelId: "provider/model",
					reasoningLevels: ["high"],
				},
			],
			...(options.sandboxReferences ? { sandboxReferences: true } : {}),
			launch: async () => ({
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL("./acp-peer.test-support.mjs", import.meta.url),
					),
				],
				env: { ACP_TEST_MODE: mode },
				...(options.nativeCommandMode
					? { nativeCommandMode: options.nativeCommandMode }
					: {}),
			}),
		});
	let driver = await openDriver();
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		};
		const accepted = await driver.execute(command, {
			fileBridge: {
				readInput: async () => {
					throw new Error("unused");
				},
				writeResult,
				revalidate: () => {},
			},
		});
		const interrupted = mode === "interrupted-todo";
		if (interrupted) {
			await vi.waitFor(async () =>
				expect(
					await driver.replayEvents(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toContainEqual(
					expect.objectContaining({
						type: "operation",
						payload: expect.objectContaining({
							toolId: "TodoWrite",
							phase: "started",
						}),
					}),
				),
			);
			await driver.execute({
				schemaVersion: 1,
				kind: "stop",
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				executionId: command.executionId,
				turnId: command.turnId,
				nativeSessionRef: accepted.nativeSessionRef,
				operationId: "stop-todo",
			});
		}
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(accepted.nativeSessionRef, "execution-a"),
				).toBe(interrupted ? "cancelled" : "completed"),
			{ timeout: 10_000 },
		);
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			"execution-a",
		);
		if (interrupted) {
			const count = async () =>
				JSON.parse(
					await readFile(
						join(path, accepted.nativeSessionRef, "workspace/session.json"),
						"utf8",
					),
				).count;
			const before = await count();
			await driver.close();
			driver = await openDriver();
			expect(
				await driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).toBe("cancelled");
			expect(await driver.execute(command)).toEqual(accepted);
			expect(
				await driver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toEqual(events);
			expect(before).toBe(1);
			expect(await count()).toBe(before);
		}
		const state = JSON.parse(
			await readFile(
				join(path, accepted.nativeSessionRef, "state.json"),
				"utf8",
			),
		) as {
			turns: {
				operationFacts?: {
					toolId?: string;
					phase: string;
					failureCode?: string;
				}[];
			}[];
		};
		return {
			writeResult,
			events,
			publicationFacts: (state.turns[0]?.operationFacts ?? []).filter(
				(fact) => fact.toolId === "workspace.publish_result_file",
			),
		};
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
}

it.each([false, true])(
	"keeps interleaved tool identities scoped to the trusted OpenCode launch: %s",
	async (opencode) => {
		const { events } = await runAcpResultTurn(
			"interleaved-tools",
			opencode ? { nativeCommandMode: "opencode" } : {},
		);
		expect(
			events
				.filter((event) => event.type === "tool")
				.map((event) =>
					event.type === "tool"
						? [event.payload.name, event.payload.phase]
						: [],
				),
		).toEqual([
			[opencode ? "Bash" : "unavailable", "started"],
			["Read", "started"],
			[opencode ? "Bash" : "unavailable", "completed"],
			["Read", "completed"],
		]);
	},
);

it("does not publish ACP diffs as result files while tool events stay (#3226)", async () => {
	const { writeResult, events, publicationFacts } =
		await runAcpResultTurn("result-file");
	expect(writeResult).not.toHaveBeenCalled();
	expect(events.some((event) => event.type === "file")).toBe(false);
	expect(publicationFacts).toEqual([]);
	expect(
		events
			.filter((event) => event.type === "tool")
			.map((event) => event.payload),
	).toContainEqual(
		expect.objectContaining({ name: "Edit", phase: "completed" }),
	);
});

it("publishes ACP image and workspace resource_link blocks and refuses other links (#3226)", async () => {
	const { writeResult, events, publicationFacts } =
		await runAcpResultTurn("result-blocks");
	// 未经验证的 ACP 自定义 Agent 只映射协议块，不解析回答内的 sandbox: 引用。
	expect(
		writeResult.mock.calls.map((call) => [call[0].mediaType, call[2]]),
	).toEqual([
		["image/png", { workspaceReference: null }],
		["image/png", { workspaceReference: "out/link.png" }],
	]);
	expect(
		events
			.filter((event) => event.type === "file")
			.map((event) =>
				event.schemaVersion === 2 && event.type === "file"
					? event.payload.workspaceReference
					: "v1",
			),
	).toEqual([null, "out/link.png"]);
	expect(
		publicationFacts
			.filter((fact) => fact.phase === "failed")
			.map((fact) => fact.failureCode),
	).toEqual(["request_rejected"]);
});

it("also publishes answer references for the standard OpenCode template (#3226)", async () => {
	const { writeResult } = await runAcpResultTurn("result-blocks", {
		sandboxReferences: true,
	});
	expect(writeResult.mock.calls.map((call) => call[2])).toEqual([
		{ workspaceReference: "out/text-only.png" },
		{ workspaceReference: null },
		{ workspaceReference: "out/link.png" },
	]);
});

it("persists a confirmed ACP result and events, then resumes the same session without resubmitting", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-driver-"));
	const options = {
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: {},
		}),
	};
	let driver = await GenericAcpRuntimeDriver.open(options);
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		};
		const result = await driver.execute(command);
		expect(result.result.outcome).toBe("accepted");
		await expect(
			driver.getModelDirectory(result.nativeSessionRef),
		).resolves.toEqual({
			options: [
				{
					modelOptionId: "primary",
					modelId: "provider/model",
					displayName: "provider/model",
					reasoningLevels: ["high"],
				},
			],
			current: { modelOptionId: "primary", reasoningLevel: "high" },
		});
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(result.nativeSessionRef, command.executionId),
			).toBe("completed"),
		);
		const state = JSON.parse(
			await readFile(join(path, result.nativeSessionRef, "state.json"), "utf8"),
		) as {
			turns: {
				operationFacts?: { phase: string; model?: { modelId: string } }[];
			}[];
		};
		expect(state.turns[0]?.operationFacts?.map((fact) => fact.phase)).toEqual([
			"intent",
			"started",
			"completed",
		]);
		expect(state.turns[0]?.operationFacts?.[0]?.model?.modelId).toBe(
			"provider_model",
		);
		const events = await driver.replayEvents(
			result.nativeSessionRef,
			command.executionId,
		);
		expect(
			events
				.filter((event) => event.type === "text")
				.map((event) => event.payload.delta)
				.join(""),
		).toBe("synthetic result 1");
		await driver.close();
		driver = await GenericAcpRuntimeDriver.open(options);
		expect(await driver.execute(command)).toEqual(result);
		expect(
			await driver.getStatus(result.nativeSessionRef, command.executionId),
		).toBe("completed");
		expect(
			await driver.replayEvents(result.nativeSessionRef, command.executionId),
		).toEqual(events);
		const next = await driver.execute({
			...command,
			nativeSessionRef: result.nativeSessionRef,
			operationId: "operation-b",
			executionId: "execution-b",
			turnId: "turn-b",
		});
		await vi.waitFor(async () =>
			expect(await driver.getStatus(next.nativeSessionRef, "execution-b")).toBe(
				"completed",
			),
		);
		expect(
			(await driver.replayEvents(next.nativeSessionRef, "execution-b"))
				.filter((event) => event.type === "text")
				.map((event) => event.payload.delta)
				.join(""),
		).toBe("synthetic result 2");
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("persists a cancelled text burst within a bounded commit count and reopens its original journal", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-burst-durable-"));
	const canonicalPath = await realpath(path);
	const options = {
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "burst-cancel", ACP_TEST_BURST_CHUNKS: "200" },
		}),
	};
	let driver = await GenericAcpRuntimeDriver.open(options);
	const persistence = DurableJsonFile.prototype as unknown as {
		path: string;
		persist(serialized: string): Promise<void>;
	};
	const original = persistence.persist;
	const tailEntered = Promise.withResolvers<void>();
	const commitTail = Promise.withResolvers<void>();
	const budgetExceeded = Promise.withResolvers<never>();
	void budgetExceeded.promise.catch(() => {});
	let commits = 0;
	let tailBlocked = false;
	let exceeded = false;
	const persist = vi
		.spyOn(persistence, "persist")
		.mockImplementation(async function (this: { path: string }, serialized) {
			if (
				this.path.startsWith(`${canonicalPath}/`) &&
				this.path.endsWith("/state.json") &&
				serialized.includes("burst-prefix|")
			) {
				if (++commits > 80) {
					exceeded = true;
					const error = new Error("ACP_TEXT_DURABLE_COMMIT_BUDGET_EXCEEDED");
					budgetExceeded.reject(error);
					throw error;
				}
				if (!tailBlocked && serialized.includes("cancel-tail|")) {
					tailBlocked = true;
					tailEntered.resolve();
					await commitTail.promise;
				}
			}
			return original.call(this, serialized);
		});
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 3,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic burst", attachments: [] },
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		};
		const acceptedPromise = driver.execute(command);
		let nativeSessionRef: string | undefined;
		await vi.waitFor(async () => {
			const index = JSON.parse(
				await readFile(join(path, "index.json"), "utf8"),
			);
			nativeSessionRef = index.sessions?.[0]?.ref;
			expect(nativeSessionRef).toEqual(expect.any(String));
		});
		const directory = join(path, nativeSessionRef as string);
		const workspace = join(directory, "workspace");
		await mkdir(workspace, { recursive: true });
		await writeFile(join(workspace, "burst-start"), "start");
		const accepted = await acceptedPromise;
		await vi.waitFor(async () =>
			expect(await readFile(join(workspace, "burst-ready"), "utf8")).toBe(
				"ready",
			),
		);
		const stopCommand = {
			schemaVersion: 1 as const,
			kind: "stop" as const,
			agentId: command.agentId,
			conversationId: command.conversationId,
			sessionGeneration: command.sessionGeneration,
			executionId: command.executionId,
			turnId: command.turnId,
			operationId: "stop-a",
			nativeSessionRef: accepted.nativeSessionRef,
		};
		const stopped = driver.execute(stopCommand);
		void stopped.catch(() => {});
		await Promise.race([tailEntered.promise, budgetExceeded.promise]);
		expect(await readFile(join(workspace, "cancel-seen.json"), "utf8")).toBe(
			"true",
		);
		const beforeCommit = JSON.parse(
			await readFile(join(directory, "state.json"), "utf8"),
		);
		expect(beforeCommit.turns[0].status).toBe("running");
		expect(
			beforeCommit.turns[0].events.some(
				(event: { type: string }) => event.type === "completed",
			),
		).toBe(false);
		expect(JSON.stringify(beforeCommit)).not.toContain("cancel-tail|");
		commitTail.resolve();
		expect(
			(await Promise.race([stopped, budgetExceeded.promise])).result,
		).toEqual({ outcome: "accepted", status: "cancelled" });
		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("cancelled");
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const boundary = events.findIndex((event) => event.type === "tool");
		expect(boundary).toBeGreaterThan(0);
		const text = (values: typeof events) =>
			values
				.flatMap((event) =>
					event.type === "text" ? [event.payload.delta] : [],
				)
				.join("");
		expect(text(events.slice(0, boundary))).toBe(
			`burst-prefix|${"😀0123456789".repeat(4 * 100)}`,
		);
		expect(text(events.slice(boundary + 1))).toBe(
			`metadata|${"😀0123456789".repeat(4 * 100)}cancel-tail|`,
		);
		expect(
			events.every((event) => event.executionId === command.executionId),
		).toBe(true);
		expect(new Set(events.map((event) => event.cursor)).size).toBe(
			events.length,
		);
		expect(events.at(-1)).toMatchObject({
			type: "completed",
			payload: { status: "cancelled" },
		});
		const facts = events.flatMap((event) =>
			event.type === "operation" && event.payload.kind === "model"
				? [event.payload]
				: [],
		);
		expect(facts.map((fact) => fact.phase)).toEqual([
			"intent",
			"started",
			"completed",
		]);
		expect(facts[2]).toMatchObject({
			operationRef: facts[1]?.operationRef,
			attemptRef: facts[1]?.attemptRef,
			startedAt: facts[1]?.startedAt,
		});
		expect(commits).toBeLessThanOrEqual(80);
		await driver.close();
		driver = await GenericAcpRuntimeDriver.open(options);
		expect(await driver.execute(command)).toEqual(accepted);
		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("cancelled");
		expect(
			await driver.replayEvents(accepted.nativeSessionRef, command.executionId),
		).toEqual(events);
		expect(await driver.lookupOperation(stopCommand)).toMatchObject({
			state: "found",
			record: { result: { outcome: "accepted", status: "cancelled" } },
		});
		expect(
			JSON.parse(await readFile(join(workspace, "session.json"), "utf8")).count,
		).toBe(1);
	} finally {
		commitTail.resolve();
		persist.mockRestore();
		await driver.close().catch((error) => {
			if (!exceeded) throw error;
		});
		await rm(path, { recursive: true, force: true });
	}
});

it("refreshes the V4 authorization resolver on a reused ACP session", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-reuse-"));
	let launches = 0;
	let begins = 0;
	let resolveCredential: RuntimeModelCredentialResolver | undefined;
	const actions: string[] = [];
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-v4",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		reuseNativeSession: true,
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		authorizeModelAction: async (action) => {
			actions.push(action.executionId);
			return { relayKey: `synthetic-key-${action.executionId}` };
		},
		launch: async (_directory, _selection, _admit, resolver) => {
			launches++;
			resolveCredential = resolver;
			return {
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL("./acp-peer.test-support.mjs", import.meta.url),
					),
				],
				env: { ACP_TEST_MODE: "hold" },
				beginTurn: () => {
					begins++;
				},
				reusable: () => true,
			};
		},
	});
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		};
		const first = await driver.execute(command);
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(first.nativeSessionRef, "execution-a"),
			).toBe("running"),
		);
		expect(await resolveCredential?.()).toBe("synthetic-key-execution-a");
		const stop = (
			nativeSessionRef: string,
			executionId: string,
			turnId: string,
		) =>
			driver.execute({
				schemaVersion: 1,
				kind: "stop",
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: 1,
				nativeSessionRef,
				executionId,
				turnId,
				operationId: `stop-${executionId}`,
			});
		await stop(first.nativeSessionRef, "execution-a", "turn-a");
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(first.nativeSessionRef, "execution-a"),
			).toBe("cancelled"),
		);
		await expect(resolveCredential?.()).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
		});
		const next = await driver.execute({
			...command,
			nativeSessionRef: first.nativeSessionRef,
			executionId: "execution-b",
			turnId: "turn-b",
			operationId: "operation-b",
		});
		await vi.waitFor(async () =>
			expect(await driver.getStatus(next.nativeSessionRef, "execution-b")).toBe(
				"running",
			),
		);
		expect(launches).toBe(1);
		expect(begins).toBe(1);
		expect(resolveCredential).toBeDefined();
		expect(await resolveCredential?.()).toBe("synthetic-key-execution-b");
		expect(actions).toEqual(["execution-a", "execution-b"]);
		await stop(next.nativeSessionRef, "execution-b", "turn-b");
		await vi.waitFor(async () =>
			expect(await driver.getStatus(next.nativeSessionRef, "execution-b")).toBe(
				"cancelled",
			),
		);
		await expect(resolveCredential?.()).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("keeps a lost active turn unknown after restart and blocks another turn without quarantining its session", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-unknown-"));
	const options = {
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "hold" },
		}),
	};
	let driver = await GenericAcpRuntimeDriver.open(options);
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		};
		const accepted = await driver.execute(command);
		expect(accepted.result.outcome).toBe("accepted");
		expect(
			await driver.getStatus(accepted.nativeSessionRef, "execution-a"),
		).toBe("running");
		await driver.close();
		driver = await GenericAcpRuntimeDriver.open(options);
		expect(
			await driver.getStatus(accepted.nativeSessionRef, "execution-a"),
		).toBe("unknown");
		expect(await driver.execute(command)).toEqual(accepted);
		expect(await driver.lookupOperation(command)).toEqual({
			state: "found",
			record: accepted,
		});
		const next = {
			...command,
			nativeSessionRef: accepted.nativeSessionRef,
			executionId: "execution-b",
			turnId: "turn-b",
			operationId: "operation-b",
		};
		expect((await driver.execute(next)).result.outcome).toBe("busy");
		expect(
			(
				await driver.replayEvents(accepted.nativeSessionRef, "execution-a")
			).filter((e) => e.type === "completed"),
		).toEqual([]);
		const other = await driver.execute({
			...command,
			conversationId: "conversation-b",
		});
		expect(other.result.outcome).toBe("accepted");
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("does not log raw malformed frames, notification parameters or unsolicited response IDs", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-redaction-"));
	const logged = vi.spyOn(console, "error").mockImplementation(() => {});
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "malformed" },
		}),
	});
	try {
		const accepted = await driver.execute({
			schemaVersion: 2,
			kind: "submit-turn",
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		});
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(accepted.nativeSessionRef, "execution-a"),
			).toBe("completed"),
		);
		expect(logged).not.toHaveBeenCalled();
	} finally {
		await driver.close();
		logged.mockRestore();
		await rm(path, { recursive: true, force: true });
	}
});

it("rejects a model changed by the peer while setting effort before any prompt", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-selection-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "changed-model" },
		}),
	});
	try {
		const rejected = await driver.execute({
			schemaVersion: 2,
			kind: "submit-turn",
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		});
		expect(rejected.result).toMatchObject({
			outcome: "rejected",
			code: "RUNTIME_MODEL_SELECTION_UNSUPPORTED",
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each(["ignore-cancel", "delayed-cancel"])(
	"keeps %s unknown until a reliable stop result arrives",
	async (mode) => {
		const path = await mkdtemp(join(tmpdir(), "acp-cancel-unknown-"));
		const driver = await GenericAcpRuntimeDriver.open({
			path,
			configVersion: "configuration-a",
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "primary",
					nativeModelId: "provider/model",
					reasoningLevels: ["high"],
				},
			],
			launch: async () => ({
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL("./acp-peer.test-support.mjs", import.meta.url),
					),
				],
				env: { ACP_TEST_MODE: mode },
			}),
		});
		try {
			const accepted = await driver.execute({
				schemaVersion: 2,
				kind: "submit-turn",
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				executionId: "execution-a",
				turnId: "turn-a",
				operationId: "operation-a",
				input: { text: "synthetic input", attachments: [] },
				selection: {
					schemaVersion: 1,
					modelOptionId: "primary",
					reasoningLevel: "high",
				},
			});
			const stopCommand = {
				schemaVersion: 1,
				kind: "stop",
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				executionId: "execution-a",
				turnId: "turn-a",
				operationId: "stop-a",
				nativeSessionRef: accepted.nativeSessionRef,
			} as const;
			const stop = await driver.execute(stopCommand);
			expect(stop.result.outcome).toBe("unknown");
			expect(
				(
					await driver.replayEvents(accepted.nativeSessionRef, "execution-a")
				).some((e) => e.type === "completed"),
			).toBe(false);
			if (mode === "delayed-cancel") {
				// peer 在收到 cancel 后延迟 2200ms 才返回 stopReason:"cancelled"，
				// 给 waitFor 设置足够的 timeout 避免 flaky 超时
				await vi.waitFor(
					async () =>
						expect(
							await driver.getStatus(accepted.nativeSessionRef, "execution-a"),
						).toBe("cancelled"),
					{ timeout: 5000 },
				);
				expect(await driver.lookupOperation(stopCommand)).toMatchObject({
					state: "found",
					record: { result: { outcome: "accepted", status: "cancelled" } },
				});
			}
		} finally {
			await driver.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("probes ACP initialization and Session creation without prompting", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-readiness-"));
	let launches = 0;
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async (_directory, _selection, admit, resolveCredential) => {
			expect(resolveCredential).toBeTypeOf("function");
			await expect(admit()).rejects.toThrow();
			await expect(resolveCredential?.()).rejects.toThrow();
			return {
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL("./acp-peer.test-support.mjs", import.meta.url),
					),
				],
				env: { ACP_TEST_MODE: "grouped-models" },
				close: async () => {
					launches++;
				},
			};
		},
	});
	try {
		expect(await driver.getCapabilities()).toMatchObject({
			connection: false,
		});
		const checks = await Promise.all([
			driver.probeReadiness?.(new AbortController().signal),
			driver.probeReadiness?.(new AbortController().signal),
		]);
		expect(checks[0]).toMatchObject({
			modelSelection: true,
			attachments: false,
			resultFiles: true,
			connection: false,
			supplementaryInstruction: false,
		});
		expect(checks[1]).toEqual(checks[0]);
		expect(launches).toBe(1);
		await driver.probeReadiness?.(new AbortController().signal);
		expect(launches).toBe(2);
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("reaps an interrupted readiness handshake before removing its private directory", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-readiness-abort-"));
	const marker = join(path, "pid");
	const controller = new AbortController();
	let probeDirectory = "";
	let pid: number | undefined;
	const closed = vi.fn(async () => {});
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async (directory) => {
			probeDirectory = directory;
			return {
				command: process.execPath,
				args: [
					"-e",
					`require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);`,
				],
				env: {},
				close: closed,
			};
		},
	});
	try {
		const pending = Promise.allSettled([
			driver.probeReadiness?.(controller.signal),
			driver.probeReadiness?.(new AbortController().signal),
		]);
		await vi.waitFor(async () => {
			pid = Number(await readFile(marker, "utf8"));
			expect(pid).toBeGreaterThan(1);
		});
		controller.abort();
		expect((await pending).map((result) => result.status)).toEqual([
			"rejected",
			"rejected",
		]);
		expect(closed).toHaveBeenCalledTimes(1);
		expect(() => process.kill(pid as number, 0)).toThrow();
		await expect(readdir(probeDirectory)).rejects.toMatchObject({
			code: "ENOENT",
		});
	} finally {
		controller.abort();
		if (pid) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("advertises attachments only for an ACP peer that negotiates image input", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-readiness-image-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "image-prompt" },
		}),
	});
	try {
		await expect(
			driver.probeReadiness?.(new AbortController().signal),
		).resolves.toMatchObject({
			modelSelection: true,
			attachments: true,
			resultFiles: true,
			connection: false,
			supplementaryInstruction: false,
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("rejects bridge attachments before reading bytes when image input is not negotiated", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-attachment-unsupported-"));
	const readInput = vi.fn();
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "grouped-models" },
		}),
	});
	try {
		await expect(
			driver.execute(
				{
					schemaVersion: 2 as const,
					kind: "submit-turn" as const,
					agentId: "agent-a",
					conversationId: "conversation-a",
					sessionGeneration: 1,
					executionId: "execution-a",
					turnId: "turn-a",
					operationId: "operation-a",
					input: { text: "inspect", attachments: ["file-1"] },
					selection: {
						schemaVersion: 1 as const,
						modelOptionId: "primary",
						reasoningLevel: "high",
					},
				},
				{
					fileBridge: {
						readInput,
						revalidate: () => {},
						writeResult: async () => {
							throw new Error("unused");
						},
					},
				},
			),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(readInput).not.toHaveBeenCalled();
		// The peer never ran session/new, so rejecting left no native side effect.
		const created = (await readdir(path, { recursive: true })).filter((entry) =>
			entry.endsWith("session.json"),
		);
		expect(created).toEqual([]);
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("reads bridge attachments once the peer negotiated image input", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-attachment-negotiated-"));
	const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const readInput = vi.fn(async (fileId: string) => ({
		fileId,
		descriptor: {
			name: "screen.png",
			mediaType: "image/png",
			sizeBytes: bytes.byteLength,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		},
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		}),
	}));
	const revalidate = vi.fn();
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "image-prompt" },
		}),
	});
	try {
		// Initialization negotiates image input before any Session exists, and the
		// probe records that answer for the following attachment request.
		await expect(
			driver.probeReadiness?.(new AbortController().signal),
		).resolves.toMatchObject({ attachments: true });
		const accepted = await driver.execute(
			{
				schemaVersion: 2 as const,
				kind: "submit-turn" as const,
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				executionId: "execution-a",
				turnId: "turn-a",
				operationId: "operation-a",
				input: { text: "inspect", attachments: ["file-1"] },
				selection: {
					schemaVersion: 1 as const,
					modelOptionId: "primary",
					reasoningLevel: "high",
				},
			},
			{
				fileBridge: {
					readInput,
					revalidate,
					writeResult: async () => {
						throw new Error("unused");
					},
				},
			},
		);
		expect(accepted.result).toMatchObject({ outcome: "accepted" });
		expect(readInput).toHaveBeenCalledWith("file-1");
		expect(revalidate).toHaveBeenCalled();
		// The image prompt reached the Session that was created for this request.
		const sessions = (await readdir(path, { recursive: true })).filter(
			(entry) => entry.endsWith("session.json"),
		);
		expect(sessions).toHaveLength(1);
		expect(
			JSON.parse(await readFile(join(path, sessions[0] ?? ""), "utf8")),
		).toMatchObject({ count: 1 });
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("fails the ACP readiness probe closed when loadSession is not advertised", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-readiness-fail-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "no-load-session" },
		}),
	});
	try {
		await expect(
			driver.probeReadiness?.(new AbortController().signal),
		).rejects.toThrow("RUNTIME_READINESS_UNAVAILABLE");
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("does not advertise model selection from a current value without selectable values", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-readiness-current-only-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "current-model-only" },
		}),
	});
	try {
		await expect(
			driver.probeReadiness?.(new AbortController().signal),
		).resolves.toMatchObject({
			modelSelection: false,
			attachments: false,
			resultFiles: true,
			connection: false,
			supplementaryInstruction: false,
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("projects the current native model and reasoning choices", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-model-directory-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high", "low"],
			},
			{
				modelOptionId: "secondary",
				nativeModelId: "provider/other",
				reasoningLevels: ["high", "low"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "grouped-models" },
		}),
	});
	try {
		const result = await driver.execute({
			schemaVersion: 2,
			kind: "submit-turn",
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1,
				modelOptionId: "secondary",
				reasoningLevel: "high",
			},
		});
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(result.nativeSessionRef, "execution-a"),
			).toBe("completed"),
		);
		expect(await driver.getModelDirectory(result.nativeSessionRef)).toEqual({
			options: [
				{
					modelOptionId: "secondary",
					modelId: "provider/other",
					displayName: "provider/other",
					reasoningLevels: ["high"],
				},
			],
			current: { modelOptionId: "secondary", reasoningLevel: "high" },
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("normalizes a native execution limit to a redacted error and failed terminal event", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-limit-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "limit" },
		}),
	});
	try {
		const accepted = await driver.execute({
			schemaVersion: 2,
			kind: "submit-turn",
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		});
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(accepted.nativeSessionRef, "execution-a"),
			).toBe("failed"),
		);
		expect(
			(await driver.replayEvents(accepted.nativeSessionRef, "execution-a"))
				.filter((e) => e.type === "error")
				.map((e) => e.payload),
		).toEqual([
			{
				code: "RUNTIME_EXECUTION_FAILED",
				message: "Runtime execution failed",
				retryable: false,
			},
		]);
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each(["native-session", "durable-state"])(
	"isolates %s recovery failure and durably cancels the generation",
	async (damage) => {
		const path = await mkdtemp(join(tmpdir(), "acp-session-loss-"));
		const options = {
			path,
			configVersion: "configuration-a",
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "primary",
					nativeModelId: "provider/model",
					reasoningLevels: ["high"],
				},
			],
			launch: async () => ({
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL("./acp-peer.test-support.mjs", import.meta.url),
					),
				],
				env: { ACP_TEST_MODE: "hold" },
			}),
		};
		let driver = await GenericAcpRuntimeDriver.open(options);
		try {
			const command = {
				schemaVersion: 2 as const,
				kind: "submit-turn" as const,
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				executionId: "execution-a",
				turnId: "turn-a",
				operationId: "operation-a",
				input: { text: "synthetic input", attachments: [] },
				selection: {
					schemaVersion: 1 as const,
					modelOptionId: "primary",
					reasoningLevel: "high",
				},
			};
			const accepted = await driver.execute(command);
			await driver.close();
			if (damage === "native-session")
				await rm(
					join(path, accepted.nativeSessionRef, "workspace/session.json"),
				);
			else
				await writeFile(
					join(path, accepted.nativeSessionRef, "state.json"),
					"{broken",
				);
			driver = await GenericAcpRuntimeDriver.open(options);
			await expect(
				driver.getStatus(accepted.nativeSessionRef, "execution-a"),
			).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
			const cancellation = {
				schemaVersion: 1 as const,
				kind: "generation-cancel" as const,
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: 1,
				nativeSessionRef: accepted.nativeSessionRef,
				executionId: command.executionId,
				turnId: command.turnId,
				operationId: "tombstone-a",
			};
			expect(await driver.lookupOperation(cancellation)).toEqual({
				state: "missing",
			});
			const cancelled = await driver.execute(cancellation);
			expect(cancelled.result).toEqual({
				outcome: "accepted",
				status: "cancelled",
			});
			await driver.close();
			driver = await GenericAcpRuntimeDriver.open(options);
			expect(await driver.execute(cancellation)).toEqual(cancelled);
			expect(await driver.lookupOperation(cancellation)).toEqual({
				state: "found",
				record: cancelled,
			});
			await expect(
				driver.execute({ ...cancellation, executionId: "different" }),
			).rejects.toMatchObject({ code: "RUNTIME_OPERATION_CONFLICT" });
			await expect(
				driver.execute({
					...command,
					nativeSessionRef: accepted.nativeSessionRef,
					executionId: "next",
					turnId: "next",
					operationId: "next",
				}),
			).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
			if (damage === "native-session") {
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toBe("unknown");
				expect(
					(
						await driver.replayEvents(
							accepted.nativeSessionRef,
							command.executionId,
						)
					).filter((e) => e.type === "completed"),
				).toEqual([]);
			}
			const other = await driver.execute({
				...command,
				conversationId: "conversation-b",
			});
			expect(other.result.outcome).toBe("accepted");
		} finally {
			await driver.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("rejects cross-Agent, Conversation, generation, native-reference and execution commands", async () => {
	const path = await mkdtemp(join(tmpdir(), "acp-binding-"));
	const driver = await GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: "hold" },
		}),
	});
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
		};
		const accepted = await driver.execute(command);
		for (const mismatch of [
			{ agentId: "agent-b" },
			{ conversationId: "conversation-b" },
			{ sessionGeneration: 2 },
			{ nativeSessionRef: "unknown" },
		]) {
			const forged = {
				...command,
				nativeSessionRef: accepted.nativeSessionRef,
				...mismatch,
			};
			await expect(driver.execute(forged)).rejects.toMatchObject({
				code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE",
			});
			await expect(driver.lookupOperation(forged)).rejects.toMatchObject({
				code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE",
			});
			const cancellation = {
				schemaVersion: 1 as const,
				kind: "generation-cancel" as const,
				operationId: "forged-cancel",
				agentId: forged.agentId,
				conversationId: forged.conversationId,
				sessionGeneration: forged.sessionGeneration,
				nativeSessionRef: forged.nativeSessionRef,
				executionId: command.executionId,
				turnId: command.turnId,
			};
			await expect(driver.execute(cancellation)).rejects.toMatchObject({
				code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE",
			});
		}
		await expect(
			driver.getStatus(accepted.nativeSessionRef, "execution-b"),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		await expect(
			driver.replayEvents(accepted.nativeSessionRef, "execution-b"),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(await driver.execute(command)).toEqual(accepted);
		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("running");
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

// #3225：OpenCode 标准模板把附件物化到工作区并附清单；ACP image 块只在协商后另外发送。
const openCodeAttachments: Record<
	string,
	{ name: string; mediaType: string; bytes: Buffer }
> = {
	"file-pdf": {
		name: "report.pdf",
		mediaType: "application/pdf",
		bytes: Buffer.from("%PDF-1.4\n%opencode-attachment-pdf\n"),
	},
	"file-csv": {
		name: "table.csv",
		mediaType: "text/csv",
		bytes: Buffer.from("name,value\nopencode-attachment-csv,1\n"),
	},
	"file-txt": {
		name: "notes.txt",
		mediaType: "text/plain",
		bytes: Buffer.from("opencode-attachment-text\n"),
	},
	"file-png": {
		name: "screen.png",
		mediaType: "image/png",
		bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
	},
};

const openCodeAttachmentRef = (fileId: string) =>
	createHash("sha256").update(fileId).digest("hex").slice(0, 16);

function openCodeAttachmentBridge(reads: string[] = []) {
	return {
		readInput: async (fileId: string) => {
			reads.push(fileId);
			const fixture = openCodeAttachments[fileId];
			if (!fixture) throw new Error("RUNTIME_FILE_INPUT_NOT_AUTHORIZED");
			return {
				fileId,
				descriptor: {
					name: fixture.name,
					mediaType: fixture.mediaType,
					sizeBytes: fixture.bytes.byteLength,
					sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
				},
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(fixture.bytes));
						controller.close();
					},
				}),
			};
		},
		revalidate: () => {},
		writeResult: async () => {
			throw new Error("unused");
		},
	};
}

function openCodeManifest(fileIds: readonly string[]) {
	return [
		"Attachments (saved in your workspace; paths are relative to your workspace root):",
		...fileIds.map((fileId) => {
			const fixture = openCodeAttachments[fileId];
			if (!fixture) throw new Error();
			return `- name: "${fixture.name}", media type: ${fixture.mediaType}, size: ${fixture.bytes.byteLength} bytes, path: ".agent-infra/attachments/${openCodeAttachmentRef(fileId)}/${fixture.name}"`;
		}),
	].join("\n");
}

async function openCodeAttachmentDriver(path: string, mode: string) {
	return GenericAcpRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		reuseNativeSession: true,
		sandboxReferences: true,
		workspaceAttachments: true,
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "provider/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./acp-peer.test-support.mjs", import.meta.url)),
			],
			env: { ACP_TEST_MODE: mode, ACP_TEST_RECORD_PROMPT: "1" },
		}),
	});
}

const openCodeCommand = (
	input: { text: string; attachments: string[] } | { attachments: string[] },
	id = "a",
) => ({
	schemaVersion: 2 as const,
	kind: "submit-turn" as const,
	agentId: "agent-a",
	conversationId: "conversation-a",
	sessionGeneration: 1,
	executionId: `execution-${id}`,
	turnId: `turn-${id}`,
	operationId: `operation-${id}`,
	input,
	selection: {
		schemaVersion: 1 as const,
		modelOptionId: "primary",
		reasoningLevel: "high",
	},
});

// #3314：平台对附件的明确拒绝发生在打开原生 Session 与本操作的持久记录之前。
it.each([
	["OpenCode workspace attachments", "workspace"],
	["custom ACP image attachments", "image"],
] as const)(
	"declares a platform refusal of %s before any native Turn and keeps the Conversation usable (#3314)",
	async (_name, kind) => {
		const path = await mkdtemp(
			join(tmpdir(), `acp-attachment-refused-${kind}-`),
		);
		const driver =
			kind === "workspace"
				? await openCodeAttachmentDriver(path, "image-prompt")
				: await GenericAcpRuntimeDriver.open({
						path,
						configVersion: "configuration-a",
						defaultModelOptionId: "primary",
						defaultReasoningLevel: "high",
						modelOptions: [
							{
								modelOptionId: "primary",
								nativeModelId: "provider/model",
								reasoningLevels: ["high"],
							},
						],
						launch: async () => ({
							command: process.execPath,
							args: [
								fileURLToPath(
									new URL("./acp-peer.test-support.mjs", import.meta.url),
								),
							],
							env: { ACP_TEST_MODE: "image-prompt" },
						}),
					});
		const sessions = async () =>
			(await readdir(path, { recursive: true })).filter((entry) =>
				entry.endsWith("session.json"),
			);
		try {
			await expect(
				driver.probeReadiness?.(new AbortController().signal),
			).resolves.toMatchObject({ attachments: true });
			const refused = openCodeCommand(
				{ text: "inspect", attachments: ["file-png"] },
				"refused",
			);
			await expect(
				driver.execute(refused, {
					fileBridge: {
						...openCodeAttachmentBridge(),
						readInput: async () => {
							throw new RuntimeFileInputRejectedError();
						},
					},
				}),
			).rejects.toMatchObject({
				code: "RUNTIME_FILE_INPUT_REJECTED",
				retryable: false,
				driverFailureKind: "file_input_rejected",
			});
			expect(await driver.lookupOperation(refused)).toEqual({
				state: "missing",
			});
			expect(await sessions()).toEqual([]);

			// #3373：不是明确拒绝的读取失败发生在原生 Session 与本操作记录之前，声明未提交。
			const uncertainCommand = openCodeCommand(
				{ text: "inspect", attachments: ["file-png"] },
				"uncertain",
			);
			const uncertain = await driver
				.execute(uncertainCommand, {
					fileBridge: {
						...openCodeAttachmentBridge(),
						readInput: async () => {
							throw new Error("RUNTIME_FILE_EXCHANGE_UNAVAILABLE");
						},
					},
				})
				.catch((error: unknown) => error);
			expect(uncertain).toMatchObject({
				code: "RUNTIME_TURN_NOT_SUBMITTED",
				retryable: true,
				driverFailureKind: "not_submitted",
				reason: "file_input_unavailable",
			});
			expect(await driver.lookupOperation(uncertainCommand)).toEqual({
				state: "missing",
			});

			// 被拒绝的执行不占用该 Conversation：下一条消息正常受理。
			const next = openCodeCommand(
				{ text: "inspect", attachments: ["file-png"] },
				"next",
			);
			const accepted = await driver.execute(next, {
				fileBridge: openCodeAttachmentBridge(),
			});
			expect(accepted.result).toMatchObject({ outcome: "accepted" });
			await vi.waitFor(async () =>
				expect(
					await driver.getStatus(accepted.nativeSessionRef, next.executionId),
				).toBe("completed"),
			);
			expect(await sessions()).toHaveLength(1);
		} finally {
			await driver.close();
			await rm(path, { recursive: true, force: true });
		}
	},
);

it("materializes OpenCode attachments with a manifest and a negotiated ACP image block (#3225)", async () => {
	const path = await mkdtemp(join(tmpdir(), "opencode-attachments-image-"));
	const driver = await openCodeAttachmentDriver(path, "image-prompt");
	try {
		await expect(
			driver.probeReadiness?.(new AbortController().signal),
		).resolves.toMatchObject({ attachments: true });
		const fileIds = ["file-pdf", "file-csv", "file-txt", "file-png"];
		// 正文为空：只发清单与协商后的 image 块。
		const command = openCodeCommand({ attachments: fileIds });
		const accepted = await driver.execute(command, {
			fileBridge: openCodeAttachmentBridge(),
		});
		expect(accepted.result).toMatchObject({ outcome: "accepted" });
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).toBe("completed"),
		);
		const workspace = join(path, accepted.nativeSessionRef, "workspace");
		expect(
			JSON.parse(await readFile(join(workspace, "prompt.json"), "utf8")),
		).toEqual([
			{ type: "text", text: openCodeManifest(fileIds) },
			{
				type: "image",
				data: openCodeAttachments["file-png"]?.bytes.toString("base64"),
				mimeType: "image/png",
			},
		]);
		for (const fileId of fileIds) {
			const fixture = openCodeAttachments[fileId];
			if (!fixture) throw new Error();
			expect(
				createHash("sha256")
					.update(
						await readFile(
							join(
								workspace,
								".agent-infra/attachments",
								openCodeAttachmentRef(fileId),
								fixture.name,
							),
						),
					)
					.digest("hex"),
			).toBe(createHash("sha256").update(fixture.bytes).digest("hex"));
		}
		// Driver 状态与事件不含工作区路径与附件内容。
		const persisted = (
			await Promise.all(
				(
					await readdir(path, { recursive: true })
				)
					.filter(
						(entry) =>
							entry.endsWith(".json") &&
							!entry.split("/").includes("workspace"),
					)
					.map((entry) => readFile(join(path, entry), "utf8")),
			)
		).join("\n");
		const events = JSON.stringify(
			await driver.replayEvents(accepted.nativeSessionRef, command.executionId),
		);
		for (const forbidden of [
			workspace,
			".agent-infra/attachments",
			"opencode-attachment-text",
		]) {
			expect(persisted).not.toContain(forbidden);
			expect(events).not.toContain(forbidden);
		}
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("gives an OpenCode peer without image input only the manifest and keeps the workspace copies (#3225)", async () => {
	const path = await mkdtemp(join(tmpdir(), "opencode-attachments-text-"));
	const driver = await openCodeAttachmentDriver(path, "grouped-models");
	try {
		// 工作区附件不依赖图片协商。
		await expect(
			driver.probeReadiness?.(new AbortController().signal),
		).resolves.toMatchObject({ attachments: true });
		const fileIds = ["file-png", "file-txt"];
		const command = openCodeCommand({ text: "inspect", attachments: fileIds });
		const accepted = await driver.execute(command, {
			fileBridge: openCodeAttachmentBridge(),
		});
		expect(accepted.result).toMatchObject({ outcome: "accepted" });
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).toBe("completed"),
		);
		const workspace = join(path, accepted.nativeSessionRef, "workspace");
		expect(
			JSON.parse(await readFile(join(workspace, "prompt.json"), "utf8")),
		).toEqual([
			{ type: "text", text: `inspect\n\n${openCodeManifest(fileIds)}` },
		]);
		const png = join(
			workspace,
			".agent-infra/attachments",
			openCodeAttachmentRef("file-png"),
			"screen.png",
		);
		expect(await readFile(png)).toEqual(openCodeAttachments["file-png"]?.bytes);
		// 不在本次 Grant 中的 fileId 读不到；超过 32 个在任何读取之前拒绝。
		const reads: string[] = [];
		await expect(
			driver.execute(
				openCodeCommand(
					{ text: "inspect", attachments: ["file-foreign"] },
					"b",
				),
				{ fileBridge: openCodeAttachmentBridge(reads) },
			),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			cause: expect.objectContaining({
				message: "RUNTIME_FILE_INPUT_NOT_AUTHORIZED",
			}),
		});
		await expect(
			driver.execute(
				openCodeCommand(
					{
						text: "inspect",
						attachments: Array.from({ length: 33 }, (_, i) => `file-${i}`),
					},
					"c",
				),
				{ fileBridge: openCodeAttachmentBridge(reads) },
			),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			reason: "file_input_unavailable",
		});
		expect(reads).toEqual(["file-foreign"]);
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it.each([false, true])(
	"keeps native catalog identity trusted and per call across interleaved updates: %s",
	async (trusted) => {
		const { events } = await runAcpResultTurn(
			"catalog-tools",
			trusted ? { nativeCommandMode: "opencode" } : {},
		);
		const names = trusted
			? ["WebFetch", "Glob", "Grep", "TodoWrite", "ApplyPatch"]
			: ["unavailable", "unavailable", "unavailable", "unavailable", "Edit"];
		expect(
			events
				.filter((event) => event.type === "tool")
				.map((event) =>
					event.type === "tool"
						? [event.payload.name, event.payload.phase]
						: [],
				),
		).toEqual([
			...names.map((name) => [name, "started"]),
			...names.toReversed().map((name) => [name, "completed"]),
		]);
	},
);

it.each([false, true])(
	"journals only trusted OpenCode TodoWrite observations: %s",
	async (trusted) => {
		const { events } = await runAcpResultTurn(
			"todo-facts",
			trusted ? { nativeCommandMode: "opencode" } : {},
		);
		const operations = events.flatMap((event) =>
			event.type === "operation" && event.payload.kind === "tool"
				? [event.payload]
				: [],
		);
		if (!trusted) {
			expect(operations).toEqual([]);
			return;
		}
		expect(operations.map((fact) => [fact.toolId, fact.phase])).toEqual([
			["TodoWrite", "started"],
			["TodoWrite", "failed"],
			["TodoWrite", "completed"],
		]);
		expect(operations[0]).toMatchObject({
			executionBoundary: "sandbox-local",
			startedAt: expect.any(String),
		});
		expect(operations[1]).toMatchObject({
			executionBoundary: "sandbox-local",
			failureCode: "operation_failed",
			finishedAt: expect.any(String),
		});
		expect(operations[1]).not.toHaveProperty("startedAt");
		expect(operations[1]).not.toHaveProperty("durationMs");
		expect(operations[1]?.operationRef).not.toBe(operations[0]?.operationRef);
		expect(operations[2]).toMatchObject({
			executionBoundary: "sandbox-local",
			operationRef: operations[0]?.operationRef,
			attemptRef: operations[0]?.attemptRef,
			startedAt: operations[0]?.startedAt,
			finishedAt: expect.any(String),
			durationMs: expect.any(Number),
		});
		expect(JSON.stringify(operations)).not.toContain("private synthetic task");
		expect(
			events.flatMap((event) =>
				event.type === "tool" && event.payload.name === "TodoWrite"
					? [event.payload.phase]
					: [],
			),
		).toEqual(["started", "failed", "completed"]);
	},
);

it("settles only started TodoWrite observations on native cancel and preserves the original journal", async () => {
	const { events } = await runAcpResultTurn("interrupted-todo", {
		nativeCommandMode: "opencode",
	});
	const facts = events.flatMap((event) =>
		event.type === "operation" &&
		event.payload.kind === "tool" &&
		event.payload.toolId === "TodoWrite"
			? [event.payload]
			: [],
	);
	expect(facts.map((fact) => fact.phase)).toEqual(["started", "unknown"]);
	expect(facts[1]).toMatchObject({
		executionBoundary: "sandbox-local",
		operationRef: facts[0]?.operationRef,
		attemptRef: facts[0]?.attemptRef,
		startedAt: facts[0]?.startedAt,
		failureCode: "recovery_unconfirmed",
	});
	expect(facts[1]).not.toHaveProperty("finishedAt");
	expect(facts[1]).not.toHaveProperty("durationMs");
});
