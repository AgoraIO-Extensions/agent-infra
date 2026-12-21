import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseAllDocuments, parseDocument } from "yaml";
import { initializationFromResources, previewDatabaseInitializationScript } from "./database-initialization.ts";
import { browserSiteName, validateBrowserSiteIngress, type BrowserSiteProjection } from "./preview-browser-acceptance-site.ts";
import { paseoStdioBindingFile } from "./preflight-results.ts";
import { privateBytes } from "./private-input.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { renderPreviewValues } from "./preview-render-values.ts";
import { previewSlot } from "./preview-slot.ts";

type Render = {
	slot: PreviewInstallationSlot;
	release: Parameters<typeof renderPreviewValues>[1];
	chart: string;
	work: string;
	ingressClassName: string;
	skillHubEnabled: boolean;
	postgresInitializationSecret?: string;
	options?: Parameters<typeof renderPreviewValues>[2];
	provenance?: { previewSlot: object };
	browserSite?: BrowserSiteProjection;
	browserSiteRevision?: number;
	helm: (args: string[]) => string;
	kube: (args: string[]) => string;
};

export function previewChartDocuments(manifest: string, namespace: string) {
	const invalid = "PREVIEW_CHART_MANIFEST_INVALID";
	const seen = new Set<string>();
	const resources: Record<string, any>[] = [];
	for (const content of parseAllDocuments(manifest, { uniqueKeys: true, logLevel: "silent" })) {
		assert(content.errors.length === 0, invalid);
		const object = content.toJSON();
		if (object === null) continue;
		const meta = object.metadata;
		assert(typeof object.apiVersion === "string" && typeof object.kind === "string" && typeof meta?.name === "string" &&
			(meta.namespace === undefined || meta.namespace === namespace) && object.kind !== "Namespace", invalid);
		const key = [object.apiVersion, object.kind, meta.name].join("/");
		assert(!seen.has(key), invalid);
		seen.add(key);
		resources.push(object);
	}
	assert(resources.length > 0, invalid);
	return resources;
}

function verifyCandidateRoleProjection(
	documents: Record<string, any>[], key: string, expected: string | undefined, rawScope?: string,
) {
	const scopeKey = "browser-conformance-candidate.json";
	const invalid = "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID";
	for (const role of ["api", "worker"] as const) {
		const pod = documents.find(object => object.kind === "Deployment" &&
			object.metadata.name === "agent-infra-" + role)?.spec?.template?.spec;
		const name = role + "-configuration";
		const volume = pod?.volumes?.find((entry: any) => entry.name === name);
		const secret = documents.find(object => object.kind === "Secret" && object.metadata.name === volume?.secret?.secretName);
		assert(secret?.data?.[key] === expected, invalid);
		if (role === "api") assert(!secret?.data?.[scopeKey], invalid);
		if (rawScope && role === "worker") assert(secret?.data?.[scopeKey] === rawScope, invalid);
		if (!expected) continue;
		const container = pod?.containers?.find((entry: any) => entry.name === "platform-" + role);
		const mount = container?.volumeMounts?.find((entry: any) =>
			entry.name === name && entry.readOnly === true && !entry.subPath && !entry.subPathExpr &&
			entry.mountPath === (role === "worker" ? "/var/run/agent-infra/deployment" : "/app/deployment"));
		assert(mount && !volume.secret.items, invalid);
		const uid = role === "api" ? "PLATFORM_API_NATIVE_METADATA_INSTANCE_UID" : "PLATFORM_WORKER_CANDIDATE_INSTANCE_UID";
		assert(container.env?.some((entry: any) => entry.name === uid && entry.valueFrom?.fieldRef?.fieldPath === "metadata.uid"), invalid);
	}
}
export function verifyClaudePaseoRoleProjection(documents: Record<string, any>[], expected?: string, rawScope?: string) {
	verifyCandidateRoleProjection(documents, "claude-paseo-candidate-binding.json", expected, rawScope);
}

export function verifyPaseoStdioRoleProjection(
	documents: Record<string, any>[], expected?: string, configuration?: Record<string, Record<string, string>>,
) {
	verifyCandidateRoleProjection(documents, paseoStdioBindingFile, expected);
	if (!expected || !configuration) return;
	const invalid = "PREVIEW_PASEO_STDIO_CANDIDATE_INVALID";
	for (const role of ["api", "worker"]) {
		const deployment = documents.find(object => object.kind === "Deployment" && object.metadata.name === "agent-infra-" + role);
		const source = deployment?.spec?.template?.spec?.volumes?.find((volume: any) => volume.name === role + "-configuration");
		const secret = documents.find(object => object.kind === "Secret" && object.metadata.name === source?.secret?.secretName);
		const original = Buffer.from(configuration[role]?.["configuration.mjs"] ?? "", "base64").toString("utf8");
		const rendered = Buffer.from(secret?.data?.["configuration.mjs"] ?? "", "base64").toString("utf8");
		assert(secret?.immutable === true && original && rendered.startsWith(original) &&
			["claude-paseo-adoption-target", "claude-paseo-adoption-token"].every(key =>
				secret.data[key] === configuration[role]?.[key]), invalid);
	}
}

export async function renderPreviewChart({ slot, release, chart, work, ingressClassName, skillHubEnabled, postgresInitializationSecret, options, provenance, browserSite, browserSiteRevision, helm, kube }: Render) {
	const selected = previewSlot(slot.id);
	const root = realpathSync(slot.laneRoot);
	const environment = join(root, "environments", selected);
	const files = [join(root, `values-${selected}.yaml`), join(root, `values-generic-chart-${selected}.yaml`), join(environment, "certificate.json")];
	const invalid = "PREVIEW_CHART_INPUT_INVALID";
	for (const file of files) assert(realpathSync(file) === file, invalid);
	for (const file of files.slice(0, 2)) {
		const document = parseDocument((await privateBytes(file)).toString("utf8"), { uniqueKeys: true, logLevel: "silent" });
		assert(!document.errors.length && document.contents, invalid);
	}
	const overlay = JSON.parse((await privateBytes(files[2]!)).toString("utf8"));
	const { namespace, release: name, productionHosts } = loadPreviewLane(slot);
	const { host, tlsSecret } = overlay.ingress ?? {};
	const hostError = "PREVIEW_CHART_HOST_INVALID";
	assert(typeof host === "string" && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(host) && overlay.publicOrigin === "https://" + host &&
		Array.isArray(productionHosts) && productionHosts.every(value => typeof value === "string") &&
		!productionHosts.includes(host) && !Object.hasOwn(overlay, "browserAcceptanceSite") && typeof tlsSecret === "string" && tlsSecret &&
		overlay.certificates?.length === 1 && overlay.certificates[0].secretName === tlsSecret &&
		overlay.certificates[0].dnsNames?.length === 1 && overlay.certificates[0].dnsNames[0] === host, hostError);
	// The overlay outranks the generated values in Helm, so it must not replace the checked ImageCache groups (engineering Spec §10.1).
	assert(!Object.hasOwn(overlay, "imageCaches") && !Object.hasOwn(overlay, "deploymentRelease"), invalid);
	const values = await renderPreviewValues(slot, release, options);
	const provenanceJson = provenance && JSON.stringify(provenance);
	const invalidInitialization = "PREVIEW_POSTGRES_INITIALIZATION_INVALID";
	if (postgresInitializationSecret && values.values.postgres.requireRoleInitialization) {
		// These Helm layers follow the generated values and must preserve the approved startup probe.
		for (const layer of [overlay, provenanceJson && JSON.parse(provenanceJson)]) {
			if (!layer || !Object.hasOwn(layer, "postgres")) continue;
			const postgres = layer.postgres;
			assert(postgres && typeof postgres === "object" && !Array.isArray(postgres), invalidInitialization);
			for (const field of ["requireRoleInitialization", "bootstrapInstallationId"] as const)
				assert(!Object.hasOwn(postgres, field) || postgres[field] === values.values.postgres[field], invalidInitialization);
		}
	}
	const render = mkdtempSync(join(work, "preview-render-"));
	const generated = join(render, "values.json");
	writeFileSync(generated, JSON.stringify({ ...values.values, browserAcceptanceSite: browserSite ?? null }), { flag: "wx", mode: 0o600 });
	const filesInOrder = [files[0]!, files[1]!, generated, files[2]!];
	if (provenanceJson !== undefined) {
		const path = join(render, "provenance.json");
		writeFileSync(path, provenanceJson, { flag: "wx", mode: 0o600 });
		filesInOrder.push(path);
	}
	const kubeVersion = JSON.parse(kube(["version", "-o", "json"])).serverVersion?.gitVersion;
	assert(typeof kubeVersion === "string" && /^v\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(kubeVersion), "PREVIEW_CHART_SERVER_VERSION_INVALID");
	const valuesArgs = filesInOrder.flatMap(file => ["-f", file]);
	if (options?.pending) valuesArgs.push("--set-json", 'automaticTemplatePublication={"enabled":false}', "--set-json", "publicationAdminIngress=null");
	const targetArgs = ["-n", namespace, "--kube-version", kubeVersion];
	if (browserSiteRevision !== undefined) {
		assert(browserSite && Number.isSafeInteger(browserSiteRevision) && browserSiteRevision > 0, invalid);
		targetArgs.push("--set", "browserAcceptanceSite.binding.revision=" + browserSiteRevision);
	}
	helm(["lint", chart, "--strict", ...targetArgs, ...valuesArgs]);
	// The installer owns the approved cluster roles. Retain the namespaced configuration and RBAC.
	valuesArgs.push("--set", "operations.clusterReads=false");
	const args = [...targetArgs, ...valuesArgs];
	const manifest = helm(["template", name, chart, ...args]);
	const documents = previewChartDocuments(manifest, namespace);
	verifyClaudePaseoRoleProjection(documents, options?.candidateBinding,
		values.claudePaseoCandidate ? values.values.configuration.worker?.["browser-conformance-candidate.json"] : undefined);
	verifyPaseoStdioRoleProjection(documents, options?.paseoStdioBinding, values.values.configuration);
	const ingresses = documents.filter(object => object.kind === "Ingress");
	const siteIngress = ingresses.find(object => object.metadata.name === browserSiteName);
	if (browserSite) {
		assert(browserSite.binding.namespace === namespace && browserSite.binding.slot === selected &&
			browserSite.host !== host && !productionHosts.includes(browserSite.host), hostError);
		validateBrowserSiteIngress(browserSite, siteIngress);
	} else assert(!siteIngress, hostError);
	const platformIngresses = ingresses.filter(object => object !== siteIngress);
	assert(platformIngresses.some(object => object.metadata.name === "agent-infra-web") && platformIngresses.every(({ spec }) =>
		!!ingressClassName && spec.ingressClassName === ingressClassName && spec.rules?.length === 1 && spec.rules[0].host === host && spec.tls?.length === 1 &&
		spec.tls[0].secretName === tlsSecret && spec.tls[0].hosts?.length === 1 && spec.tls[0].hosts[0] === host), hostError);
	if (postgresInitializationSecret) {
		const key = "01-roles.sql";
		const expected = values.values.chartSecrets.items[postgresInitializationSecret]?.data?.[key];
		const postgres = documents.find(object => object.kind === "StatefulSet" && object.metadata.name === "agent-infra-postgres");
		const volume = postgres?.spec?.template?.spec?.volumes?.filter((entry: any) => entry.name === "initialization");
		const source = volume?.[0]?.secret;
		const secret = documents.find(object => object.kind === "Secret" && object.metadata.name === postgresInitializationSecret);
		assert(typeof expected === "string" && expected && volume?.length === 1 &&
			source?.secretName === postgresInitializationSecret && source.items?.length === 1 &&
			source.items[0].key === key && source.items[0].path === key && secret?.data?.[key] === expected &&
			Object.keys(secret.data).length === 1, invalidInitialization);
		try {
			const installationId = values.values.postgres.bootstrapInstallationId;
			const { sql, adminRole } = initializationFromResources(documents, documents, namespace, installationId, { exactConsumerValues: true });
			const regenerated = previewDatabaseInitializationScript(sql, installationId, adminRole);
			assert(Buffer.from(regenerated).toString("base64") === expected);
		} catch {
			// Initialization and its source URLs contain private database material.
			throw new Error(invalidInitialization);
		}
	}
	const worker = documents.find(object => object.kind === "Deployment" && object.metadata.name === "agent-infra-worker");
	const workerPod = worker?.spec?.template?.spec;
	const workerContainer = workerPod?.containers?.find((item: any) => item.name === "platform-worker");
	const operationsFile = workerContainer?.env?.filter((entry: any) => entry.name === "AGENT_INFRA_OPERATIONS_CONFIG_FILE");
	if (operationsFile?.length) {
		const invalid = "PREVIEW_OPERATIONS_CONFIGURATION_INVALID";
		const key = "configuration.json";
		const volumeName = "operations-configuration";
		const volumes = workerPod.volumes?.filter((entry: any) => entry.name === volumeName);
		const mounts = workerContainer.volumeMounts?.filter((entry: any) => entry.name === volumeName);
		const mount = mounts?.[0];
		assert(operationsFile.length === 1 && mounts?.length === 1 && mount.readOnly === true && !mount.subPath && !mount.subPathExpr &&
			typeof mount.mountPath === "string" && posix.isAbsolute(mount.mountPath) &&
			operationsFile[0].value === mount.mountPath + "/" + key && volumes?.length === 1, invalid);
		const volume = volumes[0];
		const direct = volume.secret;
		const projected = volume.projected?.sources;
		const source = direct ?? projected?.[0]?.secret;
		if (volume.projected) {
			const authItems = projected?.[1]?.secret?.items;
			// The later authentication projection must leave the configuration file visible.
			assert(!direct && projected?.length === 2 && Array.isArray(authItems) && authItems.length && authItems.every(item => {
				const path = item?.path;
				if (typeof path !== "string" || !path || posix.isAbsolute(path)) return false;
				const target = posix.normalize(path);
				return target !== key && !target.startsWith(key + "/");
			}), invalid);
		}
		const secretName = values.values.operations?.configurationSecret;
		const expected = values.values.configuration.operations?.[key];
		const secret = documents.find(object => object.kind === "Secret" && object.metadata.name === secretName);
		assert(source && !source.items && secretName && (direct ? source.secretName : source.name) === secretName &&
			expected && secret?.data?.[key] === expected, invalid);
	}
	if (skillHubEnabled) {
		const containers = workerPod?.containers?.filter((item: any) => item.name === "platform-worker");
		const variables = (name: string) => containers?.[0]?.env?.filter((entry: any) => entry.name === name);
		const initImage = variables("PLATFORM_WORKER_SKILL_INIT_IMAGE");
		const required = variables("PLATFORM_WORKER_SKILL_MATERIALIZATION_REQUIRED");
		assert(containers?.length === 1 && containers[0].image === values.values.images.worker &&
			initImage?.length === 1 && initImage[0].value === values.values.images.worker &&
			required?.length === 1 && required[0].value === "true", "PREVIEW_RENDER_BINDING_INVALID");
	}
	const manifestPath = join(render, "manifest.yaml");
	writeFileSync(manifestPath, manifest, { flag: "wx", mode: 0o600 });
	return { args, valuesArgs, values, documents, manifest, manifestPath, origin: overlay.publicOrigin as string };
}
