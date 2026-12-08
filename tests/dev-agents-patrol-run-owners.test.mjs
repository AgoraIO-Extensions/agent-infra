import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	checkTakeover,
	splitTakeovers,
	TAKEOVER_GRACE_MINUTES,
} from "../scripts/dev-agents/patrol.mjs";
import {
	agentPull,
	BANNED,
	GIB,
	GONE,
	HOUR,
	harness,
	IDLER,
	issue,
	KEEPER,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

test("an Issue routes to its §5.3 claimed session, while a session that still works keeps an Issue claimed by a lost one", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: recent },
			[OTHER]: { mtimeMs: recent },
			[KEEPER]: { mtimeMs: recent },
			[GONE]: { mtimeMs: recent, archived: true },
			[IDLER]: { mtimeMs: Date.now() - 30 * HOUR },
		},
		// OWNER handed #201 over to OTHER without `state.mjs own`. KEEPER took
		// #202 and #203 over without the handoff comment, so §5.3 still names
		// GONE (archived) and IDLER (idle for 30 hours).
		issues: { 201: issue(OWNER, OTHER), 202: issue(GONE), 203: issue(IDLER) },
		pulls: [agentPull(70, 201, { mergeable: "CONFLICTING" })],
	});
	try {
		run.state("own", "201", "--session", OWNER);
		run.state("own", "202", "--session", KEEPER);
		run.state("own", "203", "--session", KEEPER);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["pr-70"],
		);
		assert.deepEqual(run.notices(OWNER), []);
		assert.equal(run.owners()[201].session, OTHER);
		// No second writer: KEEPER keeps both, is asked for the handoff comments,
		// and no takeover is requested for GONE.
		assert.equal(run.owners()[202].session, KEEPER);
		assert.equal(run.owners()[203].session, KEEPER);
		assert.deepEqual(
			run.notices(KEEPER).map((item) => item.key),
			["claim-202", "claim-203"],
		);
		assert.match(
			run.notices(KEEPER)[0].text,
			new RegExp(`Handoff-From: ${GONE}`),
		);
		assert.deepEqual(run.takeover(), {});
		assert.deepEqual(report.owners, {
			corrected: [201],
			mismatched: [202, 203],
			closed: [],
		});
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("closed Issues leave routing: no notice, broadcast, blocked report, takeover or wake-up for them, and the cache drops them", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: recent },
			[OTHER]: { mtimeMs: recent },
			[GONE]: { mtimeMs: recent, archived: true },
			[BANNED]: { mtimeMs: recent, blocked: true },
		},
		closed: [302, 303, 304],
		freeBytes: 10 * GIB,
		prs: {
			56: { repository: {}, pullRequest: { number: 56, state: "MERGED" } },
		},
		deploy: {
			p1: {
				target: "p1",
				status: "chain-failed",
				active: [],
				failure: { run: 77 },
				findings: [{ kind: "chain-failed", detail: "最近一次写入 77 失败。" }],
			},
		},
	});
	try {
		run.state("own", "301", "--session", OWNER);
		run.state("own", "302", "--session", OTHER);
		run.state("own", "303", "--session", GONE);
		run.state("own", "304", "--session", BANNED);
		run.state(
			...["blocker", "open", "pr-56", "--agent", "reviewer", "--issue", "302"],
		);
		run.state(
			...[
				"blocker",
				"open",
				"deploy-p1",
				"--agent",
				"releaser",
				"--issue",
				"302",
			],
		);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		// The low-disk notice reaches only the owner of an open Issue, and the
		// failing deploy chain nobody, since only a closed Issue waits on it.
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["disk"],
		);
		assert.deepEqual(run.notices(OTHER), []);
		assert.deepEqual(run.codex.queued, []);
		assert.deepEqual(run.takeover(), {});
		// A blocked session that owns only a closed Issue is not reported.
		assert.equal(
			report.findings.some((item) => item.key.startsWith("blocked-")),
			false,
		);
		assert.doesNotMatch(run.messages.join("\n"), /封禁/);
		assert.deepEqual(Object.keys(run.owners()), ["301"]);
		assert.deepEqual(report.owners.closed, [302, 303, 304]);
	} finally {
		run.close();
	}
});

test("the owner of an Issue is shown with the state of its session", () => {
	const run = harness();
	try {
		const sessions = join(
			run.dir,
			"codex-home",
			"sessions",
			"2026",
			"12",
			"06",
		);
		mkdirSync(sessions, { recursive: true });
		// A thread that just ran a turn.
		writeFileSync(
			join(sessions, `rollout-2026-12-06T00-00-00-${OWNER}.jsonl`),
			`${JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete" } })}\n`,
		);
		run.state("own", "401", "--session", OWNER);
		run.state("own", "402", "--session", GONE);
		assert.equal(JSON.parse(run.state("owner", "401")).status, "active");
		assert.equal(JSON.parse(run.state("owner", "402")).status, "gone");
		assert.equal(run.state("owner", "403").trim(), "null");
	} finally {
		run.close();
	}
});

test("a lost owner's Issues are taken over only after a grace period, and not once a new session claims them", async () => {
	const start = Date.now();
	const minutes = (n) => new Date(start + n * 60_000);
	const world = () => ({
		sessions: {
			[GONE]: { mtimeMs: start - HOUR, archived: true },
			[OWNER]: { mtimeMs: start },
		},
		issues: { 210: issue(GONE) },
	});
	const waiting = (run) =>
		JSON.parse(
			readFileSync(join(run.dir, "patrol", "takeover-waiting.json"), "utf8"),
		);
	// Nobody steps in: the request waits out the grace period before the
	// heartbeat may open a thread for it.
	const alone = harness(world());
	try {
		alone.state("own", "210", "--session", GONE);
		await alone.round(minutes(0));
		assert.deepEqual(alone.takeover(), {});
		assert.deepEqual(Object.keys(waiting(alone)), [GONE]);
		await alone.round(minutes(TAKEOVER_GRACE_MINUTES + 1));
		assert.deepEqual(Object.keys(alone.takeover()), [GONE]);
		assert.deepEqual(waiting(alone), {});
	} finally {
		alone.close();
	}
	// 2026-12-07 00:14Z: the patrol opened a second session for #4959 and
	// #5001 minutes after the user had opened one. Now the user's claim
	// within the grace period drops the request.
	const raced = world();
	const run = harness(raced);
	try {
		run.state("own", "210", "--session", GONE);
		await run.round(minutes(0));
		raced.issues[210] = issue(GONE, OWNER);
		run.state("own", "210", "--session", OWNER, "--force");
		await run.round(minutes(TAKEOVER_GRACE_MINUTES + 1));
		assert.deepEqual(run.takeover(), {});
		assert.deepEqual(waiting(run), {});
		assert.equal(run.owners()[210].session, OWNER);
	} finally {
		run.close();
	}
});

test("an Issue claimed in the last 30 minutes is left out of a takeover, and claims are read again before one is listed", async () => {
	const start = Date.now();
	const minutes = (n) => new Date(start + n * 60_000);
	// An Issue the given session claimed, by a handoff comment at `at`.
	const claimedBy = (session, at) => {
		const item = issue(OTHER, session);
		item.comments[0].created_at = at.toISOString();
		item.comments[0].updated_at = at.toISOString();
		return item;
	};
	const world = () => ({
		sessions: {
			[GONE]: { mtimeMs: start - HOUR, archived: true },
			[OWNER]: { mtimeMs: start },
		},
		issues: { 210: issue(GONE) },
	});
	const waiting = (run) =>
		JSON.parse(
			readFileSync(join(run.dir, "patrol", "takeover-waiting.json"), "utf8"),
		);

	// The lost session claimed #211 at minute 25: the request listed at
	// minute 0 goes out at minute 31 without it, and takes it 30 minutes after
	// its claim.
	const late = world();
	const run = harness(late);
	try {
		run.state("own", "210", "--session", GONE);
		await run.round(minutes(0));
		late.issues[211] = claimedBy(GONE, minutes(25));
		run.state("own", "211", "--session", GONE);
		await run.round(minutes(31));
		assert.deepEqual(run.takeover()[GONE].issues, [210]);
		await run.round(minutes(56));
		assert.deepEqual(run.takeover()[GONE].issues, [210, 211]);
	} finally {
		run.close();
	}

	// The user's session takes #210 over while the patrol reads the lost
	// session's objective: the request is not listed.
	const raced = world();
	const racing = harness(raced);
	try {
		racing.state("own", "210", "--session", GONE);
		await racing.round(minutes(0));
		racing.codex.objective = async () => {
			raced.issues[210] = claimedBy(OWNER, minutes(31));
			racing.state("own", "210", "--session", OWNER, "--force");
			return null;
		};
		await racing.round(minutes(31));
		assert.deepEqual(racing.takeover(), {});
		assert.deepEqual(Object.keys(waiting(racing)), [GONE]);
		await racing.round(minutes(46));
		assert.deepEqual(racing.takeover(), {});
		assert.deepEqual(waiting(racing), {});
		assert.equal(racing.owners()[210].session, OWNER);
	} finally {
		racing.close();
	}

	// A listed request whose thread is not open yet goes back to waiting when
	// the next round cannot read the Issues, so the heartbeat does not open it
	// after the user's session has taken the Issue over.
	const listed = world();
	const handed = harness(listed);
	try {
		handed.state("own", "210", "--session", GONE);
		await handed.round(minutes(0));
		await handed.round(minutes(31));
		assert.deepEqual(Object.keys(handed.takeover()), [GONE]);
		listed.issues[210] = claimedBy(OWNER, minutes(33));
		handed.state("own", "210", "--session", OWNER, "--force");
		const read = handed.github.issues;
		handed.github.issues = () => {
			throw new Error("Issue 读取失败：timeout");
		};
		await handed.round(minutes(46));
		assert.deepEqual(handed.takeover(), {});
		assert.deepEqual(Object.keys(waiting(handed)), [GONE]);
		handed.github.issues = read;
		await handed.round(minutes(61));
		assert.deepEqual(handed.takeover(), {});
		assert.deepEqual(waiting(handed), {});
	} finally {
		handed.close();
	}

	// Without the second read nothing new is listed this round.
	const failing = harness(world());
	try {
		failing.state("own", "210", "--session", GONE);
		await failing.round(minutes(0));
		const read = failing.github.issues;
		let reads = 0;
		failing.github.issues = (numbers) => {
			reads += 1;
			if (reads === 2) throw new Error("Issue 读取失败：timeout");
			return read(numbers);
		};
		const report = await failing.round(minutes(31));
		assert.deepEqual(failing.takeover(), {});
		assert.deepEqual(Object.keys(waiting(failing)), [GONE]);
		assert.match(report.errors.join("\n"), /takeover: Issue 读取失败/);
		failing.github.issues = read;
		await failing.round(minutes(46));
		assert.deepEqual(Object.keys(failing.takeover()), [GONE]);
	} finally {
		failing.close();
	}
});

test("the heartbeat opens a listed takeover only after a fresh check, and a claim read without its comments confirms nothing", async () => {
	const start = Date.now();
	const minutes = (n) => new Date(start + n * 60_000);
	const world = {
		sessions: {
			[GONE]: { mtimeMs: start - HOUR, archived: true },
			[OWNER]: { mtimeMs: start },
		},
		issues: { 210: issue(GONE) },
	};
	const run = harness(world);
	const waiting = () =>
		JSON.parse(
			readFileSync(join(run.dir, "patrol", "takeover-waiting.json"), "utf8"),
		);
	try {
		run.state("own", "210", "--session", GONE);
		await run.round(minutes(0));
		await run.round(minutes(31));
		assert.deepEqual(Object.keys(run.takeover()), [GONE]);
		// Nothing changed: the heartbeat may open it, and the check reads
		// the claim comments fresh.
		const reads = [];
		const read = run.github.issues;
		run.github.issues = (numbers, options) => {
			reads.push(options);
			return read(numbers);
		};
		const open = await checkTakeover(GONE, {
			dir: run.dir,
			github: run.github,
			now: minutes(32),
		});
		assert.equal(open.ok, true);
		assert.deepEqual(reads, [{ fresh: true }]);
		// The user's session takes #210 over after the request was listed:
		// the check refuses it and sends it back to waiting.
		const handoff = issue(GONE, OWNER);
		handoff.comments[0].created_at = minutes(33).toISOString();
		handoff.comments[0].updated_at = minutes(33).toISOString();
		world.issues[210] = handoff;
		const refused = await checkTakeover(GONE, {
			dir: run.dir,
			github: run.github,
			now: minutes(34),
		});
		assert.equal(refused.ok, false);
		assert.deepEqual(run.takeover(), {});
		assert.deepEqual(Object.keys(waiting()), [GONE]);
		// A failed read refuses too.
		world.issues[210] = issue(GONE);
		await run.round(minutes(70));
		assert.deepEqual(Object.keys(run.takeover()), [GONE]);
		run.github.issues = () => {
			throw new Error("Issue 读取失败：timeout");
		};
		const failed = await checkTakeover(GONE, {
			dir: run.dir,
			github: run.github,
			now: minutes(71),
		});
		assert.equal(failed.ok, false);
		assert.match(failed.reason, /读取失败/);
		assert.deepEqual(run.takeover(), {});
	} finally {
		run.close();
	}
	// An open state alone, without the Issue body and claim comments, does
	// not confirm a request.
	const listed = {
		[GONE]: { listedAt: minutes(0).toISOString(), issues: [210] },
	};
	const partial = splitTakeovers(listed, minutes(40), {
		owners: {},
		claims: new Map([[210, { open: true, claim: null, complete: false }]]),
	});
	assert.deepEqual(Object.keys(partial.waiting), [GONE]);
	const whole = splitTakeovers(listed, minutes(40), {
		owners: {},
		claims: new Map([[210, { open: true, claim: GONE, complete: true }]]),
	});
	assert.deepEqual(Object.keys(whole.ready), [GONE]);
});
