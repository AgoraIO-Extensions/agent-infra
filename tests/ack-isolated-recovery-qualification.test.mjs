import assert from "node:assert/strict";
import test from "node:test";
import {
	recoveryNamespace,
	recoveryPublication,
} from "../deploy/ack/isolated-recovery-candidate.ts";
import {
	qualificationResources,
	qualificationWindow,
	readQualificationScope,
	verifyQualificationWindow,
} from "../deploy/ack/isolated-recovery-qualification.ts";

import { fixtureAdmits } from "./support/ack-recovery-qualification-api.mjs";

const owner = "c0d91f83-9f27-4a19-8191-ae73c60ddba0";
const actor =
	"github:repo:AgoraIO-Extensions@10/agent-infra@20:environment:ack-4405-maintenance";
const namespaceUid = "addead56-6710-4898-bcd1-548fab522ec2";
const sourceCommit = recoveryPublication.source;
const imageDigest = "sha256:" + "b".repeat(64);
const imageReference =
	"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@" + imageDigest;
const target = {
	namespace: recoveryNamespace,
	namespaceUid,
	clusterUid: "private-fixture-cluster",
	installationId: "fixture-installation",
	sourceCommit,
};
const supplied = {
	schemaVersion: 1,
	owner,
	actor,
	target,
	imageDigest,
	architecture: "linux/amd64",
	receiptUid: "581d789e-7dd0-4d7b-91ba-b4aa852ea01f",
	expiresAt: Date.now() + 300_000,
};

test("qualification scope permits one approved immutable image and derives five exact names", () => {
	const scope = readQualificationScope(supplied);
	const name = "ack-preflight-codex-c0d91f83";
	assert.equal(scope.name, name);
	assert.equal(scope.imageReference, imageReference);
	assert.equal(scope.binding.owner, owner);
	const collision = readQualificationScope({
		...supplied,
		owner: "c0d91f83-3a39-4cc1-bde3-3339c561ed00",
	});
	assert.equal(collision.name, name);
	assert.notEqual(collision.binding.sha256, scope.binding.sha256);
	const { items } = qualificationWindow(scope);
	const role = items.find((item) => item.kind === "Role");
	assert.deepEqual(
		qualificationResources.map(({ resource }) => resource).sort(),
		[
			"networkpolicies",
			"persistentvolumeclaims",
			"pods",
			"secrets",
			"serviceaccounts",
		],
	);
	assert.deepEqual(
		role.rules
			.filter(
				(rule) =>
					rule.resources.includes("secrets") && !rule.verbs.includes("create"),
			)
			.map((rule) => [rule.resourceNames, rule.verbs]),
		[
			[[name], ["get", "delete"]],
			[["ack4405-codex-candidate-receipt"], ["get", "patch"]],
		],
	);
	assert.deepEqual(
		role.rules.find((rule) => rule.resources.includes("pods/exec"))
			.resourceNames,
		[name],
	);
	for (const invalid of [
		{ ...supplied, name: "caller-name" },
		{ ...supplied, owner: "arbitrary" },
		{ ...supplied, expiresAt: 1 },
		{ ...supplied, architecture: "linux/arm64" },
		{ ...supplied, actor: actor.replace("maintenance", "production") },
		{ ...supplied, target: { ...target, sourceCommit: "a".repeat(40) } },
		{ ...supplied, target: { ...target, namespace: "agent-infra" } },
	])
		assert.throws(
			() => readQualificationScope(invalid),
			/QUALIFICATION_SCOPE_INVALID/,
		);
});

test("prewrite verification requires native checking and an attributable server-side denial", () => {
	const scope = readQualificationScope(supplied);
	const { items } = qualificationWindow(scope);
	const checks = [];
	const kube = (args, input) => {
		const request = input && JSON.parse(input);
		checks.push({ args, request });
		if (args[0] === "auth")
			return JSON.stringify({ status: { userInfo: { username: actor } } });
		if (args[0] === "get") {
			if (args.includes("--ignore-not-found")) return "";
			const object = items.find((item) => item.kind === args[1]);
			return JSON.stringify({
				...object,
				metadata: {
					...object.metadata,
					uid: "fixture-policy-uid",
					generation: 2,
					resourceVersion: "42",
				},
				status: { observedGeneration: 2, typeChecking: {} },
			});
		}
		if (request.kind === "SelfSubjectRulesReview")
			return JSON.stringify({
				apiVersion: request.apiVersion,
				kind: request.kind,
				status: {
					incomplete: false,
					resourceRules: items.find((item) => item.kind === "Role").rules,
				},
			});
		if (request.kind === "SelfSubjectAccessReview") {
			const { verb, resource, subresource, name, namespace } =
				request.spec.resourceAttributes;
			const authorized =
				Boolean(namespace) &&
				((verb === "create" &&
					!subresource &&
					qualificationResources.some(
						(entry) => entry.resource === resource,
					)) ||
					name === scope.name ||
					(name === "ack4405-codex-candidate-receipt" &&
						["get", "patch"].includes(verb)));
			return JSON.stringify({ status: { allowed: authorized } });
		}
		if (fixtureAdmits(scope, request, true)) return JSON.stringify(request);
		throw {
			status: 1,
			stderr:
				"Error from server (Forbidden): " +
				"ValidatingAdmissionPolicy 'ack4405-recovery-qualification' with binding 'ack4405-recovery-qualification' denied request: ACK_4405_QUALIFICATION_CREATE_OUTSIDE_SCOPE",
		};
	};
	const objects = qualificationResources.map(({ kind, apiVersion }) => ({
		apiVersion,
		kind,
		...(kind === "Secret" && { type: "Opaque" }),
		...(kind === "Pod" && {
			spec: {
				automountServiceAccountToken: false,
				serviceAccountName: "default",
				volumes: [
					{ name: "data", persistentVolumeClaim: { claimName: scope.name } },
				],
				nodeSelector: {
					type: "virtual-kubelet",
					"kubernetes.io/arch": "amd64",
				},
				containers: [
					{
						name: "runtime",
						image: scope.imageReference,
						env: [
							{ name: "AGENT_INFRA_RUNTIME_TRANSPORT", value: "paseo-sdk-pod" },
							{ name: "AGENT_INFRA_RUNTIME_TEXT_ONLY", value: "true" },
						],
					},
					{
						name: "pi-paseo",
						image: scope.imageReference,
						env: [{ name: "AGENT_INFRA_PASEO_PROVIDER", value: "codex" }],
					},
				],
			},
		}),
		metadata: {
			name: scope.name,
			namespace: recoveryNamespace,
			labels: { "agent-infra.validation-owner": owner },
		},
	}));
	const maintenanceReads = {
		secrets: ["original-supply"],
		deployments: ["agent-infra-worker"],
	};
	assert.equal(
		verifyQualificationWindow(scope, kube, objects, maintenanceReads).length,
		2,
	);
	assert.equal(
		checks.filter((call) =>
			call.args.some((arg) => arg.endsWith("?dryRun=All")),
		).length,
		16,
	);
	const extraReadRules = [
		{
			apiGroups: [""],
			resources: [
				"secrets",
				"configmaps",
				"persistentvolumeclaims",
				"serviceaccounts",
			],
			verbs: ["get"],
			resourceNames: ["not-issued"],
		},
		{
			apiGroups: [""],
			resources: ["serviceaccounts"],
			verbs: ["list", "watch"],
		},
		{ apiGroups: [""], resources: ["pods"], verbs: ["get"] },
		{
			apiGroups: [""],
			resources: ["namespaces"],
			verbs: ["get"],
			resourceNames: ["not-issued"],
		},
		{
			apiGroups: ["apps"],
			resources: ["deployments"],
			verbs: ["get"],
			resourceNames: ["agent-infra-worker", "not-issued"],
		},
		{
			apiGroups: ["networking.k8s.io"],
			resources: ["networkpolicies"],
			verbs: ["list"],
		},
		{
			apiGroups: ["admissionregistration.k8s.io"],
			resources: ["validatingadmissionpolicies"],
			verbs: ["get"],
			resourceNames: ["not-issued"],
		},
	].flatMap((rule) =>
		rule.resources.flatMap((resource) =>
			rule.verbs.map((verb) => ({
				...rule,
				resources: [resource],
				verbs: [verb],
			})),
		),
	);
	for (const extra of [undefined, ...extraReadRules]) {
		assert.throws(
			() =>
				verifyQualificationWindow(
					scope,
					(args, input) => {
						const result = kube(args, input);
						if (input && JSON.parse(input).kind === "SelfSubjectRulesReview") {
							const observed = JSON.parse(result);
							if (extra) observed.status.resourceRules.push(extra);
							else observed.status.incomplete = true;
							return JSON.stringify(observed);
						}
						return result;
					},
					objects,
					maintenanceReads,
				),
			/QUALIFICATION_PERMISSION_UNVERIFIED/u,
			JSON.stringify(extra),
		);
	}

	assert.throws(
		() =>
			verifyQualificationWindow(
				scope,
				(args, input) => {
					if (
						input &&
						args.some((arg) => arg.endsWith("?dryRun=All")) &&
						JSON.parse(input).metadata.name !== scope.name
					)
						throw {
							status: 1,
							stderr:
								"Error from server (Forbidden): denied by an unrelated policy",
						};
					return kube(args, input);
				},
				objects,
				maintenanceReads,
			),
		/QUALIFICATION_GUARD_UNVERIFIED/,
	);
	assert.throws(
		() =>
			verifyQualificationWindow(
				scope,
				(args, input) => {
					if (args[1] === "ValidatingAdmissionPolicy") {
						const object = JSON.parse(kube(args, input));
						object.status.typeChecking.expressionWarnings = [
							{ fieldRef: "spec.validations[0]" },
						];
						return JSON.stringify(object);
					}
					return kube(args, input);
				},
				objects,
				maintenanceReads,
			),
		/QUALIFICATION_GUARD_UNVERIFIED/,
	);
});
