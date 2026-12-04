import assert from "node:assert/strict";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";

type Resource = Record<string, any>;

const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const clusterKinds = new Set([
	"MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding",
	"ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding",
]);
const rollingUpdate = { type: "RollingUpdate", rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" } };

function serverDefault(path: string, value: unknown, resource: Resource) {
	if (resource.kind === "Service") {
		const address = resource.spec.clusterIP;
		if (path === "spec.clusterIP") return typeof address === "string" && isIP(address) === 4;
		if (path === "spec.clusterIPs") return typeof address === "string" && isDeepStrictEqual(value, [address]);
		if (path === "spec.ipFamilies") return isDeepStrictEqual(value, ["IPv4"]);
		const defaults: Record<string, string> = {
			"spec.type": "ClusterIP", "spec.internalTrafficPolicy": "Cluster", "spec.ipFamilyPolicy": "SingleStack", "spec.sessionAffinity": "None",
		};
		return defaults[path] === value || (/^spec\.ports\.\d+\.protocol$/u.test(path) && value === "TCP");
	}
	if (clusterKinds.has(resource.kind)) {
		return (/^spec\.(matchConstraints|matchResources)\.matchPolicy$/u.test(path) && value === "Equivalent") ||
			(/^spec\.matchConstraints\.resourceRules\.\d+\.scope$/u.test(path) && value === "*");
	}
	if (resource.kind !== "Deployment" && resource.kind !== "StatefulSet") return false;
	const defaults: Resource = {
		"spec.paused": false,
		"spec.revisionHistoryLimit": 10,
		"spec.progressDeadlineSeconds": 600,
		"spec.strategy": rollingUpdate,
		"spec.updateStrategy": { type: "RollingUpdate", rollingUpdate: { partition: 0 } },
		"spec.podManagementPolicy": "OrderedReady",
		"spec.persistentVolumeClaimRetentionPolicy": { whenDeleted: "Retain", whenScaled: "Retain" },
		"spec.template.spec.dnsPolicy": "ClusterFirst",
		"spec.template.spec.restartPolicy": "Always",
		"spec.template.spec.schedulerName": "default-scheduler",
		"spec.template.spec.terminationGracePeriodSeconds": 30,
	};
	if (Object.hasOwn(defaults, path)) return isDeepStrictEqual(defaults[path], value);
	if (path === "spec.template.spec.serviceAccount") return value === resource.spec.template.spec.serviceAccountName;
	if (/^spec\.volumeClaimTemplates\.\d+\./u.test(path)) {
		const defaults: Resource = { apiVersion: "v1", kind: "PersistentVolumeClaim", status: { phase: "Pending" }, "spec.volumeMode": "Filesystem" };
		const field = path.split(".").slice(3).join(".");
		return Object.hasOwn(defaults, field) && isDeepStrictEqual(defaults[field], value);
	}
	if (/^spec\.template\.spec\.volumes\.\d+\.(secret|configMap)\.defaultMode$/u.test(path)) return value === 420;
	const container = /^spec\.template\.spec\.(containers|initContainers)\.\d+\.(.+)$/u.exec(path);
	if (!container) return false;
	const field = container[2]!;
	if (/^ports\.\d+\.protocol$/u.test(field)) return value === "TCP";
	if (/^env\.\d+\.valueFrom\.fieldRef\.apiVersion$/u.test(field)) return value === "v1";
	const probe = /^(?:liveness|readiness|startup)Probe\.(.+)$/u.exec(field);
	if (probe) {
		const defaults: Resource = { failureThreshold: 3, successThreshold: 1, timeoutSeconds: 1, periodSeconds: 10, "httpGet.scheme": "HTTP" };
		return defaults[probe[1]!] === value;
	}
	const containerDefaults: Resource = {
		terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File", imagePullPolicy: "IfNotPresent",
	};
	return containerDefaults[field] === value;
}

function removeDefaults(actual: Resource, expected: Resource, resource: Resource, path = "") {
	for (const [key, value] of Object.entries(actual)) {
		const location = path ? path + "." + key : key;
		if (!Object.hasOwn(expected, key)) {
			if (!Array.isArray(actual) && serverDefault(location, value, resource)) delete actual[key];
			continue;
		}
		const counterpart = expected[key];
		if (value && counterpart && typeof value === "object" && typeof counterpart === "object")
			removeDefaults(value, counterpart, resource, location);
	}
}

export function matchesManagedResource(observed: Resource, declared: Resource) {
	const actual = structuredClone(observed);
	const expected = structuredClone(declared);
	const clusterScoped = clusterKinds.has(expected.kind);
	if (actual.metadata?.namespace !== (clusterScoped ? undefined : namespace) ||
		!actual.metadata?.uid || !actual.metadata.resourceVersion || actual.metadata.deletionTimestamp ||
		actual.metadata.annotations?.["meta.helm.sh/release-name"] !== release ||
		actual.metadata.annotations?.["meta.helm.sh/release-namespace"] !== namespace) return false;
	delete actual.status;
	for (const field of ["uid", "resourceVersion", "generation", "creationTimestamp", "managedFields"])
		delete actual.metadata[field];
	if (!Object.hasOwn(expected.metadata, "namespace")) delete actual.metadata.namespace;
	delete actual.metadata.annotations["meta.helm.sh/release-name"];
	delete actual.metadata.annotations["meta.helm.sh/release-namespace"];
	const change = actual.metadata.annotations["deployment.kubernetes.io/revision"];
	if (actual.kind === "Deployment" && typeof change === "string" && /^[1-9][0-9]*$/u.test(change))
		delete actual.metadata.annotations["deployment.kubernetes.io/revision"];
	if (actual.metadata.labels?.["app.kubernetes.io/managed-by"] === "Helm" &&
		!expected.metadata.labels?.["app.kubernetes.io/managed-by"]) delete actual.metadata.labels["app.kubernetes.io/managed-by"];
	for (const field of ["annotations", "labels"]) {
		if (actual.metadata[field] && !Object.keys(actual.metadata[field]).length && !expected.metadata[field])
			delete actual.metadata[field];
	}
	if (actual.kind === "Deployment" && actual.metadata.name === "agent-infra-directory") {
		const metadata = actual.spec?.template?.metadata;
		const stamp = metadata?.annotations?.["kubectl.kubernetes.io/restartedAt"];
		if (typeof stamp === "string" && Number.isFinite(Date.parse(stamp))) {
			delete metadata.annotations["kubectl.kubernetes.io/restartedAt"];
			if (!Object.keys(metadata.annotations).length && !expected.spec.template.metadata.annotations)
				delete metadata.annotations;
		}
	}
	removeDefaults(actual, expected, observed);
	return isDeepStrictEqual(actual, expected);
}

/** Compare the complete Helm inventory after folding only known Kubernetes defaults. */
export function verifyManagedReleaseObjects(declared: Resource[], read: (names: string[]) => Resource[]) {
	assert(declared.length > 0, "ACK_4405_BASELINE_OBJECT_MISSING");
	const observed = read(declared.map(resource => `${resource.kind}/${resource.metadata.name}`));
	assert.equal(observed.length, declared.length, "ACK_4405_BASELINE_OBJECT_MISSING");
	return declared.map(resource => {
		const matches = observed.filter(item => item.kind === resource.kind && item.metadata?.name === resource.metadata.name);
		assert(matches.length === 1 && matchesManagedResource(matches[0]!, resource), "ACK_4405_BASELINE_OBJECT_DRIFT");
		return matches[0]!;
	});
}
