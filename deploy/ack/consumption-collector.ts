import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

type Mount = { name: string; readOnly?: boolean; [key: string]: unknown };
type Volume = { name: string; secret?: unknown; configMap?: unknown; [key: string]: unknown };
type WorkerTemplate = {
	spec: {
		containers: readonly {
			name: string;
			image: string;
			imagePullPolicy?: string;
			env?: readonly unknown[];
			envFrom?: readonly unknown[];
			volumeMounts?: readonly Mount[];
			securityContext?: Record<string, unknown>;
		}[];
		volumes?: readonly Volume[];
		imagePullSecrets?: readonly { name: string }[];
		securityContext?: Record<string, unknown>;
	};
};
type CollectorIdentity = { name: string; uid: string; container: "collector" };
type CollectorOptions = {
	kc: (args: string[], input?: string) => string;
	template: WorkerTemplate;
	namespace: string;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
};
type PodReadback = {
	metadata: { uid: string; labels?: Record<string, string> };
	status?: { phase?: string; containerStatuses?: { ready?: boolean; state?: { terminated?: unknown } }[] };
	spec?: { containers?: { resources?: { limits?: { memory?: string } } }[] };
};

const collectorLabel = "agent-infra-cache-collector";

export function collectorPod(template: WorkerTemplate, namespace: string, name: string) {
	const source = template.spec.containers.find(container => container.name === "platform-worker");
	if (!source) throw new Error("CACHE_WORKER_MISSING");
	const sourceMounts = source.volumeMounts ?? [];
	const hasPublication = sourceMounts.some(mount => mount.name === "template-publication");
	const mounts = sourceMounts.filter(mount => mount.readOnly === true && mount.name !== "template-publication");
	const names = new Set(mounts.map(mount => mount.name));
	const volumes = (template.spec.volumes ?? []).filter(volume => names.has(volume.name));
	if (volumes.some(volume => !volume.secret && !volume.configMap)) throw new Error("CACHE_COLLECTOR_VOLUME_UNSUPPORTED");

	return {
		apiVersion: "v1",
		kind: "Pod",
		metadata: { name, namespace, labels: {
			"app.kubernetes.io/name": collectorLabel, "agent-infra.agora.io/cache-collector": name,
		} },
		spec: {
			restartPolicy: "Never", activeDeadlineSeconds: 180,
			automountServiceAccountToken: false, enableServiceLinks: false,
			nodeSelector: { "kubernetes.io/arch": "amd64" },
			imagePullSecrets: template.spec.imagePullSecrets, securityContext: template.spec.securityContext,
			volumes,
			containers: [{
				name: "collector", image: source.image, imagePullPolicy: source.imagePullPolicy ?? "IfNotPresent",
				command: ["node", "--max-old-space-size=32", "-e", "setInterval(()=>{},1000)"],
				env: hasPublication ? [...(source.env ?? []), { name: "AGENT_INFRA_CACHE_PLAN_COLLECTOR", value: "true" }] : source.env,
				envFrom: source.envFrom, volumeMounts: mounts,
				securityContext: {
					...source.securityContext, allowPrivilegeEscalation: false,
					readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
				},
				resources: { requests: { cpu: "1", memory: "1Gi" }, limits: { cpu: "1", memory: "1Gi" } },
			}],
		},
	};
}

export async function withCollector<T>(
	{ kc, template, namespace, now = Date.now, sleep = delay }: CollectorOptions,
	read: (identity: CollectorIdentity) => Promise<T> | T,
) {
	const name = `agent-infra-cache-plan-${randomBytes(6).toString("hex")}`;
	const pod = collectorPod(template, namespace, name);
	// Unknown create outcomes are never retried or cleaned up by name.
	const created: { metadata?: { uid?: string } } = JSON.parse(kc(["create", "-f", "-", "-o", "json"], JSON.stringify(pod)));
	const uid = created.metadata?.uid;
	if (!uid) throw new Error("CACHE_COLLECTOR_CREATE_UNKNOWN");
	try {
		const deadline = now() + 60_000;
		while (true) {
			const current: PodReadback = JSON.parse(kc(["-n", namespace, "get", "pod", name, "-o", "json"]));
			if (current.metadata.uid !== uid) throw new Error("CACHE_COLLECTOR_IDENTITY_CHANGED");
			const state = current.status?.containerStatuses?.[0];
			if (state?.state?.terminated || ["Failed", "Succeeded"].includes(current.status?.phase ?? ""))
				throw new Error("CACHE_COLLECTOR_FAILED");
			if (state?.ready) {
				if (current.spec?.containers?.[0]?.resources?.limits?.memory !== "1Gi" ||
					current.metadata.labels?.["app.kubernetes.io/name"] !== collectorLabel ||
					current.metadata.labels?.["app.kubernetes.io/component"] === "platform-worker")
					throw new Error("CACHE_COLLECTOR_BOUNDARY_CHANGED");
				break;
			}
			if (now() >= deadline) throw new Error("CACHE_COLLECTOR_TIMEOUT");
			await sleep(500);
		}
		return await read({ name, uid, container: "collector" });
	} finally {
		kc(["delete", "--raw", `/api/v1/namespaces/${namespace}/pods/${name}`, "-f", "-"], JSON.stringify({
			apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid }, propagationPolicy: "Background",
		}));
	}
}
