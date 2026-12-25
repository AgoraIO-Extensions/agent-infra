import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { previewBrowserBinding } from "../deploy/release/standard-browser.mjs";
import { evaluate } from "../scripts/dev-agents/guard.mjs";
import { handle } from "../scripts/dev-agents/hook.mjs";
import {
	dispatchFingerprint,
	issuerFingerprint,
	localSources,
	p3Deployment,
	sourceCheckPassed,
} from "../scripts/dev-agents/p3-caller.mjs";
import { p3Request } from "../scripts/dev-agents/p3-release.mjs";
import { approvedBytes, p3Release } from "./support/p3-preview-release.mjs";

const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
const permit = ".github/p3-release-6045.json";
const source = "510c6e9f731700ef4689ea7ead376f42ce6974b6";
const steps = ["check-input-source", "prepare-namespace", "deploy"];
const digest =
	"8048d618e5798748d080f29590a66e26e7199ca6a756f00622d5e5a775956110";
const creator = "11111111-1111-4111-8111-111111111111";
const chat = "22222222-2222-4222-8222-222222222222";
const thread = "33333333-3333-4333-8333-333333333333";
const terminal = "structworker_44444444-4444-4444-8444-444444444444";
const turn = "55555555-5555-4555-8555-555555555555";
const workspace = `repo::${realpathSync(process.cwd())}`;
const dispatch = {
	creator_orca_session_id: creator,
	run_id: "run_123abc",
	task_id: "task_abc123",
	id: "ctx_abc123",
	assignee_orca_session_id: chat,
	assignee_handle: terminal,
	dispatched_at: "2026-12-22 23:58:00",
	host_scope: JSON.stringify({ kind: "local", hostId: "local" }),
	status: "dispatched",
	depth: 1,
	creator_dispatch_id: null,
	follow_up_of_dispatch_id: null,
	retry_of_dispatch_id: null,
	completed_at: null,
	capability_revoked_at: null,
	termination_reason: null,
	failure_count: 0,
};
const start = Date.parse("2026-12-22T23:59:00Z");
const merge = "a".repeat(40);
const reviewed = "b".repeat(40);
const blob = "c".repeat(40);
const folder = ".local/state/dev-agents/agent-infra/p3-6045";
const marker = "true # agent-infra p3 6045 binding";

const bytes = approvedBytes();

function command(step, declaration = step === "deploy" ? bytes : null) {
	const field =
		declaration === null
			? ""
			: ` -f 'inputs[browser_declaration]=${declaration}'`;
	return (
		"gh api repos/" +
		repo +
		"/actions/workflows/deploy-preview.yml/dispatches" +
		" --hostname github.com -X POST -H 'X-GitHub-Api-Version: 2026-03-10' -f ref=main -f 'inputs[slot]=p3'" +
		" -f 'inputs[command]=" +
		step +
		"' -f 'inputs[branch]=main' -f 'inputs[source_sha]=" +
		source +
		"'" +
		field +
		" --jq .workflow_run_id > ~/" +
		folder +
		"/" +
		step +
		".run"
	);
}
function payload(text) {
	return {
		hook_event_name: "PreToolUse",
		tool_name: "Bash",
		tool_input: { command: text },
		session_id: thread,
		turn_id: turn,
		tool_use_id: "synthetic-call",
		cwd: process.cwd(),
	};
}
function setup(t, permitMerge = merge) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "p3-guard-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const dir = join(home, folder);
	const records = join(home, "Library/Application Support/orca");
	mkdirSync(records, { recursive: true });
	const db = new DatabaseSync(join(records, "agent-session-domain.db"));
	t.after(() => db.close());
	db.exec(
		"CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT)",
	);
	db.prepare("INSERT INTO agent_session_records VALUES(?,?,?)").run(
		chat,
		thread,
		JSON.stringify({
			provider: "codex",
			location: {
				workspaceId: workspace,
				executionHostId: "local",
				workspaceKind: "git-worktree",
			},
			createdAt: start - 120000,
		}),
	);
	const worker = {
		host: "local",
		terminalState: "active",
		terminal,
		workspace,
		liveness: "live",
		state: "ready",
		outcome: "in_progress",
		taskId: dispatch.task_id,
		dispatchId: dispatch.id,
	};
	const place = {
		kind: "chat",
		state: "working",
		agent: "codex",
		orcaSessionId: chat,
		hostId: "local",
		worktreeId: workspace,
		paneKey: `structured-agent-session-${chat}:pane`,
	};
	const facts = {
		now: start,
		actor: chat,
		callerLive: true,
		places: [place],
		workers: [{ ...worker }],
		dispatch: { ...dispatch },
		current: {
			...worker,
			activity: "working",
			stage: "input_accepted",
			runId: dispatch.run_id,
		},
		tasks: [{ id: dispatch.task_id, status: "dispatched" }],
		branch: { name: "main", protected: true, commit: { sha: permitMerge } },
		history: [{ sha: permitMerge }],
		ci: {
			id: 123,
			run_attempt: 1,
			repository: { full_name: repo },
			head_repository: { full_name: repo },
			path: ".github/workflows/ci.yml",
			head_branch: "main",
			event: "push",
			head_sha: source,
			status: "completed",
			conclusion: "success",
		},
		pr: {
			number: 77,
			state: "closed",
			merged_at: "2026-12-22T23:59:00Z",
			merge_commit_sha: permitMerge,
			base: { ref: "main", repo: { full_name: repo } },
			head: { sha: reviewed, repo: { full_name: repo } },
		},
		check: {
			name: "PR Gate",
			head_sha: reviewed,
			app: { id: 15368 },
			status: "completed",
			conclusion: "success",
		},
		files: [{ filename: permit, sha: blob, status: "added" }],
		runs: [],
		approval: {
			purpose: "6045-p3-in-place-release",
			repository: repo,
			workflow,
			ref: "refs/heads/main",
			slot: "p3",
			sourceSha: source,
			steps: [...steps],
			maxHours: 24,
			bindingSha256: dispatchFingerprint(dispatch, thread, workspace),
			browserDeclarationSha256: digest,
		},
	};
	const reads = [];
	const sources = {
		home,
		now: () => facts.now,
		orca(...args) {
			reads.push(args[0]);
			if (args[0] === "status")
				return {
					caller: {
						live: facts.callerLive,
						orcaSessionId: `orca_session_id:${facts.actor}`,
					},
				};
			if (
				args[0] === "agent" &&
				args[1] === "show" &&
				args[2] === `orca_session_id:${chat}`
			)
				return { kind: "chat", orcaSessionId: chat, places: facts.places };
			if (args[0] !== "orchestration") throw Error();
			if (args[1] === "worker-list")
				return { workers: facts.workers, nextCursor: facts.more };
			if (args[1] === "dispatch-show" && args[3] === facts.dispatch.task_id)
				return { dispatch: facts.dispatch };
			if (args[1] === "task-list" && args[3] === facts.dispatch.run_id)
				return { tasks: facts.tasks };
			if (args[1] === "worker-show" && args[3] === facts.dispatch.id)
				return facts.current;
			throw Error();
		},
		github(route) {
			reads.push(route);
			if (route === "user") return { id: 9 };
			assert(route.startsWith(`repos/${repo}/`));
			const path = route.slice(repo.length + 7);
			const head = facts.branch.commit.sha;
			if (path === "branches/main") return facts.branch;
			if (
				path ===
				`actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${source}&per_page=2`
			)
				return { total_count: 1, workflow_runs: [facts.ci] };
			if (path === `commits?sha=${head}&path=${permit}&per_page=2`)
				return facts.history;
			if (path === `commits/${permitMerge}/pulls?per_page=2`) return [facts.pr];
			if (
				path ===
				`commits/${reviewed}/check-runs?check_name=PR%20Gate&filter=latest`
			)
				return { total_count: 1, check_runs: [facts.check] };
			if (path === "pulls/77/files?per_page=2") return facts.files;
			if (path === `contents/${permit}?ref=${head}`)
				return {
					path: permit,
					type: "file",
					sha: blob,
					encoding: "base64",
					content: Buffer.from(
						`${JSON.stringify(facts.approval, null, 2)}\n`,
					).toString("base64"),
				};
			if (path.startsWith("actions/workflows/deploy-preview.yml/runs?"))
				return { total_count: facts.runs.length, workflow_runs: facts.runs };
			if (path.startsWith("actions/runs/"))
				return facts.runs.find((r) => path === `actions/runs/${r.id}`);
			throw Error();
		},
	};
	const options = {
		dir: join(home, "test-state"),
		queued: [],
		p3Sources: sources,
	};
	const call = (text, extra = {}) =>
		handle({ ...payload(text), ...extra }, options);
	function complete(step) {
		const id = 100 + facts.runs.length;
		writeFileSync(join(dir, `${step}.run`), `${String(id)}\n`);
		const created_at = new Date(facts.now + 1000).toISOString();
		facts.now += 90_000;
		facts.runs.push({
			id,
			head_sha: facts.branch.commit.sha,
			head_branch: "main",
			path: workflow,
			event: "workflow_dispatch",
			display_title: `deploy-preview | p3 | ${step}`,
			run_attempt: 1,
			actor: { id: 9 },
			status: "completed",
			conclusion: "success",
			repository: { full_name: repo },
			head_repository: { full_name: repo },
			created_at,
			updated_at: new Date(facts.now).toISOString(),
		});
	}
	return { dir, db, reads, call, complete, facts, sources };
}

function denied(result) {
	assert.equal(result?.hookSpecificOutput?.permissionDecision, "deny");
	assert.match(result.hookSpecificOutput.permissionDecisionReason, /releaser/);
}

test("the independent issuer and root callback reproduce the same ordered identity", async (t) => {
	const expected =
		"0f305ed0ca5f98480fd3738cbf9c1907ae58402ddae4d42e80cbfe2a1a580f18";
	assert.equal(
		dispatchFingerprint(dispatch, thread, "repo::/synthetic"),
		expected,
	);
	assert.notEqual(
		dispatchFingerprint(dispatch, chat, "repo::/synthetic"),
		expected,
	);
	const f = setup(t);
	const hint = await f.call(marker);
	assert.equal(
		hint.hookSpecificOutput.additionalContext,
		`p3 binding ${f.facts.approval.bindingSha256}`,
	);
	assert.equal(hint.hookSpecificOutput.permissionDecision, undefined);
	assert(!f.reads.some((route) => route.startsWith("repos/")));
	assert(!existsSync(f.dir));
	assert.throws(() => issuerFingerprint(f.sources));
	f.facts.actor = creator;
	assert.equal(issuerFingerprint(f.sources), f.facts.approval.bindingSha256);
	f.facts.actor = chat;
	assert.equal(
		(await f.call(marker, { session_id: chat })).hookSpecificOutput
			.additionalContext,
		"p3 binding unverified",
	);
	assert.equal(await f.call(`${marker} extra`), null);
	assert.equal(await f.call(marker, { agent_type: "reviewer" }), null);
	assert.equal(
		await f.call(marker, { cwd: join(process.cwd(), "tests") }),
		null,
	);
	f.db
		.prepare("UPDATE agent_session_records SET adopted_native_id=?")
		.run(chat);
	denied(await f.call(command(steps[0])));
	assert.equal(
		(await f.call(marker)).hookSpecificOutput.additionalContext,
		"p3 binding unverified",
	);
	f.facts.actor = creator;
	assert.throws(() => issuerFingerprint(f.sources));
	f.db
		.prepare("UPDATE agent_session_records SET adopted_native_id=?")
		.run(thread);
	f.db
		.prepare(
			"INSERT INTO agent_session_records SELECT ?,adopted_native_id,record_json FROM agent_session_records",
		)
		.run(turn);
	assert.throws(() => issuerFingerprint(f.sources));
	f.facts.actor = chat;
	denied(await f.call(command(steps[0])));
});

test("one reviewed dispatch admits exactly three steps across midnight, with fresh native receipts", async (t) => {
	const f = setup(t);
	for (const step of steps) {
		assert.equal(await f.call(command(step)), null);
		denied(await f.call(command(step)));
		f.complete(step);
		f.facts.branch.commit.sha = createHash("sha1").update(step).digest("hex");
	}
	for (const step of steps) denied(await f.call(command(step)));
	assert(f.reads.includes(`repos/${repo}/actions/runs/101`));
});

test("unrelated commands preserve existing decisions without reading authority", async (t) => {
	const f = setup(t);
	for (const text of [
		"git status",
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=status",
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=verify",
	])
		assert.equal(await f.call(text), null);
	for (const role of [
		"implementer",
		"reviewer",
		"verifier",
		"releaser",
		"kiro",
		"",
	])
		denied(await f.call(command(steps[0]), { agent_type: role }));
	for (const extra of [
		{ agent_id: "child" },
		{ parent_tool_use_id: "child" },
		{ tool_target_is_remote: true },
		{ tool_use_id: "" },
		{ turn_id: "" },
	])
		denied(await f.call(command(steps[0]), extra));
	const accept =
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=accept";
	assert.equal(await f.call(accept, { agent_type: "verifier" }), null);
	denied(await f.call(accept, { agent_type: "kiro" }));
	assert.equal(f.reads.length, 0);
});

test("reject any drift from the fixed API request and any use of the legacy role for p3", async (t) => {
	const f = setup(t);
	const text = command(steps[0]);
	for (const changed of [
		text.replace(repo, "other/project"),
		text.replace("github.com", "other.test"),
		text.replace("ref=main", "ref=dev"),
		text.replace("slot]=p3", "slot]=p1"),
		text.replace("branch]=main", "branch]=dev"),
		text.replace(source, reviewed),
		text.replace("slot]=p3'", "slot]=p3' -f 'inputs[slot]=p5'"),
		text.replace("slot]=p3'", "slot]=p3' -f 'inputs[command]=status'"),
		text
			.replace(" -X POST", " -XPOST")
			.replace(" -f 'inputs[command]", " -f'inputs[command]"),
		text.replace("gh api ", "gh api --silent "),
		text.replace(" -X POST", " -X POST --input data"),
		text.replace(" --jq", " -f 'inputs[replace]=true' --jq"),
		text.replace(" --jq", " -f 'inputs[recovery_target]=x' --jq"),
		`${text} && true`,
		`cd / && ${text}`,
		`TEST=1 ${text}`,
		`${text} `,
		text.replace(".run", ".other"),
		command("destroy"),
		command("sample-browser-source"),
		command(steps[0], bytes),
		command(steps[1], bytes),
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=deploy",
		"gh workflow run deploy-preview.yml -fslot=p3 -f command=status -Fcommand=deploy",
		"gh -R " +
			repo +
			" workflow run deploy-preview.yml -f slot=p3 -f command=deploy",
	])
		denied(await f.call(changed));
	assert.equal(f.reads.length, 0);
	denied(
		await f.call(
			"gh workflow run deploy-preview.yml -f slot=p3 -f command=deploy",
			{ agent_type: "releaser" },
		),
	);
	assert.equal(
		await f.call(
			"gh workflow run deploy-preview.yml -f slot=p2 -f command=deploy",
			{ agent_type: "releaser" },
		),
		null,
	);
	assert.equal(await evaluate(payload(text), { p3Sources: f.sources }), null);
});

test("incorrect identity, inactive task, ambiguity, follow-up, revoked authority and stale main all deny", async (t) => {
	const invalid = [
		{ actor: creator },
		{ callerLive: false },
		{ more: "another-page" },
		{ workers: [] },
		{ tasks: [] },
		{ history: [] },
		{ history: [{ sha: merge }, { sha: reviewed }] },
		{ approval: null },
		{ now: start - 1 },
		{ now: start + 86_400_000 },
		{ places: [{}, {}] },
		{ tasks: [{ id: dispatch.task_id, status: "completed" }] },
	];
	for (const [name, changes] of Object.entries({
		current: [
			{ stage: "settled" },
			{ liveness: "exited" },
			{ workspace: "other" },
			{ terminal: "other" },
			{ taskId: "other" },
		],
		dispatch: [
			{ creator_orca_session_id: turn },
			{ creator_orca_session_id: null },
			{ assignee_orca_session_id: creator },
			{ run_id: "run_abc" },
			{ capability_revoked_at: "revoked" },
			{ capability_revoked_at: undefined },
			{ completed_at: "ended" },
			{ status: "stopped" },
			{ dispatched_at: "invalid" },
			{ host_scope: "{}" },
			{ follow_up_of_dispatch_id: "ctx_abc" },
			{ retry_of_dispatch_id: "ctx_abc" },
		],
		branch: [{ protected: false }],
		pr: [
			{ state: "open" },
			{ head: { sha: merge, repo: { full_name: repo } } },
			{ merge_commit_sha: reviewed },
			{ merged_at: null },
		],
		check: [{ conclusion: "failure" }, { app: { id: 1 } }],
		ci: [
			{ conclusion: "failure" },
			{ head_sha: merge },
			{ event: "pull_request" },
			{ run_attempt: 0 },
		],
		approval: [
			{ bindingSha256: dispatchFingerprint(dispatch, chat, workspace) },
			{ purpose: "read-only" },
			{ maxHours: 25 },
			{ sourceSha: merge },
			{ steps: steps.toReversed() },
			{ slot: "p4" },
			{ browserDeclarationSha256: "0".repeat(64) },
			{ replace: true },
		],
	})) {
		for (const change of changes) {
			const f = setup(t);
			Object.assign(f.facts[name], change);
			denied(await f.call(command(steps[0])));
			assert(!existsSync(f.dir));
		}
	}
	for (const change of invalid) {
		const f = setup(t);
		Object.assign(f.facts, change);
		denied(await f.call(command(steps[0])));
		assert(!existsSync(f.dir));
	}
});

test("one place, worker, owner and immutable blob are required for both lookups", async (t) => {
	const f = setup(t);
	for (const change of [
		{ agent: "kiro" },
		{ hostId: "remote" },
		{ worktreeId: "elsewhere" },
	]) {
		const original = f.facts.places;
		f.facts.places = [{ ...original[0], ...change }];
		denied(await f.call(command(steps[0])));
		f.facts.actor = creator;
		assert.throws(() => issuerFingerprint(f.sources));
		f.facts.actor = chat;
		f.facts.places = original;
	}
	f.facts.workers.push(f.facts.workers[0]);
	denied(await f.call(command(steps[0])));
	f.facts.workers.pop();
	f.facts.files[0].status = "modified";
	denied(await f.call(command(steps[0])));
	f.facts.files[0].status = "added";
	f.facts.files[0].sha = merge;
	denied(await f.call(command(steps[0])));
});

test("later Task start anchors the window, a resumed session cannot inherit it", async (t) => {
	const f = setup(t);
	f.facts.pr.merged_at = "2026-12-20T00:00:00Z";
	f.facts.now = start - 60_000 + 86400000 - 1;
	assert.equal(await f.call(command(steps[0])), null);
	const g = setup(t);
	g.facts.dispatch.task_id =
		g.facts.current.taskId =
		g.facts.tasks[0].id =
		g.facts.workers[0].taskId =
			"task_aaaa";
	g.facts.dispatch.id =
		g.facts.current.dispatchId =
		g.facts.workers[0].dispatchId =
			"ctx_aaaa";
	denied(await g.call(command(steps[0])));
});

test("a final read detects revocation, a main change, a timeout or expiry during verification", async (t) => {
	for (const change of [
		(x) => {
			x.dispatch.capability_revoked_at = "revoked";
		},
		(x) => {
			x.branch.commit.sha = blob;
		},
		(x) => {
			x.now += 86400000;
		},
		() => {
			throw Error("synthetic failure details");
		},
	]) {
		const f = setup(t);
		const github = f.sources.github;
		f.sources.github = (route) => {
			const value = github(route);
			if (route.includes("/runs?")) change(f.facts);
			return value;
		};
		denied(await f.call(command(steps[0])));
		assert(!existsSync(f.dir));
	}
});

test("concurrent admission, unknown result, native reconciliation and ordered recovery", async (t) => {
	const f = setup(t);
	const first = () => f.call(command(steps[0]));
	const both = await Promise.all([first(), first()]);
	assert.equal(both.filter((value) => !value).length, 1);
	denied(both.find(Boolean));
	const next = () => f.call(command(steps[1]));
	denied(await next());
	denied(await f.call(command(steps[2])));
	f.complete(steps[0]);
	const file = join(f.dir, `${steps[0]}.run`);
	for (const bad of ["", "null\n", "101\n", "100\n101\n"]) {
		writeFileSync(file, bad);
		denied(await next());
	}
	writeFileSync(file, "100\n");
	const [valid] = f.facts.runs;
	for (const extra of [
		{ run_attempt: 2 },
		{ actor: { id: 10 } },
		{ status: "queued" },
		{ conclusion: "failure" },
		{ display_title: "deploy-preview | p3 | deploy" },
		{ head_sha: reviewed },
		{ head_branch: "other" },
	]) {
		f.facts.runs = [{ ...valid, ...extra }];
		denied(await next());
	}
	f.facts.runs = [valid, valid];
	denied(await next());
	f.facts.runs = [valid];
	assert.equal(await next(), null);
	denied(await next());
});

test("a partial reservation or linked run number cannot establish the preceding result", async (t) => {
	const f = setup(t);
	assert.equal(await f.call(command(steps[0])), null);
	f.complete(steps[0]);
	const receipt = join(f.dir, `${steps[0]}.run`);
	const copy = join(f.dir, "copy");
	writeFileSync(copy, "100\n");
	rmSync(receipt);
	symlinkSync(copy, receipt);
	denied(await f.call(command(steps[1])));
	rmSync(receipt);
	writeFileSync(receipt, "100\n");
	writeFileSync(join(f.dir, `${steps[0]}.intent`), "{");
	denied(await f.call(command(steps[1])));
	denied(await f.call(command(steps[0])));
});

test("deploy requires the precise reviewed declaration and original key order", () => {
	assert.equal(Buffer.byteLength(bytes), 457);
	assert.equal(previewBrowserBinding(bytes, "p3"), digest);
	assert.equal(p3Request(command("deploy")).browserDeclarationSha256, digest);
	const { policy, ...rest } = JSON.parse(bytes);
	for (const bad of [
		null,
		"",
		` ${bytes}`,
		`${bytes}\n`,
		JSON.stringify({ policy, ...rest }),
		JSON.stringify({ ...rest, operations: ["files"], policy }),
		JSON.stringify({
			...rest,
			policy: { ...policy, allowedOrigins: ["https://example.test/"] },
		}),
	]) {
		assert.equal(p3Request(command("deploy", bad)), undefined);
	}
});

test("the real Prepare selector requires matching declaration receipts on exactly three browser images", async (t) => {
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.parse("2026-12-23T15:00:00Z"),
	});
	for (const changed of [
		"none",
		"pi",
		"claude",
		"opencode",
		"codex",
		"missing",
	]) {
		const x = p3Release(t);
		const row = x.rows.find((item) => item.name === `agent-runtime-${changed}`);
		if (row) row.browserDeclarationSha256 = "0".repeat(64);
		const previous = x.previousPrepare();
		x.files.get(previous.at(-1).id).value.run = "70";
		if (changed === "missing")
			delete x.files.get(previous[0].id).value.browserDeclarationSha256;
		if (changed !== "none" && changed !== "missing") {
			assert(row, changed);
			assert.equal(
				x.files.get(previous[0].id).value.browserDeclarationSha256,
				digest,
			);
			await assert.rejects(
				x.select(),
				{ message: "MIRROR_PREVIEW_IMAGE_MISMATCH" },
				changed,
			);
			assert.equal(x.dispatches.length, 0, changed);
			assert.equal(existsSync(x.parentFile), false, changed);
			assert.equal(
				existsSync(join(x.env.RUNNER_TEMP, "preview-prepare-51-1.json")),
				false,
				changed,
			);
			assert.deepEqual(
				x.prior.map((run) => [run.id, run.run_attempt]),
				[[70, 1]],
				changed,
			);
			continue;
		}
		await x.select();
		const parent = JSON.parse(readFileSync(x.parentFile));
		assert.equal(parent.browserDeclarationSha256, digest);
		assert.equal(parent.parentRunId, 51);
		assert.equal(parent.parentAttempt, 1);
		assert.equal(parent.prepareRunId, changed === "none" ? 70 : 71, changed);
		assert.equal(x.dispatches.length, changed === "none" ? 0 : 1, changed);
	}
});

const firstHead = "152ccd2b6226143d5b08edeb0ea856c6e2fa439f";
const failedRun = 51348330462;
const recoveredRun = 60000000001;
const recovery = "check-input-source.51348330462-1";
const resume = command(steps[0]).replace(
	"check-input-source.run",
	`${recovery}.run`,
);
const markerLine = `PREVIEW_INPUT_SOURCE_CHECK_OK slot=p3 run=${recoveredRun} attempt=1`;
const cutoff = Date.parse("2026-12-24T13:38:29Z");

function sourceJobs(run) {
	const failed = run.id === failedRun;
	const entries = [
		[158637135151, "namespace_source"],
		[158637138169, "invalid_slot"],
		[158637139228, "prepare"],
		[158637139328, "precheck_browser_site"],
		[158637143597, "candidate"],
		[158637241128, "status"],
		[158637290232, "write / publish_inputs"],
		[158640673927, "write / ensure_images"],
		[158640675181, "write / apply"],
		[158640676313, "write / cleanup_images"],
	];
	const jobs = entries.map(([id, name]) => ({
		id: failed ? id : id + 100000000,
		name,
		run_id: run.id,
		run_attempt: 1,
		head_sha: run.head_sha,
		status: "completed",
		conclusion: "skipped",
		steps: [],
	}));
	jobs[0].conclusion = "success";
	jobs[0].steps = [1, 2, 3, 4, 7, 8, 9].map((number) => ({
		name:
			number === 4
				? "Verify the namespace preparation or p3 input check source"
				: "fixture",
		number,
		status: "completed",
		conclusion: "success",
	}));
	jobs[6].conclusion = failed ? "failure" : "success";
	jobs[6].steps = [
		"Set up job",
		"Download trusted executor code",
		"Install kubectl and pnpm",
		"Publish selected preview inputs",
		"Check the p3 private main reference",
		"Complete job",
	].map((name, index) => ({
		name,
		number: index + 1,
		status: "completed",
		conclusion: (failed
			? ["success", "failure", "skipped", "skipped", "skipped", "success"]
			: ["success", "success", "success", "skipped", "success", "success"])[
			index
		],
	}));
	return { total_count: 10, jobs };
}

function failedCheck(t) {
	const f = setup(t, firstHead);
	const { dir, facts, sources } = f;
	facts.pr.merged_at = "2026-12-23T13:38:29Z";
	facts.branch.commit.sha = reviewed;
	facts.now = Date.parse("2026-12-23T14:05:00Z");
	const old = {
		id: failedRun,
		workflow_id: 11,
		run_attempt: 1,
		actor: { id: 9 },
		triggering_actor: { id: 9 },
		repository: { full_name: repo },
		head_repository: { full_name: repo },
		head_sha: firstHead,
		head_branch: "main",
		path: workflow,
		event: "workflow_dispatch",
		display_title: "deploy-preview | p3 | check-input-source",
		created_at: "2026-12-23T13:50:00Z",
		updated_at: "2026-12-23T13:55:31Z",
		status: "completed",
		conclusion: "failure",
	};
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const original = JSON.stringify({
		step: steps[0],
		merge: firstHead,
		head: firstHead,
		actorDigest: createHash("sha256").update("github.com/user/9").digest("hex"),
		at: Date.parse(old.created_at) - 1000,
	});
	writeFileSync(join(dir, "check-input-source.intent"), original);
	writeFileSync(join(dir, "check-input-source.run"), `${String(failedRun)}\n`);
	facts.runs.push(old);
	const jobs = sourceJobs(old);
	const attempts = new Map([[failedRun, structuredClone(old)]]);
	const baseRead = sources.github;
	const installed = "scripts/dev-agents/p3-release.mjs";
	const github = {
		log: `2026-12-23T14:07:00.0000000Z ${markerLine}\n`,
		code: readFileSync(installed, "base64"),
		busy: [],
	};
	sources.sourceCheckPassed = (job, id) =>
		job === 158737290232 && sourceCheckPassed(github.log, id);
	sources.github = (route) => {
		const path = route.slice(repo.length + 7);
		if (path === `contents/${installed}?ref=${facts.branch.commit.sha}`)
			return {
				path: installed,
				type: "file",
				encoding: "base64",
				content: github.code,
			};
		if (
			path.startsWith(
				"actions/workflows/deploy-preview.yml/runs?branch=main&status=",
			)
		) {
			const status = new URLSearchParams(path.split("?")[1]).get("status");
			const rows = github.busy.filter((r) => r.status === status);
			return { total_count: rows.length, workflow_runs: rows };
		}
		const match =
			/^actions\/runs\/(\d+)\/attempts\/1(\/jobs\?per_page=100)?$/.exec(path);
		if (match) {
			const id = Number(match[1]);
			if (!match[2]) return attempts.get(id);
			return id === failedRun ? jobs : github.newJobs;
		}
		return baseRead(route);
	};
	function finish(step = steps[0]) {
		const id = step === steps[0] ? recoveredRun : recoveredRun + 1;
		const run = {
			...old,
			id,
			head_sha: facts.branch.commit.sha,
			display_title: `deploy-preview | p3 | ${step}`,
			conclusion: "success",
			created_at: new Date(facts.now + 1000).toISOString(),
			updated_at: new Date(facts.now + 120_000).toISOString(),
		};
		facts.now += 130_000;
		facts.runs.unshift(run);
		attempts.set(id, structuredClone(run));
		if (step === steps[0]) github.newJobs = sourceJobs(run);
		writeFileSync(
			join(dir, `${step === steps[0] ? recovery : step}.run`),
			`${String(id)}\n`,
		);
		return run;
	}
	return { ...f, old, original, attempts, jobs, github, finish };
}

test("6061 uses a separate exclusive response only after the complete original pre-write failure", async (t) => {
	const f = failedCheck(t);
	const { facts, dir, call } = f;
	const retry = () => call(resume);
	denied(await call(command(steps[0])));
	denied(await call(command(steps[1])));
	denied(await call(command(steps[2])));
	const pair = await Promise.all([retry(), retry()]);
	assert.equal(pair.filter((r) => r === null).length, 1);
	denied(pair.find(Boolean));
	const intent = JSON.parse(readFileSync(join(dir, `${recovery}.intent`)));
	assert.equal(intent.previousRun, failedRun);
	assert.equal(intent.previousAttempt, 1);
	assert.equal(intent.head, reviewed);
	assert.equal(intent.merge, firstHead);
	// Starting another request after a crash or a lost response is forbidden.
	denied(await retry());
	denied(await call(command(steps[1])));
	f.finish();
	denied(await retry());
	denied(await call(command(steps[2])));
	facts.branch.commit.sha = "d".repeat(40);
	assert.equal(await call(command(steps[1])), null);
	denied(await call(command(steps[1])));
	denied(await call(command(steps[2])));
	f.finish(steps[1]);
	facts.branch.commit.sha = "e".repeat(40);
	assert.equal(await call(command(steps[2])), null);
	denied(await call(command(steps[2])));
	assert.equal(
		readFileSync(join(dir, "check-input-source.run"), "utf8"),
		`${String(failedRun)}\n`,
	);
	assert.equal(
		readFileSync(join(dir, "check-input-source.intent"), "utf8"),
		f.original,
	);
	assert.equal(f.old.conclusion, "failure");
	assert.equal(facts.runs.length, 3);
});

test("6061 rejects alternate redirects, wrong scope, foreign callers, revoked or conflicting records", async (t) => {
	const f = failedCheck(t);
	for (const text of [
		resume.replace("51348330462-1", "51348330462-2"),
		resume.replace("51348330462", "51348330463"),
		resume.replace(" > ", " >> "),
		resume.replace(" > ", " >| "),
		`${resume} 2>&1`,
		`${resume} && true`,
		resume.replace("p3-6045", "other"),
		resume.replace("check-input-source.513", "../check-input-source.513"),
		resume.replace("slot]=p3", "slot]=p2"),
		resume.replace(source, reviewed),
		resume.replace("ref=main", "ref=other"),
		resume.replace("command]=check-input-source", "command]=deploy"),
		resume.replace(" --jq", " -f 'inputs[replace]=true' --jq"),
	])
		denied(await f.call(text));
	for (const extra of [
		{ session_id: turn },
		{ agent_type: "releaser" },
		{ agent_type: "verifier" },
		{ tool_target_is_remote: true },
	])
		denied(await f.call(resume, extra));
	for (const suffix of [".run", ".intent"]) {
		const file = join(f.dir, recovery + suffix);
		symlinkSync(join(f.dir, "missing"), file);
		denied(await f.call(resume));
		assert(!existsSync(join(f.dir, "missing")));
		rmSync(file);
		writeFileSync(file, "unknown");
		denied(await f.call(resume));
		assert.equal(readFileSync(file, "utf8"), "unknown");
		rmSync(file);
	}
	for (const change of [
		({ facts }) => {
			facts.dispatch.capability_revoked_at = "revoked";
		},
		({ facts }) => {
			facts.dispatch.creator_orca_session_id = turn;
		},
		({ facts }) => {
			facts.approval.bindingSha256 = "0".repeat(64);
		},
		({ facts }) => {
			facts.tasks[0].status = "completed";
		},
		({ facts }) => {
			facts.now = cutoff;
			facts.pr.merged_at = "2026-12-23T13:39:00Z";
		},
		({ facts }) => {
			facts.branch.commit.sha = firstHead;
		},
		({ github }) => {
			github.code = "wrong";
		},
		({ github }) => {
			github.busy = [
				{
					status: "in_progress",
					display_title: "deploy-preview | p3 | accept",
				},
			];
		},
		({ facts }) => {
			facts.runs.push({ ...facts.runs[0], id: 999 });
		},
		({ dir }) => {
			rmSync(join(dir, "check-input-source.intent"));
		},
		({ dir }) => {
			writeFileSync(join(dir, "check-input-source.run"), "123\n");
		},
		({ dir }) => {
			writeFileSync(join(dir, "prepare-namespace.intent"), "unknown");
		},
		({ dir }) => {
			writeFileSync(join(dir, "deploy.run"), "999\n");
		},
	]) {
		const bad = failedCheck(t);
		change(bad);
		denied(await bad.call(resume));
		assert(!existsSync(join(bad.dir, `${recovery}.intent`)));
	}
});

test("6061 checks fresh evidence again before reserving, including a queue or task change", async (t) => {
	for (const change of [
		(f) => {
			f.facts.runs.push({ ...f.old, id: 999, status: "queued" });
		},
		(f) => {
			f.facts.dispatch.capability_revoked_at = "revoked";
		},
		(f) => {
			f.facts.branch.commit.sha = blob;
		},
		(f) => {
			f.facts.now = cutoff;
		},
	]) {
		const f = failedCheck(t);
		const read = f.sources.github;
		f.sources.github = (route) => {
			const result = read(route);
			if (route.includes("status=requested")) change(f);
			return result;
		};
		denied(await f.call(resume));
		assert(!existsSync(join(f.dir, `${recovery}.intent`)));
	}
});

test("6061 requires the original run and attempt, all ten jobs and all skipped operations", async (t) => {
	for (const change of [
		({ old }) => {
			old.run_attempt = 2;
		},
		({ old }) => {
			old.head_sha = reviewed;
		},
		({ old }) => {
			old.triggering_actor = { id: 10 };
		},
		({ old }) => {
			old.actor = { id: 10 };
		},
		({ old }) => {
			old.status = "queued";
		},
		({ old }) => {
			old.conclusion = "success";
		},
		({ attempts }) => {
			attempts.clear();
		},
		({ attempts }) => {
			attempts.get(failedRun).workflow_id = 12;
		},
		({ attempts }) => {
			attempts.get(failedRun).run_attempt = 2;
		},
		({ jobs }) => {
			jobs.total_count++;
		},
		({ jobs }) => {
			jobs.jobs.splice(8, 1);
		},
		({ jobs }) => {
			jobs.jobs[8].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[7].steps.push({});
		},
		({ jobs }) => {
			jobs.jobs[0].steps[3].conclusion = "skipped";
		},
		({ jobs }) => {
			jobs.jobs[6].id = 1;
		},
		({ jobs }) => {
			jobs.jobs[6].run_id = 1;
		},
		({ jobs }) => {
			jobs.jobs[6].run_attempt = 2;
		},
		({ jobs }) => {
			jobs.jobs[6].steps[1].name = "other";
		},
		({ jobs }) => {
			jobs.jobs[6].steps.pop();
		},
		({ jobs }) => {
			jobs.jobs[6].steps[2].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[6].steps[3].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[6].steps[4].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[3].name = jobs.jobs[2].name;
		},
		({ jobs }) => {
			jobs.jobs[6].head_sha = reviewed;
		},
	]) {
		const f = failedCheck(t);
		change(f);
		denied(await f.call(resume));
		assert(!existsSync(join(f.dir, `${recovery}.intent`)));
	}
});

function nextDeploy(id, stage) {
	return command("deploy").replace(
		"/deploy.run",
		`/deploy.${id}-1.${stage}.run`,
	);
}

test("only the nine fixed p3 follow-on receipt names match the unchanged native command", () => {
	for (const stage of [
		"ordinary",
		"codex",
		"withdraw-codex",
		"claude",
		"withdraw-claude",
		"pi",
		"withdraw-pi",
		"opencode",
		"withdraw-opencode",
	]) {
		assert.deepEqual(p3Request(nextDeploy(541, stage)), {
			step: "deploy",
			previousRun: 541,
			stage,
			browserDeclarationSha256: digest,
		});
	}
	const request = nextDeploy(541, "codex");
	for (const command of [
		request.replace("541-1", "0541-1"),
		request.replace("541-1", "541-2"),
		request.replace("541-1", "0-1"),
		request.replace(" > ", " >> "),
		request.replace("/deploy.", "/other/deploy."),
		request.replace(".codex.", ".install."),
		request.replace(".codex.", ".other."),
		request + "\n",
		request.replace(".run", ".intent"),
	])
		assert.equal(p3Request(command), undefined);
});

async function stagedInstallation(t) {
	const f = failedCheck(t);
	assert.equal(await f.call(resume), null);
	f.finish();
	assert.equal(await f.call(command("prepare-namespace")), null);
	const namespace = f.finish("prepare-namespace");
	assert.equal(await f.call(command("deploy")), null);
	const deployments = new Map();
	const jobs = new Map();
	const read = f.sources.github;
	f.sources.github = (route) => {
		const match =
			/actions\/runs\/(\d+)\/attempts\/1\/jobs\?per_page=100$/u.exec(route);
		return (match && jobs.get(Number(match[1]))) || read(route);
	};
	const results = [];
	f.sources.p3Deployment = (id) => {
		results.push(id);
		const text = JSON.stringify(deployments.get(id));
		return p3Deployment(
			"2026-12-23T14:30:01Z \u001b[36;1msetup\u001b[0m\n2026-12-23T14:31:00Z " +
				text +
				"\n",
		);
	};
	function record(stage, previous, revision, validUntil, writeMarkers = true) {
		const id = previous.id + 1;
		const run = {
			...namespace,
			id,
			display_title: "deploy-preview | p3 | deploy",
			created_at: new Date(f.facts.now + 1000).toISOString(),
			updated_at: new Date(f.facts.now + 20_000).toISOString(),
		};
		f.facts.now += 25_000;
		f.facts.runs.unshift(run);
		f.attempts.set(id, structuredClone(run));
		const entry = sourceJobs(run);
		for (const job of entry.jobs) {
			job.id += revision * 1000;
			if (job.name === "candidate") job.name = "candidate / candidate";
			const skipped = [
				"invalid_slot",
				"namespace_source",
				"status",
				"write / cleanup_images",
			].includes(job.name);
			job.conclusion = skipped ? "skipped" : "success";
			job.steps = skipped
				? []
				: [
						{
							status: "completed",
							conclusion: "success",
							name:
								job.name === "write / apply"
									? "Apply preview command"
									: "Set up job",
						},
					];
		}
		jobs.set(id, entry);
		const receipt = {
			slot: "p3",
			command: "deploy",
			passed: true,
			executor: { dispatchSha: reviewed, sha: reviewed, relation: "dispatch" },
			revision,
			sourceSha: source,
			p3: {
				stage,
				run: id,
				attempt: 1,
				previousRun: previous.id,
				configuration: String(revision).repeat(64),
				validUntil,
			},
		};
		deployments.set(entry.jobs[8].id, receipt);
		let stem = "deploy";
		if (stage !== "install" && writeMarkers) {
			stem = `deploy.${previous.id}-1.${stage}`;
			const initial = JSON.parse(readFileSync(join(f.dir, "deploy.intent")));
			writeFileSync(
				join(f.dir, stem + ".intent"),
				JSON.stringify({
					...initial,
					stage,
					previousRun: previous.id,
					previousAttempt: 1,
					at: Date.parse(run.created_at) - 500,
				}),
			);
		}
		if (writeMarkers) writeFileSync(join(f.dir, stem + ".run"), id + "\n");
		return { run, receipt, jobs: entry.jobs };
	}
	return { ...f, record, results, first: record("install", namespace, 2) };
}

test("a real-looking initial writer receipt cannot authorize a first adoption without recovery coverage", async (t) => {
	const f = await stagedInstallation(t);
	const id = f.first.run.id;
	denied(await f.call(nextDeploy(id, "codex")));
	assert.equal(f.results.length, 1);
	assert.equal(existsSync(join(f.dir, `deploy.${id}-1.codex.intent`)), false);
	denied(await f.call(nextDeploy(id, "pi")));
	denied(await f.call(nextDeploy(id + 1, "codex")));
	assert.equal(f.results.length, 1);
});

test("ordinary has one real dispatch reservation and a bounded receipt before codex", async (t) => {
	const f = await stagedInstallation(t);
	const installId = f.first.run.id;
	const ordinaryRequest = () => f.call(nextDeploy(installId, "ordinary"));
	f.sources.p3Reuse = async (head, run, stage) =>
		head === reviewed && run === installId && stage === "ordinary";
	assert.equal(await ordinaryRequest(), null);
	assert.equal(
		existsSync(join(f.dir, `deploy.${installId}-1.ordinary.intent`)),
		true,
	);
	const ordinary = f.record(
		"ordinary",
		f.first.run,
		3,
		f.facts.now + 60_000,
		false,
	);
	writeFileSync(
		join(f.dir, `deploy.${installId}-1.ordinary.run`),
		ordinary.run.id + "\n",
	);
	f.sources.p3Reuse = async (head, run, stage) =>
		head === reviewed && run === ordinary.run.id && stage === "codex";
	assert.equal(await f.call(nextDeploy(ordinary.run.id, "codex")), null);
	assert.equal(
		existsSync(join(f.dir, `deploy.${ordinary.run.id}-1.codex.intent`)),
		true,
	);
});

test("ordinary remains denied when its candidate reuse proof is absent", async (t) => {
	const f = await stagedInstallation(t);
	const installId = f.first.run.id;
	f.sources.p3Reuse = async () => false;
	denied(await f.call(nextDeploy(installId, "ordinary")));
	assert.equal(
		existsSync(join(f.dir, `deploy.${installId}-1.ordinary.intent`)),
		false,
	);
});

test("a confirmed installation with failed business acceptance can be withdrawn once, at expiry, from the exact successful attempt", async (t) => {
	const f = await stagedInstallation(t);
	const expires = f.facts.now + 40_000;
	const active = f.record("codex", f.first.run, 3, expires);
	const id = active.run.id;
	const withdrawal = () => f.call(nextDeploy(id, "withdraw-codex"));
	f.facts.now = expires - 1;
	denied(await withdrawal());
	f.facts.now = expires;
	for (const [object, key, invalid] of [
		[active.run, "run_attempt", 2],
		[active.jobs[8], "conclusion", "failure"],
		[active.jobs[6], "run_id", id + 1],
		[active.receipt, "passed", false],
		[active.receipt.p3, "stage", "pi"],
		[active.receipt.p3, "configuration", f.first.receipt.p3.configuration],
		[active.receipt.p3, "previousRun", id - 2],
		[active.receipt, "revision", 4],
		[f.facts.branch.commit, "sha", "a".repeat(40)],
		[f.facts, "now", cutoff],
	]) {
		const saved = object[key];
		object[key] = invalid;
		denied(await withdrawal());
		object[key] = saved;
	}
	denied(await withdrawal());
	f.sources.p3Reuse = async (head, run, stage) =>
		head === reviewed && run === id && stage === "withdraw-codex";
	const pair = await Promise.all([withdrawal(), withdrawal()]);
	assert.equal(pair.filter((result) => result === null).length, 1);
	denied(pair.find(Boolean));
	const path = join(f.dir, `deploy.${id}-1.withdraw-codex.intent`);
	const before = readFileSync(path);
	denied(await withdrawal());
	denied(await f.call(nextDeploy(id, "claude")));
	assert.deepEqual(readFileSync(path), before);
});

test("later responses, linked names and duplicate Apply results cannot be reconciled by renaming", async (t) => {
	const f = await stagedInstallation(t);
	const active = f.record("codex", f.first.run, 3, f.facts.now + 10_000);
	const id = active.run.id;
	const name = `deploy.${id}-1.withdraw-codex.run`;
	symlinkSync("deploy.run", join(f.dir, name));
	denied(await f.call(nextDeploy(id, "withdraw-codex")));
	assert.equal(f.results.length, 0);
	assert.throws(() =>
		p3Deployment(
			JSON.stringify(active.receipt) + "\n" + JSON.stringify(active.receipt),
		),
	);
});

test("6061 requires an independent successful check result and still checks the old failure before preparation", async (t) => {
	const f = failedCheck(t);
	assert.equal(await f.call(resume), null);
	const run = f.finish();
	const prepare = () => f.call(command(steps[1]));
	for (const log of [
		"",
		`${markerLine}\n${markerLine}`,
		markerLine.replace("p3", "p2"),
		markerLine.replace("attempt=1", "attempt=2"),
		markerLine.replace(String(recoveredRun), "1"),
		`echo ${markerLine}`,
	]) {
		f.github.log = log;
		denied(await prepare());
	}
	f.github.log = markerLine;
	for (const change of [
		{ status: "queued" },
		{ conclusion: "failure" },
		{ run_attempt: 2 },
		{ head_sha: firstHead },
		{ id: failedRun },
	]) {
		f.facts.runs[0] = { ...run, ...change };
		denied(await prepare());
	}
	f.facts.runs[0] = run;
	f.attempts.get(recoveredRun).triggering_actor.id = 10;
	denied(await prepare());
	f.attempts.get(recoveredRun).triggering_actor.id = 9;
	f.github.newJobs.jobs[6].steps[3].conclusion = "success";
	denied(await prepare());
	f.github.newJobs.jobs[6].steps[3].conclusion = "skipped";
	f.github.newJobs.jobs[6].steps[4].conclusion = "skipped";
	denied(await prepare());
	f.github.newJobs.jobs[6].steps[4].conclusion = "success";
	f.jobs.jobs[8].conclusion = "success";
	denied(await prepare());
	f.jobs.jobs[8].conclusion = "skipped";
	const path = join(f.dir, `${recovery}.intent`);
	const intent = JSON.parse(readFileSync(path));
	writeFileSync(path, JSON.stringify({ ...intent, previousAttempt: 2 }));
	denied(await prepare());
	writeFileSync(path, JSON.stringify(intent));
	assert.equal(await prepare(), null);
});

test("6061 reads ANSI-bearing native job logs privately and admits only the exact successful marker", async (t) => {
	const f = failedCheck(t);
	assert.equal(await f.call(resume), null);
	f.finish();
	const binary = "/opt/homebrew/bin/gh";
	const endpoint = `repos/${repo}/actions/jobs/158737290232/logs`;
	const flag = "--allow-escape-sequences";
	const base = ["api", "--hostname", "github.com", "--method", "GET"];
	const ansi = "2026-12-23T14:06:00.0000000Z \u001b[36;1msetup\u001b[0m\r\n";
	let log = ansi + f.github.log;
	let failure = false;
	const requests = [];
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const originalExists = fs.existsSync;
	const exec = childProcess.execFileSync;
	const run = t.mock.method(
		childProcess,
		"execFileSync",
		(program, args, options) => {
			if (program === "git") return exec(program, args, options);
			assert.equal(program, binary);
			assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
			assert.equal(options.encoding, "utf8");
			assert(options.timeout > 0 && options.timeout <= 5000);
			requests.push(args);
			if (args.at(-1) === "user") {
				assert.deepEqual(args, [...base, "user"]);
				return '{"id":9}';
			}
			if (failure || (log.includes("\u001b") && !args.includes(flag)))
				throw Error("native reader refused response");
			assert.deepEqual(args, [...base, flag, endpoint]);
			return log;
		},
	);
	const paths = t.mock.method(
		fs,
		"existsSync",
		(path) => path === binary || originalExists(path),
	);
	const user = t.mock.method(os, "userInfo", () => ({
		homedir: process.env.HOME,
	}));
	try {
		Object.defineProperty(process, "platform", { value: "darwin" });
		syncBuiltinESMExports();
		const live = localSources();
		assert.deepEqual(live.github("user"), { id: 9 });
		f.sources.sourceCheckPassed = live.sourceCheckPassed;
		const prepare = () => f.call(command(steps[1]));
		for (const line of [
			"",
			markerLine + "\n" + markerLine,
			markerLine.replace("attempt=1", "attempt=2"),
			"\u001b[32m" + markerLine + "\u001b[0m",
			markerLine + "\u001b[0m",
		]) {
			log = ansi + line + "\n";
			denied(await prepare());
		}
		log = ansi + f.github.log;
		failure = true;
		denied(await prepare());
		assert(!existsSync(join(f.dir, "prepare-namespace.intent")));
		failure = false;
		assert.equal(await prepare(), null);
		f.finish(steps[1]);
		assert.equal(await f.call(command(steps[2])), null);
		assert.equal(requests.length, 9);
	} finally {
		Object.defineProperty(process, "platform", platform);
		run.mock.restore();
		paths.mock.restore();
		user.mock.restore();
		syncBuiltinESMExports();
	}
});
