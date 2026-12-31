import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acceptanceCriteriaNotPassed } from "../.github/scripts/pr-gates.mjs";
import {
	checkPullRequestCreate,
	fetchMain,
	handle,
} from "../scripts/checks/hook.mjs";

const provenance = (session) =>
	`<!-- agent-provenance:start -->\nAgent: kiro\nAgent-Session-ID: ${session}\n<!-- agent-provenance:end -->`;

function fakeApi({
	conflict = false,
	behind = 0,
	issueBody = "- [x] **AC-1:** done",
} = {}) {
	return {
		git(_command, args) {
			if (args.includes("merge-tree") && conflict) throw new Error("conflict");
			if (args.includes("rev-list")) return String(behind);
			return "";
		},
		gh(args) {
			if (args.includes("--paginate")) return [[]];
			return {
				number: 12,
				created_at: "2026-12-01T00:00:00Z",
				labels: [],
				user: { type: "User", id: 1 },
				body: `${issueBody}\n${provenance("s1")}`,
			};
		},
	};
}

test("pull request creation is checked against main and the Issue Gate rules", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hook-pr-"));
	try {
		const file = (name, text) => {
			writeFileSync(join(dir, name), text);
			return [
				"gh",
				"pr",
				"create",
				"--label",
				"agent:kiro",
				"--body-file",
				name,
			];
		};
		const good = file("good.md", `Refs #12\n\n${provenance("s1")}`);
		assert.equal(await checkPullRequestCreate(good, dir, fakeApi()), null);
		assert.match(
			await checkPullRequestCreate(good, dir, fakeApi({ conflict: true })),
			/冲突/,
		);
		assert.match(
			await checkPullRequestCreate(good, dir, fakeApi({ behind: 25 })),
			/落后最新 main 25/,
		);
		assert.match(
			await checkPullRequestCreate(
				["gh", "pr", "create", "--fill"],
				dir,
				fakeApi(),
			),
			/--body-file/,
		);
		const none = file("none.md", `no reference\n${provenance("s1")}`);
		assert.match(
			await checkPullRequestCreate(none, dir, fakeApi()),
			/exactly one Closes/,
		);
		const other = file("other.md", `Refs #12\n${provenance("s2")}`);
		assert.match(
			await checkPullRequestCreate(other, dir, fakeApi()),
			/does not match/,
		);
		const closes = file("closes.md", `Closes #12\n${provenance("s1")}`);
		assert.equal(await checkPullRequestCreate(closes, dir, fakeApi()), null);
		const issueBody =
			"- [ ] **AC-1:** open\n- [x] **AC-2:** done\n- [ ] **AC-3:** open";
		assert.match(
			await checkPullRequestCreate(closes, dir, fakeApi({ issueBody })),
			/AC-1、AC-3 在 PR 正文验收表中不是 pass/,
		);
		const table = (rows) =>
			file(
				"table.md",
				`Closes #12\n\n| AC | Status | Evidence |\n| --- | --- | --- |\n${rows}\n${provenance("s1")}`,
			);
		assert.equal(
			await checkPullRequestCreate(
				table("| AC-1 | pass | test |\n| AC-3 | `PASS` | test |"),
				dir,
				fakeApi({ issueBody }),
			),
			null,
		);
		assert.match(
			await checkPullRequestCreate(
				table(
					"| AC-1 | pass | test |\n| AC-2 | fail | regressed |\n| AC-3 | pending | later |",
				),
				dir,
				fakeApi({ issueBody }),
			),
			/AC-2、AC-3 在 PR 正文验收表中不是 pass/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.deepEqual(
		acceptanceCriteriaNotPassed(
			"- [ ] **AC-1:** a\n- [ ] note\n  - [ ] **AC-2:** b",
			"<!-- | AC-1 | pass | -->\n```\n| AC-2 | pass |\n```",
		),
		["AC-1", "AC-2"],
	);
	assert.deepEqual(
		acceptanceCriteriaNotPassed(
			"- [ ] **AC-1:** a\n- [ ] **AC-2:** （现场）生产回读\n- [ ] **AC-3:** b（现场）\n- [ ] **AC-4:** （现场）p1\n- [ ] **AC-5: CI 单测** （现场）另做回读",
			"| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-1 | pass | test |\n| AC-2 | pending | later |\n| AC-3 | pending | later |",
		),
		["AC-3", "AC-5"],
	);
});

test("fetching main is retried before the PR check gives up", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hook-fetch-"));
	try {
		writeFileSync(join(dir, "pr.md"), `Refs #12\n${provenance("s1")}`);
		const argv = [
			"gh",
			"pr",
			"create",
			"--label",
			"agent:kiro",
			"--body-file",
			"pr.md",
		];
		const flaky = (failures) => {
			const api = fakeApi();
			let fetches = 0;
			const git = api.git;
			api.git = (command, args, options) => {
				if (args.includes("fetch")) {
					fetches += 1;
					if (fetches <= failures) throw new Error("SSL_ERROR_SYSCALL");
				}
				return git(command, args, options);
			};
			api.sleep = () => {};
			return api;
		};
		assert.equal(await checkPullRequestCreate(argv, dir, flaky(3)), null);
		assert.match(
			await checkPullRequestCreate(argv, dir, flaky(4)),
			/连续 4 次 fetch/,
		);
		const timeouts = [];
		const failing = (_command, _args, options) => {
			timeouts.push(options.timeout);
			throw new Error("SSL_ERROR_SYSCALL");
		};
		assert.equal(
			fetchMain(dir, failing, () => {}),
			false,
		);
		assert.deepEqual(timeouts, [15_000, 15_000, 15_000, 15_000]);
		timeouts.length = 0;
		assert.equal(
			fetchMain(dir, failing, () => {}, { attempts: 1, timeout: 12_000 }),
			false,
		);
		assert.deepEqual(timeouts, [12_000]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("no lifecycle handlers or shared state and inaccessible protected input denies", async () => {
	const payload = {
		tool_name: "Bash",
		cwd: process.cwd(),
		tool_input: { command: "gh pr create --body-file missing-pr-body.md" },
	};
	for (const hook_event_name of [
		"Stop",
		"UserPromptSubmit",
		"SessionStart",
		"Notification",
	])
		assert.equal(await handle({ ...payload, hook_event_name }), null);
	const result = await handle({ ...payload, hook_event_name: "PreToolUse" });
	assert.equal(result.hookSpecificOutput.permissionDecision, "deny");
	assert.doesNotMatch(
		result.hookSpecificOutput.permissionDecisionReason,
		/missing-pr-body/,
	);
});

test("a project merge cannot skip the guard or borrow another command directory", async (t) => {
	const outside = mkdtempSync(join(tmpdir(), "hook-outside-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	const root = process.cwd();
	const merge = "gh pr merge 2 --squash --match-head-commit " + "a".repeat(40);
	const repo = "AgoraIO-Extensions/agent-infra";
	let calls = 0;
	const check = (cwd, command, workdir) =>
		handle(
			{
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				cwd,
				tool_input: { command, workdir },
			},
			{
				callerSources: {
					orca() {
						calls++;
						throw new Error("private diagnostic");
					},
				},
			},
		);
	for (const [cwd, command, dir] of [
		[outside, `cd "${root}" || ${merge}`],
		[outside, `cd "${root}" && ${merge} && gh pr view 2`],
		[outside, `sh -c '${merge}'`, root],
		[outside, `env ${merge}`, root],
		[outside, `gh -R${repo} pr merge 2 --disable-auto`],
		[outside, `GH_REPO=${repo} ${merge}`],
		[root, `GH_REPO=other/repo ${merge}`],
		[root, `GH_HOST=other.invalid ${merge}`],
		[undefined, merge, root],
		[42, merge, root],
		[root, merge, outside],
		[root, merge, null],
		[root, `cd "${outside}" && ${merge}`],
	]) {
		const result = await check(cwd, command, dir);
		assert.equal(result?.hookSpecificOutput?.permissionDecision, "deny");
		assert.match(
			result.hookSpecificOutput.permissionDecisionReason,
			/合入.*工作区/,
		);
	}
	assert.equal(await check(outside, "gh pr view 2", root), null);
	assert.equal(await check(outside, merge, outside), null);
	// An unrelated local Git repository can declare exactly the same origin.
	const clone = join(outside, "clone");
	const other = join(clone, ".git");
	for (const folder of ["refs", "objects"])
		mkdirSync(join(other, folder), { recursive: true });
	writeFileSync(join(other, "HEAD"), "ref: refs/heads/main\n");
	for (const host of ["github.com", "other.invalid"]) {
		writeFileSync(
			join(other, "config"),
			`[remote "origin"]\nurl = git@${host}:${repo}.git\n`,
		);
		const result = await check(clone, merge);
		assert.match(
			result.hookSpecificOutput.permissionDecisionReason,
			/合入.*工作区/,
		);
	}
	assert.equal(calls, 0);
	// A verified project location now reaches identity checks from a Bot folder.
	for (const [cwd, command, dir] of [
		[root, merge, root],
		[outside, merge, root],
		[outside, `cd "${root}" && ${merge}`],
	]) {
		const result = await check(cwd, command, dir);
		assert.equal(result.hookSpecificOutput.permissionDecision, "deny");
		assert.match(
			result.hookSpecificOutput.permissionDecisionReason,
			/席位或原生线程/,
		);
		assert.doesNotMatch(
			result.hookSpecificOutput.permissionDecisionReason,
			/private diagnostic/,
		);
	}
	assert.equal(calls, 3);
});
