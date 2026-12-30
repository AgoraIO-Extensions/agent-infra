import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, posix } from "node:path";
import { checkPilotPaths, packPilotInput, encodePilotPackage, pilotDigest, pilotScopeDigest, pilotConfiguration, materialInventory, pilotMaxExpandedBytes, checkPilotBinding, reviewedMaterials, type PilotReference, type PilotReview, type PilotBinding } from "../pilot-version.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const secrets = ".secrets/prod/";

// The installer has verified the origin separately. Never use working tree bytes,
// substitutions, lazy fetches, or the current tip as a replacement for the pin.
export function buildPilotInput(root: string, binding: PilotBinding, helmMain: string, files: string[], aliasTargets: string[],
	references: PilotReference[], review: PilotReview) {
	const exceptions = reviewedMaterials(binding, files, references, review);
	const source = originalFiles(root, binding, helmMain, files, aliasTargets, exceptions);
	return packPilotInput(binding, source.values, source.aliases, review);
}

// The pre-selection calculation returns only private commitments. The
// authorization path above still requires an independent H and D up front.
export function measurePilotInput(root: string, binding: PilotBinding, helmMain: string, files: string[], aliasTargets: string[],
	references: PilotReference[], capacity: number) {
	const exceptions = materialInventory(files, references);
	const {values, aliases} = originalFiles(root, binding, helmMain, files, aliasTargets, exceptions);
	const bytes = encodePilotPackage(binding, values, aliases);
	assert(bytes.length <= capacity);
	const sha256 = pilotDigest(bytes);
	const scopeSha256 = pilotScopeDigest(binding, sha256, files, references);
	// Independently parse keys in the fixed source before returning either digest.
	packPilotInput(binding, values, aliases, {sha256, scopeSha256});
	const {prefix} = pilotConfiguration(path => utf8.decode(values[path]!));
	return {sha256, scopeSha256, prefixSha256: pilotDigest(prefix)};
}

export function pilotAliasTarget(path: string, data: Buffer) {
	assert(path.startsWith(secrets) && data.length <= 240);
	const parts = posix.dirname(path).split("/");
	let descending = false;
	for (const part of utf8.decode(data).split("/")) {
		if (part === "..") {
			assert(!descending && parts.length > 2);
			parts.pop();
		} else if (part === ".") {
			assert(!descending);
		} else {
			assert(/^[\w-][\w.-]*$/u.test(part));
			descending = true;
			parts.push(part);
		}
	}
	return parts.join("/");
}

function originalFiles(root: string, binding: PilotBinding, helmMain: string, files: string[], aliasTargets: string[],
	exceptions: Set<string>) {
	checkPilotPaths(files, aliasTargets, exceptions);
	const run = (args: string[], input?: string) => execFileSync("git", ["--no-replace-objects", "-C", dirname(root), ...args], {
		env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_GRAFT_FILE: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
		input, stdio: ["pipe", "pipe", "pipe"], timeout: 30_000, maxBuffer: pilotMaxExpandedBytes * 2,
	});
	const git = (...args: string[]) => run(args);
	const { helmCommit } = checkPilotBinding(binding);
	assert(/^[a-f0-9]{40}$/u.test(helmMain));
	assert(git("rev-parse", "--verify", "refs/remotes/origin/main").toString().trim() === helmMain);
	for (const id of [helmCommit, helmMain]) assert(git("cat-file", "-t", id).toString().trim() === "commit");
	git("merge-base", "--is-ancestor", helmCommit, helmMain);

	const selected = new Set([...files, ...aliasTargets]);
	const tree = git("ls-tree", "-rz", helmCommit, "--", "agent-infra/templates",
		...[...selected].filter(path => !path.startsWith("templates/")).map(path => "agent-infra/" + path));
	const blobs = new Map<string, { mode: string; id: string }>();
	for (const row of utf8.decode(tree).split("\0").filter(Boolean)) {
		const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\tagent-infra\/(.+)$/u.exec(row);
		assert(match && selected.has(match[3]!) && !blobs.has(match[3]!));
		blobs.set(match[3]!, { mode: match[1]!, id: match[2]! });
	}
	assert(blobs.size === selected.size);
	for (const path of exceptions) assert(blobs.get(path)?.mode === "100644");
	const ids = [...new Set([...blobs.values()].map(blob => blob.id))];
	const batch = run(["cat-file", "--batch"], ids.join("\n") + "\n");
	const bytes = new Map<string, Buffer>();
	let offset = 0;
	for (const id of ids) {
		const end = batch.indexOf(10, offset);
		assert(end >= offset && end - offset < 80);
		const header = /^([a-f0-9]{40}) blob ([1-9]\d*)$/u.exec(batch.toString("utf8", offset, end));
		assert(header && header[1] === id);
		offset = end + 1 + Number(header[2]);
		assert(batch[offset] === 10);
		bytes.set(id, batch.subarray(end + 1, offset++));
	}
	assert(offset === batch.length);

	const used = new Set<string>();
	const aliases = new Map<string, Buffer>();
	let expanded = 0;
	function encode(data: Buffer) {
		// Charge aliases before allocating a second copy of a referenced blob.
		expanded += data.length;
		assert(expanded <= pilotMaxExpandedBytes);
		return data;
	}
	function resolveFile(path: string) {
		const blob = blobs.get(path)!;
		const data = bytes.get(blob.id)!;
		if (blob.mode !== "120000") return encode(data);
		const target = pilotAliasTarget(path, data);
		const resolved = blobs.get(target);
		assert(target.startsWith(secrets) && !exceptions.has(target) && resolved && resolved.mode !== "120000");
		used.add(target);
		aliases.set(path, createHash("sha256").update(data).digest());
		return encode(bytes.get(resolved.id)!);
	}
	const values = Object.fromEntries([...files].sort().map(file => [file, resolveFile(file)]));
	assert(aliasTargets.every(file => used.has(file)));
	return {values, aliases};
}
