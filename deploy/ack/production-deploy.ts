import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { oidcKubeconfig } from "./github-oidc-credential.ts";
import { appExecutorSupport, dispatchSha, runAppExecutor } from "./app-executor.ts";
import { exportSnapshot, pack, parseStatus, preflightCapacityInputSha256, profileKey, readMountedInputs, restore, snapshotAdoptionKeys, unpack, type ResultSnapshot } from "./preflight-results.ts";
import { createPreflightAttemptStore, measurementTupleKey, preflightResultByteLimit, type MeasurementTuple, type OriginalReservationSnapshot, type PreflightAttempt } from "./preflight-attempts.ts";
import { observeClosedOriginalSender, observeOriginalCleanup, observeOriginalMeasurement, reconcileProductionPreflightBatch } from "./production-template-readback.ts";
import { recordProtectedLegacyCutover } from "./production-preflight-cutover.ts";
import { applyLegacyRetirement, readLegacyRetirementPlan, type LegacyRetirementPlan } from "./production-preflight-retirement.ts";
import { agentVolumeCliSource, agentVolumeDigest, agentVolumeMaterialKey, agentVolumeWorkflowPath, applyApprovedAgentVolumes,
	approvedAgentVolumeBatch, inspectApprovedAgentVolumes, readAgentVolumeInstallation, readAgentVolumeMaterial,
	requireAgentVolumeExecutor, requireAgentVolumeOutcome, requireAgentVolumePlan, type AgentVolumeCli } from "./production-agent-volume-reclamation.ts";
import { openDatabasePortForward } from "./database-port-forward.ts";
import { deploymentRepositoryHistory } from "./deployment-repository-history.ts";
import { productionPreflightProtocolVersion, type PreflightToolSource } from "./production-template-measurement.ts";
import { type BaselineReceipt, baselineFiles, readBaselineFile, restoreSecretBaseline, syncSecretBaseline } from "./secret-baseline.ts";
import { deriveImageBindings, releaseImageDigests } from "./release-image-bindings.ts";
import { deriveRetainedTemplateReleases, retainedRecordName, writeRetainedTemplateReleases } from "./retained-template-releases.ts";
import { stepErrorCodes, stepErrorCodesText } from "./step-error-codes.ts";
import { planFromPublication, validatePublicationRun } from "../release/image-mirror.ts";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import { originalPublicationRun, requireOriginalImages, restorePublicationPlan, type PublicationObservation } from "./production-publication-resume.ts";
import { legacyProductionEvaluationMaterial, productionEvaluationReference, productionPublicationWorkerValues, readProductionEvaluationInput, requireProductionEvaluationEnvironmentValues, requireProductionEvaluationRender,
	requireStagedProductionEvaluation, type ProductionEvaluationReceipt, type ProductionEvaluationReference } from "./production-evaluation-input.ts";
import type { ForwardReceipt } from "./production-publication-forward.ts";
import type { AdministratorPublicationState } from "./production-publication-admin-prepare.ts";

// In-cluster deploy executor of the production lane (workflow Spec §10.3). It runs the Helm
// deployment repository's own entry (`agent-infra/deploy.sh prod <command>`) on an ephemeral ACK
// runner. The job authenticates to the API server with its GitHub OIDC token and reads the
// deployment repository key and acceptance accounts from a cluster Secret; nothing comes from
// GitHub Secrets. Deploy planning reads the release. Standalone acceptance exercises its designated test Agents.
// deploy, diff, verify and accept hand the run over to the App source commit's executor (workflow Spec §10.3 「源码传输」).
//
// Workflow logs, the Summary and artifacts of this public repository are public. Command output
// (manifests, diffs, Pod and node addresses, internal hosts) therefore goes to a log Secret in the
// deployer namespace; GitHub only gets the receipt: release provenance, counts, outcomes and changed baseline paths and hashes.
//
//   node deploy/ack/production-deploy.ts <plan|apply>

export const commands = ["status", "diff", "deploy", "verify", "accept", "rollback", "retirement-plan", "retirement-apply", "agent-volume-plan", "agent-volume-apply", "agent-volume-status"] as const;
export type Command = (typeof commands)[number];
export type Phase = "plan" | "apply";
type RetirementReference = { run: number; attempt: number; artifact: number; digest: string };
export type Inputs = { agentVolumePlan?: RetirementReference; retirementPlan?: RetirementReference; retirementTarget?: "opencode" | "pi"; command: Command; helmCommit?: string; revision?: number; version?: string; resume?: { run: number; attempt: number }; publicationPrepare?: true; publicationForward?: true };
export type Step = { name: string; exitCode: number; seconds: number; errorCodes?: string[] };
export type MigrationState = { pending: number; databaseAhead: boolean } | { unreadable: true };
export type OfflineCheck = "executor" | "deployment-repository" | "render" | "image-bindings" | "cache-groups" | "preflight-results" | "registry" | "diff" | "approval";
export type ImageCheck = {
	passed: boolean;
	checked: number;
	counts: Record<string, number>;
	// Repository names relative to the pull prefix: the registry host stays out of the public receipt.
	images: Array<{ name: string; digest: string; status: string }>;
};
export type ImageCaches = { total: number; phases: Record<string, number> } | { unreadable: true };
type AcceptanceBinding = { version: string | null; sourceSha: string; revision: number; run: string; attempt: string };
type AcceptanceResult = {
	passed: boolean;
	templates: Record<string, boolean>;
	passedTemplateCount: number;
	subjectCount?: number;
	revision?: number;
	oidcReceiptSha256?: string;
};
export type Receipt = {
	schemaVersion: 1;
	kind: "agent-infra-production-deploy";
	phase: Phase;
	command?: Command;
	run?: { id: string; attempt: string };
	executor?: { dispatchSha: string; sha: string; relation: "app-source" | "dispatch-transition" | "dispatch" };
	helmCommit?: string;
	deploymentRepositoryLayout?: string[];
	sourceSha?: string;
	version?: string;
	publication?: { runId: number; attempt: number };
	revisionBefore?: number;
	revisionAfter?: number;
	history?: Array<{ revision: number; status: string; updated: string }>;
	changes?: string[];
	secretBaseline?: BaselineReceipt;
	// Present only when this run derived the release's image bindings (workflow Spec §10.3).
	imageBindings?: { baseRevision: number; baseSourceSha: string; sha256: string; rows: { api: number; worker: number } };
	// Present only when this run appended retained template releases (workflow Spec §10.3).
	retainedTemplates?: { baseRevision: number; releases: string[]; sha256: string };
	evaluationStorageInput?: ProductionEvaluationReceipt;
	sessionRecovery?: {
		revision: number;
		manifestSha256: string;
		archiveSha256: string;
		writes: Array<{ kind: string; name: string; sha256: string }>;
		binding: string;
		restored?: boolean;
	};
	approval?: { required: boolean; reasons: string[]; approved?: boolean };
	// Plan only: the offline checks this Plan completed, in order (workflow Spec §10.3.4).
	offlineChecks?: OfflineCheck[];
	gate?: { rolls: string[]; activeExecutions: number | null; migrations: Record<string, MigrationState> };
	accept?: AcceptanceResult;
	preflight?: "reuse" | "import" | "required" | "measured";
	preflightMeasurementKeys?: string[];
	preflightReconcileOnly?: true;
	preflightRecheckOriginal?: true;
	preflightOriginalSenderProofs?: Record<string, string>;
	preflightTool?: PreflightToolSource;
	preflightCutoverSha256?: string;
	agentVolumeReclamation?: {
		approvedSha256: string;
		policySha256: string;
		planSha256: string;
		counts: Awaited<ReturnType<typeof inspectApprovedAgentVolumes>>;
	};
	retirement?: {
		executorSha: string;
		plan: LegacyRetirementPlan;
		target?: Inputs["retirementTarget"];
		originalPlan?: RetirementReference;
		outcomes?: Array<{ uid: string; outcome: "accepted" | "original-absent" | "replacement" | "unknown" }>;
	};
	recovery?: {
		original: { run: number; attempt: number; executor: string; helmCommit: string; artifacts: Array<{ id: number; digest: string }> };
		helm: ReturnType<typeof restorePublicationPlan>["helm"];
		measurement: ReturnType<typeof restorePublicationPlan>["measurement"];
		publications: PublicationObservation[];
		verify?: "not-run" | "passed" | "failed";
	};
	administratorPreparation?: {
		declarationSha256: string;
		original: NonNullable<Receipt["recovery"]>["original"];
		failedResume: { run: number; attempt: number; artifact: { id: number; digest: string } };
		measurement: NonNullable<Receipt["recovery"]>["measurement"];
		newPublicationId: string;
		planSha256: string;
		planArtifact?: { id: number; digest: string; executor: string; run: string; attempt: string };
		authorityVerified?: boolean;
		apiReplicas: number;
		routes: "planned" | "installed";
		preparePath: string;
		originals: AdministratorPublicationState[];
		writes: Array<{ verb: string; kind: string; name: string }>;
		rollbackWrites: Array<{ verb: string; kind: string; name: string }>;
		rollbackReadback?: { deployedBaseline: boolean | null; candidateConfigMapPresent: boolean | null };
		ownershipNoops: number;
		newPublication?: AdministratorPublicationState;
		verify?: "not-run" | "passed" | "failed";
	};
	forwardPublication?: ForwardReceipt;
	images?: ImageCheck;
	imageCaches?: ImageCaches;
	log?: string;
	logNamespace?: string;
	steps: Step[];
	passed?: boolean;
	error?: string;
};

const repository = "https://github.com/AgoraIO-Extensions/agent-infra";
const productionNamespace = "agent-infra";
const dedicatedHistoryNamespace = "agent-infra-helm-history";
const secretNamespace = "agent-infra-deployer";
const logNamespace = "agent-infra-deploy-logs";
const secretName = "production-deployer";
// Mounted from the kube-root-ca.crt ConfigMap by the runner Pod template.
const caFile = "/etc/agent-infra/kube-ca/ca.crt";
const sha40 = /^[0-9a-f]{40}$/u;
const keptLogs = 30;
// deploy.sh publication commands accept only this executor's generic chart.
const executorChart = fileURLToPath(new URL("./chart", import.meta.url));
const networkEvidenceFiles = {
	AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: "evidence.json",
	AGENT_INFRA_NETWORKPOLICY_ROLLBACK_EVIDENCE_FILE: "rollback-evidence.json",
	AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE: "networkpolicy-config.json",
};

export class DeployError extends Error {
	readonly code: string;
	constructor(code: string, detail: string) {
		super(`${code}: ${detail}`);
		this.code = code;
	}
}

/** Workflow inputs arrive as untrusted strings; anything unexpected stops before the cluster is touched. */
export function parseInputs(env: Record<string, string | undefined>): Inputs {
	const command = env.DEPLOY_COMMAND ?? "";
	if (!(commands as readonly string[]).includes(command)) throw new DeployError("DEPLOY_INPUT_INVALID", "unknown command");
	const helmCommit = env.DEPLOY_HELM_COMMIT ?? "";
	if (helmCommit !== "" && !sha40.test(helmCommit)) throw new DeployError("DEPLOY_INPUT_INVALID", "helm_commit must be a full lowercase 40-hex commit");
	const retirementPlan = env.DEPLOY_RETIREMENT_PLAN ?? "";
	const retirementTarget = env.DEPLOY_RETIREMENT_TARGET ?? "";
	const reference = /^([1-9]\d{0,14})\/([1-9]\d{0,5})\/([1-9]\d{0,14})\/([a-f0-9]{64})$/u.exec(retirementPlan);
	if ((command === "retirement-apply" ? !reference : retirementPlan !== "") ||
		(retirementTarget && (command !== "retirement-plan" || !["opencode", "pi"].includes(retirementTarget))))
		throw new DeployError("DEPLOY_INPUT_INVALID", "retirement Apply needs a Plan run/attempt/artifact/digest and Plan accepts only opencode or pi as an optional target");
	const revision = env.DEPLOY_REVISION ?? "";
	const version = env.DEPLOY_VERSION ?? "";
	const recovery = env.DEPLOY_RESUME ?? "";
	const publicationPrepare = env.DEPLOY_PUBLICATION_PREPARE ?? "";
	const publicationForward = env.DEPLOY_PUBLICATION_FORWARD ?? "";
	const agentVolumeReference = env.DEPLOY_AGENT_VOLUME_REFERENCE ?? "";
	const agentVolumePlan = /^4985\/([1-9]\d{0,14})\/([1-9]\d{0,5})\/([1-9]\d{0,14})\/([a-f0-9]{64})$/u.exec(agentVolumeReference);
	const agentVolumeCommand = command.startsWith("agent-volume-");
	if (agentVolumeCommand ? (
		helmCommit || revision || version || recovery || publicationPrepare === "true" || publicationForward === "true" ||
		(command === "agent-volume-apply" ? !agentVolumePlan : agentVolumeReference !== `${approvedAgentVolumeBatch.reference}/${approvedAgentVolumeBatch.sha256}`)
	) : agentVolumeReference !== "")
		throw new DeployError("DEPLOY_INPUT_INVALID", "agent volume operations accept only the named approved batch or its verified Plan reference");
	if ((publicationForward && !["true", "false"].includes(publicationForward)) ||
		(publicationForward === "true" && (command !== "deploy" || helmCommit || version || revision || recovery || publicationPrepare === "true")))
		throw new DeployError("DEPLOY_INPUT_INVALID", "publication_forward requires deploy with no target overrides or other deploy purpose");
	if ((publicationPrepare && !["true", "false"].includes(publicationPrepare)) ||
		(publicationPrepare === "true" && (command !== "deploy" || helmCommit || version || revision || recovery)))
		throw new DeployError("DEPLOY_INPUT_INVALID", "publication_prepare requires deploy with no target overrides");
	const resume = /^([1-9]\d{0,14})\/([1-9]\d{0,5})$/u.exec(recovery);
	if (recovery && (!resume || command !== "deploy" || helmCommit || version || revision))
		throw new DeployError("DEPLOY_INPUT_INVALID", "resume requires deploy and the original run/attempt, with no target overrides");
	if (version && (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version) || !["diff", "deploy", "verify"].includes(command)))
		throw new DeployError("DEPLOY_INPUT_INVALID", "version must be vX.Y.Z and is only for diff, deploy or verify");
	if (command === "rollback" && !/^[1-9]\d{0,8}$/u.test(revision))
		throw new DeployError("DEPLOY_INPUT_INVALID", "rollback needs revision, a positive Helm revision number");
	if (command !== "rollback" && revision !== "") throw new DeployError("DEPLOY_INPUT_INVALID", "revision is only for rollback");
	return {
		command: command as Command,
		...(agentVolumePlan ? { agentVolumePlan: { run: Number(agentVolumePlan[1]), attempt: Number(agentVolumePlan[2]), artifact: Number(agentVolumePlan[3]), digest: `sha256:${agentVolumePlan[4]}` } } : {}),
		...(reference ? { retirementPlan: { run: Number(reference[1]), attempt: Number(reference[2]), artifact: Number(reference[3]), digest: `sha256:${reference[4]}` } } : {}),
		...(retirementTarget === "opencode" || retirementTarget === "pi" ? { retirementTarget } : {}),
		...(helmCommit ? { helmCommit } : {}),
		...(version ? { version } : {}),
		...(resume ? { resume: { run: Number(resume[1]), attempt: Number(resume[2]) } } : {}),
		...(publicationPrepare === "true" ? { publicationPrepare: true } : {}),
		...(publicationForward === "true" ? { publicationForward: true } : {}),
		...(command === "rollback" ? { revision: Number(revision) } : {}),
	};
}

/** Commands that write the cluster run again in the apply job, after the approval decision. */
export const writes = (command: Command) => command === "deploy" || command === "rollback" || command === "retirement-apply" || command === "agent-volume-apply";
// Matches the exclusive deploy-production group in deploy-production.yml.
export const usesProductionWriteQueue = (command: Command, ref: string | undefined) =>
	ref === "refs/heads/main" && (writes(command) || command === "accept");

/** Selected App source supplies migration journals and release verification packages. */
export function sourceNeeds(command: Command): { checkout: boolean; build: boolean } {
	const build = ["diff", "deploy", "verify"].includes(command);
	return { checkout: build || ["accept", "rollback"].includes(command), build: build || command === "rollback" };
}

export function sourceCheckoutSha(command: Command, releaseSha: string, publicSha?: string): string {
	return command === "rollback" && sha40.test(publicSha ?? "") ? publicSha ?? releaseSha : releaseSha;
}

export const usesAppExecutor = (command: Command) => command === "deploy" || command === "diff" || command === "verify" || command === "accept";

export function planApproval(command: Command, gateReasons: string[] = []): { required: boolean; reasons: string[] } {
	const reasons = command === "rollback" ? ["rollback", ...gateReasons] : command === "deploy" ? gateReasons : [];
	return { required: reasons.length > 0, reasons };
}

/** Why the apply job must not write, or undefined. Approval covers only the reasons it was asked for. */
export function admissionError(input: { command: Command; approved: boolean; plannedReasons: string[]; currentReasons: string[] }): string | undefined {
	if (input.command === "rollback" && !input.approved) return "rollback needs approval in the production-approval Environment";
	if (input.currentReasons.length === 0) return undefined;
	if (!input.approved) return `approval needed (${input.currentReasons.join(", ")}) but the run was not approved`;
	const unapproved = input.currentReasons.filter((reason) => !input.plannedReasons.includes(reason));
	return unapproved.length ? `new approval reasons since the plan: ${unapproved.join(", ")}; start a new run` : undefined;
}

export function kubeconfig(audience: string, credentialScript: string, ca: string, node = process.execPath, identity = ""): string {
	if (identity !== "" && identity !== "service-account")
		throw new DeployError("DEPLOY_CONFIGURATION_INVALID", "unknown production deploy identity");
	return oidcKubeconfig(audience, credentialScript, ca, node, identity === "service-account" ? "system:serviceaccount:agent-infra-deployer:production-deployer" : undefined);
}

/** Keeps only the gate's counts, object kinds and booleans. */
export function gateSummary(gate: unknown): { reasons: string[]; summary: NonNullable<Receipt["gate"]> } {
	const value = gate as { kind?: unknown; approvalReasons?: unknown; rolls?: unknown; activeExecutions?: unknown; migrations?: Record<string, unknown> } | null;
	const reasons = value?.approvalReasons;
	const rolls = value?.rolls;
	if (value?.kind !== "agent-infra-deploy-gate" || !Array.isArray(reasons) || !Array.isArray(rolls) ||
		![...reasons, ...rolls].every((item) => typeof item === "string" && /^[a-z-]{1,40}$/u.test(item)))
		throw new DeployError("DEPLOY_GATE_INVALID", "deploy gate output is not a gate receipt");
	const migrations = Object.fromEntries(Object.entries(value.migrations ?? {}).filter(([name]) => /^[a-z-]{1,40}$/u.test(name)).map(([name, state]) => {
		const entry = state as { pending?: unknown; databaseAhead?: unknown } | null;
		return [name, Number.isSafeInteger(entry?.pending) && typeof entry?.databaseAhead === "boolean"
			? { pending: entry.pending as number, databaseAhead: entry.databaseAhead }
			: { unreadable: true as const }];
	}));
	const active = value.activeExecutions;
	return {
		reasons: reasons as string[],
		summary: { rolls: rolls as string[], activeExecutions: Number.isSafeInteger(active) ? (active as number) : null, migrations },
	};
}

/** Adds the unreadable-input reasons even if the gate omitted them: an unread check never passes. */
export function failClosedReasons(reasons: string[], gate: NonNullable<Receipt["gate"]>): string[] {
	const result = new Set(reasons);
	const migrations = Object.values(gate.migrations);
	if (migrations.length === 0 || migrations.some((state) => "unreadable" in state)) result.add("migrations-unreadable");
	if (gate.rolls.length > 0 && gate.activeExecutions === null) result.add("active-executions-unreadable");
	return [...result];
}

/** Object headers of a helm-diff run, e.g. "agent-infra, agent-infra-api, Deployment (apps) has changed". */
export function diffChanges(output: string): string[] {
	return [...output.matchAll(/^([a-z0-9-]+), ([a-z0-9.-]+), ([A-Za-z]+) \(([a-z0-9.]*)\) (has changed|has been added|has been removed):$/gmu)]
		.map((match) => `${match[3]}/${match[2]} ${match[5].replace(/^has (been )?/u, "")}`)
		.slice(0, 100);
}

/** Project only contract-defined evidence into the public artifact. */
export function acceptOutcome(receipt: unknown, expected: AcceptanceBinding): AcceptanceResult {
	const value = receipt as (Partial<AcceptanceBinding> & {
		kind?: unknown;
		passed?: unknown;
		subjectCount?: unknown;
		primarySubjectVerified?: unknown;
		distinctPrincipals?: unknown;
		principalsActive?: unknown;
		oidcReceiptSha256?: unknown;
		templates?: Record<string, {
			passed?: unknown;
			modelCompleted?: unknown;
			otherDenied?: unknown;
			persistedReply?: unknown;
			releaseImage?: unknown;
		}>;
	}) | null;
	const bound = value?.kind === "agent-infra-hosted-task-accept" && value.version === expected.version &&
		value.sourceSha === expected.sourceSha && value.revision === expected.revision && value.run === expected.run && value.attempt === expected.attempt;
	const revision = expected.revision;
	if (!bound) return {passed: false, templates: {}, passedTemplateCount: 0, revision};

	// The deployed Helm executor may still emit the historical two-subject contract.
	const legacy = value.subjectCount === undefined && value.primarySubjectVerified === undefined;
	const principalVerified = legacy
		? value.distinctPrincipals === true && value.principalsActive === true
		: value.subjectCount === 1 && value.primarySubjectVerified === true;
	const expectedSubjectCount = legacy ? 2 : 1;
	const hash = value.oidcReceiptSha256;
	const oidcReceiptSha256 = typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash) ? hash : undefined;
	const subjectCount = oidcReceiptSha256 && principalVerified ? expectedSubjectCount : 0;
	const templates = Object.fromEntries(Object.keys(manifestKeys["templates-amd64"]!).map(id => {
		const result = value.templates?.[id];
		return [id, result?.passed === true && result.persistedReply === true && result.modelCompleted === true &&
			result.releaseImage === true && (!legacy || result.otherDenied === true)];
	}));
	const results = Object.values(templates);
	return {
		passed: subjectCount > 0 && value.passed === true && results.every(Boolean),
		templates,
		passedTemplateCount: results.filter(Boolean).length,
		revision,
		subjectCount,
		...(oidcReceiptSha256 ? {oidcReceiptSha256} : {}),
	};
}

export function historySummary(history: unknown): NonNullable<Receipt["history"]> {
	return (Array.isArray(history) ? history : []).map((entry) => ({
		revision: Number(entry?.revision),
		status: /^[a-z-]{1,30}$/u.test(String(entry?.status)) ? String(entry.status) : "unknown",
		updated: /^[\d\-T:.+ Z]{1,40}$/u.test(String(entry?.updated)) ? String(entry.updated) : "",
	})).filter((entry) => Number.isSafeInteger(entry.revision));
}

const outsidePrefix = "(outside the pull prefix)";

/** The deploy entry's registry check (helm repository scripts/image-registry.mjs), reduced to public fields. */
export function imageSummary(check: unknown): ImageCheck {
	const value = check as { kind?: unknown; prefix?: unknown; passed?: unknown; images?: unknown };
	if (value?.kind !== "agent-infra-image-registry-check" || typeof value.prefix !== "string" || !Array.isArray(value.images))
		throw new DeployError("DEPLOY_IMAGE_CHECK_INVALID", "the image registry check output is not readable");
	const prefix = `${value.prefix}/`;
	const digest = /^sha256:[a-f0-9]{64}$/u;
	const images = value.images.map((entry: { repository?: unknown; digest?: unknown; status?: unknown }) => {
		const repository = typeof entry?.repository === "string" ? entry.repository : "";
		const status = typeof entry?.status === "string" && /^[a-z]{1,16}$/u.test(entry.status) ? entry.status : "error";
		const name = repository.startsWith(prefix) && /^[a-z0-9._/-]{1,128}$/u.test(repository.slice(prefix.length)) ? repository.slice(prefix.length) : outsidePrefix;
		return { name, digest: typeof entry?.digest === "string" && digest.test(entry.digest) ? entry.digest : "invalid", status };
	});
	const counts: Record<string, number> = {};
	for (const image of images) counts[image.status] = (counts[image.status] ?? 0) + 1;
	// Fail closed: a present status does not pass an entry whose digest or repository did not validate.
	const passed = value.passed === true && images.every((image) => image.status === "present" && image.digest !== "invalid" && image.name !== outsidePrefix);
	return { passed, checked: images.length, counts, images };
}

/** ImageCache objects of the lane by status phase; creation does not wait for Ready. */
export function imageCacheSummary(list: unknown): ImageCaches {
	const items = (list as { items?: unknown })?.items;
	if (!Array.isArray(items)) return { unreadable: true };
	const phases: Record<string, number> = {};
	for (const item of items as Array<{ status?: { phase?: unknown } }>) {
		const phase = typeof item?.status?.phase === "string" && /^[A-Za-z]{1,32}$/u.test(item.status.phase) ? item.status.phase : "Pending";
		phases[phase] = (phases[phase] ?? 0) + 1;
	}
	return { total: items.length, phases };
}

const deploymentEnvironment = /^(?:prod|p[1-5])$/u;
/**
 * Entries of the deployment repository checkout outside the workflow Spec §10.3 layout: agent-infra
 * keeps one top-level `agent-infra/` directory whose environments are prod and the preview slots.
 * Reported in the receipt only; the layout does not change the deploy outcome, so reading never
 * throws and symlinks are reported by name without being followed.
 */
export function deploymentRepositoryLayout(root: string): string[] {
	const outside: string[] = [];
	const entries = (path: string, label: string) => {
		try {
			return readdirSync(path, { withFileTypes: true });
		} catch {
			outside.push(`${label} (unreadable)`);
			return [];
		}
	};
	const top = entries(root, ".");
	for (const entry of top)
		if (entry.name.startsWith("agent-infra") && !(entry.name === "agent-infra" && entry.isDirectory()))
			outside.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
	if (!top.some((entry) => entry.name === "agent-infra" && entry.isDirectory())) return outside.sort();
	const app = entries(join(root, "agent-infra"), "agent-infra");
	for (const directory of ["environments", ".secrets"]) {
		const entry = app.find((item) => item.name === directory);
		if (!entry) continue;
		const label = `agent-infra/${directory}`;
		if (!entry.isDirectory()) {
			outside.push(label);
			continue;
		}
		for (const child of entries(join(root, label), label))
			if (!(child.isDirectory() && deploymentEnvironment.test(child.name))) outside.push(`${label}/${child.name}`);
	}
	return outside.sort();
}

const markdownPath = (path: string) => path.replace(/[^a-zA-Z0-9./ _-]/gu, (char) => `&#${char.codePointAt(0)};`);
const relationText = {
	"app-source": "App source",
	"dispatch-transition": "dispatch commit; the App source predates its own executor",
	dispatch: "dispatch commit",
} as const;

export function summaryMarkdown(receipt: Receipt): string {
	const lines = [
		`## Production ${receipt.phase}: ${receipt.command ?? "unknown"} ${receipt.passed ? "passed" : "failed"}`,
		"",
		"| Field | Value |",
		"| --- | --- |",
		`| Helm deployment repository commit | ${receipt.helmCommit ?? "unknown"} |`,
		`| Version | ${receipt.version ?? (receipt.publication ? "current (legacy receipt)" : "unknown")} |`,
		`| App source SHA | ${receipt.sourceSha ?? "unknown"} |`,
		`| Helm revision | ${receipt.revisionBefore ?? "unknown"}${receipt.revisionAfter !== undefined ? ` → ${receipt.revisionAfter}` : ""} |`,
	];
	if (receipt.executor) lines.push(`| Dispatch commit | ${receipt.executor.dispatchSha} |`,
		`| Executor commit | ${receipt.executor.sha} (${relationText[receipt.executor.relation]}) |`);

	if (receipt.deploymentRepositoryLayout) {
		const outside = receipt.deploymentRepositoryLayout.map((path) => `<code>${markdownPath(path)}</code>`);
		lines.push(`| Deployment repository layout | ${outside.length ? `${outside.length} outside agent-infra/ prod and preview slots (not blocking)<br>${outside.join("<br>")}` : "ok"} |`);
	}
	if (receipt.offlineChecks) lines.push(`| Offline checks | ${receipt.offlineChecks.join(", ") || "none"} |`);
	if (receipt.approval) {
		const decision = receipt.approval.required ? `required: ${receipt.approval.reasons.join(", ")}` : "not required";
		lines.push(`| Approval | ${decision}${receipt.approval.approved ? " (approved)" : ""} |`);
	}
	if (receipt.gate) {
		const migrations = Object.entries(receipt.gate.migrations)
			.map(([name, state]) => `${name} ${"unreadable" in state ? "unreadable" : `${state.pending} pending${state.databaseAhead ? ", database ahead" : ""}`}`);
		lines.push(`| Gate | rolls: ${receipt.gate.rolls.join(", ") || "none"}; in-flight executions: ${receipt.gate.activeExecutions ?? "unreadable"}; migrations: ${migrations.join("; ")} |`);
	}
	if (receipt.changes) lines.push(`| Changes | ${receipt.changes.join("<br>") || "none"} |`);
	if (receipt.secretBaseline) {
		if (receipt.secretBaseline.writeOutcome === "unknown") lines.push("| Secret baseline write | unknown; paths and hashes show the attempted update |");
		lines.push(`| Secret baseline readback | ${receipt.secretBaseline.readbackVerified ? "verified" : "unverified"} |`);
		for (const action of ["updated", "removed"] as const) {
			for (const entry of receipt.secretBaseline[action]) {
				lines.push(`| Secret file ${action} | <code>${markdownPath(entry.path)}</code> \`${entry.sha256}\` |`);
			}
		}
	}
	if (receipt.imageBindings) {
		const { baseRevision, baseSourceSha, sha256, rows } = receipt.imageBindings;
		lines.push(`| Image bindings | derived from revision ${baseRevision} (${baseSourceSha}); \`${sha256}\`; ${rows.api} API and ${rows.worker} Worker rows |`);
	}
	if (receipt.retainedTemplates) {
		const { baseRevision, releases, sha256 } = receipt.retainedTemplates;
		lines.push(`| Retained templates | added ${releases.join(", ")} from revision ${baseRevision}; \`${sha256}\` |`);
	}
	if (receipt.images) {
		const counts = Object.entries(receipt.images.counts).map(([status, count]) => `${count} ${status}`).join(", ");
		const failed = receipt.images.images.filter((image) => image.status !== "present").map((image) => `${image.status} ${image.name}@${image.digest}`);
		lines.push(`| Internal registry | ${receipt.images.passed ? "passed" : "failed"}: ${receipt.images.checked} digests (${counts})${failed.length ? `<br>${failed.join("<br>")}` : ""} |`);
	}
	if (receipt.imageCaches) {
		const caches = "unreadable" in receipt.imageCaches ? "unreadable"
			: `${receipt.imageCaches.total} (${Object.entries(receipt.imageCaches.phases).map(([phase, count]) => `${count} ${phase}`).join(", ") || "none"})`;
		lines.push(`| ImageCache | ${caches} |`);
	}
	if (receipt.accept) {
		const accept = receipt.accept;
		const details = Object.entries(accept.templates).map(([id, ok]) => `${id} ${ok ? "ok" : "failed"}`).join(", ");
		lines.push(`| Accept | ${accept.passed ? "passed" : "failed"}${details ? ` (${details})` : ""} |`);
		if (accept.subjectCount !== undefined) lines.push(`| Acceptance subjects | ${accept.subjectCount} |`);
		lines.push(`| Templates passed | ${accept.passedTemplateCount} |`);
		if (accept.revision) lines.push(`| Accept revision | ${accept.revision} |`);
	}
	if (receipt.forwardPublication) {
		const stage = receipt.forwardPublication;
		lines.push(`| Forward publication | ${stage.selectedBefore.codex} → ${stage.selectedAfter.codex} (DB predecessor ${stage.predecessors.codex}) |`);
		lines.push(`| Model and capacity measurement | reused ${stage.measurement.sha256} |`);
		lines.push(`| Administrator revocation | ${stage.revocation} |`);
		lines.push(`| Forward verify | ${stage.verify} |`);
	}
	if (receipt.sessionRecovery) {
		const { revision, writes, restored } = receipt.sessionRecovery;
		lines.push(`| Session recovery target | revision ${revision}, ${writes.length} bound objects |`);
		if (receipt.phase === "apply" && (receipt.command === "rollback" || !receipt.passed))
			lines.push(`| Session recovery readback | ${restored === undefined ? "unconfirmed" : restored ? "restored" : "different revision"} |`);
	}
	for (const entry of receipt.history ?? []) lines.push(`| Revision ${entry.revision} | ${entry.status} ${entry.updated} |`);
	for (const step of receipt.steps)
		lines.push(`| Step ${step.name} | exit ${step.exitCode}, ${step.seconds}s${step.exitCode !== 0 && step.errorCodes ? `; ${stepErrorCodesText(step.errorCodes)}` : ""} |`);
	if (receipt.command === "rollback" && receipt.phase === "apply" && receipt.passed)
		lines.push(`| Next | revert the deployment repository commits made after revision ${receipt.revisionAfter ?? "unknown"}, then run diff |`);
	if (receipt.recovery) {
		const { original, helm, measurement, publications, verify } = receipt.recovery;
		lines.push(`| Original production run/attempt | ${original.run}/${original.attempt} |`,
			`| Original Helm upgrade and smoke | ${helm.from} → ${helm.to}, ${helm.smoke} |`,
			`| Original measurement | ${measurement.outcome} (${measurement.sha256}) |`,
			...publications.map(item => `| Publication ${item.publicationId} | ${item.status} (${item.action}) |`),
			`| Final remote verify | ${verify ?? "pending"} |`);
	}
	if (receipt.administratorPreparation) {
		const stage = receipt.administratorPreparation;
		lines.push(`| Administrator Exact route | ${stage.routes} |`,
			`| New publication | ${stage.newPublicationId} (${stage.newPublication?.status ?? "awaiting administrator"}) |`,
			`| Verified API replicas | ${stage.apiReplicas} |`, `| Final remote verify | ${stage.verify ?? "pending"} |`);
		if (stage.rollbackReadback) lines.push(
			`| Rollback restored adopted baseline | ${stage.rollbackReadback.deployedBaseline ?? "unconfirmed"} |`,
			`| Candidate ConfigMap still present | ${stage.rollbackReadback.candidateConfigMapPresent ?? "unconfirmed"} |`);
	}
	if (receipt.preflight) lines.push(`| Template preflight | ${receipt.preflight === "required" ? "required; final diff follows measurement" : receipt.preflight} |`);
	if (receipt.log) lines.push(`| Command output | Secret ${receipt.logNamespace ?? secretNamespace}/${receipt.log} |`);
	if (receipt.error) lines.push(`| Error | ${receipt.error.replaceAll("|", "\\|")} |`);
	return `${lines.join("\n")}\n`;
}

type ProductionLane = { release: string; namespace: string; helmHistoryNamespace: string };

type Context = {
	inputs: Inputs;
	phase: Phase;
	work: string;
	log: string;
	receipt: Receipt;
	env: NodeJS.ProcessEnv;
	helm: string;
	source: string;
	selectedRevision?: number;
	liveCapacityHash?: string;
	legacyCapacityHash?: string;
	liveSource?: string;
	livePreflightArchive?: string;
	liveBaselineHash?: string;
	liveBaselineScoped?: boolean;
	liveEnvironmentCommit?: string;
	tagPublication?: { proof: string; release: DeploymentRelease };
	// null: the deployment repository supplies this release's bindings.
	imageBindings?: NonNullable<Receipt["imageBindings"]> | null;
	// null: this run appends no template release to the deployment repository's list.
	retainedTemplates?: NonNullable<Receipt["retainedTemplates"]> | null;
	livePreflight?: Record<string, string>;
	liveValues?: any;
	rollbackValues?: { current: any; target: any; failedHistory?: NonNullable<Receipt["history"]> };
	networkEvidence?: Record<string, string | undefined>;
	initialLogNamespace?: string;
	originalPreflightLogs?: Set<string>;
	lane?: ProductionLane;
	helmRepository?: string;
	deploymentHistory?: ReturnType<typeof deploymentRepositoryHistory>;
	verifiedHelmMain?: string;
	evaluationInput?: ReturnType<typeof readProductionEvaluationInput>;
	appExecutor?: { sha: string; tree: string; root: string };
	dispatchOutput?: { buffer: string; target: string };
};

/** Runs a command with its stderr in the private log; stdout is returned, never printed. */
function capture(context: Context, command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string; secret?: boolean; maxBuffer?: number; timeout?: number; step?: string } = {}): string {
	appendFileSync(context.log, `\n$ ${command} ${args[0] ?? ""}\n`);
	const started = Date.now();
	const result = spawnSync(command, args, {
		env: options.env ?? context.env, cwd: options.cwd, input: options.input, encoding: "utf8", timeout: options.timeout, maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
		stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
	});
	if (!options.secret) appendFileSync(context.log, result.stderr ?? "");
	if (result.status !== 0) {
		// A failed deploy.sh step still lists its error codes; its raw output stays out of every log.
		if (options.step)
			recordStep(context, options.step, result.status ?? 1, started, redactEvaluationOutput(context, `${result.stderr ?? ""}\n${result.stdout ?? ""}`));
		throw new DeployError("DEPLOY_COMMAND_FAILED", `${command} ${args[0] ?? ""} exited ${result.status ?? result.signal}`);
	}
	return result.stdout;
}

/** Adds a deploy.sh step to the receipt and run log; a failed step lists its output error codes (workflow Spec §10.3). */
function recordStep(context: Context, name: string, exitCode: number, started: number, output: string) {
	const seconds = Math.round((Date.now() - started) / 1000);
	const errorCodes = exitCode === 0 ? [] : stepErrorCodes(output);
	context.receipt.steps.push({ name, exitCode, seconds, errorCodes });
	console.log(`${name}: exit ${exitCode} after ${seconds}s${exitCode === 0 ? "" : `; ${stepErrorCodesText(errorCodes)}`}`);
}

/** Runs one deploy.sh command with all of its output in the private log. */
function openStep(context: Context, name: string, args: string[]) {
	const started = Date.now();
	const file = join(context.work, `step-${context.receipt.steps.length}.out`);
	const fd = openSync(file, "w", 0o600);
	console.log(`Running ${name}`);
	const finish = (exitCode: number, captured?: string) => {
		closeSync(fd);
		const output = captured ?? readFileSync(file, "utf8");
		appendFileSync(context.log, `\n$ deploy.sh prod ${args.join(" ")}\n${output}`);
		const imageCheck = context.env.AGENT_INFRA_IMAGE_CHECK_OUTPUT;
		let images: ImageCheck | undefined;
		if (imageCheck && existsSync(imageCheck)) {
			images = imageSummary(JSON.parse(readFileSync(imageCheck, "utf8")));
			context.receipt.images = images;
			rmSync(imageCheck);
		}
		recordStep(context, name, exitCode, started, output);
		return { exitCode, output, images };
	};
	const input = ["gate", "diff", "deploy", "preflight", "preflight-retained"].includes(args[0]!) ?
		context.evaluationInput?.runtime : undefined;
	return {command: join(context.helm, "agent-infra", "deploy.sh"), args: ["prod", ...args],
		options: {env: context.env, cwd: context.helm, input, stdio: [input ? "pipe" : "ignore", fd, fd] as ["pipe" | "ignore", number, number]}, finish};
}

function step(context: Context, name: string, args: string[]) {
	const job = openStep(context, name, args);
	if (job.options.input) {
		const result = spawnSync(job.command, job.args, { ...job.options, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
			stdio: ["pipe", "pipe", "pipe"] });
		const output = redactEvaluationOutput(context, (result.stdout ?? "") + (result.stderr ?? ""));
		return job.finish(result.error ? 1 : result.status ?? 1, output);
	}
	const result = spawnSync(job.command, job.args, job.options);
	return job.finish(result.status ?? 1);
}

// The Actions runner signals the step entry PID. Forward cancellation to the
// private accept entry so it can cancel its own unfinished Task.
async function acceptanceStep(context: Context) {
	const job = openStep(context, "accept", ["accept", "--task-api"]);
	const child = spawn(job.command, job.args, job.options);
	let cancelled = false;
	const forward = (signal: NodeJS.Signals) => { cancelled = true; child.kill(signal); };
	const interrupt = () => forward("SIGINT");
	const terminate = () => forward("SIGTERM");
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		const code = await new Promise<number>((resolve) => {
			child.once("error", () => resolve(1));
			child.once("close", (status) => resolve(status ?? 1));
		});
		return job.finish(cancelled ? 1 : code);
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}

function required(context: Context, name: string, args: string[]): string {
	const checksImages = name === "diff" || name === "deploy" || args.includes("--preflight-pending");
	const { exitCode, output, images } = step(context, name, args);
	if (checksImages && !images) delete context.receipt.images;
	if (exitCode !== 0 && checksImages && images && !images.passed && (images.counts.missing ?? 0) > 0)
		throw new DeployError("DEPLOY_IMAGE_REGISTRY_MISSING", `${images.counts.missing} rendered digest(s) are missing from the internal registry; mirror them first`);
	if (exitCode !== 0) throw new DeployError("DEPLOY_STEP_FAILED", `${name} failed; see the command output Secret`);
	if (checksImages && (!images?.passed || images.checked === 0))
		throw new DeployError("DEPLOY_IMAGE_CHECK_REQUIRED", "a successful internal registry check is required");
	if (checksImages) offlineCheck(context, "registry");
	return output;
}

/** Records offline checks an ordinary deploy or diff Plan completed (workflow Spec §10.3.4); Apply lists none. */
function offlineCheck(context: Context, ...names: OfflineCheck[]): void {
	const { command, resume, publicationPrepare, publicationForward } = context.inputs;
	if (context.phase !== "plan" || (command !== "deploy" && command !== "diff") || resume || publicationPrepare || publicationForward) return;
	const checks = context.receipt.offlineChecks ??= [];
	for (const name of names) if (!checks.includes(name)) checks.push(name);
}

function readHistory(context: Context, max: number): Receipt["history"] {
	const lane = context.lane;
	if (!lane) return undefined;
	let history: Receipt["history"];
	try {
		history = historySummary(JSON.parse(capture(context, "helm", ["history", lane.release, "-n", lane.helmHistoryNamespace, "--max", String(max), "-o", "json"])));
	} catch { /* Only the original namespace can represent a fresh installation. */ }
	if (lane.helmHistoryNamespace === dedicatedHistoryNamespace && (!history?.length || history.some(entry => entry.revision < 1)))
		throw new DeployError("DEPLOY_HISTORY_UNREADABLE", "cannot read the migrated production Helm history");
	return history;
}

const currentRevision = (context: Context) => readHistory(context, 1)?.at(-1)?.revision;

type ReleaseManifest = { schemaVersion: 1; commitSha: string; platform: string; images: Record<string, { repository: string; digest: string }> };
type DeploymentRelease = { version?: string; secretBaselineSha256?: string; secretBaselineReleaseScoped?: boolean; environmentCommit?: string; source: { repository: string; sha: string; releaseRun: number; attempt: number }; manifests: Record<string, ReleaseManifest> };
const manifestKeys: Record<string, Record<string, string>> = {
	"platform-amd64": { web: "web", platformApi: "platform-api", platformWorker: "platform-worker", enterpriseDirectorySync: "enterprise-directory-sync" },
	"runtime-host": { runtimeHost: "agent-runtime-host" },
	"templates-amd64": { codex: "agent-runtime-codex", claude: "agent-runtime-claude", opencode: "agent-runtime-opencode", pi: "agent-runtime-pi" },
};

function validateDeploymentRelease(value: DeploymentRelease): DeploymentRelease {
	const hasBaseline = value?.secretBaselineSha256 !== undefined || value?.secretBaselineReleaseScoped !== undefined || value?.environmentCommit !== undefined;
	if (!value?.source || value.source.repository !== "AgoraIO-Extensions/agent-infra" || !sha40.test(value.source.sha) ||
		!Number.isSafeInteger(value.source.releaseRun) || value.source.releaseRun <= 0 || !Number.isSafeInteger(value.source.attempt) || value.source.attempt <= 0 ||
		(hasBaseline && (typeof value.secretBaselineReleaseScoped !== "boolean" || typeof value.environmentCommit !== "string" ||
			!sha40.test(value.environmentCommit) || typeof value.secretBaselineSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.secretBaselineSha256))) ||
		(value.version !== undefined && !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value.version)))
		throw new DeployError("DEPLOY_RELEASE_INVALID", "release provenance is missing or invalid");
	for (const [name, keys] of Object.entries(manifestKeys)) {
		const manifest = value.manifests?.[name];
		if (manifest?.schemaVersion !== 1 || manifest.commitSha !== value.source.sha || manifest.platform !== "linux/amd64" ||
			Object.entries(keys).some(([key, imageName]) => manifest.images?.[key]?.repository !== `ghcr.io/agoraio-extensions/agent-infra/${imageName}` || !/^sha256:[a-f0-9]{64}$/u.test(manifest.images[key]?.digest ?? "")))
			throw new DeployError("DEPLOY_RELEASE_INVALID", "release image receipts are incomplete or inconsistent");
	}
	return value;
}

/** Resolves only a successful tag publication; input code is never executed. */
function tagRelease(context: Context, version: string): DeploymentRelease {
	const api = (path: string, paginate = false) => JSON.parse(capture(context, "gh", ["api", ...(paginate ? ["--paginate", "--slurp"] : []), `repos/AgoraIO-Extensions/agent-infra/${path}`]));
	let object = api(`git/ref/tags/${version}`).object;
	for (let depth = 0; object?.type === "tag" && depth < 5; depth++) object = api(`git/tags/${object.sha}`).object;
	if (object?.type !== "commit" || !sha40.test(object.sha)) throw new DeployError("DEPLOY_VERSION_INVALID", "tag does not resolve to a commit");
	const sourceSha = object.sha;
	const pages = api(`actions/workflows/publish-images.yml/runs?branch=${version}&event=push&status=success&per_page=100`, true);
	const runs = pages.flatMap((page: { workflow_runs: any[] }) => page.workflow_runs).filter((run: any) => run.head_sha === sourceSha && run.head_branch === version);
	if (!runs.length) throw new DeployError("DEPLOY_VERSION_UNPUBLISHED", "tag has no successful Publish images run");
	const run = runs[0];
	if (validatePublicationRun(run, String(run.id), String(run.run_attempt)) !== sourceSha)
		throw new DeployError("DEPLOY_VERSION_INVALID", "publication source does not match the tag");
	if (!["ahead", "identical"].includes(api(`compare/${sourceSha}...main`).status))
		throw new DeployError("DEPLOY_VERSION_INVALID", "tag source is not on main");
	const artifacts = api(`actions/runs/${run.id}/artifacts?per_page=100`, true).flatMap((page: { artifacts: any[] }) => page.artifacts);
	const identity = (stem: string) => {
		const name = `${stem}-${sourceSha}-${run.run_attempt}`;
		const matches = artifacts.filter((artifact: any) => artifact.name === name);
		if (matches.length !== 1 || matches[0].expired || matches[0].size_in_bytes <= 0 || matches[0].size_in_bytes > 1_000_000)
			throw new DeployError("DEPLOY_VERSION_UNPUBLISHED", "publication artifact missing, expired or invalid");
		const artifact = matches[0];
		if (!Number.isSafeInteger(artifact.id) || artifact.id <= 0) throw new DeployError("DEPLOY_VERSION_INVALID", "publication artifact lacks an immutable ID");
		return [name, artifact.id, artifact.size_in_bytes, artifact.digest ?? null];
	};
	const proof = JSON.stringify([version, sourceSha, run.id, run.run_attempt, identity("published-indexes"), identity("published-platform-indexes")]);
	if (context.tagPublication) {
		if (proof !== context.tagPublication.proof) throw new DeployError("DEPLOY_RELEASE_MOVED", "selected publication changed after plan; start a new run");
		return context.tagPublication.release;
	}
	const publicationDirectory = mkdtempSync(join(context.work, "publication-"));
	const download = (stem: string) => {
		const name = `${stem}-${sourceSha}-${run.run_attempt}`;
		const directory = join(publicationDirectory, name);
		capture(context, "gh", ["run", "download", String(run.id), "--repo", "AgoraIO-Extensions/agent-infra", "--name", name, "--dir", directory]);
		const file = join(directory, `${stem}.jsonl`);
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_000_000) throw new DeployError("DEPLOY_VERSION_INVALID", "publication file is invalid");
		const text = readFileSync(file, "utf8");
		for (const row of text.trim().split("\n").map((line) => JSON.parse(line)))
			if (row.sourceTag ? row.sourceTag !== version : !String(row.reference).endsWith(`:${version}`)) throw new DeployError("DEPLOY_VERSION_INVALID", "artifact tag does not match version");
		return text;
	};
	const templates = download("published-indexes");
	const platform = download("published-platform-indexes");
	let plan: ReturnType<typeof planFromPublication>;
	try {
		plan = planFromPublication(templates, platform, sourceSha);
	} catch (error) {
		if (error instanceof Error && error.message === "MIRROR_RELEASE_INCOMPLETE") throw new DeployError("DEPLOY_VERSION_UNPUBLISHED", "publication is incomplete");
		throw error;
	}
	if (plan.status !== "planned") throw new DeployError("DEPLOY_VERSION_UNPUBLISHED", "publication is not a full release");
	const manifests = Object.fromEntries(Object.entries(manifestKeys).map(([name, keys]) => [name, {
		schemaVersion: 1 as const, commitSha: sourceSha, platform: "linux/amd64",
		images: Object.fromEntries(Object.entries(keys).map(([key, imageName]) => {
			const image = plan.images.find((image) => image.name === imageName);
			if (!image) throw new DeployError("DEPLOY_VERSION_UNPUBLISHED", "publication is incomplete");
			return [key, { repository: image.source.split("@")[0] as string, digest: image.digest }];
		})),
	}]));
	const release = validateDeploymentRelease({ version, source: { repository: "AgoraIO-Extensions/agent-infra", sha: sourceSha, releaseRun: run.id, attempt: run.run_attempt }, manifests });
	context.tagPublication = { proof, release };
	return release;
}

function bindReleasePlan(context: Context, revision: number,
	release: (DeploymentRelease & { imageBindingsSha256?: string; retainedTemplatesSha256?: string }) | { rollbackTo: number }): void {
	const identity = createHash("sha256").update(JSON.stringify({ revision, release })).digest("hex");
	if (context.phase === "apply" && context.env.PLANNED_RELEASE !== identity)
		throw new DeployError("DEPLOY_RELEASE_MOVED", "production revision or selected publication changed after plan; start a new run");
	output(context, "release_identity", identity);
	context.selectedRevision = revision;
}

function releaseManifest(context: Context, revision: number): string {
	const lane = context.lane!;
	return capture(context, "helm", ["get", "manifest", lane.release, "-n", lane.helmHistoryNamespace ?? lane.namespace,
		"--revision", String(revision)], { secret: true });
}

async function prepareRollback(context: Context): Promise<void> {
	const { current, target, failedHistory } = context.rollbackValues!;
	const needsSdkRecovery = (values: any) => selectsAcsSessions(values) || carriesAcsSessions(values);
	if (!failedHistory && !usesAcsAgentWithSessionScheduling(current) && !needsSdkRecovery(current) && !selectsAcsSessions(target)) {
		recordSessionRecovery(context);
		return;
	}
	const namespace = context.lane!.namespace;
	const recovery = await import("./session-compute-recovery.ts");
	const restored = releaseManifest(context, context.inputs.revision!);
	const restoredDeployment = recovery.sessionRecoveryDeployment(restored, namespace);
	const acceptsAcs = restoredDeployment?.admission?.includes("acs");
	const latest = { revision: context.selectedRevision!, values: current };
	const sources: (typeof latest & { manifest?: string; sdkRecovery: boolean })[] = [];
	if (failedHistory) {
		// Helm still reports the failed attempt as latest. The deployed revision
		// and any intervening attempts can also have left recoverable allocations.
		const lastSuccess = failedHistory.findLast(entry => entry.status === "deployed" || entry.status === "superseded");
		const deployed = failedHistory.find(entry => entry.status === "deployed");
		const first = deployed?.revision ?? lastSuccess?.revision;
		if (first === undefined)
			throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot identify a successful Helm rollback source");
		const implicated = failedHistory.filter(entry => entry.revision >= first);
		if (implicated.at(-1)?.revision !== latest.revision ||
			implicated.some((entry, index) => entry.revision !== first + index || entry.status === "unknown"))
			throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot verify the successful and failed Helm rollback sources");
		const lane = context.lane!;
		for (const { revision } of implicated) {
			const values = revision === latest.revision ? current : JSON.parse(capture(context, "helm",
				["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(revision), "-o", "json"], { secret: true }));
			const manifest = releaseManifest(context, revision);
			const source = recovery.sessionRecoveryDeployment(manifest, namespace);
			if (!source)
				throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot verify the Session admission of a Helm rollback source");
			const carriesAcs = source.session === "acs" || source.admission?.includes("acs") ||
				needsSdkRecovery(values) || (usesAcsAgentWithSessionScheduling(values) && values.sessionRuntimeScheduling.compute === "acs");
			if (!source.admission && (carriesAcs || !recovery.hasVerifiedPlatformEciAdmission(manifest, namespace, args =>
				capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true }))))
				throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot verify the Session admission of a Helm rollback source");
			if (carriesAcs && (!acceptsAcs || (source.agent === "acs" && restoredDeployment?.agent !== "acs")))
				throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot prove that ACS Session recovery is no longer needed");
			sources.push({ revision, values, manifest, sdkRecovery: carriesAcs && source.agent === "eci" });
		}
	} else {
		protectAcsAgentSessionAdmission(context, recovery, current, restoredDeployment?.admission);
		sources.push({ ...latest, sdkRecovery: needsSdkRecovery(current) });
	}
	const approvals = sources.filter(source => source.sdkRecovery);
	if (!approvals.length && selectsAcsSessions(target)) approvals.push(sources.at(-1)!);
	if (approvals.length) {
		if (!acceptsAcs && !selectsAcsSessions(current) && carriesAcsSessions(current))
			throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot prove that ACS Session recovery is no longer needed");
		if (!acceptsAcs)
			throw new DeployError("DEPLOY_SESSION_RECOVERY_ADMISSION_MISSING", "the stored Helm target denies creation of retained ACS Sessions");
		try {
			const verify = await sdkSessionRecoveryAdoptionVerifier(context);
			const planned = recovery.storedSdkSessionRecovery(restored, target, namespace, validateDeploymentRelease(target.deploymentRelease), verify);
			const previous = approvals.map(({ revision, values, manifest }) => {
				const source = recovery.storedSdkSessionRecovery(manifest ?? releaseManifest(context, revision), values, namespace,
					validateDeploymentRelease(values.deploymentRelease), verify);
				recovery.assertSameSdkSessionRecovery(source.configuration, planned.configuration);
				recovery.assertSameSdkSessionRecoveryBudget(source.capacity, planned.capacity);
				return { revision, manifestSha256: source.manifestSha256, archiveSha256: source.archiveSha256 };
			});
			const sourceBinding = failedHistory
				? createHash("sha256").update(JSON.stringify([sources.map(({ revision, manifest }) =>
					[revision, createHash("sha256").update(manifest!).digest("hex")]), previous])).digest("hex")
				: previous[0]!.manifestSha256;
			recordSessionRecovery(context, context.inputs.revision!, planned, sourceBinding);
		} catch (error) {
			if (error instanceof DeployError && error.code === "DEPLOY_SESSION_RECOVERY_MOVED") throw error;
			appendFileSync(context.log, `\nSession recovery verification: ${error instanceof Error ? error.stack : "unknown" }\n`);
			throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "the stored Helm target must contain both original SDK capacity approvals");
		}
	} else {
		recordSessionRecovery(context);
	}
}

async function sdkSessionRecoveryAdoptionVerifier(context: Context): Promise<import("./session-compute-recovery.ts").VerifySdkSessionRecoveryAdoption> {
	// The selected protected source already builds the model catalog for preflight.
	const { parseAdoptedTemplateValidationV2 } = await import(pathToFileURL(join(context.source, "packages/model-catalog/dist/index.mjs")).href);
	const namespace = context.lane!.namespace;
	const get = (name: string, format: string) => capture(context, "kubectl", [
		"--request-timeout=30s", "get", "namespace", name, "-o", format,
	], { secret: true });
	const clusterUid = get("kube-system", "jsonpath={.metadata.uid}").trim();
	const live = JSON.parse(get(namespace, "json"));
	return (sourceCommit, files, sdkDigest) => {
		const decode = (key: string) => Buffer.from(files[key]!, "base64");
		const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
		const adopted = parseAdoptedTemplateValidationV2(JSON.parse(decode("api/template-validation-codex.json").toString("utf8")), {
			sourceCommit, clusterUid, namespace, namespaceUid: live.metadata.uid,
			installationId: live.metadata.labels?.["agent-infra.agora.io/bootstrap-id"],
		}, Date.now());
		const candidate = decode("evidence/template-validation/codex/candidate.json");
		const preflight = decode("evidence/template-validation/codex/preflight.json");
		const receipt = JSON.parse(preflight.toString("utf8"));
		if (adopted.candidate.templateId !== "codex" || adopted.candidate.imageDigest !== sdkDigest ||
			adopted.candidate.status !== "passed" || adopted.candidate.evidenceKind !== "real-runtime-model" ||
			!isDeepStrictEqual(JSON.parse(candidate.toString("utf8")), adopted.candidate) ||
			adopted.adoption.provenance.candidateFileSha256 !== sha256(candidate) ||
			adopted.adoption.provenance.preflightFileSha256 !== sha256(preflight) ||
			receipt.executionId !== adopted.candidate.executionId || receipt.terminalStatus !== "completed" ||
			receipt.validatedAt !== adopted.candidate.validatedAt || receipt.transport !== "paseo-sdk-pod" ||
			!isDeepStrictEqual(receipt.validationTarget, adopted.adoption.target))
			throw new Error("SESSION_RECOVERY_MODEL_EVIDENCE_DRIFT");
	};
}

function eciAgentSessionScheduling(values: any) {
	const agent = values?.agentWorkloadScheduling;
	const sessions = values?.sessionRuntimeScheduling;
	if (agent?.enabled === true && agent.compute === "acs") return;
	if (sessions?.enabled === true) return sessions;
}

function selectsAcsSessions(values: any) {
	return eciAgentSessionScheduling(values)?.compute === "acs";
}

function carriesAcsSessions(values: any) {
	return eciAgentSessionScheduling(values)?.retainBothComputes === true;
}

function usesAcsAgentWithSessionScheduling(values: any) {
	return values?.agentWorkloadScheduling?.enabled === true && values.agentWorkloadScheduling.compute === "acs" &&
		values.sessionRuntimeScheduling?.enabled === true;
}

function protectAcsAgentSessionAdmission(
	context: Context,
	recovery: typeof import("./session-compute-recovery.ts"),
	current: any,
	admission: readonly string[] | undefined,
) {
	if (admission?.includes("acs") || !usesAcsAgentWithSessionScheduling(current)) return;
	if (current.sessionRuntimeScheduling.compute !== "acs") {
		const previous = releaseManifest(context, context.selectedRevision!);
		const previousAdmission = recovery.sessionRecoveryDeployment(previous, context.lane!.namespace)?.admission;
		if (previousAdmission?.includes("eci") && !previousAdmission.includes("acs")) return;
	}
	throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot prove that ACS Session recovery is no longer needed");
}

function recordSessionRecovery(
	context: Context,
	revision?: number,
	target?: Pick<NonNullable<Receipt["sessionRecovery"]>, "archiveSha256" | "manifestSha256" | "writes">,
	candidate?: string,
) {
	const binding = target ? createHash("sha256").update(JSON.stringify([revision, target.manifestSha256,
		target.archiveSha256, target.writes, candidate])).digest("hex") : "";
	if (context.phase === "apply" && (context.env.PLANNED_SESSION_RECOVERY ?? "") !== binding)
		throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "Session recovery requirements changed after Plan");
	if (target && revision !== undefined) {
		const { manifestSha256, archiveSha256, writes } = target;
		context.receipt.sessionRecovery = { revision, manifestSha256, archiveSha256, writes, binding };
		output(context, "session_recovery", binding);
	}
}

async function prepareDeploySessionRecovery(context: Context, manifest: string) {
	const recovery = await import("./session-compute-recovery.ts");
	const namespace = context.lane!.namespace;
	const candidateManifest = readFileSync(manifest, "utf8");
	const candidate = recovery.sessionRecoveryDeployment(candidateManifest, namespace);
	const current = context.liveValues;
	protectAcsAgentSessionAdmission(context, recovery, current, candidate?.admission);
	const fromAcs = selectsAcsSessions(current) || carriesAcsSessions(current);
	const scopedCandidate = candidate?.agent === "eci" &&
		(candidate.session === "acs" || candidate.admission?.includes("acs"));
	if (!fromAcs && !scopedCandidate) {
		recordSessionRecovery(context);
		return;
	}
	if (!scopedCandidate && !selectsAcsSessions(current) && carriesAcsSessions(current))
		throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot prove that ACS Session recovery is no longer needed");
	if (!candidate?.admission?.includes("acs") || !candidate.admission.includes("eci") || candidate.agent !== "eci")
		throw new DeployError("DEPLOY_SESSION_RECOVERY_ADMISSION_MISSING", "the candidate must retain both Session compute admissions");
	const release = validateDeploymentRelease(JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")));
	const revision = context.selectedRevision!;
	const prove = <T>(operation: () => T): T => {
		try {
			return operation();
		} catch (error) {
			if (error instanceof DeployError) throw error;
			throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "the selected release needs matching measured SDK capacity on ECI and ACS");
		}
	};
	const configuration = prove(() => recovery.readSdkSessionRecoveryConfiguration(candidate, namespace, release));
	const verifyAdoption = await sdkSessionRecoveryAdoptionVerifier(context);
	const baseline = () => {
		if (candidate.session === "eci" && !fromAcs) return;
		if (!revision)
			throw new DeployError("DEPLOY_SESSION_RECOVERY_BASELINE_MISSING", "deploy the measured ECI recovery revision before enabling ACS Sessions");
		const manifest = releaseManifest(context, revision);
		const deployment = recovery.sessionRecoveryDeployment(manifest, namespace);
		if (!deployment?.admission?.includes("acs") || !deployment.admission.includes("eci"))
			throw new DeployError("DEPLOY_SESSION_RECOVERY_BASELINE_MISSING", "the atomic Helm target must admit recovery on ECI and ACS");
		return prove(() => {
			const lane = context.lane!;
			const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace ?? lane.namespace,
				"--revision", String(revision), "-o", "json"], { secret: true }));
			const measured = recovery.storedSdkSessionRecovery(manifest, values, namespace, validateDeploymentRelease(values.deploymentRelease), verifyAdoption);
			recovery.assertSameSdkSessionRecovery(configuration, measured.configuration);
			return measured;
		});
	};
	const initial = baseline();
	const candidateIdentity = createHash("sha256").update(JSON.stringify([candidate.session, configuration.source,
		configuration.sdkDigest, configuration.workerDigest, configuration.declaration.toString("base64"), candidate.writes])).digest("hex");
	if (initial) recordSessionRecovery(context, revision, initial, candidateIdentity);
	else {
		// This establishes the ECI recovery revision. Its atomic target can only
		// have admitted ECI allocations, and remains the ordinary Helm baseline.
		const plan = context.env.PLANNED_SESSION_RECOVERY ?? "";
		if (context.phase === "apply" && plan !== candidateIdentity)
			throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the planned ECI recovery revision inputs changed");
		output(context, "session_recovery", candidateIdentity);
	}
	return {
		confirm() {
			const current = baseline();
			if (!isDeepStrictEqual(initial, current))
				throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the stored atomic recovery revision changed");
		},
		verify(rendered: string, snapshot: ResultSnapshot) {
			prove(() => {
				const deployment = recovery.sessionRecoveryDeployment(rendered, namespace);
				if (!deployment || deployment.session !== candidate.session || deployment.agent !== candidate.agent ||
					!isDeepStrictEqual(deployment.writes, candidate.writes))
					throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the final Session deployment differs from the planned placement and admission");
				const mounted = recovery.readSdkSessionRecoveryConfiguration(deployment, namespace, release);
				recovery.assertSameSdkSessionRecovery(configuration, mounted);
				const approved = recovery.approvedSdkSessionRecoveryCapacity(mounted, snapshot, candidate.session, verifyAdoption);
				if (initial) recovery.assertSameSdkSessionRecoveryBudget(approved, initial.capacity);
			});
		},
	};
}

function imageBindingsFailure(error: unknown): never {
	const code = error instanceof Error && /^DEPLOY_(?:IMAGE_BINDINGS_[A-Z_]+|RELEASE_INVALID)$/u.test(error.message)
		? error.message : "DEPLOY_IMAGE_BINDINGS_BASE_INVALID";
	throw new DeployError(code, "cannot derive this release's image bindings from the deployed revision");
}

/**
 * Derives the selected release's image bindings when the deployment repository has none
 * (workflow Spec §10.3 「部署输入」). The base is the file adopted by the deployed revision, so
 * Plan and Apply produce the same bytes. Returns the derived file's SHA-256.
 */
function prepareImageBindings(context: Context, revision: number, live: any, release: DeploymentRelease): string | undefined {
	if (context.imageBindings !== undefined) return context.imageBindings?.sha256;
	const root = join(context.helm, "agent-infra", ".secrets", "prod");
	const relative = (source: string) => join("release-config", source, "image-bindings.json");
	const file = join(root, relative(release.source.sha));
	if (lstatSync(file, { throwIfNoEntry: false })) {
		context.imageBindings = null;
		return undefined;
	}
	const baseSource = live.deploymentRelease?.source?.sha;
	const baseHash = live.deploymentRelease?.secretBaselineSha256;
	let base: Buffer | undefined;
	if (revision > 0 && typeof baseSource === "string" && sha40.test(baseSource) && typeof baseHash === "string" && /^[a-f0-9]{64}$/u.test(baseHash)) {
		try {
			base = readBaselineFile(baseHash, relative(baseSource), baselineKubectl(context));
		} catch { /* An unreadable store has no usable base. */ }
	}
	if (!base) throw new DeployError("DEPLOY_IMAGE_BINDINGS_BASE_UNAVAILABLE",
		"the deployed revision's adopted image bindings are unavailable; commit this release's bindings to the deployment repository");
	let derived: ReturnType<typeof deriveImageBindings>;
	try {
		derived = deriveImageBindings(base, releaseImageDigests(release.manifests));
	} catch (error) {
		imageBindingsFailure(error);
	}
	for (const directory of [dirname(dirname(file)), dirname(file)]) {
		const entry = lstatSync(directory, { throwIfNoEntry: false });
		if (!entry) mkdirSync(directory, { mode: 0o700 });
		else if (!entry.isDirectory()) throw new Error("image bindings directory is not a directory");
	}
	writeFileSync(file, derived.bytes, { mode: 0o600, flag: "wx" });
	const record = { baseRevision: revision, baseSourceSha: baseSource as string, sha256: createHash("sha256").update(derived.bytes).digest("hex"), rows: derived.rows };
	appendFileSync(context.log, `\nimage bindings derived from revision ${revision} (${record.baseSourceSha}): ${record.sha256}\n`);
	context.imageBindings = context.receipt.imageBindings = record;
	return record.sha256;
}

/**
 * Appends the deployed revision's template release and the releases it carried to this run's
 * `images.retainedTemplateReleases` (workflow Spec §10.3 「部署输入」). Every input is bound by the
 * plan, so Apply writes the same record. Returns the record's SHA-256 when anything is appended.
 */
function prepareRetainedTemplates(context: Context, revision: number, live: any, release: DeploymentRelease): string | undefined {
	if (context.retainedTemplates !== undefined) return context.retainedTemplates?.sha256;
	context.retainedTemplates = null;
	const root = join(context.helm, "agent-infra");
	let sha256: string;
	let releases: string[];
	try {
		// Only the executor writes this release's record; a committed one is refused.
		if (lstatSync(join(root, ".secrets", "prod", "release-config", release.source.sha, retainedRecordName), { throwIfNoEntry: false }))
			throw new Error("retained template release record is committed");
		// A legacy release without deploymentRelease keeps the deployment repository's list.
		if (revision <= 0 || !live.deploymentRelease) return undefined;
		const deployed = validateDeploymentRelease(live.deploymentRelease);
		// Without an adopted baseline the carried releases are unknown, so the revision is no base.
		if (!deployed.secretBaselineSha256) throw new Error("the deployed revision has no adopted secret baseline");
		// Only a verified baseline without the record carries no releases; an unreadable baseline fails.
		const record = readBaselineFile(deployed.secretBaselineSha256,
			join("release-config", deployed.source.sha, retainedRecordName), baselineKubectl(context));
		const derived = deriveRetainedTemplateReleases({ lane: readFileSync(join(root, "environments", "prod", "lane.json")), record,
			deployed: deployed.manifests["templates-amd64"], selectedSha: release.source.sha });
		if (!derived) return undefined;
		sha256 = writeRetainedTemplateReleases(root, release.source.sha, derived);
		releases = derived.releases.map(entry => entry.commitSha);
	} catch {
		throw new DeployError("DEPLOY_RETAINED_TEMPLATES_INVALID", "cannot retain the deployed revision's template releases");
	}
	appendFileSync(context.log, `\nretained template releases derived from revision ${revision}: ${sha256}\n`);
	context.retainedTemplates = context.receipt.retainedTemplates = { baseRevision: revision, releases, sha256 };
	return sha256;
}

function prepareRelease(context: Context, lane: ProductionLane): void {
	const command = context.inputs.command;

	const history = readHistory(context, 100) ?? [];
	delete context.env.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS;
	if (writes(command) || command === "diff") {
		// Resolve individual historical image receipts only if an ACS gate needs them.
		const revisions = [...new Set([context.inputs.revision, ...history.slice().reverse().map(entry => entry.revision)]
			.filter((revision): revision is number => Number.isSafeInteger(revision) && Number(revision) > 0))];
		const file = join(context.work, "networkpolicy-release-revisions.json");
		const { helmHistoryNamespace, ...workload } = lane;
		writeFileSync(file, JSON.stringify({ ...workload, revisions,
			...(helmHistoryNamespace !== undefined && helmHistoryNamespace !== lane.namespace && { helmHistoryNamespace }) }), { mode: 0o600 });
		context.env.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS = file;
	}
	let active = command === "rollback" ? history.find(entry=>entry.revision===context.inputs.revision) : history.filter((entry) => entry.status === "deployed").at(-1);
	if (!active && lane.helmHistoryNamespace === dedicatedHistoryNamespace)
		throw new DeployError("DEPLOY_HISTORY_UNREADABLE", "the migrated production Helm history lacks the requested revision");
	if (command === "status" || command === "rollback") {
		if (command === "rollback") {
			// Rollback uses Helm's stored manifest. The chart is supplied for the publication check only.
			context.env.AGENT_INFRA_CHART_DIR = executorChart;
			const latest = history.at(-1);
			const revision = latest?.revision;
			if (!revision) throw new DeployError("DEPLOY_HISTORY_UNREADABLE", "cannot bind rollback to the current Helm revision");
			const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(revision), "-o", "json"]));
			const target = context.inputs.revision!;
			const targetValues = active && JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(target), "-o", "json"], { secret: true }));
			context.rollbackValues = { current: values, target: targetValues, failedHistory: latest?.status === "failed" ? history : undefined };
			bindReleasePlan(context, revision, { rollbackTo: target });
			if (values.deploymentRelease) {
				const release = validateDeploymentRelease(values.deploymentRelease);
				context.receipt.sourceSha = release.source.sha;
				context.receipt.version = release.version;
				context.receipt.publication = { runId: release.source.releaseRun, attempt: release.source.attempt };
			}
		}
		if (active) {
			if (command === "status") context.selectedRevision = active.revision;
			const values = JSON.parse(capture(context,"helm",["get","values",lane.release,"-n",lane.helmHistoryNamespace,"--revision",String(active.revision),"-o","json"]));
			if (values.deploymentRelease) {
				const release=validateDeploymentRelease(values.deploymentRelease);
				context.receipt.sourceSha=release.source.sha;context.receipt.version=release.version;context.receipt.publication={runId:release.source.releaseRun,attempt:release.source.attempt};
			}
		}
		return;
	}
	// A successful empty release inventory proves absence; an unreadable history never does.
	if (!active && history.length === 0 && context.inputs.version) {
		const inventory=JSON.parse(capture(context,"helm",["list","--all","--filter",`^${lane.release}$`,"-n",lane.helmHistoryNamespace,"-o","json"]));
		if (Array.isArray(inventory) && inventory.length === 0) active={revision:0,status:"absent",updated:""};
	}
	// A failed/pending newer revision needs its owner's disposition before a new deployment.
	if (!active || (active.revision !== 0 && active.revision !== history.at(-1)?.revision))
		throw new DeployError("DEPLOY_RELEASE_NOT_SETTLED", "production release needs its deployment owner's disposition");
	const live = active.revision > 0 ? JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(active.revision), "-o", "json"])) : {};
	context.liveValues = live;
	const capacity = live.configuration?.worker?.["session-capacity.json"];
	if (typeof capacity === "string") {
		const selected = (setting?: {enabled?: boolean; compute?: string}) => setting?.enabled === true && setting.compute === "acs" ? "acs" : "eci";
		const agent = selected(live.agentWorkloadScheduling);
		const session = selected(live.sessionRuntimeScheduling);
		const bytes = Buffer.from(capacity, "base64");
		context.legacyCapacityHash = preflightCapacityInputSha256(bytes);
		context.liveCapacityHash = preflightCapacityInputSha256(bytes, {agent, session});
	}
	context.liveSource = live.deploymentRelease?.source?.sha;
	context.livePreflightArchive = live.deploymentPreflightResults;
	context.liveBaselineHash = live.deploymentRelease?.secretBaselineSha256;
	context.liveBaselineScoped = live.deploymentRelease?.secretBaselineReleaseScoped;
	context.liveEnvironmentCommit = live.deploymentRelease?.environmentCommit;
	context.livePreflight = {};
	for (const [component, files] of Object.entries(live.configuration ?? {})) {
		if (component !== "api" && component !== "worker") continue;
		for (const [name, value] of Object.entries(files ?? {})) {
			if ((component === "api" && /^template-validation-(codex|claude|opencode|pi)\.json$/u.test(name)) ||
				(component === "worker" && name === "execution-capacity-profiles.json")) {
				if (typeof value === "string") context.livePreflight[`${component}/${name}`] = value;
			}
		}
	}
	let release: DeploymentRelease;
	if (context.inputs.version) release = tagRelease(context, context.inputs.version);
	else if (live.deploymentRelease) release = validateDeploymentRelease(live.deploymentRelease);
	else {
		// One-time migration: old releases have no deploymentRelease metadata. Only accept the
		// private receipts when every running standard image matches, never lane.json's version pin.
		release = validateDeploymentRelease(JSON.parse(readFileSync(join(context.helm, "agent-infra", "environments", "prod", "release-migration.json"), "utf8")));
	}
	// verify reads back the deployed revision; a version only names that deployed publication.
	if (command === "verify" && context.inputs.version) {
		const deployed = live.deploymentRelease && validateDeploymentRelease(live.deploymentRelease);
		if (!deployed || !isDeepStrictEqual([deployed.source, deployed.manifests], [release.source, release.manifests]))
			throw new DeployError("DEPLOY_VERSION_INVALID", "verify accepts only the deployed version");
		release = { ...deployed, version: release.version };
	}
	if (!context.inputs.version || command === "verify") {
		const roles: Record<string,string> = {web:"web",platformApi:"api",platformWorker:"worker",enterpriseDirectorySync:"directory"};
		const matches = (ref: unknown, image: {repository:string;digest:string}) => typeof ref === "string" && ref.endsWith(`/${image.repository.split("/").at(-1)}@${image.digest}`);
		for (const [key,role] of Object.entries(roles))
			if (!matches(live.images?.[role],release.manifests["platform-amd64"]!.images[key]!)) throw new DeployError("DEPLOY_CURRENT_RELEASE_UNKNOWN", "live workload images do not match the current release receipt");
		const runtime=release.manifests["runtime-host"]!.images.runtimeHost!;
		if (!matches(live.images?.runtimeHost && `${live.images.runtimeHost.repository}@${live.images.runtimeHost.digest}`,runtime)) throw new DeployError("DEPLOY_CURRENT_RELEASE_UNKNOWN", "live RuntimeHost does not match the current release receipt");
		for (const image of Object.values(release.manifests["templates-amd64"]!.images)) {
			const candidates=(live.imageCaches?.images ?? []).filter((ref: unknown)=>typeof ref === "string" && ref.includes(`/${image.repository.split("/").at(-1)}@`));
			if(candidates.length!==1 || !matches(candidates[0],image)) throw new DeployError("DEPLOY_CURRENT_RELEASE_UNKNOWN", "live current template images do not match the current release receipt");
		}
	}
	const { secretBaselineSha256: _baseline, secretBaselineReleaseScoped: _scope, environmentCommit: _env, ...publication } = release;
	const ordinaryDeploy = command === "deploy" && !context.inputs.resume && !context.inputs.publicationPrepare && !context.inputs.publicationForward;
	const imageBindingsSha256 = command === "diff" || ordinaryDeploy ? prepareImageBindings(context, active.revision, live, release) : undefined;
	const retainedTemplatesSha256 = command === "diff" || ordinaryDeploy ? prepareRetainedTemplates(context, active.revision, live, release) : undefined;
	// Apply derives again in its own checkout; a different base or receipt changes this identity.
	bindReleasePlan(context, active.revision, imageBindingsSha256 || retainedTemplatesSha256 ? {
		...publication, ...(imageBindingsSha256 && { imageBindingsSha256 }), ...(retainedTemplatesSha256 && { retainedTemplatesSha256 }),
	} : publication);
	if (context.phase === "plan" && ordinaryDeploy) {
		// Only the public source and digests of the selected workload roles leave the runner.
		const manifests = Object.fromEntries(Object.entries(manifestKeys).map(([name, roles]) => [name, {
			commitSha: release.source.sha,
			images: Object.fromEntries(Object.keys(roles).map(key => {
				const { repository, digest } = release.manifests[name]!.images[key]!;
				return [key, { repository, digest }];
			})),
		}]));
		const candidate = { source: { repository: release.source.repository, sha: release.source.sha }, manifests };
		output(context, "release", Buffer.from(JSON.stringify(candidate)).toString("base64url"));
	}
	context.receipt.sourceSha = release.source.sha;
	context.receipt.version = release.version;
	context.receipt.publication = { runId: release.source.releaseRun, attempt: release.source.attempt };
	const file = join(context.work, "release.json");
	writeFileSync(file, JSON.stringify(release), { mode: 0o600 });
	context.env.AGENT_INFRA_RELEASE_FILE = file;
	context.env.AGENT_INFRA_CHART_DIR = executorChart;
}

function resolveLogNamespace(context: Context): string {
	try {
		const dedicated = context.env.PRODUCTION_DEPLOY_IDENTITY === "service-account";
		const state = capture(context, "kubectl", ["--request-timeout=30s", "get", "namespace", logNamespace, "--ignore-not-found",
			"-o", 'go-template={{.metadata.name}}/{{index .metadata.labels "agent-infra.agora.io/log-owner"}}/{{index .metadata.labels "agent-infra.agora.io/role"}}',
		]).trim();
		if (!state && !dedicated && context.initialLogNamespace !== logNamespace) return secretNamespace;
		if (state === logNamespace + "/production-deployer/deploy-executor-logs") {
			if (!dedicated || capture(context, "kubectl", ["--request-timeout=30s", "auth", "can-i", "list", "secrets", "-n", logNamespace]).trim() === "yes") return logNamespace;
		}
	} catch { /* Failed state reads also stop the run. */ }
	throw new DeployError("DEPLOY_LOG_STORAGE_UNAVAILABLE", "restore the dedicated log installation before continuing");
}

function prepareNetworkPolicyVerifier(context: Context): void {
	if (context.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE) return;
	// Both jobs verified this archive against the running executor's commit.
	const workspace = context.env.GITHUB_WORKSPACE;
	const metadata = JSON.parse(readFileSync(join(context.env.RUNNER_TEMP!, "executor-commit.json"), "utf8"));
	if (!workspace?.startsWith("/") || !sha40.test(context.env.GITHUB_SHA ?? "") || metadata.sha !== context.env.GITHUB_SHA || !sha40.test(metadata.tree?.sha ?? ""))
		throw new DeployError("DEPLOY_EXECUTOR_SOURCE_INVALID", "the protected executor source tree is unavailable");
	context.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = metadata.tree.sha;
	const yamlPackage = join(workspace, "node_modules", "yaml");
	const archive = join(context.work, "yaml.tgz");
	// This is the root lockfile's yaml@2.8.3 tarball, the verifier's only external dependency.
	capture(context, "bash", ["-ec", 'source "$1"; fetch "$2" "$3" "$4"', "yaml",
		join(workspace, "deploy", "ack", "fetch-deploy-tool.sh"),
		"https://registry.npmmirror.com/yaml/-/yaml-2.8.3.tgz", "9539805d7447def2bed5c5b4acacc283362c5e80abc5d93472b2f35f0cbf85ad", archive]);
	mkdirSync(yamlPackage, { recursive: true });
	capture(context, "tar", ["-xzf", archive, "--strip-components=1", "-C", yamlPackage]);
	for (const [name, key] of Object.entries(networkEvidenceFiles)) {
		const evidence = context.networkEvidence?.[key];
		if (evidence !== undefined) {
			const file = join(context.work, key);
			writeFileSync(file, evidence, { mode: 0o600, flag: "wx" });
			context.env[name] = file;
		}
	}
}

function buildExecutorVerifierDependencies(context: Context): void {
	const cwd = context.env.GITHUB_WORKSPACE!;
	const env = { ...context.env, pnpm_config_registry: "https://registry.npmmirror.com" };
	const packages = ["--filter", "@agent-infra/contracts", "--filter", "@agent-infra/platform-core"];
	capture(context, "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", "agent-infra", ...packages], { env, cwd });
	capture(context, "pnpm", [...packages, "run", "build"], { env, cwd });
}

function recordExecutor(context: Context, relation: NonNullable<Receipt["executor"]>["relation"], sha = context.env.GITHUB_SHA ?? ""): void {
	const dispatch = dispatchSha(context.env) ?? "";
	if (sha40.test(dispatch) && sha40.test(sha)) context.receipt.executor = { dispatchSha: dispatch, sha, relation };
}

/** Spec §10.3 「源码传输」: true when the verified App source must finish this run with its own executor. */
function selectAppExecutor(context: Context, sourceSha: string): boolean {
	const executorSha = context.env.GITHUB_SHA ?? "";
	if (context.env.AGENT_INFRA_DISPATCH_SHA !== undefined) {
		if (sourceSha !== executorSha)
			throw new DeployError("DEPLOY_RELEASE_MOVED", "the selected App source is not this App source executor; start a new run");
		return false;
	}
	if (sourceSha === executorSha) {
		recordExecutor(context, "app-source");
		return false;
	}
	// An App source that predates its own executor still has to be on protected main.
	const comparison = JSON.parse(capture(context, "gh", ["api", `repos/AgoraIO-Extensions/agent-infra/compare/${sourceSha}...main`]));
	if (!["ahead", "identical"].includes(comparison.status)) throw new DeployError("DEPLOY_VERSION_INVALID", "App source is not on main");
	const support = appExecutorSupport(context.source, "production");
	if (support === "absent") {
		recordExecutor(context, "dispatch-transition");
		return false;
	}
	if (support === "unsupported")
		throw new DeployError("DEPLOY_EXECUTOR_SOURCE_UNSUPPORTED", "the App source declares an executor protocol this dispatch commit does not run");
	const tree = capture(context, "git", ["--no-replace-objects", "-C", context.source, "rev-parse", "HEAD^{tree}"]).trim();
	if (!sha40.test(tree)) throw new DeployError("DEPLOY_EXECUTOR_SOURCE_INVALID", "the App source executor tree is unavailable");
	context.appExecutor = { sha: sourceSha, tree, root: context.source };
	return true;
}

function flushDispatchOutput(context: Context): void {
	const pending = context.dispatchOutput;
	if (!pending) return;
	delete context.dispatchOutput;
	appendFileSync(pending.target, readFileSync(pending.buffer));
	context.env.GITHUB_OUTPUT = pending.target;
}

/** Apply runs only the executor commit that finished its Plan. */
function bindPlannedExecutor(context: Context): void {
	const executor = context.env.GITHUB_SHA ?? "";
	if (context.phase === "plan") output(context, "executor_sha", executor);
	else if (!sha40.test(executor) || context.env.PLANNED_EXECUTOR_SHA !== executor)
		throw new DeployError("DEPLOY_EXECUTOR_CHANGED", "the executor commit differs from the Plan; start a new run");
}

/** The App source executor repeats the run from its own commit; its receipt is this step's receipt. */
async function runAppSourceExecutor(context: Context, phase: Phase, env: NodeJS.ProcessEnv): Promise<number | undefined> {
	const { sha, tree, root } = context.appExecutor!;
	const temp = join(env.RUNNER_TEMP!, "app-executor");
	rmSync(temp, { recursive: true, force: true });
	mkdirSync(temp, { mode: 0o700 });
	const workspace = join(temp, "workspace");
	renameSync(root, workspace);
	writeFileSync(join(temp, "executor-commit.json"), JSON.stringify({ sha, tree: { sha: tree } }), { mode: 0o600 });
	const executor = realpathSync(workspace);
	console.log(`Running the App source executor ${sha}`);
	// The receipt names the App source executor once its process has started, even if it then writes no receipt.
	const status = await runAppExecutor(join(executor, "deploy", "ack", "production-deploy.ts"), [phase], {
		...env, GITHUB_SHA: sha, GITHUB_WORKSPACE: executor, RUNNER_TEMP: temp, AGENT_INFRA_DISPATCH_SHA: dispatchSha(context.env),
	}, executor, () => recordExecutor(context, "app-source", sha));
	const childReceipt = join(temp, "deploy-receipt.json");
	if (!existsSync(childReceipt)) return undefined;
	writeFileSync(join(env.RUNNER_TEMP!, "deploy-receipt.json"), readFileSync(childReceipt), { mode: 0o600 });
	return status === 0 ? 0 : 1;
}

function connect(context: Context): void {
	const audience = context.env.KUBERNETES_OIDC_AUDIENCE ?? "";
	if (!/^[\w.:-]{1,128}$/u.test(audience)) throw new DeployError("DEPLOY_CONFIGURATION_MISSING", "Environment variable KUBERNETES_OIDC_AUDIENCE is not set");
	const ca = context.env.KUBERNETES_CA_FILE || caFile;
	if (!existsSync(ca)) throw new DeployError("DEPLOY_CONFIGURATION_MISSING", `${ca} is not mounted; is this the agent-infra-deploy runner?`);
	const kubeconfigFile = join(context.work, "kubeconfig");
	const credential = fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url));
	const mode = context.env.PRODUCTION_DEPLOY_IDENTITY ?? "";
	const config = kubeconfig(audience, credential, ca, process.execPath, mode);
	const identity = mode || "direct-oidc";
	context.env.AGENT_INFRA_PRODUCTION_IDENTITY = identity;
	context.env.AGENT_INFRA_PRODUCTION_PHASE = context.phase;
	if (context.phase === "apply" && context.env.PLANNED_DEPLOY_IDENTITY !== identity)
		throw new DeployError("DEPLOY_IDENTITY_CHANGED", "executor identity differs from the plan; start a new run");
	if (context.phase === "plan") output(context, "deploy_identity", identity);
	writeFileSync(kubeconfigFile, config, { mode: 0o600 });
	context.env.KUBECONFIG = kubeconfigFile;
	context.env.AGENT_INFRA_KUBECONFIG = kubeconfigFile;
	if (!retirementCommand(context.inputs.command) && !agentVolumeCommand(context.inputs.command)) context.initialLogNamespace = resolveLogNamespace(context);

	const ordinaryDeploy = context.inputs.command === "deploy" && !context.inputs.resume && !context.inputs.publicationPrepare && !context.inputs.publicationForward;
	const readsNetworkEvidence = ordinaryDeploy || context.inputs.command === "diff" || context.inputs.command === "rollback";
	const readsAcceptance = context.inputs.command === "accept" ||
		(ordinaryDeploy && context.phase === "apply");
	const keys = [
		"helm-repository", "helm-deploy-key", "known-hosts",
		...(readsNetworkEvidence ? Object.values(networkEvidenceFiles) : []),
		...(readsAcceptance ? ["acceptance.json"] : []),
	];
	// Keep fields unrelated to this command outside the executor. Secret GET
	// authorization remains at the Kubernetes object boundary.
	const projection = keys.map(key => `{.data.${key.replaceAll(".", "\\.")}}`).join('{"\\n"}');
	const values = capture(context, "kubectl", [
		"--request-timeout=30s", "-n", secretNamespace, "get", "secret", secretName,
		"-o", `jsonpath=${projection}`,
	], { secret: true }).split("\n");
	if (values.length !== keys.length)
		throw new DeployError("DEPLOY_SECRET_MISSING", "cannot read the fixed deployment credential fields");
	const material = new Map(keys.map((key, index) => [key, values[index]]));
	const value = (key: string) => {
		const encoded = material.get(key);
		return encoded ? Buffer.from(encoded, "base64").toString("utf8") : undefined;
	};
	const deployKey = value("helm-deploy-key");
	const knownHosts = value("known-hosts");
	const helmRepository = value("helm-repository")?.trim();
	if (!deployKey || !knownHosts || !helmRepository?.startsWith("ssh://"))
		throw new DeployError("DEPLOY_SECRET_MISSING", `${secretNamespace}/${secretName} needs helm-repository, helm-deploy-key and known-hosts`);
	const keyFile = join(context.work, "helm-deploy-key");
	const knownHostsFile = join(context.work, "known_hosts");
	writeFileSync(keyFile, deployKey.endsWith("\n") ? deployKey : `${deployKey}\n`, { mode: 0o600 });
	writeFileSync(knownHostsFile, knownHosts, { mode: 0o600 });
	delete context.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE;
	for (const name of Object.keys(networkEvidenceFiles)) delete context.env[name];
	if (readsNetworkEvidence)
		context.networkEvidence = Object.fromEntries(Object.values(networkEvidenceFiles).map(key => [key, value(key)]));
	if (ordinaryDeploy || context.inputs.command === "rollback") prepareNetworkPolicyVerifier(context);
	if (writes(context.inputs.command) && !retirementCommand(context.inputs.command) && !agentVolumeCommand(context.inputs.command)) buildExecutorVerifierDependencies(context);
	delete context.env.AGENT_INFRA_TASK_ACCEPTANCE_FILE;
	delete context.env.AGENT_INFRA_RELAY_KEY_FILE;
	delete context.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
	delete context.env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE;
	delete context.env.AGENT_INFRA_PREFLIGHT_FORCE_CURRENT;
	delete context.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED;
	if (readsAcceptance) {
		const acceptance = value("acceptance.json");
		if (acceptance) {
			let taskApi: unknown;
			let relayKey: unknown;
			try { ({ taskApi, relayKey } = JSON.parse(acceptance)); } catch { /* Report the missing input at the acceptance step. */ }
			if (context.inputs.command === "deploy" && typeof relayKey === "string" && relayKey.trim()) {
				const file = join(context.work, "preflight-relay-key");
				writeFileSync(file, relayKey, { mode: 0o600 });
				context.env.AGENT_INFRA_RELAY_KEY_FILE = file;
			}
			if (context.inputs.command === "accept" && taskApi) {
				const file = join(context.work, "task-acceptance.json");
				writeFileSync(file, JSON.stringify(taskApi), { mode: 0o600 });
				context.env.AGENT_INFRA_TASK_ACCEPTANCE_FILE = file;
			}
		}
	}
	context.env.GIT_SSH_COMMAND = [
		"ssh", "-F", "/dev/null", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
		"-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHostsFile}`, "-i", keyFile,
	].join(" ");

	// Plan pins the main it reads here or the requested helm_commit; Apply keeps the Plan's commit (Spec §10.3 「部署输入」).
	// A clone that lands on a newer main checks out the pinned commit after the production path check.
	// Plan checks its commit against main even when the clone returned it, because main can move after the clone.
	const main = capture(context, "git", ["ls-remote", helmRepository, "refs/heads/main"]).split(/\s+/u)[0] ?? "";
	if (!sha40.test(main)) throw new DeployError("DEPLOY_HELM_MAIN_UNREADABLE", "cannot read the deployment repository main");
	const planned = context.env.PLANNED_HELM_COMMIT ?? "";
	if (context.phase === "apply") {
		if (!sha40.test(planned))
			throw new DeployError("DEPLOY_HELM_MAIN_MOVED", "the Plan recorded no deployment repository commit; start a new run");
		if (context.inputs.helmCommit && context.inputs.helmCommit !== planned)
			throw new DeployError("DEPLOY_HELM_COMMIT_NOT_MAIN", `helm_commit ${context.inputs.helmCommit} is not the planned ${planned}`);
	}
	context.helmRepository = helmRepository;
	capture(context, "git", ["clone", "--quiet", "--depth", "1", "--branch", "main", helmRepository, context.helm]);
	const cloned = capture(context, "git", ["-C", context.helm, "rev-parse", "HEAD"]).trim();
	if (!sha40.test(cloned)) throw new DeployError("DEPLOY_HELM_MAIN_UNREADABLE", "cannot read the deployment repository main");
	const pinned = context.phase === "apply" ? planned : context.inputs.helmCommit ?? main;
	if (pinned !== cloned) pinDeploymentCommit(context, pinned);
	else if (context.phase === "plan") requireDeploymentInputs(context, pinned);
	context.receipt.helmCommit = pinned;
	if (!agentVolumeCommand(context.inputs.command)) context.receipt.deploymentRepositoryLayout = deploymentRepositoryLayout(context.helm);
	// Spec §10.3.4 item 2 is complete; a later input failure keeps it in the Plan receipt.
	offlineCheck(context, "deployment-repository");
	if (!existsSync(join(context.helm,"agent-infra","scripts","deployment-release.mjs")))
		throw new DeployError("DEPLOY_ENVIRONMENT_CONTRACT_REQUIRED", "private main must support runtime release inputs and the generic chart before dispatch");
	// History follows the pinned private commit even when verify restores an older deployment's inputs.
	const laneFile = join(context.helm, "agent-infra", "environments", "prod", "lane.json");
	let lane = JSON.parse(readFileSync(laneFile, "utf8"));
	const { helmHistoryNamespace = productionNamespace } = lane;
	if (helmHistoryNamespace !== productionNamespace && helmHistoryNamespace !== dedicatedHistoryNamespace)
		throw new DeployError("DEPLOY_LANE_INVALID", "unsupported production Helm history namespace");
	context.lane = { release: productionNamespace, namespace: productionNamespace, helmHistoryNamespace };
	context.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = helmHistoryNamespace;
	if (retirementCommand(context.inputs.command) || agentVolumeCommand(context.inputs.command)) {
		if (lane.release !== productionNamespace || lane.namespace !== productionNamespace)
			throw new DeployError("DEPLOY_LANE_INVALID", "the named operation must target the production installation");
		return;
	}
	prepareRelease(context, context.lane);
	if ((context.inputs.command === "verify" || context.inputs.resume || context.inputs.publicationPrepare || context.inputs.publicationForward) &&
		context.liveEnvironmentCommit && context.liveEnvironmentCommit !== context.receipt.helmCommit) {
		capture(context, "git", ["-C", context.helm, "fetch", "--quiet", "--depth", "1", "origin", context.liveEnvironmentCommit]);
		capture(context, "git", ["-C", context.helm, "restore", "--worktree", "--source", context.liveEnvironmentCommit, "--", "agent-infra/environments/prod"]);
		lane = JSON.parse(readFileSync(laneFile, "utf8"));
	}
	if (lane.release !== context.lane.release || lane.namespace !== context.lane.namespace)
		throw new DeployError("DEPLOY_LANE_INVALID", "lane.json must target the agent-infra production release and namespace");
	const sourceSha = context.receipt.sourceSha ?? "";

	const needs = sourceNeeds(context.inputs.command);
	if (!needs.checkout) return;
	// Rollback gates validate the currently trusted enforcement code even when the target release predates it.
	const checkoutSha = sourceCheckoutSha(context.inputs.command, sourceSha, context.env.GITHUB_SHA);
	capture(context, process.execPath, [fileURLToPath(new URL("./source-checkout.ts", import.meta.url)), checkoutSha, context.source]);
	context.env.AGENT_INFRA_SOURCE_WORKTREE = context.source;
	// Spec §10.3 「源码传输」: from here the verified App source runs its own executor.
	if (usesAppExecutor(context.inputs.command) && selectAppExecutor(context, sourceSha)) return;
	// This process keeps the executor (Spec §10.3.4 item 1); a later dependency failure keeps it in the Plan receipt.
	offlineCheck(context, "executor");
	if (context.inputs.command === "diff" || ordinaryDeploy) {
		const path = "deploy/ack/chart/files/template-publication.mjs";
		const git = (args: string[]) => capture(context, "git", ["--no-replace-objects", "-C", context.source, ...args]);
		if (git(["ls-tree", checkoutSha, "--", path])) {
			const publication = git(["show", checkoutSha + ":" + path]);
			if (publication) {
				const values = join(context.work, "publication-worker-values.json");
				writeFileSync(values, JSON.stringify(productionPublicationWorkerValues(publication)), { mode: 0o600 });
				context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE = values;
			}
		}
	}
	// verify loads packages/model-catalog/dist; build only that package and its workspace dependencies.
	// The lockfile pins every package's integrity, so the registry mirror cannot change what is installed.
	const env = { ...context.env, pnpm_config_registry: "https://registry.npmmirror.com" };
	if (needs.build) {
		const filters = ["--filter", "@agent-infra/model-catalog..."];
		if (lane.standardTemplateRegistry !== undefined) filters.push("--filter", "@agent-infra/image-registry...");
		const readsMeasurements = ["deploy", "diff", "verify"].includes(context.inputs.command);
		const worker = readsMeasurements ? ["--filter", "@agent-infra/platform-worker..."] : [];
		const runtime = readsMeasurements ? ["--filter", "@agent-infra/agent-runtime..."] : [];
		capture(context, "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", "agent-infra", ...filters, ...worker], { env, cwd: context.source });
		capture(context, "pnpm", [...filters, ...runtime, "run", "build"], { env, cwd: context.source });
	}

}

/** Spec §10.3 「部署输入」: continue only while main's changes after `commit` leave the production paths untouched. */
function requireDeploymentInputs(context: Context, commit: string): void {
	if (!context.deploymentHistory) {
		// A separate repository keeps the executor's checkout at its depth and working tree.
		const dir = mkdtempSync(join(context.work, "helm-history-"));
		context.deploymentHistory = deploymentRepositoryHistory(args => {
			appendFileSync(context.log, `\n$ git ${args[0] ?? ""}\n`);
			const result = spawnSync("git", ["-C", dir, ...args], {
				env: context.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
			});
			appendFileSync(context.log, result.stderr ?? "");
			return { status: result.status, stdout: result.stdout ?? "" };
		}, context.helmRepository!);
	}
	let drift: ReturnType<NonNullable<Context["deploymentHistory"]>["changes"]>;
	try {
		drift = context.deploymentHistory.changes(commit, "main", "prod");
	} catch {
		throw new DeployError("DEPLOY_HELM_MAIN_UNREADABLE", "cannot read the deployment repository main history");
	}
	if (!drift) throw new DeployError("DEPLOY_HELM_COMMIT_NOT_MAIN", `${commit} is not in the deployment repository main history`);
	if (drift.changed > 0)
		throw new DeployError("DEPLOY_HELM_MAIN_MOVED", `main changed ${drift.changed} production path(s) after ${commit}; start a new run`);
	context.verifiedHelmMain = drift.main;
}

/** Checks out a deployment repository commit other than the cloned main tip. */
function pinDeploymentCommit(context: Context, commit: string): void {
	requireDeploymentInputs(context, commit);
	capture(context, "git", ["-C", context.helm, "fetch", "--quiet", "--depth", "1", "origin", commit]);
	capture(context, "git", ["-C", context.helm, "checkout", "--quiet", "--detach", commit]);
	if (capture(context, "git", ["-C", context.helm, "rev-parse", "HEAD"]).trim() !== commit)
		throw new DeployError("DEPLOY_HELM_MAIN_MOVED", "cannot check out the planned deployment repository commit; start a new run");
	context.receipt.helmCommit = commit;
	if (context.receipt.deploymentRepositoryLayout) context.receipt.deploymentRepositoryLayout = deploymentRepositoryLayout(context.helm);
}

/** Re-reads main before a write. An unchanged main returns at once; a moved one is checked against the production paths. */
function confirmDeploymentMain(context: Context): void {
	const main = capture(context, "git", ["ls-remote", context.helmRepository!, "refs/heads/main"]).split(/\s+/u)[0] ?? "";
	if (!sha40.test(main)) throw new DeployError("DEPLOY_HELM_MAIN_UNREADABLE", "cannot read the deployment repository main");
	if (main === context.receipt.helmCommit || main === context.verifiedHelmMain) return;
	requireDeploymentInputs(context, context.receipt.helmCommit!);
}

const resultSecret = "production-preflight-results";
const agentVolumeCommand = (command: string) => command === "agent-volume-plan" || command === "agent-volume-status" || command === "agent-volume-apply";
const retirementCommand = (command: Command) => command === "retirement-plan" || command === "retirement-apply";

const baselineKubectl = (context: Context) => (args: string[], input?: string) =>
	capture(context, "kubectl", ["--request-timeout=30s", "-n", secretNamespace, ...args], { input, secret: true });

function originalProductionAuthorization(context: Context) {
	const identity = JSON.parse(capture(context, "kubectl", ["--request-timeout=30s", "auth", "whoami", "-o", "json"], { secret: true })).status?.userInfo;
	if (context.env.AGENT_INFRA_PRODUCTION_IDENTITY !== "direct-oidc" || typeof identity?.username !== "string" || !identity.username)
		throw new Error("PREFLIGHT_ORIGINAL_MEASUREMENT_AUTHORIZATION_DRIFT");
	return createHash("sha256").update(JSON.stringify([identity.username, [...(identity.groups ?? [])].sort()])).digest("hex");
}

function readOriginalPreflightLog(context: Context, namespace: string, name: string) {
	return capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace,
		"get", "secret", name, "-o", "json", "--show-managed-fields"], { secret: true, maxBuffer: 4 * 1024 * 1024 });
}

function readClosedOriginalProductionSender(context: Context, tuple: MeasurementTuple, attempt: PreflightAttempt, ledger: OriginalReservationSnapshot) {
	try {
		const revision = originalProductionAuthorization(context);
		const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
		const { proofSha256, log } = observeClosedOriginalSender(reader,
			(namespace, name) => readOriginalPreflightLog(context, namespace, name), tuple, attempt, revision, ledger);
		(context.originalPreflightLogs ??= new Set()).add(`${log.namespace}/${log.name}/${log.uid}`);
		return proofSha256;
	} catch {
		// The original sender stays unknown when any of its evidence is unavailable or inconsistent.
		return undefined;
	}
}

function readOriginalProductionMeasurement(context: Context, tuple: MeasurementTuple, attempt: PreflightAttempt, retire = false) {
	try {
		if (originalProductionAuthorization(context) !== attempt.origin.authorizationRevision)
			throw new Error("PREFLIGHT_ORIGINAL_MEASUREMENT_AUTHORIZATION_DRIFT");
		const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
		const kube = (args: string[], input?: string) =>
			capture(context, "kubectl", ["--request-timeout=30s", "-n", productionNamespace, ...args], { secret: true, input });
		if (attempt.submission?.evidence) {
			const cleanup = observeOriginalCleanup(reader, kube, tuple, attempt, retire);
			return cleanup ? { cleanup } as const : { cleanupPending: true } as const;
		}
		return { observed: observeOriginalMeasurement(reader, kube, tuple, attempt) } as const;
	} catch {
		// This read belongs to one verified CAS record. Storage and CAS failures are handled outside it.
		return {};
	}
}

function verifyFixedLegacyPreflightDenial(context: Context, legacySource: string): boolean {
	const checkout = join(context.work, "legacy-preflight-sources", legacySource);
	if (!existsSync(checkout)) capture(context, process.execPath, [fileURLToPath(new URL("./source-checkout.ts", import.meta.url)), legacySource, checkout], { secret: true });
	const tree = capture(context, "git", ["--no-replace-objects", "-C", checkout, "rev-parse", "HEAD^{tree}"], { secret: true }).trim();
	if (!sha40.test(tree)) return false;
	// Exercise the current private entry with the exact old protected source and no proof.
	// Use the admitted production identity; omit the model credential from this negative dispatch probe.
	const entry = join(context.helm, "agent-infra", "scripts", "template-preflight.mjs");
	const result = spawnSync(process.execPath, ["--experimental-strip-types", entry, "--env", "prod"], {
		env: {
			PATH: context.env.PATH, GITHUB_SHA: legacySource, GITHUB_WORKSPACE: checkout, AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree,
			KUBECONFIG: context.env.KUBECONFIG, AGENT_INFRA_KUBECONFIG: context.env.AGENT_INFRA_KUBECONFIG,
			AGENT_INFRA_PRODUCTION_PHASE: context.env.AGENT_INFRA_PRODUCTION_PHASE,
			AGENT_INFRA_PRODUCTION_IDENTITY: context.env.AGENT_INFRA_PRODUCTION_IDENTITY,
			ACTIONS_ID_TOKEN_REQUEST_URL: context.env.ACTIONS_ID_TOKEN_REQUEST_URL,
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: context.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
		},
		encoding: "utf8", timeout: 10_000, maxBuffer: 8192, stdio: ["ignore", "pipe", "pipe"],
	});
	return result.status === 2 && !result.stdout.trim() &&
		result.stderr.trim() === "template-preflight: PREFLIGHT_PRODUCTION_TOOL_REQUIRED";
}

async function verifyProductionPreflightCutover(context: Context, tuples: MeasurementTuple[], allTuples: MeasurementTuple[],
	store: ReturnType<typeof createPreflightAttemptStore>, phase: "plan" | "apply", originalPlanProof?: string) {
	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const sourceCommit = context.receipt.sourceSha;
	const published = context.receipt.publication;
	const run = context.receipt.run;
	const executorSha = context.env.GITHUB_SHA;
	const cutover = "agent-infra/environments/prod/template-preflight-cutover.json";
	if (!existsSync(join(context.helm, cutover))) return true;
	try {
		const identity = JSON.parse(capture(context, "kubectl", ["--request-timeout=30s", "auth", "whoami", "-o", "json"], { secret: true })).status?.userInfo;
		if (!published || !run || !executorSha || !identity?.username || context.env.AGENT_INFRA_PRODUCTION_IDENTITY !== "direct-oidc")
			throw new Error("PREFLIGHT_CUTOVER_PUBLICATION_UNCONFIRMED");
		const source = capture(context, "git", ["--no-replace-objects", "-C", context.helm, "show", `${context.receipt.helmCommit}:${cutover}`], { secret: true });
		const publication = reader.json(`actions/runs/${published.runId}/attempts/${published.attempt}`);
		if (publication.id !== published.runId || publication.run_attempt !== published.attempt ||
			publication.head_sha !== sourceCommit || publication.conclusion !== "success")
			throw new Error("PREFLIGHT_CUTOVER_PUBLICATION_UNCONFIRMED");
		const proof = await recordProtectedLegacyCutover(JSON.parse(source), executorSha, tuples, reader, store,
			() => capture(context, "kubectl", ["--request-timeout=30s", "-n", productionNamespace,
				"get", "pods,jobs", "-l", "agent-infra.validation-owner", "-o", "json"], { secret: true }),
			legacySource => verifyFixedLegacyPreflightDenial(context, legacySource),
			{ sourcePublishedAt: publication.created_at, currentRun: Number(run.id) }, {
				phase, originalPlanProof, appDirectory: context.source,
				currentReceivers: {
					tuples: allTuples,
					authorizationRevision: createHash("sha256").update(JSON.stringify([identity.username, [...(identity.groups ?? [])].sort()])).digest("hex"),
					readSecretUid: name => capture(context, "kubectl", [
						"--request-timeout=30s", "-n", productionNamespace, "get", "secret", name, "-o", "jsonpath={.metadata.uid}",
					], { secret: true }).trim(),
				},
				readReceiver: (kind, name) => capture(context, "kubectl", [
					"--request-timeout=30s", "-n", productionNamespace, "get", kind.toLowerCase(), name, "--ignore-not-found", "-o", "json",
				], { secret: true }),
				readLegacyLog: (namespace, name) => capture(context, "kubectl", [
					"--request-timeout=30s", "-n", namespace, "get", "secret", name, "-o", "json",
				], { secret: true, maxBuffer: 4 * 1024 * 1024 }),
				retainLegacyLog: (namespace, name, uid) =>
					(context.originalPreflightLogs ??= new Set()).add(`${namespace}/${name}/${uid}`),
			});
		context.receipt.preflightCutoverSha256 = proof;
		return true;
	} catch (error) {
		appendFileSync(context.log, `\nLegacy preflight cutover: ${error instanceof Error ? error.message : "unknown"}\n`);
		return false;
	}
}

function readProductionMeasurementPlan(context: Context, optional = false): Receipt | undefined {
	const run = context.receipt.run;
	const { GITHUB_REPOSITORY_ID, PLANNED_ARTIFACT_ID, PLANNED_ARTIFACT_DIGEST } = context.env;
	// This run's native Plan names its dispatch commit.
	const dispatch = dispatchSha(context.env);
	if (optional && !PLANNED_ARTIFACT_ID && !PLANNED_ARTIFACT_DIGEST) return;
	const planDigest = PLANNED_ARTIFACT_DIGEST?.replace(/^sha256:/u, "");
	if (!run || !dispatch || !planDigest || !/^[a-f0-9]{64}$/u.test(planDigest))
		throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the original approved production measurement plan is unavailable");
	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const artifact = reader.readVerified(Number(run.id), `deploy-plan-receipt-${run.attempt}`, "deploy-receipt.json");
	if (artifact?.id !== Number(PLANNED_ARTIFACT_ID) || artifact.digest !== `sha256:${planDigest}` ||
		artifact.run?.id !== Number(run.id) || artifact.run.head_sha !== dispatch || artifact.run.head_branch !== "main" ||
		artifact.run.repository_id !== Number(GITHUB_REPOSITORY_ID) || artifact.run.head_repository_id !== Number(GITHUB_REPOSITORY_ID))
		throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the native production Plan receipt could not be verified");
	const plan = JSON.parse(artifact.text) as Receipt;
	const proofs = plan.preflightOriginalSenderProofs;
	const validProofs = proofs === undefined || (proofs && typeof proofs === "object" && !Array.isArray(proofs) &&
		(plan.preflightRecheckOriginal === true || plan.preflightReconcileOnly === true) &&
		Array.isArray(plan.preflightMeasurementKeys) && Object.keys(proofs).length > 0 &&
		Object.entries(proofs).every(([key, proof]) => /^[a-f0-9]{64}$/u.test(key) && plan.preflightMeasurementKeys!.includes(key) &&
			typeof proof === "string" && /^[a-f0-9]{64}$/u.test(proof)));
	if (plan.kind !== "agent-infra-production-deploy" || plan.schemaVersion !== 1 || plan.phase !== "plan" ||
		plan.command !== "deploy" || !plan.passed || !isDeepStrictEqual(plan.run, run) || plan.helmCommit !== context.receipt.helmCommit ||
		!validProofs ||
		(plan.preflightReconcileOnly !== undefined && plan.preflightReconcileOnly !== true) ||
		(plan.preflightRecheckOriginal !== undefined && plan.preflightRecheckOriginal !== true))
		throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the native production Plan receipt could not be verified");
	return plan;
}

async function recoverProductionMeasurements(context: Context, tuples: MeasurementTuple[], plan?: Receipt) {
	const store = createPreflightAttemptStore(baselineKubectl(context));
	const result = await reconcileProductionPreflightBatch({
		appDirectory: context.source, phase: context.phase, reconcileOnly: plan?.preflightReconcileOnly, tuples, store,
		read: (tuple, attempt, retire) => readOriginalProductionMeasurement(context, tuple, attempt, retire),
		readClosedSender: (tuple, attempt, ledger) => readClosedOriginalProductionSender(context, tuple, attempt, ledger),
		approvedClosedSenderProofs: plan?.preflightOriginalSenderProofs,
		recordClosedSenderProofs: proofs => {
			if (Object.keys(proofs).length) context.receipt.preflightOriginalSenderProofs = proofs;
		},
		checkCutover: unverified => verifyProductionPreflightCutover(context, unverified, tuples, store, context.phase, plan?.preflightCutoverSha256),
	});
	if (result === "reconcile-only") {
		context.receipt.preflightReconcileOnly = true;
		return;
	}
	if (result === "recheck-original") {
		context.receipt.preflightRecheckOriginal = true;
		return;
	}
	if (result === "original-failed")
		throw new DeployError("DEPLOY_PREFLIGHT_ORIGINAL_FAILED", "the original protected measurement operation completed unsuccessfully");
	if (result === "original-unknown")
		throw new DeployError("DEPLOY_PREFLIGHT_ORIGINAL_UNCONFIRMED", "the original protected measurement still lacks complete terminal evidence");
	if (result === "legacy-unconfirmed") {
		if (plan?.preflightReconcileOnly)
			throw new DeployError("DEPLOY_PREFLIGHT_RECONCILE_ONLY", "original measurement recovery ran; new measurement and deployment are outside this Plan");
		throw new DeployError("DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED", "legacy measurement eligibility is unknown for the planned target");
	}
}

async function bindProductionMeasurement(context: Context, tuples: MeasurementTuple[], verifiedPlan?: Receipt): Promise<void> {
	const plan = verifiedPlan ?? readProductionMeasurementPlan(context)!;
	const run = context.receipt.run!;
	const sourceCommit = context.receipt.sourceSha;
	const planDigest = context.env.PLANNED_ARTIFACT_DIGEST!.replace(/^sha256:/u, "");
	if (context.env.AGENT_INFRA_PRODUCTION_IDENTITY !== "direct-oidc" || !sourceCommit || plan.sourceSha !== sourceCommit || plan.preflight !== "required" ||
		plan.approval?.reasons.join(",") !== (context.env.PLANNED_REASONS ?? "") ||
		!context.receipt.preflightTool || !isDeepStrictEqual(plan.preflightTool, context.receipt.preflightTool) ||
		!context.receipt.preflightMeasurementKeys?.length || !isDeepStrictEqual(plan.preflightMeasurementKeys, context.receipt.preflightMeasurementKeys) ||
		(plan.approval.required && context.env.APPROVAL_RESULT !== "success"))
		throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the measurement is outside the original production Plan");

	const identity = JSON.parse(capture(context, "kubectl", ["--request-timeout=30s", "auth", "whoami", "-o", "json"], { secret: true })).status?.userInfo;
	if (typeof identity?.username !== "string" || !identity.username)
		throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the executing production identity is unavailable");
	await recoverProductionMeasurements(context, tuples, plan);

	const file = join(context.work, "preflight-protection.json");
	writeFileSync(file, JSON.stringify({
		schemaVersion: 2, run: run.id, attempt: run.attempt, planSha256: planDigest,
		approvalRef: plan.approval.required ? `approval-${run.id}-${run.attempt}` : null,
		sourceCommit, tool: context.receipt.preflightTool,
		measurementKeys: plan.preflightMeasurementKeys,
		authorizationRevision: createHash("sha256").update(JSON.stringify([identity.username, [...(identity.groups ?? [])].sort()])).digest("hex"),
	}), { mode: 0o400, flag: "wx" });
	context.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE = file;
}

async function completeProductionMeasurements(context: Context, snapshot: ResultSnapshot, active?: ResultSnapshot) {
	const directory = join(context.work, "preflight-adoptions");
	const store = createPreflightAttemptStore(baselineKubectl(context));
	const bindings = readdirSync(directory).map(name => {
		if (!/^[a-f0-9]{64}\.json$/u.test(name))
			throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "unexpected preflight adoption pointer");
		const binding = JSON.parse(readFileSync(join(directory, name), "utf8")) as { tuple: MeasurementTuple; submissionRef: string };
		if (name !== measurementTupleKey(binding.tuple) + ".json")
			throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the protected measurement does not belong to this adoption");
		return binding;
	});
	try {
		await store.completeMeasurements(bindings, snapshot, active);
	} catch (error) {
		appendFileSync(context.log, `\nPreflight result adoption: ${error instanceof Error ? error.message : "unknown"}\n`);
		throw new DeployError("DEPLOY_PREFLIGHT_ADOPTION_UNCONFIRMED", "the original measurements could not be confirmed in the result archive");
	}
}

function evaluationFailure(error: unknown): never {
	const code = error instanceof Error && /^DEPLOY_EVALUATION_[A-Z_]+$/u.test(error.message)
		? error.message : "DEPLOY_EVALUATION_INPUT_INVALID";
	throw new DeployError(code, "the protected production Eval storage input could not be verified");
}

function readEvaluationInput(context: Context, reference: ProductionEvaluationReference) {
	return readProductionEvaluationInput({
		namespace: reference.namespace, bindingId: reference.bindingId, runtimeSecretName: reference.runtimeSecretName,
		sha256: reference.sha256, enabled: reference.enabled,
	}, (args, maxBuffer) => capture(context, "kubectl", args, { maxBuffer, secret: true }));
}

function prepareEvaluationInput(context: Context, verifiedPlan?: Receipt) {
	const app = join(context.helm, "agent-infra");
	try {
		if (context.inputs.command === "diff") buildExecutorVerifierDependencies(context);
		requireProductionEvaluationEnvironmentValues(app);
	} catch (error) {
		evaluationFailure(error);
	}
	const root = join(app, ".secrets", "prod");
	let files: ReturnType<typeof baselineFiles>;
	try {
		files = baselineFiles(root);
	} catch (error) {
		if (error instanceof Error && error.message === legacyProductionEvaluationMaterial) evaluationFailure(error);
		throw error;
	}
	try {
		const reference = productionEvaluationReference(JSON.parse(Buffer.from(files["secrets.json"]!, "base64").toString("utf8")));
		const input = reference && readEvaluationInput(context, reference);
		if ((reference || verifiedPlan?.evaluationStorageInput !== undefined) && context.phase === "apply" &&
			!isDeepStrictEqual(input?.receipt, verifiedPlan?.evaluationStorageInput))
			throw new Error("DEPLOY_EVALUATION_INPUT_MOVED");
		if (!input) return;
		requireStagedProductionEvaluation(input, context.liveValues);
		context.evaluationInput = input;
		context.receipt.evaluationStorageInput = input.receipt;
		context.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE = fileURLToPath(new URL("./production-evaluation-input.ts", import.meta.url));
	} catch (error) {
		evaluationFailure(error);
	}
}

function confirmEvaluationInput(context: Context) {
	if (!context.evaluationInput) return;
	try {
		const receipt = context.evaluationInput.receipt;
		if (!isDeepStrictEqual(receipt, readEvaluationInput(context, receipt).receipt))
			throw new Error("DEPLOY_EVALUATION_INPUT_MOVED");
	} catch (error) {
		evaluationFailure(error);
	}
}

function redactEvaluationOutput(context: Context, content: string) {
	for (const bytes of context.evaluationInput?.sensitive ?? []) content = content.replaceAll(bytes, "[redacted]");
	return content;
}

function preparation(context: Context) {
	const laneRoot = join(context.helm, "agent-infra");
	const root = join(laneRoot, ".secrets", "prod");
	const source = context.receipt.sourceSha!;
	const kubectl = ["--request-timeout=30s", "-n", secretNamespace];
	const secret = JSON.parse(capture(context, "kubectl", [...kubectl, "get", "secret", resultSecret, "-o", "json"], { secret: true }));
	const version = secret.metadata?.resourceVersion;
	if (typeof version !== "string" || !version) throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "missing result Secret version");
	const encoded = secret.data?.["results.gz"];
	const stored = unpack(encoded);
	// Use the selected release's actual Worker manifest for both cache selection and measurement.
	const manifest = join(context.work, "preflight-worker.yaml");
	if (context.inputs.command === "verify" || context.inputs.resume || context.inputs.publicationPrepare || context.inputs.publicationForward) {
		const lane = context.lane!;
		if (!context.selectedRevision) throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "no deployed revision to verify");
		const deployed = capture(context, "helm", ["get", "manifest", lane.release, "-n", lane.helmHistoryNamespace ?? lane.namespace, "--revision", String(context.selectedRevision)], { secret: true });
		const staged = context.liveValues?.chartSecrets?.items?.["agent-infra-evaluation-storage"]?.data?.["runtime.json"];
		writeFileSync(manifest, typeof staged === "string" && staged ? deployed.replaceAll(staged, "[redacted]") : deployed,
			{ mode: 0o600 });
	} else if (context.evaluationInput) {
		// Use a real POSIX pipe so the private entry can redirect to /dev/stdout.
		const output = capture(context, "/bin/bash", ["-o", "pipefail", "-c", '"$1" prod preflight-manifest /dev/stdout | cat',
			"preflight-manifest", join(laneRoot, "deploy.sh")], { secret: true, input: context.evaluationInput.runtime, step: "preflight-manifest" });
		try {
			// The private registry gate can emit its own status before Helm's YAML.
			const start = output.search(/^---$/mu);
			if (start < 0) throw new Error("DEPLOY_EVALUATION_RENDER_INVALID");
			const rendered = output.slice(start);
			requireProductionEvaluationRender(context.evaluationInput, rendered, context.lane!.helmHistoryNamespace);
			writeFileSync(manifest, redactEvaluationOutput(context, rendered), { mode: 0o600 });
		} catch (error) {
			evaluationFailure(error);
		}
		offlineCheck(context, "render", "image-bindings", "cache-groups");
	} else {
		capture(context, join(laneRoot, "deploy.sh"), ["prod", "preflight-manifest", manifest], { secret: true, step: "preflight-manifest" });
		offlineCheck(context, "render", "image-bindings", "cache-groups");
	}
	// Select the dependency from the chart's actual rendered CREATE validation,
	// including when diff is proposing a dual-compute candidate over a single-compute
	// release. The recovery helper independently verifies the policy and binding.
	const rendered = readFileSync(manifest, "utf8");
	const dualSessionAdmission = rendered.includes(`${context.lane!.namespace}-session-network-compute`) &&
		rendered.includes(') in ["eci","acs"]');
	if (!context.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE && dualSessionAdmission) {
		prepareNetworkPolicyVerifier(context);
		if (!writes(context.inputs.command)) buildExecutorVerifierDependencies(context);
	}
	const status = (forceCurrent = false, forceRetained = false) => parseStatus(capture(context, process.execPath, [
		join(laneRoot, "scripts", "template-preflight.mjs"), "--env", "prod", "--cache-status", "--rendered", manifest,
	], { secret: true, env: {
		...context.env,
		AGENT_INFRA_PREFLIGHT_FORCE_CURRENT: forceCurrent ? "1" : "0",
		AGENT_INFRA_PREFLIGHT_FORCE_RETAINED: forceRetained ? "1" : "0",
	} }));
	const verifying = context.inputs.command === "verify" || Boolean(context.inputs.resume || context.inputs.publicationPrepare || context.inputs.publicationForward);
	const archived = unpack(context.livePreflightArchive);
	const live = context.livePreflight ?? {};
	const matchesLive = (files: Record<string, string>, keys: string[]) =>
		keys.every(key => typeof live[key] === "string" && files[key] === live[key]);
	const matchesActive = (snapshot: ResultSnapshot) => snapshot.source === context.liveSource &&
		(snapshot.capacity === context.liveCapacityHash || (!snapshot.codexOnly && snapshot.capacity === context.legacyCapacityHash)) &&
		matchesLive(snapshot.files, [profileKey, ...snapshotAdoptionKeys(snapshot)]);
	if (context.livePreflightArchive && (archived.length !== 1 || !matchesActive(archived[0]!)))
		throw new DeployError("DEPLOY_PREFLIGHT_ARCHIVE_INVALID", "current Helm revision does not match its archived results");
	const active = archived[0] ?? stored.find(matchesActive);
	if (verifying && context.liveBaselineHash) {
		restoreSecretBaseline(root, source, context.liveBaselineScoped === true, context.liveBaselineHash, baselineKubectl(context), !!active);
		if (active) restore(root, source, context.liveBaselineScoped === true, active);
	}
	let checked = status();
	const isSelected = (item: ResultSnapshot) => item.source === source && item.capacity === checked.capacityInputSha256;
	const candidates = verifying ? (active ? [active] : []) : [
		...[...archived, ...stored].filter(isSelected), ...[...archived, ...stored].filter(item => !isSelected(item)),
	];
	let selected: ResultSnapshot | undefined;
	let matchingCapacity = context.liveSource === source && context.liveCapacityHash === checked.capacityInputSha256;
	for (const candidate of candidates) {
		// Try all exact historical results before using an older snapshot to seed remeasurement.
		if (selected && !isSelected(candidate)) break;
		restore(root, source, checked.releaseScoped, candidate, checked.codexOnly);
		checked = status();
		selected = candidate;
		matchingCapacity = candidate.capacity === checked.capacityInputSha256;
		if (matchingCapacity && checked.current && checked.retained) break;
	}
	let profilesMatch = matchingCapacity && checked.sameInstallation;
	let adoptionsMatch = matchingCapacity;
	if (!selected) {
		// The one-time legacy import requires a byte match to this revision for each reusable part.
		const mounted = readMountedInputs(root, source, checked);
		profilesMatch = matchingCapacity && checked.sameInstallation && matchesLive(mounted, [profileKey]);
		adoptionsMatch = matchingCapacity && matchesLive(mounted, snapshotAdoptionKeys(checked));
	}
	const current = profilesMatch && adoptionsMatch && checked.current;
	// A default-compute switch changes the aggregate key. Only the active,
	// same-installation ECI archive with unchanged resource inputs may seed it.
	const declaration = context.liveValues?.configuration?.worker?.["session-capacity.json"];
	const usesActiveRecoveryProfiles = dualSessionAdmission && carriesAcsSessions(context.liveValues) &&
		!selectsAcsSessions(context.liveValues) && selected !== undefined && selected === active &&
		selected.source === source && checked.sameInstallation && typeof declaration === "string" &&
		checked.capacityInputSha256 === preflightCapacityInputSha256(Buffer.from(declaration, "base64"), { agent: "eci", session: "acs" });
	const remeasureRetained = !profilesMatch && !usesActiveRecoveryProfiles;
	const retained = !remeasureRetained && checked.retained;
	context.receipt.preflight = current && retained ? (selected ? "reuse" : "import") : "required";
	const { measurementTuples: ordinaryTuples = [], ...checkedBinding } = checked;
	let measurementTuples = ordinaryTuples;
	if (context.inputs.command === "deploy" && !verifying && (!current || !retained)) {
		const toolSource = context.env.GITHUB_SHA;
		const toolTree = context.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE;
		if (!toolSource || !sha40.test(toolSource) || !toolTree || !sha40.test(toolTree) ||
			checked.protectedToolProtocolVersion !== productionPreflightProtocolVersion)
			throw new DeployError("DEPLOY_PREFLIGHT_SOURCE_UNSUPPORTED", "the selected deployment inputs do not bind a protected measurement tool");

		// Local cache validity can survive a change in the independent archive or adoption binding.
		const { measurementTuples: projectedTuples, ...projectedBinding } = status(!current, remeasureRetained);
		if (!isDeepStrictEqual(projectedBinding, checkedBinding))
			throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the measurement projection changed the selected preflight binding");
		if (!projectedTuples?.length)
			throw new DeployError("DEPLOY_PREFLIGHT_SOURCE_UNSUPPORTED", "the selected deployment inputs do not bind any protected measurements");
		measurementTuples = projectedTuples;
		context.receipt.preflightTool = { sourceSha: toolSource, treeSha: toolTree, protocolVersion: productionPreflightProtocolVersion };
		const keys = measurementTuples.map(tuple => {
			if (tuple.appSource !== source) throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "a planned measurement is outside the selected published App");
			return measurementTupleKey(tuple);
		}).sort();
		const ordinaryKeys = ordinaryTuples.map(measurementTupleKey);
		const keySet = new Set(keys);
		if (keySet.size !== keys.length || new Set(ordinaryKeys).size !== ordinaryKeys.length)
			throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "duplicate planned measurements");
		if (ordinaryKeys.some(key => !keySet.has(key)) ||
			(current && !remeasureRetained && keys.length !== ordinaryKeys.length))
			throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the measurement projection changed the ordinary selection");
		context.receipt.preflightMeasurementKeys = keys;
	}
	return {
		ready: current && retained,
		manifest,
		measurementTuples,
		snapshot: () => exportSnapshot(root, source, checked),
		releaseScoped: checked.releaseScoped,
		finish(admitMeasurement: () => void) {
			if (!current || !retained) {
				if (!context.env.AGENT_INFRA_RELAY_KEY_FILE)
					throw new DeployError("DEPLOY_PREFLIGHT_RELAY_MISSING", "preflight needs its protected Relay key");
				// The measured App's pure helpers and the executor's runner use separate lockfile closures.
				const env = { ...context.env, pnpm_config_registry: "https://registry.npmmirror.com" };
				const cwd = context.env.GITHUB_WORKSPACE!;
				capture(context, "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", "agent-infra",
					"--filter", "@agent-infra/platform-worker...", "--filter", "@agent-infra/model-catalog..."], { env, cwd });
				capture(context, "pnpm", ["--filter", "@agent-infra/agent-runtime...", "--filter", "@agent-infra/model-catalog...", "run", "build"], { env, cwd });
				const measure = (name: string, command: string) => {
					admitMeasurement();
					// Current preflight also uses this flag when replacing same-key capacity evidence.
					const env = { ...context.env, AGENT_INFRA_PREFLIGHT_FORCE_RETAINED: remeasureRetained ? "1" : "0" };
					required({ ...context, env }, name, [command]);
				};
				if (!current) measure("template preflight", "preflight");
				if (remeasureRetained || !status().retained) measure("retained capacity preflight", "preflight-retained");
				checked = status();
				if (!checked.sameInstallation || !checked.current || !checked.retained)
					throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "template validation or capacity evidence is incomplete");
				context.receipt.preflight = "measured";
			}
		},
		async publish(checkDiff: (snapshot: ResultSnapshot) => void, admitResultWrite: () => void): Promise<boolean> {
			const snapshot = exportSnapshot(root, source, checked);
			const archiveFile = join(context.work, "revision-preflight-results");
			writeFileSync(archiveFile, pack(snapshot, []), { mode: 0o600 });
			context.env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE = archiveFile;
			checkDiff(snapshot);
			if (context.receipt.preflight === "measured") {
				const confirmed = status();
				if (!confirmed.sameInstallation || !confirmed.current || !confirmed.retained ||
					!isDeepStrictEqual(exportSnapshot(root, source, confirmed), snapshot))
					throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "template validation or capacity evidence changed before storing it");
			}
			admitResultWrite();
			if (context.receipt.preflight === "measured") await completeProductionMeasurements(context, snapshot, archived.length ? undefined : active);
			const current = JSON.parse(capture(context, "kubectl", [...kubectl, "get", "secret", resultSecret, "-o", "json"], { secret: true }));
			if (current.metadata?.uid !== secret.metadata?.uid || typeof current.metadata?.resourceVersion !== "string" ||
				(context.receipt.preflight !== "measured" && current.metadata.resourceVersion !== version))
				throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "the original result Secret changed before adoption");
			const currentEncoded = current.data?.["results.gz"];
			const payload = pack(snapshot, unpack(currentEncoded), archived.length ? undefined : active, preflightResultByteLimit(current.data ?? {}));
			if (payload !== currentEncoded) {
				const patch = join(context.work,"preflight-results.patch");
				writeFileSync(patch, JSON.stringify({metadata:{resourceVersion:current.metadata.resourceVersion},data:{"results.gz":payload}}),{mode:0o600});
				try {
					capture(context,"kubectl",[...kubectl,"patch","secret",resultSecret,"--type=merge","--patch-file",patch,"-o","name"], { secret: true });
				} finally { rmSync(patch,{force:true}); }
				return true;
			}
			return context.receipt.preflight === "measured";
		},
	};
}

function gate(context: Context, pending = false): string[] {
	const file = join(context.work, "gate.json");
	required(context, "gate", ["gate", ...(pending ? ["--preflight-pending"] : []), "--output", file]);
	const result = JSON.parse(readFileSync(file, "utf8"));
	const { reasons, summary } = gateSummary(result);
	// The private gate reads Helm again after rendering. A fresh install reports null.
	if (context.phase === "apply" && result.currentRevision !== (context.selectedRevision === 0 ? null : context.selectedRevision))
		throw new DeployError("DEPLOY_RELEASE_MOVED", "Helm revision changed during the approval check; start a new run");
	context.receipt.gate = summary;
	return failClosedReasons(reasons, summary);
}

function deployedReleaseRevision(context: Context): number {
	const latest = readHistory(context, 1)?.at(-1);
	const lane = context.lane;
	if (!lane || latest?.status !== "deployed" || !latest.revision ||
		(context.inputs.command === "accept" && latest.revision !== context.selectedRevision))
		throw new DeployError("DEPLOY_ACCEPT_RELEASE_CHANGED", "accept requires the selected deployed Helm revision");
	const live = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(latest.revision), "-o", "json"]));
	const selected = JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8"));
	// Legacy standalone acceptance already checked all live images against the migration receipt at this revision.
	const legacy = !live.deploymentRelease && !selected.version && context.inputs.command === "accept";
	if (!legacy && !isDeepStrictEqual(live.deploymentRelease, selected))
		throw new DeployError("DEPLOY_ACCEPT_RELEASE_CHANGED", "the deployed release does not match the selected publication");
	return latest.revision;
}

async function accept(context: Context): Promise<void> {
	context.receipt.accept = {passed:false, templates:{}, passedTemplateCount:0};
	const file = context.env.AGENT_INFRA_TASK_ACCEPTANCE_FILE;
	if (!file)
		throw new DeployError("DEPLOY_ACCEPT_INPUT_REQUIRED", "acceptance.json needs authorized Task API fixtures");
	const revision = deployedReleaseRevision(context);
	const run = context.receipt.run;
	if (!run || !context.receipt.sourceSha)
		throw new DeployError("DEPLOY_ACCEPT_INPUT_REQUIRED", "accept needs a workflow run, attempt and selected App source");
	const expected = {version: context.receipt.version ?? null, sourceSha: context.receipt.sourceSha, revision,
		run: run.id, attempt: run.attempt};
	context.env.AGENT_INFRA_ACCEPTANCE_REVISION = String(revision);
	const { exitCode, output } = await acceptanceStep(context);
	const receiptFile = output.match(/^receipt: (\/.+)$/mu)?.[1];
	const outcome = acceptOutcome(receiptFile && existsSync(receiptFile) ? JSON.parse(readFileSync(receiptFile, "utf8")) : null, expected);
	context.receipt.accept = {...outcome, passed:false};
	if (exitCode !== 0 || !outcome.passed) throw new DeployError("DEPLOY_ACCEPT_FAILED", "business acceptance failed");
	if (deployedReleaseRevision(context) !== revision)
		throw new DeployError("DEPLOY_ACCEPT_RELEASE_CHANGED", "the deployed Helm revision changed during acceptance");
	context.receipt.accept.passed = true;
}

function readImageCaches(context: Context): void {
	try {
		const namespace = context.lane?.namespace ?? "";
		context.receipt.imageCaches = imageCacheSummary(JSON.parse(capture(context, "kubectl", [
			"--request-timeout=30s", "get", "imagecaches.eci.alibabacloud.com", "-l", `agent-infra.agora.io/cache-owner=${namespace}`, "-o", "json",
		])));
	} catch {
		context.receipt.imageCaches = { unreadable: true };
	}
}

function publicationRollback(context: Context): string[] {
	// The first adoption still uses the direct OIDC identity and the legacy exec
	// path. Only the dedicated ServiceAccount needs the channel classification.
	if (context.env.AGENT_INFRA_PRODUCTION_IDENTITY !== "service-account") return [];
	const lane = context.lane!;
	const entry = fileURLToPath(new URL("./template-publication-run.ts", import.meta.url));
	const namespace = lane.helmHistoryNamespace ?? lane.namespace;
	const kubeconfig = context.env.KUBECONFIG!;
	const result = capture(context, process.execPath, [
		entry, "rollback-target", kubeconfig, namespace, String(context.inputs.revision),
	], { secret: true }).trim();
	if (result === "legacy") return ["publication-channel-recovery"];
	if (result !== "declared") throw new DeployError("DEPLOY_PUBLICATION_CHANNEL_UNAVAILABLE", "cannot classify the rollback target");
	return [];
}

function invalidHistoryReceipt() {
	return new DeployError("DEPLOY_HISTORY_RECEIPT_INVALID", "historical receipt reference, material, or deployment inputs could not be verified");
}

async function historyReceiptVerifier(context: Context, pendingPath: string) {
	try {
		const pending = readFileSync(pendingPath, "utf8");
		const planned = context.phase === "apply" ? context.env.PLANNED_HISTORY_RECEIPT ?? "" : undefined;
		// Keep deployments without the dedicated API projection on their existing path.
		if (!pending.includes("connection-historical-receipt-") && !planned) return;
		const { prepareProductionHistoricalReceiptDeployment } = await import("./production-historical-receipt-deploy.ts");
		const verify = (rendered: string, expected?: string) => {
			try {
				return prepareProductionHistoricalReceiptDeployment(
					rendered,
					context.lane!.namespace,
					expected,
					(args, input, maxBuffer) => capture(
						context, "kubectl", ["--request-timeout=30s", ...args],
						{ input, maxBuffer, secret: true },
					),
				);
			} catch {
				throw invalidHistoryReceipt();
			}
		};
		const history = verify(pending, planned);
		if (!history) return;
		return {
			binding: history.binding,
			verify(rendered: string) {
				const current = verify(rendered, history.binding);
				if (!current) throw invalidHistoryReceipt();
				return current;
			},
		};
	} catch {
		throw invalidHistoryReceipt();
	}
}

/** Observe the one common deploy/diff Helm template invocation using the existing values and identity. */
function captureProductionDiff(context: Context) {
	const directory = mkdtempSync(join(context.work, "formal-render-"));
	try {
		const helm = capture(context, "/bin/sh", ["-c", "command -v helm"], { secret: true }).trim();
		const chart = context.env.AGENT_INFRA_CHART_DIR;
		const lane = context.lane!;
		if (!isAbsolute(helm) || !chart) throw invalidHistoryReceipt();
		const launcher = join(directory, "capture.cjs");
		const manifest = join(directory, "manifest");
		writeFileSync(launcher, `
const { spawnSync } = require("node:child_process");
const { closeSync, existsSync, openSync, readFileSync, writeFileSync } = require("node:fs");
const { AGENT_INFRA_FORMAL_HELM: helm, AGENT_INFRA_FORMAL_MANIFEST: manifest } = process.env;
if (existsSync(manifest)) {
	writeFileSync(manifest + ".duplicate", "", { mode: 0o600 });
	process.exit(1);
}
const fd = openSync(manifest, "wx", 0o600);
try {
	const evaluation = process.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE;
	const result = evaluation ? spawnSync(helm, process.argv.slice(2), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) :
		spawnSync(helm, process.argv.slice(2), { stdio: [0, fd, 2] });
	process.exitCode = result.error ? 1 : result.status ?? 1;
	if (result.signal) writeFileSync(manifest + ".signal", result.signal.slice(3) + "\\n", { mode: 0o600 });
	if (result.status === 0) {
		if (evaluation) {
			const { redactProductionEvaluationManifest } = require(evaluation);
			writeFileSync(fd, redactProductionEvaluationManifest(result.stdout, process.env.AGENT_INFRA_FORMAL_NAMESPACE));
			process.stdout.write(result.stdout);
		} else process.stdout.write(readFileSync(manifest));
	}
} finally {
	closeSync(fd);
}
`, { mode: 0o600 });
		writeFileSync(join(directory, "helm"), `#!/bin/sh
if [ "$1" = template ] && [ "$2" = "$AGENT_INFRA_FORMAL_RELEASE" ] && [ "$3" = "$AGENT_INFRA_CHART_DIR" ] &&
   [ "$4" = -n ] && [ "$5" = "$AGENT_INFRA_FORMAL_NAMESPACE" ]; then
	"$AGENT_INFRA_FORMAL_NODE" "$AGENT_INFRA_FORMAL_LAUNCHER" "$@"
	status=$?
	if [ -f "$AGENT_INFRA_FORMAL_MANIFEST.signal" ]; then
		IFS= read -r signal < "$AGENT_INFRA_FORMAL_MANIFEST.signal"
		kill -s "$signal" "$$"
	fi
	exit "$status"
fi
exec "$AGENT_INFRA_FORMAL_HELM" "$@"
`, { mode: 0o700 });
		const env = {
			...context.env,
			PATH: `${directory}:${context.env.PATH ?? ""}`,
			AGENT_INFRA_FORMAL_HELM: helm,
			AGENT_INFRA_FORMAL_NODE: process.execPath,
			AGENT_INFRA_FORMAL_LAUNCHER: launcher,
			AGENT_INFRA_FORMAL_MANIFEST: manifest,
			AGENT_INFRA_FORMAL_RELEASE: lane.release,
			AGENT_INFRA_FORMAL_NAMESPACE: lane.helmHistoryNamespace,
		};
		const output = required({ ...context, env }, "diff", ["diff"]);
		if (!existsSync(manifest) || existsSync(`${manifest}.duplicate`)) throw invalidHistoryReceipt();
		return { output, rendered: readFileSync(manifest, "utf8") };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function originalProductionPublication(context: Context, reference: NonNullable<Inputs["resume"]>) {
	const lane = context.lane!;
	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const original = originalPublicationRun(reference, reader);
	const identity = context.env.AGENT_INFRA_PRODUCTION_IDENTITY;
	if (original.identity !== identity) throw new DeployError("DEPLOY_IDENTITY_CHANGED", "current identity differs from the original approved deployment");
	const planner = fileURLToPath(new URL("./template-publication-deploy.ts", import.meta.url));
	if (capture(context, "git", ["hash-object", "--no-filters", planner]).trim() !== original.planner)
		throw new DeployError("DEPLOY_RECOVERY_SOURCE_CHANGED", "the original publication plan uses a different planner");
	// The existing verification command uses the current trusted private script and the deployed revision's inputs.
	const privateScript = (sha: string) => capture(context, "git", ["-C", context.helm, "ls-tree", sha, "--", "agent-infra/deploy.sh"]);
	const originalScript = privateScript(original.plan.helmCommit);
	if (!originalScript || originalScript !== privateScript("HEAD"))
		throw new DeployError("DEPLOY_RECOVERY_SOURCE_CHANGED", "the original private deploy entry differs from the current trusted entry");

	const originalLogName = `deploy-log-${reference.run}-${reference.attempt}-apply`;
	const originalLogNamespace = original.apply.logNamespace;
	if (original.apply.log !== originalLogName || !originalLogNamespace ||
		![secretNamespace, logNamespace].includes(originalLogNamespace))
		throw new DeployError("DEPLOY_RECOVERY_EVIDENCE_MISSING", "original protected Apply log reference is invalid");
	const log = JSON.parse(capture(context, "kubectl", ["--request-timeout=30s", "-n", originalLogNamespace,
		"get", "secret", originalLogName, "-o", "json"], { secret: true }));
	const protectedLog = gunzipSync(Buffer.from(log.data?.["output.log.gz"] ?? "", "base64"), { maxOutputLength: 64 * 1024 * 1024 }).toString();
	const upgrade = protectedLog.lastIndexOf('$ deploy.sh prod deploy\n');
	const smoke = /TEST SUITE:[ \t]+agent-infra-smoke\r?\nLast Started:[^\n]+\nLast Completed:[^\n]+\nPhase:[ \t]+Succeeded\r?\nPRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE\r?\n/u;
	if (upgrade < 0 || !smoke.test(protectedLog.slice(upgrade)))
		throw new DeployError("DEPLOY_RECOVERY_EVIDENCE_MISSING", "original Apply log does not show failure after successful Helm smoke");

	const readRelease = (revision: number) => JSON.parse(capture(context, "helm", ["status", lane.release, "-n", lane.helmHistoryNamespace,
		"--revision", String(revision), "-o", "json"], { secret: true }));
	const latest = readHistory(context, 2);
	if (!latest || latest.at(-1)?.revision !== original.apply.revisionAfter ||
		latest.at(-2)?.revision !== original.plan.revisionBefore || context.selectedRevision !== original.apply.revisionAfter)
		throw new DeployError("DEPLOY_RELEASE_MOVED", "the original deployment is no longer the latest production revision");
	const adopted = readRelease(original.apply.revisionAfter);
	const restored = restorePublicationPlan(original, readRelease(original.plan.revisionBefore), adopted);
	const { secretBaselineSha256: _baseline, secretBaselineReleaseScoped: _scope, environmentCommit: _environment, ...deployed } =
		validateDeploymentRelease(JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")));
	if (!isDeepStrictEqual(deployed, tagRelease(context, original.plan.version)))
		throw new DeployError("DEPLOY_RECOVERY_SOURCE_CHANGED", "deployed image receipts differ from the original published attempt");
	requireOriginalImages([original.plan, original.apply],
		Object.values(deployed.manifests).flatMap(manifest => Object.values(manifest.images)));
	return { original, restored, protectedLog, reader, adopted };
}

async function recoverPublication(context: Context) {
	const lane = context.lane!;
	const reference = context.inputs.resume!;
	const { original, restored, protectedLog } = originalProductionPublication(context, reference);
	context.receipt.revisionBefore = restored.helm.to;
	const recovery: NonNullable<Receipt["recovery"]> = {
		original: { ...reference, executor: original.executor, helmCommit: original.plan.helmCommit, artifacts: original.artifacts },
		helm: restored.helm,
		measurement: restored.measurement,
		publications: [],
		verify: "not-run",
	};
	context.receipt.recovery = recovery;
	const binding = createHash("sha256").update(JSON.stringify({
		...recovery, items: restored.items, manifest: restored.manifestSha256,
		protectedLog: createHash("sha256").update(protectedLog).digest("hex"),
	})).digest("hex");
	context.receipt.approval = { required: original.plan.approval.required, reasons: original.plan.approval.reasons };
	if (!preparation(context).ready)
		throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "original deployment lacks the archived verified measurements");
	const { productionPublicationResume } = await import("./template-publication-run.ts");
	const apply = context.phase === "apply";
	if (apply) {
		if (context.env.PLANNED_PUBLICATION_RESUME !== binding ||
			context.env.PLANNED_REASONS !== original.plan.approval.reasons.join(","))
			throw new DeployError("DEPLOY_RELEASE_MOVED", "original deployment proof changed after the recovery plan");
		const approved = context.env.APPROVAL_RESULT === "success";
		context.receipt.approval.approved = approved;
		if (original.plan.approval.required && !approved)
			throw new DeployError("DEPLOY_APPROVAL_REQUIRED", "the original deployment's approval reasons require production approval");
	}
	// The existing remote verifier checks the running Worker's actual configuration and measured profiles.
	try {
		const access = capture(context, "kubectl", ["--request-timeout=30s", "auth", "can-i", "create", "pods", "--subresource=exec", "-n", lane.namespace]);
		if (access.trim() !== "yes") throw new Error();
	} catch {
		throw new DeployError("DEPLOY_RECOVERY_VERIFY_UNAVAILABLE", "the current production identity cannot run the existing remote verifier");
	}
	required(context, "recovery deployment readback", ["verify"]);
	if (apply) confirmDeploymentMain(context);
	await productionPublicationResume(context.env.KUBECONFIG!, lane.helmHistoryNamespace,
		restored.helm.to, restored.manifestSha256, restored.items, status => {
			const old = recovery.publications.findIndex(item => item.publicationId === status.publicationId);
			if (old < 0) recovery.publications.push(status);
			else recovery.publications[old] = status;
		}, apply);
	if (apply) {
		context.receipt.recovery.verify = "failed";
		required(context, "verify", ["verify"]);
		context.receipt.revisionAfter = deployedReleaseRevision(context);
		if (context.receipt.revisionAfter !== restored.helm.to)
			throw new DeployError("DEPLOY_RELEASE_MOVED", "production revision moved during final verification");
		context.receipt.recovery.verify = "passed";
	} else {
		output(context, "helm_commit", context.receipt.helmCommit ?? "");
		output(context, "apply", "true");
		output(context, "approval_required", String(original.plan.approval.required));
		output(context, "approval_reasons", original.plan.approval.reasons.join(","));
		output(context, "publication_resume", binding);
	}
}

function administratorAssertion(condition: unknown, detail: string): asserts condition {
	if (!condition) throw new DeployError("DEPLOY_ADMIN_PREPARATION_REFUSED", detail);
}

function failedProductionResume(
	reader: ReturnType<typeof previewArtifactReader>, reference: NonNullable<Inputs["resume"]>,
	original: ReturnType<typeof originalProductionPublication>["original"],
) {
	const path = `actions/runs/${reference.run}/attempts/${reference.attempt}`;
	const run = reader.json(path);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	const repo = run.repository;
	administratorAssertion(run.id === reference.run && run.run_attempt === reference.attempt &&
		run.workflow_id === workflow.id && run.path === ".github/workflows/deploy-production.yml" &&
		run.event === "workflow_dispatch" && run.head_branch === "main" && sha40.test(run.head_sha) &&
		run.status === "completed" && run.conclusion === "failure" &&
		repo?.full_name === "AgoraIO-Extensions/agent-infra" && run.head_repository?.full_name === repo.full_name &&
		Number.isSafeInteger(repo.id) && run.head_repository?.id === repo.id &&
		["ahead", "identical"].includes(reader.json(`compare/${run.head_sha}...main`).status), "failed resume run is unproven");
	const artifact = reader.readVerified(reference.run, `deploy-plan-receipt-${reference.attempt}`, "deploy-receipt.json");
	administratorAssertion(artifact?.run?.id === reference.run && artifact.run.head_sha === run.head_sha &&
		artifact.run.head_branch === "main" && artifact.run.repository_id === repo.id &&
		artifact.run.head_repository_id === repo.id, "failed resume Plan artifact is unproven");
	const plan = JSON.parse(artifact.text) as Receipt;
	const recovery = plan.recovery;
	administratorAssertion(plan.kind === "agent-infra-production-deploy" && plan.schemaVersion === 1 &&
		plan.phase === "plan" && plan.command === "deploy" && plan.passed === false &&
		plan.run?.id === String(reference.run) && plan.run.attempt === String(reference.attempt) &&
		plan.sourceSha === original.plan.sourceSha && recovery?.original.executor === original.executor &&
		isDeepStrictEqual(recovery.original.artifacts, original.artifacts) &&
		recovery.helm.to === original.apply.revisionAfter &&
		recovery.publications.length === 0 && recovery.verify === "not-run", "failed resume does not belong to the original release");
	const jobs = reader.json(`${path}/jobs?per_page=100`);
	administratorAssertion(Array.isArray(jobs.jobs) && jobs.total_count === jobs.jobs.length &&
		["Plan", "Apply", "Approve"].every(name => jobs.jobs.filter((job: any) => job.name === name).length === 1) &&
		jobs.jobs.some((job: any) => job.name === "Plan" && job.conclusion === "failure") &&
		jobs.jobs.filter((job: any) => job.name === "Apply" || job.name === "Approve").every((job: any) => job.conclusion === "skipped"),
		"failed resume may have advanced past Plan");
	return { ...reference, artifact: { id: artifact.id, digest: artifact.digest } };
}

function administratorMigrations(context: Context, kubectl: (args: string[], input?: string) => string) {
	const namespace = context.lane!.namespace;
	const get = (kind: string, name: string) => JSON.parse(kubectl(["-n", namespace, "get", kind, name, "-o", "json"]));
	const statefulSet = get("statefulset", "agent-infra-postgres");
	const pod = get("pod", "agent-infra-postgres-0");
	administratorAssertion(statefulSet.metadata?.uid && pod.metadata?.ownerReferences?.some((owner: any) =>
		owner.controller === true && owner.kind === "StatefulSet" && owner.uid === statefulSet.metadata.uid) &&
		pod.status?.conditions?.some((condition: any) => condition.type === "Ready" && condition.status === "True"),
		"migration history source is not ready");
	return Object.fromEntries([
		["platform", "agent_infra_platform", "platform_migrations.history"],
		["enterprise-directory", "agent_infra_directory", "enterprise_directory_migrations.history"],
	].map(([component, database, table]) => {
		const directory = join(context.source, "migrations", component!);
		const journal = JSON.parse(readFileSync(join(directory, "meta", "_journal.json"), "utf8"));
		administratorAssertion(Array.isArray(journal.entries) && journal.entries.length > 0 &&
			journal.entries.every((entry: { tag: string; when: number }) =>
				typeof entry.tag === "string" && /^[a-zA-Z0-9_]+$/u.test(entry.tag) && Number.isSafeInteger(entry.when)),
			"the selected App has no trusted migration journal");
		const expected = new Map<number, string>(journal.entries.map(({ when, tag }: { when: number; tag: string }) =>
			[when, createHash("sha256").update(readFileSync(join(directory, `${tag}.sql`))).digest("hex")]));
		const history: [number, string][] = JSON.parse(kubectl(["-n", namespace, "exec", "agent-infra-postgres-0", "-c", "postgres",
			"--", "psql", "-U", "agent_infra_admin", "-d", database!, "-XqAt", "-v", "ON_ERROR_STOP=1",
			"-c", "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = '6s'; " +
			`SELECT json_agg(json_build_array(created_at, hash) ORDER BY id) FROM ${table}; COMMIT;`]));
		const applied = new Map(history);
		administratorAssertion(Array.isArray(history) && history.length > 0 && applied.size === history.length &&
			expected.size === journal.entries.length && [...expected].every(([when, hash]) => applied.get(when) === hash) &&
			history.every(row => row.length === 2 && Number.isSafeInteger(row[0]) && /^[a-f0-9]{64}$/u.test(row[1])) &&
			Math.max(...applied.keys()) === Math.max(...expected.keys()), "pending, advanced or unreadable migration state");
		return [component, createHash("sha256").update(JSON.stringify(history)).digest("hex")];
	}));
}

function readProtectedPublicationPlanArtifact(context: Context, reader: ReturnType<typeof previewArtifactReader>, planSha256: string,
	stage: "administratorPreparation" | "forwardPublication") {
	const run = context.receipt.run;
	const executor = dispatchSha(context.env);
	const repositoryId = Number(context.env.GITHUB_REPOSITORY_ID);
	const id = Number(context.env.PLANNED_ARTIFACT_ID);
	const digest = `sha256:${context.env.PLANNED_ARTIFACT_DIGEST?.replace(/^sha256:/u, "")}`;
	administratorAssertion(run && executor && sha40.test(executor) && Number.isSafeInteger(repositoryId) && repositoryId > 0 &&
		Number.isSafeInteger(id) && id > 0 && /^sha256:[a-f0-9]{64}$/u.test(digest), "the approved Plan ZIP outputs are unavailable");
	const artifact = reader.readVerified(Number(run.id), `deploy-plan-receipt-${run.attempt}`, "deploy-receipt.json");
	administratorAssertion(artifact?.id === id && artifact.digest === digest && artifact.run?.id === Number(run.id) &&
		artifact.run.head_sha === executor && artifact.run.head_branch === "main" && artifact.run.repository_id === repositoryId &&
		artifact.run.head_repository_id === repositoryId, "the current native Plan ZIP does not match the approved upload");
	const planned = JSON.parse(artifact.text) as Receipt;
	administratorAssertion(planned.kind === "agent-infra-production-deploy" && planned.schemaVersion === 1 &&
		planned.phase === "plan" && planned.command === "deploy" && planned.passed === true && isDeepStrictEqual(planned.run, run) &&
		planned.helmCommit === context.receipt.helmCommit && planned.sourceSha === context.receipt.sourceSha &&
		planned.approval?.required === true && planned.approval.reasons.join(",") === context.env.PLANNED_REASONS &&
		planned[stage]?.planSha256 === planSha256, "the Plan ZIP does not contain the approved publication plan");
	return { id, digest, executor, run: run.id, attempt: run.attempt };
}

function administratorBucket(hook: Record<string, any> | undefined, kubectl: (args: string[], input?: string) => string) {
	if (!hook) return null;
	const query = (...args: string[]) => JSON.parse(kubectl(["-n", productionNamespace, "get", ...args, "-o", "json"]));
	const deployment = query("deployment", "agent-infra-minio");
	const service = query("service", "agent-infra-minio");
	const pods = query("pods", "-l", "app.kubernetes.io/component=skill-object-storage").items;
	const [pod] = pods;
	const owner = pod?.metadata?.ownerReferences?.find((reference: any) => reference.kind === "ReplicaSet" && reference.controller === true);
	administratorAssertion(pods.length === 1 && !pod.metadata.deletionTimestamp && owner && /^agent-infra-minio-[a-z0-9-]+$/u.test(owner.name) &&
		/^agent-infra-minio-[a-z0-9-]+$/u.test(pod.metadata.name) && pod.status.conditions?.some((condition: any) =>
			condition.type === "Ready" && condition.status === "True"), "the original MinIO instance is not ready");
	const replicaSet = query("replicaset", owner.name);
	const reader = pod.spec.containers.find((container: any) => container.name === "minio");
	const hookContainer = hook.spec?.template?.spec?.containers?.[0];
	const variables = (container: any) => container?.env?.filter((entry: any) => ["MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"].includes(entry.name));
	const bucket = hookContainer?.env?.find((entry: any) => entry.name === "MINIO_BUCKET")?.value;
	administratorAssertion(service.metadata?.uid && service.spec?.selector?.["app.kubernetes.io/component"] === "skill-object-storage" &&
		Object.entries(service.spec.selector).every(([key, value]) => pod.metadata.labels?.[key] === value) &&
		replicaSet.metadata.uid === owner.uid && replicaSet.metadata.ownerReferences?.some((owner: any) =>
			owner.kind === "Deployment" && owner.controller === true && owner.uid === deployment.metadata?.uid) &&
		reader?.image === hookContainer?.image && /@sha256:[a-f0-9]{64}$/u.test(reader.image) &&
		variables(reader)?.length === 2 && isDeepStrictEqual(variables(reader), variables(hookContainer)) &&
		typeof bucket === "string" && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(bucket), "the adopted bucket hook scope cannot be verified");
	const script = `
import { readFileSync } from "node:fs";
import { S3Client, HeadBucketCommand, GetBucketVersioningCommand } from "@aws-sdk/client-s3";
const Bucket = readFileSync(0, "utf8");
const { MINIO_ROOT_USER, MINIO_ROOT_PASSWORD } = process.env;
if (!MINIO_ROOT_USER || !MINIO_ROOT_PASSWORD) throw new Error("BUCKET_READBACK_UNAVAILABLE");
const client = new S3Client({endpoint:"http://127.0.0.1:9000",region:"us-east-1",forcePathStyle:true,maxAttempts:1,
	credentials:{accessKeyId:MINIO_ROOT_USER,secretAccessKey:MINIO_ROOT_PASSWORD}});
try {
	const head = await client.send(new HeadBucketCommand({Bucket}), {abortSignal: AbortSignal.timeout(10000)});
	const version = await client.send(new GetBucketVersioningCommand({Bucket}), {abortSignal: AbortSignal.timeout(10000)});
	if (head.$metadata.httpStatusCode !== 200 || version.$metadata.httpStatusCode !== 200 || version.Status !== "Enabled")
		throw new Error("BUCKET_READBACK_UNAVAILABLE");
	process.stdout.write("versioning-enabled");
} finally { client.destroy(); }
`;
	administratorAssertion(kubectl(["-n", productionNamespace, "exec", "-i", pod.metadata.name, "-c", "minio", "--",
		"node", "--input-type=module", "-e", script], bucket) === "versioning-enabled", "the original bucket is missing or its versioning is not enabled");
	return { hookSha256: createHash("sha256").update(JSON.stringify(hook)).digest("hex"),
		serviceUid: service.metadata.uid, podUid: pod.metadata.uid, versioning: "enabled" };
}

async function preparePublicationAdministrator(context: Context) {
	const { administratorDeclarationPath, administratorDeclaration, administratorRun, administratorCandidate,
		releaseResources, requireAdministratorDiff, requireAdministratorLiveDiff, checkAdministratorNativeOwnership, readAdministratorInventory,
		administratorUpgradeHooks, requireAdminConfigMapCreation, requireInstalledAdministratorResources,
		requireAdministratorReadback } = await import("./production-publication-admin-prepare.ts");
	const { matchesDeploymentTemplate } = await import("./publication-channel.ts");
	const lane = context.lane!;
	administratorAssertion(context.env.AGENT_INFRA_PRODUCTION_IDENTITY === "direct-oidc" &&
		lane.helmHistoryNamespace === lane.namespace, "the selected production identity lacks the existing administrator readback path");
	const kubectl = (args: string[], input?: string) => capture(context, "kubectl", ["--request-timeout=2m", ...args], { input, secret: true });
	const helm = (args: string[], input?: string, env = context.env) =>
		capture(context, "helm", [...args, "-n", lane.namespace], { input, env, secret: true });
	administratorAssertion(kubectl(["-n", lane.namespace, "auth", "can-i", "create", "pods", "--subresource=exec"]).trim() === "yes",
		"the current identity cannot use the existing production readback");
	const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
	const raw = capture(context, "git", ["-C", context.helm, "show", `HEAD:${administratorDeclarationPath}`], { secret: true });
	const proposal = administratorDeclaration(raw);
	const originalReference = administratorRun(proposal.originalRunAttempt);
	const { original, restored, protectedLog, reader, adopted } = originalProductionPublication(context, originalReference);
	const failedResume = failedProductionResume(reader, administratorRun(proposal.failedResumeRunAttempt), original);
	const revision = proposal.expectedDeployedRevision;
	administratorAssertion(restored.helm.to === revision && context.receipt.sourceSha === proposal.appSourceSha &&
		context.liveEnvironmentCommit === proposal.adoptedEnvironmentSha && original.plan.helmCommit === proposal.adoptedEnvironmentSha &&
		restored.items.find(item => item.templateId === "codex")?.imageDigest === proposal.sdkDigest,
		"the declared App, adopted environment or image differs from the original deployment");
	administratorAssertion(preparation(context).ready, "the previously adopted validation and capacity evidence is unavailable");
	required(context, "adopted deployment readback", ["verify"]);

	const baseline = helm(["get", "manifest", lane.release, "--revision", String(revision)]);
	administratorAssertion(sha(baseline) === restored.manifestSha256, "the original Helm manifest changed");
	const deployedValues = JSON.parse(helm(["get", "values", lane.release, "--revision", String(revision), "-o", "json"]));
	const candidateValues = administratorCandidate(deployedValues, proposal);
	const kubeVersion = JSON.parse(kubectl(["version", "-o", "json"])).serverVersion?.gitVersion;
	administratorAssertion(typeof kubeVersion === "string" && /^v\d+\.\d+\.\d+[-.a-zA-Z0-9]*$/u.test(kubeVersion),
		"the live Kubernetes version is unavailable");
	const chart = context.env.AGENT_INFRA_CHART_DIR!;
	const render = (values: object, includeHooks = false) => helm(["template", lane.release, chart, "--is-upgrade", ...(includeHooks ? [] : ["--no-hooks"]),
		"--kube-version", kubeVersion, "-f", "-"], JSON.stringify(values));
	administratorAssertion(isDeepStrictEqual(releaseResources(baseline), releaseResources(render(deployedValues))),
		"the trusted current chart cannot reproduce the adopted baseline");
	const candidateManifest = render(candidateValues);
	const hook = administratorUpgradeHooks(render(candidateValues, true), adopted.hooks);
	administratorAssertion(Boolean(hook) === Boolean(deployedValues.skillHub?.objectStorage?.enabled) && !deployedValues.evaluationStorage?.enabled,
		"the selected release has unproven object storage hooks");
	const bucket = administratorBucket(hook, kubectl);
	const candidate = requireAdministratorDiff(baseline, candidateManifest, proposal);
	administratorAssertion(capture(context, "helm", ["version", "--short"], { secret: true }).trim() === "v3.18.5+gb78692c" &&
		capture(context, "helm", ["diff", "version"], { secret: true }).trim() === "3.15.15", "the required Helm clients are not installed");
	const inventory = (manifest: string) => readAdministratorInventory(manifest, kubectl);
	const liveProof = checkAdministratorNativeOwnership(baseline, context.work, kubectl);
	const liveDiff = (values: object) => helm(["diff", "upgrade", lane.release, chart,
		"--reset-values", "--no-hooks", "--dry-run=server", "--three-way-merge", "--three-way-merge-mode=server",
		"--output", "structured", "--show-secrets", "--no-color", "-f", "-"], JSON.stringify(values));
	requireAdministratorLiveDiff(liveDiff(deployedValues), [], proposal, candidate.previousName);
	requireAdministratorLiveDiff(liveDiff(candidateValues), candidate.writes, proposal, candidate.previousName);
	const lookupAdminConfig = (name: string) => kubectl(["-n", lane.namespace, "get", "configmap", name, "--ignore-not-found", "-o", "name"]).trim();
	administratorAssertion(!lookupAdminConfig(candidate.nextName) && lookupAdminConfig(candidate.previousName), "the approved administrator ConfigMap pair does not match live resources");
	requireAdminConfigMapCreation(candidateManifest, candidate.nextName, object => JSON.parse(kubectl(
		["-n", lane.namespace, "create", "--dry-run=server", "--field-manager=helm", "-f", "-", "-o", "json"], JSON.stringify(object))));
	for (const write of candidate.rollbackWrites) {
		const resource = { ConfigMap: "configmaps", Deployment: "deployments.apps", Ingress: "ingresses.networking.k8s.io" }[write.kind];
		administratorAssertion(resource && kubectl(["-n", lane.namespace, "auth", "can-i", write.verb, `${resource}/${write.name}`]).trim() === "yes",
			"the approved identity lacks an exact atomic rollback operation");
	}
	const items = restored.items.filter(item => !item.retiring).sort((a, b) => a.templateId.localeCompare(b.templateId));
	const selectedIds = items.map(item => item.publicationId);
	const pins = items.map(({ publicationId, templateId, imageDigest, catalogRevision, deploymentRef, expectedPreviousPublicationId }) =>
		({ publicationId, templateId, imageDigest, catalogRevision, deploymentRef, expectedPreviousPublicationId: expectedPreviousPublicationId ?? null }));
	administratorAssertion(items.length === 4 && items.every(item =>
		deployedValues.automaticTemplatePublication.publicationIds[item.templateId] === item.publicationId), "the original four execution selections changed");

	const api = [...releaseResources(candidateManifest).values()].find(item => item.kind === "Deployment" && item.metadata.name === "agent-infra-api");
	const apiReplicas = api?.spec?.replicas;
	const apiSecretName = api?.spec?.template?.spec?.volumes?.find((volume: any) => volume.name === "api-configuration")?.secret?.secretName;
	const configuration = [...releaseResources(candidateManifest).values()].find(item => item.kind === "Secret" && item.metadata.name === apiSecretName);
	administratorAssertion(api && Number.isSafeInteger(apiReplicas) && apiReplicas >= 2 &&
		configuration?.immutable === true && typeof configuration.data?.["configuration.mjs"] === "string",
		"the rendered API admission configuration is unproven");
	const apiScript = readFileSync(new URL("./production-publication-admin-read.ts", import.meta.url), "utf8");
	const apiRequest = JSON.stringify({ items: pins, newId: proposal.newCodexId,
		configurationSha256: sha(Buffer.from(configuration.data["configuration.mjs"], "base64")) });
	const get = (kind: string, name: string) => JSON.parse(kubectl(["-n", lane.namespace, "get", kind, name, "-o", "json"]));
	const readApi = (frozen?: ReturnType<typeof requireAdministratorReadback>) => {
		const deployed = get("deployment", "agent-infra-api");
		const secret = get("secret", apiSecretName);
		administratorAssertion(matchesDeploymentTemplate(deployed, api as Parameters<typeof matchesDeploymentTemplate>[1]) && deployed.metadata?.uid &&
			deployed.status?.observedGeneration === deployed.metadata.generation && deployed.status?.updatedReplicas === apiReplicas &&
			deployed.status?.readyReplicas === apiReplicas && deployed.status?.replicas === apiReplicas &&
			secret.immutable === true && isDeepStrictEqual(secret.data, configuration.data), "API deployment or admission material changed");
		const pods: any[] = JSON.parse(kubectl(["-n", lane.namespace, "get", "pods",
			"-l", "app.kubernetes.io/component=platform-api", "-o", "json"])).items;
		administratorAssertion(pods.length === apiReplicas && new Set(pods.map(pod => pod.metadata?.name)).size === apiReplicas,
			"the full expected API replica set must be ready");
		const ready = pods.map(pod => {
			const owner = pod.metadata?.ownerReferences?.find((value: any) => value.controller === true && value.kind === "ReplicaSet");
			administratorAssertion(owner && /^agent-infra-api-[a-z0-9-]+$/u.test(owner.name) &&
				/^agent-infra-api-[a-z0-9-]+$/u.test(pod.metadata?.name) && !pod.metadata.deletionTimestamp &&
				pod.metadata.namespace === lane.namespace && pod.status.conditions?.some((condition: any) =>
					condition.type === "Ready" && condition.status === "True"), "an expected API replica is unverified");
			const rs = get("replicaset", owner.name);
			administratorAssertion(rs.metadata?.uid === owner.uid && rs.metadata.ownerReferences?.some((parent: any) =>
				parent.controller === true && parent.kind === "Deployment" && parent.uid === deployed.metadata.uid) &&
				pod.spec?.volumes?.some((volume: any) => volume.name === "api-configuration" && volume.secret?.secretName === apiSecretName) &&
				pod.spec?.containers?.find((container: any) => container.name === "platform-api")?.image ===
					api.spec.template.spec.containers.find((container: any) => container.name === "platform-api")?.image,
				"an expected API replica does not belong to the frozen deployment");
			return JSON.parse(kubectl(["-n", lane.namespace, "exec", "-i", pod.metadata.name, "-c", "platform-api", "--",
				"node", "--input-type=module-typescript", "-e", apiScript], apiRequest));
		});
		if (context.phase === "plan") administratorAssertion(ready.every(item => item.authoritySha256 === null),
			"the declared publication already exists in the external authority");
		return requireAdministratorReadback(ready, apiReplicas, selectedIds, proposal, frozen);
	};
	const migrations = administratorMigrations(context, kubectl);
	const readback = readApi();
	const originalReceipt = { ...originalReference, executor: original.executor, helmCommit: original.plan.helmCommit, artifacts: original.artifacts };
	const declarationSha256 = sha(raw);
	const planSha256 = sha(JSON.stringify({
		run: context.receipt.run, executor: context.env.GITHUB_SHA, environment: context.receipt.helmCommit,
		originalReceipt, failedResume, declarationSha256, protectedLog: sha(protectedLog), revision,
		baseline: sha(baseline), candidate: sha(candidateManifest), migrations, bucket,
		publications: readback.originals, otherAuthoritySha256: readback.otherAuthoritySha256, references: readback.references, apiReplicas,
		measurement: restored.measurement, liveProof, upgrade: candidate.writes, rollback: candidate.rollbackWrites,
	}));
	const stage: NonNullable<Receipt["administratorPreparation"]> = {
		original: originalReceipt, failedResume, declarationSha256, planSha256, apiReplicas,
		measurement: restored.measurement, newPublicationId: proposal.newCodexId,
		routes: "planned", preparePath: candidate.preparePath, originals: readback.originals, verify: "not-run",
		writes: candidate.writes, rollbackWrites: candidate.rollbackWrites, ownershipNoops: liveProof.reassertedOwnership,
	};
	context.receipt.administratorPreparation = stage;
	const approved = context.env.APPROVAL_RESULT === "success";
	const reason = "publication-administrator-preparation";
	context.receipt.approval = { required: true, reasons: [reason], ...(context.phase === "apply" && { approved }) };
	if (context.phase === "plan") {
		appendFileSync(context.log, `\nVerified candidate authorization reference: ${readback.references[1]!.actual}\n`);
		output(context, "helm_commit", context.receipt.helmCommit!);
		output(context, "apply", "true");
		output(context, "approval_required", "true");
		output(context, "approval_reasons", reason);
		output(context, "publication_prepare", planSha256);
		return;
	}
	administratorAssertion(approved && context.env.PLANNED_REASONS === reason && context.env.PLANNED_PUBLICATION_PREPARE === planSha256,
		"the approved administrator preparation plan differs from the live plan");
	stage.planArtifact = readProtectedPublicationPlanArtifact(context, reader, planSha256, "administratorPreparation");
	const announce = async (message: string) => {
		appendFileSync(context.log, `\n${message}\n`);
		await storeLog(context, false);
		console.log(message);
	};
	await announce("Approved administrator plan is verified. Waiting for the reviewed authority append before opening the route.");
	let authority = readback.authoritySha256;
	const authorityDeadline = Date.now() + 25 * 60_000;
	while (!authority) {
		const current = readApi(readback);
		administratorAssertion(!current.candidateExists, "the new publication was already prepared before authority approval");
		authority = current.authoritySha256;
		if (authority) break;
		administratorAssertion(Date.now() < authorityDeadline, "the reviewed administrator authority did not converge");
		await delay(10_000);
	}
	const approvedAuthority = readApi(readback);
	administratorAssertion(!approvedAuthority.candidateExists && approvedAuthority.authoritySha256 === authority,
		"the reviewed administrator authority changed before opening the route");
	stage.authorityVerified = true;
	confirmDeploymentMain(context);
	administratorAssertion(deployedReleaseRevision(context) === revision, "the environment or deployed revision moved before administrator preparation");
	administratorAssertion(isDeepStrictEqual(administratorBucket(hook, kubectl), bucket) &&
		isDeepStrictEqual(administratorMigrations(context, kubectl), migrations), "the previously verified upgrade hook inputs changed");
	liveProof.confirm();
	// The inherited write path is deliberately limited to one Helm change. The administrator prepares separately.
	try {
		helm(["upgrade", lane.release, chart, "--reset-values", "--no-hooks", "--atomic", "--wait",
			"--history-max", "0", "--timeout", "15m", "-f", "-"], JSON.stringify(candidateValues));
	} catch (failure) {
		const rollbackReadback: NonNullable<typeof stage.rollbackReadback> = { deployedBaseline: null, candidateConfigMapPresent: null };
		stage.rollbackReadback = rollbackReadback;
		try {
			rollbackReadback.candidateConfigMapPresent = Boolean(lookupAdminConfig(candidate.nextName));
		} catch { /* Preserve the Helm error and the unknown result. */ }
		try {
			const latest = readHistory(context, 1)?.at(-1);
			context.receipt.revisionAfter = latest?.revision;
			if (latest) {
				if (latest.status === "deployed" && isDeepStrictEqual(
					releaseResources(helm(["get", "manifest", lane.release, "--revision", String(latest.revision)])), releaseResources(baseline))) {
					const live = inventory(baseline);
					rollbackReadback.deployedBaseline = false;
					requireInstalledAdministratorResources(baseline, live, liveProof.resources, []);
					rollbackReadback.deployedBaseline = true;
				} else rollbackReadback.deployedBaseline = false;
			}
		} catch { /* Keep the original failure even when readback is unavailable. */ }
		throw failure;
	}
	context.receipt.revisionAfter = currentRevision(context);
	const finalCheck = () => {
		administratorAssertion(deployedReleaseRevision(context) === revision + 1 &&
			isDeepStrictEqual(releaseResources(helm(["get", "manifest", lane.release, "--revision", String(revision + 1)])), releaseResources(candidateManifest)) &&
			isDeepStrictEqual(JSON.parse(helm(["get", "values", lane.release, "--revision", String(revision + 1), "-o", "json"])), candidateValues) &&
			isDeepStrictEqual(administratorMigrations(context, kubectl), migrations) &&
			isDeepStrictEqual(administratorBucket(hook, kubectl), bucket) && lookupAdminConfig(candidate.previousName),
			"the installed administrator revision differs from the approved write set");
		requireInstalledAdministratorResources(candidateManifest, inventory(candidateManifest), liveProof.resources, candidate.writes);
	};
	finalCheck();
	const installedReadback = readApi(readback);
	administratorAssertion(!installedReadback.candidateExists && installedReadback.authoritySha256 === authority,
		"the reviewed binding changed or the publication was prepared before the route was confirmed");
	stage.routes = "installed";
	await announce("Approved administrator route and authority are verified. The original administrator may now prepare the new publication.");
	const deadline = Date.now() + 25 * 60_000;
	while (!stage.newPublication) {
		const current = readApi(readback);
		administratorAssertion(current.authoritySha256 === authority, "the approved new authority changed after route installation");
		stage.newPublication = current.candidate ?? undefined;
		if (stage.newPublication) break;
		administratorAssertion(Date.now() < deadline, "the approved administrator record is still unconfirmed");
		await delay(10_000);
	}
	stage.verify = "failed";
	required(context, "verify", ["verify"]);
	finalCheck();
	const verified = readApi(readback);
	administratorAssertion(verified.authoritySha256 === authority && isDeepStrictEqual(verified.candidate, stage.newPublication),
		"the prepared publication or authority changed during final verification");
	stage.verify = "passed";
}

async function forwardProductionPublication(context: Context) {
	const forward = await import("./production-publication-forward.ts");
	const forwardCheck: typeof forward.forwardCheck = forward.forwardCheck;
	const { forwardApproval, forwardDeclarationPath, forwardValuesPath, forwardSha, forwardDeclaration,
		readForwardPreparation, forwardCandidate, requireForwardManifest, requireForwardLiveDiff, requireForwardReadback, checkForwardSecretCreation,
		forwardTargets, forwardSelectedStates, executeForwardBatch, forwardCompletion, reconcileForwardReadback,
		forwardHookEffects, forwardHelmHistoryWrites, requireForwardSignedReadback, readForwardHookJobs,
		forwardDirectoryMigrationRoles, readForwardDirectoryAcl, forwardAdoptionDescription, readForwardAdoptionPlan } = forward;
	const { administratorCandidate, administratorDeclaration, administratorDeclarationPath, administratorUpgradeHooks,
		releaseResources, checkAdministratorNativeOwnership, readAdministratorInventory,
		requireInstalledAdministratorResources } = await import("./production-publication-admin-prepare.ts");
	const { publicationPlan } = await import("./template-publication-deploy.ts");
	const { matchesDeploymentTemplate, publicationChannel, publicationCluster, publicationMaterial } = await import("./publication-channel.ts");
	const { verifyRecoveryWorkloads, signedRequest } = await import("./template-publication-run.ts");
	const lane = context.lane!;
	const identity = context.env.AGENT_INFRA_PRODUCTION_IDENTITY;
	const apply = context.phase === "apply";
	forwardCheck(identity === "direct-oidc" && lane.helmHistoryNamespace === lane.namespace, "existing production reader identity unavailable");
	const kubectl = (args: string[], input?: string, timeout?: number) => capture(context, "kubectl",
		["--request-timeout=2m", "-n", lane.namespace, ...args], { input, secret: true, timeout });
	const helm = (args: string[], input?: string) => capture(context, "helm", [...args, "-n", lane.namespace],
		{ input, secret: true, timeout: args[0] === "upgrade" ? 35 * 60_000 : 2 * 60_000 });
	forwardCheck(kubectl(["auth", "can-i", "create", "pods", "--subresource=exec"]).trim() === "yes",
		"existing production readback permission is unavailable");
	const git = (args: string[]) => capture(context, "git", ["-C", context.helm, ...args], { secret: true });
	const show = (source: string, path: string) => git(["show", `${source}:${path}`]);
	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const raw = show("HEAD", forwardDeclarationPath);
	const declaration = forwardDeclaration(raw);
	const { administrator, prepared, version, publication, writer } = readForwardPreparation(reader, declaration, identity);
	const original = originalPublicationRun(prepared.original, reader);
	forwardCheck(isDeepStrictEqual(prepared.original, { run: prepared.original.run, attempt: prepared.original.attempt,
		executor: original.executor, helmCommit: original.plan.helmCommit, artifacts: original.artifacts }) && original.identity === identity &&
		original.apply.revisionAfter === declaration.expectedDeployedRevision - 1 && original.plan.sourceSha === declaration.appSourceSha &&
		isDeepStrictEqual(failedProductionResume(reader, prepared.failedResume, original), prepared.failedResume),
		"the administrator preparation does not identify the original failed deployment and resume");
	const revision = declaration.expectedDeployedRevision;
	const selectedRevision = context.selectedRevision;
	const adopted = selectedRevision === revision + 1;
	forwardCheck((selectedRevision === revision || adopted) && context.receipt.sourceSha === declaration.appSourceSha &&
		context.receipt.version === version && isDeepStrictEqual(context.receipt.publication, publication) &&
		context.liveEnvironmentCommit === original.plan.helmCommit, "current production App, approved images or deployed revision changed");
	git(["fetch", "--quiet", "--depth", "1", "origin", administrator.helmCommit]);
	const previewConfigurationPaths = new Set([
		"agent-infra/.secrets/p1/config/api/configuration.mjs",
		"agent-infra/.secrets/p1/config/worker/configuration.mjs",
	]);
	// Compare both sides of a rename so a removed production source cannot disappear behind a preview destination.
	const environmentChanges = git(["diff", "--name-only", "--no-renames", "-z", administrator.helmCommit, "HEAD", "--", "agent-infra"])
		.split("\0").filter(path => path && !previewConfigurationPaths.has(path)).sort();
	forwardCheck(isDeepStrictEqual(environmentChanges, [forwardDeclarationPath, forwardValuesPath].sort()),
		"private release source changed outside the reviewed declaration and values");
	const adminRaw = show(administrator.helmCommit, administratorDeclarationPath);
	const admin = administratorDeclaration(adminRaw);
	forwardCheck(forwardSha(adminRaw) === prepared.declarationSha256 && admin.newCodexId === declaration.newCodexId &&
		admin.expectedDeployedRevision === revision - 1 && admin.sdkDigest === declaration.sdkDigest &&
		admin.adoptedEnvironmentSha === original.plan.helmCommit && admin.appSourceSha === declaration.appSourceSha,
		"the reviewed declaration differs from the administrator preparation");
	const status = (revision: number) => JSON.parse(helm(["status", lane.release, "--revision", String(revision), "-o", "json"]));
	const values = (revision: number) => JSON.parse(helm(["get", "values", lane.release, "--revision", String(revision), "-o", "json"]));
	const manifest = (revision: number) => helm(["get", "manifest", lane.release, "--revision", String(revision)]);
	const archive = status(revision);
	const prior = status(revision - 1);
	const beforeTime = Date.parse(archive.info?.last_deployed);
	forwardCheck(archive.name === lane.release && archive.namespace === lane.namespace && archive.version === revision &&
		archive.info?.status === (adopted ? "superseded" : "deployed") &&
		beforeTime >= Date.parse(writer.started_at) && beforeTime <= Date.parse(writer.completed_at) &&
		prior.name === lane.release && prior.namespace === lane.namespace && prior.version === revision - 1 && prior.info?.status === "superseded",
		"authorized administrator Helm revision is unproven");
	const baselineValues = values(revision);
	forwardCheck(isDeepStrictEqual(administratorCandidate(values(revision - 1), admin), baselineValues) &&
		baselineValues.deploymentRelease?.environmentCommit === original.plan.helmCommit &&
		baselineValues.deploymentRelease?.manifests?.["templates-amd64"]?.images?.codex?.digest === declaration.sdkDigest &&
		forwardSha(baselineValues.deploymentPreflightResults) === prepared.measurement.sha256 &&
		context.livePreflightArchive === baselineValues.deploymentPreflightResults &&
		typeof context.liveCapacityHash === "string" && preparation(context).ready,
		"the original App, SDK, administrator change or archived measurement cannot be reused");
	const deployed = validateDeploymentRelease(baselineValues.deploymentRelease);
	const { secretBaselineSha256: _baseline, secretBaselineReleaseScoped: _scope, environmentCommit: _environment, ...release } = deployed;
	forwardCheck(isDeepStrictEqual(release, tagRelease(context, version!)), "the deployed release differs from the original image publication");
	requireOriginalImages([original.plan, original.apply], Object.values(deployed.manifests).flatMap(manifest => Object.values(manifest.images)));
	required(context, "adopted deployment readback", ["verify"]);

	const baseline = manifest(revision);
	const revokePath = `/internal/ops/standard-template-releases/${declaration.oldCodexId}/revoke-automatic`;
	const adminIngress = [...releaseResources(baseline).values()].find(item =>
		item.kind === "Ingress" && item.metadata.name === "agent-infra-publication-admin");
	forwardCheck(adminIngress?.spec?.rules.flatMap((rule: any) => rule.http?.paths ?? []).filter((entry: any) =>
		entry.path === revokePath && entry.pathType === "Exact").length === 1, "retained administrator Exact revoke route is not installed");
	const candidateValues = forwardCandidate(baselineValues, show(administrator.helmCommit, forwardValuesPath),
		show("HEAD", forwardValuesPath), declaration);
	const chart = context.env.AGENT_INFRA_CHART_DIR!;
	const kubeVersion = JSON.parse(kubectl(["version", "-o", "json"])).serverVersion?.gitVersion;
	forwardCheck(typeof kubeVersion === "string" && /^v\d+\.\d+\.\d+[-.a-zA-Z0-9]*$/u.test(kubeVersion) &&
		helm(["version", "--short"]).trim() === "v3.18.5+gb78692c" && helm(["diff", "version"]).trim() === "3.15.15",
		"trusted deployment tool or Kubernetes version unavailable");
	const render = (input: object, hooks = false) => helm(["template", lane.release, chart, "--is-upgrade",
		...(hooks ? [] : ["--no-hooks"]), "--kube-version", kubeVersion, "-f", "-"], JSON.stringify(input));
	forwardCheck(isDeepStrictEqual(releaseResources(baseline), releaseResources(render(baselineValues))),
		"the trusted chart does not reproduce the adopted administrator revision");
	const candidate = render(candidateValues);
	const hook = administratorUpgradeHooks(render(candidateValues, true), archive.hooks);
	forwardCheck(Boolean(hook) === Boolean(baselineValues.skillHub?.objectStorage?.enabled) && !baselineValues.evaluationStorage?.enabled,
		"unknown upgrade hook execution");
	const archivedHooks = archive.hooks as Array<{ name: string; events: string[]; manifest: string }>;
	const hookEffects = forwardHookEffects(archivedHooks);
	const helmHistoryWrites = forwardHelmHistoryWrites(revision);
	const hooks = archivedHooks.filter(hook => hook.events.includes("pre-upgrade") || hook.events.includes("post-upgrade"))
		.map(hook => ({ name: hook.name, events: hook.events, manifestSha256: forwardSha(hook.manifest) }));
	forwardCheck(hooks.some(hook => hook.name === "agent-infra-platform-migration") &&
		hooks.some(hook => hook.name === "agent-infra-directory-migration"), "required migrations are not in the approved Helm hooks");
	const scope = requireForwardManifest(baseline, candidate, declaration, candidateValues);
	const rollbackWrites: ForwardReceipt["writes"] = scope.writes.map(write => ({
		...write, verb: write.verb === "create" ? "delete" : write.verb === "delete" ? "create" : "patch",
	}));
	const expected = adopted ? candidate : baseline;
	const expectedValues = adopted ? candidateValues : baselineValues;
	const cluster = publicationCluster(context.env.KUBECONFIG!, lane.helmHistoryNamespace);
	const requireInstalled = (number: number, expected: string, expectedValues: object) => {
		const installed = cluster.readRelease();
		forwardCheck(installed.version === number && deployedReleaseRevision(context) === number &&
			isDeepStrictEqual(releaseResources(installed.manifest), releaseResources(expected)) &&
			isDeepStrictEqual(installed.values, expectedValues), "the installed Helm selection or workload inputs changed");
		verifyRecoveryWorkloads(cluster, installed.manifest);
		forwardCheck(publicationChannel(cluster, installed, false) === "tls", "existing TLS publication channel is unproven");
		return installed;
	};
	requireInstalled(selectedRevision!, expected, expectedValues);
	const serverDiff = (input: object) => helm(["diff", "upgrade", lane.release, chart,
		"--reset-values", "--no-hooks", "--dry-run=server", "--three-way-merge", "--three-way-merge-mode=server",
		"--output", "structured", "--show-secrets", "--no-color", "-f", "-"], JSON.stringify(input));
	const liveProof = checkAdministratorNativeOwnership(expected, context.work, (args, input) =>
		capture(context, "kubectl", ["--request-timeout=2m", ...args], { input, secret: true }));
	requireForwardLiveDiff(serverDiff(expectedValues));
	if (!adopted) {
		requireForwardLiveDiff(serverDiff(candidateValues), scope);
		const creates = scope.writes.filter(write => write.verb === "create").map(write => write.name);
		forwardCheck(creates.every(name => !kubectl(["get", "secret", name, "--ignore-not-found", "-o", "name"]).trim()),
			"a candidate configuration Secret is already present");
		checkForwardSecretCreation(candidate, creates, object => JSON.parse(kubectl(
			["create", "--dry-run=server", "--field-manager=helm", "-f", "-", "-o", "json"], JSON.stringify(object))));
		const writes = [...scope.writes, ...rollbackWrites, ...hookEffects.writes, ...hookEffects.rollbackWrites,
			...helmHistoryWrites.writes, ...helmHistoryWrites.rollbackWrites];
		for (const write of writes) {
			const resource = write.kind === "Deployment" ? "deployments.apps" : write.kind === "Job" ? "jobs.batch" : "secrets";
			const target = write.verb === "create" ? resource : `${resource}/${write.name}`;
			forwardCheck(kubectl(["auth", "can-i", write.verb, target]).trim() === "yes", "the existing identity cannot perform the exact Helm write set");
		}
	}

	const originalItems = publicationPlan(baselineValues, baselineValues);
	const targetItems = publicationPlan(candidateValues, candidateValues);
	const pins = originalItems.map(({ publicationId, templateId, imageDigest, catalogRevision, deploymentRef }, index) =>
		({ publicationId, templateId, imageDigest, catalogRevision, deploymentRef,
			expectedPreviousPublicationId: index === 0 ? null : prepared.originals[index]?.catalogId }));
	const apiScript = readFileSync(new URL("./production-publication-admin-read.ts", import.meta.url), "utf8");
	const get = (kind: string, name: string) => JSON.parse(kubectl(["get", kind, name, "-o", "json"]));
	const mountedAuthority = "/var/run/agent-infra/template-publication/publications.json";
	const readBatch = async (number: number, expected: string, selectedValues: object, adopted: boolean,
		postWrite?: Parameters<typeof reconcileForwardReadback>[2]) => {
		const installed = requireInstalled(number, expected, selectedValues);
		const objects = [...releaseResources(expected).values()];
		const ready = (component: "api" | "worker") => {
			const workload = "agent-infra-" + component;
			const containerName = "platform-" + component;
			const target = objects.find(item => item.kind === "Deployment" && item.metadata.name === workload);
			const volume = target?.spec.template.spec.volumes.find((entry: any) => entry.name === component + "-configuration");
			const secretName = volume?.secret?.secretName;
			const secret = objects.find(item => item.kind === "Secret" && item.metadata.name === secretName);
			const live = get("deployment", workload);
			const replicas = target?.spec.replicas;
			forwardCheck(target && live.metadata?.uid && matchesDeploymentTemplate(live, target as Parameters<typeof matchesDeploymentTemplate>[1]) &&
				secret?.immutable === true && typeof secret.data?.["configuration.mjs"] === "string", "the mounted publication configuration is unproven");
			const rows: any[] = JSON.parse(kubectl(["get", "pods", "-l", "app.kubernetes.io/component=" + containerName, "-o", "json"])).items;
			forwardCheck(rows.length === replicas && new Set(rows.map(pod => pod.metadata?.name)).size === replicas,
				"the expected workload replicas are incomplete");
			const names = rows.map(pod => {
				const owner = pod.metadata?.ownerReferences?.find((entry: any) => entry.controller && entry.kind === "ReplicaSet");
				const names = new RegExp(`^${workload}-[a-z0-9-]+$`, "u");
				forwardCheck(owner && names.test(owner.name) && names.test(pod.metadata?.name) && !pod.metadata.deletionTimestamp &&
					pod.metadata.namespace === lane.namespace && pod.status.conditions?.some((entry: any) => entry.type === "Ready" && entry.status === "True"),
					"a workload replica is unverified");
				const rs = get("replicaset", owner.name);
				forwardCheck(rs.metadata?.uid === owner.uid && rs.metadata.ownerReferences?.some((parent: any) =>
					parent.controller && parent.kind === "Deployment" && parent.uid === live.metadata.uid) &&
					pod.spec?.volumes?.some((entry: any) => entry.name === volume.name && entry.secret?.secretName === secretName) &&
					isDeepStrictEqual(pod.spec?.volumes?.find((entry: any) => entry.name === "template-publication")?.secret,
						target.spec.template.spec.volumes.find((entry: any) => entry.name === "template-publication")?.secret) &&
					pod.spec?.containers?.find((container: any) => container.name === containerName)?.image ===
						target.spec.template.spec.containers.find((container: any) => container.name === containerName)?.image,
					"a workload replica does not belong to the authorized deployment");
				return pod.metadata.name as string;
			});
			return { names, configurationSha256: forwardSha(Buffer.from(secret.data["configuration.mjs"], "base64")) };
		};
		const api = ready("api");
		const request = JSON.stringify({ items: pins, newId: declaration.newCodexId, configurationSha256: api.configurationSha256, forward: true });
		function* reports(remaining?: () => number) {
			for (const pod of api.names) {
				const raw = kubectl(["exec", "-i", pod, "-c", "platform-api", "--",
					"node", "--input-type=module-typescript", "-e", apiScript], request, remaining?.());
				let report: import("./production-publication-forward.ts").ForwardReadback;
				try {
					report = JSON.parse(raw);
				} catch {
					throw new Error("PRODUCTION_PUBLICATION_FORWARD_REFUSED: an API readback report is malformed");
				}
				yield report;
			}
		}
		const readback = postWrite ? await reconcileForwardReadback(reports, prepared, postWrite)
			: requireForwardReadback([...reports()], prepared, adopted);
		const authority = publicationMaterial(cluster, installed);
		forwardCheck(forwardSha(await authority.readAuthority()) === readback.authorityFileSha256, "mounted API authority differs from the protected authority");
		const worker = ready("worker");
		for (const pod of worker.names) {
			const script = 'const [fst, c] = await Promise.all([import("node:fs"), import("node:crypto")]);' +
				'const hash = path => c.createHash("sha256").update(fst.readFileSync(path)).digest("hex");' +
				'process.stdout.write(JSON.stringify([hash("/app/dist/configuration.mjs"), hash(' + JSON.stringify(mountedAuthority) + ')]));';
			const mounted = JSON.parse(kubectl(["exec", pod, "-c", "platform-worker", "--", "node", "--input-type=module", "-e", script]));
			forwardCheck(isDeepStrictEqual(mounted, [worker.configurationSha256, readback.authorityFileSha256]),
				"the ready Worker has not mounted the approved configuration and authority");
		}
		return readback;
	};
	const gateFile = join(context.work, "forward-candidate.yaml");
	writeFileSync(gateFile, candidate, { mode: 0o600, flag: "wx" });
	const readGate = () => {
		const raw = JSON.parse(capture(context, process.execPath, [join(context.helm, "agent-infra", "scripts", "deploy-gate.mjs"),
			"--env", "prod", "--rendered", gateFile], { secret: true }));
		const { summary, reasons } = gateSummary(raw);
		forwardCheck(raw.currentRevision === selectedRevision && raw.sourceSha === declaration.appSourceSha &&
			raw.release === lane.release && raw.namespace === lane.namespace && raw.schemaVersion === 1 &&
			isDeepStrictEqual(summary.rolls.sort(), adopted ? [] : ["api", "worker"]) &&
			Object.keys(summary.migrations).sort().join(",") === "directory,platform" &&
			Object.values(summary.migrations).every(state => !("unreadable" in state) && state.pending === 0 && !state.databaseAhead) &&
			reasons.every(reason => ["active-executions", "active-executions-unreadable"].includes(reason)),
			"the existing production gate cannot account for the approved rollout and migrations");
		context.receipt.gate = summary;
		return [forwardApproval, ...failClosedReasons(reasons, summary)];
	};
	const reasons = readGate();
	const nativeRead = (args: string[], input?: string) =>
		capture(context, "kubectl", ["--request-timeout=2m", ...args], { input, secret: true });
	const directoryRoles = forwardDirectoryMigrationRoles(archivedHooks, baseline, lane.namespace);
	const readHookJobs = () => readForwardHookJobs(archivedHooks, lane.namespace, nativeRead);
	const hookJobs = readHookJobs();
	const checkAppliedHooks = (release: any, previous: ForwardReceipt["hookJobs"], jobs: ForwardReceipt["hookJobs"]) => {
		const releaseTime = Date.parse(release.info?.last_deployed);
		forwardCheck(release.version === revision + 1 && release.info?.status === "deployed" &&
			jobs.length === hooks.length && previous.length === hooks.length && hooks.every((hook, index) => {
				const record = release.hooks?.find((item: any) => item.name === hook.name);
				const start = Date.parse(record?.last_run?.started_at);
				const end = Date.parse(record?.last_run?.completed_at);
				const current = jobs[index];
				const old = previous[index];
				const cleanup = hookEffects.writes.some(write => write.name === hook.name && write.phase === "hook-succeeded");
				return record && isDeepStrictEqual(record.events, hook.events) && forwardSha(record.manifest) === hook.manifestSha256 &&
					record.last_run?.phase === "Succeeded" && start >= releaseTime && end >= start &&
					old?.name === hook.name && current?.name === hook.name && (cleanup ? current.job === null :
						current.job && current.job.uid !== old.job?.uid &&
						Date.parse(current.job.creationTimestamp) >= Math.floor(start / 1000) * 1000 &&
						Date.parse(current.job.creationTimestamp) <= end);
			}), "the completed Helm Hook Jobs were not replaced or cleaned up as approved");
	};
	const hookBaseline = () => ({
		migrations: administratorMigrations(context, nativeRead),
		directoryAclSha256: readForwardDirectoryAcl(lane.namespace, directoryRoles, nativeRead),
		bucket: administratorBucket(hook, nativeRead),
	});
	const effectsBefore = hookBaseline();
	const adoption = adopted ? status(revision + 1) : undefined;
	const originalApproval = adoption && readForwardAdoptionPlan(reader, adoption.info?.description, Date.parse(adoption.info?.last_deployed));
	if (originalApproval) {
		const { receipt, original } = originalApproval;
		forwardCheck(receipt.helmCommit === context.receipt.helmCommit && receipt.sourceSha === declaration.appSourceSha &&
			receipt.version === version && isDeepStrictEqual(receipt.publication, publication) && receipt.revisionBefore === revision &&
			original.baselineRevision === revision && original.declarationSha256 === forwardSha(raw) &&
			isDeepStrictEqual(original.administrator, administrator) && isDeepStrictEqual(original.hooks, hooks) &&
			isDeepStrictEqual(original.selectedBefore, baselineValues.automaticTemplatePublication.publicationIds) &&
			isDeepStrictEqual(original.selectedAfter, candidateValues.automaticTemplatePublication.publicationIds),
			"the deployed forward revision differs from the original approved Plan");
		forwardCheck(original.directoryAclSha256 === effectsBefore.directoryAclSha256,
			"the current directory migration ACL differs from the original approved Plan");
		forwardCheck(isDeepStrictEqual(original.migrationLedgerSha256s, effectsBefore.migrations),
			"the current migration ledgers differ from the original approved Plan");
		checkAppliedHooks(adoption, original.hookJobs, hookJobs);
	}
	const before = await readBatch(selectedRevision!, expected, expectedValues, adopted);
	const targets = forwardTargets(candidateValues, targetItems, prepared, before);
	const oldCodex = before.originals[1]!;
	const pin = (states: import("./production-publication-forward.ts").ForwardState[]) => ({
		bindingHashes: new Map(states.map(state => [state.publicationId, state.bindingSha256])),
		authorityFileSha256: before.authorityFileSha256,
	});
	const readSigned = async (readback: typeof before) => {
		const states = [...forwardSelectedStates(readback), readback.originals[1]!];
		const old = originalItems.find(item => item.templateId === "codex")!;
		const installed = requireInstalled(selectedRevision!, expected, expectedValues);
		const signed = await signedRequest(cluster, installed, [
			...targets, { ...old, validationRef: oldCodex.validationRef, expectedPreviousPublicationId: prepared.originals[1]!.catalogId },
		], pin(states));
		return requireForwardSignedReadback(signed.targets, states, signed.request);
	};
	const signedReadback = await readSigned(before);
	const stage: ForwardReceipt = {
		administrator, original: prepared.original, failedResume: prepared.failedResume, measurement: prepared.measurement, sdkDigest: declaration.sdkDigest,
		capacityInputSha256: context.liveCapacityHash,
		declarationSha256: forwardSha(raw), planSha256: "", baselineRevision: revision,
		selectedBefore: baselineValues.automaticTemplatePublication.publicationIds,
		selectedAfter: candidateValues.automaticTemplatePublication.publicationIds,
		predecessors: Object.fromEntries(targets.map(target => [target.templateId, target.expectedPreviousPublicationId ?? null])),
		before, writes: adopted ? [] : scope.writes, rollbackWrites: adopted ? [] : rollbackWrites,
		hooks, hookJobs, migrationLedgerSha256s: effectsBefore.migrations, directoryAclSha256: effectsBefore.directoryAclSha256,
		...(originalApproval && { adoptionPlan: originalApproval.artifact }),
		hookEffects: adopted ? { writes: [], rollbackWrites: [], persistentEffects: [] } : hookEffects,
		helmHistoryWrites: adopted ? { writes: [], rollbackWrites: [] } : helmHistoryWrites,
		signedReadback, ownershipNoops: liveProof.reassertedOwnership, helmUpgrade: adopted ? "already-adopted" : "planned",
		publications: [], revokePath, revocation: "not-ready", verify: "not-run",
	};
	stage.planSha256 = forwardSha(JSON.stringify({
		stage, run: context.receipt.run, executor: context.env.GITHUB_SHA, environment: context.receipt.helmCommit,
		identity, selectedRevision, targets, baseline: forwardSha(baseline), candidate: forwardSha(candidate),
		effectsBefore, ownership: liveProof.resources,
	}));
	context.receipt.forwardPublication = stage;
	const approved = context.env.APPROVAL_RESULT === "success";
	context.receipt.approval = { required: true, reasons, ...(apply && { approved }) };
	if (!apply) {
		output(context, "helm_commit", context.receipt.helmCommit!);
		output(context, "apply", "true");
		output(context, "approval_required", "true");
		output(context, "approval_reasons", reasons.join(","));
		output(context, "publication_forward", stage.planSha256);
		return;
	}
	const plannedReasons = (context.env.PLANNED_REASONS ?? "").split(",").filter(Boolean);
	forwardCheck(approved && plannedReasons.includes(forwardApproval) &&
		!admissionError({ command: "deploy", approved, plannedReasons, currentReasons: reasons }) &&
		context.env.PLANNED_PUBLICATION_FORWARD === stage.planSha256, "approval or Plan integrity changed before Apply");
	stage.planArtifact = readProtectedPublicationPlanArtifact(context, reader, stage.planSha256, "forwardPublication");
	const adoptionDescription = forwardAdoptionDescription(originalApproval?.artifact ?? stage.planArtifact);
	const beforeWrite = await readBatch(selectedRevision!, expected, expectedValues, adopted);
	forwardCheck(isDeepStrictEqual(beforeWrite, before) && isDeepStrictEqual(await readSigned(beforeWrite), signedReadback),
		"the complete publication batch or signed readback changed before the first write");
	liveProof.confirm();
	confirmDeploymentMain(context);
	forwardCheck(!admissionError({ command: "deploy", approved, plannedReasons, currentReasons: readGate() }),
		"the rollout gate or environment changed before the first write");
	forwardCheck(isDeepStrictEqual(readHookJobs(), hookJobs), "the live Helm Hook Job inventory changed before the first write");
	forwardCheck(isDeepStrictEqual(hookBaseline(), effectsBefore),
		"the approved migration ledger, directory migration ACL or bucket versioning changed before the first write");
	if (!adopted) {
		stage.helmUpgrade = "unconfirmed";
		try {
			helm(["upgrade", "--install", lane.release, chart, "--reset-values", "--atomic", "--wait",
				"--history-max", "0", "--timeout", "15m", "--description", adoptionDescription, "-f", "-"], JSON.stringify(candidateValues));
		} catch (error) {
			context.receipt.revisionAfter = readHistory(context, 1)?.at(-1)?.revision;
			throw error;
		}
	}
	context.receipt.revisionAfter = revision + 1;
	const installed = requireInstalled(revision + 1, candidate, candidateValues);
	if (!adopted) stage.helmUpgrade = "confirmed";
	if (!adopted) requireInstalledAdministratorResources(candidate, readAdministratorInventory(candidate, (args, input) =>
		capture(context, "kubectl", ["--request-timeout=2m", ...args], { input, secret: true })), liveProof.resources, scope.writes);
	const previousHookJobs = originalApproval?.original.hookJobs ?? hookJobs;
	const readAppliedHooks = () => {
		const observed = status(revision + 1);
		forwardCheck(observed.info?.description === adoptionDescription, "the adopted Helm revision changed its approved Plan pointer");
		const jobs = readHookJobs();
		checkAppliedHooks(observed, previousHookJobs, jobs);
		return jobs;
	};
	stage.appliedHookJobs = readAppliedHooks();
	stage.appliedHooks = hooks.map(hook => hook.name);
	const confirmPersistentHookEffects = () => forwardCheck(isDeepStrictEqual(hookBaseline(), effectsBefore),
		"a required hook changed the adopted migration history, directory migration ACL or bucket");
	confirmPersistentHookEffects();
	const confirmAdoption = () => {
		forwardCheck(isDeepStrictEqual(readAppliedHooks(), stage.appliedHookJobs),
			"the adopted Helm Hook Job inventory changed");
		confirmPersistentHookEffects();
	};
	const { request, targets: signed } = await signedRequest(cluster, installed, targets, pin(forwardSelectedStates(before)));
	let attemptedPublication: string | undefined;
	let activationAttempted = false;
	const readCurrent = async () => {
		const revocationAllowed = stage.revocation !== "not-ready";
		const batch = await readBatch(revision + 1, candidate, candidateValues, true, activationAttempted || revocationAllowed ? {
			previous: stage.after ?? before,
			activation: attemptedPublication,
			revocationAllowed,
			differences: fields => {
				stage.readbackDifferences = [...new Set([...(stage.readbackDifferences ?? []), ...fields])].sort();
			},
		} : undefined);
		forwardCheck(batch.authorityFileSha256 === before.authorityFileSha256 && isDeepStrictEqual(batch.references, before.references) &&
			isDeepStrictEqual(batch.originals[0], before.originals[0]), "adopted authority, admission or completed Claude operation changed");
		stage.after = batch;
		return batch;
	};
	let failure: unknown;
	try {
		const deadline = Date.now() + 2 * 60_000;
		for (;;) {
			const batch = await readCurrent();
			forwardCheck(forwardSelectedStates(batch).every(state => state.counts.unknown === 0),
				"an original publication has unknown target outcomes");
			if (forwardSelectedStates(batch).every(state => state.workerReady)) break;
			forwardCheck(Date.now() < deadline, "the approved Worker binding did not become ready");
			await delay(5000);
		}
		confirmDeploymentMain(context);
		confirmAdoption();
		await executeForwardBatch(signed, readCurrent, request, event => {
			stage.publications.push(event);
			if (event.action === "attempted") {
				activationAttempted = true;
				attemptedPublication = event.publicationId;
			}
			if (event.action === "confirmed") attemptedPublication = undefined;
		});
		const completeBy = Date.now() + 15 * 60_000;
		for (;;) {
			const batch = await readCurrent();
			stage.completion = forwardCompletion(forwardSelectedStates(batch));
			if (stage.completion === "complete") break;
			forwardCheck(stage.completion === "pending" && Date.now() < completeBy,
				"the original publications or their durable outbox operations are not confirmed complete");
			await delay(10000);
		}
	} catch (error) {
		failure = error;
		stage.completion ??= "unconfirmed";
	}
	stage.verify = "failed";
	try {
		required(context, "verify", ["verify"]);
		await readCurrent();
		stage.verify = "passed";
	} catch (error) {
		failure ??= error;
	}
	if (failure) throw failure;
	forwardCheck(stage.after?.originals[1]?.bindingSha256 === oldCodex.bindingSha256 &&
		stage.after.candidate.catalogId === declaration.newCodexId && forwardCompletion(forwardSelectedStates(stage.after)) === "complete",
		"the displaced Codex row cannot be revoked before the new catalog is confirmed");
	if (stage.after.originals[1]?.status !== "revoked") {
		confirmAdoption();
		stage.revocation = "awaiting-administrator";
		const message = "The new Codex catalog is verified. The original administrator may now revoke the displaced Codex ID through its retained Exact route.";
		appendFileSync(context.log, `\n${message}\n`);
		await storeLog(context, false);
		console.log(message);
		const deadline = Date.now() + 25 * 60_000;
		for (;;) {
			if ((await readCurrent()).originals[1]?.status === "revoked") break;
			forwardCheck(Date.now() < deadline, "the retained administrator revocation has not been confirmed");
			await delay(10000);
		}
	}
	stage.revocation = "confirmed";
	stage.verify = "failed";
	required(context, "verify after administrator revocation", ["verify"]);
	const final = await readCurrent();
	stage.completion = forwardCompletion(forwardSelectedStates(final));
	forwardCheck(final.originals[1]?.status === "revoked" && stage.completion === "complete",
		"the final verify did not read back the completed operations and administrator revocation");
	stage.verify = "passed";
}

/** Spec §10.3 「源码传输」: the dispatch commit only needs to be in protected main's history, not at its tip. */
export function dispatchOnProtectedMain(reader: { json(path: string): any }, executorSha: string): boolean {
	return ["ahead", "identical"].includes(reader.json(`compare/${executorSha}...main`)?.status);
}

async function reclaimAgentVolumes(context: Context) {
	const { executorSha, run, repositoryId, ownerId } = requireAgentVolumeExecutor(context.env);
	const reference = context.inputs.agentVolumePlan;
	if (context.phase === "apply" && (!reference || context.inputs.command !== "agent-volume-apply"))
		throw new Error("AGENT_VOLUME_PLAN_UNVERIFIED");
	const kube = (args: string[]) => capture(context, "kubectl", ["--request-timeout=30s", ...args], { secret: true });
	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	const helmCommit = context.receipt.helmCommit;
	if (!helmCommit || !Number.isSafeInteger(workflow?.id) || workflow.path !== agentVolumeWorkflowPath)
		throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
	const identity = context.env.AGENT_INFRA_PRODUCTION_IDENTITY;
	const expectedActor = identity === "service-account"
		? "system:serviceaccount:agent-infra-deployer:production-deployer"
		: `github:repo:AgoraIO-Extensions@${ownerId}/agent-infra@${repositoryId}:environment:production`;
	const readVerifiedActor = () => {
		const actor: unknown = JSON.parse(kube(["auth", "whoami", "-o", "json"])).status?.userInfo?.username;
		if (actor !== expectedActor || !dispatchOnProtectedMain(reader, executorSha)) throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
		try {
			confirmDeploymentMain(context);
		} catch {
			throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
		}
		return actor;
	};
	const readMaterial = () => Buffer.from(kube(["-n", secretNamespace, "get", "secret", secretName, "-o",
		`jsonpath={.data.${agentVolumeMaterialKey.replaceAll(".", "\\.")}}`,
	]), "base64").toString("utf8");
	const actor = readVerifiedActor();
	const material = readAgentVolumeMaterial(readMaterial());
	const { approvedSha256, policySha256 } = material;
	const installed = readAgentVolumeInstallation(kube, material.namespaceUid);
	const planSha256 = agentVolumeDigest(JSON.stringify([
		executorSha, repositoryId, workflow.id, helmCommit, actor, agentVolumeCliSource, approvedSha256, policySha256, installed.binding,
	]));
	if (reference) {
		if (reference.run === Number(run)) throw new Error("AGENT_VOLUME_PLAN_UNVERIFIED");
		requireAgentVolumePlan(reference,
			reader.json(`actions/runs/${reference.run}/attempts/${reference.attempt}`),
			reader.readVerified(reference.run, `deploy-plan-receipt-${reference.attempt}`, "deploy-receipt.json"),
			{ workflowId: workflow.id, repositoryId, executorSha, policySha256, planSha256 });
	}

	// Build the pinned Worker CLI in the existing runner with its frozen dependencies.
	const buildEnv = { PATH: context.env.PATH, HOME: context.env.HOME, pnpm_config_registry: "https://registry.npmmirror.com" };
	capture(context, process.execPath, [fileURLToPath(new URL("./source-checkout.ts", import.meta.url)), agentVolumeCliSource, context.source],
		{ env: { ...buildEnv, GH_TOKEN: context.env.GH_TOKEN }, secret: true });
	const executor = context.env.GITHUB_WORKSPACE!;
	for (const [cwd, filter] of [
		[context.source, "@agent-infra/platform-worker..."],
		// The protected executor supplies the original store adapter with explicit transport and silent notices.
		[executor, "@agent-infra/platform-store..."],
	]) for (const args of [
		["install", "--frozen-lockfile", "--ignore-scripts", "--filter", filter],
		["--filter", filter, "build"],
	]) capture(context, "pnpm", args, { cwd, env: buildEnv, secret: true, timeout: 10 * 60 * 1000 });
	const app = join(context.source, "apps", "platform-worker");
	const workerRequire = createRequire(join(app, "package.json"));
	const { KubeConfig } = await import(pathToFileURL(workerRequire.resolve("@kubernetes/client-node")).href);
	const { PostgresAgentVolumeReclamationStoreV1 } = await import(pathToFileURL(join(executor, "packages", "platform-store", "dist", "index.mjs")).href);
	const { runAgentVolumeReclamationV1 } = await import(pathToFileURL(join(app, "dist", "agentVolumeReclamation.mjs")).href);
	const config = new KubeConfig();
	config.loadFromFile(context.env.KUBECONFIG!);
	const { tunnel, port, closed } = openDatabasePortForward(
		context.env.KUBECONFIG!, productionNamespace, installed.postgresPod,
		{ PATH: context.env.PATH, HOME: context.env.HOME, ACTIONS_ID_TOKEN_REQUEST_TOKEN: context.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
			ACTIONS_ID_TOKEN_REQUEST_URL: context.env.ACTIONS_ID_TOKEN_REQUEST_URL },
		"AGENT_VOLUME_DATABASE_TUNNEL_UNAVAILABLE",
	);
	try {
		const database = new URL(installed.databaseUrl);
		database.hostname = "127.0.0.1";
		database.port = String(await port);
		database.search = "";
		const store = new PostgresAgentVolumeReclamationStoreV1(database.href, material.policy.namespaceRef,
			"production-agent-volume-reclamation", installed.ssl);
		try {
			const apply = context.phase === "apply";
			const checkBeforeWrite = () => {
				const currentActor = readVerifiedActor();
				const currentMaterial = readAgentVolumeMaterial(readMaterial());
				if (currentActor !== actor || currentMaterial.approvedSha256 !== approvedSha256 ||
					currentMaterial.policySha256 !== policySha256 ||
					!isDeepStrictEqual(readAgentVolumeInstallation(kube, currentMaterial.namespaceUid).binding, installed.binding))
					throw new Error("AGENT_VOLUME_INSTALLATION_CHANGED");
			};
			const cli: AgentVolumeCli = (mode, input) => runAgentVolumeReclamationV1(mode, material.policy, input, config, store);
			const counts = apply
				? await applyApprovedAgentVolumes(material.targets, cli, checkBeforeWrite)
				: await inspectApprovedAgentVolumes(material.targets, cli);
			context.receipt.agentVolumeReclamation = { approvedSha256, policySha256, planSha256, counts };
			requireAgentVolumeOutcome(context.inputs.command, context.phase, counts);
		} finally {
			await store.close();
		}
	} finally {
		tunnel.kill();
		await closed;
	}
	if (context.phase === "plan") {
		output(context, "helm_commit", helmCommit);
		output(context, "apply", String(context.inputs.command === "agent-volume-apply"));
		output(context, "approval_required", "false");
	}
}

async function legacyReceiverRetirement(context: Context) {
	const { GITHUB_SHA: executorSha, GITHUB_REPOSITORY_ID, GITHUB_REPOSITORY_OWNER_ID, GITHUB_WORKFLOW_REF, GITHUB_EVENT_NAME,
		AGENT_INFRA_PRODUCTION_IDENTITY, APPROVAL_RESULT } = context.env;
	const workflowPath = ".github/workflows/deploy-production.yml";
	const repositoryId = Number(GITHUB_REPOSITORY_ID);
	const run = context.receipt.run;
	const artifact = context.inputs.retirementPlan;
	if (!executorSha || !sha40.test(executorSha) || !run || !/^[1-9]\d{0,14}$/u.test(run.id) ||
		!Number.isSafeInteger(repositoryId) || repositoryId <= 0 || !/^[1-9]\d{0,19}$/u.test(GITHUB_REPOSITORY_OWNER_ID ?? "") || run.attempt !== "1" ||
		GITHUB_WORKFLOW_REF !== `AgoraIO-Extensions/agent-infra/${workflowPath}@refs/heads/main` ||
		GITHUB_EVENT_NAME !== "workflow_dispatch" || AGENT_INFRA_PRODUCTION_IDENTITY !== "direct-oidc")
		throw new DeployError("RETIREMENT_EXECUTOR_UNCONFIRMED", "retirement requires a fresh protected production dispatch");
	if (context.phase === "apply" && (!artifact || APPROVAL_RESULT !== "success"))
		throw new DeployError("RETIREMENT_APPROVAL_REQUIRED", "the production-approval environment must approve this Apply dispatch");

	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	if (!Number.isSafeInteger(workflow?.id) || workflow.path !== workflowPath)
		throw new DeployError("RETIREMENT_EXECUTOR_UNCONFIRMED", "cannot read the production workflow");
	const checkSource = () => {
		if (!dispatchOnProtectedMain(reader, executorSha))
			throw new DeployError("RETIREMENT_EXECUTOR_CHANGED", "the dispatch commit is not in protected main's history");
		confirmDeploymentMain(context);
	};
	checkSource();
	let target = context.inputs.retirementTarget;
	let original: LegacyRetirementPlan | undefined;
	if (artifact) {
		const native = reader.json(`actions/runs/${artifact.run}/attempts/${artifact.attempt}`);
		const stored = reader.readVerified(artifact.run, `deploy-plan-receipt-${artifact.attempt}`, "deploy-receipt.json");
		if (artifact.run === Number(run.id) || artifact.attempt !== 1 ||
			native?.id !== artifact.run || native.run_attempt !== artifact.attempt || native.status !== "completed" ||
			native.conclusion !== "success" || native.head_sha !== executorSha || native.workflow_id !== workflow.id ||
			native.head_branch !== "main" || native.event !== "workflow_dispatch" ||
			stored?.id !== artifact.artifact || stored.digest !== artifact.digest || stored.run?.id !== artifact.run ||
			stored.run.head_sha !== executorSha || stored.run.head_branch !== "main" ||
			stored.run.repository_id !== repositoryId || stored.run.head_repository_id !== repositoryId)
			throw new DeployError("RETIREMENT_PLAN_UNVERIFIED", "cannot verify the reviewed native Plan artifact");
		const receipt = JSON.parse(stored.text) as Receipt;
		if (receipt.schemaVersion !== 1 || receipt.kind !== "agent-infra-production-deploy" ||
			receipt.phase !== "plan" || receipt.command !== "retirement-plan" || receipt.passed !== true ||
			receipt.run?.id !== String(artifact.run) || receipt.run.attempt !== String(artifact.attempt) ||
			!sha40.test(receipt.helmCommit ?? "") || !receipt.retirement?.plan || receipt.retirement.executorSha !== executorSha || receipt.retirement.originalPlan ||
			receipt.retirement.outcomes)
			throw new DeployError("RETIREMENT_PLAN_UNVERIFIED", "the reviewed Plan source or declaration differs");
		// The private environment commit is the confirmed Plan's; main's later changes follow the production path rule.
		if (receipt.helmCommit !== context.receipt.helmCommit) pinDeploymentCommit(context, receipt.helmCommit!);
		target = receipt.retirement.target;
		original = receipt.retirement.plan;
	}
	const helmCommit = context.receipt.helmCommit!;
	const path = "agent-infra/environments/prod/legacy-preflight-retirement.json";
	const installation = JSON.parse(capture(context, "git", ["--no-replace-objects", "-C", context.helm, "show", `${helmCommit}:${path}`], { secret: true }));
	const kube = (args: string[], input?: string) =>
		capture(context, "kubectl", ["--request-timeout=30s", ...args], { input, secret: true });
	const store = createPreflightAttemptStore(baselineKubectl(context));
	const expectedActor = `github:repo:AgoraIO-Extensions@${GITHUB_REPOSITORY_OWNER_ID}/agent-infra@${repositoryId}:environment:production`;
	const current = () => readLegacyRetirementPlan({ installation, target, workflowId: workflow.id, repositoryId, expectedActor }, kube, reader, store);
	const reasons = artifact ? [`legacy-preflight-receiver-retirement-${artifact.digest.slice(7)}`] : [];
	context.receipt.approval = { required: !!artifact, reasons, ...(context.phase === "apply" && { approved: true }) };
	if (context.phase === "plan") {
		const plan = await current();
		if (original && !isDeepStrictEqual(original, plan))
			throw new DeployError("RETIREMENT_PLAN_CHANGED", "live targets, identity or evidence differ from the reviewed Plan");
		context.receipt.retirement = { executorSha, plan, ...(target && { target }), ...(artifact && { originalPlan: artifact }) };
		output(context, "helm_commit", helmCommit ?? "");
		output(context, "apply", String(!!artifact));
		output(context, "approval_required", String(!!artifact));
		output(context, "approval_reasons", reasons.join(","));
		return;
	}
	if (!original || !artifact) throw new DeployError("RETIREMENT_PLAN_UNVERIFIED", "Apply needs the reviewed Plan");
	const outcomes: NonNullable<NonNullable<Receipt["retirement"]>["outcomes"]> = [];
	context.receipt.retirement = { executorSha, plan: original, ...(target && { target }), originalPlan: artifact, outcomes };
	await applyLegacyRetirement(original, current, kube, store, {
		run: String(artifact.run), attempt: String(artifact.attempt), executorSha, id: String(artifact.artifact), digest: artifact.digest,
	}, run.id, checkSource, outcomes);
}

async function plan(context: Context): Promise<void> {
	const { command } = context.inputs;
	context.receipt.revisionBefore = currentRevision(context);
	if (context.inputs.publicationForward) {
		await forwardProductionPublication(context);
		return;
	}
	if (context.inputs.publicationPrepare) {
		await preparePublicationAdministrator(context);
		return;
	}
	let reasons: string[] = [];
	if (context.inputs.resume) {
		await recoverPublication(context);
		return;
	}
	if (command === "status") {
		required(context, "status", ["status"]);
		const dedicated = context.lane?.helmHistoryNamespace === dedicatedHistoryNamespace;
		const history = readHistory(context, dedicated ? 100 : 10);
		if (dedicated && !history?.some(entry => entry.revision === context.selectedRevision && entry.status === "deployed"))
			throw new DeployError("DEPLOY_RELEASE_MOVED", "the selected production Helm revision is no longer deployed");
		context.receipt.history = history?.slice(-10);
		readImageCaches(context);
	}
	if (command === "diff" || command === "deploy") prepareEvaluationInput(context);
	const preflight = ["deploy","diff","verify"].includes(command) ? preparation(context) : undefined;
	if (command === "diff") {
		offlineCheck(context, "preflight-results");
		if (preflight?.ready) {
			context.receipt.changes = diffChanges(required(context, "diff", ["diff"]));
			offlineCheck(context, "diff");
		} else {
			prepareNetworkPolicyVerifier(context);
			gate(context, true);
		}
	}
	if (command === "verify") {
		if (!preflight?.ready) throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "deployed release lacks verified preflight results");
		required(context, "verify", ["verify"]);
	}
	if (command === "accept") await accept(context);
	if (command === "deploy") {
		if (preflight?.measurementTuples.length && context.receipt.preflight === "required")
			await recoverProductionMeasurements(context, preflight.measurementTuples);
		offlineCheck(context, "preflight-results");
		const reconcileOnly = context.receipt.preflightReconcileOnly;
		const history = reconcileOnly ? undefined : await historyReceiptVerifier(context, preflight!.manifest);
		const sessionRecovery = reconcileOnly ? undefined : await prepareDeploySessionRecovery(context, preflight!.manifest);
		reasons = gate(context,!preflight?.ready);
		if (preflight?.ready) {
			if (history || sessionRecovery) {
				const full = captureProductionDiff(context);
				history?.verify(full.rendered);
				sessionRecovery?.verify(full.rendered, preflight.snapshot());
				context.receipt.changes = diffChanges(full.output);
			} else {
				context.receipt.changes = diffChanges(required(context, "diff", ["diff"]));
			}
			offlineCheck(context, "diff");
		}
		if (history) output(context, "history_receipt_plan", history.binding);
	}
	if (command === "rollback") {
		await prepareRollback(context);
		required(context, "rollback check", ["rollback", String(context.inputs.revision), "--check"]);
		reasons = publicationRollback(context);
		context.receipt.history = readHistory(context, 10);
	}
	context.receipt.approval = planApproval(command, reasons);
	offlineCheck(context, "approval");
	output(context, "helm_commit", context.receipt.helmCommit ?? "");
	output(context, "apply", String(writes(command)));
	output(context, "approval_required", String(context.receipt.approval.required));
	output(context, "approval_reasons", context.receipt.approval.reasons.join(","));
}

/** The private rollback command permits deployed and superseded revisions among the last ten. */
function retainedBaselineHashes(context: Context): Set<string> {
	const hashes = new Set<string>();
	if (context.selectedRevision === 0) return hashes;
	const history = readHistory(context, 10);
	if (!history?.length) throw new DeployError("DEPLOY_HISTORY_UNREADABLE", "cannot preserve rollback baselines");
	const lane = context.lane!;
	for (const entry of history.filter(item => item.status === "deployed" || item.status === "superseded")) {
		const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(entry.revision), "-o", "json"], { secret: true }));
		const hash = values.deploymentRelease?.secretBaselineSha256;
		if (hash === undefined) continue;
		if (typeof hash !== "string" || !/^[a-f0-9]{64}$/u.test(hash)) throw new DeployError("DEPLOY_RELEASE_INVALID", "retained baseline digest is invalid");
		hashes.add(hash);
	}
	return hashes;
}

async function apply(context: Context): Promise<void> {
	const { command } = context.inputs;
	if (!writes(command)) throw new DeployError("DEPLOY_INPUT_INVALID", `${command} has no apply phase`);
	if (context.inputs.publicationForward) {
		context.receipt.revisionBefore = currentRevision(context);
		await forwardProductionPublication(context);
		return;
	}
	if (context.inputs.publicationPrepare) {
		context.receipt.revisionBefore = currentRevision(context);
		await preparePublicationAdministrator(context);
		return;
	}
	if (context.inputs.resume) {
		await recoverPublication(context);
		return;
	}
	const approved = context.env.APPROVAL_RESULT === "success";
	const plannedReasons = (context.env.PLANNED_REASONS ?? "").split(",").filter(Boolean);
	context.receipt.revisionBefore = currentRevision(context);
	let sessionRecovery: Awaited<ReturnType<typeof prepareDeploySessionRecovery>>;
	const admitWrite = (pending = false) => {
		if (command === "deploy") prepareRelease(context, context.lane!);
		const currentReasons = command === "deploy" ? gate(context, pending) : publicationRollback(context);
		sessionRecovery?.confirm();
		context.receipt.approval = { ...planApproval(command, currentReasons), approved };
		const refused = admissionError({ command, approved, plannedReasons, currentReasons });
		if (refused) throw new DeployError("DEPLOY_APPROVAL_REQUIRED", refused);
		if (command === "deploy") {
			const revision = context.selectedRevision!;
			const lane = context.lane!;
			const settled = revision === 0 ? JSON.parse(capture(context,"helm",["list","--all","--filter",`^${lane.release}$`,"-n",lane.helmHistoryNamespace,"-o","json"])) : readHistory(context,1);
			if (!Array.isArray(settled) || (revision === 0 ? settled.length !== 0 : settled.at(-1)?.revision !== revision || settled.at(-1)?.status !== "deployed"))
				throw new DeployError("DEPLOY_RELEASE_MOVED","Helm revision changed after the approval check; start a new run");
			if (context.tagPublication) {
				const release = context.tagPublication.release;
				const path = `repos/AgoraIO-Extensions/agent-infra/actions/workflows/publish-images.yml/runs?branch=${release.version}&event=push&status=success&per_page=1`;
				const current = JSON.parse(capture(context, "gh", ["api", path])).workflow_runs?.[0];
				if (current?.id !== release.source.releaseRun || current.head_sha !== release.source.sha || current.head_branch !== release.version || current.run_attempt !== release.source.attempt || current.conclusion !== "success")
					throw new DeployError("DEPLOY_RELEASE_MOVED","publication changed after the approval check; start a new run");
			}
		}
		confirmDeploymentMain(context);
		confirmEvaluationInput(context);
	};
	try {
		if (command === "rollback") {
			await prepareRollback(context);
			admitWrite();
			context.env.AGENT_INFRA_ROLLBACK_FROM = String(context.selectedRevision);
			required(context, "rollback", ["rollback", String(context.inputs.revision)]);
			await confirmSessionRecoveryReadback(context);
			if (context.receipt.approval?.reasons.includes("publication-channel-recovery")) {
				throw new DeployError("DEPLOY_PUBLICATION_CHANNEL_RECOVERY_REQUIRED", "rollback completed; restore and verify its publication channel in this change window");
			}
		} else {
			const approvalFile = join(mkdtempSync(join(context.work, "approval-")), "plan.json");
			writeFileSync(approvalFile, JSON.stringify({
				currentRevision: context.selectedRevision === 0 ? null : context.selectedRevision,
				approvalReasons: approved ? plannedReasons : [],
			}), { mode: 0o400, flag: "wx" });
			context.env.AGENT_INFRA_DEPLOY_APPROVAL_FILE = approvalFile;
			const verifiedPlan = readProductionMeasurementPlan(context, true);
			prepareEvaluationInput(context, verifiedPlan);
			const preflight = preparation(context);
			if (verifiedPlan?.preflightReconcileOnly) context.receipt.preflightReconcileOnly = true;
			const history = verifiedPlan?.preflightReconcileOnly ? undefined : await historyReceiptVerifier(context, preflight.manifest);
			sessionRecovery = verifiedPlan?.preflightReconcileOnly ? undefined : await prepareDeploySessionRecovery(context, preflight.manifest);
			// Reconcile the bound originals before any baseline write, even when Plan observed success.
			if (verifiedPlan?.preflightRecheckOriginal) context.receipt.preflightRecheckOriginal = true;
			if (!preflight.ready || verifiedPlan?.preflightRecheckOriginal || verifiedPlan?.preflightReconcileOnly) {
				admitWrite(true);
				await bindProductionMeasurement(context, preflight.measurementTuples, verifiedPlan);
				if (verifiedPlan?.preflightReconcileOnly)
					throw new DeployError("DEPLOY_PREFLIGHT_RECONCILE_ONLY", "deployment is outside this recovery Plan");
			}
			let fullManifest: string | undefined;
			const diff = (snapshot?: ResultSnapshot) => {
				if (history || sessionRecovery) {
					const full = captureProductionDiff(context);
					history?.verify(full.rendered);
					if (sessionRecovery) sessionRecovery.verify(full.rendered, snapshot ?? preflight.snapshot());
					fullManifest = full.rendered;
					context.receipt.changes = diffChanges(full.output);
				} else {
					context.receipt.changes = diffChanges(required(context, "diff", ["diff"]));
				}
			};
			const baseline = syncSecretBaseline(join(context.helm, "agent-infra", ".secrets", "prod"), secretNamespace,
				baselineKubectl(context), () => retainedBaselineHashes(context),
				() => {
					if (preflight.ready) diff();
					admitWrite(!preflight.ready);
				},
				(receipt) => { context.receipt.secretBaseline = receipt; });
			const beforeWrite = (pending = false) => {
				admitWrite(pending);
				baseline.confirm();
			};
			preflight.finish(() => beforeWrite(true));
			const measured = context.receipt.preflight === "measured";
			// Fresh measurements supply evidence for preparing the publication checked by the full gate.
			const resultPublished = await preflight.publish(diff, () => beforeWrite(measured));
			if (history) {
				if (!fullManifest) throw invalidHistoryReceipt();
				const current = history.verify(fullManifest);
				beforeWrite();
				try {
					current.create?.();
				} catch {
					throw new DeployError("DEPLOY_HISTORY_RECEIPT_WRITE_FAILED", "immutable historical receipt ConfigMap was not confirmed");
				}
			} else if (measured || resultPublished) {
				beforeWrite();
			}
			const releaseFile = context.env.AGENT_INFRA_RELEASE_FILE!;
			const release = JSON.parse(readFileSync(releaseFile, "utf8"));
			writeFileSync(releaseFile, JSON.stringify({ ...release, secretBaselineSha256: baseline.sha256, secretBaselineReleaseScoped: preflight.releaseScoped, environmentCommit: context.receipt.helmCommit }), { mode: 0o600 });
			required(context, "deploy", ["deploy"]);
			readImageCaches(context);
			required(context, "verify", ["verify"]);
			context.receipt.revisionAfter = deployedReleaseRevision(context);
		}
	} catch (error) {
		try {
			context.receipt.revisionAfter = currentRevision(context);
		} catch {
			appendFileSync(context.log, "\nFinal production Helm revision readback also failed.\n");
		}
		if (context.receipt.sessionRecovery && context.receipt.steps.some(step => step.name === (command === "rollback" ? "rollback" : "deploy")))
			await confirmSessionRecoveryReadback(context, false);
		throw error;
	}
	context.receipt.revisionAfter ??= currentRevision(context);
}

async function confirmSessionRecoveryReadback(context: Context, requireRestored = true) {
	const recovery = context.receipt.sessionRecovery;
	if (!recovery) return;
	try {
		const latest = readHistory(context, 1)?.at(-1);
		if (latest?.status === "deployed") {
			const deployed = releaseManifest(context, latest.revision);
			const namespace = context.lane!.namespace;
			const { confirmLiveSdkSessionRecovery } = await import("./session-compute-recovery.ts");
			if (createHash("sha256").update(deployed).digest("hex") === recovery.manifestSha256) {
				confirmLiveSdkSessionRecovery(deployed, namespace, args =>
					capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true }));
				recovery.restored = true;
			} else recovery.restored = false;
		}
	} catch { /* An unreadable target stays unconfirmed. */ }
	if (requireRestored && recovery.restored !== true)
		throw new DeployError("DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN", "Helm did not confirm the planned recovery manifest");
}

function output(context: Context, name: string, value: string): void {
	if (!/^[\w.,:-]*$/u.test(value)) throw new DeployError("DEPLOY_OUTPUT_INVALID", `output ${name} has unexpected characters`);
	if (context.env.GITHUB_OUTPUT) appendFileSync(context.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/** Keeps the command output in the cluster, readable with the operator kubeconfig; prunes old logs. */
async function storeLog(context: Context, prune = true): Promise<void> {
	const run = context.receipt.run;
	if (!run || !context.initialLogNamespace) return;
	const name = `deploy-log-${run.id}-${run.attempt}-${context.phase}`;
	let target = context.initialLogNamespace;
	try {
		const dedicatedIdentity = context.env.PRODUCTION_DEPLOY_IDENTITY === "service-account";
		target = resolveLogNamespace(context);
		// A Secret holds at most 1 MiB; keep the tail of the output that fits.
		const full = readFileSync(context.log);
		let compressed = gzipSync(full);
		for (let keep = 2 * 1024 * 1024; compressed.length > 700 * 1024 && keep >= 64 * 1024; keep /= 2)
			compressed = gzipSync(full.subarray(Math.max(0, full.length - keep)));
		const manifest = {
			apiVersion: "v1", kind: "Secret", type: "Opaque",
			metadata: { name, namespace: target, labels: { "agent-infra.agora.io/deploy-log": "true" } },
			data: { "output.log.gz": compressed.toString("base64") },
		};
		capture(context, "kubectl", ["--request-timeout=30s", "apply", "--server-side", "--field-manager=deploy-executor", "-f", "-"], { input: JSON.stringify(manifest) });
		context.receipt.log = name;
		context.receipt.logNamespace = target;
		if (!prune || !usesProductionWriteQueue(context.inputs.command, context.env.GITHUB_REF)) return;
		const locations = target === logNamespace && !dedicatedIdentity ? [target, secretNamespace] : [target];
		const logs = locations.flatMap(namespace => {
			const output = capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, "get", "secrets", "-l", "agent-infra.agora.io/deploy-log=true",
				"--no-headers", "-o", "custom-columns=CREATED:.metadata.creationTimestamp,NAME:.metadata.name,UID:.metadata.uid,VERSION:.metadata.resourceVersion"]);
			return output.trim().split("\n").flatMap(line => {
				const [created, log, uid, resourceVersion] = line.trim().split(/\s+/u);
				return /^deploy-log-\d+-\d+-(?:plan|apply)$/u.test(log) && uid && resourceVersion ? [{ created, log, namespace, uid, resourceVersion }] : [];
			});
		});
		if (logs.length <= keptLogs) return;
		// The shared write queue serializes deletion with cutover recording a first reference.
		// An unavailable ledger leaves every candidate intact.
		const pending = await createPreflightAttemptStore(baselineKubectl(context)).unresolvedRunRefs();
		const protectedLogs = new Set(pending.map(({ run, attempt }) => `deploy-log-${run}-${attempt}-apply`));
		logs.sort((a, b) => b.created.localeCompare(a.created) || b.log.localeCompare(a.log));
		const ordinary = logs.filter(old => (old.namespace !== target || old.log !== name) &&
			!protectedLogs.has(old.log) && !context.originalPreflightLogs?.has(`${old.namespace}/${old.log}/${old.uid}`));
		const ordinaryLimit = Math.max(0, keptLogs - (logs.length - ordinary.length));
		let incomplete = false;
		for (const old of ordinary.slice(ordinaryLimit)) {
			const path = `/api/v1/namespaces/${old.namespace}/secrets/${old.log}`;
			const preconditions = { uid: old.uid, resourceVersion: old.resourceVersion };
			try {
				capture(context, "kubectl", ["--request-timeout=30s", "delete", "--raw", path, "-f", "-"], {
					input: JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions }),
				});
			} catch { incomplete = true; }
		}
		if (incomplete) console.log("command output stored; log retention incomplete");
	} catch (error) {
		const unavailable = error instanceof DeployError && error.code === "DEPLOY_LOG_STORAGE_UNAVAILABLE";
		if (unavailable || (!context.receipt.log && target === logNamespace)) {
			const message = unavailable ? error.message : "DEPLOY_LOG_STORAGE_UNAVAILABLE: dedicated run log write was not confirmed";
			context.receipt.passed = false;
			context.receipt.error ??= message;
			console.error(message);
			return;
		}
		console.log(context.receipt.log ? "command output stored; log retention incomplete" : "command output could not be stored in the cluster");
	}
}

function agentVolumePublicReceipt(command: string, receipt: Receipt) {
	const phase = receipt.phase === "apply" ? "apply" :
		command === "agent-volume-status" ? "status" : command === "agent-volume-apply" ? "apply-preflight" : "plan";
	const result = receipt.passed ? "completed" : receipt.agentVolumeReclamation ? "incomplete" : "refused";
	return { stage: `${phase}-${result}`, ...receipt.agentVolumeReclamation };
}

function agentVolumeSummary(receipt: ReturnType<typeof agentVolumePublicReceipt>) {
	const lines = [`## Agent volume reclamation: ${receipt.stage}`];
	if (receipt.counts) lines.push("",
		`- Approved list SHA-256: ${receipt.approvedSha256}`,
		`- Retention policy SHA-256: ${receipt.policySha256}`,
		`- Plan SHA-256: ${receipt.planSha256}`,
		`- Counts: ${Object.entries(receipt.counts).map(([outcome, count]) => `${outcome}: ${count}`).join(", ")}`);
	return lines.join("\n") + "\n";
}

export async function main(phase: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
	const temp = env.RUNNER_TEMP ?? "";
	const command = env.DEPLOY_COMMAND ?? "";
	const volumeRun = agentVolumeCommand(command);
	if (phase !== "plan" && phase !== "apply") throw new Error("usage: production-deploy.ts <plan|apply>");
	if (!temp.startsWith("/")) throw new Error("RUNNER_TEMP must be an absolute path");
	const work = resolve(temp, "deploy-executor");
	mkdirSync(work, { recursive: true, mode: 0o700 });
	const receipt: Receipt = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		phase,
		...(env.GITHUB_RUN_ID && /^\d+$/u.test(env.GITHUB_RUN_ID) ? { run: { id: env.GITHUB_RUN_ID, attempt: /^\d+$/u.test(env.GITHUB_RUN_ATTEMPT ?? "") ? (env.GITHUB_RUN_ATTEMPT as string) : "1" } } : {}),
		steps: [],
	};
	const context: Context = {
		inputs: { command: "status" },
		phase,
		work,
		log: join(work, "output.log"),
		receipt,
		// CUTOVER=1: the lane already serves its production hosts; deploy.sh still refuses to move them.
		// deploy.sh writes its internal registry check here (diff, deploy); step() moves it into the receipt.
		env: { ...env, CUTOVER: "1", ASSUME_YES: "1", AGENT_INFRA_STATE_DIR: join(work, "state"), AGENT_INFRA_IMAGE_CHECK_OUTPUT: join(work, "image-check.json") },
		helm: join(work, "helm"),
		source: join(work, "source"),
	};
	writeFileSync(context.log, "", { mode: 0o600 });
	// Only the kubeconfig generated and bound by this invocation can authorize cluster logging.
	delete context.env.KUBECONFIG;
	delete context.env.AGENT_INFRA_KUBECONFIG;
	delete context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE;
	delete context.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE;
	// The chart and release receipt come only from this run.
	delete context.env.AGENT_INFRA_CHART_DIR;
	delete context.env.AGENT_INFRA_RELEASE_FILE;
	let handedOff = false;
	try {
		context.inputs = parseInputs(env);
		receipt.command = context.inputs.command;
		const delegated = env.AGENT_INFRA_DISPATCH_SHA !== undefined;
		if (delegated && (!usesAppExecutor(context.inputs.command) || !sha40.test(env.AGENT_INFRA_DISPATCH_SHA ?? "") || !sha40.test(env.GITHUB_SHA ?? "")))
			throw new DeployError("DEPLOY_EXECUTOR_SOURCE_INVALID", "only deploy, diff, verify and accept run from an App source executor");
		recordExecutor(context, delegated ? "app-source" : "dispatch");
		// Outputs of a run that may move to the App source executor wait until this process keeps the run.
		if (usesAppExecutor(context.inputs.command) && !delegated && context.env.GITHUB_OUTPUT) {
			const buffer = join(work, "dispatch-output");
			writeFileSync(buffer, "", { mode: 0o600 });
			context.dispatchOutput = { buffer, target: context.env.GITHUB_OUTPUT };
			context.env.GITHUB_OUTPUT = buffer;
		}
		if (agentVolumeCommand(context.inputs.command)) requireAgentVolumeExecutor(context.env);
		connect(context);
		if (context.appExecutor) {
			const status = await runAppSourceExecutor(context, phase, env);
			if (status === undefined) throw new DeployError("DEPLOY_EXECUTOR_FAILED", "the App source executor wrote no receipt");
			handedOff = true;
			return status;
		}
		flushDispatchOutput(context);
		bindPlannedExecutor(context);
		if (agentVolumeCommand(context.inputs.command)) await reclaimAgentVolumes(context);
		else if (retirementCommand(context.inputs.command)) await legacyReceiverRetirement(context);
		else if (phase === "plan") await plan(context);
		else await apply(context);
		receipt.passed = true;
	} catch (error) {
		receipt.passed = false;
		const safeRefusal = error instanceof Error && (error.message.startsWith("PRODUCTION_PUBLICATION_FORWARD_REFUSED: ") ||
			(retirementCommand(context.inputs.command) && /^(RETIREMENT_|PREFLIGHT_)[A-Z_]+$/u.test(error.message)));
		receipt.error = volumeRun
			? (error instanceof Error && /^AGENT_VOLUME_[A-Z_]+$/u.test(error.message) ? error.message : "AGENT_VOLUME_OPERATION_FAILED")
			: (error instanceof DeployError || safeRefusal ? error.message : (retirementCommand(context.inputs.command) ? "RETIREMENT_EVIDENCE_UNAVAILABLE: protected input or readback failed" : "DEPLOY_FAILED: unexpected error; see the command output Secret")).slice(0, 500);
		if (!volumeRun) appendFileSync(context.log, `\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
		console.error(receipt.error);
	} finally {
		for (const file of Object.values(networkEvidenceFiles)) rmSync(join(work, file), { force: true });
		if (!handedOff) {
			flushDispatchOutput(context);
			if (!volumeRun) await storeLog(context);
			const publicReceipt = volumeRun ? agentVolumePublicReceipt(command, receipt) : receipt;
			writeFileSync(join(temp, "deploy-receipt.json"), `${JSON.stringify(publicReceipt, null, 2)}\n`, { mode: 0o600 });
			if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, volumeRun
				? agentVolumeSummary(agentVolumePublicReceipt(command, receipt))
				: summaryMarkdown(receipt));
		}
	}
	return receipt.passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		process.exitCode = await main(process.argv[2] ?? "");
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
