import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { prefixPattern } from "../release/image-mirror.ts";
import { loadPreviewLane } from "./preview-installation.ts";
import { previewImagePullContext } from "./preview-render-values.ts";
import { isPreviewSlot, matchesInstalledPreviewSlot } from "./preview-slot.ts";
import { WarmError, warmImagePattern, warmNodes } from "./warm-nodes.ts";

const publicRepository = "AgoraIO-Extensions/agent-infra";
const publishedPrefix = `ghcr.io/${publicRepository.toLowerCase()}`;
const families = ["platform-amd64", "templates-amd64", "runtime-host"] as const;
// Fixed target checks, not environment defaults (workflow Spec §10.3).
const productionNamespace = "agent-infra";
const dedicatedProductionHistory = "agent-infra-helm-history";
const nodeRoles = { web: "web", enterpriseDirectorySync: "enterprise-directory-sync" } as const;
type Manifest = { commitSha?: string; platform?: string; images?: Record<string, { repository: string; digest: string }> };
type Source = { sha: string; repository?: string; previewSlot?: string };
type Lane = {
	environment?: string;
	source?: Source;
	namespace: string;
	release: string;
	helmHistoryNamespace?: string;
	cluster: { kubeSystemUid: string };
	images?: { pullPrefix?: string; pullSecret?: string };
};

type Release = { source: Source; manifests: Record<typeof families[number], Manifest> };

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8"));
}

function candidateImages(lane: Lane, manifests: Release["manifests"]) {
	const prefix = lane.images?.pullPrefix;
	if (prefix !== undefined && (typeof prefix !== "string" || !prefixPattern.test(prefix) || prefix === publishedPrefix))
		throw new WarmError("WARM_IMAGE_PULL_PREFIX_INVALID");
	const images = manifests["platform-amd64"].images;
	if (prefix && Object.values(images ?? {}).some(image => typeof image?.repository !== "string" || !image.repository.startsWith(`${publishedPrefix}/`)))
		throw new WarmError("WARM_IMAGE_REPOSITORY_NOT_PUBLISHED");
	return Object.entries(nodeRoles).map(([role, name]) => {
		const image = images?.[role];
		if (!image || typeof image.digest !== "string") throw new WarmError("WARM_IMAGE_DIGEST_INVALID");
		if (image.repository !== `${publishedPrefix}/${name}`) throw new WarmError("WARM_IMAGE_REPOSITORY_NOT_PUBLISHED");
		const reference = `${prefix ?? publishedPrefix}/${name}@${image.digest}`;
		if (!warmImagePattern.test(reference)) throw new WarmError("WARM_IMAGE_DIGEST_INVALID");
		return reference;
	});
}

async function readTarget(root: string, environment: string, kubeconfig: string, releaseFile?: string, installedHistoryNamespace?: string) {
	const slot = isPreviewSlot(environment) ? { laneRoot: root, id: environment, kubeconfig } : undefined;
	let lane: Lane;
	try {
		lane = slot ? loadPreviewLane(slot) : readJson<Lane>(join(root, "environments", environment, "lane.json"));
	} catch {
		throw new WarmError("WARM_TARGET_INVALID");
	}
	if (lane.environment !== undefined && lane.environment !== environment) throw new WarmError("WARM_TARGET_INVALID");
	const release = releaseFile ? readJson<Release>(releaseFile) : undefined;
	const source = releaseFile ? release?.source : lane.source;
	if (!source || typeof source.sha !== "string" || !/^[a-f0-9]{40}$/u.test(source.sha) ||
		(release && source.repository !== publicRepository)) throw new WarmError("WARM_RELEASE_SOURCE_MISMATCH");
	if (slot ? !matchesInstalledPreviewSlot(source.previewSlot, slot.id) : source.previewSlot !== undefined)
		throw new WarmError("WARM_RELEASE_SOURCE_MISMATCH");
	const manifests = release ? release.manifests : {
		"platform-amd64": readJson<Manifest>(join(root, "releases", "platform-amd64.json")),
		"templates-amd64": readJson<Manifest>(join(root, "releases", "templates-amd64.json")),
		"runtime-host": readJson<Manifest>(join(root, "releases", "runtime-host.json")),
	};
	if (families.some(family => manifests?.[family]?.commitSha !== source.sha ||
		(release && manifests[family].platform !== "linux/amd64"))) throw new WarmError("WARM_RELEASE_SOURCE_MISMATCH");

	// Reuse the preview renderer's release and slot registry validation for scoped publications.
	let images: string[];
	if (source.previewSlot !== undefined) {
		if (!release || !slot)
			throw new WarmError("WARM_RELEASE_SOURCE_MISMATCH");
		const pull = await previewImagePullContext(slot, release);
		lane = pull.lane;
		images = Object.values(nodeRoles).map(pull.reference);
	} else {
		images = candidateImages(lane, manifests);
	}
	const { namespaceUid, installationId } = readJson<{ namespaceUid: string; installationId: string }>(
		join(root, ".secrets", environment, "material", "installation.json"));
	if (typeof namespaceUid !== "string" || typeof installationId !== "string") throw new WarmError("WARM_TARGET_INVALID");
	const production = environment === "prod";
	if (production && (lane.namespace !== productionNamespace || lane.release !== productionNamespace))
		throw new WarmError("WARM_TARGET_INVALID");
	// The protected executor supplies the current history namespace for older production inputs.
	const installedHistory = production ? installedHistoryNamespace : undefined;
	const configuredHistory = lane.helmHistoryNamespace;
	if (installedHistory !== undefined && configuredHistory !== undefined && installedHistory !== configuredHistory)
		throw new WarmError("WARM_HISTORY_NAMESPACE_CONFLICT");
	const historyNamespace = installedHistory ?? (configuredHistory === undefined ? lane.namespace : configuredHistory);
	if (historyNamespace !== lane.namespace && !(production && historyNamespace === dedicatedProductionHistory))
		throw new WarmError("WARM_HISTORY_NAMESPACE_INVALID");
	return {
		environment, namespace: lane.namespace, release: lane.release, historyNamespace,
		clusterUid: lane.cluster.kubeSystemUid, namespaceUid, installationId, sourceSha: source.sha,
		pullSecret: lane.images?.pullSecret, candidateImages: images,
	};
}

async function main() {
	const { values: args } = parseArgs({ options: {
		"deployment-root": { type: "string" }, env: { type: "string" },
		"timeout-minutes": { type: "string", default: "60" }, receipt: { type: "string" },
	} });
	if (!args["deployment-root"]) throw new WarmError("WARM_DEPLOYMENT_ROOT_REQUIRED");
	if (!args.env || !/^[a-z][a-z0-9-]{0,30}$/u.test(args.env)) throw new WarmError("WARM_ENV_REQUIRED");
	const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
	if (!kubeconfig) throw new WarmError("WARM_KUBECONFIG_REQUIRED");
	const target = await readTarget(resolve(args["deployment-root"]), args.env, kubeconfig, process.env.AGENT_INFRA_RELEASE_FILE,
		process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE);
	const state = process.env.AGENT_INFRA_STATE_DIR ?? join(homedir(), ".local", "state", "agent-infra");
	const path = resolve(args.receipt ?? join(state, "warm-nodes", `${Date.now()}-${randomBytes(5).toString("hex")}.json`));
	const run = (command: string, argv: string[], input?: string) => execFileSync(command, ["--kubeconfig", kubeconfig, ...argv], {
		encoding: "utf8", input, timeout: 35_000, maxBuffer: 16 * 1024 * 1024,
		stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
	});
	const controller = new AbortController();
	const interrupt = () => controller.abort();
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	try {
		const receipt = await warmNodes(target, {
			kubectl: (argv, input) => run("kubectl", ["--request-timeout=30s", ...argv], input),
			helm: argv => run("helm", argv),
			timeoutMs: Number(args["timeout-minutes"]) * 60_000, signal: controller.signal,
			save: receipt => {
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				const temporary = `${path}.${randomBytes(5).toString("hex")}.tmp`;
				writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: "wx" });
				try {
					renameSync(temporary, path);
				} finally {
					rmSync(temporary, { force: true });
				}
			},
		});
		const misses = receipt.nodes.flatMap(node => node.images).filter(image => image.status !== "present").length;
		process.stdout.write(`ECS warm ${receipt.status}: ${misses} misses; receipt ${path}\n`);
		if (controller.signal.aborted) process.exitCode = 130;
	} finally {
		process.removeListener("SIGINT", interrupt);
		process.removeListener("SIGTERM", interrupt);
	}
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof WarmError ? error.message : "WARM_UNAVAILABLE");
		process.exitCode = 1;
	});
}
