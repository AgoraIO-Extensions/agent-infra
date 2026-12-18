import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acceptanceCriteriaNotPassed } from "../.github/scripts/pr-gates.mjs";
import {
	checkPullRequestCreate,
	fetchMain,
	handle,
} from "../scripts/dev-agents/hook.mjs";
import { orcaWake } from "../scripts/dev-agents/orca-wake.mjs";
import {
	addNotice,
	codexQueued,
	consumeWake,
	listBlockers,
	logIssue,
	NOTICE_WAKE_PREFIX,
	notifyOwner,
	openBlocker,
	own,
	owner,
	peekNotices,
	readIssue,
	sessionInTurn,
	setIssue,
	takeNotices,
	taskCard,
	updateBlocker,
} from "../scripts/dev-agents/state.mjs";
import { ASK_FIELDS } from "./dev-agents-patrol-harness.mjs";

function withDir(action) {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-state-"));
	try {
		return action(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const at = (iso) => new Date(iso);

test("issue state keeps the latest values and appends the log", () =>
	withDir((dir) => {
		setIssue(12, { pr: "#34", waiting: "CI" }, "implementer", {
			dir,
			now: at("2026-12-02T01:00:00Z"),
		});
		setIssue(
			"#12",
			{ waiting: "deploy p1", next: "close #33" },
			"implementer",
			{ dir, now: at("2026-12-02T02:00:00Z") },
		);
		logIssue(12, "reviewer", "PASS\non head abc", {
			dir,
			now: at("2026-12-02T03:00:00Z"),
		});
		const { state, log } = readIssue(12, { dir });
		assert.equal(state.pr, "#34");
		assert.equal(state.waiting, "deploy p1");
		assert.equal(state.next, "close #33");
		assert.equal(state.updated, "2026-12-02T02:00:00Z by implementer");
		assert.deepEqual(log, ["2026-12-02T03:00:00Z reviewer：PASS on head abc"]);
		assert.throws(
			() => setIssue(12, { owner: "x" }, "a", { dir }),
			/STATE_FIELD_INVALID/,
		);
		assert.throws(
			() => logIssue(12, "a", `token ghp_${"a".repeat(30)}`, { dir }),
			/STATE_SECRET_REJECTED/,
		);
	}));

test("one main session owns an Issue unless it is taken over explicitly", () =>
	withDir((dir) => {
		assert.equal(own(7, "s1", { dir }).ok, true);
		assert.equal(own(7, "s1", { dir }).ok, true);
		assert.deepEqual(own(7, "s2", { dir }).owner.session, "s1");
		assert.equal(own(7, "s2", { dir, force: true }).ok, true);
		assert.equal(owner(7, { dir }).session, "s2");
	}));

test("a blocker has one investigator until it expires or resolves", () =>
	withDir((dir) => {
		const first = openBlocker("deploy-production", {
			agent: "releaser",
			issue: 1,
			dir,
			now: at("2026-12-02T00:00:00Z"),
		});
		assert.equal(first.investigate, true);
		const second = openBlocker("deploy-production", {
			agent: "implementer",
			issue: 2,
			dir,
			now: at("2026-12-02T00:30:00Z"),
		});
		assert.equal(second.investigate, false);
		assert.deepEqual(second.record.waiting, [1, 2]);
		updateBlocker("deploy-production", {
			status: "located",
			conclusion: "Plan fails at image check",
			dir,
		});
		const expired = openBlocker("deploy-production", {
			agent: "releaser",
			dir,
			now: at("2026-12-02T01:31:00Z"),
		});
		assert.equal(expired.investigate, true);
		assert.equal(expired.record.conclusion, "Plan fails at image check");
		const pr = openBlocker("pr-4861", {
			agent: "reviewer",
			dir,
			now: at("2026-12-02T00:00:00Z"),
		});
		assert.equal(pr.record.kind, "pr");
		assert.equal(
			openBlocker("pr-4861", {
				agent: "reviewer",
				dir,
				now: at("2026-12-02T00:31:00Z"),
			}).investigate,
			true,
		);
		updateBlocker("pr-4861", { status: "resolved", dir });
		assert.equal(
			openBlocker("pr-4861", { agent: "reviewer", dir }).investigate,
			true,
		);
		assert.throws(
			() => openBlocker("../x", { dir }),
			/STATE_BLOCKER_KEY_INVALID/,
		);
	}));

test("production blocker mutations use execution order and the observed registration", () =>
	withDir((dir) => {
		const key = "deploy-production";
		const stamp = (second) => `2026-12-02T00:00:${second}Z`;
		const now = at(stamp(40));
		const open = (failureAttempt, start, end, expectRegistration, issue) =>
			openBlocker(key, {
				dir,
				agent: "releaser",
				failureAttempt,
				now,
				issue,
				failureWindow: `${stamp(start)}/${stamp(end)}`,
				expectRegistration,
			});
		const locate = (failureAttempt, expectRegistration, conclusion) =>
			updateBlocker(key, {
				dir,
				now,
				status: "located",
				failureAttempt,
				expectRegistration,
				conclusion,
			});
		const old = open("100/1", 10, 11, undefined, 1).record;
		const current = open("103/1", 20, 21, old.registration, 2).record;
		assert.deepEqual(current.waiting, [1, 2]);
		const located = locate("103/1", current.registration, "已复核 103/1");
		assert.equal(open("103/1", 20, 21).investigate, false);
		assert.throws(
			() => open("100/1", 10, 11, old.registration),
			/STATE_BLOCKER_REGISTRATION_CHANGED/,
		);
		assert.throws(
			() => open("100/1", 10, 11, located.registration),
			/STATE_FAILURE_ORDER_UNPROVEN/,
		);
		assert.throws(
			() => open("104/1", 21, 25, located.registration),
			/STATE_FAILURE_ORDER_UNPROVEN/,
		);
		assert.throws(
			() =>
				updateBlocker(key, {
					dir,
					now,
					status: "resolved",
					conclusion: "101 成功",
				}),
			/STATE_BLOCKER_REGISTRATION_CHANGED/,
		);
		assert.throws(
			() =>
				updateBlocker(key, {
					dir,
					now,
					status: "resolved",
					failureAttempt: "103/1",
					expectRegistration: located.registration,
					successStartedAt: stamp(15),
				}),
			/STATE_FAILURE_ORDER_UNPROVEN/,
		);
		assert.equal(
			locate("103/1", located.registration, "已复核当天候选").status,
			"located",
		);
		assert.throws(
			() => locate("103/1", located.registration, "旧结论"),
			/STATE_BLOCKER_REGISTRATION_CHANGED/,
		);
		const latest = listBlockers({ dir })[0];
		assert.equal(latest.conclusion, "已复核当天候选");
		assert.equal(
			updateBlocker(key, {
				dir,
				now,
				status: "resolved",
				expect: { registration: located.registration },
				successStartedAt: stamp(28),
			}),
			null,
		);
		const rerun = open("100/2", 30, 35, latest.registration);
		assert.equal(rerun.investigate, true);
		assert.equal(rerun.record.failureAttempt, "100/2");
		assert.equal(
			updateBlocker(key, {
				dir,
				now,
				status: "resolved",
				failureAttempt: "100/2",
				expectRegistration: rerun.record.registration,
				successStartedAt: stamp(36),
			}).status,
			"resolved",
		);
	}));

test("reading the original attempt can add timing to an existing diagnosis", () =>
	withDir((dir) => {
		const key = "deploy-production";
		const now = at("2026-12-02T00:00:30Z");
		openBlocker(key, { dir, now, agent: "releaser", issue: 1 });
		updateBlocker(key, {
			dir,
			now,
			status: "located",
			conclusion: `已修正生产 Plan 103/1 ${"a".repeat(40)}。输入已复核`,
		});
		const [legacy] = listBlockers({ dir });
		const loaded = openBlocker(key, {
			dir,
			now,
			agent: "releaser",
			failureAttempt: "103/1",
			expectRegistration: legacy.registration,
			failureWindow: "2026-12-02T00:00:10Z/2026-12-02T00:00:12Z",
		});
		assert.equal(loaded.investigate, false);
		assert.equal(loaded.record.status, "located");
		assert.equal(loaded.record.conclusion, legacy.conclusion);
		assert.deepEqual(loaded.record.waiting, [1]);
		assert.notEqual(loaded.record.registration, legacy.registration);
	}));

test("the task card lists owned Issues and the blockers they wait on", () =>
	withDir((dir) => {
		assert.equal(taskCard({ session: "s1", dir }), "");
		own(9, "s1", { dir });
		setIssue(9, { pr: "#10", next: "close #8" }, "implementer", { dir });
		openBlocker("deploy-p1", { agent: "releaser", issue: 9, dir });
		const card = taskCard({ session: "s1", dir });
		assert.match(card, /本会话 ID：s1/);
		assert.match(card, /Issue #9：pr=#10；next=close #8/);
		assert.match(card, /卡点 deploy-p1：investigating，排查者 releaser/);
	}));

const provenance = (session) =>
	`<!-- agent-provenance:start -->\nAgent: kiro\nAgent-Session-ID: ${session}\n<!-- agent-provenance:end -->`;

function fakeApi({
	conflict = false,
	behind = 0,
	issueBody = "- [x] **AC-1:** done",
} = {}) {
	return {
		git(_command, args) {
			if (args.includes("merge-tree") && conflict) throw new Error("conflict");
			if (args.includes("rev-list")) return String(behind);
			return "";
		},
		gh(args) {
			if (args.includes("--paginate")) return [[]];
			return {
				number: 12,
				created_at: "2026-12-01T00:00:00Z",
				labels: [],
				user: { type: "User", id: 1 },
				body: `${issueBody}\n${provenance("s1")}`,
			};
		},
	};
}

test("pull request creation is checked against main and the Issue Gate rules", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-pr-"));
	try {
		const file = (name, text) => {
			writeFileSync(join(dir, name), text);
			return [
				"gh",
				"pr",
				"create",
				"--label",
				"agent:kiro",
				"--body-file",
				name,
			];
		};
		const good = file("good.md", `Refs #12\n\n${provenance("s1")}`);
		assert.equal(await checkPullRequestCreate(good, dir, fakeApi()), null);
		assert.match(
			await checkPullRequestCreate(good, dir, fakeApi({ conflict: true })),
			/冲突/,
		);
		assert.match(
			await checkPullRequestCreate(good, dir, fakeApi({ behind: 25 })),
			/落后最新 main 25/,
		);
		assert.match(
			await checkPullRequestCreate(
				["gh", "pr", "create", "--fill"],
				dir,
				fakeApi(),
			),
			/--body-file/,
		);
		const none = file("none.md", `no reference\n${provenance("s1")}`);
		assert.match(
			await checkPullRequestCreate(none, dir, fakeApi()),
			/exactly one Closes/,
		);
		const other = file("other.md", `Refs #12\n${provenance("s2")}`);
		assert.match(
			await checkPullRequestCreate(other, dir, fakeApi()),
			/does not match/,
		);
		const closes = file("closes.md", `Closes #12\n${provenance("s1")}`);
		assert.equal(await checkPullRequestCreate(closes, dir, fakeApi()), null);
		const issueBody =
			"- [ ] **AC-1:** open\n- [x] **AC-2:** done\n- [ ] **AC-3:** open";
		assert.match(
			await checkPullRequestCreate(closes, dir, fakeApi({ issueBody })),
			/AC-1、AC-3 在 PR 正文验收表中不是 pass/,
		);
		const table = (rows) =>
			file(
				"table.md",
				`Closes #12\n\n| AC | Status | Evidence |\n| --- | --- | --- |\n${rows}\n${provenance("s1")}`,
			);
		assert.equal(
			await checkPullRequestCreate(
				table("| AC-1 | pass | test |\n| AC-3 | `PASS` | test |"),
				dir,
				fakeApi({ issueBody }),
			),
			null,
		);
		assert.match(
			await checkPullRequestCreate(
				table(
					"| AC-1 | pass | test |\n| AC-2 | fail | regressed |\n| AC-3 | pending | later |",
				),
				dir,
				fakeApi({ issueBody }),
			),
			/AC-2、AC-3 在 PR 正文验收表中不是 pass/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.deepEqual(
		acceptanceCriteriaNotPassed(
			"- [ ] **AC-1:** a\n- [ ] note\n  - [ ] **AC-2:** b",
			"<!-- | AC-1 | pass | -->\n```\n| AC-2 | pass |\n```",
		),
		["AC-1", "AC-2"],
	);
	assert.deepEqual(
		acceptanceCriteriaNotPassed(
			"- [ ] **AC-1:** a\n- [ ] **AC-2:** （现场）生产回读\n- [ ] **AC-3:** b（现场）\n- [ ] **AC-4:** （现场）p1\n- [ ] **AC-5: CI 单测** （现场）另做回读",
			"| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-1 | pass | test |\n| AC-2 | pending | later |\n| AC-3 | pending | later |",
		),
		["AC-3", "AC-5"],
	);
});

test("fetching main is retried before the PR check gives up", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-fetch-"));
	try {
		writeFileSync(join(dir, "pr.md"), `Refs #12\n${provenance("s1")}`);
		const argv = [
			"gh",
			"pr",
			"create",
			"--label",
			"agent:kiro",
			"--body-file",
			"pr.md",
		];
		const flaky = (failures) => {
			const api = fakeApi();
			let fetches = 0;
			const git = api.git;
			api.git = (command, args, options) => {
				if (args.includes("fetch")) {
					fetches += 1;
					if (fetches <= failures) throw new Error("SSL_ERROR_SYSCALL");
				}
				return git(command, args, options);
			};
			api.sleep = () => {};
			return api;
		};
		assert.equal(await checkPullRequestCreate(argv, dir, flaky(3)), null);
		assert.match(
			await checkPullRequestCreate(argv, dir, flaky(4)),
			/连续 4 次 fetch/,
		);
		const timeouts = [];
		const failing = (_command, _args, options) => {
			timeouts.push(options.timeout);
			throw new Error("SSL_ERROR_SYSCALL");
		};
		assert.equal(
			fetchMain(dir, failing, () => {}),
			false,
		);
		assert.deepEqual(timeouts, [15_000, 15_000, 15_000, 15_000]);
		timeouts.length = 0;
		assert.equal(
			fetchMain(dir, failing, () => {}, { attempts: 1, timeout: 12_000 }),
			false,
		);
		assert.deepEqual(timeouts, [12_000]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a person blocker must say who does what and why no Agent can", () =>
	withDir((dir) => {
		const now = at("2026-12-06T05:00:00Z");
		const open = (ask) =>
			openBlocker("human-4455", { agent: "main", issue: 4455, ask, dir, now });
		assert.throws(() => open(undefined), /STATE_ASK_INVALID/);
		assert.throws(
			() =>
				open({ who: "user", action: "确认 c7 三步批次", reason: "external" }),
			/STATE_ASK_INVALID/,
		);
		assert.throws(
			() =>
				open({ who: "Relay 网关", action: "查两段请求耗时", reason: "scope" }),
			/STATE_ASK_INVALID/,
		);
		assert.throws(
			() => open({ who: "user", action: "登录", reason: "identity" }),
			/STATE_ASK_INVALID/,
		);
		const ask = {
			who: "user",
			action: "确认 c7 三步批次：提交申请、仅 luxuhui 批准、登记唯一 Consumer",
			reason: "identity",
			...ASK_FIELDS,
		};
		const first = open(ask);
		assert.equal(first.investigate, false);
		assert.equal(first.record.status, "waiting");
		// An identity action has no answer deadline (ADR-0064).
		assert.deepEqual(first.record.ask, { ...ask, deadline: null });
		assert.equal(first.record.updatedAt, "2026-12-06T05:00:00Z");
		// Another waiter joins without replacing the task.
		const joined = openBlocker("human-4455", {
			agent: "main",
			issue: 4665,
			ask,
			dir,
			now,
		});
		assert.deepEqual(joined.record.waiting, [4455, 4665]);
		assert.equal(
			openBlocker("human-x", {
				agent: "main",
				issue: 4455,
				ask: {
					who: "Relay 网关运行方",
					action: "查 04:02Z 两段请求的上游耗时",
					reason: "external",
					...ASK_FIELDS,
				},
				dir,
				now,
			}).record.ask.who,
			"Relay 网关运行方",
		);
		// Other blockers need no task.
		assert.equal(
			openBlocker("pr-1", { agent: "reviewer", dir, now }).investigate,
			true,
		);
	}));

test("notify keeps one current notice per sender and Issue, and wakes a stopped session once", () =>
	withDir((dir) => {
		// The test may itself run inside a Codex session; start without one.
		const outer = process.env.CODEX_THREAD_ID;
		delete process.env.CODEX_THREAD_ID;
		try {
			notifyCases(dir);
		} finally {
			if (outer !== undefined) process.env.CODEX_THREAD_ID = outer;
		}
	}));

function notifyCases(dir) {
	{
		const target = "11111111-1111-4111-8111-111111111111";
		const from = "22222222-2222-4222-8222-222222222222";
		const other = "33333333-3333-4333-8333-333333333333";
		const archived = "44444444-4444-4444-8444-444444444444";
		writeFileSync(
			join(dir, "owners.json"),
			JSON.stringify({
				4666: { session: target },
				5: { session: from },
				6: { session: "sess_kiro" },
				8: { session: archived },
				11: { session: target },
				12: { session: target },
			}),
		);
		const base = Date.parse("2026-12-07T02:04:00Z");
		const at = (minutes) => new Date(base + minutes * 60_000);
		const sent = [];
		// The wake-ups waiting in the target's Codex queue: one leaves it when
		// it starts a turn.
		let waiting = 0;
		const send = (session, message) => {
			sent.push([session, message]);
			waiting += 1;
			return true;
		};
		// The latest wake-up starts a turn, and that turn's hook runs.
		const started = () => {
			waiting = 0;
			return consumeWake(target, sent.at(-1)[1], { dir });
		};
		const status = (id) => (id === archived ? "gone" : "active");
		const notify = (issue, text, options = {}) =>
			notifyOwner(issue, text, {
				from,
				dir,
				send,
				queued: () => waiting > 0,
				startedSince: () => false,
				status,
				inTurn: () => false,
				...options,
			});
		const texts = (items) => items.map((item) => item.text.split("] ")[1]);

		// 2026-12-07: one session sent 23 status updates about #4666 to an
		// owner that was not running. Only the latest is kept, and the owner is
		// woken once, with a message that carries no stale content.
		for (let n = 1; n <= 23; n += 1)
			assert.deepEqual(
				notify(4666, `状态 ${n}`, { now: at(n) }).session,
				target,
			);
		assert.equal(sent.length, 1);
		assert.equal(sent[0][0], target);
		assert.doesNotMatch(sent[0][1], /状态/);
		assert.ok(sent[0][1].startsWith(NOTICE_WAKE_PREFIX), sent[0][1]);
		assert.match(sent[0][1], /入队时有 1 条未读通知/);
		assert.deepEqual(texts(peekNotices(target, { dir, now: at(24) })), [
			"状态 23",
		]);
		assert.match(
			peekNotices(target, { dir, now: at(24) })[0].text,
			/^\[来自会话 2{8}-.*，关于 #4666\] 状态 23$/,
		);

		// Another sender, or the same sender on another topic, is kept apart.
		notify(4666, "评审 PASS", { from: other, now: at(25) });
		notify(4666, "部署链已修好", { key: "deploy", now: at(26) });
		notify(4666, "部署链已修好，回执已核对", { key: "deploy", now: at(27) });
		assert.deepEqual(texts(peekNotices(target, { dir, now: at(28) })), [
			"状态 23",
			"评审 PASS",
			"部署链已修好，回执已核对",
		]);
		assert.equal(sent.length, 1);

		// The owner's hook takes the notices once, but the wake-up is still in
		// the Codex queue: a later notice queues no second one until that
		// wake-up starts a turn.
		assert.equal(takeNotices(target, { dir, now: at(30) }).length, 3);
		assert.deepEqual(takeNotices(target, { dir, now: at(30) }), []);
		notify(4666, "状态 24", { now: at(31) });
		assert.equal(sent.length, 1);
		assert.equal(started(), true);
		notify(4666, "状态 25", { now: at(32) });
		assert.equal(sent.length, 2);
		assert.match(sent[1][1], /入队时有 1 条未读通知/);

		// A notice past its time to live is dropped.
		notify(4666, "一小时内有效", { from: other, ttl: 1, now: at(33) });
		assert.deepEqual(texts(takeNotices(target, { dir, now: at(94) })), [
			"状态 25",
		]);

		// A queued wake-up stays marked while it waits in the queue, however
		// long that takes, so the thread never holds two.
		notify(4666, "状态 26", { now: at(32 + 121) });
		notify(4666, "状态 27", { now: at(32 + 60 * 48) });
		assert.equal(sent.length, 2);
		started();
		// A "sending" marker left by a process that died before its wake-up
		// reached the queue counts as lost after five minutes.
		writeFileSync(
			join(dir, "notice-wakes", `${target}.json`),
			JSON.stringify({
				token: "dead",
				state: "sending",
				at: at(300).toISOString(),
			}),
		);
		notify(4666, "状态 28", { now: at(303) });
		assert.equal(sent.length, 2);
		notify(4666, "状态 29", { now: at(306) });
		assert.equal(sent.length, 3);
		started();

		// A session running a turn gets no wake-up: its Stop hook injects the
		// notice.
		const running = notify(4666, "运行中", {
			now: at(160),
			inTurn: () => true,
		});
		assert.equal(running.woke, false);
		assert.match(running.reason, /正在跑回合/);
		assert.equal(sent.length, 3);

		// An archived owner, or one that is not a Codex session, keeps the
		// notice without anything queued into a thread that will not run.
		const kept = notify(8, "给已归档会话", {
			send: () => assert.fail("archived"),
		});
		assert.equal(kept.woke, false);
		assert.match(kept.reason, /已归档或找不到/);
		assert.equal(peekNotices(archived, { dir }).length, 1);
		assert.equal(
			notify(6, "给 Kiro", { send: () => assert.fail("not Codex") }).woke,
			false,
		);

		// A wake that fails is kept unconfirmed, and the next notice queues
		// one when the wake-up is not in the queue and no turn started since.
		const failed = notify(4666, "第一次", {
			now: at(200),
			send: () => "codex queue 退出码 1",
		});
		assert.equal(failed.woke, false);
		assert.equal(failed.reason, "codex queue 退出码 1");
		notify(4666, "第二次", { now: at(201) });
		assert.equal(sent.length, 4);
		started();

		// A send that fails after its wake-up was consumed and a newer one was
		// queued leaves the newer marker alone, so the next notice queues none.
		const late = notify(4666, "慢的一次", {
			now: at(210),
			send: (session, message) => {
				send(session, message);
				started();
				notify(4666, "插队的一次", { from: other, now: at(211) });
				return "codex queue 退出码 1";
			},
		});
		assert.equal(late.woke, false);
		assert.equal(sent.length, 6);
		assert.equal(notify(4666, "之后的一次", { now: at(212) }).woke, false);
		assert.equal(sent.length, 6);
		started();

		// A notice while another send is in flight does not send a second one.
		const nested = [];
		notify(4666, "外层", {
			now: at(220),
			send: (session, message) => {
				nested.push(notify(4666, "内层", { from: other, now: at(220) }));
				return send(session, message);
			},
		});
		assert.match(nested[0].reason, /正在排唤醒/);
		assert.equal(sent.length, 7);
		started();

		// Sender IDs may contain ":", so (sender, Issue, topic) combinations
		// that would join to the same text keep separate notices.
		notify(12, "甲", { from: "x:11", now: at(230) });
		notify(11, "乙", { from: "x", key: "12", now: at(230) });
		const both = texts(peekNotices(target, { dir, now: at(231) }));
		assert.ok(both.includes("甲") && both.includes("乙"), both.join("、"));
		started();

		// Wake-up markers share no path with any session's notices.
		const lookalike = `${target}.wake`;
		addNotice(
			lookalike,
			{ key: "k", state: "s", text: "给另一个会话" },
			{ dir, now: at(240) },
		);
		assert.equal(notify(4666, "再一次", { now: at(240) }).woke, true);
		assert.equal(peekNotices(lookalike, { dir, now: at(241) }).length, 1);
		started();
		assert.equal(peekNotices(lookalike, { dir, now: at(241) }).length, 1);

		assert.throws(() => notify(5, "自己"), /STATE_NOTIFY_SELF/);
		assert.throws(() => notify(7, "无人"), /STATE_OWNER_MISSING/);
		assert.throws(() => notify(4666, " "), /STATE_NOTIFY_EMPTY/);
		// A topic is stored and printed, so it is checked like the text, and
		// a rejected one is not echoed back.
		const credential = `ghp_${"a".repeat(36)}`;
		for (const [topic, code] of [
			[credential, /STATE_SECRET_REJECTED/],
			["带 空格", /STATE_NOTIFY_KEY_INVALID/],
		])
			assert.throws(
				() => notify(4666, "x", { key: topic }),
				(error) => code.test(error.message) && !error.message.includes(topic),
			);
		assert.throws(
			() => notify(4666, "x", { ttl: 0 }),
			/STATE_NOTIFY_TTL_INVALID/,
		);
		assert.throws(
			() => notify(4666, "x", { ttl: 24 * 8 }),
			/STATE_NOTIFY_TTL_INVALID/,
		);

		// The sender is the calling Codex session.
		const previous = process.env.CODEX_THREAD_ID;
		process.env.CODEX_THREAD_ID = from;
		try {
			assert.equal(
				notifyOwner(4666, "默认发送方", {
					dir,
					send,
					queued: () => waiting > 0,
					startedSince: () => false,
					status,
					inTurn: () => false,
				}).session,
				target,
			);
			assert.match(
				peekNotices(target, { dir }).at(-1).text,
				/^\[来自会话 2{8}-/,
			);
			assert.throws(
				() => notifyOwner(4666, "冒充", { from: target, dir, send, status }),
				/STATE_NOTIFY_FROM_MISMATCH/,
			);
		} finally {
			if (previous === undefined) delete process.env.CODEX_THREAD_ID;
			else process.env.CODEX_THREAD_ID = previous;
		}
		assert.throws(
			() => notifyOwner(4666, "x", { from: "bad id!", dir, send, status }),
			/STATE_NOTIFY_FROM_INVALID/,
		);
	}
}

test("state.mjs notify and inbox work from the command line", () =>
	withDir((dir) => {
		const target = "11111111-1111-4111-8111-111111111111";
		const from = "sess_kiro-notify";
		const state = join(dir, "state");
		const home = join(dir, "codex");
		const day = join(home, "sessions", "2026", "12", "07");
		mkdirSync(state);
		mkdirSync(day, { recursive: true });
		writeFileSync(join(day, `rollout-2026-12-07T08-00-00-${target}.jsonl`), "");
		writeFileSync(
			join(state, "owners.json"),
			JSON.stringify({ 4666: { session: target } }),
		);
		const log = join(dir, "queued.txt");
		const bin = join(dir, "fake-codex");
		writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$6" >> '${log}'\nexit 0\n`);
		chmodSync(bin, 0o755);
		const cli = (...args) => cliAs(undefined, ...args);
		const cliAs = (session, ...args) => {
			const env = {
				...process.env,
				DEV_AGENTS_STATE_DIR: state,
				CODEX_HOME: home,
				CODEX_BIN: bin,
			};
			delete env.CODEX_THREAD_ID;
			if (session) env.CODEX_THREAD_ID = session;
			return execFileSync(
				process.execPath,
				["scripts/dev-agents/state.mjs", ...args],
				{ encoding: "utf8", env },
			).trim();
		};
		// The 2026-12-07 replay through the command: 23 status updates from one
		// sender about #4666 leave the latest, and queue one wake-up.
		for (let n = 1; n <= 23; n += 1)
			cli("notify", "4666", `状态 ${n}`, "--from", from);
		cli("notify", "4666", "p1 空闲", "--from", from, "--key", "preview");
		const inbox = JSON.parse(cli("inbox", "--session", target));
		assert.deepEqual(
			inbox.map((item) => item.text.split("] ")[1]),
			["状态 23", "p1 空闲"],
		);
		const queued = readFileSync(log, "utf8").trim().split("\n");
		assert.equal(queued.length, 1);
		assert.match(queued[0], /入队时有 1 条未读通知/);
		// Reading the inbox does not consume it, and inside a Codex session it
		// defaults to that session.
		assert.equal(JSON.parse(cliAs(target, "inbox")).length, 2);
		assert.throws(() => cli("inbox"), /STATE_SESSION_REQUIRED/);
	}));

test("a session is in a turn when its rollout's last turn event is a start", () =>
	withDir((dir) => {
		const path = join(dir, "rollout.jsonl");
		const event = (type) =>
			JSON.stringify({ type: "event_msg", payload: { type } });
		const write = (...lines) => writeFileSync(path, `${lines.join("\n")}\n`);
		write(
			event("task_started"),
			event("task_complete"),
			event("task_started"),
			JSON.stringify({ type: "response_item", payload: { type: "message" } }),
		);
		assert.equal(sessionInTurn(path), true);
		write(event("task_started"), event("task_complete"));
		assert.equal(sessionInTurn(path), false);
		write(event("task_started"), event("turn_aborted"));
		assert.equal(sessionInTurn(path), false);
		write("");
		assert.equal(sessionInTurn(path), false);
		assert.equal(sessionInTurn(undefined), false);
		// A long turn: its start lies more than 1 MiB before the end.
		const filler = JSON.stringify({
			type: "response_item",
			payload: { type: "message", text: "x".repeat(1000) },
		});
		write(
			event("task_complete"),
			event("task_started"),
			...Array.from({ length: 2000 }, () => filler),
		);
		assert.equal(sessionInTurn(path), true);
		// More than 64 MiB without a turn event is taken as still running; a
		// shorter file without one has never run a turn.
		const noEvents = () => filler;
		assert.equal(
			sessionInTurn(path, noEvents, () => 200 * 1024 * 1024),
			true,
		);
		assert.equal(
			sessionInTurn(path, noEvents, () => 1024),
			false,
		);
	}));

// The wake-up tests run outside any Codex session and away from the real
// Codex queue.
async function isolated(action) {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-state-"));
	const names = [
		"CODEX_THREAD_ID",
		"CODEX_BIN",
		"CODEX_HOME",
		"CODEX_OPEN_BIN",
	];
	const saved = names.map((name) => process.env[name]);
	delete process.env.CODEX_THREAD_ID;
	process.env.CODEX_BIN = join(dir, "no-codex");
	process.env.CODEX_HOME = join(dir, "no-codex-home");
	process.env.CODEX_OPEN_BIN = join(dir, "no-open");
	try {
		return await action(dir);
	} finally {
		names.forEach((name, index) => {
			if (saved[index] === undefined) delete process.env[name];
			else process.env[name] = saved[index];
		});
		rmSync(dir, { recursive: true, force: true });
	}
}

const TARGET = "11111111-1111-4111-8111-111111111111";
const minutes = (count) =>
	new Date(Date.parse("2026-12-07T02:04:00Z") + count * 60_000);
const tokenOf = (wake) =>
	/^\[agent-infra\] 通知唤醒 ([0-9a-f-]{36})：/.exec(wake)?.[1];

// thread() stands in for TARGET's Codex thread, which owns #4666: `queue`
// holds the wake-ups still waiting in it, and `turns` the times its rollout
// records a turn starting; a prompt's turn is recorded before its hook runs.
// Notices and hooks read one test clock, set with `at(<minutes>)`.
function thread(dir) {
	writeFileSync(
		join(dir, "owners.json"),
		JSON.stringify({ 4666: { session: TARGET } }),
	);
	const queue = [];
	const turns = [];
	let now = minutes(0);
	const queued = () => queue.length > 0;
	return {
		queue,
		turns,
		at: (count) => {
			now = minutes(count);
		},
		notify: (text, options = {}) =>
			notifyOwner(4666, text, {
				from: "sess_kiro-notify",
				dir,
				now,
				send: (_session, message) => queue.push(message) > 0,
				queued,
				startedSince: (_session, since) =>
					turns.some((time) => time > Date.parse(since)),
				status: () => "idle",
				inTurn: () => false,
				...options,
			}),
		hook: (payload) => {
			if (payload.hook_event_name === "UserPromptSubmit")
				turns.push(now.getTime());
			return handle(
				{ session_id: TARGET, cwd: process.cwd(), ...payload },
				{ dir, rules: () => "", now, queued },
			);
		},
	};
}

const ORCA_CHAT = "22222222-2222-4222-8222-222222222222";
const ORCA_RUNTIME = "33333333-3333-4333-8333-333333333333";
const ORCA_REQUEST = "44444444-4444-4444-8444-444444444444";

function localOrca(dir, { mode = "accepted", timeout = 30_000 } = {}) {
	const database = join(dir, "orca.db");
	const rollout = join(dir, "thread.jsonl");
	const bin = join(dir, "orca");
	const calls = join(dir, "orca-calls.jsonl");
	const db = new DatabaseSync(database);
	db.exec(`
		CREATE TABLE agent_session_records (
			session_id TEXT PRIMARY KEY,
			record_json TEXT NOT NULL,
			adopted_native_id TEXT GENERATED ALWAYS AS
				(json_extract(record_json, '$.providerHandleChain[#-1].handle.threadId'))
		)
	`);
	db.close();
	const bind = (threadId = TARGET, chatId = ORCA_CHAT, record = {}) => {
		const db = new DatabaseSync(database);
		try {
			db.prepare(
				"INSERT OR REPLACE INTO agent_session_records VALUES (?, ?)",
			).run(
				chatId,
				JSON.stringify({
					provider: "codex",
					location: { workspaceId: "workspace" },
					providerHandleChain: [{ handle: { threadId } }],
					...record,
				}),
			);
		} finally {
			db.close();
		}
	};
	bind();
	const writeMeta = (source = "vscode", originator = "orca_desktop") =>
		writeFileSync(
			rollout,
			JSON.stringify({
				type: "session_meta",
				payload: { id: TARGET, originator, source },
			}) + "\n",
		);
	writeMeta();
	writeFileSync(
		bin,
		`#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const [group, method, address] = args;
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (group !== "agent" || args.at(-3) !== "--environment" ||
	args.at(-2) !== "local" || args.at(-1) !== "--json") process.exit(2);
const chat = "${ORCA_CHAT}";
const mode = ${JSON.stringify(mode)};
const runtime = { runtimeId: "${ORCA_RUNTIME}" };
const place = {
	orcaSessionId: chat, kind: "chat", agent: "codex", hostId: "local",
	state: "done", paneKey: "structured-agent-session-" + chat + ":pane"
};
if (method === "show" && address === "${TARGET}") {
	let code = mode === "bad-code" ? "agent_unknown" : "agent_provider_id";
	let message = address + " is the agent's own conversation id, not its Orca session ID. Address it as orca_session_id:" + chat + ".";
	if (mode === "arbitrary-message") message = "Use orca_session_id:" + chat + ".";
	console.log(JSON.stringify({ ok: false, error: { code, message, data: { effectsApplied: false } }, _meta: runtime }));
	process.exit(1);
}
if (address !== "orca_session_id:" + chat) process.exit(3);
if (method === "show") {
	if (mode === "remote") place.hostId = "remote";
	if (mode === "non-codex") place.agent = "claude";
	if (mode === "working") place.state = "working";
	const places = mode === "duplicate" ? [place, place] : mode === "closed" ? [] : [place];
	console.log(JSON.stringify({ ok: true, result: { orcaSessionId: chat, kind: "chat", places }, _meta: runtime }));
} else if (method === "send") {
	if (mode === "rebind-during-send") {
		const { DatabaseSync } = require("node:sqlite");
		const db = new DatabaseSync(${JSON.stringify(database)});
		db.prepare("UPDATE agent_session_records SET record_json = json_set(record_json, '$.providerHandleChain[0].handle.threadId', ?)").run("${ORCA_REQUEST}");
		db.close();
	}
	if (mode === "interrupted") { process.kill(process.ppid, "SIGKILL"); process.exit(1); }
	if (mode === "refused") {
		console.log(JSON.stringify({ ok: false, error: { code: "agent_unavailable", data: { effectsApplied: false } }, _meta: runtime }));
		process.exit(1);
	}
	if (mode === "unknown") {
		console.log(JSON.stringify({ ok: false, error: { code: "operation_unknown", message: "private output", data: { requestId: "${ORCA_REQUEST}" } }, _meta: runtime }));
		process.exit(1);
	}
	const receipt = {
		v: 1, kind: "chat", orcaSessionId: mode === "wrong-receipt" ? "${ORCA_RUNTIME}" : chat,
		requestId: "${ORCA_REQUEST}", delivery: "admitted_submitted",
		chat: { sessionId: chat, operationId: "op", fingerprint: "fingerprint", epoch: "epoch", fence: 1 }
	};
	console.log(JSON.stringify({ ok: true, result: { status: "accepted", receipt }, _meta: runtime }));
}
`,
		{ mode: 0o755 },
	);
	const spawn = (command, args, options) => {
		assert.equal(options.timeout, timeout);
		if (
			(mode === "timeout" && args[1] === "send") ||
			(mode === "show-timeout" && args[1] === "show")
		) {
			appendFileSync(calls, `${JSON.stringify(args)}\n`);
			return { error: { code: "ETIMEDOUT" }, signal: options.killSignal };
		}
		return spawnSync(command, args, options);
	};
	return {
		options: { bin, database, timeout },
		orca: orcaWake({ bin, database, timeout, spawn }),
		rollout: () => rollout,
		writeMeta,
		bind,
		reads: () =>
			existsSync(calls)
				? readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse)
				: [],
	};
}

test("a stopped Orca owner gets one prompt and its hook takes the latest notice", () =>
	isolated(async (dir) => {
		const { notify, hook, queue, at } = thread(dir);
		const orca = localOrca(dir);
		const first = notify("private notice v1", orca);
		assert.equal(first.woke, true);
		assert.equal(first.transport, "orca");
		assert.equal(first.requestId, ORCA_REQUEST);
		at(1);
		assert.equal(notify("private notice v2", orca).woke, false);
		assert.deepEqual(queue, []);
		const [provider, chat, send] = orca.reads();
		assert.equal(orca.reads().length, 3);
		assert.deepEqual(provider, [
			"agent",
			"show",
			TARGET,
			"--environment",
			"local",
			"--json",
		]);
		assert.equal(chat[2], `orca_session_id:${ORCA_CHAT}`);
		assert.equal(send[1], "send");
		assert.equal(send[2], chat[2]);
		assert.ok(tokenOf(send[3]));
		assert.doesNotMatch(send[3], /private notice/);
		const injected = await hook({
			hook_event_name: "UserPromptSubmit",
			prompt: send[3],
		});
		assert.match(JSON.stringify(injected), /private notice v2/);
		assert.doesNotMatch(JSON.stringify(injected), /private notice v1/);
		at(2);
		assert.equal(notify("third notice", orca).woke, true);
	}));

test("unconfirmed Orca targets retain the normal Codex path", async (t) => {
	for (const [mode, setup] of [
		["bad-code"],
		["show-timeout"],
		["arbitrary-message"],
		["closed"],
		["duplicate"],
		["remote"],
		["non-codex"],
		["rebound", (orca) => orca.bind(ORCA_REQUEST)],
		["duplicate binding", (orca) => orca.bind(TARGET, ORCA_REQUEST)],
		["subagent", (orca) => orca.writeMeta({ subagent: { thread_spawn: {} } })],
		["other client", (orca) => orca.writeMeta("vscode", "Codex Desktop")],
	]) {
		await t.test(mode, () =>
			isolated((dir) => {
				const orca = localOrca(dir, { mode });
				setup?.(orca);
				const { notify, queue } = thread(dir);
				assert.deepEqual(notify("notification", orca), {
					delivered: "notice",
					session: TARGET,
					woke: true,
				});
				assert.equal(queue.length, 1);
				assert.equal(
					orca.reads().some((call) => call[1] === "send"),
					false,
				);
				if (mode === "subagent" || mode === "other client")
					assert.deepEqual(orca.reads(), []);
			}),
		);
	}
});

test("a working Orca chat and ineligible Codex threads get no wake-up", () =>
	isolated((dir) => {
		const orca = localOrca(dir, { mode: "working" });
		const { notify, queue } = thread(dir);
		for (const options of [
			{ inTurn: () => true },
			{ status: () => "gone" },
			{ status: () => "blocked" },
		]) {
			assert.equal(notify("notification", { ...orca, ...options }).woke, false);
		}
		assert.deepEqual(orca.reads(), []);
		assert.equal(notify("working", orca).woke, false);
		assert.equal(orca.reads().length, 2);
		assert.deepEqual(queue, []);
	}));

test("a change after the Orca probe prevents its send and preserves Codex fallback", () =>
	isolated((dir) => {
		const local = localOrca(dir);
		const { notify, queue } = thread(dir);
		const orca = {
			...local.orca,
			locate: (session) => {
				const candidate = local.orca.locate(session);
				assert.ok(candidate?.chatId);
				local.bind(ORCA_REQUEST);
				return candidate;
			},
		};
		assert.equal(notify("notification", { ...local, orca }).woke, true);
		assert.equal(local.reads().length, 2);
		assert.equal(queue.length, 1);
	}));

test("a rebind after writing the Orca marker falls back before launching its CLI", () =>
	isolated((dir) => {
		const local = localOrca(dir);
		const { notify, queue } = thread(dir);
		const marker = join(dir, "notice-wakes", `${TARGET}.json`);
		const record = () => JSON.parse(readFileSync(marker, "utf8"));
		const orca = {
			...local.orca,
			send: (target, prompt) => {
				assert.equal(record().transport, "orca");
				assert.equal(record().state, "sending");
				local.bind(ORCA_REQUEST);
				return local.orca.send(target, prompt);
			},
		};
		const result = notify("notification", {
			...local,
			orca,
			send: (_session, prompt) => {
				assert.equal(record().transport, undefined);
				assert.equal(record().chatId, undefined);
				assert.equal(record().state, "sending");
				queue.push(prompt);
				return true;
			},
		});
		assert.deepEqual(result, {
			delivered: "notice",
			session: TARGET,
			woke: true,
		});
		assert.deepEqual(
			local.reads().map((call) => call[1]),
			["show", "show"],
		);
		assert.equal(queue.length, 1);
		assert.equal(record().state, "queued");
		assert.equal(record().token, tokenOf(queue[0]));
	}));

test("Orca working may lag the last Stop, but a newer running turn gets no wake", () =>
	isolated(async (dir) => {
		const { notify, hook, at, queue } = thread(dir);
		const orca = localOrca(dir, { mode: "working" });
		assert.equal(
			await hook({ hook_event_name: "Stop", stop_hook_active: true }),
			null,
		);
		at(1);
		const running = { ...orca, inTurn: () => true };
		assert.equal(
			notify("new turn", { ...running, startedSince: () => true }).woke,
			false,
		);
		assert.equal(
			orca.reads().some((call) => call[1] === "send"),
			false,
		);
		assert.equal(
			notify("last Stop", { ...running, startedSince: () => false }).woke,
			true,
		);
		assert.equal(orca.reads().filter((call) => call[1] === "send").length, 1);
		assert.deepEqual(queue, []);
	}));

test("a valid Orca receipt after a rebind remains unconfirmed and is never replayed", () =>
	isolated((dir) => {
		const { notify, at, queue } = thread(dir);
		const orca = localOrca(dir, { mode: "rebind-during-send" });
		const result = notify("original thread notification", orca);
		assert.equal(result.woke, false);
		assert.equal(result.requestId, ORCA_REQUEST);
		const marker = join(dir, "notice-wakes", `${TARGET}.json`);
		assert.equal(JSON.parse(readFileSync(marker, "utf8")).state, "unconfirmed");
		at(10);
		assert.equal(notify("latest notice", orca).woke, false);
		assert.equal(orca.reads().filter((call) => call[1] === "send").length, 1);
		assert.deepEqual(queue, []);
	}));

test("another thread blocks a known Orca wake before taking any notices", () =>
	isolated(async (dir) => {
		const { notify, hook } = thread(dir);
		const orca = localOrca(dir, { mode: "rebind-during-send" });
		assert.equal(notify("notice for original thread", orca).woke, false);
		const wake = orca.reads()[2][3];
		addNotice(
			ORCA_REQUEST,
			{ key: "replacement", state: "new", text: "replacement thread notice" },
			{ dir },
		);
		const otherPrompt = (prompt, cwd = process.cwd()) =>
			handle(
				{
					session_id: ORCA_REQUEST,
					cwd,
					hook_event_name: "UserPromptSubmit",
					prompt,
				},
				{ dir, rules: () => "" },
			);
		assert.equal((await otherPrompt(wake))?.decision, "block");
		assert.equal(await otherPrompt(wake, dir), null);
		own(777, ORCA_REQUEST, { dir });
		assert.equal(
			(await otherPrompt(wake, join(dir, "deleted")))?.decision,
			"block",
		);
		assert.equal(peekNotices(ORCA_REQUEST, { dir }).length, 1);
		assert.equal(peekNotices(TARGET, { dir, now: minutes(0) }).length, 1);
		const legacy = wake.replace(tokenOf(wake), ORCA_RUNTIME);
		assert.match(
			JSON.stringify(await otherPrompt(legacy)),
			/replacement thread notice/,
		);
		assert.match(
			JSON.stringify(
				await hook({ hook_event_name: "UserPromptSubmit", prompt: wake }),
			),
			/notice for original thread/,
		);
		assert.equal(
			existsSync(join(dir, "notice-wakes", `${TARGET}.json`)),
			false,
		);
	}));

test("a concurrent notice and an early hook do not duplicate or restore an Orca wake", () =>
	isolated((dir) => {
		const local = localOrca(dir);
		const { notify, queue } = thread(dir);
		const marker = join(dir, "notice-wakes", `${TARGET}.json`);
		const orca = {
			...local.orca,
			send: (target, prompt) => {
				assert.equal(notify("concurrent", local).woke, false);
				const result = local.orca.send(target, prompt);
				assert.equal(consumeWake(TARGET, prompt, { dir }), true);
				return result;
			},
		};
		assert.equal(notify("initial", { ...local, orca }).woke, true);
		assert.equal(existsSync(marker), false);
		assert.equal(local.reads().length, 3);
		assert.deepEqual(queue, []);
	}));

test("Orca outcomes survive expiry and only the matching hook releases the wake-up", async (t) => {
	for (const [mode, state] of [
		["refused", "refused"],
		["wrong-receipt", "unconfirmed"],
		["unknown", "unconfirmed"],
		["timeout", "unconfirmed"],
	]) {
		await t.test(mode, () =>
			isolated(async (dir) => {
				const orca = localOrca(dir, { mode });
				const { notify, queue, at, hook } = thread(dir);
				const result = notify("expires", { ...orca, ttl: 1 });
				assert.equal(result.woke, false);
				assert.equal(result.failed, true);
				const marker = join(dir, "notice-wakes", `${TARGET}.json`);
				const record = JSON.parse(readFileSync(marker, "utf8"));
				assert.equal(record.state, state);
				assert.equal(record.transport, "orca");
				assert.equal(record.chatId, ORCA_CHAT);
				assert.equal(
					record.requestId,
					mode === "unknown" ? ORCA_REQUEST : undefined,
				);
				assert.doesNotMatch(
					JSON.stringify({ result, record }),
					/private output/,
				);
				const wake = orca.reads()[2][3];
				at(61);
				assert.deepEqual(peekNotices(TARGET, { dir, now: minutes(61) }), []);
				assert.equal(notify("new", orca).woke, false);
				await hook({
					hook_event_name: "UserPromptSubmit",
					prompt: "ordinary prompt",
				});
				await hook({
					hook_event_name: "UserPromptSubmit",
					prompt: wake.replace(tokenOf(wake), ORCA_REQUEST),
				});
				assert.equal(notify("still waiting", orca).woke, false);
				assert.equal(orca.reads().length, 3);
				assert.deepEqual(queue, []);
				await hook({ hook_event_name: "UserPromptSubmit", prompt: wake });
				assert.equal(existsSync(marker), false);
			}),
		);
	}
});

test("an interrupted Orca sender keeps its attempt reserved after its sending window", () =>
	isolated((dir) => {
		const orca = localOrca(dir, { mode: "interrupted" });
		const { notify, queue, at } = thread(dir);
		const { bin, database, timeout } = orca.options;
		const fixture = fileURLToPath(
			new URL("./fixtures/dev-agents-interrupted-orca.mjs", import.meta.url),
		);
		assert.throws(
			() =>
				execFileSync(
					process.execPath,
					[
						fixture,
						bin,
						database,
						orca.rollout(),
						dir,
						minutes(0).toISOString(),
						String(timeout),
					],
					{ stdio: "ignore" },
				),
			{ signal: "SIGKILL" },
		);
		const marker = join(dir, "notice-wakes", `${TARGET}.json`);
		assert.equal(JSON.parse(readFileSync(marker, "utf8")).transport, "orca");
		at(10);
		assert.equal(notify("another", orca).woke, false);
		assert.equal(orca.reads().length, 3);
		assert.deepEqual(queue, []);
	}));

// #5454: a session whose working directory was deleted (its worktree cleaned
// up) while it owns Issues is handled from the hook's own checkout.
test("a session whose working directory is gone but owns Issues keeps its lease, wake-up mark and notices", () =>
	isolated(async (dir) => {
		const gone = mkdtempSync(join(tmpdir(), "dev-agents-gone-"));
		rmSync(gone, { recursive: true, force: true });
		const { queue, notify, hook } = thread(dir);
		const lease = (session) => join(dir, "leases", `${session}.json`);
		assert.equal(notify("状态 1").woke, true);
		// The turn the wake-up starts runs in the missing directory: the hook
		// renews the lease, injects the notice and clears the wake-up mark, so
		// the next notice wakes the session again.
		const turn = await hook({
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
			cwd: gone,
		});
		assert.match(turn.hookSpecificOutput.additionalContext, /状态 1/);
		assert.deepEqual(JSON.parse(readFileSync(lease(TARGET), "utf8")), {
			renewedAt: "2026-12-07T02:04:00Z",
		});
		assert.equal(notify("状态 2").woke, true);
		// Its Stop injects a notice that arrived during the turn.
		const stop = await hook({
			hook_event_name: "Stop",
			stop_hook_active: false,
			cwd: gone,
		});
		assert.equal(stop?.decision, "block");
		assert.match(stop.reason, /状态 2/);
		// A session that owns no Issue is still ignored there.
		const other = "22222222-2222-4222-8222-222222222222";
		assert.equal(
			await handle(
				{
					session_id: other,
					cwd: gone,
					hook_event_name: "UserPromptSubmit",
					prompt: "继续",
				},
				{ dir, rules: () => "", now: minutes(1), queued: () => false },
			),
			null,
		);
		assert.equal(existsSync(lease(other)), false);
	}));

test("the wake-up starting a turn lets the next notice wake the session again", () =>
	isolated(async (dir) => {
		const { queue, notify, hook } = thread(dir);
		notify("状态 1");
		// A prompt the user types, or the Stop hook, leaves the queued
		// wake-up in place.
		await hook({ hook_event_name: "UserPromptSubmit", prompt: "继续" });
		await hook({ hook_event_name: "Stop", stop_hook_active: false });
		assert.equal(notify("状态 2").woke, false);
		assert.equal(queue.length, 1);
		const turn = await hook({
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
		});
		assert.match(turn.hookSpecificOutput.additionalContext, /状态 2/);
		assert.equal(notify("状态 3").woke, true);
		assert.equal(queue.length, 1);
	}));

test("a real wake offers one continuation for work its owner has not recorded", () =>
	isolated(async (dir) => {
		const { queue, notify, hook } = thread(dir);
		const turn = { turn_id: "wake-turn" };
		notify("待处理事件");
		await hook({
			...turn,
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
		});

		const stop = await hook({ ...turn, hook_event_name: "Stop" });
		assert.equal(stop?.decision, "block");
		assert.match(stop.reason, /本轮还没有处理记录.*#4666/);
		assert.doesNotMatch(stop.reason, /待处理事件/);
		assert.equal(await hook({ ...turn, hook_event_name: "Stop" }), null);
		assert.equal(
			await hook({ ...turn, hook_event_name: "Stop", stop_hook_active: true }),
			null,
		);
	}));

test("a notification and task card distinguish current ownership from the issue that triggered the wake", () =>
	isolated(async (dir) => {
		const session = thread(dir);
		const { queue, hook } = session;
		own(4667, TARGET, { dir });
		own(4668, TARGET, { dir });
		own(4669, ORCA_CHAT, { dir });
		setIssue(4667, { waiting: "CI" }, "main", { dir, now: minutes(0) });
		session.notify("原事项在等 CI");
		addNotice(
			TARGET,
			{
				key: "event-for-another-owner",
				state: "resolved",
				issues: [4668, 4669],
				text: "同时收到另一事项的更新",
			},
			{ dir, now: minutes(0) },
		);
		own(4668, ORCA_CHAT, { dir, force: true, now: minutes(0) });
		const turn = { turn_id: "partial-wait" };
		const entry = await hook({
			...turn,
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
		});
		const context = entry.hookSpecificOutput.additionalContext;
		assert.match(context, /本会话通知触发项 #4666/);
		assert.match(context, /同一负责人其他待核对项 #4667/);
		assert.match(context, /按当前授权范围回读 GitHub/);
		assert.doesNotMatch(context, /#466[89]/);

		const resumed = await hook({
			hook_event_name: "SessionStart",
			source: "compact",
		});
		assert.match(
			resumed.hookSpecificOutput.additionalContext,
			/待核对项 #4666、#4667/,
		);
		assert.match(
			resumed.hookSpecificOutput.additionalContext,
			/Issue #4667：waiting=CI/,
		);
		assert.match(
			resumed.hookSpecificOutput.additionalContext,
			/同时继续独立事项/,
		);
		assert.doesNotMatch(
			resumed.hookSpecificOutput.additionalContext,
			/#466[89]/,
		);
		assert.match(
			(await hook({ ...turn, hook_event_name: "Stop" })).reason,
			/核对 #4666/,
		);
	}));

test("the first Stop checks only live, unhandled notices in its own wake turn", () =>
	isolated(async (dir) => {
		const { queue, notify, hook, at } = thread(dir);
		const issues = [4667, 4668, 4669, 4670, 4671, 4672, 4673];
		for (const issue of issues) own(issue, TARGET, { dir });
		const wait = (issue) =>
			openBlocker(`wait-${issue}`, {
				issue,
				agent: "main",
				wait: "pr:5772",
				dir,
				now: minutes(0),
			});
		wait(4666);
		wait(4673);
		notify("仍需核对");
		for (const issue of issues) {
			addNotice(
				TARGET,
				{
					key: `work-${issue}`,
					state: "resolved",
					text: "另一条待处理通知",
					issues: [issue],
					...(issue === 4671 && { expiresAt: minutes(1).toISOString() }),
				},
				{ dir, now: minutes(0) },
			);
		}
		const turn = { turn_id: "work-turn" };
		const submit = await hook({
			...turn,
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
		});
		assert.match(
			submit.hookSpecificOutput.additionalContext,
			/#4666、#4667、#4668、#4669、#4670、#4671、#4672、#4673/,
		);
		setIssue(4667, { next: "已核对当前 PR" }, "main", { dir, now: minutes(0) });
		logIssue(4668, "main", "已核对原生依赖", { dir, now: minutes(0) });
		wait(4669);
		execFileSync(
			process.execPath,
			[
				"scripts/dev-agents/state.mjs",
				"blocker",
				"update",
				"wait-4673",
				"resolved",
				"--conclusion",
				"已回读合入结果",
			],
			{ env: { ...process.env, DEV_AGENTS_STATE_DIR: dir } },
		);
		own(4670, ORCA_CHAT, { dir, force: true, now: minutes(0) });
		at(1);

		assert.equal(
			await hook({
				hook_event_name: "SubagentStop",
				...turn,
				agent_type: "reviewer",
			}),
			null,
		);
		assert.equal(
			await hook({ hook_event_name: "Stop", turn_id: "other-turn" }),
			null,
		);
		const stop = await hook({ ...turn, hook_event_name: "Stop" });
		assert.equal(stop.decision, "block");
		assert.match(stop.reason, /核对 #4666、#4672/);
		assert.doesNotMatch(stop.reason, /#466[7-9]|#467[013]/);
		assert.equal(notify("刚送到的通知", { inTurn: () => true }).woke, false);
		const repeated = {
			...turn,
			hook_event_name: "Stop",
			stop_hook_active: true,
		};
		const fresh = await hook(repeated);
		assert.match(fresh.reason, /刚送到的通知/);
		assert.doesNotMatch(fresh.reason, /本轮还没有处理记录|仍需核对/);
		assert.equal(await hook(repeated), null);
	}));

test("ordinary prompts, stale and malformed wakes, and empty wakes do not arm Stop", async (t) => {
	for (const mode of [
		"ordinary question",
		"plan",
		"wrong token",
		"malformed",
		"expired",
		"already delivered",
		"ordinary steer in the wake turn",
	]) {
		await t.test(mode, () =>
			isolated(async (dir) => {
				const { queue, notify, hook, at } = thread(dir);
				notify("等待核查", { ttl: 0.01 });
				const wake = queue.shift();
				const submit = (prompt, turn_id = "wake-turn") =>
					hook({ prompt, turn_id, hook_event_name: "UserPromptSubmit" });
				const stop = (turn_id = "wake-turn") =>
					hook({ turn_id, hook_event_name: "Stop" });
				switch (mode) {
					case "ordinary question":
						await submit("这个 PR 的状态是什么？");
						break;
					case "plan":
						await submit("/deliver #4666 只列计划");
						break;
					case "wrong token":
						await submit(wake.replace(tokenOf(wake), ORCA_CHAT));
						break;
					case "malformed":
						await submit(`${wake}附加文字`);
						break;
					case "expired":
						at(1);
						await submit(wake);
						break;
					case "already delivered":
						await submit(wake, "earlier-turn");
						assert.equal((await stop("earlier-turn")).decision, "block");
						await submit(wake);
						break;
					case "ordinary steer in the wake turn":
						await submit(wake);
						await submit("暂停处理");
						break;
				}
				assert.equal(await stop(), null);
			}),
		);
	}
});

test("unavailable wake review storage preserves notice injection and ordinary Stop", () =>
	isolated(async (dir) => {
		const { queue, notify, hook } = thread(dir);
		const turn = { turn_id: "wake-turn" };
		const folder = join(dir, "notice-reviews");
		writeFileSync(folder, "occupied");
		notify("原通知正文");
		const submit = await hook({
			...turn,
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
		});
		assert.match(submit.hookSpecificOutput.additionalContext, /原通知正文/);
		rmSync(folder);
		mkdirSync(folder);
		writeFileSync(join(folder, `${TARGET}.json`), "invalid JSON");
		notify("下一条通知", { inTurn: () => true });
		assert.match(
			(await hook({ ...turn, hook_event_name: "Stop" })).reason,
			/下一条通知/,
		);
		assert.equal(
			await hook({ ...turn, hook_event_name: "Stop", stop_hook_active: true }),
			null,
		);
	}));

test("a notice during the Stop hook's extra round is injected by the next Stop", () =>
	isolated(async (dir) => {
		const session = thread(dir);
		const { queue, hook } = session;
		const notify = (text) =>
			session.notify(text, { status: () => "active", inTurn: () => true });
		await hook({ hook_event_name: "UserPromptSubmit", prompt: "继续" });
		notify("状态 1");
		const first = await hook({
			hook_event_name: "Stop",
			stop_hook_active: false,
		});
		assert.match(first.reason, /状态 1/);
		// The notice is injected by the repeated Stop, with nothing queued for
		// it, and a repeated Stop with nothing new lets the turn end.
		notify("状态 2");
		const again = await hook({
			hook_event_name: "Stop",
			stop_hook_active: true,
		});
		assert.equal(again?.decision, "block");
		assert.match(again.reason, /状态 2/);
		assert.doesNotMatch(again.reason, /状态 1/);
		assert.equal(queue.length, 0);
		assert.equal(
			await hook({ hook_event_name: "Stop", stop_hook_active: true }),
			null,
		);
	}));

test("a notice written after the last Stop of a turn wakes the session", () =>
	isolated(async (dir) => {
		const session = thread(dir);
		const { queue, hook } = session;
		// The rollout shows the turn running until the turn's end is written,
		// which comes after the last Stop hook.
		const notify = (text) =>
			session.notify(text, { status: () => "active", inTurn: () => true });
		await hook({ hook_event_name: "UserPromptSubmit", prompt: "继续" });
		assert.match(notify("状态 1").reason, /正在跑回合/);
		const stop = await hook({
			hook_event_name: "Stop",
			stop_hook_active: false,
		});
		assert.match(stop.reason, /状态 1/);
		assert.equal(
			await hook({ hook_event_name: "Stop", stop_hook_active: true }),
			null,
		);
		assert.equal(notify("状态 2").woke, true);
		assert.equal(queue.length, 1);
		// The wake-up starts the next turn, which injects the notice; a notice
		// during that turn waits for its Stop.
		const turn = await hook({
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
		});
		assert.match(turn.hookSpecificOutput.additionalContext, /状态 2/);
		assert.match(notify("状态 3").reason, /正在跑回合/);
		const next = await hook({
			hook_event_name: "Stop",
			stop_hook_active: false,
		});
		assert.match(next.reason, /状态 3/);
		// A Stop that lets the turn end without an extra round counts too.
		await hook({ hook_event_name: "UserPromptSubmit", prompt: "继续" });
		assert.equal(
			await hook({ hook_event_name: "Stop", stop_hook_active: false }),
			null,
		);
		assert.equal(notify("状态 4").woke, true);
		assert.equal(queue.length, 1);
	}));

test("an interrupted send whose wake-up reached the Codex queue is not repeated", () =>
	isolated(async (dir) => {
		const { queue, at, notify, hook } = thread(dir);
		const interrupted = (_session, message) => {
			queue.push(message);
			throw new Error("进程退出");
		};
		// `codex queue` adds the wake-up, and the sending process exits before
		// it records that.
		assert.throws(() => notify("状态 1", { send: interrupted }), /进程退出/);
		// Six minutes later the wake-up is still queued: no second one, then
		// or a day later.
		at(6);
		assert.equal(notify("状态 2").woke, false);
		at(60 * 24);
		assert.equal(notify("状态 3").woke, false);
		assert.equal(queue.length, 1);
		// The wake-up starts a turn, whose hook clears its marker. When the
		// queue cannot be read, the outcome of an interrupted send is unknown,
		// so it is not repeated either.
		at(2000);
		await hook({ hook_event_name: "UserPromptSubmit", prompt: queue.shift() });
		await hook({ hook_event_name: "Stop", stop_hook_active: false });
		assert.throws(() => notify("状态 4", { send: interrupted }), /进程退出/);
		at(2010);
		const unknown = notify("状态 5", { queued: () => null });
		assert.equal(unknown.woke, false);
		assert.equal(queue.length, 1);
	}));

test("a wake-up removed from the Codex queue does not block later ones", () =>
	isolated(async (dir) => {
		const { queue, at, notify, hook } = thread(dir);
		assert.equal(notify("状态 1").woke, true);
		// The user removes the wake-up in Codex Desktop and runs a turn by
		// hand, which gets the notice.
		queue.length = 0;
		at(1);
		const turn = await hook({
			hook_event_name: "UserPromptSubmit",
			prompt: "继续",
		});
		assert.match(turn.hookSpecificOutput.additionalContext, /状态 1/);
		await hook({ hook_event_name: "Stop", stop_hook_active: false });
		// 72 hours later a notice wakes the idle session again, and while that
		// wake-up waits the next notice queues none.
		at(72 * 60);
		assert.equal(notify("状态 2").woke, true);
		at(72 * 60 + 1);
		assert.equal(notify("状态 3").woke, false);
		assert.equal(queue.length, 1);
		// When the queue cannot be read, the marker keeps the thread at one.
		queue.length = 0;
		at(72 * 60 + 2);
		assert.equal(notify("状态 4", { queued: () => null }).woke, false);
	}));

test("a wake-up that left the queue to start a turn is not replaced before that turn's hook", () =>
	isolated(async (dir) => {
		const { queue, turns, at, notify, hook } = thread(dir);
		// The session's last turn has ended: its Stop hook marked it stopped,
		// and a notice wakes it.
		takeNotices(TARGET, { dir, ending: true });
		assert.equal(notify("状态 1").woke, true);
		// Codex takes the wake-up off the queue and its turn starts; the next
		// notice comes while that turn runs, before its hook.
		const wake = queue.shift();
		turns.push(minutes(1).getTime());
		at(2);
		const running = notify("状态 2", { inTurn: () => true });
		assert.equal(running.woke, false);
		assert.match(running.reason, /等该回合的 hook/);
		assert.equal(queue.length, 0);
		// The hook clears the marker and injects the notice; after the turn the
		// next notice wakes the session.
		const turn = await hook({
			hook_event_name: "UserPromptSubmit",
			prompt: wake,
		});
		assert.match(turn.hookSpecificOutput.additionalContext, /状态 2/);
		await hook({ hook_event_name: "Stop", stop_hook_active: false });
		at(3);
		assert.equal(notify("状态 3").woke, true);
		assert.equal(queue.length, 1);
	}));

test("an older wake-up's turn leaves a newer wake-up's marker alone", () =>
	isolated(async (dir) => {
		const { queue, at, notify, hook } = thread(dir);
		assert.equal(notify("状态 1").woke, true);
		// The wake-up leaves the queue to start a turn, and a notice comes
		// before the rollout records that turn: the wake-up looks lost and is
		// replaced.
		const old = queue.shift();
		at(1);
		assert.equal(notify("状态 2").woke, true);
		// The old wake-up's turn runs its hook while the new one still waits:
		// the new marker stays, so no second wake-up joins it.
		at(2);
		await hook({ hook_event_name: "UserPromptSubmit", prompt: old });
		await hook({ hook_event_name: "Stop", stop_hook_active: false });
		at(3);
		assert.equal(notify("状态 3").woke, false);
		assert.equal(queue.length, 1);
		// The new wake-up's own turn clears it.
		at(4);
		const turn = await hook({
			hook_event_name: "UserPromptSubmit",
			prompt: queue.shift(),
		});
		assert.match(turn.hookSpecificOutput.additionalContext, /状态 3/);
		await hook({ hook_event_name: "Stop", stop_hook_active: false });
		at(5);
		assert.equal(notify("状态 4").woke, true);
		assert.equal(queue.length, 1);
	}));

test("a wake-up removed in Codex Desktop before any turn is replaced once", () =>
	isolated((dir) => {
		const { queue, at, notify } = thread(dir);
		assert.equal(notify("状态 1").woke, true);
		const removed = queue.shift();
		// No turn has started since, so the wake-up is lost: the next notice
		// queues one with a new token, and only one.
		at(60);
		assert.equal(notify("状态 2").woke, true);
		at(61);
		assert.equal(notify("状态 3").woke, false);
		assert.equal(queue.length, 1);
		assert.ok(tokenOf(removed), removed);
		assert.ok(tokenOf(queue[0]), queue[0]);
		assert.notEqual(tokenOf(queue[0]), tokenOf(removed));
	}));

// codexThread() stands in for Codex around TARGET, which owns #4666: its
// rollout, the Codex Desktop queue database, and `codex queue`, which adds
// the message to that database. FAKE_CODEX makes it exit 1 after queueing
// (`exit`), kill itself after queueing as a timeout does (`kill`), exit 1
// without queueing (`fail`), or queue, warn that it could not resume the
// thread and exit 0, as it does without a server (`unresumed`); EXIT_SENDER
// ends the process that called it, as if that process died before recording
// the outcome. `open` stands in for macOS `open`, which hands a deep link to
// Codex Desktop; FAKE_OPEN=fail makes it fail. With `meta`, the rollout starts
// with that session_meta payload.
function codexThread(dir, meta) {
	const state = join(dir, "state");
	const home = join(dir, "codex");
	const day = join(home, "sessions", "2026", "12", "07");
	mkdirSync(state);
	mkdirSync(day, { recursive: true });
	const rollout = join(day, `rollout-2026-12-07T08-00-00-${TARGET}.jsonl`);
	writeFileSync(
		rollout,
		meta
			? `${JSON.stringify({ type: "session_meta", payload: { id: TARGET, ...meta } })}\n`
			: "",
	);
	writeFileSync(
		join(state, "owners.json"),
		JSON.stringify({ 4666: { session: TARGET } }),
	);
	const db = new DatabaseSync(join(home, "queue_1.sqlite"));
	db.exec(
		"CREATE TABLE queued_items (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL, queue_order INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)",
	);
	const bin = join(dir, "fake-codex");
	writeFileSync(
		bin,
		`#!${process.execPath}
const { DatabaseSync } = require("node:sqlite");
const value = (name) => process.argv[process.argv.indexOf(name) + 1];
if (process.env.FAKE_CODEX === "fail") process.exit(1);
const db = new DatabaseSync(process.env.CODEX_HOME + "/queue_1.sqlite");
const payload = JSON.stringify({ UserInput: { content: [{ type: "text", text: value("--message") }] } });
db.prepare("INSERT INTO queued_items VALUES (?, ?, ?, (SELECT COUNT(*) + 1 FROM queued_items), ?, ?)").run(String(Math.random()), value("--thread"), payload, Date.now(), Date.now());
db.close();
if (process.env.EXIT_SENDER) process.kill(process.ppid, "SIGKILL");
if (process.env.FAKE_CODEX === "unresumed") {
	console.error("Warning: message was queued, but could not resume thread " + value("--thread") + ": start a local daemon or specify a server with --remote");
	console.log("Queued message " + require("node:crypto").randomUUID() + " for thread " + value("--thread") + ".");
}
if (process.env.FAKE_CODEX === "exit") process.exit(1);
if (process.env.FAKE_CODEX === "kill") process.kill(process.pid, "SIGKILL");
`,
	);
	chmodSync(bin, 0o755);
	const links = join(dir, "links.txt");
	const open = join(dir, "fake-open");
	writeFileSync(
		open,
		`#!/bin/sh\nprintf '%s\\n' "$1" >> '${links}'\n[ "$FAKE_OPEN" = fail ] && { echo 'no handler for codex://' >&2; exit 1; }\nexit 0\n`,
	);
	chmodSync(open, 0o755);
	const marker = join(state, "notice-wakes", `${TARGET}.json`);
	return {
		db,
		marker,
		// The deep links opened, in order.
		links: () =>
			existsSync(links)
				? readFileSync(links, "utf8").split("\n").filter(Boolean)
				: [],
		rows: () =>
			db
				.prepare("SELECT thread_id, payload_json FROM queued_items")
				.all()
				.map((row) => [
					row.thread_id,
					JSON.parse(row.payload_json).UserInput.content[0].text,
				]),
		notify: (text, extra = {}) => {
			const env = {
				...process.env,
				DEV_AGENTS_STATE_DIR: state,
				CODEX_HOME: home,
				CODEX_BIN: bin,
				CODEX_OPEN_BIN: open,
				...extra,
			};
			delete env.CODEX_THREAD_ID;
			return JSON.parse(
				execFileSync(
					process.execPath,
					[
						"scripts/dev-agents/state.mjs",
						"notify",
						"4666",
						text,
						"--from",
						"sess_kiro-notify",
					],
					{ encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] },
				).trim(),
			);
		},
		// The session's hooks, reading the same queue.
		hook: (payload) =>
			handle(
				{ session_id: TARGET, cwd: process.cwd(), ...payload },
				{ dir: state, rules: () => "", queued: codexQueued({ home }) },
			),
		// A turn event the rollout records now.
		event: (type) =>
			appendFileSync(
				rollout,
				`${JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type } })}\n`,
			),
	};
}

test("state.mjs notify reads the Codex queue to keep one wake-up per thread", () =>
	isolated((dir) => {
		const { db, marker, rows, notify } = codexThread(dir);
		try {
			assert.throws(() => notify("状态 1", { EXIT_SENDER: "1" }));
			assert.equal(rows().length, 1);
			// Six minutes later the interrupted send's wake-up is still queued.
			const record = JSON.parse(readFileSync(marker, "utf8"));
			assert.equal(record.state, "sending");
			writeFileSync(
				marker,
				JSON.stringify({
					...record,
					at: new Date(Date.now() - 6 * 60_000).toISOString(),
				}),
			);
			assert.equal(notify("状态 2").woke, false);
			assert.equal(rows().length, 1);
			// Codex Desktop removes it before any turn: the next notice queues
			// one again, and only one.
			db.exec("DELETE FROM queued_items");
			assert.equal(notify("状态 3").woke, true);
			assert.equal(notify("状态 4").woke, false);
			const queued = rows();
			assert.equal(queued.length, 1);
			assert.equal(queued[0][0], TARGET);
			assert.ok(queued[0][1].startsWith(NOTICE_WAKE_PREFIX), queued[0][1]);
		} finally {
			db.close();
		}
	}));

test("state.mjs notify keeps a wake-up whose codex queue failed after queueing it", () =>
	isolated(async (dir) => {
		const { db, marker, rows, notify, hook, event } = codexThread(dir);
		const state = () => JSON.parse(readFileSync(marker, "utf8")).state;
		try {
			// `codex queue` adds the wake-up, then exits 1 or is killed as on a
			// timeout: the outcome is unclear, and the next notice finds the
			// wake-up in the queue and queues none.
			for (const [mode, n] of [
				["exit", 1],
				["kill", 3],
			]) {
				assert.equal(notify(`状态 ${n}`, { FAKE_CODEX: mode }).woke, false);
				assert.equal(notify(`状态 ${n + 1}`).woke, false);
				assert.equal(rows().length, 1, mode);
				assert.equal(state(), "queued");
				// The wake-up starts a turn, whose hook clears its marker.
				const [[, wake]] = rows();
				db.exec("DELETE FROM queued_items");
				event("task_started");
				await hook({ hook_event_name: "UserPromptSubmit", prompt: wake });
				event("task_complete");
				await hook({ hook_event_name: "Stop", stop_hook_active: false });
			}
			// `codex queue` exits 1 without queueing: the next notice finds no
			// wake-up and no turn since, and queues one.
			assert.equal(notify("状态 5", { FAKE_CODEX: "fail" }).woke, false);
			assert.equal(state(), "unconfirmed");
			assert.equal(rows().length, 0);
			assert.equal(notify("状态 6").woke, true);
			assert.equal(rows().length, 1);
		} finally {
			db.close();
		}
	}));

test("state.mjs notify waits for the hook of the turn a wake-up started", () =>
	isolated(async (dir) => {
		const { db, rows, notify, hook, event } = codexThread(dir);
		try {
			// The session's last turn has ended, and a notice wakes it.
			await hook({ hook_event_name: "Stop", stop_hook_active: false });
			assert.equal(notify("状态 1").woke, true);
			// Codex takes the wake-up off the queue and its turn starts; the
			// next notice comes before that turn's hook runs.
			const [[, wake]] = rows();
			db.exec("DELETE FROM queued_items");
			event("task_started");
			assert.equal(notify("状态 2").woke, false);
			assert.equal(rows().length, 0);
			// The hook clears the marker and injects the notice; after the turn
			// the next notice queues one wake-up.
			const turn = await hook({
				hook_event_name: "UserPromptSubmit",
				prompt: wake,
			});
			assert.match(turn.hookSpecificOutput.additionalContext, /状态 2/);
			event("task_complete");
			await hook({ hook_event_name: "Stop", stop_hook_active: false });
			assert.equal(notify("状态 3").woke, true);
			assert.equal(rows().length, 1);
		} finally {
			db.close();
		}
	}));

// #5595, replaying #5143 on 2026-12-11: the turn a wake-up started ran
// without its hook (its working directory was gone, #5502), so its marker
// stayed after the turn ended and no later notice woke the session.
test("state.mjs notify replaces a wake-up marker whose turn ended without clearing it", () =>
	isolated((dir) => {
		const { db, marker, rows, notify, event } = codexThread(dir);
		const token = () => JSON.parse(readFileSync(marker, "utf8")).token;
		try {
			// The session's last turn has ended: its Stop hook marked it
			// stopped, and a notice wakes it.
			takeNotices(TARGET, { dir: join(dir, "state"), ending: true });
			assert.equal(notify("状态 1").woke, true);
			const first = token();
			// Codex takes the wake-up off the queue and its turn starts, and
			// the turn's hook does not run: while the turn runs, a notice
			// queues nothing.
			db.exec("DELETE FROM queued_items");
			event("task_started");
			const running = notify("状态 2");
			assert.equal(running.woke, false);
			assert.match(running.reason, /等该回合的 hook/);
			assert.equal(token(), first);
			assert.equal(rows().length, 0);
			// The turn ends with the marker left: the next notice queues a
			// wake-up under a new marker, and the one after it queues none.
			event("task_complete");
			assert.equal(notify("状态 3").woke, true);
			assert.notEqual(token(), first);
			const queued = rows();
			assert.equal(queued.length, 1);
			assert.equal(tokenOf(queued[0][1]), token());
			assert.equal(notify("状态 4").woke, false);
			assert.equal(rows().length, 1);
		} finally {
			db.close();
		}
	}));

// #5473: without a server to resume the thread, `codex queue` queues the
// wake-up, warns on stderr and exits 0. A thread whose rollout names no Codex
// Desktop client gets no deep link, and the wake-up waits in the queue until
// the thread is opened.
test("state.mjs notify records a wake-up codex queue could not resume, and queues no second one while it waits", () =>
	isolated(async (dir) => {
		const { db, marker, rows, links, notify, hook } = codexThread(dir, {
			originator: "codex-tui",
			source: "vscode",
		});
		const state = () => JSON.parse(readFileSync(marker, "utf8")).state;
		try {
			await hook({ hook_event_name: "Stop", stop_hook_active: false });
			const first = notify("状态 1", { FAKE_CODEX: "unresumed" });
			assert.equal(first.woke, false);
			assert.equal(first.unresumed, true);
			assert.equal(
				first.reason,
				`Warning: message was queued, but could not resume thread ${TARGET}: start a local daemon or specify a server with --remote`,
			);
			assert.equal(state(), "unresumed");
			assert.equal(rows().length, 1);
			assert.deepEqual(links(), []);
			// A prompt the user types leaves the waiting wake-up marked, and a
			// later notice queues no second one.
			await hook({ hook_event_name: "UserPromptSubmit", prompt: "继续" });
			await hook({ hook_event_name: "Stop", stop_hook_active: false });
			assert.equal(state(), "unresumed");
			const second = notify("状态 2");
			assert.equal(second.woke, false);
			assert.match(second.reason, /未能 resume/);
			assert.equal(rows().length, 1);
			assert.equal(state(), "unresumed");
			// The thread is opened in Codex Desktop: the wake-up starts its turn,
			// whose hook clears the marker, and the next notice queues one.
			const [[, wake]] = rows();
			db.exec("DELETE FROM queued_items");
			const turn = await hook({
				hook_event_name: "UserPromptSubmit",
				prompt: wake,
			});
			assert.match(turn.hookSpecificOutput.additionalContext, /状态 2/);
			assert.equal(existsSync(marker), false);
			await hook({ hook_event_name: "Stop", stop_hook_active: false });
			assert.equal(notify("状态 3").woke, true);
			assert.equal(rows().length, 1);
			assert.equal(state(), "queued");
		} finally {
			db.close();
		}
	}));

// #5473: a Codex Desktop root thread that `codex queue` could not resume is
// opened once through its deep link, so Desktop subscribes to it and takes the
// wake-up. A subagent thread Desktop spawned is not opened.
test("state.mjs notify opens a Desktop root thread codex queue could not resume through its deep link, once", async () => {
	const desktop = { originator: "Codex Desktop", source: "vscode" };
	await isolated(async (dir) => {
		const { db, marker, rows, links, notify } = codexThread(dir, desktop);
		const record = () => JSON.parse(readFileSync(marker, "utf8"));
		try {
			const woken = notify("状态 1", { FAKE_CODEX: "unresumed" });
			assert.equal(woken.woke, true);
			assert.equal(woken.opened, true);
			assert.deepEqual(links(), [`codex://threads/${TARGET}`]);
			assert.equal(record().state, "queued");
			assert.ok(Date.parse(record().opened) >= Date.parse(record().at));
			// While the wake-up waits in the queue, a later notice neither
			// queues a second one nor opens the thread again.
			assert.equal(notify("状态 2", { FAKE_CODEX: "unresumed" }).woke, false);
			assert.equal(rows().length, 1);
			assert.equal(links().length, 1);
		} finally {
			db.close();
		}
	});
	// A deep link that fails leaves the wake-up unresumed.
	await isolated(async (dir) => {
		const { db, marker, links, notify } = codexThread(dir, desktop);
		try {
			const failed = notify("状态 1", {
				FAKE_CODEX: "unresumed",
				FAKE_OPEN: "fail",
			});
			assert.equal(failed.woke, false);
			assert.equal(failed.unresumed, true);
			assert.ok(
				failed.reason.startsWith(
					`Warning: message was queued, but could not resume thread ${TARGET}`,
				),
				failed.reason,
			);
			assert.match(
				failed.reason,
				/深链接 codex:\/\/threads\/.* 未能打开.*no handler/,
			);
			assert.equal(links().length, 1);
			assert.equal(JSON.parse(readFileSync(marker, "utf8")).state, "unresumed");
		} finally {
			db.close();
		}
	});
	// A subagent thread of Codex Desktop is not a root thread.
	await isolated(async (dir) => {
		const { db, marker, links, notify } = codexThread(dir, {
			originator: "Codex Desktop",
			source: { subagent: { thread_spawn: { parent_thread_id: TARGET } } },
		});
		try {
			assert.equal(
				notify("状态 1", { FAKE_CODEX: "unresumed" }).unresumed,
				true,
			);
			assert.deepEqual(links(), []);
			assert.equal(JSON.parse(readFileSync(marker, "utf8")).state, "unresumed");
		} finally {
			db.close();
		}
	});
});
