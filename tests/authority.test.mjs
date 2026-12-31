import assert from "node:assert/strict";
import child from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	deploymentWorker,
	requireMergeOwner,
} from "../scripts/checks/authority.mjs";
import { evaluate } from "../scripts/checks/guard.mjs";
import { handle } from "../scripts/checks/hook.mjs";

const sha = "a".repeat(40);
const repo = { full_name: "AgoraIO-Extensions/agent-infra" };
const development = "57188aa8-c52b-4511-9f17-3add5de59c2a";
const provenance = (id) =>
	`<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: ${id}\n<!-- agent-provenance:end -->`;
function setup(t, name = "release-v1", { seat, command, clearedAt = 2 } = {}) {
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
	const id = (seat === "group" ? "bot-group-member-" : "") + randomUUID();
	const issuer = randomUUID();
	const thread = randomUUID();
	const workspace = seat ? "folder:" + randomUUID() : "repo::" + root;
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
				launchDirectory: seat ? home : undefined,
				conversationCommand: command,
				providerContextBoundary:
					command?.state === "completed" ? { clearedAt } : undefined,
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
		repoId: "repo",
		instanceId: randomUUID(),
		hostId: "local",
		branch: "refs/heads/user/" + name,
		isArchived: false,
	};
	worktree.identity = {
		instanceId: worktree.instanceId,
		executionHostId: "local",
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
	const agent = {
		paneKey: place.paneKey,
		orcaSessionId: id,
		state: "working",
		agentType: "codex",
	};
	const tree = {
		workspaceKind: seat ? "folder-workspace" : "git",
		botHome: Boolean(seat),
		worktreeId: workspace,
		worktreeInstanceId: seat ? undefined : worktree.instanceId,
		identity: seat ? undefined : worktree.identity,
		hostId: "local",
		path: seat ? home : root,
		repoId: worktree.repoId,
		isArchived: false,
		agents: [agent],
	};
	const item = {
		uid: randomUUID(),
		version: 6,
		status: "in_progress",
		wait: null,
		question: null,
		closedAt: null,
		snoozedUntil: null,
		owner: { botId: development },
		assignee: { kind: "bot", botId: development },
		chat: { id, kind: seat === "home" ? "home" : "chat" },
		links: [
			{
				kind: "dispatch",
				ref: "ctx_cc",
				latest: dispatch.id,
				state: "working",
			},
			{
				kind: "url",
				ref: "https://github.com/" + repo.full_name + "/issues/1",
			},
			{ kind: "pr", ref: repo.full_name + "#2" },
		],
	};
	if (seat) {
		Object.assign(chat, { id, self: true, home: seat === "home" });
		Object.assign(dispatch, {
			creator_orca_session_id: id,
			assignee_orca_session_id: issuer,
			origin_ref: "bot-item:" + item.uid,
		});
		detail.workspace = "repo::/dispatch-shell";
		worktree.id = "repo::" + root;
	}
	const outputs = {
		status: { caller: { live: true, orcaSessionId: id } },
		"agent show": { kind: "chat", orcaSessionId: id, places: [place] },
		"orchestration worker-list": page,
		"orchestration dispatch-show": { dispatch },
		"orchestration worker-show": detail,
		"orchestration task-list": { tasks: [task] },
		"automations list": { automations: [owner] },
		"bot list": {
			bots: seat ? [{ id: development, self: true, paused: false }] : [],
		},
		"bot item": { botId: development, items: [item] },
		"bot chats": { chats: [chat] },
		"worktree ps": {
			installationId: randomUUID(),
			hostScope: { hostIds: ["local"], omittedHostIds: [] },
			worktrees: [tree],
			truncated: false,
		},
		"worktree show": { worktree },
		"repo show": {
			repo: {
				id: "repo",
				kind: "git",
				gitRemoteIdentity: {
					canonicalKey: "github.com/" + repo.full_name,
					remoteName: "origin",
				},
			},
		},
	};
	const sources = {
		home,
		thread,
		now: () => Date.parse("2026-02-01T00:00:00Z"),
		orca: (...args) => {
			const key = args.slice(0, 2).join(" ");
			if (key === "orchestration worker-list")
				assert.deepEqual(args.slice(2), [
					"--terminal-state",
					"active",
					"--limit",
					"100",
				]);
			if (key === "bot chats")
				assert.deepEqual(args.slice(2), [
					"--bot",
					seat ? development : "owner",
				]);
			if (key === "bot item") {
				assert.deepEqual(args.slice(2, 6), [
					"list",
					"--bot",
					development,
					"--link",
				]);
				assert.ok(
					[
						"https://github.com/" + repo.full_name + "/issues/1",
						"pr:" + repo.full_name + "#2",
					].includes(args[6]),
				);
			}
			if (key === "worktree show")
				assert.deepEqual(args.slice(2), [
					"--worktree",
					seat ? "path:" + root : "id:" + workspace,
				]);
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
		head: { sha, repo, ref: "user/dev-1" },
		state: "open",
		draft: false,
		body: "Refs #1\n" + provenance(thread),
	};
	const comments = [];
	const reads = [];
	const read = (args) => {
		reads.push(args);
		const route = args.at(-1);
		const api = "repos/" + repo.full_name;
		if (route === api + "/pulls/2" || route === api + "/issues/1") {
			assert.deepEqual(args, ["api", route]);
			return route.endsWith("/pulls/2") ? pr : issue;
		}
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
		item,
		root,
		home,
		worker,
		task,
		dispatch,
		detail,
		owner,
		chat,
		tree,
		agent,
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
		read,
		reads,
		reason: () =>
			evaluate(
				{
					tool_name: "Bash",
					tool_input: {
						command: "gh pr merge 2 --squash --match-head-commit " + sha,
					},
				},
				{
					mergeOwner: (number, head) =>
						requireMergeOwner(root, thread, number, head, read, sources)
							.head === head,
				},
			),
		deploy: () => deploymentWorker(root, thread, sources),
		cancel: () =>
			requireMergeOwner(root, thread, "2", undefined, read, sources).head ===
			sha,
		merge: (head = sha) =>
			requireMergeOwner(root, thread, "2", head, read, sources).head === head,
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
		id: 123,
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

test("recheck the same claim period and PR before allowing the merge", (t) => {
	for (const change of ["claim period", "PR head", "PR branch", "PR source"]) {
		const f = setup(t, "dev-1");
		f.page.workers = [];
		const read = (args) => {
			const result = structuredClone(f.read(args));
			if (args.at(-1).includes("/comments")) {
				if (change === "PR head") f.pr.head.sha = "b".repeat(40);
				if (change === "PR branch") f.pr.head.ref = "other";
				if (change === "PR source")
					f.pr.body = "Refs #1\n" + provenance(randomUUID());
				if (change === "claim period") {
					// A valid transfer out and back leaves the same current owner.
					const next = randomUUID();
					for (const [from, to] of [
						[f.thread, next],
						[next, f.thread],
					]) {
						const at = new Date(
							Date.UTC(2026, 0, 1, 0, 0, f.comments.length),
						).toISOString();
						f.issue.comments = f.comments.push({
							id: f.comments.length + 1,
							author_association: "MEMBER",
							created_at: at,
							updated_at: at,
							body: `<!-- agent-claim:start -->\nHandoff-From: ${from}\nClaimed-By-Session: ${to}\n<!-- agent-claim:end -->`,
						});
					}
				}
			}
			return result;
		};
		assert.throws(
			() =>
				requireMergeOwner(f.worktree.path, f.thread, "2", sha, read, f.sources),
			change,
		);
		assert.equal(
			f.reads.filter((args) => args.at(-1).includes("/pulls")).length,
			2,
		);
	}
});

test("a Worker cannot become a coordinator when it leaves the active page", async (t) => {
	const f = setup(t, "dev-1");
	f.page.workers = [];
	assert.equal(await f.reason(), null);
	for (const [object, key, value] of [
		[f.agent, "parentPaneKey", "structured-agent-session-" + f.issuer + ":1"],
		[f.agent, "restoredParent", true],
		[f.tree, "botOwner", { originChatSessionId: f.issuer }],
		[f.worktree, "orchestrationProvenance", { taskId: f.task.id }],
		[f.page, "page", { hasMore: true, nextCursor: "more" }],
	]) {
		object[key] = value;
		assert.match(await f.reason(), /Worker/, key);
		assert.throws(f.cancel, key);
		delete object[key];
	}
});

test("current Worker checks do not enumerate historical dispatches", (t) => {
	const f = setup(t, "dev-1");
	f.page.workers = [];
	assert.equal(f.merge(), true);
	f.page.workers.push(f.worker);
	assert.throws(f.merge);
	f.dispatch.assignee_orca_session_id = "orca_session_id:" + f.id;
	assert.throws(f.cancel);
});

test("a merge requires the same unique local workspace instance in both reads", (t) => {
	const f = setup(t, "dev-1");
	f.page.workers = [];
	for (const [object, key, bad] of [
		[f.tree, "agents", [f.agent, f.agent]],
		[f.tree, "botHome", true],
		[f.tree, "worktreeInstanceId", randomUUID()],
		[f.tree.identity, "executionHostId", "remote"],
		[f.tree, "hostId", "remote"],
		[f.outputs["worktree ps"].hostScope, "omittedHostIds", ["local"]],
		[f.outputs["worktree ps"], "truncated", true],
		[f.worktree, "isArchived", true],
		[f.worktree, "path", "/other"],
		[f.worktree, "repoId", "other"],
	]) {
		const previous = object[key];
		object[key] = bad;
		assert.throws(f.merge, key);
		object[key] = previous;
	}
	const read = (args) => {
		f.tree.worktreeInstanceId =
			f.worktree.instanceId =
			f.worktree.identity.instanceId =
				randomUUID();
		return f.read(args);
	};
	assert.throws(() =>
		requireMergeOwner(f.worktree.path, f.thread, "2", sha, read, f.sources),
	);
});

test("the guard reports the failed merge check without echoing identifiers or reader output", async (t) => {
	const f = setup(t, "dev-1");
	f.page.workers = [];
	for (const [row, key, bad, diagnostic] of [
		[f.pr.head, "sha", "b".repeat(40), /提交与.*头/],
		[f.pr, "body", "Refs #1\n" + provenance(f.id), /PR 来源与/],
		[f.issue, "body", provenance(f.id), /有效认领与/],
	]) {
		const good = row[key];
		row[key] = bad;
		const reason = await f.reason();
		assert.match(reason, diagnostic);
		assert.ok(!reason.includes(f.id) && !reason.includes(f.thread));
		row[key] = good;
	}
	f.sources.orca = () => {
		throw new Error("private diagnostic");
	};
	assert.doesNotMatch(await f.reason(), /private diagnostic/);
});

// Exercise the real PreToolUse handler. No command in the payload is executed.
// Only simulated Git metadata and the three read-only GitHub routes are served.
function isolatedHook(t) {
	let fixture;
	let requests = 0;
	const mock = t.mock.method(child, "execFileSync", (cmd, args) => {
		const { root, home, read } = fixture;
		if (cmd === "gh") {
			requests++;
			return JSON.stringify(read(args));
		}
		assert.equal(cmd, "git");
		const [flag, dir, ...rest] = args;
		assert.equal(flag, "-C");
		if (dir === home) throw Error("outside Git");
		const op = rest.join(" ");
		if (op === "rev-parse --show-toplevel") return root;
		if (op === "remote get-url origin")
			return fixture.origin ?? "git@github.com:" + repo.full_name + ".git";
		if (op === "rev-parse --path-format=absolute --git-common-dir")
			return root + "/.git";
		if (
			op ===
			"rev-parse --path-format=absolute --git-common-dir --absolute-git-dir"
		)
			return root + "/.git\n" + root + "/.git";
		// Both main and a local dispatch branch can differ from the PR.
		if (op === "rev-parse HEAD") return "c".repeat(40);
		if (rest[0] === "for-each-ref") {
			const ref = rest.at(-1);
			const head =
				ref === "refs/remotes/origin/user/dev-1"
					? fixture.tracking
					: "b".repeat(40);
			const row = [
				ref,
				head,
				fixture.type ?? "commit",
				fixture.symref ?? "",
			].join("\0");
			return fixture.ambiguous ? row + "\n" + row : row;
		}
		throw Error("unexpected process");
	});
	syncBuiltinESMExports();
	t.after(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
	});
	return async (
		f,
		from,
		command = "gh pr merge 2 --squash --match-head-commit " + sha,
	) => {
		fixture = f;
		const before = requests;
		const result = await handle(
			{
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				cwd: from,
				session_id: f.thread,
				tool_input: { command, workdir: f.root },
			},
			{ callerSources: f.sources, observeCaller: async () => null },
		);
		return {
			decision: result?.hookSpecificOutput?.permissionDecision,
			reason: result?.hookSpecificOutput?.permissionDecisionReason,
			reads: requests - before,
		};
	};
}

const clear = { command: "clear", phase: "committed", state: "completed" };

for (const seat of ["home", "group", undefined])
	test(`the real hook verifies ${seat ?? "repository"} against the tracked PR commit`, async (t) => {
		const invoke = isolatedHook(t);
		const f = setup(t, "dev-1", {
			seat,
			command: seat === "home" ? clear : undefined,
		});
		f.outputs.status.caller.orcaSessionId = "orca_session_id:" + f.id;
		if (!seat) f.page.workers = [];
		f.tracking = sha;
		const cwd = seat ? f.home : f.root;
		const allowed = await invoke(f, cwd);
		assert.equal(allowed.decision, undefined, allowed.reason);
		assert.equal(allowed.reads, 6);
		if (seat) {
			const inRepo = await invoke(f, f.root);
			assert.equal(inRepo.decision, undefined, inRepo.reason);
			assert.equal(inRepo.reads, 6);
			assert.equal(
				(await invoke(f, cwd, "gh pr merge 2 --disable-auto")).decision,
				"deny",
			);
		}
		for (const [key, bad] of [
			["tracking", "b".repeat(40)],
			["tracking", undefined],
			["type", "tag"],
			["ambiguous", true],
			["symref", "refs/heads/user/dev-1"],
		]) {
			const expected = f[key];
			f[key] = bad;
			const denied = await invoke(f, cwd);
			assert.equal(denied.decision, "deny", key);
			assert.match(denied.reason, /远端跟踪分支/);
			f[key] = expected;
		}
	});

test("current responsibility must agree across both links, the creator and the live seat", async (t) => {
	const invoke = isolatedHook(t);
	const f = setup(t, "dev-1", { seat: "group" });
	f.tracking = sha;
	const { item, dispatch, detail, outputs, pr, issue } = f;
	const list = outputs["bot item"];
	const other = randomUUID();
	const cases = [
		[outputs["bot list"].bots[0], "paused", true],
		[outputs["bot list"].bots[0], "id", other],
		[outputs.status.caller, "live", false],
		[f.chat, "id", "bot-group-member-" + other],
		[f.agent, "parentPaneKey", "other"],
		[dispatch, "assignee_orca_session_id", f.id],
		[dispatch, "creator_orca_session_id", other],
		[dispatch, "assignee_orca_session_id", "unknown"],
		[dispatch, "depth", 2],
		[dispatch, "origin_ref", "bot-item:" + other],
		[dispatch, "status", "cancelled"],
		[dispatch, "capability_revoked_at", "2026-01-20T00:00:00Z"],
		[dispatch, "expires_at", "2026-02-01T00:00:00Z"],
		[detail, "followedBy", "ctx_dd"],
		[detail, "workspace", "other::/dev-1"],
		[f.tree, "isArchived", true],
		[item, "status", "waiting"],
		[item, "wait", { kind: "owner" }],
		[item, "question", { state: "open" }],
		[item, "snoozedUntil", f.sources.now() + 1],
		[item.assignee, "botId", other],
		[item.owner, "botId", other],
		[item.chat, "id", "bot-group-member-" + other],
		[item, "links", item.links.slice(1)],
		[item.links[0], "latest", "ctx_aa2"],
		[item.links[0], "state", "paused"],
		[
			item.links[1],
			"ref",
			"https://github.com/" + repo.full_name + "/issues/3",
		],
		[item.links[2], "ref", repo.full_name + "#3"],
		[list, "items", [item, item]],
		[list, "nextCursor", "more"],
		[
			outputs["repo show"].repo.gitRemoteIdentity,
			"canonicalKey",
			"github.com/Other/repo",
		],
		[pr, "draft", true],
		[pr.base, "ref", "other"],
		[pr.head, "ref", "other"],
		[pr.head, "sha", "b".repeat(40)],
		[pr.head, "repo", { full_name: "Other/repo" }],
		[pr, "body", "Refs #1\n" + provenance(other)],
		[issue, "body", provenance(other)],
	];
	for (const [row, key, value] of cases) {
		const good = row[key];
		row[key] = value;
		const { decision, reason } = await invoke(f, f.home);
		assert.equal(decision, "deny", key);
		assert.ok(
			!reason.includes(f.thread) &&
				!reason.includes(f.id) &&
				!reason.includes(f.home),
		);
		row[key] = good;
	}
	assert.equal((await invoke(f, f.home)).decision, undefined);
});

test("the hook rechecks the live caller and current task immediately before admission", async (t) => {
	const invoke = isolatedHook(t);
	for (const flip of [
		(f) => {
			f.outputs.status.caller.live = false;
		},
		(f) => {
			f.item.version++;
		},
		(f) => {
			f.origin = "git@other.invalid:" + repo.full_name + ".git";
		},
		(f) => {
			f.dispatch.capability_revoked_at = "2026-01-15T00:00:00Z";
		},
		(f) => {
			f.dispatch.creator_orca_session_id = randomUUID();
		},
	]) {
		const f = setup(t, "dev-1", { seat: "group" });
		f.tracking = sha;
		const orca = f.sources.orca;
		let reads = 0;
		f.sources.orca = (...args) => {
			if (args[0] === "status" && ++reads === 2) flip(f);
			return orca(...args);
		};
		assert.equal((await invoke(f, f.home)).decision, "deny");
		assert.equal(reads, 2);
	}
});

test("a different Item on either lookup or on reread cannot authorize a merge", async (t) => {
	const f = setup(t, "dev-1", { seat: "home", command: clear });
	const orca = f.sources.orca;
	for (const tick of [2, 3, 4]) {
		let count = 0;
		f.sources.orca = (...args) => {
			const out = orca(...args);
			if (args[1] === "item" && ++count === tick)
				out.items[0].uid = randomUUID();
			return out;
		};
		assert.match(await f.reason(), /责任项/);
		assert.equal(count >= tick, true);
	}
});

test("a completed child does not revoke its current original coordinator", (t) => {
	const f = setup(t, "dev-1", { seat: "group" });
	f.page.workers = [];
	f.item.links[0].state = "done";
	f.detail.state = "succeeded";
	f.detail.stage = "settled";
	f.detail.terminalState = "released";
	f.detail.liveness = "exited";
	f.dispatch.status = "completed";
	f.dispatch.completed_at = f.dispatch.capability_revoked_at =
		"2026-01-02T00:01:00.000Z";
	assert.equal(f.merge(), true);
	f.item.links[0].state = "paused";
	assert.throws(f.merge);
	f.item.links[0].state = "done";
	f.dispatch.capability_revoked_at = "2026-01-01T00:01:00.000Z";
	assert.throws(f.merge);
});

test("an unfinished clear or an old adopted thread cannot inherit this duty", async (t) => {
	for (const command of [
		{ ...clear, phase: "pending" },
		{ ...clear, state: "running" },
		{ ...clear, command: "fork" },
	]) {
		const f = setup(t, "dev-1", { seat: "home", command });
		assert.match(await f.reason(), /代次/);
		assert.deepEqual(f.reads, []);
	}
	for (const clearedAt of ["2025-12-20", "2026-01-02"]) {
		const f = setup(t, "dev-1", {
			seat: "home",
			command: clear,
			clearedAt: Date.parse(clearedAt),
		});
		assert.match(await f.reason(), /责任项/);
	}
});

test("ambiguous Bot, seat and native identities never fall back to a repository session", async (t) => {
	const f = setup(t, "dev-1", { seat: "group" });
	f.page.workers = [];
	const bots = f.outputs["bot list"];
	const chats = f.outputs["bot chats"];
	for (const [object, key, bad] of [
		[bots, "bots", [...bots.bots, { id: "other", self: true }]],
		[bots, "bots", [...bots.bots, { ...bots.bots[0], self: false }]],
		[chats, "chats", [f.chat, f.chat]],
		[chats, "chats", [f.chat, { ...f.chat, self: false }]],
		[chats, "nextCursor", "more"],
		[f.chat, "id", f.id.replace("bot-group-member-", "")],
		[f.chat, "closed", true],
		[f.chat, "home", true],
		[f.chat, "self", false],
		[f.sources, "thread", randomUUID()],
	]) {
		const previous = object[key];
		object[key] = bad;
		assert.match(await f.reason(), /席位或原生线程/, key);
		object[key] = previous;
	}
	f.add(randomUUID(), f.thread.toUpperCase());
	assert.match(await f.reason(), /席位或原生线程/);
	assert.deepEqual(f.reads, []);
	const ordinary = setup(t, "dev-1");
	ordinary.page.workers = [];
	ordinary.outputs["bot list"] = bots;
	assert.throws(ordinary.merge);
});
