import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	cacheGroupOverflow,
	deriveImageBindings,
	releaseImageDigests,
} from "../deploy/ack/release-image-bindings.ts";
import {
	readBaselineFile,
	syncSecretBaseline,
} from "../deploy/ack/secret-baseline.ts";

const digest = (char) => `sha256:${char.repeat(64)}`;
const templates = ["claude", "codex", "opencode", "pi"];
const deployedDigests = {
	CLAUDE: digest("a"),
	CODEX: digest("b"),
	OPENCODE: digest("c"),
	PI: digest("d"),
	RUNTIME_HOST: digest("e"),
	WORKER: digest("f"),
};
const newDigests = {
	CLAUDE: digest("1"),
	CODEX: digest("2"),
	OPENCODE: digest("3"),
	PI: digest("4"),
	RUNTIME_HOST: digest("5"),
	WORKER: digest("6"),
};
const retained = digest("9");

function apiRow(id, imageDigest) {
	return {
		templateId: id,
		imageDigest,
		driver: `${id}-driver`,
		protocol: "fixture-protocol",
		reasoningLevels: id === "pi" ? ["low"] : [],
		...(id === "codex" ? { transport: "paseo-sdk-pod" } : {}),
	};
}

function workerRow(id, imageDigest) {
	return {
		templateId: id,
		imageDigest,
		imageRepository: `bindings-marker.invalid/agent-runtime-${id}`,
		driver: `${id}-driver`,
		protocol: "fixture-protocol",
		...(id === "codex" ? { transport: "paseo-sdk-pod" } : {}),
	};
}

function bindings(digests = deployedDigests) {
	return {
		registry: {
			endpoint: "https://bindings-marker.invalid",
			imageReferencePrefix: "bindings-marker.invalid",
		},
		digests,
		bindings: {
			api: templates.flatMap((id) => [
				apiRow(id, retained),
				apiRow(id, digests[id.toUpperCase()]),
			]),
			worker: [
				...templates.flatMap((id) => [
					workerRow(id, retained),
					workerRow(id, digests[id.toUpperCase()]),
				]),
				workerRow("worker", digests.WORKER),
			],
		},
		extra: { note: "kept" },
	};
}

const encode = (value) => Buffer.from(JSON.stringify(value));
const parse = (result) => JSON.parse(result.bytes.toString("utf8"));

test("derived image bindings keep the deployed rows and add current rows with the release digests", () => {
	const base = bindings();
	const result = deriveImageBindings(encode(base), newDigests);
	const derived = parse(result);
	assert.deepEqual(derived.digests, newDigests);
	assert.deepEqual(derived.registry, base.registry);
	assert.deepEqual(derived.extra, base.extra);
	assert.deepEqual(Object.keys(derived), Object.keys(base));
	assert.deepEqual(Object.keys(derived.digests), Object.keys(newDigests));
	const copies = (rows, make) => [
		...rows,
		...templates.map((id) => make(id, newDigests[id.toUpperCase()])),
	];
	assert.deepEqual(derived.bindings.api, copies(base.bindings.api, apiRow));
	assert.deepEqual(
		derived.bindings.worker,
		copies(base.bindings.worker, workerRow),
	);
	for (const [role, rows] of Object.entries(derived.bindings))
		for (const row of rows)
			assert.deepEqual(
				Object.keys(row),
				Object.keys(
					(role === "api" ? apiRow : workerRow)(
						row.templateId,
						row.imageDigest,
					),
				),
			);
	assert.deepEqual(result.rows, { api: 12, worker: 13 });
	assert.equal(
		derived.bindings.worker.filter((row) => row.templateId === "worker").length,
		1,
	);
	assert.equal(
		derived.bindings.api.some((row) => row.imageDigest === digest("5")),
		false,
	);
});

test("derived image bindings add no copy for an unchanged template and reproduce the deployed rows", () => {
	const base = bindings();
	const unchanged = { ...newDigests, CODEX: deployedDigests.CODEX };
	const derived = parse(deriveImageBindings(encode(base), unchanged));
	assert.equal(derived.bindings.api.length, 11);
	assert.equal(
		derived.bindings.api.filter((row) => row.templateId === "codex").length,
		2,
	);
	const same = deriveImageBindings(encode(base), deployedDigests);
	assert.deepEqual(parse(same).bindings, base.bindings);
	assert.deepEqual(same.rows, { api: 8, worker: 9 });
});

test("derived image bindings are deterministic bytes ending in a newline", () => {
	const first = deriveImageBindings(encode(bindings()), newDigests);
	const second = deriveImageBindings(
		Buffer.from(JSON.stringify(bindings(), null, "\t")),
		newDigests,
	);
	assert.equal(first.bytes.equals(second.bytes), true);
	assert.equal(first.bytes.toString("utf8").endsWith("}\n"), true);
	assert.equal(
		first.bytes.toString("utf8"),
		`${JSON.stringify(parse(first), null, 2)}\n`,
	);
});

test("an unusable deployed image bindings file fails with a fixed code", () => {
	const base = bindings();
	const cases = [
		Buffer.from("not json"),
		Buffer.from([0xff, 0xfe]),
		encode([]),
		encode({ ...base, digests: undefined }),
		encode({ ...base, digests: { ...deployedDigests, PI: "latest" } }),
		encode({ ...base, digests: { ...deployedDigests, CODEX: undefined } }),
		encode({ ...base, bindings: undefined }),
		encode({ ...base, bindings: { ...base.bindings, api: {} } }),
		encode({ ...base, bindings: { api: base.bindings.api } }),
		encode({ ...base, bindings: { ...base.bindings, worker: [null] } }),
		encode({ ...base, bindings: { ...base.bindings, worker: [[]] } }),
		encode({
			...base,
			bindings: { ...base.bindings, api: [{ imageDigest: retained }] },
		}),
		encode({
			...base,
			bindings: { ...base.bindings, api: [{ templateId: "codex" }] },
		}),
	];
	for (const bytes of cases)
		assert.throws(
			() => deriveImageBindings(bytes, newDigests),
			/^Error: DEPLOY_IMAGE_BINDINGS_BASE_INVALID$/u,
		);
});

test("release image digests map the template, RuntimeHost and Worker receipts", () => {
	const image = (char) => ({ digest: digest(char) });
	const manifests = {
		"platform-amd64": {
			images: {
				web: image("7"),
				platformApi: image("8"),
				platformWorker: image("6"),
			},
		},
		"runtime-host": { images: { runtimeHost: image("5") } },
		"templates-amd64": {
			images: {
				claude: image("1"),
				codex: image("2"),
				opencode: image("3"),
				pi: image("4"),
			},
		},
	};
	assert.deepEqual(releaseImageDigests(manifests), newDigests);
	for (const [name, key] of [
		["platform-amd64", "platformWorker"],
		["runtime-host", "runtimeHost"],
		["templates-amd64", "pi"],
	]) {
		const missing = structuredClone(manifests);
		delete missing[name].images[key];
		assert.throws(
			() => releaseImageDigests(missing),
			/^Error: DEPLOY_RELEASE_INVALID$/u,
		);
	}
	const invalid = structuredClone(manifests);
	invalid["templates-amd64"].images.codex.digest = "sha256:short";
	assert.throws(() => releaseImageDigests(invalid), /DEPLOY_RELEASE_INVALID/u);
});

test("cache group overflow reads only the renderer's two counts", () => {
	// Node prints the throwing source line above an uncaught error.
	const source = `\`CACHE_GROUP_LIMIT_EXCEEDED: ${"$"}{boundTemplates.size} > ${"$"}{maxGroups}\``;
	assert.deepEqual(
		cacheGroupOverflow(
			`file:///render-values.mjs:181\nif (x) throw new Error(${source});\n\nError: CACHE_GROUP_LIMIT_EXCEEDED: 106 > 102\n    at x`,
		),
		{ groups: 106, limit: 102 },
	);
	assert.equal(cacheGroupOverflow(source), undefined);
	assert.equal(
		cacheGroupOverflow("IMAGE_TEMPLATE_BINDINGS_INVALID"),
		undefined,
	);
	assert.equal(
		cacheGroupOverflow("CACHE_GROUP_LIMIT_EXCEEDED: 1234567890 > 102"),
		undefined,
	);
});

test("a baseline file is read from the current or a retained adopted baseline", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "image-bindings-baseline-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	const path = `release-config/${"a".repeat(40)}/image-bindings.json`;
	mkdirSync(join(root, "material"), { recursive: true });
	mkdirSync(join(root, "release-config", "a".repeat(40)), { recursive: true });
	writeFileSync(
		join(root, "secrets.json"),
		JSON.stringify({ items: { example: { keys: { key: "material/key" } } } }),
	);
	writeFileSync(join(root, "material/key"), "A");
	writeFileSync(join(root, path), "first");
	let store;
	const kube = (args, body) => {
		if (args[0] === "get") return store ? JSON.stringify(store) : "";
		store = JSON.parse(body);
		store.metadata.resourceVersion = "1";
		return "";
	};
	const sync = (hashes) =>
		syncSecretBaseline(
			root,
			"fixture",
			kube,
			() => new Set(hashes),
			() => {},
			() => {},
		);
	assert.equal(readBaselineFile("0".repeat(64), path, kube), undefined);
	const first = sync([]);
	writeFileSync(join(root, path), "second");
	const second = sync([first.sha256]);
	assert.equal(
		readBaselineFile(second.sha256, path, kube)?.toString(),
		"second",
	);
	assert.equal(readBaselineFile(first.sha256, path, kube)?.toString(), "first");
	assert.equal(readBaselineFile("0".repeat(64), path, kube), undefined);
	assert.equal(
		readBaselineFile(second.sha256, "release-config/missing.json", kube),
		undefined,
	);
});
