import { check } from "./cache-plan-input.ts";
import { configurationMount } from "./configuration-mount.ts";
import { planHash, type ConsumptionContext, type ConsumptionPod, type ConsumptionRow } from "./consumption-plan.ts";
import { classifyPlacement, type SchedulingNode, type SchedulingSpec } from "./consumption-scheduling.ts";

type Mount = { name: string; mountPath: string; readOnly?: boolean; [key: string]: unknown };
type Volume = {
	name: string;
	secret?: { secretName: string; defaultMode?: number; optional?: boolean; items?: unknown };
	configMap?: { defaultMode?: number };
	projected?: { defaultMode?: number; sources: Record<string, any>[] };
	downwardAPI?: { defaultMode?: number };
	[key: string]: unknown;
};
type Container = { name: string; image: string; workingDir?: string; command?: string[]; args?: string[];
	env?: Array<{ name: string; valueFrom?: { fieldRef?: { apiVersion?: string } } }>; envFrom?: unknown[]; volumeMounts?: Mount[] };
type PodSpec = SchedulingSpec & {
	containers: Container[]; initContainers?: Container[]; volumes?: Volume[]; serviceAccountName?: string;
	automountServiceAccountToken?: boolean;
};
type Metadata = { name: string; namespace?: string; uid: string; resourceVersion: string; deletionTimestamp?: string;
	labels?: Record<string, string>; annotations?: Record<string, string>; ownerReferences?: { uid: string; controller?: boolean }[] };
type Template = { spec: PodSpec; metadata?: Metadata };
export type ManifestObject = {
	apiVersion?: string; kind: string; metadata: Metadata; type?: string; immutable?: boolean;
	data?: unknown; stringData?: unknown; spec: PodSpec & { replicas?: number; template?: Template;
		jobTemplate?: { spec?: { template?: Template } }; rules?: { host: string }[]; images?: string[];
		mutations?: { jsonPatch?: { expression?: string } }[] };
	status?: { phase?: string; active?: number; conditions?: { type: string; status: string }[];
		containerStatuses?: { name: string; ready?: boolean; imageID?: string }[] };
};

const configurationChanged = "CACHE_WORKER_CONFIGURATION_CHANGED";
const configurationDirectory = "/var/run/agent-infra/deployment";
const publicationCompanion = "template-publication.mjs";

/** The collector reads the entire Secret directory and loads configuration.mjs from that same projection. */
export function workerConfigurationSecret(spec: PodSpec) {
	try {
		const name = configurationMount(spec, "worker").name;
		const worker = spec.containers.find(container => container.name === "platform-worker");
		const directoryMounts = worker?.volumeMounts?.filter(({ mountPath }) => {
			const path = mountPath.replace(/\/$/u, "");
			return path === configurationDirectory || path.startsWith(configurationDirectory + "/") ||
				configurationDirectory.startsWith(path + "/");
		});
		const [directory] = directoryMounts ?? [];
		check(directoryMounts?.length === 1 && directory?.mountPath === configurationDirectory &&
			directory.readOnly === true && !directory.subPath && !directory.subPathExpr, configurationChanged);
		const volumes = spec.volumes?.filter(volume => volume.name === directory.name);
		const [volume] = volumes ?? [];
		check(volumes?.length === 1 && volume?.secret?.secretName === name && volume.secret.optional !== true &&
			volume.secret.items === undefined && Object.keys(volume).every(key => key === "name" || key === "secret"), configurationChanged);
		const publicationMounts = worker?.volumeMounts?.filter(mount => mount.subPath === publicationCompanion ||
			mount.mountPath.endsWith("/" + publicationCompanion)) ?? [];
		check(publicationMounts.length <= 1 && publicationMounts.every(mount => mount.name === directory.name &&
			mount.readOnly === true && mount.subPath === publicationCompanion && !mount.subPathExpr), configurationChanged);
		return { name, requiresCompanion: publicationMounts.length === 1 };
	} catch {
		throw new Error(configurationChanged);
	}
}

export function configurationDataHash(data: unknown, requiresCompanion: boolean) {
	check(data && typeof data === "object" && !Array.isArray(data), configurationChanged);
	const files = data as Record<string, unknown>;
	check(typeof files["configuration.mjs"] === "string" && files["configuration.mjs"].length > 0 &&
		(!requiresCompanion || (typeof files[publicationCompanion] === "string" && files[publicationCompanion].length > 0)),
		configurationChanged);
	for (const [name, bytes] of Object.entries(files)) {
		check(/^[a-zA-Z0-9._-]+$/u.test(name) && name !== "." && !name.startsWith("..") && typeof bytes === "string" &&
			Buffer.from(bytes, "base64").toString("base64") === bytes, configurationChanged);
	}
	// The live Secret must match all bytes. The native sampler skips dot-prefixed entries.
	return { complete: planHash(files), visible: planHash(Object.fromEntries(
		Object.entries(files).filter(([name]) => !name.startsWith(".")),
	)) };
}

export function renderedConfigurationHash(
	documents: readonly ManifestObject[],
	mount: ReturnType<typeof workerConfigurationSecret>,
	namespace: string,
	renderNamespace: string,
	legacy?: { name: string; data: unknown },
) {
	const named = documents.filter(document => document.kind === "Secret" && document.metadata?.name === mount.name);
	const selected = named.filter(document => (document.metadata.namespace ?? renderNamespace) === namespace);
	const external = legacy?.name === mount.name && !mount.requiresCompanion ? legacy : undefined;
	if (!named.length && external)
		return { hash: configurationDataHash(external.data, false), immutable: false };
	const [secret] = selected;
	check(selected.length === 1 && secret?.apiVersion === "v1" && secret.type === "Opaque" &&
		(secret.immutable === true || external) && secret.stringData === undefined, configurationChanged);
	return { hash: configurationDataHash(secret.data, mount.requiresCompanion), immutable: secret.immutable === true };
}

export const workloadKinds = new Set(["Pod", "Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob"]);

export function workloadTemplate(resource: ManifestObject) {
	const template = resource.kind === "Pod" ? resource :
		resource.kind === "CronJob" ? resource.spec?.jobTemplate?.spec?.template : resource.spec?.template;
	check(template?.spec?.containers?.length, "CACHE_FINAL_TEMPLATE_MISSING");
	return template;
}

function images(spec: PodSpec): ConsumptionPod {
	const select = ({ name, image }: Container) => ({ name, image });
	return { containers: spec.containers.map(select), initContainers: (spec.initContainers ?? []).map(select) };
}

function containerConfiguration(container: Container) {
	return {
		name: container.name, image: container.image, workingDir: container.workingDir ?? null,
		command: container.command ?? [], args: container.args ?? [],
		env: (container.env ?? []).map(item => item.valueFrom?.fieldRef ? {
			...item, valueFrom: { ...item.valueFrom, fieldRef: { apiVersion: "v1", ...item.valueFrom.fieldRef } },
		} : item).sort((a, b) => a.name.localeCompare(b.name)),
		envFrom: container.envFrom ?? [],
		volumeMounts: (container.volumeMounts ?? []).map(mount => ({ ...mount, readOnly: mount.readOnly ?? false }))
			.sort((a, b) => a.mountPath.localeCompare(b.mountPath)),
	};
}

export function workerConfiguration(container: Container, spec: PodSpec, declared: PodSpec) {
	const declaredNames = new Set((declared.volumes ?? []).map(volume => volume.name));
	const mounts = container.volumeMounts ?? [];
	const path = "/var/run/secrets/kubernetes.io/serviceaccount";
	const declaredMounts = declared.containers.find(item => item.name === container.name)?.volumeMounts ?? [];
	const projection = [
		{ serviceAccountToken: { path: "token" } },
		{ configMap: { name: "kube-root-ca.crt", items: [{ key: "ca.crt", path: "ca.crt" }] } },
		{ downwardAPI: { items: [{ path: "namespace", fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" } }] } },
	].sort((a, b) => planHash(a).localeCompare(planHash(b)));
	const injected = (spec.volumes ?? []).filter(volume => {
		if (declaredNames.has(volume.name) || spec.automountServiceAccountToken === false ||
			declared.automountServiceAccountToken === false || declaredMounts.some(mount => mount.mountPath === path) ||
			Object.keys(volume).some(key => key !== "name" && key !== "projected")) return false;
		const projected = structuredClone(volume.projected);
		if (!projected || (projected.defaultMode ?? 420) !== 420 || projected.sources?.length !== 3 ||
			Object.keys(projected).some(key => key !== "defaultMode" && key !== "sources") ||
			!projected.sources.every(item => item && Object.keys(item).length === 1)) return false;
		const token = projected.sources.find(item => item.serviceAccountToken)?.serviceAccountToken;
		if (!token || token.path !== "token" ||
			Object.keys(token).some(key => key !== "path" && key !== "expirationSeconds") ||
			(token.expirationSeconds !== undefined && (!Number.isSafeInteger(token.expirationSeconds) || token.expirationSeconds < 1)))
			return false;
		const normalized = projected.sources.map(item => {
			if (item.serviceAccountToken) return { serviceAccountToken: { path: item.serviceAccountToken.path } };
			if (item.configMap?.optional === false) delete item.configMap.optional;
			for (const key of item.downwardAPI?.items ?? []) if (key.fieldRef) key.fieldRef.apiVersion ??= "v1";
			return item;
		}).sort((a, b) => planHash(a).localeCompare(planHash(b)));
		if (planHash(normalized) !== planHash(projection)) return false;
		const [mount, ...extra] = mounts.filter(item => item.name === volume.name);
		return !extra.length && mount?.mountPath === path && mount.readOnly === true &&
			Object.keys(mount).every(key => ["name", "mountPath", "readOnly"].includes(key));
	});
	// Admission's standard read-only ServiceAccount projection is the only ignored mount.
	const ignored = injected.length === 1 ? injected[0]?.name : undefined;
	return {
		container: containerConfiguration({ ...container, volumeMounts: mounts.filter(mount => mount.name !== ignored) }),
		volumes: (spec.volumes ?? []).filter(volume => volume.name !== ignored).map(volume => {
			const data = structuredClone(volume);
			for (const kind of ["secret", "configMap", "projected", "downwardAPI"] as const) if (data[kind]) data[kind].defaultMode ??= 420;
			return data;
		}).sort((a, b) => a.name.localeCompare(b.name)),
	};
}

export function chartEvidence(documents: ManifestObject[], context: ConsumptionContext, nodes: readonly SchedulingNode[]) {
	const consumers: ConsumptionRow[] = [];
	const declarations = [];
	const seen = new Set<string>();
	for (const document of documents) {
		if (!workloadKinds.has(document.kind)) continue;
		const { kind, metadata } = document;
		const { name, namespace } = metadata;
		check(name && (!namespace || namespace === context.namespace), "CACHE_TARGET_MISMATCH");
		const key = `chart:${kind}:${name}`;
		check(!seen.has(key), "CACHE_DUPLICATE_CONSUMER");
		seen.add(key);
		const template = workloadTemplate(document);
		const pod = images(template.spec);
		declarations.push({ kind, name, pod: { ...template.spec, ...pod } });
		consumers.push({
			key, scope: "worker", namespace: context.namespace, placement: classifyPlacement(template.spec, template.metadata, nodes),
			pod, imageAuthorities: Object.fromEntries([...pod.containers, ...(pod.initContainers ?? [])].map(container => [container.image, {
				kind: "deployment", sourceSha: context.sourceSha, configHash: context.configHash,
				evidenceHash: planHash({ key, image: container.image, configHash: context.configHash }),
			}])), templateHash: planHash(pod), casHash: planHash(document), authorityHash: planHash({ kind, metadata }),
			sourceSha: context.sourceSha, configHash: context.configHash,
		});
	}
	return { consumers, declarations };
}

export function liveRows(items: ManifestObject[], namespace: string) {
	return items.map(resource => {
		const { kind, metadata, spec, status } = resource;
		check(metadata.namespace === namespace, "CACHE_TARGET_MISMATCH");
		const template = kind === "ReplicaSet" ? spec.template : workloadTemplate(resource);
		check(template?.spec.containers?.length, "CACHE_FINAL_TEMPLATE_MISSING");
		const { nodeName, nodeSelector, tolerations, affinity, runtimeClassName } = template.spec;
		return {
			kind, name: metadata.name, uid: metadata.uid, rv: metadata.resourceVersion,
			owners: (metadata.ownerReferences ?? []).filter(owner => owner.controller === true).map(owner => owner.uid),
			replicas: spec.replicas, phase: status?.phase,
			terminal: kind === "Job" && !status?.active &&
				status?.conditions?.some(condition => ["Complete", "Failed"].includes(condition.type) && condition.status === "True"),
			metadata: {
				namespace, ownerReferences: metadata.ownerReferences, labels: template.metadata?.labels,
				annotations: Object.fromEntries(Object.entries(metadata.annotations ?? {}).filter(([key]) =>
					["agent-infra.agora.io/agent-id", "agent-infra.agora.io/session-id", "agent-infra.agora.io/fence"].includes(key))),
			},
			pod: { ...images(template.spec), nodeName, nodeSelector, tolerations, affinity, runtimeClassName },
		};
	});
}
