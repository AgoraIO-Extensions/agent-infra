import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { previewBrowserBinding } from "../deploy/release/standard-browser.mjs";
import { BrowserCapabilityDeclarationV1Schema } from "../packages/contracts/src/runtime/browser-capability.ts";
import { evaluate } from "../scripts/dev-agents/guard.mjs";
import { handle } from "../scripts/dev-agents/hook.mjs";
import {
	dispatchFingerprint,
	issuerFingerprint,
} from "../scripts/dev-agents/p3-caller.mjs";
import { p3Request } from "../scripts/dev-agents/p3-release.mjs";
import { fixture } from "./support/preview-release-fixture.mjs";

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

// Extract only the approved object literal, without executing the recovery CLI
// or keeping another copy of the declaration.
function approvedBytes() {
	const file = readFileSync(
		new URL("./preview-recovery.test.mjs", import.meta.url),
		"utf8",
	);
	const scenario = file.split(
		'test("the real preview CLI rechecks recovery before the original first write and reports both outcomes"',
	)[1];
	const literal = /const declaration = (\{[\s\S]*?\n\t\});/.exec(scenario)[1];
	const input = JSON.parse(
		literal.replace(/(\w+):/g, '"$1":').replace(/,\s*}/g, "}"),
	);
	return JSON.stringify(BrowserCapabilityDeclarationV1Schema.parse(input));
}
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
function setup(t) {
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
		branch: { name: "main", protected: true, commit: { sha: merge } },
		history: [{ sha: merge }],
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
			merge_commit_sha: merge,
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
			if (path === `commits/${merge}/pulls?per_page=2`) return [facts.pr];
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
	for (const changed of [
		"none",
		"pi",
		"claude",
		"opencode",
		"codex",
		"missing",
	]) {
		const x = fixture(t);
		const inputs = { ...x.inputs, slot: "p3", browser_declaration: bytes };
		writeFileSync(x.env.GITHUB_EVENT_PATH, JSON.stringify({ inputs }));
		x.prepare.display_title = "preview-images | p3";
		Object.assign(x.files.get(x.prepareArtifacts[0].id).value, {
			slot: "p3",
			previewSlot: "p3",
			browserDeclarationSha256: digest,
		});
		for (const row of x.rows) {
			const template = row.name.replace("agent-runtime-", "");
			if (["pi", "claude", "opencode"].includes(template))
				row.browserDeclarationSha256 = digest;
			if (template === changed) row.browserDeclarationSha256 = "0".repeat(64);
		}
		const previous = x.previousPrepare();
		if (changed === "missing")
			delete x.files.get(previous[0].id).value.browserDeclarationSha256;
		await x.select();
		const parent = JSON.parse(readFileSync(x.parentFile));
		assert.equal(parent.browserDeclarationSha256, digest);
		assert.equal(parent.parentRunId, 51);
		assert.equal(parent.parentAttempt, 1);
		assert.equal(parent.prepareRunId, changed === "none" ? 70 : 71, changed);
		assert.equal(x.dispatches.length, changed === "none" ? 0 : 1, changed);
	}
});
