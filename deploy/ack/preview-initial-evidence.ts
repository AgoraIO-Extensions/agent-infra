import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { p3ProbeConfig, p3ProbePath, parseNetworkPolicyEvidence, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import { previewConfigurationArchivePath, previewConfigurationVersionPath, readConfigurationArchive, type PreviewConfigurationPackageV1 } from "./preview-configuration-package.ts";
import { assertP3InstallInputs, p3Application, p3Deadline, p3PackageStage } from "./preview-p3-sequence.ts";
import { bindFirstReceipt, firstNetworkBeforeUpdate, firstNetworkAfterUpdate, inspectFirstNetwork, type FirstNetworkInput, type FirstNetworkRecord, checkP3Installation, currentP3Scope, reviewedP3Window, type P3Action, type P3Scope } from "./preview-p3-scope.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";
import { privateBytesSync } from "./private-input.ts";
import type { InitialRelay } from "./template-model-egress.ts";

export const initialEvidenceFile = ".secrets/p3/evidence.json";
export const renewedEvidenceFile = ".secrets/p3/p3-first-network-v1.json";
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
		return verifyEvidence(value,applicationSha,executorSha,Buffer.from(value.files[initialEvidenceFile]!, "base64"),Date.now());
	} catch { throw new Error(initialInvalid); }
}

function verifyEvidence(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string, raw: Buffer, now: number) {
	try {
		const evidence = parseNetworkPolicyEvidence(JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(raw)));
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
		verifyNetworkPolicyEvidenceTime(evidence,now);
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
const renewedWindows = new WeakSet<InitialWindow>();
export function renewedInitialWindow(window: InitialWindow | undefined) {
	return !!window && renewedWindows.has(window);
}

// The sealed input is exactly the bytes emitted by writeAssembledEvidence.
// Compare rather than re-encode them for a caller or sign a normalization.
function assembled(bytes: Buffer) {
	const value = JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes));
	assert(bytes.equals(Buffer.from(JSON.stringify(value,null,2)+"\n")),initialInvalid);
	return bytes;
}

// The original evidence stays bound to M and its reservation time. It
// establishes the measurement input, never coverage for the new attempt.
export function originalProbeEvidence(value: PreviewConfigurationPackageV1, scope: P3Scope) {
	checkInitialPackage(value, scope);
	assert(scope.measurement, initialInvalid);
	const original = verifyEvidence(value,scope.sourceSha,scope.measurement.executorSha,
		Buffer.from(value.files[initialEvidenceFile]!, "base64"),scope.measurement.reservedAt);
	assert(original.nodes.length === 4, initialInvalid);
	return original;
}

export function inspectInstallationEvidence(value: PreviewConfigurationPackageV1, scope: P3Scope, input: FirstNetworkInput) {
	const original = originalProbeEvidence(value, scope);
	assert(scope.measurement && value.installationId === input.configuration.installationId &&
		value.namespaceUid === input.configuration.namespaceUid && value.version === input.configuration.version,initialInvalid);
	const next = verifyEvidence(value,scope.sourceSha,scope.executorSha,assembled(firstNetworkBeforeUpdate(scope,input)),Date.now());
	assert(next.nodes.length === 4 && original.nodes.length === 4 && Date.parse(next.observedAt) >= scope.start &&
		Date.parse(next.expiresAt) > Date.parse(original.expiresAt),initialInvalid);
	return next;
}

function renewedEvidence(value: PreviewConfigurationPackageV1, scope: P3Scope, input: FirstNetworkInput) {
	try {
		assert(scope.measurement && value.installationId === input.configuration.installationId &&
			value.namespaceUid === input.configuration.namespaceUid && value.version === input.configuration.version);
		// Only historical validation uses the original reservation time. Its
		// deadline is never applied to (or replaced in) the sealed archive.
		const previous = verifyEvidence(value,scope.sourceSha,scope.measurement.executorSha,
			Buffer.from(value.files[initialEvidenceFile]!, "base64"),scope.measurement.reservedAt);
		const sealed = inspectFirstNetwork(scope,input);
		const evidence = verifyEvidence(value,scope.sourceSha,scope.executorSha,assembled(sealed.bytes),Date.now());
		assert(evidence.nodes.length === 4 && previous.nodes.length === 4 &&
			Date.parse(evidence.observedAt) >= scope.start && Date.parse(evidence.expiresAt) > Date.parse(previous.expiresAt));
		return { evidence, original:sealed.original };
	} catch { throw new Error(initialInvalid); }
}

// Authenticate both the sealed bytes and the version of the one named
// object being read. A public record without those bytes is insufficient.
export function matchFirstNetwork(scope: P3Scope, input: FirstNetworkInput, record: FirstNetworkRecord,
	evidence: ReturnType<typeof verifyInitialEvidence>) {
	const verified = firstNetworkAfterUpdate(scope,input,record.networkEvidence,Date.now());
	assert(Date.parse(evidence.observedAt) === verified.record.observedAt &&
		Date.parse(evidence.expiresAt) === verified.record.expiresAt,initialInvalid);
	return verified;
}

export function initialPackageWindow(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string, scope?: P3Scope,
	input?: FirstNetworkInput) {
	if (scope) {
		assert(scope.executorSha === executorSha && scope.sourceSha === applicationSha, initialInvalid);
		checkInitialPackage(value, scope);
	}
	// For the first submission the sealed package is historical. It is
	// compared inside renewedEvidence, never used as the current proof.
	assert(Boolean(input) === Boolean(scope?.measurement), initialInvalid);
	const renewed = input && renewedEvidence(value,scope!,input);
	const evidence = renewed?.evidence ?? verifyInitialEvidence(value, applicationSha, executorSha);
	const trial = (scope?.measurement || scope?.action === "apply") && trialDigest(value);
	if (scope?.measurement) assert(trial, initialInvalid);
	const until = Date.parse(evidence.expiresAt);
	const window = scope ? reviewedP3Window(scope, until) : initialWriteWindow(Math.min(p3Deadline, until));
	if (scope?.action === "apply" && trial) applyTrials.set(window, { scope, sha256: trial, files: { ...value.files } });
	if (scope?.action === "apply") applyPackages.set(window, {
		scope, settings: value.files["environments/p3/template-preflight.json"]!,
		validationContext: { clusterUid: evidence.cluster.kubeSystemNamespaceUid, namespaceUid: evidence.namespace.uid, installationId: value.installationId },
	});
	if (renewed) renewedWindows.add(window);
	return { evidence, window, input, original:renewed?.original };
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
		checkProjectedTrial(window, sha256, settings, scope);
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
// The fixed name is outside the transported input set. Apply alone creates
// it, from the independently verified target. The stamp only detects a
// replacement between processes. It cannot supply a path, key or decision.
const receiptStamp = "AGENT_INFRA_P3_RECEIPT_IDENTITY";
type HeldNetwork = { entry: FirstNetworkRecord; input: FirstNetworkInput };
function heldReceipt(root: string, env: NodeJS.ProcessEnv) {
	const directory = join(root, ".secrets/p3");
	const path = join(directory, "first-submit.receipt");
	const attachment = join(directory, "first-submit.network");
	const current = join(root, renewedEvidenceFile);
	const identity = () => {
		const parts = [root, join(root, ".secrets"), directory, path, attachment, current];
		return JSON.stringify(parts.map((name, index) => {
			const stat = lstatSync(name, { bigint: true, throwIfNoEntry:false });
			assert(stat && realpathSync(name) === name && Number(stat.uid) === process.getuid?.());
			if (index < 3) {
				assert(stat.isDirectory() && (stat.mode & 0o077n) === 0n);
				return [String(stat.dev), String(stat.ino)];
			}
			assert(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o400n);
			return [String(stat.dev), String(stat.ino), String(stat.ctimeNs)];
		}));
	};
	const bytes = (name:string,max:number) => {
		const stamp = env[receiptStamp];
		assert(stamp && identity() === stamp);
		const answer = privateBytesSync(name,lstatSync(name),max);
		assert(identity() === stamp);
		return answer;
	};
	const read = () => new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(bytes(path,4096));
	const readNetwork = (scope:P3Scope) => {
		assert(identity() === env[receiptStamp]);
		const text = bytes(attachment,2*1024*1024);
		const { entry,input }: HeldNetwork = JSON.parse(text.toString("utf8"));
		assert(text.equals(Buffer.from(JSON.stringify({entry,input}))));
		const verified = firstNetworkAfterUpdate(scope,input,entry.networkEvidence,Date.now());
		assert(verified.bytes.equals(bytes(current,1024*1024)));
		return { entry,input };
	};
	const create = (name:string,raw:string|Buffer) => {
		const fd = openSync(name,constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW|constants.O_WRONLY,0o400);
		try {
			writeFileSync(fd,raw);
			const original = fstatSync(fd,{bigint:true});
			const live = lstatSync(name,{bigint:true});
			assert(original.dev === live.dev && original.ino === live.ino && original.ctimeNs === live.ctimeNs);
		} finally { closeSync(fd); }
	};
	return {directory,path,attachment,current,identity,read,readNetwork,create};
}

export function holdFirstReceipt(root: string, env: NodeJS.ProcessEnv, scope: P3Scope, raw: string, network?: HeldNetwork) {
	try {
		assert(scope.measurement && scope.action === "apply" && network && !Object.hasOwn(env,receiptStamp));
		const held = heldReceipt(root,env);
		assert(realpathSync(held.directory) === held.directory);
		for (const dir of [root, join(root, ".secrets"), held.directory]) {
			const stat = lstatSync(dir);
			assert(stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.());
		}
		for (const name of [held.path,held.attachment,held.current]) assert(!lstatSync(name,{throwIfNoEntry:false}));
		bindFirstReceipt(scope,env,()=>raw,()=>network.entry);
		const sealed = firstNetworkAfterUpdate(scope,network.input,network.entry.networkEvidence,Date.now());
		held.create(held.attachment,JSON.stringify(network));
		held.create(held.current,sealed.bytes);
		held.create(held.path,raw);
		env[receiptStamp]=held.identity();
		assert(isDeepStrictEqual(held.readNetwork(scope),network));
		assert(bindFirstReceipt(scope,env,held.read,()=>held.readNetwork(scope).entry) === raw);
	} catch { throw new Error(initialInvalid); }
}

export function readInitialPackage(laneRoot: string, env: NodeJS.ProcessEnv, applicationSha: string,
	configurationSha256: string, reviewed?: P3Scope) {
	let value: PreviewConfigurationPackageV1;
	let renewal: HeldNetwork | undefined;
	try {
		const file = (name: string) => {
			const path = join(laneRoot, name);
			assert(realpathSync(path) === path && lstatSync(path).nlink === 1, initialInvalid);
			return path;
		};
		if (reviewed?.measurement) {
			const held = heldReceipt(laneRoot,env);
			renewal = held.readNetwork(reviewed);
			bindFirstReceipt(reviewed,env,held.read,()=>held.readNetwork(reviewed).entry);
		}
		else assert(!Object.hasOwn(env, receiptStamp));
		const archivePath = file(previewConfigurationArchivePath);
		const stat = lstatSync(archivePath);
		assert(stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= 18 * 1024 * 1024, initialInvalid);
		const archive = readConfigurationArchive(readFileSync(archivePath));
		const { binding } = archive;
		value = archive.package;
		assert(binding.packageSha256 === configurationSha256 && (reviewed || p3PackageStage(value) === "install") &&
			binding.sourceSha === env.PREVIEW_PRIVATE_SHA && binding.version === env.PREVIEW_CONFIGURATION_VERSION &&
			isDeepStrictEqual(binding, JSON.parse(privateBytesSync(file(previewConfigurationVersionPath)).toString())) &&
			(!renewal || isDeepStrictEqual(binding,renewal.input.configuration)) &&
			file(renewal ? renewedEvidenceFile : initialEvidenceFile) === env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE, initialInvalid);
		// Compare the projections used by the writer with the sealed package.
		// The material descriptor identifies the version, not the secret values.
		const originals = [initialEvidenceFile];
		if (reviewed) originals.push("environments/p3/lane.json", "environments/p3/deploy-materials.json",
			".secrets/p3/material/installation.json", "environments/p3/template-preflight.json",
			".secrets/p3/config/worker/session-capacity.json");
		for (const name of originals)
			assert(privateBytesSync(file(name)).toString("base64") === value.files[name], initialInvalid);
	} catch { throw new Error(initialInvalid); }
	const checked = initialPackageWindow(value, applicationSha, env.GITHUB_SHA!, reviewed,renewal?.input);
	if (renewal) matchFirstNetwork(reviewed!,renewal.input,renewal.entry,checked.evidence);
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
	const file = reviewed.measurement ? renewedEvidenceFile : initialEvidenceFile;
	assert(path && path.endsWith("/" + file), initialInvalid);
	const laneRoot = path.slice(0, -file.length - 1);
	const { window, evidence } = readInitialPackage(laneRoot, env, job.sourceCommit, approval.configurationSha256, reviewed);
	assert(window.deadline === approval.deadline && evidence.namespace.initialNetwork.networkSha256 === approval.networkSha256 &&
		evidence.namespace.uid === env.AGENT_INFRA_PREVIEW_NAMESPACE_UID, initialInvalid);
	window.check();
	return { ...window, reviewed };
}
