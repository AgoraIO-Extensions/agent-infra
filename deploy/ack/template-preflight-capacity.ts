import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalJsonValueV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import {
	resourceQuantityEqualsV1, sessionSandboxResourceCostsV1, validateWorkloadControlResourcesV1,
	workloadResourceConfigurationHashV1, type WorkloadControlResourcesV1, type WorkloadResourceConfigurationV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";

const drift = "PREFLIGHT_TERMINAL_CAPACITY_DRIFT";
const sdkTransport = "paseo-sdk-pod";
type CapacityJob = Omit<WorkloadResourceConfigurationV1, "resourceProfileRef" | "resources"> & {
	sourceCommit: string; imageDigest: string; transport?: string; resourceProfileRef?: string; storageSize?: string;
};
type Layout = {
	storageClassName?: string; pvcUidSha256?: string; serviceAccountUidSha256?: string; networkPolicyUidSha256?: string;
	networkPolicySpecSha256?: string; networkDataplaneVerified?: false; nodeUidSha256?: string; nodeArchitecture?: string;
	observedExecutorResources?: WorkloadControlResourcesV1; observedInitResources?: WorkloadControlResourcesV1;
};
type Container = { name: string; resources: WorkloadControlResourcesV1 };
type Metadata = { name: string; uid: string; namespace?: string; labels?: Record<string, string>; deletionTimestamp?: string };
type CapacityPod = { metadata: Metadata; spec: { nodeName: string; containers: Container[] } };
type Read = (args: string[]) => string;

export function projectTemplateCapacity(job: CapacityJob, control: WorkloadControlResourcesV1,
	pod: CapacityPod, layout: Layout, computeInstance?: string) {
	const observedResources = job.transport === sdkTransport ? control : pod.spec.containers[0]!.resources;
	const configured = job.resourceProfileRef === undefined ? undefined : {
		resourceConfigurationHash: workloadResourceConfigurationHashV1({ ...job, resourceProfileRef: job.resourceProfileRef, resources: control }),
		...(job.codexSessionExecutor && { codexSessionExecutor: job.codexSessionExecutor }),
		storageSize: job.storageSize!,
		resourceCosts: sessionSandboxResourceCostsV1({ resources: observedResources, storageSize: job.storageSize!,
			...(job.codexSessionExecutor && layout.observedExecutorResources && {
				codexSessionExecutor: { ...job.codexSessionExecutor, resources: layout.observedExecutorResources },
			}) }),
		...layout,
	};
	return {
		schemaVersion: 1 as const, scope: "ack-runtime-capacity" as const, sourceCommit: job.sourceCommit, imageDigest: job.imageDigest,
		...(job.sessionRuntimePlacement && { sessionRuntimePlacement: job.sessionRuntimePlacement }),
		...(computeInstance && { computeInstanceId: computeInstance }), ...(job.transport && { transport: job.transport }),
		observedResources, ...(job.transport === sdkTransport && {
			observedContainerResources: pod.spec.containers.map(({ name, resources }) => ({ name, resources })),
		}), ...configured,
	};
}

export type TemplateCapacity = ReturnType<typeof projectTemplateCapacity>;

/** Same projection before sending and when either path observes a successful terminal. */
export function readCapacityLayoutSha256(read: Read, pod: CapacityPod) {
	const { name, namespace, labels } = pod.metadata;
	const owner = labels?.["agent-infra.validation-owner"];
	const nodeName = pod.spec.nodeName;
	assert(owner && namespace && nodeName && !pod.metadata.deletionTimestamp, drift);
	const get = <T,>(resource: string, name: string): T => JSON.parse(read(["get", resource, name, "-o", "json"]));
	const node = get<{ metadata: Metadata }>("node", nodeName);
	const pvc = get<{ metadata: Metadata; spec: { accessModes: string[]; storageClassName: string; volumeName: string;
		resources: { requests: { storage: string } } }; status: { phase: string; capacity: { storage: string } } }>("pvc", name);
	const account = get<{ metadata: Metadata; automountServiceAccountToken?: boolean; secrets?: unknown[];
		imagePullSecrets?: unknown[] }>("serviceaccount", name);
	const net = get<{ metadata: Metadata; spec: { ingress?: unknown[]; egress?: unknown[]; podSelector: object } }>("networkpolicy", name);
	assert(node.metadata?.name === nodeName && node.metadata.uid && !node.metadata.deletionTimestamp, drift);
	for (const { metadata } of [pvc, account, net])
		assert(metadata?.name === name && metadata.uid && metadata.namespace === namespace &&
			metadata.labels?.["agent-infra.validation-owner"] === owner && !metadata.deletionTimestamp, drift);
	assert(pvc.status?.phase === "Bound" && pvc.spec?.volumeName && pvc.spec.storageClassName &&
		resourceQuantityEqualsV1(pvc.status.capacity?.storage, pvc.spec.resources?.requests.storage), drift);
	assert(account.automountServiceAccountToken === false && !account.secrets?.length && net.spec?.podSelector, drift);
	const binding = {
		node: { uid: node.metadata.uid, labels: node.metadata.labels },
		pvc: { uid: pvc.metadata.uid, spec: pvc.spec, capacity: pvc.status.capacity },
		account: { uid: account.metadata.uid, automount: account.automountServiceAccountToken, imagePullSecrets: account.imagePullSecrets ?? [] },
		network: { uid: net.metadata.uid, spec: { ...net.spec, ingress: net.spec.ingress ?? [] } },
	};
	return createHash("sha256").update(JSON.stringify(canonicalJsonValueV1(binding))).digest("hex");
}

export function checkCapacityLayout(read: Read, pod: CapacityPod, originalSha256: string) {
	assert.equal(readCapacityLayoutSha256(read, pod), originalSha256, drift);
}

export function requireProtectedCapacity(capacity: TemplateCapacity) {
	const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
	assert(capacity?.schemaVersion === 1 && capacity.scope === "ack-runtime-capacity" && capacity.transport === sdkTransport &&
		capacity.storageSize && capacity.storageClassName &&
		[capacity.resourceConfigurationHash, capacity.pvcUidSha256, capacity.serviceAccountUidSha256, capacity.networkPolicyUidSha256,
			capacity.networkPolicySpecSha256].every(sha) &&
		capacity.networkDataplaneVerified === false && capacity.observedContainerResources?.length === 2 &&
		capacity.observedContainerResources[0]?.name === "runtime" && !capacity.observedExecutorResources,
	drift);
	validateWorkloadControlResourcesV1(capacity.observedResources);
	for (const { resources } of capacity.observedContainerResources) validateWorkloadControlResourcesV1(resources);
	assert.deepEqual(capacity.resourceCosts, sessionSandboxResourceCostsV1({
		resources: capacity.observedResources, storageSize: capacity.storageSize,
	}), drift);
}
