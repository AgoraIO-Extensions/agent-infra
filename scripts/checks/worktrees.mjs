#!/usr/bin/env node
// Read-only worktree protection. Never removes files, refs or namespaces.
import { execFileSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function run(args, options = {}) {
	return execFileSync(args[0], args.slice(1), {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: options.timeout ?? 60_000,
		maxBuffer: 64 * 1024 * 1024,
		cwd: options.cwd,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	}).trim();
}

export function parseWorktrees(porcelain) {
	const entries = [];
	let current = null;
	for (const line of porcelain.split(porcelain.includes("\0") ? "\0" : "\n")) {
		if (line.startsWith("worktree ")) {
			current = {
				path: line.slice(9),
				head: null,
				branch: null,
				detached: false,
				prunable: false,
			};
			entries.push(current);
		} else if (!current) continue;
		else if (line.startsWith("HEAD ")) current.head = line.slice(5);
		else if (line.startsWith("branch "))
			current.branch = line.slice(7).replace(/^refs\/heads\//, "");
		else if (line === "detached") current.detached = true;
		else if (line.startsWith("locked")) current.locked = true;
		else if (line.startsWith("prunable")) current.prunable = true;
	}
	return entries;
}

// Sessions active within this many days keep their working directories.
export const LIVE_SESSION_DAYS = 7;

export function plan({
	worktrees,
	branches,
	pullsByBranch,
	mainSha,
	isAncestorOfMain,
	dirty,
	recentlyUsed = () => false,
	inUse = () => null,
	occupied = () => false,
}) {
	const items = [];
	const primary = worktrees[0]?.path;
	const checkedOut = new Set(
		worktrees.map((entry) => entry.branch).filter(Boolean),
	);
	for (const entry of worktrees) {
		const base = { type: "worktree", path: entry.path, branch: entry.branch };
		if (entry.path === primary) continue;
		if (entry.locked || entry.prunable || !existsSync(entry.path)) {
			items.push({
				...base,
				action: "keep",
				reason: "工作区锁定或无法核实目录",
			});
			continue;
		}
		if (dirty(entry.path)) {
			items.push({ ...base, action: "keep", reason: "有未提交改动" });
			continue;
		}
		// A stopped session may still need its cwd to restart.
		const session = inUse(entry.path);
		if (session) {
			items.push({
				...base,
				action: "keep",
				reason: `Codex 会话 ${session} 的工作目录`,
			});
			continue;
		}
		if (occupied(entry.path)) {
			items.push({ ...base, action: "keep", reason: "进程正在使用工作目录" });
			continue;
		}
		if (recentlyUsed(entry.path)) {
			items.push({
				...base,
				action: "keep",
				reason: "最近 3 天内有改动，可能仍在使用",
			});
			continue;
		}
		if (entry.detached) {
			if (entry.head === mainSha)
				items.push({ ...base, action: "keep", reason: "停在最新 main" });
			else if (isAncestorOfMain(entry.head))
				items.push({
					...base,
					action: "candidate",
					reason: "干净的 detached checkout，提交已在 main 中",
				});
			else
				items.push({
					...base,
					action: "keep",
					reason: "detached，含 main 之外的提交",
				});
			continue;
		}
		const pull = pullsByBranch.get(entry.branch);
		if (
			entry.head &&
			pull?.state === "MERGED" &&
			pull.headRefOid === entry.head
		) {
			items.push({
				...base,
				pr: pull.number,
				action: "candidate",
				reason: `PR #${pull.number} 已合入`,
			});
		} else if (pull?.state === "MERGED") {
			items.push({
				...base,
				pr: pull.number,
				action: "keep",
				reason: `PR #${pull.number} 已合入，但本地有之后的提交`,
			});
		} else if (pull?.state === "CLOSED") {
			items.push({
				...base,
				pr: pull.number,
				action: "keep",
				reason: `PR #${pull.number} 未合入即关闭，需确认`,
			});
		} else if (pull) {
			items.push({
				...base,
				pr: pull.number,
				action: "keep",
				reason: `PR #${pull.number} 仍 open`,
			});
		} else if (isAncestorOfMain(entry.head)) {
			items.push({
				...base,
				action: "keep",
				reason: "没有 PR，提交已在 main 中，需确认",
			});
		} else {
			items.push({ ...base, action: "keep", reason: "没有 PR，需确认" });
		}
	}
	for (const branch of branches) {
		if (checkedOut.has(branch.name) || branch.name === "main") continue;
		const pull = pullsByBranch.get(branch.name);
		if (
			branch.sha &&
			pull?.state === "MERGED" &&
			pull.headRefOid === branch.sha
		) {
			items.push({
				type: "branch",
				branch: branch.name,
				pr: pull.number,
				action: "candidate",
				reason: `PR #${pull.number} 已合入`,
			});
		}
	}
	return items;
}

// Bound the read to two pages. A missing branch is kept, and an open PR
// always wins over an older merge even if its branch was reused.
export function readPulls(repository, read = run) {
	const list = (state, limit) =>
		JSON.parse(
			read([
				"gh",
				"pr",
				"list",
				"--repo",
				repository,
				"--state",
				state,
				"--limit",
				String(limit),
				"--json",
				"number,headRefName,headRefOid,state,isCrossRepository,baseRefName",
			]),
		);
	const active = list("open", 100);
	if (!Array.isArray(active) || active.length >= 100)
		throw Error("无法确认完整的在途 PR，请保留工作区");
	const byBranch = new Map();
	for (const pull of [
		...list("all", 100).sort((a, b) => a.number - b.number),
		...active,
	]) {
		if (pull.isCrossRepository !== false) continue;
		const name = pull.headRefName;
		if (!name || byBranch.get(name)?.state === "OPEN") continue;
		byBranch.set(
			name,
			pull.baseRefName === "main" ? pull : { ...pull, state: "OPEN" },
		);
	}
	return byBranch;
}

function workingDirectories() {
	const dirs = run([
		"lsof",
		"-nP",
		"-a",
		"-u",
		String(process.getuid()),
		"-d",
		"cwd",
		"-F",
		"n",
	])
		.split("\n")
		.filter((line) => line.startsWith("n/"))
		.map((line) => line.slice(1));
	if (!dirs.length) throw Error("无法确认进程工作目录，请保留工作区");
	return dirs;
}

const ROLLOUT =
	/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl(?:\.zst)?$/i;

// A Codex thread has one or more rollout files: a continued thread writes
// `<thread>_<segment>.jsonl` and older segments may be compressed to `.zst`.
// The thread is as recent as its newest file; archiving moves files out of
// sessions/, so archived threads do not enter this scan.
function codexSessions(codexHome) {
	const found = new Map();
	const walk = (folder) => {
		if (!existsSync(folder)) throw Error("无法读取近期会话目录，请保留工作区");
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isDirectory()) walk(path);
			else {
				const match = ROLLOUT.exec(entry.name);
				if (!match) continue;
				const segments = found.get(match[1]) ?? [];
				segments.push({ mtimeMs: statSync(path).mtimeMs, path });
				found.set(match[1], segments);
			}
		}
	};
	walk(join(codexHome, "sessions"));

	return found;
}

const TAIL_BYTES = 1024 * 1024;

// readTail() reads at most the last `bytes` of a file, so rollouts and
// transcripts of any size are read in bounded time.
function readTail(path, bytes = TAIL_BYTES) {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		const length = Math.min(size, bytes);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return buffer.toString("utf8");
	} finally {
		closeSync(fd);
	}
}

const TURN_SCAN_BYTES = [1, 4, 16, 64].map((mib) => mib * 1024 * 1024);
function lastTurnCwd(path) {
	if (!path?.endsWith(".jsonl")) return null;
	const total = statSync(path).size;
	for (const bytes of TURN_SCAN_BYTES) {
		const lines = readTail(path, bytes).split("\n");
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			const line = lines[index];
			if (!line.includes('"turn_context"') && !line.includes('"session_meta"'))
				continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				if (index === 0 && total > bytes) break;
				return null;
			}
			// A fresh continuation may only contain a launch directory.
			// Keep it and look back for the previous segment's last turn.
			if (record.type === "session_meta" && total <= bytes) {
				const cwd = record.payload?.cwd;
				return typeof cwd === "string" && cwd.startsWith("/")
					? { cwd, initial: true }
					: null;
			}
			if (record.type !== "turn_context") continue;
			const cwd = record.payload?.cwd;
			return typeof cwd === "string" && cwd.startsWith("/")
				? { cwd, initial: false }
				: null;
		}
		if (total <= bytes) break;
	}
	return null;
}

// liveWorkingDirectories() maps the last-turn working directory of every
// unarchived Codex session active within `days` to that session's ID.
export function liveWorkingDirectories({
	// biome-ignore lint/suspicious/noUndeclaredEnvVars: read the active Codex profile in this standalone local check
	home = process.env.CODEX_HOME || join(homedir(), ".codex"),
	days = LIVE_SESSION_DAYS,
	now = Date.now(),
} = {}) {
	const found = new Map();
	for (const [id, segments] of codexSessions(home)) {
		segments.sort((a, b) => b.mtimeMs - a.mtimeMs);
		if (segments[0].mtimeMs < now - days * 86_400_000) continue;
		let lastTurnTime;
		for (const { path, mtimeMs } of segments) {
			if (lastTurnTime !== undefined && mtimeMs < lastTurnTime) break;
			const result = lastTurnCwd(path);
			if (!result) throw Error("无法确认近期会话的末轮目录，请保留工作区");
			const dir = resolve(result.cwd);
			if (!found.has(dir)) found.set(dir, id);
			if (existsSync(dir)) {
				const physical = realpathSync(dir);
				if (!found.has(physical)) found.set(physical, id);
			}
			if (!result.initial) lastTurnTime = mtimeMs;
		}
	}
	return found;
}

// The session using a worktree: its working directory is the worktree or
// lies inside it.
export function sessionUsing(path, live) {
	for (const [cwd, id] of live)
		if (cwd === path || cwd.startsWith(`${path}/`)) return id;
	return null;
}

export function scan({
	cwd = process.cwd(),
	repository = "AgoraIO-Extensions/agent-infra",
	olderThanDays = 3,
	live = liveWorkingDirectories(),
	processes = workingDirectories(),
} = {}) {
	const git = (...args) => run(["git", "-C", cwd, ...args]);
	const mainSha = git("rev-parse", "--verify", "refs/remotes/origin/main");
	const worktrees = parseWorktrees(
		git("worktree", "list", "--porcelain", "-z"),
	);
	const branches = git(
		"for-each-ref",
		"--format=%(refname:short) %(objectname)",
		"refs/heads",
	)
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [name, sha] = line.split(" ");
			return { name, sha };
		});
	const ancestors = new Map();
	const isAncestorOfMain = (sha) => {
		if (!sha) return false;
		if (!ancestors.has(sha)) {
			try {
				git("merge-base", "--is-ancestor", sha, mainSha);
				ancestors.set(sha, true);
			} catch {
				ancestors.set(sha, false);
			}
		}
		return ancestors.get(sha);
	};
	const dirty = (path) => {
		try {
			const gitDir = run([
				"git",
				"-C",
				path,
				"rev-parse",
				"--absolute-git-dir",
			]);
			return (
				[
					"index.lock",
					"MERGE_HEAD",
					"rebase-merge",
					"rebase-apply",
					"CHERRY_PICK_HEAD",
					"REVERT_HEAD",
					"BISECT_LOG",
					"sequencer",
				].some((name) => existsSync(join(gitDir, name))) ||
				run([
					"git",
					"-C",
					path,
					"status",
					"--porcelain",
					"--untracked-files=normal",
				]) !== ""
			);
		} catch {
			return true;
		}
	};
	const cutoff = Date.now() - olderThanDays * 86_400_000;
	const recentlyUsed = (path) => {
		const times = [path, join(path, ".git")].map((file) => {
			try {
				return statSync(file).mtimeMs;
			} catch {
				return Number.POSITIVE_INFINITY;
			}
		});
		try {
			const gitdir = run([
				"git",
				"-C",
				path,
				"rev-parse",
				"--absolute-git-dir",
			]);
			for (const file of ["HEAD"]) {
				try {
					times.push(statSync(join(gitdir, file)).mtimeMs);
				} catch {
					return true;
				}
			}
		} catch {
			return true;
		}
		return Math.max(...times) > cutoff;
	};
	return plan({
		recentlyUsed,
		inUse: (path) => sessionUsing(path, live),
		occupied: (path) =>
			processes.some((cwd) => cwd === path || cwd.startsWith(path + "/")),
		worktrees,
		branches,
		pullsByBranch: readPulls(repository),
		mainSha,
		isAncestorOfMain,
		dirty,
	});
}

export function summarize(items) {
	const counts = {};
	for (const item of items)
		counts[`${item.type}:${item.action}`] =
			(counts[`${item.type}:${item.action}`] ?? 0) + 1;
	return counts;
}

function main() {
	const args = process.argv.slice(2);
	if (args.length && (args.length !== 1 || args[0] !== "--json"))
		throw Error(
			"用法 node scripts/checks/worktrees.mjs [--json]。只读检查，不执行删除。",
		);
	const output = scan();
	if (args.includes("--json")) console.log(JSON.stringify(output, null, 2));
	else {
		for (const item of output) {
			const target = item.path ?? item.branch;
			console.log(`${item.action}\t${item.type}\t${target}\t${item.reason}`);
		}
		console.log(JSON.stringify(summarize(output)));
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
