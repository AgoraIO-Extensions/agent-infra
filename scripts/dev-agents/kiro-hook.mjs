#!/usr/bin/env node

// Adapter for Kiro's PreToolUse command hooks. Kiro sends the hook payload on
// stdin and blocks the tool when this process exits with status 2. Shell
// commands are normalized to the same Bash payload consumed by guard.mjs so
// the Codex and Kiro roles share one policy implementation.

import { readFileSync } from "node:fs";
import { deployCommandAllowed, isDeployWorkflow } from "./guard.mjs";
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
const ghWriteDenied =
	"Kiro 会话拒绝未明确允许的 GitHub 写操作，包括部署写入；请交原负责人处理。";

const GH_READ_COMMANDS = new Map([
	["issue", new Set(["list", "view"])],
	["label", new Set(["list"])],
	["pr", new Set(["checks", "diff", "list", "status", "view"])],
	["release", new Set(["list", "view"])],
	["repo", new Set(["view"])],
	["run", new Set(["list", "view"])],
	["workflow", new Set(["list", "view"])],
]);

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

function optionValue(argv, names) {
	return optionValues(argv, names)[0] ?? "";
}

function firstPositional(argv, start = 1) {
	for (let index = start; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "--") return argv[index + 1] ?? "";
		if (word.startsWith("-")) {
			if (
				[
					"-X",
					"--method",
					"-H",
					"--header",
					"-f",
					"-F",
					"--field",
					"--raw-field",
					"--input",
					"--body",
					"--body-file",
				].includes(word)
			)
				index += 1;
			continue;
		}
		return word;
	}
	return "";
}

function staticArgv(argv) {
	return !argv.some((word) => /[$`]|<\(|>\(|\$\(/.test(word));
}

function hasRepoSelector(argv) {
	return argv.some(
		(word) =>
			word === "-R" ||
			word === "--repo" ||
			word.startsWith("-R") ||
			word.startsWith("--repo="),
	);
}

function inputFields(argv) {
	const fields = [];
	let invalid = false;
	for (let index = 0; index < argv.length; index += 1) {
		const word = argv[index];
		let value = "";
		if (["-f", "-F", "--field", "--raw-field"].includes(word)) {
			value = argv[++index] ?? "";
		} else if (word.startsWith("--field="))
			value = word.slice("--field=".length);
		else if (word.startsWith("--raw-field="))
			value = word.slice("--raw-field=".length);
		else if (/^-f.+/.test(word)) value = word.slice(2);
		else if (/^-F.+/.test(word)) value = word.slice(2);
		else continue;
		const separator = value.indexOf("=");
		if (separator <= 0) invalid = true;
		else fields.push([value.slice(0, separator), value.slice(separator + 1)]);
	}
	return { fields, invalid };
}

function workflowRefValues(argv) {
	const values = [];
	for (let index = 0; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "--ref" || word === "-r") values.push(argv[++index] ?? "");
		else if (word.startsWith("--ref="))
			values.push(word.slice("--ref=".length));
		else if (word.startsWith("-r=")) values.push(word.slice(3));
		else if (/^-r[^-]/.test(word)) values.push(word.slice(2));
	}
	return values;
}

function commentOptions(args, start, requireComment) {
	let bodyCount = 0;
	let commentCount = 0;
	for (let index = start; index < args.length; index += 1) {
		const word = args[index];
		if (word === "--comment") {
			commentCount += 1;
			continue;
		}
		if (word === "--body" || word === "--body-file") {
			if (!args[++index] || args[index].startsWith("-")) return false;
			bodyCount += 1;
			continue;
		}
		if (word.startsWith("--body=") || word.startsWith("--body-file=")) {
			if (!word.slice(word.indexOf("=") + 1)) return false;
			bodyCount += 1;
			continue;
		}
		return false;
	}
	return bodyCount === 1 && (!requireComment || commentCount === 1);
}

function exactCommentCommand(argv, actor) {
	const args = ghArguments(argv);
	if (hasRepoSelector(argv)) return false;
	const group = args[0];
	const action = args[1];
	if (group === "pr" && action === "comment")
		return (
			actor === "reviewer" &&
			/^\d+$/.test(args[2] ?? "") &&
			commentOptions(args, 3, false)
		);
	return false;
}

function exactMergeCommand(argv, actor) {
	const args = ghArguments(argv);
	if (
		actor !== "reviewer" ||
		hasRepoSelector(argv) ||
		args[0] !== "pr" ||
		args[1] !== "merge" ||
		!/^\d+$/.test(args[2] ?? "")
	)
		return false;
	const sha = optionValue(argv, ["--match-head-commit"]);
	return (
		JSON.stringify(args) ===
			JSON.stringify([
				"pr",
				"merge",
				args[2],
				"--squash",
				"--match-head-commit",
				sha,
			]) && /^[0-9a-f]{40}$/i.test(sha)
	);
}

function workflowRunAllowed(argv, actor) {
	if (hasRepoSelector(argv)) return false;
	const workflow = firstPositional(argv, 3);
	const refValues = workflowRefValues(argv);
	if (
		refValues.length > 1 ||
		(refValues.length === 1 && refValues[0] !== "main")
	)
		return false;
	const parsed = inputFields(argv);
	if (parsed.invalid) return false;
	const fields = new Map();
	for (const [key, value] of parsed.fields) {
		if (!new Set(["command", "slot"]).has(key) || fields.has(key)) return false;
		fields.set(key, value);
	}
	const command = fields.get("command") ?? "";
	if (
		!command ||
		(fields.has("slot") && !/^[A-Za-z0-9._-]+$/.test(fields.get("slot")))
	)
		return false;
	return (
		isDeployWorkflow(workflow) && deployCommandAllowed(workflow, command, actor)
	);
}

function ghAllowed(argv, actor) {
	if (!staticArgv(argv)) return false;
	const args = ghArguments(argv);
	const group = args[0];
	const action = args[1];
	if (exactCommentCommand(argv, actor)) return true;
	if (exactMergeCommand(argv, actor)) return true;
	if (group === "workflow" && action === "run") {
		return actor === "verifier" && workflowRunAllowed(argv, actor);
	}
	if (GH_READ_COMMANDS.get(group)?.has(action)) return true;
	return false;
}

const READ_SHELL_COMMANDS = new Set([
	"awk",
	"cat",
	"cut",
	"file",
	"find",
	"grep",
	"head",
	"ls",
	"pwd",
	"realpath",
	"rg",
	"sed",
	"sort",
	"stat",
	"tail",
	"wc",
	"which",
	"command",
]);
const READ_GIT_COMMANDS = new Set([
	"branch",
	"cat-file",
	"check-ignore",
	"describe",
	"diff",
	"log",
	"ls-files",
	"ls-tree",
	"merge-base",
	"rev-parse",
	"show",
	"status",
	"tag",
	"worktree",
]);

function safeReadArgument(word) {
	return (
		!["$", "`"].some((marker) => word.includes(marker)) &&
		!/^\/(?!Volumes\/T7\/orca\/workspaces\/agent-infra\/dev-6017)/.test(word) &&
		!/^~/.test(word) &&
		!/(?:^|\/)(?:\.ssh|\.aws|\.config|\.env(?:\.|$)|credentials?|secrets?)(?:\/|$)/i.test(
			word,
		)
	);
}

function gitReadAllowed(argv) {
	if (
		argv[0]?.split("/").at(-1) !== "git" ||
		!argv[1] ||
		argv[1].startsWith("-")
	)
		return false;
	const sub = argv[1];
	if (!READ_GIT_COMMANDS.has(sub)) return false;
	if (
		argv
			.slice(2)
			.some((word) =>
				["-C", "--git-dir", "--work-tree", "--output", "-o"].includes(word),
			)
	)
		return false;
	if (
		sub === "branch" &&
		argv.slice(2).some((word) => /^-(?:d|D|m|M|c|C)$/.test(word))
	)
		return false;
	if (
		sub === "remote" &&
		argv
			.slice(2)
			.some((word) => /^(?:add|remove|rename|set-|prune|update)/.test(word))
	)
		return false;
	if (
		sub === "diff" &&
		argv.slice(2).some((word) => ["--output", "-o"].includes(word))
	)
		return false;
	if (
		sub === "tag" &&
		argv
			.slice(2)
			.some((word) => /^(?:-a|-s|-u|-d|--annotate|--sign|--delete)/.test(word))
	)
		return false;
	if (
		sub === "worktree" &&
		argv
			.slice(2)
			.some((word) =>
				/^(?:add|remove|move|prune|repair|lock|unlock)$/.test(word),
			)
	)
		return false;
	return argv.slice(2).every(safeReadArgument);
}

function shellReadAllowed(command) {
	if (
		/^\s*(?:env|command|exec|nohup|sudo|time)\b/.test(command) ||
		/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(command)
	)
		return false;
	const parsed = shellCommands(command);
	if (
		parsed.length !== 1 ||
		parsed[0].op !== "" ||
		parsed[0].script ||
		parsed[0].compound
	)
		return false;
	const argv = parsed[0].argv;
	if (argv.some((word) => [">", ">>", "<", "|", "&", ";"].includes(word)))
		return false;
	if (!argv.every(safeReadArgument)) return false;
	const program = argv[0]?.split("/").at(-1);
	if (program === "sed" && argv.slice(1).some((word) => /^-i/.test(word)))
		return false;
	if (program === "git") return gitReadAllowed(argv);
	if (program === "gh") return false;
	return READ_SHELL_COMMANDS.has(program);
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
		if (
			/^\s*(?:env|command|exec|nohup|sudo|time)\b/.test(command) ||
			/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(command)
		)
			return ghWriteDenied;
		const parsed = shellCommands(command);
		const program = parsed[0]?.argv[0]?.split("/").at(-1);
		if (
			parsed.length === 1 &&
			program === "gh" &&
			ghAllowed(parsed[0].argv, role)
		)
			return null;
		if (shellReadAllowed(command)) return null;
		return ghWriteDenied;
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
