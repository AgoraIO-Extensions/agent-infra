import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import { pathToFileURL } from "node:url";
import {
	identityKey as digest,
	publishOrigins,
} from "../scripts/dev-agents/coordinate-check.mjs";
import { github as supervisorGitHub } from "../scripts/dev-agents/supervise-github.mjs";
import {
	coordinator,
	receipt,
	startRecord,
} from "./support/dev-agents-origin-fixture.mjs";

const remote = "10.90.0.129";
const I = 6061;
const N = 6062;
const half = 1_800_000;
const now = Date.parse("2026-12-22T15:30:00Z");
const iso = new Date(now - half).toISOString();
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const T = uuid(202);
const O = uuid(2);
const deployed =
	"actions/workflows/deploy-pilot.yml/runs?event=workflow_dispatch&branch=main&per_page=100";
const open = "issues?state=open&per_page=100";
const closed =
	"pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1";
const provenance = (id) =>
	[
		"<!-- agent-provenance:start -->",
		id.startsWith("kiro-") ? "Agent: kiro" : "Agent: codex",
		`Agent-Session-ID: ${id}`,
		"<!-- agent-provenance:end -->",
	].join("\n");
const issue = (number) => ({
	number,
	user: { type: "User", id: 1 },
	author_association: "MEMBER",
	body: "",
	created_at: iso,
	updated_at: iso,
	state: "open",
	labels: [],
	issue_dependencies_summary: { blocked_by: 0 },
	repository_url: "https://api.github.com/repos/AgoraIO-Extensions/agent-infra",
});
function agent(n, provider = "kiro") {
	return {
		agent: provider,
		orcaSessionId: uuid(n),
		hostId: "local",
		kind: "chat",
		state: "working",
		repo: "agent-infra",
		workspace: "ordinary",
		worktreeId: `${uuid(99)}::/project-${n}`,
		createdAt: now - 60_000,
	};
}
function lab(t, numbers = [I, N]) {
	const root = mkdtempSync(join(tmpdir(), "shared-round-"));

	const dir = join(root, "state");
	const bin = join(root, "bin");
	mkdirSync(bin);
	symlinkSync(process.execPath, join(bin, "node"));
	const support = (name) =>
		pathToFileURL(
			join(import.meta.dirname, "support", `dev-agents-round-${name}.mjs`),
		).href;
	for (const command of ["git", "gh", "orca", "ssh"]) {
		writeFileSync(
			join(bin, command),
			`#!/usr/bin/env node\nimport ${JSON.stringify(support("cli"))};\n`,
			{ mode: 0o700 },
		);
	}
	for (const name of ["L", "R"]) {
		mkdirSync(join(root, name, ".orca"), { recursive: true });
		mkdirSync(join(root, name, ".codex/sessions"), { recursive: true });
	}
	const issues = numbers.map(issue);
	const routes = {
		[open]: [issues],
		"pulls?state=open&per_page=100": [[]],
		[closed]: [],
		[deployed]: [{ total_count: 0, workflow_runs: [] }],
	};
	for (const n of numbers) {
		routes[`issues/${n}/comments?per_page=100`] = [[]];
		routes[`issues/${n}/sub_issues?per_page=100`] = [[]];
	}
	const input = {
		routes,
		hosts: Object.fromEntries(
			["local", remote].map((host) => [
				host,
				{
					agents: [],
					hostScope: { hostIds: ["local"], omittedHostIds: [] },
				},
			]),
		),
		git: "",
		entries: {},
		fail: {},
	};
	const trace = join(root, "trace");
	writeFileSync(trace, "");
	let scan = 0;
	const calls = () =>
		readFileSync(trace, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	const keys = () => calls().map((row) => row.key);
	const count = (key) => keys().filter((k) => k === key).length;
	t.after(() => {
		if (t.passed === false)
			t.diagnostic(JSON.stringify(calls().map(({ pid, ...event }) => event)));
		rmSync(root, { recursive: true, force: true });
	});
	function bind(machine, row, thread, fields = {}) {
		const db = new DatabaseSync(
			join(root, machine, ".orca/agent-session-domain.db"),
		);
		try {
			db.exec(
				"CREATE TABLE IF NOT EXISTS agent_session_records(session_id TEXT, adopted_native_id TEXT, record_json TEXT)",
			);
			db.prepare("INSERT INTO agent_session_records VALUES (?,?,?)").run(
				row.orcaSessionId,
				thread,
				JSON.stringify({
					provider: row.agent,
					location: { workspaceId: row.worktreeId, executionHostId: "local" },
					createdAt: row.createdAt,
					...fields,
				}),
			);
		} finally {
			db.close();
		}
		writeFileSync(
			join(root, machine, `.codex/sessions/rollout-test-${thread}.jsonl`),
			`${JSON.stringify({
				type: "session_meta",
				payload: { cwd: row.worktreeId.split("::")[1] },
			})}\n`,
		);
	}
	function records() {
		const db = new DatabaseSync(join(dir, "coordinate/rounds.sqlite"), {
			readOnly: true,
		});
		try {
			return Object.fromEntries(
				db
					.prepare("SELECT name, data FROM records")
					.all()
					.map(({ name, data }) => [name, JSON.parse(data)]),
			);
		} finally {
			db.close();
		}
	}
	function options(role, clock, target = "local") {
		return {
			cwd: root,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				PATH: bin,
				HOME: join(root, target === "local" ? "L" : "R"),
				ORCA_CLI_COMMAND: "orca",
				LAB: root,
				DEV_AGENTS_STATE_DIR: dir,
				ROLE: role,
				TARGET: target,
				SCAN: String(++scan),
				CLOCK: String(clock),
				NODE_OPTIONS: `--import=${support("probe")}`,
			},
		};
	}
	function publish(starts, clock = now) {
		writeFileSync(join(root, "input"), JSON.stringify(input));
		const violations = [];
		const accepted = publishOrigins({
			dir,
			home: join(root, "L"),
			now: clock - 1,
			source: {
				readStarts: () => starts,
				readProjected(host, args, fields) {
					try {
						const expected =
							args[0] === "orchestration"
								? [
										"observation.exactWorker",
										"dispatch.id",
										"dispatch.processIncarnation",
										"dispatch.followUpOf",
										"worker.dispatchId",
										"worker.worktreeId",
										"terminalResource.originDispatchId",
										"terminalResource.endpointIncarnation",
										"terminalResource.endpointWorktreeId",
									]
								: args[0] === "worktree"
									? [
											"hostId",
											"worktreeId",
											"path",
											"botHome",
											"bot",
											"agents.orcaSessionId",
										]
									: args[1] === "chats"
										? ["id"]
										: [
												"botName",
												"items.dispatchId",
												"items.server",
												"items.truncated",
											];
						assert.deepEqual(fields, expected);
						assert.ok(["local", remote].includes(host));
						const child = spawnSync(
							join(bin, "orca"),
							args,
							options("origin", clock - 1, host),
						);
						assert.ok([0, 1].includes(child.status));
						if (child.status === 1) return { ok: false };
						return JSON.parse(child.stdout);
					} catch (e) {
						violations.push(e);
						throw e;
					}
				},
			},
		});
		assert.deepEqual(violations, []);
		assert.equal(count("unexpected"), 0);
		return accepted;
	}
	function request(role, clock) {
		const entry = join(
			import.meta.dirname,
			"../scripts/dev-agents",
			role === "supervise" ? "supervise.mjs" : "coordinate-check.mjs",
		);
		const args =
			role === "facts"
				? [
						"--input-type=module",
						"--eval",
						"import {readGitHubRound} from " +
							JSON.stringify(pathToFileURL(entry).href) +
							"; readGitHubRound(); process.exitCode=1;",
					]
				: [entry];
		return [process.execPath, args, options(role, clock)];
	}
	function run(role, clock = now) {
		writeFileSync(join(root, "input"), JSON.stringify(input));
		return resultOf(role, spawnSync(...request(role, clock)));
	}
	async function concurrent(roles, clock = now) {
		writeFileSync(join(root, "input"), JSON.stringify(input));
		const results = await Promise.all(
			roles.map(
				(role) =>
					new Promise((resolve, reject) => {
						const p = spawn(...request(role, clock));
						p.stdin.end();
						let stdout = "";
						let stderr = "";
						p.stdout.setEncoding("utf8").on("data", (chunk) => {
							stdout += chunk;
						});
						p.stderr.setEncoding("utf8").on("data", (chunk) => {
							stderr += chunk;
						});
						p.on("error", reject);
						p.on("close", (status) => resolve({ status, stdout, stderr }));
					}),
			),
		);
		return results.map((child, index) => resultOf(roles[index], child));
	}
	function resultOf(role, child) {
		const unexpected = calls().filter((r) => r.key === "unexpected");
		if (unexpected.length) {
			const { github: g, snapshot } = records();
			const r = g?.machine?.sources?.[remote]?.sessions.find(
				(s) => s.orcaSessionId === O,
			);
			const file = join(root, "R", `.codex/sessions/rollout-test-${T}.jsonl`);
			const meta =
				r?.thread === T && existsSync(file)
					? JSON.parse(readFileSync(file, "utf8").split("\n")[0])
					: {};
			t.diagnostic(
				JSON.stringify({
					trace: calls().map(({ pid, ...call }) => call),
					stage: g?.stage,
					round: g?.round,
					machineRound: g?.machine?.round,
					checkpoint: snapshot?.round,
					threadMatches: r?.thread === T && g.issues?.[I]?.claim === T,
					workspaceMatches:
						r?.workspaceKey === digest(agent(2, "codex").worktreeId),
					rolloutCwdMatches:
						meta.type === "session_meta" &&
						digest(meta.payload.cwd) === r?.pathKey,
					owners: g?.lanes?.laneOwners?.[I],
					active: g?.lanes?.activeIssues,
					signals: child.stdout
						? JSON.parse(child.stdout)?.hits?.map((h) => h.source)
						: [],
				}),
			);
		}
		assert.deepEqual(unexpected, []);
		assert.ok([0, 1].includes(child.status), child.stderr);
		assert.equal(
			child.stderr
				.replace(/^.*ExperimentalWarning:.*$/gm, "")
				.replace(/^\(Use .*$/gm, "")
				.trim(),
			"",
		);
		const result = child.stdout ? JSON.parse(child.stdout) : null;
		assert.equal(
			child.status,
			(role === "supervise" ? result?.hits?.length : result?.events?.length)
				? 0
				: 1,
		);
		if (role === "supervise") assert.ok(!result?.sessions && !result?.events);
		return result;
	}
	function baseline() {
		assert.equal(run("coordinate", now - half), null);
		const snapshot = records().snapshot;
		assert.equal(snapshot.round, Math.floor(now / half) - 1);
		assert.deepEqual(
			keys().sort(),
			[
				"list:local",
				`list:${remote}`,
				...Object.keys(routes).map((key) => `gh:${key}`),
			].sort(),
		);
		writeFileSync(trace, "");
		for (const row of issues) row.labels = [{ name: "ready-for-agent" }];
		return snapshot;
	}
	return {
		root,
		dir,
		input,
		issues,
		routes,
		bind,
		records,
		run,
		baseline,
		calls,
		keys,
		count,
		concurrent,
		publish,
		reset: () => writeFileSync(trace, ""),
	};
}

function external(f, host, row, clock = now) {
	const { orcaSessionId, hostId, createdAt, agent, worktreeId } = row;
	assert.equal(
		publishOrigins({
			dir: f.dir,
			home: join(f.root, "L"),
			now: clock - 1,
			source: {
				// A separately witnessed original launch. Its provider has no
				// adopted ID, binding, worker verdict or lane information.
				readStarts: () => [
					{
						host,
						orcaSessionId,
						hostId,
						createdAt,
						agent,
						worktreeId,
						botName: "other",
						complete: true,
					},
				],
			},
		}),
		true,
	);
}

function remoteClaim(f) {
	const local = agent(1);
	const away = agent(2, "codex");
	f.input.git =
		"worktree /project-1\nHEAD " +
		"a".repeat(40) +
		"\nbranch refs/heads/main\n";
	f.input.hosts.local.agents = [local];
	f.input.hosts[remote].agents = [away];
	f.bind("R", away, T);
	f.bind("L", away, uuid(999)); // wrong machine, same O
	f.issues[0].body = provenance(T);
	return away;
}
const slots = (result) =>
	result?.sessions?.map((s) => [s.issue, s.placement]) ?? [];
const lists = (f) => [f.count("list:local"), f.count(`list:${remote}`)];
const ghReads = (f) =>
	f
		.keys()
		.filter((k) => k.startsWith("gh:"))
		.sort();

test("R3 empty supervisor first and reentry publish only M; coordinator adds G once", (t) => {
	const f = lab(t);
	const before = f.baseline();
	for (let i = 0; i < 2; i++) {
		assert.equal(f.run("supervise"), null);
		const db = f.records();
		assert.deepEqual(db.snapshot, before);
		assert.deepEqual(ghReads(f), []);
		assert.equal(db.github.machine.round, Math.floor(now / half));
		assert.equal(db.github.stage, "M");
		assert.equal(db.github.issues, undefined);
	}
	const output = f.run("coordinate");
	t.diagnostic(
		JSON.stringify({ lists: lists(f), gh: ghReads(f), slots: slots(output) }),
	);
	assert.deepEqual(slots(output), [
		[I, remote],
		[N, remote],
	]);
	assert.deepEqual(output.held, []);
	assert.deepEqual(
		ghReads(f),
		Object.keys(f.routes)
			.map((key) => `gh:${key}`)
			.sort(),
	);
	assert.deepEqual(lists(f), [1, 1]);
	assert.equal(f.keys().length, 10);
});

test("R2/R3 supervisor binds the remote thread before planning; an external claim blocks only I", (t) => {
	const f = lab(t);
	const before = f.baseline();
	const away = remoteClaim(f);
	external(f, remote, away);
	const report = f.run("supervise");
	const db = f.records();
	assert.deepEqual(db.snapshot, before);
	assert.equal(db.github.issues[I].claim, T);
	const row = db.github.lanes.sessions.find(
		(s) => s.orcaSessionId === O && s.host === remote,
	);
	assert.ok(row);
	const active = db.github.lanes.activeIssues;
	const owners = db.github.lanes.laneOwners[I];
	const initial = f.keys();
	assert.equal(db.github.stage, "G");
	assert.equal(
		db.github.machine.sources[remote].sessions.find((s) => s.key === row.key)
			.thread,
		T,
	);
	assert.equal(row.workspaceKey, digest(away.worktreeId));
	assert.deepEqual(active, [I]);
	assert.deepEqual(owners, [row.key]);
	assert.equal(f.count(`sql:${remote}`), 1);
	assert.equal(f.count("sql:local"), 0);
	const output = f.run("coordinate");
	t.diagnostic(
		JSON.stringify({
			initial,
			thread: row.thread,
			active,
			owners,
			report,
			slots: slots(output),
			held: output?.held,
		}),
	);
	assert.equal(report, null);
	assert.deepEqual(lists(f), [1, 1]);
	assert.deepEqual(
		ghReads(f),
		Object.keys(f.routes)
			.map((key) => `gh:${key}`)
			.sort(),
	);
	assert.equal(row.thread, T);
	assert.notEqual(row.thread, O);
	assert.equal(row.workspaceKey, digest(away.worktreeId));
	assert.deepEqual(active, [I]);
	assert.deepEqual(owners, [row.key]);
	assert.deepEqual(slots(output), [[N, remote]]);
	assert.deepEqual(output.held, []);
	assert.equal(f.count("sql:local"), 0);
	assert.equal(f.count("sql:evidence"), 0);
	assert.equal(f.count(`sql:${remote}`), 1);
	assert.equal(f.count(`bindings:${remote}`), 1);
	assert.equal(f.count(`probe:${O}`), 1);
});

function mutate(f, name, change) {
	const db = new DatabaseSync(join(f.dir, "coordinate/rounds.sqlite"));
	try {
		const value = f.records()[name];
		change(value);
		assert.equal(
			db
				.prepare("UPDATE records SET data=? WHERE name=?")
				.run(JSON.stringify(value), name).changes,
			1,
		);
	} finally {
		db.close();
	}
}
function observe(t, f, result) {
	t.diagnostic(
		JSON.stringify({
			lists: lists(f),
			gh: ghReads(f).length,
			slots: slots(result),
			held: result?.held,
			calls: f.calls().filter((r) => !r.key.startsWith("gh:")),
		}),
	);
}
const K = `kiro-${uuid(1)}`;
const delegation =
	"## 已定 / 不做\n- 2026-12-22 用户决定：交付协调主动推进全仓库未关闭的 Issue，不限于 #6015，按优先级和地图调度，避开已有活跃 lane 跟进的。规则在交付协调的 SOUL.md「推进哪些 Issue」，两个脚本的改动见 #6039。主会话 `" +
	K +
	"` 名下的认领（#6015 地图、#6029、#6039）交给交付协调调度，不算活跃 lane；交付协调的会话接手时按工作流 Spec §5.3 写交接评论，`Handoff-From` 填这个会话 ID。AC-11 中「未列入的地图外 Issue 出 `drift`」一句由 #6039 取代：#6036 按原文合入，#6039 合入后以它为准。";
function mapLab(t, other = false) {
	const f = lab(t, [6015, 6016, 6017, 6029, 6039]);
	f.routes["issues/6015/sub_issues?per_page=100"] = [f.issues.slice(1, 3)];
	f.baseline();
	f.issues[0].labels = [];
	for (const row of f.issues) if (row.number !== 6016) row.body = provenance(K);
	f.issues[2].body += `\n${delegation}`;
	f.input.hosts.local.agents = other ? [agent(1), agent(11)] : [agent(1)];
	assert.equal(
		f.publish(f.input.hosts.local.agents.map((s) => startRecord(s))),
		true,
	);
	return f;
}
test("R0 complete decision embedded in the real list item exempts only three claims", (t) => {
	const f = mapLab(t);
	const output = f.run("coordinate");
	observe(t, f, output);
	assert.deepEqual(
		slots(output),
		[6016, 6029, 6039].map((n) => [n, remote]),
	);
	assert.deepEqual(output.held, []);
});
test("R1 a restricted directory lookup cannot remove the local host or infer worker ownership", (t) => {
	const f = lab(t);
	f.baseline();
	const chat = {
		...agent(3, "codex"),
		worktreeId: "folder:home",
		repo: undefined,
	};
	f.input.hosts.local.agents = [chat];
	f.input.chats = [{ id: chat.orcaSessionId }];
	f.input.worktrees = [
		{
			botHome: true,
			bot: "交付协调",
			worktreeId: chat.worktreeId,
			hostId: "local",
			agents: [chat],
		},
	];
	f.bind("L", chat, uuid(303));
	f.issues[0].body = provenance(uuid(303));
	const output = f.run("coordinate");
	observe(t, f, output);
	assert.deepEqual(slots(output), [[N, remote]]);
	assert.ok(
		output.held.some(
			(h) => h.issue === I && h.reason === "ownership-unreadable",
		),
	);
	assert.ok(!output.held.some((h) => h.item === "local"));
	assert.equal(f.count("invalid-flag:--all"), 0);
	assert.equal(f.count("chats"), 0);
});
test("R2 coordinator uses each execution machine's read-only SQLite batch once", (t) => {
	const f = lab(t);
	f.baseline();
	for (const [i, machine] of [
		[1, "L"],
		[2, "R"],
		[3, "L"],
		[4, "R"],
	]) {
		const row = agent(i, "codex");
		f.input.hosts[machine === "L" ? "local" : remote].agents.unshift(row);
		f.bind(machine, row, uuid(200 + i));
		if (machine === "R") f.bind("L", row, uuid(800 + i));
	}
	f.issues[0].body = provenance(T);
	external(f, remote, agent(2, "codex"));
	const output = f.run("coordinate");
	observe(t, f, output);
	assert.deepEqual(slots(output), [[N, remote]]);
	assert.deepEqual(output.held, []);
	const queries = f.calls().filter((c) => c.key.startsWith("sql:"));
	assert.deepEqual(queries.map((c) => [c.key, c.ids.sort()]).sort(), [
		[`sql:${remote}`, [O, uuid(4)]],
		["sql:local", [uuid(1), uuid(3)]],
	]);
	assert.equal(f.count(`bindings:${remote}`), 1);
});
test("R4 target omitted after prior occupancy retains I and still admits N on R", (t) => {
	const f = lab(t);
	f.input.hosts.local.agents = [{ ...agent(1), workspace: `dev-${I}` }];
	f.baseline();
	f.input.hosts.local = {
		agents: [],
		hostScope: { hostIds: ["other"], omittedHostIds: ["local"] },
	};
	const output = f.run("coordinate");
	observe(t, f, output);
	assert.deepEqual(slots(output), [[N, remote]]);
	assert.ok(
		output.held.some((h) => h.issue === I && h.reason === "agents-unreadable"),
	);
	assert.ok(output.held.some((h) => h.item === "local"));
});
test("R5 a new unmatched owner is not proof of completion", (t) => {
	const f = lab(t);
	f.baseline();
	f.issues[0].body = provenance(K);
	const output = f.run("coordinate");
	observe(t, f, output);
	assert.deepEqual(slots(output), [[N, remote]]);
	assert.ok(
		output.held.some((h) => h.issue === I && h.reason === "session-missing"),
	);
});
test("R5 an unrelated broken binding cannot erase independent completion evidence", (t) => {
	const f = lab(t);
	f.baseline();
	f.input.hosts.local.agents = [
		{ ...agent(1), state: "done" },
		agent(2, "codex"),
	];
	f.issues[0].body = provenance(K);
	const output = f.run("coordinate");
	observe(t, f, output);
	assert.deepEqual(slots(output), [
		[I, remote],
		[N, remote],
	]);
	assert.deepEqual(output.held, []);
});
test("R6 cached derived sets cannot contradict a published, unconsumed live claim", (t) => {
	const f = lab(t);
	const previous = f.baseline();
	f.input.hosts.local.agents = [agent(1, "codex")];
	f.bind("L", f.input.hosts.local.agents[0], T);
	f.issues[0].body = provenance(T);
	external(f, "local", agent(1, "codex"));
	f.run("facts");
	const db = f.records();
	assert.deepEqual(db.github.lanes.activeIssues, [I]);
	assert.deepEqual(db.snapshot, previous);
	mutate(f, "github", (g) => {
		g.lanes.running = [];
		g.lanes.activeIssues = [];
		g.lanes.laneOwners = {};
	});
	const before = f.keys();
	const output = f.run("coordinate");
	const hit = f.run("supervise");
	observe(t, f, output);
	t.diagnostic(JSON.stringify({ hit }));
	assert.deepEqual(slots(output), []);
	assert.equal(output.held[0].item, "github-cache");
	assert.deepEqual(
		hit.hits.map((h) => h.source),
		["github-cache"],
	);
	assert.deepEqual(f.keys(), before);
	assert.deepEqual(f.records().snapshot, previous);
});

test("R2 a bound thread with no matching checkout reports remote-session and never enumerates or rebinds", (t) => {
	const f = lab(t);
	const previous = f.baseline();
	const away = remoteClaim(f);
	external(f, remote, away);
	const file = join(f.root, "R", `.codex/sessions/rollout-test-${T}.jsonl`);
	writeFileSync(
		file,
		JSON.stringify({ type: "session_meta", payload: { cwd: "/unrelated" } }) +
			"\n",
	);
	f.input.exit = { [`probe:${O}`]: 1 };
	const report = f.run("supervise");
	assert.deepEqual(report.hits, [
		{ sessionId: O, signal: "supervisor-unreadable", source: "remote-session" },
	]);
	assert.equal(f.count(`probe:${O}`), 1);
	assert.equal(f.count("git:remote"), 0);
	assert.equal(f.count("sql:evidence"), 0);
	assert.equal(f.count(`read:${remote}:${O}`), 0);
	assert.deepEqual(f.records().snapshot, previous);
	assert.deepEqual(f.records().github.lanes.activeIssues, [I]);
	const output = f.run("coordinate");
	assert.deepEqual(slots(output), [[N, remote]]);
	assert.deepEqual(output.held, []);
	assert.deepEqual(lists(f), [1, 1]);
	assert.equal(f.count(`sql:${remote}`), 1);
	assert.equal(f.count("sql:local"), 0);
	assert.deepEqual(
		ghReads(f),
		Object.keys(f.routes)
			.map((key) => `gh:${key}`)
			.sort(),
	);
});

const loop = Array.from({ length: 5 }, () => ({
	kind: "tool",
	name: "shell",
	state: "failed",
}));
const ghKeys = (f) =>
	Object.keys(f.routes)
		.map((k) => `gh:${k}`)
		.sort();
const sharedCounts = (f, local, away) => {
	assert.deepEqual(lists(f), [1, 1]);
	assert.deepEqual(
		[f.count("sql:local"), f.count(`sql:${remote}`)],
		[local, away],
	);
	assert.equal(f.count("sql:evidence"), 0);
	assert.deepEqual(ghReads(f), ghKeys(f));
	assert.equal(f.count("unexpected"), 0);
	assert.ok(
		!f
			.calls()
			.some(
				(c) =>
					c.role !== "origin" &&
					/^(?:work|worktrees|chats|receipt:)/.test(c.key),
			),
	);
};

for (const order of ["coordinate-first", "concurrent", "supervisor-first"]) {
	test(`R3 ${order} freezes the same facts; fresh entries are independent`, async (t) => {
		const f = lab(t);
		f.baseline();
		const away = remoteClaim(f);
		external(f, remote, away);
		let report;
		let plan;
		if (order === "concurrent")
			[plan, report] = await f.concurrent(["coordinate", "supervise"]);
		else if (order === "coordinate-first") {
			plan = f.run("coordinate");
			report = f.run("supervise");
		} else {
			report = f.run("supervise");
			plan = f.run("coordinate");
		}
		assert.equal(report, null);
		assert.deepEqual(slots(plan), [[N, remote]]);
		assert.deepEqual(plan.held, []);
		const frozen = f.records();
		const g = frozen.github;
		assert.deepEqual([g.machine.readAt, g.readAt], [now, now]);
		assert.deepEqual(
			[g.machine.round, g.round],
			[Math.floor(now / half), Math.floor(now / half)],
		);
		assert.deepEqual(g.lanes.activeIssues, [I]);
		assert.equal(g.machine.sources[remote].sessions[0].thread, T);
		assert.equal(
			g.machine.sources[remote].sessions[0].workspaceKey,
			digest(away.worktreeId),
		);
		assert.equal(g.lanes.laneOwners[I][0], `${remote}/local/${O}`);
		assert.equal(f.count(`probe:${O}`), 1);
		assert.equal(f.count(`read:local:${uuid(1)}`), 1);
		assert.equal(f.count(`read:${remote}:${O}`), 1);
		f.input.entries[uuid(1)] = loop;
		assert.deepEqual(
			f.run("supervise", now + 1000).hits.map((h) => [h.sessionId, h.signal]),
			[[uuid(1), "loop"]],
		);
		assert.equal(f.run("coordinate", now + 2000), null);
		assert.deepEqual(f.records(), frozen);
		assert.equal(f.count(`probe:${O}`), 2);
		assert.equal(f.count(`read:local:${uuid(1)}`), 2);
		assert.equal(f.count(`read:${remote}:${O}`), 2);
		sharedCounts(f, 0, 1);
	});
}

const X = `kiro-${uuid(11)}`;
const handoff = (from, to, id = 2) => ({
	id,
	body:
		"<!-- agent-claim:start -->\nClaimed-By-Session: " +
		to +
		"\nHandoff-From: " +
		from +
		"\n<!-- agent-claim:end -->",
	user: { id: 32, type: "User" },
	author_association: "MEMBER",
	created_at: new Date(now - 3000 + id).toISOString(),
	updated_at: new Date(now - 3000 + id).toISOString(),
});
for (const n of [6015, 6029, 6039])
	test(`R0 a final-page authorized handoff of ${n} replaces only that claim`, (t) => {
		const f = mapLab(t, true);
		const comment = handoff(K, X);
		f.routes[`issues/${n}/comments?per_page=100`] = [
			[handoff("wrong", X, 1)],
			[comment],
		];
		f.issues.find((row) => row.number === n).comments = 2;
		const plan = f.run("coordinate");
		assert.deepEqual(plan.held, []);
		assert.deepEqual(
			slots(plan),
			[6016, 6029, 6039]
				.filter((m) => m !== (n === 6015 ? 6016 : n))
				.map((m) => [m, remote]),
		);
		const g = f.records().github;
		assert.equal(g.issues[n].claim, X);
		assert.equal(g.issues[n].claimComplete, true);
		assert.equal(g.issues[n].claimPeriod, `handoff:2:${comment.created_at}`);
		assert.deepEqual(g.lanes.laneOwners[n], [`local/local/${uuid(11)}`]);
		assert.equal(f.run("supervise"), null);
		sharedCounts(f, 0, 0);
	});

test("R0 edited, untrusted, malformed and mismatched handoffs preserve the original claim period", (t) => {
	const f = mapLab(t, true);
	f.routes["issues/6029/comments?per_page=100"] = [
		[
			handoff(K.toUpperCase(), X, 1),
			{ ...handoff(K, X, 2), updated_at: new Date(now).toISOString() },
		],
		[
			{ ...handoff(K, X, 3), author_association: "NONE" },
			{ ...handoff(K, X, 4), body: handoff(K, X).body.repeat(2) },
		],
	];
	const plan = f.run("coordinate");
	const row = f.records().github.issues[6029];
	assert.equal(row.claim, K);
	assert.equal(row.claimPeriod, `provenance:${iso}`);
	assert.equal(row.claimComplete, true);
	assert.equal(
		Object.values(row.claimIgnored).reduce((a, b) => a + b, 0),
		4,
	);
	assert.deepEqual(
		slots(plan),
		[6016, 6029, 6039].map((n) => [n, remote]),
	);
	assert.deepEqual(plan.held, []);
	sharedCounts(f, 0, 0);
});

for (const mode of [
	"duplicate",
	"missing",
	"missing-id",
	"cut",
	"outside",
	"extra",
])
	test(`R0 delegation ${mode} has sentence and section boundaries`, (t) => {
		const f = mapLab(t, true);
		const original =
			"主会话 `" +
			K +
			"` 名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。";
		let body = "## 已定 / 不做\n";
		if (mode === "duplicate") {
			body += `${original}\n${original.replace(K, X)}`;
			f.issues[3].body = provenance(X);
		}
		if (mode === "missing") body += "同段没有委派句。";
		if (mode === "missing-id") body += original.replace(K, "");
		if (mode === "cut") body += original.slice(0, -1);
		if (mode === "outside") body += `其他决定。\n## 备忘\n${original}`;
		if (mode === "extra")
			body +=
				original +
				"还有 #6017。主会话 `" +
				K +
				"` 名下的认领（#6017）交给交付协调调度。\n## 备忘\n" +
				original.replace(K, X);
		f.issues[2].body = `${provenance(K)}\n${body}`;
		const report = f.run("supervise");
		const plan = f.run("coordinate");
		if (mode === "extra") {
			assert.deepEqual(
				slots(plan),
				[6016, 6029, 6039].map((n) => [n, remote]),
			);
			assert.deepEqual(plan.held, []);
			assert.equal(report, null);
		} else {
			assert.deepEqual(slots(plan), []);
			assert.deepEqual(
				plan.held.map((h) => [h.issue, h.reason]),
				[6015, 6016, 6017, 6029, 6039].map((n) => [n, "delegation-unreadable"]),
			);
			assert.deepEqual(
				report.hits.map((h) => h.source),
				["github-round"],
			);
		}
		assert.deepEqual(f.records().github.lanes.laneOwners[6017], [
			`local/local/${uuid(1)}`,
		]);
		sharedCounts(f, 0, 0);
	});

test("R0 a running owner's closed PR still blocks its delegated issue alone", (t) => {
	const f = mapLab(t);
	addPull(f, 6100, 6029, K, "closed");
	const plan = f.run("coordinate");
	assert.deepEqual(slots(plan), [
		[6016, remote],
		[6039, remote],
	]);
	assert.deepEqual(plan.held, []);
	assert.ok(f.records().github.lanes.activeIssues.includes(6029));
	assert.equal(f.records().github.lanes.laneOwners[6029], undefined);
	sharedCounts(f, 0, 0);
});

test("R6 an older snapshot without lanes retains top-level occupied workspaces through consecutive outages", (t) => {
	const f = lab(t);
	f.input.hosts.local.agents = [{ ...agent(1), workspace: `dev-${I}` }];
	f.baseline();
	mutate(f, "snapshot", (snapshot) => {
		delete snapshot.lanes;
	});
	f.input.fail["list:local"] = "unavailable";
	for (const clock of [now, now + half]) {
		if (clock !== now) f.reset();
		const plan = f.run("coordinate", clock);
		assert.deepEqual(slots(plan), clock === now ? [[N, remote]] : []);
		assert.ok(
			plan.held.some((h) => h.issue === I && h.reason === "agents-unreadable"),
		);
		assert.ok(f.records().snapshot.workspaces.local.includes(`dev-${I}`));
		sharedCounts(f, 0, 0);
	}
	f.reset();
	f.input.fail = {};
	f.input.hosts.local.agents[0].state = "done";
	assert.deepEqual(slots(f.run("coordinate", now + 2 * half)), [[I, remote]]);
	sharedCounts(f, 0, 0);
});

test("two PRs share head, job and supplemental reads through concurrent scans and local re-entry", async (t) => {
	const f = lab(t);
	f.baseline();
	for (const [number, primary] of [
		[6100, I],
		[6101, N],
	]) {
		addPull(f, number, primary);
		f.routes[`pulls/${number}/files?per_page=100`] = [
			[{ filename: "unrelated", additions: 1, status: "modified" }],
		];
		f.routes[`pulls/${number}/commits?per_page=100`] = [
			[{ sha: head, commit: { message: "PRIVATE", committer: { date: iso } } }],
		];
		f.input.hosts.local.agents.push({
			...agent(number),
			workspace: `dev-${primary}`,
		});
	}
	f.routes[ci] = [
		{
			total_count: 1,
			workflow_runs: [
				{
					id: 833,
					head_sha: head,
					head_repository: repository,
					pull_requests: [],
					run_attempt: 1,
					status: "completed",
					conclusion: "failure",
					created_at: iso,
					updated_at: iso,
				},
			],
		},
	];
	f.routes["actions/runs/833/jobs?filter=all&per_page=100"] = [
		{
			total_count: 1,
			jobs: [
				{
					name: "PRIVATE",
					run_id: 833,
					head_sha: head,
					run_attempt: 1,
					conclusion: "failure",
				},
			],
		},
	];
	const [plan, report] = await f.concurrent(["coordinate", "supervise"]);
	assert.equal(plan, null);
	assert.equal(report, null);
	assert.equal(f.run("supervise"), null);
	assert.equal(f.run("coordinate"), null);
	sharedCounts(f, 0, 0);
	for (const n of [6100, 6101]) {
		assert.equal(f.count(`review:${n}`), 1);
		assert.equal(f.count(`read:local:${uuid(n)}`), 2);
	}
	assert.doesNotMatch(
		JSON.stringify(f.records()),
		/PRIVATE|unrelated|\/project-|worktreeId|feature\//,
	);
});

for (const failure of ["HTTP 401", "rate limit exceeded"])
	test(
		"shared failed " +
			failure +
			" stops the current GitHub round on the first key",
		(t) => {
			const f = lab(t);
			f.baseline();
			f.input.hosts.local.agents = [agent(1)];
			f.input.fail[`gh:${open}`] = failure;
			const report = f.run("supervise");
			assert.deepEqual(
				report.hits.map((h) => h.source),
				["github-round"],
			);
			const plan = f.run("coordinate");
			assert.ok(plan.held.every((h) => h.reason === "github-auth-or-quota"));
			assert.deepEqual(slots(plan), []);
			assert.deepEqual(ghReads(f), [`gh:${open}`]);
			assert.deepEqual(lists(f), [1, 1]);
		},
	);

const repository = {
	id: 7,
	full_name: "AgoraIO-Extensions/agent-infra",
	fork: false,
};
const head = "a".repeat(40);
const ci =
	"actions/workflows/ci.yml/runs?event=pull_request&head_sha=" +
	head +
	"&per_page=100";
function addPull(f, number, primary, owner, state = "open") {
	const row = {
		...issue(number),
		state,
		labels: [{ name: "agent:codex" }],
		head: { ref: `feature/${number}`, repo: repository, sha: head },
		base: { repo: repository },
		body: `Refs #${primary}${owner ? `\n${provenance(owner)}` : ""}`,
		draft: false,
		merged_at: null,
		updated_at: new Date(now).toISOString(),
	};
	if (state === "closed") f.routes[closed].push(row);
	else {
		f.routes["pulls?state=open&per_page=100"][0].push(row);
		f.routes[`issues/${number}/comments?per_page=100`] = [[]];
		f.routes[`reviews:${number}`] = [
			{ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } },
		];
		f.routes[ci] = [{ total_count: 0, workflow_runs: [] }];
	}
	return row;
}

function interrupt(f, stage) {
	const file = join(f.dir, "coordinate/rounds.sqlite");
	const change = (statement) => {
		const db = new DatabaseSync(file);
		try {
			db.exec(statement);
		} finally {
			db.close();
		}
	};
	const when =
		stage === "snapshot"
			? "NEW.name='snapshot'"
			: "NEW.name='github' AND json_extract(NEW.data,'$.stage')='" +
				stage +
				"'";
	change(
		"CREATE TRIGGER crash BEFORE INSERT ON records WHEN " +
			when +
			" BEGIN SELECT RAISE(ABORT,'interrupted'); END",
	);
	return () => change("DROP TRIGGER crash");
}

for (const stage of ["M", "G"])
	test(`R6 unresolved ${stage} publication never replays external work`, (t) => {
		const f = lab(t);
		const before = f.baseline();
		f.input.hosts.local.agents = [agent(1)];
		f.input.entries[uuid(1)] = [
			{
				kind: "tool",
				name: "shell",
				command: "git stash",
				state: "completed",
			},
		];
		const repair = interrupt(f, stage);
		const stopped = f.run("coordinate");
		assert.deepEqual(stopped.held, [
			{ item: "coordinate", reason: "state-unreadable" },
		]);
		repair();
		const calls = f.keys();
		const failure = stage === "M" ? "github-cache" : "github";
		assert.deepEqual(f.run("coordinate").held, [
			{ item: failure, reason: "cache-unreadable" },
		]);
		assert.deepEqual(f.keys(), calls);
		const hits = f.run("supervise").hits;
		assert.deepEqual(
			hits.map((h) => h.source ?? h.signal),
			stage === "M" ? [failure] : [failure, "overreach"],
		);
		assert.deepEqual(lists(f), [1, 1]);
		assert.deepEqual(ghReads(f), stage === "M" ? [] : ghKeys(f));
		assert.equal(f.count(`read:local:${uuid(1)}`), Number(stage === "G"));
		assert.deepEqual(f.records().snapshot, before);
		f.reset();
		assert.deepEqual(slots(f.run("coordinate", now + half)), [
			[I, remote],
			[N, remote],
		]);
		sharedCounts(f, 0, 0);
	});

test("R6 a failed checkpoint after shared-head PR decisions retries only its write", (t) => {
	const f = lab(t);
	const before = f.baseline();
	addPull(f, 6100, I);
	addPull(f, 6101, N);
	const repair = interrupt(f, "snapshot");
	assert.equal(f.run("coordinate").held[0].item, "coordinate");
	repair();
	assert.deepEqual(f.records().snapshot, before);
	assert.equal(f.records().github.stage, "G");
	assert.deepEqual(
		f
			.keys()
			.filter((k) => k.startsWith("review:"))
			.sort(),
		["review:6100", "review:6101"],
	);
	sharedCounts(f, 0, 0);
	const beforeRetry = f.keys();
	const recovered = f.run("coordinate");
	assert.deepEqual(recovered.held, []);
	assert.deepEqual(
		recovered.sessions.map((s) => s.pr),
		[6100, 6101],
	);
	assert.equal(f.run("coordinate"), null);
	assert.equal(f.run("supervise"), null);
	assert.deepEqual(f.keys(), beforeRetry);
	assert.deepEqual(
		f.run("coordinate", now - half).held.map((h) => h.item),
		["github-cache"],
	);
	assert.deepEqual(f.keys(), beforeRetry);
	assert.equal(f.records().snapshot.round, Math.floor(now / half));
});

test("R6 one damaged CI object leaves its neighbor and independent local evidence usable", (t) => {
	const f = lab(t);
	const before = f.baseline();
	f.input.hosts.local.agents = [agent(1)];
	f.input.entries[uuid(1)] = loop;
	addPull(f, 6100, I);
	f.run("facts");
	assert.deepEqual(f.records().snapshot, before);
	mutate(f, "github", (g) => {
		g.pulls[6100].ci = [{ id: 12, head: "bad" }];
	});
	const hits = f.run("supervise").hits;
	assert.deepEqual(
		hits.map((h) => h.source ?? h.signal),
		["github-round", "loop"],
	);
	assert.deepEqual(hits[0].prs, [6100]);
	const plan = f.run("coordinate");
	assert.deepEqual(slots(plan), [[N, remote]]);
	assert.deepEqual(
		plan.held.map((h) => [h.item, h.issue]),
		[["pr:6100", I]],
	);
	assert.equal(f.count("review:6100"), 0);
	sharedCounts(f, 0, 0);
});

for (const mode of [
	"remote",
	"selector",
	"truncated",
	"wrong-host",
	"failure",
	"missing-host",
	"unrelated",
	"broken-row",
	"repo-less",
]) {
	test(
		"R4 target coverage " +
			mode +
			" preserves good sessions and known occupancy",
		(t) => {
			const f = lab(t);
			const host = mode === "remote" ? remote : "local";
			const dev = { ...agent(1), workspace: `dev-${I}` };
			f.input.hosts[host].agents = [dev];
			f.baseline();
			const source = f.input.hosts[host];
			const healthy = ["unrelated", "repo-less"].includes(mode);
			const loopExpected = mode === "broken-row" || mode === "repo-less";
			if (mode === "remote")
				source.hostScope = { hostIds: ["other"], omittedHostIds: ["local"] };
			if (mode === "selector")
				source.hostScope.omittedHostSelectors = [{ hostId: "local" }];
			if (mode === "truncated") source.truncated = true;
			if (mode === "failure") source.ok = false;
			if (mode === "missing-host") source.hostScope.hostIds = ["other"];
			if (mode === "unrelated") source.hostScope.omittedHostIds = ["other"];
			if (mode === "repo-less") {
				delete dev.repo;
				f.input.git =
					"worktree /project-1\nHEAD " +
					"b".repeat(40) +
					"\nbranch refs/heads/main\n";
			} else if (mode === "broken-row") source.agents = [null, dev];
			else if (mode === "wrong-host")
				source.agents = [{ ...dev, hostId: "other" }];
			else source.agents = [];
			f.input.entries[dev.orcaSessionId] = loop;
			const report = f.run("supervise");
			const plan = f.run("coordinate");
			assert.deepEqual(
				(report?.hits ?? []).map((h) => h.source ?? h.signal),
				[
					...(healthy ? [] : [host === "local" ? "orca-list" : "remote-list"]),
					...(loopExpected ? ["loop"] : []),
				],
			);
			assert.deepEqual(
				slots(plan),
				mode === "unrelated"
					? [
							[I, remote],
							[N, remote],
						]
					: [[N, host === remote ? "local" : remote]],
			);
			if (healthy) assert.deepEqual(plan.held, []);
			else {
				assert.ok(
					plan.held.some(
						(h) => h.item === host && h.reason === "agents-unreadable",
					),
				);
				assert.ok(
					plan.held.some(
						(h) => h.issue === I && h.reason === "agents-unreadable",
					),
				);
				assert.ok(!plan.held.some((h) => h.issue === N));
			}
			assert.equal(f.count("git:local"), Number(loopExpected));
			assert.equal(
				f.count(`read:local:${dev.orcaSessionId}`),
				Number(loopExpected),
			);
			sharedCounts(f, 0, 0);
		},
	);
}

test("both lists offline leave zero candidates, two independent cooldowns and one queued neighbor", (t) => {
	const f = lab(t);
	const previous = f.baseline();
	f.issues[0].body = provenance(K);
	f.input.fail = { "list:local": "down", [`list:${remote}`]: "down" };
	const outage = f.run("supervise");
	assert.deepEqual(
		outage.hits.map((h) => h.source),
		["orca-list", "remote-list"],
	);
	assert.equal(f.run("supervise"), null);
	assert.deepEqual(f.keys(), ["list:local", `list:${remote}`]);
	assert.deepEqual(f.records().github.lanes.hosts, {});
	assert.deepEqual(f.records().snapshot, previous);
	const plan = f.run("coordinate");
	assert.deepEqual(slots(plan), [[N, "queue"]]);
	assert.ok(plan.held.some((h) => h.issue === I));
	sharedCounts(f, 0, 0);
	f.reset();
	assert.equal(f.run("supervise", now + half), null);
	assert.deepEqual(ghReads(f), []);
	assert.equal(f.run("coordinate", now + half).sessions.length, 0);
	sharedCounts(f, 0, 0);
	f.reset();
	f.input.fail = {};
	f.input.hosts.local.agents = [{ ...agent(1), state: "done" }];
	const resumed = f.run("coordinate", now + 2 * half);
	assert.deepEqual(slots(resumed), [
		[I, remote],
		[N, remote],
	]);
	assert.equal(f.run("coordinate", now + 2 * half), null);
	assert.equal(f.run("supervise", now + 2 * half), null);
	sharedCounts(f, 0, 0);
});

test("R4 independent remote outage, failed sub-issues page and local evidence across Shanghai midnight", (t) => {
	const f = lab(t);
	f.baseline();
	const s = agent(3, "codex");
	f.bind("L", s, uuid(303));
	f.input.hosts.local.agents = [s];
	f.input.entries[s.orcaSessionId] = loop;
	f.input.fail = {
		[`list:${remote}`]: "unavailable",
		[`gh:issues/${I}/sub_issues?per_page=100`]: "unavailable",
	};
	const report = f.run("supervise");
	assert.deepEqual(
		report.hits.map((h) => h.source ?? h.signal),
		["remote-list", "github-round", "loop"],
	);
	assert.deepEqual(slots(f.run("coordinate")), [[N, "local"]]);
	sharedCounts(f, 1, 0);
	f.reset();
	f.input.fail = {};
	const recovered = f.run("coordinate", now + half);
	assert.deepEqual(slots(recovered), [[I, remote]]);
	assert.equal(f.run("supervise", now + half), null);
	sharedCounts(f, 1, 0);
});

const rootIssue = 6060;
const receiptKey = `receipt:${remote}:D0`;
function workerMap(t, mode) {
	const f = lab(t, [rootIssue, I, N, 6063]);
	f.routes[`issues/${rootIssue}/sub_issues?per_page=100`] = [
		f.issues.slice(1, 3),
	];
	f.baseline();
	f.issues[0].labels = [];
	const away = agent(2, "codex");
	if (mode === "dev") away.workspace = `dev-${I}`;
	if (mode === "review" || mode === "pr") {
		addPull(f, 6100, I, mode === "pr" ? T : null, "closed");
		if (mode === "review") {
			away.workspace = "review-6100";
			f.routes["pulls/6100/commits?per_page=100"] = [[]];
			f.routes["pulls/6100/files?per_page=100"] = [[]];
			f.routes[ci] = [{ total_count: 0, workflow_runs: [] }];
		}
	}
	f.input.hosts[remote].agents = [away];
	f.bind("R", away, T);
	f.issues[0].body = provenance(T);
	const start = startRecord(away, remote, coordinator, "D0");
	const starts = [start];
	const worker = receipt(away);
	const dispatch = { dispatchId: "D0", server: remote };
	f.input.work = {
		ok: true,
		result: { botName: coordinator, items: [dispatch], workspaces: [] },
	};
	f.input.receipts = { D0: { ok: true, result: worker } };
	if (mode === "chat" || mode === "both") {
		const chat = { ...agent(3), worktreeId: "folder:home", repo: undefined };
		f.input.hosts.local.agents.push(chat);
		starts.push(startRecord(chat, "local", coordinator));
		const path = join(f.root, "L", ".orca", "bots", "origin");
		mkdirSync(path, { recursive: true });
		writeFileSync(
			join(path, "bot.json"),
			JSON.stringify({ name: coordinator }),
		);
		f.input.chats = [{ id: chat.orcaSessionId }];
		f.input.worktrees = [
			{
				path,
				botHome: true,
				bot: coordinator,
				worktreeId: chat.worktreeId,
				hostId: "local",
				agents: [{ orcaSessionId: chat.orcaSessionId }],
			},
		];
		if (mode === "chat")
			f.issues[0].body = provenance(`kiro-${chat.orcaSessionId}`);
	}
	if (mode === "other") start.botName = "other";
	if (mode === "missing")
		f.input.work.result.items = [{ id: "D0", server: remote }];
	if (mode === "forwarded") worker.observation.exactWorker = false;
	if (mode === "denied") f.input.fail[receiptKey] = "denied";
	if (mode === "rejected") f.input.receipts.D0.ok = false;
	if (mode === "wrong-machine") dispatch.server = "local";
	if (mode === "truncated") f.input.work.result.truncated = true;
	if (mode === "switched") start.orcaSessionId = uuid(88);
	if (mode === "reopened") start.createdAt--;
	if (mode === "multiple") f.input.work.result.items.push({ ...dispatch });
	if (mode === "missing-source") start.complete = false;
	if (mode === "chain") {
		start.followUps = ["D1", "D2", "D3"];
		for (const [i, id] of start.followUps.entries()) {
			const link = receipt(away, id);
			link.dispatch.followUpOf = `D${i}`;
			link.terminalResource.originDispatchId = i === 0 ? "D0" : "D2";
			f.input.receipts[id] = { ok: true, result: link };
		}
	}
	assert.equal(f.publish(starts), true);
	assert.equal(f.publish(starts), false);
	return f;
}

for (const mode of [
	"both",
	"chat",
	"worker",
	"dev",
	"review",
	"pr",
	"other",
	"chain",
	"missing",
	"forwarded",
	"denied",
	"rejected",
	"wrong-machine",
	"truncated",
	"switched",
	"reopened",
	"multiple",
	"missing-source",
]) {
	test(`R1 projected origin ${mode} is isolated from the prechecks`, (t) => {
		const f = workerMap(t, mode);
		const chat = mode === "chat" || mode === "both";
		const occupied = ["dev", "review", "pr"].includes(mode);
		const ours = chat || occupied || ["worker", "chain"].includes(mode);
		const unknown = !ours && mode !== "other";
		const report = f.run("supervise");
		const published = f.records().github;
		const plan = f.run("coordinate");
		assert.equal(f.run("coordinate"), null);
		assert.deepEqual(
			slots(plan),
			[...(ours ? (occupied ? [N] : [I, N]) : []), 6063].map((n) => [
				n,
				remote,
			]),
		);
		assert.deepEqual(
			plan.held.map((h) => [h.issue, h.reason]),
			unknown ? [rootIssue, I, N].map((n) => [n, "ownership-unreadable"]) : [],
		);
		assert.deepEqual(
			report?.hits.map((h) => [h.sessionId, h.source]) ?? [],
			unknown ? [[O, "ownership"]] : [],
		);
		assert.equal(
			published.lanes.coordinatorWorkers.includes(`${remote}/local/${O}`),
			ours,
		);
		assert.equal(published.lanes.coordinatorSessions.length, Number(chat));
		assert.equal(
			f.count("work"),
			Number(!["other", "missing-source"].includes(mode)),
		);
		const hit = ![
			"other",
			"missing",
			"wrong-machine",
			"truncated",
			"multiple",
			"missing-source",
		].includes(mode);
		assert.equal(f.count(receiptKey), Number(hit));
		if (mode === "chain")
			for (const id of ["D1", "D2", "D3"])
				assert.equal(f.count(`receipt:${remote}:${id}`), 1);
		assert.equal(f.count("chats"), Number(chat));
		assert.equal(f.count("worktrees"), Number(chat));
		assert.equal(f.count(`probe:${O}`), 1);
		assert.equal(f.count(`read:${remote}:${O}`), 1);
		assert.doesNotMatch(
			JSON.stringify(f.records()),
			/\.orca|\/project-|botHome|structured:|D0|originDispatchId|terminalResource|PRIVATE/,
		);
		sharedCounts(f, 0, 1);
	});
}

for (const mode of [
	"missing",
	"duplicate",
	"host",
	"provider",
	"workspace",
	"malformed",
	"batch",
	"unknown-origin",
]) {
	test(`R2/R3 ${mode} isolates one remote association in either order`, (t) => {
		for (const first of ["supervise", "coordinate"]) {
			const f = lab(t);
			f.baseline();
			const row = agent(2, "codex");
			f.input.hosts.local.agents = [agent(1)];
			f.input.hosts[remote].agents = [row];
			f.issues[0].body = provenance(T);
			f.bind("L", row, T);
			const fields = {
				host: {
					location: { workspaceId: row.worktreeId, executionHostId: "other" },
				},
				workspace: {
					location: { workspaceId: "unrelated", executionHostId: "local" },
				},
				provider: { provider: "kiro" },
				malformed: { createdAt: 0 },
			};
			f.bind(
				"R",
				mode === "missing" ? agent(7, "codex") : row,
				T,
				fields[mode],
			);
			if (mode === "duplicate") f.bind("R", row, uuid(203));
			if (mode === "batch")
				f.input.fail[`bindings:${remote}`] = "synthetic failure";
			if (mode !== "unknown-origin") external(f, remote, row);
			const start = f.run(first);
			const end = f.run(first === "coordinate" ? "supervise" : "coordinate");
			const [report, plan] =
				first === "supervise" ? [start, end] : [end, start];
			const source =
				mode === "unknown-origin"
					? "ownership"
					: mode === "batch"
						? "orca-db"
						: "orca-binding";
			assert.deepEqual(
				report.hits.map((h) => [h.sessionId, h.source]),
				[[O, source]],
			);
			assert.deepEqual(slots(plan), [[N, remote]]);
			assert.deepEqual(plan.held, [
				{
					item: `issue:${I}`,
					issue: I,
					reason:
						mode === "unknown-origin"
							? "ownership-unreadable"
							: "binding-unreadable",
					source,
					sessionId: O,
				},
			]);
			assert.equal(f.count(`bindings:${remote}`), 1);
			assert.equal(
				f.count(`read:${remote}:${O}`),
				Number(mode === "unknown-origin"),
			);
			assert.equal(f.count(`probe:${O}`), Number(mode === "unknown-origin"));
			assert.equal(
				f.records().github.lanes.sessions.find((s) => s.orcaSessionId === O)
					.thread,
				mode === "unknown-origin" ? T : null,
			);
			sharedCounts(f, 0, Number(mode !== "batch"));
		}
	});
}

for (const mode of ["opener", "related", "inherited", "self", "unknown"])
	test(`R3 effective remote claim versus ${mode} PR evidence`, (t) => {
		const f = lab(t);
		f.baseline();
		const away = remoteClaim(f);
		if (mode !== "unknown") external(f, remote, away);
		f.input.hosts.local.agents[0].title = `Issue #${I}`;
		const pr = addPull(
			f,
			6100,
			I,
			mode === "related" ? null : mode === "self" ? T : K,
		);
		pr.created_at = new Date(
			now - (mode === "inherited" ? 120000 : 1000),
		).toISOString();
		f.routes["pulls/6100/commits?per_page=100"] = [
			[
				{
					sha: head,
					commit: {
						message: "no author",
						committer: { date: new Date(now).toISOString() },
					},
				},
			],
		];
		f.routes["pulls/6100/files?per_page=100"] = [[]];
		const report = f.run("supervise");
		const additional = [];
		const findings = [];
		const api = supervisorGitHub(
			(...args) => {
				additional.push(args);
				throw new Error();
			},
			f.dir,
			now,
			findings,
			join(f.root, "L"),
		);
		assert.deepEqual(additional, []);
		assert.equal(api.active(I, `${remote}/local/${O}`), false);
		assert.equal(api.active(I, `local/local/${uuid(1)}`), mode !== "unknown");
		assert.deepEqual(
			report?.hits.map((h) => [h.signal, h.sessionId, h.source]) ?? [],
			mode === "opener"
				? [["drift", uuid(1), undefined]]
				: mode === "unknown"
					? [["supervisor-unreadable", O, "ownership"]]
					: [],
		);
		const plan = f.run("coordinate");
		assert.deepEqual(slots(plan), [[N, remote]]);
		assert.deepEqual(
			plan.held.map((h) => h.issue),
			mode === "unknown" ? [I] : [],
		);
		assert.equal(f.count("review:6100"), 1);
		sharedCounts(f, 0, 1);
	});

for (const kind of ["issue", "closed-pr"])
	test(
		"R5 " +
			kind +
			" keeps a prior association over two gaps until matching completion",
		(t) => {
			const f = lab(t);
			f.baseline();
			const away = remoteClaim(f);
			if (kind === "closed-pr") {
				f.issues[0].body = "";
				addPull(f, 6100, I, T, "closed");
			} else external(f, remote, away);
			const planned = f.run("coordinate");
			assert.deepEqual(slots(planned), [[N, remote]]);
			assert.deepEqual(planned.held, []);
			assert.equal(f.run("supervise"), null);
			const ref = kind === "issue" ? `issue:${I}` : "pr:6100";
			const prior = f.records().snapshot.lanes.associations[ref];
			assert.equal(prior.key, `${remote}/local/${O}`);
			sharedCounts(f, 0, 1);
			f.input.hosts[remote].agents = [];
			f.routes[closed] = [];
			for (const step of [1, 2]) {
				f.reset();
				const clock = now + step * half;
				const report = f.run("supervise", clock);
				assert.deepEqual(
					report?.hits.map((h) => h.source) ?? [],
					step === 1 ? ["lane"] : [],
				);
				const held = f.run("coordinate", clock);
				assert.deepEqual(slots(held), []);
				assert.deepEqual(
					held.held.map((h) => [h.issue, h.reason]),
					[[I, "session-missing"]],
				);
				assert.deepEqual(f.records().snapshot.lanes.associations[ref], prior);
				sharedCounts(f, 0, 0);
			}
			f.reset();
			f.input.hosts[remote].agents = [{ ...away, state: "done" }];
			const result = f.run("coordinate", now + 3 * half);
			assert.deepEqual(slots(result), [[I, remote]]);
			assert.deepEqual(result.held, []);
			assert.equal(f.run("supervise", now + 3 * half), null);
			assert.equal(f.count(`probe:${O}`), 0);
			sharedCounts(f, 0, 1);
			f.reset();
			assert.equal(f.run("coordinate", now + 4 * half), null);
			sharedCounts(f, 0, 1);
		},
	);

test("R5 independent completion and unrelated binding failure have separate effects", (t) => {
	const f = lab(t);
	f.baseline();
	f.input.hosts.local.agents = [
		{ ...agent(1), state: "done" },
		agent(2, "codex"),
	];
	f.bind("L", agent(4, "codex"), uuid(204));
	f.issues[0].body = provenance(K);
	const hit = f.run("supervise");
	assert.deepEqual(hit.hits, [
		{ sessionId: O, source: "orca-binding", signal: "supervisor-unreadable" },
	]);
	assert.deepEqual(ghReads(f), []);
	const plan = f.run("coordinate");
	assert.deepEqual(slots(plan), [
		[I, remote],
		[N, remote],
	]);
	assert.deepEqual(plan.held, []);
	assert.equal(f.count(`read:local:${O}`), 0);
	sharedCounts(f, 1, 0);
	f.reset();
	assert.equal(f.run("coordinate", now + half), null);
	assert.equal(f.run("supervise", now + half), null);
	sharedCounts(f, 1, 0);
});

test("R2 both hosts bind only exact positive safe JSON timestamps within one mixed batch each", (t) => {
	const f = lab(t);
	f.baseline();
	const cases = [
		["1", 1],
		["1797930000000.0", 1797930000000],
		["1.79793e12", 1797930000000],
		["9007199254740991.0", Number.MAX_SAFE_INTEGER],
		[undefined],
		["null"],
		["true"],
		["false"],
		['"1797930000000"'],
		["0"],
		["-1"],
		["-0.0"],
		["1797930000000.5"],
		// These fractions would round to safe integers if converted first.
		["1797930000000.00001"],
		["9007199254740991.1"],
		["1e999"],
		["-1e999"],
		["9007199254740992"],
		["9007199254740992.0"],
		["12300e-2", 123],
	];
	const expected = new Map();
	for (const [host, machine, base] of [
		["local", "L", 100],
		[remote, "R", 200],
	]) {
		for (const [index, [token, ms]] of cases.entries()) {
			const row = agent(base + index, "codex");
			const thread = uuid(1000 + base + index);
			f.input.hosts[host].agents.push(row);
			// Preserve the original JSON number, including its decimal scale.
			f.bind(machine, row, thread, {
				createdAt: token === undefined ? undefined : JSON.rawJSON(token),
			});
			expected.set(
				row.orcaSessionId,
				ms === undefined ? [null, null, "orca-binding"] : [ms, thread, null],
			);
		}
	}
	const plan = f.run("coordinate");
	assert.deepEqual(slots(plan), [
		[I, remote],
		[N, remote],
	]);
	assert.deepEqual(plan.held, []);
	const sources = f.records().github.machine.sources;
	for (const host of ["local", remote]) {
		assert.equal(sources[host].sessions.length, cases.length);
		for (const s of sources[host].sessions)
			assert.deepEqual(
				[s.createdAt, s.thread, s.bindingError],
				expected.get(s.orcaSessionId),
				s.key,
			);
		const [batch] = f.calls().filter((call) => call.key === `sql:${host}`);
		assert.deepEqual(
			batch.ids,
			f.input.hosts[host].agents.map((s) => s.orcaSessionId),
		);
	}
	assert.equal(f.count(`bindings:${remote}`), 1);
	sharedCounts(f, 1, 1);
});

test("R2 mixed batch keeps two trusted rows when one sibling binding is invalid", (t) => {
	const f = lab(t, [I, N, 6063, 6064]);
	f.baseline();
	const local = agent(1, "codex");
	const first = agent(2, "codex");
	const second = agent(3, "codex");
	f.input.hosts.local.agents = [local];
	f.input.hosts[remote].agents = [second, first];
	f.bind("L", local, uuid(201));
	f.bind("L", first, uuid(291));
	f.bind("L", second, uuid(292));
	f.bind("R", first, T);
	f.bind("R", second, uuid(203), { provider: "kiro" });
	f.issues[0].body = provenance(T);
	f.issues[2].body = provenance(uuid(201));
	f.issues[3].body = provenance(uuid(203));
	assert.equal(
		f.publish([
			startRecord(local),
			startRecord(first, remote),
			startRecord(second, remote),
		]),
		true,
	);
	const plan = f.run("coordinate");
	assert.deepEqual(slots(plan), [[N, remote]]);
	assert.deepEqual(
		plan.held.map((h) => [h.issue, h.source, h.sessionId]),
		[[6064, "orca-binding", uuid(3)]],
	);
	assert.deepEqual(f.records().github.lanes.activeIssues, [I, 6063]);
	const report = f.run("supervise");
	assert.deepEqual(
		report.hits.map((h) => [h.source, h.sessionId]),
		[["orca-binding", uuid(3)]],
	);
	assert.deepEqual(
		f
			.calls()
			.filter((c) => c.key.startsWith("sql:"))
			.map((c) => [c.key, c.ids.sort()]),
		[
			["sql:local", [uuid(1)]],
			[`sql:${remote}`, [O, uuid(3)]],
		],
	);
	assert.equal(f.count(`probe:${O}`), 1);
	assert.equal(f.count(`probe:${uuid(3)}`), 0);
	assert.equal(f.count(`read:${remote}:${uuid(3)}`), 0);
	assert.equal(f.count(`read:local:${uuid(1)}`), 1);
	sharedCounts(f, 1, 1);
});

test("R1 publishing the next slot before either reader preserves only the current slot's prior proof", (t) => {
	const f = lab(t);
	f.baseline();
	const away = remoteClaim(f);
	external(f, remote, away);
	assert.equal(f.publish([], now + half), true);
	assert.equal(f.run("supervise"), null);
	assert.deepEqual(f.records().github.lanes.activeIssues, [I]);
	const plan = f.run("coordinate");
	assert.deepEqual(slots(plan), [[N, remote]]);
	assert.deepEqual(plan.held, []);
	sharedCounts(f, 0, 1);
	f.reset();
	const next = f.run("coordinate", now + half);
	assert.ok(
		next.held.some((h) => h.issue === I && h.reason === "ownership-unreadable"),
	);
	assert.deepEqual(f.records().github.lanes.activeIssues, []);
	assert.deepEqual(slots(next), []);
	sharedCounts(f, 0, 1);
});
