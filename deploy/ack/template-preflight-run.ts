import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
	type BigIntStats, closeSync, constants, fstatSync, lstatSync, mkdirSync,
	openSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

type Run = Readonly<{
	stamp: string;
	runDirectory: string;
	inputDirectory: string;
	evidenceDirectory: string;
	grantPrivateKeyFile: string;
	runtimeServiceTokenFile: string;
	write(file: string, bytes: string | Uint8Array): string;
}>;

type Options = {
	stateRoot?: string;
	environment: string;
	mode: "current" | "retained";
	now?: () => Date;
};

class RunError extends Error {}
const fail = (operation: string) => new RunError(`PREFLIGHT_RUN_${operation}`);
const pathname = (path: string) => typeof path === "string" && isAbsolute(path) && !/[\r\n\0]/u.test(path);
const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const stat = (file: string) => lstatSync(file, { bigint: true });
const sameEntry = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino;
const owner = () => BigInt(process.getuid?.() ?? -1);
const permissions = (entry: BigIntStats) => entry.mode & 0o7777n;

function ensureOutsideGit(directory: string) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	const git = spawnSync("git", ["--no-optional-locks", "-C", directory, "rev-parse", "--is-inside-work-tree", "--is-inside-git-dir"], {
		env: { ...env, LC_ALL: "C", GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" }, encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
	});
	if (git.status === 0) throw fail("INSIDE_WORKTREE");
	if (git.status !== 128 || !/^fatal: not a git repository\b/u.test(git.stderr)) throw fail("INITIALIZATION_FAILED");
}

function privateDirectory(path: string) {
	const entry = stat(path);
	if (!entry.isDirectory() || entry.uid !== owner() || permissions(entry) !== 0o700n || realpathSync(path) !== path)
		throw fail("INITIALIZATION_FAILED");
	return entry;
}

function createPrivateDirectory(path: string, existingAllowed = false) {
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if (!isCode(error, "EEXIST")) throw error;
		if (!existingAllowed) throw fail("EXISTS");
	}
	return privateDirectory(path);
}

function canonicalStateRoot(path: string) {
	const missing: string[] = [];
	let existing = resolve(path);
	for (;;) {
		try {
			if (!stat(existing).isDirectory()) throw fail("INITIALIZATION_FAILED");
			break;
		} catch (error) {
			if (!isCode(error, "ENOENT")) throw error;
			missing.push(basename(existing));
			existing = dirname(existing);
		}
	}
	let root = realpathSync(existing);
	ensureOutsideGit(root);
	for (const component of missing.reverse()) {
		root = join(root, component);
		createPrivateDirectory(root, true);
	}
	return root;
}

function openPrivate(file: string) {
	return openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
}

function temporaryMaterials(inDirectory: () => void) {
	const files: Array<{ path: string; fd: number; entry?: BigIntStats }> = [];
	return {
		write(path: string, bytes: string) {
			inDirectory();
			const fd = openPrivate(path);
			// Keep the descriptor through cleanup so replacing a deleted file cannot reuse its inode.
			const file: typeof files[number] = { path, fd };
			files.push(file);
			const entry = file.entry = fstatSync(fd, { bigint: true });
			if (!entry.isFile() || entry.uid !== owner() || permissions(entry) !== 0o600n)
				throw fail("INITIALIZATION_FAILED");
			writeFileSync(fd, bytes);
			return path;
		},
		dispose() {
			let failed = false;
			for (const { path, fd, entry } of files) {
				try {
					inDirectory();
					// Initialization may fail immediately after the exclusive open.
					const opened = entry ?? fstatSync(fd, { bigint: true });
					if (!opened.isFile() || opened.uid !== owner()) throw fail("CLEANUP_FAILED");
					const live = lstatSync(path, { bigint: true, throwIfNoEntry: false });
					if (!live) continue;
					if (!live.isFile() || live.uid !== owner() || !sameEntry(opened, live)) throw fail("CLEANUP_FAILED");
					unlinkSync(path);
				} catch {
					failed = true;
				} finally {
					try { closeSync(fd); }
					catch { failed = true; }
				}
			}
			if (failed) throw fail("CLEANUP_FAILED");
		},
	};
}

/** Open the private run only after the caller has selected work that actually needs measurement. */
export async function withTemplatePreflightRun<T>(
	{ stateRoot = join(homedir(), ".local", "state", "agent-infra"), environment, mode, now = () => new Date() }: Options,
	work: (run: Run) => T | Promise<T>,
): Promise<T> {
	if (!pathname(stateRoot) || typeof environment !== "string" || !/^[a-z][a-z0-9-]{0,30}$/u.test(environment) ||
		(mode !== "current" && mode !== "retained")) throw fail("INPUT_INVALID");

	let files: ReturnType<typeof temporaryMaterials> | undefined;
	let started = false;
	let active = false;
	let firstFailure: RunError | undefined;
	try {
		const stamp = now().toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
		if (!/^\d{8}T\d{6}Z$/u.test(stamp)) throw fail("INPUT_INVALID");
		const state = canonicalStateRoot(stateRoot);
		const parent = join(state, "template-preflight");
		createPrivateDirectory(parent, true);
		ensureOutsideGit(parent);
		const runDirectory = join(parent, `${environment}-${stamp}${mode === "retained" ? "-retained" : ""}`);
		const runEntry = createPrivateDirectory(runDirectory);
		const inputDirectory = join(runDirectory, "inputs");
		const evidenceDirectory = join(runDirectory, "evidence");
		const inputsEntry = createPrivateDirectory(inputDirectory);
		const evidenceEntry = createPrivateDirectory(evidenceDirectory);
		const confirmRun = () => {
			if (!sameEntry(runEntry, privateDirectory(runDirectory))) throw fail("CLEANUP_FAILED");
		};
		const confirmInputs = () => {
			confirmRun();
			if (!sameEntry(inputsEntry, privateDirectory(inputDirectory))) throw fail("CLEANUP_FAILED");
		};
		files = temporaryMaterials(confirmInputs);
		const write = (file: string, bytes: string | Uint8Array) => {
			try {
				if (!active || !pathname(file)) throw fail("WRITE_FAILED");
				const child = relative(runDirectory, file);
				if (!child || child === ".." || child.startsWith(".." + sep) || isAbsolute(child) ||
					join(runDirectory, child) !== file) throw fail("WRITE_FAILED");
				confirmInputs();
				if (!sameEntry(evidenceEntry, privateDirectory(evidenceDirectory))) throw fail("WRITE_FAILED");
				privateDirectory(dirname(file));
				const fd = openPrivate(file);
				try { writeFileSync(fd, bytes); }
				finally { closeSync(fd); }
				return file;
			} catch { throw fail("WRITE_FAILED"); }
		};
		const grantPrivateKeyFile = files.write(join(inputDirectory, "grant.pem"),
			generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
		const runtimeServiceTokenFile = files.write(join(inputDirectory, "service-token"), randomBytes(32).toString("base64url"));
		started = active = true;
		return await work(Object.freeze({ stamp, runDirectory, inputDirectory, evidenceDirectory,
			grantPrivateKeyFile, runtimeServiceTokenFile, write }));
	} catch (error) {
		firstFailure = error instanceof RunError ? error : fail(started ? "FAILED" : "INITIALIZATION_FAILED");
		throw firstFailure;
	} finally {
		active = false;
		try { files?.dispose(); }
		catch {
			const cleanup = fail("CLEANUP_FAILED");
			if (!firstFailure) throw cleanup;
			throw new RunError(firstFailure.message, { cause: cleanup });
		}
	}
}
