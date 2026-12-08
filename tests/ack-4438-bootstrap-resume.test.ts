import assert from "node:assert/strict";
import test from "node:test";
import {
	bootstrapObjects,
	namespaceBindingLabel,
	writerIdentity,
} from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	planBootstrapResume,
	type Snapshot,
} from "../deploy/ack/external-service-acceptance/bootstrap-resume.ts";
import { namespace } from "../deploy/ack/external-service-acceptance/objects.ts";

const namespaceUid = "7c10ed82-51c9-4258-a346-0afd6e938246";
const desired = bootstrapObjects(namespaceUid, writerIdentity("10", "20"));

function fixture() {
	const original = structuredClone(desired);
	// Only the original Deployment validation expressions differ.
	const deployment = original[4];
	assert.ok(
		"spec" in deployment && deployment.spec && deployment.spec.validations,
	);
	deployment.spec.validations[3].expression = "original-a";
	deployment.spec.validations[4].expression = "original-b";
	const created = [
		[0, "71324d7e-76f3-48bf-b6ec-0450fd9e0c81", "74052233"],
		[2, "41f81b9f-ccc3-4832-8d1d-dc4f5bc49066", "74052260"],
		[4, "e3f8319a-b5a2-49a9-a281-b01569401e27", "74052318"],
	].map(([index, uid, resourceVersion]) => ({
		apiVersion: original[Number(index)].apiVersion,
		kind: original[Number(index)].kind,
		metadata: {
			name: original[Number(index)].metadata.name,
			uid: String(uid),
			resourceVersion: String(resourceVersion),
			generation: 1,
		},
	}));
	const observed = (generation: number) => ({
		observedGeneration: generation,
		typeChecking: {},
	});
	const live: Snapshot["live"] = original.map(() => null);
	for (const [i, index] of [0, 2, 4].entries()) {
		live[index] = {
			...original[index],
			metadata: {
				...created[i].metadata,
				resourceVersion: String(
					Number(created[i].metadata.resourceVersion) + 1,
				),
			},
			status: observed(1),
		};
	}
	const snapshot: Snapshot = {
		namespace: {
			apiVersion: "v1",
			kind: "Namespace",
			metadata: {
				name: namespace,
				uid: namespaceUid,
				resourceVersion: "74052221",
				labels: { [namespaceBindingLabel]: namespaceUid },
			},
			status: { phase: "Active" },
		},
		installationPresent: false,
		unexpectedAccess: false,
		created,
		live,
		writes: original.map(() => null),
	};
	return { original, snapshot, observed };
}

function stored(snapshot: Snapshot, index: number) {
	const item = snapshot.live[index];
	assert.ok(item);
	return item;
}

test("the fixed resume plans one Deployment CAS and the other missing policies", () => {
	const { original, snapshot } = fixture();
	const plan = planBootstrapResume("repair", original, desired, snapshot);
	assert.equal(plan.patch?.length, 3);
	assert.deepEqual(plan.patch?.slice(0, 2), [
		{
			op: "test",
			path: "/metadata/uid",
			value: "e3f8319a-b5a2-49a9-a281-b01569401e27",
		},
		{ op: "test", path: "/metadata/resourceVersion", value: "74052319" },
	]);
	assert.deepEqual(
		plan.create.map((object) => object.kind),
		Array(3).fill("ValidatingAdmissionPolicy"),
	);
});

test("unknown origin, drift and unexpected authorization stop the first write", () => {
	const attempts: ((snapshot: Snapshot) => void)[] = [
		(snapshot) => {
			snapshot.created[2].metadata.resourceVersion = "1";
		},
		(snapshot) => {
			stored(snapshot, 0).metadata.uid = "replacement";
		},
		(snapshot) => {
			stored(snapshot, 2).spec = {};
		},
		(snapshot) => {
			stored(snapshot, 4).metadata.resourceVersion = "74052317";
		},
		(snapshot) => {
			snapshot.live[1] = snapshot.created[0];
		},
		(snapshot) => {
			snapshot.live[13] = snapshot.created[0];
		},
		(snapshot) => {
			snapshot.installationPresent = true;
		},
		(snapshot) => {
			snapshot.unexpectedAccess = true;
		},
		(snapshot) => {
			snapshot.namespace.metadata.labels = {};
		},
	];
	for (const invalidate of attempts) {
		const { original, snapshot } = fixture();
		invalidate(snapshot);
		assert.throws(() =>
			planBootstrapResume("repair", original, desired, snapshot),
		);
	}
});

test("all six current Policy generations gate the Deny bindings, and all six recorded bindings gate RBAC", () => {
	const { original, snapshot, observed } = fixture();
	const store = (index: number, generation?: number) => {
		const object = desired[index];
		const metadata = {
			...object.metadata,
			uid:
				index === 4
					? snapshot.created[2].metadata.uid
					: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
			resourceVersion: String(74052340 + index),
			generation,
		};
		snapshot.writes[index] = {
			apiVersion: object.apiVersion,
			kind: object.kind,
			metadata,
		};
		snapshot.live[index] = {
			...object,
			metadata,
			...(object.kind === "ValidatingAdmissionPolicy" && generation
				? { status: observed(generation) }
				: {}),
		};
	};
	for (const index of [4, 6, 8, 10]) store(index, index === 4 ? 2 : 1);
	stored(snapshot, 4).status = observed(1);
	assert.throws(() =>
		planBootstrapResume("bindings", original, desired, snapshot),
	);
	stored(snapshot, 4).status = { observedGeneration: 2 };
	assert.throws(() =>
		planBootstrapResume("bindings", original, desired, snapshot),
	);
	stored(snapshot, 4).status = {
		observedGeneration: 2,
		typeChecking: { expressionWarnings: [{}] },
	};
	assert.throws(() =>
		planBootstrapResume("bindings", original, desired, snapshot),
	);
	stored(snapshot, 4).status = observed(2);
	assert.equal(
		planBootstrapResume("bindings", original, desired, snapshot).create.length,
		6,
	);
	for (const index of [1, 3, 5, 7, 9, 11]) store(index, 1);
	stored(snapshot, 11).spec = { validationActions: ["Warn"] };
	assert.throws(() => planBootstrapResume("rbac", original, desired, snapshot));
	store(11, 1);
	assert.deepEqual(
		planBootstrapResume("rbac", original, desired, snapshot).create.map(
			(object) => object.kind,
		),
		[
			"Role",
			"Role",
			"ClusterRole",
			"RoleBinding",
			"RoleBinding",
			"ClusterRoleBinding",
		],
	);
	for (const index of [12, 13, 14, 15, 16, 17]) store(index);
	assert.deepEqual(
		planBootstrapResume("finish", original, desired, snapshot).create,
		[],
	);
});
