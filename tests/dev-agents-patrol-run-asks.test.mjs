import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { peekNotices } from "../scripts/dev-agents/state.mjs";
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
		const reminders = [];
		for (const hours of [0, 1, 24]) {
			await run.round(new Date(day.getTime() + hours * HOUR));
			reminders.push(...run.read(OWNER));
		}
		assert.deepEqual(run.messages, []);
		assert.deepEqual(
			reminders.map((item) => item.key),
			["unclassified-human-551", "unclassified-human-551"],
		);
		for (const { text } of reminders)
			assert.match(
				text,
				/^巡检：卡点 human-551 是声明等待条件之前登记的人工事项，巡检不会把它推送给用户。.*`node scripts\/dev-agents\/state\.mjs blocker open human-551 --agent main --issue 551 --who 'user' --action '确认旧批次可以删除' --reason irreversible --recommend '同意' --if-not '这一步一直停着' --workaround '.*' --reversible no`/,
			);
		assert.equal(run.blocker("human-551").status, "waiting");
		// Declared again by running the reminder's command as it is: quotes and
		// `$(` in a value stay literal.
		const command = /`(node scripts\/dev-agents\/state\.mjs [^`]*)`/.exec(
			reminders[0].text,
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
		// Registered more than a day ago, it reaches the user as still waiting.
		assert.deepEqual(run.messages.map(items), [
			[
				'- 仍需要你：确认旧批次可以删除（#551；不可逆操作需要确认；已等 24 小时以上）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-551。答复方式：在任意会话说出答复，由该会话执行 `node scripts/dev-agents/state.mjs answer human-551 "<答复>" --from user`。',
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
			...["--deadline", "2099-12-31T10:00:00+08:00"],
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
		const read = [];
		for (const hours of [0, 1, 24]) {
			await run.round(new Date(day.getTime() + hours * HOUR));
			read.push(...run.read(OWNER));
		}
		assert.deepEqual(run.messages.map(items), [
			[
				'- 需要你：是否保留对模型账户维护方的依赖（#561；需要改 AC 或产品范围的决定）。推荐：不保留，改用本仓库已有的测试账户完成验证。不做会怎样：Agent 新建验证一直停在等待维护方确认。可回退：是；答复期限：2099-12-31T02:00:00Z。key：human-561。答复方式：在任意会话说出答复，由该会话执行 `node scripts/dev-agents/state.mjs answer human-561 "<答复>" --from user`。',
			],
		]);
		assert.equal(
			run.messages.some((message) => message.includes("human-562")),
			false,
		);
		const reminders = read.filter(({ text }) => text.includes("human-562"));
		assert.equal(reminders.length, 2);
		for (const { key, text } of reminders) {
			assert.equal(key, "unclassified-human-562");
			assert.match(
				text,
				/^巡检：卡点 human-562 没有按 ADR-0064 写给用户本人（缺少推荐答案（--recommend）；缺少不做会怎样（--if-not）；缺少考虑过的绕过方式，以及为什么 Agent 不能自己绕过（--workaround）；写明推荐的做法是否可回退（--reversible yes\|no））/,
			);
			assert.match(
				text,
				/`node scripts\/dev-agents\/state\.mjs blocker open human-562 --agent main --issue 562 --who user\|<外部方> --action "<一句请求，80 字以内>" .* --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" --reversible yes\|no`/,
			);
		}
		assert.equal(run.blocker("human-562").status, "waiting");
		assert.equal(run.blocker("human-561").ask.deadline, "2099-12-31T02:00:00Z");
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
			'- 需要你：在 Chrome 里点一次轮换并接收（#101；只有用户本人能做的身份动作）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-101。答复方式：在任意会话说出答复，由该会话执行 `node scripts/dev-agents/state.mjs answer human-101 "<答复>" --from user`。',
		]);
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["pr-60"],
		);
		assert.match(run.notices(OTHER)[0].text, /与 main 有冲突/);
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["resolved-pr-55"],
		);
		assert.match(run.notices(OWNER)[0].text, /卡点 pr-55 已解除.*#102/);
		assert.deepEqual(
			run.codex.queued.map((item) => item.session),
			[OWNER],
		);
		assert.equal(run.wakes(OWNER).length, 1);
		assert.equal(run.blocker("pr-55").status, "resolved");

		// The next round has nothing new for anyone.
		await run.round(new Date(now.getTime() + 60_000));
		assert.equal(run.messages.length, 1);
		assert.equal(run.notices(OTHER).length, 1);
		assert.equal(run.notices(OWNER).length, 1);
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
				'- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；新登记）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-104。答复方式：在任意会话说出答复，由该会话执行 `node scripts/dev-agents/state.mjs answer human-104 "<答复>" --from user`。',
			],
			[
				'- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；已等 73 小时没有更新，可以去催一下）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-104。答复方式：在任意会话说出答复，由该会话执行 `node scripts/dev-agents/state.mjs answer human-104 "<答复>" --from user`。',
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
				'- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；新登记）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-104。答复方式：在任意会话说出答复，由该会话执行 `node scripts/dev-agents/state.mjs answer human-104 "<答复>" --from user`。',
			],
		]);
	} finally {
		run.close();
	}
});

// #5319: a person's task can be answered from any session.
test("a person's task answered from any session is resolved with the answer and its source, and the owner is told the answer", async () => {
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
		},
	});
	const register = (issue) =>
		run.state(
			...["blocker", "open", `human-${issue}`, "--agent", "main"],
			...["--issue", String(issue), "--who", "user"],
			...["--action", "是否保留对模型账户维护方的依赖", "--reason", "scope"],
			...ASK_ARGS,
		);
	const told = () =>
		peekNotices(OWNER, { dir: run.dir })
			.filter((item) => item.text.includes("已由"))
			.map((item) => item.text);
	try {
		run.state("own", "591", "--session", OWNER);
		run.state("own", "592", "--session", OWNER);
		register(591);
		register(592);
		// A second task on #592 with a key too long for a notice topic.
		const long = "human-592-model-account-maintainer-confirmation";
		run.state(
			...["blocker", "open", long, "--agent", "main", "--issue", "592"],
			...[
				"--who",
				"user",
				"--action",
				"是否同意改用已有测试账户",
				"--reason",
				"scope",
			],
			...ASK_ARGS,
		);
		// Another main session relays the answer: the source is that session.
		const answered = JSON.parse(
			run.stateAs(OTHER, "answer", "human-591", "保留，我来联系维护方"),
		);
		assert.deepEqual(answered.notified, [{ issue: 591, session: OWNER }]);
		const record = run.blocker("human-591");
		assert.equal(record.status, "resolved");
		assert.deepEqual(record.answer, {
			text: "保留，我来联系维护方",
			from: OTHER,
			at: record.updatedAt,
		});
		// Outside a Codex session the answer is the user's. Two tasks of one
		// Issue answered by the same source both reach the owner.
		run.state("answer", "human-592", "不保留，改用已有测试账户");
		run.state("answer", long, "同意");
		assert.equal(run.blocker("human-592").answer.from, "user");
		const notices = told();
		assert.equal(notices.length, 3);
		assert.match(
			notices.join("\n"),
			new RegExp(`人工事项 ${long} 已由用户答复：同意。`),
		);
		assert.match(
			notices.join("\n"),
			new RegExp(
				`人工事项 human-591 已由会话 ${OTHER} 答复：保留，我来联系维护方。下一步：按 ADR-0064 当轮把答复写进 #591 正文的「已定 / 不做」一节`,
			),
		);
		assert.match(
			notices.join("\n"),
			/人工事项 human-592 已由用户答复：不保留，改用已有测试账户。/,
		);
		// A key that does not exist, is resolved or is not a person's task is
		// refused, and so is an empty answer.
		assert.match(
			run.rejects("answer", "human-599", "同意"),
			/STATE_ANSWER_MISSING: 没有人工事项 human-599/,
		);
		assert.match(
			run.rejects("answer", "human-591", "再答一次"),
			/STATE_ANSWER_RESOLVED: human-591 已在 \S+ 解决/,
		);
		assert.match(
			run.rejects("answer", "pr-12", "同意"),
			/STATE_ANSWER_KEY_INVALID: pr-12 不是人工事项/,
		);
		assert.match(run.rejects("answer", "human-592"), /STATE_ANSWER_EMPTY/);
		assert.equal(run.blocker("human-591").answer.text, "保留，我来联系维护方");
		// A resolved task is no longer pushed; an open one says how to answer.
		register(593);
		await run.round(new Date());
		assert.equal(run.messages.length, 1);
		assert.match(
			run.messages[0],
			/key：human-593。答复方式：在任意会话说出答复，由该会话执行 `node scripts\/dev-agents\/state\.mjs answer human-593 "<答复>" --from user`。/,
		);
		assert.doesNotMatch(run.messages[0], /human-59[12]/);
	} finally {
		run.close();
	}
});

// One round's user push items and the owner's new notices (#5316: check
// times reach the owner as notices, read as its hook reads them), each
// sorted: blockers are read in directory order.
async function roundAt(run, now) {
	await run.round(now);
	return {
		user: run.messages.splice(0).flatMap(items).sort(),
		owner: run
			.read(OWNER)
			.filter((item) => item.key.startsWith("check-"))
			.map((item) => item.text)
			.sort(),
	};
}

// #5320 AC-1: the user's own task that can be undone is taken as recommended
// at its answer deadline, not before: its owner is told to go on, and the
// user that it was done and can be vetoed.
test("a task that can be undone is taken as recommended at its answer deadline: the owner is told to go on and the user that it can be vetoed", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		const start = new Date();
		const at = (hours) => new Date(start.getTime() + hours * HOUR);
		run.state("own", "571", "--session", OWNER);
		run.state("own", "572", "--session", OWNER);
		const register = (issue, ...extra) =>
			run.state(
				...["blocker", "open", `human-${issue}`, "--agent", "main"],
				...["--issue", String(issue), "--who", "user"],
				...["--action", "是否同意这次跳过性能基线的例外", "--reason", "scope"],
				...["--recommend", "同意这次例外，下个版本补基线"],
				...["--if-not", "合入一直停着"],
				...["--workaround", "已查过现有基线，补测要一天，不能替你放行"],
				...["--reversible", "yes", ...extra],
			);
		// The default deadline, a day after registration, and one later than
		// the check time.
		register(571);
		register(572, "--deadline", at(48).toISOString());
		const deadline = (key) => run.blocker(key).ask.deadline;
		const asked = (issue) =>
			`- 需要你：是否同意这次跳过性能基线的例外（#${issue}；需要改 AC 或产品范围的决定）。推荐：同意这次例外，下个版本补基线。不做会怎样：合入一直停着。可回退：是；答复期限：${deadline(`human-${issue}`)}。key：human-${issue}。答复方式：在任意会话说出答复，由该会话执行 \`node scripts/dev-agents/state.mjs answer human-${issue} "<答复>" --from user\`。`;
		const taken = (issue) =>
			`- 已按推荐执行，回复可否决：是否同意这次跳过性能基线的例外（#${issue}；答复期限 ${deadline(`human-${issue}`)} 已过）。推荐：同意这次例外，下个版本补基线；负责会话按它继续，并写进 Issue 的「已定 / 不做」一节。key：human-${issue}。否决方式：在任意会话说出否决，由该会话执行 \`node scripts/dev-agents/state.mjs notify ${issue} "用户否决 human-${issue} 的默认执行：<否决内容>" --from <该会话 ID>\`，负责会话按否决回退。`;
		const goOn = (issue) =>
			`巡检：人工事项 human-${issue}（是否同意这次跳过性能基线的例外）已到答复期限，按推荐执行：同意这次例外，下个版本补基线（答复期限 ${deadline(`human-${issue}`)}）。本会话负责的 #${issue} 在等它；巡检同时告诉用户已按推荐执行、回复可否决。执行后用 \`node scripts/dev-agents/state.mjs answer human-${issue} '按推荐默认执行：同意这次例外，下个版本补基线' --from ${OWNER}\` 记下，并当轮写进 #${issue} 正文的「已定 / 不做」一节，标明用户可以否决。`;

		assert.deepEqual(await roundAt(run, at(0)), {
			user: [asked(571), asked(572)],
			owner: [],
		});
		// Not due yet: nothing is taken and nobody is told.
		assert.deepEqual(await roundAt(run, at(23)), { user: [], owner: [] });
		// human-571 is due; human-572 only reached its check time.
		const due = await roundAt(run, at(25));
		assert.deepEqual(due.user, [taken(571)]);
		assert.equal(due.owner.length, 2);
		assert.equal(due.owner[0], goOn(571));
		assert.match(due.owner[1], /^巡检：卡点 human-572 到了复查时间/);
		assert.doesNotMatch(due.owner[1], /按推荐执行/);
		// The owner goes on and records it with the wake-up's command as it is.
		const command =
			/`(node scripts\/dev-agents\/state\.mjs answer [^`]*)`/.exec(
				due.owner[0],
			)[1];
		execFileSync("bash", ["-c", command], {
			cwd: ROOT,
			env: { ...run.env, CODEX_THREAD_ID: OWNER },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const record = run.blocker("human-571");
		assert.equal(record.status, "resolved");
		assert.deepEqual(record.answer, {
			text: "按推荐默认执行：同意这次例外，下个版本补基线",
			from: OWNER,
			at: record.updatedAt,
		});
		assert.deepEqual(await roundAt(run, at(47)), { user: [], owner: [] });
		assert.deepEqual(await roundAt(run, at(49)), {
			user: [taken(572)],
			owner: [goOn(572)],
		});
	} finally {
		run.close();
	}
});

// #5320 AC-2: an irreversible operation or an identity action has no answer
// deadline; when due, its owner and the user are only reminded and nothing is
// taken as recommended. An external party's task keeps its 72-hour reminders.
test("an irreversible or identity task is only reminded when due, never taken as recommended, and an external party's keeps its interval", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		const start = new Date();
		const at = (hours) => new Date(start.getTime() + hours * HOUR);
		for (const issue of ["581", "582", "583"])
			run.state("own", issue, "--session", OWNER);
		run.state(
			...["blocker", "open", "human-581", "--agent", "main", "--issue", "581"],
			...["--who", "user", "--action", "确认删除旧批次的数据卷"],
			...["--reason", "irreversible", ...ASK_ARGS],
		);
		run.state(
			...["blocker", "open", "human-582", "--agent", "main", "--issue", "582"],
			...["--who", "user", "--action", "在 Chrome 里点一次轮换并接收"],
			...["--reason", "identity", ...ASK_ARGS],
		);
		// Its recommended step can be undone, so it got a default deadline.
		run.state(
			...["blocker", "open", "human-583", "--agent", "main", "--issue", "583"],
			...["--who", "外部网关运行方", "--action", "回复两段请求的上游耗时"],
			...["--reason", "external", ...ASK_ARGS.slice(0, -1), "yes"],
		);
		const pushed = (issue, lead, why, action) =>
			`- ${lead}：${action}（#${issue}；${why}）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-${issue}。答复方式：在任意会话说出答复，由该会话执行 \`node scripts/dev-agents/state.mjs answer human-${issue} "<答复>" --from user\`。`;
		const rounds = [];
		for (const hours of [0, 23, 25, 26])
			rounds.push(await roundAt(run, at(hours)));
		assert.equal(rounds[0].user.length, 3);
		assert.deepEqual(rounds[0].owner, []);
		assert.deepEqual(rounds[1], { user: [], owner: [] });
		// A day after registration: the user is reminded of their own tasks,
		// the owner gets the check-time reminder of each, the external party's
		// task is not pushed again.
		assert.deepEqual(
			rounds[2].user,
			[
				pushed(
					581,
					"仍需要你",
					"不可逆操作需要确认；已等 24 小时以上",
					"确认删除旧批次的数据卷",
				),
				pushed(
					582,
					"仍需要你",
					"只有用户本人能做的身份动作；已等 24 小时以上",
					"在 Chrome 里点一次轮换并接收",
				),
			].sort(),
		);
		assert.deepEqual(
			rounds[2].owner.map(
				(message) => /^巡检：卡点 (human-\d+) 到了复查时间/.exec(message)?.[1],
			),
			["human-581", "human-582", "human-583"],
		);
		assert.deepEqual(rounds[3], { user: [], owner: [] });
		for (const { user, owner } of rounds)
			for (const text of [...user, ...owner])
				assert.doesNotMatch(text, /按推荐执行/);
		assert.equal(run.blocker("human-581").status, "waiting");
		assert.equal(run.blocker("human-582").status, "waiting");
	} finally {
		run.close();
	}
});
