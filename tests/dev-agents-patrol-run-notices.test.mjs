import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { handle } from "../scripts/dev-agents/hook.mjs";
import {
	markTakeover,
	TAKEOVER_GRACE_MINUTES,
} from "../scripts/dev-agents/patrol.mjs";
import {
	NOTICE_WAKE_PREFIX,
	sessionInTurn,
	takeNotices,
	utcNow,
} from "../scripts/dev-agents/state.mjs";
import {
	agentPull,
	HOUR,
	harness,
	IDLER,
	issue,
	items,
	KEEPER,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

// #5316: the patrol's findings, resolutions, check times and reminders are
// all notices. Each round withdraws an unread one whose finding went away and
// replaces one whose state changed; a stopped owner gets one content-free
// wake-up; an Issue's new owner gets the old owner's unread notices about it.

const MERGED = { repository: {}, pullRequest: { number: 57, state: "MERGED" } };

// A p1 deploy chain whose run 77 failed on `attempt`, or is attempted again.
const failed = (attempt) => ({
	target: "p1",
	status: "chain-failed",
	active: [],
	lastWrite: { run: 77, conclusion: "failure" },
	failure: { run: 77, attempt },
	findings: [
		{
			kind: "chain-failed",
			detail: `最近一次写入 77${attempt > 1 ? `（第 ${attempt} 次运行）` : ""} 失败在「write / apply」。`,
		},
	],
});
const rerun = {
	target: "p1",
	status: "running",
	active: [{ run: 77, command: "deploy", state: "running", minutes: 5 }],
	lastWrite: { run: 76, conclusion: "success" },
	failure: null,
	findings: [
		{ kind: "running", detail: "运行 77（deploy）进行中，已 5 分钟。" },
	],
};

// #5316 AC-1, replaying #4664 on 2026-12-07: its owner, busy in a long turn,
// was told of the first attempt's failure while the second ran, and of the
// second's after the third had started.
test("an unread deploy failure is withdrawn while the run is attempted again, and replaced by a later attempt's", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		issues: { 4664: issue(OWNER) },
		deploy: { p1: failed(1) },
	};
	const run = harness(world);
	// What the owner reads at its next hook event about the chain.
	const told = () =>
		run
			.notices(OWNER)
			.filter((item) => item.key === "blocker-deploy-p1")
			.map(
				(item) =>
					/最近一次写入 77(?:（第 \d 次运行）)? 失败/.exec(item.text)?.[0],
			);
	try {
		run.state("own", "4664", "--session", OWNER);
		run.stateAs(
			...[OWNER, "blocker", "open", "deploy-p1", "--agent", "releaser"],
			...["--issue", "4664"],
		);
		const start = Date.now();
		const at = (minutes) => new Date(start + minutes * 60_000);
		await run.round(at(0));
		assert.deepEqual(told(), ["最近一次写入 77 失败"]);
		// The second attempt runs: the first one's failure is withdrawn.
		world.deploy.p1 = rerun;
		await run.round(at(15));
		assert.deepEqual(told(), []);
		world.deploy.p1 = failed(2);
		await run.round(at(30));
		assert.deepEqual(told(), ["最近一次写入 77（第 2 次运行） 失败"]);
		// The third attempt runs: the second one's failure is withdrawn.
		world.deploy.p1 = rerun;
		await run.round(at(45));
		assert.deepEqual(told(), []);
		// The third and fourth attempts fail between two rounds: the unread
		// notice says only the fourth.
		world.deploy.p1 = failed(3);
		await run.round(at(60));
		world.deploy.p1 = failed(4);
		await run.round(at(75));
		assert.deepEqual(told(), ["最近一次写入 77（第 4 次运行） 失败"]);
		assert.deepEqual(
			run
				.notices(OWNER)
				.filter((item) => item.key === "blocker-deploy-p1")
				.map((item) => item.state),
			["chain-failed:77:4"],
		);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("an unread PR finding is withdrawn once it is gone, kept while GitHub computes mergeability, and another session's notice stays", async () => {
	const world = {
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
		},
		issues: { 4670: issue(OWNER) },
		pulls: [
			agentPull(60, 4670, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
		],
	};
	const run = harness(world);
	const keys = () =>
		run
			.notices(OWNER)
			.map((item) => item.key)
			.sort();
	try {
		run.state("own", "4670", "--session", OWNER);
		const start = Date.now();
		const at = (minutes) => new Date(start + minutes * 60_000);
		await run.round(at(0));
		run.stateAs(OTHER, "notify", "4670", "PR #60 的冲突由我这边的合入引起");
		assert.deepEqual(keys(), [`notify|${OTHER}|#4670`, "pr-60"]);
		world.pulls[0].mergeable = "UNKNOWN";
		await run.round(at(15));
		assert.deepEqual(keys(), [`notify|${OTHER}|#4670`, "pr-60"]);
		Object.assign(world.pulls[0], {
			mergeable: "MERGEABLE",
			mergeStateStatus: "BLOCKED",
		});
		const report = await run.round(at(30));
		assert.deepEqual(keys(), [`notify|${OTHER}|#4670`]);
		assert.deepEqual(report.delivery.withdrawn, [
			{ session: OWNER, key: "pr-60" },
		]);
	} finally {
		run.close();
	}
});

// A blocker registered before wait conditions: no `wait`.
function legacyBlocker(run, key, issue) {
	mkdirSync(join(run.dir, "blockers"), { recursive: true });
	writeFileSync(
		join(run.dir, "blockers", `${key}.json`),
		JSON.stringify({
			key,
			kind: "global",
			status: "located",
			investigator: "main",
			claimedAt: "2026-12-07T01:00:00Z",
			updatedAt: "2026-12-07T01:00:00Z",
			conclusion: "等 actor 校验的例外批准",
			waiting: [issue],
		}),
	);
}

// #5316 AC-2, replaying #4405 on 2026-12-07: its owner was told that
// verify-5214-actor was resolved, and right after that, that it had no wait
// condition.
test("a blocker resolved during a round or since the last one is not in the no-wait-condition reminder", async () => {
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
		},
		issues: { 4405: issue(OWNER) },
	});
	// Everything about a blocker the owner reads: its notices and any message
	// queued for it.
	const told = (key) =>
		[
			...run.notices(OWNER).map((item) => item.text),
			...run.codex.queued.map((item) => item.message),
		].filter((text) => text.includes(key));
	const resolve = (key) =>
		run.stateAs(
			...[OTHER, "blocker", "update", key, "resolved"],
			...["--conclusion", "用户同意这次例外"],
		);
	try {
		run.state("own", "4405", "--session", OWNER);
		// Another session resolves the blocker while the round reads GitHub.
		legacyBlocker(run, "verify-5214-actor", 4405);
		const issues = run.github.issues;
		run.github.issues = (numbers) => {
			resolve("verify-5214-actor");
			run.github.issues = issues;
			return issues(numbers);
		};
		const start = Date.now();
		await run.round(new Date(start));
		const actor = told("verify-5214-actor");
		assert.equal(actor.length, 1, actor.join("\n"));
		assert.match(
			actor[0],
			/^巡检：卡点 verify-5214-actor 已解除（用户同意这次例外）/,
		);
		// Another one reminded in this round, then resolved before the owner
		// read the reminder: the next round withdraws it.
		legacyBlocker(run, "verify-5214-gate", 4405);
		await run.round(new Date(start + 60_000));
		assert.equal(told("verify-5214-gate").length, 1);
		assert.match(told("verify-5214-gate")[0], /没有等待条件/);
		resolve("verify-5214-gate");
		await run.round(new Date(start + 120_000));
		const gate = told("verify-5214-gate");
		assert.equal(gate.length, 1, gate.join("\n"));
		assert.match(gate[0], /^巡检：卡点 verify-5214-gate 已解除/);
		// The owner is woken once, without any of this in the wake-up.
		assert.equal(run.codex.queued.length, 1);
		assert.ok(run.codex.queued[0].message.startsWith(NOTICE_WAKE_PREFIX));
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("resolutions and check times are notices, and a stopped owner gets one content-free wake-up for them", async () => {
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
		},
		prs: { 57: MERGED },
		issues: { 4740: issue(OWNER), 4741: issue(OTHER) },
		closed: [520],
	});
	// OTHER is running a turn: its Stop hook injects its notices.
	run.codex.inTurn = (path) => path.startsWith(OTHER);
	const declare = (key, issue, ...wait) =>
		run.state(
			...["blocker", "open", key, "--agent", "main", "--issue", issue],
			...wait,
		);
	try {
		const start = Date.now();
		run.state("own", "4740", "--session", OWNER);
		run.state("own", "4741", "--session", OTHER);
		declare("relay-4740", "4740", "--wait", "pr:57");
		declare("closed-4740", "4740", "--wait", "issue:520");
		declare(
			...["sample-4740", "4740", "--wait", "event"],
			...["--conclusion", "生产出现符合条件的样本"],
			...["--check-at", new Date(start - 60_000).toISOString()],
		);
		declare("relay-4741", "4741", "--wait", "pr:57");
		await run.round(new Date(start));
		const notices = run.notices(OWNER);
		assert.deepEqual(notices.map((item) => item.key).sort(), [
			"check-sample-4740",
			"resolved-closed-4740",
			"resolved-relay-4740",
		]);
		for (const item of notices) {
			assert.deepEqual(item.issues, [4740]);
			assert.ok(Date.parse(item.expiresAt) > start);
		}
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["resolved-relay-4741"],
		);
		// One wake-up for the stopped owner, none for the one in a turn, and
		// none carries a notice.
		assert.deepEqual(
			run.codex.queued.map((item) => item.session),
			[OWNER],
		);
		const [{ message }] = run.codex.queued;
		assert.ok(message.startsWith(NOTICE_WAKE_PREFIX), message);
		assert.match(message, /入队时有 3 条未读通知/);
		for (const key of ["relay-4740", "closed-4740", "sample-4740"])
			assert.equal(message.includes(key), false, message);
		// Another resolution while that wake-up is still queued adds a notice
		// and no second wake-up.
		declare("relay2-4740", "4740", "--wait", "issue:520");
		await run.round(new Date(start + 60_000));
		assert.equal(run.notices(OWNER).length, 4);
		assert.equal(run.codex.queued.length, 1);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

// #5473, replaying 2026-12-09: with the control socket a dangling symbolic
// link, `codex queue` queued the owners' wake-ups without resuming their
// threads and exited 0, and the wake-ups waited in the queue for hours. A
// Desktop thread is now opened through its deep link; a CLI thread is not.
test("a wake-up that waits in the Codex queue unresumed, or after its deep link, is reported to the user until it runs", async () => {
	const world = {
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
		},
		prs: { 57: MERGED },
		issues: { 4740: issue(OWNER), 4741: issue(OTHER) },
		closed: [520],
		resume: false,
		// OWNER is a Codex Desktop root thread, OTHER a Codex CLI thread.
		desktop: [OWNER],
	};
	const run = harness(world);
	const declare = (key, issue, ...wait) =>
		run.state(
			...["blocker", "open", key, "--agent", "main", "--issue", issue],
			...wait,
		);
	const item = (index) => items(run.messages[index]).join("\n");
	const marker = (session) => join(run.dir, "notice-wakes", `${session}.json`);
	const sent = () =>
		JSON.parse(readFileSync(join(run.dir, "patrol", "sent.json"), "utf8"));
	// The thread is opened and the queued wake-up starts its turn, whose hook
	// clears the marker.
	const runs = async (session, now) => {
		const index = run.codex.queued.findIndex(
			(entry) => entry.session === session,
		);
		const [wake] = run.codex.queued.splice(index, 1);
		await handle(
			{
				session_id: session,
				cwd: process.cwd(),
				hook_event_name: "UserPromptSubmit",
				prompt: wake.message,
			},
			{ dir: run.dir, rules: () => "", now, queued: run.codex.inQueue },
		);
		assert.equal(existsSync(marker(session)), false);
	};
	try {
		const start = Date.now();
		const at = (minutes) => new Date(start + minutes * 60_000);
		run.state("own", "4740", "--session", OWNER);
		run.state("own", "4741", "--session", OTHER);
		declare("relay-4740", "4740", "--wait", "pr:57");
		declare("relay-4741", "4741", "--wait", "pr:57");
		// The resolutions wake both owners: the Desktop thread through its deep
		// link, while the CLI thread stays unresumed.
		const first = await run.round(at(0));
		assert.deepEqual(first.wakes, [{ session: OWNER }]);
		const desktop = JSON.parse(readFileSync(marker(OWNER), "utf8"));
		assert.equal(desktop.state, "queued");
		assert.equal(desktop.opened, at(0).toISOString());
		assert.equal(
			JSON.parse(readFileSync(marker(OTHER), "utf8")).state,
			"unresumed",
		);
		assert.deepEqual(run.messages, []);
		// The next round tells the user of the unresumed wake-up, with its
		// owner's Issue and when it was queued; the deep link is too recent.
		await run.round(at(3));
		assert.equal(run.messages.length, 1);
		assert.match(item(0), /^- 需要你：让停着的会话收到唤醒/);
		assert.ok(
			item(0).includes(
				`${OTHER}（#4741） 自 ${utcNow(at(0))}，线程未能 resume`,
			),
			item(0),
		);
		assert.equal(item(0).includes(OWNER), false);
		assert.match(item(0), /codex resume/);
		const finding = (await run.round(at(4))).findings.find(
			(entry) => entry.key === "codex-wake",
		);
		assert.equal(finding.human, true);
		assert.deepEqual(finding.sessions, []);
		assert.equal(run.messages.length, 1);
		// Past the wait the deep-linked wake-up is still in the queue: it is
		// listed too, and another notice queues no second wake-up.
		declare("relay2-4741", "4741", "--wait", "issue:520");
		await run.round(at(15));
		assert.equal(run.messages.length, 2);
		assert.ok(
			item(1).includes(
				`${OWNER}（#4740） 自 ${utcNow(at(0))}，${utcNow(at(0))} 用 codex:// 打开线程后仍在队列里`,
			),
			item(1),
		);
		assert.ok(item(1).includes(OTHER));
		assert.ok(
			run.notices(OTHER).some((entry) => entry.key === "resolved-relay2-4741"),
		);
		assert.equal(run.wakes(OTHER).length, 1);
		// Desktop takes the deep-linked wake-up: only the CLI thread is left.
		await runs(OWNER, at(20));
		await run.round(at(30));
		assert.equal(run.messages.length, 3);
		assert.equal(item(2).includes(OWNER), false);
		assert.ok(item(2).includes(OTHER));
		// The user reopens the CLI thread: nothing waits, so the item is
		// withdrawn and its delivery forgotten.
		await runs(OTHER, at(35));
		const cleared = await run.round(at(45));
		assert.equal(
			cleared.findings.some((entry) => entry.key === "codex-wake"),
			false,
		);
		assert.equal(run.messages.length, 3);
		assert.equal("human|codex-wake" in sent(), false);
	} finally {
		run.close();
	}
});

// #5595, replaying #5143 on 2026-12-13: the turn a wake-up started ended
// without its hook clearing the marker, and later rounds did not wake the
// owner until its lease expired and it was listed for takeover.
test("a round replaces a wake-up marker whose turn ended without clearing it, and queues none while that turn runs", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		prs: { 57: MERGED },
		issues: { 4770: issue(OWNER) },
		closed: [520],
	};
	const run = harness(world);
	// The owner's rollout, which the round reads for its turns.
	const rollout = join(run.dir, "rollout.jsonl");
	writeFileSync(rollout, "");
	world.sessions[OWNER].path = rollout;
	run.codex.inTurn = (path) => sessionInTurn(path);
	const event = (type, now) =>
		appendFileSync(
			rollout,
			`${JSON.stringify({ timestamp: now.toISOString(), type: "event_msg", payload: { type } })}\n`,
		);
	const declare = (key, ...wait) =>
		run.state(
			...["blocker", "open", key, "--agent", "main", "--issue", "4770"],
			...wait,
		);
	const token = () =>
		JSON.parse(
			readFileSync(join(run.dir, "notice-wakes", `${OWNER}.json`), "utf8"),
		).token;
	try {
		const start = Date.now();
		const at = (minutes) => new Date(start + minutes * 60_000);
		run.state("own", "4770", "--session", OWNER);
		// The owner's last turn has ended: its Stop hook marked it stopped,
		// and a resolution wakes it.
		takeNotices(OWNER, { dir: run.dir, ending: true });
		declare("relay-4770", "--wait", "pr:57");
		assert.deepEqual((await run.round(at(0))).wakes, [{ session: OWNER }]);
		const first = token();
		// Codex takes the wake-up off the queue and its turn starts, and the
		// turn's hook does not run: while the turn runs, a round queues none.
		run.codex.queued.length = 0;
		event("task_started", at(1));
		declare("relay2-4770", "--wait", "issue:520");
		assert.deepEqual((await run.round(at(2))).wakes, []);
		assert.equal(token(), first);
		assert.equal(run.codex.queued.length, 0);
		// The turn ends with the marker left: the next round's resolution
		// wakes the owner under a new marker.
		event("task_complete", at(3));
		declare("relay3-4770", "--wait", "issue:520");
		const ended = await run.round(at(4));
		assert.deepEqual(ended.errors, []);
		assert.deepEqual(ended.wakes, [{ session: OWNER }]);
		assert.notEqual(token(), first);
		const [wake] = run.wakes(OWNER);
		assert.ok(wake.message.includes(token()), wake.message);
		assert.equal(run.codex.queued.length, 1);
	} finally {
		run.close();
	}
});

test("patrol sends the same content-free Orca wake as notify", async () => {
	const sent = [];
	const requestId = "22222222-2222-4222-8222-222222222222";
	const target = { chatId: "33333333-3333-4333-8333-333333333333" };
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		prs: { 57: MERGED },
		issues: { 4770: issue(OWNER) },
		orca: {
			locate: (session) => {
				assert.equal(session, OWNER);
				return target;
			},
			stillBound: (session) => session === OWNER,
			send: (chat, prompt) => {
				assert.equal(chat, target);
				sent.push(prompt);
				return { state: "accepted", requestId };
			},
		},
	};
	const run = harness(world);
	try {
		const rollout = join(run.dir, "rollout.jsonl");
		writeFileSync(
			rollout,
			JSON.stringify({
				type: "session_meta",
				payload: { id: OWNER, originator: "orca_desktop", source: "vscode" },
			}) + "\n",
		);
		world.sessions[OWNER].path = rollout;
		run.state("own", "4770", "--session", OWNER);
		run.state(
			"blocker",
			"open",
			"relay-4770",
			"--agent",
			"main",
			"--issue",
			"4770",
			"--wait",
			"pr:57",
		);
		const report = await run.round();
		assert.deepEqual(report.wakes, [
			{ session: OWNER, transport: "orca", requestId },
		]);
		assert.equal(run.codex.queued.length, 0);
		assert.equal(sent.length, 1);
		assert.ok(sent[0].startsWith(NOTICE_WAKE_PREFIX));
		assert.doesNotMatch(sent[0], /4770|relay/);
	} finally {
		run.close();
	}
});

test("state.mjs own hands the old owner's unread notices about the Issue to the new owner", async () => {
	const NEW = KEEPER;
	const world = {
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[NEW]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
		},
		prs: { 57: MERGED },
		issues: { 4750: issue(OWNER), 4751: issue(OWNER) },
		pulls: [
			agentPull(61, 4750, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
		],
	};
	const run = harness(world);
	const keys = (session) =>
		run
			.notices(session)
			.map((item) => item.key)
			.sort();
	try {
		run.state("own", "4750", "--session", OWNER);
		run.state("own", "4751", "--session", OWNER);
		for (const issue of ["4750", "4751"])
			run.state(
				...["blocker", "open", "relay-4750", "--agent", "main"],
				...["--issue", issue, "--wait", "pr:57"],
			);
		const start = Date.now();
		await run.round(new Date(start));
		run.stateAs(OTHER, "notify", "4750", "#4750 的接口已合入");
		run.stateAs(OTHER, "notify", "4751", "#4751 的接口还在评审");
		// deliver step 3: the new owner tells the old one before it claims.
		run.stateAs(NEW, "notify", "4750", "接手 #4750");
		assert.deepEqual(keys(OWNER), [
			`notify|${OTHER}|#4750`,
			`notify|${OTHER}|#4751`,
			`notify|${NEW}|#4750`,
			"pr-61",
			"resolved-relay-4750",
		]);
		const own = JSON.parse(
			run.state("own", "4750", "--session", NEW, "--force"),
		);
		assert.equal(own.ok, true);
		assert.equal(own.moved, 3);
		// The new owner has what was about #4750, but not its own message; the
		// resolution is about #4751 too, so the old owner keeps it as well.
		assert.deepEqual(keys(NEW), [
			`notify|${OTHER}|#4750`,
			"pr-61",
			"resolved-relay-4750",
		]);
		assert.deepEqual(keys(OWNER), [
			`notify|${OTHER}|#4751`,
			`notify|${NEW}|#4750`,
			"resolved-relay-4750",
		]);
		// With the handoff comment posted, the next round keeps both where they
		// are.
		world.issues[4750] = issue(OWNER, NEW);
		await run.round(new Date(start + 60_000));
		assert.deepEqual(keys(NEW), [
			`notify|${OTHER}|#4750`,
			"pr-61",
			"resolved-relay-4750",
		]);
		assert.deepEqual(keys(OWNER), [
			`notify|${OTHER}|#4751`,
			`notify|${NEW}|#4750`,
			"resolved-relay-4750",
		]);
	} finally {
		run.close();
	}
});

test("a completed takeover hands the lost owner's unread patrol notices to the replacement", async () => {
	const REPLACEMENT = IDLER;
	const start = Date.now();
	const world = {
		sessions: { [OWNER]: { mtimeMs: start - HOUR } },
		prs: { 57: MERGED },
		issues: { 4760: issue(OWNER) },
	};
	const run = harness(world);
	const at = (minutes) => new Date(start + minutes * 60_000);
	try {
		run.state("own", "4760", "--session", OWNER);
		run.state(
			...["blocker", "open", "relay-4760", "--agent", "main"],
			...["--issue", "4760", "--wait", "pr:57"],
		);
		await run.round(at(0));
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["resolved-relay-4760"],
		);
		// The owner's thread is archived before it read the notice; the notice
		// waits for the takeover instead of being withdrawn.
		world.sessions[OWNER].archived = true;
		await run.round(at(1));
		await run.round(at(TAKEOVER_GRACE_MINUTES + 2));
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["resolved-relay-4760"],
		);
		markTakeover(OWNER, REPLACEMENT, { dir: run.dir });
		world.sessions[REPLACEMENT] = { mtimeMs: at(TAKEOVER_GRACE_MINUTES + 3) };
		world.issues[4760] = issue(OWNER, REPLACEMENT);
		const done = await run.round(at(TAKEOVER_GRACE_MINUTES + 5));
		assert.deepEqual(done.errors, []);
		assert.ok(run.takeover()[OWNER].completedAt);
		assert.deepEqual(run.notices(OWNER), []);
		assert.deepEqual(
			run.notices(REPLACEMENT).map((item) => [item.key, item.issues]),
			[["resolved-relay-4760", [4760]]],
		);
	} finally {
		run.close();
	}
});
