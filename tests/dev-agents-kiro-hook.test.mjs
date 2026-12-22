import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
	const command = config.hooks.preToolUse[0].command.split(" ");
	const result = spawnSync(process.execPath, [hook, command.at(-1)], {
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
		assert.equal(config.hooks.preToolUse.length, 1);
		assert.match(config.hooks.preToolUse[0].matcher, /execute_bash/);
		assert.equal(
			config.hooks.preToolUse[0].command,
			`node scripts/dev-agents/kiro-hook.mjs ${role}`,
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
		"git remote -v",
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
	assert.equal(await evaluateKiro(payload("fs_write"), "reviewer"), null);
});

test("Kiro hook rejects an unknown role, malformed JSON, and incomplete shell payload", async () => {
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
	assert.match(blocked.result.stderr, /不能.*git push/);

	const verifier = runConfigured("verifier", payload("fs_write"));
	assert.equal(verifier.result.status, 2);
	assert.match(verifier.result.stderr, /只允许只读检查/);
});
