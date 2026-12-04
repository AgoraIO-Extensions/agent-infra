import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { join, resolve } from "node:path";

const maxFileBytes = 8192;
const maxBundleBytes = 1024 * 1024;
const maxFiles = 4096;
const receiptName =
	/^chr-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.jws$/u;

function checkReceiptName(name: string) {
	if (name.length !== 44 || !receiptName.test(name))
		throw new Error("Invalid historical receipt file name");
}

type BundleInput = Iterable<readonly [name: string, value: unknown]>;

export function validateHistoricalReceiptBundle(input: BundleInput) {
	const files = new Map<string, Buffer>();
	let totalBytes = 0;
	for (const [name, value] of input) {
		checkReceiptName(name);
		if (files.size === maxFiles || files.has(name))
			throw new Error("Invalid historical receipt file count");
		if (
			!(typeof value === "string" || Buffer.isBuffer(value)) ||
			value.length > maxFileBytes
		)
			throw new Error("Invalid historical receipt file size or type");
		const bytes =
			typeof value === "string" ? Buffer.from(value, "utf8") : value;
		const segments = bytes.toString("latin1").split(".");
		if (
			bytes.length > maxFileBytes ||
			segments.length !== 3 ||
			segments.some(
				(segment) =>
					!/^[A-Za-z0-9_-]+$/u.test(segment) ||
					Buffer.from(segment, "base64url").toString("base64url") !== segment,
			)
		)
			throw new Error("Invalid historical receipt serialization");
		totalBytes += bytes.length;
		if (totalBytes > maxBundleBytes)
			throw new Error("Historical receipt bundle is too large");
		files.set(name, bytes);
	}
	if (files.size === 0) throw new Error("Historical receipt bundle is empty");

	const hash = createHash("sha256").update(
		"connection-historical-revocation-bundle-v1\0",
	);
	for (const name of [...files.keys()].sort()) {
		const bytes = files.get(name);
		if (!bytes) throw new Error("Missing historical receipt");
		hash.update(name).update("\0").update(bytes).update("\0");
	}
	return { files, digest: hash.digest("hex") };
}

function readRegularReceipt(path: string) {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd, { bigint: true });
		if (
			!before.isFile() ||
			before.nlink !== 1n ||
			before.size > BigInt(maxFileBytes)
		)
			throw new Error("Invalid historical receipt file");
		const bytes = Buffer.alloc(Number(before.size) + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!count) break;
			offset += count;
		}
		const after = fstatSync(fd, { bigint: true });
		if (
			BigInt(offset) !== before.size ||
			after.size !== before.size ||
			after.mtimeNs !== before.mtimeNs ||
			after.ctimeNs !== before.ctimeNs
		)
			throw new Error("Historical receipt changed while being read");
		return bytes.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

export function readHistoricalReceiptBundle(directory: string) {
	const path = resolve(directory);
	if (realpathSync(path) !== path)
		throw new Error("Invalid historical receipt directory");

	function* readFiles() {
		const entries = opendirSync(path);
		try {
			for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
				checkReceiptName(entry.name);
				if (!entry.isFile()) throw new Error("Invalid historical receipt file");
				yield [entry.name, readRegularReceipt(join(path, entry.name))] as const;
			}
		} finally {
			entries.closeSync();
		}
	}
	return validateHistoricalReceiptBundle(readFiles());
}
