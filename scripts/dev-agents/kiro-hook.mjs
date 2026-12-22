#!/usr/bin/env node

// Adapter for Kiro's PreToolUse command hooks. Kiro sends the hook payload on
// stdin and blocks the tool when this process exits with status 2. Shell
// commands are normalized to the same Bash payload consumed by guard.mjs so
// the Codex and Kiro roles share one policy implementation.

import { readFileSync } from "node:fs";
import { evaluate } from "./guard.mjs";
import { optionValues, shellCommands } from "./shell.mjs";

const ROLES = new Set(["reviewer", "verifier"]);
const SHELL_TOOLS = new Set(["Bash", "execute_bash", "shell"]);
const READ_ONLY_TOOLS = new Set([
	"fs_read",
	"file_search",
	"glob",
	"grep",
	"grep_search",
	"introspect",
	"knowledge",
	"list_directory",
	"load_resource",
	"read",
	"read_file",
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
const workflowMutation =
	"评审和验收会话不能重跑或取消 workflow run；请交原负责人处理。";

function ghArguments(argv) {
	const args = [];
	for (let index = 1; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "-R" || word === "--repo") {
			index += 1;
			continue;
		}
		if (word.startsWith("-R") || word.startsWith("--repo=")) continue;
		args.push(word);
	}
	return args;
}

function workflowMutationCommand(argv) {
	if (argv[0]?.split("/").at(-1) !== "gh") return false;
	const args = ghArguments(argv);
	if (args[0] === "run" && ["rerun", "cancel"].includes(args[1])) return true;
	if (args[0] !== "api") return false;
	const method = (
		optionValues(argv, ["-X", "--method"])[0] ?? "GET"
	).toUpperCase();
	const hasFields = argv.some((word) =>
		["-f", "-F", "--field", "--raw-field", "--input"].some(
			(name) => word === name || word.startsWith(`${name}=`),
		),
	);
	if (method === "GET" && !hasFields) return false;
	return argv.some((word) =>
		/\/actions\/runs(?:\/[^/]+)?\/?(?:rerun|cancel|force-cancel|rerun-failed-jobs)(?:[/?#]|$)/.test(
			word,
		),
	);
}

function workflowMutationInCommand(command) {
	const visit = (commands) =>
		commands.some(
			({ argv, script }) =>
				workflowMutationCommand(argv) || (script && visit(script)),
		);
	return visit(shellCommands(command));
}

export async function evaluateKiro(payload, role) {
	if (!ROLES.has(role))
		return "Kiro hook 必须由 reviewer 或 verifier 角色配置调用。";
	const event =
		typeof payload?.hook_event_name === "string"
			? payload.hook_event_name.toLowerCase()
			: "";
	if (event !== "pretooluse") return invalidEvent;

	const tool = String(payload?.tool_name ?? "");
	if (tool === "execute_pwsh") return unsupportedPowerShell;
	if (SHELL_TOOLS.has(tool)) {
		const command = payload?.tool_input?.command;
		if (typeof command !== "string")
			return "Kiro shell 工具缺少可检查的 command，已阻止执行。";
		if (workflowMutationInCommand(command)) return workflowMutation;
		return evaluate(
			{
				...payload,
				tool_name: "Bash",
				tool_input: { ...payload.tool_input, command },
				agent_type: role,
			},
			{},
		);
	}
	if (role === "verifier" && WRITE_TOOLS.has(tool)) return acceptanceReadOnly;
	if (READ_ONLY_TOOLS.has(tool)) return null;
	return unknownTool;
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
	try {
		const role = process.argv[2] ?? "";
		const result = await runHook(readFileSync(0, "utf8"), role);
		if (result.blocked) {
			process.stderr.write(`${result.reason}\n`);
			process.exitCode = 2;
		}
	} catch (error) {
		process.stderr.write(
			`Kiro hook failed closed: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 2;
	}
}
