#!/usr/bin/env node
// Codex hook entry for this repository. Register it once in the user-level
// Codex hooks file (see docs/agents/development-harness.md); it ignores
// sessions outside agent-infra checkouts and fails open on internal errors.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	acceptanceCriteriaNotPassed,
	closesPrimaryIssue,
	evaluateIssueGate,
	extractPrimaryIssueNumbers,
} from "../../.github/scripts/pr-gates.mjs";
import { evaluate } from "./guard.mjs";
import { MAX_BEHIND } from "./pr-blockers.mjs";
import { hasFlag, optionValues } from "./shell.mjs";
import {
	ASK_REASONS,
	listBlockers,
	ownedAsks,
	ownedBy,
	readTail,
	renderNotices,
	stateDir,
	takeNotices,
	taskCard,
	utcNow,
} from "./state.mjs";

const REPOSITORY = "AgoraIO-Extensions/agent-infra";

function run(command, args, options = {}) {
	return execFileSync(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: options.timeout ?? 30_000,
		cwd: options.cwd,
		maxBuffer: 16 * 1024 * 1024,
	}).trim();
}

export function repositoryRoot(cwd) {
	try {
		const root = run("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
			timeout: 5_000,
		});
		const origin = run("git", ["-C", root, "remote", "get-url", "origin"], {
			timeout: 5_000,
		});
		return /[/:]AgoraIO-Extensions\/agent-infra(?:\.git)?$/.test(origin)
			? root
			: null;
	} catch {
		return null;
	}
}

function ghJson(args) {
	return JSON.parse(run("gh", args, { timeout: 30_000 }));
}

export const FETCH_ATTEMPTS = 4;
export const FETCH_TIMEOUT_MS = 15_000;

// github.com over HTTPS drops TLS handshakes intermittently from this network;
// retry a few times before treating main as unreachable. Every attempt has its
// own timeout so the whole call fits the hook timeout: four attempts plus the
// waits stay under PreToolUse's 90 seconds, and SessionStart (30 seconds)
// makes a single shorter attempt.
export function fetchMain(
	root,
	git = run,
	sleep = (ms) => execFileSync("sleep", [String(ms / 1000)]),
	{ attempts = FETCH_ATTEMPTS, timeout = FETCH_TIMEOUT_MS } = {},
) {
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			git("git", ["-C", root, "fetch", "-q", "origin", "main"], { timeout });
			return true;
		} catch {
			if (attempt < attempts) sleep(2_000 * attempt);
		}
	}
	return false;
}

export async function checkPullRequestCreate(
	argv,
	root,
	api = { gh: ghJson, git: run },
) {
	if (
		hasFlag(argv, ["--fill", "--fill-first", "--fill-verbose", "--web", "-w"])
	) {
		return "用 `--body-file <文件>` 提供正文，以便在本地按 Issue Gate 规则检查。";
	}
	const file = optionValues(argv, ["--body-file", "-F"])[0];
	const inline = optionValues(argv, ["--body", "-b"])[0];
	let body;
	if (file && file !== "-") body = readFileSync(resolve(root, file), "utf8");
	else if (inline !== undefined) body = inline;
	else
		return "用 `--body-file <文件>` 提供正文，以便在本地按 Issue Gate 规则检查。";
	const labels = optionValues(argv, ["--label", "-l"]).flatMap((value) =>
		value.split(",").map((label) => label.trim()),
	);
	const repository = optionValues(argv, ["--repo", "-R"])[0] ?? REPOSITORY;

	if (!fetchMain(root, api.git, api.sleep)) {
		return `连续 ${FETCH_ATTEMPTS} 次 fetch 最新 main 失败，不能确认分支基线；网络恢复后重试。`;
	}
	try {
		api.git("git", [
			"-C",
			root,
			"merge-tree",
			"--write-tree",
			"HEAD",
			"origin/main",
		]);
	} catch {
		return "分支与最新 main 有冲突：先 `git merge origin/main` 解决冲突，再建 PR。";
	}
	const behind = Number(
		api.git("git", ["-C", root, "rev-list", "--count", "HEAD..origin/main"]),
	);
	if (behind > MAX_BEHIND) {
		return `分支落后最新 main ${behind} 个提交（上限 ${MAX_BEHIND}）：先 \`git merge origin/main\`，再建 PR。`;
	}

	const numbers = extractPrimaryIssueNumbers(body);
	let issue = null;
	let comments = [];
	if (numbers.length === 1) {
		issue = api.gh(["api", `repos/${repository}/issues/${numbers[0]}`]);
		if (labels.some((label) => label.startsWith("agent:"))) {
			comments = api
				.gh([
					"api",
					"--paginate",
					"--slurp",
					`repos/${repository}/issues/${numbers[0]}/comments?per_page=100`,
				])
				.flat();
		}
	}
	// The Issue Gate runs the same check in CI; here it fails before the PR exists.
	if (numbers.length === 1 && closesPrimaryIssue(body, numbers[0])) {
		const missing = acceptanceCriteriaNotPassed(issue?.body, body);
		if (missing.length > 0)
			return `主 Issue #${numbers[0]} 的 ${missing.join("、")} 在 PR 正文验收表中不是 pass（没有该行时看 Issue 是否已勾选）：补齐证据并标为 pass，或改写 \`Refs #${numbers[0]}\`。`;
	}
	const gate = evaluateIssueGate({
		issueNumbers: numbers,
		issue,
		pullRequestCreatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
		pullRequestBody: body,
		pullRequestLabels: labels,
		issueComments: comments,
	});
	if (!gate.ok) return `PR 正文未通过 Issue Gate 规则：${gate.description}`;
	return null;
}

function workflowPathOfRun(runId) {
	return ghJson(["api", `repos/${REPOSITORY}/actions/runs/${runId}`]).path;
}

// Fast-forward a clean, detached checkout to the latest main; keep it as is when
// it is on a branch, dirty, diverged or offline.
export function refreshDetachedCheckout(
	root,
	{ fetchTimeout = 12_000, checkoutTimeout = 20_000 } = {},
) {
	try {
		run("git", ["-C", root, "symbolic-ref", "-q", "HEAD"], { timeout: 5_000 });
		return;
	} catch {
		// Detached HEAD: continue.
	}
	try {
		if (
			run("git", ["-C", root, "status", "--porcelain"], { timeout: 10_000 }) !==
			""
		)
			return;
		if (
			!fetchMain(root, run, undefined, { attempts: 1, timeout: fetchTimeout })
		)
			return;
		run(
			"git",
			["-C", root, "merge-base", "--is-ancestor", "HEAD", "origin/main"],
			{ timeout: 5_000 },
		);
		run("git", ["-C", root, "checkout", "-q", "--detach", "origin/main"], {
			timeout: checkoutTimeout,
		});
	} catch {
		// Keep the current checkout when it is dirty, diverged or offline.
	}
}

// Files a main session reads its rules from; a change to any of them is
// announced so the session rereads them instead of following an old copy.
export const RULE_PATHS = [
	"AGENTS.md",
	".agents",
	".codex",
	"CODING_STANDARDS.md",
	"docs/architecture/SPEC-ai-native-development-workflow.md",
];
export const REFRESH_MINUTES = 10;

const headOf = (root) => run("git", ["-C", root, "rev-parse", "HEAD"]);
const rulesChanged = (root, from, to) =>
	run("git", ["-C", root, "diff", "--name-only", from, to, "--", ...RULE_PATHS])
		.split("\n")
		.filter(Boolean);
const ruleCommits = (root, from, to) =>
	run("git", [
		"-C",
		root,
		"log",
		"--format=%s",
		`${from}..${to}`,
		"--",
		...RULE_PATHS,
	])
		.split("\n")
		.filter(Boolean);
const LISTED_COMMITS = 5;

// The announcement names the files and the commits that changed them, so a
// session rereads the parts that matter to its current step.
function rulesNotice(before, after, files, subjects) {
	const listed = subjects.slice(0, LISTED_COMMITS).join("；");
	const more =
		subjects.length > LISTED_COMMITS ? ` 等 ${subjects.length} 个` : "";
	return [
		`规则已更新（${before.slice(0, 9)} → ${after.slice(0, 9)}）：${files.join("、")}。`,
		subjects.length ? `改动的提交：${listed}${more}。` : "",
		"继续之前重读其中与当前步骤相关的部分，按新规则处理。",
	].join("");
}

// refreshRules() keeps a long-running main session on the current rules: at
// most every 10 minutes it fast-forwards a clean detached checkout (with
// timeouts that fit the hook's 30 seconds) and names the rule files that
// changed.
export function refreshRules(
	root,
	{
		dir = stateDir(),
		now = new Date(),
		refresh = (path) =>
			refreshDetachedCheckout(path, {
				fetchTimeout: 8_000,
				checkoutTimeout: 8_000,
			}),
		head = headOf,
		changed = rulesChanged,
		commits = ruleCommits,
	} = {},
) {
	const folder = join(dir, "refresh");
	const marker = join(
		folder,
		`${createHash("sha256").update(root).digest("hex").slice(0, 16)}.json`,
	);
	let last = {};
	try {
		last = JSON.parse(readFileSync(marker, "utf8"));
	} catch {
		last = {};
	}
	if (now.getTime() - Date.parse(last.at ?? "") < REFRESH_MINUTES * 60_000)
		return "";
	const save = (value) => {
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		writeFileSync(marker, `${JSON.stringify({ at: utcNow(now), ...value })}\n`);
	};
	// The check is rate-limited before any git work, so a slow or killed hook
	// does not retry every turn; the announced head is kept until the change
	// has been announced, so a failure is retried next time instead of lost.
	let before;
	try {
		before = last.head ?? head(root);
	} catch {
		save({ head: last.head });
		return "";
	}
	save({ head: before });
	try {
		refresh(root);
		const after = head(root);
		if (!before || before === after) {
			save({ head: after });
			return "";
		}
		const files = changed(root, before, after);
		save({ head: after });
		if (!files.length) return "";
		let subjects = [];
		try {
			subjects = commits(root, before, after);
		} catch {
			subjects = [];
		}
		return rulesNotice(before, after, files, subjects);
	} catch {
		return "";
	}
}

const ASKING =
	/需要你|等你|待你|请你|由你|你来决定|你决定|你确认|你回复|你答复|你的确认|你的授权|你的选择|发送授权|授权仍待|请用户|由用户|等用户|待用户|用户确认|用户决定|用户授权/g;

// asksUser() tells whether a reply waits for the user, ignoring negations
// such as「无需你操作」or「不需要你确认」.
export function asksUser(text) {
	const reply = String(text ?? "");
	for (const match of reply.matchAll(ASKING)) {
		const before = reply.slice(Math.max(0, match.index - 2), match.index);
		if (!/(?:不|无|没|毋)$/.test(before)) return true;
	}
	return false;
}

// Codex's question tool shows the question in the thread itself, so a turn
// that called it is not waiting silently.
const QUESTION_TOOL = /^request_user_input/;
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

// askedInTurn() tells whether the turn that is stopping called the question
// tool. It reads the transcript backwards to the start of that turn; without a
// readable transcript it answers no, so the reminder stays.
export function askedInTurn(payload) {
	const path = payload?.transcript_path;
	if (typeof path !== "string" || !path.endsWith(".jsonl")) return false;
	let lines;
	try {
		lines = readTail(path, TRANSCRIPT_TAIL_BYTES).split("\n");
	} catch {
		return false;
	}
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		if (!lines[index]) continue;
		let item;
		try {
			item = JSON.parse(lines[index]);
		} catch {
			continue;
		}
		const body = item?.payload ?? {};
		if (body.type === "function_call" && QUESTION_TOOL.test(body.name ?? ""))
			return true;
		if (body.type === "task_started") {
			if (!payload.turn_id || body.turn_id === payload.turn_id) return false;
		}
	}
	return false;
}

// waitingOnUser() catches a main session that stops to wait for the user
// while nothing reaches the user: no open person's task on its Issues (the
// patrol pushes those, the user's and external parties' alike) and no
// question asked through Codex this turn.
export function waitingOnUser(payload, { dir = stateDir() } = {}) {
	if (!asksUser(payload?.last_assistant_message)) return "";
	const { owned, asks } = ownedAsks(payload.session_id, { dir });
	if (owned.length === 0 || asks.length > 0) return "";
	if (askedInTurn(payload)) return "";
	return [
		"你本轮在等用户，但本会话负责的 Issue 没有登记由用户处理的人工事项，用户不会收到这件事。",
		`只有四种原因可以等人：${Object.values(ASK_REASONS).join("、")}。`,
		`属于其中一种：\`node scripts/dev-agents/state.mjs blocker open human-<n> --agent main --issue <n> --who user --action "<做什么>" --reason irreversible|identity|scope\`（外部方用 \`--who <外部方> --reason external\`），巡检会推送给用户。`,
		"不属于：自己继续处理，不要停下来等人；需要其他会话做的，用 `node scripts/dev-agents/state.mjs notify <issue> <内容> --from <本会话 ID>` 交给它。",
	].join("\n");
}

const RUN = "(?:CI|检查|测试|验证|部署|发布|运行|workflow|Actions|Plan|Apply)";
// A wait word right after a negation, or a negation and「再」「继续」, is not a
// wait:「无需等待」「不需要等待部署」「不用再等待」「无需继续监控」.
const NOT =
	"(?<!(?:不|无|没|别|勿|无需|无须|不用|不必|不需|不需要|不再|没有|不会)(?:再|继续|去)?)";
const PENDING = `${NOT}(?:排队|进行中|运行中|仍在|还在|正在|等待|未完成|没完成|未结束|没结束|尚未|还没|尚无(?:完整)?结果|pending|queued|in_progress)`;
// One clause only: a comma or full stop ends the subject, so「CI 已通过，尚未
// 合入」is not a wait.「等」also means "and so on" (「CI、构建等检查已通过」), so
// it counts as waiting only where it starts a clause or a list item and the
// run is what it waits for:「等 CI 通过再合入」. A person after「等」, or a run
// that comes after「后」「再」「才」, is the next step, not the wait:「等你确认后再
// 部署」.
const CLAUSE = "[^。，；,;！？!?\\n]";
const CLAUSE_START =
	"(?:^|[。，；,;！？!?\\n])\\s*(?:[-*+>]\\s+|\\d+[.)、]\\s*)?";
const PERSON = "(?:你|您|用户|对方|他|她|人|大家|评审|reviewer)";
const RUN_WAIT = new RegExp(
	[
		`${RUN}${CLAUSE}{0,12}${PENDING}`,
		`${NOT}(?:等待|在等|等着|跟踪|监控)${CLAUSE}{0,8}${RUN}`,
		`${CLAUSE_START}(?:我|先|再|会|还|就|要|需要|继续|仍)*等(?:到)?(?!\\s*${PERSON})[^。，；,;！？!?\\n后再才]{0,8}${RUN}`,
		`${NOT}监控(?:继续|仍在)`,
	].join("|"),
	"i",
);

// waitsOnRun() tells whether a reply waits on CI, a deploy or another run,
// ignoring negations such as「无需等待部署」.
export function waitsOnRun(text) {
	return RUN_WAIT.test(String(text ?? ""));
}

// waitingOnRun() catches a main session that ends its turn waiting on CI, a
// deploy or another run without a blocker: nothing calls it back when the run
// ends, so it would poll turn after turn instead.
export function waitingOnRun(payload, { dir = stateDir() } = {}) {
	if (!waitsOnRun(payload?.last_assistant_message)) return "";
	const owned = ownedBy(payload.session_id, { dir });
	if (owned.length === 0) return "";
	const covered = listBlockers({ dir }).some(
		(record) =>
			record.status !== "resolved" &&
			(record.waiting ?? []).some((number) => owned.includes(number)),
	);
	if (covered) return "";
	return [
		"你本轮在等 CI、部署或运行结果，但本会话负责的 Issue 没有登记卡点，结果出来时巡检不会叫回你。",
		'登记一个卡点后结束本轮，不在回合里轮询：等 PR 用 `node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <n> --wait pr:<PR>`，等部署用 `--wait deployed:<目标>:<PR>`，等其他运行用 `--wait event --conclusion "<在等什么>" --check-at <ISO 时间>`。',
	].join("\n");
}

export async function handle(
	payload,
	{ dir = stateDir(), rules = (root) => refreshRules(root, { dir }) } = {},
) {
	const cwd = typeof payload?.cwd === "string" ? payload.cwd : process.cwd();
	const root = repositoryRoot(cwd);
	if (!root) return null;
	const event = payload?.hook_event_name;
	if (event === "PreToolUse") {
		const reason = await evaluate(payload, {
			workflowPathOfRun,
			checkPullRequestCreate: (argv) => checkPullRequestCreate(argv, cwd),
		});
		return reason
			? {
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason: reason,
					},
				}
			: null;
	}
	if (event === "SessionStart") {
		if (payload.source === "startup") refreshDetachedCheckout(root);
		const card = taskCard({ session: payload.session_id, cwd, dir });
		return card
			? {
					hookSpecificOutput: {
						hookEventName: "SessionStart",
						additionalContext: card,
					},
				}
			: null;
	}
	if (event === "UserPromptSubmit" || event === "Stop") {
		if (event === "Stop" && payload.stop_hook_active) return null;
		const text = [
			rules(root),
			renderNotices(takeNotices(payload.session_id, { dir })),
			event === "Stop" ? waitingOnUser(payload, { dir }) : "",
			event === "Stop" ? waitingOnRun(payload, { dir }) : "",
		]
			.filter(Boolean)
			.join("\n\n");
		if (!text) return null;
		return event === "Stop"
			? { decision: "block", reason: text }
			: {
					hookSpecificOutput: {
						hookEventName: "UserPromptSubmit",
						additionalContext: text,
					},
				};
	}
	return null;
}

async function main() {
	let payload;
	try {
		payload = JSON.parse(readFileSync(0, "utf8"));
	} catch {
		return;
	}
	try {
		const output = await handle(payload);
		if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
	} catch (error) {
		process.stderr.write(
			`agent-infra hook skipped: ${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	await main();
