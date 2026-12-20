import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
	installP1PreviewPlatformAccess,
	verifyP1PreviewPlatformAccess,
} from "../deploy/ack/preview-platform-access.ts";
import { previewNamespace } from "../deploy/ack/preview-slot.ts";

const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
const namespace = previewNamespace("p1");
const manager = "agent-infra-preview-installer";
const marker = "agent-infra.agora.io/p1-platform";
const managedBy = "app.kubernetes.io/managed-by";
const initialValues = {
	operations: {
		enabled: true,
		clusterReads: false,
		namespacePrefixedRoleName: true,
	},
	sessionRuntimeScheduling: { enabled: true, manageAdmissionPolicy: false },
	agentWorkloadScheduling: { enabled: true, manageAdmissionPolicy: false },
};

const expectedOrder = [
	"ClusterRole",
	"ClusterRoleBinding",
	"MutatingAdmissionPolicy",
	"MutatingAdmissionPolicyBinding",
	"ValidatingAdmissionPolicy",
	"ValidatingAdmissionPolicyBinding",
];
const ownership = { message: "P1_PLATFORM_OWNERSHIP_MISMATCH" };
const mismatch = { message: "P1_PLATFORM_CONTENT_MISMATCH" };

function fixture(t, asynchronous = false) {
	const work = mkdtempSync(join(tmpdir(), "p1-platform-install-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const target = { id: "p1", namespace, laneRoot: work };
	writeFileSync(join(work, "values-p1.yaml"), JSON.stringify(initialValues));
	writeFileSync(join(work, "values-generic-chart-p1.yaml"), "{}\n");
	const store = {};
	const events = [];
	const writes = [];
	const faults = {};
	const kube = (args, input) => {
		const [operation, resource] = args;
		if (resource === "--dry-run=client") {
			assert.deepEqual(args, [
				"create",
				"--dry-run=client",
				"--validate=false",
				"-f",
				"-",
				"-o",
				"json",
			]);
			const object = parse(input);
			return JSON.stringify(faults.projection?.(object) ?? object);
		}
		if (operation === "get") {
			const kind = resource.split(".")[0];
			assert.ok(expectedOrder.includes(kind));
			const group = kind.startsWith("ClusterRole")
				? "rbac.authorization.k8s.io"
				: "admissionregistration.k8s.io";
			assert.equal(resource, kind + "." + group);
			const suffix = kind.startsWith("ClusterRole")
				? "operations"
				: kind.startsWith("Mutating")
					? "session-eci"
					: "agent-workload-eci";
			assert.deepEqual(args.slice(2), [
				namespace + "-" + suffix,
				"--ignore-not-found",
				"-o",
				"json",
			]);
			events.push("get " + kind);
			if (faults.raw) return faults.raw;
			const value = store[kind];
			return value
				? JSON.stringify(faults.read?.(structuredClone(value), events) ?? value)
				: "";
		}
		assert.ok(operation === "create" || operation === "replace");
		assert.deepEqual(args.slice(1), ["--field-manager=" + manager, "-f", "-"]);
		const object = JSON.parse(input);
		const { kind } = object;
		const old = store[kind];
		if (operation === "create") {
			assert.equal(old, undefined);
			assert.equal(object.metadata.resourceVersion, undefined);
		} else {
			assert.ok(old);
			assert.equal(
				object.metadata.resourceVersion,
				old.metadata.resourceVersion,
			);
		}
		events.push(operation + " " + kind);
		writes.push({ operation, object: structuredClone(object) });
		if (faults.conflict) throw new Error("synthetic version conflict");
		store[kind] = {
			...object,
			metadata: {
				...object.metadata,
				uid: "synthetic-" + kind,
				resourceVersion: "42",
			},
		};
		if (faults.lost) throw new Error("private synthetic lost response");
		return "";
	};
	let pending = false;
	const client = asynchronous
		? async (...args) => {
				assert.equal(pending, false, "platform commands must be sequential");
				pending = true;
				try {
					await new Promise((resolve) => setImmediate(resolve));
					return kube(...args);
				} finally {
					pending = false;
				}
			}
		: kube;
	return {
		target,
		store,
		events,
		writes,
		faults,
		install: (selected = target) =>
			installP1PreviewPlatformAccess(
				selected,
				chart,
				work,
				process.env,
				client,
			),
		verify: () =>
			verifyP1PreviewPlatformAccess(target, chart, work, process.env, client),
		clear() {
			events.length = 0;
			writes.length = 0;
		},
	};
}

test("p1 creates the six previously installed platform objects and reads each one back", (t) => {
	const f = fixture(t);
	f.install();
	assert.deepEqual(
		f.writes.map(({ operation, object }) => [operation, object.kind]),
		expectedOrder.map((kind) => ["create", kind]),
	);
	assert.deepEqual(
		f.events,
		expectedOrder.flatMap((kind) => [
			"get " + kind,
			"create " + kind,
			"get " + kind,
		]),
	);
	for (const { object } of f.writes) {
		assert.equal(object.metadata.namespace, undefined);
		assert.deepEqual(object.metadata.annotations, { [marker]: "p1" });
		assert.equal(object.metadata.labels[managedBy], manager);
	}
	f.clear();
	f.verify();
	assert.deepEqual(
		f.events,
		expectedOrder.map((kind) => "get " + kind),
	);
	assert.deepEqual(f.writes, []);
	f.clear();
	f.install();
	assert.deepEqual(
		f.events,
		expectedOrder.flatMap((kind) => ["get " + kind, "get " + kind]),
	);
	assert.deepEqual(f.writes, []);
});

test("p1 verify fails read-only when an object is missing or its RBAC rules drift", (t) => {
	const f = fixture(t);
	assert.throws(f.verify, mismatch);
	assert.deepEqual(f.events, ["get ClusterRole"]);
	f.install();
	f.clear();
	f.store.ClusterRole.rules = [];
	assert.throws(f.verify, mismatch);
	assert.deepEqual(f.events, ["get ClusterRole"]);
	assert.deepEqual(f.writes, []);
});

test("p1 replaces drift using the observed resourceVersion and exact chart content", (t) => {
	const f = fixture(t);
	f.install();
	const approved = structuredClone(f.store.ClusterRole);
	f.clear();
	f.store.ClusterRole.rules = [];
	f.store.ClusterRole.metadata.resourceVersion = "47";
	f.install();
	const { operation, object } = f.writes[0];
	assert.equal(operation, "replace");
	assert.equal(object.metadata.resourceVersion, "47");
	assert.deepEqual(object.rules, approved.rules);
	assert.equal(f.writes.length, 1);
	assert.deepEqual(f.events.slice(0, 3), [
		"get ClusterRole",
		"replace ClusterRole",
		"get ClusterRole",
	]);
	assert.deepEqual(f.store.ClusterRole, approved);
});

test("p1 refuses objects belonging to Helm, another installer or a deletion", (t) => {
	const f = fixture(t);
	f.install();
	const approved = structuredClone(f.store.ClusterRole);
	for (const change of [
		(meta) => {
			meta.annotations["meta.helm.sh/release-name"] = "other";
		},
		(meta) => {
			meta.annotations["meta.helm.sh/release-namespace"] = "other";
		},
		(meta) => {
			meta.annotations[marker] = "different";
		},
		(meta) => {
			meta.labels[managedBy] = "another-installer";
		},
		(meta) => {
			meta.deletionTimestamp = "synthetic";
		},
	]) {
		f.clear();
		f.store.ClusterRole = structuredClone(approved);
		change(f.store.ClusterRole.metadata);
		f.store.ClusterRole.rules = [];
		assert.throws(f.install, ownership);
		assert.deepEqual(f.events, ["get ClusterRole"]);
		assert.deepEqual(f.writes, []);
	}
});

test("p1 rejects another slot or a malformed projection before any object I/O", (t) => {
	const f = fixture(t);
	assert.throws(() => f.install({ ...f.target, id: "p3" }), {
		message: "P1_PLATFORM_TEMPLATE_INVALID",
	});
	assert.throws(
		() => f.install({ ...f.target, namespace: previewNamespace("p3") }),
		{ message: "P1_PLATFORM_TEMPLATE_INVALID" },
	);
	f.faults.projection = (object) => {
		if (object.kind === "ClusterRole") object.metadata.namespace = namespace;
	};
	assert.throws(f.install, { message: "P1_PLATFORM_TEMPLATE_INVALID" });
	assert.deepEqual(f.events, []);
});

test("p1 stops on an unknown write and on readback ownership, identity or content drift", (t) => {
	const f = fixture(t);
	f.faults.lost = true;
	assert.throws(f.install, { message: "P1_PLATFORM_ACCESS_FAILED" });
	assert.deepEqual(f.events, ["get ClusterRole", "create ClusterRole"]);
	assert.deepEqual(Object.keys(f.store), ["ClusterRole"]);
	f.faults.lost = false;
	for (const [change, error] of [
		[
			(object) => {
				delete object.metadata.annotations[marker];
			},
			ownership,
		],
		[
			(object) => {
				object.metadata.uid = "recreated";
			},
			mismatch,
		],
		[
			(object) => {
				object.rules = [];
			},
			mismatch,
		],
	]) {
		f.clear();
		f.faults.read = (object, events) => {
			if (events.length > 1) change(object);
			return object;
		};
		assert.throws(f.install, error);
		assert.deepEqual(f.events, ["get ClusterRole", "get ClusterRole"]);
		assert.deepEqual(f.writes, []);
	}
});

test("p1 rejects missing versions and write conflicts without an unconditional replace", (t) => {
	const f = fixture(t);
	f.install();
	f.clear();
	f.store.ClusterRole.rules = [];
	delete f.store.ClusterRole.metadata.resourceVersion;
	assert.throws(f.install, ownership);
	assert.deepEqual(f.events, ["get ClusterRole"]);
	assert.deepEqual(f.writes, []);

	f.clear();
	f.store.ClusterRole.metadata.resourceVersion = "48";
	f.faults.conflict = true;
	assert.throws(f.install, { message: "P1_PLATFORM_ACCESS_FAILED" });
	assert.deepEqual(f.events, ["get ClusterRole", "replace ClusterRole"]);
	assert.equal(f.writes[0].object.metadata.resourceVersion, "48");
	assert.deepEqual(f.store.ClusterRole.rules, []);
});

test("p1 accepts API admission defaults and rejects an ambiguous lookup or post-create readback", (t) => {
	const f = fixture(t);
	f.faults.raw = "null";
	assert.throws(f.install, { message: "P1_PLATFORM_ACCESS_FAILED" });
	assert.deepEqual(f.events, ["get ClusterRole"]);
	assert.deepEqual(f.writes, []);

	delete f.faults.raw;
	f.clear();
	f.faults.read = (object) => {
		object.metadata.annotations["meta.helm.sh/release-namespace"] = "external";
		return object;
	};
	assert.throws(f.install, ownership);
	assert.deepEqual(f.events, [
		"get ClusterRole",
		"create ClusterRole",
		"get ClusterRole",
	]);
	assert.equal(f.writes.length, 1);

	delete f.faults.read;
	f.install();
	f.clear();
	for (const object of Object.values(f.store)) {
		const match = object.spec?.matchConstraints ?? object.spec?.matchResources;
		if (!match) continue;
		match.matchPolicy = "Equivalent";
		for (const rule of match.resourceRules ?? []) rule.scope ??= "*";
	}
	f.verify();
	f.install();
	assert.deepEqual(f.writes, []);
});

test("the six-object install accepts a delayed client and never repeats a lost write", async (t) => {
	const f = fixture(t, true);
	await f.install();
	assert.deepEqual(
		f.events,
		expectedOrder.flatMap((kind) => [
			"get " + kind,
			"create " + kind,
			"get " + kind,
		]),
	);
	f.clear();
	await f.verify();
	assert.deepEqual(
		f.events,
		expectedOrder.map((kind) => "get " + kind),
	);
	assert.deepEqual(f.writes, []);

	const lost = fixture(t, true);
	lost.faults.lost = true;
	await assert.rejects(lost.install(), {
		message: "P1_PLATFORM_ACCESS_FAILED",
	});
	assert.deepEqual(lost.events, ["get ClusterRole", "create ClusterRole"]);
	assert.equal(lost.writes.length, 1);
	assert.ok(lost.store.ClusterRole);
});
