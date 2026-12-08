import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	bootstrapObjects,
	namespaceBindingLabel,
	namespaceUidPattern,
	positiveInteger,
	writerIdentity,
} from "./bootstrap.ts";
import { namespace, ordered } from "./objects.ts";

// Only the interrupted installation identified in the original #5122 receipt.
const namespaceUid = "7c10ed82-51c9-4258-a346-0afd6e938246";
const originalPackage = "50a9c273bb483146e955daad1104d6d944598de8d5ef2b98521d231ea91bec74";
const originalWrites = [
	{ index: 0, uid: "71324d7e-76f3-48bf-b6ec-0450fd9e0c81", rv: "74052233" },
	{ index: 2, uid: "41f81b9f-ccc3-4832-8d1d-dc4f5bc49066", rv: "74052260" },
	{ index: 4, uid: "e3f8319a-b5a2-49a9-a281-b01569401e27", rv: "74052318" },
];
const deployment = 4;
const policy = "ValidatingAdmissionPolicy";
const binding = "ValidatingAdmissionPolicyBinding";
const rbacOrder = ["Role", "ClusterRole", "RoleBinding", "ClusterRoleBinding"];

type ObjectRecord = {
	apiVersion: string;
	kind: string;
	metadata: {
		name: string;
		namespace?: string | null;
		uid?: string;
		resourceVersion?: string;
		generation?: number;
		deletionTimestamp?: string | null;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
		ownerReferences?: unknown[];
		finalizers?: string[];
	};
	spec?: unknown;
	status?: {
		phase?: string;
		observedGeneration?: number;
		typeChecking?: { expressionWarnings?: unknown[] };
	};
};
export type Snapshot = {
	namespace: ObjectRecord;
	installationPresent: boolean;
	unexpectedAccess: boolean;
	created: ObjectRecord[];
	live: (ObjectRecord | null)[];
	writes: (ObjectRecord | null)[];
};
type Stage = "repair" | "bindings" | "rbac" | "finish";

function same(left: unknown, right: unknown) {
	return isDeepStrictEqual(ordered(left), ordered(right));
}

function identity({ apiVersion, kind, metadata }: ObjectRecord) {
	return [apiVersion, kind, metadata.name, metadata.namespace ?? null];
}

function definition({ metadata, status: _status, ...fields }: ObjectRecord) {
	const { name, namespace, labels, annotations, ownerReferences, finalizers } = metadata;
	return { ...fields, metadata: { name, namespace: namespace ?? null, labels, annotations, ownerReferences, finalizers } };
}

export function deploymentPolicyPatch(uid: string, resourceVersion: string, spec: unknown) {
	return [
		{ op: "test", path: "/metadata/uid", value: uid },
		{ op: "test", path: "/metadata/resourceVersion", value: resourceVersion },
		{ op: "replace", path: "/spec", value: spec },
	];
}

function withoutChangedExpressions(object: ObjectRecord) {
	const copy = structuredClone(object);
	const spec = copy.spec as { validations: { expression: string }[] };
	assert.ok(spec?.validations?.length === 5);
	for (const index of [3, 4]) {
		assert.equal(typeof spec.validations[index].expression, "string");
		spec.validations[index].expression = "";
	}
	return copy;
}

function verifyObserved(object: ObjectRecord) {
	const check = object.status?.typeChecking;
	assert.ok(
		object.status?.observedGeneration === object.metadata.generation &&
			check && typeof check === "object" && !Array.isArray(check) &&
			(check.expressionWarnings === undefined ||
				(Array.isArray(check.expressionWarnings) && check.expressionWarnings.length === 0)),
		`Current generation is not verified: ${object.metadata.name}`,
	);
}

function verifyLive(object: ObjectRecord | null, desired: ObjectRecord, receipt: ObjectRecord, generation?: number): asserts object is ObjectRecord {
	assert.ok(object && same(identity(receipt), identity(desired)), `Missing object or receipt: ${desired.metadata.name}`);
	assert.ok(
		same(definition(object), definition(desired)) &&
			!object.metadata.deletionTimestamp &&
			namespaceUidPattern.test(receipt.metadata.uid ?? "") &&
			object.metadata.uid === receipt.metadata.uid &&
			positiveInteger.test(receipt.metadata.resourceVersion ?? "") &&
			positiveInteger.test(object.metadata.resourceVersion ?? "") &&
			BigInt(object.metadata.resourceVersion!) >= BigInt(receipt.metadata.resourceVersion!) &&
			object.metadata.generation === generation && receipt.metadata.generation === generation,
		`Object drift: ${desired.kind}/${desired.metadata.name}`,
	);
}

export function planBootstrapResume(stage: Stage, original: ObjectRecord[], desired: ObjectRecord[], snapshot: Snapshot) {
	const { live, writes, created } = snapshot;
	assert.ok(original.length === 18 && desired.length === 18 && live.length === 18 && writes.length === 18 && created.length === 3);
	const ns = snapshot.namespace;
	assert.ok(
		same(identity(ns), ["v1", "Namespace", namespace, null]) &&
			ns.metadata.uid === namespaceUid && ns.metadata.labels?.[namespaceBindingLabel] === namespaceUid &&
			positiveInteger.test(ns.metadata.resourceVersion ?? "") &&
			ns.status?.phase === "Active" && !ns.metadata.deletionTimestamp,
		"Original namespace UID or binding drifted",
	);
	assert.ok(
		snapshot.installationPresent === false &&
			snapshot.unexpectedAccess === false,
		"Unexpected installation binding or writer authorization",
	);
	for (const [position, { index, uid, rv }] of originalWrites.entries()) {
		const receipt = created[position];
		assert.ok(
			same(identity(receipt), identity(original[index])) &&
				receipt.metadata.uid === uid && receipt.metadata.resourceVersion === rv && receipt.metadata.generation === 1,
			"Original Policy create receipt does not match",
		);
	}

	const create: ObjectRecord[] = [];
	for (const [index, item] of desired.entries()) {
		const priorIndex = originalWrites.findIndex((entry) => entry.index === index);
		const before = original[index];
		assert.ok(index === deployment ? same(withoutChangedExpressions(before), withoutChangedExpressions(item)) : same(before, item),
			`Unexpected source change: ${item.kind}/${item.metadata.name}`);
		if (priorIndex >= 0 && (index !== deployment || stage === "repair")) {
			const existing = live[index];
			verifyLive(existing, before, created[priorIndex], 1);
			assert.equal(writes[index], null);
			if (index !== deployment) verifyObserved(existing);
			continue;
		}

		const required = stage === "finish" ||
			(stage !== "repair" && item.kind === policy) ||
			(stage === "rbac" && item.kind === binding);
		if (required) {
			const receipt = writes[index];
			assert.ok(receipt, `Missing write receipt: ${item.kind}/${item.metadata.name}`);
			if (index === deployment) assert.equal(receipt.metadata.uid, created[2].metadata.uid);
			const existing = live[index];
			verifyLive(existing, item, receipt, index === deployment ? 2 : (item.kind === policy || item.kind === binding ? 1 : undefined));
			if (item.kind === policy) verifyObserved(existing);
			continue;
		}
		assert.ok(live[index] === null && writes[index] === null, `Unexpected existing object: ${item.kind}/${item.metadata.name}`);
		if ((stage === "repair" && item.kind === policy) ||
			(stage === "bindings" && item.kind === binding) || stage === "rbac") create.push(item);
	}

	let patch: ReturnType<typeof deploymentPolicyPatch> | undefined;
	if (stage === "repair") {
		const existing = live[deployment];
		assert.ok(existing?.metadata.uid && existing.metadata.resourceVersion);
		patch = deploymentPolicyPatch(existing.metadata.uid, existing.metadata.resourceVersion, desired[deployment].spec);
	}
	return {
		patch,
		create: stage === "rbac" ? rbacOrder.flatMap((kind) => create.filter((item) => item.kind === kind)) : create,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [stage, originalPath, snapshotPath, ownerId, repositoryId] = process.argv.slice(2);
	try {
		assert.ok(stage === "repair" || stage === "bindings" || stage === "rbac" || stage === "finish");
		const bytes = readFileSync(originalPath);
		assert.equal(createHash("sha256").update(bytes).digest("hex"), originalPackage, "Unexpected original bootstrap package");
		const original = JSON.parse(bytes.toString("utf8"));
		assert.ok(original.apiVersion === "v1" && original.kind === "List");
		const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
		const desired = bootstrapObjects(namespaceUid, writerIdentity(ownerId, repositoryId));
		console.log(JSON.stringify(planBootstrapResume(stage, original.items, desired, snapshot)));
	} catch (error) {
		console.error(`Bootstrap resume stopped: ${error instanceof Error ? error.message : "invalid evidence"}`);
		process.exitCode = 1;
	}
}
