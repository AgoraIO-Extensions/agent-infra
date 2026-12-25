#!/usr/bin/env node
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
// Read-only precheck for #6016. Never forward transcript text, command lines,
// titles, paths or raw CLI errors to stdout or to the local delivery state.
import { execute, remoteNode } from "./agent-binding.mjs";
import { identity } from "./agent-machines.mjs";
import { issueOf, parseWorktrees } from "./cleanup.mjs";
import { identityKey, readMachineRound, remote } from "./coordinate-check.mjs";
import { linesBackward } from "./hook.mjs";
import { simpleCommands } from "./shell.mjs";
import {
	codexSessions,
	positiveNumber,
	readIssue,
	readOwners,
	stateDir,
	withLock,
} from "./state.mjs";
import { ciWait } from "./supervise-ci.mjs";
import { github } from "./supervise-github.mjs";
import {
	forbidden,
	normalizedCommand,
	rolloutStats,
	shellInput,
} from "./supervise-session.mjs";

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

function orca(run, host, ...args) {
	const env = process.env;
	const bin =
		env.ORCA_CLI_COMMAND ||
		(env.ORCA_DEV_REPO_ROOT
			? "orca-dev"
			: process.platform === "linux"
				? "orca-ide"
				: "orca");
	const { ok, result } = JSON.parse(
		run(bin, [...args, "--environment", host, "--json"]),
	);
	if (ok !== true || !result) throw new Error("Orca unavailable");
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

// Stable numbers for faults without a session. Never store the source text in
// history. Legacy rows without a source still consume budget but cannot prove
// that any particular source was already reported.
const sourceIds = new Map([
	["orca-list", 1],
	["remote-list", 2],
	["github-round", 3],
	["github", 4],
	["git", 5],
	["owners", 6],
	["orca-worktrees", 7],
	["data", 8],
	["github-cache", 9],
	["lane", 10],
	["ownership", 11],
	["orca-binding", 12],
	["orca-db", 13],
]);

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
			const sourceId = sessionId ? undefined : sourceIds.get(hit.source);
			if (
				history.some(
					(row) =>
						row.sessionId === sessionId &&
						row.signal === signal &&
						row.sourceId === sourceId,
				)
			)
				continue;
			const deliver = sent < limits.daily;
			history.push({
				sessionId,
				signal,
				sourceId,
				at: now,
				sent: Number(deliver),
			});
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

// Display names are editable. Check only the direct bot home and its own
// regular config file before asking Orca for any history.
function isDeliveryBot(home, key) {
	if (key === false) return false;
	if (!key) throw new Error();
	const bots = join(home, ".orca", "bots");
	const matches = readdirSync(bots).filter((name) => identityKey(name) === key);
	if (matches.length !== 1) throw new Error();
	const path = join(bots, matches[0]);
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

function remoteSession(run, session) {
	const { orcaSessionId, agent, createdAt, thread, workspaceKey, pathKey } =
		session;
	if (!pathKey) throw new Error();
	const result = remoteNode(
		run,
		{
			session: {
				orcaSessionId,
				agent,
				createdAt,
				thread,
				workspaceKey,
				pathKey,
			},
			limits: {
				commands: limits.commands,
				tailBytes: limits.tailBytes,
				compactions: limits.compactions,
			},
		},
		[
			readFileSync(join(import.meta.dirname, "shell.mjs"), "utf8"),
			readFileSync(join(import.meta.dirname, "supervise-session.mjs"), "utf8"),
			"readRemote(simpleCommands);",
		].join("\n"),
	);
	const { record } = result;
	if (
		result.sessionId !== orcaSessionId ||
		result.workspaceKey !== workspaceKey ||
		record.provider !== agent ||
		record.host !== "local" ||
		record.createdAt !== createdAt ||
		(agent === "codex" && record.thread !== thread)
	)
		throw new Error();
	return result;
}

function toolCommands(entries) {
	const commands = [];
	for (const entry of entries) {
		if (entry.kind !== "tool") continue;
		const timestamp = entry.timestamp ?? entry.createdAt;
		const value =
			entry.command ?? entry.input?.command ?? entry.input?.cmd ?? entry.input;
		if (
			typeof value === "string" &&
			/^(shell|bash|exec|exec_command|execute_bash)$/i.test(entry.name)
		)
			commands.push({ input: value, timestamp });
		else if (/^(?:git|gh)\s/.test(entry.name))
			commands.push({ input: entry.name, timestamp });
	}
	return commands;
}

function repetitions(commands) {
	const counts = new Map();
	let maximum = 0;
	for (const { input, group } of commands) {
		const normalized = group ?? normalizedCommand(input);
		const count = (counts.get(normalized) ?? 0) + 1;
		counts.set(normalized, count);
		maximum = Math.max(maximum, count);
	}
	return maximum;
}

function related(session, tree, owners, dir, api, read) {
	const id = session.orcaSessionId;
	const identities = new Set([id, identity(session)]);
	const issues = new Set();
	const prs = new Map();
	const dev = positiveNumber(/^dev-(\d+)\b/.exec(session.workspace)?.[1]);
	const review = positiveNumber(/^review-(\d+)\b/.exec(session.workspace)?.[1]);
	const namedIssue = positiveNumber(session.namedIssue);
	const namedPr = positiveNumber(session.namedPr);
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
	const author = identityKey(identity(session));
	const branch =
		tree?.branch && tree.branch !== "main" ? identityKey(tree.branch) : null;
	for (const pr of api.open) {
		const sameBranch = branch && branch === pr.branch;
		const owned = pr.owner
			? author === pr.owner
			: (sameBranch && tree.head === pr.head) || review === pr.number;
		if (requested.has(pr.number) || owned || sameBranch || issues.has(pr.issue))
			prs.set(pr.number, { ...pr, owned });
	}
	for (const number of requested) {
		if (prs.has(number)) continue;
		const pr = read("pr", () => api.pull(number));
		if (pr) prs.set(number, pr);
	}
	for (const pr of prs.values()) if (pr.issue) issues.add(pr.issue);
	return {
		issues,
		prs,
		branchIssue,
		incomplete: api.incomplete(issues, requested),
	};
}

function ciFailures(api, pr, commits, current) {
	const heads = new Set(commits.map((c) => c.sha));
	heads.delete(pr.head);
	const runs = [
		...current,
		...[...heads].flatMap((head) => api.runs(pr, head)),
	];
	const failures = new Map();
	let maximum = 0;
	for (const run of runs) {
		if (run.conclusion === "success" && run.attempt === 1) continue;
		if (!positiveNumber(run.id)) throw new Error();
		for (const job of api.all(
			`actions/runs/${run.id}/jobs?filter=all`,
			"jobs",
		)) {
			if (job.conclusion !== "failure") continue;
			if (
				typeof job.name !== "string" ||
				!job.name ||
				(job.run_id !== undefined && job.run_id !== run.id) ||
				(job.head_sha !== undefined && job.head_sha !== run.head) ||
				!Number.isSafeInteger(job.run_attempt) ||
				job.run_attempt < 1 ||
				job.run_attempt > run.attempt
			)
				throw new Error();
			const attempts = failures.get(job.name) ?? new Set();
			attempts.add(`${run.id}/${job.run_attempt}`);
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
	// Only the stall decision needs a complete activity window. Preserve
	// independent drift, job and local signals when one source is missing.
	let uncertain = false;
	function read(source, fn) {
		const value = attempt(source, fn, session.orcaSessionId);
		if (value === null) uncertain = true;
		return value;
	}
	const { issues, prs, branchIssue, incomplete } = related(
		session,
		tree,
		owners,
		dir,
		api,
		read,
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
	let ciIncomplete = incomplete;
	const running = [];
	const workBranch = tree?.branch && tree.branch !== "main";
	if (workBranch) {
		const at = read("git-log", () => {
			const seconds =
				tree.seconds ??
				run("git", [
					"log",
					"-1",
					"--format=%ct",
					`origin/main..${tree.head}`,
				]).trim();
			if (seconds && !positiveNumber(seconds)) throw new Error();
			return Number(seconds) * 1000;
		});
		latest = Math.max(latest, at ?? 0);
		const actors = api.lanes.sessions.filter(
			(s) =>
				s.host === session.host &&
				s.pathKey === session.pathKey &&
				s.state !== "done",
		);
		if (actors.length === 1)
			action(branchIssue ?? (issues.size === 1 ? refs.issues[0] : null), at);
	}
	for (const [number, pr] of prs) {
		const base = `pulls/${number}`;
		const history = read("pr-commits", () => {
			const commits = api.all(`${base}/commits`);
			let last = pr.createdAt;
			let fixes = 0;
			for (const { at, fix } of commits) {
				if (fix) fixes++;
				last = Math.max(last, at);
			}
			if (commits.length && commits.at(-1).sha !== pr.head) throw new Error();
			return { commits, last, fixes };
		});
		const docs = attempt(
			"pr-files",
			() => api.all(`${base}/files`),
			session.orcaSessionId,
		);
		const fixes = history?.fixes;
		if (
			fixes >= limits.fixes ||
			docs?.docLines > limits.docLines ||
			docs?.sections
		)
			drift = { pr: number, fixes, ...docs };
		const current = read("ci", () => api.runs(pr, pr.head));
		if (!current && pr.owned && pr.state === "open") ciIncomplete = true;
		if (current && pr.owned && pr.state === "open")
			running.push(...current.filter((row) => row.status !== "completed"));
		if (current) {
			const failures = attempt(
				"ci-jobs",
				() => ciFailures(api, pr, history?.commits ?? [], current),
				session.orcaSessionId,
			);
			if (failures >= limits.ciFailures)
				ci = { pr: number, ciFailures: failures };
		}
		const last = history?.last ?? pr.createdAt;
		latest = Math.max(latest, last, pr.updatedAt);
		// An association, later commit on somebody else's PR or inherited
		// branch is useful for progress, but cannot identify the opener.
		const author = identity(session);
		if (author && pr.owner === identityKey(author))
			action(pr.issue, pr.createdAt);
	}
	for (const number of issues) {
		const issue = read("issue", () => api.issue(number));
		if (!issue) continue;
		latest = Math.max(latest, issue.updatedAt);
		const at = actions.get(number);
		if (!at) continue;
		const closed = issue.state === "closed" || issue.notPlanned;
		if (
			(closed && (!issue.closedAt || at >= issue.closedAt)) ||
			attempt(
				"lane",
				() => api.active(number, session.key, at),
				session.orcaSessionId,
			) === true
		)
			drift = { issue: number, actionAt: at };
	}
	const stalled =
		!uncertain &&
		!incomplete &&
		session.state === "working" &&
		record &&
		(issues.size || prs.size || workBranch) &&
		now - latest >= limits.stalled;
	return {
		refs,
		drift,
		ci,
		running,
		ciIncomplete,
		inactiveMs: stalled ? now - latest : 0,
	};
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
	let lanes;
	// Project-only Git lookup for repo-less agent rows and this scan's
	// independent checkout evidence may use the same local listing.
	let localTrees;
	function read(bin, args, input) {
		if (bin !== "git" || args[0] !== "worktree") return run(bin, args, input);
		if (localTrees === undefined) {
			localTrees = null;
			localTrees = run(bin, args, input);
		}
		if (localTrees === null) throw new Error();
		return localTrees;
	}
	try {
		lanes = readMachineRound({ dir, now, home, run: read });
	} catch {
		findings.push({ signal: "supervisor-unreadable", source: "github-cache" });
		return;
	}
	for (const host of lanes.unreadableHosts)
		findings.push({
			signal: "supervisor-unreadable",
			source: host === remote ? "remote-list" : "orca-list",
		});
	const candidates = [];
	for (const session of lanes.sessions) {
		const { host, orcaSessionId: sessionId } = session;
		if (
			!session.inScope ||
			session.state === "done" ||
			(host === remote && session.folder)
		)
			continue;
		if (session.folder) {
			if (!lanes.folders) {
				findings.push({
					signal: "supervisor-unreadable",
					source: "orca-worktrees",
				});
				continue;
			}
			const matches = lanes.folders.filter(
				(r) => r.workspaceKey === session.workspaceKey,
			);
			if (
				!attempt(
					"bot-config",
					() =>
						isDeliveryBot(
							home,
							matches.length === 1 ? matches[0].directoryKey : null,
						),
					sessionId,
				)
			)
				continue;
		}
		if (
			session.ambiguous ||
			session.bindingError ||
			!session.createdAt ||
			session.state === "unknown"
		) {
			findings.push({
				sessionId,
				signal: "supervisor-unreadable",
				source:
					session.bindingError ||
					(session.state === "unknown" ? "lane" : "orca-binding"),
			});
			continue;
		}
		candidates.push(session);
	}
	if (!candidates.length) {
		if (lanes.githubError)
			findings.push({ signal: "supervisor-unreadable", source: "github" });
		return;
	}
	const trees = candidates.some((s) => s.host === "local")
		? attempt("git", () =>
				parseWorktrees(read("git", ["worktree", "list", "--porcelain"])),
			)
		: [];
	const api = attempt("github", () => github(run, dir, now, findings, home));
	const owners = attempt("owners", () => readOwners({ dir }));
	let files;
	for (const session of candidates) {
		const { host, orcaSessionId: sessionId } = session;
		let tree =
			host === "local" &&
			trees?.find((t) => identityKey(t.path) === session.pathKey);
		const away =
			host === remote
				? attempt(
						"remote-session",
						() => remoteSession(run, session),
						sessionId,
					)
				: null;
		if (host === remote) {
			if (!away) continue;
			tree = attempt(
				"remote-git",
				() => {
					if (!away.tree?.branch || typeof away.tree.seconds !== "string")
						throw new Error();
					return away.tree;
				},
				sessionId,
			);
		}
		const record = { createdAt: session.createdAt, thread: session.thread };
		const entries = attempt(
			"orca-read",
			() => {
				const result = orca(
					run,
					host,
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
							if (away) {
								const { stats } = away;
								if (
									!Number.isSafeInteger(stats?.compactions) ||
									stats.compactions < 0 ||
									(stats.contextPercent !== undefined &&
										!Number.isFinite(stats.contextPercent)) ||
									!Array.isArray(stats.commands) ||
									stats.commands.length > limits.commands ||
									!Number.isSafeInteger(stats.overreach) ||
									stats.overreach < 0 ||
									stats.commands.some(
										(c) =>
											!Number.isSafeInteger(c?.group) ||
											c.group < 0 ||
											c.group >= limits.commands ||
											(c.timestamp !== null &&
												!Number.isSafeInteger(c.timestamp)),
									)
								)
									throw new Error();
								return stats;
							}
							files ??= codexSessions(join(home, ".codex"));
							const file = files.get(record.thread);
							if (!file || file.archived || !file.path.endsWith(".jsonl"))
								throw new Error();
							return rolloutStats(linesBackward(file.path), limits);
						},
						sessionId,
					)
				: null;
		const work =
			api && owners && (away ? tree : trees)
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
		const age = record ? now - record.createdAt : 0;
		const { contextPercent, compactions, commands = [] } = stats ?? {};
		const shell = away
			? commands
			: commands.flatMap((c) =>
					shellInput(c.input).map((input) => ({
						input,
						timestamp: c.timestamp,
					})),
				);
		const tools = toolCommands(entries ?? []);
		const { counted, waiting } = ciWait(
			shell.length ? shell.slice(0, limits.commands).reverse() : tools,
			work?.running ?? [],
			now,
			host === "local" && (!work || work.ciIncomplete),
		);
		if (work?.inactiveMs && !waiting)
			findings.push({ ...ref, signal: "stalled", inactiveMs: work.inactiveMs });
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
		const overreach =
			(away && stats ? stats.overreach : 0) +
			[...(away ? [] : shell), ...tools]
				.flatMap((c) => simpleCommands(c.input))
				.filter((argv) => forbidden(session.workspace, argv, host === remote))
				.length;
		if (overreach)
			findings.push({ ...ref, signal: "overreach", commands: overreach });
		const repeats = repetitions(counted);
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
