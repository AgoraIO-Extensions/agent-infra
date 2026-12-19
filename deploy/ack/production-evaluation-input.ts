import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { ProductionInstallationTokens, ReadProductionBindings } from "./production-configuration.ts";
import type { ProductionValuesInputs, ProductionValuesOptions } from "./production-render-values.ts";

const namespace = "agent-infra";
const historyNamespace = "agent-infra-helm-history";
const runtimeSecretName = "agent-infra-evaluation-storage";
const field = "evaluation-storage-runtime-v1";
const runtimeKey = "runtime.json";
const bindingFile = "evaluation-storage-binding";
const runtimeFile = "evaluation-storage-runtime.json";
const workerCompanion = "template-publication.mjs";
const maxRuntimeBytes = 1024;
const maxEncodedBytes = 4 * Math.ceil(maxRuntimeBytes / 3);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export type ProductionEvaluationReference = {
	namespace: typeof namespace;
	runtimeSecretName: typeof runtimeSecretName;
	bindingId: string;
	enabled: boolean;
	sha256: string;
};
export type ProductionEvaluationReceipt = ProductionEvaluationReference & { sourceUid: string };

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The protected records have only string/number fields. Reject duplicate members
// before reading any bound value, even when JSON.parse would collapse them.
function flatJson(text: string, fields: number) {
	const value: unknown = JSON.parse(text);
	if (!object(value) || Object.keys(value).length !== fields ||
		[...text.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length !== fields) throw new Error();
	return value;
}

export function productionEvaluationReference(manifest: unknown): ProductionEvaluationReference | undefined {
	if (!object(manifest) || !Object.hasOwn(manifest, "evaluationStorageInput")) return;
	const value = manifest.evaluationStorageInput;
	if (!object(value) || Object.keys(value).length !== 5 ||
		value.namespace !== namespace || value.runtimeSecretName !== runtimeSecretName ||
		typeof value.bindingId !== "string" || !uuid.test(value.bindingId) ||
		typeof value.enabled !== "boolean" ||
		typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.sha256) ||
		!object(manifest.items) || Object.hasOwn(manifest.items, runtimeSecretName))
		throw new Error("DEPLOY_EVALUATION_REFERENCE_INVALID");
	return { namespace, runtimeSecretName, bindingId: value.bindingId, enabled: value.enabled, sha256: value.sha256 };
}

export const legacyProductionEvaluationMaterial = "DEPLOY_EVALUATION_LEGACY_MATERIAL";

function parseRuntime(bytes: Buffer) {
	if (bytes.length > maxRuntimeBytes) throw new Error();
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	const runtime = flatJson(text, 5);
	if (runtime.schemaVersion !== 1 ||
		typeof runtime.namespace !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(runtime.namespace) ||
		typeof runtime.bindingId !== "string" || !uuid.test(runtime.bindingId) ||
		typeof runtime.accessKeyId !== "string" || !/^eval-[a-f0-9]{32}$/u.test(runtime.accessKeyId) ||
		typeof runtime.secretAccessKey !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(runtime.secretAccessKey) ||
		Buffer.from(runtime.secretAccessKey, "base64url").toString("base64url") !== runtime.secretAccessKey)
		throw new Error();
	return {
		text, namespace: runtime.namespace, bindingId: runtime.bindingId,
		accessKeyId: runtime.accessKeyId, secretAccessKey: runtime.secretAccessKey,
	};
}

export function isLegacyProductionEvaluationRuntime(name: string, encoded: unknown) {
	if (name === runtimeSecretName) return true;
	if (typeof encoded !== "string" || !encoded || encoded.length > maxEncodedBytes) return false;
	try {
		parseRuntime(Buffer.from(encoded, "base64"));
		return true;
	} catch {
		return false;
	}
}

function hasUnapprovedEvaluationValues(values: Record<string, unknown>) {
	const evaluation = values.evaluationStorage;
	if (evaluation !== undefined && (!object(evaluation) ||
		Object.entries(evaluation).some(([key, value]) => key !== "enabled" || value !== false))) return true;
	const items = object(values.chartSecrets) && values.chartSecrets.items;
	const roles = object(values.configuration) ? [values.configuration.api, values.configuration.worker] : [];
	return (object(items) && Object.entries(items).some(([name, item]) =>
		isLegacyProductionEvaluationRuntime(name, object(item) && object(item.data) && item.data[runtimeKey]))) ||
		roles.some(role => object(role) && (Object.hasOwn(role, bindingFile) || Object.hasOwn(role, runtimeFile)));
}

const requireFromRenderer = createRequire(import.meta.url);
const rendererDirectory = dirname(fileURLToPath(import.meta.url));

function installerYamlEntry() {
	try {
		const entry = requireFromRenderer.resolve(realpathSync(join(rendererDirectory, "yaml")));
		if (!statSync(entry).isFile()) throw new Error();
		return entry;
	} catch {
		throw new Error("DEPLOY_EVALUATION_INSTALLER_YAML_UNAVAILABLE");
	}
}

function evaluationYamlLocation() {
	// Preserve the executor's existing resolution in its verified checkout. The
	// installer copy must only load the package linked by the preparation step.
	const inCheckout = rendererDirectory === resolve(rendererDirectory, "../../deploy/ack");
	return inCheckout ? "yaml" : installerYamlEntry();
}

export function parseProductionEnvironmentValues(source: string, yaml = evaluationYamlLocation()) {
	const { parseDocument }: typeof import("yaml") = requireFromRenderer(yaml);
	const doc = parseDocument(source, { version: "1.1", merge: true, logLevel: "silent" });
	if (doc.errors.length) throw new Error();
	const values: unknown = doc.toJS();
	if (values !== null && !object(values)) throw new Error();
	return values;
}

/** The generated values are the only Helm layer allowed to supply a production Eval binding. */
export function requireProductionEvaluationEnvironmentValues(root: string, reserveWorkerCompanion = false) {
	const yaml = evaluationYamlLocation();
	try {
		for (const file of ["values-prod.yaml", "values-generic-chart-prod.yaml"]) {
			const values = parseProductionEnvironmentValues(readFileSync(join(root, file), "utf8"), yaml);
			if (values === null) continue;
			if (hasUnapprovedEvaluationValues(values)) throw new Error();
			if (reserveWorkerCompanion && object(values.configuration) && object(values.configuration.worker) &&
				Object.hasOwn(values.configuration.worker, workerCompanion)) throw new Error();
		}
	} catch {
		throw new Error("DEPLOY_EVALUATION_ENVIRONMENT_INVALID");
	}
}

/** The publication setting of the environment values, merged in Helm's `-f` order (workflow Spec §10.3.3). */
export function readProductionPublicationSettings(root: string): { automaticTemplatePublication?: unknown } {
	const merge = (base: unknown, overlay: unknown): unknown =>
		object(base) && object(overlay)
			? Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(overlay)])].map(key =>
				[key, Object.hasOwn(overlay, key) ? merge(base[key], overlay[key]) : base[key]]))
			: overlay;
	const settings: { automaticTemplatePublication?: unknown } = {};
	try {
		const { parseDocument }: typeof import("yaml") = requireFromRenderer(evaluationYamlLocation());
		for (const file of ["values-prod.yaml", "values-generic-chart-prod.yaml"]) {
			const doc = parseDocument(readFileSync(join(root, file), "utf8"), { version: "1.1", merge: true, logLevel: "silent" });
			if (doc.errors.length) throw new Error();
			const values: unknown = doc.toJS();
			if (values === null) continue;
			if (!object(values)) throw new Error();
			if (Object.hasOwn(values, "automaticTemplatePublication"))
				settings.automaticTemplatePublication = merge(settings.automaticTemplatePublication, values.automaticTemplatePublication);
		}
	} catch {
		throw new Error("DEPLOY_PUBLICATION_ENVIRONMENT_INVALID");
	}
	return settings;
}

function verifyInput(reference: ProductionEvaluationReference, encoded: string) {
	if (!encoded) throw new Error("DEPLOY_EVALUATION_INPUT_MISSING");
	try {
		if (encoded.length > maxEncodedBytes) throw new Error();
		const bytes = Buffer.from(encoded, "base64");
		if (bytes.toString("base64") !== encoded || digest(bytes) !== reference.sha256) throw new Error();
		const material = parseRuntime(bytes);
		if (material.namespace !== reference.namespace || material.bindingId !== reference.bindingId) throw new Error();
		return { runtime: encoded, sensitive: [encoded, material.text, material.accessKeyId, material.secretAccessKey] };
	} catch {
		throw new Error("DEPLOY_EVALUATION_INPUT_INVALID");
	}
}

type Kubectl = (args: string[], maxBuffer: number) => string;

export function readProductionEvaluationInput(reference: ProductionEvaluationReference, kubectl: Kubectl) {
	let output: string;
	try {
		// Kubernetes grants GET on the existing object. JSONPath only limits the
		// output passed to the executor.
		output = kubectl([
			"--request-timeout=30s", "-n", "agent-infra-deployer", "get", "secret", "production-deployer",
			"-o", `jsonpath={.metadata.uid}{"\\n"}{.data.${field}}`,
		], maxEncodedBytes + 37);
	} catch {
		throw new Error("DEPLOY_EVALUATION_INPUT_UNAVAILABLE");
	}
	const [sourceUid, encoded, ...extra] = output.split("\n");
	if (encoded === undefined || extra.length || !sourceUid || !uuid.test(sourceUid))
		throw new Error("DEPLOY_EVALUATION_SOURCE_INVALID");
	return { ...verifyInput(reference, encoded), receipt: { ...reference, sourceUid } };
}

const deploySource = "deploy/ack";
const chartSource = `${deploySource}/chart`;
const rendererSource = `${deploySource}/production-evaluation-input.ts`;
const configurationSources = [`${deploySource}/production-configuration.ts`, `${deploySource}/production-image-markers.ts`];
const rendererSources = [rendererSource, ...configurationSources, `${deploySource}/production-render-values.ts`];
const workerCompanionSource = `${chartSource}/files/${workerCompanion}`;

// The installer imports this entry point before it stages the approved sibling modules.
export async function renderProductionRoleConfiguration(role: "api" | "worker", template: Uint8Array,
	readBindings: ReadProductionBindings, tokens: ProductionInstallationTokens): Promise<string> {
	const configuration = await import("./production-configuration.ts");
	return configuration.renderProductionRoleConfiguration(role, template, readBindings, tokens);
}

export function productionPublicationWorkerValues(bytes: Buffer | string) {
	const encoded = (typeof bytes === "string" ? Buffer.from(bytes) : bytes).toString("base64");
	return { configuration: { worker: { [workerCompanion]: encoded } } };
}

export function inlineWorkerNetworkCapacity(network: string, readCapacity: () => unknown, invalid: string): string {
	const capacityImport = "import sessionCapacity from './session-capacity.json' with { type: 'json' };";
	if (!network.startsWith(capacityImport + "\n")) return network;
	const capacity = readCapacity();
	if (!object(capacity) || capacity.schemaVersion !== 1) throw new Error(invalid);
	const { modelEgress, dnsEgress, workspaceSnapshotEgress } = capacity;
	return "const sessionCapacity = " + JSON.stringify({ modelEgress, dnsEgress, workspaceSnapshotEgress }) +
		";" + network.slice(capacityImport.length);
}

function inlineProductionWorkerNetwork(worker: Record<string, unknown>) {
	const file = "worker-network.mjs";
	const encoded = worker[file];
	if (typeof encoded !== "string") return;
	const network = Buffer.from(encoded, "base64").toString("utf8");
	const invalid = "DEPLOY_PRODUCTION_WORKER_NETWORK_INVALID";
	try {
		const projected = inlineWorkerNetworkCapacity(network, () => {
			const capacity = worker["session-capacity.json"];
			if (typeof capacity !== "string") throw new Error();
			const bytes = Buffer.from(capacity, "base64");
			const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
			return JSON.parse(json);
		}, invalid);
		if (projected !== network) worker[file] = Buffer.from(projected).toString("base64");
	} catch {
		throw new Error(invalid);
	}
}

function installerGit(root: string, ...args: string[]) {
	const result = spawnSync("git", ["--no-optional-locks", "--no-replace-objects", "-C", root, ...args], {
		timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0 || result.error) throw new Error();
	return result.stdout;
}

function readInstallerPublicationApp(env: NodeJS.ProcessEnv) {
	const root = env.AGENT_INFRA_SOURCE_WORKTREE;
	const releaseFile = env.AGENT_INFRA_RELEASE_FILE;
	// Legacy and unselected publication renders can use the chart without an App companion.
	if (!root || !releaseFile) return;
	try {
		const release: unknown = JSON.parse(readFileSync(releaseFile, "utf8"));
		if (!isAbsolute(root) || realpathSync(root) !== root || !object(release) || !object(release.source) ||
			release.source.repository !== "AgoraIO-Extensions/agent-infra" || typeof release.source.sha !== "string" ||
			!/^[a-f0-9]{40}$/u.test(release.source.sha)) throw new Error();
		const sha = release.source.sha;
		const git = (...args: string[]) => installerGit(root, ...args);
		if (git("rev-parse", "--show-toplevel").toString().trim() !== root || git("rev-parse", "HEAD").toString().trim() !== sha ||
			git("status", "--porcelain", "--untracked-files=all").length) throw new Error();
		const entry = git("ls-tree", sha, "--", workerCompanionSource).toString().trim();
		const file = join(root, workerCompanionSource);
		if (!entry && !lstatSync(file, { throwIfNoEntry: false })) return { release };
		const blob = /^100(?:644|755) blob ([a-f0-9]{40})\t/u.exec(entry)?.[1];
		if (!blob || realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error();
		const bytes = git("cat-file", "blob", blob);
		if (!bytes.equals(readFileSync(file))) throw new Error();
		return { release, bytes };
	} catch {
		throw new Error("DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID");
	}
}

function readProductionEvaluationInstallerSource(env: NodeJS.ProcessEnv) {
	try {
		const chartPath = env.AGENT_INFRA_CHART_DIR ?? "";
		const sha = env.AGENT_INFRA_PRODUCTION_EXECUTOR_SHA ?? "";
		if (!isAbsolute(chartPath) || !/^[a-f0-9]{40}$/u.test(sha)) throw new Error();
		const chart = realpathSync(chartPath);
		const root = resolve(chart, "../../..");
		const renderer = join(root, rendererSource);
		const git = (...args: string[]) => installerGit(root, ...args).toString().trim();
		if (chart !== join(root, chartSource) || resolve(chartPath) !== chart ||
			realpathSync(renderer) !== renderer ||
			(env.AGENT_INFRA_EVALUATION_RENDERER_MODULE !== undefined &&
				env.AGENT_INFRA_EVALUATION_RENDERER_MODULE !== renderer) ||
			git("rev-parse", "--show-toplevel") !== root || git("rev-parse", "HEAD") !== sha ||
			git("status", "--porcelain", "--untracked-files=all")) throw new Error();
		git("merge-base", "--is-ancestor", sha, "refs/remotes/origin/main");
		// Helm reads ignored files and follows symlinks. Bind its entire chart and the renderer to the approved tree.
		if (git("ls-files", "--others", "--", chartSource)) throw new Error();
		const files = git("ls-tree", "-rz", sha, "--", chartSource, ...rendererSources).split("\0").filter(Boolean);
		const contents = new Map<string, Buffer>();
		for (const entry of files) {
			const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/su.exec(entry);
			if (!match) throw new Error();
			const [, expected, path] = match;
			const file = join(root, path!);
			if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error();
			const bytes = readFileSync(file);
			const actual = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
			if (actual !== expected) throw new Error();
			contents.set(path!, bytes);
		}
		if (!rendererSources.every(path => contents.has(path)) || !contents.has(join(chartSource, "Chart.yaml"))) throw new Error();
		return { root, chart, renderer, sha, contents };
	} catch {
		throw new Error("DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID");
	}
}

/** Check the manual tools' approved checkout independently of the frozen App. */
export function requireProductionEvaluationInstallerSource(env: NodeJS.ProcessEnv = process.env) {
	const { chart, renderer, sha } = readProductionEvaluationInstallerSource(env);
	return { chart, renderer, sha };
}

type RenderedConfigurationSecret = {
	apiVersion?: string;
	kind?: string;
	metadata?: { name?: string; namespace?: string };
	type?: string;
	immutable?: boolean;
	data?: Record<string, string>;
};
type RenderedWorker = {
	spec?: { template?: { spec?: {
		containers?: Array<{ volumeMounts?: Array<{ name?: string; subPath?: string }> }>;
		volumes?: Array<{ name?: string; secret?: { secretName?: string } }>;
	} } };
};

function cachePlanWorkerConfiguration(documents: readonly (RenderedConfigurationSecret | null)[],
	worker: RenderedWorker, namespace: string) {
	const volumeName = "worker-configuration";
	const pod = worker.spec?.template?.spec;
	if (!pod?.containers?.some(container => container.volumeMounts?.some(mount =>
		mount.name === volumeName && mount.subPath === workerCompanion))) return;
	// The collector hashes mounted files, including Helm's generated publication configuration.
	const name = pod.volumes?.find(volume => volume.name === volumeName)?.secret?.secretName;
	const secrets = documents.filter(doc => doc?.apiVersion === "v1" && doc.kind === "Secret" &&
		doc.metadata?.name === name && (doc.metadata?.namespace ?? namespace) === namespace);
	const secret = secrets[0];
	if (!name || secrets.length !== 1 || secret?.type !== "Opaque" || secret.immutable !== true ||
		!secret.data?.[workerCompanion] || !secret.data["configuration.mjs"])
		throw new Error("CACHE_WORKER_CONFIGURATION_CHANGED");
	return secret.data;
}

/** The trusted installer must import this module from the private directory it prepared from Git. */
export function prepareProductionEvaluationInstallation(directory: string, env: NodeJS.ProcessEnv = process.env) {
	const sourceEnv = { ...env };
	const source = readProductionEvaluationInstallerSource(sourceEnv);
	const app = readInstallerPublicationApp(sourceEnv);
	const renderer = join(directory, "production-evaluation-input.ts");
	const chart = join(directory, "chart");
	try {
		const location = lstatSync(directory);
		const module = lstatSync(renderer);
		if (!location.isDirectory() || (location.mode & 0o077) !== 0 || realpathSync(directory) !== directory ||
			fileURLToPath(import.meta.url) !== renderer || !module.isFile() || (module.mode & 0o077) !== 0 ||
			!readFileSync(renderer).equals(source.contents.get(rendererSource)!)) throw new Error();
		mkdirSync(chart, { mode: 0o700 });
		for (const [path, bytes] of source.contents) {
			if (path === rendererSource) continue;
			const file = join(directory, path.slice(deploySource.length + 1));
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			writeFileSync(file, bytes, { flag: "wx", mode: 0o400 });
		}
		symlinkSync(join(source.root, "node_modules/yaml"), join(directory, "yaml"), "dir");
	} catch {
		throw new Error("DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID");
	}
	const requireUnchanged = () => {
		const tools = requireProductionEvaluationInstallerSource(sourceEnv);
		try {
			for (const path of rendererSources) {
				const file = join(directory, path.slice(deploySource.length + 1));
				const staged = lstatSync(file);
				if (!staged.isFile() || (staged.mode & 0o077) !== 0 ||
					!readFileSync(file).equals(source.contents.get(path)!)) throw new Error();
			}
		} catch {
			throw new Error("DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID");
		}
		if (!isDeepStrictEqual(readInstallerPublicationApp(sourceEnv), app))
			throw new Error("DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID");
		return tools;
	};
	return {
		chart,
		cachePlanWorkerConfiguration,
		renderValues(appRoot: string, args: readonly string[]) {
			requireUnchanged();
			return renderProductionInstallationValues(appRoot, args, { chart, renderer }, sourceEnv, requireUnchanged, app);
		},
		async renderSelectedValues(appRoot: string, input: Omit<ProductionValuesInputs, "root" | "release" | "workerCompanion">,
			options?: ProductionValuesOptions) {
			requireUnchanged();
			if (!app) throw new Error("DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID");
			const { renderSelectedProductionValues } = await import("./production-render-values.ts");
			const result = renderSelectedProductionValues({
				...input, root: appRoot, release: app.release as ProductionValuesInputs["release"], workerCompanion: app.bytes,
			}, options, { kubeconfig: sourceEnv.AGENT_INFRA_KUBECONFIG, env: sourceEnv });
			requireUnchanged();
			return result;
		},
		requireUnchanged,
	};
}

function readInstallerInput(reference: ProductionEvaluationReference, kubeconfig: string | undefined, env = process.env) {
	if (!kubeconfig) throw new Error("DEPLOY_EVALUATION_INPUT_UNAVAILABLE");
	return readProductionEvaluationInput(reference, (args, maxBuffer) => {
		const result = spawnSync("kubectl", ["--kubeconfig", kubeconfig, ...args], {
			env, encoding: "utf8", timeout: 35_000, maxBuffer, stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0 || result.error) throw new Error();
		return result.stdout;
	});
}

/** The existing installer and cache-plan renderers receive the same stdin protocol as Plan/Apply. */
function renderProductionInstallationValues(root: string, args: readonly string[],
	source: { chart: string; renderer: string }, env: NodeJS.ProcessEnv, requireUnchanged: () => void,
	app: ReturnType<typeof readInstallerPublicationApp>) {
	requireProductionEvaluationEnvironmentValues(root, !app?.bytes?.length);
	let reference: ProductionEvaluationReference | undefined;
	try {
		const manifest = JSON.parse(readFileSync(join(root, ".secrets/prod/secrets.json"), "utf8"));
		reference = productionEvaluationReference(manifest);
	} catch {
		throw new Error("DEPLOY_EVALUATION_REFERENCE_INVALID");
	}
	const input = reference && readInstallerInput(reference, env.AGENT_INFRA_KUBECONFIG, env);
	installerYamlEntry();
	const result = spawnSync(process.execPath, [join(root, "scripts/render-values.mjs"), ...args, "--env", "prod"], {
		env: { ...env, AGENT_INFRA_CHART_DIR: source.chart, AGENT_INFRA_EVALUATION_RENDERER_MODULE: source.renderer },
		input: input?.runtime, encoding: "utf8", timeout: 60_000, maxBuffer: 128 * 1024 * 1024,
		stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
	});
	requireUnchanged();
	try {
		if (result.status !== 0 || result.error) throw new Error();
		const values: unknown = JSON.parse(result.stdout);
		if (!object(values) || !isDeepStrictEqual(retainedEvaluationReference(values), reference)) throw new Error();
		const roles = object(values.configuration) ? [values.configuration.api, values.configuration.worker] : [];
		if (reference?.enabled) {
			const binding = Buffer.from(reference.bindingId).toString("base64");
			if (roles.length !== 2 || !roles.every(role => object(role) &&
				role[bindingFile] === binding && role[runtimeFile] === input?.runtime)) throw new Error();
		} else if (roles.some(role => object(role) && (Object.hasOwn(role, bindingFile) || Object.hasOwn(role, runtimeFile)))) throw new Error();
		if (!reference && hasUnapprovedEvaluationValues(values)) throw new Error();
		if (app && !isDeepStrictEqual(values.deploymentRelease, app.release)) throw new Error();
		const worker = roles[1];
		if (app?.bytes?.length) {
			if (!object(worker)) throw new Error();
			Object.assign(worker, productionPublicationWorkerValues(app.bytes).configuration.worker);
			return `${JSON.stringify(values)}\n`;
		}
		if (object(worker) && Object.hasOwn(worker, workerCompanion)) throw new Error();
	} catch {
		throw new Error("DEPLOY_EVALUATION_INSTALLER_RENDER_FAILED");
	}
	return result.stdout;
}

function readExecutorInput() {
	try {
		const buffer = Buffer.alloc(maxEncodedBytes + 1);
		let length = 0;
		while (length < buffer.length) {
			const count = readSync(0, buffer, length, buffer.length - length, null);
			if (!count) break;
			length += count;
		}
		return buffer.subarray(0, length).toString("utf8");
	} catch {
		throw new Error("DEPLOY_EVALUATION_INPUT_UNAVAILABLE");
	}
}

type RenderValues = {
	evaluationStorage?: { enabled: boolean; bindingId: string; runtimeSecretName: string };
	chartSecrets: { items: Record<string, { type?: string; keep?: boolean; data: Record<string, string> }> };
	configuration: { api: Record<string, string>; worker: Record<string, string> };
};

/** Called by the protected deployment and workload admission values renderer. */
export function renderProductionEvaluationStorage(values: RenderValues, manifest: unknown, laneNamespace: string,
	source: { executorStdin: true } | { executorRuntime: string } | { kubeconfig: string | undefined; env?: NodeJS.ProcessEnv }) {
	if (hasUnapprovedEvaluationValues(values)) throw new Error(legacyProductionEvaluationMaterial);
	const reference = productionEvaluationReference(manifest);
	if (reference && laneNamespace !== namespace) throw new Error("DEPLOY_EVALUATION_REFERENCE_INVALID");
	const worker = values.configuration?.worker;
	if (object(worker)) inlineProductionWorkerNetwork(worker);
	if (!reference) return;

	const { runtime } = "executorStdin" in source ? verifyInput(reference, readExecutorInput()) :
		"executorRuntime" in source ? verifyInput(reference, source.executorRuntime) :
		readInstallerInput(reference, source.kubeconfig, source.env);
	values.evaluationStorage = { enabled: reference.enabled, bindingId: reference.bindingId, runtimeSecretName };
	values.chartSecrets.items[runtimeSecretName] = { type: "Opaque", keep: true, data: { [runtimeKey]: runtime } };
	if (reference.enabled) {
		for (const role of [values.configuration.api, values.configuration.worker]) {
			role[bindingFile] = Buffer.from(reference.bindingId).toString("base64");
			role[runtimeFile] = runtime;
		}
	}
}

export function requireStagedProductionEvaluation(input: ReturnType<typeof readProductionEvaluationInput>, deployed: Partial<RenderValues> | undefined) {
	if (!input.receipt.enabled) return;
	const staged = deployed?.chartSecrets?.items?.[runtimeSecretName];
	if (deployed?.evaluationStorage?.bindingId !== input.receipt.bindingId ||
		deployed.evaluationStorage.runtimeSecretName !== runtimeSecretName || staged?.type !== "Opaque" ||
		staged.keep !== true || Object.keys(staged.data ?? {}).length !== 1 || staged.data[runtimeKey] !== input.runtime)
		throw new Error("DEPLOY_EVALUATION_STAGING_MISMATCH");
}

function productionEvalRenderedSecrets(manifest: string, releaseNamespace: string) {
	const { parseAllDocuments }: typeof import("yaml") = requireFromRenderer(evaluationYamlLocation());
	return parseAllDocuments(manifest, { logLevel: "silent" }).flatMap(doc => {
		if (doc.errors.length) throw new Error();
		const resource = doc.toJS();
		return resource?.kind === "Secret" && (resource.metadata?.namespace ?? releaseNamespace) === namespace ? [resource] : [];
	});
}

/** Preserve the private Helm consumer's manifest and redact the executor's evidence copy. */
export function redactProductionEvaluationManifest(manifest: string, releaseNamespace: string) {
	try {
		for (const secret of productionEvalRenderedSecrets(manifest, releaseNamespace)) {
			const runtime = secret.data?.[secret.metadata.name === runtimeSecretName ? runtimeKey : runtimeFile];
			if (typeof runtime === "string" && runtime) manifest = manifest.replaceAll(runtime, "[redacted]");
		}
		return manifest;
	} catch {
		throw new Error("DEPLOY_EVALUATION_RENDER_INVALID");
	}
}

export function requireProductionEvaluationRender(input: ReturnType<typeof readProductionEvaluationInput>, manifest: string, releaseNamespace: string) {
	try {
		const secrets = productionEvalRenderedSecrets(manifest, releaseNamespace);
		const staged = secrets.filter(secret => secret.metadata.name === runtimeSecretName);
		if (staged.length !== 1 || staged[0].type !== "Opaque" || staged[0].metadata.annotations?.["helm.sh/resource-policy"] !== "keep" ||
			Object.keys(staged[0].data).length !== 1 || staged[0].data[runtimeKey] !== input.runtime) throw new Error();
		const roles = secrets.filter(secret => Object.hasOwn(secret.data ?? {}, runtimeFile) || Object.hasOwn(secret.data ?? {}, bindingFile));
		if (!input.receipt.enabled && roles.length !== 0) throw new Error();
		if (input.receipt.enabled && (roles.length !== 2 || !["platform-api", "platform-worker"].every(role =>
			roles.some(secret => secret.metadata.labels?.["app.kubernetes.io/component"] === role &&
				secret.data[bindingFile] === Buffer.from(input.receipt.bindingId).toString("base64") &&
				secret.data[runtimeFile] === input.runtime)))) throw new Error();
	} catch {
		throw new Error("DEPLOY_EVALUATION_RENDER_INVALID");
	}
}

function retainedEvaluationReference(values: unknown) {
	if (values === null) return; // Helm can return null for an older revision without supplied values.
	if (!object(values)) throw new Error();
	const evaluation = values.evaluationStorage;
	const items = object(values.chartSecrets) && values.chartSecrets.items;
	const item = object(items) ? items[runtimeSecretName] : undefined;
	if (item === undefined) {
		if (evaluation === undefined ||
			(object(evaluation) && Object.keys(evaluation).length === 1 && evaluation.enabled === false)) return;
		throw new Error();
	}
	if (!object(evaluation) || Object.keys(evaluation).length !== 3 ||
		!object(item) || Object.keys(item).length !== 3 || item.type !== "Opaque" || item.keep !== true ||
		!object(item.data) || Object.keys(item.data).length !== 1 || typeof item.data[runtimeKey] !== "string" ||
		item.data[runtimeKey].length > maxEncodedBytes) throw new Error();
	const reference = productionEvaluationReference({
		items: {},
		evaluationStorageInput: { ...evaluation, namespace, sha256: digest(Buffer.from(item.data[runtimeKey], "base64")) },
	})!;
	verifyInput(reference, item.data[runtimeKey]);
	return reference;
}

function retainedEvaluationSecret(secret: Record<string, unknown>) {
	const { metadata, data } = secret;
	if (secret.apiVersion !== "v1" || secret.kind !== "Secret" || secret.type !== "Opaque" ||
		(secret.immutable !== undefined && secret.immutable !== false) || Object.hasOwn(secret, "stringData") ||
		!object(metadata) || metadata.name !== runtimeSecretName || metadata.namespace !== namespace ||
		metadata.ownerReferences !== undefined ||
		!object(metadata.labels) || metadata.labels["app.kubernetes.io/name"] !== namespace ||
		metadata.labels["app.kubernetes.io/managed-by"] !== "Helm" ||
		!object(metadata.annotations) || metadata.annotations["helm.sh/resource-policy"] !== "keep" ||
		!object(data) || Object.keys(data).length !== 1 || typeof data[runtimeKey] !== "string" ||
		data[runtimeKey].length > maxEncodedBytes) throw new Error();
	const releaseName = metadata.annotations["meta.helm.sh/release-name"];
	const releaseNamespace = metadata.annotations["meta.helm.sh/release-namespace"];
	if ((releaseName !== undefined && releaseName !== namespace) ||
		(releaseNamespace !== undefined && releaseNamespace !== namespace && releaseNamespace !== historyNamespace)) throw new Error();
	return { runtime: data[runtimeKey], releaseName, releaseNamespace };
}

/** Project only the exact Eval Secret from the target or from one revision's stored values and manifest. */
export function requireProductionEvaluationSecret(documents: unknown[],
	source: { approvedManifest: unknown } | { retainedValues: unknown }) {
	try {
		const reference = "approvedManifest" in source ? productionEvaluationReference(source.approvedManifest) :
			retainedEvaluationReference(source.retainedValues);
		const named: Record<string, unknown>[] = [];
		for (const document of documents) {
			if (!object(document) || document.kind !== "Secret" || !object(document.metadata)) continue;
			const key = document.metadata.name;
			if (key === runtimeSecretName) named.push(document);
			else if (typeof key === "string" && object(document.data) && isLegacyProductionEvaluationRuntime(key, document.data[runtimeKey]))
				throw new Error();
		}
		if (!reference && named.length === 0) return;
		if (!reference || named.length !== 1) throw new Error();
		const secret = retainedEvaluationSecret(named[0]!);
		verifyInput(reference, secret.runtime);
		return { key: runtimeSecretName, type: "Opaque", immutable: false, keep: true, sha256: reference.sha256 } as const;
	} catch {
		throw new Error("DEPLOY_EVALUATION_SECRET_CONTRACT_INVALID");
	}
}

/** Check an existing named Secret against the target and retained contracts before installing the grant. */
export function requireProductionEvaluationLiveSecret(document: unknown, contracts: ReadonlyArray<{ sha256: string }>) {
	if (document === undefined) return;
	try {
		if (!object(document)) throw new Error();
		const { runtime, releaseName, releaseNamespace } = retainedEvaluationSecret(document);
		const bytes = Buffer.from(runtime, "base64");
		const sha256 = digest(bytes);
		if (runtime !== bytes.toString("base64") || !contracts.some(contract => contract.sha256 === sha256) ||
			releaseName !== namespace || releaseNamespace === undefined) throw new Error();
	} catch {
		throw new Error("DEPLOY_EVALUATION_SECRET_MOVED");
	}
}
