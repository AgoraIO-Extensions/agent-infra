import type { ImageDigests } from "./release-image-bindings.ts";

/** A published or internal image repository prefix includes its project path. */
export function isImageRepositoryPrefix(value: unknown): value is string {
	return typeof value === "string" && /^[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._-]+)+$/u.test(value);
}

type ImagePins = {
	registry?: { endpoint?: string; imageReferencePrefix?: string };
	digests?: Partial<ImageDigests>;
	bindings?: Partial<Record<"api" | "worker", unknown>>;
};

function imageDigest(pins: ImagePins, name: keyof ImageDigests): string {
	const value = pins.digests?.[name];
	if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value)) throw new Error("IMAGE_BINDING_DIGEST_INVALID");
	return value;
}

/** The caller selects the binding file and supplies its Registry. Legacy base pins permit an inline transport. */
export function renderProductionImageMarkers(text: string, role: "api" | "worker", pins: ImagePins, releaseScoped = true): string {
	if (!text.includes("@@IMAGE_")) return text;
	const rows = pins?.bindings?.[role];
	if (!Array.isArray(rows)) throw new Error("IMAGE_TEMPLATE_BINDINGS_INVALID");
	let result = text;
	const transportMarker = "/*@@IMAGE_CODEX_TRANSPORT@@*/";
	if (result.includes(transportMarker)) {
		if (role !== "api") throw new Error("IMAGE_CODEX_TRANSPORT_INVALID");
		const inlineBase = !releaseScoped && rows.length === 0;
		const digest = inlineBase ? undefined : imageDigest(pins, "CODEX");
		const current = inlineBase ? [] : rows.filter(row => row?.templateId === "codex" && row.imageDigest === digest);
		if (!inlineBase && current.length !== 1) throw new Error("IMAGE_CODEX_TRANSPORT_INVALID");
		const transport = current[0]?.transport;
		if (transport !== undefined && transport !== "paseo-sdk-pod") throw new Error("IMAGE_CODEX_TRANSPORT_INVALID");
		result = result.replaceAll(transportMarker, transport === undefined ? "" : ",transport:'paseo-sdk-pod'");
	}
	if (result.includes("@@IMAGE_REGISTRY_")) {
		const registry = pins.registry;
		const prefix = registry?.imageReferencePrefix;
		if (typeof prefix !== "string" || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u.test(prefix) ||
			registry?.endpoint !== `https://${prefix}`) throw new Error("IMAGE_REGISTRY_BINDING_INVALID");
		result = result.replaceAll("@@IMAGE_REGISTRY_ENDPOINT@@", registry.endpoint)
			.replaceAll("@@IMAGE_REGISTRY_PREFIX@@", prefix);
	}
	const resolved = result.replace(/\/\*@@IMAGE_BINDINGS@@\*\/|@@IMAGE_(CODEX|CLAUDE|OPENCODE|PI|RUNTIME_HOST|WORKER)_DIGEST@@/gu,
		(_, name: keyof ImageDigests | undefined) => {
			if (!name) return rows.map(row => JSON.stringify(row) + ",").join("");
			return imageDigest(pins, name);
		});
	if (resolved.includes("@@IMAGE_")) throw new Error("IMAGE_BINDING_UNKNOWN");
	return resolved;
}
