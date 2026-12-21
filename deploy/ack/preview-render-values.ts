import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { paseoStdioBindingFile } from "./preflight-results.ts";
import { privateBytes } from "./private-input.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { installedManifestImages } from "./preview-release.ts";
import { matchesInstalledPreviewSlot, matchesPreviewCandidateInstallation, previewSlot } from "./preview-slot.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";
import { inlineWorkerNetworkCapacity } from "./production-evaluation-input.ts";

const templateIds = ["codex", "claude", "opencode", "pi"];
const roles = ["api", "worker"] as const;
const validationFiles = {
	api: templateIds.map(id => "template-validation-" + id + ".json"),
	worker: ["execution-capacity-profiles.json"],
};
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;
const imageNames = {
	WORKER: "platform-worker", RUNTIME_HOST: "agent-runtime-host", CODEX: "agent-runtime-codex",
	CLAUDE: "agent-runtime-claude", OPENCODE: "agent-runtime-opencode", PI: "agent-runtime-pi",
};

function renderPath(base: string, relative: string) {
	assert(typeof relative === "string" && relative.split("/").every(part => safeName.test(part)), "PREVIEW_RENDER_PATH_INVALID");
	const resolved = join(base, relative);
	try {
		assert(realpathSync(resolved) === resolved && resolved.startsWith(base + sep));
	} catch {
		throw new Error("PREVIEW_RENDER_PATH_INVALID");
	}
	return resolved;
}

export async function readPreviewInput(base: string, file: string) {
	const path = renderPath(base, file);
	try { return await privateBytes(path); }
	catch { throw new Error("PREVIEW_RENDER_PATH_INVALID"); }
}

function json<T = any>(bytes: Buffer | string): T {
	try {
		const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return JSON.parse(text) as T;
	} catch { throw new Error("PREVIEW_RENDER_JSON_INVALID"); }
}

async function directory<T>(base: string, path: string, parse: (file: string, bytes: Buffer) => T) {
	if (!existsSync(join(base, path))) return {};
	return Object.fromEntries(await Promise.all(
		readdirSync(renderPath(base, path)).sort().filter(name => !name.startsWith("."))
			.map(async name => [name, parse(name, await readPreviewInput(base, path + "/" + name))]),
	));
}

function singleAgentTarget(record: any, source: string, digests: Map<string, string>) {
	const invalid = "PREVIEW_RENDER_PUBLICATION_INVALID";
	const keys = (value: any, expected: string) => value && Object.keys(value).sort().join(",") === expected;
	const text = (value: unknown, limit: number): value is string => typeof value === "string" && value.isWellFormed() &&
		value.length > 0 && !value.includes("\0") && Buffer.byteLength(value) <= limit;
	assert(keys(record, "binding,sourceSha") && /^[a-f0-9]{40}$/u.test(record.sourceSha), invalid);
	if (record.sourceSha !== source) return;
	const { binding } = record;
	const target = binding?.target;
	assert(keys(target, "agentId,expectedConfigurationRevision,expectedImageDigest,releaseId,schemaVersion,targetImageDigest,templateId") &&
		target.schemaVersion === 1 && text(target.releaseId, 128) && /^[A-Za-z0-9._~-]+$/u.test(target.releaseId) &&
		text(target.agentId, 1024) && templateIds.includes(target.templateId) &&
		Number.isSafeInteger(target.expectedConfigurationRevision) && target.expectedConfigurationRevision > 0 &&
		digestPattern.test(target.expectedImageDigest) && target.expectedImageDigest !== target.targetImageDigest &&
		digests.get("agent-runtime-" + target.templateId) === target.targetImageDigest, invalid);
	assert(binding.schemaVersion === 1 && text(binding.revision, 1024) &&
		Array.isArray(binding.operatorIds) && binding.operatorIds.length === 1 && uuid.test(binding.operatorIds[0]) &&
		Object.keys(binding).every(key => ["schemaVersion", "revision", "target", "operatorIds", "expiresAt"].includes(key)) &&
		(binding.expiresAt === undefined || /^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(binding.expiresAt) &&
			Number.isFinite(Date.parse(binding.expiresAt))), invalid);
	return target;
}

type Release = { source?: { repository?: string; sha?: string; previewSlot?: string; releaseRun?: number; attempt?: number }; manifests?: unknown };
type RenderOptions = { pending?: boolean; beforeNamespaceBinding?: boolean; allowMissingNonCodex?: boolean; expectedUid?: string; candidateBinding?: string; candidateAdoptionToken?: string; paseoStdioBinding?: string; paseoStdioWriter?: { runId: string; attempt: string }; expiredCandidateScopeSha256?: string };

export async function previewImagePullContext(slot: PreviewInstallationSlot, release: Release) {
	const selected = previewSlot(slot.id);
	const source = release?.source;
	assert(source?.repository === "AgoraIO-Extensions/agent-infra" && source.sha &&
		/^[a-f0-9]{40}$/u.test(source.sha) && matchesInstalledPreviewSlot(source.previewSlot, selected), "PREVIEW_RENDER_SOURCE_INVALID");
	const sourceSha = source.sha;
	const root = realpathSync(slot.laneRoot);
	const environment = join(root, "environments", selected);
	await readPreviewInput(environment, "lane.json");
	const lane = loadPreviewLane(slot);
	const { scope, prefix, registry } = previewReleasePullContext(lane, selected, source.previewSlot);
	const rows = installedManifestImages(release.manifests, sourceSha);
	const digests = new Map(rows.map(image => [image.name, image.digest]));
	const reference = (name: string) => prefix + "/" + name + "@" + digests.get(name);
	return { selected, sourceSha, scope, lane, root, environment, prefix, registry, rows, digests, reference };
}

export function projectPreviewRoleConfiguration(
	text: string,
	role: typeof roles[number],
	tokens: Readonly<Record<string, string>>,
	scope: string,
	digests: ReadonlyMap<string, string>,
) {
	const transport = "/*@@IMAGE_CODEX_TRANSPORT@@*/";
	assert(role === "api" || !text.includes(transport), "PREVIEW_RENDER_BINDING_INVALID");
	const result = projectPreviewPlacementTokens(text, tokens).replaceAll(transport, "").replaceAll("/*@@IMAGE_BINDINGS@@*/", "")
		.replaceAll("@@IMAGE_PREVIEW_PATH@@", scope)
		.replaceAll("@@IMAGE_REGISTRY_ENDPOINT@@", "https://ghcr.io")
		.replaceAll("@@IMAGE_REGISTRY_PREFIX@@", "ghcr.io")
		.replace(/@@IMAGE_(CODEX|CLAUDE|OPENCODE|PI|WORKER|RUNTIME_HOST)_DIGEST@@/gu, (_, name: keyof typeof imageNames) => {
			const digest = digests.get(imageNames[name]);
			assert(digest, "PREVIEW_RENDER_BINDING_INVALID");
			return digest;
		});
	assert(!result.includes("@@IMAGE_") && !result.includes("@@AGENT_INFRA_"), "PREVIEW_RENDER_BINDING_INVALID");
	return result;
}

export function projectPreviewPlacementTokens(text: string, tokens: Readonly<Record<string, string>>) {
	const result = text.replace(/@@(AGENT_INFRA_[A-Z_]+)@@/gu, (_, name) => {
		assert(Object.hasOwn(tokens, name) && tokens[name], "PREVIEW_RENDER_BINDING_INVALID");
		return tokens[name]!;
	});
	assert(!result.includes("@@AGENT_INFRA_"), "PREVIEW_RENDER_BINDING_INVALID");
	return result;
}

export function inlinePreviewWorkerNetwork(network: string, readCapacity: () => unknown) {
	return inlineWorkerNetworkCapacity(network, readCapacity, "PREVIEW_RENDER_NETWORK_INVALID");
}

export async function previewClaudePaseoCandidate(
	raw: unknown, input: { slot: string; clusterUid: string; namespace: string; installationId?: string; namespaceUid?: string;
		source: string; releaseRun?: number; attempt?: number; imageDigest?: string }, now = Date.now(),
) {
	if (raw === null || typeof raw !== "object" || !Object.hasOwn(raw, "claudePaseo")) return undefined;
	const { BrowserReleaseCandidateV1Schema } = await import("../../packages/contracts/src/runtime/browser-release-adoption.ts");
	const invalid = "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID";
	const parsed = BrowserReleaseCandidateV1Schema.safeParse(raw);
	assert(parsed.success && parsed.data.claudePaseo, invalid);
	const scope = parsed.data;
	const target = parsed.data.claudePaseo;
	assert(scope.namespace === input.namespace && scope.source === input.source && scope.validUntil > now &&
		matchesPreviewCandidateInstallation(target, input) && scope.releaseRun === input.releaseRun && scope.attempt === input.attempt &&
		target.imageDigest === input.imageDigest && new Set(scope.userIds).size === scope.userIds.length, invalid);
	return { ...scope, claudePaseo: target };
}

export async function previewClaudePaseoDeclarationVerifier() {
	const { BrowserCapabilityDeclarationV1Schema } = await import("../../packages/contracts/src/runtime/browser-capability.ts");
	return (value: unknown, expected: string) => {
		const declaration = BrowserCapabilityDeclarationV1Schema.safeParse(JSON.parse(typeof value === "string" && value ? value : "null"));
		assert(declaration.success && createHash("sha256").update(JSON.stringify(declaration.data)).digest("hex") === expected,
			"PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
	};
}

export async function readExpiredPreviewClaudePaseoScope(bytes: Buffer) {
	const raw = json(bytes);
	if (raw === null || typeof raw !== "object" || !Object.hasOwn(raw, "claudePaseo")) return;
	const { BrowserReleaseCandidateV1Schema } = await import("../../packages/contracts/src/runtime/browser-release-adoption.ts");
	const parsed = BrowserReleaseCandidateV1Schema.safeParse(raw);
	assert(parsed.success && parsed.data.claudePaseo, "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
	if (parsed.data.validUntil <= Date.now())
		return createHash("sha256").update(bytes).digest("hex");
}

export async function readPreviewClaudePaseoCandidate(slot: PreviewInstallationSlot, release: Release, expectedUid?: string) {
	const { selected, sourceSha, lane, root, environment, digests } = await previewImagePullContext(slot, release);
	const secrets = join(root, ".secrets", selected);
	const scopePath = "config/worker/browser-conformance-candidate.json";
	if (!existsSync(join(secrets, scopePath))) return undefined;
	const installed = json(await readPreviewInput(secrets, "material/installation.json"));
	const candidate = await previewClaudePaseoCandidate(json(await readPreviewInput(secrets, scopePath)), {
		slot: selected, clusterUid: lane.cluster.kubeSystemUid, namespace: lane.namespace,
		installationId: installed.installationId, namespaceUid: installed.namespaceUid, source: sourceSha,
		releaseRun: release.source?.releaseRun, attempt: release.source?.attempt, imageDigest: digests.get("agent-runtime-claude"),
	});
	if (candidate) assert(installed.environment === selected && installed.namespace === lane.namespace &&
		(!expectedUid || expectedUid === installed.namespaceUid) &&
		!existsSync(join(environment, "operator/single-agent-template-release.json")), "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
	return candidate;
}

export const previewPaseoStdioSelectionPath = "operator/paseo-stdio-candidate.json";
const stdioInvalid = "PREVIEW_PASEO_STDIO_CANDIDATE_INVALID";

export async function readPreviewPaseoStdioSelection(
	slot: PreviewInstallationSlot, release: Release, expectedUid?: string,
	claude?: Awaited<ReturnType<typeof readPreviewClaudePaseoCandidate>>,
) {
	if (!existsSync(join(slot.laneRoot, "environments", previewSlot(slot.id), previewPaseoStdioSelectionPath))) return undefined;
	const { selected, sourceSha, lane, root, environment, digests } = await previewImagePullContext(slot, release);
	const raw = json(await readPreviewInput(environment, previewPaseoStdioSelectionPath));
	assert(raw && typeof raw === "object" && !Array.isArray(raw) && raw.target &&
		Object.keys(raw).every(key => ["scope", "target", "readOnlyConnectionAction"].includes(key)) &&
		!Object.hasOwn(raw.target, "installedRun") && !Object.hasOwn(raw.target, "installedAttempt"), stdioInvalid);
	const { PaseoStdioCandidateTargetV1Schema, PaseoReadOnlyConnectionActionV1Schema } =
		await import("../../packages/contracts/src/runtime/paseo-stdio-candidate.ts");
	const { BrowserReleaseCandidateV1Schema, claudePaseoScopeIdentityPayloadV1 } =
		await import("../../packages/contracts/src/runtime/browser-release-adoption.ts");
	const parsed = PaseoStdioCandidateTargetV1Schema.safeParse({ ...raw.target, installedRun: 1, installedAttempt: 1 });
	const parsedScope = BrowserReleaseCandidateV1Schema.omit({ claudePaseo: true }).safeParse(raw.scope);
	const action = PaseoReadOnlyConnectionActionV1Schema.optional().safeParse(raw.readOnlyConnectionAction);
	assert(parsed.success && parsedScope.success && action.success, stdioInvalid);
	const { installedRun: _run, installedAttempt: _attempt, ...target } = parsed.data;
	const scope = parsedScope.data;
	const installed = json(await readPreviewInput(join(root, ".secrets", selected), "material/installation.json"));
	assert(selected === "p3" && installed?.schemaVersion === 1 && installed.environment === selected &&
		installed.namespace === lane.namespace && (!expectedUid || expectedUid === installed.namespaceUid) &&
		matchesPreviewCandidateInstallation(target, { slot: selected, clusterUid: lane.cluster.kubeSystemUid,
			installationId: installed.installationId, namespaceUid: installed.namespaceUid }) &&
		scope.namespace === lane.namespace && scope.source === sourceSha && !/^0{40}$/u.test(sourceSha) &&
		scope.releaseRun === release.source?.releaseRun && scope.attempt === release.source?.attempt &&
		scope.validUntil > Date.now() && new Set(scope.userIds).size === scope.userIds.length &&
		target.imageDigest === digests.get("agent-runtime-" + target.templateId) &&
		!existsSync(join(environment, "operator/single-agent-template-release.json")), stdioInvalid);
	if (target.templateId === "claude") {
		assert(claude, stdioInvalid);
		const { claudePaseo: browserTarget, ...browserScope } = claude;
		assert(isDeepStrictEqual(scope, browserScope) && browserTarget.agentId === target.agentId &&
			browserTarget.configurationRevision === target.configurationRevision &&
			target.browserScopeSha256 === createHash("sha256")
				.update(claudePaseoScopeIdentityPayloadV1(browserTarget, browserScope)).digest("hex"), stdioInvalid);
	} else assert(!claude, stdioInvalid);
	return { scope, target, ...(action.data && { readOnlyConnectionAction: action.data }) };
}

export type PreviewPaseoStdioSelection = NonNullable<Awaited<ReturnType<typeof readPreviewPaseoStdioSelection>>>;

export async function renderPreviewValues(slot: PreviewInstallationSlot, release: Release, options: RenderOptions = {}) {
	const { selected, sourceSha, scope, lane, root, environment, prefix, registry, rows, digests, reference } =
		await previewImagePullContext(slot, release);
	const secrets = join(root, ".secrets", selected);
	const { expiredCandidateScopeSha256 } = options;
	const scopeFile = "browser-conformance-candidate.json";
	if (expiredCandidateScopeSha256) {
		const bytes = await readPreviewInput(secrets, "config/worker/" + scopeFile);
		assert(await readExpiredPreviewClaudePaseoScope(bytes) === expiredCandidateScopeSha256,
			"PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
	}
	const claudePaseoCandidate = expiredCandidateScopeSha256 ? undefined :
		await readPreviewClaudePaseoCandidate(slot, release, options.expectedUid);
	const paseoStdioSelection = await readPreviewPaseoStdioSelection(slot, release, options.expectedUid, claudePaseoCandidate);
	assert(!paseoStdioSelection || !options.beforeNamespaceBinding, stdioInvalid);
	const images = {
		web: reference("web"), api: reference("platform-api"), worker: reference("platform-worker"),
		directory: reference("enterprise-directory-sync"),
		runtimeHost: { repository: prefix + "/agent-runtime-host", digest: digests.get("agent-runtime-host") },
	};

	const installed = json(await readPreviewInput(secrets, "material/installation.json"));
	// This candidate render is discarded before the installer obtains and binds the actual UID.
	const namespaceUid = options.beforeNamespaceBinding && installed?.namespaceUid === undefined
		? installed?.installationId : installed?.namespaceUid;
	assert(!options.beforeNamespaceBinding || (options.pending && !claudePaseoCandidate && options.expectedUid === undefined),
		"PREVIEW_RENDER_INSTALLATION_INVALID");
	assert(installed?.schemaVersion === 1 && installed.environment === selected && installed.namespace === lane.namespace &&
		uuid.test(installed.installationId) && uuid.test(namespaceUid) &&
		(options.expectedUid === undefined || options.expectedUid === installed.namespaceUid), "PREVIEW_RENDER_INSTALLATION_INVALID");
	const tokens: Record<string, string> = {
		AGENT_INFRA_SOURCE_SHA: sourceSha, AGENT_INFRA_CLUSTER_UID: lane.cluster.kubeSystemUid,
		AGENT_INFRA_NAMESPACE: lane.namespace, AGENT_INFRA_NAMESPACE_UID: namespaceUid,
		AGENT_INFRA_INSTALLATION_ID: installed.installationId,
	};
	const encode = (bytes: Buffer, role?: typeof roles[number]) => {
		const text = bytes.toString("utf8");
		if (!text.includes("@@AGENT_INFRA_") && !(role && text.includes("@@IMAGE_"))) return bytes.toString("base64");
		const result = role ? projectPreviewRoleConfiguration(text, role, tokens, scope, digests) : projectPreviewPlacementTokens(text, tokens);
		assert(!result.includes("@@AGENT_INFRA_"), "PREVIEW_RENDER_BINDING_INVALID");
		return Buffer.from(result).toString("base64");
	};

	const manifest = json<{ items: Record<string, { type?: string; keep?: boolean; keys: Record<string, string> }> }>(await readPreviewInput(secrets, "secrets.json"));
	assert(manifest?.items && typeof manifest.items === "object" && !Array.isArray(manifest.items), "PREVIEW_RENDER_SECRETS_INVALID");
	const items = Object.fromEntries(await Promise.all(Object.entries(manifest.items).map(async ([name, item]) => {
		assert(safeName.test(name) && item?.keys && typeof item.keys === "object" && !Array.isArray(item.keys), "PREVIEW_RENDER_SECRETS_INVALID");
		const data = Object.fromEntries(await Promise.all(Object.entries(item.keys).map(async ([key, path]) => {
			assert(safeName.test(key) || /^\.[a-zA-Z0-9_-]+$/u.test(key), "PREVIEW_RENDER_SECRETS_INVALID");
			return [key, (await readPreviewInput(secrets, path)).toString("base64")];
		})));
		return [name, { ...(item.type ? { type: item.type } : {}), ...(item.keep === false ? { keep: false } : {}), data }];
	})));

	const missing: string[] = [];
	const releaseConfiguration = "release-config/" + sourceSha;
	const configuration: Record<string, Record<string, string>> = {};
	for (const role of roles) {
		const files = await directory(secrets, "config/" + role, (file, bytes) => encode(bytes, file === "configuration.mjs" ? role : undefined));
		assert(files["configuration.mjs"] && files["oidc.json"], "PREVIEW_RENDER_CONFIGURATION_MISSING");
		for (const name of validationFiles[role]) {
			if (options.pending) delete files[name];
			else if (existsSync(join(secrets, releaseConfiguration))) {
				const file = releaseConfiguration + "/" + role + "/" + name;
				if (options.allowMissingNonCodex && role === "api" && name !== "template-validation-codex.json" && !existsSync(join(secrets, file))) {
					delete files[name];
					missing.push(name);
				} else files[name] = encode(await readPreviewInput(secrets, file));
			}
		}
		delete files["ldap-secret.json"];
		delete files["directory-identity-bindings.json"];
		configuration[role] = files;
	}
	const worker = configuration.worker!;
	if (expiredCandidateScopeSha256) delete worker[scopeFile];
	const api = configuration.api!;
	const plain = (value?: string) => Buffer.from(value ?? "", "base64").toString("utf8");
	const candidateFile = "claude-paseo-candidate-binding.json";
	const tokenFile = "claude-paseo-adoption-token";
	const targetFile = "claude-paseo-adoption-target";
	assert(!Object.hasOwn(api, candidateFile) && !Object.hasOwn(worker, candidateFile) &&
		!Object.hasOwn(api, tokenFile) && !Object.hasOwn(worker, tokenFile) &&
		!Object.hasOwn(api, targetFile) && !Object.hasOwn(worker, targetFile) &&
		!Object.hasOwn(api, "browser-conformance-candidate.json"), "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
	if (options.candidateBinding || (claudePaseoCandidate && !options.pending)) {
		const invalid = "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID";
		assert(claudePaseoCandidate && options.candidateBinding && !options.pending, invalid);
		const { parseClaudePaseoCandidateBindingV1 } = await import("../../packages/model-catalog/dist/index.mjs");
		const prepared = parseClaudePaseoCandidateBindingV1(json(plain(options.candidateBinding)));
		const { claudePaseo: target, ...scope } = claudePaseoCandidate;
		assert(prepared.schemaVersion === 1 && JSON.stringify(prepared.target) === JSON.stringify(target) &&
			JSON.stringify(prepared.scope) === JSON.stringify(scope) &&
			prepared.imageRepository === prefix + "/agent-runtime-claude", invalid);
		api[candidateFile] = worker[candidateFile] = options.candidateBinding;
	}
	assert(!Object.hasOwn(api, paseoStdioBindingFile) && !Object.hasOwn(worker, paseoStdioBindingFile), stdioInvalid);
	if (options.paseoStdioBinding || (paseoStdioSelection && !options.pending)) {
		assert(paseoStdioSelection && options.paseoStdioBinding && options.paseoStdioWriter && !options.pending, stdioInvalid);
		const { parsePaseoStdioCandidateBindingV1, assertPaseoStdioBrowserScopeV1, parseClaudePaseoCandidateBindingV1 } =
			await import("../../packages/model-catalog/dist/index.mjs");
		const binding = parsePaseoStdioCandidateBindingV1(json(plain(options.paseoStdioBinding)));
		const target = { ...paseoStdioSelection.target, installedRun: Number(options.paseoStdioWriter.runId),
			installedAttempt: Number(options.paseoStdioWriter.attempt) };
		assert(isDeepStrictEqual(target, binding.target) && isDeepStrictEqual(paseoStdioSelection.scope, binding.scope) &&
			binding.imageRepository === prefix + "/agent-runtime-" + target.templateId, stdioInvalid);
		assertPaseoStdioBrowserScopeV1(binding, options.candidateBinding
			? parseClaudePaseoCandidateBindingV1(json(plain(options.candidateBinding))) : undefined);
		api[paseoStdioBindingFile] = worker[paseoStdioBindingFile] = options.paseoStdioBinding;
		const declaration = JSON.stringify(binding.target);
		const action = paseoStdioSelection.readOnlyConnectionAction;
		const apiModule = plain(api["configuration.mjs"]);
		const workerModule = plain(worker["configuration.mjs"]);
		assert(!/\bpaseoStdioCandidateTarget\b/u.test(apiModule) &&
			!/\b(?:paseoStdioCandidateTarget|paseoReadOnlyConnectionAction)\b/u.test(workerModule), stdioInvalid);
		api["configuration.mjs"] = Buffer.from(apiModule + "\nexport const paseoStdioCandidateTarget = " + declaration + ";\n").toString("base64");
		worker["configuration.mjs"] = Buffer.from(workerModule +
			"\nObject.assign(workloadInput, { paseoStdioCandidateTarget: " + declaration + " });\n" +
			(action ? "Object.assign(workloadInput.policy, { paseoReadOnlyConnectionAction: " + JSON.stringify(action) + " });\n" : "")).toString("base64");
	}

	if (options.candidateAdoptionToken) {
		const target = paseoStdioSelection?.target ?? claudePaseoCandidate?.claudePaseo;
		assert(target && !options.pending && (options.candidateBinding || options.paseoStdioBinding) &&
			/^[a-f0-9]{64}$/u.test(options.candidateAdoptionToken), stdioInvalid);
		api[tokenFile] = worker[tokenFile] = Buffer.from(options.candidateAdoptionToken).toString("base64");
		api[targetFile] = worker[targetFile] = Buffer.from(target.agentId).toString("base64");
	}

	if (worker["worker-network.mjs"]) worker["worker-network.mjs"] = Buffer.from(
		inlinePreviewWorkerNetwork(plain(worker["worker-network.mjs"]), () => json(plain(worker["session-capacity.json"])))).toString("base64");
	const templates = new Set(templateIds.map(id => reference("agent-runtime-" + id)));
	const workerText = plain(worker["configuration.mjs"]);
	const apiText = plain(api["configuration.mjs"]);
	for (const id of templateIds) {
		const pin = digests.get("agent-runtime-" + id)!;
		assert(workerText.includes(pin) && apiText.includes(pin), "PREVIEW_RENDER_BINDING_INVALID");
	}
	assert(workerText.includes(digests.get("agent-runtime-host")!), "PREVIEW_RENDER_BINDING_INVALID");
	const bindings = json(workerText.match(/^const templateModelBindings=(\[.*\]);$/mu)?.[1] ?? "");
	assert(Array.isArray(bindings), "PREVIEW_RENDER_BINDING_INVALID");
	for (const binding of bindings) {
		assert(templateIds.includes(binding?.templateId) && binding.imageRepository === prefix + "/agent-runtime-" + binding.templateId &&
			digestPattern.test(binding.imageDigest) && (!scope || digests.get("agent-runtime-" + binding.templateId) === binding.imageDigest),
			"PREVIEW_RENDER_BINDING_INVALID");
		templates.add(binding.imageRepository + "@" + binding.imageDigest);
	}
	const retained = Array.isArray(lane.images?.retainedTemplateReleases) ? lane.images.retainedTemplateReleases.length : 0;
	const limit = templateIds.length * (1 + retained);
	if (templates.size > limit) throw new Error(`PREVIEW_RENDER_CACHE_LIMIT: ${templates.size} groups exceed the limit ${limit}`);
	assert(!Object.hasOwn(api, "standard-template-target.json") && !Object.hasOwn(api, "standard-template-release.json"), "PREVIEW_RENDER_PUBLICATION_INVALID");
	const operator = "operator/single-agent-template-release.json";
	if (existsSync(join(environment, operator))) {
		const target = singleAgentTarget(json(await readPreviewInput(environment, operator)), sourceSha, digests);
		if (target) api["standard-template-target.json"] = Buffer.from(JSON.stringify(target)).toString("base64");
	}
	const corpId = json(plain(api["oidc.json"])).corporationId;
	assert(typeof corpId === "string" && corpId.trim() && json(plain(worker["oidc.json"])).corporationId === corpId, "PREVIEW_RENDER_CORPORATION_INVALID");
	const operations = await directory(secrets, "config/operations", (_, bytes) => encode(bytes));
	const configuredOperations = Object.keys(operations).length > 0;
	const materials = existsSync(join(environment, "deploy-materials.json"))
		? json(await readPreviewInput(environment, "deploy-materials.json"))
		: undefined;
	if (configuredOperations) configuration.operations = operations;
	return { prefix, releaseReferences: rows.map(image => reference(image.name)), missing, claudePaseoCandidate, paseoStdioSelection, values: {
		directory: { corpId }, ...(registry ? { standardTemplateRegistry: registry } : {}), deploymentRelease: release, images,
		imageCaches: { pullSecret: lane.images.pullSecret, images: [...templateIds.map(id => reference("agent-runtime-" + id)),
			reference("agent-runtime-host"), images.api, images.worker], groups: [...templates].map(image => [image, images.worker]) },
		postgres: {
			bootstrapInstallationId: installed.installationId,
			requireRoleInitialization: materials?.files?.["material/postgres-initialization.sql"] === "role-passwords",
		}, chartSecrets: { items }, configuration,
		...(configuredOperations ? { operations: { configurationSecret: "agent-infra-operations-configuration-" +
			createHash("sha256").update(JSON.stringify(operations)).digest("hex").slice(0, 10) } } : {}),
		directorySource: { files: await directory(environment, "directory-source", (_, bytes) => bytes.toString("utf8")) },
	} };
}
