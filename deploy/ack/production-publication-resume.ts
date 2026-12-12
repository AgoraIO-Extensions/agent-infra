import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import {
	type HelmValues,
	type PublicationPlanItem,
	publicationPlan,
	renderedPolicy,
	runPublicationPhase,
} from "./template-publication-deploy.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const workflowPath = ".github/workflows/deploy-production.yml";
const sha40 = /^[a-f0-9]{40}$/u;
const digest = (input: string) => createHash("sha256").update(input).digest("hex");
type Reference = { run: number; attempt: number };
type Step = { name: string; exitCode: number };
type Approval = { required: boolean; reasons: string[]; approved?: boolean };
type OriginalReceipt = {
	command: string; kind: string; schemaVersion: number; run: { id: string; attempt: string }; phase: string;
	helmCommit: string; sourceSha: string; version: string; publication: { runId: number; attempt: number };
	approval: Approval; steps: Step[]; preflight: string; passed: boolean; revisionBefore: number; revisionAfter: number;
	images?: { passed: boolean; images: Array<{ name: string; digest: string; status: string }> };
	executor?: { dispatchSha?: string; sha?: string; relation?: string };
	error?: string; log?: string; logNamespace?: string;
};
type NativeJob = {
	id: number; name: string; run_attempt: number; run_id: number; head_sha: string; status: string;
	conclusion: string; started_at: string; completed_at: string; steps: Array<{ name: string; conclusion: string }>;
};
type NativeRun = {
	id: number; run_attempt: number; head_sha: string; workflow_id: number; path: string;
	event: string; display_title: string; head_branch: string; status: string; conclusion: string;
	repository: { id: number; full_name: string }; head_repository: { id: number; full_name: string };
};
type Release = {
	name: string; namespace: string; version: number; manifest: string;
	config: HelmValues & {
		deploymentPreflightResults?: string;
		deploymentRelease?: {
			environmentCommit?: string; secretBaselineSha256?: string;
			source?: { sha?: string; releaseRun?: number; attempt?: number };
		};
	};
	info: { status: string; last_deployed: string };
	hooks: Array<{ name: string; events?: string[]; last_run?: { phase: string; started_at: string; completed_at: string } }>;
};
type Reader = ReturnType<typeof previewArtifactReader>;

function requireEvidence(condition: unknown, detail: string): asserts condition {
	if (!condition) throw new Error(detail);
}

const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function originalPublicationRun(reference: Reference, reader: Reader) {
	const { run, attempt } = reference;
	const runPath = `actions/runs/${run}/attempts/${attempt}`;
	const source: NativeRun = reader.json(runPath);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	requireEvidence(source.id === run && source.run_attempt === attempt &&
		source.workflow_id === workflow.id && workflow.path === workflowPath &&
		source.path === workflowPath && source.event === "workflow_dispatch" &&
		source.display_title === "workflow_dispatch | deploy-production | deploy" &&
		source.repository?.full_name === repository && positive(source.repository.id) &&
		source.head_repository?.full_name === repository && source.head_repository.id === source.repository.id &&
		source.head_branch === "main" && sha40.test(source.head_sha) &&
		source.status === "completed" && source.conclusion === "failure", "original attempt is not a failed protected production deploy");
	const ancestry = reader.json(`compare/${source.head_sha}...main`);
	requireEvidence(["ahead", "identical"].includes(ancestry.status), "original executor source is outside main");

	const artifacts: Array<{ id: number; digest: string }> = [];
	const read = (stem: string, file: string) => {
		const artifact = reader.readVerified(run, `${stem}-${attempt}`, file);
		requireEvidence(artifact && artifact.run?.id === run && artifact.run.head_sha === source.head_sha &&
			artifact.run.head_branch === "main" && artifact.run.repository_id === source.repository.id &&
			artifact.run.head_repository_id === source.repository.id, "original artifact does not belong to the deployment attempt");
		artifacts.push({ id: artifact.id, digest: artifact.digest });
		return JSON.parse(artifact.text);
	};
	const plan: OriginalReceipt = read("deploy-plan-receipt", "deploy-receipt.json");
	const apply: OriginalReceipt = read("deploy-apply-receipt", "deploy-receipt.json");
	const candidate = read("release-candidate-production", "release-candidate.json");
	const matchesAttempt = (receipt: OriginalReceipt, phase: string) =>
		receipt?.kind === "agent-infra-production-deploy" && receipt.schemaVersion === 1 &&
		receipt.command === "deploy" && receipt.phase === phase &&
		receipt.run?.id === String(run) && receipt.run.attempt === String(attempt);
	requireEvidence(matchesAttempt(plan, "plan") && matchesAttempt(apply, "apply") &&
		plan.passed === true && apply.passed === false &&
		apply.error === "DEPLOY_STEP_FAILED: deploy failed; see the command output Secret" &&
		plan.steps.some(step => step.name === "gate" && step.exitCode === 0) &&
		apply.steps.at(-1)?.name === "deploy" && positive(apply.steps.at(-1)?.exitCode) &&
		sha40.test(plan.helmCommit) && sha40.test(plan.sourceSha) &&
		/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(plan.version) &&
		positive(plan.publication?.runId) && positive(plan.publication?.attempt) &&
		positive(plan.revisionBefore) && apply.revisionAfter === plan.revisionBefore + 1 &&
		(["helmCommit", "sourceSha", "version", "publication", "revisionBefore"] as const)
			.every(key => isDeepStrictEqual(plan[key], apply[key])) &&
		["reuse", "import", "measured"].includes(apply.preflight) &&
		candidate.target === "production" && candidate.status === "queued" && candidate.sourceSha === plan.sourceSha &&
		candidate.writerRun === run && candidate.writerAttempt === attempt, "original plan, candidate and apply do not describe the same completed Helm upgrade");
	// The planner ran from the executor that the original receipts name; older receipts ran the dispatch commit,
	// and receipts after ADR-0069 name the dispatch commit as the executor.
	const ran = plan.executor;
	requireEvidence(isDeepStrictEqual(ran, apply.executor) && (ran === undefined || (ran?.dispatchSha === source.head_sha &&
		typeof ran.sha === "string" && sha40.test(ran.sha) &&
		(ran.relation === "app-source" ? ran.sha === plan.sourceSha : (ran.relation === "dispatch-transition" || ran.relation === "dispatch") &&
			ran.sha === source.head_sha))),
	"original executor does not match its deployment attempt");

	const listing = reader.json(`${runPath}/jobs?per_page=100`);
	const jobs: NativeJob[] = listing.jobs;
	requireEvidence(Array.isArray(jobs) && jobs.length === listing.total_count, "original jobs are incomplete");
	const job = (name: string, conclusion: string, steps: string[]) => {
		const matches = jobs.filter(item => item.name === name);
		const [selected] = matches;
		requireEvidence(matches.length === 1 && positive(selected.id) &&
			selected.run_id === run && selected.run_attempt === attempt && selected.head_sha === source.head_sha &&
			selected.status === "completed" && selected.conclusion === conclusion &&
			steps.every(step => selected.steps.some(entry => entry.name === step && entry.conclusion === "success")), "original job evidence is incomplete");
		return selected;
	};
	job("Plan", "success", ["Plan", "Upload plan receipt"]);
	job("candidate / candidate", "success", ["Admit release from its verified manifests", "Upload Release Candidate"]);
	requireEvidence(typeof plan.approval?.required === "boolean" && Array.isArray(plan.approval.reasons) &&
		plan.approval.reasons.every(reason => /^[a-z0-9-]+$/u.test(reason)) &&
		plan.approval.required === (plan.approval.reasons.length > 0) &&
		apply.approval?.approved === plan.approval.required &&
		apply.approval.required === Boolean(apply.approval.reasons?.length) &&
		apply.approval.reasons.every(reason => plan.approval.reasons.includes(reason)), "original deployment approval is missing or different");
	if (plan.approval.required) job("Approve", "success", ["Record approval"]);
	const writer = job("Apply", "failure", ["Download trusted executor code", "Upload apply receipt"]);
	const matches = [...reader.jobLog(writer.id).matchAll(/^\S+\s+PLANNED_DEPLOY_IDENTITY: (direct-oidc|service-account)\r?$/gmu)];
	requireEvidence(matches.length === 1, "original apply identity is unreadable");
	const planner = reader.json(`contents/deploy/ack/template-publication-deploy.ts?ref=${ran?.sha ?? source.head_sha}`);
	requireEvidence(planner.type === "file" && sha40.test(planner.sha), "original publication planner source is unreadable");
	return { plan, apply, writer, identity: matches[0][1], planner: planner.sha as string, executor: source.head_sha, artifacts };
}

export function requireOriginalImages(receipts: OriginalReceipt[], images: Array<{ repository: string; digest: string }>) {
	for (const receipt of receipts) {
		requireEvidence(receipt.images?.passed === true && Array.isArray(receipt.images.images) &&
			images.every(image => receipt.images!.images.some(item =>
				item.name === image.repository.split("/").at(-1) && item.digest === image.digest && item.status === "present")),
		"installed image receipts do not match the original registry checks");
	}
}

export function restorePublicationPlan(
	original: ReturnType<typeof originalPublicationRun>,
	before: Release,
	after: Release,
) {
	const { plan, apply, writer } = original;
	const release = after.config?.deploymentRelease;
	const inApply = (value: string) => {
		const time = Date.parse(value);
		return time >= Date.parse(writer.started_at) && time <= Date.parse(writer.completed_at);
	};
	requireEvidence([before, after].every(item => item.name === "agent-infra" && item.namespace === "agent-infra" &&
		typeof item.manifest === "string" && item.manifest.length > 0) &&
		before.version === plan.revisionBefore && before.info.status === "superseded" &&
		after.version === apply.revisionAfter && after.info.status === "deployed" && inApply(after.info.last_deployed) &&
		release?.environmentCommit === plan.helmCommit && release.version === plan.version &&
		release.source?.sha === plan.sourceSha && release.source.releaseRun === plan.publication.runId &&
		release.source.attempt === plan.publication.attempt &&
		/^[a-f0-9]{64}$/u.test(release.secretBaselineSha256 ?? "") &&
		typeof after.config.deploymentPreflightResults === "string" && after.config.deploymentPreflightResults.length > 0,
	"deployed release, original source or archived measurement differs from the original approved deployment");

	const tests = after.hooks.filter(hook => hook.events?.includes("test"));
	requireEvidence(tests.length > 0 && tests.some(hook => hook.name === "agent-infra-smoke") &&
		tests.every(hook => hook.last_run?.phase === "Succeeded" && inApply(hook.last_run.started_at) &&
			inApply(hook.last_run.completed_at) && Date.parse(hook.last_run.started_at) >= Date.parse(after.info.last_deployed) &&
			Date.parse(hook.last_run.completed_at) >= Date.parse(hook.last_run.started_at)), "original Helm smoke completion is unverified");

	const items = publicationPlan(before.config, after.config, false, renderedPolicy(after.manifest));
	requireEvidence(items.some(item => item.change || item.replacing), "original Helm transition has no new publication to recover");
	const actual = publicationPlan(after.config, after.config);
	requireEvidence(items.filter(item => !item.retiring).every(item => actual.some(live =>
		(["templateId", "publicationId", "imageDigest", "catalogRevision", "deploymentRef", "origin", "successorOf"] as const)
			.every(key => live[key] === item[key]))), "rendered and deployed publication bindings differ");
	return {
		items,
		helm: { from: before.version, to: after.version, smoke: "succeeded" as const },
		measurement: { outcome: apply.preflight, sha256: digest(after.config.deploymentPreflightResults) },
		// Helm get manifest appends one newline to the stored release manifest.
		manifestSha256: digest(after.manifest + "\n"),
	};
}

type Request = Parameters<typeof runPublicationPhase>[2];
type PublicationStatus = Awaited<ReturnType<typeof runPublicationPhase>>[number];
type StatusCheck = (item: PublicationPlanItem, result: PublicationStatus) => void;
export type PublicationObservation = {
	publicationId: string;
	status: PublicationStatus["status"];
	counts: PublicationStatus["counts"];
	action: "observed" | "not-attempted" | "activation-confirmed" | "activation-unconfirmed";
};

export async function inspectPublicationResume(
	items: PublicationPlanItem[],
	request: Request,
	observe: (status: PublicationObservation) => void,
	verifyStatus?: StatusCheck,
) {
	const initial: PublicationStatus[] = [];
	for (const item of items) {
		const [result] = await runPublicationPhase("status", [item], request);
		const { status } = result!;
		observe({ ...result!, action: status === "prepared" ? "not-attempted" : "observed" });
		verifyStatus?.(item, result!);
		requireEvidence(status === "completed" || (!item.retiring && (status === "active" || status === "partial" ||
			(status === "prepared" && (item.change || item.replacing)))), "publication is ineligible for original-operation recovery");
		initial.push(result!);
	}
	return initial;
}

export async function resumePublicationPhase(
	items: PublicationPlanItem[],
	request: Request,
	observe: (status: PublicationObservation) => void,
	verifyStatus?: StatusCheck,
) {
	const initial = await inspectPublicationResume(items, request, observe, verifyStatus);
	for (const [index, item] of items.entries()) {
		const status = initial[index]!;
		if (status.status !== "prepared") continue;
		try {
			const [result] = await runPublicationPhase("activate", [item], request);
			observe({ ...result!, action: "activation-confirmed" });
		} catch (error) {
			observe({ ...status, action: "activation-unconfirmed" });
			throw error;
		}
	}
}
