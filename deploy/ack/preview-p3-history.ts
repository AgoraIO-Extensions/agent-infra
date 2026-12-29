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

function git(end: number, cwd: string, args: string[], input?: number | Buffer) {
	const timeout = Math.floor(end - performance.now());
	assert(timeout > 0, invalid);
	const output = execFileSync("git", ["--no-replace-objects", "-C", cwd, "-c", "core.hooksPath=/dev/null",
		"-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", ...args], {
		env: args.includes("fetch") ? { ...env, GIT_ALLOW_PROTOCOL: "https" } : env,
		timeout, killSignal: "SIGKILL", encoding: "utf8",
		stdio: [typeof input === "number" ? input : input ? "pipe" : "ignore", "pipe", "ignore"],
		input: Buffer.isBuffer(input) ? input : undefined,
	});
	assert(performance.now() < end, invalid);
	return output;
}

// Only the signed-off archive case. Recover the one historical attributes
// object Git's fsck needs from this root's verified stage-zero entry.
const measurement = "0a905be3136871a78e735b236cd98471e159cca1";
const oldAttrs = ["c4a3c33d63be897c7eb71693836d147836574cdd", "1f7549b5c661c1786050fae051c53833611dd012", 52] as const;
const newAttrs = ["35a9f2d5db8cf8af235d9ec8a16c77bf53e4210c", "b4fd318a1795b0f22ced92a8230396f098fc7dc5", 1494] as const;
const original = ".github/workflows/*.lock.yml linguist-generated=true";
function stagedAttributes(end: number, root: string) {
	const run = (...args: string[]) => git(end, root, args);
	assert(run("ls-files", "--stage", "-z", "--", ".gitattributes") ===
		"100644 " + newAttrs[1] + " 0\t.gitattributes\0", invalid);
	assert(run("cat-file", "-t", newAttrs[1]) === "blob\n" &&
		run("cat-file", "-s", newAttrs[1]) === newAttrs[2] + "\n", invalid);
	const bytes = Buffer.from(run("cat-file", "blob", newAttrs[1]));
	assert(bytes.length === newAttrs[2] && bytes.indexOf(10) === oldAttrs[2] &&
		git(end, root, ["hash-object", "-t", "blob", "--stdin"], bytes) === newAttrs[1] + "\n", invalid);
	const first = bytes.subarray(0, oldAttrs[2]);
	assert(first.equals(Buffer.from(original)) &&
		git(end, root, ["hash-object", "-t", "blob", "-w", "--stdin"], first) === oldAttrs[1] + "\n", invalid);
	assert(run("cat-file", "-t", oldAttrs[1]) === "blob\n" && run("cat-file", "-s", oldAttrs[1]) === oldAttrs[2] + "\n" &&
		run("cat-file", "blob", oldAttrs[1]) === original, invalid);
}

function verifyAttributes(end: number, root: string) {
	for (const [anchor, oid] of [oldAttrs, newAttrs]) {
		git(end, root, ["merge-base", "--is-ancestor", anchor, measurement]);
		assert(git(end, root, ["ls-tree", "-z", anchor, "--", ".gitattributes"]) ===
			"100644 blob " + oid + "\t.gitattributes\0", invalid);
	}
	assert(git(end, root, ["ls-tree", "-z", measurement, "--", ".gitattributes"]) ===
		"100644 blob " + newAttrs[1] + "\t.gitattributes\0", invalid);
}

// Preserve the index and working files in both executor roots. Import only
// the raw pack. The destination builds its own index without a promisor.
function install(end: number, root: string, file: string, id: string, merge: string, head: string, software = false) {
	if (software) stagedAttributes(end, root);
	const fd = openSync(file, "r");
	try {
		assert(git(end, root, ["index-pack", "--stdin", "--no-rev-index", "--fsck-objects"], fd) === `pack\t${id}\n`, invalid);
	} finally { closeSync(fd); }
	assert(git(end, root, ["rev-parse", "--is-shallow-repository", merge + "^{commit}", head + "^{commit}"]) ===
		`false\n${merge}\n${head}\n`, invalid);
	if (software) verifyAttributes(end, root);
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
			// The complete H-to-R difference includes .agents/skills/deliver.
			// Transfer their trees in this same pack, never blobs or an old PR ref.
			software ? "--filter=tree:4" : "--filter=tree:2", "--filter=blob:none", "origin",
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
		install(end, root, join(packs, files[0]!), id, executorSha, reviewedHead, software);
		git(end, root, ["update-ref", "HEAD", executorSha, "0".repeat(40)]);
		assert(git(end, root, ["rev-parse", "HEAD"]) === executorSha + "\n", invalid);
		const file = git(end, root, ["rev-parse", "--path-format=absolute", "--git-path", "objects/pack/" + files[0]]).trimEnd();
		source = { file, id, executorSha, reviewedHead, software, end };
	} finally { rmSync(empty, { recursive: true, force: true }); }
}

// Only the bootstrap writer calls both suppliers. The private checkout and
// its children verify their own objects independently of this locator.
let source: { end: number; software: boolean; file: string; id: string; executorSha: string; reviewedHead: string } | undefined;
export function supplyExecutorHistory(root: string, executorSha: string, reviewedHead: string, deadline: number) {
	try {
		const pack = source;
		source = undefined;
		assert(pack && pack.executorSha === executorSha && pack.reviewedHead === reviewedHead, invalid);
		const end = performance.now() + Math.min(20_000, deadline - Date.now());
		install(pack.software ? Math.min(end, pack.end) : end, root, pack.file, pack.id, executorSha, reviewedHead, pack.software);
	} catch { throw new Error(invalid); }
}
