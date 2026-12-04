import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const tokenPattern = /^[\x21-\x7e]{16,4096}$/;

export async function readProtectedCredentialFile(path: string) {
	if (!isAbsolute(path) || resolve(path) !== path) throw new Error();
	const stats = await lstat(path);
	if (
		!stats.isFile() ||
		stats.uid !== process.getuid?.() ||
		(stats.mode & 0o777) !== 0o600 ||
		stats.size < 16 ||
		stats.size > 4096
	)
		throw new Error();
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const openedStats = await file.stat();
		if (
			openedStats.dev !== stats.dev ||
			openedStats.ino !== stats.ino ||
			!openedStats.isFile() ||
			openedStats.uid !== process.getuid?.() ||
			(openedStats.mode & 0o777) !== 0o600 ||
			openedStats.size < 16 ||
			openedStats.size > 4096
		)
			throw new Error();
		const value = (await file.readFile("utf8")) as string;
		if (!tokenPattern.test(value)) throw new Error();
		return value;
	} finally {
		await file.close();
	}
}
