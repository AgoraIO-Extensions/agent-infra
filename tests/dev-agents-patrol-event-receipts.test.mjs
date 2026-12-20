import assert from "node:assert/strict";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { patrol } from "../scripts/dev-agents/patrol.mjs";
import {
	addNotice,
	consumeWake,
	dropNotices,
	finishWakeReview,
	openBlocker,
	own,
	peekNotices,
	startWakeReview,
	takeNotices,
	toolInbox,
	updateBlocker,
	utcNow,
} from "../scripts/dev-agents/state.mjs";
import {
	HOUR,
	harness,
	IDLER,
	issue,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

// A subprocess using wall time would see these notices as already expired.
const NOW = Math.floor(Date.now() / 1000) * 1000 - 48 * HOUR;
const at = (minutes) => new Date(NOW + minutes * 60_000);
const KEY = "event-receipt";
const ISSUE = 5764;

function setup(t) {
	const world = {
		sessions: { [OWNER]: { mtimeMs: NOW } },
		issues: { [ISSUE]: issue(OWNER) },
	};
	const run = harness(world);
	t.after(run.close);
	const own = (minutes, number, session, ...args) =>
		JSON.parse(
			run.stateAt(
				at(minutes),
				"own",
				String(number),
				"--session",
				session,
				...args,
			),
		);
	own(0, ISSUE, OWNER);
	const register = (check, now = 0, conclusion = "等待样本") =>
		openBlocker(KEY, {
			agent: "main",
			issue: ISSUE,
			wait: "event",
			conclusion,
			checkAt: at(check).toISOString(),
			dir: run.dir,
			now: at(now),
		});
	register(0);
	const read = (minutes, ending = false) =>
		takeNotices(OWNER, { dir: run.dir, now: at(minutes), ending });
	const readWake = (minutes) => {
		const { message } = run.codex.queued.shift();
		assert.ok(consumeWake(OWNER, message, { dir: run.dir, now: at(minutes) }));
		return read(minutes);
	};
	const resolveAs = (minutes, session, key = KEY) => {
		run.env.CODEX_THREAD_ID = session;
		try {
			run.stateAt(at(minutes), "blocker", "update", key, "resolved");
		} finally {
			run.env.CODEX_THREAD_ID = "";
		}
	};
	const addOtherWaiter = () => {
		const number = ISSUE + 1;
		world.sessions[OTHER] = { mtimeMs: NOW };
		world.issues[number] = issue(OTHER);
		own(0, number, OTHER);
		openBlocker(KEY, {
			agent: "main",
			issue: number,
			wait: "event",
			conclusion: "等待样本",
			dir: run.dir,
			now: at(0),
		});
		return number;
	};
	return {
		...run,
		world,
		own,
		register,
		read,
		readWake,
		resolveAs,
		addOtherWaiter,
	};
}

test("an event resolved during the patrol round only notifies its other waiter", async (t) => {
	const run = setup(t);
	run.addOtherWaiter();

	const readIssues = run.github.issues;
	run.github.issues = (...args) => {
		run.github.issues = readIssues;
		// The round has already read the sessions and the blocker.
		run.resolveAs(1, OWNER);
		return readIssues(...args);
	};

	const first = await run.round(at(2));
	assert.deepEqual(first.errors, []);
	assert.deepEqual(
		run.notices(OTHER).map(({ key }) => key),
		[`resolved-${KEY}`],
	);
	assert.equal(run.wakes(OTHER).length, 1);
	assert.deepEqual(run.notices(OWNER), []);
	assert.deepEqual(run.wakes(OWNER), []);
	const repeated = await run.round(at(32));
	assert.deepEqual(repeated.delivery.notices, []);
	assert.deepEqual(repeated.wakes, []);
	assert.equal(run.notices(OTHER).length, 1);
	assert.deepEqual(run.notices(OWNER), []);

	run.world.sessions[IDLER] = { mtimeMs: NOW };
	run.world.issues[ISSUE] = issue(OWNER, IDLER);
	run.own(33, ISSUE, IDLER, "--force");
	await run.round(at(34));
	assert.deepEqual(
		run.notices(IDLER).map(({ key }) => key),
		[`resolved-${KEY}`],
	);
	assert.equal(run.wakes(IDLER).length, 1);
});

test("an event resolution without the waiting owner's CLI identity still reaches them", async (t) => {
	for (const [source, resolve] of [
		["missing CLI identity", (run) => run.resolveAs(1, "")],
		["invalid CLI identity", (run) => run.resolveAs(1, `${OWNER} `)],
		["different CLI session", (run) => run.resolveAs(1, OTHER)],
		[
			"library under a Codex environment",
			(run) => {
				const previous = process.env.CODEX_THREAD_ID;
				process.env.CODEX_THREAD_ID = OWNER;
				try {
					updateBlocker(KEY, { dir: run.dir, now: at(1), status: "resolved" });
				} finally {
					if (previous === undefined) delete process.env.CODEX_THREAD_ID;
					else process.env.CODEX_THREAD_ID = previous;
				}
			},
		],
	]) {
		await t.test(source, async (t) => {
			const run = setup(t);
			resolve(run);
			await run.round(at(2));
			assert.deepEqual(
				run.notices(OWNER).map(({ key }) => key),
				[`resolved-${KEY}`],
			);
			assert.equal(run.wakes(OWNER).length, 1);
		});
	}
});

test("reopening or resolving again without a CLI identity clears self-resolution", async (t) => {
	for (const reopen of [false, true]) {
		await t.test(reopen ? "reopened" : "resolved again", async (t) => {
			const run = setup(t);
			run.resolveAs(1, OWNER);
			assert.deepEqual((await run.round(at(2))).delivery.notices, []);
			if (reopen) run.register(100, 3);
			updateBlocker(KEY, { dir: run.dir, now: at(4), status: "resolved" });
			await run.round(at(5));
			assert.deepEqual(
				run.notices(OWNER).map(({ key }) => key),
				[`resolved-${KEY}`],
			);
			assert.equal(run.wakes(OWNER).length, 1);
		});
	}
});

test("a reopened event resolved in the same second gets its own delivery", async (t) => {
	const run = setup(t);
	run.addOtherWaiter();
	const recipients = (report) =>
		report.delivery.notices.map(({ session }) => session).sort();

	run.resolveAs(1, OWNER);
	assert.deepEqual(recipients(await run.round(at(2))), [OTHER]);
	assert.deepEqual(recipients(await run.round(at(3))), []);
	assert.equal(run.notices(OTHER).length, 1);

	run.register(100, 1, "再次等待样本");
	updateBlocker(KEY, { dir: run.dir, now: at(1), status: "resolved" });
	assert.deepEqual(recipients(await run.round(at(4))), [OWNER, OTHER]);
	assert.deepEqual(recipients(await run.round(at(5))), []);
	for (const session of [OWNER, OTHER]) {
		const [notice, ...extra] = run.notices(session);
		assert.match(notice.text, /再次等待样本/);
		assert.deepEqual(extra, []);
	}
});

test("old event resolution receipts still deduplicate and keep their unread notice", async (t) => {
	const run = setup(t);
	run.register(100);
	await run.round(at(0));
	// An earlier version had eventRegistration on the wait but used a
	// session, key and timestamp receipt for its resolution.
	const updatedAt = utcNow(at(1));
	writeFileSync(
		join(run.dir, "blockers", `${KEY}.json`),
		JSON.stringify({ ...run.blocker(KEY), status: "resolved", updatedAt }),
	);
	writeFileSync(
		join(run.dir, "patrol", "woken.json"),
		JSON.stringify({ [`${OWNER}|${KEY}|${updatedAt}`]: utcNow(at(2)) }),
	);
	addNotice(
		OWNER,
		{
			key: `resolved-${KEY}`,
			state: "resolved",
			text: "旧解除通知",
			issues: [ISSUE],
		},
		{ dir: run.dir, now: at(2) },
	);
	const unread = run.notices(OWNER);
	const report = await run.round(at(3));
	assert.deepEqual(report.delivery.notices, []);
	assert.deepEqual(report.wakes, []);
	assert.deepEqual(run.notices(OWNER), unread);

	run.register(100, 1, "新一轮");
	updateBlocker(KEY, { dir: run.dir, now: at(1), status: "resolved" });
	assert.deepEqual((await run.round(at(4))).wakes, [{ session: OWNER }]);
	assert.match(run.notices(OWNER)[0].text, /新一轮/);
});

test("a long turn keeps an unread resolution transferred to the resolver and receives independent delivery", async (t) => {
	const run = setup(t);
	const otherIssue = run.addOtherWaiter();
	let inTurn = true;
	run.codex.inTurn = (path) => inTurn && path === `${OWNER}.jsonl`;
	run.resolveAs(1, OWNER);
	assert.deepEqual((await run.round(at(2))).wakes, [{ session: OTHER }]);
	assert.deepEqual(run.notices(OWNER), []);

	run.world.issues[otherIssue] = issue(OTHER, OWNER);
	run.own(3, otherIssue, OWNER, "--force");
	const transferred = run.notices(OWNER);
	assert.deepEqual(
		transferred.map(({ key, issues }) => [key, issues]),
		[[`resolved-${KEY}`, [otherIssue]]],
	);
	for (const minutes of [33, 63]) {
		const report = await run.round(at(minutes));
		assert.deepEqual(report.delivery.notices, []);
		assert.deepEqual(report.wakes, []);
		assert.deepEqual(run.notices(OWNER), transferred);
	}

	openBlocker("independent-merge", {
		agent: "main",
		issue: ISSUE,
		wait: "pr:57",
		dir: run.dir,
		now: at(64),
	});
	run.world.prs = {
		57: { repository: {}, pullRequest: { number: 57, state: "MERGED" } },
	};
	inTurn = false;
	const report = await run.round(at(65));
	assert.deepEqual(report.errors, []);
	assert.deepEqual(report.wakes, [{ session: OWNER }]);
	assert.deepEqual(
		run
			.notices(OWNER)
			.map(({ key, issues }) => [key, issues])
			.sort(([left], [right]) => left.localeCompare(right)),
		[
			[`resolved-${KEY}`, [otherIssue]],
			["resolved-independent-merge", [ISSUE]],
		],
	);
});

test("patrol distinguishes its due event notice from actual receipt", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	const unread = await run.round(at(240));
	assert.equal(unread.eventChecks?.[0]?.state, "unread");
	assert.deepEqual(unread.wakes, []);
	assert.equal(run.readWake(241).length, 1);
	const received = await run.round(at(242));
	assert.equal(received.eventChecks?.[0]?.state, "received");
	assert.equal(received.eventChecks[0].receivedAt, at(241).toISOString());
});

test("a stopped current owner gets one merged follow-up thirty minutes after receipt", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	const [initial] = run.readWake(5);
	assert.deepEqual(run.read(6, true), []);
	assert.deepEqual((await run.round(at(34))).wakes, []);
	const due = await run.round(at(35));
	assert.deepEqual(due.wakes, [{ session: OWNER }]);
	assert.equal(due.eventChecks[0].remindedAt, at(35).toISOString());
	const [followUp] = run.readWake(36);
	assert.match(followUp.text, /复查通知已收件/);
	const instructions = (text) => text.split(" 在等它。")[1];
	assert.ok(instructions(initial.text));
	assert.equal(instructions(followUp.text), instructions(initial.text));
	assert.match(instructions(initial.text), /保留原登记.*24 小时兜底/);
	assert.match(instructions(initial.text), /明确.*--check-at/);
	assert.deepEqual((await run.round(at(240))).wakes, []);
	assert.deepEqual(run.messages, []);
});

test("an unchanged event keeps its check and receipt while a new fact starts a fresh wait", async (t) => {
	const run = setup(t);
	const register = (minute, conclusion) =>
		openBlocker(KEY, {
			agent: "main",
			issue: ISSUE,
			wait: "event",
			conclusion,
			dir: run.dir,
			now: at(minute),
		});
	await run.round(at(0));
	run.readWake(1);
	const unchanged = register(2, "等待样本").record;
	assert.equal(Date.parse(unchanged.checkAt), at(0).getTime());
	const report = await run.round(at(31));
	assert.equal(report.eventChecks[0].state, "received");
	assert.equal(report.wakes.length, 1);
	run.readWake(32);
	assert.deepEqual((await run.round(at(120))).wakes, []);
	assert.deepEqual((await run.round(at(1439))).wakes, []);
	assert.equal((await run.round(at(1440))).wakes.length, 1);
	run.readWake(1441);

	register(1500, "已收到首批样本，等待第二批");
	assert.deepEqual((await run.round(at(2939))).wakes, []);
	assert.equal((await run.round(at(2940))).wakes.length, 1);
	assert.match(run.readWake(2941)[0].text, /已收到首批样本，等待第二批/);
});

test("an owner that records an unchanged event suppresses its receipt follow-up but keeps the fallback", async (t) => {
	const run = setup(t);
	const confirm = (session, issue, now) =>
		openBlocker(KEY, {
			agent: "main",
			issue,
			session,
			wait: "event",
			conclusion: "等待样本",
			dir: run.dir,
			now: at(now),
		});
	run.world.sessions[OTHER] = { mtimeMs: NOW };
	run.world.issues[5765] = issue(OWNER);
	run.world.issues[5766] = issue(OTHER);
	for (const [number, session] of [
		[5765, OWNER],
		[5766, OTHER],
	]) {
		run.own(0, number, session);
		confirm(session, number, 0);
	}
	await run.round(at(0));
	const received = run.readWake(1);
	assert.deepEqual(received[0].issues, [ISSUE, 5765]);
	startWakeReview(OWNER, "wake-turn", received, { dir: run.dir });
	confirm(OTHER, 5765, 2);
	confirm(OWNER, ISSUE, 2);
	assert.deepEqual(run.read(3, true), []);
	const stop = finishWakeReview(OWNER, "wake-turn", {
		dir: run.dir,
		now: at(3),
	});
	assert.match(stop, /#5765/);
	assert.doesNotMatch(stop, /#5764/);
	const review = await run.round(at(45));
	assert.deepEqual(
		review.eventChecks.map(({ issue, state }) => [issue, state]),
		[
			[ISSUE, "reviewed"],
			[5765, "received"],
			[5766, "unread"],
		],
	);
	assert.deepEqual(
		run.read(46).map((notice) => notice.issues),
		[[5765]],
	);
	assert.deepEqual((await run.round(at(120))).wakes, []);
	assert.deepEqual((await run.round(at(1439))).wakes, []);
	await run.round(at(1440));
	assert.deepEqual(
		run.read(1441).flatMap((notice) => notice.issues),
		[ISSUE, 5765],
	);
});

test("an unchanged owner review withdraws an already queued follow-up before hook receipt", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	run.readWake(1);
	assert.deepEqual((await run.round(at(31))).wakes, [{ session: OWNER }]);
	openBlocker(KEY, {
		agent: "main",
		issue: ISSUE,
		session: OWNER,
		wait: "event",
		conclusion: "等待样本",
		dir: run.dir,
		now: at(32),
	});
	assert.deepEqual(run.readWake(33), []);
});

test("a new event fact due at the old window is delivered without waiting for the daily retry", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	const [old] = run.notices(OWNER);
	const register = () =>
		openBlocker(KEY, {
			agent: "main",
			issue: ISSUE,
			wait: "event",
			conclusion: "已收到首批样本，等待第二批",
			checkAt: at(0).toISOString(),
			dir: run.dir,
			now: at(1),
		});
	register();
	assert.deepEqual(peekNotices(OWNER, { dir: run.dir, now: at(1) }), []);
	await run.round(at(1));
	const [fresh] = run.notices(OWNER);
	assert.ok(fresh);
	assert.notEqual(fresh.eventCheckId, old.eventCheckId);
	assert.match(fresh.text, /已收到首批样本，等待第二批/);

	register();
	await run.round(at(2));
	assert.deepEqual(run.notices(OWNER), [fresh]);
	assert.match(run.readWake(3)[0].text, /已收到首批样本，等待第二批/);
});

test("repeating the same fractional review time preserves its registration and delivery", async (t) => {
	const run = setup(t);
	const timestamp = (minute) => new Date(at(minute).getTime() + 321);
	const schedule = (now, check, time = timestamp(check).toISOString()) =>
		openBlocker(KEY, {
			agent: "main",
			issue: ISSUE,
			wait: "event",
			conclusion: "等待样本",
			checkAt: time,
			dir: run.dir,
			now: at(now),
		});
	schedule(0, 1);
	await run.round(timestamp(1));
	const [first] = run.notices(OWNER);
	for (const minute of [2, 3, 4]) {
		const sameTimeInBeijing = new Date(timestamp(1).getTime() + 8 * HOUR)
			.toISOString()
			.replace("Z", "+08:00");
		schedule(
			minute,
			1,
			minute === 3 ? sameTimeInBeijing : timestamp(1).toISOString(),
		);
		await run.round(at(minute));
		assert.deepEqual(run.notices(OWNER), [first]);
	}
	schedule(5, 6);
	const before = await run.round(at(6));
	assert.equal(before.delivery.notices.length, 0);
	await run.round(timestamp(6));
	const [fresh] = run.readWake(7);
	assert.notEqual(fresh.eventCheckId, first.eventCheckId);
});

test("adding another Issue preserves the first Issue's unread review without replaying a received review", async (t) => {
	for (const received of [false, true]) {
		await t.test(received ? "received" : "unread", async (t) => {
			const run = setup(t);
			await run.round(at(0));
			const first = run.notices(OWNER)[0];
			if (received) run.readWake(1);
			run.world.issues[5765] = issue(OWNER);
			run.own(2, 5765, OWNER);
			openBlocker(KEY, {
				agent: "main",
				issue: 5765,
				wait: "event",
				conclusion: "等待样本",
				dir: run.dir,
				now: at(2),
			});
			await run.round(at(3));
			const notices = run.readWake(4);
			assert.deepEqual(
				notices.map((notice) => notice.issues),
				received ? [[5765]] : [[ISSUE], [5765]],
			);
			if (!received) {
				assert.equal(notices[0].expiresAt, first.expiresAt);
				assert.equal(notices[0].eventCheckId, first.eventCheckId);
			}
		});
	}
});

test("active turn, incomplete claim and unknown queue defer the follow-up", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	run.readWake(1);
	run.codex.inTurn = () => true;
	assert.deepEqual((await run.round(at(31))).wakes, []);
	run.codex.inTurn = () => false;
	run.world.issues[ISSUE] = { type: "Issue", open: true };
	assert.deepEqual((await run.round(at(32))).wakes, []);
	run.world.issues[ISSUE] = issue(OWNER);
	const inQueue = run.codex.inQueue;
	run.codex.inQueue = () => null;
	assert.deepEqual((await run.round(at(33))).wakes, []);
	run.codex.inQueue = inQueue;
	assert.deepEqual((await run.round(at(34))).wakes, [{ session: OWNER }]);
});

test("an uncertain follow-up send is reserved once even across later rounds", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	run.readWake(1);
	let attempts = 0;
	run.codex.queue = () => {
		attempts++;
		return "发送超时";
	};
	const first = await run.round(at(31));
	assert.match(first.errors.join(" "), /发送超时/);
	assert.deepEqual((await run.round(at(90))).wakes, []);
	assert.equal(attempts, 1);
	assert.deepEqual(run.messages, []);
});

test("a later registration or resolution invalidates the queued old reminder before hook receipt", async (t) => {
	for (const action of ["rescheduled", "resolved"]) {
		await t.test(action, async (t) => {
			const run = setup(t);
			await run.round(at(0));
			run.readWake(1);
			assert.equal((await run.round(at(31))).wakes.length, 1);
			if (action === "rescheduled") run.register(90, 32);
			else
				updateBlocker(KEY, { dir: run.dir, now: at(32), status: "resolved" });
			assert.deepEqual(run.readWake(33), []);
			const result = await run.round(at(34));
			assert.equal(result.eventChecks[0].state, action);
		});
	}
});

test("withdrawal, missing notice, expiry and transfer never prove receipt", async (t) => {
	for (const action of ["withdrawal", "missing", "expired", "transfer"]) {
		await t.test(action, async (t) => {
			const run = setup(t);
			await run.round(at(0));
			if (action === "withdrawal")
				dropNotices(OWNER, (notice) => notice.key === `check-${KEY}`, {
					dir: run.dir,
					now: at(1),
				});
			if (action === "missing")
				rmSync(join(run.dir, "notices", `${OWNER}.json`));
			if (action === "transfer") {
				run.world.issues[ISSUE] = issue(OWNER, OTHER);
				run.world.sessions[OTHER] = { mtimeMs: NOW };
				run.own(1, ISSUE, OTHER, "--force");
				takeNotices(OTHER, { dir: run.dir, now: at(1) });
			}
			const time = action === "expired" ? 1440 : 1;
			assert.deepEqual(run.readWake(time), []);
			const report = await run.round(at(time + 30));
			assert.equal(
				report.eventChecks[0]?.state,
				action === "expired" ? "expired" : "unavailable",
			);
			assert.equal(report.eventChecks[0]?.receivedAt, undefined);
			assert.ok(
				report.delivery.notices.every(
					(notice) => !notice.key.startsWith("event-reminder-"),
				),
			);
		});
	}
});

test("old daily dedup and inbox records are readable without inventing a receipt", async (t) => {
	const run = setup(t);
	const blocker = run.blocker(KEY);
	delete blocker.eventRegistration;
	writeFileSync(
		join(run.dir, "blockers", `${KEY}.json`),
		JSON.stringify(blocker),
	);
	await run.round(at(0));
	const path = join(run.dir, "notices", `${OWNER}.json`);
	const notices = run.notices(OWNER);
	delete notices[0].eventCheckId;
	writeFileSync(path, JSON.stringify(notices));
	rmSync(join(run.dir, "event-checks", `${OWNER}.json`));
	assert.match(run.readWake(1)[0].text, /到了复查时间/);
	const withinDay = await run.round(at(240));
	assert.deepEqual(withinDay.wakes, []);
	assert.deepEqual(withinDay.eventChecks, []);
	assert.equal((await run.round(at(1440))).wakes.length, 1);
});

test("a shared event only follows up on receipts for Issues the session still owns", async (t) => {
	const run = setup(t);
	run.world.sessions[OTHER] = { mtimeMs: NOW };
	run.world.issues[5765] = issue(OWNER);
	run.world.issues[5766] = issue(OTHER);
	for (const [number, session] of [
		[5765, OWNER],
		[5766, OTHER],
	]) {
		run.own(0, number, session);
		openBlocker(KEY, {
			agent: "main",
			issue: number,
			wait: "event",
			conclusion: "等待样本",
			checkAt: at(0).toISOString(),
			dir: run.dir,
			now: at(0),
		});
	}
	assert.equal((await run.round(at(0))).wakes.length, 2);
	assert.deepEqual(run.readWake(1)[0].issues, [ISSUE, 5765]);
	run.world.issues[5765] = issue(OWNER, OTHER);
	run.own(2, 5765, OTHER, "--force");
	const report = await run.round(at(31));
	assert.deepEqual(
		report.eventChecks.map(({ session, issue, state }) => [
			session,
			issue,
			state,
		]),
		[
			[OWNER, ISSUE, "received"],
			[OWNER, 5765, "unavailable"],
			[OTHER, 5766, "unread"],
		],
	);
	const reminder = run
		.read(32)
		.find((notice) => notice.state === "event-reminder");
	assert.deepEqual(reminder.issues, [ISSUE]);
	assert.doesNotMatch(reminder.text, /#5765|#5766/);
});

test("a transferred event notice still follows its original registration", async (t) => {
	for (const action of ["rescheduled", "resolved before transfer"]) {
		await t.test(action, async (t) => {
			const run = setup(t);
			await run.round(at(0));
			if (action === "resolved before transfer")
				updateBlocker(KEY, { dir: run.dir, now: at(1), status: "resolved" });
			const transfer = run.own(1, ISSUE, OTHER, "--force");
			assert.equal(transfer.moved, action === "rescheduled" ? 1 : 0);
			if (action === "rescheduled") run.register(90, 2);
			assert.deepEqual(takeNotices(OTHER, { dir: run.dir, now: at(3) }), []);
		});
	}
});

test("partial transfer preserves both sessions' own outstanding Issues and the new owner's receipt", async (t) => {
	const run = setup(t);
	run.world.sessions[OTHER] = { mtimeMs: NOW };
	run.world.issues[5765] = issue(OWNER);
	run.world.issues[5766] = issue(OTHER);
	for (const [number, session] of [
		[5765, OWNER],
		[5766, OTHER],
	]) {
		run.own(0, number, session);
		openBlocker(KEY, {
			agent: "main",
			issue: number,
			wait: "event",
			conclusion: "等待样本",
			checkAt: at(0).toISOString(),
			dir: run.dir,
			now: at(0),
		});
	}
	await run.round(at(0));
	run.world.issues[ISSUE] = issue(OWNER, OTHER);
	run.own(1, ISSUE, OTHER, "--force");
	const original = run.read(1);
	assert.deepEqual(
		original.map((notice) => notice.issues),
		[[5765]],
	);
	assert.doesNotMatch(original[0].text, /#5764/);
	const successor = takeNotices(OTHER, { dir: run.dir, now: at(1) });
	assert.deepEqual(successor.flatMap((notice) => notice.issues).sort(), [
		ISSUE,
		5766,
	]);
	assert.ok(successor.every((notice) => !notice.text.includes("#5765")));
	const report = await run.round(at(2));
	assert.deepEqual(
		report.eventChecks
			.filter((row) => row.receivedAt)
			.map(({ session, issue }) => [session, issue]),
		[
			[OWNER, 5765],
			[OTHER, 5766],
		],
	);
});

test("a same-second registration made during patrol survives its old follow-up decision", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	run.readWake(1);
	run.codex.inQueue = () => {
		run.register(0, 0, "已收到首批样本，等待第二批");
		return false;
	};
	const report = await run.round(at(31));
	assert.deepEqual(report.wakes, []);
	assert.equal(report.eventChecks[0].state, "changed");
	assert.equal(report.eventChecks[0].remindedAt, undefined);
});

test("dry-run reports a due reminder without writing or sending it", async (t) => {
	const run = setup(t);
	await run.round(at(0));
	run.readWake(1);
	const snapshot = () =>
		readdirSync(run.dir, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => {
				const path = join(entry.parentPath, entry.name);
				return [path, readFileSync(path, "utf8")];
			});
	const before = snapshot();
	const report = await patrol({
		dir: run.dir,
		github: run.github,
		codex: run.codex,
		checkout: "/checkout",
		diskPath: run.dir,
		targets: [],
		now: at(31),
		wake: true,
		dryRun: true,
	});
	assert.deepEqual(report.wakes, [{ session: OWNER }]);
	assert.deepEqual(snapshot(), before);
	assert.deepEqual(run.codex.queued, []);
	assert.deepEqual(run.messages, []);
});

test("patrol tracks a recovered review in its current ownership period", async (t) => {
	const run = setup(t);
	run.world.sessions[OTHER] = { mtimeMs: NOW };
	await run.round(at(0));
	const { message } = run.codex.queued.shift();
	assert.ok(consumeWake(OWNER, message, { dir: run.dir, now: at(1) }));
	const obstacle = join(run.dir, "notices", `${OTHER}.json.${process.pid}.tmp`);
	mkdirSync(obstacle);
	assert.ok(
		own(ISSUE, OTHER, { dir: run.dir, now: at(1), force: true }).moveError,
	);
	rmSync(obstacle, { recursive: true });
	own(ISSUE, OWNER, { dir: run.dir, now: at(2), force: true });
	const addClaims = (...handoffs) => {
		const claim = issue(OWNER, ...handoffs);
		for (const [index, comment] of claim.comments.entries()) {
			comment.created_at = at(index + 1).toISOString();
			comment.updated_at = comment.created_at;
		}
		run.world.issues[ISSUE] = claim;
	};
	addClaims(OTHER, OWNER);
	const state = async (minutes) =>
		(await run.round(at(minutes))).eventChecks.find(
			({ session }) => session === OWNER,
		);
	assert.equal((await state(2)).state, "unread");
	const read = (receipt) =>
		toolInbox(OWNER, OWNER, {
			dir: run.dir,
			now: at(3),
			receive: true,
			receipt,
		});
	const batch = read();
	assert.match(batch, /等待样本/);
	const inner = batch.match(/中间回执 ([0-9a-f]+)/)?.[1];
	const tail = batch.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
	assert.ok(inner && tail);
	assert.equal(read(`${inner} ${tail}`), "");
	assert.deepEqual(run.read(3, true), []);
	assert.equal((await state(4)).state, "received");
	const reminder = await state(35);
	assert.equal(reminder.state, "received");
	assert.ok(reminder.remindedAt);
	assert.ok(run.notices(OWNER).some(({ state }) => state === "event-reminder"));
	openBlocker(KEY, {
		agent: "main",
		issue: ISSUE,
		session: OWNER,
		wait: "event",
		conclusion: "等待样本",
		dir: run.dir,
		now: at(36),
	});
	assert.equal((await state(37)).state, "reviewed");
	addClaims(OTHER, OWNER, OTHER, OWNER);
	assert.equal((await state(38)).state, "unavailable");
});
