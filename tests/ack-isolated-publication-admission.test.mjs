import assert from "node:assert/strict";
import test from "node:test";
import {
	assemblyCreateGuard,
	assertAssemblyCreateGuard,
} from "../deploy/ack/isolated-publication-admission.ts";

const namespace = "ack-community-m1-4405";
const history = "sh.helm.release.v1.ack4519-d215.v30";
const receipt = {
	status: "planned",
	executorSource: "a".repeat(40),
	plan: "b".repeat(64),
	createGuard: {
		actor:
			"github:repo:AgoraIO-Extensions@123/agent-infra@456:environment:ack-4405-publication-assembly",
		namespaceUid: "11111111-2222-4333-8444-555555555555",
	},
	writes: [
		["secrets", history],
		["secrets", "ack4519-api-configuration-fixture-0000000000"],
		["secrets", "ack4519-worker-configuration-fixture-1111111111"],
		["configmaps", "agent-infra-publication-proxy"],
		["configmaps", "agent-infra-publication-admin-000000000000"],
		["services", "agent-infra-template-publication"],
	].map(([resource, name]) => ({
		group: "",
		resource,
		name,
		namespace,
		verb: "create",
	})),
};

test("the publication guard binds namespaced creates to the original actor, namespace UID and plan names", () => {
	const {
		items: [policy, binding],
	} = assemblyCreateGuard(receipt);
	assert.deepEqual(policy.spec.matchConstraints.resourceRules, [
		{
			apiGroups: [""],
			apiVersions: ["v1"],
			operations: ["CREATE"],
			resources: ["secrets", "configmaps", "services"],
			scope: "Namespaced",
		},
	]);
	assert.equal(policy.spec.failurePolicy, "Fail");
	assert.equal(
		policy.spec.matchConditions[0].expression,
		`request.userInfo.username == "${receipt.createGuard.actor}"`,
	);
	assert.deepEqual(binding.spec, {
		policyName: policy.metadata.name,
		validationActions: ["Deny"],
	});
	const validations = policy.spec.validations
		.map(({ expression }) => expression)
		.join("\n");
	for (const value of [
		namespace,
		receipt.createGuard.namespaceUid,
		...receipt.writes.map(({ name }) => name),
		"pending-upgrade",
		"helm.sh/release.v1",
	]) {
		assert.ok(validations.includes(JSON.stringify(value)), value);
	}
	assert.throws(
		() =>
			assemblyCreateGuard({
				...receipt,
				writes: [
					...receipt.writes,
					{ ...receipt.writes[0], name: "arbitrary" },
				],
			}),
		/CREATE_GUARD_INVALID/,
	);
	assert.throws(
		() =>
			assemblyCreateGuard({
				...receipt,
				createGuard: { ...receipt.createGuard, actor: "system:admin" },
			}),
		/CREATE_GUARD_INVALID/,
	);
});

test("the writer requires the exact current bound policy and its named denial for each CREATE collection", () => {
	const expected = assemblyCreateGuard(receipt);
	const live = structuredClone(expected.items);
	live[0].metadata.generation = 2;
	// MatchResources defaulted by Kubernetes 1.36.1 before API readback.
	live[0].spec.matchConstraints.namespaceSelector = {};
	live[0].spec.matchConstraints.objectSelector = {};
	live[0].status = { observedGeneration: 2, typeChecking: {} };
	const paths = [];
	const check = (probe) =>
		assertAssemblyCreateGuard(
			expected,
			(kind) => live.find((row) => row.kind === kind),
			probe,
		);
	const denial =
		"Error from server (Forbidden): ValidatingAdmissionPolicy 'ack4405-publication-assembly-create' with binding 'ack4405-publication-assembly-create' denied request: ACK_4405_PUBLICATION_CREATE_OUTSIDE_APPROVED_PLAN";
	const deny = { status: 1, stderr: denial, stdout: "" };
	assert.doesNotThrow(() =>
		check((path, object) => {
			paths.push(path);
			return object.metadata.name === history
				? { status: 0, stdout: JSON.stringify(object), stderr: "" }
				: deny;
		}),
	);
	assert.deepEqual(
		paths,
		["secrets", "configmaps", "services", "secrets"].map(
			(resource) => `/api/v1/namespaces/${namespace}/${resource}?dryRun=All`,
		),
	);
	assert.throws(
		() =>
			check(() => ({ ...deny, stderr: "a different policy denied the probe" })),
		/CREATE_GUARD_UNVERIFIED/,
	);
	assert.throws(() => check(() => deny), /CREATE_GUARD_UNVERIFIED/);
	for (const selector of ["namespaceSelector", "objectSelector"]) {
		live[0].spec.matchConstraints[selector] = {
			matchLabels: { other: "scope" },
		};
		assert.throws(() => check(() => deny), /CREATE_GUARD_UNVERIFIED/);
		live[0].spec.matchConstraints[selector] = {};
	}
	live[1].spec.validationActions = ["Warn"];
	assert.throws(() => check(() => deny), /CREATE_GUARD_UNVERIFIED/);
});
