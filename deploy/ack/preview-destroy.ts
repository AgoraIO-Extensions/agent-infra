import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runPreviewCertificate } from "./preview-certificate.ts";
import { previewClusterInventory, previewClusterObject } from "./preview-cluster-objects.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { fencePreviewNamespace } from "./preview-namespace-fence.ts";
import { previewSlot } from "./preview-slot.ts";
import { updateSlot } from "./preview-slot-writer.ts";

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

	const version = updateSlot("destroying", namespace, release, mutationEnv);
	assert(typeof version === "string" && version, "PREVIEW_DESTROY_STATE_INVALID");
	fencePreviewNamespace("closing", target, mutationEnv, kube);
	const rows = JSON.parse(helm(["list", "--all", "-n", namespace, "--filter", "^" + release + "$", "-o", "json"]));
	assert(Array.isArray(rows) && rows.length <= 1 && rows.every(row => row.name === release && row.namespace === namespace &&
		phases.includes(row.status) && /^[1-9]\d*$/u.test(String(row.revision))), "PREVIEW_DESTROY_HISTORY_INVALID");
	const marker = JSON.parse(kube(["get", "secret", "preview-slot-status", "-n", namespace, "-o", "json"]));
	const field = (name: string) => Buffer.from(marker.data?.[name] ?? "", "base64").toString("utf8");
	assert(marker.metadata?.name === "preview-slot-status" && marker.metadata.namespace === namespace &&
		marker.metadata.resourceVersion === version && field("state") === "changing" && field("intent") === "destroy",
		"PREVIEW_DESTROY_STATE_CHANGED");
	const inventory = new Set(field("plannedObjects").split("\n").filter(Boolean));
	const [row] = rows;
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
	assert(updateSlot("record-destroy", namespace, release, mutationEnv, undefined, version) === "yes",
		"PREVIEW_DESTROY_RECEIPT_INVALID");
	kube(["delete", "--raw", "/api/v1/namespaces/" + namespace, "-f", "-"],
		JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }));
	fencePreviewNamespace("release", target, mutationEnv, kube);
	waitDeleted();
}
