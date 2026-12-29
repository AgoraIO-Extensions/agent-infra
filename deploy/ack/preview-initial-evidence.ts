import assert from "node:assert/strict";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { p3ProbeConfig, p3ProbePath, parseNetworkPolicyEvidence, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import { previewConfigurationArchivePath, previewConfigurationVersionPath, readConfigurationArchive, type PreviewConfigurationPackageV1 } from "./preview-configuration-package.ts";
import { assertP3InstallInputs, p3Application, p3Deadline, p3PackageStage } from "./preview-p3-sequence.ts";
import { checkP3Installation, currentP3Scope, reviewedP3Window, type P3Action, type P3Scope } from "./preview-p3-scope.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";
import { privateBytesSync } from "./private-input.ts";
import type { InitialRelay } from "./template-model-egress.ts";

export const initialEvidenceFile = ".secrets/p3/evidence.json";
export const initialInvalid = "PREVIEW_INITIAL_NETWORK_INVALID";

// The version and every configuration byte are already fixed. The probe cannot
// depend on the evidence it is about to produce or on the later image release.
export function initialInputsSha256(value: PreviewConfigurationPackageV1) {
	const { [initialEvidenceFile]: _evidence, ...files } = value.files;
	return networkPolicySpecSha256V1({ ...value, files });
}

// This is the independent network receiver at the project root. Keep the
// ten release images in their original /preview/p3 scope.
export function initialProbeSource(value: PreviewConfigurationPackageV1) {
	const lane = JSON.parse(Buffer.from(value.files["environments/p3/lane.json"]!, "base64").toString());
	previewReleasePullContext(lane, "p3", "p3");
	return {
		clusterUid: lane.cluster.kubeSystemUid as string,
		pull: {
			probeImage: lane.images.pullPrefix + p3ProbePath,
			probePullSecret: lane.images.pullSecret as string,
			probeConfigDigest: p3ProbeConfig,
		},
	};
}

// Also used by the pre-Prepare job, which has no Helm or workspace dependencies.
export function verifyInitialEvidence(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string) {
	try {
		const evidence = parseNetworkPolicyEvidence(JSON.parse(Buffer.from(value.files[initialEvidenceFile]!, "base64").toString()));
		const binding = evidence.namespace.initialNetwork;
		const { clusterUid, pull } = initialProbeSource(value);
		// One ECI target per node. A partial set cannot stand in for the
		// measured group when the package is reopened without the run directory.
		const targets = new Set(evidence.probes.map(({ destination }: { destination: { nodeName: string } }) => destination.nodeName));
		assert(applicationSha === p3Application && binding.applicationSha === applicationSha &&
			evidence.placement.architecture === "amd64" && evidence.enforcer.runtime === "eci" &&
			evidence.placement.legacyUnplaced === "reject" && evidence.placement.computes === undefined &&
			binding.probeImage === pull.probeImage && binding.probePullSecret === pull.probePullSecret &&
			binding.probeConfigDigest === pull.probeConfigDigest &&
			binding.executorSha === executorSha && binding.inputsSha256 === initialInputsSha256(value) &&
			evidence.cluster.kubeSystemNamespaceUid === clusterUid &&
			evidence.namespace.name === value.namespace && evidence.namespace.uid === value.namespaceUid &&
			targets.size && targets.size === evidence.probes.length && targets.size === evidence.nodes.length);
		verifyNetworkPolicyEvidenceTime(evidence, Date.now());
		return evidence;
	} catch { throw new Error(initialInvalid); }
}

// The old window never moves. A later install must independently read the
// reviewed addition before opening any protected input in this process.
export function initialScope(executorSha: string, action: P3Action) {
	if (Date.now() < p3Deadline) return;
	if (action === "pending" || action === "final") return currentP3Scope(executorSha, action, { point: action });
	return currentP3Scope(executorSha, action);
}

export function checkInitialPackage(value: PreviewConfigurationPackageV1, scope: P3Scope) {
	assertP3InstallInputs(value);
	const { clusterUid } = initialProbeSource(value);
	checkP3Installation(scope, clusterUid, value.namespaceUid!, value.installationId);
	const spec = JSON.parse(Buffer.from(value.files["environments/p3/deploy-materials.json"]!, "base64").toString("utf8"));
	assert(value.slot === "p3" && value.namespace === "agent-infra-preview-p3" && value.version === scope.configurationVersion &&
		spec.schemaVersion === 1 && spec.slot === value.slot && spec.namespace === value.namespace &&
		spec.namespaceUid === value.namespaceUid && spec.installationId === value.installationId &&
		spec.version === scope.materialVersion, initialInvalid);
}

export type InitialWindow = { deadline: number; check: () => void; reviewId?: string };

// The projection outlives the Apply checkout. Keep the original source
// comparison and guard both sides of its read with the verified operation
// that actually needs the bytes. A later stage cannot renew the bound.
export function initialMaterialWindow(original: InitialWindow) {
	let active = original;
	return {
		read<T>(source: () => T) {
			const window = active;
			window.check();
			const result = source();
			window.check();
			return result;
		},
		select(current: InitialWindow) {
			assert(original.reviewId && current.reviewId === original.reviewId &&
				current.deadline === original.deadline, initialInvalid);
			current.check();
			active = current;
		},
	};
}

// Only the startup writer and its bootstrap share this module instance.
// Helm and measurement must read their own scope, never import this grant.
const applyPackages = new WeakMap<InitialWindow, {
	scope: P3Scope;
	settings: string;
	validationContext: { clusterUid: string; namespaceUid: string; installationId: string };
}>();

function reviewedApply(window: InitialWindow, executorSha: string) {
	const original = applyPackages.get(window);
	assert(original && original.scope.executorSha === executorSha && original.scope.reviewId === window.reviewId, initialInvalid);
	window.check();
	return original;
}

// A download locator only. Every consumer must authenticate the addition in
// its own module root before opening a window.
export function initialReviewedHead(window: InitialWindow, executorSha: string) {
	return reviewedApply(window, executorSha).scope.reviewedHead;
}

// Compare against the selections bound to this Apply, before there are
// any Jobs, status reads or Turn identities. Never reopen the package.
export async function initialTrialBeforeBootstrap(window: InitialWindow, executorSha: string, directory: string) {
	const { checkInitialTrialSupply } = await import("./preview-initial-measurement.ts");
	const { scope, settings, validationContext } = reviewedApply(window, executorSha);
	return checkInitialTrialSupply(directory, scope, settings, validationContext);
}

export function checkInitialApply(window: InitialWindow, executorSha: string, clusterUid: string, namespaceUid: string, installationId: string) {
	const scope = applyPackages.get(window)?.scope;
	if (scope) {
		assert(scope.executorSha === executorSha && scope.reviewId === window.reviewId, initialInvalid);
		checkP3Installation(scope, clusterUid, namespaceUid, installationId);
	} else assert(Date.now() < p3Deadline, initialInvalid);
	window.check();
}

// Each process starts from the same protected package. Only the original
// install uses this bound. Later stages retain their own admission checks.
export function initialPackageWindow(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string, scope?: P3Scope) {
	if (scope) {
		assert(scope.executorSha === executorSha && scope.sourceSha === applicationSha, initialInvalid);
		checkInitialPackage(value, scope);
	}
	// Keep the dispatch checkout for every live gate. Only the original
	// measurement produced the network result in the sealed package.
	const evidence = verifyInitialEvidence(value, applicationSha, scope?.measurement?.executorSha ?? executorSha);
	const trial = scope?.action === "apply" && trialDigest(value);
	const until = Date.parse(evidence.expiresAt);
	const window = scope ? reviewedP3Window(scope, until) : initialWriteWindow(Math.min(p3Deadline, until));
	if (scope && trial) applyTrials.set(window, { scope, sha256: trial, files: { ...value.files } });
	if (scope?.action === "apply") applyPackages.set(window, {
		scope, settings: value.files["environments/p3/template-preflight.json"]!,
		validationContext: { clusterUid: evidence.cluster.kubeSystemNamespaceUid, namespaceUid: evidence.namespace.uid, installationId: value.installationId },
	});
	return { evidence, window };
}

function trialDigest(value: PreviewConfigurationPackageV1) {
	const spec = JSON.parse(Buffer.from(value.files["environments/p3/deploy-materials.json"]!, "base64").toString());
	if (!Object.hasOwn(spec, "initialTrialSha256")) return;
	assert(typeof spec.initialTrialSha256 === "string" && /^[a-f0-9]{64}$/u.test(spec.initialTrialSha256), initialInvalid);
	return spec.initialTrialSha256 as string;
}

// Apply receives its own authenticated archive before Helm exists. Keep the
// original declarations across material projection, without executing them.
const applyTrials = new WeakMap<InitialWindow, {
	scope: P3Scope; sha256: string; files: PreviewConfigurationPackageV1["files"];
}>();
const trialReferences = new WeakMap<P3Scope, { directory: string; sha256: string }>();
export async function verifyInitialTrialTransport(window: InitialWindow, directory: string,
	release: { source: { sha: string; previewSlot: string }; manifests: unknown },
	checkout: string, install: () => void) {
	const pinned = applyTrials.get(window);
	if (!pinned) return;
	const { scope, sha256, files } = pinned;
	window.check();
	assert(scope.action === "apply" && release.source.sha === scope.sourceSha && release.source.previewSlot === "p3", initialInvalid);
	const text = (name: string) => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(files[name]!, "base64"));
	const lane = JSON.parse(text("environments/p3/lane.json"));
	const { prefix, scope: path } = previewReleasePullContext(lane, "p3", "p3");
	const { installedManifestImages } = await import("./preview-release.ts");
	const { projectPreviewRoleConfiguration } = await import("./preview-render-values.ts");
	const digests = new Map(installedManifestImages(release.manifests, scope.sourceSha).map(row => [row.name, row.digest]));
	const installed = JSON.parse(text(".secrets/p3/material/installation.json"));
	const tokens = {
		AGENT_INFRA_SOURCE_SHA: scope.sourceSha, AGENT_INFRA_CLUSTER_UID: lane.cluster.kubeSystemUid,
		AGENT_INFRA_NAMESPACE: lane.namespace, AGENT_INFRA_NAMESPACE_UID: installed.namespaceUid,
		AGENT_INFRA_INSTALLATION_ID: installed.installationId,
	};
	const role = (id: "api" | "worker") => projectPreviewRoleConfiguration(
		text(".secrets/p3/config/" + id + "/configuration.mjs"), id, tokens, path, digests);
	const settings = JSON.parse(text("environments/p3/template-preflight.json"));
	const { checkProjectedTrial } = await import("./preview-deploy-materials.ts");
	const api = role("api");
	const worker = role("worker");
	const capacity = JSON.parse(text(".secrets/p3/config/worker/session-capacity.json"));
	const images = Object.fromEntries(["codex", "claude", "opencode", "pi"].map(id => [id, {
		repository: prefix + "/agent-runtime-" + id, digest: digests.get("agent-runtime-" + id)!,
	}])) as Parameters<typeof previewTemplateBindings>[0]["images"];
	const check = () => {
		window.check();
		checkProjectedTrial(window, sha256, settings);
	};
	check();
	// A cold install may need the package registry. Reject contradictions
	// already visible in the JSON projection before loading the API parser.
	const invalid = "PREVIEW_PREFLIGHT_TEMPLATE_BINDING_INVALID";
	const bindings = JSON.parse(worker.match(/^const templateModelBindings=(\[.*\]);$/mu)?.[1] ?? "null");
	assert(Array.isArray(bindings) && (settings.attempts === undefined ||
		Number.isSafeInteger(settings.attempts) && settings.attempts > 0 && settings.attempts <= 8), invalid);
	for (const [id, image] of Object.entries(images)) {
		const matches = bindings.filter(item => item?.templateId === id && item.imageDigest === image.digest);
		assert(api.includes(image.digest) && matches.length === 1 && matches[0].imageRepository === image.repository &&
			matches[0].transport === undefined && typeof settings.templates[id].configurationRevision === "string", invalid);
	}
	check();
	install();
	check();
	const { previewTemplateBindings }: typeof import("./preview-template-inputs.ts") =
		await import(pathToFileURL(join(checkout, "deploy/ack/preview-template-inputs.ts")).href);
	const rows = previewTemplateBindings({ api, worker, settings, images, capacity });
	assert(rows.length === 4 && rows.every(row => row.transport === undefined && row.settings.transport === undefined),
		"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE");
	check();
	trialReferences.set(scope, { directory, sha256 });
}

// The measurement writer and runner still authenticate their own package.
export function initialTrialReference(scope: P3Scope, directory: string) {
	const reference = trialReferences.get(scope);
	if (!reference) return;
	assert((scope.action === "model" || scope.action === "apply") && reference.directory === directory, initialInvalid);
	return reference.sha256;
}

// Reopen the original configuration archive and its measured evidence. The
// separate deployment material source is never passed to a measurement.
export function readInitialPackage(laneRoot: string, env: NodeJS.ProcessEnv, applicationSha: string,
	configurationSha256: string, reviewed?: P3Scope) {
	let value: PreviewConfigurationPackageV1;
	try {
		const file = (name: string) => {
			const path = join(laneRoot, name);
			assert(realpathSync(path) === path && lstatSync(path).nlink === 1, initialInvalid);
			return path;
		};
		const archivePath = file(previewConfigurationArchivePath);
		const stat = lstatSync(archivePath);
		assert(stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= 18 * 1024 * 1024, initialInvalid);
		const archive = readConfigurationArchive(readFileSync(archivePath));
		const { binding } = archive;
		value = archive.package;
		assert(binding.packageSha256 === configurationSha256 && (reviewed || p3PackageStage(value) === "install") &&
			binding.sourceSha === env.PREVIEW_PRIVATE_SHA && binding.version === env.PREVIEW_CONFIGURATION_VERSION &&
			isDeepStrictEqual(binding, JSON.parse(privateBytesSync(file(previewConfigurationVersionPath)).toString())) &&
			file(initialEvidenceFile) === env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE, initialInvalid);
		// Compare the projections used by the writer with the sealed package.
		// The material descriptor identifies the version, not the secret values.
		const originals = [initialEvidenceFile];
		if (reviewed) originals.push("environments/p3/lane.json", "environments/p3/deploy-materials.json",
			".secrets/p3/material/installation.json", "environments/p3/template-preflight.json",
			".secrets/p3/config/worker/session-capacity.json");
		for (const name of originals)
			assert(privateBytesSync(file(name)).toString("base64") === value.files[name], initialInvalid);
	} catch { throw new Error(initialInvalid); }
	const checked = initialPackageWindow(value, applicationSha, env.GITHUB_SHA!, reviewed);
	if (reviewed?.action === "model") {
		const sha256 = trialDigest(value);
		if (sha256) trialReferences.set(reviewed, { directory: join(laneRoot, ".secrets/p3"), sha256 });
	}
	return { value, ...checked };
}

// This is an upper bound for starting a new operation. Never shorten a
// submitted operation's own wait, result readback or ownership cleanup.
export function initialWriteWindow(deadline: number): InitialWindow {
	const check = () => assert(Number.isSafeInteger(deadline) && deadline <= p3Deadline && Date.now() < deadline, initialInvalid);
	check();
	return { deadline, check };
}

type InitialJob = { namespace: string; sourceCommit: string; templateId?: string; outputDirectory?: string; grantPrivateKeyFile?: string };
type ModelPosition = { point: "batch" } | { point: "writer"; completed: readonly string[] } | { point: "outer" | "runner" };

// Sharing a reviewed batch window never substitutes for checking each job.
export function checkInitialPreflightJob(job: InitialJob) {
	assert(job.namespace === "agent-infra-preview-p3" && job.sourceCommit === p3Application, initialInvalid);
}

function modelScope(executorSha: string, job: InitialJob, approval: InitialRelay,
	position?: ModelPosition, digest?: string, grant?: string) {
	assert(position, initialInvalid);
	if (position.point === "batch") return currentP3Scope(executorSha, "model", position);
	assert(typeof job.templateId === "string", initialInvalid);
	let proof;
	if (digest !== undefined) {
		assert(job.outputDirectory && job.grantPrivateKeyFile && grant, initialInvalid);
		const directory = dirname(job.outputDirectory);
		assert(job.outputDirectory === join(directory, job.templateId + (position.point === "writer" ? "" : "-r1")) &&
			job.grantPrivateKeyFile === join(directory, "../../grant.pem"), initialInvalid);
		proof = { digest, grant, directory, approval };
	}
	return currentP3Scope(executorSha, "model", { ...position, templateId: job.templateId }, proof);
}

// Only the protected preview measurement and its private runner receive this
// bound. A child can stop a write, never renew the parent's window.
export function initialPreflightWindow(job: InitialJob, value: string,
	approval?: InitialRelay, env = process.env, position?: ModelPosition, digest?: string, grant?: string): InitialWindow & { reviewed?: P3Scope } {
	checkInitialPreflightJob(job);
	assert(/^[1-9]\d{12}$/u.test(value), initialInvalid);
	if (approval?.reviewId === undefined) return initialWriteWindow(Number(value));
	assert(approval.executorSha === env.GITHUB_SHA && approval.runId === env.GITHUB_RUN_ID &&
		approval.attempt === "1" && env.GITHUB_RUN_ATTEMPT === "1" && approval.deadline === Number(value), initialInvalid);
	const reviewed = modelScope(env.GITHUB_SHA!, job, approval, position, digest, grant);
	assert(reviewed.reviewId === approval.reviewId && approval.pendingAt >= reviewed.start &&
		approval.pendingAt <= Date.now(), initialInvalid);
	const path = env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE;
	assert(path && path.endsWith("/" + initialEvidenceFile), initialInvalid);
	const laneRoot = path.slice(0, -initialEvidenceFile.length - 1);
	const { window, evidence } = readInitialPackage(laneRoot, env, job.sourceCommit, approval.configurationSha256, reviewed);
	assert(window.deadline === approval.deadline && evidence.namespace.initialNetwork.networkSha256 === approval.networkSha256 &&
		evidence.namespace.uid === env.AGENT_INFRA_PREVIEW_NAMESPACE_UID, initialInvalid);
	window.check();
	return { ...window, reviewed };
}
