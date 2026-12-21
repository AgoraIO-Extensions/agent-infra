import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { verifyProductionPreflightApp } from "./production-preflight-source.ts";
import { productionPreflightImageInputs } from "./template-preflight-image-inputs.ts";
import { isImageRepositoryPrefix, renderProductionImageMarkers } from "./production-image-markers.ts";
import { releaseImageDigests } from "./release-image-bindings.ts";
import { installedManifestImages } from "./preview-release.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";
import { isPreviewSlot, matchesInstalledPreviewSlot, previewNamespace } from "./preview-slot.ts";
import { requiredPublishedImages, validatePublishedManifest, type PublishedManifest } from "./production-render-values.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const sha40 = /^[a-f0-9]{40}$/u;
const invalid = "DEPLOY_RELEASE_INVALID";
const moved = "DEPLOY_RELEASE_INPUT_CHANGED";
type Source = { repository?: string; sha: string; releaseRun?: number; attempt?: number; previewSlot?: string; branchSha256?: string };
type Release = { source: Source; manifests: Record<string, PublishedManifest> };
type Lane = {
	environment?: string; release: string; namespace: string; cluster: { kubeSystemUid: string }; source?: Source;
	images?: { pullPrefix?: string; pullSecret?: string; releasePullPrefix?: string; retainedTemplateReleases?: unknown[]; requiredRetainedTemplateBindings?: unknown };
	standardTemplateRegistry?: { repositories: string[] };
};
type Role = "api" | "worker";
type ManifestName = keyof typeof requiredPublishedImages;
type Options = {
	root: string; environment: string; publishedPrefix: string; expectedSourceSha?: string;
	allowLegacy?: boolean; env?: NodeJS.ProcessEnv;
};

function requireValue(condition: unknown, code = invalid): asserts condition {
	if (!condition) throw new Error(code);
}

function parse<T>(bytes: Buffer): T {
	try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
	catch { throw new SyntaxError("DEPLOYMENT_JSON_INVALID"); }
}

function inside(root: string, file: string) {
	const path = relative(root, file);
	return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

/** Pin bytes as well as the selected file identity, including the target of an historical symlink. */
function snapshot(file: string, root?: string, sourceSha?: string) {
	const selected = (() => {
		try { return realpathSync(file); }
		catch { throw new Error(invalid); }
	})();
	requireValue(!root || inside(root, selected));
	if (root && sourceSha) {
		const [tree, version] = relative(root, selected).split(sep);
		requireValue(tree !== "release-config" || version === sourceSha);
	}
	const before = statSync(selected, { bigint: true });
	requireValue(before.isFile());
	const bytes = readFileSync(selected);
	const check = () => {
		try {
			const current = statSync(selected, { bigint: true });
			requireValue(realpathSync(file) === selected && current.isFile() && current.dev === before.dev &&
				current.ino === before.ino && current.ctimeNs === before.ctimeNs && current.size === before.size &&
				readFileSync(selected).equals(bytes), moved);
		} catch { throw new Error(moved); }
	};
	check();
	return { bytes, check };
}

function validateSource(source: Source | undefined, environment: string, expected?: string, legacy = false): asserts source is Source {
	requireValue(source && typeof source.sha === "string" && sha40.test(source.sha) &&
		(expected === undefined || source.sha === expected) &&
		(source.repository === repository || legacy && source.repository === undefined));
	if (isPreviewSlot(environment)) {
		requireValue(matchesInstalledPreviewSlot(source.previewSlot, environment) &&
			(legacy || typeof source.branchSha256 === "string" && /^[a-f0-9]{64}$/u.test(source.branchSha256)));
	} else {
		requireValue(!Object.hasOwn(source, "previewSlot") && !Object.hasOwn(source, "branchSha256"), invalid);
	}
	requireValue(legacy || Number.isSafeInteger(source.releaseRun) && source.releaseRun! > 0 &&
		Number.isSafeInteger(source.attempt) && source.attempt! > 0);
}

/** Select one release receipt and environment lane. Historical files are an explicit caller choice. */
export function selectDeploymentReleaseInputs({ root, environment, publishedPrefix, expectedSourceSha,
	allowLegacy = false, env = process.env }: Options) {
	requireValue(isAbsolute(root) && (environment === "prod" || isPreviewSlot(environment)) &&
		isImageRepositoryPrefix(publishedPrefix));
	root = realpathSync(root);
	const environmentRoot = join(root, "environments", environment);
	const laneInput = snapshot(join(environmentRoot, "lane.json"), environmentRoot);
	const lane = parse<Lane>(laneInput.bytes);
	requireValue(lane?.release === "agent-infra" && lane.namespace === (environment === "prod" ? "agent-infra" : previewNamespace(environment)) &&
		(lane.environment === environment || lane.environment === undefined && (environment === "prod" || environment === "p1")) &&
		typeof lane.cluster?.kubeSystemUid === "string" && lane.cluster.kubeSystemUid.length > 0);
	const releaseFile = env.AGENT_INFRA_RELEASE_FILE;
	requireValue(releaseFile === undefined ? allowLegacy : isAbsolute(releaseFile), "AGENT_INFRA_RELEASE_FILE_REQUIRED");
	const releaseInput = releaseFile === undefined ? undefined : snapshot(releaseFile);
	const release = releaseInput && parse<Release>(releaseInput.bytes);
	const source = releaseInput ? release?.source : lane.source;
	validateSource(source, environment, expectedSourceSha, !releaseInput);
	if (releaseInput) {
		requireValue(release?.manifests && typeof release.manifests === "object" && !Array.isArray(release.manifests));
		if (isPreviewSlot(environment)) installedManifestImages(release.manifests, source.sha, false, publishedPrefix);
		else {
			for (const name of Object.keys(requiredPublishedImages) as ManifestName[]) {
				validatePublishedManifest(release.manifests[name], source.sha, requiredPublishedImages[name], publishedPrefix, true);
			}
		}
	}
	const preview = isPreviewSlot(environment)
		? previewReleasePullContext(lane, environment, source.previewSlot, publishedPrefix) : undefined;
	const selected = preview?.scope ? {
		...lane, source, images: { ...lane.images, pullPrefix: preview.prefix }, standardTemplateRegistry: preview.registry,
	} : { ...lane, source };
	const inputs = new Map<string, ReturnType<typeof snapshot>>();
	const read = (path: string, scope: string, version?: string) => {
		const input = inputs.get(path) ?? snapshot(path, scope, version);
		input.check();
		inputs.set(path, input);
		return input.bytes;
	};
	let confirmTools: (() => void) | undefined;
	let confirmDirectory: (() => void) | undefined;
	const confirm = () => {
		requireValue(env.AGENT_INFRA_RELEASE_FILE === releaseFile, moved);
		laneInput.check();
		releaseInput?.check();
		for (const input of inputs.values()) input.check();
		confirmTools?.();
		confirmDirectory?.();
	};
	const releaseManifest = (name: ManifestName) => {
		confirm();
		requireValue(Object.hasOwn(requiredPublishedImages, name));
		let manifest = release?.manifests[name];
		if (!releaseInput) {
			const releases = join(root, "releases");
			manifest = parse<PublishedManifest>(read(join(releases, name + ".json"), releases));
		}
		return structuredClone(validatePublishedManifest(manifest, source.sha, requiredPublishedImages[name], publishedPrefix, true));
	};
	let tools: ReturnType<typeof selectTools> | undefined;
	const deploymentTools = () => {
		confirm();
		if (!tools) {
			const variables = toolVariables(environment);
			const original = variables.map(name => env[name]);
			tools = selectTools(environment, source.sha, env);
			const selectedTools = tools;
			confirmTools = () => {
				requireValue(variables.every((name, i) => env[name] === original[i]), moved);
				const current = selectTools(environment, source.sha, env);
				requireValue(current.worktree === selectedTools.worktree && current.toolsSha === selectedTools.toolsSha, moved);
			};
		}
		return { ...tools };
	};

	const secrets = join(root, ".secrets", environment);
	let configuration: ReturnType<typeof productionPreflightImageInputs> | undefined;
	const imageConfigurationDirectory = () => {
		confirm();
		if (!configuration) {
			const candidate = join(secrets, "release-config", source.sha);
			const selectedDirectory = () => {
				const environmentEntry = lstatSync(secrets, { throwIfNoEntry: false });
				requireValue(environmentEntry === undefined || environmentEntry.isDirectory() && realpathSync(secrets) === secrets);
				const entry = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
				requireValue(entry === undefined || entry.isDirectory() && realpathSync(candidate) === candidate);
				return entry;
			};
			const directory = selectedDirectory();
			configuration = productionPreflightImageInputs(secrets, source.sha);
			confirmDirectory = () => {
				try {
					const current = selectedDirectory();
					requireValue(current?.dev === directory?.dev && current?.ino === directory?.ino &&
						configuration!.imageDirectory === (current ? candidate : undefined), moved);
				} catch { throw new Error(moved); }
			};
			confirmDirectory();
		}
		return configuration.imageDirectory;
	};
	const imageConfigurationModule = (role: Role) => {
		requireValue(role === "api" || role === "worker");
		const directory = imageConfigurationDirectory();
		const text = read(join(secrets, "config", role, "configuration.mjs"), secrets, source.sha).toString("utf8");
		if (!text.includes("@@IMAGE_")) return text;
		let result: string;
		if (isPreviewSlot(environment)) {
			requireValue(release, "AGENT_INFRA_RELEASE_FILE_REQUIRED");
			result = renderProductionImageMarkers(text.replaceAll("@@IMAGE_PREVIEW_PATH@@", preview!.scope), role, {
				digests: releaseImageDigests(release.manifests), bindings: { api: [], worker: [] },
				registry: { endpoint: "https://ghcr.io", imageReferencePrefix: "ghcr.io" },
			}, false);
		} else {
			const bindingRoot = directory ?? secrets;
			read(join(bindingRoot, "image-bindings.json"), bindingRoot, directory ? undefined : source.sha);
			result = configuration!.readModule(role);
		}
		confirm();
		return result;
	};
	return {
		releaseSha256: releaseInput && createHash("sha256").update(releaseInput.bytes).digest("hex"),
		deploymentRelease() { confirm(); return structuredClone(release); },
		environmentLane() { confirm(); return structuredClone(selected); },
		releaseManifest, deploymentTools, imageConfigurationDirectory, imageConfigurationModule, confirm,
	};
}

function toolVariables(environment: string) {
	return environment === "p1" ? ["GITHUB_REPOSITORY", "GITHUB_REF", "GITHUB_REF_PROTECTED", "GITHUB_SHA", "GITHUB_WORKSPACE", "AGENT_INFRA_CHART_DIR"] :
		["AGENT_INFRA_SOURCE_WORKTREE"];
}

function selectTools(environment: string, sourceSha: string, env: NodeJS.ProcessEnv) {
	if (environment !== "p1") {
		const path = env.AGENT_INFRA_SOURCE_WORKTREE ?? "";
		try {
			const packageFile = verifyProductionPreflightApp(path, sourceSha, path);
			return { worktree: dirname(packageFile), toolsSha: sourceSha };
		} catch { throw new Error("PRODUCTION_PREFLIGHT_SOURCE_INVALID"); }
	}
	const toolsSha = env.GITHUB_SHA ?? "";
	requireValue(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main" &&
		env.GITHUB_REF_PROTECTED === "true" && sha40.test(toolsSha) && isAbsolute(env.GITHUB_WORKSPACE ?? ""), "P1_EXECUTOR_UNTRUSTED");
	const worktree = realpathSync(env.GITHUB_WORKSPACE!);
	try {
		requireValue(isAbsolute(env.AGENT_INFRA_CHART_DIR ?? "") &&
			realpathSync(env.AGENT_INFRA_CHART_DIR!) === join(worktree, "deploy/ack/chart"), "P1_EXECUTOR_CHART_MISMATCH");
	} catch { throw new Error("P1_EXECUTOR_CHART_MISMATCH"); }
	try { verifyProductionPreflightApp(worktree, toolsSha); }
	catch { throw new Error("P1_EXECUTOR_CHECKOUT_MISMATCH"); }
	return { worktree, toolsSha };
}
