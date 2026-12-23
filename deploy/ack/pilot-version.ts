import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { prefixPattern } from "../release/image-mirror.ts";

export const pilotPrefix = "pilot-input-";
export const pilotNamespace = "agent-infra-deployer";
export const pilotOidcUser = "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
export const pilotMaxBytes = 1024 * 1024;
export const pilotMaxExpandedBytes = 4 * 1024 * 1024;
export const pilotDigest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const pilotSha256 = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const versionPattern = /^pv1-[a-f0-9]{32}$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const prod = ".secrets/prod/";
const required = new Set([
	".helmignore", "Chart.yaml", "values.yaml", "values.schema.json", "values-prod.yaml", "values-generic-chart-prod.yaml",
	"scripts/render-values.mjs", "scripts/template-preflight.mjs",
	"environments/prod/lane.json", "environments/prod/template-preflight.json",
	prod + "material/installation.json", prod + "secrets.json",
	prod + "config/api/configuration.mjs", prod + "config/worker/configuration.mjs",
]);

export function pilotKey(version: string) {
	assert(typeof version === "string" && versionPattern.test(version));
	return pilotPrefix + version;
}

export function pilotBytes(encoded: string) {
	assert(typeof encoded === "string" && encoded && encoded.length <= Math.ceil(pilotMaxBytes / 3) * 4);
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.toString("base64") === encoded);
	return bytes;
}

// JSON.parse alone silently keeps only the final spelling of a duplicate key.
// Count member tokens before accepting a protected plan or reference manifest.
export function pilotJson(text: string) {
	let members = 0;
	const value = JSON.parse(text, (_key, item) => {
		if (item && typeof item === "object" && !Array.isArray(item)) members += Object.keys(item).length;
		return item;
	});
	for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/gu)) {
		if (token[1]) members--;
	}
	assert(members === 0);
	return value;
}

export type PilotSelection = { version: string; sha256: string };
export type PilotBinding = {
	version: string;
	repositorySha256: string;
	helmCommit: string;
	clusterUid: string;
	namespaceUid: string;
	installationId: string;
};

export function checkPilotBinding(value: PilotBinding) {
	const { version, repositorySha256, helmCommit, clusterUid, namespaceUid, installationId } = value;
	pilotKey(version);
	assert(typeof helmCommit === "string" && commit.test(helmCommit) &&
		typeof repositorySha256 === "string" && pilotSha256.test(repositorySha256) &&
		[clusterUid, namespaceUid, installationId].every(item => typeof item === "string" && identifier.test(item)));
	const binding = { version, repositorySha256, helmCommit, clusterUid, namespaceUid, installationId };
	assert(isDeepStrictEqual(value, binding));
	return binding;
}

// The reviewed application commit contains only the opaque version and whole-package digest.
// Resolve the blob from HEAD, never from a mutable workspace file or a branch name.
export function pilotSelection(app: string, expectedCommit: string, approvedMain?: string): PilotSelection {
	try {
		assert(commit.test(expectedCommit));
		const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "-C", app, ...args], {
			env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_GRAFT_FILE: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
			stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 1024,
		}).toString("utf8");
		assert(git("rev-parse", "HEAD").trim() === expectedCommit);
		if (approvedMain !== undefined) {
			assert(commit.test(approvedMain) && git("cat-file", "-t", approvedMain).trim() === "commit");
			const origin = git("config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url");
			assert(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)AgoraIO-Extensions\/agent-infra(?:\.git)?\0$/u.test(origin));
			git("merge-base", "--is-ancestor", expectedCommit, approvedMain);
			git("merge-base", "--is-ancestor", approvedMain, "refs/remotes/origin/main");
		}
		const path = "deploy/ack/pilot-selection.json";
		const row = git("ls-tree", "-z", expectedCommit, "--", path);
		assert(/^100644 blob [a-f0-9]{40}\tdeploy\/ack\/pilot-selection\.json\0$/u.test(row));
		const raw = git("cat-file", "blob", expectedCommit + ":" + path);
		const { version, sha256 } = JSON.parse(raw);
		pilotKey(version);
		assert(typeof sha256 === "string" && pilotSha256.test(sha256) &&
			raw.replace(/\n$/u, "") === JSON.stringify({ version, sha256 }));
		return { version, sha256 };
	} catch { throw new Error("PILOT_SELECTION_INVALID"); }
}

export function pilotRepositorySha256(input: string) {
	assert(typeof input === "string" && /^[\x21-\x7e]+$/u.test(input));
	const host = /^ssh:\/\/git@([a-z0-9.-]+)\/ai\/helm\.git$/u.exec(input)?.[1] ??
		/^git@([a-z0-9.-]+):ai\/helm\.git$/u.exec(input)?.[1];
	assert(host && host.length <= 253 && host.split(".").every(label =>
		/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)));
	return pilotDigest("ssh://git@" + host + "/ai/helm.git");
}

export type PilotReference = [string, string, string];
export type PilotReview = { sha256: string; scopeSha256: string };
const material = /^material\/[\w-][\w.-]*$/u;
const component = /^[\w-][\w.-]*$/u;

function safe(path: string) {
	if (typeof path !== "string" || path.length > 240) return false;
	if (path === ".helmignore") return true;
	if (path.startsWith(".") && !path.startsWith(prod)) return false;
	return path.split("/").every((part, i) => (i === 0 && part === ".secrets") || component.test(part)) &&
		!/^\.secrets\/prod\/(?:(?:release-config|evidence)(?:\/|$)|config\/api\/template-validation-[^/]*\.json$|config\/worker\/execution-capacity-profiles\.json$)/u.test(path);
}

function allowed(path: string, exceptions: Set<string>) {
	if (!safe(path)) return false;
	return required.has(path) || exceptions.has(path) || /^(?:templates|scripts|files)\//u.test(path) ||
		/^environments\/prod\/(?:directory-source\/[\w.-]+|postgres-initialization\.json)$/u.test(path) ||
		/^\.secrets\/prod\/(?:material|config\/(?:api|worker|operations))\/[\w-][\w.-]*$/u.test(path);
}

// Private approval binds the exact logical inventory and every individual use.
// This commitment stays outside the package. Never expose it in a workflow output.
export function pilotScopeDigest(binding: PilotBinding, sha256: string, paths: string[], references: PilotReference[]) {
	assert(pilotSha256.test(sha256) && paths.length <= 1024 && Array.isArray(references) && references.length <= 4096);
	const uses = new Set<string>();
	let exceptionalKeys = 0;
	for (const row of references) {
		assert(Array.isArray(row) && row.length === 3 && row.every(value => typeof value === "string" && value.length <= 240));
		const [item, key, path] = row;
		const use = item + "\0" + key;
		assert(component.test(item) && safe(prod + path) && !uses.has(use));
		// Only a key (never an item or a path) can use the special spelling.
		// Acceptance still requires the exact private (item, key, path) commitment.
		if (!component.test(key)) {
			assert(/^\.[\w-][\w.-]*$/u.test(key) && !material.test(path));
			assert(++exceptionalKeys <= 1);
		}
		uses.add(use);
	}
	const sorted = [...references].sort((a, b) => Buffer.compare(Buffer.from(a.join("\0")), Buffer.from(b.join("\0"))));
	assert(paths.every(safe) && new Set(paths).size === paths.length);
	return pilotDigest(Buffer.concat([
		Buffer.from("pilot-chart-secrets-v1\0"), field(binding.version), field(binding.helmCommit), field(sha256),
		word(paths.length), ...[...paths].sort().map(field), word(sorted.length), ...sorted.flat().map(field),
	]));
}

export function reviewedMaterials(binding: PilotBinding, paths: string[], references: PilotReference[], review: PilotReview) {
	assert(pilotScopeDigest(binding, review.sha256, paths, references) === review.scopeSha256);
	return materialInventory(paths, references);
}

// This validates the shape of an independently supplied inventory. It
// confers no approval, even if the resulting package is self-consistent.
export function materialInventory(paths: string[], references: PilotReference[]) {
	const exceptions = new Set<string>();
	const referenced = new Set<string>();
	for (const [, , relative] of references) {
		const path = prod + relative;
		assert(paths.includes(path));
		referenced.add(path);
		if (!material.test(relative)) exceptions.add(path);
	}
	// No general extension of a directory or material class.
	assert(exceptions.size === 3);
	for (const path of paths) {
		if (path.startsWith(prod + "material/")) assert(required.has(path) || referenced.has(path));
	}
	return exceptions;
}

// This is a ceiling on the protected, per-version list, never a directory expansion.
export function checkPilotPaths(files: string[], aliasTargets: string[], exceptions: Set<string>) {
	assert(Array.isArray(files) && Array.isArray(aliasTargets) && files.length + aliasTargets.length <= 1024);
	const seen = new Set<string>();
	for (const path of [...files, ...aliasTargets]) {
		assert(allowed(path, exceptions) && !seen.has(path.toLowerCase()));
		seen.add(path.toLowerCase());
	}
	for (const path of seen) {
		const parts = path.split("/");
		while (parts.length > 1) {
			parts.pop();
			assert(!seen.has(parts.join("/")));
		}
	}
	assert([...required].every(path => files.includes(path)) && files.some(path => path.startsWith("templates/")) &&
		aliasTargets.every(path => path.startsWith(prod)));
}

export function pilotConfiguration(text: (file: string) => string) {
	const lane = JSON.parse(text("environments/prod/lane.json"));
	const values = parse(text("values-prod.yaml"));
	const material = JSON.parse(text(prod + "material/installation.json"));
	const { installationId, namespaceUid } = material;
	const prefix: string = lane.images.pullPrefix;
	const host = values.ingress.host;
	assert(lane.environment === "prod" && lane.namespace === "agent-infra" && lane.release === "agent-infra" &&
		(lane.helmHistoryNamespace ?? "agent-infra") === "agent-infra" &&
		material.environment === "prod" && material.namespace === "agent-infra" && installationId && namespaceUid &&
		values.postgres.enabled === true && prefixPattern.test(prefix) && !prefix.startsWith("ghcr.io/") &&
		lane.images.pullSecret, "PILOT_INPUTS_INVALID");
	assert(values.ingress.enabled && host && values.publicOrigin === "https://" + host &&
		lane.productionHosts.includes(host) && values.certificates.some((cert: { secretName: string; dnsNames: string[] }) =>
			cert.secretName === values.ingress.tlsSecret && cert.dnsNames.includes(host)), "PILOT_HOST_INVALID");
	const { codex } = JSON.parse(text("environments/prod/template-preflight.json")).templates;
	assert(codex?.modelId && codex.configurationRevision, "PILOT_CODEX_ONLY");
	return { clusterUid: lane.cluster.kubeSystemUid, installationId, namespaceUid, prefix, codex };
}

type Files = Record<string, Buffer>;
function validateFiles(binding: PilotBinding, files: Files, review: PilotReview, aliases: Set<string>) {
	assert(files && typeof files === "object" && !Array.isArray(files));
	let total = 0;
	for (const bytes of Object.values(files)) {
		assert(Buffer.isBuffer(bytes) && bytes.length);
		total += bytes.length;
		assert(total <= pilotMaxExpandedBytes);
	}
	const text = (path: string) => utf8.decode(files[path]!);
	const config = pilotConfiguration(text);
	assert(config.clusterUid === binding.clusterUid && config.installationId === binding.installationId &&
		config.namespaceUid === binding.namespaceUid);
	const { items } = pilotJson(text(prod + "secrets.json"));
	assert(items && typeof items === "object" && !Array.isArray(items));
	const refs: PilotReference[] = [];
	for (const [item, { keys }] of Object.entries(items) as [string, { keys: Record<string,string> }][]) {
		assert(keys && typeof keys === "object" && !Array.isArray(keys));
		for (const [key, file] of Object.entries(keys)) refs.push([item, key, file]);
	}
	const paths = Object.keys(files);
	const exceptions = reviewedMaterials(binding, paths, refs, review);
	checkPilotPaths(paths, [], exceptions);
	for (const path of exceptions) assert(!aliases.has(path));
	for (const [, , path] of refs) assert(material.test(path) || exceptions.has(prod + path));
}

const magic = Buffer.from("pilot-prod-v1\0", "ascii");
function word(n: number) {
	const result = Buffer.alloc(4);
	result.writeUInt32BE(n);
	return result;
}
function field(bytes: Buffer | string) {
	const data = Buffer.from(bytes);
	return Buffer.concat([word(data.length), data]);
}

// Wire encoding is independent of compression libraries, OS, locale and file metadata.
export function encodePilotPackage(binding: PilotBinding, files: Files, aliases: Map<string, Buffer>) {
	const fixed = checkPilotBinding(binding);
	const paths = Object.keys(files).sort();
	const chunks: Buffer[] = [magic, ...Object.values(fixed).map(field), word(paths.length)];
	for (const path of paths) {
		const alias = aliases.get(path);
		chunks.push(field(path), Buffer.of(alias ? 1 : 0));
		if (alias) {
			assert(path.startsWith(prod) && alias.length === 32);
			chunks.push(alias);
		}
		chunks.push(field(files[path]!));
	}
	assert([...aliases.keys()].every(path => Object.hasOwn(files, path)));
	return Buffer.concat(chunks);
}

export function packPilotInput(binding: PilotBinding, files: Files, aliases: Map<string, Buffer>, review: PilotReview) {
	validateFiles(binding, files, review, new Set(aliases.keys()));
	const bytes = encodePilotPackage(binding, files, aliases);
	assert(bytes.length <= pilotMaxBytes && pilotDigest(bytes) === review.sha256);
	return bytes;
}

export function readPilotInput(bytes: Buffer, selection: PilotSelection & PilotReview) {
	assert(bytes.length <= pilotMaxBytes && pilotDigest(bytes) === selection.sha256);
	let offset = 0;
	function take(n: number) {
		assert(n > 0 && n <= bytes.length - offset);
		const result = bytes.subarray(offset, offset + n);
		offset += n;
		return result;
	}
	const count = () => take(4).readUInt32BE();
	const text = () => utf8.decode(take(count()));
	assert(take(magic.length).equals(magic));
	const binding = checkPilotBinding({
		version: text(), repositorySha256: text(), helmCommit: text(),
		clusterUid: text(), namespaceUid: text(), installationId: text(),
	});
	assert(binding.version === selection.version);
	const entries = count();
	assert(entries > 0 && entries <= 1024);
	const files: Files = Object.create(null);
	const aliases = new Set<string>();
	let previous = "";
	for (let i = 0; i < entries; i++) {
		const path = text();
		assert(safe(path) && path > previous);
		previous = path;
		const kind = take(1)[0];
		assert(kind === 0 || (kind === 1 && path.startsWith(prod)));
		if (kind === 1) {
			take(32);
			aliases.add(path);
		}
		files[path] = take(count());
	}
	assert(offset === bytes.length);
	validateFiles(binding, files, selection, aliases);
	return { binding, files };
}
