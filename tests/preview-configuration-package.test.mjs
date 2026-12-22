import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	configurationArchiveBytes,
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	parsePreviewConfigurationPackage,
	previewConfigurationBindingKey,
	previewConfigurationPackageBinding,
	previewConfigurationPackageKey,
	provisionPreviewConfigurationPackage,
	readConfigurationArchive,
} from "../deploy/ack/preview-configuration-package.ts";
import { approvedPreviewConfig } from "../deploy/ack/preview-deploy-materials.ts";
import { marker } from "../deploy/ack/preview-input-guards.ts";

const base = () => ({
	schemaVersion: 1,
	slot: "p3",
	version: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
	sourceSha: "b".repeat(40),
	namespace: "agent-infra-preview-p3",
	installationId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
	files: {
		"values-p3.yaml": Buffer.from("values").toString("base64"),
		"values-generic-chart-p3.yaml": Buffer.from("generic").toString("base64"),
		"environments/p3/lane.json": Buffer.from(
			JSON.stringify({
				environment: "p3",
				namespace: "agent-infra-preview-p3",
				release: "agent-infra",
			}),
		).toString("base64"),
		".secrets/p3/secrets.json":
			Buffer.from('{"items":{}}\n').toString("base64"),
		".secrets/p3/material/installation.json": Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				environment: "p3",
				namespace: "agent-infra-preview-p3",
				installationId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
			}),
		).toString("base64"),
	},
});

test("p3 configuration packages are canonical, versioned and reject unsafe content", () => {
	const value = base();
	const bytes = encodePreviewConfigurationPackage(value);
	const parsed = parsePreviewConfigurationPackage(bytes.toString("base64"));
	assert.deepEqual(parsed, value);
	assert.equal(
		decodePreviewConfigurationPackage(bytes.toString("base64")).binding
			.packageSha256,
		previewConfigurationPackageBinding(value, bytes).packageSha256,
	);
	assert.deepEqual(
		readConfigurationArchive(configurationArchiveBytes(value, bytes)).package,
		value,
	);
	for (const [name, change] of [
		["wrong slot", { slot: "p2" }],
		[
			"path traversal",
			{ files: { ...value.files, "environments/p3/../p2/lane.json": "eA==" } },
		],
		["script", { files: { ...value.files, "environments/p3/run.sh": "eA==" } }],
		[
			"material content",
			{ files: { ...value.files, ".secrets/p3/material/relay-key": "eA==" } },
		],
		[
			"wrong installation",
			{
				files: {
					...value.files,
					".secrets/p3/material/installation.json": Buffer.from(
						JSON.stringify({
							...JSON.parse(
								Buffer.from(
									value.files[".secrets/p3/material/installation.json"],
									"base64",
								),
							),
							installationId: "dddddddd-dddd-dddd-dddd-dddddddddddd",
						}),
					).toString("base64"),
				},
			},
		],
	])
		assert.throws(
			() => parsePreviewConfigurationPackage({ ...value, ...change }),
			{ name: "AssertionError" },
			name,
		);
});

test("the protected p3 source is conditionally replaced and a stale version is rejected", () => {
	const value = base();
	let current = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "p3-input-source",
			namespace: "agent-infra-preview-control",
			uid: "11111111-1111-1111-1111-111111111111",
			resourceVersion: "7",
			annotations: {
				"agent-infra.agora.io/preview-input-installation": value.installationId,
			},
		},
		data: {
			"helm-repository": "old",
			"helm-deploy-key": "old",
			"known-hosts": "old",
		},
	};
	let nextUid = 0;
	const kube = (args, input) => {
		if (args[0] === "get") return current ? JSON.stringify(current) : "";
		if (args[0] === "create" || args[0] === "replace") {
			const object = JSON.parse(input);
			current = {
				...object,
				metadata: {
					...object.metadata,
					uid: object.metadata.uid ?? `uid-${++nextUid}`,
					resourceVersion: String(
						Number(object.metadata.resourceVersion ?? 0) + 1,
					),
				},
			};
			return "secret/p3-input-source";
		}
		throw new Error("unexpected kube call");
	};
	const first = provisionPreviewConfigurationPackage(
		encodePreviewConfigurationPackage(value),
		kube,
		{
			resourceVersion: "7",
		},
	);
	assert.equal(first.version, value.version);
	const changed = { ...value, version: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" };
	assert.throws(
		() => provisionPreviewConfigurationPackage(changed, kube),
		/AssertionError/,
	);
	const updated = provisionPreviewConfigurationPackage(changed, kube, {
		version: value.version,
	});
	assert.equal(updated.version, changed.version);
	assert.ok(current.data[previewConfigurationPackageKey]);
	assert.ok(current.data[previewConfigurationBindingKey]);
	assert.throws(() =>
		provisionPreviewConfigurationPackage(
			{
				...changed,
				files: {
					...changed.files,
					"values-p3.yaml": Buffer.from("changed").toString("base64"),
				},
			},
			kube,
			{
				version: changed.version,
				resourceVersion: current.metadata.resourceVersion,
			},
		),
	);
});

test("the original installation marker and acceptance fields survive an uncertain CAS write", () => {
	const value = base();
	const original = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "p3-input-source",
			namespace: "agent-infra-preview-control",
			uid: "11111111-1111-1111-1111-111111111111",
			resourceVersion: "7",
			annotations: { [marker]: value.installationId },
		},
		data: {
			"helm-repository": "old",
			"helm-deploy-key": "old",
			"known-hosts": "old",
			"oidc-acceptance.json": Buffer.from("{}").toString("base64"),
		},
	};
	let live = structuredClone(original);
	let reads = 0;
	let writes = 0;
	const kube = (args, input) => {
		if (args[0] === "get") {
			reads++;
			return JSON.stringify(live);
		}
		if (args[0] === "replace") {
			writes++;
			live = {
				...JSON.parse(input),
				metadata: {
					...JSON.parse(input).metadata,
					uid: original.metadata.uid,
					resourceVersion: "8",
				},
			};
			throw new Error("lost response");
		}
		throw new Error("unexpected kube call");
	};
	const result = provisionPreviewConfigurationPackage(value, kube, {
		resourceVersion: "7",
	});
	assert.equal(result.version, value.version);
	assert.equal(reads, 2);
	assert.equal(writes, 1);
	assert.equal(live.metadata.annotations[marker], value.installationId);
	assert.equal(live.data["helm-repository"], undefined);
	assert.equal(
		live.data["oidc-acceptance.json"],
		original.data["oidc-acceptance.json"],
	);
});

test("a missing named source is never created", () => {
	const value = base();
	let writes = 0;
	assert.throws(() =>
		provisionPreviewConfigurationPackage(
			value,
			(args) => {
				if (args[0] === "get") return "";
				writes++;
				return "";
			},
			{ resourceVersion: "7" },
		),
	);
	assert.equal(writes, 0);
});

test("installer material and browser reads reject local configuration drift without Git", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "p3-installer-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const archive = join(dir, "environments/p3/configuration-package.json");
	mkdirSync(dirname(archive), { recursive: true, mode: 0o700 });
	const value = base();
	writeFileSync(archive, configurationArchiveBytes(value), { mode: 0o600 });
	let selected = value;
	const kube = (args) => {
		assert.deepEqual(args, [
			"get",
			"secret",
			"p3-input-source",
			"-n",
			"agent-infra-preview-control",
			"--ignore-not-found",
			"-o",
			"json",
		]);
		return JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: {
				name: "p3-input-source",
				namespace: "agent-infra-preview-control",
				uid: value.installationId,
				resourceVersion: "9",
				annotations: { [marker]: value.installationId },
			},
			data: {
				[previewConfigurationPackageKey]:
					encodePreviewConfigurationPackage(selected).toString("base64"),
				[previewConfigurationBindingKey]: Buffer.from(
					JSON.stringify(previewConfigurationPackageBinding(selected)),
				).toString("base64"),
			},
		});
	};
	const read = () =>
		approvedPreviewConfig("p3", dir, value.sourceSha, false, kube);
	assert.equal(read()("values-p3.yaml").toString(), "values");
	selected = { ...value, version: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" };
	assert.throws(read);
	selected = { ...value, files: { ...value.files, "values-p3.yaml": "eA==" } };
	assert.throws(read);
});
