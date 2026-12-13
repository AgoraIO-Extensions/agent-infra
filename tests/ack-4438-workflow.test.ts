import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import {
	bootstrapObjects,
	writerIdentity,
} from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	installationBoundaryDigest,
	workflowInput,
} from "../deploy/ack/external-service-acceptance/executor.ts";
import {
	controllerDeployment,
	controllerNamespace,
	controllerSelector,
	declaredObjects,
	ingressControllerDigest,
	repository,
	routeDefinition,
	workflowPath,
} from "../deploy/ack/external-service-acceptance/objects.ts";

const trusted = {
	GITHUB_REPOSITORY: repository,
	GITHUB_EVENT_NAME: "workflow_dispatch",
	GITHUB_REF: "refs/heads/main",
	GITHUB_REF_PROTECTED: "true",
	GITHUB_WORKFLOW_REF: `${repository}/${workflowPath}@refs/heads/main`,
	GITHUB_SHA: "a".repeat(40),
	GITHUB_WORKFLOW_SHA: "a".repeat(40),
	ACK_4438_SOURCE_TREE: "b".repeat(40),
	GITHUB_RUN_ID: "10",
	GITHUB_RUN_ATTEMPT: "2",
	ACK_4438_OPERATION: "restore",
};

test("executor rejects unprotected, non-main and foreign workflow sources before cluster access", () => {
	assert.equal(workflowInput(trusted).operation, "restore");
	for (const changes of [
		{ GITHUB_REF: "refs/pull/10/merge" },
		{ GITHUB_REF_PROTECTED: "false" },
		{ GITHUB_EVENT_NAME: "pull_request_target" },
		{ GITHUB_REPOSITORY: "someone/agent-infra" },
		{
			GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main`,
		},
		{ GITHUB_WORKFLOW_SHA: "b".repeat(40) },
	]) {
		assert.throws(
			() => workflowInput({ ...trusted, ...changes }),
			/UNTRUSTED_SOURCE/,
		);
	}
	assert.throws(
		() => workflowInput({ ...trusted, ACK_4438_OPERATION: "cleanup" }),
		/ORIGINAL_RUN_INVALID/,
	);
	assert.throws(
		() =>
			workflowInput({
				...trusted,
				ACK_4438_ORIGINAL_RUN: "10",
				ACK_4438_ORIGINAL_ATTEMPT: "2",
			}),
		/ORIGINAL_RUN_INVALID/,
	);
	assert.throws(
		() =>
			workflowInput({
				...trusted,
				ACK_4438_ORIGINAL_RUN: "8&&kubectl",
				ACK_4438_ORIGINAL_ATTEMPT: "1",
			}),
		/ORIGINAL_RUN_INVALID/,
	);
});

test("installer binds the exact ACK-mapped OIDC username in RBAC and admission", () => {
	const canonical =
		"github:repo:AgoraIO-Extensions@10/agent-infra@20:environment:ack-4438-receivers";
	const uid = "12345678-1234-1234-1234-123456789abc";
	const bundle = bootstrapObjects(uid, writerIdentity("10", "20"));
	const bindings = bundle.filter((object) => "subjects" in object);
	assert.equal(bindings.length, 3);
	for (const binding of bindings) {
		assert.ok("subjects" in binding);
		assert.deepEqual(binding.subjects, [
			{
				apiGroup: "rbac.authorization.k8s.io",
				kind: "User",
				name: canonical,
			},
		]);
	}
	const policies = bundle.filter(
		(object) => "spec" in object && object.kind === "ValidatingAdmissionPolicy",
	);
	assert.equal(policies.length, 6);
	for (const policy of policies) {
		assert.ok("spec" in policy && "matchConditions" in policy.spec);
		assert.deepEqual(policy.spec.matchConditions, [
			{
				name: "dedicated-oidc",
				expression: `request.userInfo.username == ${JSON.stringify(canonical)}`,
			},
		]);
	}
});

test("installer render binds only non-secret writer operations and the fixed candidate", () => {
	const writer = writerIdentity("10", "20");
	const uid = "12345678-1234-1234-1234-123456789abc";
	const bundle = bootstrapObjects(uid, writer);
	const declaration = declaredObjects();
	assert.equal(declaration.objects.length, 9);
	assert.equal(
		bundle.filter(({ kind }) => kind === "ValidatingAdmissionPolicy").length,
		6,
	);
	for (const object of bundle) {
		if ("rules" in object) {
			for (const rule of object.rules ?? []) {
				assert.ok(!rule.resources.includes("secrets"));
				assert.ok(!rule.resources.includes("*"));
				assert.ok(!rule.verbs.includes("patch"));
				assert.ok(!rule.verbs.includes("update"));
			}
		}
		if (object.kind === "ValidatingAdmissionPolicy" && "spec" in object) {
			const spec = JSON.stringify(object.spec);
			assert.match(spec, /Receiver namespace UID/);
			assert.ok(spec.includes(uid));
			assert.ok(spec.includes(writer));
		}
	}
	const workflow = parse(
		readFileSync(new URL(`../${workflowPath}`, import.meta.url), "utf8"),
	);
	assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).sort(), [
		"operation",
		"original-attempt",
		"original-run-id",
		"pull-isolation-checkpoint",
	]);
	assert.deepEqual(
		workflow.on.workflow_dispatch.inputs["pull-isolation-checkpoint"],
		{
			description: "Status only; SHA256 of the installer isolation snapshot",
			type: "string",
			required: false,
		},
	);
	assert.equal(
		workflow.jobs.receiver.env.ACK_4438_ISOLATION_CHECKPOINT,
		"${{ inputs.pull-isolation-checkpoint }}",
	);
	assert.equal(workflow.jobs.receiver.environment, "ack-4438-receivers");
	assert.equal(workflow.jobs.receiver["runs-on"], "agent-infra-deploy");
	assert.match(workflow.jobs.receiver.if, /github\.ref_protected/);
	assert.match(
		workflow.concurrency.group,
		/inputs\.operation != 'status' && 'ack-4438-receivers-write'/,
	);
	assert.equal(workflow.concurrency["cancel-in-progress"], false);
});

test("the receiver Deployment policy closes each Pod security context to the reviewed fields", () => {
	const writer = writerIdentity("10", "20");
	const uid = "12345678-1234-1234-1234-123456789abc";
	const policy = bootstrapObjects(uid, writer).find(
		(object) =>
			object.kind === "ValidatingAdmissionPolicy" &&
			object.metadata.name === "ack-4438-receivers-deployment",
	);
	assert.ok(
		policy &&
			"spec" in policy &&
			"validations" in policy.spec &&
			policy.spec.validations,
	);
	const validations = policy.spec.validations.filter(
		({ message }) =>
			message === "Receiver object differs from the reviewed declaration",
	);
	assert.equal(validations.length, 2);
	for (const { expression } of validations) {
		assert.ok(
			expression.includes(
				'dyn(object.spec.template.spec.securityContext).all(key, key in ["runAsNonRoot","runAsUser","runAsGroup","seccompProfile"])',
			),
			"rejects Pod security settings outside the reviewed field set",
		);
		assert.ok(
			expression.includes(
				'dyn(object.spec.template.spec.securityContext.seccompProfile).all(key, key in ["type"])',
			),
			"rejects unreviewed nested security settings",
		);
	}
});

test("installation evidence binds ingress inputs and issuer spec independently of cleanup approval", () => {
	const metadata = {
		name: controllerDeployment,
		namespace: controllerNamespace,
		uid: "controller-uid",
	};
	const controller = {
		metadata,
		spec: {
			selector: { matchLabels: controllerSelector },
			template: { name: "controller" },
		},
	};
	const config = { metadata, data: { "ssl-redirect": "true" } };
	const service = {
		metadata,
		spec: { externalTrafficPolicy: "Cluster" },
		status: { loadBalancer: { ingress: [{ ip: "192.0.2.10" }] } },
	};
	const controllerDigest = ingressControllerDigest(controller, config, service);
	assert.ok(controllerDigest);
	assert.notEqual(
		ingressControllerDigest(
			controller,
			{ ...config, data: { "ssl-redirect": "false" } },
			service,
		),
		controllerDigest,
	);
	assert.notEqual(
		ingressControllerDigest(controller, config, {
			...service,
			spec: { externalTrafficPolicy: "Local" },
		}),
		controllerDigest,
	);
	assert.equal(
		ingressControllerDigest(
			{ ...controller, spec: { ...controller.spec, selector: {} } },
			config,
			service,
		),
		null,
	);
	const binding = {
		namespaceUid: "namespace-uid",
		declarationDigest: "declaration",
		accessReceiptSha256: "access",
		networkReceiptSha256: "network",
		materialReceiptSha256: "material",
		networkControllerDigest: controllerDigest,
	};
	const ingressClass = {
		metadata: { name: "class", uid: "class-uid" },
		spec: { controller: "approved" },
	};
	const issuer = {
		metadata: { name: "issuer", uid: "issuer-uid" },
		spec: { acme: { server: "https://issuer.invalid" } },
	};
	const baseline = installationBoundaryDigest(
		binding,
		controllerDigest,
		ingressClass,
		issuer,
	);
	assert.equal(
		installationBoundaryDigest(
			{
				...binding,
				cleanup: {
					runId: "1",
					attempt: "2",
					ownershipReceiptSha256: "ownership",
					fieldEvidenceSha256: "field",
				},
			},
			controllerDigest,
			ingressClass,
			issuer,
		),
		baseline,
	);
	assert.notEqual(
		installationBoundaryDigest(
			binding,
			controllerDigest,
			{
				...ingressClass,
				spec: { ...ingressClass.spec, parameters: { name: "new" } },
			},
			issuer,
		),
		baseline,
	);
	assert.notEqual(
		installationBoundaryDigest(binding, controllerDigest, ingressClass, {
			...issuer,
			spec: { acme: { server: "https://changed.invalid" } },
		}),
		baseline,
	);
	assert.notDeepEqual(
		routeDefinition(service),
		routeDefinition({
			...service,
			metadata: {
				...metadata,
				annotations: { "nginx.ingress.kubernetes.io/rewrite-target": "/" },
			},
		}),
	);
});
