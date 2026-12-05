import assert from "node:assert/strict";
import { configurationMount } from "./configuration-mount.ts";

type ManifestObject = Record<string, any>;
const namePattern = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/u;

export const fileStorageKeys = ["file-api-credentials.json", "checkpoint-api-credentials.json"] as const;

function fileStorageVolume(deployment: ManifestObject) {
	if (
		deployment?.kind !== "Deployment" ||
		deployment.metadata?.name !== "agent-infra-api"
	)
		return undefined;
	const pod = deployment.spec?.template?.spec;
	const volumes = pod?.volumes?.filter((volume: ManifestObject) =>
		volume.name === "file-storage-credentials");
	if (!volumes?.length) return undefined;
	const [volume] = volumes;
	const name = volume.secret?.secretName;
	const consumers = [
		...(pod.containers ?? []),
		...(pod.initContainers ?? []),
		...(pod.ephemeralContainers ?? []),
	].flatMap((container) => (container.volumeMounts ?? [])
		.filter((mount: ManifestObject) => mount.name === volume.name)
		.map((mount: ManifestObject) => ({ container, mount })));
	assert(
		volumes.length === 1 &&
		typeof name === "string" && name.length <= 253 && namePattern.test(name) &&
		volume.secret.optional !== true &&
		consumers.length === 1 &&
		pod.containers.includes(consumers[0].container) &&
		consumers[0].container.name === "platform-api" &&
		consumers[0].container.env?.some((entry: ManifestObject) =>
			entry.name === "PLATFORM_API_FILE_STORAGE_CREDENTIALS_PROJECTED" && entry.value === "true") &&
		Object.keys(consumers[0].mount).length === 3 &&
		consumers[0].mount.readOnly === true &&
		consumers[0].mount.mountPath === "/var/run/agent-infra/file-storage",
		"FILE_STORAGE_CREDENTIALS_INVALID",
	);
	assert.deepEqual(volume.secret.items, fileStorageKeys.map((key) => ({ key, path: key })));
	return { volume, name };
}

function connectionSandboxSecretNames(
	worker: ManifestObject,
	documents: readonly ManifestObject[],
	namespaceOf: (doc: ManifestObject) => string | undefined,
) {
	const spec = worker.spec?.template?.spec;
	if (worker.kind !== "Deployment" || worker.metadata?.name !== "agent-infra-worker" ||
		!spec?.containers?.some((container: ManifestObject) =>
			container.name === "platform-worker" && container.env?.some((entry: ManifestObject) =>
				entry.name === "AGENT_INFRA_CONNECTION_EXCEPTION_APPROVAL")))
		return [];

	const invalid = "FILE_STORAGE_CREDENTIALS_INVALID";
	const mount = configurationMount(spec, "worker");
	const sources = documents.filter((doc) =>
		doc?.kind === "Secret" && doc.metadata?.name === mount.name &&
			namespaceOf(doc) === namespaceOf(worker));
	const secret = sources[0];
	assert(sources.length === 1 &&
		secret.apiVersion === "v1" && secret.immutable === true &&
		secret.metadata.labels?.["app.kubernetes.io/managed-by"] === "Helm" &&
		secret.metadata.labels?.["app.kubernetes.io/component"] === "platform-worker",
		invalid);

	const source = (file: string) => {
		const encoded = secret.data?.[file];
		assert(typeof encoded === "string", invalid);
		const decoded = Buffer.from(encoded, "base64");
		assert(decoded.toString("base64") === encoded, invalid);
		return decoded.toString("utf8");
	};
	let module = source("configuration.mjs");
	const base = "executor-base-configuration.mjs";
	if (module.split("\n").includes(`export * from "./${base}";`)) {
		assert(configurationMount(spec, "worker", base).name === mount.name, invalid);
		module = source(base);
	}

	// The chart's generated declaration embeds two JSON literals on one line.
	const prefix = "export const connectionInstallBootstrap={...";
	const separator = ",tlsSecretForSandbox:()=>(";
	const suffix = ")};";
	const lines = module.split("\n").filter((line) => line.startsWith(prefix));
	assert(lines.length === 1 && lines[0].endsWith(suffix), invalid);
	const literals = lines[0].slice(prefix.length, -suffix.length).split(separator);
	assert(literals.length === 2, invalid);
	let names: unknown[];
	try {
		names = [
			JSON.parse(literals[0]).workerCaSecretRef?.name,
			JSON.parse(literals[1]).name,
		];
	} catch {
		throw new Error(invalid);
	}
	assert(names.every((name) => typeof name === "string" && namePattern.test(name)), invalid);
	return names as string[];
}

// Check the actual rendered consumers, including Jobs/hooks and atomic
// recovery workloads that might still use a forward release's Secret name.
export function fileStorageSecrets(
	documents: readonly ManifestObject[],
	defaultNamespace: string | undefined,
	companionManifests: readonly (readonly ManifestObject[])[] = [],
) {
	const manifests = [documents, ...companionManifests];
	const namespaceOf = (doc: ManifestObject) => doc.metadata?.namespace || defaultNamespace;
	const references = manifests.flat().flatMap((doc) => {
		const source = fileStorageVolume(doc);
		return source ? [{ ...source, namespace: namespaceOf(doc) }] : [];
	});
	if (references.length === 0) return references;

	const dedicatedVolumes = new Set(references.map(({ volume }) => volume));
	const reservedNames = new Map<string | undefined, Set<string>>();
	for (const { name, namespace } of references) {
		const names = reservedNames.get(namespace) ?? new Set<string>();
		names.add(name);
		reservedNames.set(namespace, names);
	}
	const referencesDedicatedSecret = (value: any, names: ReadonlySet<string> | undefined): boolean => {
		if (!value || typeof value !== "object" || dedicatedVolumes.has(value)) return false;
		if (names?.has(value.secretName) || names?.has(value.secretKeyRef?.name) ||
			names?.has(value.secretRef?.name) || names?.has(value.secret?.name)) return true;
		if (Array.isArray(value.imagePullSecrets) && value.imagePullSecrets.some((entry: any) => {
			if (typeof entry !== "string") return names?.has(entry?.name);
			const [namespace, name] = entry.split(":");
			return reservedNames.get(namespace)?.has(name);
		})) return true;
		return Object.values(value).some((child) => referencesDedicatedSecret(child, names));
	};
	for (const manifest of manifests) {
		for (const doc of manifest.filter(Boolean)) {
			const names = reservedNames.get(namespaceOf(doc));
			const acmeAccount = doc.apiVersion === "cert-manager.io/v1" && doc.kind === "Issuer"
				? doc.spec?.acme?.privateKeySecretRef?.name
				: undefined;
			assert(
				!(doc.kind === "Secret" && names?.has(doc.metadata?.name)) &&
					!names?.has(acmeAccount) &&
					!referencesDedicatedSecret(doc, names) &&
					(!names || !connectionSandboxSecretNames(doc, manifest, namespaceOf).some(name => names.has(name))),
				"FILE_STORAGE_CREDENTIALS_ALIAS",
			);
		}
	}
	return references;
}

const keyCheck = '{{.kind}}\n{{.metadata.namespace}}\n{{.metadata.name}}\n' +
	'{{if and ' + fileStorageKeys.map(key => '(index .data ' + JSON.stringify(key) + ')').join(' ') + '}}ready{{end}}';

export function verifyFileStorageSecret(
	name: string,
	namespace: string,
	kubectl: (args: string[]) => string,
) {
	const observed = kubectl(["get", "secret", name, "-o", "go-template=" + keyCheck]);
	assert(observed === `Secret\n${namespace}\n${name}\nready`, "FILE_STORAGE_CREDENTIALS_UNAVAILABLE");
}
