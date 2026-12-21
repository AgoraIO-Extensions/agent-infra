import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import type { MeasurementTuple } from "./preflight-attempts.ts";

type Files = Record<string, string>;
export type ResultSnapshot = { source: string; capacity: string; files: Files; codexOnly?: true };
export type ResultStatus = {
	sameInstallation: boolean;
	current: boolean;
	retained: boolean;
	releaseScoped: boolean;
	capacityInputSha256: string;
	files: Files;
	measurementTuples?: MeasurementTuple[];
	protectedToolProtocolVersion?: 1;
	codexOnly?: true;
};

/** Legacy all-ECI revisions use the original capacity bytes as their cache key. */
export function preflightCapacityInputSha256(bytes: Uint8Array, compute?: { agent: "eci" | "acs"; session: "eci" | "acs" }): string {
	const hash = createHash("sha256").update(bytes);
	if (compute && (compute.agent === "acs" || compute.session === "acs")) hash.update("\0" + JSON.stringify([compute.agent, compute.session]));
	return hash.digest("hex");
}

const digest = /^[a-f0-9]{64}$/u;
export const paseoStdioBindingFile = "paseo-stdio-candidate-binding.json";
const candidateFiles = {
	"claude-paseo": "claude-paseo-candidate-binding.json",
	"paseo-stdio": paseoStdioBindingFile,
} as const;
const resultFile =
	/^(?:api\/template-validation-(?:claude|codex|opencode|pi)\.json|worker\/execution-capacity-profiles\.json|(?:api|worker)\/(?:claude-paseo|paseo-stdio)-candidate-binding\.json|evidence\/(?:template-validation\/(?:claude|codex|opencode|pi)|claude-paseo|paseo-stdio)\/(?:candidate|preflight)\.json|evidence\/(?:capacity|retained-sdk-validation|retained-sdk-candidate)\/[0-9a-f]{64}\.json)$/u;
const contentAddressedEvidence = /^evidence\/(?:capacity|retained-sdk-validation|retained-sdk-candidate)\/[0-9a-f]{64}\.json$/u;
// Round up from the 103-tuple compatible ECI plan. The Secret byte limits still apply.
export const maxPreflightMeasurementBatch = 128;
const maxSecretBytes = 1024 * 1024;
const maxUnpackedBytes = 64 * 1024 * 1024;

export function parseStatus(raw: string): ResultStatus {
	const status = JSON.parse(raw) as ResultStatus;
	if (
		typeof status.sameInstallation !== "boolean" ||
		typeof status.current !== "boolean" ||
		typeof status.retained !== "boolean" ||
		typeof status.releaseScoped !== "boolean" ||
		(status.codexOnly !== undefined && status.codexOnly !== true) ||
		(status.protectedToolProtocolVersion !== undefined && status.protectedToolProtocolVersion !== 1) ||
		(status.measurementTuples !== undefined && (!Array.isArray(status.measurementTuples) || status.measurementTuples.length > maxPreflightMeasurementBatch)) ||
		!digest.test(status.capacityInputSha256) ||
		!status.files ||
		Array.isArray(status.files) ||
		typeof status.files !== "object"
	)
		throw new Error("invalid preflight status");
	return status;
}

function validateSnapshot(snapshot: ResultSnapshot): void {
	const keys = Object.keys(snapshot?.files ?? {});
	const templates = snapshot?.codexOnly === true ? ["codex"] : ["codex", "claude", "opencode", "pi"];
	const mandatory = [
		"worker/execution-capacity-profiles.json",
		...templates.flatMap((id) => [
			`api/template-validation-${id}.json`,
			`evidence/template-validation/${id}/preflight.json`,
			`evidence/template-validation/${id}/candidate.json`,
		]),
	];
	if (
		!snapshot ||
		(snapshot.codexOnly !== undefined && snapshot.codexOnly !== true) ||
		!/^[0-9a-f]{40}$/u.test(snapshot.source) ||
		!digest.test(snapshot.capacity) ||
		!mandatory.every((key) => keys.includes(key)) ||
		!keys.some((key) => key.startsWith("evidence/capacity/"))
	) {
		throw new Error("incomplete preflight results");
	}
	for (const [key, value] of Object.entries(snapshot.files)) {
		if (
			!resultFile.test(key) ||
			typeof value !== "string" ||
			!value ||
			Buffer.from(value, "base64").toString("base64") !== value
		)
			throw new Error("invalid preflight result file");
	}
	for (const [kind, file] of Object.entries(candidateFiles)) {
		if (!keys.some(key => key.includes(kind))) continue;
		const label = kind === "paseo-stdio" ? "Paseo stdio" : "Claude Paseo";
		const projected = snapshot.files["worker/" + file];
		const candidateKey = `evidence/${kind}/candidate.json`;
		const preflightKey = `evidence/${kind}/preflight.json`;
		const preflight = snapshot.files[preflightKey];
		if (!projected || snapshot.codexOnly || projected !== snapshot.files["api/" + file] ||
			!snapshot.files[candidateKey] || !preflight)
			throw new Error(`incomplete ${label} preflight results`);
		const projection = JSON.parse(Buffer.from(projected, "base64").toString("utf8"));
		const provenance = projection.validation?.adoption?.provenance;
		const capacityHash = projection.capacity?.conformanceEvidenceHash;
		const evidenceHash = (key: string) =>
			createHash("sha256").update(Buffer.from(snapshot.files[key] ?? "", "base64")).digest("hex");
		if (projection.scope?.source !== snapshot.source ||
			projection.preflight !== preflight ||
			provenance?.preflightFileSha256 !== evidenceHash(preflightKey) ||
			provenance?.candidateFileSha256 !== evidenceHash(candidateKey) ||
			typeof capacityHash !== "string" || !digest.test(capacityHash) ||
			!snapshot.files["evidence/capacity/" + capacityHash + ".json"] ||
			capacityHash !== evidenceHash("evidence/capacity/" + capacityHash + ".json"))
			throw new Error(`invalid ${label} preflight evidence`);
	}
}

export function unpack(encoded: string | undefined): ResultSnapshot[] {
	if (encoded === undefined) return [];
	const snapshots = JSON.parse(
		gunzipSync(Buffer.from(encoded, "base64"), {
			maxOutputLength: maxUnpackedBytes,
		}).toString("utf8"),
	) as ResultSnapshot[];
	if (!Array.isArray(snapshots) || !snapshots.length)
		throw new Error("invalid preflight results");
	for (const snapshot of snapshots) validateSnapshot(snapshot);
	return snapshots;
}

export function pack(
	snapshot: ResultSnapshot,
	previous: ResultSnapshot[],
	active?: ResultSnapshot,
	byteLimit = maxSecretBytes,
): string {
	validateSnapshot(snapshot);
	const keep =
		active && !isDeepStrictEqual(active, snapshot)
			? [snapshot, active]
			: [snapshot];
	const snapshots = [
		...keep,
		...previous.filter(
			(old) => !keep.some((item) => isDeepStrictEqual(old, item)),
		),
	];
	// Keep recent launch inputs available for rollback within the Kubernetes Secret size limit.
	while (snapshots.length >= keep.length) {
		const body = Buffer.from(JSON.stringify(snapshots));
		if (body.length <= maxUnpackedBytes) {
			const bytes = gzipSync(body);
			if (bytes.length <= byteLimit) return bytes.toString("base64");
		}
		snapshots.pop();
	}
	throw new Error("preflight results exceed a Kubernetes Secret");
}

function fileLocation(
	root: string,
	source: string,
	scoped: boolean,
	key: string,
): string {
	if (!/^[0-9a-f]{40}$/u.test(source) || !resultFile.test(key))
		throw new Error("invalid preflight file path");
	const isEvidence = key.startsWith("evidence/");
	const underRelease = scoped && !contentAddressedEvidence.test(key);
	const base = underRelease
		? join("release-config", source)
		: isEvidence
			? ""
			: "config";
	const file = join(root, base, key);
	let component = root;
	for (const part of ["", ...relative(root, file).split("/")]) {
		component = join(component, part);
		const stat = lstatSync(component, { throwIfNoEntry: false });
		if (
			stat &&
			(stat.isSymbolicLink() ||
				(component === file
					? !stat.isFile() || stat.nlink !== 1
					: !stat.isDirectory()))
		)
			throw new Error("invalid preflight file type");
	}
	return file;
}

export const profileKey = "worker/execution-capacity-profiles.json";
export const adoptionKeys = ["codex", "claude", "pi", "opencode"].map(
	(id) => `api/template-validation-${id}.json`,
);

export function snapshotAdoptionKeys(result: { codexOnly?: true; files: Files }): string[] {
	const keys = result.codexOnly ? adoptionKeys.filter(key => key === "api/template-validation-codex.json" || Object.hasOwn(result.files, key)) : adoptionKeys;
	return [...keys, ...Object.values(candidateFiles).flatMap(file => ["api", "worker"].map(role => role + "/" + file)).filter(key => Object.hasOwn(result.files, key))];
}

export function previewClaudePaseoBindingFromArchive(encoded: string) {
	return unpack(encoded)[0]?.files["api/" + candidateFiles["claude-paseo"]];
}

export function previewPaseoStdioBindingFromArchive(encoded: string) {
	return unpack(encoded)[0]?.files["api/" + paseoStdioBindingFile];
}

export function readMountedInputs(
	root: string,
	source: string,
	status: ResultStatus,
): Files {
	const files: Files = {};
	for (const key of [profileKey, ...snapshotAdoptionKeys(status)]) {
		const file = fileLocation(root, source, status.releaseScoped, key);
		if (relative(root, file) !== status.files[key])
			throw new Error("unexpected preflight result location");
		if (existsSync(file)) files[key] = readFileSync(file).toString("base64");
	}
	return files;
}

export function exportSnapshot(
	root: string,
	source: string,
	status: ResultStatus,
): ResultSnapshot {
	if (!status.sameInstallation || !status.current || !status.retained)
		throw new Error("cannot publish incomplete preflight results");
	const files: Files = {};
	for (const key of Object.keys(status.files).sort()) {
		const file = fileLocation(root, source, status.releaseScoped, key);
		if (relative(root, file) !== status.files[key])
			throw new Error("unexpected preflight result location");
		files[key] = readFileSync(file).toString("base64");
	}
	return { source, capacity: status.capacityInputSha256, files, ...(status.codexOnly && { codexOnly: true as const }) };
}

export function restore(
	root: string,
	source: string,
	scoped: boolean,
	snapshot: ResultSnapshot,
	codexOnly = false,
): void {
	for (const [key, value] of Object.entries(snapshot.files)) {
		// A previous release may seed capacity. Its other API adoptions cannot serve this release.
		if (codexOnly && source !== snapshot.source && /^api\/template-validation-(?:claude|opencode|pi)\.json$/u.test(key)) continue;
		const file = fileLocation(root, source, scoped, key);
		const bytes = Buffer.from(value, "base64");
		if (
			contentAddressedEvidence.test(key) &&
			!key.endsWith(createHash("sha256").update(bytes).digest("hex") + ".json")
		)
			throw new Error("corrupt capacity evidence");
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		if (existsSync(file)) unlinkSync(file);
		writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
	}
}
