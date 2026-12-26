import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/**
 * The ordinary change is deliberately a small, self-contained record. It is
 * carried by the p3 configuration package, while the protected deploy reads
 * the same record before every side effect. No field in this record is trusted
 * merely because it is a digest supplied by the caller. The package and its
 * predecessor are hashed again at each boundary.
 */
export const previewOrdinaryDiffPath = "environments/p3/ordinary-diff.json";
export const previewOrdinaryReclaimAnnotation = "agent-infra.agora.io/p3-ordinary-reclaim";
export const previewOrdinaryDiffError = "PREVIEW_ORDINARY_DIFF_UNAVAILABLE";
export const previewOrdinaryDiffSchemaVersion = 1 as const;
// Ordinary writes and every follow-on stage must finish before the protected
// p3 release window closes.  Keep the boundary in the descriptor parser so a
// package cannot pass one boundary and fail only at the next dispatch.
export const previewOrdinaryDiffDeadline = Date.parse("2026-12-24T13:38:29Z");

const sha256 = /^[a-f0-9]{64}$/u;
const sha40 = /^[a-f0-9]{40}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const resourceVersion = /^[1-9]\d{0,30}$/u;
const ordinaryStages = new Set(["install", "ordinary", "codex", "withdraw-codex", "claude", "withdraw-claude", "pi", "withdraw-pi", "opencode", "withdraw-opencode"]);

export type OrdinaryPackage = {
	sourceSha: string;
	namespace: string;
	installationId: string;
	namespaceUid?: string;
	files: Record<string, string>;
};

export type OrdinarySnapshotV1 = {
	namespace: string;
	installationId: string;
	namespaceUid: string;
	revision: number;
	applicationSha: string;
	ordinaryPackageSha256: string;
	materialsSha256: string;
	manifestSha256: string;
};

export type OrdinaryApplyV1 = {
	run: number;
	attempt: number;
	creator: { run: number; attempt: number };
	source: { uid: string; resourceVersion: string };
	snapshot: OrdinarySnapshotV1;
};

export type PreviewOrdinaryDiffV1 = {
	schemaVersion: typeof previewOrdinaryDiffSchemaVersion;
	kind: "p3-ordinary-diff";
	previousApply: OrdinaryApplyV1;
	diffDigest: string;
	purpose: string;
	startsAt: number;
	expiresAt: number;
};

export type OrdinaryReadbackV1 = {
	uid: string;
	resourceVersion: string;
	creator: { run: number; attempt: number };
	complete: boolean;
};

export type OrdinaryGatePhase = "source" | "reserve" | "deliver" | "apply";

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function canonical(value: unknown): string {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
	if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
	assert(object(value), previewOrdinaryDiffError);
	return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
}

function hash(value: unknown) {
	return createHash("sha256").update(canonical(value)).digest("hex");
}

function bytesHash(encoded: string) {
	assert(typeof encoded === "string" && encoded.length > 0, previewOrdinaryDiffError);
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.length > 0 && bytes.toString("base64") === encoded, previewOrdinaryDiffError);
	return createHash("sha256").update(bytes).digest("hex");
}

/** Ordinary files exclude the candidate and the approval record itself. */
export function ordinaryFiles(pkg: OrdinaryPackage) {
	const excluded = new Set([
		previewOrdinaryDiffPath,
		"environments/p3/operator/paseo-stdio-candidate.json",
		".secrets/p3/config/worker/browser-conformance-candidate.json",
	]);
	return Object.fromEntries(Object.entries(pkg.files).filter(([path]) => !excluded.has(path)).sort(([a], [b]) => a.localeCompare(b)));
}

function requiredFile(pkg: OrdinaryPackage, path: string) {
	const value = pkg.files[path];
	assert(typeof value === "string", previewOrdinaryDiffError);
	return value;
}

export function ordinaryPackageSha256(pkg: OrdinaryPackage) {
	return hash(ordinaryFiles(pkg));
}

export function ordinaryDiffDigest(before: OrdinaryPackage, after: OrdinaryPackage) {
	return hash({ before: ordinaryFiles(before), after: ordinaryFiles(after) });
}

export function ordinaryPackageSnapshot(pkg: OrdinaryPackage, revision: number): OrdinarySnapshotV1 {
	assert(sha40.test(pkg.sourceSha) && typeof pkg.namespace === "string" && pkg.namespace.length > 0 && uuid.test(pkg.installationId) && uuid.test(pkg.namespaceUid ?? ""), previewOrdinaryDiffError);
	assert(positive(revision), previewOrdinaryDiffError);
	return {
		namespace: pkg.namespace,
		installationId: pkg.installationId,
		namespaceUid: pkg.namespaceUid!,
		revision,
		applicationSha: pkg.sourceSha,
		ordinaryPackageSha256: ordinaryPackageSha256(pkg),
		materialsSha256: bytesHash(requiredFile(pkg, "environments/p3/deploy-materials.json")),
		manifestSha256: bytesHash(requiredFile(pkg, ".secrets/p3/secrets.json")),
	};
}

function checkSnapshot(value: unknown) {
	assert(object(value) && Object.keys(value).sort().join(",") === "applicationSha,installationId,manifestSha256,materialsSha256,namespace,namespaceUid,ordinaryPackageSha256,revision", previewOrdinaryDiffError);
	assert(typeof value.namespace === "string" && value.namespace.length > 0 && uuid.test(value.installationId as string) && uuid.test(value.namespaceUid as string) && positive(value.revision) &&
		sha40.test(value.applicationSha as string) && sha256.test(value.ordinaryPackageSha256 as string) && sha256.test(value.materialsSha256 as string) && sha256.test(value.manifestSha256 as string), previewOrdinaryDiffError);
}

function checkApply(value: unknown) {
	assert(object(value) && Object.keys(value).sort().join(",") === "attempt,creator,run,snapshot,source", previewOrdinaryDiffError);
	assert(positive(value.run) && positive(value.attempt), previewOrdinaryDiffError);
	const creator = value.creator;
	assert(object(creator) && Object.keys(creator).sort().join(",") === "attempt,run" && positive(creator.run) && positive(creator.attempt), previewOrdinaryDiffError);
	const source = value.source;
	assert(object(source) && Object.keys(source).sort().join(",") === "resourceVersion,uid" && typeof source.uid === "string" && source.uid.length > 0 && resourceVersion.test(source.resourceVersion as string), previewOrdinaryDiffError);
	checkSnapshot(value.snapshot);
}

function descriptorFields(value: unknown): PreviewOrdinaryDiffV1 {
	const parsed = typeof value === "string" ? JSON.parse(value) : value;
	assert(object(parsed) && Object.keys(parsed).sort().join(",") === "diffDigest,expiresAt,kind,previousApply,purpose,schemaVersion,startsAt", previewOrdinaryDiffError);
	assert(parsed.schemaVersion === previewOrdinaryDiffSchemaVersion && parsed.kind === "p3-ordinary-diff", previewOrdinaryDiffError);
	checkApply(parsed.previousApply);
	assert(sha256.test(parsed.diffDigest as string) && typeof parsed.purpose === "string" && parsed.purpose.length > 0 && parsed.purpose.length <= 256 &&
		positive(parsed.startsAt) && positive(parsed.expiresAt) && parsed.startsAt < parsed.expiresAt, previewOrdinaryDiffError);
	return parsed as PreviewOrdinaryDiffV1;
}

export function parsePreviewOrdinaryDiff(value: unknown): PreviewOrdinaryDiffV1 {
	const parsed = descriptorFields(value);
	assert(parsed.expiresAt < previewOrdinaryDiffDeadline, previewOrdinaryDiffError);
	return parsed;
}

function checkCommonSnapshot(expected: OrdinarySnapshotV1, actual: OrdinarySnapshotV1) {
	assert(isDeepStrictEqual(expected, actual), previewOrdinaryDiffError);
}

/** Build an approval from actual package bytes. Callers never provide summaries or the diff digest. */
export function createPreviewOrdinaryDiff(input: {
	before: OrdinaryPackage;
	after: OrdinaryPackage;
	previousApply: OrdinaryApplyV1;
	purpose: string;
	startsAt: number;
	expiresAt: number;
}) {
	const before = ordinaryPackageSnapshot(input.before, input.previousApply.snapshot.revision);
	checkCommonSnapshot(input.previousApply.snapshot, before);
	assert(input.before.namespace === input.after.namespace && input.before.installationId === input.after.installationId && input.before.namespaceUid === input.after.namespaceUid,
		previewOrdinaryDiffError);
	assert(!isDeepStrictEqual(ordinaryFiles(input.before), ordinaryFiles(input.after)), previewOrdinaryDiffError);
	const result: PreviewOrdinaryDiffV1 = {
		schemaVersion: 1,
		kind: "p3-ordinary-diff",
		previousApply: input.previousApply,
		diffDigest: ordinaryDiffDigest(input.before, input.after),
		purpose: input.purpose,
		startsAt: input.startsAt,
		expiresAt: input.expiresAt,
	};
	return parsePreviewOrdinaryDiff(result);
}

/** Verify a descriptor against the actual predecessor and candidate package. */
export function verifyPreviewOrdinaryDiff(input: {
	descriptor: unknown;
	before: OrdinaryPackage;
	after: OrdinaryPackage;
	now?: number;
	expectedApply?: Pick<OrdinaryApplyV1, "run" | "attempt" | "creator" | "source">;
}) {
	const descriptor = parsePreviewOrdinaryDiff(input.descriptor);
	const now = input.now ?? Date.now();
	assert(Number.isSafeInteger(now) && now >= descriptor.startsAt && now < descriptor.expiresAt, previewOrdinaryDiffError);
	compareChange(input.before, input.after, descriptor);
	const previous = descriptor.previousApply;
	if (input.expectedApply) {
		assert(previous.run === input.expectedApply.run && previous.attempt === input.expectedApply.attempt &&
			isDeepStrictEqual(previous.creator, input.expectedApply.creator) && isDeepStrictEqual(previous.source, input.expectedApply.source), previewOrdinaryDiffError);
	}
	return descriptor;
}

function compareChange(before: OrdinaryPackage, after: OrdinaryPackage, descriptor: PreviewOrdinaryDiffV1) {
	const previous = descriptor.previousApply;
	const snapshot = ordinaryPackageSnapshot(before, previous.snapshot.revision);
	checkCommonSnapshot(previous.snapshot, snapshot);
	assert(before.sourceSha === after.sourceSha && before.namespace === after.namespace && before.installationId === after.installationId && before.namespaceUid === after.namespaceUid,
		previewOrdinaryDiffError);
	assert(ordinaryDiffDigest(before, after) === descriptor.diffDigest && !isDeepStrictEqual(ordinaryFiles(before), ordinaryFiles(after)), previewOrdinaryDiffError);
}

// Compare bytes only. This is neither an admission decision nor an override
// of the historical parser. The installer separately reads the reviewed
// original, the actual Apply and the live rights before each conditional put.
export function comparePostInstallChange(before: OrdinaryPackage, after: OrdinaryPackage, apply: OrdinaryApplyV1) {
	const encoded = requiredFile(after, previewOrdinaryDiffPath);
	const descriptor = descriptorFields(Buffer.from(encoded, "base64").toString("utf8"));
	assert(descriptor.startsAt >= previewOrdinaryDiffDeadline && descriptor.purpose.trim() &&
		isDeepStrictEqual(descriptor.previousApply, apply), previewOrdinaryDiffError);
	compareChange(before, after, descriptor);
	return descriptor;
}

/** A later adoption/withdrawal package may carry the same ordinary approval. */
export function verifyPreviewOrdinaryDiffContinuation(input: {
	descriptor: unknown;
	previousDescriptor: unknown;
	before: OrdinaryPackage;
	after: OrdinaryPackage;
	now?: number;
}) {
	const descriptor = parsePreviewOrdinaryDiff(input.descriptor);
	const previousDescriptor = parsePreviewOrdinaryDiff(input.previousDescriptor);
	// The ordinary file comparison excludes this record. Pin its actual bytes
	// separately so parsed, but detached or rewritten, records cannot pass.
	const previousBytes = requiredFile(input.before, previewOrdinaryDiffPath);
	assert(requiredFile(input.after, previewOrdinaryDiffPath) === previousBytes &&
		isDeepStrictEqual(parsePreviewOrdinaryDiff(Buffer.from(previousBytes, "base64").toString("utf8")), previousDescriptor), previewOrdinaryDiffError);
	const now = input.now ?? Date.now();
	assert(isDeepStrictEqual(descriptor, previousDescriptor) && now >= descriptor.startsAt && now < descriptor.expiresAt, previewOrdinaryDiffError);
	assert(input.before.sourceSha === input.after.sourceSha &&
		input.before.namespace === input.after.namespace && input.before.installationId === input.after.installationId && input.before.namespaceUid === input.after.namespaceUid &&
		isDeepStrictEqual(ordinaryFiles(input.before), ordinaryFiles(input.after)), previewOrdinaryDiffError);
	return descriptor;
}

/** Every write boundary uses the same readback and cannot renew or rebind it. */
export function verifyPreviewOrdinaryDiffGate(input: Parameters<typeof verifyPreviewOrdinaryDiff>[0] & { phase: OrdinaryGatePhase }) {
	assert(["source", "reserve", "deliver", "apply"].includes(input.phase), previewOrdinaryDiffError);
	return verifyPreviewOrdinaryDiff(input);
}

/** Read-only boundary check used after the source write, reservation and just before Apply. */
export function verifyPreviewOrdinaryDiffReadback(input: {
	descriptor: unknown;
	phase: OrdinaryGatePhase;
	source: { uid: string; resourceVersion: string };
	expectedSource?: { uid: string; resourceVersion: string };
	now?: number;
}) {
	const descriptor = parsePreviewOrdinaryDiff(input.descriptor);
	const now = input.now ?? Date.now();
	assert(["source", "reserve", "deliver", "apply"].includes(input.phase) && now >= descriptor.startsAt && now < descriptor.expiresAt &&
		input.source.uid === descriptor.previousApply.source.uid && resourceVersion.test(input.source.resourceVersion) &&
		input.source.resourceVersion !== descriptor.previousApply.source.resourceVersion &&
		(!input.expectedSource || isDeepStrictEqual(input.source, input.expectedSource)), previewOrdinaryDiffError);
	return descriptor;
}

export function verifyPreviewOrdinaryDiffReclaim(input: {
	descriptor: unknown;
	readback: OrdinaryReadbackV1;
	mode: "normal" | "abort";
	complete?: boolean;
	expectedSource?: { uid: string; resourceVersion: string };
}) {
	const descriptor = parsePreviewOrdinaryDiff(input.descriptor);
	const readback = input.readback;
	assert(input.mode === "normal" || input.mode === "abort", previewOrdinaryDiffError);
	assert(typeof readback.uid === "string" && readback.uid === descriptor.previousApply.source.uid &&
		typeof readback.resourceVersion === "string" && resourceVersion.test(readback.resourceVersion) &&
		(!input.expectedSource
			? readback.resourceVersion === descriptor.previousApply.source.resourceVersion
			: isDeepStrictEqual({ uid: readback.uid, resourceVersion: readback.resourceVersion }, input.expectedSource)) &&
		readback.creator.run === descriptor.previousApply.creator.run && readback.creator.attempt === descriptor.previousApply.creator.attempt &&
		readback.complete === true && input.complete !== false, previewOrdinaryDiffError);
	return true;
}

export function requirePreviewOrdinaryDiffReclaimed(readback: OrdinaryReadbackV1 | undefined) {
	assert(readback?.complete === true, previewOrdinaryDiffError);
}

export function ordinaryDiffStage(stage: string | undefined) {
	assert(stage === undefined || ordinaryStages.has(stage), previewOrdinaryDiffError);
}
