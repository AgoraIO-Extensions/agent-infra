import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
		pulls: () => ({ viewer: "owner", pulls: world.pulls ?? [] }),
		openIssues: (numbers) =>
			new Set(
				numbers
					.map(Number)
					.filter((number) => !(world.closed ?? []).includes(number)),
			),
		pullRequest: (number) => world.prs?.[number],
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
		freeBytes: () => 500 * GIB,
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
	return {
		dir,
		world,
		codex,
		messages,
		state: (...args) =>
			execFileSync(process.execPath, [STATE, ...args], {
				encoding: "utf8",
				env: { ...process.env, DEV_AGENTS_STATE_DIR: dir, CODEX_THREAD_ID: "" },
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
		notices: (session) => {
			const path = join(dir, "notices", `${session}.json`);
			return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
		},
		blocker: (key) =>
			JSON.parse(readFileSync(join(dir, "blockers", `${key}.json`), "utf8")),
		close: () => rmSync(dir, { recursive: true, force: true }),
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
