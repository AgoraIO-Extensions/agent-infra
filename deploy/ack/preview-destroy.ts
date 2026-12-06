import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validatePreviewDeployRoleBinding } from "./preview-bootstrap.ts";
import { runPreviewCertificate } from "./preview-certificate.ts";
import { previewClusterInventory, previewClusterObject } from "./preview-cluster-objects.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { fencePreviewNamespace } from "./preview-namespace-fence.ts";
import { previewSlot } from "./preview-slot.ts";
import { completedAttempt, hostedWriter, updateSlot } from "./preview-slot-writer.ts";

type Client = (args: string[], input?: string) => string;
const phases = ["deployed", "failed", "superseded", "pending-install", "pending-upgrade", "pending-rollback", "uninstalling", "uninstalled"];

export function destroyPreviewInstallation(slot: PreviewInstallationSlot, uid: string, work: string, env: NodeJS.ProcessEnv, kube: Client) {
	const selected = previewSlot(slot.id);
	const { namespace, release, cluster, productionHosts } = loadPreviewLane(slot);
	const invalid = "PREVIEW_DESTROY_TARGET_CHANGED";
	assert(uid && env.CONFIRM_DESTROY === namespace + "/" + uid, "PREVIEW_DESTROY_CONFIRMATION_REQUIRED");
	const settings = JSON.parse(readFileSync(join(slot.laneRoot, ".secrets", selected, "material", "installation.json"), "utf8"));
	assert(settings.namespace === namespace && settings.environment === selected &&
		settings.namespaceUid === uid && settings.installationId, invalid);
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === cluster.kubeSystemUid, invalid);
	const certificate = join(slot.laneRoot, "environments", selected, "certificate.json");
	const overlay = JSON.parse(readFileSync(certificate, "utf8"));
	assert(typeof overlay.ingress?.host === "string" && overlay.publicOrigin === "https://" + overlay.ingress.host &&
		Array.isArray(productionHosts) && !productionHosts.includes(overlay.ingress.host), "PREVIEW_DESTROY_HOST_INVALID");
	const target = { slot: selected, namespace, uid, installationId: settings.installationId };
	const mutationEnv: NodeJS.ProcessEnv = {
		...env, AGENT_INFRA_PREVIEW_NAMESPACE_UID: uid,
		AGENT_INFRA_PREVIEW_CERTIFICATE_RECEIPT: join(work, "certificate-receipt.json"),
		AGENT_INFRA_PREVIEW_DATABASE_ONLY: undefined,
	};
	const helm = (args: string[]) => execFileSync("helm", ["--kubeconfig", slot.kubeconfig, ...args], {
		env, encoding: "utf8", timeout: 12 * 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
	});
	const readNamespace = () => kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]);
	const waitDeleted = () => {
		for (let retry = 0; retry < 90; retry++) {
			const live = readNamespace();
			if (!live) return;
			assert(JSON.parse(live).metadata?.uid === uid, invalid);
			execFileSync("sleep", ["10"], { env, timeout: 12_000, stdio: "ignore" });
		}
		throw new Error("PREVIEW_DESTROY_INCOMPLETE");
	};

	const proof = updateSlot("destroy-receipt", namespace, release, mutationEnv);
	assert(proof === "yes" || proof === "no", "PREVIEW_DESTROY_RECEIPT_INVALID");
	const current = readNamespace();
	const metadata = current ? JSON.parse(current).metadata : undefined;
	if (!metadata || metadata.deletionTimestamp) {
		assert(proof === "yes" && (!metadata || metadata.uid === uid), invalid);
		if (metadata) fencePreviewNamespace("release", target, mutationEnv, kube);
		waitDeleted();
		return;
	}
	assert(metadata.name === namespace && metadata.uid === uid &&
		metadata.labels?.["agent-infra.agora.io/environment"] === selected &&
		metadata.labels["agent-infra.agora.io/bootstrap-id"] === settings.installationId, invalid);

	const historyRows = () => JSON.parse(helm(["list", "--all", "-n", namespace, "--filter", "^" + release + "$", "-o", "json"]));
	const annotation = (name: string) => `agent-infra.agora.io/${selected}-${name}`;
	const preparedSource = metadata.annotations?.[annotation("prepared-source")];
	const prepared = metadata.labels["agent-infra.agora.io/preview-status"] === "initializing" && preparedSource &&
		!metadata.annotations[annotation("bootstrap-attempt")] &&
		!metadata.annotations["agent-infra.agora.io/preview-replace-run"];
	const markerName = "preview-slot-status";
	const getMarker = (optional = false) => kube(["get", "secret", markerName, "-n", namespace, ...(optional ? ["--ignore-not-found"] : []), "-o", "json"]);
	const assertPreparedEmpty = () => {
		const existing = historyRows();
		assert(Array.isArray(existing) && existing.length === 0, "PREVIEW_DESTROY_HISTORY_INVALID");
		const resources = ["pods", "services", "deployments.apps", "statefulsets.apps", "replicasets.apps", "jobs.batch", "persistentvolumeclaims",
			"secrets", "configmaps", "serviceaccounts", "ingresses.networking.k8s.io", "networkpolicies.networking.k8s.io", "certificates.cert-manager.io"];
		const template = '{{range .items}}{{.kind}} {{.metadata.namespace}} {{.metadata.name}}{{"\\n"}}{{end}}';
		const entries = kube(["get", resources.join(","), "-n", namespace, "-o", "go-template=" + template]).trim();
		const bootstrap = new Set([`ServiceAccount ${namespace} default`, `ConfigMap ${namespace} kube-root-ca.crt`, `Secret ${namespace} ${markerName}`]);
		assert(!entries || entries.split("\n").every(entry => bootstrap.delete(entry)), "PREVIEW_DESTROY_PREPARED_NOT_EMPTY");
	};
	if (prepared) {
		const writer = hostedWriter(mutationEnv);
		const creator = /^([1-9]\d{0,15})\/([1-9]\d{0,8})$/u.exec(metadata.annotations[annotation("created-attempt")] ?? "");
		const run = (command: string, args: string[]) => execFileSync(command, args, {
			env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
		});
		assert(/^[0-9a-f]{40}$/u.test(preparedSource) && /^[0-9a-f]{64}$/u.test(metadata.annotations[annotation("created-branch-sha256")]) &&
			metadata.finalizers?.includes(annotation("bootstrap")) && [undefined, uid].includes(metadata.annotations[annotation("destroy-uid")]) &&
			creator && BigInt(creator[1]!) < BigInt(writer.runId) &&
			completedAttempt(creator[1]!, creator[2]!, run, selected, false, true), invalid);
		const access = validatePreviewDeployRoleBinding(slot, kube);
		assert(isDeepStrictEqual(JSON.parse(readNamespace()).metadata, metadata), invalid);
		kube(["apply", "--server-side", "--field-manager=agent-infra-preview-deploy", "-f", "-", "-o", "name"], access);
		assert(isDeepStrictEqual(JSON.parse(readNamespace()).metadata, metadata), invalid);
		assertPreparedEmpty();
		const existing = getMarker(true);
		if (existing) {
			const marker = JSON.parse(existing);
			const owners = marker.metadata?.ownerReferences;
			assert(marker.kind === "Secret" && marker.type === "Opaque" && owners?.length === 1 &&
				owners[0].apiVersion === "v1" && owners[0].kind === "Namespace" &&
				owners[0].name === namespace && owners[0].uid === uid, invalid);
		} else {
			kube(["create", "-f", "-", "-o", "name"], JSON.stringify({
				apiVersion: "v1", kind: "Secret", type: "Opaque",
				metadata: { name: markerName, namespace, ownerReferences: [{ apiVersion: "v1", kind: "Namespace", name: namespace, uid }] },
				stringData: { state: "initializing", freshDestroy: "true", inventoryComplete: "true", slot: selected, namespaceUid: uid },
			}));
		}
	}
	const version = updateSlot("destroying", namespace, release, mutationEnv);
	assert(typeof version === "string" && version, "PREVIEW_DESTROY_STATE_INVALID");
	fencePreviewNamespace("closing", target, mutationEnv, kube);
	const rows = historyRows();
	assert(Array.isArray(rows) && rows.length <= 1 && rows.every(row => row.name === release && row.namespace === namespace &&
		phases.includes(row.status) && /^[1-9]\d*$/u.test(String(row.revision))), "PREVIEW_DESTROY_HISTORY_INVALID");
	const marker = JSON.parse(getMarker());
	const field = (name: string) => Buffer.from(marker.data?.[name] ?? "", "base64").toString("utf8");
	assert(marker.metadata?.name === "preview-slot-status" && marker.metadata.namespace === namespace &&
		marker.metadata.resourceVersion === version && field("state") === "changing" && field("intent") === "destroy",
		"PREVIEW_DESTROY_STATE_CHANGED");
	const inventory = new Set(field("plannedObjects").split("\n").filter(Boolean));
	const [row] = rows;
	if (prepared) assert(!row && inventory.size === 0 && field("freshDestroy") === "true", "PREVIEW_DESTROY_PREPARED_NOT_EMPTY");
	if (!row) {
		assert(field("freshDestroy") === "true", "PREVIEW_DESTROY_HISTORY_INVALID");
		runPreviewCertificate(["save-fresh", selected, namespace, certificate, uid], mutationEnv);
	} else {
		const latest = Number(row.revision);
		const history = JSON.parse(helm(["history", release, "-n", namespace, "--max", String(latest), "-o", "json"]));
		assert(Number.isSafeInteger(latest) && Array.isArray(history) && history.length && history.every(item =>
			Number.isSafeInteger(item.revision) && item.revision >= 1), "PREVIEW_DESTROY_HISTORY_INVALID");
		const revisions: number[] = history.map(item => item.revision).sort((a, b) => a - b);
		assert(new Set(revisions).size === revisions.length && revisions.at(-1) === latest &&
			(field("inventoryComplete") === "true" || revisions.every((revision, index) => revision === index + 1)),
			"PREVIEW_DESTROY_HISTORY_INVALID");
		let noCertificate = false;
		for (const revision of revisions) {
			const manifest = helm(["get", "manifest", release, "-n", namespace, "--revision", String(revision)]);
			const snapshot = previewClusterInventory(manifest, namespace, release, kube);
			noCertificate = !snapshot.includesCertificate;
			for (const object of snapshot.objects) inventory.add(object);
		}
		if (latest === 1 && noCertificate) {
			const values = JSON.parse(helm(["get", "values", release, "-n", namespace, "--revision", "1", "-o", "json"]));
			if (values?.bootstrap?.databaseOnly === true) mutationEnv.AGENT_INFRA_PREVIEW_DATABASE_ONLY = "true";
		}
		const phase = mutationEnv.AGENT_INFRA_PREVIEW_DATABASE_ONLY === "true" ? "save-fresh"
			: ["uninstalling", "uninstalled"].includes(row.status) ? "resume" : "save";
		runPreviewCertificate([phase, selected, namespace, certificate, uid], mutationEnv);
		if (row.status !== "uninstalled") {
			const before = JSON.parse(readNamespace()).metadata;
			assert(before.uid === uid && !before.deletionTimestamp, invalid);
			helm(["uninstall", release, "-n", namespace, "--keep-history", "--wait", "--timeout", "10m"]);
		}
	}
	for (const entry of [...inventory].sort()) {
		const [resource, name, ...extra] = entry.split(" ");
		assert(resource && name && !extra.length, "PREVIEW_CLUSTER_OBJECT_INVALID");
		previewClusterObject(resource, name, namespace, release);
		assert(!kube(["get", resource, name, "--ignore-not-found", "-o", "name"]), "PREVIEW_DESTROY_CLUSTER_OBJECT_REMAINS");
	}
	if (prepared) assertPreparedEmpty();
	assert(updateSlot("record-destroy", namespace, release, mutationEnv, undefined, version) === "yes",
		"PREVIEW_DESTROY_RECEIPT_INVALID");
	kube(["delete", "--raw", "/api/v1/namespaces/" + namespace, "-f", "-"],
		JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }));
	fencePreviewNamespace("release", target, mutationEnv, kube);
	waitDeleted();
}
