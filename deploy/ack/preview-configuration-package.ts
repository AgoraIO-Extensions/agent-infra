import assert from "node:assert/strict";
import { createHash, createPublicKey } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { assertP3InstallInputs, p3Application, p3PackageStage, requireP3RecoveryCoverage } from "./preview-p3-sequence.ts";
import { deploymentScriptOutsideAdapters } from "./deployment-repository-layout.ts";
import { marker as previewInputInstallationMarker } from "./preview-input-guards.ts";
import { initialEvidenceFile, initialInputsSha256, inspectInstallationEvidence, verifyInitialEvidence } from "./preview-initial-evidence.ts";
import { hasReviewedMeasurement, isFirstSuccessor, type P3Scope } from "./preview-p3-scope.ts";
import { previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { ordinaryDiffStage, parsePreviewOrdinaryDiff, previewOrdinaryDiffError, previewOrdinaryDiffPath, previewOrdinaryReclaimAnnotation, verifyPreviewOrdinaryDiffContinuation, verifyPreviewOrdinaryDiffGate } from "./preview-ordinary-diff.ts";

/** The p3 configuration is delivered as an immutable, versioned package. */
export const previewConfigurationPackageKey = "configuration-package";
export const previewConfigurationBindingKey = "configuration-binding.json";
export const previewConfigurationVersionPath = "environments/p3/configuration-version.json";
export const previewConfigurationArchivePath = "environments/p3/configuration-package.json";
export const previewConfigurationSourceName = "p3-input-source";
export const previewConfigurationMarker = previewInputInstallationMarker;
export const previewConfigurationControlNamespace = "agent-infra-preview-control";
export const previewConfigurationPackageSchemaVersion = 1 as const;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha40 = /^[a-f0-9]{40}$/u;
const maxPackageBytes = 12 * 1024 * 1024;
const maxFileBytes = 512 * 1024;
const fixed = new Set(["values-p3.yaml", "values-generic-chart-p3.yaml"]);
const directories = ["environments/p3/", ".secrets/p3/"];
const textPath = /^[A-Za-z0-9.][A-Za-z0-9._/-]*$/u;
export const configurationFiles = [
	"deploy-access.yaml", "status-access.yaml", "template-preflight.json",
	"browser-acceptance-site.json", "postgres-initialization.json", "operator/single-agent-template-release.json",
	"directory-source/adapter.ts", "directory-source/package.json", "directory-source/source.ts",
];
export const roleFiles = [
	"configuration.mjs", "oidc.json", "encryption-public.json", "session-capacity.json",
	"session-reserves.json", "single-agent-release-reader.mjs", "skill-hub-api.mjs", "skill-hub-worker.mjs",
	"skill-policy.mjs", "skill-scanner.mjs", "worker-network.mjs", "wecom-production.mjs",
	"template-validation-codex.json", "template-validation-claude.json", "template-validation-opencode.json",
	"template-validation-pi.json", "execution-capacity-profiles.json", "file-signing-public.pem",
	"file-runtime-grant-public.pem", "skill-signer-public.pem",
];
export const modelEvidenceFiles = new Map([
	["api", ["template-validation-codex.json", "template-validation-claude.json", "template-validation-opencode.json", "template-validation-pi.json"]],
	["worker", ["execution-capacity-profiles.json"]],
]);

export const materialTarget = /^(?:material|config\/(?:api|worker))\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;

// Keep the protected p3 package and all slots' publishers on the same File Exchange contract.
// Private mounts must come from the separate materials source. Only public keys may
// be projected from configuration, and only when explicitly referenced.
export function fileDeploymentPublicKeys(fileConfig: Buffer | undefined, materials: Record<string, unknown>) {
	const check = (ok: unknown) => assert(ok, "PREVIEW_DEPLOY_INPUT_INVALID");
	const publicKeys = new Set<string>();
	const projectedRole = (reference: unknown) => {
		const mount = "/app/deployment/";
		if (typeof reference !== "string" || !reference.startsWith(mount)) return;
		const file = "config/api/" + reference.slice(mount.length);
		check(materialTarget.test(file) && !/\.(?:[cm]?js|tsx?|sh|py)$/iu.test(file));
		return file;
	};
	if (fileConfig) {
		const files = JSON.parse(fileConfig.toString("utf8"));
		for (const [reference, format] of [
			[files.storage?.credentialsFile, "json"], [files.checkpoints?.credentialsFile, "json"],
			[files.signing?.privateKeyFile, "pem"], ...(files.services ?? []).map((service: { tokenFile?: string }) => [service.tokenFile, "text"]),
		]) {
			const file = projectedRole(reference);
			if (file) check(Object.hasOwn(materials, file) && materials[file] === format);
		}
		for (const entry of [...(files.signing?.publicKeys ?? []), ...(files.runtime?.publicKeys ?? [])]) {
			const file = projectedRole(entry.publicKeyFile);
			if (file && Object.hasOwn(materials, file)) check(materials[file] === "pem");
			else if (file) publicKeys.add(file);
		}
	}
	return publicKeys;
}

export function checkFileDeploymentPublicKey(bytes: Buffer) {
	assert(bytes.length <= 1024 && /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/u.test(bytes.toString("utf8")) &&
		createPublicKey(bytes).asymmetricKeyType === "ed25519", "PREVIEW_DEPLOY_INPUT_INVALID");
}

const allowedPaths = new Set([
	...fixed,
	...["lane.json", "certificate.json", "deploy-materials.json", "oidc-acceptance.json", "operator/preview-source-sampling.json",
		"operator/paseo-stdio-candidate.json", ...configurationFiles, previewOrdinaryDiffPath.slice("environments/p3/".length)].map(path => "environments/p3/" + path),
	...["secrets.json", "material/installation.json", "evidence.json", "networkpolicy-config.json",
		"config/api/deployment-identities.json", "config/api/file-deployment.json", "config/operations/configuration.json",
		"config/worker/browser-conformance-candidate.json"].map(path => ".secrets/p3/" + path),
	...["api", "worker"].flatMap(role => roleFiles.map(name => ".secrets/p3/config/" + role + "/" + name)),
]);

function registeredConfigurationPath(path: string) {
	if (allowedPaths.has(path)) return true;
	// A template evidence path uses the public application SHA. The package
	// source identifies its configuration and can differ from that application.
	const release = /^\.secrets\/p3\/release-config\/[a-f0-9]{40}\/(api|worker)\/([^/]+)$/u.exec(path);
	return !!release && modelEvidenceFiles.get(release[1])?.includes(release[2]);
}

type PackageFiles = Record<string, string>;

export type PreviewConfigurationPackageV1 = {
	schemaVersion: typeof previewConfigurationPackageSchemaVersion;
	slot: "p3";
	version: string;
	sourceSha: string;
	namespace: string;
	installationId: string;
	namespaceUid?: string;
	files: PackageFiles;
};

export type PreviewConfigurationBindingV1 = {
	schemaVersion: typeof previewConfigurationPackageSchemaVersion;
	slot: "p3";
	version: string;
	sourceSha: string;
	packageSha256: string;
	namespace: string;
	installationId: string;
	namespaceUid?: string;
};

export function packageSha256(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function base64(value: unknown) {
	assert(typeof value === "string" && value.length > 0 && value.length <= Math.ceil(maxPackageBytes / 3) * 4);
	const bytes = Buffer.from(value, "base64");
	assert(bytes.toString("base64") === value && bytes.length > 0 && bytes.length <= maxFileBytes);
	return bytes;
}

function packagePath(path: string) {
	assert(typeof path === "string" && path.length > 0 && path.length <= 255 && textPath.test(path));
	const parts = path.split("/");
	assert(parts.every(part => part && part !== "." && part !== ".." && !/[\\\0\u0000-\u001f\u007f\ufffd]/u.test(part)));
	assert(!path.toLowerCase().includes(".git"));
	assert(fixed.has(path) || directories.some(prefix => path.startsWith(prefix)));
	assert(!deploymentScriptOutsideAdapters("agent-infra/" + path, () => false));
	assert(!path.split("/").slice(0, -1).includes("templates"));
	return path;
}

function checkedPackageFiles(files: unknown, reviewedDescriptor?: string) {
	assert(object(files) && Object.keys(files).length > 0 && Object.keys(files).length <= 512);
	let size = 0;
	for (const [path, encoded] of Object.entries(files)) {
		packagePath(path);
		// Unregistered files must never become deployment input merely because they are beneath a slot prefix.
		// The source SHA is validated by the package schema before this set is used by callers.
		if (path.startsWith(".secrets/p3/material/")) assert(path === ".secrets/p3/material/installation.json");
		assert(path !== previewConfigurationVersionPath && path !== previewConfigurationArchivePath);
		const bytes = base64(encoded);
		size += bytes.length;
		assert(size <= maxPackageBytes);
	}
	if (reviewedDescriptor !== undefined) {
		assert(Object.hasOwn(files, previewOrdinaryDiffPath) &&
			packageSha256(base64(files[previewOrdinaryDiffPath])) === reviewedDescriptor, previewOrdinaryDiffError);
	} else if (Object.hasOwn(files, previewOrdinaryDiffPath)) {
		parsePreviewOrdinaryDiff(JSON.parse(base64(files[previewOrdinaryDiffPath]!).toString("utf8")));
	}
	let materials: Record<string, unknown> = {};
	const descriptor = files["environments/p3/deploy-materials.json"];
	if (descriptor !== undefined) {
		const value = JSON.parse(base64(descriptor).toString("utf8"));
		assert(object(value?.files));
		materials = value.files;
		for (const path of Object.keys(materials)) {
			const target = ".secrets/p3/" + path;
			assert(!Object.hasOwn(files, target) && !Object.keys(files).some(name => name.startsWith(target + "/") || target.startsWith(name + "/")));
		}
	}
	return { files: files as PackageFiles, materials };
}

export function parsePreviewConfigurationPackage(value: unknown): PreviewConfigurationPackageV1 {
	return parsePackage(value);
}

// Only provision's installation check can supply this exact byte commitment.
// All public encoders, decoders and other consumers retain the old bound.
function parsePackage(value: unknown, reviewedDescriptor?: string): PreviewConfigurationPackageV1 {
	const parsed = typeof value === "string"
		? JSON.parse(gunzipSync(Buffer.from(value, "base64"), { maxOutputLength: maxPackageBytes }).toString("utf8"))
		: value;
	assert(object(parsed) && Object.keys(parsed).sort().join(",") === "files,installationId,namespace,schemaVersion,slot,sourceSha,version" ||
		object(parsed) && Object.keys(parsed).sort().join(",") === "files,installationId,namespace,namespaceUid,schemaVersion,slot,sourceSha,version");
	assert(parsed.schemaVersion === previewConfigurationPackageSchemaVersion && parsed.slot === "p3" &&
		typeof parsed.version === "string" && uuid.test(parsed.version) && typeof parsed.sourceSha === "string" && sha40.test(parsed.sourceSha) &&
		parsed.namespace === previewNamespace("p3") && typeof parsed.installationId === "string" && uuid.test(parsed.installationId) &&
		(parsed.namespaceUid === undefined || typeof parsed.namespaceUid === "string" && uuid.test(parsed.namespaceUid)));
	const { files, materials } = checkedPackageFiles(parsed.files, reviewedDescriptor);
	const secrets = ".secrets/p3/";
	const fileConfig = files[secrets + "config/api/file-deployment.json"];
	const publicKeys = fileDeploymentPublicKeys(fileConfig ? base64(fileConfig) : undefined, materials);
	for (const path of publicKeys) checkFileDeploymentPublicKey(base64(files[secrets + path]));
	for (const path of Object.keys(files))
		assert(registeredConfigurationPath(path) || path.startsWith(secrets) && publicKeys.has(path.slice(secrets.length)));
	for (const path of ["values-p3.yaml", "values-generic-chart-p3.yaml", "environments/p3/lane.json", ".secrets/p3/secrets.json", ".secrets/p3/material/installation.json"])
		assert(Object.hasOwn(files, path));
	const lane = JSON.parse(base64(files["environments/p3/lane.json"]).toString("utf8"));
	const identity = JSON.parse(base64(files[".secrets/p3/material/installation.json"]).toString("utf8"));
	const manifest = JSON.parse(base64(files[".secrets/p3/secrets.json"]).toString("utf8"));
	assert(object(manifest) && Object.keys(manifest).every(key => key === "items") && object(manifest.items));
	for (const item of Object.values(manifest.items)) {
		assert(object(item) && Object.keys(item).every(key => key === "type" || key === "keep" || key === "keys") &&
			(item.type === undefined || typeof item.type === "string") &&
			(item.keep === undefined || typeof item.keep === "boolean") && object(item.keys));
		for (const path of Object.values(item.keys))
			assert(typeof path === "string" && materialTarget.test(path) &&
				(path.startsWith("material/") || Object.hasOwn(materials, path)) &&
				path !== "material/installation.json");
	}
	assert(lane?.environment === "p3" && lane.namespace === parsed.namespace && lane.release === "agent-infra" &&
		identity?.schemaVersion === 1 && identity.environment === "p3" && identity.namespace === parsed.namespace &&
		identity.installationId === parsed.installationId && (identity.namespaceUid === parsed.namespaceUid ||
			identity.namespaceUid === undefined && parsed.namespaceUid === undefined));
	const packageBytes = compressPackage(parsed as PreviewConfigurationPackageV1);
	assert(packageBytes.length <= maxPackageBytes);
	return parsed as PreviewConfigurationPackageV1;
}

export function encodePreviewConfigurationPackage(value: PreviewConfigurationPackageV1): Buffer {
	assert(value.schemaVersion === previewConfigurationPackageSchemaVersion && value.slot === "p3");
	checkedPackageFiles(value.files);
	return compressPackage(value);
}

function compressPackage(value: PreviewConfigurationPackageV1) {
	const text = JSON.stringify(value);
	assert(Buffer.byteLength(text) <= maxPackageBytes);
	return gzipSync(text, { level: 9 });
}

export function previewConfigurationPackageBinding(value: PreviewConfigurationPackageV1, bytes = encodePreviewConfigurationPackage(value)): PreviewConfigurationBindingV1 {
	return {
		schemaVersion: previewConfigurationPackageSchemaVersion,
		slot: "p3",
		version: value.version,
		sourceSha: value.sourceSha,
		packageSha256: packageSha256(bytes),
		namespace: value.namespace,
		installationId: value.installationId,
		...(value.namespaceUid ? { namespaceUid: value.namespaceUid } : {}),
	};
}

export function decodePreviewConfigurationPackage(encoded: string): { package: PreviewConfigurationPackageV1; bytes: Buffer; binding: PreviewConfigurationBindingV1 } {
	return decodePackage(encoded);
}

// Only the installer holds both commitments for an acknowledged operation.
// Keep the public decoder independent of any extra arguments from callers.
type ReviewedPackage = { packageSha256: string; descriptorSha256: string };
function decodePackage(encoded: string, reviewed?: ReviewedPackage) {
	assert(typeof encoded === "string");
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.toString("base64") === encoded && bytes.length > 0 && bytes.length <= maxPackageBytes);
	if (reviewed) assert(packageSha256(bytes) === reviewed.packageSha256);
	const value = parsePackage(encoded, reviewed?.descriptorSha256);
	const binding = previewConfigurationPackageBinding(value, bytes);
	return { package: value, bytes, binding };
}

export function configurationVersionBytes(value: PreviewConfigurationPackageV1, bytes = encodePreviewConfigurationPackage(value)) {
	const binding = previewConfigurationPackageBinding(value, bytes);
	return Buffer.from(JSON.stringify(binding));
}

export function configurationArchiveBytes(value: PreviewConfigurationPackageV1, bytes = encodePreviewConfigurationPackage(value)) {
	return Buffer.from(JSON.stringify({ schemaVersion: 1, package: bytes.toString("base64") }));
}

export function readConfigurationArchive(value: Uint8Array | string) {
	const parsed = JSON.parse(Buffer.from(value).toString("utf8"));
	assert(parsed?.schemaVersion === 1 && typeof parsed.package === "string");
	return decodePreviewConfigurationPackage(parsed.package);
}

export function readPreviewConfigurationPackageFile(path: string): PreviewConfigurationPackageV1 {
	assert(isAbsolute(path));
	const stat = lstatSync(path);
	assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && stat.size <= maxPackageBytes);
	const bytes = readFileSync(path);
	try {
		return parsePreviewConfigurationPackage(JSON.parse(bytes.toString("utf8")));
	} catch (error) {
		if (error instanceof SyntaxError) return parsePreviewConfigurationPackage(bytes.toString("base64"));
		throw error;
	}
}

export function packageFilesFromDirectory(root: string, value: { slot?: unknown; version?: unknown; sourceSha?: unknown; namespaceUid?: unknown } = {}): PreviewConfigurationPackageV1 {
	const directory = realpathSync(root);
	const slot = previewSlot(value.slot ?? "p3");
	assert(slot === "p3");
	const read = (path: string) => {
		packagePath(path);
		const full = join(directory, path);
		assert(realpathSync(dirname(full)) === dirname(full));
		const stat = lstatSync(full);
		assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && stat.size > 0 && stat.size <= maxFileBytes);
		return readFileSync(full).toString("base64");
	};
	const files: PackageFiles = Object.create(null);
	for (const path of [...fixed, ...directories.flatMap(prefix => {
		const base = join(directory, prefix);
		const result: string[] = [];
		const walk = (current: string) => {
			for (const entry of readdirSync(current)) {
				const full = join(current, entry);
				const relativePath = relative(directory, full).split(sep).join("/");
				if (entry === "templates" || deploymentScriptOutsideAdapters("agent-infra/" + relativePath, () => false)) continue;
				if (relativePath === previewConfigurationVersionPath || relativePath === previewConfigurationArchivePath) continue;
				if (relativePath.startsWith(".secrets/p3/material/") && relativePath !== ".secrets/p3/material/installation.json") continue;
				if (lstatSync(full).isDirectory()) walk(full);
				else result.push(relativePath);
			}
		};
		if (lstatSync(base).isDirectory()) walk(base);
		return result;
	})]) files[path] = read(path);
	const lane = JSON.parse(Buffer.from(files["environments/p3/lane.json"], "base64").toString("utf8"));
	const identity = JSON.parse(Buffer.from(files[".secrets/p3/material/installation.json"], "base64").toString("utf8"));
	assert(lane?.namespace === previewNamespace("p3") && identity?.namespace === lane.namespace && uuid.test(identity.installationId));
	const sourceSha = value.sourceSha;
	assert(typeof sourceSha === "string" && sha40.test(sourceSha));
	const version = value.version;
	assert(typeof version === "string" && uuid.test(version));
	return {
		schemaVersion: 1, slot: "p3", version, sourceSha, namespace: lane.namespace, installationId: identity.installationId,
		...(typeof value.namespaceUid === "string" ? { namespaceUid: value.namespaceUid } : {}), files,
	};
}

export function protectedPackagePath(path: string) {
	const inbox = join(realpathSync(homedir()), ".local/state/agent-infra/private/inbox");
	assert(realpathSync(inbox) === inbox);
	for (const parent of [dirname(inbox), inbox]) {
		const directory = lstatSync(parent);
		assert(directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0);
	}
	assert(isAbsolute(path) && dirname(path) === inbox && realpathSync(path) === path);
	const stat = lstatSync(path);
	assert(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0 && stat.size <= maxPackageBytes);
	return stat;
}

// The separate first-install evidence is never a member of a configuration
// package or inputs.gz. Both Secrets already exist. Count every retained key
// once, after replacement, and also bound the *whole* serialized documents.
export const firstNetworkKey = "p3-first-network-v1.json";
const fullResponseLimit = 12 * 1024 * 1024;
const dataLimit = 1024 * 1024;
const protectedSource = "PREVIEW_P3_PROTECTED_SOURCE_UNVERIFIED";

export function firstNetworkData(data: Record<string, string>) {
	try {
		assert(object(data) && Object.keys(data).length > 0);
		let total = 0;
		for (const [name, encoded] of Object.entries(data)) {
			assert(/^[a-zA-Z0-9._-]{1,253}$/u.test(name) && typeof encoded === "string");
			const decoded = Buffer.from(encoded, "base64");
			total += decoded.length;
			assert(total <= dataLimit && encoded.length === 4 * Math.ceil(decoded.length / 3) &&
				decoded.toString("base64") === encoded);
		}
	} catch { throw new Error(protectedSource); }
}

type ProtectedSnapshot = {
	apiVersion: "v1"; kind: "Secret"; type: "Opaque"; immutable?: boolean;
	metadata: { name: string; namespace: string; uid: string; resourceVersion: string;
		annotations?: Record<string, string>; managedFields?: unknown; deletionTimestamp?: string };
	data: Record<string, string>;
};

export function firstNetworkSnapshot(text: string, name: "p3-input-source" | "p3-deploy-input" | "p3-deploy-material-source"): ProtectedSnapshot {
	try {
		assert(typeof text === "string" && Buffer.byteLength(text) <= fullResponseLimit);
		const snapshot = JSON.parse(text);
		const meta = snapshot?.metadata;
		assert(snapshot?.kind === "Secret" && snapshot.apiVersion === "v1" && snapshot.type === "Opaque" &&
			meta?.name === name && meta.namespace === previewConfigurationControlNamespace && !meta.deletionTimestamp &&
			typeof meta.uid === "string" && meta.uid.length && typeof meta.resourceVersion === "string" &&
			/^[1-9]\d{0,30}$/u.test(meta.resourceVersion) && !Object.hasOwn(snapshot,"stringData"));
		firstNetworkData(snapshot.data);
		return snapshot;
	} catch { throw new Error(protectedSource); }
}

// No read/replace adapter is introduced here. The installer and publisher
// keep their distinct existing transports. A lost response may be followed by
// one read for reconciliation, but can never be upgraded into a confirmation.
export function firstNetworkUpdate(before: ProtectedSnapshot, additions: Record<string,string>) {
	try {
		before = structuredClone(before);
		const { name, uid, resourceVersion } = before.metadata;
		assert(name === previewConfigurationSourceName || name === "p3-deploy-input");
		firstNetworkSnapshot(JSON.stringify(before), name);
		assert((before.immutable === undefined || before.immutable === false) && !Object.hasOwn(before.data, firstNetworkKey) &&
			additions[firstNetworkKey] && isDeepStrictEqual(Object.keys(additions).sort(), name === previewConfigurationSourceName
				? [firstNetworkKey] : ["binding.json","inputs.gz",firstNetworkKey]));
		const data = { ...before.data, ...additions };
		assert(Buffer.from(data[firstNetworkKey], "base64").length > 0);
		firstNetworkData(data);
		const request = JSON.stringify(name === previewConfigurationSourceName ? { ...before, data } :
			{ metadata: { uid, resourceVersion }, data: additions });
		assert(Buffer.byteLength(request) <= fullResponseLimit);
		// A small patch does not bound the response. Secret data are limited
		// separately. Keep room for the normal JSON envelope, RV and managed
		// fields even when a client reads indented output instead of compact.
		const projected = JSON.stringify({ ...before, data }, null, 4);
		assert(Buffer.byteLength(projected) + dataLimit < fullResponseLimit);
		const stable = (value: ProtectedSnapshot) => {
			const { resourceVersion: _version, managedFields: _managed, ...metadata } = value.metadata;
			return { ...value, metadata, data };
		};
		const expected = stable(before);
		const match = (text: string) => {
			const live = firstNetworkSnapshot(text, name);
			assert(live.metadata.uid === uid && live.metadata.resourceVersion !== resourceVersion &&
				isDeepStrictEqual(stable(live), expected) && isDeepStrictEqual(live.data, data));
			return live;
		};
		return { request, received(response: string, readback: string) {
			try {
				const actual = match(response);
				const live = match(readback);
				assert(actual.metadata.resourceVersion === live.metadata.resourceVersion);
				return live;
			} catch { throw new Error(protectedSource); }
		} };
	} catch { throw new Error(protectedSource); }
}


// A comparison in the installation holder's domain. Do not turn two GETs
// into a historical write response. In particular 29.done has no Secret
// identity. Material stability is knowable only over this observation.
export async function firstNetworkSource(sourceText: string, materialText: string, history: {
	seal: { step: string; sealed: string; output: string };
	configured: { step: string; uid: string; resourceVersion: string; packageSha256: string };
	supply: { step: string; delivery: string };
	materials: { step: string };
}, original: { pullRevision: string; inboxFile: string; delivery: Buffer }, scope: P3Scope) {
	try {
		const source = firstNetworkSnapshot(sourceText, "p3-input-source");
		const material = firstNetworkSnapshot(materialText, "p3-deploy-material-source");
		const { uid, resourceVersion } = source.metadata;
		assert(scope.measurement && isFirstSuccessor(scope) && !source.immutable && !Object.hasOwn(source.data,firstNetworkKey));
		const { package: value, binding } = currentConfiguration(source);
		const encoded = source.data[initialRegistryKey]!;
		const origin = initialRegistryOrigin(value,uid,encoded,scope);
		const { seal, configured, supply, materials } = history;
		const inputs = initialInputsSha256(value);
		const spec = JSON.parse(base64(value.files["environments/p3/deploy-materials.json"]).toString());
		assert(spec.initialTrialSha256 && isAbsolute(original.inboxFile) && original.pullRevision);
		assert(seal.step === "seal" && seal.sealed === packageSha256(Buffer.from(JSON.stringify(value))) &&
			isAbsolute(seal.output) && isDeepStrictEqual(configured,{ step:"configuration",uid,resourceVersion,
				packageSha256:binding.packageSha256 }) && isDeepStrictEqual(supply,{step:"supply",delivery:packageSha256(Buffer.from(JSON.stringify([
				"6045-next-measurement",origin.operation,scope.measurement.executorSha,scope.measurement.reviewId,inputs,
				spec.initialTrialSha256,original.pullRevision,original.inboxFile,packageSha256(original.delivery)])))}) &&
			isDeepStrictEqual(materials,{step:"materials"}));
		assert(material.metadata.annotations?.["agent-infra.agora.io/preview-deploy-material-source"] === "p3" &&
			Object.keys(material.data).sort().join(",") === "binding.json,material.json");
		const registration = JSON.parse(Buffer.from(material.data["binding.json"]!,"base64").toString("utf8"));
		const delivery = JSON.parse(original.delivery.toString("utf8"));
		assert(isDeepStrictEqual(registration.initialRegistry,{ source:{ uid,resourceVersion },encoded }) &&
			registration.version === scope.materialVersion && registration.installationId === value.installationId &&
			registration.namespaceUid === value.namespaceUid && registration.initialTrial === delivery.initialTrial &&
			isDeepStrictEqual(delivery.files,JSON.parse(Buffer.from(material.data["material.json"]!,"base64").toString("utf8"))));
		const { initialRegistry: _link, ...registered } = registration;
		const { matchesInstalledP3MaterialBinding } = await import("./preview-deploy-materials.ts");
		assert(await matchesInstalledP3MaterialBinding(value,registered,delivery.files));
		const retained = (text: string) => {
			const live = firstNetworkSnapshot(text, "p3-deploy-material-source");
			assert(isDeepStrictEqual(live,material));
		};
		// Only an in-memory comparison plan. No write capability, signing,
		// or durable reservation is provided by the comparison itself.
		let planned = false;
		return (evidence: Buffer) => {
			try {
				assert(!planned);
				planned = true;
				const encoded = evidence.toString("base64");
				const attached = inspectInstallationEvidence(value,scope,{ configuration:binding,source:{uid,resourceVersion},encoded });
				const update = firstNetworkUpdate(source,{ [firstNetworkKey]:encoded });
				let received = false;
				return { request:update.request, received(answer: string, read: string, currentMaterial: string) {
					try {
						assert(!received);
						received = true;
						const confirmed = update.received(answer,read);
						assert(Date.now() < Date.parse(attached.expiresAt));
						retained(currentMaterial);
						return (next: string, nextMaterial: string) => {
							try {
								assert(Date.now() < Date.parse(attached.expiresAt));
								assert(isDeepStrictEqual(firstNetworkSnapshot(next,"p3-input-source"),confirmed));
								retained(nextMaterial);
							} catch { throw new Error(protectedSource); }
						};
					} catch { throw new Error(protectedSource); }
				} };
			} catch { throw new Error(protectedSource); }
		};
	} catch { throw new Error(protectedSource); }
}

type Kube = (args: string[], input?: string) => string;
type Secret = { apiVersion?: string; kind?: string; type?: string; metadata?: { name?: string; namespace?: string; uid?: string; resourceVersion?: string; annotations?: Record<string, string>; deletionTimestamp?: string }; data?: Record<string, string> };
export type { Secret as PreviewConfigurationSnapshot };

function sourceSecret(kube: Kube): Secret | undefined {
	const raw = kube(["get", "secret", previewConfigurationSourceName, "-n", previewConfigurationControlNamespace, "--ignore-not-found", "-o", "json"]);
	if (!raw.trim()) return;
	const secret = JSON.parse(raw) as Secret;
	assert(secret.apiVersion === "v1" && secret.kind === "Secret" && secret.type === "Opaque" && secret.metadata?.name === previewConfigurationSourceName &&
		secret.metadata.namespace === previewConfigurationControlNamespace && typeof secret.metadata.annotations?.[previewConfigurationMarker] === "string" && secret.metadata.annotations[previewConfigurationMarker] &&
		typeof secret.metadata.uid === "string" && typeof secret.metadata.resourceVersion === "string" && !secret.metadata.deletionTimestamp && secret.data);
	return secret;
}

// Match the published request and its original archive to the protected
// source. Apply success must be checked separately against the writer.
function deployInputBinding(kube: Kube, source: Secret, prior: ReturnType<typeof currentConfiguration>, reviewed?: InstallReview) {
	const invalid = "PREVIEW_ORDINARY_STAGE_UNAVAILABLE";
	const read = () => {
		const secret: Secret = JSON.parse(kube(["get", "secret", "p3-deploy-input", "-n", previewConfigurationControlNamespace, "-o", "json"]));
		const meta = secret.metadata;
		assert(secret.apiVersion === "v1" && secret.kind === "Secret" && secret.type === "Opaque" &&
			meta?.name === "p3-deploy-input" && meta.namespace === previewConfigurationControlNamespace && !meta.deletionTimestamp &&
			typeof meta.uid === "string" && meta.uid && typeof meta.resourceVersion === "string" && meta.resourceVersion && secret.data, invalid);
		return { uid: meta.uid, resourceVersion: meta.resourceVersion, data: secret.data };
	};
	try {
		const target = read();
		const bound = base64(target.data["binding.json"]);
		const binding: unknown = JSON.parse(bound.toString("utf8"));
		assert(object(binding), invalid);
		const attached = Object.hasOwn(target.data,firstNetworkKey);
		assert(attached === Object.hasOwn(source.data!,firstNetworkKey) &&
			attached === Object.hasOwn(binding,"networkEvidence") && attached === Object.hasOwn(binding,"networkEvidenceId"),invalid);
		if (attached) {
			assert(reviewed?.measurement && binding.p3Stage === "install" && bound.equals(Buffer.from(JSON.stringify(binding))) &&
				source.data![firstNetworkKey] === target.data[firstNetworkKey],invalid);
			firstNetworkData(source.data!);
			firstNetworkData(target.data);
		}
		const { p3Stage: stage, run, previousRun, previousVersion } = binding;
		assert(binding.slot === "p3" && typeof stage === "string" && typeof run === "string" && /^[1-9]\d{0,15}$/u.test(run) &&
			Number.isSafeInteger(Number(run)) && binding.attempt === "1" && binding.previousAttempt === 1 &&
			typeof previousRun === "number" && Number.isSafeInteger(previousRun) && previousRun > 0 && previousRun < Number(run) &&
			typeof previousVersion === "string" && uuid.test(previousVersion) && previousVersion !== prior.binding.version &&
			!["recovery", "sourceCleanup", "piCheckpointSampleSha256"].some(key => Object.hasOwn(binding, key)) &&
			binding.commit === prior.binding.sourceSha && binding.configurationVersion === prior.binding.version &&
			binding.configurationSha256 === prior.binding.packageSha256 &&
			isDeepStrictEqual(binding.sourceIdentity, { uid: source.metadata?.uid, resourceVersion: source.metadata?.resourceVersion }), invalid);
		const encoded = target.data["inputs.gz"];
		assert(typeof encoded === "string" && encoded.length <= Math.ceil(maxPackageBytes / 3) * 4, invalid);
		const packed = Buffer.from(encoded, "base64");
		assert(packed.toString("base64") === encoded && packageSha256(packed) === binding.sha256, invalid);
		const files = JSON.parse(gunzipSync(packed, { maxOutputLength: maxPackageBytes }).toString("utf8"));
		// The archive wraps the exact source bytes. Only a subset of the
		// package is projected alongside it for the writer.
		const required = [...fixed, "environments/p3/lane.json", "environments/p3/certificate.json", "environments/p3/deploy-materials.json",
			".secrets/p3/material/installation.json", ".secrets/p3/secrets.json", ".secrets/p3/evidence.json"];
		for (const path of ["environments/p3/operator/paseo-stdio-candidate.json", ".secrets/p3/config/worker/browser-conformance-candidate.json"])
			if (Object.hasOwn(prior.package.files, path)) required.push(path);
		assert(object(files) &&
			files[previewConfigurationArchivePath] === configurationArchiveBytes(prior.package, prior.bytes).toString("base64") &&
			files[previewConfigurationVersionPath] === configurationVersionBytes(prior.package, prior.bytes).toString("base64") &&
			required.every(path => Object.hasOwn(files, path)) &&
			Object.entries(files).every(([path, content]) => path === previewConfigurationArchivePath || path === previewConfigurationVersionPath ||
				(Object.hasOwn(prior.package.files, path) && content === prior.package.files[path])), invalid);
		// Only the original install published this link. Later transitions
		// carry another source RV and cannot reconstruct its creation answer.
		const retained = source.data?.[initialRegistryKey];
		if (stage === "install" && (previousRun === 51381248649 || retained !== undefined ||
			Object.hasOwn(binding, "initialRegistrySha256") || Object.hasOwn(binding, "reviewId"))) {
			const { uid, resourceVersion } = source.metadata!;
			assert(retained && uid && resourceVersion && previousRun === 51381248649, invalid);
			const origin = initialRegistryOrigin(prior.package, uid, retained, reviewed);
			assert(origin.previousVersion === previousVersion && (reviewed?.reviewId ?? origin.reviewId) === binding.reviewId &&
				initialRegistryPublication({ uid, resourceVersion }, prior.binding.packageSha256, retained, run, "1") ===
					binding.initialRegistrySha256, invalid);
		}
		const checkCurrent = () => {
			// Only the source supports CAS here. Recheck the same two objects
			// after validation and preserve the original UID/RV for replace.
			assert(isDeepStrictEqual(read(), target) && isDeepStrictEqual(sourceSecret(kube), source), invalid);
		};
		return { stage, run: Number(run), previousRun, binding, target: { uid: target.uid, resourceVersion: target.resourceVersion },
			...(attached && { sealed:target.data[firstNetworkKey] }),checkCurrent };
	} catch {
		throw new Error(invalid);
	}
}

function currentConfiguration(secret: Secret, reviewed?: ReviewedPackage) {
	const data = secret.data!;
	assert(!["helm-repository", "helm-deploy-key", "known-hosts"].some(key => Object.hasOwn(data, key)));
	const decoded = decodePackage(data[previewConfigurationPackageKey], reviewed);
	assert(secret.metadata?.annotations?.[previewConfigurationMarker] === decoded.binding.installationId);
	assert.deepEqual(JSON.parse(Buffer.from(data[previewConfigurationBindingKey], "base64").toString("utf8")), decoded.binding);
	return decoded;
}

// This key belongs to the installer's named source, never to the archive.
// Neither the package nor the later dispatch can provide a create response.
export const initialRegistryKey = "initial-registry.json";
type InstallReview = Pick<P3Scope, "reviewId" | "executorSha" | "creation" | "measurement">;
type Origin = { reviewId: string; executorSha: string; previousVersion: string; operation: string; receipt: string; supplied: string };
type SourceIdentity = { uid: string; resourceVersion: string };
const invalidOrigin = "PREVIEW_INITIAL_REGISTRY_INVALID";

export function initialRegistryOperation(value: PreviewConfigurationPackageV1, uid: string, reviewId: string, executorSha: string, previousVersion: string) {
	assert(uuid.test(uid) && uuid.test(previousVersion) && previousVersion !== value.version && sha40.test(executorSha) &&
		/^[a-f0-9]{64}$/u.test(reviewId) && value.namespaceUid, invalidOrigin);
	return packageSha256(Buffer.from(JSON.stringify(["p3-install", p3Application, uid, previousVersion, reviewId, executorSha, initialInputsSha256(value)])));
}

// The original holders have the old draft and recompute the operation.
// Hosted readers have only the retained six fields, their own checked
// measurement and the original publication commitment. They must never
// reconstruct historical inputs from the new package (even if unchanged).
export function initialRegistryOrigin(value: PreviewConfigurationPackageV1, uid: string, encoded: string, reviewed?: InstallReview) {
	const bytes = base64(encoded);
	const { reviewId, executorSha, previousVersion, operation, receipt, supplied }: Origin = JSON.parse(bytes.toString("utf8"));
	const origin = { reviewId, executorSha, previousVersion, operation, receipt, supplied };
	const original = reviewed?.creation ?? reviewed;
	if (original) assert(original.executorSha === executorSha && original.reviewId === reviewId, invalidOrigin);
	assert(Object.values(origin).every(field => typeof field === "string") && bytes.equals(Buffer.from(JSON.stringify(origin))) &&
		[operation, receipt, supplied].every(field => /^[a-f0-9]{64}$/u.test(field)), invalidOrigin);
	if (!reviewed?.creation) {
		assert(operation === initialRegistryOperation(value, uid, reviewId, executorSha, previousVersion), invalidOrigin);
	} else {
		// Post-install checks the same binding after the network result expired.
		const evidence = JSON.parse(base64(value.files[initialEvidenceFile]).toString("utf8")).namespace.initialNetwork;
		assert(uuid.test(uid) && uuid.test(previousVersion) && previousVersion !== value.version && value.namespaceUid &&
			reviewed.executorSha !== executorSha && reviewed.reviewId !== reviewId &&
			evidence.executorSha === (reviewed.measurement?.executorSha ?? reviewed.executorSha) && evidence.applicationSha === p3Application &&
			evidence.inputsSha256 === initialInputsSha256(value), invalidOrigin);
	}
	return origin;
}

// The material supplier and publisher take independent snapshots of the
// sealed source. Only the latter has a deployment run and attempt.
export function initialRegistryPublication(source: SourceIdentity, configuration: string, encoded: string, run: string, attempt: string) {
	return packageSha256(Buffer.from(JSON.stringify(["p3-publish", source.uid, source.resourceVersion, configuration, encoded, run, attempt])));
}

/** The original installer reuses the same named input as the p3 publisher. */
export function verifyPreviewConfigurationSource(kube: Kube, binding: PreviewConfigurationBindingV1, historicalRevoke = false,
	verified?: (source: Secret) => void) {
	const secret = sourceSecret(kube);
	assert(secret);
	const current = currentConfiguration(secret);
	assert(binding.installationId === current.binding.installationId);
	if (!historicalRevoke) {
		assert.deepEqual(binding, current.binding);
		verified?.(secret);
	}
	return secret.metadata!.uid;
}

function measurementCheck(file?: string) {
	const { configureMeasurement }: typeof import("./preview-reviewed-measurement.ts") =
		createRequire(import.meta.url)("./preview-reviewed-measurement.ts");
	return configureMeasurement(file);
}

export function provisionPreviewConfigurationPackage(
	packageInput: PreviewConfigurationPackageV1 | Uint8Array,
	kube: Kube,
	expected?: { version?: string; resourceVersion?: string },
) {
	return replaceConfiguration(packageInput, kube, expected);
}

function replaceConfiguration(packageInput: PreviewConfigurationPackageV1 | Uint8Array, kube: Kube,
	expected?: { version?: string; resourceVersion?: string }, reviewed?: ReturnType<typeof measurementCheck>) {
	const bytes = packageInput instanceof Uint8Array ? Buffer.from(packageInput) : encodePreviewConfigurationPackage(packageInput);
	const value = parsePreviewConfigurationPackage(bytes.toString("base64"));
	assert(value.slot === "p3" && value.namespace === previewNamespace("p3"));
	const choice = value.files["environments/p3/operator/paseo-stdio-candidate.json"];
	if (choice && JSON.parse(base64(choice).toString("utf8")).scope?.source === p3Application)
		requireP3RecoveryCoverage();
	const before = sourceSecret(kube);
	if (!before) throw new Error("PREVIEW_CONFIGURATION_SOURCE_MISSING");
	assert(!Object.hasOwn(before.data!,firstNetworkKey),protectedSource);
	if (expected?.version) assert(uuid.test(expected.version));
	assert(before.metadata?.uid && expected?.resourceVersion && expected.resourceVersion === before.metadata.resourceVersion);
	assert(Object.hasOwn(before.data!, previewConfigurationPackageKey) === Object.hasOwn(before.data!, previewConfigurationBindingKey),
		"PREVIEW_ORDINARY_SOURCE_INVALID");
	const old = before.data?.[previewConfigurationPackageKey] !== undefined ? currentConfiguration(before) : undefined;
	// The migration source has all three repository fields. Losing both
	// package fields on an installed source does not turn it back into one.
	if (!old) assert(["helm-repository", "helm-deploy-key", "known-hosts"].every(key =>
		typeof before.data![key] === "string" && before.data![key]), "PREVIEW_ORDINARY_SOURCE_INVALID");
	const previousEncoded = old?.package.files[previewOrdinaryDiffPath];
	const ordinaryEncoded = value.files[previewOrdinaryDiffPath];
	const originalReclaim = before.metadata.annotations?.[previewOrdinaryReclaimAnnotation];
	// A replacement cannot opt out of continuity by stripping the descriptor.
	assert(!previousEncoded || ordinaryEncoded, "PREVIEW_ORDINARY_CONTINUATION_INVALID");
	let beforeReplace: (() => void) | undefined;
	let measured: ReturnType<ReturnType<typeof measurementCheck>> | undefined;
	if (ordinaryEncoded) {
		assert(old, "PREVIEW_ORDINARY_STAGE_UNAVAILABLE");
		const ordinary = parsePreviewOrdinaryDiff(JSON.parse(base64(ordinaryEncoded).toString("utf8")));
		const { stage, run, previousRun, binding, checkCurrent } = deployInputBinding(kube, before, old);
		ordinaryDiffStage(stage);
		const prior = ordinary.previousApply;
		assert(prior.attempt === 1, "PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID");
		if (previousEncoded) {
			assert(stage !== "install", "PREVIEW_ORDINARY_STAGE_INVALID");
			assert(stage !== "ordinary" || choice, "PREVIEW_ORDINARY_CONTINUATION_INVALID");
			assert(stage === "ordinary" ? previousRun === prior.run : previousRun > prior.run, "PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID");
			assert(binding.ordinaryDiffDigest === ordinary.diffDigest && isDeepStrictEqual(binding.ordinarySource, prior.source) &&
				prior.source.uid === before.metadata.uid && prior.source.resourceVersion !== before.metadata.resourceVersion, "PREVIEW_ORDINARY_SOURCE_INVALID");
			verifyPreviewOrdinaryDiffContinuation({ descriptor: ordinary, previousDescriptor: JSON.parse(base64(previousEncoded).toString("utf8")), before: old.package, after: value });
		} else {
			// The install binding's run is the Apply predecessor. Its previousRun
			// identifies namespace preparation and cannot substitute for that run.
			assert(stage === "install" && prior.run === run && !Object.hasOwn(binding, "ordinarySource") && !Object.hasOwn(binding, "ordinaryDiffDigest"),
				"PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID");
			assert(!Object.hasOwn(binding, "ordinaryReclaim") && !Object.hasOwn(before.metadata.annotations ?? {}, previewOrdinaryReclaimAnnotation),
				"PREVIEW_ORDINARY_CONTINUATION_INVALID");
			assertP3InstallInputs(old.package);
			assert(isDeepStrictEqual(prior.source, binding.sourceIdentity), "PREVIEW_ORDINARY_SOURCE_INVALID");
			verifyPreviewOrdinaryDiffGate({ phase: "source", descriptor: ordinary, before: old.package, after: value });
		}
		assert(binding.previousVersion !== value.version, "PREVIEW_ORDINARY_STAGE_UNAVAILABLE");
		// Check the actual package transition, including the absence of a
		// candidate on ordinary and the expired matching one on withdrawal.
		const previous = { value: old.package, stage };
		const next = p3PackageStage(value, previous);
		// The ordinary delivery precedes reclaim. Once a choice has been
		// delivered, keep that receipt byte for byte, including on abort.
		if (previousEncoded && stage !== "ordinary") {
			const invalid = "PREVIEW_ORDINARY_CONTINUATION_INVALID";
			assert(typeof originalReclaim === "string" && binding.ordinaryReclaim === originalReclaim, invalid);
			let reclaim;
			try { reclaim = JSON.parse(originalReclaim); } catch { throw new Error(invalid); }
			assert(reclaim?.schemaVersion === 1 && reclaim.complete === true && reclaim.uid === prior.source.uid &&
				isDeepStrictEqual(reclaim.creator, prior.creator) && typeof reclaim.resourceVersion === "string" &&
				/^[1-9]\d{0,30}$/u.test(reclaim.resourceVersion) && reclaim.resourceVersion !== prior.source.resourceVersion &&
				reclaim.resourceVersion !== before.metadata.resourceVersion &&
				(reclaim.mode === "normal" || (reclaim.mode === "abort" && next.startsWith("withdraw-"))), invalid);
		}
		beforeReplace = () => {
			checkCurrent();
			if (previousEncoded) assert(p3PackageStage(value, previous) === next, "PREVIEW_ORDINARY_STAGE_UNAVAILABLE");
			const now = Date.now();
			assert(now >= ordinary.startsAt && now < ordinary.expiresAt, previewOrdinaryDiffError);
		};
	}
	assert(before.metadata.annotations?.[previewConfigurationMarker] === value.installationId);
	if (old) {
		const retained = before.data?.[initialRegistryKey];
		if (!old.binding.namespaceUid && (retained !== undefined || value.namespaceUid && value.files[initialEvidenceFile])) {
			assert(retained, invalidOrigin);
			if (reviewed || hasReviewedMeasurement()) {
				assert(!ordinaryEncoded && expected?.version === old.binding.version && value.version !== old.binding.version, invalidOrigin);
				measured = (reviewed ?? measurementCheck())(value, before, old.binding);
				beforeReplace = measured.check;
			}
			const origin = initialRegistryOrigin(value, before.metadata.uid, retained, measured?.scope);
			assert(origin.previousVersion === old.binding.version, invalidOrigin);
			if (!measured) verifyInitialEvidence(value, p3Application, origin.executorSha);
		}
		assert(!reviewed || measured, invalidOrigin);
		if (old.binding.version === value.version) {
			assert(old.binding.packageSha256 === packageSha256(bytes));
			return old.binding;
		}
		assert(expected?.version === old.binding.version);
		// No descriptor is needed on the direct sequence. A package already
		// bound to the business namespace cannot fall back to preparation:
		// require its exact deployment archive even on the first transition.
		if (old.binding.namespaceUid && !ordinaryEncoded) {
			const { stage, binding, checkCurrent } = deployInputBinding(kube, before, old);
			assert(binding.previousVersion !== value.version && old.binding.sourceSha === value.sourceSha,
				"PREVIEW_ORDINARY_STAGE_UNAVAILABLE");
			assert(!["ordinarySource", "ordinaryDiffDigest", "ordinaryReclaim"].some(key => Object.hasOwn(binding, key)) &&
				!Object.hasOwn(before.metadata.annotations, previewOrdinaryReclaimAnnotation), "PREVIEW_ORDINARY_CONTINUATION_INVALID");
			if (stage === "install") assertP3InstallInputs(old.package);
			const previous = { value: old.package, stage };
			const next = p3PackageStage(value, previous);
			beforeReplace = () => {
				checkCurrent();
				assert(p3PackageStage(value, previous) === next, "PREVIEW_ORDINARY_STAGE_UNAVAILABLE");
			};
		}
	} else assert(!expected?.version && !reviewed);
	const data = {
		...Object.fromEntries(Object.entries(before?.data ?? {}).filter(([key]) => !["helm-repository", "helm-deploy-key", "known-hosts"].includes(key))),
		[previewConfigurationPackageKey]: bytes.toString("base64"),
		[previewConfigurationBindingKey]: Buffer.from(JSON.stringify(previewConfigurationPackageBinding(value, bytes))).toString("base64"),
	};
	const object = { apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: {
		name: previewConfigurationSourceName, namespace: previewConfigurationControlNamespace,
		...before.metadata,
	}, data };
	const replacement = JSON.stringify(object);
	beforeReplace?.();
	// A lost response and a normal return both require the same complete
	// readback. Never repeat the write, including on an unavailable read.
	let acknowledged = false;
	try {
		const reply = kube(["replace", "-f", "-", "-o", "name"], replacement);
		acknowledged = reply.trim() === "secret/" + previewConfigurationSourceName;
	} catch {
		// Reconcile only the original conditional write below.
	}
	const after = sourceSecret(kube);
	assert(after && after.metadata!.uid === before.metadata.uid && after.metadata!.resourceVersion &&
		after.metadata!.resourceVersion !== before.metadata.resourceVersion &&
		after.metadata!.annotations?.[previewConfigurationMarker] === value.installationId &&
		isDeepStrictEqual(after.data, data));
	// A matching GET can observe another identical publisher. The original
	// preparation keeps its existing reconciliation contract.
	if (beforeReplace && (!acknowledged || after.metadata?.annotations?.[previewOrdinaryReclaimAnnotation] !== originalReclaim))
		throw new Error("PREVIEW_ORDINARY_WRITE_UNCONFIRMED");
	const saved = currentConfiguration(after).binding;
	measured?.confirm({ uid: before.metadata.uid, resourceVersion: after.metadata!.resourceVersion! });
	return saved;
}

// Keep the deployed CLI as the only file-to-source path. Nothing in argv,
// the candidate, or its location selects a post-install stage or a grant.
export async function provisionPreviewConfigurationFile() {
	const [operation, slot, packageFile, version, resourceVersion] = process.argv.slice(2);
	assert(operation === "provision" && slot === "p3" && packageFile && isAbsolute(packageFile) && !process.env.GITHUB_ACTIONS && process.env.AGENT_INFRA_KUBECONFIG);
	const kube: Kube = (args, input) => execFileSync("kubectl", ["--kubeconfig", process.env.AGENT_INFRA_KUBECONFIG!, "--request-timeout=20s", ...args], { input, encoding: "utf8", timeout: 30_000,
		...(args[0] === "get" && args[1] === "secret" && [previewConfigurationSourceName,"p3-deploy-input","p3-deploy-material-source"].includes(args[2]!) &&
			args.includes(previewConfigurationControlNamespace) && { maxBuffer: fullResponseLimit }), stdio: ["pipe", "pipe", "pipe"] }).trim();
	const { openPostInstallSource } = await import("./preview-p3-post-install.ts");
	const reviewed = await openPostInstallSource(kube);
	if (!reviewed) {
		const measurement = hasReviewedMeasurement() ? measurementCheck(packageFile) : undefined;
		protectedPackagePath(packageFile);
		const value = readPreviewConfigurationPackageFile(packageFile);
		return replaceConfiguration(value, kube, version || resourceVersion
			? { ...(version ? { version } : {}), ...(resourceVersion ? { resourceVersion } : {}) }
			: undefined, measurement);
	}
	const invalid = "PREVIEW_ORDINARY_SOURCE_INVALID";
	const uncertain = "PREVIEW_ORDINARY_WRITE_UNCONFIRMED";
	assert(version && uuid.test(version) && resourceVersion, invalid);
	const before = sourceSecret(kube);
	assert(before?.metadata?.uid && before.metadata.resourceVersion && before.data &&
		!Object.hasOwn(before.metadata.annotations ?? {}, previewOrdinaryReclaimAnnotation), invalid);
	const source = { uid: before.metadata.uid, resourceVersion: before.metadata.resourceVersion };
	const readback = (secret: Secret) => {
		try {
			return currentConfiguration(secret, reviewed).binding;
		} catch { throw new Error(invalid); }
	};
	if (reviewed.observed(source, before.data, { version, resourceVersion })) return readback(before);
	assert(source.resourceVersion === resourceVersion, invalid);
	const old = currentConfiguration(before);
	const published = deployInputBinding(kube, before, old, reviewed.installReview);
	const retained = before.data[initialRegistryKey];
	assert(old.binding.version === version && old.binding.namespaceUid && retained && published.stage === "install" &&
		published.previousRun === 51381248649 && !["ordinarySource", "ordinaryDiffDigest", "ordinaryReclaim"]
			.some(key => Object.hasOwn(published.binding, key)), invalid);
	const verify = await reviewed.installed(old, published, source, retained);
	// Reading the complete handover does not authorize retaining, removing
	// or rewriting the protected attachment in a subsequent operation.
	assert(!Object.hasOwn(before.data,firstNetworkKey),protectedSource);
	// The original authorization and prior live observations precede even
	// decoding the proposed descriptor. Public codecs keep the old cutoff.
	protectedPackagePath(packageFile);
	const fd = openSync(packageFile, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	let input: Buffer;
	try {
		const info = fstatSync(fd);
		assert(info.isFile() && info.uid === process.getuid?.() && info.nlink === 1 &&
			!(info.mode & 0o077) && info.size <= maxPackageBytes, invalid);
		input = readFileSync(fd);
		assert(input.length === info.size, invalid);
	} finally { closeSync(fd); }
	const bytes = input[0] === 0x1f && input[1] === 0x8b ? input : compressPackage(JSON.parse(input.toString("utf8")));
	assert(bytes.length <= maxPackageBytes && packageSha256(bytes) === reviewed.packageSha256, invalid);
	const value = parsePackage(bytes.toString("base64"), reviewed.descriptorSha256);
	assert(value.version !== published.binding.previousVersion && value.sourceSha === old.binding.sourceSha, invalid);
	const binding = previewConfigurationPackageBinding(value, bytes);
	const data = { ...before.data, [previewConfigurationPackageKey]: bytes.toString("base64"),
		[previewConfigurationBindingKey]: Buffer.from(JSON.stringify(binding)).toString("base64") };
	const replacement = JSON.stringify({ apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: before.metadata, data });
	const pending = await verify(value, data);
	let acknowledged = false;
	pending.beforeSend();
	try {
		acknowledged = kube(["replace", "-f", "-", "-o", "name"], replacement).trim() === "secret/" + previewConfigurationSourceName;
	} catch { /* One readback below. The original response stays unknown. */ }
	let confirmed: Secret;
	try {
		const after = sourceSecret(kube);
		assert(acknowledged && after?.metadata?.uid === source.uid && after.metadata.resourceVersion &&
			after.metadata.resourceVersion !== source.resourceVersion && after.metadata.annotations?.[previewConfigurationMarker] === value.installationId &&
			!Object.hasOwn(after.metadata.annotations, previewOrdinaryReclaimAnnotation) && isDeepStrictEqual(after.data, data));
		pending.received({ uid: source.uid, resourceVersion: after.metadata.resourceVersion });
		confirmed = after;
	} catch { throw new Error(uncertain); }
	// A local decoding error cannot undo an already recorded response.
	return readback(confirmed);
}

if (import.meta.main || (process.argv[1] && import.meta.url === new URL(process.argv[1], "file:").href)) {
	void provisionPreviewConfigurationFile().then(() => {
		console.log("PREVIEW_CONFIGURATION_PACKAGE_PROVISIONED");
	}, () => {
		console.error("PREVIEW_CONFIGURATION_PACKAGE_UNAVAILABLE");
		process.exitCode = 1;
	});
}
