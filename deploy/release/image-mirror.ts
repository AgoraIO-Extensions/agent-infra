import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isPreviewSlot, previewSlot, type PreviewSlot } from "../ack/preview-slot.ts";
import { p3Application, p3Branch, p3SequenceRequest, p3SequenceStages } from "../ack/preview-p3-sequence.ts";
import { mirrorMinutes } from "./image-mirror-budgets.ts";
import { diagnoseCopy, type CopyDiagnostic } from "./image-mirror-diagnostics.ts";
import { previewArtifactReader } from "./preview-artifact.ts";

// Copies standard images byte-for-byte from GHCR to the internal registry (workflow Spec §10.4).
const repository = "AgoraIO-Extensions/agent-infra";
const sourcePrefix = "ghcr.io/agoraio-extensions/agent-infra";
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const namePattern = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const versionTag = /^v\d+\.\d+\.\d+(?:[-.][a-zA-Z0-9.-]+)?$/u;
const browserImageNames = ["agent-runtime-claude", "agent-runtime-opencode", "agent-runtime-pi"];
export const receiverRuntimeImageName = "ack-4438-receiver";
const standardRuntimeNames = ["agent-runtime-host", "agent-runtime-codex", ...browserImageNames];
const templateNames = [...standardRuntimeNames, "custom-agent-base"];
const platformNames = ["web", "platform-api", "platform-worker", "enterprise-directory-sync"];
export const previewImageNames = [...templateNames, ...platformNames];
const previewBuildJobs = new Map(previewImageNames.map((image) => [`build (${image})`, image]));
const maximumReferences = 200;

const configuredSourceModes = ["configured-1", "configured-2", "configured-3", "configured-4"] as const;
export type MirrorSourceMode = "configured" | "ghcr" | typeof configuredSourceModes[number];

type LayerReuse = { from: string; layer: string };
type PublicationAttempt = { run: string; attempt: string };
type MirrorOperation =
	| { stage: "target_manifest" | "target_platform" }
	| { stage: "mount"; source: number }
	| { stage: "source_platform" | "copy" | "target_readback"; source: number; attempt: number };
type CopyProgress = { elapsedMs: number; processRead: "advanced" | "unchanged" | "unavailable" };
type ReportCopyProgress = (progress: CopyProgress) => void;
type CopyObservation = { approvedBlobs: string[]; report: (diagnostic: CopyDiagnostic) => void };
type MirrorProgress =
	| ({ event: "mirror_operation" } & MirrorOperation)
	| ({ event: "mirror_copy_progress"; stage: "copy"; source: number; attempt: number } & CopyProgress)
	| { event: "mirror_prefetch"; source: number; status: "not_applicable" | "source_unreadable" | "source_timeout" | "manifest_invalid" | "platform_invalid" | "no_common_layer" | "mounted" | "fallback" }
	| { event: "mirror_mount_result"; source: number; status: "mounted" | "fallback" }
	| ({ event: "mirror_copy_diagnostic"; source: number; attempt: number } & CopyDiagnostic);
type ReportProgress = (name: string, progress: MirrorProgress) => void;
export type MirrorImage = { name: string; digest: string; source: string };
export type MirrorPlan = { sourceMode?: MirrorSourceMode; reuse?: LayerReuse } & (
	| { schemaVersion: 1; status: "planned"; previewSlot?: PreviewSlot; previewRegistryPrefixSha256?: string; historicalScopedPreview?: true; publication?: PublicationAttempt; sourceSha?: string; images: MirrorImage[] }
	| { schemaVersion: 1; status: "skipped"; reason: string; sourceSha?: string; images: [] });
export type MirrorResult = { name: string; digest: string; status: "copied" | "present" | "failed"; reason?: string; durationSeconds: number };
export type MirrorReceipt = { sourceMode?: MirrorSourceMode; schemaVersion: 1 | 2; previewSlot?: PreviewSlot; status: "passed" | "failed" | "skipped"; reason?: string; sourceSha?: string; receiverRuntime?: { publication: PublicationAttempt; prefixSha256: string; platform: "linux/amd64" }; durationSeconds?: number; images: MirrorResult[] | [] };
export type MirrorRegistry = {
	/** Raw manifest bytes for a digest-pinned reference, or undefined when the registry does not have it. */
	manifest(reference: string, deadline: number): Buffer | string | undefined;
	/**
	 * Manifest media type and config platform of a source; production only runs linux/amd64 image manifests.
	 * `blobs` lists the config and layer digests. Reuse requires the original `manifest` bytes.
	 */
	platform(source: string, deadline: number): { mediaType?: string; os?: string; architecture?: string; blobs?: string[]; manifest?: Buffer | string };
	/** The deadline uses the same clock as the mirror. */
	copy(source: string, tag: string, pinned: string, deadline: number, reportProgress?: ReportCopyProgress, observation?: CopyObservation): Promise<void> | void;
	/**
	 * Mounts a blob another repository of the destination already holds into `repository` (OCI cross-repository
	 * mount), so the copy does not read it from the source. True only when the registry mounted it; any failure
	 * or an upload session instead of a mount (202) leaves the copy to read it as before.
	 */
	mount?(repository: string, digest: string, from: string, deadline: number): Promise<boolean> | boolean;
};

const imageManifestTypes = new Set(["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"]);
const isLinuxAmd64Manifest = ({ mediaType, os, architecture }: ReturnType<MirrorRegistry["platform"]>) =>
	imageManifestTypes.has(mediaType ?? "") && os === "linux" && architecture === "amd64";

const sha256 = (bytes: Buffer | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** The config and layer digests an image manifest names; none for anything else. */
export function manifestBlobs(bytes: Buffer | string | undefined): string[] {
	if (bytes === undefined) return [];
	let manifest;
	try { manifest = JSON.parse(bytes.toString()); } catch { return []; }
	if (!imageManifestTypes.has(manifest?.mediaType) && manifest?.schemaVersion !== 2) return [];
	const digests = [manifest.config?.digest, ...(Array.isArray(manifest.layers) ? manifest.layers.map((layer: { digest?: string }) => layer?.digest) : [])];
	return [...new Set(digests.filter((digest): digest is string => typeof digest === "string" && digestPattern.test(digest)))];
}
type ManifestLayer = { digest: string; size: number };
function manifestDataLayers(bytes: Buffer | string | undefined): ManifestLayer[] {
	if (bytes === undefined) return [];
	let manifest;
	try { manifest = JSON.parse(bytes.toString()); } catch { return []; }
	if (!imageManifestTypes.has(manifest?.mediaType) && manifest?.schemaVersion !== 2) return [];
	return (Array.isArray(manifest.layers) ? manifest.layers : [])
		.filter((layer: { digest?: unknown; size?: unknown }): layer is { digest: string; size: number } =>
			digestPattern.test(String(layer?.digest ?? "")) && Number.isSafeInteger(layer?.size) && Number(layer.size) >= 0)
		.map((layer) => ({ digest: layer.digest, size: layer.size }));
}
function largestCommonDataLayer(first: Buffer | string | undefined, second: Buffer | string | undefined): ManifestLayer | undefined {
	const secondLayers = new Map(manifestDataLayers(second).map((layer) => [layer.digest, layer]));
	return manifestDataLayers(first)
		.filter((layer) => secondLayers.has(layer.digest))
		.sort((a, b) => b.size - a.size)[0];
}
export const mirrorCommandTimeoutMs = 5 * 60_000;
const mirrorProgressPollMs = 1_000;
const mirrorProgressReportMs = 60_000;
const mirrorMaxBuffer = 16 * 1024 * 1024;
export const mirrorSourceReadTimeoutMs = 60_000;
export const mirrorSourceReadAttempts = 2;
const mirrorAuthTimeoutMs = 5 * 60_000;
export const mirrorBudgetMs = 75 * 60_000;
/**
 * Cross-repository mounts take at most this much time in a run, on top of mirrorBudgetMs: the copies' deadline moves
 * by the time mounts spend, so a slow or failing registry leaves the copies their time. A run then takes at most
 * mirrorBudgetMs + mirrorMountBudgetMs (77 minutes), plus login and finalization outside this loop.
 */
export const mirrorMountBudgetMs = 2 * 60_000;
/** Mounting stops for the run after this many declined mounts in a row. */
export const mirrorMountDeclines = 3;

function validateCompletedRun(run: any, id: string, attempt: string) {
	assert(/^\d+$/u.test(id) && /^\d+$/u.test(attempt), "MIRROR_RUN_INVALID");
	assert(String(run.id) === id && String(run.run_attempt) === attempt && run.status === "completed", "MIRROR_RUN_NOT_SUCCESSFUL");
	assert(run.repository?.full_name === repository && run.head_repository?.full_name === repository, "MIRROR_RUN_UNTRUSTED");
}

const publicationWorkflow = ".github/workflows/publish-images.yml";
const previewWorkflow = ".github/workflows/prepare-preview-images.yml";

function hasWorkflowPath(run: any, workflowPath: string) {
	// The attempt endpoint can qualify the file with the Git ref used at dispatch.
	const fullRef = run.event === "push" ? "refs/tags/" + run.head_branch : "refs/heads/" + run.head_branch;
	return run.path === workflowPath || run.path === workflowPath + "@" + run.head_branch || run.path === workflowPath + "@" + fullRef;
}

export function validatePublicationRun(run: any, id: string, attempt: string) {
	validateCompletedRun(run, id, attempt);
	assert(run.conclusion === "success", "MIRROR_RUN_NOT_SUCCESSFUL");
	assert(hasWorkflowPath(run, publicationWorkflow), "MIRROR_RUN_UNTRUSTED");
	assert((run.event === "workflow_dispatch" && run.head_branch === "main") || (run.event === "push" && versionTag.test(run.head_branch)), "MIRROR_RUN_UNTRUSTED");
	const parts = run.display_title?.split("|").map((part: string) => part.trim());
	assert(parts?.length === 4 && parts[0] === run.event && parts[1] === "publish-images" && parts[2] === run.head_branch && /^[a-f0-9]{40}$/u.test(parts[3]), "MIRROR_RUN_SOURCE_INVALID");
	return parts[3] as string;
}

export function validateCompletedPreviewRun(run: any, id: string, attempt: string) {
	validateCompletedRun(run, id, attempt);
	assert(hasWorkflowPath(run, previewWorkflow) && run.event === "workflow_dispatch" &&
		run.head_branch === "main" && typeof run.head_sha === "string" && /^[a-f0-9]{40}$/u.test(run.head_sha) && typeof run.display_title === "string" && /^preview-images \| p[1-5]$/u.test(run.display_title),
		"MIRROR_RUN_UNTRUSTED");
	return run.head_sha as string;
}

export function validatePreviewRun(run: any, id: string, attempt: string) {
	assert(run.conclusion === "success", "MIRROR_RUN_NOT_SUCCESSFUL");
	return validateCompletedPreviewRun(run, id, attempt);
}

type GitHubApi = (path: string, paginate?: boolean) => any;
type PreviewRun = { display_title: string; id: number; run_attempt: number; head_sha: string; run_started_at: string; status: string; conclusion: string };
type PreviewJob = {
	id: number; run_id: number; run_attempt: number; head_sha: string; name: string;
	status: string; conclusion: string | null; started_at: string; completed_at: string | null;
	steps?: { name: string; status: string; conclusion: string | null }[];
};
type RunArtifact = { name: string; expired: boolean; size_in_bytes: number };

export function previewAttemptJobs(runId: number, attempt: number, api: GitHubApi): PreviewJob[] {
	const pages: { total_count: number; jobs: PreviewJob[] }[] = api("actions/runs/" + runId + "/attempts/" + attempt + "/jobs?per_page=100", true);
	const jobs = pages.flatMap((page) => page.jobs);
	assert(pages.length && pages.every((page) => Array.isArray(page.jobs) && page.total_count === jobs.length), "MIRROR_PREVIEW_JOB_INVALID");
	return jobs.map((job) => {
		// GitHub may omit run_attempt on the endpoint already scoped to this attempt.
		assert(job.run_id === runId && (job.run_attempt === undefined || job.run_attempt === attempt), "MIRROR_PREVIEW_JOB_INVALID");
		return { ...job, run_attempt: attempt };
	});
}

function previewProducerAttempts(run: PreviewRun, api: GitHubApi) {
	const latest = new Map<string, PreviewJob>();
	const jobIds = new Map<number, string>();
	let lastExecutionEnd = -Infinity;
	for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
		const path = `actions/runs/${run.id}/attempts/${attempt}`;
		const metadata: PreviewRun = attempt === run.run_attempt ? run : api(path);
		const attemptStart = Date.parse(metadata.run_started_at);
		assert(metadata.id === run.id && metadata.run_attempt === attempt && metadata.head_sha === run.head_sha &&
			metadata.status === "completed" && attemptStart >= lastExecutionEnd, "MIRROR_PREVIEW_JOB_INVALID");
		const jobs = previewAttemptJobs(run.id, attempt, api);
		const seen = new Set<string>();
		for (const job of jobs) {
			if (job.name !== "plan" && job.name !== "registry_target" && !previewBuildJobs.has(job.name)) continue;
			assert(job.head_sha === run.head_sha &&
				Number.isSafeInteger(job.id) && job.id > 0 && !seen.has(job.name), "MIRROR_PREVIEW_JOB_INVALID");
			seen.add(job.name);
			const owner = jobIds.get(job.id);
			assert(owner === undefined || owner === job.name, "MIRROR_PREVIEW_JOB_INVALID");
			jobIds.set(job.id, job.name);
			if (job.status === "completed" && job.conclusion === "success") {
				const start = Date.parse(job.started_at);
				const end = Date.parse(job.completed_at ?? "");
				assert(start <= end, "MIRROR_PREVIEW_JOB_INVALID");
				const previous = latest.get(job.name);
				// GitHub can list an inherited success on a rerun with its original execution times.
				if (start < attemptStart) {
					assert(end <= attemptStart && previous?.status === "completed" && previous.conclusion === "success" &&
						previous.started_at === job.started_at && previous.completed_at === job.completed_at, "MIRROR_PREVIEW_JOB_INVALID");
					continue;
				}
				assert(previous?.started_at !== job.started_at || previous.completed_at !== job.completed_at, "MIRROR_PREVIEW_JOB_INVALID");
				lastExecutionEnd = Math.max(lastExecutionEnd, end);
			}
			assert(owner === undefined, "MIRROR_PREVIEW_JOB_INVALID");
			latest.set(job.name, job);
		}
		if (metadata.conclusion === "success") {
			assert([...latest.values()].some((job) => job.run_attempt === attempt), "MIRROR_PREVIEW_JOB_INVALID");
		}
	}
	function successfulAttempt(name: string) {
		const job = latest.get(name);
		assert(job, "MIRROR_PREVIEW_JOB_MISSING");
		assert(job.status === "completed" && job.conclusion === "success", "MIRROR_PREVIEW_JOB_NOT_SUCCESSFUL");
		return job.run_attempt;
	}
	const planAttempt = successfulAttempt("plan");
	const builds = Array.from(previewBuildJobs, ([job, name]) => {
		const attempt = successfulAttempt(job);
		assert(attempt >= planAttempt, "MIRROR_PREVIEW_JOB_INVALID");
		return { name, attempt };
	});
	const registryAttempt = latest.has("registry_target") ? successfulAttempt("registry_target") : undefined;
	assert(registryAttempt === undefined || (registryAttempt >= planAttempt && builds.every(build => build.attempt >= registryAttempt)),
		"MIRROR_PREVIEW_JOB_INVALID");
	return { planAttempt, registryAttempt, builds };
}

async function planFromPreviewArtifacts(run: PreviewRun, producers: ReturnType<typeof previewProducerAttempts>, artifactNames: Set<string>,
	readReceipt: (name: string, file: string) => Promise<string>): Promise<MirrorPlan> {
	async function producedReceipt(attempt: number, prefix: string, file: string) {
		for (let newer = attempt + 1; newer <= run.run_attempt; newer++) {
			assert(!artifactNames.has(prefix + newer), "MIRROR_PREVIEW_ARTIFACT_MISMATCH");
		}
		return JSON.parse(await readReceipt(prefix + attempt, file));
	}
	const source = await producedReceipt(producers.planAttempt, "preview-source-", "preview-source.json");
	assert(isPreviewSlot(source.slot) && run.display_title === "preview-images | " + source.slot && source.mainSha === run.head_sha && /^[a-f0-9]{40}$/u.test(source.sourceSha) &&
		/^[a-f0-9]{40}$/u.test(source.branchTipSha), "MIRROR_PREVIEW_SOURCE_MISMATCH");
	assert(source.previewSlot === undefined || source.previewSlot === source.slot, "MIRROR_PREVIEW_SOURCE_MISMATCH");
	assert(source.browserDeclarationSha256 === undefined || (source.previewSlot === source.slot && typeof source.browserDeclarationSha256 === "string" &&
		/^[a-f0-9]{64}$/u.test(source.browserDeclarationSha256)), "MIRROR_PREVIEW_SOURCE_MISMATCH");
	let previewRegistryPrefixSha256: string | undefined;
	const hasRegistryEvidence = [...artifactNames].some(name => name.startsWith("preview-registry-target-"));
	if (producers.registryAttempt !== undefined) {
		const proof = await producedReceipt(producers.registryAttempt, "preview-registry-target-", "preview-registry-target.json");
		assert(source.previewSlot === source.slot && proof?.slot === source.previewSlot &&
			proof.sourceSha === source.sourceSha && proof.run === String(run.id) &&
			proof.attempt === String(producers.registryAttempt) && typeof proof.prefixSha256 === "string" &&
			/^[a-f0-9]{64}$/u.test(proof.prefixSha256), "MIRROR_PREVIEW_TARGET_INVALID");
		previewRegistryPrefixSha256 = proof.prefixSha256;
	} else {
		assert(!hasRegistryEvidence, "MIRROR_PREVIEW_TARGET_INVALID");
	}
	const images: MirrorImage[] = [];
	for (const { name, attempt } of producers.builds) {
		const row = await producedReceipt(attempt, `preview-${name}-${source.sourceSha}-`, "preview-image.json");
		const expectedBrowser = browserImageNames.includes(name) ? source.browserDeclarationSha256 : undefined;
		assert(row.browserDeclarationSha256 === expectedBrowser && row.name === name && row.sourceSha === source.sourceSha && digestPattern.test(row.digest) &&
			row.source === `${sourcePrefix}/${name}@${row.digest}` && ["present", "published"].includes(row.status),
			"MIRROR_PREVIEW_IMAGE_MISMATCH");
		images.push({ name, digest: row.digest, source: row.source });
	}
	return { schemaVersion: 1, status: "planned", sourceSha: source.sourceSha, ...(source.previewSlot ? { previewSlot: source.previewSlot } : {}),
		...(previewRegistryPrefixSha256 ? { previewRegistryPrefixSha256 } : {}), images };
}

/** The comparison uses the admitted commit as base and the main branch tip as head. */
export function assertSourceOnMain(comparison: { status?: string }) {
	assert(comparison.status === "ahead" || comparison.status === "identical", "MIRROR_RUN_SOURCE_NOT_ON_MAIN");
}

function indexImages(lines: string, names: string[], sourceSha: string, historicalAdditions: string[] = []): MirrorImage[] | "smoke" {
	const rows = lines.trim().split("\n").map((line) => JSON.parse(line));
	const entries = rows.filter((entry) => !entry.sourceTag);
	// Older tag publications predate the appended images. The receipt must
	// contain the full set for its length, in any order.
	names = [...names, ...historicalAdditions.slice(0, Math.max(0, entries.length - names.length))];
	assert(entries.length === names.length, "MIRROR_RELEASE_INCOMPLETE");
	const expected = new Set(names);
	const images: MirrorImage[] = [];
	let smoke = false;
	for (const entry of entries) {
		assert(entry.commitSha === sourceSha && digestPattern.test(entry.indexDigest) && entry.digest === entry.indexDigest, "MIRROR_RELEASE_SOURCE_MISMATCH");
		const [imageRepository, tag] = String(entry.reference ?? "").split(":");
		const name = imageRepository?.slice(sourcePrefix.length + 1) ?? "";
		assert(imageRepository === `${sourcePrefix}/${name}` && expected.delete(name), "MIRROR_RELEASE_INCOMPLETE");
		const digest = entry.platformDigests?.["linux/amd64"];
		assert(digestPattern.test(digest), "MIRROR_RELEASE_INCOMPLETE");
		if (tag?.startsWith("smoke-")) smoke = true;
		else assert(tag === `release-${sourceSha}` || versionTag.test(tag ?? ""), "MIRROR_RELEASE_TAG_INVALID");
		images.push({ name, digest, source: `${imageRepository}@${digest}` });
	}
	assert(expected.size === 0, "MIRROR_RELEASE_INCOMPLETE");
	return smoke ? "smoke" : images;
}

/** Template receipts are always published; Platform receipts only by full releases and tags. */
export function planFromPublication(templateLines: string, platformLines: string | undefined, sourceSha: string): MirrorPlan {
	const templates = indexImages(templateLines, templateNames, sourceSha, ["agents-anywhere-adapter", receiverRuntimeImageName]);
	const platform = platformLines === undefined ? [] : indexImages(platformLines, platformNames, sourceSha);
	if (templates === "smoke" || platform === "smoke") return { schemaVersion: 1, status: "skipped", reason: "MIRROR_SMOKE_PUBLICATION", sourceSha, images: [] };
	return { schemaVersion: 1, status: "planned", sourceSha, images: [...templates, ...platform] };
}

export function parseMirrorReferences(text: string, reuse?: LayerReuse): MirrorPlan {
	const entries = text.split(/[\s,]+/u).filter(Boolean);
	assert(reuse === undefined || entries.length === 1, "MIRROR_REUSE_INVALID");
	const references = [...new Set(entries)];
	assert(references.length > 0 && references.length <= maximumReferences, "MIRROR_REFERENCES_INVALID");
	const images = references.map((source) => {
		const [imageRepository, digest = ""] = source.split("@");
		const name = imageRepository?.slice(sourcePrefix.length + 1) ?? "";
		assert(imageRepository === `${sourcePrefix}/${name}` && name !== receiverRuntimeImageName &&
			namePattern.test(name) && digestPattern.test(digest), "MIRROR_REFERENCES_INVALID");
		return { name, digest, source };
	});
	const plan = { schemaVersion: 1, status: "planned", images, ...(reuse === undefined ? {} : { reuse }) } as const;
	validateLayerReuse(plan);
	return plan;
}

function validateLayerReuse(plan: MirrorPlan) {
	const reuse = plan.reuse;
	if (reuse === undefined) return;
	const error = "MIRROR_REUSE_INVALID";
	assert(plan.schemaVersion === 1 && plan.status === "planned" &&
		Object.keys(plan).every((key) => ["schemaVersion", "status", "images", "reuse", "sourceMode"].includes(key)) &&
		Array.isArray(plan.images) && plan.images.length === 1, error);
	assert(reuse !== null && typeof reuse === "object" && Object.keys(reuse).length === 2 &&
		standardRuntimeNames.includes(reuse.from) && typeof reuse.layer === "string" && digestPattern.test(reuse.layer), error);
	const image = plan.images[0];
	assert(image && standardRuntimeNames.includes(image.name) && image.name !== reuse.from &&
		typeof image.digest === "string" && digestPattern.test(image.digest) &&
		image.source === `${sourcePrefix}/${image.name}@${image.digest}`, error);
	return reuse;
}

export function targetReference(prefix: string, image: Pick<MirrorImage, "name" | "digest">) {
	assert(prefixPattern.test(prefix), "MIRROR_PREFIX_INVALID");
	return { tag: `${prefix}/${image.name}:sha256-${image.digest.slice(7)}`, pinned: `${prefix}/${image.name}@${image.digest}` };
}

export const prefixPattern = /^[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/u;

export function parseMirrorSourceMode(value: unknown = "configured"): MirrorSourceMode {
	if (value === "configured" || value === "ghcr") return value;
	const selected = configuredSourceModes.find((mode) => mode === value);
	assert(selected !== undefined, "MIRROR_SOURCE_MODE_INVALID");
	return selected;
}

/**
 * Where manifests and blobs are read from, in order. GHCR itself is the default; in-China pull-through mirrors of
 * `ghcr.io/agoraio-extensions/agent-infra` can be listed instead (workflow Spec §10.4). A mirror only carries bytes:
 * the expected digest always comes from the publication receipt, and the copy is checked against it.
 */
export function parseSourcePrefixes(text: string | undefined, mode?: unknown) {
	const sourceMode = parseMirrorSourceMode(mode);
	if (sourceMode === "ghcr") return [sourcePrefix];
	const prefixes = [...new Set((text ?? "").split(/[\s,]+/u).filter(Boolean))];
	assert(prefixes.length <= configuredSourceModes.length && prefixes.every((prefix) => prefixPattern.test(prefix)), "MIRROR_SOURCE_INVALID");
	if (sourceMode === "configured") return prefixes.length ? prefixes : [sourcePrefix];
	const selected = prefixes[configuredSourceModes.indexOf(sourceMode)];
	assert(selected !== undefined, "MIRROR_SOURCE_INVALID");
	return [selected];
}

type ReportImage = (name: string, status: "processing" | MirrorResult["status"], durationSeconds: number, reason?: string) => void;

/** Results never carry the internal prefix, a source mirror or registry output: the receipt and summary are public. */
export async function mirrorImages(plan: MirrorPlan, prefix: string, registry: MirrorRegistry, now = Date.now, sources = [sourcePrefix],
	report?: ReportImage, reportProgress?: ReportProgress): Promise<MirrorReceipt> {
	const reuse = validateLayerReuse(plan);
	if (plan.status === "skipped") return { schemaVersion: 1, status: "skipped", reason: plan.reason, sourceSha: plan.sourceSha, images: [] };
	assert(plan.previewSlot === undefined || isPreviewSlot(plan.previewSlot), "MIRROR_PLAN_INVALID");
	const destination = plan.previewSlot ? prefix + "/preview/" + plan.previewSlot : prefix;
	const sourceHosts = sources.map((source) => source.split("/")[0] as string);
	const started = now();
	const deadline = started + mirrorBudgetMs;
	// The repository of the destination that already holds each blob: from images found present or copied in this run.
	const held = new Map<string, string>();
	const prefetchedPlatforms = new Map<string, ReturnType<MirrorRegistry["platform"]>>();
	const hostIndex = plan.status === "planned" ? plan.images.findIndex((image) => image.name === "agent-runtime-host") : -1;
	const nextRuntimeImage = plan.status === "planned" && plan.publication && plan.previewSlot === undefined && hostIndex >= 0
		? plan.images.slice(hostIndex + 1).find((image) => standardRuntimeNames.includes(image.name))
		: undefined;
	const hold = (manifest: Buffer | string | undefined, repository: string) => {
		for (const digest of manifestBlobs(manifest)) if (!held.has(digest)) held.set(digest, repository);
	};
	// Shared blobs come from a sibling repository instead of the source; whatever is not mounted the copy reads as before.
	// Mounting only saves source reads, so it gets at most mirrorMountBudgetMs of the run in total, and it stops for the
	// rest of the run at the first error (a registry that times out or refuses mounts) or after mirrorMountDeclines
	// declines in a row. The time it spends moves the copies' deadline, so a mount that fails or is declined leaves every
	// copy the whole budget it had before, and the same result and error code (#5073 AC-2).
	let mountSpent = 0;
	const copyDeadline = () => deadline + mountSpent;
	let declined = 0;
	let mounting = Boolean(registry.mount);
	async function mountShared(blobs: string[] | undefined, repository: string, reportStart: () => void,
		reportOutcome?: (status: "mounted" | "fallback") => void, fromOverride?: string) {
		let reported = false;
		for (const digest of blobs ?? []) {
			if (!mounting || !registry.mount) return;
			const from = fromOverride ?? (reuse ? `${prefix}/${reuse.from}` : held.get(digest));
			if (!from || from === repository) continue;
			const begin = now();
			const limit = begin + mirrorMountBudgetMs - mountSpent;
			if (limit <= begin) { mounting = false; return; }
			if (!reported) {
				reportStart();
				reported = true;
			}
			let mounted = false;
			try {
				mounted = await registry.mount(repository, digest, from, limit);
				declined = mounted ? 0 : declined + 1;
				if (declined >= mirrorMountDeclines) mounting = false;
			} catch {
				mounting = false;
			} finally {
				mountSpent += now() - begin;
			}
			reportOutcome?.(mounted ? "mounted" : "fallback");
			if (mountSpent >= mirrorMountBudgetMs || now() >= limit) mounting = false;
		}
	}
	async function prefetchHostLayer(host: MirrorImage, hostPlatform: ReturnType<MirrorRegistry["platform"]>, sourceNumber: number,
		repository: string, reportMount: () => void) {
		const reportPrefetch = (status: Extract<MirrorProgress, { event: "mirror_prefetch" }>["status"]) =>
			reportProgress?.(host.name, { event: "mirror_prefetch", source: sourceNumber, status });
		if (!nextRuntimeImage || host.name !== "agent-runtime-host" || !registry.mount) {
			reportPrefetch("not_applicable");
			return;
		}
		if (hostPlatform.manifest === undefined || sha256(hostPlatform.manifest) !== host.digest) {
			reportPrefetch("manifest_invalid");
			return;
		}
		const source = sources[sourceNumber - 1];
		if (source === undefined) {
			reportPrefetch("source_unreadable");
			return;
		}
		const key = `${nextRuntimeImage.name}:${sourceNumber}`;
		let nextPlatform = prefetchedPlatforms.get(key);
		if (nextPlatform === undefined) {
			const reference = `${source}/${nextRuntimeImage.name}@${nextRuntimeImage.digest}`;
			const prefetchDeadline = Math.min(copyDeadline(), now() + mirrorSourceReadTimeoutMs);
			for (let attempt = 0; attempt < mirrorSourceReadAttempts; attempt++) {
				if (now() >= prefetchDeadline) {
					reportPrefetch("source_timeout");
					return;
				}
				try {
					nextPlatform = registry.platform(reference, prefetchDeadline);
					break;
				} catch {
					nextPlatform = undefined;
				}
			}
			if (nextPlatform === undefined) {
				reportPrefetch(now() >= prefetchDeadline ? "source_timeout" : "source_unreadable");
				return;
			}
			prefetchedPlatforms.set(key, nextPlatform);
		}
		if (!isLinuxAmd64Manifest(nextPlatform)) {
			reportPrefetch("platform_invalid");
			return;
		}
		if (nextPlatform.manifest === undefined || sha256(nextPlatform.manifest) !== nextRuntimeImage.digest) {
			reportPrefetch("manifest_invalid");
			return;
		}
		const layer = largestCommonDataLayer(hostPlatform.manifest, nextPlatform.manifest);
		if (layer === undefined) {
			reportPrefetch("no_common_layer");
			return;
		}
		await mountShared([layer.digest], repository, reportMount,
			(status) => {
				reportProgress?.(host.name, { event: "mirror_mount_result", source: sourceNumber, status });
				reportPrefetch(status);
			},
			`${destination}/${nextRuntimeImage.name}`);
	}
	async function mirrorImage(image: MirrorImage): Promise<MirrorResult> {
		const begin = now();
		const reportOperation = (operation: MirrorOperation) =>
			reportProgress?.(image.name, { event: "mirror_operation", ...operation });
		const result = (status: MirrorResult["status"], reason?: string): MirrorResult =>
			({ name: image.name, digest: image.digest, status, ...(reason ? { reason } : {}), durationSeconds: (now() - begin) / 1000 });
		if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
		const target = targetReference(destination, image);
		const repository = target.pinned.slice(0, target.pinned.lastIndexOf("@"));
		reportOperation({ stage: "target_manifest" });
		const existing = registry.manifest(target.pinned, copyDeadline());
		if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
		if (existing !== undefined) {
			if (sha256(existing) !== image.digest) return result("failed", "MIRROR_DIGEST_MISMATCH");
			try {
				reportOperation({ stage: "target_platform" });
				const platform = registry.platform(target.pinned, copyDeadline());
				if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
				if (!isLinuxAmd64Manifest(platform))
					return result("failed", "MIRROR_PLATFORM_INVALID");
			} catch {
				return result("failed", now() >= copyDeadline() ? "MIRROR_TOTAL_TIMEOUT" : "MIRROR_TARGET_UNREADABLE");
			}
			hold(existing, repository);
			return result("present");
		}
		// The p3 follow-on writer may verify the existing destination only.
		if (sources.length === 0) return result("failed", "MIRROR_TARGET_UNREADABLE");
		let reason = "MIRROR_SOURCE_UNREADABLE";
		let reuseAttempted = false;
		for (const [index, source] of sources.entries()) {
			if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
			const sourceNumber = index + 1;
			const reference = `${source}/${image.name}@${image.digest}`;
			let platform;
			let sourceReadError: unknown;
			const cachedPlatform = prefetchedPlatforms.get(`${image.name}:${sourceNumber}`);
			if (cachedPlatform !== undefined) {
				reportOperation({ stage: "source_platform", source: sourceNumber, attempt: 1 });
				platform = cachedPlatform;
				sourceReadError = undefined;
			} else {
				for (let attempt = 0; attempt < mirrorSourceReadAttempts; attempt++) {
					try {
						reportOperation({ stage: "source_platform", source: sourceNumber, attempt: attempt + 1 });
						platform = registry.platform(reference, copyDeadline());
						sourceReadError = undefined;
						break;
					} catch (error) {
						sourceReadError = error;
						if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
					}
				}
			}
			if (sourceReadError !== undefined || platform === undefined) {
				const message = sourceReadError instanceof Error
					? [reference, sourceReadError.message, (sourceReadError as NodeJS.ErrnoException).code].filter(Boolean).join(" ")
					: reference;
				const classified = copyFailureReason(message, prefix.split("/")[0] as string, sourceHosts);
				reason = classified === "MIRROR_COPY_FAILED" ? "MIRROR_SOURCE_UNREADABLE" : classified;
				continue;
			}
			const bytes = platform.manifest;
			if (reuse && (bytes === undefined || sha256(bytes) !== image.digest))
				return result("failed", "MIRROR_DIGEST_MISMATCH");
			if (!isLinuxAmd64Manifest(platform)) return result("failed", "MIRROR_PLATFORM_INVALID");
			const reportMount = () => reportOperation({ stage: "mount", source: sourceNumber });
			if (image.name === "agent-runtime-host") {
				await prefetchHostLayer(image, platform, sourceNumber, repository, reportMount);
				if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
			}
			if (reuse && bytes !== undefined) {
				const manifest = JSON.parse(bytes.toString());
				if (manifest?.config?.digest === reuse.layer || !Array.isArray(manifest?.layers) ||
					!manifest.layers.some((layer: { digest?: string }) => layer?.digest === reuse.layer))
					return result("failed", "MIRROR_REUSE_LAYER_INVALID");
				if (!reuseAttempted) {
					reuseAttempted = true;
					await mountShared([reuse.layer], repository, reportMount,
						(status) => reportProgress?.(image.name, { event: "mirror_mount_result", source: sourceNumber, status }));
				}
			} else {
				await mountShared(platform.blobs, repository, reportMount);
			}
			for (let attempt = 0; attempt < 3; attempt++) {
				if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
				const sequence = { source: sourceNumber, attempt: attempt + 1 };
				const observation = reportProgress && {
					approvedBlobs: platform.blobs ?? [],
					report(diagnostic: CopyDiagnostic) {
						try {
							reportProgress(image.name, { event: "mirror_copy_diagnostic", ...sequence, ...diagnostic });
						} catch {
							// Diagnostics cannot change the receipt or retry decisions.
						}
					},
				};
				try {
					reportOperation({ stage: "copy", ...sequence });
					await registry.copy(reference, target.tag, target.pinned, copyDeadline(),
						reportProgress && ((progress) =>
							reportProgress(image.name, { event: "mirror_copy_progress", stage: "copy", ...sequence, ...progress })),
						observation);
				} catch (error) {
					if ((error instanceof Error && error.message === "MIRROR_TOTAL_TIMEOUT") ||
						now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
					const message = error instanceof Error
						? [error.message, (error as NodeJS.ErrnoException).code].filter(Boolean).join(" ")
						: "";
					reason = /^MIRROR_[A-Z_]+$/u.test(message) ? message : "MIRROR_COPY_FAILED";
					if (reason === "MIRROR_COPY_FAILED" || /^MIRROR_(?:SOURCE|TARGET|REGISTRY)_TIMEOUT$/u.test(reason)) continue;
					break;
				}
				if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
				reportOperation({ stage: "target_readback", ...sequence });
				const copied = registry.manifest(target.pinned, copyDeadline());
				if (now() >= copyDeadline()) return result("failed", "MIRROR_TOTAL_TIMEOUT");
				const verified = copied !== undefined && sha256(copied) === image.digest;
				observation?.report({ side: "target", phase: "readback", status: verified ? "succeeded" : "failed", object: image.digest });
				if (!verified) return result("failed", "MIRROR_DIGEST_MISMATCH");
				hold(copied, repository);
				return result("copied");
			}
		}
		return result("failed", reason);
	}
	const images: MirrorResult[] = [];
	let totalTimedOut = false;
	for (const image of plan.images) {
		if (totalTimedOut || now() >= copyDeadline()) {
			const result: MirrorResult = {
				name: image.name,
				digest: image.digest,
				status: "failed",
				reason: "MIRROR_NOT_STARTED",
				durationSeconds: 0,
			};
			images.push(result);
			report?.(result.name, result.status, result.durationSeconds, result.reason);
			continue;
		}
		report?.(image.name, "processing", 0);
		const result = await mirrorImage(image);
		images.push(result);
		report?.(result.name, result.status, result.durationSeconds, result.reason);
		if (result.reason === "MIRROR_TOTAL_TIMEOUT" || now() >= copyDeadline()) totalTimedOut = true;
	}
	const receiverRuntime = plan.publication && images.some(({ name }) => name === receiverRuntimeImageName)
		? { publication: plan.publication, prefixSha256: sha256(prefix).slice(7), platform: "linux/amd64" as const }
		: undefined;
	return { schemaVersion: plan.previewSlot ? 2 : 1, ...(plan.previewSlot ? { previewSlot: plan.previewSlot } : {}), ...(receiverRuntime ? { receiverRuntime } : {}), status: images.every((image) => image.status !== "failed") ? "passed" : "failed", sourceSha: plan.sourceSha, durationSeconds: (now() - started) / 1000, images };
}

const failureClasses: [RegExp, string][] = [
	[/no such host|server misbehaving|lookup /iu, "DNS_FAILED"],
	[/x509|certificate|tls:/iu, "TLS_FAILED"],
	[/\b401\b|UNAUTHORIZED/u, "UNAUTHORIZED"],
	[/\b403\b|DENIED|forbidden/iu, "DENIED"],
	[/\b413\b|too large/iu, "TOO_LARGE"],
	[/timeout|timed out|etimedout|deadline exceeded/iu, "TIMEOUT"],
	[/connection refused|connection reset|broken pipe|\bEOF\b/iu, "CONNECTION_FAILED"],
	[/\b5\d\d\b|INTERNAL|unavailable/iu, "SERVER_ERROR"],
];

/** Turns crane output into a fixed code that names the failing side and kind, never the host or the raw message. */
export function copyFailureReason(output: string, targetHost: string, sourceHosts: string[] = ["ghcr.io"], timedOut = false) {
	const side = output.includes(targetHost)
		? "TARGET"
		: sourceHosts.some((host) => output.includes(host)) || /githubusercontent\.com/u.test(output)
			? "SOURCE"
			: "REGISTRY";
	if (timedOut) return `MIRROR_${side}_TIMEOUT`;
	if (/\bDIGEST_INVALID\b/u.test(output)) return "MIRROR_DIGEST_MISMATCH";
	const kind = failureClasses.find(([pattern]) => pattern.test(output))?.[1];
	return kind ? `MIRROR_${side}_${kind}` : "MIRROR_COPY_FAILED";
}

export function summaryMarkdown(receipt: MirrorReceipt) {
	const lines = ["## Mirror images", "", `- Status: ${receipt.status}${receipt.reason ? ` (${receipt.reason})` : ""}`];
	if (receipt.sourceMode) lines.push(`- Source mode: \`${receipt.sourceMode}\``);
	if (receipt.sourceSha) lines.push(`- Source: \`${receipt.sourceSha}\``);
	if (receipt.durationSeconds !== undefined) lines.push(`- Duration: ${receipt.durationSeconds}s`);
	if (receipt.images.length) {
		lines.push("", "| Image | Digest | Result | Seconds |", "| --- | --- | --- | --- |");
		for (const image of receipt.images) lines.push(`| ${image.name} | \`${image.digest}\` | ${image.status}${image.reason ? ` (${image.reason})` : ""} | ${image.durationSeconds} |`);
	}
	return `${lines.join("\n")}\n`;
}

function command(file: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
	return execFileSync(file, args, { input: options.input, env: options.env, timeout: options.timeoutMs ?? mirrorCommandTimeoutMs, maxBuffer: mirrorMaxBuffer, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "pipe"] });
}

// rchar includes socket reads and other process read activity. It measures neither image transfer nor successful copying.
function copyBytesRead(pid: number | undefined) {
	if (process.platform !== "linux" || pid === undefined) return undefined;
	try {
		const sample = /^rchar: (\d+)$/mu.exec(readFileSync(`/proc/${pid}/io`, "utf8"));
		const bytes = Number(sample?.[1]);
		return Number.isSafeInteger(bytes) ? bytes : undefined;
	} catch {
		return undefined;
	}
}

function copyWithDeadline(crane: string, source: string, tag: string, env: NodeJS.ProcessEnv,
	deadline: number, targetHost: string, sourceHosts: string[], reportProgress?: ReportCopyProgress, observation?: CopyObservation) {
	return new Promise<void>((resolve, reject) => {
		const started = performance.now();
		let idleDeadline = started + mirrorCommandTimeoutMs;
		let timer: ReturnType<typeof setTimeout>;
		let timeout: "total" | "idle" | undefined;
		let killedForTimeout = false;

		const child = execFile(crane, ["copy", source, tag], {
			env, encoding: "buffer", maxBuffer: mirrorMaxBuffer, killSignal: "SIGKILL",
		}, (error, _stdout, stderr) => {
			clearTimeout(timer);
			if (observation) {
				let diagnostic: CopyDiagnostic = { side: "unknown", phase: "unknown", status: "unknown", object: "unknown" };
				if (!timeout) {
					try {
						diagnostic = diagnoseCopy(stderr, source, tag, observation.approvedBlobs, !error);
					} catch {
						// The existing private error classification runs independently.
					}
				}
				observation.report(diagnostic);
			}
			if (timeout === "total") reject(new Error("MIRROR_TOTAL_TIMEOUT"));
			else if (error) {
				const killedForIdle = timeout === "idle" && killedForTimeout && error.signal === "SIGKILL";
				reject(new Error(copyFailureReason(stderr.toString("utf8"), targetHost, sourceHosts, killedForIdle)));
			} else resolve();
		});
		child.stdin?.end();
		let bytesRead = copyBytesRead(child.pid);
		let reportedBytesRead = bytesRead;
		let reportAt = started + mirrorProgressReportMs;

		function checkProgress() {
			const now = performance.now();
			if (now >= deadline) timeout = "total";
			else {
				if (bytesRead !== undefined) {
					const bytes = copyBytesRead(child.pid);
					if (bytes === undefined || bytes < bytesRead) {
						idleDeadline = started + mirrorCommandTimeoutMs;
						bytesRead = undefined;
					} else if (bytes > bytesRead) {
						idleDeadline = now + mirrorCommandTimeoutMs;
						bytesRead = bytes;
					}
				}
				if (now >= idleDeadline) timeout = "idle";
			}
			if (timeout) {
				killedForTimeout = child.kill("SIGKILL");
				return;
			}
			if (reportProgress && now >= reportAt && child.exitCode === null && child.signalCode === null) {
				const processRead = bytesRead === undefined ? "unavailable" : bytesRead === reportedBytesRead ? "unchanged" : "advanced";
				reportProgress({ elapsedMs: Math.floor(now - started), processRead });
				reportedBytesRead = bytesRead;
				reportAt = now + mirrorProgressReportMs;
			}
			scheduleCheck();
		}

		function scheduleCheck() {
			const limit = Math.min(deadline, idleDeadline);
			const now = performance.now();
			let delay = limit - now;
			if (bytesRead !== undefined) delay = Math.min(delay, mirrorProgressPollMs);
			else if (reportProgress && child.exitCode === null && child.signalCode === null)
				delay = Math.min(delay, reportAt - now);
			timer = setTimeout(checkProgress, Math.ceil(delay));
		}

		scheduleCheck();
	});
}

const mountTimeoutMs = 30_000;

/**
 * OCI cross-repository mount of `digest` from `from` into `repository`, both `<host>/<path>` in the same registry.
 * Answers a Bearer challenge from the same host with the mirror credentials for push and pull on `repository`
 * and pull on `from`.
 * True only on 201; a 202 upload session is cancelled. Nothing it reads or sends is logged.
 */
export async function mountBlob(repository: string, digest: string, from: string,
	credentials: { username: string; password: string }, deadline: number, now = () => performance.now(),
	request: typeof fetch = fetch): Promise<boolean> {
	const host = repository.split("/")[0] as string;
	const name = repository.slice(host.length + 1);
	const source = from.slice(host.length + 1);
	if (from.split("/")[0] !== host || !name || !source || !digestPattern.test(digest)) return false;
	const signal = () => AbortSignal.timeout(Math.max(1, Math.min(mountTimeoutMs, deadline - now())));
	const basic = "Basic " + Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64");
	const url = `https://${host}/v2/${name}/blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(source)}`;
	let authorization = basic;
	let response = await request(url, { method: "POST", headers: { authorization }, redirect: "error", signal: signal() });
	if (response.status === 401) {
		const challenge = /^Bearer\s+(.*)$/iu.exec(response.headers.get("www-authenticate") ?? "")?.[1] ?? "";
		const fields = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/gu)].map((match) => [match[1], match[2]]));
		// The credentials only go to the registry host itself.
		if (!fields.realm || !fields.realm.startsWith("https://") || new URL(fields.realm).host !== host) return false;
		const tokenUrl = new URL(fields.realm);
		if (fields.service) tokenUrl.searchParams.set("service", fields.service);
		tokenUrl.searchParams.append("scope", `repository:${name}:pull,push`);
		tokenUrl.searchParams.append("scope", `repository:${source}:pull`);
		const tokenResponse = await request(tokenUrl, { headers: { authorization: basic }, redirect: "error", signal: signal() });
		if (!tokenResponse.ok) return false;
		const body = await tokenResponse.json() as { token?: string; access_token?: string };
		const token = body.token ?? body.access_token;
		if (!token) return false;
		authorization = `Bearer ${token}`;
		response = await request(url, { method: "POST", headers: { authorization }, redirect: "error", signal: signal() });
	}
	if (response.status === 202) {
		// The registry opened an upload instead of mounting; close it so it does not linger.
		const location = response.headers.get("location");
		const upload = location ? new URL(location, `https://${host}`) : undefined;
		// Only this repository's own upload session is closed.
		if (upload?.protocol === "https:" && upload.host === host && upload.pathname.startsWith(`/v2/${name}/blobs/uploads/`) &&
			!upload.pathname.slice(`/v2/${name}/blobs/uploads/`.length).includes("/"))
			await request(upload, { method: "DELETE", headers: { authorization }, redirect: "error", signal: signal() }).catch(() => undefined);
		return false;
	}
	return response.status === 201;
}

export async function planFromRun(id: string, attempt: string, api: GitHubApi,
	downloadReceipt: (name: string, file: string) => Promise<string>): Promise<MirrorPlan> {
	assert(/^[1-9]\d*$/u.test(id) && /^[1-9]\d*$/u.test(attempt), "MIRROR_RUN_INVALID");
	const runPath = `actions/runs/${id}`;
	const run = api(`${runPath}/attempts/${attempt}`);
	const preview = hasWorkflowPath(run, previewWorkflow);
	const sourceSha = preview ? validatePreviewRun(run, id, attempt) : validatePublicationRun(run, id, attempt);
	const path = preview ? previewWorkflow : publicationWorkflow;
	const workflow = api("actions/workflows/" + path.slice(path.lastIndexOf("/") + 1));
	assert(Number.isSafeInteger(workflow.id) && workflow.id > 0 && workflow.id === run.workflow_id && workflow.path === path, "MIRROR_RUN_UNTRUSTED");
	const main = api("git/ref/heads/main");
	assert(main.ref === "refs/heads/main" && main.object?.type === "commit" &&
		typeof main.object.sha === "string" && /^[a-f0-9]{40}$/u.test(main.object.sha), "MIRROR_RUN_SOURCE_NOT_ON_MAIN");
	assertSourceOnMain(api(`compare/${sourceSha}...${main.object.sha}`));

	const producers = preview ? previewProducerAttempts(run, api) : undefined;
	const pages: { artifacts: RunArtifact[] }[] = api(`${runPath}/artifacts?per_page=100`, true);
	const artifacts = pages.flatMap((page) => page.artifacts);
	const artifactNames = new Set(artifacts.map((artifact) => artifact.name));
	const receipt = (name: string, file: string) => {
		const matches = artifacts.filter((artifact) => artifact.name === name);
		const artifact = matches[0];
		assert(artifact, preview ? "MIRROR_PREVIEW_ARTIFACT_MISSING" : "MIRROR_RELEASE_ARTIFACT_INVALID");
		assert(matches.length === 1 && !artifact.expired && artifact.size_in_bytes > 0 && artifact.size_in_bytes < 1_000_000, "MIRROR_RELEASE_ARTIFACT_INVALID");
		return downloadReceipt(name, file);
	};
	if (producers) return planFromPreviewArtifacts(run, producers, artifactNames, receipt);
	const templates = await receipt(`published-indexes-${sourceSha}-${attempt}`, "published-indexes.jsonl");
	const platformName = `published-platform-indexes-${sourceSha}-${attempt}`;
	const platform = artifactNames.has(platformName)
		? await receipt(platformName, "published-platform-indexes.jsonl") : undefined;
	const plan = planFromPublication(templates, platform, sourceSha);
	if (plan.status === "planned" && plan.images.some(({ name }) => name === receiverRuntimeImageName))
		return { ...plan, publication: { run: id, attempt } };
	return plan;
}

function pinnedPreviewText(api: GitHubApi, path: string, commit: string) {
	const error = "MIRROR_PREVIEW_PRODUCER_INVALID";
	assert(/^[a-f0-9]{40}$/u.test(commit), error);
	const blob = api(`contents/${path}?ref=${commit}`);
	assert(blob?.type === "file" && blob.path === path && blob.encoding === "base64" &&
		typeof blob.content === "string" && Number.isSafeInteger(blob.size) && blob.size > 0 && blob.size <= 64 * 1024, error);
	const encoded = blob.content.replaceAll("\n", "");
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.length === blob.size && bytes.toString("base64") === encoded &&
		createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === blob.sha, error);
	return bytes.toString("utf8");
}

function historicalPreviewSource(source: string, title: string) {
	const invalid = "MIRROR_PREVIEW_PRODUCER_INVALID";
	const declarations = [...source.matchAll(/^\s*const\s+plan\s*=\s*\{([^{}]*)\}\s*;/gmu)];
	assert(declarations.length === 1, invalid);
	const members = declarations[0]![1]!.split(",").map(member =>
		member.trim().replace(/\s*:\s*/gu, ":").replace(/admission\s*\.\s*previewSlot/gu, "admission.previewSlot"));
	if (members.at(-1) === "") members.pop();
	const fields = new Set(members);
	assert(fields.size === members.length && ["mainSha", "sourceSha", "branchTipSha"].every(name => fields.delete(name)), invalid);
	const fixedP1 = fields.delete('slot:"p1"') || fields.delete("slot:'p1'");
	const selected = fields.delete("slot");
	assert(fixedP1 !== selected && (!fixedP1 || title === "preview-images | p1"), invalid);
	const scoped = fields.delete("previewSlot:admission.previewSlot");
	const browser = fields.delete("browserDeclarationSha256");
	assert(fields.size === 0 && (!scoped || selected) && (!browser || scoped), invalid);
	return scoped && title === "preview-images | p1" ? "p1" : undefined;
}

// Historical Prepare sources emitted four shapes covering two Registry layouts.
export async function planForMirrorPublication(id: string, attempt: string, api: GitHubApi,
	downloadReceipt: (name: string, file: string) => Promise<string>): Promise<MirrorPlan> {
	assert(/^[1-9]\d*$/u.test(id) && /^[1-9]\d*$/u.test(attempt), "MIRROR_RUN_INVALID");
	const attemptPath = `actions/runs/${id}/attempts/${attempt}`;
	const producer: PreviewRun = api(attemptPath);
	const plan = await planFromRun(id, attempt,
		(path, paginate) => path === attemptPath ? producer : api(path, paginate), downloadReceipt);
	if (!hasWorkflowPath(producer, previewWorkflow) || plan.status !== "planned") return plan;

	const workflow = pinnedPreviewText(api, previewWorkflow, producer.head_sha);
	assert(/^ +run: node deploy\/ack\/preview-source\.ts plan$/mu.test(workflow), "MIRROR_PREVIEW_PRODUCER_INVALID");
	if (/^  registry_target:$/mu.test(workflow)) {
		assert(plan.previewRegistryPrefixSha256 && plan.previewSlot, "MIRROR_PREVIEW_TARGET_INVALID");
		return plan;
	}
	assert(plan.previewRegistryPrefixSha256 === undefined, "MIRROR_PREVIEW_TARGET_INVALID");
	const source = pinnedPreviewText(api, "deploy/ack/preview-source.ts", producer.head_sha);
	const historicalSlot = historicalPreviewSource(source, producer.display_title);
	assert(plan.previewSlot === historicalSlot, "MIRROR_PREVIEW_TARGET_INVALID");
	return historicalSlot ? { ...plan, historicalScopedPreview: true } : plan;
}

/** The same trusted producer and plan used by normal mirroring; diagnostic reads also verify publication ZIPs. */
export async function loadMirrorPublicationPlan(id: string, attempt: string, verifyPublicationZip = false) {
	const deadline = performance.now() + mirrorMinutes.planWork * 60_000;
	const remainingTime = () => {
		const remaining = deadline - performance.now();
		assert(remaining > 0, "MIRROR_PLAN_TIMEOUT");
		return remaining;
	};
	const timeout = (limit: number) => Math.max(1, Math.floor(Math.min(limit, remainingTime())));
	const gh = (args: string[], limit = 30_000) => command("gh", args, { timeoutMs: timeout(limit) }).toString("utf8");
	let previewProducerSlot: PreviewSlot | undefined;
	const api: GitHubApi = (path, paginate) => {
		if (path.startsWith("compare/")) return JSON.parse(gh([
			"api", `repos/${repository}/${path}?per_page=1`, "--jq", "{status}",
		]));
		const result = JSON.parse(gh(["api", ...(paginate ? ["--paginate", "--slurp"] : []), `repos/${repository}/${path}`]));
		if (verifyPublicationZip && path === `actions/runs/${id}/attempts/${attempt}` && hasWorkflowPath(result, previewWorkflow)) {
			const slot = /^preview-images \| (p[1-5])$/u.exec(result.display_title)?.[1];
			if (isPreviewSlot(slot)) previewProducerSlot = slot;
		}
		return result;
	};
	const directory = await mkdtemp(join(tmpdir(), "image-mirror-"));
	try {
		const verified = previewArtifactReader(process.env, process.env.GH_TOKEN, directory, timeout);
		const plan = await planForMirrorPublication(id, attempt, api, async (name, file) => {
			if (file.startsWith("preview-") || verifyPublicationZip) {
				const receipt = verified.read(Number(id), name, file);
				assert(receipt, "MIRROR_PREVIEW_ARTIFACT_MISSING");
				return receipt;
			}
			gh(["run", "download", id, "--repo", repository, "--name", name, "--dir", join(directory, name)], mirrorCommandTimeoutMs);
			const path = join(directory, name, file);
			const stat = await lstat(path);
			assert(stat.isFile() && !stat.isSymbolicLink() && stat.size < 1_000_000, "MIRROR_RELEASE_ARTIFACT_INVALID");
			return readFile(path, "utf8");
		});
		remainingTime();
		return { plan, previewProducerSlot };
	} catch (error) {
		remainingTime();
		throw error;
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

function reuseFromEnvironment(env: NodeJS.ProcessEnv): LayerReuse | undefined {
	const from = env.MIRROR_REUSE_FROM ?? "";
	const layer = env.MIRROR_REUSE_LAYER ?? "";
	if (!from && !layer) return;
	assert(from && layer && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === "refs/heads/main" && !env.PUBLISH_RUN_ID && !env.PUBLISH_ATTEMPT &&
		!env.PREVIEW_SLOT && !env.PREVIEW_RELEASE && !env.PREVIEW_SHA && !env.PREVIEW_REGISTRY_BINDING &&
		env.MIRROR_REFERENCES?.trim(), "MIRROR_REUSE_INVALID");
	return { from, layer };
}

async function planCommand(output: string) {
	const sourceMode = parseMirrorSourceMode(process.env.MIRROR_SOURCE_MODE);
	const id = process.env.PUBLISH_RUN_ID ?? "";
	const attempt = process.env.PUBLISH_ATTEMPT ?? "";
	const references = process.env.MIRROR_REFERENCES ?? "";
	const reuse = reuseFromEnvironment(process.env);
	let plan: MirrorPlan;
	if (references.trim()) {
		assert(!id && !attempt, "MIRROR_ARGUMENTS_INVALID");
		plan = parseMirrorReferences(references, reuse);
	} else {
		plan = (await loadMirrorPublicationPlan(id, attempt)).plan;
	}
	await writeFile(output, `${JSON.stringify({ ...plan, sourceMode }, null, 2)}\n`, { mode: 0o600 });
	console.info(JSON.stringify({ status: plan.status, sourceMode, sourceSha: plan.sourceSha, images: plan.images.length }));
}

/** Re-establish a release admitted before waiting for the slot writer. A destroy may have completed meanwhile. */
export function planFromAdmittedPreview(encoded: string, sourceSha: string, slot: PreviewSlot = "p1"): MirrorPlan {
	assert(encoded.length > 0 && encoded.length < 64 * 1024 && /^[a-f0-9]{40}$/u.test(sourceSha), "MIRROR_PREVIEW_RELEASE_INVALID");
	const release = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
	assert(isPreviewSlot(slot) && release.source?.repository === repository && release.source.previewSlot === slot && release.source.sha === sourceSha, "MIRROR_PREVIEW_RELEASE_INVALID");
	const expected = new Set(previewImageNames);
	const images: MirrorImage[] = [];
	for (const manifest of Object.values(release.manifests) as { commitSha: string; platform: string; images: Record<string, { repository: string; digest: string }> }[]) {
		assert(manifest.commitSha === sourceSha && manifest.platform === "linux/amd64", "MIRROR_PREVIEW_RELEASE_INVALID");
		for (const image of Object.values(manifest.images)) {
			const source = image.repository + "@" + image.digest;
			const name = image.repository.slice(sourcePrefix.length + 1);
			assert(expected.delete(name) && image.repository === sourcePrefix + "/" + name && digestPattern.test(image.digest), "MIRROR_PREVIEW_RELEASE_INVALID");
			images.push({ name, source, digest: image.digest });
		}
	}
	assert(expected.size === 0, "MIRROR_PREVIEW_RELEASE_INVALID");
	return { schemaVersion: 1, status: "planned", previewSlot: slot, sourceSha, images };
}

function requireRegistryBinding(plan: MirrorPlan, prefix: string, env: NodeJS.ProcessEnv) {
	const slot = plan.status === "planned" ? plan.previewSlot : undefined;
	const encoded = env.PREVIEW_REGISTRY_BINDING;
	const proof = plan.status === "planned" ? plan.previewRegistryPrefixSha256 : undefined;
	const historical = plan.status === "planned" && plan.historicalScopedPreview;
	if (!slot && !encoded && proof === undefined && !historical) return;
	const error = "MIRROR_PREVIEW_TARGET_INVALID";
	assert(isPreviewSlot(slot) && prefixPattern.test(prefix), error);
	const expected = sha256(prefix + "/preview/" + slot).slice(7);
	if (historical) {
		assert(historical === true && slot === "p1" && !encoded && proof === undefined &&
			/^[a-f0-9]{40}$/u.test(plan.sourceSha ?? ""), error);
		return;
	}
	if (proof !== undefined) {
		assert(!encoded && proof === expected, error);
		return;
	}
	assert(encoded, error);
	let binding;
	try { binding = JSON.parse(encoded); } catch { throw new Error(error); }
	assert(binding?.slot === slot && binding.run === env.GITHUB_RUN_ID && binding.attempt === env.GITHUB_RUN_ATTEMPT &&
		/^[1-9]\d{0,15}$/u.test(binding.run) && /^[1-9]\d{0,8}$/u.test(binding.attempt) &&
		binding.prefixSha256 === expected, error);
	if (slot === "p3" && plan.sourceSha === p3Application &&
		JSON.parse(Buffer.from(env.PREVIEW_RELEASE ?? "", "base64").toString("utf8")).source.branchSha256 === p3Branch) {
		if (!p3SequenceRequest(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs, env.GITHUB_RUN_ATTEMPT)) return;
		assert(binding.attempt === "1" && p3SequenceStages.some(stage => stage === binding.p3Stage), error);
		return binding.p3Stage !== "install";
	}
}

async function copyCommand(plan: MirrorPlan, output: string) {
	assert(plan.schemaVersion === 1 && (plan.status === "planned" || plan.status === "skipped"), "MIRROR_PLAN_INVALID");
	const reuse = validateLayerReuse(plan);
	if (plan.status === "planned") for (const image of plan.images) {
		assert(typeof image.name === "string" && namePattern.test(image.name) && digestPattern.test(image.digest) &&
			image.source === `${sourcePrefix}/${image.name}@${image.digest}`, "MIRROR_PLAN_INVALID");
	}
	const requestedReuse = reuseFromEnvironment(process.env);
	if (reuse || requestedReuse) {
		assert(reuse && requestedReuse && reuse.from === requestedReuse.from && reuse.layer === requestedReuse.layer &&
			plan.sourceMode === parseMirrorSourceMode(process.env.MIRROR_SOURCE_MODE),
			"MIRROR_REUSE_INVALID");
		const admitted = parseMirrorReferences(process.env.MIRROR_REFERENCES ?? "", requestedReuse);
		assert(admitted.images[0]?.source === plan.images[0]?.source, "MIRROR_REUSE_INVALID");
	}
	const prefix = process.env.MIRROR_REPOSITORY_PREFIX ?? "";
	const reuseOnly = requireRegistryBinding(plan, prefix, process.env);
	const sources = reuseOnly ? [] : parseSourcePrefixes(process.env.MIRROR_SOURCE_PREFIXES, plan.sourceMode);
	const sourceHosts = sources.map((source) => source.split("/")[0] as string);
	const crane = process.env.CRANE_BIN ?? "crane";
	const config = await mkdtemp(join(tmpdir(), "image-mirror-auth-"));
	const env = { ...process.env, DOCKER_CONFIG: config };
	let receipt: MirrorReceipt;
	try {
		if (plan.status === "planned") {
			targetReference(prefix, plan.images[0] ?? { name: "probe", digest: `sha256:${"0".repeat(64)}` });
			if (sourceHosts.includes("ghcr.io"))
				command(crane, ["auth", "login", "ghcr.io", "--username", "github-actions", "--password-stdin"], { input: process.env.GHCR_TOKEN ?? "", env, timeoutMs: mirrorAuthTimeoutMs });
			command(crane, ["auth", "login", prefix.split("/")[0] as string, "--username", process.env.MIRROR_REGISTRY_USERNAME ?? "", "--password-stdin"], { input: process.env.MIRROR_REGISTRY_PASSWORD ?? "", env, timeoutMs: mirrorAuthTimeoutMs });
		}
		const now = () => performance.now();
		const boundedRead = (args: string[], deadline: number, limit: number) => {
			const remaining = deadline - now();
			assert(remaining > 0, "MIRROR_TOTAL_TIMEOUT");
			return command(crane, args, { env, timeoutMs: Math.max(1, Math.floor(Math.min(limit, remaining))) });
		};
		receipt = await mirrorImages(plan, prefix, {
			manifest(reference, deadline) {
				try {
					return boundedRead(["manifest", reference], deadline, mirrorCommandTimeoutMs);
				} catch {
					return undefined;
				}
			},
			platform(source, deadline) {
				const bytes = boundedRead(["manifest", source], deadline, mirrorSourceReadTimeoutMs);
				// Compare the raw bytes before trusting any descriptor or fetching the image config.
				if (reuse && sha256(bytes) !== plan.images[0]?.digest) return { manifest: bytes };
				const manifest = JSON.parse(bytes.toString("utf8"));
				if (!imageManifestTypes.has(manifest.mediaType)) return { mediaType: manifest.mediaType, manifest: bytes };
				const config = JSON.parse(boundedRead(["config", source], deadline, mirrorSourceReadTimeoutMs).toString("utf8"));
				return { mediaType: manifest.mediaType, os: config.os, architecture: config.architecture, blobs: manifestBlobs(bytes), manifest: bytes };
			},
			copy(source, tag, _pinned, deadline, reportProgress, observation) {
				return copyWithDeadline(crane, source, tag, env, deadline,
					prefix.split("/")[0] as string, sourceHosts, reportProgress, observation);
			},
			mount(repository, digest, from, deadline) {
				return mountBlob(repository, digest, from, {
					username: process.env.MIRROR_REGISTRY_USERNAME ?? "", password: process.env.MIRROR_REGISTRY_PASSWORD ?? "",
				}, deadline, now);
			},
		}, now, sources,
		(name, status, durationSeconds, reason) => console.info(JSON.stringify({ name, status, durationSeconds, ...(reason ? { reason } : {}) })),
		(name, progress) => console.info(JSON.stringify({ name, ...progress })));
	} finally {
		await rm(config, { recursive: true, force: true });
	}
	receipt.sourceMode = plan.sourceMode;
	await writeFile(output, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
	if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(receipt));
	console.info(JSON.stringify({ status: receipt.status, sourceMode: receipt.sourceMode, images: receipt.images.length, durationSeconds: receipt.durationSeconds }));
	assert(receipt.status !== "failed", "MIRROR_FAILED");
}

async function main() {
	const [action, first, second] = process.argv.slice(2);
	if (action === "plan" && first && !second) return planCommand(first);
	if (action === "copy" && first && second) {
		const plan: MirrorPlan = JSON.parse(await readFile(first, "utf8"));
		return copyCommand(plan.reuse === undefined ? { ...plan, sourceMode: parseMirrorSourceMode(plan.sourceMode) } : plan, second);
	}
	if (action === "ensure-preview" && first && !second)
		return copyCommand(planFromAdmittedPreview(process.env.PREVIEW_RELEASE ?? "", process.env.PREVIEW_SHA ?? "", previewSlot(process.env.PREVIEW_SLOT)), first);
	throw new Error("MIRROR_ARGUMENTS_INVALID");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	main().catch((error) => {
		const message = error instanceof Error ? error.message : "";
		console.error(/^MIRROR_[A-Z_]+$/u.test(message) ? message : "MIRROR_REJECTED");
		process.exitCode = 1;
	});
