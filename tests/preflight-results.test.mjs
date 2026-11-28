import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
	exportSnapshot,
	pack,
	restore,
	unpack,
} from "../deploy/ack/preflight-results.ts";

const source = "a".repeat(40);
const capacity = "b".repeat(64);
const bytes = Buffer.from("{}");
const evidence = `evidence/capacity/${createHash("sha256").update(bytes).digest("hex")}.json`;
const files = Object.fromEntries(
	[
		"worker/execution-capacity-profiles.json",
		evidence,
		...["claude", "codex", "pi", "opencode"].flatMap((id) => [
			`api/template-validation-${id}.json`,
			`evidence/template-validation/${id}/candidate.json`,
			`evidence/template-validation/${id}/preflight.json`,
		]),
	].map((key) => [key, bytes.toString("base64")]),
);
const snapshot = { source, capacity, files };
const rootDir = (t) => {
	const root = mkdtempSync(join(tmpdir(), "preflight-result-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
};

test("store round-trips release-specific results and retains previous capacities for rollback", (t) => {
	const root = rootDir(t);
	const previous = { ...snapshot, capacity: "c".repeat(64) };
	assert.deepEqual(unpack(pack(snapshot, [previous, snapshot])), [
		snapshot,
		previous,
	]);
	restore(root, source, true, snapshot);
	const locations = Object.fromEntries(
		Object.keys(files).map((key) => [
			key,
			key === evidence ? key : `release-config/${source}/${key}`,
		]),
	);
	const status = {
		sameInstallation: true,
		current: true,
		retained: true,
		releaseScoped: true,
		capacityInputSha256: capacity,
		files: locations,
	};
	assert.deepEqual(exportSnapshot(root, source, status), snapshot);
	assert.throws(
		() => exportSnapshot(root, source, { ...status, retained: false }),
		/incomplete/u,
	);
});

test("a same-source and capacity snapshot keeps the active proof until Helm finishes", () => {
	const changed = {
		...snapshot,
		files: {
			...files,
			"api/template-validation-pi.json": Buffer.from("next").toString("base64"),
		},
	};
	assert.deepEqual(unpack(pack(changed, [snapshot], snapshot)), [
		changed,
		snapshot,
	]);
	assert.deepEqual(unpack(pack(snapshot, [changed, snapshot], snapshot)), [
		snapshot,
		changed,
	]);
});

test("the result store refuses unrelated Secret paths, malformed base64 and incomplete snapshots", () => {
	const payload = (f) =>
		gzipSync(JSON.stringify([{ ...snapshot, files: f }])).toString("base64");
	for (const f of [
		{},
		{ ...files, "material/key.json": bytes.toString("base64") },
		{ ...files, [evidence]: "?" },
	]) {
		assert.throws(() => unpack(payload(f)), /preflight result/u);
	}
});

test("restoration verifies the evidence hash and refuses linked destinations", (t) => {
	const root = rootDir(t);
	assert.throws(
		() =>
			restore(root, source, false, {
				...snapshot,
				files: { [evidence]: "eA==" },
			}),
		/corrupt/u,
	);
	const key = "api/template-validation-codex.json";
	const dest = join(root, "config", key);
	mkdirSync(dirname(dest), { recursive: true });
	const other = join(root, "other");
	writeFileSync(other, "private");
	for (const link of [symlinkSync, linkSync]) {
		link(other, dest);
		assert.throws(
			() =>
				restore(root, source, false, {
					...snapshot,
					files: { [key]: files[key] },
				}),
			/file type/u,
		);
		assert.equal(readFileSync(other, "utf8"), "private");
		rmSync(dest);
	}
});
