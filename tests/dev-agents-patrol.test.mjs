import assert from "node:assert/strict";
import {
	chmodSync,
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
import { handle } from "../scripts/dev-agents/hook.mjs";
import {
	codexQueue,
	codexSessions,
	deliver,
	evaluate,
	githubStatus,
	openIssues,
	sessionStatus,
	supersededBy,
	wake,
	wakeups,
	withResolutions,
} from "../scripts/dev-agents/patrol.mjs";
import {
	addNotice,
	listBlockers,
	openBlocker,
	takeNotices,
	updateBlocker,
} from "../scripts/dev-agents/state.mjs";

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
		disk: { freeBytes: 31 * 1024 ** 3 },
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
	const { findings, resolutions, evaluated, errors } = evaluate(
		snapshot(),
		now,
	);
	const byKey = Object.fromEntries(findings.map((item) => [item.key, item]));
	assert.deepEqual(errors, []);
	assert.deepEqual(Object.keys(byKey).sort(), [
		"blocker-deploy-4519-cold-start",
		"blocker-deploy-p1",
		"blocker-pr-50",
		"deploy-production",
		"disk",
		"pr-1",
		"pr-2",
		"pr-3",
		"pr-4",
		"pr-7",
	]);
	assert.equal(byKey["pr-1"].state, "stale-draft");
	assert.deepEqual(byKey["pr-1"].sessions, [ACTIVE]);
	assert.equal(byKey["pr-1"].human, false);
	assert.match(byKey["pr-1"].text, /Draft 已 13 小时没有动静/);
	assert.equal(byKey["pr-2"].state, "base,owner-gone");
	assert.deepEqual(byKey["pr-2"].sessions, []);
	assert.equal(byKey["pr-2"].human, true);
	assert.match(byKey["pr-2"].text, /state\.mjs own 102/);
	assert.equal(byKey["pr-3"].state, "base");
	assert.deepEqual(byKey["pr-3"].sessions, [IDLE]);
	assert.equal(byKey["pr-3"].human, true);
	assert.match(byKey["pr-3"].text, /落后 main 25 个提交.*24 小时以上没有活动/);
	assert.equal(byKey["pr-4"].state, "superseded");
	assert.match(byKey["pr-4"].text, /已被 #9 替代/);
	assert.equal(byKey["pr-7"].state, "owner-gone");
	assert.match(byKey["pr-7"].text, /找不到负责会话/);
	assert.equal(byKey["blocker-pr-50"].state, "check-failed");
	assert.deepEqual(byKey["blocker-pr-50"].sessions, [ACTIVE]);
	assert.equal(byKey["blocker-pr-50"].human, false);
	assert.equal(byKey["blocker-deploy-p1"].state, "chain-failed:77");
	assert.equal(
		byKey["blocker-deploy-4519-cold-start"].state,
		`expired:${hoursAgo(3)}`,
	);
	assert.match(
		byKey["blocker-deploy-4519-cold-start"].text,
		/排查者 verifier 已超时未更新/,
	);
	assert.deepEqual(byKey["blocker-deploy-4519-cold-start"].sessions, [ACTIVE]);
	assert.equal(byKey["deploy-production"].state, "cancelled:88");
	assert.equal(byKey["deploy-production"].human, true);
	assert.equal(byKey.disk.human, true);
	assert.deepEqual(byKey.disk.sessions, [ACTIVE]);
	assert.match(byKey.disk.text, /剩余 31 GiB，低于 50 GiB/);
	assert.deepEqual(resolutions, [
		{ key: "pr-51", conclusion: "巡检：PR 已 MERGED" },
		{
			key: "deploy-p3",
			conclusion: "巡检：p3 最近一次写入成功，没有进行中的写入",
		},
		{ key: "github", conclusion: "巡检：条件已恢复" },
	]);
	assert.deepEqual(evaluated.sort(), [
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
		const first = round("CONFLICTING");
		assert.deepEqual(first.human, ["pr-8"]);
		assert.deepEqual(
			first.notices.map((item) => item.key),
			["pr-8"],
		);
		const pending = round("UNKNOWN");
		assert.deepEqual(pending.human, []);
		assert.deepEqual(pending.notices, []);
		const again = round("CONFLICTING");
		assert.deepEqual(again.human, []);
		assert.deepEqual(again.notices, []);
		assert.equal(messages.length, 1);
		assert.deepEqual(round("MERGEABLE").human, []);
		assert.deepEqual(round("CONFLICTING").human, ["pr-8"]);
		assert.equal(messages.length, 2);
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

test("wake-ups skip sessions active since the resolution and closed Issues", () =>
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
		const CLOSED_OWNER = "55555555-5555-4555-8555-555555555555";
		const plan = (extra) =>
			wakeups(listBlockers({ dir }), {
				owners: {
					101: { session: ACTIVE },
					103: { session: IDLE },
					104: { session: CLOSED_OWNER },
				},
				sessionStatus: () => "idle",
				lastActive: (id) =>
					id === ACTIVE
						? resolvedAt.getTime() + 60_000
						: resolvedAt.getTime() - 60_000,
				now,
				...extra,
			}).map((item) => [item.session, item.issues]);
		// ACTIVE ran after the resolution, so only the two that stopped before it.
		assert.deepEqual(plan(), [
			[IDLE, [103]],
			[CLOSED_OWNER, [104]],
		]);
		assert.deepEqual(plan({ isOpen: (issue) => issue !== 104 }), [
			[IDLE, [103]],
		]);
	}));

test("open Issue states are read in one request, keeping a partial answer", () => {
	const calls = [];
	const answer = JSON.stringify({
		data: {
			repository: {
				i4423: { number: 4423, state: "CLOSED" },
				i4666: { number: 4666, state: "OPEN" },
				i9999999: null,
			},
		},
	});
	const open = openIssues([4666, 4423, "4666", 9999999, "x"], (args) => {
		calls.push(args);
		const error = new Error("gh: Could not resolve to an issue");
		error.stdout = Buffer.from(answer);
		throw error;
	});
	assert.equal(calls.length, 1);
	assert.match(calls[0][3], /i4666:issueOrPullRequest\(number:4666\)/);
	assert.doesNotMatch(calls[0][3], /number:x|i4666.*i4666/);
	assert.deepEqual([...open], [4666]);
	assert.deepEqual([...openIssues([], () => assert.fail("no call"))], []);
	assert.throws(
		() =>
			openIssues([1], () => {
				throw new Error("network");
			}),
		/network/,
	);
});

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

test("prompt submit and stop hooks inject unread notices once", async () =>
	withDir(async (dir) => {
		const cwd = process.cwd();
		const hook = (payload) =>
			handle({ session_id: ACTIVE, cwd, ...payload }, { dir });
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
		assert.equal(
			await hook({ hook_event_name: "Stop", stop_hook_active: true }),
			null,
		);
		const stop = await hook({
			hook_event_name: "Stop",
			stop_hook_active: false,
		});
		assert.equal(stop.decision, "block");
		assert.match(stop.reason, /磁盘：剩余 31 GiB/);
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
