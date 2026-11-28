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

type Files = Record<string, string>;
export type ResultSnapshot = { source: string; capacity: string; files: Files };
export type ResultStatus = {
	sameInstallation: boolean;
	current: boolean;
	retained: boolean;
	releaseScoped: boolean;
	capacityInputSha256: string;
	files: Files;
};

const digest = /^[a-f0-9]{64}$/u;
const resultFile =
	/^(?:api\/template-validation-(?:claude|codex|opencode|pi)\.json|worker\/execution-capacity-profiles\.json|evidence\/template-validation\/(?:claude|codex|opencode|pi)\/(?:candidate|preflight)\.json|evidence\/capacity\/[0-9a-f]{64}\.json)$/u;
const maxSecretBytes = 1024 * 1024;
const maxUnpackedBytes = 64 * 1024 * 1024;

export function parseStatus(raw: string): ResultStatus {
	const status = JSON.parse(raw) as ResultStatus;
	if (
		typeof status.sameInstallation !== "boolean" ||
		typeof status.current !== "boolean" ||
		typeof status.retained !== "boolean" ||
		typeof status.releaseScoped !== "boolean" ||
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
	const templates = ["codex", "claude", "opencode", "pi"];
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
			if (bytes.length <= maxSecretBytes) return bytes.toString("base64");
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
	const underRelease = scoped && !key.startsWith("evidence/capacity/");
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

export function readMountedInputs(
	root: string,
	source: string,
	status: ResultStatus,
): Files {
	const files: Files = {};
	for (const key of [profileKey, ...adoptionKeys]) {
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
	return { source, capacity: status.capacityInputSha256, files };
}

export function restore(
	root: string,
	source: string,
	scoped: boolean,
	snapshot: ResultSnapshot,
): void {
	for (const [key, value] of Object.entries(snapshot.files)) {
		const file = fileLocation(root, source, scoped, key);
		const bytes = Buffer.from(value, "base64");
		if (
			key.startsWith("evidence/capacity/") &&
			!key.endsWith(createHash("sha256").update(bytes).digest("hex") + ".json")
		)
			throw new Error("corrupt capacity evidence");
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		if (existsSync(file)) unlinkSync(file);
		writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
	}
}
