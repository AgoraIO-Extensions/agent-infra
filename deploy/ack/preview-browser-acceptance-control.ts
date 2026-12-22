import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { browserSiteAdmissionName, browserSiteControlNamespace, browserSiteName, browserSiteWriter, parsePreviewBrowserSite, retireBrowserSite, type PreviewBrowserSite } from "./preview-browser-acceptance-site.ts";
import { approvedPreviewConfig } from "./preview-deploy-materials.ts";
import { isPreviewInputStorageClass, parsePreviewInputDescriptor, previewInputVolumeValidation, type InputSlot } from "./preview-input-guards.ts";
import { previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { privateBytes } from "./private-input.ts";
import { auditOperatorBindings, operatorWhoami, reviewOperatorAccess, verifyOperatorIdentity } from "./preview-browser-operator-access.ts";
import { browserKubectl, checkRetiredBrowserOperator, isReservedBrowserOperator, loadBrowserOperator,
	prepareBrowserOperator, readBrowserOperatorRegistration, reserveBrowserOperator } from "./preview-browser-operator.ts";

const invalid = "PREVIEW_BROWSER_SITE_CONTROL_INVALID";
const group = "rbac.authorization.k8s.io";
const admission = "admissionregistration.k8s.io";
const ownership = "agent-infra.agora.io/browser-acceptance-control";
const sourceAnnotation = "agent-infra.agora.io/browser-acceptance-source";
const storageClassKey = "input-storage-class";
const storageClassAnnotation = "agent-infra.agora.io/browser-acceptance-input-storage-class";
const registrationUidAnnotation = "agent-infra.agora.io/browser-acceptance-registration-uid";
const privateCommit = /^[a-f0-9]{40}$/u;
const reader = browserSiteName + "-reader";
const repo = "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
type Kube = (args: string[], input?: string) => string;
type SiteIdentity = Pick<PreviewBrowserSite, "slot" | "namespace" | "clusterUid" | "host" | "registration">;
const asUser = (name: string) => ({ apiGroup: group, kind: "User", name });
const quoted = JSON.stringify;

const controlName = (slot: PreviewSlot) => previewNamespace(slot) + "-browser-acceptance";
const ingressBindingName = (slot: PreviewSlot) => controlName(slot) + "-ingress";

function policy(site: SiteIdentity, pin: string | undefined, receipt: string) {
	const { slot, namespace, host, registration } = site;
	// Kubernetes declares NamespaceMetadata.UID in CEL but supplies the JSON key uid at evaluation.
	const pinnedNamespace = pin ? " && dyn(namespaceObject.metadata).uid == " + quoted(pin) : "";
	const cidrs = [...new Set([...registration.sandboxCidrs, ...registration.operatorCidrs])].join(",");
	const name = controlName(slot);
	const requiredAnnotations = {
		"nginx.ingress.kubernetes.io/ssl-redirect": "true",
		"nginx.ingress.kubernetes.io/force-ssl-redirect": "true",
		"nginx.ingress.kubernetes.io/whitelist-source-range": cidrs,
		"nginx.ingress.kubernetes.io/proxy-body-size": "32k",
		"nginx.ingress.kubernetes.io/proxy-read-timeout": "15",
		"nginx.ingress.kubernetes.io/proxy-next-upstream": "off",
	};
	const names = Object.entries(requiredAnnotations).map(([key, value]) =>
		`${quoted(key)} in object.metadata.annotations && object.metadata.annotations[${quoted(key)}] == ${quoted(value)}`);
	const rule = (apiGroup: string, resource: string) => ({
		apiGroups: [apiGroup], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: [resource],
	});
	const validations = [
			{ message: "PREVIEW_BROWSER_SITE_INGRESS", expression:
				`request.resource.resource != "ingresses" || (
					object.spec.ingressClassName == "new-magic-nginx" && !has(object.spec.defaultBackend) &&
					has(object.spec.tls) && size(object.spec.tls) == 1 && object.spec.tls[0].hosts == [${quoted(host)}] &&
					object.spec.tls[0].secretName == "${browserSiteName}-tls" &&
					has(object.spec.rules) && size(object.spec.rules) == 1 && object.spec.rules[0].host == ${quoted(host)} &&
					size(object.spec.rules[0].http.paths) >= 2 && size(object.spec.rules[0].http.paths) <= 4 &&
					object.spec.rules[0].http.paths.all(p, p.path.matches("^/runs/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$") &&
						p.pathType == "Prefix" && !has(p.backend.resource) && p.backend.service.name == "${browserSiteName}" &&
						has(p.backend.service.port.number) && p.backend.service.port.number == 8080) &&
					has(object.metadata.annotations) && size(object.metadata.annotations) == ${names.length} && ${names.join(" && ")})` },
			{ message: "PREVIEW_BROWSER_SITE_CERTIFICATE", expression:
				`request.resource.resource != "certificates" || (
					object.spec.secretName == "${browserSiteName}-tls" && object.spec.dnsNames == [${quoted(host)}] &&
					object.spec.issuerRef.name == ${quoted(registration.issuer)} && object.spec.issuerRef.kind == "ClusterIssuer" &&
					object.spec.issuerRef.group == "cert-manager.io" && !has(object.spec.commonName) && !has(object.spec.isCA) &&
					!has(object.spec.uris) && !has(object.spec.ipAddresses) && !has(object.spec.emailAddresses) && !has(object.spec.otherNames))` },
			{ message: "PREVIEW_BROWSER_SITE_OPERATOR", expression:
				`request.resource.resource != "rolebindings" || (
					object.roleRef.apiGroup == "${group}" && object.roleRef.kind == "Role" && object.roleRef.name == "${reader}" &&
					size(object.subjects) == 1 && object.subjects[0].apiGroup == "${group}" &&
					object.subjects[0].kind == "User" && object.subjects[0].name == ${quoted(registration.operatorUser)})` },
	];
	return { name, policies: [
		["ingress", rule("networking.k8s.io", "ingresses"), browserSiteName, validations[0]],
		["certificate", rule("cert-manager.io", "certificates"), browserSiteName, validations[1]],
		["operator", rule(group, "rolebindings"), reader, validations[2]],
	].map(([suffix, resource, objectName, validation]) => ({
		name: name + "-" + suffix,
		spec: {
			failurePolicy: "Fail",
			paramKind: { apiVersion: "v1", kind: "ConfigMap" },
			matchConstraints: { matchPolicy: "Exact", resourceRules: [resource] },
			matchConditions: [{ name: "registered-fixture-name", expression:
				`request.namespace == ${quoted(namespace)} && object.metadata.name == ${quoted(objectName)}` }],
			validations: [
				{ message: "PREVIEW_BROWSER_SITE_WRITER", expression:
					`request.userInfo.username == ${quoted(repo + "preview")} && params != null && params.immutable == true &&
					params.data["registration.json"] == ${quoted(receipt)} &&
					object.metadata.labels["app.kubernetes.io/managed-by"] == "${browserSiteWriter}" &&
					has(object.metadata.ownerReferences) && size(object.metadata.ownerReferences) == 1 &&
					object.metadata.ownerReferences[0].apiVersion == "v1" && object.metadata.ownerReferences[0].kind == "Namespace" &&
					object.metadata.ownerReferences[0].name == ${quoted(namespace)} &&
					object.metadata.ownerReferences[0].uid == dyn(namespaceObject.metadata).uid &&
					namespaceObject.metadata.labels["agent-infra.agora.io/environment"] == ${quoted(slot)}${pinnedNamespace}` },
				validation,
			],
		},
	})) };
}

function controls(site: SiteIdentity & { namespaceUid?: string }, registration: any, source: string, storageClass?: string, registrationUid?: string) {
	const { slot, namespace, host } = site;
	const owner: Record<string, string> = {
		[ownership]: slot, [sourceAnnotation]: source,
		...(storageClass && { [storageClassAnnotation]: storageClass }),
	};
	const named = (kind: string, name: string, content: object, ns?: string, apiVersion = group + "/v1") => ({
		apiVersion, kind, metadata: { name, ...(ns && { namespace: ns }), annotations: owner }, ...content,
	});
	const receipt = JSON.stringify(Object.fromEntries(Object.entries(registration).sort()));
	const admit = policy(site, registration.namespaceUid ?? site.namespaceUid, receipt);
	const controls = [
		...admit.policies.flatMap(({ name, spec }) => [
			named("ValidatingAdmissionPolicy", name, { spec }, undefined, admission + "/v1"),
			named("ValidatingAdmissionPolicyBinding", name, { spec: {
				policyName: name,
				validationActions: ["Deny"],
				paramRef: { name: browserSiteAdmissionName(host), namespace: browserSiteControlNamespace, parameterNotFoundAction: "Deny" },
			} }, undefined, admission + "/v1"),
		]),
		named("Role", admit.name, { rules: [{ apiGroups: [""], resources: ["configmaps"],
			resourceNames: [browserSiteAdmissionName(host)], verbs: ["get"] }] }, browserSiteControlNamespace),
		named("RoleBinding", admit.name, { roleRef: { apiGroup: group, kind: "Role", name: admit.name },
			subjects: [asUser(repo + "preview-inputs"), asUser(repo + "preview")] }, browserSiteControlNamespace),
	];
	for (const [suffix, names, principal] of [
		["publisher", ["kube-system", namespace], repo + "preview-inputs"],
		["operator", [namespace], site.registration.operatorUser],
	] as const) {
		const name = admit.name + "-" + suffix;
		controls.push(named("ClusterRole", name, {
			rules: [{ apiGroups: [""], resources: ["namespaces"], resourceNames: names, verbs: ["get"] }],
		}), named("ClusterRoleBinding", name, {
			roleRef: { apiGroup: group, kind: "ClusterRole", name }, subjects: [asUser(principal)],
		}));
	}
	if (registrationUid) {
		const ingress = controls.find(object => object.kind === "ValidatingAdmissionPolicyBinding" &&
			object.metadata.name === ingressBindingName(slot));
		assert(ingress, invalid);
		ingress.metadata.annotations = { ...owner, [registrationUidAnnotation]: registrationUid };
	}
	return { controls, record: named("ConfigMap", browserSiteAdmissionName(host), {
		immutable: true, data: { "registration.json": receipt, ...(storageClass && { [storageClassKey]: storageClass }) },
	}, browserSiteControlNamespace, "v1") };
}

function get(kind: string, name: string, kube: Kube, namespace?: string) {
	const raw = kube(["get", kind, name, ...(namespace ? ["-n", namespace] : []), "--ignore-not-found", "-o", "json"]).trim();
	if (!raw) return;
	const object = JSON.parse(raw);
	assert(object.metadata?.name === name && object.metadata.namespace === namespace && object.metadata.uid &&
		object.metadata.resourceVersion && !object.metadata.deletionTimestamp && !object.metadata.ownerReferences?.length, invalid);
	return object;
}

function managed(expected: ReturnType<typeof controls>["record"], kube: Kube) {
	const { kind, metadata: { name, namespace } } = expected;
	const object = get(kind.toLowerCase(), name, kube, namespace);
	if (object) {
		const { metadata, status, ...body } = object;
		for (const key of ["objectSelector", "namespaceSelector"]) {
			const shape = body.spec?.matchConstraints?.[key];
			if (shape && !Object.keys(shape).length) delete body.spec.matchConstraints[key];
		}
		for (const rule of body.spec?.matchConstraints?.resourceRules ?? []) {
			if (rule.scope === "*") delete rule.scope;
		}
		assert(isDeepStrictEqual({ ...body, metadata: { name, ...(namespace && { namespace }), annotations: metadata.annotations } }, expected), invalid);
	}
	return object;
}

function deleteExact(object: any, kube: Kube) {
	const { uid, resourceVersion, name, namespace } = object.metadata;
	const [prefix, version] = object.apiVersion.includes("/") ? ["/apis/", object.apiVersion] : ["/api/", object.apiVersion];
	const kinds: Record<string, string> = { Ingress: "ingresses", Certificate: "certificates", RoleBinding: "rolebindings",
		ConfigMap: "configmaps", Role: "roles", ClusterRole: "clusterroles", ClusterRoleBinding: "clusterrolebindings",
		ValidatingAdmissionPolicy: "validatingadmissionpolicies", ValidatingAdmissionPolicyBinding: "validatingadmissionpolicybindings" };
	const resource = kinds[object.kind];
	assert(resource, invalid);
	const path = prefix + version + (namespace ? "/namespaces/" + namespace : "") + "/" + resource + "/" + name;
	kube(["delete", "--raw", path, "-f", "-"], JSON.stringify({
		apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid, resourceVersion },
	}));
}

function patchExact(object: any, path: string, value: unknown, kube: Kube) {
	const { uid, resourceVersion, name } = object.metadata;
	const changes = [
		{ op: "test", path: "/metadata/uid", value: uid },
		{ op: "test", path: "/metadata/resourceVersion", value: resourceVersion },
		{ op: "add", path, value },
	];
	kube(["patch", object.kind.toLowerCase(), name, "--type=json", "-p", JSON.stringify(changes), "-o", "name"]);
}

export function browserSitePolicyException(slot: PreviewSlot, policyName: string) {
	const release = previewNamespace(slot);
	const resourceScope = policyName === release + "-resource-scope";
	if (!resourceScope && policyName !== release + "-deploy-scope" &&
		policyName !== "agent-infra-preview-p1-deploy-scope") return;
	const resources = resourceScope ? ["ingresses", "certificates"] : ["rolebindings"];
	const resourceName = resourceScope ? browserSiteName : reader;
	return {
		name: "browser-acceptance-" + slot,
		expression: `!(request.namespace == ${quoted(release)} && request.resource.resource in ${quoted(resources)} && object != null && object.metadata.name == ${quoted(resourceName)})`,
	};
}

export const browserSiteDeployerRule = {
	apiGroups: [group], resources: ["roles", "rolebindings"], resourceNames: [reader], verbs: ["get", "update", "patch", "delete"],
};

function existingControls(site: SiteIdentity, enable: boolean, kube: Kube) {
	const release = previewNamespace(site.slot);
	const names = [release + "-resource-scope", release + "-deploy-scope"];
	if (site.slot !== "p1") names.push("agent-infra-preview-p1-deploy-scope");
	const plans: (() => void)[] = [];
	for (const name of names) {
		const original = get("validatingadmissionpolicy", name, kube);
		if (!original) continue;
		const conditions = original.spec?.matchConditions;
		const exception = browserSitePolicyException(site.slot, name)!;
		const scope = name.endsWith("-resource-scope") ? "_INGRESS_SCOPE" : "_ROLE_BINDING_SCOPE";
		assert(original.kind === "ValidatingAdmissionPolicy" && Array.isArray(conditions) &&
			original.spec.failurePolicy === "Fail" && original.spec.validations?.some((rule: any) =>
				typeof rule.message === "string" && rule.message.endsWith(scope)), invalid);
		const match = conditions.filter((entry: any) => entry.name === exception.name);
		assert(match.length < 2 && (!match.length || isDeepStrictEqual(match[0], exception)), invalid);
		if (enable !== (match.length === 1)) {
			const value = enable ? [...conditions, exception] : conditions.filter((entry: any) => entry.name !== exception.name);
			plans.push(() => {
				patchExact(original, "/spec/matchConditions", value, kube);
				assert(isDeepStrictEqual(get("validatingadmissionpolicy", name, kube)?.spec.matchConditions, value), invalid);
			});
		}
	}
	const role = get("clusterrole", release + "-deployer", kube);
	assert(role?.kind === "ClusterRole" && Array.isArray(role.rules), invalid);
	const match = role.rules.filter((rule: unknown) => isDeepStrictEqual(rule, browserSiteDeployerRule));
	assert(match.length < 2, invalid);
	if (enable !== (match.length === 1)) {
		const rules = enable ? [...role.rules, browserSiteDeployerRule] :
			role.rules.filter((rule: unknown) => !isDeepStrictEqual(rule, browserSiteDeployerRule));
		plans.push(() => {
			patchExact(role, "/rules", rules, kube);
			assert(isDeepStrictEqual(get("clusterrole", release + "-deployer", kube)?.rules, rules), invalid);
		});
	}
	return plans;
}

function registrationPin(site: SiteIdentity, registration: any) {
	const { namespaceUid: fixed, ...record } = registration;
	assert((fixed === undefined || typeof fixed === "string" && uuid.test(fixed)) &&
		isDeepStrictEqual(record, { schemaVersion: 1, slot: site.slot, namespace: site.namespace, clusterUid: site.clusterUid, ...site.registration }), invalid);
	return fixed as string | undefined;
}

function verifyPolicyReady(policy: any) {
	assert(policy?.status?.typeChecking && policy.status.observedGeneration === policy.metadata.generation &&
		!policy.status.typeChecking.expressionWarnings?.length, invalid);
}

export function verifyRegisteredBrowserSiteControls(
	slot: PreviewSlot,
	readSite: (slot: PreviewSlot, source: string) => PreviewBrowserSite | undefined,
	kube: Kube,
) {
	const binding = get("validatingadmissionpolicybinding", ingressBindingName(slot), kube);
	const source = binding?.metadata.annotations?.[sourceAnnotation];
	const recordUid = binding?.metadata.annotations?.[registrationUidAnnotation];
	assert(typeof recordUid === "string" && uuid.test(recordUid), invalid);
	assert(binding && typeof source === "string" && privateCommit.test(source) &&
		binding.metadata.annotations[ownership] === slot, invalid);
	const site = readSite(slot, source);
	assert(site?.slot === slot && site.namespace === previewNamespace(slot), invalid);
	const { namespace, namespaceUid, host } = site;
	const target = get("namespace", namespace, kube);
	assert(!target || uuid.test(target.metadata.uid) && target.metadata.labels?.["agent-infra.agora.io/environment"] === slot, invalid);
	const record = get("configmap", browserSiteAdmissionName(host), kube, browserSiteControlNamespace);
	assert(record?.metadata.uid === recordUid, invalid);
	const registration = JSON.parse(record.data?.["registration.json"]);
	const fixed = registrationPin(site, registration);
	assert((namespaceUid === undefined || namespaceUid === target?.metadata.uid) &&
		(fixed === undefined || fixed === target?.metadata.uid), invalid);
	const storageClass = record.data?.[storageClassKey];
	assert(slot === "p1" ? storageClass === undefined : isPreviewInputStorageClass(storageClass), invalid);
	const desired = controls(site, registration, source, storageClass, recordUid);
	for (const object of desired.controls) {
		const live = managed(object, kube);
		assert(live && uuid.test(live.metadata.uid), invalid);
		if (object.kind === "ValidatingAdmissionPolicy") verifyPolicyReady(live);
		if (object.kind === binding.kind && object.metadata.name === binding.metadata.name) {
			assert(live.metadata.uid === binding.metadata.uid &&
				live.metadata.resourceVersion === binding.metadata.resourceVersion, invalid);
		}
	}
	assert(existingControls(site, true, kube).length === 0, invalid);
	const current = managed(desired.record, kube);
	assert(current?.metadata.uid === record.metadata.uid &&
		current.metadata.resourceVersion === record.metadata.resourceVersion, invalid);
	return { site, source, storageClass: storageClass as string | undefined };
}

export function configurePreviewBrowserSite(site: SiteIdentity & { namespaceUid?: string }, registration: any, operation: "configure" | "revoke", kube: Kube, source: string, inputStorageClass?: string) {
	const { slot, namespace, clusterUid, namespaceUid } = site;
	assert(privateCommit.test(source), invalid);
	const fixed = registrationPin(site, registration);
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]).trim() === clusterUid, invalid);
	const target = get("namespace", namespace, kube);
	assert(!target || target.metadata.labels?.["agent-infra.agora.io/environment"] === slot, invalid);
	const withinUid = (namespaceUid === undefined || namespaceUid === target?.metadata.uid) &&
		(fixed === undefined || fixed === target?.metadata.uid);
	assert(operation === "revoke" || withinUid, invalid);
	const update = existingControls(site, operation === "configure", kube);
	const name = ingressBindingName(slot);
	const binding = get("validatingadmissionpolicybinding", name, kube);
	const boundUid = binding?.metadata.annotations?.[registrationUidAnnotation];
	assert(boundUid === undefined || typeof boundUid === "string" && uuid.test(boundUid), invalid);
	const firstPolicy = get("validatingadmissionpolicy", name, kube);
	const recordedClass = firstPolicy?.metadata.annotations?.[storageClassAnnotation];
	const storageClass = operation === "configure" ? inputStorageClass : recordedClass;
	if (slot === "p1") {
		assert(storageClass === undefined, invalid);
	} else if (operation === "configure") {
		assert(isPreviewInputStorageClass(storageClass), invalid);
		const resourcePolicy = get("validatingadmissionpolicy", namespace + "-resource-scope", kube);
		const volume = previewInputVolumeValidation(slot, storageClass);
		const validations = resourcePolicy?.spec?.validations?.filter((entry: any) => entry.message === volume.message);
		assert(resourcePolicy?.apiVersion === admission + "/v1" && resourcePolicy.kind === "ValidatingAdmissionPolicy" &&
			isDeepStrictEqual(validations, [volume]), invalid);
	} else {
		assert(isPreviewInputStorageClass(storageClass) || !firstPolicy && !binding && !update.length, invalid);
	}
	const desired = controls(site, registration, source, storageClass, boundUid);
	const saved = managed(desired.record, kube);
	assert(!boundUid || (saved ? saved.metadata.uid === boundUid : operation === "revoke"), invalid);
	for (const object of desired.controls) managed(object, kube);
	if (operation === "configure") {
		for (const object of desired.controls) {
			if (!managed(object, kube)) kube(["create", "-f", "-", "-o", "name"], JSON.stringify(object));
			const live = managed(object, kube);
			assert(live, invalid);
			if (object.kind === "ValidatingAdmissionPolicy") {
				kube(["wait", "--for=jsonpath={.status.observedGeneration}=" + live.metadata.generation,
					"validatingadmissionpolicy/" + live.metadata.name, "--timeout=18s"]);
				const checked = managed(object, kube);
				assert(checked?.metadata.generation === live.metadata.generation, invalid);
				verifyPolicyReady(checked);
			}
		}
		for (const patch of update) patch();
		if (!saved) kube(["create", "-f", "-", "-o", "name"], JSON.stringify(desired.record));
		const record = managed(desired.record, kube);
		assert(record && uuid.test(record.metadata.uid), invalid);
		if (!boundUid) {
			const expected = desired.controls.find(object => object.kind === "ValidatingAdmissionPolicyBinding" &&
				object.metadata.name === name)!;
			const before = managed(expected, kube);
			assert(before, invalid);
			const annotations = { ...expected.metadata.annotations, [registrationUidAnnotation]: record.metadata.uid };
			patchExact(before, "/metadata/annotations", annotations, kube);
			const installed = managed({ ...expected, metadata: { ...expected.metadata, annotations } }, kube);
			assert(installed?.metadata.uid === before.metadata.uid &&
				managed(desired.record, kube)?.metadata.uid === record.metadata.uid, invalid);
		}
		return;
	}
	if (saved) deleteExact(saved, kube);
	assert(!managed(desired.record, kube), invalid);
	if (target && withinUid) retireBrowserSite(namespace, target.metadata.uid, kube, () => {
		assert(get("namespace", namespace, kube)?.metadata.uid === target.metadata.uid, invalid);
	});
	for (const patch of update) patch();
	for (const object of [...desired.controls].reverse()) {
		const existing = managed(object, kube);
		if (existing) deleteExact(existing, kube);
		assert(!managed(object, kube), invalid);
	}
}

async function approvedInputDescriptor(slot: InputSlot, descriptorPath: string, laneRoot: string, source: string, kube: Kube) {
	const inbox = realpathSync(join(homedir(), ".local/state/agent-infra/private/inbox"));
	const directory = lstatSync(inbox);
	assert(directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0 &&
		isAbsolute(descriptorPath) && descriptorPath.startsWith(inbox + "/") &&
		realpathSync(descriptorPath) === descriptorPath, invalid);
	const file = lstatSync(descriptorPath);
	assert(file.isFile() && file.nlink === 1 && (file.mode & 0o777) === 0o600, invalid);
	for (let parent = dirname(descriptorPath); parent !== inbox; parent = dirname(parent)) {
		const info = lstatSync(parent);
		assert(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0, invalid);
	}
	const parsed = parsePreviewInputDescriptor(JSON.parse((await privateBytes(descriptorPath)).toString("utf8")), slot);
	assert(parsed?.host === "git.agoralab.co", invalid);
	const { descriptor } = parsed;
	if (slot !== "p3" && descriptor.privateSource !== source) {
		const history = execFileSync("git", ["--no-replace-objects", "-C", laneRoot, "rev-list", "--first-parent", source], {
			encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
		});
		assert(history.split("\n").includes(descriptor.privateSource), invalid);
	}
	assert(uuid.test(descriptor.controlUid) && uuid.test(descriptor.legacyUid) &&
		get("namespace", browserSiteControlNamespace, kube)?.metadata.uid === descriptor.controlUid &&
		get("validatingadmissionpolicy", "agent-infra-preview-p1-deploy-scope", kube)?.metadata.uid === descriptor.legacyUid, invalid);
	return descriptor;
}

if (import.meta.main) {
	try {
		const [operation, slotName, laneRoot, privateCommit, recordPath, descriptorPath, operatorDir] = process.argv.slice(2);
		assert(slotName, invalid);
		const slot = previewSlot(slotName);
		if (operation === "reserve-operator") {
			assert(process.argv.length === 5 && laneRoot, invalid);
			console.log(reserveBrowserOperator(slot, laneRoot));
		} else {
			const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
			const preparation = operation === "prepare-operator" || operation === "check-retired-operator";
			const historical = operation === "revoke" || operation === "check-retired-operator";
			assert((operation === "configure" || operation === "revoke" || preparation) &&
				laneRoot && isAbsolute(laneRoot) && privateCommit && recordPath && isAbsolute(recordPath) &&
				kubeconfig && isAbsolute(kubeconfig), invalid);
			const kube = browserKubectl(kubeconfig);
			const approved = approvedPreviewConfig(slot, laneRoot, privateCommit, historical, kube);
			const base = `environments/${slot}/`;
			const lane = JSON.parse(approved(base + "lane.json").toString("utf8"));
			const config = JSON.parse(approved(base + "browser-acceptance-site.json").toString("utf8"));
			const certificate = JSON.parse(approved(base + "certificate.json").toString("utf8"));
			const site = parsePreviewBrowserSite(slot, config, lane, certificate,
				historical ? Date.parse(config.expiresAt) - 1000 : Date.now());
			assert(site.namespace === previewNamespace(slot), invalid);
			const reserved = isReservedBrowserOperator(site.registration.operatorUser);
			const installation = reserved && operation !== "revoke" ?
				JSON.parse(approved(`.secrets/${slot}/material/installation.json`).toString("utf8")) : undefined;
			const checkInstallation = (uid: string) => {
				assert(installation?.schemaVersion === 1 && installation.environment === slot &&
					installation.namespace === site.namespace && uuid.test(installation.installationId) &&
					(installation.namespaceUid === undefined || installation.namespaceUid === uid), invalid);
				assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]).trim() === site.clusterUid, invalid);
				const target = get("namespace", site.namespace, kube);
				assert(target?.kind === "Namespace" && target.apiVersion === "v1" && target.metadata.uid === uid &&
					target.metadata.labels?.["agent-infra.agora.io/environment"] === slot &&
					target.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === installation.installationId &&
					(site.namespaceUid === undefined || site.namespaceUid === uid), invalid);
				return { namespaceUid: uid, installationId: installation.installationId as string };
			};
			if (preparation) {
				const needsDescriptor = slot !== "p1";
				const directory = needsDescriptor ? operatorDir : descriptorPath;
				assert(reserved && process.argv.length === 8 + Number(needsDescriptor) && directory, invalid);
				const descriptor = needsDescriptor ? await approvedInputDescriptor(slot, descriptorPath!, laneRoot, privateCommit, kube) : undefined;
				const { issuerUser, ...registration } = await readBrowserOperatorRegistration(recordPath);
				const uid = registrationPin(site, registration);
				assert(uid && typeof issuerUser === "string" && issuerUser, invalid);
				const installed = checkInstallation(uid);
				const fence = () => {
					checkInstallation(uid);
					// Recheck that the same reviewed source is still authoritative before each mutation.
					if (!historical) approvedPreviewConfig(slot, laneRoot, privateCommit, false, kube);
					if (descriptor) {
						const issuer = operatorWhoami(kube);
						const hash = (value: string) => createHash("sha256").update(value).digest("hex");
						assert(hash(issuer.username) === descriptor.installerSha256 &&
							hash(JSON.stringify([...(issuer.groups ?? [])].sort())) === descriptor.installerGroupsSha256, invalid);
					}
				};
				if (operation === "prepare-operator") {
					await prepareBrowserOperator(site, privateCommit, installed, issuerUser, directory, kube, fence);
					console.log("PREVIEW_BROWSER_OPERATOR_PREPARED");
				} else {
					fence();
					console.log(await checkRetiredBrowserOperator(site, privateCommit, installed, issuerUser, directory, kube));
				}
			} else {
				const needsDescriptor = operation === "configure" && slot !== "p1";
				const needsOperator = operation === "configure" && reserved;
				const directory = needsDescriptor ? operatorDir : descriptorPath;
				assert(process.argv.length === 7 + Number(needsDescriptor) + Number(needsOperator), invalid);
				const descriptor = needsDescriptor ? await approvedInputDescriptor(slot, descriptorPath!, laneRoot, privateCommit, kube) : undefined;
				const registration = JSON.parse((await privateBytes(recordPath)).toString("utf8"));
				const uid = registrationPin(site, registration);
				const operator = needsOperator && uid && directory ? await loadBrowserOperator(site, privateCommit, checkInstallation(uid), directory, kube) : undefined;
				assert(!needsOperator || operator, invalid);
				if (operator) {
					verifyOperatorIdentity(operator, site.registration.operatorUser);
					const stage = auditOperatorBindings(kube, slot, site.registration.operatorUser, uid);
					reviewOperatorAccess(operator, slot, stage);
				}
				configurePreviewBrowserSite(site, registration, operation, kube, privateCommit, descriptor?.storageClass);
				if (operator) {
					const stage = auditOperatorBindings(kube, slot, site.registration.operatorUser, uid);
					assert(stage !== "unbound", invalid);
					reviewOperatorAccess(operator, slot, stage);
				}
				console.log(operation === "configure" ? "PREVIEW_BROWSER_SITE_CONFIGURED" : "PREVIEW_BROWSER_SITE_REVOKED");
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		console.error(/^PREVIEW_BROWSER_[A-Z_]+$/u.test(message) ? message : invalid);
		process.exitCode = 1;
	}
}
