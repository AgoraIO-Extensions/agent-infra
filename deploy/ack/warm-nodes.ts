import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const warmImagePattern = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/u;
const namespacePattern = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u;
const nodeNamePattern = /^[a-z0-9](?:[-.a-z0-9]{0,251}[a-z0-9])?$/u;
const uidPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const shaPattern = /^[a-f0-9]{40}$/u;
const pullFailures = ["ErrImagePull", "ImagePullBackOff", "ErrImageNeverPull", "InvalidImageName"] as const;
const runtimeScheme = /^(?:docker-pullable|containerd):\/\//u;

export type WarmTarget = {
	environment: string;
	namespace: string;
	release: string;
	historyNamespace: string;
	clusterUid: string;
	namespaceUid: string;
	installationId: string;
	sourceSha: string;
	pullSecret?: string;
	candidateImages: readonly string[];
};

type Metadata = { name: string; uid: string; labels?: Record<string, string> };
type Node = { metadata: Metadata; status?: { conditions?: { type: string; status: string }[] }; spec?: { unschedulable?: boolean } };
type Pod = {
	metadata: Metadata;
	spec: { nodeName: string; containers?: { name: string; image: string }[] };
	status?: { phase?: string; containerStatuses?: {
		name: string; image?: string; imageID?: string;
		state?: { waiting?: { reason?: string }; terminated?: { exitCode?: number } };
	}[] };
};
type ImageMiss = typeof pullFailures[number] | "INTERRUPTED" | "TIMEOUT" | "NODE_UNSCHEDULABLE" | "NODE_NOT_READY" |
	"POD_CREATE_UNAVAILABLE" | "IDENTITY_CHANGED" | "IMAGE_DIGEST_UNVERIFIED" | "POD_READ_UNAVAILABLE";
type ImageEvidence = {
	image: string;
	status: "pending" | "miss" | "present";
	reason: "PENDING" | "DIGEST_CONFIRMED" | ImageMiss;
	imageId: string | null;
	specImage: string | null;
	statusImage: string | null;
	terminated: { exitCode: number | null } | null;
};
type NodeEvidence = {
	name: string;
	uid: string;
	podName: string | null;
	podUid: string | null;
	cleanup: "not-created" | "pending" | "unknown-create-result" | "requested" | "unavailable";
	images: ImageEvidence[];
};
type Receipt = Pick<WarmTarget, "sourceSha" | "clusterUid" | "namespace" | "namespaceUid"> & {
	schemaVersion: 1;
	kind: "ecs-node-warm";
	startedAt: string;
	finishedAt: string | null;
	status: "pending" | "complete" | "incomplete";
	images: string[];
	nodes: NodeEvidence[];
	discovery: { status: "pending" | "available" | "unavailable"; reason: "NODE_DISCOVERY_UNAVAILABLE" | null };
};

type WarmIO = {
	kubectl: (args: string[], input?: string) => string;
	helm: (args: string[]) => string;
	timeoutMs: number;
	save: (receipt: Receipt) => void;
	signal?: AbortSignal;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
};

export class WarmError extends Error {}

function safeImageReference(value: unknown) {
	if (typeof value !== "string" || value.length > 512) return null;
	const reference = value.replace(runtimeScheme, "");
	return warmImagePattern.test(reference) || /^sha256:[a-f0-9]{64}$/u.test(reference) ||
		/^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/u.test(reference) ? value : null;
}

function guardTarget(target: WarmTarget, json: <T>(args: string[]) => T, helm: WarmIO["helm"]) {
	const { environment, namespace, namespaceUid, clusterUid, installationId, release, historyNamespace, sourceSha } = target;
	if (![namespace, release, historyNamespace].every(value => typeof value === "string" && namespacePattern.test(value)) ||
		!shaPattern.test(sourceSha) ||
		![namespaceUid, clusterUid].every(value => typeof value === "string" && uidPattern.test(value)) || !installationId)
		throw new WarmError("WARM_TARGET_INVALID");
	if (json<{ metadata: Metadata }>(["get", "namespace", "kube-system"]).metadata?.uid !== clusterUid)
		throw new WarmError("WARM_TARGET_MISMATCH");
	if (historyNamespace !== namespace) {
		let deployed = false;
		try {
			const history: unknown = JSON.parse(helm(["history", release, "-n", historyNamespace, "--max", "10", "-o", "json"]));
			deployed = Array.isArray(history) && history.some(row => Number.isSafeInteger(row?.revision) && row.revision > 0 && row.status === "deployed");
		} catch { /* Helm output may contain private data. */ }
		if (!deployed) throw new WarmError("WARM_HISTORY_UNREADABLE");
	}
	const live = json<{ metadata: Metadata }>(["get", "namespace", namespace]).metadata;
	if (live?.uid !== namespaceUid || live.labels?.["agent-infra.agora.io/environment"] !== environment ||
		live.labels?.["agent-infra.agora.io/bootstrap-id"] !== installationId)
		throw new WarmError("WARM_TARGET_MISMATCH");
}

function podManifest(node: NodeEvidence, target: WarmTarget, images: string[]) {
	return {
		apiVersion: "v1", kind: "Pod",
		metadata: { name: node.podName, namespace: target.namespace,
			labels: { "app.kubernetes.io/name": "agent-infra", "app.kubernetes.io/component": "node-warm" } },
		spec: {
			nodeName: node.name, restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false,
			...(target.pullSecret ? { imagePullSecrets: [{ name: target.pullSecret }] } : {}),
			securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
			containers: images.map((image, i) => ({
				name: `image-${i}`, image, imagePullPolicy: "IfNotPresent", command: ["sh", "-c", "true"],
				resources: { requests: { cpu: "1m", memory: "8Mi" }, limits: { cpu: "100m", memory: "64Mi" } },
				securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
			})),
		},
	};
}

function settle(node: NodeEvidence, reason: ImageMiss) {
	for (const image of node.images) {
		if (image.status !== "pending") continue;
		image.status = "miss";
		image.reason = reason;
	}
}

function observeImages(node: NodeEvidence, pod: Pod) {
	for (const [i, image] of node.images.entries()) {
		if (image.status !== "pending") continue;
		const name = `image-${i}`;
		const spec = pod.spec.containers?.find(container => container.name === name);
		const status = pod.status?.containerStatuses?.find(container => container.name === name);
		image.specImage = safeImageReference(spec?.image);
		image.statusImage = safeImageReference(status?.image);
		image.imageId = safeImageReference(status?.imageID);
		const termination = status?.state?.terminated;
		const exitCode = termination?.exitCode;
		image.terminated = termination ? { exitCode: typeof exitCode === "number" && Number.isInteger(exitCode) ? exitCode : null } : null;
		const failure = pullFailures.find(reason => reason === status?.state?.waiting?.reason);
		if (image.specImage === image.image && image.imageId?.replace(runtimeScheme, "") === image.image) {
			image.status = "present";
			image.reason = "DIGEST_CONFIRMED";
		} else if (failure || pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded") {
			image.status = "miss";
			image.reason = failure ?? "IMAGE_DIGEST_UNVERIFIED";
		}
	}
}

export async function warmNodes(target: WarmTarget, { kubectl, helm, timeoutMs, save, signal, now = Date.now, sleep }: WarmIO) {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 24 * 60 * 60_000)
		throw new WarmError("WARM_TIMEOUT_INVALID");
	const json = <T>(args: string[]): T => JSON.parse(kubectl([...args, "-o", "json"]));
	guardTarget(target, json, helm);
	const { namespace, namespaceUid, sourceSha, clusterUid } = target;
	const caches = json<{ items: { spec: { images: unknown[] } }[] }>(["get", "imagecaches.eci.alibabacloud.com", "-l", `agent-infra.agora.io/cache-owner=${namespace}`]);
	const deployments = json<{ items: { spec: { template: { spec: { containers: { image: unknown }[] } } } }[] }>(["-n", namespace, "get", "deployments", "agent-infra-web", "agent-infra-directory"]);
	const images = [...new Set([
		...target.candidateImages,
		...caches.items.flatMap(cache => cache.spec.images),
		...deployments.items.flatMap(deployment => deployment.spec.template.spec.containers.map(container => container.image)),
	])];
	if (!images.length || !images.every((image): image is string => typeof image === "string" && image.length <= 512 && warmImagePattern.test(image)))
		throw new WarmError("WARM_IMAGE_DIGEST_INVALID");
	images.sort();
	const started = now();
	const receipt: Receipt = {
		schemaVersion: 1, kind: "ecs-node-warm", sourceSha, clusterUid, namespace, namespaceUid,
		startedAt: new Date(started).toISOString(), finishedAt: null, status: "pending",
		images, nodes: [], discovery: { status: "pending", reason: null },
	};
	save(receipt);
	let inventory: Node[];
	try {
		inventory = json<{ items: Node[] }>(["get", "nodes"]).items;
		if (!Array.isArray(inventory)) throw new Error();
	} catch {
		receipt.discovery = { status: "unavailable", reason: "NODE_DISCOVERY_UNAVAILABLE" };
		receipt.status = "incomplete";
		receipt.finishedAt = new Date(now()).toISOString();
		save(receipt);
		return receipt;
	}
	const nodes = inventory.filter(({ metadata }) => metadata.labels?.type !== "virtual-kubelet" &&
		metadata.labels?.["kubernetes.io/arch"] === "amd64");
	if (nodes.some(({ metadata }) => !metadata.name || !nodeNamePattern.test(metadata.name) || !metadata.uid || !uidPattern.test(metadata.uid)))
		throw new WarmError("WARM_NODE_IDENTITY_INVALID");
	receipt.discovery = { status: "available", reason: null };
	receipt.nodes = nodes.map(({ metadata }) => ({
		name: metadata.name, uid: metadata.uid, podName: null, podUid: null, cleanup: "not-created",
		images: images.map(image => ({ image, status: "pending", reason: "PENDING", imageId: null, specImage: null, statusImage: null, terminated: null })),
	}));
	save(receipt);
	const run = randomBytes(5).toString("hex");
	const deadline = started + timeoutMs;
	const stopReason = () => signal?.aborted ? "INTERRUPTED" : now() >= deadline ? "TIMEOUT" : undefined;
	const pending = (node: NodeEvidence) => node.images.some(image => image.status === "pending");
	try {
		for (const [index, raw] of nodes.entries()) {
			const node = receipt.nodes[index]!;
			const stop = stopReason();
			if (stop) { settle(node, stop); continue; }
			if (raw.spec?.unschedulable || !raw.status?.conditions?.some(condition => condition.type === "Ready" && condition.status === "True")) {
				settle(node, raw.spec?.unschedulable ? "NODE_UNSCHEDULABLE" : "NODE_NOT_READY");
				continue;
			}
			node.podName = `agent-infra-warm-${run}-${createHash("sha256").update(node.name).digest("hex").slice(0, 8)}`;
			try {
				const created: { metadata?: Metadata } = JSON.parse(kubectl(["create", "-f", "-", "-o", "json"], JSON.stringify(podManifest(node, target, images))));
				const uid = created.metadata?.uid;
				if (typeof uid !== "string" || !uidPattern.test(uid)) throw new Error();
				node.podUid = uid;
				node.cleanup = "pending";
			} catch {
				// An unknown create result cannot be retried or cleaned up by name.
				node.cleanup = "unknown-create-result";
				settle(node, "POD_CREATE_UNAVAILABLE");
			}
			save(receipt);
		}
		while (receipt.nodes.some(pending)) {
			const stop = stopReason();
			if (stop) {
				for (const node of receipt.nodes) settle(node, stop);
				break;
			}
			for (const node of receipt.nodes.filter(pending)) {
				try {
					const pod = json<Pod>(["-n", namespace, "get", "pod", node.podName!]);
					const current = json<Node>(["get", "node", node.name]);
					if (pod.metadata.uid !== node.podUid || pod.spec.nodeName !== node.name || current.metadata.uid !== node.uid)
						settle(node, "IDENTITY_CHANGED");
					else observeImages(node, pod);
				} catch { settle(node, "POD_READ_UNAVAILABLE"); }
			}
			save(receipt);
			if (receipt.nodes.some(pending)) {
				const duration = Math.min(10_000, Math.max(0, deadline - now()));
				if (sleep) await sleep(duration);
				else await delay(duration, undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
			}
		}
	} finally {
		for (const node of receipt.nodes) {
			if (node.cleanup !== "pending") continue;
			try {
				kubectl(["delete", "--raw", `/api/v1/namespaces/${namespace}/pods/${node.podName}`, "-f", "-"], JSON.stringify({
					apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: node.podUid }, propagationPolicy: "Background",
				}));
				node.cleanup = "requested";
			} catch { node.cleanup = "unavailable"; }
		}
		receipt.finishedAt = new Date(now()).toISOString();
		receipt.status = receipt.nodes.length > 0 && receipt.nodes.every(node => node.images.every(image => image.status === "present")) ? "complete" : "incomplete";
		save(receipt);
	}
	return receipt;
}
