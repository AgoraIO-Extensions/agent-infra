import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
	bootstrapObjects,
	namespaceBindingLabel,
	policyName,
	writerIdentity,
} from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	type InstallationAdmission,
	planBootstrapResume,
	type Snapshot,
} from "../deploy/ack/external-service-acceptance/bootstrap-resume.ts";
import {
	namespace,
	type ObjectKind,
	resourceTypes,
} from "../deploy/ack/external-service-acceptance/objects.ts";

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

const installer = "original-installer";
const callerSha256 = createHash("sha256").update(installer).digest("hex");

function admissionProbe(missing?: ObjectKind): InstallationAdmission {
	const writer = writerIdentity("10", "20");
	return {
		writer,
		namespaceUid,
		callerSha256,
		request(args, manifest) {
			if (args[0] === "get") {
				assert.deepEqual(args, ["get", "namespace", namespace, "-o", "json"]);
				return {
					status: 0,
					stdout: JSON.stringify(fixture().snapshot.namespace),
					stderr: "",
				};
			}
			if (!manifest) {
				assert.deepEqual(args, ["auth", "whoami", "-o", "json"]);
				return {
					status: 0,
					stdout: JSON.stringify({
						status: {
							userInfo: {
								username: installer,
								groups: ["original-group", "system:authenticated"],
							},
						},
					}),
					stderr: "",
				};
			}
			if (manifest.kind === "SelfSubjectAccessReview") {
				assert.deepEqual(args, ["create", "-f", "-", "-o", "json"]);
				const { name, resource, verb } = manifest.spec.resourceAttributes;
				assert.equal(verb, "impersonate");
				if (resource === "users") assert.equal(name, writer);
				else
					assert.ok(["original-group", "system:authenticated"].includes(name));
				return {
					status: 0,
					stdout: JSON.stringify({ status: { allowed: true } }),
					stderr: "",
				};
			}
			assert.deepEqual(args, [
				`--as=${writer}`,
				"--as-group=original-group",
				"--as-group=system:authenticated",
				"create",
				"--dry-run=server",
				"-f",
				"-",
				"-o",
				"json",
			]);
			assert.equal(manifest.metadata.namespace, namespace);
			const name = policyName(manifest.kind);
			return manifest.kind === missing
				? { status: 0, stdout: "dry-run accepted", stderr: "" }
				: {
						status: 1,
						stdout: "",
						stderr: `Error from server (Forbidden): ValidatingAdmissionPolicy '${name}' with binding '${name}' denied request: Receiver object differs from the reviewed declaration`,
					};
		},
	};
}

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
	assert.throws(
		() => planBootstrapResume("rbac", original, desired, snapshot),
		/admission probes required/u,
	);
	for (const kind of Object.keys(resourceTypes) as ObjectKind[]) {
		assert.throws(
			() =>
				planBootstrapResume(
					"rbac",
					original,
					desired,
					snapshot,
					admissionProbe(kind),
				),
			new RegExp(policyName(kind), "u"),
		);
	}
	const configmap = policyName("ConfigMap");
	const expected = `Error from server (Forbidden): ValidatingAdmissionPolicy '${configmap}' with binding '${configmap}' denied request: Receiver object differs from the reviewed declaration`;
	const unproven = [
		{
			status: 1,
			stderr: "Error from server (Forbidden): User cannot create configmaps",
		},
		{
			status: 1,
			stderr: expected.replace(
				"Receiver object differs from the reviewed declaration",
				"expression evaluation failed",
			),
		},
		{ status: null, stderr: expected },
		{ status: 0, stderr: expected },
	];
	for (const result of unproven) {
		const probe = admissionProbe();
		const request = probe.request;
		probe.request = (args, manifest) =>
			manifest && manifest.kind !== "SelfSubjectAccessReview"
				? { ...result, stdout: "" }
				: request(args, manifest);
		assert.throws(
			() => planBootstrapResume("rbac", original, desired, snapshot, probe),
			/Exact Deny probe was not observed/u,
		);
	}
	const unauthorized = admissionProbe();
	const request = unauthorized.request;
	unauthorized.request = (args, manifest) =>
		manifest?.kind === "SelfSubjectAccessReview"
			? {
					status: 0,
					stdout: JSON.stringify({ status: { allowed: false } }),
					stderr: "",
				}
			: request(args, manifest);
	assert.throws(
		() =>
			planBootstrapResume("rbac", original, desired, snapshot, unauthorized),
		/required existing impersonation/u,
	);
	const admitted = planBootstrapResume(
		"rbac",
		original,
		desired,
		snapshot,
		admissionProbe(),
	);
	assert.equal(admitted.denials?.length, 6);
	assert.deepEqual(
		admitted.create.map((object) => object.kind),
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
