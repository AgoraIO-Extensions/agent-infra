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
import { readRemoteBinding } from "./agent-binding.mjs";
import { issueOf, parseWorktrees } from "./cleanup.mjs";
import {
	identityKey,
	readCachedLanes,
	remote,
	validHostScope,
} from "./coordinate-check.mjs";
import { linesBackward } from "./hook.mjs";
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
import { ciWait } from "./supervise-ci.mjs";
import { github } from "./supervise-github.mjs";
import {
	binding,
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

function execute(bin, args, input) {
	return execFileSync(bin, args, {
		cwd: join(import.meta.dirname, "../.."),
		encoding: "utf8",
		input,
		stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
		timeout: 15_000,
		killSignal: "SIGKILL",
		maxBuffer: 32 * 1024 * 1024,
	});
}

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

function folderPaths(run) {
	const { worktrees, truncated } = orca(run, "local", "worktree", "ps");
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

function remoteSession(run, { orcaSessionId, worktreeId, agent }) {
	if (typeof worktreeId !== "string" || !worktreeId.includes("::/"))
		throw new Error();
	const input = Buffer.from(
		JSON.stringify({
			session: { orcaSessionId, worktreeId, agent },
			limits: {
				commands: limits.commands,
				tailBytes: limits.tailBytes,
				compactions: limits.compactions,
			},
		}),
	).toString("base64url");
	const result = JSON.parse(
		run(
			"ssh",
			[
				"-o",
				"BatchMode=yes",
				"-o",
				"ConnectTimeout=10",
				"-o",
				"StrictHostKeyChecking=yes",
				"-o",
				"UpdateHostKeys=no",
				remote,
				'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" node --input-type=module -',
				input,
			],
			// Both sources are local, dependency-free modules. Only the
			// encoded request above contains data from the Orca list.
			[
				readFileSync(join(import.meta.dirname, "shell.mjs"), "utf8"),
				readFileSync(
					join(import.meta.dirname, "supervise-session.mjs"),
					"utf8",
				),
				"readRemote(simpleCommands);",
			].join("\n"),
		),
	);
	const { record } = result;
	if (
		result.sessionId !== orcaSessionId ||
		result.workspaceKey !== identityKey(worktreeId) ||
		record.provider !== agent ||
		record.host !== "local" ||
		!Number.isFinite(record.createdAt) ||
		(agent === "codex" && !UUID.test(record.thread))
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

function timestamp(text) {
	const value = Date.parse(text);
	if (!Number.isFinite(value)) throw new Error();
	return value;
}

function related(session, record, tree, owners, dir, api, read) {
	const id = session.orcaSessionId;
	const identities = new Set([id, `${session.agent}-${id}`]);
	if (record?.thread) identities.add(record.thread);
	const issues = new Set();
	const prs = new Map();
	const dev = positiveNumber(/^dev-(\d+)\b/.exec(session.workspace)?.[1]);
	const review = positiveNumber(/^review-(\d+)\b/.exec(session.workspace)?.[1]);
	const namedIssue = positiveNumber(
		session.namedIssue ?? /\bIssue\s*#(\d+)\b/i.exec(session.title)?.[1],
	);
	const namedPr = positiveNumber(
		session.namedPr ?? /\bPR\s*#(\d+)\b/i.exec(session.title)?.[1],
	);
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
	const keys = new Set([...identities].map(identityKey));
	const branch =
		tree?.branch && tree.branch !== "main" ? identityKey(tree.branch) : null;
	for (const pr of api.open) {
		const sameBranch = branch && branch === pr.branch;
		const owned = pr.owner
			? keys.has(pr.owner)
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
		record,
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
		action(branchIssue ?? (issues.size === 1 ? refs.issues[0] : null), at);
	}
	for (const [number, pr] of prs) {
		const base = `pulls/${number}`;
		const history = read("pr-commits", () => {
			const commits = api.all(`${base}/commits`);
			let last = pr.createdAt;
			let fixes = 0;
			for (const { sha, commit } of commits) {
				if (typeof commit.message !== "string" || !/^[0-9a-f]{40}$/.test(sha))
					throw new Error();
				if (/^fix(?:\([^\n)]*\))?!?(?:[:\s]|$)/i.test(commit.message)) fixes++;
				last = Math.max(last, timestamp(commit.committer.date));
			}
			if (commits.length && commits.at(-1).sha !== pr.head) throw new Error();
			return { commits, last, fixes };
		});
		const docs = attempt(
			"pr-files",
			() => documentation(api.all(`${base}/files`)),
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
		action(pr.issue ?? (issues.size === 1 ? refs.issues[0] : null), last);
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
				() => api.active(number, session.orcaSessionId),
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
	const sessions = [];
	let cachedLanes;
	let cacheUnreadable = false;
	try {
		cachedLanes = readCachedLanes({ dir, now });
	} catch {
		findings.push({ signal: "supervisor-unreadable", source: "github-cache" });
		cacheUnreadable = true;
	}
	if (cacheUnreadable) return;
	const unreadableHosts = [];
	if (cachedLanes?.sessions) {
		for (const host of cachedLanes.unreadableHosts ?? [])
			findings.push({
				signal: "supervisor-unreadable",
				source: host === remote ? "remote-list" : "orca-list",
			});
		for (const session of cachedLanes.sessions)
			sessions.push({
				host: session.host,
				session,
				source: session.host === remote ? "remote-list" : "orca-list",
			});
		unreadableHosts.push(...(cachedLanes.unreadableHosts ?? []));
	} else {
		for (const host of ["local", remote]) {
			const source = host === remote ? "remote-list" : "orca-list";
			const list = attempt(source, () => orca(run, host, "agent", "list"));
			if (!list) {
				unreadableHosts.push(host);
				continue;
			}
			if (
				!validHostScope(list.hostScope) ||
				!Array.isArray(list.agents) ||
				list.truncated
			) {
				findings.push({ signal: "supervisor-unreadable", source });
				if (!Array.isArray(list.agents)) continue;
			}
			for (const session of list.agents) {
				if (
					!session ||
					typeof session !== "object" ||
					!UUID.test(session.orcaSessionId)
				) {
					findings.push({ signal: "supervisor-unreadable", source });
					continue;
				}
				sessions.push({ host, session, source });
			}
		}
	}
	const trees = sessions.some(({ host }) => host === "local")
		? attempt("git", () =>
				parseWorktrees(run("git", ["worktree", "list", "--porcelain"])),
			)
		: [];
	const eligibleSessions = sessions.filter(
		({ session, host }) =>
			!session ||
			(session?.state !== "done" &&
				(session?.repo === "agent-infra" ||
					(!session?.repo &&
						host === "local" &&
						(session?.worktreeId?.startsWith?.("folder:") ||
							trees?.some(
								(tree) => tree.path === session?.worktreeId?.split?.("::")[1],
							))))),
	);
	sessions.splice(0, sessions.length, ...eligibleSessions);
	if (!sessions.length) return;
	const projectedSessions = sessions.map(({ host, session }) => {
		const projected = { host, ...session, thread: null, bindingError: false };
		if (host === "local" && session.agent === "codex") {
			try {
				const record =
					host === remote
						? readRemoteBinding(run, session, remote)
						: binding(home, session);
				if (
					record.provider !== session.agent ||
					record.workspace !== session.worktreeId ||
					record.host !== "local" ||
					!Number.isSafeInteger(record.createdAt) ||
					record.createdAt <= 0
				)
					throw new Error();
				projected.thread = record.thread;
			} catch {
				projected.bindingError = true;
			}
		}
		return projected;
	});
	const laneInput = cachedLanes ?? {
		sessions: projectedSessions,
		unreadableHosts,
		hosts: Object.fromEntries(
			["local", remote].map((host) => [
				host,
				{
					developers: sessions.filter(
						({ host: current, session }) =>
							current === host &&
							/^dev-[1-9]\d*\b/.test(session?.workspace ?? ""),
					).length,
				},
			]),
		),
		workspaces: Object.fromEntries(
			["local", remote].map((host) => [
				host,
				[
					...new Set(
						sessions
							.filter(({ host: current }) => current === host)
							.map(({ session }) => session?.workspace)
							.filter(Boolean),
					),
				],
			]),
		),
		owners: new Set(
			projectedSessions.map((session) => session?.workspace).filter(Boolean),
		),
	};
	const api = attempt("github", () =>
		github(run, dir, now, findings, laneInput, home),
	);
	const candidates = new Map();
	let folders;
	let files;
	const owners = attempt("owners", () => readOwners({ dir }));
	for (const { host, session, source } of sessions) {
		if (!session || typeof session !== "object") {
			findings.push({ signal: "supervisor-unreadable", source });
			continue;
		}
		if (session.hostId && session.hostId !== "local" && session.hostId !== host)
			continue;
		if (session.state === "done") continue;
		const { orcaSessionId: sessionId, worktreeId } = session;
		if (session.repo && session.repo !== "agent-infra") continue;
		const folder = worktreeId?.startsWith?.("folder:");
		if (host === remote && (session.repo !== "agent-infra" || folder)) continue;
		const tree =
			host === "local" &&
			trees?.find((t) => t.path === worktreeId?.split?.("::")[1]);
		if (!session.repo && !tree && !folder) continue;
		if (
			!UUID.test(sessionId) ||
			typeof session.agent !== "string" ||
			typeof session.workspace !== "string"
		) {
			findings.push({ signal: "supervisor-unreadable", source });
			continue;
		}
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
		const prior = candidates.get(sessionId);
		if (prior === undefined) candidates.set(sessionId, { host, session, tree });
		else if (
			prior &&
			(prior.host !== host ||
				prior.session.worktreeId !== worktreeId ||
				prior.session.workspace !== session.workspace ||
				prior.session.agent !== session.agent ||
				prior.session.state !== session.state)
		) {
			candidates.set(sessionId, null);
			findings.push({
				sessionId,
				signal: "supervisor-unreadable",
				source: "orca-binding",
			});
		}
	}
	for (const [sessionId, candidate] of candidates) {
		if (!candidate) continue;
		const { host, session } = candidate;
		let { tree } = candidate;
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
		const record =
			away?.record ??
			(session.agent !== "codex" && Number.isFinite(session.createdAt)
				? { createdAt: session.createdAt }
				: attempt("orca-db", () => binding(home, session), sessionId));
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
