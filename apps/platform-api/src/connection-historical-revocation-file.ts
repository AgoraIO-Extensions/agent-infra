import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";

// Only the child changes cwd, so its relative open stays anchored even if
// another process renames the directory. The parent bounds stalled I/O.
function readReceipt(directory: string, leaf: string): Buffer {
	if (realpathSync(directory) !== directory) throw new Error();
	process.chdir(directory);
	if (process.cwd() !== directory) throw new Error();
	const fd = openSync(
		leaf,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const limit = 8192;
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limit))
			throw new Error();
		const bytes = Buffer.alloc(limit + 1);
		let count = 0;
		while (count < bytes.length) {
			const read = readSync(fd, bytes, count, bytes.length - count, count);
			if (read === 0) break;
			count += read;
		}
		const after = fstatSync(fd, { bigint: true });
		if (
			count > limit ||
			BigInt(count) !== before.size ||
			after.size !== before.size ||
			after.mtimeNs !== before.mtimeNs ||
			after.ctimeNs !== before.ctimeNs
		)
			throw new Error();
		return bytes.subarray(0, count);
	} finally {
		closeSync(fd);
	}
}

try {
	const [directory, leaf] = process.argv.slice(2);
	if (
		!directory ||
		!leaf ||
		!/^chr-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.jws$/.test(
			leaf,
		)
	)
		throw new Error();
	process.stdout.write(readReceipt(directory, leaf));
} catch {
	process.exitCode = 1;
}
