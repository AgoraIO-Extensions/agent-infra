import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
	configurationArchiveBytes,
	configurationVersionBytes,
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	packageSha256,
	parsePreviewConfigurationPackage,
	previewConfigurationArchivePath,
	previewConfigurationBindingKey,
	previewConfigurationPackageBinding,
	previewConfigurationPackageKey,
	previewConfigurationVersionPath,
	provisionPreviewConfigurationPackage,
	readConfigurationArchive,
	verifyPreviewConfigurationSource,
} from "../deploy/ack/preview-configuration-package.ts";
import { approvedPreviewConfig } from "../deploy/ack/preview-deploy-materials.ts";
import { marker } from "../deploy/ack/preview-input-guards.ts";
import {
	createPreviewOrdinaryDiff,
	ordinaryPackageSnapshot,
	previewOrdinaryDiffPath,
} from "../deploy/ack/preview-ordinary-diff.ts";
import {
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";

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
	assert.throws(() =>
		provisionPreviewConfigurationPackage(changed, kube, {
			version: value.version,
		}),
	);
	const updated = provisionPreviewConfigurationPackage(changed, kube, {
		version: value.version,
		resourceVersion: current.metadata.resourceVersion,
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

// Use the publisher's archive and version encoders, including the source's
// actual compressed bytes. The ordinary record travels inside the archive.
function delivered(source, stage, run, previousRun, previousVersion, change) {
	const {
		package: value,
		binding,
		bytes,
	} = decodePreviewConfigurationPackage(
		source.data[previewConfigurationPackageKey],
	);
	const { [previewOrdinaryDiffPath]: encoded, ...files } = value.files;
	const ordinary = encoded && JSON.parse(Buffer.from(encoded, "base64"));
	files[previewConfigurationArchivePath] = configurationArchiveBytes(
		value,
		bytes,
	).toString("base64");
	files[previewConfigurationVersionPath] = configurationVersionBytes(
		value,
		bytes,
	).toString("base64");
	const { uid, resourceVersion } = source.metadata;
	const record = {
		slot: "p3",
		run: String(run),
		attempt: "1",
		p3Stage: stage,
		previousRun,
		previousAttempt: 1,
		previousVersion,
		commit: binding.sourceSha,
		configurationVersion: binding.version,
		configurationSha256: binding.packageSha256,
		sourceIdentity: { uid, resourceVersion },
		...(ordinary && {
			ordinaryDiffDigest: ordinary.diffDigest,
			ordinarySource: ordinary.previousApply.source,
		}),
	};
	change?.(record, files);
	const packed = gzipSync(JSON.stringify(files));
	return {
		"binding.json": Buffer.from(
			JSON.stringify({ ...record, sha256: packageSha256(packed) }),
		).toString("base64"),
		"inputs.gz": packed.toString("base64"),
	};
}

function ordinarySource(t, now = p3Deadline - 120_000) {
	t.mock.timers.enable({ apis: ["Date"], now });
	const value = base();
	const lane = JSON.parse(
		Buffer.from(value.files["environments/p3/lane.json"], "base64"),
	);
	lane.cluster = { kubeSystemUid: "99999999-9999-4999-8999-999999999999" };
	value.files["environments/p3/lane.json"] = Buffer.from(
		JSON.stringify(lane),
	).toString("base64");
	value.namespaceUid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
	value.files["environments/p3/certificate.json"] = Buffer.from(
		'{"ingress":{"host":"preview.invalid"},"publicOrigin":"https://preview.invalid"}',
	).toString("base64");
	value.files[".secrets/p3/evidence.json"] = Buffer.from(
		JSON.stringify({ namespace: { uid: value.namespaceUid } }),
	).toString("base64");
	value.files["environments/p3/deploy-materials.json"] =
		Buffer.from('{"files":{}}').toString("base64");
	value.files[".secrets/p3/material/installation.json"] = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			environment: "p3",
			namespace: value.namespace,
			installationId: value.installationId,
			namespaceUid: value.namespaceUid,
		}),
	).toString("base64");
	let current = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "p3-input-source",
			namespace: "agent-infra-preview-control",
			uid: "11111111-1111-4111-8111-111111111111",
			resourceVersion: "7",
			annotations: { [marker]: value.installationId },
		},
		data: {
			"helm-repository": "old",
			"helm-deploy-key": "old",
			"known-hosts": "old",
		},
	};
	let writes = 0;
	const deployInput = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "p3-deploy-input",
			namespace: "agent-infra-preview-control",
			uid: "22222222-2222-4222-8222-222222222222",
			resourceVersion: "3",
		},
		data: {},
	};
	const kube = (args, input) => {
		if (args[0] === "get" && args[2] === "p3-deploy-input")
			return JSON.stringify(deployInput);
		if (args[0] === "get") return current ? JSON.stringify(current) : "";
		if (args[0] === "replace") {
			writes++;
			const object = JSON.parse(input);
			assert.equal(object.metadata.uid, current.metadata.uid);
			assert.equal(
				object.metadata.resourceVersion,
				current.metadata.resourceVersion,
			);
			current = {
				...object,
				metadata: {
					...object.metadata,
					uid: "11111111-1111-4111-8111-111111111111",
					resourceVersion: String(Number(current.metadata.resourceVersion) + 1),
				},
			};
			return "secret/p3-input-source";
		}
		throw new Error("unexpected kube call");
	};
	// The first publisher supplied valid gzip bytes with a different compression
	// level. A verifier that repacks the source will lose its actual identity.
	provisionPreviewConfigurationPackage(
		gzipSync(JSON.stringify(value), { level: 1 }),
		kube,
		{ resourceVersion: "7" },
	);
	const before = structuredClone(current);
	const beforePackage = {
		sourceSha: value.sourceSha,
		namespace: value.namespace,
		installationId: value.installationId,
		namespaceUid: value.namespaceUid,
		files: value.files,
	};
	const afterPackage = {
		...beforePackage,
		files: {
			...value.files,
			"values-p3.yaml": Buffer.from("ordinary").toString("base64"),
		},
	};
	const descriptor = createPreviewOrdinaryDiff({
		before: beforePackage,
		after: afterPackage,
		previousApply: {
			run: 42,
			attempt: 1,
			creator: { run: 42, attempt: 1 },
			source: {
				uid: current.metadata.uid,
				resourceVersion: current.metadata.resourceVersion,
			},
			snapshot: ordinaryPackageSnapshot(beforePackage, 9),
		},
		purpose: "ordinary test",
		startsAt: Date.now() - 1000,
		expiresAt: Date.now() + 60_000,
	});
	const next = {
		...value,
		version: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
		files: {
			...afterPackage.files,
			[previewOrdinaryDiffPath]: Buffer.from(
				JSON.stringify(descriptor),
			).toString("base64"),
		},
	};
	const install = (change) =>
		delivered(
			before,
			"install",
			42,
			41,
			"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			change,
		);
	const publish = (candidate, version, call = kube) =>
		provisionPreviewConfigurationPackage(candidate, call, {
			version,
			resourceVersion: current.metadata.resourceVersion,
		});
	return {
		value,
		next,
		lane,
		before,
		deployInput,
		kube,
		install,
		publish,
		get current() {
			return current;
		},
		get writes() {
			return writes;
		},
	};
}

test("ordinary source writes require the selected stage and previous Apply before CAS", (t) => {
	const f = ordinarySource(t);
	const { value, next, deployInput, install, publish } = f;
	assert.throws(
		() => publish(next, value.version),
		/PREVIEW_ORDINARY_STAGE_UNAVAILABLE/,
	);
	assert.equal(f.writes, 1);
	deployInput.data = install();
	publish(next, value.version);
	assert.equal(f.writes, 2);

	deployInput.data = delivered(f.current, "ordinary", 43, 42, value.version);
	const continuation = {
		...next,
		version: "ffffffff-ffff-4fff-8fff-ffffffffffff",
	};
	const dropped = structuredClone(continuation);
	delete dropped.files[previewOrdinaryDiffPath];
	const original = structuredClone(f.current);
	for (const candidate of [dropped, continuation]) {
		assert.throws(
			() => publish(candidate, next.version),
			/PREVIEW_ORDINARY_CONTINUATION_INVALID/,
		);
		assert.equal(
			f.writes,
			2,
			"descriptor removal or replay reached source replace",
		);
		assert.deepEqual(f.current, original);
	}

	const candidate = {
		target: {
			templateId: "codex",
			provider: "codex",
			slot: "p3",
			namespaceUid: value.namespaceUid,
			installationId: value.installationId,
			clusterUid: f.lane.cluster.kubeSystemUid,
		},
		scope: {
			source: p3Application,
			namespace: value.namespace,
			userIds: ["fixture"],
			validUntil: Date.now() + 20_000,
		},
	};
	const codex = {
		...continuation,
		files: {
			...continuation.files,
			"environments/p3/operator/paseo-stdio-candidate.json": Buffer.from(
				JSON.stringify(candidate),
			).toString("base64"),
		},
	};
	const unboundCodex = {
		...codex,
		files: {
			...codex.files,
			"environments/p3/operator/paseo-stdio-candidate.json": Buffer.from(
				JSON.stringify({
					...candidate,
					scope: { ...candidate.scope, source: "0".repeat(40) },
				}),
			).toString("base64"),
		},
	};
	assert.throws(
		() => publish(unboundCodex, next.version),
		/PREVIEW_P3_SEQUENCE_UNVERIFIED/,
	);
	assert.throws(
		() => publish(codex, next.version),
		/PREVIEW_P3_RECOVERY_UNPROVEN/,
	);
	assert.equal(f.writes, 2);

	// A withdrawn label alone cannot authorize a second candidate-free write.
	deployInput.data = delivered(
		f.current,
		"withdraw-codex",
		44,
		43,
		value.version,
	);
	const withdrawal = {
		...continuation,
		version: "11111111-1111-4111-8111-111111111111",
	};
	assert.throws(
		() => publish(withdrawal, next.version),
		/PREVIEW_P3_SEQUENCE_UNVERIFIED/,
	);
	assert.equal(f.writes, 2);

	// Start from a separate, already deployed candidate. No adoption is
	// authorized by this fixture. Its withdrawal keeps the exact descriptor.
	const bytes = encodePreviewConfigurationPackage(codex);
	f.current.data[previewConfigurationPackageKey] = bytes.toString("base64");
	f.current.data[previewConfigurationBindingKey] = configurationVersionBytes(
		codex,
		bytes,
	).toString("base64");
	f.current.metadata.resourceVersion = "10";
	deployInput.data = delivered(f.current, "codex", 44, 43, next.version);
	assert.throws(
		() => publish(withdrawal, codex.version),
		/PREVIEW_P3_SEQUENCE_UNVERIFIED/,
	);
	t.mock.timers.tick(20_000);
	publish(withdrawal, codex.version);
	assert.equal(f.writes, 3);

	deployInput.data = delivered(
		f.current,
		"withdraw-codex",
		41,
		40,
		codex.version,
	);
	assert.throws(
		() => publish(continuation, withdrawal.version),
		/PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/,
	);
	assert.equal(f.writes, 3);
});

test("ordinary CAS compares the delivered archive, version, attempts and actual source before writing", (t) => {
	const f = ordinarySource(t);
	const { value, next, deployInput, install, publish } = f;
	const { uid, resourceVersion } = f.before.metadata;
	for (const override of [
		{ slot: "p2" },
		{ attempt: "2" },
		{ previousAttempt: 2 },
		{ run: "43" },
		{ previousRun: 42 },
		{ sourceIdentity: { uid: "replacement", resourceVersion } },
		{ sourceIdentity: { uid, resourceVersion: "7" } },
		{ commit: "0".repeat(40) },
		{ configurationVersion: next.version },
		{ configurationSha256: "0".repeat(64) },
		{ recovery: {} },
	]) {
		deployInput.data = install((record) => Object.assign(record, override));
		assert.throws(() => publish(next, value.version), /PREVIEW_ORDINARY_/);
	}
	for (const change of [
		(_, files) => {
			files[previewConfigurationArchivePath] =
				configurationArchiveBytes(value).toString("base64");
		},
		(_, files) => {
			delete files[previewConfigurationArchivePath];
		},
		(_, files) => {
			files[previewConfigurationArchivePath] =
				configurationArchiveBytes(next).toString("base64");
		},
		(_, files) => {
			files[previewConfigurationVersionPath] =
				configurationVersionBytes(next).toString("base64");
		},
		(_, files) => {
			files["values-p3.yaml"] = next.files["values-p3.yaml"];
		},
		(_, files) => {
			delete files[".secrets/p3/material/installation.json"];
		},
	]) {
		// Recompute the outer digest after each change. It cannot authorize a
		// different inner archive, version or partial deployment projection.
		deployInput.data = install(change);
		assert.throws(() => publish(next, value.version), /PREVIEW_ORDINARY_/);
	}
	deployInput.data = install();
	deployInput.data["inputs.gz"] = gzipSync("{}").toString("base64");
	assert.throws(
		() => publish(next, value.version),
		/PREVIEW_ORDINARY_STAGE_UNAVAILABLE/,
	);
	assert.equal(f.writes, 1);
	assert.deepEqual(f.current, f.before);
});

test("ordinary CAS rechecks the target and exclusive expiry after the last read", (t) => {
	const f = ordinarySource(t);
	const { value, next, deployInput, install, publish, kube } = f;
	deployInput.data = install();
	for (const change of [
		(target) => {
			target.metadata.uid = "replaced";
		},
		(target) => {
			target.metadata.resourceVersion = "4";
		},
		(target) => {
			target.metadata.deletionTimestamp = "pending";
		},
		(target) => {
			delete target.data["inputs.gz"];
		},
		() => {
			throw new Error("lost read");
		},
	]) {
		let reads = 0;
		const changed = (args, input) => {
			const reply = kube(args, input);
			if (args[2] !== "p3-deploy-input" || ++reads !== 2) return reply;
			const target = JSON.parse(reply);
			change(target);
			return JSON.stringify(target);
		};
		assert.throws(() => publish(next, value.version, changed));
		assert.equal(reads, 2);
		assert.equal(f.writes, 1);
		assert.deepEqual(f.current, f.before);
	}
	let sources = 0;
	const expiresDuringRead = (args, input) => {
		const reply = kube(args, input);
		if (args[2] === "p3-input-source" && ++sources === 2)
			t.mock.timers.tick(60_000);
		return reply;
	};
	assert.throws(
		() => publish(next, value.version, expiresDuringRead),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.equal(f.writes, 1);
	assert.deepEqual(f.current, f.before);
});

test("a competing publisher consumes the original source version only once", (t) => {
	const f = ordinarySource(t);
	f.deployInput.data = f.install();
	let reads = 0;
	const race = (args, input) => {
		if (args[2] === "p3-deploy-input" && ++reads === 2)
			f.publish(f.next, f.value.version);
		return f.kube(args, input);
	};
	assert.throws(
		() => f.publish(f.next, f.value.version, race),
		/PREVIEW_ORDINARY_STAGE_UNAVAILABLE/,
	);
	assert.equal(f.writes, 2);
	assert.equal(
		verifyPreviewConfigurationSource(
			f.kube,
			previewConfigurationPackageBinding(f.next),
		),
		f.before.metadata.uid,
	);
});

test("a lost ordinary reply across midnight and expiry allows readback only", (t) => {
	const f = ordinarySource(t, Date.parse("2026-12-23T23:59:59.000Z"));
	f.deployInput.data = f.install();
	let interrupted = false;
	const lost = (args, input) => {
		if (interrupted) throw new Error("readback interrupted");
		const reply = f.kube(args, input);
		if (args[0] === "replace") {
			interrupted = true;
			t.mock.timers.tick(60_000);
			throw new Error("reply lost");
		}
		return reply;
	};
	assert.throws(
		() => f.publish(f.next, f.value.version, lost),
		/readback interrupted/,
	);
	assert.equal(f.writes, 2);
	assert.equal(
		verifyPreviewConfigurationSource(
			f.kube,
			previewConfigurationPackageBinding(f.next),
		),
		f.before.metadata.uid,
	);
	assert.throws(() => f.publish(f.next, f.value.version));
	assert.equal(f.writes, 2);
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

test("p3 accepts deployment evidence by application SHA and rejects unknown paths or inline material", () => {
	const value = base();
	const data = Buffer.from("{}").toString("base64");
	const prefix = ".secrets/p3/release-config/" + "c".repeat(40);
	const parse = (extra) =>
		parsePreviewConfigurationPackage({
			...value,
			files: { ...value.files, ...extra },
		});
	const additions = {
		".secrets/p3/evidence.json": data,
		".secrets/p3/networkpolicy-config.json": data,
		".secrets/p3/config/api/deployment-identities.json": data,
		".secrets/p3/config/worker/session-capacity.json": data,
		"environments/p3/operator/paseo-stdio-candidate.json": data,
		"environments/p3/browser-acceptance-site.json": data,
		[prefix + "/api/template-validation-pi.json"]: data,
		[prefix + "/worker/execution-capacity-profiles.json"]: data,
	};
	assert.doesNotThrow(() => parse(additions));
	for (const path of [
		".secrets/p3/unregistered.json",
		".secrets/p3/config/api/unregistered.json",
		"environments/p3/unregistered.txt",
		"environments/p3/evidence.json",
		prefix + "/worker/template-validation-pi.json",
		".secrets/p3/config/api/browser-conformance-candidate.json",
		".secrets/p3/same-material",
	]) {
		assert.throws(() => parse({ [path]: data }), path);
	}
	for (const manifest of [
		{ items: {}, token: "unexpected" },
		{ items: { oidc: { keys: {}, token: "unexpected" } } },
		{ items: { oidc: { keys: { clientSecret: "unregistered" } } } },
	])
		assert.throws(() =>
			parse({
				".secrets/p3/secrets.json": Buffer.from(
					JSON.stringify(manifest),
				).toString("base64"),
			}),
		);
});

test("p3 manifests preserve optional boolean keep on material references", () => {
	const path = ".secrets/p3/secrets.json";
	const parse = (keep) => {
		const value = base();
		const oidc = {
			type: "Opaque",
			keep,
			keys: { secret: "material/oidc-client-secret" },
		};
		value.files[path] = Buffer.from(
			JSON.stringify({ items: { oidc } }),
		).toString("base64");
		return parsePreviewConfigurationPackage(value).files[path];
	};
	for (const keep of [undefined, false, true]) {
		const { items } = JSON.parse(Buffer.from(parse(keep), "base64"));
		assert.equal(items.oidc.keep, keep);
	}
	for (const bad of [null, 0, "false", {}]) assert.throws(() => parse(bad));
});

test("manifest role paths require a separately registered material", () => {
	const value = base();
	const client = "config/api/wecom-userid-app.json";
	value.files[".secrets/p3/secrets.json"] = Buffer.from(
		JSON.stringify({ items: { directory: { keys: { client } } } }),
	).toString("base64");
	assert.throws(() => parsePreviewConfigurationPackage(value));
	value.files["environments/p3/deploy-materials.json"] = Buffer.from(
		JSON.stringify({ files: { [client]: "json" } }),
	).toString("base64");
	assert.doesNotThrow(() => parsePreviewConfigurationPackage(value));
});

test("p3 File Exchange admits only referenced configuration public keys", () => {
	const key = (algorithm) =>
		generateKeyPairSync(algorithm).publicKey.export({
			type: "spki",
			format: "pem",
		});
	const publicKey = key("ed25519");
	const name = "file-runtime-custom.pub";
	const parse = ({
		role = "signing",
		file = name,
		declared,
		content = publicKey,
		missing,
	} = {}) => {
		const value = base();
		const api = ".secrets/p3/config/api/";
		const encode = (input) =>
			Buffer.from(JSON.stringify(input)).toString("base64");
		value.files[api + "file-deployment.json"] = encode({
			[role]: { publicKeys: [{ publicKeyFile: "/app/deployment/" + file }] },
		});
		if (!missing)
			value.files[api + file] = Buffer.from(content).toString("base64");
		if (declared)
			value.files["environments/p3/deploy-materials.json"] = encode({
				files: { ["config/api/" + file]: declared },
			});
		return parsePreviewConfigurationPackage(value);
	};
	for (const role of ["signing", "runtime"])
		assert.doesNotThrow(() => parse({ role }));
	assert.doesNotThrow(() => parse({ declared: "pem", missing: true }));
	for (const bad of [
		{ role: "other" },
		{ missing: true },
		{ declared: "pem" },
		{ declared: "text", missing: true },
		{ content: "not a public key" },
		{ content: key("ed448") },
		{ file: "bad.mjs" },
		{ file: "nested/file.pub" },
	])
		assert.throws(() => parse(bad));
});

test("p3 provision checks the real owner-only inbox before contacting the cluster", (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "preview-inbox-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const dir = join(home, ".local", "state", "agent-infra", "private", "inbox");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const write = (d) => {
		const path = join(d, "package.json");
		writeFileSync(path, JSON.stringify(base()), { mode: 0o600 });
		return path;
	};
	const file = write(dir);
	const called = join(home, "called");
	writeFileSync(
		join(home, "kubectl"),
		'#!/bin/sh\n: > "$HOME/called"\nexit 1\n',
		{ mode: 0o700 },
	);
	const attempt = (home, path) => {
		const res = spawnSync(
			process.execPath,
			[
				"deploy/ack/preview-configuration-package.ts",
				"provision",
				"p3",
				path,
				"",
				"7",
			],
			{
				env: {
					HOME: home,
					PATH: home,
					AGENT_INFRA_KUBECONFIG: join(home, "synthetic.config"),
				},
				encoding: "utf8",
				timeout: 15000,
			},
		);
		assert.equal(res.status, 1);
		assert.equal(
			res.stderr.trim(),
			"PREVIEW_CONFIGURATION_PACKAGE_UNAVAILABLE",
		);
	};
	chmodSync(dirname(dir), 0o775);
	attempt(home, file);
	assert.equal(existsSync(called), false);
	chmodSync(dirname(dir), 0o700);
	chmodSync(dir, 0o775);
	attempt(home, file);
	assert.equal(existsSync(called), false);
	chmodSync(dir, 0o700);
	attempt(home, file);
	assert.equal(existsSync(called), true);
	rmSync(called);
	const other = join(home, "other");
	mkdirSync(other, { mode: 0o700 });
	const alt = write(other);
	rmSync(dir, { recursive: true });
	symlinkSync(other, dir, "dir");
	attempt(home, alt);
	assert.equal(existsSync(called), false);
});
