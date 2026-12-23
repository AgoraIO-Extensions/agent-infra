import assert from "node:assert/strict";
import { fstatSync, openSync, closeSync, readFileSync, constants, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pilotJson } from "./pilot-version.ts";

// The installer can only locate authority-owned read-only files. A writable
// copy or a parent the installer can replace cannot stand in for an original.
export function authorityText(name: string, root = process.env.PILOT_AUTHORITY_DIR) {
	try {
		assert(root && isAbsolute(root) && realpathSync(root) === root && /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/u.test(name));
		const uid = process.getuid?.();
		assert(uid !== undefined && uid !== 0);
		for (let current = root; ; current = dirname(current)) {
			const stat = lstatSync(current);
			assert(stat.isDirectory() && stat.uid === 0 && !(stat.mode & 0o022));
			if (dirname(current) === current) break;
		}
		const fd = openSync(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			assert(stat.isFile() && stat.uid === 0 && stat.nlink === 1 && !(stat.mode & 0o027) &&
				stat.size > 0 && stat.size <= 1024 * 1024);
			const raw = readFileSync(fd, "utf8");
			assert(Buffer.byteLength(raw) === stat.size && fstatSync(fd).ctimeMs === stat.ctimeMs);
			return raw;
		} finally { closeSync(fd); }
	} catch { throw new Error("PILOT_AUTHORITY_UNAVAILABLE"); }
}

export function readPilotAuthority(name: string, root = process.env.PILOT_AUTHORITY_DIR) {
	try { return pilotJson(authorityText(name, root)); }
	catch { throw new Error("PILOT_AUTHORITY_UNAVAILABLE"); }
}
