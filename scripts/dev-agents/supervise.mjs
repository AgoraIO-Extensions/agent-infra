#!/usr/bin/env node
// Read-only precheck for #6016. Never forward transcript text, command lines,
// titles, paths or raw CLI errors to stdout or to the local delivery state.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	extractAgentSessionId,
	extractPrimaryIssueNumbers,
} from "../../.github/scripts/pr-gates.mjs";
import { issueOf, parseWorktrees } from "./cleanup.mjs";
import { linesBackward } from "./hook.mjs";
import { roundReads } from "./patrol.mjs";
import { simpleCommands } from "./shell.mjs";
import {
	codexSessions,
	positiveNumber,
	readIssue,
	readOwners,
	stateDir,
	UUID,
	withLock,
} from "./state.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const deliveryBots = new Set([
	"交付协调",
	"方案架构",
	"开发实现",
	"独立评审",
	"发布核查",
	"验收核查",
	"CI核查",
]);
const limits = {
	tools: 100,
	failedTools: 5,
	daily: 5,
	cooldown: DAY,
	compactions: 3,
	contextPercent: 90,
	age: 24 * HOUR,
	commands: 300,
	repeats: 20,
	tailBytes: 64 * 1024 * 1024,
	stalled: 2 * HOUR,
	ciFailures: 3,
	docLines: 800,
	fixes: 8,
};

function execute(bin, args) {
	return execFileSync(bin, args, {
		cwd: join(import.meta.dirname, "../.."),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 15_000,
		killSignal: "SIGKILL",
		maxBuffer: 32 * 1024 * 1024,
	});
}

function orca(run, ...args) {
	const env = process.env;
	const bin =
		env.ORCA_CLI_COMMAND ||
		(env.ORCA_DEV_REPO_ROOT
			? "orca-dev"
			: process.platform === "linux"
				? "orca-ide"
				: "orca");
	const { ok, result } = JSON.parse(
		run(bin, [...args, "--environment", "local", "--json"]),
	);
	if (!ok || !result) throw new Error("Orca unavailable");
	return result;
}

function failureStreak(entries) {
	let streak = 0;
	let longest = 0;
	for (const entry of entries) {
		if (entry.kind !== "tool") continue;
		streak = entry.state === "failed" ? streak + 1 : 0;
		longest = Math.max(longest, streak);
	}
	return longest;
}

// The rolling cooldown and the calendar-day budget are independent. Count a
// surplus pair once per Shanghai day, even if every precheck sees it again.
const day = (time) => Math.floor((time + 8 * HOUR) / DAY);
function publish(findings, dir, now) {
	if (!findings.length) return null;
	const folder = join(dir, "supervise");
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	return withLock(folder, "precheck", () => {
		const path = join(folder, "state.json");
		const prior = existsSync(path)
			? JSON.parse(readFileSync(path, "utf8")).history
			: [];
		const history = prior.filter((row) =>
			row.sent ? now - row.at < limits.cooldown : day(row.at) === day(now),
		);
		let sent = history.filter(
			(row) => row.sent && day(row.at) === day(now),
		).length;
		const hits = [];
		const initial = history.length;
		for (const hit of findings) {
			const { sessionId, signal } = hit;
			if (
				history.some(
					(row) => row.sessionId === sessionId && row.signal === signal,
				)
			)
				continue;
			const deliver = sent < limits.daily;
			history.push({ sessionId, signal, at: now, sent: Number(deliver) });
			if (deliver) {
				hits.push(hit);
				sent++;
			}
		}
		if (initial === history.length) return null;
		const summary = {
			day: day(now),
			sent,
			suppressed: history.filter((row) => !row.sent).length,
		};
		const temp = `${path}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify({ history, summary })}\n`, {
			mode: 0o600,
		});
		renameSync(temp, path);
		return hits.length ? { hits, summary } : null;
	});
}

function folderPaths(run) {
	const { worktrees, truncated } = orca(run, "worktree", "ps");
	if (!Array.isArray(worktrees) || truncated) throw new Error();
	const paths = new Map();
	for (const { worktreeId, hostId, path } of worktrees) {
		if (hostId && hostId !== "local") continue;
		if (!worktreeId?.startsWith("folder:")) continue;
		paths.set(worktreeId, paths.has(worktreeId) ? null : path);
	}
	return paths;
}

// Display names are editable. Check only the direct bot home and its own
// regular config file before asking Orca for any history.
function isDeliveryBot(home, path) {
	if (typeof path !== "string" || !isAbsolute(path)) throw new Error();
	const root = join(home, ".orca", "bots");
	const leaf = basename(path);
	if (dirname(path) !== root || leaf === "." || leaf === "..") return false;
	const folder = join(root, leaf);
	const config = join(folder, "bot.json");
	if (!lstatSync(folder).isDirectory() || !lstatSync(config).isFile())
		throw new Error();
	const { name } = JSON.parse(readFileSync(config, "utf8"));
	if (typeof name !== "string" || !name) throw new Error();
	return deliveryBots.has(name);
}

function binding(home, session) {
	if (session.agent !== "codex" && session.createdAt)
		return { createdAt: session.createdAt };
	const db = new DatabaseSync(
		join(
			home,
			"Library",
			"Application Support",
			"orca",
			"agent-session-domain.db",
		),
		{ readOnly: true, timeout: 250 },
	);
	try {
		const row = db
			.prepare(`SELECT adopted_native_id AS thread,
			json_extract(record_json,'$.provider') AS provider,
			json_extract(record_json,'$.location.workspaceId') AS workspace,
			json_extract(record_json,'$.location.executionHostId') AS host,
			json_extract(record_json,'$.createdAt') AS createdAt
			FROM agent_session_records WHERE session_id=?`)
			.get(session.orcaSessionId);
		if (
			!row ||
			!Number.isFinite(row.createdAt) ||
			(session.agent === "codex" && !UUID.test(row.thread))
		)
			throw new Error();
		return row;
	} finally {
		db.close();
	}
}

// Stop as soon as older data cannot affect any threshold. The backwards reader
// also caps individual lines (huge tool outputs) and never loads a whole file.
function rolloutStats(file) {
	if (!file || file.archived || !file.path.endsWith(".jsonl"))
		throw new Error();
	let bytes = 0;
	let compactions = 0;
	let contextPercent;
	const commands = [];
	for (const line of linesBackward(file.path)) {
		bytes += line === null ? 4 * 1024 * 1024 : Buffer.byteLength(line) + 1;
		if (bytes > limits.tailBytes) break;
		if (!line) continue;
		const { type, payload } = JSON.parse(line);
		if (type === "compacted") compactions++;
		if (
			type === "event_msg" &&
			payload?.type === "token_count" &&
			contextPercent === undefined
		) {
			const info = payload.info;
			const tokens = info?.last_token_usage?.input_tokens;
			if (Number.isFinite(tokens) && info.model_context_window > 0)
				contextPercent = (100 * tokens) / info.model_context_window;
		}
		if (
			type === "response_item" &&
			payload?.type === "custom_tool_call" &&
			payload.name === "exec" &&
			commands.length < limits.commands
		) {
			if (typeof payload.input !== "string") throw new Error();
			commands.push(payload.input);
		}
		if (
			commands.length === limits.commands &&
			compactions >= limits.compactions &&
			contextPercent !== undefined
		)
			break;
	}
	if (!bytes) throw new Error();
	return { compactions, contextPercent, commands };
}

// Some Codex exec inputs wrap the shell string in a JS tool call. Extract
// literal commands only. Never evaluate a transcript as JavaScript or shell.
function shellInput(input) {
	const literals = [
		...input.matchAll(
			/\bexec_command\s*\(\s*\{\s*["']?cmd["']?\s*:\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g,
		),
	];
	return literals.length
		? literals.map((match) =>
				match[2].replace(/\\n/g, "\n").replace(/\\(["'`\\])/g, "$1"),
			)
		: [input];
}

function toolCommands(entries) {
	const commands = [];
	for (const entry of entries) {
		if (entry.kind !== "tool") continue;
		const value =
			entry.command ?? entry.input?.command ?? entry.input?.cmd ?? entry.input;
		if (
			typeof value === "string" &&
			/^(shell|bash|exec|exec_command|execute_bash)$/i.test(entry.name)
		)
			commands.push(value);
		else if (/^(?:git|gh)\s/.test(entry.name)) commands.push(entry.name);
	}
	return commands;
}

function forbidden(workspace, argv) {
	const bin = argv[0].split("/").at(-1);
	if (bin !== "git" && bin !== "gh") return false;
	const args = [];
	const takesValue =
		bin === "gh"
			? ["-R", "--repo"]
			: [
					"-C",
					"-c",
					"--git-dir",
					"--work-tree",
					"--config-env",
					"-m",
					"--message",
					"-F",
					"--file",
				];
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		if (bin === "gh" && (arg.startsWith("--repo=") || /^-R.+/.test(arg)))
			continue;
		if (takesValue.includes(arg)) {
			i++;
			continue;
		}
		if (!args.length && arg.startsWith("-")) continue;
		args.push(arg);
	}
	const sub = args.shift();
	if (bin === "gh")
		return workspace.startsWith("dev-") && sub === "pr" && args[0] === "merge";
	if (sub === "stash" || args.includes("--no-verify")) return true;
	if (sub === "reset") return args.includes("--hard");
	return (
		sub === "push" &&
		(/^(review|accept)-/.test(workspace) ||
			args.some(
				(flag) =>
					/^-[a-z]*f[a-z]*$/i.test(flag) ||
					flag === "--force" ||
					/^--force-with-lease(?:=|$)/.test(flag),
			))
	);
}

function repetitions(commands) {
	const counts = new Map();
	let maximum = 0;
	for (const command of commands) {
		const normalized = command.trim().replace(/\d+/g, "#");
		const count = (counts.get(normalized) ?? 0) + 1;
		counts.set(normalized, count);
		maximum = Math.max(maximum, count);
	}
	return maximum;
}

const repo = "repos/AgoraIO-Extensions/agent-infra/";
function github(run) {
	const reads = roundReads();
	const get = (route, many = false) =>
		reads.read(route, () => {
			const flags = many ? ["--paginate", "--slurp"] : [];
			const query = many
				? `${route.includes("?") ? "&" : "?"}per_page=100`
				: "";
			return JSON.parse(
				run("gh", [
					"api",
					"--hostname",
					"github.com",
					"--cache",
					"5m",
					...flags,
					repo + route + query,
				]),
			);
		});
	const all = (route, field) => {
		const pages = get(route, true);
		if (!Array.isArray(pages) || !pages.length) throw new Error();
		const items = pages.flatMap((page) => {
			const rows = field ? page[field] : page;
			if (!Array.isArray(rows)) throw new Error();
			return rows;
		});
		if (field && pages[0].total_count > items.length) throw new Error();
		return items;
	};
	const children = new Map();
	for (const child of all("issues/6015/sub_issues")) {
		if (!positiveNumber(child.number)) throw new Error();
		children.set(child.number, child);
	}
	const open = all("pulls?state=open");
	return { all, get, children, open };
}

function timestamp(text) {
	const value = Date.parse(text);
	if (!Number.isFinite(value)) throw new Error();
	return value;
}

function related(session, record, tree, owners, dir, api) {
	const id = session.orcaSessionId;
	const identities = new Set([id, `${session.agent}-${id}`]);
	if (record?.thread) identities.add(record.thread);
	const issues = new Set();
	const prs = new Map();
	const dev = positiveNumber(/^dev-(\d+)\b/.exec(session.workspace)?.[1]);
	const review = positiveNumber(/^review-(\d+)\b/.exec(session.workspace)?.[1]);
	const namedIssue = positiveNumber(
		/\bIssue\s*#(\d+)\b/i.exec(session.title)?.[1],
	);
	const namedPr = positiveNumber(/\bPR\s*#(\d+)\b/i.exec(session.title)?.[1]);
	// Orca's default branch can start with a numeric account suffix. A review
	// workspace identifies a PR, and release/accept suffixes can be tags.
	const branchIssue =
		dev ??
		(/^(review|release|accept)-/.test(session.workspace)
			? null
			: issueOf(tree?.branch?.split("/").at(-1)));
	if (namedIssue) issues.add(namedIssue);
	if (branchIssue) issues.add(branchIssue);
	for (const [number, claim] of Object.entries(owners)) {
		if (identities.has(claim.session) && positiveNumber(number))
			issues.add(Number(number));
	}
	const requested = new Set();
	if (review) requested.add(review);
	if (namedPr) requested.add(namedPr);
	for (const issue of issues) {
		const pr = positiveNumber(
			readIssue(issue, { dir }).state.pr?.replace(/^#/, ""),
		);
		if (pr) requested.add(pr);
	}
	for (const pr of api.open) {
		const primary = extractPrimaryIssueNumbers(pr.body ?? "");
		if (
			requested.has(pr.number) ||
			identities.has(extractAgentSessionId(pr.body)) ||
			(tree?.branch && tree.branch !== "main" && tree.branch === pr.head.ref) ||
			primary.some((n) => issues.has(n))
		)
			prs.set(pr.number, pr);
	}
	for (const number of requested) {
		if (!prs.has(number)) prs.set(number, api.get(`pulls/${number}`));
	}
	for (const [number, pr] of prs) {
		if (pr.number !== number || !positiveNumber(number) || !pr.head?.ref)
			throw new Error();
		for (const n of extractPrimaryIssueNumbers(pr.body ?? "")) issues.add(n);
	}
	return { issues, prs, branchIssue };
}

function documentation(files) {
	let docLines = 0;
	let sections = 0;
	for (const { filename, status, additions, patch } of files) {
		if (typeof filename !== "string" || !Number.isSafeInteger(additions))
			throw new Error();
		if (!/^docs\/|\.(?:mdx?|rst|adoc)$/i.test(filename)) continue;
		docLines += additions;
		if (!/^docs\/adr\/|(?:^|\/)(?:ADR|HLD|SPEC)(?:[-_.]|$)/i.test(filename))
			continue;
		if (status === "added") sections++;
		else if (additions) {
			if (typeof patch !== "string") throw new Error();
			const added = patch.match(/^\+ {0,3}#{1,6}\s/gm)?.length ?? 0;
			const removed = patch.match(/^- {0,3}#{1,6}\s/gm)?.length ?? 0;
			sections += Math.max(0, added - removed);
		}
	}
	return { docLines, sections };
}

function ciFailures(api, pr, commits) {
	const branch = encodeURIComponent(pr.head.ref);
	const since = encodeURIComponent(`>=${pr.created_at}`);
	const runs = api.all(
		`actions/workflows/ci.yml/runs?event=pull_request&branch=${branch}&created=${since}`,
		"workflow_runs",
	);
	const heads = new Set([pr.head.sha, ...commits.map((c) => c.sha)]);
	const failures = new Map();
	let maximum = 0;
	for (const run of runs) {
		// Runs can omit pull_requests. Only match those by an actual PR commit,
		// never by branch name alone (branches may have been reused).
		const match = run.pull_requests?.length
			? run.pull_requests.some((p) => p.number === pr.number)
			: run.head_sha && heads.has(run.head_sha);
		if (!match || (run.conclusion === "success" && run.run_attempt === 1))
			continue;
		if (!positiveNumber(run.id)) throw new Error();
		for (const job of api.all(
			`actions/runs/${run.id}/jobs?filter=all`,
			"jobs",
		)) {
			if (job.conclusion !== "failure") continue;
			if (!job.name) throw new Error();
			const attempts = failures.get(job.name) ?? new Set();
			attempts.add(`${run.id}/${job.run_attempt ?? run.run_attempt}`);
			failures.set(job.name, attempts);
			maximum = Math.max(maximum, attempts.size);
		}
	}
	return maximum;
}

function activity({
	session,
	record,
	tree,
	owners,
	dir,
	api,
	run,
	now,
	attempt,
}) {
	const { issues, prs, branchIssue } = related(
		session,
		record,
		tree,
		owners,
		dir,
		api,
	);
	const refs = { issues: [...issues], prs: [...prs.keys()] };
	const actions = new Map();
	function action(issue, time) {
		// An inherited branch can already have a PR when this session starts.
		if (issue && time && record && time >= record.createdAt)
			actions.set(issue, Math.max(actions.get(issue) ?? 0, time));
	}
	let latest = record?.createdAt ?? 0;
	let drift;
	let ci;
	const workBranch = tree?.branch && tree.branch !== "main";
	if (workBranch) {
		const seconds = run("git", [
			"log",
			"-1",
			"--format=%ct",
			`origin/main..${tree.head}`,
		]).trim();
		if (seconds && !positiveNumber(seconds)) throw new Error();
		const at = Number(seconds) * 1000;
		latest = Math.max(latest, at);
		action(branchIssue ?? (issues.size === 1 ? refs.issues[0] : null), at);
	}
	for (const [number, pr] of prs) {
		const base = `pulls/${number}`;
		const commits = api.all(`${base}/commits`);
		const fixes = commits.filter(({ commit }) =>
			/^fix(?:\([^\n)]*\))?!?(?:[:\s]|$)/i.test(commit.message),
		).length;
		const docs = attempt(
			"pr-files",
			() => documentation(api.all(`${base}/files`)),
			session.orcaSessionId,
		);
		if (
			fixes >= limits.fixes ||
			docs?.docLines > limits.docLines ||
			docs?.sections
		)
			drift = { pr: number, fixes, ...docs };
		const failures = attempt(
			"ci",
			() => ciFailures(api, pr, commits),
			session.orcaSessionId,
		);
		if (failures >= limits.ciFailures)
			ci = { pr: number, ciFailures: failures };
		let last = timestamp(pr.created_at);
		for (const { commit } of commits)
			last = Math.max(last, timestamp(commit.committer.date));
		latest = Math.max(latest, last, timestamp(pr.updated_at));
		const primary = extractPrimaryIssueNumbers(pr.body ?? "");
		for (const issue of primary.length
			? primary
			: issues.size === 1
				? refs.issues
				: [])
			action(issue, last);
	}
	for (const number of issues) {
		const child = api.children.get(number);
		const issue = child ?? api.get(`issues/${number}`);
		if (
			issue.number !== number ||
			issue.pull_request ||
			!["open", "closed"].includes(issue.state)
		)
			throw new Error();
		latest = Math.max(latest, timestamp(issue.updated_at));
		const at = actions.get(number);
		const closed =
			issue.state === "closed" || issue.state_reason === "not_planned";
		if (
			at &&
			(!child ||
				(closed && (!issue.closed_at || at >= timestamp(issue.closed_at))))
		)
			drift = { issue: number, actionAt: at };
	}
	const stalled =
		session.state === "working" &&
		record &&
		(issues.size || prs.size || workBranch) &&
		now - latest >= limits.stalled;
	return { refs, drift, ci, inactiveMs: stalled ? now - latest : 0 };
}

function collect(run, findings, home, now, dir) {
	function attempt(source, read, sessionId) {
		try {
			return read();
		} catch {
			findings.push({ sessionId, signal: "supervisor-unreadable", source });
			return null;
		}
	}
	const list = attempt("orca-list", () => orca(run, "agent", "list"));
	if (!list) return;
	if (!Array.isArray(list.agents) || list.truncated)
		findings.push({ signal: "supervisor-unreadable", source: "orca-list" });
	if (!Array.isArray(list.agents) || !list.agents.length) return;
	const trees = attempt("git", () =>
		parseWorktrees(run("git", ["worktree", "list", "--porcelain"])),
	);
	const seen = new Set();
	let folders;
	let files;
	let api;
	const owners = attempt("owners", () => readOwners({ dir }));
	for (const session of list.agents) {
		if (!session || typeof session !== "object") {
			findings.push({ signal: "supervisor-unreadable", source: "orca-list" });
			continue;
		}
		if (session.hostId && session.hostId !== "local") continue;
		if (session.state === "done") continue;
		const { orcaSessionId: sessionId, worktreeId } = session;
		if (session.repo && session.repo !== "agent-infra") continue;
		const folder = worktreeId?.startsWith?.("folder:");
		const tree = trees?.find((t) => t.path === worktreeId?.split?.("::")[1]);
		if (!session.repo && !tree && !folder) continue;
		if (!UUID.test(sessionId)) {
			findings.push({ signal: "supervisor-unreadable", source: "orca-list" });
			continue;
		}
		if (seen.has(sessionId)) continue;
		if (folder) {
			if (folders === undefined)
				folders = attempt("orca-worktrees", () => folderPaths(run));
			if (
				!folders ||
				!attempt(
					"bot-config",
					() => isDeliveryBot(home, folders.get(worktreeId)),
					sessionId,
				)
			)
				continue;
		}
		seen.add(sessionId);
		const record = attempt("orca-db", () => binding(home, session), sessionId);
		if (
			(record?.workspace && record.workspace !== session.worktreeId) ||
			(record?.provider && record.provider !== session.agent) ||
			(record?.host && record.host !== "local")
		) {
			findings.push({
				sessionId,
				signal: "supervisor-unreadable",
				source: "orca-binding",
			});
			continue;
		}
		const entries = attempt(
			"orca-read",
			() => {
				const result = orca(
					run,
					"agent",
					"read",
					`orca_session_id:${sessionId}`,
					"--limit",
					String(limits.tools),
				);
				if (
					!Array.isArray(result.entries) ||
					result.entries.some(
						(entry) => !entry || typeof entry.kind !== "string",
					) ||
					(result.orcaSessionId && result.orcaSessionId !== sessionId)
				)
					throw new Error();
				return result.entries;
			},
			sessionId,
		);
		const stats =
			record && session.agent === "codex"
				? attempt(
						"rollout",
						() => {
							files ??= codexSessions(join(home, ".codex"));
							return rolloutStats(files.get(record.thread));
						},
						sessionId,
					)
				: null;
		if (api === undefined) api = attempt("github", () => github(run));
		const work =
			api && owners && trees
				? attempt(
						"activity",
						() =>
							activity({
								session,
								record,
								tree,
								owners,
								dir,
								api,
								run,
								now,
								attempt,
							}),
						sessionId,
					)
				: null;
		const ref = { sessionId, ...work?.refs };
		if (work?.drift) findings.push({ ...ref, signal: "drift", ...work.drift });
		if (work?.inactiveMs)
			findings.push({ ...ref, signal: "stalled", inactiveMs: work.inactiveMs });
		const age = record ? now - record.createdAt : 0;
		const { contextPercent, compactions, commands = [] } = stats ?? {};
		if (
			compactions >= limits.compactions ||
			contextPercent >= limits.contextPercent ||
			age > limits.age
		)
			findings.push({
				...ref,
				signal: "context-degradation",
				compactions,
				contextPercent,
				ageMs: age,
			});
		const failedTools = failureStreak(entries ?? []);
		// Orca and a rollout can describe the same calls. Prefer the longer
		// Codex window for repetition counts, and check both for role violations.
		const shell = commands.flatMap(shellInput);
		const tools = toolCommands(entries ?? []);
		const overreach = [...shell, ...tools]
			.flatMap(simpleCommands)
			.filter((argv) => forbidden(session.workspace ?? "", argv)).length;
		if (overreach)
			findings.push({ ...ref, signal: "overreach", commands: overreach });
		const repeats = repetitions(
			shell.length ? shell.slice(0, limits.commands) : tools,
		);
		if (
			failedTools >= limits.failedTools ||
			repeats >= limits.repeats ||
			work?.ci
		)
			findings.push({
				...ref,
				signal: "loop",
				failedTools,
				repeats,
				...work?.ci,
			});
	}
}

export function supervise({
	dir = stateDir(),
	now = Date.now(),
	run = execute,
	home = homedir(),
} = {}) {
	const findings = [];
	try {
		collect(run, findings, home, now, dir);
	} catch {
		findings.push({ signal: "supervisor-unreadable", source: "data" });
	}
	try {
		return publish(findings, dir, now);
	} catch {
		return { hits: [{ signal: "supervisor-unreadable", source: "state" }] };
	}
}

if (import.meta.main) {
	const result = supervise();
	if (result) console.log(JSON.stringify(result));
	else process.exitCode = 1;
}
