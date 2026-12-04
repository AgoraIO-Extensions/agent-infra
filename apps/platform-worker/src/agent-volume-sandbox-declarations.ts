import {
	ApisApi,
	CustomObjectsApi,
	type KubeConfig,
} from "@kubernetes/client-node";

/** An absent API group is safe. Denied, incomplete, or malformed reads are unknown. */
export async function agentVolumeHasSandboxDeclarationV1(
	config: KubeConfig,
	namespace: string,
	claimName: string,
) {
	const group = "agents.x-k8s.io";
	const { groups } = await config.makeApiClient(ApisApi).getAPIVersions();
	if (!Array.isArray(groups))
		throw new Error("AGENT_VOLUME_SANDBOX_DISCOVERY_UNKNOWN");
	if (!groups.some(({ name }) => name === group)) return false;
	const api = config.makeApiClient(CustomObjectsApi);
	let cursor: string | undefined;
	const seen = new Set<string>();
	do {
		const page = (await api.listNamespacedCustomObject({
			group,
			version: "v1beta1",
			namespace,
			plural: "sandboxes",
			_continue: cursor,
		})) as {
			items?: {
				spec?: {
					podTemplate?: {
						spec?: {
							volumes?: { persistentVolumeClaim?: { claimName?: string } }[];
						};
					};
				};
			}[];
			metadata?: { continue?: string };
		};
		if (!Array.isArray(page.items))
			throw new Error("AGENT_VOLUME_SANDBOX_DECLARATION_UNKNOWN");
		for (const item of page.items) {
			const spec = item?.spec?.podTemplate?.spec;
			if (!spec || (spec.volumes !== undefined && !Array.isArray(spec.volumes)))
				throw new Error("AGENT_VOLUME_SANDBOX_DECLARATION_UNKNOWN");
			for (const volume of spec.volumes ?? []) {
				if (
					volume?.persistentVolumeClaim &&
					!volume.persistentVolumeClaim.claimName
				)
					throw new Error("AGENT_VOLUME_SANDBOX_DECLARATION_UNKNOWN");
				if (volume?.persistentVolumeClaim?.claimName === claimName) return true;
			}
		}
		cursor = page.metadata?.continue;
		if (cursor) {
			if (typeof cursor !== "string" || seen.has(cursor))
				throw new Error("AGENT_VOLUME_SANDBOX_DECLARATION_UNKNOWN");
			seen.add(cursor);
		}
	} while (cursor);
	return false;
}
