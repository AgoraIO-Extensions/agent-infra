import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments, parseDocument } from "yaml";
import { initializationFromResources, previewDatabaseInitializationScript } from "./database-initialization.ts";
import { browserSiteName, validateBrowserSiteIngress, type BrowserSiteProjection } from "./preview-browser-acceptance-site.ts";
import { privateBytes } from "./private-input.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput, readPreviewSkillHubSettings, renderPreviewValues } from "./preview-render-values.ts";
import {
	previewSkillHubInvalid, previewSkillHubIsolationUnavailable, skillMount, skillPolicyFile, skillPublicKeyFile, skillStoreEndpoint,
} from "./preview-skill-hub.ts";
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

export function verifyClaudePaseoRoleProjection(
	documents: Record<string, any>[], expected: string | undefined, rawScope?: string,
) {
	const key = "claude-paseo-candidate-binding.json";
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

function verifyPreviewSkillHubProjection(
	documents: Record<string, any>[], values: Awaited<ReturnType<typeof renderPreviewValues>>,
) {
	const invalid = previewSkillHubInvalid;
	const expected = values.previewSkillHub;
	if (!expected) return;
	const { agentVersion, store, signer, policy, publicKey } = expected;
	const { secretName, accessKeyKey, secretKeyKey, bucket } = store;
	const get = (kind: string, name: string) => documents.find(object => object.kind === kind && object.metadata.name === name);
	const deployment = (role: string) => get("Deployment", "agent-infra-" + role)?.spec?.template?.spec;
	const refs = new Set([secretName, signer.name]);
	const storageSource = { secret: { name: secretName, items: [
		{ key: accessKeyKey, path: "access-key-id" }, { key: secretKeyKey, path: "secret-access-key" },
	] } };
	const privateSource = { secret: { name: signer.name, items: [{ key: signer.key, path: "signer-private.pem" }] } };
	for (const [name, keys] of [[secretName, [accessKeyKey, secretKeyKey]], [signer.name, [signer.key]]] as const) {
		const data = get("Secret", name)?.data;
		assert(data && Object.keys(data).length === keys.length &&
			keys.every(key => data[key] && data[key] === values.values.chartSecrets.items[name]?.data[key]), invalid);
	}
	for (const role of ["api", "worker"] as const) {
		const pod = deployment(role);
		const containers = pod?.containers?.filter((entry: any) => entry.name === "platform-" + role);
		const container = containers?.[0];
		const mounts = container?.volumeMounts ?? [];
		const mount = (name: string) => mounts.filter((entry: any) => entry.name === name);
		const volumes = pod?.volumes?.filter((entry: any) => entry.name === "preview-skill-hub");
		const source = role === "api" ? [storageSource, privateSource] : [storageSource];
		assert(containers?.length === 1 && container.image === values.values.images[role] && volumes?.length === 1 &&
			isDeepStrictEqual(volumes[0].projected, { defaultMode: 288, sources: source }) &&
			isDeepStrictEqual(mount("preview-skill-hub"), [{ name: "preview-skill-hub", mountPath: skillMount, readOnly: true }]), invalid);
		for (const [name, value] of Object.entries({
			AGENT_INFRA_AGENT_VERSION: agentVersion,
			AGENT_INFRA_SKILL_OBJECT_STORAGE_ENDPOINT: skillStoreEndpoint,
			AGENT_INFRA_SKILL_OBJECT_STORAGE_BUCKET: bucket,
		})) {
			const matching = container.env?.filter((entry: any) => entry.name === name);
			assert(isDeepStrictEqual(matching, [{ name, value }]), invalid);
		}
		const name = role + "-configuration";
		const config = pod.volumes.find((entry: any) => entry.name === name)?.secret;
		const body = get("Secret", config?.secretName)?.data;
		assert(config && !config.items && body?.[skillPolicyFile] === policy && body?.[skillPublicKeyFile] === publicKey &&
			mount(name).some((entry: any) => entry.mountPath === "/app/deployment" && entry.readOnly && !entry.subPath && !entry.subPathExpr), invalid);
		if (role === "api") {
			const fileConfigVar = container.env?.find((entry: any) => entry.name === "PLATFORM_API_FILE_DEPLOYMENT_CONFIGURATION_FILE");
			const file = fileConfigVar?.value;
			if (typeof file === "string" && file.startsWith("/app/deployment/")) {
				const configData = body[file.slice("/app/deployment/".length)];
				if (configData) {
					try {
						JSON.parse(Buffer.from(configData, "base64").toString("utf8"), (_key, entry) => {
							if (typeof entry === "string" && posix.isAbsolute(entry)) {
								const path = posix.normalize(entry);
								assert(path !== skillMount && !path.startsWith(skillMount + "/"));
							}
							return entry;
						});
					} catch { throw new Error(invalid); }
				}
			}
			const scanners = pod.initContainers?.filter((entry: any) => entry.name === "skill-scanner-runtime");
			assert(scanners?.length === 1 && scanners[0].image === values.values.images.api &&
				scanners[0].volumeMounts?.some((entry: any) => entry.name === name && entry.mountPath === "/scanner-policy.json" &&
					entry.subPath === skillPolicyFile && entry.readOnly === true), invalid);
		}
	}
	const site = get("Service", "agent-infra-minio");
	const job = get("Job", "agent-infra-minio-bucket");
	const minio = deployment("minio")?.containers?.find((entry: any) => entry.name === "minio");
	const bucketJob = job?.spec?.template?.spec?.containers?.find((entry: any) => entry.name === "bucket");
	assert(site?.spec?.ports?.some((port: any) => port.name === "s3" && port.port === 9000) &&
		bucketJob?.env?.some((entry: any) => entry.name === "MINIO_BUCKET" && entry.value === bucket), invalid);
	for (const container of [minio, bucketJob]) {
		for (const [name, key] of [["MINIO_ROOT_USER", accessKeyKey], ["MINIO_ROOT_PASSWORD", secretKeyKey]]) {
			assert(isDeepStrictEqual(container?.env?.filter((entry: any) => entry.name === name),
				[{ name, valueFrom: { secretKeyRef: { name: secretName, key } } }]), invalid);
		}
	}

	// Reject any additional consumer introduced by higher-precedence chart inputs.
	for (const object of documents) {
		const name = object.metadata.name;
		const pod = object.kind === "Pod" ? object.spec :
			object.spec?.template?.spec ?? object.spec?.jobTemplate?.spec?.template?.spec;
		if (object.kind === "Certificate") assert(!refs.has(object.spec?.secretName), invalid);
		if (object.kind === "Ingress") assert(!object.spec?.tls?.some((entry: any) => refs.has(entry.secretName)), invalid);
		if (object.kind === "ServiceAccount")
			assert(![...(object.secrets ?? []), ...(object.imagePullSecrets ?? [])].some(entry => refs.has(entry.name)), invalid);
		if (!pod) continue;
		const role = object.kind === "Deployment" && ["agent-infra-api", "agent-infra-worker"].includes(name) ? name.slice("agent-infra-".length) : undefined;
		assert(!pod.imagePullSecrets?.some((entry: any) => refs.has(entry.name)), invalid);
		for (const volume of pod.volumes ?? []) {
			if (volume.name === "preview-skill-hub" && role) continue;
			assert(!refs.has(volume.secret?.secretName) &&
				!volume.projected?.sources?.some((entry: any) => refs.has(entry.secret?.name)), invalid);
		}
		for (const container of [...(pod.containers ?? []), ...(pod.initContainers ?? []), ...(pod.ephemeralContainers ?? [])]) {
			assert(!container.envFrom?.some((entry: any) => refs.has(entry.secretRef?.name)) &&
				!container.volumeMounts?.some((entry: any) => entry.name === "preview-skill-hub" &&
					(!role || !pod.containers?.includes(container) || container.name !== "platform-" + role)), invalid);
			for (const variable of container.env ?? []) {
				const ref = variable.valueFrom?.secretKeyRef;
				if (!ref || !refs.has(ref.name)) continue;
				assert(ref.name === secretName && (container === minio || container === bucketJob) &&
					["MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"].includes(variable.name), invalid);
			}
		}
	}
}

// The ordinary writer calls this before replacement, bootstrap, or adoption can mutate p3.
export async function preflightPreviewSkillHubWrite(input: Omit<Render, "options">) {
	const selected = previewSlot(input.slot.id);
	if (selected !== "p3") return;
	const root = realpathSync(input.slot.laneRoot);
	const settings = await readPreviewSkillHubSettings(root, selected);
	assert(input.skillHubEnabled === Boolean(settings), previewSkillHubInvalid);
	if (!settings) return;
	const installed = JSON.parse((await readPreviewInput(join(root, ".secrets", selected), "material/installation.json")).toString("utf8"));
	await renderPreviewChart({
		...input,
		options: { pending: true, ...(installed.namespaceUid === undefined
			? { beforeNamespaceBinding: true } : { expectedUid: installed.namespaceUid }) },
	});
	// The Worker can read namespace-wide Secrets, including Helm release history.
	// Keep this release out of the writer until both copies can be isolated.
	throw new Error(previewSkillHubIsolationUnavailable);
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
	if (selected === "p3") {
		assert(skillHubEnabled === Boolean(values.previewSkillHub) &&
			!Object.hasOwn(overlay, "skillHub") && !Object.hasOwn(overlay, "agentVersion"), previewSkillHubInvalid);
	}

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
	verifyPreviewSkillHubProjection(documents, values);
	verifyClaudePaseoRoleProjection(documents, options?.candidateBinding,
		values.claudePaseoCandidate ? values.values.configuration.worker?.["browser-conformance-candidate.json"] : undefined);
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
