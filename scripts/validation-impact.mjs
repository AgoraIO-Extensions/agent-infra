import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, posix, resolve } from "node:path";
import { isCheckedMarkdown } from "./markdown-files.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");

const scriptSide = (file) =>
	file.startsWith("scripts/") || file.startsWith(".github/scripts/");
const testModule = (file) => /^tests\/.+\.(?:mjs|cjs|js)$/.test(file);

// importSpecifiers() lists the modules a JavaScript source names: imports,
// re-exports, and import()/require() calls. It returns null when a call's
// argument is not a string literal, since what that call loads is unknown.
export function importSpecifiers(source) {
	// A comment between tokens or escapes in the module name can hide an
	// import from the literal scanner. Do not infer independence in that case.
	if (/\b(?:import|require|from)\s*\/[*/]/.test(source)) return null;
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
	return specifiers.some((name) => /[\\%]/.test(name)) ? null : specifiers;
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
	if (!name || name.startsWith("/") || name.includes(":")) return null;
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
		if (scriptSide(file))
			return {
				pure:
					read(file) !== null &&
					(!checkScript(file) || knownCheckImports(file, read)),
				reaches: true,
			};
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

// Read only files in this checkout. Match the basename as well as imports:
// some tests invoke a CLI in a child process or read its source.
function checkout() {
	const references = new Map();
	const read = (file) => {
		const path = join(repositoryRoot, file);
		if (realpathSync(path) !== path) throw new Error("Symlinked dependency");
		return readFileSync(path, "utf8");
	};
	const importers = (file) => {
		if (references.has(file)) return references.get(file);
		let files;
		try {
			files = execFileSync(
				"git",
				[
					"grep",
					"--untracked",
					"-z",
					"-l",
					"-F",
					"-e",
					posix.basename(file),
					"--",
					".",
					":!*.md",
				],
				{
					cwd: repositoryRoot,
					encoding: "utf8",
					timeout: 30_000,
					stdio: ["ignore", "pipe", "pipe"],
				},
			)
				.split("\0")
				.filter((name) => name && name !== file);
		} catch (error) {
			if (error.status !== 1) throw error;
			files = [];
		}
		references.set(file, files);
		return files;
	};
	return { read, importers };
}

const checkScript = (file) => /^scripts\/checks\/[\w-]+\.mjs$/.test(file);
const runnableTest = (file) => /^tests\/[\w.-]+\.test\.mjs$/.test(file);

// A hook may load an ACK or release module through a helper. Follow the
// entire check graph, including when only the importing test changed.
function knownCheckImports(file, read, checked = new Set()) {
	if (checked.has(file)) return true;
	checked.add(file);
	const source = read(file);
	if (source === null) return false;
	return (
		importSpecifiers(source)?.every((name) => {
			const target = loadTarget(file, name);
			return (
				target === "builtin" ||
				(target === ".github/scripts/pr-gates.mjs" && read(target) !== null) ||
				(checkScript(target) && knownCheckImports(target, read, checked))
			);
		}) === true
	);
}

// Check each input separately. A test of one script cannot cover an
// untested second script just because both occur in the same graph.
function affectedTests(files, graph) {
	const { read, importers } = graph;
	const scriptTest = scriptTestClassifier(graph);
	const tests = new Set();
	for (const input of files) {
		const pending = new Set([input]);
		let covered = false;
		for (const file of pending) {
			if (checkScript(file)) {
				if (!knownCheckImports(file, read)) return null;
			} else if (!scriptTest(file)) return null;
			if (runnableTest(file)) {
				tests.add(file);
				covered = true;
			}
			for (const other of importers(file)) pending.add(other);
		}
		if (!covered) return null;
	}
	return [...tests].sort();
}

const surfaces = [
	["apps/web/", { web: true }, ["web", "agent-runtime-host"]],
	["apps/platform-api/", {}, ["platform-api"]],
	["apps/platform-worker/", { workload: true }, ["platform-worker"]],
	["apps/enterprise-directory-sync/", {}, ["enterprise-directory-sync"]],
	["apps/agents-anywhere-adapter/", {}, ["agents-anywhere-adapter"]],
	[
		"apps/agent-runtime-host/",
		{ runtime: true },
		["agent-runtime-host", "custom-agent-base"],
	],
	[
		"deploy/runtime/",
		{ runtime: true },
		["agent-runtime-host", "custom-agent-base"],
	],
	["deploy/kind/", { workload: true }, []],
	["tests/fixtures/workload/", { workload: true }, []],
];

function globalInput(file) {
	return (
		/^(?:\.github\/workflows|packages)\//.test(file) ||
		/(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|turbo\.json|tsconfig[^/]*\.json|[^/]+\.config\.[^/]+)$/.test(
			file,
		)
	);
}

export function classifyChanges(files, { graph } = {}) {
	if (files.some(globalInput)) return { fullReason: "global input" };
	const impact = {
		source: false,
		web: false,
		runtime: false,
		workload: false,
		markdown: false,
		images: [],
		tests: [],
	};
	const scripts = [];
	const images = new Set();
	let docsOnly = true;
	for (const file of files) {
		if (isCheckedMarkdown(file)) {
			impact.markdown = true;
			// The RuntimeHost image copies installed skills, including SKILL.md.
			if (!file.startsWith("deploy/runtime/skills/")) continue;
		}
		docsOnly = false;
		if (file === "scripts/split-pnpm-deployment.mjs") {
			impact.source = impact.runtime = impact.workload = true;
			for (const image of [
				"agent-runtime-host",
				"custom-agent-base",
				"platform-worker",
			])
				images.add(image);
			continue;
		}
		if (file === "tests/workload-fixture.test.mjs") {
			impact.source = impact.workload = true;
			continue;
		}
		const surface = surfaces.find(([prefix]) => file.startsWith(prefix));
		if (surface) {
			impact.source = true;
			Object.assign(impact, surface[1]);
			for (const image of surface[2]) images.add(image);
		} else if (checkScript(file) || testModule(file)) scripts.push(file);
		else return { fullReason: "unregistered path" };
	}
	if (scripts.length) {
		const tests = affectedTests(scripts, graph ?? checkout());
		if (!tests) return { fullReason: "uncertain script dependencies" };
		// The existing meta shards already include all top-level .test.mjs files.
		if (!impact.source) impact.tests = tests;
	}
	impact.images = [...images];
	return { impact, docsOnly };
}
