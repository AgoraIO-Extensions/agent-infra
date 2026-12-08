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
	renderNotices,
	stateDir,
	takeNotices,
	taskCard,
	userAsks,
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

// Refresh a clean checkout that is detached or on the local main: move it to
// the latest main as a detached HEAD unless HEAD has commits of its own, then
// fast-forward the local main when no worktree has it checked out. Codex
// Desktop switches the checkout to the local main when a conversation is
// created there. Other branches, local changes and fetch failures are kept,
// including a switch or an edit made while the refresh runs.
export function refreshDetachedCheckout(
	root,
	{ fetchTimeout = 12_000, checkoutTimeout = 20_000, git = run } = {},
) {
	const call = (args, timeout = 5_000) =>
		git("git", ["--no-optional-locks", "-C", root, ...args], { timeout });
	const commit = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
	// One status call reads the branch and the working tree together, so a
	// switch between two reads cannot pair an old branch with a new tree.
	// Untracked files count even when the status configuration hides them.
	const snapshot = () => {
		const lines = call(
			["status", "--porcelain=v2", "--branch", "--untracked-files=all"],
			10_000,
		).split("\n");
		const field = (name) =>
			lines
				.find((line) => line.startsWith(`# branch.${name} `))
				?.slice(`# branch.${name} `.length);
		const oid = field("oid");
		const head = field("head");
		if (lines.some((line) => line && !line.startsWith("# "))) return undefined;
		if (!commit.test(oid ?? "") || (head !== "(detached)" && head !== "main"))
			return undefined;
		return { from: head === "main" ? "main" : oid, oid };
	};
	const same = (a, b) => a?.from === b?.from && a?.oid === b?.oid;
	const reflog = () => {
		try {
			return call(["reflog", "show", "--format=%H %gs", "HEAD"])
				.split("\n")
				.filter(Boolean);
		} catch {
			return [];
		}
	};
	let before;
	let target;
	try {
		before = snapshot();
		if (!before) return;
		if (
			!fetchMain(root, git, undefined, { attempts: 1, timeout: fetchTimeout })
		)
			return;
		target = call(["rev-parse", "--verify", "origin/main^{commit}"]);
	} catch {
		return;
	}
	if (before.from === "main" || before.oid !== target) {
		try {
			call(["merge-base", "--is-ancestor", before.oid, target]);
		} catch {
			// HEAD has commits of its own: keep it, but still update the local main.
			target = undefined;
		}
		if (target) {
			try {
				const entries = reflog();
				if (!same(snapshot(), before)) return;
				call(["checkout", "-q", "--detach", target], checkoutTimeout);
				// git has no conditional checkout. The checkout's own reflog entry
				// names the state it left; when that is not the checked state, or the
				// tree changed meanwhile, put HEAD back where it was.
				const after = reflog();
				const ours =
					after.length > entries.length
						? /^(\S+) checkout: moving from (.+) to (\S+)$/u.exec(after[0])
						: null;
				if (!ours || ours[1] !== target || ours[3] !== target) return;
				if (
					ours[2] !== before.from ||
					!same(snapshot(), { from: target, oid: target })
				) {
					call(
						[
							"checkout",
							"-q",
							...(commit.test(ours[2]) ? ["--detach"] : []),
							ours[2],
						],
						checkoutTimeout,
					);
					return;
				}
			} catch {
				return;
			}
		}
	}
	try {
		if (snapshot()?.from === "main") return;
		call(["rev-parse", "-q", "--verify", "refs/heads/main"]);
		// A local fetch updates the branch only as a fast-forward of the value
		// it locks, and refuses a branch that any worktree has checked out.
		// --show-forced-updates keeps the fast-forward check when
		// fetch.showForcedUpdates=false would skip it.
		call([
			"fetch",
			"-q",
			"--show-forced-updates",
			"--no-prune",
			"--no-tags",
			"--no-write-fetch-head",
			".",
			"refs/remotes/origin/main:refs/heads/main",
		]);
	} catch {
		// Keep the local main when it is missing, has its own commits or is in use.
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

// refreshRules() keeps a long-running main session on the current rules: at
// most every 10 minutes it refreshes the checkout (see refreshDetachedCheckout,
// with timeouts that fit the hook's 30 seconds) and names the rule files that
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
		return files.length
			? `规则已更新（${before.slice(0, 9)} → ${after.slice(0, 9)}）：${files.join("、")}。继续之前先重读这些文件，按新规则处理。`
			: "";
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

// waitingOnUser() catches a main session that stops to wait for the user
// without a registered person's task, so the wait would reach nobody.
export function waitingOnUser(payload, { dir = stateDir() } = {}) {
	if (!asksUser(payload?.last_assistant_message)) return "";
	const { owned, asks } = userAsks(payload.session_id, { dir });
	if (owned.length === 0 || asks.length > 0) return "";
	return [
		"你本轮在等用户，但本会话负责的 Issue 没有登记由用户处理的人工事项，用户不会收到这件事。",
		`只有四种原因可以等人：${Object.values(ASK_REASONS).join("、")}。`,
		`属于其中一种：\`node scripts/dev-agents/state.mjs blocker open human-<n> --agent main --issue <n> --who user --action "<做什么>" --reason irreversible|identity|scope\`（外部方用 \`--who <外部方> --reason external\`），巡检会推送给用户。`,
		"不属于：自己继续处理，不要停下来等人；需要其他会话做的，用 `node scripts/dev-agents/state.mjs notify <issue> <内容> --from <本会话 ID>` 交给它。",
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
