import { spawnSync } from "node:child_process";
import {
	closeSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

export function workspaceCommand(program, args, options = {}) {
	const result = spawnSync(program, args, {
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
		...options,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		const detail = result.stderr?.trim();
		throw new Error(
			`${program} ${args[0]} failed (${result.status ?? result.signal})${detail ? `: ${detail}` : ""}`,
		);
	}
	// Preserve path whitespace and NUL-delimited payloads.
	return result.stdout?.replace(/\n$/, "") ?? "";
}

export function managedCache(configDir) {
	const check = join(configDir, "orca-cache.mjs");
	// Strip one line ending, preserving unexpected extra lines for validation.
	const result = spawnSync(process.execPath, [check, "--check"], {
		encoding: "utf8",
	});
	const cache = result.stdout?.replace(/\n$/, "") ?? "";
	if (result.status !== 0 || !isAbsolute(cache) || /[\r\n]/.test(cache)) {
		throw new Error(
			"Managed cache check failed. Verify orca-cache.mjs and the dedicated disk",
		);
	}
	if (!lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error("Managed cache directory is unavailable");
	}
	return cache;
}

function safeSourcePath(path) {
	return path
		.split("/")
		.every(
			(part) =>
				part &&
				part !== "." &&
				part !== ".." &&
				!/^(\.git|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.codex|\.npmrc|\.netrc|\.env(?:\..*)?|node_modules)$/i.test(
					part,
				) &&
				!/\.(?:pem|key|p12|pfx)$/i.test(part),
		);
}

export function syncSource(root, temp, dev, docker, env) {
	const candidates = workspaceCommand("git", ["ls-files", "--cached", "-z"], {
		cwd: root,
	});
	const files = [];
	for (const path of new Set(candidates.split("\0"))) {
		if (!safeSourcePath(path)) continue;
		const file = join(root, path);
		if (
			lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
			realpathSync(file) === file
		) {
			files.push(path);
		}
	}
	const list = join(temp, "sources");
	const archive = join(temp, "worktree.tar");
	writeFileSync(list, files.map((file) => `${file}\0`).join(""));
	workspaceCommand(
		"tar",
		["-c", "-f", archive, "--no-recursion", "--null", "-T", list],
		{ cwd: root, env },
	);
	const fd = openSync(archive, "r");
	try {
		docker(
			[
				"exec",
				"-i",
				dev,
				"sh",
				"-ec",
				`
incoming=$(mktemp -d)
trap 'rm -rf -- "$incoming"' EXIT
tar --extract --no-same-permissions --file - --directory "$incoming"
rsync -rc --delete --exclude=node_modules --exclude=.turbo --exclude=dist --exclude=routeTree.gen.ts \
  "$incoming/" /workspace/
`,
			],
			{ stdio: [fd, "inherit", "inherit"] },
		);
	} finally {
		closeSync(fd);
	}
}

export function workspaceToolchain(root) {
	const node = readFileSync(join(root, ".node-version"), "utf8").trim();
	const pnpm = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	).packageManager?.match(/^pnpm@(\d+\.\d+\.\d+)$/)?.[1];
	if (!/^\d+(\.\d+){0,2}$/.test(node) || !pnpm) {
		throw new Error("Invalid Node.js or pnpm pin in this worktree");
	}
	return { node, pnpm };
}
