import {
	CustomObjectsApi,
	createConfiguration,
	HttpMethod,
	type KubeConfig,
	ServerConfiguration,
	V1Volume,
} from "@kubernetes/client-node";
import {
	assertIndependentClaimTemplateV1,
	assertIndependentEphemeralVolumeV1,
} from "./agent-volume-controller-declarations.js";

const group = "agents.x-k8s.io";
const version = "v1beta1";
const volumeSources = new Set(
	V1Volume.getAttributeTypeMap()
		.map(({ baseName }) => baseName)
		.filter((name) => name !== "name"),
);
const dnsLabel = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u;
const dnsSubdomain =
	/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/u;
const discoveryUnknown = "AGENT_VOLUME_SANDBOX_DISCOVERY_UNKNOWN";
const declarationUnknown = "AGENT_VOLUME_SANDBOX_DECLARATION_UNKNOWN";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSubdomain(value: unknown): value is string {
	return (
		typeof value === "string" && value.length <= 253 && dnsSubdomain.test(value)
	);
}

function readGroupVersion(value: unknown, name: string): string {
	if (
		!isRecord(value) ||
		typeof value.version !== "string" ||
		!dnsLabel.test(value.version) ||
		value.groupVersion !== `${name}/${value.version}`
	)
		throw new Error(discoveryUnknown);
	return value.version;
}

async function discoverSandboxGroup(config: KubeConfig): Promise<boolean> {
	const cluster = config.getCurrentCluster();
	if (!cluster) throw new Error(discoveryUnknown);
	const baseServer = new ServerConfiguration(cluster.server, {});
	const { httpApi } = createConfiguration();
	const request = baseServer.makeRequestContext("/apis", HttpMethod.GET);
	request.setHeaderParam("Accept", "application/json");
	await config.applySecurityAuthentication(request);
	const response = await httpApi.send(request).toPromise();
	if (
		response.httpStatusCode !== 200 ||
		response.headers["content-range"] !== undefined
	)
		throw new Error(discoveryUnknown);
	// The typed SDK decoder can turn a malformed groups value into an empty array.
	const discovery: unknown = JSON.parse(await response.body.text());
	if (
		!isRecord(discovery) ||
		(discovery.apiVersion !== undefined &&
			discovery.apiVersion !== "" &&
			discovery.apiVersion !== "v1") ||
		discovery.kind !== "APIGroupList" ||
		!Array.isArray(discovery.groups)
	)
		throw new Error(discoveryUnknown);
	const names = new Set<string>();
	for (const entry of discovery.groups as unknown[]) {
		if (
			!isRecord(entry) ||
			!isSubdomain(entry.name) ||
			names.has(entry.name) ||
			!Array.isArray(entry.versions) ||
			!entry.versions.length
		)
			throw new Error(discoveryUnknown);
		const { name } = entry;
		const versions = new Set(
			entry.versions.map((advertised: unknown) =>
				readGroupVersion(advertised, name),
			),
		);
		if (
			versions.size !== entry.versions.length ||
			(entry.preferredVersion !== undefined &&
				!versions.has(readGroupVersion(entry.preferredVersion, name))) ||
			(name === group && !versions.has(version))
		)
			throw new Error(discoveryUnknown);
		names.add(name);
	}
	return names.has(group);
}

function optionalList(value: unknown): unknown[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(declarationUnknown);
	return value;
}

function sandboxClaims(item: Record<string, unknown>, name: string) {
	if (
		(item.apiVersion !== undefined &&
			item.apiVersion !== `${group}/${version}`) ||
		(item.kind !== undefined && item.kind !== "Sandbox") ||
		!isRecord(item.spec) ||
		!isRecord(item.spec.podTemplate) ||
		!isRecord(item.spec.podTemplate.spec)
	)
		throw new Error(declarationUnknown);
	const pod = item.spec.podTemplate.spec;
	const claims = new Set<string>();
	const podVolumeNames = new Set<string>();
	for (const volume of optionalList(pod.volumes)) {
		if (
			!isRecord(volume) ||
			typeof volume.name !== "string" ||
			!dnsLabel.test(volume.name) ||
			podVolumeNames.has(volume.name)
		)
			throw new Error(declarationUnknown);
		podVolumeNames.add(volume.name);
		const claim = volumeClaim(volume);
		if (claim) claims.add(claim);
	}

	const templateNames = new Set<string>();
	for (const template of optionalList(item.spec.volumeClaimTemplates)) {
		if (
			!isRecord(template) ||
			!isRecord(template.metadata) ||
			typeof template.metadata.name !== "string" ||
			!dnsLabel.test(template.metadata.name) ||
			templateNames.has(template.metadata.name)
		)
			throw new Error(declarationUnknown);
		assertIndependentClaimTemplateV1(template);
		// SIG Sandbox v1.0.12 materializes this claim even while the Pod is absent.
		const prefix = template.metadata.name;
		const claim = `${prefix}-${name}`;
		if (!isSubdomain(claim)) throw new Error(declarationUnknown);
		templateNames.add(prefix);
		claims.add(claim);
	}

	const containers = optionalList(pod.containers);
	if (!containers.length) throw new Error(declarationUnknown);
	for (const container of [
		...containers,
		...optionalList(pod.initContainers),
		...optionalList(pod.ephemeralContainers),
	]) {
		if (
			!isRecord(container) ||
			typeof container.name !== "string" ||
			!dnsLabel.test(container.name)
		)
			throw new Error(declarationUnknown);
		for (const [field, path] of [
			["volumeMounts", "mountPath"],
			["volumeDevices", "devicePath"],
		] as const) {
			for (const mount of optionalList(container[field])) {
				if (
					!isRecord(mount) ||
					typeof mount.name !== "string" ||
					typeof mount[path] !== "string" ||
					!mount[path] ||
					(!podVolumeNames.has(mount.name) && !templateNames.has(mount.name))
				)
					throw new Error(declarationUnknown);
			}
		}
	}
	return claims;
}

function volumeClaim(volume: Record<string, unknown>): string | undefined {
	const sources = Object.entries(volume).filter(([key]) => key !== "name");
	const [source] = sources;
	if (
		sources.length !== 1 ||
		!source ||
		!volumeSources.has(source[0]) ||
		!isRecord(source[1])
	)
		throw new Error(declarationUnknown);
	const [kind, spec] = source;
	if (kind === "ephemeral") assertIndependentEphemeralVolumeV1(spec);
	if (kind !== "persistentVolumeClaim") return undefined;
	if (
		!isSubdomain(spec.claimName) ||
		(spec.readOnly !== undefined && typeof spec.readOnly !== "boolean")
	)
		throw new Error(declarationUnknown);
	return spec.claimName;
}

/** Absence requires complete discovery and a consistent Sandbox list. */
export async function agentVolumeHasSandboxDeclarationV1(
	config: KubeConfig,
	namespace: string,
	claimName: string,
) {
	if (!(await discoverSandboxGroup(config))) return false;
	const api = config.makeApiClient(CustomObjectsApi);
	let cursor: string | undefined;
	let snapshot: string | undefined;
	let expectedItems: number | undefined;
	const seen = new Set<string>();
	const sandboxNames = new Set<string>();
	const sandboxUids = new Set<string>();
	do {
		const response = await api.listNamespacedCustomObjectWithHttpInfo({
			group,
			version,
			namespace,
			plural: "sandboxes",
			_continue: cursor,
		});
		const page: unknown = response.data;
		if (
			response.httpStatusCode !== 200 ||
			response.headers["content-range"] !== undefined ||
			!isRecord(page) ||
			page.apiVersion !== `${group}/${version}` ||
			page.kind !== "SandboxList" ||
			!Array.isArray(page.items) ||
			!isRecord(page.metadata)
		)
			throw new Error(declarationUnknown);
		const {
			continue: next,
			remainingItemCount,
			resourceVersion,
		} = page.metadata;
		if (
			typeof resourceVersion !== "string" ||
			!/^\S+$/u.test(resourceVersion) ||
			(snapshot !== undefined && resourceVersion !== snapshot) ||
			(next !== undefined &&
				(typeof next !== "string" || /\s/u.test(next) || seen.has(next))) ||
			(remainingItemCount !== undefined &&
				(typeof remainingItemCount !== "number" ||
					!Number.isSafeInteger(remainingItemCount) ||
					remainingItemCount < 0))
		)
			throw new Error(declarationUnknown);
		// A remaining count from an earlier page is evidence even if this page
		// omits it. The closing page must account for all known remaining items.
		if (expectedItems !== undefined) {
			expectedItems -= page.items.length;
			if (
				expectedItems < 0 ||
				(remainingItemCount !== undefined &&
					remainingItemCount !== expectedItems)
			)
				throw new Error(declarationUnknown);
		}
		expectedItems = remainingItemCount ?? expectedItems;
		if (!next && expectedItems) throw new Error(declarationUnknown);
		snapshot = resourceVersion;
		for (const item of page.items as unknown[]) {
			if (
				!isRecord(item) ||
				!isRecord(item.metadata) ||
				item.metadata.namespace !== namespace ||
				!isSubdomain(item.metadata.name) ||
				typeof item.metadata.uid !== "string" ||
				!/^\S+$/u.test(item.metadata.uid) ||
				sandboxNames.has(item.metadata.name) ||
				sandboxUids.has(item.metadata.uid)
			)
				throw new Error(declarationUnknown);
			sandboxNames.add(item.metadata.name);
			sandboxUids.add(item.metadata.uid);
			if (sandboxClaims(item, item.metadata.name).has(claimName)) return true;
		}
		cursor = next;
		if (cursor) seen.add(cursor);
	} while (cursor);
	return false;
}
