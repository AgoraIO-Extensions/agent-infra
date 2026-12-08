import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acceptanceCriteriaNotPassed } from "../.github/scripts/pr-gates.mjs";
import {
	checkPullRequestCreate,
	fetchMain,
} from "../scripts/dev-agents/hook.mjs";
import {
	logIssue,
	notifyOwner,
	openBlocker,
	own,
	owner,
	readIssue,
	setIssue,
	takeNotices,
	taskCard,
	updateBlocker,
} from "../scripts/dev-agents/state.mjs";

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
		};
		const first = open(ask);
		assert.equal(first.investigate, false);
		assert.equal(first.record.status, "waiting");
		assert.deepEqual(first.record.ask, ask);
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

test("notify hands a message to the owning session, or keeps it as a notice", () =>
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
		writeFileSync(
			join(dir, "owners.json"),
			JSON.stringify({
				4666: { session: target },
				5: { session: from },
				6: { session: "sess_kiro" },
			}),
		);
		const sent = [];
		const queued = notifyOwner(4666, "交接清单见 #4981 评论", {
			from,
			dir,
			send: (session, message) => {
				sent.push([session, message]);
				return true;
			},
		});
		assert.deepEqual(queued, { delivered: "queue", session: target });
		assert.equal(sent[0][0], target);
		assert.match(
			sent[0][1],
			/^\[来自会话 2{8}-.*，关于 #4666\] 交接清单见 #4981 评论$/,
		);
		const kept = notifyOwner("#4666", "再看一下", {
			from,
			dir,
			send: () => "codex queue 退出码 1",
		});
		assert.equal(kept.delivered, "notice");
		assert.equal(kept.error, "codex queue 退出码 1");
		assert.match(takeNotices(target, { dir })[0].text, /再看一下/);
		assert.equal(
			notifyOwner(6, "x y", { from, dir, send: () => assert.fail("not Codex") })
				.delivered,
			"notice",
		);
		assert.throws(
			() => notifyOwner(5, "自己", { from, dir, send: () => true }),
			/STATE_NOTIFY_SELF/,
		);
		assert.throws(
			() => notifyOwner(7, "无人", { from, dir, send: () => true }),
			/STATE_OWNER_MISSING/,
		);
		assert.throws(
			() => notifyOwner(4666, " ", { from, dir, send: () => true }),
			/STATE_NOTIFY_EMPTY/,
		);
		// Two fallbacks in the same second are both kept.
		const fail = () => "codex queue 退出码 1";
		const second = new Date("2026-12-06T05:00:00Z");
		notifyOwner(4666, "第一条", { from, dir, now: second, send: fail });
		notifyOwner(4666, "第二条", { from, dir, now: second, send: fail });
		assert.deepEqual(
			takeNotices(target, { dir }).map((item) => item.text.split("] ")[1]),
			["第一条", "第二条"],
		);
		// The sender is the calling Codex session.
		const previous = process.env.CODEX_THREAD_ID;
		process.env.CODEX_THREAD_ID = from;
		try {
			assert.match(
				notifyOwner(4666, "默认发送方", {
					dir,
					send: (s, m) => {
						sent.push([s, m]);
						return true;
					},
				}).session,
				/^1{8}-/,
			);
			assert.match(sent.at(-1)[1], /^\[来自会话 2{8}-/);
			assert.throws(
				() =>
					notifyOwner(4666, "冒充", { from: target, dir, send: () => true }),
				/STATE_NOTIFY_FROM_MISMATCH/,
			);
		} finally {
			if (previous === undefined) delete process.env.CODEX_THREAD_ID;
			else process.env.CODEX_THREAD_ID = previous;
		}
		assert.throws(
			() => notifyOwner(4666, "x", { from: "bad id!", dir, send: () => true }),
			/STATE_NOTIFY_FROM_INVALID/,
		);
	}
}
