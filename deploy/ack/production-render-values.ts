import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	renderProductionInstallationTokens, renderProductionRoleConfiguration, type ProductionInstallationTokens, type ReadProductionBindings,
} from "./production-configuration.ts";
import {
	productionPublicationWorkerValues, renderProductionEvaluationStorage, requireProductionEvaluationEnvironmentValues,
} from "./production-evaluation-input.ts";

type Image = { repository: string; digest: string };
type Release = {
	source: { repository: string; sha: string; releaseRun: number; attempt: number };
	manifests: Record<string, PublishedManifest>;
};
type Lane = {
	namespace: string;
	cluster: { kubeSystemUid: string };
	images?: { pullPrefix?: string; pullSecret?: string; retainedTemplateReleases?: unknown[] };
	standardTemplateRegistry?: unknown;
};
type Secrets = { items: Record<string, { type?: string; keep?: boolean; keys: Record<string, string> }> };
type Role = "api" | "worker";
export type ProductionValuesInputs = {
	root: string;
	environment: string;
	release: Release;
	publishedPrefix: string;
	legacyRegistry?: Extract<ReturnType<ReadProductionBindings>, { releaseScoped: false }>["legacyRegistry"];
	workerCompanion?: Buffer;
};
export type ProductionValuesOptions = {
	pending?: boolean;
	allowMissingNonCodex?: boolean;
	requireReleaseBindings?: boolean;
	// The protected executor keeps the selected companion in its final Helm layer.
	workerCompanionInOverlay?: boolean;
};
type EvaluationSource = Parameters<typeof renderProductionEvaluationStorage>[3];

const templateIds = ["codex", "claude", "opencode", "pi"];
const roles = ["api", "worker"] as const;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const commitPattern = /^[a-f0-9]{40}$/u;
const prefixPattern = /^[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._-]+)+$/u;
const validationFiles = {
	api: templateIds.map(id => `template-validation-${id}.json`),
	worker: ["execution-capacity-profiles.json"],
};
const reference = (image: Image) => `${image.repository}@${image.digest}`;
const object = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function contains(root: string, path: string) {
	const fromRoot = relative(root, path);
	return fromRoot !== ".." && !fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot);
}

// Historical production materials use symlinks within the approved environment checkout.
function readInputs(root: string, tree: string) {
	const scope = join(root, tree);
	const path = (file: string) => {
		if (isAbsolute(file)) throw new Error("PRODUCTION_RENDER_INPUT_PATH_INVALID");
		const input = resolve(root, file);
		if (!contains(scope, input)) throw new Error("PRODUCTION_RENDER_INPUT_PATH_INVALID");
		return input;
	};
	const entry = (file: string) => Boolean(lstatSync(path(file), { throwIfNoEntry: false }));
	const owned = (file: string) => {
		try {
			const input = realpathSync(path(file));
			if (contains(scope, input)) return input;
		} catch { /* Keep private filenames out of diagnostics. */ }
		throw new Error("PRODUCTION_RENDER_INPUT_PATH_INVALID");
	};
	const bytes = (file: string) => {
		try {
			const input = owned(file);
			if (statSync(input).isFile()) return readFileSync(input);
		} catch { /* Keep private filenames out of diagnostics. */ }
		throw new Error("PRODUCTION_RENDER_INPUT_PATH_INVALID");
	};
	const directory = (file: string, encode: (name: string, bytes: Buffer) => string): Record<string, string> => {
		if (!entry(file)) return {};
		return Object.fromEntries(readdirSync(owned(file)).sort().filter(name => !name.startsWith("."))
			.map(name => [name, encode(name, bytes(join(file, name)))]));
	};
	return { entry, bytes, directory };
}

function json<T>(bytes: Buffer | string): T {
	try { return JSON.parse(typeof bytes === "string" ? bytes : bytes.toString("utf8")); }
	catch { throw new Error("DEPLOYMENT_JSON_INVALID"); }
}

export type PublishedManifest = {
	schemaVersion: number; commitSha: string; platform: string; images: Record<string, Image>;
};

export const requiredPublishedImages = {
	"platform-amd64": { web: "web", platformApi: "platform-api", platformWorker: "platform-worker", enterpriseDirectorySync: "enterprise-directory-sync" },
	"runtime-host": { runtimeHost: "agent-runtime-host" },
	"templates-amd64": { codex: "agent-runtime-codex", claude: "agent-runtime-claude", opencode: "agent-runtime-opencode", pi: "agent-runtime-pi" },
};

/** Validate the published image identities before projecting them into the deployment Registry. */
export function validatePublishedManifest(manifest: PublishedManifest | undefined, sourceSha: string,
	required: Record<string, string>, publishedPrefix: string, requirePublishedPrefix: boolean) {
	if (manifest?.schemaVersion !== 1 || manifest.commitSha !== sourceSha || manifest.platform !== "linux/amd64")
		throw new Error("CACHE_RELEASE_SOURCE_MISMATCH");
	if (!object(manifest.images) || Object.keys(required).some(key => !Object.hasOwn(manifest.images, key)))
		throw new Error("CACHE_RELEASE_INCOMPLETE");
	for (const [key, image] of Object.entries(manifest.images)) {
		const repository = image?.repository;
		const digest = image?.digest;
		if (typeof repository !== "string" || !/^[a-z0-9./_-]+$/u.test(repository) ||
			typeof digest !== "string" || !digestPattern.test(digest))
			throw new Error("CACHE_RELEASE_DIGEST_INVALID");
		if ((Object.hasOwn(required, key) && repository !== `${publishedPrefix}/${required[key]}`) ||
			(requirePublishedPrefix && !repository.startsWith(`${publishedPrefix}/`)))
			throw new Error("IMAGE_REPOSITORY_NOT_PUBLISHED");
	}
	return manifest;
}

function selectedImages(lane: Lane, release: Release, publishedPrefix: string) {
	const source = release?.source;
	if (source?.repository !== "AgoraIO-Extensions/agent-infra" ||
		Object.hasOwn(source, "previewSlot") || Object.hasOwn(source, "branchSha256") ||
		typeof source.sha !== "string" || !commitPattern.test(source.sha) ||
		!Number.isSafeInteger(source.releaseRun) || source.releaseRun < 1 ||
		!Number.isSafeInteger(source.attempt) || source.attempt < 1)
		throw new Error("DEPLOY_RELEASE_INVALID");
	const pullPrefix = lane.images?.pullPrefix;
	if (!prefixPattern.test(publishedPrefix) || (pullPrefix !== undefined &&
		(typeof pullPrefix !== "string" || !prefixPattern.test(pullPrefix) || pullPrefix === publishedPrefix || !lane.images?.pullSecret)))
		throw new Error("IMAGE_PULL_PREFIX_INVALID");
	const read = (name: keyof typeof requiredPublishedImages) => {
		const manifest = validatePublishedManifest(release.manifests?.[name], source.sha, requiredPublishedImages[name],
			publishedPrefix, Boolean(pullPrefix) || name === "templates-amd64");
		return Object.fromEntries(Object.entries(manifest.images).map(([key, { repository, digest }]) =>
			[key, { repository: pullPrefix ? pullPrefix + repository.slice(publishedPrefix.length) : repository, digest }]));
	};
	const platform = read("platform-amd64");
	const runtime = read("runtime-host").runtimeHost!;
	const templates = read("templates-amd64");
	const images = {
		web: reference(platform.web!), api: reference(platform.platformApi!),
		worker: reference(platform.platformWorker!), directory: reference(platform.enterpriseDirectorySync!),
		runtimeHost: runtime,
	};
	return { images, templates, runtime, pullPrefix };
}

function cacheGroups(configuration: Record<Role, Record<string, string>>, templates: Record<string, Image>,
	runtime: Image, workerImage: string, retained: number) {
	const groups = new Set(Object.values(templates).map(reference));
	for (const role of roles) {
		const text = Buffer.from(configuration[role]["configuration.mjs"] ?? "", "base64").toString("utf8");
		if (!configuration[role]["configuration.mjs"]) continue;
		if (Object.values(templates).some(image => !text.includes(image.digest))) throw new Error("CACHE_CONFIGURATION_TEMPLATE_INVALID");
		if (role === "api") continue;
		if (!text.includes(runtime.digest) || !text.includes(`skillDeliveryImage:${JSON.stringify(workerImage)}`))
			throw new Error("CACHE_CONFIGURATION_WORKER_INVALID");
		const literal = text.match(/^const templateModelBindings=(\[.*\]);$/mu)?.[1];
		const bindings: unknown = literal && json(literal);
		if (!Array.isArray(bindings)) throw new Error("CACHE_BOUND_TEMPLATE_INVALID");
		for (const row of bindings) {
			if (!object(row) || typeof row.templateId !== "string" || !Object.hasOwn(templates, row.templateId) ||
				row.imageRepository !== templates[row.templateId]!.repository ||
				typeof row.imageDigest !== "string" || !digestPattern.test(row.imageDigest))
				throw new Error("CACHE_BOUND_TEMPLATE_INVALID");
			groups.add(`${row.imageRepository}@${row.imageDigest}`);
		}
	}
	if (groups.size > templateIds.length * (1 + retained)) throw new Error("CACHE_GROUP_LIMIT_EXCEEDED");
	return [...groups].map(image => [image, workerImage]);
}

/** Generate the Helm values layer for an already selected release and approved environment checkout. */
export function renderSelectedProductionValues(input: ProductionValuesInputs, options: ProductionValuesOptions = {},
	evaluation: EvaluationSource = { executorStdin: true }) {
	if (!/^[a-z][a-z0-9-]{0,30}$/u.test(input.environment)) throw new Error("PRODUCTION_RENDER_ENVIRONMENT_INVALID");
	const root = realpathSync(input.root);
	const environment = join("environments", input.environment);
	const secrets = join(".secrets", input.environment);
	const directorySource = join(environment, "directory-source");
	const read = readInputs(root, secrets);
	const readEnvironment = readInputs(root, environment);
	const lane = json<Lane>(readEnvironment.bytes(join(environment, "lane.json")));
	const { images, templates, runtime, pullPrefix } = selectedImages(lane, input.release, input.publishedPrefix);
	const source = input.release.source.sha;
	const manifest = json<Secrets>(read.bytes(join(secrets, "secrets.json")));
	if (!object(manifest?.items)) throw new Error("PRODUCTION_RENDER_SECRETS_INVALID");
	const items = Object.fromEntries(Object.entries(manifest.items).map(([name, item]) => {
		if (!object(item?.keys)) throw new Error("PRODUCTION_RENDER_SECRETS_INVALID");
		const data = Object.fromEntries(Object.entries(item.keys).map(([key, file]) => {
			if (typeof file !== "string" || isAbsolute(file)) throw new Error("PRODUCTION_RENDER_INPUT_PATH_INVALID");
			return [key, read.bytes(join(secrets, file)).toString("base64")];
		}));
		return [name, { ...(item.type ? { type: item.type } : {}), ...(item.keep === false ? { keep: false } : {}), data }];
	}));
	const installed = json<{ namespaceUid?: string; installationId?: string }>(read.bytes(join(secrets, "material/installation.json")));
	const tokens: ProductionInstallationTokens = {
		AGENT_INFRA_SOURCE_SHA: source, AGENT_INFRA_CLUSTER_UID: lane.cluster.kubeSystemUid,
		AGENT_INFRA_NAMESPACE: lane.namespace, AGENT_INFRA_NAMESPACE_UID: installed.namespaceUid,
		AGENT_INFRA_INSTALLATION_ID: installed.installationId,
	};
	const encode = (bytes: Buffer) => {
		const text = bytes.toString("utf8");
		if (!text.includes("@@AGENT_INFRA_")) return bytes.toString("base64");
		return Buffer.from(renderProductionInstallationTokens(text, tokens)).toString("base64");
	};
	const releaseDirectory = join(secrets, "release-config", source);
	const releaseScoped = read.entry(releaseDirectory);
	const selectedBindings = join(releaseDirectory, "image-bindings.json");
	let selectedBytes: Buffer | undefined;
	if (options.requireReleaseBindings) {
		if (!releaseScoped || !read.entry(selectedBindings))
			throw new Error("PRODUCTION_RENDER_SELECTED_BINDINGS_MISSING");
		selectedBytes = read.bytes(selectedBindings);
	}
	const readBindings: ReadProductionBindings = () => releaseScoped
		? { bytes: selectedBytes ??= read.bytes(selectedBindings), releaseScoped }
		: { bytes: read.bytes(join(secrets, "image-bindings.json")), releaseScoped, legacyRegistry: input.legacyRegistry };
	const missing: string[] = [];
	const configuration = { api: {}, worker: {} } as Record<Role, Record<string, string>> & { operations?: Record<string, string> };
	for (const role of roles) {
		const files = read.directory(join(secrets, "config", role), (name, bytes) => name === "configuration.mjs"
			? renderProductionRoleConfiguration(role, bytes, readBindings, tokens) : encode(bytes));
		for (const name of validationFiles[role]) {
			if (options.pending) delete files[name];
			else if (releaseScoped) {
				const file = join(releaseDirectory, role, name);
				if (options.allowMissingNonCodex && role === "api" && name !== "template-validation-codex.json" && !read.entry(file)) {
					delete files[name];
					missing.push(name);
				} else files[name] = encode(read.bytes(file));
			}
		}
		if (Object.hasOwn(files, "oidc.json")) {
			delete files["ldap-secret.json"];
			delete files["directory-identity-bindings.json"];
		}
		configuration[role] = files;
	}
	if (!input.workerCompanion?.length && Object.hasOwn(configuration.worker, "template-publication.mjs"))
		throw new Error("PRODUCTION_RENDER_WORKER_COMPANION_UNAPPROVED");
	const operationsFiles = read.directory(join(secrets, "config/operations"), (_, bytes) => encode(bytes));
	if (Object.keys(operationsFiles).length) configuration.operations = operationsFiles;
	const groups = cacheGroups(configuration, templates, runtime, images.worker,
		Array.isArray(lane.images?.retainedTemplateReleases) ? lane.images.retainedTemplateReleases.length : 0);

	if (Object.hasOwn(configuration.api, "standard-template-target.json") || Object.hasOwn(configuration.api, "standard-template-release.json"))
		throw new Error("SINGLE_AGENT_RELEASE_UNSCOPED");

	const values = {
		...(lane.standardTemplateRegistry ? { standardTemplateRegistry: lane.standardTemplateRegistry } : {}),
		deploymentRelease: input.release,
		images,
		imageCaches: {
			...(pullPrefix ? { pullSecret: lane.images?.pullSecret } : {}),
			images: [...Object.values(templates).map(reference), reference(runtime), images.api, images.worker],
			groups,
		},
		postgres: { bootstrapInstallationId: installed.installationId },
		chartSecrets: { items },
		configuration,
		...(configuration.operations ? { operations: { configurationSecret: "agent-infra-operations-configuration-" +
			createHash("sha256").update(JSON.stringify(configuration.operations)).digest("hex").slice(0, 10) } } : {}),
		directorySource: { files: readInputs(root, directorySource).directory(directorySource, (_, bytes) => bytes.toString("utf8")) },
	};
	requireProductionEvaluationEnvironmentValues(root, !input.workerCompanion?.length);
	renderProductionEvaluationStorage(values, manifest, lane.namespace, evaluation);
	if (input.workerCompanion?.length && !options.workerCompanionInOverlay)
		Object.assign(configuration.worker, productionPublicationWorkerValues(input.workerCompanion).configuration.worker);
	return { json: `${JSON.stringify(values)}\n`, missing };
}
