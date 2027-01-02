import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, isDeployWorkflow } from "../scripts/checks/guard.mjs";
import { shellCommands, simpleCommands } from "../scripts/checks/shell.mjs";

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

const release = { deploymentRole: () => "releaser" };
const verify = { deploymentRole: () => "verifier" };

test("requires one literal PR, this repo and verified owner even without a role", async () => {
	const owner = {
		mergeOwner: (id, head) =>
			id === "12" && (head === undefined || head === sha),
	};
	const repo = "AgoraIO-Extensions/agent-infra";
	for (const command of [
		"gh pr merge 12",
		`gh -R ${repo} pr merge 12`,
		`gh --repo=${repo} pr merge 12`,
		`gh pr --repo ${repo} merge 12`,
		`gh pr merge -R${repo} 12`,
		`gh pr merge 12 -R=${repo}`,
		`gh pr merge 12 --repo=${repo}`,
	]) {
		for (const args of [
			`--squash --match-head-commit ${sha}`,
			"--disable-auto",
		]) {
			const exact = `${command} ${args}`;
			assert.equal(await evaluate(bash(exact), owner), null);
			for (const actor of [
				undefined,
				"implementer",
				"reviewer",
				"releaser",
				"verifier",
			])
				assert.match(await evaluate(bash(exact, actor)), /主会话/);
			for (const extra of [
				{ agent_type: "reviewer" },
				{ agent_id: "child" },
				{ parent_tool_use_id: "nested" },
				{ tool_target_is_remote: true },
			])
				assert.match(
					await evaluate({ ...bash(exact), ...extra }, owner),
					/主会话/,
				);
			for (const suffix of [
				"--admin",
				"-- other",
				"--auto",
				"--force",
				"-R other/repo",
				"--match-head-commit " + sha,
			])
				assert.match(
					await evaluate(bash(exact + " " + suffix), owner),
					/主会话/,
				);
		}
	}
	for (const command of [
		"gh pr merge 12 --squash",
		"gh pr merge 12 --squash --match-head-commit abcdef0",
		`gh pr merge 12 --squash --match-head-commit ${"z".repeat(40)}`,
		`gh pr merge 12 --auto --squash --match-head-commit ${sha}`,
		`gh pr merge 12 --merge --match-head-commit ${sha}`,
		`gh pr merge --squash --match-head-commit ${sha}`,
		`gh pr merge 13 --squash --match-head-commit ${sha}`,
		`gh pr merge 12 --squash --match-head-commit ${"0".repeat(40)}`,
		`gh pr merge 12 -R other/repo --squash --match-head-commit ${sha}`,
		"gh pr merge --disable-auto",
		"gh pr merge 12 --disable-auto --admin",
	])
		assert.match(
			await evaluate(bash(command), owner),
			/--match-head-commit/,
			command,
		);
	assert.match(
		await evaluate(bash("gh pr merge 12 --disable-auto"), {
			mergeOwner() {
				throw Error();
			},
		}),
		/主会话/,
	);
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

test("a PR label edit can request a CI waiver", async () => {
	for (const command of [
		"gh pr edit 12 --add-label ci:skip",
		"gh pr -R org/repo edit 12 --add-label=agent:codex,ci:skip",
		"gh pr edit 12 --add-label agent:codex",
		"gh pr edit 12 --remove-label ci:skip",
		"gh pr view 12 --json labels",
	])
		assert.equal(await evaluate(bash(command, "implementer")), null, command);
});

test("the REST labels endpoint accepts an additive CI waiver request", async () => {
	for (const command of [
		"gh api repos/o/r/issues/12/labels -f 'labels[]=ci:skip'",
		"gh api -X POST /repos/o/r/issues/12/labels -F 'labels[]=ci:skip'",
	])
		assert.equal(await evaluate(bash(command)), null, command);
});

test("CI waiver requests stay limited to adding a label to a single PR", async () => {
	for (const command of [
		"gh issue create -l ci:skip",
		"gh issue edit 12 --add-label ci:skip",
		"gh issue edit 12 13 --add-label ci:skip",
		"gh api -X PUT repos/o/r/issues/12/labels -f 'labels[]=ci:skip'",
		"gh api -X POST repos/o/r/issues/12/labels --method PUT -f 'labels[]=ci:skip'",
		"gh api -X DELETE repos/o/r/issues/12/labels/ci:skip",
		"gh api -X POST repos/o/r/labels -f name=ci:skip",
	])
		assert.match(await evaluate(bash(command)), /ci:skip/, command);
});

test("a CI waiver leaves other commands in the chain subject to their own checks", async () => {
	const edit = "gh pr edit 12 --add-label ci:skip";
	const add = "gh api repos/o/r/issues/12/labels -f 'labels[]=ci:skip'";
	for (const [command, reason] of [
		[`${edit} && gh pr merge 12 --squash --match-head-commit ${sha}`, /主会话/],
		[`${edit} && gh pr merge 12 --disable-auto`, /主会话/],
		[
			`${edit} && gh workflow run deploy-production.yml -f command=deploy`,
			/releaser/,
		],
		[`${add} && git push --force`, /force push/],
	])
		assert.match(await evaluate(bash(command)), reason, command);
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
		"gh workflow run deploy-pilot.yml -f tag=test",
		"gh workflow run deploy-preview.yml",
		"gh run cancel 1",
		"helm upgrade x ./chart",
	]) {
		assert.equal(
			await evaluate(bash(command), { ...context, ...release }),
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

test("related work uses native Orca children", async () => {
	for (const agent_type of [
		"implementer",
		"reviewer",
		"releaser",
		"verifier",
		undefined,
	])
		assert.match(
			await evaluate(spawn({ agent_type, fork_turns: "none" })),
			/Orca/,
		);
});

test("only verified roles may write or accept and no role can dispatch a raw P3 write", async () => {
	const write =
		"gh -R AgoraIO-Extensions/agent-infra workflow run deploy-preview.yml -f slot=p1 -f command=deploy";
	const accept = write.replace("command=deploy", "command=accept");
	const p3 = write.replace("slot=p1", "slot=p3");
	const api =
		"gh api -X POST repos/o/r/actions/workflows/deploy-preview.yml/dispatches -f inputs[slot]=p1 -f inputs[command]=accept";
	for (const context of [
		{},
		verify,
		release,
		{
			deploymentRole() {
				throw Error();
			},
		},
	]) {
		assert.match(await evaluate(bash(write, "releaser"), context), /releaser/);
		assert.match(await evaluate(bash(accept, "verifier"), context), /verifier/);
		assert.match(await evaluate(bash(p3), context), /releaser/);
		for (const bad of [
			p3 + " -f slot=p1",
			write.replace("slot=p1", "slot=$SLOT"),
			write.replace("command=deploy", "command=$ACTION"),
			write.replace("deploy-preview.yml", "$WORKFLOW"),
			api.replace("deploy-preview.yml", "$WORKFLOW"),
			api.replace("command]=accept", "command]=@file"),
			write.replace("-f slot=p1", "-F slot=@file"),
			write + " --json",
			api + " --input data",
			api + " -f inputs[command]=status",
			"gh workflow run 1234",
			"gh api -XPOST repos/o/r/actions/workflows/123/dispatches",
		])
			assert.match(await evaluate(bash(bad), context), /releaser/);
		if (context !== verify)
			for (const command of [accept, api])
				assert.match(await evaluate(bash(command), context), /verifier/);
		if (context !== release)
			assert.match(await evaluate(bash(write), context), /releaser/);
	}
	assert.equal(await evaluate(bash(write), release), null);
	assert.equal(await evaluate(bash(api), verify), null);
	assert.equal(await evaluate(bash(accept), verify), null);
	assert.match(
		await evaluate(bash("git -C . push -uf origin topic")),
		/force push/,
	);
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
	const waived = "gh -R org/repo pr create -l agent:codex,ci:skip";
	assert.equal(await evaluate(bash(waived), context), "need body");
	assert.equal(
		await evaluate(bash(`${waived} --body-file pr.md`), context),
		null,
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
			bash("gh workflow run deploy-preview.yml -f slot=p1 -f command=accept"),
			verify,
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
			assert.equal(await evaluate(bash(command), release), null);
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
			assert.equal(await evaluate(bash(command), release), null);
		}
	}
});

test("the existing pilot writer is restricted by workflow name and file", async () => {
	for (const cmd of [
		"gh workflow run deploy-pilot.yml -f tag=test",
		"gh workflow run 'Deploy pilot' -f tag=test",
		"gh api repos/o/r/actions/workflows/deploy-pilot.yml/dispatches -f ref=main",
	]) {
		assert.match(await evaluate(bash(cmd)), /releaser/);
		assert.match(await evaluate(bash(cmd), verify), /releaser/);
		assert.equal(await evaluate(bash(cmd), release), null);
	}
});

test("only a standalone syntax check may name the P3 CLI without admission", async () => {
	const file = "deploy/ack/p3-release.mjs";
	for (const command of [
		`node --check ${file}`,
		`node -c ${file}`,
		"node --test tests/p3-release.test.mjs",
		"node --import ./setup.mjs tests/unrelated.mjs",
	])
		assert.equal(await evaluate(bash(command)), null, command);
	for (const command of [
		`node ${file} submit deploy`,
		`node --no-warnings ${file} cancel 42`,
		`node --import ./setup.mjs ${file} reconcile 42`,
		`node --option-not-yet-known ${file} submit deploy`,
		`node --check ${file} && git push --force origin HEAD`,
	])
		assert.ok(await evaluate(bash(command)), command);
});

test("receiver status stays readable while restore and cleanup require the release Worker", async () => {
	const file = "restore-ack-4438-receivers.yml";
	const name = "Restore isolated ACK external-service receivers";
	for (const command of [
		`gh workflow run ${file} -f operation=status`,
		`gh workflow run "${name}" -f operation=status`,
		`gh api repos/o/r/actions/workflows/${file}/dispatches -f inputs[operation]=status`,
	]) {
		assert.equal(await evaluate(bash(command)), null);
		for (const operation of ["restore", "cleanup"]) {
			const write = command.replace("status", operation);
			assert.match(await evaluate(bash(write), verify), /releaser/);
			assert.equal(await evaluate(bash(write), release), null);
		}
	}
	const spoof = `gh workflow run ${file} -f command=status -f operation=cleanup`;
	assert.match(await evaluate(bash(spoof)), /releaser/);
	assert.match(
		await evaluate(bash(`${spoof} -f operation=status`), release),
		/releaser/,
	);
	const rerun = "gh api -X POST repos/o/r/actions/runs/42/rerun?attempt=1";
	assert.match(
		await evaluate(bash(rerun), { workflowPathOfRun: () => file }),
		/releaser/,
	);
});
