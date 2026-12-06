import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { patrol } from "../scripts/dev-agents/patrol.mjs";

// These tests drive whole patrol rounds: state is written through the
// state.mjs command entry, GitHub and Codex Desktop are fakes, and assertions
// look only at what reaches the user, the sessions and the state files.

const STATE = fileURLToPath(
	new URL("../scripts/dev-agents/state.mjs", import.meta.url),
);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const HOUR = 3_600_000;
const GIB = 1024 ** 3;

function fakeGithub(world) {
	return {
		status: () => world.status ?? {},
		// `pulls: null` makes the open PR list read fail.
		pulls: () => {
			if (world.pulls === null) throw new Error("pulls read failed");
			return { pulls: world.pulls ?? [] };
		},
		// Each Issue is open with no §5.3 claim unless the world says otherwise.
		issues: (numbers) =>
			new Map(
				numbers.map((number) => [
					number,
					world.issues?.[number] ?? {
						open: !(world.closed ?? []).includes(number),
					},
				]),
			),
		pullRequest: (number) => world.prs?.[number],
		mergeCommit: (number) => world.merges?.[number] ?? null,
		includes: (source, commit) =>
			(world.histories?.[source] ?? []).includes(commit),
		deployStatus: (target) =>
			world.deploy?.[target] ?? {
				target,
				status: "idle",
				active: [],
				lastWrite: { run: 1, conclusion: "success" },
				findings: [],
			},
	};
}

function fakeDesktop(world) {
	const queued = [];
	return {
		queued,
		sessions: () =>
			new Map(
				Object.entries(world.sessions ?? {}).map(([id, entry]) => [
					id,
					{ archived: false, path: `${id}.jsonl`, ...entry },
				]),
			),
		blocked: () => false,
		objective: async () => null,
		cliPath: () => undefined,
		freeBytes: () => world.freeBytes ?? 500 * GIB,
		queue: (session, message) => {
			queued.push({ session, message });
			return true;
		},
	};
}

function harness(world = {}) {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-run-"));
	const github = fakeGithub(world);
	const codex = fakeDesktop(world);
	const messages = [];
	const env = {
		...process.env,
		DEV_AGENTS_STATE_DIR: dir,
		CODEX_HOME: join(dir, "codex-home"),
		CODEX_THREAD_ID: "",
	};
	return {
		dir,
		codex,
		messages,
		state: (...args) =>
			execFileSync(process.execPath, [STATE, ...args], {
				encoding: "utf8",
				env,
			}),
		// A state.mjs command run from inside a Codex session.
		stateAs: (session, ...args) =>
			execFileSync(process.execPath, [STATE, ...args], {
				encoding: "utf8",
				env: { ...env, CODEX_THREAD_ID: session },
			}),
		round: (now = new Date()) =>
			patrol({
				dir,
				github,
				codex,
				checkout: "/checkout",
				diskPath: dir,
				targets: [],
				notify: (message) => {
					messages.push(message);
					return true;
				},
				wake: true,
				now,
			}),
		// The error a rejected state.mjs command prints.
		rejects: (...args) => {
			try {
				execFileSync(process.execPath, [STATE, ...args], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					env,
				});
			} catch (error) {
				return String(error.stderr);
			}
			assert.fail(`state.mjs ${args.join(" ")} was accepted`);
		},
		owners: () => JSON.parse(readFileSync(join(dir, "owners.json"), "utf8")),
		takeover: () =>
			JSON.parse(readFileSync(join(dir, "patrol", "takeover.json"), "utf8")),
		notices: (session) => {
			const path = join(dir, "notices", `${session}.json`);
			return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
		},
		blocker: (key) =>
			JSON.parse(readFileSync(join(dir, "blockers", `${key}.json`), "utf8")),
		close: () => rmSync(dir, { recursive: true, force: true }),
	};
}

const GONE = "33333333-3333-4333-8333-333333333333";
const KEEPER = "44444444-4444-4444-8444-444444444444";
const BANNED = "66666666-6666-4666-8666-666666666666";
const IDLER = "55555555-5555-4555-8555-555555555555";

const provenance = (session) =>
	`<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: ${session}\n<!-- agent-provenance:end -->`;

// An Issue as GitHub answers it: created by `session`, then handed over by
// each claim comment in turn (§5.3).
function issue(session, ...handoffs) {
	const user = { type: "User", id: 7 };
	let from = session;
	return {
		open: true,
		issue: { body: provenance(session), user },
		comments: handoffs.map((to, index) => {
			const at = new Date(Date.UTC(2026, 11, 1, index)).toISOString();
			const body = `<!-- agent-claim:start -->\nClaimed-By-Session: ${to}\nHandoff-From: ${from}\n<!-- agent-claim:end -->`;
			from = to;
			return {
				body,
				author_association: "MEMBER",
				user,
				created_at: at,
				updated_at: at,
			};
		}),
	};
}

function agentPull(number, primary, fields = {}) {
	return {
		number,
		title: `PR ${number}`,
		url: `https://github.com/AgoraIO-Extensions/agent-infra/pull/${number}`,
		isDraft: false,
		updatedAt: new Date(Date.now() - HOUR).toISOString(),
		mergeable: "MERGEABLE",
		mergeStateStatus: "BLOCKED",
		baseRefName: "main",
		body: `Closes #${primary}`,
		author: "owner",
		labels: ["agent:codex"],
		behindBy: 0,
		comments: [],
		...fields,
	};
}

// The lines of the user's message after its timestamped heading.
const items = (message) => message.split("\n").slice(1);

test("one patrol round tells the user only the person's task and each session only its own work", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: recent }, [OTHER]: { mtimeMs: recent } },
		prs: {
			55: { repository: {}, pullRequest: { number: 55, state: "MERGED" } },
		},
		pulls: [
			{
				number: 60,
				title: "PR 60",
				url: "https://github.com/AgoraIO-Extensions/agent-infra/pull/60",
				isDraft: false,
				updatedAt: new Date(recent).toISOString(),
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				baseRefName: "main",
				body: "Closes #103",
				author: "owner",
				labels: ["agent:codex"],
				behindBy: 0,
				comments: [],
			},
		],
	});
	try {
		run.state("own", "101", "--session", OWNER);
		run.state("own", "102", "--session", OWNER);
		run.state("own", "103", "--session", OTHER);
		run.state(
			...["blocker", "open", "human-101", "--agent", "main", "--issue", "101"],
			...["--who", "user", "--action", "在 Chrome 里点一次轮换并接收"],
			...["--reason", "identity"],
		);
		run.state(
			...["blocker", "open", "pr-55", "--agent", "reviewer", "--issue", "102"],
		);

		const now = new Date();
		const report = await run.round(now);
		assert.deepEqual(report.errors, []);
		assert.equal(run.messages.length, 1);
		assert.deepEqual(items(run.messages[0]), [
			"- 需要你：在 Chrome 里点一次轮换并接收（#101；只有用户本人能做的身份动作）。",
		]);
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["pr-60"],
		);
		assert.match(run.notices(OTHER)[0].text, /与 main 有冲突/);
		assert.deepEqual(run.notices(OWNER), []);
		assert.deepEqual(
			run.codex.queued.map((item) => item.session),
			[OWNER],
		);
		assert.match(run.codex.queued[0].message, /卡点 pr-55 已解除.*#102/);
		assert.equal(run.blocker("pr-55").status, "resolved");

		// The next round has nothing new for anyone.
		await run.round(new Date(now.getTime() + 60_000));
		assert.equal(run.messages.length, 1);
		assert.equal(run.notices(OTHER).length, 1);
		assert.equal(run.codex.queued.length, 1);
	} finally {
		run.close();
	}
});

test("an external party's task reaches the user as new, then as a reminder after 72 hours without an update", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		run.state("own", "104", "--session", OWNER);
		run.state(
			...["blocker", "open", "human-104", "--agent", "main", "--issue", "104"],
			...[
				"--who",
				"阿里云 ECI 技术支持",
				"--action",
				"回复 unshare 被拒的限制来源",
			],
			...["--reason", "external"],
		);
		const now = new Date();
		await run.round(now);
		await run.round(new Date(now.getTime() + 73 * HOUR));
		assert.deepEqual(run.messages.map(items), [
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；新登记）。",
			],
			[
				"- 需要外部方 阿里云 ECI 技术支持：回复 unshare 被拒的限制来源（#104；已等 73 小时没有更新，可以去催一下）。",
			],
		]);
	} finally {
		run.close();
	}
});

test("an Issue routes to its §5.3 claimed session, while a session that still works keeps an Issue claimed by a lost one", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: recent },
			[OTHER]: { mtimeMs: recent },
			[KEEPER]: { mtimeMs: recent },
			[GONE]: { mtimeMs: recent, archived: true },
			[IDLER]: { mtimeMs: Date.now() - 30 * HOUR },
		},
		// OWNER handed #201 over to OTHER without `state.mjs own`. KEEPER took
		// #202 and #203 over without the handoff comment, so §5.3 still names
		// GONE (archived) and IDLER (idle for 30 hours).
		issues: { 201: issue(OWNER, OTHER), 202: issue(GONE), 203: issue(IDLER) },
		pulls: [agentPull(70, 201, { mergeable: "CONFLICTING" })],
	});
	try {
		run.state("own", "201", "--session", OWNER);
		run.state("own", "202", "--session", KEEPER);
		run.state("own", "203", "--session", KEEPER);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["pr-70"],
		);
		assert.deepEqual(run.notices(OWNER), []);
		assert.equal(run.owners()[201].session, OTHER);
		// No second writer: KEEPER keeps both, is asked for the handoff comments,
		// and no takeover is requested for GONE.
		assert.equal(run.owners()[202].session, KEEPER);
		assert.equal(run.owners()[203].session, KEEPER);
		assert.deepEqual(
			run.notices(KEEPER).map((item) => item.key),
			["claim-202", "claim-203"],
		);
		assert.match(
			run.notices(KEEPER)[0].text,
			new RegExp(`Handoff-From: ${GONE}`),
		);
		assert.deepEqual(run.takeover(), {});
		assert.deepEqual(report.owners, {
			corrected: [201],
			mismatched: [202, 203],
			closed: [],
		});
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("closed Issues leave routing: no notice, broadcast, blocked report, takeover or wake-up for them, and the cache drops them", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: recent },
			[OTHER]: { mtimeMs: recent },
			[GONE]: { mtimeMs: recent, archived: true },
			[BANNED]: { mtimeMs: recent, blocked: true },
		},
		closed: [302, 303, 304],
		freeBytes: 10 * GIB,
		prs: {
			56: { repository: {}, pullRequest: { number: 56, state: "MERGED" } },
		},
		deploy: {
			p1: {
				target: "p1",
				status: "chain-failed",
				active: [],
				failure: { run: 77 },
				findings: [{ kind: "chain-failed", detail: "最近一次写入 77 失败。" }],
			},
		},
	});
	try {
		run.state("own", "301", "--session", OWNER);
		run.state("own", "302", "--session", OTHER);
		run.state("own", "303", "--session", GONE);
		run.state("own", "304", "--session", BANNED);
		run.state(
			...["blocker", "open", "pr-56", "--agent", "reviewer", "--issue", "302"],
		);
		run.state(
			...[
				"blocker",
				"open",
				"deploy-p1",
				"--agent",
				"releaser",
				"--issue",
				"302",
			],
		);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		// The low-disk notice reaches only the owner of an open Issue, and the
		// failing deploy chain nobody, since only a closed Issue waits on it.
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["disk"],
		);
		assert.deepEqual(run.notices(OTHER), []);
		assert.deepEqual(run.codex.queued, []);
		assert.deepEqual(run.takeover(), {});
		// A blocked session that owns only a closed Issue is not reported.
		assert.equal(
			report.findings.some((item) => item.key.startsWith("blocked-")),
			false,
		);
		assert.doesNotMatch(run.messages.join("\n"), /封禁/);
		assert.deepEqual(Object.keys(run.owners()), ["301"]);
		assert.deepEqual(report.owners.closed, [302, 303, 304]);
	} finally {
		run.close();
	}
});

test("the owner of an Issue is shown with the state of its session", () => {
	const run = harness();
	try {
		const sessions = join(
			run.dir,
			"codex-home",
			"sessions",
			"2026",
			"12",
			"06",
		);
		mkdirSync(sessions, { recursive: true });
		writeFileSync(
			join(sessions, `rollout-2026-12-06T00-00-00-${OWNER}.jsonl`),
			"{}\n",
		);
		run.state("own", "401", "--session", OWNER);
		run.state("own", "402", "--session", GONE);
		assert.equal(JSON.parse(run.state("owner", "401")).status, "active");
		assert.equal(JSON.parse(run.state("owner", "402")).status, "gone");
		assert.equal(run.state("owner", "403").trim(), "null");
	} finally {
		run.close();
	}
});

test("a blocker other than a built-in one must declare one wait condition", () => {
	const run = harness();
	try {
		const open = [
			"blocker",
			"open",
			"relay-501",
			"--agent",
			"main",
			"--issue",
			"501",
		];
		assert.match(
			run.rejects(...open),
			/STATE_WAIT_INVALID: relay-501 需要 --wait pr:<n>\|deployed:<production\|p1-p5>:<PR>\|issue:<n>\|blocker:<key>\|event/,
		);
		assert.match(
			run.rejects(...open, "--wait", "pr:abc"),
			/STATE_WAIT_INVALID/,
		);
		assert.match(
			run.rejects(...open, "--wait", "event"),
			/event 需要 --conclusion/,
		);
		assert.match(
			run.rejects(...open, "--wait", "blocker:missing-501"),
			/STATE_WAIT_BLOCKER_MISSING: 没有卡点 missing-501；可选 --wait pr:<n>\|deployed:<production\|p1-p5>:<PR>\|issue:<n>\|blocker:<key>\|event/,
		);
		assert.match(
			run.rejects(
				...open,
				"--wait",
				"pr:57",
				"--check-at",
				"2026-12-08T00:00:00Z",
			),
			/STATE_CHECK_AT_UNUSED/,
		);
		assert.match(
			run.rejects(
				"blocker",
				"open",
				"pr-60",
				"--agent",
				"reviewer",
				"--wait",
				"pr:60",
			),
			/STATE_WAIT_BUILTIN/,
		);
		run.state(...open, "--wait", "issue:502");
		assert.deepEqual(run.blocker("relay-501").wait, {
			kind: "issue",
			issue: 502,
		});
		assert.equal(run.blocker("relay-501").status, "waiting");
		// Declaring again replaces the condition and keeps every waiter.
		run.state(
			"blocker",
			"open",
			"relay-501",
			"--agent",
			"main",
			"--issue",
			"503",
			"--wait",
			"pr:57",
		);
		assert.deepEqual(run.blocker("relay-501").wait, { kind: "pr", pr: 57 });
		assert.deepEqual(run.blocker("relay-501").waiting, [501, 503]);
		run.state(
			...["blocker", "open", "sample-504", "--agent", "main", "--issue", "504"],
			...["--wait", "event", "--conclusion", "生产出现符合条件的样本"],
			...["--check-at", "2026-12-08T09:00:00+08:00"],
		);
		assert.deepEqual(run.blocker("sample-504").wait, { kind: "event" });
		assert.equal(run.blocker("sample-504").checkAt, "2026-12-08T01:00:00Z");
		assert.equal(
			run.blocker("sample-504").conclusion,
			"生产出现符合条件的样本",
		);
	} finally {
		run.close();
	}
});

test("pr, issue and blocker wait conditions are resolved by the patrol once met, and wake their waiters", async () => {
	const open = (number, fields = {}) => ({
		repository: { branchProtectionRules: { nodes: [] } },
		pullRequest: {
			number,
			state: "OPEN",
			isDraft: true,
			baseRefName: "main",
			mergeable: "MERGEABLE",
			mergeStateStatus: "BLOCKED",
			commits: { nodes: [] },
			reviewThreads: { nodes: [] },
			...fields,
		},
	});
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		prs: {
			57: { repository: {}, pullRequest: { number: 57, state: "MERGED" } },
			58: open(58),
		},
		closed: [520],
	});
	const declare = (key, wait) =>
		run.state(
			"blocker",
			"open",
			key,
			"--agent",
			"main",
			"--issue",
			"511",
			"--wait",
			wait,
		);
	try {
		run.state("own", "511", "--session", OWNER);
		declare("relay-511", "pr:57");
		declare("issue-511", "issue:520");
		declare("chain-511", "blocker:relay-511");
		declare("draft-511", "pr:58");
		declare("open-511", "issue:521");
		const now = new Date();
		const first = await run.round(now);
		assert.deepEqual(first.errors, []);
		assert.deepEqual(
			first.resolutions.map((item) => [item.key, item.conclusion]),
			[
				["issue-511", "巡检：Issue #520 已关闭"],
				["relay-511", "巡检：PR #57 已 MERGED"],
			],
		);
		// The blocker waiting on relay-511 follows in the next round.
		const second = await run.round(new Date(now.getTime() + 60_000));
		assert.deepEqual(
			second.resolutions.map((item) => item.key),
			["chain-511"],
		);
		for (const key of ["draft-511", "open-511"])
			assert.equal(run.blocker(key).status, "waiting");
		assert.deepEqual(
			run.codex.queued.map(
				(item) => item.message.match(/卡点 (\S+) 已解除/)[1],
			),
			["issue-511", "relay-511", "chain-511"],
		);
		assert.deepEqual(run.notices(OWNER), []);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("a person's task or an event wakes its owner at the check time, at most once a day", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		const now = new Date();
		const at = (hours) => new Date(now.getTime() + hours * HOUR);
		run.state("own", "531", "--session", OWNER);
		run.state("own", "532", "--session", OWNER);
		run.state(
			...["blocker", "open", "sample-531", "--agent", "main", "--issue", "531"],
			...["--wait", "event", "--conclusion", "生产出现符合条件的样本"],
		);
		run.state(
			...["blocker", "open", "human-532", "--agent", "main", "--issue", "532"],
			...["--who", "user", "--action", "在 Chrome 里点一次轮换并接收"],
			...["--reason", "identity", "--check-at", at(2).toISOString()],
		);
		const checked = [];
		for (const hours of [1, 3, 4, 25, 26.5, 27.5]) {
			await run.round(at(hours));
			checked.push(
				run.codex.queued
					.splice(0)
					.map((item) => item.message.match(/卡点 (\S+) 到了复查时间/)?.[1]),
			);
		}
		// human-532 is due again from +26 h, but was woken at +3 h, so not
		// before +27 h.
		assert.deepEqual(checked, [
			[],
			["human-532"],
			[],
			["sample-531"],
			[],
			["human-532"],
		]);
		// The person's task itself reached the user once, in the first round.
		assert.equal(run.messages.length, 1);
	} finally {
		run.close();
	}
});

test("a blocker without a wait condition goes back to its owner once a day, never to the user", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		run.state("own", "541", "--session", OWNER);
		mkdirSync(join(run.dir, "blockers"), { recursive: true });
		writeFileSync(
			join(run.dir, "blockers", "sdk-codex-tools.json"),
			JSON.stringify({
				key: "sdk-codex-tools",
				kind: "global",
				status: "located",
				investigator: "root",
				claimedAt: "2026-12-02T08:01:41Z",
				conclusion: "等上游注册动态工具",
				waiting: [541],
			}),
		);
		// Rounds at 01:00 and 02:00 UTC one day, then 01:00 the next.
		const day = new Date();
		day.setUTCHours(25, 0, 0, 0);
		for (const hours of [0, 1, 24])
			await run.round(new Date(day.getTime() + hours * HOUR));
		assert.deepEqual(run.messages, []);
		const texts = run.codex.queued.map((item) => item.message);
		assert.equal(texts.length, 2);
		assert.match(
			texts[0],
			/卡点 sdk-codex-tools 没有等待条件.*--wait pr:<n>\|deployed:<production\|p1-p5>:<PR>\|issue:<n>\|blocker:<key>\|event/,
		);
		assert.equal(run.blocker("sdk-codex-tools").status, "located");
	} finally {
		run.close();
	}
});

// The raw read pr-blockers diagnoses for an open PR.
function openPull(number, { threads = [], pending = false, ...fields } = {}) {
	return {
		repository: {
			branchProtectionRules: {
				nodes: [{ pattern: "main", requiredStatusCheckContexts: ["PR Gate"] }],
			},
		},
		pullRequest: {
			number,
			state: "OPEN",
			isDraft: false,
			baseRefName: "main",
			mergeable: "MERGEABLE",
			mergeStateStatus: "BLOCKED",
			commits: {
				nodes: [
					{
						commit: {
							oid: "a".repeat(40),
							statusCheckRollup: {
								contexts: {
									nodes: [
										{
											__typename: "StatusContext",
											context: "PR Gate",
											state: pending ? "PENDING" : "SUCCESS",
											createdAt: new Date(Date.now() - 60_000).toISOString(),
										},
									],
								},
							},
						},
					},
				],
			},
			reviewThreads: {
				nodes: threads.map((login) => ({
					isResolved: false,
					comments: { nodes: [{ author: { login } }] },
				})),
			},
			...fields,
		},
	};
}

test("an open PR has one finding that joins the scan and its blocker's diagnosis, sent to its owner only", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: recent }, [OTHER]: { mtimeMs: recent } },
		pulls: [
			agentPull(80, 601, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
		],
		prs: {
			80: openPull(80, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				threads: ["someone"],
			}),
		},
	});
	try {
		run.state("own", "601", "--session", OWNER);
		run.state("own", "602", "--session", OTHER);
		run.state(
			"blocker",
			"open",
			"pr-80",
			"--agent",
			"reviewer",
			"--issue",
			"602",
		);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			report.findings.map((item) => item.key),
			["pr-80"],
		);
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["pr-80"],
		);
		const [notice] = run.notices(OWNER);
		assert.match(notice.text, /与 main 有冲突/);
		// A diagnosis item for the user goes to the owner to decide on.
		assert.match(notice.text, /1 条其他作者的讨论未解决（user）/);
		assert.deepEqual(run.notices(OTHER), []);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("diagnosis items GitHub still has to settle reach nobody", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [agentPull(81, 611)],
		prs: { 81: openPull(81, { pending: true }) },
	});
	try {
		run.state("own", "611", "--session", OWNER);
		run.state(
			"blocker",
			"open",
			"pr-81",
			"--agent",
			"reviewer",
			"--issue",
			"611",
		);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.findings, []);
		assert.deepEqual(run.notices(OWNER), []);
		assert.equal(run.blocker("pr-81").status, "investigating");
	} finally {
		run.close();
	}
});

test("a PR whose diagnosis cannot be read this round keeps what was delivered", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [
			agentPull(83, 621, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
		],
		prs: {
			83: openPull(83, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				threads: ["someone"],
			}),
		},
	};
	const run = harness(world);
	try {
		run.state("own", "621", "--session", OWNER);
		run.state(
			"blocker",
			"open",
			"pr-83",
			"--agent",
			"reviewer",
			"--issue",
			"621",
		);
		const now = new Date();
		await run.round(now);
		const read = world.prs[83];
		world.prs[83] = undefined;
		const failed = await run.round(new Date(now.getTime() + 60_000));
		assert.equal(failed.errors.length, 1);
		world.prs[83] = read;
		const again = await run.round(new Date(now.getTime() + 120_000));
		// The finding is the same as before the failed read, so it is not sent
		// again.
		assert.deepEqual(failed.delivery.notices, []);
		assert.deepEqual(again.delivery.notices, []);
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["pr-83"],
		);
	} finally {
		run.close();
	}
});

test("a blocker on a PR that is not an Agent PR still reaches the sessions waiting on it", async () => {
	const run = harness({
		sessions: { [OTHER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [agentPull(84, 631, { labels: [] })],
		prs: { 84: openPull(84, { threads: ["someone"] }) },
	});
	try {
		run.state("own", "632", "--session", OTHER);
		run.state(
			"blocker",
			"open",
			"pr-84",
			"--agent",
			"reviewer",
			"--issue",
			"632",
		);
		await run.round();
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["pr-84"],
		);
		assert.match(run.notices(OTHER)[0].text, /其他作者的讨论未解决（user）/);
	} finally {
		run.close();
	}
});

test("without the open PR list a PR blocker is only resolved, and an older blocker-pr notice counts for the PR's finding", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [agentPull(85, 641)],
		prs: { 85: openPull(85, { threads: ["someone"] }) },
	};
	const run = harness(world);
	try {
		run.state("own", "641", "--session", OWNER);
		run.state(
			"blocker",
			"open",
			"pr-85",
			"--agent",
			"reviewer",
			"--issue",
			"641",
		);
		// What an earlier patrol delivered under the old key.
		mkdirSync(join(run.dir, "patrol"), { recursive: true });
		writeFileSync(
			join(run.dir, "patrol", "sent.json"),
			JSON.stringify({ [`${OWNER}|blocker-pr-85`]: "threads" }),
		);
		const now = new Date();
		const first = await run.round(now);
		assert.deepEqual(first.delivery.notices, []);
		const sent = () =>
			JSON.parse(readFileSync(join(run.dir, "patrol", "sent.json"), "utf8"));
		assert.deepEqual(sent(), { [`${OWNER}|pr-85`]: "threads" });
		// The list read fails: nothing is sent and nothing is forgotten.
		const pulls = world.pulls;
		world.pulls = null;
		const failed = await run.round(new Date(now.getTime() + 60_000));
		assert.match(failed.errors.join("\n"), /pulls read failed/);
		assert.deepEqual(failed.findings, []);
		world.pulls = pulls;
		const again = await run.round(new Date(now.getTime() + 120_000));
		assert.deepEqual(again.delivery.notices, []);
		assert.deepEqual(run.notices(OWNER), []);
	} finally {
		run.close();
	}
});

test("a failing deploy chain is told to the session that registered it, and every waiter is woken when it recovers", async () => {
	const recent = Date.now() - HOUR;
	const SUB = "77777777-7777-4777-8777-777777777777";
	const failed = (run) => ({
		target: "p1",
		status: "chain-failed",
		active: [],
		lastWrite: { run, conclusion: "failure" },
		failure: { run },
		findings: [{ kind: "chain-failed", detail: `最近一次写入 ${run} 失败。` }],
	});
	const world = {
		sessions: {
			[OWNER]: { mtimeMs: recent },
			[OTHER]: { mtimeMs: recent },
			[SUB]: { mtimeMs: recent },
		},
		deploy: { p1: failed(77), p2: failed(88) },
	};
	const run = harness(world);
	try {
		run.state("own", "701", "--session", OWNER);
		run.state("own", "702", "--session", OTHER);
		run.state("own", "703", "--session", OTHER);
		run.stateAs(
			OWNER,
			"blocker",
			"open",
			"deploy-p1",
			"--agent",
			"releaser",
			"--issue",
			"701",
		);
		run.stateAs(
			OTHER,
			"blocker",
			"open",
			"deploy-p1",
			"--agent",
			"main",
			"--issue",
			"702",
		);
		run.stateAs(
			OTHER,
			"blocker",
			"open",
			"deploy-p1",
			"--agent",
			"main",
			"--issue",
			"703",
		);
		// A dispatched Agent owns no Issue, so the owner of the Issue it
		// registered the chain for hears.
		run.stateAs(
			SUB,
			"blocker",
			"open",
			"deploy-p2",
			"--agent",
			"releaser",
			"--issue",
			"702",
		);
		const now = new Date();
		await run.round(now);
		assert.deepEqual(
			run.notices(OWNER).map((item) => [item.key, item.state]),
			[["blocker-deploy-p1", "chain-failed:77"]],
		);
		assert.deepEqual(
			run.notices(OTHER).map((item) => [item.key, item.state]),
			[["blocker-deploy-p2", "chain-failed:88"]],
		);
		// A new failed run is a new state for the registrar only.
		world.deploy.p1 = failed(78);
		await run.round(new Date(now.getTime() + 60_000));
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.state),
			["chain-failed:78"],
		);
		assert.equal(run.notices(OTHER).length, 1);
		world.deploy.p1 = {
			target: "p1",
			status: "idle",
			active: [],
			lastWrite: { run: 79, conclusion: "success" },
			findings: [],
		};
		await run.round(new Date(now.getTime() + 120_000));
		assert.equal(run.blocker("deploy-p1").status, "resolved");
		assert.deepEqual(
			run.codex.queued
				.filter((item) => item.message.includes("deploy-p1"))
				.map((item) => item.session)
				.sort(),
			[OWNER, OTHER].sort(),
		);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("a deployed wait condition names a deploy target and a PR", () => {
	const run = harness();
	try {
		const open = [
			"blocker",
			"open",
			"accept-801",
			"--agent",
			"main",
			"--issue",
			"801",
		];
		run.state(...open, "--wait", "deployed:p1:57");
		assert.deepEqual(run.blocker("accept-801").wait, {
			kind: "deployed",
			target: "p1",
			pr: 57,
		});
		for (const wait of [
			"deployed:staging:57",
			"deployed:p1:x",
			"deployed:p6:57",
			"deployed:p1",
		])
			assert.match(run.rejects(...open, "--wait", wait), /STATE_WAIT_INVALID/);
	} finally {
		run.close();
	}
});

test("a deployed wait condition is met only when the last deploy's receipt contains the PR's merge commit", async () => {
	const source = "5".repeat(40);
	const merge = (digit) => digit.repeat(40);
	const deployed = (fields) => ({
		target: "p1",
		status: "idle",
		active: [],
		lastWrite: { run: 90, conclusion: "success" },
		findings: [],
		deployed: fields,
	});
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		merges: { 57: merge("a"), 58: merge("b") },
		histories: { [source]: [merge("a")] },
		deploy: {
			p1: deployed({
				run: 90,
				version: null,
				sourceSha: source,
				receipt: "release-candidate-p1-1",
			}),
			production: deployed({
				run: 91,
				unknown: "运行 91 没有 deploy-apply-receipt-1",
			}),
		},
	};
	const run = harness(world);
	const declare = (key, wait) =>
		run.state(
			"blocker",
			"open",
			key,
			"--agent",
			"main",
			"--issue",
			"801",
			"--wait",
			wait,
		);
	try {
		run.state("own", "801", "--session", OWNER);
		declare("p1-has-57", "deployed:p1:57");
		declare("p1-lacks-58", "deployed:p1:58");
		declare("p1-unmerged-59", "deployed:p1:59");
		declare("production-unknown-57", "deployed:production:57");
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.resolutions, [
			{
				key: "p1-has-57",
				conclusion: `巡检：PR #57 已部署到 p1（运行 90，源提交 ${source.slice(0, 12)}）`,
			},
		]);
		for (const key of [
			"p1-lacks-58",
			"p1-unmerged-59",
			"production-unknown-57",
		])
			assert.equal(run.blocker(key).status, "waiting");
		assert.deepEqual(
			run.codex.queued.map(
				(item) => item.message.match(/卡点 (\S+) 已解除/)[1],
			),
			["p1-has-57"],
		);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("a failing chain registered by a dispatched Agent reaches the owner of an Issue waiting for that target", async () => {
	const SUB = "88888888-8888-4888-8888-888888888888";
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[SUB]: { mtimeMs: Date.now() - HOUR },
		},
		deploy: {
			p1: {
				target: "p1",
				status: "chain-failed",
				active: [],
				lastWrite: { run: 77, conclusion: "failure" },
				failure: { run: 77 },
				findings: [{ kind: "chain-failed", detail: "最近一次写入 77 失败。" }],
				deployed: { unknown: "没有成功的 deploy 运行" },
			},
		},
	});
	try {
		run.state("own", "811", "--session", OWNER);
		// The releaser registered the chain without an Issue; #811 waits for
		// its PR to reach p1.
		run.stateAs(SUB, "blocker", "open", "deploy-p1", "--agent", "releaser");
		run.state(
			...["blocker", "open", "accept-811", "--agent", "main", "--issue", "811"],
			...["--wait", "deployed:p1:57"],
		);
		await run.round();
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["blocker-deploy-p1"],
		);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});
