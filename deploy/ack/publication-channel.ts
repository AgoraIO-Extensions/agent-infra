import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { renderedPolicy } from "./template-publication-deploy.ts";

const namespace = "agent-infra";
const deployedOrigin = "https://agent-infra-template-publication.agent-infra.svc";
export const deployerOrigin = deployedOrigin + ":4443";
const sidecarName = "publication-tls";
const sidecarPort = { name: "pub-deploy", containerPort: 8444 };
const servicePort = { name: "deploy-https", port: 4443, targetPort: sidecarPort.name };
const listener = readFileSync(new URL("./chart/files/publication-deployer.conf", import.meta.url), "utf8").trimEnd()
	.split("\n").map((line) => "  " + line).join("\n") + "\n";
const targets = [
	["ConfigMap", "agent-infra-publication-proxy"],
	["Deployment", "agent-infra-api"],
	["Service", "agent-infra-template-publication"],
] as const;

type Port = { name: string; protocol?: string; containerPort?: number; port?: number; targetPort?: string; hostIP?: string; hostPort?: number; appProtocol?: string; nodePort?: number };
type VolumeMount = { name: string; mountPath: string; readOnly?: boolean };
type Volume = { name: string; secret?: { secretName: string } };
type Sidecar = { name: string; image?: string; env?: { name: string; value?: string; valueFrom?: unknown }[]; ports?: Port[]; volumeMounts?: VolumeMount[] };
type Resource = {
	kind: string;
	metadata: { name: string; namespace?: string; uid?: string; resourceVersion?: string; deletionTimestamp?: string; generation?: number };
	data?: Record<string, string>;
	immutable?: boolean;
	status?: { observedGeneration?: number; updatedReplicas?: number; readyReplicas?: number; replicas?: number };
	spec?: { type?: string; selector?: Record<string, string>; replicas?: number; ports?: Port[]; template?: { spec: { containers: Sidecar[]; volumes?: Volume[] } } };
};
type Release = { version: number; info: { status: string; description?: string }; manifest: string; policy: ReturnType<typeof renderedPolicy>; values: unknown };
type Objects = [Resource, Resource, Resource];
type Patch = { op: "test" | "add" | "replace"; path: string; value: string | Port };
type Cluster = {
	readRelease: () => Release;
	get: (kind: string, name: string) => Resource;
	patch: (kind: string, name: string, operations: Patch[], dryRun: boolean) => void;
	wait: () => void;
	readyApiPods: () => Array<{ metadata: { name: string; namespace: string; deletionTimestamp?: string }; spec: { containers: Sidecar[]; volumes?: Volume[] }; status: { conditions: Array<{ type: string; status: string }> } }>;
	readPublicationCatalog: (pod: string, input: string) => unknown;
};

function unavailable(): never {
	throw new Error("PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE");
}

function command(binary: string, args: string[], input?: string) {
	const result = spawnSync(binary, args, {
		input, encoding: "utf8", timeout: 130_000, maxBuffer: 32 * 1024 * 1024,
		stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
	});
	if (result.status !== 0) unavailable();
	return result.stdout;
}

export function publicationCluster(kubeconfig: string, history: string): Cluster {
	if (!kubeconfig.startsWith("/") || ![namespace, "agent-infra-helm-history"].includes(history)) unavailable();
	const helm = (...args: string[]) => command("helm", ["--kubeconfig", kubeconfig, "-n", history, ...args]);
	const kubectl = (args: string[], input?: string) => command("kubectl", ["--kubeconfig", kubeconfig, "-n", namespace, "--request-timeout=2m", ...args], input);
	return {
		readRelease() {
			const { version, info } = JSON.parse(helm("status", namespace, "-o", "json"));
			if (!Number.isSafeInteger(version) || version <= 0 || info?.status !== "deployed") unavailable();
			const revision = ["--revision", String(version)];
			const manifest = helm("get", "manifest", namespace, ...revision);
			const values = JSON.parse(helm("get", "values", namespace, ...revision, "-o", "json"));
			const policy = renderedPolicy(manifest);
			if (Boolean(policy.clusterTLS?.deployerPort) !== Boolean(values.automaticTemplatePublication?.clusterTLS?.deployerPort)) unavailable();
			return { version, info, manifest, policy, values };
		},
		get: (kind, name) => JSON.parse(kubectl(["get", kind, name, "-o", "json"])),
		patch: (kind, name, operations, dryRun) => {
			kubectl(["patch", kind, name, "--type=json", "--patch-file=/dev/stdin", ...(dryRun ? ["--dry-run=server"] : [])], JSON.stringify(operations));
		},
		wait: () => kubectl(["rollout", "status", "deployment/agent-infra-api", "--timeout=115s"]),
		readyApiPods: () => JSON.parse(kubectl(["get", "pods", "-l", "app.kubernetes.io/component=platform-api", "-o", "json"])).items
			.filter((pod: ReturnType<Cluster["readyApiPods"]>[number]) => !pod.metadata.deletionTimestamp &&
				pod.status.conditions?.some(condition => condition.type === "Ready" && condition.status === "True")),
		readPublicationCatalog: (pod, input) => {
			if (!/^agent-infra-api-[a-z0-9-]+$/u.test(pod)) unavailable();
			const script = readFileSync(new URL("./production-publication-read.ts", import.meta.url), "utf8");
			return JSON.parse(kubectl(["exec", "-i", pod, "-c", "platform-api", "--", "node", "--input-type=module-typescript", "-e", script], input));
		},
	};
}

function getTargets(resources: Resource[]): Objects {
	const selected = targets.map(([kind, name]) => {
		const items = resources.filter((item) => item.kind === kind && item.metadata?.name === name);
		if (items.length !== 1) unavailable();
		return items[0];
	});
	return [selected[0], selected[1], selected[2]];
}

function deploymentSidecar(resource: Resource) {
	const containers = resource.spec?.template?.spec.containers ?? [];
	const index = containers.findIndex((container) => container.name === sidecarName);
	const sidecar = containers[index];
	if (index < 0 || containers.filter((container) => container.name === sidecarName).length !== 1 || !sidecar.ports?.length) unavailable();
	return { index, sidecar, ports: sidecar.ports };
}

function portFields(ports: Port[]) {
	return ports.map(({name, protocol = "TCP", containerPort, port, targetPort, hostIP, hostPort, appProtocol, nodePort}) => ({name, protocol, containerPort, port, targetPort, hostIP, hostPort, appProtocol, nodePort}));
}

function expectedConfig(base: string) {
	if (!base.endsWith("}\n") || base.includes("listen 8444")) unavailable();
	return base.slice(0, -2) + listener + "}\n";
}

function closeToManifest(actual: unknown, expected: unknown): boolean {
	if (expected === null || typeof expected !== "object") return isDeepStrictEqual(actual, expected);
	if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => closeToManifest(actual[index], item));
	return typeof actual === "object" && actual !== null && Object.entries(expected).every(([key, value]) => closeToManifest((actual as Record<string, unknown>)[key], value));
}

function canonicalDefault(path: string[], value: unknown, root: any): boolean {
	const leaf = path.at(-1);
	if (path.join(".") === "spec.template.metadata.creationTimestamp") return value === null;
	if (path[0] === "metadata" && path[1] === "namespace") return typeof value === "string" && value.length > 0;
	if (path[0] === "metadata" && path[1] === "annotations") {
		if (path[2] === "meta.helm.sh/release-name") return value === namespace;
		if (path[2] === "meta.helm.sh/release-namespace") return value === namespace || value === "agent-infra-helm-history";
		if (path[2] === "deployment.kubernetes.io/revision") return typeof value === "string" && /^[1-9]\d*$/u.test(value);
	}
	if (["clusterIP", "clusterIPs", "ipFamilies"].includes(leaf ?? "")) return typeof value === "string" || Array.isArray(value);
	if (leaf === "ipFamilyPolicy") return value === "SingleStack";
	if (leaf === "internalTrafficPolicy") return value === "Cluster";
	if (leaf === "sessionAffinity") return value === "None";
	if (leaf === "sessionAffinityConfig") return false;
	if (leaf === "protocol") return value === "TCP";
	if (leaf === "failureThreshold") return value === 3;
	if (leaf === "successThreshold") return value === 1;
	if (leaf === "timeoutSeconds") return value === 1;
	if (leaf === "periodSeconds") return value === 10;
	if (leaf === "scheme") return value === "HTTP";
	if (leaf === "imagePullPolicy") {
		const group = path.includes("initContainers") ? "initContainers" : "containers";
		const index = Number(path[path.indexOf(group) + 1]);
		const image = root?.spec?.template?.spec?.[group]?.[index]?.image;
		const latest = typeof image === "string" && !image.includes("@") && (!image.includes(":") || image.endsWith(":latest"));
		return latest ? value === "Always" : value === "IfNotPresent";
	}
	if (leaf === "terminationMessagePath") return value === "/dev/termination-log";
	if (leaf === "terminationMessagePolicy") return value === "File";
	if (leaf === "apiVersion") return value === "v1";
	if (leaf === "defaultMode") return value === 420;
	if (leaf === "restartPolicy") return value === "Always";
	if (leaf === "terminationGracePeriodSeconds") return value === 30;
	if (leaf === "dnsPolicy") return value === "ClusterFirst";
	if (leaf === "schedulerName") return value === "default-scheduler";
	if (leaf === "enableServiceLinks") return value === true;
	if (leaf === "preemptionPolicy") return value === "PreemptLowerPriority";
	if (leaf === "priority") return value === 0;
	if (["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace", "paused"].includes(leaf ?? "")) return value === false;
	if (leaf === "revisionHistoryLimit") return value === 10;
	if (leaf === "progressDeadlineSeconds") return value === 600;
	if (leaf === "minReadySeconds") return value === 0;
	return false;
}

function stripMissingDefaults(value: any, expected: any, path: string[] = [], root: any = value, deploymentTemplate = false) {
	if (!value || typeof value !== "object") return;
	for (const key of Object.keys(value)) {
		const next = [...path, key];
		if (!expected || !Object.hasOwn(expected, key)) {
			if (canonicalDefault(next, value[key], root)) {
				delete value[key];
				continue;
			}
			stripMissingDefaults(value[key], undefined, next, root, deploymentTemplate);
			const knownEmpty = ["resources", "securityContext"].includes(key) && (path.includes("containers") || path.includes("initContainers"));
			if ((!deploymentTemplate || knownEmpty) && value[key] && typeof value[key] === "object" && !Object.keys(value[key]).length) delete value[key];
		} else {
			stripMissingDefaults(value[key], expected?.[key], next, root, deploymentTemplate);
		}
	}
}

export function matchesDeploymentTemplate(actual: Resource, expected: Resource): boolean {
	if (!actual.spec?.template || !expected.spec?.template || actual.spec.replicas !== expected.spec.replicas ||
		!isDeepStrictEqual(actual.spec.selector, expected.spec.selector)) return false;
	const live = structuredClone(actual);
	stripMissingDefaults(live.spec!.template, expected.spec.template, ["spec", "template"], live, true);
	return isDeepStrictEqual(live.spec!.template, expected.spec.template);
}

function immutableProjection(resource: Resource, kind: string, expected?: Resource): unknown {

	const value = structuredClone(resource) as Record<string, any>;
	const metadata = value.metadata;
	for (const key of ["uid", "resourceVersion", "generation", "creationTimestamp", "managedFields"]) {
		if (metadata) delete metadata[key];
	}
	delete value.status;
	if (kind === "ConfigMap") delete value.data?.["nginx.conf"];
	if (kind === "Deployment") {
		const containers = value.spec?.template?.spec?.containers ?? [];
		const sidecar = containers.find((container: Sidecar) => container.name === sidecarName);
		if (sidecar) delete sidecar.ports;
	}
	if (kind === "Service") delete value.spec?.ports;
	stripMissingDefaults(value, expected ?? value);
	return value;
}

function compareChannel(expected: Objects, actual: Objects, recover: boolean) {
	const [config, deployment, service] = expected;
	const [liveConfig, liveDeployment, liveService] = actual;
	const configBase = config.data?.["nginx.conf"];
	const liveValue = liveConfig.data?.["nginx.conf"];
	const original = deploymentSidecar(deployment);
	const live = deploymentSidecar(liveDeployment);
	const baseServicePorts = service.spec?.ports;
	const liveServicePorts = liveService.spec?.ports;
	if (typeof configBase !== "string" || typeof liveValue !== "string" || !baseServicePorts?.length || !liveServicePorts?.length ||
		service.spec?.type !== "ClusterIP" || liveService.spec?.type !== "ClusterIP" ||
		!isDeepStrictEqual(liveService.spec?.selector, service.spec?.selector) ||
		!closeToManifest({...live.sidecar, ports: live.ports.slice(0, original.ports.length)}, original.sidecar)) unavailable();
	const expectedProxy = recover ? expectedConfig(configBase) : configBase;
	const expectedApiPorts = recover ? [...original.ports, sidecarPort] : original.ports;
	const expectedSvcPorts = recover ? [...baseServicePorts, servicePort] : baseServicePorts;
	const samePorts = (left: Port[], right: Port[]) => isDeepStrictEqual(portFields(left), portFields(right));
	const wanted = [liveValue === expectedProxy, samePorts(live.ports, expectedApiPorts), samePorts(liveServicePorts, expectedSvcPorts)];
	const unchanged = [liveValue === configBase, samePorts(live.ports, original.ports), samePorts(liveServicePorts, baseServicePorts)];
	if (wanted.some((matches, index) => !matches && !unchanged[index]) ||
		!isDeepStrictEqual(immutableProjection(liveConfig, "ConfigMap", config), immutableProjection(config, "ConfigMap")) ||
		!isDeepStrictEqual(immutableProjection(liveDeployment, "Deployment", deployment), immutableProjection(deployment, "Deployment")) ||
		!isDeepStrictEqual(immutableProjection(liveService, "Service", service), immutableProjection(service, "Service"))) {
		unavailable();
	}
	return {
		wanted,
		delta: [
			{ op: "replace", path: "/data/nginx.conf", value: expectedProxy },
			{ op: "add", path: "/spec/template/spec/containers/" + live.index + "/ports/-", value: sidecarPort },
			{ op: "add", path: "/spec/ports/-", value: servicePort },
		] satisfies Patch[],
	};
}

function readChannel(cluster: Cluster, release: Release) {
	const expected = getTargets(parseAllDocuments(release.manifest, {logLevel: "silent"}).map((doc) => doc.toJSON()).filter(Boolean));
	const actual = getTargets(targets.map(([kind, name]) => cluster.get(kind, name)));
	if (actual.some((object) => object.metadata.namespace !== namespace)) unavailable();
	const config = expected[0].data?.["nginx.conf"];
	const flags = [
		config?.includes("listen 8444 ssl;"),
		deploymentSidecar(expected[1]).ports.some((port) => port.name === sidecarPort.name),
		expected[2].spec?.ports?.some((port) => port.port === servicePort.port),
	];
	const declared = release.policy.clusterTLS?.deployerPort === true;
	if (flags.some((present) => Boolean(present) !== declared)) unavailable();
	return { expected, actual, declared };
}

export function publicationChannel(cluster: Cluster, release: Release, allowLegacy: boolean) {
	const { expected, actual, declared } = readChannel(cluster, release);
	if (declared) {
		if (!compareChannel(expected, actual, false).wanted.every(Boolean)) unavailable();
		return "tls";
	}
	const comparison = compareChannel(expected, actual, true);
	if (comparison.wanted.every(Boolean) && /^Rollback to [1-9]\d*$/u.test(release.info.description ?? "")) return "tls";
	if (allowLegacy && comparison.wanted.every((present) => !present)) return "legacy";
	return unavailable();
}

export function recoverPublicationChannel(cluster: Cluster, revision: number) {
	const read = () => {
		const release = cluster.readRelease();
		if (release.version !== revision || release.info.status !== "deployed" ||
			!/^Rollback to [1-9]\d*$/u.test(release.info.description ?? "")) unavailable();
		const { expected, actual, declared } = readChannel(cluster, release);
		if (declared) unavailable();
		return { actual, ...compareChannel(expected, actual, true) };
	};
	const pending: Array<{ kind: string; name: string; patch: Patch[] }> = [];
	for (let index = 0; index < targets.length; index++) {
		const { actual, wanted, delta } = read();
		if (!wanted[index]) {
			const { uid, resourceVersion } = actual[index].metadata;
			if (!uid || !resourceVersion) unavailable();
			const [kind, name] = targets[index];
			const patch: Patch[] = [
				{ op: "test", path: "/metadata/uid", value: uid },
				{ op: "test", path: "/metadata/resourceVersion", value: resourceVersion },
				delta[index],
			];
			cluster.patch(kind, name, patch, true);
			if (cluster.readRelease().version !== revision) unavailable();
			pending.push({ kind, name, patch });
		}
	}
	for (const { kind, name, patch } of pending) {
		cluster.patch(kind, name, patch, false);
		if (kind === "Deployment") cluster.wait();
	}
	if (!read().wanted.every(Boolean)) unavailable();
}

export function publicationMaterial(cluster: Cluster, release: Release) {
	const { policy } = release;
	const ref = policy.secretRef;
	const caRef = policy.clusterTLS?.caConfigMapName;
	const valid = (name: string | undefined) => name && /^[a-z0-9][a-z0-9.-]{0,252}$/u.test(name);
	if (!policy.enabled || policy.origin !== deployedOrigin || !ref || !valid(ref.name) ||
		!caRef || !valid(caRef) || !/^[A-Za-z0-9._-]{1,253}$/u.test(ref.key)) unavailable();
	const ca = cluster.get("ConfigMap", caRef).data?.["ca.crt"];
	if (!ca?.includes("-----BEGIN CERTIFICATE-----")) unavailable();
	return {
		ca,
		async readAuthority() {
			const encoded = cluster.get("Secret", ref.name).data?.[ref.key];
			if (!encoded) unavailable();
			return Buffer.from(encoded, "base64").toString("utf8");
		},
	};
}
