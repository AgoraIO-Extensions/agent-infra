import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPreviewCertificate } from "./preview-certificate.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { fencePreviewNamespace } from "./preview-namespace-fence.ts";
import { verifyPreviewPlatformAccess } from "./preview-platform-access.ts";
import { matchesInstalledPreviewSlot, previewSlot } from "./preview-slot.ts";
import { hostedWriter, updateSlot } from "./preview-slot-writer.ts";

type Client = (args: string[], input?: string) => string;
type Installation = { schemaVersion: 1; environment: string; namespace: string; installationId: string; namespaceUid?: string };
type Metadata = {
	name: string;
	uid: string;
	resourceVersion: string;
	deletionTimestamp?: string;
	annotations?: Record<string, string>;
	labels?: Record<string, string>;
};
const key = "agent-infra.agora.io/";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const field = (data: Record<string, string> | undefined, name: string) => Buffer.from(data?.[name] ?? "", "base64").toString("utf8");

function readAccessFile(path: string, namespace: string, selected: string, mode: "deploy" | "status", kube: Client) {
	const invalid = "PREVIEW_BOOTSTRAP_ACCESS_INVALID";
	const text = readFileSync(path, "utf8");
	const objects = text.split(/^---[ \t]*$/mu).filter(row => row.trim()).map(row =>
		JSON.parse(kube(["create", "--dry-run=client", "--validate=false", "-f", "-", "-o", "json"], row)));
	assert(objects.length === (mode === "deploy" ? 1 : 2), invalid);
	assert(objects.every(object => object.apiVersion === "rbac.authorization.k8s.io/v1" &&
		object.metadata?.namespace === namespace), invalid);
	const binding = objects.find(object => object.kind === "RoleBinding");
	assert(binding?.roleRef?.apiGroup === "rbac.authorization.k8s.io" &&
		(mode === "deploy" ? binding.roleRef.kind === "ClusterRole" && binding.roleRef.name === `agent-infra-preview-${selected}-deployer`
			: binding.roleRef.kind === "Role" && objects.some(object => object.kind === "Role" && object.metadata.name === binding.roleRef.name)),
		invalid);
	return text;
}

export function validatePreviewRoleBindings(slot: PreviewInstallationSlot, kube: Client) {
	const selected = previewSlot(slot.id);
	const { namespace } = loadPreviewLane(slot);
	const root = join(slot.laneRoot, "environments", selected);
	return {
		deployAccess: readAccessFile(join(root, "deploy-access.yaml"), namespace, selected, "deploy", kube),
		statusAccess: readAccessFile(join(root, "status-access.yaml"), namespace, selected, "status", kube),
	};
}

function verifyClusterObjects(namespace: string, release: string, kube: Client) {
	const maintenance = "maintenance-" + createHash("sha256").update(namespace + "/" + release).digest("hex").slice(0, 24);
	for (const kind of ["mutatingadmissionpolicy", "mutatingadmissionpolicybinding", "validatingadmissionpolicy", "validatingadmissionpolicybinding"]) {
		const names = kind.startsWith("mutating") ? [namespace + "-session-image-cache"]
			: [namespace + "-session-image-cache", namespace + "-agent-workload-eci", maintenance];
		for (const name of names) {
			const raw = kube(["get", kind + ".admissionregistration.k8s.io", name, "--ignore-not-found", "-o", "json"]);
			if (!raw) continue;
			const { metadata } = JSON.parse(raw) as { metadata: Metadata };
			assert(metadata?.name === name && !metadata.deletionTimestamp &&
				metadata.annotations?.["meta.helm.sh/release-namespace"] === namespace &&
				metadata.annotations["meta.helm.sh/release-name"] === release, "PREVIEW_BOOTSTRAP_FOREIGN_OBJECT");
		}
	}
}

export function bootstrapPreviewInstallation(slot: PreviewInstallationSlot, work: string, env: NodeJS.ProcessEnv, kube: Client) {
	const invalid = "PREVIEW_BOOTSTRAP_TARGET_INVALID";
	const selected = previewSlot(slot.id);
	const { namespace, release, cluster, productionHosts } = loadPreviewLane(slot);
	const writer = hostedWriter(env);
	const values = updateSlot("values", namespace, release, env);
	assert(values && typeof values !== "string", invalid);
	const branchHash = createHash("sha256").update(values.previewSlot.branch).digest("hex");
	const deployment = JSON.parse(readFileSync(env.AGENT_INFRA_RELEASE_FILE ?? "", "utf8"));
	assert(deployment.source.branchSha256 === branchHash, invalid);
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === cluster.kubeSystemUid, invalid);

	const lane = join(slot.laneRoot, "environments", selected);
	const certificate = join(lane, "certificate.json");
	const overlay = JSON.parse(readFileSync(certificate, "utf8"));
	const host = overlay.ingress?.host;
	assert(typeof host === "string" && host && overlay.publicOrigin === "https://" + host &&
		Array.isArray(productionHosts) && productionHosts.every(name => typeof name === "string") &&
		!productionHosts.includes(host), "PREVIEW_BOOTSTRAP_HOST_INVALID");
	const installFile = join(slot.laneRoot, ".secrets", selected, "material", "installation.json");
	const installed: Installation = JSON.parse(readFileSync(installFile, "utf8"));
	assert(installed.schemaVersion === 1 && installed.namespace === namespace && installed.environment === selected &&
		uuid.test(installed.installationId) && (installed.namespaceUid === undefined || uuid.test(installed.namespaceUid)), invalid);
	const { deployAccess, statusAccess } = validatePreviewRoleBindings(slot, kube);
	runPreviewCertificate(["check", selected, namespace, certificate], env);
	assert(env.AGENT_INFRA_CHART_DIR, invalid);
	verifyPreviewPlatformAccess({ id: selected, namespace, laneRoot: slot.laneRoot }, env.AGENT_INFRA_CHART_DIR, work, env, kube);
	verifyClusterObjects(namespace, release, kube);

	function namespaceMetadata(raw: string): Metadata | undefined {
		if (!raw) return;
		const { metadata } = JSON.parse(raw) as { metadata: Metadata };
		assert(metadata?.name === namespace && uuid.test(metadata.uid) && !metadata.deletionTimestamp &&
			metadata.labels?.[key + "environment"] === selected && metadata.labels[key + "bootstrap-id"] === installed.installationId &&
			[undefined, "initializing", "ready"].includes(metadata.labels[key + "preview-status"]), invalid);
		return metadata;
	}
	const read = () => namespaceMetadata(kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]));
	let metadata = read();
	const previousUid = installed.namespaceUid;
	const target = (uid: string) => ({ slot: selected, namespace, uid, installationId: installed.installationId, previousUid });
	if (previousUid && previousUid !== metadata?.uid) {
		assert(updateSlot("destroy-receipt", namespace, release, { ...env, AGENT_INFRA_PREVIEW_NAMESPACE_UID: previousUid }) === "yes",
			"PREVIEW_BOOTSTRAP_PREDECESSOR_UNVERIFIED");
		if (metadata) fencePreviewNamespace("recover", target(metadata.uid), env, kube);
	}
	if (!metadata) {
		const attempt = writer.runId + "/" + writer.attempt;
		metadata = namespaceMetadata(kube(["create", "-f", "-", "-o", "json"], JSON.stringify({
			apiVersion: "v1", kind: "Namespace",
			metadata: {
				name: namespace,
				annotations: {
					[key + selected + "-bootstrap-attempt"]: attempt,
					[key + selected + "-created-attempt"]: attempt,
					[key + selected + "-previous-uid"]: previousUid ?? "",
					[key + selected + "-created-branch-sha256"]: branchHash,
				},
				finalizers: [key + selected + "-bootstrap"],
				labels: {
					[key + "environment"]: selected, [key + "bootstrap-id"]: installed.installationId, [key + "preview-status"]: "initializing",
					"pod-security.kubernetes.io/enforce": "baseline", "pod-security.kubernetes.io/enforce-version": "v1.36",
				},
			},
		})));
	}
	assert(metadata?.uid, invalid);
	const uid = metadata.uid;
	fencePreviewNamespace("hold", target(uid), env, kube);
	const current: Installation = JSON.parse(readFileSync(installFile, "utf8"));
	assert(current.installationId === installed.installationId && current.namespace === namespace && current.environment === selected &&
		[previousUid, uid].includes(current.namespaceUid), invalid);
	if (current.namespaceUid !== uid) writeFileSync(installFile, JSON.stringify({ ...current, namespaceUid: uid }, null, 2) + "\n", { mode: 0o600 });
	assert(read()?.uid === uid, invalid);

	for (const [mode, data] of [["deploy", deployAccess], ["status", statusAccess]]) {
		kube(["apply", "--server-side", "--field-manager=agent-infra-preview-" + mode, "-f", "-", "-o", "name"], data);
	}
	const markerName = "preview-slot-status";
	let marker = kube(["get", "secret", markerName, "-n", namespace, "--ignore-not-found", "-o", "json"]);
	let fresh: string | undefined;
	if (!marker) {
		const live = read();
		assert(live?.uid === uid, invalid);
		fresh = String(live.labels?.[key + "preview-status"] === "initializing");
		marker = kube(["create", "-f", "-", "-o", "json"], JSON.stringify({
			apiVersion: "v1", kind: "Secret", type: "Opaque",
			metadata: {
				name: markerName, namespace,
				ownerReferences: [{ apiVersion: "v1", kind: "Namespace", name: namespace, uid }],
			},
			stringData: { state: "initializing", freshDestroy: fresh, inventoryComplete: fresh, slot: selected, namespaceUid: uid },
		}));
	}
	const status = JSON.parse(marker);
	const data = status.data;
	assert(status.metadata?.name === markerName && status.metadata.namespace === namespace && status.metadata.uid &&
		status.metadata.resourceVersion && !status.metadata.deletionTimestamp && !field(data, "intent") &&
		matchesInstalledPreviewSlot(field(data, "slot") || undefined, selected) &&
		((selected === "p1" && !field(data, "namespaceUid")) || field(data, "namespaceUid") === uid) &&
		["initializing", "changing", "deployed"].includes(field(data, "state")) &&
		(fresh === undefined || (field(data, "state") === "initializing" && field(data, "freshDestroy") === fresh &&
			field(data, "inventoryComplete") === fresh)), invalid);
	runPreviewCertificate(["restore", selected, namespace, certificate], env);
	fencePreviewNamespace("ready", target(uid), env, kube);
	return uid;
}
