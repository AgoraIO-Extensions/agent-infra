import { isIP } from "node:net";
import { isDeepStrictEqual as same } from "node:util";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { matchesComputeLabelsV1, observedComputeInstanceIdV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { fail, initialImageIdMatches, namePattern, uidPattern } from "./networkpolicy-evidence.ts";

type Document = Record<string, any>;
type Workloads = { target: Document; sourceWorker: Document; sourceOther: Document };
const podChanged = "PROBE_POD_CHANGED";
const controllerChanged = "PROBE_CONTROLLER_MISSING";
const defaults = {
	restartPolicy: "Always", dnsPolicy: "ClusterFirst", schedulerName: "default-scheduler",
	terminationGracePeriodSeconds: 30, serviceAccount: "default", serviceAccountName: "default",
	priority: 0, preemptionPolicy: "PreemptLowerPriority",
};
const containerDefaults = {
	imagePullPolicy: "IfNotPresent", terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File",
};
const tolerations = ["not-ready", "unreachable"].map(condition => ({
	key: "node.kubernetes.io/" + condition, operator: "Exists", effect: "NoExecute", tolerationSeconds: 300,
}));

function checkObject(item: Document, kind: string, namespace: string, owner?: Document) {
	const meta = item?.metadata;
	const version = kind === "Pod" ? "v1" : "apps/v1";
	if (item?.kind !== kind || item.apiVersion !== version || meta?.namespace !== namespace ||
		typeof meta.name !== "string" || !namePattern.test(meta.name) ||
		typeof meta.uid !== "string" || !uidPattern.test(meta.uid) || meta.deletionTimestamp)
		fail(kind === "Pod" ? podChanged : controllerChanged);
	const parents = meta.ownerReferences ?? [];
	const ref = parents[0];
	if (!Array.isArray(parents) || (owner ? parents.length !== 1 || ref?.controller !== true ||
		ref.apiVersion !== owner.apiVersion || ref.kind !== owner.kind ||
		ref.name !== owner.metadata.name || ref.uid !== owner.metadata.uid : parents.length !== 0))
		fail(controllerChanged);
}

// Compare the whole PodSpec, allowing only known API defaults and the actual
// scheduling result. This also closes env, volumes, sidecars and token mounts.
function checkTemplate(actual: Document, planned: Document, scheduled: boolean) {
	const annotations = actual?.metadata?.annotations;
	if (annotations?.["k8s.aliyun.com/eci-auto-imc"] !== "false" ||
		Object.keys(annotations).some(key => /^k8s\.aliyun\.com\/(?:eci-)?(?:imc|image-cache)(?:-|$)/u.test(key)))
		fail("PROBE_IMAGE_CACHE_UNPROVEN");
	const labels = actual.metadata.labels;
	if (!matchesComputeLabelsV1("eci", labels) ||
		Object.entries(planned.metadata.labels).some(([key, value]) => labels?.[key] !== value))
		fail(podChanged);
	const spec = actual.spec;
	const expected = planned.spec;
	if (!Array.isArray(spec?.containers) || spec.containers.length !== 1) fail(podChanged);
	const normalized = {
		...defaults, ...spec,
		containers: [{ ...containerDefaults, ...spec.containers[0] }],
	};
	if (scheduled) {
		delete normalized.nodeName;
		if (same(spec.tolerations, [...expected.tolerations, ...tolerations]))
			normalized.tolerations = expected.tolerations;
	}
	if (!same(normalized, {
		...defaults, ...expected,
		containers: [{ ...containerDefaults, ...expected.containers[0] }],
	})) fail(podChanged);
}

function running(pod: Document, planned: Document, nodes: Set<string>) {
	checkTemplate(pod, planned, true);
	const { metadata, spec, status } = pod;
	const instanceId = observedComputeInstanceIdV1("eci", metadata.annotations);
	const container = status?.containerStatuses?.[0];
	const startedAt = container?.state?.running?.startedAt;
	const ready = Array.isArray(status?.conditions)
		? status.conditions.filter((condition: Document) => condition?.type === "Ready") : [];
	const image = planned.spec.containers[0].image;
	if (!instanceId || !nodes.has(spec.nodeName) || status?.phase !== "Running" || !isIP(status.podIP) ||
		ready.length !== 1 || ready[0].status !== "True" ||
		!Array.isArray(status.containerStatuses) || status.containerStatuses.length !== 1 ||
		container?.name !== "probe" || container.ready !== true || (container.started !== undefined && container.started !== true) ||
		container.restartCount !== 0 || typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt)) ||
		Object.keys(container.state).length !== 1 || typeof container.containerID !== "string" || !container.containerID.trim() ||
		container.image !== image || !initialImageIdMatches(image, container.imageID))
		fail("PROBE_RUNTIME_UNPROVEN");
	return {
		uid: metadata.uid, nodeName: spec.nodeName, imageID: container.imageID,
		identitySha256: networkPolicySpecSha256V1({
			name: metadata.name, instanceId, containerID: container.containerID, startedAt, podIP: status.podIP,
		}),
	};
}

// Reuse the existing snapshots before/after a step and at assembly. Nothing
// here fetches credentials, queries a registry, launches a Pod or performs exec.
export function initialProbeRuntime(namespace: string, nodes: Set<string>, planned: Workloads,
	live: Workloads, deployment: Document, replicaSet: Document) {
	checkObject(deployment, "Deployment", namespace);
	checkObject(replicaSet, "ReplicaSet", namespace, deployment);
	checkObject(live.target, "Pod", namespace, replicaSet);
	const target = planned.target;
	if (deployment.metadata.name !== target.metadata.name || deployment.spec?.replicas !== 1 ||
		replicaSet.spec?.replicas !== 1 || !same(deployment.spec.selector, target.spec.selector) ||
		Object.entries(target.metadata.labels).some(([key, value]) => deployment.metadata.labels?.[key] !== value))
		fail(controllerChanged);
	checkTemplate(deployment.spec.template, target.spec.template, false);
	checkTemplate(replicaSet.spec.template, target.spec.template, false);
	for (const role of ["sourceWorker", "sourceOther"] as const) {
		checkObject(live[role], "Pod", namespace);
		if (live[role].metadata.name !== planned[role].metadata.name) fail("PROBE_SOURCE_CHANGED");
	}
	if (new Set([deployment, replicaSet, live.target, live.sourceWorker, live.sourceOther]
		.map(item => item.metadata.uid)).size !== 5) fail(podChanged);
	return {
		replicaSetUid: replicaSet.metadata.uid,
		target: running(live.target, target.spec.template, nodes),
		sourceWorker: running(live.sourceWorker, planned.sourceWorker, nodes),
		sourceOther: running(live.sourceOther, planned.sourceOther, nodes),
	};
}
