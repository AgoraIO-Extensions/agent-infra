import assert from "node:assert/strict";
import { parseAllDocuments } from "yaml";
import { cacheOwner } from "./image-cache.ts";

type Metadata = {
	name?: string;
	deletionTimestamp?: unknown;
	labels?: Readonly<Record<string, unknown>>;
};
type Policy = {
	kind?: string;
	metadata?: Metadata;
	spec?: {
		matchConstraints?: { namespaceSelector?: { matchLabels?: Readonly<Record<string, unknown>> } };
		variables?: readonly { name?: string; expression?: unknown }[];
	};
};
type ImageCache = {
	metadata?: Metadata;
	status?: { imageCacheId?: string; phase?: string; expireDateTime?: string };
	spec?: { images?: readonly string[] };
};

const invalid = "TEMPLATE_PREFLIGHT_CACHE_POLICY_INVALID";
const notReady = "TEMPLATE_PREFLIGHT_CACHE_NOT_READY";

function cacheGroups(expression: unknown): Record<string, unknown> {
	assert(typeof expression === "string", invalid);
	let groups: unknown;
	try {
		groups = JSON.parse(expression);
	} catch {
		throw new Error(invalid);
	}
	assert(groups && typeof groups === "object" && !Array.isArray(groups) && Object.keys(groups).length, invalid);
	return groups as Record<string, unknown>;
}

/** Validate the active policy and any rendered successor against one cache inventory. */
export function checkTemplatePreflightCaches({ namespace, images, policies, readCaches, strictRequested, now = Date.now() }: {
	namespace: string;
	images: readonly string[];
	policies: readonly Policy[];
	readCaches: () => readonly ImageCache[];
	strictRequested?: boolean;
	now?: number;
}) {
	if (!policies.length) {
		assert(!strictRequested, "TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING");
		return;
	}
	const caches = readCaches();
	const declared = policies.map(policy => {
		assert(policy?.kind === "ValidatingAdmissionPolicy" &&
			policy.metadata?.name === `${namespace}-session-image-cache` && !policy.metadata.deletionTimestamp &&
			policy.metadata.labels?.["app.kubernetes.io/name"] === "agent-infra" &&
			policy.spec?.matchConstraints?.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === namespace,
		invalid);
		const groups = cacheGroups(Array.isArray(policy.spec.variables)
			? policy.spec.variables.find(variable => variable?.name === "caches")?.expression : undefined);
		const distinct = new Set<string>();
		const singletonImages = new Set<string>();
		for (const [id, group] of Object.entries(groups)) {
			assert(/^imc-[a-z0-9]+$/u.test(id) && Array.isArray(group) && group.length > 0 &&
				new Set(group).size === group.length && group.every((image: unknown) => typeof image === "string"), invalid);
			const key = JSON.stringify([...group].sort());
			assert(!distinct.has(key), "TEMPLATE_PREFLIGHT_CACHE_GROUP_AMBIGUOUS");
			distinct.add(key);
			const matches = caches.filter(cache => cache?.status?.imageCacheId === id);
			const [cache] = matches;
			assert(matches.length === 1 && cache, notReady);
			const labels = cache.metadata?.labels;
			const owner = labels?.["agent-infra.agora.io/cache-owner"];
			assert(owner === cacheOwner || (owner === namespace && labels?.["app.kubernetes.io/name"] === "agent-infra"),
				"TEMPLATE_PREFLIGHT_CACHE_OWNER_MISMATCH");
			const cached = cache.spec?.images;
			const expires = cache.status?.expireDateTime;
			assert(cache.metadata && !cache.metadata.deletionTimestamp && cache.status?.phase === "Ready" &&
				(!expires || Date.parse(expires) > now + 300_000) &&
				Array.isArray(cached) && cached.length === group.length && group.every(image => cached.includes(image)), notReady);
			if (group.length === 1) singletonImages.add(group[0]);
		}
		return singletonImages;
	});
	// The last policy is the target. Each isolated measurement uses a single image.
	const target = declared.at(-1);
	assert(target && images.every(image => target.has(image)), "TEMPLATE_PREFLIGHT_CACHE_GROUP_MISSING");
}

type CacheCheck = Parameters<typeof checkTemplatePreflightCaches>[0];

export type TemplatePreflightCacheReads = Pick<CacheCheck, "readCaches" | "strictRequested" | "now"> & {
	/** The exact active policy as JSON, or blank when the read confirmed it is absent. */
	readActivePolicy(name: string): string;
};

/** Load the active policy and rendered successors in order through the caller's read-only capability. */
export function admitTemplatePreflightImages({
	namespace, images, renderedManifest, readActivePolicy, readCaches, strictRequested, now,
}: TemplatePreflightCacheReads & Pick<CacheCheck, "namespace" | "images"> & { renderedManifest?: string }) {
	const name = `${namespace}-session-image-cache`;
	let active: string;
	try { active = readActivePolicy(name); }
	catch { throw new Error("TEMPLATE_PREFLIGHT_CACHE_READ_FAILED"); }
	assert(typeof active === "string", "TEMPLATE_PREFLIGHT_CACHE_READ_FAILED");

	const policies: Policy[] = [];
	if (active.trim()) {
		try { policies.push(JSON.parse(active)); }
		catch { throw new Error(invalid); }
	}
	if (renderedManifest !== undefined) {
		try {
			for (const doc of parseAllDocuments(renderedManifest)) {
				assert(doc.errors.length === 0, "TEMPLATE_PREFLIGHT_RENDER_INVALID");
				if (doc.get("kind") === "ValidatingAdmissionPolicy" && doc.getIn(["metadata", "name"]) === name)
					policies.push(doc.toJSON());
			}
		} catch { throw new Error("TEMPLATE_PREFLIGHT_RENDER_INVALID"); }
	}
	checkTemplatePreflightCaches({ namespace, images, policies, strictRequested, now, readCaches: () => {
		try {
			const inventory = readCaches();
			assert(Array.isArray(inventory));
			return inventory;
		} catch { throw new Error("TEMPLATE_PREFLIGHT_CACHE_READ_FAILED"); }
	} });
}
