import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	ASK_ARGS,
	ASK_FIELDS,
	HOUR,
	harness,
	items,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// A workaround with quotes, a semicolon and a command substitution.
const TRICKY = `已查过 "现有授权" 与 'x'；$(touch "$PWNED") 不能替代`;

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
					...ASK_FIELDS,
					workaround: TRICKY,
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
				/^巡检：卡点 human-551 是声明等待条件之前登记的人工事项，巡检不会把它推送给用户。.*`node scripts\/dev-agents\/state\.mjs blocker open human-551 --agent main --issue 551 --who 'user' --action '确认旧批次可以删除' --reason irreversible --recommend '同意' --if-not '这一步一直停着' --workaround '.*' --reversible no`/,
			);
		assert.equal(run.blocker("human-551").status, "waiting");
		// Declared again by running the reminder's command as it is: quotes and
		// `$(` in a value stay literal.
		const command = /`(node scripts\/dev-agents\/state\.mjs [^`]*)`/.exec(
			run.codex.queued[0].message,
		)[1];
		execFileSync("bash", ["-c", command], {
			cwd: ROOT,
			env: { ...run.env, PWNED: join(run.dir, "pwned") },
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert.equal(run.blocker("human-551").ask.workaround, TRICKY);
		assert.equal(existsSync(join(run.dir, "pwned")), false);
		await run.round(new Date(day.getTime() + 25 * HOUR));
		await run.round(new Date(day.getTime() + 26 * HOUR));
		assert.deepEqual(run.messages.map(items), [
			[
				"- 需要你：确认旧批次可以删除（#551；不可逆操作需要确认）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-551。",
			],
		]);
	} finally {
		run.close();
	}
});

// #5318 AC-2: a person's task reaches the user as the request, the
// recommended answer, what happens if it is not done and its key; one
// registered before ADR-0064 without them is not pushed and goes back to its
// owner once a day to be registered again.
test("a person's task reaches the user as request, recommendation, what happens if not done and key, and one without them goes back to its owner daily", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		run.state("own", "561", "--session", OWNER);
		run.state("own", "562", "--session", OWNER);
		const day = new Date();
		day.setUTCHours(25, 0, 0, 0);
		run.state(
			...["blocker", "open", "human-561", "--agent", "main", "--issue", "561"],
			...["--who", "user", "--action", "是否保留对模型账户维护方的依赖"],
			...["--reason", "scope"],
			...["--recommend", "不保留，改用本仓库已有的测试账户完成验证"],
			...["--if-not", "Agent 新建验证一直停在等待维护方确认"],
			...[
				"--workaround",
				"已查过现有测试账户，能覆盖 AC；改用它要你同意去掉这个依赖",
			],
			...["--reversible", "yes"],
			...["--deadline", "2026-12-31T10:00:00+08:00"],
		);
		// Registered before ADR-0064: who, what and why with a wait, but no
		// recommendation, consequence, workaround or reversibility.
		mkdirSync(join(run.dir, "blockers"), { recursive: true });
		writeFileSync(
			join(run.dir, "blockers", "human-562.json"),
			JSON.stringify({
				key: "human-562",
				kind: "global",
				status: "waiting",
				investigator: "main",
				claimedAt: "2026-12-07T08:01:41Z",
				updatedAt: "2026-12-07T08:01:41Z",
				conclusion: "",
				waiting: [562],
				wait: { kind: "person" },
				checkAt: "2026-12-08T08:01:41Z",
				ask: {
					who: "ACK执行器安装维护方",
					action:
						"请按已审方案启用专用切换验收服务的原安装通道，并交回实际安装、权限和网络验证结果。",
					reason: "external",
				},
			}),
		);
		for (const hours of [0, 1, 24])
			await run.round(new Date(day.getTime() + hours * HOUR));
		assert.deepEqual(run.messages.map(items), [
			[
				"- 需要你：是否保留对模型账户维护方的依赖（#561；需要改 AC 或产品范围的决定）。推荐：不保留，改用本仓库已有的测试账户完成验证。不做会怎样：Agent 新建验证一直停在等待维护方确认。可回退：是；答复期限：2026-12-31T02:00:00Z。key：human-561。",
			],
		]);
		assert.equal(
			run.messages.some((message) => message.includes("human-562")),
			false,
		);
		const reminders = run.codex.queued.filter(({ message }) =>
			message.includes("human-562"),
		);
		assert.equal(reminders.length, 2);
		for (const { session, message } of reminders) {
			assert.equal(session, OWNER);
			assert.match(
				message,
				/^巡检：卡点 human-562 没有按 ADR-0064 写给用户本人（缺少推荐答案（--recommend）；缺少不做会怎样（--if-not）；缺少考虑过的绕过方式，以及为什么 Agent 不能自己绕过（--workaround）；写明推荐的做法是否可回退（--reversible yes\|no））/,
			);
			assert.match(
				message,
				/`node scripts\/dev-agents\/state\.mjs blocker open human-562 --agent main --issue 562 --who user\|<外部方> --action "<一句请求，80 字以内>" .* --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" --reversible yes\|no`/,
			);
		}
		assert.equal(run.blocker("human-562").status, "waiting");
		assert.equal(run.blocker("human-561").ask.deadline, "2026-12-31T02:00:00Z");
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
			...ASK_ARGS,
		);
		run.state(
			...["blocker", "open", "pr-55", "--agent", "reviewer", "--issue", "102"],
		);

		const now = new Date();
		const report = await run.round(now);
		assert.deepEqual(report.errors, []);
		assert.equal(run.messages.length, 1);
		assert.deepEqual(items(run.messages[0]), [
			"- 需要你：在 Chrome 里点一次轮换并接收（#101；只有用户本人能做的身份动作）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-101。",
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
			...ASK_ARGS,
		);
		const now = new Date();
		await run.round(now);
		await run.round(new Date(now.getTime() + 73 * HOUR));
		assert.deepEqual(run.messages.map(items), [
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；新登记）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-104。",
			],
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；已等 73 小时没有更新，可以去催一下）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-104。",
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
			...ASK_ARGS,
		);
		await run.round(started);
		await run.round(new Date(started.getTime() + 15 * 60_000));
		assert.deepEqual(run.messages.map(items), [
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；新登记）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-104。",
			],
		]);
	} finally {
		run.close();
	}
});
