import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";

const digest = /^[a-f0-9]{64}$/u;
const imageRef = /^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/u;
const pullSecretName = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/u;
const apiVersion = "eci.alibabacloud.com/v1";
const reuseAnnotation = "k8s.aliyun.com/imc-enable-reuse";
const flashAnnotation = "k8s.aliyun.com/imc-enable-flash";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

type Scope = { namespace: string; release: string; helmHistoryNamespace: string };
type CacheSettings = { images: string[]; pullSecret: string; sizeGiB: number };
export type PrewarmValues = { sha256: string; historical: Record<string, CacheSettings> };
type Cache = {
	metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; deletionTimestamp?: string; uid?: string };
	spec: Record<string, unknown>;
};
type CacheManifest = { caches: Map<string, Cache>; strict: boolean };
type Input = {
	enabled: boolean; skillHub: boolean; strict: boolean; worker: string; images: string[];
	extraImages: string[]; groups: string[][]; retainedGroups: string[][]; pullSecret: string; sizeGiB: number;
};
type Inspection = { sha256: string; inputs: Input };
type Change = { added: number; removed: number; changed: number; unchanged: number };
export type CachePreparationReceipt = {
	baseRevision: number;
	mode: "reuse" | "strict" | "legacy" | "initial" | "inactive" | "unknown" | "conflict";
	manifest: Change | "unknown";
	history: { retained: number; notPrewarmed: number } | "unknown";
	sha256?: string;
};
type Selection = {
	mode: CachePreparationReceipt["mode"];
	values?: PrewarmValues;
	history?: { retained: number; notPrewarmed: number };
	sha256?: string;
};

function cacheMap(items: unknown[]): Map<string, Cache> {
	const caches = new Map<string, Cache>();
	for (const item of items as Cache[]) {
		const name = item?.metadata?.name;
		if (typeof name !== "string" || caches.has(name) || item.metadata.namespace || !item.spec ||
			typeof item.spec !== "object" || Array.isArray(item.spec)) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
		caches.set(name, item);
	}
	return caches;
}

function imageCacheManifest(manifest: string, scope: Scope): CacheManifest {
	if (!manifest.trim()) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
	const caches = [];
	let strict = false;
	for (const document of parseAllDocuments(manifest, { logLevel: "silent" })) {
		if (document.errors.length > 0) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
		const resource = document.toJSON();
		if (resource?.apiVersion === apiVersion && resource.kind === "ImageCache") caches.push(resource);
		if (typeof resource?.apiVersion === "string" && resource.apiVersion.startsWith("admissionregistration.k8s.io/") &&
			["ValidatingAdmissionPolicy", "MutatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding", "MutatingAdmissionPolicyBinding"].includes(resource.kind) &&
			resource.metadata?.name === `${scope.namespace}-session-image-cache`) strict = true;
	}
	return { caches: cacheMap(caches), strict };
}

function inventoryCaches(raw: unknown): Map<string, Cache> {
	const list = raw as { apiVersion?: string; kind?: string; metadata?: { resourceVersion?: string; continue?: string }; items?: unknown[] } | null;
	if (list?.apiVersion !== apiVersion || list.kind !== "ImageCacheList" || list.metadata?.continue ||
		!list.metadata?.resourceVersion || !Array.isArray(list.items)) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
	if (list.items.some(item => {
		const resource = item as { apiVersion?: string; kind?: string } | null;
		return !resource || (resource.apiVersion !== undefined && resource.apiVersion !== apiVersion) ||
			(resource.kind !== undefined && resource.kind !== "ImageCache");
	})) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
	return cacheMap(list.items);
}

function pairedTemplates(groups: string[][], worker: string): Set<string> {
	if (!Array.isArray(groups) || (groups.length > 0 && !imageRef.test(worker))) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
	const templates = new Set<string>();
	for (const group of groups) {
		if (!Array.isArray(group) || group.length !== 2 || group[1] !== worker || !imageRef.test(group[0]!) ||
			group[0] === worker || templates.has(group[0]!)) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
		templates.add(group[0]!);
	}
	return templates;
}

function cacheName(namespace: string, images: string[]): string {
	return `${namespace}-cache-${hash(images.join(",")).slice(0, 20)}`;
}

function previousSettings(namespace: string, stored: Cache, images: string[]): CacheSettings | undefined {
	const pulls = stored.spec.imagePullSecrets;
	const size = stored.spec.imageCacheSize;
	if (!isDeepStrictEqual(stored.spec.images, images) || !Array.isArray(pulls) || pulls.length !== 1 ||
		typeof pulls[0] !== "string" || !pulls[0].startsWith(`${namespace}:`) ||
		typeof size !== "number" || !Number.isInteger(size) || size < 20 || size > 100) return;
	const pullSecret = pulls[0].slice(namespace.length + 1);
	if (!pullSecretName.test(pullSecret)) return;
	const expected = { images, imagePullSecrets: [`${namespace}:${pullSecret}`], imageCacheSize: size };
	if (isDeepStrictEqual(stored.spec, expected)) return { images, pullSecret, sizeGiB: size };
}

function cacheIdentity(cache: Cache, scope: Scope): boolean {
	const labels = cache.metadata.labels;
	const annotations = cache.metadata.annotations;
	return labels?.["agent-infra.agora.io/cache-owner"] === scope.namespace &&
		labels?.["app.kubernetes.io/name"] === "agent-infra" &&
		labels?.["app.kubernetes.io/managed-by"] === "Helm" &&
		annotations?.[reuseAnnotation] === "true" && annotations?.[flashAnnotation] === "true";
}

function releaseOwnsCache(cache: Cache, scope: Scope): boolean {
	const annotations = cache.metadata.annotations;
	return cacheIdentity(cache, scope) && typeof cache.metadata.uid === "string" && Boolean(cache.metadata.uid) &&
		!cache.metadata.deletionTimestamp && annotations?.["meta.helm.sh/release-name"] === scope.release &&
		annotations?.["meta.helm.sh/release-namespace"] === scope.helmHistoryNamespace;
}

function previousPairs(values: unknown): Map<string, string[]> {
	const prior = values as { images?: { worker?: string }; imageCaches?: { groups?: string[][]; images?: string[]; productionPrewarm?: PrewarmValues } } | null;
	const worker = prior?.images?.worker ?? "";
	const templates = pairedTemplates(prior?.imageCaches?.groups ?? [], worker);
	const prewarm = prior?.imageCaches?.productionPrewarm;
	if (!prewarm) return new Map([...templates].map(template => [template, [template, worker]]));
	if (!digest.test(prewarm.sha256) || !prewarm.historical || typeof prewarm.historical !== "object")
		throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
	const current = new Set(prior?.imageCaches?.images ?? []);
	const pairs = new Map<string, string[]>();
	for (const template of templates) {
		const old = prewarm.historical[hash(template)];
		if (current.has(template)) pairs.set(template, [template, worker]);
		else if (old) {
			if (!Array.isArray(old.images) || old.images.length !== 2 || old.images[0] !== template ||
				!imageRef.test(old.images[1]!) || old.images[1] === template) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
			pairs.set(template, old.images);
		}
	}
	return pairs;
}

function inspection(manifest: string): Inspection | undefined {
	const lines = [...manifest.matchAll(/^# agent-infra-image-cache-inputs: (.+)$/gmu)];
	if (lines.length === 0) return;
	if (lines.length !== 1) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
	const result = JSON.parse(lines[0]![1]!) as Inspection;
	if (!digest.test(result?.sha256) || !Array.isArray(result.inputs?.images) ||
		!Array.isArray(result.inputs?.retainedGroups)) throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
	return result;
}

function selectHistory(scope: Scope, inspected: Inspection, base: CacheManifest, baseValues: unknown, rawInventory: unknown): Selection {
	const { sha256, inputs } = inspected;
	const templates = pairedTemplates(inputs.groups, inputs.worker);
	const current = new Set(inputs.images);
	if (inputs.images.filter(image => templates.has(image)).length !== 4) return { mode: "unknown" };
	const priorPairs = previousPairs(baseValues);
	const liveCaches = inventoryCaches(rawInventory);
	const historical: PrewarmValues["historical"] = {};
	const evidence: Array<[string, string]> = [];
	const explicit = new Set(inputs.retainedGroups.map(group => cacheName(scope.namespace, group)));
	const workerRepository = inputs.worker.split("@")[0];
	const workerPrefix = workerRepository + "@";
	let retained = 0;
	let notPrewarmed = 0;
	for (const template of templates) {
		if (current.has(template)) continue;
		const oldPair = priorPairs.get(template);
		const name = oldPair && cacheName(scope.namespace, oldPair);
		const stored = name ? base.caches.get(name) : undefined;
		const live = name ? liveCaches.get(name) : undefined;
		if (stored && live && name && oldPair) {
			const settings = previousSettings(scope.namespace, stored, oldPair);
			if (!settings || !cacheIdentity(stored, scope) || !releaseOwnsCache(live, scope) ||
				!isDeepStrictEqual(live.spec, stored.spec)) return { mode: "conflict" };
			// The explicit declaration supplies its own settings.
			if (explicit.has(name) && (settings.pullSecret !== inputs.pullSecret || settings.sizeGiB !== inputs.sizeGiB)) continue;
			historical[hash(template)] = settings;
			evidence.push([name, live.metadata.uid!]);
			retained++;
			continue;
		}
		// Explicit prewarm affects the count even after its previous automatic provenance is gone.
		const explicitlyPrewarmed = (name && explicit.has(name)) || inputs.retainedGroups.some(group =>
			group.length === 2 && group.includes(template) &&
			group.some(image => image !== template && image.startsWith(workerPrefix) && imageRef.test(image)));
		if (!explicitlyPrewarmed) notPrewarmed++;
	}
	const values = { sha256, historical };
	return { mode: "reuse", values, history: { retained, notPrewarmed }, sha256: hash(JSON.stringify([values, evidence])) };
}

/** Selects only exact historical pairs declared by the pinned release and present under its live Helm identity. */
export function planProductionImageCache(input: {
	scope: Scope;
	revision: number;
	baseline: () => string;
	baseValues: unknown;
	candidate: string;
	supported: boolean;
	inventory: () => unknown;
	liveStrict?: () => boolean;
	compatibilityOnly?: boolean;
}) {
	const { scope, revision, candidate, supported } = input;
	let base: CacheManifest | undefined;
	let selection: Selection;
	try {
		const rendered = imageCacheManifest(candidate, scope);
		try {
			base = revision === 0 ? { caches: new Map(), strict: false } : imageCacheManifest(input.baseline(), scope);
		} catch {
			// An unreadable baseline cannot establish historical ownership or absence.
		}
		const prior = input.baseValues as { sessionRuntimeScheduling?: { imageCache?: { required?: boolean } } } | undefined;
		const inspected = supported ? inspection(candidate) : undefined;
		if (rendered.strict || base?.strict || inspected?.inputs.strict || prior?.sessionRuntimeScheduling?.imageCache?.required)
			selection = { mode: "strict" };
		else if (!supported) selection = { mode: "legacy" };
		else if (!revision) selection = { mode: "initial" };
		else if (rendered.caches.size === 0 || (inspected && !inspected.inputs.skillHub)) selection = { mode: "inactive" };
		else if (input.liveStrict?.()) selection = { mode: "strict" };
		else if (inspected && base) selection = selectHistory(scope, inspected, base, input.baseValues, input.inventory());
		else selection = { mode: "unknown" };
	} catch {
		selection = { mode: supported ? "unknown" : "legacy" };
	}
	if (input.compatibilityOnly && selection.mode === "reuse") selection = { mode: "unknown" };
	return {
		...selection,
		receipt(finalManifest: string): CachePreparationReceipt {
			const { mode, history, sha256 } = selection;
			let manifest: CachePreparationReceipt["manifest"] = "unknown";
			if (base && mode !== "conflict") {
				const final = imageCacheManifest(finalManifest, scope).caches;
				const changes: Change = { added: 0, removed: 0, changed: 0, unchanged: 0 };
				for (const [name, cache] of final) {
					const old = base.caches.get(name);
					if (!old) changes.added++;
					else if (isDeepStrictEqual(cache.spec, old.spec)) changes.unchanged++;
					else changes.changed++;
				}
				for (const name of base.caches.keys()) if (!final.has(name)) changes.removed++;
				manifest = changes;
			}
			return { baseRevision: revision, mode, manifest, history: history ?? "unknown", ...(sha256 && { sha256 }) };
		},
	};
}
