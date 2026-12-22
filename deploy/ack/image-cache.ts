import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const cacheOwner = "agent-infra-release-cache-v1";
const digest = /^sha256:[a-f0-9]{64}$/u;
const image = /^ghcr\.io\/agoraio-extensions\/agent-infra\/[a-z0-9][a-z0-9._-]*@sha256:[a-f0-9]{64}$/u;
// The cluster ImageCache inventory allows one release to retain up to 48 distinct
// image groups. Keep the parser aligned with that object budget so an upgrade can
// retain older caches while preparing the new source-bound set.
const cachePlanGroupBudget = 48;
export type CachePlan = { schemaVersion: 1; sourceSha: string; platform: "linux/amd64"; groups: string[][] };
export type CacheState = { name: string; id?: string; phase?: string; images: string[]; owner?: string; expiresAt?: string; deleting?: boolean };
export type CacheBackend = { namePrefix?: string; get(name: string): Promise<CacheState | undefined>; create(name: string, images: string[]): Promise<void> };
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function parseCachePlan(value: any): CachePlan {
	assert(value?.schemaVersion === 1 && /^[a-f0-9]{40}$/u.test(value.sourceSha) && value.platform === "linux/amd64", "CACHE_PLAN_INVALID");
	assert(Array.isArray(value.groups) && value.groups.length > 0 && value.groups.length <= 48, "CACHE_PLAN_INVALID");
	const groups = value.groups.map((group: unknown) => {
		assert(Array.isArray(group) && group.length > 0 && group.length <= 8 && group.every((ref) => typeof ref === "string" && image.test(ref)), "CACHE_IMAGE_INVALID");
		return [...new Set(group)].sort();
	});
	const uniqueGroups = [...new Map(groups.map((g: string[]) => [hash(g), g])).values()] as string[][];
	assert(uniqueGroups.length <= cachePlanGroupBudget, "CACHE_GROUP_BUDGET_EXCEEDED");
	return { schemaVersion: 1, sourceSha: value.sourceSha, platform: "linux/amd64", groups: uniqueGroups };
}

const cacheReleaseNames = [
	"agent-runtime-host",
	"agent-runtime-codex",
	"agent-runtime-claude",
	"agent-runtime-opencode",
	"agent-runtime-pi",
	"custom-agent-base",
];
const releaseOnlyNames = ["agents-anywhere-adapter", "ack-4438-receiver"];
const releaseRepositoryPrefix = "ghcr.io/agoraio-extensions/agent-infra/";
const versionTag = /^v[0-9]+\.[0-9]+\.[0-9]+(?:[-.][a-zA-Z0-9.-]+)?$/u;
const stableTag = /^v[0-9]+\.[0-9]+\.[0-9]+$/u;

export function planFromIndexes(lines: string, sourceSha: string): CachePlan {
	const rows = lines.trim().split("\n").map((line) => JSON.parse(line));
	const entries = rows.filter((row) => !Object.hasOwn(row, "sourceTag"));
	const promotions = rows.filter((row) => Object.hasOwn(row, "sourceTag"));

	// Each historical catalog is a prefix of the publisher's current image list.
	const additions = entries.length - cacheReleaseNames.length;
	assert(additions >= 0 && additions <= releaseOnlyNames.length, "CACHE_RELEASE_INCOMPLETE");
	const names = new Set([...cacheReleaseNames, ...releaseOnlyNames.slice(0, additions)]);
	const latestDigests = new Map<string, string>();
	const groups: string[][] = [];
	let releaseTag: string | undefined;

	for (const entry of entries) {
		assert(entry.commitSha === sourceSha && typeof entry.indexDigest === "string" &&
			digest.test(entry.indexDigest) && entry.digest === entry.indexDigest, "CACHE_RELEASE_SOURCE_MISMATCH");
		assert(typeof entry.reference === "string" && entry.reference.startsWith(releaseRepositoryPrefix), "CACHE_RELEASE_INCOMPLETE");
		const [name, tag, extra] = entry.reference.slice(releaseRepositoryPrefix.length).split(":");
		assert(names.delete(name), "CACHE_RELEASE_INCOMPLETE");
		assert(extra === undefined && (tag === `release-${sourceSha}` || versionTag.test(tag)), "CACHE_RELEASE_TAG_INVALID");
		releaseTag ??= tag;
		assert(tag === releaseTag, "CACHE_RELEASE_TAG_INVALID");

		const amd64 = entry.platformDigests?.["linux/amd64"];
		const arm64 = entry.platformDigests?.["linux/arm64"];
		assert(typeof amd64 === "string" && digest.test(amd64) && amd64 !== entry.indexDigest, "CACHE_RELEASE_ARCH_INVALID");
		// A current index has one amd64 child. Still validate both children of historical indexes.
		if (arm64 !== undefined) {
			assert(typeof arm64 === "string" && digest.test(arm64) && arm64 !== entry.indexDigest &&
				arm64 !== amd64, "CACHE_RELEASE_ARCH_INVALID");
		}
		if (Object.hasOwn(entry, "platforms")) {
			assert(entry.platforms?.["linux/amd64"] === amd64 &&
				entry.platforms?.["linux/arm64"] === arm64, "CACHE_RELEASE_ARCH_INVALID");
		}

		const repository = `${releaseRepositoryPrefix}${name}`;
		if (cacheReleaseNames.includes(name)) groups.push([`${repository}@${amd64}`]);
		if (name !== "ack-4438-receiver") latestDigests.set(`${repository}:latest`, entry.indexDigest);
	}

	if (promotions.length > 0) {
		assert(releaseTag && stableTag.test(releaseTag) && promotions.length === latestDigests.size, "CACHE_PROMOTION_INVALID");
		for (const promotion of promotions) {
			const indexDigest = latestDigests.get(promotion.reference);
			assert(indexDigest && promotion.digest === indexDigest && promotion.sourceTag === releaseTag &&
				promotion.commitSha === sourceSha, "CACHE_PROMOTION_INVALID");
			latestDigests.delete(promotion.reference);
		}
	}

	return parseCachePlan({ schemaVersion: 1, sourceSha, platform: "linux/amd64", groups });
}

export function cacheName(images: string[], prefix = "agent-infra-imc") {
	assert(/^[a-z0-9-]{1,40}$/u.test(prefix), "CACHE_NAME_INVALID");
	return `${prefix}-${hash({ platform: "linux/amd64", images: [...images].sort() }).slice(0, 32)}`;
}

export const retireConfirmation = "RETIRE_OWNED_IMAGE_CACHES";
export type OwnedCache = { name: string; uid: string; id?: string; createdAt: string; owner?: string; deleting?: boolean; images: string[] };
export type RetireBackend = {
	namePrefix?: string;
	inventory(): Promise<OwnedCache[]>;
	admissionCacheIds(): Promise<string[]>;
	/** Images of every live Pod in the cluster: caches that active Agents still start from stay. */
	inUseImages(): Promise<string[]>;
	remove(cache: OwnedCache): Promise<void>;
};

/** Cache IDs pinned by a strict Session admission policy (`imagePullPolicy: Never`) must never be retired. */
export function admissionCacheIds(policies: unknown[]): string[] {
	const ids = new Set<string>();
	for (const policy of policies as { metadata?: { name?: string }; spec?: { variables?: { name?: string; expression?: unknown }[] } }[]) {
		if (!policy?.metadata?.name?.endsWith("-session-image-cache")) continue;
		const variable = policy.spec?.variables?.find((entry) => entry?.name === "caches");
		assert(typeof variable?.expression === "string", "CACHE_ADMISSION_UNREADABLE");
		let map: unknown;
		try { map = JSON.parse(variable.expression); } catch { throw new Error("CACHE_ADMISSION_UNREADABLE"); }
		assert(map && typeof map === "object" && !Array.isArray(map), "CACHE_ADMISSION_UNREADABLE");
		for (const id of Object.keys(map)) ids.add(id);
	}
	return [...ids].sort();
}

/** A template is the set of image repositories a cache holds; each distinct digest set is one version of it. */
const templateOf = (images: string[]) => [...new Set(images.map((ref) => ref.split("@")[0]))].sort().join(",");

/**
 * Keeps two versions per template: the latest one waiting for upgrade (the current plan, or the newest
 * created version of a template the plan does not cover) and the current one (pinned by a strict
 * admission policy or used by a live Pod; every environment's current version stays). Everything else
 * owned by the release cache owner is retired, oldest first. Foreign and already deleting objects are
 * never touched.
 */
export function selectCachesToRetire(input: { caches: OwnedCache[]; plan: CachePlan; admissionIds: string[]; inUseImages: string[]; namePrefix?: string }) {
	const plan = parseCachePlan(input.plan);
	const planned = new Set(plan.groups.flatMap((images) => { const name = cacheName(images, input.namePrefix); return [name, `${name}-retry1`]; }));
	const plannedTemplates = new Set(plan.groups.map(templateOf));
	const admission = new Set(input.admissionIds);
	const inUse = new Set(input.inUseImages);
	const owned = input.caches.filter((cache) => cache.owner === cacheOwner);
	for (const cache of owned) assert(cache.uid && Number.isFinite(Date.parse(cache.createdAt)) && Array.isArray(cache.images), "CACHE_INVENTORY_INVALID");
	const newestFirst = [...owned].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.name.localeCompare(a.name));
	const latest = new Map<string, string>();
	for (const cache of newestFirst) {
		// A version already being deleted cannot be the one a template keeps.
		if (cache.deleting) continue;
		const template = templateOf(cache.images);
		if (!latest.has(template)) latest.set(template, hash([...cache.images].sort()));
	}
	const kept: Record<string, number> = { latest: 0, admission_reference: 0, in_use: 0, deleting: 0 };
	const retire: OwnedCache[] = [];
	for (const cache of [...newestFirst].reverse()) {
		const template = templateOf(cache.images);
		if (planned.has(cache.name)) kept.latest++;
		else if (cache.id && admission.has(cache.id)) kept.admission_reference++;
		else if (cache.images.some((image) => inUse.has(image))) kept.in_use++;
		else if (cache.deleting) kept.deleting++;
		else if (!plannedTemplates.has(template) && latest.get(template) === hash([...cache.images].sort())) kept.latest++;
		else retire.push(cache);
	}
	return { retire, kept, owned: owned.length, foreign: input.caches.length - owned.length };
}

/** Dry run unless `confirm` matches; every deletion re-checks identity in the backend. */
export async function retireCaches(plan: CachePlan, backend: RetireBackend, options: { confirm?: string; now?: () => number } = {}) {
	plan = parseCachePlan(plan);
	const now = options.now ?? Date.now;
	const selection = selectCachesToRetire({ caches: await backend.inventory(), plan, admissionIds: await backend.admissionCacheIds(), inUseImages: await backend.inUseImages(), namePrefix: backend.namePrefix });
	const confirmed = options.confirm === retireConfirmation;
	const retired: { name: string; createdAt: string }[] = [];
	if (confirmed) for (const cache of selection.retire) {
		await backend.remove(cache);
		retired.push({ name: cache.name, createdAt: cache.createdAt });
	}
	return {
		schemaVersion: 1, kind: "ack-image-cache-retire", sourceSha: plan.sourceSha, checkedAt: new Date(now()).toISOString(),
		status: confirmed ? "retired" : "planned", owned: selection.owned, kept: selection.kept,
		retired: confirmed ? retired : selection.retire.map((cache) => ({ name: cache.name, createdAt: cache.createdAt })),
	};
}

export function assertCacheReady(cache: CacheState, images: string[], now = Date.now()) {
	assert(cache.owner === cacheOwner && hash([...cache.images].sort()) === hash([...images].sort()), "CACHE_IDENTITY_MISMATCH");
	assert(!cache.deleting && cache.phase === "Ready" && /^imc-[a-z0-9]+$/u.test(cache.id ?? ""), "CACHE_NOT_READY");
	assert(!cache.expiresAt || (Number.isFinite(Date.parse(cache.expiresAt)) && Date.parse(cache.expiresAt) > now + 300_000), "CACHE_EXPIRED");
}

export async function ensureCaches(plan: CachePlan, backend: CacheBackend, options: { timeoutMs?: number; checkOnly?: boolean; concurrency?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; onProgress?: (caches: { name: string; id: string; images: string[] }[]) => Promise<void> } = {}) {
	plan = parseCachePlan(plan);
	const now = options.now ?? Date.now;
	const timeoutMs = options.timeoutMs ?? 1_200_000;
	assert(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1_800_000, "CACHE_TIMEOUT_INVALID");
	const concurrency = options.concurrency ?? 1;
	assert(Number.isInteger(concurrency) && concurrency > 0 && concurrency <= 8, "CACHE_CONCURRENCY_INVALID");
	const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const deadline = now() + timeoutMs;
	const results = new Map<string, { name: string; id: string; images: string[] }>();
	let progressTail: Promise<void> = Promise.resolve();
	const progress = () => {
		progressTail = progressTail.then(async () => {
			await options.onProgress?.(plan.groups.flatMap(images => {
				const key = hash([...images].sort());
				return results.get(key) ? [results.get(key)!] : [];
			}));
		});
		return progressTail;
	};
	const ensureOne = async (images: string[]) => {
		let name = cacheName(images, backend.namePrefix);
		let cache = await backend.get(name);
		if (cache && ["Failed", "ProviderFailed", "Expired", "UpdateFailed"].includes(cache.phase ?? "") ) {
			assert(cache.owner === cacheOwner && hash([...cache.images].sort()) === hash(images), "CACHE_IDENTITY_MISMATCH");
			name = `${name}-retry1`;
			cache = await backend.get(name);
		}
		if (!cache) {
			assert(!options.checkOnly, "CACHE_MISSING");
			assert(now() < deadline, "CACHE_TIMEOUT");
			await backend.create(name, images);
		}
		while (true) {
			cache = await backend.get(name);
			if (cache) {
				assert(cache.owner === cacheOwner && hash([...cache.images].sort()) === hash(images), "CACHE_IDENTITY_MISMATCH");
				if (cache.phase === "Ready") {
					assertCacheReady(cache, images, now());
					results.set(hash([...images].sort()), { name, id: cache.id!, images });
					await progress();
					break;
				}
				assert(!["Failed", "ProviderFailed", "Expired", "UpdateFailed"].includes(cache.phase ?? ""), "CACHE_PREPARATION_FAILED");
			}
			assert(!options.checkOnly, "CACHE_NOT_READY");
			assert(now() < deadline, "CACHE_TIMEOUT");
			await sleep(Math.min(10_000, deadline - now()));
		}
	};
	let next = 0;
	const worker = async () => {
		while (true) {
			const index = next++;
			if (index >= plan.groups.length) return;
			await ensureOne(plan.groups[index]);
		}
	};
	const outcomes = await Promise.allSettled(Array.from({ length: Math.min(concurrency, plan.groups.length) }, worker));
	await progressTail;
	for (const outcome of outcomes) {
		if (outcome.status === "rejected") throw outcome.reason;
	}
	const orderedResults = plan.groups.flatMap(images => {
		const key = hash([...images].sort());
		return results.get(key) ? [results.get(key)!] : [];
	});
	// Every group must have reached Ready before final validation.
	assert(orderedResults.length === plan.groups.length, "CACHE_PREPARATION_INCOMPLETE");
	// Earlier groups must still be valid after the final group finishes.
	for (const result of orderedResults) {
		const current = await backend.get(result.name);
		assert(current && current.id === result.id, "CACHE_IDENTITY_MISMATCH");
		assertCacheReady(current, result.images, now());
	}
	return { schemaVersion: 1, kind: "ack-image-cache", sourceSha: plan.sourceSha, platform: plan.platform, checkedAt: new Date(now()).toISOString(), status: "ready", caches: orderedResults, businessVerified: false };
}

export async function ensureCachesWithReceipt(plan: CachePlan, backend: CacheBackend, output: string, options: { checkOnly?: boolean; concurrency?: number; timeoutMs?: number } = {}) {
	let caches: { name: string; id: string; images: string[] }[] = [];
	const write = (status: string, reason?: string) => writeFile(output, `${JSON.stringify({ schemaVersion: 1, kind: "ack-image-cache", sourceSha: plan.sourceSha, platform: plan.platform, checkedAt: new Date().toISOString(), status, caches, businessVerified: false, ...(reason ? { reason } : {}) }, null, 2)}\n`, { mode: 0o600 });
	await write("preparing");
	try {
		const receipt = await ensureCaches(plan, backend, { ...options, onProgress: async progress => { caches = progress; await write("preparing"); } });
		await writeFile(output, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
		return receipt;
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		await write("failed", /^CACHE_[A-Z_]+$/u.test(message) ? message : "CACHE_PREPARATION_FAILED");
		throw new Error("ACK_IMAGE_CACHE_FAILED");
	}
}

export function kubernetesBackend(kubeconfig: string, namespace: string, pullSecret: string, sizeGiB = 30): CacheBackend & {
	validateTarget(): { namespaceUid: string; pullSecretUid: string };
} {
	assert(kubeconfig && /^[a-z0-9][a-z0-9-]*$/u.test(namespace) && /^[a-z0-9][a-z0-9.-]*$/u.test(pullSecret), "CACHE_TARGET_INVALID");
	assert(Number.isInteger(sizeGiB) && sizeGiB >= 20 && sizeGiB <= 100, "CACHE_SIZE_INVALID");
	const command = (args: string[], input?: string) => {
		try { return execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], { input, encoding: "utf8", timeout: 40_000, stdio: ["pipe", "pipe", "pipe"] }); }
		catch { throw new Error("CACHE_KUBERNETES_REQUEST_FAILED"); }
	};
	const validateTarget = () => {
		const namespaceRaw = command(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]);
		const target = namespaceRaw.trim() ? JSON.parse(namespaceRaw) : undefined;
		assert(target?.metadata?.name === namespace && target.metadata.uid && !target.metadata.deletionTimestamp,
			"CACHE_NAMESPACE_UNAVAILABLE");
		// Read only metadata/type into the process; registry credentials stay in the Secret.
		const [secretName, secretNamespace, secretUid, secretType, deleting] = command([
			"get", "secret", pullSecret, "-n", namespace, "--ignore-not-found", "-o",
			'jsonpath={.metadata.name}{"|"}{.metadata.namespace}{"|"}{.metadata.uid}{"|"}{.type}{"|"}{.metadata.deletionTimestamp}',
		]).trim().split("|");
		assert(secretName === pullSecret && secretNamespace === namespace && secretUid
			&& secretType === "kubernetes.io/dockerconfigjson" && !deleting, "CACHE_PULL_SECRET_INVALID");
		return { namespaceUid: target.metadata.uid, pullSecretUid: secretUid };
	};
	return {
		validateTarget,
		async get(name) {
			const raw = command(["get", "imagecache", "-n", namespace, name, "--ignore-not-found", "-o", "json"]);
			if (!raw.trim()) return undefined;
			const value = JSON.parse(raw);
			return { name: value.metadata.name, owner: value.metadata.labels?.["agent-infra.agora.io/cache-owner"], images: value.spec.images, phase: value.status?.phase, id: value.status?.imageCacheId, expiresAt: value.status?.expireDateTime, deleting: Boolean(value.metadata.deletionTimestamp) };
		},
		async create(name, images) {
			validateTarget();
			const inventory = JSON.parse(command(["get", "imagecache", "-n", namespace, "-l", `agent-infra.agora.io/cache-owner=${cacheOwner}`, "-o", "json"]));
			assert(Array.isArray(inventory.items) && inventory.items.length < 48, "CACHE_OBJECT_BUDGET_EXCEEDED");
			command(["create", "-n", namespace, "-f", "-"], JSON.stringify({ apiVersion: "eci.alibabacloud.com/v1", kind: "ImageCache", metadata: { name, labels: { "agent-infra.agora.io/cache-owner": cacheOwner }, annotations: { "k8s.aliyun.com/imc-enable-reuse": "true", "k8s.aliyun.com/imc-enable-flash": "true" } }, spec: { images, imagePullSecrets: [`${namespace}:${pullSecret}`], imageCacheSize: sizeGiB } }));
		},
	};
}

/** Operator-only backend for `retire`; the prewarm identity keeps create/get/list only. */
export function kubernetesRetireBackend(kubeconfig: string): RetireBackend {
	assert(kubeconfig, "CACHE_TARGET_INVALID");
	const command = (args: string[], input?: string) => {
		try { return execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], { input, encoding: "utf8", timeout: 40_000, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }); }
		catch { throw new Error("CACHE_KUBERNETES_REQUEST_FAILED"); }
	};
	const read = (value: any): OwnedCache => ({ name: value.metadata.name, uid: value.metadata.uid, id: value.status?.imageCacheId, createdAt: value.metadata.creationTimestamp, owner: value.metadata.labels?.["agent-infra.agora.io/cache-owner"], deleting: Boolean(value.metadata.deletionTimestamp), images: value.spec?.images });
	return {
		async inventory() {
			const inventory = JSON.parse(command(["get", "imagecache", "-l", `agent-infra.agora.io/cache-owner=${cacheOwner}`, "-o", "json"]));
			assert(Array.isArray(inventory.items), "CACHE_INVENTORY_INVALID");
			return inventory.items.map(read);
		},
		async admissionCacheIds() {
			const policies = JSON.parse(command(["get", "mutatingadmissionpolicies", "-o", "json"]));
			assert(Array.isArray(policies.items), "CACHE_ADMISSION_UNREADABLE");
			return admissionCacheIds(policies.items);
		},
		async inUseImages() {
			// Only image references are read; Pod specs, env and Secrets never leave the cluster.
			const images = command(["get", "pods", "--all-namespaces", "-o", "jsonpath={range .items[*]}{range .spec.containers[*]}{.image}{\"\\n\"}{end}{range .spec.initContainers[*]}{.image}{\"\\n\"}{end}{end}"]);
			return [...new Set(images.split("\n").map((line) => line.trim()).filter(Boolean))];
		},
		async remove(cache) {
			const raw = command(["get", "imagecache", cache.name, "--ignore-not-found", "-o", "json"]);
			if (!raw.trim()) return;
			const current = read(JSON.parse(raw));
			assert(current.owner === cacheOwner && current.uid === cache.uid && current.id === cache.id && !current.deleting, "CACHE_IDENTITY_MISMATCH");
			command(["delete", "--raw", `/apis/eci.alibabacloud.com/v1/imagecaches/${encodeURIComponent(cache.name)}`, "-f", "-"], JSON.stringify({ kind: "DeleteOptions", apiVersion: "v1", preconditions: { uid: cache.uid } }));
		},
	};
}

async function main() {
	const [action, file, output] = process.argv.slice(2);
	assert(file && output, "CACHE_ARGUMENTS_INVALID");
	if (action === "plan-release") {
		const plan = planFromIndexes(await readFile(file, "utf8"), process.env.ACK_SOURCE_SHA ?? "");
		await writeFile(output, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
		return;
	}
	assert(action === "ensure" || action === "check" || action === "retire" || action === "validate-target", "CACHE_ARGUMENTS_INVALID");
	const plan = parseCachePlan(JSON.parse(await readFile(file, "utf8")));
	assert(plan.sourceSha === process.env.ACK_SOURCE_SHA, "CACHE_RELEASE_SOURCE_MISMATCH");
	if (action === "retire") {
		const receipt = await retireCaches(plan, kubernetesRetireBackend(process.env.ACK_KUBECONFIG ?? ""), { confirm: process.env.ACK_IMAGE_CACHE_RETIRE_CONFIRM });
		await writeFile(output, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
		console.info(JSON.stringify({ status: receipt.status, owned: receipt.owned, retired: receipt.retired.length, sourceSha: plan.sourceSha }));
		return;
	}
	if (action === "validate-target") assert(process.env.ACK_IMAGE_PULL_SECRET, "CACHE_TARGET_INVALID");
	const backend = kubernetesBackend(process.env.ACK_KUBECONFIG ?? "", process.env.ACK_NAMESPACE ?? "", process.env.ACK_IMAGE_PULL_SECRET ?? "ack-ghcr-pull", Number(process.env.ACK_IMAGE_CACHE_SIZE_GIB ?? 30));
	if (action === "validate-target") {
		let receipt;
		try {
			receipt = { status: "passed", ...backend.validateTarget() };
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			receipt = { status: "failed", reason: /^CACHE_[A-Z_]+$/u.test(message) ? message : "CACHE_TARGET_INVALID" };
		}
		await writeFile(output, `${JSON.stringify({ schemaVersion: 1, kind: "ack-image-cache-target", sourceSha: plan.sourceSha,
			namespace: process.env.ACK_NAMESPACE, pullSecret: process.env.ACK_IMAGE_PULL_SECRET, ...receipt, businessVerified: false }, null, 2)}\n`, { mode: 0o600 });
		assert(receipt.status === "passed", "CACHE_TARGET_INVALID");
		return;
	}
	const timeoutMs = Number(process.env.ACK_IMAGE_CACHE_TIMEOUT_MS ?? 1_200_000);
	const concurrency = Number(process.env.ACK_IMAGE_CACHE_CONCURRENCY ?? 1);
	const receipt = await ensureCachesWithReceipt(plan, backend, output, { checkOnly: action === "check", timeoutMs, concurrency });
	console.info(JSON.stringify({ status: "ready", cacheCount: receipt.caches.length, sourceSha: plan.sourceSha }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { console.error("ACK_IMAGE_CACHE_FAILED"); process.exitCode = 1; });
