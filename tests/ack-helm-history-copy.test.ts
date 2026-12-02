import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import { copyHistory } from "../deploy/ack/copy-helm-history.ts";
import {
	planOwnership,
	setOwnership,
} from "../deploy/ack/helm-object-ownership.ts";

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

test("live ownership preserves original owners across interrupted preparation and restore", () => {
	const f = fixture();
	f.source.metadata.labels.status = "deployed";
	f.source.data.release = encode({
		...release,
		info: { status: "deployed" },
		manifest: [documents[0], documents[2]]
			.map((doc) => JSON.stringify(doc))
			.join("\n---\n"),
	});
	const copy = copyHistory(f.kubectl, target);
	assert.throws(() => planOwnership(f.kubectl, target), /COPY_HISTORY_FIRST/u);
	copyHistory(f.kubectl, target, copy.planSha256);
	const owners = new Map([
		["namespaces/pool", { uid: "pool-1", rv: 1, owner: "123" }],
		["secrets/operations-hash", { uid: "secret-1", rv: 2, owner: "true" }],
	]);
	let drop = false;
	const writes: string[] = [];
	const kubectl = (args: string[], input?: string) => {
		const resource = args.find((arg) => owners.has(arg));
		if (!resource) {
			if (args.includes("--ignore-not-found")) return "";
			return f.kubectl(args, input);
		}
		const obj = owners.get(resource)!;
		if (args.includes("get"))
			return [obj.uid, obj.rv, "Helm", "fixture", obj.owner, ""].join("|");
		assert.ok(args.includes("patch"));
		const patch = JSON.parse(args[args.indexOf("-p") + 1]!);
		assert.deepEqual(
			patch.map((op: { op: string }) => op.op),
			["test", "test", "test", "replace"],
		);
		assert.deepEqual(patch[0], {
			op: "test",
			path: "/metadata/uid",
			value: obj.uid,
		});
		assert.deepEqual(patch[1], {
			op: "test",
			path: "/metadata/resourceVersion",
			value: String(obj.rv),
		});
		assert.deepEqual(patch[2], {
			op: "test",
			path: "/metadata/annotations/meta.helm.sh~1release-namespace",
			value: obj.owner,
		});
		assert.equal(patch[3].path, patch[2].path);
		obj.owner = patch[3].value;
		obj.rv++;
		writes.push(resource);
		if (drop) {
			drop = false;
			throw new Error("lost synthetic reply");
		}
		return resource;
	};
	const plan = planOwnership(kubectl, target);
	const digest = createHash("sha256")
		.update(JSON.stringify(plan))
		.digest("hex");
	assert.equal(plan.objects.length, 2);
	drop = true;
	assert.throws(
		() => setOwnership(kubectl, target, plan, digest, false),
		/lost synthetic reply/u,
	);
	assert.equal(setOwnership(kubectl, target, plan, digest, false).changed, 0);
	const tampered = structuredClone(plan);
	tampered.objects[0]!.owner = "outside";
	const bad = createHash("sha256")
		.update(JSON.stringify(tampered))
		.digest("hex");
	assert.throws(
		() => setOwnership(kubectl, target, tampered, bad, true),
		/INVALID_ORIGINAL_OWNER/u,
	);
	assert.equal(setOwnership(kubectl, target, plan, digest, true).changed, 1);
	assert.equal(setOwnership(kubectl, target, plan, digest, true).changed, 0);
	assert.deepEqual(writes, ["namespaces/pool", "namespaces/pool"]);
	owners.get("namespaces/pool")!.uid = "replacement";
	assert.throws(
		() => setOwnership(kubectl, target, plan, digest, false),
		/OBJECT_CHANGED/u,
	);
	assert.equal(writes.length, 2);
});

test("production handoff omits the named pairs only after checking every retained revision against live placement", () => {
	const releaseName = "agent-infra";
	const production = {
		release: releaseName,
		workloadNamespace: releaseName,
		historyNamespace: "agent-infra-helm-history",
		platformSessionPlacement: true as const,
	};
	const apiVersion = "admissionregistration.k8s.io/v1";
	const name = "agent-infra-session-eci";
	const labels = {
		"app.kubernetes.io/name": releaseName,
		"app.kubernetes.io/managed-by": "Helm",
	};
	const policy = {
		apiVersion,
		kind: "MutatingAdmissionPolicy",
		metadata: { name, labels },
		spec: { failurePolicy: "Fail" },
	};
	const binding = {
		apiVersion,
		kind: "MutatingAdmissionPolicyBinding",
		metadata: { name, labels },
		spec: { policyName: name },
	};
	const validatingName = "agent-infra-session-network-compute";
	const validatingPolicy = {
		...policy,
		kind: "ValidatingAdmissionPolicy",
		metadata: { name: validatingName },
	};
	const validatingBinding = {
		...binding,
		kind: "ValidatingAdmissionPolicyBinding",
		metadata: { name: validatingName },
		spec: { policyName: validatingName },
	};
	const config = {
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: { name: "retained" },
	};
	const old: Array<
		| typeof policy
		| typeof binding
		| typeof validatingPolicy
		| typeof validatingBinding
		| typeof config
	> = [policy, binding, config];
	const previous = [...old];
	old.push(validatingPolicy, validatingBinding);
	let liveUid = "original";
	let failurePolicy = "Fail";
	const visited: string[] = [];
	let dryRuns = 0;
	let validatingFailurePolicy = "Fail";
	const kubectl = (args: string[], input?: string) => {
		if (args[1] === "namespace")
			return JSON.stringify({ metadata: { name: args[2], uid: args[2] } });
		if (args[3] === "secrets")
			return args[1] === releaseName
				? [1, 2]
						.map((i) => "secret/sh.helm.release.v1.agent-infra.v" + i)
						.join("\n")
				: "";
		if (args[3] === "secret") {
			const revision = args[4]?.endsWith(".v1") ? 1 : 2;
			const docs = revision === 1 ? previous : old;
			return JSON.stringify({
				...record,
				metadata: {
					...metadata,
					name: args[4],
					namespace: releaseName,
					labels: {
						...metadata.labels,
						name: releaseName,
						version: String(revision),
					},
				},
				data: {
					release: encode({
						...release,
						name: releaseName,
						namespace: releaseName,
						version: revision,
						manifest: docs.map((doc) => JSON.stringify(doc)).join("\n---\n"),
						hooks: [],
					}),
				},
			});
		}
		if (args[1] === "--raw=/api/v1")
			return JSON.stringify({
				groupVersion: "v1",
				resources: [
					{ name: "configmaps", kind: "ConfigMap", namespaced: true },
				],
			});
		if (args[1]?.startsWith("--raw="))
			return JSON.stringify({
				groupVersion: apiVersion,
				resources: [
					{
						name: "mutatingadmissionpolicies",
						kind: policy.kind,
						namespaced: false,
					},
					{
						name: "mutatingadmissionpolicybindings",
						kind: binding.kind,
						namespaced: false,
					},
					{
						name: "validatingadmissionpolicies",
						kind: validatingPolicy.kind,
						namespaced: false,
					},
					{
						name: "validatingadmissionpolicybindings",
						kind: validatingBinding.kind,
						namespaced: false,
					},
				],
			});
		if (args[0] === "replace") {
			assert.deepEqual(args, [
				"replace",
				"--dry-run=server",
				"-f",
				"-",
				"-o",
				"json",
			]);
			dryRuns++;
			const candidate = JSON.parse(input!);
			return JSON.stringify(candidate);
		}
		const object = [policy, binding, validatingPolicy, validatingBinding].find(
			(item) => item.kind === args[1],
		);
		assert.ok(object);
		assert.deepEqual(args, [
			"get",
			object.kind,
			object.metadata.name,
			"-o",
			"json",
		]);
		return JSON.stringify({
			...object,
			metadata: {
				name: object.metadata.name,
				labels: { "app.kubernetes.io/managed-by": "Helm" },
				uid: liveUid,
				resourceVersion: "23",
				annotations: {
					"meta.helm.sh/release-name": releaseName,
					"meta.helm.sh/release-namespace": releaseName,
				},
			},
			spec:
				object === policy
					? { failurePolicy }
					: object === validatingPolicy
						? { failurePolicy: validatingFailurePolicy }
						: object.spec,
		});
	};
	const plan = copyHistory(kubectl, production, undefined, (obj) =>
		visited.push(obj.name),
	);
	assert.deepEqual(visited, ["retained", "retained"]);
	assert.equal(dryRuns, 4);
	validatingFailurePolicy = "Ignore";
	assert.throws(
		() => copyHistory(kubectl, production),
		/PLACEMENT_LIVE_DIFFERS/,
	);
	validatingFailurePolicy = "Fail";
	old.pop();
	assert.throws(
		() => copyHistory(kubectl, production),
		/RETAINED_PLACEMENT_PAIR_MISSING/,
	);
	old.push(validatingBinding);
	liveUid = "recreated";
	assert.throws(
		() => copyHistory(kubectl, production, plan.planSha256),
		/PLAN_CHANGED/,
	);
	failurePolicy = "Ignore";
	assert.throws(
		() => copyHistory(kubectl, production),
		/PLACEMENT_LIVE_DIFFERS/,
	);
	failurePolicy = "Fail";
	old[0] = { ...policy, spec: { failurePolicy: "Ignore" } };
	assert.throws(
		() => copyHistory(kubectl, production),
		/RETAINED_PLACEMENT_DIFFERS/,
	);
	old[0] = policy;
	old.splice(1, 1);
	assert.throws(
		() => copyHistory(kubectl, production),
		/RETAINED_PLACEMENT_PAIR_MISSING/,
	);
	assert.throws(
		() => copyHistory(kubectl, { ...production, release: "different" }),
		/PLACEMENT_TARGET_INVALID/,
	);
});
