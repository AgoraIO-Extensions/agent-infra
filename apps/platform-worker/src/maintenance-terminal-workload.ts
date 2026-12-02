import { setTimeout as delay } from "node:timers/promises";
import {
	acsPodMetadataV1,
	labelsSatisfySelectorV1,
	type MaintenanceAcsNetworkEvidenceV1,
	maintenanceNetworkPolicySpecV1,
	matchesComputePodMetadataV1,
	observedComputeInstanceIdV1,
	verifiedMaintenanceAcsSampleV1,
} from "@agent-infra/platform-core";
import type {
	KubernetesObject,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Pod,
} from "@kubernetes/client-node";
import {
	type AgentWorkloadPlacementV1,
	acceptsAdoptedAgentWorkloadPlacementV1,
	agentWorkloadPlacementAnnotationV1,
	agentWorkloadPlacementRecordV1,
	agentWorkloadPodPlacementV1,
} from "./agent-workload-placement.js";
import {
	type WorkerKubernetesClientV1,
	WorkloadKubernetesError,
	type WorkloadResourceKind,
} from "./kubernetes-client.js";
import { workloadImagePullSpecV1 } from "./kubernetes-runtime-comparison.js";

const component = "agent-maintenance";
const agentLabel = "agent-infra.agora.io/agent";
const directoryLabel = "agent-infra.agora.io/maintenance-directory";
export interface MaintenanceWorkloadOptions {
	directoryId: string;
	namespace: string;
	image: string;
	storageClass: string;
	placement?: AgentWorkloadPlacementV1;
	maintenanceAcsNetworkEvidence?:
		| MaintenanceAcsNetworkEvidenceV1
		| MaintenanceAcsNetworkEvidenceV1[];
	idleMs?: number | null;
	imagePullSecretName?: string;
	release?: string;
}
export function maintenanceWorkload(options: MaintenanceWorkloadOptions) {
	if (
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
			options.directoryId,
		) ||
		!/^[a-z0-9.:-]+(?:\/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$/.test(
			options.image,
		) ||
		!/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$|^[a-z0-9]$/.test(
			options.storageClass,
		) ||
		(options.idleMs != null &&
			(!Number.isSafeInteger(options.idleMs) || options.idleMs < 1))
	)
		throw new Error("Invalid maintenance deployment");
	const name = `maint-${options.directoryId}`;
	const labels = {
		"app.kubernetes.io/instance": options.release ?? "agent-infra",
		"app.kubernetes.io/component": component,
		...(options.placement ? { [agentLabel]: options.directoryId } : {}),
		[directoryLabel]: options.directoryId,
	};
	const metadata = { namespace: options.namespace, name, labels };
	const claim: V1PersistentVolumeClaim = {
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata,
		spec: {
			accessModes: ["ReadWriteMany"],
			storageClassName: options.storageClass,
			resources: { requests: { storage: "1Gi" } },
		},
	};
	const policy: V1NetworkPolicy = {
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata,
		spec: maintenanceNetworkPolicySpecV1(labels),
	};
	const compute = acsPodMetadataV1(options.placement?.compute);
	const pod: V1Pod = {
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			...metadata,
			labels: { ...labels, ...compute.labels },
			annotations: {
				...agentWorkloadPlacementRecordV1(options.placement),
				...compute.annotations,
			},
		},
		spec: {
			automountServiceAccountToken: false,
			enableServiceLinks: false,
			restartPolicy: "Never",
			...(options.placement ? { os: { name: "linux" } } : {}),
			...agentWorkloadPodPlacementV1(options.placement),
			...workloadImagePullSpecV1(options.imagePullSecretName),
			securityContext: {
				runAsNonRoot: true,
				runAsUser: 1000,
				runAsGroup: 1000,
				seccompProfile: { type: "RuntimeDefault" },
			},
			containers: [
				{
					name: "maintenance",
					image: options.image,
					command: ["node", "/app/dist/maintenance-idle.mjs"],
					args: [
						String(options.idleMs === null ? 0 : (options.idleMs ?? 1_800_000)),
					],
					workingDir: "/deployment",
					env: [
						{ name: "HOME", value: "/deployment" },
						{ name: "TERM", value: "xterm-256color" },
					],
					securityContext: {
						allowPrivilegeEscalation: false,
						readOnlyRootFilesystem: true,
						capabilities: { drop: ["ALL"] },
					},
					resources: {
						requests: { cpu: "250m", memory: "256Mi" },
						limits: { cpu: "1", memory: "512Mi" },
					},
					volumeMounts: [
						{ name: "deployment", mountPath: "/deployment" },
						{ name: "tmp", mountPath: "/tmp" },
					],
				},
			],
			volumes: [
				{ name: "deployment", persistentVolumeClaim: { claimName: name } },
				{ name: "tmp", emptyDir: {} },
			],
		},
	};
	return { pod, policy, claim };
}

export function assertMaintenanceResourceOwnership(
	value: KubernetesObject,
	expected: KubernetesObject,
) {
	if (
		!value.metadata?.uid ||
		value.metadata.namespace !== expected.metadata?.namespace ||
		value.metadata.name !== expected.metadata?.name ||
		value.metadata.labels?.[directoryLabel] !==
			expected.metadata?.labels?.[directoryLabel] ||
		value.metadata.labels?.["app.kubernetes.io/instance"] !==
			expected.metadata?.labels?.["app.kubernetes.io/instance"] ||
		value.metadata.labels?.["app.kubernetes.io/component"] !==
			expected.metadata?.labels?.["app.kubernetes.io/component"] ||
		value.metadata.ownerReferences?.length
	)
		throw new Error("Maintenance resource ownership mismatch");
}

export async function ensureMaintenanceResource<T extends KubernetesObject>(
	client: WorkerKubernetesClientV1,
	object: T,
	verifyCreated?: (resource: T) => Promise<void>,
): Promise<T> {
	const name = object.metadata?.name;
	if (!name) throw new Error("Missing maintenance resource name");
	const read = () => client.read<T>(object.kind as WorkloadResourceKind, name);
	let current = await read();
	let created = false;
	if (!current) {
		try {
			current = await client.create(object);
			created = true;
		} catch (error) {
			if (
				!(error instanceof WorkloadKubernetesError && error.code === "conflict")
			)
				throw error;
			current = await read();
		}
	}
	if (!current) throw new Error("Maintenance resource unavailable");
	assertMaintenanceResourceOwnership(current, object);
	if (created) await verifyCreated?.(current);
	return current;
}

// Reject admission sidecars, credentials or alternate volumes before attaching a terminal.
function verifyPod(pod: V1Pod, expected: V1Pod, purpose: "keep" | "retire") {
	const spec = pod.spec;
	const wanted = expected.spec;
	if (!wanted) throw new Error("Missing maintenance Pod specification");
	const c = spec?.containers[0];
	const w = wanted.containers[0];
	if (!w) throw new Error("Missing maintenance container");
	if (
		!spec ||
		!c ||
		spec.automountServiceAccountToken !== false ||
		spec.enableServiceLinks !== false ||
		spec.hostPID ||
		spec.hostIPC ||
		spec.hostNetwork ||
		spec.shareProcessNamespace ||
		spec.initContainers?.length ||
		spec.ephemeralContainers?.length ||
		spec.containers.length !== 1 ||
		spec.volumes?.length !== 2 ||
		c.volumeMounts?.length !== 2 ||
		!spec.volumes.some(
			(v) =>
				v.name === "deployment" &&
				v.persistentVolumeClaim?.claimName === expected.metadata?.name &&
				!v.persistentVolumeClaim?.readOnly,
		) ||
		!spec.volumes.some((v) => v.name === "tmp" && v.emptyDir != null) ||
		!w.volumeMounts?.every((m) =>
			c.volumeMounts?.some(
				(a) =>
					a.name === m.name &&
					a.mountPath === m.mountPath &&
					!a.subPath &&
					!a.subPathExpr &&
					!a.readOnly &&
					(!a.mountPropagation || a.mountPropagation === "None"),
			),
		) ||
		spec.securityContext?.runAsUser !== 1000 ||
		spec.securityContext.runAsNonRoot !== true ||
		spec.securityContext.runAsGroup !== 1000 ||
		spec.securityContext.seccompProfile?.type !== "RuntimeDefault" ||
		(purpose === "keep" &&
			(c.image !== w.image ||
				JSON.stringify(c.args) !== JSON.stringify(w.args))) ||
		c.name !== w.name ||
		c.workingDir !== w.workingDir ||
		JSON.stringify(c.command) !== JSON.stringify(w.command) ||
		c.lifecycle ||
		c.volumeDevices?.length ||
		c.envFrom?.length ||
		c.env?.length !== 2 ||
		!w.env?.every((e) =>
			c.env?.some(
				(a) => e.name === a.name && e.value === a.value && !a.valueFrom,
			),
		) ||
		c.securityContext?.privileged ||
		c.securityContext?.allowPrivilegeEscalation !== false ||
		c.securityContext.readOnlyRootFilesystem !== true ||
		c.securityContext.capabilities?.add?.length ||
		!c.securityContext.capabilities?.drop?.includes("ALL") ||
		(c.securityContext.runAsUser !== undefined &&
			c.securityContext.runAsUser !== 1000) ||
		(c.securityContext.runAsGroup !== undefined &&
			c.securityContext.runAsGroup !== 1000)
	)
		throw new Error("Maintenance Pod differs from its deployment");
}

/** ACK virtual nodes can host both ECI and ACS. Verify the allocated instance. */
export function assertMaintenancePodCompute(
	pod: V1Pod,
	compute: "eci" | "acs",
) {
	if (!observedComputeInstanceIdV1(compute, pod.metadata?.annotations))
		throw new Error(
			`Maintenance Pod compute does not match admitted ${compute.toUpperCase()} placement`,
		);
}

function maintenancePolicySelector(
	network: V1NetworkPolicy,
	expected: V1NetworkPolicy,
) {
	const labels = network.spec?.podSelector?.matchLabels;
	if (
		!labels ||
		network.metadata?.deletionTimestamp ||
		network.spec?.egress?.length ||
		network.spec?.ingress?.length ||
		network.spec?.podSelector?.matchExpressions?.length ||
		JSON.stringify(Object.entries(labels).sort()) !==
			JSON.stringify(
				Object.entries(expected.spec?.podSelector?.matchLabels ?? {}).sort(),
			) ||
		!["Ingress", "Egress"].every((p) => network.spec?.policyTypes?.includes(p))
	)
		throw new Error("Maintenance network policy mismatch");
	return labels;
}

export async function provisionMaintenancePod(
	client: WorkerKubernetesClientV1,
	options: MaintenanceWorkloadOptions,
	signal: AbortSignal,
) {
	const { pod, claim, policy } = maintenanceWorkload(options);
	signal.throwIfAborted();
	const network = await ensureMaintenanceResource(client, policy);
	maintenancePolicySelector(network, policy);
	const policyName = network.metadata?.name;
	if (!policyName) throw new Error("Missing maintenance policy name");
	const disk = await ensureMaintenanceResource(client, claim);
	if (
		disk.metadata?.deletionTimestamp ||
		disk.spec?.storageClassName !== options.storageClass ||
		disk.spec.volumeMode === "Block" ||
		disk.spec.dataSource ||
		disk.spec.dataSourceRef ||
		!disk.spec.accessModes?.includes("ReadWriteMany")
	)
		throw new Error("Maintenance volume mismatch");
	for (;;) {
		signal.throwIfAborted();
		const requested =
			pod.metadata?.annotations?.[agentWorkloadPlacementAnnotationV1];
		const current = await ensureMaintenanceResource(
			client,
			pod,
			async (created) => {
				if (
					created.metadata?.annotations?.[
						agentWorkloadPlacementAnnotationV1
					] === requested &&
					created.spec?.os?.name === pod.spec?.os?.name &&
					matchesComputePodMetadataV1(
						options.placement?.compute ?? "eci",
						created.metadata,
					)
				)
					return;
				// Do not re-adopt a newly created Pod whose admitted placement changed.
				await client.delete(created);
				throw new Error("Invalid maintenance Pod placement");
			},
		);
		const owner = current.metadata?.labels?.[agentLabel];
		if (owner !== network.spec?.podSelector?.matchLabels?.[agentLabel])
			throw new Error("Maintenance network policy mismatch");
		const recorded =
			current.metadata?.annotations?.[agentWorkloadPlacementAnnotationV1];
		// Cloud Pods request Linux on creation. The Pod OS is immutable, so a later
		// read can distinguish them from the original ECI manifest after a lost reply.
		const podOs = current.spec?.os?.name;
		const record =
			recorded ??
			(owner === options.directoryId && podOs === undefined
				? current.spec?.nodeSelector?.["kubernetes.io/arch"]
				: undefined);
		const compute = record === "acs:amd64" ? "acs" : "eci";
		if (
			(podOs !== undefined && (podOs !== "linux" || recorded === undefined)) ||
			(owner !== undefined &&
				(owner !== options.directoryId || record === undefined)) ||
			(recorded !== undefined && owner === undefined) ||
			((record !== undefined || options.placement !== undefined) &&
				!acceptsAdoptedAgentWorkloadPlacementV1(
					options.placement,
					record,
					current.spec,
					true,
				)) ||
			!matchesComputePodMetadataV1(compute, current.metadata)
		)
			throw new Error("Invalid maintenance Pod placement");
		// Rolling back the placement can also restore the previous image and idle timeout.
		const retireAcs = compute === "acs" && options.placement?.compute !== "acs";
		verifyPod(current, pod, retireAcs ? "retire" : "keep");
		if (!current.metadata?.deletionTimestamp) {
			const ready =
				current.status?.phase === "Running" &&
				current.status.containerStatuses?.some(
					(c) => c.name === "maintenance" && c.ready,
				);
			if (["Succeeded", "Failed"].includes(current.status?.phase ?? "")) {
				await client.delete(current);
			} else if (ready || retireAcs) {
				const live = await client.read<V1NetworkPolicy>(
					"NetworkPolicy",
					policyName,
				);
				if (!live || live.metadata?.uid !== network.metadata?.uid)
					throw new Error("Maintenance network policy mismatch");
				assertMaintenanceResourceOwnership(live, policy);
				const labels = maintenancePolicySelector(live, policy);
				if (
					Object.entries(labels).some(
						([key, value]) => current.metadata?.labels?.[key] !== value,
					)
				)
					throw new Error("Maintenance network policy mismatch");
				if (!retireAcs) {
					if (record !== undefined)
						assertMaintenancePodCompute(current, compute);
					return current;
				}
				await client.delete(current);
			}
		}
		await delay(750, undefined, { signal });
	}
}

export async function prepareMaintenancePod(
	client: WorkerKubernetesClientV1,
	options: MaintenanceWorkloadOptions,
	signal: AbortSignal,
) {
	const pod = await provisionMaintenancePod(client, options, signal);
	const evidenceInput = options.maintenanceAcsNetworkEvidence;
	if (observedComputeInstanceIdV1("acs", pod.metadata?.annotations)) {
		if (options.placement?.compute !== "acs" || evidenceInput === undefined)
			throw new Error("ACS maintenance isolation evidence is required");
		// NetworkPolicies are additive. An overlapping allow policy invalidates
		// the default-deny result, including a preflight control left behind.
		const [serviceAccount, policies] = await Promise.all([
			client.read("ServiceAccount", "agent-infra-worker"),
			client.list<V1NetworkPolicy>("NetworkPolicy", ""),
		]);
		const proofs = Array.isArray(evidenceInput)
			? evidenceInput
			: [evidenceInput];
		const matching = proofs.filter((proof) =>
			proof.observation.pods.some(
				(p) => p.role === "maintenance" && p.node === pod.spec?.nodeName,
			),
		);
		const [evidence] = matching;
		if (!evidence || matching.length !== 1)
			throw new Error("ACS maintenance node has no unique isolation evidence");
		const sample = verifiedMaintenanceAcsSampleV1(evidence, Date.now());
		const selected = policies.filter((policy) =>
			labelsSatisfySelectorV1(
				pod.metadata?.labels ?? {},
				policy.spec?.podSelector,
			),
		);
		const own = selected.find(
			(policy) => policy.metadata?.name === pod.metadata?.name,
		);
		if (
			!own ||
			selected.some(
				(policy) =>
					!policy.spec ||
					policy.spec.ingress?.length ||
					policy.spec.egress?.length,
			)
		)
			throw new Error("ACS maintenance network policy mismatch");
		const expected = maintenanceWorkload(options).policy;
		assertMaintenanceResourceOwnership(own, expected);
		maintenancePolicySelector(own, expected);
		if (
			serviceAccount?.metadata?.uid !== evidence.workerServiceAccountUid ||
			serviceAccount.metadata.namespace !== options.namespace ||
			serviceAccount.metadata.deletionTimestamp ||
			options.namespace !== evidence.namespace ||
			(options.release ?? "agent-infra") !== evidence.release ||
			options.image !== evidence.image ||
			pod.spec?.nodeName !== sample.node ||
			pod.status?.containerStatuses?.find((c) => c.name === "maintenance")
				?.imageID !== sample.imageId
		)
			throw new Error(
				"ACS maintenance deployment differs from its isolation evidence",
			);
		return pod;
	}
	if (options.placement || pod.metadata?.labels?.[agentLabel]) {
		const compute = observedComputeInstanceIdV1(
			"acs",
			pod.metadata?.annotations,
		)
			? "acs"
			: "eci";
		assertMaintenancePodCompute(pod, compute);
	}
	return pod;
}
