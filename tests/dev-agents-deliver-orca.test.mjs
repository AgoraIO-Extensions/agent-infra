import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { own } from "../scripts/dev-agents/state.mjs";

const script = fileURLToPath(
	new URL("../scripts/dev-agents/deliver-orca.mjs", import.meta.url),
);
const cwd = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const repo = "https://github.com/AgoraIO-Extensions/agent-infra";
const session = "10000000-0000-4000-8000-000000000000";
const selector = "identity:wt2:local:test";
const progress = {
	entry: 101,
	phase: "implementing",
	items: [{ issue: 102, pr: 103 }],
};

function harness(t, initial = {}) {
	const dir = mkdtempSync(join(tmpdir(), "deliver-orca-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "orca-state.json");
	const executable = join(dir, "orca-fixture");
	writeFileSync(
		file,
		JSON.stringify({ references: [], comment: "", calls: [], ...initial }),
	);
	writeFileSync(
		executable,
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = process.env.ORCA_FIXTURE_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
state.calls.push(args);
const [group, command] = args;
if (state.failure === "timeout" && command === "current") {
	save();
	setTimeout(() => {}, 10_000);
	return;
}
if (state.failure === "ambiguous" && command === "current") {
	save();
	console.log(JSON.stringify({ ok: false, error: { message: "ambiguous workspace" } }));
	return;
}
const worktree = {
	path: process.env.ORCA_FIXTURE_CWD,
	projectId: "github:agoraio-extensions/agent-infra",
	hostId: "local",
	identity: { key: "wt2:local:test", executionHostId: "local" },
	isArchived: false,
	address: { environment: "local", worktree: "${selector}" },
	comment: state.comment,
	...state.worktree,
};
function save() { fs.writeFileSync(file, JSON.stringify(state)); }
if (group === "reference" && command === "add" && state.failure !== "unsynchronized") {
	state.references.push(...args.slice(2, args.indexOf("--worktree")).map(url => ({ url })));
}
if (group === "worktree" && command === "set") {
	state.comment = args[args.indexOf("--comment") + 1];
	worktree.comment = state.comment;
}
save();
if (state.failure === "malformed" && command === "list") {
	console.log("unparseable workspace contents");
	return;
}
console.log(JSON.stringify({ ok: true, result: { worktree, references: state.references } }));
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(dir, "gh"),
		`#!${process.execPath}
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.ORCA_FIXTURE_STATE, "utf8"));
const api = process.argv.at(-1);
const issue = {
	number: 101,
	state: state.githubState ?? "open",
	comments: state.githubCommentCount ?? 0,
	body: "<!-- agent-provenance:start -->\\nAgent-Session-ID: ${session}\\n<!-- agent-provenance:end -->",
	user: { id: 1, type: "User" },
	labels: state.githubLabels ?? [],
};
if (api.endsWith("/issues/101")) console.log(JSON.stringify(issue));
else if (api.endsWith("/issues/101/comments")) {
	const comments = process.argv.includes("--cache") ? state.cachedGitHubComments : state.githubComments;
	console.log(JSON.stringify([comments ?? []]));
}
else process.exitCode = 1;
`,
		{ mode: 0o700 },
	);
	own(101, session, { dir });
	own(102, session, { dir });
	return {
		run(input = progress, options = {}) {
			const env = {
				PATH: [dir, process.env.PATH].join(delimiter),
				CODEX_THREAD_ID: session,
				DEV_AGENTS_STATE_DIR: dir,
				ORCA_CLI_COMMAND: executable,
				ORCA_AGENT_SESSION_ID: "test",
				ORCA_FIXTURE_STATE: file,
				ORCA_FIXTURE_CWD: cwd,
				...options.env,
			};
			return JSON.parse(
				execFileSync(process.execPath, [script], {
					cwd: options.cwd ?? cwd,
					env,
					encoding: "utf8",
					input: JSON.stringify(input),
				}),
			);
		},
		read: () => JSON.parse(readFileSync(file, "utf8")),
		set(update) {
			const state = JSON.parse(readFileSync(file, "utf8"));
			writeFileSync(file, JSON.stringify({ ...state, ...update }));
		},
		releaseOwner() {
			rmSync(join(dir, "owners.json"));
		},
	};
}

test("publication appends the claimed map, child and PR and confirms the workspace card", (t) => {
	const orca = harness(t, {
		references: [
			{ url: "https://linear.app/acme/issue/OLD-1", selected: true },
		],
	});
	assert.equal(orca.run().status, "synced");
	assert.deepEqual(orca.read().references, [
		{ url: "https://linear.app/acme/issue/OLD-1", selected: true },
		{ url: `${repo}/issues/101` },
		{ url: `${repo}/issues/102` },
		{ url: `${repo}/pull/103` },
	]);
	assert.equal(orca.read().comment, "交付 #101 · 实施");
});

test("repeating a publication leaves references and the card unchanged", (t) => {
	const orca = harness(t);
	assert.equal(orca.run().status, "synced");
	const before = orca.read();
	assert.equal(orca.run().status, "synced");
	const after = orca.read();
	assert.deepEqual(after.references, before.references);
	assert.equal(after.comment, before.comment);
	assert.ok(
		after.calls
			.slice(before.calls.length)
			.every(([, command]) => command !== "add" && command !== "set"),
	);
});

test("each checkpoint updates the entry card and closed state comes from the entry Issue", (t) => {
	const orca = harness(t);
	assert.equal(orca.run({ ...progress, phase: "reviewing" }).status, "synced");
	assert.equal(orca.read().comment, "交付 #101 · 跟进 PR");
	assert.equal(orca.run({ ...progress, phase: "waiting" }).status, "synced");
	assert.equal(orca.read().comment, "交付 #101 · 等待");
	assert.equal(orca.run({ ...progress, phase: "closed" }).status, "skipped");
	assert.equal(orca.read().comment, "交付 #101 · 等待");

	orca.set({ githubState: "closed" });
	orca.releaseOwner(); // Patrol removes closed entries from the local owners cache.
	assert.equal(
		orca.run(
			{ entry: 101, phase: "closed" },
			{
				env: { CODEX_THREAD_ID: "10000000-0000-4000-8000-000000000001" },
			},
		).status,
		"skipped",
	);
	orca.set({ githubCommentCount: 1 });
	assert.equal(orca.run({ entry: 101, phase: "closed" }).status, "skipped");
	orca.set({ githubCommentCount: 0 });
	assert.equal(orca.run({ entry: 101, phase: "closed" }).status, "synced");
	assert.equal(orca.read().comment, "交付 #101 · 开发关闭");
	orca.set({ githubLabels: [{ name: "acceptance:pending" }] });
	assert.equal(orca.run({ entry: 101, phase: "closed" }).status, "synced");
	assert.equal(orca.read().comment, "交付 #101 · 开发关闭 · 待现场验收");
});

test("closing ignores a cached handoff when its GitHub comment was edited", (t) => {
	const otherSession = "10000000-0000-4000-8000-000000000001";
	const handoff = {
		body: [
			"<!-- agent-claim:start -->",
			`Claimed-By-Session: ${otherSession}`,
			`Handoff-From: ${session}`,
			"<!-- agent-claim:end -->",
		].join("\n"),
		author_association: "MEMBER",
		user: { id: 1, type: "User" },
		created_at: "2026-12-14T06:00:00Z",
		updated_at: "2026-12-14T06:00:00Z",
	};
	const orca = harness(t, {
		githubState: "closed",
		githubCommentCount: 1,
		cachedGitHubComments: [handoff],
		githubComments: [{ ...handoff, updated_at: "2026-12-14T06:01:00Z" }],
	});
	orca.releaseOwner();

	const closed = { entry: 101, phase: "closed" };
	assert.deepEqual(
		orca.run(closed, { env: { CODEX_THREAD_ID: otherSession } }),
		{
			status: "skipped",
			reason: "entry-not-closed-by-owner",
		},
	);
	assert.deepEqual(orca.read().calls, []);
	assert.equal(orca.run(closed).status, "synced");
	assert.equal(orca.read().comment, "交付 #101 · 开发关闭");
});

test("an existing user comment or another delivery card still permits reference updates", (t) => {
	for (const comment of ["留给自己的留言", "交付 #99 · 实施"]) {
		const orca = harness(t, { comment });
		assert.deepEqual(orca.run(), {
			status: "references-only",
			reason: "card-in-use",
		});
		assert.equal(orca.read().comment, comment);
		assert.equal(orca.read().references.length, 3);
	}
});

test("plan mode, an unowned entry or child, and remote or foreign shells never reach Orca", (t) => {
	const orca = harness(t);
	assert.equal(orca.run({ ...progress, phase: "plan" }).status, "skipped");
	assert.equal(orca.run({ ...progress, entry: 99 }).status, "skipped");
	assert.equal(
		orca.run({ ...progress, items: [{ issue: 99 }] }).status,
		"skipped",
	);
	for (const env of [
		{ ORCA_AGENT_SESSION_ID: "" },
		{ ORCA_ENVIRONMENT: "paired" },
		{ ORCA_PAIRING_CODE: "fixture" },
		{ ORCA_REMOTE_PAIRING: "1" },
		{ SSH_CONNECTION: "fixture" },
	]) {
		assert.equal(orca.run(progress, { env }).status, "skipped");
	}
	assert.deepEqual(orca.read().calls, []);
});

test("ambiguous, remote, wrong-project and different-checkout workspaces prevent writes", (t) => {
	for (const initial of [
		{ failure: "ambiguous" },
		{ worktree: { hostId: "remote" } },
		{ worktree: { projectId: "github:other/repo" } },
		{ worktree: { path: tmpdir() } },
		{ worktree: { address: null } },
	]) {
		const orca = harness(t, initial);
		assert.equal(orca.run().status, "skipped");
		assert.deepEqual(
			orca.read().calls.map(([, command]) => command),
			["current"],
		);
	}
});

test("CLI failures time out or degrade without retrying mutations or leaking output", (t) => {
	const missing = harness(t);
	assert.equal(
		missing.run(progress, { env: { ORCA_CLI_COMMAND: "/nonexistent/orca" } })
			.status,
		"skipped",
	);
	for (const [failure, expected] of [
		["timeout", ["current"]],
		["malformed", ["current", "list"]],
		["unsynchronized", ["current", "list", "add", "list"]],
	]) {
		const orca = harness(t, { failure });
		assert.deepEqual(orca.run(), {
			status: "skipped",
			reason: "unavailable-or-unsynchronized",
		});
		assert.deepEqual(
			orca.read().calls.map(([, command]) => command),
			expected,
		);
		assert.equal(orca.read().comment, "");
	}
});
