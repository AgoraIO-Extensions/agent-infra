import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { kubernetesRunnerCaFile, oidcKubeconfig } from "./github-oidc-credential.ts";
import { composeAppChart, dispatchSha, loadAppSourceModule, loadAppSourceScripts, requireAppSourceChart } from "./app-executor.ts";
import { resolveProductionPreflightSource } from "./production-preflight-source.ts";
import { exportSnapshot, pack, parseStatus, preflightCapacityInputSha256, profileKey, readMountedInputs, restore, snapshotAdoptionKeys, unpack, type ResultSnapshot } from "./preflight-results.ts";
import { createPreflightAttemptStore, measurementAttemptLimit, measurementTupleKey, preflightResultByteLimit, productionMeasurementAuthorizationRevision, type MeasurementTuple, type RecoveryPreflightStore } from "./preflight-attempts.ts";
import { readRecoveryPreflightStore, recoveryResultPatch, verifyPreparedRecoveryResults, verifyRecoveryMeasurementChanges, verifyRecoveryResultCommit } from "./production-baseline-preflight.ts";
import { deploymentRepositoryHistory } from "./deployment-repository-history.ts";
import { deploymentRepositoryLayout } from "./deployment-repository-layout.ts";
import { deployDiff, deployPendingDiff, deployReadyGate, prepareDeployWrite, runDeployPreflight } from "./deploy-diff.ts";
import { deployOrdinaryWrite } from "./deploy-ordinary-write.ts";
import { bootstrapRegistryPull } from "./registry-bootstrap.ts";
import { runProductionSingleAgent } from "./production-single-agent.ts";
import { deployStatus } from "./deploy-status.ts";
import { readVerifyManifest, verifyWorkerReadback } from "./deploy-verify.ts";
import { deployRollback, RollbackError } from "./deploy-rollback.ts";
import { readProtected, readRegular } from "./single-agent-input.ts";
import type { CachePreparationReceipt } from "./production-image-cache.ts";
import { adoptedProductionRelease, productionAdoptionHistoryLimit, type FailedApply, type ProductionAdoption } from "./production-adoption.ts";
import { productionPreflightProtocolVersion, reclaimStalePreflightPods, type PreflightToolSource } from "./production-template-measurement.ts";
import { detachArtifactEnvironment, openArtifactEnvironment } from "./production-action/artifact-environment.ts";
import { type BaselineReceipt, baselineFiles, confirmAdoptedCurrentSecretBaseline, readBaselineFile, restoreSecretBaseline, syncSecretBaseline } from "./secret-baseline.ts";
import { deriveImageBindings, releaseImageDigests } from "./release-image-bindings.ts";
import { acceptanceResultStage } from "./task-acceptance-readback.ts";
import { selectPublicationIds } from "./release-publication-ids.ts";
import { deriveRetainedTemplateReleases, retainedRecordName, writeRetainedTemplateReleases } from "./retained-template-releases.ts";
import type { RetainedSdkOriginals, SdkMeasurementInstallation } from "./retained-sdk-capacity.ts";
import { stepErrorCodes, stepFailureText } from "./step-error-codes.ts";
import { planFromPublication, validatePublicationRun } from "../release/image-mirror.ts";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import { releaseInputs } from "../release/release-candidate.mjs";
import { historicalActionsLists, historicalBaselineWindow, historicalProductionBaseline,
	readBaselineClaimRequest } from "../release/production-baseline-history.ts";
import { readProductionBaselineAudit, type AuditTarget } from "./production-baseline-audit.ts";
import { readProductionReplicaIdentity } from "./ordinary-production-readback.ts";
import { HistoricalReadbackUnavailable } from "./historical-ordinary-readback-records.ts";
import { readHistoricalOrdinaryReadbackRecords } from "./historical-ordinary-readback-source.ts";
import { baselineApproval, baselineContent, baselineDigest, baselineObject, confirmBaselineAuditRead, historicalBaselineApplies, historicalResultWriteBoundary, historicalSuccessfulApplyCommands,
	readBaselineConsumption, runProtectedBaselineConfirmation, type HistoricalLog,
	type BaselineObject, type BaselinePlan, type BaselineSnapshot } from "./production-baseline-confirmation.ts";
import { originalPublicationRun, requireOriginalImages, restorePublicationPlan, type PublicationObservation } from "./production-publication-resume.ts";
import { legacyProductionEvaluationMaterial, productionEvaluationReference, parseProductionEnvironmentValues, productionPublicationWorkerValues, readProductionEvaluationInput, readProductionPublicationSettings, requireProductionEvaluationEnvironmentValues, requireProductionEvaluationRender,
	requireStagedProductionEvaluation, type ProductionEvaluationReceipt, type ProductionEvaluationReference } from "./production-evaluation-input.ts";
import { privateBytesSync } from "./private-input.ts";
import { pendingOrdinaryProductionReadbackEnabled } from "./production-pending-render.ts";
import { productionRenderInputSha256, productionValuesMode, selectProductionValuesProtocol } from "./production-render-protocol.ts";
import { adoptionKeys } from "./preflight-results.ts";
import { renderSelectedProductionValues } from "./production-render-values.ts";
import { namespace as receiverNamespace } from "./external-service-acceptance/objects.ts";
import {
	checkReceiverPermissions,
	productionDeployServiceAccount,
	receiverPermissionCommand,
	type ReceiverPermissionReceipt,
} from "./production-receiver-permissions.ts";

// In-cluster deploy executor of the production lane (workflow Spec §10.3). It runs on an ephemeral ACK
// runner. The job authenticates to the API server with its GitHub OIDC token and reads the
// deployment repository key and acceptance accounts from a cluster Secret; nothing comes from
// GitHub Secrets. Deploy planning reads the release. Standalone acceptance exercises its designated test Agents.
// Every command runs this dispatch commit's orchestration; deploy, diff, verify and accept load only the chart, and
// deploy, diff and verify the template preflight rendering and validation modules, from the App source
// (workflow Spec §10.3 「源码传输」).
//
// Workflow logs, the Summary and artifacts of this public repository are public. Command output
// (manifests, diffs, Pod and node addresses, internal hosts) therefore goes to a log Secret in the
// deployer namespace; GitHub only gets the receipt: release provenance, counts, outcomes and changed baseline paths and hashes.
//
//   node deploy/ack/production-deploy.ts <plan|apply>

export const commands = ["status", "diff", "deploy", "verify", "accept", "rollback", receiverPermissionCommand] as const;
export { deploymentRepositoryLayout };
export type Command = (typeof commands)[number];
export type Phase = "plan" | "apply";
type SdkWritePhase = "compatibility" | "enabled";
export type Inputs = { command: Command; helmCommit?: string; revision?: number; version?: string; sdkWritePhase?: SdkWritePhase; sdkWriteBaselineRevision?: number; resume?: { run: number; attempt: number }; baselineObservation?: boolean; baselineConfirmation?: AuditTarget & { verifyRun: string; sourceSha: string }; baselineStatus?: AuditTarget & { run: string } };
export type Step = { name: string; exitCode: number; seconds: number; errorCodes?: string[]; stageCode?: StageCode };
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
	executor?: { dispatchSha: string; sha: string; relation: "dispatch" };
	// App source modules this run actually loaded from sourceSha (workflow Spec §10.3 「源码传输」).
	appModules?: string[];
	helmCommit?: string;
	deploymentRepositoryLayout?: string[];
	sourceSha?: string;
	version?: string;
	publication?: { runId: number; attempt: number };
	revisionBefore?: number;
	revisionAfter?: number;
	productionAdoption?: ProductionAdoption;
	baselineSnapshot?: BaselineSnapshot;
	baselinePlan?: BaselinePlan;
	baselineClaimRequest?: string;
	baselineConsumption?: { state: "consumed" | "rejected" | "unknown"; marker?: string; auditId?: string };
	failedApply?: FailedApply;
	history?: Array<{ revision: number; status: string; updated: string }>;
	changes?: string[];
	secretBaseline?: BaselineReceipt;
	// Present only when this run derived the release's image bindings (workflow Spec §10.3).
	imageBindings?: { baseRevision: number; baseSourceSha: string; sha256: string; rows: { api: number; worker: number } };
	// Present only when this run appended retained template releases (workflow Spec §10.3).
	retainedTemplates?: { baseRevision: number; releases: string[]; sha256: string };
	// Present when the executor selected the standard template publication IDs (workflow Spec §10.3.3).
	templatePublication?: { publicationIds: Record<string, string>; changed: string[] };
	evaluationStorageInput?: ProductionEvaluationReceipt;
	// Standalone Verify only. Read from the adopted Helm revision and confirmed
	// against the running API and Worker before publishing a staged result.
	sdkSessionWrite?: {
		revision: number;
		phase: SdkWritePhase | "legacy";
		dualAdmission: boolean;
		sessionCompute?: "eci" | "acs";
		installationSha256?: string;
		sdkDigest: string;
		workerDigest: string;
	};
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
	preflightTool?: PreflightToolSource;
	// Preflight Pods earlier runs left behind, reclaimed before this run measures (engineering Spec item 3).
	preflightPodReclaim?: { deleted: number; failed: number } | "unavailable";
	recovery?: {
		original: { run: number; attempt: number; executor: string; helmCommit: string; artifacts: Array<{ id: number; digest: string }> };
		helm: ReturnType<typeof restorePublicationPlan>["helm"];
		measurement: ReturnType<typeof restorePublicationPlan>["measurement"];
		publications: PublicationObservation[];
		verify?: "not-run" | "passed" | "failed";
	};
	images?: ImageCheck;
	imageCaches?: ImageCaches;
	imageCachePreparation?: CachePreparationReceipt;
	receiverPermissions?: ReceiverPermissionReceipt;
	log?: string;
	logNamespace?: string;
	steps: Step[];
	passed?: boolean;
	error?: string;
};

const deployStages = {
	"dispatch inputs": "DEPLOY_STAGE_INPUT",
	"executor binding": "DEPLOY_STAGE_EXECUTOR",
	"cluster connection": "DEPLOY_STAGE_CONNECTION",
	"deployment repository": "DEPLOY_STAGE_REPOSITORY",
	"release selection": "DEPLOY_STAGE_RELEASE",
	"App source": "DEPLOY_STAGE_APP_SOURCE",
	"render inputs": "DEPLOY_STAGE_RENDER_INPUTS",
	"preflight-manifest": "DEPLOY_STAGE_RENDER",
	"image cache selection": "DEPLOY_STAGE_IMAGE_CACHE",
	"preflight results": "DEPLOY_STAGE_PREFLIGHT_RESULTS",
	"preflight measurement": "DEPLOY_STAGE_MEASUREMENT",
	"template preflight": "DEPLOY_STAGE_TEMPLATE_PREFLIGHT",
	"retained capacity preflight": "DEPLOY_STAGE_RETAINED_PREFLIGHT",
	"recovery evidence": "DEPLOY_STAGE_RECOVERY_EVIDENCE",
	gate: "DEPLOY_STAGE_GATE",
	diff: "DEPLOY_STAGE_DIFF",
	approval: "DEPLOY_STAGE_APPROVAL",
	"Secret baseline": "DEPLOY_STAGE_BASELINE",
	"result publication": "DEPLOY_STAGE_RESULT_PUBLISH",
	deploy: "DEPLOY_STAGE_UPGRADE",
	verify: "DEPLOY_STAGE_VERIFY",
	"recovery deployment readback": "DEPLOY_STAGE_VERIFY",
	"revision readback": "DEPLOY_STAGE_REVISION",
	"publication resume": "DEPLOY_STAGE_PUBLICATION_RESUME",
	"log storage": "DEPLOY_STAGE_LOG_STORAGE",
	"acceptance inputs": "ACCEPT_STAGE_INPUT",
	"acceptance release": "ACCEPT_STAGE_RELEASE",
	accept: "ACCEPT_STAGE_COMMAND",
	"acceptance receipt": "ACCEPT_STAGE_RECEIPT",
} as const;
type StageName = keyof typeof deployStages;
type StageCode = (typeof deployStages)[StageName] | NonNullable<ReturnType<typeof acceptanceResultStage>>;
type Stage = { name: StageName; code: StageCode; started: number; firstStep: number };

const repository = "https://github.com/AgoraIO-Extensions/agent-infra";
const productionNamespace = "agent-infra";
const dedicatedHistoryNamespace = "agent-infra-helm-history";
const secretNamespace = "agent-infra-deployer";
const logNamespace = "agent-infra-deploy-logs";
const secretName = "production-deployer";
// Mounted from the kube-root-ca.crt ConfigMap by the runner Pod template.
const caFile = kubernetesRunnerCaFile;
const sha40 = /^[0-9a-f]{40}$/u;
const keptLogs = 30;
// The dispatch commit's generic chart. Rollback's publication check uses it; deploy, diff, verify and accept
// render the App source chart composed beside this chart's deploy/ack entries.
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
	const revision = env.DEPLOY_REVISION ?? "";
	const version = env.DEPLOY_VERSION ?? "";
	const sdkWritePhase = env.DEPLOY_SDK_SESSION_WRITE_PHASE || "unchanged";
	const recovery = env.DEPLOY_RESUME ?? "";
	const baseline = env.DEPLOY_BASELINE_CONFIRMATION ?? "";
	const baselineObservation = baseline === "observe" && command === "verify";
	const confirmation = /^([1-9][0-9]{0,14}):(c[0-9a-f]{32}):([a-z0-9-]{2,32}):([0-9a-f]{40})$/u.exec(baseline);
	const baselineStatus = command === "status" && /^status:([1-9][0-9]{0,14}):(c[0-9a-f]{32}):([a-z0-9-]{2,32})$/u.exec(baseline);
	if (baseline && !baselineObservation && !baselineStatus && (!confirmation || command !== "deploy" || recovery || !version))
		throw new DeployError("DEPLOY_INPUT_INVALID", "baseline confirmation requires the designated independent Verify, audit target and a pinned deploy version");
	if (command === receiverPermissionCommand && helmCommit)
		throw new DeployError("DEPLOY_INPUT_INVALID", "receiver permission check accepts no deployment overrides");
	const resume = /^([1-9]\d{0,14})\/([1-9]\d{0,5})$/u.exec(recovery);
	if (recovery && (!resume || command !== "deploy" || helmCommit || version || revision))
		throw new DeployError("DEPLOY_INPUT_INVALID", "resume requires deploy and the original run/attempt, with no target overrides");
	if (version && (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version) || !["diff", "deploy", "verify"].includes(command)))
		throw new DeployError("DEPLOY_INPUT_INVALID", "version must be vX.Y.Z and is only for diff, deploy or verify");
	if (sdkWritePhase !== "unchanged" &&
		((sdkWritePhase !== "compatibility" && sdkWritePhase !== "enabled") || !["deploy", "diff"].includes(command) || recovery))
		throw new DeployError("DEPLOY_INPUT_INVALID", "sdk_session_write_phase is only for deploy or diff with an explicit transition");
	if (command === "rollback" && !/^[1-9]\d{0,8}$/u.test(revision))
		throw new DeployError("DEPLOY_INPUT_INVALID", "rollback needs revision, a positive Helm revision number");
	const stagedDeploy = command === "deploy" && sdkWritePhase !== "unchanged";
	if (command !== "rollback" && revision !== "" && (!stagedDeploy || !/^[1-9]\d{0,8}$/u.test(revision)))
		throw new DeployError("DEPLOY_INPUT_INVALID", "revision is only for rollback or to pin a staged deploy's baseline");
	return {
		command: command as Command,
		...(helmCommit ? { helmCommit } : {}),
		...(version ? { version } : {}),
		...(baselineObservation && { baselineObservation: true }),
		...(baselineStatus && { baselineStatus: { run: baselineStatus[1]!, cluster: baselineStatus[2]!, region: baselineStatus[3]! } }),
		...(confirmation && { baselineConfirmation: { verifyRun: confirmation[1]!, cluster: confirmation[2]!, region: confirmation[3]!, sourceSha: confirmation[4]! } }),
		...(sdkWritePhase === "unchanged" ? {} : { sdkWritePhase }),
		...(resume ? { resume: { run: Number(resume[1]), attempt: Number(resume[2]) } } : {}),
		...(command === "rollback" ? { revision: Number(revision) } : {}),
		...(stagedDeploy && revision ? { sdkWriteBaselineRevision: Number(revision) } : {}),
	};
}

/** Commands that write the cluster run again in the apply job, after the approval decision. */
export const writes = (command: Command) => command === "deploy" || command === "rollback";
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

export const usesAppSource = (command: Command) => command === "deploy" || command === "diff" || command === "verify" || command === "accept";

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
	return oidcKubeconfig(audience, credentialScript, ca, node, identity === "service-account" ? productionDeployServiceAccount : undefined);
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

const markdownPath = (path: string) => path.replace(/[^a-zA-Z0-9./ _-]/gu, (char) => `&#${char.codePointAt(0)};`);
export function summaryMarkdown(receipt: Receipt): string {
	const lines = [
		`## Production ${receipt.phase}: ${receipt.command ?? "unknown"} ${receipt.passed ? "passed" : "failed"}`,
		"",
		"| Field | Value |",
		"| --- | --- |",
		`| Helm deployment repository commit | ${receipt.helmCommit ?? "unknown"} |`,
		`| Version | ${receipt.version ?? (receipt.publication ? "current (legacy receipt)" : "unknown")} |`,
		`| App source SHA | ${receipt.sourceSha ?? "unknown"} |`,
		...(receipt.appModules ? [`| App source modules | ${receipt.appModules.join(", ")} |`] : []),
		`| Helm revision | ${receipt.revisionBefore ?? "unknown"}${receipt.revisionAfter !== undefined ? ` → ${receipt.revisionAfter}` : ""} |`,
	];
	if (receipt.executor) lines.push(`| Dispatch commit | ${receipt.executor.dispatchSha} |`);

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
	if (receipt.templatePublication) {
		const { publicationIds, changed } = receipt.templatePublication;
		const entries = Object.entries(publicationIds).map(([template, id]) => `${template} ${id}${changed.includes(template) ? " (new)" : ""}`);
		lines.push(`| Template publication | ${entries.join(", ")} |`);
	}
	if (receipt.images) {
		const counts = Object.entries(receipt.images.counts).map(([status, count]) => `${count} ${status}`).join(", ");
		const failed = receipt.images.images.filter((image) => image.status !== "present").map((image) => `${image.status} ${image.name}@${image.digest}`);
		lines.push(`| Internal registry | ${receipt.images.passed ? "passed" : "failed"}: ${receipt.images.checked} digests (${counts})${failed.length ? `<br>${failed.join("<br>")}` : ""} |`);
	}
	if (receipt.imageCachePreparation) {
		const { baseRevision, mode, manifest, history } = receipt.imageCachePreparation;
		lines.push(`| ImageCache baseline | revision ${baseRevision}, ${mode} |`);
		lines.push(`| ImageCache manifest | ${manifest === "unknown" ? manifest : `+${manifest.added}, -${manifest.removed}, ${manifest.changed} changed, ${manifest.unchanged} unchanged`} |`);
		lines.push(`| ImageCache history | ${history === "unknown" ? history : `${history.retained} retained, ${history.notPrewarmed} not prewarmed`} |`);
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
	if (receipt.sessionRecovery) {
		const { revision, writes, restored } = receipt.sessionRecovery;
		lines.push(`| Session recovery target | revision ${revision}, ${writes.length} bound objects |`);
		if (receipt.phase === "apply" && (receipt.command === "rollback" || !receipt.passed))
			lines.push(`| Session recovery readback | ${restored === undefined ? "unconfirmed" : restored ? "restored" : "different revision"} |`);
	}
	for (const entry of receipt.history ?? []) lines.push(`| Revision ${entry.revision} | ${entry.status} ${entry.updated} |`);
	for (const step of receipt.steps)
		lines.push(`| Step ${step.name} | exit ${step.exitCode}, ${step.seconds}s${step.exitCode !== 0 && step.errorCodes ? `; ${stepFailureText(step.errorCodes, step.stageCode)}` : ""} |`);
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
	if (receipt.preflight) lines.push(`| Template preflight | ${receipt.preflight === "required" ? "required; final diff follows measurement" : receipt.preflight} |`);
	if (receipt.preflightPodReclaim) lines.push(`| Stale preflight Pods | ${receipt.preflightPodReclaim === "unavailable" ? "unavailable"
		: `deleted ${receipt.preflightPodReclaim.deleted}, failed ${receipt.preflightPodReclaim.failed}`} |`);
	if (receipt.receiverPermissions) {
		const { namespace, namespaceUid, tree, identities } = receipt.receiverPermissions;
		lines.push(`| Receiver namespace | ${namespace} (${namespaceUid ?? "unverified"}) |`);
		if (tree) lines.push(`| Executor source tree | ${tree} |`);
		for (const identity of identities) {
			const counts = Object.entries(Object.groupBy(identity.operations, row => row.outcome))
				.map(([outcome, rows]) => `${rows?.length} ${outcome}`).join(", ");
			lines.push(`| ${identity.mode} | ${identity.verified ? "identity verified" : "identity unverified"}, ${counts} |`);
		}
	}
	if (receipt.log) lines.push(`| Command output | Secret ${receipt.logNamespace ?? secretNamespace}/${receipt.log} |`);
	if (receipt.error) lines.push(`| Error | ${receipt.error.replaceAll("|", "\\|")} |`);
	return `${lines.join("\n")}\n`;
}

type ProductionLane = { release: string; namespace: string; helmHistoryNamespace: string };

type Context = {
	diagnostics: { enabled: boolean; stage?: Stage };
	inputs: Inputs;
	phase: Phase;
	work: string;
	log: string;
	receipt: Receipt;
	env: NodeJS.ProcessEnv;
	artifactEnvironment?: NodeJS.ProcessEnv;
	recoveryMeasurementProof?: RecoveryMeasurementProof;
	helm: string;
	source: string;
	selectedRevision?: number;
	// A failed revision that carries the deployed manifest, adopted as the deploy base (#5590).
	adoptedFailedRevision?: number;
	liveCapacityHash?: string;
	legacyCapacityHash?: string;
	liveSource?: string;
	livePreflightArchive?: string;
	liveBaselineHash?: string;
	liveBaselineScoped?: boolean;
	liveEnvironmentCommit?: string;
	tagPublication?: { proof: string; release: DeploymentRelease };
	selectedRelease?: DeploymentRelease;
	selectedWorkerCompanion?: Buffer;
	selectedProductionRenderer?: boolean;
	selectedProductionConsumer?: string;
	productionDispatch?: ReturnType<typeof readProductionDispatch>;
	productionKubeconfig?: { path: string; identity: ReturnType<typeof productionActionFile> };
	productionRenderInputs?: { fixed: string; measured: string; materializedFixed?: string; overlays: Map<string, string> };
	// null: the deployment repository supplies this release's bindings.
	imageBindings?: NonNullable<Receipt["imageBindings"]> | null;
	// null: this run appends no template release to the deployment repository's list.
	retainedTemplates?: NonNullable<Receipt["retainedTemplates"]> | null;
	livePreflight?: Record<string, string>;
	liveValues?: any;
	rollbackValues?: { current: any; target: any; failedHistory?: NonNullable<Receipt["history"]> };
	recoveryPlatformAdmissionSha256?: string;
	retainedSdkOriginals?: { revision: number; archiveSha256: string; sha256: string };
	sdkWriteTransition?: { phase: SdkWritePhase; bytes?: Buffer };
	networkEvidence?: Record<string, string | undefined>;
	initialLogNamespace?: string;
	preserveBaselineHistoryLogs?: boolean;
	lane?: ProductionLane;
	statusClusterUid?: string;
	helmRepository?: string;
	deploymentHistory?: ReturnType<typeof deploymentRepositoryHistory>;
	verifiedHelmMain?: string;
	evaluationInput?: ReturnType<typeof readProductionEvaluationInput>;
	// The selected App's publication module derives bindings from the deployment's standing identity (workflow Spec §10.3.3).
	appDerivesPublication?: boolean;
	executorYamlPrepared?: boolean;
	executorRootDependenciesPrepared?: boolean;
	registryDependencies: { prepared: boolean };
};

// The cursor is shared by command contexts that supply their own environment.
function startStage(context: Context, name: StageName, code: StageCode = deployStages[name]) {
	if (context.diagnostics.enabled)
		context.diagnostics.stage = { name, code, started: Date.now(), firstStep: context.receipt.steps.length };
}

function recordStageFailure(context: Context) {
	const stage = context.diagnostics.stage;
	if (!stage || context.receipt.steps.slice(stage.firstStep).some(step => step.stageCode === stage.code)) return;
	recordStep(context, stage.name, 1, stage.started, "");
}

/** Runs a command with its stderr in the private log; stdout is returned, never printed. */
function capture(context: Context, command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string; secret?: boolean; maxBuffer?: number; timeout?: number; step?: StageName } = {}): string {
	if (options.step) startStage(context, options.step);
	const env = options.env ?? context.env;
	const usesBoundKubeconfig = context.productionKubeconfig && (command === "kubectl" || command === "helm");
	if (usesBoundKubeconfig) confirmProductionKubeconfig(context, env);
	appendFileSync(context.log, `\n$ ${command} ${args[0] ?? ""}\n`);
	const started = Date.now();
	const result = spawnSync(command, args, {
		env, cwd: options.cwd, input: options.input, encoding: "utf8", timeout: options.timeout, maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
		stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
	});
	if (usesBoundKubeconfig) confirmProductionKubeconfig(context, env);
	if (!options.secret) appendFileSync(context.log, result.stderr ?? "");
	if (result.status !== 0) {
		// A failed deploy.sh step still lists its error codes; its raw output stays out of every log.
		if (options.step && (options.step === "preflight-manifest" || context.diagnostics.enabled))
			recordStep(context, options.step, result.status ?? 1, started, redactEvaluationOutput(context, `${result.stderr ?? ""}\n${result.stdout ?? ""}`));
		throw new DeployError("DEPLOY_COMMAND_FAILED", `${command} ${args[0] ?? ""} exited ${result.status ?? result.signal}`);
	}
	return result.stdout;
}

/** Adds a deploy.sh step to the receipt and run log; a failed step lists its output error codes (workflow Spec §10.3). */
function recordStep(context: Context, name: string, exitCode: number, started: number, output: string) {
	const seconds = Math.round((Date.now() - started) / 1000);
	const errorCodes = exitCode === 0 ? [] : stepErrorCodes(output);
	const stage = context.diagnostics.stage;
	const stageCode = exitCode !== 0 && stage?.name === name ? stage.code : undefined;
	context.receipt.steps.push({ name, exitCode, seconds, errorCodes, ...(stageCode ? { stageCode } : {}) });
	console.log(`${name}: exit ${exitCode} after ${seconds}s${exitCode === 0 ? "" : `; ${stepFailureText(errorCodes, stageCode)}`}`);
}

/** Runs one deploy.sh command with all of its output in the private log. */
function openStep(context: Context, name: string, args: string[]) {
	if (Object.hasOwn(deployStages, name)) startStage(context, name as StageName);
	const root = join(context.helm, "agent-infra");
	const mode = context.selectedProductionRenderer && productionValuesMode(args);
	if (mode) requireSelectedProductionConsumer(context);
	const productionValues = mode ? stageSelectedProductionValues(context, root, mode === "pending") : undefined;
	let env = context.env;
	if (productionValues) {
		try {
			const work = realpathSync(context.work);
			env = {
				...context.env,
				AGENT_INFRA_RELEASE_FILE: join(work, "release.json"),
				AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE: join(work, basename(context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE!)),
				AGENT_INFRA_PRODUCTION_VALUES_CONTRACT: "1",
				AGENT_INFRA_PRODUCTION_VALUES_FILE: productionValues.generated,
				AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE: productionValues.missing,
			};
			env.AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256 = productionRenderInputSha256(env);
			productionValues.confirm();
			productionValues.validateSelection();
		} catch (error) {
			productionValues.cleanup();
			if (error instanceof DeployError) throw error;
			throw productionRenderInputsChanged();
		}
	}
	const useArtifacts = (["gate", "deploy", "preflight", "preflight-retained"].includes(args[0]!) &&
		context.env.AGENT_INFRA_ORDINARY_READBACK_ENTRY) ||
		(name === "verify" && context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY) ||
		(["gate", "diff", "deploy", "preflight", "preflight-retained"].includes(args[0]!) &&
			context.env.AGENT_INFRA_NETWORK_MOUNTS_COMMAND);
	const artifact = useArtifacts && context.artifactEnvironment
		? openArtifactEnvironment(context.work, context.artifactEnvironment)
		: undefined;
	const started = Date.now();
	const file = join(context.work, `step-${context.receipt.steps.length}.out`);
	const fd = openSync(file, "w", 0o600);
	console.log(`Running ${name}`);
	const finish = (exitCode: number, captured?: string) => {
		closeSync(fd);
		if (artifact !== undefined) closeSync(artifact);
		try {
			if (productionValues && exitCode === 0) {
				productionValues.confirm();
				validateSelectedProductionInputs(context, commandMeasuresProduction(args[0]));
			}
		} finally {
			productionValues?.cleanup();
		}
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
		return { exitCode, output, images, started };
	};
	const input = ["gate", "diff", "deploy", "preflight", "preflight-retained"].includes(args[0]!) ?
		context.evaluationInput?.runtime : undefined;
	const extraStdio = artifact === undefined ? [] : [artifact];
	const entry = join(productionValues ? realpathSync(root) : root, "deploy.sh");
	return {command: entry, args: ["prod", ...args],
		options: {env, cwd: context.helm, input,
			stdio: [input ? "pipe" : "ignore", fd, fd, ...extraStdio] as ["pipe" | "ignore", number, number, ...number[]]},
		extraStdio, finish};
}

function step(context: Context, name: string, args: string[]) {
	const job = openStep(context, name, args);
	if (job.options.input) {
		const result = spawnSync(job.command, job.args, { ...job.options, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
			stdio: ["pipe", "pipe", "pipe", ...job.extraStdio] });
		const output = redactEvaluationOutput(context, (result.stdout ?? "") + (result.stderr ?? ""));
		return job.finish(result.error ? 1 : result.status ?? 1, output);
	}
	const result = spawnSync(job.command, job.args, job.options);
	return job.finish(result.status ?? 1);
}

// The Actions runner signals the step entry PID. Forward cancellation to the
// protected Task entry so it can cancel its own unfinished Task.
async function acceptanceStep(context: Context) {
	startStage(context, "accept");
	const started = Date.now();
	const entry = fileURLToPath(new URL("./production-task-acceptance-command.ts", import.meta.url));
	const env = { ...context.env };
	detachArtifactEnvironment(env);
	const directory = mkdtempSync(join(context.work, "task-acceptance-command-"));
	const stdoutFile = join(directory, "stdout"), stderrFile = join(directory, "stderr");
	const descriptors: number[] = [];
	console.log("Running accept");
	try {
		descriptors.push(openSync(stdoutFile, "wx", 0o600));
		descriptors.push(openSync(stderrFile, "wx", 0o600));
		const child = spawn(process.execPath, [entry, "--deployment-root", join(context.helm, "agent-infra"), "--env", "prod"], {
			env, cwd: context.helm, stdio: ["ignore", descriptors[0]!, descriptors[1]!],
		});
		let cancelled = false;
		const forward = (signal: NodeJS.Signals) => { cancelled = true; child.kill(signal); };
		const interrupt = () => forward("SIGINT");
		const terminate = () => forward("SIGTERM");
		process.on("SIGINT", interrupt);
		process.on("SIGTERM", terminate);
		let exitCode: number;
		try {
			exitCode = await new Promise<number>((resolve) => {
				child.once("error", () => { /* Close follows a spawn failure. */ });
				child.once("close", status => resolve(status ?? 1));
			});
		} finally {
			process.off("SIGINT", interrupt);
			process.off("SIGTERM", terminate);
		}
		const stdout = readFileSync(stdoutFile, "utf8");
		const output = `${stdout}\n${readFileSync(stderrFile, "utf8")}`;
		appendFileSync(context.log, `\n$ production-task-acceptance-command.ts --env prod\n${output}`);
		return { exitCode: exitCode || Number(cancelled), stdout, output, started };
	} finally {
		for (const fd of descriptors) closeSync(fd);
		rmSync(directory, { recursive: true, force: true });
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

async function productionStatus(context: Context): Promise<void> {
	const started = Date.now();
	console.log("Running status");
	const read = (command: "kubectl" | "helm", args: string[], display: boolean): string => {
		const result = spawnSync(command, ["--kubeconfig", context.env.AGENT_INFRA_KUBECONFIG!, ...args], {
			cwd: context.helm, env: context.env, encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
		});
		const output = display ? result.stdout ?? "" : "";
		appendFileSync(context.log, `\n$ status ${command}\n${output}${result.stderr ?? ""}`);
		if (result.error || result.status !== 0) throw new Error("Status command failed");
		return result.stdout;
	};
	const result = await deployStatus({
		...context.lane!, cluster: { kubeSystemUid: context.statusClusterUid ?? "" },
	}, {
		kubectl: (...args) => read("kubectl", args, args.at(-1) === "wide"),
		helm: (...args) => read("helm", args, args.at(-1) !== "json"),
	});
	recordStep(context, "status", result.ok ? 0 : 1, started, result.ok ? "" : result.code);
	if (!result.ok) throw new DeployError("DEPLOY_STEP_FAILED", "status failed; see the command output Secret");
}

/** Records offline checks an ordinary deploy or diff Plan completed (workflow Spec §10.3.4); Apply lists none. */
function offlineCheck(context: Context, ...names: OfflineCheck[]): void {
	const { command, resume } = context.inputs;
	if (context.phase !== "plan" || (command !== "deploy" && command !== "diff") || resume) return;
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

const productionPublishedPrefix = "ghcr.io/agoraio-extensions/agent-infra";

type ReleaseManifest = { schemaVersion: 1; commitSha: string; platform: string; images: Record<string, { repository: string; digest: string }> };
type DeploymentRelease = { version?: string; secretBaselineSha256?: string; secretBaselineReleaseScoped?: boolean; environmentCommit?: string; source: { repository: string; sha: string; releaseRun: number; attempt: number }; manifests: Record<string, ReleaseManifest> };
const manifestKeys: Record<string, Record<string, string>> = {
	"platform-amd64": { web: "web", platformApi: "platform-api", platformWorker: "platform-worker", enterpriseDirectorySync: "enterprise-directory-sync" },
	"runtime-host": { runtimeHost: "agent-runtime-host" },
	"templates-amd64": { codex: "agent-runtime-codex", claude: "agent-runtime-claude", opencode: "agent-runtime-opencode", pi: "agent-runtime-pi" },
};

function validateDeploymentRelease(value: DeploymentRelease): DeploymentRelease {
	const hasBaseline = value?.secretBaselineSha256 !== undefined || value?.secretBaselineReleaseScoped !== undefined || value?.environmentCommit !== undefined;
	if (!value?.source || value.source.repository !== "AgoraIO-Extensions/agent-infra" ||
		typeof value.source.sha !== "string" || !sha40.test(value.source.sha) ||
		!Number.isSafeInteger(value.source.releaseRun) || value.source.releaseRun <= 0 || !Number.isSafeInteger(value.source.attempt) || value.source.attempt <= 0 ||
		(hasBaseline && (typeof value.secretBaselineReleaseScoped !== "boolean" || typeof value.environmentCommit !== "string" ||
			!sha40.test(value.environmentCommit) || typeof value.secretBaselineSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.secretBaselineSha256))) ||
		(value.version !== undefined && (typeof value.version !== "string" || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value.version))))
		throw new DeployError("DEPLOY_RELEASE_INVALID", "release provenance is missing or invalid");
	for (const [name, keys] of Object.entries(manifestKeys)) {
		const manifest = value.manifests?.[name];
		if (manifest?.schemaVersion !== 1 || manifest.commitSha !== value.source.sha || manifest.platform !== "linux/amd64" ||
			Object.entries(keys).some(([key, imageName]) => {
				const image = manifest.images?.[key];
				return image?.repository !== `${productionPublishedPrefix}/${imageName}` ||
					typeof image.digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(image.digest);
			}))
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
	const identity = createHash("sha256").update(JSON.stringify({ revision, release, sdkWritePhase: context.inputs.sdkWritePhase })).digest("hex");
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
	const kubectl = (args: string[]) => capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true });
	const restoredDeployment = recovery.sessionRecoveryDeployment(restored, namespace, kubectl);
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
			const source = recovery.sessionRecoveryDeployment(manifest, namespace, kubectl);
			if (!source)
				throw new DeployError("DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN", "cannot verify the Session admission of a Helm rollback source");
			const carriesAcs = source.session === "acs" || source.admission?.includes("acs") ||
				needsSdkRecovery(values) || (usesAcsAgentWithSessionScheduling(values) && values.sessionRuntimeScheduling.compute === "acs");
			if (!source.admission && (carriesAcs || !recovery.hasVerifiedPlatformEciAdmission(manifest, namespace, kubectl)))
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
			const planned = recovery.storedSdkSessionRecovery(restored, target, namespace, validateDeploymentRelease(target.deploymentRelease), verify, kubectl);
			const previous = approvals.map(({ revision, values, manifest }) => {
				const source = recovery.storedSdkSessionRecovery(manifest ?? releaseManifest(context, revision), values, namespace,
					validateDeploymentRelease(values.deploymentRelease), verify, kubectl);
				recovery.assertSameSdkSessionRecovery(source.configuration, planned.configuration);
				recovery.assertSameSdkSessionRecoveryBudget(source.capacity, planned.capacity);
				return { revision, manifestSha256: source.manifestSha256, archiveSha256: source.archiveSha256,
					...(source.platformAdmissionSha256 && { platformAdmissionSha256: source.platformAdmissionSha256 }) };
			});
			const sourceBinding = failedHistory
				? createHash("sha256").update(JSON.stringify([sources.map(({ revision, manifest }) =>
					[revision, createHash("sha256").update(manifest!).digest("hex")]), previous])).digest("hex")
				: previous[0]!.platformAdmissionSha256
					? createHash("sha256").update(JSON.stringify(previous[0])).digest("hex")
					: previous[0]!.manifestSha256;
			recordSessionRecovery(context, context.inputs.revision!, planned, sourceBinding);
		} catch (error) {
			if (error instanceof DeployError && error.code === "DEPLOY_SESSION_RECOVERY_MOVED") throw error;
			logSessionRecoveryEvidenceFailure(context, error);
			throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "the stored Helm target must contain both original SDK capacity approvals");
		}
	} else {
		recordSessionRecovery(context);
	}
}

function sessionRecoveryInstallation(context: Context): SdkMeasurementInstallation {
	const namespace = context.lane!.namespace;
	const get = (name: string, format: string) => capture(context, "kubectl", [
		"--request-timeout=30s", "get", "namespace", name, "-o", format,
	], { secret: true });
	const clusterUid = get("kube-system", "jsonpath={.metadata.uid}").trim();
	const live = JSON.parse(get(namespace, "json"));
	return { namespace, clusterUid, namespaceUid: live.metadata.uid,
		installationId: live.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] };
}

function productionAdoption(context: Context, revision: number | undefined): ProductionAdoption | undefined {
	const lane = context.lane;
	if (!lane || !revision || (context.env.HELM_DRIVER && context.env.HELM_DRIVER !== "secret")) return;
	try {
		const installation = sessionRecoveryInstallation(context);
		if (![installation.clusterUid, installation.namespaceUid].every(uid =>
			typeof uid === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(uid))) return;
		const history = JSON.parse(capture(context, "helm", ["history", lane.release, "-n", lane.helmHistoryNamespace,
			"--max", String(productionAdoptionHistoryLimit), "-o", "json"], { secret: true }));
		const recordName = `sh.helm.release.v1.${lane.release}.v${revision}`;
		const revisionRecord = capture(context, "kubectl", ["--request-timeout=30s", "-n", lane.helmHistoryNamespace,
			"get", "secret", recordName, "-o",
			'jsonpath={.type}{"\\t"}{.metadata.uid}{"\\t"}{.metadata.resourceVersion}{"\\t"}{.metadata.creationTimestamp}{"\\t"}{.metadata.labels.status}'], { secret: true });
		const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace,
			"--revision", String(revision), "-o", "json"], { secret: true }));
		return adoptedProductionRelease(revision, validateDeploymentRelease(values?.deploymentRelease),
			[installation.clusterUid, installation.namespace, installation.namespaceUid, installation.installationId,
				lane.helmHistoryNamespace, lane.release], history, releaseManifest(context, revision), revisionRecord,
			values?.sessionRuntimeScheduling?.sdkWritePhase);
	} catch { /* Older installations and incomplete readback omit the optional evidence. */ }
}

async function sdkSessionRecoveryAdoptionVerifier(
	context: Context, installation = sessionRecoveryInstallation(context),
): Promise<import("./session-compute-recovery.ts").VerifySdkSessionRecoveryAdoption> {
	// The selected protected source already builds the model catalog for preflight.
	const { parseAdoptedTemplateValidationV2 } = await import(pathToFileURL(join(context.source, "packages/model-catalog/dist/index.mjs")).href);
	return (sourceCommit, files, sdkDigest) => {
		const decode = (key: string) => Buffer.from(files[key]!, "base64");
		const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
		const adopted = parseAdoptedTemplateValidationV2(JSON.parse(decode("api/template-validation-codex.json").toString("utf8")), {
			sourceCommit, ...installation,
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

const sdkWriteApprovalsName = "sdk-session-write-approvals.json";

function bindSdkSessionWriteValues(context: Context, phase: SdkWritePhase, bytes?: Buffer) {
	const current = context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE;
	const path = join(context.work, "sdk-session-write-values.json");
	const companion = current ? readProductionWorkerOverlay(context, current) : {};
	const fileValue = bytes?.toString("base64") ?? "";
	const values = {
		...companion,
		sessionRuntimeScheduling: {
			...companion.sessionRuntimeScheduling,
			sdkWritePhase: phase,
			sdkWriteApprovalsSha256: bytes ? createHash("sha256").update(bytes).digest("hex") : "",
		},
		configuration: {
			...companion.configuration,
			api: { ...companion.configuration?.api, [sdkWriteApprovalsName]: fileValue },
			worker: { ...companion.configuration?.worker, [sdkWriteApprovalsName]: fileValue },
		},
	};
	writeProductionWorkerOverlay(context, path, values, true);
	context.sdkWriteTransition = { phase, bytes };
}

async function prepareSdkSessionWriteApprovalInput(context: Context) {
	const current = context.liveValues;
	const priorPhase = current?.sessionRuntimeScheduling?.sdkWritePhase;
	const phase = context.inputs.sdkWritePhase ?? priorPhase;
	const scoped = selectsAcsSessions(current) || carriesAcsSessions(current);
	const command = context.inputs.command;
	if ((command === "deploy" || command === "diff") && (context.inputs.sdkWritePhase || priorPhase === "compatibility")) {
		if (context.inputs.sdkWriteBaselineRevision !== undefined &&
			(context.inputs.sdkWriteBaselineRevision !== context.selectedRevision || context.adoptedFailedRevision))
			throw new DeployError("DEPLOY_RELEASE_MOVED", "the adopted Session write baseline changed after readback");
		const deployed = validateDeploymentRelease(current?.deploymentRelease);
		const selected = validateDeploymentRelease(JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")));
		const sameRelease = deployed.version === selected.version &&
			isDeepStrictEqual([deployed.source, deployed.manifests], [selected.source, selected.manifests]);
		if (priorPhase === "compatibility" && !sameRelease)
			throw new DeployError("DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN", "continue the same compatible release and publication");
		if (context.inputs.sdkWritePhase === "enabled" && priorPhase === "enabled")
			throw new DeployError("DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN", "SDK Session writes are already enabled");
		if (context.inputs.sdkWritePhase && !context.inputs.version)
			throw new DeployError("DEPLOY_VERSION_INVALID", "a Session write transition requires a published version");
		if (context.inputs.sdkWritePhase === "compatibility" && (priorPhase || !scoped ||
			deployed.manifests["templates-amd64"]!.images.codex!.digest === selected.manifests["templates-amd64"]!.images.codex!.digest))
			throw new DeployError("DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN", "compatibility requires a first SDK image change");
	}
	if (!scoped && !phase) return;
	try {
		await loadAppSourceModule(context.source, "deploy/ack/template-validation.mjs", ["readSdkSessionWriteApprovalsV1"],
			"DEPLOY_APP_SOURCE_UNSUPPORTED");
	} catch {
		if (phase) throw new DeployError("DEPLOY_APP_SOURCE_UNSUPPORTED", "the selected App lacks Session write approval support");
		return;
	}
	if (!phase) {
		if (context.inputs.command !== "verify" && current?.deploymentRelease) {
			const deployed = validateDeploymentRelease(current.deploymentRelease);
			const selected = validateDeploymentRelease(JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")));
			if (deployed.manifests["templates-amd64"].images.codex?.digest !== selected.manifests["templates-amd64"].images.codex?.digest)
				throw new DeployError("DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN", "select the compatibility Session write phase for the SDK change");
		}
		return;
	}
	if (!scoped || (phase !== "compatibility" && phase !== "enabled") || (priorPhase && phase === "compatibility" && priorPhase !== phase))
		throw new DeployError("DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN", "the Session write phase is incompatible with the deployed release");
	if (phase === "enabled") {
		if (priorPhase !== "compatibility" && priorPhase !== "enabled")
			throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "adopt the compatible release before enabling SDK Session writes");
		bindSdkSessionWriteValues(context, phase);
		return;
	}
	try {
		prepareExecutorYaml(context);
		const recovery = await import("./session-compute-recovery.ts");
		const { readCodexWorkerTemplateBindings } = await import("./configuration-source-preflight.ts");
		const lane = context.lane!;
		const namespace = lane.namespace;
		const revision = readHistory(context, 100)?.findLast(row => row.status === "deployed" || row.status === "superseded")?.revision;
		if (!revision || (!context.adoptedFailedRevision && revision !== context.selectedRevision))
			throw new Error("SESSION_RECOVERY_ATOMIC_REVISION_MOVED");
		const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace ?? namespace,
			"--revision", String(revision), "-o", "json"], { secret: true }));
		const manifest = releaseManifest(context, revision);
		const kubectl = (args: string[]) => capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true });
		const deployment = recovery.sessionRecoveryDeployment(manifest, namespace, kubectl);
		const storedPhase = recovery.sdkSessionWritePhase(manifest, namespace);
		if (!deployment || storedPhase?.phase !== priorPhase ||
			storedPhase?.sha256 !== current?.sessionRuntimeScheduling?.sdkWriteApprovalsSha256)
			throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
		const verify = await sdkSessionRecoveryAdoptionVerifier(context);
		const measured = recovery.storedSdkSessionRecovery(manifest, values, namespace, validateDeploymentRelease(values.deploymentRelease), verify, kubectl);
		const binding = readCodexWorkerTemplateBindings(Buffer.from(measured.configuration.secret.data["configuration.mjs"], "base64").toString("utf8"))
			.find(row => row.imageDigest === measured.configuration.sdkDigest);
		if (!storedPhase && !binding) throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
		const bytes = storedPhase?.phase === "compatibility" ? storedPhase.bytes : Buffer.from(JSON.stringify({
			schemaVersion: 1, approvals: [{ binding, profile: measured.capacity[deployment.session] }],
		}));
		bindSdkSessionWriteValues(context, phase, bytes);
	} catch (error) {
		logSessionRecoveryEvidenceFailure(context, error);
		throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "could not load the approved baseline Session write bindings");
	}
}

async function bindHistoricalSdkCapacityOriginals(context: Context, candidateManifest: string) {
	const selectedSource = context.receipt.sourceSha;
	const revision = context.selectedRevision;
	if (!selectedSource || !revision || !context.liveSource ||
		!(selectsAcsSessions(context.liveValues) || carriesAcsSessions(context.liveValues))) return;
	const recovery = await import("./session-compute-recovery.ts");
	const sdk = await import("./retained-sdk-capacity.ts");
	const namespace = context.lane!.namespace;
	try {
		const kubectl = (args: string[]) => capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true });
		if (!recovery.sessionRecoveryDeployment(candidateManifest, namespace, kubectl)?.admission?.includes("acs")) return;
		const nextRelease = validateDeploymentRelease(JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")));
		const nextSdk = nextRelease.manifests["templates-amd64"]!.images.codex!.digest;
		const historicalRelease = validateDeploymentRelease(context.liveValues.deploymentRelease);
		const crossSdk = selectedSource !== historicalRelease.source.sha &&
			nextSdk !== historicalRelease.manifests["templates-amd64"]!.images.codex!.digest;
		const mountedProfiles = context.livePreflight?.[profileKey];
		const profileEnvelope = mountedProfiles && JSON.parse(Buffer.from(mountedProfiles, "base64").toString("utf8"));
		const records = sdk.parseRetainedSdkMeasurements(profileEnvelope?.retainedSdkMeasurements, profileEnvelope?.profiles ?? []);
		if (!crossSdk && records.length === 0) return;

		const history = readHistory(context, 100)?.filter(entry => entry.status === "deployed" || entry.status === "superseded");
		const baselineRevision = history?.at(-1)?.revision;
		if (!baselineRevision || (!context.adoptedFailedRevision && baselineRevision !== revision))
			throw new Error("SESSION_RECOVERY_RELEASE_DRIFT");
		const installation = sessionRecoveryInstallation(context);
		const verifyAdoption = await sdkSessionRecoveryAdoptionVerifier(context, installation);
		const lane = context.lane!;
		const readStored = (number: number) => {
			const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace ?? namespace,
				"--revision", String(number), "-o", "json"], { secret: true }));
			return recovery.storedSdkSessionRecovery(releaseManifest(context, number), values, namespace,
				validateDeploymentRelease(values.deploymentRelease), verifyAdoption, kubectl);
		};
		const stored = readStored(baselineRevision);
		if (stored.snapshot.files[profileKey] !== mountedProfiles || stored.configuration.source !== context.liveSource)
			throw new Error("SESSION_RECOVERY_MOUNT_DRIFT");
		const approvedOriginals = (original: typeof stored): RetainedSdkOriginals["originals"] =>
			Object.values(original.capacity).map(profile => ({
				sourceSha: original.configuration.source, profile,
				receipt: original.snapshot.files[`evidence/capacity/${profile.conformanceEvidenceHash}.json`]!,
			}));
		const originals = crossSdk ? approvedOriginals(stored) : [];
		const requested = new Set(records.map(({ originalEvidenceHash }) => originalEvidenceHash));
		const profiles = profileEnvelope.profiles as RetainedSdkOriginals["originals"][number]["profile"][];
		for (const entry of [...(history ?? [])].reverse()) {
			if (requested.size === 0) break;
			if (entry.revision >= baselineRevision) continue;
			let origin;
			try {
				origin = readStored(entry.revision);
			} catch {
				// Ordinary historical releases need not carry dual-compute approvals.
				continue;
			}
			for (const approved of approvedOriginals(origin)) {
				const hash = approved.profile.conformanceEvidenceHash;
				if (!requested.has(hash)) continue;
				const mounted = profiles.filter(profile => profile.imageDigest === approved.profile.imageDigest &&
					profile.resourceProfileRef === approved.profile.resourceProfileRef &&
					profile.resourceConfigurationHash === approved.profile.resourceConfigurationHash);
				if (mounted.length !== 1 || !isDeepStrictEqual(mounted[0], approved.profile) ||
					stored.snapshot.files[`evidence/capacity/${hash}.json`] !== approved.receipt)
					throw new Error("SESSION_RECOVERY_RETAINED_EVIDENCE_DRIFT");
				if (approved.profile.imageDigest === nextSdk || approved.sourceSha === selectedSource)
					throw new Error("SESSION_RECOVERY_RELEASE_DRIFT");
				originals.push(approved);
				requested.delete(hash);
			}
		}
		if (requested.size > 0) throw new Error("SESSION_RECOVERY_CAPACITY_MISSING");
		const input: RetainedSdkOriginals = { schemaVersion: 1, selectedSource, revision: baselineRevision,
			archiveSha256: stored.archiveSha256, installation, originals };
		const path = join(context.work, "retained-sdk-originals.json");
		const bytes = JSON.stringify(input);
		writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
		context.retainedSdkOriginals = { revision: baselineRevision, archiveSha256: stored.archiveSha256,
			sha256: createHash("sha256").update(bytes).digest("hex") };
		context.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE = path;
	} catch (error) {
		const category = error instanceof Error ? sessionRecoveryEvidenceFailure.get(error.message) : undefined;
		appendFileSync(context.log, `\nRetained SDK originals: ${category ?? "EVIDENCE_INVALID"}\n`);
		startStage(context, "recovery evidence");
		throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "the historical SDK originals could not be bound");
	}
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
	target?: Pick<NonNullable<Receipt["sessionRecovery"]>, "archiveSha256" | "manifestSha256" | "writes"> & {
		platformAdmissionSha256?: string;
	},
	candidate?: string,
) {
	const binding = target ? createHash("sha256").update(JSON.stringify([revision, target.manifestSha256,
		target.archiveSha256, target.writes, candidate,
		...(target.platformAdmissionSha256 ? [target.platformAdmissionSha256] : [])])).digest("hex") : "";
	if (context.phase === "apply" && (context.env.PLANNED_SESSION_RECOVERY ?? "") !== binding)
		throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "Session recovery requirements changed after Plan");
	if (target && revision !== undefined) {
		const { manifestSha256, archiveSha256, writes } = target;
		context.receipt.sessionRecovery = { revision, manifestSha256, archiveSha256, writes, binding };
		context.recoveryPlatformAdmissionSha256 = target.platformAdmissionSha256;
		output(context, "session_recovery", binding);
	}
}

const sessionRecoveryEvidenceFailure = new Map([
	["SESSION_RECOVERY_CAPACITY_MISSING", "MISSING_CAPACITY"],
	["SESSION_RECOVERY_RETAINED_CAPACITY_DRIFT", "MISSING_OR_CHANGED_RETAINED_APPROVAL"],
	["SESSION_RECOVERY_RETAINED_EVIDENCE_DRIFT", "MISSING_OR_CHANGED_RETAINED_EVIDENCE"],
	["SESSION_RECOVERY_RELEASE_DRIFT", "RELEASE_DRIFT"],
	["SESSION_RECOVERY_POLICY_DRIFT", "POLICY_DRIFT"],
	["SESSION_RECOVERY_MOUNT_DRIFT", "MOUNT_DRIFT"],
	["SESSION_RECOVERY_CAPACITY_DRIFT", "CAPACITY_DRIFT"],
	["SESSION_RECOVERY_MODEL_EVIDENCE_DRIFT", "MODEL_EVIDENCE_DRIFT"],
	["SESSION_RECOVERY_WRITE_ADMISSION_DRIFT", "WRITE_ADMISSION_DRIFT"],
]);

function logSessionRecoveryEvidenceFailure(context: Context, error: unknown) {
	const category = error instanceof Error ? sessionRecoveryEvidenceFailure.get(error.message) : undefined;
	appendFileSync(context.log, `\nSession recovery evidence: ${category ?? "EVIDENCE_INVALID"}\n`);
}

async function prepareDeploySessionRecovery(context: Context, manifest: string, selectedSnapshot?: () => ResultSnapshot) {
	const recovery = await import("./session-compute-recovery.ts");
	const namespace = context.lane!.namespace;
	const candidateManifest = readFileSync(manifest, "utf8");
	const kubectl = (args: string[]) => capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true });
	const candidate = recovery.sessionRecoveryDeployment(candidateManifest, namespace, kubectl);
	let phase: ReturnType<typeof recovery.sdkSessionWritePhase>;
	try {
		phase = recovery.sdkSessionWritePhase(candidateManifest, namespace);
	} catch {
		throw new DeployError("DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN", "the candidate Session write policy is incomplete");
	}
	if (phase) {
		try {
			await loadAppSourceModule(context.source, "deploy/ack/template-validation.mjs", ["readSdkSessionWriteApprovalsV1"],
				"DEPLOY_APP_SOURCE_UNSUPPORTED");
		} catch {
			throw new DeployError("DEPLOY_APP_SOURCE_UNSUPPORTED", "the selected App lacks Session write approval support");
		}
	}
	const current = context.liveValues;
	const priorPhase = current?.sessionRuntimeScheduling?.sdkWritePhase;
	const transition = context.sdkWriteTransition;
	if (transition?.phase !== phase?.phase ||
		(phase?.phase === "compatibility" && (!transition?.bytes || !phase.bytes.equals(transition.bytes))) ||
		(phase && (!candidate?.admission?.includes("eci") || !candidate.admission.includes("acs") || candidate.agent !== "eci")))
		throw new DeployError("DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN", "the compatibility transition must retain both Session computes and its write policy");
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
			logSessionRecoveryEvidenceFailure(context, error);
			throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "the selected release needs matching measured SDK capacity on ECI and ACS");
		}
	};
	const configuration = prove(() => recovery.readSdkSessionRecoveryConfiguration(candidate, namespace, release));
	const verifyAdoption = await sdkSessionRecoveryAdoptionVerifier(context);
	const recoveryBindings = await import("./configuration-source-preflight.ts");
	const baseline = () => {
		if (!phase && candidate.session === "eci" && !fromAcs) return;
		// Helm --atomic targets the newest deployed or superseded revision, even
		// when release selection adopted a later failed copy of its manifest.
		const atomicRevision = readHistory(context, 100)?.findLast(entry => entry.status === "deployed" || entry.status === "superseded")?.revision;
		if (!revision || !atomicRevision || (!context.adoptedFailedRevision && atomicRevision !== revision))
			throw new DeployError("DEPLOY_SESSION_RECOVERY_BASELINE_MISSING", "deploy the measured ECI recovery revision before enabling ACS Sessions");
		const manifest = releaseManifest(context, atomicRevision);
		const deployment = recovery.sessionRecoveryDeployment(manifest, namespace, kubectl);
		if (!deployment?.admission?.includes("acs") || !deployment.admission.includes("eci"))
			throw new DeployError("DEPLOY_SESSION_RECOVERY_BASELINE_MISSING", "the atomic Helm target must admit recovery on ECI and ACS");
		return prove(() => {
			const lane = context.lane!;
			const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace ?? lane.namespace,
				"--revision", String(atomicRevision), "-o", "json"], { secret: true }));
			const previousRelease = validateDeploymentRelease(values.deploymentRelease);
			const measured = recovery.storedSdkSessionRecovery(manifest, values, namespace, previousRelease, verifyAdoption, kubectl);
			const storedPhase = recovery.sdkSessionWritePhase(manifest, namespace);
			if (priorPhase !== storedPhase?.phase) throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
			const crossRelease = configuration.source !== measured.configuration.source;
			if (!crossRelease) recovery.assertSameSdkSessionRecovery(configuration, measured.configuration);
			else recovery.assertCompatibleSdkSessionRecoveryPolicy(configuration, measured.configuration);
			// A candidate can have left allocations before Helm restores its target.
			// For an SDK change, validate what the original immutable archive can
			// actually recover, checking the candidate source against its original
			// measurement in the historical archive.
			if (phase?.phase === "compatibility") {
				if (candidate.session !== deployment.session || (storedPhase && storedPhase.phase !== "compatibility"))
					throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
				if (storedPhase) {
					if (crossRelease || storedPhase.sha256 !== phase.sha256)
						throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
				} else {
					const { readCodexWorkerTemplateBindings } = recoveryBindings;
					const bindings = readCodexWorkerTemplateBindings(Buffer.from(measured.configuration.secret.data["configuration.mjs"], "base64").toString("utf8"));
					const binding = bindings.find(({ imageDigest }) => imageDigest === measured.configuration.sdkDigest);
					if (!binding || !isDeepStrictEqual(phase.approvals, [{ binding, profile: measured.capacity[deployment.session] }]))
						throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
				}
			}
			if (phase?.phase === "enabled") {
				if (!storedPhase || (storedPhase.phase === "compatibility" && (crossRelease || context.adoptedFailedRevision)))
					throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
				if (storedPhase.phase === "compatibility") {
					recovery.confirmLiveSdkSessionRecovery(manifest, namespace, kubectl, measured.platformAdmissionSha256);
					recovery.confirmSdkSessionWriteRollout(manifest, namespace, kubectl);
				}
			}
			const atomicCapacity = phase?.phase === "compatibility" && crossRelease
				? undefined
				: configuration.sdkDigest === measured.configuration.sdkDigest ? measured.capacity
					: recovery.sdkSessionRecoveryApprovals(configuration, measured.snapshot);
			return { ...measured, atomicRevision, atomicCapacity, previousRelease, storedPhase };
		});
	};
	const initial = baseline();
	const originals = context.retainedSdkOriginals;
	if (initial && initial.configuration.source !== configuration.source &&
		initial.configuration.sdkDigest !== configuration.sdkDigest && !originals)
		throw new DeployError("DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN", "the historical SDK originals are missing");
	const confirmOriginals = () => {
		if (!originals) return;
		const file = context.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE;
		if (!initial || initial.atomicRevision !== originals.revision || initial.archiveSha256 !== originals.archiveSha256 ||
			!file || createHash("sha256").update(readFileSync(file)).digest("hex") !== originals.sha256)
			throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the original retained SDK inputs changed");
	};
	confirmOriginals();
	const cachedSnapshot = initial && (phase || initial.configuration.source !== configuration.source) && selectedSnapshot
		? prove(selectedSnapshot) : undefined;
	const candidateIdentity = createHash("sha256").update(JSON.stringify([candidate.session, configuration.source,
		configuration.sdkDigest, configuration.workerDigest, configuration.declaration.toString("base64"), candidate.writes,
		...(originals ? [originals.sha256] : []),
		...(phase ? [[phase.phase, phase.sha256]] : []),
		...(candidate.platformAdmissionSha256 ? [candidate.platformAdmissionSha256] : []),
		...(cachedSnapshot ? [createHash("sha256").update(JSON.stringify(cachedSnapshot)).digest("hex")] : [])])).digest("hex");
	if (initial) {
		const binding = createHash("sha256").update(JSON.stringify([candidateIdentity, initial.previousRelease])).digest("hex");
		recordSessionRecovery(context, initial.atomicRevision, initial, binding);
	} else {
		// This establishes the ECI recovery revision. Its atomic target can only
		// have admitted ECI allocations, and remains the ordinary Helm baseline.
		const plan = context.env.PLANNED_SESSION_RECOVERY ?? "";
		if (context.phase === "apply" && plan !== candidateIdentity)
			throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the planned ECI recovery revision inputs changed");
		output(context, "session_recovery", candidateIdentity);
	}
	return {
		confirm() {
			confirmOriginals();
			const current = baseline();
			if (!isDeepStrictEqual(initial, current))
				throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the stored atomic recovery revision changed");
		},
		verify(rendered: string, snapshot: ResultSnapshot) {
			prove(() => {
				if (cachedSnapshot && !isDeepStrictEqual(snapshot, cachedSnapshot))
					throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the selected candidate Session capacity changed after Plan");
				const deployment = recovery.sessionRecoveryDeployment(rendered, namespace, kubectl);
				if (!deployment || deployment.session !== candidate.session || deployment.agent !== candidate.agent ||
					deployment.platformAdmissionSha256 !== candidate.platformAdmissionSha256 ||
					!isDeepStrictEqual(deployment.writes, candidate.writes))
					throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the final Session deployment differs from the planned placement and admission");
				if (!isDeepStrictEqual(recovery.sdkSessionWritePhase(rendered, namespace), phase))
					throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
				const mounted = recovery.readSdkSessionRecoveryConfiguration(deployment, namespace, release);
				recovery.assertSameSdkSessionRecovery(configuration, mounted);
				if (!mounted.declaration.equals(configuration.declaration))
					throw new DeployError("DEPLOY_SESSION_RECOVERY_MOVED", "the final Session resource declaration differs from Plan");
				const approved = recovery.approvedSdkSessionRecoveryCapacity(mounted, snapshot, candidate.session, verifyAdoption);
				if (initial) {
					if (initial.atomicCapacity) recovery.assertSameSdkSessionRecoveryBudget(approved, initial.atomicCapacity);
					recovery.assertRetainsSdkSessionRecoveryCapacity(snapshot, initial,
						!phase && mounted.source === initial.configuration.source ? mounted.sdkDigest : undefined);
					if (phase?.phase !== "compatibility" && (phase || mounted.source !== initial.configuration.source))
						recovery.assertRetainsSdkSessionRecoveryCapacity(initial.snapshot, { configuration: mounted, snapshot, capacity: approved });
				}
			});
		},
		confirmAdoption(deployedRevision: number) {
			if (!initial || (!phase && configuration.source === initial.configuration.source)) return;
			// Check the release archive and the resources Helm actually adopted.
			const lane = context.lane!;
			try {
				const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace ?? namespace,
					"--revision", String(deployedRevision), "-o", "json"], { secret: true }));
				const manifest = releaseManifest(context, deployedRevision);
				const adopted = recovery.storedSdkSessionRecovery(manifest, values, namespace, release, verifyAdoption, kubectl);
				this.verify(manifest, adopted.snapshot);
				const planned = readFileSync(context.env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE!, "utf8");
				if (adopted.archiveSha256 !== createHash("sha256").update(planned).digest("hex"))
					throw new Error("SESSION_RECOVERY_ARCHIVE_DRIFT");
				recovery.confirmLiveSdkSessionRecovery(manifest, namespace, kubectl, candidate.platformAdmissionSha256);
				if (phase) recovery.confirmSdkSessionWriteRollout(manifest, namespace, kubectl);
			} catch {
				throw new DeployError("DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN", "the deployed revision did not confirm the selected Session capacity and admission");
			}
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
function invalidRetainedTemplates() {
	return new DeployError("DEPLOY_RETAINED_TEMPLATES_INVALID", "cannot retain the deployed revision's template releases");
}

function prepareRetainedTemplates(context: Context, revision: number, deployed: DeploymentRelease | undefined, release: DeploymentRelease): string | undefined {
	if (context.retainedTemplates !== undefined) return context.retainedTemplates?.sha256;
	context.retainedTemplates = null;
	const root = join(context.helm, "agent-infra");
	let sha256: string;
	let releases: string[];
	try {
		// Only the executor writes this release's record; a committed one is refused.
		if (lstatSync(join(root, ".secrets", "prod", "release-config", release.source.sha, retainedRecordName), { throwIfNoEntry: false }))
			throw new Error("retained template release record is committed");
		// A first installation has no preceding release to retain.
		if (!deployed) return undefined;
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
		throw invalidRetainedTemplates();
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
	// Exception (#5590): a failed upgrade whose --atomic rollback also failed leaves only failed revisions above the
	// deployed one, the last being Helm's copy of the deployed manifest. deploy and diff continue from that copy.
	const latest = history.at(-1);
	const sameManifest = (a: number, b: number) => {
		try { return releaseManifest(context, a) === releaseManifest(context, b); } catch { return false; }
	};
	if ((command === "deploy" || command === "diff") && active && active.revision > 0 && latest && latest.revision > active.revision &&
		history.filter(entry => entry.revision > active!.revision).every(entry => entry.status === "failed") &&
		sameManifest(latest.revision, active.revision)) {
		appendFileSync(context.log, `\nfailed revision ${latest.revision} carries the manifest of deployed revision ${active.revision}; continuing from it\n`);
		active = latest;
		context.adoptedFailedRevision = latest.revision;
	}
	if (!active || (active.revision !== 0 && active.revision !== history.at(-1)?.revision))
		throw new DeployError("DEPLOY_RELEASE_NOT_SETTLED", "production release needs its deployment owner's disposition");
	const live = active.revision > 0 ? JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(active.revision), "-o", "json"])) : {};
	const ordinaryDeploy = command === "deploy" && !context.inputs.resume;
	const preparesTemplates = command === "diff" || ordinaryDeploy;
	const liveRelease = live?.deploymentRelease;
	let deployed: DeploymentRelease | undefined;
	if (active.revision > 0) {
		try {
			deployed = validateDeploymentRelease(liveRelease);
		} catch (error) {
			// A tagged render uses an existing receipt as its retained-template base.
			if (context.inputs.version && preparesTemplates && liveRelease !== undefined)
				throw invalidRetainedTemplates();
			throw error;
		}
	}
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
	let release = context.inputs.version ? tagRelease(context, context.inputs.version) : deployed!;
	// verify reads back the deployed revision; a version only names that deployed publication.
	if (command === "verify" && context.inputs.version) {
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
	const imageBindingsSha256 = preparesTemplates ? prepareImageBindings(context, active.revision, live, release) : undefined;
	const retainedTemplatesSha256 = preparesTemplates ? prepareRetainedTemplates(context, active.revision, deployed, release) : undefined;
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
	const existing = lstatSync(file, { throwIfNoEntry: false });
	if (existing && !existing.isFile()) throw changedProductionRelease();
	if (context.selectedProductionRenderer) requireSelectedProductionRelease(context);
	writeFileSync(file, JSON.stringify(release), { mode: 0o600 });
	context.env.AGENT_INFRA_RELEASE_FILE = file;
	context.selectedRelease = release;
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
	} catch (error) {
		if (error instanceof DeployError && error.code === "DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED") throw error;
		// Failed state reads also stop the run.
	}
	throw new DeployError("DEPLOY_LOG_STORAGE_UNAVAILABLE", "restore the dedicated log installation before continuing");
}

function prepareExecutorYaml(context: Context): void {
	if (context.executorYamlPrepared) return;
	const workspace = context.env.GITHUB_WORKSPACE!;
	const yamlPackage = join(workspace, "node_modules", "yaml");
	const archive = join(context.work, "yaml.tgz");
	// This is the root lockfile's yaml@2.8.3 tarball, the verifier's only external dependency.
	capture(context, "bash", ["-ec", 'source "$1"; fetch "$2" "$3" "$4"', "yaml",
		join(workspace, "deploy", "ack", "fetch-deploy-tool.sh"),
		"https://registry.npmmirror.com/yaml/-/yaml-2.8.3.tgz", "9539805d7447def2bed5c5b4acacc283362c5e80abc5d93472b2f35f0cbf85ad", archive]);
	mkdirSync(yamlPackage, { recursive: true });
	capture(context, "tar", ["-xzf", archive, "--strip-components=1", "-C", yamlPackage]);
	context.executorYamlPrepared = true;
}

function prepareNetworkPolicyVerifier(context: Context): void {
	if (context.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE) return;
	// Both jobs verified this archive against the running executor's commit.
	const workspace = context.env.GITHUB_WORKSPACE;
	const metadata = JSON.parse(readFileSync(join(context.env.RUNNER_TEMP!, "executor-commit.json"), "utf8"));
	if (!workspace?.startsWith("/") || !sha40.test(context.env.GITHUB_SHA ?? "") || metadata.sha !== context.env.GITHUB_SHA || !sha40.test(metadata.tree?.sha ?? ""))
		throw new DeployError("DEPLOY_EXECUTOR_SOURCE_INVALID", "the protected executor source tree is unavailable");
	if (context.productionDispatch && context.productionDispatch.tree !== metadata.tree.sha)
		throw productionDispatchChanged();
	context.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = metadata.tree.sha;
	prepareExecutorYaml(context);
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
	context.executorRootDependenciesPrepared = true;
	capture(context, "pnpm", [...packages, "run", "build"], { env, cwd });
}

function recordExecutor(context: Context): void {
	const sha = dispatchSha(context.env) ?? "";
	if (sha40.test(sha)) context.receipt.executor = { dispatchSha: sha, sha, relation: "dispatch" };
}

/** Spec §10.3 「源码传输」: the verified App source supplies only its chart and template preflight modules. */
function selectAppSource(context: Context, sourceSha: string): void {
	if (sourceSha !== context.env.GITHUB_SHA) {
		const comparison = JSON.parse(capture(context, "gh", ["api", `repos/AgoraIO-Extensions/agent-infra/compare/${sourceSha}...main`]));
		if (!["ahead", "identical"].includes(comparison.status)) throw new DeployError("DEPLOY_VERSION_INVALID", "App source is not on main");
	}
	let modules: string[];
	try {
		modules = requireAppSourceChart(context.source, "DEPLOY_APP_SOURCE_UNSUPPORTED");
	} catch {
		throw new DeployError("DEPLOY_APP_SOURCE_UNSUPPORTED", "the App source chart is missing or reaches outside its checkout");
	}
	context.env.AGENT_INFRA_CHART_DIR = composeAppChart(context.source, dirname(executorChart), join(context.work, "app-chart"));
	// Pending renders use the protected executor's decision with the selected App chart.
	context.env.AGENT_INFRA_PRODUCTION_PENDING_RENDER = fileURLToPath(new URL("./production-pending-render.ts", import.meta.url));
	context.receipt.appModules = modules;
}

/** Imports the App source scripts once their dependencies are installed; the receipt lists each one once it loads. */
async function loadAppScripts(context: Context): Promise<void> {
	try {
		await loadAppSourceScripts(context.source, "DEPLOY_APP_SOURCE_UNSUPPORTED", context.receipt.appModules!);
	} catch (error) {
		// The import error stays in the protected command output.
		const cause = error instanceof Error ? error.cause : undefined;
		if (cause instanceof Error) appendFileSync(context.log, `\n${cause.stack ?? cause.message}\n`);
		throw new DeployError("DEPLOY_APP_SOURCE_UNSUPPORTED", "an App source script is missing, does not import or lacks a function this dispatch commit calls");
	}
}

/** Apply runs only the executor commit that finished its Plan. */
function bindPlannedExecutor(context: Context): void {
	const executor = context.env.GITHUB_SHA ?? "";
	if (context.phase === "plan") output(context, "executor_sha", executor);
	else if (!sha40.test(executor) || context.env.PLANNED_EXECUTOR_SHA !== executor)
		throw new DeployError("DEPLOY_EXECUTOR_CHANGED", "the executor commit differs from the Plan; start a new run");
}

async function connect(context: Context): Promise<void> {
	startStage(context, "cluster connection");
	const ordinaryDeploy = context.inputs.command === "deploy" && !context.inputs.resume;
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
	if (["deploy", "diff", "verify", "rollback"].includes(context.inputs.command) || commandMeasuresProduction(context.inputs.command))
		context.productionKubeconfig = { path: kubeconfigFile, identity: productionActionFile(kubeconfigFile, config) };
	context.env.KUBECONFIG = kubeconfigFile;
	context.env.AGENT_INFRA_KUBECONFIG = kubeconfigFile;
	startStage(context, "log storage");
	context.initialLogNamespace = resolveLogNamespace(context);

	startStage(context, "cluster connection");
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
	startStage(context, "executor binding");
	if (ordinaryDeploy || context.inputs.command === "rollback") prepareNetworkPolicyVerifier(context);
	if (writes(context.inputs.command)) buildExecutorVerifierDependencies(context);
	startStage(context, "cluster connection");
	delete context.env.AGENT_INFRA_TASK_ACCEPTANCE_FILE;
	delete context.env.AGENT_INFRA_RELAY_KEY_FILE;
	delete context.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
	delete context.env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE;
	delete context.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE;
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
	startStage(context, "deployment repository");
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
	if (ordinaryDeploy && context.phase === "apply")
		context.env.AGENT_INFRA_HELM_REMOTE_SHA256 = createHash("sha256").update(helmRepository).digest("hex");
	capture(context, "git", ["clone", "--quiet", "--depth", "1", "--branch", "main", helmRepository, context.helm]);
	const cloned = capture(context, "git", ["-C", context.helm, "rev-parse", "HEAD"]).trim();
	if (!sha40.test(cloned)) throw new DeployError("DEPLOY_HELM_MAIN_UNREADABLE", "cannot read the deployment repository main");
	const pinned = context.phase === "apply" ? planned : context.inputs.helmCommit ?? main;
	if (pinned !== cloned) pinDeploymentCommit(context, pinned);
	else if (context.phase === "plan") requireDeploymentInputs(context, pinned);
	context.receipt.helmCommit = pinned;
	context.receipt.deploymentRepositoryLayout = deploymentRepositoryLayout(context.helm);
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
	startStage(context, context.inputs.command === "accept" ? "acceptance release" : "release selection");
	prepareRelease(context, context.lane);
	if (identity === "service-account" &&
		(ordinaryDeploy || context.inputs.command === "diff" || context.inputs.command === "rollback")) {
		context.env.AGENT_INFRA_NETWORK_MOUNTS_COMMAND = context.inputs.command;
		context.env.AGENT_INFRA_NETWORK_MOUNTS_HELM_COMMIT = pinned;
		if (context.selectedRevision)
			context.env.AGENT_INFRA_NETWORK_MOUNTS_HISTORY = String(context.selectedRevision);
		if (context.inputs.command === "rollback")
			context.env.AGENT_INFRA_NETWORK_MOUNTS_ROLLBACK_TARGET = String(context.inputs.revision);
	}
	startStage(context, "deployment repository");
	if ((context.inputs.command === "verify" || context.inputs.resume) &&
		context.liveEnvironmentCommit && context.liveEnvironmentCommit !== context.receipt.helmCommit) {
		capture(context, "git", ["-C", context.helm, "fetch", "--quiet", "--depth", "1", "origin", context.liveEnvironmentCommit]);
		capture(context, "git", ["-C", context.helm, "restore", "--worktree", "--source", context.liveEnvironmentCommit, "--", "agent-infra/environments/prod"]);
		lane = JSON.parse(readFileSync(laneFile, "utf8"));
	}
	if (lane.release !== context.lane.release || lane.namespace !== context.lane.namespace)
		throw new DeployError("DEPLOY_LANE_INVALID", "lane.json must target the agent-infra production release and namespace");
	if (context.inputs.command === "status" && typeof lane.cluster?.kubeSystemUid === "string")
		context.statusClusterUid = lane.cluster.kubeSystemUid;
	const paired = lane.ordinaryProductionReadback === 1;
	if (ordinaryDeploy || context.inputs.command === "verify") requireOrdinaryReadback(context, paired);
	if (paired && (ordinaryDeploy || context.inputs.command === "diff" || context.inputs.command === "verify" ||
		context.inputs.command === "rollback" && identity === "service-account")) {
		const entry = fileURLToPath(new URL("./ordinary-production-readback.ts", import.meta.url));
		startStage(context, "executor binding");
		prepareNetworkPolicyVerifier(context);
		capture(context, "pnpm", ["--filter", "agent-infra", "--filter", "@agent-infra/production-action", "install", "--frozen-lockfile", "--ignore-scripts"],
			{ cwd: context.env.GITHUB_WORKSPACE, env: { ...context.env, pnpm_config_registry: "https://registry.npmmirror.com" }, secret: true });
		context.executorRootDependenciesPrepared = true;
		if (ordinaryDeploy || context.inputs.command === "verify")
			context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY = entry;
		if (context.selectedRevision && (ordinaryDeploy || context.inputs.command === "diff")) {
			startStage(context, "deployment repository");
			const values = JSON.parse(capture(context, "helm", ["get", "values", context.lane.release,
				"-n", context.lane.helmHistoryNamespace, "--revision", String(context.selectedRevision), "-o", "json"], { secret: true }));
			const activeReadback = values.ordinaryProductionReadback?.enabled === true;
			requireOrdinaryReadback(context, activeReadback);
			if (activeReadback) context.env.AGENT_INFRA_ORDINARY_READBACK_ENTRY = entry;
		}
	}
	const sourceSha = context.receipt.sourceSha ?? "";

	const needs = sourceNeeds(context.inputs.command);
	if (!needs.checkout) return;
	startStage(context, "App source");
	// Rollback gates validate the currently trusted enforcement code even when the target release predates it.
	const checkoutSha = sourceCheckoutSha(context.inputs.command, sourceSha, context.env.GITHUB_SHA);
	capture(context, process.execPath, [fileURLToPath(new URL("./source-checkout.ts", import.meta.url)), checkoutSha, context.source]);
	context.env.AGENT_INFRA_SOURCE_WORKTREE = context.source;
	if (paired && context.env.AGENT_INFRA_PRODUCTION_IDENTITY === "service-account" &&
		(ordinaryDeploy || context.inputs.command === "verify") && sourceSha !== context.env.GITHUB_SHA)
		requireOrdinaryReadback(context, existsSync(join(context.source, "deploy", "ack", "ordinary-production-readback.ts")));
	// Spec §10.3 「源码传输」: only the App-dependent rendering and validation modules come from the App source.
	if (usesAppSource(context.inputs.command)) selectAppSource(context, sourceSha);
	// Spec §10.3.4 item 1 is complete; a later dependency failure keeps it in the Plan receipt.
	offlineCheck(context, "executor");
	if (context.inputs.command === "diff" || ordinaryDeploy) {
		try {
			const chart = readFileSync(join(context.env.AGENT_INFRA_CHART_DIR!, "Chart.yaml"), "utf8");
			context.selectedProductionRenderer = selectProductionValuesProtocol(chart, text => {
				prepareExecutorYaml(context);
				return parseProductionEnvironmentValues(text);
			}, () => readFileSync(join(context.helm, "agent-infra", "deploy.sh"), "utf8")) === "1";
		} catch (error) {
			const unsupported = error instanceof Error && error.message === "DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED";
			throw new DeployError(unsupported ? "DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED" : "DEPLOY_PRODUCTION_RENDER_CONTRACT_INVALID",
				unsupported ? "the pinned deployment repository does not consume the selected App values contract" :
					"cannot select the App chart's production values contract");
		}
		if (context.selectedProductionRenderer) {
			try {
				const consumer = capture(context, "git", ["--no-replace-objects", "-C", context.helm,
					"show", `${context.receipt.helmCommit}:agent-infra/deploy.sh`], { secret: true });
				context.selectedProductionConsumer = consumer;
				requireSelectedProductionConsumer(context);
			} catch {
				throw changedProductionConsumer();
			}
		}
		if (context.selectedProductionRenderer) sealProductionRenderInputs(context);
		const path = "deploy/ack/chart/files/template-publication.mjs";
		const git = (args: string[]) => capture(context, "git", ["--no-replace-objects", "-C", context.source, ...args]);
		if (git(["ls-tree", checkoutSha, "--", path])) {
			const publication = git(["show", checkoutSha + ":" + path]);
			context.appDerivesPublication = /^export const deploymentDerivedBindings = true;$/mu.test(publication);
			if (publication) {
				context.selectedWorkerCompanion = Buffer.from(publication);
				const values = join(context.work, "publication-worker-values.json");
				writeProductionWorkerOverlay(context, values, productionPublicationWorkerValues(publication));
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
		if (usesAppSource(context.inputs.command)) await loadAppScripts(context);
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

const baselineKubectl = (context: Context) => (args: string[], input?: string) =>
	capture(context, "kubectl", ["--request-timeout=30s", "-n", secretNamespace, ...args], { input, secret: true });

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
	if (plan.kind !== "agent-infra-production-deploy" || plan.schemaVersion !== 1 || plan.phase !== "plan" ||
		plan.command !== "deploy" || !plan.passed || !isDeepStrictEqual(plan.run, run) || plan.helmCommit !== context.receipt.helmCommit)
		throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the native production Plan receipt could not be verified");
	return plan;
}

/** The recorded cutover and the per-tuple attempt cap admit the planned measurements (engineering Spec items 2 and 7). */
async function checkProductionMeasurementLedger(context: Context, tuples: MeasurementTuple[]) {
	let limited: MeasurementTuple[];
	try {
		({ limited } = await createPreflightAttemptStore(baselineKubectl(context)).admission(tuples));
	} catch (error) {
		const message = error instanceof Error ? error.message : "unknown";
		appendFileSync(context.log, `\nPreflight attempt ledger: ${message}\n`);
		if (message === "PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED")
			throw new DeployError("DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED", "the preflight result store lacks the recorded cutover boundary");
		throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "the preflight attempt ledger could not be read");
	}
	if (limited.length > 0)
		throw new DeployError("DEPLOY_PREFLIGHT_ATTEMPT_LIMIT",
			`${limited.length} planned measurement(s) reached ${measurementAttemptLimit} attempts in 24 hours`);
}

async function validateProductionMeasurement(context: Context, tuples: MeasurementTuple[], verifiedPlan?: Receipt) {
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
	await checkProductionMeasurementLedger(context, tuples);
	return { plan, run, sourceCommit, planDigest, identity };
}

function bindProductionMeasurement(context: Context, verified: Awaited<ReturnType<typeof validateProductionMeasurement>>): void {
	const { plan, run, sourceCommit, planDigest, identity } = verified;
	try {
		context.receipt.preflightPodReclaim = reclaimStalePreflightPods((args, input) =>
			capture(context, "kubectl", ["--request-timeout=30s", "-n", productionNamespace, ...args], { secret: true, input }));
	} catch (error) {
		// A stale receiver costs at most one model call; it does not stop this run's measurement.
		appendFileSync(context.log, `\nStale preflight Pod reclaim: ${error instanceof Error ? error.message : "unknown"}\n`);
		context.receipt.preflightPodReclaim = "unavailable";
	}

	const file = join(context.work, "preflight-protection.json");
	const proof = {
		schemaVersion: 2, run: run.id, attempt: run.attempt, planSha256: planDigest,
		approvalRef: plan.approval.required ? `approval-${run.id}-${run.attempt}` : null,
		sourceCommit, tool: context.receipt.preflightTool,
		measurementKeys: plan.preflightMeasurementKeys!,
		authorizationRevision: productionMeasurementAuthorizationRevision(identity.username, identity.groups ?? []),
	};
	writeFileSync(file, JSON.stringify(proof), { mode: 0o400, flag: "wx" });
	if (context.inputs.baselineConfirmation) context.recoveryMeasurementProof = proof;
	context.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE = file;
}

type RecoveryMeasurementProof = Parameters<typeof verifyRecoveryMeasurementChanges>[2];

function recoveryMeasurementProof(context: Context): RecoveryMeasurementProof {
	const proof = context.recoveryMeasurementProof;
	if (!proof || proof.approvalRef !== `approval-${proof.run}-${proof.attempt}`)
		throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "recovery lacks the verified protected Plan binding");
	return proof;
}

async function completeProductionMeasurements(context: Context, snapshot: ResultSnapshot, active?: ResultSnapshot, recovery?: { prepared: RecoveryPreflightStore; current: RecoveryPreflightStore }) {
	const directory = join(context.work, "preflight-adoptions");
	const store = createPreflightAttemptStore(baselineKubectl(context));
	const bindings = readdirSync(directory).map(name => {
		if (!/^[a-f0-9]{64}\.json$/u.test(name))
			throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "unexpected preflight adoption pointer");
		const binding = JSON.parse(readFileSync(join(directory, name), "utf8")) as { tuple: MeasurementTuple; attemptId: string };
		if (name !== measurementTupleKey(binding.tuple) + ".json")
			throw new DeployError("DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE", "the protected measurement does not belong to this adoption");
		return binding;
	});
	try {
		const run = context.receipt.run!;
		if (recovery)
			verifyRecoveryMeasurementChanges(recovery.prepared, recovery.current, recoveryMeasurementProof(context), bindings);
		return await store.completeMeasurements(bindings, snapshot, { run: run.id, attempt: run.attempt }, active, recovery?.current);
	} catch (error) {
		appendFileSync(context.log, `\nPreflight result adoption: ${error instanceof Error ? error.message : "unknown"}\n`);
		throw new DeployError("DEPLOY_PREFLIGHT_ADOPTION_UNCONFIRMED", "this run's measurements could not be confirmed in the result archive");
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

/**
 * Selects the version-derived publication IDs into the executor's render overlay, and lets the deploy authorize its
 * catalog's publications, when the selected App derives their bindings (workflow Spec §10.3.3).
 */
function prepareTemplatePublicationIds(context: Context, verifiedPlan?: Receipt): void {
	delete context.env.AGENT_INFRA_PUBLICATION_DEPLOYMENT;
	let selection: ReturnType<typeof selectPublicationIds>;
	if (context.appDerivesPublication) {
		try {
			selection = selectPublicationIds({
				version: context.receipt.version,
				environment: readProductionPublicationSettings(join(context.helm, "agent-infra")),
				deployed: context.liveValues,
				release: JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")),
			});
		} catch {
			throw new DeployError("DEPLOY_PUBLICATION_IDS_INVALID", "cannot select the standard template publication IDs from the release version");
		}
	}
	const selected = selection && { publicationIds: selection.publicationIds, changed: selection.changed };
	if (verifiedPlan && !isDeepStrictEqual(verifiedPlan.templatePublication, selected))
		throw new DeployError("DEPLOY_RELEASE_MOVED", "the standard template publication IDs differ from the Plan; start a new run");
	if (context.appDerivesPublication && context.inputs.command === "deploy")
		context.env.AGENT_INFRA_PUBLICATION_DEPLOYMENT = JSON.stringify({
			run: context.receipt.run?.id ?? "", attempt: context.receipt.run?.attempt ?? "",
			approval: context.phase === "apply" ? context.env.APPROVAL_RESULT ?? "" : "plan", version: context.receipt.version ?? "",
		});
	if (!selection || !selected) return;
	const current = context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE;
	const file = current ?? join(context.work, "publication-worker-values.json");
	const companion = current ? readProductionWorkerOverlay(context, current) : {};
	writeProductionWorkerOverlay(context, file, { ...companion, ...selection.values });
	context.receipt.templatePublication = selected;
	appendFileSync(context.log, `\nstandard template publication IDs: ${JSON.stringify(selected)}\n`);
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

function changedProductionConsumer() {
	return new DeployError("DEPLOY_PRODUCTION_RENDER_ENVIRONMENT_CHANGED", "the values consumer differs from the pinned deployment commit");
}

function requireSelectedProductionConsumer(context: Context): void {
	const entry = join(context.helm, "agent-infra", "deploy.sh");
	try {
		if (context.selectedProductionConsumer && lstatSync(entry).isFile() &&
			readFileSync(entry, "utf8") === context.selectedProductionConsumer) return;
	} catch { /* Do not disclose deployment file details. */ }
	throw changedProductionConsumer();
}

const productionValuesLayers = ["values-prod.yaml", "values-generic-chart-prod.yaml"];
const renderMeasurementFiles = [profileKey, ...adoptionKeys, "api/claude-paseo-candidate-binding.json", "worker/claude-paseo-candidate-binding.json"];
const commandMeasuresProduction = (command?: string) => command === "preflight" || command === "preflight-retained";
const productionRenderSha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function productionRenderInputsChanged() {
	return new DeployError("DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED", "the selected production render inputs changed");
}

// Bind the approved filesystem inputs before calling the registry, Helm, or the private consumer.
function productionRenderInputDigest(context: Context, measurements = false, materialize?: ReturnType<typeof baselineFiles>) {
	try {
		const root = realpathSync(join(context.helm, "agent-infra"));
		const secret = ".secrets/prod";
		const source = context.selectedRelease!.source.sha;
		const measured = new Set(["config", `release-config/${source}`].flatMap(directory =>
			renderMeasurementFiles.map(name => join(secret, directory, name))));
		const digest = createHash("sha256");
		const visit = (name: string): void => {
			// Measurements and their supporting evidence have their own admission and restore paths.
			if (!measurements && (measured.has(name) ||
				/^\.secrets\/prod\/(?:release-config\/[a-f0-9]{40}\/)?evidence(?:\/|$)/u.test(name))) return;
			const path = join(root, name);
			const entry = lstatSync(path, { throwIfNoEntry: false });
			if (!entry) {
				if (measurements) digest.update(JSON.stringify([name, null]));
				return;
			}
			if (entry.isDirectory()) {
				if (measurements || productionValuesLayers.includes(name)) throw new Error();
				for (const child of readdirSync(path).sort()) visit(join(name, child));
				return;
			}
			const link = entry.isSymbolicLink() ? readlinkSync(path) : undefined;
			const target = realpathSync(path);
			const resolved = relative(root, target);
			if (!resolved || resolved === ".." || resolved.startsWith("../") || isAbsolute(resolved) ||
				!lstatSync(target).isFile() || (link && productionValuesLayers.includes(name))) throw new Error();
			const bytes = readFileSync(target);
			const secretPath = relative(secret, name);
			const baselineBytes = materialize?.[secretPath];
			if (baselineBytes !== undefined) {
				if (bytes.toString("base64") !== baselineBytes || materialize?.[relative(secret, resolved)] !== baselineBytes)
					throw new Error();
				// Secret baseline writes the verified bytes into their original managed path.
				digest.update(JSON.stringify([name, undefined, name, productionRenderSha(bytes)]));
			} else digest.update(JSON.stringify([name, link, resolved, productionRenderSha(bytes)]));
		};
		for (const path of measurements ? measured : [...productionValuesLayers, "environments/prod", secret, "releases"]) visit(path);
		return digest.digest("hex");
	} catch {
		throw productionRenderInputsChanged();
	}
}

function sealProductionRenderInputs(context: Context) {
	const root = join(context.helm, "agent-infra");
	for (const file of productionValuesLayers) {
		const committed = capture(context, "git", ["--no-replace-objects", "-C", context.helm,
			"show", `${context.receipt.helmCommit}:agent-infra/${file}`], { secret: true });
		if (!lstatSync(join(root, file)).isFile() || readFileSync(join(root, file), "utf8") !== committed)
			throw productionRenderInputsChanged();
	}
	context.productionRenderInputs = { fixed: productionRenderInputDigest(context), measured: productionRenderInputDigest(context, true), overlays: new Map() };
}

function requireProductionRenderInputs(context: Context, measurementsMayChange = false) {
	const sealed = context.productionRenderInputs;
	if (sealed && ((sealed.materializedFixed ?? sealed.fixed) !== productionRenderInputDigest(context) ||
		(!measurementsMayChange && sealed.measured !== productionRenderInputDigest(context, true))))
		throw productionRenderInputsChanged();
}

function prepareProductionBaselineMaterialization(context: Context, root: string) {
	const sealed = context.productionRenderInputs;
	if (!sealed) return;
	if (sealed.materializedFixed !== undefined) throw productionRenderInputsChanged();
	requireSelectedProductionWriteInputs(context);
	const approved = baselineFiles(root);
	const fixed = productionRenderInputDigest(context, false, approved);
	const measured = productionRenderInputDigest(context, true, approved);
	requireSelectedProductionWriteInputs(context);
	return () => {
		if (!context.receipt.secretBaseline?.readbackVerified || fixed !== productionRenderInputDigest(context) ||
			measured !== productionRenderInputDigest(context, true)) throw productionRenderInputsChanged();
		sealed.materializedFixed = fixed;
		sealed.measured = measured;
		requireSelectedProductionWriteInputs(context);
	};
}

function adoptProductionMeasurementInputs(context: Context) {
	const sealed = context.productionRenderInputs;
	if (sealed) {
		requireProductionRenderInputs(context, true);
		sealed.measured = productionRenderInputDigest(context, true);
	}
}

function readProductionWorkerOverlay(context: Context, file: string) {
	const sealed = context.productionRenderInputs;
	try {
		const bytes = readFileSync(file);
		if (sealed && (!lstatSync(file).isFile() || sealed.overlays.get(file) !== productionRenderSha(bytes)))
			throw productionRenderInputsChanged();
		return JSON.parse(bytes.toString("utf8"));
	} catch (error) {
		throw sealed ? productionRenderInputsChanged() : error;
	}
}

function writeProductionWorkerOverlay(context: Context, file: string, values: unknown, immutable = false) {
	const bytes = JSON.stringify(values);
	writeFileSync(file, bytes, immutable ? { mode: 0o400, flag: "wx" } : { mode: 0o600 });
	context.productionRenderInputs?.overlays.set(file, productionRenderSha(bytes));
	context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE = file;
}

function sameProductionChart(source: string, staged: string): boolean {
	const sourceEntry = lstatSync(source);
	const stagedEntry = lstatSync(staged);
	if (sourceEntry.isFile() && stagedEntry.isFile()) return readFileSync(source).equals(readFileSync(staged));
	if (!sourceEntry.isDirectory() || !stagedEntry.isDirectory()) return false;
	const names = readdirSync(source).sort();
	return isDeepStrictEqual(names, readdirSync(staged).sort()) &&
		names.every(name => sameProductionChart(join(source, name), join(staged, name)));
}

function requireSelectedProductionApp(context: Context): void {
	try {
		const chart = context.env.AGENT_INFRA_CHART_DIR!;
		const sourceChart = join(context.source, "deploy/ack/chart");
		const worker = context.selectedWorkerCompanion;
		requireAppSourceChart(context.source, "DEPLOY_PRODUCTION_RENDER_APP_CHANGED");
		const changed = capture(context, "git", ["--no-replace-objects", "-C", context.source, "status",
			"--porcelain", "--untracked-files=all", "--ignored=matching", "--", "deploy/ack/chart"], { secret: true }).trim();
		if (changed || !worker?.length || !sameProductionChart(sourceChart, chart) ||
			!readFileSync(join(sourceChart, "files/template-publication.mjs")).equals(worker)) throw new Error();
		const overlay = context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE!;
		if (dirname(overlay) !== context.work || !lstatSync(overlay).isFile()) throw new Error();
		if (readProductionWorkerOverlay(context, overlay).configuration?.worker?.["template-publication.mjs"] !== worker.toString("base64"))
			throw new Error();
	} catch (error) {
		if (error instanceof DeployError) throw error;
		throw new DeployError("DEPLOY_PRODUCTION_RENDER_APP_CHANGED", "the App chart or Worker companion differs from the selected source");
	}
}

function changedProductionRelease() {
	return new DeployError("DEPLOY_PRODUCTION_RENDER_RELEASE_CHANGED", "the release receipt differs from the selected publication");
}

function requireSelectedProductionRelease(context: Context): DeploymentRelease {
	try {
		const file = join(context.work, "release.json");
		if (context.env.AGENT_INFRA_RELEASE_FILE !== file) throw new Error();
		const selected = context.selectedRelease;
		if (selected && privateBytesSync(file).equals(Buffer.from(JSON.stringify(selected)))) return selected;
	} catch { /* Keep private filesystem and receipt details out of the diagnostic. */ }
	throw changedProductionRelease();
}

function validateSelectedProductionInputs(context: Context, measurementsMayChange = false) {
	const release = requireSelectedProductionRelease(context);
	const head = (root: string) => capture(context, "git", ["--no-replace-objects", "-C", root, "rev-parse", "HEAD"], { secret: true }).trim();
	if (head(context.helm) !== context.receipt.helmCommit)
		throw new DeployError("DEPLOY_PRODUCTION_RENDER_ENVIRONMENT_CHANGED", "the production render environment differs from the selected commit");
	if (head(context.source) !== release.source.sha)
		throw new DeployError("DEPLOY_PRODUCTION_RENDER_APP_CHANGED", "the App checkout differs from the selected source");
	requireSelectedProductionApp(context);
	requireProductionRenderInputs(context, measurementsMayChange);
	return release;
}

function requireSelectedProductionWriteInputs(context: Context): void {
	if (!context.selectedProductionRenderer) return;
	validateSelectedProductionInputs(context);
	requireSelectedProductionConsumer(context);
}

function stageSelectedProductionValues(context: Context, root: string, pending: boolean) {
	const release = validateSelectedProductionInputs(context);
	const validateSelection = () => validateSelectedProductionInputs(context);

	const directory = mkdtempSync(join(realpathSync(context.work), "production-render-"));
	const generated = join(directory, "values.json");
	const missing = join(directory, "missing-validations");
	const cleanup = () => rmSync(directory, { recursive: true, force: true });
	try {
		const result = renderSelectedProductionValues({
			root, environment: "prod", release, publishedPrefix: productionPublishedPrefix,
			workerCompanion: context.selectedWorkerCompanion,
		}, { pending, allowMissingNonCodex: !pending, requireReleaseBindings: true, workerCompanionInOverlay: true },
		{ executorRuntime: context.evaluationInput?.runtime ?? "" });
		writeFileSync(generated, result.json, { mode: 0o600, flag: "wx" });
		writeFileSync(missing, result.missing.join("\n"), { mode: 0o600, flag: "wx" });
		const confirm = () => {
			try {
				const matches = (path: string, expected: string) => {
					const entry = lstatSync(path);
					return entry.isFile() && (entry.mode & 0o777) === 0o600 && readFileSync(path).equals(Buffer.from(expected));
				};
				if (matches(generated, result.json) && matches(missing, result.missing.join("\n"))) return;
			} catch { /* Avoid including paths or values in the public result. */ }
			throw productionRenderInputsChanged();
		};
		return { generated, missing, directory, validateSelection, confirm, cleanup };
	} catch (error) {
		cleanup();
		const code = error instanceof Error && /^[A-Z][A-Z0-9_]{3,80}$/u.test(error.message)
			? error.message : "DEPLOY_PRODUCTION_RENDER_VALUES_INVALID";
		throw new DeployError(code, "cannot generate the selected production values");
	}
}

function renderSelectedProductionPreflight(context: Context, root: string, manifest: string): void {
	const lane = context.lane!;
	const chart = context.env.AGENT_INFRA_CHART_DIR!;
	const kubeconfig = confirmProductionKubeconfig(context, context.env);
	const kube = (...args: string[]) =>
		capture(context, "kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], { secret: true });
	const deployment = JSON.parse(readFileSync(join(root, "environments/prod/lane.json"), "utf8"));
	const installation = JSON.parse(readFileSync(join(root, ".secrets/prod/material/installation.json"), "utf8"));
	const cluster = kube("get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}").trim();
	if (!cluster || cluster !== deployment.cluster?.kubeSystemUid)
		throw new DeployError("DEPLOY_PRODUCTION_RENDER_CLUSTER_INVALID", "the cluster does not match the pinned production lane");
	const { metadata } = JSON.parse(kube("get", "namespace", lane.namespace, "-o", "json"));
	if (!metadata?.uid || metadata.uid !== installation.namespaceUid ||
		metadata.labels?.["agent-infra.agora.io/environment"] !== "prod" || !installation.installationId ||
		metadata.labels?.["agent-infra.agora.io/bootstrap-id"] !== installation.installationId)
		throw new DeployError("DEPLOY_PRODUCTION_RENDER_NAMESPACE_INVALID", "the namespace does not match the pinned production installation");
	if (lane.helmHistoryNamespace !== lane.namespace && !readHistory(context, 10)?.some(entry => entry.status === "deployed"))
		throw new DeployError("DEPLOY_HISTORY_UNREADABLE", "the migrated production history has no deployed revision");

	const staged = stageSelectedProductionValues(context, root, true);
	try {
		const layers = [join(root, "values-prod.yaml"), join(root, "values-generic-chart-prod.yaml"), staged.generated];
		if (context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE) layers.push(context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE);
		const values = layers.flatMap(path => ["-f", path]);
		if (lane.namespace !== lane.helmHistoryNamespace) {
			const schema = JSON.parse(readFileSync(join(chart, "values.schema.json"), "utf8"));
			if (schema.properties?.workloadNamespace?.type !== "string")
				throw new DeployError("CACHE_CHART_WORKLOAD_NAMESPACE_UNSUPPORTED", "the App chart does not support the workload namespace");
			values.push("--set-string", `workloadNamespace=${lane.namespace}`);
		}
		const ordinary = pendingOrdinaryProductionReadbackEnabled(layers);
		values.push("--set-json", ordinary ? "automaticTemplatePublication.publicationIds={}" : 'automaticTemplatePublication={"enabled":false}',
			"--set-json", "publicationAdminIngress=null");
		const kubeVersion = JSON.parse(kube("version", "-o", "json")).serverVersion?.gitVersion;
		if (typeof kubeVersion !== "string" || !/^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(kubeVersion))
			throw new DeployError("DEPLOY_PRODUCTION_RENDER_SERVER_VERSION_INVALID", "the cluster version is unavailable");
		const target = ["-n", lane.helmHistoryNamespace, "--kube-version", kubeVersion];
		capture(context, "helm", ["lint", chart, "--strict", ...target, ...values], { secret: true, step: "preflight-manifest" });
		const rendered = capture(context, "helm", ["template", lane.release, chart, ...target, ...values], { secret: true, step: "preflight-manifest" });
		const registryManifest = join(staged.directory, "manifest.yaml");
		writeFileSync(registryManifest, rendered, { mode: 0o600, flag: "wx" });
		const identity = productionActionFile(registryManifest, rendered);
		const started = Date.now();
		const registry = productionRegistryAdmission(context, root, registryManifest, context.env, () => {
			confirmProductionKubeconfig(context, context.env);
			confirmProductionActionFile(registryManifest, identity);
			staged.confirm();
			staged.validateSelection();
			requireSelectedProductionConsumer(context);
		});
		if (registry) {
			recordStep(context, "preflight-manifest", 1, started, registry);
			throw new DeployError("DEPLOY_COMMAND_FAILED", "the production template Registry admission failed");
		}
		if (context.evaluationInput) {
			try { requireProductionEvaluationRender(context.evaluationInput, rendered, lane.helmHistoryNamespace); }
			catch (error) { evaluationFailure(error); }
		}
		writeFileSync(manifest, redactEvaluationOutput(context, rendered), { mode: 0o600 });
	} finally {
		staged.cleanup();
	}
}

export function preflightManifest(context: Context, manifest: string): void {
	startStage(context, "preflight-manifest");
	const laneRoot = join(context.helm, "agent-infra");
	if (context.inputs.command === "verify" || context.inputs.resume) {
		const lane = context.lane!;
		if (!context.selectedRevision) throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "no deployed revision to verify");
		const deployed = capture(context, "helm", ["get", "manifest", lane.release, "-n", lane.helmHistoryNamespace ?? lane.namespace, "--revision", String(context.selectedRevision)], { secret: true });
		const staged = context.liveValues?.chartSecrets?.items?.["agent-infra-evaluation-storage"]?.data?.["runtime.json"];
		writeFileSync(manifest, typeof staged === "string" && staged ? deployed.replaceAll(staged, "[redacted]") : deployed,
			{ mode: 0o600 });
	} else if (context.selectedProductionRenderer) {
		const renderContext: Context = context.diagnostics.enabled ? context : { ...context, diagnostics: { enabled: true } };
		startStage(renderContext, "preflight-manifest");
		const stage = renderContext.diagnostics.stage!;
		try {
			renderSelectedProductionPreflight(renderContext, laneRoot, manifest);
			offlineCheck(context, "render", "image-bindings", "cache-groups");
		} catch (error) {
			if (!context.receipt.steps.slice(stage.firstStep).some(step => step.stageCode === stage.code)) {
				const code = error instanceof DeployError ? error.code : "DEPLOY_PRODUCTION_RENDER_VALUES_INVALID";
				recordStep(renderContext, stage.name, 1, stage.started, code);
			}
			throw error;
		}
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
		if (!existsSync(manifest)) writeFileSync(manifest, "", { mode: 0o600, flag: "wx" });
		capture(context, join(laneRoot, "deploy.sh"), ["prod", "preflight-manifest", manifest], { secret: true, step: "preflight-manifest" });
		offlineCheck(context, "render", "image-bindings", "cache-groups");
	}
}

async function prepareProductionImageCaches(context: Context, planned?: Receipt): Promise<{ manifest?: string; confirm?: () => void }> {
	startStage(context, "image cache selection");
	const planMoved = () => new DeployError("DEPLOY_IMAGE_CACHE_PLAN_MOVED", "production ImageCache selection changed after Plan");
	const schemaPath = join(context.env.AGENT_INFRA_CHART_DIR!, "values.schema.json");
	const schema = existsSync(schemaPath) ? JSON.parse(readFileSync(schemaPath, "utf8")) : undefined;
	const supported = Boolean(schema?.properties?.imageCaches?.properties?.productionPrewarm);

	const scope = context.lane!;
	const revision = context.selectedRevision!;
	const manifest = join(context.work, "preflight-worker.yaml");
	const existing = context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE;
	const companion = supported && existing ? readProductionWorkerOverlay(context, existing) : {};
	const overlay = join(context.work, "production-prewarm-values.json");
	const useOverlay = (productionPrewarm: unknown) => {
		writeProductionWorkerOverlay(context, overlay, { ...companion, imageCaches: { ...companion.imageCaches, productionPrewarm } });
	};
	if (supported) useOverlay({ inspect: true });
	try {
		preflightManifest(context, manifest);
	} finally {
		if (existing) context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE = existing;
		else delete context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE;
	}
	const candidate = readFileSync(manifest, "utf8");
	startStage(context, "image cache selection");
	const inspected = supported && /^# agent-infra-image-cache-inputs: /mu.test(candidate);
	// Read the stored manifest for a cache comparison only when the adopted values or rendered candidate declare caches.
	const baselineMayHaveCaches = revision > 0 && context.liveValues?.imageCaches?.enabled === true;
	const candidateMayHaveCaches = /^kind:[ 	]*(?:ImageCache|"ImageCache"|'ImageCache')[ 	]*(?:#.*)?$/mu.test(candidate);
	if (!inspected && planned?.imageCachePreparation?.sha256) throw planMoved();
	if (!inspected && !baselineMayHaveCaches && !candidateMayHaveCaches && !planned?.imageCachePreparation)
		return { manifest };
	prepareExecutorYaml(context);
	const { planProductionImageCache } = await import("./production-image-cache.ts");
	const select = () => planProductionImageCache({
		scope, revision, candidate, supported, baseValues: context.liveValues,
		compatibilityOnly: planned?.imageCachePreparation?.mode === "unknown",
		baseline: () => releaseManifest(context, revision),
		liveStrict: () => {
			const name = `${scope.namespace}-session-image-cache`;
			const raw = capture(context, "kubectl", [
				"--request-timeout=30s", "get", "validatingadmissionpolicy", name, "--ignore-not-found", "-o", "json",
			], { secret: true });
			if (!raw.trim()) return context.env.ACK_IMAGE_CACHE_REQUIRED === "true";
			const resource = JSON.parse(raw);
			if (resource.kind !== "ValidatingAdmissionPolicy" || resource.metadata?.name !== name)
				throw new Error("DEPLOY_IMAGE_CACHE_EVIDENCE_INVALID");
			return true;
		},
		inventory: () => JSON.parse(capture(context, "kubectl", [
			"--request-timeout=30s", "get", "--raw", "/apis/eci.alibabacloud.com/v1/imagecaches",
		], { secret: true })),
	});
	const selection = select();
	if (selection.values) {
		useOverlay(selection.values);
		preflightManifest(context, manifest);
	}
	startStage(context, "image cache selection");
	const report = selection.receipt(readFileSync(manifest, "utf8"));
	context.receipt.imageCachePreparation = report;
	if (context.inputs.command === "deploy" && report.mode === "conflict")
		throw new DeployError("DEPLOY_IMAGE_CACHE_CONFLICT", "a historical production ImageCache has conflicting identity or spec");
	if (context.phase === "apply" && (planned?.imageCachePreparation || report.sha256) &&
		!isDeepStrictEqual(planned?.imageCachePreparation, report))
		throw planMoved();
	return {
		manifest,
		confirm() {
			if (!selection.sha256) return;
			startStage(context, "image cache selection");
			const observed = select();
			if (context.selectedRevision !== revision || observed.sha256 !== selection.sha256)
				throw new DeployError("DEPLOY_IMAGE_CACHE_PLAN_MOVED", "production ImageCache selection changed before the write");
		},
	};
}

async function preparation(context: Context, renderedCandidate?: string) {
	startStage(context, "preflight results");
	const laneRoot = join(context.helm, "agent-infra");
	const root = join(laneRoot, ".secrets", "prod");
	const source = context.receipt.sourceSha!;
	const kubectl = ["--request-timeout=30s", "-n", secretNamespace];
	const readResults = () => JSON.parse(capture(context, "kubectl", [...kubectl, "get", "secret", resultSecret, "-o", "json"], { secret: true }));
	const secret = readResults();
	const recovery = context.inputs.baselineConfirmation ? readRecoveryPreflightStore(secret) : undefined;
	const version = secret.metadata?.resourceVersion;
	if (typeof version !== "string" || !version) throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "missing result Secret version");
	const encoded = secret.data?.["results.gz"];
	const stored = recovery ? [] : unpack(encoded);

	// Use the selected release's actual Worker manifest for both cache selection and measurement.
	const manifest = renderedCandidate ?? join(context.work, "preflight-worker.yaml");
	if (!renderedCandidate) preflightManifest(context, manifest);
	// Select the dependency from the chart's actual rendered CREATE validation,
	// including when diff is proposing a dual-compute candidate over a single-compute
	// release. The recovery helper independently verifies the policy and binding.
	const rendered = readFileSync(manifest, "utf8");
	const manifestInput = productionActionFile(manifest, rendered);
	const releaseFile = context.env.AGENT_INFRA_RELEASE_FILE;
	const releaseContents = releaseFile ? readFileSync(releaseFile, "utf8") : undefined;
	const laneInput = readProtected(laneRoot, "environments/prod", "lane.json");
	const selectedRoot = lstatSync(laneRoot, { bigint: true });
	await bindHistoricalSdkCapacityOriginals(context, rendered);
	const dualSessionAdmission = rendered.includes(`${context.lane!.namespace}-session-network-compute`) &&
		rendered.includes(') in ["eci","acs"]');
	const cacheTool = bindDispatchPreflightTool(context, "template-preflight-cache-status.ts");
	if (dualSessionAdmission) {
		prepareNetworkPolicyVerifier(context);
		if (!context.executorRootDependenciesPrepared) buildExecutorVerifierDependencies(context);
	}
	const status = (forceCurrent = false, forceRetained = false) => {
		// Admission refreshes this receipt from the same selected release between cache queries.
		const releaseInput = releaseFile ? productionActionFile(releaseFile, releaseContents) : undefined;
		const env = { ...context.env,
			AGENT_INFRA_PREFLIGHT_FORCE_CURRENT: forceCurrent ? "1" : "0",
			AGENT_INFRA_PREFLIGHT_FORCE_RETAINED: forceRetained ? "1" : "0",
		};
		detachArtifactEnvironment(env);
		delete env.NODE_OPTIONS;
		delete env.NODE_PATH;
		const confirm = () => {
			confirmProductionKubeconfig(context, env);
			confirmProductionActionFile(manifest, manifestInput);
			if (env.AGENT_INFRA_RELEASE_FILE !== releaseFile) throw productionRenderInputsChanged();
			if (releaseFile && releaseInput) confirmProductionActionFile(releaseFile, releaseInput);
			try {
				const root = lstatSync(laneRoot, { bigint: true });
				if (!root.isDirectory() || root.dev !== selectedRoot.dev || root.ino !== selectedRoot.ino || realpathSync(laneRoot) !== laneRoot)
					throw new Error();
				laneInput.confirm();
			} catch { throw productionRenderInputsChanged(); }
			requireProductionRenderInputs(context);
			cacheTool.confirm();
		};
		confirm();
		try {
			return parseStatus(capture(context, process.execPath, [cacheTool.file, "--deployment-root", laneRoot,
				"--env", "prod", "--cache-status", "--rendered", manifest],
			{ cwd: context.helm, secret: true, step: "preflight results", env }));
		} finally { confirm(); }
	};
	startStage(context, "preflight results");
	const verifying = context.inputs.command === "verify" || Boolean(context.inputs.resume);
	const archived = unpack(context.livePreflightArchive);
	const live = context.livePreflight ?? {};
	const matchesLive = (files: Record<string, string>, keys: string[]) =>
		keys.every(key => typeof live[key] === "string" && files[key] === live[key]);
	const matchesActive = (snapshot: ResultSnapshot) => snapshot.source === context.liveSource &&
		(snapshot.capacity === context.liveCapacityHash || (!snapshot.codexOnly && snapshot.capacity === context.legacyCapacityHash)) &&
		matchesLive(snapshot.files, [profileKey, ...snapshotAdoptionKeys(snapshot)]);
	if (context.livePreflightArchive && (archived.length !== 1 || !matchesActive(archived[0]!)))
		throw new DeployError("DEPLOY_PREFLIGHT_ARCHIVE_INVALID", "current Helm revision does not match its archived results");
	if (recovery && (context.selectedRevision !== historicalProductionBaseline.revision || !archived[0]))
		throw new DeployError("DEPLOY_PREFLIGHT_ARCHIVE_INVALID", "recovery requires the mounted original r176 archive");
	const active = archived[0] ?? stored.find(matchesActive);
	if (verifying && context.liveBaselineHash) {
		restoreSecretBaseline(root, source, context.liveBaselineScoped === true, context.liveBaselineHash, baselineKubectl(context), !!active);
		if (active) restore(root, source, context.liveBaselineScoped === true, active);
	}
	let checked = status();
	const isSelected = (item: ResultSnapshot) => item.source === source && item.capacity === checked.capacityInputSha256;
	const candidates = verifying || recovery ? (active ? [active] : []) : [
		...[...archived, ...stored].filter(isSelected), ...[...archived, ...stored].filter(item => !isSelected(item)),
	];
	let selected: ResultSnapshot | undefined;
	let matchingCapacity = context.liveSource === source && context.liveCapacityHash === checked.capacityInputSha256;
	for (const candidate of candidates) {
		// Try all exact historical results before using an older snapshot to seed remeasurement.
		if (selected && !isSelected(candidate)) break;
		requireProductionRenderInputs(context);
		restore(root, source, checked.releaseScoped, candidate, checked.codexOnly);
		adoptProductionMeasurementInputs(context);
		checked = status();
		selected = candidate;
		matchingCapacity = candidate.capacity === checked.capacityInputSha256 && (!recovery || candidate.source === source);
		if (matchingCapacity && checked.current && checked.retained) break;
	}
	let profilesMatch = matchingCapacity && checked.sameInstallation;
	let adoptionsMatch = matchingCapacity;
	if (!selected && !recovery) {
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
	let committed: RecoveryPreflightStore | undefined;
	const readRecoveryResults = (measured = false) => {
		const observed = readRecoveryPreflightStore(readResults());
		if (!measured) {
			if (!isDeepStrictEqual(observed, committed ?? recovery))
				throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "the bound recovery results changed");
		} else {
			verifyRecoveryMeasurementChanges(recovery!, observed, recoveryMeasurementProof(context));
		}
		return observed;
	};
	return {
		ready: current && retained,
		manifest,
		measurementTuples,
		snapshot: () => exportSnapshot(root, source, checked),
		releaseScoped: checked.releaseScoped,
		verifyPreparedResults(baseline: BaselineObject) {
			if (recovery) {
				verifyPreparedRecoveryResults(recovery, baseline);
				readRecoveryResults();
			}
		},
		verifyCommittedResults() {
			if (committed) readRecoveryResults();
		},
		finish(admitMeasurement: () => void) {
			if (!current || !retained) {
				startStage(context, "preflight measurement");
				if (!context.env.AGENT_INFRA_RELAY_KEY_FILE)
					throw new DeployError("DEPLOY_PREFLIGHT_RELAY_MISSING", "preflight needs its protected Relay key");
				// The measured App's pure helpers and the executor's runner use separate lockfile closures.
				const env = { ...context.env, pnpm_config_registry: "https://registry.npmmirror.com" };
				const cwd = context.env.GITHUB_WORKSPACE!;
				capture(context, "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", "agent-infra",
					"--filter", "@agent-infra/platform-worker...", "--filter", "@agent-infra/model-catalog..."], { env, cwd });
				capture(context, "pnpm", ["--filter", "@agent-infra/agent-runtime...", "--filter", "@agent-infra/model-catalog...", "run", "build"], { env, cwd });
				// A real-model measurement fails on relay or turn-time noise; retry the step in this Apply, each round a new
				// registered attempt (cap per tuple), measuring only what is still missing.
				const transient = (codes: string[]) => !codes.includes("PREFLIGHT_ATTEMPT_LIMIT_REACHED") &&
					codes.some(code => /^TEMPLATE_REAL_MODEL_[A-Z_]+$|^ACK_TEMPLATE_PREFLIGHT_[A-Z_]+_(RENEWAL_TIMEOUT|ABORTED)$/u.test(code));
				const measure = (command: PreflightCommand) => {
					const name = measurementStep[command];
					for (let round = 1; ; round++) {
						if (recovery) readRecoveryResults(true);
						admitMeasurement();
						// Current preflight also uses this flag when replacing same-key capacity evidence.
						const env = { ...context.env, AGENT_INFRA_PREFLIGHT_FORCE_RETAINED: remeasureRetained && round === 1 ? "1" : "0" };
						const measurementContext = { ...context, env };
						const { exitCode, output } = context.selectedProductionRenderer
							? productionCommand(measurementContext, command) : step(measurementContext, name, [command]);
						adoptProductionMeasurementInputs(context);
						if (exitCode === 0) return;
						appendMeasurementLogs(context, output);
						// The registration CAS can reach the cap after the read before measuring (engineering Spec item 2).
						// Search every code, since the step receipt keeps only the first three.
						const codes = stepErrorCodes(output, Infinity);
						if (codes.includes("PREFLIGHT_ATTEMPT_LIMIT_REACHED"))
							throw new DeployError("DEPLOY_PREFLIGHT_ATTEMPT_LIMIT",
								`a planned measurement reached ${measurementAttemptLimit} attempts in 24 hours when it was registered`);
						if (round < measurementRounds && transient(codes)) {
							console.log(`${name}: transient model failure, round ${round + 1} of ${measurementRounds}`);
							continue;
						}
						throw new DeployError("DEPLOY_STEP_FAILED", `${name} failed; see the command output Secret`);
					}
				};
				if (!current) measure("preflight");
				if (remeasureRetained || !status().retained) measure("preflight-retained");
				checked = status();
				if (!checked.sameInstallation || !checked.current || !checked.retained)
					throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "template validation or capacity evidence is incomplete");
				context.receipt.preflight = "measured";
			}
		},
		async publish(checkDiff: (snapshot: ResultSnapshot) => void, admitResultWrite: () => void, consumed?: BaselineObject): Promise<boolean> {
			startStage(context, "result publication");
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
			startStage(context, "result publication");
			if (recovery) {
				const measured = context.receipt.preflight === "measured";
				const observed = readRecoveryResults(measured);
				if (measured) {
					const adopted = await completeProductionMeasurements(context, snapshot, active, { prepared: recovery, current: observed });
					committed = adopted && readRecoveryPreflightStore(adopted);
				} else {
					if (!isDeepStrictEqual(snapshot, active))
						throw new DeployError("DEPLOY_PREFLIGHT_ARCHIVE_INVALID", "recovery reuse did not export the original archive");
					const { patch, data, annotations } = recoveryResultPatch(observed, snapshot, active!, consumed?.marker ?? "");
					const file = join(context.work, "recovery-preflight-results.patch");
					writeFileSync(file, JSON.stringify(patch), { mode: 0o600, flag: "wx" });
					try {
						committed = readRecoveryPreflightStore(JSON.parse(capture(context, "kubectl",
							[...kubectl, "patch", "secret", resultSecret, "--type=json", "--patch-file", file, "-o", "json"], { secret: true })));
						verifyRecoveryResultCommit(observed, committed, { data });
						if (!isDeepStrictEqual(committed.metadata.annotations, annotations))
							throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "the result commit did not bind the consumed baseline");
					} finally { rmSync(file, { force: true }); }
				}
				if (!committed) throw new DeployError("DEPLOY_PREFLIGHT_ADOPTION_UNCONFIRMED", "recovery result publication was not committed");
				readRecoveryResults();
				return true;
			}
			if (context.receipt.preflight === "measured") await completeProductionMeasurements(context, snapshot, archived.length ? undefined : active);
			const current = JSON.parse(capture(context, "kubectl", [...kubectl, "get", "secret", resultSecret, "-o", "json"], { secret: true }));
			if (current.metadata?.uid !== secret.metadata?.uid || typeof current.metadata?.resourceVersion !== "string" ||
				(context.receipt.preflight !== "measured" && current.metadata.resourceVersion !== version))
				throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "the original result Secret changed before adoption");
			const currentEncoded = current.data?.["results.gz"];
			let room: number;
			try {
				room = preflightResultByteLimit(current.data ?? {});
			} catch (error) {
				appendFileSync(context.log, `\nPreflight attempt ledger: ${error instanceof Error ? error.message : "unknown"}\n`);
				throw new DeployError("DEPLOY_PREFLIGHT_STORE_INVALID", "the preflight attempt ledger could not be read");
			}
			const payload = pack(snapshot, unpack(currentEncoded), archived.length ? undefined : active, room);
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

/** Rounds of one measurement step in an Apply; each round registers new attempts under the per-tuple cap. */
const measurementRounds = 3;

/** Copies the tail of each failed measurement's runner logs into the protected command output (it stays in the cluster). */
function appendMeasurementLogs(context: Context, output: string): void {
	const work = realpathSync(context.work);
	const named = new Set<string>();
	const discovered = new Set<string>();
	function collect(file: string, files: Set<string>): void {
		try {
			const path = realpathSync(file);
			if (path.startsWith(work + "/") && !named.has(path) && lstatSync(path).isFile()) files.add(path);
		} catch {
			appendFileSync(context.log, `\nmeasurement log ${file} unreadable\n`);
		}
	}
	function append(path: string, kib: number): void {
		try {
			// Redact before truncation so the cut cannot expose part of a sensitive value.
			const bytes = Buffer.from(redactEvaluationOutput(context, readFileSync(path, "utf8")));
			let start = Math.max(0, bytes.length - kib * 1024);
			while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
			appendFileSync(context.log, `\n--- measurement log ${path} (last ${kib} KiB) ---\n${bytes.toString("utf8", start)}\n--- end ---\n`);
		} catch {
			appendFileSync(context.log, `\nmeasurement log ${path} unreadable\n`);
		}
	}
	for (const [, file] of output.matchAll(/see (\/[^\s;]+\.log)\b/gu)) collect(file!, named);
	for (const [, directory] of output.matchAll(/^run directory: (\/\S+)$/gmu)) {
		if (discovered.size === 16) break;
		try {
			const root = realpathSync(directory!);
			if (root !== work && !root.startsWith(work + "/")) continue;
			for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
				if (entry.endsWith(".log")) collect(join(root, entry), discovered);
				if (discovered.size === 16) break;
			}
		} catch {
			appendFileSync(context.log, `\nmeasurement run directory ${directory} unreadable\n`);
		}
	}
	// The compressed Secret keeps the end of the output when it exceeds its budget.
	for (const path of discovered) append(path, 64);
	for (const path of named) append(path, 128);
}

function requireOrdinaryReadback(context: Context, available: boolean): void {
	if (context.env.AGENT_INFRA_PRODUCTION_IDENTITY === "service-account" && !available)
		throw new DeployError("DEPLOY_ORDINARY_READBACK_UNAVAILABLE", "this executor has no scoped ordinary deployment readback");
}

function gate(context: Context, pending = false, formal = false): string[] {
	startStage(context, "gate");
	const scoped = !!context.env.AGENT_INFRA_ORDINARY_READBACK_ENTRY;
	requireOrdinaryReadback(context, scoped || (context.selectedRevision === 0 && !!context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY));
	const file = join(context.work, "gate.json");
	if (formal) productionRead(context, { output: file, pending });
	else required(context, "gate", ["gate", ...(pending ? ["--preflight-pending"] : []), "--output", file]);
	const result = JSON.parse(readFileSync(file, "utf8"));
	if (scoped && result.ordinaryReadback !== 1)
		throw new DeployError("DEPLOY_ORDINARY_READBACK_UNAVAILABLE", "the private deployment gate did not confirm the scoped read");
	const { reasons, summary } = gateSummary(result);
	// The private gate reads Helm again after rendering. A fresh install reports null.
	if (context.phase === "apply" && result.currentRevision !== (context.selectedRevision === 0 ? null : context.selectedRevision))
		throw new DeployError("DEPLOY_RELEASE_MOVED", "Helm revision changed during the approval check; start a new run");
	context.receipt.gate = summary;
	return failClosedReasons(reasons, summary);
}

function deployApprovalReasons(context: Context, pending: boolean, ordinaryReads: boolean): string[] {
	const reasons = gate(context, pending, ordinaryReads && context.selectedProductionRenderer);
	if (context.inputs.sdkWritePhase) reasons.push(`sdk-session-write-${context.inputs.sdkWritePhase}`);
	return reasons;
}

function verifyOrdinaryDeployment(context: Context, revision: number): void {
	startStage(context, "verify");
	const scoped = !!context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY;
	const file = join(context.work, "ordinary-verify.json");
	if (scoped) {
		rmSync(file, { force: true });
		context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT = file;
	}
	try {
		required(context, "verify", ["verify"]);
		if (scoped) {
			const proof = existsSync(file) && JSON.parse(readFileSync(file, "utf8"));
			if (proof?.revision !== revision || !Number.isSafeInteger(proof?.readyWorkers) || proof.readyWorkers < 1)
				throw new DeployError("DEPLOY_ORDINARY_READBACK_UNAVAILABLE", "ordinary Verify did not confirm the selected revision");
		}
	} finally {
		delete context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT;
	}
}

function verifyIndependentDeployment(context: Context, revision: number): void {
	startStage(context, "verify");
	const started = Date.now();
	const lane = context.lane!;
	const entry = context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY;
	const root = join(context.helm, "agent-infra");
	const work = mkdtempSync(join(context.work, "verify-"));
	const proof = join(work, "ordinary-verify.json");
	const env: NodeJS.ProcessEnv = { ...context.env, AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT: proof };
	detachArtifactEnvironment(env);
	let failure = 2;
	let output = "";
	let artifact: number | undefined;
	console.log("Running verify");
	try {
		if (entry && context.artifactEnvironment) artifact = openArtifactEnvironment(context.work, context.artifactEnvironment);
		try {
			const deployment = JSON.parse(readFileSync(join(root, "environments/prod/lane.json"), "utf8"));
			if (!statSync(join(root, "values-prod.yaml")).isFile()) throw new Error();
			const kubeconfig = env.AGENT_INFRA_KUBECONFIG!;
			const run = (command: string, args: string[], mode?: "cluster UID" | "capacity" | "Worker proof") => {
				const result = spawnSync(command, args, {
					cwd: context.helm, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
					stdio: ["ignore", "pipe", "pipe", ...(mode === "Worker proof" && artifact !== undefined ? [artifact] : [])],
				});
				const diagnostics = (mode === "capacity" || mode === "Worker proof" ? result.stdout ?? "" : "") + (result.stderr ?? "");
				appendFileSync(context.log, `\n$ verify ${mode ?? command}\n${diagnostics}`);
				output += diagnostics;
				if (result.error || result.status !== 0) {
					failure = result.status ?? 1;
					throw new Error();
				}
				return result.stdout ?? "";
			};
			const kube = (args: string[], mode?: "cluster UID") =>
				run("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], mode);
			const selected = readVerifyManifest({ ...lane, kubeSystemUid: deployment.cluster.kubeSystemUid }, !!entry, {
				readClusterUid: () => kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], "cluster UID"),
				readNamespace: namespace => kube(["get", "namespace", namespace, "-o", "json"]),
				readInstallation: () => JSON.parse(readFileSync(join(root, ".secrets/prod/material/installation.json"), "utf8")),
				helm: (...args) => run("helm", ["--kubeconfig", kubeconfig, ...args]),
			});
			const manifest = join(work, "deployed.yaml");
			writeFileSync(manifest, selected.manifest, { mode: 0o600 });
			const capacity = join(work, "ordinary-capacity.json");
			run("node", preparePreflightVerification(context, root, env, "--verify-live", manifest,
				...(entry ? ["--ordinary-readback-input", capacity] : [])), "capacity");
			if (entry) run("node", [entry, "verify", manifest, String(selected.revision), capacity], "Worker proof");
		} catch (error) {
			const diagnostic = error instanceof Error ? error.message : "";
			appendFileSync(context.log, `\nverify: ${diagnostic}\n`);
			if (diagnostic === "DEPLOY_ORDINARY_READBACK_UNAVAILABLE") output += `\n${diagnostic}\n`;
			if (diagnostic) failure = 2;
			recordStep(context, "verify", failure, started, output);
			throw new DeployError("DEPLOY_STEP_FAILED", "verify failed; see the command output Secret");
		}
		recordStep(context, "verify", 0, started, "");
		if (entry && !verifyWorkerReadback(existsSync(proof) && JSON.parse(readFileSync(proof, "utf8")), revision))
			throw new DeployError("DEPLOY_ORDINARY_READBACK_UNAVAILABLE", "ordinary Verify did not confirm the selected revision");
	} finally {
		if (artifact !== undefined) closeSync(artifact);
		rmSync(work, { recursive: true, force: true });
	}
}

function deployedReleaseRevision(context: Context): number {
	startStage(context, context.inputs.command === "accept" ? "acceptance release" : "revision readback");
	const latest = readHistory(context, 1)?.at(-1);
	const lane = context.lane;
	if (!lane || latest?.status !== "deployed" || !latest.revision ||
		(context.inputs.command === "accept" && latest.revision !== context.selectedRevision))
		throw new DeployError("DEPLOY_ACCEPT_RELEASE_CHANGED", "accept requires the selected deployed Helm revision");
	const live = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace, "--revision", String(latest.revision), "-o", "json"]));
	const selected = JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8"));
	if (!isDeepStrictEqual(live?.deploymentRelease, selected))
		throw new DeployError("DEPLOY_ACCEPT_RELEASE_CHANGED", "the deployed release does not match the selected publication");
	return latest.revision;
}

async function accept(context: Context): Promise<void> {
	startStage(context, "acceptance inputs");
	context.receipt.accept = {passed:false, templates:{}, passedTemplateCount:0};
	const file = context.env.AGENT_INFRA_TASK_ACCEPTANCE_FILE;
	if (!file)
		throw new DeployError("DEPLOY_ACCEPT_INPUT_REQUIRED", "acceptance.json needs authorized Task API fixtures");
	const revision = deployedReleaseRevision(context);
	startStage(context, "acceptance inputs");
	const run = context.receipt.run;
	if (!run || !context.receipt.sourceSha)
		throw new DeployError("DEPLOY_ACCEPT_INPUT_REQUIRED", "accept needs a workflow run, attempt and selected App source");
	const expected = {version: context.receipt.version ?? null, sourceSha: context.receipt.sourceSha, revision,
		run: run.id, attempt: run.attempt};
	context.env.AGENT_INFRA_ACCEPTANCE_REVISION = String(revision);
	const { exitCode, stdout, output, started } = await acceptanceStep(context);
	let readback: unknown;
	try {
		const pointers = [...stdout.matchAll(/^receipt: (\/.+)$/gmu)];
		if (!pointers.length) readback = null;
		else {
			const file = pointers[0]![1]!;
			const directory = dirname(file);
			const root = join(context.env.AGENT_INFRA_STATE_DIR!, "acceptance");
			if (pointers.length !== 1 || dirname(directory) !== root || !/^prod-task-[A-Za-z0-9]+$/u.test(basename(directory)) ||
				file !== join(directory, "receipt.json")) throw new Error();
			for (const path of [root, directory]) {
				const stat = lstatSync(path);
				if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error();
			}
			readback = JSON.parse(privateBytesSync(file).toString("utf8"));
		}
	} catch {
		startStage(context, "acceptance receipt");
		recordStep(context, "acceptance receipt", exitCode || 1, started, output);
		throw new DeployError("DEPLOY_ACCEPT_FAILED", "business acceptance receipt is unavailable");
	}
	const outcome = acceptOutcome(readback, expected);
	context.receipt.accept = {...outcome, passed:false};
	const resultStage = acceptanceResultStage(readback, outcome);
	startStage(context, "accept", resultStage ?? (exitCode === 0 ? deployStages["acceptance receipt"] : deployStages.accept));
	const failed = exitCode !== 0 || !outcome.passed;
	recordStep(context, "accept", exitCode || Number(failed), started, output);
	if (failed) throw new DeployError("DEPLOY_ACCEPT_FAILED", "business acceptance failed");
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
	startStage(context, "diff");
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
	startStage(context, "publication resume");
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
	if (!(await preparation(context)).ready)
		throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "original deployment lacks the archived verified measurements");
	startStage(context, "publication resume");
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
	startStage(context, "publication resume");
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

function baselineSnapshot(context: Context): BaselineSnapshot {
	const lane = context.lane!;
	const adoption = productionAdoption(context, historicalProductionBaseline.revision);
	if (!adoption || adoption.sourceSha !== historicalProductionBaseline.sourceSha ||
		adoption.version !== historicalProductionBaseline.version ||
		!isDeepStrictEqual(adoption.publication, historicalProductionBaseline.publication))
		throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "the originally adopted release cannot be confirmed");
	const { clusterUid, namespaceUid, installationId } = sessionRecoveryInstallation(context);
	const object = (namespace: string, name: string) =>
		baselineObject(JSON.parse(capture(context, "kubectl", ["-n", namespace, "get", "secret", name, "-o", "json"], { secret: true })));
	const historyNamespace = JSON.parse(capture(context, "kubectl", ["get", "namespace", lane.helmHistoryNamespace, "-o", "json"], { secret: true }));
	if (!clusterUid || !namespaceUid || !installationId || historyNamespace.metadata?.name !== lane.helmHistoryNamespace ||
		!/^[0-9a-f-]{36}$/u.test(historyNamespace.metadata.uid) || historyNamespace.metadata.deletionTimestamp)
		throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "the production history namespace cannot be confirmed");
	const name = `sh.helm.release.v1.${lane.release}.v${adoption.revision}`;
	const history = readHistory(context, productionAdoptionHistoryLimit);
	if (!history?.some(entry => entry.revision === 175 && entry.status === "superseded"))
		throw new Error("the original superseded predecessor revision is unavailable");
	const helmObject = JSON.parse(capture(context, "kubectl",
		["-n", lane.helmHistoryNamespace, "get", "secret", name, "-o", "json"], { secret: true }));
	const revision = baselineObject(helmObject);
	const exactHelmBinding = createHash("sha256").update([helmObject.type, revision.uid, revision.version,
		helmObject.metadata.creationTimestamp, helmObject.metadata.labels?.status].join("\t")).digest("hex");
	if (exactHelmBinding !== adoption.revisionRecordSha256) throw new Error("Helm object identity changed within the current observation");
	const archive = context.livePreflightArchive;
	const [archived, ...rest] = unpack(archive);
	if (!archive || !archived || rest.length || archived.source !== adoption.sourceSha ||
		(archived.capacity !== context.liveCapacityHash &&
			(archived.codexOnly || archived.capacity !== context.legacyCapacityHash)) ||
		[profileKey, ...snapshotAdoptionKeys(archived)].some(key =>
			typeof context.livePreflight?.[key] !== "string" || context.livePreflight[key] !== archived.files[key]))
		throw new Error("the original revision's adopted result archive is unavailable");
	const resultArchive = baselineDigest(archive);
	const replicas = baselineReplicas(context, adoption.revision);
	const baseline = object(secretNamespace, "production-secret-baseline");
	const version = confirmAdoptedCurrentSecretBaseline(context.liveBaselineHash!, retainedBaselineHashes(context), baselineKubectl(context));
	if (baseline.version !== version) throw new Error("current secret baseline changed during observation");
	return { adoption, clusterUid, namespaceUid, installationId, historyNamespace: lane.helmHistoryNamespace,
		historyNamespaceUid: historyNamespace.metadata.uid, helm: { name, uid: revision.uid, version: revision.version },
		baseline, results: object(secretNamespace, resultSecret), resultArchive, replicas };
}

function baselineReplicas(context: Context, revision: number) {
	return baselineDigest(readProductionReplicaIdentity(context.env.KUBECONFIG!, context.lane!.helmHistoryNamespace,
		releaseManifest(context, revision)));
}

function baselineAudit(context: Context, target: AuditTarget) {
	return readProductionBaselineAudit(
		args => JSON.parse(capture(context, "aliyun", args, { secret: true, timeout: 45_000 })),
		target, Date.parse(historicalBaselineWindow.startedAt) - 1_000, Date.now(),
	);
}

function liveBaselineObject(context: Context) {
	return baselineObject(JSON.parse(capture(context, "kubectl",
		["-n", secretNamespace, "get", "secret", "production-secret-baseline", "-o", "json"], { secret: true })));
}

function baselineConsumptionStatus(context: Context, target: AuditTarget & { run: string }) {
	try {
		const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
		const claim = readBaselineClaimRequest((path, flags) => reader.json(path, !!flags?.includes("--paginate")), reader, target.run);
		const evidence = baselineAudit(context, target);
		if (claim.region !== target.region || claim.auditSource?.cluster !== evidence.cluster || claim.auditSource?.project !== evidence.project)
			throw new Error("status reads the original protected audit source");
		let live: BaselineObject | undefined;
		try { live = liveBaselineObject(context); } catch { /* Without a live read, a rejection stays unknown. */ }
		context.receipt.baselineConsumption = readBaselineConsumption(
			evidence.events, claim.original, claim.marker, claim.managerHash, live, claim.window,
		);
	} catch {
		context.receipt.baselineConsumption = { state: "unknown" };
	}
}

function historicalApplyLogs(context: Context) {
	const originals = new Map<number, HistoricalLog>();
	for (const run of [historicalProductionBaseline.run, ...historicalBaselineApplies.map(([attempt]) => attempt)]) {
		const name = `deploy-log-${run}-1-apply`;
		const namespace = logNamespace;
		const object = JSON.parse(capture(context, "kubectl", ["-n", namespace, "get", "secret", name, "-o", "json"], { secret: true }));
		const output = gunzipSync(Buffer.from(object.data?.["output.log.gz"] ?? "", "base64"), { maxOutputLength: 8 * 1024 * 1024 }).toString("utf8");
		if (object.metadata?.name !== name || object.metadata.namespace !== namespace ||
			typeof object.metadata.uid !== "string")
			throw new Error("the original protected Apply log does not prove the pre-deploy gate boundary");
		originals.set(run, { uid: object.metadata.uid, namespace, digest: baselineDigest(output),
			...(run === historicalProductionBaseline.run
				? { successfulCommands: historicalSuccessfulApplyCommands(output) }
				: { results: historicalResultWriteBoundary(run, output) }) });
	}
	return originals;
}

function requireHistoricalBaselinePath(context: Context) {
	if (context.inputs.command !== "deploy" || context.inputs.resume || context.inputs.baselineConfirmation) return;
	if (context.selectedRevision !== historicalProductionBaseline.revision ||
		context.liveSource !== historicalProductionBaseline.sourceSha) {
		context.preserveBaselineHistoryLogs = false;
		return;
	}
	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const api = (path: string, flags?: string[]) => reader.json(path, !!flags?.includes("--paginate"));
	const { runs } = historicalActionsLists(api);
	if (runs.some(run => run.id === historicalProductionBaseline.failure))
		throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "this production history requires the designated protected Plan");
	context.preserveBaselineHistoryLogs = false;
}

async function baselineConfirmation(context: Context, plan?: Receipt) {
	const target = context.inputs.baselineConfirmation!;
	const reader = previewArtifactReader(context.env, context.env.GH_TOKEN, context.work);
	const release = validateDeploymentRelease(JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")));
	const candidate = releaseInputs(release, "production", "AgoraIO-Extensions/agent-infra");
	const published = context.tagPublication?.proof;
	if (!published || (plan && plan.baselinePlan?.candidatePublication !== baselineDigest(published)))
		throw new DeployError("DEPLOY_RELEASE_MOVED", "the protected Plan's publication indexes changed");
	return runProtectedBaselineConfirmation({
		phase: context.phase, receipt: context.receipt, plan, candidateImages: candidate.images,
		candidatePublication: baselineDigest(published), env: context.env, target, reader,
		api: (path, flags) => reader.json(path, !!flags?.includes("--paginate")),
		readSnapshot: async () => baselineSnapshot(context),
		readAudit: () => confirmBaselineAuditRead(context.env, () => baselineAudit(context, target)),
		readLogs: () => historicalApplyLogs(context),
		readRedemptions: readHistoricalOrdinaryReadbackRecords,
		readObject: () => liveBaselineObject(context),
		confirmMain: () => confirmDeploymentMain(context), log: console.log,
	});
}

async function requireBaselineConfirmation(context: Context, plan?: Receipt) {
	startStage(context, "recovery evidence");
	try {
		return await baselineConfirmation(context, plan);
	} catch (error) {
		if (error instanceof DeployError && error.code === "DEPLOY_RELEASE_MOVED") throw error;
		const message = error instanceof HistoricalReadbackUnavailable ? error.message
			: "the original history, current Verify, approval or consumption could not be confirmed";
		throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", message);
	}
}

const measurementStep = { preflight: "template preflight", "preflight-retained": "retained capacity preflight" } as const;
type PreflightCommand = keyof typeof measurementStep;
type ProductionGate = { output: string; pending: boolean };

function productionDispatchChanged() {
	return new DeployError("DEPLOY_EXECUTOR_SOURCE_INVALID", "the ordinary write tool differs from the protected executor source");
}

function productionDispatchGit(context: Context, ...args: string[]) {
	return capture(context, "git", ["--no-replace-objects", "-C", context.env.GITHUB_WORKSPACE!, ...args], { secret: true });
}

function readProductionDispatch(context: Context) {
	const directory = (name: string) => {
		if (!isAbsolute(name)) throw productionDispatchChanged();
		const entry = lstatSync(name);
		if (!entry.isDirectory()) throw productionDispatchChanged();
		return { path: realpathSync(name), dev: entry.dev, ino: entry.ino };
	};
	try {
		const workspace = directory(context.env.GITHUB_WORKSPACE!);
		const git = directory(join(workspace.path, ".git"));
		const runner = directory(context.env.RUNNER_TEMP!);
		const file = join(runner.path, "executor-commit.json");
		const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const entry = fstatSync(fd, { bigint: true });
			if (!entry.isFile()) throw productionDispatchChanged();
			const bytes = readFileSync(fd);
			const metadata = JSON.parse(bytes.toString("utf8"));
			const tree = metadata.tree?.sha;
			const commit = context.env.GITHUB_SHA ?? "";
			if (!sha40.test(commit) || metadata.sha !== commit || typeof tree !== "string" || !sha40.test(tree) ||
				productionDispatchGit(context, "write-tree").trim() !== tree) throw productionDispatchChanged();
			const current = lstatSync(file, { bigint: true });
			if (!current.isFile() || entry.dev !== current.dev || entry.ino !== current.ino ||
				entry.size !== BigInt(bytes.length) || entry.mtimeNs !== current.mtimeNs || entry.ctimeNs !== current.ctimeNs)
				throw productionDispatchChanged();
			return { workspace, git, runner, commit, tree, metadata: {
				dev: entry.dev, ino: entry.ino, mtimeNs: entry.mtimeNs, ctimeNs: entry.ctimeNs, digest: productionRenderSha(bytes),
			} };
		} finally {
			closeSync(fd);
		}
	} catch {
		throw productionDispatchChanged();
	}
}

function requireProductionDispatch(context: Context) {
	const bound = context.productionDispatch;
	if (!bound || !isDeepStrictEqual(readProductionDispatch(context), bound)) throw productionDispatchChanged();
	return bound;
}

function requireProductionDispatchTool(context: Context, path: string) {
	try {
		const bound = requireProductionDispatch(context);
		const file = join(bound.workspace.path, path);
		const contents = productionDispatchGit(context, "show", bound.tree + ":" + path);
		if (!contents || realpathSync(file) !== file || !lstatSync(file).isFile() ||
			!readFileSync(file).equals(Buffer.from(contents))) throw productionDispatchChanged();
		return { file, contents };
	} catch {
		throw productionDispatchChanged();
	}
}

function bindDispatchPreflightTool(context: Context, entry: "template-preflight-cache-status.ts" | "production-template-preflight.ts") {
	const path = "deploy/ack/" + entry;
	const { file, contents } = requireProductionDispatchTool(context, path);
	try {
		const identity = readRegular(file);
		if (identity.text !== contents) throw productionDispatchChanged();
		const confirm = () => {
			try {
				requireProductionDispatch(context);
				identity.confirm();
				const changed = productionDispatchGit(context, "diff-files", "--name-only", "--ignore-submodules=none", "--");
				const indexed = productionDispatchGit(context, "ls-files", "-v", "-z").split("\0").filter(Boolean);
				if (changed || !indexed.every(item => item.startsWith("H "))) throw productionDispatchChanged();
			} catch { throw productionDispatchChanged(); }
		};
		return { file, confirm };
	} catch { throw productionDispatchChanged(); }
}

function requireProductionRegistryTool(context: Context, env: NodeJS.ProcessEnv) {
	try {
		const { file } = requireProductionDispatchTool(context, "deploy/ack/production-template-registry.ts");
		const validator = requireProductionDispatchTool(context, "deploy/ack/standard-template-registry-preflight.ts").file;
		if (resolveProductionPreflightSource(env) !== validator) throw productionDispatchChanged();
		return file;
	} catch {
		throw productionDispatchChanged();
	}
}

function productionRegistryAdmission(context: Context, root: string, manifest: string, commandEnv: NodeJS.ProcessEnv,
	confirmRender: () => void): string | undefined {
	confirmRender();
	root = realpathSync(root);
	const env = { ...commandEnv };
	detachArtifactEnvironment(env);
	delete env.NODE_OPTIONS;
	delete env.NODE_PATH;
	const kubeconfig = confirmProductionKubeconfig(context, env);
	const data = ["standard-template-registry-gate.mjs", "deployment-release.mjs", "image-registry.mjs"].map(name => {
		const relative = `agent-infra/scripts/${name}`;
		const path = join(root, "scripts", name);
		const contents = capture(context, "git", ["--no-replace-objects", "-C", context.helm,
			"show", `${context.receipt.helmCommit}:${relative}`], { secret: true });
		const stat = lstatSync(path, { bigint: true });
		return { path, contents, stat };
	});
	const confirm = () => {
		try {
			if (root !== realpathSync(join(context.helm, "agent-infra")) ||
				data.some(({ path, contents, stat }) => {
					const current = lstatSync(path, { bigint: true });
					return realpathSync(path) !== path || !current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino ||
						current.ctimeNs !== stat.ctimeNs || !contents || !readFileSync(path).equals(Buffer.from(contents));
				})) throw new Error();
		} catch {
			throw productionRenderInputsChanged();
		}
		const entry = requireProductionRegistryTool(context, env);
		confirmRender();
		return entry;
	};
	let entry = confirm();
	if (!context.registryDependencies.prepared) {
		const cwd = context.productionDispatch!.workspace.path;
		const options = { cwd, env: { ...env, pnpm_config_registry: "https://registry.npmmirror.com" }, secret: true };
		const contracts = ["--filter", "@agent-infra/contracts"];
		capture(context, "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", "agent-infra",
			...contracts, "--filter", "@agent-infra/image-registry"], options);
		capture(context, "pnpm", [...contracts, "run", "build"], options);
		entry = confirm();
		context.registryDependencies.prepared = true;
	}
	const result = spawnSync(process.execPath, [entry, "--deployment-root", root, "prod", manifest, kubeconfig], {
		cwd: context.helm, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
	});
	confirm();
	try {
		const receipt = JSON.parse(result.stdout ?? "");
		if (!result.error && result.status === 0 && (receipt.status === "passed" || receipt.status === "skipped")) return;
		if (receipt.status === "failed" && receipt.failureCode === "STANDARD_TEMPLATE_REGISTRY_BINDING_INVALID")
			return receipt.failureCode;
	} catch { /* Only the fixed admission result may enter a receipt. */ }
	return "STANDARD_TEMPLATE_REGISTRY_INPUT_INVALID";
}

function preparePreflightVerification(context: Context, root: string, env: NodeJS.ProcessEnv,
	command: "--verify-live" | "--verify-capacity-mount", manifest: string, ...options: string[]) {
	const verifySource = () => {
		const { file } = requireProductionDispatchTool(context, "deploy/ack/template-preflight-verify.ts");
		const changed = productionDispatchGit(context, "diff-files", "--name-only", "--ignore-submodules=none", "--");
		const indexed = productionDispatchGit(context, "ls-files", "-v", "-z").split("\0").filter(Boolean);
		if (changed || !indexed.every(item => item.startsWith("H "))) throw productionDispatchChanged();
		return file;
	};
	let file = verifySource();
	if (!context.executorRootDependenciesPrepared) {
		const cwd = context.productionDispatch!.workspace.path;
		capture(context, "pnpm", ["--filter", "agent-infra", "install", "--frozen-lockfile", "--ignore-scripts"], {
			cwd, env: { ...env, pnpm_config_registry: "https://registry.npmmirror.com" }, secret: true,
		});
		file = verifySource();
		context.executorRootDependenciesPrepared = true;
	}
	const tree = context.productionDispatch!.tree;
	if (env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE !== undefined && env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE !== tree)
		throw productionDispatchChanged();
	return [file, "--deployment-root", root, "--env", "prod", command, "--rendered", manifest, ...options];
}

function productionActionFile(file: string, expectedBytes?: string) {
	try {
		const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const entry = fstatSync(fd, { bigint: true });
			if (!entry.isFile() || entry.nlink !== 1n || Number(entry.uid) !== process.getuid?.() || (entry.mode & 0o777n) !== 0o600n)
				throw new Error();
			const bytes = readFileSync(fd);
			const current = lstatSync(file, { bigint: true });
			if (current.dev !== entry.dev || current.ino !== entry.ino || current.ctimeNs !== entry.ctimeNs ||
				(expectedBytes !== undefined && !bytes.equals(Buffer.from(expectedBytes)))) throw new Error();
			return { path: realpathSync(file), dev: entry.dev, ino: entry.ino, ctime: entry.ctimeNs, digest: productionRenderSha(bytes) };
		} finally {
			closeSync(fd);
		}
	} catch {
		throw productionRenderInputsChanged();
	}
}

function confirmProductionActionFile(file: string, expected: ReturnType<typeof productionActionFile>) {
	if (!isDeepStrictEqual(productionActionFile(file), expected)) throw productionRenderInputsChanged();
}

function confirmProductionKubeconfig(context: Context, env: NodeJS.ProcessEnv): string {
	const bound = context.productionKubeconfig;
	if (!bound || env.KUBECONFIG !== bound.path || env.AGENT_INFRA_KUBECONFIG !== bound.path)
		throw productionRenderInputsChanged();
	confirmProductionActionFile(bound.path, bound.identity);
	return bound.path;
}

/** Ordinary production commands using the selected and verified render inputs. */
function productionCommand(context: Context, operation: PreflightCommand): { exitCode: number; output: string };
function productionCommand(context: Context, operation?: ProductionGate | "deploy"): string;
function productionCommand(context: Context, operation?: ProductionGate | "deploy" | PreflightCommand) {
	const write = operation === "deploy";
	const preflight = operation === "preflight" || operation === "preflight-retained" ? operation : undefined;
	const gate = typeof operation === "object" ? operation : undefined;
	const stepName = preflight ? measurementStep[preflight] : write ? "deploy" : gate ? "gate" : "diff";
	const checksImages = !preflight && (!gate || gate.pending);
	startStage(context, stepName);
	requireSelectedProductionConsumer(context);
	const root = realpathSync(join(context.helm, "agent-infra"));
	const work = realpathSync(context.work);
	const lane = context.lane!;
	let staged: ReturnType<typeof stageSelectedProductionValues> | undefined;
	const started = Date.now();
	let output = "";
	const env: NodeJS.ProcessEnv = { ...context.env };
	delete env.ACTIONS_RESULTS_URL;
	delete env.ACTIONS_RUNTIME_TOKEN;
	delete env.ACTIONS_RUNTIME_URL;
	const stageValues = () => {
		const prepared = stageSelectedProductionValues(context, root, Boolean(preflight || gate?.pending));
		staged = prepared;
		Object.assign(env, {
			AGENT_INFRA_RELEASE_FILE: join(work, "release.json"),
			AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE: join(work, basename(context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE!)),
			AGENT_INFRA_PRODUCTION_VALUES_CONTRACT: "1",
			AGENT_INFRA_PRODUCTION_VALUES_FILE: prepared.generated,
			AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE: prepared.missing,
		});
		try {
			env.AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256 = productionRenderInputSha256(env);
			prepared.confirm();
			prepared.validateSelection();
		} catch (error) {
			if (error instanceof DeployError) throw error;
			throw productionRenderInputsChanged();
		}
	};
	console.log(`Running ${stepName}`);
	try {
		const measurementTool = preflight ? bindDispatchPreflightTool(context, "production-template-preflight.ts") : undefined;
		if (measurementTool) {
			validateSelectedProductionInputs(context);
			measurementTool.confirm();
		} else stageValues();

		const temporary = mkdtempSync(join(work, "agent-infra-deploy."));
		let artifact: number | undefined;
		try {
			if (context.artifactEnvironment &&
				(((gate || write || preflight) && env.AGENT_INFRA_ORDINARY_READBACK_ENTRY) ||
					((gate || context.inputs.command === "deploy") && env.AGENT_INFRA_NETWORK_MOUNTS_COMMAND)))
				artifact = openArtifactEnvironment(context.work, context.artifactEnvironment);
			const kubeconfig = confirmProductionKubeconfig(context, env);
			const directory = lstatSync(temporary);
			const renderFiles = new Map<string, ReturnType<typeof productionActionFile>>();
			const stageRender = (name: string, rendered: string) => {
				const path = join(temporary, name);
				writeFileSync(path, rendered, { mode: 0o600, flag: "wx" });
				renderFiles.set(path, productionActionFile(path, rendered));
				return path;
			};
			const confirmRender = (commandEnv = env) => {
				confirmProductionKubeconfig(context, commandEnv);
				try {
					const current = lstatSync(temporary);
					if (!current.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino ||
						current.uid !== process.getuid?.() || (current.mode & 0o777) !== 0o700 ||
						realpathSync(temporary) !== temporary || realpathSync(join(context.helm, "agent-infra")) !== root)
						throw new Error();
					for (const [file, identity] of renderFiles) confirmProductionActionFile(file, identity);
				} catch {
					throw productionRenderInputsChanged();
				}
			};
			const run = (command: string, args: string[], display: "stdout" | "stderr" | "none" = "stderr",
				options: { env?: NodeJS.ProcessEnv; artifact?: number; input?: string; timeout?: number } = {}) => {
				confirmRender(options.env);
				const result = spawnSync(command, args, {
					cwd: context.helm, env: options.env ?? env, input: options.input, timeout: options.timeout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
					stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe", ...(options.artifact === undefined ? [] : [options.artifact])],
				});
				confirmRender(options.env);
				const stdout = result.stdout ?? "";
				const stderr = result.stderr ?? "";
				if (display !== "none")
					output += redactEvaluationOutput(context, (display === "stdout" ? stdout : "") + stderr);
				return { status: result.error ? 1 : result.status ?? 1, stdout, stderr };
			};
			const chart = env.AGENT_INFRA_CHART_DIR!;
			const actionFiles = new Map<string, ReturnType<typeof productionActionFile>>();
			const sealActionFile = (file: string) => actionFiles.set(file, productionActionFile(file));
			if (write && env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE) sealActionFile(env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE);
			const confirmAction = () => {
				const release = staged!.validateSelection();
				staged!.confirm();
				requireSelectedProductionConsumer(context);
				confirmRender();
				for (const [file, expected] of actionFiles) confirmProductionActionFile(file, expected);
				return release;
			};
			const environmentFile = join(root, "values-prod.yaml");
			const deployment = JSON.parse(readFileSync(join(root, "environments/prod/lane.json"), "utf8"));
			const imageCheck = join(temporary, "image-check.json");
			env.AGENT_INFRA_IMAGE_CHECK_OUTPUT = imageCheck;
			const readImages = () => existsSync(imageCheck) ? imageSummary(JSON.parse(readFileSync(imageCheck, "utf8"))) : undefined;
			let invalidWriteImages = false;
			let writeImages: ImageCheck | undefined;
			const script = (name: string, ...args: string[]) => run("node", [join(root, "scripts", name), ...args], "stdout").status === 0;
			const location = ["-n", lane.helmHistoryNamespace];
			const helm = (args: string[], display: "stdout" | "stderr" | "none" = "stderr") =>
				run("helm", ["--kubeconfig", kubeconfig, ...args], display);
			const target = {
				...lane, chart, kubeSystemUid: deployment.cluster.kubeSystemUid,
				cutover: env.CUTOVER === "1", productionHosts: deployment.productionHosts,
				checkImages: Boolean(deployment.images?.pullPrefix),
			};
			const reads: Parameters<typeof deployDiff>[1] = {
				kubectl: (...args) => run("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args]),
				helm: (...args) => {
					const [command] = args;
					const pinned = !["lint", "template"].includes(command!);
					const display = command === "diff" ? "stdout" : command === "plugin" ? "none" : "stderr";
					return pinned ? helm(args, display) : run("helm", args, display);
				},
				readInstallation: () => JSON.parse(readFileSync(join(root, ".secrets/prod/material/installation.json"), "utf8")),
				readEnvironmentValues: () => readFileSync(environmentFile, "utf8"),
				copyValues: () => {
					// The pending manifest checks the live target before preparing or copying values.
					if (!staged) stageValues();
					const generated = join(temporary, "values.json");
					const missing = join(temporary, "missing-validations");
					if (run("node", [fileURLToPath(new URL("./production-render-protocol.ts", import.meta.url)), generated, missing]).status !== 0)
						return;
					const layers = ["values-environment.yaml", "values-generic.yaml", "values.json", "values-worker.json"];
					const paths = layers.map(name => join(temporary, name));
					if (write || preflight) {
						const originals = [environmentFile, join(root, "values-generic-chart-prod.yaml"),
							staged!.generated, env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE!];
						for (const [index, path] of paths.entries()) {
							sealActionFile(path);
							if (actionFiles.get(path)?.digest !== productionRenderSha(readFileSync(originals[index]!)))
								throw productionRenderInputsChanged();
						}
					}
					return { layers: paths, hasMissingValidations: statSync(missing).size > 0 };
				},
				supportsWorkloadNamespace: () => {
					try { return JSON.parse(readFileSync(join(chart, "values.schema.json"), "utf8")).properties?.workloadNamespace?.type === "string"; }
					catch { return false; }
				},
				stageManifest: rendered => stageRender("rendered.yaml", rendered),
				checkPlacement: manifest => script("template-placement.mjs", manifest, lane.namespace),
				checkStandardTemplateRegistry: manifest => {
					const failure = productionRegistryAdmission(context, root, manifest, env, confirmAction);
					if (failure) output += `\n${failure}\n`;
					return !failure;
				},
				checkImageRegistry: manifest => {
					const passed = script("image-registry.mjs", "--env", "prod", "--rendered", manifest, "--output", imageCheck);
					if (!write) return passed;
					try {
						const summary = readImages();
						if (passed || !summary?.passed) writeImages = summary;
					} catch { /* An unreadable receipt cannot replace the command's failure. */ }
					invalidWriteImages = passed && (!writeImages?.passed || writeImages.checked === 0);
					return passed && !invalidWriteImages;
				},
			};
			const pendingValues = (layers: string[]) => {
				if (!env.AGENT_INFRA_PRODUCTION_PENDING_RENDER) return "disabled";
				const selection = run("node", [env.AGENT_INFRA_PRODUCTION_PENDING_RENDER, ...layers]);
				return selection.status === 0 ? selection.stdout.replace(/\n+$/u, "") : undefined;
			};
			const planPublication = (manifest: string) => {
				const installed = helm(["list", ...location, "--all", "--filter", `^${lane.release}$`, "--short"]);
				if (installed.status !== 0) return installed;
				const current = installed.stdout.replace(/\n+$/u, "")
					? helm(["get", "values", lane.release, ...location, "-o", "json"])
					: { status: 0, stdout: "null\n" };
				if (current.status !== 0) return current;
				const currentValues = join(temporary, "current-values.json");
				writeFileSync(currentValues, current.stdout, { mode: 0o600, flag: "wx" });
				if (write) sealActionFile(currentValues);
				const planner = join(chart, "../template-publication-deploy.ts");
				return existsSync(planner) ? run("node", [planner, currentValues, join(temporary, "values.json"), "deploy", manifest]) : { status: 2, stdout: "" };
			};
			const publicationPhase = (phase: "check" | "activate", plan: string, manifest: string) => {
				const transport = join(chart, "../template-publication-run.ts");
				if (!existsSync(transport)) return 2;
				return run("node", [transport, phase, kubeconfig, lane.helmHistoryNamespace, plan, manifest], "stdout").status === 0 ? 0 : 2;
			};
			const gateReads: Parameters<typeof deployReadyGate>[1] = {
				...reads,
				checkPublication: manifest => {
					const plan = planPublication(manifest);
					if (plan.status !== 0) return plan.status;
					const publication = plan.stdout.replace(/\n+$/u, "");
					return publication === "[]" ? 0 : publicationPhase("check", publication, manifest);
				},
				stageAtomicManifest: manifest => stageRender("atomic.yaml", manifest),
				checkNetwork: (manifest, direction, rollout, peer) => {
					const args = [join(root, "scripts/networkpolicy-gate.mjs"), "--env", "prod", "--rendered", manifest,
						"--kubeconfig", kubeconfig, "--rollout", rollout];
					if (peer) args.push("--atomic-peer", peer);
					return run("node", args, "stdout", {
						env: { ...env, ACK_NETWORK_MOUNTS_DIRECTION: direction,
							...(direction === "atomic-recovery" && { AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE:
								env.AGENT_INFRA_NETWORKPOLICY_ROLLBACK_EVIDENCE_FILE || env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE || "" }) },
						artifact: env.AGENT_INFRA_PRODUCTION_IDENTITY === "service-account" ? artifact : undefined,
					}).status === 0;
				},
				readGate: manifest => run("node", [join(root, "scripts/deploy-gate.mjs"), "--env", "prod",
					"--rendered", manifest, ...(gate?.pending ? ["--preflight-pending"] : []), "--output", gate!.output], "stdout", { artifact }).status,
			};
			const bootstrapRegistry = (manifest: string) => {
				if (!deployment.images?.pullPrefix) return 0;
				confirmAction();
				let inputFailure: unknown;
				try {
					prepareExecutorYaml(context);
					const { parseAllDocuments }: typeof import("yaml") = createRequire(import.meta.url)("yaml");
					const docs = parseAllDocuments(readFileSync(manifest, "utf8"), { logLevel: "silent" }).map(doc => {
						if (doc.errors.length) throw new Error("REGISTRY_BOOTSTRAP_INPUT_INVALID");
						return doc.toJSON();
					});
					bootstrapRegistryPull({ ...lane, images: deployment.images }, docs, (args, input) => {
						if (input !== undefined) {
							try { confirmAction(); }
							catch (error) { inputFailure = error; throw error; }
						}
						const result = run("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], "none", { input });
						if (result.status !== 0) throw new Error("REGISTRY_BOOTSTRAP_COMMAND_FAILED");
						return result.stdout;
					});
				} catch (error) {
					if (inputFailure) throw inputFailure;
					const message = error instanceof Error ? error.message : "";
					output += `\n${/^REGISTRY_BOOTSTRAP_[A-Z_]+$/u.test(message) ? message : "REGISTRY_BOOTSTRAP_FAILED"}\n`;
					return 2;
				}
				if (inputFailure) throw inputFailure;
				confirmAction();
				return 0;
			};
			if (preflight && measurementTool) {
				const { exitCode } = runDeployPreflight(target, {
					...gateReads,
					pendingValues,
					confirmApproval: manifest => {
						const approval = env.AGENT_INFRA_DEPLOY_APPROVAL_FILE;
						if (!approval || run("node", [join(root, "scripts/deploy-gate.mjs"), "--env", "prod", "--rendered", manifest,
							"--approval-file", approval, "--preflight-pending"], "stderr", { artifact }).status !== 0) return false;
						staged!.confirm();
						staged!.validateSelection();
						return true;
					},
					bootstrapRegistry: manifest => {
						measurementTool.confirm();
						return bootstrapRegistry(manifest) === 0;
					},
					measure: manifest => {
						confirmAction();
						const args = [measurementTool.file, "--deployment-root", root, "--env", "prod",
							...(preflight === "preflight-retained" ? ["--retained"] : []), "--rendered", manifest];
						const measurementEnv = { ...env };
						detachArtifactEnvironment(measurementEnv);
						delete measurementEnv.NODE_OPTIONS;
						delete measurementEnv.NODE_PATH;
						measurementTool.confirm();
						const file = join(temporary, "measurement.out");
						const fd = openSync(file, "wx", 0o600);
						try {
							// Preserve output order and keep the measurement independent of the gate's fd 3.
							const status = spawnSync(process.execPath, args, { cwd: context.helm, env: measurementEnv, stdio: ["ignore", fd, fd] }).status ?? 1;
							confirmRender(measurementEnv);
							measurementTool.confirm();
							return status;
						} finally {
							closeSync(fd);
							output += redactEvaluationOutput(context, readFileSync(file, "utf8"));
						}
					},
				});
				if (exitCode === 0) {
					staged!.confirm();
					validateSelectedProductionInputs(context, true);
				}
				const images = readImages();
				if (images) context.receipt.images = images;
				recordStep(context, stepName, exitCode, started, output);
				return { exitCode, output };
			}
			const writeRelease = (): ReturnType<typeof deployDiff> => {
				const selected = prepareDeployWrite(target, {
					...gateReads,
					confirm: () => env.ASSUME_YES === "1",
					verifyCapacity: manifest => {
						confirmAction();
						const verify = preparePreflightVerification(context, root, env, "--verify-capacity-mount", manifest);
						const result = run("node", verify, "stdout");
						confirmAction();
						return result.status === 0;
					},
				});
				if ("exitCode" in selected) return selected;
				if (!writeImages?.passed) {
					invalidWriteImages = true;
					return { exitCode: 2 };
				}
				const { manifest, values } = selected;
				const requirePrewarm = () => requireProductionDispatchTool(context, "deploy/ack/prewarm-rollout-caches.ts").file;
				const planFile = join(temporary, "single-agent-release-plan.json");
				const singleAgent = (phase: "check" | "prepare" | "publish") => {
					confirmAction();
					requirePrewarm();
					if (phase !== "publish" && lstatSync(planFile, { throwIfNoEntry: false }))
						throw productionRenderInputsChanged();
					let inputFailure: unknown;
					const result = runProductionSingleAgent({ root, ...lane, kubeconfig }, {
						phase, work: temporary, readSelectedRelease: confirmAction,
					}, (tool, args, input) => {
						if (tool === "kubectl") {
							try {
								confirmAction();
								if (input !== undefined && requireProductionDispatchTool(context,
									"deploy/ack/operator/single-agent-release-compat.sql").contents !== input)
									throw productionDispatchChanged();
							} catch (error) { inputFailure = error; throw error; }
						}
						return run(tool, args, "none", { input, timeout: 45_000 });
					});
					if (inputFailure) throw inputFailure;
					if (result.status !== 0) {
						output += `\n${result.errorCode}\n`;
						return result.status;
					}
					if (phase === "prepare") sealActionFile(planFile);
					confirmAction();
					return 0;
				};
				const exitCode = deployOrdinaryWrite(target, values, env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE, {
					helm: (...args) => helm(args, ["upgrade", "test"].includes(args[0]!) ? "stdout" : "none"),
					singleAgent,
					planPublication: () => planPublication(manifest),
					publication: (phase, plan) => {
						if (phase === "activate") {
							const status = helm(["status", lane.release, ...location, "-o", "json"]);
							if (status.status !== 0) return 2;
							let revision: number;
							try {
								const release = JSON.parse(status.stdout);
								if (release.info?.status !== "deployed" || !Number.isSafeInteger(release.version)) return 2;
								revision = release.version;
							} catch { return 2; }
							const deployed = helm(["get", "values", lane.release, ...location, "--revision", String(revision), "-o", "json"]);
							if (deployed.status !== 0) return deployed.status;
							const deployedValues = join(temporary, "deployed-values.json");
							writeFileSync(deployedValues, deployed.stdout, { mode: 0o600, flag: "wx" });
							const verified = run("node", [join(chart, "../template-publication-deploy.ts"), "verify-live", deployedValues, plan], "stdout");
							if (verified.status !== 0) return verified.status;
						}
						return publicationPhase(phase, plan, manifest);
					},
					confirmApproval: () => {
						const approval = env.AGENT_INFRA_DEPLOY_APPROVAL_FILE;
						if (!approval || run("node", [join(root, "scripts/deploy-gate.mjs"), "--env", "prod", "--rendered", manifest,
							"--approval-file", approval], "stderr", { artifact }).status !== 0) return 2;
						staged!.confirm();
						staged!.validateSelection();
						return 0;
					},
					bootstrapRegistry: () => bootstrapRegistry(manifest),
					prewarm: () => {
						confirmAction();
						const result = run("node", [requirePrewarm(), "--rendered", manifest,
							"--release", lane.release, "--release-namespace", lane.helmHistoryNamespace], "none");
						output += redactEvaluationOutput(context, result.stdout);
						if (result.status !== 0) {
							const code = /^prewarm-rollout-caches: (PREWARM_CACHE_[A-Z_]+)(?:[ \t]|$)/mu.exec(result.stderr)?.[1];
							output += `\n${code ?? "PREWARM_CACHE_FAILED"}\n`;
							return 2;
						}
						confirmAction();
						requirePrewarm();
						return 0;
					},
				});
				return { exitCode, message: selected.message };
			};
			const result = write ? writeRelease() : !gate ? deployDiff(target, reads) : gate.pending ? deployPendingDiff(target, {
				...gateReads,
				pendingValues,
			}) : deployReadyGate(target, gateReads);

			if (result.exitCode === 0) confirmAction();
			const images = write ? writeImages : readImages();
			if (images) context.receipt.images = images;
			else if (checksImages) delete context.receipt.images;
			if (result.message) output += `\n${result.message}\n`;
			recordStep(context, stepName, result.exitCode, started, result.errorCode ?? output);
			if (result.exitCode !== 0 && checksImages && images && !images.passed && images.counts.missing)
				throw new DeployError("DEPLOY_IMAGE_REGISTRY_MISSING", `${images.counts.missing} rendered digest(s) are missing from the internal registry; mirror them first`);
			if (invalidWriteImages) throw new DeployError("DEPLOY_IMAGE_CHECK_REQUIRED", "a successful internal registry check is required");
			if (result.exitCode !== 0) throw new DeployError("DEPLOY_STEP_FAILED", `${stepName} failed; see the command output Secret`);
			if (checksImages) {
				if (!images?.passed || images.checked === 0)
					throw new DeployError("DEPLOY_IMAGE_CHECK_REQUIRED", "a successful internal registry check is required");
				offlineCheck(context, "registry");
			}
			return output;
		} finally {
			if (artifact !== undefined) closeSync(artifact);
			rmSync(temporary, { recursive: true, force: true });
		}
	} finally {
		staged?.cleanup();
		const standalone = context.inputs.command === "diff";
		const label = standalone ? `standalone production diff${gate ? " pending gate" : ""}` :
			`production deploy ${stepName}${gate?.pending ? " pending" : ""}`;
		appendFileSync(context.log, `\n$ ${label}\n${output}`);
	}
}

function productionRead(context: Context, gate?: { output: string; pending: boolean }): string {
	return productionCommand(context, gate);
}

function bindRollbackAgentSource(context: Context) {
	const sqlFile = "operator/single-agent-release-compat.sql";
	const source = ["production-single-agent.ts", "production-evaluation-input.ts", "single-agent-input.ts",
		"single-agent-release-deploy.ts", "database-initialization.ts", sqlFile].map(name => {
		const pinned = requireProductionDispatchTool(context, `deploy/ack/${name}`);
		const selected = readRegular(pinned.file);
		const runtime = fileURLToPath(new URL(name, import.meta.url));
		const loaded = runtime === pinned.file ? selected : readRegular(runtime);
		if (selected.text !== pinned.contents || loaded.text !== pinned.contents) throw productionDispatchChanged();
		return { name, selected, loaded };
	});
	const sql = source.find(({ name }) => name === sqlFile)!.loaded.text;
	return (input?: string) => {
		requireProductionDispatch(context);
		for (const { selected, loaded } of source) {
			selected.confirm();
			if (loaded !== selected) loaded.confirm();
		}
		if (input !== undefined && input !== sql) throw productionDispatchChanged();
	};
}

function managedRollback(context: Context, checkOnly: boolean): void {
	const name = checkOnly ? "rollback check" : "rollback";
	const started = Date.now();
	const root = join(context.helm, "agent-infra");
	const env = { ...context.env };
	delete env.ACTIONS_RESULTS_URL;
	delete env.ACTIONS_RUNTIME_TOKEN;
	delete env.ACTIONS_RUNTIME_URL;
	console.log(`Running ${name}`);
	let output = "";
	try {
		let kubeconfig: string;
		try { kubeconfig = confirmProductionKubeconfig(context, env); }
		catch { throw new RollbackError("DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED"); }
		const laneInput = readProtected(root, "environments/prod", "lane.json");
		const deployment = JSON.parse(laneInput.text);
		const lane = context.lane!;
		if (!statSync(join(root, "values-prod.yaml"), { throwIfNoEntry: false })?.isFile() ||
			deployment.namespace !== lane.namespace || deployment.release !== lane.release ||
			(deployment.helmHistoryNamespace ?? lane.namespace) !== lane.helmHistoryNamespace ||
			!Array.isArray(deployment.productionHosts) || deployment.productionHosts.some((host: unknown) => typeof host !== "string"))
			throw new RollbackError("DEPLOY_ROLLBACK_LANE_INVALID");
		let approval: { deploymentCommit: string; fromRevision: string } | undefined;
		if (!checkOnly) {
			const deploymentCommit = context.env.PLANNED_HELM_COMMIT;
			// prepareRelease sets this revision only after matching PLANNED_RELEASE.
			const fromRevision = context.selectedRevision;
			if (!deploymentCommit || !sha40.test(deploymentCommit) || deploymentCommit !== context.receipt.helmCommit ||
				fromRevision === undefined || !Number.isSafeInteger(fromRevision) || fromRevision < 1)
				throw new RollbackError("DEPLOY_ROLLBACK_APPROVAL_CHANGED");
			approval = { deploymentCommit, fromRevision: String(fromRevision) };
		}

		let boundInstallation: ReturnType<typeof readProtected> | undefined;
		let material: { namespaceUid: string; installationId: string } | undefined;
		const installation = () => material ??= JSON.parse((boundInstallation ??=
			readProtected(root, ".secrets/prod", "material/installation.json")).text);
		let confirmSource: ReturnType<typeof bindRollbackAgentSource>;
		try { confirmSource = bindRollbackAgentSource(context); }
		catch { throw new RollbackError("DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED"); }
		let databaseInputs: ReturnType<typeof readRegular>[] | null | undefined;
		const bindDatabaseInputs = (revision: string | undefined, stdout: string) => {
			if (databaseInputs !== undefined) return;
			let values;
			try { values = JSON.parse(stdout); }
			catch { return; } // The adapter reports invalid Helm values.
			const api = values?.configuration?.api ?? {};
			if (!Object.hasOwn(api, "standard-template-target.json") || values?.postgres?.enabled !== true) return;
			// The adapter rejects the old declaration on the target. On the current or a prior
			// revision it can coexist with the managed target that requires revocation.
			if (revision === String(context.inputs.revision) && Object.hasOwn(api, "standard-template-release.json")) return;
			// Retain the inputs across the check and write calls, including the approval between them.
			try {
				databaseInputs = [readRegular(join(root, "values-prod.yaml")), readRegular(join(root, "values-generic-chart-prod.yaml")),
					readProtected(root, ".secrets/prod", "material/platform-database-url")];
			} catch { databaseInputs = null; } // Preserve the adapter's fixed database error if it also fails.
		};
		// The rollback guard reads installation material after checking the cluster and namespace.
		const selected = deployRollback({
			...lane, environment: "prod", productionHosts: deployment.productionHosts,
			clusterUid: deployment.cluster?.kubeSystemUid,
			installation: {
				get namespaceUid() { return installation()!.namespaceUid; },
				get installationId() { return installation()!.installationId; },
			},
			deploymentRoot: root, chart: executorChart, kubeconfig,
			scopedNetworkReadback: env.AGENT_INFRA_PRODUCTION_IDENTITY === "service-account",
			approval,
		}, [String(context.inputs.revision), ...(checkOnly ? ["--check"] : [])], {
			confirm: () => env.ASSUME_YES === "1",
			productionSingleAgent: {
				confirmSource(input) {
					confirmSource(input);
					laneInput.confirm();
					boundInstallation?.confirm();
					if (databaseInputs === null) throw productionDispatchChanged();
				for (const file of databaseInputs ?? []) file.confirm();
				},
				start(tool, args, input) {
					const result = spawnSync(tool, args, {
						cwd: context.helm, env, input, timeout: 45_000, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
						stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
					});
					const stdout = result.stdout ?? "";
					if (tool === "helm" && args[2] === "get" && args[3] === "values" && args[6] === "--revision" && result.status === 0)
						bindDatabaseInputs(args[7], stdout);
					return { status: result.error ? 1 : result.status, stdout };
				},
			},
			run(command, args, options) {
				const artifact = options?.artifact && context.artifactEnvironment
					? openArtifactEnvironment(context.work, context.artifactEnvironment) : undefined;
				try {
					const result = spawnSync(command, args, {
						cwd: context.helm, env: options?.env ? { ...env, ...options.env } : env,
						encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
						stdio: ["ignore", "pipe", "pipe", ...(artifact === undefined ? [] : [artifact])],
					});
					const stdout = result.stdout ?? "";
					const operation = command === "helm" ? args[2] : basename(args[0]!);
					const includeOutput = (command === "helm" && (operation === "rollback" || operation === "test")) ||
						(command === "node" && (operation === "networkpolicy-gate.mjs" || operation === "deploy-gate.mjs" ||
							operation === "template-publication-run.ts"));
					const diagnostics = [includeOutput ? stdout : "", result.stderr].filter(Boolean).join("\n");
					if (diagnostics) output += redactEvaluationOutput(context, `${diagnostics}\n`);
					return { status: result.error ? 1 : result.status ?? 1, stdout };
				} finally {
					if (artifact !== undefined) closeSync(artifact);
				}
			},
		});
		output += checkOnly ? `\nrollback of ${lane.release} to revision ${selected.targetRevision} is allowed\n` :
			`\nrolled back ${lane.release} to revision ${selected.targetRevision}; revert the deployment repository commits made after it, then run diff\n`;
	} catch (error) {
		const diagnostic = error instanceof Error &&
			(/^DEPLOY_ROLLBACK_[A-Z_]+$/u.test(error.message) || error.message === "ORDINARY_READBACK_REGISTRATION_UNAVAILABLE")
			? error.message : "DEPLOY_ROLLBACK_INPUT_INVALID";
		output += `\n${diagnostic}\n`;
		if (error instanceof RollbackError && error.cause instanceof Error && /^SINGLE_AGENT_RELEASE_[A-Z_]+$/u.test(error.cause.message))
			output += `${error.cause.message}\n`;
		appendFileSync(context.log, `\n$ ${name}\n${output}`);
		recordStep(context, name, error instanceof RollbackError ? error.exitCode : 2, started, output);
		throw new DeployError("DEPLOY_STEP_FAILED", `${name} failed; see the command output Secret`);
	}
	appendFileSync(context.log, `\n$ ${name}\n${output}`);
	recordStep(context, name, 0, started, output);
}

async function plan(context: Context): Promise<void> {
	const { command } = context.inputs;
	startStage(context, command === "accept" ? "acceptance release" : "release selection");
	context.receipt.revisionBefore = currentRevision(context);
	let reasons: string[] = [];
	if (context.inputs.resume) {
		await recoverPublication(context);
		return;
	}
	if (command === "status") {
		await productionStatus(context);
		const dedicated = context.lane?.helmHistoryNamespace === dedicatedHistoryNamespace;
		const history = readHistory(context, dedicated ? 100 : 10);
		if (dedicated && !history?.some(entry => entry.revision === context.selectedRevision && entry.status === "deployed"))
			throw new DeployError("DEPLOY_RELEASE_MOVED", "the selected production Helm revision is no longer deployed");
		context.receipt.history = history?.slice(-10);
		readImageCaches(context);
		if (context.inputs.baselineStatus) baselineConsumptionStatus(context, context.inputs.baselineStatus);
	}
	if (command === "diff" || command === "deploy") {
		startStage(context, "render inputs");
		prepareEvaluationInput(context);
		prepareTemplatePublicationIds(context);
	}
	if (["deploy", "diff", "verify"].includes(command)) await prepareSdkSessionWriteApprovalInput(context);
	const cache = command === "deploy" || command === "diff" ? await prepareProductionImageCaches(context) : undefined;
	const preflight = ["deploy","diff","verify"].includes(command) ? await preparation(context, cache?.manifest) : undefined;
	if (command === "diff") {
		if (context.sdkWriteTransition)
			await prepareDeploySessionRecovery(context, preflight!.manifest, preflight?.ready ? preflight.snapshot : undefined);
		offlineCheck(context, "preflight-results");
		if (preflight?.ready) {
			const diff = context.selectedProductionRenderer ? productionRead(context) : required(context, "diff", ["diff"]);
			context.receipt.changes = diffChanges(diff);
			offlineCheck(context, "diff");
		} else {
			prepareNetworkPolicyVerifier(context);
			gate(context, true, context.selectedProductionRenderer);
		}
	}
	if (command === "verify") {
		if (!preflight?.ready) throw new DeployError("DEPLOY_PREFLIGHT_INCOMPLETE", "deployed release lacks verified preflight results");
		const historicalBefore = context.inputs.baselineObservation ? await baselineSnapshot(context) : undefined;
		const revision = context.selectedRevision!;
		const adoptedBefore = productionAdoption(context, revision);
		const declared = context.liveValues?.sessionRuntimeScheduling;
		const recovery = await import("./session-compute-recovery.ts");
		const manifest = releaseManifest(context, revision);
		const namespace = context.lane!.namespace;
		const kubectl = (args: string[]) => capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true });
		let sdkSessionWrite: Receipt["sdkSessionWrite"];
		let installation: SdkMeasurementInstallation | undefined;
		try {
			const phase = recovery.sdkSessionWritePhase(manifest, namespace);
			if (phase?.phase !== declared?.sdkWritePhase || phase?.sha256 !== (declared?.sdkWriteApprovalsSha256 || undefined))
				throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
			const deployment = recovery.sessionRecoveryDeployment(manifest, namespace, kubectl);
			const dualAdmission = deployment?.admission?.includes("eci") === true && deployment.admission.includes("acs");
			const scoped = selectsAcsSessions(context.liveValues) || carriesAcsSessions(context.liveValues);
			if (scoped && !dualAdmission)
				throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
			let installationSha256: string | undefined;
			if (phase) {
				if (!deployment || !dualAdmission) throw new Error("SESSION_RECOVERY_WRITE_ADMISSION_DRIFT");
				installation = sessionRecoveryInstallation(context);
				recovery.confirmLiveSdkSessionRecovery(manifest, namespace, kubectl, deployment.platformAdmissionSha256);
				recovery.confirmSdkSessionWriteRollout(manifest, namespace, kubectl);
				if (!installation.clusterUid || !installation.namespaceUid || !installation.installationId)
					throw new Error("SESSION_RECOVERY_INSTALLATION_DRIFT");
				installationSha256 = createHash("sha256").update(JSON.stringify(installation)).digest("hex");
			}
			const release = validateDeploymentRelease(JSON.parse(readFileSync(context.env.AGENT_INFRA_RELEASE_FILE!, "utf8")));
			sdkSessionWrite = {
				revision, phase: phase?.phase ?? "legacy", dualAdmission,
				sessionCompute: deployment?.session, installationSha256,
				sdkDigest: release.manifests["templates-amd64"]!.images.codex!.digest,
				workerDigest: release.manifests["platform-amd64"]!.images.platformWorker!.digest,
			};
		} catch (error) {
			logSessionRecoveryEvidenceFailure(context, error);
			throw new DeployError("DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN", "could not confirm Session write admission from the deployed revision");
		}
		verifyIndependentDeployment(context, revision);
		if (historicalBefore) {
			if (!isDeepStrictEqual(historicalBefore, await baselineSnapshot(context)))
				throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "production baseline changed during the independent Verify");
			context.receipt.baselineSnapshot = historicalBefore;
			context.receipt.revisionAfter = revision;
		}
		if (deployedReleaseRevision(context) !== revision || releaseManifest(context, revision) !== manifest ||
			(installation && !isDeepStrictEqual(installation, sessionRecoveryInstallation(context))))
			throw new DeployError("DEPLOY_RELEASE_MOVED", "production adoption moved during Session write verification");
		context.receipt.sdkSessionWrite = sdkSessionWrite;
		if (adoptedBefore && isDeepStrictEqual(adoptedBefore, productionAdoption(context, revision)))
			context.receipt.productionAdoption = adoptedBefore;
	}
	if (command === "accept") await accept(context);
	if (command === "deploy") {
		requireHistoricalBaselinePath(context);
		startStage(context, "preflight measurement");
		if (preflight?.measurementTuples.length && context.receipt.preflight === "required")
			await checkProductionMeasurementLedger(context, preflight.measurementTuples);
		offlineCheck(context, "preflight-results");
		startStage(context, "recovery evidence");
		const history = await historyReceiptVerifier(context, preflight!.manifest);
		const sessionRecovery = await prepareDeploySessionRecovery(context, preflight!.manifest, preflight?.ready ? preflight.snapshot : undefined);
		const ordinaryReads = !history && !sessionRecovery && !context.inputs.baselineConfirmation;
		reasons = deployApprovalReasons(context, !preflight?.ready, ordinaryReads);
		if (preflight?.ready) {
			if (history || sessionRecovery) {
				const full = captureProductionDiff(context);
				startStage(context, "recovery evidence");
				history?.verify(full.rendered);
				sessionRecovery?.verify(full.rendered, preflight.snapshot());
				context.receipt.changes = diffChanges(full.output);
			} else {
				const output = ordinaryReads && context.selectedProductionRenderer
					? productionRead(context) : required(context, "diff", ["diff"]);
				context.receipt.changes = diffChanges(output);
			}
			offlineCheck(context, "diff");
		}
		if (history) output(context, "history_receipt_plan", history.binding);
		if (context.inputs.baselineConfirmation) {
			await requireBaselineConfirmation(context);
			preflight!.verifyPreparedResults(context.receipt.baselinePlan!.snapshot.results);
			reasons.push(baselineApproval);
		}
	}
	if (command === "rollback") {
		await prepareRollback(context);
		managedRollback(context, true);
		reasons = publicationRollback(context);
		context.receipt.history = readHistory(context, 10);
	}
	startStage(context, "approval");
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
	if (context.inputs.resume) {
		await recoverPublication(context);
		return;
	}
	const approved = context.env.APPROVAL_RESULT === "success";
	startStage(context, "release selection");
	const plannedReasons = (context.env.PLANNED_REASONS ?? "").split(",").filter(Boolean);
	context.receipt.revisionBefore = currentRevision(context);
	const adoptedBefore = command === "deploy" ? productionAdoption(context, context.receipt.revisionBefore) : undefined;
	const effects: FailedApply["effects"] = {
		helm: "not-started", templatePublication: "not-started", secretBaseline: "not-started",
		preflightAdoption: "not-started", historyReceipt: "not-started", measurement: "not-started",
	};
	let sessionRecovery: Awaited<ReturnType<typeof prepareDeploySessionRecovery>>;
	let ordinaryReads = false;
	let cache: Awaited<ReturnType<typeof prepareProductionImageCaches>> | undefined;
	let consumedBaseline: BaselineObject | undefined;
	let confirmedSnapshot: BaselineSnapshot | undefined;
	let compareBeforeWrite: BaselineSnapshot | undefined;
	const admitWrite = (pending = false) => {
		startStage(context, "approval");
		requireSelectedProductionWriteInputs(context);
		if (command === "deploy") prepareRelease(context, context.lane!);
		const currentReasons = command === "deploy" ? deployApprovalReasons(context, pending, ordinaryReads) : publicationRollback(context);
		if (context.inputs.baselineConfirmation) currentReasons.push(baselineApproval);
		startStage(context, "approval");
		sessionRecovery?.confirm();
		context.receipt.approval = { ...planApproval(command, currentReasons), approved };
		const refused = admissionError({ command, approved, plannedReasons, currentReasons });
		if (refused) throw new DeployError("DEPLOY_APPROVAL_REQUIRED", refused);
		if (command === "deploy") {
			const revision = context.selectedRevision!;
			const lane = context.lane!;
			const settled = revision === 0 ? JSON.parse(capture(context,"helm",["list","--all","--filter",`^${lane.release}$`,"-n",lane.helmHistoryNamespace,"-o","json"])) : readHistory(context,1);
			if (!Array.isArray(settled) || (revision === 0 ? settled.length !== 0 : settled.at(-1)?.revision !== revision ||
				(settled.at(-1)?.status !== "deployed" && !(settled.at(-1)?.status === "failed" && context.adoptedFailedRevision === revision))))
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
		cache?.confirm?.();
		if (consumedBaseline) {
			if ((compareBeforeWrite && !isDeepStrictEqual(baselineSnapshot(context), { ...compareBeforeWrite, baseline: consumedBaseline })) ||
				(confirmedSnapshot && baselineReplicas(context, confirmedSnapshot.adoption.revision) !== confirmedSnapshot.replicas) ||
				!isDeepStrictEqual(liveBaselineObject(context), consumedBaseline))
				throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "the consumed baseline changed before writing");
			compareBeforeWrite = undefined;
		}
		requireSelectedProductionWriteInputs(context);
	};
	try {
		if (command === "rollback") {
			await prepareRollback(context);
			admitWrite();
			managedRollback(context, false);
			await confirmSessionRecoveryReadback(context);
			if (context.receipt.approval?.reasons.includes("publication-channel-recovery")) {
				throw new DeployError("DEPLOY_PUBLICATION_CHANNEL_RECOVERY_REQUIRED", "rollback completed; restore and verify its publication channel in this change window");
			}
		} else {
			requireHistoricalBaselinePath(context);
			startStage(context, "approval");
			const approvalFile = join(mkdtempSync(join(context.work, "approval-")), "plan.json");
			writeFileSync(approvalFile, JSON.stringify({
				currentRevision: context.selectedRevision === 0 ? null : context.selectedRevision,
				approvalReasons: approved ? plannedReasons : [],
			}), { mode: 0o400, flag: "wx" });
			context.env.AGENT_INFRA_DEPLOY_APPROVAL_FILE = approvalFile;
			const verifiedPlan = readProductionMeasurementPlan(context, true);
			startStage(context, "render inputs");
			prepareEvaluationInput(context, verifiedPlan);
			prepareTemplatePublicationIds(context, verifiedPlan);
			const announced = context.receipt.templatePublication;
			if (announced?.changed.length) {
				const ids = announced.changed.map(template => announced.publicationIds[template]!);
				const notice = `Standard template publication ${ids.join(", ")}: after the Helm upgrade and smoke this Apply prepares ` +
					"each ID with the deployment publication identity and activates it; no administrator step is needed.";
				console.log(notice);
				appendFileSync(context.log, `\n${notice}\n`);
			}
			await prepareSdkSessionWriteApprovalInput(context);
			requireSelectedProductionWriteInputs(context);
			cache = await prepareProductionImageCaches(context, verifiedPlan);
			requireSelectedProductionWriteInputs(context);
			const preflight = await preparation(context, cache.manifest);
			startStage(context, "recovery evidence");
			const history = await historyReceiptVerifier(context, preflight.manifest);
			sessionRecovery = await prepareDeploySessionRecovery(context, preflight.manifest, preflight.ready ? preflight.snapshot : undefined);
			ordinaryReads = !history && !sessionRecovery && !context.inputs.baselineConfirmation;
			if (context.inputs.baselineConfirmation) {
				if (!verifiedPlan?.baselinePlan) throw planMoved();
				preflight.verifyPreparedResults(verifiedPlan.baselinePlan.snapshot.results);
				if (!preflight.ready) await validateProductionMeasurement(context, preflight.measurementTuples, verifiedPlan);
				admitWrite(!preflight.ready);
				consumedBaseline = await requireBaselineConfirmation(context, verifiedPlan);
				if (!consumedBaseline) throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "original Apply did not consume the baseline");
				confirmedSnapshot = compareBeforeWrite = verifiedPlan?.baselinePlan?.snapshot;
			} else if (verifiedPlan?.baselinePlan) {
				throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "the original Plan requires one-time baseline confirmation");
			}
			if (!preflight.ready) {
				const measurement = consumedBaseline && await validateProductionMeasurement(context, preflight.measurementTuples, verifiedPlan);
				admitWrite(true);
				startStage(context, "preflight measurement");
				bindProductionMeasurement(context, measurement || await validateProductionMeasurement(context, preflight.measurementTuples, verifiedPlan));
			}
			let fullManifest: string | undefined;
			const diff = (snapshot?: ResultSnapshot) => {
				if (history || sessionRecovery) {
					const full = captureProductionDiff(context);
					startStage(context, "recovery evidence");
					history?.verify(full.rendered);
					if (sessionRecovery) sessionRecovery.verify(full.rendered, snapshot ?? preflight.snapshot());
					fullManifest = full.rendered;
					context.receipt.changes = diffChanges(full.output);
				} else {
					const output = ordinaryReads && context.selectedProductionRenderer
					? productionRead(context) : required(context, "diff", ["diff"]);
				context.receipt.changes = diffChanges(output);
				}
			};
			startStage(context, "Secret baseline");
			const baselineRoot = join(context.helm, "agent-infra", ".secrets", "prod");
			const acceptMaterialization = prepareProductionBaselineMaterialization(context, baselineRoot);
			const writeBaseline = baselineKubectl(context);
			let baselineSyncResponse: BaselineObject | undefined;
			const baseline = syncSecretBaseline(baselineRoot, secretNamespace,
				(args, input) => {
					if (!consumedBaseline || args[0] !== "apply") {
						const result = writeBaseline(args, input);
						requireSelectedProductionWriteInputs(context);
						return result;
					}
					const planned = JSON.parse(input!);
					if (planned.metadata?.resourceVersion !== consumedBaseline.version ||
						!isDeepStrictEqual(liveBaselineObject(context), consumedBaseline))
						throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "the consumed object drifted before baseline synchronization");
					requireSelectedProductionWriteInputs(context);
					const raw = writeBaseline([...args, "-o", "json"], input);
					const written = baselineObject(JSON.parse(raw));
					if (written.uid !== consumedBaseline.uid || written.marker !== consumedBaseline.marker ||
						written.version === consumedBaseline.version || written.content !== baselineContent(planned.data))
						throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "server baseline synchronization changed the consumed binding");
					baselineSyncResponse = written;
					return raw;
				}, () => retainedBaselineHashes(context),
				() => {
					if (preflight.ready) diff();
					admitWrite(!preflight.ready);
					startStage(context, "Secret baseline");
					effects.secretBaseline = "unknown";
				},
				(receipt) => { context.receipt.secretBaseline = receipt; });
			acceptMaterialization?.();
			if (consumedBaseline) {
				baseline.confirm();
				const current = liveBaselineObject(context);
				if (!isDeepStrictEqual(current, baselineSyncResponse ?? consumedBaseline))
					throw new DeployError("DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE", "the consumed object drifted during baseline synchronization");
				consumedBaseline = current;
			}
			const beforeWrite = (pending = false) => {
				admitWrite(pending);
				startStage(context, "Secret baseline");
				baseline.confirm();
			};
			preflight.finish(() => {
				beforeWrite(true);
				effects.measurement = "unknown";
			});
			const measured = context.receipt.preflight === "measured";
			// Fresh measurements supply evidence for preparing the publication checked by the full gate.
			const resultPublished = await preflight.publish(diff, () => {
				beforeWrite(measured);
				effects.preflightAdoption = "unknown";
			}, consumedBaseline);
			if (history) {
				startStage(context, "recovery evidence");
				if (!fullManifest) throw invalidHistoryReceipt();
				const current = history.verify(fullManifest);
				beforeWrite();
				preflight.verifyCommittedResults();
				startStage(context, "result publication");
				try {
					if (current.create) {
						effects.historyReceipt = "unknown";
						current.create();
					}
				} catch {
					throw new DeployError("DEPLOY_HISTORY_RECEIPT_WRITE_FAILED", "immutable historical receipt ConfigMap was not confirmed");
				}
			} else if (measured || resultPublished || consumedBaseline) {
				beforeWrite();
			}
			startStage(context, "deploy");
			const releaseFile = context.env.AGENT_INFRA_RELEASE_FILE!;
			requireSelectedProductionWriteInputs(context);
			const release = context.selectedProductionRenderer ? context.selectedRelease! : JSON.parse(readFileSync(releaseFile, "utf8"));
			const adoptedRelease = { ...release, secretBaselineSha256: baseline.sha256,
				secretBaselineReleaseScoped: preflight.releaseScoped, environmentCommit: context.receipt.helmCommit };
			writeFileSync(releaseFile, JSON.stringify(adoptedRelease), { mode: 0o600 });
			context.selectedRelease = adoptedRelease;
			// Helm waits up to 45 minutes without saying which workload is unready; snapshot it into the protected output.
			const watchFile = join(context.work, "deploy-watch.log");
			const watchFd = openSync(watchFile, "w", 0o600);
			const watcher = spawn("bash", ["-c", "while sleep 120; do date -u +%FT%TZ; " +
				"kubectl --request-timeout=30s -n agent-infra get pods --no-headers 2>&1 | grep -v -E ' (Running|Completed) ' | grep -v '^agent-[0-9a-f]' | head -40; " +
				"kubectl --request-timeout=30s -n agent-infra get deploy --no-headers 2>&1 | grep '^agent-infra-'; " +
				"kubectl --request-timeout=30s -n agent-infra get events --field-selector type=Warning --sort-by=.lastTimestamp --no-headers 2>&1 | tail -25 | cut -c1-400; done"],
			{ env: context.env, stdio: ["ignore", watchFd, watchFd] });
			try {
				cache.confirm?.();
				preflight.verifyCommittedResults();
				effects.helm = effects.templatePublication = "unknown";
				if (ordinaryReads && context.selectedProductionRenderer) productionCommand(context, "deploy");
				else required(context, "deploy", ["deploy"]);
			} finally {
				watcher.kill("SIGTERM");
				closeSync(watchFd);
				try { appendFileSync(context.log, `\n--- deploy watch ---\n${readFileSync(watchFile, "utf8").slice(-256 * 1024)}\n--- end ---\n`); } catch { /* best effort */ }
			}
			readImageCaches(context);
			const deployedRevision = deployedReleaseRevision(context);
			const adopted = productionAdoption(context, deployedRevision);
			if (ordinaryReads && context.selectedProductionRenderer)
				verifyIndependentDeployment(context, deployedRevision);
			else verifyOrdinaryDeployment(context, deployedRevision);
			sessionRecovery?.confirmAdoption(deployedRevision);
			const confirmedRevision = deployedReleaseRevision(context);
			if (confirmedRevision !== deployedRevision)
				throw new DeployError("DEPLOY_RELEASE_MOVED", "the deployed revision changed during Verify");
			context.receipt.revisionAfter = deployedRevision;
			if (adopted && isDeepStrictEqual(adopted, productionAdoption(context, deployedRevision)))
				context.receipt.productionAdoption = adopted;
		}
	} catch (error) {
		try {
			context.receipt.revisionAfter = currentRevision(context);
		} catch {
			appendFileSync(context.log, "\nFinal production Helm revision readback also failed.\n");
		}
		if (context.receipt.sessionRecovery && context.receipt.steps.some(step => step.name === (command === "rollback" ? "rollback" : "deploy")))
			await confirmSessionRecoveryReadback(context, false);
		if (adoptedBefore) context.receipt.failedApply = {
			before: adoptedBefore,
			after: productionAdoption(context, context.receipt.revisionAfter),
			effects,
		};
		throw error;
	}
	context.receipt.revisionAfter ??= currentRevision(context);
}

async function confirmSessionRecoveryReadback(context: Context, requireRestored = true) {
	const recovery = context.receipt.sessionRecovery;
	if (!recovery) return;
	try {
		const latest = readHistory(context, 1)?.at(-1);
		if (latest?.status === "deployed" &&
			(context.inputs.command !== "deploy" || latest.revision > (context.selectedRevision ?? 0))) {
			const deployed = releaseManifest(context, latest.revision);
			const namespace = context.lane!.namespace;
			const sessionRecovery = await import("./session-compute-recovery.ts");
			if (createHash("sha256").update(deployed).digest("hex") === recovery.manifestSha256) {
				const lane = context.lane!;
				const values = JSON.parse(capture(context, "helm", ["get", "values", lane.release, "-n", lane.helmHistoryNamespace ?? namespace,
					"--revision", String(latest.revision), "-o", "json"], { secret: true }));
				if (typeof values.deploymentPreflightResults !== "string" ||
					createHash("sha256").update(values.deploymentPreflightResults).digest("hex") !== recovery.archiveSha256)
					throw new Error("SESSION_RECOVERY_ARCHIVE_DRIFT");
				const kubectl = (args: string[]) =>
					capture(context, "kubectl", ["--request-timeout=30s", "-n", namespace, ...args], { secret: true });
				sessionRecovery.confirmLiveSdkSessionRecovery(deployed, namespace, kubectl, context.recoveryPlatformAdmissionSha256);
				if (sessionRecovery.sdkSessionWritePhase(deployed, namespace))
					sessionRecovery.confirmSdkSessionWriteRollout(deployed, namespace, kubectl);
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
		logs.sort((a, b) => b.created.localeCompare(a.created) || b.log.localeCompare(a.log));
		const ordinary = logs.filter(old => old.namespace !== target || old.log !== name);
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
		if (error instanceof DeployError && error.code === "DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED") {
			context.receipt.passed = false;
			context.receipt.error ??= error.message;
			console.log("command output could not be stored using the original cluster connection");
			return;
		}
		const unavailable = error instanceof DeployError && error.code === "DEPLOY_LOG_STORAGE_UNAVAILABLE";
		if (unavailable || (!context.receipt.log && target === logNamespace)) {
			startStage(context, "log storage");
			recordStageFailure(context);
			const message = unavailable ? error.message : "DEPLOY_LOG_STORAGE_UNAVAILABLE: dedicated run log write was not confirmed";
			context.receipt.passed = false;
			context.receipt.error ??= message;
			console.error(message);
			return;
		}
		console.log(context.receipt.log ? "command output stored; log retention incomplete" : "command output could not be stored in the cluster");
	}
}

export async function main(phase: string, env: NodeJS.ProcessEnv = process.env, artifactEnvironment?: NodeJS.ProcessEnv): Promise<number> {
	const temp = env.RUNNER_TEMP ?? "";
	const command = env.DEPLOY_COMMAND ?? "";
	const receiverRun = command === receiverPermissionCommand;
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
		diagnostics: { enabled: command === "deploy" || command === "accept" },
		registryDependencies: { prepared: false },
		inputs: { command: "status" },
		phase,
		work,
		log: join(work, "output.log"),
		receipt,
		// CUTOVER=1: the lane already serves its production hosts; deploy.sh still refuses to move them.
		// deploy.sh writes its internal registry check here (diff, deploy); step() moves it into the receipt.
		env: { ...env, CUTOVER: "1", ASSUME_YES: "1", AGENT_INFRA_STATE_DIR: join(work, "state"), AGENT_INFRA_IMAGE_CHECK_OUTPUT: join(work, "image-check.json") },
		artifactEnvironment,
		helm: join(work, "helm"),
		source: join(work, "source"),
	};
	if (!receiverRun) writeFileSync(context.log, "", { mode: 0o600 });
	// Only the kubeconfig generated and bound by this invocation can authorize cluster logging.
	delete context.env.KUBECONFIG;
	delete context.env.AGENT_INFRA_KUBECONFIG;
	delete context.env.AGENT_INFRA_HELM_REMOTE_SHA256;
	delete context.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE;
	delete context.env.AGENT_INFRA_PUBLICATION_DEPLOYMENT;
	delete context.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE;
	delete context.env.AGENT_INFRA_PRODUCTION_PENDING_RENDER;
	delete context.env.AGENT_INFRA_PRODUCTION_VALUES_CONTRACT;
	delete context.env.AGENT_INFRA_PRODUCTION_VALUES_FILE;
	delete context.env.AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE;
	delete context.env.AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256;
	delete context.env.AGENT_INFRA_ORDINARY_READBACK_ENTRY;
	delete context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY;
	delete context.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT;
	delete context.env.AGENT_INFRA_NETWORK_MOUNTS_COMMAND;
	delete context.env.AGENT_INFRA_NETWORK_MOUNTS_HELM_COMMIT;
	delete context.env.AGENT_INFRA_NETWORK_MOUNTS_HISTORY;
	delete context.env.AGENT_INFRA_NETWORK_MOUNTS_ROLLBACK_TARGET;

	// The chart and release receipt come only from this run.
	delete context.env.AGENT_INFRA_CHART_DIR;
	delete context.env.AGENT_INFRA_RELEASE_FILE;
	try {
		startStage(context, command === "accept" ? "acceptance inputs" : "dispatch inputs");
		context.inputs = parseInputs(env);
		context.preserveBaselineHistoryLogs = context.inputs.command === "deploy" && !context.inputs.resume;
		receipt.command = context.inputs.command;
		if (receiverRun) {
			receipt.receiverPermissions = { namespace: receiverNamespace, identities: [] };
			const started = Date.now();
			const error = await checkReceiverPermissions(receipt.receiverPermissions, phase, context.env);
			if (receipt.receiverPermissions.tree) recordExecutor(context);
			const step: Step = { name: "receiver permission check", seconds: Math.ceil((Date.now() - started) / 1000), exitCode: error ? 1 : 0 };
			if (error) step.errorCodes = [error];
			receipt.steps.push(step);
			if (error) throw new DeployError(error, "the fixed receiver permission check did not pass");
		} else {
			startStage(context, "executor binding");
			recordExecutor(context);
			// The workflow verified the dispatch archive before starting this process.
			if (context.inputs.command === "verify" || context.inputs.command === "diff" || context.inputs.command === "rollback" ||
				context.inputs.command === "deploy")
				context.productionDispatch = readProductionDispatch(context);
			await connect(context);
			startStage(context, "executor binding");
			bindPlannedExecutor(context);
			if (phase === "plan") await plan(context);
			else await apply(context);
		}
		receipt.passed = true;
	} catch (error) {
		recordStageFailure(context);
		receipt.passed = false;
		receipt.error = (error instanceof DeployError ? error.message : "DEPLOY_FAILED: unexpected error; see the command output Secret").slice(0, 500);
		if (receiverRun && !(error instanceof DeployError)) receipt.error = "DEPLOY_RECEIVER_PERMISSION_CHECK_FAILED";
		if (!receiverRun) appendFileSync(context.log, `\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
		console.error(receipt.error);
	} finally {
		for (const file of Object.values(networkEvidenceFiles)) rmSync(join(work, file), { force: true });
		if (!receiverRun) await storeLog(context, !context.inputs.baselineConfirmation && !context.preserveBaselineHistoryLogs);
		writeFileSync(join(temp, "deploy-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
		if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summaryMarkdown(receipt));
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
