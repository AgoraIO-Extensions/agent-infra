import {
	createConfiguration,
	HttpMethod,
	type KubeConfig,
	ServerConfiguration,
} from "@kubernetes/client-node";

const claimSourcesUnknown = "AGENT_VOLUME_CLAIM_SOURCES_UNKNOWN";
const pageSize = 500;
const maxPages = 100;
const resourceName =
	/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isToken(value: unknown): value is string {
	return typeof value === "string" && /^\S+$/u.test(value);
}

function isName(value: unknown): value is string {
	return (
		typeof value === "string" && value.length <= 253 && resourceName.test(value)
	);
}

function referencesClaim(
	source: unknown,
	field: "dataSource" | "dataSourceRef",
	namespace: string,
	name: string,
) {
	if (source === undefined) return false;
	if (
		!isRecord(source) ||
		!isToken(source.kind) ||
		!isName(source.name) ||
		(source.apiGroup !== undefined &&
			source.apiGroup !== "" &&
			!isName(source.apiGroup)) ||
		(source.namespace !== undefined &&
			(field === "dataSource" ||
				(source.namespace !== "" && !isName(source.namespace))))
	)
		throw new Error(claimSourcesUnknown);
	return (
		source.kind === "PersistentVolumeClaim" &&
		!source.apiGroup &&
		(!source.namespace || source.namespace === namespace) &&
		source.name === name
	);
}

/** A namespace PVC list is required because the clone may have no Pod or controller. */
export async function agentVolumeHasClaimSourceV1(
	config: KubeConfig,
	namespace: string,
	target: { name: string; uid: string },
) {
	const cluster = config.getCurrentCluster();
	if (!cluster) throw new Error(claimSourcesUnknown);
	const baseServer = new ServerConfiguration(cluster.server, {});
	const { httpApi } = createConfiguration();
	const path = `/api/v1/namespaces/${namespace}/persistentvolumeclaims`;
	const signal = AbortSignal.timeout(30_000);
	const cursors = new Set<string>();
	const names = new Set<string>();
	const uids = new Set<string>();
	let cursor: string | undefined;
	let snapshot: string | undefined;
	let expectedItems: number | undefined;
	let targetSeen = false;
	for (let index = 0; index < maxPages; index++) {
		const request = baseServer.makeRequestContext(path, HttpMethod.GET);
		request.setSignal(signal);
		request.setHeaderParam("Accept", "application/json");
		request.setQueryParam("limit", String(pageSize));
		if (cursor) request.setQueryParam("continue", cursor);
		await config.applySecurityAuthentication(request);
		const response = await httpApi.send(request).toPromise();
		if (
			response.httpStatusCode !== 200 ||
			response.headers["content-range"] !== undefined
		)
			throw new Error(claimSourcesUnknown);
		// Decode the wire response so missing or malformed items cannot become [].
		const page: unknown = JSON.parse(await response.body.text());
		if (
			!isRecord(page) ||
			page.apiVersion !== "v1" ||
			page.kind !== "PersistentVolumeClaimList" ||
			!Array.isArray(page.items) ||
			page.items.length > pageSize ||
			!isRecord(page.metadata)
		)
			throw new Error(claimSourcesUnknown);
		const {
			continue: next,
			remainingItemCount,
			resourceVersion,
		} = page.metadata;
		if (
			!isToken(resourceVersion) ||
			(snapshot !== undefined && resourceVersion !== snapshot) ||
			(next !== undefined &&
				next !== "" &&
				(!isToken(next) || cursors.has(next))) ||
			(remainingItemCount !== undefined &&
				(typeof remainingItemCount !== "number" ||
					!Number.isSafeInteger(remainingItemCount) ||
					remainingItemCount < 0))
		)
			throw new Error(claimSourcesUnknown);
		if (expectedItems !== undefined) {
			expectedItems -= page.items.length;
			if (
				expectedItems < 0 ||
				(remainingItemCount !== undefined &&
					remainingItemCount !== expectedItems)
			)
				throw new Error(claimSourcesUnknown);
		}
		expectedItems = remainingItemCount ?? expectedItems;
		snapshot = resourceVersion;
		for (const item of page.items as unknown[]) {
			if (
				!isRecord(item) ||
				(item.apiVersion !== undefined && item.apiVersion !== "v1") ||
				(item.kind !== undefined && item.kind !== "PersistentVolumeClaim") ||
				!isRecord(item.metadata) ||
				item.metadata.namespace !== namespace ||
				!isName(item.metadata.name) ||
				!isToken(item.metadata.uid) ||
				!isToken(item.metadata.resourceVersion) ||
				names.has(item.metadata.name) ||
				uids.has(item.metadata.uid) ||
				!isRecord(item.spec)
			)
				throw new Error(claimSourcesUnknown);
			names.add(item.metadata.name);
			uids.add(item.metadata.uid);
			if (item.metadata.name === target.name) {
				if (item.metadata.uid !== target.uid)
					throw new Error(claimSourcesUnknown);
				targetSeen = true;
			}
			if (
				referencesClaim(
					item.spec.dataSource,
					"dataSource",
					namespace,
					target.name,
				) ||
				referencesClaim(
					item.spec.dataSourceRef,
					"dataSourceRef",
					namespace,
					target.name,
				)
			)
				return true;
		}
		if (!next) {
			if (expectedItems || !targetSeen) throw new Error(claimSourcesUnknown);
			return false;
		}
		cursor = next;
		cursors.add(cursor);
	}
	throw new Error(claimSourcesUnknown);
}
