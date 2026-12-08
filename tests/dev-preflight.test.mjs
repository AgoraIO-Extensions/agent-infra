import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	nodeVersionMismatch,
	validationPlan,
	verifyWorktree,
} from "../scripts/dev-preflight.mjs";

const sourceSha = "a".repeat(40);

test("validation plan keeps documentation changes narrow", () => {
	const plan = validationPlan(
		["docs/agents/development-harness.md", "AGENTS.md"],
		sourceSha,
	);
	assert.deepEqual(plan.required, [
		"git diff --check",
		"markdownlint",
		"markdown-link-check",
	]);
	assert.equal(plan.sourceSha, sourceSha);
});

test("validation plan selects code, workflow, and deploy checks", () => {
	const plan = validationPlan(
		[
			"packages/example/src/index.ts",
			".github/workflows/ci.yml",
			"deploy/Dockerfile",
		],
		sourceSha,
	);
	assert.ok(plan.required.includes("pnpm check"));
	assert.ok(plan.required.includes("pnpm check-types"));
	assert.ok(plan.required.includes("focused tests for changed modules"));
	assert.ok(plan.required.includes("pnpm build"));
	assert.ok(plan.required.includes("pnpm smoke"));
	assert.ok(plan.required.includes("workflow policy and actionlint"));
	assert.ok(plan.required.includes("pnpm docker:build"));
});

test("validation plan treats tests of repository scripts as scripts", () => {
	const skipped = (plan) => plan.skipped.map((entry) => entry.command);
	const scripts = validationPlan(
		[
			"scripts/dev-agents/patrol.mjs",
			"tests/dev-agents-patrol.test.mjs",
			"tests/dev-agents-patrol-harness.mjs",
			"tests/dev-preflight.test.mjs",
		],
		sourceSha,
	);
	assert.ok(scripts.required.includes("pnpm test:meta"));
	assert.ok(scripts.required.includes("focused tests for changed modules"));
	for (const command of [
		"pnpm check-types",
		"pnpm build",
		"pnpm smoke",
		"pnpm docker:build",
	]) {
		assert.ok(!scripts.required.includes(command), command);
		const entry = scripts.skipped.find((item) => item.command === command);
		assert.match(entry?.reason ?? "", /repository scripts/, command);
	}
	// A test of an application, a package or a deployment keeps the rest.
	for (const file of [
		"tests/local-platform-lifecycle.test.mjs",
		"apps/platform-api/src/app.test.ts",
		"packages/example/src/index.ts",
	]) {
		const plan = validationPlan([file], sourceSha);
		for (const command of [
			"pnpm check-types",
			"pnpm build",
			"pnpm smoke",
			"pnpm docker:build",
		])
			assert.ok(plan.required.includes(command), `${file}: ${command}`);
		assert.ok(!skipped(plan).includes("pnpm docker:build"), file);
	}
	assert.ok(
		validationPlan(
			["deploy/ack/production-deploy.ts"],
			sourceSha,
		).required.includes("pnpm docker:build"),
	);
});

test("validation plan keeps Markdown checks for mixed changes", () => {
	const plan = validationPlan(
		["AGENTS.md", "packages/example/src/index.ts"],
		sourceSha,
	);
	assert.ok(plan.required.includes("markdownlint"));
	assert.ok(plan.required.includes("markdown-link-check"));
	assert.equal(
		plan.skipped.some((entry) => entry.command === "markdownlint"),
		false,
	);
});

test("deployment Markdown uses documentation checks without image builds", () => {
	const plan = validationPlan(
		[
			"deploy/ack/ACK-REDEPLOY-WORKFLOW.md",
			"deploy/ack/ACK-REDEPLOY-LESSONS.md",
		],
		sourceSha,
	);
	assert.deepEqual(plan.required, [
		"git diff --check",
		"markdownlint",
		"markdown-link-check",
	]);
});

test("deployment Markdown does not trigger Docker in mixed non-deployment work", () => {
	const plan = validationPlan(
		["deploy/local/E2E-HARNESS.md", "scripts/dev-preflight.mjs"],
		sourceSha,
	);
	assert.ok(plan.required.includes("markdownlint"));
	assert.ok(plan.required.includes("markdown-link-check"));
	assert.ok(plan.required.includes("pnpm test:meta"));
	assert.equal(plan.required.includes("pnpm docker:build"), false);
});

for (const file of [
	"deploy/ack/redeploy.sh",
	"deploy/helm/agent-infra/values.yaml",
	"deploy/runtime/Dockerfile",
	"apps/web/src/main.tsx",
	"pnpm-lock.yaml",
]) {
	test(`deployment Markdown preserves required build gates for ${file}`, () => {
		const plan = validationPlan(
			["deploy/local/E2E-HARNESS.md", file],
			sourceSha,
		);
		assert.ok(plan.required.includes("markdownlint"));
		assert.ok(plan.required.includes("markdown-link-check"));
		assert.ok(plan.required.includes("pnpm docker:build"));
	});
}

test("worktree verification rejects a stale HEAD", async () => {
	const directory = await mkdtemp(join(tmpdir(), "agent-infra-dev-preflight-"));
	try {
		execFileSync("git", ["init", "--initial-branch=main"], {
			cwd: directory,
			stdio: "ignore",
		});
		execFileSync("git", ["config", "user.email", "test@example.invalid"], {
			cwd: directory,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: directory });
		await writeFile(join(directory, "README"), "test\n");
		execFileSync("git", ["add", "README"], { cwd: directory });
		const tree = execFileSync("git", ["write-tree"], {
			cwd: directory,
			encoding: "utf8",
		}).trim();
		const commit = execFileSync("git", ["commit-tree", tree, "-m", "test"], {
			cwd: directory,
			encoding: "utf8",
		}).trim();
		execFileSync("git", ["update-ref", "refs/heads/main", commit], {
			cwd: directory,
		});
		const sha = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: directory,
			encoding: "utf8",
		}).trim();
		assert.deepEqual(verifyWorktree(directory, sha), {
			worktree: directory,
			head: sha,
			sourceSha: sha,
		});
		assert.throws(
			() => verifyWorktree(directory, "b".repeat(40)),
			/does not match source SHA/,
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("the plan flags a Node major version other than .node-version", () => {
	assert.equal(nodeVersionMismatch("24.21.0", "24\n"), null);
	assert.deepEqual(nodeVersionMismatch("26.12.1", "24\n"), {
		expected: "24",
		actual: "26.12.1",
		fix: "Run local checks on Node 24: put it first on PATH (for example `fnm use` or `nvm use 24`) and rerun; local results from another major version do not count",
	});
	// The receipt names the mismatch for the running Node, and only then.
	const expected = readFileSync(".node-version", "utf8").trim();
	const plan = JSON.parse(
		execFileSync(
			process.execPath,
			[
				"scripts/dev-preflight.mjs",
				"plan",
				"docs/agents/development-harness.md",
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		),
	);
	if (process.versions.node.split(".")[0] === expected.split(".")[0])
		assert.equal(plan.node, undefined);
	else
		assert.deepEqual(
			[plan.node.actual, plan.node.expected],
			[process.versions.node, expected],
		);
});
