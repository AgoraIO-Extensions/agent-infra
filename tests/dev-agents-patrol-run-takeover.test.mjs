import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	checkTakeover,
	formatReport,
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
	const release = (recovery, id) => {
		const command = recovery.match(/--takeover-not-created ([\w-]+) ([\w-]+)/);
		assert.deepEqual(command?.slice(1), [GONE, id]);
		execFileSync(
			process.execPath,
			[PATROL, "--takeover-not-created", ...command.slice(1)],
			{ env: run.env },
		);
	};
	const unavailable = await check(32);
	assert.equal(unavailable.ok, true);
	// There is no create_thread callable, so no Desktop call can have run.
	const tools = {};
	assert.equal(tools.createThread, undefined);
	assert.throws(() => done("", 33), /threadId/);
	assert.equal(run.takeover()[GONE], undefined);
	release(formatReport(await round(34)), unavailable.creationId);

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
	release(retry.recovery, retry.creationId);
	await round(80);
	assert.deepEqual(run.messages, []);
	await round(91);
	await round(92);
	assert.equal(run.messages.length, 1);
	assert.equal(run.takeover()[GONE].thread, undefined);
});

test("a failed wait-file replacement leaves the listed request and its original deadline", async (t) => {
	const { run, check, round } = await listedTakeover(t);
	const original = run.takeover()[GONE];
	// Force the atomic replacement's temporary write to fail in this process.
	const unwritable = join(
		run.dir,
		"patrol",
		`takeover-waiting.json.${process.pid}.tmp`,
	);
	mkdirSync(unwritable);
	await assert.rejects(check(32), /EISDIR/);
	assert.deepEqual(run.takeover()[GONE], original);
	rmSync(unwritable, { recursive: true });
	await round(91);
	assert.equal(run.messages.length, 1);
	assert.equal(run.takeover()[GONE].listedAt, original.listedAt);
});

test("the first summary line points to recovery commands even when GitHub is unavailable", async (t) => {
	const { run, check, round } = await listedTakeover(t);
	const { creationId } = await check(32);
	run.github.issues = () => {
		throw new Error("synthetic unavailable claims");
	};
	const report = formatReport(await round(91));
	assert.match(report.split("\n")[0], /1 项接替创建结果待核对/);
	assert.match(
		report,
		new RegExp(`--takeover-done ${GONE} <对话 ID> ${creationId}`),
	);
	assert.match(
		report,
		new RegExp(`--takeover-not-created ${GONE} ${creationId}`),
	);
	assert.match(report, /仍未知则保留原操作，不再调用 create_thread/);
	assert.deepEqual(run.takeover(), {});
	assert.deepEqual(run.messages, []);

	const output = spawnSync(
		process.execPath,
		[PATROL, "--takeover-check", GONE],
		{
			encoding: "utf8",
			env: run.env,
		},
	);
	assert.equal(output.status, 1);
	assert.match(output.stdout, new RegExp(creationId));
	assert.match(output.stdout, /仍未知则保留原操作，不再调用 create_thread/);
});

test("an interrupted public-list removal leaves one recoverable reservation", async (t) => {
	const { run, check, round } = await listedTakeover(t);
	const original = run.takeover()[GONE];
	const unwritable = join(
		run.dir,
		"patrol",
		`takeover.json.${process.pid}.tmp`,
	);
	mkdirSync(unwritable);
	await assert.rejects(check(32), /EISDIR/);
	rmSync(unwritable, { recursive: true });

	// The on-disk public copy overlaps a committed waiting record. No success
	// was returned, and another consumer still cannot get a grant.
	assert.equal(run.takeover()[GONE].listedAt, original.listedAt);
	assert.equal((await check(33)).ok, false);
	const report = await round(34);
	assert.deepEqual(run.takeover(), {});
	const { id } = report.takeover[0].creation;
	markTakeoverNotCreated(GONE, id, { dir: run.dir });
	await round(91);
	assert.equal(run.takeover()[GONE].listedAt, original.listedAt);
	assert.equal(run.messages.length, 1);
});

test("the SETUP heartbeat reconciles the same operation this round or a day later", async (t) => {
	const setup = readFileSync(
		new URL("../.agents/skills/deliver/SETUP.md", import.meta.url),
		"utf8",
	);
	const [heartbeat] =
		setup.match(/运行 node <checkout>.*?(?=\n {3}```)/s) ?? [];
	assert.ok(heartbeat);
	const recovery = heartbeat.indexOf("/patrol/takeover-waiting.json");
	assert.ok(
		recovery >= 0 && recovery < heartbeat.indexOf("/patrol/takeover.json"),
	);
	assert.match(heartbeat, /当轮也按同一规则核对/);
	assert.match(
		heartbeat,
		/结果未知[^\n]*保留原操作[^\n]*不得再次调用 create_thread/,
	);

	// Read the write-back and release commands from the actual heartbeat prompt.
	const command = (flag, session, creationId, thread) => {
		const line = heartbeat
			.split("\n")
			.find((line) =>
				line.includes(`node <checkout>/scripts/dev-agents/patrol.mjs ${flag} `),
			);
		assert.ok(line, `SETUP has no ${flag} command`);
		const argv = line
			.trim()
			.split(" ")
			.slice(2)
			.map(
				(arg) =>
					({
						"<原会话ID>": session,
						"<创建操作ID>": creationId,
						"<原对话ID>": thread,
					})[arg] ?? arg,
			);
		assert.ok(argv.includes(creationId));
		return argv;
	};
	const runCommand = (run, ...args) =>
		execFileSync(process.execPath, [PATROL, ...command(...args)], {
			env: run.env,
		});
	const waiting = (run) =>
		JSON.parse(
			readFileSync(join(run.dir, "patrol", "takeover-waiting.json"), "utf8"),
		)[GONE];

	const sameRound = await listedTakeover(t);
	const { creationId: created } = await sameRound.check(32);
	const originalCall = () => ({ threadId: "synthetic-created" });
	const result = originalCall();
	runCommand(sameRound.run, "--takeover-done", GONE, created, result.threadId);
	assert.equal(sameRound.run.takeover()[GONE].thread, result.threadId);

	const later = await listedTakeover(t);
	const original = later.run.takeover()[GONE];
	const { creationId: unknown } = await later.check(32);
	// The original turn is temporarily unavailable. Its apparent absence is
	// not proof the tool was never called, even one day later.
	await later.round(1440);
	assert.equal(waiting(later.run).creation.id, unknown);
	assert.deepEqual(later.run.takeover(), {});
	assert.equal((await later.check(1440)).ok, false);
	assert.deepEqual(later.run.messages, []);

	// The original patrol turn is readable again and confirms project lookup
	// failed before any creation call. The same documented release is now safe.
	runCommand(later.run, "--takeover-not-created", GONE, unknown);
	await later.round(1441);
	assert.equal(later.run.takeover()[GONE].listedAt, original.listedAt);
	await later.round(1442);
	assert.equal(later.run.messages.length, 1);
	assert.equal((await later.check(1443)).ok, true);
	assert.equal((await later.check(1444)).ok, false);
});
