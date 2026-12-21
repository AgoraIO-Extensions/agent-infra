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
import { measurementTupleKey } from "../deploy/ack/preflight-attempts.ts";
import {
	exportSnapshot,
	pack,
	parseStatus,
	preflightCapacityInputSha256,
	restore,
	snapshotAdoptionKeys,
	unpack,
} from "../deploy/ack/preflight-results.ts";
import { measurementBatch } from "./support/preflight-measurement-batch.mjs";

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

function batchStatus(measurementTuples) {
	return JSON.stringify({
		sameInstallation: true,
		current: false,
		retained: false,
		releaseScoped: true,
		capacityInputSha256: capacity,
		files: {},
		protectedToolProtocolVersion: 1,
		measurementTuples,
	});
}

test("protected status preserves all active and retained measurement tuples", async (t) => {
	for (const count of [27, 64, 65, 102, 103, 128]) {
		await t.test(`${count} distinct tuples`, () => {
			const batch = measurementBatch(count, count === 27 ? "acs" : "eci");
			assert.equal(new Set(batch.map(measurementTupleKey)).size, count);
			assert.deepEqual(
				parseStatus(batchStatus(batch)).measurementTuples,
				batch,
			);
		});
	}
	assert.throws(
		() => parseStatus(batchStatus(measurementBatch(129))),
		/invalid preflight status/u,
	);
});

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

test("Codex-only revisions require the Codex proof and carry available same-release sibling adoptions", (t) => {
	const root = rootDir(t);
	const scopedFiles = Object.fromEntries(
		Object.entries(files).filter(
			([key]) =>
				key === evidence ||
				key.includes("codex") ||
				key === "worker/execution-capacity-profiles.json",
		),
	);
	const scoped = { ...snapshot, files: scopedFiles, codexOnly: true };
	assert.deepEqual(unpack(pack(scoped, [])), [scoped]);
	assert.throws(
		() => pack({ ...snapshot, files: scopedFiles }, []),
		/incomplete/u,
	);
	const {
		"evidence/template-validation/codex/candidate.json": _candidate,
		...missing
	} = scopedFiles;
	assert.throws(() => pack({ ...scoped, files: missing }, []), /incomplete/u);
	assert.deepEqual(snapshotAdoptionKeys(scoped), [
		"api/template-validation-codex.json",
	]);
	assert.equal(snapshotAdoptionKeys({ ...scoped, files }).length, 4);
	restore(root, "c".repeat(40), true, snapshot, true);
	assert.throws(
		() =>
			readFileSync(
				join(
					root,
					"release-config",
					"c".repeat(40),
					"api/template-validation-pi.json",
				),
			),
		/ENOENT/u,
	);
	restore(root, source, true, snapshot, true);
	assert.deepEqual(
		readFileSync(
			join(root, "release-config", source, "api/template-validation-pi.json"),
		),
		bytes,
	);
	const legacy = preflightCapacityInputSha256(bytes);
	assert.equal(
		preflightCapacityInputSha256(bytes, { agent: "eci", session: "eci" }),
		legacy,
	);
	const pairs = [
		["acs", "eci"],
		["eci", "acs"],
		["acs", "acs"],
	];
	assert.equal(
		new Set([
			legacy,
			...pairs.map(([agent, session]) =>
				preflightCapacityInputSha256(bytes, { agent, session }),
			),
		]).size,
		4,
	);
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

test("the preview archive retains a single stdio measurement and identical role inputs", () => {
	const bindingFile = "paseo-stdio-candidate-binding.json";
	const candidateKey = "evidence/paseo-stdio/candidate.json";
	const preflightKey = "evidence/paseo-stdio/preflight.json";
	const sha256 = (value) => createHash("sha256").update(value).digest("hex");
	const base64 = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	for (const provider of ["codex", "claude", "opencode", "pi"]) {
		const preflight = {
			templateId: provider,
			provider,
			transport: "paseo-sdk-pod",
			paseoVersion: "0.17.4",
			sessionLayout: "session-sandbox",
		};
		const projected = base64({
			target: preflight,
			scope: { source },
			validation: {
				adoption: {
					provenance: {
						candidateFileSha256: sha256(bytes),
						preflightFileSha256: sha256(JSON.stringify(preflight)),
					},
				},
			},
			preflight: base64(preflight),
			capacity: { conformanceEvidenceHash: sha256(bytes) },
		});
		const scoped = {
			...snapshot,
			files: {
				...files,
				[`api/${bindingFile}`]: projected,
				[`worker/${bindingFile}`]: projected,
				[candidateKey]: bytes.toString("base64"),
				[preflightKey]: base64(preflight),
			},
		};
		assert.deepEqual(unpack(pack(scoped, [])), [scoped]);
		assert.deepEqual(snapshotAdoptionKeys(scoped).slice(-2), [
			`api/${bindingFile}`,
			`worker/${bindingFile}`,
		]);
		for (const [key, wrong] of [
			[`worker/${bindingFile}`, bytes.toString("base64")],
			[candidateKey, base64({ arbitrary: true })],
			[preflightKey, base64({ transport: "paseo-sdk-pod" })],
		]) {
			assert.throws(
				() => pack({ ...scoped, files: { ...scoped.files, [key]: wrong } }, []),
				/Paseo stdio/u,
			);
		}
	}
});
