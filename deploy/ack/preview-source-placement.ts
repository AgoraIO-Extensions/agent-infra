import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlockList, isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
	compileWorkloadEgressRulesV1,
	labelsSatisfySelectorV1,
	networkPolicySpecSha256V1,
	type WorkloadEgressPolicyV1,
} from "../../packages/platform-core/src/workload-network-policy.ts";
import {
	assertTemplatePreflightPlacement,
	isDefaultNodeToleration,
	observedPreflightComputeInstance,
	normalizeTemplatePreflightNetworkSpec,
	templatePreflightPlacementFields,
} from "./template-model-preflight.mjs";
import { eciPlacementFieldsV1 } from "./networkpolicy-enforcement.mjs";

type Kube = (args: string[], input?: string) => string;
type Resource = { apiVersion: string; kind: string; metadata: {
	name: string; namespace: string; labels: Record<string, string>; annotations: Record<string, string>;
}; spec?: Record<string, unknown>; data?: Record<string, string>; binaryData?: Record<string, string>; immutable?: boolean };
type Probe = {
	origin: string; token: string; family: 4 | 6; address: string;
};
type Placement = {
	namespace: string; sourceCommit: string; templateId: string; imageReference: string;
	imageDigest: string; imagePullSecret: string; resources: unknown; transport: string;
	expectedNodePrefix: string; placement: unknown;
	allowedPodTopologyLabelValues?: Record<string, string[]>;
	egress: WorkloadEgressPolicyV1;
};
type Operation = {
	run: string; attempt: string; namespaceUid: string; installationId: string; expiresAt: string;
};

const failure = "PREVIEW_SOURCE_PLACEMENT_INVALID";
const pending = "PREVIEW_SOURCE_OPERATION_UNCONFIRMED";
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const gate = "agent-infra.agora.io/source-sample";
const servicePrefix = "agent-infra.agora.io/";
const program = new URL("./preview-source-probe.ts", import.meta.url);
const executionSeconds = 120;

function cidrContains(cidr: string, address: string) {
	const [base, prefix] = cidr.split("/");
	const family = isIP(address);
	if (!family || !base || isIP(base) !== family) return false;
	const list = new BlockList();
	const type = family === 4 ? "ipv4" : "ipv6";
	list.addSubnet(base, Number(prefix), type);
	return list.check(address, type);
}

function placementName(operation: Omit<Operation, "expiresAt">, template: string, family: 4 | 6) {
	return "preview-source-" + sha({
		namespaceUid: operation.namespaceUid, installationId: operation.installationId,
		run: operation.run, attempt: operation.attempt, template, family,
	}).slice(0, 32);
}

function probeHttpsRule(probe: Probe) {
	return {
		to: [{ ipBlock: { cidr: probe.address + (probe.family === 4 ? "/32" : "/128") } }],
		ports: [{ port: 443, protocol: "TCP" }],
	};
}

export function renderPreviewSourcePlacement(placement: Placement, probe: Probe, operation: Operation) {
	assert(["claude", "opencode"].includes(placement.templateId) && placement.transport === "paseo-sdk-pod" &&
		/^sha256:[a-f0-9]{64}$/u.test(placement.imageDigest) &&
		placement.imageReference.endsWith("@" + placement.imageDigest) &&
		placement.egress.nativeEgress?.mode === "public-web", failure);
	const scheduling = templatePreflightPlacementFields(placement);
	assert(isDeepStrictEqual(scheduling, eciPlacementFieldsV1("amd64")), failure);
	const rules = compileWorkloadEgressRulesV1(placement.egress);
	const permitsTarget = rules.some(rule =>
		rule.ports.some(port => port.protocol === "TCP" && port.port === 443) &&
		rule.to.some(peer => peer.ipBlock && ["0.0.0.0/0", "2000::/3"].includes(peer.ipBlock.cidr) && cidrContains(peer.ipBlock.cidr, probe.address) &&
			!peer.ipBlock.except?.some(cidr => cidrContains(cidr, probe.address))));
	assert(permitsTarget && isIP(probe.address) === probe.family, failure);
	const name = placementName(operation, placement.templateId, probe.family);
	const probeLabels = { [servicePrefix + "preview-source-sample"]: name };
	const metadata = {
		name, namespace: placement.namespace, labels: probeLabels,
		annotations: {
			[servicePrefix + "source-sample-binding"]: sha({ operation, placement, probe }),
			[servicePrefix + "source-sample-expires-at"]: operation.expiresAt,
			[servicePrefix + "source-sample-run"]: operation.run,
			[servicePrefix + "source-sample-attempt"]: operation.attempt,
			[servicePrefix + "source-sample-namespace-uid"]: operation.namespaceUid,
			[servicePrefix + "source-sample-installation-id"]: operation.installationId,
			[servicePrefix + "source-sample-source"]: placement.sourceCommit,
		},
	};
	const config: Resource = {
		apiVersion: "v1", kind: "ConfigMap", metadata, immutable: true,
		data: { "probe.ts": readFileSync(program, "utf8"), "probe.json": JSON.stringify({ ...probe, validUntil: Date.parse(operation.expiresAt) }) },
	};
	const policy: Resource = {
		apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata,
		spec: {
			podSelector: { matchLabels: probeLabels }, policyTypes: ["Ingress", "Egress"], ingress: [],
			egress: [
				...rules.filter(entry => entry.ports.every(port => port.port === 53)),
				probeHttpsRule(probe),
			],
		},
	};
	const pod: Resource = {
		apiVersion: "v1", kind: "Pod", metadata,
		spec: {
			...scheduling,
			automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never",
			activeDeadlineSeconds: executionSeconds, schedulingGates: [{ name: gate }],
			imagePullSecrets: [{ name: placement.imagePullSecret }],
			securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
			containers: [{
				name: "source-sample", image: placement.imageReference, imagePullPolicy: "IfNotPresent",
				command: ["/usr/local/bin/node", "/probe/probe.ts", "/probe/probe.json"], resources: placement.resources,
				securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
				volumeMounts: [{ name: "probe", mountPath: "/probe", readOnly: true }],
			}],
			volumes: [{ name: "probe", configMap: { name } }],
		},
	};
	return { config, policy, pod, egressPolicySha256: networkPolicySpecSha256V1(rules) };
}

function resourceKey(object: Resource) {
	return object.kind === "NetworkPolicy" ? "networkpolicy" : object.kind.toLowerCase();
}

function readObject(kube: Kube, wanted: Resource) {
	const raw = kube(["get", resourceKey(wanted), wanted.metadata.name, "-n", wanted.metadata.namespace, "--ignore-not-found", "-o", "json"]);
	if (!raw) return undefined;
	const value = JSON.parse(raw);
	assert(value.kind === wanted.kind && value.metadata?.name === wanted.metadata.name &&
		value.metadata.namespace === wanted.metadata.namespace && value.metadata.uid && value.metadata.resourceVersion &&
		!value.metadata.deletionTimestamp &&
		Object.entries(wanted.metadata.labels).every(([key, item]) => value.metadata.labels?.[key] === item) &&
		Object.entries(wanted.metadata.annotations).every(([key, item]) => value.metadata.annotations?.[key] === item), pending);
	return value;
}

function assertPod(wanted: Resource, live: any, allowedTopology: Record<string, string[]>) {
	const spec = live.spec;
	const expected = wanted.spec!;
	const actualContainer = spec?.containers?.[0];
	const renderedContainer = (expected.containers as Record<string, unknown>[])[0]!;
	assert(spec && Array.isArray(spec.containers), failure);
	const tolerations = (spec.tolerations ?? []).filter((entry: any) => !isDefaultNodeToleration(entry));
	assert(spec.containers.length === 1 && !spec.ephemeralContainers?.length && !spec.initContainers?.length &&
		!spec.hostNetwork && !spec.hostPID && !spec.hostIPC && !spec.shareProcessNamespace && !spec.runtimeClassName &&
		Object.entries(live.metadata.labels).every(([key, value]) =>
			Object.hasOwn(wanted.metadata.labels, key) || allowedTopology[key]?.includes(String(value))) &&
		["automountServiceAccountToken", "enableServiceLinks", "restartPolicy", "activeDeadlineSeconds", "imagePullSecrets",
			"securityContext", "nodeSelector", "affinity", "topologySpreadConstraints", "priorityClassName"].every(key => isDeepStrictEqual(spec[key], expected[key])) &&
		(spec.schedulerName ?? "default-scheduler") === "default-scheduler" &&
		isDeepStrictEqual(new Set(tolerations), new Set(expected.tolerations as unknown[] ?? [])) &&
		Object.entries(renderedContainer).every(([key, value]) => isDeepStrictEqual(actualContainer[key], value)) &&
		!actualContainer.args?.length && !actualContainer.env && !actualContainer.envFrom && !actualContainer.lifecycle && !actualContainer.ports?.length &&
		!actualContainer.workingDir && !actualContainer.stdin && !actualContainer.tty && !actualContainer.volumeDevices?.length &&
		!actualContainer.livenessProbe && !actualContainer.readinessProbe && !actualContainer.startupProbe &&
		spec.volumes?.length === 1 && spec.volumes[0]?.name === "probe" &&
		spec.volumes[0]?.configMap?.name === wanted.metadata.name &&
		Object.keys(spec.volumes[0]).every(key => ["configMap", "name"].includes(key)), failure);
}

function assertNoAdditionalPolicies(kube: Kube, pod: any, current: any) {
	const { items } = JSON.parse(kube(["get", "networkpolicy", "-n", pod.metadata.namespace, "-o", "json"]));
	assert(Array.isArray(items) && items.some(item => item.metadata?.uid === current.metadata.uid) &&
		items.every(item => item.metadata?.uid === current.metadata.uid
			? item.metadata.resourceVersion === current.metadata.resourceVersion :
			(!item.spec?.egress && item.spec?.policyTypes?.includes("Ingress") && !item.spec?.policyTypes?.includes("Egress")) ||
			!labelsSatisfySelectorV1(pod.metadata.labels, item.spec?.podSelector)), failure);
}

function removeOwned(kube: Kube, wanted: Resource, checked: { uid: string; resourceVersion: string }) {
	const object = readObject(kube, wanted);
	if (!object) return;
	assert(object.metadata.uid === checked.uid && object.metadata.resourceVersion === checked.resourceVersion, pending);
	const base = wanted.kind === "NetworkPolicy" ? "/apis/networking.k8s.io/v1" : "/api/v1";
	const plural = wanted.kind === "NetworkPolicy" ? "networkpolicies" : resourceKey(wanted) + "s";
	try {
		kube(["delete", "--raw", base + "/namespaces/" + wanted.metadata.namespace + "/" + plural + "/" + wanted.metadata.name,
			"-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", ...(wanted.kind === "Pod" ? { gracePeriodSeconds: 0 } : {}),
			preconditions: checked }));
	} catch {
		assert(!readObject(kube, wanted), pending);
	}
	assert(!readObject(kube, wanted), pending);
}

export function samplePreviewPlacement(placement: Placement, probe: Probe, operation: Operation, kube: Kube,
	checkCurrent: () => void, journal: (entry: object) => void) {
	const { config, policy, pod, egressPolicySha256 } = renderPreviewSourcePlacement(placement, probe, operation);
	const objects = [config, policy, pod];
	const name = pod.metadata.name;
	const namespace = pod.metadata.namespace;
	const created = new Map<Resource, string>();
	journal({ phase: "placement-starting", operation, name, template: placement.templateId, family: probe.family, token: probe.token });
	assert(Date.parse(operation.expiresAt) > Date.now(), pending);
	for (const object of objects) {
		checkCurrent();
		assert(!readObject(kube, object), pending);
		let response;
		try {
			response = JSON.parse(kube(["create", "-f", "-", "-o", "json"], JSON.stringify(object)));
		} catch {
			const uncertain = readObject(kube, object);
			journal({ phase: "placement-create-unknown", name, kind: object.kind, observedUid: uncertain?.metadata.uid });
			throw new Error(pending);
		}
		const identity = response?.metadata;
		assert(response?.kind === object.kind && identity?.name === object.metadata.name && identity.namespace === namespace &&
			typeof identity.uid === "string" && identity.uid && typeof identity.resourceVersion === "string" && identity.resourceVersion, pending);
		journal({ phase: "placement-object", name, kind: object.kind, uid: identity.uid, resourceVersion: identity.resourceVersion });
		const live = readObject(kube, object);
		assert(live?.metadata.uid === identity.uid, pending);
		created.set(object, identity.uid);
	}
	const mounted = readObject(kube, config);
	const current = readObject(kube, policy);
	let live = readObject(kube, pod);
	assert(mounted?.metadata.uid === created.get(config) && mounted.immutable === true &&
		isDeepStrictEqual(mounted.data, config.data) && current?.metadata.uid === created.get(policy) &&
		networkPolicySpecSha256V1(normalizeTemplatePreflightNetworkSpec(current.spec)) === networkPolicySpecSha256V1(policy.spec) &&
		live?.metadata.uid === created.get(pod), failure);
	assertPod(pod, live, placement.allowedPodTopologyLabelValues ?? {});
	assertNoAdditionalPolicies(kube, live, current);
	checkCurrent();
	assert(Date.parse(operation.expiresAt) > Date.now() && isDeepStrictEqual(live.spec.schedulingGates, [{ name: gate }]), pending);
	const update = [
		{ op: "test", path: "/metadata/uid", value: live.metadata.uid },
		{ op: "test", path: "/metadata/resourceVersion", value: live.metadata.resourceVersion },
		{ op: "remove", path: "/spec/schedulingGates/0" },
	];
	journal({ phase: "placement-release-intent", name, uid: live.metadata.uid, resourceVersion: live.metadata.resourceVersion });
	const patchDirectory = mkdtempSync(join(tmpdir(), "preview-source-patch-"));
	try {
		const path = join(patchDirectory, "patch.json");
		writeFileSync(path, JSON.stringify(update), { mode: 0o600, flag: "wx" });
		kube(["patch", "pod", name, "-n", namespace, "--type=json", "--patch-file=" + path, "-o", "name"]);
	} catch {
		throw new Error(pending);
	} finally {
		rmSync(patchDirectory, { recursive: true, force: true });
	}
	const released = readObject(kube, pod);
	assert(released?.metadata.uid === live.metadata.uid && released.metadata.resourceVersion !== live.metadata.resourceVersion &&
		!released.spec?.schedulingGates?.length, pending);
	assertPod(pod, released, placement.allowedPodTopologyLabelValues ?? {});
	try {
		kube(["wait", "pod", name, "-n", namespace, "--for=jsonpath={.status.phase}=Succeeded", "--timeout=120s"]);
	} catch {
		// The current object determines terminal status after an interrupted wait.
	}
	checkCurrent();
	live = readObject(kube, pod);
	assert(live?.metadata.uid === created.get(pod) && ["Succeeded", "Failed"].includes(live.status?.phase), pending);
	assertPod(pod, live, placement.allowedPodTopologyLabelValues ?? {});
	assertNoAdditionalPolicies(kube, live, current);
	const observedPolicy = readObject(kube, policy);
	assert(observedPolicy.metadata.uid === current.metadata.uid && observedPolicy.metadata.resourceVersion === current.metadata.resourceVersion, failure);
	const nodes = JSON.parse(kube(["get", "nodes", "--field-selector=metadata.name=" + live.spec.nodeName, "-o", "json"]));
	assert(nodes.items?.length === 1 && nodes.items[0]?.metadata?.name === live.spec.nodeName, failure);
	const [node] = nodes.items;
	assertTemplatePreflightPlacement(placement, live, node);
	assert(node.metadata?.uid && !node.metadata.deletionTimestamp &&
		Object.entries(pod.spec?.nodeSelector as Record<string, string>).every(([key, value]) => node.metadata.labels?.[key] === value), failure);
	const computeInstance = observedPreflightComputeInstance(placement, live) ?? node.metadata.uid;
	const actual = live.status.containerStatuses?.find((container: any) => container.name === "source-sample");
	assert(typeof actual?.imageID === "string" && actual.imageID.endsWith("@" + placement.imageDigest), failure);
	const request = live.status.phase === "Succeeded"
		? JSON.parse(kube(["logs", name, "-n", namespace, "-c", "source-sample", "--limit-bytes=1024"]))
		: undefined;
	assert(!request || (request.status === 200 && Number.isFinite(Date.parse(request.requestedAt)) &&
		Date.parse(request.completedAt) >= Date.parse(request.requestedAt) && Date.parse(request.completedAt) <= Date.parse(operation.expiresAt)), failure);
	const outcome = {
		phase: "placement-terminal", name, template: placement.templateId, family: probe.family, token: probe.token,
		podUid: live.metadata.uid, podResourceVersion: live.metadata.resourceVersion, computeInstance, imageID: actual.imageID,
		nodeUid: node.metadata.uid, nodeName: live.spec.nodeName, podAddress: live.status.podIP, hostAddress: live.status.hostIP,
		layoutSha256: sha(pod.spec), policyUid: observedPolicy.metadata.uid, policyResourceVersion: observedPolicy.metadata.resourceVersion,
		policySha256: networkPolicySpecSha256V1(normalizeTemplatePreflightNetworkSpec(observedPolicy.spec)), egressPolicySha256,
		status: live.status.phase, request,
	};
	journal(outcome);
	const verified = new Map([[config, mounted], [policy, observedPolicy], [pod, live]]);
	journal({ phase: "placement-delete-intent", name,
		objects: [...verified].map(([object, observed]) => ({
			kind: object.kind, uid: observed.metadata.uid, resourceVersion: observed.metadata.resourceVersion,
		})) });
	for (const object of objects.toReversed()) {
		checkCurrent();
		const { uid, resourceVersion } = verified.get(object).metadata;
		removeOwned(kube, object, { uid, resourceVersion });
	}
	journal({ phase: "placement-cleaned", name });
	assert(outcome.status === "Succeeded", "PREVIEW_SOURCE_HTTPS_FAILED");
	return outcome;
}

export function requirePreviewSourceAdmission(kube: Kube, slot: string, namespace: string) {
	const invalidConfig = {
		apiVersion: "v1", kind: "ConfigMap", immutable: true,
		metadata: { name: "preview-source-" + "0".repeat(32), namespace },
	};
	try {
		kube(["create", "--dry-run=server", "-f", "-", "-o", "name"], JSON.stringify(invalidConfig));
	} catch (error) {
		const stderr = (error as { stderr?: string | Buffer }).stderr?.toString() ?? "";
		assert(stderr.includes(slot.toUpperCase() + "_SOURCE_SAMPLE_SCOPE"), "PREVIEW_SOURCE_ADMISSION_UNCONFIRMED");
		return;
	}
	throw new Error("PREVIEW_SOURCE_ADMISSION_UNCONFIRMED");
}

const placementKinds = { Pod: "v1", NetworkPolicy: "networking.k8s.io/v1", ConfigMap: "v1" } as const;
type PlacementKind = keyof typeof placementKinds;
type Identity = { uid: string; resourceVersion: string };
const hasIdentity = (value: any): value is Identity =>
	typeof value?.uid === "string" && !!value.uid &&
	typeof value.resourceVersion === "string" && !!value.resourceVersion;

function isUnsited(pod: any) {
	return !pod.spec?.nodeName && !pod.status?.podIP && !pod.status?.podIPs?.length &&
		!["containerStatuses", "initContainerStatuses", "ephemeralContainerStatuses", "hostIPs"].some(key => pod.status?.[key]?.length) &&
		!pod.status?.hostIP && !pod.status?.startTime;
}

function isGated(pod: any) {
	return (pod.status?.phase ?? "Pending") === "Pending" && isUnsited(pod) &&
		isDeepStrictEqual(pod.spec?.schedulingGates, [{ name: gate }]);
}

function isReleasedPending(pod: any) {
	const status = pod.status;
	return status?.phase === "Pending" && isUnsited(pod) &&
		specHasNoGates(pod.spec) &&
		Object.keys(status).every(key => ["phase", "conditions", "reason", "message", "qosClass"].includes(key) ||
			(Array.isArray(status[key]) && status[key].length === 0 && ["containerStatuses", "initContainerStatuses",
				"ephemeralContainerStatuses", "podIPs", "hostIPs"].includes(key))) &&
		(status.conditions === undefined || (Array.isArray(status.conditions) && status.conditions.every((condition: any) =>
			condition.type === "PodScheduled" && condition.status === "False")));
}

function specHasNoGates(spec: any) {
	return spec?.schedulingGates === undefined || isDeepStrictEqual(spec.schedulingGates, []);
}

function assertReleasedLayout(expected: Resource, pod: any, topology: Record<string, string[]>) {
	assertPod(expected, pod, topology);
	const spec = structuredClone(pod.spec);
	delete spec.schedulingGates;
	const applyDefaults = (actual: Record<string, unknown>, defaults: Record<string, unknown>) => {
		for (const [key, value] of Object.entries(defaults))
			if (isDeepStrictEqual(actual[key], value)) delete actual[key];
	};
	applyDefaults(spec, { dnsPolicy: "ClusterFirst", schedulerName: "default-scheduler", serviceAccount: "default",
		serviceAccountName: "default", terminationGracePeriodSeconds: 30, priority: 0, preemptionPolicy: "PreemptLowerPriority" });
	applyDefaults(spec.containers[0], { terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File" });
	applyDefaults(spec.volumes[0].configMap, { defaultMode: 420 });
	spec.tolerations = (spec.tolerations ?? []).filter((entry: any) => !isDefaultNodeToleration(entry));
	const { schedulingGates: _gate, tolerations, ...wanted } = expected.spec!;
	const { tolerations: actualTolerations, ...actual } = spec;
	assert(isDeepStrictEqual(wanted, actual) && isDeepStrictEqual(new Set(tolerations as unknown[]), new Set(actualTolerations)) &&
		isDeepStrictEqual(pod.metadata.annotations, expected.metadata.annotations) &&
		!pod.metadata.ownerReferences?.length && !pod.metadata.finalizers?.length, pending);
}

export type PendingCleanup = {
	read: () => unknown;
	save: (snapshot: unknown) => void;
	render?: (template: string, image: string, probe: Probe, operation: Operation) => {
		expected: ReturnType<typeof renderPreviewSourcePlacement>;
		topology: Record<string, string[]>;
	};
};

export function recoverPreviewSourcePlacement({
	resources, placements, operation, sourceCommit, namespace, kube, checkCurrent, journal, records, probes, pendingCleanup,
}: {
	resources: readonly any[]; placements?: readonly Placement[]; operation: Omit<Operation, "expiresAt">;
	sourceCommit: string; namespace: string;
	kube: Kube; checkCurrent: () => void; journal: (entry: object) => void; records: readonly any[];
	probes: ReadonlyMap<string, Probe>; pendingCleanup?: PendingCleanup;
}) {
	const placementRecords = records.filter(entry => entry.phase.startsWith("placement-"));
	const starts = placementRecords.filter(entry => entry.phase === "placement-starting");
	const names = new Set(starts.map(start => start.name));
	assert(starts.length > 0 && starts.length <= 4 && names.size === starts.length &&
		placementRecords.every(entry => names.has(entry.name)), pending);
	const claimedUids = new Set<string>();
	const relevant = (item: any) => {
		const ann = item?.metadata?.annotations;
		return names.has(item?.metadata?.name) || (ann?.[servicePrefix + "source-sample-run"] === operation.run &&
			ann?.[servicePrefix + "source-sample-attempt"] === operation.attempt);
	};
	const inventory = resources.filter(relevant);
	assert(inventory.length <= 12 && inventory.every(item => names.has(item.metadata.name) &&
		Object.hasOwn(placementKinds, item.kind)), pending);

	const checkpoint = pendingCleanup?.read() as { originalJournal: string; placements: Record<string, Identity> } | undefined;
	const originalJournal = sha(records);
	assert(checkpoint === undefined || (checkpoint?.originalJournal === originalJournal && checkpoint.placements &&
		Object.keys(checkpoint.placements).length === 1), pending);
	const verifiedPending: Record<string, Identity> = {};

	const plans = starts.map(start => {
		const { name, family, template, token } = start;
		const expiresAt = start.operation?.expiresAt;
		assert(["claude", "opencode"].includes(template) && [4, 6].includes(family) &&
			typeof expiresAt === "string" && Number.isFinite(Date.parse(expiresAt)) &&
			typeof token === "string" && isDeepStrictEqual(start.operation, { ...operation, expiresAt }) &&
			name === placementName(operation, template, family), pending);
		const entries = placementRecords.filter(entry => entry.name === name);
		assert(entries.every(entry => [
			"placement-starting", "placement-object", "placement-release-intent", "placement-terminal",
			"placement-delete-intent", "placement-cleaned",
		].includes(entry.phase)), pending);
		const one = (phase: string) => {
			const matches = entries.filter(entry => entry.phase === phase);
			assert(matches.length <= 1, pending);
			return matches[0];
		};
		const created = entries.filter(entry => entry.phase === "placement-object");
		const release = one("placement-release-intent");
		const terminal = one("placement-terminal");
		const deletion = one("placement-delete-intent");
		const cleaned = one("placement-cleaned");
		assert(created.every((item, index) => item.kind === ["ConfigMap", "NetworkPolicy", "Pod"][index] &&
			hasIdentity(item) && entries.indexOf(item) > entries.indexOf(start)), pending);
		// Later stages must cite these original objects. Kubernetes UIDs identify a single object across names and kinds.
		for (const { uid } of created) {
			assert(!claimedUids.has(uid), pending);
			claimedUids.add(uid);
		}
		const saved = new Map<PlacementKind, Identity>(created.map(item => [item.kind, {
			uid: item.uid, resourceVersion: item.resourceVersion,
		}]));
		if (release) {
			assert(created.length === 3 && hasIdentity(release) && release.uid === saved.get("Pod")?.uid &&
				entries.indexOf(release) > entries.indexOf(created[2]), pending);
			saved.set("Pod", { uid: release.uid, resourceVersion: release.resourceVersion });
		}
		if (terminal || deletion) {
			assert(release && terminal && deletion && entries.indexOf(release) < entries.indexOf(terminal) &&
				entries.indexOf(terminal) < entries.indexOf(deletion) && ["Succeeded", "Failed"].includes(terminal.status) &&
				terminal.token === token && terminal.family === family && terminal.template === template &&
				terminal.podUid === saved.get("Pod")?.uid &&
				terminal.podResourceVersion !== release.resourceVersion &&
				terminal.podResourceVersion !== created[2].resourceVersion &&
				terminal.policyUid === saved.get("NetworkPolicy")?.uid &&
				terminal.policyResourceVersion === saved.get("NetworkPolicy")?.resourceVersion &&
				Array.isArray(deletion.objects) && deletion.objects.length === 3 &&
				isDeepStrictEqual(deletion.objects, created.map(item => ({
					kind: item.kind, uid: item.uid, resourceVersion: item.kind === "Pod" ? terminal.podResourceVersion : item.resourceVersion,
				}))) && hasIdentity(deletion.objects[2]), pending);
			saved.set("Pod", { uid: terminal.podUid, resourceVersion: terminal.podResourceVersion });
		}
		assert(!cleaned || (deletion && entries.indexOf(cleaned) > entries.indexOf(deletion)), pending);

		const metadata = {
			name, namespace, labels: { [servicePrefix + "preview-source-sample"]: name },
			annotations: {
				[servicePrefix + "source-sample-expires-at"]: expiresAt,
				[servicePrefix + "source-sample-run"]: operation.run,
				[servicePrefix + "source-sample-attempt"]: operation.attempt,
				[servicePrefix + "source-sample-namespace-uid"]: operation.namespaceUid,
				[servicePrefix + "source-sample-installation-id"]: operation.installationId,
				[servicePrefix + "source-sample-source"]: sourceCommit,
			},
		};
		const checkpointPod = checkpoint?.placements[name];
		const read = (kind: PlacementKind, inspectReleased = false) => {
			const wanted = { kind, apiVersion: placementKinds[kind], metadata };
			const object = readObject(kube, wanted);
			if (object) {
				const snapshot = saved.get(kind);
				assert(!cleaned && snapshot && object.metadata.uid === snapshot.uid &&
					(object.metadata.resourceVersion === snapshot.resourceVersion ||
						(inspectReleased && kind === "Pod" && pendingCleanup && release && !terminal && isReleasedPending(object))) &&
					/^[a-f0-9]{64}$/u.test(object.metadata.annotations[servicePrefix + "source-sample-binding"]), pending);
			}
			return { wanted, object };
		};
		const pod = read("Pod", true).object;
		const policy = read("NetworkPolicy").object;
		const config = read("ConfigMap").object;
		const live = [pod, policy, config].filter(Boolean);
		assert(inventory.filter(item => item.metadata.name === name).every(item => {
			const object = live.find(value => value.kind === item.kind);
			return object?.metadata.uid === item.metadata.uid && object.metadata.resourceVersion === item.metadata.resourceVersion;
		}) && new Set(live.map(item => item.metadata.annotations[servicePrefix + "source-sample-binding"])).size <= 1, pending);
		// A release-intent followed successful manifest and policy checks. Matching the protected
		// per-object resourceVersion proves the API has not changed that snapshot.
		const releasedPending = !terminal && release && (pod ? !isGated(pod) : Boolean(checkpointPod));
		if (pod) assert(releasedPending ? isReleasedPending(pod) : terminal ? pod.status?.phase === terminal.status && !pod.spec?.schedulingGates?.length &&
			pod.spec?.nodeName === terminal.nodeName && pod.status?.containerStatuses?.some((item: any) =>
				item.name === "source-sample" && item.imageID === terminal.imageID) : isGated(pod), pending);
		const probe = probes.get(name);
		assert(probe && probe.token === token && probe.family === family, pending);
		if (config) {
			const expectedProbe = { ...probe, validUntil: Date.parse(expiresAt) };
			assert(config.immutable === true && isDeepStrictEqual(JSON.parse(config.data["probe.json"]), expectedProbe), pending);
			if (placements) {
				const placement = placements.find(item => item.templateId === template);
				assert(placement, pending);
				const expected = renderPreviewSourcePlacement(placement, probe, start.operation);
				assert(isDeepStrictEqual(config.data, expected.config.data) &&
					config.metadata.annotations[servicePrefix + "source-sample-binding"] ===
						expected.config.metadata.annotations[servicePrefix + "source-sample-binding"], pending);
				if (pod) assertPod(expected.pod, pod, placement.allowedPodTopologyLabelValues ?? {});
				if (policy) assert(networkPolicySpecSha256V1(normalizeTemplatePreflightNetworkSpec(policy.spec)) ===
					networkPolicySpecSha256V1(expected.policy.spec), pending);
			}
		}
		if (policy) {
			assert(isDeepStrictEqual(policy.spec?.podSelector, { matchLabels: metadata.labels }) &&
				isDeepStrictEqual(policy.spec?.egress?.at(-1), probeHttpsRule(probe)) &&
				(!terminal || terminal.policySha256 === networkPolicySpecSha256V1(normalizeTemplatePreflightNetworkSpec(policy.spec))), pending);
			assertNoAdditionalPolicies(kube, pod ?? { metadata }, policy);
		}
		if (releasedPending) {
			assert(pendingCleanup && Date.parse(expiresAt) <= Date.now(), pending);
			const identity = pod?.metadata ?? checkpointPod;
			assert(hasIdentity(identity) && identity.uid === release.uid &&
				identity.resourceVersion !== created[2]?.resourceVersion &&
				identity.resourceVersion !== release.resourceVersion, pending);
			const { uid, resourceVersion } = identity;
			if (pod) {
				assert(config && policy && pendingCleanup.render, pending);
				const { expected, topology } = pendingCleanup.render(template, pod.spec.containers?.[0]?.image, probe, start.operation);
				assertReleasedLayout(expected.pod, pod, topology);
				assert(isDeepStrictEqual(config.data, expected.config.data) &&
					isDeepStrictEqual(config.binaryData ?? {}, expected.config.binaryData ?? {}) &&
					isDeepStrictEqual(config.metadata.annotations, expected.config.metadata.annotations) &&
					isDeepStrictEqual(policy.metadata.annotations, expected.policy.metadata.annotations) &&
					isDeepStrictEqual(config.metadata.labels, expected.config.metadata.labels) &&
					isDeepStrictEqual(policy.metadata.labels, expected.policy.metadata.labels) &&
					networkPolicySpecSha256V1(normalizeTemplatePreflightNetworkSpec(policy.spec)) ===
						networkPolicySpecSha256V1(expected.policy.spec), pending);
				saved.set("Pod", { uid, resourceVersion });
			}
			verifiedPending[name] = { uid, resourceVersion };
		} else if (live.length > 0) {
			assert(release || (config && placements), pending);
			if (release && !terminal) assert(pod, pending);
		}
		return { name, read, saved, gated: Boolean(release && pod && !terminal && !releasedPending), releasedPending };

	});

	const pendingNames = Object.keys(verifiedPending);
	assert(pendingNames.length <= 1 && (!checkpoint || isDeepStrictEqual(checkpoint.placements, verifiedPending)), pending);
	if (pendingNames.length && !checkpoint) {
		const plan = plans.find(entry => entry.releasedPending)!;
		checkCurrent();
		for (const kind of ["Pod", "NetworkPolicy", "ConfigMap"] as const) assert(plan.read(kind).object, pending);
		pendingCleanup!.save({ originalJournal, placements: verifiedPending });
	}

	for (const { name, read, saved, gated, releasedPending } of plans) {
		// Keep an unreleased Pod as the proof of non-execution until both auxiliaries
		// are gone. Retrying after either auxiliary DELETE can read the same gated Pod.
		const order: PlacementKind[] = gated ? ["ConfigMap", "NetworkPolicy", "Pod"] : ["Pod", "NetworkPolicy", "ConfigMap"];
		for (const kind of order) {
			checkCurrent();
			if (gated) {
				const pod = read("Pod").object;
				assert(pod && isGated(pod), pending);
			}
			if (releasedPending && kind !== "Pod") assert(!read("Pod").object, pending);
			const { wanted, object } = read(kind);
			if (object) removeOwned(kube, wanted, saved.get(kind)!);
		}
		assert(order.every(kind => !read(kind).object), pending);
		journal({ phase: "placement-cleaned-without-replay", name, originalRun: operation.run, originalAttempt: operation.attempt });
	}
	return relevant;
}
