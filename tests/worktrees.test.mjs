import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	liveWorkingDirectories,
	parseWorktrees,
	plan,
	readPulls,
	sessionUsing,
	summarize,
} from "../scripts/checks/worktrees.mjs";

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
});

test("only clean, finished work can be considered after the other occupancy checks", () => {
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
		});
		const actions = Object.fromEntries(
			items.map((item) => [item.path ?? item.branch, item.action]),
		);
		assert.equal(actions[path("merged")], "candidate");
		assert.equal(actions[path("later")], "keep");
		assert.equal(actions[path("closed")], "keep");
		assert.equal(actions[path("open")], "keep");
		assert.equal(actions[path("nopr")], "keep");
		assert.equal(actions[path("dirty")], "keep");
		assert.equal(actions[path("detached-old")], "candidate");
		assert.equal(actions[path("detached-main")], "keep");
		assert.equal(actions[path("recent")], "keep");
		assert.equal(actions[path("missing")], "keep");
		assert.equal(actions["fix/9-z"], "candidate");
		assert.equal(actions["fix/10-y"], undefined);
		assert.equal(actions["fix/1-a"], undefined);
		assert.equal(summarize(items)["worktree:candidate"], 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("refuses to remove anything and keeps locked or unreadable worktrees", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "workspace-protection-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const wt = join(dir, "another checkout");
	mkdirSync(wt);
	const worktrees = parseWorktrees(
		`worktree ${dir}\0\0worktree ${wt}\0HEAD a1\0branch refs/heads/branch\0locked reason\0\0`,
	);
	assert.equal(worktrees[1].locked, true);
	assert.equal(
		plan({
			worktrees,
			branches: [],
			pullsByBranch: new Map(),
			dirty: () => false,
		})[0].action,
		"keep",
	);
	assert.throws(() => liveWorkingDirectories({ home: dir }), /保留/);
	assert.throws(
		() =>
			execFileSync(
				process.execPath,
				["scripts/checks/worktrees.mjs", "--apply"],
				{ stdio: "pipe" },
			),
		/只读/,
	);
});

test("a worktree a live Codex session works in is kept, naming the session", () => {
	const dir = mkdtempSync(join(tmpdir(), "cleanup-live-"));
	try {
		const path = (name) => join(dir, name);
		for (const name of ["used", "inside", "free"])
			mkdirSync(path(name), { recursive: true });
		const live = new Map([
			[path("used"), "01a24dd7-a37a-7cd0-a0f4-4237c591660c"],
			[
				join(path("inside"), "apps", "web"),
				"01a2162a-127a-7d03-9df8-51ba802b36ef",
			],
		]);
		const items = plan({
			worktrees: [
				{ path: dir, branch: "main", head: "m" },
				{ path: path("used"), detached: true, head: "old" },
				{ path: path("inside"), branch: "fix/1-a", head: "h1" },
				{ path: path("free"), detached: true, head: "old" },
			],
			branches: [{ name: "main", sha: "m" }],
			pullsByBranch: new Map([
				["fix/1-a", { number: 11, state: "MERGED", headRefOid: "h1" }],
			]),
			mainSha: "m",
			isAncestorOfMain: () => true,
			dirty: () => false,
			inUse: (worktree) => sessionUsing(worktree, live),
		});
		const byPath = new Map(items.map((item) => [item.path, item]));
		assert.equal(byPath.get(path("used")).action, "keep");
		assert.equal(
			byPath.get(path("used")).reason,
			"Codex 会话 01a24dd7-a37a-7cd0-a0f4-4237c591660c 的工作目录",
		);
		assert.equal(byPath.get(path("inside")).action, "keep");
		assert.match(byPath.get(path("inside")).reason, /01a2162a-127a/);
		assert.equal(byPath.get(path("free")).action, "candidate");
		// A sibling whose name only starts with the worktree's is not inside it.
		assert.equal(sessionUsing(path("use"), live), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("live working directories come from unarchived sessions active within 7 days", () => {
	const home = mkdtempSync(join(tmpdir(), "cleanup-codex-"));
	try {
		const now = Date.now();
		const rollout = (folder, id, cwd, ageDays) => {
			const dir = join(home, folder, "2026", "12", "11");
			mkdirSync(dir, { recursive: true });
			const file = join(dir, `rollout-2026-12-11T00-00-00-${id}.jsonl`);
			writeFileSync(
				file,
				`${JSON.stringify({ type: "turn_context", payload: { cwd } })}\n`,
			);
			const at = (now - ageDays * 86_400_000) / 1000;
			utimesSync(file, at, at);
		};
		const ID = (n) => `01a2${n}000-0000-7000-8000-000000000000`;
		rollout("sessions", ID(1), "/w/live", 1);
		rollout("sessions", ID(2), "/w/old", 9);
		rollout("archived_sessions", ID(3), "/w/archived", 1);
		const live = liveWorkingDirectories({ home, now });
		assert.deepEqual([...live], [["/w/live", ID(1)]]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("recent nested cwd from the newest rollout segment is protected, unreadable is unknown", (t) => {
	const home = mkdtempSync(join(tmpdir(), "workspace-live-"));
	t.after(() => rmSync(home, { force: true, recursive: true }));
	const dir = join(home, "sessions");
	mkdirSync(dir);
	const id = "01234567-89ab-4cde-8abc-0123456789ab";
	const path = join(dir, `rollout-2026-12-04-${id}_${id}.jsonl`);
	writeFileSync(path, "");
	assert.throws(() => liveWorkingDirectories({ home }), /保留/);
	const line = (cwd) =>
		JSON.stringify({ type: "turn_context", payload: { cwd } }) + "\n";
	writeFileSync(path, line("/old") + line("/current/nested"));
	const live = liveWorkingDirectories({ home });
	assert.equal(sessionUsing("/current", live), id);
	assert.equal(sessionUsing("/old", live), null);
});

test("an unstarted chat protects its initial directory without masking a malformed last turn", (t) => {
	const home = mkdtempSync(join(tmpdir(), "protect-unstarted-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, "sessions"));
	const id = "01234567-89ab-4cde-8abc-0123456789ab";
	const path = join(home, "sessions", "rollout-" + id + ".jsonl");
	const first =
		JSON.stringify({
			type: "session_meta",
			payload: { cwd: "/initial/child" },
		}) + "\n";
	writeFileSync(path, first);
	assert.equal(sessionUsing("/initial", liveWorkingDirectories({ home })), id);
	writeFileSync(
		path,
		first + JSON.stringify({ type: "turn_context", payload: {} }) + "\n",
	);
	assert.throws(() => liveWorkingDirectories({ home }), /保留/);
	writeFileSync(
		path,
		first +
			JSON.stringify({ type: "turn_context", payload: { cwd: "/final" } }) +
			"\n",
	);
	assert.equal(
		sessionUsing("/initial", liveWorkingDirectories({ home })),
		null,
	);
	assert.equal(sessionUsing("/final", liveWorkingDirectories({ home })), id);
});
test("a just-resumed segment protects both the last completed turn and its launch path", (t) => {
	const home = mkdtempSync(join(tmpdir(), "protect-resume-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, "sessions"));
	const id = "01234567-89ab-4cde-8abc-0123456789ab";
	const prefix = join(home, "sessions", "rollout-" + id);
	writeFileSync(
		prefix + ".jsonl",
		JSON.stringify({
			type: "turn_context",
			payload: { cwd: "/previous/sub" },
		}) + "\n",
	);
	const old = new Date(Date.now() - 12 * 86400000);
	utimesSync(prefix + ".jsonl", old, old);
	writeFileSync(
		prefix + "_" + id + ".jsonl",
		JSON.stringify({ type: "session_meta", payload: { cwd: "/resumed" } }) +
			"\n",
	);
	const paths = liveWorkingDirectories({ home });
	assert.equal(sessionUsing("/previous", paths), id);
	assert.equal(sessionUsing("/resumed", paths), id);
});
test("current occupancy and reused open branches beat a matching old PR", (t) => {
	const root = mkdtempSync(join(tmpdir(), "occupied-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const worktrees = [
		{ path: "/main" },
		{ path: root, branch: "b", head: "abc" },
	];
	const record = {
		headRefName: "b",
		headRefOid: "abc",
		number: 1,
		isCrossRepository: false,
		baseRefName: "main",
		state: "MERGED",
	};
	const check = (active, occupied = false, closed = record) => {
		const pullsByBranch = readPulls("o/r", (args) =>
			JSON.stringify(args.includes("open") ? active : [closed]),
		);
		return plan({
			worktrees,
			branches: [],
			pullsByBranch,
			dirty: () => false,
			occupied: () => occupied,
			isAncestorOfMain: () => false,
		})[0].action;
	};
	assert.equal(check([]), "candidate");
	assert.equal(check([], true), "keep");
	assert.equal(check([{ ...record, number: 2, state: "OPEN" }]), "keep");
	assert.equal(
		check([], false, { ...record, isCrossRepository: true }),
		"keep",
	);
	assert.equal(check([], false, { ...record, baseRefName: "other" }), "keep");
	assert.throws(() => check(Array(100).fill(record)), /保留/);
});
