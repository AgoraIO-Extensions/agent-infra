import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import {
	sessionSandboxResourceCostsV1,
	validateWorkloadControlResourcesV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput } from "./preview-render-values.ts";
import { previewSlot } from "./preview-slot.ts";

const label = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u;
const labelValue = /^[A-Za-z0-9](?:[-a-zA-Z0-9_.]{0,61}[A-Za-z0-9])?$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const supplied = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const keys = (value: any, shape: string) => value && typeof value === "object" && Object.keys(value).sort().join(",") === shape;
const ip = (value: any) => keys(value, "ip") && typeof value.ip === "string" && isIP(value.ip) !== 0;

function httpsUrl(value: string) {
	const endpoint = new URL(value);
	assert(endpoint.protocol === "https:" && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash);
	return endpoint;
}

function dnsSelector(value: any): boolean {
	if (ip(value)) return true;
	if (!keys(value, "namespace,podLabels") || !supplied(value.namespace) || !label.test(value.namespace) ||
		!value.podLabels || typeof value.podLabels !== "object" || Array.isArray(value.podLabels)) return false;
	const entries = Object.entries(value.podLabels);
	return entries.length > 0 && entries.length <= 16 && entries.every(([key, val]) => {
		const parts = key.split("/");
		return parts.length <= 2 && labelValue.test(parts.at(-1)!) &&
			(parts.length === 1 || parts[0]!.length <= 253 && parts[0]!.split(".").every(part => label.test(part))) &&
			typeof val === "string" && (val === "" || labelValue.test(val));
	});
}

export function validatePreviewCapacity(capacity: any, settings: any) {
	try {
		assert(supplied(settings?.approvedRelayOrigin));
		const relay = httpsUrl(settings.approvedRelayOrigin);
		assert(relay.origin === settings.approvedRelayOrigin);
		const port = Number(relay.port || 443);
		assert(capacity?.schemaVersion === 1 && supplied(capacity.resourceProfileRef) && supplied(capacity.storageSize) &&
			supplied(capacity.storageClassName) && capacity.storageClassName.length <= 253 &&
			capacity.storageClassName.split(".").every((part: string) => label.test(part)));
		assert(Array.isArray(capacity.modelEgress) && capacity.modelEgress.length > 0 && capacity.modelEgress.length <= 16 &&
			capacity.modelEgress.every((entry: any) => keys(entry, "destination,port") && entry.port === port && ip(entry.destination)) &&
			Array.isArray(capacity.dnsEgress) && capacity.dnsEgress.length > 0 && capacity.dnsEgress.length <= 8 &&
			capacity.dnsEgress.every(dnsSelector));
		const executor = capacity.codexSessionExecutor;
		for (const resources of [capacity.resources, ...(executor ? [executor.resources] : [])]) {
			for (const level of ["requests", "limits"])
				assert(supplied(resources?.[level]?.cpu) && supplied(resources[level].memory));
		}
		if (executor) assert(executor.placement?.architecture === "amd64" && !executor.placement.runtimeClassName);
		validateWorkloadControlResourcesV1(capacity.resources);
		sessionSandboxResourceCostsV1(capacity);
		assert(capacity.resources.limits.cpu === "1" && capacity.resources.limits.memory === "2Gi");
	} catch { throw new Error("PREVIEW_SLOT_CAPACITY_INVALID"); }
}

export async function verifyPreviewSlotMaterial(slot: PreviewInstallationSlot) {
	const selected = previewSlot(slot.id);
	const root = realpathSync(slot.laneRoot);
	const secrets = join(root, ".secrets", selected);
	const environment = join(root, "environments", selected);
	const read = async (name: string) => (await readPreviewInput(secrets, name)).toString("utf8");
	const input = async (name: string) => JSON.parse(await read(name));
	try {
		await readPreviewInput(environment, "lane.json");
		const lane = loadPreviewLane(slot);
		const installation = await input("material/installation.json");
		assert(installation.schemaVersion === 1 && installation.environment === selected && installation.namespace === lane.namespace &&
			typeof installation.installationId === "string" && uuid.test(installation.installationId) &&
			(installation.namespaceUid === undefined || typeof installation.namespaceUid === "string" && uuid.test(installation.namespaceUid)));
		const manifest = await input("secrets.json");
		assert(manifest.items && typeof manifest.items === "object" && !Array.isArray(manifest.items));
		for (const item of Object.values(manifest.items) as { keys: Record<string, string> }[]) {
			assert(item?.keys && typeof item.keys === "object" && !Array.isArray(item.keys));
			for (const file of Object.values(item.keys)) await readPreviewInput(secrets, file);
		}
		const settings = JSON.parse((await readPreviewInput(environment, "template-preflight.json")).toString("utf8"));
		validatePreviewCapacity(await input("config/worker/session-capacity.json"), settings);
		const api = await input("config/api/oidc.json");
		const worker = await input("config/worker/oidc.json");
		assert(supplied(api.issuer) && supplied(api.clientId) && supplied(api.corporationId) &&
			api.corporationId !== "ww0000000000000000" && api.directorySource === "enterprise-tools" &&
			worker.corporationId === api.corporationId && worker.directorySource === api.directorySource);
		httpsUrl(api.issuer);
		for (const name of ["encryption-public.json", "runtime-grant-public.pem", "object-storage-credentials.json",
			"file-signing.pem", "file-signing-public.pem", "skill-signer.pem", "skill-signer-public.pem"])
			assert(supplied(await read("material/" + name)));
		for (const role of ["api", "worker"]) {
			const app = await input("config/" + role + "/wecom-userid-app.json");
			assert(app.corpId === api.corporationId && supplied(app.corpSecret));
		}
		assert(/^[!-~]{32,4096}$/u.test((await read("material/relay-key")).trim()));
	} catch (error) {
		if (error instanceof Error && error.message === "PREVIEW_SLOT_CAPACITY_INVALID") throw error;
		throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
	}
}
