import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main } from "../scripts/dev-agents/pr-wait.mjs";
import { addNotice, own, peekNotices } from "../scripts/dev-agents/state.mjs";
import { harness, issue, OTHER, OWNER } from "./dev-agents-patrol-harness.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

function setup(t) {
	const start = Date.parse("2026-12-20T12:00:00Z");
	let now = start;
	const pull = (number, primary) => ({
		number,
		body: `Refs #${primary}`,
		headSha: C,
		labels: [],
		comments: [],
	});
	const world = {
		pulls: [pull(43, 42)],
		issues: { 42: issue(OWNER) },
		sessions: { [OWNER]: { mtimeMs: start } },
		orca: { locate: () => null },
	};
	const h = harness(world);
	t.after(h.close);
	const claim = (number, session = OWNER) =>
		own(number, session, { dir: h.dir, now: new Date(now), force: true });
	claim(42);

	const unexpectedRead = join(h.dir, "unexpected-read");
	writeFileSync(
		join(h.dir, "bin", "gh"),
		`#!/bin/sh
touch "${unexpectedRead}"
exit 1
`,
	);
	const originalPath = process.env.PATH;
	process.env.PATH = h.env.PATH;
	t.after(() => {
		process.env.PATH = originalPath;
	});

	const register = async (
		head,
		workflow,
		runId,
		{
			conclusion = null,
			attempt = 1,
			primary = 42,
			pr = 43,
			readFailure = false,
		} = {},
	) => {
		const args = [primary, pr, head, workflow, `run:${runId}:${attempt}`];
		const wait = async (
			read = async () => assert.fail("terminal wait reread"),
		) => {
			let value;
			await main(args, {
				dir: h.dir,
				clock: () => now,
				read,
				out: (text) => {
					value = JSON.parse(text);
				},
			});
			return value;
		};
		const ci = workflow === "ci";
		const result = await wait(async () => {
			if (readFailure) throw new Error("synthetic run read failed");
			return {
				id: runId,
				run_attempt: attempt,
				check_suite_id: runId + 500,
				path: `.github/workflows/${ci ? "ci" : "pr-agent-review"}.yml`,
				event: ci ? "pull_request" : "pull_request_target",
				display_title: ci
					? `PR #${pr} | ci | pull_request`
					: `PR #${pr} | pr-agent-review | opened | head:${head}`,
				head_sha: head,
				status: conclusion ? "completed" : "queued",
				conclusion,
			};
		});
		assert.equal(
			result.state,
			readFailure ? "read-error" : conclusion ? "completed" : "pending",
		);
		return wait;
	};

	const round = async () => {
		now += 1_000;
		const report = await h.round(new Date(now));
		assert.deepEqual(report.errors, []);
		assert.equal(existsSync(unexpectedRead), false);
		return report.delivery.notices.filter((notice) =>
			notice.key.startsWith("notify|pr-wait"),
		);
	};
	const unread = () => peekNotices(OWNER, { dir: h.dir, now: new Date(now) });

	return {
		h,
		world,
		pull,
		claim,
		register,
		round,
		unread,
		now: () => new Date(now),
	};
}

test("a new PR head stops all old waits and delivers one handoff beside independent results", async (t) => {
	const { h, world, register, round, unread, now } = setup(t);
	const old = [];
	for (const [index, head] of [A, B].entries()) {
		old.push(await register(head, "ci", 100 + index));
		old.push(await register(head, "review", 110 + index));
	}
	await register(C, "review", 120, { conclusion: "success" });
	addNotice(
		OWNER,
		{ key: "existing", state: "notify", text: "既有未读内容" },
		{
			dir: h.dir,
			now: now(),
		},
	);
	const delivered = await round();
	for (const wait of old) {
		const { state, currentHead, checkAt } = await wait();
		assert.deepEqual(
			{ state, currentHead, checkAt },
			{ state: "head-changed", currentHead: C, checkAt: undefined },
		);
	}
	assert.equal(
		delivered.length,
		2,
		"one head handoff plus the independent review result",
	);
	assert.equal(h.wakes(OWNER).length, 1);
	assert.equal(unread().length, 3);
	assert.ok(unread().some(({ text }) => text === "既有未读内容"));
	assert.equal(
		unread().filter(
			({ text }) => text.includes("head-changed") && text.includes(C),
		).length,
		1,
	);
	assert.equal(
		unread().filter(
			({ text }) => text.includes("completed (success)") && text.includes(C),
		).length,
		1,
	);

	h.codex.queued.length = 0;
	const previous = unread();
	assert.deepEqual(await round(), []);
	assert.deepEqual(unread(), previous);
	assert.equal(h.wakes(OWNER).length, 0);

	// A separate wait can still register after the first announcement of C.
	const late = await register(B, "review", 111, { attempt: 2 });
	assert.deepEqual(await round(), []);
	assert.equal((await late()).currentHead, C);
	assert.deepEqual(unread(), previous);
	assert.equal(h.wakes(OWNER).length, 0);

	await register(C, "ci", 130, { conclusion: "failure" });
	await register(C, "ci", 130, { conclusion: "cancelled", attempt: 2 });
	await register(C, "review", 131, { conclusion: "failure" });
	assert.equal((await round()).length, 3);
	assert.equal(
		unread().filter(({ text }) => text.includes("completed (failure)")).length,
		2,
	);
	assert.equal(
		unread().filter(({ text }) => text.includes("completed (cancelled)"))
			.length,
		1,
	);
	assert.equal(h.wakes(OWNER).length, 1);

	const pendingResults = [
		await register(C, "ci", 132, { conclusion: "cancelled" }),
		await register(C, "review", 133, { conclusion: "failure" }),
	];
	h.codex.queued.length = 0;
	const beforeD = unread();
	world.pulls[0].headSha = D;
	assert.equal(
		(await round()).length,
		3,
		"head handoff and two pending results",
	);
	for (const wait of pendingResults)
		assert.equal((await wait()).currentHead, D);
	assert.deepEqual(
		unread()
			.filter(({ key }) => !beforeD.some((before) => before.key === key))
			.filter(({ text }) => text.includes("completed"))
			.map(({ text }) => /completed \(([^)]+)\)/.exec(text)?.[1])
			.sort(),
		["cancelled", "failure"],
	);
	assert.equal(h.wakes(OWNER).length, 1);
	assert.equal(
		unread().filter(
			({ text }) => text.includes("head-changed") && text.includes(D),
		).length,
		1,
	);
	for (const notice of beforeD)
		assert.deepEqual(
			unread().find(({ key }) => key === notice.key),
			notice,
		);
});

test("head handoffs are scoped to the PR, primary Issue and ownership period", async (t) => {
	const { h, world, pull, claim, register, round, unread } = setup(t);
	world.pulls.push(pull(44, 42));
	world.issues[45] = issue(OWNER);
	claim(45);
	await register(A, "ci", 100);
	await register(A, "ci", 101, { pr: 44 });
	await register(A, "ci", 102, { primary: 45 });

	assert.deepEqual(
		(await round()).map(({ issues }) => issues),
		[[42], [42]],
	);
	assert.equal(
		unread().filter(({ text }) => text.includes("PR #43")).length,
		1,
	);
	assert.equal(
		unread().filter(({ text }) => text.includes("PR #44")).length,
		1,
	);

	world.pulls[0].body = "Refs #45";
	assert.deepEqual(
		(await round()).map(({ issues }) => issues),
		[[45]],
	);

	// A claim can leave and return to the same session with a new period.
	world.issues[42] = issue(OWNER, OTHER, OWNER);
	claim(42, OTHER);
	claim(42);
	world.pulls[0].body = "Refs #42";
	assert.deepEqual(await round(), []);
	await register(B, "ci", 103);
	h.codex.queued.length = 0;
	assert.deepEqual(
		(await round()).map(({ issues }) => issues),
		[[42]],
	);
	assert.equal(h.wakes(OWNER).length, 1);
	assert.equal(
		unread().filter(({ text }) => text.includes("PR #43")).length,
		3,
	);
});

function legacyState(dir, changeRow = () => {}) {
	const path = join(dir, "pr-waits.json");
	const state = JSON.parse(readFileSync(path, "utf8"));
	// The old writer stored the observation and cleared its pending flag
	// after delivery. Its state file had no per-head delivery index.
	delete state.headNotices;
	delete state.openHeads;
	const rows = Object.values(state.targets);
	for (const row of rows) {
		delete row.confirmedCurrentHead;
		delete row.headChange;
	}
	const retired = rows.find(({ target }) => target.head === A);
	changeRow(retired);
	writeFileSync(path, JSON.stringify(state));
}

test("legacy delivery suppresses the same head after upgrading", async (t) => {
	for (const variant of [
		"later registration",
		"old wait expires",
		"old wait changes again",
	])
		await t.test(variant, async (t) => {
			const { h, world, register, round, unread, now } = setup(t);
			await register(A, "ci", 100);
			assert.equal((await round()).length, 1);
			assert.equal(h.wakes(OWNER).length, 1);
			assert.equal(h.read(OWNER, now()).length, 1);
			h.codex.queued.length = 0;

			let wait;
			if (variant === "old wait expires") wait = await register(B, "ci", 101);
			legacyState(h.dir, (row) => {
				if (variant === "old wait expires") row.keepUntil = now().getTime();
			});
			if (variant === "old wait changes again") {
				world.pulls[0].headSha = D;
				assert.equal((await round()).length, 1);
				assert.match(h.read(OWNER, now())[0].text, new RegExp(D));
				h.codex.queued.length = 0;
				world.pulls[0].headSha = C;
			}
			wait ??= await register(B, "ci", 101);
			assert.deepEqual(await round(), []);
			assert.equal((await wait()).currentHead, C);
			assert.deepEqual(unread(), []);
			assert.equal(h.wakes(OWNER).length, 0);
		});
});

test("a pending legacy head change still delivers once", async (t) => {
	const { h, register, round, unread } = setup(t);
	const old = await register(A, "ci", 100);
	legacyState(h.dir, (row) => {
		row.due = null;
		row.observation = { state: "head-changed", currentHead: C };
		row.notice = true;
	});
	const late = await register(B, "ci", 101);
	assert.equal((await round()).length, 1);
	assert.equal((await old()).currentHead, C);
	assert.equal((await late()).currentHead, C);
	assert.equal(unread().length, 1);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("returning to a delivered head still hands off newly invalidated current waits once", async (t) => {
	for (const runFirst of [true, false]) {
		await t.test(
			runFirst ? "run before head read" : "head read before run",
			async (t) => {
				const { h, world, register, round, unread } = setup(t);
				await register(A, "ci", 100);
				assert.equal((await round()).length, 1);
				assert.equal(h.wakes(OWNER).length, 1);
				h.codex.queued.length = 0;

				world.pulls[0].headSha = D;
				const registerCurrent = async () => [
					await register(D, "ci", 101),
					await register(D, "review", 102),
				];
				let waits;
				if (runFirst) waits = await registerCurrent();
				assert.equal((await round()).length, 1);
				assert.equal(h.wakes(OWNER).length, 1);
				h.codex.queued.length = 0;
				waits ??= await registerCurrent();
				for (const wait of waits) {
					const { state, status, checkAt } = await wait();
					assert.equal(state, "pending");
					assert.equal(status, "queued");
					assert.ok(checkAt);
				}

				const previous = unread();
				world.pulls[0].headSha = C;
				assert.equal((await round()).length, 1);
				for (const wait of waits) {
					const { state, currentHead, checkAt } = await wait();
					assert.deepEqual(
						{ state, currentHead, checkAt },
						{ state: "head-changed", currentHead: C, checkAt: undefined },
					);
				}
				assert.equal(h.wakes(OWNER).length, 1);
				const items = unread();
				assert.equal(items.length, previous.length + 1);
				for (const item of previous)
					assert.deepEqual(
						items.find(({ key }) => key === item.key),
						item,
					);
				assert.match(items.at(-1).text, new RegExp(C));

				h.codex.queued.length = 0;
				assert.deepEqual(await round(), []);
				const late = await register(D, "ci", 103);
				assert.deepEqual(await round(), []);
				assert.equal((await late()).currentHead, C);
				assert.deepEqual(unread(), items);
				assert.equal(h.wakes(OWNER).length, 0);
			},
		);
	}
});

test("a failed run read for the current head does not reopen delivery", async (t) => {
	const { h, world, register, round, unread } = setup(t);
	await register(A, "ci", 100);
	assert.equal((await round()).length, 1);
	world.pulls[0].headSha = D;
	assert.equal((await round()).length, 1);
	const wait = await register(D, "ci", 101, { readFailure: true });
	const previous = unread();
	h.codex.queued.length = 0;

	world.pulls[0].headSha = C;
	assert.deepEqual(await round(), []);
	assert.equal((await wait()).currentHead, C);
	assert.deepEqual(unread(), previous);
	assert.equal(h.wakes(OWNER).length, 0);
});
