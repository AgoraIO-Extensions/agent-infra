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

const untimed = ["not-ready", "unreachable"].map(condition => ({
	key: "node.kubernetes.io/" + condition, operator: "Exists", effect: "NoExecute",
}));
const finite = untimed.map(item => ({ ...item, tolerationSeconds: 300 }));
type PodForm = "finite" | "untimed";

// Only actual p3 ECI Pods may share the second form. An absent key gives
// no timed eviction guarantee. Never infer a duration from the template.
function podForm(namespace: string, live: Workloads): PodForm {
	const omitted = [live.target, live.sourceWorker, live.sourceOther].every(pod => {
		const items = pod.spec?.tolerations;
		return Array.isArray(items) && items.length === 3 &&
			items.slice(1).every(item => item && !Object.hasOwn(item, "tolerationSeconds"));
	});
	return namespace === "agent-infra-preview-p3" && omitted ? "untimed" : "finite";
}

// No form is supplied for either controller template. Compare the whole
// PodSpec in every case, including env, volumes, sidecars and token mounts.
function checkTemplate(actual: Document, planned: Document, form?: PodForm) {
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
	if (form) delete normalized.nodeName;
	if (!Array.isArray(expected.tolerations) || !same(expected.tolerations.slice(1), finite)) fail(podChanged);
	if (form === "untimed" && expected.nodeSelector?.type !== "virtual-kubelet") fail(podChanged);
	if (!same(normalized, {
		...defaults, ...expected,
		...(form === "untimed" && { tolerations: [expected.tolerations[0], ...untimed] }),
		containers: [{ ...containerDefaults, ...expected.containers[0] }],
	})) fail(podChanged);
}

function running(pod: Document, planned: Document, nodes: Set<string>, form: PodForm) {
	checkTemplate(pod, planned, form);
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
			// Keep the original finite identity. Bind the distinct observed pair on each Pod.
			...(form === "untimed" && { tolerations: spec.tolerations }),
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
	checkTemplate(deployment.spec.template, target.spec.template);
	checkTemplate(replicaSet.spec.template, target.spec.template);
	for (const role of ["sourceWorker", "sourceOther"] as const) {
		checkObject(live[role], "Pod", namespace);
		if (live[role].metadata.name !== planned[role].metadata.name) fail("PROBE_SOURCE_CHANGED");
	}
	if (new Set([deployment, replicaSet, live.target, live.sourceWorker, live.sourceOther]
		.map(item => item.metadata.uid)).size !== 5) fail(podChanged);
	const form = podForm(namespace, live);
	return {
		replicaSetUid: replicaSet.metadata.uid,
		target: running(live.target, target.spec.template, nodes, form),
		sourceWorker: running(live.sourceWorker, planned.sourceWorker, nodes, form),
		sourceOther: running(live.sourceOther, planned.sourceOther, nodes, form),
	};
}
