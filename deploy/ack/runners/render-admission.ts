import { readFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";
import {
	type GuardProfile,
	installationObjects,
	isPreviewInputStorageClass,
	type KubeObject,
	writer,
} from "../preview-input-guards.ts";
import { isPreviewSlot, previewNamespace } from "../preview-slot.ts";

const staticGroups = [
	"log-admission",
	"production-history-admission",
	"production-publication-service-admission",
];
const deployGroup = "preview-deploy-admission";
const resourceGroup = "preview-resource-admission";
const ingressClass = "new-magic-nginx";

const invalid = "RUNNER_ADMISSION_INPUT_INVALID";
const failed = "RUNNER_ADMISSION_RENDER_FAILED";
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const projectSegment = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const baseKeys = ["slot", "host", "imagePrefix", "storageClass", "issuer"];
const installedKeys = [...baseKeys, "installationId", "clusterUid", "namespaceUid", "pullSecret"];

function isDnsName(value: unknown): value is string {
	return typeof value === "string" && value.length <= 253 &&
		value.split(".").every(part => label.test(part));
}

function isRegistryPrefix(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 255) return false;
	const [authority, ...path] = value.split("/");
	const [host, port, extra] = authority.split(":");
	return isDnsName(host) && extra === undefined &&
		(port === undefined || (/^[1-9][0-9]{0,4}$/u.test(port) && Number(port) <= 65535)) &&
		path.length > 0 && path.every(segment => projectSegment.test(segment));
}

function isUid(value: unknown): value is string {
	return typeof value === "string" && value.length === 36 && uuid.test(value);
}

function previewProfile(input: unknown) {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error(invalid);
	const {
		slot, host, imagePrefix, storageClass, issuer,
		installationId, clusterUid, namespaceUid, pullSecret,
	} = input as Record<string, unknown>;
	if (
		!isPreviewSlot(slot) ||
		Object.keys(input).some(key => !(slot === "p1" ? baseKeys : installedKeys).includes(key)) ||
		!isDnsName(host) || !host.startsWith(slot + ".") ||
		!isRegistryPrefix(imagePrefix) ||
		!isDnsName(storageClass) || !isPreviewInputStorageClass(storageClass) ||
		!isDnsName(issuer)
	) throw new Error(invalid);
	if (slot === "p1") return { slot, host, imagePrefix, storageClass, issuer } as const;
	if (
		!isUid(installationId) || !isUid(clusterUid) ||
		(namespaceUid !== undefined && !isUid(namespaceUid)) ||
		!isDnsName(pullSecret) || !pullSecret.startsWith(slot + "-")
	) throw new Error(invalid);
	const profile: GuardProfile = {
		slot, host, imagePrefix, storageClass, issuer, ingressClass,
		installationId, clusterUid, namespaceUid, pullSecret,
		releasePrefix: `${imagePrefix}/preview/${slot}`,
	};
	return profile;
}

function readTemplate(group: string, substitutions: Record<string, string> = {}): KubeObject[] {
	const path = new URL(`./admission/${group}.yaml`, import.meta.url);
	const yaml = readFileSync(path, "utf8").replace(/@@([A-Z_]+)@@/gu, (_, key: string) => {
		if (!Object.hasOwn(substitutions, key)) throw new Error(failed);
		return substitutions[key];
	});
	const docs = parseAllDocuments(yaml);
	if (docs.some(doc => doc.errors.length)) throw new Error(failed);
	return docs.map(doc => doc.toJS() as KubeObject);
}

/** Render one existing policy group without reading from Kubernetes or granting RBAC. */
export function renderRunnerAdmission(group: string, input?: unknown): KubeObject[] {
	if (staticGroups.includes(group) && input === undefined) return readTemplate(group);
	if (group !== deployGroup && group !== resourceGroup) throw new Error(invalid);
	const profile = previewProfile(input);
	const namespace = previewNamespace(profile.slot);
	if (profile.slot === "p1") {
		return readTemplate(group, {
			WRITER: writer,
			NAMESPACE: namespace,
			HOST: profile.host,
			IMAGE_PREFIX: profile.imagePrefix,
			STORAGE_CLASS: profile.storageClass,
			ISSUER: profile.issuer,
		});
	}

	// The legacy p1 writer match is cluster-wide. Other preview slot policies use
	// the protected installer's object matching for their own slot.
	const suffixes = group === deployGroup ? ["creator", "deploy-scope"] : ["resource-scope"];
	const names = new Set(suffixes.map(suffix => `${namespace}-${suffix}`));
	return installationObjects(profile, {}).filter(object =>
		names.has(object.metadata.name) &&
		(object.kind === "ValidatingAdmissionPolicy" || object.kind === "ValidatingAdmissionPolicyBinding"),
	);
}

if (import.meta.main) {
	try {
		const [group] = process.argv.slice(2);
		if (!group || process.argv.length !== 3) throw new Error(invalid);
		const input = group === deployGroup || group === resourceGroup
			? JSON.parse(readFileSync(0, "utf8")) as unknown
			: undefined;
		const items = renderRunnerAdmission(group, input);
		process.stdout.write(JSON.stringify({ apiVersion: "v1", kind: "List", items }, null, 2) + "\n");
	} catch (error) {
		const isInput = error instanceof SyntaxError || (error instanceof Error && error.message === invalid);
		console.error(isInput ? invalid : failed);
		process.exitCode = 1;
	}
}
