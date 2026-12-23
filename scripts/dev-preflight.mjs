#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { validationScope } from "./validation-scope.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const gitBin = "git";

function runGit(args, options = {}) {
	const output = execFileSync(gitBin, args, {
		cwd: options.cwd ?? repositoryRoot,
		encoding: "utf8",
		stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
		timeout: options.timeout ?? 30_000,
	});
	return output.trim();
}

function fail(message) {
	throw new Error(message);
}

export function refreshMain() {
	runGit(["fetch", "origin", "main:refs/remotes/origin/main"]);
	const sourceSha = runGit(["rev-parse", "refs/remotes/origin/main"]);
	if (!/^[0-9a-f]{40}$/.test(sourceSha))
		fail("origin/main is not an immutable commit SHA");
	return sourceSha;
}

export function verifyWorktree(worktree, sourceSha) {
	const resolvedWorktree = resolve(worktree);
	if (!existsSync(resolvedWorktree))
		fail(`Worktree does not exist: ${resolvedWorktree}`);
	const head = runGit(["rev-parse", "HEAD"], { cwd: resolvedWorktree });
	if (head !== sourceSha)
		fail(`Worktree HEAD ${head} does not match source SHA ${sourceSha}`);
	return { worktree: resolvedWorktree, head, sourceSha };
}

export function createWorktree(worktree, branch) {
	if (!worktree || !branch) fail("Usage: worktree <path> <branch>");
	const sourceSha = refreshMain();
	const resolvedWorktree = resolve(worktree);
	runGit(["worktree", "add", "-b", branch, resolvedWorktree, sourceSha]);
	const verified = verifyWorktree(resolvedWorktree, sourceSha);
	return { baseRef: "origin/main", branch, ...verified };
}

export function validationPlan(files, sourceSha, options = {}) {
	const scope = validationScope({ files, ...options });
	const { impact, docsOnly, fullReason } = scope;
	const required = ["git diff --check"];
	const skipped = [];
	if (impact.markdown) required.push("markdownlint", "markdown-link-check");
	else {
		for (const command of ["markdownlint", "markdown-link-check"])
			skipped.push({ command, reason: "no checked Markdown files changed" });
	}
	if (!docsOnly) {
		if (impact.source || impact.tests.length) required.push("pnpm check");
		if (impact.source) {
			required.push(
				"pnpm check-types",
				"focused tests for changed modules",
				"pnpm build",
				"pnpm smoke",
			);
		} else {
			const reason = impact.tests.length
				? "only independent repository scripts and their tests changed"
				: "no application, package, or test files changed";
			for (const command of ["pnpm check-types", "pnpm build", "pnpm smoke"])
				skipped.push({ command, reason });
			if (impact.tests.length)
				required.push(`node --test ${impact.tests.join(" ")}`);
		}
		skipped.push({ command: "pnpm test:meta", reason: "由 CI 运行" });
		if (fullReason) required.push("workflow policy and actionlint");
		else
			skipped.push({
				command: "workflow policy and actionlint",
				reason: "no workflow or GitHub script changed",
			});
		skipped.push({
			command: "pnpm docker:build",
			reason: impact.source
				? "CI heavy validation builds the affected deployment images on the PR head, required through PR Gate; run it locally only to debug an image"
				: impact.tests.length
					? "only repository scripts and tests changed; image builder stages copy them with the checkout, but no build step runs them and no final image stage copies them"
					: "no deploy, application, package, test, or dependency changes",
		});
	}
	return { sourceSha, ...scope, required, skipped };
}

// nodeVersionMismatch() compares the running Node with the major version the
// repository pins in .node-version; CI runs that version, so local results
// from another one do not count.
export function nodeVersionMismatch(actual, expectedFile) {
	const expected = String(expectedFile ?? "").trim();
	if (!expected || actual.split(".")[0] === expected.split(".")[0]) return null;
	return {
		expected,
		actual,
		fix: `Run local checks on Node ${expected}: put it first on PATH (for example \`fnm use\` or \`nvm use ${expected}\`) and rerun; local results from another major version do not count`,
	};
}

function main() {
	const [action, ...args] = process.argv.slice(2);
	if (action === "worktree") {
		console.log(JSON.stringify(createWorktree(args[0], args[1]), null, 2));
		return;
	}
	if (action === "verify") {
		if (!args[0] || !args[1]) fail("Usage: verify <path> <source-sha>");
		console.log(JSON.stringify(verifyWorktree(args[0], args[1]), null, 2));
		return;
	}
	if (action === "plan") {
		const sourceSha = runGit(["rev-parse", "HEAD"]);
		const plan = validationPlan(args.length ? args : undefined, sourceSha);
		const versionFile = join(repositoryRoot, ".node-version");
		const node = nodeVersionMismatch(
			process.versions.node,
			existsSync(versionFile) ? readFileSync(versionFile, "utf8") : "",
		);
		console.log(JSON.stringify(node ? { ...plan, node } : plan, null, 2));
		if (node)
			console.error(
				`Node ${node.actual} does not match .node-version (${node.expected}). ${node.fix}`,
			);
		return;
	}
	fail("Usage: dev-preflight.mjs <worktree|verify|plan> ...");
}

if (process.argv[1]?.endsWith("/scripts/dev-preflight.mjs")) {
	try {
		main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
