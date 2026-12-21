import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { issueClaims } from "../scripts/dev-agents/patrol.mjs";
import { main as wait } from "../scripts/dev-agents/pr-wait.mjs";
import {
	addNotice,
	consumeWake,
	openBlocker,
	renewLease,
} from "../scripts/dev-agents/state.mjs";
import {
	agentPull,
	harness,
	issue,
	OTHER,
	OWNER,
	openPull,
} from "./dev-agents-patrol-harness.mjs";

const HEAD = "a".repeat(40);
const API = "https://api.github.com/repos/AgoraIO-Extensions/agent-infra";
const at = (ms) => new Date(ms);
const BASE = Date.now() - 600_000;

function fixture(t) {
	const native = {
		id: 123,
		run_attempt: 1,
		workflow_id: 998,
		check_suite_id: 555,
		path: ".github/workflows/ci.yml",
		event: "pull_request",
		head_sha: HEAD,
		display_title: "PR #43 | ci | pull_request",
		status: "completed",
		conclusion: "failure",
	};
	const check = (fields = {}) => ({
		name: "PR Gate",
		runId: native.id,
		attempt: native.run_attempt,
		checkId: 1001,
		workflowId: native.workflow_id,
		workflowName: "CI",
		conclusion: native.conclusion.toUpperCase(),
		...fields,
	});
	const pull = agentPull(43, 42, {
		headSha: HEAD,
		requiredChecks: "failed",
		headReviewed: true,
		checksFinishedAt: at(BASE).toISOString(),
		checkNames: ["PR Gate"],
		checkResults: [check()],
	});
	const world = {
		sessions: { [OWNER]: { mtimeMs: BASE }, [OTHER]: { mtimeMs: BASE } },
		issues: { 42: issue(OWNER) },
		pulls: [pull],
	};
	const h = harness(world);
	t.after(h.close);
	h.stateAt(at(BASE), "own", "42", "--session", OWNER);
	renewLease(OWNER, { dir: h.dir, now: at(BASE + 10) });
	const calls = [];
	const nativePull = () => ({
		number: 43,
		state: "open",
		body: pull.body,
		head: { sha: pull.headSha },
	});
	const get = async (path, flags) => {
		calls.push([path, flags.fresh]);
		if (path.endsWith(`/actions/runs/${native.id}`)) return native;
		if (path.includes(`/attempts/${native.run_attempt}/jobs?`))
			return {
				total_count: 1,
				jobs: [
					{
						check_run_url: `${API}/check-runs/${pull.checkResults[0].checkId}`,
						run_id: native.id,
						run_attempt: native.run_attempt,
						status: "completed",
						conclusion: native.conclusion,
						name: "PR Gate",
					},
				],
			};
		if (path.endsWith("/pulls/43")) return nativePull();
		assert.fail(`unexpected read ${path}`);
	};
	const call = async (
		flags = [],
		options = {},
		selection = `run:${native.id}:${native.run_attempt}`,
		workflow = "ci",
	) => {
		let result;
		await wait([42, 43, HEAD, workflow, selection, ...flags], {
			dir: h.dir,
			clock: () => BASE + 100,
			session: OWNER,
			read: get,
			readClaim: async () =>
				issueClaims(new Map([[42, world.issues[42]]])).get(42),
			out: (output) => {
				result = JSON.parse(output);
			},
			...options,
		});
		return result;
	};
	return { h, world, pull, native, call, check, calls, get };
}

for (const before of [true, false]) {
	test(`handled native result ${before ? "before" : "after"} combined patrol preserves independent work`, async (t) => {
		const { h, pull, call, check } = fixture(t);
		await call();
		const independent = check({
			name: "Issue Gate",
			runId: 124,
			workflowId: 999,
			checkId: 1002,
		});
		pull.checkResults.push(independent);
		pull.checkNames.push(independent.name);
		pull.mergeStateStatus = "DIRTY";
		pull.mergeable = "CONFLICTING";
		// Unrelated unread notification with a similar key and text is never a receipt.
		addNotice(
			OWNER,
			{
				key: "notify|synthetic|#42|same",
				state: "notify",
				text: "PR #43 failure",
				issues: [42],
			},
			{ dir: h.dir, now: at(BASE) },
		);
		if (before)
			assert.equal((await call(["--handled", "failure"])).state, "handled");
		await h.round(at(BASE + 1000));
		const initial = h.notices(OWNER);
		assert.equal(
			initial.filter((notice) => /PR Gate/.test(notice.text)).length,
			before ? 0 : 1,
		);
		assert.equal(
			initial.filter((notice) => /Issue Gate/.test(notice.text)).length,
			1,
		);
		assert.equal(
			initial.filter((notice) => notice.key === "notify|synthetic|#42|same")
				.length,
			1,
		);
		assert.equal(h.wakes(OWNER).length, 1);
		if (!before)
			assert.equal((await call(["--handled", "failure"])).state, "handled");
		const notices = h.notices(OWNER);
		assert.equal(
			notices.filter((notice) => /PR Gate/.test(notice.text)).length,
			0,
		);
		assert.match(
			notices.find((notice) => /Issue Gate/.test(notice.text)).text,
			/冲突/,
		);
		await h.round(at(BASE + 2000));
		assert.deepEqual(h.notices(OWNER), notices);
		assert.equal(h.wakes(OWNER).length, 1);
	});
}

test("handled attempt does not swallow a rerun or cancellation of the same head", async (t) => {
	const { h, pull, call, native, check } = fixture(t);
	await call();
	await call(["--handled", "failure"]);
	await h.round(at(BASE + 1000));
	assert.deepEqual(h.notices(OWNER), []);
	assert.equal(h.wakes(OWNER).length, 0);
	for (const [attempt, conclusion, checkId] of [
		[2, "failure", 1003],
		[3, "cancelled", 1004],
	]) {
		native.run_attempt = attempt;
		native.conclusion = conclusion;
		pull.checkResults = [check({ checkId })];
		pull.checksFinishedAt = at(BASE + attempt * 1000).toISOString();
		await h.round(at(BASE + (attempt + 1) * 1000));
		assert.match(
			h.notices(OWNER)[0].text,
			new RegExp(
				`attempt ${attempt}.*${conclusion}|${conclusion}.*attempt ${attempt}`,
			),
		);
		h.read(OWNER, at(BASE + (attempt + 1) * 1000));
		h.codex.queued.length = 0;
	}
});

test("acknowledgement requires owner, native primary, complete head, run attempt and result", async (t) => {
	const { h, call, pull, native } = fixture(t);
	await call();
	await assert.rejects(
		call(["--handled", "failure"], { session: OTHER }),
		/只有当前负责主会话/,
	);
	await assert.rejects(call(["--handled", "cancelled"]), /不匹配/);
	await assert.rejects(
		call(["--handled", "failure"], {}, "run:123:2"),
		/不匹配/,
	);
	pull.body = "Refs #44";
	await assert.rejects(call(["--handled", "failure"]), /主 Issue 不匹配/);
	pull.body = "Refs #42";
	pull.headSha = "b".repeat(40);
	await assert.rejects(call(["--handled", "failure"]), /完整 head/);
	pull.headSha = HEAD;
	await assert.rejects(
		call(["--handled", "failure"], {
			readClaim: async () => ({ open: true, complete: true, claim: OWNER }),
		}),
		/认领无法核实/,
	);
	await h.round(at(BASE + 1000));
	assert.match(h.notices(OWNER)[0].text, /failure/);
	assert.equal(h.wakes(OWNER).length, 1);
	assert.equal(native.run_attempt, 1);
});

test("remote handback invalidates older processing even when the same session returns", async (t) => {
	const { h, world, call } = fixture(t);
	await call();
	await call(["--handled", "failure"]);
	await h.round(at(BASE + 1000));
	assert.deepEqual(h.notices(OWNER), []);
	world.issues[42] = issue(OWNER, OTHER, OWNER);
	await h.round(at(BASE + 2000));
	assert.equal(h.notices(OWNER).length, 1);
	assert.match(h.notices(OWNER)[0].text, /failure/);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("a processed comment request matches only its verified binding", async (t) => {
	const { h, call, native, pull, world, get } = fixture(t);
	const comment = {
		id: 777,
		issue_url: `${API}/issues/43`,
		body: "/review",
		author_association: "MEMBER",
		user: { type: "User" },
		created_at: at(BASE).toISOString(),
	};
	Object.assign(native, {
		id: 190,
		path: ".github/workflows/pr-agent-review.yml",
		event: "issue_comment",
		head_sha: "b".repeat(40),
		display_title: "PR #43 | pr-agent-review | created | comment:777",
	});
	const read = async (path, flags) => {
		if (path.endsWith("/issues/comments/777")) return comment;
		if (path.includes("/workflows/"))
			return { total_count: 1, workflow_runs: [native] };
		return get(path, flags);
	};
	const on = (flags, selection) => call(flags, { read }, selection, "review");
	await assert.rejects(
		on(["--handled", "failure"], "run:190:1"),
		/评论请求没有匹配/,
	);
	await on([], "comment:777");
	assert.equal(
		(await on(["--handled", "failure"], "comment:777")).request,
		777,
	);
	await assert.rejects(
		on(["--handled", "failure"], "comment:778"),
		/尚无已绑定/,
	);
	pull.requiredChecks = "pending";
	world.pulls = [pull];
	await h.round(at(BASE + 1000));
	assert.deepEqual(h.notices(OWNER), []);
	assert.equal(h.wakes(OWNER).length, 0);
});

test("ordinary check handling can precede registration of the dedicated wait", async (t) => {
	const { h, call } = fixture(t);
	await call(["--handled", "failure"]);
	await h.round(at(BASE + 1000));
	assert.deepEqual(h.notices(OWNER), []);
	await call();
	await h.round(at(BASE + 2000));
	assert.deepEqual(h.notices(OWNER), []);
	assert.equal(h.wakes(OWNER).length, 0);
});

test("late run read and replay cannot enqueue a result acknowledged while it was reading", async (t) => {
	const { h, call, native, world } = fixture(t);
	const { patrolPrWaits } = await import("../scripts/dev-agents/pr-wait.mjs");
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const proof = issueClaims(new Map([[42, world.issues[42]]])).get(42);
	let entered;
	const started = new Promise((resolve) => {
		entered = resolve;
	});
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	native.status = "queued";
	native.conclusion = null;
	await call();
	native.status = "completed";
	native.conclusion = "failure";
	const poll = () =>
		patrolPrWaits({
			dir: h.dir,
			now: at(BASE + 1_200_100),
			pulls: world.pulls,
			verifiedOwners: {
				42: { ...owner(42, { dir: h.dir }), claimPeriod: proof.claimPeriod },
			},
			read: async () => {
				entered();
				await gate;
				return native;
			},
		});
	const delayed = poll();
	await started;
	await call(["--handled", "failure"]);
	native.run_attempt = 2;
	release();
	assert.deepEqual(await delayed, []);
	assert.deepEqual(await poll(), []);
	assert.deepEqual(h.notices(OWNER), []);
});

test("a check without exact job evidence and an independent cancellation are preserved", async (t) => {
	const { h, call, pull, check } = fixture(t);
	await call();
	await call(["--handled", "failure"]);
	pull.checkResults.push(
		check({ name: "other failure", checkId: 1009 }),
		check({
			name: "other cancellation",
			checkId: 1010,
			conclusion: "CANCELLED",
		}),
	);
	await h.round(at(BASE + 1000));
	const [notice] = h.notices(OWNER);
	assert.doesNotMatch(notice.text, /PR Gate/);
	assert.match(notice.text, /other failure/);
	assert.match(notice.text, /other cancellation/);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("handling a CI success does not consume the independent review action or another PR", async (t) => {
	const { h, call, native, pull, check, world } = fixture(t);
	native.conclusion = "success";
	pull.checkResults = [check()];
	pull.requiredChecks = "passed";
	pull.headReviewed = false;
	await call();
	await call(["--handled", "success"]);
	world.issues[44] = issue(OWNER);
	h.stateAt(at(BASE), "own", "44", "--session", OWNER);
	world.pulls.push(
		agentPull(45, 44, {
			...pull,
			number: 45,
			body: "Refs #44",
			headReviewed: true,
		}),
	);
	await h.round(at(BASE + 1000));
	const notices = h.notices(OWNER);
	assert.equal(notices.length, 2);
	assert.match(
		notices.find((notice) => notice.key === "pr-43").text,
		/独立评审/,
	);
	assert.match(
		notices.find((notice) => notice.key === "pr-45").text,
		/PR Gate/,
	);
	assert.equal(h.wakes(OWNER).length, 1);
});

for (const register of [true, false]) {
	test(`handled run attempt ${register ? "already registered" : "registered late"} retires the old wait without swallowing a new attempt`, async (t) => {
		const { h, call, native, world, get } = fixture(t);
		const { patrolPrWaits } = await import("../scripts/dev-agents/pr-wait.mjs");
		const { owner } = await import("../scripts/dev-agents/state.mjs");
		native.run_attempt = 2;
		if (register) {
			native.status = "queued";
			native.conclusion = null;
			assert.equal((await call()).state, "pending");
		}
		native.status = "completed";
		native.conclusion = "failure";
		await call(["--handled", "failure"]);
		native.run_attempt = 3;
		let reads = 0;
		const read = async (...args) => {
			reads++;
			return get(...args);
		};
		const previous = await call([], { read }, "run:123:2");
		assert.equal(previous.state, "completed");
		assert.equal(previous.attempt, 2);
		assert.equal(reads, 0);
		const next = await call([], { read }, "run:123:3");
		assert.equal(next.attempt, 3);
		assert.equal(next.conclusion, "failure");
		assert.equal(reads, 1);
		const claim = issueClaims(new Map([[42, world.issues[42]]])).get(42);
		const notices = await patrolPrWaits({
			dir: h.dir,
			now: at(BASE + 1_200_200),
			pulls: world.pulls,
			verifiedOwners: {
				42: { ...owner(42, { dir: h.dir }), claimPeriod: claim.claimPeriod },
			},
			read,
		});
		assert.equal(reads, 1);
		assert.equal(notices.length, 1);
		assert.match(notices[0].text, /attempt 3.*failure/);
		assert.doesNotMatch(notices[0].text, /attempt-changed/);
	});
}

test("the actual main-session CLI verifies native claim and result with an isolated gh", (t) => {
	const { h, native } = fixture(t);
	const home = join(h.dir, "home");
	mkdirSync(home);
	const calls = join(h.dir, "native-reads");
	writeFileSync(calls, "");
	writeFileSync(
		join(h.dir, "bin", "gh"),
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const path = args.find((arg) => arg.startsWith("repos/AgoraIO-Extensions/agent-infra/")) || "";
const reply = (value) => console.log(JSON.stringify(value));
if (process.env.SYNTHETIC_GH_AUTH_FAILURE) {
  console.error("HTTP 401: Bad credentials"); process.exitCode = 1;
} else if (args[1] === "graphql") {
  reply({ data: { repository: { i42: { __typename: "Issue", number: 42, state: "OPEN", body: ${JSON.stringify(issue(OWNER).issue.body)}, createdAt: "2026-11-01T00:00:00Z", author: { __typename: "User", databaseId: 7 }, comments: { totalCount: 0, nodes: [] } } } } });
} else if (path.includes("/issues/42/comments")) reply([[]]);
else if (path.endsWith("/actions/runs/123")) reply(${JSON.stringify(native)});
else if (path.includes("/attempts/1/jobs")) reply({ total_count: 1, jobs: [{ check_run_url: ${JSON.stringify(`${API}/check-runs/1001`)}, run_id: 123, run_attempt: 1, status: "completed", conclusion: "failure", name: "PR Gate" }] });
else if (path.endsWith("/pulls/43")) reply({ number: 43, state: "open", body: "Refs #42", head: { sha: ${JSON.stringify(HEAD)} } });
else { console.error("unexpected synthetic read"); process.exitCode = 1; }
`,
		{ mode: 0o700 },
	);
	const args = [
		"scripts/dev-agents/pr-wait.mjs",
		"42",
		"43",
		HEAD,
		"ci",
		"run:123:1",
	];
	const invoke = (flags, extra = {}) =>
		execFileSync(process.execPath, [...args, ...flags], {
			env: { ...h.env, HOME: home, CODEX_THREAD_ID: OWNER, ...extra },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	assert.throws(
		() => invoke(["--handled", "failure"], { CODEX_THREAD_ID: OTHER }),
		/只有当前负责主会话/,
	);
	assert.equal(readFileSync(calls, "utf8"), "");
	const receipt = JSON.parse(invoke(["--handled", "failure"]));
	assert.equal(receipt.state, "handled");
	assert.equal(receipt.runId, 123);
	assert.equal(receipt.attempt, 1);
	assert.equal(receipt.jobs, 1);
	const after = readFileSync(calls, "utf8");
	assert.match(after, /graphql/);
	assert.equal(JSON.parse(invoke([])).state, "completed");
	assert.equal(readFileSync(calls, "utf8"), after);
	assert.throws(
		() => invoke(["--handled", "failure"], { SYNTHETIC_GH_AUTH_FAILURE: "1" }),
		/GitHub 读取已停止：auth/,
	);
});

test("handling a bound comment retires its pending attempt and preserves a separately registered rerun", async (t) => {
	const { h, call, native, world, get } = fixture(t);
	const comment = {
		id: 777,
		issue_url: `${API}/issues/43`,
		body: "/review",
		author_association: "MEMBER",
		user: { type: "User" },
		created_at: at(BASE).toISOString(),
	};
	Object.assign(native, {
		id: 190,
		path: ".github/workflows/pr-agent-review.yml",
		event: "issue_comment",
		head_sha: "b".repeat(40),
		display_title: "PR #43 | pr-agent-review | created | comment:777",
		status: "queued",
		conclusion: null,
	});
	let reads = 0;
	const read = async (path, flags) => {
		reads++;
		if (path.endsWith("/issues/comments/777")) return comment;
		if (path.includes("/workflows/"))
			return { total_count: 1, workflow_runs: [native] };
		return get(path, flags);
	};
	const on = (flags, selection) => call(flags, { read }, selection, "review");
	assert.equal((await on([], "comment:777")).state, "pending");
	native.status = "completed";
	native.conclusion = "failure";
	await on(["--handled", "failure"], "comment:777");
	const after = reads;
	native.run_attempt = 2;
	assert.equal((await on([], "comment:777")).attempt, 1);
	assert.equal((await on([], "run:190:1")).state, "completed");
	assert.equal(reads, after);
	assert.equal((await on([], "run:190:2")).attempt, 2);
	const claim = issueClaims(new Map([[42, world.issues[42]]])).get(42);
	const { patrolPrWaits } = await import("../scripts/dev-agents/pr-wait.mjs");
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const notices = await patrolPrWaits({
		dir: h.dir,
		now: at(BASE + 1_200_100),
		pulls: world.pulls,
		verifiedOwners: {
			42: { ...owner(42, { dir: h.dir }), claimPeriod: claim.claimPeriod },
		},
		read,
	});
	assert.equal(reads, after + 1);
	assert.equal(notices.length, 1);
	assert.match(notices[0].text, /attempt 2.*failure/);
});

test("a distinct terminal correction read in flight for the same attempt stays actionable", async (t) => {
	const { h, call, native, world } = fixture(t);
	const { patrolPrWaits } = await import("../scripts/dev-agents/pr-wait.mjs");
	const { owner } = await import("../scripts/dev-agents/state.mjs");
	const claim = issueClaims(new Map([[42, world.issues[42]]])).get(42);
	let entered;
	const started = new Promise((resolve) => {
		entered = resolve;
	});
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	native.status = "queued";
	native.conclusion = null;
	await call();
	native.status = "completed";
	native.conclusion = "failure";
	const delayed = patrolPrWaits({
		dir: h.dir,
		now: at(BASE + 1_200_100),
		pulls: world.pulls,
		verifiedOwners: {
			42: { ...owner(42, { dir: h.dir }), claimPeriod: claim.claimPeriod },
		},
		read: async () => {
			entered();
			await gate;
			return native;
		},
	});
	await started;
	await call(["--handled", "failure"]);
	native.conclusion = "success";
	release();
	const [notice] = await delayed;
	assert.match(notice.text, /attempt 1.*success/);
	assert.equal(h.notices(OWNER).length, 1);
	assert.equal((await call()).conclusion, "success");
});

test("a retired run still invalidates its old head once", async (t) => {
	const { h, call, pull } = fixture(t);
	await call();
	await call(["--handled", "failure"]);
	pull.requiredChecks = "pending";
	pull.headSha = "d".repeat(40);
	await h.round(at(BASE + 1000));
	assert.equal(h.notices(OWNER).length, 1);
	assert.match(h.notices(OWNER)[0].text, /head-changed/);
	assert.equal(h.wakes(OWNER).length, 1);
	await h.round(at(BASE + 2000));
	assert.equal(h.notices(OWNER).length, 1);
	assert.equal(h.wakes(OWNER).length, 1);
});

for (const workflow of ["gate", "review"]) {
	test(`mutable PR association cannot confirm a ${workflow} run for a different head`, async (t) => {
		const { call, native } = fixture(t);
		Object.assign(native, {
			path:
				workflow === "gate"
					? ".github/workflows/pr-gates.yml"
					: ".github/workflows/pr-agent-review.yml",
			event: "pull_request_target",
			head_sha: "b".repeat(40),
			display_title:
				workflow === "gate"
					? "PR #43 | pr-gates | opened"
					: "PR #43 | pr-agent-review | opened",
			pull_requests: [{ number: 43, head: { sha: HEAD } }],
		});
		await assert.rejects(
			call(["--handled", "failure"], {}, "run:123:1", workflow),
			/提交证据/,
		);
		native.head_sha = HEAD;
		assert.equal(
			(await call(["--handled", "failure"], {}, "run:123:1", workflow)).head,
			HEAD,
		);
	});
}

test("run-first comment binding and comment reruns can confirm either explicit attempt without losing the other receipt", async (t) => {
	const { h, call, native, get, pull } = fixture(t);
	const comment = {
		id: 777,
		issue_url: `${API}/issues/43`,
		body: "/review",
		author_association: "MEMBER",
		user: { type: "User" },
		created_at: at(BASE).toISOString(),
	};
	Object.assign(native, {
		id: 190,
		path: ".github/workflows/pr-agent-review.yml",
		event: "issue_comment",
		head_sha: "b".repeat(40),
		display_title: "PR #43 | pr-agent-review | created | comment:777",
	});
	const read = async (path, flags) => {
		if (path.endsWith("/issues/comments/777")) return comment;
		if (path.includes("/workflows/"))
			return { total_count: 1, workflow_runs: [native] };
		return get(path, flags);
	};
	const on = (flags, selection) => call(flags, { read }, selection, "review");
	await on([], "run:190:1");
	await on([], "comment:777");
	assert.equal((await on(["--handled", "failure"], "run:190:1")).attempt, 1);
	native.run_attempt = 2;
	await on([], "run:190:2");
	await assert.rejects(
		on(["--handled", "failure"], "comment:777"),
		/run:ID:attempt/,
	);
	assert.equal((await on(["--handled", "failure"], "run:190:2")).attempt, 2);
	assert.equal((await on([], "run:190:1")).attempt, 1);
	assert.equal((await on([], "run:190:2")).attempt, 2);
	pull.requiredChecks = "pending";
	await h.round(at(BASE + 1000));
	assert.deepEqual(h.notices(OWNER), []);
	assert.equal(h.wakes(OWNER).length, 0);
});

test("consecutive uncollected required-check attempts survive independent confirmation", async (t) => {
	const { h, call, native, pull, check } = fixture(t);
	await h.round(at(BASE + 1000));
	assert.match(h.notices(OWNER)[0].text, /failure.*attempt 1/);
	pull.requiredChecks = "pending";
	await h.round(at(BASE + 1200));
	assert.match(h.notices(OWNER)[0].text, /failure.*attempt 1/);
	pull.requiredChecks = "failed";
	native.run_attempt = 2;
	native.conclusion = "cancelled";
	pull.checkResults = [check({ checkId: 1002 })];
	pull.checksFinishedAt = at(BASE + 1500).toISOString();
	await h.round(at(BASE + 2000));
	const text = h
		.notices(OWNER)
		.map((notice) => notice.text)
		.join("\n");
	assert.match(text, /failure.*attempt 1/);
	assert.match(text, /cancelled.*attempt 2/);
	await call(["--handled", "cancelled"]);
	const remaining = h
		.notices(OWNER)
		.map((notice) => notice.text)
		.join("\n");
	assert.match(remaining, /failure.*attempt 1/);
	assert.doesNotMatch(remaining, /cancelled.*attempt 2/);
});

for (const scenario of ["old-other", "new-independent", "old-same-pr"]) {
	test(`confirmation after publication wakes only a remaining trigger from this round (${scenario})`, async (t) => {
		const { h, native, world, pull, check } = fixture(t);
		addNotice(
			OWNER,
			{
				key: "notify|other|#42|old",
				state: "notify",
				text: "unrelated old unread",
				issues: [42],
			},
			{ dir: h.dir, now: at(BASE) },
		);
		if (scenario === "new-independent")
			pull.checkResults.push(
				check({
					name: "independent new failure",
					runId: 124,
					workflowId: 999,
					checkId: 1002,
				}),
			);
		if (scenario === "old-same-pr") {
			await h.round(at(BASE + 500));
			assert.equal(h.wakes(OWNER).length, 1);
			h.codex.queued.length = 0;
			native.run_attempt = 2;
			native.conclusion = "cancelled";
			pull.checkResults = [check({ checkId: 1003 })];
		}
		const confirmed = confirmBeforeWake(h, native, pull, world);
		await h.round(at(BASE + 1000));
		assert.ok(confirmed());
		const text = h
			.notices(OWNER)
			.map((notice) => notice.text)
			.join("\n");
		assert.match(text, /unrelated old unread/);
		if (scenario === "old-same-pr") {
			assert.match(text, /failure.*attempt 1/);
			assert.doesNotMatch(text, /cancelled.*attempt 2/);
		} else assert.doesNotMatch(text, /PR Gate/);
		if (scenario === "new-independent")
			assert.match(text, /independent new failure/);
		assert.equal(h.wakes(OWNER).length, scenario === "new-independent" ? 1 : 0);
	});
}

function confirmBeforeWake(h, native, pull, world) {
	const proof = issueClaims(new Map([[42, world.issues[42]]])).get(42);
	const job = {
		check_run_url: `${API}/check-runs/${pull.checkResults[0].checkId}`,
		run_id: native.id,
		run_attempt: native.run_attempt,
		status: "completed",
		conclusion: native.conclusion,
		name: "PR Gate",
	};
	const script = `import { main } from "./scripts/dev-agents/pr-wait.mjs";\nawait main([42,43,${JSON.stringify(HEAD)},"ci",${JSON.stringify(`run:${native.id}:${native.run_attempt}`)},"--handled",${JSON.stringify(native.conclusion)}], {dir: ${JSON.stringify(h.dir)}, session: ${JSON.stringify(OWNER)},\nreadClaim: async()=>(${JSON.stringify(proof)}), read: async(path)=> {\nif(path.endsWith("/actions/runs/123")) return ${JSON.stringify(native)};\nif(path.includes("/attempts/${native.run_attempt}/jobs")) return {total_count:1,jobs:[${JSON.stringify(job)}]};\nif(path.endsWith("/pulls/43")) return {number:43,state:"open",body:"Refs #42",head:{sha:${JSON.stringify(HEAD)}}};\nthrow Error("unexpected read");}});`;
	let confirmed = false;
	h.codex.inTurn = () => {
		if (
			!confirmed &&
			h
				.notices(OWNER)
				.some((notice) => notice.text.includes(`attempt ${native.run_attempt}`))
		) {
			confirmed = true;
			execFileSync(process.execPath, ["--input-type=module", "-e", script], {
				env: h.env,
				encoding: "utf8",
			});
		}
		return false;
	};
	return () => confirmed;
}

for (const blocker of [false, true]) {
	test(`handled check replay does not resend an already-read branch conflict ${blocker ? "with" : "without"} a PR blocker`, async (t) => {
		const { h, world, pull, native, call, check } = fixture(t);
		pull.mergeable = "CONFLICTING";
		pull.mergeStateStatus = "DIRTY";
		const details = () => {
			const detail = openPull(43, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			});
			detail.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes =
				[
					{
						__typename: "CheckRun",
						id: `check-${native.run_attempt}`,
						databaseId: pull.checkResults[0].checkId,
						name: "PR Gate",
						status: "COMPLETED",
						conclusion: native.conclusion.toUpperCase(),
						completedAt: pull.checksFinishedAt,
						checkSuite: {
							workflowRun: {
								databaseId: native.id,
								runAttempt: native.run_attempt,
								workflow: {
									id: "W",
									databaseId: native.workflow_id,
									name: "CI",
								},
							},
						},
					},
				];
			return detail;
		};
		if (blocker) {
			h.stateAt(
				at(BASE),
				"blocker",
				"open",
				"pr-43",
				"--agent",
				"main",
				"--issue",
				"42",
			);
			world.prs = { 43: details() };
		}
		await h.round(at(BASE + 1000));
		assert.match(h.notices(OWNER)[0].text, /冲突/);
		await call(["--handled", "failure"]);
		const [conflict] = h.read(OWNER, at(BASE + 2000));
		assert.match(conflict.text, /冲突/);
		assert.doesNotMatch(conflict.text, /PR Gate/);
		h.codex.queued.length = 0;
		for (const minutes of [10, 26, 29]) {
			await h.round(at(BASE + minutes * 60_000));
			assert.deepEqual(h.notices(OWNER), []);
			assert.equal(h.wakes(OWNER).length, 0);
		}
		native.run_attempt = 2;
		native.conclusion = "cancelled";
		pull.checkResults = [check({ checkId: 1002 })];
		pull.checksFinishedAt = at(BASE + 30 * 60_000).toISOString();
		if (blocker) world.prs[43] = details();
		await h.round(at(BASE + 31 * 60_000));
		assert.match(h.notices(OWNER)[0].text, /cancelled.*attempt 2/);
		assert.equal(h.wakes(OWNER).length, 1);
	});
}

for (const jobs of [undefined, { invalid: true }]) {
	test(`a receipt with ${jobs ? "non-array" : "missing"} jobs retains the ordinary check without errors`, async (t) => {
		const { h, call } = fixture(t);
		await call(["--handled", "failure"]);
		const path = join(h.dir, "pr-waits.json");
		const state = JSON.parse(readFileSync(path, "utf8"));
		Object.values(state.handled)[0].jobs = jobs;
		writeFileSync(path, JSON.stringify(state));
		const report = await h.round(at(BASE + 1000));
		assert.deepEqual(report.delivery.errors, []);
		assert.match(h.notices(OWNER)[0].text, /PR Gate/);
		assert.equal(h.wakes(OWNER).length, 1);
	});
}

test("comment acknowledgement cannot silently choose a higher known attempt", async (t) => {
	const { h, call, native, get, pull } = fixture(t);
	const comment = {
		id: 777,
		issue_url: `${API}/issues/43`,
		body: "/review",
		author_association: "MEMBER",
		user: { type: "User" },
		created_at: at(BASE).toISOString(),
	};
	Object.assign(native, {
		id: 190,
		path: ".github/workflows/pr-agent-review.yml",
		event: "issue_comment",
		head_sha: "b".repeat(40),
		display_title: "PR #43 | pr-agent-review | created | comment:777",
	});
	const first = { ...native };
	const read = async (path, flags) => {
		if (path.endsWith("/issues/comments/777")) return comment;
		if (path.includes("/workflows/"))
			return { total_count: 1, workflow_runs: [native] };
		if (path.endsWith("/actions/runs/190/attempts/1")) return first;
		return get(path, flags);
	};
	const on = (flags, selection) => call(flags, { read }, selection, "review");
	await on([], "comment:777");
	native.run_attempt = 2;
	await on([], "run:190:2");
	assert.equal((await on([], "comment:777")).attempt, 1);
	await assert.rejects(
		on(["--handled", "failure"], "comment:777"),
		/run:ID:attempt/,
	);
	pull.requiredChecks = "pending";
	await h.round(at(BASE + 1000));
	assert.equal(h.notices(OWNER).length, 2);
	assert.equal((await on(["--handled", "failure"], "run:190:1")).attempt, 1);
	const [remaining] = h.notices(OWNER);
	assert.match(remaining.text, /attempt 2/);
	assert.equal((await on(["--handled", "failure"], "run:190:2")).attempt, 2);
	assert.deepEqual(h.notices(OWNER), []);
});

test("a still-due event reminder wakes once even when this round's PR trigger is confirmed", async (t) => {
	const { h, native, world, pull } = fixture(t);
	world.pulls = [];
	openBlocker("synthetic-event", {
		agent: "main",
		issue: 42,
		wait: "event",
		conclusion: "等待样本",
		checkAt: at(BASE).toISOString(),
		dir: h.dir,
		now: at(BASE),
	});
	await h.round(at(BASE + 1000));
	const { message } = h.codex.queued.shift();
	assert.ok(
		consumeWake(OWNER, message, { dir: h.dir, now: at(BASE + 6 * 60_000) }),
	);
	assert.equal(h.read(OWNER, at(BASE + 6 * 60_000)).length, 1);
	world.pulls = [pull];
	const confirmed = confirmBeforeWake(h, native, pull, world);
	await h.round(at(BASE + 36 * 60_000));
	assert.ok(confirmed());
	assert.equal(h.notices(OWNER).length, 1);
	assert.equal(h.notices(OWNER)[0].state, "event-reminder");
	assert.equal(h.wakes(OWNER).length, 1);
});

for (const state of [`checks:${HEAD}:failed`, "check-failed"]) {
	for (const pending of [false, true]) {
		test(`legacy ${state.startsWith("checks:") ? "checks" : "diagnosis"} unread survives native confirmation ${pending ? "through" : "without"} a pending round`, async (t) => {
			const { h, call, native, pull, check } = fixture(t);
			const legacyText = "pre-upgrade unread CI failure";
			addNotice(
				OWNER,
				{ key: "pr-43", state, text: legacyText, issues: [42] },
				{ dir: h.dir, now: at(BASE) },
			);
			const [legacy] = h.notices(OWNER);
			if (pending) {
				pull.requiredChecks = "pending";
				await h.round(at(BASE + 500));
				assert.deepEqual(h.notices(OWNER), [legacy]);
				assert.equal(h.wakes(OWNER).length, 0);
			}
			native.run_attempt = 2;
			native.conclusion = "cancelled";
			pull.requiredChecks = "failed";
			pull.checkResults = [check({ checkId: 1002 })];
			await h.round(at(BASE + 1000));
			assert.equal(h.notices(OWNER).length, 2);
			const retained = h
				.notices(OWNER)
				.find((notice) => notice.text === legacyText);
			assert.equal(retained.revision, legacy.revision);
			assert.equal(retained.state, legacy.state);
			assert.equal(retained.at, legacy.at);
			assert.deepEqual(retained.issues, legacy.issues);
			assert.equal(h.wakes(OWNER).length, 1);
			await call(["--handled", "cancelled"]);
			assert.deepEqual(
				h.notices(OWNER).map(({ text }) => text),
				[legacyText],
			);
			h.codex.queued.length = 0;
			await h.round(at(BASE + 2000));
			assert.deepEqual(
				h.notices(OWNER).map(({ text }) => text),
				[legacyText],
			);
			assert.equal(h.wakes(OWNER).length, 0);
		});
	}
}

test("legacy retention leaves unrelated finding withdrawal and PR closure intact", async (t) => {
	const { h, world, pull } = fixture(t);
	world.issues[44] = issue(OWNER);
	h.stateAt(at(BASE), "own", "44", "--session", OWNER);
	world.pulls.push(agentPull(45, 44));
	for (const [key, state, issue] of [
		["pr-43", "check-failed", 42],
		["pr-45", "base", 44],
	]) {
		addNotice(
			OWNER,
			{ key, state, text: "synthetic old finding", issues: [issue] },
			{ dir: h.dir, now: at(BASE) },
		);
	}
	pull.requiredChecks = "pending";
	await h.round(at(BASE + 1000));
	assert.deepEqual(
		h.notices(OWNER).map((notice) => notice.key),
		["pr-43"],
	);
	assert.equal(h.wakes(OWNER).length, 0);
	world.pulls = [];
	await h.round(at(BASE + 2000));
	assert.deepEqual(h.notices(OWNER), []);
	assert.equal(h.wakes(OWNER).length, 0);
});
