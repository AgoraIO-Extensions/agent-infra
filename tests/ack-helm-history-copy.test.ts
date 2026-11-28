import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import { copyHistory } from "../deploy/ack/copy-helm-history.ts";

const target = {
	release: "fixture",
	workloadNamespace: "123",
	historyNamespace: "true",
};
const first = "sh.helm.release.v1.fixture.v1";
const synthetic = "only-in-synthetic-release";
const metadata = {
	name: first,
	uid: "record-uid",
	resourceVersion: "10",
	namespace: "123",
	labels: { owner: "helm", name: "fixture", version: "1", status: "failed" },
};
const documents = [
	{
		apiVersion: "v1",
		kind: "Secret",
		metadata: { name: "operations-hash" },
		data: { token: synthetic },
	},
	{
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: { name: "outside", namespace: "elsewhere" },
	},
	{
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			name: "pool",
			annotations: {
				"meta.helm.sh/release-namespace": "123",
				"meta.helm.sh/release-name": "fixture",
			},
		},
	},
];
const release = {
	name: "fixture",
	namespace: "123",
	version: 1,
	info: { status: "failed" },
	chart: { metadata: { name: "fixture" } },
	config: { sampled: synthetic },
	manifest: documents.map((x) => JSON.stringify(x)).join("\n---\n"),
	hooks: [
		{
			path: "chart/migrate",
			last_run: { phase: "Succeeded" },
			manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: hook}\n",
		},
	],
};
const encode = (value: unknown) =>
	Buffer.from(Buffer.from(JSON.stringify(value)).toString("base64")).toString(
		"base64",
	);
const record = {
	apiVersion: "v1",
	kind: "Secret",
	type: "helm.sh/release.v1",
	metadata,
	data: { release: encode(release) },
};

function fixture() {
	const source = structuredClone(record);
	const copies = new Map<string, typeof record>();
	const writes: string[] = [];
	function kubectl(args: string[], input?: string) {
		const path = args.join(" ");
		if (path.includes("--raw=/api/v1"))
			return JSON.stringify({
				groupVersion: "v1",
				resources: [
					{ name: "namespaces", kind: "Namespace", namespaced: false },
					{ name: "secrets", kind: "Secret", namespaced: true },
					{ name: "configmaps", kind: "ConfigMap", namespaced: true },
					{ name: "namespaces/status", kind: "Namespace", namespaced: true },
				],
			});
		if (args[1] === "namespace")
			return JSON.stringify({
				metadata: { name: args[2], uid: `uid-${args[2]}` },
			});
		const old = args[1] === "123";
		if (args[3] === "secrets")
			return (old ? [first] : [...copies.keys()])
				.map((n) => `secret/${n}`)
				.join("\n");
		if (args[2] === "get" && args[3] === "secret")
			return JSON.stringify(old ? source : copies.get(args[4]));
		const received = JSON.parse(input ?? "");
		const n = received.metadata.name;
		if (args[2] === "create") {
			assert.deepEqual(args, ["-n", "true", "create", "-f", "-", "-o", "json"]);
			assert.ok(!copies.has(n) && !received.data);
			received.metadata.uid = "target-uid";
			received.metadata.resourceVersion = "11";
			copies.set(n, received);
			return JSON.stringify(received);
		}
		assert.deepEqual(args, ["-n", "true", "replace", "-f", "-", "-o", "name"]);
		const current = copies.get(n);
		assert.ok(
			current &&
				received.metadata.uid === current.metadata.uid &&
				received.metadata.resourceVersion === current.metadata.resourceVersion,
		);
		received.metadata.resourceVersion = "12";
		copies.set(n, received);
		writes.push(n);
		return "secret/replaced";
	}
	return { source, copies, writes, kubectl };
}

test("history copy preserves release values, external targets, cluster scope and Hook identity", () => {
	const { source, copies, writes, kubectl } = fixture();
	const plan = copyHistory(kubectl, target);
	assert.equal(plan.remaining, 1);
	assert.equal(writes.length, 0);
	assert.equal(JSON.stringify(plan).includes(synthetic), false);
	const result = copyHistory(kubectl, target, plan.planSha256);
	assert.equal(result.remaining, 0);
	assert.equal(copyHistory(kubectl, target, plan.planSha256).created, 0);
	assert.deepEqual(writes, [first]);
	assert.deepEqual(source, record);
	const stored = copies.get(first);
	assert.ok(stored);
	const decoded = JSON.parse(
		gunzipSync(
			Buffer.from(
				Buffer.from(stored.data.release, "base64").toString(),
				"base64",
			),
		).toString(),
	);
	assert.equal(decoded.namespace, "true");
	assert.deepEqual(decoded.config, release.config);
	const [secret, outside, ns] = parseAllDocuments(decoded.manifest).map((doc) =>
		doc.toJS(),
	);
	assert.deepEqual(secret, {
		...documents[0],
		metadata: { name: "operations-hash", namespace: "123" },
	});
	assert.deepEqual(outside, documents[1]);
	assert.deepEqual(ns.metadata, {
		name: "pool",
		annotations: {
			"meta.helm.sh/release-namespace": "true",
			"meta.helm.sh/release-name": "fixture",
		},
	});
	assert.equal(
		parseAllDocuments(decoded.hooks[0].manifest)[0].getIn([
			"metadata",
			"namespace",
		]),
		"123",
	);
	assert.deepEqual(decoded.hooks[0].last_run, release.hooks[0].last_run);
});

test("stale, unsettled or conflicting release history stops before target creation", () => {
	const { source, copies, writes, kubectl } = fixture();
	const plan = copyHistory(kubectl, target);
	source.metadata.resourceVersion = "11";
	assert.throws(
		() => copyHistory(kubectl, target, plan.planSha256),
		/PLAN_CHANGED/,
	);
	source.metadata.labels.status = "pending-upgrade";
	assert.throws(() => copyHistory(kubectl, target), /NOT_SETTLED/);
	source.metadata.labels.status = "failed";
	copies.set("foreign", record);
	assert.throws(() => copyHistory(kubectl, target), /UNEXPECTED_TARGET_SECRET/);
	copies.clear();
	copies.set(first, record);
	assert.throws(() => copyHistory(kubectl, target), /TARGET_RECORD_CONFLICT/);
	copies.clear();
	source.data.release = encode({
		...release,
		manifest: "apiVersion: v1\nkind: Unknown\nmetadata: {name: fixture}\n",
	});
	assert.throws(() => copyHistory(kubectl, target), /RESOURCE_SCOPE_UNKNOWN/);
	assert.deepEqual(writes, []);
});

test("copy preserves exact numeric tokens in chart values and manifest outside metadata", () => {
	const { source, copies, kubectl } = fixture();
	const digits = "9007199254740993123";
	const marker = "number-placeholder";
	const manifest =
		"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: counts\n# original comment\ndata:\n  sample: |\n    " +
		digits +
		"\n";
	const raw = JSON.stringify({
		...release,
		config: { serial: marker },
		manifest,
	}).replace(JSON.stringify(marker), digits);
	source.data.release = Buffer.from(
		Buffer.from(raw).toString("base64"),
	).toString("base64");
	copyHistory(kubectl, target, copyHistory(kubectl, target).planSha256);
	const copied = copies.get(first);
	assert.ok(copied);
	const json = gunzipSync(
		Buffer.from(
			Buffer.from(copied.data.release, "base64").toString(),
			"base64",
		),
	).toString();
	assert.ok(json.includes(`"serial":${digits}`));
	assert.equal(
		JSON.parse(json).manifest,
		manifest.replace("  name: counts", '  "namespace": "123"\n  name: counts'),
	);
});

test("folded and literal ownership scalars preserve the following annotation", () => {
	for (const scalar of ["|-", ">-"]) {
		const { source, copies, kubectl } = fixture();
		const manifest = [
			"apiVersion: v1",
			"kind: ConfigMap",
			"metadata:",
			"  name: api",
			"  annotations:",
			'    meta.helm.sh/release-name: "fixture"',
			`    meta.helm.sh/release-namespace: ${scalar}`,
			"      123",
			"    keep: untouched",
			"",
		].join("\r\n");
		source.data.release = encode({ ...release, manifest });
		copyHistory(kubectl, target, copyHistory(kubectl, target).planSha256);
		const copied = copies.get(first);
		assert.ok(copied);
		const decoded = JSON.parse(
			gunzipSync(
				Buffer.from(
					Buffer.from(copied.data.release, "base64").toString(),
					"base64",
				),
			).toString(),
		);
		const [doc] = parseAllDocuments(decoded.manifest);
		assert.deepEqual(doc.errors, []);
		assert.deepEqual(doc.toJS().metadata.annotations, {
			"meta.helm.sh/release-name": "fixture",
			"meta.helm.sh/release-namespace": "true",
			keep: "untouched",
		});
	}
});

test("an immutable target cannot be resumed even when all history bytes match", () => {
	const { copies, writes, kubectl } = fixture();
	const plan = copyHistory(kubectl, target);
	copyHistory(kubectl, target, plan.planSha256);
	const copied = copies.get(first);
	assert.ok(copied);
	Object.assign(copied, { immutable: true });
	assert.throws(
		() => copyHistory(kubectl, target, plan.planSha256),
		/TARGET_RECORD_CONFLICT/,
	);
	assert.deepEqual(writes, [first]);
});

test("namespace recreation before reservation cannot receive confidential history", () => {
	const { kubectl, writes, copies } = fixture();
	const plan = copyHistory(kubectl, target);
	let recreated = false;
	const changed = (args: string[], input?: string) => {
		if (args[2] === "create") recreated = true;
		if (recreated && args[1] === "namespace" && args[2] === "true")
			return JSON.stringify({ metadata: { name: "true", uid: "replacement" } });
		return kubectl(args, input);
	};
	assert.throws(
		() => copyHistory(changed, target, plan.planSha256),
		/TARGET_NAMESPACE_CHANGED/,
	);
	assert.deepEqual(writes, []);
	assert.equal(copies.get(first)?.data, undefined);
});

test("interrupt before conditional PUT resumes only the same empty reservation", () => {
	const { kubectl, copies, writes } = fixture();
	const plan = copyHistory(kubectl, target);
	const interrupted = (args: string[], input?: string) => {
		if (args[2] === "replace") throw Error("INTERRUPTED");
		return kubectl(args, input);
	};
	assert.throws(
		() => copyHistory(interrupted, target, plan.planSha256),
		/INTERRUPTED/,
	);
	assert.equal(copies.get(first)?.data, undefined);
	assert.equal(copyHistory(kubectl, target, plan.planSha256).created, 1);
	assert.deepEqual(writes, [first]);
});
