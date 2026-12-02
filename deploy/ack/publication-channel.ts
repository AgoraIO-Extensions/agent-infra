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

type Port = { name: string; protocol?: string; containerPort?: number; port?: number; targetPort?: string };
type Sidecar = { name: string; image?: string; ports?: Port[] };
type Resource = {
	kind: string;
	metadata: { name: string; namespace?: string; uid?: string; resourceVersion?: string };
	data?: Record<string, string>;
	spec?: { type?: string; selector?: Record<string, string>; ports?: Port[]; template?: { spec: { containers: Sidecar[] } } };
};
type Release = { version: number; info: { status: string; description?: string }; manifest: string; policy: ReturnType<typeof renderedPolicy>; values: unknown };
type Objects = [Resource, Resource, Resource];
type Patch = { op: "test" | "add" | "replace"; path: string; value: string | Port };
type Cluster = {
	readRelease: () => Release;
	get: (kind: string, name: string) => Resource;
	patch: (kind: string, name: string, operations: Patch[], dryRun: boolean) => void;
	wait: () => void;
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
	return ports.map(({name, protocol = "TCP", port, targetPort, containerPort}) => ({name, protocol, port, targetPort, containerPort}));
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

const serverDefaults: Record<string, string[][]> = {
	ConfigMap: [
		["metadata", "namespace"], ["metadata", "annotations", "meta.helm.sh/release-name"],
		["metadata", "annotations", "meta.helm.sh/release-namespace"],
	],
	Service: [
		["metadata", "namespace"], ["metadata", "annotations", "meta.helm.sh/release-name"],
		["metadata", "annotations", "meta.helm.sh/release-namespace"],
		["spec", "clusterIP"], ["spec", "clusterIPs"], ["spec", "ipFamilies"],
		["spec", "ipFamilyPolicy"], ["spec", "internalTrafficPolicy"],
		["spec", "sessionAffinity"], ["spec", "sessionAffinityConfig"], ["spec", "ports", "0", "protocol"],
	],
	Deployment: [
		["metadata", "namespace"], ["metadata", "annotations", "meta.helm.sh/release-name"],
		["metadata", "annotations", "meta.helm.sh/release-namespace"], ["metadata", "annotations", "deployment.kubernetes.io/revision"],
		["spec", "revisionHistoryLimit"], ["spec", "progressDeadlineSeconds"],
		["spec", "minReadySeconds"], ["spec", "paused"],
		["spec", "template", "spec", "restartPolicy"],
		["spec", "template", "spec", "terminationGracePeriodSeconds"],
		["spec", "template", "spec", "dnsPolicy"],
		["spec", "template", "spec", "schedulerName"],
		["spec", "template", "spec", "enableServiceLinks"],
		["spec", "template", "spec", "preemptionPolicy"],
		["spec", "template", "spec", "priority"], ["spec", "template", "spec", "hostNetwork"],
		["spec", "template", "spec", "hostPID"], ["spec", "template", "spec", "hostIPC"],
		["spec", "template", "spec", "shareProcessNamespace"],
		["spec", "template", "spec", "containers", "0", "imagePullPolicy"],
		["spec", "template", "spec", "containers", "0", "terminationMessagePath"],
		["spec", "template", "spec", "containers", "0", "terminationMessagePolicy"],
		["spec", "template", "spec", "containers", "1", "imagePullPolicy"],
		["spec", "template", "spec", "containers", "1", "terminationMessagePath"],
		["spec", "template", "spec", "containers", "1", "terminationMessagePolicy"],
	],
};

for (const index of [0, 1]) {
	for (const key of ["failureThreshold", "successThreshold", "timeoutSeconds"]) {
		serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "readinessProbe", key]);
		serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "livenessProbe", key]);
	}
	serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "readinessProbe", "periodSeconds"]);
	for (const probe of ["readinessProbe", "livenessProbe"])
		serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), probe, "httpGet", "scheme"]);
	serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "terminationMessagePath"]);
	serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "terminationMessagePolicy"]);
	serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "ports", "0", "protocol"]);
	serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "imagePullPolicy"]);
	serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "env", "21", "valueFrom", "fieldRef", "apiVersion"]);
	serverDefaults.Deployment.push(["spec", "template", "spec", "containers", String(index), "env", "24", "valueFrom", "fieldRef", "apiVersion"]);
}
for (const index of [0, 1]) {
	for (const key of ["imagePullPolicy", "terminationMessagePath", "terminationMessagePolicy"])
		serverDefaults.Deployment.push(["spec", "template", "spec", "initContainers", String(index), key]);
}
for (let index = 0; index < 20; index++) {
	for (const type of ["configMap", "secret", "projected"])
		serverDefaults.Deployment.push(["spec", "template", "spec", "volumes", String(index), type, "defaultMode"]);
}

function hasPath(value: unknown, path: string[]) {
	let current = value as Record<string, any> | undefined;
	for (const key of path) {
		if (!current || !Object.hasOwn(current, key)) return false;
		current = current[key];
	}
	return true;
}

function deletePath(value: unknown, path: string[]) {
	const parent = path.slice(0, -1).reduce((current: any, key) => current?.[key], value as any);
	if (parent) delete parent[path.at(-1)!];
}

function valueAt(value: unknown, path: string[]) {
	return path.reduce((current: any, key) => current?.[key], value as any);
}

function canonicalDefault(path: string[], value: unknown): boolean {
	const leaf = path.at(-1);
	if (path[0] === "metadata" && path[1] === "namespace") return typeof value === "string" && value.length > 0;
	if (path[0] === "metadata" && path[1] === "annotations") {
		if (path[2] === "meta.helm.sh/release-name") return value === namespace;
		if (path[2] === "meta.helm.sh/release-namespace") return value === namespace;
		if (path[2] === "deployment.kubernetes.io/revision") return typeof value === "string" && /^[1-9]\d*$/u.test(value);
	}
	if (["clusterIP", "clusterIPs", "ipFamilies"].includes(leaf ?? "")) return typeof value === "string" || Array.isArray(value);
	if (leaf === "ipFamilyPolicy") return value === "SingleStack" || value === "RequireDualStack";
	if (leaf === "internalTrafficPolicy") return value === "Cluster" || value === "Local";
	if (leaf === "sessionAffinity") return value === "None" || value === "ClientIP";
	if (leaf === "sessionAffinityConfig") return typeof value === "object" && value !== null;
	if (leaf === "protocol") return value === "TCP" || value === "UDP" || value === "SCTP";
	if (leaf === "failureThreshold") return value === 3;
	if (leaf === "successThreshold") return value === 1;
	if (leaf === "timeoutSeconds" || leaf === "periodSeconds") return value === 1 || value === 10;
	if (leaf === "scheme") return value === "HTTP" || value === "HTTPS";
	if (leaf === "imagePullPolicy") return value === "Always" || value === "IfNotPresent";
	if (leaf === "terminationMessagePath") return value === "/dev/termination-log";
	if (leaf === "terminationMessagePolicy") return value === "File";
	if (leaf === "apiVersion") return value === "v1";
	if (leaf === "defaultMode") return value === 420;
	if (leaf === "restartPolicy") return value === "Always";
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
	for (const path of serverDefaults[kind] ?? []) {
		if (expected && !hasPath(expected, path)) {
			if (!hasPath(value, path)) continue;
			if (!canonicalDefault(path, valueAt(value, path))) unavailable();
			deletePath(value, path);
		}
	}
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
		!isDeepStrictEqual(immutableProjection(liveService, "Service", service), immutableProjection(service, "Service"))) unavailable();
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
