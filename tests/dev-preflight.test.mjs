import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	nodeVersionMismatch,
	validationPlan,
	verifyWorktree,
} from "../scripts/dev-preflight.mjs";

import {
	importSpecifiers,
	scriptTestClassifier,
} from "../scripts/validation-impact.mjs";

const sourceSha = "a".repeat(40);
const supervisor = "supervise";

// Deployment images are built by CI heavy validation on the PR head, not by a
// local `pnpm docker:build` (#5411).
function assertImagesBuiltInCi(plan) {
	assert.equal(plan.required.includes("pnpm docker:build"), false);
	const entry = plan.skipped.find(
		(item) => item.command === "pnpm docker:build",
	);
	assert.match(
		entry?.reason ?? "",
		/CI heavy validation builds the affected deployment images on the PR head/,
	);
}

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

test("skills and root guides each require the two Markdown checks", () => {
	for (const file of [
		".agents/skills/deliver/references/steps.md",
		"CODING_STANDARDS.md",
		"CONTEXT.md",
		"GLOSSARY.md",
	]) {
		assert.deepEqual(
			validationPlan([file], sourceSha).required,
			["git diff --check", "markdownlint", "markdown-link-check"],
			file,
		);
	}
});

test("supervise and its test select only the real referring suite in this checkout", () => {
	const suite = `tests/dev-agents-${supervisor}.test.mjs`;
	for (const files of [
		[`scripts/dev-agents/${supervisor}.mjs`, suite],
		[suite],
		[`scripts/dev-agents/${supervisor}.mjs`],
	]) {
		const plan = validationPlan(files, sourceSha);
		assert.deepEqual(plan.impact.tests, [suite]);
		assert.deepEqual(plan.required, [
			"git diff --check",
			"pnpm check",
			`node --test ${suite}`,
		]);
	}
});

test("indeterminate and shared inputs require a complete plan", () => {
	for (const files of [
		[],
		["scripts/dev-agents/state.mjs"],
		["scripts/not-registered.mjs"],
		["apps/web/index.ts", "pnpm-workspace.yaml"],
		["packages/agent-runtime/src/index.ts"],
		[
			"scripts/dev-agents/patrol.mjs",
			"tests/dev-agents-patrol.test.mjs",
			"tests/dev-agents-patrol-harness.mjs",
			"tests/dev-preflight.test.mjs",
			"tests/connection-production-inputs.test.mjs",
			"tests/poc-pr-material-preflight.test.mjs",
			"tests/ack-publication-assembly-policy.test.mjs",
		],
		[".github/workflows/ci.yml"],
		[".github/scripts/verify-workflow-policy.mjs"],
	]) {
		const plan = validationPlan(files, sourceSha);
		assert.ok(plan.fullReason, files.join(","));
		assert.ok(plan.impact.web && plan.impact.runtime && plan.impact.workload);
		assert.ok(plan.required.includes("pnpm build"));
		assert.ok(plan.required.includes("workflow policy and actionlint"));
	}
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
	assertImagesBuiltInCi(plan);
});

test("validation plan treats tests of repository scripts as scripts", () => {
	const skipped = (plan) => plan.skipped.map((entry) => entry.command);
	// Deployment images are built in CI either way (#5411).
	const localChecks = ["pnpm check-types", "pnpm build", "pnpm smoke"];
	// Classified by what they load in this checkout, whatever their names.
	const scripts = validationPlan(
		[
			`scripts/dev-agents/${supervisor}-ci.mjs`,
			"tests/dev-agents-patrol.test.mjs",
			"tests/dev-preflight.test.mjs",
			"tests/connection-production-inputs.test.mjs",
			"tests/poc-pr-material-preflight.test.mjs",
			"tests/ack-publication-assembly-policy.test.mjs",
		],
		sourceSha,
	);
	assert.ok(scripts.required.includes("pnpm check"));
	assert.equal(scripts.required.includes("pnpm test:meta"), false);
	assert.deepEqual(
		scripts.skipped.find((item) => item.command === "pnpm test:meta"),
		{ command: "pnpm test:meta", reason: "由 CI 运行" },
	);
	assert.ok(scripts.required.some((item) => item.startsWith("node --test ")));
	for (const command of [...localChecks, "pnpm docker:build"]) {
		assert.ok(!scripts.required.includes(command), command);
		const entry = scripts.skipped.find((item) => item.command === command);
		assert.match(entry?.reason ?? "", /repository scripts/, command);
	}
	assert.match(
		scripts.skipped.find((item) => item.command === "pnpm docker:build").reason,
		/builder stages copy them.*no final image stage copies them/,
	);
	// A test of an application, a package or a deployment keeps the rest:
	// lifecycle loads only Node built-ins and runs deploy/local/platform.sh.
	for (const file of [
		// patrol also feeds tests/deploy-target-status.test.mjs, which loads deploy/.
		"scripts/dev-agents/patrol.mjs",
		// One harness consumer runs imports in a child Node process with a
		// different resolution base. It cannot be proven isolated.
		"tests/dev-agents-patrol-harness.mjs",
		"tests/local-platform-lifecycle.test.mjs",
		"apps/platform-api/src/app.test.ts",
		"packages/example/src/index.ts",
	]) {
		const plan = validationPlan([file], sourceSha);
		for (const command of localChecks)
			assert.ok(plan.required.includes(command), `${file}: ${command}`);
		assert.ok(!skipped(plan).includes("pnpm check-types"), file);
		assertImagesBuiltInCi(plan);
	}
	assertImagesBuiltInCi(
		validationPlan(["deploy/ack/production-deploy.ts"], sourceSha),
	);
});

test("a test that loads anything besides scripts is not a test of the scripts", () => {
	// The sources live in JSON: written here, they would be loads of this test.
	const { sources, specifiers } = JSON.parse(
		readFileSync("tests/fixtures/dev-preflight-script-tests.json", "utf8"),
	);
	const graph = {
		read: (file) => sources[file] ?? null,
		importers: (file) =>
			Object.keys(sources).filter((other) =>
				sources[other].includes(file.split("/").pop()),
			),
	};
	const scriptTest = scriptTestClassifier(graph);
	const plan = (file) => validationPlan([file], sourceSha, { graph });
	for (const file of [
		"tests/dev-agents-app.test.mjs",
		"tests/dev-agents-package.test.mjs",
		"tests/dev-agents-deploy.test.mjs",
		"tests/dev-agents-dynamic.test.mjs",
		"tests/dev-agents-builtins.test.mjs",
		// An application test loads it.
		"tests/dev-agents-shared.mjs",
		// Gone from the checkout: what it loaded is unknown.
		"tests/dev-agents-removed.test.mjs",
	]) {
		assert.equal(scriptTest(file), false, file);
		assert.ok(plan(file).required.includes("pnpm build"), file);
		assertImagesBuiltInCi(plan(file));
	}
	// Through a helper, a third-party package and a built-in-only support
	// module, it still reaches only the scripts.
	for (const file of [
		"tests/dev-agents-via-helper.test.mjs",
		"tests/dev-agents-helper.mjs",
	]) {
		assert.equal(scriptTest(file), true, file);
		assert.ok(!plan(file).required.includes("pnpm build"), file);
	}
	assert.equal(importSpecifiers(specifiers.nonLiteral), null);
	assert.deepEqual(importSpecifiers(specifiers.literal), [
		"a",
		"b",
		"c",
		"d",
		"e",
	]);
});

test("validation plan keeps Markdown checks for mixed changes", () => {
	const plan = validationPlan(
		[
			".agents/skills/deliver/SKILL.md",
			"packages/example/src/index.ts",
			"scripts/dev-preflight.mjs",
			".github/workflows/ci.yml",
			"deploy/ack/redeploy.sh",
		],
		sourceSha,
	);
	assert.ok(plan.required.includes("markdownlint"));
	assert.ok(plan.required.includes("markdown-link-check"));
	assert.equal(
		plan.skipped.some((entry) => entry.command === "markdownlint"),
		false,
	);
	assert.equal(plan.required.includes("pnpm test:meta"), false);
	assert.deepEqual(
		plan.skipped.find((entry) => entry.command === "pnpm test:meta"),
		{ command: "pnpm test:meta", reason: "由 CI 运行" },
	);
	assert.ok(plan.required.includes("pnpm check-types"));
	assert.ok(plan.required.includes("workflow policy and actionlint"));
	assertImagesBuiltInCi(plan);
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
	assert.equal(plan.required.includes("pnpm test:meta"), false);
	assert.deepEqual(
		plan.skipped.find((entry) => entry.command === "pnpm test:meta"),
		{ command: "pnpm test:meta", reason: "由 CI 运行" },
	);
	assert.equal(plan.required.includes("pnpm docker:build"), false);
});

for (const file of [
	"deploy/ack/redeploy.sh",
	"deploy/helm/agent-infra/values.yaml",
	"deploy/runtime/Dockerfile",
	"apps/web/src/main.tsx",
	"pnpm-lock.yaml",
]) {
	test(`deployment Markdown keeps the CI image build for ${file}`, () => {
		const plan = validationPlan(
			["deploy/local/E2E-HARNESS.md", file],
			sourceSha,
		);
		assert.ok(plan.required.includes("markdownlint"));
		assert.ok(plan.required.includes("markdown-link-check"));
		assertImagesBuiltInCi(plan);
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

test("plan discovers unusual Markdown paths through Git in every change set", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "agent-infra-doc-paths-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync("git", args, { cwd: root, stdio: "pipe" });
	git("init", "--quiet", "--initial-branch=main");
	git("config", "user.email", "preflight@example.invalid");
	git("config", "user.name", "Preflight Fixture");
	await mkdir(join(root, "scripts"));
	await mkdir(join(root, "deploy/release"), { recursive: true });
	await copyFile(
		"deploy/release/image-manifest.mjs",
		join(root, "deploy/release/image-manifest.mjs"),
	);
	for (const script of [
		"dev-preflight.mjs",
		"markdown-files.mjs",
		"validation-scope.mjs",
		"validation-impact.mjs",
	]) {
		await copyFile(
			new URL(`../scripts/${script}`, import.meta.url),
			join(root, "scripts", script),
		);
	}
	const folder = ".agents/skills/demo";
	await mkdir(join(root, folder), { recursive: true });
	const files = [
		"提交.md",
		"未暂存\t路径.md",
		"暂存.md",
		"未跟踪\n路径.md",
	].map((name) => `${folder}/${name}`);
	for (const file of files.slice(0, 3))
		await writeFile(join(root, file), "# Initial\n");
	git("add", ".");
	git("commit", "--quiet", "-m", "Fixture base");
	git("update-ref", "refs/remotes/origin/main", "HEAD");
	await writeFile(join(root, files[0]), "# Committed\n");
	git("add", "--", files[0]);
	git("commit", "--quiet", "-m", "Change committed guide");
	for (const file of files.slice(1))
		await writeFile(join(root, file), "# Changed\n");
	git("add", "--", files[2]);
	const receipt = JSON.parse(
		execFileSync(
			process.execPath,
			[join(root, "scripts/dev-preflight.mjs"), "plan"],
			{ cwd: root, encoding: "utf8" },
		),
	);
	assert.deepEqual(receipt.files.sort(), files.sort());
	assert.deepEqual(receipt.required, [
		"git diff --check",
		"markdownlint",
		"markdown-link-check",
	]);
});
