import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { pathToFileURL } from "node:url";
import { isPreviewSlot, type PreviewSlot } from "../ack/preview-slot.ts";
import { loadMirrorPublicationPlan, parseMirrorSourceMode, parseSourcePrefixes, type MirrorSourceMode } from "./image-mirror.ts";

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const imagePattern = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const manifestTypes = [
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
];
const registryTokenCap = 64 * 1024;
const mib = 1024 * 1024;
export const sourceCheckLimits = {
	batchMs: 5 * 60_000,
	requestMs: 60_000,
	batchBytes: 256 * mib,
	objectBytes: 64 * mib,
} as const;

type Selection = { name: string; digest: string; objects: string[] };
type Options = {
	sourceMode?: MirrorSourceMode;
	ghcrToken?: string;
	signal?: AbortSignal;
	sourceProtocol?: "http:";
	limits?: Partial<Record<keyof typeof sourceCheckLimits, number>>;
};
type Budget = {
	signal: AbortSignal;
	batch: AbortSignal;
	cancel?: AbortSignal;
	remaining: number;
};

type Reason =
	| "ok" | "digest_mismatch" | "invalid_manifest" | "object_not_listed"
	| "denied" | "auth_restricted" | "unavailable" | "redirect_blocked" | "interrupted"
	| "response_limit" | "batch_bytes" | "request_deadline" | "batch_deadline" | "cancelled";
type Row = {
	source: number;
	phase: "manifest" | "object";
	digest: string;
	bytes: number;
	elapsedMs: number;
	observation: "none" | "partial" | "complete";
	integrity: "unknown" | "verified" | "mismatch";
	reason: Reason;
};

class ReadFailure extends Error {
	readonly reason: Reason;
	constructor(reason: Reason) {
		super(reason);
		this.reason = reason;
	}
}

function stopReason(budget: Budget): Reason | undefined {
	if (budget.cancel?.aborted) return "cancelled";
	if (budget.batch.aborted) return "batch_deadline";
	if (budget.remaining <= 0) return "batch_bytes";
}

function get(url: URL, headers: Record<string, string>, budget: Budget, signal: AbortSignal): Promise<IncomingMessage> {
	const stopped = stopReason(budget);
	if (stopped) throw new ReadFailure(stopped);
	signal.throwIfAborted();
	const request = url.protocol === "https:" ? httpsGet : httpGet;
	return new Promise((resolve, reject) => {
		request(url, { headers, signal, agent: false }, resolve).on("error", reject);
	});
}

// Every HTTP response spends the same batch budget, including bodies discarded during authentication and redirects.
async function readBody(response: IncomingMessage, budget: Budget, limit: number, signal: AbortSignal,
	consume?: (chunk: Buffer) => void) {
	let remaining = limit;
	try {
		for await (const chunk of response) {
			const received = Math.min(chunk.length, budget.remaining);
			budget.remaining -= received;
			const accepted = Math.min(received, remaining);
			remaining -= accepted;
			if (accepted > 0) consume?.(chunk.subarray(0, accepted));
			if (chunk.length > accepted)
				throw new ReadFailure(budget.remaining === 0 ? "batch_bytes" : "response_limit");
		}
		signal.throwIfAborted();
		if (!response.complete) throw new ReadFailure("interrupted");
	} finally {
		response.destroy();
	}
}

async function readToken(response: IncomingMessage, budget: Budget, signal: AbortSignal): Promise<string> {
	const chunks: Buffer[] = [];
	if (response.statusCode !== 200) {
		await readBody(response, budget, registryTokenCap, signal);
		throw new ReadFailure("denied");
	}
	await readBody(response, budget, registryTokenCap, signal, (chunk) => chunks.push(chunk));
	const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	const token = json?.token ?? json?.access_token;
	if (typeof token !== "string" || !/^[0-9A-Za-z._~+/-]+=*$/u.test(token))
		throw new ReadFailure("denied");
	return token;
}

function bearerUrl(challenge: string | undefined, source: URL, name: string) {
	if (!challenge || !/^Bearer /iu.test(challenge)) throw new ReadFailure("denied");
	const fields = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/gu)].map((field) => [field[1], field[2]]));
	const realm = fields.realm === "" && source.origin === "https://ghcr.io" ? "/token" : fields.realm;
	const url = URL.parse(realm ?? "", source.href);
	if (!realm || !url || url.origin !== source.origin || url.username || url.password || url.search || url.hash ||
		(source.origin === "https://ghcr.io" ? url.pathname !== "/token" : !["/token", "/service/token"].includes(url.pathname)))
		throw new ReadFailure("auth_restricted");
	if (fields.service) url.searchParams.set("service", fields.service);
	url.searchParams.set("scope", "repository:" + name + ":pull");
	return url;
}

const redirects = new Set([301, 302, 303, 307, 308]);

async function sourceResponse(source: URL, path: string, repository: string, phase: Row["phase"],
	budget: Budget, responseLimit: number, signal: AbortSignal, ghcrToken?: string) {
	const origin = new URL(path, source);
	const headers: Record<string, string> = {
		accept: phase === "manifest" ? manifestTypes.join(", ") : "application/octet-stream",
		"accept-encoding": "identity",
	};
	let response = await get(origin, headers, budget, signal);
	if (response.statusCode === 401) {
		const challenge = response.headers["www-authenticate"];
		await readBody(response, budget, responseLimit, signal);
		const url = bearerUrl(challenge, source, repository);
		const auth: Record<string, string> = source.origin === "https://ghcr.io" && ghcrToken
			? { authorization: "Basic " + Buffer.from("github-actions:" + ghcrToken).toString("base64") }
			: {};
		headers.authorization = "Bearer " + await readToken(await get(url, auth, budget, signal), budget, signal);
		response = await get(origin, headers, budget, signal);
	}
	if (redirects.has(response.statusCode ?? 0)) {
		const location = response.headers.location;
		await readBody(response, budget, responseLimit, signal);
		if (!location) throw new ReadFailure("redirect_blocked");
		const target = URL.parse(location, origin.href);
		// GHCR blob downloads use a signed CDN URL. No credentials are sent with the redirect.
		if (source.origin !== "https://ghcr.io" || phase !== "object" || !target ||
			target.origin !== "https://pkg-containers.githubusercontent.com" || target.username || target.password ||
			!target.pathname.endsWith(origin.pathname.slice(origin.pathname.lastIndexOf("/blobs/"))))
			throw new ReadFailure("redirect_blocked");
		response = await get(target, { "accept-encoding": "identity" }, budget, signal);
	}
	if (response.statusCode === 200) return response;
	const status = response.statusCode ?? 0;
	await readBody(response, budget, responseLimit, signal);
	if (redirects.has(status)) throw new ReadFailure("redirect_blocked");
	throw new ReadFailure([401, 403].includes(status) ? "denied" : "unavailable");
}

function descriptorDigests(bytes: Buffer): Set<string> | undefined {
	try {
		const manifest = JSON.parse(bytes.toString("utf8"));
		if (manifest?.schemaVersion !== 2 ||
			(manifest.mediaType !== undefined && !manifestTypes.includes(manifest.mediaType)) ||
			!Array.isArray(manifest.layers) || manifest.manifests !== undefined) return;
		const digests = [manifest.config?.digest, ...manifest.layers.map((layer: { digest?: string }) => layer?.digest)];
		if (digests.every((digest) => typeof digest === "string" && digestPattern.test(digest))) return new Set(digests);
	} catch {
		// The manifest may be supplied by an external source. Its contents are never reported.
	}
}

async function readApprovedDigest(prefix: string, selection: Selection, row: Row, budget: Budget,
	options: Options, limits: Record<keyof typeof sourceCheckLimits, number>) {
	const started = performance.now();
	const requestDeadline = AbortSignal.timeout(limits.requestMs);
	const signal = AbortSignal.any([budget.signal, requestDeadline]);
	const firstSlash = prefix.indexOf("/");
	const host = prefix.slice(0, firstSlash);
	const repository = prefix.slice(firstSlash + 1) + "/" + selection.name;
	const protocol = options.sourceProtocol === "http:" && /^127\.0\.0\.1:\d+$/u.test(host) ? "http:" : "https:";
	const path = "/v2/" + repository + "/" + (row.phase === "manifest" ? "manifests" : "blobs") + "/" + row.digest;
	try {
		const source = new URL(protocol + "//" + host);
		const response = await sourceResponse(source, path, repository, row.phase, budget, limits.objectBytes, signal, options.ghcrToken);
		const hash = createHash("sha256");
		const manifest: Buffer[] = [];
		await readBody(response, budget, limits.objectBytes, signal, (chunk) => {
			row.bytes += chunk.length;
			hash.update(chunk);
			if (row.phase === "manifest") manifest.push(chunk);
		});
		row.observation = "complete";
		if ("sha256:" + hash.digest("hex") !== row.digest) {
			row.integrity = "mismatch";
			throw new ReadFailure("digest_mismatch");
		}
		row.integrity = "verified";
		if (row.phase === "manifest") {
			const descriptors = descriptorDigests(Buffer.concat(manifest));
			if (!descriptors) throw new ReadFailure("invalid_manifest");
			return descriptors;
		}
	} catch (error) {
		row.reason = (budget.signal.aborted ? stopReason(budget) : undefined) ??
			(requestDeadline.aborted ? "request_deadline" : undefined) ??
			(error instanceof ReadFailure ? error.reason : row.bytes > 0 ? "interrupted" : "unavailable");
		if (row.observation !== "complete") row.observation = row.bytes > 0 ? "partial" : "none";
	} finally {
		row.elapsedMs = Math.floor(performance.now() - started);
	}
}

export function selectSourceCheckImage(name: string, objects: string, images: readonly { name: string; digest: string }[]): Selection {
	const image = images.find((candidate) => candidate.name === name);
	assert(image, "MIRROR_SOURCE_CHECK_SELECTION_INVALID");
	const selection = { name, digest: image.digest, objects: objects.trim().split(/[\s,]+/u).filter(Boolean) };
	validateSelection(selection);
	return selection;
}

function validateSelection({ name, digest, objects }: Selection) {
	assert(typeof name === "string" && imagePattern.test(name) && typeof digest === "string" && digestPattern.test(digest) && Array.isArray(objects) && objects.length <= 3 &&
		new Set(objects).size === objects.length && objects.every((object) => typeof object === "string" && digestPattern.test(object)),
	"MIRROR_SOURCE_CHECK_SELECTION_INVALID");
}

export async function probeMirrorSources(selection: Selection, sourcePrefixes: string | undefined, options: Options) {
	validateSelection(selection);
	const prefixes = parseSourcePrefixes(sourcePrefixes, options.sourceMode);
	const limits = { ...sourceCheckLimits, ...options.limits };
	const batch = AbortSignal.timeout(limits.batchMs);
	const cancel = options.signal;
	const budget = {
		signal: cancel ? AbortSignal.any([batch, cancel]) : batch,
		batch, cancel, remaining: limits.batchBytes,
	};
	const rows: Row[] = [];
	async function read(prefix: string, source: number, phase: Row["phase"], digest: string) {
		const row: Row = { source, phase, digest, bytes: 0, elapsedMs: 0, observation: "none", integrity: "unknown", reason: "ok" };
		rows.push(row);
		const descriptors = await readApprovedDigest(prefix, selection, row, budget, options, limits);
		return { row, descriptors };
	}
	let stop: Reason | undefined;
	for (const [index, prefix] of prefixes.entries()) {
		stop = stopReason(budget);
		if (stop) break;
		const manifest = await read(prefix, index + 1, "manifest", selection.digest);
		if (manifest.row.reason !== "ok" || !manifest.descriptors) continue;
		if (selection.objects.some((digest) => !manifest.descriptors?.has(digest))) {
			stop = "object_not_listed";
			break;
		}
		for (const digest of selection.objects) {
			stop = stopReason(budget);
			if (stop) break;
			await read(prefix, index + 1, "object", digest);
		}
		if (stop) break;
	}
	const firstFailure = rows.find(({ reason }) => reason !== "ok")?.reason;
	const batchExhausted = rows.some(({ reason }) => reason === "batch_bytes");
	const reason = stop ?? (batchExhausted ? "batch_bytes" : firstFailure ?? "ok");
	return { status: reason === "ok" ? "verified" : "incomplete", reason, bytes: limits.batchBytes - budget.remaining, rows };
}

type Admission = {
	sourceMode?: MirrorSourceMode;
	producer: { run: string; attempt: string; sourceSha: string; slot?: PreviewSlot };
	image: Selection;
};

const runIdPattern = /^[1-9]\d{0,15}$/u;
const attemptPattern = /^[1-9]\d{0,8}$/u;
const shaPattern = /^[a-f0-9]{40}$/u;

function publicEvidence(admission: Admission) {
	const { run, attempt, sourceSha, slot } = admission.producer;
	const { name, digest } = admission.image;
	const executor = {
		sha: process.env.GITHUB_SHA,
		run: process.env.GITHUB_RUN_ID,
		attempt: process.env.GITHUB_RUN_ATTEMPT,
	};
	assert(typeof executor.sha === "string" && shaPattern.test(executor.sha) &&
		typeof executor.run === "string" && runIdPattern.test(executor.run) &&
		typeof executor.attempt === "string" && attemptPattern.test(executor.attempt) &&
		typeof run === "string" && runIdPattern.test(run) &&
		typeof attempt === "string" && attemptPattern.test(attempt) &&
		typeof sourceSha === "string" && shaPattern.test(sourceSha) &&
		(slot === undefined || isPreviewSlot(slot)), "MIRROR_SOURCE_CHECK_SELECTION_INVALID");
	validateSelection(admission.image);
	return { executor, producer: { run, attempt, sourceSha, slot }, image: { name, digest } };
}

async function admit(output: string) {
	const sourceMode = parseMirrorSourceMode(process.env.MIRROR_SOURCE_MODE);
	const run = process.env.PUBLISH_RUN_ID ?? "";
	const attempt = process.env.PUBLISH_ATTEMPT ?? "";
	assert(runIdPattern.test(run) && attemptPattern.test(attempt), "MIRROR_RUN_INVALID");
	const { plan, previewProducerSlot: slot } = await loadMirrorPublicationPlan(run, attempt, true);
	assert(plan.status === "planned" && typeof plan.sourceSha === "string" && shaPattern.test(plan.sourceSha),
		"MIRROR_SOURCE_CHECK_PLAN_INVALID");
	const image = selectSourceCheckImage(process.env.SOURCE_CHECK_IMAGE ?? "", process.env.SOURCE_CHECK_OBJECTS ?? "", plan.images);
	const admission: Admission = { sourceMode, producer: { run, attempt, sourceSha: plan.sourceSha, slot }, image };
	await writeFile(output, JSON.stringify(admission), { mode: 0o600, flag: "wx" });
}

async function read(selectionFile: string, output: string) {
	const admission: Admission = JSON.parse(await readFile(selectionFile, "utf8"));
	const sourceMode = parseMirrorSourceMode(admission.sourceMode);
	const evidence = publicEvidence(admission);
	const cancel = new AbortController();
	const onCancel = () => cancel.abort();
	process.on("SIGINT", onCancel);
	process.on("SIGTERM", onCancel);
	try {
		const probe = await probeMirrorSources(admission.image, process.env.MIRROR_SOURCE_PREFIXES, {
			sourceMode,
			ghcrToken: process.env.GHCR_TOKEN,
			signal: cancel.signal,
		}).catch((error) => ({
			status: "incomplete",
			reason: error?.message === "MIRROR_SOURCE_INVALID" ? "invalid_source_configuration" : "unavailable",
			bytes: 0,
			rows: [],
		}));
		const result = { schemaVersion: 1, kind: "mirror-source-check", sourceMode, ...evidence, ...probe };
		const report = JSON.stringify(result, null, 2) + "\n";
		await writeFile(output, report, { mode: 0o600, flag: "wx" });
		if (process.env.GITHUB_STEP_SUMMARY) {
			await appendFile(process.env.GITHUB_STEP_SUMMARY, "## Approved mirror source check\n\n" + "~~~json\n" + report + "~~~\n");
		}
		console.info(JSON.stringify(result));
		if (result.status !== "verified") process.exitCode = 1;
	} finally {
		process.off("SIGINT", onCancel);
		process.off("SIGTERM", onCancel);
	}
}

async function main() {
	const [action, first, second, extra] = process.argv.slice(2);
	if (action === "admit" && first && !second) return admit(first);
	if (action === "read" && first && second && !extra) return read(first, second);
	throw new Error("MIRROR_SOURCE_CHECK_ARGUMENTS_INVALID");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error) => {
		const classified = error instanceof Error && /^(MIRROR|PREVIEW_ARTIFACT)_[A-Z_]+$/u.test(error.message);
		console.error(classified ? error.message : "MIRROR_SOURCE_CHECK_REJECTED");
		process.exitCode = 1;
	});
}
