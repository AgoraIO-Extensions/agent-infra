#!/usr/bin/env node

// Adapter for Kiro's PreToolUse command hooks. Kiro sends the hook payload on
// stdin and blocks the tool when this process exits with status 2. Shell
// commands are normalized to the same Bash payload consumed by guard.mjs so
// the Codex and Kiro roles share one policy implementation.

import { readFileSync } from "node:fs";
import { evaluate } from "./guard.mjs";

const ROLES = new Set(["reviewer", "verifier"]);
const SHELL_TOOLS = new Set(["Bash", "execute_bash", "execute_pwsh", "shell"]);
const WRITE_TOOLS = new Set([
	"fs_write",
	"fs_append",
	"str_replace",
	"delete_file",
]);

export const acceptanceReadOnly =
	"验收会话只允许只读检查，不能修改代码或 Git 工作区。";

export async function evaluateKiro(payload, role) {
	if (!ROLES.has(role))
		return "Kiro hook 必须由 reviewer 或 verifier 角色配置调用。";
	if (payload?.hook_event_name && payload.hook_event_name !== "PreToolUse")
		return null;

	const tool = String(payload?.tool_name ?? "");
	if (SHELL_TOOLS.has(tool)) {
		const command = payload?.tool_input?.command;
		if (typeof command !== "string")
			return "Kiro shell 工具缺少可检查的 command，已阻止执行。";
		return evaluate({
			...payload,
			tool_name: "Bash",
			tool_input: { ...payload.tool_input, command },
			agent_type: role,
		});
	}
	if (role === "verifier" && WRITE_TOOLS.has(tool)) return acceptanceReadOnly;
	return null;
}

export async function runHook(input, role) {
	let payload;
	try {
		payload = JSON.parse(input);
	} catch {
		return {
			blocked: true,
			reason: "Kiro hook 收到的 PreToolUse payload 不是有效 JSON。",
		};
	}
	const reason = await evaluateKiro(payload, role);
	return { blocked: Boolean(reason), reason };
}

if (process.argv[1]?.endsWith("/kiro-hook.mjs")) {
	const role = process.argv[2] ?? "";
	const result = await runHook(readFileSync(0, "utf8"), role);
	if (result.blocked) {
		process.stderr.write(`${result.reason}\n`);
		process.exitCode = 2;
	}
}
