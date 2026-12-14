import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import {
	applyHistoryRefresh,
	copyHistory,
	prepareHistoryRefresh,
} from "../deploy/ack/copy-helm-history.ts";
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
	const sources = new Map([[first, source]]);
	const copies = new Map<string, typeof record>();
	const writes: string[] = [];
	const owners = new Map<string, string>();
	let sequence = 50;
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
		if (
			args[0] === "get" ||
			(args[2] === "get" && args[3] !== "secret" && args[3] !== "secrets")
		) {
			const owner = owners.get(args[0] === "get" ? args[1] : args[3]);
			return owner ? "workload-uid|23|Helm|fixture|" + owner + "|" : "";
		}
		if (args[3] === "secrets")
			return (old ? [...sources.keys()] : [...copies.keys()])
				.map((n) => `secret/${n}`)
				.join("\n");
		if (args[2] === "get" && args[3] === "secret")
			return JSON.stringify(old ? sources.get(args[4]) : copies.get(args[4]));
		const received = JSON.parse(input ?? "");
		const n = received.metadata.name;
		if (args[2] === "create") {
			assert.deepEqual(args, ["-n", "true", "create", "-f", "-", "-o", "json"]);
			assert.ok(!copies.has(n) && !received.data);
			received.metadata.uid =
				n === first ? "target-uid" : "target-" + ++sequence;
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
		received.metadata.resourceVersion = n === first ? "12" : String(++sequence);
		copies.set(n, received);
		writes.push(n);
		return "secret/replaced";
	}
	return { source, sources, copies, writes, owners, kubectl };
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
	const rendered = (dual: boolean) =>
		parseAllDocuments(
			execFileSync(
				"helm",
				[
					"template",
					releaseName,
					"deploy/ack/chart",
					"-n",
					releaseName,
					"--kube-version",
					"1.36.0",
					"--set",
					"sessionRuntimeScheduling.enabled=true",
					"--set",
					"sessionRuntimeScheduling.manageAdmissionPolicy=true",
					"--set",
					"agentWorkloadScheduling.enabled=true",
					"--set",
					"sessionRuntimeScheduling.retainBothComputes=" + dual,
					"-s",
					"templates/session-networkpolicy-compute.yaml",
				],
				{ encoding: "utf8" },
			),
		).map((doc) => doc.toJSON());
	const [validatingPolicy, validatingBinding] = rendered(true);
	const [oldValidatingPolicy] = rendered(false);
	const defaulted = (spec: typeof validatingPolicy.spec) => ({
		...spec,
		matchConstraints: { matchPolicy: "Equivalent", ...spec.matchConstraints },
	});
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
	let activeStatus = "failed";
	let dryRunUid: string | undefined;
	let deployedPolicy = validatingPolicy;
	const stored = new Map();
	const nameOf = (revision: number) =>
		"sh.helm.release.v1.agent-infra.v" + revision;
	const kubectl = (args: string[], input?: string) => {
		if (args[1] === "namespace")
			return JSON.stringify({ metadata: { name: args[2], uid: args[2] } });
		if (args[3] === "secrets")
			return args[1] === releaseName
				? [1, 2]
						.map((i) => "secret/sh.helm.release.v1.agent-infra.v" + i)
						.join("\n")
				: [...stored.keys()].map((name) => "secret/" + name).join("\n");
		if (args[3] === "secret") {
			if (args[1] === production.historyNamespace)
				return JSON.stringify(stored.get(args[4]));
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
						status: revision === 2 ? activeStatus : "failed",
					},
				},
				data: {
					release: encode({
						...release,
						name: releaseName,
						namespace: releaseName,
						version: revision,
						info: { status: revision === 2 ? activeStatus : "failed" },
						manifest: docs.map((doc) => JSON.stringify(doc)).join("\n---\n"),
						hooks: [],
					}),
				},
			});
		}
		if (args[1] === production.historyNamespace) {
			const entry = JSON.parse(input ?? "");
			assert.ok(["create", "replace"].includes(args[2] ?? ""));
			entry.metadata.uid = "staged-" + entry.metadata.name;
			entry.metadata.resourceVersion = "21";
			stored.set(entry.metadata.name, entry);
			return JSON.stringify(entry);
		}
		if (args[3] === "configmaps/retained") return "";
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
			if (candidate.kind === "ValidatingAdmissionPolicy") {
				candidate.spec = defaulted(candidate.spec);
				if (dryRunUid) candidate.metadata.uid = dryRunUid;
			}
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
						? defaulted({
								...deployedPolicy.spec,
								failurePolicy: validatingFailurePolicy,
							})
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

	// A retained ECI-only validation predates the active archive which allows ECI and ACS.
	previous.push(oldValidatingPolicy, validatingBinding);
	old.splice(
		0,
		old.length,
		policy,
		binding,
		config,
		validatingPolicy,
		validatingBinding,
	);
	activeStatus = "deployed";
	assert.throws(
		() => copyHistory(kubectl, production),
		/PLACEMENT_LIVE_DIFFERS/u,
	);
	const evolution = { ...production, allowEciToAcsPlacement: true as const };
	assert.equal(copyHistory(kubectl, evolution).revisions.length, 2);
	activeStatus = "failed";
	assert.throws(
		() => copyHistory(kubectl, evolution),
		/PLACEMENT_DEPLOYED_REQUIRED/u,
	);
	activeStatus = "deployed";
	validatingFailurePolicy = "Ignore";
	assert.throws(
		() => copyHistory(kubectl, evolution),
		/PLACEMENT_LIVE_DIFFERS/u,
	);
	validatingFailurePolicy = "Fail";
	dryRunUid = "different";
	assert.throws(
		() => copyHistory(kubectl, evolution),
		/PLACEMENT_LIVE_DIFFERS/u,
	);
	dryRunUid = undefined;
	for (const drift of [
		(policy: typeof oldValidatingPolicy) => {
			policy.spec.validations[0].expression += " || true";
		},
		(policy: typeof oldValidatingPolicy) => {
			policy.spec.matchConstraints.namespaceSelector = {};
		},
		(policy: typeof oldValidatingPolicy) => {
			policy.spec.validations[0].message = "unknown";
		},
		(policy: typeof oldValidatingPolicy) => {
			policy.spec.failurePolicy = "Ignore";
		},
	]) {
		const changed = structuredClone(oldValidatingPolicy);
		drift(changed);
		previous[previous.length - 2] = changed;
		assert.throws(
			() => copyHistory(kubectl, evolution),
			/RETAINED_PLACEMENT_DIFFERS/u,
		);
	}

	previous[previous.length - 2] = oldValidatingPolicy;
	old[old.length - 2] = oldValidatingPolicy;
	deployedPolicy = oldValidatingPolicy;
	// The exact old executor input can be reconstructed from its independent
	// metadata receipt, even though the transformed byte hashes were omitted.
	const prior = copyHistory(kubectl, production);
	copyHistory(kubectl, production, prior.planSha256);
	const hash = (data: string) =>
		createHash("sha256").update(data).digest("hex");
	const proof = {
		sourceUid: releaseName,
		targetUid: production.historyNamespace,
		sourceBefore: [1, 2].map((revision) => {
			const priorRecord = JSON.parse(
				kubectl(["-n", releaseName, "get", "secret", nameOf(revision)]),
			);
			return {
				revision,
				status: priorRecord.metadata.labels.status,
				uid: priorRecord.metadata.uid,
				resourceVersion: priorRecord.metadata.resourceVersion,
				payloadSha256: hash(priorRecord.data.release),
			};
		}),
		platformBefore: [
			policy,
			binding,
			oldValidatingPolicy,
			validatingBinding,
		].map((doc) => {
			const live = JSON.parse(
				kubectl(["get", doc.kind, doc.metadata.name, "-o", "json"]),
			);
			const canonical = execFileSync(
				"python3",
				[
					"-c",
					"import json, sys; sys.stdout.write(json.dumps(json.load(sys.stdin), sort_keys=True))",
				],
				{
					input: JSON.stringify(live.spec),
					encoding: "utf8",
				},
			);
			return {
				kind: live.kind,
				name: live.metadata.name,
				uid: live.metadata.uid,
				resourceVersion: live.metadata.resourceVersion,
				canonicalSpecSha256: hash(canonical),
			};
		}),
	};
	old[old.length - 2] = validatingPolicy;
	deployedPolicy = validatingPolicy;
	const prepared = prepareHistoryRefresh(
		kubectl,
		evolution,
		proof,
		prior.planSha256,
	);
	assert.deepEqual(
		prepared.plan.actions.map((row) => row.action),
		["keep", "keep"],
	);
	const wrongPlatform = structuredClone(proof);
	const stamped = wrongPlatform.platformBefore.find(
		(item) => item.kind === validatingPolicy.kind,
	);
	assert.ok(stamped);
	stamped.canonicalSpecSha256 = "a".repeat(64);
	assert.throws(
		() =>
			prepareHistoryRefresh(
				kubectl,
				evolution,
				wrongPlatform,
				prior.planSha256,
			),
		/ORIGINAL_PLACEMENT_UNVERIFIED/u,
	);
	assert.equal(
		applyHistoryRefresh(kubectl, evolution, prepared.plan, prepared.planSha256)
			.changed,
		0,
	);
	assert.equal(copyHistory(kubectl, evolution).remaining, 0);
	assert.equal(planOwnership(kubectl, evolution).objects.length, 0);
	const mixedHistoryCopy = copyHistory(kubectl, evolution);
	assert.equal(
		prepareHistoryRefresh(
			kubectl,
			evolution,
			{
				...proof,
				sourceBefore: proof.sourceBefore.map((entry) => {
					const current = JSON.parse(
						kubectl([
							"-n",
							releaseName,
							"get",
							"secret",
							nameOf(entry.revision),
						]),
					);
					return { ...entry, payloadSha256: hash(current.data.release) };
				}),
				platformBefore: proof.platformBefore.map((entry) => {
					if (entry.kind !== validatingPolicy.kind) return entry;
					const live = JSON.parse(
						kubectl(["get", entry.kind, entry.name, "-o", "json"]),
					);
					const canonical = execFileSync(
						"python3",
						[
							"-c",
							"import json, sys; sys.stdout.write(json.dumps(json.load(sys.stdin), sort_keys=True))",
						],
						{ input: JSON.stringify(live.spec), encoding: "utf8" },
					);
					return { ...entry, canonicalSpecSha256: hash(canonical) };
				}),
			},
			mixedHistoryCopy.planSha256,
		).plan.actions.length,
		2,
	);

	validatingFailurePolicy = "Ignore";
	assert.throws(
		() => planOwnership(kubectl, evolution),
		/PLACEMENT_LIVE_DIFFERS/u,
	);
});

test("refresh plans the complete retained history against the staged copy", () => {
	const { kubectl, sources, copies, owners, writes } = fixture();
	function insert(revision: number, status: string) {
		const name = "sh.helm.release.v1.fixture.v" + revision;
		sources.set(name, {
			...record,
			metadata: {
				...metadata,
				name,
				uid: "source-" + revision,
				resourceVersion: String(revision),
				labels: { ...metadata.labels, version: String(revision), status },
			},
			data: {
				release: encode({
					...release,
					version: revision,
					info: { status },
					manifest: JSON.stringify(documents[0]),
				}),
			},
		});
	}
	sources.clear();
	for (let i = 161; i <= 170; i++)
		insert(i, i === 170 ? "deployed" : "superseded");
	const initial = copyHistory(kubectl, target);
	copyHistory(kubectl, target, initial.planSha256);
	const proof = {
		sourceUid: "uid-123",
		targetUid: "uid-true",
		sourceBefore: [...sources.values()].map((row) => ({
			revision: Number(row.metadata.labels.version),
			status: row.metadata.labels.status,
			uid: row.metadata.uid,
			resourceVersion: row.metadata.resourceVersion,
			payloadSha256: createHash("sha256")
				.update(row.data.release)
				.digest("hex"),
		})),
	};
	for (let i = 161; i <= 166; i++)
		sources.delete("sh.helm.release.v1.fixture.v" + i);
	for (let i = 170; i <= 176; i++)
		insert(
			i,
			i === 176 ? "deployed" : i === 170 || i === 175 ? "superseded" : "failed",
		);
	assert.throws(
		() => copyHistory(kubectl, target),
		/UNEXPECTED_TARGET_SECRET/u,
	);
	writes.length = 0;
	const prepared = prepareHistoryRefresh(
		kubectl,
		target,
		proof,
		initial.planSha256,
	);
	assert.deepEqual(
		prepared.plan.actions.map(({ revision, action, status }) => [
			revision,
			action,
			status,
		]),
		[
			[161, "retire", "superseded"],
			[162, "retire", "superseded"],
			[163, "retire", "superseded"],
			[164, "retire", "superseded"],
			[165, "retire", "superseded"],
			[166, "retire", "superseded"],
			[167, "keep", "superseded"],
			[168, "keep", "superseded"],
			[169, "keep", "superseded"],
			[170, "replace", "superseded"],
			[171, "create", "failed"],
			[172, "create", "failed"],
			[173, "create", "failed"],
			[174, "create", "failed"],
			[175, "create", "superseded"],
			[176, "create", "deployed"],
		],
	);
	assert.equal(
		prepared.plan.actions.find((row) => row.revision === 170)?.previous?.status,
		"deployed",
	);
	assert.equal(writes.length, 0);
	assert.doesNotMatch(JSON.stringify(prepared), new RegExp(synthetic));

	const nameOf = (revision: number) =>
		"sh.helm.release.v1.fixture.v" + revision;
	const prepare = () =>
		prepareHistoryRefresh(kubectl, target, proof, initial.planSha256);
	const apply = (request = kubectl) =>
		applyHistoryRefresh(request, target, prepared.plan, prepared.planSha256);
	assert.throws(
		() => prepareHistoryRefresh(kubectl, target, proof, "a".repeat(64)),
		/ORIGINAL_COPY_UNVERIFIED/u,
	);
	assert.throws(
		() =>
			prepareHistoryRefresh(
				kubectl,
				target,
				{ ...proof, targetUid: "recreated" },
				initial.planSha256,
			),
		/ORIGINAL_COPY_UNVERIFIED/u,
	);
	const badOrigin = structuredClone(proof);
	badOrigin.sourceBefore[0]!.payloadSha256 = "a".repeat(64);
	assert.throws(
		() => prepareHistoryRefresh(kubectl, target, badOrigin, initial.planSha256),
		/ORIGINAL_COPY_UNVERIFIED/u,
	);
	const replacedSource = sources.get(nameOf(167))!;
	replacedSource.metadata.uid = "replacement";
	assert.throws(prepare, /SOURCE_RECORD_REPLACED/u);
	replacedSource.metadata.uid = "source-167";

	const savedSources = [...sources];
	sources.clear();
	insert(1, "deployed");
	assert.throws(prepare, /SOURCE_INSTALLATION_UNVERIFIED/u);
	sources.clear();
	for (const [name, row] of savedSources) sources.set(name, row);

	const obsolete = copies.get(nameOf(161))!;
	const originalData = obsolete.data.release;
	obsolete.data.release = "forged";
	assert.throws(prepare, /ORIGINAL_COPY_UNVERIFIED/u);
	obsolete.data.release = originalData;
	copies.set("foreign", obsolete);
	assert.throws(prepare, /UNEXPECTED_TARGET_SECRET/u);
	copies.delete("foreign");
	owners.set("secrets/operations-hash", target.historyNamespace);
	assert.throws(prepare, /TARGET_ALREADY_ADOPTED/u);
	assert.throws(apply, /TARGET_ALREADY_ADOPTED/u);
	owners.set("secrets/operations-hash", target.workloadNamespace);
	assert.throws(apply, /RETIREMENT_REQUIRES_SEPARATE_AUTHORIZATION/u);
	assert.equal(writes.length, 0);
	for (let i = 161; i <= 166; i++) copies.delete(nameOf(i)); // Separately authorized retirement.

	const old167 = copies.get(nameOf(167))!;
	const previousMetadata = { ...old167.metadata };
	old167.metadata.resourceVersion = "concurrent";
	assert.throws(apply, /TARGET_RECORD_CONFLICT/u);
	old167.metadata = { ...previousMetadata, uid: "replacement" };
	assert.throws(apply, /TARGET_RECORD_CONFLICT/u);
	old167.metadata = previousMetadata;
	const source176 = sources.get(nameOf(176))!;
	source176.metadata.resourceVersion = "concurrent";
	assert.throws(apply, /SOURCE_HISTORY_CHANGED/u);
	source176.metadata.resourceVersion = "176";
	assert.equal(writes.length, 0);

	const beforeApply = structuredClone([...copies]);
	const resetTarget = () => {
		copies.clear();
		for (const [name, row] of structuredClone(beforeApply))
			copies.set(name, row);
		writes.length = 0;
	};
	assert.throws(
		() =>
			apply((args, input) => {
				const output = kubectl(args, input);
				if (args[2] === "create")
					owners.set("secrets/operations-hash", target.historyNamespace);
				return output;
			}),
		/TARGET_ALREADY_ADOPTED/u,
	);
	assert.equal(copies.get(nameOf(171))?.data, undefined);
	assert.deepEqual(writes, [nameOf(170)]);
	owners.set("secrets/operations-hash", target.workloadNamespace);
	resetTarget();
	assert.throws(
		() =>
			apply((args, input) => {
				const output = kubectl(args, input);
				if (args[2] === "create") {
					const reservation = copies.get(nameOf(171));
					assert.ok(reservation);
					reservation.metadata.resourceVersion = "concurrent-reservation";
				}
				return output;
			}),
		/TARGET_RECORD_CONFLICT/u,
	);
	assert.equal(copies.get(nameOf(171))?.data, undefined);
	assert.deepEqual(writes, [nameOf(170)]);
	resetTarget();
	for (const drift of ["delete", "replace"] as const) {
		let removed = false;
		assert.throws(
			() =>
				apply((args, input) => {
					const output = kubectl(args, input);
					if (
						!removed &&
						args[1] === target.historyNamespace &&
						args[2] === "get" &&
						args[3] === "secret" &&
						args[4] === nameOf(171) &&
						writes.includes(nameOf(171))
					) {
						removed = true;
						if (drift === "delete") copies.delete(nameOf(171));
						else {
							const entry = copies.get(nameOf(171));
							assert.ok(entry);
							entry.metadata.uid = "concurrent-replacement";
							entry.metadata.resourceVersion = "concurrent";
						}
					}
					return output;
				}),
			/TARGET_RECORD_CONFLICT/u,
		);
		assert.deepEqual(writes, [nameOf(170), nameOf(171)]);
		resetTarget();
	}

	const exactSource = structuredClone([...sources]);
	let failOnce = true;
	assert.throws(
		() =>
			apply((args, input) => {
				const output = kubectl(args, input);
				if (failOnce && args[2] === "replace") {
					failOnce = false;
					throw new Error("lost synthetic PUT response");
				}
				return output;
			}),
		/lost synthetic PUT response/u,
	);
	assert.deepEqual(writes, [nameOf(170)]);
	failOnce = true;
	assert.throws(
		() =>
			apply((args, input) => {
				const output = kubectl(args, input);
				if (failOnce && args[2] === "create") {
					failOnce = false;
					throw new Error("lost synthetic reservation");
				}
				return output;
			}),
		/lost synthetic reservation/u,
	);
	assert.deepEqual(writes, [nameOf(170)]);
	assert.equal(copies.get(nameOf(171))?.data, undefined);
	assert.deepEqual(apply(), {
		planSha256: prepared.planSha256,
		changed: 6,
		remaining: 0,
	});
	assert.equal(apply().changed, 0);
	assert.deepEqual(
		[...copies.keys()],
		Array.from({ length: 10 }, (_, offset) => nameOf(167 + offset)),
	);
	assert.deepEqual([...sources], exactSource);
	assert.equal(copyHistory(kubectl, target).remaining, 0);
	assert.equal(planOwnership(kubectl, target).objects.length, 1);
	copies.set("foreign", obsolete);
	assert.throws(
		() => planOwnership(kubectl, target),
		/UNEXPECTED_TARGET_SECRET/u,
	);
});

test("copy CLI prepares and applies a refresh that the ownership CLI consumes", (t) => {
	const temp = mkdtempSync(join(tmpdir(), "helm-history-cli-"));
	t.after(() => rmSync(temp, { force: true, recursive: true }));
	const state = join(temp, "state.json");
	const preload = join(temp, "kubectl.mjs");
	writeFileSync(
		preload,
		[
			'import { readFileSync, writeFileSync } from "node:fs";',
			'import { syncBuiltinESMExports } from "node:module";',
			'const child = process.getBuiltinModule("node:child_process");',
			"child.spawnSync = (command, argv, { input }) => {",
			' if (command !== "kubectl") throw Error("unexpected command");',
			" const args = argv.slice(3), file = process.env.SYNTHETIC_HISTORY;",
			" const db = JSON.parse(readFileSync(file)), output = value => ({ status: 0, stdout: JSON.stringify(value) });",
			' if (args[1] === "namespace") return output({ metadata: { name: args[2], uid: "uid-" + args[2] } });',
			' if (args[1] === "--raw=/api/v1") return output({ groupVersion: "v1", resources: [{name: "secrets", kind: "Secret", namespaced: true}] });',
			" const ns = args[1], storage = db[ns];",
			' if (args[2] === "get" && args[3] === "secrets") return { status: 0, stdout: Object.keys(storage).map(name => "secret/" + name).join("\\n") };',
			' if (args[2] === "get" && args[3] === "secret") return output(storage[args[4]]);',
			' if (args[2] === "get" && args[3] === "secrets/operations-hash") return { status: 0, stdout: "app|10|Helm|fixture|123|" };',
			' if (ns !== "true") throw Error("write to source");',
			" const desired = JSON.parse(input), name = desired.metadata.name, current = storage[name];",
			' if (args[2] === "create" && !current && !desired.data) desired.metadata.uid = "target-" + name;',
			' else if (args[2] !== "replace" || desired.metadata.uid !== current?.metadata.uid || desired.metadata.resourceVersion !== current.metadata.resourceVersion) throw Error("CAS");',
			" desired.metadata.resourceVersion = String(Number(current?.metadata.resourceVersion ?? 0) + 1);",
			" storage[name] = desired; writeFileSync(file, JSON.stringify(db)); return output(desired);",
			"};",
			"syncBuiltinESMExports();",
		].join("\n"),
	);
	const run = (file: string, ...args: string[]) =>
		JSON.parse(
			execFileSync(
				process.execPath,
				[
					"--import",
					preload,
					file,
					"--kubeconfig",
					join(temp, "kubeconfig"),
					"--release",
					target.release,
					"--workload-namespace",
					target.workloadNamespace,
					"--history-namespace",
					target.historyNamespace,
					...args,
				],
				{ env: { ...process.env, SYNTHETIC_HISTORY: state }, encoding: "utf8" },
			),
		);
	const revision = (version: number, status: string) => ({
		...record,
		metadata: {
			...metadata,
			name: "sh.helm.release.v1.fixture.v" + version,
			uid: "source-" + version,
			labels: { ...metadata.labels, version: String(version), status },
		},
		data: {
			release: encode({
				...release,
				manifest: JSON.stringify(documents[0]),
				hooks: [],
				version,
				info: { status },
			}),
		},
	});
	const copy = "deploy/ack/copy-helm-history.ts";
	const stage = revision(1, "deployed");
	writeFileSync(state, JSON.stringify({ "123": { [first]: stage }, true: {} }));
	const original = run(copy).planSha256;
	run(copy, "--apply", original);
	const db = JSON.parse(readFileSync(state, "utf8"));
	const proof = join(temp, "original.json");
	writeFileSync(
		proof,
		JSON.stringify({
			sourceUid: "uid-123",
			targetUid: "uid-true",
			sourceBefore: [
				{
					revision: 1,
					status: "deployed",
					uid: stage.metadata.uid,
					resourceVersion: stage.metadata.resourceVersion,
					payloadSha256: createHash("sha256")
						.update(stage.data.release)
						.digest("hex"),
				},
			],
		}),
	);
	const active = revision(2, "deployed");
	db["123"] = {
		[first]: revision(1, "superseded"),
		[active.metadata.name]: active,
	};
	writeFileSync(state, JSON.stringify(db));
	const planFile = join(temp, "plan.json");
	const refresh = run(
		copy,
		"--refresh-from",
		original,
		"--refresh-proof",
		proof,
		"--refresh-plan",
		planFile,
	);
	assert.deepEqual(
		refresh.actions.map((step: { action: string }) => step.action),
		["replace", "create"],
	);
	assert.equal(
		run(copy, "--refresh-plan", planFile, "--apply", refresh.planSha256)
			.changed,
		2,
	);
	assert.equal(
		run(copy, "--refresh-plan", planFile, "--apply", refresh.planSha256)
			.changed,
		0,
	);
	assert.equal(run(copy).remaining, 0);
	assert.equal(
		run(
			"deploy/ack/helm-object-ownership.ts",
			"--plan",
			join(temp, "owners.json"),
		).objects,
		1,
	);
	assert.deepEqual(JSON.parse(readFileSync(state, "utf8"))["123"], db["123"]);
});
