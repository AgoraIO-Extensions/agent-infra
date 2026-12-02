import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	apply,
	issueOf,
	parseWorktrees,
	plan,
	summarize,
} from "../scripts/dev-agents/cleanup.mjs";

test("worktree porcelain output is parsed", () => {
	const entries = parseWorktrees(
		[
			"worktree /repo",
			"HEAD a1",
			"branch refs/heads/main",
			"",
			"worktree /wt/x",
			"HEAD b2",
			"detached",
			"",
			"worktree /gone",
			"HEAD c3",
			"branch refs/heads/fix/4100-y",
			"prunable gitdir file points to non-existent location",
			"",
		].join("\n"),
	);
	assert.deepEqual(
		entries.map((entry) => [
			entry.path,
			entry.branch,
			entry.detached,
			entry.prunable,
		]),
		[
			["/repo", "main", false, false],
			["/wt/x", null, true, false],
			["/gone", "fix/4100-y", false, true],
		],
	);
	assert.equal(issueOf("feat/4881-cleanup"), 4881);
	assert.equal(issueOf("agent-infra-3054-probe"), 3054);
	assert.equal(issueOf("main"), null);
});

test("only clean, finished work is removed automatically", () => {
	const dir = mkdtempSync(join(tmpdir(), "cleanup-plan-"));
	try {
		const path = (name) => join(dir, name);
		for (const name of [
			"merged",
			"later",
			"closed",
			"open",
			"nopr",
			"dirty",
			"detached-old",
			"detached-main",
			"recent",
		]) {
			execFileSync("mkdir", ["-p", path(name)]);
		}
		const worktrees = [
			{ path: dir, branch: "main", head: "m" },
			{ path: path("merged"), branch: "fix/1-a", head: "h1" },
			{ path: path("later"), branch: "fix/2-b", head: "h2-new" },
			{ path: path("closed"), branch: "fix/3-c", head: "h3" },
			{ path: path("open"), branch: "fix/4-d", head: "h4" },
			{ path: path("nopr"), branch: "fix/5-e", head: "h5" },
			{ path: path("dirty"), branch: "fix/6-f", head: "h6" },
			{ path: path("detached-old"), detached: true, head: "old" },
			{ path: path("detached-main"), detached: true, head: "m" },
			{ path: path("recent"), branch: "fix/7-g", head: "h7" },
			{ path: path("missing"), branch: "fix/8-h", head: "h8" },
		];
		const pullsByBranch = new Map([
			["fix/1-a", { number: 11, state: "MERGED", headRefOid: "h1" }],
			["fix/2-b", { number: 12, state: "MERGED", headRefOid: "h2" }],
			["fix/3-c", { number: 13, state: "CLOSED", headRefOid: "h3" }],
			["fix/4-d", { number: 14, state: "OPEN", headRefOid: "h4" }],
			["fix/7-g", { number: 17, state: "MERGED", headRefOid: "h7" }],
			["fix/9-z", { number: 19, state: "MERGED", headRefOid: "h9" }],
			["fix/10-y", { number: 20, state: "MERGED", headRefOid: "other" }],
		]);
		const items = plan({
			worktrees,
			branches: [
				{ name: "main", sha: "m" },
				{ name: "fix/1-a", sha: "h1" },
				{ name: "fix/9-z", sha: "h9" },
				{ name: "fix/10-y", sha: "h10" },
			],
			pullsByBranch,
			mainSha: "m",
			isAncestorOfMain: (sha) => sha === "old" || sha === "m",
			dirty: (target) => target === path("dirty"),
			recentlyUsed: (target) => target === path("recent"),
			namespaces: [
				{ name: "agent-infra", pvcs: 9 },
				{ name: "agent-infra-preview-p1", pvcs: 3 },
				{ name: "agent-infra-3054-probe", pvcs: 0, issueState: "OPEN" },
				{ name: "agent-infra-d-ws-1103", pvcs: 51 },
				{ name: "dev-4881-x", issue: 4881, pvcs: 1, issueState: "CLOSED" },
				{ name: "kube-system", pvcs: 0 },
			],
		});
		const actions = Object.fromEntries(
			items.map((item) => [
				item.path ?? item.branch ?? item.namespace,
				item.action,
			]),
		);
		assert.equal(actions[path("merged")], "remove");
		assert.equal(actions[path("later")], "keep");
		assert.equal(actions[path("closed")], "keep");
		assert.equal(actions[path("open")], "keep");
		assert.equal(actions[path("nopr")], "keep");
		assert.equal(actions[path("dirty")], "keep");
		assert.equal(actions[path("detached-old")], "remove");
		assert.equal(actions[path("detached-main")], "keep");
		assert.equal(actions[path("recent")], "keep");
		assert.equal(actions[path("missing")], "prune");
		assert.equal(actions["fix/9-z"], "delete-branch");
		assert.equal(actions["fix/10-y"], undefined);
		assert.equal(actions["fix/1-a"], undefined);
		assert.equal(actions["agent-infra"], undefined);
		assert.equal(actions["agent-infra-preview-p1"], undefined);
		assert.equal(actions["kube-system"], undefined);
		assert.equal(actions["agent-infra-3054-probe"], "keep");
		assert.equal(actions["dev-4881-x"], "keep");
		assert.equal(actions["agent-infra-d-ws-1103"], "keep");
		assert.match(
			items.find((item) => item.namespace === "agent-infra-d-ws-1103").reason,
			/归属未知，含 51 个 PVC/,
		);
		assert.match(
			items.find((item) => item.namespace === "dev-4881-x").reason,
			/关联 Issue #4881（CLOSED）/,
		);
		assert.ok(
			items
				.filter((item) => item.type === "namespace")
				.every((item) => item.action === "keep"),
		);
		assert.equal(summarize(items)["worktree:remove"], 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apply removes a merged worktree and its branch in a real repository", () => {
	const root = mkdtempSync(join(tmpdir(), "cleanup-apply-"));
	try {
		const git = (...args) =>
			execFileSync("git", ["-C", root, ...args], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		git("init", "-q", "-b", "main");
		writeFileSync(join(root, "a.txt"), "a");
		git("add", "a.txt");
		git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
		const worktree = join(root, "wt");
		git("worktree", "add", "-q", "-b", "fix/1-a", worktree);
		const results = apply(
			[
				{
					type: "worktree",
					path: worktree,
					branch: "fix/1-a",
					pr: 1,
					action: "remove",
				},
			],
			root,
		);
		assert.equal(results[0].done, true);
		assert.doesNotMatch(git("worktree", "list"), /wt/);
		assert.equal(git("branch", "--list", "fix/1-a"), "");
		const kept = apply(
			[{ type: "namespace", namespace: "dev-1", action: "keep" }],
			root,
		);
		assert.deepEqual(kept, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
