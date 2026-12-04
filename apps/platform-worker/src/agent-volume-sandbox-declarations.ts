import {
	CustomObjectsApi,
	createConfiguration,
	HttpMethod,
	type KubeConfig,
	ServerConfiguration,
	V1Volume,
} from "@kubernetes/client-node";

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

async function discoverSandboxGroup(config: KubeConfig): Promise<boolean> {
	const cluster = config.getCurrentCluster();
	if (!cluster) throw new Error(discoveryUnknown);
	const baseServer = new ServerConfiguration(cluster.server, {});
	const { httpApi } = createConfiguration();
	const request = baseServer.makeRequestContext("/apis", HttpMethod.GET);
	request.setHeaderParam("Accept", "application/json");
	await config.applySecurityAuthentication(request);
	const response = await httpApi.send(request).toPromise();
	if (response.httpStatusCode !== 200) throw new Error(discoveryUnknown);
	// The typed SDK decoder can turn a malformed groups value into an empty array.
	const discovery: unknown = JSON.parse(await response.body.text());
	if (
		!isRecord(discovery) ||
		(discovery.apiVersion !== undefined &&
			discovery.apiVersion !== "" &&
			discovery.apiVersion !== "v1") ||
		discovery.kind !== "APIGroupList" ||
		!Array.isArray(discovery.groups) ||
		!discovery.groups.every(
			(entry: unknown) => isRecord(entry) && isSubdomain(entry.name),
		)
	)
		throw new Error(discoveryUnknown);
	return discovery.groups.some(({ name }) => name === group);
}

function sandboxVolumes(item: unknown): unknown[] {
	if (
		!isRecord(item) ||
		(item.apiVersion !== undefined &&
			item.apiVersion !== `${group}/${version}`) ||
		(item.kind !== undefined && item.kind !== "Sandbox") ||
		!isRecord(item.spec) ||
		!isRecord(item.spec.podTemplate) ||
		!isRecord(item.spec.podTemplate.spec)
	)
		throw new Error(declarationUnknown);
	const { containers, volumes } = item.spec.podTemplate.spec;
	if (
		!Array.isArray(containers) ||
		!containers.length ||
		!containers.every(
			(container: unknown) =>
				isRecord(container) &&
				typeof container.name === "string" &&
				dnsLabel.test(container.name),
		) ||
		(volumes !== undefined && !Array.isArray(volumes))
	)
		throw new Error(declarationUnknown);
	return volumes ?? [];
}

function volumeClaim(volume: unknown): string | undefined {
	if (
		!isRecord(volume) ||
		typeof volume.name !== "string" ||
		!dnsLabel.test(volume.name)
	)
		throw new Error(declarationUnknown);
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
	do {
		const page: unknown = await api.listNamespacedCustomObject({
			group,
			version,
			namespace,
			plural: "sandboxes",
			_continue: cursor,
		});
		if (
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
		for (const item of page.items) {
			for (const volume of sandboxVolumes(item)) {
				if (volumeClaim(volume) === claimName) return true;
			}
		}
		cursor = next;
		if (cursor) seen.add(cursor);
	} while (cursor);
	return false;
}
