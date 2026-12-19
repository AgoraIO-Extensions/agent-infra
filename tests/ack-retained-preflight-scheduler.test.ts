import assert from "node:assert/strict";
import { test } from "node:test";

import {
	retainedConcurrency,
	runRetainedTasks,
} from "../deploy/ack/retained-preflight-scheduler.ts";

test("enables retained preflight concurrency only for sources with a local port contract", () => {
	const preflightLocalPort = (value: string) => Number(value);
	assert.equal(retainedConcurrency(undefined, undefined), 1);
	assert.equal(retainedConcurrency(4, undefined), 1);
	assert.equal(retainedConcurrency(undefined, preflightLocalPort), 2);
	assert.equal(retainedConcurrency(4, preflightLocalPort), 4);
	assert.equal(retainedConcurrency(1, preflightLocalPort), 1);
});

test("bounds active jobs and preserves their input order when they finish out of order", async () => {
	const first = Promise.withResolvers<void>();
	const last = Promise.withResolvers<void>();
	const started: [string, number][] = [];
	const finished: string[] = [];
	const run = runRetainedTasks(
		["a", "b", "c"],
		2,
		async (item, _index, worker) => {
			started.push([item, worker]);
			if (item === "a") await first.promise;
			finished.push(item);
			if (item === "c") last.resolve();
			return { item };
		},
	);
	assert.deepEqual(started, [
		["a", 0],
		["b", 1],
	]);
	await last.promise;
	first.resolve();
	assert.deepEqual(finished, ["b", "c"]);
	assert.deepEqual(await run, {
		stopAdmission: false,
		results: [{ item: "a" }, { item: "b" }, { item: "c" }],
	});
	assert.deepEqual(started, [
		["a", 0],
		["b", 1],
		["c", 1],
	]);
});

test("stops admitting retained jobs after a cleanup failure and waits for active jobs", async () => {
	const active = Promise.withResolvers<void>();
	const started: string[] = [];
	let settled = false;
	const run = runRetainedTasks(
		["active", "cleanup-failed", "unstarted"],
		2,
		async (item) => {
			started.push(item);
			if (item === "active") await active.promise;
			return { item, stopAdmission: item === "cleanup-failed" };
		},
	).finally(() => {
		settled = true;
	});

	await new Promise(setImmediate);
	assert.deepEqual(started, ["active", "cleanup-failed"]);
	assert.equal(settled, false);
	active.resolve();
	const outcome = await run;
	assert.equal(outcome.stopAdmission, true);
	assert.deepEqual(outcome.results.filter(Boolean), [
		{ item: "active", stopAdmission: false },
		{ item: "cleanup-failed", stopAdmission: true },
	]);
	assert.equal(outcome.results[2], undefined);
});

test("waits for in-flight cleanup before propagating an unexpected task rejection", async () => {
	const active = Promise.withResolvers<void>();
	const failure = new Error("task failed");
	let settled = false;
	const run = runRetainedTasks(
		["rejected", "active", "unstarted"],
		2,
		async (item) => {
			if (item === "rejected") throw failure;
			assert.equal(item, "active");
			await active.promise;
			return { item };
		},
	);
	const rejection = assert
		.rejects(run, (error) => error === failure)
		.finally(() => {
			settled = true;
		});
	await new Promise(setImmediate);
	assert.equal(settled, false);
	active.resolve();
	await rejection;
});
