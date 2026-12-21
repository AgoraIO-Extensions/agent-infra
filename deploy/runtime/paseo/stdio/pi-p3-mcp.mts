import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isPaseoP3StdioDeclaration, paseoP3PiToolKey, paseoP3ServerName, paseoP3ToolAlias } from "./p3-launch.mjs";

type Pi = {
	getMcpServers(): readonly { name: string; config: { type?: string; command?: string; args?: string[]; env?: Record<string, string> } }[];
	getAllTools(): readonly { name: string; exposure?: string }[];
	setActiveTools(names: string[]): void;
	on(event: "before_agent_start", listener: () => Promise<void>): void;
	on(event: "tool_call", listener: (event: { toolName: string; parentToolCallId?: string }) => { block: true; reason: string } | undefined): void;
};

// Pi 0.99 hashes the suffix of the 65-character projection of the 36-character MCP alias.
function nativeTool(alias: string) {
	const qualified = `mcp__${paseoP3ServerName}__${alias}`;
	const suffix = createHash("sha256").update(`${paseoP3ServerName}\0${alias}`).digest("hex").slice(0, 8);
	return `${qualified.slice(0, 55)}_${suffix}`;
}

export default function selectPaseoP3Tools(pi: Pi) {
	const approved = new Set((process.env[paseoP3PiToolKey] ?? "").split(",")
		.filter((alias) => paseoP3ToolAlias.test(alias)).map(nativeTool));
	let active: string[] = [];
	pi.on("before_agent_start", async () => {
		active = [];
		pi.setActiveTools(active);
		const servers = pi.getMcpServers();
		if (!approved.size || servers.length !== 1 || servers[0]?.name !== paseoP3ServerName) return;
		const { type, command, args, env } = servers[0].config;
		if (!isPaseoP3StdioDeclaration({ [paseoP3ServerName]: { type: type ?? "stdio", command, args, env: env ?? {} } })) return;
		const signal = AbortSignal.timeout(2_000);
		while (!signal.aborted) {
			active = pi.getAllTools()
				.filter((tool) => tool.exposure !== "hidden" && approved.has(tool.name))
				.map((tool) => tool.name);
			if (active.length) break;
			await delay(15);
		}
		pi.setActiveTools(active);
	});
	pi.on("tool_call", ({ toolName, parentToolCallId }) => {
		if (parentToolCallId !== undefined || !active.includes(toolName))
			return { block: true, reason: "Tool unavailable in the p3 session" };
	});
}
