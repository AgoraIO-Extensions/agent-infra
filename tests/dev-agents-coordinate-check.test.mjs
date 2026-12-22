import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	coordinateCheck,
	limits,
	placement,
	readGitHubRound,
	readResources,
} from "../scripts/dev-agents/coordinate-check.mjs";

const remote = "10.90.0.129";

test("development caps and resource thresholds match the current table in #6017", () => {
	assert.deepEqual(limits, {
		developers: { local: 10, [remote]: 5 },
		loadPerCore: 0.75,
		minAvailableRatio: 0.15,
		maxSwapRatio: 0.75,
	});
});

const healthy = {
	developers: 0,
	load: 3,
	cores: 14,
	availableBytes: 15,
	memoryBytes: 100,
	swapUsed: 74,
	swapTotal: 100,
};

test("placement prefers 129 for development and keeps local-only work off it", () => {
	const dev = { role: "dev" };
	const hosts = {
		local: { ...healthy },
		[remote]: { ...healthy, cores: 8 },
	};
	assert.equal(placement(dev, hosts), remote);
	hosts.local.developers = 10;
	assert.equal(placement(dev, hosts), remote);
	hosts[remote].developers = 5;
	assert.equal(placement(dev, hosts), "queue");
	for (const role of ["review", "accept", "release", "supervise"])
		assert.equal(placement({ role }, hosts), "local");
	assert.equal(placement({ role: "accept", readOnly: true }, hosts), "local");
	hosts.local.load = 10.5;
	assert.equal(placement({ role: "review" }, hosts), remote);
	assert.equal(placement({ role: "accept", readOnly: true }, hosts), remote);
	assert.equal(
		placement({ role: "accept", readOnly: "false" }, hosts),
		"queue",
	);
	for (const role of ["release", "accept", "supervise"]) {
		assert.equal(placement({ role }, hosts), "queue");
	}
	hosts.local = { ...healthy, developers: 9, load: 10.49 };
	assert.equal(placement(dev, hosts), "local");
	hosts[remote] = { ...healthy, cores: 8, load: 6 };
	assert.equal(placement(dev, hosts), "local");
	delete hosts[remote];
	assert.equal(placement(dev, hosts), "local");
	hosts.local.load = null;
	assert.equal(placement(dev, hosts), "queue");
});

test("each host uses its own cores and unrounded memory and swap ratios for every role", () => {
	for (const role of ["dev", "review", "accept", "release", "supervise"]) {
		const place = (values) =>
			placement({ role }, { local: { ...healthy, ...values } });
		for (const [cores, cutoff] of [
			[14, 10.5],
			[8, 6],
			[4, 3],
		]) {
			assert.equal(place({ cores, load: cutoff - 0.01 }), "local");
			assert.equal(place({ cores, load: cutoff }), "queue");
			assert.equal(place({ cores, load: cutoff + 0.01 }), "queue");
		}
		assert.equal(place({ availableBytes: 1499, memoryBytes: 10000 }), "queue");
		assert.equal(place({ availableBytes: 1500, memoryBytes: 10000 }), "local");
		assert.equal(place({ swapUsed: 7499, swapTotal: 10000 }), "local");
		assert.equal(place({ swapUsed: 7500, swapTotal: 10000 }), "queue");
		assert.equal(place({ swapUsed: 0, swapTotal: 0 }), "local");
		assert.equal(place({ swapUsed: 1, swapTotal: 0 }), "queue");
	}
});

test("missing or impossible readings cannot acquire a slot", () => {
	const place = (values) =>
		placement({ role: "dev" }, { local: { ...healthy, ...values } });
	for (const key of Object.keys(healthy)) {
		for (const value of [
			undefined,
			null,
			"1",
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 1,
		])
			assert.equal(place({ [key]: value }), "queue", `${key}=${value}`);
	}
	for (const values of [
		{ developers: 0.5 },
		{ cores: 0 },
		{ cores: 2.5 },
		{ memoryBytes: 0, availableBytes: 0 },
		{ availableBytes: 101 },
		{ swapUsed: 101 },
		{ swapTotal: undefined, swapUsed: 0 },
	])
		assert.equal(place(values), "queue");
});

function sysctl(
	load,
	cores = 14,
	memory = 38654705664,
	swap = "total = 2.00G  used = 512.00M  free = 1.50G  (encrypted)",
) {
	return `{ 99.99 ${load} 55.55 }\n${cores}\n${memory}\n${swap}\n`;
}

function vmStat(size) {
	return `Mach Virtual Memory Statistics: (page size of ${size} bytes)
Pages free:                90000.
Pages inactive:          1200000.
Pages speculative:          1000.
Pages purgeable:           45000.
File-backed pages:        600000.
`;
}

test("bounded macOS reads use the middle load and actual page size, without double counting inactive or speculative pages", () => {
	for (const [name, cores, bytes, size] of [
		["local", 14, 38654705664, 16384],
		[remote, 8, 17179869184, 4096],
	]) {
		const calls = [];
		const raw = sysctl(3.25, cores, bytes);
		const result = readResources(name, (bin, args, maxBuffer) => {
			assert.equal(maxBuffer, 65536);
			calls.push([bin, ...args].join(" "));
			return { sysctl: raw, vm_stat: vmStat(size), ssh: raw + vmStat(size) }[
				bin
			];
		});
		const command =
			"sysctl -n vm.loadavg hw.logicalcpu hw.memsize vm.swapusage";
		assert.deepEqual(
			calls,
			name === "local"
				? [command, "vm_stat"]
				: [
						`ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o UpdateHostKeys=no ${remote} ${command} && vm_stat`,
					],
		);
		assert.equal(result.load, 3.25);
		assert.equal(result.cores, cores);
		assert.equal(result.memoryBytes, bytes);
		assert.equal(result.availableBytes, 735000 * size);
		assert.equal(result.swapUsed / result.swapTotal, 0.25);
	}
});

test("mixed swap units, an explicit zero allocation and memory page boundaries affect placement", () => {
	const place = (swap, pages = 4900000) => {
		const raw = sysctl(2, 8, 4096 * pages, swap) + vmStat(4096);
		return placement(
			{ role: "review" },
			{ [remote]: readResources(remote, () => raw) },
		);
	};
	assert.equal(place("total = 1GiB used = 786432K free = 256M"), "queue");
	assert.equal(place("total = 1G used = 767.99M free = 256.01M"), remote);
	assert.equal(place("total = 0.40G used = 0.30G free = 0.10G"), "queue");
	assert.equal(place("total = 1024.00M used = 722.38M free = 301.63M"), remote);
	assert.equal(place("total = 0.00M used = 0.00M free = 0.00M"), remote);
	assert.equal(place(undefined, 4900001), "queue");
});

test("malformed or incomplete macOS output fails closed", () => {
	const raw = sysctl(3) + vmStat(16384);
	for (const [from, to] of [
		["99.99 3 55.55", "99.99 55.55"],
		["{", ""],
		[" 3 ", " -3 "],
		[" 3 ", " NaN "],
		["14\n", "0\n"],
		["14\n", "8.5\n"],
		["38654705664", "0"],
		["38654705664", "1024"],
		["38654705664", ""],
		["16384", "0"],
		["16384", "1234"],
		["16384", "bytes"],
		["90000.", "-1."],
		["Pages purgeable:", "Unknown:"],
		["Pages free:", "Pages free: 10.\nPages free:"],
		["File-backed pages:", "Pages free:"],
		["512.00M", "3.0G"],
		["1.50G", "1.25G"],
		["1.50G", "NaN"],
		["512.00M", "9007199254740992T"],
		["2.00G", "0M"],
		["2.00G", "2.00"],
		["512.00M", "NaN"],
		["512.00M", "-1M"],
		["512.00M", "512P"],
		["512.00M", ""],
	]) {
		assert.throws(
			() => readResources(remote, () => raw.replace(from, to)),
			/missing-or-invalid-fields/,
			`${from} -> ${to}`,
		);
	}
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
		now: start,
		calls: [],
		agents: { local: [], [remote]: [] },
		loads: { local: 3, [remote]: 2 },
		routes: {
			[children]: [],
			[open]: [],
			[closed]: [],
			[pilot]: [],
			[ci(sha)]: [],
		},
	};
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
				result: { truncated: false, agents: f.agents[host] },
			});
		}
		if (bin === "sysctl") return sysctl(f.loads.local);
		if (bin === "vm_stat") return vmStat(16384);
		if (bin === "ssh")
			return sysctl(f.loads[remote], 8, 17179869184) + vmStat(4096);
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
	const paths = f.calls.map((call) => call.at(-1));
	assert.equal(paths.length, new Set(paths).size);
	assert.equal(f.calls.filter((call) => call.includes("graphql")).length, 2);
	assert.equal(paths.filter((path) => path.includes("/comments?")).length, 2);
	assert.ok(paths.some((path) => path.includes("deploy-pilot.yml")));
	for (const [bin, command, ...args] of f.calls) {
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
	assert.equal(f.calls.length, paths.length);
	f.now += interval;
	assert.notEqual(readGitHubRound(f).round, facts.round);
	assert.equal(f.calls.length, paths.length * 2);
});

function agent(workspace, state = "working") {
	return {
		workspace,
		state,
		repo: "agent-infra",
		hostId: "local",
		orcaSessionId: workspace,
		lastAssistantMessage: "PRIVATE",
	};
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

test("a load or agent read failure disables 129 without guessing its capacity", (t) => {
	const f = fixture(t);
	f.next();
	f.loads[remote] = "not-a-number";
	f.routes[children] = [issue(1)];
	assert.equal(f.next().sessions[0].placement, "local");
	delete f.agents[remote];
	f.loads[remote] = 0;
	f.routes[children].push(issue(2));
	assert.equal(f.next().sessions[0].placement, "local");
});

test("a failed SSH probe or partial local snapshot isolates that host and only queued work resumes", (t) => {
	const f = fixture(t);
	f.next();
	const run = f.run;
	let disconnect = true;
	let partial = false;
	f.run = (bin, args) => {
		if (bin === "ssh" && disconnect) throw new Error("PRIVATE timeout");
		if (bin === "vm_stat" && partial) return "PRIVATE";
		return run(bin, args);
	};
	f.routes[children] = [issue(1)];
	const local = f.next();
	assert.equal(local.sessions[0].placement, "local");
	assert.deepEqual(local.held, [
		{ item: remote, reason: "resources-unreadable" },
	]);
	partial = true;
	f.routes[children].push(issue(2));
	const blocked = f.next();
	assert.equal(blocked.sessions[0].placement, "queue");
	assert.deepEqual(
		blocked.held.map((h) => h.item),
		["local", remote],
	);
	assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE/);
	assert.deepEqual(f.next().sessions, []);
	disconnect = false;
	const restored = f.next();
	assert.deepEqual(
		restored.sessions.map((s) => [s.workspace, s.placement]),
		[["dev-2", remote]],
	);
	assert.equal(restored.events[0].type, "capacity-available");
	partial = false;
	assert.deepEqual(f.next().sessions, []);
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
	assert.doesNotMatch(JSON.stringify(result), /PRIVATE|6025|9876/);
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
	assert.ok(!f.calls.some((call) => call.at(-1).includes("issues/3/comments")));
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
	assert.ok(
		!f.calls.some(
			(call) =>
				call.includes("graphql") ||
				/comments\?|ci\.yml|\/tags\?/.test(call.at(-1)),
		),
	);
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
	f.loads = { local: 10.5, [remote]: 6 };
	f.routes["pulls/8/reviews"] = [review(1, sha)];
	assert.equal(f.next().sessions[0].placement, "queue");
	f.loads.local = 1;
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
	f.loads = { local: 10.5, [remote]: 6 };
	comments.push(comment(4, "BLOCK"));
	assert.equal(f.next().sessions[0].placement, "queue");
	f.loads.local = 1;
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
		[["review-6024", "kiro", sha, "local"]],
	);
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
	assert.equal(updated.sessions[0].head, newHead);
	assert.equal(updated.sessions[0].role, "review");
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
	assert.equal(f.next().sessions[0].workspace, "review-6024");
	f.routes[children].push(issue(6021));
	f.routes[open].push({
		...pull(6026, 6021),
		labels: [{ name: "agent:kiro" }],
	});
	f.routes["pulls/6026/reviews"] = [];
	assert.deepEqual(
		f.next().sessions.map((s) => [s.workspace, s.agent]),
		[["review-6026", "codex"]],
	);
});

test("an active owner takes PR and CI changes without another session; hand off after development ends", (t) => {
	const f = fixture(t);
	f.next();
	f.routes[children] = [issue(6017)];
	f.routes[open] = [pull(6024, 6017)];
	f.routes["pulls/6024/reviews"] = [];
	f.agents[remote] = [agent("dev-6017-coordinate")];
	assert.deepEqual(f.next().sessions, []);
	f.agents[remote] = [];
	assert.deepEqual(
		f.next().sessions.map((s) => s.workspace),
		["review-6024"],
	);
	f.agents.local = [agent("review-6024", "idle")];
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
	const pr = merged(8, 1, f.now);
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: tag, commit: { sha: pr.merge_commit_sha } }];
	f.loads.local = 11;
	assert.equal(f.next().sessions[0].placement, "queue");
	pr.author_association = "NONE";
	f.loads.local = 1;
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
	f.loads.local = 11;
	const complete = f.next();
	assert.equal(complete.events[0].type, "pr-merged");
	assert.equal(complete.sessions[0].placement, "queue");
	f.loads.local = 3;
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
	bin(
		"orca",
		`printf '%s' '{"ok":true,"result":{"agents":[],"truncated":false}}'`,
	);
	bin("sysctl", `printf '%s' '${sysctl(2)}'`);
	bin("vm_stat", `printf '%s' '${vmStat(16384)}'`);
	bin("ssh", `printf '%s' '${sysctl(2, 8, 17179869184)}${vmStat(4096)}'`);
	bin(
		"gh",
		`for arg do last="$arg"; done
printf '%s\\n' "$last" >> "$HOME/reads"
case "$last" in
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
	assert.equal(reads.length, 4);
	assert.equal(new Set(reads).size, 4);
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
	const result = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import {coordinateCheck} from "../scripts/dev-agents/coordinate-check.mjs";
		coordinateCheck({dir:${JSON.stringify(f.dir)},now:${f.now},run:()=>process.kill(process.pid,"SIGKILL")});
	`,
		],
		{ cwd: import.meta.dirname, timeout: 10000 },
	);
	assert.equal(result.signal, "SIGKILL");
	f.calls.length = 0;
	assert.equal(coordinateCheck(f).sessions[0].workspace, "dev-6017");
	assert.equal(coordinateCheck(f).events.length, 0);
	assert.equal(f.calls.filter((c) => c[0] === "gh").length, 0);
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
		assert.equal(sessions[0].workspace, workspace);
		f.now += interval;
	}
	const pr = pull(6004, 6001);
	f.routes[open] = [pr];
	f.routes["pulls/6004/reviews"] = [];
	await expectEvent("pr-opened", "review-6004");
	pr.head.sha = "b".repeat(40);
	f.routes[ci(pr.head.sha)] = [];
	await expectEvent("pr-head", "review-6004");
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
	assert.equal(calls, 1);
	assert.ok(blocked.held.every((h) => h.reason === "github-auth-or-quota"));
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
	f.loads.local = 11;
	const first = deployment(90, "completed", "success");
	f.routes[pilot] = [first];
	assert.equal(f.next().sessions[0].placement, "queue");
	f.loads.local = 1;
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

test("a queue cannot silently switch tags; disappearance or conflicting deployment inputs keep a release on hold", (t) => {
	const f = fixture(t);
	f.routes[children] = [issue(6001)];
	f.next();
	const pr = merged(6004, 6001);
	f.routes[closed] = [pr];
	f.routes.tags = [{ name: tag, commit: { sha: pr.merge_commit_sha } }];
	f.loads.local = 10.5;
	assert.equal(f.next().sessions[0].placement, "queue");
	f.loads.local = 2;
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
