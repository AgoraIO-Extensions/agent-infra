// PreToolUse guard for Codex sessions in this repository.
// The guard prevents accidental violations of the repository rules; it is not
// a security boundary. evaluate() returns a refusal reason, or null to allow.

import { admitP3Command } from "../../deploy/ack/p3-release.mjs";
import { MergeRefusal } from "./authority.mjs";
import { hasFlag, lex, optionValues, simpleCommands } from "./shell.mjs";

const repository = "AgoraIO-Extensions/agent-infra";
const restoreFile = "restore-ack-4438-receivers.yml";
const restoreName = "restore isolated ack external-service receivers";
const DEPLOY_WORKFLOW_FILES = new Set([
	restoreFile,
	"deploy-pilot.yml",
	"deploy-production.yml",
	"deploy-preview.yml",
	"maintain-ack-4405.yml",
	"maintain-agent-volumes.yml",
	"renew-ack-4405-directory-tls.yml",
	"publish-images.yml",
	"mirror-images.yml",
	"prepare-preview-images.yml",
	"publish-signed-own-entry.yml",
]);
const DEPLOY_WORKFLOW_NAMES = new Set([
	restoreName,
	"deploy pilot",
	"deploy production",
	"deploy preview",
	"maintain isolated ack codex trial",
	"maintain production agent volumes",
	"renew isolated ack directory tls",
	"publish images",
	"mirror images",
	"prepare preview images",
	"publish signed own entry",
]);

const CONVENTIONAL =
	/^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(\([^)]*\))?!?: \S/;

export function isDeployWorkflow(reference) {
	const name = workflowName(reference);
	return DEPLOY_WORKFLOW_FILES.has(name) || DEPLOY_WORKFLOW_NAMES.has(name);
}

const READ_ONLY_DEPLOY_COMMANDS = new Set(["status", "diff", "verify"]);

function workflowName(workflow) {
	return String(workflow ?? "")
		.trim()
		.toLowerCase()
		.split("@")[0]
		.split("/")
		.at(-1);
}

export function deployCommandAllowed(workflow, command, actor) {
	const file = workflowName(workflow);
	if (
		file === restoreFile ||
		file === restoreName ||
		file === "maintain-ack-4405.yml" ||
		file === "maintain isolated ack codex trial"
	)
		return command === "status";
	if (
		![
			"deploy-production.yml",
			"deploy-preview.yml",
			"deploy production",
			"deploy preview",
		].includes(file)
	)
		return false;
	if (READ_ONLY_DEPLOY_COMMANDS.has(command)) return true;
	return command === "accept" && actor === "verifier";
}

function dispatchCommand(fields, key = "command") {
	const matches = fields.filter((field) => field.startsWith(`${key}=`));
	return matches.length === 1 ? matches[0].slice(key.length + 1) : "";
}

function dispatchFields(argv) {
	return optionValues(argv, ["-f", "-F", "--field", "--raw-field"]);
}

function possibleP3Write(workflow, fields, field) {
	const name = workflowName(workflow);
	return (
		["deploy-preview.yml", "deploy preview"].includes(name) &&
		fields.some(
			(value) =>
				value.startsWith(field + "=") &&
				!/^p[1245]$/.test(value.slice(field.length + 1)),
		)
	);
}

// gh also accepts attached short options. Keep them in duplicate-field checks.
function dispatchArgs(args) {
	return args.flatMap((word) => {
		const attached = /^(-[fFX])=?(.+)$/.exec(word);
		return attached?.[2] ? attached.slice(1) : [word];
	});
}

const releaseOnly =
	"部署写入需要原上线负责人派出的发布 Worker（releaser），业务 accept 需要独立验收 Worker（verifier）。P3 写入限专用入口。";
const mergeOnly =
	"只有当前获授权的原主会话可以执行 `gh pr merge <PR> --squash --match-head-commit <完整 head SHA>`，撤销已有登记用 `gh pr merge <PR> --disable-auto`。";

function ownerMerge(args, repositories, context) {
	const [number, mode, flag, head] = args;
	if (
		!/^[1-9]\d*$/.test(number) ||
		repositories.length > 1 ||
		repositories.some((name) => name !== repository)
	)
		return mergeOnly;
	const cancel = args.length === 2 && mode === "--disable-auto";
	if (
		!cancel &&
		!(
			args.length === 4 &&
			mode === "--squash" &&
			flag === "--match-head-commit" &&
			/^[0-9a-f]{40}$/.test(head)
		)
	)
		return mergeOnly;
	try {
		return context.mergeOwner?.(number, head) === true ? null : mergeOnly;
	} catch (error) {
		return error instanceof MergeRefusal
			? error.message + mergeOnly
			: mergeOnly;
	}
}

// Only ask Orca for a live assignment when the operation needs one.
function role(context) {
	try {
		return context.deploymentRole?.();
	} catch {
		return undefined;
	}
}

function dispatchRule(workflow, fields, context, api, opaque) {
	if (!isDeployWorkflow(workflow))
		return !workflow || /^\d+$|[$`]/.test(workflow) ? releaseOnly : null;
	// An uninspected body cannot establish the command or rule out P3.
	if (opaque) return releaseOnly;
	const key = [restoreFile, restoreName].includes(workflowName(workflow))
		? "operation"
		: "command";
	const value = api ? `inputs[${key}]` : key;
	const slot = api ? "inputs[slot]" : "slot";
	const command = dispatchCommand(fields, value);
	if (
		/[$`]|^@/.test(command) ||
		fields.filter((f) => f.startsWith(value + "=")).length > 1 ||
		fields.filter((f) => f.startsWith(slot + "=")).length > 1
	)
		return releaseOnly;
	if (deployCommandAllowed(workflow, command, "")) return null;
	if (command === "accept")
		return deployCommandAllowed(workflow, command, role(context))
			? null
			: releaseOnly;
	if (possibleP3Write(workflow, fields, slot)) return releaseOnly;
	return role(context) === "releaser" ? null : releaseOnly;
}

function positionals(argv, start) {
	const values = [];
	for (let index = start; index < argv.length; index += 1) {
		const word = argv[index];
		if (word.startsWith("-")) {
			if (
				!word.includes("=") &&
				index + 1 < argv.length &&
				!argv[index + 1].startsWith("-")
			)
				index += 1;
			continue;
		}
		values.push(word);
	}
	return values;
}

function gitRule(args) {
	let index = 1;
	while (args[index]?.startsWith("-")) {
		if (
			[
				"-C",
				"-c",
				"--git-dir",
				"--work-tree",
				"--namespace",
				"--config-env",
			].includes(args[index])
		)
			index++;
		index++;
	}
	const argv = ["git", ...args.slice(index)];
	const sub = argv[1];
	if (sub === "worktree" && argv[2] === "add") {
		return "用 `node scripts/dev-preflight.mjs worktree <路径> <分支>` 创建 worktree，它会先 fetch 最新 main。";
	}
	if (sub === "push") {
		const forced =
			hasFlag(argv, [
				"--force",
				"-f",
				"--force-with-lease",
				"--force-if-includes",
			]) ||
			argv.slice(2).some((word) => /^\+|^-[A-Za-z]*f[A-Za-z]*$/.test(word));
		if (forced)
			return "不允许 force push；需要同步 main 时用 `git merge origin/main` 后普通推送。";
	}
	if (sub === "commit") {
		const messages = [
			...optionValues(argv, ["-m", "--message"]),
			...argv
				.map((word, index) =>
					/^-[a-z]*m$/.test(word) && word !== "-m" ? argv[index + 1] : null,
				)
				.filter((value) => typeof value === "string"),
		];
		const message = messages[0];
		if (message !== undefined && !CONVENTIONAL.test(message.split("\n")[0])) {
			return "提交信息需要 Conventional Commit 格式，例如 `docs: clarify validation steps`。";
		}
	}
	return null;
}

async function ghRule(argv, context) {
	const repositories = [];
	const [group, action, ...args] = ghArgsWithoutRepository(argv, repositories);
	if (group === "pr" && action === "merge")
		return ownerMerge(args, repositories, context);
	if (group === "issue" && (action === "edit" || action === "create")) {
		const labels = optionValues(argv, ["--add-label", "--label", "-l"]).flatMap(
			(value) => value.split(","),
		);
		if (labels.some((label) => label.trim() === "ci:skip"))
			return "`ci:skip` 仅用于单个 PR，请使用 `gh pr`。";
	}
	if (group === "pr" && action === "create" && context.checkPullRequestCreate) {
		return context.checkPullRequestCreate(argv);
	}
	if (group === "workflow" && action === "run") {
		const inputs = dispatchArgs(args);
		const [workflow] = positionals(
			inputs.filter((word) => word !== "--json"),
			0,
		);
		return dispatchRule(
			workflow,
			dispatchFields(inputs),
			context,
			false,
			hasFlag(inputs, ["--json"]),
		);
	}
	if (group === "run" && (action === "cancel" || action === "rerun")) {
		const [runId] = positionals(
			args.filter((arg) => !["--failed", "--debug"].includes(arg)),
			0,
		);
		return deployRunRule(runId, context);
	}
	if (group === "api" && action)
		return apiRule(["gh", "api", ...dispatchArgs([action, ...args])], context);
	return null;
}

// GitHub CLI inherits repository selection at any level of a command.
function ghArgsWithoutRepository(argv, repositories) {
	const args = [];
	for (let index = 1; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "--") return [...args, ...argv.slice(index)];
		if (word === "-R" || word === "--repo") repositories.push(argv[++index]);
		else if (word.startsWith("-R") || word.startsWith("--repo="))
			repositories.push(word.replace(/^(?:-R=?|--repo=)/, ""));
		else args.push(word);
	}
	return args;
}

// Only use command hints to detect a protected target or a location conflict.
// The hook still needs its own repository context before it can admit a merge.
export function mergeLocations(command) {
	const directories = [];
	let project = false;
	let found = false;
	const commands = simpleCommands(command);
	for (const argv of commands) {
		const program = argv[0].split("/").at(-1);
		if (program === "cd" || program === "pushd" || program === "popd")
			directories.push(program === "cd" && argv.length === 2 ? argv[1] : null);
		if (program !== "gh") continue;
		const repositories = [];
		const [group, action] = ghArgsWithoutRepository(argv, repositories);
		if (group !== "pr" || action !== "merge") continue;
		found = true;
		project ||= repositories.some(
			(name) => name === repository || name === "github.com/" + repository,
		);
	}
	if (!found) return null;
	const tokens = lex(command);
	const overrides = tokens.filter(({ word }) =>
		/^(GH_REPO|GH_HOST|GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE)=/.test(word),
	);
	project ||= overrides.some(({ word }) => word === "GH_REPO=" + repository);
	// A new cross-directory route may contain only the literal CLI, with
	// an optional single "cd <dir> &&". Do not infer a wrapper's working dir.
	const offset = tokens[0].word === "cd" && tokens[2]?.op === "&&" ? 3 : 0;
	const argv = commands.at(-1);
	const standalone =
		tokens.length === offset + argv.length &&
		argv.every((word, i) => tokens[offset + i].word === word);
	return { directories, project, standalone, override: overrides.length > 0 };
}

async function deployRunRule(runId, context) {
	if (!/^\d+$/.test(runId) || !context.workflowPathOfRun) return releaseOnly;
	try {
		const path = await context.workflowPathOfRun(runId);
		if (!path) return releaseOnly;
		return isDeployWorkflow(path) && role(context) !== "releaser"
			? releaseOnly
			: null;
	} catch {
		return `无法确认运行 ${runId} 所属的 workflow；部署相关运行的取消与重跑需要核实原发布 Worker。`;
	}
}

async function apiRule(argv, context) {
	const flags = [
		"--silent",
		"-i",
		"--include",
		"--paginate",
		"--slurp",
		"--verbose",
	];
	const [path = ""] = positionals(
		argv.filter((word) => !flags.includes(word)),
		2,
	);
	const methods = optionValues(argv, ["-X", "--method"]).map((value) =>
		value.toUpperCase(),
	);
	const [method = ""] = methods;
	const writes =
		(method !== "" && method !== "GET") ||
		hasFlag(argv, ["-f", "-F", "--field", "--raw-field", "--input"]);
	if (!writes) return null;
	const labelText = argv.join(" ");
	if (/\/labels\b/.test(path) && /ci:skip/.test(labelText)) {
		// PRs share the issue labels endpoint. Fields imply POST by default.
		const add =
			methods.every((value) => value === "POST") &&
			/\/issues\/[1-9]\d*\/labels\/?$/.test(path.split(/[?#]/, 1)[0]);
		if (!add) return "`ci:skip` 仅允许向单个 PR 追加标签。";
	}
	if (
		/\/pulls\/\d+\/merge(?:[/?#]|$)/.test(path) ||
		(/^\/?graphql$/.test(path) &&
			/\b(?:mergePullRequest|enablePullRequestAutoMerge|disablePullRequestAutoMerge|enqueuePullRequest)\b/.test(
				labelText,
			))
	)
		return mergeOnly;
	const dispatch =
		/\/actions\/workflows\/([^/]+)\/dispatches\/?(?:[?#].*)?$/.exec(path);
	if (dispatch) {
		let workflow;
		try {
			workflow = decodeURIComponent(dispatch[1]);
		} catch {
			return releaseOnly;
		}
		return dispatchRule(
			workflow,
			dispatchFields(argv),
			context,
			true,
			hasFlag(argv, ["--input"]),
		);
	}
	const run =
		/\/actions\/runs\/(\d+)\/(cancel|force-cancel|rerun|rerun-failed-jobs)\/?(?:[?#].*)?$/.exec(
			path,
		);
	if (run) return deployRunRule(run[1], context);
	return null;
}

function helmRule(argv, context) {
	return ["upgrade", "install", "uninstall", "delete", "rollback"].includes(
		argv[1],
	) && role(context) !== "releaser"
		? releaseOnly
		: null;
}

function codexRule(argv) {
	return ["exec", "e", "app-server"].includes(argv[1])
		? "在原 Orca 主会话派出或续用子 Worker，保留同一事项的上下文。"
		: null;
}

export async function evaluate(payload, evidence = {}) {
	let context = evidence;
	const tool = String(payload?.tool_name ?? "");
	const input =
		typeof payload?.tool_input === "object" && payload.tool_input
			? payload.tool_input
			: {};
	if (/spawn_agent$/.test(tool)) return "在原 Orca 主会话派出或续用子 Worker。";
	if (tool !== "Bash" || typeof input.command !== "string") return null;
	// A native Worker has no Codex sub-agent type. Never treat an old role
	// label, a nested agent or a remote tool as local authority.
	if (
		payload.agent_type ||
		payload.agent_id ||
		payload.parent_tool_use_id ||
		payload.tool_target_is_remote
	)
		context = { ...context, deploymentRole: undefined, mergeOwner: undefined };
	for (const argv of simpleCommands(input.command)) {
		const program = argv[0].split("/").at(-1);
		let reason = null;
		// Only the literal P3 CLI can authorize its own invocation. Let a
		// standalone syntax check through without parsing every Node option.
		if (
			program === "node" &&
			argv.some((word) => /(?:^|\/)p3-release\.mjs$/.test(word))
		) {
			if (argv.length === 3 && ["-c", "--check"].includes(argv[1])) continue;
			return (await admitP3Command(payload, context.p3Sources, context.p3Root))
				? null
				: releaseOnly;
		}
		if (program === "git") reason = gitRule(argv);
		else if (program === "gh") reason = await ghRule(argv, context);
		else if (program === "helm") reason = helmRule(argv, context);
		else if (program === "codex") reason = codexRule(argv);
		if (reason) return reason;
	}
	return null;
}
