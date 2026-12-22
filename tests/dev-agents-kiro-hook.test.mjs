import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateKiro, runHook } from "../scripts/dev-agents/kiro-hook.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const hook = `${root}/scripts/dev-agents/kiro-hook.mjs`;

const payload = (tool_name, command, extra = {}) => ({
	hook_event_name: "PreToolUse",
	cwd: root,
	tool_name,
	tool_input: command === undefined ? {} : { command },
	...extra,
});

function runConfigured(role, input) {
	const config = JSON.parse(
		readFileSync(`${root}/.kiro/agents/${role}.json`, "utf8"),
	);
	const hookConfig = config.hooks.find(
		({ trigger }) => trigger.toLowerCase() === "pretooluse",
	);
	const configuredRole = ["reviewer", "verifier"].find((name) =>
		hookConfig.action.command.split(" ").includes(name),
	);
	const result = spawnSync(process.execPath, [hook, configuredRole], {
		cwd: root,
		encoding: "utf8",
		input: JSON.stringify(input),
	});
	return { config, result };
}

test("Kiro reviewer and verifier configs connect their role to PreToolUse", () => {
	for (const role of ["reviewer", "verifier"]) {
		const { config } = runConfigured(
			role,
			payload("execute_bash", "git status"),
		);
		assert.equal(config.name, role);
		assert.ok(Array.isArray(config.tools));
		assert.ok(config.tools.includes("shell"));
		assert.ok(config.tools.includes("read"));
		assert.equal(config.tools.includes("write"), false);
		assert.ok(Array.isArray(config.hooks));
		assert.equal(config.hooks.length, 1);
		assert.equal(config.hooks[0].trigger, "preToolUse");
		assert.equal(config.hooks[0].matcher, "*");
		assert.equal(config.hooks[0].timeout, 10);
		assert.ok(config.kiroUpgrade?.fingerprint);
		assert.equal(
			config.hooks[0].action.command,
			`node scripts/dev-agents/kiro-hook.mjs ${role} || exit 2`,
		);
	}
});

test("reviewer Kiro hook preserves read-only commands and blocks push and deployment writes", async () => {
	assert.deepEqual(
		await runHook(
			JSON.stringify(payload("execute_bash", "git status")),
			"reviewer",
		),
		{ blocked: false, reason: null },
	);
	for (const command of [
		"git push origin review",
		"git -C /tmp/repo push origin review",
		"git status && git push origin review",
		"gh workflow run deploy-preview.yml -f command=deploy",
		"helm upgrade agent-infra ./chart",
		"gh pr merge 12 --squash",
	]) {
		const result = await runHook(
			JSON.stringify(payload("execute_bash", command)),
			"reviewer",
		);
		assert.equal(result.blocked, true, command);
		assert.match(result.reason, /不能|只允许|部署/, command);
	}
	assert.equal(
		(
			await runHook(
				JSON.stringify(
					payload(
						"execute_bash",
						`gh pr merge 12 --squash --match-head-commit ${"a".repeat(40)}`,
					),
				),
				"reviewer",
			)
		).blocked,
		false,
	);
});

test("verifier Kiro hook is read-only while allowing status and acceptance checks", async () => {
	for (const command of [
		"git status",
		"git diff --check",
		"git branch --show-current",
		"git tag --list",
		"git worktree list",
		"gh workflow run deploy-preview.yml -f command=status",
		"gh workflow run deploy-preview.yml -f command=accept",
	]) {
		assert.deepEqual(
			await runHook(
				JSON.stringify(payload("execute_bash", command)),
				"verifier",
			),
			{ blocked: false, reason: null },
			command,
		);
	}
	for (const command of [
		"git add file.ts",
		"git commit -m 'test: mutate'",
		"git status && git push origin main",
		"gh workflow run deploy-preview.yml -f command=deploy",
		"helm upgrade agent-infra ./chart",
	]) {
		const result = await runHook(
			JSON.stringify(payload("execute_bash", command)),
			"verifier",
		);
		assert.equal(result.blocked, true, command);
		assert.match(result.reason, /只允许|不能|部署/, command);
	}
	for (const tool_name of [
		"fs_write",
		"fs_append",
		"str_replace",
		"delete_file",
	]) {
		const result = await evaluateKiro(payload(tool_name), "verifier");
		assert.equal(
			result,
			"验收会话只允许只读检查，不能修改代码或 Git 工作区。",
			tool_name,
		);
	}
	assert.match(await evaluateKiro(payload("fs_write"), "reviewer"), /未知工具/);
	assert.match(await evaluateKiro(payload("write"), "reviewer"), /未知工具/);
	assert.equal(
		await evaluateKiro(payload("write"), "verifier"),
		"验收会话只允许只读检查，不能修改代码或 Git 工作区。",
	);
});

test("V2 and V3 read-only tool names are allowed for both roles", async () => {
	for (const role of ["reviewer", "verifier"]) {
		for (const tool_name of [
			"read",
			"glob",
			"grep",
			"read_file",
			"list_directory",
			"file_search",
			"grep_search",
		]) {
			assert.deepEqual(
				await runHook(JSON.stringify(payload(tool_name)), role),
				{ blocked: false, reason: null },
				`${role}: ${tool_name}`,
			);
		}
	}
});

test("shell execution is a read-only allowlist for both roles", async () => {
	for (const role of ["reviewer", "verifier"]) {
		for (const command of [
			"git status --short",
			"git rev-parse HEAD",
			"pwd",
			"rg --files scripts/dev-agents",
		]) {
			assert.deepEqual(
				await runHook(JSON.stringify(payload("shell", command)), role),
				{ blocked: false, reason: null },
				`${role}: ${command}`,
			);
		}
		for (const command of [
			"rm README.md",
			"touch probe.txt",
			"printf probe > probe.txt",
			"sed -i s/a/b/ README.md",
			'python3 -c \'open("probe.txt","w").write("x")\'',
			"git stash",
			"git pull --ff-only",
			"bash -c 'git status'",
		]) {
			const result = await runHook(
				JSON.stringify(payload("shell", command)),
				role,
			);
			assert.equal(result.blocked, true, `${role}: ${command}`);
		}
	}
});

test("Kiro hook rejects unknown roles, events, tools, and incomplete payloads", async () => {
	assert.match(
		(
			await runHook(
				JSON.stringify(payload("execute_bash", "git status")),
				"implementer",
			)
		).reason,
		/Kiro hook/,
	);
	assert.deepEqual(await runHook("{", "reviewer"), {
		blocked: true,
		reason: "Kiro hook 收到的 PreToolUse payload 不是有效 JSON。",
	});
	assert.match(
		(await runHook(JSON.stringify(payload("execute_bash")), "reviewer")).reason,
		/缺少.*command/,
	);
	assert.match(
		(
			await runHook(
				JSON.stringify(
					payload("execute_bash", "git push", {
						hook_event_name: "preToolUse",
					}),
				),
				"reviewer",
			)
		).reason,
		/Kiro 会话拒绝/,
	);
	for (const event of [undefined, "PostToolUse", "other"]) {
		const input = payload("execute_bash", "git status");
		if (event === undefined) delete input.hook_event_name;
		else input.hook_event_name = event;
		assert.match(
			(await runHook(JSON.stringify(input), "reviewer")).reason,
			/PreToolUse/,
		);
	}
	for (const role of ["reviewer", "verifier"]) {
		assert.match(
			(
				await runHook(
					JSON.stringify(payload("execute_pwsh", "git status")),
					role,
				)
			).reason,
			/execute_pwsh/,
		);
	}
	assert.match(
		(
			await runHook(
				JSON.stringify(
					payload("write", undefined, { hook_event_name: "preToolUse" }),
				),
				"verifier",
			)
		).reason,
		/只允许只读检查/,
	);
	assert.match(
		(
			await runHook(
				JSON.stringify(
					payload("shell", "git push origin main", {
						hook_event_name: "preToolUse",
					}),
				),
				"reviewer",
			)
		).reason,
		/Kiro 会话拒绝/,
	);
	assert.match(
		(
			await runHook(
				JSON.stringify(payload("mystery_tool", "git status")),
				"reviewer",
			)
		).reason,
		/未知工具/,
	);
});

test("Kiro workflow run mutations are rejected locally without a workflow query", async () => {
	for (const role of ["reviewer", "verifier"]) {
		for (const command of [
			"gh run rerun 111",
			"gh run cancel 111",
			"gh run rerun",
			"gh run cancel",
			"gh api -X POST repos/o/r/actions/runs/123/rerun",
			"gh api -X POST repos/o/r/actions/runs/rerun",
			"gh api -X POST repos/o/r/actions/runs/123/force-cancel",
		]) {
			const result = await runHook(
				JSON.stringify(payload("shell", command)),
				role,
			);
			assert.equal(result.blocked, true, `${role}: ${command}`);
			assert.match(result.reason, /Kiro 会话拒绝/, `${role}: ${command}`);
		}
	}
	for (const command of ["gh run view 111", "gh run list"])
		assert.deepEqual(
			await runHook(JSON.stringify(payload("shell", command)), "reviewer"),
			{ blocked: false, reason: null },
			command,
		);
	assert.deepEqual(
		await runHook(
			JSON.stringify(payload("shell", "git status && gh run rerun 111")),
			"reviewer",
		),
		{
			blocked: true,
			reason:
				"Kiro 会话拒绝未明确允许的 GitHub 写操作，包括部署写入；请交原负责人处理。",
		},
	);
});

test("workflow mutation rejection does not invoke a slow gh substitute", () => {
	const fixture = mkdtempSync(join(tmpdir(), "kiro-hook-gh-"));
	const gh = join(fixture, "gh");
	const calls = join(fixture, "calls");
	writeFileSync(
		gh,
		`#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\nsleep 25\n`,
	);
	chmodSync(gh, 0o755);
	try {
		const started = Date.now();
		const result = spawnSync(process.execPath, [hook, "reviewer"], {
			cwd: root,
			encoding: "utf8",
			input: JSON.stringify(payload("shell", "gh run rerun 555")),
			env: {
				...process.env,
				PATH: `${fixture}:${process.env.PATH}`,
			},
		});
		assert.equal(result.status, 2);
		assert.ok(Date.now() - started < 3_000);
		assert.equal(existsSync(calls), false);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test("Kiro gh policy keeps only role-specific reads, comments, acceptance and exact merge", async () => {
	const sha = "a".repeat(40);
	const allowed = [
		["reviewer", `gh pr merge 6028 --squash --match-head-commit ${sha}`],
		["reviewer", "gh pr comment 6028 --body noted"],
		["reviewer", "gh pr view 6028"],
		["verifier", "gh run view 123"],
		[
			"verifier",
			"gh workflow run deploy-preview.yml -f slot=p1 -f command=status",
		],
		[
			"verifier",
			"gh workflow run deploy-preview.yml -f slot=p1 -f command=accept",
		],
	];
	for (const [role, command] of allowed)
		assert.deepEqual(
			await runHook(JSON.stringify(payload("shell", command)), role),
			{ blocked: false, reason: null },
			`${role}: ${command}`,
		);

	const denied = [
		["verifier", `gh pr merge 6028 --squash --match-head-commit ${sha}`],
		["reviewer", "gh pr merge 6028 --squash --match-head-commit abc"],
		["reviewer", "gh pr merge 6028 --disable-auto"],
		["reviewer", "gh issue edit 6028 --add-label acceptance:pending"],
		["reviewer", "gh issue comment 6028 --body noted"],
		["verifier", "gh pr comment 6028 --body noted"],
		["reviewer", "gh pr review 6028 --comment --body noted"],
		["reviewer", "gh issue edit 6028 --add-label other"],
		["reviewer", "gh pr review 6028 --approve --body noted"],
		["reviewer", "gh pr review 6028 --comment=false --approve --body noted"],
		["reviewer", "gh pr review 6028 --comment --request-changes --body noted"],
		["reviewer", "gh workflow run ci.yml"],
		[
			"reviewer",
			"gh workflow run deploy-preview.yml -f command=status -f command=deploy",
		],
		[
			"reviewer",
			"gh workflow run deploy-preview.yml -fcommand=status -fcommand=deploy",
		],
		[
			"reviewer",
			"gh workflow run deploy-preview.yml -R other/repo -f command=status",
		],
		[
			"reviewer",
			"gh workflow run deploy-preview.yml --ref feature -f command=status",
		],
		[
			"reviewer",
			"gh workflow run deploy-preview.yml -r feature -f command=status",
		],
		[
			"reviewer",
			"gh workflow run deploy-preview.yml -r=feature -f command=status",
		],
		[
			"reviewer",
			"gh workflow run deploy-preview.yml -rfeature -f command=status",
		],
		[
			"reviewer",
			"GH_REPO=evil/repo gh workflow run deploy-preview.yml -f command=status",
		],
		[
			"verifier",
			"env GH_REPO=evil/repo gh workflow run deploy-preview.yml -f command=accept",
		],
		[
			"reviewer",
			`GH_HOST=evil.example gh pr merge 6028 --squash --match-head-commit ${sha}`,
		],
		["reviewer", "gh api -X POST repos/o/r/actions/jobs/1/rerun"],
		["reviewer", "gh api -X POST repos/o/r/check-suites/1/rerequest"],
		["reviewer", "gh api -X POST repos/o/r/check-runs/1/rerequest"],
		["reviewer", "gh api -X POST repos/o/r/actions/runs/1/pending_deployments"],
		["reviewer", "gh api -X POST repos/o/r/actions/runs/1/approve"],
		["reviewer", "gh api -X DELETE repos/o/r/actions/runs/1"],
		["reviewer", "gh api -XPOST repos/o/r/actions/jobs/1/rerun"],
		[
			"reviewer",
			"gh api -X GET -X POST repos/o/r/issues/1/comments -f body=bad",
		],
		["reviewer", "gh api repos/o/r/issues/1 -fquery=dynamic"],
		["reviewer", "gh api -X POST repos/o/r/unknown -f body=bad"],
		[
			"reviewer",
			"gh api -X POST repos/other/repo/issues/1/comments -f body=bad",
		],
		[
			"reviewer",
			"gh api graphql -f 'query=mutation { deleteSomething(input: {}) { clientMutationId } }'",
		],
		[
			"reviewer",
			"gh api graphql -f 'query=query One { viewer { login } } query Two { viewer { login } }'",
		],
		[
			"reviewer",
			"gh api graphql -f 'query=mutation { resolveReviewThread(input:{}) { id } deleteIssue(input:{}) { id } }'",
		],
		[
			"reviewer",
			"gh api graphql -f 'query=mutation { deleteIssue(input:{}) { id } }'",
		],
		[
			"reviewer",
			"gh api graphql -f 'query=mutation { resolveReviewThread(input:{}) { id } }' --input /tmp/query.json",
		],
	];
	for (const [role, command] of denied) {
		const result = await runHook(
			JSON.stringify(payload("shell", command)),
			role,
		);
		assert.equal(result.blocked, true, `${role}: ${command}`);
	}
});

test("the role configs trigger the real hook process", () => {
	const allowed = runConfigured(
		"reviewer",
		payload("execute_bash", "git status"),
	);
	assert.equal(allowed.result.status, 0);
	assert.equal(allowed.result.stderr, "");

	const blocked = runConfigured(
		"reviewer",
		payload("execute_bash", "git push origin main"),
	);
	assert.equal(blocked.result.status, 2);
	assert.match(blocked.result.stderr, /Kiro 会话拒绝/);

	const verifier = runConfigured("verifier", payload("fs_write"));
	assert.equal(verifier.result.status, 2);
	assert.match(verifier.result.stderr, /只允许只读检查/);

	const startupFailure = spawnSync(
		"/bin/sh",
		["-c", "node scripts/dev-agents/missing-hook.mjs reviewer || exit 2"],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(startupFailure.status, 2);
});
