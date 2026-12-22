import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { imageByDigest } from "../runners/scale-set-contract.ts";
import {
	cacheApiVersion,
	cacheDeadlineSeconds,
	cacheOwnerLabel,
	reviewImage,
} from "./image-cache.ts";

/** The ImageCache lifetime is supplied by ACK. This window only decides when to prepare. */
export const reviewCacheRenewalWindowSeconds = 30 * 24 * 60 * 60;
const retryGeneration = 1;
const cacheKinds = ["job", "action"] as const;
type CacheKind = (typeof cacheKinds)[number];

export type ReviewCacheReference = { name: string; uid: string; id: string };
export type ReviewCacheRenewalInput = {
	schemaVersion: 1;
	name: string;
	runnerImage: string;
	jobImageRegistryHost?: string;
	caches: Record<CacheKind, ReviewCacheReference>;
};

export type ReviewCacheObject = {
	name: string;
	namespace?: string;
	uid?: string;
	owner?: string;
	images?: string[];
	reuse?: string;
	flash?: string;
	pullSecrets?: unknown;
	phase?: string;
	progress?: string;
	id?: string;
	expiresAt?: string;
	deleting?: boolean;
	creationTimestamp?: string;
};

export type ReviewCacheBackend = {
	get(name: string): Promise<ReviewCacheObject | undefined>;
	create(name: string, images: string[], owner: string): Promise<void>;
};

type CacheSnapshot = ReviewCacheReference & { expiresAt: string };
type PendingCache = { name: string; attempt: number; reference?: ReviewCacheReference };
export type ReviewCacheRenewalState = {
	schemaVersion: 1;
	name: string;
	generation: number;
	selected: Record<CacheKind, CacheSnapshot>;
	pending?: {
		generation: number;
		phase: "preparing" | "ready" | "committing";
		caches: Partial<Record<CacheKind, PendingCache>>;
	};
	updatedAt: string;
};

export type ReviewCacheSelection = {
	schemaVersion: 1;
	kind: "ack-review-cache-selection";
	name: string;
	generation: number;
	selectedAt: string;
	caches: Record<CacheKind, ReviewCacheReference>;
};

export type ReviewCacheRenewalResult = {
	schemaVersion: 1;
	kind: "ack-review-cache-renewal";
	status: "current" | "preparing" | "ready" | "switched" | "blocked" | "failed";
	name: string;
	generation: number;
	selected: Record<CacheKind, CacheSnapshot>;
	expiresAt: Record<CacheKind, string>;
	nextRenewalAt?: string;
	pending?: ReviewCacheRenewalState["pending"];
	reason?: string;
	nextSafeAction: string;
	checkedAt: string;
	controlledDrill: boolean;
};

export type ReviewCacheSelectionExpected = Record<CacheKind, ReviewCacheReference>;

const safeReasons = new Set([
	"REVIEW_CACHE_INPUT_INVALID",
	"REVIEW_CACHE_STATE_INVALID",
	"REVIEW_CACHE_STATE_MISMATCH",
	"REVIEW_CACHE_CURRENT_MISSING",
	"REVIEW_CACHE_SOURCE_MISMATCH",
	"REVIEW_CACHE_CURRENT_NOT_READY",
	"REVIEW_CACHE_CURRENT_EXPIRY_INVALID",
	"REVIEW_CACHE_NEXT_MISSING",
	"REVIEW_CACHE_NEXT_SOURCE_MISMATCH",
	"REVIEW_CACHE_NEXT_NOT_READY",
	"REVIEW_CACHE_NEXT_EXPIRY_INVALID",
	"REVIEW_CACHE_CREATE_FAILED",
	"REVIEW_CACHE_PREPARATION_TIMEOUT",
	"REVIEW_CACHE_SELECTION_REQUIRED",
	"REVIEW_CACHE_SELECTION_FAILED",
	"REVIEW_CACHE_STATE_WRITE_FAILED",
	"REVIEW_CACHE_ALREADY_RUNNING",
	"REVIEW_CACHE_KUBERNETES_REQUEST_FAILED",
]);

function record(value: unknown, reason = "REVIEW_CACHE_INPUT_INVALID") {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(reason);
	return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: string[], reason: string) {
	if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(reason);
}

function reference(value: unknown, name: string, kind: CacheKind): ReviewCacheReference {
	const item = record(value);
	exactKeys(item, ["name", "uid", "id"], "REVIEW_CACHE_INPUT_INVALID");
	if (
		typeof item.name !== "string" ||
		item.name.length > 63 ||
		!item.name.startsWith(`${name}-${kind}-`) ||
		!/^[a-z][a-z0-9-]*[a-z0-9]$/u.test(item.name) ||
		typeof item.uid !== "string" ||
		!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(item.uid) ||
		typeof item.id !== "string" ||
		!/^imc-[a-z0-9]{1,64}$/u.test(item.id)
	) {
		throw new Error("REVIEW_CACHE_INPUT_INVALID");
	}
	return { name: item.name, uid: item.uid, id: item.id };
}

function registryHost(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "string" ||
		value.length > 253 ||
		value.split(".").length < 2 ||
		value.split(".").some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))
	) {
		throw new Error("REVIEW_CACHE_INPUT_INVALID");
	}
	return value;
}

/** Parse the private maintenance input. It intentionally excludes GitHub and workload fields. */
export function reviewCacheRenewalInput(value: unknown): ReviewCacheRenewalInput {
	const item = record(value);
	exactKeys(item, ["schemaVersion", "name", "runnerImage", "jobImageRegistryHost", "caches"], "REVIEW_CACHE_INPUT_INVALID");
	if (
		item.schemaVersion !== 1 ||
		typeof item.name !== "string" ||
		!/^[a-z][a-z0-9-]*[a-z0-9]$/u.test(item.name) ||
		!item.name.endsWith("-review") ||
		item.name.length > 30 ||
		typeof item.runnerImage !== "string" ||
		!imageByDigest.test(item.runnerImage)
	) {
		throw new Error("REVIEW_CACHE_INPUT_INVALID");
	}
	const caches = record(item.caches);
	exactKeys(caches, ["job", "action"], "REVIEW_CACHE_INPUT_INVALID");
	if (!Object.hasOwn(caches, "job") || !Object.hasOwn(caches, "action")) throw new Error("REVIEW_CACHE_INPUT_INVALID");
	const parsed = {
		schemaVersion: 1,
		name: item.name,
		runnerImage: item.runnerImage,
		...(registryHost(item.jobImageRegistryHost) ? { jobImageRegistryHost: item.jobImageRegistryHost as string } : {}),
		caches: {
			job: reference(caches.job, item.name, "job"),
			action: reference(caches.action, item.name, "action"),
		},
	};
	if (
		parsed.caches.job.uid === parsed.caches.action.uid ||
		parsed.caches.job.id === parsed.caches.action.id
	) {
		throw new Error("REVIEW_CACHE_INPUT_INVALID");
	}
	return parsed;
}

export function reviewCacheImages(input: ReviewCacheRenewalInput, kind: CacheKind): string[] {
	const pullImage = input.jobImageRegistryHost ? `${input.jobImageRegistryHost}/${reviewImage}` : reviewImage;
	return kind === "job" ? [pullImage, input.runnerImage] : [pullImage];
}

function sameImages(actual: unknown, expected: string[]) {
	return (
		Array.isArray(actual) &&
		actual.length === expected.length &&
		[...new Set(actual)].length === expected.length &&
		expected.every((image) => actual.includes(image))
	);
}

function iso(value: unknown): value is string {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(value) && Number.isFinite(Date.parse(value));
}

function identity(cache: ReviewCacheObject | undefined, input: ReviewCacheRenewalInput, kind: CacheKind, ref: ReviewCacheReference, next: boolean) {
	const images = reviewCacheImages(input, kind);
	if (
		!cache ||
		cache.name !== ref.name ||
		cache.namespace ||
		cache.uid !== ref.uid ||
		cache.id !== ref.id ||
		cache.owner !== input.name ||
		!sameImages(cache.images, images) ||
		cache.reuse !== "false" ||
		cache.flash === "true" ||
		(cache.pullSecrets !== undefined && (!Array.isArray(cache.pullSecrets) || cache.pullSecrets.length !== 0)) ||
		cache.deleting
	) {
		throw new Error(next ? "REVIEW_CACHE_NEXT_SOURCE_MISMATCH" : "REVIEW_CACHE_SOURCE_MISMATCH");
	}
}

function ready(cache: ReviewCacheObject | undefined, next: boolean) {
	if (!cache || cache.phase !== "Ready" || cache.progress !== "100%" || typeof cache.id !== "string") {
		throw new Error(next ? "REVIEW_CACHE_NEXT_NOT_READY" : "REVIEW_CACHE_CURRENT_NOT_READY");
	}
	if (!iso(cache.expiresAt)) throw new Error(next ? "REVIEW_CACHE_NEXT_EXPIRY_INVALID" : "REVIEW_CACHE_CURRENT_EXPIRY_INVALID");
}

function snapshot(cache: ReviewCacheObject, ref: ReviewCacheReference): CacheSnapshot {
	if (!iso(cache.expiresAt)) throw new Error("REVIEW_CACHE_CURRENT_EXPIRY_INVALID");
	return { ...ref, expiresAt: cache.expiresAt };
}

function generatedName(name: string, kind: CacheKind, generation: number, attempt = 0) {
	const base = `${name}-${kind}-g${generation}`;
	return attempt ? `${base}-retry${attempt}` : base;
}

function safeError(error: unknown) {
	const reason = error instanceof Error ? error.message : "";
	return safeReasons.has(reason) ? reason : "REVIEW_CACHE_KUBERNETES_REQUEST_FAILED";
}

function nextAction(reason: string | undefined) {
	if (!reason) return "run the next trusted review-cache maintenance cycle";
	if (reason.includes("SOURCE_MISMATCH") || reason === "REVIEW_CACHE_CURRENT_MISSING") return "repair the controlled cache references and rerun the trusted maintenance entry";
	if (reason.includes("NOT_READY") || reason.includes("TIMEOUT") || reason.includes("CREATE_FAILED")) return "leave the selected generation in place and rerun after the cache provider recovers";
	if (reason.includes("SELECTION")) return "retry the idempotent controlled selection installation before changing the selected generation";
	if (reason === "REVIEW_CACHE_ALREADY_RUNNING") return "wait for the active trusted maintenance invocation to finish";
	return "inspect the redacted receipt, repair the controlled input, and rerun the trusted maintenance entry";
}

function initialState(input: ReviewCacheRenewalInput): ReviewCacheRenewalState {
	const empty = (kind: CacheKind): CacheSnapshot => ({ ...input.caches[kind], expiresAt: "" });
	return {
		schemaVersion: 1,
		name: input.name,
		generation: 1,
		selected: { job: empty("job"), action: empty("action") },
		updatedAt: new Date(0).toISOString(),
	};
}

function sameReference(a: ReviewCacheReference, b: ReviewCacheReference) {
	return a.name === b.name && a.uid === b.uid && a.id === b.id;
}

export function reviewCacheSelection(value: unknown, name?: string): ReviewCacheSelection {
	const item = record(value, "REVIEW_CACHE_SELECTION_INVALID");
	exactKeys(item, ["schemaVersion", "kind", "name", "generation", "selectedAt", "caches"], "REVIEW_CACHE_SELECTION_INVALID");
	if (
		item.schemaVersion !== 1 ||
		item.kind !== "ack-review-cache-selection" ||
		typeof item.name !== "string" ||
		(name !== undefined && item.name !== name) ||
		!Number.isInteger(item.generation) ||
		(item.generation as number) < 1 ||
		typeof item.selectedAt !== "string" ||
		!iso(item.selectedAt)
	) {
		throw new Error("REVIEW_CACHE_SELECTION_INVALID");
	}
	const caches = record(item.caches, "REVIEW_CACHE_SELECTION_INVALID");
	exactKeys(caches, ["job", "action"], "REVIEW_CACHE_SELECTION_INVALID");
	const parsed = {
		schemaVersion: 1 as const,
		kind: "ack-review-cache-selection" as const,
		name: item.name,
		generation: item.generation as number,
		selectedAt: item.selectedAt,
		caches: {
			job: reference(caches.job, item.name, "job"),
			action: reference(caches.action, item.name, "action"),
		},
	};
	if (parsed.caches.job.uid === parsed.caches.action.uid || parsed.caches.job.id === parsed.caches.action.id) {
		throw new Error("REVIEW_CACHE_SELECTION_INVALID");
	}
	return parsed;
}

export function validateReviewCacheRenewalState(value: unknown, input: ReviewCacheRenewalInput): ReviewCacheRenewalState {
	const state = record(value, "REVIEW_CACHE_STATE_INVALID");
	if (state.schemaVersion !== 1 || state.name !== input.name || !Number.isInteger(state.generation) || (state.generation as number) < 1) throw new Error("REVIEW_CACHE_STATE_INVALID");
	const selected = record(state.selected, "REVIEW_CACHE_STATE_INVALID");
	const result: ReviewCacheRenewalState = {
		schemaVersion: 1 as const,
		name: input.name,
		generation: state.generation as number,
		selected: {} as Record<CacheKind, CacheSnapshot>,
		updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : new Date(0).toISOString(),
	};
	for (const kind of cacheKinds) {
		const item = record(selected[kind], "REVIEW_CACHE_STATE_INVALID");
		const { expiresAt, ...referenceValue } = item;
		const ref = reference(referenceValue, input.name, kind);
		if (typeof expiresAt !== "string") throw new Error("REVIEW_CACHE_STATE_INVALID");
		if (expiresAt && !iso(expiresAt)) throw new Error("REVIEW_CACHE_STATE_INVALID");
		if (referenceGeneration(ref) !== result.generation) throw new Error("REVIEW_CACHE_STATE_INVALID");
		result.selected[kind] = { ...ref, expiresAt };
	}
	if (state.pending !== undefined) {
		const pending = record(state.pending, "REVIEW_CACHE_STATE_INVALID");
		const caches = record(pending.caches, "REVIEW_CACHE_STATE_INVALID");
		if (!Number.isInteger(pending.generation) || (pending.generation as number) !== result.generation + 1 || !["preparing", "ready", "committing"].includes(String(pending.phase))) throw new Error("REVIEW_CACHE_STATE_INVALID");
		const next: Partial<Record<CacheKind, PendingCache>> = {};
		for (const kind of cacheKinds) {
			if (!Object.hasOwn(caches, kind)) continue;
			const item = record(caches[kind], "REVIEW_CACHE_STATE_INVALID");
			if (typeof item.name !== "string" || !Number.isInteger(item.attempt) || (item.attempt as number) < 0 || (item.attempt as number) > retryGeneration || item.name !== generatedName(input.name, kind, pending.generation, item.attempt as number)) throw new Error("REVIEW_CACHE_STATE_INVALID");
			const pendingCache: PendingCache = { name: item.name, attempt: item.attempt as number };
			if (item.reference !== undefined) pendingCache.reference = reference(item.reference, input.name, kind);
			next[kind] = pendingCache;
		}
		result.pending = { generation: pending.generation as number, phase: pending.phase as "preparing" | "ready" | "committing", caches: next };
	}
	return result;
}

function resultBase(input: ReviewCacheRenewalInput, state: ReviewCacheRenewalState, now: number, controlledDrill: boolean): ReviewCacheRenewalResult {
	return {
		schemaVersion: 1,
		kind: "ack-review-cache-renewal",
		status: "current",
		name: input.name,
		generation: state.generation,
		selected: state.selected,
		expiresAt: { job: state.selected.job.expiresAt, action: state.selected.action.expiresAt },
		nextRenewalAt: iso(state.selected.job.expiresAt) && iso(state.selected.action.expiresAt)
			? new Date(Math.min(Date.parse(state.selected.job.expiresAt), Date.parse(state.selected.action.expiresAt)) - reviewCacheRenewalWindowSeconds * 1000).toISOString()
			: undefined,
		...(state.pending ? { pending: state.pending } : {}),
		nextSafeAction: nextAction(undefined),
		checkedAt: new Date(now).toISOString(),
		controlledDrill,
	};
}

export async function renewReviewCaches(options: {
	input: ReviewCacheRenewalInput;
	backend: ReviewCacheBackend;
	state?: ReviewCacheRenewalState;
	now?: () => number;
	timeoutMs?: number;
	sleep?: (milliseconds: number) => Promise<void>;
	mode?: "renew" | "recover" | "status";
	controlledDrill?: boolean;
	saveState?: (state: ReviewCacheRenewalState) => Promise<void>;
	commitSelection?: (selection: ReviewCacheSelection, expected: ReviewCacheSelectionExpected) => Promise<void>;
}): Promise<ReviewCacheRenewalResult> {
	const now = options.now ?? Date.now;
	const currentTime = now();
	let state: ReviewCacheRenewalState | undefined;
	try {
		const input = reviewCacheRenewalInput(options.input);
		state = options.state ? validateReviewCacheRenewalState(options.state, input) : initialState(input);
		const activeState = state;
		const save = async () => {
			activeState.updatedAt = new Date(now()).toISOString();
			try {
				await options.saveState?.(activeState);
			} catch {
				throw new Error("REVIEW_CACHE_STATE_WRITE_FAILED");
			}
		};
		const base = () => resultBase(input, activeState, now(), options.controlledDrill ?? false);
		const current: Record<CacheKind, ReviewCacheObject> = {} as Record<CacheKind, ReviewCacheObject>;
		for (const kind of cacheKinds) {
			const currentReference = activeState.selected[kind];
			const value = await options.backend.get(currentReference.name);
			if (!value) throw new Error("REVIEW_CACHE_CURRENT_MISSING");
			identity(value, input, kind, currentReference, false);
			ready(value, false);
			current[kind] = value;
			activeState.selected[kind] = snapshot(value, currentReference);
		}
		const expiry = Math.min(...cacheKinds.map((kind) => Date.parse(current[kind].expiresAt!)));
		const due = currentTime >= expiry - reviewCacheRenewalWindowSeconds * 1000;
		const mode = options.mode ?? "renew";
		if (mode !== "status") await save();
		if (mode === "status" || !due) {
			const result = base();
			result.nextSafeAction = nextAction(undefined);
			return result;
		}
		if (activeState.pending === undefined) {
			activeState.pending = { generation: activeState.generation + 1, phase: "preparing", caches: {} };
			await save();
		}
		const pending = activeState.pending;
		const timeoutMs = options.timeoutMs ?? 0;
		const sleep = options.sleep ?? (async (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
		const deadline = now() + timeoutMs;
		for (const kind of cacheKinds) {
			let entry = pending.caches[kind] ?? { name: generatedName(input.name, kind, pending.generation), attempt: 0 };
			pending.caches[kind] = entry;
			while (true) {
				let value = await options.backend.get(entry.name);
				if (!value) {
					try {
						await options.backend.create(entry.name, reviewCacheImages(input, kind), input.name);
					} catch {
						value = await options.backend.get(entry.name);
						if (!value) throw new Error("REVIEW_CACHE_CREATE_FAILED");
					}
					await save();
					value ??= await options.backend.get(entry.name);
				}
				if (value) {
					if (value.name !== entry.name) throw new Error("REVIEW_CACHE_NEXT_SOURCE_MISMATCH");
					if (entry.reference && (value.uid !== entry.reference.uid || value.id !== entry.reference.id)) throw new Error("REVIEW_CACHE_NEXT_SOURCE_MISMATCH");
					if (value.namespace || value.owner !== input.name || !sameImages(value.images, reviewCacheImages(input, kind)) || value.reuse !== "false" || value.flash === "true" || (value.pullSecrets !== undefined && (!Array.isArray(value.pullSecrets) || value.pullSecrets.length !== 0)) || value.deleting) throw new Error("REVIEW_CACHE_NEXT_SOURCE_MISMATCH");
					if (["Failed", "ProviderFailed", "Expired", "UpdateFailed"].includes(value.phase ?? "")) {
						if (entry.attempt >= retryGeneration) throw new Error("REVIEW_CACHE_NEXT_NOT_READY");
						entry = { name: generatedName(input.name, kind, pending.generation, entry.attempt + 1), attempt: entry.attempt + 1 };
						pending.caches[kind] = entry;
						await save();
						continue;
					}
					if (value.phase === "Ready") {
						if (value.progress !== "100%" || !value.id || !/^imc-[a-z0-9]{1,64}$/u.test(value.id) || !iso(value.expiresAt) || Date.parse(value.expiresAt) <= now() + cacheDeadlineSeconds * 1000) throw new Error("REVIEW_CACHE_NEXT_EXPIRY_INVALID");
						entry.reference = { name: entry.name, uid: value.uid ?? "", id: value.id };
						if (!entry.reference.uid) throw new Error("REVIEW_CACHE_NEXT_SOURCE_MISMATCH");
						await save();
						break;
					}
				}
				if (timeoutMs <= 0 || now() >= deadline) throw new Error("REVIEW_CACHE_PREPARATION_TIMEOUT");
				await sleep(Math.min(10_000, deadline - now()));
			}
		}
		pending.phase = "ready";
		await save();
		const references = {} as Record<CacheKind, ReviewCacheReference>;
		const snapshots = {} as Record<CacheKind, CacheSnapshot>;
		for (const kind of cacheKinds) {
			const entry = pending.caches[kind];
			if (!entry?.reference) throw new Error("REVIEW_CACHE_NEXT_NOT_READY");
			const value = await options.backend.get(entry.name);
			identity(value, input, kind, entry.reference, true);
			ready(value, true);
			if (Date.parse(value!.expiresAt!) <= now() + cacheDeadlineSeconds * 1000) throw new Error("REVIEW_CACHE_NEXT_EXPIRY_INVALID");
			references[kind] = entry.reference;
			snapshots[kind] = snapshot(value!, entry.reference);
		}
		if (references.job.uid === references.action.uid || references.job.id === references.action.id) throw new Error("REVIEW_CACHE_NEXT_SOURCE_MISMATCH");
		pending.phase = "committing";
		await save();
		if (!options.commitSelection) throw new Error("REVIEW_CACHE_SELECTION_REQUIRED");
		try {
			await options.commitSelection({
				schemaVersion: 1,
				kind: "ack-review-cache-selection",
				name: input.name,
				generation: pending.generation,
				selectedAt: new Date(now()).toISOString(),
				caches: references,
			}, activeState.selected);
		} catch {
			throw new Error("REVIEW_CACHE_SELECTION_FAILED");
		}
		activeState.generation = pending.generation;
		activeState.selected = snapshots;
		delete activeState.pending;
		await save();
		const result = resultBase(input, activeState, now(), options.controlledDrill ?? false);
		result.status = "switched";
		result.nextSafeAction = nextAction(undefined);
		return result;
	} catch (error) {
		const reason = safeError(error);
		const input = (() => {
			try {
				return reviewCacheRenewalInput(options.input);
			} catch {
				return undefined;
			}
		})();
		const fallbackState = state ?? (input ? initialState(input) : undefined);
		if (!fallbackState || !input) {
			return {
				schemaVersion: 1,
				kind: "ack-review-cache-renewal",
				status: "failed",
				name: "unknown",
				generation: 0,
				selected: {} as Record<CacheKind, CacheSnapshot>,
				expiresAt: {} as Record<CacheKind, string>,
				reason,
				nextSafeAction: nextAction(reason),
				checkedAt: new Date(currentTime).toISOString(),
				controlledDrill: options.controlledDrill ?? false,
			};
		}
		const result = resultBase(input, fallbackState, now(), options.controlledDrill ?? false);
		result.status = reason === "REVIEW_CACHE_PREPARATION_TIMEOUT" ? "preparing" : reason.includes("NOT_READY") || reason.includes("TIMEOUT") ? "blocked" : "failed";
		result.reason = reason;
		result.nextSafeAction = nextAction(reason);
		return result;
	}
}

function kubeValue(value: any): ReviewCacheObject {
	return {
		name: value?.metadata?.name,
		namespace: value?.metadata?.namespace,
		uid: value?.metadata?.uid,
		owner: value?.metadata?.labels?.[cacheOwnerLabel],
		images: value?.spec?.images,
		reuse: value?.metadata?.annotations?.["k8s.aliyun.com/imc-enable-reuse"],
		flash: value?.metadata?.annotations?.["k8s.aliyun.com/imc-enable-flash"],
		pullSecrets: value?.spec?.imagePullSecrets,
		phase: value?.status?.phase,
		progress: value?.status?.progress,
		id: value?.status?.imageCacheId,
		expiresAt: value?.status?.expireDateTime,
		deleting: Boolean(value?.metadata?.deletionTimestamp),
		creationTimestamp: value?.metadata?.creationTimestamp,
	};
}

export function kubernetesReviewCacheBackend(kubeconfig: string): ReviewCacheBackend {
	assert(typeof kubeconfig === "string" && kubeconfig.startsWith("/"), "REVIEW_CACHE_INPUT_INVALID");
	const command = (args: string[], input?: string) => {
		try {
			return execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], {
				input,
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe"],
				timeout: 40_000,
			});
		} catch {
			throw new Error("REVIEW_CACHE_KUBERNETES_REQUEST_FAILED");
		}
	};
	return {
		async get(name) {
			const raw = command(["get", "imagecache", name, "--ignore-not-found", "-o", "json"]);
			return raw.trim() ? kubeValue(JSON.parse(raw)) : undefined;
		},
		async create(name, images, owner) {
			command(
				["create", "-f", "-"],
				JSON.stringify({
					apiVersion: cacheApiVersion,
					kind: "ImageCache",
					metadata: { name, labels: { [cacheOwnerLabel]: owner }, annotations: { "k8s.aliyun.com/imc-enable-reuse": "false" } },
					spec: { images },
				}),
			);
		},
	};
}

async function atomicJson(path: string, value: unknown) {
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	await rename(temporary, path);
}

function referenceGeneration(reference: ReviewCacheReference) {
	const match = /-g(\d+)(?:-retry\d+)?$/u.exec(reference.name);
	return match ? Number(match[1]) : undefined;
}

/** Install the re-render input only when the persisted pointer still names the expected generation. */
export async function commitReviewCacheSelection(
	path: string,
	selection: ReviewCacheSelection,
	expected: ReviewCacheSelectionExpected,
) {
	if (!path.startsWith("/")) throw new Error("REVIEW_CACHE_SELECTION_FAILED");
	const next = reviewCacheSelection(selection);
	const expectedGeneration = referenceGeneration(expected.job);
	if (expectedGeneration === undefined || expectedGeneration !== referenceGeneration(expected.action) || next.generation !== expectedGeneration + 1) {
		throw new Error("REVIEW_CACHE_SELECTION_FAILED");
	}
	let current: ReviewCacheSelection | undefined;
	try {
		current = reviewCacheSelection(JSON.parse(await readFile(path, "utf8")), next.name);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw new Error("REVIEW_CACHE_SELECTION_FAILED");
		if (expectedGeneration !== 1) {
			throw new Error("REVIEW_CACHE_SELECTION_FAILED");
		}
	}
	if (current) {
		if (current.generation === next.generation && sameReference(current.caches.job, next.caches.job) && sameReference(current.caches.action, next.caches.action)) return;
		if (current.generation !== expectedGeneration || !sameReference(current.caches.job, expected.job) || !sameReference(current.caches.action, expected.action)) {
			throw new Error("REVIEW_CACHE_SELECTION_FAILED");
		}
	}
	await atomicJson(path, next);
}

async function readState(path: string, input: ReviewCacheRenewalInput) {
	try {
		return validateReviewCacheRenewalState(JSON.parse(await readFile(path, "utf8")), input);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

async function withStateLock<T>(path: string, action: () => Promise<T>): Promise<T> {
	const lockPath = `${path}.lock`;
	let handle;
	try {
		handle = await open(lockPath, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw new Error("REVIEW_CACHE_ALREADY_RUNNING");
		throw error;
	}
	try {
		return await action();
	} finally {
		await handle.close();
		try {
			await unlink(lockPath);
		} catch {
			// A stale lock is safer than accidentally overlapping a maintenance run.
		}
	}
}

async function main() {
	const { values } = parseArgs({
		options: {
			action: { type: "string", default: "renew" },
			input: { type: "string" },
			kubeconfig: { type: "string" },
			state: { type: "string" },
			"selection-output": { type: "string" },
			output: { type: "string" },
			"controlled-drill": { type: "boolean", default: false },
		},
	});
	if (!values.input || !values.kubeconfig || !values.state || !values.output) throw new Error("REVIEW_CACHE_INPUT_INVALID");
	const mode = values.action === "status" ? "status" : values.action === "recover" ? "recover" : values.action === "renew" ? "renew" : undefined;
	if (!mode) throw new Error("REVIEW_CACHE_INPUT_INVALID");
	const result = await withStateLock(values.state, async () => {
		const input = reviewCacheRenewalInput(JSON.parse(await readFile(values.input!, "utf8")));
		const state = await readState(values.state!, input);
		const selectionOutput = values["selection-output"];
		return renewReviewCaches({
			input,
			backend: kubernetesReviewCacheBackend(values.kubeconfig!),
			state,
			mode,
			controlledDrill: values["controlled-drill"],
			saveState: async (next) => atomicJson(values.state!, next),
			commitSelection: mode === "status" || !selectionOutput ? undefined : async (selection, expected) => commitReviewCacheSelection(selectionOutput, selection, expected),
		});
	});
	await atomicJson(values.output, result);
	if (result.status === "failed" || result.status === "blocked") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
	console.error("REVIEW_CACHE_RENEWAL_FAILED");
	process.exitCode = 1;
});
