import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { configurationMount } from "./configuration-source-preflight.ts";
import { decodeHelmRelease } from "./copy-helm-history.ts";
import { oidcKubeconfig } from "./github-oidc-credential.ts";
import { assertTarget } from "./isolated-maintenance.ts";
import { assemblyCreateGuard, assemblyCreateGuardName, assemblyWriter, assertAssemblyCreateGuard } from "./isolated-publication-admission.ts";
import { matchesManagedResource, verifyManagedReleaseObjects } from "./isolated-publication-drift.ts";
import { assemblyExecutor, AssemblyPlanError, assemblyPlanReference, assemblyWorkflow, executorReceipt, githubAssemblyEvidence,
	readAssemblyPlan, type ReadAssemblyEvidence } from "./isolated-publication-plan.ts";
import { renderedPolicy } from "./template-publication-deploy.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const revision = 29;
const originalReleaseHash = "7baaeb3d67845414f5da57b38500a8cddda18855d9fec51eb6b131cf56ddcd6f";
const appSource = "822f676d592daec87c3e6613468d32023e972353";
const imageMirror = "hub.agoralab.co/server/eep/agent-infra/";
const originalCodex = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:47e821c9342c429f1198b509cc48c833686392f4be12175ed05b6b4c1919df6f";
const runtimeRepository = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-host";
const runtimeDigest = "sha256:b9a23f5d9fc8c386f399da598f55183e867d4a4df39a68f3bc747674063a6183";
const candidateDigest = "sha256:fabcbe519716b1a825a3b1c3d7612c5b8a67913abee0959f02151448937deef3";
const loginOrigin = "https://localhost:18451";
const controlHost = "agent-infra-template-publication." + namespace + ".svc";
const controlOrigin = "https://" + controlHost;
const helmVersion = "v3.18.5";
const assemblySecret = "ack4405-publication-assembly";
const authoritySecret = "ack4405-publication-authority";
const authorityKey = "publications.json";
const issuer = "ack4405-publication";
const principal = "ack4405-codex-publisher";
const tlsSecret = "ack4405-publication-tls";
const caMap = "ack4405-publication-ca";
const clusterCa = "/etc/agent-infra/kube-ca/ca.crt";
const publicationIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

// Official amd64 artifacts from image-publication run 46335169574/1.
const assemblyDeployments = ["agent-infra-api", "agent-infra-worker", "agent-infra-web"] as const;
const workloads = [
	["agent-infra-api", "platform-api", "0b05582eb54efae057e2070e915a3d31e39fa23937a4225ca7d5b5cd84d93058"],
	["agent-infra-worker", "platform-worker", "408419ad4ee953d29f7849024c92517ff5d81d8185e236740c2162acc6456194"],
	["agent-infra-web", "web", "15b9b341cfba971c53946a6e34a407d456cf10bde319c8a309199b9618f4c0a0"],
	["agent-infra-directory", "enterprise-directory-sync", "81bd6b32f848ec2b751e80a456a21684126d97630932982f3a3ae5e49a4404b9"],
] as const;

type Resource = Record<string, any>;
class AssemblyError extends Error {}
function requireAssembly(value: unknown, code: string): asserts value {
	if (!value) throw new AssemblyError("ACK_4405_PUBLICATION_" + code);
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const lines = (manifest: string) => parseAllDocuments(manifest).map((doc) => {
	requireAssembly(doc.errors.length === 0, "MANIFEST_INVALID");
	return doc.toJSON() as Resource | null;
}).filter((doc): doc is Resource => doc !== null);
const historyName = (number: number) => "sh.helm.release.v1." + release + ".v" + number;

export function assertAssemblySource(env: NodeJS.ProcessEnv) {
	requireAssembly(env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === repository + "/" + assemblyWorkflow + "@refs/heads/main" &&
		/^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? ""), "UNTRUSTED_SOURCE");
}

export function assemblyValues(original: Resource, publicationId: string) {
	const current = original.automaticTemplatePublication;
	requireAssembly(original.publicOrigin === loginOrigin && original.ingress?.enabled === false &&
		(original.workloadNamespace === undefined || original.workloadNamespace === "" || original.workloadNamespace === namespace) &&
		!current?.enabled && Object.keys(current?.publicationIds ?? {}).length === 0 &&
		!current?.bootstrapPrepareIds && !original.isolatedPublicationAdminId && !original.publicationAdminIngress &&
		publicationIdPattern.test(publicationId), "BASELINE_VALUES");
	const desired = structuredClone(original);
	desired.images.runtimeHost.digest = runtimeDigest;
	desired.automaticTemplatePublication = {
		enabled: true, publicationIds: {}, origin: controlOrigin,
		secretRef: { name: authoritySecret, key: authorityKey },
		clusterTLS: { serverSecretName: tlsSecret, caConfigMapName: caMap },
	};
	desired.isolatedPublicationAdminId = publicationId;
	return desired;
}

function keyOf(resource: Resource) {
	return [resource.apiVersion, resource.kind, resource.metadata.namespace ?? "", resource.metadata.name].join("/");
}

export function renderedHash(manifest: string) {
	return hash(JSON.stringify(lines(manifest).sort((a, b) => keyOf(a).localeCompare(keyOf(b)))));
}

function publicationResource(resource: Resource) {
	const { kind, metadata } = resource;
	if (![undefined, namespace].includes(metadata.namespace)) return false;
	if (Object.keys(metadata).some((key) => !["name", "namespace", "labels"].includes(key)) ||
		!isDeepStrictEqual(metadata.labels, { "app.kubernetes.io/name": "agent-infra", "app.kubernetes.io/managed-by": "Helm" })) return false;
	if (kind === "Service" && metadata.name === "agent-infra-template-publication") {
		return Object.keys(resource).length === 4 && isDeepStrictEqual(resource.spec, {
			type: "ClusterIP", selector: { "app.kubernetes.io/name": "agent-infra", "app.kubernetes.io/component": "platform-api" },
			ports: [{ name: "https", port: 443, targetPort: "publication-tls" }],
		});
	}
	if (kind !== "ConfigMap") return false;
	const proxy = metadata.name === "agent-infra-publication-proxy";
	const admin = /^agent-infra-publication-admin-[a-f0-9]{12}$/u.test(metadata.name);
	return ((proxy && Object.keys(resource).length === 4) || (admin && Object.keys(resource).length === 5 && resource.immutable === true)) &&
		Object.keys(resource.data ?? {}).length === 1 && typeof resource.data[proxy ? "nginx.conf" : "admin.conf"] === "string";
}

function configurationResource(resource: Resource) {
	return resource.kind === "Secret" && [namespace, undefined].includes(resource.metadata.namespace) &&
		/^ack4519-(api|worker)-configuration-[a-z0-9-]+-[a-f0-9]{10}$/u.test(resource.metadata.name) &&
		["platform-api", "platform-worker"].includes(resource.metadata.labels?.["app.kubernetes.io/component"]) &&
		resource.immutable === true;
}

function deploymentOutsidePublication(resource: Resource) {
	const copy = structuredClone(resource);
	const pod = copy.spec.template.spec;
	const deploymentName = copy.metadata.name;
	const api = deploymentName === "agent-infra-api";
	const worker = deploymentName === "agent-infra-worker";
	const configVolume = api ? "api-configuration" : "worker-configuration";
	const publicationNames = api
		? ["publication-ca", "template-publication", "publication-server", "publication-proxy", "publication-tmp"]
		: worker ? ["publication-ca", "template-publication"] : ["nginx-config", "publication-admin"];
	if (api) {
		const sidecar = pod.containers.find((entry: Resource) => entry.name === "publication-tls");
		if (sidecar) {
			requireAssembly(isDeepStrictEqual(sidecar, {
				name: "publication-tls", image: imageMirror + "web@sha256:" + workloads[2][2],
				command: ["nginx", "-c", "/config/nginx.conf", "-g", "daemon off;"],
				ports: [{ name: "publication-tls", containerPort: 8443 }],
				readinessProbe: { tcpSocket: { port: "publication-tls" } },
				resources: { requests: { cpu: "5m", memory: "8Mi" }, limits: { cpu: "100m", memory: "32Mi" } },
				securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, readOnlyRootFilesystem: true },
				volumeMounts: [
					{ name: "publication-proxy", mountPath: "/config", readOnly: true },
					{ name: "publication-server", mountPath: "/server", readOnly: true },
					{ name: "publication-tmp", mountPath: "/tmp" },
				],
			}), "MANIFEST_DRIFT");
			pod.containers = pod.containers.filter((entry: Resource) => entry !== sidecar);
		}
		delete copy.metadata.annotations?.["agent-infra.agora.io/template-publication-config"];
		if (copy.metadata.annotations && !Object.keys(copy.metadata.annotations).length) delete copy.metadata.annotations;
	}
	if (pod.volumes) {
		pod.volumes = pod.volumes.filter((entry: Resource) => !publicationNames.includes(entry.name));
		if (api || worker) {
			const config = pod.volumes.find((entry: Resource) => entry.name === configVolume)?.secret;
			if (config) {
				requireAssembly(/^ack4519-(api|worker)-configuration-[a-z0-9-]+-[a-f0-9]{10}$/u.test(config.secretName), "MANIFEST_DRIFT");
				delete config.secretName;
				if (worker && config.items)
					config.items = config.items.filter((item: Resource) =>
						!isDeepStrictEqual(item, { key: "template-publication.mjs", path: "template-publication.mjs" }));
			}
		}
	}
	for (const container of pod.containers) {
		const isTarget = container.name === (api ? "platform-api" : worker ? "platform-worker" : "web");
		if (!isTarget) continue;
		if ((api || worker) && container.env) {
			container.env = container.env.filter((entry: Resource) =>
				!isDeepStrictEqual(entry, { name: "PLATFORM_PUBLICATION_CA_FILE", value: "/var/run/agent-infra/publication-ca/ca.crt" }));
			if (worker) {
				const runtime = container.env.find((entry: Resource) => entry.name === "AGENT_INFRA_RUNTIME_IMAGE_DIGEST");
				if (runtime) runtime.value = runtimeDigest;
			}
		}
		if (container.volumeMounts) container.volumeMounts = container.volumeMounts.filter((entry: Resource) =>
			!publicationNames.includes(entry.name) && !(worker && entry.name === configVolume &&
				entry.subPath === "template-publication.mjs" && entry.mountPath === "/app/dist/template-publication.mjs" && entry.readOnly === true));
	}
	return copy;
}

export function validateAssemblyDelta(previous: string, desired: string) {
	const index = (manifest: string) => {
		const resources = lines(manifest);
		const result = new Map(resources.map((resource) => [keyOf(resource), resource]));
		requireAssembly(result.size === resources.length, "MANIFEST_INVALID");
		return result;
	};
	const before = index(previous);
	const after = index(desired);
	const changed = new Set<string>();
	for (const [key, resource] of before) {
		const replacement = after.get(key);
		if (isDeepStrictEqual(resource, replacement)) continue;
		const workload = replacement && replacement.kind === "Deployment" &&
			[undefined, namespace].includes(replacement.metadata.namespace) &&
			assemblyDeployments.some((name) => name === replacement.metadata.name);
		requireAssembly(workload
			? isDeepStrictEqual(deploymentOutsidePublication(resource), deploymentOutsidePublication(replacement))
			: !replacement && configurationResource(resource), "MANIFEST_DRIFT");
		changed.add(key);
	}
	for (const [key, resource] of after) {
		if (before.has(key)) continue;
		requireAssembly(publicationResource(resource) || configurationResource(resource), "MANIFEST_DRIFT");
		changed.add(key);
	}
	return [...changed].sort();
}

const apps = "apps";
const admission = "admissionregistration.k8s.io";
const ownershipFields = ["metadata.annotations[meta.helm.sh/release-name]", "metadata.annotations[meta.helm.sh/release-namespace]"];
const incidentalPatches = [
	[apps, "StatefulSet", "statefulsets", "agent-infra-postgres", ["spec.volumeClaimTemplates"]],
	[admission, "MutatingAdmissionPolicy", "mutatingadmissionpolicies", namespace + "-session-eci", ownershipFields],
	[admission, "MutatingAdmissionPolicyBinding", "mutatingadmissionpolicybindings", namespace + "-session-eci", ownershipFields],
	[admission, "ValidatingAdmissionPolicy", "validatingadmissionpolicies", namespace + "-agent-workload-eci", ["spec.matchConstraints.resourceRules"]],
] as const;

type Access = { verb: "create" | "update" | "patch" | "delete" | "list" | "watch"; group: string;
	resource: string; namespace?: string; name?: string };
type AssemblyWrite = Omit<Access, "verb"> & { verb: "create" | "update" | "patch" | "delete"; name: string;
	purpose: "assembly" | "helm-history" | "reassertion"; fields?: readonly string[]; beforeUid?: string };

// These are the two fixed nginx configurations rendered by the assembly Chart.
const publicationProxyHash = "5e4fa8e54218960bd8b1f5e234a3987bce9b97c5db9be0401a71b4ad247c9cad";
const publicationAdminHash = "041583b378c3504a17243c60e682a63a5d866217b389893ff78e39b37be5ffd3";

function validatePublicationProjection(resources: Resource[], publicationId: string) {
	const proxy = byName(resources, "ConfigMap", "agent-infra-publication-proxy");
	const adminMaps = resources.filter((item) => item.kind === "ConfigMap" && /^agent-infra-publication-admin-[a-f0-9]{12}$/u.test(item.metadata.name));
	requireAssembly(publicationIdPattern.test(publicationId) && adminMaps.length === 1, "MANIFEST_DRIFT");
	const admin = adminMaps[0]!;
	const text = admin.data?.["admin.conf"];
	const routes = "/internal/ops/standard-template-releases/";
	requireAssembly(typeof proxy.data?.["nginx.conf"] === "string" && hash(proxy.data["nginx.conf"]) === publicationProxyHash &&
		typeof text === "string" && text.endsWith("\n"), "MANIFEST_DRIFT");
	const bound = text.split(routes + publicationId + "/");
	// Each of prepare and revoke appears in both the location and its exact request URI check.
	requireAssembly(bound.length === 5 && hash(bound.join(routes + "__PUBLICATION_ID__/")) === publicationAdminHash &&
		admin.metadata.name === "agent-infra-publication-admin-" + hash(text.slice(0, -1)).slice(0, 12), "MANIFEST_DRIFT");
	const runtimeDir = "/var/run/agent-infra/";
	const file = (key: string) => ({ key, path: key });
	const ca = { name: "publication-ca", configMap: { name: caMap, items: [file("ca.crt")] } };
	const authority = { name: "template-publication", secret: { secretName: authoritySecret, defaultMode: 288, items: [file(authorityKey)] } };
	const runtimeMounts = [
		{ name: "publication-ca", mountPath: runtimeDir + "publication-ca", readOnly: true },
		{ name: "template-publication", mountPath: runtimeDir + "template-publication", readOnly: true },
	];
	const expected = [
		{ deployment: "agent-infra-api", container: "platform-api", volumes: [ca, authority,
			{ name: "publication-server", secret: { secretName: tlsSecret, items: [file("tls.crt"), file("tls.key")] } },
			{ name: "publication-proxy", configMap: { name: proxy.metadata.name } },
			{ name: "publication-tmp", emptyDir: { sizeLimit: "8Mi" } },
		], mounts: runtimeMounts },
		{ deployment: "agent-infra-worker", container: "platform-worker", volumes: [ca, authority], mounts: [...runtimeMounts,
			{ name: "worker-configuration", mountPath: "/app/dist/template-publication.mjs", subPath: "template-publication.mjs", readOnly: true },
		] },
		{ deployment: "agent-infra-web", container: "web", volumes: [
			{ name: "nginx-config", emptyDir: {} }, { name: "publication-admin", configMap: { name: admin.metadata.name } },
		], mounts: [
			{ name: "nginx-config", mountPath: "/tmp/nginx-conf" },
			{ name: "publication-admin", mountPath: "/tmp/nginx-conf/admin.conf", subPath: "admin.conf", readOnly: true },
		] },
	];
	for (const { deployment, container, volumes, mounts } of expected) {
		const target = byName(resources, "Deployment", deployment);
		const pod = target.spec.template.spec;
		if (deployment === "agent-infra-api") requireAssembly(pod.containers.filter(({ name }: Resource) => name === "publication-tls").length === 1, "MANIFEST_DRIFT");
		const app = workloadContainer(target, container);
		const actualVolumes = pod.volumes.filter((volume: Resource) => volumes.some(({ name }) => volume.name === name));
		const actualMounts = app.volumeMounts.filter((mount: Resource) => mounts.some(({ name }) =>
			mount.name === name && (name !== "worker-configuration" || mount.subPath === "template-publication.mjs")));
		requireAssembly(actualVolumes.length === volumes.length && volumes.every((volume) => actualVolumes.some((actual: Resource) => isDeepStrictEqual(volume, actual))) &&
			actualMounts.length === mounts.length && mounts.every((mount) => actualMounts.some((actual: Resource) => isDeepStrictEqual(mount, actual))), "MANIFEST_DRIFT");
		if (deployment !== "agent-infra-web") requireAssembly(isDeepStrictEqual(app.env.filter(({ name }: Resource) => name === "PLATFORM_PUBLICATION_CA_FILE"), [
			{ name: "PLATFORM_PUBLICATION_CA_FILE", value: runtimeDir + "publication-ca/ca.crt" },
		]), "MANIFEST_DRIFT");
	}
}

function configurationName(base: string, data: Record<string, string>) {
	// The Chart hashes Go JSON of the file map. ASCII file keys and base64 values
	// have identical encodings when sorted bytewise before JSON.stringify.
	for (const [key, value] of Object.entries(data)) requireAssembly(/^[-._a-zA-Z0-9]+$/u.test(key) &&
		typeof value === "string" && Buffer.from(value, "base64").toString("base64") === value, "CONFIGURATION_DRIFT");
	const files = Object.keys(data).sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(data[key])}`);
	return `${base}-${hash(`{${files.join(",")}}`).slice(0, 10)}`;
}

function publicationConfigurationSecret(component: "api" | "worker", original: Resource, baselineValues: Resource) {
	const worker = component === "worker";
	const base = baselineValues.secrets?.[worker ? "workerConfiguration" : "apiConfiguration"];
	requireAssembly(typeof base === "string" && configurationName(base, original.data) === original.metadata.name, "CONFIGURATION_DRIFT");
	const companion = "template-publication.mjs";
	requireAssembly(!Object.hasOwn(original.data, companion), "CONFIGURATION_DRIFT");
	const wrappedWorker = worker && Boolean(baselineValues.worker?.executorInstanceStartupApprovals?.length);
	const file = wrappedWorker ? "executor-base-configuration.mjs" : "configuration.mjs";
	const previous = secretField(original, file);
	const networkSuffix = worker && !wrappedWorker && Object.hasOwn(original.data, "worker-network.mjs")
		? Buffer.concat([Buffer.from("\n"), readFileSync(new URL("./chart/files/worker-network-assertion.mjs", import.meta.url))])
		: Buffer.alloc(0);
	const end = previous.length - networkSuffix.length;
	requireAssembly(end >= 0 && previous.subarray(end).equals(networkSuffix), "CONFIGURATION_DRIFT");
	const addition = worker
		? `import {createWorkerPublicationConfiguration} from './template-publication.mjs';\nexport const automaticTemplatePublications=process.env.AGENT_INFRA_CACHE_PLAN_COLLECTOR === 'true' ? [] : await createWorkerPublicationConfiguration(${JSON.stringify(controlOrigin)},[]);`
		: "import {createApiPublicationConfiguration,createTemplatePublicationImageAuthorization} from './template-publication.mjs';\nexport const automaticTemplatePublication=createApiPublicationConfiguration();\nconst authorizeTemplatePublicationImage=createTemplatePublicationImageAuthorization([]);";
	const data = {
		...original.data,
		[file]: Buffer.concat([previous.subarray(0, end), Buffer.from(`\n${addition}\n`), networkSuffix]).toString("base64"),
		[companion]: (worker ? baselineValues.configuration?.worker?.[companion] : undefined) ||
			readFileSync(new URL("./chart/files/template-publication.mjs", import.meta.url), "base64"),
	};
	return { ...original, metadata: { ...original.metadata, name: configurationName(base, data) }, data };
}

export function assemblyWriteSet(previous: string, desired: string, live: Resource[], publicationId: string, baselineValues: Resource) {
	const before = lines(previous);
	const after = lines(desired);
	validatePublicationProjection(after, publicationId);
	const changes = new Set(validateAssemblyDelta(previous, desired));
	requireAssembly(live.every((object) => object.metadata?.labels?.["app.kubernetes.io/managed-by"] === "Helm"), "WRITE_SET_DRIFT");
	const writes: AssemblyWrite[] = [];
	function declare(verb: AssemblyWrite["verb"], group: string, resource: string, object: Resource) {
		requireAssembly(object.apiVersion === (group ? group + "/v1" : "v1") && changes.delete(keyOf(object)), "WRITE_SET_DRIFT");
		writes.push({ verb, group, resource, namespace, name: object.metadata.name, purpose: "assembly" });
	}
	for (const name of assemblyDeployments) declare("patch", apps, "deployments", byName(after, "Deployment", name));
	for (const component of ["api", "worker"] as const) {
		const mountedConfiguration = (objects: Resource[]) => {
			const deployment = byName(objects, "Deployment", "agent-infra-" + component);
			const mount = configurationMount(deployment.spec.template.spec, component);
			const secret = byName(objects, "Secret", mount.name);
			requireAssembly(configurationResource(secret) && secret.type === "Opaque" &&
				secret.metadata.labels["app.kubernetes.io/component"] === "platform-" + component, "WRITE_SET_DRIFT");
			return secret;
		};
		const prior = mountedConfiguration(before);
		const next = mountedConfiguration(after);
		requireAssembly(isDeepStrictEqual(next, publicationConfigurationSecret(component, prior, baselineValues)), "CONFIGURATION_DRIFT");
		declare("delete", "", "secrets", prior);
		declare("create", "", "secrets", next);
	}
	declare("create", "", "services", byName(after, "Service", "agent-infra-template-publication"));
	declare("create", "", "configmaps", byName(after, "ConfigMap", "agent-infra-publication-proxy"));
	const admins = after.filter((item) => item.kind === "ConfigMap" && /^agent-infra-publication-admin-[a-f0-9]{12}$/u.test(item.metadata.name));
	requireAssembly(admins.length === 1, "WRITE_SET_DRIFT");
	declare("create", "", "configmaps", admins[0]!);
	requireAssembly(changes.size === 0, "WRITE_SET_DRIFT");

	// Helm's target carries ownership metadata and native merge replaces certain arrays.
	// The pinned r29 declaration and its normalized live object must still agree.
	for (const [group, kind, resource, name, fields] of incidentalPatches) {
		const original = byName(before, kind, name);
		const observed = byName(live, kind, name);
		requireAssembly(original.apiVersion === group + "/v1" &&
			isDeepStrictEqual(original, byName(after, kind, name)) && matchesManagedResource(observed, original), "WRITE_SET_DRIFT");
		writes.push({ verb: "patch", group, resource, ...(group === apps ? { namespace } : {}),
			name, purpose: "reassertion", fields, beforeUid: observed.metadata.uid });
	}
	for (const [verb, number] of [["create", revision + 1], ["update", revision], ["update", revision + 1]] as const) {
		writes.push({ verb, group: "", resource: "secrets", namespace, name: historyName(number), purpose: "helm-history" });
	}
	return writes;
}

const accessReview = "authorization.k8s.io/v1";
export function verifyAssemblyPermissions(writes: AssemblyWrite[], review: (attributes: Access) => unknown) {
	const access: Access[] = [{ verb: "list", group: "", resource: "secrets", namespace }];
	for (const { verb, group, resource, namespace, name } of writes) {
		// The request URL for create is a collection, even when the body has metadata.name.
		const check = { verb, group, resource, namespace, ...(verb === "create" ? {} : { name }) };
		if (!access.some((entry) => isDeepStrictEqual(entry, check))) access.push(check);
	}
	for (const name of assemblyDeployments) {
		for (const verb of ["list", "watch"] as const) access.push({ verb, group: apps, resource: "deployments", namespace, name });
	}
	const failures: string[] = [];
	for (const attributes of access) {
		const result = review(attributes) as Resource | undefined;
		const { verb, group, resource, namespace, name } = attributes;
		const subject = [verb, namespace ?? "cluster", resource + (group ? "." + group : ""), name].filter(Boolean).join("/");
		if (result?.kind !== "SelfSubjectAccessReview" || result.apiVersion !== accessReview ||
			result.status?.evaluationError || typeof result.status?.allowed !== "boolean" ||
			(result.status.allowed && result.status.denied)) failures.push("unknown/" + subject);
		else if (!result.status.allowed) failures.push("denied/" + subject);
	}
	requireAssembly(failures.length === 0, "PERMISSION_CHECK_FAILED " + failures.join(","));
}

function assemblyHistoryRecord(object: Resource, number: number, status: string, code: string) {
	const { metadata } = object;
	requireAssembly(object.apiVersion === "v1" && object.kind === "Secret" && object.type === "helm.sh/release.v1" &&
		metadata?.name === historyName(number) && metadata.namespace === namespace && metadata.uid &&
		metadata.resourceVersion && !metadata.deletionTimestamp && metadata.labels?.status === status &&
		metadata.labels.name === release && metadata.labels.owner === "helm" && metadata.labels.version === String(number), code);
	const record = decodeHelmRelease(object.data.release);
	requireAssembly(record.name === release && record.namespace === namespace && record.version === number && record.info?.status === status, code);
	return record;
}

export function confirmAssemblyHistory(writes: AssemblyWrite[], originalUid: string, readHistory: (name: string) => Resource,
	isAbsent: (write: AssemblyWrite) => boolean) {
	try {
		const original = readHistory(historyName(revision));
		assemblyHistoryRecord(original, revision, "superseded", "APPLY_UNKNOWN");
		requireAssembly(original.metadata.uid === originalUid, "APPLY_UNKNOWN");
		const history = readHistory(historyName(revision + 1));
		const current = assemblyHistoryRecord(history, revision + 1, "deployed", "APPLY_UNKNOWN");
		// Native Helm logs and ignores a failed deletion during upgrade.
		for (const write of writes.filter(({ verb }) => verb === "delete")) requireAssembly(isAbsent(write), "APPLY_UNKNOWN");
		return { history, current };
	} catch {
		throw new AssemblyError("ACK_4405_PUBLICATION_APPLY_UNKNOWN");
	}
}

function secretField(object: Resource, field: string) {
	const value = object.data?.[field];
	requireAssembly(typeof value === "string" && value.length > 0, "SUPPLY_MISSING");
	const bytes = Buffer.from(value, "base64");
	requireAssembly(bytes.toString("base64") === value, "SUPPLY_INVALID");
	return bytes;
}

export function assertPublicationSupply(material: Resource | undefined, installation: string) {
	requireAssembly(material, "SUPPLY_MISSING");
	const record = material?.publications?.[0];
	const binding = record?.binding;
	const key = Buffer.from(typeof record?.keyBase64 === "string" ? record.keyBase64 : "", "base64");
	requireAssembly(material?.schemaVersion === 1 && Array.isArray(material.publications) &&
		material.publications.length === 1 && binding?.schemaVersion === 1 && binding.deploymentRef === installation &&
		publicationIdPattern.test(binding.publicationId ?? "") && binding.templateId === "codex" &&
		binding.targetImageDigest === candidateDigest && binding.expectedPreviousPublicationId === null &&
		binding.servicePrincipalRef === principal && record.issuer === issuer &&
		Array.isArray(binding.operatorIds) && binding.operatorIds.length > 0 &&
		key.length >= 32 && key.length <= 128 &&
		key.toString("base64") === record.keyBase64, "SUPPLY_INVALID");
	requireAssembly(Date.parse(binding.expiresAt) > Date.now(), "SUPPLY_EXPIRED");
	return binding;
}

function singleCa(ca: Resource) {
	const pem = ca.data?.["ca.crt"];
	requireAssembly(typeof pem === "string" &&
		/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----$/u.test(pem.trim()), "TLS_INVALID");
	return pem as string;
}

function assertCertificate(server: Resource, ca: Resource) {
	try {
		const cert = new X509Certificate(secretField(server, "tls.crt"));
		const signer = new X509Certificate(singleCa(ca));
		const key = createPrivateKey(secretField(server, "tls.key"));
		const valid = (item: X509Certificate) => Date.parse(item.validFrom) < Date.now() && Date.parse(item.validTo) > Date.now();
		requireAssembly(server.type === "kubernetes.io/tls" && !cert.ca && signer.ca &&
			cert.checkHost(controlHost, { subject: "never", wildcards: false }) &&
			cert.checkIssued(signer) && cert.verify(signer.publicKey) &&
			cert.checkPrivateKey(key) && valid(cert) && valid(signer), "TLS_INVALID");
	} catch {
		throw new AssemblyError("ACK_4405_PUBLICATION_TLS_INVALID");
	}
}

function byName(resources: Resource[], kind: string, name: string) {
	const matches = resources.filter((resource) => resource.kind === kind && resource.metadata.name === name);
	requireAssembly(matches.length === 1, "MANIFEST_INVALID");
	return matches[0]!;
}

function workloadContainer(resource: Resource, name: string) {
	const containerName = name === "enterprise-directory-sync" ? "directory" : name;
	const matches = resource.spec?.template?.spec?.containers?.filter((container: Resource) => container.name === containerName);
	requireAssembly(matches?.length === 1, "WORKLOAD_DRIFT");
	return matches[0] as Resource;
}

function assertWorkloadImages(resources: Resource[], corrected: boolean) {
	for (const [name, component, digest] of workloads) {
		const container = workloadContainer(byName(resources, "Deployment", name), component);
		requireAssembly(container.image === imageMirror + component + "@sha256:" + digest, "IMAGE_SOURCE_MISMATCH");
		if (component !== "platform-worker") continue;
		const values = (key: string) => container.env?.filter((entry: Resource) => entry.name === key).map((entry: Resource) => entry.value);
		requireAssembly(!container.envFrom?.length &&
			isDeepStrictEqual(values("AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY"), [runtimeRepository]) &&
			isDeepStrictEqual(values("AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE"), [originalCodex]) &&
			(!corrected || isDeepStrictEqual(values("AGENT_INFRA_RUNTIME_IMAGE_DIGEST"), [runtimeDigest])), "IMAGE_SOURCE_MISMATCH");
	}
}

export function verifyBaselineResources(manifest: string, read: (names: string[]) => Resource[]) {
	const declared = lines(manifest);
	requireAssembly(declared.length > 0, "MANIFEST_INVALID");
	const worker = workloadContainer(byName(declared, "Deployment", "agent-infra-worker"), "platform-worker");
	worker.env.find((entry: Resource) => entry.name === "AGENT_INFRA_RUNTIME_IMAGE_DIGEST").value = runtimeDigest;
	try { return verifyManagedReleaseObjects(declared, read); }
	catch (error) {
		requireAssembly(false, error instanceof Error && error.message === "ACK_4405_BASELINE_OBJECT_MISSING"
			? "BASELINE_OBJECT_MISSING" : "BASELINE_OBJECT_DRIFT");
	}
}

export function applyApprovedPlan<T>(approved: string, plan: string, original: string, authorize: () => void, reread: () => string, upgrade: () => T) {
	requireAssembly(approved === plan, "PLAN_NOT_APPROVED");
	authorize();
	requireAssembly(original === reread(), "PLAN_DRIFT");
	return upgrade();
}

function execute(binary: string, args: string[], input?: string, timeout = 50_000) {
	const env = { ...process.env };
	delete env.GH_TOKEN;
	if (binary === "helm") {
		for (const key of Object.keys(env)) if (key.startsWith("HELM_KUBE")) delete env[key];
		env.HELM_DRIVER = "secret";
	}
	const result = spawnSync(binary, args, {
		env,
		input, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
	});
	return result;
}

function output(result: ReturnType<typeof execute>, code: string) {
	requireAssembly(result.status === 0, code);
	return result.stdout;
}

function namedReader(kube: (args: string[]) => ReturnType<typeof execute>) {
	return (kind: string, name: string, namespaced = true, missingCode?: string) => {
		const result = kube(["get", kind, name, "-o", "json"]);
		if (missingCode && result.status === 1 && result.stderr.startsWith("Error from server (NotFound):"))
			throw new AssemblyError("ACK_4405_PUBLICATION_" + missingCode);
		const object: Resource = JSON.parse(output(result, "READ_UNAVAILABLE"));
		requireAssembly(object.metadata?.name === name && (!namespaced || object.metadata.namespace === namespace) &&
			object.metadata.uid && object.metadata.resourceVersion && !object.metadata.deletionTimestamp, "TARGET_DRIFT");
		return object;
	};
}

function readAuthority(get: ReturnType<typeof namedReader>, baselineReleaseHash = originalReleaseHash) {
	const settingsSecret = get("secret", assemblySecret, true, "SUPPLY_MISSING");
	const settings = JSON.parse(secretField(settingsSecret, "assembly.json").toString("utf8"));
	requireAssembly(settings.schemaVersion === 1 && settings.release === release && settings.appSource === appSource &&
		settings.baselineRevision === revision && settings.releaseSha256 === baselineReleaseHash, "BASELINE_INPUT");
	const cluster = get("namespace", "kube-system", false);
	const installed = get("namespace", namespace, false);
	try {
		assertTarget(settings.target, appSource, cluster, installed);
	} catch {
		throw new AssemblyError("ACK_4405_PUBLICATION_TARGET_MISMATCH");
	}
	const authority = get("secret", authoritySecret, true, "SUPPLY_MISSING");
	const ca = get("configmap", caMap, true, "TLS_MISSING");
	const bytes = secretField(authority, authorityKey);
	const binding = assertPublicationSupply(JSON.parse(bytes.toString("utf8")), settings.target.installationId);
	return { settings, binding, bytes, ca, objects: [settingsSecret, authority, ca] };
}

export function statusOverPortForward(publicationId: string, ca: string, port: number, request: Request): Promise<Response> {
	const path = "/internal/ops/standard-template-releases/" + publicationId + "/status-automatic";
	requireAssembly(publicationIdPattern.test(publicationId) && request.url === controlOrigin + path &&
		request.method === "GET" && typeof ca === "string" && ca.length > 0, "STATUS_ROUTE_MISMATCH");
	return new Promise((resolve, reject) => {
		const signature = request.headers.get("x-platform-template-publication");
		requireAssembly(signature, "STATUS_FORBIDDEN");
		const call = httpsRequest({
			hostname: "127.0.0.1", port, servername: controlHost, ca, path, rejectUnauthorized: true,
			method: "GET", signal: request.signal, agent: false,
			headers: { Host: controlHost, "x-platform-template-publication": signature },
		}, (incoming) => {
			const chunks: Buffer[] = [];
			let size = 0;
			incoming.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > 1_048_576) {
					call.destroy(new AssemblyError("ACK_4405_PUBLICATION_STATUS_UNKNOWN"));
					return;
				}
				chunks.push(chunk);
			});
			incoming.on("error", reject);
			incoming.on("end", () => {
				const code = incoming.statusCode ?? 502;
				resolve(new Response(code === 200 ? Buffer.concat(chunks) : null, { status: code < 200 ? 502 : code }));
			});
		});
		call.on("error", reject);
		call.end();
	});
}

async function localStatus(kubeconfig: string) {
	requireAssembly(isAbsolute(kubeconfig) && process.argv.length === 4, "COMMAND_INVALID");
	const get = namedReader((args) => execute("kubectl", [
		"--kubeconfig", kubeconfig, "-n", namespace, "--request-timeout=30s", ...args,
	]));
	const supply = readAuthority(get);
	const [{ createApiPublicationConfiguration }, { createTemplatePublicationServiceTransportV1 }, { TemplatePublicationStatusV1Schema }] =
		await Promise.all([
			import("./chart/files/template-publication.mjs"),
			import("@agent-infra/platform-core"),
			import("@agent-infra/contracts/pilot"),
		]);
	const config = createApiPublicationConfiguration(undefined, async () => supply.bytes);
	const id = supply.binding.publicationId;
	const ca = singleCa(supply.ca);
	const material = await config.serviceAuthentication.currentKey(id).catch(() => {
		throw new AssemblyError("ACK_4405_PUBLICATION_SUPPLY_INVALID");
	});
	const transport = createTemplatePublicationServiceTransportV1({
		currentKey: async () => material,
		fetch: (request: Request) => statusOverPortForward(id, ca, 18453, request),
	});
	const response = await transport.request(new Request(
		controlOrigin + "/internal/ops/standard-template-releases/" + id + "/status-automatic",
		{ method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000) },
	)).catch(() => { throw new AssemblyError("ACK_4405_PUBLICATION_STATUS_UNKNOWN"); });
	requireAssembly(response.status === 200,
		response.status === 403 ? "STATUS_FORBIDDEN" : response.status === 404 ? "STATUS_NOT_FOUND" : "STATUS_UNKNOWN");
	const status = TemplatePublicationStatusV1Schema.safeParse(await response.json().catch(() => null));
	requireAssembly(status.success && status.data.publicationId === id, "STATUS_UNKNOWN");
	console.log(JSON.stringify({ publicationId: id, status: status.data.status, counts: status.data.counts }));
}

export async function runAssemblyOperation(kubeconfig: string, env: NodeJS.ProcessEnv, baselineReleaseHash: string,
	executorTree: string, readEvidence: ReadAssemblyEvidence = githubAssemblyEvidence(env.GH_TOKEN)) {
	assertAssemblySource(env);
	const executor = assemblyExecutor(env, executorTree);
	const operation = env.ACK_4405_PUBLICATION_COMMAND;
	const approved = env.ACK_4405_PUBLICATION_PLAN ?? "";
	const planRun = env.ACK_4405_PUBLICATION_PLAN_RUN ?? "";
	requireAssembly(operation === "apply" ? digestPattern.test(approved) && (!planRun || assemblyPlanReference.test(planRun)) :
		operation === "plan" && approved === "" && planRun === "", "COMMAND_INVALID");
	const originalPlan = operation === "apply" ? await readAssemblyPlan(planRun, approved, executor, env, readEvidence) : undefined;
	const scope = ["--kubeconfig", kubeconfig, "-n", namespace];
	const kube = (args: string[], input?: string) => execute("kubectl", [...scope, "--request-timeout=30s", ...args], input);
	const get = namedReader(kube);
	const readSupply = () => {
		const authority = readAuthority(get, baselineReleaseHash);
		const tls = get("secret", tlsSecret, true, "TLS_MISSING");
		assertCertificate(tls, authority.ca);
		return { ...authority, objects: [...authority.objects, tls] };
	};
	const supply = readSupply();
	const { createApiPublicationConfiguration } = await import("./chart/files/template-publication.mjs");
	const config = createApiPublicationConfiguration(undefined, async () => supply.bytes);
	await config.serviceAuthentication.currentKey(supply.binding.publicationId).catch(() => {
		throw new AssemblyError("ACK_4405_PUBLICATION_SUPPLY_INVALID");
	});

	const isAbsent = ({ resource, name }: AssemblyWrite) => {
		const result = kube(["get", resource, name, "-o", "name"]);
		return result.status === 1 && !result.stdout?.trim() &&
			result.stderr?.trim() === `Error from server (NotFound): ${resource} "${name}" not found`;
	};
	const readBaseline = (material: typeof supply) => {
		const source = get("secret", historyName(revision));
		requireAssembly(hash(source.data?.release ?? "") === baselineReleaseHash, "BASELINE_RELEASE");
		const record = assemblyHistoryRecord(source, revision, "deployed", "BASELINE_RELEASE");
		// Bind the latest history and exclude a higher revision even if v30 is absent.
		const history: Resource[] = JSON.parse(output(kube(["get", "secrets", "-l", "owner=helm,name=" + release, "-o", "json"]),
			"HISTORY_UNAVAILABLE")).items;
		requireAssembly(Array.isArray(history) && history.filter((row) => row.metadata.name === historyName(revision) &&
			row.metadata.uid === source.metadata.uid && row.metadata.resourceVersion === source.metadata.resourceVersion).length === 1 &&
			history.every((row) => {
				const { metadata } = row;
				const version = metadata.labels?.version ?? "";
				return row.type === "helm.sh/release.v1" && metadata.labels?.owner === "helm" && metadata.labels?.name === release &&
					/^[1-9][0-9]*$/u.test(version) && Number(version) <= revision && metadata.name === historyName(Number(version)) &&
					metadata.namespace === namespace && metadata.uid && metadata.resourceVersion && !metadata.deletionTimestamp;
			}), "SUCCESSOR_NOT_CONFIRMED_ABSENT");
		assertWorkloadImages(lines(record.manifest), false);
		const installed = verifyBaselineResources(record.manifest, (names) => {
			const batch = JSON.parse(output(kube(["get", ...names, "-o", "json"]), "BASELINE_OBJECT_UNAVAILABLE"));
			return batch.items;
		});
		assertWorkloadImages(installed, true);
		const pvcName = material.settings.pvc?.name;
		requireAssembly(typeof pvcName === "string" && /^[a-z0-9][-a-z0-9.]{0,252}$/u.test(pvcName), "PVC_DRIFT");
		const pvc = get("pvc", pvcName);
		requireAssembly(pvc.metadata.uid === material.settings.pvc?.uid && pvc.status?.phase === "Bound", "PVC_DRIFT");
		return { record, pvc, installed, historyUid: source.metadata.uid, objects: [...history.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name)), ...installed, pvc] };
	};

	const baseline = readBaseline(supply);
	requireAssembly(output(execute("helm", ["version", "--template", "{{.Version}}"]), "HELM_VERSION_UNVERIFIED") === helmVersion,
		"HELM_VERSION_UNVERIFIED");
	const desired = assemblyValues(baseline.record.config, supply.binding.publicationId);
	const values = JSON.stringify(desired);
	const chart = fileURLToPath(new URL("chart", import.meta.url));
	const upgrade = ["upgrade", release, chart, ...scope, "--reset-values", "--no-hooks", "--history-max", "0", "-f", "-", "-o", "json"];
	const prepared = JSON.parse(output(execute("helm", [...upgrade, "--dry-run=server"], values), "PLAN_REJECTED"));
	requireAssembly(prepared.name === release && prepared.namespace === namespace && prepared.version === revision + 1, "BASELINE_RELEASE");
	const writes = assemblyWriteSet(baseline.record.manifest, prepared.manifest, baseline.installed, supply.binding.publicationId, baseline.record.config);
	const creates = writes.filter(({ verb }) => verb === "create");
	const checkAbsent = () => {
		for (const write of creates) {
			const code = write.purpose === "helm-history" ? "SUCCESSOR_NOT_CONFIRMED_ABSENT" : "CREATE_TARGET_NOT_CONFIRMED_ABSENT";
			requireAssembly(isAbsent(write), code + " " + write.resource + "/" + write.name);
		}
	};
	checkAbsent();
	requireAssembly(isDeepStrictEqual(renderedPolicy(prepared.manifest), desired.automaticTemplatePublication), "MANIFEST_POLICY_DRIFT");
	assertWorkloadImages(lines(prepared.manifest), true);
	const snapshot = (material: typeof supply, source: typeof baseline) => {
		const stamps = (objects: Resource[]) => objects.map((object) => [keyOf(object), object.metadata.uid, object.metadata.resourceVersion]);
		return JSON.stringify([material.settings.target, stamps(material.objects), stamps(source.objects)]);
	};
	const before = snapshot(supply, baseline);
	const render = renderedHash(prepared.manifest);
	const createGuard = { actor: assemblyWriter(env), namespaceUid: supply.settings.target.namespaceUid as string };
	const planExecutor = originalPlan?.executor ?? executor;
	const legacy = originalPlan && !Object.hasOwn(originalPlan.receipt, "planExecutor");
	const plan = hash(JSON.stringify([legacy ? planExecutor.source : planExecutor, helmVersion, release, revision,
		baselineReleaseHash, hash(values), render, before, writes, createGuard]));
	const effect = { namespace, release, revision, appSource, originalCodex, runtimeDigest, helmVersion,
		publicationId: supply.binding.publicationId, publicationIds: {}, writes, createGuard, plan };
	const plannedReceipt = { ...effect, ...(legacy ? { executorSource: planExecutor.source } : { ...executorReceipt(planExecutor), planExecutor }),
		status: "planned" };
	const createPolicy = assemblyCreateGuard(plannedReceipt);
	if (operation === "plan") {
		console.log(JSON.stringify(plannedReceipt));
		return;
	}
	requireAssembly(originalPlan && plan === approved && isDeepStrictEqual(plannedReceipt, originalPlan.receipt), "PLAN_NOT_APPROVED");
	const summary = { ...effect, ...executorReceipt(executor), planExecutor };
	applyApprovedPlan(approved, plan, before, () => {
		verifyAssemblyPermissions(writes, (attributes) => {
			const body = JSON.stringify({ apiVersion: accessReview, kind: "SelfSubjectAccessReview", spec: { resourceAttributes: attributes } });
			const response = kube(["create", "--raw", "/apis/" + accessReview + "/selfsubjectaccessreviews", "-f", "-"], body);
			if (response.status !== 0) return undefined;
			try { return JSON.parse(response.stdout); } catch { return undefined; }
		});
		try {
			assertAssemblyCreateGuard(createPolicy,
				(kind) => get(kind, assemblyCreateGuardName, false),
				(path, object) => kube(["create", "--raw", path, "-f", "-"], JSON.stringify(object)));
		} catch {
			requireAssembly(false, "CREATE_GUARD_UNVERIFIED");
		}
	}, () => {
		checkAbsent();
		const material = readSupply();
		return snapshot(material, readBaseline(material));
	}, () => {
		// No retry or automatic rollback after an uncertain Helm response.
		output(execute("helm", [
			...upgrade,
			"--post-renderer", process.execPath,
			"--post-renderer-args", fileURLToPath(import.meta.url),
			"--post-renderer-args", "assert-rendered",
			"--post-renderer-args", render,
		], values, 130_000), "APPLY_UNKNOWN");
	});
	try {
		const { history, current } = confirmAssemblyHistory(writes, baseline.historyUid, (name) => get("secret", name), isAbsent);
		requireAssembly(renderedHash(current.manifest) === render && isDeepStrictEqual(current.config, desired), "APPLY_UNKNOWN");
		for (const [group, kind, resource, name] of incidentalPatches) {
			const object = get(resource + "." + group, name, group === apps);
			const expected = byName(baseline.installed, kind, name);
			requireAssembly(object.metadata.uid === expected.metadata.uid &&
				matchesManagedResource(object, byName(lines(baseline.record.manifest), kind, name)), "APPLY_UNKNOWN");
		}
		const installed = lines(current.manifest);
		let workerConfiguration: { name: string; sha256: string } | undefined;
		for (const name of assemblyDeployments) {
			output(execute("kubectl", [...scope, "rollout", "status", "deployment/" + name, "--timeout=4m"],
				undefined, 250_000), "ROLLOUT_UNCONFIRMED");
			const live = get("deployment", name);
			requireAssembly(live.metadata.uid === byName(baseline.installed, "Deployment", name).metadata.uid &&
				matchesManagedResource(live, byName(installed, "Deployment", name)), "ROLLOUT_UNCONFIRMED");
			if (name === "agent-infra-api" || name === "agent-infra-worker") {
				const component = name === "agent-infra-worker" ? "worker" : "api";
				const mount = configurationMount(live.spec.template.spec, component);
				const mounted = get("secret", mount.name);
				requireAssembly(isDeepStrictEqual(mounted.data, byName(installed, "Secret", mount.name).data), "CONFIGURATION_DRIFT");
				if (component === "worker") {
					const bytes = secretField(mounted, "configuration.mjs");
					requireAssembly(bytes.includes(`runtimeDigest!=="${runtimeDigest}"`), "CONFIGURATION_DRIFT");
					workerConfiguration = { name: mount.name, sha256: "sha256:" + hash(bytes) };
				}
			}
		}
		const pvc = get("pvc", baseline.pvc.metadata.name);
		requireAssembly(pvc.metadata.uid === baseline.pvc.metadata.uid && pvc.status?.phase === "Bound", "PVC_DRIFT");
		console.log(JSON.stringify({
			...summary, status: "deployed", observedRevision: current.version,
			releaseSha256: "sha256:" + hash(history.data.release), workerConfiguration,
		}));
	} catch (error) {
		const code = "ACK_4405_PUBLICATION_APPLY_UNKNOWN";
		throw new AssemblyError(error instanceof AssemblyError && error.message !== code ? `${code} ${error.message}` : code);
	}
}

async function run(env: NodeJS.ProcessEnv) {
	assertAssemblySource(env);
	requireAssembly(/^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE ?? "") && env.RUNNER_TEMP, "COMMAND_INVALID");
	const tree = output(execute("git", ["-C", fileURLToPath(new URL("../..", import.meta.url)), "write-tree"]), "UNTRUSTED_SOURCE");
	const bootstrap = JSON.parse(readFileSync(join(env.RUNNER_TEMP, "executor-commit.json"), "utf8"));
	requireAssembly(bootstrap.sha === env.GITHUB_SHA && bootstrap.tree?.sha === tree, "UNTRUSTED_SOURCE");
	const directory = mkdtempSync(join(env.RUNNER_TEMP, "ack-4405-publication-"));
	try {
		const kubeconfig = join(directory, "kubeconfig");
		writeFileSync(kubeconfig, oidcKubeconfig(env.KUBERNETES_OIDC_AUDIENCE!,
			fileURLToPath(new URL("github-oidc-credential.ts", import.meta.url)), clusterCa), { mode: 0o600 });
		await runAssemblyOperation(kubeconfig, env, originalReleaseHash, tree);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		if (process.argv[2] === "assert-rendered") {
			const candidate = readFileSync(0, "utf8");
			requireAssembly(renderedHash(candidate) === process.argv[3], "MANIFEST_DRIFT");
			process.stdout.write(candidate);
		} else if (process.argv[2] === "status") {
			await localStatus(process.argv[3] ?? "");
		} else {
			await run(process.env);
		}
	} catch (cause) {
		// Files, parser errors and subprocess output may contain private material.
		console.error(cause instanceof AssemblyError || cause instanceof AssemblyPlanError ? cause.message : "ACK_4405_PUBLICATION_UNAVAILABLE");
		process.exitCode = 1;
	}
}
