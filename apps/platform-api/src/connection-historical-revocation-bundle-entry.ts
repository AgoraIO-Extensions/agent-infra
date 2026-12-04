import {
	lstatSync,
	mkdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { readHistoricalReceiptBundle } from "./connection-historical-revocation-bundle.ts";

function materialize(
	projection: string,
	output: string,
	expectedDigest: string,
) {
	if (expectedDigest.length !== 64 || !/^[a-f0-9]+$/u.test(expectedDigest))
		throw new Error("Invalid expected historical receipt bundle digest");
	// Kubernetes AtomicWriter stores the complete projection one level below
	// ..data. Ignore the per-file links and open regular files in that snapshot.
	const source = resolve(projection);
	if (realpathSync(source) !== source)
		throw new Error("Invalid historical receipt projection");
	const snapshot = readlinkSync(join(source, "..data"));
	if (!/^\.\.\d{4}(?:_\d{2}){5}\.\d{1,10}$/u.test(snapshot))
		throw new Error("Invalid historical receipt projection snapshot");
	const { files, digest } = readHistoricalReceiptBundle(join(source, snapshot));
	if (expectedDigest !== digest)
		throw new Error("Historical receipt bundle digest mismatch");

	const target = resolve(output);
	if (realpathSync(target) !== target)
		throw new Error("Invalid historical receipt output directory");
	const history = join(target, "history");
	if (lstatSync(history, { throwIfNoEntry: false })) {
		if (readHistoricalReceiptBundle(history).digest !== digest)
			throw new Error("Historical receipt output conflicts with the bundle");
		return;
	}

	// This init container is the sole writer of its emptyDir. A restart can
	// discard an interrupted staging directory or reuse a verified publication.
	const staging = join(target, ".history-staging");
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { mode: 0o700 });
	try {
		for (const [name, bytes] of files) {
			writeFileSync(join(staging, name), bytes, { flag: "wx", mode: 0o400 });
		}
		renameSync(staging, history);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

try {
	const args = process.argv.slice(2);
	const [mode, source, output, digest] = args;
	if (mode === "digest" && source && args.length === 2) {
		process.stdout.write(`${readHistoricalReceiptBundle(source).digest}\n`);
	} else if (
		mode === "materialize" &&
		source &&
		output &&
		digest &&
		args.length === 4
	) {
		materialize(source, output, digest);
	} else {
		throw new Error("Invalid historical receipt bundle arguments");
	}
} catch {
	process.stderr.write("Historical receipt bundle operation failed\n");
	process.exitCode = 1;
}
