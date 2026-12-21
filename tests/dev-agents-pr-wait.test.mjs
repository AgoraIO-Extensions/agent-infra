import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { own } from "../scripts/dev-agents/state.mjs";

const repo = "AgoraIO-Extensions/agent-infra";
const issue = 42;
const pr = 43;
const head = "a".repeat(40);
const session = "11111111-1111-4111-8111-111111111111";
const run = {
	id: 123,
	run_attempt: 1,
	event: "pull_request",
	path: ".github/workflows/ci.yml",
	display_title: "PR #43 | ci | pull_request",
	head_sha: head,
	check_suite_id: 456,
	status: "queued",
	conclusion: null,
};

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "agent-infra-pr-wait-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	own(issue, session, { dir });
	const count = join(dir, "reads");
	const reply = join(dir, "reply");
	const gh = join(dir, "gh");
	writeFileSync(count, "");
	writeFileSync(reply, JSON.stringify(run));
	writeFileSync(
		gh,
		`#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(count)}, JSON.stringify(process.argv.slice(2)) + "\\n");
setTimeout(() => {
  const response = fs.readFileSync(${JSON.stringify(reply)}, "utf8");
  const error = JSON.parse(response).fixtureError;
  if (error) {
    process.stderr.write(error);
    process.exitCode = 1;
  } else process.stdout.write(response);
}, 150);
`,
		{ mode: 0o700 },
	);
	const env = {
		...process.env,
		PATH: `${dir}:${process.env.PATH}`,
		DEV_AGENTS_STATE_DIR: dir,
	};
	return {
		dir,
		set: (value) => writeFileSync(reply, JSON.stringify(value)),
		reads: () =>
			readFileSync(count, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map(JSON.parse),
		cli: async (role) => {
			const { stdout } = await promisify(execFile)(
				process.execPath,
				["scripts/dev-agents/pr-wait.mjs", issue, pr, head, "ci", "run:123:1"],
				{ env: { ...env, CODEX_THREAD_ID: role } },
			);
			return JSON.parse(stdout);
		},
	};
}

test("main and reviewer processes share one queued read across calls", async (t) => {
	const h = fixture(t);
	const reviewer = "22222222-2222-4222-8222-222222222222";
	const concurrent = await Promise.all([h.cli(session), h.cli(reviewer)]);
	assert.ok(concurrent.some((result) => result.state === "pending"));
	assert.ok(
		concurrent.every((result) => ["pending", "reading"].includes(result.state)),
	);
	assert.equal((await h.cli(reviewer)).state, "pending");
	assert.equal(h.reads().length, 1, `shared queued read for ${repo}`);
});

test("only a known, pending legacy standalone poll is replaced by a hook explanation", async (t) => {
	const h = fixture(t);
	const { handle } = await import("../scripts/dev-agents/hook.mjs");
	const command = `gh api --cache 5m repos/${repo}/actions/runs/123`;
	const tool = (command, extra = {}) =>
		handle(
			{
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				session_id: session,
				cwd: process.cwd(),
				tool_input: { command, description: "Poll queued workflow" },
				...extra,
			},
			{ dir: h.dir, queued: [] },
		);
	assert.match(
		(await tool(command)).hookSpecificOutput.additionalContext,
		/pr-wait\.mjs/,
	);
	await h.cli(session);
	const decision = (result) => result?.hookSpecificOutput?.permissionDecision;
	assert.equal(decision(await tool(command)), "deny");
	assert.equal(await tool(`${command} && git status`), null);
	assert.equal(await tool(`${command} --include`), null);
	assert.equal(
		await tool(command, {
			tool_input: { command, description: "Read evidence" },
		}),
		null,
	);
	assert.equal(await tool(command, { tool_target_is_remote: true }), null);
	assert.equal(
		(await tool(command.replace("/123", "/124")))?.hookSpecificOutput
			.permissionDecision,
		undefined,
	);
	assert.equal(decision(await tool(`${command} && git push --force`)), "deny");
	assert.equal(h.reads().length, 1);
});

test("one bounded listener ignores other suites, rereads the exact completion once, and coalesces replay", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	const h = fixture(t);
	let reads = 0;
	let listeners = 0;
	const initial = Date.parse("2026-12-20T12:00:00Z");
	const read = async (_path, { fresh }) => {
		reads++;
		if (reads === 1) {
			assert.equal(listeners, 1);
			assert.equal(fresh, true);
			return run;
		}
		assert.equal(fresh, true);
		return { ...run, status: "completed", conclusion: "cancelled" };
	};
	const call = async (listen) => {
		let result;
		await main([issue, pr, head, "ci", "run:123:1", "--listen"], {
			dir: h.dir,
			clock: () => initial,
			read,
			listen,
			out: (output) => {
				result = JSON.parse(output);
			},
		});
		return result;
	};
	const signal = (id, suite) => ({
		id,
		type: "com.github.pull_request.check_suite.status.changed.v1",
		data: {
			api_url: `https://api.github.com/repos/${repo}/check-suites/${suite}`,
			conclusion: "cancelled",
		},
	});
	const result = await call(async (_pr, handler) => {
		listeners++;
		await handler.ready();
		const shared = await call(async () => {
			assert.fail("duplicate listener");
		});
		assert.equal(shared.state, "pending");
		await handler.event(signal("other", 457));
		assert.equal(reads, 1);
		await handler.event(signal("exact", 456));
		await handler.event(signal("exact", 456));
	});
	assert.equal(result.state, "completed");
	assert.equal(result.conclusion, "cancelled");
	assert.equal(listeners, 1);
	assert.equal(reads, 2);
});

test("a comment request uses its exact comment and never mistakes the default branch SHA for the PR head", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	const h = fixture(t);
	const wanted = {
		...run,
		id: 190,
		event: "issue_comment",
		path: ".github/workflows/pr-agent-review.yml",
		display_title: "PR #43 | pr-agent-review | created | comment:777",
		head_sha: "b".repeat(40),
	};
	let time = Date.parse("2026-12-20T12:10:00Z");
	const calls = [];
	const call = async () => {
		let result;
		await main([issue, pr, head, "review", "comment:777"], {
			dir: h.dir,
			clock: () => time,
			read: async (path) => {
				calls.push(path);
				if (path.endsWith("/issues/comments/777"))
					return {
						id: 777,
						issue_url: `https://api.github.com/repos/${repo}/issues/43`,
						body: "/review",
						user: { type: "User" },
						author_association: "MEMBER",
						created_at: "2026-12-20T12:09:00Z",
					};
				if (path.includes("/workflows/"))
					return {
						workflow_runs: [
							{
								...wanted,
								id: 189,
								display_title:
									"PR #43 | pr-agent-review | created | comment:776",
							},
							wanted,
						],
					};
				assert.match(path, /actions\/runs\/190$/);
				return { ...wanted, run_attempt: 2 };
			},
			out: (output) => {
				result = JSON.parse(output);
			},
		});
		return result;
	};
	const first = await call();
	assert.equal(first.head, head);
	assert.equal(first.runId, 190);
	assert.equal(first.state, "pending");
	time += 1_199_999;
	assert.equal((await call()).checkAt, first.checkAt);
	assert.equal(calls.length, 2);
	time++;
	assert.equal((await call()).state, "attempt-changed");
	assert.equal(calls.length, 3);
});

test("an old mixed poll receives one shared-wait hint without changing either shell or guards", async (t) => {
	const h = fixture(t);
	const { handle } = await import("../scripts/dev-agents/hook.mjs");
	const command = `git status && gh api --cache 5m repos/${repo}/actions/runs/123 --jq '[.id,.status,.conclusion,.updated_at,.run_attempt]'`;
	const tool = (command, session_id) =>
		handle(
			{
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				session_id,
				cwd: process.cwd(),
				tool_input: { command },
			},
			{ dir: h.dir, queued: [] },
		);
	const result = await tool(command, session);
	assert.match(result.hookSpecificOutput.additionalContext, /pr-wait\.mjs/);
	assert.equal(result.hookSpecificOutput.permissionDecision, undefined);
	assert.equal(result.hookSpecificOutput.updatedInput, undefined);
	assert.equal(
		await tool(
			command.replace(
				"[.id,.status,.conclusion,.updated_at,.run_attempt]",
				"[.conclusion,.run_attempt,.status]",
			),
			"22222222-2222-4222-8222-222222222222",
		),
		null,
	);
	const beforeGuard = await tool(`${command} && git push --force`, session);
	assert.equal(beforeGuard.hookSpecificOutput.permissionDecision, "deny");
	assert.equal(beforeGuard.hookSpecificOutput.additionalContext, undefined);
});

test("patrol rereads an explicitly bound old comment run at expiry and hands failure to its verified owner once", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner, peekNotices } = await import(
		"../scripts/dev-agents/state.mjs"
	);
	const h = fixture(t);
	const old = {
		...run,
		id: 190,
		event: "issue_comment",
		path: ".github/workflows/pr-agent-review.yml",
		display_title: "PR #43 | pr-agent-review | created",
		head_sha: "b".repeat(40),
		head_branch: "main",
		pull_requests: [],
	};
	const start = Date.parse("2026-12-20T12:00:00Z");
	let reads = 0;
	const call = async (time) => {
		let result;
		await main([issue, pr, head, "review", "run:190:1"], {
			dir: h.dir,
			clock: () => time,
			read: async () => {
				reads++;
				return old;
			},
			out: (output) => {
				result = JSON.parse(output);
			},
		});
		return result;
	};
	const claims = { [issue]: owner(issue, { dir: h.dir }) };
	const poll = (minutes, verifiedOwners = claims) =>
		patrolPrWaits({
			dir: h.dir,
			now: new Date(start + minutes * 60_000),
			pulls: [{ number: pr, headSha: head, body: "Refs #42" }],
			verifiedOwners,
			read: async () => {
				reads++;
				return { ...old, status: "completed", conclusion: "failure" };
			},
		});
	assert.equal((await call(start)).state, "pending");
	assert.equal((await call(start + 17 * 60_000)).state, "pending");
	assert.deepEqual(await poll(20, {}), []);
	assert.equal(reads, 1);
	const notices = await poll(21);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].session, session);
	assert.match(notices[0].text, /failure/);
	assert.equal(
		peekNotices(session, { dir: h.dir, now: new Date(start + 22 * 60_000) })
			.length,
		1,
	);
	assert.deepEqual(await poll(22), []);
	assert.equal(reads, 2);
});

test("patrol uses a new PR-Agent signal on the exact head before expiry and ignores unrelated signals", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	const review = {
		...run,
		id: 190,
		event: "issue_comment",
		path: ".github/workflows/pr-agent-review.yml",
		display_title: "PR #43 | pr-agent-review | created",
		head_sha: "b".repeat(40),
	};
	const start = Date.parse("2026-12-20T12:00:00Z");
	let reads = 0;
	await main([issue, pr, head, "review", "run:190:1"], {
		dir: h.dir,
		clock: () => start,
		read: async () => {
			reads++;
			return review;
		},
		out() {},
	});
	const signal = {
		kind: "review",
		id: "r_99",
		head,
		runId: 190,
		attempt: 1,
		at: "2026-12-20T12:01:00Z",
	};
	const sample = (signal) =>
		patrolPrWaits({
			dir: h.dir,
			now: new Date(start + 120_000),
			pulls: [
				{ number: pr, headSha: head, body: "Refs #42", waitSignals: [signal] },
			],
			verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
			read: async (_path, options) => {
				assert.equal(options.fresh, true);
				reads++;
				return { ...review, status: "completed", conclusion: "failure" };
			},
		});
	assert.deepEqual(await sample({ ...signal, head: "b".repeat(40) }), []);
	assert.deepEqual(await sample({ ...signal, at: "2026-12-20T11:59:59Z" }), []);
	assert.deepEqual(await sample({ ...signal, runId: 191 }), []);
	assert.deepEqual(await sample({ ...signal, attempt: 2 }), []);
	assert.equal(reads, 1);
	assert.equal((await sample(signal)).length, 1);
	assert.deepEqual(await sample(signal), []);
	assert.equal(reads, 2);
});

test("changing from a comment request to its discovered run and attempt reuses the same deadline and notice", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	const review = {
		...run,
		id: 190,
		event: "issue_comment",
		path: ".github/workflows/pr-agent-review.yml",
		display_title: "PR #43 | pr-agent-review | created | comment:777",
	};
	const start = Date.parse("2026-12-20T12:00:00Z");
	let reads = 0;
	const read = async (path) => {
		reads++;
		if (path.endsWith("/issues/comments/777"))
			return {
				id: 777,
				issue_url: `https://api.github.com/repos/${repo}/issues/43`,
				body: "/review",
				user: { type: "User" },
				author_association: "MEMBER",
				created_at: "2026-12-20T11:59:00Z",
			};
		if (path.includes("/workflows/")) return { workflow_runs: [review] };
		return { ...review, status: "completed", conclusion: "failure" };
	};
	const wait = async (selector, offset) => {
		let result;
		await main([issue, pr, head, "review", selector], {
			dir: h.dir,
			clock: () => start + offset,
			read,
			out: (output) => {
				result = JSON.parse(output);
			},
		});
		return result;
	};
	const request = await wait("comment:777", 0);
	const bound = await wait("run:190:1", 30_000);
	assert.equal(bound.state, "pending");
	assert.equal(bound.checkAt, request.checkAt);
	assert.equal(reads, 2);
	const notices = await patrolPrWaits({
		dir: h.dir,
		now: new Date(start + 1_200_000),
		pulls: [{ number: pr, headSha: head, body: "Refs #42" }],
		verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
		read,
	});
	assert.equal(reads, 3);
	assert.equal(notices.length, 1);
	assert.equal((await wait("run:190:1", 1_240_000)).state, "completed");
	assert.equal(reads, 3);
});

test("an incomplete result stays unknown until a due reread and unrelated targets stay independent", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	const h = fixture(t);
	let time = Date.parse("2026-12-20T12:00:00Z");
	const calls = [];
	const call = async (id) => {
		let result;
		await main([issue, pr, head, "ci", `run:${id}:1`], {
			dir: h.dir,
			clock: () => time,
			read: async (path) => {
				calls.push(path);
				if (calls.length === 1) return { ...run, status: "completed" };
				if (id === 124) return { ...run, id: 124 };
				if (calls.length === 3)
					throw new Error("fixture transport interrupted");
				return { ...run, status: "completed", conclusion: "success" };
			},
			out: (output) => {
				result = JSON.parse(output);
			},
		});
		return result;
	};
	assert.equal((await call(123)).state, "unknown");
	assert.equal((await call(124)).state, "pending");
	time += 1_020_000;
	assert.equal((await call(123)).state, "unknown");
	assert.equal(calls.length, 2);
	time += 180_000;
	assert.equal((await call(123)).state, "read-error");
	time += 1_200_000;
	assert.equal((await call(123)).state, "completed");
	assert.equal(calls.length, 4);
});

test("a current-head change wins over an older in-flight run response", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	const start = Date.parse("2026-12-20T12:00:00Z");
	let release;
	let started;
	let result;
	const entered = new Promise((resolve) => {
		started = resolve;
	});
	const inflight = new Promise((resolve) => {
		release = resolve;
	});
	const check = main([issue, pr, head, "ci", "run:123:1"], {
		dir: h.dir,
		clock: () => start,
		read: async () => {
			started();
			return inflight;
		},
		out: (output) => {
			result = JSON.parse(output);
		},
	});
	await entered;
	const currentHead = "c".repeat(40);
	try {
		const notices = await patrolPrWaits({
			dir: h.dir,
			now: new Date(start + 1000),
			pulls: [{ number: pr, headSha: currentHead, body: "Refs #42" }],
			verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
			read: async () => assert.fail("old workflow should not be read"),
		});
		assert.equal(notices.length, 1);
	} finally {
		release({ ...run, status: "completed", conclusion: "success" });
	}
	await check;
	assert.equal(result.state, "head-changed");
	assert.equal(result.currentHead, currentHead);
	assert.equal(result.conclusion, undefined);
});

test("legacy native CI notices without structured evidence cannot cover a run result", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { addNotice, owner, peekNotices } = await import(
		"../scripts/dev-agents/state.mjs"
	);
	for (const scenario of [
		{
			title: "same success",
			native: "passed",
			conclusion: "success",
		},
		{
			title: "same failure",
			native: "failed",
			conclusion: "failure",
		},
		{ title: "different result", native: "passed", conclusion: "failure" },
		{
			title: "different run",
			native: "failed",
			conclusion: "failure",
			otherRun: true,
		},
		{
			title: "older attempt",
			native: "failed",
			conclusion: "failure",
			oldAttempt: true,
		},
		{ title: "no existing notice", conclusion: "failure" },
	])
		await t.test(scenario.title, async (t) => {
			const h = fixture(t);
			const now = new Date("2026-12-20T12:00:00Z");
			const startedAt = "2026-12-20T11:59:00Z";
			const actual = {
				...run,
				run_attempt: 2,
				run_started_at: startedAt,
				status: "completed",
				conclusion: scenario.conclusion,
			};
			await main([issue, pr, head, "ci", "run:123:2"], {
				dir: h.dir,
				clock: () => Number(now) - 1,
				read: async () => actual,
				out() {},
			});
			if (scenario.native)
				addNotice(
					session,
					{
						key: `pr-${pr}`,
						state: `checks:${head}:${scenario.native}`,
						issues: [issue],
						text: "existing native check notice",
					},
					{ dir: h.dir, now },
				);
			const notices = await patrolPrWaits({
				dir: h.dir,
				now,
				pulls: [
					{
						number: pr,
						headSha: head,
						body: "Refs #42",
						waitSignals: [
							{
								kind: "ci",
								runId: scenario.otherRun ? 124 : 123,
								at: scenario.oldAttempt
									? "2026-12-20T11:58:59Z"
									: now.toISOString(),
								conclusion:
									scenario.native === "passed" ? "SUCCESS" : "FAILURE",
							},
						],
					},
				],
				verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
				read: async () => assert.fail("terminal run should not be read again"),
			});
			assert.equal(notices.length, scenario.covered ? 0 : 1);
			const inbox = peekNotices(session, { dir: h.dir, now });
			assert.equal(inbox.length, (scenario.native ? 1 : 0) + notices.length);
			if (scenario.native)
				assert.ok(
					inbox.some((item) => item.text === "existing native check notice"),
				);
		});
});

test("401 and exhausted quota pause all new watch and run reads in either order", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	for (const first of ["head", "run"])
		await t.test(first, async (t) => {
			const h = fixture(t);
			const reads = [];
			const time = Date.parse("2026-12-20T12:00:00Z");
			const signal = (kind, id, path, detail = {}) => ({
				id,
				type: `com.github.pull_request.${kind}.changed.v1`,
				data: {
					api_url: `https://api.github.com/repos/${repo}/${path}`,
					...detail,
				},
			});
			const push = signal("head", "new-head", "pulls/43");
			const suite = signal(
				"check_suite.status",
				"ci-finished",
				"check-suites/456",
				{ conclusion: "success" },
			);
			let result;
			const githubError = first === "head" ? "auth" : "rate-limit";
			const expected =
				first === "head"
					? [`repos/${repo}/actions/runs/123`, `repos/${repo}/pulls/43`]
					: [
							`repos/${repo}/actions/runs/123`,
							`repos/${repo}/actions/runs/123`,
						];
			const read = async (path) => {
				reads.push(path);
				if (reads.length === 1) return run;
				if (reads.length === 2) return { unavailable: true, githubError };
				return { ...run, status: "completed", conclusion: "success" };
			};
			await main([issue, pr, head, "ci", "run:123:1", "--listen"], {
				dir: h.dir,
				clock: () => time,
				read,
				listen: async (_pr, handler) => {
					await handler.ready();
					for (const event of first === "head" ? [push, suite] : [suite, push])
						await handler.event(event);
				},
				out: (output) => {
					result = JSON.parse(output);
				},
			});
			assert.deepEqual(reads, expected);
			assert.equal(result.state, "github-unavailable");
			assert.equal(result.githubError, githubError);
			await main([issue, pr, head, "ci", "run:124:1"], {
				dir: h.dir,
				clock: () => time,
				read,
				out: (output) => {
					result = JSON.parse(output);
				},
			});
			assert.equal(result.state, "github-unavailable");
			assert.equal(result.githubError, githubError);
			assert.deepEqual(reads, expected);
		});
});

test("numeric GitHub event links match only this repository and the tracked object", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	const numericRoot = "https://api.github.com/repositories/1316991471";
	for (const [kind, object, wrongObject, expected] of [
		["check_suite.status", "check-suites/456", "check-suites/457", "completed"],
		["head", "pulls/43", "pulls/44", "head-changed"],
	])
		await t.test(kind, async (t) => {
			const h = fixture(t);
			const reads = [];
			const now = Date.parse("2026-12-20T12:00:00Z");
			const newHead = "d".repeat(40);
			const event = (id, api_url) => ({
				id,
				type: `com.github.pull_request.${kind}.changed.v1`,
				data: { api_url, conclusion: "success" },
			});
			let result;
			let readsBeforeExact;
			let readsAfterExact;
			await main([issue, pr, head, "ci", "run:123:1", "--listen"], {
				dir: h.dir,
				clock: () => now,
				read: async (path, { fresh }) => {
					reads.push(path);
					if (reads.length === 1) return run;
					assert.equal(fresh, true);
					if (kind === "head") {
						assert.equal(path, `repos/${repo}/pulls/${pr}`);
						return { number: pr, state: "open", head: { sha: newHead } };
					}
					return { ...run, status: "completed", conclusion: "success" };
				},
				listen: async (_pr, handler) => {
					await handler.ready();
					const falseTargets = [
						`https://api.github.com/repositories/13169914710/${object}`,
						`https://api.github.com/repos/example/another/${object}`,
						`https://api.github.com.example/repositories/1316991471/${object}`,
						`${numericRoot}/${wrongObject}`,
						`${numericRoot}/${object}/extra`,
						`${numericRoot}/${object}?unexpected=1`,
						`${numericRoot}/${object}\n`,
					];
					for (const [index, url] of falseTargets.entries())
						await handler.event(event(`unrelated-${index}`, url));
					readsBeforeExact = reads.length;
					await handler.event(event("exact", `${numericRoot}/${object}`));
					readsAfterExact = reads.length;
					await handler.event(
						event("exact", `https://api.github.com/repos/${repo}/${object}`),
					);
				},
				out: (output) => {
					result = JSON.parse(output);
				},
			});
			assert.equal(readsBeforeExact, 1);
			assert.equal(readsAfterExact, 2);
			assert.equal(result.state, expected);
			assert.equal(reads.length, 2);
			if (kind === "head") assert.equal(result.currentHead, newHead);
		});
});

test("a patrol snapshot started before a registration cannot invalidate it", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	const start = Date.parse("2026-12-20T12:00:00Z");
	let time = start + 30_000;
	let result;
	let reads = 0;
	const wait = () =>
		main([issue, pr, head, "ci", "run:123:1"], {
			dir: h.dir,
			clock: () => time,
			read: async () => {
				reads++;
				return run;
			},
			out: (output) => {
				result = JSON.parse(output);
			},
		});
	await wait();
	const notices = await patrolPrWaits({
		dir: h.dir,
		now: new Date(start + 60_000),
		pullsReadAt: start,
		pulls: [{ number: pr, headSha: "b".repeat(40), body: "Refs #42" }],
		verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
		read: async () => assert.fail("a stale PR snapshot must not cause a read"),
	});
	assert.deepEqual(notices, []);
	time += 20 * 60_000;
	await wait();
	assert.equal(result.state, "pending");
	assert.equal(reads, 2);
});

test("suite completion during another process's first read is matched after the read returns", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	for (const suite of [456, 457])
		await t.test(String(suite), async (t) => {
			const h = fixture(t);
			const time = Date.parse("2026-12-20T12:00:00Z");
			const argv = [issue, pr, head, "ci", "run:123:1"];
			let begin;
			let release;
			let result;
			const entered = new Promise((resolve) => {
				begin = resolve;
			});
			const first = new Promise((resolve) => {
				release = resolve;
			});
			const requests = [];
			const read = async (_path, flags) => {
				requests.push(flags.fresh);
				if (requests.length === 1) {
					begin();
					return first;
				}
				return { ...run, status: "completed", conclusion: "success" };
			};
			const opts = { dir: h.dir, clock: () => time, read };
			const holding = main(argv, {
				...opts,
				out: (value) => {
					result = JSON.parse(value);
				},
			});
			await entered;
			const event = {
				id: "early-suite",
				type: "com.github.pull_request.check_suite.status.changed.v1",
				data: {
					api_url: `https://api.github.com/repos/${repo}/check-suites/${suite}`,
					conclusion: "success",
				},
			};
			try {
				await main([...argv, "--listen"], {
					...opts,
					out() {},
					listen: async (_pr, handler) => {
						await handler.ready();
						await handler.event(event);
						await handler.event(event);
					},
				});
				assert.deepEqual(requests, [true]);
			} finally {
				release(run);
			}
			await holding;
			assert.equal(result.state, suite === 456 ? "completed" : "pending");
			assert.deepEqual(requests, suite === 456 ? [true, true] : [true]);
		});
});

test("a bounded comment search checks the next page and reports a still-incomplete result", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	for (const found of [true, false])
		await t.test(found ? "page two" : "incomplete", async (t) => {
			const h = fixture(t);
			const calls = [];
			const now = Date.parse("2026-12-20T12:00:00Z");
			let result;
			await main([issue, pr, head, "review", "comment:777"], {
				dir: h.dir,
				clock: () => now,
				read: async (path) => {
					if (path.includes("/issues/comments/"))
						return {
							id: 777,
							issue_url: `https://api.github.com/repos/${repo}/issues/43`,
							body: "/review",
							user: { type: "User" },
							author_association: "MEMBER",
							created_at: "2026-12-20T11:59:00Z",
						};
					const page = Number(
						new URLSearchParams(path.split("?")[1]).get("page") ?? "1",
					);
					calls.push(page);
					const other = Array.from({ length: 100 }, (_, i) => ({
						...run,
						id: i + 500,
					}));
					return {
						total_count: found ? 101 : 301,
						workflow_runs:
							found && page === 2
								? [
										{
											...run,
											event: "issue_comment",
											path: ".github/workflows/pr-agent-review.yml",
											display_title:
												"PR #43 | pr-agent-review | created | comment:777",
											status: "completed",
											conclusion: "failure",
										},
									]
								: other,
					};
				},
				out: (value) => {
					result = JSON.parse(value);
				},
			});
			assert.deepEqual(calls, found ? [1, 2] : [1, 2, 3]);
			assert.equal(result.state, found ? "completed" : "unknown");
			if (found) assert.equal(result.conclusion, "failure");
			else assert.equal(result.reason, "comment-runs-incomplete");
		});
});

test("an unregistered standalone poll receives one hint and an evidence read remains untouched", async (t) => {
	const { handle } = await import("../scripts/dev-agents/hook.mjs");
	const h = fixture(t);
	const command = `gh api --cache 5m repos/${repo}/actions/runs/123`;
	const call = (description, source = command) =>
		handle(
			{
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				session_id: session,
				cwd: process.cwd(),
				tool_input: { command: source, description },
			},
			{ dir: h.dir, queued: [] },
		);
	assert.equal(await call("Read evidence"), null);
	assert.equal(
		await call("Poll queued workflow", `${command} --method GET`),
		null,
	);
	const result = await call("Poll queued workflow");
	assert.match(
		result?.hookSpecificOutput?.additionalContext ?? "",
		/pr-wait\.mjs/,
	);
	assert.equal(result.hookSpecificOutput.permissionDecision, undefined);
	assert.equal(await call("Poll queued workflow"), null);
	assert.equal(h.reads().length, 0);
});

test("a prior fatal read stops the patrol's due PR wait without changing its deadline", async (t) => {
	const { patrol } = await import("../scripts/dev-agents/patrol.mjs");
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	const { fakeDesktop } = await import("./dev-agents-patrol-harness.mjs");
	for (const error of ["HTTP 429", "Bad credentials", "transient transport"])
		await t.test(error, async (t) => {
			const h = fixture(t);
			const start = Date.parse("2026-12-20T12:00:00Z");
			await main([issue, pr, head, "ci", "run:123:1"], {
				dir: h.dir,
				clock: () => start,
				read: async () => run,
				out() {},
			});
			const previousPath = process.env.PATH;
			process.env.PATH = `${h.dir}:${previousPath}`;
			try {
				await patrol({
					dir: h.dir,
					now: new Date(start + 20 * 60_000),
					targets: [],
					codex: fakeDesktop({}),
					github: {
						status: () => ({}),
						pulls: () => ({
							pulls: [
								{
									number: pr,
									headSha: head,
									body: "Refs #42",
									labels: [],
									comments: [],
								},
							],
						}),
						issues: (_numbers, { request }) => {
							assert.throws(() =>
								request(() => {
									throw new Error(error);
								}),
							);
							return new Map([
								[
									issue,
									{
										type: "Issue",
										open: true,
										comments: [],
										issue: {
											user: { id: 1, type: "User" },
											created_at: "2026-12-20T11:50:00Z",
											body: `<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: ${session}\n<!-- agent-provenance:end -->`,
										},
									},
								],
							]);
						},
					},
				});
			} finally {
				process.env.PATH = previousPath;
			}
			const fatal = error !== "transient transport";
			assert.equal(h.reads().length, fatal ? 0 : 1);
			if (fatal) {
				let calls = 0;
				await main([issue, pr, head, "ci", "run:123:1"], {
					dir: h.dir,
					clock: () => start + 20 * 60_000,
					read: async () => {
						calls++;
						return run;
					},
					out() {},
				});
				assert.equal(calls, 1);
			}
		});
});

test("an exact early signal that still reads queued preserves the original deadline", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	let now = Date.parse("2026-12-20T12:00:00Z");
	const calls = [];
	let result;
	const read = async (_path, flags) => {
		calls.push(flags.fresh);
		return run;
	};
	const wait = () =>
		main([issue, pr, head, "ci", "run:123:1"], {
			dir: h.dir,
			clock: () => now,
			read,
			out: (value) => {
				result = JSON.parse(value);
			},
		});
	await wait();
	const original = result.checkAt;
	now += 20 * 60_000 - 1000;
	const signals = [
		{
			kind: "ci",
			runId: 123,
			attempt: 1,
			id: "finished-job",
			at: new Date(now).toISOString(),
		},
	];
	await patrolPrWaits({
		dir: h.dir,
		now: new Date(now),
		pulls: [
			{ number: pr, headSha: head, body: "Refs #42", waitSignals: signals },
		],
		verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
		read,
	});
	await wait();
	assert.equal(result.checkAt, original);
	assert.deepEqual(calls, [true, true]);
	now += 1000;
	await wait();
	assert.deepEqual(calls, [true, true, true]);
});

test("CLI authentication and quota responses pause independent waits", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	for (const [error, category] of [
		["gh: Bad credentials", "auth"],
		["gh: request rejected (HTTP 429)", "rate-limit"],
	])
		await t.test(category, async (t) => {
			const h = fixture(t);
			h.set({ fixtureError: error });
			assert.equal((await h.cli(session)).githubError, category);
			let result;
			await main([issue, pr, head, "ci", "run:124:1"], {
				dir: h.dir,
				read: async () => assert.fail("a paused wait must not read"),
				out: (value) => {
					result = JSON.parse(value);
				},
			});
			assert.equal(result.state, "github-unavailable");
			assert.equal(result.githubError, category);
			assert.equal(h.reads().length, 1);
		});
});

test("real-shaped same-head review leads share one early verification and never move the deadline", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { openPulls } = await import("../scripts/dev-agents/patrol.mjs");
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	const start = Date.parse("2026-12-20T12:00:00Z");
	let now = start;
	let result;
	const calls = [];
	const tracked = {
		...run,
		id: 190,
		path: ".github/workflows/pr-agent-review.yml",
		event: "issue_comment",
		display_title: "PR #43 | pr-agent-review | created",
		head_sha: "b".repeat(40),
	};
	const read = async (_path, flags) => {
		calls.push(flags.fresh);
		return now < start + 20 * 60_000
			? tracked
			: { ...tracked, status: "completed", conclusion: "failure" };
	};
	const wait = () =>
		main([issue, pr, head, "review", "run:190:1"], {
			dir: h.dir,
			clock: () => now,
			read,
			out: (value) => {
				result = JSON.parse(value);
			},
		});
	await wait();
	const deadline = result.checkAt;
	now += 20 * 60_000 - 1000;
	const author = { login: "github-actions" };
	const at = new Date(now).toISOString();
	const nativeReview = {
		id: "r1",
		submittedAt: at,
		commit: { oid: head },
		author,
		body: "",
	};
	const comment = {
		id: "c1",
		createdAt: at,
		updatedAt: at,
		author,
		body: `## PR Reviewer Guide\n Reviewed commit: ${head}`,
	};
	const otherRun = {
		...comment,
		id: "c2",
		body: `${comment.body}\n https://github.com/${repo}/actions/runs/191/attempts/1`,
	};
	const otherAttempt = {
		...comment,
		id: "c3",
		body: `${comment.body}\n https://github.com/${repo}/actions/runs/190/attempts/2`,
	};
	const sample = (comments, reviews = []) => {
		const { pulls } = openPulls(() =>
			JSON.stringify({
				data: {
					repository: {
						pullRequests: {
							nodes: [
								{
									number: pr,
									body: "Refs #42",
									headRefOid: head,
									baseRefName: "main",
									labels: { nodes: [] },
									comments: { nodes: comments },
									reviews: { nodes: reviews },
								},
							],
						},
					},
				},
			}),
		);
		return patrolPrWaits({
			dir: h.dir,
			now: new Date(now),
			pulls,
			verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
			read,
		});
	};
	assert.deepEqual(await sample([otherRun, otherAttempt]), []);
	assert.deepEqual(calls, [true]);
	assert.deepEqual(await sample([comment], [nativeReview]), []);
	assert.deepEqual(await sample([comment], [nativeReview]), []);
	assert.deepEqual(await sample([{ ...comment, id: "c4" }]), []);
	assert.deepEqual(calls, [true, true]);
	await wait();
	assert.equal(result.checkAt, deadline);
	assert.equal(result.state, "pending");
	now += 1000;
	assert.equal((await sample([comment])).length, 1);
	assert.deepEqual(calls, [true, true, true]);
});

test("the due read bypasses a CLI cache refreshed by an early review lead", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	const wire = join(h.dir, "wire");
	const cache = join(h.dir, "http-cache");
	const reply = join(h.dir, "reply");
	writeFileSync(wire, "");
	// Match gh's write-back behavior: even the request overriding the cache
	// lifetime replaces the entry that an ordinary request can subsequently hit.
	writeFileSync(
		join(h.dir, "gh"),
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const cache = ${JSON.stringify(cache)};
const cached = args.includes("5m") && fs.existsSync(cache) &&
  !args.includes("X-GH-CACHE-TTL: 1ns");
if (cached) { process.stdout.write(fs.readFileSync(cache)); }
else {
  fs.appendFileSync(${JSON.stringify(wire)}, JSON.stringify(args) + "\\n");
  const reply = fs.readFileSync(${JSON.stringify(reply)});
  fs.writeFileSync(cache, reply);
  process.stdout.write(reply);
}
`,
	);
	const tracked = {
		...run,
		id: 190,
		path: ".github/workflows/pr-agent-review.yml",
		event: "issue_comment",
		display_title: "PR #43 | pr-agent-review | created",
		head_sha: "b".repeat(40),
	};
	h.set(tracked);
	const start = Date.parse("2026-12-20T12:00:00Z");
	let now = start;
	let result;
	const argv = [issue, pr, head, "review", "run:190:1"];
	const wait = () =>
		main(argv, {
			dir: h.dir,
			clock: () => now,
			out: (value) => {
				result = JSON.parse(value);
			},
		});
	const claimed = { [issue]: owner(issue, { dir: h.dir }) };
	const at = (ms) => new Date(ms).toISOString();
	const poll = () =>
		patrolPrWaits({
			dir: h.dir,
			now: new Date(now),
			verifiedOwners: claimed,
			pulls: [
				{
					number: pr,
					headSha: head,
					body: "Refs #42",
					waitSignals: [
						{
							kind: "review",
							id: "early-review",
							head,
							at: at(start + 1_199_000),
						},
					],
				},
			],
		});
	const originalPath = process.env.PATH;
	process.env.PATH = `${h.dir}:${originalPath}`;
	try {
		await wait();
		const deadline = result.checkAt;
		now += 1_199_000;
		assert.deepEqual(await poll(), []);
		assert.equal(JSON.parse(readFileSync(cache, "utf8")).status, "queued");
		await wait();
		assert.equal(result.checkAt, deadline);
		h.set({ ...tracked, status: "completed", conclusion: "failure" });
		now += 1000;
		const [notices] = await Promise.all([poll(), wait()]);
		assert.equal(notices.length, 1);
		assert.match(notices[0].text, /failure/);
		await wait();
		assert.equal(result.state, "completed");
	} finally {
		process.env.PATH = originalPath;
	}
	const reads = readFileSync(wire, "utf8").trim().split("\n").map(JSON.parse);
	assert.deepEqual(
		reads.map((args) => args.includes("X-GH-CACHE-TTL: 1ns")),
		[true, true, true],
	);
});

test("an older patrol head snapshot cannot replace a newer event observation", async (t) => {
	const { main, patrolPrWaits } = await import(
		"../scripts/dev-agents/pr-wait.mjs"
	);
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const h = fixture(t);
	const start = Date.parse("2026-12-20T12:00:00Z");
	let now = start;
	let result;
	const older = "b".repeat(40);
	const newer = "c".repeat(40);
	const latest = "d".repeat(40);
	const paths = [];
	const argv = [issue, pr, head, "ci", "run:123:1"];
	const opts = {
		dir: h.dir,
		clock: () => now,
		read: async (path) => {
			paths.push(path);
			return paths.length === 1
				? run
				: { number: pr, state: "open", head: { sha: newer } };
		},
		out: (value) => {
			result = JSON.parse(value);
		},
	};
	const poll = (sha, readAt) =>
		patrolPrWaits({
			dir: h.dir,
			now: new Date(now),
			pullsReadAt: readAt,
			pulls: [{ number: pr, headSha: sha, body: "Refs #42" }],
			verifiedOwners: { [issue]: owner(issue, { dir: h.dir }) },
			read: async () => assert.fail("a head move must not query an old run"),
		});
	await main(argv, opts);
	now += 2000;
	await main([...argv, "--listen"], {
		...opts,
		listen: async (_pr, handler) => {
			await handler.ready();
			await handler.event({
				id: "new-head",
				type: "com.github.pull_request.head.changed.v1",
				data: {
					api_url: `https://api.github.com/repositories/1316991471/pulls/${pr}`,
				},
			});
		},
	});
	assert.equal(result.currentHead, newer);
	now += 1000;
	const priorNotices = await poll(older, start + 1000);
	assert.equal(priorNotices.length, 1);
	assert.match(priorNotices[0].text, new RegExp(newer));
	assert.doesNotMatch(priorNotices[0].text, new RegExp(older));
	await main(argv, opts);
	assert.equal(result.currentHead, newer);
	now += 1000;
	const currentNotices = await poll(latest, now - 1);
	assert.equal(currentNotices.length, 1);
	assert.match(currentNotices[0].text, new RegExp(latest));
	await main(argv, opts);
	assert.equal(result.currentHead, latest);
	assert.deepEqual(paths, [
		`repos/${repo}/actions/runs/123`,
		`repos/${repo}/pulls/${pr}`,
	]);
});

test("first registration of a known rerun reads the current attempt once", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	const h = fixture(t);
	const reads = [];
	const call = async () => {
		let result;
		await main([issue, pr, head, "ci", "run:123:2"], {
			dir: h.dir,
			read: async (_path, { fresh }) => {
				reads.push(fresh);
				return { ...run, run_attempt: fresh ? 2 : 1 };
			},
			out: (output) => {
				result = JSON.parse(output);
			},
		});
		return result;
	};
	assert.equal((await call()).state, "pending");
	assert.equal((await call()).attempt, 2);
	assert.deepEqual(reads, [true]);
});

test("a new target sees a higher attempt from its first shared current-run read", async (t) => {
	const { main } = await import("../scripts/dev-agents/pr-wait.mjs");
	const h = fixture(t);
	let reads = 0;
	const call = async () => {
		let result;
		await main([issue, pr, head, "ci", "run:123:2"], {
			dir: h.dir,
			read: async (_path, { fresh }) => {
				reads++;
				return { ...run, run_attempt: fresh ? 3 : 1 };
			},
			out: (output) => {
				result = JSON.parse(output);
			},
		});
		return result;
	};
	assert.equal((await call()).state, "attempt-changed");
	assert.equal((await call()).attempt, 3);
	assert.equal(reads, 1);
});
