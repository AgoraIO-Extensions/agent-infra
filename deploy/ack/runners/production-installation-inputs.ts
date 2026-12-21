import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProductionValuesOptions } from "../production-render-values.ts";

const roles = ["api", "worker"] as const;
const validationFiles = {
	api: ["codex", "claude", "opencode", "pi"].map(id => `template-validation-${id}.json`),
	worker: ["execution-capacity-profiles.json"],
};
const invalid = "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID";
const changed = "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED";

function contains(root: string, path: string) {
	const local = relative(root, path);
	return local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

function identity(info: BigIntStats) {
	const attributes = [info.dev, info.ino, info.mode, info.uid, info.gid];
	if (!info.isDirectory()) attributes.push(info.size, info.mtimeNs, info.ctimeNs);
	return attributes.join(":");
}

function record(value: unknown): Record<string, unknown> {
	assert(typeof value === "object" && value !== null && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function capture(root: string, sha: string, pending: boolean) {
	assert(realpathSync(root) === root && /^[a-f0-9]{40}$/u.test(sha));
	const entries = new Map<string, string>();
	const contents = new Map<string, string>();
	const remember = (key: string, value: string) => {
		assert(!entries.has(key) || entries.get(key) === value);
		entries.set(key, value);
	};
	const rootInfo = lstatSync(root, { bigint: true });
	assert(rootInfo.isDirectory());
	remember(root, identity(rootInfo));

	// Follow only aliases within the renderer's scope and remember every alias and ancestor used.
	function locate(scope: string, path: string) {
		assert(contains(root, scope) && contains(scope, path));
		const parts = relative(root, path).split(sep);
		let links = 0;
		const resolvedEntries = new Map<string, string>();
		let current = root;
		while (parts.length) {
			const part = parts.shift()!;
			if (!part || part === ".") continue;
			current = join(current, part);
			assert(part !== ".." || contains(scope, current));
			const info = lstatSync(current, { bigint: true, throwIfNoEntry: false });
			if (!info) {
				assert(!lstatSync(path, { throwIfNoEntry: false }));
				remember(path, "");
				return undefined;
			}
			assert(contains(scope, current) || contains(current, scope));
			resolvedEntries.set(current, identity(info));
			if (info.isSymbolicLink()) {
				assert(++links <= 40);
				const destination = readlinkSync(current);
				assert(identity(lstatSync(current, { bigint: true })) === identity(info));
				if (isAbsolute(destination)) {
					assert(destination === scope || destination.startsWith(scope + sep));
					parts.unshift(...destination.slice(root.length + 1).split(sep));
					current = root;
				} else {
					parts.unshift(...destination.split(sep));
					current = dirname(current);
				}
			} else if (parts.length) assert(info.isDirectory());
		}
		assert(contains(scope, current) && realpathSync(path) === current);
		for (const [name, version] of resolvedEntries) remember(name, version);
		const info = lstatSync(current, { bigint: true });
		assert(identity(info) === resolvedEntries.get(current));
		return { path: current, info };
	}

	function bytes(scope: string, path: string) {
		const entry = locate(scope, path);
		assert(entry && entry.info.isFile());
		const fd = openSync(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const expected = identity(entry.info);
			assert(identity(fstatSync(fd, { bigint: true })) === expected);
			const data = readFileSync(fd);
			assert(BigInt(data.length) === entry.info.size && identity(fstatSync(fd, { bigint: true })) === expected &&
				locate(scope, path)?.path === entry.path);
			const digest = createHash("sha256").update(data).digest("hex");
			assert(!contents.has(entry.path) || contents.get(entry.path) === digest);
			contents.set(entry.path, digest);
			return data;
		} finally {
			closeSync(fd);
		}
	}

	function directory(scope: string, path: string, visit: (name: string, data: Buffer) => void) {
		const entry = locate(scope, path);
		if (!entry) return;
		assert(entry.info.isDirectory());
		const names = () => readdirSync(entry.path).filter(name => !name.startsWith(".")).sort();
		const selected = names();
		for (const name of selected) visit(name, bytes(scope, join(path, name)));
		assert(locate(scope, path)?.path === entry.path && isDeepStrictEqual(names(), selected));
	}

	const secrets = join(root, ".secrets/prod");
	const manifest = record(JSON.parse(bytes(secrets, join(secrets, "secrets.json")).toString("utf8")));
	for (const item of Object.values(record(manifest.items))) {
		for (const file of Object.values(record(record(item).keys))) {
			assert(typeof file === "string" && !isAbsolute(file));
			bytes(secrets, resolve(secrets, file));
		}
	}
	bytes(secrets, join(secrets, "material/installation.json"));

	const release = join(secrets, "release-config", sha);
	const scoped = locate(secrets, release);
	if (scoped) assert(scoped.info.isDirectory());
	let needsBindings = false;
	for (const role of roles) {
		directory(secrets, join(secrets, "config", role), (name, data) => {
			if (name === "configuration.mjs" && data.includes("@@IMAGE_")) needsBindings = true;
		});
		if (scoped && !pending)
			for (const name of validationFiles[role]) bytes(secrets, join(release, role, name));
	}
	if (needsBindings)
		bytes(secrets, join(scoped ? release : secrets, "image-bindings.json"));
	directory(secrets, join(secrets, "config/operations"), () => {});
	const directorySource = join(root, "environments/prod/directory-source");
	directory(directorySource, directorySource, () => {});
	return { entries, contents };
}

/** Pin the selected renderer's inputs without executing or retaining their contents. */
export function productionInstallationInputs(root: string, sha: string, { pending = false }: Pick<ProductionValuesOptions, "pending"> = {}) {
	let initial: ReturnType<typeof capture>;
	try { initial = capture(root, sha, pending); } catch { throw new Error(invalid); }
	return () => {
		try { assert(isDeepStrictEqual(capture(root, sha, pending), initial)); } catch { throw new Error(changed); }
	};
}
