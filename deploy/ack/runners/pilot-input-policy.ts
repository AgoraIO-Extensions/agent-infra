import type {Control} from "./pilot-control.ts";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
	pilotGrant, pilotOperation, pilotProgram, pilotReaderSubject, pilotApproval, type PilotGrant, type PilotSubject,
} from "../pilot-access.ts";
import { productionDeployServiceAccount } from "../production-receiver-permissions.ts";
import { pilotKey, pilotNamespace, pilotPrefix, pilotOidcUser, type PilotSelection } from "../pilot-version.ts";

const policyName = "agent-infra-pilot-versioned-input";
const apiVersion = "admissionregistration.k8s.io/v1";
const q = JSON.stringify;
export const denied = "PILOT_VERSION_CREATE_DENIED";

// Render only the reserved names in the existing material namespace. The
// persistent prefix fence also protects old versions when the window moves.
export function pilotAdmission(version: string, installer: string, operation: string, approval: string) {
	const name = pilotKey(version);
	const conditions = [
		"request.operation == 'CREATE'", "request.userInfo.username == " + q(installer),
		"object.metadata.name == " + q(name), "!has(object.metadata.generateName)",
		"!has(object.metadata.ownerReferences)", "!has(object.metadata.finalizers)", "!has(object.metadata.labels)",
		"object.metadata.annotations == {" + q(pilotOperation) + ":" + q(operation) + "," + q(pilotApproval) + ":" + q(approval) + "}",
		"object.type == 'Opaque'", "has(object.immutable) && object.immutable",
		"size(object.data) == 1 && 'package' in object.data && size(object.data['package']) > 0",
	];
	const policy = {
		apiVersion, kind: "ValidatingAdmissionPolicy", metadata: { name: policyName },
		spec: {
			failurePolicy: "Fail",
			matchConstraints: { matchPolicy: "Equivalent", namespaceSelector: {}, objectSelector: {}, resourceRules: [{
				apiGroups: [""], apiVersions: ["v1"], scope: "Namespaced", resources: ["secrets"],
				operations: ["CREATE", "UPDATE", "DELETE"],
			}] },
			matchConditions: [
				{ name: "material-namespace", expression: "request.namespace == " + q(pilotNamespace) },
				{ name: "pilot-only", expression: "(request.operation == 'CREATE' && request.userInfo.username == " +
					q(installer) + ") || (request.operation == 'DELETE' ? oldObject : object).metadata.name.startsWith(" +
					q(pilotPrefix) + ")" },
			],
			validations: [{ expression: conditions.map(value => "(" + value + ")").join(" && "), message: denied }],
		},
	};
	const binding = {
		apiVersion, kind: "ValidatingAdmissionPolicyBinding", metadata: { name: policyName },
		spec: { policyName, validationActions: ["Deny"] },
	};
	// Pod admission also covers controller-created Pods and ephemeral containers.
	// Scope every denial to references to this reserved material prefix.
	const ref = (path: string) => path + ".startsWith(" + q(pilotPrefix) + ")";
	const pulls = (path: string) => "!has(" + path + ".imagePullSecrets) || " +
		path + ".imagePullSecrets.all(s, !" + ref("s.name") + ")";
	const volumes = [
		"!has(v.secret) || !" + ref("v.secret.secretName"),
		"!has(v.projected) || v.projected.sources.all(s, !has(s.secret) || !" + ref("s.secret.name") + ")",
		"!has(v.csi) || !has(v.csi.nodePublishSecretRef) || !" + ref("v.csi.nodePublishSecretRef.name"),
		...["azureFile", "cephfs", "cinder", "flexVolume", "iscsi", "rbd", "scaleIO", "storageos"].map(field =>
			"!has(v." + field + ") || " + (field === "azureFile" ? "!" + ref("v.azureFile.secretName") :
				"!has(v." + field + ".secretRef) || !" + ref("v." + field + ".secretRef.name"))),
	];
	const pod = [
		pulls("object.spec"),
		"!has(object.spec.volumes) || object.spec.volumes.all(v, " + volumes.map(v => "(" + v + ")").join(" && ") + ")",
		...["containers", "initContainers", "ephemeralContainers"].map(field => {
			const key = "object.spec." + field;
			return "!has(" + key + ") || " + key + ".all(c, " +
				"(!has(c.envFrom) || c.envFrom.all(e, !has(e.secretRef) || !" + ref("e.secretRef.name") + ")) && " +
				"(!has(c.env) || c.env.all(e, !has(e.valueFrom) || !has(e.valueFrom.secretKeyRef) || !" +
				ref("e.valueFrom.secretKeyRef.name") + ")))";
		}),
	];
	const items = [policy, binding];
	for (const [scope, resources, validations] of [
		["pods", ["pods", "pods/ephemeralcontainers"], pod],
		["accounts", ["serviceaccounts"], [pulls("object"),
			"!has(object.secrets) || object.secrets.all(s, !" + ref("s.name") + ")"]],
	] as const) {
		const key = policyName + "-" + scope;
		items.push({ apiVersion, kind: policy.kind, metadata: { name: key }, spec: {
			...policy.spec,
			matchConstraints: { ...policy.spec.matchConstraints, resourceRules: [
				{ apiGroups: [""], apiVersions: ["v1"], scope: "Namespaced", resources: [...resources], operations: ["CREATE", "UPDATE"] },
			] },
			matchConditions: [policy.spec.matchConditions[0]!],
			validations: validations.map(expression => ({ expression, message: "PILOT_INDIRECT_READ_DENIED" })),
		} }, { ...binding, metadata: { name: key }, spec: { ...binding.spec, policyName: key } });
	}
	return items;
}

// Server-side decision contract. The control plane, not the workflow, owns the
// independently approved grant and the live channel-to-process association.
// Never give the reader an additive RBAC grant that bypasses these checks.
export type PilotWindow = {
	selection: PilotSelection;
	subject: string;
	grant: PilotGrant;
	channel: string;
	leaseUid: string;
};
export type PilotSession = {
	channel: string;
	leaseUid: string;
	operation: string;
	namespaceUid: string;
	state: "running" | "completed" | "cancelled" | "exited" | "revoked";
};
export type PilotRequest = {
	namespace: string; resource: string; name?: string; verb: string; subresource?: string;
};
export function authorizePilotRequest(window: PilotWindow | undefined, actor: PilotSubject,
	session: PilotSession | undefined, request: PilotRequest) {
	try {
		// The session is a fresh control-plane observation. Unknown or replaced
		// sessions never inherit a previous window, even for the same subject.
		assert(window && session?.state === "running" && window.channel && window.channel === session.channel &&
			window.leaseUid && window.leaseUid === session.leaseUid && window.grant.operation === session.operation &&
			window.grant.namespaceUid === session.namespaceUid &&
			window.subject === actor.username && request.namespace === pilotNamespace &&
			request.resource === "secrets" && !request.subresource);
		const { grant, selection } = window;
		if (grant.purpose === "pilot-prepare") return false;
		const actual = pilotGrant(actor, grant.purpose, selection, grant, grant.execution);
		assert(isDeepStrictEqual(grant, actual));
		if (grant.purpose === "pilot-read") {
			assert(grant.program === pilotProgram && actor.username === pilotReaderSubject(grant));
		}
		// The API authorizes a collection POST before admission sees the name.
		if (request.verb === "create") return grant.purpose === "pilot-create" && !request.name;
		return request.verb === "get" && request.name === pilotKey(selection.version);
	} catch { return false; }
}

// Check the effective API decisions, not just a list of Roles. The ordinary
// deployment principal may access its existing materials, never this input.
export function negativePilotSubjects(version: string, control: Control) {
	const name = pilotKey(version);
	const {writer,installer,observer,custodian}=control.subjects;
	assert(new Set([writer,installer,observer,custodian,pilotOidcUser,productionDeployServiceAccount]).size===6);
	const profiles=new Map([[installer,control.groups.installer],[observer,control.groups.observer],[custodian,control.groups.custodian]]);
	for(const [user,groups] of profiles)assert(user && groups?.includes("system:authenticated"));
	return [installer,observer,custodian,pilotOidcUser,productionDeployServiceAccount].flatMap(user => [
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "get", name } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "list" } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "watch" } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "list", name } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "watch", name } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "delete", name } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "patch", name } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "secrets", verb: "update", name } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "pods", verb: "create" } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "pods", subresource: "exec", verb: "create" } },
		{ user, resourceAttributes: { namespace: pilotNamespace, resource: "serviceaccounts", subresource: "token", verb: "create" } },
		{ user, resourceAttributes: { resource: "users", verb: "impersonate" } },
	]).map(spec => ({ ...spec, groups: profiles.get(spec.user) ?? (spec.user === productionDeployServiceAccount ?
		["system:authenticated", "system:serviceaccounts", "system:serviceaccounts:" + pilotNamespace] : ["system:authenticated"]) }));
}
