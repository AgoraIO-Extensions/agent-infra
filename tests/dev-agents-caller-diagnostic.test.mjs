import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	isP3ObservationCommand,
	observeP3Caller,
	renderCallerObservation,
} from "../scripts/dev-agents/caller-diagnostic.mjs";

const now = Date.parse("2026-12-23T00:00:00Z");
const cwd = process.cwd();

function responseFor(args) {
	if (args[0] === "status")
		return { caller: { orcaSessionId: "orca_session_id:caller", live: true } };
	if (args[0] === "agent")
		return {
			orcaSessionId: "caller",
			places: [
				{
					orcaSessionId: "caller",
					hostId: "local",
					agent: "codex",
					state: "working",
					worktreeId: `repo::${cwd}`,
				},
			],
		};
	if (args[0] === "orchestration" && args[1] === "worker-list")
		return {
			workers: [
				{
					dispatchId: "dispatch",
					taskId: "task",
					terminal: "terminal",
					state: "ready",
					liveness: "live",
					host: "local",
					workspace: `repo::${cwd}`,
				},
			],
		};
	if (args[0] === "orchestration" && args[1] === "dispatch-show")
		return {
			dispatch: {
				assignee_orca_session_id: "caller",
				host_scope: { kind: "local", hostId: "local" },
				status: "dispatched",
			},
		};
	if (args[0] === "orchestration" && args[1] === "worker-show")
		return {
			dispatchId: "dispatch",
			state: "ready",
			workspace: `repo::${cwd}`,
		};
	return null;
}

const env = {
	ORCA_CLI_COMMAND: "orca-synthetic",
	ORCA_TERMINAL_HANDLE: "terminal",
	ORCA_ENVIRONMENT: "",
};

test("only the explicit local p3 observation command participates", () => {
	assert.equal(
		isP3ObservationCommand(
			"node scripts/dev-agents/caller-diagnostic.mjs --observe-p3",
		),
		true,
	);
	for (const command of [
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=status",
		"node scripts/dev-agents/caller-diagnostic.mjs",
		"node scripts/dev-agents/caller-diagnostic.mjs --observe-p3 extra",
		"gh workflow run deploy-preview.yml -f slot=p2 -f command=status",
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=deploy",
		"gh workflow run deploy-production.yml -f slot=p3 -f command=status",
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=status && git status",
	])
		assert.equal(isP3ObservationCommand(command), false, command);
});

test("one observation reads caller, place, task and worker records and returns only match/count", () => {
	const calls = [];
	const observed = observeP3Caller(
		{
			command: "node scripts/dev-agents/caller-diagnostic.mjs --observe-p3",
			cwd,
			env,
			now,
		},
		(_executable, args) => {
			calls.push(args);
			return responseFor(args);
		},
	);
	assert.equal(observed.status, "matched");
	assert.equal(observed.count, 1);
	assert.equal(
		renderCallerObservation(observed),
		"p3 caller observation match=true count=1",
	);
	assert.equal(calls.length, 5);
});

test("missing, ambiguous and timeout reads stay unverified without throwing", () => {
	const command = "node scripts/dev-agents/caller-diagnostic.mjs --observe-p3";
	const missing = observeP3Caller({ command, cwd, env, now }, () => null);
	assert.deepEqual(missing, {
		status: "unverified",
		count: 0,
		observedAt: now,
	});
	const ambiguous = observeP3Caller(
		{ command, cwd, env, now },
		(_executable, args) => {
			if (args[0] === "status")
				return { caller: { orcaSessionId: "caller", live: true } };
			if (args[0] === "agent") return { places: [{}, {}] };
			if (args[0] === "orchestration" && args[1] === "worker-list")
				return { workers: [{}, {}] };
			return null;
		},
	);
	assert.equal(ambiguous.status, "ambiguous");
	assert.equal(ambiguous.count, 2);
	const timedOut = observeP3Caller({ command, cwd, env, now }, () => {
		throw new Error("timeout");
	});
	assert.deepEqual(timedOut, {
		status: "unverified",
		count: 0,
		observedAt: now,
	});
});

test("ordinary environments and calls are untouched", () => {
	assert.equal(
		observeP3Caller(
			{
				command: "node scripts/dev-agents/caller-diagnostic.mjs --observe-p3",
				cwd,
				env: { ...env, ORCA_ENVIRONMENT: "remote" },
				now,
			},
			() => {
				throw new Error("must not read remote");
			},
		).status,
		"unverified",
	);
	assert.equal(
		observeP3Caller({ command: "git status", cwd, env, now }, () => {
			throw new Error("must not read ordinary calls");
		}),
		null,
	);
});

test("the hook can use a synthetic callback without requiring shared state", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "caller-diagnostic-hook-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { handle } = await import("../scripts/dev-agents/hook.mjs");
	let calls = 0;
	const payload = (command) => ({
		hook_event_name: "PreToolUse",
		tool_name: "Bash",
		session_id: "11111111-1111-4111-8111-111111111111",
		turn_id: "22222222-2222-4222-8222-222222222222",
		tool_use_id: "tool-1",
		cwd: process.cwd(),
		tool_input: { command },
	});
	const result = await handle(
		payload("node scripts/dev-agents/caller-diagnostic.mjs --observe-p3"),
		{
			dir,
			queued: [],
			observeCaller: () => {
				calls++;
				return { status: "matched", count: 1 };
			},
		},
	);
	assert.equal(calls, 1);
	assert.match(
		result?.hookSpecificOutput?.additionalContext ?? "",
		/match=true count=1/,
	);
	const denied = await handle(
		payload("gh workflow run deploy-preview.yml -f slot=p3 -f command=deploy"),
		{
			dir,
			queued: [],
			observeCaller: () => {
				throw new Error("guard must return before observation");
			},
		},
	);
	assert.equal(denied?.hookSpecificOutput?.permissionDecision, "deny");
});
