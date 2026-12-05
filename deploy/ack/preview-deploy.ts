import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { acceptPreview, type PreviewAcceptance } from "./preview-accept.ts";
import { previewPiCheckpointSelection } from "./pi-checkpoint-pod-loss.ts";
import { readInputs, slotKubeconfig } from "./preview-deployment-inputs.ts";
import { installedPreviewImages, observeDestroyTarget, persistPreviewMaterial, preparePreviewDeployment, preparePreviewDestroy, preparePreviewPreflight, restorePreviewMaterial, verifyPreviewPreflight } from "./preview-installation.ts";
import { bootstrapBranchHash, readDestroyTarget } from "./preview-release.ts";
import { acceptPreviewPiCheckpointIfSelected } from "./preview-pi-checkpoint-accept.ts";
import { previewSlot } from "./preview-slot.ts";
import { main as previewStatus, previewRun, previewSource } from "./preview-status.ts";
import { checkoutSource } from "./source-checkout.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const namespace = "agent-infra-preview-p1";
const logNamespace = namespace + "-logs";
const gitSha = /^[a-f0-9]{40}$/u;
const branchHash = (branch: string) => createHash("sha256").update(branch).digest("hex");
type Inputs = { command: "deploy"; branch: string; sourceSha: string; replace: boolean } | { command: "destroy" } | { command: "accept"; checkpoint?: string };

type NetworkPolicyEnvironment = Pick<NodeJS.ProcessEnv,
	"AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE" | "AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE">;

export function networkPolicyEnvironment(laneRoot: string): NetworkPolicyEnvironment {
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
	const directory = join(secrets, "p1");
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
		AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: privateFile("evidence.json"),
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
	previewRun(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
	const inputs = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs;
	const slot = previewSlot(inputs?.slot);
	assert(slot === "p1", "PREVIEW_SLOT_CONFIGURATION_NOT_READY");
	const checkpoint = previewPiCheckpointSelection(inputs, env.GITHUB_RUN_ATTEMPT);
	if (inputs?.command === "accept") return { command: "accept", ...(checkpoint === undefined ? {} : { checkpoint }) };
	if (inputs?.command === "destroy") {
		assert(inputs.confirm_slot === slot, "PREVIEW_DESTROY_CONFIRMATION_REQUIRED");
		return { command: "destroy" };
	}
	assert(inputs?.command === "deploy", "PREVIEW_COMMAND_INVALID");
	assert([undefined, false, true, "false", "true"].includes(inputs.replace), "PREVIEW_REPLACE_INPUT_INVALID");
	return { command: "deploy", ...previewSource(inputs.branch, inputs.source_sha), replace: inputs.replace === true || inputs.replace === "true" };
}

export function writeRelease(path: string, encoded: string, branch: string, sourceSha: string, images: { pullPrefix?: string; releasePullPrefix?: string } | undefined) {
	assert(encoded && encoded.length < 64 * 1024, "PREVIEW_RELEASE_INVALID");
	const release = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
	assert(release.source?.repository === repository && release.source.sha === sourceSha &&
		release.source.branchSha256 === branchHash(branch) && !Object.hasOwn(release.source, "branch"), "PREVIEW_RELEASE_INVALID");
	assert(release.source.previewSlot === "p1" && typeof images?.pullPrefix === "string" && images.pullPrefix.length > 0 &&
		images.releasePullPrefix === images.pullPrefix + "/preview/p1", "PREVIEW_RELEASE_REPOSITORY_INVALID");
	release.source.branch = branch;
	writeFileSync(path, JSON.stringify(release), { mode: 0o600, flag: "wx" });
}

export function openPreviewLog(file: string) {
	// Private preflight processes also open this file. Every writer must append.
	return openSync(file, "ax", 0o600);
}

export function savePreviewLog(file: string, run: string, attempt: string, save: (body: string) => void): number {
	previewRun(run, attempt);
	const fd = openSync(file, "r");
	const buffer = Buffer.alloc(512 * 1024);
	let part = 0;
	try {
		let count: number;
		while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
			part++;
			save(JSON.stringify({ apiVersion: "v1", kind: "Secret", immutable: true, type: "Opaque",
				metadata: { name: `preview-log-${run}-${attempt}-${part}`, namespace: logNamespace,
					labels: { "agent-infra.agora.io/preview-log": "p1" } },
				data: { "output.log.gz": gzipSync(buffer.subarray(0, count)).toString("base64") } }));
		}
		return part;
	} finally {
		closeSync(fd);
	}
}

type DestroyObservation = ReturnType<typeof observeDestroyTarget>;
type DestroyTarget = Pick<DestroyObservation, "namespaceHash" | "versionHash"> & {images: ReturnType<typeof installedPreviewImages>};

function captureDestroyTarget(original: NodeJS.ProcessEnv) {
	assert(previewCommand(original).command === "destroy" && original.GITHUB_RUN_ATTEMPT === "1", "PREVIEW_DESTROY_TARGET_INVALID");
	const work = mkdtempSync(join(original.RUNNER_TEMP!, "preview-destroy-"));
	try {
		const kubeconfig = slotKubeconfig(work, original);
		const laneRoot = readInputs(work, kubeconfig, original.PREVIEW_PRIVATE_SHA!, original);
		const slot = { laneRoot, kubeconfig };
		const before = observeDestroyTarget(slot, original.GITHUB_RUN_ID!);
		const images = before.namespaceHash ? installedPreviewImages(slot, before.namespaceHash) : [];
		const after = observeDestroyTarget(slot, original.GITHUB_RUN_ID!);
		assert(after.namespaceHash === before.namespaceHash && after.versionHash === before.versionHash, "PREVIEW_DESTROY_TARGET_CHANGED");
		writeFileSync(join(original.RUNNER_TEMP!, "preview-destroy-target.json"), JSON.stringify({
			runId: original.GITHUB_RUN_ID, attempt: "1", executor: original.GITHUB_SHA,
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

export async function deployPreview(original: NodeJS.ProcessEnv) {
	const inputs = previewCommand(original);
	const work = mkdtempSync(join(original.RUNNER_TEMP!, "preview-deployment-"));
	const log = join(work, "command.log");
	const fd = openPreviewLog(log);
	let config: string | undefined;
	let logsReady = false;
	const result: { slot: "p1"; command: string; passed: boolean; revision?: number; sourceSha?: string; logParts?: number; accept?: PreviewAcceptance; piCheckpointPodLoss?: { boundary: "midturn" | "after-confirm"; deletion: "accepted" }; state?: "destroyed" | "empty" } = {
		slot: "p1", command: inputs.command, passed: false,
	};
	const kube = (args: string[], input?: string) => execFileSync("kubectl",
		["--kubeconfig", config!, "--request-timeout=30s", ...args], { input, env: original, encoding: "utf8",
			timeout: 60_000, maxBuffer: 4 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }).trim();
	try {
		config = slotKubeconfig(work, original);
		assert(kube(["auth", "can-i", "create", "secrets", "-n", logNamespace]) === "yes", "PREVIEW_LOG_STORAGE_UNAVAILABLE");
		logsReady = true;
		appendFileSync(fd, inputs.command + " p1\n");
		const laneRoot = readInputs(work, config, original.PREVIEW_PRIVATE_SHA!, original);
		const lane = JSON.parse(readFileSync(join(laneRoot, "environments/p1/lane.json"), "utf8"));
		assert(lane.namespace === namespace && lane.release === "agent-infra" && lane.cluster?.kubeSystemUid &&
			kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === lane.cluster.kubeSystemUid, "PREVIEW_TARGET_INVALID");
		const checkout = join(work, "main");
		checkoutSource(original.GITHUB_SHA!, checkout);
		const releaseFile = join(work, "release.json");
		const slot = { laneRoot, kubeconfig: config };
		const env: NodeJS.ProcessEnv = { ...original, GITHUB_WORKSPACE: checkout, AGENT_INFRA_KUBECONFIG: config,
			AGENT_INFRA_CHART_DIR: join(checkout, "deploy/ack/chart"), AGENT_INFRA_RELEASE_FILE: releaseFile,
			AGENT_INFRA_STATE_DIR: join(work, "state"), AGENT_INFRA_RELAY_KEY_FILE: join(laneRoot, ".secrets/p1/material/relay-key"),
			AGENT_INFRA_PREVIEW_LOG_FILE: log, ASSUME_YES: "1" };
		if (inputs.command === "deploy") Object.assign(env, networkPolicyEnvironment(laneRoot));
		const command = (phase: string, ...args: string[]) => {
			appendFileSync(fd, phase + "\n");
			execFileSync("bash", [join(laneRoot, "deploy.sh"), "p1", phase, ...args], { env, cwd: laneRoot,
				timeout: 110 * 60_000, stdio: ["ignore", fd, fd] });
		};
		const destroy = (uid: string) => {
			env.CONFIRM_DESTROY = namespace + "/" + uid;
			try { command("destroy"); }
			finally { delete env.CONFIRM_DESTROY; }
		};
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
			} else {
				const receipt = acceptPreview({ slot, env, releaseFile, work, kube, command });
				result.revision = receipt.revision;
				result.sourceSha = receipt.sourceSha;
				result.accept = receipt.outcome;
				assert(receipt.outcome.passed, "PREVIEW_ACCEPT_FAILED");
			}
		} else if (inputs.command === "destroy") {
			const target: DestroyTarget = readDestroyTarget(original);
			const observation = observeDestroyTarget(slot, original.GITHUB_RUN_ID!);
			const uid = confirmDestroyTarget(target, observation, preparePreviewDestroy(slot));
			if (uid) destroy(uid);
			assert(!kube(["get", "namespace", namespace, "--ignore-not-found", "-o", "name"]), "PREVIEW_DESTROY_INCOMPLETE");
			assert(original.GITHUB_OUTPUT, "PREVIEW_DESTROY_OUTPUT_MISSING");
			appendFileSync(original.GITHUB_OUTPUT, "cleanup_images=" + Buffer.from(JSON.stringify(target.images)).toString("base64") + "\n");
			result.state = uid ? "destroyed" : "empty";
		} else {
			writeRelease(releaseFile, original.PREVIEW_RELEASE ?? "", inputs.branch, inputs.sourceSha, lane.images);
			appendFileSync(fd, "check release images\n");
			try {
				execFileSync(process.execPath, [join(laneRoot, "scripts/image-registry.mjs"), "--env", "p1", "--preview-release", releaseFile], {
					env, cwd: laneRoot, timeout: 3 * 60_000, stdio: ["ignore", fd, fd],
				});
			} catch {
				throw new Error("PREVIEW_RELEASE_IMAGES_UNAVAILABLE");
			}
			const before = previewStatus("status", original);
			assert("state" in before, "PREVIEW_STATUS_UNAVAILABLE");
			const expectedUid = preparePreviewDeployment(slot, inputs.branch, before, inputs.replace, previewRun(original.GITHUB_RUN_ID, original.GITHUB_RUN_ATTEMPT), destroy,
				(runId, attempt) => bootstrapBranchHash(runId, attempt, original));
			const prepared = restorePreviewMaterial(slot, expectedUid);
			command("bootstrap");
			persistPreviewMaterial(slot, prepared);
			const archive = preparePreviewPreflight({ laneRoot, sourceSha: inputs.sourceSha, work, env });
			env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE = archive;
			command("deploy");
			command("verify");
			const after = previewStatus("status", original);
			assert("state" in after && after.state === "deployed" && after.sourceSha === inputs.sourceSha &&
				after.branchSha256 === branchHash(inputs.branch) && after.revision && after.sourceRun ===
				"https://github.com/" + repository + "/actions/runs/" + original.GITHUB_RUN_ID + "/attempts/" + original.GITHUB_RUN_ATTEMPT,
				"PREVIEW_DEPLOYMENT_NOT_VERIFIED");
			verifyPreviewPreflight(slot, after.revision, archive);
			result.revision = after.revision;
			result.sourceSha = inputs.sourceSha;
		}
		result.passed = true;
	} finally {
		closeSync(fd);
		try {
			if (logsReady) result.logParts = savePreviewLog(log, original.GITHUB_RUN_ID!, original.GITHUB_RUN_ATTEMPT!,
				body => { kube(["create", "-n", logNamespace, "-f", "-", "-o", "name"], body); });
		} catch {
			result.passed = false;
			throw new Error("PREVIEW_LOG_WRITE_FAILED");
		} finally {
			rmSync(work, { recursive: true, force: true });
			console.log(JSON.stringify(result));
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
		const message = error instanceof Error ? error.message : "";
		console.error(/^PREVIEW_[A-Z_]+$/u.test(message) ? message : "PREVIEW_DEPLOYMENT_FAILED");
		process.exitCode = 1;
	}
}
