import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parseAllDocuments } from "yaml";

const digestImage = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/u;
const objectName = /^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/u;
const cacheApiVersion = "eci.alibabacloud.com/v1";
const cacheResource = "imagecaches.eci.alibabacloud.com";
const ownerLabels = ["app.kubernetes.io/name", "app.kubernetes.io/managed-by", "agent-infra.agora.io/cache-owner"];
const helmRelease = "meta.helm.sh/release-name";
const helmNamespace = "meta.helm.sh/release-namespace";
const rollingWorkloads = new Set(["agent-infra-api", "agent-infra-worker"]);
const knownPhases = new Set(["Ready", "Creating", "Pending", "Failed", "ProviderFailed", "UpdateFailed"]);

class PrewarmError extends Error {}
const invalidRender = () => new PrewarmError("PREWARM_CACHE_RENDER_INVALID");
type Kube = (args: string[], input?: string) => string;
type Spec = { images: string[]; imagePullSecrets?: string[]; imageCacheSize: number };
type CacheObject = {
	apiVersion: typeof cacheApiVersion;
	kind: "ImageCache";
	metadata: { name: string; labels: Record<string, string>; annotations: Record<string, string> };
	spec: Spec;
};
type Cache = { name: string; object: CacheObject };
type RenderResource = {
	apiVersion?: string;
	kind?: string;
	metadata?: { name?: string; labels?: unknown; annotations?: unknown };
	spec?: {
		images?: unknown;
		imagePullSecrets?: unknown;
		imageCacheSize?: unknown;
		template?: { spec?: { initContainers?: { image?: unknown }[]; containers?: { image?: unknown }[] } };
	};
};
type LiveCache = {
	apiVersion?: unknown;
	kind?: unknown;
	metadata?: {
		name?: unknown; namespace?: unknown; uid?: unknown; deletionTimestamp?: unknown;
		labels?: Record<string, unknown>; annotations?: Record<string, unknown>;
	};
	spec?: { images?: unknown };
	status?: { phase?: unknown };
};

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(entry => typeof entry === "string");
}

function stringMap(value: unknown): value is Record<string, string> {
	return value !== null && typeof value === "object" && !Array.isArray(value) &&
		Object.values(value).every(entry => typeof entry === "string");
}

function renderedCache(name: string, resource: RenderResource, images: string[]): Cache {
	const { metadata, spec } = resource;
	if (!metadata || !spec || resource.apiVersion !== cacheApiVersion || name.length > 253 || !objectName.test(name))
		throw invalidRender();
	const { imageCacheSize, imagePullSecrets } = spec;
	const { labels, annotations } = metadata;
	if (Object.keys(metadata).some(key => !["name", "labels", "annotations"].includes(key)) ||
		!stringMap(labels) || labels["app.kubernetes.io/name"] !== "agent-infra" ||
		labels["app.kubernetes.io/managed-by"] !== "Helm" ||
		!objectName.test(labels["agent-infra.agora.io/cache-owner"] ?? "") ||
		!stringMap(annotations) || Object.hasOwn(annotations, helmRelease) || Object.hasOwn(annotations, helmNamespace) ||
		Object.keys(spec).some(key => !["images", "imagePullSecrets", "imageCacheSize"].includes(key)) ||
		(imagePullSecrets !== undefined && !strings(imagePullSecrets)) ||
		typeof imageCacheSize !== "number" || !Number.isSafeInteger(imageCacheSize) || imageCacheSize <= 0)
		throw invalidRender();

	return {
		name,
		object: {
			apiVersion: cacheApiVersion,
			kind: "ImageCache",
			metadata: { name, labels, annotations },
			spec: { images, ...(imagePullSecrets !== undefined && { imagePullSecrets }), imageCacheSize },
		},
	};
}

/** Select only rendered caches made entirely of API and Worker Pod images. */
export function rolloutCaches(rendered: string): Cache[] {
	let resources: Array<RenderResource | null>;
	try {
		resources = parseAllDocuments(rendered, { uniqueKeys: true, logLevel: "silent" }).map(document => {
			if (document.errors.length) throw invalidRender();
			return document.toJSON();
		});
	} catch {
		throw invalidRender();
	}
	const rollout = new Set<string>();
	const workloads = new Set<string>();
	for (const resource of resources) {
		const name = resource?.metadata?.name;
		if (resource?.kind !== "Deployment" || !name || !rollingWorkloads.has(name)) continue;
		if (resource.apiVersion !== "apps/v1" || workloads.has(name)) throw invalidRender();
		workloads.add(name);
		const pod = resource.spec?.template?.spec;
		for (const containers of [pod?.initContainers ?? [], pod?.containers ?? []]) {
			if (!Array.isArray(containers)) throw invalidRender();
			for (const container of containers) {
				const image = container?.image;
				if (typeof image === "string" && digestImage.test(image)) rollout.add(image);
			}
		}
	}

	const names = new Set<string>();
	const caches: Cache[] = [];
	for (const resource of resources) {
		if (resource?.kind !== "ImageCache") continue;
		const name = resource.metadata?.name;
		if (typeof name !== "string" || names.has(name)) throw invalidRender();
		names.add(name);
		const images = resource.spec?.images;
		if (!strings(images)) throw invalidRender();
		if (images.length > 0 && images.every(image => rollout.has(image)))
			caches.push(renderedCache(name, resource, images));
	}
	return caches.sort((left, right) => left.name.localeCompare(right.name));
}

function parseObject(output: string, name: string): LiveCache | null {
	try {
		return JSON.parse(output);
	} catch {
		throw new PrewarmError(`PREWARM_CACHE_JSON_INVALID ${name}`);
	}
}

function serverError(error: unknown): string {
	return error !== null && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
}

function readCache(kc: Kube, name: string): LiveCache | null | undefined {
	const args = ["get", cacheResource, name, "-o", "json"];
	for (let attempt = 0; ; attempt++) {
		let output: string;
		try {
			output = kc(args);
		} catch (error) {
			const stderr = serverError(error);
			// An absent API endpoint can also report NotFound. Require the exact named object.
			if (stderr.split(/\r?\n/u).includes(`Error from server (NotFound): ${cacheResource} "${name}" not found`))
				return undefined;
			const retry = /^Error from server \((?:Timeout|ServerTimeout|TooManyRequests|ServiceUnavailable|InternalError)\):/mu.test(stderr) ||
				/^(?:Unable to connect to the server|error: Get )[^\n]*(?:i\/o timeout|context deadline exceeded|TLS handshake timeout|connection refused|connection reset by peer|unexpected EOF)/mu.test(stderr);
			if (attempt === 0 && retry) continue;
			throw new PrewarmError(`PREWARM_CACHE_READ_FAILED ${name}`);
		}
		return parseObject(output, name);
	}
}

function createCache(kc: Kube, { name, object }: Cache, release: string, releaseNamespace: string) {
	const { metadata } = object;
	const manifest = JSON.stringify({ ...object, metadata: {
		...metadata,
		annotations: { ...metadata.annotations, [helmRelease]: release, [helmNamespace]: releaseNamespace },
	} });
	let output: string;
	try {
		output = kc(["create", "-f", "-", "-o", "json"], manifest);
	} catch (error) {
		if (/^Error from server \(AlreadyExists\):/mu.test(serverError(error))) return undefined;
		// The write may have reached the server. Do not replay it.
		throw new PrewarmError(`PREWARM_CACHE_CREATE_FAILED ${name}`);
	}
	return parseObject(output, name);
}

function verifyCache(live: LiveCache | null, { name, object }: Cache, release: string, releaseNamespace: string, uid?: string) {
	const metadata = live?.metadata;
	if (live?.apiVersion !== cacheApiVersion || live.kind !== "ImageCache" ||
		metadata?.name !== name || metadata.namespace !== undefined ||
		typeof metadata.uid !== "string" || !metadata.uid.trim())
		throw new PrewarmError(`PREWARM_CACHE_IDENTITY_INVALID ${name}`);
	if (uid !== undefined && metadata.uid !== uid) throw new PrewarmError(`PREWARM_CACHE_REPLACED ${name}`);
	if (metadata.deletionTimestamp != null) throw new PrewarmError(`PREWARM_CACHE_DELETING ${name}`);
	if (!ownerLabels.every(key => metadata.labels?.[key] === object.metadata.labels[key]) ||
		metadata.annotations?.[helmRelease] !== release || metadata.annotations?.[helmNamespace] !== releaseNamespace)
		throw new PrewarmError(`PREWARM_CACHE_FOREIGN ${name}`);
	if (!strings(live.spec?.images) || !isDeepStrictEqual(
		{ ...live.spec, images: [...live.spec.images].sort() },
		{ ...object.spec, images: [...object.spec.images].sort() },
	)) throw new PrewarmError(`PREWARM_CACHE_SPEC_MISMATCH ${name}`);
	return metadata.uid;
}

type Options = {
	kc: Kube; caches: Cache[]; release: string; releaseNamespace: string; timeoutMs: number;
	pollMs?: number; now?: () => number; sleep?: (milliseconds: number) => Promise<unknown>;
	log?: (message: string) => void;
};

/** Create only confirmed-absent caches, then wait as long as readiness remains possible. */
export async function prewarm({ kc, caches, release, releaseNamespace, timeoutMs, pollMs = 20_000, now = Date.now, sleep = delay, log = console.log }: Options) {
	const verified = caches.map(cache => {
		const { name } = cache;
		let live = readCache(kc, name);
		let createdUid: string | undefined;
		if (live === undefined) {
			const created = createCache(kc, cache, release, releaseNamespace);
			if (created !== undefined) createdUid = verifyCache(created, cache, release, releaseNamespace);
			live = readCache(kc, name);
			if (live === undefined) throw new PrewarmError(`PREWARM_CACHE_MISSING ${name}`);
		}
		const uid = verifyCache(live, cache, release, releaseNamespace, createdUid);
		if (createdUid !== undefined) log(`prewarm: created ImageCache ${name}`);
		return { cache, uid };
	});
	const deadline = now() + timeoutMs;
	for (;;) {
		const waiting = verified.flatMap(({ cache, uid }) => {
			const live = readCache(kc, cache.name);
			if (live === undefined) throw new PrewarmError(`PREWARM_CACHE_MISSING ${cache.name}`);
			verifyCache(live, cache, release, releaseNamespace, uid);
			const phase = live?.status?.phase;
			if (phase === "Ready") return [];
			const state = typeof phase !== "string" ? "unknown" :
				knownPhases.has(phase) ? phase : phase.endsWith("Failed") ? "Failed" : "unknown";
			return [{ name: cache.name, state }];
		});
		if (!waiting.length) {
			log(`prewarm: ${caches.length} rollout ImageCache(s) Ready`);
			return "ready";
		}
		const summary = waiting.map(({ name, state }) => `${name}=${state}`).join(", ");
		if (waiting.some(({ state }) => state.endsWith("Failed"))) {
			log(`prewarm: continuing without ready caches: ${summary}`);
			return "failed";
		}
		const remaining = deadline - now();
		if (remaining <= 0) {
			log(`prewarm: timed out; continuing: ${summary}`);
			return "timeout";
		}
		await sleep(Math.min(pollMs, remaining));
	}
}

const usage = "usage: prewarm-rollout-caches.ts --rendered <file> --release <name> --release-namespace <ns> [--timeout-minutes n]";
function commandArguments() {
	try {
		const { values: args } = parseArgs({ options: {
			rendered: { type: "string" },
			release: { type: "string" },
			"release-namespace": { type: "string" },
			"timeout-minutes": { type: "string", default: "30" },
		} });
		const { rendered, release, "release-namespace": releaseNamespace } = args;
		const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG ?? "";
		const timeout = Number(args["timeout-minutes"]);
		const label = /^[a-z0-9-]+$/u;
		if (!isAbsolute(kubeconfig) || !rendered || !isAbsolute(rendered) ||
			!release || !label.test(release) || !releaseNamespace || !label.test(releaseNamespace) ||
			!Number.isInteger(timeout) || timeout < 1 || timeout > 120) throw new Error();
		return { kubeconfig, rendered, release, releaseNamespace, timeoutMs: timeout * 60_000 };
	} catch {
		throw new PrewarmError(usage);
	}
}

if (import.meta.main) {
	try {
		const { kubeconfig, rendered, ...options } = commandArguments();
		let manifest: string;
		try {
			manifest = readFileSync(rendered, "utf8");
		} catch {
			throw new PrewarmError("PREWARM_CACHE_RENDER_UNREADABLE");
		}
		const caches = rolloutCaches(manifest);
		const kc: Kube = (args, input) => execFileSync(
			"kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args],
			{ encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] },
		);
		if (!caches.length) console.log("prewarm: no rollout-only ImageCache in the render");
		else await prewarm({ ...options, kc, caches });
	} catch (error) {
		console.error(`prewarm-rollout-caches: ${error instanceof PrewarmError ? error.message : "PREWARM_CACHE_FAILED"}`);
		process.exitCode = 2;
	}
}
