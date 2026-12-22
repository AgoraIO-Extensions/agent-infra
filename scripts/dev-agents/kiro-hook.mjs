#!/usr/bin/env node

// Adapter for Kiro's PreToolUse command hooks. Kiro sends the hook payload on
// stdin and blocks the tool when this process exits with status 2. Shell
// commands are normalized to the same Bash payload consumed by guard.mjs so
// the Codex and Kiro roles share one policy implementation.

import { readFileSync } from "node:fs";
import { evaluate } from "./guard.mjs";
import { workflowPathOfRun } from "./hook.mjs";

const ROLES = new Set(["reviewer", "verifier"]);
const SHELL_TOOLS = new Set(["Bash", "execute_bash", "shell"]);
const READ_ONLY_TOOLS = new Set([
	"fs_read",
	"glob",
	"grep",
	"introspect",
	"knowledge",
	"load_resource",
	"read",
	"report",
	"thinking",
	"todo",
]);
const WRITE_TOOLS = new Set([
	"write",
	"fs_write",
	"fs_append",
	"str_replace",
	"delete_file",
]);

export const acceptanceReadOnly =
	"验收会话只允许只读检查，不能修改代码或 Git 工作区。";
const unsupportedPowerShell =
	"Kiro hook 暂不支持 execute_pwsh，已拒绝执行；请使用受支持的 shell 工具。";
const unknownTool = "Kiro hook 收到未知工具载荷，已拒绝执行。";
const invalidEvent =
	"Kiro hook 只处理 PreToolUse 事件，缺少或不支持的事件已拒绝执行。";

export async function evaluateKiro(
	payload,
	role,
	context = { workflowPathOfRun },
) {
	if (!ROLES.has(role))
		return "Kiro hook 必须由 reviewer 或 verifier 角色配置调用。";
	const event =
		typeof payload?.hook_event_name === "string"
			? payload.hook_event_name.toLowerCase()
			: "";
	if (event !== "pretooluse") return invalidEvent;

	const tool = String(payload?.tool_name ?? "");
	const evaluationContext =
		context && typeof context.workflowPathOfRun === "function"
			? context
			: { workflowPathOfRun };
	if (tool === "execute_pwsh") return unsupportedPowerShell;
	if (SHELL_TOOLS.has(tool)) {
		const command = payload?.tool_input?.command;
		if (typeof command !== "string")
			return "Kiro shell 工具缺少可检查的 command，已阻止执行。";
		return evaluate(
			{
				...payload,
				tool_name: "Bash",
				tool_input: { ...payload.tool_input, command },
				agent_type: role,
			},
			evaluationContext,
		);
	}
	if (role === "verifier" && WRITE_TOOLS.has(tool)) return acceptanceReadOnly;
	if (READ_ONLY_TOOLS.has(tool)) return null;
	return unknownTool;
}

export async function runHook(input, role, context) {
	let payload;
	try {
		payload = JSON.parse(input);
	} catch {
		return {
			blocked: true,
			reason: "Kiro hook 收到的 PreToolUse payload 不是有效 JSON。",
		};
	}
	const reason = await evaluateKiro(payload, role, context);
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
