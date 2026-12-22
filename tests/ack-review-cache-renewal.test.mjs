import assert from "node:assert/strict";
import test from "node:test";

import {
	reviewCacheImages,
	reviewCacheRenewalInput,
	reviewCacheRenewalWindowSeconds,
	renewReviewCaches,
} from "../deploy/ack/review-runners/renew.ts";

const now = Date.parse("2026-12-22T00:00:00Z");
const input = reviewCacheRenewalInput({
	schemaVersion: 1,
	name: "fixture-review",
	runnerImage: `registry.example.invalid/arc/runner@sha256:${"b".repeat(64)}`,
	caches: {
		job: {
			name: "fixture-review-job-cache-g1",
			uid: "11111111-1111-4111-8111-111111111111",
			id: "imc-jobcurrent",
		},
		action: {
			name: "fixture-review-action-cache-g1",
			uid: "22222222-2222-4222-8222-222222222222",
			id: "imc-actioncurrent",
		},
	},
});

function cache(kind, overrides = {}) {
	const ref = input.caches[kind];
	return {
		name: ref.name,
		uid: ref.uid,
		id: ref.id,
		owner: input.name,
		images: reviewCacheImages(input, kind),
		reuse: "false",
		phase: "Ready",
		progress: "100%",
		expiresAt: new Date(now + 90 * 24 * 60 * 60 * 1000).toISOString(),
		...overrides,
	};
}

function backend(entries, { create } = {}) {
	const objects = new Map(Object.entries(entries));
	const calls = [];
	return {
		calls,
		objects,
		async get(name) {
			return objects.get(name);
		},
		async create(name, images, owner) {
			calls.push({ name, images, owner });
			if (create) {
				const value = create(name, images, owner);
				if (value) objects.set(name, value);
				return;
			}
			objects.set(name, {
				name,
				uid: `${calls.length}`.padStart(8, "0") + "-3333-4333-8333-333333333333",
				id: `imc-next${calls.length}`,
				owner,
				images,
				reuse: "false",
				phase: "Ready",
				progress: "100%",
				expiresAt: new Date(now + 365 * 24 * 60 * 60 * 1000).toISOString(),
			});
		},
	};
}

const currentEntries = () => ({
	[input.caches.job.name]: cache("job"),
	[input.caches.action.name]: cache("action"),
});

function run({ entries = currentEntries(), state, ...options } = {}) {
	const backendValue = backend(entries, options);
	let saved;
	return renewReviewCaches({
		input,
		backend: backendValue,
		state,
		now: () => now,
		saveState: async (value) => {
			saved = structuredClone(value);
		},
		commitSelection: async () => {},
		...options,
	}).then((result) => ({ result, backend: backendValue, state: saved }));
}

test("does not create or replace a generation before the real renewal window", async () => {
	const { result, backend } = await run();
	assert.equal(result.status, "current");
	assert.equal(backend.calls.length, 0);
	assert.equal(result.nextRenewalAt, new Date(now + 60 * 24 * 60 * 60 * 1000).toISOString());
});

test("prepares both groups when either real expiry enters the window and commits together", async () => {
	const entries = currentEntries();
	entries[input.caches.action.name].expiresAt = new Date(now + 10 * 24 * 60 * 60 * 1000).toISOString();
	let selection;
	const result = await run({
		entries,
		commitSelection: async (value) => {
			selection = value;
		},
	});
	assert.equal(result.result.status, "switched");
	assert.deepEqual(result.backend.calls.map((call) => call.name), [
		"fixture-review-job-g2",
		"fixture-review-action-g2",
	]);
	assert.equal(selection.generation, 2);
	assert.equal(result.state.pending, undefined);
	assert.equal(result.result.generation, 2);
	assert.ok(Date.parse(result.result.nextRenewalAt) > now + 300 * 24 * 60 * 60 * 1000);
});

test("an already expired but exact current generation can catch up without deriving a fake lifetime", async () => {
	const entries = currentEntries();
	entries[input.caches.job.name].expiresAt = new Date(now - 60 * 1000).toISOString();
	const { result, backend } = await run({ entries });
	assert.equal(result.status, "switched");
	assert.equal(result.generation, 2);
	assert.equal(backend.calls.length, 2);
});

test("an in-flight generation is not switched early when the provider reports a later real expiry", async () => {
	const entries = currentEntries();
	const state = {
		schemaVersion: 1,
		name: input.name,
		generation: 1,
		selected: {
			job: { ...input.caches.job, expiresAt: entries[input.caches.job.name].expiresAt },
			action: { ...input.caches.action, expiresAt: entries[input.caches.action.name].expiresAt },
		},
		pending: {
			generation: 2,
			phase: "preparing",
			caches: {
				job: { name: "fixture-review-job-g2", attempt: 0 },
				action: { name: "fixture-review-action-g2", attempt: 0 },
			},
		},
		updatedAt: new Date(now).toISOString(),
	};
	const { result, backend } = await run({ entries, state });
	assert.equal(result.status, "current");
	assert.equal(result.generation, 1);
	assert.equal(backend.calls.length, 0);
});

test("a non-ready current group blocks maintenance without creating a replacement", async () => {
	const entries = currentEntries();
	entries[input.caches.action.name].phase = "Pending";
	entries[input.caches.action.name].expiresAt = new Date(now + 5 * 24 * 60 * 60 * 1000).toISOString();
	const { result, backend } = await run({ entries });
	assert.equal(result.status, "blocked");
	assert.equal(result.reason, "REVIEW_CACHE_CURRENT_NOT_READY");
	assert.equal(backend.calls.length, 0);
});

test("wrong-group or changed-source objects fail closed with a redacted reason", async () => {
	const entries = currentEntries();
	entries[input.caches.job.name].images = reviewCacheImages(input, "action");
	entries[input.caches.job.name].expiresAt = new Date(now + 5 * 24 * 60 * 60 * 1000).toISOString();
	const { result, backend } = await run({ entries });
	assert.equal(result.status, "failed");
	assert.equal(result.reason, "REVIEW_CACHE_SOURCE_MISMATCH");
	assert.equal(backend.calls.length, 0);
});

test("a failed next cache gets one deterministic retry generation and re-entry creates nothing twice", async () => {
	const entries = currentEntries();
	entries[input.caches.job.name].expiresAt = new Date(now + 5 * 24 * 60 * 60 * 1000).toISOString();
	const result1 = await run({
		entries,
		create: (name, images, owner) => ({
			name,
			uid: `33333333-3333-4333-8333-${String(name.length).padStart(12, "0")}`,
			id: `imc-failed${name.replaceAll("-", "")}`,
			owner,
			images,
			reuse: "false",
			phase: name.includes("action") ? "Failed" : "Ready",
			progress: "100%",
			expiresAt: new Date(now + 365 * 24 * 60 * 60 * 1000).toISOString(),
		}),
	});
	assert.equal(result1.result.status, "blocked");
	assert.equal(result1.result.reason, "REVIEW_CACHE_NEXT_NOT_READY");
	assert.deepEqual(result1.backend.calls.map((call) => call.name), [
		"fixture-review-job-g2",
		"fixture-review-action-g2",
		"fixture-review-action-g2-retry1",
	]);
	const result2 = await renewReviewCaches({
		input,
		backend: result1.backend,
		state: result1.state,
		now: () => now,
		saveState: async () => {},
		commitSelection: async () => {},
	});
	assert.equal(result2.status, "blocked");
	assert.equal(result1.backend.calls.length, 3);
});

test("a process exit after preparation resumes the pending commit without changing the current generation", async () => {
	const entries = currentEntries();
	entries[input.caches.job.name].expiresAt = new Date(now + 5 * 24 * 60 * 60 * 1000).toISOString();
	let failCommit = true;
	const first = await run({
		entries,
		commitSelection: async () => {
			if (failCommit) throw new Error("selection writer unavailable");
		},
	});
	assert.equal(first.result.status, "failed");
	assert.equal(first.result.reason, "REVIEW_CACHE_SELECTION_FAILED");
	assert.equal(first.state.pending.phase, "committing");
	failCommit = false;
	const second = await renewReviewCaches({
		input,
		backend: first.backend,
		state: first.state,
		now: () => now,
		saveState: async () => {},
		commitSelection: async () => {},
	});
	assert.equal(second.status, "switched");
	assert.equal(second.generation, 2);
	assert.equal(first.backend.calls.length, 2);
});

test("without the controlled selection writer, preparation stays pending and the current selection remains usable", async () => {
	const entries = currentEntries();
	entries[input.caches.action.name].expiresAt = new Date(now + 1 * 24 * 60 * 60 * 1000).toISOString();
	const result = await renewReviewCaches({
		input,
		backend: backend(entries),
		now: () => now,
		saveState: async () => {},
	});
	assert.equal(result.status, "failed");
	assert.equal(result.reason, "REVIEW_CACHE_SELECTION_REQUIRED");
	assert.equal(result.generation, 1);
	assert.equal(result.pending.phase, "committing");
});

test("the default renewal window is thirty days and controlled drills are explicitly marked", async () => {
	assert.equal(reviewCacheRenewalWindowSeconds, 30 * 24 * 60 * 60);
	const result = await run({ controlledDrill: true });
	assert.equal(result.result.controlledDrill, true);
});

