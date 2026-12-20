import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { previewInputRepositoryHost } from "../preview-input-guards.ts";

const invalid = "RUNNER_INSTALL_REPOSITORY_INVALID";
const changed = "RUNNER_INSTALL_SOURCE_CHANGED";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Kind = "directory" | "file";
type PinnedPath = { path: string; kind: Kind; identity: string };

function identity(stat: BigIntStats, kind: Kind) {
	assert(kind === "directory" ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n && !(stat.mode & 0o022n));
	const common = [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode];
	if (kind === "file") common.push(stat.size, stat.ctimeNs, stat.mtimeNs);
	return common.join(":");
}
function identityAt(path: string, kind: Kind) {
	assert(isAbsolute(path) && realpathSync(path) === path);
	return identity(lstatSync(path, { bigint: true }), kind);
}

function metadata(file: PinnedPath) {
	const fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd, { bigint: true });
		assert(identity(stat, "file") === file.identity && stat.size > 0n && stat.size <= 8192n);
		const bytes = Buffer.alloc(Number(stat.size) + 1);
		const length = readSync(fd, bytes, 0, bytes.length, 0);
		assert(BigInt(length) === stat.size && identity(fstatSync(fd, { bigint: true }), "file") === file.identity &&
			identityAt(file.path, "file") === file.identity);
		const text = utf8.decode(bytes.subarray(0, length)).replace(/\r?\n$/u, "");
		assert(text.length > 0 && !/[\r\n\u0000]/u.test(text));
		return text;
	} finally {
		closeSync(fd);
	}
}

function git(args: string[], input: number | "ignore" = "ignore", allowMissingKey = false) {
	const result = spawnSync("git", args, {
		cwd: "/",
		env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
		stdio: [input, "pipe", "ignore"],
		timeout: 5000,
		maxBuffer: 8192,
	});
	assert(!result.error && (result.status === 0 || (allowMissingKey && result.status === 1 && !result.stdout.length)));
	return utf8.decode(result.stdout);
}

function approvedAddress(local: string | undefined) {
	assert(local);
	const address = local.replace(/^git@([a-z0-9.-]+):ai\/helm\.git$/u, "ssh://git@$1/ai/helm.git");
	assert(!/[\u0000-\u0020\u007f]/u.test(address) && previewInputRepositoryHost(address));
	return address;
}

type LayoutKey = "core.bare" | "core.worktree";
function readConfig(config: PinnedPath, key: LayoutKey | "extensions.worktreeConfig" | "remote.origin.url") {
	const fd = openSync(config.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		assert(identity(fstatSync(fd, { bigint: true }), "file") === config.identity);
		// Give Git the verified descriptor and ask for one key, without following includes or URL rewrites.
		const args = ["config", "--no-includes", "--file", "-", "--null"];
		if (key === "core.bare" || key === "extensions.worktreeConfig") args.push("--type=bool");
		const raw = git([...args, "--get-all", key], fd, key !== "remote.origin.url");
		assert(identity(fstatSync(fd, { bigint: true }), "file") === config.identity);
		if (!raw) return undefined;
		assert(raw.endsWith("\0") && raw.indexOf("\0") === raw.length - 1);
		return raw.slice(0, -1);
	} finally {
		closeSync(fd);
	}
}

/** Resolve the local, approved origin for the two runner actions that install repository material. */
export function installationRepository(deploymentRoot: string) {
	const pinned: PinnedPath[] = [];
	const absent: string[] = [];
	const pin = (path: string, kind: Kind) => {
		const file = { path, kind, identity: identityAt(path, kind) };
		pinned.push(file);
		return file;
	};
	const verify = () => {
		for (const path of absent) assert(!lstatSync(path, { throwIfNoEntry: false }));
		for (const { path, kind, identity } of pinned) assert(identityAt(path, kind) === identity);
	};
	try {
		assert(basename(deploymentRoot) === "agent-infra");
		pin(deploymentRoot, "directory");
		absent.push(join(deploymentRoot, ".git"));
		const checkout = dirname(deploymentRoot);
		pin(checkout, "directory");
		const marker = join(checkout, ".git");
		let gitDir = marker;
		let common = marker;
		if (lstatSync(marker).isDirectory()) {
			pin(marker, "directory");
			absent.push(join(marker, "commondir"));
		} else {
			const markerText = metadata(pin(marker, "file"));
			const pointer = /^gitdir: (.+)$/u.exec(markerText);
			assert(pointer);
			gitDir = resolve(checkout, pointer[1]!);
			pin(gitDir, "directory");
			common = resolve(gitDir, metadata(pin(join(gitDir, "commondir"), "file")));
			assert(dirname(gitDir) === join(common, "worktrees"));
			pin(dirname(gitDir), "directory");
			pin(common, "directory");
			assert(resolve(gitDir, metadata(pin(join(gitDir, "gitdir"), "file"))) === marker);
		}
		const config = pin(join(common, "config"), "file");
		verify();
		assert(git(["rev-parse", "--resolve-git-dir", gitDir]) === gitDir + "\n");
		verify();
		let overlay: PinnedPath | undefined;
		if (readConfig(config, "extensions.worktreeConfig") === "true") {
			const path = join(gitDir, "config.worktree");
			if (lstatSync(path, { throwIfNoEntry: false })) overlay = pin(path, "file");
			else absent.push(path);
		}
		const setting = (key: LayoutKey) => (overlay && readConfig(overlay, key)) ?? readConfig(config, key);
		assert(setting("core.bare") !== "true");
		const worktree = setting("core.worktree");
		assert(worktree === undefined || (worktree.length > 0 && resolve(gitDir, worktree) === checkout));
		const repository = approvedAddress(readConfig(config, "remote.origin.url"));
		verify();
		let stale = false;
		return Object.freeze({
			repository,
			requireUnchanged() {
				try {
					assert(!stale);
					verify();
				} catch {
					stale = true;
					throw new Error(changed);
				}
			},
		});
	} catch {
		throw new Error(invalid);
	}
}
