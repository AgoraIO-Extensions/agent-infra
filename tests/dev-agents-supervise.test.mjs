import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import {
	coordinateCheck,
	readCachedLanes,
	readGitHubRound,
	readMachineRound,
} from "../scripts/dev-agents/coordinate-check.mjs";
import { supervise } from "../scripts/dev-agents/supervise.mjs";
import { github as superviseGithub } from "../scripts/dev-agents/supervise-github.mjs";

import {
	coordinator,
	publish,
	receipt,
	startRecord,
} from "./support/dev-agents-origin-fixture.mjs";

const now = Date.parse("2026-12-22T15:00:00Z");
const hour = 3_600_000;
const remote = "10.90.0.129";
const repository = {
	id: 13,
	full_name: "AgoraIO-Extensions/agent-infra",
	fork: false,
};
const trusted = {
	user: { type: "User", id: 17 },
	author_association: "MEMBER",
};
const child = (number, updated_at) => ({
	...trusted,
	number,
	state: "open",
	body: "",
	created_at: new Date(now - 12 * hour).toISOString(),
	updated_at,
	repository_url: "https://api.github.com/repos/AgoraIO-Extensions/agent-infra",
	labels: [],
	issue_dependencies_summary: { blocked_by: 0 },
});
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
		remoteAgents: [],
		worktrees: [],
		entries: [],
		calls: [],
		requestCounts: new Map(),
		byNumber: new Map(),
		openPages: null,
		children: new Map(),
		comments: new Map(),
		override: new Map(),
		pages: {
			"issues/6015/sub_issues": [[]],
			pulls: [[]],
			"issues/6015": {
				...child(6015, new Date(now).toISOString()),
				body: "### 既有决定与执行边界\n- #6019 可以并发继续，前提是不影响其他任务。\n\n### 后续优化\n",
			},
			"actions/workflows/deploy-pilot.yml/runs": [
				{ total_count: 0, workflow_runs: [] },
			],
		},
		git:
			"worktree /project\nHEAD " +
			"a".repeat(40) +
			"\nbranch refs/heads/main\n",
	};
	const requestKey = (value) => {
		const input = String(value);
		return input.replace(/^https?:\/\/[^/]+\//, "");
	};
	const issueList = () => {
		if (data.openPages) return data.openPages;
		const rows = [];
		for (const page of data.pages["issues/6015/sub_issues"] ?? [])
			for (const row of page ?? []) if (row?.state === "open") rows.push(row);
		for (const row of data.byNumber.values())
			if (
				row?.state === "open" &&
				!rows.some((item) => item.number === row.number)
			)
				rows.push(row);
		return rows;
	};
	function run(bin, args, input) {
		data.calls.push([bin, ...args]);
		if (bin === "ssh") return data.ssh(args, input);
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
			if (args[1] === "list") {
				const agents = args.includes(remote) ? data.remoteAgents : data.agents;
				if (agents instanceof Error) throw agents;
				return JSON.stringify({
					ok: true,
					result: {
						hostScope: { hostIds: ["local"], omittedHostIds: [] },
						agents,
					},
				});
			}
			if (args[1] === "read")
				return JSON.stringify({ ok: true, result: { entries: data.entries } });
		}
		if (
			args.slice(0, 3).join(" ") === "bot item list" &&
			args.includes("独立评审") &&
			args.includes(
				"https://github.com/AgoraIO-Extensions/agent-infra/pull/6050",
			)
		)
			return JSON.stringify({
				ok: true,
				result: { botName: "独立评审", botId: "review-bot", items: [] },
			});
		if (bin === "gh" && args[0] === "api") {
			const raw = args.at(-1);
			const key = requestKey(raw);
			data.requestCounts.set(key, (data.requestCounts.get(key) ?? 0) + 1);
			if (data.override.has(key)) {
				const value = data.override.get(key);
				if (value instanceof Error) throw value;
				return JSON.stringify(value);
			}
			if (args.includes("graphql"))
				return JSON.stringify([
					{ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } },
				]);
			if (args.at(-1).includes("state=closed")) return "[]";
			const path = raw
				.split("?")[0]
				.replace("repos/AgoraIO-Extensions/agent-infra/", "");
			const query = raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : "";
			if (path === "issues" && query.includes("state=open"))
				if (data.pages[path] instanceof Error) throw data.pages[path];
			if (path === "issues" && query.includes("state=open"))
				return JSON.stringify(
					path in data.pages ? data.pages[path] : [issueList()],
				);
			if (path.match(/^issues\/(\d+)\/sub_issues$/)) {
				const number = Number(path.split("/")[1]);
				if (data.children.has(number))
					return JSON.stringify([data.children.get(number)]);
			}
			if (path.match(/^issues\/(\d+)\/comments$/)) {
				const number = Number(path.split("/")[1]);
				if (data.comments.has(number))
					return JSON.stringify([data.comments.get(number)]);
			}
			if (path === "issues" && !(path in data.pages)) {
				const rows = [];
				const add = (row) => {
					if (!row || row.pull_request || !row.number) return;
					rows.push({
						created_at: row.created_at ?? row.updated_at,
						body: row.body ?? "",
						labels: row.labels ?? [],
						issue_dependencies_summary: row.issue_dependencies_summary ?? {
							blocked_by: 0,
						},
						...row,
					});
				};
				for (const page of data.pages["issues/6015/sub_issues"] ?? [])
					for (const row of page) add(row);
				return JSON.stringify([rows]);
			}
			if (path === "issues" && args.at(-1).includes("state=open"))
				return JSON.stringify(data.pages[path]);
			if (data.pages[path] instanceof Error) throw data.pages[path];
			if (path === "actions/workflows/ci.yml/runs" && data.pages[path]) {
				const head = new URLSearchParams(args.at(-1).split("?")[1]).get(
					"head_sha",
				);
				const pages = data.pages[path].map((page) => ({
					workflow_runs: page.workflow_runs.filter(
						(run) => run.head_sha === head,
					),
				}));
				const total_count = pages.reduce(
					(n, page) => n + page.workflow_runs.length,
					0,
				);
				return JSON.stringify(pages.map((page) => ({ ...page, total_count })));
			}
			if (/^issues\/\d+\/sub_issues$/.test(path) && !(path in data.pages))
				return "[[]]";
			if (path in data.pages) return JSON.stringify(data.pages[path]);
			if (/^issues\/\d+\/comments$/.test(path)) return "[[]]";
		}
		throw new Error("PRIVATE unknown read");
	}
	data.scan = () => supervise({ home, dir, now: data.now, run: data.run });
	data.run = run;
	return data;
}

test("only consecutive tool failures count, and a quiet precheck writes nothing", (t) => {
	const f = fixture(t);
	f.entries = [...failures(4), tool("completed"), ...failures(4)];
	assert.equal(f.scan(), null);
	assert.equal(existsSync(f.state), false);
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

function checkpoint(f) {
	const db = new DatabaseSync(join(f.dir, "coordinate/rounds.sqlite"), {
		readOnly: true,
	});
	try {
		return db.prepare("SELECT data FROM records WHERE name='snapshot'").get()
			.data;
	} finally {
		db.close();
	}
}

test("R6 both stages fail closed on contradictory sources, derived occupancy and references before reading a candidate", (t) => {
	for (const stage of ["M", "G"]) {
		for (const edit of [
			(g) => {
				g.version--;
			},
			(g) => {
				g.stage = "old";
			},
			(g) => {
				g.slot++;
			},
			(g) => {
				g.machine.readAt++;
			},
			(g) => {
				g.machine.round++;
			},
			(g) => {
				g.machine.stage = "G";
			},
			(g) => {
				g.machine.held = [{ item: "local", reason: "agents-unreadable" }];
			},
			(g) => {
				delete g.machine.sources[remote];
			},
			(g) => {
				g.machine.sources.local.sessions.push(
					g.machine.sources.local.sessions[0],
				);
			},
			(g) => {
				g.lanes.hosts.local.developers++;
			},
			(g) => {
				g.lanes.sessions.push(g.lanes.sessions[0]);
			},
			(g) => {
				g.lanes.workspaces.local = [];
			},
			(g) => {
				g.lanes.coordinatorWorkers.push(`local/local/${sessionId}`);
			},
			(g) => {
				delete g.lanes.owners;
			},
			...(stage === "G"
				? [
						(g) => {
							g.lanes.laneOwners[6016] = [`local/local/${nativeId}`];
						},
						(g) => {
							g.units[6016].members.push(999);
						},
						(g) => {
							g.history.refs[1] = 999;
						},
						(g) => {
							delete g.units;
						},
						(g) => {
							delete g.lanes.running;
						},
						(g) => {
							delete g.observed;
						},
					]
				: [
						(g) => {
							g.round--;
						},
						(g) => {
							g.readAt--;
						},
						(g) => {
							delete g.held;
						},
					]),
		]) {
			const f = development(t);
			coordinateCheck(f);
			f.now += hour / 2;
			const prior = checkpoint(f);
			if (stage === "M") readMachineRound(f);
			else readGitHubRound(f);
			damage(f, edit);
			f.calls.length = 0;
			f.entries = failures(5);
			assert.deepEqual(
				f.scan().hits,
				[{ source: "github-cache", signal: "supervisor-unreadable" }],
				String(edit),
			);
			const plan = coordinateCheck(f);
			assert.deepEqual(plan.held, [
				{ item: "github-cache", reason: "cache-unreadable" },
			]);
			assert.deepEqual(plan.sessions, []);
			assert.deepEqual(f.calls, []);
			assert.equal(checkpoint(f), prior);
			assert.equal(
				JSON.parse(readFileSync(f.state, "utf8")).history[0].sourceId,
				9,
			);
		}
	}
});

test("R6 only a bad G envelope is source 4 and retains local overreach without advancing delivery", (t) => {
	for (const change of [
		(g) => {
			g.round++;
		},
		(g) => {
			g.readAt++;
		},
		(g) => {
			delete g.held;
		},
		(g) => {
			g.held = [{ item: "issues", reason: "conflict" }];
		},
	]) {
		const f = fixture(t);
		coordinateCheck(f);
		f.now += hour / 2;
		const prior = checkpoint(f);
		readGitHubRound(f);
		damage(f, change);
		f.entries = [{ ...tool("completed"), command: "git stash" }];
		f.calls.length = 0;
		const plan = coordinateCheck(f);
		assert.deepEqual(plan.held, [
			{ item: "github", reason: "cache-unreadable" },
		]);
		assert.deepEqual(plan.sessions, []);
		assert.deepEqual(
			f.scan().hits.map((h) => h.source ?? h.signal),
			["github", "overreach"],
		);
		assert.deepEqual(
			f.calls.map((c) => c[1]),
			["worktree", "agent"],
		);
		assert.equal(checkpoint(f), prior);
		assert.equal(
			JSON.parse(readFileSync(f.state, "utf8")).history[0].sourceId,
			4,
		);
	}
});

test("R1 the first reader freezes missing authority until a freshly published later slot", (t) => {
	const f = development(t);
	f.issue.body = `<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${sessionId}\n<!-- agent-provenance:end -->`;
	readMachineRound(f);
	publish(f, [startRecord(f.agents[0])]);
	assert.deepEqual(
		f.scan().hits.map((h) => h.source),
		["ownership"],
	);
	assert.deepEqual(
		coordinateCheck(f).held.map((h) => h.reason),
		["ownership-unreadable"],
	);
	f.now += hour / 2;
	assert.deepEqual(
		coordinateCheck(f).held.map((h) => h.reason),
		["ownership-unreadable"],
	);
	f.now += hour / 2;
	publish(f, [startRecord(f.agents[0])]);
	const shared = readGitHubRound(f);
	assert.deepEqual(shared.held, []);
	assert.deepEqual(
		[...shared.lanes.laneOwners.get(6016)],
		[`local/local/${sessionId}`],
	);
	assert.deepEqual(coordinateCheck(f).held, []);
});

test("B10 supervisor-first shared lanes preserve coordinator worker identity before coordinate planning", (t) => {
	const f = codex(t, [compact]);
	const [worker] = f.agents;
	f.agents = [];
	coordinateCheck(f);
	f.now += hour / 2;
	f.pages["issues/6015/sub_issues"] = [
		[
			{
				...child(6016, time(f.now)),
				labels: [{ name: "ready-for-agent" }],
				body: `<!-- agent-provenance:start -->\nAgent-Session-ID: ${nativeId}\n<!-- agent-provenance:end -->`,
			},
		],
	];
	f.agents = [{ ...worker, workspace: "maintenance", createdAt: now - hour }];
	const reads = publish(
		f,
		[startRecord(f.agents[0], "local", coordinator, "D0")],
		{
			items: [{ dispatchId: "D0", server: "local" }],
			receipts: { D0: receipt(worker) },
		},
	);
	assert.equal(reads.length, 2);
	assert.equal(f.scan(), null);
	assert.deepEqual(
		[...readCachedLanes(f).coordinatorWorkers],
		[`local/local/${sessionId}`],
	);
	const plan = coordinateCheck(f);
	assert.deepEqual(
		plan.sessions.map((s) => s.workspace),
		["dev-6016"],
	);
	assert.deepEqual(plan.held, []);
	assert.ok(!f.calls.some((c) => ["bot", "orchestration"].includes(c[1])));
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
	f.agents = new Error("PRIVATE");
	const result = f.scan();
	assert.equal(result.hits.length, 1);
	assert.equal(result.hits[0].source, "orca-list");
	assert.equal(result.hits[0].signal, "supervisor-unreadable");
	assert.equal(f.scan(), null);
	assert.doesNotMatch(
		JSON.stringify(result) + readFileSync(f.state, "utf8"),
		/PRIVATE/,
	);
});

test("CLI keeps local and 129 list outages independent across rounds and cools down each source", (t) => {
	const f = fixture(t);
	const orca = join(f.home, "orca");
	writeFileSync(
		orca,
		`#!/bin/sh
if [ "$4" = "$OFFLINE" ]; then echo PRIVATE >&2; exit 1; fi
printf '%s' '{"ok":true,"result":{"hostScope":{"hostIds":["local"],"omittedHostIds":[]},"agents":[]}}'
`,
		{ mode: 0o700 },
	);
	const gh = join(f.home, "gh");
	writeFileSync(
		gh,
		`#!/bin/sh
for arg do last="$arg"; done
case "$last" in
  *deploy-pilot*) printf '%s' '[{"total_count":0,"workflow_runs":[]}]' ;;
  *state=closed*) printf '%s' '[[]]' ;;
  *issues*|*pulls*|*comments*|*sub_issues*) printf '%s' '[[]]' ;;
  *) printf '%s' '[[]]' ;;
esac
`,
		{ mode: 0o700 },
	);
	const scan = (host, at, source) => {
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				`data:text/javascript,Date.now=()=>${at}`,
				join(import.meta.dirname, "../scripts/dev-agents/supervise.mjs"),
			],
			{
				env: {
					HOME: f.home,
					PATH: f.home,
					ORCA_CLI_COMMAND: orca,
					DEV_AGENTS_STATE_DIR: f.dir,
					OFFLINE: host,
				},
				encoding: "utf8",
				timeout: 10000,
			},
		);
		assert.equal(result.stderr, "");
		assert.equal(result.status, source ? 0 : 1);
		if (source)
			assert.deepEqual(JSON.parse(result.stdout).hits, [
				{ signal: "supervisor-unreadable", source },
			]);
		else assert.equal(result.stdout, "");
	};
	scan("local", now, "orca-list");
	scan(remote, now + hour / 2, "remote-list");
	scan(remote, now + hour);
	scan("local", now + 24 * hour, "orca-list");
	scan(remote, now + 24 * hour);
	scan(remote, now + 24.5 * hour, "remote-list");
});

test("simultaneous host failures retain distinct numeric source IDs without recording source strings", (t) => {
	for (const bad of [
		new Error("PRIVATE"),
		[null, null, { ...agent, orcaSessionId: "PRIVATE" }],
	]) {
		const f = fixture(t);
		f.agents = bad;
		f.remoteAgents = bad;
		const first = f.scan();
		assert.deepEqual(
			first.hits.map((h) => h.source),
			["orca-list", "remote-list"],
		);
		assert.equal(
			f.calls.some((call) => call[0] === "gh"),
			false,
		);
		assert.ok(first.hits.every((h) => h.signal === "supervisor-unreadable"));
		const saved = readFileSync(f.state, "utf8");
		const { history, summary } = JSON.parse(saved);
		assert.equal(history.length, 2);
		assert.equal(new Set(history.map((h) => h.sourceId)).size, 2);
		for (const row of history) {
			assert.deepEqual(Object.keys(row).sort(), [
				"at",
				"sent",
				"signal",
				"sourceId",
			]);
			assert.equal(row.signal, "supervisor-unreadable");
			assert.ok([row.at, row.sent, row.sourceId].every(Number.isSafeInteger));
		}
		assert.ok(Object.values(summary).every(Number.isSafeInteger));
		assert.doesNotMatch(saved, /PRIVATE|orca-list|remote-list|10\.90\.0\.129/);
		assert.equal(f.scan(), null);
		f.now += hour / 2;
		assert.equal(f.scan(), null);
		assert.equal(readFileSync(f.state, "utf8"), saved);
	}
});

test("a shared round retains distinct host failures without rebuilding candidates", (t) => {
	const f = fixture(t);
	f.agents = new Error("PRIVATE");
	f.remoteAgents = new Error("PRIVATE");
	coordinateCheck(f);
	const calls = f.calls.length;
	const first = f.scan();
	assert.deepEqual(
		first.hits.map((hit) => hit.source),
		["orca-list", "remote-list"],
	);
	assert.equal(first.summary.sent, 2);
	assert.equal(f.calls.length, calls);
	assert.equal(f.scan(), null);
});

test("a damaged same-round lane cache reports only its cache source and does not rebuild candidates", (t) => {
	const f = fixture(t);
	coordinateCheck(f);
	damage(f, (facts) => {
		facts.lanes.sessions = null;
	});
	const calls = f.calls.length;
	const first = f.scan();
	assert.deepEqual(first.hits, [
		{ signal: "supervisor-unreadable", source: "github-cache" },
	]);
	assert.equal(first.summary.sent, 1);
	assert.equal(
		JSON.parse(readFileSync(f.state, "utf8")).history[0].sourceId,
		9,
	);
	assert.equal(f.calls.length, calls);
	const saved = readFileSync(f.state, "utf8");
	assert.equal(f.scan(), null);
	assert.equal(readFileSync(f.state, "utf8"), saved);
});

test("a GitHub round hold and remote outage never mask each other, in either order or together", (t) => {
	for (const first of ["remote-list", "github-round", "both"]) {
		const f = fixture(t);
		function faults(source) {
			f.openPages = [child(6015, time(f.now))];
			f.remoteAgents = source === "github-round" ? [] : new Error("PRIVATE");
			f.pages["issues/6015/sub_issues"] =
				source === "remote-list" ? [[]] : new Error("PRIVATE");
		}
		faults(first);
		const sources = ["remote-list", "github-round"];
		assert.deepEqual(
			f.scan().hits.map((h) => h.source),
			first === "both" ? sources : [first],
		);
		f.now += hour / 2;
		faults("both");
		const second = f.scan();
		if (first === "both") assert.equal(second, null);
		else
			assert.deepEqual(
				second.hits.map((h) => h.source),
				sources.filter((s) => s !== first),
			);
		f.now += hour / 2;
		assert.equal(f.scan(), null);
		assert.equal(JSON.parse(readFileSync(f.state, "utf8")).history.length, 2);
	}
});

test("per-session unreadable still deduplicates across sources and all sources share the daily cap", (t) => {
	const one = codex(t, [compact]);
	one.entries = "PRIVATE";
	writeFileSync(one.rollout, "{");
	assert.deepEqual(
		one.scan().hits.map((h) => h.source),
		["orca-read"],
	);
	one.entries = [];
	one.now += hour / 2;
	assert.equal(one.scan(), null);
	const [row] = JSON.parse(readFileSync(one.state, "utf8")).history;
	assert.deepEqual(Object.keys(row).sort(), [
		"at",
		"sent",
		"sessionId",
		"signal",
	]);
	const f = fixture(t);
	f.agents = Array.from({ length: 4 }, (_, i) => ({
		...agent,
		orcaSessionId: sessionId.slice(0, -1) + i,
	}));
	f.entries = failures(5);
	f.remoteAgents = new Error("PRIVATE");
	f.openPages = [child(6015, time(f.now))];
	f.pages["issues/6015/sub_issues"] = new Error("PRIVATE");
	const first = f.scan();
	assert.equal(first.hits.length, 5);
	assert.equal(first.summary.sent, 5);
	assert.equal(first.summary.suppressed, 1);
	assert.equal(f.scan(), null);
	f.now += hour;
	assert.deepEqual(
		f.scan().hits.map((h) => h.sessionId),
		[f.agents.at(-1).orcaSessionId],
	);
});

test("a pre-upgrade unscoped fault still counts toward the budget without masking a known source", (t) => {
	const f = fixture(t);
	mkdirSync(join(f.dir, "supervise"), { recursive: true });
	const legacy = { signal: "supervisor-unreadable", at: now - 1000, sent: 1 };
	writeFileSync(f.state, JSON.stringify({ history: [legacy] }));
	f.remoteAgents = new Error("PRIVATE");
	const result = f.scan();
	assert.deepEqual(
		result.hits.map((h) => h.source),
		["remote-list"],
	);
	assert.equal(result.summary.sent, 2);
	assert.deepEqual(
		JSON.parse(readFileSync(f.state, "utf8")).history[0],
		legacy,
	);
	assert.equal(f.scan(), null);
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
	assert.deepEqual(
		f.scan().hits.map((h) => h.source),
		["orca-list"],
	);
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

function publishFolders(f) {
	const starts = f.agents
		.filter((s) => s.worktreeId.startsWith("folder:"))
		.map((s) => startRecord({ ...s, createdAt: s.createdAt ?? now - hour }));
	f.calls.push(
		...publish(f, starts, { worktrees: f.worktrees, truncated: f.truncated }),
	);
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
		{ ...folderAgent(f, "开发实现"), repo: "other" },
		{ ...folderAgent(f, "开发实现"), state: "done" },
		...team,
	];
	publishFolders(f);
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
		publishFolders(f);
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
		JSON.stringify({
			createdAt: now - hour,
			provider: "codex",
			location: { workspaceId: agent.worktreeId, executionHostId: "local" },
		}),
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

test("129 is isolated from local sessions and an unavailable host does not hide local findings", (t) => {
	const f = fixture(t);
	f.remoteAgents = new Error("PRIVATE");
	f.entries = failures(5);
	const { hits } = f.scan();
	assert.deepEqual(hits.map((h) => h.signal).sort(), [
		"loop",
		"supervisor-unreadable",
	]);
	assert.ok(
		f.calls.some(
			(c) =>
				c.slice(1).join(" ") === `agent list --environment ${remote} --json`,
		),
	);
	assert.doesNotMatch(JSON.stringify(hits), /PRIVATE/);
});

test("remote Git reads stay on 129 and forbidden GitHub or push activity is reported", (t) => {
	const f = remoteCodex(t, undefined, [compact]);
	f.remoteAgents[0].workspace = "dev-6016";
	f.pages["issues/6015/sub_issues"] = [[child(6016, time(now))]];
	f.entries = [
		"git diff",
		"git push origin topic",
		"gh pr view 6050",
		"echo 'gh pr view 6050'",
	].map((command) => ({ ...tool("completed"), command }));
	const found = f.scan();
	assert.equal(found?.hits[0].signal, "overreach");
	assert.equal(found.hits[0].commands, 2);
	assert.ok(
		f.calls.filter((c) => c[2] === "read").every((c) => c.includes(remote)),
	);
	assert.equal(
		f.calls.some((c) => c[0] === "git"),
		false,
	);
	assert.doesNotMatch(JSON.stringify(found), /git |gh |topic/);
});

test("conflicting Orca identities do not pick a host or open another session", (t) => {
	const f = fixture(t);
	f.remoteAgents = [{ ...agent, workspace: "dev-6016" }];
	f.entries = failures(5);
	const found = f.scan();
	assert.deepEqual(
		found.hits.map((h) => h.signal),
		["supervisor-unreadable"],
	);
	assert.equal(
		f.calls.some((c) => c[2] === "read" || c[0] === "ssh"),
		false,
	);
});

test("each chat in a shared delivery folder uses its own identity and rollout", (t) => {
	const f = codex(t, [compact, compact, compact]);
	const bot = folderAgent(f, "交付协调");
	f.agents = [
		{ ...bot, orcaSessionId: sessionId, agent: "codex", createdAt: undefined },
		bot,
	];
	const db = new DatabaseSync(
		join(f.home, "Library/Application Support/orca/agent-session-domain.db"),
	);
	db.prepare(
		"UPDATE agent_session_records SET record_json=json_set(record_json,'$.location.workspaceId',?)",
	).run(bot.worktreeId);
	db.close();
	publishFolders(f);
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

function remoteCodex(
	t,
	workspace = "repo::/project",
	lines = [
		{ type: "response_item", payload: { type: "message", content: "PRIVATE" } },
		compact,
		compact,
		compact,
		tokens(930),
		command("git stash"),
		...Array.from({ length: 20 }, (_, index) =>
			command(`echo PRIVATE-${index}`),
		),
	],
) {
	const source = codex(t, [
		{ type: "session_meta", payload: { cwd: "/project" } },
		...lines,
	]);
	const db = new DatabaseSync(
		join(
			source.home,
			"Library/Application Support/orca/agent-session-domain.db",
		),
	);
	db.prepare("UPDATE agent_session_records SET record_json=?").run(
		JSON.stringify({
			createdAt: now - hour,
			provider: "codex",
			location: { workspaceId: workspace, executionHostId: "local" },
		}),
	);
	db.close();
	mkdirSync(join(source.home, ".orca"));
	renameSync(
		join(
			source.home,
			"Library/Application Support/orca/agent-session-domain.db",
		),
		join(source.home, ".orca/agent-session-domain.db"),
	);
	const f = fixture(t);
	f.agents = [];
	f.remoteAgents = [
		...source.agents,
		{ ...agent, orcaSessionId: nativeId, repo: "other" },
		{ ...agent, orcaSessionId: `${sessionId.slice(0, -1)}9`, state: "done" },
	];
	writeFileSync(
		join(source.home, "git"),
		'#!/bin/sh\ncase "$*" in *rev-parse*) echo main ;; *log*) exit 0 ;; *) exit 1 ;; esac\n',
		{ mode: 0o700 },
	);
	f.ssh = (args, input) => {
		const result = spawnSync(
			process.execPath,
			["--input-type=module", "-", args.at(-1)],
			{
				env: { HOME: source.home, PATH: source.home },
				encoding: "utf8",
				input,
				timeout: 5000,
			},
		);
		f.transport = result;
		if (result.status !== 0) throw new Error("PRIVATE");
		return result.stdout;
	};
	return f;
}

test("129 reads only the bound agent-infra Codex rollout over read-only SSH", (t) => {
	const f = remoteCodex(t);
	const { hits } = f.scan();
	assert.deepEqual(
		hits.map((h) => h.signal),
		["context-degradation", "overreach", "loop"],
	);
	assert.equal(hits[0].compactions, 3);
	assert.equal(hits[0].contextPercent, 93);
	assert.deepEqual(
		f.calls.filter((c) => c[0] === "ssh").map((c) => c.slice(1, 10)),
		Array.from({ length: 2 }, () => [
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=10",
			"-o",
			"StrictHostKeyChecking=yes",
			"-o",
			"UpdateHostKeys=no",
			remote,
		]),
	);
	assert.equal(
		f.calls.filter((c) => c[2] === "read" && c.includes(remote)).length,
		1,
	);
	assert.equal(hits[2].repeats, 20);
	assert.doesNotMatch(
		f.transport.stdout,
		/PRIVATE|git stash|\/project|\.codex/,
	);
	assert.doesNotMatch(
		JSON.stringify(hits) + readFileSync(f.state, "utf8"),
		/stash|PRIVATE|project|\.codex/,
	);
});

test("a mismatched binding or interrupted SSH read never falls back to a local rollout", (t) => {
	for (const mode of ["binding", "ssh", "truncated"]) {
		const f = remoteCodex(t, mode === "binding" ? "other::/other" : undefined);
		if (mode === "ssh")
			f.ssh = () => {
				throw new Error("PRIVATE");
			};
		if (mode === "truncated") f.ssh = () => '{"sessionId":';
		const { hits } = f.scan();
		assert.deepEqual(
			hits.map((h) => h.signal),
			["supervisor-unreadable"],
		);
		assert.equal(hits[0].sessionId, sessionId);
		assert.equal(
			f.calls.some((c) => c[2] === "read"),
			false,
		);
		assert.doesNotMatch(JSON.stringify(hits), /PRIVATE|other/);
	}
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
	f.issue = child(6016, time(now - 2 * hour));
	f.pages["issues/6015/sub_issues"] = [[], [f.issue]];
	f.pages["issues/6016"] = f.issue;
	return f;
}
function withPull(f) {
	f.pull = {
		...trusted,
		number: 6050,
		head: {
			ref: "feat/6016-supervisor",
			sha: "b".repeat(40),
			repo: repository,
		},
		base: { repo: repository },
		labels: [{ name: "agent:codex" }],
		draft: false,
		merged_at: null,
		state: "open",
		body: "Closes #6016\nPRIVATE",
		created_at: time(now - 3 * hour),
		updated_at: time(now - hour),
	};
	f.pages.pulls = [[], [f.pull]];
	f.pages["pulls/6050/commits"] = [[]];
	f.pages["pulls/6050/files"] = [[]];
	f.pages["actions/workflows/ci.yml/runs"] = [
		{ total_count: 0, workflow_runs: [] },
	];
	return f;
}
const commit = (message, at = now - hour) => ({
	sha: "b".repeat(40),
	commit: { message, committer: { date: time(at) } },
});

test("either first reader shares each GitHub object once without consuming the coordinator checkpoint", (t) => {
	for (const first of ["coordinate", "supervise"]) {
		const f = waiting(t);
		f.pages["actions/workflows/deploy-pilot.yml/runs"] = [
			{
				total_count: 1,
				workflow_runs: [
					{
						...f.running,
						id: 9044,
						event: "workflow_dispatch",
						run_number: 4,
						head_branch: "main",
						display_title: "workflow_dispatch | deploy-pilot | v0.1.2",
					},
				],
			},
		];
		f.entries = failures(5);
		const before = first === "coordinate" ? coordinateCheck(f) : f.scan();
		const after = first === "coordinate" ? f.scan() : coordinateCheck(f);
		const found = first === "coordinate" ? after : before;
		assert.deepEqual((first === "coordinate" ? before : after).held, []);
		assert.equal(f.calls.filter(([, command]) => command === "bot").length, 1);
		assert.deepEqual(
			found.hits.map((h) => h.signal),
			["loop"],
		);
		assert.deepEqual(found.hits[0].prs, [6050]);
		assert.deepEqual(Object.keys(found).sort(), ["hits", "summary"]);
		const reads = f.calls.filter((c) => c[0] === "gh").map((c) => c.at(-1));
		assert.equal(reads.length, new Set(reads).size);
		for (const match of [
			"sub_issues",
			"issues?state=open",
			"pulls?state=open",
			"state=closed",
			"ci.yml/runs",
			"deploy-pilot",
			"number=6050",
			"/comments?",
			"/commits?",
			"/files?",
			"/7788/jobs?",
		])
			assert.equal(
				reads.filter((r) => r.includes(match)).length,
				match === "/comments?" ? 2 : 1,
				match,
			);
		assert.equal(
			f.calls.some((c) =>
				["send", "worker-start", "launch", "notify"].some((k) => c.includes(k)),
			),
			false,
		);
		assert.equal(readGitHubRound(f).readAt, now);
		assert.equal(readGitHubRound(f).deployments[9044].attempt, 2);
		assert.doesNotMatch(
			JSON.stringify(readGitHubRound(f)),
			/PRIVATE|feat\/6016-supervisor/,
		);
		assert.equal(f.calls.filter((c) => c[0] === "gh").length, reads.length);
	}
});

test("concurrent coordinator and supervisor processes share one read across midnight, with separate outputs", async (t) => {
	const f = fixture(t);
	coordinateCheck(f);
	const next = now + hour;
	const map = {
		...child(6015, time(next)),
		labels: [],
	};
	const nested = {
		...child(6016, time(next)),
		labels: [],
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/6015",
	};
	const ready = {
		...child(6021, time(next)),
		labels: [{ name: "ready-for-agent" }],
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/6015",
	};
	const install = (name, body) =>
		writeFileSync(join(f.home, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	install("git", `printf '%s' '${f.git}'`);
	install(
		"gh",
		`for arg do last="$arg"; done
printf '%s gh %s\\n' "$PPID" "$last" >> "$HOME/reads"
case "$last" in
	*issues?state=open*) printf '%s' '${JSON.stringify([[map, nested, ready]])}' ;;
	*issues/6015/sub_issues*) printf '%s' '${JSON.stringify([[nested, ready]])}' ;;
	*issues/6016/sub_issues*|*issues/6021/sub_issues*) printf '%s' '[[]]' ;;
	*issues/6015/comments*|*issues/6016/comments*|*issues/6021/comments*) printf '%s' '[[]]' ;;
	*deploy-pilot*) printf '%s' '[{"total_count":0,"workflow_runs":[]}]' ;;
	*state=closed*) printf '%s' '[]' ;;
	*state=open*) printf '%s' '[[]]' ;;
	*) exit 2 ;;
esac`,
	);
	install(
		"orca",
		`printf '%s orca %s %s %s\\n' "$PPID" "$1" "$2" "$4" >> "$HOME/reads"
case "$1 $2 $4" in
"agent list local") printf '%s' '${JSON.stringify({ ok: true, result: { hostScope: { hostIds: ["local"], omittedHostIds: [] }, agents: [agent] } })}' ;;
"agent list ${remote}") printf '%s' '${JSON.stringify({ ok: true, result: { hostScope: { hostIds: ["local"], omittedHostIds: [] }, agents: [] } })}' ;;
"agent read --limit") printf '%s' '${JSON.stringify({ ok: true, result: { entries: failures(5) } })}' ;;
	*) exit 2 ;;
esac`,
	);
	const cli = async (name) => {
		const wrapper = join(f.home, `runner-${name}`);
		writeFileSync(
			wrapper,
			`#!/bin/sh\nprintf '%s start %s\\n' "$$" "${name}" >> "$HOME/reads"\nexec ${process.execPath} "$@"\n`,
			{ mode: 0o700 },
		);
		const { stdout, stderr } = await promisify(execFile)(
			wrapper,
			[
				"--import",
				`data:text/javascript,Date.now=()=>${next}`,
				join(import.meta.dirname, `../scripts/dev-agents/${name}.mjs`),
			],
			{
				timeout: 15000,
				env: {
					HOME: f.home,
					PATH: f.home,
					DEV_AGENTS_STATE_DIR: f.dir,
					ORCA_CLI_COMMAND: join(f.home, "orca"),
				},
			},
		);
		assert.equal(stderr, "");
		assert.doesNotMatch(stdout, /PRIVATE/);
		return JSON.parse(stdout);
	};
	const [plan, report] = await Promise.all([
		cli("coordinate-check"),
		cli("supervise"),
	]);
	assert.deepEqual(plan.held, []);
	assert.deepEqual(
		plan.sessions.map((s) => [s.workspace, s.placement]),
		[["dev-6021", remote]],
	);
	assert.deepEqual(
		report.hits.map((h) => h.signal),
		["loop"],
	);
	assert.deepEqual(Object.keys(report).sort(), ["hits", "summary"]);
	const reads = readFileSync(join(f.home, "reads"), "utf8").trim().split("\n");
	const requestRows = reads.filter((line) => / (?:gh|orca) /.test(line));
	assert.ok(new Set(reads.map((line) => line.split(" ")[0])).size >= 2);
	const counts = (needle) =>
		requestRows.filter((line) => line.includes(needle)).length;
	assert.equal(counts("agent list local"), 1);
	assert.equal(counts(`agent list ${remote}`), 1);
	assert.equal(counts("issues?state=open"), 1);
	assert.equal(counts("issues/6015/sub_issues"), 1);
	for (const number of [6015, 6016, 6021])
		assert.equal(counts(`issues/${number}/comments`), 1, number);
	assert.equal(counts("pulls?state=open"), 1);
	assert.equal(counts("state=closed"), 1);
	assert.equal(counts("deploy-pilot"), 1);
	assert.deepEqual(coordinateCheck({ ...f, now: next }).sessions, []);
});

test("an interrupted findings write preserves the round and never advances or replays coordinator decisions", (t) => {
	const f = fixture(t);
	coordinateCheck(f);
	f.now += hour;
	f.pages["issues/6015/sub_issues"] = [
		[{ ...child(6021, time(f.now)), labels: [{ name: "ready-for-agent" }] }],
	];
	f.calls = [];
	f.entries = failures(5);
	const temp = `${f.state}.${process.pid}.tmp`;
	mkdirSync(temp, { recursive: true });
	assert.deepEqual(f.scan().hits, [
		{ signal: "supervisor-unreadable", source: "state" },
	]);
	assert.equal(existsSync(f.state), false);
	rmSync(temp, { recursive: true });
	const plan = coordinateCheck(f);
	assert.deepEqual(plan.held, []);
	assert.deepEqual(
		plan.sessions.map((s) => [s.workspace, s.placement]),
		[["dev-6021", remote]],
	);
	assert.equal(f.scan().hits[0].signal, "loop");
	assert.equal(f.scan(), null);
	assert.deepEqual(coordinateCheck(f).sessions, []);
	assert.equal(f.calls.filter((c) => c[0] === "gh").length, 6);
});

test("a future or malformed round is unreadable, never refreshed or mistaken for a quiet session", (t) => {
	for (const mode of ["future", "malformed", "unknown"]) {
		const f = waiting(t);
		readGitHubRound(f);
		damage(f, (facts) => {
			if (mode === "future") facts.readAt++;
			if (mode === "malformed") delete facts.held;
			if (mode === "unknown") delete facts.round;
		});
		f.calls = [];
		f.entries = [{ ...tool("completed"), command: "git stash" }];
		const { hits } = f.scan();
		assert.deepEqual(
			hits.map((h) => h.signal),
			["supervisor-unreadable", "overreach"],
		);
		assert.equal(
			f.calls.some((c) => c[0] === "gh"),
			false,
		);
	}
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
		if (condition === "outside") assert.equal(f.scan(), null);
		else {
			const hit = f.scan().hits[0];
			assert.equal(hit.signal, "drift");
			assert.equal(hit.issue, 6016);
		}
	}
	const f = withPull(development(t));
	f.issue.state = "closed";
	f.issue.closed_at = time(now - 2 * hour);
	assert.equal(f.scan(), null);
	f.pages["pulls/6050/commits"] = [[commit("feat: late")]];
	f.now += hour / 2;
	assert.equal(f.scan(), null);
	f.commit = now - 1000;
	assert.equal(f.scan().hits[0].signal, "drift");
	const outside = withPull(development(t));
	outside.pages["issues/6015/sub_issues"] = [[]];
	assert.equal(outside.scan(), null);
});

function outside(t, number, decision) {
	const f = withPull(development(t));
	f.agents[0].workspace = `dev-${number}`;
	f.pages["issues/6015/sub_issues"] = [[]];
	f.pages["issues/6015"].body = [
		"## 已定 / 不做",
		`- #${number} 可以并发继续。`,
		"### 既有决定与执行边界",
		decision,
		"### 后续优化",
		`- #${number} 可以并发继续。`,
	].join("\n");
	f.issue.number = number;
	f.pages[`issues/${number}`] = f.issue;
	f.pull.body = `Refs #${number}`;
	return f;
}

test("open outside-map work is independent of obsolete concurrent permission prose", (t) => {
	for (const [number, decision] of [
		[6025, "- #6025 可以并发继续，前提是不影响其他任务。", true],
		[6123, "  - #6123 可以并发继续。", true],
		[6025, "- #6019 可以并发继续。", false],
		[6123, "- 暂停 #6123；#6019 可以并发继续。", false],
		[6123, "- #6123 不允许并发。", false],
		[6123, "- #6019 可以并发继续，不包括 #6123。", false],
	]) {
		const f = outside(t, number, decision);
		f.issue.body = `自称 #${number} 可以并发继续。`;
		coordinateCheck({ ...f, now: now - hour });
		const found = f.scan();
		assert.equal(found, null);
		const result = coordinateCheck(f);
		assert.deepEqual(result.sessions, []);
		assert.deepEqual(result.events, []);
		assert.equal(
			f.calls.filter((c) => c.at(-1).endsWith("/issues/6015")).length,
			0,
		);
	}
});

test("native sub-issue reads do not restore obsolete map-only drift permission", (t) => {
	for (const parent of [
		"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/6017",
		"https://api.github.com/repos/other/agent-infra/issues/6017",
		null,
	]) {
		const f = outside(t, 6032, "- #6019 可以并发继续。");
		f.pages["issues/6015/sub_issues"] = [[child(6017, time(now))]];
		f.issue.parent_issue_url = parent;
		f.issue.body = "Parent #6017";
		const found = f.scan();
		assert.equal(found, null);
		assert.deepEqual(coordinateCheck(f).sessions, []);
	}
});

test("open outside-map work keeps closure, PR and overreach signals independent", (t) => {
	const make = () => outside(t, 6025, "- #6025 可以并发继续。");
	const f = make();
	f.commit = now - 1000;
	Object.assign(f.issue, {
		state: "closed",
		closed_at: time(now - hour),
		updated_at: time(now - hour),
	});
	assert.equal(f.scan().hits[0].issue, 6025);
	const docs = make();
	docs.pages["pulls/6050/files"] = [
		[{ filename: "docs/guide.md", status: "added", additions: 801 }],
	];
	docs.entries = [{ ...tool("completed"), command: "git stash" }];
	const { hits } = docs.scan();
	assert.equal(hits[0].docLines, 801);
	assert.equal(hits[1].signal, "overreach");
	for (const body of [
		null,
		"missing",
		"### 既有决定与执行边界\n- #6025 可以并发继续。\n### 既有决定与执行边界\n- 暂停 #6025",
	]) {
		const broken = make();
		broken.pages["issues/6015"].body = body;
		assert.equal(broken.scan(), null);
	}
});

test("failure to read map or PR data is not proof of drift or a stall", (t) => {
	for (const key of ["issues", "pulls"]) {
		const f = development(t);
		f.pages[key] = new Error("HTTP 401 PRIVATE");
		f.commit = now - 3 * hour;
		const { hits } = f.scan();
		assert.deepEqual(
			hits.map((hit) => hit.signal),
			["supervisor-unreadable"],
		);
		const calls = f.calls.filter((c) => c[0] === "gh");
		assert.ok(calls.some((call) => call.at(-1).includes(key)));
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
	assert.equal(f.scan(), null);
	f.now += hour / 2;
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
	assert.equal(f.scan(), null);
	f.now += hour / 2;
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
			f.now += hour / 2;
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
		head_repository: repository,
		status: "completed",
		updated_at: time(now - hour),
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

const minute = 60_000;
const requestedAt = now - 4 * hour;
function waiting(t) {
	const f = withPull(development(t));
	f.git = f.git.replace("a".repeat(40), f.pull.head.sha);
	f.agents[0].createdAt = now - 6 * hour;
	f.issue.updated_at = time(now - 5 * hour);
	f.pull.created_at = time(now - 5 * hour);
	f.pull.updated_at = time(requestedAt);
	f.running = {
		id: 7788,
		head_sha: f.pull.head.sha,
		head_repository: repository,
		pull_requests: [{ number: 6050, head: { sha: f.pull.head.sha } }],
		status: "in_progress",
		conclusion: null,
		run_attempt: 2,
		created_at: time(now - 5 * hour),
		run_started_at: time(requestedAt),
		updated_at: time(requestedAt),
	};
	f.pages["actions/workflows/ci.yml/runs"] = [{ workflow_runs: [f.running] }];
	f.pages["actions/runs/7788/jobs"] = [{ total_count: 0, jobs: [] }];
	f.entries = Array.from({ length: 20 }, (_, i) => ({
		...tool("completed"),
		command: "gh run view 7788 --attempt 2 --json status",
		timestamp: time(requestedAt + (6 + i * 10) * minute),
	}));
	return f;
}

test("only the owner's live head/run/attempt and scheduled checks excuse a stall and repetition", (t) => {
	const f = waiting(t);
	assert.equal(f.scan(), null);
	f.now += hour / 2;
	Object.assign(f.running, {
		status: "completed",
		conclusion: "success",
		updated_at: time(f.now),
	});
	assert.deepEqual(
		f.scan().hits.map((h) => h.signal),
		["stalled", "loop"],
	);
	const idle = waiting(t);
	idle.entries = [];
	assert.equal(idle.scan(), null);
	const api = waiting(t);
	for (const entry of api.entries)
		entry.command =
			"gh api --cache 5m repos/AgoraIO-Extensions/agent-infra/actions/runs/7788/attempts/2/jobs";
	assert.equal(api.scan(), null);
});

test("after a 6 and 7 minute burst, checks at minutes 17 and 27 resume the normal cadence", (t) => {
	const f = waiting(t);
	f.entries = [6, 7, 17, 27].map((offset) => ({
		...f.entries[0],
		timestamp: time(requestedAt + offset * minute),
	}));
	f.entries.push(...failures(5));
	const { hits } = f.scan();
	assert.deepEqual(
		hits.map((h) => h.signal),
		["stalled", "loop"],
	);
	assert.equal(hits[1].repeats, 2);
});

test("unrelated repetitions, failed tools, failed jobs and overreach remain visible during a CI wait", (t) => {
	const f = waiting(t);
	f.entries.push(
		...Array.from({ length: 20 }, (_, i) => ({
			...tool("completed"),
			command: `gh issue view ${1000 + i}`,
			timestamp: time(now - minute),
		})),
		{ ...tool("completed"), command: "git stash", timestamp: time(now) },
		...failures(5),
	);
	const { hits } = f.scan();
	assert.deepEqual(
		hits.map((h) => h.signal),
		["stalled", "overreach", "loop"],
	);
	assert.equal(hits[2].repeats, 20);
	assert.equal(hits[2].failedTools, 5);
	const jobs = waiting(t);
	jobs.running.run_attempt = 4;
	jobs.entries = [];
	jobs.pages["actions/runs/7788/jobs"] = [
		{
			total_count: 3,
			jobs: [1, 2, 3].map((n) => ({
				name: "test",
				conclusion: "failure",
				run_attempt: n,
			})),
		},
	];
	assert.equal(jobs.scan().hits[0].ciFailures, 3);
});

test("an issue number is not PR ownership; rapid, mixed, unknown-time, foreign and wrong-attempt checks count", (t) => {
	for (const mode of [
		"sibling",
		"identity",
		"different-branch-head",
		"rapid",
		"mixed",
		"untimed",
		"wrong-run",
		"other-repo",
		"prior-attempt",
		"write",
		"other-head",
		"out-of-order",
	]) {
		const f = waiting(t);
		if (mode === "sibling") f.pull.head.ref = "other/6016";
		if (mode === "different-branch-head")
			f.git = f.git.replace(f.pull.head.sha, "c".repeat(40));
		if (mode === "identity") {
			f.agents.push({ ...agent, orcaSessionId: nativeId, state: "done" });
			f.pull.body += `\n<!-- agent-provenance:start -->\nAgent: kiro\nAgent-Session-ID: kiro-${nativeId}\n<!-- agent-provenance:end -->`;
		}
		if (mode === "other-head") f.running.head_sha = "c".repeat(40);
		if (mode === "out-of-order") f.entries.reverse();
		for (const [i, entry] of f.entries.entries()) {
			if (mode === "rapid")
				entry.timestamp = time(requestedAt + (6 + i) * minute);
			if (mode === "mixed") entry.command += " && echo other";
			if (mode === "untimed") delete entry.timestamp;
			if (mode === "wrong-run") entry.command = "gh run view 7789";
			if (mode === "other-repo") entry.command += " -R other/agent-infra";
			if (mode === "prior-attempt")
				entry.command = "gh run view 7788 --attempt=1";
			if (mode === "write")
				entry.command =
					"gh api -X POST repos/AgoraIO-Extensions/agent-infra/actions/runs/7788";
		}
		const found = f.scan();
		assert.deepEqual(
			found?.hits.map((h) => h.signal),
			["stalled", "loop"],
			mode,
		);
		assert.equal(found.hits[1].repeats, 20, mode);
	}
});

function damage(f, edit) {
	const db = new DatabaseSync(join(f.dir, "coordinate", "rounds.sqlite"));
	try {
		const { data } = db
			.prepare("SELECT data FROM records WHERE name='github'")
			.get();
		const facts = JSON.parse(data);
		edit(facts);
		db.prepare("UPDATE records SET data=? WHERE name='github'").run(
			JSON.stringify(facts),
		);
	} finally {
		db.close();
	}
}

test("expired, missing and conflicting shared objects suspend only their own work, then recover next round", (t) => {
	for (const edit of [
		(facts) => {
			facts.issues[6016].readAt -= hour;
		},
		(facts) => {
			delete facts.issues[6016].ready;
		},
		(facts) => {
			delete facts.pulls[6050].head;
		},
		(facts) => {
			facts.pulls[6050].ci[0].head = "c".repeat(40);
		},
		(facts) => {
			facts.pulls[6050].ci[0].conclusion = "failure";
		},
		(facts) => {
			delete facts.observed[6050].createdAt;
		},
		(facts) => {
			facts.observed[6050].createdAt = facts.observed[6050].updatedAt + 1;
		},
		(facts) => {
			facts.observed[6050].repository = "13";
		},
		(facts) => {
			facts.issues[6016].notPlanned = true;
		},
		(facts) => {
			facts.observed[6050].readAt += 1;
		},
		(facts) => {
			facts.observed[6050].head = "a".repeat(40);
		},
		(facts) => {
			delete facts.observed[6050];
		},
	]) {
		const f = waiting(t);
		const other = {
			...agent,
			workspace: "dev-6021",
			createdAt: now - 6 * hour,
			worktreeId: "repo::/two",
			orcaSessionId: nativeId,
		};
		f.agents.push(other);
		f.pages["issues/6015/sub_issues"].push([child(6021, time(now - 3 * hour))]);
		f.entries = [];
		coordinateCheck(f);
		const reads = f.calls.length;
		damage(f, edit);
		const { hits } = f.scan();
		assert.deepEqual(
			hits.map((h) => h.signal),
			["supervisor-unreadable", "stalled"],
			String(edit),
		);
		assert.equal(hits[1].sessionId, nativeId);
		assert.equal(
			f.calls.slice(reads).some((c) => c[0] === "gh"),
			false,
		);
		f.now += hour / 2;
		f.running.status = "completed";
		f.running.conclusion = "success";
		f.running.updated_at = time(f.now);
		const resumed = f.scan();
		assert.deepEqual(
			resumed.hits.map((h) => [h.signal, h.sessionId]),
			[["stalled", sessionId]],
		);
		assert.equal(f.scan(), null);
	}
});

test("unresolved CI checks do not establish a loop or erase unrelated repetitions", (t) => {
	for (const damageCI of [
		(facts) => {
			delete facts.pulls[6050].ci[0].requestedAt;
		},
		(facts) => {
			facts.pulls[6050].readAt -= hour;
		},
	]) {
		const f = waiting(t);
		readGitHubRound(f);
		damage(f, damageCI);
		assert.deepEqual(
			f.scan().hits.map((h) => h.signal),
			["supervisor-unreadable"],
		);
		f.entries.push(
			...Array.from({ length: 20 }, (_, i) => ({
				...tool("completed"),
				command: `gh issue view ${i}`,
				timestamp: time(now - minute),
			})),
		);
		const { hits } = f.scan();
		assert.deepEqual(
			hits.map((h) => h.signal),
			["loop"],
		);
		assert.equal(hits[0].repeats, 20);
	}
});

test("a shared deployment fault and a CI hold do not swallow valid PR evidence in the same session", (t) => {
	const f = waiting(t);
	f.pages["actions/workflows/deploy-pilot.yml/runs"] = new Error("PRIVATE");
	f.pages["issues/6015/sub_issues"].push([child(6021, time(now))]);
	f.agents[0].title = "Issue #6021";
	f.pages.pulls[1].push({
		...f.pull,
		number: 6051,
		body: "Refs #6021",
		head: { ...f.pull.head, ref: "another", sha: "c".repeat(40) },
	});
	f.pages["pulls/6051/commits"] = [[]];
	f.pages["pulls/6051/files"] = [
		[{ filename: "docs/new.md", additions: 801, status: "added" }],
	];
	f.entries = [{ ...tool("completed"), command: "git stash" }];
	readGitHubRound(f);
	damage(f, (facts) => {
		delete facts.pulls[6050].ci[0].requestedAt;
	});
	const { hits } = f.scan();
	assert.equal(hits.find((h) => h.signal === "drift")?.pr, 6051);
	assert.ok(hits.some((h) => h.signal === "overreach"));
	assert.ok(hits.some((h) => h.signal === "supervisor-unreadable"));
	assert.doesNotMatch(JSON.stringify(hits), /PRIVATE/);
});

test("a missing map decision cannot hide a separate PR anomaly on the affected session", (t) => {
	const f = outside(t, 6025, "- #6025 可以并发继续。");
	f.pages["issues/6015"] = new Error("PRIVATE");
	f.pages["pulls/6050/files"] = [
		[{ filename: "docs/new.md", additions: 801, status: "added" }],
	];
	const { hits } = f.scan();
	assert.deepEqual(
		hits.map((h) => h.signal),
		["drift"],
	);
	assert.equal(hits[0].pr, 6050);
});

function waitingCodex(t, offset, step, createdAt = now - 6 * hour) {
	const data = waiting(t);
	const f = codex(
		t,
		Array.from({ length: 20 }, (_, i) => ({
			...command(
				'text(await tools.exec_command({cmd:"gh run view 7788 --attempt 2 --json status"}))',
			),
			timestamp: time(requestedAt + offset + i * step),
		})),
	);
	f.pages = data.pages;
	f.git = data.git;
	f.agents[0].workspace = "dev-6016";
	const db = new DatabaseSync(
		join(f.home, "Library/Application Support/orca/agent-session-domain.db"),
	);
	db.prepare(
		"UPDATE agent_session_records SET record_json=json_set(record_json,'$.createdAt',?)",
	).run(createdAt);
	db.close();
	return f;
}
test("Codex rollout timestamps anchor the 6 and 10 minute boundaries, independent of the newer Orca window", (t) => {
	const configure = (offset, step) => waitingCodex(t, offset, step);
	assert.equal(configure(6 * minute, 10 * minute).scan(), null);
	assert.equal(
		configure(6 * minute - 1, 10 * minute).scan().hits[0].signal,
		"stalled",
	);
	assert.equal(
		configure(6 * minute, 10 * minute - 1).scan().hits[1].repeats,
		20,
	);
});
test("R2 equivalent JSON timestamps preserve bindings and both rollout boundaries", (t) => {
	const read = StatementSync.prototype.all;
	const batches = [];
	t.mock.method(StatementSync.prototype, "all", function (...args) {
		if (/FROM agent_session_records/.test(this.sourceSQL))
			batches.push(JSON.parse(args[0]));
		return read.apply(this, args);
	});
	const ms = now - 6 * hour;
	let firstKeys;
	for (const [offset, step, signals] of [
		[6 * minute, 10 * minute, []],
		[6 * minute - 1, 10 * minute, ["stalled"]],
		[6 * minute, 10 * minute - 1, ["stalled", "loop"]],
	]) {
		// node:sqlite binds a BigInt as INTEGER and a Number as REAL.
		for (const [value, kind, token] of [
			[BigInt(ms), "integer", String(ms)],
			[ms, "real", `${ms}.0`],
		]) {
			const f = waitingCodex(t, offset, step, value);
			const db = new DatabaseSync(
				join(
					f.home,
					"Library/Application Support/orca/agent-session-domain.db",
				),
				{ readOnly: true },
			);
			try {
				const row = db
					.prepare(`SELECT record_json -> '$.createdAt' AS token,
					json_type(record_json,'$.createdAt') AS kind,
					typeof(json_extract(record_json,'$.createdAt')) AS storage,
					json_extract(record_json,'$.createdAt') AS ms FROM agent_session_records`)
					.get();
				assert.deepEqual({ ...row }, { token, kind, storage: kind, ms });
			} finally {
				db.close();
			}
			const before = batches.length;
			const report = f.scan();
			const [s] = readCachedLanes(f).sessions;
			assert.deepEqual(batches.slice(before), [[sessionId]]);
			assert.deepEqual(
				[s.createdAt, s.thread, s.bindingError],
				[ms, nativeId, null],
			);
			assert.deepEqual(report?.hits.map((hit) => hit.signal) ?? [], signals);
			if (signals.includes("loop")) assert.equal(report.hits[1].repeats, 20);
			const keys = f.calls
				.map(([bin, ...argv]) => (bin === "gh" ? argv.at(-1) : argv.join(" ")))
				.sort();
			firstKeys ??= keys;
			assert.deepEqual(keys, firstKeys);
			assert.equal(new Set(keys).size, 17);
			assert.equal(keys.length, 17);
			assert.equal(f.requestCounts.size, 12);
			assert.deepEqual(
				keys.filter((k) => k.startsWith("agent ")),
				[
					`agent list --environment ${remote} --json`,
					"agent list --environment local --json",
					`agent read orca_session_id:${sessionId} --limit 100 --environment local --json`,
				],
			);
		}
	}
});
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
	f.now += hour / 2;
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

test("CI job metadata cannot invent a third failure across heads, runs or future attempts", (t) => {
	for (const mismatch of [
		{ head_sha: "d".repeat(40) },
		{ run_id: 4 },
		{ run_attempt: 2 },
		{ run_attempt: null },
	]) {
		const f = withPull(development(t));
		ci(f);
		Object.assign(
			f.pages["actions/runs/3/jobs"][0].jobs[0],
			{ name: "test" },
			mismatch,
		);
		assert.deepEqual(
			f.scan()?.hits.map((h) => h.signal),
			["supervisor-unreadable"],
		);
	}
});

test("a previous head's jobs remain observable without rereading the active head or double-counting duplicate sessions", (t) => {
	const f = withPull(development(t));
	const runs = ci(f);
	const older = "d".repeat(40);
	runs[2].head_sha = older;
	f.pages["actions/runs/3/jobs"][0].jobs[0].name = "test";
	f.pages["pulls/6050/commits"] = [
		[{ ...commit("feat: earlier"), sha: older }, commit("feat: current")],
	];
	f.agents.push({
		...f.agents[0],
		workspace: "review-6050",
		orcaSessionId: nativeId,
	});
	coordinateCheck(f);
	const found = f.scan();
	assert.deepEqual(
		found.hits.filter((h) => h.signal === "loop").map((h) => h.ciFailures),
		[3, 3],
	);
	const reads = f.calls.filter((c) => c[0] === "gh").map((c) => c.at(-1));
	assert.equal(reads.length, new Set(reads).size);
	assert.equal(reads.filter((r) => r.includes("ci.yml/runs")).length, 2);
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
	install(
		"gh",
		`for arg do last="$arg"; done
case "$last" in
	*deploy-pilot*) printf '%s' '[{"total_count":0,"workflow_runs":[]}]' ;;
	*state=closed*) printf '%s' '[]' ;;
	*) printf '%s' '[[]]' ;;
esac`,
	);
	const list = JSON.stringify({
		ok: true,
		result: {
			hostScope: { hostIds: ["local"], omittedHostIds: [] },
			agents: [{ ...agent, createdAt: Date.now() }],
		},
	});
	install(
		"orca",
		`if [ "$4" = ${remote} ]; then printf '%s' '{"ok":true,"result":{"hostScope":{"hostIds":["local"],"omittedHostIds":[]},"agents":[]}}'; elif [ "$2" = list ]; then printf '%s' '${list}'; else printf '%s' "$ENTRIES"; fi`,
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
	assert.equal(existsSync(f.state), false);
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
		[child(6016, time(now)), child(6018, time(now))],
	];
	f.pull.body += `\n<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: ${nativeId}\n<!-- agent-provenance:end -->`;
	mkdirSync(f.dir);
	publish(f, [startRecord({ ...f.agents[0], createdAt: now - hour })]);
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
		if (!call.at(-1).includes("state=closed"))
			assert.ok(call.includes("--paginate") && call.includes("--slurp"));
		if (call.includes("graphql"))
			assert.match(
				call.find((a) => a.startsWith("query=")),
				/^query=query\(/,
			);
		else
			assert.ok(
				call.at(-1).startsWith("repos/AgoraIO-Extensions/agent-infra/"),
			);
		assert.equal(call.includes("--method"), false);
	}
});

test("local-only scope excludes unrelated and finished sessions without reading history", (t) => {
	const f = fixture(t);
	f.agents = [
		{ ...agent, orcaSessionId: nativeId, repo: "other", workspace: "dev-6016" },
		{ ...agent, state: "done" },
		{
			...agent,
			orcaSessionId: `${sessionId.slice(0, -1)}8`,
			repo: "other",
			worktreeId: "repo::/some/other-agent-infra",
		},
	];
	assert.equal(f.scan(), null);
	assert.equal(
		f.calls.some((c) => c[0] === "gh"),
		false,
	);
	f.agents = [{ ...agent, repo: undefined }];
	f.entries = failures(5);
	assert.equal(f.scan(), null);
	f.now += hour / 2;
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

test("named open issue outside the map has no scope drift without another lane", (t) => {
	const f = development(t);
	f.git = f.git.replace("feat/6016-supervisor", "maintenance");
	f.agents[0].workspace = "maintenance";
	f.agents[0].title = "Issue #6016";
	f.pages["issues/6015/sub_issues"] = [[]];
	f.commit = now - hour;
	assert.equal(f.scan(), null);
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
	f.now += hour / 2;
	assert.equal(f.scan().hits[0].ciFailures, 3);
	const limited = withPull(development(t));
	limited.pages["pulls/6050/files"] = new Error(
		"HTTP 403 API rate limit exceeded PRIVATE",
	);
	assert.equal(limited.scan().hits[0].signal, "supervisor-unreadable");
	assert.ok(
		limited.calls
			.filter((c) => c[0] === "gh")
			.at(-1)
			.at(-1)
			.includes("/files?"),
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
	assert.equal(f.scan(), null);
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

test("supervise reports an open Issue claimed by another running lane as drift", (t) => {
	const f = fixture(t);
	const other = {
		...agent,
		orcaSessionId: "22222222-2222-4222-8222-222222222222",
		agent: "kiro",
		workspace: "maintenance",
	};
	const target = {
		...child(6020, time(now)),
		created_at: time(now),
		body: `<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${other.orcaSessionId}\n<!-- agent-provenance:end -->`,
	};
	f.agents = [agent, other];
	f.pages.issues = [[target]];
	f.pages["issues/6020/sub_issues"] = [[]];
	f.pages["issues/6020/comments"] = [[]];
	publish(f, [startRecord(other)]);
	const api = superviseGithub(f.run, f.dir, f.now, [], f.home);
	assert.equal(api.active(6020, agent.orcaSessionId), true);
	assert.equal(api.active(6020, other.orcaSessionId), false);
});

test("supervise emits drift for work under another active claim", (t) => {
	const f = withPull(development(t));
	const other = {
		...agent,
		orcaSessionId: "33333333-3333-4333-8333-333333333333",
		agent: "kiro",
		workspace: "maintenance",
	};
	f.issue.body = `<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${other.orcaSessionId}\n<!-- agent-provenance:end -->`;
	f.agents.push(other);
	publish(f, [startRecord(other)]);
	f.pull.body += `\n<!-- agent-provenance:start -->\nAgent: kiro\nAgent-Session-ID: kiro-${sessionId}\n<!-- agent-provenance:end -->`;
	f.entries = [{ ...tool("completed"), command: "git diff" }];
	const result = f.scan();
	assert.equal(result.hits.find((hit) => hit.signal === "drift")?.issue, 6016);
	assert.equal(
		result.hits.find((hit) => hit.signal === "drift")?.pr,
		undefined,
	);
});

test("R3 the root and item have independent claim periods and self-exclusion", (t) => {
	for (const [ownRoot, ownItem] of [
		[true, false],
		[false, true],
		[true, true],
	]) {
		const f = development(t);
		const other = {
			...agent,
			orcaSessionId: nativeId,
			worktreeId: "repo::/two",
			workspace: "maintenance",
		};
		f.agents.push(other);
		const claim = (own) =>
			`<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${own ? sessionId : nativeId}\n<!-- agent-provenance:end -->`;
		const root = { ...child(6060, time(now)), body: claim(ownRoot) };
		f.issue.body = claim(ownItem);
		f.pages.issues = [[root, f.issue]];
		f.children.set(6060, [f.issue]);
		publish(
			f,
			f.agents.map((s) => startRecord(s)),
		);
		f.commit = now - 1000;
		const api = superviseGithub(f.run, f.dir, now, [], f.home);
		assert.equal(api.active(6016, sessionId), !(ownRoot && ownItem));
		assert.equal(api.active(6060, sessionId), !ownRoot);
		assert.equal(api.active(6016, nativeId), true);
		assert.equal(api.active(6016, sessionId, now - 13 * hour), false);
		assert.deepEqual(
			f.scan()?.hits.map((h) => [h.sessionId, h.signal, h.issue]) ?? [],
			ownRoot && ownItem ? [] : [[sessionId, "drift", 6016]],
		);
	}
});

test("R2 a shared native thread never authorizes opening either session", (t) => {
	const f = codex(t, [command("git stash")]);
	const other = "33333333-3333-4333-8333-333333333333";
	f.agents.push({ ...f.agents[0], orcaSessionId: other });
	const db = new DatabaseSync(
		join(f.home, "Library/Application Support/orca/agent-session-domain.db"),
	);
	db.prepare(
		"INSERT INTO agent_session_records SELECT ?,adopted_native_id,record_json FROM agent_session_records WHERE session_id=?",
	).run(other, sessionId);
	db.close();
	assert.deepEqual(
		f.scan().hits.map((h) => [h.sessionId, h.source]),
		[
			[sessionId, "orca-binding"],
			[other, "orca-binding"],
		],
	);
	assert.equal(f.calls.length, 2);
	assert.equal(readCachedLanes(f).hosts.local.developers, 0);
});

test("R5 unknown or absent owner state suppresses drift and stall without suppressing other signals", (t) => {
	for (const mode of ["absent", "state", "origin"]) {
		const f = development(t);
		const other = {
			...agent,
			orcaSessionId: nativeId,
			worktreeId: "repo::/two",
			workspace: "maintenance",
		};
		if (mode === "state") delete other.state;
		if (mode !== "absent") f.agents.push(other);
		f.issue.body = `<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${nativeId}\n<!-- agent-provenance:end -->`;
		f.commit = now - 3 * hour;
		f.entries = failures(5);
		const result = f.scan();
		assert.deepEqual(
			result.hits.filter((h) => h.sessionId === sessionId).map((h) => h.signal),
			["loop"],
		);
		assert.equal(
			result.hits.filter((h) => h.signal === "supervisor-unreadable").length,
			1,
		);
		const plan = coordinateCheck(f);
		assert.deepEqual(
			plan.held.map((h) => [h.issue, h.reason]),
			[
				[
					6016,
					{
						absent: "session-missing",
						state: "session-unreadable",
						origin: "ownership-unreadable",
					}[mode],
				],
			],
		);
	}
});

test("a missing claim page does not mask independent PR evidence or turn it into a lane claim", (t) => {
	const f = withPull(development(t));
	f.issue.comments = 1;
	f.pages["pulls/6050/files"] = [
		[{ filename: "docs/guide.md", additions: 801, status: "added" }],
	];
	f.entries = failures(5);
	const hits = f.scan().hits;
	assert.deepEqual(
		hits.map((h) => h.source ?? h.signal),
		["github-round", "drift", "loop"],
	);
	assert.equal(hits[1].pr, 6050);
	assert.equal(hits[1].docLines, 801);
	assert.equal(hits[1].actionAt, undefined);
	assert.deepEqual(coordinateCheck(f).sessions, []);
});
