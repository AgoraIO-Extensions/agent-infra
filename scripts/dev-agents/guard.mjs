// PreToolUse guard for Codex sessions in this repository (ADR-0059).
// The guard prevents accidental violations of the repository rules; it is not
// a security boundary. evaluate() returns a refusal reason, or null to allow.

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasFlag, optionValues, shellCommands } from "./shell.mjs";

const STATE_SCRIPT = /\/scripts\/dev-agents\/state\.mjs$/;
const OWN_STATE = fileURLToPath(new URL("./state.mjs", import.meta.url));

export const AGENTS = new Set([
	"implementer",
	"reviewer",
	"releaser",
	"verifier",
]);

const DEPLOY_WORKFLOW_FILES = new Set([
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
	const value = String(reference ?? "")
		.trim()
		.toLowerCase();
	const file = value.split("@")[0].split("/").at(-1);
	return DEPLOY_WORKFLOW_FILES.has(file) || DEPLOY_WORKFLOW_NAMES.has(value);
}

// Read-only deploy commands are open to every session; business acceptance
// is open to the verifier as well; every other command is a write.
const READ_ONLY_DEPLOY_COMMANDS = new Set(["status", "diff", "verify"]);

export function deployCommandAllowed(workflow, command, actor) {
	const file = String(workflow ?? "")
		.toLowerCase()
		.split("@")[0]
		.split("/")
		.at(-1);
	if (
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

function dispatchCommand(argv, key = "command") {
	const fields = optionValues(argv, ["-f", "-F", "--field", "--raw-field"]);
	const match = fields.find((field) => field.startsWith(`${key}=`));
	return match ? match.slice(key.length + 1) : "";
}

const releaseOnly =
	"部署写操作只由发布 Agent（releaser）执行，主会话和其他 Agent 请派发布 Agent 处理（ADR-0059）。";

const mergeOnly =
	"只允许评审 Agent 在独立评审与全部必需检查通过后执行 `gh pr merge <PR> --squash --match-head-commit <完整 head SHA>`。撤销已有登记使用 `gh pr merge <PR> --disable-auto`。";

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

const GIT_GLOBAL_OPTIONS_WITH_VALUES = new Set([
	"-C",
	"-c",
	"--config-env",
	"--exec-path",
	"--git-dir",
	"--namespace",
	"--super-prefix",
	"--work-tree",
]);

function gitSubcommand(argv) {
	for (let index = 1; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "--") return [argv[index + 1] ?? "", index + 1];
		if (GIT_GLOBAL_OPTIONS_WITH_VALUES.has(word)) {
			index += 1;
			continue;
		}
		if (word.startsWith("--") && word.includes("=")) continue;
		if (word.startsWith("-")) continue;
		return [word, index];
	}
	return ["", argv.length];
}

const reviewNoPush = "评审和验收会话不能 `git push`；由本机交付协调负责推送。";
const acceptanceReadOnly =
	"验收会话只允许只读检查，不能修改代码或 Git 工作区。";
const VERIFIER_GIT_WRITES = new Set([
	"add",
	"apply",
	"checkout",
	"cherry-pick",
	"clean",
	"commit",
	"merge",
	"mv",
	"rebase",
	"reset",
	"restore",
	"revert",
	"rm",
	"switch",
	"push",
]);

function verifierGitWrite(argv, subIndex, sub) {
	if (VERIFIER_GIT_WRITES.has(sub)) return true;
	const args = argv.slice(subIndex + 1);
	if (sub === "branch")
		return args.some((word) =>
			[
				"-d",
				"-D",
				"-m",
				"-M",
				"-c",
				"-C",
				"--delete",
				"--move",
				"--copy",
				"--edit-description",
			].includes(word),
		);
	if (sub === "remote")
		return [
			"add",
			"remove",
			"rename",
			"set-url",
			"set-branches",
			"set-head",
			"prune",
		].some((action) => args[0] === action);
	if (sub === "tag")
		return args.some((word) =>
			["-a", "-s", "-u", "-d", "--annotate", "--sign", "--delete"].includes(
				word,
			),
		);
	if (sub === "worktree")
		return [
			"add",
			"remove",
			"move",
			"prune",
			"repair",
			"lock",
			"unlock",
		].includes(args[0]);
	return false;
}

function gitRule(argv, actor) {
	const [sub, subIndex] = gitSubcommand(argv);
	if ((actor === "reviewer" || actor === "verifier") && sub === "push")
		return reviewNoPush;
	if (actor === "verifier" && verifierGitWrite(argv, subIndex, sub))
		return acceptanceReadOnly;
	if (sub === "worktree" && argv[subIndex + 1] === "add") {
		return "用 `node scripts/dev-preflight.mjs worktree <路径> <分支>` 创建 worktree，它会先 fetch 最新 main。";
	}
	if (sub === "push") {
		const forced =
			hasFlag(argv, [
				"--force",
				"-f",
				"--force-with-lease",
				"--force-if-includes",
			]) || argv.slice(2).some((word) => /^\+/.test(word));
		if (forced)
			return "不允许 force push；需要同步 main 时用 `git merge origin/main` 后普通推送。";
	}
	if (sub === "commit") {
		const messages = [
			...optionValues(argv.slice(subIndex), ["-m", "--message"]),
			...argv
				.map((word, index) =>
					index >= subIndex && /^-[a-z]*m$/.test(word) && word !== "-m"
						? argv[index + 1]
						: null,
				)
				.filter((value) => typeof value === "string"),
		];
		const message = messages[0];
		if (message !== undefined && !CONVENTIONAL.test(message.split("\n")[0])) {
			return "提交信息需要 Conventional Commit 格式，例如 `docs(agents): define Codex agents`。";
		}
	}
	return null;
}

async function ghRule(argv, actor, context) {
	const [, group, action] = argv;
	const [mergeGroup, mergeAction, ...args] = ghArgsWithoutRepository(argv);
	if (mergeGroup === "pr" && mergeAction === "merge") {
		if (args[0] && !args[0].startsWith("-")) args.shift();
		if (args.length === 1 && args[0] === "--disable-auto")
			return actor === "" || actor === "reviewer"
				? null
				: "只有主会话与评审 Agent 可以撤销已有 auto-merge。";
		if (
			actor !== "reviewer" ||
			args.length !== 3 ||
			args[0] !== "--squash" ||
			args[1] !== "--match-head-commit" ||
			!/^[0-9a-f]{40}$/i.test(args[2])
		)
			return mergeOnly;
	}
	if ((group === "pr" || group === "issue") && action === "edit") {
		const labels = optionValues(argv, ["--add-label"]).flatMap((value) =>
			value.split(","),
		);
		if (labels.some((label) => label.trim() === "ci:skip"))
			return "`ci:skip` 只能由维护者添加。";
	}
	if (group === "pr" && action === "create" && context.checkPullRequestCreate) {
		return context.checkPullRequestCreate(argv);
	}
	if (group === "workflow" && action === "run" && actor !== "releaser") {
		const [workflow] = positionals(argv, 3);
		if (
			isDeployWorkflow(workflow) &&
			!deployCommandAllowed(workflow, dispatchCommand(argv), actor)
		)
			return releaseOnly;
	}
	if (
		group === "run" &&
		(action === "cancel" || action === "rerun") &&
		actor !== "releaser"
	) {
		const [runId] = positionals(argv, 3);
		return deployRunRule(runId, context);
	}
	if (group === "api") return apiRule(argv, actor, context);
	return null;
}

// GitHub CLI inherits repository selection at any level of the PR command.
function ghArgsWithoutRepository(argv) {
	const args = [];
	for (let index = 1; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "--") return [...args, ...argv.slice(index)];
		if (word === "-R" || word === "--repo") index += 1;
		else if (!word.startsWith("-R") && !word.startsWith("--repo="))
			args.push(word);
	}
	return args;
}

async function deployRunRule(runId, context) {
	if (!runId || !context.workflowPathOfRun) return null;
	try {
		const path = await context.workflowPathOfRun(runId);
		return isDeployWorkflow(path) ? releaseOnly : null;
	} catch {
		return `无法确认运行 ${runId} 所属的 workflow；部署相关运行的取消与重跑只由发布 Agent 执行。`;
	}
}

async function apiRule(argv, actor, context) {
	const [path = ""] = positionals(argv, 2);
	const method = (
		optionValues(argv, ["-X", "--method"])[0] ?? ""
	).toUpperCase();
	const writes =
		(method !== "" && method !== "GET") ||
		hasFlag(argv, ["-f", "-F", "--field", "--raw-field", "--input"]);
	if (!writes) return null;
	const labelText = argv.join(" ");
	if (/\/labels\b/.test(path) && /ci:skip/.test(labelText))
		return "`ci:skip` 只能由维护者添加。";
	if (
		/\/pulls\/\d+\/merge(?:[/?#]|$)/.test(path) ||
		(/^\/?graphql$/.test(path) &&
			/\b(?:mergePullRequest|enablePullRequestAutoMerge|disablePullRequestAutoMerge|enqueuePullRequest)\b/.test(
				labelText,
			))
	)
		return mergeOnly;
	if (actor === "releaser") return null;
	const dispatch = /\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path);
	if (
		dispatch &&
		isDeployWorkflow(decodeURIComponent(dispatch[1])) &&
		!deployCommandAllowed(
			decodeURIComponent(dispatch[1]),
			dispatchCommand(argv, "inputs[command]"),
			actor,
		)
	)
		return releaseOnly;
	const run =
		/\/actions\/runs\/(\d+)\/(cancel|force-cancel|rerun|rerun-failed-jobs)$/.exec(
			path,
		);
	if (run) return deployRunRule(run[1], context);
	return null;
}

function helmRule(argv, actor) {
	if (actor === "releaser") return null;
	return ["upgrade", "install", "uninstall", "delete", "rollback"].includes(
		argv[1],
	)
		? releaseOnly
		: null;
}

function codexRule(argv) {
	return ["exec", "e", "app-server"].includes(argv[1])
		? "不要在 shell 里另起 Codex 会话；需要独立上下文时，从主会话派出 `.codex/agents/` 中的 Agent。"
		: null;
}

// A main session runs state.mjs from its own checkout, which can be behind
// main for hours; the shared state directory is written only by the copy the
// hooks run, so a fix there applies to every session as soon as it lands.
// The rule reads node's entry script statically: an entry it cannot pin down
// (a variable, or a relative path after a directory change that may not have
// taken effect) is refused rather than guessed, and the hook's own absolute
// path is always accepted.
const STATE_NAME = /(^|\/)state\.mjs$/;
const UNKNOWN_DIR = Symbol("unknown working directory");

// V8 and Node options that take their value as the next word and that
// `node --help` may not list.
const NODE_VALUE_OPTIONS = new Set([
	"-r",
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"-C",
	"--conditions",
	"--input-type",
	"--env-file",
	"--env-file-if-exists",
	"--title",
	"--disable-warning",
	"--redirect-warnings",
	"--test-name-pattern",
	"--test-skip-pattern",
	"--test-reporter",
	"--test-reporter-destination",
	"--test-concurrency",
	"--test-timeout",
	"--watch-path",
	"--inspect-port",
	"--diagnostic-dir",
	"--report-dir",
	"--cpu-prof-dir",
	"--heap-prof-dir",
	"--dns-result-order",
	"--unhandled-rejections",
	"--experimental-default-type",
	"--stack-size",
	"--max-old-space-size",
]);

const UNKNOWN_ENTRY = Symbol("unknown node entry");
let nodeOptionKinds;

// nodeOptions() maps each option the running Node lists in `node --help` to
// "value" when it takes the next word as its value (`--report-filename=...`)
// and "flag" otherwise (`--no-warnings`, `--inspect[=...]`), plus the V8
// options above. It is read once per process, and only for a `node` command
// line with options.
export function nodeOptions(
	help = () =>
		spawnSync(process.execPath, ["--help"], {
			encoding: "utf8",
			timeout: 5_000,
		}),
) {
	if (nodeOptionKinds) return nodeOptionKinds;
	const kinds = new Map();
	const result = help();
	if (!result.error && result.status === 0)
		for (const line of String(result.stdout).split("\n")) {
			const match = /^ {2}(-\S.*?)(?: {2,}|$)/.exec(line);
			if (!match) continue;
			const names = match[1].split(/,\s*/);
			const value = names.some((name) => /^-{1,2}[\w-]+=/.test(name));
			for (const name of names) {
				const option = /^-{1,2}[A-Za-z0-9][\w-]*/.exec(name)?.[0];
				if (option) kinds.set(option, value ? "value" : "flag");
			}
		}
	for (const option of NODE_VALUE_OPTIONS) kinds.set(option, "value");
	nodeOptionKinds = kinds;
	return kinds;
}

// nodeEntry() is the script `node` runs: the first word after its options
// (or after `--`), null for `-e`, `-p` and a bare `node`, and UNKNOWN_ENTRY
// after an option Node does not list, whose value may be the next word.
function nodeEntry(argv, kinds = nodeOptions) {
	for (let index = 1; index < argv.length; index += 1) {
		const word = argv[index];
		if (word === "--") return argv[index + 1] ?? null;
		if (/^(?:-e|-p|-pe|--eval|--print)(?:=|$)/.test(word)) return null;
		if (/^-./.test(word)) {
			if (word.includes("=")) continue;
			const options = kinds();
			const kind =
				options.get(word) ??
				(word.startsWith("--no-") &&
				options.get(`--${word.slice("--no-".length)}`) === "flag"
					? "flag"
					: undefined);
			if (kind === undefined) return UNKNOWN_ENTRY;
			if (kind === "value") index += 1;
			continue;
		}
		return word;
	}
	return null;
}

function stateCopyRule(argv, cwd) {
	const entry = nodeEntry(argv);
	if (entry === null) return null;
	// The entry cannot be told; it matters only when the command could run
	// a state.mjs.
	if (entry === UNKNOWN_ENTRY)
		return argv.some((word) => /state\.mjs|[$`]/.test(word))
			? unknownStateReason()
			: null;
	const word = entry.replace(/[)}]+$/, "");
	// A variable entry could expand to any copy of state.mjs.
	if (/[$`]|^~(?!\/|$)/.test(word)) return unknownStateReason();
	if (!STATE_NAME.test(word)) return null;
	const expanded = word.replace(/^~(?=\/|$)/, homedir());
	const absolute = expanded.startsWith("/");
	if (!absolute && cwd === UNKNOWN_DIR) return unknownStateReason();
	// Let the file system resolve the path the way node will: from the
	// process's physical working directory, following links before `..`.
	const named = absolute ? expanded : resolve(physical(cwd), expanded);
	let real;
	try {
		real = realpathSync(named);
	} catch {
		// No such file (or no such directory): node fails on it without
		// touching shared state.
		return null;
	}
	// A state.mjs of the repository's scripts by its path or by where a link
	// leads, so a link with another name or directory is compared too.
	if (!STATE_SCRIPT.test(named) && !STATE_SCRIPT.test(real)) return null;
	if (real === realpathSync(OWN_STATE)) return null;
	if (readFileSync(real).equals(readFileSync(OWN_STATE))) return null;
	return `${real} 与 hook 所用的 state.mjs 不同，不能写共享状态目录。把命令里的 state.mjs 换成 ${OWN_STATE}，其余参数不变，重新执行。`;
}

// The physical directory a process started in `cwd` runs in.
function physical(cwd) {
	try {
		return realpathSync(cwd);
	} catch {
		return cwd;
	}
}

const unknownStateReason = () =>
	`hook 无法静态判断 node 运行的是哪份 state.mjs（入口含变量，或相对路径之前的目录切换不一定生效）。运行 state.mjs 时改用 ${OWN_STATE} 的绝对路径；运行其他脚本时写出不含变量的入口路径。`;

// The working directory after a `cd`: unknown when the command itself does
// not say. The options -L, -P, -e and -@ (zsh: -q, -s) keep the target.
function changeDirectory(cwd, argv) {
	const args = argv.slice(1);
	while (/^-[LPe@qs]+$/.test(args[0] ?? "")) args.shift();
	if (args[0] === "--") args.shift();
	const [target] = args;
	if (target === undefined) return homedir();
	if (
		cwd === UNKNOWN_DIR ||
		args.length > 1 ||
		/^[-+]|[$`]|^~(?!\/|$)/.test(target)
	)
		return UNKNOWN_DIR;
	const expanded = target.replace(/^~(?=\/|$)/, homedir());
	// `cd -P` resolves links before `..`, as the system does (the native
	// realpath; Node's JavaScript one normalizes `..` first); plain `cd`
	// keeps the logical path, and the process runs in its physical directory
	// (see physical()).
	if (argv.slice(1).some((word) => /^-[A-Za-z@]*P/.test(word))) {
		try {
			return realpathSync.native(
				expanded.startsWith("/") ? expanded : `${physical(cwd)}/${expanded}`,
			);
		} catch {
			return UNKNOWN_DIR;
		}
	}
	return resolve(cwd, expanded);
}

// Each simple command with the working directory it starts in. A `cd` moves
// only the commands after it on the same `&&` chain. The directory is unknown
// for the rest of that shell once a chain with a `cd` ends or branches (`;`,
// newline, `&`, `||`, `|`), and after a `cd` that follows `||` or `|`,
// `pushd`, `popd` or the start of a compound command. A nested `sh -c`
// starts in its caller's directory and its own `cd` stays inside it.
function* located(commands, start) {
	let cwd = start;
	let chain = true; // every operator since this list began is `&&`
	let moved = false; // the directory changed on that chain
	for (const { argv, op, compound, script } of commands) {
		if (op !== "" && op !== "&&") {
			if (moved) cwd = UNKNOWN_DIR;
			chain = op !== "||" && op !== "|";
			moved = false;
		}
		if (compound) cwd = UNKNOWN_DIR;
		if (script) yield* located(script, cwd);
		else if (argv.length > 0) yield { argv, cwd };
		const program = argv[0]?.split("/").at(-1);
		if (["cd", "pushd", "popd"].includes(program)) {
			cwd =
				chain && program === "cd" ? changeDirectory(cwd, argv) : UNKNOWN_DIR;
			moved = true;
		}
	}
}

export function spawnRule(input) {
	const agentType = input?.agent_type;
	if (!AGENTS.has(agentType)) return null;
	if (input?.fork_turns !== "none") {
		return `派出 ${agentType} 时必须使用 \`fork_turns: "none"\`，派单只写 Issue 或 PR 链接和要执行的 skill。`;
	}
	return null;
}

export async function evaluate(payload, context = {}) {
	const tool = String(payload?.tool_name ?? "");
	const input =
		typeof payload?.tool_input === "object" && payload.tool_input
			? payload.tool_input
			: {};
	const actor =
		typeof payload?.agent_type === "string" ? payload.agent_type : "";
	if (/spawn_agent$/.test(tool)) return spawnRule(input);
	if (tool !== "Bash" || typeof input.command !== "string") return null;
	const start = typeof payload?.cwd === "string" ? payload.cwd : process.cwd();
	for (const { argv, cwd } of located(shellCommands(input.command), start)) {
		const program = argv[0].split("/").at(-1);
		let reason = null;
		if (program === "node") {
			const entry = nodeEntry(argv);
			if (
				(actor || payload.agent_id || payload.parent_tool_use_id) &&
				typeof entry === "string" &&
				/(?:^|\/)pr-wait\.mjs$/.test(entry) &&
				argv.includes("--handled")
			)
				reason = "只有当前负责主会话才能确认已经处理的 PR 结果。";
			else reason = stateCopyRule(argv, cwd);
		} else if (program === "git") reason = gitRule(argv, actor);
		else if (program === "gh") reason = await ghRule(argv, actor, context);
		else if (program === "helm") reason = helmRule(argv, actor);
		else if (program === "codex") reason = codexRule(argv);
		if (reason) return reason;
	}
	return null;
}
