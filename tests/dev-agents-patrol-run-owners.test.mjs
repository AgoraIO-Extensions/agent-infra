import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	checkTakeover,
	markTakeoverNotCreated,
	patrol,
	readIssues,
	splitTakeovers,
	TAKEOVER_GRACE_MINUTES,
} from "../scripts/dev-agents/patrol.mjs";
import { takeNotices } from "../scripts/dev-agents/state.mjs";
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
	provenance,
} from "./dev-agents-patrol-harness.mjs";

const PATROL = fileURLToPath(
	new URL("../scripts/dev-agents/patrol.mjs", import.meta.url),
);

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
		// The low disk reaches only the user (#5485), and the failing deploy
		// chain nobody, since only a closed Issue waits on it.
		assert.deepEqual(run.notices(OWNER), []);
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
		// The heartbeat confirms that it did not call Desktop. A later
		// listing must still recheck after the user's session takes over.
		markTakeoverNotCreated(GONE, open.creationId, { dir: run.dir });
		await run.round(minutes(33));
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

test("a takeover keeps waiting when GitHub answers without the Issue author's identity", async () => {
	const run = harness();
	const at = "2026-11-30T00:00:00Z";
	const now = new Date("2026-12-01T00:00:00Z");
	// GONE's Issue #210 was handed to OWNER by its author, from an account the
	// token sees as NONE: only the author's id authorizes the handoff.
	const handoff = {
		body: `<!-- agent-claim:start -->\nClaimed-By-Session: ${OWNER}\nHandoff-From: ${GONE}\n<!-- agent-claim:end -->`,
		author_association: "NONE",
		user: { type: "User", id: 7 },
		created_at: at,
		updated_at: at,
	};
	const answer = (author) => ({
		data: {
			repository: {
				i210: {
					number: 210,
					state: "OPEN",
					body: provenance(GONE),
					createdAt: at,
					author,
					comments: { totalCount: 1 },
				},
			},
		},
	});
	let graphql = answer({ __typename: "User", databaseId: 7 });
	const github = {
		issues: (numbers, options) =>
			readIssues(numbers, {
				run: (args) => {
					if (args[1] !== "graphql") return JSON.stringify([[handoff]]);
					if (!graphql.errors) return JSON.stringify(graphql);
					// gh exits non-zero on a GraphQL error and still prints the answer.
					const error = new Error("gh: Something went wrong");
					error.stdout = Buffer.from(JSON.stringify(graphql));
					throw error;
				},
				dir: run.dir,
				...options,
			}),
	};
	const path = join(run.dir, "patrol", "takeover.json");
	const list = () => {
		mkdirSync(join(run.dir, "patrol"), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				[GONE]: {
					listedAt: at,
					reason: "archived",
					issues: [210],
					prompt: "接替",
				},
			}),
		);
	};
	try {
		// The whole answer: the handoff counts, so the request is refused.
		list();
		assert.equal(
			(await checkTakeover(GONE, { dir: run.dir, github, now })).ok,
			false,
		);
		// The author field failed: the handoff cannot be authorized, so the
		// read is not complete and the request goes back to waiting instead of
		// passing on GONE's older claim.
		list();
		graphql = {
			...answer(null),
			errors: [
				{
					path: ["repository", "i210", "author"],
					message: "Something went wrong",
				},
			],
		};
		const partial = await checkTakeover(GONE, { dir: run.dir, github, now });
		assert.equal(partial.ok, false);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {});
		assert.deepEqual(
			Object.keys(
				JSON.parse(
					readFileSync(
						join(run.dir, "patrol", "takeover-waiting.json"),
						"utf8",
					),
				),
			),
			[GONE],
		);
	} finally {
		run.close();
	}
});

test("--takeover-check prints the request it confirmed, so the heartbeat opens that one and not the one it read before", async () => {
	const start = Date.now() - 2 * HOUR;
	const minutes = (n) => new Date(start + n * 60_000);
	const world = {
		sessions: {
			[GONE]: { mtimeMs: start - HOUR, archived: true },
			[OWNER]: { mtimeMs: Date.now() },
		},
		issues: { 210: issue(GONE), 211: issue(GONE) },
	};
	const run = harness(world);
	try {
		run.state("own", "210", "--session", GONE);
		run.state("own", "211", "--session", GONE);
		await run.round(minutes(0));
		await run.round(minutes(31));
		// The heartbeat reads this request from takeover.json.
		const read = run.takeover()[GONE];
		assert.deepEqual(read.issues, [210, 211]);
		assert.match(read.prompt, /#211/);
		// The user's session then takes #211 over, and another round updates
		// the request under the same key.
		world.issues[211] = issue(GONE, OWNER);
		run.state("own", "211", "--session", OWNER, "--force");
		await run.round(minutes(46));
		const current = run.takeover()[GONE];
		assert.deepEqual(current.issues, [210]);
		assert.doesNotMatch(current.prompt, /#211/);
		// The check reads #210 through gh (a fake that answers it as GONE's)
		// and prints the request it confirmed as one JSON line.
		const bin = join(run.dir, "bin");
		const answer = join(run.dir, "graphql.json");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			answer,
			JSON.stringify({
				data: {
					repository: {
						i210: {
							number: 210,
							state: "OPEN",
							body: provenance(GONE),
							createdAt: "2026-01-01T00:00:00Z",
							author: { __typename: "User", databaseId: 7 },
							comments: { totalCount: 0 },
						},
					},
				},
			}),
		);
		writeFileSync(
			join(bin, "gh"),
			`#!/bin/sh\nif [ "$2" = graphql ]; then cat '${answer}'; else echo '[[]]'; fi\n`,
		);
		chmodSync(join(bin, "gh"), 0o755);
		const output = execFileSync(
			process.execPath,
			[PATROL, "--takeover-check", GONE],
			{
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					DEV_AGENTS_STATE_DIR: run.dir,
				},
			},
		);
		const lines = output.trim().split("\n");
		assert.equal(lines.length, 1);
		const { creationId, recovery, ...confirmed } = JSON.parse(lines[0]);
		assert.match(creationId, /^[0-9a-f-]{36}$/);
		assert.match(recovery, new RegExp(creationId));
		assert.deepEqual(confirmed, {
			prompt: current.prompt,
			issues: [210],
		});
		// The existing heartbeat writes the returned thread ID with the
		// original two-argument command.
		assert.deepEqual(run.takeover(), {});
		execFileSync(process.execPath, [PATROL, "--takeover-done", GONE, OWNER], {
			env: run.env,
		});
		assert.equal(run.takeover()[GONE].thread, OWNER);
	} finally {
		run.close();
	}
});

// GitHub as gh answers the Issue reads (#5349): `model.issues` maps a number
// to { state, body, comments } for an Issue user 7 created, or to "transient"
// for a null answer with an error other than NOT_FOUND. A number missing from
// it does not resolve. Numbers in `model.failComments` fail their REST
// comment read. `model.during` runs once inside the first GraphQL read.
const CREATED = "2026-12-01T00:00:00Z";

function ghModel(model) {
	return (args) => {
		model.calls?.push(args);
		if (args[1] !== "graphql") {
			const number = Number(/issues\/(\d+)\/comments/.exec(args.at(-1))[1]);
			if (model.failComments?.includes(number)) {
				const error = new Error("gh: HTTP 502");
				error.stderr = "HTTP 502: Bad Gateway";
				throw error;
			}
			return JSON.stringify([model.issues[number].comments ?? []]);
		}
		const during = model.during;
		model.during = undefined;
		during?.();
		const query = args[3];
		const repository = {};
		const errors = [];
		for (const [, number] of query.matchAll(/i(\d+):issueOrPullRequest/g)) {
			const item = model.issues[number];
			if (item === undefined || item === "transient") {
				repository[`i${number}`] = null;
				errors.push(
					item === undefined
						? { type: "NOT_FOUND", path: ["repository", `i${number}`] }
						: {
								path: ["repository", `i${number}`],
								message: "Something went wrong",
							},
				);
				continue;
			}
			repository[`i${number}`] = {
				__typename: "Issue",
				number: Number(number),
				state: item.state ?? "OPEN",
				body: item.body,
				createdAt: CREATED,
				author: { __typename: "User", databaseId: 7 },
				comments: {
					totalCount: item.comments?.length ?? 0,
					nodes: (item.comments ?? []).slice(-1).map((comment) => ({
						id: comment.node_id,
					})),
				},
			};
		}
		const ids = (/claims:nodes\(ids:\[([^\]]*)\]\)/.exec(query)?.[1] ?? "")
			.split(",")
			.filter(Boolean)
			.map((id) => JSON.parse(id));
		const comments = Object.values(model.issues).flatMap(
			(item) => item?.comments ?? [],
		);
		const claims = ids.map((id, index) => {
			const comment = comments.find((item) => item.node_id === id);
			if (!comment) errors.push({ type: "NOT_FOUND", path: ["claims", index] });
			return comment ? { id, updatedAt: comment.updated_at } : null;
		});
		const output = JSON.stringify({
			data: { repository, ...(ids.length > 0 ? { claims } : {}) },
			...(errors.length > 0 ? { errors } : {}),
		});
		if (errors.length === 0) return output;
		// gh exits non-zero on a GraphQL error and still prints the answer.
		const error = new Error("gh: GraphQL error");
		error.stdout = Buffer.from(output);
		throw error;
	};
}

// A REST comment handing an Issue from `from` to `to`, with text around the
// claim block.
const handoff = (id, to, from, text = "") => ({
	node_id: id,
	body: `${text}\n<!-- agent-claim:start -->\nClaimed-By-Session: ${to}\nHandoff-From: ${from}\n<!-- agent-claim:end -->`,
	author_association: "MEMBER",
	user: { type: "User", id: 7, login: "someone" },
	created_at: CREATED,
	updated_at: CREATED,
});

// A harness whose Issue reads go through readIssues() against `model`.
function modelHarness(world, model) {
	const run = harness(world);
	run.github.issues = (numbers, options) =>
		readIssues(numbers, { run: ghModel(model), dir: run.dir, ...options });
	return run;
}

const takeoverRequests = (dir) =>
	["takeover.json", "takeover-waiting.json"].flatMap((name) => {
		const path = join(dir, "patrol", name);
		return existsSync(path)
			? Object.keys(JSON.parse(readFileSync(path, "utf8")))
			: [];
	});

test("patrol verifies more than 100 cached claim nodes in bounded queries and rereads only changed Issues", async () => {
	const numbers = Array.from({ length: 12 }, (_, index) => 600 + index);
	const model = {
		calls: [],
		issues: Object.fromEntries(
			numbers.map((number) => [
				number,
				{
					body: provenance(OWNER),
					comments: Array.from({ length: 10 }, (_, index) =>
						handoff(`IC_${number}_${index}`, OTHER, OWNER),
					),
				},
			]),
		),
	};
	const recent = Date.now() - HOUR;
	const run = modelHarness(
		{
			sessions: {
				[OWNER]: { mtimeMs: recent },
				[OTHER]: { mtimeMs: recent },
			},
		},
		model,
	);
	const reads = () =>
		model.calls
			.filter((args) => args[1] !== "graphql")
			.map((args) => Number(/issues\/(\d+)\/comments/.exec(args.at(-1))[1]));
	try {
		// Discover all tested Issues without invoking the state CLI per owner.
		for (const number of numbers)
			run.state("own", String(number), "--session", OWNER);
		assert.deepEqual((await run.round()).errors, []);
		assert.deepEqual(reads(), numbers);
		model.calls.length = 0;
		assert.deepEqual((await run.round()).errors, []);
		assert.deepEqual(reads(), []);
		assert.equal(model.calls.length, 2);
		assert.deepEqual(
			model.calls.map((args) => [...args[3].matchAll(/"IC_[^"]+"/g)].length),
			[100, 20],
		);
		assert.ok(
			Object.values(run.owners()).every((owner) => owner.session === OTHER),
		);

		model.calls.length = 0;
		// Edit one Issue and remove a non-latest claim from the same-size
		// comment list of another. Both live in the overflow read.
		const edited = model.issues[610].comments;
		for (const comment of edited) comment.updated_at = "2026-12-02T00:00:00Z";
		model.issues[611].comments[0] = {
			node_id: "IC_replacement",
			body: "普通评论",
		};
		assert.deepEqual((await run.round()).errors, []);
		assert.deepEqual(reads(), [610, 611]);
		assert.equal(run.owners()[610].session, OWNER);
		assert.equal(run.owners()[611].session, OTHER);

		model.calls.length = 0;
		readIssues(numbers, {
			run: ghModel(model),
			dir: run.dir,
			fresh: true,
			dryRun: true,
		});
		assert.deepEqual(reads(), numbers);
		assert.equal(model.calls.length, 13);
	} finally {
		run.close();
	}
});

test("the claim cache holds no comment text, a dry run writes none, and an edited handoff or one posted after a deletion is seen the next round", async () => {
	const recent = Date.now() - HOUR;
	const model = {
		issues: {
			500: {
				body: provenance(OWNER),
				comments: [
					{ ...handoff("IC_500o", OTHER, OWNER), body: "普通评论" },
					handoff("IC_500a", OTHER, OWNER, "交接说明：PR #1 在途"),
					{
						...handoff("IC_500b", OTHER, OWNER),
						body: "无效认领 agent-claim: 只有说明",
					},
				],
			},
		},
	};
	const run = modelHarness(
		{
			sessions: {
				[OWNER]: { mtimeMs: recent },
				[OTHER]: { mtimeMs: recent },
				[KEEPER]: { mtimeMs: recent },
			},
		},
		model,
	);
	const cache = join(run.dir, "cache", "claims-500.json");
	// A cache from before #5349 held comment text, here for an Issue no longer
	// read.
	const legacy = join(run.dir, "cache", "claims-499.json");
	try {
		mkdirSync(join(run.dir, "cache"), { recursive: true });
		writeFileSync(
			legacy,
			JSON.stringify({
				count: 1,
				comments: [{ body: "旧缓存正文 agent-claim:" }],
			}),
		);
		run.state("own", "500", "--session", OWNER);
		const dry = await patrol({
			dir: run.dir,
			github: run.github,
			codex: run.codex,
			checkout: "/checkout",
			diskPath: run.dir,
			targets: [],
			dryRun: true,
		});
		assert.deepEqual(dry.errors, []);
		assert.equal(existsSync(cache), false);
		assert.equal(existsSync(legacy), true);
		const first = await run.round();
		assert.deepEqual(first.errors, []);
		assert.equal(run.owners()[500].session, OTHER);
		assert.equal(existsSync(legacy), false);
		const text = readFileSync(cache, "utf8");
		assert.doesNotMatch(text, /交接说明|无效认领|普通评论|someone|agent-claim/);
		assert.deepEqual(JSON.parse(text), {
			version: 2,
			count: 3,
			latest: "IC_500b",
			comments: [
				{
					id: "IC_500a",
					claim: { claimed: OTHER, from: OWNER },
					author_association: "MEMBER",
					user: { type: "User", id: 7 },
					created_at: CREATED,
					updated_at: CREATED,
				},
				{
					id: "IC_500b",
					claim: null,
					author_association: "MEMBER",
					user: { type: "User", id: 7 },
					created_at: CREATED,
					updated_at: CREATED,
				},
			],
		});
		// The handoff is edited: the count stays, and §5.3 no longer counts it,
		// so the Issue goes back to the session its provenance names.
		model.issues[500].comments[1].updated_at = "2026-12-02T00:00:00Z";
		const second = await run.round();
		assert.deepEqual(second.errors, []);
		assert.equal(run.owners()[500].session, OWNER);
		assert.deepEqual(second.owners.corrected, [500]);
		// The ordinary comment is deleted and a new handoff posted: the count
		// and every cached claim stay the same, the newest comment does not.
		const at = "2026-12-03T00:00:00Z";
		model.issues[500].comments.shift();
		model.issues[500].comments.push({
			...handoff("IC_500c", KEEPER, OWNER),
			created_at: at,
			updated_at: at,
		});
		const third = await run.round();
		assert.deepEqual(third.errors, []);
		assert.equal(run.owners()[500].session, KEEPER);
	} finally {
		run.close();
	}
});

test("an Issue nobody holds under §5.3 stays with a cached session that can work, which is asked for the first handoff, and an archived one is released instead of taken over", async () => {
	const start = Date.now() - 2 * HOUR;
	const minutes = (n) => new Date(start + n * 60_000);
	const run = modelHarness(
		{
			sessions: {
				[OWNER]: { mtimeMs: start },
				[GONE]: { mtimeMs: start - HOUR, archived: true },
			},
		},
		{
			issues: {
				510: { body: "人工创建，没有 provenance" },
				511: { body: "人工创建，没有 provenance" },
			},
		},
	);
	try {
		run.state("own", "510", "--session", GONE);
		run.state("own", "511", "--session", OWNER);
		const first = await run.round(minutes(0));
		await run.round(minutes(TAKEOVER_GRACE_MINUTES + 1));
		assert.deepEqual(first.errors, []);
		assert.deepEqual(takeoverRequests(run.dir), []);
		assert.deepEqual(Object.keys(run.owners()), ["511"]);
		assert.deepEqual(first.owners, {
			corrected: [510],
			mismatched: [511],
			closed: [],
		});
		const notices = run.notices(OWNER);
		assert.deepEqual(
			notices.map((item) => item.key),
			["claim-511"],
		);
		assert.match(notices[0].text, /没有有效认领/);
		assert.match(notices[0].text, /Handoff-From: none/);
	} finally {
		run.close();
	}
});

test("a transient null for one Issue and a failed comment read for another keep their owners, and a closed Issue still leaves routing", async () => {
	const recent = Date.now() - HOUR;
	const run = modelHarness(
		{
			sessions: {
				[OWNER]: { mtimeMs: recent },
				[OTHER]: { mtimeMs: recent },
				[KEEPER]: { mtimeMs: recent },
			},
		},
		{
			issues: {
				520: "transient",
				521: { body: provenance(KEEPER), comments: [] },
				522: { state: "CLOSED" },
			},
			failComments: [521],
		},
	);
	try {
		run.state("own", "520", "--session", OTHER);
		run.state("own", "521", "--session", KEEPER);
		run.state("own", "522", "--session", OWNER);
		const report = await run.round();
		assert.deepEqual(report.errors, [
			"owners: Issue #520 本轮没有读到",
			"owners: Issue #521 的认领评论读取失败：gh: HTTP 502",
		]);
		assert.deepEqual(run.owners(), {
			520: run.owners()[520],
			521: run.owners()[521],
		});
		assert.equal(run.owners()[520].session, OTHER);
		assert.equal(run.owners()[521].session, KEEPER);
		assert.deepEqual(report.owners.closed, [522]);
	} finally {
		run.close();
	}
});

test("a session's own while the patrol reads is kept and not reported as a correction", async () => {
	const recent = Date.now() - HOUR;
	const model = { issues: { 530: { body: provenance(OTHER), comments: [] } } };
	const run = modelHarness(
		{
			sessions: { [OTHER]: { mtimeMs: recent }, [KEEPER]: { mtimeMs: recent } },
			pulls: [agentPull(81, 530)],
		},
		model,
	);
	try {
		// #530 is not cached yet: the round would cache OTHER, but KEEPER claims
		// it through state.mjs while the Issues are read.
		model.during = () => run.state("own", "530", "--session", KEEPER);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.equal(run.owners()[530].session, KEEPER);
		assert.deepEqual(report.owners.corrected, []);
	} finally {
		run.close();
	}
});

test("state.mjs owner and notify read the §5.3 claim of an Issue the cache lacks", () => {
	const run = harness();
	const model = join(run.dir, "model.json");
	// #540 and #541 were created by OTHER and handed to OWNER on GitHub only.
	const issues = {};
	for (const number of [540, 541])
		issues[number] = {
			body: provenance(OTHER),
			comments: [handoff(`IC_${number}`, OWNER, OTHER)],
		};
	writeFileSync(model, JSON.stringify(issues));
	writeFileSync(
		join(run.dir, "bin", "gh"),
		`#!${process.execPath}
const issues = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(model)}, "utf8"));
const args = process.argv.slice(2);
if (args[1] !== "graphql") {
	const number = /issues\\/(\\d+)\\/comments/.exec(args.at(-1))[1];
	process.stdout.write(JSON.stringify([issues[number].comments]));
	process.exit(0);
}
const repository = {};
for (const [, number] of args[3].matchAll(/i(\\d+):issueOrPullRequest/g))
	repository["i" + number] = {
		__typename: "Issue", number: Number(number), state: "OPEN",
		body: issues[number].body, createdAt: "2026-12-01T00:00:00Z",
		author: { __typename: "User", databaseId: 7 },
		comments: { totalCount: issues[number].comments.length },
	};
process.stdout.write(JSON.stringify({ data: { repository } }));
`,
	);
	try {
		assert.equal(JSON.parse(run.state("owner", "540")).session, OWNER);
		assert.equal(run.owners()[540].session, OWNER);
		assert.deepEqual(
			JSON.parse(run.state("notify", "541", "PR #1 已合入", "--from", OTHER))
				.session,
			OWNER,
		);
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.text),
			[`[来自会话 ${OTHER}，关于 #541] PR #1 已合入`],
		);
	} finally {
		run.close();
	}
});

// #5454 AC-2: an owner whose last turn ran in a directory that is gone is
// told so, once per directory; an owner whose directory exists is not.
test("an owner whose working directory is gone is told once per directory where to go on", async () => {
	const start = Date.now();
	const gone = join(tmpdir(), `dev-agents-gone-${process.pid}-a`);
	const moved = join(tmpdir(), `dev-agents-gone-${process.pid}-b`);
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: start - HOUR },
			[OTHER]: { mtimeMs: start - HOUR },
		},
	});
	let cwd = gone;
	run.codex.turnCwd = (path) =>
		path === `${OWNER}.jsonl`
			? cwd
			: path === `${OTHER}.jsonl`
				? run.dir
				: null;
	const told = (session) =>
		takeNotices(session, { dir: run.dir })
			.filter((item) => item.key.startsWith("workdir-"))
			.map((item) => item.text);
	try {
		run.state("own", "571", "--session", OWNER);
		run.state("own", "572", "--session", OWNER);
		run.state("own", "573", "--session", OTHER);
		await run.round(new Date(start));
		const first = told(OWNER);
		assert.equal(first.length, 1);
		assert.match(first[0], new RegExp(`工作目录 ${gone} 已不存在`));
		assert.match(first[0], /本会话负责 #571、#572/);
		assert.match(
			first[0],
			/node scripts\/dev-preflight\.mjs worktree <目录> <分支>/,
		);
		assert.deepEqual(told(OTHER), []);
		await run.round(new Date(start + 15 * 60_000));
		assert.deepEqual(told(OWNER), []);
		// Its next turn ran in another directory that is gone too.
		cwd = moved;
		await run.round(new Date(start + 30 * 60_000));
		const second = told(OWNER);
		assert.equal(second.length, 1);
		assert.match(second[0], new RegExp(`工作目录 ${moved} 已不存在`));
	} finally {
		run.close();
	}
});

// #5467 AC-2: the Daily summary lists the workdir- findings of
// patrol/last.json, so every round writes the finding while the directory is
// gone, though the session is told only once; it is gone once the directory
// exists again.
test("patrol/last.json keeps a gone working directory finding every round until the directory exists", async () => {
	const start = Date.now();
	const run = harness({ sessions: { [OWNER]: { mtimeMs: start - HOUR } } });
	const gone = join(run.dir, "worktree");
	run.codex.turnCwd = (path) => (path === `${OWNER}.jsonl` ? gone : null);
	const workdir = () =>
		JSON.parse(
			readFileSync(join(run.dir, "patrol", "last.json"), "utf8"),
		).findings.filter((item) => item.key.startsWith("workdir-"));
	const told = () =>
		takeNotices(OWNER, { dir: run.dir }).filter((item) =>
			item.key.startsWith("workdir-"),
		).length;
	try {
		run.state("own", "571", "--session", OWNER);
		run.state("own", "572", "--session", OWNER);
		let notices = 0;
		for (const minutes of [0, 15]) {
			await run.round(new Date(start + minutes * 60_000));
			notices += told();
			const findings = workdir();
			assert.deepEqual(
				findings.map(({ key, state, sessions, human }) => ({
					key,
					state,
					sessions,
					human,
				})),
				[
					{
						key: `workdir-${OWNER}`,
						state: gone,
						sessions: [OWNER],
						human: false,
					},
				],
			);
			assert.match(findings[0].text, /本会话负责 #571、#572/);
		}
		assert.equal(notices, 1);
		mkdirSync(gone);
		await run.round(new Date(start + 30 * 60_000));
		assert.deepEqual(workdir(), []);
	} finally {
		run.close();
	}
});
