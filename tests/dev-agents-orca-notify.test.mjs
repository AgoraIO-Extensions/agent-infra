import { strict as assert } from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { handle } from "../scripts/dev-agents/hook.mjs";
import { deliver } from "../scripts/dev-agents/orca-notify.mjs";
import {
	deliver as patrol,
	evaluate as patrolEvaluate,
} from "../scripts/dev-agents/patrol.mjs";
import {
	answerAsk,
	notifyOwner,
	openBlocker,
	own,
	peekNotices,
	updateBlocker,
} from "../scripts/dev-agents/state.mjs";

const thread = "11111111-1111-4111-8111-111111111111";
const chat = "22222222-2222-4222-8222-222222222222";
function fixture(t, working = false) {
	const dir = mkdtempSync(join(tmpdir(), "test-orca-inbox-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	writeFileSync(
		path,
		`${JSON.stringify({
			timestamp: new Date().toISOString(),
			type: "event_msg",
			payload: { type: working ? "task_started" : "task_complete" },
		})}\n`,
	);
	const sent = [];
	const orca = {
		locate: (id) => ({ thread: id, chatId: chat, working }),
		stillBound: () => true,
		send: (to, prompt) => {
			sent.push({ to, prompt });
			return { state: "accepted", requestId: "test-id" };
		},
	};
	const opt = {
		dir,
		home: dir,
		binding: { thread, chatId: chat },
		orca,
		rollout: () => ({ archived: false, path }),
	};
	const hook = (event, prompt) =>
		handle(
			{
				session_id: thread,
				hook_event_name: event,
				prompt,
				cwd: fileURLToPath(new URL("..", import.meta.url)),
				stop_hook_active: true,
			},
			{ dir, queued: () => false, rules: () => "" },
		);
	return { dir, sent, opt, hook, inbox: () => peekNotices(thread, { dir }) };
}
function ask(f, issue = 1234, changes = {}, now = new Date()) {
	return openBlocker(`human-${issue}`, {
		dir: f.dir,
		agent: "main",
		issue,
		now,
		ask: {
			who: "user",
			reason: "scope",
			action: "请决定是否保留这个外部依赖",
			recommend: "本期跳过",
			ifNot: "需要等对方交付",
			workaround: "已经核对范围，移除需要用户决定",
			reversible: true,
			deadline: "none",
			...changes,
		},
	}).record;
}
const request = (f, id, body) =>
	deliver(`需要你：${body}`, { ...f.opt, action: id });
const report = (stamp, ...lines) =>
	`agent-infra 巡检（${stamp}）需要你处理：\n- ${lines.join("\n- ")}`;
const field = "field-1234-ac-2";
test("active chat: patrol text, reminders and summaries deliver one current task even after hook consumption", async (t) => {
	const f = fixture(t, true);
	ask(f);
	const first = report(
		"time1",
		"需要你：旧的文字。key：human-1234。答复方式：旧的方式",
	);
	assert.equal(deliver(first, f.opt).accepted, "hook");
	assert.equal(deliver(first, f.opt).reason, "already-notified");
	assert.equal(f.inbox().length, 1);
	assert.equal(f.sent.length, 0);
	const x = await f.hook("Stop");
	assert.equal(x.decision, "block");
	assert.match(x.reason, /human-1234 请决定/);
	assert.doesNotMatch(x.reason, /旧的文字|旧的方式/);
	assert.equal(f.inbox().length, 0);
	assert.equal(await f.hook("Stop"), null);
	ask(f, 1234, { ifNot: "更新了状态，但问题没有变" });
	assert.equal(
		deliver(report("time2", "仍需要你：已等 24 小时。key：human-1234。"), f.opt)
			.reason,
		"already-notified",
	);
	assert.equal(
		deliver("Daily 汇总，重新转述 key: human-1234", f.opt).reason,
		"no-action",
	);
	assert.equal(
		request(f, "human-1234", "另一条渠道").reason,
		"already-notified",
	);
	assert.equal(f.inbox().length, 0);
	assert.equal(f.sent.length, 0);
});
test("idle chat: generic wake only, both notices delivered once", async (t) => {
	const f = fixture(t);
	assert.equal(request(f, "one", "subject-A").accepted, "orca");
	assert.equal(request(f, "two", "subject-B").accepted, "queued");
	assert.equal(f.sent.length, 1);
	const { prompt, to } = f.sent[0];
	assert.equal(to.chatId, chat);
	assert.ok(!prompt.includes("subject-"));
	assert.match(prompt, /通知唤醒/);
	const h = await f.hook("UserPromptSubmit", prompt);
	const text = h.hookSpecificOutput.additionalContext;
	assert.match(text, /subject-A/);
	assert.match(text, /subject-B/);
	assert.equal(f.inbox().length, 0);
	assert.ok(!existsSync(join(f.dir, "notice-wakes", `${thread}.json`)));
});
test("unverified target and invalid content fail closed", (t) => {
	const f = fixture(t);
	for (const text of ["", "\x00", "x".repeat(65537), `ghp_${"q".repeat(25)}`])
		assert.throws(() => deliver(text, f.opt));
	f.opt.orca.locate = () => ({ thread, chatId: "other" });
	assert.throws(() => request(f, "two", "two"), /无法核实/);
	f.opt.orca.locate = () => null;
	f.opt.orca.stillBound = () => false;
	assert.throws(() => request(f, "one", "one"), /无法核实/);
	assert.equal(f.sent.length, 0);
	assert.equal(f.inbox().length, 0);
});
test("unknown delivery keeps one notice and cannot replay or switch channel", (t) => {
	const f = fixture(t);
	let attempts = 0;
	f.opt.orca.send = () => {
		attempts++;
		return { state: "unconfirmed" };
	};
	for (let i = 0; i < 2; i++)
		assert.throws(() => request(f, "test", "test"), /未确认/);
	assert.equal(f.inbox().length, 1);
	assert.equal(attempts, 1);
});
test("patrol checks the return value, suppresses duplicate findings and retries unavailable targets", (t) => {
	const f = fixture(t, true);
	ask(f);
	const report = {
		findings: [
			{
				key: "ask-human-1234",
				state: "user",
				sessions: [],
				text: "需要你：请决定。key：human-1234。",
				human: true,
			},
		],
		evaluated: ["asks"],
	};
	const notify = (msg) => {
		try {
			deliver(msg, f.opt);
			return true;
		} catch {
			return "offline";
		}
	};
	const locate = f.opt.orca.locate;
	f.opt.orca.locate = () => null;
	assert.equal(patrol(report, { dir: f.dir, notify }).humanSent, false);
	f.opt.orca.locate = locate;
	assert.equal(patrol(report, { dir: f.dir, notify }).humanSent, true);
	assert.equal(patrol(report, { dir: f.dir, notify }).human.length, 0);
	assert.equal(f.inbox().length, 1);
});
test("answer after a mobile reply is recorded and passed only to the waiting owner", (t) => {
	const { dir } = fixture(t);
	const owner = "33333333-3333-4333-8333-000000000001";
	own(1234, owner, { dir });
	openBlocker("human-1234", {
		dir,
		agent: "main",
		issue: 1234,
		session: owner,
		ask: {
			who: "user",
			reason: "scope",
			action: "本期保留外部依赖吗",
			recommend: "本期跳过",
			ifNot: "需要等对方交付",
			workaround: "已经核对范围，移除需要用户决定",
			reversible: true,
		},
	});
	const notify = (issue, text, opts) =>
		notifyOwner(issue, text, {
			...opts,
			dir,
			status: () => "active",
			inTurn: () => true,
			send: () => {
				throw Error("no real sends");
			},
		});
	const result = answerAsk("human-1234", "本期跳过", {
		dir,
		from: "user",
		notify,
	});
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.notified, [{ issue: 1234, session: owner }]);
	assert.match(peekNotices(owner, { dir })[0].text, /本期跳过/);
	assert.equal(
		JSON.parse(readFileSync(join(dir, "blockers/human-1234.json"))).status,
		"resolved",
	);
	assert.throws(
		() => answerAsk("human-1234", "重复提交", { dir, from: "user", notify }),
		/STATE_ANSWER_RESOLVED/,
	);
	assert.equal(peekNotices(owner, { dir }).length, 1);
});

test("offline with verified original binding preserves a single notice for the next local turn", async (t) => {
	const f = fixture(t);
	f.opt.orca.locate = () => null;
	for (let i = 0; i < 2; i++)
		assert.throws(() => request(f, "offline", "offline message"), /已保留/);
	assert.equal(f.inbox().length, 1);
	assert.equal(f.sent.length, 0);
	const h = await f.hook("UserPromptSubmit", "查看通知");
	assert.match(h.hookSpecificOutput.additionalContext, /offline message/);
	assert.equal(f.inbox().length, 0);
	assert.equal(
		request(f, "offline", "updated after receipt").reason,
		"already-notified",
	);
	assert.equal(f.inbox().length, 0);
});
test("archived conversations are never woken", (t) => {
	const f = fixture(t);
	f.opt.rollout = () => ({ archived: true, path: "unused" });
	assert.throws(() => request(f, "test", "do not route"), /归档/);
	assert.equal(f.sent.length, 0);
	assert.equal(f.inbox().length, 0);
});

test("routine traffic never looks up the chat or creates a wake or receipt", (t) => {
	const f = fixture(t);
	ask(f);
	f.opt.orca.locate = () => assert.fail("no routing");
	f.opt.rollout = () => assert.fail("no rollout");
	for (const text of [
		"#1234 生产部署并 Verify，正式 accept 尚待成功回执。",
		"#1235 / #1236 进度与本人身份步骤。身份事项已登记 human-1234。",
		"无需你处理。已完成回滚",
		"Daily 汇总，2 项未就绪。需要你处理 0 项",
		"需要你：仅供参考",
		"Orca Mobile 测试，无需答复",
		report(
			"x",
			"会话 ABC 已被服务端封禁，它负责 #567。",
			"GitHub：配额用尽，不需要人处理。",
		),
		"历史汇总 key：human-1234。",
		"key：human-9999。",
		"key：human-../directory",
	])
		assert.equal(deliver(text, f.opt).reason, "no-action");
	assert.equal(f.inbox().length, 0);
	assert.equal(f.sent.length, 0);
	assert.ok(!existsSync(join(f.dir, "orca-mobile/action-receipts.json")));
	assert.ok(!existsSync(join(f.dir, "notice-wakes")));
});

test("mixed batch keeps new open tasks only and makes one wake", async (t) => {
	const f = fixture(t);
	ask(f, 1234);
	ask(f, 1235);
	ask(f, 1236, {
		who: "交付团队",
		reason: "external",
		action: "交付本轮验收资料",
	});
	updateBlocker("human-1235", { dir: f.dir, status: "resolved" });
	const body = report(
		"time",
		"会话已封禁",
		"需要你：过时请求。key：human-1235。",
		"需要你：请看旧内容。key：human-1234。",
		"需要外部方：请看这段。key：human-1236。",
		"重复 key：human-1234。",
		"发布结果与运行编号",
	);
	assert.equal(deliver(body, f.opt).accepted, "orca");
	assert.equal(f.inbox().length, 2);
	assert.equal(f.sent.length, 1);
	const x = await f.hook("UserPromptSubmit", f.sent[0].prompt);
	const text = x.hookSpecificOutput.additionalContext;
	assert.match(text, /请联系交付团队/);
	assert.match(text, /human-1234/);
	assert.match(text, /无答复期限/);
	assert.match(text, /本期跳过/);
	assert.match(text, /需要等对方交付/);
	assert.doesNotMatch(text, /旧内容|封禁|发布结果|human-1235|过时请求/);
	assert.equal(deliver(body, f.opt).reason, "already-notified");
	assert.equal(f.sent.length, 1);
	const data = readFileSync(
		join(f.dir, "orca-mobile/action-receipts.json"),
		"utf8",
	);
	assert.doesNotMatch(data, /请决定|交付团队|human-1234|本期跳过/);
});

test("answered, expired and unknown asks stay quiet and cannot be forced with --action", (t) => {
	const f = fixture(t);
	ask(f);
	updateBlocker("human-1234", { dir: f.dir, status: "resolved" });
	f.opt.now = new Date("2026-11-05T10:02:00Z");
	ask(
		f,
		1235,
		{ deadline: "2026-11-05T10:01:00Z" },
		new Date("2026-11-05T10:00:00Z"),
	);
	for (const id of ["human-1234", "human-1235", "human-1236"]) {
		assert.equal(request(f, id, "再转一次").reason, "no-action");
		assert.equal(
			deliver(report("time", `已按推荐执行，回复可否决。key：${id}。`), f.opt)
				.reason,
			"no-action",
		);
	}
	assert.throws(() => request(f, "human-../..", "错误编号"), /编号格式/);
	assert.equal(f.inbox().length, 0);
	assert.equal(f.sent.length, 0);
});

test("a changed task replaces unread content, a reopened task gets a new delivery", async (t) => {
	const f = fixture(t, true);
	const date = new Date("2026-09-18T10:00:00Z");
	ask(f, 1234, {}, date);
	assert.equal(request(f, "human-1234", "旧内容").accepted, "hook");
	const change = { action: "请决定是否加入第二个依赖" };
	ask(f, 1234, change, date);
	assert.equal(request(f, "human-1234", "新内容").accepted, "hook");
	assert.equal(f.inbox().length, 1);
	assert.match(f.inbox()[0].text, /第二个依赖/);
	await f.hook("Stop");
	updateBlocker("human-1234", { dir: f.dir, status: "resolved" });
	ask(f, 1234, change, new Date(date.getTime() + 10000));
	assert.equal(request(f, "human-1234", "新一轮").accepted, "hook");
	assert.equal(f.inbox().length, 1);
});

test("explicit field tasks use a stable ID and survive changes to wording", async (t) => {
	const f = fixture(t, true);
	assert.throws(
		() => deliver("Daily 发布结果", { ...f.opt, action: field }),
		/需要你/,
	);
	assert.equal(request(f, field, "请在测试页面确认展示效果").accepted, "hook");
	await f.hook("Stop");
	assert.equal(
		request(f, field, "请在测试页面复核效果").reason,
		"already-notified",
	);
	assert.equal(f.inbox().length, 0);
	assert.equal(f.sent.length, 0);
});

test("user-only operational steps remain reachable in a mixed patrol message", (t) => {
	const f = fixture(t, true);
	const text = report(
		"t",
		"需要你：确认磁盘清理清单里剩下的项能否删除（清单略）。",
		"GitHub：gh 返回 401，凭证失效。下一步：所有会话暂停 GitHub 操作，由用户执行登录。",
		"会话 xyz：已失效，负责 #1234。下一步：由用户在一个主会话中按 deliver 第 3 步接手。",
		"会话 abc 已被服务端封禁，它负责 #567。",
	);
	assert.equal(deliver(text, f.opt).accepted, "hook");
	assert.equal(f.inbox().length, 3);
	assert.doesNotMatch(
		f
			.inbox()
			.map((n) => n.text)
			.join(""),
		/封禁/,
	);
});

test("an answer while looking up the chat cannot cause a stale wake", (t) => {
	const f = fixture(t);
	ask(f);
	const locate = f.opt.orca.locate;
	f.opt.orca.locate = (id) => {
		updateBlocker("human-1234", { dir: f.dir, status: "resolved" });
		return locate(id);
	};
	assert.equal(request(f, "human-1234", "请决定").suppressed, true);
	assert.equal(f.inbox().length, 0);
	assert.equal(f.sent.length, 0);
});

test("a patrol `user:remind` state change after a successful delivery does not create a second wake", async (t) => {
	const f = fixture(t);
	const original = ask(f, 1234, {
		reason: "identity",
		action: "请在本机完成身份确认",
	});
	const finding = {
		key: "ask-human-1234",
		state: "user",
		text: "需要你：请在本机完成身份确认。key：human-1234。",
		human: true,
		sessions: [],
	};
	const run = () =>
		patrol(
			{ findings: [finding], evaluated: ["asks"] },
			{
				dir: f.dir,
				notify: (msg) => {
					deliver(msg, f.opt);
					return true;
				},
			},
		);
	assert.equal(run().humanSent, true);
	await f.hook("UserPromptSubmit", f.sent[0].prompt);
	finding.state = "user:remind";
	finding.text =
		"仍需要你：请在本机完成身份确认（已等24小时）。key：human-1234。";
	assert.equal(run().humanSent, true);
	assert.equal(f.sent.length, 1);
	assert.equal(f.inbox().length, 0);
	const saved = JSON.parse(
		readFileSync(join(f.dir, "blockers/human-1234.json"), "utf8"),
	);
	assert.deepEqual(saved, original);
});

test("a legacy receipt for one waiting item does not silence the next item", (t) => {
	const f = fixture(t, true);
	ask(f);
	ask(f, 1235);
	assert.equal(request(f, "human-1234", "首条提醒").accepted, "hook");
	const msg = report(
		"time",
		"上一项 key：human-1234。",
		"另一项 key：human-1235。",
	);
	assert.equal(deliver(msg, f.opt).accepted, "hook");
	assert.equal(f.inbox().length, 2);
	assert.doesNotMatch(f.inbox()[1].text, /上一项|human-1234/);
	assert.match(f.inbox()[1].text, /human-1235/);
	assert.equal(request(f, "field-1", "无需操作，例行进度").suppressed, true);
});

import { realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { receiver } from "../scripts/dev-agents/orca-notify-receiver.mjs";

function closedFixture(t, change = {}) {
	const f = fixture(t);
	const runtime = "33333333-3333-4333-8333-000000000002";
	const requestId = "33333333-3333-4333-8333-000000000003";
	const repoId = "33333333-3333-4333-8333-000000000004";
	const path = realpathSync(f.dir);
	const workspaceId = `${repoId}::${path}`;
	const dbPath = join(f.dir, "binding.db");
	const db = new DatabaseSync(dbPath);
	t.after(() => db.close());
	db.exec(
		"CREATE TABLE agent_session_records (session_id TEXT, adopted_native_id TEXT, record_json TEXT)",
	);
	const setRecord = (properties = {}) => {
		const location = {
			workspaceId,
			executionHostId: "local",
			workspaceKind: "git-worktree",
			...properties,
		};
		db.exec("DELETE FROM agent_session_records");
		db.prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)").run(
			chat,
			thread,
			JSON.stringify({ provider: "codex", location }),
		);
	};
	setRecord(change.location);
	const calls = [];
	const reply = (value, status = 0, runtimeId = runtime) => ({
		status,
		stdout: JSON.stringify({ _meta: { runtimeId }, ...value }),
	});
	const spawn = (program, args, opts) => {
		assert.equal(program, process.execPath);
		assert.deepEqual(args.slice(-3), ["--environment", "local", "--json"]);
		assert.deepEqual(Object.keys(opts.env).sort(), ["HOME", "PATH", "TMPDIR"]);
		calls.push(args);
		if (args[0] === "worktree" && args[1] === "show") {
			assert.deepEqual(args.slice(2, 4), ["--worktree", `id:${workspaceId}`]);
			if (change.worktreeError)
				return reply({ ok: false, error: { code: change.worktreeError } }, 1);
			const worktree = {
				repoId,
				path,
				id: workspaceId,
				hostId: "local",
				isArchived: false,
				...change.worktree,
			};
			if (change.move) setRecord({ workspaceId: "new-workspace" });
			return reply(
				{ ok: true, result: { worktree } },
				0,
				change.worktreeRuntime,
			);
		}
		assert.equal(args[0], "agent");
		if (args[1] === "show" && args[2] === thread) {
			if (change.offline) return { error: { code: "ETIMEDOUT" } };
			const message =
				thread +
				" is the agent's own conversation id, not its Orca session ID. Address it as orca_session_id:" +
				chat +
				".";
			return reply(
				{
					ok: false,
					error: {
						code: "agent_provider_id",
						message,
						data: { effectsApplied: false },
						...change.lookup,
					},
				},
				1,
			);
		}
		if (change.wrongAddress && args[1] === "show")
			return reply({
				ok: true,
				result: {
					kind: "chat",
					orcaSessionId: args[2].split(":")[1],
					places: [],
				},
			});
		assert.equal(args[2], `orca_session_id:${chat}`);
		if (args[1] === "show") {
			if (change.showError)
				return reply({ ok: false, error: { code: "agent_unavailable" } }, 1);
			return reply(
				{
					ok: true,
					result: {
						kind: "chat",
						orcaSessionId: chat,
						places: [],
						...change.show,
					},
				},
				0,
				change.showRuntime,
			);
		}
		assert.equal(args[1], "send");
		f.sent.push({ args, prompt: args[3] });
		if (change.timeout) return { error: { code: "ETIMEDOUT" } };
		if (change.refused)
			return reply(
				{ ok: false, error: { data: { effectsApplied: false } } },
				1,
			);
		const chatReceipt = {
			sessionId: chat,
			operationId: "op",
			fingerprint: "fp",
			epoch: "epoch",
			fence: 5,
			...change.receipt,
		};
		if (change.reboundAfterSending) setRecord({ connectionId: "changed" });
		return reply(
			{
				ok: true,
				result: {
					status: "accepted",
					receipt: {
						v: 1,
						kind: "chat",
						orcaSessionId: chat,
						requestId,
						delivery: "admitted_submitted",
						chat: chatReceipt,
					},
				},
			},
			0,
			change.sendRuntime,
		);
	};
	f.opt.orca = receiver({
		thread,
		chatId: chat,
		workspaceId,
		database: dbPath,
		bin: process.execPath,
		spawn,
	});
	return { ...f, calls, requestId, setRecord };
}

test("closed original chat: check is read-only, only one wake, hook consumes the batch exactly once", async (t) => {
	const f = closedFixture(t);
	const state = deliver("", { ...f.opt, check: true });
	assert.equal(state.route, "closed-ready");
	assert.equal(state.localChat, true);
	assert.equal(state.paired, null);
	assert.equal(state.registered, null);
	assert.equal(f.inbox().length, 0);
	assert.equal(f.sent.length, 0);
	assert.equal(
		existsSync(join(f.dir, "orca-mobile/action-receipts.json")),
		false,
	);
	const r = request(f, "closed-chat", "private-action-one");
	assert.equal(r.accepted, "orca");
	assert.equal(r.requestId, f.requestId);
	assert.equal(
		request(f, "closed-chat", "other wording").reason,
		"already-notified",
	);
	assert.equal(
		request(f, "second-closed", "private-action-two").accepted,
		"queued",
	);
	assert.equal(f.sent.length, 1);
	assert.match(f.sent[0].prompt, /^\[agent-infra\] 通知唤醒 /);
	assert.doesNotMatch(JSON.stringify(f.calls), /private-action/);
	const result = await f.hook("UserPromptSubmit", f.sent[0].prompt);
	const context = result.hookSpecificOutput.additionalContext;
	assert.match(context, /private-action-one/);
	assert.match(context, /private-action-two/);
	assert.equal(f.inbox().length, 0);
	assert.equal(
		existsSync(join(f.dir, "notice-wakes", `${thread}.json`)),
		false,
	);
	assert.equal(
		request(f, "closed-chat", "private-action-one").suppressed,
		true,
	);
	assert.equal(f.sent.length, 1);
});

const place = {
	agent: "codex",
	hostId: "local",
	kind: "chat",
	orcaSessionId: chat,
	paneKey: `structured-agent-session-${chat}:pane`,
	state: "idle",
};
test("open original chat uses the existing adapter and working hook", (t) => {
	const f = closedFixture(t, {
		show: { places: [{ ...place, state: "working" }] },
	});
	assert.equal(request(f, "open", "for-hook").accepted, "hook");
	assert.equal(f.opt.orca.status(), "open");
	assert.equal(f.sent.length, 0);
	assert.equal(
		f.calls.some((args) => args[0] === "worktree"),
		false,
	);
});
test("do not treat a malformed, stale, ambiguous or foreign response as a closed chat", (t) => {
	for (const change of [
		{ lookup: { data: { effectsApplied: true } } },
		{ showError: true },
		{ showRuntime: "other" },
		{ show: { orcaSessionId: "other" } },
		{ show: { kind: "terminal" } },
		{ show: { places: undefined } },
		{ show: { places: [place, place] } },
		{ show: { places: [{ ...place, hostId: "remote" }] } },
		{ show: { places: [{ ...place, state: "invalid" }] } },
		{ worktree: { isArchived: true } },
		{ worktree: { hostId: "remote" } },
		{ worktree: { id: "other" } },
		{ worktree: { path: "/missing" } },
		{ worktreeRuntime: "other" },
	]) {
		const f = closedFixture(t, change);
		assert.throws(() => request(f, "never", "must-not-send"), /无法|未打开/);
		assert.equal(f.sent.length, 0);
		assert.equal(
			existsSync(join(f.dir, "notice-wakes", `${thread}.json`)),
			false,
		);
		assert.equal(f.inbox().length, 1);
	}
});
test("missing workspace, offline runtime and unverified chat give distinct failures and retain pending state", (t) => {
	for (const [change, reason] of [
		[{ worktreeError: "selector_not_found" }, /原工作区已不存在/],
		[{ offline: true }, /无法连接本机 Orca/],
		[{ showError: true }, /无法唯一确认指定收件对话/],
	]) {
		const f = closedFixture(t, change);
		assert.throws(() => request(f, "retry", "test"), reason);
		assert.equal(f.sent.length, 0);
		assert.equal(f.inbox().length, 1);
		for (const k of Object.keys(change)) delete change[k];
		assert.equal(request(f, "retry", "test").accepted, "orca");
		assert.equal(f.sent.length, 1);
		assert.equal(f.inbox().length, 1);
	}
});
test("closed chat: refusal, timeout, changed runtime, receipt or binding cannot trigger a second send", (t) => {
	for (const change of [
		{ timeout: true },
		{ refused: true },
		{ sendRuntime: "new-runtime" },
		{ receipt: { sessionId: "other" } },
		{ reboundAfterSending: true },
	]) {
		const f = closedFixture(t, change);
		assert.throws(() => request(f, "uncertain", "test"), /未确认/);
		f.setRecord();
		assert.throws(() => request(f, "uncertain", "test"), /未确认/);
		assert.equal(f.sent.length, 1);
		assert.equal(f.inbox().length, 1);
		const marker = JSON.parse(
			readFileSync(join(f.dir, "notice-wakes", `${thread}.json`), "utf8"),
		);
		assert.equal(marker.transport, "orca");
		assert.equal(marker.state, change.refused ? "refused" : "unconfirmed");
	}
});

test("a fresh request can revalidate a held item without flushing any old message", async (t) => {
	const f = closedFixture(t, { offline: true });
	assert.throws(() => request(f, "held-a", "historic body"), /未确认/);
	assert.throws(() => request(f, "held-b", "historic second"), /未确认/);
	const path = join(f.dir, "orca-mobile/action-receipts.json");
	const receipts = JSON.parse(readFileSync(path, "utf8"));
	for (const value of Object.values(receipts)) value.held = true;
	writeFileSync(path, JSON.stringify(receipts));
	writeFileSync(join(f.dir, "notices", `${thread}.json`), "[]");
	f.opt.orca = closedFixture(t).opt.orca;
	assert.equal(deliver("", { ...f.opt, check: true }).heldForReview, 2);
	assert.equal(request(f, "new-task", "new request").accepted, "orca");
	const first = f.inbox();
	assert.equal(first.length, 1);
	assert.doesNotMatch(first[0].text, /historic/);
	assert.equal(request(f, "held-a", "confirmed current").accepted, "queued");
	assert.equal(deliver("", { ...f.opt, check: true }).heldForReview, 1);
	assert.equal(f.inbox().length, 2);
	assert.match(f.inbox()[1].text, /confirmed current/);
	assert.doesNotMatch(f.inbox()[1].text, /historic/);
	assert.equal(
		request(f, "held-a", "do not repeat").reason,
		"already-notified",
	);
});

test("an alias or store pointing to a different worktree or chat cannot publish to the hook", (t) => {
	for (const change of [
		{
			lookup: {
				message:
					thread +
					" is the agent's own conversation id, not its Orca session ID. Address it as orca_session_id:99999999-9999-4999-8999-999999999999.",
			},
			wrongAddress: true,
		},
		{ location: { workspaceId: "other" }, show: { places: [place] } },
		{ location: { executionHostId: "remote" }, show: { places: [place] } },
		{ location: { workspaceKind: "folder" } },
		{ move: true },
	]) {
		const f = closedFixture(t, change);
		assert.throws(
			() => request(f, "other-binding", "do not publish"),
			/无法核实/,
		);
		assert.deepEqual(f.inbox(), []);
		assert.deepEqual(f.sent, []);
	}
});

test("--check returns device counts from the isolated home without changing the files", (t) => {
	const f = closedFixture(t);
	const folder = join(f.dir, "Library", "Application Support", "Orca");
	mkdirSync(folder, { recursive: true });
	const path = join(folder, "orca-devices.json");
	const now = new Date("2026-12-19T10:00:00.000Z");
	const devices = JSON.stringify([
		{
			scope: "mobile",
			pushRegistration: {
				expiresAt: now.getTime() + 1,
				token: "synthetic-device-detail",
			},
		},
		{ scope: "mobile", pushRegistration: { expiresAt: now.getTime() } },
		{ scope: "desktop" },
	]);
	writeFileSync(path, devices);
	const result = deliver("", { ...f.opt, now, check: true });
	assert.equal(result.paired, 2);
	assert.equal(result.registered, 1);
	assert.doesNotMatch(JSON.stringify(result), /synthetic-device-detail/);
	assert.equal(readFileSync(path, "utf8"), devices);
	assert.deepEqual(f.sent, []);
	assert.deepEqual(f.inbox(), []);
});

test("an offline patrol occurrence consumed by the hook stays quiet until its state changes or it recurs", async (t) => {
	const f = fixture(t);
	const locate = f.opt.orca.locate;
	const round = (disk) =>
		patrol(patrolEvaluate({ disk }), {
			dir: f.dir,
			notify(body) {
				try {
					deliver(body, f.opt);
					return true;
				} catch (error) {
					return error.message;
				}
			},
		});
	const gib = 1024 ** 3;
	const first = { freeBytes: 30 * gib, cleanup: { error: "fixture failure" } };
	f.opt.orca.locate = () => null;
	assert.equal(round(first).humanSent, false);
	const received = await f.hook("UserPromptSubmit", "查看本机通知");
	assert.match(
		received.hookSpecificOutput.additionalContext,
		/fixture failure/,
	);
	assert.deepEqual(f.inbox(), []);

	f.opt.orca.locate = locate;
	const changedBody = {
		freeBytes: 31 * gib,
		cleanup: { error: "different fixture detail" },
	};
	assert.equal(round(changedBody).humanSent, true);
	assert.deepEqual(f.sent, []);
	assert.deepEqual(f.inbox(), []);

	// A distinct evaluated state in the same finding can notify again.
	const cleaned = {
		freeBytes: 31 * gib,
		cleanup: { items: [], freeBefore: 30 * gib },
	};
	assert.equal(round(cleaned).humanSent, true);
	assert.equal(f.sent.length, 1);
	const changed = await f.hook("UserPromptSubmit", f.sent[0].prompt);
	assert.match(
		changed.hookSpecificOutput.additionalContext,
		/确认磁盘清理清单/,
	);

	// Even if the first attempt was consumed before patrol could confirm it,
	// an evaluated disappearance gives the recurring state a fresh delivery.
	f.opt.orca.locate = () => null;
	assert.equal(round(first).humanSent, false);
	await f.hook("UserPromptSubmit", "查看本机通知");
	assert.equal(round({ freeBytes: 60 * gib }).humanSent, false);
	f.opt.orca.locate = locate;
	assert.equal(round(first).humanSent, true);
	assert.equal(f.sent.length, 2);
	const recurring = await f.hook("UserPromptSubmit", f.sent[1].prompt);
	assert.match(
		recurring.hookSpecificOutput.additionalContext,
		/fixture failure/,
	);
	assert.deepEqual(f.inbox(), []);
});

test("a fresh explicit action replaces unread wording after an outage and remains silent after consumption", async (t) => {
	const f = fixture(t);
	const locate = f.opt.orca.locate;
	f.opt.orca.locate = () => null;
	assert.throws(() => request(f, "fixture-day", "确认周五"), /已保留/);
	assert.equal(f.inbox().length, 1);
	f.opt.orca.locate = locate;
	assert.equal(request(f, "fixture-day", "改到周六确认").accepted, "orca");
	assert.equal(f.sent.length, 1);
	const result = await f.hook("UserPromptSubmit", f.sent[0].prompt);
	assert.match(result.hookSpecificOutput.additionalContext, /改到周六确认/);
	assert.doesNotMatch(result.hookSpecificOutput.additionalContext, /确认周五/);
	assert.equal(
		request(f, "fixture-day", "改到周日确认").reason,
		"already-notified",
	);
	assert.deepEqual(f.inbox(), []);
	assert.equal(f.sent.length, 1);
});

test("a fixed receipt from the previous notifier suppresses the same stable action", (t) => {
	const f = fixture(t);
	const folder = join(f.dir, "orca-mobile");
	mkdirSync(folder);
	const legacyHash =
		"43afb411af4d3c9766898b4ffb20a1d28e2b283760b5e7995f3f8a1811f9bf7b";
	writeFileSync(
		join(folder, "action-receipts.json"),
		JSON.stringify({
			[`personal|orca|${legacyHash}`]: { state: legacyHash },
		}),
	);
	assert.equal(
		request(f, "fixture-legacy", "这次用了新措辞").reason,
		"already-notified",
	);
	assert.deepEqual(f.inbox(), []);
	assert.deepEqual(f.sent, []);
});

function wakePatrol(f) {
	return (waiting, { dryRun = false } = {}) => {
		const snapshot =
			waiting === undefined
				? {}
				: {
						codexWake: {
							waiting: waiting.map((session) => ({
								session,
								at: "2026-12-19T08:00:00Z",
							})),
						},
					};
		return patrol(patrolEvaluate(snapshot), {
			dir: f.dir,
			dryRun,
			notify(body) {
				try {
					deliver(body, f.opt);
					return true;
				} catch (error) {
					return error.message;
				}
			},
		});
	};
}

const waitingA = "44444444-4444-4444-8444-444444444444";
const waitingB = "55555555-5555-4555-8555-555555555555";

test("a partially recovered patrol occurrence can notify when the same second session starts waiting again", async (t) => {
	const f = fixture(t);
	const round = wakePatrol(f);
	const locate = f.opt.orca.locate;
	assert.equal(round([waitingA]).humanSent, true);
	assert.equal(f.sent.length, 1);
	await f.hook("UserPromptSubmit", f.sent[0].prompt);

	f.opt.orca.locate = () => null;
	assert.equal(round([waitingA, waitingB]).humanSent, false);
	const first = await f.hook("UserPromptSubmit", "查看本机通知");
	assert.match(
		first.hookSpecificOutput.additionalContext,
		new RegExp(waitingB),
	);
	assert.deepEqual(f.inbox(), []);

	f.opt.orca.locate = locate;
	assert.equal(round([waitingA]).humanSent, true);
	const partial = await f.hook("UserPromptSubmit", f.sent[1].prompt);
	assert.match(
		partial.hookSpecificOutput.additionalContext,
		new RegExp(waitingA),
	);
	assert.doesNotMatch(
		partial.hookSpecificOutput.additionalContext,
		new RegExp(waitingB),
	);
	assert.equal(round([waitingA, waitingB]).humanSent, true);
	assert.equal(f.sent.length, 3);
	const again = await f.hook("UserPromptSubmit", f.sent[2].prompt);
	assert.match(
		again.hookSpecificOutput.additionalContext,
		new RegExp(waitingB),
	);
	assert.deepEqual(round([waitingA, waitingB]).human, []);
});

test("unevaluated and dry-run patrol observations preserve an already consumed failure for the next retry", async (t) => {
	const f = fixture(t);
	const round = wakePatrol(f);
	const locate = f.opt.orca.locate;
	f.opt.orca.locate = () => null;
	assert.equal(round([waitingA, waitingB]).humanSent, false);
	await f.hook("UserPromptSubmit", "查看本机通知");
	assert.deepEqual(f.inbox(), []);

	f.opt.orca.locate = locate;
	assert.deepEqual(round().human, []);
	const preview = round([waitingA], { dryRun: true });
	assert.deepEqual(preview.human, ["codex-wake"]);
	assert.equal(preview.humanSent, false);
	assert.equal(round([waitingA, waitingB]).humanSent, true);
	assert.deepEqual(f.inbox(), []);
	assert.deepEqual(f.sent, []);
});

for (const consumed of [true, false]) {
	test(`a returning wake request is delivered after the intermediate request was ${consumed ? "consumed" : "unread"}`, async (t) => {
		const f = fixture(t);
		const round = wakePatrol(f);
		const locate = f.opt.orca.locate;
		assert.equal(round([waitingA]).humanSent, true);
		await f.hook("UserPromptSubmit", f.sent[0].prompt);

		f.opt.orca.locate = () => null;
		assert.equal(round([waitingB]).humanSent, false);
		if (consumed) {
			const previous = await f.hook("UserPromptSubmit", "查看待办");
			assert.match(
				previous.hookSpecificOutput.additionalContext,
				new RegExp(waitingB),
			);
			const failed = round([waitingA]);
			assert.deepEqual(failed.human, ["codex-wake"]);
			assert.equal(failed.humanSent, false);
		}

		f.opt.orca.locate = locate;
		assert.equal(round([waitingA]).humanSent, true);
		assert.equal(f.sent.length, 2);
		const message = await f.hook("UserPromptSubmit", f.sent[1].prompt);
		assert.match(
			message.hookSpecificOutput.additionalContext,
			new RegExp(waitingA),
		);
		assert.doesNotMatch(
			message.hookSpecificOutput.additionalContext,
			new RegExp(waitingB),
		);
		assert.deepEqual(round([waitingA]).human, []);
		assert.equal(f.sent.length, 2);
	});
}

test("recovery removes an unread patrol occurrence from the hook even without a replacement", async (t) => {
	const f = fixture(t);
	const round = wakePatrol(f);
	f.opt.orca.locate = () => null;
	assert.equal(round([waitingB]).humanSent, false);
	assert.equal(f.inbox().length, 1);
	assert.deepEqual(round([]).human, []);
	assert.equal(await f.hook("UserPromptSubmit", "查看待办"), null);
	assert.deepEqual(f.inbox(), []);
});

test("a legacy successful patrol state without an occurrence does not send again", (t) => {
	const f = fixture(t);
	const patrolDir = join(f.dir, "patrol");
	mkdirSync(patrolDir);
	writeFileSync(
		join(patrolDir, "sent.json"),
		JSON.stringify({ "human|codex-wake": waitingA }),
	);
	const round = wakePatrol(f);
	assert.deepEqual(round([waitingA]).human, []);
	assert.deepEqual(round([waitingA]).human, []);
	assert.deepEqual(f.sent, []);
	assert.deepEqual(f.inbox(), []);
});
