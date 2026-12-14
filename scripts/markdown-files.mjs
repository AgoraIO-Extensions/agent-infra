import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

const rootGuides = new Set([
	"README.md",
	"AGENTS.md",
	"CODING_STANDARDS.md",
	"CONTEXT.md",
	"GLOSSARY.md",
]);
const excludedDirectory =
	/(?:^|\/)(?:archive|research|node_modules|\.worktrees|\.git)\//;

export function isCheckedMarkdown(file) {
	if (excludedDirectory.test(file)) return false;
	return (
		rootGuides.has(file) ||
		/^(?:\.agents\/skills|\.github|docs|deploy)\/.+\.md$/s.test(file)
	);
}

export function repositoryMarkdownFiles() {
	const root = realpathSync(".");
	const listing = execFileSync(
		"git",
		[
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
			"--",
			"*.md",
		],
		{ cwd: root, encoding: "utf8" },
	);
	return [...new Set(listing.split("\0"))].sort().filter((file) => {
		if (!file || excludedDirectory.test(file)) return false;
		const path = resolve(root, file);
		return (
			lstatSync(path, { throwIfNoEntry: false })?.isFile() &&
			realpathSync(path) === path
		);
	});
}
