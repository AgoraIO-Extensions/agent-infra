import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { previewClusterObject } from "./preview-cluster-objects.ts";
import type { PreviewInstallationSlot } from "./preview-installation.ts";
import { previewRecoveryTarget } from "./preview-recovery-input.ts";
import { verifyFailedPreviewInstallSource } from "./preview-release.ts";
import { previewNamespace, previewSlot } from "./preview-slot.ts";
import { hostedWriter, previewDeploymentPrincipal } from "./preview-slot-writer.ts";
import { previewRun, previewSource } from "./preview-status.ts";

const invalid = "PREVIEW_RECOVERY_TARGET_INVALID";
const occupied = "PREVIEW_RECOVERY_OCCUPIED";
const unreadable = "PREVIEW_RECOVERY_INVENTORY_UNREADABLE";
const statusSecret = "preview-slot-status";
const materialSecret = "preview-installation-material";
const key = "agent-infra.agora.io/";
type Read = (args: string[]) => string;

export function admitPreviewRecovery(
	slot: PreviewInstallationSlot,
	env: NodeJS.ProcessEnv,
	kube: Read,
	verifyFailedSource = verifyFailedPreviewInstallSource,
) {
	const writer = hostedWriter(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
	const target = previewRecoveryTarget(inputs);
	const selected = previewSlot(slot.id);
	assert(target && inputs.slot === selected && /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? "") &&
		/^[a-f0-9]{40}$/u.test(env.PREVIEW_PRIVATE_SHA ?? ""), "PREVIEW_RECOVERY_INPUT_INVALID");
	const source = previewSource(inputs.branch, inputs.source_sha);
	const branchSha256 = createHash("sha256").update(source.branch).digest("hex");
	const namespace = previewNamespace(selected);
	const namespacePath = `/api/v1/namespaces/${namespace}`;
	const markerPath = `${namespacePath}/secrets/${statusSecret}`;
	const laneBytes = readFileSync(join(slot.laneRoot, "environments", selected, "lane.json"));
	const installationBytes = readFileSync(join(slot.laneRoot, ".secrets", selected, "material", "installation.json"));
	const lane = JSON.parse(laneBytes.toString("utf8"));
	const installation = JSON.parse(installationBytes.toString("utf8"));
	assert(lane?.namespace === namespace && lane.release === "agent-infra" &&
		(lane.environment === selected || (selected === "p1" && lane.environment === undefined)) &&
		typeof lane.images?.pullSecret === "string" && lane.images.pullSecret &&
		installation?.schemaVersion === 1 && installation.environment === selected && installation.namespace === namespace &&
		typeof installation.installationId === "string" && installation.installationId &&
		(installation.namespaceUid === undefined || installation.namespaceUid === target.namespaceUid), invalid);
	const materialSha256 = createHash("sha256").update(JSON.stringify([
		createHash("sha256").update(laneBytes).digest("hex"),
		installation.installationId,
		target.namespaceUid,
	])).digest("hex");

	const annotation = (name: string) => `${key}${selected}-${name}`;
	const read = (path: string) => JSON.parse(kube(["get", "--raw", path]));
	const system = read("/api/v1/namespaces/kube-system");
	assert(system?.kind === "Namespace" && system.metadata?.name === "kube-system" && system.metadata.uid === lane.cluster?.kubeSystemUid, invalid);
	const identity = JSON.parse(kube(["auth", "whoami", "-o", "json"]));
	assert(identity.status?.userInfo?.username === previewDeploymentPrincipal, "PREVIEW_RECOVERY_IDENTITY_INVALID");

	const live = read(namespacePath);
	const meta = live?.metadata;
	assert(live.kind === "Namespace" && meta?.name === namespace && meta.uid === target.namespaceUid &&
		meta.resourceVersion && !meta.deletionTimestamp && meta.labels?.[key + "environment"] === selected &&
		meta.labels[key + "bootstrap-id"] === installation.installationId && meta.labels[key + "preview-status"] === "ready" &&
		meta.annotations?.[annotation("created-branch-sha256")] === branchSha256 &&
		!meta.annotations[annotation("destroy-uid")] && !meta.annotations[annotation("bootstrap-attempt")] &&
		!meta.annotations[annotation("previous-uid")] && !meta.annotations[key + "preview-replace-run"] &&
		!meta.finalizers?.includes(annotation("bootstrap")), invalid);
	const namespaceOwner = (object: any) => {
		const owners = object.metadata.ownerReferences;
		return Array.isArray(owners) && owners.length === 1 && owners[0]?.apiVersion === "v1" &&
			owners[0].kind === "Namespace" && owners[0].name === namespace && owners[0].uid === meta.uid;
	};
	const before = read(markerPath);
	assert(before?.kind === "Secret" && before.type === "Opaque" && before.metadata?.name === statusSecret &&
		before.metadata.namespace === namespace && before.metadata.uid === target.markerUid &&
		before.metadata.resourceVersion === target.resourceVersion && !before.metadata.deletionTimestamp &&
		!before.immutable && namespaceOwner(before), invalid);
	const expectedFields = ["attempt", "freshDestroy", "inventoryComplete", "namespaceUid", "plannedObjects", "runId", "slot", "state"];
	assert(before.data && isDeepStrictEqual(Object.keys(before.data).sort(), expectedFields), invalid);
	const field = (name: string) => {
		const data = before.data[name];
		assert(typeof data === "string" && Buffer.from(data, "base64").toString("base64") === data, invalid);
		return Buffer.from(data, "base64").toString("utf8");
	};
	assert(field("state") === "changing" && field("freshDestroy") === "false" && field("inventoryComplete") === "true" &&
		field("slot") === selected && field("namespaceUid") === meta.uid, invalid);
	const failed = previewRun(field("runId"), field("attempt"));
	const creator = /^([1-9]\d{0,15})\/([1-9]\d{0,8})$/u.exec(meta.annotations[annotation("created-attempt")] ?? "");
	assert(creator && (BigInt(creator[1]!) < BigInt(failed.runId) ||
		(creator[1] === failed.runId && BigInt(creator[2]!) <= BigInt(failed.attempt))) && BigInt(failed.runId) < BigInt(writer.runId), invalid);
	const failedSource = verifyFailedSource(failed, selected, branchSha256, env);

	const list = (path: string, kind: string) => {
		let value;
		try { value = read(path); }
		catch { throw new Error(unreadable); }
		assert(value?.kind === `${kind}List` && typeof value.metadata?.resourceVersion === "string" &&
			value.metadata.resourceVersion && [undefined, ""].includes(value.metadata.continue) && Array.isArray(value.items) &&
			value.items.every((item: any) => typeof item?.metadata?.name === "string" &&
				item.metadata.namespace === namespace), unreadable);
		return value.items as any[];
	};
	const plan = field("plannedObjects");
	for (const entry of plan ? plan.split("\n") : []) {
		const [resource, name, ...extra] = entry.split(" ");
		assert(resource && name && !extra.length, invalid);
		previewClusterObject(resource, name, namespace, "agent-infra");
		assert(kube(["get", resource, name, "--ignore-not-found", "-o", "name"]).trim() === "", occupied);
	}
	for (const kind of ["role", "rolebinding"]) {
		for (const name of ["agent-infra-worker", "agent-infra-operations"]) {
			assert(kube(["get", kind, name, "-n", namespace, "--ignore-not-found", "-o", "name"]).trim() === "", occupied);
		}
	}
	for (const [api, group] of [
		["/api/v1", { pods: "Pod", services: "Service", persistentvolumeclaims: "PersistentVolumeClaim", resourcequotas: "ResourceQuota", replicationcontrollers: "ReplicationController" }],
		["/apis/apps/v1", { deployments: "Deployment", statefulsets: "StatefulSet", replicasets: "ReplicaSet", daemonsets: "DaemonSet" }],
		["/apis/batch/v1", { jobs: "Job", cronjobs: "CronJob" }],
		["/apis/networking.k8s.io/v1", { ingresses: "Ingress", networkpolicies: "NetworkPolicy" }],
		["/apis/cert-manager.io/v1", { certificates: "Certificate" }],
	] as const) {
		for (const [resource, kind] of Object.entries(group)) {
			assert(list(`${api}/namespaces/${namespace}/${resource}`, kind).length === 0, occupied);
		}
	}
	const configMaps = list(`${namespacePath}/configmaps`, "ConfigMap");
	const serviceAccounts = list(`${namespacePath}/serviceaccounts`, "ServiceAccount");
	assert(configMaps.every(item => item.metadata.name === "kube-root-ca.crt") &&
		serviceAccounts.every(item => item.metadata.name === "default"), occupied);
	const secrets = list(`${namespacePath}/secrets`, "Secret");
	const install = secrets.find(item => item.metadata.name === materialSecret);
	assert(install?.type === "Opaque" && install.immutable === true && !install.metadata.deletionTimestamp && namespaceOwner(install) &&
		typeof install.metadata.uid === "string" && install.metadata.uid && typeof install.metadata.resourceVersion === "string" && install.metadata.resourceVersion &&
		install.metadata.annotations?.[key + "namespace-uid"] === meta.uid &&
		install.metadata.annotations?.[key + "bootstrap-id"] === installation.installationId, invalid);
	assert(secrets.some(item => isDeepStrictEqual(item.metadata, before.metadata)) && secrets.every(item => {
		if (item.metadata.name === statusSecret || item.metadata.name === materialSecret) return true;
		return item.metadata.name === lane.images.pullSecret && item.type === "kubernetes.io/dockerconfigjson" &&
			!item.metadata.deletionTimestamp && item.metadata.labels?.["app.kubernetes.io/managed-by"] === "Helm" &&
			item.metadata.annotations?.["meta.helm.sh/release-name"] === "agent-infra" &&
			item.metadata.annotations?.["meta.helm.sh/release-namespace"] === namespace;
	}), occupied);
	const retainedVersion = (items: any[]) => {
		assert(items.length <= 1, unreadable);
		if (items.length === 0) return null;
		const { name, uid, resourceVersion, deletionTimestamp } = items[0].metadata;
		assert(typeof uid === "string" && uid && typeof resourceVersion === "string" && resourceVersion && !deletionTimestamp, unreadable);
		return { name: name as string, uid, resourceVersion };
	};
	// Compare the retained object versions without recording Secret contents or unrelated list versions.
	const retainedObjects = {
		configMap: retainedVersion(configMaps), serviceAccount: retainedVersion(serviceAccounts),
		pullSecret: retainedVersion(secrets.filter(item => item.metadata.name === lane.images.pullSecret)),
	};
	assert(isDeepStrictEqual(read(namespacePath).metadata, meta) && isDeepStrictEqual(read(markerPath), before), invalid);

	return {
		...writer, slot: selected, executor: env.GITHUB_SHA, privateSha: env.PREVIEW_PRIVATE_SHA,
		sourceSha: source.sourceSha, branchSha256, namespace, ...target,
		namespaceResourceVersion: meta.resourceVersion as string, clusterUid: system.metadata.uid as string,
		installationId: installation.installationId as string, materialSha256, failedWriter: { ...failed, ...failedSource },
		materialSecretUid: install.metadata.uid as string, materialSecretResourceVersion: install.metadata.resourceVersion as string,
		retainedObjects,
	};
}

export type PreviewRecoveryAdmission = ReturnType<typeof admitPreviewRecovery>;
