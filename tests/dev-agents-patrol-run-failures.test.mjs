import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	codexDesktopAdapter,
	githubAdapter,
	MIN_FREE_GIB,
} from "../scripts/dev-agents/patrol.mjs";
import { renewLease, takeNotices } from "../scripts/dev-agents/state.mjs";
import {
	ASK_ARGS,
	agentPull,
	fakeDesktop,
	fakeGithub,
	GIB,
	GONE,
	HOUR,
	harness,
	issue,
	OTHER,
	OWNER,
	openPull,
} from "./dev-agents-patrol-harness.mjs";

// How each adapter method fails in practice: most reads throw, the GitHub
// status read reports a network error, `codex queue` returns its error and a
// thread goal that cannot be read is null.
const FAILURES = {
	status: () => ({ error: "network", detail: "injected" }),
	queue: () => "codex queue 退出码 1：injected",
	objective: async () => null,
	inQueue: () => null,
};

// A world with something for every kind of finding and wake-up: a person's
// task for the user and one for an external party, a PR with a conflict and a
// blocker waiting on it, timed and conditioned blockers, a failing deploy chain,
// an Issue handed over in §5.3, one whose claim names an archived session, one
// owned by an archived session with a thread goal (a takeover), an event due in
// round 2 (a wake-up), a low disk the cleanup does not fix, a `disk` blocker
// registered before low disk stopped being one (#5485), the built-in `github`
// blocker, a blocker waiting on another blocker, and a deploy target the
// patrol scans.
const OBJECTIVE = "推进 #907 的生产样本收集直到关闭";

function world() {
	const recent = Date.now() - HOUR;
	return {
		// p1 has a deploy blocker; production is found by the regular scan.
		targets: ["p1", "production"],
		freeBytes: (MIN_FREE_GIB - 10) * GIB,
		// The cleanup removes a merged worktree and leaves a dirty one.
		cleanup: [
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
		objectives: { [GONE]: OBJECTIVE },
		sessions: {
			[OWNER]: { mtimeMs: recent },
			[OTHER]: { mtimeMs: recent },
			[GONE]: { mtimeMs: recent, archived: true },
		},
		// #902 was handed over in §5.3; #906 still names an archived session.
		issues: { 902: issue(GONE, OTHER), 906: issue(GONE), 907: issue(GONE) },
		closed: [905],
		pulls: [
			agentPull(90, 901, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
			// Checks passed with no review of the head: its owner is told and
			// woken; round 2 pushes a new head, which is told again.
			agentPull(93, 901, {
				mergeStateStatus: "CLEAN",
				requiredChecks: "passed",
				headSha: "c".repeat(40),
				headReviewed: false,
			}),
		],
		prs: {
			90: openPull(90, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				threads: ["someone"],
			}),
			91: openPull(91, { isDraft: true }),
		},
		merges: { 92: "a".repeat(40) },
		histories: {},
		deploy: {
			production: {
				target: "production",
				status: "chain-failed",
				active: [],
				lastWrite: { run: 88, conclusion: "failure" },
				failure: { run: 88 },
				findings: [{ kind: "chain-failed", detail: "最近一次写入 88 失败。" }],
			},
			p1: {
				target: "p1",
				status: "chain-failed",
				active: [],
				lastWrite: { run: 77, conclusion: "failure" },
				failure: { run: 77 },
				findings: [{ kind: "chain-failed", detail: "最近一次写入 77 失败。" }],
				deployed: {
					run: 70,
					version: null,
					sourceSha: "b".repeat(40),
					receipt: "job 1 回读",
				},
			},
		},
	};
}

function register(run, start) {
	// The live sessions' hooks renew their leases, as installed hooks do; the
	// archived session's lease no longer matters.
	for (const session of [OWNER, OTHER])
		renewLease(session, { dir: run.dir, now: new Date(start) });
	run.state("own", "901", "--session", OWNER);
	run.state("own", "902", "--session", OWNER);
	run.state("own", "903", "--session", OTHER);
	run.state("own", "905", "--session", OTHER);
	run.state("own", "906", "--session", OTHER);
	run.state("own", "907", "--session", GONE);
	run.state(
		...["blocker", "open", "human-901", "--agent", "main", "--issue", "901"],
		...["--who", "user", "--action", "确认一次生产回滚演练"],
		...["--reason", "irreversible"],
		...ASK_ARGS,
	);
	run.state(
		...["blocker", "open", "human-903", "--agent", "main", "--issue", "903"],
		...["--who", "外部网关运行方", "--action", "回复两段请求的上游耗时"],
		...["--reason", "external"],
		...ASK_ARGS,
	);
	run.state(
		"blocker",
		"open",
		"pr-90",
		"--agent",
		"reviewer",
		"--issue",
		"903",
	);
	const wait = (key, condition, ...extra) =>
		run.state(
			"blocker",
			"open",
			key,
			"--agent",
			"main",
			"--issue",
			"901",
			"--wait",
			condition,
			...extra,
		);
	wait("draft-91", "pr:91");
	wait("open-904", "issue:904");
	wait("p1-92", "deployed:p1:92");
	wait(
		"sample-901",
		"event",
		"--conclusion",
		"生产出现符合条件的样本",
		"--check-at",
		new Date(start + 30_000).toISOString(),
	);
	run.stateAs(
		OWNER,
		"blocker",
		"open",
		"deploy-p1",
		"--agent",
		"releaser",
		"--issue",
		"901",
	);
	// The disk stays low after the cleanup, and a `disk` blocker written before
	// #5485 is resolved all the same. GitHub answers, so its blocker clears and
	// so does the blocker waiting on it. #903's owner has no wake-up queued
	// before round 2.
	writeFileSync(
		join(run.dir, "blockers", "disk.json"),
		`${JSON.stringify({
			key: "disk",
			kind: "global",
			status: "investigating",
			investigator: "main",
			claimedAt: new Date(start).toISOString().replace(/\.\d{3}Z$/, "Z"),
			conclusion: "",
			waiting: [901],
		})}\n`,
	);
	run.state("blocker", "open", "github", "--agent", "main", "--issue", "902");
	run.state(
		...["blocker", "open", "after-github", "--agent", "main"],
		...["--issue", "903", "--wait", "blocker:github"],
	);
}

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

// Everything a round can leave behind for anyone. After each round the
// sessions read their notices, as their hooks do, so a notice written again
// later shows up as a second delivery. Times within ten minutes of the first
// round are kept as seconds since it, so runs with their own clocks compare.
function observe(run, start, delivered) {
	const read = (path, fallback) =>
		existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
	const relative = (value) =>
		JSON.parse(
			JSON.stringify(value).replace(ISO, (at) => {
				const offset = Date.parse(at) - (start - (start % 1000));
				return Math.abs(offset) <= 600_000
					? `+${Math.floor(offset / 1000)}s`
					: at;
			}),
		);
	const folder = join(run.dir, "notices");
	for (const name of existsSync(folder) ? readdirSync(folder).sort() : []) {
		const session = name.replace(/\.json$/, "");
		for (const { key, state, text, at } of takeNotices(session, {
			dir: run.dir,
		}))
			delivered.push(relative({ session, key, state, text, at }));
	}
	const patrol = join(run.dir, "patrol");
	const registration = run.blocker("sample-901").eventRegistration;
	const wakeReceipts = Object.fromEntries(
		Object.entries(read(join(patrol, "woken.json"), {})).map(([id, at]) => [
			id.replace(`|${registration}|`, "|<registration>|"),
			at,
		]),
	);
	return {
		messages: run.messages.length,
		// A notice wake-up carries a random token; runs compare without it.
		queued: run.codex.queued.map(
			(item) =>
				`${item.session} ${item.message.replace(/(通知唤醒 )[0-9a-f-]{36}/, "$1<token>")}`,
		),
		delivered: [...delivered],
		sent: read(join(patrol, "sent.json"), {}),
		woken: relative(wakeReceipts),
		// A takeover request waits out the grace period in
		// takeover-waiting.json before takeover.json lists it; the three rounds
		// span two minutes, so it is read from either file.
		takeover: relative({
			...read(join(patrol, "takeover-waiting.json"), {}),
			...read(join(patrol, "takeover.json"), {}),
		}),
		blockers: Object.fromEntries(
			readdirSync(join(run.dir, "blockers")).map((name) => [
				name,
				read(join(run.dir, "blockers", name), {}).status,
			]),
		),
	};
}

test("the round tests fake every adapter method the patrol has", async () => {
	const methods = (adapter) => Object.keys(adapter).sort();
	const real = {
		github: methods(await githubAdapter()),
		codex: methods(codexDesktopAdapter()),
	};
	const fake = {
		github: methods(fakeGithub({})),
		codex: methods(fakeDesktop({})).filter((name) => name !== "queued"),
	};
	assert.deepEqual(fake, real);
});

// Three rounds over the same world. `fail` names one adapter method to fail
// in round 2. Every adapter method call is counted per round.
async function rounds(fail) {
	const state = world();
	const run = harness(state);
	const calls = [{}, {}, {}];
	let round = 0;
	for (const [side, adapter] of [
		["github", run.github],
		["codex", run.codex],
	])
		for (const method of Object.keys(adapter)) {
			if (method === "queued") continue;
			const healthy = adapter[method];
			const failing =
				FAILURES[method] ??
				(() => {
					throw new Error(`${method} injected failure`);
				});
			adapter[method] = (...args) => {
				calls[round][`${side}.${method}`] =
					(calls[round][`${side}.${method}`] ?? 0) + 1;
				return fail === `${side}.${method}` && round === 1
					? failing(...args)
					: healthy(...args);
			};
		}
	try {
		// Rounds run at the start, a minute later and two minutes later.
		const start = Date.now();
		register(run, start);
		const states = [];
		const delivered = [];
		for (round = 0; round < 3; round += 1) {
			if (round === 1) state.pulls[1].headSha = "d".repeat(40);
			try {
				await run.round(new Date(start + round * 60_000));
			} catch (error) {
				// A round may stop altogether, but only the failing one.
				if (round !== 1) throw error;
			}
			states.push(observe(run, start, delivered));
		}
		return { states, calls };
	} finally {
		run.close();
	}
}

const seconds = (text) => Number(/^\+(-?\d+)s$/.exec(text)?.[1] ?? Number.NaN);

// The deliveries of a run as the same sessions, keys, states and texts in a
// stable order, and the time of each.
function deliveries(state) {
	const entries = state.delivered.map(({ at, ...entry }) => ({
		id: JSON.stringify(entry),
		at: seconds(at),
	}));
	return entries.sort((a, b) => a.id.localeCompare(b.id));
}

// The wake-ups recorded in woken.json without the time in their id, with
// that time and the time of the wake-up.
function wakeRecords(state) {
	return Object.entries(state.woken)
		.map(([id, at]) => {
			const cut = id.lastIndexOf("|");
			return {
				id: id.slice(0, cut),
				due: seconds(id.slice(cut + 1)),
				at: seconds(at),
			};
		})
		.sort((a, b) => a.id.localeCompare(b.id));
}

// `actual` holds the same records as `expected`, each no earlier than there
// (a failed round may delay it) and no later than the last round.
function caughtUp(actual, expected, fields, label) {
	assert.deepEqual(
		actual.map((item) => item.id),
		expected.map((item) => item.id),
		label,
	);
	actual.forEach((item, index) => {
		for (const field of fields) {
			const value = item[field];
			assert.ok(
				value >= expected[index][field] && value <= 120,
				`${label}: ${item.id} ${field} ${value}`,
			);
		}
	});
}

test("any single adapter method that fails for a round sends nothing twice and forgets nothing", async () => {
	const control = await rounds(null);
	const [settled, middle, last] = control.states;
	// The world reaches the user and the sessions, and round 2 wakes sessions,
	// so a repeat or a lost delivery would show.
	assert.ok(settled.messages > 0, "the user heard nothing");
	assert.ok(
		new Set(settled.delivered.map((item) => item.session)).size > 1,
		"too few sessions heard",
	);
	// Round 2 tells the event's owner and the session waiting on the GitHub
	// blocker, which round 1 resolved, as notices; it wakes only the latter,
	// since the event's owner still has round 1's wake-up queued.
	assert.equal(
		last.queued.length,
		settled.queued.length + 1,
		"round 2 woke too few",
	);
	for (const [session, key] of [
		[OWNER, "check-sample-901"],
		[OTHER, "resolved-after-github"],
	])
		assert.ok(
			middle.delivered
				.slice(settled.delivered.length)
				.some((item) => item.session === session && item.key === key),
			`round 2 did not tell ${session} ${key}`,
		);
	assert.equal(settled.blockers["github.json"], "resolved");
	assert.equal(settled.blockers["after-github.json"], "waiting");
	assert.equal(last.blockers["after-github.json"], "resolved");
	assert.equal(
		settled.blockers["disk.json"],
		"resolved",
		"a disk blocker was kept",
	);
	assert.ok("human|disk" in settled.sent, "the user was not told: human|disk");
	// A chain failure no blocker routes is not pushed to the user (#5348).
	assert.ok(!("human|deploy-production" in settled.sent));
	// The takeover hands on the thread goal it read.
	for (const state of [settled, last])
		assert.ok(
			state.takeover[GONE]?.prompt.includes(OBJECTIVE),
			"the takeover lost the thread goal",
		);
	// Each notice reaches its session once.
	const unique = (state, label) =>
		assert.equal(
			new Set(deliveries(state).map((item) => item.id)).size,
			state.delivered.length,
			`${label}: a notice was delivered twice`,
		);
	unique(last, "control");
	const methods = Object.keys(control.calls[1]).sort();
	assert.deepEqual(
		methods,
		[
			...Object.keys(fakeGithub({})).map((name) => `github.${name}`),
			...Object.keys(fakeDesktop({}))
				.filter((name) => name !== "queued")
				.map((name) => `codex.${name}`),
		].sort(),
		"round 2 must reach every adapter method",
	);
	for (const method of methods) {
		const { states, calls } = await rounds(method);
		const [, failed, after] = states;
		assert.ok(calls[1][method] > 0, `${method}: the failure was not reached`);
		// The failing round does nothing the healthy round 2 would not have
		// done, and forgets nothing round 1 did.
		const between = (value, label) =>
			assert.ok(
				value === settled[label] || value === middle[label],
				`${method}: ${label}`,
			);
		between(failed.messages, "messages");
		assert.deepEqual(
			failed.delivered.slice(0, settled.delivered.length),
			settled.delivered,
			`${method}: notices forgotten`,
		);
		const later = middle.delivered.slice(settled.delivered.length);
		for (const item of failed.delivered.slice(settled.delivered.length))
			assert.ok(
				later.some((other) => JSON.stringify(other) === JSON.stringify(item)),
				`${method}: notice ${item.session} ${item.key} not sent in round 2`,
			);
		for (const [name, status] of Object.entries(failed.blockers))
			assert.ok(
				status === settled.blockers[name] || status === middle.blockers[name],
				`${method}: blocker ${name} ${status}`,
			);
		for (const [record, earlier, later] of [
			["sent", settled.sent, middle.sent],
			["woken", settled.woken, middle.woken],
		]) {
			// A record keeps its round 1 value or has the one the healthy round 2
			// gives it (PR 93's new head), and has no value neither round has.
			for (const [id, value] of Object.entries(earlier))
				assert.ok(
					failed[record][id] === value || failed[record][id] === later[id],
					`${method}: ${record} ${id}`,
				);
			for (const [id, value] of Object.entries(failed[record]))
				assert.ok(
					value === earlier[id] || value === later[id],
					`${method}: ${record} ${id} extra`,
				);
		}
		// The failing round keeps the takeover request as it was, including a
		// thread goal it cannot read (#5415).
		assert.deepEqual(failed.takeover, settled.takeover, `${method}: takeover`);
		// The next healthy round catches up to where no failure would have left
		// things, without sending anything twice.
		assert.equal(
			after.messages,
			last.messages,
			`${method}: user message after`,
		);
		unique(after, method);
		caughtUp(
			deliveries(after),
			deliveries(last),
			["at"],
			`${method}: notices delivered after`,
		);
		// A content-free wake-up whose send failed is not sent again by the
		// patrol: its notice is written, and the session's next notice queues
		// one, as for notify (#5313).
		assert.deepEqual(
			after.queued,
			method === "codex.queue" ? settled.queued : last.queued,
			`${method}: wake-ups after`,
		);
		caughtUp(
			wakeRecords(after),
			wakeRecords(last),
			["due", "at"],
			`${method}: woken after`,
		);
		assert.deepEqual(
			after.blockers,
			last.blockers,
			`${method}: blockers after`,
		);
		assert.deepEqual(
			after.sent,
			last.sent,
			`${method}: delivery records after`,
		);
		assert.deepEqual(
			after.takeover,
			last.takeover,
			`${method}: takeover after`,
		);
	}
});

// #5435: without any lease, a Codex thread is judged by its last turn time.
// A round that cannot read it keeps the time read the round before, so the
// session stays active, its delivery records stay and nothing is sent twice.
test("without leases, a turn time that cannot be read keeps the session's status, so a global finding is neither forgotten nor sent twice", async () => {
	const start = Date.now();
	const run = harness({
		// The rollout was last written long ago; its last turn is recent. The
		// exhausted quota is a global finding for the active owners.
		sessions: { [OWNER]: { mtimeMs: start - 30 * HOUR } },
		status: { error: "quota", reset: "2026-12-10T13:00:00Z" },
	});
	let failing = false;
	run.codex.turnAt = () => {
		if (failing) throw new Error("EIO: rollout unreadable");
		return start - 10 * 60_000;
	};
	const sent = () =>
		JSON.parse(readFileSync(join(run.dir, "patrol", "sent.json"), "utf8"));
	try {
		run.state("own", "901", "--session", OWNER);
		const delivered = [];
		const read = () =>
			delivered.push(
				...takeNotices(OWNER, { dir: run.dir }).map((item) => item.key),
			);
		await run.round(new Date(start));
		read();
		assert.deepEqual(delivered, ["github"]);
		const before = sent();
		failing = true;
		const second = await run.round(new Date(start + 60_000));
		read();
		assert.deepEqual(second.errors, []);
		assert.deepEqual(sent(), before);
		failing = false;
		await run.round(new Date(start + 120_000));
		read();
		assert.deepEqual(delivered, ["github"]);
		assert.deepEqual(sent(), before);
	} finally {
		run.close();
	}
});
