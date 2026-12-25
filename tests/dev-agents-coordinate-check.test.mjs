import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	coordinateCheck,
	limits,
	placement,
	readCachedLanes,
	readGitHubRound,
} from "../scripts/dev-agents/coordinate-check.mjs";
import {
	coordinator,
	publish,
	receipt,
	startRecord,
} from "./support/dev-agents-origin-fixture.mjs";

const remote = "10.90.0.129";

test("development caps match the current table in #6017", () => {
	assert.deepEqual(limits, {
		developers: { local: 10, [remote]: 5 },
	});
});

function host(developers, resources = {}) {
	return { developers, ...resources };
}

test("placement uses only development caps and ignores load, memory and swap", () => {
	const dev = { role: "dev" };
	const resources = {
		load: Number.POSITIVE_INFINITY,
		cores: 0,
		availableBytes: 0,
		memoryBytes: 0,
		swapUsed: Number.POSITIVE_INFINITY,
		swapTotal: 0,
	};
	const hosts = {
		local: host(0, resources),
		[remote]: host(0, resources),
	};
	assert.equal(placement(dev, hosts), remote);
	hosts[remote].developers = 5;
	assert.equal(placement(dev, hosts), "local");
	hosts.local.developers = 10;
	assert.equal(placement(dev, hosts), "queue");

	for (const role of ["review", "accept"]) {
		assert.equal(placement({ role }, hosts), "local");
		assert.equal(placement({ role, readOnly: true }, hosts), "local");
	}
});

test("an unreadable host is skipped while the other host remains eligible", () => {
	assert.equal(placement({ role: "dev" }, { [remote]: host(0) }), remote);
	assert.equal(placement({ role: "dev" }, { local: host(0) }), "local");
	assert.equal(placement({ role: "dev" }, {}), "queue");
});

const start = Date.parse("2026-12-22T15:30:00Z");
const interval = 30 * 60 * 1000;
const sha = "a".repeat(40);
const api = "repos/AgoraIO-Extensions/agent-infra/";
const children = "issues/6015/sub_issues";
const open = "pulls?state=open";
const closed = "pulls?state=closed&sort=updated&direction=desc";
const pilot =
	"actions/workflows/deploy-pilot.yml/runs?event=workflow_dispatch&branch=main";
const ci = (head) =>
	`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}`;
const repository = {
	id: 101,
	full_name: "AgoraIO-Extensions/agent-infra",
	fork: false,
};
const fork = { id: 102, full_name: "other/agent-infra", fork: true };
const issue = (number, ready = true) => ({
	number,
	user: { id: 13, type: "User" },
	author_association: "MEMBER",
	created_at: new Date(start - interval).toISOString(),
	state: "open",
	updated_at: new Date(start).toISOString(),
	repository_url: "https://api.github.com/repos/AgoraIO-Extensions/agent-infra",
	labels: ready ? [{ name: "ready-for-agent" }] : [],
	body: "PRIVATE",
	issue_dependencies_summary: { blocked_by: 0 },
});
const pull = (number, primary, head = sha) => ({
	number,
	user: { id: 17, type: "User", login: "author" },
	author_association: "COLLABORATOR",
	created_at: new Date(start - interval).toISOString(),
	body: `Refs #${primary}\n\nPRIVATE`,
	head: { sha: head, repo: repository },
	base: { repo: repository },
	state: "open",
	draft: false,
	updated_at: new Date(start).toISOString(),
	labels: [{ name: "agent:codex" }],
	merged_at: null,
});
function workflow(id, status = "in_progress", conclusion = null) {
	return {
		id,
		head_sha: sha,
		head_repository: repository,
		run_attempt: 1,
		status,
		conclusion,
		updated_at: new Date(start).toISOString(),
		pull_requests: [],
	};
}

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "coordinate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const f = {
		dir,
		home: dir,
		now: start,
		calls: [],
		agents: { local: [], [remote]: [] },
		reviewer: { botName: "独立评审", botId: "review-bot", items: [] },
		reviewChats: [],
		routes: {
			[children]: [],
			[open]: [],
			[closed]: [],
			[pilot]: [],
			[ci(sha)]: [],
		},
	};
	// Orca's agent list contains open chats, including those with a done turn.
	f.openAgents = (host) =>
		f.agents[host].filter(
			(row) =>
				!f.reviewChats.some((c) => c.id === row?.orcaSessionId && c.closed),
		);
	f.run = (bin, args) => {
		f.calls.push([bin, ...args]);
		if (bin === "gh") {
			if (args.includes("graphql")) {
				const number = args.at(-1).match(/^number=(\d+)$/)[1];
				const nodes = f.routes[`pulls/${number}/reviews`].map(
					({ id, commit_id, ...row }) => ({
						...row,
						fullDatabaseId: String(id),
						commit: { oid: commit_id },
					}),
				);
				return JSON.stringify([
					{ data: { repository: { pullRequest: { reviews: { nodes } } } } },
				]);
			}
			const path = args
				.at(-1)
				.replace(api, "")
				.replace(/[?&]per_page=100(?:&page=1)?$/, "");
			const data =
				f.routes[path] ??
				(/^issues\/\d+\/comments$/.test(path) ? [] : undefined);
			if (/^issues\/\d+$/.test(path) && data && !Array.isArray(data))
				return JSON.stringify(data);
			if (path === "issues?state=open" && !(path in f.routes))
				return JSON.stringify([f.routes[children]]);
			if (/^issues\/\d+\/sub_issues$/.test(path) && !(path in f.routes))
				return JSON.stringify([[]]);
			if (!Array.isArray(data)) throw new Error("PRIVATE unknown read");
			const page = path.includes("/runs?")
				? { total_count: data.length, workflow_runs: data }
				: data;
			return JSON.stringify(args.includes("--slurp") ? [page] : page);
		}
		if (args[0] === "agent" && args[1] === "list") {
			const host = args[args.indexOf("--environment") + 1];
			if (!f.agents[host]) throw new Error("PRIVATE");
			return JSON.stringify({
				ok: true,
				result: {
					hostScope: { hostIds: ["local"], omittedHostIds: [] },
					truncated: false,
					agents: f.openAgents(host),
				},
			});
		}
		if (args.slice(0, 3).join(" ") === "bot item list") {
			const url = args[args.indexOf("--link") + 1];
			const ref = url.replace("https://github.com/", "").replace("/pull/", "#");
			const items = f.reviewer.items.filter((item) =>
				item.links.some((link) => link.kind === "pr" && link.ref === ref),
			);
			return JSON.stringify({ ok: true, result: { ...f.reviewer, items } });
		}
		throw new Error("PRIVATE unknown command");
	};
	f.next = () => {
		const output = coordinateCheck(f);
		f.now += interval;
		return output;
	};
	return f;
}

test("one shared read per round, including PRs on the same head; no prose or raw errors in the result", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6017), issue(6021)];
	f.routes[open] = [pull(6024, 6017), pull(6026, 6021)];
	f.routes["pulls/6024/reviews"] = [];
	f.routes["pulls/6026/reviews"] = [];
	f.routes[ci(sha)] = [workflow(7)];
	const facts = readGitHubRound(f);
	assert.equal(facts.readAt, start);
	assert.equal(facts.pulls[6024].ci[0].id, 7);
	assert.equal(facts.pulls[6026].ci[0].attempt, 1);
	assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/);
	const githubCalls = f.calls.filter((call) => call[0] === "gh");
	const paths = githubCalls.map((call) => call.at(-1));
	assert.equal(paths.length, 13);
	assert.equal(paths.length, new Set(paths).size);
	assert.equal(f.calls.filter((call) => call.includes("graphql")).length, 2);
	assert.equal(paths.filter((path) => path.includes("/comments?")).length, 4);
	assert.ok(paths.some((path) => path.includes("deploy-pilot.yml")));
	assert.equal(
		f.calls.filter((call) => call.includes("agent") && call.includes("list"))
			.length,
		2,
	);
	for (const [bin, command, ...args] of githubCalls) {
		assert.equal(bin, "gh");
		assert.equal(command, "api");
		if (args.includes("graphql")) {
			const query = args[args.indexOf("-f") + 1];
			assert.match(query, /^query=query\(/);
			assert.match(query, /lastEditedAt/);
			assert.match(query, /pageInfo \{ hasNextPage endCursor \}/);
			assert.doesNotMatch(query, /\bmutation\b/i);
			assert.ok(args.includes("--paginate") && args.includes("--slurp"));
			continue;
		}
		assert.ok(args.at(-1).startsWith(api));
		assert.equal(
			args.some((flag) =>
				["-X", "--method", "--input", "-f", "-F"].includes(flag),
			),
			false,
		);
	}
	assert.deepEqual(readGitHubRound({ ...f, now: start + 5000 }), facts);
	assert.equal(f.calls.length, paths.length + 2);
	f.now += interval;
	assert.notEqual(readGitHubRound(f).round, facts.round);
	assert.equal(f.calls.length, (paths.length + 2) * 2);
});

function agent(workspace, state = "working") {
	return {
		workspace,
		state,
		repo: "agent-infra",
		hostId: "local",
		orcaSessionId: randomUUID(),
		agent: "kiro",
		worktreeId: `${randomUUID()}::/project`,
		createdAt: start - interval,
		kind: "chat",
		lastAssistantMessage: "PRIVATE",
	};
}

function fillDevelopers(f, name, count, start = name === remote ? 1000 : 2000) {
	f.agents[name] = Array.from({ length: count }, (_, i) =>
		agent(`dev-${start + i}`),
	);
}

test("new readiness is edge triggered, reserves slots for the whole batch and retries only queued work across midnight", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(1, false), issue(2, false)];
	f.agents[remote] = Array.from({ length: 4 }, (_, i) =>
		agent(`dev-${100 + i}`),
	);
	f.agents.local = Array.from({ length: 8 }, (_, i) => agent(`dev-${200 + i}`));
	for (const agents of Object.values(f.agents)) {
		agents.push(agent("review-100"), agent("accept-v1.2.3"));
	}
	assert.equal(f.next().events.length, 0);
	f.routes[children] = [issue(1), issue(2), issue(3), issue(4)];
	const ready = f.next();
	assert.deepEqual(
		ready.events.map((e) => e.type),
		Array(4).fill("issue-ready"),
	);
	assert.deepEqual(
		ready.sessions.map((s) => [s.workspace, s.placement]),
		[
			["dev-1", remote],
			["dev-2", "local"],
			["dev-3", "local"],
			["dev-4", "queue"],
		],
	);
	f.agents[remote].push(agent("dev-1"));
	f.agents.local.push(agent("dev-2"), agent("dev-3-coordination"));
	const full = f.next();
	assert.equal(full.events.length, 0);
	assert.equal(full.sessions.length, 0);
	f.agents.local[0].state = "done";
	const retry = f.next();
	assert.deepEqual(
		retry.sessions.map((s) => [s.workspace, s.placement]),
		[["dev-4", "local"]],
	);
	assert.equal(f.next().events.length, 0);
});

test("a batch can use five remote and ten local development slots, including rework", (t) => {
	const f = reviewFixture(t);
	f.routes["pulls/8/reviews"] = [review(1, sha)];
	for (let id = 2; id <= 16; id++) f.routes[children].push(issue(id));
	const result = f.next();
	assert.equal(result.sessions[0].pr, 8);
	assert.deepEqual(
		result.sessions.map((s) => s.placement),
		[...Array(5).fill(remote), ...Array(10).fill("local"), "queue"],
	);
});

test("an agent list read failure disables 129 without guessing its capacity", (t) => {
	const f = fixture(t);
	f.next();
	const run = f.run;
	f.run = (bin, args) => {
		if (
			args[0] === "agent" &&
			args.includes("--environment") &&
			args[args.indexOf("--environment") + 1] === remote
		)
			throw new Error("PRIVATE remote agent list unavailable");
		return run(bin, args);
	};
	f.routes[children] = [issue(1)];
	assert.equal(f.next().sessions[0].placement, "local");
	f.routes[children].push(issue(2));
	assert.equal(f.next().sessions[0].placement, "local");
	assert.deepEqual(f.next().held, [
		{ item: remote, reason: "agents-unreadable" },
	]);
});

test("coordinate-check reads session lists without resource probes", (t) => {
	const f = fixture(t);
	f.next();
	assert.equal(
		f.calls.some(
			([bin, ...args]) =>
				["sysctl", "vm_stat", "ssh"].includes(bin) ||
				args.some((arg) =>
					["vm.loadavg", "vm.swapusage"].some((field) =>
						String(arg).includes(field),
					),
				),
		),
		false,
	);
});

test("only native #6015 children can become work; dependency, ownership and other projects are respected", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [
		issue(1),
		issue(2),
		{ ...issue(3), issue_dependencies_summary: { blocked_by: 1 } },
		{
			...issue(4),
			repository_url: "https://api.github.com/repos/other/agent-infra",
		},
	];
	f.routes[open] = [pull(80, 6025), pull(81, 9876)];
	f.agents[remote] = [agent("dev-1-rework")];
	f.agents.local = [
		{ ...agent("dev-2"), repo: "unrelated" },
		agent("dev-2", "done"),
	];
	const result = f.next();
	assert.deepEqual(
		result.sessions.map((s) => [s.workspace, s.placement]),
		[["dev-2", remote]],
	);
	assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
	f.routes[children][2].issue_dependencies_summary.blocked_by = 0;
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["dev-3"],
	);
});

const review = (id, head, state = "CHANGES_REQUESTED", user = 1) => ({
	id,
	user: { id: user, type: "User" },
	author_association: "MEMBER",
	lastEditedAt: null,
	commit_id: head,
	state,
	body: "PRIVATE",
	submitted_at: new Date(start + id).toISOString(),
});

test("untrusted Issues and Issue discussions cannot create work or hold a map child", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [
		{ ...issue(1), author_association: "NONE" },
		{ ...issue(2), user: { id: 13, type: "Bot" }, labels: null },
		issue(3, false),
	];
	f.routes["issues/3/comments"] = [comment(1, "BLOCK")];
	const result = f.next();
	assert.deepEqual(result.events, []);
	assert.deepEqual(result.sessions, []);
	assert.deepEqual(result.held, []);
	assert.ok(f.calls.some((call) => call.at(-1).includes("issues/3/comments")));
});

test("external, Bot and fork PRs are ignored before references, labels, downstream reads and merge events", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [issue(1), issue(2, false)];
	f.routes[open] = [
		{ ...pull(8, 1), author_association: "NONE", labels: [] },
		{ ...pull(9, 1), user: { id: 17, type: "Bot" }, body: "Refs #1\nRefs #2" },
		{ ...pull(10, 1), head: { sha, repo: fork } },
		{ ...pull(11, 1), head: { sha, repo: { ...repository, id: 102 } } },
		{ ...pull(12, 1), head: { sha, repo: null } },
		{ ...pull(15, 1), head: { sha, repo: { ...repository, fork: true } } },
	];
	f.routes[closed] = [
		{ ...merged(13, 1, f.now), author_association: "CONTRIBUTOR" },
		{ ...merged(14, 1, f.now), head: { sha, repo: fork } },
	];
	const facts = readGitHubRound(f);
	assert.deepEqual(facts.pulls, {});
	assert.deepEqual(facts.held, []);
	assert.equal(f.calls.filter((call) => call.includes("graphql")).length, 0);
	const result = f.next();
	assert.deepEqual(
		result.events.map((e) => e.type),
		["issue-ready"],
	);
	assert.deepEqual(
		result.sessions.map((s) => s.workspace),
		["dev-1"],
	);
	assert.deepEqual(result.held, []);
});

function reviewFixture(t) {
	const f = fixture(t);
	f.routes[children] = [issue(1)];
	f.routes[open] = [pull(8, 1)];
	f.routes["pulls/8/reviews"] = [];
	f.routes["issues/8/comments"] = [];
	f.next();
	return f;
}

test("untrusted native requests cannot trigger development or freeze the PR, even with a trusted PASS", (t) => {
	const f = reviewFixture(t);
	f.routes["issues/8/comments"].push(comment(1, "PASS"));
	f.routes["pulls/8/reviews"] = [
		{ ...review(2, sha), author_association: "NONE" },
		{ ...review(3, sha), user: { type: "Bot", id: 17 } },
		{
			...review(4, sha),
			author_association: "CONTRIBUTOR",
			user: { type: "User", id: 5, login: "author" },
		},
	];
	const quiet = f.next();
	assert.deepEqual(quiet.events, []);
	assert.deepEqual(quiet.sessions, []);
	assert.deepEqual(quiet.held, []);
	f.routes["pulls/8/reviews"].push({
		...review(2, "broken", "APPROVED"),
		author_association: "NONE",
	});
	assert.deepEqual(f.next().held, []);
});

test("an external approval cannot cancel a trusted request; trusted native states survive body edits", (t) => {
	const f = reviewFixture(t);
	const reviews = f.routes["pulls/8/reviews"];
	const edit = {
		lastEditedAt: new Date(start + interval).toISOString(),
		body: "<!-- agent-review:start -->",
	};
	reviews.push({ ...review(1, sha), ...edit });
	const requested = f.next();
	assert.deepEqual(
		requested.events.map((e) => e.type),
		["changes-requested"],
	);
	assert.equal(requested.sessions[0].workspace, "dev-1");
	reviews.push({ ...review(2, sha, "APPROVED"), author_association: "NONE" });
	reviews.push({ ...review(3, sha, "APPROVED"), user: { type: "Bot", id: 1 } });
	assert.deepEqual(readGitHubRound(f).pulls[8].changes, [1]);
	assert.deepEqual(f.next().events, []);
	reviews.push({ ...review(4, sha, "APPROVED"), ...edit });
	const approved = f.next();
	assert.deepEqual(
		approved.events.map((e) => e.type),
		["review-updated"],
	);
	assert.equal(approved.sessions[0].workspace, "review-8");
});

test("losing trust in a native request is not an approval or a dismissal", (t) => {
	const f = reviewFixture(t);
	const request = review(1, sha);
	f.routes["pulls/8/reviews"].push(request);
	assert.equal(f.next().sessions[0].workspace, "dev-1");
	request.author_association = "NONE";
	const lost = f.next();
	assert.deepEqual(lost.held, []);
	assert.deepEqual(lost.events, []);
	assert.deepEqual(lost.sessions, []);
	f.routes["pulls/8/reviews"].push(review(2, sha));
	assert.equal(f.next().sessions[0].workspace, "dev-1");
	f.routes["pulls/8/reviews"][1].state = "DISMISSED";
	assert.equal(f.next().sessions[0].workspace, "review-8");
});

test("a fork run on the same SHA cannot wake or hold a trusted PR", (t) => {
	const f = reviewFixture(t);
	f.routes[ci(sha)] = [{ ...workflow(7), head_repository: fork }];
	assert.deepEqual(f.next().events, []);
	f.routes[ci(sha)][0].pull_requests = null;
	assert.deepEqual(f.next().held, []);
	f.routes[ci(sha)].push(workflow(8));
	assert.deepEqual(
		f.next().events[0].ci.map((run) => run.id),
		[8],
	);
});

test("a previously tracked PR that loses trust does not become a missing PR or replay queued work", (t) => {
	const f = reviewFixture(t);
	fillDevelopers(f, remote, 5);
	fillDevelopers(f, "local", 10);
	f.routes["pulls/8/reviews"] = [review(1, sha)];
	assert.equal(f.next().sessions[0].placement, "queue");
	f.routes[open][0].author_association = "NONE";
	const facts = readGitHubRound(f);
	assert.deepEqual(facts.held, []);
	assert.deepEqual(facts.pulls, {});
	const result = f.next();
	assert.deepEqual(result.held, []);
	assert.deepEqual(result.sessions, []);
	f.routes[open] = [];
	assert.deepEqual(f.next().held, []);
});

const comment = (id, verdict, head = sha) => ({
	id,
	user: { id: 23, type: "User" },
	author_association: "COLLABORATOR",
	created_at: new Date(start + id * 1000).toISOString(),
	updated_at: new Date(start + id * 1000).toISOString(),
	body: `PRIVATE\n\n<!-- agent-review:start -->
Verdict: ${verdict}
Head: ${head}
<!-- agent-review:end -->`,
});

for (const source of ["comment", "review"]) {
	test(`external, Bot and edited ${source} blocks cannot start or cancel rework or hold the PR`, (t) => {
		const f = reviewFixture(t);
		const rows =
			f.routes[source === "comment" ? "issues/8/comments" : "pulls/8/reviews"];
		const add = (verdict, fields) => {
			const id = rows.length + 1;
			const row = comment(id, verdict);
			rows.push({
				...(source === "comment"
					? row
					: { ...review(id, sha, "COMMENTED"), body: row.body }),
				...fields,
			});
		};
		const ignored = [
			{
				author_association: "CONTRIBUTOR",
				user: { type: "User", id: 18, login: "author" },
			},
			{ author_association: "NONE", user: { type: "User", id: "17" } },
			{ author_association: "OWNER", user: { type: "Bot", id: 17 } },
			{ author_association: "MEMBER", user: null },
			source === "comment"
				? { updated_at: new Date(start + interval).toISOString() }
				: { lastEditedAt: new Date(start + interval).toISOString() },
		];
		for (const fields of ignored) {
			add("BLOCK", fields);
			add("BLOCK", { ...fields, body: "<!-- agent-review:start -->" });
		}
		const quiet = f.next();
		assert.deepEqual(quiet.held, []);
		assert.deepEqual(quiet.events, []);
		assert.deepEqual(quiet.sessions, []);
		add("BLOCK", { author_association: "OWNER" });
		for (const fields of ignored) add("PASS", fields);
		const blocked = f.next();
		assert.deepEqual(blocked.held, []);
		assert.deepEqual(
			blocked.sessions.map((s) => s.workspace),
			["dev-1"],
		);
		add("PASS", { author_association: "MEMBER" });
		assert.deepEqual(readGitHubRound(f).pulls[8].changes, []);
		assert.deepEqual(f.next().sessions, []);
	});

	test(`a PR author's unchanged ${source} is trusted by immutable User ID despite a different login`, (t) => {
		const f = reviewFixture(t);
		const block = comment(1, "BLOCK");
		const row = {
			...(source === "comment"
				? block
				: { ...review(1, sha, "COMMENTED"), body: block.body }),
			author_association: "NONE",
			user: { id: 17, type: "User", login: "renamed" },
		};
		f.routes[
			source === "comment" ? "issues/8/comments" : "pulls/8/reviews"
		].push(row);
		assert.deepEqual(
			f.next().sessions.map((s) => s.workspace),
			["dev-1"],
		);
	});
}

test("a trusted reviewer can quote the marker inline before the real verdict", (t) => {
	const f = reviewFixture(t);
	const row = comment(1, "BLOCK");
	row.body = `See \`<!-- agent-review\` in the diff.\n\n${row.body}`;
	f.routes["issues/8/comments"].push(row);
	const result = f.next();
	assert.deepEqual(result.held, []);
	assert.deepEqual(
		result.sessions.map((s) => s.workspace),
		["dev-1"],
	);
});

test("a current-head BLOCK in a PR comment proposes rework once, including across a shared round", (t) => {
	const f = reviewFixture(t);
	f.routes["issues/8/comments"] = [
		comment(1, "BLOCK"),
		comment(2, "PASS", "b".repeat(40)),
	];
	const facts = readGitHubRound(f);
	const reads = f.calls.length;
	const result = f.next();
	assert.equal(f.calls.slice(reads).filter(([bin]) => bin === "gh").length, 0);
	assert.doesNotMatch(JSON.stringify([facts, result]), /PRIVATE|agent-review:/);
	assert.deepEqual(
		result.events.map((e) => e.type),
		["changes-requested"],
	);
	assert.deepEqual(
		result.sessions.map((s) => [s.workspace, s.pr, s.head]),
		[["dev-1", 8, sha]],
	);
	assert.deepEqual(f.next().events, []);
	const nextHead = "c".repeat(40);
	f.routes[open][0].head.sha = nextHead;
	f.routes[ci(nextHead)] = [];
	f.routes["issues/8/comments"][0] = {
		...comment(1, "BLOCK", nextHead),
		updated_at: new Date(f.now).toISOString(),
	};
	assert.deepEqual(
		f.next().events.map((e) => e.type),
		["pr-head"],
	);
	f.routes["issues/8/comments"].push(comment(3, "BLOCK", nextHead));
	assert.deepEqual(
		f.next().events.map((e) => [e.type, e.head]),
		[["changes-requested", nextHead]],
	);
});

test("no block, old-head BLOCK and current-head PASS never request rework", (t) => {
	const f = reviewFixture(t);
	const comments = f.routes["issues/8/comments"];
	for (const row of [
		{ ...comment(1), body: `**BLOCK** Head: ${sha}` },
		comment(2, "BLOCK", "b".repeat(40)),
		comment(3, "PASS"),
	]) {
		comments.push(row);
		const result = f.next();
		assert.deepEqual(result.held, []);
		assert.deepEqual(result.events, []);
		assert.deepEqual(result.sessions, []);
	}
});

test("the latest verdict on the same head wins even out of order and cancels queued rework", (t) => {
	const f = reviewFixture(t);
	const comments = f.routes["issues/8/comments"];
	comments.push(comment(3, "PASS"), comment(2, "BLOCK"));
	assert.deepEqual(f.next().events, []);
	fillDevelopers(f, remote, 5);
	fillDevelopers(f, "local", 10);
	comments.push(comment(4, "BLOCK"));
	assert.equal(f.next().sessions[0].placement, "queue");
	comments.unshift({
		...comment(5, "PASS"),
		created_at: comment(4).created_at,
		updated_at: comment(4).updated_at,
	});
	assert.deepEqual(f.next().sessions, []);
	assert.deepEqual(f.next().sessions, []);
});

test("malformed verdicts hold only the affected PR and recover without replaying other work", (t) => {
	const f = reviewFixture(t);
	f.routes[children].push(issue(2));
	f.routes[open].push(pull(9, 2));
	f.routes["pulls/9/reviews"] = [];
	f.routes["issues/9/comments"] = [comment(7, "BLOCK")];
	const good = comment(1, "BLOCK");
	for (const [i, body] of [
		comment(1, "REJECT").body,
		comment(1, "BLOCK", sha.slice(0, 7)).body,
		good.body.replace("Verdict: BLOCK", "Verdict: BLOCK\nVerdict: PASS"),
		good.body.replace("<!-- agent-review:end -->", ""),
		`${good.body}\n${good.body}`,
	].entries()) {
		f.routes["issues/8/comments"] = [{ ...good, body }];
		const result = f.next();
		assert.deepEqual(result.held, [
			{ item: "pr:8", issue: 1, reason: "invalid-review-block" },
		]);
		assert.deepEqual(
			result.sessions.map((s) => s.workspace),
			i === 0 ? ["dev-2"] : [],
		);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
	}
	f.routes["issues/8/comments"] = [good, comment(good.id, "PASS")];
	assert.deepEqual(f.next().held, [
		{ item: "pr:8", issue: 1, reason: "conflict" },
	]);
	f.routes["issues/8/comments"] = [good];
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["dev-1"],
	);
});

test("a structured review body also counts and PASS cannot override native CHANGES_REQUESTED", (t) => {
	const f = reviewFixture(t);
	const reviews = f.routes["pulls/8/reviews"];
	reviews.push({
		...review(1, "b".repeat(40), "COMMENTED"),
		id: 6_000_000_001,
		body: comment(1, "BLOCK").body,
	});
	assert.deepEqual(f.next().held, [
		{ item: "pr:8", issue: 1, reason: "conflict" },
	]);
	reviews[0].commit_id = sha;
	const result = f.next();
	assert.equal(result.events[0].type, "changes-requested");
	assert.deepEqual(result.events[0].changes, ["review:6000000001"]);
	f.routes["issues/8/comments"].push(comment(2, "PASS"));
	assert.deepEqual(f.next().sessions, []);
	reviews.push(review(2, sha));
	const native = f.next();
	assert.deepEqual(
		native.events.map((e) => e.type),
		["changes-requested"],
	);
	assert.equal(native.sessions[0].workspace, "dev-1");
});

test("a BLOCK during review is handed to development only after the reviewer leaves", (t) => {
	const f = reviewFixture(t);
	f.agents.local = [agent("review-8")];
	f.routes["issues/8/comments"].push(comment(1, "BLOCK"));
	assert.deepEqual(f.next().sessions, []);
	f.agents.local = [];
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["dev-1"],
	);
	assert.deepEqual(f.next().sessions, []);
});

const chatId = "10000000-0000-4000-8000-000000000008";
function openReviews(t, ...numbers) {
	const f = fixture(t);
	f.next();
	for (const [i, number] of numbers.entries()) {
		f.routes[children].push(issue(i + 1));
		f.routes[open].push(pull(number, i + 1));
		f.routes[`pulls/${number}/reviews`] = [];
	}
	return f;
}

function linkReview(f, number, id = chatId) {
	const { botId, botName: name } = f.reviewer;
	const ref = `AgoraIO-Extensions/agent-infra#${number}`;
	const url = `https://github.com/AgoraIO-Extensions/agent-infra/pull/${number}`;
	const item = {
		owner: { botId, name },
		assignee: { kind: "bot", botId, name },
		chat: { kind: "chat", id, title: "PRIVATE" },
		status: "waiting",
		closedAt: null,
		links: [{ kind: "pr", ref, pr: { number, ref, url } }],
		description: "PRIVATE",
	};
	f.reviewer.items.push(item);
	f.reviewChats.push({ id, closed: false });
	f.agents.local.push({
		...agent(name, "done"),
		repo: undefined,
		kind: "chat",
		agent: "dsh",
		worktreeId: `folder:${id}`,
		orcaSessionId: id,
	});
	return item;
}

test("an open dsh chat with a done turn keeps its PR across a GitHub BLOCK and a new head", (t) => {
	const f = openReviews(t, 8);
	const [pr] = f.routes[open];
	linkReview(f, 8);
	const opened = f.next();
	assert.deepEqual(opened.sessions, []);
	assert.deepEqual(opened.held, []);
	const calls = f.calls.filter(([, command]) => command === "bot");
	assert.equal(calls.length, 1);
	assert.equal(
		calls[0].slice(1).join(" "),
		"bot item list --bot 独立评审 --all --link https://github.com/AgoraIO-Extensions/agent-infra/pull/8 --environment local --json",
	);
	f.routes[ci(sha)] = [workflow(1)];
	assert.deepEqual(f.next().events, []);
	f.routes["issues/8/comments"] = [comment(3, "BLOCK")];
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["dev-1"],
	);
	pr.head.sha = "b".repeat(40);
	f.routes[ci(pr.head.sha)] = [];
	const updated = f.next();
	assert.deepEqual(updated.sessions, []);
	assert.deepEqual(
		updated.events.map((e) => [e.type, e.issue, e.pr, e.head, e.bot, e.chat]),
		[["pr-head", 1, 8, pr.head.sha, "独立评审", chatId]],
	);
	assert.doesNotMatch(JSON.stringify(updated), /PRIVATE/);
	assert.deepEqual(f.next().events, []);
	pr.draft = true;
	pr.head.sha = "c".repeat(40);
	f.routes[ci(pr.head.sha)] = [];
	assert.deepEqual(f.next().events, []);
	pr.draft = false;
	assert.deepEqual(
		f.next().events.map((e) => [e.head, e.chat]),
		[[pr.head.sha, chatId]],
	);
});

for (const [status, cache] of [
	["in_progress", "present"],
	["needs_you", "present"],
	["waiting", "null"],
	["in_progress", "null"],
	["needs_you", "absent"],
	["planned", "absent"],
]) {
	test(`open review item ${status} with ${cache} PR snapshot reuses its chat once per head`, (t) => {
		const f = openReviews(t, 8);
		const item = linkReview(f, 8);
		item.status = status;
		if (cache === "null") item.links[0].pr = null;
		if (cache === "absent") delete item.links[0].pr;
		const opened = f.next();
		assert.deepEqual(opened.held, []);
		assert.deepEqual(opened.sessions, []);
		assert.deepEqual(opened.events, []);
		const head = "b".repeat(40);
		f.routes[open][0].head.sha = head;
		f.routes[ci(head)] = [];
		const updated = f.next();
		assert.deepEqual(updated.held, []);
		assert.deepEqual(updated.sessions, []);
		assert.deepEqual(
			updated.events.map((e) => [e.type, e.pr, e.head, e.bot, e.chat]),
			[["pr-head", 8, head, "独立评审", chatId]],
		);
		const repeated = f.next();
		assert.deepEqual(repeated.events, []);
		assert.deepEqual(repeated.sessions, []);
	});
}

test("a chat first seen during BLOCK remains reserved when its link disappears at the next head", (t) => {
	const f = openReviews(t, 8);
	const [pr] = f.routes[open];
	pr.labels = [{ name: "agent:kiro" }];
	const item = linkReview(f, 8);
	f.routes["issues/8/comments"] = [comment(3, "BLOCK")];
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["dev-1"],
	);
	pr.head.sha = "b".repeat(40);
	f.routes[ci(pr.head.sha)] = [];
	f.reviewer.items = [];
	const missing = f.next();
	assert.deepEqual(missing.sessions, []);
	assert.deepEqual(missing.held, [
		{ item: "pr:8", issue: 1, reason: "review-chat-missing" },
	]);
	f.reviewer.items = [item];
	assert.deepEqual(
		f.next().events.map((e) => [e.type, e.head, e.chat]),
		[["pr-head", pr.head.sha, chatId]],
	);
	assert.deepEqual(f.next().events, []);
});

test("a review source failure cannot suppress GitHub rework or assign dsh to review its own PR", (t) => {
	const f = openReviews(t, 8, 9);
	f.routes["issues/8/comments"] = [comment(1, "BLOCK")];
	f.routes[open][1].labels = [{ name: "agent:dsh" }];
	linkReview(f, 9);
	const local = f.agents.local;
	delete f.agents.local;
	const rework = f.next();
	assert.deepEqual(
		rework.sessions.map((s) => [s.workspace, s.placement]),
		[["dev-1", remote]],
	);
	f.agents.local = local;
	const conflict = f.next();
	assert.deepEqual(conflict.held, [
		{ item: "pr:9", issue: 2, reason: "review-chat-conflict" },
	]);
	assert.deepEqual(conflict.sessions, []);
	assert.deepEqual(conflict.events, []);
});

test("only a unique open review item can route a new head; bad records hold that PR until recovery", (t) => {
	const f = openReviews(t, 8);
	const item = linkReview(f, 8);
	f.next();
	const head = "b".repeat(40);
	f.routes[open][0].head.sha = head;
	f.routes[ci(head)] = [];
	f.routes[children].push(issue(2));
	f.routes[open].push(pull(9, 2));
	f.routes["pulls/9/reviews"] = [];
	const link = item.links[0];
	// Inject bad results even when the caller used the correct --link filter.
	const run = f.run;
	f.run = (bin, args) =>
		args[0] === "bot" && args.includes(link.pr.url)
			? JSON.stringify({ ok: true, result: f.reviewer })
			: run(bin, args);
	const unaffected = [];
	function expectHold(reason, ...items) {
		f.reviewer.items = items;
		const result = f.next();
		assert.deepEqual(result.held, [
			{ item: "pr:8", issue: 1, reason: `review-chat-${reason}` },
		]);
		assert.equal(
			result.events.some((e) => e.pr === 8),
			false,
		);
		unaffected.push(...result.sessions.map((s) => s.pr));
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
	}
	for (const status of ["done", "canceled"]) {
		expectHold("closed", { ...item, status, closedAt: start });
		expectHold("closed", { ...item, status, links: [{ ...link, pr: null }] });
	}
	expectHold("missing");
	expectHold("conflict", item, item);
	for (const patch of [
		{ owner: { ...item.owner, botId: "other" } },
		{ owner: { ...item.owner, name: "独立评审助手" } },
		{ assignee: { ...item.assignee, name: "独立评审助手" } },
		{ links: [{ ...link, ref: undefined }] },
		{ links: [{ kind: "pr", pr: null }] },
		{ links: [{ ...link, ref: `${link.ref}0`, pr: null }] },
		{ links: [{ ...link, kind: "url" }] },
		{ links: [link, { ...link, pr: null }] },
		{ links: [{ ...link, ref: "other/agent-infra#8" }] },
		{ links: [{ ...link, ref: "other/agent-infra#8", pr: null }] },
		{ links: [{ ...link, pr: { ...link.pr, ref: "other/agent-infra#8" } }] },
		{ links: [{ ...link, pr: { ...link.pr, url: `${link.pr.url}0` } }] },
		{ links: [{ ...link, pr: { ...link.pr, number: 80 } }] },
		{ chat: { ...item.chat, kind: "home" } },
		{ chat: { ...item.chat, id: "20000000-0000-4000-8000-000000000008" } },
	])
		expectHold("conflict", { ...item, ...patch });
	for (const status of ["unknown", "in-progress", "needs-you"])
		expectHold("unreadable", { ...item, status });
	const [chat] = f.reviewChats;
	chat.closed = true;
	expectHold("missing", item);
	chat.closed = false;
	f.agents.local[0].agent = "codex";
	expectHold("missing", item);
	f.agents.local[0].agent = "dsh";
	f.agents.local[0].workspace = "独立评审助手";
	expectHold("missing", item);
	f.agents.local[0].workspace = "独立评审";
	assert.deepEqual(unaffected, [9]);
	f.reviewer.items = [
		{ ...item, status: "needs_you", links: [{ ...link, pr: null }] },
	];
	const recovered = f.next();
	assert.deepEqual(
		recovered.events.map((e) => [e.pr, e.head, e.chat]),
		[[8, head, chatId]],
	);
	assert.deepEqual(recovered.sessions, []);
	assert.deepEqual(f.next().events, []);
});

test("an unconfirmed chat is never recreated on CI, rework or a new head", (t) => {
	const f = openReviews(t, 8);
	// An unrelated item, identical titles and prefix matches are not links.
	const unrelated = linkReview(f, 80);
	unrelated.chat.title = "agent-infra PR #8";
	f.agents.local.push(agent("review-80"), agent("review-8.other"));
	const opened = f.next();
	assert.deepEqual(
		opened.sessions.map((s) => [s.bot, s.chat]),
		[["独立评审", "new"]],
	);
	f.routes[ci(sha)] = [workflow(1)];
	assert.deepEqual(f.next().sessions, []);
	f.routes["pulls/8/reviews"].push(review(1, sha));
	assert.equal(f.next().sessions[0].workspace, "dev-1");
	const head = "b".repeat(40);
	f.routes[open][0].head.sha = head;
	f.routes[ci(head)] = [];
	const unconfirmed = f.next();
	assert.deepEqual(unconfirmed.sessions, []);
	assert.equal(unconfirmed.held[0].reason, "review-chat-missing");
	const id = "10000000-0000-4000-8000-000000000009";
	linkReview(f, 8, id);
	assert.deepEqual(
		f.next().events.map((e) => [e.type, e.chat]),
		[["pr-head", id]],
	);
	assert.deepEqual(f.next().events, []);
});

test("one chat cannot own two PRs or compete with a live legacy reviewer", (t) => {
	const f = openReviews(t, 8, 9);
	f.routes[children].push(issue(3));
	linkReview(f, 8);
	linkReview(f, 9);
	f.agents.local.pop();
	f.reviewChats.pop();
	const shared = f.next();
	assert.deepEqual(
		shared.held.map((h) => h.item),
		["pr:8", "pr:9"],
	);
	assert.deepEqual(
		shared.sessions.map((s) => s.workspace),
		["dev-3"],
	);
	f.reviewer.items.pop();
	f.agents[remote].push(agent("review-8"), agent("review-9"));
	const legacy = f.next();
	assert.deepEqual(legacy.held, [
		{ item: "pr:8", issue: 1, reason: "review-chat-conflict" },
	]);
	assert.deepEqual(legacy.sessions, []);
});

test("a closed first record disappearing cannot authorize a replacement after a deferred handoff", (t) => {
	const f = openReviews(t, 8);
	f.agents[remote] = [agent("dev-1")];
	assert.deepEqual(f.next().sessions, []);
	const item = linkReview(f, 8);
	item.closedAt = start;
	item.status = "done";
	assert.equal(f.next().held[0].reason, "review-chat-closed");
	f.agents[remote] = [];
	f.reviewer.items = [];
	const missing = f.next();
	assert.deepEqual(missing.sessions, []);
	assert.equal(missing.held[0].reason, "review-chat-missing");
});

test("incomplete bot reads isolate the affected PR without exposing messages or replaying the other PR", (t) => {
	const f = openReviews(t, 8, 9);
	const run = f.run;
	let broken = true;
	f.run = (bin, args) => {
		if (
			args[0] !== "bot" ||
			!args.includes("https://github.com/AgoraIO-Extensions/agent-infra/pull/8")
		)
			return run(bin, args);
		if (broken) throw new Error("PRIVATE");
		return JSON.stringify({
			ok: true,
			result: { ...f.reviewer, nextCursor: "PRIVATE" },
		});
	};
	for (const expected of [[9], []]) {
		const result = f.next();
		assert.deepEqual(result.held, [
			{ item: "pr:8", issue: 1, reason: "review-chat-unreadable" },
		]);
		assert.deepEqual(
			result.sessions.map((s) => s.pr),
			expected,
		);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
		broken = false;
	}
	f.run = run;
	assert.deepEqual(
		f.next().sessions.map((s) => s.pr),
		[8],
	);
	assert.deepEqual(f.next().events, []);
});

test("opening, updating, requesting changes and reviewing again use the current head and separate models", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6017)];
	f.next();
	const pr = pull(6024, 6017);
	f.routes[open] = [pr];
	const reviews = [];
	f.routes["pulls/6024/reviews"] = reviews;
	const opened = f.next();
	assert.deepEqual(
		opened.events.map((e) => e.type),
		["pr-opened"],
	);
	assert.deepEqual(
		opened.sessions.map((s) => [s.workspace, s.agent, s.head, s.placement]),
		[["review-6024", "dsh", sha, "local"]],
	);
	linkReview(f, 6024);
	assert.equal(f.next().events.length, 0);
	const newHead = "b".repeat(40);
	pr.head.sha = newHead;
	f.routes[ci(newHead)] = [];
	reviews.push(review(1, sha));
	const updated = f.next();
	assert.deepEqual(
		updated.events.map((e) => e.type),
		["pr-head"],
	);
	assert.equal(updated.events[0].head, newHead);
	assert.equal(updated.events[0].chat, chatId);
	assert.deepEqual(updated.sessions, []);
	reviews.push(review(2, newHead), review(3, newHead, "COMMENTED"));
	const rework = f.next();
	assert.deepEqual(
		rework.events.map((e) => e.type),
		["changes-requested"],
	);
	assert.deepEqual(
		rework.sessions.map((s) => [s.workspace, s.pr, s.head, s.placement]),
		[["dev-6017", 6024, newHead, remote]],
	);
	assert.equal(f.next().events.length, 0);
	reviews.push(review(4, newHead, "APPROVED"));
	const resumed = f.next();
	assert.deepEqual(
		resumed.events.map((e) => [e.type, e.chat]),
		[["review-updated", chatId]],
	);
	assert.deepEqual(resumed.sessions, []);
	f.routes[children].push(issue(6021), issue(6022));
	f.routes[open].push({
		...pull(6026, 6021),
		labels: [{ name: "agent:kiro" }],
	});
	f.routes["pulls/6026/reviews"] = [];
	f.routes[open].push({ ...pull(6027, 6022), labels: [{ name: "agent:dsh" }] });
	f.routes["pulls/6027/reviews"] = [];
	assert.deepEqual(
		f.next().sessions.map((s) => [s.workspace, s.agent, s.bot, s.chat]),
		[
			["review-6026", "dsh", "独立评审", "new"],
			["review-6027", "codex", undefined, undefined],
		],
	);
});

test("an active owner takes PR and CI changes without another session; hand off after development ends", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [issue(6017)];
	f.routes[open] = [{ ...pull(6024, 6017), labels: [{ name: "agent:dsh" }] }];
	f.routes["pulls/6024/reviews"] = [];
	f.agents[remote] = [agent("dev-6017-coordinate")];
	assert.deepEqual(f.next().sessions, []);
	f.agents[remote] = [];
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["review-6024"],
	);
	f.agents.local = [agent("review-6024", "waiting")];
	f.routes[ci(sha)] = [workflow(9)];
	assert.equal(f.next().sessions.length, 0);
	f.routes[ci(sha)] = [workflow(9, "completed", "success")];
	assert.equal(f.next().sessions.length, 0);
	f.agents.local = [];
	assert.equal(f.next().sessions.length, 0);
	f.routes[ci(sha)] = [{ ...workflow(9), run_attempt: 2 }];
	const ciChange = f.next();
	assert.equal(ciChange.events[0].type, "ci-changed");
	assert.deepEqual(
		ciChange.events[0].ci.map((r) => [r.id, r.attempt, r.status]),
		[[9, 2, "in_progress"]],
	);
	assert.equal(ciChange.sessions[0].workspace, "review-6024");
});

test("draft PRs suppress duplicate development and do not start review until ready", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [issue(6017)];
	f.routes[open] = [{ ...pull(6024, 6017), draft: true }];
	f.routes["pulls/6024/reviews"] = [];
	assert.equal(f.next().sessions.length, 0);
	f.routes[open][0].draft = false;
	assert.equal(f.next().sessions[0].workspace, "review-6024");
});

const merged = (number, primary, at = start + interval) => ({
	...pull(number, primary),
	state: "closed",
	merged_at: new Date(at).toISOString(),
	updated_at: new Date(at).toISOString(),
	merge_commit_sha: "e".repeat(40),
});
const tag = "v1.2.3-pilot.4";
const deployment = (id, status = "in_progress", conclusion = null) => ({
	...workflow(id, status, conclusion),
	run_number: id,
	event: "workflow_dispatch",
	head_branch: "main",
	display_title: `workflow_dispatch | deploy-pilot | ${tag}`,
});

test("a merged PR that loses trust cannot resume a queued release or demand a tag", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(1)];
	f.next();
	const run = f.run;
	let localUnavailable = true;
	f.run = (bin, args) => {
		if (
			localUnavailable &&
			args[0] === "agent" &&
			args.includes("--environment") &&
			args[args.indexOf("--environment") + 1] === "local"
		)
			throw new Error("PRIVATE local agent list unavailable");
		return run(bin, args);
	};
	const pr = merged(8, 1, f.now);
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: tag, commit: { sha: pr.merge_commit_sha } }];
	assert.equal(f.next().sessions[0].placement, "queue");
	localUnavailable = false;
	pr.author_association = "NONE";
	delete f.routes.tags;
	const result = f.next();
	assert.deepEqual(result.held, []);
	assert.deepEqual(result.sessions, []);
	assert.deepEqual(result.events, []);
	assert.deepEqual(f.next().held, []);
});

test("merges use a unique tag at the merge commit, including a PR opened and merged between rounds", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.next();
	const pr = merged(6004, 6001);
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: "v2.0.0", commit: { sha } }];
	const pending = f.next();
	assert.equal(pending.events[0].type, "pr-merged");
	assert.equal(pending.events[0].merge, pr.merge_commit_sha);
	assert.equal(pending.sessions.length, 0);
	assert.equal(pending.held[0].reason, "release-tag-missing");
	f.routes.tags.push({ name: tag, commit: { sha: pr.merge_commit_sha } });
	const tagged = f.next();
	assert.deepEqual(
		tagged.sessions.map((s) => [s.workspace, s.placement, s.agent, s.merge]),
		[[`release-${tag}`, "local", "codex", pr.merge_commit_sha]],
	);
	assert.equal(f.next().events.length, 0);
});

test("an open PR is merged once; a queued release is cancelled if deployment is underway", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.routes[open] = [pull(6004, 6001)];
	f.routes["pulls/6004/reviews"] = [];
	f.next();
	const pr = merged(6004, 6001);
	f.routes[open] = [];
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: tag, commit: { sha: pr.merge_commit_sha } }];
	const run = f.run;
	let localUnavailable = true;
	f.run = (bin, args) => {
		if (
			localUnavailable &&
			args[0] === "agent" &&
			args.includes("--environment") &&
			args[args.indexOf("--environment") + 1] === "local"
		)
			throw new Error("PRIVATE local agent list unavailable");
		return run(bin, args);
	};
	const complete = f.next();
	assert.equal(complete.events[0].type, "pr-merged");
	assert.equal(complete.sessions[0].placement, "queue");
	localUnavailable = false;
	f.routes[pilot] = [deployment(71)];
	assert.equal(f.next().sessions.length, 0);
	f.routes[pilot] = [deployment(71, "completed", "success")];
	const success = f.next();
	assert.deepEqual(
		success.events.map((e) => [e.type, e.run, e.attempt, e.conclusion]),
		[["deploy-pilot-completed", 71, 1, "success"]],
	);
	assert.deepEqual(
		success.sessions.map((s) => [s.workspace, s.agent, s.issue, s.placement]),
		[[`accept-${tag}`, "kiro", 6001, "local"]],
	);
	assert.equal(f.next().events.length, 0);
});

test("failed deployment proposes investigation only; a later successful attempt is separate", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.next();
	f.routes[pilot] = [deployment(40, "completed", "failure")];
	const failed = f.next();
	assert.equal(failed.sessions[0].workspace, `release-${tag}`);
	assert.equal(failed.sessions[0].action, "investigate");
	f.routes[pilot] = [
		{ ...deployment(40, "completed", "success"), run_attempt: 2 },
	];
	f.agents.local = [agent(`accept-${tag}`)];
	assert.equal(f.next().sessions.length, 0);
	f.agents.local = [];
	assert.equal(f.next().sessions.length, 0);
	f.routes[children] = [];
	f.routes[pilot] = [deployment(41, "completed", "success")];
	assert.equal(f.next().sessions.length, 0);
});

function corrupt(f, change, name = "github") {
	const db = new DatabaseSync(join(f.dir, "coordinate", "rounds.sqlite"));
	try {
		const row = JSON.parse(
			db.prepare("SELECT data FROM records WHERE name=?").get(name).data,
		);
		change(row);
		db.prepare("UPDATE records SET data=? WHERE name=?").run(
			JSON.stringify(row),
			name,
		);
	} finally {
		db.close();
	}
}

test("missing, stale or conflicting shared fields freeze only affected items, then resume from their last good facts", (t) => {
	const f = fixture(t);
	f.routes[children] = [1, 2, 3, 4, 5].map((n) => issue(n, false));
	f.next();
	f.routes[children] = [1, 2, 3, 4, 5].map((n) => issue(n));
	f.routes[open] = [pull(8, 3), pull(9, 4)];
	f.routes["pulls/8/reviews"] = [];
	f.routes["pulls/9/reviews"] = [];
	readGitHubRound(f);
	const reads = f.calls.length;
	corrupt(f, (data) => {
		data.ignoredPulls = {};
		data.issues[1].readAt -= interval;
		delete data.issues[2].ready;
		delete data.pulls[8].head;
		data.pulls[9].ci = [{ id: 44, status: "completed", conclusion: null }];
	});
	const result = f.next();
	assert.deepEqual(
		result.sessions.map((s) => s.workspace),
		["dev-5"],
	);
	assert.deepEqual(result.held.map((h) => h.item).sort(), [
		"issue:1",
		"issue:2",
		"pr:8",
		"pr:9",
	]);
	assert.ok(result.held.every((h) => h.reason));
	assert.equal(f.calls.slice(reads).filter((c) => c[0] === "gh").length, 0);
	const recovery = f.next();
	assert.deepEqual(recovery.sessions.map((s) => s.workspace).sort(), [
		"dev-1",
		"dev-2",
		"review-8",
		"review-9",
	]);
	assert.equal(f.next().events.length, 0);
});

test("an unreadable PR or missing membership cannot turn an active PR back into ready work", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6017), issue(6021, false)];
	f.routes[open] = [pull(6024, 6017)];
	f.routes["pulls/6024/reviews"] = [];
	f.next();
	f.routes[children] = [issue(6017), issue(6021)];
	delete f.routes["pulls/6024/reviews"];
	const bad = f.next();
	assert.deepEqual(
		bad.sessions.map((s) => s.workspace),
		["dev-6021"],
	);
	assert.equal(bad.held[0].item, "pr:6024");
	assert.doesNotMatch(JSON.stringify(bad), /PRIVATE/);
	f.routes["pulls/6024/reviews"] = [];
	assert.equal(f.next().sessions.length, 0);
	delete f.routes[children];
	assert.equal(f.next().sessions.length, 0);
	f.routes[children] = [issue(6017), issue(6021)];
	assert.equal(f.next().sessions.length, 0);
	delete f.routes[open];
	f.routes[children].push(issue(6001));
	assert.equal(f.next().sessions.length, 0);
	f.routes[open] = [pull(6024, 6017)];
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["dev-6001"],
	);
});

test("conflicts, old attempts and missing evidence never replay a deployment or a CI result", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001), issue(6017)];
	f.routes[open] = [pull(6024, 6017)];
	f.routes["pulls/6024/reviews"] = [];
	f.routes[ci(sha)] = [
		{ ...workflow(9, "completed", "failure"), run_attempt: 2 },
	];
	f.routes[pilot] = [
		{ ...deployment(40, "completed", "success"), run_attempt: 2 },
	];
	f.next();
	f.routes[pilot] = [deployment(40, "completed", "failure")];
	f.routes[ci(sha)] = [workflow(9, "completed", "success")];
	f.routes[children].push(issue(6021), issue(42), issue(42, false), issue(42));
	const bad = f.next();
	assert.deepEqual(
		bad.sessions.map((s) => s.workspace),
		["dev-6021"],
	);
	assert.deepEqual(bad.held.map((h) => h.item).sort(), [
		"deploy:40",
		"issue:42",
		"pr:6024",
	]);
	f.routes[pilot] = [
		{ ...deployment(40, "completed", "success"), run_attempt: 2 },
	];
	f.routes[ci(sha)] = [
		{ ...workflow(9, "completed", "failure"), run_attempt: 2 },
	];
	f.routes[children].length = 3;
	assert.equal(f.next().events.length, 0);
	f.routes[pilot] = [
		{ ...deployment(40, "completed", "failure"), run_attempt: 2 },
	];
	f.routes[ci(sha)] = [];
	const conflicts = f.next();
	assert.deepEqual(conflicts.sessions, []);
	assert.deepEqual(conflicts.held.map((h) => h.item).sort(), [
		"deploy:40",
		"pr:6024",
	]);
});

test("an incomplete merge read is retried even when the merge falls outside the next polling window", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.routes[open] = [pull(6004, 6001)];
	f.routes["pulls/6004/reviews"] = [];
	f.next();
	const pr = merged(6004, 6001, start + 100);
	f.routes[open] = [];
	delete f.routes[closed];
	assert.equal(f.next().sessions.length, 0);
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: tag, commit: { sha: pr.merge_commit_sha } }];
	assert.equal(f.next().sessions[0].workspace, `release-${tag}`);
	assert.equal(f.next().events.length, 0);
});

function cliFixture(t) {
	const f = fixture(t);
	const bin = (name, body) =>
		writeFileSync(join(f.dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	f.publishOrca = () =>
		bin(
			"orca",
			`case "$1 $2" in
  "bot item") printf '%s' '${JSON.stringify({ ok: true, result: f.reviewer })}' ;;
  "agent list") case "$4" in
    local) printf '%s' '${JSON.stringify({ ok: true, result: { hostScope: { hostIds: ["local"], omittedHostIds: [] }, agents: f.openAgents("local") } })}' ;;
    ${remote}) printf '%s' '${JSON.stringify({ ok: true, result: { hostScope: { hostIds: ["local"], omittedHostIds: [] }, agents: f.openAgents(remote) } })}' ;;
    *) exit 2 ;;
    esac ;;
  *) exit 2 ;;
esac`,
		);
	f.publishOrca();
	bin(
		"gh",
		`for arg do last="$arg"; done
printf '%s\\n' "$last" >> "$HOME/reads"
case "$last" in
  *issues\\?state=open*) printf '%s' '${JSON.stringify([[issue(6017)]])}' ;;
  *issues/6017/sub_issues*) printf '%s' '[[]]' ;;
  *comments*) printf '%s' '[[]]' ;;
  *sub_issues*) printf '%s' '${JSON.stringify([[issue(6017)]])}' ;;
  *deploy-pilot*) printf '%s' '[{"total_count":0,"workflow_runs":[]}]' ;;
  *state=closed*) printf '%s' '[]' ;;
  *state=open*) printf '%s' '[[]]' ;;
  *) exit 2 ;;
esac`,
	);
	f.cli = (now) =>
		new Promise((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[
					"--import",
					`data:text/javascript,Date.now=()=>${now}`,
					join(
						import.meta.dirname,
						"../scripts/dev-agents/coordinate-check.mjs",
					),
				],
				{
					timeout: 10000,
					env: {
						HOME: f.dir,
						PATH: f.dir,
						DEV_AGENTS_STATE_DIR: f.dir,
						ORCA_CLI_COMMAND: join(f.dir, "orca"),
					},
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (b) => {
				stdout += b;
			});
			child.stderr.on("data", (b) => {
				stderr += b;
			});
			child.once("error", reject);
			child.once("close", (code) => resolve({ code, stdout, stderr }));
		});
	return f;
}

test("CLI returns 0 once, concurrent and unchanged checks return 1, and both readers share one round", async (t) => {
	const f = cliFixture(t);
	f.next();
	const pair = await Promise.all([f.cli(f.now), f.cli(f.now)]);
	assert.deepEqual(pair.map((p) => p.code).sort(), [0, 1]);
	const first = pair.find((p) => p.code === 0);
	assert.equal(JSON.parse(first.stdout).sessions[0].workspace, "dev-6017");
	assert.equal(pair.find((p) => p.code === 1).stdout, "");
	assert.doesNotMatch(JSON.stringify(pair), /PRIVATE/);
	const reads = readFileSync(join(f.dir, "reads"), "utf8").trim().split("\n");
	assert.equal(reads.length, 6);
	assert.equal(new Set(reads).size, 6);
	assert.deepEqual(await f.cli(f.now + interval), {
		code: 1,
		stdout: "",
		stderr: "",
	});
});

test("interruption after publishing GitHub facts rolls back only the checkpoint; recovery makes no duplicate reads", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [issue(6017)];
	readGitHubRound(f);
	const db = new DatabaseSync(join(f.dir, "coordinate/rounds.sqlite"));
	try {
		db.exec(
			"CREATE TRIGGER interrupt_snapshot BEFORE INSERT ON records WHEN NEW.name='snapshot' BEGIN SELECT RAISE(ABORT,'interrupted'); END",
		);
		f.calls.length = 0;
		assert.throws(() => coordinateCheck(f), /interrupted/);
		assert.equal(
			JSON.parse(
				db.prepare("SELECT data FROM records WHERE name='snapshot'").get().data,
			).round,
			Math.floor(start / interval),
		);
		db.exec("DROP TRIGGER interrupt_snapshot");
		assert.equal(coordinateCheck(f).sessions[0].workspace, "dev-6017");
		assert.equal(coordinateCheck(f).events.length, 0);
		assert.deepEqual(f.calls, []);
	} finally {
		db.close();
	}
});

test("a lost or conflicting primary reference freezes that PR and its Issue without masking other work", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(1, false), issue(2, false)];
	f.routes[open] = [pull(8, 1)];
	f.routes["pulls/8/reviews"] = [];
	f.next();
	f.routes[children] = [issue(1), issue(2)];
	f.routes[open][0].body = "PRIVATE";
	const lost = f.next();
	assert.deepEqual(
		lost.sessions.map((s) => s.workspace),
		["dev-2"],
	);
	assert.ok(lost.held.some((h) => h.item === "pr:8"));
	f.routes[open] = [pull(8, 2)];
	const moved = f.next();
	assert.deepEqual(moved.sessions, []);
	assert.ok(moved.held.some((h) => h.item === "pr:8"));
	f.routes[open] = [pull(8, 1)];
	assert.deepEqual(f.next().sessions, []);
	f.routes[open] = [];
	assert.ok(f.next().held.some((h) => h.item === "pr:8"));
});

test("a CI timestamp alone is not a new result; conflicting run or review identities are isolated", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(1)];
	f.routes[open] = [pull(8, 1)];
	f.routes["pulls/8/reviews"] = [];
	f.routes[ci(sha)] = [workflow(17)];
	f.next();
	f.routes[ci(sha)][0].updated_at = new Date(start + interval).toISOString();
	assert.deepEqual(f.next().events, []);
	f.routes[ci(sha)][0].pull_requests = [
		{ number: 8, head: { sha: "c".repeat(40) } },
	];
	assert.ok(f.next().held.some((h) => h.item === "pr:8"));
	f.routes[ci(sha)][0].pull_requests = [];
	f.routes["pulls/8/reviews"] = [review(9, sha), review(9, sha, "APPROVED")];
	const result = f.next();
	assert.equal(result.sessions.length, 0);
	assert.equal(result.held[0].item, "pr:8");
});

test("a damaged deployment cannot unlock a release on that tag, and a later run supersedes an older completion", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.next();
	const pr = merged(6004, 6001);
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: tag, commit: { sha: pr.merge_commit_sha } }];
	f.routes[pilot] = [
		{ ...deployment(91, "completed", "success"), run_attempt: null },
	];
	const unknown = f.next();
	assert.deepEqual(unknown.sessions, []);
	assert.ok(unknown.held.some((h) => h.item === "deploy:91"));
	f.routes[pilot] = [
		deployment(91, "completed", "success"),
		deployment(92, "in_progress"),
	];
	assert.deepEqual(f.next().sessions, []);
	f.routes[pilot] = [
		deployment(92, "completed", "success"),
		deployment(91, "completed", "success"),
	];
	const current = f.next();
	assert.deepEqual(
		current.sessions.map((s) => s.run),
		[92],
	);
});

test("multiple pending results for the same workspace cannot create duplicate workers", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [issue(1)];
	f.routes[open] = [pull(8, 1), pull(9, 1)];
	f.routes["pulls/8/reviews"] = [review(3, sha)];
	f.routes["pulls/9/reviews"] = [review(4, sha)];
	const result = f.next();
	assert.ok(result.sessions.length <= 1);
	assert.ok(result.held.some((h) => h.reason === "conflict"));
});

test("precheck CLI wakes on each supported PR and pilot transition using the published round", async (t) => {
	const f = cliFixture(t);
	f.routes[children] = [issue(6001)];
	f.next();
	async function expectEvent(name, workspace) {
		readGitHubRound(f);
		const result = await f.cli(f.now);
		assert.equal(result.code, 0, result.stdout);
		const { events, sessions } = JSON.parse(result.stdout);
		assert.equal(events[0].type, name);
		if (workspace) assert.equal(sessions[0].workspace, workspace);
		else {
			assert.deepEqual(sessions, []);
			assert.equal(events[0].chat, chatId);
		}
		f.now += interval;
	}
	const pr = pull(6004, 6001);
	f.routes[open] = [pr];
	f.routes["pulls/6004/reviews"] = [];
	await expectEvent("pr-opened", "review-6004");
	linkReview(f, 6004);
	f.publishOrca();
	pr.head.sha = "b".repeat(40);
	f.routes[ci(pr.head.sha)] = [];
	await expectEvent("pr-head");
	f.routes["issues/6004/comments"] = [comment(8, "BLOCK", pr.head.sha)];
	await expectEvent("changes-requested", "dev-6001");
	f.routes["pulls/6004/reviews"] = [review(8, pr.head.sha)];
	await expectEvent("changes-requested", "dev-6001");
	f.routes[open] = [];
	f.routes[closed] = [{ ...merged(6004, 6001, f.now), head: pr.head }];
	f.routes.tags = [
		{ name: tag, commit: { sha: f.routes[closed][0].merge_commit_sha } },
	];
	await expectEvent("pr-merged", `release-${tag}`);
	f.routes[pilot] = [deployment(90, "completed", "success")];
	await expectEvent("deploy-pilot-completed", `accept-${tag}`);
});

test("a partial prior checkpoint never proves work is new, and a broken item does not hide its neighbor", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(1), issue(2), issue(3, false)];
	f.routes[open] = [pull(8, 2)];
	f.routes["pulls/8/reviews"] = [];
	f.next();
	corrupt(
		f,
		(data) => {
			delete data.issues[1].ready;
			delete data.pulls[8].changes;
		},
		"snapshot",
	);
	f.routes[children][2] = issue(3);
	const result = f.next();
	assert.deepEqual(
		result.sessions.map((s) => s.workspace),
		["dev-3"],
	);
	assert.deepEqual(result.held.map((h) => h.item).sort(), ["issue:1", "pr:8"]);
});

test("the same failed head read is not repeated and a GitHub auth or quota failure stops further requests", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(1), issue(2)];
	f.routes[open] = [pull(8, 1), pull(9, 2)];
	f.routes["pulls/8/reviews"] = [];
	f.routes["pulls/9/reviews"] = [];
	delete f.routes[ci(sha)];
	const facts = readGitHubRound(f);
	assert.equal(facts.held.length, 2);
	assert.equal(f.calls.filter((c) => c.at(-1).includes(ci(sha))).length, 1);
	assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/);
	let calls = 0;
	const blocked = readGitHubRound({
		...f,
		now: f.now + interval,
		run: () => {
			calls++;
			throw Object.assign(new Error("PRIVATE"), { stderr: "HTTP 401 PRIVATE" });
		},
	});
	assert.equal(calls, 3);
	assert.ok(
		blocked.held
			.filter((h) =>
				["issues", "pulls", "closed", "deployments"].includes(h.item),
			)
			.every((h) => h.reason === "github-auth-or-quota"),
	);
	assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE/);
});

test("rechecking CI cannot replay a previously offered request for changes", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [issue(1)];
	f.routes[open] = [pull(8, 1)];
	f.routes["pulls/8/reviews"] = [review(1, sha)];
	assert.equal(f.next().sessions[0].workspace, "dev-1");
	f.routes[ci(sha)] = [workflow(17)];
	assert.deepEqual(f.next().sessions, []);
	f.routes["pulls/8/reviews"].push(review(2, sha));
	assert.equal(f.next().sessions[0].workspace, "dev-1");
});

test("a broken later attempt suspends only its tag, including an older result waiting for a local slot", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.next();
	const run = f.run;
	let localUnavailable = true;
	f.run = (bin, args) => {
		if (
			localUnavailable &&
			args[0] === "agent" &&
			args.includes("--environment") &&
			args[args.indexOf("--environment") + 1] === "local"
		)
			throw new Error("PRIVATE local agent list unavailable");
		return run(bin, args);
	};
	const first = deployment(90, "completed", "success");
	f.routes[pilot] = [first];
	assert.equal(f.next().sessions[0].placement, "queue");
	localUnavailable = false;
	const damaged = { ...deployment(91), run_attempt: null };
	const other = {
		...deployment(92, "completed", "success"),
		display_title: "workflow_dispatch | deploy-pilot | v2.0.0",
	};
	f.routes[pilot] = [first, damaged, other];
	const result = f.next();
	assert.deepEqual(
		result.sessions.map((s) => s.run),
		[92],
	);
	assert.ok(result.held.some((h) => h.item === "deploy:91"));
	f.routes[pilot] = [first, deployment(91, "completed", "failure"), other];
	assert.deepEqual(
		f.next().sessions.map((s) => s.run),
		[91],
	);
});

test("B6 a full Issue list failure is held and never falls back to the old map", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6016)];
	const run = f.run;
	f.run = (bin, args) => {
		if (bin === "gh" && args.at(-1).includes("issues?state=open"))
			throw new Error("HTTP 502 synthetic");
		return run(bin, args);
	};
	const result = f.next();
	assert.ok(result.held.some((held) => held.item === "issues"));
	assert.deepEqual(result.sessions, []);
	assert.equal(
		f.calls.some((call) => call.at(-1).includes("issues/6015/sub_issues")),
		false,
	);
});

test("B8 an old Issue snapshot migrates once and does not permanently hold", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6016, false)];
	f.next();
	corrupt(
		f,
		(snapshot) => {
			delete snapshot.issues[6016].priority;
			delete snapshot.issues[6016].milestone;
			delete snapshot.issues[6016].parent;
			delete snapshot.issues[6016].claim;
			delete snapshot.issues[6016].claimComplete;
		},
		"snapshot",
	);
	f.routes[children] = [issue(6016)];
	const result = f.next();
	assert.equal(
		result.held.some((held) => held.issue === 6016),
		false,
	);
	assert.equal(result.sessions[0].workspace, "dev-6016");
	assert.equal(f.next().events.length, 0);
});

test("B3 unreadable claimant status holds the complete mapped unit", (t) => {
	const f = fullRepositoryFixture(t);
	f.routes["issues?state=open"][0].body =
		"<!-- agent-provenance:start -->\nAgent-Session-ID: remote-claimer-session\n<!-- agent-provenance:end -->";
	f.next();
	f.routes["issues?state=open"][1].labels = [{ name: "ready-for-agent" }];
	f.agents.local = [];
	f.agents[remote] = new Error("synthetic remote list unavailable");
	const result = f.next();
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6017"),
		false,
	);
	assert.ok(result.held.some((held) => held.issue === 6015));
});

test("B4 previous remote workspace remains occupied when the remote list is unreadable", (t) => {
	const f = fullRepositoryFixture(t);
	f.routes["issues?state=open"] = [f.routes["issues?state=open"][3]];
	f.routes["issues?state=open"][0].labels = [];
	f.agents.local = [];
	f.agents[remote] = [agent("dev-6029")];
	f.next();
	f.routes["issues?state=open"][0].labels = [{ name: "ready-for-agent" }];
	f.agents[remote] = new Error("synthetic remote list unavailable");
	const result = f.next();
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6029"),
		false,
	);
	assert.ok(result.held.some((held) => held.issue === 6029));
});

test("B5 delegated exemption is tied to the original K claim, not a handoff successor", (t) => {
	const f = fullRepositoryFixture(t);
	const k = "kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38";
	const x = "22222222-2222-4222-8222-222222222222";
	f.routes["issues?state=open"][1].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->\n## 已定 / 不做\n主会话 \`${k}\` 名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。`;
	f.routes["issues?state=open"][3].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->`;
	f.agents[remote] = [
		{ ...agent("dev-6029"), orcaSessionId: x, agent: "codex" },
	];
	f.next();
	f.routes["issues/6029/comments"] = [handoffComment(9901, x, k)];
	f.routes["issues?state=open"][3].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->`;
	f.agents.local = [{ ...agent("maintenance"), orcaSessionId: k.slice(5) }];
	f.agents[remote] = new Error("synthetic remote list unavailable");
	for (const row of f.routes["issues?state=open"].slice(1))
		row.labels = [{ name: "ready-for-agent" }];
	const result = f.next();
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6029"),
		false,
	);
	assert.ok(result.held.some((held) => held.issue === 6029));
	assert.ok(
		result.sessions.some((session) => session.workspace === "dev-6018"),
	);
});

test("B9 real hostScope objects keep a busy local ticket out of the queue", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6016, false), issue(6021, false)];
	f.agents.local = [agent("dev-6016")];
	f.next();
	f.routes[children][0].labels = [{ name: "ready-for-agent" }];
	f.routes[children][1].labels = [{ name: "ready-for-agent" }];
	const result = f.next();
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6016"),
		false,
	);
	assert.ok(
		result.sessions.some((session) => session.workspace === "dev-6021"),
	);
	assert.ok(result.sessions.every((session) => session.placement !== "queue"));
});

test("B12 a disappeared running claimant is held instead of becoming idle", (t) => {
	const f = fullRepositoryFixture(t);
	const native = "64655cbd-7777-4a8c-9c59-e23cfbe39b38";
	const claim = `kiro-${native}`;
	f.routes["issues?state=open"][3].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${claim}\n<!-- agent-provenance:end -->`;
	f.agents.local = [
		{ ...agent("maintenance"), orcaSessionId: native, agent: "kiro" },
	];
	publish(f, [startRecord(f.agents.local[0])]);
	f.next();
	f.routes["issues?state=open"][3].labels = [{ name: "ready-for-agent" }];
	f.agents.local = [];
	const result = f.next();
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6029"),
		false,
	);
	assert.ok(
		result.held.some(
			(held) => held.issue === 6029 && held.reason === "session-missing",
		),
	);
});

test("B12 an explicitly done claimant releases only after its end is visible", (t) => {
	const f = fullRepositoryFixture(t);
	const native = "64655cbd-8888-4a8c-9c59-e23cfbe39b38";
	const claim = `kiro-${native}`;
	f.routes["issues?state=open"][3].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${claim}\n<!-- agent-provenance:end -->`;
	f.agents.local = [
		{ ...agent("maintenance"), orcaSessionId: native, agent: "kiro" },
	];
	publish(f, [startRecord(f.agents.local[0])]);
	f.next();
	f.routes["issues?state=open"][3].labels = [{ name: "ready-for-agent" }];
	f.agents.local = [{ ...f.agents.local[0], state: "done" }];
	const result = f.next();
	assert.ok(
		result.sessions.some((session) => session.workspace === "dev-6029"),
	);
});

test("B14 missing coordinator identity evidence holds only the delegated dependencies", (t) => {
	const f = fullRepositoryFixture(t);
	const k = "kiro-64655cbd-9999-4a8c-9c59-e23cfbe39b38";
	f.routes["issues?state=open"][1].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->\n名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。`;
	f.routes["issues?state=open"][3].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->`;
	f.next();
	f.routes["issues?state=open"][3].labels = [{ name: "ready-for-agent" }];
	const result = f.next();
	assert.ok(
		result.held.some(
			(held) => held.issue === 6029 && held.reason === "delegation-unreadable",
		),
	);
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6029"),
		false,
	);
});

test("B14 CODEX_THREAD_ID does not grant a delegated exemption", (t) => {
	const previous = process.env.CODEX_THREAD_ID;
	const f = fullRepositoryFixture(t);
	const k = "kiro-64655cbd-aaaa-4a8c-9c59-e23cfbe39b38";
	try {
		process.env.CODEX_THREAD_ID = "environment-only-identity";
		f.routes["issues?state=open"][1].body =
			`主会话 \`${k}\` 名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。`;
		f.routes["issues?state=open"][3].body =
			"<!-- agent-provenance:start -->\nAgent-Session-ID: environment-only-identity\n<!-- agent-provenance:end -->";
		f.routes["issues?state=open"][3].labels = [{ name: "ready-for-agent" }];
		f.agents[remote] = new Error("synthetic remote unavailable");
		const result = f.next();
		assert.ok(result.held.some((held) => held.issue === 6029));
	} finally {
		if (previous === undefined) delete process.env.CODEX_THREAD_ID;
		else process.env.CODEX_THREAD_ID = previous;
	}
});

test("S4 malformed cached lanes are rejected before supervisor candidate construction", (t) => {
	const f = fixture(t);
	f.next();
	corrupt(f, (facts) => {
		facts.lanes = { ...(facts.lanes ?? {}), sessions: [{}] };
	});
	assert.throws(() => readCachedLanes({ ...f, now: f.now - interval }));
});

test("B15 coordinate reuses no damaged same-round lanes", (t) => {
	for (const damage of [
		(facts) => {
			facts.lanes.sessions = null;
		},
		(facts) => {
			delete facts.lanes.activeMaps;
		},
		(facts) => {
			facts.lanes.laneOwners = { 6029: [null] };
		},
	]) {
		const f = fixture(t);
		f.next();
		corrupt(f, damage);
		const result = coordinateCheck({ ...f, now: f.now - interval });
		assert.deepEqual(result.sessions, []);
		assert.deepEqual(result.events, []);
		assert.ok(result.held.some((held) => held.item === "github-cache"));
	}
});

test("B7 a merged PR still emits release, and reopening a ready Issue retriggers once", (t) => {
	const f = fixture(t);
	const openIssue = issue(1, true);
	f.routes["issues?state=open"] = [openIssue];
	f.routes["issues/1/sub_issues"] = [];
	f.routes["issues/1/comments"] = [];
	const pr = pull(8, 1);
	f.routes[open] = [pr];
	f.routes["pulls/8/reviews"] = [];
	f.routes[ci(sha)] = [];
	f.next();
	const mergedPr = merged(8, 1, f.now);
	f.routes[open] = [];
	f.routes["issues?state=open"] = [];
	f.routes[closed] = [mergedPr];
	f.routes["issues/1"] = {
		...openIssue,
		state: "closed",
		closed_at: new Date(f.now).toISOString(),
		updated_at: new Date(f.now).toISOString(),
	};
	f.routes.tags = [{ name: tag, commit: { sha: mergedPr.merge_commit_sha } }];
	const mergedRound = f.next();
	assert.ok(mergedRound.events.some((event) => event.type === "pr-merged"));
	assert.ok(
		mergedRound.sessions.some(
			(session) => session.workspace === `release-${tag}`,
		),
	);
	f.routes["issues?state=open"] = [openIssue];
	openIssue.updated_at = new Date(f.now + interval).toISOString();
	f.routes["issues/1"] = {
		...openIssue,
		state: "open",
		closed_at: null,
		updated_at: new Date(f.now + interval).toISOString(),
	};
	f.now += interval * 2;
	const reopened = f.next();
	assert.ok(reopened.events.some((event) => event.type === "issue-ready"));
	assert.ok(reopened.sessions.some((session) => session.workspace === "dev-1"));
});

test("B7 independently closes a ready Issue and emits one reopen recommendation", (t) => {
	const f = fixture(t);
	const row = { ...issue(1, false), labels: [] };
	f.routes["issues?state=open"] = [row];
	f.routes["issues/1/sub_issues"] = [];
	f.routes["issues/1/comments"] = [];
	f.next();
	row.labels = [{ name: "ready-for-agent" }];
	row.updated_at = new Date(f.now).toISOString();
	assert.equal(f.next().sessions[0].workspace, "dev-1");
	const closedAt = new Date(f.now).toISOString();
	f.routes["issues?state=open"] = [];
	f.routes["issues/1"] = {
		...row,
		state: "closed",
		closed_at: closedAt,
		updated_at: closedAt,
	};
	assert.equal(f.next().sessions.length, 0);
	const reopenedAt = new Date(f.now + interval).toISOString();
	row.updated_at = reopenedAt;
	f.routes["issues?state=open"] = [row];
	f.routes["issues/1"] = {
		...row,
		state: "open",
		closed_at: null,
		updated_at: reopenedAt,
	};
	f.now += interval;
	const reopened = f.next();
	assert.ok(reopened.events.some((event) => event.type === "issue-ready"));
	assert.ok(reopened.sessions.some((session) => session.workspace === "dev-1"));
	assert.equal(f.next().events.length, 0);
});

test("B7 same-round Closes merge emits one release without dev work or replay", (t) => {
	const f = fixture(t);
	const row = { ...issue(1, false), labels: [{ name: "ready-for-agent" }] };
	f.routes["issues?state=open"] = [row];
	f.routes["issues/1/sub_issues"] = [];
	f.routes["issues/1/comments"] = [];
	const pr = pull(8, 1);
	pr.body = "Closes #1";
	pr.labels = [{ name: "agent:dsh" }];
	f.routes[open] = [pr];
	f.routes["pulls/8/reviews"] = [];
	f.routes[ci(sha)] = [];
	f.next();
	const mergedPr = merged(8, 1, f.now);
	f.routes["issues?state=open"] = [];
	f.routes["issues/1"] = {
		...row,
		state: "closed",
		closed_at: new Date(f.now).toISOString(),
		updated_at: new Date(f.now).toISOString(),
	};
	f.routes[open] = [];
	f.routes[closed] = [mergedPr];
	f.routes.tags = [{ name: tag, commit: { sha: mergedPr.merge_commit_sha } }];
	const mergedRound = f.next();
	assert.ok(mergedRound.events.some((event) => event.type === "pr-merged"));
	assert.ok(
		mergedRound.sessions.some(
			(session) => session.workspace === `release-${tag}`,
		),
	);
	assert.equal(
		mergedRound.sessions.some((session) => session.workspace === "dev-1"),
		false,
	);
	assert.equal(f.next().events.length, 0);
});

test("S1 a parent cycle holds every affected Issue instead of dispatching", (t) => {
	const f = fixture(t);
	const a = {
		...issue(701, true),
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/702",
	};
	const b = {
		...issue(702, true),
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/701",
	};
	f.routes["issues?state=open"] = [a, b];
	f.routes["issues/701/sub_issues"] = [b];
	f.routes["issues/702/sub_issues"] = [a];
	f.routes["issues/701/comments"] = [];
	f.routes["issues/702/comments"] = [];
	const result = f.next();
	assert.deepEqual(result.sessions, []);
	assert.deepEqual(
		result.held
			.filter((held) => held.reason === "conflict")
			.map((held) => held.issue)
			.sort((x, y) => x - y),
		[701, 702],
	);
});

test("a queue cannot silently switch tags; disappearance or conflicting deployment inputs keep a release on hold", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.next();
	const pr = merged(6004, 6001);
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: tag, commit: { sha: pr.merge_commit_sha } }];
	const run = f.run;
	let localUnavailable = true;
	f.run = (bin, args) => {
		if (
			localUnavailable &&
			args[0] === "agent" &&
			args.includes("--environment") &&
			args[args.indexOf("--environment") + 1] === "local"
		)
			throw new Error("PRIVATE local agent list unavailable");
		return run(bin, args);
	};
	assert.equal(f.next().sessions[0].placement, "queue");
	localUnavailable = false;
	f.routes.tags[0].name = "v1.2.4";
	const changed = f.next();
	assert.equal(changed.sessions.length, 0);
	assert.equal(changed.held[0].reason, "release-tag-conflict");
	f.routes.tags[0].name = tag;
	f.routes[pilot] = [{ ...deployment(44), inputs: { tag: "v1.2.4" } }];
	assert.equal(f.next().sessions.length, 0);
	f.routes[pilot] = [deployment(44)];
	assert.equal(f.next().sessions.length, 0);
});

function fullRepositoryFixture(t) {
	const f = fixture(t);
	const map = { ...issue(6015, false), labels: [] };
	const child = {
		...issue(6017, false),
		labels: [],
		body: "## 已定 / 不做\n主会话 `kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38` 名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。",
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/6015",
	};
	const nested = {
		...issue(6018, false),
		labels: [],
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/6017",
	};
	const standalone = { ...issue(6029, false), labels: [] };
	f.routes["issues?state=open"] = [map, child, nested, standalone];
	for (const number of [6015, 6017, 6018, 6029]) {
		f.routes[`issues/${number}/sub_issues`] = [];
		f.routes[`issues/${number}/comments`] = [];
	}
	f.routes[`issues/${6015}/sub_issues`] = [child];
	f.routes[`issues/${6017}/sub_issues`] = [nested];
	return f;
}

test("full repository maps sort by unit priority and emit outside-map PR events", (t) => {
	const f = fullRepositoryFixture(t);
	f.next();
	f.routes["issues?state=open"][1].labels = [
		{ name: "priority:P0" },
		{ name: "ready-for-agent" },
	];
	f.routes["issues?state=open"][2].labels = [{ name: "ready-for-agent" }];
	f.routes["issues?state=open"][3].labels = [
		{ name: "priority:P1" },
		{ name: "ready-for-agent" },
	];
	const ready = f.next();
	assert.deepEqual(
		ready.sessions.map((session) => session.workspace),
		["dev-6017", "dev-6018", "dev-6029"],
	);
	const pr = pull(7100, 6029);
	f.routes[open] = [pr];
	f.routes["pulls/7100/reviews"] = [];
	f.routes[ci(sha)] = [];
	const opened = f.next();
	assert.ok(
		opened.events.some(
			(event) => event.type === "pr-opened" && event.issue === 6029,
		),
	);
});

test("map children sort M1 before unmilestoned work, then priority and number", (t) => {
	const f = fullRepositoryFixture(t);
	const map = { ...issue(6015, false), labels: [] };
	const child = (number, labels, milestone) => ({
		...issue(number, false),
		labels,
		milestone,
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/6015",
	});
	const first = child(6016, [{ name: "priority:P2" }], null);
	const second = child(6017, [{ name: "priority:P0" }], { title: "M1 - Core" });
	const standalone = { ...issue(6029, false), labels: [] };
	f.routes["issues?state=open"] = [map, first, second, standalone];
	for (const number of [6015, 6016, 6017, 6029]) {
		f.routes[`issues/${number}/sub_issues`] = [];
		f.routes[`issues/${number}/comments`] = [];
	}
	f.routes["issues/6015/sub_issues"] = [first, second];
	f.next();
	first.labels = [{ name: "priority:P2" }, { name: "ready-for-agent" }];
	second.labels = [{ name: "priority:P0" }, { name: "ready-for-agent" }];
	const result = f.next();
	assert.deepEqual(
		result.sessions.map((session) => session.issue),
		[6017, 6016],
	);
});

test("a non-6015 map keeps its PR open, head and merge events and then stops replaying", (t) => {
	const f = fixture(t);
	const map = { ...issue(700, false), labels: [] };
	const child = {
		...issue(701, false),
		labels: [],
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/700",
	};
	f.routes["issues?state=open"] = [map, child];
	f.routes["issues/700/sub_issues"] = [child];
	f.routes["issues/701/sub_issues"] = [];
	f.routes["issues/700/comments"] = [];
	f.routes["issues/701/comments"] = [];
	f.next();
	child.labels = [{ name: "ready-for-agent" }];
	const ready = f.next();
	assert.equal(ready.sessions[0].workspace, "dev-701");
	const pr = pull(7100, 701);
	pr.labels = [{ name: "agent:dsh" }];
	f.routes[open] = [pr];
	f.routes["pulls/7100/reviews"] = [];
	f.routes[ci(sha)] = [];
	assert.ok(f.next().events.some((event) => event.type === "pr-opened"));
	const head = "b".repeat(40);
	f.routes[open][0].head.sha = head;
	f.routes[ci(head)] = [];
	const headRound = f.next();
	assert.ok(headRound.events.some((event) => event.type === "pr-head"));
	const mergedPr = merged(7100, 701, f.now);
	f.routes[open] = [];
	f.routes[closed] = [mergedPr];
	f.routes.tags = [{ name: tag, commit: { sha: mergedPr.merge_commit_sha } }];
	const mergedRound = f.next();
	assert.ok(mergedRound.events.some((event) => event.type === "pr-merged"));
	f.routes["issues?state=open"] = [];
	assert.equal(readGitHubRound(f).issues[700], undefined);
	assert.equal(f.next().events.length, 0);
});

test("an active child lane is skipped and becomes available after the session ends", (t) => {
	const f = fullRepositoryFixture(t);
	f.next();
	f.agents.local = [agent("dev-6017")];
	for (const row of f.routes["issues?state=open"])
		row.labels = [{ name: "ready-for-agent" }];
	const held = f.next();
	assert.equal(
		held.sessions.some((session) => session.workspace === "dev-6017"),
		false,
	);
	assert.ok(held.sessions.some((session) => session.workspace === "dev-6018"));
	f.agents.local = [];
	const resumed = f.next();
	assert.ok(
		resumed.sessions.some((session) => session.workspace === "dev-6017"),
	);
});

test("a mapped claim blocks descendants and releases the unit when the owner ends", (t) => {
	const f = fullRepositoryFixture(t);
	f.next();
	const owner = "22222222-2222-4222-8222-222222222222";
	f.routes["issues?state=open"][0].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${owner}\n<!-- agent-provenance:end -->`;
	f.agents.local = [
		{ ...agent("maintenance"), orcaSessionId: owner, agent: "kiro" },
	];
	for (const row of f.routes["issues?state=open"].slice(1))
		row.labels = [{ name: "ready-for-agent" }];
	publish(f, [startRecord(f.agents.local[0])]);
	const blocked = f.next();
	assert.deepEqual(blocked.held, []);
	assert.deepEqual(
		blocked.sessions.map((session) => session.workspace),
		["dev-6029"],
	);
	f.agents.local[0].state = "done";
	const resumed = f.next();
	assert.ok(
		resumed.sessions.some((session) => session.workspace === "dev-6017"),
	);
});

test("coordinator delegation does not block while unreadable lane status suspends only the claimed unit", (t) => {
	const f = fullRepositoryFixture(t);
	f.routes["issues?state=open"][0].body =
		"主会话 kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38 名下认领 #6015、#6029、#6039 交给交付协调调度";
	f.routes["issues?state=open"][1].body =
		"<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38\n<!-- agent-provenance:end -->";
	f.next();
	for (const row of f.routes["issues?state=open"])
		row.labels = [{ name: "ready-for-agent" }];
	f.agents[remote] = new Error("PRIVATE");
	const result = f.next();
	assert.ok(
		result.sessions.some((session) => session.workspace === "dev-6029"),
	);
	assert.ok(result.held.some((held) => held.issue === 6017));
});

test("same-priority units use milestone and number ordering after inherited priority", (t) => {
	const f = fullRepositoryFixture(t);
	f.next();
	f.routes["issues?state=open"][0].labels = [{ name: "priority:P1" }];
	for (const row of f.routes["issues?state=open"].slice(1))
		row.labels = [{ name: "priority:P1" }, { name: "ready-for-agent" }];
	f.routes["issues?state=open"][2].milestone = {
		title: "Post-M1 (deferred)",
	};
	f.routes["issues?state=open"][3].milestone = { title: "M1 - Core" };
	const result = f.next();
	assert.deepEqual(
		result.sessions.map((session) => session.workspace),
		["dev-6029", "dev-6018", "dev-6017"],
	);
});

const handoffComment = (id, claimed, from) => ({
	id,
	user: { id: 13, type: "User" },
	author_association: "MEMBER",
	created_at: new Date(start + id).toISOString(),
	updated_at: new Date(start + id).toISOString(),
	body: `<!-- agent-claim:start -->\nClaimed-By-Session: ${claimed}\nHandoff-From: ${from}\n<!-- agent-claim:end -->`,
});

function ac3ClaimFixture(t, claimOverrides = {}) {
	const f = fixture(t);
	const k = "kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38";
	const otherNative = "92655cbd-90ea-4a8c-9c59-e23cfbe39b38";
	const other = `kiro-${otherNative}`;
	const map = {
		...issue(6015, false),
		labels: [],
		body: `<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->`,
	};
	const child = (number, body = "") => ({
		...issue(number, false),
		labels: [],
		body,
		parent_issue_url:
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/issues/6015",
	});
	const rows = [
		map,
		child(6016),
		child(
			6017,
			`<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->`,
		),
		{
			...issue(6029, false),
			labels: [],
			body: `<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->`,
		},
		{
			...issue(6039, false),
			labels: [],
			body: `<!-- agent-provenance:start -->\nAgent-Session-ID: ${k}\n<!-- agent-provenance:end -->`,
		},
	];
	const delegated =
		"主会话 `kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38` 名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。";
	rows[2].body += `\n## 已定 / 不做\n${delegated}`;
	f.routes["issues?state=open"] = rows;
	for (const row of rows) {
		f.routes[`issues/${row.number}/sub_issues`] = [];
		f.routes[`issues/${row.number}/comments`] =
			claimOverrides[row.number] ?? [];
	}
	f.routes["issues/6015/sub_issues"] = [rows[1], rows[2]];
	f.agents.local = [
		{
			...agent(k),
			orcaSessionId: k.slice(5),
			workspace: "maintenance",
			agent: "kiro",
		},
		{
			...agent(other),
			orcaSessionId: otherNative,
			workspace: "maintenance",
			agent: "kiro",
		},
	];
	return { f, k, other };
}

test("AC-3 delegated map leaves only 6016,6029,6039 and each valid handoff removes one", (t) => {
	for (const number of [6016, 6029, 6039]) {
		const comments = {
			[number]: [
				handoffComment(
					9000 + number,
					"kiro-92655cbd-90ea-4a8c-9c59-e23cfbe39b38",
					number === 6016
						? "none"
						: "kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38",
				),
			],
		};
		const { f } = ac3ClaimFixture(t, comments);
		f.next();
		publish(
			f,
			f.agents.local.map((s) => startRecord(s)),
		);
		for (const row of f.routes["issues?state=open"].slice(1))
			row.labels = [{ name: "ready-for-agent" }];
		const result = f.next();
		const expected = [6016, 6029, 6039].filter((issue) => issue !== number);
		assert.deepEqual(
			result.sessions.map((session) => session.issue).sort((a, b) => a - b),
			expected,
		);
	}
});

test("AC-3 a valid handoff of the map claim blocks the whole map unit", (t) => {
	const { f } = ac3ClaimFixture(t, {
		6015: [
			handoffComment(
				15015,
				"kiro-92655cbd-90ea-4a8c-9c59-e23cfbe39b38",
				"kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38",
			),
		],
	});
	f.next();
	publish(
		f,
		f.agents.local.map((s) => startRecord(s)),
	);
	for (const row of f.routes["issues?state=open"].slice(1))
		row.labels = [{ name: "ready-for-agent" }];
	const result = f.next();
	assert.deepEqual(
		result.sessions.map((session) => session.issue).sort((a, b) => a - b),
		[6029, 6039],
	);
});

function startMap(t, mode) {
	const { f } = ac3ClaimFixture(t);
	const chat = { ...agent("bot"), repo: undefined, worktreeId: "folder:home" };
	const worker = { ...agent(mode === "occupied" ? "dev-6016" : "ordinary") };
	const holder = mode === "chat" ? chat : worker;
	const rows = f.routes["issues?state=open"];
	rows[2].body = rows[2].body.slice(rows[2].body.indexOf("## 已定"));
	rows[0].body =
		"<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-" +
		holder.orcaSessionId +
		"\n<!-- agent-provenance:end -->";
	f.agents.local.push(chat, worker);
	f.next();
	for (const row of rows.slice(1)) row.labels = [{ name: "ready-for-agent" }];
	const root = startRecord(chat, "local", coordinator);
	const start = startRecord(
		worker,
		"local",
		mode === "external" ? "other" : coordinator,
		"D0",
	);
	const calls = publish(
		f,
		[...f.agents.local.slice(0, 2).map((s) => startRecord(s)), root, start],
		{
			chats: [{ id: chat.orcaSessionId }],
			worktrees: [
				{
					hostId: "local",
					worktreeId: chat.worktreeId,
					botHome: true,
					bot: coordinator,
					agents: [{ orcaSessionId: chat.orcaSessionId }],
				},
			],
			items: [{ dispatchId: "D0", server: "local" }],
			receipts: { D0: receipt(worker) },
		},
	);
	return { f, chat, worker, calls };
}

test("AC-3 independently confirmed chat and worker exemption never applies to an outsider", (t) => {
	for (const mode of ["chat", "worker", "external"]) {
		const { f } = startMap(t, mode);
		const result = f.next();
		assert.deepEqual(result.held, []);
		assert.deepEqual(
			result.sessions.map((s) => s.issue),
			mode === "external" ? [6029, 6039] : [6016, 6017, 6029, 6039],
		);
	}
});
test("AC-3 coordinator worker occupancy blocks only its child", (t) => {
	const { f } = startMap(t, "occupied");
	const result = f.next();
	assert.deepEqual(result.held, []);
	assert.deepEqual(
		result.sessions.map((s) => s.issue),
		[6017, 6029, 6039],
	);
});
test("B2 authorized chat, original dispatch and exact endpoint are projected once before both consumers", (t) => {
	const { f, chat, worker, calls } = startMap(t, "worker");
	const first = readGitHubRound(f);
	assert.deepEqual(
		[...first.lanes.coordinatorSessions],
		[`local/local/${chat.orcaSessionId}`],
	);
	assert.deepEqual(
		[...first.lanes.coordinatorWorkers],
		[`local/local/${worker.orcaSessionId}`],
	);
	assert.deepEqual(
		calls.map((c) => c.slice(1, 3).join(" ")),
		["worktree ps", "bot chats", "bot work", "orchestration worker-show"],
	);
	assert.equal(readGitHubRound({ ...f, now: f.now + 5000 }).readAt, f.now);
	assert.equal(
		f.calls.filter((c) => c.includes("bot") || c.includes("worker-show"))
			.length,
		0,
	);
});

test("B1 maps Codex thread provenance to its running Orca session", (t) => {
	const f = fullRepositoryFixture(t);
	const orcaId = "5b2f286d-1111-4222-8333-444444444444";
	const thread = "01a29f46-2222-7333-8444-555555555555";
	f.next();
	f.routes["issues?state=open"][1].labels = [{ name: "ready-for-agent" }];
	f.agents.local = [
		{
			...agent("maintenance"),
			orcaSessionId: orcaId,
			agent: "codex",
			worktreeId: "repo::/project",
		},
	];
	const home = join(f.dir, "binding-home");
	mkdirSync(join(home, "Library", "Application Support", "orca"), {
		recursive: true,
	});
	const db = new DatabaseSync(
		join(
			home,
			"Library",
			"Application Support",
			"orca",
			"agent-session-domain.db",
		),
	);
	db.exec(
		"CREATE TABLE agent_session_records(session_id TEXT,adopted_native_id TEXT,record_json TEXT)",
	);
	db.prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)").run(
		orcaId,
		thread,
		JSON.stringify({
			provider: "codex",
			createdAt: start,
			location: {
				workspaceId: "repo::/project",
				executionHostId: "local",
			},
			adopted_native_id: thread,
		}),
	);
	db.close();
	f.routes["issues/6017/comments"] = [handoffComment(9917, thread, "none")];
	publish(f, [startRecord({ ...f.agents.local[0], createdAt: start })]);
	const result = coordinateCheck({ ...f, home });
	assert.deepEqual(result.held, []);
	assert.ok(readCachedLanes(f).activeIssues.has(6017));
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6017"),
		false,
	);
});

test("B1 matches direct Codex claims by adopted thread and Kiro claims by native prefix", (t) => {
	const f = fullRepositoryFixture(t);
	const thread = "01a29f46-3333-7333-8444-555555555555";
	const orcaId = "5b2f286d-3333-4222-8333-444444444444";
	f.next();
	f.routes["issues?state=open"][3].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${thread}\n<!-- agent-provenance:end -->`;
	f.routes["issues?state=open"][3].labels = [{ name: "ready-for-agent" }];
	const home = join(f.dir, "binding-home");
	mkdirSync(join(home, "Library", "Application Support", "orca"), {
		recursive: true,
	});
	const db = new DatabaseSync(
		join(
			home,
			"Library",
			"Application Support",
			"orca",
			"agent-session-domain.db",
		),
	);
	db.exec(
		"CREATE TABLE agent_session_records(session_id TEXT, adopted_native_id TEXT, record_json TEXT)",
	);
	db.prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)").run(
		orcaId,
		thread,
		JSON.stringify({
			provider: "codex",
			createdAt: start,
			location: { workspaceId: "repo::/project", executionHostId: "local" },
		}),
	);
	db.close();
	f.agents.local = [
		{
			...agent("maintenance"),
			orcaSessionId: orcaId,
			agent: "codex",
			worktreeId: "repo::/project",
		},
	];
	publish(f, [startRecord({ ...f.agents.local[0], createdAt: start })]);
	const codex = coordinateCheck({ ...f, home });
	assert.deepEqual(codex.held, []);
	assert.ok(readCachedLanes(f).activeIssues.has(6029));
	assert.equal(
		codex.sessions.some((session) => session.workspace === "dev-6029"),
		false,
	);

	const kiro = "64655cbd-3333-4a8c-9c59-e23cfbe39b38";
	const next = fullRepositoryFixture(t);
	next.routes["issues?state=open"][0].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${kiro}\n<!-- agent-provenance:end -->`;
	next.routes["issues?state=open"][1].labels = [{ name: "ready-for-agent" }];
	next.agents.local = [
		{ ...agent("maintenance"), orcaSessionId: kiro, agent: "kiro" },
	];
	next.next();
	next.routes["issues?state=open"][1].body =
		"## 已定 / 不做\n主会话 `kiro-64655cbd-90ea-4a8c-9c59-e23cfbe39b38` 名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。";
	publish(next, [startRecord(next.agents.local[0])]);
	const map = next.next();
	assert.deepEqual(map.held, []);
	assert.equal(
		map.sessions.some((session) => session.workspace === "dev-6017"),
		false,
	);
});

test("B1 maps a closed PR owner to the live Codex session before issue planning", (t) => {
	const f = fullRepositoryFixture(t);
	const thread = "01a29f46-5555-7333-8444-555555555555";
	const orcaId = "5b2f286d-5555-4222-8333-444444444444";
	f.next();
	f.routes["issues?state=open"][3].body = "PRIVATE";
	f.routes["issues?state=open"][3].labels = [{ name: "ready-for-agent" }];
	const closedPull = {
		...pull(7100, 6029),
		state: "closed",
		merged_at: null,
		body: `Refs #6029\n<!-- agent-provenance:start -->\nAgent-Session-ID: ${thread}\n<!-- agent-provenance:end -->`,
	};
	f.routes[closed] = [closedPull];
	const home = join(f.dir, "binding-home");
	mkdirSync(join(home, "Library", "Application Support", "orca"), {
		recursive: true,
	});
	const db = new DatabaseSync(
		join(
			home,
			"Library",
			"Application Support",
			"orca",
			"agent-session-domain.db",
		),
	);
	db.exec(
		"CREATE TABLE agent_session_records(session_id TEXT, adopted_native_id TEXT, record_json TEXT)",
	);
	db.prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)").run(
		orcaId,
		thread,
		JSON.stringify({
			provider: "codex",
			createdAt: start,
			location: { workspaceId: "repo::/project", executionHostId: "local" },
		}),
	);
	db.close();
	f.agents.local = [
		{
			...agent("maintenance"),
			orcaSessionId: orcaId,
			agent: "codex",
			worktreeId: "repo::/project",
		},
	];
	const result = coordinateCheck({ ...f, home });
	assert.equal(
		result.sessions.some((session) => session.workspace === "dev-6029"),
		false,
	);
});

test("B11 projects Codex binding from the execution host without using the local database", (t) => {
	const f = fullRepositoryFixture(t);
	const orcaId = "5b2f286d-6666-4222-8333-444444444444";
	const thread = "01a29f46-6666-7333-8444-555555555555";
	f.next();
	f.routes["issues?state=open"][3].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: ${thread}\n<!-- agent-provenance:end -->`;
	f.routes["issues?state=open"][3].labels = [{ name: "ready-for-agent" }];
	f.agents[remote] = [
		{
			...agent("maintenance"),
			orcaSessionId: orcaId,
			agent: "codex",
			worktreeId: "repo::/project",
		},
	];
	const home = join(f.dir, "remote");
	mkdirSync(join(home, ".orca"), { recursive: true });
	const db = new DatabaseSync(join(home, ".orca/agent-session-domain.db"));
	db.exec(
		"CREATE TABLE agent_session_records(session_id TEXT, adopted_native_id TEXT, record_json TEXT)",
	);
	db.prepare("INSERT INTO agent_session_records VALUES(?,?,?)").run(
		orcaId,
		thread,
		JSON.stringify({
			provider: "codex",
			createdAt: start,
			location: { workspaceId: "repo::/project", executionHostId: "local" },
		}),
	);
	db.close();
	publish(f, [
		startRecord({ ...f.agents[remote][0], createdAt: start }, remote),
	]);
	const original = f.run;
	f.run = (bin, args, input) => {
		if (bin !== "ssh") return original(bin, args, input);
		f.calls.push([bin, ...args]);
		const child = spawnSync(
			process.execPath,
			["--input-type=module", "-", args.at(-1)],
			{ input, encoding: "utf8", env: { HOME: home, PATH: home } },
		);
		assert.equal(child.status, 0);
		return child.stdout;
	};
	const result = f.next();
	assert.deepEqual(result.sessions, []);
	assert.deepEqual(result.held, []);
	assert.ok(
		readCachedLanes({ ...f, now: f.now - interval }).activeIssues.has(6029),
	);
	assert.equal(f.calls.filter((c) => c[0] === "ssh").length, 1);
});

test("AC-2 rework and new issues compete for the same last slot in unit order", (t) => {
	const f = reviewFixture(t);
	fillDevelopers(f, remote, 4);
	fillDevelopers(f, "local", 10);
	const high = issue(3);
	high.labels.push({ name: "priority:P0" });
	f.routes[children].push(high);
	f.routes["pulls/8/reviews"] = [review(1, sha)];
	const plan = f.next();
	assert.deepEqual(
		plan.sessions.map((s) => [s.issue, s.placement]),
		[
			[3, remote],
			[1, "queue"],
		],
	);
	assert.deepEqual(plan.held, []);
	assert.deepEqual(
		readCachedLanes({ ...f, now: f.now - interval }).hosts[remote],
		{ developers: 4 },
	);
});

test("AC-3 an active external claim defers ready, review, blocked rework and queue recovery alike", (t) => {
	for (const mode of ["ready", "review", "rework", "queued", "queued-rework"]) {
		const f = fixture(t);
		f.routes[children] = [issue(1, false), issue(2, false)];
		f.next();
		const queued = mode.startsWith("queued");
		if (queued) {
			fillDevelopers(f, remote, 5);
			fillDevelopers(f, "local", 10);
		}
		f.routes[children][0] = issue(1);
		if (["review", "rework", "queued-rework"].includes(mode)) {
			f.routes[open] = [pull(8, 1)];
			f.routes["pulls/8/reviews"] = mode === "review" ? [] : [review(1, sha)];
		}
		if (queued) {
			assert.deepEqual(
				f.next().sessions.map((s) => s.placement),
				["queue"],
			);
			f.agents[remote] = [];
		}
		const actor = agent("maintenance", "blocked");
		f.agents.local = [actor];
		f.routes[children][0].body =
			`<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${actor.orcaSessionId}\n<!-- agent-provenance:end -->`;
		f.routes[children][1] = issue(2);
		publish(f, [startRecord(actor)]);
		const blocked = f.next();
		assert.deepEqual(blocked.held, [], mode);
		assert.deepEqual(
			blocked.sessions.map((s) => s.issue),
			[2],
			mode,
		);
		actor.state = "done";
		const resumed = f.next();
		assert.deepEqual(
			resumed.sessions.map((s) => [s.issue, s.role]),
			[[1, mode === "review" ? "review" : "dev"]],
			mode,
		);
		assert.deepEqual(f.next().sessions, [], mode);
	}
});

test("incomplete comment pages retain a non-authoritative claim and freeze only the dependent map", (t) => {
	for (const mode of ["error", "missing", "duplicate", "truncated"]) {
		const f = fixture(t);
		const root = issue(10, false);
		const child = issue(11, false);
		const neighbor = issue(12, false);
		f.routes["issues?state=open"] = [root, child, neighbor];
		f.routes["issues/10/sub_issues"] = [child];
		f.next();
		const valid = handoffComment(12, `kiro-${randomUUID()}`, "none");
		const route = "issues/10/comments";
		root.comments = 2;
		f.routes[route] =
			mode === "error"
				? new Error("PRIVATE")
				: mode === "missing"
					? [valid]
					: mode === "duplicate"
						? [valid, valid]
						: [valid, { ...valid, id: 13, truncated: true }];
		for (const row of [child, neighbor])
			row.labels = [{ name: "ready-for-agent" }];
		const facts = readGitHubRound(f);
		assert.equal(facts.issues[10].claimComplete, false);
		const decision = f.next();
		assert.deepEqual(
			decision.sessions.map((s) => s.issue),
			[12],
		);
		assert.deepEqual(
			decision.held
				.filter((h) => h.reason === "claim-unreadable")
				.map((h) => h.issue),
			[10, 11],
		);
		root.comments = 0;
		f.routes[route] = [];
		assert.deepEqual(
			f.next().sessions.map((s) => s.issue),
			[11],
		);
		assert.deepEqual(f.next().sessions, []);
	}
});

test("a cycle holds its descendants too, leaving independent units eligible", (t) => {
	const f = fixture(t);
	f.next();
	const [a, b, c, d, neighbor] = [701, 702, 703, 704, 705].map((n) => issue(n));
	f.routes["issues?state=open"] = [a, b, c, d, neighbor];
	f.routes["issues/701/sub_issues"] = [b, c];
	f.routes["issues/702/sub_issues"] = [a];
	f.routes["issues/703/sub_issues"] = [d];
	const plan = f.next();
	assert.deepEqual(
		plan.sessions.map((s) => s.issue),
		[705],
	);
	assert.deepEqual(plan.held.map((h) => h.issue).sort(), [701, 702, 703, 704]);
});

test("R1 every receipt equality is necessary and cannot affect unrelated work", (t) => {
	for (const edit of [
		(r) => {
			r.dispatch.id = "other";
		},
		(r) => {
			r.worker.dispatchId = "other";
		},
		(r) => {
			r.terminalResource.originDispatchId = "other";
		},
		(r) => {
			r.dispatch.processIncarnation = "other";
		},
		(r) => {
			r.terminalResource.endpointIncarnation = "other";
		},
		(r) => {
			r.worker.worktreeId = "other";
		},
		(r) => {
			r.terminalResource.endpointWorktreeId = "other";
		},
		(r) => {
			delete r.terminalResource.endpointWorktreeId;
		},
		(r) => {
			r.dispatch.followUpOf = "older";
		},
		(r) => {
			r.observation.exactWorker = false;
		},
		() => Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
	]) {
		const f = fixture(t);
		f.next();
		const actor = agent("ordinary");
		f.agents.local = [actor];
		f.routes[children] = [issue(1), issue(2)];
		f.routes[children][0].body =
			`<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${actor.orcaSessionId}\n<!-- agent-provenance:end -->`;
		const proof = receipt(actor);
		const result = edit(proof);
		const calls = publish(f, [startRecord(actor, "local", coordinator, "D0")], {
			items: [{ dispatchId: "D0", server: "local" }],
			receipts: { D0: result ?? proof },
		});
		const plan = f.next();
		assert.equal(calls.length, 2);
		assert.deepEqual(
			plan.sessions.map((s) => s.issue),
			[2],
		);
		assert.deepEqual(
			plan.held.map((h) => [h.issue, h.reason]),
			[[1, "ownership-unreadable"]],
		);
	}
});

test("R4 a truncated table cannot clear a previously confirmed claim with a partial done row", (t) => {
	const f = fixture(t);
	const actor = agent("maintenance");
	f.routes[children] = [issue(1, false), issue(2, false)];
	f.routes[children][0].body =
		`<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${actor.orcaSessionId}\n<!-- agent-provenance:end -->`;
	f.agents[remote] = [actor];
	publish(f, [startRecord(actor, remote)]);
	assert.deepEqual(f.next().held, []);
	for (const row of f.routes[children])
		row.labels = [{ name: "ready-for-agent" }];
	actor.state = "done";
	const original = f.run;
	f.run = (bin, args, input) => {
		const value = original(bin, args, input);
		if (args[0] !== "agent" || !args.includes(remote)) return value;
		const partial = JSON.parse(value);
		partial.result.truncated = true;
		return JSON.stringify(partial);
	};
	const plan = f.next();
	assert.deepEqual(
		plan.sessions.map((s) => [s.issue, s.placement]),
		[[2, "local"]],
	);
	assert.deepEqual(
		plan.held.map((h) => [h.item, h.reason]),
		[
			[remote, "agents-unreadable"],
			["issue:1", "agents-unreadable"],
		],
	);
	f.run = original;
	assert.deepEqual(
		f.next().sessions.map((s) => s.issue),
		[1],
	);
});

test("R0 missing delegation cannot turn a separately confirmed end or coordinator origin into a competing lane", (t) => {
	for (const done of [true, false]) {
		const f = fullRepositoryFixture(t);
		f.next();
		const actor = agent("maintenance", done ? "done" : "working");
		f.agents.local = [actor];
		if (!done)
			publish(f, [startRecord(actor, "local", coordinator, "D0")], {
				items: [{ dispatchId: "D0", server: "local" }],
				receipts: { D0: receipt(actor) },
			});
		const rows = f.routes["issues?state=open"];
		rows[1].body = "## 已定 / 不做\n没有可用委派。";
		rows[3].body = `<!-- agent-provenance:start -->\nAgent-Session-ID: kiro-${actor.orcaSessionId}\n<!-- agent-provenance:end -->`;
		rows[3].labels = [{ name: "ready-for-agent" }];
		const plan = f.next();
		assert.deepEqual(plan.held, []);
		assert.deepEqual(
			plan.sessions.map((s) => s.issue),
			[6029],
		);
	}
});
