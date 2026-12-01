import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import piSkillRead from "./pi-skill-read.js";
import { piPublishedSkillsPrefix } from "./pi-tools.js";

it.each([false, true])(
	"reads a workspace image natively through the SDK extension (published Skill: %s)",
	async (published) => {
		const workspace = await realpath(
			await mkdtemp(join(tmpdir(), "pi-sdk-image-")),
		);
		const image =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwa9gBAAJeAW952qnkAAAAAElFTkSuQmCC";
		const fetcher = vi.fn<typeof fetch>();
		try {
			await writeFile(join(workspace, "chart"), Buffer.from(image, "base64"));
			vi.stubEnv(
				"AGENT_INFRA_PI_SKILL_READER",
				published ? "http://127.0.0.1:31000/pi/skill-read" : undefined,
			);
			vi.stubEnv("AGENT_INFRA_PI_MODEL_TOKEN", "fixture-only");
			vi.stubEnv("AGENT_INFRA_PI_WORKSPACE", workspace);
			vi.stubEnv("AGENT_INFRA_PI_WORKSPACE_READ", "true");
			vi.stubGlobal("fetch", fetcher);
			const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
			piSkillRead({ registerTool } as unknown as ExtensionAPI);
			const tool = registerTool.mock.calls[0]?.[0];
			if (!tool) throw Error("Expected registered native tool");
			const result = await tool.execute(
				"workspace-call",
				{ path: "chart" },
				undefined,
				undefined,
				{ cwd: workspace, model: { input: ["text", "image"] } } as Parameters<
					typeof tool.execute
				>[4],
			);
			expect(result.content).toContainEqual({
				type: "image",
				mimeType: "image/png",
				data: image,
			});
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			await rm(workspace, { recursive: true, force: true });
		}
	},
);

it("routes Pi's @ reference to the existing published Skill reader using the normalized path and original call", async () => {
	const path = `${piPublishedSkillsPrefix}weekly/SKILL.md`;
	const target = "http://127.0.0.1:31000/pi/skill-read";
	vi.stubEnv("AGENT_INFRA_PI_SKILL_READER", target);
	vi.stubEnv("AGENT_INFRA_PI_MODEL_TOKEN", "fixture-only");
	vi.stubEnv("AGENT_INFRA_PI_WORKSPACE", "/workspace");
	vi.stubEnv("AGENT_INFRA_PI_WORKSPACE_READ", "true");
	const fetcher = vi.fn<typeof fetch>(
		async () => new Response("private fixture"),
	);
	vi.stubGlobal("fetch", fetcher);
	const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
	try {
		piSkillRead({ registerTool } as unknown as ExtensionAPI);
		const tool = registerTool.mock.calls[0]?.[0];
		if (!tool) throw Error("Expected registered native tool");
		const result = await tool.execute(
			"original-call",
			{ path: `@${path}` },
			undefined,
			undefined,
			{ cwd: "/workspace" } as Parameters<typeof tool.execute>[4],
		);
		expect(result.content).toContainEqual({
			type: "text",
			text: "private fixture",
		});
		expect(fetcher).toHaveBeenCalledExactlyOnceWith(
			target,
			expect.objectContaining({
				body: path,
				headers: expect.objectContaining({
					"x-agent-infra-pi-read-call": createHash("sha256")
						.update("original-call")
						.digest("hex"),
				}),
			}),
		);
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
});

it("offers native listing, file search and edits in the ordinary workspace", async () => {
	const workspace = await realpath(
		await mkdtemp(join(tmpdir(), "pi-workspace-files-")),
	);
	const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
	try {
		vi.stubEnv("AGENT_INFRA_PI_WORKSPACE", workspace);
		vi.stubEnv("AGENT_INFRA_PI_WORKSPACE_READ", "true");
		vi.stubEnv("AGENT_INFRA_PI_WORKSPACE_FILES", "");
		piSkillRead({ registerTool } as unknown as ExtensionAPI);
		expect(registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
			"read",
		]);
		registerTool.mockClear();
		vi.stubEnv("AGENT_INFRA_PI_WORKSPACE_FILES", "true");
		piSkillRead({ registerTool } as unknown as ExtensionAPI);
		expect(registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
			"read",
			"write",
			"edit",
			"ls",
			"find",
			"grep",
		]);
		const ls = registerTool.mock.calls.find(
			([tool]) => tool.name === "ls",
		)?.[0];
		if (!ls) throw new Error("Missing native ls");
		const grep = registerTool.mock.calls.find(
			([tool]) => tool.name === "grep",
		)?.[0];
		if (!grep) throw new Error("Missing native grep");
		await writeFile(join(workspace, "weekly-report.md"), "personal");
		const list = (path: string) =>
			ls.execute("list-call", { path }, undefined, undefined, {
				cwd: workspace,
			} as Parameters<typeof ls.execute>[4]);
		const result = await list(".");
		expect(result.content).toEqual([
			{ type: "text", text: "weekly-report.md" },
		]);
		await expect(list("..")).rejects.toThrow();
		const searched = await grep.execute(
			"grep-call",
			{ pattern: "personal" },
			undefined,
			undefined,
			{ cwd: workspace } as Parameters<typeof grep.execute>[4],
		);
		expect(JSON.stringify(searched.content)).toContain("personal");
	} finally {
		vi.unstubAllEnvs();
		await rm(workspace, { recursive: true, force: true });
	}
});
