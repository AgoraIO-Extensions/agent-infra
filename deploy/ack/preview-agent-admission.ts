import assert from "node:assert/strict";

export const p2AgentNamespace = "agent-infra-preview-p2";
export const p2AgentAdmissionName = p2AgentNamespace + "-agent-workload-eci";
export const agentAdmissionKinds = ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"] as const;
export const agentAdmissionResources = ["validatingadmissionpolicies", "validatingadmissionpolicybindings"] as const;
const key = "agent-infra.agora.io/";
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

type Target = { namespaceUid: string; installationId: string };
type Metadata = {
	annotations?: Record<string, string>;
	labels?: Record<string, string>;
	ownerReferences?: unknown[];
	finalizers?: unknown[];
};

export function p2AgentAdmissionTarget(kube: (args: string[]) => string, invalid: string): Target {
	const raw = kube(["get", "namespace", p2AgentNamespace, "-o", "json"]);
	const object = raw && JSON.parse(raw);
	const meta = object?.metadata;
	const installationId = meta?.labels?.[key + "bootstrap-id"];
	assert(object?.apiVersion === "v1" && object.kind === "Namespace" && meta?.name === p2AgentNamespace &&
		!meta.deletionTimestamp && uid.test(meta.uid ?? "") && uid.test(installationId ?? "") &&
		meta.labels[key + "environment"] === "p2" &&
		["initializing", "ready"].includes(meta.labels[key + "preview-status"]), invalid);
	return { namespaceUid: meta.uid, installationId };
}

export function p2OwnsAgentAdmission(metadata: Metadata, target: Target) {
	const annotations = metadata.annotations;
	return metadata.labels?.["app.kubernetes.io/managed-by"] === "agent-infra-preview-installer" &&
		!metadata.ownerReferences?.length && !metadata.finalizers?.length &&
		annotations && Object.keys(annotations).length === 4 &&
		annotations[key + "p2-platform"] === "p2" &&
		annotations[key + "namespace-uid"] === target.namespaceUid &&
		annotations[key + "bootstrap-id"] === target.installationId &&
		/^[a-f0-9]{64}$/u.test(annotations[key + "agent-eci-plan"] ?? "");
}
