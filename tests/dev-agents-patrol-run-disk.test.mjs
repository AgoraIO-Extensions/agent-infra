import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	formatReport,
	MIN_FREE_GIB,
	patrol,
} from "../scripts/dev-agents/patrol.mjs";
import { GIB, harness, OWNER } from "./dev-agents-patrol-harness.mjs";

// #5485: low disk space is no reason to stop. The patrol runs
// `cleanup.mjs --apply` (a fake here, never the real one), and what it leaves
// goes to the user while the sessions keep working.

const sent = (run) => {
	const path = join(run.dir, "patrol", "sent.json");
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
};

const removed = (path, pr) => ({
	type: "worktree",
	path,
	branch: `fix/${pr}-a`,
	pr,
	action: "remove",
	reason: `PR #${pr} 已合入`,
	done: true,
});

test("low disk space is cleaned once a round with cleanup.mjs --apply, but not in a dry run or with enough space", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() } },
		freeBytes: (MIN_FREE_GIB - 5) * GIB,
		freed: 20 * GIB,
		cleanup: [
			removed("/w/merged", 1),
			{
				type: "branch",
				branch: "fix/2-b",
				pr: 2,
				action: "delete-branch",
				reason: "PR #2 已合入",
				done: true,
			},
			{
				type: "worktree",
				path: "/w/gone",
				action: "prune",
				reason: "目录已不存在",
				done: true,
			},
		],
	};
	const run = harness(world);
	try {
		run.state("own", "601", "--session", OWNER);
		const dry = await patrol({
			dir: run.dir,
			github: run.github,
			codex: run.codex,
			checkout: "/checkout",
			diskPath: run.dir,
			targets: [],
			dryRun: true,
		});
		assert.equal(world.cleaned, undefined);
		assert.deepEqual(dry.cleanup, {
			before: 45,
			skipped: "dry-run 不执行清理",
		});
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(world.cleaned, ["/checkout"]);
		assert.deepEqual(report.cleanup, {
			before: 45,
			after: 65,
			removed: [
				{ type: "worktree", target: "/w/merged", reason: "PR #1 已合入" },
				{ type: "branch", target: "fix/2-b", reason: "PR #2 已合入" },
				{ type: "worktree", target: "/w/gone", reason: "目录已不存在" },
			],
			failed: [],
			kept: [],
		});
		assert.deepEqual(
			JSON.parse(readFileSync(join(run.dir, "patrol", "last.json"), "utf8"))
				.cleanup,
			report.cleanup,
		);
		assert.match(
			formatReport(report),
			/- 磁盘清理：可用空间 45 GiB，低于 50 GiB，已执行 cleanup\.mjs --apply：删除 3 项（\/w\/merged、fix\/2-b、\/w\/gone）；清理后可用空间 65 GiB，剩下要人确认 0 项/,
		);
		// The space is back, so nobody is told.
		assert.equal(
			report.findings.some((item) => item.key === "disk"),
			false,
		);
		assert.deepEqual(run.messages, []);
		assert.deepEqual(run.notices(OWNER), []);
		const next = await run.round();
		assert.deepEqual(world.cleaned, ["/checkout"]);
		assert.equal(next.cleanup, null);
	} finally {
		run.close();
	}
});

test("space still low after the cleanup is one item for the user listing what is left, withdrawn once the space recovers", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() } },
		freeBytes: 40 * GIB,
		freed: 2 * GIB,
		cleanup: [
			removed("/w/merged", 1),
			{
				...removed("/w/locked", 3),
				done: false,
				error: "fatal: cannot remove a locked working tree",
			},
			{
				type: "worktree",
				path: "/w/dirty",
				branch: "fix/5-a",
				action: "keep",
				reason: "有未提交改动",
			},
			{
				type: "worktree",
				path: "/w/open",
				branch: "fix/4-a",
				pr: 4,
				action: "keep",
				reason: "PR #4 仍 open",
			},
			{
				type: "namespace",
				namespace: "dev-4881-x",
				issue: 4881,
				pvcs: 1,
				action: "keep",
				reason: "关联 Issue #4881（CLOSED），含 1 个 PVC；删除需要人确认",
			},
		],
	};
	const run = harness(world);
	try {
		run.state("own", "601", "--session", OWNER);
		const first = await run.round();
		assert.deepEqual(first.errors, []);
		assert.equal(run.messages.length, 1);
		const [message] = run.messages;
		assert.match(
			message,
			/需要你：确认磁盘清理清单里剩下的项能否删除（可用空间 42 GiB，低于 50 GiB；巡检已执行 `cleanup\.mjs --apply`，从 40 GiB 起删除 1 项；剩下 4 项要人确认：\/w\/locked（删除失败：fatal: cannot remove a locked working tree）、\/w\/dirty（有未提交改动）、\/w\/open（PR #4 仍 open）、dev-4881-x（关联 Issue #4881（CLOSED），含 1 个 PVC；删除需要人确认））。推荐：/,
		);
		// Written for the user (ADR-0064).
		assert.match(
			message,
			/。不做会怎样：.*各会话照常工作，不等这一项。巡检不能自己删：.*。可回退：否，删除不可恢复；没有答复期限。/,
		);
		assert.doesNotMatch(message, /不要新建|构建镜像|启动本地集群/);
		assert.match(
			formatReport(first),
			/删除 1 项（\/w\/merged），失败 1 项（\/w\/locked：fatal: cannot remove a locked working tree）；清理后可用空间 42 GiB，剩下要人确认 4 项/,
		);
		// Sessions keep working: none hears of the disk.
		assert.deepEqual(run.notices(OWNER), []);
		// The next round cleans again and does not repeat the item.
		await run.round();
		assert.equal(world.cleaned.length, 2);
		assert.equal(run.messages.length, 1);
		// The space recovers: the item goes away, and a new shortage is told.
		world.freeBytes = 60 * GIB;
		const recovered = await run.round();
		assert.equal(
			recovered.findings.some((item) => item.key === "disk"),
			false,
		);
		assert.equal(sent(run)["human|disk"], undefined);
		world.freeBytes = 40 * GIB;
		await run.round();
		assert.equal(run.messages.length, 2);
	} finally {
		run.close();
	}
});

test("a disk blocker registered before is resolved by the next round, and a new one is refused", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() } },
		freeBytes: 10 * GIB,
	});
	try {
		run.state("own", "601", "--session", OWNER);
		assert.match(
			run.rejects("blocker", "open", "disk", "--agent", "main"),
			/STATE_BLOCKER_DISK: 磁盘不作为卡点，由巡检清理/,
		);
		// A `disk` blocker as `blocker open` wrote it before #5485.
		mkdirSync(join(run.dir, "blockers"), { recursive: true });
		writeFileSync(
			join(run.dir, "blockers", "disk.json"),
			`${JSON.stringify({
				key: "disk",
				kind: "global",
				status: "investigating",
				investigator: "main",
				claimedAt: "2026-12-09T02:00:00Z",
				conclusion: "",
				waiting: [601],
			})}\n`,
		);
		const report = await run.round();
		assert.deepEqual(
			report.resolutions
				.filter((item) => item.key === "disk")
				.map((item) => item.conclusion),
			["巡检：磁盘不作为卡点，由巡检清理"],
		);
		assert.equal(run.blocker("disk").status, "resolved");
	} finally {
		run.close();
	}
});

test("a cleanup that fails while the space is low is one item for the user with the reason, withdrawn once the space recovers", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() } },
		freeBytes: 40 * GIB,
		cleanupError: "gh: HTTP 502\nmore detail",
	};
	const run = harness(world);
	try {
		run.state("own", "601", "--session", OWNER);
		const first = await run.round();
		assert.deepEqual(world.cleaned, ["/checkout"]);
		assert.deepEqual(first.errors, ["cleanup: gh: HTTP 502"]);
		assert.equal(first.cleanup.skipped, "清理失败：gh: HTTP 502");
		assert.equal(run.messages.length, 1);
		const [message] = run.messages;
		assert.match(
			message,
			/需要你：查看巡检的磁盘清理为何失败（可用空间 40 GiB，低于 50 GiB；`cleanup\.mjs --apply` 失败：gh: HTTP 502）。推荐：/,
		);
		assert.match(
			message,
			/。不做会怎样：.*各会话照常工作，不等这一项。可回退：是，查看清单不删除任何内容；没有答复期限。/,
		);
		assert.doesNotMatch(message, /more detail/);
		assert.deepEqual(run.notices(OWNER), []);
		// The same failure next round is not told again.
		await run.round();
		assert.equal(run.messages.length, 1);
		// The space recovers: the item goes away.
		world.cleanupError = undefined;
		world.freeBytes = 60 * GIB;
		const recovered = await run.round();
		assert.equal(
			recovered.findings.some((item) => item.key === "disk"),
			false,
		);
		assert.equal(sent(run)["human|disk"], undefined);
	} finally {
		run.close();
	}
});
