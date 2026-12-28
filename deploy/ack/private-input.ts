import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

export async function privateBytes(file: string) {
	assert(isAbsolute(file));
	const handle = await open(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = await handle.stat();
		assert(
			stat.isFile() &&
				stat.uid === process.getuid?.() &&
				(stat.mode & 0o077) === 0 &&
				stat.size <= 1024 * 1024,
		);
		const bytes = Buffer.alloc(1024 * 1024 + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		assert(bytesRead <= 1024 * 1024 && bytesRead === stat.size);
		return bytes.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

// For a final check immediately before a synchronous cluster mutation.
export function privateBytesSync(file: string, original?: Stats) {
	assert(isAbsolute(file));
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		const sameFile = (current: Stats) => {
			if (original) assert(current.nlink === 1 && current.dev === original.dev && current.ino === original.ino &&
				current.size === original.size && current.ctimeMs === original.ctimeMs && current.mtimeMs === original.mtimeMs);
		};
		sameFile(stat);
		assert(stat.isFile() && stat.uid === process.getuid?.() &&
			(stat.mode & 0o077) === 0 && stat.size <= 1024 * 1024);
		const bytes = Buffer.alloc(1024 * 1024 + 1);
		const bytesRead = readSync(fd, bytes, 0, bytes.length, 0);
		assert(bytesRead <= 1024 * 1024 && bytesRead === stat.size);
		if (original) sameFile(fstatSync(fd));
		return bytes.subarray(0, bytesRead);
	} finally {
		closeSync(fd);
	}
}

export async function privateJson(file: string) {
	return JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(await privateBytes(file)),
	);
}


export const runtimeInputsHashAnnotation = "agent-infra.agora.io/runtime-inputs-hash";

export function hashRuntimeInputsSecret(data: Record<string, string> | undefined) {
	return createHash("sha256")
		.update(JSON.stringify(Object.entries(data ?? {}).sort(([a], [b]) => a.localeCompare(b))))
		.digest("hex");
}
