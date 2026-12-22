#!/usr/bin/env node

// Adapter for Kiro's PreToolUse command hooks. Kiro sends the hook payload on
// stdin and blocks the tool when this process exits with status 2. Shell
// commands are normalized to the same Bash payload consumed by guard.mjs so
// the Codex and Kiro roles share one policy implementation.

import { readFileSync } from "node:fs";
import { deployCommandAllowed, evaluate, isDeployWorkflow } from "./guard.mjs";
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
const ghWriteDenied =
	"Kiro 会话拒绝未明确允许的 GitHub 写操作，包括部署写入；请交原负责人处理。";

const GH_READ_COMMANDS = new Map([
	["auth", new Set(["status"])],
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

function ghDeniedInCommand(command, actor) {
	const visit = (commands) =>
		commands.some(({ argv, script }) => {
			const program = argv[0]?.split("/").at(-1);
			return (
				(program === "gh" && !ghAllowed(argv, actor)) ||
				(script && visit(script))
			);
		});
	return visit(shellCommands(command));
}

function hasOption(argv, names) {
	return argv.some((word) =>
		names.some(
			(name) =>
				word === name ||
				word.startsWith(`${name}=`) ||
				(["-f", "-F"].includes(name) &&
					word.startsWith(name) &&
					word.length > name.length),
		),
	);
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

function bodyOption(argv) {
	return hasOption(argv, [
		"--body",
		"--body-file",
		"-f",
		"-F",
		"--field",
		"--raw-field",
		"--input",
	]);
}

function exactCommentCommand(argv, actor) {
	const args = ghArguments(argv);
	const group = args[0];
	const action = args[1];
	if ((group === "issue" || group === "pr") && action === "comment")
		return (
			/^\d+$/.test(args[2] ?? "") &&
			bodyOption(argv) &&
			!hasOption(argv, ["--delete-last", "--edit-last", "--yes"])
		);
	if (group === "pr" && action === "review")
		return (
			actor === "reviewer" &&
			/^\d+$/.test(args[2] ?? "") &&
			hasOption(argv, ["--comment"]) &&
			bodyOption(argv)
		);
	return false;
}

function exactIssueLabelCommand(argv, actor) {
	const args = ghArguments(argv);
	return (
		actor === "reviewer" &&
		args[0] === "issue" &&
		args[1] === "edit" &&
		/^\d+$/.test(args[2] ?? "") &&
		JSON.stringify(args) ===
			JSON.stringify([
				"issue",
				"edit",
				args[2],
				"--add-label",
				"acceptance:pending",
			])
	);
}

function exactMergeCommand(argv, actor) {
	const args = ghArguments(argv);
	if (
		actor !== "reviewer" ||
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

function exactDisableAutoMerge(argv, actor) {
	const args = ghArguments(argv);
	return (
		actor === "reviewer" &&
		JSON.stringify(args) ===
			JSON.stringify(["pr", "merge", args[2], "--disable-auto"]) &&
		/^\d+$/.test(args[2] ?? "")
	);
}

function apiPath(argv) {
	return firstPositional(argv, argv.indexOf("api") + 1);
}

function apiMethod(argv) {
	const methods = [];
	for (let index = 0; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "-X" || word === "--method")
			methods.push(argv[index + 1] ?? "");
		else if (word.startsWith("--method="))
			methods.push(word.slice("--method=".length));
		else if (/^-X=/.test(word)) methods.push(word.slice(3));
		else if (/^-X[A-Za-z]/.test(word)) methods.push(word.slice(2));
	}
	if (
		methods.length > 1 &&
		new Set(methods.map((method) => method.toUpperCase())).size > 1
	)
		return "";
	return (methods[0] || "GET").toUpperCase();
}

function graphqlQuery(argv) {
	const fields = optionValues(argv, ["-f", "--field"]);
	const queries = fields.filter((field) => field.startsWith("query="));
	if (queries.length !== 1 || fields.length !== 1) return "";
	return queries[0].slice("query=".length);
}

function graphqlAllowed(argv) {
	const query = graphqlQuery(argv);
	if (
		!query ||
		!staticArgv(argv) ||
		/\b(?:mutation|subscription)\b/i.test(query)
	)
		return false;
	const operations = query.match(/\b(?:query|mutation|subscription)\b/gi) ?? [];
	if (operations.length > 1) return false;
	return true;
}

function graphqlReviewMutationAllowed(argv, actor) {
	if (actor !== "reviewer" || !staticArgv(argv)) return false;
	const query = graphqlQuery(argv);
	if (
		!query ||
		!/\bmutation\b/i.test(query) ||
		!/\bresolveReviewThread\b/.test(query)
	)
		return false;
	return (
		(query.match(/\b(?:query|mutation|subscription)\b/gi) ?? []).length === 1
	);
}

function apiWriteAllowed(argv, actor) {
	const path = apiPath(argv);
	const method = apiMethod(argv);
	const body = hasOption(argv, [
		"-f",
		"-F",
		"--field",
		"--raw-field",
		"--input",
	]);
	if (!method) return false;
	if (path === "graphql")
		return graphqlAllowed(argv) || graphqlReviewMutationAllowed(argv, actor);
	if (method === "GET" && !body) return true;
	if (!staticArgv(argv)) return false;
	if (method === "GET") return false;
	if (/\/actions\/|\/check-suites\/|\/check-runs\//.test(path)) return false;
	if (
		/\/issues\/\d+\/comments$/.test(path) ||
		/\/pulls\/\d+\/comments$/.test(path)
	)
		return body;
	if (/\/pulls\/comments\/\d+\/replies$/.test(path))
		return actor === "reviewer" && body;
	return false;
}

function ghAllowed(argv, actor) {
	if (!staticArgv(argv)) return false;
	const args = ghArguments(argv);
	const group = args[0];
	const action = args[1];
	if (group === "api") return apiWriteAllowed(argv, actor);
	if (exactCommentCommand(argv, actor)) return true;
	if (exactIssueLabelCommand(argv, actor)) return true;
	if (exactMergeCommand(argv, actor) || exactDisableAutoMerge(argv, actor))
		return true;
	if (group === "workflow" && action === "run") {
		const workflow = firstPositional(argv, 3);
		const field = optionValue(argv, ["-f", "-F", "--field", "--raw-field"]);
		const command = field.startsWith("command=")
			? field.slice("command=".length)
			: "";
		return (
			isDeployWorkflow(workflow) &&
			deployCommandAllowed(workflow, command, actor)
		);
	}
	if (GH_READ_COMMANDS.get(group)?.has(action)) return true;
	return false;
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
		if (ghDeniedInCommand(command, role)) return ghWriteDenied;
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
