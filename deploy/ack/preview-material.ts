import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join, posix } from "node:path";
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

export async function verifyPreviewSlotMaterial(
	slot: PreviewInstallationSlot, messagingEnabled = false, stage?: import("./preview-deployment-inputs.ts").P3Input["stage"],
) {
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
		// The first registry challenge precedes the rendered Secret checks.
		// Compare the two selected inputs here without reopening either file.
		const initial = selected === "p3" && stage === "install";
		const app = initial ? lane.standardTemplateRegistry.credentialsSecretRef : undefined;
		let nodeBytes: Buffer | undefined;
		let appBytes: Buffer | undefined;
		for (const [name, item] of Object.entries<{ keys: Record<string, string> }>(manifest.items)) {
			assert(item?.keys && typeof item.keys === "object" && !Array.isArray(item.keys));
			for (const [key, file] of Object.entries(item.keys)) {
				const bytes = await readPreviewInput(secrets, file);
				if (!initial) continue;
				if (name === lane.images.pullSecret && key === ".dockerconfigjson") nodeBytes = bytes;
				if (name === app.name && key === app.key) appBytes = bytes;
			}
		}
		if (initial) assert(nodeBytes && appBytes && !nodeBytes.equals(appBytes));
		const settings = JSON.parse((await readPreviewInput(environment, "template-preflight.json")).toString("utf8"));
		validatePreviewCapacity(await input("config/worker/session-capacity.json"), settings);
		const api = await input("config/api/oidc.json");
		const worker = await input("config/worker/oidc.json");
		assert(supplied(api.issuer) && supplied(api.clientId) && supplied(api.corporationId) &&
			api.corporationId !== "ww0000000000000000" && api.directorySource === "enterprise-tools" &&
			worker.corporationId === api.corporationId && worker.directorySource === api.directorySource);
		httpsUrl(api.issuer);
		for (const name of ["encryption-public.json", "runtime-grant-public.pem"])
			assert(supplied(await read("material/" + name)));
		if (selected === "p1") {
			for (const name of ["file-signing.pem", "file-signing-public.pem", "skill-signer.pem", "skill-signer-public.pem"])
				assert(supplied(await read("material/" + name)));
		}
		for (const role of ["api", "worker"]) {
			const directory = "config/" + role;
			const credentials = directory + "/wecom-userid-app.json";
			// The deployed configuration factory can construct the userid converter even with messaging disabled.
			const modules = readdirSync(join(secrets, directory)).filter(name => name.endsWith(".mjs"));
			const factoryInputs = await Promise.all(modules.map(name => read(directory + "/" + name)));
			if (messagingEnabled || existsSync(join(secrets, credentials)) || factoryInputs.some(module => module.includes("wecom-userid-app.json"))) {
				const app = await input(credentials);
				assert(app.corpId === api.corporationId && supplied(app.corpSecret));
			}
		}
		assert(/^[!-~]{32,4096}$/u.test((await read("material/relay-key")).trim()));
	} catch (error) {
		if (error instanceof Error && error.message === "PREVIEW_SLOT_CAPACITY_INVALID") throw error;
		throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
	}
}

const materialProjection = `{{- $v := .Values -}}
{{- $browserFiles := list "browser-conformance-candidate.json" "browser-deployment-release.json" -}}
{{- $privateBrowserFiles := or (hasKey $v.configuration.api (index $browserFiles 0)) (hasKey $v.configuration.api (index $browserFiles 1)) (hasKey $v.configuration.worker (index $browserFiles 0)) (hasKey $v.configuration.worker (index $browserFiles 1)) -}}
{{- $singleAgentFiles := list "standard-template-target.json" "standard-template-release.json" -}}
{{- $privateSingleAgentFiles := or (hasKey $v.configuration.api (index $singleAgentFiles 0)) (hasKey $v.configuration.api (index $singleAgentFiles 1)) -}}
apiVersion: v1
kind: ConfigMap
metadata: {name: preview-material}
data:
  values: {{ dict "origin" $v.publicOrigin "ingress" $v.ingress "loginMode" $v.platformWeb.loginMode
    "chartSecrets" $v.chartSecrets.enabled "configuration" $v.configuration.enabled "secrets" $v.secrets "privateBrowserFiles" $privateBrowserFiles "privateSingleAgentFiles" $privateSingleAgentFiles
    "postgres" (pick $v.postgres "enabled" "adminSecret" "initializationSecret" "adminUser") "postgresImage" $v.images.postgres
    "skillHub" $v.skillHub.enabled "storage" (pick $v.skillHub.objectStorage "enabled" "secretName" "accessKeyKey" "secretKeyKey") "files" $v.files
    "oidc" $v.platformApi.oidcClientSecretRef "callback" $v.platformApi.connectionSystemAccess.oauthCallbackUrl
    "callbackAuth" $v.platformApi.connectionCallbackAuthSecretRef "systemAccess" $v.platformApi.connectionSystemAccess.enabled
    "manual" (pick $v.connectionManualInstallation "enabled" "hostCaSecretRef" "readbackTlsSecretRef" "hostTlsSecretRef" "workerCaSecretRef" "keyringSecretRef")
    "wecom" $v.wecom.enabled "directorySourceModule" $v.directory.sourceModule | toJson | b64enc | quote }}
`;

export type PreviewMaterialProjection = {
	messagingEnabled: boolean;
	ingressClassName: string;
	postgresImage?: string;
	postgresInitializationSecret?: string;
	skillHubEnabled: boolean;
};

export async function verifyPreviewMaterialProjection(
	slot: PreviewInstallationSlot, chart: string, work: string, helm: (args: string[]) => string,
): Promise<PreviewMaterialProjection> {
	const selected = previewSlot(slot.id);
	const root = realpathSync(slot.laneRoot);
	const { namespace, release, productionHosts } = loadPreviewLane(slot);
	const secrets = join(root, ".secrets", selected);
	const environment = join(root, "environments", selected);
	const invalid = "PREVIEW_SLOT_CONFIGURATION_NOT_READY";
	const directory = mkdtempSync(join(work, "preview-material-chart-"));
	try {
		const certificate = JSON.parse((await readPreviewInput(environment, "certificate.json")).toString("utf8"));
		await readPreviewInput(root, `values-${selected}.yaml`);
		await readPreviewInput(root, `values-generic-chart-${selected}.yaml`);
		const host = certificate.ingress?.host;
		const origin = "https://" + host;
		assert(typeof host === "string" && host && certificate.publicOrigin === origin &&
			Array.isArray(productionHosts) && !productionHosts.includes(host));
		for (const file of ["Chart.yaml", "values.yaml"]) copyFileSync(join(chart, file), join(directory, file));
		mkdirSync(join(directory, "templates"));
		writeFileSync(join(directory, "templates", "values.yaml"), materialProjection, { flag: "wx", mode: 0o600 });
		const explicitIngress = join(directory, "explicit-ingress.json");
		writeFileSync(explicitIngress, '{"ingress":{"className":null}}', { flag: "wx", mode: 0o600 });
		const projected = helm(["template", release, directory, "-n", namespace, "-f", explicitIngress,
			"-f", join(root, `values-${selected}.yaml`), "-f", join(root, `values-generic-chart-${selected}.yaml`),
			"-f", join(environment, "certificate.json"), "--show-only", "templates/values.yaml"]);
		const encoded = projected.match(/^  values: "([A-Za-z0-9+/=]+)"$/mu)?.[1];
		assert(encoded);
		const values = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
		const ingressClassName = values.ingress?.className;
		assert(typeof ingressClassName === "string" && ingressClassName.length <= 253 &&
			ingressClassName.split(".").every(part => label.test(part)));
		assert(!values.privateSingleAgentFiles && !Object.hasOwn(certificate, "deploymentRelease"));
		assert(values.origin === origin && values.ingress?.enabled === true && values.ingress?.host === host &&
			values.ingress.tlsSecret === certificate.ingress.tlsSecret &&
			values.chartSecrets === true && values.configuration === true && (selected === "p1" || !values.privateBrowserFiles) && typeof values.wecom === "boolean" && values.loginMode === "oidc");
		assert(typeof values.systemAccess === "boolean" && typeof values.manual?.enabled === "boolean" &&
			(!values.manual.enabled || values.systemAccess) &&
			(!values.systemAccess && !values.callback || values.callback === origin + "/api/connection-installations/callback"));
		const manifest = JSON.parse((await readPreviewInput(secrets, "secrets.json")).toString("utf8"));
		const getSecret = async (ref: { name?: string; key?: string }) => {
			assert(ref && supplied(ref.name) && supplied(ref.key));
			const path = manifest.items?.[ref.name]?.keys?.[ref.key];
			const text = (await readPreviewInput(secrets, path)).toString("utf8");
			assert(supplied(text));
			return text;
		};
		await getSecret(values.oidc);
		if (values.systemAccess || values.callbackAuth?.name || values.callbackAuth?.key)
			assert(/^[!-~]{16,4096}$/u.test(await getSecret(values.callbackAuth)));
		const { manual, secrets: names, postgres, storage } = values;
		const descriptorPath = "deploy-materials.json";
		const descriptor = existsSync(join(environment, descriptorPath))
			? JSON.parse((await readPreviewInput(environment, descriptorPath)).toString("utf8")) : undefined;
		const initializationTarget = "material/postgres-initialization.sql";
		const generatedRoles = descriptor?.files?.[initializationTarget] === "role-passwords";
		const checkInitialization = postgres.enabled && (selected !== "p1" || generatedRoles);
		const initializationSecret = postgres.initializationSecret;
		if (checkInitialization) {
			const keys = manifest.items?.[initializationSecret]?.keys;
			assert(generatedRoles && supplied(initializationSecret) && keys &&
				Object.keys(keys).length === 1 && keys["01-roles.sql"] === initializationTarget);
		}
		if (generatedRoles) {
			const database = JSON.parse((await readPreviewInput(environment, "postgres-initialization.json")).toString("utf8"));
			assert(supplied(database.adminRole) && database.adminRole === postgres.adminUser);
		}
		if (manual.enabled) {
			for (const ref of [manual.hostCaSecretRef, manual.workerCaSecretRef]) await getSecret(ref);
			for (const ref of [manual.readbackTlsSecretRef, manual.hostTlsSecretRef]) {
				await getSecret({ name: ref.name, key: ref.certKey });
				await getSecret({ name: ref.name, key: ref.keyKey });
			}
			if (manual.keyringSecretRef?.name || manual.keyringSecretRef?.key) await getSecret(manual.keyringSecretRef);
		}
		for (const [name, ...keyNames] of [
			[postgres.adminSecret, "password"], [postgres.initializationSecret, "01-roles.sql"],
			[names.database, "url"], [names.directoryDatabase, "url"], [names.directoryMigrationDatabase, "url"],
			[names.apiProxyToken, "token"], [names.encryptionPublicKey, "public.pem"], [names.workerRuntimeAuth, "runtime-grant.pem", "service-token"],
			[names.workerKeyring, "keyring.pem"], [names.workerDirectoryRead, "read-token"], [names.workerCa, "ca.crt"], [names.directoryCa, "tls.crt"],
			[names.directoryRuntime, "read-token", "tls.crt", "tls.key", values.directorySourceModule ? "agora_service_key" : "corp-secret"],
		]) {
			for (const key of keyNames) await getSecret({ name, key });
		}
		if (selected === "p1" || values.skillHub || storage.enabled) {
			for (const key of [storage.accessKeyKey, storage.secretKeyKey])
				await getSecret({ name: storage.secretName, key });
		}
		if (selected !== "p1" && values.skillHub) {
			for (const name of ["skill-signer.pem", "skill-signer-public.pem"])
				assert(supplied((await readPreviewInput(secrets, "material/" + name)).toString("utf8")));
		}
		const projectedFile = async (file: string) => {
			assert(typeof file === "string" && isAbsolute(file) && !file.includes("\0"));
			const path = posix.normalize(file);
			assert(path !== "/app/deployment");
			if (!path.startsWith("/app/deployment/")) return;
			const name = path.slice("/app/deployment/".length);
			assert(name && !name.includes("/") && !name.startsWith("."));
			const text = (await readPreviewInput(secrets, "config/api/" + name)).toString("utf8");
			assert(supplied(text));
			return text;
		};
		if (values.files?.enabled) {
			const input = await projectedFile(values.files.configurationFile);
			if (input) {
				const { signing, runtime, storage: filesStorage, checkpoints, services } = JSON.parse(input);
				await projectedFile(signing.privateKeyFile);
				for (const entry of [...signing.publicKeys, ...runtime.publicKeys]) await projectedFile(entry.publicKeyFile);
				if (filesStorage.credentialsFile !== undefined) await projectedFile(filesStorage.credentialsFile);
				if (checkpoints?.credentialsFile !== undefined) await projectedFile(checkpoints.credentialsFile);
				for (const entry of services) await projectedFile(entry.tokenFile);
			}
		}
		assert(typeof values.skillHub === "boolean" && typeof postgres.enabled === "boolean" &&
			(!postgres.enabled || supplied(values.postgresImage)));
		return { messagingEnabled: values.wecom, ingressClassName, skillHubEnabled: values.skillHub,
			...(postgres.enabled ? { postgresImage: values.postgresImage } : {}),
			...(checkInitialization ? { postgresInitializationSecret: initializationSecret } : {}) };
	} catch { throw new Error(invalid); }
	finally { rmSync(directory, { recursive: true, force: true }); }
}
