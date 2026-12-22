import assert from "node:assert/strict";
import test from "node:test";
import { observeCallerDispatch } from "../scripts/dev-agents/caller-observation.mjs";

const now = Date.parse("2026-12-23T00:00:00Z");
const session = "synthetic-orca-session";
const worktree = "synthetic-local-worktree";

function fixture(overrides = {}) {
	return {
		caller: { orcaSessionId: session, live: true },
		scope: {
			repository: "AgoraIO-Extensions/agent-infra",
			workflow: "deploy-preview.yml",
			slot: "p3",
			command: "status",
		},
		places: [
			{
				orcaSessionId: session,
				hostId: "local",
				agent: "codex",
				state: "working",
				worktreeId: worktree,
			},
		],
		tasks: [{ id: "task", status: "dispatched" }],
		dispatches: [
			{
				id: "dispatch",
				taskId: "task",
				assigneeOrcaSessionId: session,
				hostScope: { kind: "local", hostId: "local" },
				status: "dispatched",
				workerState: "ready",
				worktreeId: worktree,
			},
		],
		worktreeId: worktree,
		now,
		...overrides,
	};
}

function status(input) {
	return observeCallerDispatch(input);
}

test("one local active caller, task and dispatch match without exposing identifiers", () => {
	const observed = status(fixture());
	assert.deepEqual(observed, {
		status: "matched",
		count: 1,
		observedAt: now,
	});
});

test("missing and inactive caller states stay non-matching", () => {
	for (const input of [
		{},
		{ caller: { live: true }, places: [], tasks: [], dispatches: [] },
		fixture({ caller: { orcaSessionId: session, live: false } }),
		fixture({ places: [] }),
	])
		assert.notEqual(status(input).status, "matched");
});

test("publishing or foreign scopes are never observed", () => {
	for (const scope of [
		{ ...fixture().scope, slot: "p2" },
		{ ...fixture().scope, command: "deploy" },
		{ ...fixture().scope, repository: "other/repository" },
	])
		assert.deepEqual(status(fixture({ scope })), {
			status: "out-of-scope",
			count: 0,
			observedAt: now,
		});
});

test("multiple places and active dispatches are ambiguous", () => {
	assert.equal(
		status(fixture({ places: [fixture().places[0], fixture().places[0]] }))
			.status,
		"ambiguous",
	);
	const second = { ...fixture().dispatches[0], id: "dispatch-2" };
	assert.deepEqual(
		status(fixture({ dispatches: [fixture().dispatches[0], second] })),
		{
			status: "ambiguous",
			count: 2,
			observedAt: now,
		},
	);
});

test("session, host, agent, worktree, task and dispatch mismatches fail closed", () => {
	const cases = [
		{ places: [{ ...fixture().places[0], orcaSessionId: "other" }] },
		{ places: [{ ...fixture().places[0], hostId: "remote" }] },
		{ places: [{ ...fixture().places[0], agent: "claude" }] },
		{ places: [{ ...fixture().places[0], worktreeId: "other" }] },
		{ tasks: [{ id: "other", status: "dispatched" }] },
		{ dispatches: [{ ...fixture().dispatches[0], taskId: "other" }] },
		{
			dispatches: [
				{
					...fixture().dispatches[0],
					hostScope: { kind: "remote", hostId: "local" },
				},
			],
		},
		{ dispatches: [{ ...fixture().dispatches[0], worktreeId: "other" }] },
	];
	for (const overrides of cases)
		assert.notEqual(status(fixture(overrides)).status, "matched");
});

test("revoked, expired and ended dispatches never match", () => {
	assert.equal(
		status(
			fixture({
				dispatches: [
					{ ...fixture().dispatches[0], capabilityRevokedAt: now - 1 },
				],
			}),
		).status,
		"revoked",
	);
	assert.equal(
		status(
			fixture({
				dispatches: [{ ...fixture().dispatches[0], expiresAt: now - 1 }],
			}),
		).status,
		"expired",
	);
	assert.equal(
		status(
			fixture({
				dispatches: [
					{
						...fixture().dispatches[0],
						status: "completed",
						completedAt: now - 1,
					},
				],
			}),
		).status,
		"ended",
	);
});

test("a retry ignores the ended predecessor and a same-process continuation still matches once", () => {
	const base = fixture();
	const predecessor = {
		...base.dispatches[0],
		id: "old-dispatch",
		status: "completed",
		workerState: "succeeded",
		completedAt: now - 1,
	};
	const current = {
		...base.dispatches[0],
		id: "current-dispatch",
		retryOfDispatchId: "old-dispatch",
		processIncarnation: "same-process",
	};
	assert.deepEqual(
		status(
			fixture({
				dispatches: [predecessor, current],
			}),
		),
		{ status: "matched", count: 1, observedAt: now },
	);
});

test("unrelated callers and tasks do not alter a single valid match", () => {
	const base = fixture();
	const observed = status(
		fixture({
			tasks: [...base.tasks, { id: "other-task", status: "dispatched" }],
			dispatches: [
				...base.dispatches,
				{
					...base.dispatches[0],
					id: "other-dispatch",
					taskId: "other-task",
					assigneeOrcaSessionId: "other",
					worktreeId: "other",
				},
			],
		}),
	);
	assert.deepEqual(observed, {
		status: "matched",
		count: 1,
		observedAt: now,
	});
});
