import assert from "node:assert/strict";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate, isDeployWorkflow } from "../scripts/dev-agents/guard.mjs";
import { shellCommands, simpleCommands } from "../scripts/dev-agents/shell.mjs";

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
	// Each `sh -c` script stays one entry with its own commands.
	assert.deepEqual(
		shellCommands(`cd a && bash -c "cd b && node x"; sh -c 'node y' && node z`),
		[
			{ argv: ["cd", "a"], op: "" },
			{
				argv: ["bash", "-c", "cd b && node x"],
				op: "&&",
				script: [
					{ argv: ["cd", "b"], op: "" },
					{ argv: ["node", "x"], op: "&&" },
				],
			},
			{
				argv: ["sh", "-c", "node y"],
				op: ";",
				script: [{ argv: ["node", "y"], op: "" }],
			},
			{ argv: ["node", "z"], op: "&&" },
		],
	);
	// A newline after `&&` continues the chain; `(` and keywords that open a
	// compound command are dropped and flagged.
	assert.deepEqual(shellCommands("cd a &&\n( node x )\nif git y; then :; fi"), [
		{ argv: ["cd", "a"], op: "" },
		{ argv: ["node", "x", ")"], op: "&&", compound: true },
		{ argv: ["git", "y"], op: "\n", compound: true },
		{ argv: [":"], op: ";", compound: true },
		{ argv: ["fi"], op: ";" },
	]);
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

test("only the responsible main session can squash merge with a complete head SHA", async () => {
	const exactMerge = `gh pr merge 12 --squash --match-head-commit ${sha}`;
	assert.equal(await evaluate(bash(exactMerge)), null);
	assert.equal(
		await evaluate(bash(`gh pr merge --squash --match-head-commit ${sha}`)),
		null,
	);
	for (const actor of [
		"implementer",
		"reviewer",
		"releaser",
		"verifier",
		"worker",
	]) {
		assert.match(await evaluate(bash(exactMerge, actor)), /主会话/);
	}
	for (const child of [
		{ agent_id: "child" },
		{ parent_tool_use_id: "child" },
	]) {
		for (const command of [exactMerge, "gh pr merge 12 --disable-auto"])
			assert.match(await evaluate({ ...bash(command), ...child }), /主会话/);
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
		assert.match(await evaluate(bash(command)), /--match-head-commit/, command);
	}
});

test("only the main session can cancel legacy auto-merge", async () => {
	assert.equal(await evaluate(bash("gh pr merge 12 --disable-auto")), null);
	for (const actor of ["implementer", "reviewer", "releaser", "verifier"]) {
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
		assert.equal(await evaluate(bash(exact)), null, command);
		assert.match(await evaluate(bash(exact, "implementer")), /主会话/, command);
		assert.match(
			await evaluate(bash(`${exact} --admin`)),
			/--match-head-commit/,
			command,
		);
		assert.match(
			await evaluate(bash(`${command} --squash`)),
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
		assert.match(await evaluate(bash(command)), /--match-head-commit/, command);
	}
	assert.equal(
		await evaluate(bash("gh api graphql -f 'query={ viewer { login } }'")),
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
		// root/link points to root/deep/inner, so from inside it `..` is
		// root/deep, where another stale copy sits; root/behind does not exist.
		mkdirSync(join(root, "deep", "inner"), { recursive: true });
		mkdirSync(join(root, "deep", "behind", "scripts", "dev-agents"), {
			recursive: true,
		});
		writeFileSync(
			join(root, "deep", "behind", "scripts", "dev-agents", "state.mjs"),
			"// an older copy behind a link\n",
		);
		symlinkSync(join(root, "deep", "inner"), join(root, "link"));
		copyFileSync(own, join(same, "scripts", "dev-agents", "state.mjs"));
		const at = (cwd, command) => ({ ...bash(command), cwd });
		const notify =
			"node scripts/dev-agents/state.mjs notify 4666 'PR 已通过' --from x";
		const stalePath = /不能写共享状态目录/;
		const unknown = /无法静态判断/;

		const reason = await evaluate(at(stale, notify));
		assert.match(reason, stalePath);
		assert.ok(reason.includes(staleScript), reason);
		assert.ok(reason.includes(own), reason);
		const inbox = "node scripts/dev-agents/state.mjs inbox";
		for (const [cwd, command] of [
			[root, `node ${staleScript} inbox --session x`],
			[root, `cd stale && ${notify}`],
			// From inside the scripts folder the file name alone is the same copy.
			[join(stale, "scripts", "dev-agents"), "node state.mjs inbox"],
			[root, "cd stale/scripts/dev-agents && node ./state.mjs inbox"],
			// cd options are not the directory.
			[root, `cd -- stale && ${notify}`],
			[root, `cd -P stale && ${notify}`],
			// A Node option with its own value is not the script.
			[stale, `node --require ./preload.cjs ${notify.slice(5)}`],
			// A nested shell's cd does not move the commands after it.
			[stale, `bash -c 'cd ${root}' && ${notify}`],
			[stale, `sh -c "cd ${same}"; ${notify}`],
			// A shell inside a shell starts where its caller is.
			[stale, `bash -c 'sh -c "${inbox}"'`],
			// A subshell runs its first command where it starts.
			[stale, `( node ${staleScript} inbox )`],
			// A boolean Node option before the script.
			[stale, `node --no-warnings ${notify.slice(5)}`],
			// Through a linked directory, `..` is resolved from where the link
			// points, as the node process sees it.
			[join(root, "link"), "node ../behind/scripts/dev-agents/state.mjs inbox"],
			[root, "cd link && node ../behind/scripts/dev-agents/state.mjs inbox"],
			// A state directory set for the call does not exempt an old copy.
			[stale, `DEV_AGENTS_STATE_DIR=${root}/s ${notify}`],
			[stale, `export DEV_AGENTS_STATE_DIR=${root}/s && ${notify}`],
		])
			assert.match(await evaluate(at(cwd, command)), stalePath, command);
		// Where the path cannot be read from the command, it is refused.
		for (const [cwd, command] of [
			[stale, "node $REPO/scripts/dev-agents/state.mjs inbox"],
			[stale, `node "$S" notify 4666 x`],
			[stale, "node --require ./preload.cjs $S inbox"],
			[root, `(cd stale && ${notify})`],
			[stale, `( ${notify} )`],
			[stale, `if ${notify}; then :; fi`],
			[root, `cd - && ${notify}`],
			[root, `pushd stale && ${notify}`],
			// A cd that may not have run leaves the directory unknown.
			[stale, `false && cd ${same}; ${notify}`],
			[stale, `true || cd ${same} && ${notify}`],
			[stale, `cd ${same} || ${notify}`],
		])
			assert.match(await evaluate(at(cwd, command)), unknown, command);

		for (const [cwd, command] of [
			[same, notify],
			[stale, `cd ${same} && ${notify}`],
			[stale, `bash -c "cd ${same} && ${notify}"`],
			[stale, `bash -c 'sh -c "cd ${same} && ${inbox}"'`],
			[stale, `node ${own} renew`],
			[stale, `(cd ${root} && node ${own} inbox)`],
			[stale, `node --require ./preload.cjs ${own} inbox`],
			// Only node's entry script is checked, not the script's arguments.
			[stale, `node ${own} notify 4666 ${staleScript} --from x`],
			[stale, `node scripts/check.mjs ${staleScript}`],
			[stale, `node --no-warnings scripts/check.mjs ${staleScript}`],
			[stale, `node ${own} notify 4666 "$TEXT" --from x`],
			[root, notify],
			[stale, "node --test tests/dev-agents-state.test.mjs"],
		])
			assert.equal(await evaluate(at(cwd, command)), null, command);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// #5430: three ways the round-5 review of #5341 still ran an old copy.
test("an old state.mjs is found behind options with values, cd -P through links and a linked file", async () => {
	const own = fileURLToPath(
		new URL("../scripts/dev-agents/state.mjs", import.meta.url),
	);
	const root = mkdtempSync(join(tmpdir(), "guard-state-"));
	try {
		const scripts = (dir) => join(dir, "scripts", "dev-agents");
		const stale = join(root, "stale");
		mkdirSync(scripts(stale), { recursive: true });
		writeFileSync(join(scripts(stale), "state.mjs"), "// an older copy\n");
		// root/b/link points to root/a/real: `cd -P link/..` lands in root/a,
		// which holds an old copy; root/b holds the hook's own.
		mkdirSync(join(root, "a", "real"), { recursive: true });
		mkdirSync(scripts(join(root, "a")), { recursive: true });
		writeFileSync(join(scripts(join(root, "a")), "state.mjs"), "// old\n");
		mkdirSync(scripts(join(root, "b")), { recursive: true });
		copyFileSync(own, join(scripts(join(root, "b")), "state.mjs"));
		symlinkSync(join(root, "a", "real"), join(root, "b", "link"));
		// root/linked's state.mjs is a link to an old copy with another name
		// in another directory.
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere", "old-state.mjs"), "// old\n");
		mkdirSync(scripts(join(root, "linked")), { recursive: true });
		symlinkSync(
			join(root, "elsewhere", "old-state.mjs"),
			join(scripts(join(root, "linked")), "state.mjs"),
		);
		const at = (cwd, command) => ({ ...bash(command), cwd });
		const inbox = "scripts/dev-agents/state.mjs inbox";
		const stalePath = /不能写共享状态目录/;
		for (const [cwd, command] of [
			[stale, `node --report-filename report.json ${inbox}`],
			[stale, `node --icu-data-dir /tmp ${inbox}`],
			[stale, `node -r ./preload.cjs --no-warnings ${inbox}`],
			[join(root, "b"), `cd -P link/.. && node ${inbox}`],
			[join(root, "b"), `cd link && cd -P .. && node ${inbox}`],
			[join(root, "linked"), `node ${inbox}`],
		])
			assert.match(await evaluate(at(cwd, command)), stalePath, command);
		// An option Node does not list may take the next word: refused only
		// when the command could run a state.mjs.
		assert.match(
			await evaluate(at(stale, `node --some-v8-flag 1 ${inbox}`)),
			/无法静态判断/,
		);
		for (const [cwd, command] of [
			[stale, "node --some-v8-flag 1 scripts/check.mjs"],
			[stale, `node --report-filename report.json ${own} inbox`],
			[join(root, "b"), `cd link/.. && node ${inbox}`],
			[stale, `node --no-warnings scripts/check.mjs ${inbox}`],
		])
			assert.equal(await evaluate(at(cwd, command)), null, command);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("repository Agents are dispatched with a fresh context", async () => {
	assert.match(
		await evaluate(spawn({ agent_type: "implementer", fork_turns: "all" })),
		/fork_turns/,
	);
	assert.match(
		await evaluate(spawn({ agent_type: "reviewer", fork_turns: "none" })),
		/已停用/,
	);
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

test("Agent volume maintenance dispatches belong to the releaser", async () => {
	for (const reference of [
		"maintain-agent-volumes.yml",
		"'Maintain production Agent volumes'",
	]) {
		for (const action of [
			"agent-volume-status",
			"agent-volume-plan",
			"agent-volume-apply",
		]) {
			const command = `gh workflow run ${reference} -f command=${action}`;
			assert.match(await evaluate(bash(command, "implementer")), /releaser/);
			assert.match(await evaluate(bash(command, "verifier")), /releaser/);
			assert.equal(await evaluate(bash(command, "releaser")), null);
		}
	}
});

test("only the responsible main session may confirm a processed PR result", async () => {
	const command = `node scripts/dev-agents/pr-wait.mjs 42 43 ${"a".repeat(40)} ci run:123:2`;
	for (const role of ["implementer", "reviewer", "releaser", "verifier"]) {
		assert.equal(await evaluate(bash(command, role)), null);
		assert.match(
			await evaluate(bash(`${command} --handled failure`, role)),
			/主会话/,
		);
	}
	assert.equal(await evaluate(bash(`${command} --handled failure`)), null);
});
