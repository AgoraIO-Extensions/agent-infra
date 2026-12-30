import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { correctedSource } from "../deploy/release/production-correction.ts";
import { actionsFixture } from "./support/production-baseline-actions.mjs";

const source = "a".repeat(40);
const other = "b".repeat(40);
const worker = {
	thread: "release-thread",
	dispatch: "dispatch-1",
	workspace: "release-test",
};
const stamp = (n) => `2020-12-02T00:00:${n}Z`;
const failure = (run = 103, attempt = 1, start = 20, end = 21) => ({
	status: "chain-failed",
	active: [],
	settledWrite: { run: 99, attempt: 1, verifyAfter: stamp(end) },
	failure: {
		run,
		attempt,
		startedAt: stamp(start),
		endedAt: stamp(end),
		beforeApply: { endedAt: stamp(end) },
	},
});
const legacy = () => ({
	key: "deploy-production",
	kind: "deploy",
	investigator: "releaser",
	status: "located",
	waiting: [1, 2],
	conclusion: `已修正生产 Plan 103/1 ${source}。已复核输入`,
	updatedAt: stamp(25),
});

// Run the real command in a private tree. Only the authority module and the
// queue/API supply synthetic evidence. The child can access only this tree.
function fixture(t) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "production-correction-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, ".local/state/dev-agents/agent-infra");
	const file = join(dir, "blockers/deploy-production.json");
	const release = join(root, "deploy/release");
	const authority = join(root, "scripts/checks/authority.mjs");
	mkdirSync(release, { recursive: true });
	mkdirSync(join(root, "scripts/checks"), { recursive: true });
	const script = join(release, "production-correction.ts");
	copyFileSync(
		new URL("../deploy/release/production-correction.ts", import.meta.url),
		script,
	);
	writeFileSync(
		join(root, "home.mjs"),
		`
		import os from "node:os";
		import { syncBuiltinESMExports } from "node:module";
		os.userInfo = () => ({ homedir: process.cwd() });
		syncBuiltinESMExports();
	`,
	);
	writeFileSync(
		join(release, "queue-status.mjs"),
		`
		import { readFileSync } from "node:fs";
		export function targetStatus(target) {
			if (target !== "production") throw Error();
			return JSON.parse(readFileSync("queue.json", "utf8"));
		}
	`,
	);
	writeFileSync(
		join(release, "pr-gate-receipt.mjs"),
		`
		import { readFileSync } from "node:fs";
		export function github(path) {
			if (path !== "actions/runs/103/attempts/1") throw Error();
			return JSON.parse(readFileSync("original.json", "utf8"));
		}
	`,
	);
	const authorize = (body = "return worker;") =>
		writeFileSync(
			authority,
			`
			import { readFileSync, writeFileSync } from "node:fs";
			const worker = ${JSON.stringify(worker)};
			let checks = 0;
			export function requireReleaseWorker(root) {
				if (root !== process.cwd()) throw Error();
				checks++;
				${body}
			}
		`,
		);
	const queue = (value) =>
		writeFileSync(join(root, "queue.json"), JSON.stringify(value));
	const seed = (record) => {
		mkdirSync(join(dir, "blockers"), { recursive: true });
		writeFileSync(file, JSON.stringify(record));
	};
	const run = async (...args) => {
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--permission",
				`--allow-fs-read=${root}`,
				`--allow-fs-write=${root}`,
				"--import",
				"./home.mjs",
				...args,
			],
			{ cwd: root, env: {} },
		);
		return JSON.parse(stdout);
	};
	authorize();
	queue(failure());
	return {
		cli: (...args) => run(script, ...args),
		source: () =>
			run(
				"--input-type=module",
				"--eval",
				`
			import { correctedSource } from "./deploy/release/production-correction.ts";
			import { targetStatus } from "./deploy/release/queue-status.mjs";
			console.log(JSON.stringify(correctedSource(targetStatus("production")) ?? null));
		`,
			),
		dir,
		file,
		queue,
		seed,
		authorize,
		read: () => JSON.parse(readFileSync(file, "utf8")),
		original: (run) =>
			writeFileSync(join(root, "original.json"), JSON.stringify(run)),
	};
}

test("only a verified release Worker can mutate the production record", async (t) => {
	const f = fixture(t);
	for (const body of [
		"throw Error();",
		"return { ...worker, workspace: '' };",
		"return { ...worker, thread: ' ' };",
		"return { ...worker, dispatch: null };",
		"return checks === 1 ? worker : { ...worker, dispatch: 'changed' };",
	]) {
		f.authorize(body);
		await assert.rejects(f.cli("register", "103/1", "none"));
		assert.equal(existsSync(f.dir), false);
	}
	assert.deepEqual(await f.cli("show"), { registration: "none" });
	f.authorize();
	for (const args of [
		["register", "103/1", "none", "--agent", "releaser"],
		["register", "103/0", "none"],
		["register", "103/1"],
		["register", "103/2", "none"],
		["correct", "103/1", "none", "Plan", source],
		["resolve", "103/1", "none"],
	])
		await assert.rejects(f.cli(...args));
	assert.equal(existsSync(f.dir), false);
	const existing = {
		...legacy(),
		registration: randomUUID(),
		failureAttempt: "103/1",
		failureWindow: `${stamp(20)}/${stamp(21)}`,
	};
	f.seed(existing);
	f.authorize("throw Error();");
	assert.equal((await f.cli("show")).sourceSha, source);
	assert.equal(await f.source(), source);
	await assert.rejects(
		f.cli("correct", "103/1", existing.registration, "Plan", other),
	);
	assert.deepEqual(f.read(), existing);
});

test("legacy correction keeps its diagnosis and old registration until the original attempt is timed", async (t) => {
	const f = fixture(t);
	const old = legacy();
	f.seed(old);
	const unrelated = join(f.dir, "blockers/unrelated.json");
	writeFileSync(unrelated, "unreadable");
	const token = createHash("sha256").update(JSON.stringify(old)).digest("hex");
	assert.equal((await f.cli("show")).registration, token);
	assert.deepEqual(f.read(), old);
	assert.equal(await f.source(), null);
	const timed = await f.cli("register", "103/1", token);
	assert.notEqual(timed.registration, token);
	assert.equal(timed.failureWindow, `${stamp(20)}/${stamp(21)}`);
	assert.equal(timed.status, "located");
	assert.equal(f.read().conclusion, old.conclusion);
	assert.equal(f.read().updatedAt, old.updatedAt);
	assert.deepEqual(f.read().waiting, old.waiting);
	assert.deepEqual(f.read().worker, worker);
	assert.equal(statSync(f.file).mode & 0o777, 0o600);
	assert.equal(await f.source(), source);
	assert.equal(readFileSync(unrelated, "utf8"), "unreadable");
	await assert.rejects(
		f.cli("correct", "103/1", token, "Plan", other),
		/registration changed/,
	);
	assert.deepEqual(await f.cli("register", "103/1", timed.registration), timed);
});

test("a later failure requires the exact original window before replacing an untimed record", async (t) => {
	const f = fixture(t);
	const old = legacy();
	f.seed(old);
	const { registration } = await f.cli("show");
	f.queue(failure(100, 2, 30, 35));
	await assert.rejects(f.cli("register", "100/2", registration));
	const repo = { full_name: "AgoraIO-Extensions/agent-infra" };
	const original = {
		id: 103,
		run_attempt: 1,
		status: "completed",
		conclusion: "failure",
		repository: repo,
		head_repository: repo,
		head_branch: "main",
		event: "workflow_dispatch",
		path: ".github/workflows/deploy-production.yml",
		display_title: "workflow_dispatch | deploy-production | deploy",
		run_started_at: stamp(20),
		updated_at: stamp(21),
	};
	f.original({ ...original, run_attempt: 2 });
	await assert.rejects(f.cli("register", "103/1", registration));
	assert.deepEqual(f.read(), old);
	f.original(original);
	const timed = await f.cli("register", "103/1", registration);
	const newer = await f.cli("register", "100/2", timed.registration);
	assert.equal(newer.status, "investigating");
	assert.equal(newer.sourceSha, undefined);
	assert.deepEqual(f.read().waiting, old.waiting);
});

test("execution order protects the current diagnosis from late runs, stale writes and failed reruns", async (t) => {
	const f = fixture(t);
	f.queue(failure(100, 1, 10, 11));
	const old = await f.cli("register", "100/1", "none");
	f.queue(failure());
	const current = await f.cli("register", "103/1", old.registration);
	const located = await f.cli(
		"correct",
		"103/1",
		current.registration,
		"Plan",
		source,
	);
	assert.equal(located.sourceSha, source);
	await assert.rejects(
		f.cli("correct", "103/1", current.registration, "Plan", other),
		/registration changed/,
	);
	await assert.rejects(
		f.cli("resolve", "103/1", current.registration),
		/registration changed/,
	);
	await assert.rejects(
		f.cli("register", "100/1", old.registration),
		/registration changed/,
	);
	for (const [run, attempt, start, end] of [
		[100, 1, 10, 11],
		[104, 1, 21, 25],
		[103, 1, 22, 23],
		[104, 1, 25, 24],
	]) {
		f.queue(failure(run, attempt, start, end));
		await assert.rejects(
			f.cli("register", `${run}/${attempt}`, located.registration),
		);
	}
	assert.deepEqual(await f.cli("show"), located);
	const rerun = failure(100, 2, 30, 35);
	delete rerun.failure.beforeApply;
	rerun.settledWrite = null;
	f.queue(rerun);
	const latest = await f.cli("register", "100/2", located.registration);
	assert.equal(latest.failureAttempt, "100/2");
	await assert.rejects(
		f.cli("correct", "100/2", latest.registration, "Plan", source),
		/stage unproven/,
	);
	assert.equal((await f.cli("show")).sourceSha, undefined);
});

test("resolution needs a later, settled deploy and the exact failure registration", async (t) => {
	const f = fixture(t);
	const current = await f.cli("register", "103/1", "none");
	const resolve = () => f.cli("resolve", "103/1", current.registration);
	const success = {
		active: [],
		status: "idle",
		lastWrite: { run: 101, conclusion: "success" },
		deployed: { run: 101, attempt: 2, sourceSha: source },
		settledWrite: {
			run: 101,
			attempt: 2,
			command: "deploy",
			startedAt: stamp(22),
		},
	};
	for (const override of [
		{ active: [{ run: 105 }] },
		{ settledWrite: { ...success.settledWrite, startedAt: stamp(21) } },
		{ settledWrite: { ...success.settledWrite, command: "rollback" } },
		{ deployed: { ...success.deployed, attempt: 1 } },
	]) {
		f.queue({ ...success, ...override });
		await assert.rejects(resolve());
	}
	f.queue(success);
	await assert.rejects(f.cli("resolve", "103/2", current.registration));
	assert.equal((await resolve()).status, "resolved");
	await assert.rejects(resolve(), /registration changed/);
	assert.equal(
		correctedSource(failure(), () => [f.read()]),
		undefined,
	);
});

test("a shared lock and a fresh registration allow only one concurrent correction", async (t) => {
	const f = fixture(t);
	const { registration } = await f.cli("register", "103/1", "none");
	const correct = (sha) => f.cli("correct", "103/1", registration, "Plan", sha);
	const lock = join(f.dir, ".blocker-deploy-production.lock");
	mkdirSync(lock);
	await assert.rejects(correct(source), /registration busy/);
	assert.equal(existsSync(lock), true);
	rmSync(lock, { recursive: true });
	const outcomes = await Promise.allSettled([correct(source), correct(other)]);
	const written = outcomes.filter((result) => result.status === "fulfilled");
	assert.equal(written.length, 1);
	assert.deepEqual(await f.cli("show"), written[0].value);
});

test("an old writer changing the observed record during queue readback wins", async (t) => {
	const f = fixture(t);
	const { registration } = await f.cli("register", "103/1", "none");
	f.authorize(`
		if (checks === 2) {
			const file = ${JSON.stringify(f.file)};
			const prior = JSON.parse(readFileSync(file, "utf8"));
			writeFileSync(file, JSON.stringify({ ...prior, waiting: [8] }));
		}
		return worker;
	`);
	await assert.rejects(
		f.cli("correct", "103/1", registration, "Plan", source),
		/registration changed/,
	);
	assert.deepEqual(f.read().waiting, [8]);
	assert.equal(f.read().registration, registration);
});

test("Apply corrections require a reconciled Apply and cannot act on Plan or other attempts", async (t) => {
	const f = fixture(t);
	const apply = failure();
	apply.failure.applyReconciled = apply.failure.beforeApply;
	delete apply.failure.beforeApply;
	f.queue(apply);
	const { registration } = await f.cli("register", "103/1", "none");
	await assert.rejects(f.cli("correct", "103/1", registration, "Plan", source));
	await assert.rejects(f.cli("correct", "103/1", registration, "Apply", "bad"));
	const result = await f.cli("correct", "103/1", registration, "Apply", source);
	assert.equal(result.stage, "Apply");
	const read = () => [f.read()];
	assert.equal(correctedSource(apply, read), source);
	assert.equal(correctedSource(failure(), read), undefined);
	for (const override of [
		{ failure: { ...apply.failure, attempt: 2 } },
		{ failure: { ...apply.failure, beforeApply: { endedAt: stamp(21) } } },
		{ failure: { ...apply.failure, applyReconciled: { endedAt: stamp(22) } } },
		{ settledWrite: null },
		{ settledWrite: { ...apply.settledWrite, verifyAfter: stamp(20) } },
	])
		assert.equal(correctedSource({ ...apply, ...override }, read), undefined);
});

test("#5758 binds the historical Plan correction to both the attempt and its window", () => {
	const queue = actionsFixture().queue();
	const { run, attempt, startedAt, endedAt } = queue.failure;
	assert.ok(queue.baselineConfirmation);
	const record = {
		...legacy(),
		failureAttempt: `${run}/${attempt}`,
		failureWindow: `${startedAt}/${endedAt}`,
		updatedAt: "2026-12-16T05:00:00Z",
		conclusion: `已修正生产 Plan ${run}/${attempt} ${source}。复核冻结输入`,
	};
	const read = () => [record];
	assert.equal(correctedSource(queue, read), source);
	delete record.failureWindow;
	assert.equal(correctedSource(queue, read), undefined);
	delete record.failureAttempt;
	assert.equal(correctedSource(queue, read), undefined);
});

test("damaged records are never overwritten or interpreted as a correction", async (t) => {
	const f = fixture(t);
	const old = {
		...legacy(),
		failureAttempt: "103/1",
		failureWindow: `${stamp(20)}/${stamp(21)}`,
	};
	for (const override of [
		{ key: "other" },
		{ kind: "pr" },
		{ investigator: "unknown" },
		{ registration: "" },
		{ registration: `release:${randomUUID()}` },
		{ worker },
		{ failureAttempt: "103/2" },
		{ failureWindow: `${stamp(21)}/${stamp(20)}` },
		{ conclusion: [old.conclusion] },
		{ updatedAt: "2026-02-30T12:30:00Z" },
	]) {
		const record = { ...old, ...override };
		f.seed(record);
		assert.equal(
			correctedSource(failure(), () => [record]),
			undefined,
		);
		await assert.rejects(f.cli("show"));
		assert.deepEqual(f.read(), record);
	}
	writeFileSync(f.file, "{");
	assert.equal(await f.source(), null);
	await assert.rejects(f.cli("register", "103/1", "none"));
	assert.equal(readFileSync(f.file, "utf8"), "{");
});
