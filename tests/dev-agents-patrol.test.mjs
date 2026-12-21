import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	asksUser,
	handle,
	refreshDetachedCheckout,
	refreshRules,
	waitingOnUser,
} from "../scripts/dev-agents/hook.mjs";
import {
	blockedFindings,
	checkWakeups,
	codexQueue,
	deliver,
	evaluate,
	githubStatus,
	launchdCodexCliPath,
	markTakeover,
	openPulls,
	readIssues,
	roundReads,
	supersededBy,
	TAKEOVER_GRACE_MINUTES,
	TAKEOVER_TIMEOUT_MINUTES,
	takeoverPrompt,
	takeovers,
	threadObjective,
	unclassifiedWakeups,
	wake,
	wakeups,
	withResolutions,
} from "../scripts/dev-agents/patrol.mjs";
import {
	addNotice,
	codexOpen,
	codexSessions,
	desktopThread,
	LEASE_HOURS,
	listBlockers,
	notifyOwner,
	openBlocker,
	own,
	ownerStatus,
	readLeases,
	renewLease,
	sessionBlocked,
	sessionStatus,
	takeNotices,
	updateBlocker,
	utcNow,
	withLeases,
} from "../scripts/dev-agents/state.mjs";
import { ASK_FIELDS } from "./dev-agents-patrol-harness.mjs";

const now = new Date("2026-12-02T12:00:00Z");
const hoursAgo = (hours) =>
	new Date(now.getTime() - hours * 3_600_000).toISOString();
const ACTIVE = "11111111-1111-4111-8111-111111111111";
const IDLE = "22222222-2222-4222-8222-222222222222";
const ARCHIVED = "33333333-3333-4333-8333-333333333333";

function withDir(action) {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-patrol-"));
	try {
		return action(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// withDir() for an async action: the directory lives until it settles.
async function withDirAsync(action) {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-patrol-"));
	try {
		return await action(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function pull(number, fields = {}) {
	return {
		number,
		title: `PR ${number}`,
		url: `https://github.com/AgoraIO-Extensions/agent-infra/pull/${number}`,
		isDraft: false,
		updatedAt: hoursAgo(1),
		mergeable: "MERGEABLE",
		mergeStateStatus: "BLOCKED",
		baseRefName: "main",
		body: "Refs #101",
		author: "owner",
		labels: ["agent:codex"],
		behindBy: 0,
		comments: [],
		...fields,
	};
}

function snapshot() {
	return {
		viewer: "owner",
		owners: {
			101: { session: ACTIVE },
			102: { session: ARCHIVED },
			103: { session: IDLE },
		},
		sessions: new Map([
			[ACTIVE, { archived: false, mtimeMs: now.getTime() - 60_000 }],
			[IDLE, { archived: false, mtimeMs: now.getTime() - 30 * 3_600_000 }],
			[ARCHIVED, { archived: true, mtimeMs: now.getTime() }],
		]),
		github: {},
		// The cleanup ran and left the space low.
		disk: {
			freeBytes: 31 * 1024 ** 3,
			cleanup: {
				freeBefore: 30 * 1024 ** 3,
				items: [
					{
						type: "worktree",
						path: "/w/merged",
						action: "remove",
						reason: "PR #1 已合入",
						done: true,
					},
					{
						type: "worktree",
						path: "/w/dirty",
						action: "keep",
						reason: "有未提交改动",
					},
				],
			},
		},
		pulls: [
			pull(1, { isDraft: true, updatedAt: hoursAgo(13) }),
			pull(2, { mergeable: "CONFLICTING", body: "Refs #102" }),
			pull(3, { behindBy: 25, body: "Refs #103" }),
			pull(4, { comments: ["Superseded by #9, closing later."] }),
			pull(5, {
				mergeable: "CONFLICTING",
				author: "someone-else",
				labels: [],
			}),
			pull(6),
			pull(7, { body: "Refs #104" }),
		],
		blockers: [
			{ key: "pr-50", kind: "pr", status: "located", waiting: [101] },
			{
				key: "pr-connector-453",
				kind: "pr",
				status: "located",
				waiting: [101],
			},
			{ key: "pr-51", kind: "pr", status: "investigating", waiting: [101] },
			{
				key: "pr-52",
				kind: "pr",
				status: "investigating",
				investigator: "reviewer",
				claimedAt: hoursAgo(1),
				waiting: [101],
			},
			{ key: "deploy-p1", kind: "deploy", status: "waiting", waiting: [101] },
			{ key: "deploy-p2", kind: "deploy", status: "waiting", waiting: [101] },
			{ key: "deploy-p3", kind: "deploy", status: "waiting", waiting: [101] },
			{ key: "github", kind: "global", status: "located", waiting: [] },
			{
				key: "deploy-4519-cold-start",
				kind: "deploy",
				status: "investigating",
				investigator: "verifier",
				claimedAt: hoursAgo(3),
				waiting: [101],
			},
			{ key: "old", kind: "global", status: "resolved", waiting: [] },
		],
		pullDiagnosis: (number) =>
			number === 50
				? {
						state: "OPEN",
						summary: "",
						blockers: [
							{
								kind: "check-failed",
								owner: "implementer",
								detail: "1 个检查未通过：CI（FAILURE）。",
								next: "读失败 job 的日志并修复。",
							},
						],
					}
				: number === 52
					? {
							state: "OPEN",
							summary: "",
							blockers: [
								{
									kind: "checks-running",
									owner: "github",
									detail: "",
									next: "",
								},
							],
						}
					: { state: "MERGED", summary: "", blockers: [] },
		deployTargets: ["production", "p1"],
		deployStatus: (target) =>
			target === "p2"
				? {
						status: "running",
						active: [
							{ run: 90, command: "deploy", state: "running", minutes: 10 },
						],
						findings: [],
					}
				: target === "p3"
					? {
							status: "idle",
							active: [],
							lastWrite: { run: 91, conclusion: "success" },
							findings: [],
						}
					: target === "p1"
						? {
								status: "chain-failed",
								active: [],
								failure: { run: 77 },
								findings: [
									{
										kind: "chain-failed",
										detail:
											"最近一次写入 77 失败，错误码 PREVIEW_PREFLIGHT_PREPARATION_FAILED。",
									},
								],
							}
						: {
								status: "idle",
								active: [],
								lastWrite: { run: 88, conclusion: "cancelled" },
								findings: [
									{
										kind: "cancelled",
										detail: "最近一次写入 88 被取消，当前没有排队的写入。",
									},
									{
										kind: "undeployed",
										detail: "上次成功部署后合入了 2 个 PR。",
									},
								],
							},
	};
}

test("the patrol reports each kind of finding and routes it to its owner", () => {
	const { findings, resolutions, evaluated, errors, unclassified } = evaluate(
		snapshot(),
		now,
	);
	const byKey = Object.fromEntries(findings.map((item) => [item.key, item]));
	assert.deepEqual(errors, []);
	assert.deepEqual(Object.keys(byKey).sort(), [
		"blocker-deploy-p1",
		"deploy-production",
		"disk",
		"pr-1",
		"pr-2",
		"pr-3",
		"pr-4",
		"pr-50",
		"pr-7",
	]);
	assert.equal(byKey["pr-1"].state, "stale-draft");
	assert.deepEqual(byKey["pr-1"].sessions, [ACTIVE]);
	assert.equal(byKey["pr-1"].human, false);
	assert.match(byKey["pr-1"].text, /Draft 已 13 小时没有动静/);
	assert.equal(byKey["pr-2"].state, "base,owner-gone");
	assert.deepEqual(byKey["pr-2"].sessions, []);
	// PR findings never reach the user (ADR-0062).
	assert.equal(byKey["pr-2"].human, false);
	assert.match(byKey["pr-2"].text, /由一个主会话接手 Issue #102/);
	assert.equal(byKey["pr-3"].state, "base");
	assert.deepEqual(byKey["pr-3"].sessions, [IDLE]);
	assert.equal(byKey["pr-3"].human, false);
	assert.match(
		byKey["pr-3"].text,
		/落后 main 25 个提交.*2 小时以上没有回合（租约过期）/,
	);
	assert.equal(byKey["pr-4"].state, "superseded");
	assert.match(byKey["pr-4"].text, /已被 #9 替代/);
	assert.equal(byKey["pr-7"].state, "owner-gone");
	assert.match(byKey["pr-7"].text, /找不到负责会话/);
	// PR 50 is not in the open list, so its diagnosis goes to the waiters.
	assert.equal(byKey["pr-50"].state, "check-failed");
	assert.deepEqual(byKey["pr-50"].sessions, [ACTIVE]);
	assert.equal(byKey["pr-50"].human, false);
	assert.equal(byKey["blocker-deploy-p1"].state, "chain-failed:77");
	// Blockers without a built-in key or a wait condition go back to their
	// owners to declare one, instead of timing out.
	assert.deepEqual(
		unclassified.map((item) => item.key),
		["pr-connector-453", "deploy-4519-cold-start"],
	);
	assert.equal(byKey["deploy-production"].state, "cancelled:88");
	// No blocker names who hears about production (#5348).
	assert.deepEqual(byKey["deploy-production"].sessions, []);
	assert.equal(byKey["deploy-production"].human, false);
	// What the cleanup left goes to the user only; sessions keep working.
	assert.equal(byKey.disk.human, true);
	assert.deepEqual(byKey.disk.sessions, []);
	assert.match(
		byKey.disk.text,
		/^需要你：确认磁盘清理清单里剩下的项能否删除（可用空间 31 GiB，低于 50 GiB；巡检已执行 `cleanup\.mjs --apply`，从 30 GiB 起删除 1 项；剩下 1 项要人确认：\/w\/dirty（有未提交改动））。推荐：/,
	);
	assert.doesNotMatch(byKey.disk.text, /不要新建|构建镜像|启动本地集群/);
	assert.deepEqual(
		resolutions.map(({ key, conclusion }) => ({ key, conclusion })),
		[
			{ key: "pr-51", conclusion: "巡检：PR 已 MERGED" },
			{
				key: "deploy-p3",
				conclusion: "巡检：p3 最近一次写入成功，没有进行中的写入",
			},
			{ key: "github", conclusion: "巡检：条件已恢复" },
		],
	);
	assert.deepEqual(evaluated.sort(), [
		"asks",
		"blockers",
		"deploy-p1",
		"deploy-production",
		"disk",
		"github",
		"pulls",
	]);
});

test("global GitHub failures are reported and skipped reads stay unevaluated", () => {
	const auth = evaluate(
		{
			...snapshot(),
			github: { error: "auth" },
			pulls: undefined,
			blockers: undefined,
			deployTargets: [],
		},
		now,
	);
	const github = auth.findings.find((item) => item.key === "github");
	assert.equal(github.state, "auth");
	assert.equal(github.human, true);
	assert.deepEqual(github.sessions, [ACTIVE]);
	assert.deepEqual(auth.evaluated.sort(), ["disk", "github"]);
	const quota = evaluate(
		{
			...snapshot(),
			github: { error: "quota", reset: "2026-12-02T13:00:00Z" },
			pulls: undefined,
			blockers: undefined,
			deployTargets: [],
		},
		now,
	);
	assert.equal(
		quota.findings.find((item) => item.key === "github").human,
		false,
	);
	const network = evaluate(
		{
			...snapshot(),
			github: { error: "network" },
			pulls: undefined,
			blockers: undefined,
			deployTargets: [],
		},
		now,
	);
	assert.deepEqual(network.evaluated, ["disk"]);
});

test("each finding is delivered once per state to sessions and to the human", () =>
	withDir((dir) => {
		const messages = [];
		let fail = false;
		const notify = (message) => {
			if (fail) return "WeCom 不可用";
			messages.push(message);
			return true;
		};
		const run = (findings, evaluated = ["pulls", "disk"]) =>
			deliver({ findings, evaluated }, { dir, now, notify });
		const draft = {
			key: "pr-1",
			state: "stale-draft",
			text: "PR #1：Draft 已 13 小时没有动静。下一步：gh pr ready。",
			sessions: [ACTIVE],
			human: false,
		};
		const disk = {
			key: "disk",
			state: "low",
			text: "磁盘：剩余 31 GiB。下一步：清理。",
			sessions: [ACTIVE],
			human: true,
		};
		const first = run([draft, disk]);
		assert.deepEqual(
			first.notices.map((item) => item.key),
			["pr-1", "disk"],
		);
		assert.equal(first.humanSent, true);
		assert.equal(messages.length, 1);
		assert.match(messages[0], /需要你处理：\n- 磁盘：剩余 31 GiB/);
		assert.deepEqual(
			takeNotices(ACTIVE, { dir }).map((item) => item.key),
			["pr-1", "disk"],
		);
		const again = run([draft, disk]);
		assert.deepEqual(again.notices, []);
		assert.deepEqual(again.human, []);
		assert.equal(messages.length, 1);
		assert.deepEqual(takeNotices(ACTIVE, { dir }), []);

		const conflict = { ...draft, state: "conflict,stale-draft" };
		assert.deepEqual(
			run([conflict, disk]).notices.map((item) => item.key),
			["pr-1"],
		);

		fail = true;
		const gone = { ...conflict, key: "pr-2", human: true, sessions: [] };
		const failed = run([conflict, disk, gone]);
		assert.equal(failed.humanSent, false);
		assert.equal(failed.humanError, "WeCom 不可用");
		fail = false;
		assert.deepEqual(run([conflict, disk, gone]).human, ["pr-2"]);
		assert.equal(messages.length, 2);

		run([conflict, gone], ["pulls"]);
		assert.deepEqual(run([conflict, gone, disk], ["pulls"]).human, []);
		run([conflict, gone], ["pulls", "disk"]);
		assert.deepEqual(run([conflict, gone, disk]).human, ["disk"]);
		const sent = JSON.parse(
			readFileSync(join(dir, "patrol", "sent.json"), "utf8"),
		);
		assert.equal(sent["human|disk"], "low");
		assert.equal(
			deliver(
				{ findings: [{ ...disk, state: "lower" }], evaluated: [] },
				{ dir, now, dryRun: true },
			).human[0],
			"disk",
		);
		assert.equal(
			JSON.parse(readFileSync(join(dir, "patrol", "sent.json"), "utf8"))[
				"human|disk"
			],
			"low",
		);
	}));

test("a PR whose mergeability is still being computed is not sent again", () =>
	withDir((dir) => {
		const messages = [];
		const notify = (message) => {
			messages.push(message);
			return true;
		};
		const round = (mergeable) => {
			const outcome = evaluate(
				{
					viewer: "owner",
					owners: { 103: { session: IDLE } },
					sessions: new Map([
						[
							IDLE,
							{ archived: false, mtimeMs: now.getTime() - 30 * 3_600_000 },
						],
					]),
					github: {},
					disk: { freeBytes: 100 * 1024 ** 3 },
					pulls: [pull(8, { mergeable, body: "Refs #103" })],
				},
				now,
			);
			return deliver(outcome, { dir, now, notify });
		};
		const keys = (delivery) => delivery.notices.map((item) => item.key);
		assert.deepEqual(keys(round("CONFLICTING")), ["pr-8"]);
		assert.deepEqual(keys(round("UNKNOWN")), []);
		assert.deepEqual(keys(round("CONFLICTING")), []);
		assert.deepEqual(keys(round("MERGEABLE")), []);
		assert.deepEqual(keys(round("CONFLICTING")), ["pr-8"]);
		assert.equal(messages.length, 0);
	}));

test("only Codex threads are woken, whatever a Kiro session's lease says", () => {
	const kiro = "sess_kiro-1";
	const options = {
		owners: { 105: { session: kiro } },
		sessionStatus: () => "active",
		now,
	};
	const resolved = {
		key: "pr-60",
		status: "resolved",
		waiting: [105],
		updatedAt: utcNow(now),
		conclusion: "PR #60 已合入",
	};
	assert.deepEqual(wakeups([resolved], options), []);
	assert.deepEqual(
		unclassifiedWakeups([{ key: "human-105", waiting: [105] }], options),
		[],
	);
	const due = {
		key: "human-105",
		status: "open",
		waiting: [105],
		wait: { kind: "person" },
		ask: {
			who: "user",
			action: "确认是否删除 PVC",
			reason: "irreversible",
			...ASK_FIELDS,
		},
		checkAt: utcNow(now),
	};
	assert.deepEqual(checkWakeups([due], options), []);
	const codex = { ...options, owners: { 105: { session: ACTIVE } } };
	assert.equal(wakeups([resolved], codex).length, 1);
	assert.equal(checkWakeups([due], codex).length, 1);
});

test("a session taking an Issue over tells its owner before claiming it", () =>
	withDir((dir) => {
		const outer = process.env.CODEX_THREAD_ID;
		delete process.env.CODEX_THREAD_ID;
		try {
			writeFileSync(
				join(dir, "owners.json"),
				JSON.stringify({ 4666: { session: IDLE } }),
			);
			const queued = [];
			const send = (session, message) => queued.push([session, message]) > 0;
			// deliver step 3: notify while the owner is still the original one,
			// then claim; the other order would notify itself. The notice goes
			// to the original owner's inbox.
			assert.equal(
				notifyOwner(4666, "接手 #4666", {
					from: ACTIVE,
					dir,
					send,
					status: () => "idle",
				}).session,
				IDLE,
			);
			assert.deepEqual(
				takeNotices(IDLE, { dir }).map((item) => item.text),
				[`[来自会话 ${ACTIVE}，关于 #4666] 接手 #4666`],
			);
			assert.equal(own(4666, ACTIVE, { dir, force: true }).ok, true);
			assert.throws(
				() =>
					notifyOwner(4666, "接手 #4666", {
						from: ACTIVE,
						dir,
						send,
						status: () => "idle",
					}),
				/STATE_NOTIFY_SELF/,
			);
		} finally {
			if (outer !== undefined) process.env.CODEX_THREAD_ID = outer;
		}
	}));

test("a resolved blocker wakes the sessions that waited on it once", () =>
	withDir((dir) => {
		const at = (hours) => new Date(now.getTime() - hours * 3_600_000);
		// One blocker resolved by the patrol this round, one by a session two
		// hours ago, one a day and a half ago, and one still open.
		for (const [key, hours] of [
			["deploy-production", 0],
			["pr-60", 2],
			["deploy-p1", 36],
			["pr-61", null],
		]) {
			openBlocker(key, { agent: "releaser", issue: 103, dir, now: at(40) });
			openBlocker(key, { agent: "releaser", issue: 102, dir, now: at(40) });
			if (hours !== null)
				updateBlocker(key, {
					status: "resolved",
					conclusion: `${key} 已恢复`,
					dir,
					now: at(hours),
				});
		}
		const woken = () => {
			try {
				return JSON.parse(
					readFileSync(join(dir, "patrol", "woken.json"), "utf8"),
				);
			} catch {
				return {};
			}
		};
		const plan = () =>
			wakeups(listBlockers({ dir }), {
				owners: { 102: { session: ARCHIVED }, 103: { session: IDLE } },
				sessionStatus: (id) => sessionStatus(id, snapshot().sessions, now),
				woken: woken(),
				now,
			});
		const due = plan();
		assert.deepEqual(
			due.map((item) => [item.session, item.key, item.issues]).sort(),
			[
				[IDLE, "deploy-production", [103]],
				[IDLE, "pr-60", [103]],
			],
		);
		assert.match(
			due.find((item) => item.key === "pr-60").text,
			/卡点 pr-60 已解除（pr-60 已恢复）。本会话负责的 #103 在等它/,
		);

		const calls = [];
		const preview = wake(due, { dir, now, dryRun: true, run: () => true });
		assert.equal(preview.woken.length, 2);
		assert.deepEqual(woken(), {});
		assert.equal(plan().length, 2);

		let fail = true;
		const run = (session, text) => {
			calls.push([session, text]);
			return fail && text.includes("pr-60") ? "codex queue 退出码 1" : true;
		};
		const first = wake(plan(), { dir, now, run });
		assert.equal(calls.length, 2);
		assert.deepEqual(
			first.woken.map((item) => item.key),
			["deploy-production"],
		);
		assert.match(first.errors[0], /^wake pr-60 → .*codex queue 退出码 1$/);
		fail = false;
		const retry = wake(plan(), { dir, now, run });
		assert.deepEqual(
			retry.woken.map((item) => item.key),
			["pr-60"],
		);
		assert.deepEqual(plan(), []);
		assert.equal(calls.length, 3);

		// A dry run shows the wake-up a resolution in this round would cause.
		const preview2 = wakeups(
			withResolutions(
				listBlockers({ dir }),
				[{ key: "pr-61", conclusion: "巡检：PR 已 MERGED" }],
				now,
			),
			{
				owners: { 103: { session: IDLE } },
				sessionStatus: (id) => sessionStatus(id, snapshot().sessions, now),
				woken: woken(),
				now,
			},
		);
		assert.deepEqual(
			preview2.map((item) => item.key),
			["pr-61"],
		);
		assert.equal(
			listBlockers({ dir }).find((item) => item.key === "pr-61").status,
			"investigating",
		);
	}));

test("patrol closes a scoped production blocker only after a later successful deploy", () =>
	withDir((dir) => {
		const time = (second) => `2026-12-02T00:00:${second}Z`;
		const { record } = openBlocker("deploy-production", {
			agent: "releaser",
			dir,
			now,
			failureAttempt: "103/1",
			failureWindow: `${time(20)}/${time(21)}`,
		});
		const resolutions = (command, startedAt) =>
			evaluate(
				{
					...snapshot(),
					blockers: listBlockers({ dir }),
					deployStatus: () => ({
						status: "idle",
						active: [],
						findings: [],
						lastWrite: { run: 101, conclusion: "success" },
						settledWrite: { run: 101, command, startedAt },
					}),
				},
				now,
			).resolutions.filter(({ key }) => key === "deploy-production");
		assert.deepEqual(resolutions("deploy", time(15)), []);
		assert.deepEqual(resolutions("deploy", time(21)), []);
		assert.deepEqual(resolutions("rollback", time(25)), []);
		const [success] = resolutions("deploy", time(25));
		assert.equal(success.registration, record.registration);
		assert.equal(success.successStartedAt, time(25));
	}));

test("wake-ups skip sessions active since the resolution", () =>
	withDir((dir) => {
		const resolvedAt = new Date(now.getTime() - 2 * 3_600_000);
		for (const issue of [101, 103, 104])
			openBlocker("deploy-production", {
				agent: "releaser",
				issue,
				dir,
				now: new Date(now.getTime() - 5 * 3_600_000),
			});
		updateBlocker("deploy-production", {
			status: "resolved",
			conclusion: "已恢复",
			dir,
			now: resolvedAt,
		});
		const OTHER_OWNER = "55555555-5555-4555-8555-555555555555";
		const plan = () =>
			wakeups(listBlockers({ dir }), {
				owners: {
					101: { session: ACTIVE },
					103: { session: IDLE },
					104: { session: OTHER_OWNER },
				},
				sessionStatus: () => "idle",
				lastActive: (id) =>
					id === ACTIVE
						? resolvedAt.getTime() + 60_000
						: resolvedAt.getTime() - 60_000,
				now,
			}).map((item) => [item.session, item.issues]);
		// ACTIVE ran after the resolution, so only the two that stopped before it.
		assert.deepEqual(plan(), [
			[IDLE, [103]],
			[OTHER_OWNER, [104]],
		]);
	}));

test("Issues are read in one request, keeping a partial answer, and claim comments only when their count or update times change", () =>
	withDir((dir) => {
		const calls = [];
		const claim = {
			node_id: "IC_kwDOclaim1",
			body: "<!-- agent-claim:start -->\nClaimed-By-Session: b\nHandoff-From: a\n<!-- agent-claim:end -->",
			author_association: "MEMBER",
			user: { type: "User", id: 7, login: "x" },
			created_at: "2026-12-01T00:00:00Z",
			updated_at: "2026-12-01T00:00:00Z",
			html_url: "https://example.invalid",
		};
		const answer = JSON.stringify({
			data: {
				repository: {
					i4423: { __typename: "Issue", number: 4423, state: "CLOSED" },
					i4666: {
						__typename: "Issue",
						number: 4666,
						state: "OPEN",
						body: "body",
						createdAt: "2026-11-30T00:00:00Z",
						author: { __typename: "User", databaseId: 7 },
						comments: { totalCount: 2 },
					},
					i5254: { __typename: "PullRequest", number: 5254, state: "OPEN" },
					i5255: { __typename: "PullRequest", number: 5255, state: "MERGED" },
					i9999999: null,
				},
				claims: [{ id: claim.node_id, updatedAt: claim.updated_at }],
			},
			errors: [
				{
					type: "NOT_FOUND",
					path: ["repository", "i9999999"],
					message: "Could not resolve to an issue or pull request",
				},
			],
		});
		const run = (args) => {
			calls.push(args);
			if (args[1] === "graphql") {
				const error = new Error("gh: Could not resolve to an issue");
				error.stdout = Buffer.from(answer);
				throw error;
			}
			return JSON.stringify([[claim, { ...claim, body: "plain comment" }]]);
		};
		const read = readIssues([4666, 4423, "4666", 5254, 5255, 9999999, "x"], {
			run,
			dir,
		});
		assert.match(
			calls[0][3],
			/i4666:issueOrPullRequest\(number:4666\)\{__typename /,
		);
		assert.match(calls[0][3], /number state body createdAt author/);
		assert.doesNotMatch(calls[0][3], /number:x|i4666.*i4666/);
		assert.deepEqual(calls[1], [
			"api",
			"--paginate",
			"--slurp",
			"repos/AgoraIO-Extensions/agent-infra/issues/4666/comments?per_page=100",
		]);
		// 9999999 GitHub said does not resolve, so it counts as not open.
		assert.deepEqual(
			[...read.keys()].sort(),
			[4423, 4666, 5254, 5255, 9999999],
		);
		// Each answer says whether it is an Issue, a PR or missing, so a wait
		// on an Issue is met only by a closed Issue.
		assert.deepEqual(read.get(9999999), { open: false, type: "missing" });
		assert.deepEqual(read.get(4423), { open: false, type: "Issue" });
		assert.deepEqual(read.get(5254), { open: true, type: "PullRequest" });
		assert.deepEqual(read.get(5255), { open: false, type: "PullRequest" });
		assert.deepEqual(read.get(4666), {
			open: true,
			type: "Issue",
			issue: {
				body: "body",
				created_at: "2026-11-30T00:00:00Z",
				user: { type: "User", id: 7 },
			},
			comments: [
				{
					body: claim.body,
					id: claim.node_id,
					author_association: "MEMBER",
					user: { type: "User", id: 7 },
					created_at: claim.created_at,
					updated_at: claim.updated_at,
				},
			],
		});
		// The same comment count and update times reuse the cached claim
		// comments, which the next batch read checks by node ID; a fresh read
		// does not (a deleted comment and a new handoff keep the count).
		readIssues([4666], { run, dir });
		assert.equal(calls.filter((args) => args[1] !== "graphql").length, 1);
		assert.match(
			calls.at(-1)[3],
			/\}\} claims:nodes\(ids:\["IC_kwDOclaim1"\]\)\{\.\.\. on IssueComment\{id updatedAt\}\}\}$/,
		);
		readIssues([4666], { run, dir, fresh: true });
		assert.equal(calls.filter((args) => args[1] !== "graphql").length, 2);
		assert.deepEqual(
			[...readIssues([], { run: () => assert.fail("no call"), dir })],
			[],
		);
		assert.throws(
			() =>
				readIssues([1], {
					run: () => {
						const error = new Error(
							"Command failed: gh api graphql -f query=…",
						);
						error.stderr = "\nHTTP 502: Bad Gateway\n";
						throw error;
					},
					dir,
				}),
			/^Error: Issue 读取失败：HTTP 502: Bad Gateway$/,
		);
		// Many Issues are read 50 to a request.
		const sizes = [];
		readIssues(
			Array.from({ length: 120 }, (_, index) => index + 1),
			{
				run: (args) => {
					sizes.push(args[3].match(/issueOrPullRequest/g).length);
					return JSON.stringify({ data: { repository: {} } });
				},
				dir,
			},
		);
		assert.deepEqual(sizes, [50, 50, 20]);
		// An error body is not an answer: nothing may be treated as closed.
		for (const body of [
			{ message: "Server Error" },
			{ data: null, errors: [{ type: "RATE_LIMITED" }] },
		])
			assert.throws(
				() =>
					readIssues([1], {
						run: () => {
							const error = new Error("gh: HTTP 502");
							error.stdout = Buffer.from(JSON.stringify(body));
							throw error;
						},
						dir,
					}),
				/Issue 状态读取失败/,
			);
	}));

test("wake-ups are queued through codex on the Desktop control socket", () =>
	withDir((home) => {
		const bin = join(home, "fake-codex");
		const log = join(home, "args.txt");
		writeFileSync(
			bin,
			`#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n[ "$3" = bad ] && { echo 'no rollout' >&2; exit 1; }\nexit 0\n`,
		);
		chmodSync(bin, 0o755);
		const run = codexQueue({ home, bin });
		assert.equal(run("thread-1", "巡检：卡点已解除"), true);
		assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
			"queue",
			"--thread",
			"thread-1",
			"--resume",
			"--message",
			"巡检：卡点已解除",
		]);
		const control = join(home, "app-server-control");
		mkdirSync(control);
		writeFileSync(join(home, "app.sock"), "");
		symlinkSync(
			join(home, "app.sock"),
			join(control, "app-server-control.sock"),
		);
		run("thread-1", "x");
		assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").slice(-2), [
			"--remote",
			`unix://${realpathSync(join(home, "app.sock"))}`,
		]);
		assert.equal(run("bad", "x"), "codex queue 退出码 1：no rollout");
	}));

// #5473: with the control socket a dangling symbolic link, `codex queue` runs
// without `--remote`, queues the message, warns that it could not resume the
// thread and exits 0. A Codex Desktop root thread is then opened once through
// its deep link; any other thread is left unresumed.
test("a wake-up codex queue queued without resuming the thread is told apart, and only a Desktop root thread is opened through its deep link", () =>
	withDir((home) => {
		const bin = join(home, "fake-codex");
		const log = join(home, "args.txt");
		writeFileSync(
			bin,
			`#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\necho "Warning: message was queued, but could not resume thread $3: start a local daemon or specify a server with --remote" >&2\necho "Queued message 6f1d2c3e for thread $3."\nexit 0\n`,
		);
		chmodSync(bin, 0o755);
		const links = join(home, "links.txt");
		// A fake `open` that records the link, and one that also fails.
		const fakeOpen = (name, fail) => {
			const path = join(home, name);
			writeFileSync(
				path,
				`#!/bin/sh\nprintf '%s\\n' "$1" >> '${links}'\n${fail ? "echo 'no handler' >&2; exit 1" : "exit 0"}\n`,
			);
			chmodSync(path, 0o755);
			return path;
		};
		const opener = fakeOpen("fake-open", false);
		const failing = fakeOpen("fake-open-fails", true);
		const control = join(home, "app-server-control");
		mkdirSync(control);
		symlinkSync(
			join(home, "gone.sock"),
			join(control, "app-server-control.sock"),
		);
		const warning =
			"Warning: message was queued, but could not resume thread thread-1: start a local daemon or specify a server with --remote";
		const opened = () =>
			readFileSync(links, { encoding: "utf8", flag: "a+" })
				.split("\n")
				.filter(Boolean);
		// A thread that is not a Codex Desktop root thread gets no deep link.
		const cli = codexQueue({
			home,
			bin,
			desktop: () => false,
			open: codexOpen({ bin: opener }),
		});
		assert.deepEqual(cli("thread-1", "x"), { unresumed: warning });
		assert.equal(readFileSync(log, "utf8").includes("--remote"), false);
		assert.deepEqual(opened(), []);
		const desktop = (open) =>
			codexQueue({ home, bin, desktop: () => true, open });
		assert.deepEqual(desktop(codexOpen({ bin: opener }))("thread-1", "x"), {
			opened: true,
		});
		assert.deepEqual(opened(), ["codex://threads/thread-1"]);
		assert.deepEqual(desktop(codexOpen({ bin: failing }))("thread-1", "x"), {
			unresumed: `${warning}；深链接 codex://threads/thread-1 未能打开（${failing} 退出码 1：no handler）`,
		});
		assert.equal(opened().length, 2);

		// The thread's client is the originator in its rollout's session_meta;
		// a subagent thread Desktop spawned is not a root thread.
		const rollout = (name, payload) => {
			const path = join(home, `${name}.jsonl`);
			writeFileSync(
				path,
				`${JSON.stringify({ type: "session_meta", payload: { id: name, base_instructions: { text: "x".repeat(200_000) }, ...payload } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "task_started" } })}\n`,
			);
			return path;
		};
		assert.equal(
			desktopThread(
				rollout("desktop", { originator: "Codex Desktop", source: "vscode" }),
			),
			true,
		);
		assert.equal(
			desktopThread(
				rollout("subagent", {
					originator: "Codex Desktop",
					source: { subagent: { thread_spawn: { parent_thread_id: "p" } } },
				}),
			),
			false,
		);
		assert.equal(
			desktopThread(
				rollout("tui", { originator: "codex-tui", source: "vscode" }),
			),
			false,
		);
		writeFileSync(join(home, "empty.jsonl"), "");
		assert.equal(desktopThread(join(home, "empty.jsonl")), false);
		assert.equal(desktopThread(join(home, "missing.jsonl")), false);
		assert.equal(desktopThread(undefined), false);
	}));

test("prompt submit and stop hooks inject unread notices once", async () =>
	withDir(async (dir) => {
		const cwd = process.cwd();
		const hook = (payload) =>
			handle({ session_id: ACTIVE, cwd, ...payload }, { dir, rules: () => "" });
		addNotice(
			ACTIVE,
			{
				key: "pr-1",
				state: "stale-draft",
				text: "PR #1：Draft 已 13 小时没有动静。",
			},
			{ dir, now },
		);
		const prompt = await hook({ hook_event_name: "UserPromptSubmit" });
		assert.equal(prompt.hookSpecificOutput.hookEventName, "UserPromptSubmit");
		assert.match(prompt.hookSpecificOutput.additionalContext, /PR #1：Draft/);
		assert.equal(await hook({ hook_event_name: "UserPromptSubmit" }), null);
		addNotice(
			ACTIVE,
			{ key: "disk", state: "low", text: "磁盘：剩余 31 GiB。" },
			{ dir, now },
		);
		// A repeated Stop does not ask again for its own checks, but injects a
		// notice that arrived during the extra round.
		const again = await hook({
			hook_event_name: "Stop",
			stop_hook_active: true,
		});
		assert.equal(again.decision, "block");
		assert.match(again.reason, /磁盘：剩余 31 GiB/);
		assert.equal(
			await hook({ hook_event_name: "Stop", stop_hook_active: true }),
			null,
		);
		addNotice(
			ACTIVE,
			{ key: "disk", state: "low", text: "磁盘：剩余 30 GiB。" },
			{ dir, now },
		);
		const stop = await hook({
			hook_event_name: "Stop",
			stop_hook_active: false,
		});
		assert.equal(stop.decision, "block");
		assert.match(stop.reason, /磁盘：剩余 30 GiB/);
		assert.equal(
			await hook({ hook_event_name: "Stop", stop_hook_active: false }),
			null,
		);
		addNotice(
			IDLE,
			{ key: "disk", state: "low", text: "磁盘：剩余 31 GiB。" },
			{ dir, now },
		);
		assert.equal(
			await hook({ hook_event_name: "Stop", session_id: IDLE, cwd: tmpdir() }),
			null,
		);
		assert.equal(takeNotices(IDLE, { dir }).length, 1);
	}));

test("Codex sessions are found by rollout file, and idle or archived ones are told apart", () =>
	withDir((home) => {
		const day = join(home, "sessions", "2026", "12", "02");
		mkdirSync(day, { recursive: true });
		mkdirSync(join(home, "archived_sessions"));
		const active = join(day, `rollout-2026-12-02T10-00-00-${ACTIVE}.jsonl`);
		const idle = join(day, `rollout-2026-12-01T01-00-00-${IDLE}.jsonl`);
		writeFileSync(active, "{}\n");
		writeFileSync(idle, "{}\n");
		writeFileSync(
			join(
				home,
				"archived_sessions",
				`rollout-2026-11-30T01-00-00-${ARCHIVED}.jsonl`,
			),
			"{}\n",
		);
		utimesSync(active, now, now);
		const old = new Date(now.getTime() - 30 * 3_600_000);
		utimesSync(idle, old, old);
		// A continued thread keeps its first file and writes later segments as
		// `<thread>_<segment>.jsonl`; older segments may be compressed.
		const CONTINUED = "55555555-5555-4555-8555-555555555555";
		const SEGMENT = "66666666-6666-4666-8666-666666666666";
		const first = join(day, `rollout-2026-11-20T01-00-00-${CONTINUED}.jsonl`);
		const zst = join(
			day,
			`rollout-2026-11-21T01-00-00-${CONTINUED}_${SEGMENT}.jsonl.zst`,
		);
		const latest = join(
			day,
			`rollout-2026-11-22T01-00-00-${CONTINUED}_${SEGMENT}.jsonl`,
		);
		for (const path of [first, zst, latest]) writeFileSync(path, "{}\n");
		utimesSync(first, old, old);
		utimesSync(zst, old, old);
		utimesSync(latest, now, now);
		const COMPRESSED = "77777777-7777-4777-8777-777777777777";
		const packed = join(
			day,
			`rollout-2026-11-23T01-00-00-${COMPRESSED}.jsonl.zst`,
		);
		writeFileSync(packed, "{}\n");
		utimesSync(packed, old, old);
		writeFileSync(
			join(
				home,
				"archived_sessions",
				`rollout-2026-11-19T01-00-00-${CONTINUED}.jsonl`,
			),
			"{}\n",
		);
		const sessions = codexSessions(home);
		assert.equal(sessionStatus(ACTIVE, sessions, now), "active");
		assert.equal(sessionStatus(IDLE, sessions, now), "idle");
		assert.equal(sessionStatus(ARCHIVED, sessions, now), "gone");
		assert.equal(sessionStatus(CONTINUED, sessions, now), "active");
		assert.equal(sessionStatus(SEGMENT, sessions, now), "gone");
		assert.equal(sessionStatus(COMPRESSED, sessions, now), "idle");
		assert.equal(
			sessionStatus("44444444-4444-4444-8444-444444444444", sessions, now),
			"gone",
		);
		assert.equal(sessionStatus("sess_kiro-1", sessions, now), "unknown");
		assert.equal(sessionStatus(null, sessions, now), "missing");
	}));

test("a session is active while its hooks renew its lease, and idle two hours after its last hook", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-lease-"));
	try {
		const home = join(dir, "codex");
		const state = join(dir, "state");
		const day = join(home, "sessions", "2026", "12", "07");
		mkdirSync(day, { recursive: true });
		mkdirSync(state);
		const OLD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const NEW = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const at = (hours) => new Date(now.getTime() + hours * 3_600_000);
		const rollout = (id) =>
			join(day, `rollout-2026-12-07T00-00-00-${id}.jsonl`);
		const turnEvent = (type, when) =>
			JSON.stringify({
				timestamp: when.toISOString(),
				type: "event_msg",
				payload: { type },
			});
		writeFileSync(
			rollout(OLD),
			`${turnEvent("task_started", at(-12.5))}\n${turnEvent("task_complete", at(-12))}\n`,
		);
		utimesSync(rollout(OLD), at(-12), at(-12));
		writeFileSync(rollout(NEW), "{}\n");
		utimesSync(rollout(NEW), at(0), at(0));
		writeFileSync(
			join(state, "owners.json"),
			JSON.stringify({ 4425: { session: OLD }, 4539: { session: NEW } }),
		);
		const status = (issue, when) =>
			ownerStatus(issue, { dir: state, home, now: when }).status;
		// 2026-12-07 00:10Z: the owner of #4425 had not run a turn for 12 hours
		// but its rollout was under a day old, so a new session deferred to it.
		assert.equal(status(4425, now), "idle");
		// Before any lease exists, a queued message that writes its rollout
		// still leaves it idle: its last turn event is 12 hours old, even when
		// more than 1 MiB of queued records follow it.
		const queued = JSON.stringify({
			type: "response_item",
			payload: { type: "message", text: "q".repeat(1000) },
		});
		appendFileSync(
			rollout(OLD),
			`${Array.from({ length: 1500 }, () => queued).join("\n")}\n`,
		);
		utimesSync(rollout(OLD), at(0), at(0));
		assert.equal(status(4425, now), "idle");
		// A rollout without any turn event gives no reliable time: idle.
		writeFileSync(rollout(OLD), `${queued}\n`);
		utimesSync(rollout(OLD), at(0), at(0));
		assert.equal(status(4425, now), "idle");
		// Notices do not renew its lease.
		addNotice(OLD, { key: "n", state: "x", text: "状态" }, { dir: state, now });
		assert.equal(status(4425, now), "idle");
		// Every hook event renews the lease; its time is the last hook's.
		const hook = (event, when) =>
			handle(
				{ hook_event_name: event, session_id: NEW, cwd: process.cwd() },
				{ dir: state, rules: () => "", now: when },
			);
		await hook("UserPromptSubmit", at(0));
		await hook("PreToolUse", at(0.02));
		await hook("Stop", at(0.04));
		assert.equal(readLeases({ dir: state })[NEW], utcNow(at(0.04)));
		const minutes = (value) => at(0.04 + value / 60);
		assert.equal(status(4539, minutes(117)), "active");
		assert.equal(status(4539, minutes(LEASE_HOURS * 60)), "active");
		assert.equal(status(4539, minutes(LEASE_HOURS * 60 + 1)), "idle");
		// Once leases exist, a queued message that writes the old thread's
		// rollout leaves it idle: only its own hooks renew it.
		utimesSync(rollout(OLD), at(0.05), at(0.05));
		assert.equal(status(4425, at(0.05)), "idle");
		// A Kiro session renews its own lease from the command line.
		const kiro = "sess_kiro-1";
		const cli = (...args) =>
			execFileSync(
				process.execPath,
				["scripts/dev-agents/state.mjs", ...args],
				{
					encoding: "utf8",
					env: {
						...process.env,
						DEV_AGENTS_STATE_DIR: state,
						CODEX_HOME: home,
					},
				},
			);
		const sessions = () => withLeases(new Map(), readLeases({ dir: state }));
		assert.equal(sessionStatus(kiro, sessions(), now), "unknown");
		assert.match(cli("renew", "--session", kiro), /"renewed":true/);
		const renewed = Date.parse(readLeases({ dir: state })[kiro]);
		const later = (hours) => new Date(renewed + hours * 3_600_000);
		assert.equal(sessionStatus(kiro, sessions(), later(0)), "active");
		assert.equal(
			sessionStatus(kiro, sessions(), later(LEASE_HOURS + 0.1)),
			"idle",
		);
		// On day 8 another session renews; the Kiro session still owning an
		// Issue keeps its expired lease and reads idle, not unknown.
		renewLease(NEW, { dir: state, now: later(24 * 8) });
		assert.equal(sessionStatus(kiro, sessions(), later(24 * 8)), "idle");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("GitHub status separates bad credentials, empty quota and network errors", () => {
	const fail = (message) => () => {
		const error = new Error("Command failed: gh api rate_limit");
		error.stderr = message;
		throw error;
	};
	assert.deepEqual(githubStatus(fail("HTTP 401: Bad credentials")), {
		error: "auth",
	});
	const quota = githubStatus(() =>
		JSON.stringify({
			resources: {
				core: { remaining: 0, reset: 1796216400 },
				graphql: { remaining: 10, reset: 1796216000 },
			},
		}),
	);
	assert.equal(quota.error, "quota");
	assert.equal(quota.reset, "2026-12-02T13:00:00Z");
	assert.deepEqual(
		githubStatus(() =>
			JSON.stringify({ resources: { core: { remaining: 9 } } }),
		),
		{},
	);
	let calls = 0;
	const network = githubStatus(() => {
		calls += 1;
		return fail("LibreSSL SSL_connect: SSL_ERROR_SYSCALL")();
	});
	assert.equal(network.error, "network");
	assert.equal(calls, 3);
});

test("superseded markers are read from English and Chinese text", () => {
	assert.equal(supersededBy(["Superseded by #12"]), 12);
	assert.equal(supersededBy(["", "本 PR 已被 #34 取代"]), 34);
	assert.equal(supersededBy(["改由 PR #56 交付"]), 56);
	assert.equal(supersededBy(["Supersedes #78"]), null);
});

const BLOCKED = "88888888-8888-4888-8888-888888888888";
const LOST = "99999999-9999-4999-8999-999999999999";
const blockedTurn = (message) =>
	JSON.stringify({
		timestamp: hoursAgo(0),
		type: "event_msg",
		payload: { type: "task_complete", error: { message } },
	});

test("a session whose last turn ended with the service block is blocked", () =>
	withDir((home) => {
		const day = join(home, "sessions", "2026", "12", "05");
		mkdirSync(day, { recursive: true });
		const path = join(day, `rollout-2026-12-05T01-00-00-${BLOCKED}.jsonl`);
		const block =
			"unexpected status 403 Forbidden: 该会话已被网络安全策略屏蔽，请开启新会话 / This session is blocked by cyber policy";
		writeFileSync(
			path,
			[
				blockedTurn(null),
				'{"type":"event_msg","payload":{"type":"task_started"}}',
				blockedTurn(block),
				'{"type":"response_item","payload":{"type":"message","text":"task_complete"}}',
				"",
			].join("\n"),
		);
		const sessions = codexSessions(home);
		assert.equal(sessions.get(BLOCKED).path, path);
		assert.equal(sessionBlocked(path), true);
		sessions.get(BLOCKED).blocked = sessionBlocked(path);
		assert.equal(sessionStatus(BLOCKED, sessions, now), "blocked");

		// A later turn that finished normally clears it, and a single flagged
		// request does not block the session.
		writeFileSync(path, `${blockedTurn(block)}\n${blockedTurn(null)}\n`, {
			flag: "w",
		});
		assert.equal(sessionBlocked(path), false);
		writeFileSync(
			path,
			`${blockedTurn("This content was flagged for possible cybersecurity risk.")}\n`,
		);
		assert.equal(sessionBlocked(path), false);
		assert.equal(sessionBlocked(`${path}.zst`), false);
		// Only the tail is read; a line cut at its start is skipped.
		assert.equal(
			sessionBlocked(path, () => `ted"}}\n${blockedTurn(block)}\n`),
			true,
		);
	}));

test("a lost owner gets one takeover request with the prompt to continue", () => {
	const owners = {
		101: { session: ACTIVE },
		102: { session: ARCHIVED },
		105: { session: LOST },
		106: { session: LOST },
	};
	const statuses = {
		[ACTIVE]: "active",
		[ARCHIVED]: "gone",
		[LOST]: "gone",
	};
	const options = {
		sessionStatus: (id) => statuses[id],
		objective: (id) =>
			id === LOST
				? "[$deliver](/w/.agents/skills/deliver/SKILL.md) #4664"
				: null,
		checkout: "/repo",
		now,
	};
	const first = takeovers(owners, options);
	assert.deepEqual(first.findings, []);
	assert.deepEqual(Object.keys(first.requests).sort(), [ARCHIVED, LOST]);
	const request = first.requests[LOST];
	assert.deepEqual(request.issues, [105, 106]);
	assert.equal(request.reason, "gone");
	assert.equal(request.listedAt, utcNow(now));
	assert.equal(
		request.prompt,
		takeoverPrompt({
			session: LOST,
			reason: "gone",
			issues: [105, 106],
			objective: "[$deliver](/w/.agents/skills/deliver/SKILL.md) #4664",
			checkout: "/repo",
		}),
	);
	assert.match(
		request.prompt,
		/^\[\$deliver\]\(\/repo\/\.agents\/skills\/deliver\/SKILL\.md\) 接替会话 9{8}/,
	);
	assert.match(request.prompt, /已归档或找不到，不能再推进/);
	assert.match(request.prompt, /#105、#106/);
	assert.match(
		request.prompt,
		/```text\n\[\$deliver\]\(\/w\/\.agents\/skills\/deliver\/SKILL\.md\) #4664\n```/,
	);
	assert.match(
		request.prompt,
		/Handoff-From` 填 §5\.3 计算出的当前认领会话，通常是 9{8}/,
	);
	assert.match(
		request.prompt,
		/state\.mjs own <Issue 编号> --session <本会话 ID> --force/,
	);
	// Without a goal the objective falls back to delivering the Issues.
	assert.match(
		first.requests[ARCHIVED].prompt,
		/已归档或找不到[\s\S]*```text\n\[\$deliver\]\(\/repo\/\.agents\/skills\/deliver\/SKILL\.md\) 推进 #102 直到关闭\n```/,
	);

	// Still waiting: the request is kept as it was listed.
	const later = new Date(now.getTime() + 30 * 60_000);
	const second = takeovers(owners, {
		...options,
		previous: first.requests,
		now: later,
	});
	assert.equal(second.requests[LOST].listedAt, utcNow(now));
	assert.deepEqual(second.findings, []);
});

test("a takeover not taken up in time, or repeated within a day, goes to a human", () =>
	withDir((dir) => {
		const statuses = { [LOST]: "gone", [ACTIVE]: "active" };
		const options = {
			sessionStatus: (id) => statuses[id],
			checkout: "/repo",
		};
		const owners = { 105: { session: LOST } };
		const listed = takeovers(owners, { ...options, now });
		mkdirSync(join(dir, "patrol"), { recursive: true });
		const path = join(dir, "patrol", "takeover.json");
		writeFileSync(path, JSON.stringify(listed.requests));
		// The heartbeat gets the timeout after the grace period to open it.
		const early = new Date(now.getTime() + TAKEOVER_TIMEOUT_MINUTES * 60_000);
		assert.deepEqual(
			takeovers(owners, { ...options, previous: listed.requests, now: early })
				.findings,
			[],
		);
		const late = new Date(
			now.getTime() +
				(TAKEOVER_GRACE_MINUTES + TAKEOVER_TIMEOUT_MINUTES) * 60_000,
		);
		const unopened = takeovers(owners, {
			...options,
			previous: listed.requests,
			now: late,
		});
		assert.deepEqual(
			unopened.findings.map((item) => [item.key, item.state, item.human]),
			[[`takeover-${LOST}`, "unopened", true]],
		);
		assert.match(
			unopened.findings[0].text,
			/没有开出对话（#105）.*create_thread/,
		);

		const marked = markTakeover(LOST, "thread-1", { dir, now: late });
		assert.equal(marked.thread, "thread-1");
		assert.equal(marked.dispatchedAt, utcNow(late));
		assert.throws(
			() => markTakeover(ACTIVE, "thread-2", { dir, now }),
			/没有会话/,
		);
		assert.throws(() => markTakeover(LOST, "", { dir, now }), /threadId/);
		const dispatched = JSON.parse(readFileSync(path, "utf8"));
		const waiting = takeovers(owners, {
			...options,
			previous: dispatched,
			now: late,
		});
		assert.deepEqual(waiting.findings, []);
		const stalled = takeovers(owners, {
			...options,
			previous: dispatched,
			now: new Date(late.getTime() + TAKEOVER_TIMEOUT_MINUTES * 60_000),
		});
		assert.equal(stalled.findings[0].state, "stalled:thread-1");
		assert.match(
			stalled.findings[0].text,
			/接替对话 thread-1 开出 60 分钟后仍未接手 #105/,
		);

		// The replacement claims the Issue: the request completes and stays as
		// history, so losing the replacement too goes to a human.
		const claimed = takeovers(
			{ 105: { session: ACTIVE } },
			{ ...options, previous: dispatched, now: late },
		);
		assert.deepEqual(claimed.findings, []);
		assert.equal(claimed.requests[LOST].completedAt, utcNow(late));
		statuses[ACTIVE] = "gone";
		const again = takeovers(
			{ 105: { session: ACTIVE } },
			{ ...options, previous: claimed.requests, now: late },
		);
		assert.deepEqual(Object.keys(again.requests), [LOST]);
		assert.deepEqual(
			again.findings.map((item) => [item.key, item.state]),
			[[`takeover-${ACTIVE}`, "repeat"]],
		);
		writeFileSync(path, JSON.stringify(claimed.requests));
		assert.throws(
			() => markTakeover(LOST, "thread-3", { dir, now }),
			/没有会话/,
		);
		// After a day the history is dropped and a new takeover is allowed.
		const nextDay = new Date(late.getTime() + 25 * 3_600_000);
		const fresh = takeovers(
			{ 105: { session: ACTIVE } },
			{ ...options, previous: claimed.requests, now: nextDay },
		);
		assert.deepEqual(Object.keys(fresh.requests), [ACTIVE]);
		assert.deepEqual(fresh.findings, []);
	}));

test("findings for a blocked or replaced owner do not reach the user one by one", () => {
	const base = snapshot();
	const blocked = {
		...base,
		owners: { ...base.owners, 101: { session: BLOCKED } },
		sessions: new Map([
			...base.sessions,
			[BLOCKED, { archived: false, mtimeMs: now.getTime(), blocked: true }],
		]),
		pulls: [
			pull(2, { mergeable: "CONFLICTING", body: "Refs #102" }),
			pull(6, { mergeable: "CONFLICTING" }),
		],
		blockers: [{ key: "pr-50", kind: "pr", status: "located", waiting: [101] }],
		deployTargets: [],
	};
	const before = Object.fromEntries(
		evaluate(blocked, now).findings.map((item) => [item.key, item]),
	);
	// The blocked owner is reported once elsewhere; its PR stays quiet.
	assert.equal(before["pr-6"].state, "base");
	assert.equal(before["pr-6"].human, false);
	assert.deepEqual(before["pr-6"].sessions, []);
	assert.equal(before["pr-50"].human, false);
	// An archived owner without a takeover is recorded, not sent to the user.
	assert.equal(before["pr-2"].state, "base,owner-gone");
	assert.equal(before["pr-2"].human, false);
	assert.deepEqual(before["pr-2"].sessions, []);

	const replacing = Object.fromEntries(
		evaluate({ ...blocked, takingOver: new Set([ARCHIVED]) }, now).findings.map(
			(item) => [item.key, item],
		),
	);
	assert.equal(replacing["pr-2"].state, "base,owner-replacing");
	assert.match(replacing["pr-2"].text, /巡检已安排新会话接替/);
	assert.equal(replacing["pr-2"].human, false);
});

test("a launchd CODEX_CLI_PATH is reported to a human only", () => {
	const answer =
		(stdout, status = 0) =>
		() => ({ status, stdout });
	assert.equal(
		launchdCodexCliPath(answer("/opt/bridge/codex\n"), "darwin"),
		"/opt/bridge/codex",
	);
	assert.equal(launchdCodexCliPath(answer("\n"), "darwin"), "");
	assert.equal(launchdCodexCliPath(answer("", 1), "darwin"), undefined);
	assert.equal(launchdCodexCliPath(answer("/x"), "linux"), undefined);

	const quiet = { ...snapshot(), pulls: [], blockers: [], deployTargets: [] };
	const set = evaluate({ ...quiet, codexCliPath: "/opt/bridge/codex" }, now);
	const bridge = set.findings.find((item) => item.key === "codex-bridge");
	assert.equal(bridge.human, true);
	assert.deepEqual(bridge.sessions, []);
	assert.match(
		bridge.text,
		/CODEX_CLI_PATH=\/opt\/bridge\/codex.*launchctl unsetenv CODEX_CLI_PATH/,
	);
	assert.ok(set.evaluated.includes("codex-bridge"));
	const clear = evaluate({ ...quiet, codexCliPath: "" }, now);
	assert.equal(
		clear.findings.some((item) => item.key === "codex-bridge"),
		false,
	);
	assert.ok(clear.evaluated.includes("codex-bridge"));
	assert.equal(evaluate(quiet, now).evaluated.includes("codex-bridge"), false);
});

test("a thread goal is read from the newest goals database", async () => {
	const home = mkdtempSync(join(tmpdir(), "dev-agents-goals-"));
	try {
		const { DatabaseSync } = await import("node:sqlite");
		for (const [name, objective] of [
			["goals_1.sqlite", "old"],
			["goals_2.sqlite", "current"],
		]) {
			const db = new DatabaseSync(join(home, name));
			db.exec(
				"CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY, objective TEXT NOT NULL)",
			);
			db.prepare("INSERT INTO thread_goals VALUES (?, ?)").run(
				BLOCKED,
				objective,
			);
			db.close();
		}
		assert.equal(await threadObjective(home, BLOCKED), "current");
		assert.equal(await threadObjective(home, ACTIVE), null);
		assert.equal(await threadObjective(join(home, "missing"), BLOCKED), null);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a completed takeover is not reopened within a day, even for the same session", () => {
	// Routing holds open Issues only, so a closed Issue has no owner entry.
	const owners = { 105: { session: LOST } };
	const options = {
		sessionStatus: () => "gone",
		checkout: "/repo",
	};
	const listed = takeovers(owners, { ...options, now }).requests;
	listed[LOST] = {
		...listed[LOST],
		dispatchedAt: utcNow(now),
		thread: "thread-1",
	};
	// The Issue closes, so the request completes.
	const closed = takeovers(
		{},
		{
			...options,
			previous: listed,
			now,
		},
	).requests;
	assert.equal(closed[LOST].completedAt, utcNow(now));
	// Reopened within a day: a human is told every round, the history stays
	// and no second request is listed.
	let previous = closed;
	for (const hours of [1, 2, 23]) {
		const at = new Date(now.getTime() + hours * 3_600_000);
		const round = takeovers(owners, { ...options, previous, now: at });
		assert.deepEqual(
			round.findings.map((item) => item.state),
			["repeat"],
		);
		assert.equal(round.requests[LOST].completedAt, utcNow(now));
		assert.equal(round.requests[LOST].thread, "thread-1");
		previous = round.requests;
	}
	const after = takeovers(owners, {
		...options,
		previous,
		now: new Date(now.getTime() + 25 * 3_600_000),
	});
	assert.deepEqual(after.findings, []);
	assert.equal(after.requests[LOST].completedAt, undefined);
	assert.equal(after.requests[LOST].dispatchedAt, undefined);
});

test("an Issue or blocker wait is met only when GitHub or the state confirms it", () => {
	const quiet = { ...snapshot(), pulls: [], deployTargets: [] };
	const waitFor = (key, wait) => ({
		key,
		kind: "global",
		status: "waiting",
		claimedAt: hoursAgo(1),
		updatedAt: hoursAgo(1),
		waiting: [101],
		wait,
	});
	const blockers = [
		waitFor("closed", { kind: "issue", issue: 11 }),
		waitFor("missing", { kind: "issue", issue: 12 }),
		waitFor("pull", { kind: "issue", issue: 13 }),
		waitFor("unread", { kind: "issue", issue: 14 }),
		waitFor("open", { kind: "issue", issue: 15 }),
		waitFor("after-done", { kind: "blocker", key: "done" }),
		waitFor("after-gone", { kind: "blocker", key: "gone" }),
		{ ...waitFor("done", { kind: "event" }), status: "resolved" },
	];
	const reads = new Map([
		[11, { open: false, type: "Issue" }],
		[12, { open: false, type: "missing" }],
		[13, { open: false, type: "PullRequest" }],
		[15, { open: true, type: "Issue" }],
	]);
	const { resolutions, errors } = evaluate(
		{ ...quiet, blockers, issueRead: (issue) => reads.get(issue) },
		now,
	);
	assert.deepEqual(
		resolutions.map((item) => item.key),
		["closed", "after-done"],
	);
	for (const [key, reason] of [
		["missing", /#12 不存在/],
		["pull", /#13 是 PR/],
		["unread", /#14 本轮没有读到/],
		["after-gone", /卡点 gone 不存在/],
	])
		assert.ok(
			errors.some(
				(error) => error.startsWith(`${key}: `) && reason.test(error),
			),
			`${key}: ${errors.join(" | ")}`,
		);
	// Each resolution names the registration it was about.
	assert.equal(resolutions[0].updatedAt, hoursAgo(1));
	assert.deepEqual(resolutions[0].wait, { kind: "issue", issue: 11 });
});

test("a blocker declared again after the patrol read it keeps its new condition", () =>
	withDir((dir) => {
		// Both registrations fall within one second, which updatedAt cannot
		// tell apart.
		const second = new Date(Math.floor(now.getTime() / 1000) * 1000);
		openBlocker("wait-a", {
			agent: "main",
			issue: 101,
			wait: "issue:11",
			dir,
			now: new Date(second.getTime() + 100),
		});
		const [read] = listBlockers({ dir });
		// The session declares a new condition before the patrol writes.
		openBlocker("wait-a", {
			agent: "main",
			issue: 101,
			wait: "issue:12",
			dir,
			now: new Date(second.getTime() + 900),
		});
		const [kept] = listBlockers({ dir });
		assert.equal(kept.updatedAt, read.updatedAt);
		assert.equal(
			updateBlocker("wait-a", {
				status: "resolved",
				conclusion: "巡检：Issue #11 已关闭",
				expect: { updatedAt: read.updatedAt, wait: read.wait },
				dir,
				now,
			}),
			null,
		);
		assert.equal(listBlockers({ dir })[0].status, "waiting");
		assert.deepEqual(listBlockers({ dir })[0].wait, {
			kind: "issue",
			issue: 12,
		});
		// Declared again a minute later with the same condition, it is a new
		// registration as well.
		openBlocker("wait-a", {
			agent: "main",
			issue: 101,
			wait: "issue:12",
			dir,
			now: new Date(second.getTime() + 60_000),
		});
		assert.equal(
			updateBlocker("wait-a", {
				status: "resolved",
				conclusion: "巡检：Issue #12 已关闭",
				expect: { updatedAt: kept.updatedAt, wait: kept.wait },
				dir,
				now,
			}),
			null,
		);
		// Unchanged since the read, the result is written.
		const [latest] = listBlockers({ dir });
		assert.equal(
			updateBlocker("wait-a", {
				status: "resolved",
				conclusion: "巡检：Issue #12 已关闭",
				expect: { updatedAt: latest.updatedAt, wait: latest.wait },
				dir,
				now,
			}).status,
			"resolved",
		);
	}));

test("wait reads run once per round, a failed one too, and stop after a 401 or an exhausted quota", () => {
	const reads = roundReads();
	let calls = 0;
	const fetch = () => {
		calls += 1;
		return "sha";
	};
	assert.equal(reads.read("pulls/57", fetch), "sha");
	assert.equal(reads.read("pulls/57", fetch), "sha");
	assert.equal(calls, 1);
	// A failed read is not sent again in the round.
	const missing = () => {
		calls += 1;
		throw new Error("HTTP 404: Not Found");
	};
	assert.throws(() => reads.read("compare/a...b", missing), /404/);
	assert.throws(() => reads.read("compare/a...b", missing), /404/);
	assert.equal(calls, 2);
	const unauthorized = () => {
		calls += 1;
		throw Object.assign(new Error("Command failed: gh api"), {
			stderr: "HTTP 401: Bad credentials",
		});
	};
	assert.throws(() => reads.read("pulls/58", unauthorized), /Command failed/);
	assert.throws(() => reads.read("pulls/59", fetch), /GitHub 读取本轮已停止/);
	assert.equal(calls, 3);
	// Any other error does not stop a round.
	const other = roundReads();
	assert.throws(
		() =>
			other.read("compare/a...b", () => {
				throw new Error("HTTP 404: Not Found");
			}),
		/404/,
	);
	assert.equal(
		other.read("pulls/60", () => "ok"),
		"ok",
	);
	const quota = roundReads();
	assert.throws(() =>
		quota.read("pulls/61", () => {
			throw Object.assign(new Error("Command failed"), {
				stderr: "API rate limit exceeded for user",
			});
		}),
	);
	assert.throws(() => quota.read("pulls/62", () => "x"), /本轮已停止/);
});

test("only a person's task goes to the user, and an older one goes back to its owner", () => {
	const quiet = { ...snapshot(), pulls: [], deployTargets: [] };
	const user = {
		key: "human-4455",
		kind: "global",
		status: "waiting",
		claimedAt: hoursAgo(1),
		updatedAt: hoursAgo(1),
		waiting: [101],
		wait: { kind: "person" },
		ask: {
			who: "user",
			action: "确认 c7 三步批次",
			reason: "identity",
			...ASK_FIELDS,
		},
	};
	const external = {
		...user,
		key: "human-4564",
		waiting: [103],
		ask: {
			who: "Relay 网关运行方",
			action: "查两段请求的上游耗时",
			reason: "external",
			...ASK_FIELDS,
		},
	};
	const older = {
		key: "human-4988",
		kind: "global",
		status: "waiting",
		claimedAt: hoursAgo(30),
		waiting: [101],
		conclusion: "等用户登录 RAM",
	};
	const custom = {
		key: "acs-4539-environment",
		kind: "global",
		status: "investigating",
		investigator: "main",
		claimedAt: hoursAgo(3),
		waiting: [104],
	};
	// A person's task registered before wait conditions: an ask, no wait.
	const legacy = {
		...user,
		key: "human-4900",
		waiting: [102],
		wait: undefined,
		ask: {
			who: "user",
			action: "确认旧批次可以删除",
			reason: "irreversible",
			...ASK_FIELDS,
		},
	};
	const run = (at, askDelivered = {}) =>
		evaluate(
			{
				...quiet,
				blockers: [user, external, older, custom, legacy],
				askDelivered,
			},
			at,
		);
	const first = run(now);
	const human = first.findings.filter(
		(item) => item.human && item.key !== "disk",
	);
	assert.deepEqual(
		human.map((item) => [item.key, item.state]),
		[
			["ask-human-4455", "user"],
			["ask-human-4564", "external:0"],
		],
	);
	assert.match(
		human[0].text,
		/^需要你：确认 c7 三步批次（#101；只有用户本人能做的身份动作）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-4455。答复方式：在任意会话说出答复，由该会话执行 `node scripts\/dev-agents\/state\.mjs answer human-4455 "<答复>" --from user`。$/,
	);
	assert.match(
		human[1].text,
		/^需要外部方 Relay 网关运行方：查两段请求的上游耗时（#103；新登记）。推荐：同意。不做会怎样：这一步一直停着。可回退：否；没有答复期限。key：human-4564。答复方式：在任意会话说出答复，由该会话执行 `node scripts\/dev-agents\/state\.mjs answer human-4564 "<答复>" --from user`。$/,
	);
	// Both the older free-text record and the legacy ask without a wait go
	// back to their owners; neither reaches the user.
	assert.deepEqual(
		first.unclassified.map((item) => item.key),
		["human-4988", "acs-4539-environment", "human-4900"],
	);
	assert.equal(
		first.findings.some((item) => item.key === "ask-human-4900"),
		false,
	);
	// A blocker without a wait condition does not reach the user.
	assert.equal(
		first.findings.some((item) => item.key.includes("acs-4539-environment")),
		false,
	);
	assert.ok(first.evaluated.includes("asks"));
	// An external task is raised again 72 hours after it first reached the
	// user without an update; the user's own task without a deadline reminds
	// the user a day after it was registered (#5320).
	const later = run(new Date(now.getTime() + 72 * 3_600_000), {
		"ask-human-4564": utcNow(now),
	});
	assert.equal(
		later.findings.find((item) => item.key === "ask-human-4564").state,
		"external:1",
	);
	assert.equal(
		later.findings.find((item) => item.key === "ask-human-4455").state,
		"user:remind",
	);

	const options = {
		owners: { 101: { session: ACTIVE }, 103: { session: IDLE } },
		sessionStatus: (id) => sessionStatus(id, snapshot().sessions, now),
		now,
	};
	const due = unclassifiedWakeups(first.unclassified, options);
	// #104 has no owner, so acs-4539-environment wakes nobody here.
	assert.deepEqual(
		due.map((item) => [item.session, item.key]),
		[[ACTIVE, "human-4988"]],
	);
	assert.equal(
		due[0].id,
		`${ACTIVE}|unclassified-human-4988|2026-12-02T00:00:00Z`,
	);
	assert.match(
		due[0].text,
		/没有按 ADR-0064 写给用户本人（没有写明谁、做什么、为什么只能由人做）.*--who user\|<外部方> --action "<一句请求，80 字以内>" --reason irreversible\|identity\|scope\|external --recommend "<推荐答案>" --if-not "<不做会怎样>"/,
	);
	assert.deepEqual(
		unclassifiedWakeups(first.unclassified, {
			...options,
			woken: { [due[0].id]: "x" },
		}),
		[],
	);
});

test("a session blocked by the service is reported once with the Issues it owns", () => {
	const owners = {
		101: { session: BLOCKED },
		102: { session: BLOCKED },
		103: { session: ACTIVE },
	};
	const status = (id) => (id === BLOCKED ? "blocked" : "active");
	const findings = blockedFindings(owners, { sessionStatus: status });
	assert.deepEqual(findings, [
		{
			key: `blocked-${BLOCKED}`,
			state: "101,102",
			text: `会话 ${BLOCKED} 已被服务端封禁，它负责 #101、#102。`,
			sessions: [],
			human: true,
		},
	]);
	// No takeover is requested for it.
	assert.deepEqual(
		takeovers(owners, { sessionStatus: status, checkout: "/repo", now })
			.requests,
		{},
	);
});

test("a main session's rules follow main at most every ten minutes", () =>
	withDir((dir) => {
		let head = "a".repeat(40);
		let refreshed = 0;
		let files = ["AGENTS.md", ".codex/agents/reviewer.toml"];
		let subjects = ["docs(workflow): Daily releases the candidate"];
		let broken = false;
		const run = (at, root = "/checkout") =>
			refreshRules(root, {
				dir,
				now: at,
				head: () => head,
				refresh: () => {
					refreshed += 1;
				},
				changed: (_root, from, to) => {
					if (broken) throw new Error("git diff failed");
					return from === to ? [] : files;
				},
				commits: () => subjects,
			});
		const minutes = (n) => new Date(now.getTime() + n * 60_000);
		// First check: nothing moved.
		assert.equal(run(now), "");
		assert.equal(refreshed, 1);
		// Within ten minutes nothing is checked.
		head = "b".repeat(40);
		assert.equal(run(minutes(9)), "");
		assert.equal(refreshed, 1);
		// Later the move is announced with the rule files and the commits
		// that changed them, so the session rereads only what matters.
		assert.equal(
			run(minutes(11)),
			"规则已更新（aaaaaaaaa → bbbbbbbbb）：AGENTS.md、.codex/agents/reviewer.toml。改动的提交：docs(workflow): Daily releases the candidate。继续之前重读其中与当前步骤相关的部分，按新规则处理。",
		);
		// A move outside the rules says nothing.
		head = "c".repeat(40);
		files = [];
		assert.equal(run(minutes(22)), "");
		// A failure while comparing is retried later instead of lost.
		head = "d".repeat(40);
		files = ["AGENTS.md"];
		broken = true;
		assert.equal(run(minutes(33)), "");
		broken = false;
		subjects = ["one", "two", "three", "four", "five", "six"];
		const announced = run(minutes(44));
		assert.match(
			announced,
			/^规则已更新（ccccccccc → ddddddddd）：AGENTS\.md。/,
		);
		// At most five commits are listed, newest first as git gives them.
		assert.match(
			announced,
			/改动的提交：one；two；three；four；five 等 6 个。/,
		);
		// Without commit subjects the files alone are named.
		head = "e".repeat(40);
		subjects = [];
		assert.match(
			run(minutes(55)),
			/：AGENTS\.md。继续之前重读其中与当前步骤相关的部分/,
		);
		// Each checkout keeps its own schedule.
		assert.equal(run(minutes(56), "/other"), "");
		assert.equal(refreshed, 7);
	}));

test("a clean detached checkout, or one on a local main without its own commits, moves to the latest main", () =>
	withDir((dir) => {
		const git = (cwd, ...args) =>
			execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
		const origin = join(dir, "origin.git");
		const seed = join(dir, "seed");
		execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
		execFileSync("git", ["init", "-q", "-b", "main", seed]);
		const commitIn = (path, message) => {
			writeFileSync(join(path, "AGENTS.md"), `${message}\n`);
			git(path, "add", "AGENTS.md");
			git(
				path,
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@t",
				"commit",
				"-q",
				"-m",
				message,
			);
			return git(path, "rev-parse", "HEAD");
		};
		const commit = (message) => {
			const sha = commitIn(seed, message);
			git(seed, "push", "-q", origin, "main");
			return sha;
		};
		const first = commit("one");
		const clone = (name, { detach = true } = {}) => {
			const path = join(dir, name);
			execFileSync("git", ["clone", "-q", origin, path]);
			if (detach) git(path, "checkout", "-q", "--detach", first);
			return path;
		};
		const clean = clone("clean");
		const onMain = clone("on-main", { detach: false });
		const dirty = clone("dirty");
		const hidden = clone("hidden");
		const branch = clone("branch");
		const offline = clone("offline");
		const dirtyMain = clone("dirty-main", { detach: false });
		const aheadMain = clone("ahead-main", { detach: false });
		const switched = clone("switched", { detach: false });
		const touched = clone("touched");
		const parenthesized = clone("parenthesized");
		const mapped = clone("mapped");
		const swapped = clone("swapped", { detach: false });
		const shadowed = clone("shadowed");
		writeFileSync(join(dirty, "AGENTS.md"), "local edit\n");
		git(hidden, "config", "status.showUntrackedFiles", "no");
		writeFileSync(join(hidden, "notes.txt"), "untracked\n");
		git(branch, "switch", "-q", "-c", "work");
		git(offline, "remote", "set-url", "origin", join(dir, "missing.git"));
		writeFileSync(join(dirtyMain, "AGENTS.md"), "local edit\n");
		const ahead = commitIn(aheadMain, "local");
		// A branch may be named like the status placeholder for a detached HEAD.
		git(parenthesized, "switch", "-q", "-c", "(detached)");
		// A configured fetch mapping onto the local main.
		git(
			mapped,
			"config",
			"--add",
			"remote.origin.fetch",
			"+refs/heads/main:refs/heads/main",
		);
		const swappedOwn = commitIn(swapped, "local");
		// A local branch named origin/main shadows the short name of the
		// remote-tracking ref.
		git(shadowed, "branch", "origin/main", first);
		const second = commit("two");
		// No time limits: local git calls can take many seconds on a busy machine.
		const untimed = (command, args) =>
			execFileSync(command, args, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		const limits = { git: untimed };
		for (const path of [
			clean,
			onMain,
			dirty,
			hidden,
			branch,
			offline,
			dirtyMain,
			aheadMain,
			parenthesized,
			mapped,
			shadowed,
		])
			refreshDetachedCheckout(path, limits);
		// Another writer acts around the first matching git call of a refresh.
		const during = (path, matches, { before = () => {}, after = () => {} }) => {
			let acted = false;
			refreshDetachedCheckout(path, {
				...limits,
				git: (command, args) => {
					const act = !acted && matches(args);
					if (act) {
						acted = true;
						before();
					}
					try {
						return untimed(command, args);
					} finally {
						if (act) after();
					}
				},
			});
		};
		const fetches = (args) => args.includes("fetch");
		during(switched, fetches, {
			after: () => git(switched, "switch", "-q", "-c", "work"),
		});
		during(touched, fetches, {
			after: () => writeFileSync(join(touched, "notes.txt"), "untracked\n"),
		});
		// HEAD visits an ancestor only while the ancestry is checked.
		during(swapped, (args) => args.includes("merge-base"), {
			before: () => git(swapped, "checkout", "-q", "--detach", first),
			after: () => git(swapped, "switch", "-q", "main"),
		});
		const detachedAt = (path) => {
			assert.throws(() => git(path, "symbolic-ref", "-q", "HEAD"));
			return git(path, "rev-parse", "HEAD");
		};
		const onBranch = (path, name, sha) => {
			assert.equal(git(path, "symbolic-ref", "--short", "HEAD"), name);
			assert.equal(git(path, "rev-parse", "HEAD"), sha);
		};
		// Moved: a clean detached checkout and a clean one on a local main
		// without its own commits.
		assert.equal(detachedAt(clean), second);
		assert.equal(detachedAt(onMain), second);
		assert.equal(detachedAt(shadowed), second);
		// Kept: local changes (also untracked files hidden from status), another
		// branch, offline, or a local main with its own commits.
		assert.equal(detachedAt(dirty), first);
		assert.equal(git(dirty, "status", "--porcelain"), "M AGENTS.md");
		assert.equal(detachedAt(hidden), first);
		onBranch(branch, "work", first);
		assert.equal(detachedAt(offline), first);
		onBranch(dirtyMain, "main", first);
		assert.equal(git(dirtyMain, "status", "--porcelain"), "M AGENTS.md");
		onBranch(aheadMain, "main", ahead);
		onBranch(parenthesized, "(detached)", first);
		onBranch(swapped, "main", swappedOwn);
		// Kept, without HEAD moving at all: a switch or a new file during the fetch.
		onBranch(switched, "work", first);
		assert.equal(
			git(switched, "reflog", "-1", "--format=%gs", "HEAD"),
			"checkout: moving from main to work",
		);
		assert.equal(detachedAt(touched), first);
		assert.equal(git(touched, "status", "--porcelain"), "?? notes.txt");
		// The local main branch is never moved, even by a configured mapping.
		assert.equal(detachedAt(mapped), second);
		for (const path of [
			clean,
			onMain,
			dirty,
			branch,
			switched,
			touched,
			mapped,
		])
			assert.equal(git(path, "rev-parse", "refs/heads/main"), first);
	}));

test("the startup hook of a checkout left on a stale local main restores the latest detached HEAD", () =>
	withDir((temporary) => {
		// The hook runs its entry only when started by its real path.
		const dir = realpathSync(temporary);
		const git = (cwd, ...args) =>
			execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
		// The hook only acts in checkouts whose origin is this repository.
		const origin = join(dir, "AgoraIO-Extensions", "agent-infra.git");
		const seed = join(dir, "seed");
		mkdirSync(origin, { recursive: true });
		execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
		execFileSync("git", ["init", "-q", "-b", "main", seed]);
		// The local main already holds this refresh, as the registered hook
		// command loads it from the checkout itself.
		cpSync(
			new URL("../scripts/dev-agents", import.meta.url),
			join(seed, "scripts", "dev-agents"),
			{ recursive: true },
		);
		mkdirSync(join(seed, ".github", "scripts"), { recursive: true });
		cpSync(
			new URL("../.github/scripts/pr-gates.mjs", import.meta.url),
			join(seed, ".github", "scripts", "pr-gates.mjs"),
		);
		const commit = (message) => {
			writeFileSync(join(seed, "AGENTS.md"), `${message}\n`);
			git(seed, "add", "-A");
			git(
				seed,
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@t",
				"commit",
				"-q",
				"-m",
				message,
			);
			git(seed, "push", "-q", origin, "main");
			return git(seed, "rev-parse", "HEAD");
		};
		const first = commit("one");
		const checkout = join(dir, "checkout");
		execFileSync("git", ["clone", "-q", origin, checkout]);
		const second = commit("two");
		// Desktop left the checkout on its local main, one commit behind.
		assert.equal(git(checkout, "symbolic-ref", "--short", "HEAD"), "main");
		execFileSync(
			process.execPath,
			[join(checkout, "scripts", "dev-agents", "hook.mjs")],
			{
				input: JSON.stringify({
					hook_event_name: "SessionStart",
					source: "startup",
					session_id: ACTIVE,
					cwd: checkout,
				}),
				env: { ...process.env, DEV_AGENTS_STATE_DIR: join(dir, "state") },
				encoding: "utf8",
				timeout: 120_000,
			},
		);
		assert.throws(() => git(checkout, "symbolic-ref", "-q", "HEAD"));
		assert.equal(git(checkout, "rev-parse", "HEAD"), second);
		assert.equal(git(checkout, "rev-parse", "refs/heads/main"), first);
	}));

// The Stop hook as Codex calls it: the entry point, its payload, and the
// reminder text it returns (empty when it lets the turn end).
const stopHook =
	(dir) =>
	async (session, text, extra = {}) =>
		(
			await handle(
				{
					hook_event_name: "Stop",
					stop_hook_active: false,
					session_id: session,
					cwd: process.cwd(),
					last_assistant_message: text,
					...extra,
				},
				{ dir, rules: () => "" },
			)
		)?.reason ?? "";

// Replies that drew the reminder on 2026-12-07 although an external party's
// task was registered for the Issue: the reply text with the local checkout
// path removed, and no session ID or time.
// #4664.
const REPLY_4664 =
	"已接手 #4664，当前 **17/18 子项完成**，剩余 #5143 的 p2 实际部署。\n\nCI、镜像和 Daily 已通过。当前阻点是共享 SSO 两条 OIDC 路由仍返回 302，需要你联系发布方上线[已审合的路由更新 !23](https://bitbucket.agoralab.co/projects/AI/repos/static-spaces/pull-requests/23)。[最新回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/5143#issuecomment-7467769299)已记录恢复步骤。\n\n[release skill](<checkout>/.agents/skills/release/SKILL.md)规定“只通过本仓库的 GitHub Actions 部署 workflow 写环境”；现有入口不覆盖共享 SSO，因此保留外部交付等待。";
// #4425.
const REPLY_4425 =
	"需要你帮忙取得两项信息或交付：\n\n1. **Agents Anywhere 现在怎么发布、由谁发布？**  \n   如果已有发布流水线，给我链接或操作文档；否则请现有发布负责人提供获准的发布入口和配置位置。对应 #5110。\n\n2. **请原 ACK 集群安装者完成专用 A/B 验收接收端的安装。**  \n   已审方案在 [#5122](https://github.com/AgoraIO-Extensions/agent-infra/issues/5122)，请对方按方案装配权限、认证和网络，并给安装完成回执，我再继续恢复验证。\n\n**不用发密码、Token 或 Key 明文。** 给现有入口、受保护配置的位置或完成回执即可。\n\n#5161 是取消逻辑修复和执行侧限制，**目前没有需要你补交的材料**。刚才把它和前两项一起列出，容易让你误以为三项都需要你处理。";

test("a reply that waits for the user needs a registered task for the user", () =>
	withDirAsync(async (dir) => {
		assert.equal(asksUser("是否继续最小修复？需要你决定。"), true);
		assert.equal(asksUser("发送授权仍待回复"), true);
		assert.equal(asksUser("当前不重复重跑，无需你操作。"), false);
		assert.equal(asksUser("暂不需要你确认，继续推进。"), false);
		assert.equal(asksUser("不过需要你确认删除 PVC。"), true);
		writeFileSync(
			join(dir, "owners.json"),
			JSON.stringify({
				4664: { session: ACTIVE },
				4425: { session: LOST },
				4455: { session: IDLE },
			}),
		);
		const stop = stopHook(dir);
		const reminder = await stop(ACTIVE, "待你决定是否允许同 PR 最小修复。");
		assert.match(reminder, /没有登记由用户处理的人工事项/);
		assert.match(reminder, /--reason irreversible\|identity\|scope/);
		assert.match(reminder, /state\.mjs notify <issue>/);
		// A session that owns nothing (for example a sub-agent) is not checked.
		assert.equal(await stop(ARCHIVED, "需要你决定"), "");
		// A registered task for the user satisfies the check.
		openBlocker("human-4455", {
			agent: "main",
			issue: 4455,
			ask: {
				who: "user",
				action: "确认 c7 三步批次",
				reason: "identity",
				...ASK_FIELDS,
			},
			dir,
			now,
		});
		assert.equal(await stop(IDLE, "等你确认 c7 三步批次。"), "");
		// An external party's task reaches the user too (the patrol pushes it),
		// so the 2026-12-07 replies about them are not silent waits.
		assert.match(
			await stop(ACTIVE, REPLY_4664),
			/没有登记由用户处理的人工事项/,
		);
		openBlocker("human-5143-sso-publisher", {
			agent: "main",
			issue: 4664,
			ask: {
				who: "共享 SSO 发布方",
				action: "上线已审合的两条 OIDC 路由",
				reason: "external",
				...ASK_FIELDS,
			},
			dir,
			now,
		});
		assert.equal(await stop(ACTIVE, REPLY_4664), "");
		assert.match(await stop(LOST, REPLY_4425), /没有登记由用户处理的人工事项/);
		openBlocker("human-5122", {
			agent: "main",
			issue: 4425,
			ask: {
				who: "ACK 原集群安装者",
				action: "完成专用 A/B 验收接收端的安装",
				reason: "external",
				...ASK_FIELDS,
			},
			dir,
			now,
		});
		assert.equal(await stop(LOST, REPLY_4425), "");
		// A resolved task no longer covers it.
		updateBlocker("human-5143-sso-publisher", {
			status: "resolved",
			conclusion: "路由已上线",
			dir,
			now,
		});
		assert.match(
			await stop(ACTIVE, REPLY_4664),
			/没有登记由用户处理的人工事项/,
		);
	}));

test("a question asked through the Codex question tool this turn is not a silent wait", () =>
	withDirAsync(async (dir) => {
		writeFileSync(
			join(dir, "owners.json"),
			JSON.stringify({ 4539: { session: ACTIVE } }),
		);
		const transcript = join(dir, "rollout.jsonl");
		const line = (type, payload) => JSON.stringify({ type, payload });
		const started = (turn) =>
			line("event_msg", { type: "task_started", turn_id: turn });
		const asked = line("response_item", {
			type: "function_call",
			name: "request_user_input_async",
			arguments: '{"questions":[{"title":"是否确认退场两个原验证 Pod？"}]}',
		});
		const reply = "是否确认按这份计划退场两个 Pod？等你确认后提交。";
		const stop = stopHook(dir);
		const ask = (lines, extra = {}) => {
			writeFileSync(transcript, `${lines.join("\n")}\n`);
			return stop(ACTIVE, reply, {
				turn_id: "turn-2",
				transcript_path: transcript,
				...extra,
			});
		};
		// Asked in this turn: the user sees the question in Codex.
		assert.equal(await ask([started("turn-1"), started("turn-2"), asked]), "");
		// Asked in this turn, then more than 4 MiB written after the question.
		const output = line("response_item", {
			type: "function_call_output",
			output: "o".repeat(1000),
		});
		const long = Array.from({ length: 5000 }, () => output);
		assert.equal(
			await ask([started("turn-1"), started("turn-2"), asked, ...long]),
			"",
		);
		// Asked only in an earlier turn, with the same amount after this
		// turn's start: still a silent wait.
		assert.match(
			await ask([started("turn-1"), asked, started("turn-2"), ...long]),
			/没有登记由用户处理的人工事项/,
		);
		// Asked only in an earlier turn: this turn's wait is still silent.
		assert.match(
			await ask([started("turn-1"), asked, started("turn-2")]),
			/没有登记由用户处理的人工事项/,
		);
		// No transcript to read: the reminder stays.
		assert.match(await stop(ACTIVE, reply), /没有登记由用户处理的人工事项/);
		assert.match(
			await ask([asked], { transcript_path: join(dir, "missing.jsonl") }),
			/没有登记由用户处理的人工事项/,
		);
	}));

test("a takeover request that was never opened leaves no history behind", () => {
	const owners = { 105: { session: LOST } };
	let status = "gone";
	const options = { sessionStatus: () => status, checkout: "/repo" };
	const listed = takeovers(owners, { ...options, now }).requests;
	assert.ok(listed[LOST]);
	// The session stops counting as lost before any thread was opened.
	status = "blocked";
	const dropped = takeovers(owners, { ...options, previous: listed, now });
	assert.deepEqual(dropped.requests, {});
	// History written by an older version without a dispatched thread is
	// ignored too.
	const legacy = takeovers(owners, {
		...options,
		previous: { [LOST]: { ...listed[LOST], completedAt: utcNow(now) } },
		now,
	});
	assert.deepEqual(legacy.findings, []);
	// Lost again later: a fresh request, not a repeat.
	status = "gone";
	const again = takeovers(owners, {
		...options,
		previous: dropped.requests,
		now,
	});
	assert.deepEqual(again.findings, []);
	assert.ok(again.requests[LOST].listedAt);
});

// #5376 AC-4: the open PR list reads, in its one request, whether the head's
// required checks passed and whether the head has a review conclusion.
test("the open PR list reads the head's required checks and review conclusion", () => {
	const head = "c".repeat(40);
	const check = (name, conclusion) => ({
		__typename: "CheckRun",
		name,
		status: "COMPLETED",
		conclusion,
		startedAt: "2026-12-08T10:00:00Z",
		checkSuite: {
			workflowRun: {
				databaseId: 1,
				createdAt: "2026-12-08T10:00:00Z",
				workflow: { id: "W" },
			},
		},
	});
	const node = (number, fields = {}) => ({
		number,
		title: `PR ${number}`,
		url: `https://example.test/${number}`,
		isDraft: false,
		updatedAt: "2026-12-08T10:00:00Z",
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		baseRefName: "main",
		body: "",
		headRefOid: head,
		isCrossRepository: false,
		labels: { nodes: [] },
		headRef: { compare: { aheadBy: 0 } },
		comments: { nodes: [] },
		reviews: { nodes: [] },
		commits: {
			nodes: [
				{
					commit: {
						statusCheckRollup: {
							contexts: {
								nodes: [check("PR Gate", "SUCCESS"), check("Extra", "FAILURE")],
							},
						},
					},
				},
			],
		},
		...fields,
	});
	const rollup = (nodes) => ({
		nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }],
	});
	const answer = {
		data: {
			repository: {
				branchProtectionRules: {
					nodes: [
						{ pattern: "main", requiredStatusCheckContexts: ["PR Gate"] },
					],
				},
				pullRequests: {
					nodes: [
						node(1),
						node(2, { commits: rollup([check("PR Gate", "FAILURE")]) }),
						node(3, { commits: rollup([]) }),
						node(4, {
							reviews: {
								nodes: [
									{
										author: { login: "github-actions" },
										commit: { oid: head },
									},
								],
							},
							comments: {
								nodes: [{ author: { login: "github-actions" }, body: head }],
							},
						}),
						node(5, {
							reviews: {
								nodes: [
									{ author: { login: "reviewer" }, commit: { oid: head } },
								],
							},
						}),
						node(6, {
							comments: {
								nodes: [
									{ author: { login: "reviewer" }, body: `受评提交 ${head}` },
								],
							},
						}),
					],
				},
			},
		},
	};
	const { pulls } = openPulls(() => JSON.stringify(answer));
	assert.deepEqual(
		pulls.map((pull) => [pull.number, pull.requiredChecks, pull.headReviewed]),
		[
			// A failing check that is not required does not count.
			[1, "passed", false],
			[2, "failed", false],
			[3, "pending", false],
			// PR-Agent's review and comments are not the independent review.
			[4, "passed", false],
			[5, "passed", true],
			[6, "passed", true],
		],
	);
	assert.equal(pulls[0].headSha, head);
	assert.equal(pulls[0].crossRepository, false);
	// Nullable integer IDs must not erase a native same-repository job URL.
	const rerun = openPulls(() =>
		JSON.stringify({
			data: {
				repository: {
					...answer.data.repository,
					pullRequests: {
						nodes: [
							node(7, {
								commits: rollup([
									{
										...check("PR Gate", "FAILURE"),
										databaseId: null,
										detailsUrl:
											"https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/8000000000/job/9000000000?pr=7",
										checkSuite: {
											workflowRun: {
												databaseId: null,
												runAttempt: 2,
												workflow: { id: "W", databaseId: 998, name: "CI" },
											},
										},
										completedAt: "2026-12-08T10:20:00Z",
									},
								]),
							}),
						],
					},
				},
			},
		}),
	).pulls[0];
	assert.deepEqual(
		rerun.checkResults.map(({ runId, attempt, checkId, workflowId }) => [
			runId,
			attempt,
			checkId,
			workflowId,
		]),
		[[8000000000, 2, 9000000000, 998]],
	);
	assert.equal(rerun.waitSignals[0].attempt, 2);

	// When the result came in (#5376): the required check runs' completion, or
	// a finished status's creation; unknown while pending or without a time.
	const finished = openPulls(() =>
		JSON.stringify({
			data: {
				repository: {
					...answer.data.repository,
					pullRequests: {
						nodes: [
							node(7, {
								commits: rollup([
									{
										...check("PR Gate", "SUCCESS"),
										completedAt: "2026-12-08T10:20:00Z",
									},
									{
										...check("Extra", "FAILURE"),
										completedAt: "2026-12-08T11:00:00Z",
									},
								]),
							}),
							node(8, {
								commits: rollup([
									{
										__typename: "StatusContext",
										context: "PR Gate",
										state: "FAILURE",
										createdAt: "2026-12-08T10:30:00Z",
									},
								]),
							}),
							node(9, { commits: rollup([]) }),
							node(10),
						],
					},
				},
			},
		}),
	).pulls;
	assert.deepEqual(
		finished.map((pull) => [
			pull.number,
			pull.requiredChecks,
			pull.checkNames,
			pull.checksFinishedAt,
		]),
		[
			[7, "passed", ["PR Gate"], "2026-12-08T10:20:00.000Z"],
			[8, "failed", ["PR Gate"], "2026-12-08T10:30:00.000Z"],
			[9, "pending", [], null],
			// A check run read without its completion time.
			[10, "passed", ["PR Gate"], null],
		],
	);
});
