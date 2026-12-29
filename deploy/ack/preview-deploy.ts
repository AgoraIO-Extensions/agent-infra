import assert from "node:assert/strict";
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gzipSync } from "node:zlib";
import { assertSourceOnMain } from "../release/image-mirror.ts";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import { dispatchSha, loadAppSourceScripts, requireAppSourceChart } from "./app-executor.ts";
import { parseNetworkPolicyEvidence, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import type { PreviewAcceptance } from "./preview-accept.ts";
import { precheckBrowserSite, readPreviewBrowserSite } from "./preview-browser-acceptance-site.ts";
import { readPreviewCandidateWithdrawalAdoption, readPendingPreviewCandidateAdoption, verifyPreviewCandidatePlanScope } from "./preview-candidate-adoption.ts";
import { bootstrapPreviewInstallation, checkPreparedP3Namespace, prepareP3StatusAccess, preparePreviewNamespace, prepareReplacementNamespace, validatePreviewRoleBindings } from "./preview-bootstrap.ts";
import { previewConfigurationControlNamespace, previewConfigurationSourceName } from "./preview-configuration-package.ts";
import { projectPreviewDeployMaterials } from "./preview-deploy-materials.ts";
import { initialMaterialWindow, initialReviewedHead, initialTrialBeforeBootstrap, renewedInitialWindow, type InitialWindow } from "./preview-initial-evidence.ts";
import { supplyExecutorHistory } from "./preview-p3-history.ts";
import { previewPiCheckpointSelection } from "./pi-checkpoint-pod-loss.ts";
import { p3Application, p3Deadline, p3SequenceError } from "./preview-p3-sequence.ts";
import { p3ScopeError } from "./preview-p3-scope.ts";
import { parsePreviewOrdinaryDiff, previewOrdinaryReclaimAnnotation, requirePreviewOrdinaryDiffReclaimed, verifyPreviewOrdinaryDiffReadback, verifyPreviewOrdinaryDiffReclaim } from "./preview-ordinary-diff.ts";
import { readInputs, slotKubeconfig, type P3Input } from "./preview-deployment-inputs.ts";
import { destroyPreviewInstallation } from "./preview-destroy.ts";
import { installedPreviewImages, loadPreviewLane, observeDestroyTarget, persistPreviewMaterial, preparePreviewDeployment, preparePreviewDestroy, previewReadyReplacement, restorePreviewMaterial } from "./preview-installation.ts";
import { previewReplacementRecord, type PreviewReplacement } from "./preview-replacement.ts";
import { previewRecoveryTarget, type PreviewRecoveryTarget } from "./preview-recovery-input.ts";
import { admitPreviewRecovery } from "./preview-recovery.ts";
import { bootstrapBranchHash, readDestroyTarget } from "./preview-release.ts";
import { acceptPreviewPiCheckpointIfSelected } from "./preview-pi-checkpoint-accept.ts";
import { previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import type { samplePreviewBrowserSources } from "./preview-source-run.ts";
import { previewPendingCleanupLog, previewSourceCleanupTarget, readPreviewSourceRecovery } from "./preview-source-sampling.ts";
import { completedAttempt, updateSlot } from "./preview-slot-writer.ts";
import { main as previewStatus, previewRun, previewSource } from "./preview-status.ts";
import type { pinOrdinaryPreflight } from "./preview-template-preflight.ts";
import { checkoutSource } from "./source-checkout.ts";
import { stepErrorCodes, stepErrorCodesText } from "./step-error-codes.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const gitSha = /^[a-f0-9]{40}$/u;
const branchHash = (branch: string) => createHash("sha256").update(branch).digest("hex");
export type Inputs = { slot: PreviewSlot } & ({ command: "deploy"; branch: string; sourceSha: string; replace: boolean; recovery?: PreviewRecoveryTarget } | { command: "prepare-namespace"; branch: string; sourceSha: string } | { command: "sample-browser-source"; branch: string; sourceSha: string } | { command: "cleanup-browser-source"; original: ReturnType<typeof previewRun> } | { command: "destroy" } | { command: "accept"; checkpoint?: string });

type NetworkPolicyEnvironment = {
	AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: string;
	AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE?: string;
};

export function networkPolicyEnvironment(laneRoot: string, slot: PreviewSlot = "p1", window?: InitialWindow): NetworkPolicyEnvironment {
	const privateDirectory = (path: string) => {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		assert(path.startsWith("/") && stat?.isDirectory() && !stat.isSymbolicLink() &&
			(stat.mode & 0o077) === 0 && stat.uid === process.getuid?.() && realpathSync(path) === path,
			"PREVIEW_NETWORKPOLICY_INPUT_PATH_INVALID");
	};
	privateDirectory(laneRoot);
	const root = realpathSync(laneRoot);
	const secrets = join(root, ".secrets");
	privateDirectory(secrets);
	const directory = join(secrets, previewSlot(slot));
	privateDirectory(directory);
	assert(realpathSync(directory) === directory, "PREVIEW_NETWORKPOLICY_INPUT_PATH_INVALID");
	const privateFile = (name: string) => {
		const file = join(directory, name);
		const stat = lstatSync(file, { throwIfNoEntry: false });
		assert(stat?.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && (stat.mode & 0o077) === 0 &&
			stat.uid === process.getuid?.() && realpathSync(file) === file, "PREVIEW_NETWORKPOLICY_INPUT_INVALID");
		return file;
	};
	const environment: NetworkPolicyEnvironment = {
		AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: privateFile(slot === "p3" && renewedInitialWindow(window)
			? "p3-first-network-v1.json" : "evidence.json"),
	};
	const config = join(directory, "networkpolicy-config.json");
	if (lstatSync(config, { throwIfNoEntry: false })) {
		environment.AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE = privateFile("networkpolicy-config.json");
	}
	return environment;
}

export function previewCommand(env: NodeJS.ProcessEnv): Inputs {
	assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main" &&
		env.GITHUB_REF_PROTECTED === "true" && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_WORKFLOW_REF === repository + "/.github/workflows/deploy-preview.yml@refs/heads/main" &&
		gitSha.test(env.GITHUB_SHA ?? "") && gitSha.test(env.PREVIEW_PRIVATE_SHA ?? "") && env.RUNNER_TEMP,
		"PREVIEW_EXECUTOR_UNTRUSTED");
	const run = previewRun(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
	const inputs = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs;
	const recovery = inputs && previewRecoveryTarget(inputs);
	const slot = previewSlot(inputs?.slot);
	const original = previewSourceCleanupTarget(inputs, run.runId);
	if (original) return { slot, command: "cleanup-browser-source", original };
	const checkpoint = previewPiCheckpointSelection(inputs, env.GITHUB_RUN_ATTEMPT);
	if (inputs?.command === "accept") return { slot, command: "accept", ...(checkpoint === undefined ? {} : { checkpoint }) };
	if (inputs?.command === "destroy") {
		assert(inputs.confirm_slot === slot, "PREVIEW_DESTROY_CONFIRMATION_REQUIRED");
		return { slot, command: "destroy" };
	}
	if (inputs?.command === "prepare-namespace") {
		assert([undefined, false, "false"].includes(inputs.replace) && !inputs.confirm_slot, "PREVIEW_NAMESPACE_PREPARE_INVALID");
		return { slot, command: "prepare-namespace", ...previewSource(inputs.branch, inputs.source_sha) };
	}
	if (inputs?.command === "sample-browser-source") {
		assert([undefined, false, "false"].includes(inputs.replace) && !inputs.confirm_slot &&
			!inputs.recovery_target && !inputs.pi_checkpoint_sample_sha256 && ![true, "true"].includes(inputs.check_access),
			"PREVIEW_SOURCE_SAMPLING_INPUT_INVALID");
		return { slot, command: "sample-browser-source", ...previewSource(inputs.branch, inputs.source_sha) };
	}
	assert(inputs?.command === "deploy", "PREVIEW_COMMAND_INVALID");
	assert([undefined, false, true, "false", "true"].includes(inputs.replace), "PREVIEW_REPLACE_INPUT_INVALID");
	return { slot, command: "deploy", ...previewSource(inputs.branch, inputs.source_sha), replace: inputs.replace === true || inputs.replace === "true",
		...(recovery ? { recovery } : {}) };
}

export type PreviewExecutor = { dispatchSha: string; sha: string; relation: "dispatch" };
type PreviewAppSourceIo = {
	checkout(sha: string, directory: string): void;
	onMain(sha: string, env: NodeJS.ProcessEnv): boolean;
};
export const previewAppSourceIo: PreviewAppSourceIo = {
	checkout: checkoutSource,
	onMain: (sha, env) => ["ahead", "identical"].includes(previewArtifactReader(env, env.GH_TOKEN).json(`compare/${sha}...main`)?.status),
};

export function checkoutReviewedExecutor(dispatch: string, directory: string, window: InitialWindow) {
	const head = initialReviewedHead(window, dispatch);
	checkoutSource(dispatch, directory, () => {
		window.check();
		supplyExecutorHistory(directory, dispatch, head, window.deadline);
		window.check();
	});
}

/** Workflow Spec §10.2 and §10.3 「源码传输」: a preview deploy takes only its chart, then its scripts, from the selected source. */
export function selectPreviewAppSource(sourceSha: string, dispatchRoot: string, work: string, env: NodeJS.ProcessEnv,
	io = previewAppSourceIo): { root: string; modules: string[] } {
	let root = dispatchRoot;
	if (sourceSha !== env.GITHUB_SHA) {
		assert(io.onMain(sourceSha, env), "PREVIEW_SOURCE_NOT_ON_MAIN");
		root = join(work, "app");
		io.checkout(sourceSha, root);
	}
	return { root, modules: requireAppSourceChart(root, "PREVIEW_APP_SOURCE_UNSUPPORTED") };
}

export function writeRelease(path: string, encoded: string, branch: string, sourceSha: string, images: { pullPrefix?: string; releasePullPrefix?: string } | undefined, selected: PreviewSlot = "p1") {
	assert(encoded && encoded.length < 64 * 1024, "PREVIEW_RELEASE_INVALID");
	const release = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
	assert(release.source?.repository === repository && release.source.sha === sourceSha &&
		release.source.branchSha256 === branchHash(branch) && !Object.hasOwn(release.source, "branch"), "PREVIEW_RELEASE_INVALID");
	assert(release.source.previewSlot === previewSlot(selected) && typeof images?.pullPrefix === "string" && images.pullPrefix.length > 0 &&
		!images.pullPrefix.includes("/preview/") && images.releasePullPrefix === images.pullPrefix + "/preview/" + selected, "PREVIEW_RELEASE_REPOSITORY_INVALID");
	release.source.branch = branch;
	writeFileSync(path, JSON.stringify(release), { mode: 0o600, flag: "wx" });
}

export function openPreviewLog(file: string) {
	// Private preflight processes also open this file. Every writer must append.
	return openSync(file, "ax", 0o600);
}

export function savePreviewLog(file: string, run: string, attempt: string, save: (body: string) => void, slot: PreviewSlot = "p1"): number {
	previewRun(run, attempt);
	const selected = previewSlot(slot);
	const logNamespace = previewNamespace(selected) + "-logs";
	const fd = openSync(file, "r");
	const buffer = Buffer.alloc(512 * 1024);
	let part = 0;
	try {
		let count: number;
		while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
			part++;
			save(JSON.stringify({ apiVersion: "v1", kind: "Secret", immutable: true, type: "Opaque",
				metadata: { name: `preview-log-${run}-${attempt}-${part}`, namespace: logNamespace,
					labels: { "agent-infra.agora.io/preview-log": selected } },
				data: { "output.log.gz": gzipSync(buffer.subarray(0, count)).toString("base64") } }));
		}
		return part;
	} finally {
		closeSync(fd);
	}
}

export function previewFailureCode(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	if (message === p3ScopeError) return message;
	return /^(PREVIEW_[A-Z_]+)(?::\s|$)/u.exec(message)?.[1] ?? "PREVIEW_DEPLOYMENT_FAILED";
}

// A child process failure carries its output on the error or its cause chain. Only the
// error codes of that output reach the public result (workflow Spec §10.3).
export function previewStepErrorCodes(error: unknown): string[] | undefined {
	const parts: string[] = [];
	let step = false;
	let level: unknown = error;
	for (let depth = 0; depth <= 4 && level !== null && typeof level === "object"; depth++) {
		for (const key of ["stdout", "stderr"]) {
			if (!Object.hasOwn(level, key)) continue;
			step = true;
			const value: unknown = (level as Record<string, unknown>)[key];
			if (typeof value === "string") parts.push(value);
			else if (Buffer.isBuffer(value)) parts.push(value.toString("utf8"));
		}
		level = (level as { cause?: unknown }).cause;
	}
	return step ? stepErrorCodes(parts.join("\n")) : undefined;
}

// A child writing to the private log fails with the output it wrote there, so the result
// still lists that step's error codes while the text stays in the log.
export function loggedChild(file: string, fd: number, command: string, args: string[], options: Omit<ExecFileSyncOptions, "stdio">) {
	const start = fstatSync(fd).size;
	try {
		execFileSync(command, args, { ...options, stdio: ["ignore", fd, fd] });
	} catch (error) {
		let stdout = "";
		try {
			stdout = readFileSync(file).subarray(start).toString("utf8");
		} catch {}
		throw Object.assign(error as Error, { stdout });
	}
}

type DestroyObservation = ReturnType<typeof observeDestroyTarget>;
type DestroyTarget = Pick<DestroyObservation, "namespaceHash" | "versionHash"> & {images: ReturnType<typeof installedPreviewImages>};

function captureDestroyTarget(original: NodeJS.ProcessEnv) {
	const request = previewCommand(original);
	assert(request.command === "destroy" && original.GITHUB_RUN_ATTEMPT === "1", "PREVIEW_DESTROY_TARGET_INVALID");
	const work = mkdtempSync(join(original.RUNNER_TEMP!, "preview-destroy-"));
	try {
		const kubeconfig = slotKubeconfig(work, original);
		const laneRoot = readInputs(work, kubeconfig, original.PREVIEW_PRIVATE_SHA!, original, request.slot);
		const slot = { id: request.slot, laneRoot, kubeconfig };
		const before = observeDestroyTarget(slot, original.GITHUB_RUN_ID!);
		const images = before.namespaceHash ? installedPreviewImages(slot, before.namespaceHash) : [];
		const after = observeDestroyTarget(slot, original.GITHUB_RUN_ID!);
		assert(after.namespaceHash === before.namespaceHash && after.versionHash === before.versionHash, "PREVIEW_DESTROY_TARGET_CHANGED");
		writeFileSync(join(original.RUNNER_TEMP!, "preview-destroy-target.json"), JSON.stringify({
			runId: original.GITHUB_RUN_ID, attempt: "1", executor: original.GITHUB_SHA, slot: request.slot,
			namespaceHash: before.namespaceHash, versionHash: before.versionHash, images,
		}) + "\n", { mode: 0o600, flag: "wx" });
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** A retry may finish the original deletion or confirm that its namespace is already gone. */
export function confirmDestroyTarget(target: DestroyTarget, live: DestroyObservation, uid: string | undefined) {
	const { namespaceHash, versionHash, resuming } = live;
	assert(Array.isArray(target.images) && (target.namespaceHash === null
		? target.versionHash === null && target.images.length === 0
		: /^[a-f0-9]{64}$/u.test(target.namespaceHash) && /^[a-f0-9]{64}$/u.test(target.versionHash ?? "")), "PREVIEW_DESTROY_TARGET_INVALID");
	if (!target.namespaceHash) {
		assert(namespaceHash === null, "PREVIEW_DESTROY_TARGET_CHANGED");
		return;
	}
	assert((namespaceHash === null || (namespaceHash === target.namespaceHash && (versionHash === target.versionHash || resuming))) &&
		uid && createHash("sha256").update(uid).digest("hex") === target.namespaceHash, "PREVIEW_DESTROY_TARGET_CHANGED");
	return uid;
}

function verifyPreparationSource(branch: string, sourceSha: string, env: NodeJS.ProcessEnv) {
	assert(env.GH_TOKEN, "PREVIEW_SOURCE_INVALID");
	const { json } = previewArtifactReader(env, env.GH_TOKEN);
	const ref = json("git/ref/heads/" + branch.split("/").map(encodeURIComponent).join("/"));
	assert(ref.ref === "refs/heads/" + branch && ref.object?.type === "commit" && gitSha.test(ref.object.sha), "PREVIEW_SOURCE_INVALID");
	for (const head of new Set([ref.object.sha, env.GITHUB_SHA!])) {
		if (head !== sourceSha) assertSourceOnMain(json(`compare/${sourceSha}...${head}?per_page=1`));
	}
}

export function verifyPreviewEvidenceNamespace(evidenceFile: string, slot: PreviewSlot, clusterUid: string, uid: string | undefined, now = Date.now()) {
	try {
		const evidence = parseNetworkPolicyEvidence(JSON.parse(readFileSync(evidenceFile, "utf8")));
		assert(uid && evidence.cluster.kubeSystemNamespaceUid === clusterUid && evidence.namespace.name === previewNamespace(slot) && evidence.namespace.uid === uid);
		verifyNetworkPolicyEvidenceTime(evidence, now);
	} catch {
		throw new Error("PREVIEW_NETWORKPOLICY_INPUT_INVALID");
	}
}

type PreviewWriterIo = {
	checkout?: PreviewAppSourceIo["checkout"];
	kube?: (args: string[], input?: string) => string;
	samplingNetwork?: Parameters<typeof samplePreviewBrowserSources>[0]["external"];
};

export function reclaimPreviewOrdinaryDiff(
	kube: (args: string[], input?: string) => string,
	descriptor: unknown,
	expectedSource: { uid: string; resourceVersion: string },
	mode: "normal" | "abort",
) {
	const object = JSON.parse(kube(["get", "secret", previewConfigurationSourceName, "-n", previewConfigurationControlNamespace, "-o", "json"]));
	const source = object.metadata;
	assert(source?.uid === expectedSource.uid && source?.resourceVersion === expectedSource.resourceVersion, "PREVIEW_ORDINARY_RECLAIM_SOURCE_CHANGED");
	const existing = source.annotations?.[previewOrdinaryReclaimAnnotation];
	if (existing) {
		let saved;
		try { saved = JSON.parse(existing); } catch { saved = undefined; }
		assert(saved?.mode === "normal" || saved?.mode === "abort", "PREVIEW_ORDINARY_RECLAIM_CONFLICT");
		assert(saved.complete === true && saved.mode === mode, "PREVIEW_ORDINARY_RECLAIM_CONFLICT");
		const readback = { ...saved, uid: source.uid, resourceVersion: source.resourceVersion };
		verifyPreviewOrdinaryDiffReclaim({ descriptor, readback, mode, expectedSource: { uid: source.uid, resourceVersion: source.resourceVersion } });
		requirePreviewOrdinaryDiffReclaimed(readback);
		return readback;
	}
	const annotation = JSON.stringify({ schemaVersion: 1, mode, uid: source.uid, resourceVersion: source.resourceVersion, creator: parsePreviewOrdinaryDiff(descriptor).previousApply.creator, complete: true });
	object.metadata.annotations = { ...(source.annotations ?? {}), [previewOrdinaryReclaimAnnotation]: annotation };
	kube(["replace", "-f", "-", "-o", "name"], JSON.stringify(object));
	const after = JSON.parse(kube(["get", "secret", previewConfigurationSourceName, "-n", previewConfigurationControlNamespace, "-o", "json"])).metadata;
	const saved = JSON.parse(after?.annotations?.[previewOrdinaryReclaimAnnotation] ?? "");
	const readback = { ...saved, uid: after?.uid, resourceVersion: after?.resourceVersion };
	verifyPreviewOrdinaryDiffReclaim({ descriptor, readback, mode, expectedSource: { uid: after?.uid, resourceVersion: after?.resourceVersion } });
	requirePreviewOrdinaryDiffReclaimed(readback);
	return readback;
}

export async function deployPreview(original: NodeJS.ProcessEnv, io: PreviewWriterIo = {}): Promise<void> {
	const inputs = previewCommand(original);
	const dispatch = dispatchSha(original)!;
	const namespace = previewNamespace(inputs.slot);
	const logNamespace = namespace + "-logs";
	const work = realpathSync(mkdtempSync(join(original.RUNNER_TEMP!, "preview-deployment-")));
	const log = join(work, "command.log");
	const fd = openPreviewLog(log);
	let config: string | undefined;
	let logsReady = false;
	const recovery = inputs.command === "deploy" && inputs.recovery ? {
		kind: "preview-recovery-admission", outcome: "not-admitted" as "not-admitted" | "admitted", slot: inputs.slot,
		...previewRun(original.GITHUB_RUN_ID, original.GITHUB_RUN_ATTEMPT), executor: original.GITHUB_SHA, privateSha: original.PREVIEW_PRIVATE_SHA,
		sourceSha: inputs.sourceSha, branchSha256: branchHash(inputs.branch), namespace, ...inputs.recovery,
	} : undefined;
	const result: { slot: PreviewSlot; command: string; passed: boolean; executor: PreviewExecutor; appModules?: string[]; revision?: number; sourceSha?: string; logParts?: number; accept?: PreviewAcceptance; piCheckpointPodLoss?: { boundary: "midturn" | "after-confirm"; deletion: "accepted" }; state?: "destroyed" | "empty" | "namespace-prepared" | "replacement-prepared"; namespace?: string; namespaceUid?: string; errorCodes?: string[] } = {
		slot: inputs.slot, command: inputs.command, passed: false, executor: { dispatchSha: dispatch, sha: dispatch, relation: "dispatch" },
	};
	const kube = io.kube ?? ((args: string[], input?: string) => execFileSync("kubectl",
		["--kubeconfig", config!, "--request-timeout=30s", ...args], { input, env: original, encoding: "utf8",
			timeout: 60_000, maxBuffer: 32 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }).trim());
	let ordinaryReclaim: (mode: "normal" | "abort") => void = () => {};
	try {
		config = slotKubeconfig(work, original);
		if (inputs.command === "prepare-namespace") {
			verifyPreparationSource(inputs.branch, inputs.sourceSha, original);
			const laneRoot = readInputs(work, config, original.PREVIEW_PRIVATE_SHA!, original, inputs.slot);
			Object.assign(result, preparePreviewNamespace({ id: inputs.slot, laneRoot, kubeconfig: config }, original, kube), { passed: true });
			return;
		}
		const reviewedInstall = inputs.command === "deploy" && inputs.slot === "p3" && inputs.sourceSha === p3Application &&
			inputs.branch === "main" && Date.now() >= p3Deadline;
		const checkLogStorage = () => {
			assert(kube(["auth", "can-i", "create", "secrets", "-n", logNamespace]) === "yes", "PREVIEW_LOG_STORAGE_UNAVAILABLE");
			logsReady = !recovery;
		};
		// Even auth can-i submits an access review. Defer it until the
		// protected input, prepared namespace, projection and trial scope match.
		if (!reviewedInstall) checkLogStorage();
		appendFileSync(fd, inputs.command + " " + inputs.slot + "\n");
		let sequence: P3Input | undefined;
		const laneRoot = readInputs(work, config, original.PREVIEW_PRIVATE_SHA!, original, inputs.slot, value => { sequence = value; });
		if (inputs.command === "deploy" && inputs.slot === "p3" && inputs.sourceSha === p3Application && inputs.branch === "main")
			assert(sequence, p3SequenceError);
		const initial = sequence?.initialWindow;
		let ordinary: ReturnType<typeof pinOrdinaryPreflight> | undefined;
		const ordinaryGate = (phase: "reserve" | "deliver" | "apply") => {
			ordinary?.readCurrent();
			if (!sequence?.ordinary || !sequence.sourceIdentity) return;
			verifyPreviewOrdinaryDiffReadback({ descriptor: sequence.ordinary, phase,
				source: sequence.sourceIdentity, expectedSource: sequence.sourceIdentity });
		};
		ordinaryReclaim = (mode) => {
			if (!sequence?.ordinary || !sequence.sourceIdentity) return;
			// The deploy identity cannot mutate p3-input-source. Publisher-side
			// projection must persist this normal/abort fact before the next stage.
			void mode;
		};
		const slot = { id: inputs.slot, laneRoot, kubeconfig: config };
		const lane = loadPreviewLane(slot);
		assert(lane.namespace === namespace && kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === lane.cluster.kubeSystemUid,
			"PREVIEW_TARGET_INVALID");
		const checkout = join(work, "main");
		const releaseFile = join(work, "release.json");
		const filters = ["--filter", "@agent-infra/platform-core...", "--filter", "@agent-infra/agent-runtime...",
			"--filter", "@agent-infra/model-catalog...", "--filter", "@agent-infra/image-registry..."];
		const dependencies = ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", ".", "--filter", "@agent-infra/platform-worker", ...filters];
		// Reuse only this Apply's store for the two frozen installations.
		// Neither installation needs the writer's credentials or log.
		let trialHome: string | undefined;
		const installTrial = (cwd: string) => {
			trialHome ??= mkdtempSync(join(work, "parser-"));
			execFileSync("pnpm", [...dependencies, "--store-dir", join(trialHome, "store")], {
				cwd, timeout: 15 * 60_000, stdio: "ignore",
				env: { PATH: original.PATH, HOME: trialHome, TMPDIR: trialHome, CI: "true" },
			});
		};
		const buildPreflight = (cwd: string, env: NodeJS.ProcessEnv) => {
			const options = { env, cwd, timeout: 15 * 60_000 };
			if (!trialHome) loggedChild(log, fd, "pnpm", dependencies, options);
			else if (cwd !== checkout) installTrial(cwd);
			loggedChild(log, fd, "pnpm", [...filters, "run", "build"], options);
		};
		if (inputs.command === "cleanup-browser-source") {
			assert(original.GH_TOKEN && original.RUNNER_ENVIRONMENT === "self-hosted", "PREVIEW_EXECUTOR_UNTRUSTED");
			const { runId, attempt } = inputs.original;
			const identity = JSON.parse(readFileSync(join(laneRoot, ".secrets", inputs.slot, "material/installation.json"), "utf8"));
			const evidence = readPreviewSourceRecovery({ slot: inputs.slot, namespace, run: runId, attempt,
				clusterUid: lane.cluster.kubeSystemUid, namespaceUid: identity.namespaceUid, installationId: identity.installationId },
			kube, (tool, args) => execFileSync(tool, args, { env: original, encoding: "utf8", stdio: "pipe", timeout: 60_000 }));
			const { binding, records, probes } = evidence;
			const operation = { run: runId, attempt, namespaceUid: binding.namespaceUid, installationId: binding.installationId };
			const checkCurrent = () => {
				const { metadata } = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"]));
				assert(metadata?.name === namespace && metadata.uid === operation.namespaceUid && !metadata.deletionTimestamp &&
					metadata.labels?.["agent-infra.agora.io/environment"] === inputs.slot &&
					metadata.labels?.["agent-infra.agora.io/preview-status"] === "ready" &&
					metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === operation.installationId &&
					kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === binding.clusterUid,
				"PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
			};
			const inventory = () => {
				const { items } = JSON.parse(kube(["get", "pods,configmaps,networkpolicies", "-n", namespace,
					"-l", "agent-infra.agora.io/preview-source-sample", "-o", "json"]));
				assert(Array.isArray(items), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
				return items;
			};
			const journal = (entry: object) => appendFileSync(fd, JSON.stringify(entry) + "\n");
			checkCurrent();
			journal({ phase: "sampling-cleanup-binding", slot: inputs.slot, namespace, namespaceUid: binding.namespaceUid,
				executor: dispatch, ...previewRun(original.GITHUB_RUN_ID, original.GITHUB_RUN_ATTEMPT),
				originalRun: runId, originalAttempt: attempt, originalExecutor: evidence.executor, sourceSha: binding.sourceSha });
			const executorRoot = fileURLToPath(new URL("../../", import.meta.url));
			buildPreflight(executorRoot, original);
			const { recoverPreviewSourcePlacement } = await import("./preview-source-placement.ts");
			const resources = inventory();
			const pendingCleanup = previewPendingCleanupLog(inputs.slot, runId, attempt, kube);
			const liveReleased = resources.some((item: any) => item.kind === "Pod" && item.status?.phase === "Pending" &&
				!item.spec?.schedulingGates?.length && records.some(row => row.name === item.metadata?.name &&
					row.phase === "placement-release-intent" && row.uid === item.metadata.uid) &&
				!records.some(row => row.name === item.metadata?.name && row.phase === "placement-terminal"));
			let render: import("./preview-source-placement.ts").PendingCleanup["render"];
			if (liveReleased) {
				const frozen = join(work, "original-executor");
				(io.checkout ?? checkoutSource)(evidence.executor, frozen);
				buildPreflight(frozen, original);
				const { frozenPreviewPendingLayout } = await import("./preview-source-run.ts");
				render = await frozenPreviewPendingLayout({ slot, lane, binding, frozen, kube });
			}
			const relevant = recoverPreviewSourcePlacement({ resources, namespace, operation,
				sourceCommit: binding.sourceSha, records, probes, kube, checkCurrent, journal, pendingCleanup: { ...pendingCleanup, render } });
			checkCurrent();
			assert(!inventory().some(relevant), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
			journal({ phase: "sampling-cleanup-complete", originalRun: runId, originalAttempt: attempt });
			Object.assign(result, { namespace, namespaceUid: binding.namespaceUid, passed: true });
			return;
		}
		if (inputs.command === "sample-browser-source") {
			verifyPreparationSource(inputs.branch, inputs.sourceSha, original);
			const checkoutCommit = io.checkout ?? checkoutSource;
			checkoutCommit(original.GITHUB_SHA!, checkout);
			const app = selectPreviewAppSource(inputs.sourceSha, checkout, work, original, { ...previewAppSourceIo, checkout: checkoutCommit });
			writeRelease(releaseFile, original.PREVIEW_RELEASE ?? "", inputs.branch, inputs.sourceSha, lane.images, inputs.slot);
			buildPreflight(checkout, original);
			const { samplePreviewBrowserSources } = await import(pathToFileURL(join(checkout, "deploy/ack/preview-source-run.ts")).href);
			const { inputs: requested } = JSON.parse(readFileSync(original.GITHUB_EVENT_PATH!, "utf8"));
			const receipt = await samplePreviewBrowserSources({
				slot, app: app.root, release: JSON.parse(readFileSync(releaseFile, "utf8")), executor: dispatch, kube,
				run: previewRun(original.GITHUB_RUN_ID, original.GITHUB_RUN_ATTEMPT),
				runner: original.RUNNER_NAME, runnerEnvironment: original.RUNNER_ENVIRONMENT,
				browserDeclaration: requested.browser_declaration,
				external: io.samplingNetwork,
				journal: (entry: object) => appendFileSync(fd, JSON.stringify(entry) + "\n"),
			});
			Object.assign(result, { sourceSha: inputs.sourceSha, namespace, namespaceUid: receipt.namespaceUid, passed: true });
			return;
		}
		const env: NodeJS.ProcessEnv = {
			...original, PREVIEW_SLOT: inputs.slot, GITHUB_WORKSPACE: checkout, AGENT_INFRA_KUBECONFIG: config,
			AGENT_INFRA_RELEASE_FILE: releaseFile,
			AGENT_INFRA_STATE_DIR: join(work, "state"), AGENT_INFRA_RELAY_KEY_FILE: join(laneRoot, ".secrets", inputs.slot, "material/relay-key"),
			AGENT_INFRA_PREVIEW_LOG_FILE: log,
		};
		let network = inputs.command === "deploy" && !inputs.replace ? networkPolicyEnvironment(laneRoot, inputs.slot, initial) : undefined;
		Object.assign(env, network);
		const record = previewReplacementRecord(inputs.slot, kube);
		const writer = previewRun(original.GITHUB_RUN_ID, original.GITHUB_RUN_ATTEMPT);
		const readNamespace = () => {
			const live = kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]);
			return live ? JSON.parse(live).metadata : undefined;
		};
		const annotation = (name: string) => `agent-infra.agora.io/${inputs.slot}-${name}`;
		const checkEvidence = (uid: string | undefined) => {
			assert(network, "PREVIEW_NETWORKPOLICY_INPUT_INVALID");
			verifyPreviewEvidenceNamespace(network.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE, inputs.slot, lane.cluster.kubeSystemUid, uid);
		};
		const prepareReplacement = (claim: PreviewReplacement) => {
			assert(inputs.command === "deploy" && inputs.replace && claim.runId === writer.runId && claim.sourceSha === inputs.sourceSha &&
				claim.branchSha256 === branchHash(inputs.branch), "PREVIEW_REPLACE_TARGET_CHANGED");
			const prepared = prepareReplacementNamespace(slot, env, kube, claim, inputs.branch);
			record.bindSuccessor(claim, prepared.namespaceUid);
			Object.assign(result, prepared, { passed: true });
		};
		let resumePreparation: PreviewReplacement | undefined;
		let continuedUid: string | undefined;
		let p3Namespace: ReturnType<typeof readNamespace>;
		const assertEvidenceCurrent = () => {
			if (!network || inputs.command !== "deploy") return;
			const metadata = readNamespace();
			const preparedSource = metadata?.annotations?.[annotation("prepared-source")];
			if (inputs.slot === "p1" && !preparedSource && !continuedUid) return;
			assert(metadata?.name === namespace && metadata.labels?.["agent-infra.agora.io/environment"] === inputs.slot &&
				!metadata.deletionTimestamp, "PREVIEW_NAMESPACE_PREPARE_INVALID");
			if (preparedSource && metadata.labels["agent-infra.agora.io/preview-status"] === "initializing") {
				const branchMatches = metadata.annotations[annotation("created-branch-sha256")] === branchHash(inputs.branch);
				assert(inputs.replace && !branchMatches || (preparedSource === inputs.sourceSha && branchMatches), "PREVIEW_NAMESPACE_PREPARE_INVALID");
			}
			assert(!continuedUid || metadata.uid === continuedUid, "PREVIEW_REPLACE_TARGET_CHANGED");
			checkEvidence(metadata.uid);
			return metadata;
		};
		function bindContinuation(live: ReturnType<typeof readNamespace>, claimed: PreviewReplacement | undefined) {
			if (inputs.command !== "deploy" || !live?.annotations?.[annotation("previous-uid")] ||
				!live.annotations[annotation("prepared-source")] ||
				(inputs.replace && live.annotations[annotation("created-branch-sha256")] !== branchHash(inputs.branch))) return;
			const [creatorRun, creatorAttempt] = (live.annotations[annotation("created-attempt")] ?? "").split("/");
			const creator = previewRun(creatorRun, creatorAttempt);
			assert(!inputs.replace && claimed && claimed.newUid === live.uid && claimed.oldUid === live.annotations[annotation("previous-uid")] && claimed.runId === creator.runId &&
				claimed.sourceSha === inputs.sourceSha && claimed.branchSha256 === branchHash(inputs.branch) &&
				live.annotations[annotation("prepared-source")] === inputs.sourceSha &&
				claimed.installationId === live.labels["agent-infra.agora.io/bootstrap-id"] &&
				BigInt(writer.runId) > BigInt(creator.runId) && completedAttempt(creator.runId, creator.attempt, undefined, inputs.slot), "PREVIEW_REPLACE_TARGET_CHANGED");
			continuedUid = live.uid;
		}
		if (inputs.command === "deploy") {
			const live = readNamespace();
			const predecessor = live?.annotations?.[annotation("previous-uid")];
			if (sequence) p3Namespace = live;
			if (reviewedInstall) {
				const installed = checkPreparedP3Namespace(slot, namespace, live);
				assert(initial && live.uid === installed.namespaceUid && isDeepStrictEqual(live, assertEvidenceCurrent()),
					"PREVIEW_NAMESPACE_PREPARE_INVALID");
				initial.check();
			}
			const preparedSource = live?.annotations?.[annotation("prepared-source")];
			assert(inputs.replace || !live?.annotations?.["agent-infra.agora.io/preview-replace-run"], "PREVIEW_REPLACE_TARGET_CHANGED");
			// The backup claim survives the gap between deleting the old namespace and creating the replacement.
			const claimed = inputs.replace || (predecessor && preparedSource) || (!live && inputs.slot === "p1") ? record.read() : undefined;
			if (!live && !inputs.replace && claimed) {
				assert(updateSlot("destroy-receipt", namespace, lane.release, { ...env, AGENT_INFRA_PREVIEW_NAMESPACE_UID: claimed.oldUid }) !== "yes",
					"PREVIEW_REPLACE_TARGET_CHANGED");
			}
			if (inputs.replace && claimed?.oldUid === live?.uid && claimed) {
				assert(claimed.runId === writer.runId && Number(claimed.attempt) <= Number(writer.attempt) && claimed.sourceSha === inputs.sourceSha &&
					claimed.branchSha256 === branchHash(inputs.branch), "PREVIEW_REPLACE_TARGET_CHANGED");
			}
			if (inputs.replace && claimed?.runId === writer.runId && (!live || (live.uid !== claimed.oldUid && predecessor === claimed.oldUid))) {
				assert(Number(claimed.attempt) <= Number(writer.attempt) && claimed.sourceSha === inputs.sourceSha &&
					claimed.branchSha256 === branchHash(inputs.branch) && (!claimed.newUid || live?.uid === claimed.newUid), "PREVIEW_REPLACE_TARGET_CHANGED");
				resumePreparation = claimed;
			} else {
				if (live?.labels?.["agent-infra.agora.io/preview-status"] === "initializing") bindContinuation(live, claimed);
				assertEvidenceCurrent();
			}
		}
		const destroy = (uid: string) => {
			appendFileSync(fd, "destroy\n");
			destroyPreviewInstallation(slot, uid, work, { ...env, CONFIRM_DESTROY: namespace + "/" + uid }, kube);
		};
		if (inputs.command === "destroy") {
			const target: DestroyTarget = readDestroyTarget(original, undefined, inputs.slot);
			const observation = observeDestroyTarget(slot, original.GITHUB_RUN_ID!);
			const uid = confirmDestroyTarget(target, observation, preparePreviewDestroy(slot));
			if (uid) destroy(uid);
			assert(!kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "name"]), "PREVIEW_DESTROY_INCOMPLETE");
			assert(original.GITHUB_OUTPUT, "PREVIEW_DESTROY_OUTPUT_MISSING");
			appendFileSync(original.GITHUB_OUTPUT, "cleanup_images=" + Buffer.from(JSON.stringify(target.images)).toString("base64") + "\n");
			result.state = uid ? "destroyed" : "empty";
		} else {
			if (reviewedInstall) {
				assert(sequence?.stage === "install", p3SequenceError);
				checkoutReviewedExecutor(dispatch, checkout, sequence.initialWindow);
			} else checkoutSource(original.GITHUB_SHA!, checkout);
			if (inputs.command === "accept") {
				const checkpoint = await acceptPreviewPiCheckpointIfSelected({
					slot, env, releaseFile, kube, selectedSha256: inputs.checkpoint,
					journal: entry => appendFileSync(fd, entry + "\n"),
				});
				if (checkpoint) {
					result.command = "pi-checkpoint-pod-loss";
					result.revision = checkpoint.revision;
					result.sourceSha = checkpoint.sourceSha;
					result.piCheckpointPodLoss = checkpoint.outcome;
					result.passed = true;
					return;
				}
				const { acceptPreview }: typeof import("./preview-accept.ts") = await import(pathToFileURL(join(checkout, "deploy/ack/preview-accept.ts")).href);
				const receipt = acceptPreview({
					slot, env, releaseFile, work, kube,
					prepareAgentSchema() {
						execFileSync("pnpm", ["--filter", "@agent-infra/contracts", "install", "--prod", "--frozen-lockfile", "--ignore-scripts"],
							{ env, cwd: checkout, timeout: 15 * 60_000, stdio: ["ignore", "pipe", "pipe"] });
					},
					command(phase) {
						assert(phase === "accept", "PREVIEW_COMMAND_INVALID");
						execFileSync(process.execPath, [join(checkout, "deploy/ack/preview-task-acceptance.ts"), laneRoot], { env, cwd: checkout,
							timeout: 105 * 60_000, stdio: ["ignore", fd, fd] });
					},
				});
				result.revision = receipt.revision;
				result.sourceSha = receipt.sourceSha;
				result.accept = receipt.outcome;
				assert(receipt.outcome.passed, "PREVIEW_ACCEPT_FAILED");
			} else {
				writeRelease(releaseFile, original.PREVIEW_RELEASE ?? "", inputs.branch, inputs.sourceSha, lane.images, inputs.slot);
				const app = selectPreviewAppSource(inputs.sourceSha, checkout, work, original);
				env.AGENT_INFRA_CHART_DIR = join(app.root, "deploy/ack/chart");
				env.AGENT_INFRA_SOURCE_WORKTREE = app.root;
				// A later failure still names the source whose modules the result lists.
				result.sourceSha = inputs.sourceSha;
				result.appModules = app.modules;
				const target = JSON.parse(readFileSync(releaseFile, "utf8"));
				const helm = (args: string[], input?: string) => execFileSync("helm", ["--kubeconfig", config!, ...args], {
					input, env, encoding: "utf8", timeout: 55 * 60_000, maxBuffer: 32 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
				});
				initial?.check();
				const materialWindow = initial && initialMaterialWindow(initial);
				const assertMaterialsCurrent = await projectPreviewDeployMaterials(slot, original, materialWindow
					? (args, body) => materialWindow.read(() => kube(args, body)) : kube, initial);
				if (reviewedInstall && initial && assertMaterialsCurrent && "initialRegistry" in assertMaterialsCurrent) {
					const audit = logsReady;
					logsReady = false;
					const { verifyInitialTrialTransport } = await import("./preview-initial-evidence.ts");
					// The startup tree has no TypeScript. Only the checked trial
					// needs the dispatch parser before the first status request.
					await verifyInitialTrialTransport(initial, join(laneRoot, ".secrets", "p3"), target, checkout,
						() => installTrial(checkout));
					logsReady = audit;
				}
				if (initial) assert(assertMaterialsCurrent && "initialRegistry" in assertMaterialsCurrent, "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE");
				let checkTrial: (() => void) | undefined;
				if (reviewedInstall) {
					assert(initial, p3SequenceError);
					checkTrial = await initialTrialBeforeBootstrap(initial, dispatch, join(laneRoot, ".secrets", "p3"));
					initial.check();
					checkLogStorage();
				}
				const admitted = recovery && admitPreviewRecovery(slot, original, kube);
				const liveUid = () => kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "jsonpath={.metadata.uid}"]) || undefined;
				const browserSite = await readPreviewBrowserSite(slot, liveUid);
				const fixtureUid = browserSite && precheckBrowserSite(browserSite, inputs.branch, inputs.replace, kube);
				validatePreviewRoleBindings(slot, kube);
				const { verifyPreviewSlotMaterial, verifyPreviewMaterialProjection } = await import(pathToFileURL(join(checkout, "deploy/ack/preview-material.ts")).href);
				const { verifyPreviewPullImages } = await import(pathToFileURL(join(checkout, "deploy/ack/preview-registry-pull.ts")).href);
				const auditProjection = logsReady;
				logsReady = false;
				const approved = await verifyPreviewMaterialProjection(slot, env.AGENT_INFRA_CHART_DIR, work, helm);
				logsReady = auditProjection;
				await verifyPreviewSlotMaterial(slot, approved.messagingEnabled, sequence?.stage);
				appendFileSync(fd, "check release images\n");
				initial?.check();
				await verifyPreviewPullImages(slot, target, { postgresImage: approved.postgresImage, beforeRequest: initial?.check });
				// The App source modules import their own source's packages.
				for (const cwd of new Set([checkout, app.root])) {
					buildPreflight(cwd, env);
				}
				// Each script joins the result once it loads, so a later refusal still lists the earlier one.
				await loadAppSourceScripts(app.root, "PREVIEW_APP_SOURCE_UNSUPPORTED", result.appModules);
				const candidateFile = join(laneRoot, ".secrets", inputs.slot, "config/worker/browser-conformance-candidate.json");
				const candidatePresent = lstatSync(candidateFile, { throwIfNoEntry: false });
				if (candidatePresent) logsReady = false;
				const candidateBytes = candidatePresent ? (await import("./private-input.ts")).privateBytesSync : undefined;
				const originalScope = candidateBytes && realpathSync(candidateFile) === candidateFile ? candidateBytes(candidateFile) : undefined;
				assert(!candidatePresent || originalScope, "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
				const candidateMaterial = originalScope && await import(pathToFileURL(join(checkout, "deploy/ack/preview-render-values.ts")).href);
				const expiredCandidateScopeSha256 = originalScope && candidateMaterial && await candidateMaterial.readExpiredPreviewClaudePaseoScope(originalScope);
				const claudePaseo = candidateMaterial && !expiredCandidateScopeSha256
					? await candidateMaterial.readPreviewClaudePaseoCandidate(slot, target)
					: undefined;
				const stdioFile = join(laneRoot, "environments", inputs.slot, "operator/paseo-stdio-candidate.json");
				const stdioPresent = lstatSync(stdioFile, { throwIfNoEntry: false });
				const { privateBytesSync } = await import("./private-input.ts");
				const stdioBytes = stdioPresent && realpathSync(stdioFile) === stdioFile ? privateBytesSync(stdioFile) : undefined;
				const candidateRender = stdioPresent
					? await import(pathToFileURL(join(checkout, "deploy/ack/preview-render-values.ts")).href) : candidateMaterial;
				const stdio = stdioPresent && await candidateRender.readPreviewPaseoStdioSelection(slot, target, undefined, claudePaseo || undefined);
				assert(Boolean(stdioPresent) === Boolean(stdioBytes && stdio), "PREVIEW_PASEO_STDIO_CANDIDATE_INVALID");
				if (stdio) logsReady = false;
				if (sequence) {
					const { stage, previousRun, previousVersion } = sequence;
					const withdrawal = stage.startsWith("withdraw-");
					assert(!browserSite && !recovery && !inputs.replace && !expiredCandidateScopeSha256 &&
						(stage === "install" || stage === "ordinary" || withdrawal ? !stdio && !claudePaseo : stdio?.target.templateId === stage), p3SequenceError);
					const current = previewStatus("status", env);
					if (stage === "install") {
						assert(p3Namespace && "namespacePrepared" in current && current.state === "incomplete" && current.namespacePrepared && !current.replacementPrepared &&
							!candidatePresent && !stdioPresent, p3SequenceError);
					} else {
						assert("revision" in current && current.state === "deployed" && current.configurationVersion === previousVersion &&
							current.sourceSha === inputs.sourceSha && current.branchSha256 === branchHash(inputs.branch) &&
							current.sourceRun === `https://github.com/${repository}/actions/runs/${previousRun}/attempts/1` &&
							!current.verificationRun && (withdrawal ? current.candidate?.state === "expired" : !current.candidate), p3SequenceError);
						if (stage === "ordinary") {
							const { snapshot } = sequence.ordinary.previousApply;
							assert(assertMaterialsCurrent && !candidatePresent && !stdioPresent && p3Namespace?.uid === snapshot.namespaceUid &&
								p3Namespace.labels?.["agent-infra.agora.io/bootstrap-id"] === snapshot.installationId, p3SequenceError);
							const { pinOrdinaryPreflight }: typeof import("./preview-template-preflight.ts") =
								await import(pathToFileURL(join(checkout, "deploy/ack/preview-template-preflight.ts")).href);
							ordinary = pinOrdinaryPreflight(slot, env, sequence, current.revision, () => {
								assertMaterialsCurrent();
								const live = assertEvidenceCurrent();
								assert(live?.uid === snapshot.namespaceUid &&
									live.labels?.["agent-infra.agora.io/bootstrap-id"] === snapshot.installationId, p3SequenceError);
								const prior = previewStatus("status", env);
								assert("revision" in prior && prior.state === "deployed" && !prior.candidate && !prior.verificationRun &&
									prior.configurationVersion === current.configurationVersion && prior.revision === current.revision &&
									prior.sourceRun === current.sourceRun && prior.sourceSha === current.sourceSha &&
									prior.branchSha256 === current.branchSha256, p3SequenceError);
							});
						}
					}
					if (initial) initial.check();
					else assert(Date.now() < p3Deadline, p3SequenceError);
				}
				const checkCandidate = await (async () => {
					if (!claudePaseo && !stdio) return () => {};
					const verifyDeclaration = claudePaseo && await candidateRender.previewClaudePaseoDeclarationVerifier();
					const { verifyPreviewClaudePaseoTarget, verifyPreviewPaseoStdioTarget } =
						await import(pathToFileURL(join(checkout, "deploy/ack/preview-verify.ts")).href);
					const selectedTarget = stdio?.target ?? claudePaseo?.claudePaseo;
					assert(selectedTarget, "PREVIEW_PASEO_STDIO_CANDIDATE_INVALID");
					const { namespaceUid, installationId } = selectedTarget;
					const invalid = "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE";
					return () => {
						assertMaterialsCurrent?.();
						assertEvidenceCurrent();
						if (claudePaseo && verifyDeclaration) {
							const requested = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs;
							verifyDeclaration(requested.browser_declaration, claudePaseo.claudePaseo.browserDeclarationSha256);
							assert(originalScope && realpathSync(candidateFile) === candidateFile &&
								privateBytesSync(candidateFile).equals(originalScope), invalid);
							verifyPreviewClaudePaseoTarget(claudePaseo, lane.release, kube, helm);
						}
						const installation = JSON.parse(privateBytesSync(join(laneRoot, ".secrets", inputs.slot, "material/installation.json")).toString("utf8"));
						const live = readNamespace();
						assert(!inputs.replace && !recovery && live?.uid === namespaceUid && !live.deletionTimestamp &&
							live.labels?.["agent-infra.agora.io/bootstrap-id"] === installationId &&
							live.labels["agent-infra.agora.io/preview-status"] === "ready" &&
							installation.installationId === installationId && installation.namespaceUid === namespaceUid &&
							installation.environment === inputs.slot && installation.namespace === namespace, invalid);
						if (stdio) {
							assert(stdioBytes && realpathSync(stdioFile) === stdioFile && privateBytesSync(stdioFile).equals(stdioBytes), invalid);
							verifyPreviewPaseoStdioTarget(stdio, lane.release, kube, helm);
						}
					};
				})();
				const checkCandidateApp = async (usesStdio = false) => {
					const { loadAppSourceModule } = await import(pathToFileURL(join(checkout, "deploy/ack/app-executor.ts")).href);
					await loadAppSourceModule(app.root, "packages/model-catalog/dist/index.mjs", ["readClaudePaseoCandidateBindingV1"], "PREVIEW_APP_SOURCE_UNSUPPORTED");
					await loadAppSourceModule(app.root, "packages/contracts/dist/runtime/index.mjs", ["parsePreviewCandidateDecisionRequestV1"], "PREVIEW_APP_SOURCE_UNSUPPORTED");
					if (usesStdio) {
						await loadAppSourceModule(app.root, "packages/model-catalog/dist/index.mjs", ["readInstalledPaseoStdioCandidateV1"],
							"PREVIEW_APP_SOURCE_UNSUPPORTED");
						for (const [role, name] of [["api", "readPlatformPaseoStdioCandidateV1"], ["worker", "verifyPaseoStdioWithdrawalV1"]]) {
							const source = readFileSync(join(app.root, "apps/platform-" + role, "src/deployment-entry.ts"), "utf8");
							assert(new RegExp("^export (?:async )?function " + name + "\\(", "mu").test(source), "PREVIEW_APP_SOURCE_UNSUPPORTED");
						}
					}
				};
				if (claudePaseo || stdio) {
					checkCandidate();
					await checkCandidateApp(Boolean(stdio));
				} else if (candidatePresent) logsReady = !recovery;
				const { applyPreviewHelm } = await import(pathToFileURL(join(checkout, "deploy/ack/preview-helm-write.ts")).href);
				const readRollout = ({ revision, verificationRun = writer }: Awaited<ReturnType<typeof applyPreviewHelm>>) => {
					const after = previewStatus("status", env);
					assert("state" in after && after.state === "deployed" && after.slot === inputs.slot && after.sourceSha === inputs.sourceSha &&
						after.branchSha256 === branchHash(inputs.branch) && after.revision === revision && (after.verificationRun ?? after.sourceRun) ===
						"https://github.com/" + repository + "/actions/runs/" + verificationRun.runId + "/attempts/" + verificationRun.attempt,
						"PREVIEW_DEPLOYMENT_NOT_VERIFIED");
					if (sequence) {
						const { stage, previousRun, version, configuration } = sequence;
						assert(after.configurationVersion === version && !after.verificationRun &&
							after.sourceRun === `https://github.com/${repository}/actions/runs/${writer.runId}/attempts/1` &&
							(stdio ? after.candidate?.state === "recorded" && after.candidate.validUntil === stdio.scope.validUntil : !after.candidate),
							p3SequenceError);
						Object.assign(result, { p3: { stage, previousRun, run: Number(writer.runId), attempt: 1, configuration,
								...(stage === "ordinary" && sequence.ordinary
									? { validUntil: sequence.ordinary.expiresAt }
									: after.candidate && { validUntil: after.candidate.validUntil }) } });
					}
					result.revision = after.revision;
					result.sourceSha = after.sourceSha;
				};
				const installedUid = stdio?.target.namespaceUid ?? claudePaseo?.claudePaseo.namespaceUid;
				const pendingAdoption = installedUid && readPendingPreviewCandidateAdoption(namespace, installedUid, kube, true);
				if (pendingAdoption && (claudePaseo || stdio)) {
					assert(!inputs.replace && !inputs.recovery && !browserSite, "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
					checkCandidate();
					if (claudePaseo && !stdio) {
						const { claudePaseoScopeIdentityPayloadV1 } =
							await import(pathToFileURL(join(checkout, "packages/contracts/src/runtime/browser-release-adoption.ts")).href);
						const { claudePaseo: candidate, ...scope } = claudePaseo;
						verifyPreviewCandidatePlanScope(pendingAdoption.plan, {
							scope: claudePaseo, scopePayload: claudePaseoScopeIdentityPayloadV1(candidate, scope),
						});
					}
					network ??= networkPolicyEnvironment(laneRoot, inputs.slot, initial);
					Object.assign(env, network);
					assert(installedUid, "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
					const uid = installedUid;
					restorePreviewMaterial(slot, uid);
					checkCandidate();
					logsReady = true;
					readRollout(await applyPreviewHelm({ slot, env, work, namespaceUid: uid, approved, kube, helm, log: fd,
						assertMaterialsCurrent, assertCandidateMaterialsCurrent: checkCandidate, checkCandidateApp }));
					result.passed = true;
					return;
				}
				const { readPendingClaudePaseoWithdrawal, withdrawalNamespaceUid } = await import(pathToFileURL(join(checkout, "deploy/ack/preview-claude-paseo-withdrawal.ts")).href);
				const singleAgent = (): Promise<typeof import("./preview-single-agent.ts")> =>
					import(pathToFileURL(join(checkout, "deploy/ack/preview-single-agent.ts")).href);
				if (sequence?.stage === "install") assert(!(await singleAgent()).hasPreviewSingleAgentInput(slot), p3SequenceError);
				const preparedAccess = sequence?.stage === "install"
					? await prepareP3StatusAccess(slot, work, env, kube, p3Namespace, sequence.previousRun, sequence.initialWindow, () => {
						assertMaterialsCurrent?.();
						assertEvidenceCurrent();
					}, checkTrial) : undefined;
				const withdrawalUid = () => {
					const uid = liveUid();
					assert(!sequence || (uid && uid === p3Namespace?.uid), "PREVIEW_INSTALLATION_NAMESPACE_CHANGED");
					return uid;
				};
				const pendingWithdrawal = inputs.slot !== "p1" && withdrawalUid() && readPendingClaudePaseoWithdrawal(namespace, preparedAccess?.read ?? kube);
				assert(!ordinary || !pendingWithdrawal, p3SequenceError);
				if (pendingWithdrawal) {
					assert(!preparedAccess && !inputs.replace && !inputs.recovery && !claudePaseo && !stdio && !browserSite, "PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					assertMaterialsCurrent?.();
					assertEvidenceCurrent();
					const uid = withdrawalNamespaceUid(pendingWithdrawal.scope);
					assert(uid, "PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					restorePreviewMaterial(slot, uid);
					assertMaterialsCurrent?.();
					assertEvidenceCurrent();
					logsReady = true;
					readRollout(await applyPreviewHelm({ slot, env, work, namespaceUid: uid, approved, kube, helm, log: fd, assertMaterialsCurrent, checkCandidateApp, expiredCandidateScopeSha256 }));
					result.passed = true;
					return;
				}
				const currentUid = inputs.slot !== "p1" && withdrawalUid();
				const withdrawing = !claudePaseo && !stdio && !inputs.replace && !inputs.recovery && !browserSite && currentUid &&
					readPreviewCandidateWithdrawalAdoption(namespace, currentUid, preparedAccess?.read ?? kube);
				assert(!ordinary || !withdrawing, p3SequenceError);
				assert(!expiredCandidateScopeSha256 || withdrawing, "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
				const before = previewStatus("status", env);
				assert("state" in before && before.slot === inputs.slot, "PREVIEW_STATUS_UNAVAILABLE");
				if (withdrawing) {
					assert(!preparedAccess, "PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					const uid = withdrawing.receipt.namespaceUid;
					assert(withdrawing.branch !== undefined
						? before.state === "incomplete" && withdrawing.branch === inputs.branch
						: before.state === "deployed" && before.branchSha256 === branchHash(inputs.branch) &&
							before.revision === withdrawing.receipt.revision, "PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
					network ??= networkPolicyEnvironment(laneRoot, inputs.slot, initial);
					Object.assign(env, network);
					assertMaterialsCurrent?.();
					assertEvidenceCurrent();
					restorePreviewMaterial(slot, uid);
					logsReady = true;
					readRollout(await applyPreviewHelm({ slot, env, work, namespaceUid: uid, approved, kube, helm, log: fd,
						assertMaterialsCurrent, checkCandidateApp, expiredCandidateScopeSha256 }));
					result.passed = true;
					return;
				}
				assert(!expiredCandidateScopeSha256, "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
				preparedAccess?.assertInitial();
				if (before.state !== "deployed" && !continuedUid && !resumePreparation) {
					const live = readNamespace();
					if (live?.annotations?.[annotation("previous-uid")] && live.annotations[annotation("prepared-source")]) {
						const ready = live.labels?.["agent-infra.agora.io/preview-status"] === "ready";
						const rawMarker = ready ? kube(["get", "secret", "preview-slot-status", "-n", namespace, "--ignore-not-found", "-o", "json"]) : "";
						const marker = rawMarker && JSON.parse(rawMarker);
						const previous = marker && Buffer.from(marker.data?.previousDeployment ?? "", "base64").toString("utf8");
						if (!previous || Buffer.from(marker.data?.namespaceUid ?? "", "base64").toString("utf8") !== live.uid)
							bindContinuation(live, record.read());
					}
				}
				assertMaterialsCurrent?.();
				assertEvidenceCurrent();
				checkCandidate();
				if (browserSite) assert(precheckBrowserSite(browserSite, inputs.branch, inputs.replace, kube) === fixtureUid, "PREVIEW_BROWSER_SITE_INVALID");
				const { hasPreviewSingleAgentInput, readInstalledPreviewSingleAgentRelease, previewSingleAgentRelease } = await singleAgent();
				const lookupCreatorBranch = (runId: string, attempt: string) => bootstrapBranchHash(runId, attempt, original, undefined, inputs.slot);
				const liveBeforeWrite = readNamespace();
				const auditFailureLogs = logsReady;
				logsReady = false;
				const ready = liveBeforeWrite?.labels?.["agent-infra.agora.io/preview-status"] === "ready";
				const currentRelease = ready ? readInstalledPreviewSingleAgentRelease(slot, helm) : undefined;
				const nextSingleAgent = hasPreviewSingleAgentInput(slot);
				let checkedMaterials: ReturnType<typeof restorePreviewMaterial> | undefined;
				if (currentRelease?.hasTemporaryTarget || nextSingleAgent) {
					// This render is local. Keep the original material projection for the subsequent persistence step.
					const uid = liveBeforeWrite?.uid;
					const replacing = ready && inputs.replace &&
						previewReadyReplacement(slot, liveBeforeWrite, inputs.branch, before, writer, lookupCreatorBranch);
					const { renderPreviewChart }: typeof import("./preview-chart.ts") =
						await import(pathToFileURL(join(checkout, "deploy/ack/preview-chart.ts")).href);
					const useInstalled = ready && !replacing && !resumePreparation;
					if (useInstalled) checkedMaterials = restorePreviewMaterial(slot, uid);
					const preview = await renderPreviewChart({
						slot, release: target, chart: env.AGENT_INFRA_CHART_DIR!, work,
						ingressClassName: approved.ingressClassName, skillHubEnabled: approved.skillHubEnabled,
						postgresInitializationSecret: approved.postgresInitializationSecret,
						options: useInstalled ? { pending: true, expectedUid: uid } : { pending: true, beforeNamespaceBinding: true },
						kube, helm,
					});
					await previewSingleAgentRelease(slot, preview, helm, kube, currentRelease?.installed, replacing);
					assert(isDeepStrictEqual(liveBeforeWrite, readNamespace()), "PREVIEW_INSTALLATION_NAMESPACE_CHANGED");
					assertMaterialsCurrent?.();
				}
				logsReady = auditFailureLogs;
				if (resumePreparation) {
					prepareReplacement(resumePreparation);
					return;
				}
				let replacement: PreviewReplacement | undefined;
				ordinaryGate("reserve");
				const expectedUid = preparePreviewDeployment(slot, inputs.branch, before, inputs.replace, writer, uid => {
					ordinaryGate("reserve");
					assertMaterialsCurrent?.();
					const installed = JSON.parse(readFileSync(join(laneRoot, ".secrets", inputs.slot, "material", "installation.json"), "utf8"));
					assert(installed.namespaceUid === uid, "PREVIEW_REPLACE_TARGET_CHANGED");
					replacement = record.reserve({ slot: inputs.slot, namespace, oldUid: uid, installationId: installed.installationId,
						branchSha256: branchHash(inputs.branch), sourceSha: inputs.sourceSha, ...writer });
					destroy(uid);
				}, lookupCreatorBranch, fixtureUid ?? claudePaseo?.claudePaseo.namespaceUid, admitted, Boolean(claudePaseo), preparedAccess);
				if (replacement) {
					prepareReplacement(replacement);
					return;
				}
				// A same-branch request, even with replace selected, proceeds as a normal deployment.
				network ??= networkPolicyEnvironment(laneRoot, inputs.slot, initial);
				Object.assign(env, network);
				assertEvidenceCurrent();
				assert(!checkedMaterials || expectedUid === liveBeforeWrite?.uid, "PREVIEW_INSTALLATION_NAMESPACE_CHANGED");
				const prepared = checkedMaterials ?? restorePreviewMaterial(slot, expectedUid);
				appendFileSync(fd, "bootstrap\n");
				ordinaryGate("deliver");
				assertMaterialsCurrent?.();
				const recheckRecovery = recovery && admitted ? () => {
					assertMaterialsCurrent?.();
					assert(isDeepStrictEqual(admitted, admitPreviewRecovery(slot, original, kube)), "PREVIEW_RECOVERY_TARGET_INVALID");
					Object.assign(recovery, admitted, { outcome: "admitted" });
					return admitted;
				} : undefined;
				const uid = await bootstrapPreviewInstallation(slot, work, env, kube, recheckRecovery, (claudePaseo || stdio) ? checkCandidate : checkTrial, preparedAccess);
				logsReady = true;
				assert(fixtureUid === undefined || fixtureUid === uid, "PREVIEW_BROWSER_SITE_INVALID");
				assertEvidenceCurrent();
				persistPreviewMaterial(slot, prepared, preparedAccess?.beforeWrite);
				preparedAccess?.beforeWrite();
				ordinaryGate("apply");
				readRollout(await applyPreviewHelm({ slot, env, work, namespaceUid: uid, approved, kube, helm, log: fd, browserSite, assertMaterialsCurrent, ordinary,
					initialConfigurationSha256: sequence?.stage === "install" ? sequence.configuration : undefined, initialWindow: sequence?.initialWindow,
					useMaterialWindow: initial?.reviewId ? materialWindow?.select : undefined,
					assertCandidateMaterialsCurrent: (claudePaseo || stdio) ? checkCandidate : undefined, checkCandidateApp, recovery: inputs.recovery }));
				ordinaryReclaim("normal");
			}
		}
		result.passed = true;
	} catch (error) {
		try { ordinaryReclaim("abort"); } catch {}
		const codes = previewStepErrorCodes(error);
		if (codes) result.errorCodes = codes;
		try {
			appendFileSync(fd, (error instanceof Error ? error.stack ?? error.message : String(error)) + "\n");
		} catch {}
		throw error;
	} finally {
		closeSync(fd);
		try {
			if (logsReady) result.logParts = savePreviewLog(log, original.GITHUB_RUN_ID!, original.GITHUB_RUN_ATTEMPT!,
				body => { kube(["create", "-n", logNamespace, "-f", "-", "-o", "name"], body); }, inputs.slot);
		} catch {
			result.passed = false;
			throw new Error("PREVIEW_LOG_WRITE_FAILED");
		} finally {
			rmSync(work, { recursive: true, force: true });
			if (recovery) {
				console.log(JSON.stringify(recovery));
				if (original.GITHUB_STEP_SUMMARY) appendFileSync(original.GITHUB_STEP_SUMMARY, JSON.stringify(recovery) + "\n");
			}
			console.log(JSON.stringify(result));
			if (result.errorCodes) console.error(stepErrorCodesText(result.errorCodes));
			if (original.GITHUB_STEP_SUMMARY) appendFileSync(original.GITHUB_STEP_SUMMARY, JSON.stringify(result) + "\n");
		}
	}
}

if (import.meta.main) {
	try {
		if (process.argv[2] === "plan-destroy") captureDestroyTarget(process.env);
		else {
			assert(process.argv.length === 2, "PREVIEW_COMMAND_INVALID");
			await deployPreview(process.env);
		}
	} catch (error) {
		console.error(previewFailureCode(error));
		process.exitCode = 1;
	}
}
