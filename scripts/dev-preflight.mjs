#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, posix, resolve } from "node:path";

import { isCheckedMarkdown } from "./markdown-files.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const gitBin = "git";

function runGit(args, options = {}) {
	const output = execFileSync(gitBin, args, {
		cwd: options.cwd ?? repositoryRoot,
		encoding: "utf8",
		stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
		timeout: options.timeout ?? 30_000,
	});
	return options.raw ? output : output.trim();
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

const scriptSide = (file) =>
	file.startsWith("scripts/") || file.startsWith(".github/scripts/");
const testModule = (file) => /^tests\/.+\.(?:mjs|cjs|js)$/.test(file);

// importSpecifiers() lists the modules a JavaScript source names: imports,
// re-exports, and import()/require() calls. It returns null when a call's
// argument is not a string literal, since what that call loads is unknown.
export function importSpecifiers(source) {
	const specifiers = [];
	for (const match of source.matchAll(
		/\b(?:from|import)\s*["']([^"'\n]+)["']/g,
	))
		specifiers.push(match[1]);
	const calls = source.match(/\b(?:import|require)\s*\(/g) ?? [];
	const literal = [
		...source.matchAll(
			/\b(?:import|require)\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*[,)]/g,
		),
	];
	if (literal.length < calls.length) return null;
	for (const match of literal) specifiers.push(match[1] ?? match[2]);
	return specifiers;
}

// What `specifier`, named in `file`, loads: "builtin", "external" (a
// third-party package), a repository path, or null for a workspace package,
// a subpath import or a path outside the repository.
function loadTarget(file, specifier) {
	const name = specifier.replace(/[?#].*$/, "");
	if (name.startsWith("node:") || builtinModules.includes(name))
		return "builtin";
	if (name.startsWith(".")) {
		const target = posix.normalize(posix.join(posix.dirname(file), name));
		return target.startsWith("../") ? null : target;
	}
	if (name.startsWith("/") || name.startsWith("#")) return null;
	if (name.startsWith("@agent-infra/")) return null;
	return "external";
}

// scriptTestClassifier() returns a predicate for the tests of the repository
// scripts (#5354): a JavaScript module under tests/ that loads at least one
// file under scripts/ or .github/scripts/ (directly or through another test
// module), and otherwise only Node built-ins, third-party packages and tests/
// modules of the same kind; and that only such tests or scripts load. A
// module that loads a workspace package, apps/, packages/ or deploy/, or that
// an application test loads, is not one. `read(file)` returns a file's text
// or null; `importers(file)` lists the files that may load it.
export function scriptTestClassifier({ read, importers }) {
	const inspected = new Map();
	// { pure, reaches }: whether everything `file` loads stays on the script
	// side, and whether it reaches a script. A cycle counts as pure and
	// decides nothing; `reaches` may then be understated, which only keeps
	// more checks.
	const inspect = (file, active) => {
		if (scriptSide(file)) return { pure: true, reaches: true };
		if (!testModule(file)) return { pure: false, reaches: false };
		if (inspected.has(file)) return inspected.get(file);
		if (active.has(file)) return { pure: true, reaches: false };
		active.add(file);
		const source = read(file);
		const specifiers = source === null ? null : importSpecifiers(source);
		let result = { pure: specifiers !== null, reaches: false };
		for (const specifier of specifiers ?? []) {
			const target = loadTarget(file, specifier);
			if (target === "builtin" || target === "external") continue;
			const inner = target === null ? { pure: false } : inspect(target, active);
			if (!inner.pure) {
				result = { pure: false, reaches: false };
				break;
			}
			if (inner.reaches) result.reaches = true;
		}
		active.delete(file);
		inspected.set(file, result);
		return result;
	};
	const loads = (from, file) => {
		const source = read(from);
		const specifiers = source === null ? null : importSpecifiers(source);
		// Unknown loads may include `file`.
		if (specifiers === null) return true;
		return specifiers.some((specifier) => loadTarget(from, specifier) === file);
	};
	const decided = new Map();
	const isScriptTest = (file, active = new Set()) => {
		if (!testModule(file)) return false;
		if (decided.has(file)) return decided.get(file);
		if (active.has(file)) return true;
		active.add(file);
		const { pure, reaches } = inspect(file, new Set());
		let result = pure && reaches;
		for (const other of result ? importers(file) : []) {
			if (other === file || !loads(other, file)) continue;
			if (!scriptSide(other) && !isScriptTest(other, active)) {
				result = false;
				break;
			}
		}
		active.delete(file);
		decided.set(file, result);
		return result;
	};
	return (file) => isScriptTest(file);
}

// The classifier over this checkout: files as they are in the working tree,
// importers found by name among tracked and untracked files.
function checkoutScriptTests() {
	const read = (file) => {
		try {
			return readFileSync(join(repositoryRoot, file), "utf8");
		} catch {
			return null;
		}
	};
	const importers = (file) => {
		const stem = posix.basename(file).replace(/\.[^.]+$/, "");
		try {
			return runGit([
				"grep",
				"--untracked",
				"-l",
				"-F",
				"-e",
				stem,
				"--",
				"apps",
				"packages",
				"tests",
				"scripts",
				".github/scripts",
				"deploy",
			])
				.split("\n")
				.filter((name) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name));
		} catch (error) {
			// git grep exits 1 when nothing matches.
			if (error?.status === 1) return [];
			throw error;
		}
	};
	return scriptTestClassifier({ read, importers });
}

function changedFiles(base) {
	const changeSources = [
		["diff", "--name-only", `${base}...HEAD`],
		["diff", "--name-only"],
		["diff", "--name-only", "--cached"],
		["ls-files", "--others", "--exclude-standard"],
	];
	const names = changeSources.flatMap((args) =>
		runGit([...args, "-z"], { raw: true })
			.split("\0")
			.filter(Boolean),
	);
	return [...new Set(names)];
}

export function validationPlan(files, sourceSha, options = {}) {
	const names = [...files];
	let classifier = options.scriptTest;
	const scriptTest = (file) => {
		classifier ??= checkoutScriptTests();
		return classifier(file);
	};
	const docsOnly = names.length > 0 && names.every(isCheckedMarkdown);
	const markdownChanged = names.some(isCheckedMarkdown);
	const workflowChanged = names.some(
		(file) =>
			file.startsWith(".github/workflows/") ||
			file.startsWith(".github/scripts/"),
	);
	// Tests of the repository scripts (see scriptTestClassifier) go with the
	// scripts: no workspace build, type check or smoke entry loads them, and
	// although the image builder stages copy them with the whole checkout, no
	// build step runs them and no final image stage copies them.
	const codeChanged = names.some(
		(file) => /^(apps|packages|tests)\//.test(file) && !scriptTest(file),
	);
	const scriptChanged = names.some(
		(file) => file.startsWith("scripts/") || scriptTest(file),
	);
	const dependencyChanged = names.some((file) =>
		/(^|\/)(package\.json|pnpm-lock\.yaml|turbo\.json)$/.test(file),
	);
	const deployChanged = names.some(
		(file) =>
			!isCheckedMarkdown(file) &&
			/^(deploy|docker-compose\.ya?ml|Dockerfile)/.test(file),
	);
	const required = new Set(["git diff --check"]);
	const skipped = [];
	if (markdownChanged) {
		required.add("markdownlint");
		required.add("markdown-link-check");
	} else {
		for (const command of ["markdownlint", "markdown-link-check"]) {
			skipped.push({
				command,
				reason: "no checked Markdown files changed",
			});
		}
	}
	if (!docsOnly) {
		if (codeChanged || dependencyChanged) {
			required.add("pnpm check");
			required.add("pnpm check-types");
			required.add("focused tests for changed modules");
			required.add("pnpm build");
			required.add("pnpm smoke");
		} else {
			const reason = scriptChanged
				? "only repository scripts and tests that load nothing but them changed; no workspace build, type check or smoke entry loads them"
				: "no application, package, or test files changed";
			for (const command of ["pnpm check-types", "pnpm build", "pnpm smoke"])
				skipped.push({ command, reason });
			if (scriptChanged) {
				required.add("pnpm check");
				required.add("focused tests for changed modules");
			}
		}
		if (codeChanged || scriptChanged)
			skipped.push({
				command: "pnpm test:meta",
				reason: "由 CI 运行",
			});
		else
			skipped.push({
				command: "pnpm test:meta",
				reason: "no test or repository script changed",
			});
		if (workflowChanged) required.add("workflow policy and actionlint");
		else
			skipped.push({
				command: "workflow policy and actionlint",
				reason: "no workflow or GitHub script changed",
			});
		// Deployment images are built in CI: CI heavy validation builds the
		// images a change affects on the PR head ("Build deployment images",
		// deploy/release/ci-image-build.mjs), and PR Gate requires it (#5411).
		// The local command only helps to debug an image.
		skipped.push({
			command: "pnpm docker:build",
			reason:
				deployChanged || codeChanged || dependencyChanged
					? "CI heavy validation builds the affected deployment images on the PR head, required through PR Gate; run it locally only to debug an image"
					: scriptChanged
						? "only repository scripts and tests that load nothing but them changed; image builder stages copy them with the checkout, but no build step runs them and no final image stage copies them"
						: "no deploy, application, package, test, or dependency changes",
		});
	}
	return { sourceSha, files: names, required: [...required], skipped };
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
		const plan = validationPlan(
			args.length ? args : changedFiles("origin/main"),
			sourceSha,
		);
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
