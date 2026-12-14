import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { browserSiteName, ownedBrowserSiteObject } from "./preview-browser-acceptance-site.ts";
import { previewNamespace, type PreviewSlot } from "./preview-slot.ts";

export type OperatorKube = (args: string[], input?: string) => string;
const invalid = "PREVIEW_BROWSER_OPERATOR_ACCESS_UNVERIFIED";
const rbac = "rbac.authorization.k8s.io";
const auth = "authorization.k8s.io/v1";
const fixture = browserSiteName;
const groups = ["system:authenticated"];
const discovery = new Set(["/api", "/api/*", "/apis", "/apis/*", "/openapi", "/openapi/*",
	"/healthz", "/livez", "/readyz", "/version", "/version/"]);
const read = (namespace: string | undefined, group: string, resource: string, name: string, subresource?: string) => ({
	...(namespace && { namespace }), ...(group && { group }), resource, name, verb: "get", ...(subresource && { subresource }),
});
const fixtureReads = (namespace: string) => [
	read(namespace, "", "pods", fixture + "-0"),
	read(namespace, "", "pods", fixture + "-0", "log"),
	read(namespace, "apps", "statefulsets", fixture),
	read(namespace, "", "secrets", "preview-slot-status"),
];

export function operatorWhoami(kube: OperatorKube) {
	const identity = JSON.parse(kube(["auth", "whoami", "-o", "json"]));
	const user = identity.status?.userInfo;
	assert(identity.kind === "SelfSubjectReview" &&
		["authentication.k8s.io/v1", "authentication.k8s.io/v1beta1"].includes(identity.apiVersion) &&
		typeof user?.username === "string" && user.username &&
		(!user.groups || Array.isArray(user.groups) && user.groups.every((value: unknown) => typeof value === "string")), invalid);
	return user;
}

export function verifyOperatorIdentity(kube: OperatorKube, username: string) {
	const user = operatorWhoami(kube);
	// Kubernetes can attach a credential fingerprint as authentication metadata.
	assert(user.username === username && isDeepStrictEqual(user.groups, groups), invalid);
}

function verifyResolvedRules(kube: OperatorKube, namespace: string, allowedReads: ReturnType<typeof fixtureReads>) {
	const kind = "SelfSubjectRulesReview";
	const review = JSON.parse(kube(["create", "--raw", `/apis/${auth}/selfsubjectrulesreviews`, "-f", "-"],
		JSON.stringify({ apiVersion: auth, kind, spec: { namespace } })));
	const { status } = review;
	assert(review.apiVersion === auth && review.kind === kind &&
		(!review.spec?.namespace || review.spec.namespace === namespace) && status?.incomplete === false &&
		!status.evaluationError && Array.isArray(status.resourceRules) && Array.isArray(status.nonResourceRules), invalid);

	for (const rule of status.resourceRules) {
		assert(Array.isArray(rule.apiGroups) && rule.apiGroups.length === 1 &&
			Array.isArray(rule.resources) && rule.resources.length > 0 && Array.isArray(rule.verbs) && rule.verbs.length === 1, invalid);
		const [group] = rule.apiGroups;
		const [verb] = rule.verbs;
		if (verb === "create" && !rule.resourceNames?.length) {
			const self = group === "authentication.k8s.io" ? ["selfsubjectreviews"] :
				group === "authorization.k8s.io" ? ["selfsubjectaccessreviews", "selfsubjectrulesreviews"] : [];
			assert(rule.resources.every((resource: string) => self.includes(resource)), invalid);
		} else {
			assert(verb === "get" && Array.isArray(rule.resourceNames) && rule.resourceNames.length > 0 &&
				rule.resources.every((resource: string) => rule.resourceNames.every((name: string) =>
					allowedReads.some(read => (read.group ?? "") === group && read.name === name &&
						(read.subresource ? read.resource + "/" + read.subresource : read.resource) === resource))), invalid);
		}
	}
	for (const rule of status.nonResourceRules) {
		assert(isDeepStrictEqual(rule.verbs, ["get"]) && Array.isArray(rule.nonResourceURLs) &&
			rule.nonResourceURLs.every((path: string) => discovery.has(path)), invalid);
	}
}

export function reviewOperatorAccess(kube: OperatorKube, slot: PreviewSlot, stage: "unbound" | "configured" | "deployed", user?: string) {
	const namespace = previewNamespace(slot);
	const kind = user ? "SubjectAccessReview" : "SelfSubjectAccessReview";
	const namespaceReads = stage === "unbound" ? [] : [read(undefined, "", "namespaces", namespace)];
	if (!user) {
		verifyResolvedRules(kube, namespace, [...namespaceReads, ...(stage === "deployed" ? fixtureReads(namespace) : [])]);
		verifyResolvedRules(kube, "kube-system", namespaceReads);
	}
	const checks: [object, boolean][] = [
		[read(undefined, "", "namespaces", namespace), stage !== "unbound"],
		...fixtureReads(namespace).map(attributes => [attributes, stage === "deployed"] as [object, boolean]),
		[read(namespace, "", "secrets", fixture + "-tls"), false],
		[{ namespace, resource: "secrets", verb: "list" }, false],
		[{ namespace, group: "apps", resource: "deployments", verb: "create" }, false],
		[{ namespace, group: "apps", resource: "deployments", name: "agent-infra-api", verb: "patch" }, false],
		[{ group: "certificates.k8s.io", resource: "certificatesigningrequests", verb: "create" }, false],
	];
	for (const target of ["agent-infra", "kube-system", "agent-infra-preview-control",
		...["p1", "p2", "p3", "p4", "p5"].map(id => "agent-infra-preview-" + id)]) {
		if (target === namespace) continue;
		checks.push([read(undefined, "", "namespaces", target), false],
			[read(target, "", "secrets", "preview-slot-status"), false], [read(target, "", "pods", fixture + "-0"), false]);
	}
	for (const [resourceAttributes, allowed] of checks) {
		const spec = { resourceAttributes, ...(user ? { user, groups } : {}) };
		const result = JSON.parse(kube(["create", "--raw", `/apis/${auth}/${kind.toLowerCase()}s`, "-f", "-"],
			JSON.stringify({ apiVersion: auth, kind, spec })));
		assert(result.apiVersion === auth && result.kind === kind && isDeepStrictEqual(result.spec, spec) &&
			result.status?.allowed === allowed && !result.status.evaluationError && !(allowed && result.status.denied), invalid);
	}
}

function *bindingList(kube: OperatorKube, kind: "ClusterRoleBinding" | "RoleBinding") {
	let next = "";
	let version: string | undefined;
	for (let page = 0; page < 100; page++) {
		const path = `/apis/${rbac}/v1/${kind.toLowerCase()}s?limit=500`;
		const result = JSON.parse(kube(["get", "--raw", path + (next ? "&continue=" + encodeURIComponent(next) : "")]));
		assert(result.kind === kind + "List" && result.apiVersion === rbac + "/v1" &&
			Array.isArray(result.items) && typeof result.metadata?.resourceVersion === "string" &&
			(version === undefined || result.metadata.resourceVersion === version), invalid);
		version = result.metadata.resourceVersion;
		for (const item of result.items) {
			// Native homogeneous lists can omit TypeMeta on individual items.
			assert(item && (item.kind === undefined || item.kind === kind) &&
				(item.apiVersion === undefined || item.apiVersion === rbac + "/v1") &&
				typeof item.metadata?.name === "string" && item.metadata.name &&
				(kind === "RoleBinding" ? typeof item.metadata.namespace === "string" : item.metadata.namespace === undefined) &&
				(item.subjects === undefined || Array.isArray(item.subjects)), invalid);
			yield item;
		}
		next = result.metadata.continue;
		if (!next) return;
		assert(typeof next === "string", invalid);
	}
	throw new Error(invalid);
}

function bootstrapRole(kube: OperatorKube, binding: any) {
	const name = binding.roleRef?.name;
	assert(binding.roleRef?.apiGroup === rbac && binding.roleRef.kind === "ClusterRole" &&
		["system:discovery", "system:public-info-viewer", "system:basic-user"].includes(name), invalid);
	const role = JSON.parse(kube(["get", "--raw", `/apis/${rbac}/v1/clusterroles/${name}`]));
	assert(role.apiVersion === rbac + "/v1" && role.kind === "ClusterRole" && role.metadata?.name === name &&
		!role.aggregationRule && Array.isArray(role.rules), invalid);
	for (const rule of role.rules) {
		if (rule.nonResourceURLs) {
			assert(isDeepStrictEqual(rule.verbs, ["get"]) && Array.isArray(rule.nonResourceURLs) &&
				rule.nonResourceURLs.every((path: string) => discovery.has(path)) &&
				Object.keys(rule).every(key => ["verbs", "nonResourceURLs"].includes(key)), invalid);
		} else {
			const allowed = isDeepStrictEqual(rule.apiGroups, ["authentication.k8s.io"])
				? ["selfsubjectreviews"] : isDeepStrictEqual(rule.apiGroups, ["authorization.k8s.io"])
					? ["selfsubjectaccessreviews", "selfsubjectrulesreviews"] : [];
			assert(isDeepStrictEqual(rule.verbs, ["create"]) && Array.isArray(rule.resources) && rule.resources.length &&
				rule.resources.every((resource: string) => allowed.includes(resource)) &&
				Object.keys(rule).every(key => ["verbs", "apiGroups", "resources"].includes(key)), invalid);
		}
	}
}

export function auditOperatorBindings(kube: OperatorKube, slot: PreviewSlot, username: string, namespaceUid?: string) {
	const namespace = previewNamespace(slot);
	const namespaceRole = namespace + "-browser-acceptance-operator";
	const readerRole = fixture + "-reader";
	const user = { apiGroup: rbac, kind: "User", name: username };
	let namespaceAccess = false;
	let fixtureAccess = false;
	const checkRole = (kind: "Role" | "ClusterRole", name: string, rules: object[]) => {
		const path = kind === "Role" ? `namespaces/${namespace}/roles/${name}` : `clusterroles/${name}`;
		const object = JSON.parse(kube(["get", "--raw", `/apis/${rbac}/v1/${path}`]));
		assert(object.kind === kind && object.apiVersion === rbac + "/v1" && object.metadata?.name === name &&
			!object.aggregationRule && isDeepStrictEqual(object.rules, rules), invalid);
		if (kind === "Role") ownedBrowserSiteObject(object, name, namespace, namespaceUid!);
	};
	const rule = (group: string, resources: string[], name: string) => ({
		apiGroups: [group], resources, resourceNames: [name], verbs: ["get"],
	});
	for (const kind of ["ClusterRoleBinding", "RoleBinding"] as const) {
		for (const binding of bindingList(kube, kind)) {
			const subjects = binding.subjects ?? [];
			if (subjects.some((subject: any) => subject.kind === "User" && subject.name === username)) {
				assert(namespaceUid && isDeepStrictEqual(subjects, [user]), invalid);
				if (kind === "ClusterRoleBinding") {
					assert(!namespaceAccess && binding.metadata.name === namespaceRole &&
						isDeepStrictEqual(binding.roleRef, { apiGroup: rbac, kind: "ClusterRole", name: namespaceRole }), invalid);
					checkRole("ClusterRole", namespaceRole, [rule("", ["namespaces"], namespace)]);
					namespaceAccess = true;
				} else {
					assert(!fixtureAccess && binding.metadata.name === readerRole &&
						isDeepStrictEqual(binding.roleRef, { apiGroup: rbac, kind: "Role", name: readerRole }), invalid);
					ownedBrowserSiteObject(binding, readerRole, namespace, namespaceUid);
					checkRole("Role", readerRole, [
						rule("", ["pods", "pods/log"], fixture + "-0"),
						rule("apps", ["statefulsets"], fixture),
						rule("", ["secrets"], "preview-slot-status"),
					]);
					fixtureAccess = true;
				}
			}
			if (subjects.some((subject: any) => subject.kind === "Group" && groups.includes(subject.name))) {
				assert(kind === "ClusterRoleBinding", invalid);
				bootstrapRole(kube, binding);
			}
		}
	}
	assert(!fixtureAccess || namespaceAccess, invalid);
	return fixtureAccess ? "deployed" : namespaceAccess ? "configured" : "unbound";
}

export function verifyUnboundOperator(kube: OperatorKube, slot: PreviewSlot, username: string) {
	auditOperatorBindings(kube, slot, username);
	reviewOperatorAccess(kube, slot, "unbound", username);
}
