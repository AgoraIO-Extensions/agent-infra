#!/usr/bin/env node
// Codex hook entry for this repository. Register it once in the user-level
// Codex hooks file (see docs/agents/development-harness.md); it ignores
// sessions outside agent-infra checkouts, except one whose working directory
// is gone while it owns Issues, and fails open on internal errors.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	acceptanceCriteriaNotPassed,
	closesPrimaryIssue,
	evaluateIssueGate,
	extractPrimaryIssueNumbers,
} from "../../.github/scripts/pr-gates.mjs";
import {
	observeP3Caller,
	renderCallerObservation,
} from "./caller-diagnostic.mjs";
import { evaluate } from "./guard.mjs";
import { bindingHint } from "./p3-caller.mjs";
import { MAX_BEHIND } from "./pr-blockers.mjs";
import { legacyRunWait, legacyWaitHint } from "./pr-wait.mjs";
import { hasFlag, optionValues } from "./shell.mjs";
import {
	ASK_ACTION_MAX,
	ASK_REASONS,
	codexQueued,
	consumeWake,
	finishWakeReview,
	isForeignOrcaWake,
	noticeWakeToken,
	ownedAsks,
	ownedBy,
	renderNotices,
	renewLease,
	rootThreadMeta,
	startWakeReview,
	stateDir,
	TOOL_INBOX_COMMAND,
	takeNotices,
	taskCard,
	toolInbox,
	UUID,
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
			// Write only origin/main: an empty --refmap keeps configured fetch
			// mappings (one onto the local main, say) from updating other refs.
			git(
				"git",
				[
					"-C",
					root,
					"fetch",
					"-q",
					"--no-tags",
					"--refmap=",
					"origin",
					"+refs/heads/main:refs/remotes/origin/main",
				],
				{ timeout },
			);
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
// the latest main as a detached HEAD unless HEAD has commits of its own. Codex
// Desktop switches the checkout to the local main when a conversation is
// created there; the local main branch itself is never moved. Other branches,
// local changes and fetch failures are kept, also when they appear during the
// fetch. git has no conditional checkout, so a git command run in the same
// checkout during the final second is left to git's own checkout safety.
export function refreshDetachedCheckout(
	root,
	{ fetchTimeout = 12_000, checkoutTimeout = 20_000, git = run } = {},
) {
	const call = (args, timeout = 5_000) =>
		git("git", ["--no-optional-locks", "-C", root, ...args], { timeout });
	const branch = () => {
		try {
			return call(["symbolic-ref", "-q", "HEAD"]);
		} catch (error) {
			// Exit code 1 means a detached HEAD; anything else is a failure.
			if (error?.status === 1) return "detached";
			throw error;
		}
	};
	// The branch is read on both sides of one status call that reads the
	// commit and the working tree, so a switch in between is seen. Untracked
	// files count even when the configuration hides them.
	const snapshot = () => {
		const head = branch();
		const lines = call(
			["status", "--porcelain=v2", "--branch", "--untracked-files=all"],
			10_000,
		).split("\n");
		const oid = lines
			.find((line) => line.startsWith("# branch.oid "))
			?.slice("# branch.oid ".length);
		if (lines.some((line) => line && !line.startsWith("# "))) return undefined;
		if (
			branch() !== head ||
			(head !== "detached" && head !== "refs/heads/main")
		)
			return undefined;
		return { head, oid, key: `${head} ${oid}` };
	};
	try {
		const before = snapshot();
		if (!before) return;
		if (
			!fetchMain(root, git, undefined, { attempts: 1, timeout: fetchTimeout })
		)
			return;
		const target = call([
			"rev-parse",
			"--verify",
			"refs/remotes/origin/main^{commit}",
		]);
		if (before.head === "detached" && before.oid === target) return;
		call(["merge-base", "--is-ancestor", before.oid, target]);
		// Read again: the branch, the commit or the tree may change during the fetch.
		if (snapshot()?.key !== before.key) return;
		call(["checkout", "-q", "--detach", target], checkoutTimeout);
	} catch {
		// Keep the checkout when it is diverged, offline or the checkout fails.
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
const SCAN_CHUNK_BYTES = 1024 * 1024;
// Turn starts and question calls are short lines; a longer line (a large tool
// output) is skipped unread, so the scan holds at most this much of a line.
const SCAN_LINE_BYTES = 4 * 1024 * 1024;

// linesBackward() yields the lines of a file from its end to its start,
// reading fixed-size chunks, so memory stays bounded however large the file
// is. A line longer than `maxLine` comes back as null.
export function* linesBackward(
	path,
	{ chunk = SCAN_CHUNK_BYTES, maxLine = SCAN_LINE_BYTES } = {},
) {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		let position = size;
		// The end of a line whose start lies in an earlier chunk.
		let carry = Buffer.alloc(0);
		let oversize = false;
		while (position > 0) {
			const length = Math.min(chunk, position);
			position -= length;
			const buffer = Buffer.alloc(length);
			readSync(fd, buffer, 0, length, position);
			let end = length;
			while (end > 0) {
				const index = buffer.lastIndexOf(0x0a, end - 1);
				if (index === -1) break;
				const piece = buffer.subarray(index + 1, end);
				yield oversize || carry.length + piece.length > maxLine
					? null
					: Buffer.concat([piece, carry]).toString("utf8");
				carry = Buffer.alloc(0);
				oversize = false;
				end = index;
			}
			if (oversize) continue;
			carry = Buffer.concat([buffer.subarray(0, end), carry]);
			if (carry.length > maxLine) {
				oversize = true;
				carry = Buffer.alloc(0);
			}
		}
		if (size > 0) yield oversize ? null : carry.toString("utf8");
	} finally {
		closeSync(fd);
	}
}

// askedInTurn() tells whether the turn that is stopping called the question
// tool. It reads the transcript backwards to the start of that turn, however
// far back that is; without a readable transcript, or when the file starts
// before any start of this turn is found, it answers no, so the reminder
// stays.
export function askedInTurn(payload, { lines = linesBackward } = {}) {
	const path = payload?.transcript_path;
	if (typeof path !== "string" || !path.endsWith(".jsonl")) return false;
	try {
		for (const line of lines(path)) {
			// Only these two kinds of line matter; inside a JSON string a quote
			// is escaped, so tool output cannot match.
			if (
				!line ||
				!(line.includes('"task_started"') || line.includes('"function_call"'))
			)
				continue;
			let item;
			try {
				item = JSON.parse(line);
			} catch {
				continue;
			}
			const body = item?.payload ?? {};
			if (body.type === "function_call" && QUESTION_TOOL.test(body.name ?? ""))
				return true;
			if (
				body.type === "task_started" &&
				(!payload.turn_id || body.turn_id === payload.turn_id)
			)
				return false;
		}
	} catch {
		return false;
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
		`属于其中一种：\`node scripts/dev-agents/state.mjs blocker open human-<n> --agent main --issue <n> --who user --action "<一句请求，${ASK_ACTION_MAX} 字以内>" --reason irreversible|identity|scope --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" --reversible yes|no\`（外部方先问用户是否保留这个依赖，保留后用 \`--who <外部方> --reason external\`），巡检会推送给用户。`,
		"不属于：自己继续处理，不要停下来等人；需要其他会话做的，用 `node scripts/dev-agents/state.mjs notify <issue> <内容> --from <本会话 ID>` 交给它。",
	].join("\n");
}

function preToolInbox(payload, dir, now) {
	if (
		payload.tool_name !== "Bash" ||
		typeof payload.tool_input?.command !== "string" ||
		typeof payload.tool_use_id !== "string" ||
		!payload.tool_use_id ||
		Object.hasOwn(payload, "agent_type") ||
		Object.hasOwn(payload, "agent_id") ||
		payload.parent_tool_use_id ||
		payload.tool_target_is_remote === true ||
		typeof payload.session_id !== "string" ||
		!UUID.test(payload.session_id) ||
		typeof payload.turn_id !== "string" ||
		!UUID.test(payload.turn_id) ||
		typeof payload.transcript_path !== "string" ||
		typeof payload.cwd !== "string"
	)
		return null;
	const transcript = rootThreadMeta(payload.transcript_path);
	if (
		transcript?.id !== payload.session_id ||
		!["cli", "vscode", "app-server", "appServer"].includes(transcript?.source)
	)
		return null;
	const command = payload.tool_input.command.trim();
	const receipt = command.startsWith(`${TOOL_INBOX_COMMAND} `)
		? command.slice(TOOL_INBOX_COMMAND.length + 1)
		: "";
	const additionalContext = toolInbox(payload.session_id, payload.turn_id, {
		dir,
		now,
		receive:
			command === TOOL_INBOX_COMMAND ||
			/^[a-f0-9]{12} [a-f0-9-]{36}$/.test(receipt),
		receipt,
	});
	return additionalContext
		? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } }
		: null;
}

export async function handle(
	payload,
	{
		dir = stateDir(),
		rules = (root) => refreshRules(root, { dir }),
		now = new Date(),
		queued = codexQueued(),
		ownRoot = () =>
			repositoryRoot(fileURLToPath(new URL(".", import.meta.url))),
		observeCaller = ({ command, cwd: observationCwd }) =>
			observeP3Caller({ command, cwd: observationCwd }),
		p3Sources,
	} = {},
) {
	const event = payload?.hook_event_name;
	const cwd = typeof payload?.cwd === "string" ? payload.cwd : process.cwd();
	// A session whose working directory is gone (its worktree was cleaned up)
	// but that still owns Issues is handled from the checkout this hook runs
	// from, so it keeps its lease, notices and wake-up mark (#5454). Nothing
	// runs in the missing directory, and only the turn events are handled.
	const homeless =
		!existsSync(cwd) && ownedBy(payload?.session_id, { dir }).length > 0;
	const root = homeless
		? ownRoot()
		: existsSync(cwd)
			? repositoryRoot(cwd)
			: null;
	if (!root) return null;
	if (
		event === "UserPromptSubmit" &&
		isForeignOrcaWake(payload.session_id, payload.prompt, { dir })
	)
		return {
			decision: "block",
			reason: "这条 Orca 唤醒属于另一个 Codex 线程。",
		};
	// Every hook event renews the session's lease, so the lease is the time of
	// its last hook event and a session that is working is never judged idle.
	try {
		renewLease(payload?.session_id, { dir, now });
	} catch {
		// No usable session ID: nothing to renew.
	}
	if (homeless && event !== "UserPromptSubmit" && event !== "Stop") return null;
	if (event === "PreToolUse") {
		const guardReason = await evaluate(payload, {
			workflowPathOfRun,
			p3Sources,
			p3Root: root,
			checkPullRequestCreate: (argv) => checkPullRequestCreate(argv, cwd),
		});
		// The wait hint never grants permissions or takes pending notices.
		let reason = guardReason;
		try {
			reason ??= legacyRunWait(payload, { dir, now: now.getTime() });
		} catch {
			// A local wait-state error must not interfere with the inbox.
		}
		if (reason)
			return {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				},
			};
		let callerObservation = "";
		try {
			callerObservation = renderCallerObservation(
				await observeCaller({
					command: payload.tool_input?.command,
					cwd,
				}),
			);
		} catch {
			callerObservation = "";
		}
		const inbox = preToolInbox(payload, dir, now);
		let hint;
		try {
			hint = legacyWaitHint(payload, { dir, now: now.getTime() });
		} catch {
			return inbox;
		}
		const fingerprint = bindingHint(payload, root, p3Sources);
		if (!hint && !callerObservation && !fingerprint) return inbox;
		const additionalContext = [
			fingerprint,
			callerObservation,
			hint,
			inbox?.hookSpecificOutput.additionalContext,
		]
			.filter(Boolean)
			.join("\n\n");
		return {
			hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext },
		};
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
		// A turn has started: consumeWake() decides whether it releases the
		// session's queued wake-up.
		const submitting = event === "UserPromptSubmit";
		const consumed =
			submitting &&
			consumeWake(payload.session_id, payload.prompt, { dir, now, queued });
		// A Stop hook asks for another round for its own checks once per turn
		// (`stop_hook_active` is set in that round), but injects notices that
		// arrived during the round at every Stop. A Stop with nothing to say
		// lets the turn end, and takeNotices() marks the session stopped.
		const repeated = event === "Stop" && payload.stop_hook_active;
		const rule = repeated ? "" : rules(root);
		const waiting =
			event === "Stop" && !repeated ? waitingOnUser(payload, { dir }) : "";
		let review = "";
		if (event === "Stop" && !payload.agent_type) {
			try {
				review = finishWakeReview(payload.session_id, payload.turn_id, {
					dir,
					now,
					repeated,
				});
			} catch {
				// A failed review must leave the regular Stop and inbox intact.
			}
		}
		const unread = takeNotices(payload.session_id, {
			dir,
			now,
			ending: event === "Stop" && !rule && !waiting && !review,
		});
		if (submitting && !payload.agent_type) {
			try {
				startWakeReview(
					payload.session_id,
					payload.turn_id,
					consumed && noticeWakeToken(payload.prompt) ? unread : [],
					{ dir },
				);
			} catch {
				// Do not lose notifications already taken from the inbox.
			}
		}
		const notices = renderNotices(unread, { session: payload.session_id, dir });
		const text = [rule, notices, waiting, review].filter(Boolean).join("\n\n");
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
