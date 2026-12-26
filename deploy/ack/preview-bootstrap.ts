import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runPreviewCertificate } from "./preview-certificate.ts";
import { checkInitialApply, type InitialWindow } from "./preview-initial-evidence.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { fencePreviewNamespace } from "./preview-namespace-fence.ts";
import { p3Application, p3Branch, p3SequenceRequest } from "./preview-p3-sequence.ts";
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
	creationTimestamp?: string;
	deletionTimestamp?: string;
	finalizers?: string[];
	annotations?: Record<string, string>;
	labels?: Record<string, string>;
};
const key = "agent-infra.agora.io/";
const invalid = "PREVIEW_BOOTSTRAP_TARGET_INVALID";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const field = (data: Record<string, string> | undefined, name: string) => Buffer.from(data?.[name] ?? "", "base64").toString("utf8");

function isDeployBinding(binding: any, selected: string) {
	const group = "rbac.authorization.k8s.io";
	return binding?.apiVersion === group + "/v1" && binding.kind === "RoleBinding" &&
		binding.roleRef?.apiGroup === group && binding.roleRef.kind === "ClusterRole" &&
		binding.roleRef.name === `agent-infra-preview-${selected}-deployer` &&
		binding.metadata?.name === binding.roleRef.name &&
		isDeepStrictEqual(binding.subjects, [{ apiGroup: group, kind: "User", name: previewDeploymentPrincipal }]);
}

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
		(mode === "deploy" ? isDeployBinding(binding, selected)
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
	assert(live && current && live.uid === current.uid, "PREVIEW_NAMESPACE_PREPARE_INVALID");
	assertPreparedNamespace(installed, current, branchHash, sourceSha, replacement);
	return { slot: selected, state: replacement ? "replacement-prepared" as const : "namespace-prepared" as const, namespace, namespaceUid: current.uid, sourceSha };
}

function assertPreparedNamespace(installed: Installation, current: Metadata, branchHash: string, sourceSha: string,
	replacement?: PreviewReplacement) {
	const selected = installed.environment;
	assert(current.resourceVersion &&
		(!installed.namespaceUid || current.uid === installed.namespaceUid) &&
		current.labels?.[key + "preview-status"] === "initializing" &&
		current.finalizers?.includes(key + selected + "-bootstrap") &&
		!current.annotations?.[key + selected + "-bootstrap-attempt"] &&
		!current.annotations?.[key + selected + "-destroy-uid"] &&
		current.annotations?.[key + selected + "-created-branch-sha256"] === branchHash &&
		current.annotations[key + selected + "-prepared-source"] === sourceSha &&
		current.annotations[key + selected + "-previous-uid"] === (replacement?.oldUid ?? "") &&
		(!replacement || (current.uid !== replacement.oldUid && (!replacement.newUid || current.uid === replacement.newUid) && current.annotations[key + selected + "-created-attempt"]?.startsWith(replacement.runId + "/"))), "PREVIEW_NAMESPACE_PREPARE_INVALID");
}

// Apply needs this same check before its first log access review, long
// before installing the status binding.
export function checkPreparedP3Namespace(slot: PreviewInstallationSlot, namespace: string, initial: Metadata) {
	const { value: installed } = installation(slot, "p3", namespace);
	const annotations = initial?.annotations;
	assert(slot.id === "p3" && initial?.name === namespace && !initial.deletionTimestamp &&
		initial.labels?.[key + "environment"] === "p3" && initial.labels[key + "bootstrap-id"] === installed.installationId &&
		annotations?.[key + "p3-created-attempt"] === "51381248649/1" &&
		!["p3-bootstrap-attempt", "p3-destroy-uid", "preview-replace-run"].some(name => Object.hasOwn(annotations, key + name)) &&
		typeof initial.resourceVersion === "string" && Number.isFinite(Date.parse(initial.creationTimestamp ?? "")) &&
		Array.isArray(initial.finalizers), "PREVIEW_NAMESPACE_PREPARE_INVALID");
	assertPreparedNamespace(installed, initial, p3Branch, p3Application);
	return installed;
}

// Only the original protected preparation may need the normal deploy binding before
// the withdrawal readers. Neither bootstrap nor the deployer can GET that RoleBinding.
export async function prepareP3StatusAccess(slot: PreviewInstallationSlot, work: string, env: NodeJS.ProcessEnv, kube: Client,
	initial: Metadata, previousRun: number, window: InitialWindow, recheck: () => void, checkTrial?: () => void) {
	const { namespace, cluster } = loadPreviewLane(slot);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	const writer = hostedWriter(env);
	assert(p3SequenceRequest(inputs, writer.attempt) && previousRun === 51381248649 && previousRun < Number(writer.runId), invalid);
	const installed = checkPreparedP3Namespace(slot, namespace, initial);
	const beforeWrite = () => checkInitialApply(window, env.GITHUB_SHA!, cluster.kubeSystemUid, initial.uid, installed.installationId);
	// A namespace read or the binding dry run can cross the trial deadline.
	// Keep this local check off the continuation after the bootstrap hold.
	const beforeAccess = () => {
		checkTrial?.();
		beforeWrite();
	};
	const access = validatePreviewDeployRoleBinding(slot, kube);
	const assertCurrent = () => {
		recheck();
		assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === cluster.kubeSystemUid, invalid);
		const raw = kube(["get", "namespace", namespace, "-o", "json"]);
		const object = JSON.parse(raw);
		assert(object?.apiVersion === "v1" && object.kind === "Namespace" &&
			isDeepStrictEqual(readNamespaceMetadata(raw, installed), initial), invalid);
		beforeAccess();
	};
	const apiVersion = "authorization.k8s.io/v1";
	const kind = "SelfSubjectAccessReview";
	const resourceAttributes = { namespace, verb: "get", resource: "secrets", name: "preview-slot-status" };
	beforeAccess();
	const response = JSON.parse(kube(["create", "--raw", "/apis/" + apiVersion + "/selfsubjectaccessreviews", "-f", "-"],
		JSON.stringify({ apiVersion, kind, spec: { resourceAttributes } })));
	assert(response?.apiVersion === apiVersion && response.kind === kind &&
		isDeepStrictEqual(response.spec?.resourceAttributes, resourceAttributes) &&
		typeof response.status?.allowed === "boolean" && [undefined, false].includes(response.status.denied) &&
		[undefined, ""].includes(response.status.evaluationError), "PREVIEW_BOOTSTRAP_ACCESS_INVALID");
	assertCurrent();
	if (!response.status.allowed) {
		assert(env.AGENT_INFRA_CHART_DIR, invalid);
		await verifyPreviewPlatformAccess({ id: "p3", namespace, laneRoot: slot.laneRoot, namespaceUid: initial.uid },
			env.AGENT_INFRA_CHART_DIR, work, env, kube);
		// A previously committed binding can still be waiting for authorization
		// to propagate. Do not repeat it on a negative access review alone.
		const apply = (dryRun: boolean) => {
			beforeAccess();
			const object = JSON.parse(kube(["apply", "--server-side", "--field-manager=agent-infra-preview-deploy",
				...(dryRun ? ["--dry-run=server"] : []), "-f", "-", "-o", "json"], access));
			assert(isDeployBinding(object, "p3") && object.metadata.namespace === namespace &&
				uuid.test(object.metadata.uid) && !object.metadata.deletionTimestamp &&
				(dryRun ? !Object.hasOwn(object.metadata, "resourceVersion")
					: typeof object.metadata.resourceVersion === "string" && object.metadata.resourceVersion),
				"PREVIEW_BOOTSTRAP_ACCESS_INVALID");
		};
		apply(true);
		assertCurrent();
		apply(false);
		assertCurrent();
	}

	return { initial, assertCurrent, beforeWrite, access, ...initialMarkerChecks(namespace, initial.uid, kube) };
}

function initialMarkerChecks(namespace: string, uid: string, kube: Client) {
	// Both readers must observe the same marker. Before the first hold the only
	// compatible record is bootstrap's own fresh marker for this namespace.
	let observed: string | undefined;
	const read = (args: string[]) => {
		const raw = kube(args);
		if (args[0] === "get" && args[1] === "secret" && args[2] === "preview-slot-status") {
			assert(typeof raw === "string" && (observed === undefined || observed === raw), "PREVIEW_SLOT_HISTORY_CHANGED");
			assert(!raw || JSON.parse(raw)?.metadata, "PREVIEW_SLOT_HISTORY_INVALID");
			observed = raw;
		}
		return raw;
	};
	const checkMarker = (raw: string) => {
		assert(typeof raw === "string" && observed === raw, "PREVIEW_SLOT_HISTORY_CHANGED");
	};
	const assertInitial = () => {
		assert(observed !== undefined, "PREVIEW_SLOT_HISTORY_INVALID");
		if (observed) {
			const object = JSON.parse(observed);
			const meta = object?.metadata;
			const expected = { state: "initializing", freshDestroy: "true", inventoryComplete: "true", slot: "p3", namespaceUid: uid };
			assert(object?.apiVersion === "v1" && object.kind === "Secret" && object.type === "Opaque" &&
				meta?.name === "preview-slot-status" && meta.namespace === namespace && uuid.test(meta.uid) &&
				typeof meta.resourceVersion === "string" && meta.resourceVersion && !meta.deletionTimestamp &&
				isDeepStrictEqual(meta.ownerReferences, [{ apiVersion: "v1", kind: "Namespace", name: namespace, uid }]) &&
				isDeepStrictEqual(object.data, Object.fromEntries(Object.entries(expected).map(([name, value]) =>
					[name, Buffer.from(value).toString("base64")]))), "PREVIEW_SLOT_HISTORY_INVALID");
		}
	};
	return { read, checkMarker, assertInitial };
}

export type PreparedP3Access = Awaited<ReturnType<typeof prepareP3StatusAccess>>;

export async function bootstrapPreviewInstallation(slot: PreviewInstallationSlot, work: string, env: NodeJS.ProcessEnv, kube: Client,
	recheckRecovery?: () => PreviewRecoveryAdmission, beforeFirstWrite?: () => void, prepared?: PreparedP3Access) {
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
		if (["patch", "create", "apply"].includes(args[0] ?? "")) {
			if (!writeChecked) beforeFirstWrite?.();
			writeChecked = true;
			// Keep this after all reads, including the fence's internal GET.
			// Reads and finalization of requests already sent use the normal client.
			prepared?.beforeWrite();
		}
		return kube(args, input);
	};
	let metadata = read();
	if (selected === "p3" && externalAgentAdmission) assert(metadata && metadata.uid === preparedUid, invalid);
	if (prepared) {
		assert(selected === "p3" && isDeepStrictEqual(metadata, prepared.initial) && deployAccess === prepared.access, invalid);
		prepared.checkMarker(kube(["get", "secret", "preview-slot-status", "-n", namespace, "--ignore-not-found", "-o", "json"]));
		prepared.assertCurrent();
	}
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
		if (prepared && mode === "deploy") continue;
		fencedClient(["apply", "--server-side", "--field-manager=agent-infra-preview-" + mode, "-f", "-", "-o", "name"], data);
	}
	const markerName = "preview-slot-status";
	let marker = kube(["get", "secret", markerName, "-n", namespace, "--ignore-not-found", "-o", "json"]);
	prepared?.checkMarker(marker);
	if (recovery) {
		const metadata = marker && JSON.parse(marker).metadata;
		assert(metadata?.uid === recovery.markerUid && metadata.resourceVersion === recovery.resourceVersion, "PREVIEW_RECOVERY_TARGET_INVALID");
	}
	let fresh: string | undefined;
	if (!marker) {
		const live = read();
		assert(live?.uid === uid, invalid);
		fresh = String(live.labels?.[key + "preview-status"] === "initializing");
		marker = fencedClient(["create", "-f", "-", "-o", "json"], JSON.stringify({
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
	prepared?.beforeWrite();
	runPreviewCertificate(["restore", selected, namespace, certificate], env, prepared?.beforeWrite);
	fencePreviewNamespace("ready", target(uid), env, fencedClient);
	return uid;
}
