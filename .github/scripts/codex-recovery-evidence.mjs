import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { recoveryPoint, recoverySnapshot } from "../../packages/agent-runtime/src/codex-native-recovery-evidence.test-support.ts";

const sourcePattern = /^[0-9a-f]{40}$/u;
const sequenceId = /^[1-9][0-9]{0,19}$/u;
const lock = JSON.parse(readFileSync(new URL("../../packages/agent-runtime/src/codex-release.json", import.meta.url), "utf8"));
const pinnedBinarySha256 = lock.artifacts.amd64.executableSha256;

function decodeSnapshots(raw) {
	if (raw === "") return { state: "missing", snapshots: [] };
	if (raw === undefined || Buffer.byteLength(raw) > 32_768)
		return { state: "invalid", snapshots: [] };
	try {
		const progress = { close: 0, crash: 0 };
		const snapshots = raw.trimEnd().split("\n").map((line) => {
			const snapshot = recoverySnapshot.parse(JSON.parse(line));
			if (snapshot.point !== recoveryPoint.options[progress[snapshot.scenario]++]) {
				throw new Error("Snapshot order mismatch");
			}
			return snapshot;
		});
		const complete = Object.values(progress).every((count) => count === recoveryPoint.options.length);
		return { state: complete ? "complete" : "partial", snapshots };
	} catch {
		return { state: "invalid", snapshots: [] };
	}
}

function decodeNative(raw, imageDescription) {
	const image = /^sha256:([0-9a-f]{64}) linux amd64$/u.exec(imageDescription ?? "");
	const hashes = raw?.trim().split("\n") ?? [];
	const binary = hashes[0]?.match(/^([0-9a-f]{64})  \/opt\/codex\/bin\/codex$/u)?.[1];
	const release = hashes[1]?.match(/^([0-9a-f]{64})  \/opt\/codex\/share\/release\.json$/u)?.[1];
	if (!image || !binary || !release || hashes.length !== 2 || "sha256:" + binary !== pinnedBinarySha256) return null;
	return { imageId: "sha256:" + image[1], platform: "linux/amd64", binarySha256: binary, releaseSha256: release };
}

export function createRecoveryReceipt({ expectedSource, actualSource, run, attempt, image, hashes, raw, exitCode }) {
	const source = sourcePattern.test(expectedSource ?? "") ? expectedSource : null;
	const sourceMatched = source !== null && actualSource === source;
	const bound = sourceMatched && sequenceId.test(run ?? "") && sequenceId.test(attempt ?? "");
	const native = bound ? decodeNative(hashes, image) : null;
	const evidence = bound && native ? decodeSnapshots(raw) : { state: "unbound", snapshots: [] };
	const recordedExit = Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : null;
	return {
		schemaVersion: 1,
		source,
		run: sequenceId.test(run ?? "") ? run : null,
		attempt: sequenceId.test(attempt ?? "") ? attempt : null,
		sourceMatched,
		native,
		exitCode: recordedExit,
		result: recordedExit === 0 && evidence.state === "complete" ? "passed" : "failed",
		evidence,
	};
}

function readBounded(path, size) {
	try {
		if (statSync(path).size <= size) return readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return "";
	}
	return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [scratch, archive] = process.argv.slice(2);
	const receipt = createRecoveryReceipt({
		expectedSource: process.env.SOURCE_COMMIT,
		actualSource: process.env.RECOVERY_SOURCE,
		run: process.env.GITHUB_RUN_ID,
		attempt: process.env.GITHUB_RUN_ATTEMPT,
		image: process.env.RECOVERY_IMAGE,
		exitCode: Number(process.env.RECOVERY_EXIT ?? "NaN"),
		hashes: readBounded(join(scratch, "native.sha256"), 1024),
		raw: readBounded(join(scratch, "snapshots.jsonl"), 32_768),
	});
	writeFileSync(join(archive, "recovery.json"), JSON.stringify(receipt, null, 2) + "\n");
	if (receipt.result !== "passed") process.exitCode = 1;
}
