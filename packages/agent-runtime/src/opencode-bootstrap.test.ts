import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	browserConformanceBinding,
	browserConformanceCapability,
} from "./browser-conformance.test-support.js";
import * as messages from "./messages-model-transport.js";
import {
	type OpenCodeRuntimeOptions,
	openCodeNativeSkillPrompt,
	openCodeSearchAllowed,
	openCodeSnapshotPermissionRules,
	resolveOpenCodeSkillHome,
	validateOpenCodeRuntimeOptions,
} from "./opencode-bootstrap.js";
import {
	OPENCODE_NATIVE_PROVENANCE,
	supportsProtectedOpenCodeMcpTransport,
} from "./opencode-installation.js";
import { createPaseoModelAuthorizer } from "./paseo-model-request.js";
import * as native from "./paseo-native-session.js";
import * as pod from "./paseo-pod.js";
import { openPaseoRuntime } from "./paseo-runtime.js";
import { SessionRuntimeDriver } from "./session-runtime-driver.js";

vi.mock("./opencode-installation.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./opencode-installation.js")>()),
	verifyOpenCodeInstallation: vi.fn(async () => undefined),
}));

const option = {
	modelOptionId: "primary",
	model: "claude-opus-5",
	reasoningLevels: ["high"],
	endpoint: "https://models.example.test/v1",
	authentication: "bearer" as const,
};

function options(
	override: Partial<OpenCodeRuntimeOptions> = {},
): OpenCodeRuntimeOptions {
	return {
		path: "/tmp/opencode-driver",
		executable: "/opt/opencode/bin/opencode",
		configVersion: "configuration-v4",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [option],
		...override,
	};
}

it("pins OpenCode to the Generic ACP protected transport", () => {
	expect(supportsProtectedOpenCodeMcpTransport()).toBe(true);
	expect(OPENCODE_NATIVE_PROVENANCE.nativeVersion).toBe("1.19.6");
	expect(OPENCODE_NATIVE_PROVENANCE.sdkVersion).toBe("1.4.0");
});

it("allows only verified snapshot roots in OpenCode external-directory permission", () => {
	expect(
		openCodeSnapshotPermissionRules([
			"/opt/agent/workspaces/env",
			"/opt/agent/workspaces/repo",
		]),
	).toEqual({
		"/opt/agent/workspaces/env": "allow",
		"/opt/agent/workspaces/env/**": "allow",
		"/opt/agent/workspaces/repo": "allow",
		"/opt/agent/workspaces/repo/**": "allow",
	});
	expect(
		openCodeSnapshotPermissionRules(["/opt/agent/workspaces/repo/"]),
	).toEqual({
		"/opt/agent/workspaces/repo": "allow",
		"/opt/agent/workspaces/repo/**": "allow",
	});
	expect(openCodeSnapshotPermissionRules([])).toEqual({});
});

it("rejects keyless OpenCode startup without Host authorization", () => {
	expect(() => validateOpenCodeRuntimeOptions(options())).toThrow(
		"RUNTIME_CONFIGURATION_INVALID",
	);
});

it("accepts keyless OpenCode startup with Host authorization", () => {
	expect(() =>
		validateOpenCodeRuntimeOptions(
			options({ authorizeModelAction: async () => ({ relayKey: "key" }) }),
		),
	).not.toThrow();
});

it("retains static credential validation for legacy OpenCode options", () => {
	expect(() =>
		validateOpenCodeRuntimeOptions(
			options({
				configVersion: "configuration-v3",
				modelOptions: [{ ...option, credential: "static-model-key-012345" }],
			}),
		),
	).not.toThrow();
});

it("uses the verified Applied root as the private OpenCode Skill home", () => {
	const skillDirectory = {
		nativeRoot: "/opt/agent-infra-skill-hub",
		generationId: "a".repeat(64),
		findSkills: () => [],
		readSkill: async () => new Uint8Array(),
	};
	expect(resolveOpenCodeSkillHome("/tmp/session", skillDirectory)).toBe(
		"/opt/agent-infra-skill-hub",
	);
	expect(resolveOpenCodeSkillHome("/tmp/session")).toBe("/tmp/session/home");
});

it("maps a verified Applied Skill to a bounded OpenCode slash prompt", () => {
	expect(
		openCodeNativeSkillPrompt("workspace-summary", "summarize files"),
	).toBe("/workspace-summary summarize files");
	expect(
		openCodeNativeSkillPrompt("workspace-summary", "summarize src/project.ts"),
	).toBe("/workspace-summary summarize src/project.ts");
	expect(openCodeNativeSkillPrompt("workspace-summary", "")).toBe(
		"/workspace-summary",
	);
	for (const parameters of [
		"summarize\nfiles",
		"summarize\tfiles",
		"summarize\u0000files",
		"summarize\u0085files",
		"summarize\u009bfiles",
		"/other-skill",
		"/tmp/secret",
		"../outside",
		"..\\outside",
		"a://external.example",
		"https://external.example/target",
		"inspect https://external.example/target",
	])
		expect(() =>
			openCodeNativeSkillPrompt("workspace-summary", parameters),
		).toThrow("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
	expect(() => openCodeNativeSkillPrompt("../outside", "summarize")).toThrow(
		"RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
	);
	expect(() =>
		openCodeNativeSkillPrompt("https://caller.example/skill", "summarize"),
	).toThrow("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
	expect(() =>
		openCodeNativeSkillPrompt("workspace-summary", "\ud800"),
	).toThrow("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
	expect(() =>
		openCodeNativeSkillPrompt("workspace-summary", "x".repeat(16 * 1024)),
	).toThrow("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
});

// #3217：OpenCode 的 glob 与 grep 只在本 Conversation 工作区内授权。
it("authorizes OpenCode search only inside the Conversation workspace", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "opencode-search-")),
	);
	const workspace = join(root, "workspace");
	const outside = join(root, "outside");
	await mkdir(join(workspace, "src"), { recursive: true });
	await mkdir(outside);
	await symlink(outside, join(workspace, "escape"));
	try {
		for (const input of [
			{ pattern: "**/*.ts" },
			{ pattern: "*.md", path: "src" },
			{ pattern: "*", path: workspace },
			{ pattern: "TODO\\(", include: "*.ts", path: join(workspace, "src") },
		])
			expect(await openCodeSearchAllowed(workspace, input)).toBe(true);
		for (const input of [
			undefined,
			{},
			{ pattern: "*", path: outside },
			{ pattern: "*", path: ".." },
			{ pattern: "*", path: "escape" },
			{ pattern: `${outside}/*` },
			{ pattern: "../outside/*" },
			{ pattern: "x", include: "../**" },
			{ pattern: "x", include: "/etc/*" },
			{ pattern: "x", path: "/proc" },
			{ pattern: "a\0b" },
		])
			expect(await openCodeSearchAllowed(workspace, input)).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it.each([true, false])(
	"the OpenCode Paseo launch closes its execution gateway when its prompt settles (success=%s)",
	async (success) => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "opencode-gateway-lifetime-")),
		);
		const getOptions = vi.spyOn(SessionRuntimeDriver, "open");
		const companion = vi.spyOn(pod, "openPiPodDaemon").mockResolvedValue({
			close: async () => {},
			exited: new Promise<void>(() => {}),
			socketPath: join(root, "test.sock"),
			password: "test",
			writeOpenCodeInstructions: async () => {},
		});
		const model = vi
			.spyOn(native, "openPaseoNativeSession")
			.mockImplementation(async ({ close }) => ({
				nativeId: "paseo:test",
				select: async () => {},
				cancel: async () => {},
				close,
				handleCancellationStreamLoss: async () => false,
				hasConfirmedCodexStop: () => false,
				prompt: async () => {
					if (!success) throw new Error("cancelled");
					return { stopReason: "stop" };
				},
			}));
		const closeBrowser = vi.fn(async () => {});
		const driver = await openPaseoRuntime(
			"opencode",
			options({
				path: root,
				authorizeModelAction: async () => ({
					relayKey: "synthetic",
					revalidate() {},
				}),
				authorizeToolAction: async () => ({ revalidate() {} }),
				browserCapability: browserConformanceCapability,
			}),
		);
		try {
			const open = getOptions.mock.calls[0]?.[0].openSession;
			if (!open) throw new Error("missing native session");
			const browser = {
				binding: {
					...browserConformanceBinding,
					imageDigest: browserConformanceCapability.provenance.imageDigest,
				},
				capabilityVersion: browserConformanceCapability.capabilityVersion,
				close: closeBrowser,
				executeTool: async () => {
					throw new Error("unused");
				},
			};
			const supportsInput = getOptions.mock.calls[0]?.[0].supportsInput;
			const attachment = { attachments: ["file-1"] };
			expect(supportsInput?.(attachment, undefined, browser)).toBe(true);
			expect(supportsInput?.(attachment, undefined)).toBe(false);
			expect(
				supportsInput?.(attachment, undefined, {
					...browser,
					isCurrent: () => false,
				}),
			).toBe(false);
			expect(
				supportsInput?.({ text: "hello", attachments: [] }, undefined),
			).toBe(true);
			const handle = await open({
				directory: root,
				cwd: root,
				executionId: "e1",
				runtimeSessionRef: "test",
				ordinaryTurn: true,
				selection: {
					schemaVersion: 1,
					modelOptionId: "primary",
					reasoningLevel: "high",
				},
				admit: async () => {},
				update: async () => {},
				recordOperationFact: async () => {},
				browser,
			});
			try {
				const permit = companion.mock.calls[0]?.[0].browser;
				if (!permit) throw new Error("missing permit");
				const endpoint = `http://127.0.0.1:${permit.port}/mcp`;
				expect((await fetch(endpoint)).status).toBe(401);
				if (success) await handle.prompt("ready");
				else await expect(handle.prompt("ready")).rejects.toThrow("cancelled");
				await expect(fetch(endpoint)).rejects.toThrow();
				expect(closeBrowser).toHaveBeenCalledOnce();
			} finally {
				await handle.close();
			}
		} finally {
			model.mockRestore();
			companion.mockRestore();
			getOptions.mockRestore();
			await driver.close();
			await rm(root, { recursive: true, force: true });
		}
	},
);

it("uses the first-request authorization when reopening an OpenCode companion", async () => {
	const root = await mkdtemp(join(tmpdir(), "opencode-paseo-reopen-"));
	const initial = vi.fn(async () => ({
		relayKey: "renewed",
		revalidate: vi.fn(),
	}));
	const ordinary = vi.fn(async () => ({
		relayKey: "current",
		revalidate: vi.fn(),
	}));
	const sessions = vi.spyOn(SessionRuntimeDriver, "open");
	const boundary = new Error("transport captured");
	const transport = vi
		.spyOn(messages, "openRuntimeMessagesTransport")
		.mockRejectedValueOnce(boundary);
	const driver = await openPaseoRuntime(
		"opencode",
		options({
			path: root,
			authorizeInitialModelAction: initial,
			authorizeModelAction: ordinary,
		}),
	);
	try {
		const open = sessions.mock.calls[0]?.[0].openSession;
		if (!open) throw new Error("missing session factory");
		await expect(
			open({
				nativeId: "paseo:session",
				runtimeSessionRef: "session",
				executionId: "resumed-execution",
				selection: {
					schemaVersion: 1,
					modelOptionId: "primary",
					reasoningLevel: "high",
				},
				cwd: root,
				directory: root,
				admit: async () => {},
				update: async () => {},
				recordOperationFact: async () => {},
				modelFact: () => ({
					configVersion: "v4",
					modelId: option.model,
					modelOptionId: "primary",
					reasoningLevel: "high",
				}),
			}),
		).rejects.toBe(boundary);
		const request = transport.mock.calls[0]?.[0].openRequest;
		if (!request) throw new Error("missing model requests");
		await expect((await request("main")).resolveCredential?.()).resolves.toBe(
			"renewed",
		);
		await expect((await request("main")).resolveCredential?.()).resolves.toBe(
			"current",
		);
		const original = expect.objectContaining({
			kind: "model",
			nativeSessionRef: "session",
			executionId: "resumed-execution",
		});
		expect(initial).toHaveBeenCalledExactlyOnceWith(original);
		expect(ordinary).toHaveBeenCalledExactlyOnceWith(original);
	} finally {
		transport.mockRestore();
		sessions.mockRestore();
		await driver.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("retries initial authorization after denial and switches only after success", async () => {
	const grant = { relayKey: "cold", revalidate: vi.fn() };
	const initial = vi
		.fn()
		.mockRejectedValueOnce(new Error("denied"))
		.mockResolvedValueOnce(undefined)
		.mockResolvedValue(grant);
	const ordinary = vi.fn().mockResolvedValue({ relayKey: "warm" });
	const action = {
		nativeSessionRef: "session",
		executionId: "execution",
		runtimeOperationId: "runtime",
		operationRef: "model",
		attemptRef: "attempt",
		kind: "model",
	} as const;
	const authorize = createPaseoModelAuthorizer(initial, ordinary);
	await expect(authorize(action)).rejects.toThrow("denied");
	await expect(authorize(action)).resolves.toBeUndefined();
	await expect(authorize(action)).resolves.toEqual(grant);
	await expect(authorize(action)).resolves.toEqual({ relayKey: "warm" });
	await expect(
		createPaseoModelAuthorizer(undefined, ordinary)(action),
	).resolves.toEqual({ relayKey: "warm" });
	expect(initial).toHaveBeenCalledTimes(3);
	expect(ordinary).toHaveBeenCalledTimes(2);
});
