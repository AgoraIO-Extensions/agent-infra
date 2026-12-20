import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runPreviewCertificate } from "./preview-certificate.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { fencePreviewNamespace } from "./preview-namespace-fence.ts";
import type { PreviewRecoveryAdmission } from "./preview-recovery.ts";
import type { PreviewReplacement } from "./preview-replacement.ts";
import { verifyPreviewPlatformAccess } from "./preview-platform-access.ts";
import { matchesInstalledPreviewSlot, previewSlot } from "./preview-slot.ts";
import { hostedWriter, previewDeploymentPrincipal, updateSlot } from "./preview-slot-writer.ts";
import { previewSource } from "./preview-status.ts";

type Client = (args: string[], input?: string) => string;
type Writer = ReturnType<typeof hostedWriter>;
type Installation = { schemaVersion: 1; environment: string; namespace: string; installationId: string; namespaceUid?: string };
type Metadata = {
	name: string;
	uid: string;
	resourceVersion: string;
	deletionTimestamp?: string;
	finalizers?: string[];
	annotations?: Record<string, string>;
	labels?: Record<string, string>;
};
const key = "agent-infra.agora.io/";
const invalid = "PREVIEW_BOOTSTRAP_TARGET_INVALID";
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
		(mode === "deploy" ? binding.roleRef.kind === "ClusterRole" && binding.roleRef.name === `agent-infra-preview-${selected}-deployer` &&
			binding.metadata.name === binding.roleRef.name &&
			isDeepStrictEqual(binding.subjects, [{ apiGroup: "rbac.authorization.k8s.io", kind: "User", name: previewDeploymentPrincipal }])
			: binding.roleRef.kind === "Role" && objects.some(object => object.kind === "Role" && object.metadata.name === binding.roleRef.name)),
		invalid);
	return text;
}

export function validatePreviewDeployRoleBinding(slot: PreviewInstallationSlot, kube: Client) {
	const selected = previewSlot(slot.id);
	const { namespace } = loadPreviewLane(slot);
	return readAccessFile(join(slot.laneRoot, "environments", selected, "deploy-access.yaml"), namespace, selected, "deploy", kube);
}

export function validatePreviewRoleBindings(slot: PreviewInstallationSlot, kube: Client) {
	const selected = previewSlot(slot.id);
	const { namespace } = loadPreviewLane(slot);
	const root = join(slot.laneRoot, "environments", selected);
	return {
		deployAccess: validatePreviewDeployRoleBinding(slot, kube),
		statusAccess: readAccessFile(join(root, "status-access.yaml"), namespace, selected, "status", kube),
	};
}

function verifyClusterObjects(namespace: string, release: string, kube: Client, externalAgentAdmission: boolean) {
	const maintenance = "maintenance-" + createHash("sha256").update(namespace + "/" + release).digest("hex").slice(0, 24);
	for (const kind of ["mutatingadmissionpolicy", "mutatingadmissionpolicybinding", "validatingadmissionpolicy", "validatingadmissionpolicybinding"]) {
		const names = kind.startsWith("mutating") ? [namespace + "-session-image-cache"]
			: [namespace + "-session-image-cache", ...(externalAgentAdmission ? [] : [namespace + "-agent-workload-eci"]), maintenance];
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

function installation(slot: PreviewInstallationSlot, selected: string, namespace: string) {
	const file = join(slot.laneRoot, ".secrets", selected, "material", "installation.json");
	const value: Installation = JSON.parse(readFileSync(file, "utf8"));
	assert(value.schemaVersion === 1 && value.namespace === namespace && value.environment === selected &&
		uuid.test(value.installationId) && (value.namespaceUid === undefined || uuid.test(value.namespaceUid)), invalid);
	return { file, value };
}

function readNamespaceMetadata(raw: string, installed: Installation): Metadata | undefined {
	if (!raw) return;
	const { metadata } = JSON.parse(raw) as { metadata: Metadata };
	assert(metadata?.name === installed.namespace && uuid.test(metadata.uid) && !metadata.deletionTimestamp &&
		metadata.labels?.[key + "environment"] === installed.environment && metadata.labels[key + "bootstrap-id"] === installed.installationId &&
		[undefined, "initializing", "ready"].includes(metadata.labels[key + "preview-status"]), invalid);
	return metadata;
}

function createNamespace(installed: Installation, writer: Writer, branchHash: string, kube: Client, preparedSource?: string, replacement?: PreviewReplacement) {
	const { namespace, environment: selected, installationId, namespaceUid } = installed;
	const attempt = writer.runId + "/" + writer.attempt;
	return readNamespaceMetadata(kube(["create", "-f", "-", "-o", "json"], JSON.stringify({
		apiVersion: "v1", kind: "Namespace",
		metadata: {
			name: namespace,
			annotations: {
				[key + selected + "-created-attempt"]: attempt,
				[key + selected + "-previous-uid"]: replacement?.oldUid ?? namespaceUid ?? "",
				[key + selected + "-created-branch-sha256"]: branchHash,
				...(preparedSource ? { [key + selected + "-prepared-source"]: preparedSource }
					: { [key + selected + "-bootstrap-attempt"]: attempt }),
			},
			finalizers: [key + selected + "-bootstrap"],
			labels: {
				[key + "environment"]: selected, [key + "bootstrap-id"]: installationId, [key + "preview-status"]: "initializing",
				"pod-security.kubernetes.io/enforce": "baseline", "pod-security.kubernetes.io/enforce-version": "v1.36",
			},
		},
	})), installed);
}

export function preparePreviewNamespace(slot: PreviewInstallationSlot, env: NodeJS.ProcessEnv, kube: Client) {
	const writer = hostedWriter(env);
	const selected = previewSlot(slot.id);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
	assert(inputs?.command === "prepare-namespace" && previewSlot(inputs.slot) === selected &&
		[undefined, false, "false"].includes(inputs.replace) && !inputs.confirm_slot, "PREVIEW_NAMESPACE_PREPARE_INVALID");
	return prepareNamespace(slot, kube, writer, previewSource(inputs.branch, inputs.source_sha));
}

export function prepareReplacementNamespace(slot: PreviewInstallationSlot, env: NodeJS.ProcessEnv, kube: Client, replacement: PreviewReplacement, branch: string) {
	const writer = hostedWriter(env);
	const { namespace, release } = loadPreviewLane(slot);
	assert(replacement.namespace === namespace && replacement.runId === writer.runId && Number(replacement.attempt) <= Number(writer.attempt) &&
		updateSlot("destroy-receipt", namespace, release, { ...env, AGENT_INFRA_PREVIEW_NAMESPACE_UID: replacement.oldUid }) === "yes", "PREVIEW_BOOTSTRAP_PREDECESSOR_UNVERIFIED");
	return prepareNamespace(slot, kube, writer, { branch, sourceSha: replacement.sourceSha }, replacement);
}

function prepareNamespace(slot: PreviewInstallationSlot, kube: Client, writer: Writer,
	{ branch, sourceSha }: ReturnType<typeof previewSource>, replacement?: PreviewReplacement) {
	const selected = previewSlot(slot.id);
	const { namespace, cluster } = loadPreviewLane(slot);
	const { value: installed } = installation(slot, selected, namespace);
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === cluster.kubeSystemUid, invalid);
	const branchHash = createHash("sha256").update(branch).digest("hex");
	assert(!replacement || (replacement.slot === selected && replacement.installationId === installed.installationId &&
		!installed.namespaceUid && replacement.branchSha256 === branchHash), "PREVIEW_REPLACE_TARGET_CHANGED");
	const read = () => readNamespaceMetadata(kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]), installed);
	let live = read();
	if (!live) {
		assert(!installed.namespaceUid && !replacement?.newUid, "PREVIEW_NAMESPACE_PREPARE_INVALID");
		live = createNamespace(installed, writer, branchHash, kube, sourceSha, replacement);
	}
	const current = read();
	assert(live && current && live.uid === current.uid && current.resourceVersion &&
		(!installed.namespaceUid || current.uid === installed.namespaceUid) &&
		current.labels?.[key + "preview-status"] === "initializing" &&
		current.finalizers?.includes(key + selected + "-bootstrap") &&
		!current.annotations?.[key + selected + "-bootstrap-attempt"] &&
		!current.annotations?.[key + selected + "-destroy-uid"] &&
		current.annotations?.[key + selected + "-created-branch-sha256"] === branchHash &&
		current.annotations[key + selected + "-prepared-source"] === sourceSha &&
		current.annotations[key + selected + "-previous-uid"] === (replacement?.oldUid ?? "") &&
		(!replacement || (current.uid !== replacement.oldUid && (!replacement.newUid || current.uid === replacement.newUid) && current.annotations[key + selected + "-created-attempt"]?.startsWith(writer.runId + "/"))), "PREVIEW_NAMESPACE_PREPARE_INVALID");
	return { slot: selected, state: replacement ? "replacement-prepared" as const : "namespace-prepared" as const, namespace, namespaceUid: current.uid, sourceSha };
}

export async function bootstrapPreviewInstallation(slot: PreviewInstallationSlot, work: string, env: NodeJS.ProcessEnv, kube: Client,
	recheckRecovery?: () => PreviewRecoveryAdmission, beforeFirstWrite?: () => void) {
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
	const { file: installFile, value: installed } = installation(slot, selected, namespace);
	const { deployAccess, statusAccess } = validatePreviewRoleBindings(slot, kube);
	runPreviewCertificate(["check", selected, namespace, certificate], env);
	assert(env.AGENT_INFRA_CHART_DIR, invalid);
	const read = () => readNamespaceMetadata(kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]), installed);
	const preparedUid = selected === "p3" ? read()?.uid : undefined;
	const externalAgentAdmission = await verifyPreviewPlatformAccess({
		id: selected, namespace, laneRoot: slot.laneRoot, namespaceUid: preparedUid,
	}, env.AGENT_INFRA_CHART_DIR, work, env, kube);
	verifyClusterObjects(namespace, release, kube, externalAgentAdmission);

	let writeChecked = false;
	const fencedClient: Client = (args, input) => {
		if (!writeChecked && ["patch", "create", "apply"].includes(args[0] ?? "")) {
			beforeFirstWrite?.();
			writeChecked = true;
		}
		return kube(args, input);
	};
	let metadata = read();
	if (selected === "p3" && externalAgentAdmission) assert(metadata && metadata.uid === preparedUid, invalid);
	const recovery = recheckRecovery?.();
	assert(!recovery || (metadata?.uid === recovery.namespaceUid && metadata.resourceVersion === recovery.namespaceResourceVersion), invalid);
	const previousUid = installed.namespaceUid;
	const target = (uid: string) => ({ slot: selected, namespace, uid, installationId: installed.installationId, previousUid });
	if (previousUid && previousUid !== metadata?.uid) {
		assert(updateSlot("destroy-receipt", namespace, release, { ...env, AGENT_INFRA_PREVIEW_NAMESPACE_UID: previousUid }) === "yes",
			"PREVIEW_BOOTSTRAP_PREDECESSOR_UNVERIFIED");
		if (metadata) fencePreviewNamespace("recover", target(metadata.uid), env, kube);
	}
	if (!metadata) metadata = createNamespace(installed, writer, branchHash, fencedClient);
	assert(metadata?.uid, invalid);
	const uid = metadata.uid;
	fencePreviewNamespace("hold", { ...target(uid), resourceVersion: recovery?.namespaceResourceVersion }, env, fencedClient);
	const current: Installation = JSON.parse(readFileSync(installFile, "utf8"));
	assert(current.installationId === installed.installationId && current.namespace === namespace && current.environment === selected &&
		[previousUid, uid].includes(current.namespaceUid), invalid);
	if (current.namespaceUid !== uid) writeFileSync(installFile, JSON.stringify({ ...current, namespaceUid: uid }, null, 2) + "\n", { mode: 0o600 });
	assert(read()?.uid === uid, invalid);

	for (const [mode, data] of [["deploy", deployAccess], ["status", statusAccess]]) {
		fencedClient(["apply", "--server-side", "--field-manager=agent-infra-preview-" + mode, "-f", "-", "-o", "name"], data);
	}
	const markerName = "preview-slot-status";
	let marker = kube(["get", "secret", markerName, "-n", namespace, "--ignore-not-found", "-o", "json"]);
	if (recovery) {
		const metadata = marker && JSON.parse(marker).metadata;
		assert(metadata?.uid === recovery.markerUid && metadata.resourceVersion === recovery.resourceVersion, "PREVIEW_RECOVERY_TARGET_INVALID");
	}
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
