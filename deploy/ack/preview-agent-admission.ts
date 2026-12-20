import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { previewNamespace, type PreviewSlot } from "./preview-slot.ts";

export const agentAdmissionSlots = ["p2", "p3"] as const;
type AgentAdmissionSlot = (typeof agentAdmissionSlots)[number];

export function isAgentAdmissionSlot(slot: unknown): slot is AgentAdmissionSlot {
	return agentAdmissionSlots.some(allowed => slot === allowed);
}

// Do not let the Chart's ECI default stand in for p3's explicit private declaration.
// Helm applies the three approved overlays after this file, in their original order.
export function agentAdmissionDefaults(slot: PreviewSlot, projection: string) {
	if (slot !== "p3") return [];
	const file = join(projection, "agent-defaults.json");
	writeFileSync(file, JSON.stringify({ agentWorkloadScheduling: { compute: null } }), { flag: "wx", mode: 0o600 });
	return ["-f", file];
}

export const agentAdmissionKinds = ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"] as const;
export const agentAdmissionResources = ["validatingadmissionpolicies", "validatingadmissionpolicybindings"] as const;
const key = "agent-infra.agora.io/";
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

type Target = { slot: PreviewSlot; namespaceUid: string; installationId: string };
type Metadata = {
	uid?: string;
	annotations?: Record<string, string>;
	labels?: Record<string, string>;
	ownerReferences?: unknown[];
	finalizers?: unknown[];
};

export function agentAdmissionInstallationSha256(target: Target, objects: ReadonlyMap<string, Metadata>, invalid: string) {
	const identities = agentAdmissionKinds.map(kind => {
		const metadata = objects.get(kind);
		const plan = metadata?.annotations?.[key + "agent-eci-plan"];
		assert(metadata?.uid && uid.test(metadata.uid) && plan, invalid);
		return [metadata.uid, plan];
	});
	return createHash("sha256").update(JSON.stringify({ target, identities })).digest("hex");
}

export function agentAdmissionTarget(slot: AgentAdmissionSlot, kube: (args: string[]) => string, invalid: string): Target {
	const namespace = previewNamespace(slot);
	const raw = kube(["get", "namespace", namespace, "-o", "json"]);
	const object = raw && JSON.parse(raw);
	const meta = object?.metadata;
	const installationId = meta?.labels?.[key + "bootstrap-id"];
	assert(object?.apiVersion === "v1" && object.kind === "Namespace" && meta?.name === namespace &&
		!meta.deletionTimestamp && uid.test(meta.uid ?? "") && uid.test(installationId ?? "") &&
		meta.labels[key + "environment"] === slot &&
		["initializing", "ready"].includes(meta.labels[key + "preview-status"]), invalid);
	return { slot, namespaceUid: meta.uid, installationId };
}

export function ownsAgentAdmission(metadata: Metadata, target: Target) {
	const annotations = metadata.annotations;
	return metadata.labels?.["app.kubernetes.io/managed-by"] === "agent-infra-preview-installer" &&
		!metadata.ownerReferences?.length && !metadata.finalizers?.length &&
		annotations && Object.keys(annotations).length === 4 &&
		isAgentAdmissionSlot(target.slot) && annotations[key + target.slot + "-platform"] === target.slot &&
		annotations[key + "namespace-uid"] === target.namespaceUid &&
		annotations[key + "bootstrap-id"] === target.installationId &&
		/^[a-f0-9]{64}$/u.test(annotations[key + "agent-eci-plan"] ?? "");
}
