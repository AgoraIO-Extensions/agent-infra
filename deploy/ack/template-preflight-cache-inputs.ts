import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WorkloadResourceConfigurationV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import type { projectProductionMeasurement, readProductionPreflightProtection } from "./production-template-measurement.ts";
import { isProductionPreflightWorkflow, resolveProductionPreflightCapacitySource, verifyProductionPreflightApp } from "./production-preflight-source.ts";
import type { parseTemplateModelBindings } from "./retained-capacity.ts";
import type * as Sdk from "./retained-sdk-capacity.ts";
import { productionPreflightImageInputs } from "./template-preflight-image-inputs.ts";
import type * as Capacity from "./workload-capacity.ts";

export const drivers = { codex: "codex", claude: "claude", opencode: "acp", pi: "pi" };
export const protocol = (id: TemplateId) => id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1";
export type TemplateId = keyof typeof drivers;
export const templateIds = Object.keys(drivers) as TemplateId[];
export type Binding = ReturnType<typeof parseTemplateModelBindings>[number];
type Compute = { agent: "eci" | "acs"; session: "eci" | "acs" };
type Policy = WorkloadResourceConfigurationV1 & { storageSize?: string; storageClassName?: string };
type ReleaseBinding = NonNullable<Parameters<typeof Sdk.retainedSdkCapacityPlan>[0]["releaseBinding"]>;
export type SdkTarget = Parameters<typeof Sdk.hasRetainedSdkCapacity>[0];
type LegacyTarget = {
	binding: Binding; policy: Policy; resourceConfigurationHash: string; releaseBinding?: ReleaseBinding;
	sessionCompute?: "eci" | "acs"; compute?: undefined; sourceSha?: undefined;
};
export type CapacityTarget = LegacyTarget | SdkTarget;
type SdkPlan = NonNullable<ReturnType<typeof Sdk.retainedSdkCapacityPlan>>;
type Projection = Parameters<typeof projectProductionMeasurement>;
type ProjectedJob = Omit<Projection[0], "outputDirectory" | "runtimeConfigVersion" | "modelOptionId" | "reasoningLevel"> &
	Partial<Pick<Projection[0], "runtimeConfigVersion" | "modelOptionId" | "reasoningLevel">>;
type Tool = {
	productionPreflightProtocolVersion: 1;
	projectProductionMeasurement(job: ProjectedJob, target: Projection[1], policy: Projection[2], agent?: Projection[3]):
		ReturnType<typeof projectProductionMeasurement>;
	readProductionPreflightProtection: typeof readProductionPreflightProtection;
};
type JobPreparation = {
	selectDeployedTemplatePreflightPolicy(input: {
		templateId: string; imageDigest: string; compute: Compute; releaseBinding: ReleaseBinding | undefined;
		workerBindings: Binding[]; policy: Policy;
	}): { fields: Record<string, unknown> & { sessionRuntimePlacement?: Policy["sessionRuntimePlacement"] }; resourceConfigurationHash: string };
	prepareDeployedTemplatePreflightJob: unknown;
	runDeployedTemplatePreflightJob?: unknown;
	templatePreflightJobCapacityPolicy: (job: Record<string, unknown>) => Parameters<typeof projectProductionMeasurement>[2];
};
type Deployment = {
	environmentLane(root: string, env: string): {
		namespace: string; source: { sha: string }; cluster: { kubeSystemUid: string }; images?: { pullPrefix?: string };
	};
	releaseManifest(root: string, name: string): {
		commitSha: string; images: Record<TemplateId, { repository: string; digest: string }>;
	};
	deploymentTools(env: string, source: string): { worktree: string; toolsSha: string };
	imageConfigurationDirectory(secrets: string, source: string): string | undefined;
	imageConfigurationModule(secrets: string, role: string, release: string | undefined, env: string): string;
	deploymentRelease(): Parameters<typeof Sdk.retainedSdkCapacityPlan>[0]["release"];
};
type Placement = {
	renderedCodexAcsPlacementV1(rendered: string, namespace: string): Compute | undefined;
	admittedSessionComputes?(documents: object[], namespace: string): readonly string[] | undefined;
};
type Settings = {
	schemaVersion: number; retainedConcurrency?: number;
	templates: Record<TemplateId, {
		configurationRevision: string; modelId: string; modelOptionId?: string; reasoningLevel?: string; runtimeConfigVersion?: string;
	}>;
	approvedRelayOrigin: string; expectedNodePrefix: string; expectedReply: string; placement?: unknown;
};

export const fail = (code = "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE"): never => { throw new Error(code); };
const shaPattern = /^[a-f0-9]{40}$/u;
const toolDrift = "PREFLIGHT_PROTECTED_TOOL_DRIFT";
const dispatchRoot = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const importFile = <T>(path: string): Promise<T> => import(pathToFileURL(path).href);
const git = (root: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", "-C", root, ...args], {
	encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
}).trim();

function protectedDispatch(root: string, tree: string, sha: string) {
	const drift = toolDrift;
	if (!isAbsolute(root) || !shaPattern.test(tree) || !shaPattern.test(sha)) return fail(drift);
	const canonical = realpathSync(root);
	const read = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "--no-optional-locks", "-C", canonical,
		"-c", "core.autocrlf=false", "-c", "core.filemode=true", ...args], {
		encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024,
	});
	// The protected codeload workspace has a populated index and a verified tree, but no HEAD.
	if (realpathSync(read("rev-parse", "--show-toplevel").trimEnd()) !== canonical ||
		read("diff-index", "--cached", "--name-only", "--ignore-submodules=none", tree, "--") ||
		read("diff-files", "--name-only", "--ignore-submodules=none", "--") ||
		read("ls-files", "--others", "--exclude-standard", "-z")) return fail(drift);
	const indexed = read("ls-files", "-v", "-z").split("\0").filter(Boolean);
	if (indexed.some(item => !item.startsWith("H "))) return fail(drift);
	const tracked = new Set(indexed.map(item => item.slice(2)));
	return (file: string, required = true) => {
		const path = join(canonical, file);
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!required && !info && !tracked.has(file)) return;
		if (!tracked.has(file) || !info?.isFile() || realpathSync(path) !== path) return fail(drift);
		return path;
	};
}

async function productionCapacityDispatch(required: boolean) {
	const env = process.env;
	const workspace = env.GITHUB_WORKSPACE;
	const localProductionPhase = env.AGENT_INFRA_PRODUCTION_PHASE !== undefined &&
		(env.GITHUB_WORKFLOW_REF !== undefined || env.GITHUB_WORKFLOW_SHA !== undefined ||
			(workspace !== undefined && existsSync(workspace) && realpathSync(workspace) === dispatchRoot));
	if (!required && !isProductionPreflightWorkflow(env) && !localProductionPhase) return;
	const read = () => {
		try {
			const source = resolveProductionPreflightCapacitySource();
			if (source.root !== dispatchRoot) return fail(toolDrift);
			return source;
		} catch { return fail(toolDrift); }
	};
	const selected = read();
	const verifyCurrent = () => {
		const { root, sha, tree, capacity } = read();
		if (root !== selected.root || sha !== selected.sha || tree !== selected.tree || capacity !== selected.capacity) return fail(toolDrift);
	};
	try {
		const { validateCapacityBindings } = await importFile<typeof Capacity>(selected.capacity);
		if (typeof validateCapacityBindings !== "function") return fail(toolDrift);
		verifyCurrent();
		return { ...selected, validateCapacityBindings, verifyCurrent };
	} catch { return fail(toolDrift); }
}

export function parseCacheJson(bytes: Buffer) {
	try { return JSON.parse(bytes.toString("utf8")); }
	catch { throw new SyntaxError("DEPLOYMENT_JSON_INVALID"); }
}

/** Resolve the existing deployment inputs and selected App helpers before reading cache evidence. */
export async function readCacheInputs(root: string, environment: string, rendered?: string, { requireDispatch = false } = {}) {
	if (!isAbsolute(root) || !/^[a-z][a-z0-9-]{0,30}$/u.test(environment)) fail();
	const capacityDispatch = environment === "prod" ? await productionCapacityDispatch(requireDispatch) : undefined;
	const deployment = await importFile<Deployment>(join(root, "scripts/deployment-release.mjs"));
	const lane = deployment.environmentLane(root, environment);
	const sourceSha = lane.source.sha;
	const { namespace } = lane;
	const secrets = join(root, ".secrets", environment);
	const capacityPath = join(secrets, "config", "worker", "session-capacity.json");
	const capacityBytes = readFileSync(capacityPath);
	const capacity = parseCacheJson(capacityBytes);
	const installation = parseCacheJson(readFileSync(join(secrets, "material", "installation.json")));
	const productionImages = environment === "prod" ? productionPreflightImageInputs(secrets, sourceSha) : undefined;
	const imageDirectory = productionImages ? productionImages.imageDirectory : deployment.imageConfigurationDirectory(secrets, sourceSha);
	const templatesManifest = deployment.releaseManifest(root, "templates-amd64");
	const { worktree, toolsSha } = deployment.deploymentTools(environment, sourceSha);
	const catalog = join(worktree, "packages/model-catalog/dist/index.mjs");
	if (!capacityDispatch && (!isAbsolute(worktree) || !shaPattern.test(toolsSha) || git(worktree, "rev-parse", "HEAD") !== toolsSha ||
		git(worktree, "status", "--porcelain", "--untracked-files=all") ||
		!existsSync(catalog))) fail();
	const verifyApp = () => {
		try {
			const selected = deployment.deploymentTools(environment, sourceSha);
			if (selected.worktree !== worktree || selected.toolsSha !== toolsSha) throw new Error();
			verifyProductionPreflightApp(worktree, toolsSha, process.env.AGENT_INFRA_SOURCE_WORKTREE);
			// The App's built catalog is ignored by Git. Check it at each protected source boundary.
			if (!lstatSync(catalog).isFile()) throw new Error();
		} catch { return fail("PREFLIGHT_SOURCE_INVALID"); }
	};
	const verifyCapacitySource = capacityDispatch && (() => {
		capacityDispatch.verifyCurrent();
		verifyApp();
	});
	verifyCapacitySource?.();
	if (templatesManifest.commitSha !== sourceSha || !installation.namespaceUid || !installation.installationId ||
		!lane.cluster.kubeSystemUid || !namespace || capacity.schemaVersion !== 1) fail();
	const context = { sourceCommit: sourceSha, clusterUid: lane.cluster.kubeSystemUid, namespace,
		namespaceUid: installation.namespaceUid as string, installationId: installation.installationId as string };
	const upstream = <T>(file: string) => importFile<T>(join(worktree, file));
	const requireFromApp = createRequire(join(worktree, "package.json"));
	const capacityTools = await upstream<typeof Capacity>("deploy/ack/workload-capacity.ts");
	if (typeof capacityTools.validateCapacityBindings !== "function") fail("PREFLIGHT_APP_CAPACITY_UNSUPPORTED");
	const validateCapacityBindings = capacityDispatch?.validateCapacityBindings ?? capacityTools.validateCapacityBindings;
	const manifest = rendered ? readFileSync(rendered, "utf8") : undefined;
	let compute: Compute | undefined;
	let sdkFile: string | undefined;
	const executor = process.env.GITHUB_WORKSPACE ?? "";
	const tree = process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE ?? "";
	const protectedFile = capacityDispatch?.file;
	const executorFile = protectedFile ? (file: string, required = true) => {
		try { return protectedFile(file, required); }
		catch { return fail(toolDrift); }
	} :
		(environment === "prod" && tree ? protectedDispatch(executor, tree, process.env.GITHUB_SHA ?? "") : undefined);
	const measurement = executorFile?.("deploy/ack/production-template-measurement.ts", Boolean(capacityDispatch));
	const runner = executorFile?.("deploy/ack/template-model-preflight.mjs", false);
	if (measurement && !runner) fail("PREFLIGHT_PROTECTED_TOOL_DRIFT");
	if (manifest !== undefined) {
		const { templatePlacement } = await importFile<{ templatePlacement(worktree: string): Promise<Placement> }>(
			join(root, "scripts/template-placement.mjs"));
		const placement = await templatePlacement(worktree);
		compute = placement.renderedCodexAcsPlacementV1(manifest, namespace);
		if (environment === "prod" && compute?.agent !== "acs" && placement.admittedSessionComputes) {
			const { parseAllDocuments }: typeof import("yaml") = requireFromApp("yaml");
			const documents = parseAllDocuments(manifest).map(document => {
				if (document.errors.length) fail();
				return document.toJSON();
			}).filter(doc => doc?.kind);
			if (placement.admittedSessionComputes(documents, namespace)?.length === 2) {
				sdkFile = executorFile?.("deploy/ack/retained-sdk-capacity.ts") ?? fail("SESSION_RECOVERY_EXECUTOR_UNAVAILABLE");
			}
		}
	}
	if (sdkFile && (process.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE || process.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE)) {
		if (!measurement) fail("PREFLIGHT_PROTECTED_PLAN_DRIFT");
		executorFile?.("deploy/ack/preflight-attempts.ts");
		executorFile?.("deploy/ack/private-input.ts");
	}
	const tool = measurement ? await importFile<Tool>(measurement) : undefined;
	if (tool && (tool.productionPreflightProtocolVersion !== 1 || typeof tool.projectProductionMeasurement !== "function" ||
		typeof tool.readProductionPreflightProtection !== "function")) fail("PREFLIGHT_PROTECTED_TOOL_DRIFT");
	const sdk = sdkFile ? await importFile<typeof Sdk>(sdkFile) : undefined;
	const jobPreparation = compute || tool ? await upstream<JobPreparation>("deploy/ack/template-model-preflight.mjs") : undefined;
	if (jobPreparation && (typeof jobPreparation.selectDeployedTemplatePreflightPolicy !== "function" ||
		typeof jobPreparation.prepareDeployedTemplatePreflightJob !== "function" ||
		(environment !== "prod" && typeof jobPreparation.runDeployedTemplatePreflightJob !== "function"))) fail();
	if (tool && typeof jobPreparation?.templatePreflightJobCapacityPolicy !== "function") fail();
	const policy: Policy = {
		...(compute?.session === "acs" && { sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } }),
		resourceProfileRef: capacity.resourceProfileRef, resources: capacity.resources,
		storageSize: capacity.storageSize, storageClassName: capacity.storageClassName,
		...(capacity.codexSessionExecutor === undefined ? {} : { codexSessionExecutor: capacity.codexSessionExecutor }),
		...(capacity.workspaceSnapshotEgress === undefined ? {} : { workspaceSnapshotEgress: capacity.workspaceSnapshotEgress }),
	};
	const ids: TemplateId[] = compute ? ["codex"] : templateIds;
	const { pullRepository } = await importFile<{ pullRepository(lane: unknown, repository: string): string }>(join(root, "scripts/image-registry.mjs"));
	const repositories = Object.fromEntries(Object.entries(templatesManifest.images).map(([id, image]) => [id, pullRepository(lane, image.repository)]));
	const module = (role: "worker" | "api") => productionImages
		? productionImages.readModule(role)
		: deployment.imageConfigurationModule(secrets, role, imageDirectory, environment);
	const { parseTemplateModelBindings } = await import("./retained-capacity.ts");
	const workerBindings = parseTemplateModelBindings(module("worker"), repositories, compute ? "codex" : undefined);
	const api = () => apiTemplateBindings(module("api"), ids, requireFromApp("typescript"));
	const settings = (protectedMeasurement = false): Settings => {
		const value = parseCacheJson(readFileSync(join(root, "environments", environment, "template-preflight.json")));
		const concurrency = value.retainedConcurrency;
		if (protectedMeasurement && (value.schemaVersion !== 1 || (concurrency !== undefined &&
			(!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4)))) fail();
		const bindings = api();
		for (const id of ids) {
			const binding = bindings.get(id);
			const digest = templatesManifest.images[id].digest;
			if (!binding || !value.templates?.[id] || binding.configurationRevision !== value.templates[id].configurationRevision ||
				binding.imageDigest !== digest || binding.transport !== workerBindings.find(row => row.templateId === id && row.imageDigest === digest)?.transport) fail();
		}
		return value;
	};
	const resources = await upstream<typeof import("../../packages/platform-core/src/workload-resource-configuration.ts")>(
		"packages/platform-core/src/workload-resource-configuration.ts");
	const resourceConfigurationHash = resources.workloadResourceConfigurationHashV1(policy);
	const releaseBindings = compute || sdk ? api() : undefined;
	const targets: LegacyTarget[] = workerBindings.map(binding => {
		if (!compute) return { binding, policy, resourceConfigurationHash };
		const releaseBinding = releaseBindings?.get(binding.templateId);
		const selected = jobPreparation!.selectDeployedTemplatePreflightPolicy({
			templateId: binding.templateId, imageDigest: binding.imageDigest, compute, releaseBinding, workerBindings, policy,
		});
		const sessionRuntimePlacement = selected.fields.sessionRuntimePlacement;
		return { binding, policy: { ...policy, sessionRuntimePlacement }, releaseBinding, resourceConfigurationHash: selected.resourceConfigurationHash,
			sessionCompute: sessionRuntimePlacement?.compute ?? "eci" };
	});
	let current: CapacityTarget[] = ids.map(id => targets.find(({ binding }) =>
		binding.templateId === id && binding.imageDigest === templatesManifest.images[id].digest) ?? fail("PREFLIGHT_TEMPLATE_BINDING_INVALID"));
	let retained: CapacityTarget[] = targets.filter(target => !current.includes(target));
	if (compute) {
		const policies = capacityTools.retainedTemplateCapacityPolicies(retained.map(({ binding }) => binding),
			current.map(({ binding }) => binding), { ...policy, sourceSha }, compute);
		for (const target of retained) target.policy = policies.get(target.binding.imageDigest) ?? target.policy;
	}
	let sdkPlan: SdkPlan | undefined;
	if (sdk && manifest) {
		// #5530: read the selected deployment repository's registry inputs.
		const { registryAdmissionInputs } = await importFile<{ registryAdmissionInputs(root: string, env: string):
			Parameters<typeof Sdk.retainedSdkCapacityPlan>[0]["registry"] }>(join(root, "scripts/standard-template-registry-gate.mjs"));
		sdkPlan = sdk.retainedSdkCapacityPlan({ manifest, namespace, release: deployment.deploymentRelease(),
			releaseBinding: releaseBindings?.get("codex") ?? fail(), workerBindings, registry: registryAdmissionInputs(root, environment),
			declaration: capacityBytes }) ?? fail("SESSION_RECOVERY_MEASUREMENT_UNAVAILABLE");
		current = current.map(target => target.binding.templateId === "codex" ? sdkPlan!.current : target);
		retained = [...retained.filter(({ binding }) => binding.templateId !== "codex" || binding.transport !== "paseo-sdk-pod"), ...sdkPlan.retained];
	}
	verifyCapacitySource?.();
	return { sourceSha, context, secrets, imageDirectory, capacity, capacityBytes, policy, templatesManifest, ids, worktree,
		executorFile, tool, compute, sdk, sdkPlan, jobPreparation, settings, upstream, capacityTools,
		validateCapacityBindings, verifyCapacitySource, workerBindings, current, retained };
}

export type CacheInputs = Awaited<ReturnType<typeof readCacheInputs>>;

/** Read registered literal configuration fields without evaluating the API module. */
function apiTemplateBindings(text: string, ids: TemplateId[], ts: typeof import("typescript")) {
	const file = ts.createSourceFile("configuration.mjs", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
	const invalid = () => fail("PREFLIGHT_API_TEMPLATE_BINDING_INVALID");
	if ((file as typeof file & { parseDiagnostics: unknown[] }).parseDiagnostics.length) invalid();
	const declarations = file.statements.filter((statement): statement is import("typescript").VariableStatement => ts.isVariableStatement(statement) &&
		(statement.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
		statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) === true)
		.flatMap(statement => [...statement.declarationList.declarations])
		.filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === "apiInput");
	if (declarations.length !== 1) invalid();
	type Expression = import("typescript").Expression;
	function property(object: Expression | undefined, name: string) {
		if (!object || !ts.isObjectLiteralExpression(object)) return invalid();
		let value: Expression | undefined;
		for (const entry of object.properties) {
			if (!entry.name || !(ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name))) return invalid();
			if (entry.name.text !== name) continue;
			if (value || !ts.isPropertyAssignment(entry)) return invalid();
			value = entry.initializer;
		}
		return value;
	}
	function literal(object: Expression | undefined, name: string, optional = false) {
		const value = property(object, name);
		if (!value && optional) return;
		if (!value || !ts.isStringLiteral(value)) return invalid();
		return value.text;
	}
	const templates = property(declarations[0]!.initializer, "templates");
	if (!templates || !ts.isArrayLiteralExpression(templates)) return invalid();
	const bindings = new Map<string, ReleaseBinding & { configurationRevision: string }>();
	for (const template of templates.elements) {
		const templateId = literal(template, "templateId")!;
		if (!ids.includes(templateId as TemplateId)) continue;
		const binding = property(template, "modelBinding");
		const imageDigest = literal(template, "imageDigest")!;
		if (bindings.has(templateId) || literal(binding, "templateId") !== templateId || literal(binding, "imageDigest") !== imageDigest)
			invalid();
		bindings.set(templateId, { templateId, imageDigest, configurationRevision: literal(template, "configurationRevision")!,
			driver: literal(binding, "driver", true)!, protocol: literal(binding, "protocol", true)!, transport: literal(binding, "transport", true) });
	}
	return bindings;
}

/** Read only regular results at the paths recorded for this release. */
export function cacheResultReader(secrets: string) {
	const root = realpathSync(secrets);
	return (file: string) => {
		const location = relative(secrets, file);
		if (location.startsWith("..") || relative(root, realpathSync(file)) !== location || !lstatSync(file).isFile())
			throw new Error("PREFLIGHT_RESULT_FILE_INVALID");
		return readFileSync(file);
	};
}
