import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { parse } from "yaml";
import { prefixPattern } from "../release/image-mirror.ts";
import { productionDeployServiceAccount } from "./production-receiver-permissions.ts";

export const pilotActive = "pilot-active-v1";
export const pilotPrefix = "pilot-v1-";
export const pilotOidcUser = "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
export const pilotMaxBytes = 8 * 1024 * 1024;
export const pilotMaxExpandedBytes = 4 * 1024 * 1024;
export const pilotDigest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const pilotSha256 = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const version = /^v\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const prod = ".secrets/prod/";
const required = new Set([
	".helmignore", "Chart.yaml", "values.yaml", "values.schema.json", "values-prod.yaml", "values-generic-chart-prod.yaml",
	"scripts/render-values.mjs", "scripts/template-preflight.mjs",
	"environments/prod/lane.json", "environments/prod/template-preflight.json",
	prod + "material/installation.json", prod + "secrets.json",
	prod + "config/api/configuration.mjs", prod + "config/worker/configuration.mjs",
]);

export function pilotKey(tag: string) {
	assert(typeof tag === "string" && tag.length <= 115 && version.test(tag));
	return pilotPrefix + pilotDigest(tag);
}

export function pilotBytes(encoded: string) {
	assert(typeof encoded === "string" && encoded && encoded.length <= Math.ceil(pilotMaxBytes / 3) * 4);
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.toString("base64") === encoded);
	return bytes;
}

export type PilotBinding = {
	schema: 1;
	tag: string;
	sourceSha: string;
	helmCommit: string;
	helmMain: string;
	repositorySha256: string;
	clusterUid: string;
	namespaceUid: string;
	installationId: string;
	secretUid: string;
	objectName: string;
	reader: string;
	previous: string | null;
	operation: string;
	workflowSha: string;
	runId: string;
	attempt: string;
	processId: string;
};

export function checkPilotBinding(value: PilotBinding) {
	const { schema, tag, sourceSha, helmCommit, helmMain, repositorySha256, clusterUid, namespaceUid,
		installationId, secretUid, objectName, reader, previous, operation, workflowSha, runId, attempt, processId } = value;
	pilotKey(tag);
	assert(schema === 1 && [sourceSha, helmCommit, helmMain, workflowSha].every(item => typeof item === "string" && commit.test(item)) &&
		typeof repositorySha256 === "string" && pilotSha256.test(repositorySha256) &&
		[clusterUid, namespaceUid, installationId, secretUid].every(item => typeof item === "string" && identifier.test(item)) &&
		typeof objectName === "string" && /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/u.test(objectName) &&
		objectName !== "production-deployer" &&
		(reader === productionDeployServiceAccount || reader === pilotOidcUser) &&
		(previous === null || (typeof previous === "string" && pilotSha256.test(previous))) &&
		[runId, attempt].every(id => typeof id === "string" && /^[1-9]\d{0,19}$/u.test(id)) &&
		typeof processId === "string" && pilotSha256.test(processId) &&
		typeof operation === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(operation));
	const binding = { schema, tag, sourceSha, helmCommit, helmMain, repositorySha256, clusterUid, namespaceUid,
		installationId, secretUid, objectName, reader, previous, operation, workflowSha, runId, attempt, processId };
	assert(isDeepStrictEqual(value, binding));
	return binding;
}

// Supplied by an independently verified production authority, never by the
// object, installation plan, dispatch parameters or a caller-controlled env var.
// No such protected source has been established for the live CLI.
export type PilotDispatch = Pick<PilotBinding, "workflowSha" | "runId" | "attempt" | "processId"> & {
	program: string;
};

export type PilotDelivery = {
	approval: PilotApproval;
	// The external boundary must attest the actual consumer, independently of the package.
	dispatch: PilotDispatch;
	readVersion(name: string, key: string, operation: string): {
		name: string; uid: string; active: string; payload: string; operation: string; key: string; occupiedBytes: number;
	};
};

export type PilotApproval = {
	purpose: "deploy-pilot";
	binding: PilotBinding;
	installer: string;
	fullReaders: string[];
	writers: string[];
	capacityBytes: number;
	planSha256: string;
	expectedSha256?: string;
};

export function requirePilotApproval(proof: PilotApproval | undefined, preparing = false) {
	try {
		assert(proof && proof.purpose === "deploy-pilot");
		const { installer, fullReaders, writers, capacityBytes, planSha256, expectedSha256 } = proof;
		const binding = checkPilotBinding(proof.binding);
		assert(typeof installer === "string" && installer && !/\s/u.test(installer) && installer !== binding.reader &&
			installer !== "system:anonymous" && installer !== productionDeployServiceAccount && installer !== pilotOidcUser &&
			Array.isArray(fullReaders) && fullReaders.length === 2 && fullReaders.includes(installer) && fullReaders.includes(binding.reader) &&
			isDeepStrictEqual(writers, [installer]) && Number.isSafeInteger(capacityBytes) && capacityBytes > 0 &&
			typeof planSha256 === "string" && pilotSha256.test(planSha256) &&
			(preparing || (typeof expectedSha256 === "string" && pilotSha256.test(expectedSha256))));
		return { binding, installer, capacityBytes, planSha256, expectedSha256 };
	} catch {
		throw new Error("RUNNER_INSTALL_PILOT_AUTHORIZATION_REQUIRED");
	}
}

function allowed(path: string) {
	if (typeof path !== "string" || path.length > 240 ||
		!path.split("/").every(part => /^(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*|\.helmignore|\.secrets)$/u.test(part))) return false;
	if (required.has(path)) return true;
	if (path.split("/").some(part => part.startsWith(".") && part !== ".secrets")) return false;
	if (/^(?:templates|scripts|files)\/[^.]/u.test(path)) return !path.includes("/.secrets");
	if (/^environments\/prod\/(?:directory-source\/[\w.-]+|postgres-initialization\.json)$/u.test(path)) return true;
	return /^\.secrets\/prod\/(?:material|config\/(?:api|worker|operations))\/[\w-][\w.-]*$/u.test(path) &&
		!/(?:\/template-validation-|\/execution-capacity-profiles\.json$|\/template-publication\.mjs$)/u.test(path);
}

// This is a ceiling on the protected, per-version list, never a directory expansion.
export function checkPilotPaths(files: string[], aliasTargets: string[] = []) {
	assert(Array.isArray(files) && Array.isArray(aliasTargets) && files.length + aliasTargets.length <= 1024);
	const seen = new Set<string>();
	for (const path of [...files, ...aliasTargets]) {
		assert(allowed(path) && !seen.has(path.toLowerCase()));
		seen.add(path.toLowerCase());
	}
	for (const path of seen) {
		const parts = path.split("/");
		while (parts.length > 1) {
			parts.pop();
			assert(!seen.has(parts.join("/")));
		}
	}
	assert([...required].every(path => files.includes(path)) && files.some(path => path.startsWith("templates/")) &&
		aliasTargets.every(path => path.startsWith(prod)));
}

export function pilotConfiguration(text: (file: string) => string) {
	const lane = JSON.parse(text("environments/prod/lane.json"));
	const values = parse(text("values-prod.yaml"));
	const material = JSON.parse(text(prod + "material/installation.json"));
	const { installationId, namespaceUid } = material;
	const prefix: string = lane.images.pullPrefix;
	const host = values.ingress.host;
	assert(lane.environment === "prod" && lane.namespace === "agent-infra" && lane.release === "agent-infra" &&
		(lane.helmHistoryNamespace ?? "agent-infra") === "agent-infra" &&
		material.environment === "prod" && material.namespace === "agent-infra" && installationId && namespaceUid &&
		values.postgres.enabled === true && prefixPattern.test(prefix) && !prefix.startsWith("ghcr.io/") &&
		lane.images.pullSecret, "PILOT_INPUTS_INVALID");
	assert(values.ingress.enabled && host && values.publicOrigin === "https://" + host &&
		lane.productionHosts.includes(host) && values.certificates.some((cert: { secretName: string; dnsNames: string[] }) =>
			cert.secretName === values.ingress.tlsSecret && cert.dnsNames.includes(host)), "PILOT_HOST_INVALID");
	const { codex } = JSON.parse(text("environments/prod/template-preflight.json")).templates;
	assert(codex?.modelId && codex.configurationRevision, "PILOT_CODEX_ONLY");
	return { clusterUid: lane.cluster.kubeSystemUid, installationId, namespaceUid, prefix, codex };
}

type Files = Record<string, string>;
function validateFiles(binding: PilotBinding, files: Files) {
	assert(files && typeof files === "object" && !Array.isArray(files));
	checkPilotPaths(Object.keys(files));
	let total = 0;
	for (const encoded of Object.values(files)) {
		total += pilotBytes(encoded).length;
		assert(total <= pilotMaxExpandedBytes);
	}
	const text = (path: string) => utf8.decode(pilotBytes(files[path]!));
	const config = pilotConfiguration(text);
	assert(config.clusterUid === binding.clusterUid && config.installationId === binding.installationId &&
		config.namespaceUid === binding.namespaceUid);
	const { items } = JSON.parse(text(prod + "secrets.json"));
	assert(items && typeof items === "object" && !Array.isArray(items));
	const referenced = new Set<string>();
	for (const { keys } of Object.values(items) as { keys: Record<string, string> }[]) {
		assert(keys && typeof keys === "object" && !Array.isArray(keys));
		for (const file of Object.values(keys)) {
			assert(typeof file === "string" && /^material\/[\w-][\w.-]*$/u.test(file) && Object.hasOwn(files, prod + file));
			referenced.add(prod + file);
		}
	}
	for (const file of Object.keys(files)) {
		if (file.startsWith(prod + "material/")) assert(required.has(file) || referenced.has(file));
	}
}

export function packPilotInput(binding: PilotBinding, files: Files) {
	validateFiles(checkPilotBinding(binding), files);
	const bytes = Buffer.from(JSON.stringify({ binding, files }));
	assert(bytes.length <= pilotMaxBytes);
	return gzipSync(bytes);
}

// The digest is supplied independently of both the version field and active pointer.
export function readPilotInput(encoded: string, expected: string) {
	const bytes = pilotBytes(encoded);
	assert(bytes.length <= pilotMaxBytes && pilotSha256.test(expected) && pilotDigest(bytes) === expected);
	const text = utf8.decode(gunzipSync(bytes, { maxOutputLength: pilotMaxBytes }));
	const { binding, files }: { binding: PilotBinding; files: Files } = JSON.parse(text);
	assert(text === JSON.stringify({ binding, files }));
	validateFiles(checkPilotBinding(binding), files);
	return { binding, files };
}
