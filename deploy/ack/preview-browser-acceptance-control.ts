import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { browserSiteAdmissionName, browserSiteControlNamespace, browserSiteName, parsePreviewBrowserSite, type PreviewBrowserSite } from "./preview-browser-acceptance-site.ts";
import { approvedPreviewConfig } from "./preview-deploy-materials.ts";
import { previewNamespace, previewSlot } from "./preview-slot.ts";
import { privateBytes } from "./private-input.ts";

const invalid = "PREVIEW_BROWSER_SITE_CONTROL_INVALID";
const group = "rbac.authorization.k8s.io";
const admission = "admissionregistration.k8s.io";
const ownership = "agent-infra.agora.io/browser-acceptance-control";
const reader = browserSiteName + "-reader";
const repo = "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
type Kube = (args: string[], input?: string) => string;
type SiteIdentity = Pick<PreviewBrowserSite, "slot" | "namespace" | "clusterUid" | "host" | "registration">;
const asUser = (name: string) => ({ apiGroup: group, kind: "User", name });
const quoted = JSON.stringify;

function policy(site: SiteIdentity, pin: string | undefined, receipt: string) {
	const { slot, namespace, host, registration } = site;
	const cidrs = [...new Set([...registration.sandboxCidrs, ...registration.operatorCidrs])].join(",");
	const name = "agent-infra-preview-" + slot + "-browser-acceptance";
	const requiredAnnotations = {
		"nginx.ingress.kubernetes.io/ssl-redirect": "true",
		"nginx.ingress.kubernetes.io/force-ssl-redirect": "true",
		"nginx.ingress.kubernetes.io/whitelist-source-range": cidrs,
		"nginx.ingress.kubernetes.io/proxy-body-size": "32k",
		"nginx.ingress.kubernetes.io/proxy-read-timeout": "15",
		"nginx.ingress.kubernetes.io/proxy-next-upstream": "off",
		"meta.helm.sh/release-name": "agent-infra",
		"meta.helm.sh/release-namespace": namespace,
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
					namespaceObject.metadata.labels["agent-infra.agora.io/environment"] == ${quoted(slot)}${pin ? " && namespaceObject.metadata.uid == " + quoted(pin) : ""}` },
				validation,
			],
		},
	})) };
}

function controls(site: SiteIdentity & { namespaceUid?: string }, registration: any) {
	const { slot, namespace, host } = site;
	const owner = { [ownership]: slot };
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
	return { controls, record: named("ConfigMap", browserSiteAdmissionName(host), {
		immutable: true, data: { "registration.json": receipt },
	}, browserSiteControlNamespace, "v1") };
}

function get(kind: string, name: string, kube: Kube, namespace?: string) {
	const raw = kube(["get", kind, name, ...(namespace ? ["-n", namespace] : []), "--ignore-not-found", "-o", "json"]).trim();
	if (!raw) return;
	const object = JSON.parse(raw);
	assert(object.metadata?.name === name && object.metadata.namespace === namespace && object.metadata.uid &&
		object.metadata.resourceVersion && !object.metadata.deletionTimestamp, invalid);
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

function existingControls(site: SiteIdentity, enable: boolean, kube: Kube) {
	const label = "browser-acceptance-" + site.slot;
	const release = "agent-infra-preview-" + site.slot;
	const identities = [
		[release + "-resource-scope", ["ingresses", "certificates"], browserSiteName],
		[release + "-deploy-scope", ["rolebindings"], reader],
		...(site.slot === "p1" ? [] : [["agent-infra-preview-p1-deploy-scope", ["rolebindings"], reader]]),
	] as [string, string[], string][];
	const plans: (() => void)[] = [];
	for (const [name, resources, resourceName] of identities) {
		const original = get("validatingadmissionpolicy", name, kube);
		if (!original) continue;
		const conditions = original.spec?.matchConditions;
		assert(original.kind === "ValidatingAdmissionPolicy" && Array.isArray(conditions) &&
			original.spec.failurePolicy === "Fail" && original.spec.validations?.some((rule: any) =>
				typeof rule.message === "string" && (resources[0] === "rolebindings" ? rule.message.endsWith("_ROLE_BINDING_SCOPE") : rule.message.endsWith("_INGRESS_SCOPE"))), invalid);
		const expression = `!(request.namespace == ${quoted(site.namespace)} && request.resource.resource in ${quoted(resources)} && object != null && object.metadata.name == ${quoted(resourceName)})`;
		const match = conditions.filter((entry: any) => entry.name === label);
		assert(match.length < 2 && (!match.length || match[0].expression === expression), invalid);
		if (enable !== (match.length === 1)) {
			const value = enable ? [...conditions, { name: label, expression }] : conditions.filter((entry: any) => entry.name !== label);
			plans.push(() => {
				patchExact(original, "/spec/matchConditions", value, kube);
				assert(isDeepStrictEqual(get("validatingadmissionpolicy", name, kube)?.spec.matchConditions, value), invalid);
			});
		}
	}
	const roleName = release + "-deployer";
	const role = get("clusterrole", roleName, kube);
	assert(role?.kind === "ClusterRole" && Array.isArray(role.rules), invalid);
	const addition = { apiGroups: [group], resources: ["roles", "rolebindings"], resourceNames: [reader], verbs: ["get", "update", "patch", "delete"] };
	const match = role.rules.filter((rule: any) => isDeepStrictEqual(rule, addition));
	assert(match.length < 2, invalid);
	if (enable !== (match.length === 1)) {
		const rules = enable ? [...role.rules, addition] : role.rules.filter((rule: any) => !isDeepStrictEqual(rule, addition));
		plans.push(() => {
			patchExact(role, "/rules", rules, kube);
			assert(isDeepStrictEqual(get("clusterrole", roleName, kube)?.rules, rules), invalid);
		});
	}
	return () => { for (const patch of plans) patch(); };
}

export function configurePreviewBrowserSite(site: SiteIdentity & { namespaceUid?: string }, registration: any, operation: "configure" | "revoke", kube: Kube) {
	const { slot, namespace, clusterUid, namespaceUid } = site;
	const { namespaceUid: fixed, ...record } = registration;
	assert((fixed === undefined || typeof fixed === "string" && uuid.test(fixed)) &&
		isDeepStrictEqual(record, { schemaVersion: 1, slot, namespace, clusterUid, ...site.registration }), invalid);
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]).trim() === clusterUid, invalid);
	const target = get("namespace", namespace, kube);
	assert(!target || target.metadata.labels?.["agent-infra.agora.io/environment"] === slot, invalid);
	const withinUid = (namespaceUid === undefined || namespaceUid === target?.metadata.uid) &&
		(fixed === undefined || fixed === target?.metadata.uid);
	assert(operation === "revoke" || withinUid, invalid);
	const update = existingControls(site, operation === "configure", kube);
	const desired = controls(site, registration);
	const saved = managed(desired.record, kube);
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
				assert(checked?.status?.typeChecking && checked.status.observedGeneration === live.metadata.generation &&
					!checked.status.typeChecking.expressionWarnings?.length, invalid);
			}
		}
		update();
		if (!saved) kube(["create", "-f", "-", "-o", "name"], JSON.stringify(desired.record));
		assert(managed(desired.record, kube), invalid);
		return;
	}
	const workload = [];
	if (target && withinUid) {
		for (const [kind, name] of [["ingress", browserSiteName], ["certificate", browserSiteName], ["rolebinding", reader]] as const) {
			const object = get(kind, name, kube, namespace);
			if (!object) continue;
			const meta = object.metadata;
			assert(meta.annotations?.["meta.helm.sh/release-name"] === "agent-infra" &&
				meta.annotations?.["meta.helm.sh/release-namespace"] === namespace &&
				(kind !== "ingress" || isDeepStrictEqual(object.spec?.rules?.map((rule: any) => rule.host), [site.host])) &&
				(kind !== "certificate" || isDeepStrictEqual(object.spec?.dnsNames, [site.host])) &&
				(kind !== "rolebinding" || isDeepStrictEqual(object.subjects, [asUser(site.registration.operatorUser)])), invalid);
			workload.push({ object, kind, name });
		}
	}
	if (saved) deleteExact(saved, kube);
	assert(!managed(desired.record, kube), invalid);
	for (const { object, kind, name } of workload) {
		deleteExact(object, kube);
		assert(!get(kind, name, kube, namespace), invalid);
	}
	update();
	for (const object of [...desired.controls].reverse()) {
		const existing = managed(object, kube);
		if (existing) deleteExact(existing, kube);
		assert(!managed(object, kube), invalid);
	}
}

if (import.meta.main) {
	try {
		const [operation, slotName, laneRoot, privateCommit, recordPath] = process.argv.slice(2);
		const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
		assert(process.argv.length === 7 && (operation === "configure" || operation === "revoke") &&
			slotName && laneRoot && isAbsolute(laneRoot) && privateCommit &&
			recordPath && isAbsolute(recordPath) && kubeconfig && isAbsolute(kubeconfig), invalid);
		const slot = previewSlot(slotName);
		const approved = approvedPreviewConfig(slot, laneRoot, privateCommit, operation === "revoke");
		const base = `environments/${slot}/`;
		const lane = JSON.parse(approved(base + "lane.json").toString("utf8"));
		const config = JSON.parse(approved(base + "browser-acceptance-site.json").toString("utf8"));
		const certificate = JSON.parse(approved(base + "certificate.json").toString("utf8"));
		const registration = JSON.parse((await privateBytes(recordPath)).toString("utf8"));
		const site = parsePreviewBrowserSite(slot, config, lane, certificate,
			operation === "revoke" ? Date.parse(config.expiresAt) - 1000 : Date.now());
		assert(site.namespace === previewNamespace(slot), invalid);
		const kube: Kube = (args, input) => execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args], {
			input, encoding: "utf8", timeout: 25_000, maxBuffer: 2 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
		});
		configurePreviewBrowserSite(site, registration, operation, kube);
		console.log(operation === "configure" ? "PREVIEW_BROWSER_SITE_CONFIGURED" : "PREVIEW_BROWSER_SITE_REVOKED");
	} catch {
		console.error(invalid);
		process.exitCode = 1;
	}
}
