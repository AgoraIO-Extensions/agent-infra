import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repository = "https://github.com/AgoraIO-Extensions/agent-infra.git";
const invalid = "PREVIEW_P3_SCOPE_UNVERIFIED";
const env = {
	PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_GRAFT_FILE: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
};

function git(end: number, cwd: string, args: string[], input?: number) {
	const timeout = Math.floor(end - performance.now());
	assert(timeout > 0, invalid);
	const output = execFileSync("git", ["--no-replace-objects", "-C", cwd, "-c", "core.hooksPath=/dev/null",
		"-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", ...args], {
		env: args.includes("fetch") ? { ...env, GIT_ALLOW_PROTOCOL: "https" } : env,
		timeout, killSignal: "SIGKILL", stdio: [input ?? "ignore", "pipe", "ignore"], encoding: "utf8",
	});
	assert(performance.now() < end, invalid);
	return output;
}

// Preserve the index and working files in both executor roots. Import only
// the raw pack. The destination builds its own index without a promisor.
function install(end: number, root: string, file: string, id: string, merge: string, head: string) {
	const fd = openSync(file, "r");
	try {
		assert(git(end, root, ["index-pack", "--stdin", "--no-rev-index", "--fsck-objects"], fd) === `pack\t${id}\n`, invalid);
	} finally { closeSync(fd); }
	assert(git(end, root, ["rev-parse", "--is-shallow-repository", merge + "^{commit}", head + "^{commit}"]) ===
		`false\n${merge}\n${head}\n`, invalid);
	git(end, root, ["diff-index", "--cached", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", merge, "--"]);
}

// The archive contains no commit ancestry. Resolve the two refs in a fresh
// bare repo so a reconstructed HEAD cannot suppress traversal of its parents.
// Precheck, publish and Apply each locate the second ref from their own PR
// response in their own archive. Only Apply also opens a second checkout.
export function supplyApplyHistory(executorSha: string, reviewedHead: string, prNumber: number, end: number, software = false): void {
	source = undefined;
	assert([executorSha, reviewedHead].every(id => /^[a-f0-9]{40}$/u.test(id)) &&
		Number.isSafeInteger(prNumber) && prNumber > 0 && Number.isFinite(end) && end > performance.now(), invalid);
	const root = join(import.meta.dirname, "../..");
	const empty = mkdtempSync(join(tmpdir(), "preview-history-"));
	try {
		git(end, empty, ["init", "--bare", "--quiet", "--template="]);
		git(end, empty, ["remote", "add", "origin", repository]);
		git(end, empty, ["-c", "protocol.version=2", "-c", "http.followRedirects=false", "-c", "fetch.unpackLimit=1",
			"fetch", "--quiet", "--no-auto-maintenance", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
			// The combined change includes deploy/ack and scripts/dev-agents.
			// Transfer their trees in this same pack, never blobs or an old PR ref.
			software ? "--filter=tree:3" : "--filter=tree:2", "--filter=blob:none", "origin",
			"refs/heads/main:refs/check/merge", `refs/pull/${prNumber}/head:refs/check/head`]);
		assert(git(end, empty, ["rev-parse", "--is-shallow-repository", "refs/check/merge", "refs/check/head"]) ===
			`false\n${executorSha}\n${reviewedHead}\n`, invalid);
		// A server can silently ignore a filter. Never install a full clone or
		// promote a promisor remote into either executor.
		const kinds = new Set(git(end, empty, ["cat-file", "--batch-all-objects", "--unordered", "--batch-check=%(objecttype)"]).trim().split("\n"));
		assert(kinds.size === 2 && kinds.has("commit") && kinds.has("tree"), invalid);
		const packs = join(empty, "objects/pack");
		const files = readdirSync(packs).filter(name => name.endsWith(".pack"));
		const id = files.length === 1 && /^pack-([a-f0-9]{40})\.pack$/u.exec(files[0]!)?.[1];
		assert(id, invalid);
		install(end, root, join(packs, files[0]!), id, executorSha, reviewedHead);
		git(end, root, ["update-ref", "HEAD", executorSha, "0".repeat(40)]);
		assert(git(end, root, ["rev-parse", "HEAD"]) === executorSha + "\n", invalid);
		const file = git(end, root, ["rev-parse", "--path-format=absolute", "--git-path", "objects/pack/" + files[0]]).trimEnd();
		source = { file, id, executorSha, reviewedHead };
	} finally { rmSync(empty, { recursive: true, force: true }); }
}

// Only the bootstrap writer calls both suppliers. The private checkout and
// its children verify their own objects independently of this locator.
let source: { file: string; id: string; executorSha: string; reviewedHead: string } | undefined;
export function supplyExecutorHistory(root: string, executorSha: string, reviewedHead: string, deadline: number) {
	try {
		const pack = source;
		source = undefined;
		assert(pack && pack.executorSha === executorSha && pack.reviewedHead === reviewedHead, invalid);
		const end = performance.now() + Math.min(20_000, deadline - Date.now());
		install(end, root, pack.file, pack.id, executorSha, reviewedHead);
	} catch { throw new Error(invalid); }
}
