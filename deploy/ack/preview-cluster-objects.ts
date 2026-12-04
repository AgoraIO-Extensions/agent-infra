import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const admission = new Set([
	"MutatingAdmissionPolicy.admissionregistration.k8s.io", "MutatingAdmissionPolicyBinding.admissionregistration.k8s.io",
	"ValidatingAdmissionPolicy.admissionregistration.k8s.io", "ValidatingAdmissionPolicyBinding.admissionregistration.k8s.io",
]);

export function previewClusterObject(resource: string, name: string, namespace: string, release: string) {
	const invalid = "PREVIEW_CLUSTER_OBJECT_INVALID";
	assert(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/u.test(name), invalid);
	if (resource === "ClusterRole.rbac.authorization.k8s.io" || resource === "ClusterRoleBinding.rbac.authorization.k8s.io") {
		assert(name === namespace + "-operations", invalid);
	} else if (resource === "ImageCache.eci.alibabacloud.com") {
		assert(name.startsWith(namespace + "-cache-"), invalid);
	} else {
		const maintenance = "maintenance-" + createHash("sha256").update(namespace + "/" + release).digest("hex").slice(0, 24);
		assert(admission.has(resource) &&
			(name.startsWith(namespace + "-session-") || name.startsWith(namespace + "-agent-workload-") || name === maintenance), invalid);
	}
	return resource + " " + name;
}

export function previewClusterInventory(manifest: string, namespace: string, release: string, kube: (args: string[], input?: string) => string) {
	const fields = '{{.apiVersion}} {{.kind}} {{.metadata.name}} {{if .metadata.namespace}}{{.metadata.namespace}}{{else}}-{{end}}{{"\\n"}}';
	const raw = kube(["create", "--dry-run=client", "--validate=false", "-n", namespace, "-f", "-", "-o", "go-template=" + fields], manifest);
	assert(raw.trim(), "PREVIEW_CLUSTER_INVENTORY_EMPTY");
	const objects = [];
	let includesCertificate = false;
	for (const line of raw.trim().split("\n")) {
		const [api, kind, name, objectNamespace, ...extra] = line.split(/\s+/u);
		assert(api && kind && name && objectNamespace && !extra.length, "PREVIEW_CLUSTER_OBJECT_INVALID");
		if (objectNamespace === namespace) {
			includesCertificate ||= kind === "Certificate";
			continue;
		}
		assert(objectNamespace === "-" && api.endsWith("/v1"), "PREVIEW_CLUSTER_OBJECT_INVALID");
		objects.push(previewClusterObject(kind + "." + api.split("/")[0], name, namespace, release));
	}
	return { objects, includesCertificate };
}
