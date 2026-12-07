import assert from "node:assert/strict";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate, isDeployWorkflow } from "../scripts/dev-agents/guard.mjs";
import {
	commandsWithEnv,
	simpleCommands,
} from "../scripts/dev-agents/shell.mjs";

const bash = (command, agent_type) => ({
	tool_name: "Bash",
	tool_input: { command },
	...(agent_type ? { agent_type } : {}),
});
const spawn = (input) => ({
	tool_name: "collaborationspawn_agent",
	tool_input: input,
});

test("shell reading splits chains and unwraps sh -c", () => {
	assert.deepEqual(
		simpleCommands(
			`cd a && FOO=1 git push --force; bash -lc "gh run cancel 12 | cat"`,
		),
		[
			["cd", "a"],
			["git", "push", "--force"],
			["gh", "run", "cancel", "12"],
			["cat"],
		],
	);
	assert.deepEqual(simpleCommands(`git commit -m 'docs: a && b'`), [
		["git", "commit", "-m", "docs: a && b"],
	]);
	// Assignments in front of a command set that command's environment only;
	// a wrapped script inherits its wrapper's.
	assert.deepEqual(
		commandsWithEnv(`A=1 env B=2 node x && C=3 true; A=4 bash -c "D=5 node y"`),
		[
			{ argv: ["node", "x"], env: { A: "1", B: "2" } },
			{ argv: ["true"], env: { C: "3" } },
			{ argv: ["node", "y"], env: { A: "4", D: "5" } },
		],
	);
});

test("worktrees come from dev-preflight", async () => {
	assert.match(
		await evaluate(bash("git worktree add ../x -b y origin/main")),
		/dev-preflight/,
	);
	assert.equal(await evaluate(bash("git worktree list --porcelain")), null);
});

test("force push and non-conventional commits are refused", async () => {
	for (const command of [
		"git push --force",
		"git push -f origin x",
		"git push --force-with-lease",
		"git push origin +x",
	]) {
		assert.match(await evaluate(bash(command)), /force push/, command);
	}
	assert.equal(await evaluate(bash("git push -u origin feat/1-x")), null);
	assert.equal(
		await evaluate(bash(`git commit -m "fix(worker): keep pods"`)),
		null,
	);
	assert.equal(await evaluate(bash("git merge --no-edit origin/main")), null);
	assert.match(
		await evaluate(bash(`git commit -m "update stuff"`)),
		/Conventional Commit/,
	);
	assert.match(
		await evaluate(bash(`git commit -am "wip"`)),
		/Conventional Commit/,
	);
});

const sha = "8b7a6c5d4e3f2a1098b7a6c5d4e3f2a1098b7a6c";

test("only a reviewer can squash merge with a complete head SHA", async () => {
	const exactMerge = `gh pr merge 12 --squash --match-head-commit ${sha}`;
	assert.equal(await evaluate(bash(exactMerge, "reviewer")), null);
	assert.equal(
		await evaluate(
			bash(`gh pr merge --squash --match-head-commit ${sha}`, "reviewer"),
		),
		null,
	);
	for (const actor of [undefined, "implementer", "releaser", "verifier"]) {
		assert.match(await evaluate(bash(exactMerge, actor)), /评审 Agent/);
	}
	for (const command of [
		"gh pr merge 12 --squash",
		"gh pr merge 12 --squash --match-head-commit abcdef0",
		`gh pr merge 12 --squash --match-head-commit ${"z".repeat(40)}`,
		`gh pr merge 12 --auto --squash --match-head-commit ${sha}`,
		`gh pr merge 12 --merge --match-head-commit ${sha}`,
		`${exactMerge} --admin`,
		`${exactMerge} --force`,
		`${exactMerge} --match-head-commit ${"0".repeat(40)}`,
	]) {
		assert.match(
			await evaluate(bash(command, "reviewer")),
			/--match-head-commit/,
			command,
		);
	}
});

test("only the main session and reviewer can cancel legacy auto-merge", async () => {
	for (const actor of [undefined, "reviewer"]) {
		assert.equal(
			await evaluate(bash("gh pr merge 12 --disable-auto", actor)),
			null,
		);
	}
	for (const actor of ["implementer", "releaser", "verifier"]) {
		assert.match(
			await evaluate(bash("gh pr merge 12 --disable-auto", actor)),
			/主会话/,
		);
	}
	assert.match(
		await evaluate(bash("gh pr merge 12 --disable-auto --admin")),
		/--match-head-commit/,
	);
});

test("inherited repository selectors preserve pull request merge restrictions", async () => {
	for (const command of [
		"gh -R owner/repo pr merge 12",
		"gh --repo=owner/repo pr merge 12",
		"gh pr --repo owner/repo merge 12",
		"gh pr merge -Rowner/repo 12",
		"gh pr merge 12 -R=owner/repo",
		"gh pr merge 12 --repo=owner/repo",
	]) {
		const exact = `${command} --squash --match-head-commit ${sha}`;
		assert.equal(await evaluate(bash(exact, "reviewer")), null, command);
		assert.match(
			await evaluate(bash(exact, "implementer")),
			/评审 Agent/,
			command,
		);
		assert.match(
			await evaluate(bash(`${exact} --admin`, "reviewer")),
			/--match-head-commit/,
			command,
		);
		assert.match(
			await evaluate(bash(`${command} --squash`, "reviewer")),
			/--match-head-commit/,
			command,
		);
		assert.equal(
			await evaluate(bash(`${command} --disable-auto`)),
			null,
			command,
		);
		assert.match(
			await evaluate(bash(`${command} --disable-auto`, "implementer")),
			/主会话/,
			command,
		);
	}
});

test("direct API merges and native auto-merge mutations are refused", async () => {
	for (const command of [
		"gh api -X PUT repos/o/r/pulls/12/merge",
		"gh api graphql -f 'query=mutation { mergePullRequest(input: {}) { clientMutationId } }'",
		"gh api graphql -f 'query=mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'",
		"gh api graphql -f 'query=mutation { disablePullRequestAutoMerge(input: {}) { clientMutationId } }'",
	]) {
		assert.match(
			await evaluate(bash(command, "reviewer")),
			/--match-head-commit/,
			command,
		);
	}
	assert.equal(
		await evaluate(
			bash("gh api graphql -f 'query={ viewer { login } }'", "reviewer"),
		),
		null,
	);
});

test("CI waivers still belong to maintainers", async () => {
	assert.match(
		await evaluate(bash("gh pr edit 12 --add-label ci:skip")),
		/维护者/,
	);
	assert.match(
		await evaluate(
			bash("gh api repos/o/r/issues/12/labels -f labels[]=ci:skip"),
		),
		/维护者/,
	);
});

test("deploy writes belong to the releaser", async () => {
	assert.equal(
		isDeployWorkflow(".github/workflows/deploy-preview.yml@refs/heads/main"),
		true,
	);
	assert.equal(isDeployWorkflow("Deploy production"), true);
	assert.equal(isDeployWorkflow("ci.yml"), false);
	const context = {
		workflowPathOfRun: async (id) => {
			if (id === "1") return ".github/workflows/deploy-production.yml";
			if (id === "2") return ".github/workflows/ci.yml";
			throw new Error("offline");
		},
	};
	for (const actor of [undefined, "implementer", "reviewer", "verifier"]) {
		assert.match(
			await evaluate(
				bash("gh workflow run deploy-preview.yml -f command=deploy", actor),
				context,
			),
			/releaser/,
		);
		assert.match(
			await evaluate(bash("gh run cancel 1", actor), context),
			/releaser/,
		);
		assert.match(
			await evaluate(
				bash("gh api -X POST repos/o/r/actions/runs/1/cancel", actor),
				context,
			),
			/releaser/,
		);
		assert.match(
			await evaluate(
				bash(
					"gh api repos/o/r/actions/workflows/mirror-images.yml/dispatches -f ref=main",
					actor,
				),
				context,
			),
			/releaser/,
		);
		assert.match(
			await evaluate(bash("helm upgrade agent-infra ./chart", actor), context),
			/releaser/,
		);
	}
	assert.equal(await evaluate(bash("gh run rerun 2 --failed"), context), null);
	assert.match(await evaluate(bash("gh run rerun 3"), context), /无法确认/);
	assert.equal(await evaluate(bash("gh workflow run ci.yml"), context), null);
	assert.equal(
		await evaluate(bash("gh api repos/o/r/actions/runs/1"), context),
		null,
	);
	assert.equal(await evaluate(bash("helm template ./chart"), context), null);
	for (const command of [
		"gh workflow run deploy-preview.yml",
		"gh run cancel 1",
		"helm upgrade x ./chart",
	]) {
		assert.equal(
			await evaluate(bash(command, "releaser"), context),
			null,
			command,
		);
	}
});

test("other Codex sessions are not started from the shell", async () => {
	assert.match(await evaluate(bash(`codex exec "review this"`)), /主会话派出/);
	assert.match(
		await evaluate(bash("/opt/bin/codex app-server --listen stdio://")),
		/主会话派出/,
	);
	assert.equal(await evaluate(bash("codex --version")), null);
});

test("shared state is written only by the state.mjs the hooks run", async () => {
	const own = fileURLToPath(
		new URL("../scripts/dev-agents/state.mjs", import.meta.url),
	);
	const root = mkdtempSync(join(tmpdir(), "guard-state-"));
	try {
		const stale = join(root, "stale");
		const same = join(root, "same");
		for (const dir of [stale, same])
			mkdirSync(join(dir, "scripts", "dev-agents"), { recursive: true });
		const staleScript = join(stale, "scripts", "dev-agents", "state.mjs");
		writeFileSync(staleScript, "// an older copy\n");
		copyFileSync(own, join(same, "scripts", "dev-agents", "state.mjs"));
		const at = (cwd, command) => ({ ...bash(command), cwd });
		const notify =
			"node scripts/dev-agents/state.mjs notify 4666 'PR 已通过' --from x";

		const reason = await evaluate(at(stale, notify));
		assert.match(reason, /不能写共享状态目录/);
		assert.ok(reason.includes(staleScript), reason);
		assert.ok(reason.includes(own), reason);
		assert.match(
			await evaluate(at(root, `node ${staleScript} inbox --session x`)),
			/不能写共享状态目录/,
		);
		assert.match(
			await evaluate(at(root, `cd stale && ${notify}`)),
			/不能写共享状态目录/,
		);
		// From inside the scripts folder the file name alone is the same copy.
		assert.match(
			await evaluate(
				at(join(stale, "scripts", "dev-agents"), "node state.mjs inbox"),
			),
			/不能写共享状态目录/,
		);
		assert.match(
			await evaluate(
				at(root, "cd stale/scripts/dev-agents && node ./state.mjs inbox"),
			),
			/不能写共享状态目录/,
		);
		// Only a non-empty state directory set on this very call is exempt: the
		// name in the text, or an assignment for another command, is not.
		const denied = /不能写共享状态目录/;
		for (const command of [
			`node scripts/dev-agents/state.mjs notify 4666 '设 DEV_AGENTS_STATE_DIR=/tmp/x 后重跑' --from x`,
			`DEV_AGENTS_STATE_DIR=${root}/s true && ${notify}`,
			`DEV_AGENTS_STATE_DIR= ${notify}`,
		])
			assert.match(await evaluate(at(stale, command)), denied, command);

		assert.equal(await evaluate(at(same, notify)), null);
		assert.equal(await evaluate(at(stale, `cd ${same} && ${notify}`)), null);
		assert.equal(await evaluate(at(stale, `node ${own} renew`)), null);
		assert.equal(
			await evaluate(at(stale, `DEV_AGENTS_STATE_DIR=${root}/s ${notify}`)),
			null,
		);
		assert.equal(
			await evaluate(
				at(stale, `env DEV_AGENTS_STATE_DIR=${root}/s bash -c "${notify}"`),
			),
			null,
		);
		assert.equal(await evaluate(at(root, notify)), null);
		assert.equal(
			await evaluate(at(stale, "node --test tests/dev-agents-state.test.mjs")),
			null,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("repository Agents are dispatched with a fresh context", async () => {
	assert.match(
		await evaluate(spawn({ agent_type: "implementer", fork_turns: "all" })),
		/fork_turns/,
	);
	assert.match(await evaluate(spawn({ agent_type: "reviewer" })), /fork_turns/);
	assert.equal(
		await evaluate(spawn({ agent_type: "releaser", fork_turns: "none" })),
		null,
	);
	assert.equal(
		await evaluate(spawn({ agent_type: "explorer", fork_turns: "all" })),
		null,
	);
	assert.equal(await evaluate(spawn({ message: "read only" })), null);
});

test("pull request creation runs the injected local check", async () => {
	const context = {
		checkPullRequestCreate: async (argv) =>
			argv.includes("--body-file") ? null : "need body",
	};
	assert.equal(
		await evaluate(bash("gh pr create --body-file pr.md"), context),
		null,
	);
	assert.equal(
		await evaluate(bash("gh pr create --title x"), context),
		"need body",
	);
	assert.equal(
		await evaluate({ tool_name: "apply_patch", tool_input: {} }),
		null,
	);
});

test("read-only deploy commands are open and acceptance is open to the verifier", async () => {
	for (const actor of [undefined, "implementer", "reviewer", "verifier"]) {
		assert.equal(
			await evaluate(
				bash(
					"gh workflow run deploy-preview.yml -f slot=p1 -f command=status",
					actor,
				),
			),
			null,
		);
		assert.equal(
			await evaluate(
				bash("gh workflow run deploy-production.yml -f command=verify", actor),
			),
			null,
		);
		assert.equal(
			await evaluate(
				bash(
					"gh api repos/o/r/actions/workflows/deploy-production.yml/dispatches -f ref=main -f inputs[command]=diff",
					actor,
				),
			),
			null,
		);
		assert.match(
			await evaluate(
				bash(
					"gh workflow run deploy-production.yml -f command=deploy -f version=v1.0.0",
					actor,
				),
			),
			/releaser/,
		);
		assert.match(
			await evaluate(
				bash(
					"gh workflow run deploy-preview.yml -f command=destroy -f confirm_slot=p1",
					actor,
				),
			),
			/releaser/,
		);
		assert.match(
			await evaluate(bash("gh workflow run deploy-preview.yml", actor)),
			/releaser/,
		);
	}
	assert.equal(
		await evaluate(
			bash(
				"gh workflow run deploy-preview.yml -f slot=p1 -f command=accept",
				"verifier",
			),
		),
		null,
	);
	assert.match(
		await evaluate(
			bash(
				"gh workflow run deploy-preview.yml -f slot=p1 -f command=accept",
				"implementer",
			),
		),
		/releaser/,
	);
	assert.match(
		await evaluate(
			bash("gh workflow run publish-images.yml -f command=status"),
		),
		/releaser/,
	);
});

test("isolated repair and qualification dispatches belong to the releaser", async () => {
	for (const reference of [
		"maintain-ack-4405.yml",
		"'Maintain isolated ACK Codex trial'",
	]) {
		for (const action of ["repair-runtime-host", "qualify-codex"]) {
			const command = `gh workflow run ${reference} -f command=${action}`;
			assert.match(await evaluate(bash(command, "implementer")), /releaser/);
			assert.match(await evaluate(bash(command, "verifier")), /releaser/);
			assert.equal(await evaluate(bash(command, "releaser")), null);
		}
		assert.equal(
			await evaluate(
				bash(`gh workflow run ${reference} -f command=status`, "implementer"),
			),
			null,
		);
	}
});
