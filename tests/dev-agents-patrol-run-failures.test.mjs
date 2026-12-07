import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	codexDesktopAdapter,
	githubAdapter,
} from "../scripts/dev-agents/patrol.mjs";
import {
	agentPull,
	fakeDesktop,
	fakeGithub,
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
};

// A world with something for every kind of finding and wake-up: a person's
// task for the user and one for an external party, a PR with a conflict and a
// blocker waiting on it, timed and conditioned blockers, a failing deploy chain,
// an Issue handed over in §5.3, one whose claim names an archived session, one
// owned by an archived session (a takeover) and an event due in round 2 (a
// wake-up).
function world() {
	const recent = Date.now() - HOUR;
	return {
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
	);
	run.state(
		...["blocker", "open", "human-903", "--agent", "main", "--issue", "903"],
		...["--who", "外部网关运行方", "--action", "回复两段请求的上游耗时"],
		...["--reason", "external"],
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
}

// Everything a round can leave behind for anyone.
function observe(run) {
	const read = (path, fallback) =>
		existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
	const folder = join(run.dir, "notices");
	return {
		messages: run.messages.length,
		queued: run.codex.queued.map((item) => `${item.session} ${item.message}`),
		sent: read(join(run.dir, "patrol", "sent.json"), {}),
		notices: existsSync(folder)
			? Object.fromEntries(
					// Each run has its own clock, so delivery times are left out.
					readdirSync(folder).map((name) => [
						name,
						read(join(folder, name), []).map(({ key, state, text }) => ({
							key,
							state,
							text,
						})),
					]),
				)
			: {},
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
	const run = harness(world());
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
		for (round = 0; round < 3; round += 1) {
			try {
				await run.round(new Date(start + round * 60_000));
			} catch (error) {
				// A round may stop altogether, but only the failing one.
				if (round !== 1) throw error;
			}
			states.push(observe(run));
		}
		return { states, calls };
	} finally {
		run.close();
	}
}

test("any single adapter method that fails for a round sends nothing twice and forgets nothing", async () => {
	const control = await rounds(null);
	const [settled, , last] = control.states;
	// The world reaches the user and the sessions, and round 2 wakes a session,
	// so a repeat or a lost delivery would show.
	assert.ok(settled.messages > 0, "the user heard nothing");
	assert.ok(Object.keys(settled.notices).length > 1, "too few sessions heard");
	assert.equal(
		last.queued.length,
		settled.queued.length + 1,
		"round 2 woke nobody",
	);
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
		// The failing round adds nothing and forgets nothing.
		assert.equal(failed.messages, settled.messages, `${method}: user message`);
		assert.deepEqual(failed.notices, settled.notices, `${method}: notices`);
		assert.deepEqual(failed.blockers, settled.blockers, `${method}: blockers`);
		for (const id of Object.keys(settled.sent))
			assert.ok(id in failed.sent, `${method}: forgot ${id}`);
		// The next healthy round catches up to where no failure would have left
		// things, without sending anything twice.
		assert.equal(
			after.messages,
			last.messages,
			`${method}: user message after`,
		);
		assert.deepEqual(after.notices, last.notices, `${method}: notices after`);
		assert.deepEqual(after.queued, last.queued, `${method}: wake-ups after`);
		assert.deepEqual(
			after.blockers,
			last.blockers,
			`${method}: blockers after`,
		);
		assert.deepEqual(
			Object.keys(after.sent).sort(),
			Object.keys(last.sent).sort(),
			`${method}: delivery records after`,
		);
	}
});
