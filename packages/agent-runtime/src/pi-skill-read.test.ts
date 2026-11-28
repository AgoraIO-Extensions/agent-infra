import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import piSkillRead from "./pi-skill-read.js";
import { piPublishedSkillsPrefix } from "./pi-tools.js";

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
