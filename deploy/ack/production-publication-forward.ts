import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import type { Receipt } from "./production-deploy.ts";
import {
	administratorRun,
	declaredFieldsMatch,
	releaseResources,
	type AdministratorPublicationState,
} from "./production-publication-admin-prepare.ts";
import type { HelmValues, PublicationPlanItem, publicationPhaseRequest } from "./template-publication-deploy.ts";

export const forwardDeclarationPath = "agent-infra/environments/prod/publication-forward.json";
export const forwardValuesPath = "agent-infra/values-prod.yaml";
export const forwardApproval = "publication-forward";
export const forwardSha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const sha40 = /^[a-f0-9]{40}$/u;
const sha64 = /^[a-f0-9]{64}$/u;
const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const readiness = /^template-[a-f0-9]{64}$/u;
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
export const forwardTemplates = ["claude", "codex", "opencode", "pi"] as const;

export function forwardCheck(condition: unknown, scope: string): asserts condition {
	if (!condition) throw new Error(`PRODUCTION_PUBLICATION_FORWARD_REFUSED: ${scope}`);
}

type Declaration = {
	schemaVersion: 1;
	preparationRunAttempt: string;
	expectedDeployedRevision: number;
	appSourceSha: string;
	sdkDigest: string;
	oldCodexId: string;
	newCodexId: string;
};

export function forwardDeclaration(raw: string): Declaration {
	const value: Declaration = JSON.parse(raw);
	forwardCheck(value && Object.keys(value).sort().join(",") ===
		"appSourceSha,expectedDeployedRevision,newCodexId,oldCodexId,preparationRunAttempt,schemaVersion,sdkDigest" &&
		value.schemaVersion === 1 && positive(value.expectedDeployedRevision) &&
		[value.oldCodexId, value.newCodexId].every(entry => typeof entry === "string" && id.test(entry)) &&
		value.oldCodexId !== value.newCodexId && sha40.test(value.appSourceSha) &&
		/^sha256:[a-f0-9]{64}$/u.test(value.sdkDigest), "reviewed forward declaration");
	administratorRun(value.preparationRunAttempt);
	return value;
}

type Reader = ReturnType<typeof previewArtifactReader>;
type Artifact = { id: number; digest: string };
type ApprovalArtifact = Artifact & { executor: string; run: string; attempt: string };
type Preparation = NonNullable<Receipt["administratorPreparation"]> & { newPublication: AdministratorPublicationState };
export type ForwardState = AdministratorPublicationState & {
	revocations: number;
	counts: { applied: number; rejected: number; pending: number; unknown: number };
	operationId: string | null;
	operationStatus: "pending" | "processing" | "retry_scheduled" | "succeeded" | "failed" | null;
};
export type ForwardReadback = {
	originals: ForwardState[];
	candidate: ForwardState;
	candidateExists: true;
	authoritySha256: string;
	otherAuthoritySha256: string;
	authorityFileSha256: string;
	references: Array<{ actual: string; transport?: string; omittedTransport?: string }>;
};
export type ForwardReceipt = {
	administrator: { run: number; attempt: number; executor: string; helmCommit: string; artifacts: Artifact[] };
	original: Preparation["original"];
	failedResume: Preparation["failedResume"];
	measurement: Preparation["measurement"];
	sdkDigest: string;
	capacityInputSha256: string;
	declarationSha256: string;
	planSha256: string;
	planArtifact?: ApprovalArtifact;
	adoptionPlan?: ApprovalArtifact;
	baselineRevision: number;
	selectedBefore: Record<string, string>;
	selectedAfter: Record<string, string>;
	predecessors: Record<string, string | null>;
	before: ForwardReadback;
	after?: ForwardReadback;
	writes: Array<{ verb: "create" | "patch" | "delete"; kind: string; name: string }>;
	hooks: Array<{ name: string; events: string[]; manifestSha256: string }>;
	hookEffects: ReturnType<typeof forwardHookEffects>;
	hookJobs: ReturnType<typeof readForwardHookJobs>;
	appliedHookJobs?: ReturnType<typeof readForwardHookJobs>;
	migrationLedgerSha256s: Record<string, string>;
	directoryAclSha256: string | null;
	helmHistoryWrites: ReturnType<typeof forwardHelmHistoryWrites>;
	signedReadback: Array<Pick<ForwardState, "publicationId" | "status" | "counts">>;
	completion?: ReturnType<typeof forwardCompletion>;
	ownershipNoops: number;
	rollbackWrites: ForwardReceipt["writes"];
	appliedHooks?: string[];
	helmUpgrade: "planned" | "already-adopted" | "unconfirmed" | "confirmed";
	publications: Array<{ publicationId: string; action: "observed" | "attempted" | "confirmed" | "unconfirmed" }>;
	readbackDifferences?: string[];
	revokePath: string;
	revocation: "not-ready" | "awaiting-administrator" | "confirmed";
	verify: "not-run" | "failed" | "passed";
};

export function readForwardPreparation(reader: Reader, declaration: Declaration, identity: string) {
	const { run, attempt } = administratorRun(declaration.preparationRunAttempt);
	const root = `actions/runs/${run}/attempts/${attempt}`;
	const executed = reader.json(root);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	const repository = "AgoraIO-Extensions/agent-infra";
	const path = ".github/workflows/deploy-production.yml";
	const repoId = executed.repository?.id;
	forwardCheck(executed.id === run && executed.run_attempt === attempt && executed.workflow_id === workflow.id &&
		workflow.path === path && executed.path === path && executed.event === "workflow_dispatch" &&
		executed.display_title === "workflow_dispatch | deploy-production | deploy" &&
		executed.status === "completed" && executed.conclusion === "success" && executed.head_branch === "main" &&
		executed.repository?.full_name === repository && executed.head_repository?.full_name === repository &&
		positive(repoId) && executed.head_repository?.id === repoId && sha40.test(executed.head_sha) &&
		["ahead", "identical"].includes(reader.json(`compare/${executed.head_sha}...main`).status), "native preparation source");
	const jobs = reader.json(`${root}/jobs?per_page=100`);
	forwardCheck(Array.isArray(jobs.jobs) && jobs.jobs.length === jobs.total_count, "native preparation jobs");
	const checkJob = (name: string, steps: string[]) => {
		const matches = jobs.jobs.filter((job: any) => job.name === name);
		const [job] = matches;
		forwardCheck(matches.length === 1 && positive(job.id) && job.run_id === run && job.run_attempt === attempt &&
			job.head_sha === executed.head_sha && job.status === "completed" && job.conclusion === "success" &&
			steps.every(step => job.steps?.some((entry: any) => entry.name === step && entry.conclusion === "success")),
			"native preparation job did not complete");
		return job;
	};
	checkJob("Plan", ["Download trusted executor code", "Plan", "Upload plan receipt"]);
	checkJob("Approve", ["Record approval"]);
	const writer = checkJob("Apply", ["Download trusted executor code", "Apply", "Upload apply receipt"]);
	const identities = [...reader.jobLog(writer.id).matchAll(/^\S+\s+PLANNED_DEPLOY_IDENTITY: (direct-oidc|service-account)\r?$/gmu)];
	forwardCheck(identities.length === 1 && identities[0]![1] === identity, "production identity differs from administrator preparation");

	const artifacts: Artifact[] = [];
	const read = (phase: "plan" | "apply") => {
		const artifact = reader.readVerified(run, `deploy-${phase}-receipt-${attempt}`, "deploy-receipt.json");
		forwardCheck(artifact?.run?.id === run && artifact.run.head_sha === executed.head_sha && artifact.run.head_branch === "main" &&
			artifact.run.repository_id === repoId && artifact.run.head_repository_id === repoId, "native preparation artifact");
		artifacts.push({ id: artifact.id, digest: artifact.digest });
		const receipt: Receipt = JSON.parse(artifact.text);
		forwardCheck(receipt.kind === "agent-infra-production-deploy" && receipt.schemaVersion === 1 &&
			receipt.command === "deploy" && receipt.phase === phase && receipt.passed === true &&
			receipt.run?.id === String(run) && receipt.run.attempt === String(attempt) &&
			receipt.sourceSha === declaration.appSourceSha && sha40.test(receipt.helmCommit ?? "") &&
			receipt.revisionBefore === declaration.expectedDeployedRevision - 1 && receipt.approval?.required === true &&
			isDeepStrictEqual(receipt.approval.reasons, ["publication-administrator-preparation"]), "preparation receipt identity");
		return receipt;
	};
	const plan = read("plan");
	const apply = read("apply");
	const planned = plan.administratorPreparation;
	const prepared = apply.administratorPreparation;
	forwardCheck(planned && prepared && apply.approval?.approved === true && apply.revisionAfter === declaration.expectedDeployedRevision &&
		apply.helmCommit === plan.helmCommit && apply.version === plan.version &&
		isDeepStrictEqual(apply.publication, plan.publication) && prepared.authorityVerified === true &&
		prepared.routes === "installed" && prepared.verify === "passed" && prepared.newPublication &&
		prepared.newPublicationId === declaration.newCodexId && prepared.newPublication.publicationId === declaration.newCodexId &&
		prepared.originals[1]?.publicationId === declaration.oldCodexId && prepared.newPublication.status === "prepared" &&
		prepared.newPublication.workerReady === false && prepared.newPublication.activations === 0 && prepared.newPublication.outbox === 0 &&
		apply.steps.some(step => step.name === "verify" && step.exitCode === 0) &&
		sha64.test(prepared.planSha256) && sha64.test(prepared.declarationSha256) && sha64.test(prepared.measurement.sha256) &&
		isDeepStrictEqual(prepared.planArtifact, { ...artifacts[0], executor: executed.head_sha, run: String(run), attempt: String(attempt) }) &&
		(["planSha256", "declarationSha256", "original", "failedResume", "measurement", "newPublicationId", "originals", "apiReplicas", "writes"] as const)
			.every(key => isDeepStrictEqual(planned[key], prepared[key])), "the approved administrator preparation did not finish");
	const administrator = { run, attempt, executor: executed.head_sha as string, helmCommit: apply.helmCommit!, artifacts };
	return { administrator, prepared: prepared as Preparation, version: apply.version, publication: apply.publication, writer };
}

export function forwardAdoptionDescription({ run, attempt, id, digest }: ApprovalArtifact) {
	return "publication-forward:" + run + "/" + attempt + ":" + id + ":" + digest;
}

export function readForwardAdoptionPlan(reader: Reader, description: string, releasedAt: number) {
	const match = typeof description === "string" &&
		/^publication-forward:([1-9][0-9]{0,14})\/([1-9][0-9]{0,5}):([1-9][0-9]{0,14}):(sha256:[a-f0-9]{64})$/u.exec(description);
	forwardCheck(match, "the adopted Helm revision lacks its original approved Plan pointer");
	const [, runString, attemptString, idString, digest] = match;
	const run = Number(runString);
	const attempt = Number(attemptString);
	const id = Number(idString);
	const root = "actions/runs/" + run + "/attempts/" + attempt;
	const executed = reader.json(root);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	const repository = "AgoraIO-Extensions/agent-infra";
	const path = ".github/workflows/deploy-production.yml";
	const repoId = executed.repository?.id;
	const executor = executed.head_sha;
	forwardCheck(executed.id === run && executed.run_attempt === attempt && executed.workflow_id === workflow.id &&
		executed.path === path && workflow.path === path && executed.event === "workflow_dispatch" &&
		executed.display_title === "workflow_dispatch | deploy-production | deploy" && executed.status === "completed" &&
		executed.head_branch === "main" && executed.repository?.full_name === repository &&
		executed.head_repository?.full_name === repository && positive(repoId) && executed.head_repository?.id === repoId &&
		sha40.test(executor) && ["ahead", "identical"].includes(reader.json("compare/" + executor + "...main").status),
		"the original forward run source is unproven");
	const jobs = reader.json(root + "/jobs?per_page=100");
	forwardCheck(Array.isArray(jobs.jobs) && jobs.jobs.length === jobs.total_count, "the original forward jobs are unavailable");
	const checkedJob = (name: string, steps: string[]) => {
		const matches = jobs.jobs.filter((job: any) => job.name === name);
		const [job] = matches;
		forwardCheck(matches.length === 1 && positive(job.id) && job.run_id === run && job.run_attempt === attempt &&
			job.head_sha === executor && job.status === "completed" &&
			steps.every(step => job.steps?.some((entry: any) => entry.name === step && entry.conclusion === "success")),
			"the original forward " + name + " job is unproven");
		return job;
	};
	const plan = checkedJob("Plan", ["Plan", "Upload plan receipt"]);
	const approval = checkedJob("Approve", ["Record approval"]);
	const writer = checkedJob("Apply", ["Download trusted executor code"]);
	forwardCheck(plan.conclusion === "success" && approval.conclusion === "success" &&
		Date.parse(approval.completed_at) <= Date.parse(writer.started_at) &&
		Date.parse(writer.started_at) <= releasedAt && releasedAt <= Date.parse(writer.completed_at) &&
		writer.steps.some((step: any) => step.name === "Apply" &&
			["success", "failure", "cancelled"].includes(step.conclusion)), "the original forward upgrade lacks protected approval");
	const artifact = reader.readVerified(run, "deploy-plan-receipt-" + attempt, "deploy-receipt.json");
	forwardCheck(artifact?.id === id && artifact.digest === digest && artifact.run?.id === run && artifact.run.head_sha === executor &&
		artifact.run.head_branch === "main" && artifact.run.repository_id === repoId && artifact.run.head_repository_id === repoId,
		"the original approved forward Plan ZIP is unavailable or changed");
	const receipt = JSON.parse(artifact.text) as Receipt;
	const original = receipt.forwardPublication;
	const ledgers = original?.migrationLedgerSha256s;
	forwardCheck(ledgers && Object.keys(ledgers).sort().join(",") === "enterprise-directory,platform" &&
		Object.values(ledgers).every(hash => typeof hash === "string" && sha64.test(hash)),
		"the original approved forward Plan has no verified migration ledger digests");
	forwardCheck(receipt.kind === "agent-infra-production-deploy" && receipt.schemaVersion === 1 && receipt.phase === "plan" &&
		receipt.command === "deploy" && receipt.passed === true && receipt.approval?.required === true &&
		receipt.approval.reasons.includes(forwardApproval) && receipt.run?.id === runString && receipt.run.attempt === attemptString &&
		original?.helmUpgrade === "planned" && sha64.test(original.planSha256) && sha64.test(original.directoryAclSha256 ?? "") &&
		Array.isArray(original.hookJobs) && original.hookJobs.length > 0,
		"the original approved forward Plan has no hook evidence");
	return { receipt, original, artifact: { id, digest, run: runString!, attempt: attemptString!, executor } };
}

type Values = {
	publicationAdminIngress?: { publicationIds: string[] };
	automaticTemplatePublication: { enabled: boolean; publicationIds: Record<string, string>; successorOf?: Record<string, string> };
};

export function forwardCandidate<T extends Values>(values: T, previousSource: string, currentSource: string, declaration: Declaration) {
	const change = <V extends Values>(input: V): V => {
		const adjusted = structuredClone(input);
		const policy = adjusted.automaticTemplatePublication;
		const ids = policy?.publicationIds;
		forwardCheck(policy?.enabled && Object.keys(ids ?? {}).sort().join(",") === forwardTemplates.join(",") &&
			Object.values(ids).every(value => typeof value === "string" && id.test(value) && value !== declaration.newCodexId) &&
			new Set(Object.values(ids)).size === 4 && ids.codex === declaration.oldCodexId && !Object.keys(policy.successorOf ?? {}).length,
			"the reviewed four selections or Codex transition changed");
		ids.codex = declaration.newCodexId;
		return adjusted;
	};
	const parse = (text: string): Values => {
		const document = parseDocument(text, { uniqueKeys: true, merge: true });
		forwardCheck(!document.errors.length && !document.warnings.length, "reviewed values are invalid");
		return document.toJS({ maxAliasCount: 100 });
	};
	const before = parse(previousSource);
	const after = parse(currentSource);
	const candidate = change(values);
	const reviewed = change(before);
	const installedAdminIds = values.publicationAdminIngress?.publicationIds;
	if (reviewed.publicationAdminIngress && installedAdminIds)
		reviewed.publicationAdminIngress.publicationIds = installedAdminIds;
	forwardCheck(isDeepStrictEqual(reviewed, after) &&
		isDeepStrictEqual(after.automaticTemplatePublication.publicationIds, candidate.automaticTemplatePublication.publicationIds),
		"the environment changes more than the reviewed Codex selection");
	return candidate;
}

const fingerprintMatches = (actual: ForwardState, expected: AdministratorPublicationState) =>
	actual.publicationId === expected.publicationId && actual.bindingSha256 === expected.bindingSha256 &&
	actual.requestDigest === expected.requestDigest && actual.validationRef === expected.validationRef &&
	actual.preparations === expected.preparations && actual.preparations === 1;

const started = (state: ForwardState) => ["active", "partial", "completed"].includes(state.status);
const counted = (state: ForwardState) => Object.keys(state.counts ?? {}).sort().join(",") === "applied,pending,rejected,unknown" &&
	Object.values(state.counts).every(count => Number.isSafeInteger(count) && count >= 0);
const zero = (state: ForwardState) => state.activations === 0 && state.outbox === 0 &&
	state.operationId === null && state.operationStatus === null &&
	Object.values(state.counts).every(count => count === 0);
const sameCatalog = (state: AdministratorPublicationState, before: AdministratorPublicationState) =>
	state.catalogId === before.catalogId && state.catalogRevision === before.catalogRevision;

type ReadbackPreparation = Pick<Preparation, "originals" | "newPublication" | "apiReplicas">;

function requireForwardReport(report: ForwardReadback, prepared: ReadbackPreparation, adopted: boolean) {
	forwardCheck(report?.candidateExists === true && report.candidate &&
		Array.isArray(report.originals) && report.originals.length === 4 && prepared.originals.length === 4 &&
		Array.isArray(report.references) && report.references.length === 4 &&
		[report.authoritySha256, report.otherAuthoritySha256, report.authorityFileSha256].every(hash => sha64.test(hash)),
		"a ready API did not return the complete publication batch");
	const [claude, oldCodex, opencode, pi] = report.originals;
	const next = report.candidate;
	const [originalClaude, originalCodex, originalOpenCode, originalPi] = prepared.originals;
	forwardCheck([claude, oldCodex, opencode, pi, next].every(state => state && counted(state) &&
		sha64.test(state.bindingSha256) && sha64.test(state.requestDigest) && readiness.test(state.validationRef) &&
		typeof state.workerReady === "boolean") &&
		[claude, oldCodex, opencode, pi].every((state, index) => fingerprintMatches(state!, prepared.originals[index]!)) &&
		fingerprintMatches(next, prepared.newPublication), "stored authorization or request digest changed");
	forwardCheck(claude!.status === "completed" && claude!.activations === 1 && claude!.outbox === 1 &&
		claude!.operationId === `publication-${claude!.publicationId}` && forwardCompletion([claude!]) === "complete" && claude!.revocations === 0 && claude!.workerReady &&
		sameCatalog(claude!, originalClaude!) && claude!.catalogId === claude!.publicationId &&
		[claude!, next, opencode!, pi!].every((state, index) => state.validationRef === report.references[index]?.actual) &&
		report.references[1]?.omittedTransport === oldCodex!.validationRef && next.validationRef !== oldCodex!.validationRef &&
		["paseo-sdk", "paseo-sdk-pod"].includes(report.references[1]?.transport ?? ""),
		"Claude adoption or the SDK admission reference differs from preparation");
	for (const [state, before] of [[next, prepared.newPublication], [opencode!, originalOpenCode!], [pi!, originalPi!]] as const) {
		forwardCheck(before.status === "prepared" && typeof before.catalogId === "string" && id.test(before.catalogId) &&
			!prepared.originals.some(item => item.publicationId === before.catalogId) && before.catalogId !== next.publicationId &&
			typeof before.catalogRevision === "string" && /^[1-9]\d{0,18}$/u.test(before.catalogRevision) &&
			state.revocations === 0, "unverified actual catalog predecessor");
		if (state.status === "prepared") {
			forwardCheck(zero(state) && sameCatalog(state, before) &&
				(adopted || state.workerReady === before.workerReady), "prepared publication drift");
		} else {
			forwardCheck(adopted && started(state) && state.workerReady && state.catalogId === state.publicationId &&
				state.catalogRevision === String(BigInt(before.catalogRevision) + 1n) && state.activations === 1 &&
				state.outbox === 1 && state.operationId === `publication-${state.publicationId}` &&
				["pending", "processing", "retry_scheduled", "succeeded", "failed"].includes(state.operationStatus ?? ""),
				"original operation or catalog CAS diverged");
		}
	}
	forwardCheck(originalCodex!.status === "prepared" && sameCatalog(originalCodex!, prepared.newPublication) &&
		sameCatalog(oldCodex!, next) && zero(oldCodex!) && oldCodex!.workerReady === originalCodex!.workerReady &&
		((oldCodex!.status === "prepared" && oldCodex!.revocations === 0) ||
			(adopted && forwardCompletion([next]) === "complete" && oldCodex!.status === "revoked" && oldCodex!.revocations === 1)),
		"the displaced Codex publication was modified or revoked early");
}

export function requireForwardReadback(reports: ForwardReadback[], prepared: ReadbackPreparation, adopted: boolean) {
	const [report] = reports;
	forwardCheck(report && reports.length === prepared.apiReplicas && reports.length >= 2 &&
		reports.every(item => isDeepStrictEqual(item, report)), "ready API replicas disagree on the complete publication batch");
	requireForwardReport(report, prepared, adopted);
	return report;
}

type PostWriteReadback = {
	previous: ForwardReadback;
	activation?: string;
	revocationAllowed: boolean;
	differences: (fields: string[]) => void;
};

function requireForwardProgress(report: ForwardReadback, { previous, activation, revocationAllowed }: PostWriteReadback) {
	const { originals, candidate, ...authority } = report;
	const { originals: priorOriginals, candidate: priorCandidate, ...priorAuthority } = previous;
	forwardCheck(isDeepStrictEqual(authority, priorAuthority) && isDeepStrictEqual(originals[0], priorOriginals[0]),
		"adopted authority, admission or completed Claude operation changed");
	const { catalogId, catalogRevision, status, revocations, ...oldCodex } = originals[1]!;
	const { catalogId: _id, catalogRevision: _revision, ...priorOldCodex } = priorOriginals[1]!;
	forwardCheck(isDeepStrictEqual({ ...oldCodex, status, revocations }, priorOldCodex) ||
		(revocationAllowed && priorOldCodex.status === "prepared" && status === "revoked" &&
			isDeepStrictEqual({ ...oldCodex, status: "prepared", revocations: 0 }, priorOldCodex)),
		"the displaced Codex publication changed outside its approved revocation");
	for (const [current, prior] of [[candidate, priorCandidate], [originals[2]!, priorOriginals[2]!], [originals[3]!, priorOriginals[3]!]] as const) {
		forwardCheck(current.counts.unknown === 0 ||
			(["active", "partial"].includes(current.status) && current.operationStatus === "processing"),
			"an original publication has unknown target outcomes outside a processing operation");
		if (isDeepStrictEqual(current, prior)) continue;
		forwardCheck(started(current) && (started(prior) || current.publicationId === activation) &&
			prior.operationStatus !== "succeeded" && prior.operationStatus !== "failed" &&
			isDeepStrictEqual(withoutForwardProgress(current, prior.status === "prepared"), withoutForwardProgress(prior, prior.status === "prepared")) &&
			current.counts.applied >= prior.counts.applied &&
			(prior.status !== "completed" || (current.status === "completed" && isDeepStrictEqual(current.counts, prior.counts))),
			"publication changed outside its original activation or operation progress");
	}
}

function withoutForwardProgress(state: ForwardState, activating: boolean) {
	const { status, operationStatus, counts, ...fixed } = state;
	if (!activating) return fixed;
	const { activations, outbox, operationId, catalogId, catalogRevision, ...identity } = fixed;
	return identity;
}

function forwardReadbackDifferences(left: ForwardReadback, right: ForwardReadback): string[] {
	const fields: string[] = [];
	for (const name of ["candidateExists", "authoritySha256", "otherAuthoritySha256", "authorityFileSha256", "references"] as const) {
		if (!isDeepStrictEqual(left[name], right?.[name])) fields.push(name);
	}
	const rows = (batch: ForwardReadback) =>
		[batch?.originals?.[0], batch?.originals?.[1], batch?.candidate, batch?.originals?.[2], batch?.originals?.[3]];
	const actual = rows(right);
	for (const [index, expected] of rows(left).entries()) {
		const row = actual[index];
		const name = ["claude", "displacedCodex", "codex", "opencode", "pi"][index]!;
		for (const field of ["publicationId", "bindingSha256", "requestDigest", "validationRef", "preparations", "workerReady",
			"status", "catalogId", "catalogRevision", "activations", "revocations", "outbox", "operationId", "operationStatus"] as const) {
			if (!isDeepStrictEqual(expected?.[field], row?.[field])) fields.push(`${name}.${field}`);
		}
		for (const field of ["applied", "rejected", "pending", "unknown"] as const) {
			if (!isDeepStrictEqual(expected?.counts?.[field], row?.counts?.[field])) fields.push(`${name}.counts.${field}`);
		}
	}
	return fields.length ? fields : ["reportShape"];
}

export async function reconcileForwardReadback(
	read: (remaining?: () => number) => Iterable<ForwardReadback>, prepared: ReadbackPreparation, postWrite: PostWriteReadback,
) {
	// A Worker claim can temporarily mark a target unknown. Require its original outbox to succeed before advancing.
	const unresolved = new Set<string>();
	const settled = new Map<string, ForwardState>();
	const refusal = () => unresolved.size
		? "original publication target outcomes or their outbox remain unconfirmed"
		: "ready API replicas did not converge on the complete publication batch";
	let deadline: number | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		const retryDeadline = deadline;
		const remaining = retryDeadline === undefined ? undefined : () => {
			const timeout = Math.floor(retryDeadline - performance.now());
			forwardCheck(timeout > 0, refusal());
			return timeout;
		};
		if (remaining) {
			await delay(Math.min(1000, remaining()));
			remaining();
		}
		const reports: ForwardReadback[] = [];
		for (const report of read(remaining)) {
			try {
				requireForwardReport(report, prepared, true);
				requireForwardProgress(report, postWrite);
				for (const state of forwardSelectedStates(report)) {
					if (state.counts.unknown > 0) unresolved.add(state.publicationId);
					if (state.operationStatus !== "succeeded" && state.operationStatus !== "failed") continue;
					const prior = settled.get(state.publicationId);
					forwardCheck(!prior || isDeepStrictEqual(prior, state), "the original terminal operation reports conflicting outcomes");
					settled.set(state.publicationId, state);
				}
			} catch (error) {
				postWrite.differences(forwardReadbackDifferences(postWrite.previous, report));
				throw error;
			}
			reports.push(report);
		}
		remaining?.();
		const [first] = reports;
		forwardCheck(first && reports.length >= 2 && reports.length === prepared.apiReplicas,
			"the expected ready API replica reports are incomplete");
		const different = reports.filter(report => !isDeepStrictEqual(first, report));
		if (!different.length) {
			const states = forwardSelectedStates(first);
			forwardCheck(states.every(state => !settled.has(state.publicationId) || isDeepStrictEqual(state, settled.get(state.publicationId))),
				"the original terminal operation disappeared before replica agreement");
			if (states.every(state => !unresolved.has(state.publicationId) || forwardCompletion([state]) === "complete")) return first;
			postWrite.differences(forwardReadbackDifferences(postWrite.previous, first));
		}
		for (const report of different) postWrite.differences(forwardReadbackDifferences(first, report));
		deadline ??= performance.now() + 30_000;
	}
	throw new Error(`PRODUCTION_PUBLICATION_FORWARD_REFUSED: ${refusal()}`);
}

type Resource = (ReturnType<typeof releaseResources> extends Map<string, infer R> ? R : never) &
	{ metadata: { annotations?: Record<string, string>; labels?: Record<string, string> } };
const policyAnnotation = "agent-infra.agora.io/template-publication-config";

export function requireForwardManifest(before: string, after: string, declaration: Declaration, candidate: Values) {
	const current = releaseResources(before);
	const rendered = releaseResources(after);
	const one = (objects: typeof current, kind: string, name: string): Resource => {
		const matches = [...objects.values()].filter(item => item.kind === kind && item.metadata.name === name);
		forwardCheck(matches.length === 1, "configuration object missing from rendered diff");
		return matches[0]!;
	};
	const writes: ForwardReceipt["writes"] = [];
	const changes: Array<{ name: string; field: string; path: RegExp; from: string; to: string }> = [];
	for (const component of ["api", "worker"]) {
		const name = "agent-infra-" + component;
		const oldDeployment = one(current, "Deployment", name);
		const deployment = one(rendered, "Deployment", name);
		const projected = structuredClone(oldDeployment);
		const volume = (object: Resource) => object.spec.template.spec.volumes.find((entry: any) => entry.name === component + "-configuration");
		const oldName = volume(oldDeployment)?.secret?.secretName;
		const newName = volume(deployment)?.secret?.secretName;
		const pattern = new RegExp(`^agent-infra-${component}-configuration-[a-f0-9]{10}$`, "u");
		forwardCheck(pattern.test(oldName) && pattern.test(newName) && oldName !== newName, "immutable configuration Secret name");
		volume(projected).secret.secretName = newName;
		changes.push({ name, field: "secretName", path: /^spec\.template\.spec\.volumes\[\d+\]\.secret$/u, from: oldName, to: newName });
		if (component === "api") {
			const metadata = projected.metadata.annotations;
			const oldEncoded = metadata?.[policyAnnotation];
			const newEncoded = deployment.metadata.annotations?.[policyAnnotation];
			forwardCheck(metadata && oldEncoded && newEncoded, "rendered API publication policy unavailable");
			const oldPolicy = JSON.parse(Buffer.from(oldEncoded, "base64").toString());
			const policy = JSON.parse(Buffer.from(newEncoded, "base64").toString());
			forwardCheck(oldPolicy.publicationIds?.codex === declaration.oldCodexId &&
				isDeepStrictEqual(policy, candidate.automaticTemplatePublication), "rendered API selection changed outside the approved policy");
			oldPolicy.publicationIds.codex = declaration.newCodexId;
			forwardCheck(isDeepStrictEqual(oldPolicy, policy), "rendered API policy changed outside the approved selection");
			changes.push({ name, field: policyAnnotation, path: /^metadata\.annotations$/u,
				from: oldEncoded, to: newEncoded });
			metadata[policyAnnotation] = newEncoded;
		}
		forwardCheck(isDeepStrictEqual(projected, deployment), "API or Worker would roll with an unrelated configuration change");
		const oldSecret = one(current, "Secret", oldName);
		const newSecret = one(rendered, "Secret", newName);
		const replacement = structuredClone(oldSecret);
		const data = replacement.data;
		const module = Buffer.from(data["configuration.mjs"], "base64").toString();
		const oldSelection = JSON.stringify({ publicationId: declaration.oldCodexId }).slice(1, -1);
		const newSelection = JSON.stringify({ publicationId: declaration.newCodexId }).slice(1, -1);
		forwardCheck(module.split(oldSelection).length === 2 && !module.includes(newSelection) &&
			oldSecret.immutable === true, "the selected publication must change exactly once in each workload module");
		replacement.metadata.name = newName;
		data["configuration.mjs"] = Buffer.from(module.replace(oldSelection, newSelection)).toString("base64");
		forwardCheck(isDeepStrictEqual(replacement, newSecret), "unrelated immutable configuration file changed");
		const key = (resource: Resource, objects: typeof current) => [...objects].find(([, value]) => value === resource)![0];
		forwardCheck(!current.has(key(newSecret, rendered)) && !rendered.has(key(oldSecret, current)), "configuration secret name collides");
		current.delete(key(oldSecret, current));
		rendered.delete(key(newSecret, rendered));
		current.set(key(oldDeployment, current), deployment);
		writes.push({ verb: "create", kind: "Secret", name: newName }, { verb: "patch", kind: "Deployment", name },
			{ verb: "delete", kind: "Secret", name: oldName });
	}
	forwardCheck(isDeepStrictEqual(current, rendered), "rendered diff would change another resource");
	return { writes, changes };
}

export function checkForwardSecretCreation(manifest: string, names: string[], dryRun: (secret: Resource) => Resource) {
	const resources: Resource[] = [...releaseResources(manifest).values()];
	for (const name of names) {
		const secret = resources.find(item => item.kind === "Secret" && item.metadata.name === name);
		forwardCheck(secret?.immutable === true, "candidate immutable Secret is missing");
		const expected: Resource = {
			...secret,
			metadata: {
				...secret.metadata,
				namespace: "agent-infra",
				labels: { ...secret.metadata.labels, "app.kubernetes.io/managed-by": "Helm" },
				annotations: { ...secret.metadata.annotations, "meta.helm.sh/release-name": "agent-infra",
					"meta.helm.sh/release-namespace": "agent-infra" },
			},
		};
		const actual = dryRun(expected);
		for (const field of ["uid", "resourceVersion", "creationTimestamp", "managedFields"] as const)
			Reflect.deleteProperty(actual.metadata, field);
		forwardCheck(isDeepStrictEqual(actual, expected), "server admission changed the approved immutable Secret");
	}
}

export function requireForwardLiveDiff(raw: string, scope?: ReturnType<typeof requireForwardManifest>) {
	const entries: any[] = JSON.parse(raw);
	const writes = scope?.writes ?? [];
	forwardCheck(Array.isArray(entries) && entries.length === writes.length && writes.every(write =>
		entries.filter(entry => entry.kind === write.kind && entry.name === write.name && entry.namespace === "agent-infra" &&
			entry.changesSuppressed !== true && entry.changeType === { create: "ADD", patch: "MODIFY", delete: "REMOVE" }[write.verb]).length === 1),
		"native Helm diff disagrees with the declared write set");
	for (const entry of entries.filter(entry => entry.changeType === "MODIFY")) {
		const changes = scope!.changes.filter(change => change.name === entry.name);
		forwardCheck(Array.isArray(entry.changes) && entry.changes.length === changes.length &&
			changes.every(change => entry.changes.filter((field: any) => field.change === "replace" && field.field === change.field &&
				change.path.test(field.path) && field.oldValue === change.from && field.newValue === change.to).length === 1),
			"native Helm diff changed an unrelated deployment field");
	}
}

export function forwardTargets(values: HelmValues,
	items: PublicationPlanItem[], prepared: Preparation, batch: ForwardReadback): PublicationPlanItem[] {
	const initial = [prepared.originals[0]!, prepared.newPublication, prepared.originals[2]!, prepared.originals[3]!];
	const observed = forwardSelectedStates(batch);
	const ids = values?.automaticTemplatePublication?.publicationIds;
	forwardCheck(items.length === forwardTemplates.length && items.every((item, index) => item.templateId === forwardTemplates[index] &&
		item.publicationId === initial[index]!.publicationId && item.publicationId === ids?.[item.templateId] &&
		!item.change && !item.retiring && !item.replacing && !item.successorOf), "adopted publication targets differ from the approved selection");
	return items.map((item, index) => ({
		...item,
		validationRef: observed[index]!.validationRef,
		...(index !== 0 && { expectedPreviousPublicationId: initial[index]!.catalogId }),
	}));
}

export const forwardSelectedStates = (batch: ForwardReadback) =>
	[batch.originals[0]!, batch.candidate, batch.originals[2]!, batch.originals[3]!];

type Request = ReturnType<typeof publicationPhaseRequest>;
export async function executeForwardBatch(
	targets: PublicationPlanItem[],
	read: () => Promise<ForwardReadback>,
	request: Request,
	observe: (event: ForwardReceipt["publications"][number]) => void,
) {
	let batch = await read();
	const initial = forwardSelectedStates(batch);
	forwardCheck(targets.length === 4 && initial.every((state, index) =>
		state.publicationId === targets[index]?.publicationId && (state.status !== "prepared" || state.workerReady)),
		"API and Worker did not adopt the full batch");
	forwardCheck(initial.every(state => state.counts.unknown === 0), "an original publication has unknown target outcomes");
	for (const [index, target] of targets.entries()) {
		const state = forwardSelectedStates(batch)[index]!;
		const event = (action: ForwardReceipt["publications"][number]["action"]) => observe({ publicationId: target.publicationId, action });
		if (state.status !== "prepared") {
			event("observed");
			continue;
		}
		event("attempted");
		try {
			const reply = await request("activate", target);
			forwardCheck(!("waitingForWorker" in reply) && reply.publicationId === target.publicationId &&
				["active", "partial", "completed"].includes(reply.status), "activation response is unconfirmed");
		} catch {
			// The write may have committed. Reconcile only the original ID, in the same batch.
		}
		try {
			batch = await read();
			forwardCheck(started(forwardSelectedStates(batch)[index]!), "activation is still unconfirmed");
			event("confirmed");
		} catch (error) {
			event("unconfirmed");
			throw error;
		}
	}
	return batch;
}

type Hook = { name: string; events: string[]; manifest: string };
type HookWrite = { kind: "Job"; name: string; verb: "create" | "delete"; phase: string };

export function forwardHookEffects(hooks: Hook[]) {
	const writes: HookWrite[] = [];
	const persistentEffects: Array<{ hook: string; effect: string }> = [];
	for (const { name, events, manifest } of hooks) {
		if (events.join() === "test") continue;
		const bucket = name === "agent-infra-minio-bucket";
		const job = parseDocument(manifest, { uniqueKeys: true });
		const data = job.toJS();
		const phase = bucket ? "post-upgrade" : "pre-upgrade";
		const policy = bucket ? "before-hook-creation,hook-succeeded" : "before-hook-creation";
		forwardCheck(!job.errors.length && data?.apiVersion === "batch/v1" && data.kind === "Job" &&
			data.metadata?.name === name && (bucket || ["agent-infra-platform-migration", "agent-infra-directory-migration"].includes(name)) &&
			events.join() === (bucket ? "post-install,post-upgrade" : "pre-install,pre-upgrade") &&
			data.metadata.annotations?.["helm.sh/hook"] === events.join() &&
			data.metadata.annotations?.["helm.sh/hook-delete-policy"] === policy,
			"unapproved hook or deletion policy in the Helm write set");
		writes.push({ kind: "Job", name, verb: "delete", phase: "before-hook-creation" },
			{ kind: "Job", name, verb: "create", phase });
		if (bucket) writes.push({ kind: "Job", name, verb: "delete", phase: "hook-succeeded" });
		persistentEffects.push({ hook: name, effect: bucket ? "existing bucket with versioning enabled" : "no unapplied or altered migration" });
		if (name === directoryMigrationHook)
			persistentEffects.push({ hook: name, effect: "reassert existing direct runtime grants on schema, snapshots table and scan_generation sequence" });
	}
	// Helm atomic rollback invokes pre/post-rollback events. The verified hooks have neither.
	return { writes, rollbackWrites: [] as HookWrite[], persistentEffects };
}

const directoryMigrationHook = "agent-infra-directory-migration";
type NativeRead = (args: string[], input?: string) => string;

function removeKubernetesDefaults(
	live: Record<string, unknown>, declared: Record<string, unknown>, defaults: Record<string, unknown>,
) {
	for (const [key, value] of Object.entries(defaults)) {
		if (!Object.hasOwn(declared, key) && live[key] === value) delete live[key];
	}
}

function forwardHookSpecMatches(declared: Record<string, any>, actual: Record<string, any>, name: string, uid: string) {
	const spec = structuredClone(actual);
	delete spec.selector; // Checked against the live Job's UID before comparing its remaining spec.
	removeKubernetesDefaults(spec, declared, {
		completionMode: "NonIndexed", completions: 1, manualSelector: false, parallelism: 1,
		podReplacementPolicy: "TerminatingOrFailed", suspend: false,
	});
	const template = spec.template;
	const podSpec = template.spec;
	const declaredPod = declared.template.spec;
	removeKubernetesDefaults(podSpec, declaredPod, {
		dnsPolicy: "ClusterFirst", schedulerName: "default-scheduler", terminationGracePeriodSeconds: 30,
	});
	for (const [index, container] of podSpec.containers.entries()) {
		removeKubernetesDefaults(container, declaredPod.containers[index] ?? {}, {
			imagePullPolicy: "IfNotPresent", terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File",
		});
	}
	const declaredMetadata = declared.template.metadata ?? {};
	const metadata = template.metadata ?? {};
	const labels = metadata.labels ?? {};
	removeKubernetesDefaults(labels, declaredMetadata.labels ?? {}, {
		"batch.kubernetes.io/controller-uid": uid, "controller-uid": uid,
		"batch.kubernetes.io/job-name": name, "job-name": name,
	});
	if (!Object.keys(labels).length && !declaredMetadata.labels) delete metadata.labels;
	removeKubernetesDefaults(metadata, declaredMetadata, { creationTimestamp: null });
	if (!Object.keys(metadata).length && !declared.template.metadata) delete template.metadata;
	return isDeepStrictEqual(spec, declared);
}

export function readForwardHookJobs(hooks: Hook[], namespace: string, kubectl: NativeRead) {
	const namespacePods = JSON.parse(kubectl(["-n", namespace, "get", "pods", "-o", "json"])).items;
	forwardCheck(Array.isArray(namespacePods), "the namespace Pod inventory is unavailable");
	return hooks.filter(({ events }) => events.includes("pre-upgrade") || events.includes("post-upgrade"))
		.map(({ name, manifest }) => {
			const job = kubectl(["-n", namespace, "get", "job", name, "--ignore-not-found", "-o", "json"]).trim();
			if (!job) return { name, job: null };
			const live = JSON.parse(job);
			const declared = parseDocument(manifest).toJS();
			const { uid, resourceVersion, creationTimestamp } = live.metadata ?? {};
			const selector = Object.entries(live.spec?.selector?.matchLabels ?? {});
			const label = selector[0]?.[0];
			forwardCheck(live.metadata?.namespace === namespace && typeof uid === "string" && /^[a-zA-Z0-9_-]+$/u.test(uid) &&
				typeof resourceVersion === "string" && resourceVersion.length > 0 && Number.isFinite(Date.parse(creationTimestamp)) &&
				!live.metadata.deletionTimestamp && !live.metadata.ownerReferences?.length && !live.metadata.finalizers?.length &&
				live.apiVersion === declared.apiVersion && live.kind === declared.kind && declaredFieldsMatch(declared.metadata, live.metadata) &&
				live.spec?.template?.spec && !live.spec.manualSelector &&
				selector.length === 1 && label && ["batch.kubernetes.io/controller-uid", "controller-uid"].includes(label) &&
				selector[0]?.[1] === uid && !live.spec.selector.matchExpressions?.length &&
				live.spec.template.metadata?.labels?.[label] === uid &&
				forwardHookSpecMatches(declared.spec, live.spec, name, uid) && live.status?.conditions?.some((condition: { type: string; status: string }) =>
					condition.type === "Complete" && condition.status === "True") && !live.status.active,
				"the live Helm Hook Job changed or cannot be identified: " + name);
			const pods = namespacePods.filter(pod => pod.metadata?.labels?.[label] === uid ||
				pod.metadata?.ownerReferences?.some((owner: { uid: string }) => owner.uid === uid));
			forwardCheck(pods.every(pod =>
				pod.metadata?.namespace === namespace && pod.metadata.uid && !pod.metadata.deletionTimestamp &&
				pod.metadata.labels?.[label] === uid && ["Succeeded", "Failed"].includes(pod.status?.phase) &&
				pod.metadata.ownerReferences?.some((owner: { kind: string; name: string; uid: string; controller: boolean }) =>
					owner.kind === "Job" && owner.name === name && owner.uid === uid && owner.controller === true)),
				"the live Helm Hook Job dependents changed or cannot be identified: " + name);
			return { name, job: { uid, resourceVersion, creationTimestamp, sha256: forwardSha(job),
				pods: pods.map(pod => ({ name: pod.metadata.name, uid: pod.metadata.uid, sha256: forwardSha(JSON.stringify(pod)) }))
					.sort((left, right) => left.name.localeCompare(right.name)) } };
		});
}

export function forwardDirectoryMigrationRoles(hooks: Hook[], baseline: string, namespace: string) {
	const hook = hooks.find(({ name }) => name === directoryMigrationHook);
	forwardCheck(hook, "the directory migration hook is missing");
	const env = parseDocument(hook.manifest).toJS()?.spec?.template?.spec?.containers?.find(
		(container: { name: string }) => container.name === "migrate")?.env;
	const variable = (name: string) => env?.find((entry: { name: string }) => entry.name === name);
	const runtime = variable("DIRECTORY_RUNTIME_DATABASE_ROLE")?.value;
	const secretRef = variable("DIRECTORY_MIGRATION_DATABASE_URL")?.valueFrom?.secretKeyRef;
	const identifier = /^[a-z_][a-z0-9_]{0,62}$/u;
	forwardCheck(typeof runtime === "string" && identifier.test(runtime) && secretRef?.name && secretRef.key === "url" &&
		!secretRef.optional, "the directory migration role inputs are unproven");
	const secret = [...releaseResources(baseline).values()].find(item => item.kind === "Secret" &&
		item.metadata.name === secretRef.name && (item.metadata.namespace ?? namespace) === namespace);
	const data = secret?.data?.url;
	forwardCheck(typeof data === "string", "the adopted directory migration Secret is missing");
	let address: URL | undefined;
	let migration: string | undefined;
	try {
		address = new URL(Buffer.from(data, "base64").toString("utf8"));
		migration = decodeURIComponent(address.username);
	} catch { /* Report the source, never URI contents. */ }
	const service = "agent-infra-postgres." + namespace;
	forwardCheck(address?.protocol === "postgresql:" &&
		["agent-infra-postgres", service, service + ".svc", service + ".svc.cluster.local"].includes(address.hostname) &&
		(!address.port || address.port === "5432") && address.pathname === "/agent_infra_directory" && !address.search && !address.hash &&
		typeof migration === "string" && identifier.test(migration) && migration !== runtime,
		"the adopted directory migration role or database is unproven");
	return { migration, runtime };
}

export function readForwardDirectoryAcl(namespace: string, roles: { migration: string; runtime: string }, kubectl: NativeRead) {
	// The selected directory image reissues these three direct grants even with no pending migrations.
	const observed = JSON.parse(kubectl(["-n", namespace, "exec", "-i", "agent-infra-postgres-0", "-c", "postgres",
		"--", "psql", "-U", "agent_infra_admin", "-d", "agent_infra_directory", "-XqAt", "-v", "ON_ERROR_STOP=1",
		"-v", "migration_role=" + roles.migration, "-v", "runtime_role=" + roles.runtime, "-f", "-"], `
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '6s';
WITH roles AS (
	SELECT
		(SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname = :'migration_role') AS migration,
		(SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname = :'runtime_role') AS runtime
), objects AS (
	SELECT nspname AS name, oid, nspowner AS owner, nspacl AS acl
	FROM pg_catalog.pg_namespace WHERE nspname = 'enterprise_directory'
	UNION ALL
	SELECT c.relname, c.oid, c.relowner, c.relacl
	FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = 'enterprise_directory'
		AND ((c.relname = 'snapshots' AND c.relkind = 'r') OR (c.relname = 'scan_generation' AND c.relkind = 'S'))
)
SELECT jsonb_build_object('migration', migration, 'runtime', runtime, 'objects', (
	SELECT jsonb_object_agg(name, jsonb_build_object('oid', oid::text, 'owner', owner::text, 'acl', (
		SELECT jsonb_agg(jsonb_build_array(grantor::text, grantee::text, privilege_type, is_grantable)
			ORDER BY grantor, grantee, privilege_type, is_grantable)
		FROM pg_catalog.aclexplode(acl)
	))) FROM objects
)) FROM roles;
COMMIT;`));
	const privileges = { enterprise_directory: ["USAGE"], snapshots: ["SELECT", "INSERT"], scan_generation: ["USAGE"] };
	forwardCheck(observed?.migration && observed.runtime && Object.entries(privileges).every(([name, required]) => {
		const object = observed.objects?.[name];
		return object?.oid && object.owner === observed.migration && Array.isArray(object.acl) &&
			required.every(privilege => object.acl.some(([grantor, grantee, type]: [string, string, string, boolean]) =>
				grantor === observed.migration && grantee === observed.runtime && type === privilege));
	}), "the directory migration ACL is missing an existing direct grant");
	return forwardSha(JSON.stringify(observed));
}

export function forwardHelmHistoryWrites(revision: number) {
	const name = (revision: number) => `sh.helm.release.v1.agent-infra.v${revision}`;
	const write = (verb: "create" | "update", revision: number) => ({ kind: "Secret", verb, name: name(revision) });
	return {
		writes: [write("create", revision + 1), write("update", revision), write("update", revision + 1)],
		rollbackWrites: [write("create", revision + 2), write("update", revision), write("update", revision + 1), write("update", revision + 2)],
	};
}

export async function requireForwardSignedReadback(items: PublicationPlanItem[], states: ForwardState[], request: Request) {
	const read = [];
	for (const [index, item] of items.entries()) {
		const state = states[index];
		forwardCheck(state?.publicationId === item.publicationId, "signed readback target differs from the durable publication");
		// The service status route rejects a revoked record. Its trusted durable audit is checked separately.
		if (state.status === "revoked") continue;
		const observed = await request("status", item).catch(() => undefined);
		forwardCheck(observed, "existing signed publication status is unavailable");
		forwardCheck(!("waitingForWorker" in observed) && observed.publicationId === state.publicationId &&
			observed.status === state.status && isDeepStrictEqual(observed.counts, state.counts),
			"signed publication status differs from the durable publication");
		read.push({ publicationId: observed.publicationId, status: observed.status, counts: observed.counts });
	}
	return read;
}

export function forwardCompletion(states: ForwardState[]): "complete" | "pending" | "unconfirmed" {
	if (states.some(state => state.counts.unknown > 0 || state.status === "partial" || state.operationStatus === "failed" ||
		(state.status === "completed" && !["processing", "succeeded"].includes(state.operationStatus ?? "")))) return "unconfirmed";
	return states.every(state => state.status === "completed" && state.operationStatus === "succeeded" &&
		state.counts.pending === 0 && state.counts.unknown === 0) ? "complete" : "pending";
}
