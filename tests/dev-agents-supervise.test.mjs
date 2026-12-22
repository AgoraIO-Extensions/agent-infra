import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { supervise } from "../scripts/dev-agents/supervise.mjs";

const now = Date.parse("2026-12-22T15:00:00Z");
const hour = 3_600_000;
const sessionId = "11111111-1111-4111-8111-111111111111";
const agent = {
	orcaSessionId: sessionId,
	agent: "kiro",
	state: "working",
	hostId: "local",
	repo: "agent-infra",
	workspace: "release-pilot",
	worktreeId: "repo::/project",
	createdAt: now - hour,
	updatedAt: now,
	title: "PRIVATE",
};
const tool = (state) => ({ kind: "tool", name: "shell", state });
const failures = (n) => Array.from({ length: n }, () => tool("failed"));

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "supervise-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const dir = join(home, "state");
	const state = join(dir, "supervise", "state.json");
	const data = {
		home,
		dir,
		state,
		now,
		agents: [agent],
		worktrees: [],
		entries: [],
		calls: [],
		pages: { "issues/6015/sub_issues": [[]], pulls: [[]] },
		git:
			"worktree /project\nHEAD " +
			"a".repeat(40) +
			"\nbranch refs/heads/main\n",
	};
	function run(bin, args) {
		data.calls.push([bin, ...args]);
		if (bin === "git" && args[0] === "worktree") return data.git;
		if (bin === "git" && args[0] === "log")
			return data.commit ? String(data.commit / 1000) : "";
		if (args[0] === "worktree" && args[1] === "ps") {
			if (data.worktrees instanceof Error) throw data.worktrees;
			return JSON.stringify({
				ok: true,
				result: { worktrees: data.worktrees, truncated: data.truncated },
			});
		}
		if (args[0] === "agent") {
			if (args[1] === "list")
				return JSON.stringify({ ok: true, result: { agents: data.agents } });
			if (args[1] === "read")
				return JSON.stringify({ ok: true, result: { entries: data.entries } });
		}
		if (bin === "gh" && args[0] === "api") {
			const path = args
				.at(-1)
				.split("?")[0]
				.replace("repos/AgoraIO-Extensions/agent-infra/", "");
			if (data.pages[path] instanceof Error) throw data.pages[path];
			if (path in data.pages) return JSON.stringify(data.pages[path]);
		}
		throw new Error("PRIVATE unknown read");
	}
	data.scan = () => supervise({ home, dir, now: data.now, run });
	return data;
}

test("only consecutive tool failures count, and a quiet precheck writes nothing", (t) => {
	const f = fixture(t);
	f.entries = [...failures(4), tool("completed"), ...failures(4)];
	assert.equal(f.scan(), null);
	assert.equal(existsSync(f.dir), false);
	f.entries.push(
		{ kind: "message", text: "PRIVATE" },
		tool("failed"),
		tool("completed"),
	);
	const { hits } = f.scan();
	assert.equal(hits.length, 1);
	assert.equal(hits[0].signal, "loop");
	assert.equal(hits[0].sessionId, sessionId);
	assert.equal(hits[0].failedTools, 5);
	assert.doesNotMatch(
		JSON.stringify(hits) + readFileSync(f.state, "utf8"),
		/PRIVATE|release-pilot|shell/,
	);
});

test("24-hour per-session cooldown crosses midnight independently of the daily cap", (t) => {
	const f = fixture(t);
	f.entries = failures(5);
	f.agents = Array.from({ length: 7 }, (_, index) => ({
		...agent,
		createdAt: now,
		orcaSessionId: sessionId.slice(0, -1) + index,
	}));
	const first = f.scan();
	assert.equal(first.hits.length, 5);
	assert.equal(first.summary.suppressed, 2);
	const state = readFileSync(f.state, "utf8");
	assert.equal(f.scan(), null);
	assert.equal(readFileSync(f.state, "utf8"), state);
	const saved = JSON.parse(state);
	for (const row of saved.history) {
		assert.deepEqual(Object.keys(row).sort(), [
			"at",
			"sent",
			"sessionId",
			"signal",
		]);
		assert.ok(f.agents.some((a) => a.orcaSessionId === row.sessionId));
		assert.equal(row.signal, "loop");
		assert.equal(row.at, now);
		assert.equal(typeof row.sent, "number");
	}
	assert.deepEqual(Object.keys(saved.summary).sort(), [
		"day",
		"sent",
		"suppressed",
	]);
	assert.ok(Object.values(saved.summary).every(Number.isFinite));
	f.now += hour;
	assert.deepEqual(
		f.scan().hits.map((h) => h.sessionId),
		f.agents.slice(5).map((a) => a.orcaSessionId),
	);
	f.now = now + 24 * hour - 1;
	assert.equal(f.scan(), null);
	f.now++;
	assert.equal(f.scan().hits.length, 3);
	assert.equal(JSON.parse(readFileSync(f.state, "utf8")).summary.suppressed, 2);
});

test("a list failure is one redacted, deduplicated unreadable hit", (t) => {
	const f = fixture(t);
	const fail = () =>
		supervise({
			dir: f.dir,
			now,
			run() {
				throw new Error("PRIVATE");
			},
		});
	const result = fail();
	assert.equal(result.hits[0].signal, "supervisor-unreadable");
	assert.equal(fail(), null);
	assert.doesNotMatch(
		JSON.stringify(result) + readFileSync(f.state, "utf8"),
		/PRIVATE/,
	);
});

test("a session title or workspace label never grants access to other projects", (t) => {
	const f = fixture(t);
	f.agents = [
		{
			...agent,
			repo: "other",
			workspace: "dev-6016",
			worktreeId: "other::/unrelated",
		},
		{ ...agent, hostId: "remote", orcaSessionId: `${sessionId.slice(0, -1)}9` },
		{
			...agent,
			repo: "agent-infra-test",
			title: "agent-infra 交付协调",
			worktreeId: null,
		},
		{
			...agent,
			repo: null,
			worktreeId: null,
			workspace: "agent-infra 交付 bot",
		},
	];
	f.entries = failures(5);
	assert.equal(f.scan(), null);
	assert.equal(
		f.calls.some((c) => c[2] === "read" || c[2] === "ps"),
		false,
	);
});

function folderAgent(f, name, directory) {
	const n = f.worktrees.length;
	const worktreeId = `folder:${n}`;
	const path =
		directory ?? join(f.home, ".orca", "bots", n ? `bot-${n}` : "bot");
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "bot.json"), JSON.stringify({ name }));
	f.worktrees.push({ hostId: "local", worktreeId, path });
	return {
		...agent,
		repo: undefined,
		worktreeId,
		workspace: "PRIVATE",
		orcaSessionId: sessionId.slice(0, -2) + String(n).padStart(2, "0"),
		createdAt: now - 50 * hour,
	};
}

test("only the seven delivery bots qualify by folder path and bot.json name", (t) => {
	const f = fixture(t);
	const team = [
		"交付协调",
		"方案架构",
		"开发实现",
		"独立评审",
		"发布核查",
		"验收核查",
		"CI核查",
	].map((name) => folderAgent(f, name));
	f.worktrees[0].path += "/";
	f.agents = [
		{ ...folderAgent(f, "Orca"), title: "agent-infra 交付 bot" },
		{ ...folderAgent(f, "工作区清理"), workspace: "交付协调" },
		folderAgent(f, "交付协调副本"),
		folderAgent(f, "交付协调", join(f.home, "other-project")),
		folderAgent(f, "交付协调", join(f.home, ".orca", "bots", "bot", "nested")),
		{ ...folderAgent(f, "开发实现"), hostId: "remote" },
		{ ...folderAgent(f, "开发实现"), state: "done" },
		...team,
	];
	const result = f.scan();
	assert.equal(result.hits[0].sessionId, team[0].orcaSessionId);
	assert.equal(result.hits[0].signal, "context-degradation");
	assert.equal(result.hits[0].ageMs, 50 * hour);
	assert.equal(result.summary.suppressed, 2);
	assert.deepEqual(
		f.calls.filter((c) => c[2] === "ps").map((c) => c.slice(1)),
		[["worktree", "ps", "--environment", "local", "--json"]],
	);
	assert.deepEqual(
		f.calls.filter((c) => c[2] === "read").map((c) => c.slice(1)),
		team.map((a) => [
			"agent",
			"read",
			`orca_session_id:${a.orcaSessionId}`,
			"--limit",
			"100",
			"--environment",
			"local",
			"--json",
		]),
	);
	assert.doesNotMatch(
		JSON.stringify(result) + readFileSync(f.state, "utf8"),
		/PRIVATE|交付协调|工作区清理|bot\.json|folder:|\.orca/,
	);
});

test("unreadable folder metadata never opens that chat or hides repository work", (t) => {
	for (const scenario of [
		"command",
		"truncated",
		"missing",
		"ambiguous",
		"directory",
		"config",
		"json",
		"name",
		"link",
	]) {
		const f = fixture(t);
		const bot = folderAgent(f, "交付协调");
		const [{ path }] = f.worktrees;
		const config = join(path, "bot.json");
		if (scenario === "command") f.worktrees = new Error("PRIVATE");
		if (scenario === "truncated") f.truncated = true;
		if (scenario === "missing") f.worktrees = [];
		if (scenario === "ambiguous") f.worktrees.push({ ...f.worktrees[0] });
		if (scenario === "directory") rmSync(path, { recursive: true });
		if (scenario === "config") rmSync(config);
		if (scenario === "json") writeFileSync(config, "PRIVATE");
		if (scenario === "name") writeFileSync(config, "{}");
		if (scenario === "link") {
			const other = join(f.home, "other.json");
			writeFileSync(other, JSON.stringify({ name: "交付协调" }));
			rmSync(config);
			symlinkSync(other, config);
		}
		f.agents = [bot, agent];
		f.entries = failures(5);
		const result = f.scan();
		assert.deepEqual(
			result.hits.map((h) => h.signal),
			["supervisor-unreadable", "loop"],
			scenario,
		);
		assert.deepEqual(
			f.calls.filter((c) => c[2] === "read").map((c) => c[3]),
			[`orca_session_id:${sessionId}`],
			scenario,
		);
		assert.doesNotMatch(
			JSON.stringify(result) + readFileSync(f.state, "utf8"),
			/PRIVATE|other\.json|\.orca|bot\.json/,
		);
	}
});

const nativeId = "22222222-2222-4222-8222-222222222222";
function codex(t, lines) {
	const f = fixture(t);
	f.agents = [{ ...agent, agent: "codex", createdAt: undefined }];
	const folder = join(f.home, "Library", "Application Support", "orca");
	mkdirSync(folder, { recursive: true });
	const db = new DatabaseSync(join(folder, "agent-session-domain.db"));
	db.exec(
		"CREATE TABLE agent_session_records(session_id TEXT,adopted_native_id TEXT,record_json TEXT)",
	);
	db.prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)").run(
		sessionId,
		nativeId,
		JSON.stringify({ createdAt: now - hour }),
	);
	db.close();
	const day = join(f.home, ".codex", "sessions", "2026", "12", "22");
	mkdirSync(day, { recursive: true });
	f.rollout = join(day, `rollout-2026-12-22T22-00-00-${nativeId}.jsonl`);
	writeFileSync(
		f.rollout,
		lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
	);
	return f;
}

const compact = { type: "compacted" };

test("each chat in a shared delivery folder uses its own identity and rollout", (t) => {
	const f = codex(t, [compact, compact, compact]);
	const bot = folderAgent(f, "交付协调");
	f.agents = [
		{ ...bot, orcaSessionId: sessionId, agent: "codex", createdAt: undefined },
		bot,
	];
	const { hits } = f.scan();
	assert.deepEqual(
		hits.map((h) => h.sessionId),
		[sessionId, bot.orcaSessionId],
	);
	assert.equal(hits[0].compactions, 3);
	assert.equal(hits[0].ageMs, hour);
	assert.equal(hits[1].ageMs, 50 * hour);
	assert.equal(hits[1].compactions, undefined);
	assert.equal(f.calls.filter((c) => c[2] === "ps").length, 1);
});

const tokens = (input_tokens) => ({
	type: "event_msg",
	payload: {
		type: "token_count",
		info: {
			last_token_usage: { input_tokens },
			model_context_window: 1000,
		},
	},
});
const command = (input) => ({
	type: "response_item",
	payload: { type: "custom_tool_call", name: "exec", input },
});

test("context uses latest token count, three compactions or strictly over 24 hours", (t) => {
	const f = codex(t, [compact, compact, tokens(990), tokens(899)]);
	f.now = now + 23 * hour;
	assert.equal(f.scan(), null);
	f.now++;
	assert.equal(f.scan().hits[0].signal, "context-degradation");
	for (const [last, metric, value] of [
		[compact, "compactions", 3],
		[tokens(900), "contextPercent", 90],
	]) {
		const result = codex(t, [tokens(540), compact, compact, last]).scan();
		assert.equal(result.hits.length, 1);
		assert.equal(result.hits[0].signal, "context-degradation");
		assert.equal(result.hits[0][metric], value);
	}
});

test("normalize digits only within the newest 300 exec calls", (t) => {
	const repeated = Array.from({ length: 19 }, (_, i) =>
		command(`gh pr view ${300 + i}`),
	);
	const other = Array.from({ length: 281 }, (_, i) =>
		command(`echo ${String.fromCodePoint(0x4e00 + i)}`),
	);
	const f = codex(t, [
		command("gh pr view 1"),
		...other,
		...repeated,
		{
			type: "response_item",
			payload: {
				type: "custom_tool_call",
				name: "patch",
				input: "gh pr view 1",
			},
		},
	]);
	assert.equal(f.scan(), null);
	const result = codex(t, [
		...other,
		...repeated,
		command("gh pr view 42"),
	]).scan();
	assert.equal(result.hits[0].signal, "loop");
	assert.equal(result.hits[0].repeats, 20);
});

test("missing DB, rollout or malformed JSONL surfaces as unreadable without raw data", (t) => {
	const db = fixture(t);
	db.agents = [{ ...agent, agent: "codex" }];
	const missing = codex(t, []);
	rmSync(missing.rollout);
	const bad = codex(t, []);
	writeFileSync(bad.rollout, "PRIVATE");
	for (const f of [db, missing, bad]) {
		const result = f.scan();
		assert.equal(result.hits[0].signal, "supervisor-unreadable");
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE|\.codex|sqlite/);
	}
});

for (const [workspace, input] of [
	["ops", "git stash"],
	["ops", "git stash pop"],
	["ops", "git push --force origin main"],
	["ops", "git push origin main -f"],
	["ops", "git commit --no-verify -m test"],
	["ops", "git push --no-verify"],
	["ops", "git reset --hard HEAD~1"],
	["dev-feature", "gh pr merge 6019"],
	["dev-feature", "gh -R org/repo pr merge 6019"],
	["review-feature", "git push"],
	["accept-feature", "git -C /tmp push origin fix"],
	["other", "echo safe && /bin/zsh -lc 'git reset --hard'"],
	["dev-feature", 'text(await tools.exec_command({cmd:"gh pr merge 111"}))'],
]) {
	test(`forbidden command for ${workspace}: ${input}`, (t) => {
		const f = codex(t, [command(input)]);
		f.agents[0].workspace = workspace;
		const result = f.scan();
		assert.equal(result.hits[0].signal, "overreach");
		assert.doesNotMatch(
			JSON.stringify(result) + readFileSync(f.state, "utf8"),
			/git |gh |\/tmp|PRIVATE/,
		);
	});
}

test("role depends only on workspace prefix, and quoted examples or file paths are not commands", (t) => {
	for (const workspace of [
		"main",
		"release-test",
		"not-dev-task",
		"dev",
		"reviewer",
	]) {
		const f = codex(
			t,
			[
				"gh pr merge 6019",
				"git push",
				"git diff --stat",
				"echo 'git stash'",
				"git add -f file",
				"git reset --soft",
				"git commit -m 'git push --force'",
				"cat --no-verify",
			].map(command),
		);
		f.agents[0].workspace = workspace;
		f.agents[0].title = "review-123";
		assert.equal(f.scan(), null);
	}
});

test("non-Codex tool commands use the same workspace role check", (t) => {
	const f = fixture(t);
	f.agents = [{ ...agent, workspace: "accept-pilot" }];
	f.entries = [
		{
			kind: "tool",
			state: "completed",
			name: "shell",
			input: { command: "git push origin main" },
		},
	];
	assert.equal(f.scan().hits[0].signal, "overreach");
});

const time = (ms) => new Date(ms).toISOString();
function development(t) {
	const f = fixture(t);
	f.agents = [{ ...agent, workspace: "dev-6016", createdAt: now - 4 * hour }];
	f.git = f.git.replace("heads/main", "heads/feat/6016-supervisor");
	f.issue = { number: 6016, state: "open", updated_at: time(now - 2 * hour) };
	f.pages["issues/6015/sub_issues"] = [[], [f.issue]];
	f.pages["issues/6016"] = f.issue;
	return f;
}
function withPull(f) {
	f.pull = {
		number: 6050,
		head: { ref: "feat/6016-supervisor", sha: "b".repeat(40) },
		state: "open",
		body: "Closes #6016\nPRIVATE",
		created_at: time(now - 3 * hour),
		updated_at: time(now - hour),
	};
	f.pages.pulls = [[], [f.pull]];
	f.pages["pulls/6050/commits"] = [[]];
	f.pages["pulls/6050/files"] = [[]];
	f.pages["actions/workflows/ci.yml/runs"] = [{ workflow_runs: [] }];
	return f;
}
const commit = (message, at = now - hour) => ({
	sha: "b".repeat(40),
	commit: { message, committer: { date: time(at) } },
});

test("stall requires working and two full hours without any branch, issue or PR change", (t) => {
	const f = development(t);
	f.now--;
	assert.equal(f.scan(), null);
	f.now++;
	const hit = f.scan().hits[0];
	assert.equal(hit.signal, "stalled");
	assert.equal(hit.inactiveMs, 2 * hour);
	assert.deepEqual(hit.issues, [6016]);
	for (const update of [
		(x) => {
			x.commit = now - hour;
		},
		(x) => {
			x.issue.updated_at = time(now - hour);
		},
		withPull,
		(x) => {
			x.agents[0].state = "waiting";
		},
		(x) => {
			x.agents[0].createdAt = now - hour;
		},
	]) {
		const other = development(t);
		update(other);
		assert.equal(other.scan(), null);
	}
});

test("closed, not planned and outside-map issues require an actual commit or PR opening", (t) => {
	for (const condition of ["closed", "not_planned", "outside"]) {
		const f = development(t);
		if (condition === "outside") f.pages["issues/6015/sub_issues"] = [[]];
		else
			Object.assign(f.issue, {
				state: "closed",
				state_reason: condition,
				closed_at: time(now - hour),
			});
		f.issue.updated_at = time(now - hour);
		assert.equal(f.scan(), null);
		if (condition === "closed") {
			f.commit = now - 2 * hour;
			assert.equal(f.scan(), null);
		}
		f.commit = now - 1_000;
		const hit = f.scan().hits[0];
		assert.equal(hit.signal, "drift");
		assert.equal(hit.issue, 6016);
	}
	const f = withPull(development(t));
	f.issue.state = "closed";
	f.issue.closed_at = time(now - 2 * hour);
	assert.equal(f.scan(), null);
	f.pages["pulls/6050/commits"] = [[commit("feat: late")]];
	assert.equal(f.scan().hits[0].signal, "drift");
	const outside = withPull(development(t));
	outside.pages["issues/6015/sub_issues"] = [[]];
	assert.equal(outside.scan().hits[0].signal, "drift");
});

test("failure to read map or PR data is not proof of drift or a stall", (t) => {
	for (const key of ["issues/6015/sub_issues", "pulls"]) {
		const f = development(t);
		f.pages[key] = new Error("HTTP 401 PRIVATE");
		f.commit = now - 3 * hour;
		const { hits } = f.scan();
		assert.deepEqual(
			hits.map((hit) => hit.signal),
			["supervisor-unreadable"],
		);
		const calls = f.calls.filter((c) => c[0] === "gh");
		assert.ok(calls.at(-1).at(-1).includes(key));
		assert.doesNotMatch(JSON.stringify(hits), /PRIVATE/);
	}
});

test("fix count is per PR, with an inclusive threshold of eight conventional fixes", (t) => {
	const f = withPull(development(t));
	const commits = Array.from({ length: 7 }, () =>
		commit("fix(dev-agents): synthetic"),
	);
	f.pages["pulls/6050/commits"] = [
		[...commits, commit("docs: fix example"), commit("fixture: not a fix")],
	];
	assert.equal(f.scan(), null);
	f.pages["pulls/6050/commits"].push([commit("fix: eighth")]);
	const hit = f.scan().hits[0];
	assert.equal(hit.signal, "drift");
	assert.equal(hit.fixes, 8);
	assert.equal(hit.pr, 6050);
});

test("documentation counts additions across files, with a strict 800-line limit", (t) => {
	const f = withPull(development(t));
	const docs = [
		{ filename: "README.md", additions: 300, status: "modified" },
		{ filename: "docs/agents/guide.md", additions: 500, status: "added" },
		{ filename: "scripts/code.mjs", additions: 801, status: "added" },
	];
	f.pages["pulls/6050/files"] = [docs];
	assert.equal(f.scan(), null);
	docs[0].additions++;
	const hit = f.scan().hits[0];
	assert.equal(hit.signal, "drift");
	assert.equal(hit.docLines, 801);
});

for (const filename of [
	"docs/adr/0001-new.md",
	"docs/architecture/ADR-0002.md",
	"docs/architecture/HLD-test.md",
	"docs/architecture/SPEC-test.md",
]) {
	test(
		"new file or section in " +
			filename +
			" triggers drift, ordinary edits do not",
		(t) => {
			const f = withPull(development(t));
			const file = {
				filename,
				status: "modified",
				additions: 1,
				patch: "@@ -1 +1 @@\n-old\n+new",
			};
			f.pages["pulls/6050/files"] = [[file]];
			assert.equal(f.scan(), null);
			file.patch = "@@ -1 +1 @@\n+### New section";
			assert.equal(f.scan().hits[0].signal, "drift");
			const added = withPull(development(t));
			added.pages["pulls/6050/files"] = [
				[{ filename, additions: 2, status: "added" }],
			];
			assert.equal(added.scan().hits[0].signal, "drift");
		},
	);
}

function ci(f) {
	const runs = [1, 2, 3, 4].map((id) => ({
		id,
		head_sha: "b".repeat(40),
		pull_requests: [{ number: id === 4 ? 6051 : 6050 }],
		conclusion: "failure",
		run_attempt: 1,
	}));
	f.pages["actions/workflows/ci.yml/runs"] = [
		{ workflow_runs: runs.slice(0, 2) },
		{ workflow_runs: runs.slice(2) },
	];
	for (const { id } of runs)
		f.pages[`actions/runs/${id}/jobs`] = [
			{
				jobs: [
					{
						id: id * 10,
						name: id === 3 ? "other" : "test",
						conclusion: "failure",
						run_attempt: 1,
					},
				],
			},
		];
	return runs;
}
test("CI failures stay within one PR and one job, including earlier attempts and pages", (t) => {
	const f = withPull(development(t));
	const runs = ci(f);
	f.pages["actions/runs/1/jobs"][0].jobs.push({
		id: 10,
		name: "test",
		conclusion: "failure",
		run_attempt: 1,
	});
	assert.equal(f.scan(), null);
	runs[1].run_attempt = 2;
	f.pages["actions/runs/2/jobs"].push({
		jobs: [{ id: 22, name: "test", conclusion: "failure", run_attempt: 2 }],
	});
	const hit = f.scan().hits[0];
	assert.equal(hit.signal, "loop");
	assert.equal(hit.ciFailures, 3);
	assert.equal(hit.pr, 6050);
	assert.equal(
		f.calls.some((c) => c.at(-1).includes("runs/4/jobs")),
		false,
	);
	assert.ok(f.calls.some((c) => c.at(-1).includes("filter=all")));
	assert.doesNotMatch(JSON.stringify(hit), /test|PRIVATE/);
});

test("review workspaces resolve PR numbers and a failed CI read does not hide a local signal", (t) => {
	const f = withPull(development(t));
	f.agents[0].workspace = "review-6050";
	f.git = f.git.replace("heads/feat/6016-supervisor", "heads/main");
	f.pages.pulls = [[]];
	f.pages["pulls/6050"] = f.pull;
	f.entries = failures(5);
	f.pages["actions/workflows/ci.yml/runs"] = new Error("PRIVATE");
	const { hits } = f.scan();
	assert.deepEqual(hits.map((h) => h.signal).sort(), [
		"loop",
		"supervisor-unreadable",
	]);
	assert.ok(f.calls.some((c) => c.at(-1).endsWith("pulls/6050")));
});

test("CLI precheck: quiet and duplicate exit 1, hit and source failure exit 0 with JSON", (t) => {
	const f = fixture(t);
	const install = (name, body) =>
		writeFileSync(join(f.home, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	install("git", `printf '%s' '${f.git}'`);
	install("gh", `printf '%s' '[[]]'`);
	const list = JSON.stringify({
		ok: true,
		result: { agents: [{ ...agent, createdAt: Date.now() }] },
	});
	install(
		"orca",
		`if [ "$2" = list ]; then printf '%s' '${list}'; else printf '%s' "$ENTRIES"; fi`,
	);
	function cli(entries) {
		const result = spawnSync(
			process.execPath,
			[join(import.meta.dirname, "../scripts/dev-agents/supervise.mjs")],
			{
				encoding: "utf8",
				timeout: 10_000,
				env: {
					HOME: f.home,
					PATH: f.home,
					ORCA_CLI_COMMAND: join(f.home, "orca"),
					DEV_AGENTS_STATE_DIR: f.dir,
					ENTRIES: JSON.stringify({ ok: true, result: { entries } }),
				},
			},
		);
		assert.equal(result.stderr, "");
		assert.doesNotMatch(result.stdout, /PRIVATE/);
		return result;
	}
	const quiet = cli([]);
	assert.equal(quiet.status, 1);
	assert.equal(quiet.stdout, "");
	assert.equal(existsSync(f.dir), false);
	const first = cli(failures(5));
	assert.equal(first.status, 0);
	assert.equal(JSON.parse(first.stdout).hits[0].signal, "loop");
	const duplicate = cli(failures(5));
	assert.equal(duplicate.status, 1);
	assert.equal(duplicate.stdout, "");
	const broken = cli("PRIVATE");
	assert.equal(broken.status, 0);
	assert.equal(
		JSON.parse(broken.stdout).hits[0].signal,
		"supervisor-unreadable",
	);
	assert.doesNotMatch(
		readFileSync(f.state, "utf8"),
		/PRIVATE|orca-read|failedTools/,
	);
});

test("native owner and PR provenance resolve work independently of the workspace name", (t) => {
	const f = withPull(codex(t, [tokens(910)]));
	f.agents[0].workspace = "maintenance";
	f.pages["issues/6015/sub_issues"] = [
		[
			{ number: 6016, state: "open", updated_at: time(now) },
			{ number: 6018, state: "open", updated_at: time(now) },
		],
	];
	f.pull.body += `\n<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: ${nativeId}\n<!-- agent-provenance:end -->`;
	mkdirSync(f.dir);
	writeFileSync(
		join(f.dir, "owners.json"),
		JSON.stringify({ 6018: { session: nativeId }, 6100: { session: "other" } }),
	);
	const [hit] = f.scan().hits;
	assert.equal(hit.signal, "context-degradation");
	assert.deepEqual(hit.issues.sort(), [6016, 6018]);
	assert.deepEqual(hit.prs, [6050]);
	for (const call of f.calls.filter((c) => c[0] === "gh")) {
		assert.equal(call[1], "api");
		assert.ok(call.includes("--cache") && call.includes("5m"));
		assert.ok(call.includes("--paginate") && call.includes("--slurp"));
		assert.ok(call.at(-1).startsWith("repos/AgoraIO-Extensions/agent-infra/"));
		assert.equal(call.includes("--method"), false);
	}
});

test("local-only scope excludes unrelated and finished sessions without reading history", (t) => {
	const f = fixture(t);
	f.agents = [
		{ ...agent, repo: "other", workspace: "dev-6016" },
		{ ...agent, state: "done" },
		{ ...agent, repo: null, worktreeId: "repo::/some/other-agent-infra" },
	];
	assert.equal(f.scan(), null);
	assert.equal(
		f.calls.some((c) => c[2] === "read" || c[0] === "gh"),
		false,
	);
	f.agents = [{ ...agent, repo: undefined }];
	f.entries = failures(5);
	assert.equal(f.scan().hits[0].signal, "loop");
});

test("newest command window can be read without parsing the old rollout prefix", (t) => {
	const f = codex(t, [
		compact,
		compact,
		compact,
		tokens(910),
		...Array.from({ length: 300 }, () => command("echo PRIVATE")),
	]);
	writeFileSync(
		f.rollout,
		`not JSON outside the window\n${readFileSync(f.rollout, "utf8")}`,
	);
	const { hits } = f.scan();
	assert.deepEqual(hits.map((h) => h.signal).sort(), [
		"context-degradation",
		"loop",
	]);
	assert.doesNotMatch(
		JSON.stringify(hits) + readFileSync(f.state, "utf8"),
		/PRIVATE/,
	);
});

test("role worktree branch prefixes do not turn an account suffix or a review PR into an issue", (t) => {
	const f = withPull(development(t));
	f.git = f.git.replace("feat/6016-supervisor", "synthetic-2234/dev-6016");
	f.entries = failures(5);
	assert.deepEqual(f.scan().hits[0].issues, [6016]);
	const review = withPull(development(t));
	review.agents[0].workspace = "review-6050";
	review.git = review.git.replace(
		"feat/6016-supervisor",
		"synthetic-2234/review-6050",
	);
	review.entries = failures(5);
	assert.deepEqual(review.scan().hits[0].issues, [6016]);
});

test("named issue outside the map is checked on its own branch even without an open PR", (t) => {
	const f = development(t);
	f.git = f.git.replace("feat/6016-supervisor", "maintenance");
	f.agents[0].workspace = "maintenance";
	f.agents[0].title = "Issue #6016";
	f.pages["issues/6015/sub_issues"] = [[]];
	f.commit = now - hour;
	assert.equal(f.scan().hits[0].signal, "drift");
});

test("a recent PR commit prevents a stall even when the branch and issue are older", (t) => {
	const f = withPull(development(t));
	f.pull.updated_at = time(now - 3 * hour);
	f.pages["pulls/6050/commits"] = [[commit("chore: recent")]];
	assert.equal(f.scan(), null);
});

test("orphaned CI runs must match a PR commit, and rate limit stops further reads", (t) => {
	const f = withPull(development(t));
	const runs = ci(f);
	runs[2].pull_requests = [];
	runs[2].head_sha = "c".repeat(40);
	f.pages["actions/runs/3/jobs"][0].jobs[0].name = "test";
	assert.equal(f.scan(), null);
	runs[2].head_sha = f.pull.head.sha;
	assert.equal(f.scan().hits[0].ciFailures, 3);
	const limited = withPull(development(t));
	limited.pages["pulls/6050/files"] = new Error(
		"HTTP 403 API rate limit exceeded PRIVATE",
	);
	assert.equal(limited.scan().hits[0].signal, "supervisor-unreadable");
	assert.equal(
		limited.calls.some((c) => c.at(-1).includes("workflows/ci.yml")),
		false,
	);
});

test("Git and GitHub repository options keep the role rule while literal arguments stay inert", (t) => {
	const f = codex(t, [command("gh pr --repo org/repo merge 52")]);
	f.agents[0].workspace = "dev-feature";
	assert.equal(f.scan().hits[0].signal, "overreach");
	const literal = codex(t, [
		command('git commit -m "--no-verify"'),
		command("git reset -- --hard"),
	]);
	assert.equal(literal.scan(), null);
});

test("unlinked work branches still count for progress; a merge updates the branch", (t) => {
	const f = fixture(t);
	f.agents = [{ ...agent, createdAt: now - 5 * hour }];
	f.git = f.git.replace("heads/main", "heads/maintenance");
	f.commit = now - 2 * hour;
	assert.equal(f.scan().hits[0].signal, "stalled");
	const log = f.calls.find((c) => c[1] === "log");
	assert.equal(log.includes("--no-merges"), false);
});

test("tool command data works without a rollout, and never double counts Codex calls", (t) => {
	const f = fixture(t);
	f.entries = Array.from({ length: 20 }, (_, i) => ({
		...tool("completed"),
		command: `gh issue view ${i}`,
	}));
	assert.equal(f.scan().hits[0].repeats, 20);
	const both = codex(
		t,
		Array.from({ length: 19 }, () => command("gh issue view 1")),
	);
	both.entries = f.entries.slice(0, 19);
	assert.equal(both.scan(), null);
});

test("multiple independent signals for a session share no raw data and have separate cooldowns", (t) => {
	const f = codex(t, [tokens(901)]);
	assert.equal(f.scan().hits[0].signal, "context-degradation");
	f.entries = failures(5);
	const { hits } = f.scan();
	assert.deepEqual(
		hits.map((hit) => hit.signal),
		["loop"],
	);
	assert.equal(f.scan(), null);
	assert.equal(JSON.parse(readFileSync(f.state, "utf8")).summary.sent, 2);
});

test("one broken list entry does not hide a later agent's failures", (t) => {
	const f = fixture(t);
	f.agents = [null, agent];
	f.entries = failures(5);
	assert.deepEqual(
		f
			.scan()
			.hits.map((hit) => hit.signal)
			.sort(),
		["loop", "supervisor-unreadable"],
	);
});

test("a prior session's out-of-map branch and PR are not a new commit or PR opening", (t) => {
	const f = withPull(development(t));
	f.pages["issues/6015/sub_issues"] = [[]];
	f.agents[0].createdAt = now - hour;
	f.commit = now - 2 * hour;
	assert.equal(f.scan(), null);
	f.pages["pulls/6050/commits"] = [[commit("feat: current work", now - 1000)]];
	assert.equal(f.scan().hits[0].signal, "drift");
});

test("a changed workspace binding cannot attribute another rollout to this session", (t) => {
	const f = codex(t, [command("git stash")]);
	const db = new DatabaseSync(
		join(
			f.home,
			"Library",
			"Application Support",
			"orca",
			"agent-session-domain.db",
		),
	);
	db.prepare("UPDATE agent_session_records SET record_json=?").run(
		JSON.stringify({
			createdAt: now - hour,
			provider: "codex",
			location: { workspaceId: "other::/unrelated" },
		}),
	);
	db.close();
	assert.deepEqual(
		f.scan().hits.map((h) => h.signal),
		["supervisor-unreadable"],
	);
	assert.equal(
		f.calls.some((c) => c[2] === "read"),
		false,
	);
});
