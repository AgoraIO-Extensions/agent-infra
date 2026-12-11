#!/usr/bin/env node
// Scan-based cleanup of local development leftovers. It reads what exists
// (worktrees, local branches, cluster namespaces) instead of trusting
// registrations, prints a plan, and with --apply removes only what is safe:
// clean worktrees and local branches of merged PRs, and prunable worktrees,
// never a live Codex session's working directory.
// Namespaces and PVCs are only listed; deleting them needs a person.

import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { codexHome, codexSessions, lastTurnCwd } from "./state.mjs";

const PROTECTED_NAMESPACES =
	/^(agent-infra|agent-infra-preview-p[1-5]|default|kube-.*|ack-.*|arms-.*|cert-manager|ingress-.*)$/;

function run(args, options = {}) {
	return execFileSync(args[0], args.slice(1), {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: options.timeout ?? 60_000,
		maxBuffer: 64 * 1024 * 1024,
		cwd: options.cwd,
	}).trim();
}

export function parseWorktrees(porcelain) {
	const entries = [];
	let current = null;
	for (const line of `${porcelain}\n`.split("\n")) {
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
		else if (line.startsWith("prunable")) current.prunable = true;
	}
	return entries;
}

// Test namespaces follow `dev-<Issue>-<name>`; other names carry no Issue.
export function devIssue(name) {
	const match = /^dev-(\d+)-/.exec(name ?? "");
	return match ? Number(match[1]) : null;
}

// Sessions active within this many days keep their working directories.
export const LIVE_SESSION_DAYS = 7;

export function issueOf(name) {
	const match = /(?:^|[/-])(\d{3,5})(?:[-/]|$)/.exec(name ?? "");
	return match ? Number(match[1]) : null;
}

// plan() is pure: given what exists, decide what to do with each item.
// Actions: "remove" / "delete-branch" / "prune" are applied with --apply;
// "keep" items are listed with the reason a person should look at them.
export function plan({
	worktrees,
	branches,
	pullsByBranch,
	mainSha,
	isAncestorOfMain,
	dirty,
	recentlyUsed = () => false,
	inUse = () => null,
	namespaces = [],
}) {
	const items = [];
	const primary = worktrees[0]?.path;
	const checkedOut = new Set(
		worktrees.map((entry) => entry.branch).filter(Boolean),
	);
	for (const entry of worktrees) {
		const base = { type: "worktree", path: entry.path, branch: entry.branch };
		if (entry.path === primary) continue;
		if (entry.prunable || !existsSync(entry.path)) {
			items.push({ ...base, action: "prune", reason: "目录已不存在" });
			continue;
		}
		if (dirty(entry.path)) {
			items.push({ ...base, action: "keep", reason: "有未提交改动" });
			continue;
		}
		// A live Codex session's working directory: Codex cannot start its
		// hooks once the directory is gone, so it loses its lease, notices and
		// wake-ups (#5502).
		const session = inUse(entry.path);
		if (session) {
			items.push({
				...base,
				action: "keep",
				reason: `Codex 会话 ${session} 的工作目录`,
			});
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
					action: "remove",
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
		if (pull?.state === "MERGED" && pull.headRefOid === entry.head) {
			items.push({
				...base,
				pr: pull.number,
				action: "remove",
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
		if (pull?.state === "MERGED" && pull.headRefOid === branch.sha) {
			items.push({
				type: "branch",
				branch: branch.name,
				pr: pull.number,
				action: "delete-branch",
				reason: `PR #${pull.number} 已合入`,
			});
		}
	}
	for (const namespace of namespaces) {
		if (PROTECTED_NAMESPACES.test(namespace.name)) continue;
		const issue = namespace.issue ?? devIssue(namespace.name);
		items.push({
			type: "namespace",
			namespace: namespace.name,
			issue,
			pvcs: namespace.pvcs,
			action: "keep",
			reason: `${issue ? `关联 Issue #${issue}${namespace.issueState ? `（${namespace.issueState}）` : ""}` : "归属未知"}，含 ${namespace.pvcs} 个 PVC；删除需要人确认`,
		});
	}
	return items;
}

function readPulls(repository) {
	const pulls = JSON.parse(
		run(
			[
				"gh",
				"pr",
				"list",
				"--repo",
				repository,
				"--state",
				"all",
				"--limit",
				"3000",
				"--json",
				"number,headRefName,headRefOid,state",
			],
			{
				timeout: 180_000,
			},
		),
	);
	const byBranch = new Map();
	for (const pull of pulls.sort((a, b) => a.number - b.number))
		byBranch.set(pull.headRefName, pull);
	return byBranch;
}

function readNamespaces(kubeconfig, repository) {
	const list = JSON.parse(
		run([
			"kubectl",
			"--kubeconfig",
			kubeconfig,
			"get",
			"namespaces",
			"-o",
			"json",
		]),
	);
	const pvcs = JSON.parse(
		run([
			"kubectl",
			"--kubeconfig",
			kubeconfig,
			"get",
			"pvc",
			"--all-namespaces",
			"-o",
			"json",
		]),
	);
	const counts = new Map();
	for (const item of pvcs.items)
		counts.set(
			item.metadata.namespace,
			(counts.get(item.metadata.namespace) ?? 0) + 1,
		);
	const states = new Map();
	return list.items.map((item) => {
		const name = item.metadata.name;
		const label = Number(item.metadata.labels?.["dev-agents/issue"]);
		const issue =
			Number.isSafeInteger(label) && label > 0 ? label : devIssue(name);
		if (issue && !states.has(issue)) {
			try {
				states.set(
					issue,
					run([
						"gh",
						"issue",
						"view",
						String(issue),
						"--repo",
						repository,
						"--json",
						"state",
						"--jq",
						".state",
					]),
				);
			} catch {
				states.set(issue, "UNKNOWN");
			}
		}
		return {
			name,
			issue,
			pvcs: counts.get(name) ?? 0,
			issueState: issue ? states.get(issue) : undefined,
		};
	});
}

// liveWorkingDirectories() maps the last-turn working directory of every
// unarchived Codex session active within `days` to that session's ID.
export function liveWorkingDirectories({
	home = codexHome(),
	days = LIVE_SESSION_DAYS,
	now = Date.now(),
	cwdOf = lastTurnCwd,
} = {}) {
	const found = new Map();
	for (const [id, session] of codexSessions(home)) {
		if (session.archived || session.mtimeMs < now - days * 86_400_000) continue;
		let cwd = null;
		try {
			cwd = cwdOf(session.path);
		} catch {
			// An unreadable rollout names no directory.
		}
		if (cwd && !found.has(cwd)) found.set(cwd, id);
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
	kubeconfig,
	olderThanDays = 3,
	live = liveWorkingDirectories(),
} = {}) {
	const git = (...args) => run(["git", "-C", cwd, ...args]);
	const mainSha = git("rev-parse", "origin/main");
	const worktrees = parseWorktrees(git("worktree", "list", "--porcelain"));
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
			return run(["git", "-C", path, "status", "--porcelain"]) !== "";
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
				return 0;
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
					// Missing files do not count as activity.
				}
			}
		} catch {
			// Unreadable worktrees are reported by the dirty check.
		}
		return Math.max(...times) > cutoff;
	};
	return plan({
		recentlyUsed,
		inUse: (path) => sessionUsing(path, live),
		worktrees,
		branches,
		pullsByBranch: readPulls(repository),
		mainSha,
		isAncestorOfMain,
		dirty,
		namespaces: kubeconfig ? readNamespaces(kubeconfig, repository) : [],
	});
}

export function apply(items, cwd = process.cwd()) {
	const results = [];
	for (const item of items) {
		try {
			if (item.action === "prune") run(["git", "-C", cwd, "worktree", "prune"]);
			else if (item.action === "remove" && item.type === "worktree") {
				run(["git", "-C", cwd, "worktree", "remove", item.path]);
				if (item.branch && item.pr)
					run(["git", "-C", cwd, "branch", "-D", item.branch]);
			} else if (item.action === "delete-branch")
				run(["git", "-C", cwd, "branch", "-D", item.branch]);
			else continue;
			results.push({ ...item, done: true });
		} catch (error) {
			results.push({
				...item,
				done: false,
				error:
					error instanceof Error ? error.message.split("\n")[0] : String(error),
			});
		}
	}
	return results;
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
	const value = (name) => {
		const index = args.indexOf(name);
		return index >= 0 ? args[index + 1] : undefined;
	};
	if (args.includes("--help")) {
		console.log(
			"用法：node scripts/dev-agents/cleanup.mjs [--kubeconfig <文件>] [--json] [--apply]\n默认只输出清单；--apply 只删除干净的 worktree、已合入 PR 的本地分支和失效的 worktree 记录。",
		);
		return;
	}
	const items = scan({ kubeconfig: value("--kubeconfig") });
	const output = args.includes("--apply") ? apply(items) : items;
	if (args.includes("--json")) console.log(JSON.stringify(output, null, 2));
	else {
		for (const item of output) {
			const target = item.path ?? item.branch ?? item.namespace;
			console.log(
				`${item.action}\t${item.type}\t${target}\t${item.reason}${item.done === false ? `\t失败：${item.error}` : ""}`,
			);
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
