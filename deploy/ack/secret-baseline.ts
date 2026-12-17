import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { brotliCompressSync, brotliDecompressSync, constants as zlib, gzipSync, gunzipSync } from "node:zlib";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";

import { adoptionKeys, profileKey } from "./preflight-results.ts";
import { isLegacyProductionEvaluationRuntime, legacyProductionEvaluationMaterial, productionEvaluationReference } from "./production-evaluation-input.ts";

type Files = Record<string, string>;
type ChangedFile = { path: string; sha256: string };
export type BaselineReceipt = { updated: ChangedFile[]; removed: ChangedFile[]; readbackVerified: boolean; writeOutcome?: "unknown" };

const name = "production-secret-baseline";
const relativeFile = (path: string) => !path.includes("\0") && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
const measured = new Set([profileKey, ...adoptionKeys]);
const measurementDirectory = /^(?:config|release-config\/[a-f0-9]{40})\//u;
const evidence = /^(?:release-config\/[a-f0-9]{40}\/)?evidence(?:\/|$)/u;
const managed = (path: string) => relativeFile(path) && !evidence.test(path) &&
	!(measurementDirectory.test(path) && measured.has(path.replace(measurementDirectory, "")));

export function baselineFiles(root: string): Files {
	if (!lstatSync(join(root, "..")).isDirectory() || !lstatSync(root).isDirectory())
		throw new Error("secret baseline must be a directory");
	const files: Files = Object.create(null);
	const physicalRoot = realpathSync(root);
	function visit(directory: string) {
		for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (!relativeFile(path)) throw new Error("unsupported secret baseline path");
			if (!managed(path)) continue;
			if (entry.isDirectory()) {
				visit(path);
				continue;
			}
			const file = realpathSync(join(root, path));
			const target = relative(physicalRoot, file);
			if (!managed(target) || !statSync(file).isFile())
				throw new Error("secret baseline links must resolve to files inside the baseline");
			files[path] = readFileSync(file).toString("base64");
		}
	}
	visit("");
	validateMaterials(files, true);
	return files;
}

function validateMaterials(files: Files, forward = false): void {
	// The Helm renderer reads every material reference in this manifest. Each path must
	// resolve to a file that we will replace with its verified cluster bytes.
	let legacy = forward && Object.entries(files).some(([path, bytes]) =>
		/^(?:config|release-config\/[a-f0-9]{40})\/(?:api|worker)\/evaluation-storage-(?:binding|runtime\.json)$/u.test(path) ||
		isLegacyProductionEvaluationRuntime("", bytes));
	try {
		const manifest = JSON.parse(Buffer.from(files["secrets.json"]!, "base64").toString("utf8"));
		productionEvaluationReference(manifest);
		for (const [name, item] of Object.entries(manifest.items) as [string, { keys: Record<string, string> }][]) {
			for (const path of Object.values(item.keys)) {
				if (typeof path !== "string" || isAbsolute(path) || !Object.hasOwn(files, normalize(path)))
					throw new Error();
			}
			if (forward && isLegacyProductionEvaluationRuntime(name, undefined))
				legacy = true;
		}
	} catch {
		throw new Error("secret baseline manifest or material reference is invalid");
	}
	// Historic Verify can restore the original files. A new baseline can only use the protected input.
	if (legacy) throw new Error(legacyProductionEvaluationMaterial);
}

function baselineHash(files: Files): string {
	return createHash("sha256").update(JSON.stringify(Object.keys(files).sort().map(path => [path, files[path]]))).digest("hex");
}

// kubectl receives manifests on stdin. Both its output and parser diagnostics can contain data.
type Kubectl = (args: string[], manifest?: string) => string;
function validateFiles(value: unknown): asserts value is Files {
	if (!value || typeof value !== "object" || Array.isArray(value) ||
		Object.entries(value).some(([path, bytes]) => !managed(path) || typeof bytes !== "string" || Buffer.from(bytes, "base64").toString("base64") !== bytes))
		throw new Error("invalid baseline files");
}

const secretBytes = 1024 * 1024;
const maxDecodedBytes = 12 * secretBytes;
type History = Record<string, Files>;

function pack(value: Files | History, encoding: "gzip" | "brotli" = "gzip"): Buffer {
	const bytes = Buffer.from(JSON.stringify(value));
	if (bytes.length > maxDecodedBytes) throw new Error("secret baseline or required history exceeds decoded size limit");
	return encoding === "gzip" ? gzipSync(bytes) : brotliCompressSync(bytes, {
		// History repeats materials beyond gzip's 32 KiB window.
		params: { [zlib.BROTLI_PARAM_QUALITY]: 5, [zlib.BROTLI_PARAM_LGWIN]: 24 },
	});
}

function decodeBase64(encoded: unknown): Buffer {
	if (typeof encoded !== "string" || encoded.length > Math.ceil(secretBytes / 3) * 4) throw new Error();
	const bytes = Buffer.from(encoded, "base64");
	if (bytes.toString("base64") !== encoded) throw new Error();
	return bytes;
}

function unpack(bytes: Buffer, encoding?: "gzip" | "brotli"): unknown {
	let json = bytes;
	if (encoding === "gzip") json = gunzipSync(bytes, { maxOutputLength: maxDecodedBytes });
	if (encoding === "brotli") {
		// @types/node omits the native info result overload.
		const { buffer, engine } = brotliDecompressSync(bytes, {
			maxOutputLength: maxDecodedBytes, info: true,
		}) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
		if (engine.bytesWritten !== bytes.length) throw new Error();
		json = buffer;
	}
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(json);
	const value: unknown = JSON.parse(text);
	// The writer uses JSON.stringify. A round trip detects members that parsing silently collapsed.
	if (JSON.stringify(value) !== text) throw new Error();
	return value;
}

function readCluster(kubectl: Kubectl): { files: Files; history: History; resourceVersion: string } | undefined {
	const raw = kubectl(["get", "secret", name, "--ignore-not-found", "-o", "json"]).trim();
	if (!raw) return undefined;
	try {
		const secret = JSON.parse(raw);
		const resourceVersion = secret.metadata?.resourceVersion;
		if (secret.type !== "Opaque" || typeof resourceVersion !== "string" || !resourceVersion) throw new Error();
		// The restricted runner installation creates only metadata, leaving ownership of data to this field manager.
		const data = secret.data ?? {};
		if (typeof data !== "object" || Array.isArray(data)) throw new Error();
		const keys = Object.keys(data);
		if (keys.length === 0) return { files: {}, history: {}, resourceVersion };
		if (keys.some(key => !["files.json", "files.gz", "history.gz", "history.br"].includes(key))) throw new Error();
		const compressed = Object.hasOwn(data, "files.gz");
		if (compressed === Object.hasOwn(data, "files.json")) throw new Error();
		const current = decodeBase64(data[compressed ? "files.gz" : "files.json"]);
		const brotliHistory = Object.hasOwn(data, "history.br");
		const gzipHistory = Object.hasOwn(data, "history.gz");
		if (brotliHistory && gzipHistory) throw new Error();
		const archive = brotliHistory || gzipHistory ? decodeBase64(data[brotliHistory ? "history.br" : "history.gz"]) : undefined;
		if (current.length + (archive?.length ?? 0) > secretBytes) throw new Error();

		const files = unpack(current, compressed ? "gzip" : undefined);
		validateFiles(files);
		const history = archive ? unpack(archive, brotliHistory ? "brotli" : "gzip") : {};
		if (!history || typeof history !== "object" || Array.isArray(history)) throw new Error();
		for (const [hash, archived] of Object.entries(history)) {
			validateFiles(archived);
			if (baselineHash(archived) !== hash) throw new Error();
		}
		return { files, history: history as History, resourceVersion };
	} catch {
		throw new Error("cluster secret baseline is invalid");
	}
}

/** Confirm the live baseline and every retained Helm reference without restoring material. */
export function confirmAdoptedCurrentSecretBaseline(expectedHash: string, retained: Set<string>, kubectl: Kubectl) {
	const store = readCluster(kubectl);
	if (!store || baselineHash(store.files) !== expectedHash ||
		[...retained].some(hash => hash !== expectedHash && !Object.hasOwn(store.history, hash)))
		throw new Error("current and retained secret baselines differ from adopted history");
	return store.resourceVersion;
}

/** Restore the baseline adopted by this Helm revision in the ephemeral deployment checkout. */
export function restoreSecretBaseline(root: string, source: string, scoped: boolean, expectedHash: string, kubectl: Kubectl, hasMeasurementArchive = false): void {
	const store = readCluster(kubectl);
	const files = store && (baselineHash(store.files) === expectedHash ? store.files : store.history[expectedHash]);
	if (!files || baselineHash(files) !== expectedHash) throw new Error("deployed secret baseline does not match the cluster copy");
	validateMaterials(files);
	for (const directory of [dirname(root), root]) {
		const entry = lstatSync(directory, { throwIfNoEntry: false });
		if (!entry) mkdirSync(directory, { mode: 0o700 });
		else if (!entry.isDirectory()) throw new Error("secret baseline must be a directory");
	}
	// Leave the separately validated measurement and evidence files for preflight import.
	function clear(directory: string) {
		for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (!managed(path)) continue;
			const file = join(root, path);
			if (entry.isDirectory()) {
				clear(path);
				if (!readdirSync(file).length) rmdirSync(file);
			} else unlinkSync(file);
		}
	}
	if (hasMeasurementArchive) {
		// Both verified inputs are available. Rebuild the ephemeral checkout without files or
		// links from a later release, including root evidence and generated compatibility aliases.
		rmSync(root, { recursive: true });
		mkdirSync(root, { mode: 0o700 });
	} else clear("");
	const releaseDirectory = join(root, "release-config", source);
	if (scoped) mkdirSync(releaseDirectory, { recursive: true, mode: 0o700 });
	else rmSync(releaseDirectory, { recursive: true, force: true });
	for (const [path, bytes] of Object.entries(files)) {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(file, Buffer.from(bytes, "base64"), { mode: 0o600, flag: "wx" });
	}
}

/**
 * Read one file of the baseline adopted by a Helm revision without changing the checkout.
 * Returns undefined only when that verified baseline lacks the path.
 */
export function readBaselineFile(expectedHash: string, path: string, kubectl: Kubectl): Buffer | undefined {
	const store = readCluster(kubectl);
	const files = store && (baselineHash(store.files) === expectedHash ? store.files : store.history[expectedHash]);
	if (!files || baselineHash(files) !== expectedHash) throw new Error("deployed secret baseline does not match the cluster copy");
	return Object.hasOwn(files, path) ? Buffer.from(files[path]!, "base64") : undefined;
}

export function syncSecretBaseline(
	root: string, namespace: string, kubectl: Kubectl,
	retainedHashes: () => Set<string>, admitDeployment: () => void, record: (receipt: BaselineReceipt) => void,
): { sha256: string; confirm: () => void } {
	const wanted = baselineFiles(root);
	const stored = readCluster(kubectl);
	const oldFiles = stored?.files ?? {};
	const digest = (path: string, bytes: string): ChangedFile => ({ path, sha256: createHash("sha256").update(Buffer.from(bytes, "base64")).digest("hex") });
	const updated = Object.keys(wanted).sort().filter(path => wanted[path] !== oldFiles[path]).map(path => digest(path, wanted[path]!));
	const removed = Object.keys(oldFiles).sort().filter(path => !Object.hasOwn(wanted, path)).map(path => digest(path, oldFiles[path]!));
	const changed = updated.length > 0 || removed.length > 0;
	const wantedHash = baselineHash(wanted);
	const retained = retainedHashes();
	const matches = (store: ReturnType<typeof readCluster>): boolean =>
		!!store && baselineHash(store.files) === wantedHash && [...retained].every(hash => hash === wantedHash || Object.hasOwn(store.history, hash));
	const readVerified = (): Files => {
		const store = readCluster(kubectl);
		if (!store || !matches(store)) throw new Error("cluster secret baseline or retained history differs from the deployment repository");
		return store.files;
	};
	if (changed) {
		const history: History = {};
		const oldHash = baselineHash(oldFiles);
		for (const hash of retained) {
			if (hash === wantedHash) continue;
			const archived = hash === oldHash ? oldFiles : stored?.history[hash];
			if (!archived) throw new Error("retained Helm revision lacks its secret baseline");
			history[hash] = archived;
		}
		const packed = pack(wanted);
		let archive = Object.keys(history).length ? pack(history) : undefined;
		let archiveKey = "history.gz";
		if (archive && packed.length + archive.length > secretBytes) {
			archive = pack(history, "brotli");
			archiveKey = "history.br";
		}
		if (packed.length + (archive?.length ?? 0) > secretBytes) throw new Error("secret baseline and required history exceed Kubernetes Secret size limit");
		admitDeployment();
		try {
			// The existing field manager drops replaced encoding keys in this apply.
			kubectl(["apply", "--server-side", "--field-manager=secret-baseline", "-f", "-"], JSON.stringify({
				apiVersion: "v1", kind: "Secret", type: "Opaque",
				metadata: { name, namespace, ...(stored ? { resourceVersion: stored.resourceVersion } : {}) },
				data: { "files.gz": packed.toString("base64"), ...(archive ? { [archiveKey]: archive.toString("base64") } : {}) },
			}));
		} catch (error) {
			// A failed client can lose the server's acknowledgement. Reconcile this write once.
			try {
				const observed = readCluster(kubectl);
				if (matches(observed)) record({ updated, removed, readbackVerified: true });
				else record({ updated, removed, readbackVerified: false, writeOutcome: "unknown" });
			} catch {
				record({ updated, removed, readbackVerified: false, writeOutcome: "unknown" });
			}
			throw error;
		}
		record({ updated, removed, readbackVerified: false });
	}
	const live = readVerified();
	record({ updated, removed, readbackVerified: true });
	// Replace the checkout's files with verified cluster bytes. The renderer consumes these paths;
	// unlink first so an existing alias is materialized without changing its target.
	for (const [path, bytes] of Object.entries(live)) {
		const file = join(root, path);
		unlinkSync(file);
		writeFileSync(file, Buffer.from(bytes, "base64"), { mode: 0o600, flag: "wx" });
	}
	return { sha256: wantedHash, confirm() {
		try {
			readVerified();
		} catch (error) {
			record({ updated, removed, readbackVerified: false });
			throw error;
		}
	} };
}
