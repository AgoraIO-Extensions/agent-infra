import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const cli = resolve("deploy/ack/preview-source.ts");
const repository = "AgoraIO-Extensions/agent-infra";

test("p1 source planning uses the dispatch main and the named repository branch", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "preview-source-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const origin = join(root, "public.git");
	const producer = join(root, "producer");
	const workspace = join(root, "runner");
	const git = (cwd, ...args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git(root, "init", "--bare", "--initial-branch=main", origin);
	git(root, "clone", origin, producer);
	git(producer, "config", "user.name", "Preview");
	git(producer, "config", "user.email", "preview@example.org");
	const commit = (name) => {
		git(
			producer,
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			name,
		);
		return git(producer, "rev-parse", "HEAD");
	};
	const base = commit("common base");
	git(producer, "branch", "stale", base);
	const main = commit("dispatch main");
	git(producer, "push", "origin", "main", "stale");
	git(root, "clone", "--depth=1", pathToFileURL(origin).href, workspace);
	git(producer, "checkout", "-b", "feature/p1");
	const source = commit("selected source");
	const tip = commit("branch advanced");
	git(producer, "push", "origin", "feature/p1");
	git(producer, "checkout", "main");
	commit("main advanced after dispatch");
	git(producer, "push", "origin", "main");
	git(producer, "checkout", "-b", "fork-only", main);
	const foreign = commit("foreign source");
	// Simulate a fork-only object visible to GitHub's shared repository network.
	git(workspace, "fetch", producer, "refs/heads/fork-only");
	git(producer, "tag", "tag-only", foreign);
	git(producer, "push", "origin", "refs/tags/tag-only");

	function plan(inputs, overrides = {}) {
		const temp = mkdtempSync(join(root, "operation-"));
		const event = join(temp, "event.json");
		writeFileSync(event, JSON.stringify({ inputs }));
		const run = spawnSync(process.execPath, [cli, "plan"], {
			encoding: "utf8",
			env: {
				...process.env,
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_REPOSITORY: repository,
				GITHUB_REF: "refs/heads/main",
				GITHUB_REF_PROTECTED: "true",
				GITHUB_SHA: main,
				GITHUB_EVENT_PATH: event,
				GITHUB_WORKSPACE: workspace,
				RUNNER_TEMP: temp,
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: `url.${pathToFileURL(origin).href}.insteadOf`,
				GIT_CONFIG_VALUE_0: `https://github.com/${repository}.git`,
				...overrides,
			},
		});
		const file = join(temp, "preview-source.json");
		return {
			status: run.status,
			output: run.stdout + run.stderr,
			receipt: existsSync(file) && JSON.parse(readFileSync(file, "utf8")),
		};
	}

	await t.test(
		"freezes the source in a moving named branch, leaving the main checkout intact",
		() => {
			const result = plan({ branch: "feature/p1", source_sha: source });
			assert.equal(result.status, 0, result.output);
			assert.deepEqual(result.receipt, {
				slot: "p1",
				mainSha: main,
				sourceSha: source,
				branchTipSha: tip,
			});
			assert.equal(git(workspace, "rev-parse", "HEAD"), main);
		},
	);
	await t.test("accepts main itself", () => {
		assert.equal(plan({ branch: "main", source_sha: main }).status, 0);
	});
	for (const [label, branch, sha, expected] of [
		[
			"branch behind dispatch main",
			"stale",
			base,
			"PREVIEW_SOURCE_REBASE_REQUIRED",
		],
		[
			"fork object under a canonical branch name",
			"feature/p1",
			foreign,
			"PREVIEW_SOURCE_OUTSIDE_BRANCH",
		],
		["tag only", "tag-only", foreign, "PREVIEW_BRANCH_UNAVAILABLE"],
		["missing branch", "absent", source, "PREVIEW_BRANCH_UNAVAILABLE"],
		[
			"owner qualified branch",
			"someone:feature/p1",
			source,
			"PREVIEW_BRANCH_INVALID",
		],
		["short SHA", "feature/p1", source.slice(0, 7), "PREVIEW_SOURCE_INVALID"],
	]) {
		await t.test("rejects " + label, () => {
			const result = plan({ branch, source_sha: sha });
			assert.equal(result.status, 1);
			assert.equal(result.output.trim(), expected);
			assert.equal(result.receipt, false);
		});
	}
	for (const [key, value] of Object.entries({
		GITHUB_EVENT_NAME: "push",
		GITHUB_REPOSITORY: "someone/agent-infra",
		GITHUB_REF: "refs/heads/feature/p1",
		GITHUB_REF_PROTECTED: "false",
		GITHUB_SHA: tip,
	})) {
		await t.test("rejects untrusted executor context " + key, () => {
			const result = plan(
				{ branch: "feature/p1", source_sha: source },
				{ [key]: value },
			);
			assert.equal(result.status, 1);
			assert.equal(result.output.trim(), "PREVIEW_EXECUTOR_UNTRUSTED");
			assert.equal(result.receipt, false);
		});
	}
});
