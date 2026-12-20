import { expect, it, vi } from "vitest";
import * as fixedSkill from "./paseo-fixed-skill.js";
import { openPaseoRuntime } from "./paseo-runtime.js";
import { piNativeSkillArguments } from "./pi-bootstrap.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

it("keeps Pi Skills disabled without a trusted directory", () => {
	expect(piNativeSkillArguments(undefined)).toEqual(["--no-skills"]);
});

it("uses only projection-derived explicit Skill entry paths", () => {
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		findSkills: () => [],
		nativeSkillPaths: () => [
			"/opt/agent-infra-skill-hub/.agents/skills/workspace-summary/SKILL.md",
		],
		readSkill: async () => new Uint8Array(),
	};
	expect(piNativeSkillArguments(directory)).toEqual([
		"--no-skills",
		"--skill",
		"/opt/agent-infra-skill-hub/.agents/skills/workspace-summary/SKILL.md",
	]);
});

it("enables Skill commands only when explicit Skill arguments are present", () => {
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		findSkills: () => [],
		nativeSkillPaths: () => [
			"/opt/agent-infra-skill-hub/.agents/skills/workspace-summary/SKILL.md",
		],
		readSkill: async () => new Uint8Array(),
	};
	expect(piNativeSkillArguments(undefined).includes("--skill")).toBe(false);
	expect(piNativeSkillArguments(directory).includes("--skill")).toBe(true);
});

it("fails closed for duplicate or caller-shaped native Skill paths", () => {
	for (const path of [
		"/tmp/skill.md",
		"/opt/.agents/skills/../outside/SKILL.md",
	])
		expect(() =>
			piNativeSkillArguments({
				generationId: "a".repeat(64),
				findSkills: () => [],
				nativeSkillPaths: () => [path],
				readSkill: async () => new Uint8Array(),
			}),
		).toThrow("RUNTIME_SKILL_DIRECTORY_UNAVAILABLE");
	expect(() =>
		piNativeSkillArguments({
			generationId: "a".repeat(64),
			findSkills: () => [],
			nativeSkillPaths: () => [
				"/opt/.agents/skills/a/SKILL.md",
				"/opt/.agents/skills/a/SKILL.md",
			],
			readSkill: async () => new Uint8Array(),
		}),
	).toThrow("RUNTIME_SKILL_DIRECTORY_UNAVAILABLE");
});

async function verifyTextOnlyPiSdk(candidate: boolean) {
	const { mkdtemp, realpath, readFile, rm, symlink } = await import(
		"node:fs/promises"
	);
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "pi-sdk-bootstrap-")),
	);
	const discover = vi.fn(() => {
		throw new Error("native Skill discovery unavailable");
	});
	const inventory = vi.fn(() => {
		throw new Error("old Skill catalog consulted");
	});
	const authorizeInitial = vi.fn(async () => undefined);
	const verifyFixed = vi.spyOn(fixedSkill, "verifyPaseoFixedSkill");
	if (candidate)
		verifyFixed.mockRejectedValueOnce(
			new Error("RUNTIME_PASEO_FIXED_SKILL_INVALID"),
		);
	const authorizeOrdinary = vi.fn(async () => ({
		relayKey: "ordinary-test-key",
		revalidate: vi.fn(),
	}));
	const podModule = await import("./paseo-pod.js");
	const companion = vi
		.spyOn(podModule, "openPiPodDaemon")
		.mockImplementation(async (input) => {
			for (const name of ["settings.json", "models.json"])
				await expect(
					readFile(join(root, "config", name)),
				).rejects.toMatchObject({
					code: "ENOENT",
				});
			expect(input).toMatchObject({
				sessionRef: "ref",
				model: "test",
				effort: "high",
				levels: ["high"],
				piSkills: false,
				piWorkspaceRead: false,
				piWorkspaceFiles: false,
				endpoint: expect.stringMatching(/^http:\/\/127[.]0[.]0[.]1:[0-9]+$/),
				proxyToken: expect.stringMatching(/^[0-9a-f]{64}$/),
			});
			expect(input.browser).toBeUndefined();
			const response = await fetch(new URL("/v1/messages", input.endpoint), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": input.proxyToken,
				},
				body: JSON.stringify({
					model: input.model,
					max_tokens: 128,
					stream: true,
					output_config: { effort: input.effort },
					thinking: { type: "adaptive" },
					messages: [{ role: "user", content: "test" }],
				}),
			});
			expect(response.ok).toBe(false);
			await response.text();
			throw new Error("stopped before daemon creation");
		});
	const { SessionRuntimeDriver } = await import("./session-runtime-driver.js");
	const factory = vi.spyOn(SessionRuntimeDriver, "open");
	try {
		const options = {
			path: root,
			...(candidate && {
				stdioCandidate: {
					provider: "pi" as const,
					sha256: "a".repeat(64),
					validUntil: Date.now() + 60_000,
					sourceCommit: "1".repeat(40),
				},
				deploymentSkillScope: "agent-a:conversation-a",
			}),
			configVersion: "c",
			defaultModelOptionId: "m",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "m",
					model: "test",
					reasoningLevels: ["high"],
					endpoint: "https://example.test",
					authentication: "api-key",
				},
			],
			authorizeInitialModelAction: authorizeInitial,
			authorizeModelAction: authorizeOrdinary,
			skillDirectory: {
				generationId: "a".repeat(64),
				findSkills: inventory,
				readSkill: async () => new Uint8Array(),
				nativeSkillPaths: discover,
			},
		} as const;
		if (candidate) {
			await expect(openPaseoRuntime("pi", options)).rejects.toThrow(
				"RUNTIME_PASEO_FIXED_SKILL_INVALID",
			);
			expect(factory).not.toHaveBeenCalled();
		}
		verifyFixed.mockResolvedValueOnce({
			template: "pi",
			sourceRevision: "1".repeat(40),
		} as Awaited<ReturnType<typeof fixedSkill.verifyPaseoFixedSkill>>);
		const runtime = await openPaseoRuntime("pi", options);
		if (candidate)
			expect(verifyFixed.mock.calls).toEqual([
				["pi", "1".repeat(40)],
				["pi", "1".repeat(40)],
			]);
		else expect(verifyFixed).not.toHaveBeenCalled();
		try {
			const open = factory.mock.calls[0]?.[0].openSession;
			if (!open) throw new Error("Pi SDK session factory missing");
			for (const nativeId of [undefined, "paseo:ref"]) {
				const session = {
					nativeId,
					...(candidate && {
						paseoProviderSession: {
							expected: nativeId
								? { provider: "pi" as const, sessionId: "native-pi" }
								: undefined,
							bind: vi.fn(),
						},
					}),
					directory: root,
					cwd: join(root, "workspace"),
					runtimeSessionRef: "ref",
					executionId: "execution",
					connectionReference: {
						agentId: "agent-a",
						conversationId: "conversation-a",
						executionId: "execution",
						sessionGeneration: 1,
					},
					recordOperationFact: vi.fn(),
					modelFact: () => ({
						configVersion: "c",
						modelOptionId: "m",
						modelId: "test",
						reasoningLevel: "high",
					}),
					selection: {
						schemaVersion: 1 as const,
						modelOptionId: "m",
						reasoningLevel: "high",
					},
					admit: vi.fn(),
					update: vi.fn(),
				};
				if (candidate && nativeId) {
					const before = companion.mock.calls.length;
					await expect(
						open({ ...session, paseoProviderSession: undefined }),
					).rejects.toThrow("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
					expect(companion.mock.calls).toHaveLength(before);
				}
				await expect(open(session)).rejects.toThrow(
					"stopped before daemon creation",
				);
				const input = companion.mock.lastCall?.[0];
				if (!input) throw new Error("Pi companion permit missing");
				await expect(fetch(input.endpoint)).rejects.toThrow("fetch failed");
				if (!nativeId) {
					const memory = join(root, "workspace", ".memory");
					await rm(memory, { recursive: true });
					await symlink(root, memory);
					await expect(open(session)).rejects.toThrow(
						"RUNTIME_CONFIGURATION_INVALID",
					);
					await rm(memory);
				}
			}
			expect(companion).toHaveBeenCalledTimes(2);
			expect(authorizeInitial).toHaveBeenCalledTimes(2);
			expect(authorizeOrdinary).not.toHaveBeenCalled();
			expect(discover).not.toHaveBeenCalled();
			expect(inventory).not.toHaveBeenCalled();
		} finally {
			await runtime.close();
		}
	} finally {
		verifyFixed.mockRestore();
		vi.restoreAllMocks();
		await rm(root, { recursive: true, force: true });
	}
}

it("prepares text-only Pi SDK companion", () => verifyTextOnlyPiSdk(false));

it("prepares the Pi SDK candidate without consulting the old Skill catalog", () =>
	verifyTextOnlyPiSdk(true));

it("launches the Pi SDK with only the browser operations verified for this execution and its report writer", async () => {
	const { mkdtemp, realpath, rm } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { browserConformanceCapability, browserConformanceBinding } =
		await import("./browser-conformance.test-support.js");
	const capability = {
		...browserConformanceCapability,
		operations: [
			"navigate",
			"observe",
			"interact",
		] as typeof browserConformanceCapability.operations,
	};
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-sdk-browser-")));
	const daemon = await import("./paseo-pod.js");
	const launch = vi
		.spyOn(daemon, "openPiPodDaemon")
		.mockImplementation(async (input) => {
			expect(input.browser).toMatchObject({
				operations: expect.arrayContaining(["navigate", "observe", "interact"]),
			});
			expect(input.piWorkspaceFiles).toBe(false);
			throw new Error("verified SDK launch");
		});
	const { SessionRuntimeDriver } = await import("./session-runtime-driver.js");
	const factory = vi.spyOn(SessionRuntimeDriver, "open");
	let current: typeof capability | undefined = capability;
	const runtime = await openPaseoRuntime("pi", {
		path: root,
		configVersion: "c",
		defaultModelOptionId: "m",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "m",
				model: "test",
				reasoningLevels: ["high"],
				endpoint: "https://example.test",
				authentication: "api-key",
			},
		],
		authorizeModelAction: vi.fn(),
		authorizeToolAction: vi.fn(),
		browserCapability: () => current,
	});
	try {
		const open = factory.mock.calls[0]?.[0].openSession;
		if (!open) throw new Error("Pi SDK session factory missing");
		const session = {
			directory: root,
			cwd: join(root, "workspace"),
			runtimeSessionRef: "ref",
			executionId: "execution-1",
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "m",
				reasoningLevel: "high",
			},
			admit: vi.fn(),
			update: vi.fn(),
			recordOperationFact: vi.fn(),
			browser: {
				binding: {
					...browserConformanceBinding,
					imageDigest: capability.provenance.imageDigest,
				},
				capabilityVersion: capability.capabilityVersion,
				executeTool: vi.fn(),
			},
		};
		await expect(open(session)).rejects.toThrow("verified SDK launch");
		current = undefined;
		await expect(open(session)).rejects.toThrow(
			"RUNTIME_BROWSER_MCP_UNAVAILABLE",
		);
		expect(launch).toHaveBeenCalledOnce();
	} finally {
		await runtime.close();
		vi.restoreAllMocks();
		await rm(root, { recursive: true, force: true });
	}
});

it("enables only the native reader for a bound workspace without deployment Skills", async () => {
	const { piPodArguments } = await import("./paseo-pod.js");
	const ordinary = await piPodArguments([], undefined, true);
	expect(ordinary).toContain("--no-builtin-tools");
	expect(ordinary).not.toContain("--no-tools");
	expect(ordinary).not.toContain("--skill");
	expect(ordinary.filter((argument) => argument.endsWith(".mjs"))).toHaveLength(
		1,
	);
	expect(await piPodArguments([])).toContain("--no-tools");
});
