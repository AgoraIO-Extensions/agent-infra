import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	HOUR,
	harness,
	items,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

test("a person's task registered before wait conditions goes back to its owner once a day, never to the user", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		run.state("own", "551", "--session", OWNER);
		// Written before wait conditions: who, what and why, but no `wait`.
		mkdirSync(join(run.dir, "blockers"), { recursive: true });
		writeFileSync(
			join(run.dir, "blockers", "human-551.json"),
			JSON.stringify({
				key: "human-551",
				kind: "global",
				status: "waiting",
				investigator: "main",
				claimedAt: "2026-12-02T08:01:41Z",
				updatedAt: "2026-12-02T08:01:41Z",
				conclusion: "",
				waiting: [551],
				ask: {
					who: "user",
					action: "确认旧批次可以删除",
					reason: "irreversible",
				},
			}),
		);
		// Rounds at 01:00 and 02:00 UTC one day, then 01:00 the next.
		const day = new Date();
		day.setUTCHours(25, 0, 0, 0);
		for (const hours of [0, 1, 24])
			await run.round(new Date(day.getTime() + hours * HOUR));
		assert.deepEqual(run.messages, []);
		assert.deepEqual(
			run.codex.queued.map((item) => item.session),
			[OWNER, OWNER],
		);
		for (const { message } of run.codex.queued)
			assert.match(
				message,
				/^巡检：卡点 human-551 是声明等待条件之前登记的人工事项，巡检不会把它推送给用户。.*`node scripts\/dev-agents\/state\.mjs blocker open human-551 --agent main --issue 551 --who "user" --action "确认旧批次可以删除" --reason irreversible`/,
			);
		assert.equal(run.blocker("human-551").status, "waiting");
		// Declared again as the reminder says, it reaches the user once.
		run.state(
			...["blocker", "open", "human-551", "--agent", "main", "--issue", "551"],
			...["--who", "user", "--action", "确认旧批次可以删除"],
			...["--reason", "irreversible"],
		);
		await run.round(new Date(day.getTime() + 25 * HOUR));
		await run.round(new Date(day.getTime() + 26 * HOUR));
		assert.deepEqual(run.messages.map(items), [
			["- 需要你：确认旧批次可以删除（#551；不可逆操作需要确认）。"],
		]);
	} finally {
		run.close();
	}
});

test("one patrol round tells the user only the person's task and each session only its own work", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: recent }, [OTHER]: { mtimeMs: recent } },
		prs: {
			55: { repository: {}, pullRequest: { number: 55, state: "MERGED" } },
		},
		pulls: [
			{
				number: 60,
				title: "PR 60",
				url: "https://github.com/AgoraIO-Extensions/agent-infra/pull/60",
				isDraft: false,
				updatedAt: new Date(recent).toISOString(),
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				baseRefName: "main",
				body: "Closes #103",
				author: "owner",
				labels: ["agent:codex"],
				behindBy: 0,
				comments: [],
			},
		],
	});
	try {
		run.state("own", "101", "--session", OWNER);
		run.state("own", "102", "--session", OWNER);
		run.state("own", "103", "--session", OTHER);
		run.state(
			...["blocker", "open", "human-101", "--agent", "main", "--issue", "101"],
			...["--who", "user", "--action", "在 Chrome 里点一次轮换并接收"],
			...["--reason", "identity"],
		);
		run.state(
			...["blocker", "open", "pr-55", "--agent", "reviewer", "--issue", "102"],
		);

		const now = new Date();
		const report = await run.round(now);
		assert.deepEqual(report.errors, []);
		assert.equal(run.messages.length, 1);
		assert.deepEqual(items(run.messages[0]), [
			"- 需要你：在 Chrome 里点一次轮换并接收（#101；只有用户本人能做的身份动作）。",
		]);
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["pr-60"],
		);
		assert.match(run.notices(OTHER)[0].text, /与 main 有冲突/);
		assert.deepEqual(run.notices(OWNER), []);
		assert.deepEqual(
			run.codex.queued.map((item) => item.session),
			[OWNER],
		);
		assert.match(run.codex.queued[0].message, /卡点 pr-55 已解除.*#102/);
		assert.equal(run.blocker("pr-55").status, "resolved");

		// The next round has nothing new for anyone.
		await run.round(new Date(now.getTime() + 60_000));
		assert.equal(run.messages.length, 1);
		assert.equal(run.notices(OTHER).length, 1);
		assert.equal(run.codex.queued.length, 1);
	} finally {
		run.close();
	}
});

test("an external party's task reaches the user as new, then as a reminder after 72 hours without an update", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		run.state("own", "104", "--session", OWNER);
		run.state(
			...["blocker", "open", "human-104", "--agent", "main", "--issue", "104"],
			...[
				"--who",
				"阿里云 ECI 技术支持",
				"--action",
				"回复 unshare 被拒的限制来源",
			],
			...["--reason", "external"],
		);
		const now = new Date();
		await run.round(now);
		await run.round(new Date(now.getTime() + 73 * HOUR));
		assert.deepEqual(run.messages.map(items), [
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；新登记）。",
			],
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；已等 73 小时没有更新，可以去催一下）。",
			],
		]);
	} finally {
		run.close();
	}
});

test("an external party's task registered while a round runs reaches the user once", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		// The round started a few seconds before the task was registered.
		const started = new Date(Date.now() - 5_000);
		run.state("own", "104", "--session", OWNER);
		run.state(
			...["blocker", "open", "human-104", "--agent", "main", "--issue", "104"],
			...[
				"--who",
				"阿里云 ECI 技术支持",
				"--action",
				"回复 unshare 被拒的限制来源",
			],
			...["--reason", "external"],
		);
		await run.round(started);
		await run.round(new Date(started.getTime() + 15 * 60_000));
		assert.deepEqual(run.messages.map(items), [
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；新登记）。",
			],
		]);
	} finally {
		run.close();
	}
});
