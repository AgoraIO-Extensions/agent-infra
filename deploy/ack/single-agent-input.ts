import assert from "node:assert/strict";
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

const invalid = "SINGLE_AGENT_RELEASE_INPUT_INVALID";
const limit = 1024 * 1024;

export function field(value: unknown, name: string): unknown {
	return value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, name)
		? (value as Record<string, unknown>)[name] : undefined;
}

function contains(root: string, entry: string) {
	const name = relative(root, entry);
	return name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

function sameEntry(left: BigIntStats, right: BigIntStats) {
	return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
		left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function readRegularBytes(path: string, privateFile: boolean) {
	// Open the named entry itself. Resolving it first would allow an overlay to follow a link.
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd, { bigint: true });
		assert(stat.isFile() && stat.size <= limit && (!privateFile ||
			(stat.uid === BigInt(process.getuid?.() ?? -1) && (stat.mode & 0o077n) === 0n && stat.nlink === 1n && realpathSync(path) === path)), invalid);
		const size = Number(stat.size);
		const data = Buffer.alloc(size + 1);
		const length = readSync(fd, data, 0, data.length, 0);
		assert(length === size && sameEntry(stat, lstatSync(path, { bigint: true })), invalid);
		return { stat, bytes: data.subarray(0, length) };
	} finally {
		closeSync(fd);
	}
}

export function readRegular(path: string, privateFile = false) {
	const original = readRegularBytes(path, privateFile);
	return {
		text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: privateFile }).decode(original.bytes),
		confirm: () => {
			const current = readRegularBytes(path, privateFile);
			assert(sameEntry(original.stat, current.stat) && original.bytes.equals(current.bytes), invalid);
		},
	};
}

export function readProtected(root: string, area: string, name: string, privateFile = false) {
	const scope = join(root, area);
	const path = join(scope, name);
	const resolveSource = () => {
		assert(realpathSync(scope) === scope, invalid);
		assert(contains(scope, realpathSync(dirname(path))), invalid);
		const resolved = realpathSync(path);
		assert(contains(scope, resolved) && (!privateFile || resolved === path), invalid);
		return resolved;
	};
	const entry = lstatSync(path, { bigint: true });
	const resolved = resolveSource();
	const file = readRegular(resolved, privateFile);
	const confirmSource = () => {
		assert(resolveSource() === resolved && sameEntry(entry, lstatSync(path, { bigint: true })), invalid);
	};
	confirmSource();
	return {
		text: file.text,
		confirm: () => {
			confirmSource();
			file.confirm();
			confirmSource();
		},
	};
}
