import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
}; spec?: Record<string, unknown>; data?: Record<string, string>; immutable?: boolean };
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
	const name = "preview-source-" + sha({
		namespaceUid: operation.namespaceUid, installationId: operation.installationId,
		run: operation.run, attempt: operation.attempt, template: placement.templateId, family: probe.family,
	}).slice(0, 32);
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
				{ to: [{ ipBlock: { cidr: probe.address + (probe.family === 4 ? "/32" : "/128") } }],
					ports: [{ port: 443, protocol: "TCP" }] },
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
		items.every(item => item.metadata?.uid === current.metadata.uid ||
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
	try {
		kube(["patch", "pod", name, "-n", namespace, "--type=json", "--patch-file=/dev/stdin", "-o", "name"], JSON.stringify(update));
	} catch {
		const readback = readObject(kube, pod);
		assert(readback?.metadata.uid === created.get(pod) && !readback.spec?.schedulingGates?.length, pending);
	}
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

export function recoverPreviewSourcePlacement({
	resources, placements, operation, kube, checkCurrent, journal, readOriginal,
}: {
	resources: readonly any[]; placements: readonly Placement[]; operation: Omit<Operation, "expiresAt">;
	kube: Kube; checkCurrent: () => void; journal: (entry: object) => void;
	readOriginal: (attempt: string) => readonly any[];
}) {
	assert(resources.length > 0 && resources.length <= 12, pending);
	const groups = new Map<string, any[]>();
	for (const item of resources) {
		const name = item?.metadata?.name;
		assert(typeof name === "string" && /^preview-source-[0-9a-f]{32}$/u.test(name), pending);
		const group = groups.get(name) ?? [];
		assert(!group.some(other => other.kind === item.kind), pending);
		group.push(item);
		groups.set(name, group);
	}
	for (const [name, group] of groups) {
		const config = group.find(item => item.kind === "ConfigMap");
		const livePod = group.find(item => item.kind === "Pod");
		const annotations = config?.metadata?.annotations;
		const prior = annotations?.[servicePrefix + "source-sample-attempt"];
		const expiresAt = annotations?.[servicePrefix + "source-sample-expires-at"];
		assert(config?.immutable === true && /^[1-9]\d{0,8}$/u.test(prior ?? "") &&
			Number(prior) < Number(operation.attempt) && Number.isFinite(Date.parse(expiresAt)), pending);
		const entries = readOriginal(prior).filter(entry => entry.name === name);
		const starts = entries.filter(entry => entry.phase === "placement-starting");
		const terminal = entries.find(entry => entry.phase === "placement-terminal" && ["Succeeded", "Failed"].includes(entry.status));
		const deletion = entries.find(entry => entry.phase === "placement-delete-intent");
		const released = entries.some(entry => entry.phase === "placement-release-intent");
		const gated = livePod && (livePod.status?.phase ?? "Pending") === "Pending" && !livePod.spec?.nodeName &&
			!livePod.status?.containerStatuses?.length && isDeepStrictEqual(livePod.spec?.schedulingGates, [{ name: gate }]);
		const terminalPod = terminal && (!livePod || livePod.metadata.uid === terminal.podUid && livePod.status?.phase === terminal.status);
		assert(starts.length === 1 && starts[0].operation?.run === operation.run && starts[0].operation?.attempt === prior &&
			starts[0].operation?.expiresAt === expiresAt &&
			starts[0].operation?.namespaceUid === operation.namespaceUid && starts[0].operation?.installationId === operation.installationId &&
			(terminalPod && deletion || !released && (!livePod || gated)), pending);
		const { validUntil, ...probe } = JSON.parse(config.data["probe.json"]);
		assert(validUntil === Date.parse(expiresAt), pending);
		const candidates = placements.map(placement =>
			renderPreviewSourcePlacement(placement, probe, { ...operation, expiresAt, attempt: prior }));
		const rendered = candidates.find(item => item.config.metadata.name === name);
		assert(rendered && starts[0].token === probe.token && starts[0].family === probe.family &&
			isDeepStrictEqual(rendered.config.data, config.data), pending);
		const allowed = [rendered.pod, rendered.policy, rendered.config];
		for (const item of group) {
			const expected = allowed.find(wanted => wanted.kind === item.kind);
			const saved = (deletion?.objects ?? entries.filter(entry => entry.phase === "placement-object"))
				.filter((entry: any) => entry.kind === item.kind);
			const current = expected && readObject(kube, expected);
			assert(expected && saved.length === 1 && current?.metadata.uid === saved[0].uid &&
				current.metadata.uid === item.metadata.uid && current.metadata.resourceVersion === item.metadata.resourceVersion, pending);
			if (item.kind === "Pod") assertPod(expected, current, placements.find(value => value.templateId === starts[0].template)?.allowedPodTopologyLabelValues ?? {});
			if (item.kind === "NetworkPolicy") assert(networkPolicySpecSha256V1(normalizeTemplatePreflightNetworkSpec(current.spec)) ===
				networkPolicySpecSha256V1(normalizeTemplatePreflightNetworkSpec(expected.spec)), pending);
		}
		checkCurrent();
		for (const expected of allowed) {
			const item = group.find(object => object.kind === expected.kind);
			if (!item) continue;
			checkCurrent();
			const { uid, resourceVersion } = item.metadata;
			removeOwned(kube, expected, { uid, resourceVersion });
		}
		journal({ phase: "placement-cleaned-without-replay", name, originalAttempt: prior });
	}
}
