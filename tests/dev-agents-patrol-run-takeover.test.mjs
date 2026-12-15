import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	checkTakeover,
	markTakeover,
	markTakeoverNotCreated,
} from "../scripts/dev-agents/patrol.mjs";
import {
	GONE,
	HOUR,
	harness,
	issue,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

const PATROL = fileURLToPath(
	new URL("../scripts/dev-agents/patrol.mjs", import.meta.url),
);

async function listedTakeover(t) {
	const start = Date.parse("2026-12-10T08:00:00Z");
	const minutes = (n) => new Date(start + n * 60_000);
	const world = {
		sessions: { [GONE]: { mtimeMs: start - HOUR, archived: true } },
		issues: { 210: issue(GONE) },
	};
	const run = harness(world);
	t.after(run.close);
	run.state("own", "210", "--session", GONE);
	await run.round(minutes(0));
	await run.round(minutes(31));
	return {
		run,
		world,
		check: (n, session = GONE) =>
			checkTakeover(session, {
				dir: run.dir,
				github: run.github,
				now: minutes(n),
			}),
		done: (thread, n, creationId) =>
			markTakeover(GONE, thread, {
				dir: run.dir,
				now: minutes(n),
				creationId,
			}),
		round: (n) => run.round(minutes(n)),
	};
}

// Model the heartbeat's two actions with a Desktop tool substitute. The
// actions still run the production check and two-argument write-back.
async function consume(run, check, createThread, didCreate = () => {}) {
	const request = await check();
	if (!request.ok) return request;
	const { threadId } = await createThread(request.prompt, request.creationId);
	didCreate(threadId, request.creationId);
	execFileSync(process.execPath, [PATROL, "--takeover-done", GONE, threadId], {
		env: run.env,
	});
	return request;
}

test("the heartbeat writes back the thread returned by the creation tool", async (t) => {
	const { run, check } = await listedTakeover(t);
	const original = run.takeover()[GONE];
	const received = [];
	await consume(
		run,
		() => check(32),
		(prompt) => {
			received.push(prompt);
			return { threadId: "synthetic-first" };
		},
	);
	assert.deepEqual(received, [original.prompt]);
	const recorded = run.takeover()[GONE];
	assert.equal(recorded.thread, "synthetic-first");
	assert.equal(recorded.listedAt, original.listedAt);
	assert.ok(recorded.dispatchedAt);
	assert.equal((await check(33)).ok, false);
});

for (const interrupted of [
	"the tool reply was lost",
	"write-back did not run",
]) {
	test(`a takeover cannot open again when ${interrupted}`, async (t) => {
		const { run, check, done, round, world } = await listedTakeover(t);
		const threads = [];
		let creationId;
		let returned;
		const createThread = (_prompt, id) => {
			creationId = id;
			threads.push("synthetic-first");
			if (interrupted === "the tool reply was lost")
				throw new Error(interrupted);
			return { threadId: "synthetic-first" };
		};
		const didCreate = (thread) => {
			returned = thread;
			throw new Error(interrupted);
		};
		await assert.rejects(
			consume(run, () => check(32), createThread, didCreate),
			new RegExp(interrupted),
		);
		assert.equal(
			returned,
			interrupted === "write-back did not run" ? "synthetic-first" : undefined,
		);
		const duplicate = await consume(run, () => check(33), createThread);
		assert.equal(duplicate.ok, false);
		assert.match(duplicate.reason, new RegExp(creationId));
		assert.deepEqual(run.takeover(), {});

		const report = await round(100);
		assert.equal(report.takeover[0].creation.id, creationId);
		assert.equal(report.takeover[0].dispatchedAt, undefined);
		world.issues[210] = issue(GONE, OWNER);
		world.sessions[OWNER] = { mtimeMs: 0, archived: true };
		await round(101);
		assert.equal(run.owners()[210].session, OWNER);
		await round(141);
		assert.deepEqual(run.takeover(), {});
		assert.equal((await check(142, OWNER)).ok, false);
		assert.equal((await check(142)).ok, false);
		assert.deepEqual(threads, ["synthetic-first"]);
		assert.deepEqual(run.messages, []);

		assert.throws(
			() => done("synthetic-second", 143, "another-operation"),
			/没有会话/,
		);
		const original = done("synthetic-first", 143, creationId);
		assert.equal(original.thread, "synthetic-first");
		assert.deepEqual(done("synthetic-first", 144), original);
		assert.throws(() => done("synthetic-second", 145), /synthetic-first/);
		assert.deepEqual(run.takeover()[GONE], original);
	});
}

test("a reported no-effect result allows one fresh attempt and keeps the original wait", async (t) => {
	const { run, check, done, round } = await listedTakeover(t);
	const release = (id) =>
		execFileSync(
			process.execPath,
			[PATROL, "--takeover-not-created", GONE, id],
			{ env: run.env },
		);
	const unavailable = await check(32);
	assert.equal(unavailable.ok, true);
	// There is no create_thread callable, so no Desktop call can have run.
	const tools = {};
	assert.equal(tools.createThread, undefined);
	assert.throws(() => done("", 33), /threadId/);
	assert.equal(run.takeover()[GONE], undefined);
	release(unavailable.creationId);

	await round(35);
	const [retry, duplicate] = await Promise.all([check(36), check(36)]);
	assert.equal(retry.ok, true);
	assert.equal(duplicate.ok, false);
	assert.notEqual(retry.creationId, unavailable.creationId);
	assert.throws(
		() =>
			markTakeoverNotCreated(GONE, unavailable.creationId, { dir: run.dir }),
		/待核对/,
	);
	const createThread = () => ({ rejectedBeforeCreate: true });
	assert.deepEqual(createThread(retry.prompt), { rejectedBeforeCreate: true });
	release(retry.creationId);
	await round(80);
	assert.deepEqual(run.messages, []);
	await round(91);
	await round(92);
	assert.equal(run.messages.length, 1);
	assert.equal(run.takeover()[GONE].thread, undefined);
});
