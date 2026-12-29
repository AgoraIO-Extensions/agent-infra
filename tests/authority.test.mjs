import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	deploymentWorker,
	requireMergeOwner,
} from "../scripts/checks/authority.mjs";

const sha = "a".repeat(40);
const repo = { full_name: "AgoraIO-Extensions/agent-infra" };
const provenance = (id) =>
	`<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: ${id}\n<!-- agent-provenance:end -->`;
function setup(t, name = "release-v1") {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "caller-")));
	const folder = join(home, "Library/Application Support/orca");
	mkdirSync(folder, { recursive: true });
	const db = new DatabaseSync(join(folder, "agent-session-domain.db"));
	t.after(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	const root = join(home, name);
	mkdirSync(root);
	const id = randomUUID();
	const issuer = randomUUID();
	const thread = randomUUID();
	const workspace = "repo::" + root;
	db.exec(
		"CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT)",
	);
	const add = (chat, native) =>
		db.prepare("INSERT INTO agent_session_records VALUES(?,?,?)").run(
			chat,
			native,
			JSON.stringify({
				createdAt: 1,
				provider: "codex",
				location: { workspaceId: workspace, executionHostId: "local" },
			}),
		);
	add(id, thread);
	const worker = {
		agent: "codex",
		taskId: "task_aa",
		dispatchId: "ctx_aa",
		terminal: "structworker_abc",
		terminalState: "active",
		liveness: "live",
		host: "local",
		outcome: "in_progress",
		state: "ready",
		workspace,
	};
	const dispatch = {
		id: worker.dispatchId,
		task_id: worker.taskId,
		run_id: "run_ab",
		depth: 1,
		creator_dispatch_id: null,
		creator_orca_session_id: issuer,
		assignee_orca_session_id: id,
		assignee_handle: worker.terminal,
		status: "dispatched",
		completed_at: null,
		termination_reason: null,
		capability_revoked_at: null,
		failure_count: 0,
		host_scope: JSON.stringify({ kind: "local", hostId: "local" }),
		dispatched_at: "2026-01-01 00:00:00",
		expires_at: "2026-03-01 00:00:00",
	};
	const task = {
		id: worker.taskId,
		dispatchId: worker.dispatchId,
		runId: dispatch.run_id,
		status: "dispatched",
	};
	const worktree = {
		path: root,
		id: workspace,
		hostId: "local",
		branch: "refs/heads/user/" + name,
		isArchived: false,
	};
	const owner = {
		name: "agent-infra 每日上线",
		enabled: true,
		bot: { botId: "owner", runsIn: "chat" },
	};
	const chat = { id: issuer, closed: false };
	const detail = {
		...worker,
		activity: "working",
		stage: "input_accepted",
		runId: dispatch.run_id,
	};
	const place = {
		worktreeId: workspace,
		orcaSessionId: id,
		hostId: "local",
		agent: "codex",
		kind: "chat",
		state: "working",
		paneKey: "structured-agent-session-" + id + ":1",
	};
	const page = {
		workers: [worker],
		scope: { source: "bound", run: dispatch.run_id },
	};
	const outputs = {
		status: { caller: { live: true, orcaSessionId: id } },
		"agent show": { kind: "chat", orcaSessionId: id, places: [place] },
		"orchestration worker-list": page,
		"orchestration dispatch-show": { dispatch },
		"orchestration worker-show": detail,
		"orchestration task-list": { tasks: [task] },
		"automations list": { automations: [owner] },
		"bot chats": { chats: [chat] },
		"worktree show": { worktree },
	};
	const sources = {
		home,
		thread,
		now: () => Date.parse("2026-02-01T00:00:00Z"),
		orca: (...args) => {
			const key = args.slice(0, 2).join(" ");
			if (key === "bot chats")
				assert.deepEqual(args.slice(2), ["--bot", "owner"]);
			if (key === "worktree show")
				assert.deepEqual(args.slice(2), ["--worktree", "id:" + workspace]);
			assert.ok(Object.hasOwn(outputs, key), key);
			return structuredClone(outputs[key]);
		},
	};
	const issue = {
		number: 1,
		state: "open",
		labels: [],
		created_at: "2025-12-01T00:00:00Z",
		body: provenance(thread),
		comments: 0,
	};
	const pr = {
		number: 2,
		labels: [{ name: "agent:codex" }],
		created_at: "2026-01-02T00:00:00Z",
		base: { ref: "main", repo },
		head: { sha, repo },
		state: "open",
		draft: false,
		body: "Refs #1\n" + provenance(thread),
	};
	const comments = [];
	const read = (args) => {
		const route = args.at(-1);
		const api = "repos/" + repo.full_name;
		if (route === api + "/pulls/2") return pr;
		if (route === api + "/issues/1") return issue;
		assert.deepEqual(args, [
			"api",
			"--paginate",
			"--slurp",
			api + "/issues/1/comments?per_page=100",
		]);
		return [comments];
	};
	return {
		page,
		worker,
		task,
		dispatch,
		detail,
		owner,
		chat,
		place,
		worktree,
		thread,
		id,
		issuer,
		add,
		issue,
		pr,
		comments,
		outputs,
		sources,
		deploy: () => deploymentWorker(root, thread, sources),
		cancel: () => requireMergeOwner(thread, "2", undefined, read, sources),
		merge: (head = sha) => requireMergeOwner(thread, "2", head, read, sources),
	};
}

test("only the active assigned release or acceptance child in its bound checkout can act", (t) => {
	for (const [name, role] of [
		["release-v1", "releaser"],
		["accept-v1", "verifier"],
	]) {
		const f = setup(t, name);
		assert.deepEqual(f.deploy(), {
			thread: f.thread,
			dispatch: f.dispatch.id,
			workspace: f.worker.workspace,
			role,
		});
		assert.throws(() => f.merge());
		for (const [object, key, bad] of [
			[f.page, "workers", [f.worker, f.worker]],
			[f.page, "nextCursor", "more"],
			[f.page, "warnings", ["partial response"]],
			[f.worker, "agent", "kiro"],
			[f.detail, "agent", "kiro"],
			[f.worker, "terminalState", "released"],
			[f.worker, "liveness", "stale"],
			[f.worker, "host", "remote"],
			[f.dispatch, "assignee_orca_session_id", f.issuer],
			[f.dispatch, "creator_orca_session_id", randomUUID()],
			[f.dispatch, "capability_revoked_at", "revoked"],
			[f.dispatch, "depth", 2],
			[f.dispatch, "expires_at", "2026-02-01 00:00:00"],
			[f.task, "status", "completed"],
			[f.task, "dispatchId", "ctx_ab"],
			[f.detail, "activity", "idle"],
			[f.owner, "enabled", false],
			[f.owner.bot, "runsIn", "new"],
			[f.chat, "closed", true],
			[f.outputs["automations list"], "automations", [f.owner, f.owner]],
			[f.worktree, "branch", "refs/heads/user/dev-1"],
			[f.worktree, "isArchived", true],
			[f.place, "state", "idle"],
			[f.place, "worktreeId", "other"],
			[f.sources, "thread", randomUUID()],
		]) {
			const previous = object[key];
			object[key] = bad;
			assert.throws(f.deploy, key);
			object[key] = previous;
		}
		assert.equal(f.deploy().role, role);
		f.add(randomUUID(), f.thread);
		assert.throws(f.deploy);
	}
	assert.throws(setup(t, "dev-1").deploy);
});

test("a case-variant alias does not establish a unique native assignment", (t) => {
	const f = setup(t);
	f.add(randomUUID(), f.thread.toUpperCase());
	assert.throws(f.deploy);
});

test("a changed dispatch after the live checks invalidates the whole decision", (t) => {
	const f = setup(t);
	const orca = f.sources.orca;
	f.sources.orca = (...args) => {
		const result = orca(...args);
		if (args[0] === "worktree") f.dispatch.capability_revoked_at = "revoked";
		return result;
	};
	assert.throws(f.deploy);
});

test("the current Issue and exact open PR must both identify the bound coordinator", (t) => {
	const f = setup(t, "dev-1");
	f.page.workers = [];
	assert.equal(f.merge(), true);
	assert.throws(() => f.merge("b".repeat(40)));
	for (const [object, key, bad] of [
		[f.page, "truncated", true],
		[f.page, "scope", {}],
		[f.page, "warnings", ["partial"]],
		[f.place, "state", "idle"],
		[f.place, "hostId", "remote"],
		[f.outputs.status.caller, "live", false],
		[f.pr, "draft", true],
		[f.pr, "state", "closed"],
		[f.pr, "number", 3],
		[f.pr.base, "ref", "topic"],
		[f.pr.head, "repo", { full_name: "fork/repo" }],
		[f.issue, "state", "unknown"],
		[f.issue, "labels", [{ name: "wontfix" }]],
		[f.issue, "created_at", f.pr.created_at],
		[f.pr, "labels", []],
		[f.pr, "labels", [{ name: "agent:codex" }, { name: "agent:kiro" }]],
		[f.issue, "comments", 1],
		[f.issue, "body", provenance(randomUUID())],
		[f.pr, "body", "Refs #1\n" + provenance(randomUUID())],
		[f.pr, "body", f.pr.body + "\nRefs #2"],
		[f.sources, "thread", randomUUID()],
	]) {
		const previous = object[key];
		object[key] = bad;
		assert.throws(f.merge, key);
		object[key] = previous;
	}
	f.issue.state = "closed";
	assert.equal(f.merge(), true);
	f.issue.body += "\n- [ ] **AC-1:** not yet";
	f.pr.body = f.pr.body.replace("Refs", "Closes");
	assert.throws(f.merge);
	assert.equal(f.cancel(), true);
	f.pr.body = f.pr.body.replace("Closes", "Refs");
	f.page.workers.push(f.worker);
	assert.throws(f.cancel);
	assert.throws(f.merge);
	f.dispatch.assignee_orca_session_id = randomUUID();
	assert.equal(f.merge(), true);
	f.add(randomUUID(), f.thread);
	assert.throws(f.merge);
});

test("an authorized unedited handoff updates the owner, a stale provenance or edited claim cannot", (t) => {
	const f = setup(t);
	f.page.workers = [];
	const old = randomUUID();
	f.issue.body = provenance(old);
	const at = "2026-01-01T00:00:00Z";
	const handoff = {
		author_association: "MEMBER",
		created_at: at,
		updated_at: at,
		body: `<!-- agent-claim:start -->\nHandoff-From: ${old}\nClaimed-By-Session: ${f.thread}\n<!-- agent-claim:end -->`,
	};
	f.issue.comments = f.comments.push(handoff);
	assert.equal(f.merge(), true);
	handoff.updated_at = "2026-01-02T00:00:00Z";
	assert.throws(f.merge);
	handoff.updated_at = at;
	handoff.author_association = "NONE";
	assert.throws(f.merge);
});
