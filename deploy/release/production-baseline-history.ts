import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isProductionAdoption } from "../ack/production-adoption.ts";
import { completeListing } from "./pr-gate-receipt.mjs";
import type { previewArtifactReader } from "./preview-artifact.ts";
import { additionalHistoricalAcceptance, originalApplyScopes, originalHistory, originalListUpdatedAt, type Artifact, type Expected } from "./production-baseline-published-artifacts.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const repositoryId = 1316991471;
const workflow = ".github/workflows/deploy-production.yml";
const workflowId = 430114487;
const sha = /^[0-9a-f]{40}$/u;
const runId = /^[1-9][0-9]{0,14}$/u;
const acceptanceTemplates = ["claude", "codex", "opencode", "pi"] as const;

type Api = (path: string, flags?: string[]) => any;
type Reader = Pick<ReturnType<typeof previewArtifactReader>, "readVerified">;
type Phase = "plan" | "apply";
export const historicalProductionBaseline = {
	run: originalHistory[0][0],
	failure: originalHistory.at(-1)![0],
	revision: 176,
	sourceSha: "9bd93116ca254e8368b7b343166cfc07552f4eb5",
	version: "v0.1.27",
	publication: { runId: 49096863855, attempt: 1 },
};

function inspectRun(run: any, id: number, command: string) {
	assert(run?.id === id && run.run_attempt === 1 && run.event === "workflow_dispatch" &&
		run.workflow_id === workflowId && run.path === workflow && run.head_branch === "main" &&
		run.repository?.id === repositoryId && run.repository.full_name === repository &&
		run.head_repository?.id === repositoryId && run.head_repository.full_name === repository &&
		run.display_title === `workflow_dispatch | deploy-production | ${command}` && sha.test(run.head_sha),
		"production run provenance unavailable");
	return run;
}

function inspectJobs(run: any, api: Api) {
	const jobs = completeListing(api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]),
		"jobs", "production jobs listing incomplete");
	assert(jobs.every(job => job.run_id === run.id && job.run_attempt === run.run_attempt &&
		job.head_sha === run.head_sha), "foreign production job or executor");
	return jobs;
}

function inspectStep(job: any, run: any, name: string) {
	const steps = job.steps?.filter((step: any) => step.name === name);
	assert(steps?.length === 1 && steps[0].status === "completed" && steps[0].conclusion === job.conclusion &&
		Date.parse(run.run_started_at) <= jobStarted(job) &&
		jobStarted(job) <= Date.parse(steps[0].started_at) &&
		Date.parse(steps[0].started_at) <= Date.parse(steps[0].completed_at) &&
		Date.parse(steps[0].completed_at) <= jobCompleted(job) &&
		jobCompleted(job) <= Date.parse(run.updated_at), "production execution step unbound");
	return steps[0];
}

function readReceipt(run: any, command: string, phase: Phase, passed: boolean, reader: Reader, expected?: Artifact) {
	const native = reader.readVerified(run.id, `deploy-${phase}-receipt-${run.run_attempt}`, "deploy-receipt.json");
	assert(native && native.run?.id === run.id && native.run.repository_id === repositoryId &&
		native.run.head_repository_id === repositoryId && native.run.head_branch === "main" &&
		native.run.head_sha === run.head_sha &&
		(!expected || expected[0] === native.id && expected[1] === native.digest), "production original artifact unbound");
	const receipt = JSON.parse(native.text);
	assert(receipt.kind === "agent-infra-production-deploy" && receipt.schemaVersion === 1 &&
		receipt.phase === phase && receipt.command === command && receipt.passed === passed &&
		receipt.run?.id === String(run.id) && receipt.run.attempt === String(run.run_attempt) &&
		receipt.executor?.sha === run.head_sha && receipt.executor.dispatchSha === run.head_sha &&
		receipt.executor.relation === "dispatch", "production original receipt unbound");
	return { receipt, artifact: { id: native.id, digest: native.digest } };
}

function originalAttempt(expected: Expected, listed: any, api: Api, reader: Reader) {
	const [id, command, outcome, start, attemptEnd, planId, applyId, planArchive, applyArchive] = expected;
	const run = inspectRun(api(`actions/runs/${id}/attempts/1`), id, command);
	const listEnd = originalListUpdatedAt.get(id) ?? attemptEnd;
	for (const [record, terminalUpdate] of [[listed, listEnd], [run, attemptEnd]] as const) {
		assert(record?.run_attempt === 1 && record.status === "completed" && record.conclusion === outcome &&
			record.run_started_at === start && record.updated_at === terminalUpdate &&
			record.display_title === run.display_title && record.head_sha === run.head_sha, "historical attempt drift");
	}
	const jobs = inspectJobs(run, api);
	const expectedPlan = applyId || outcome === "success" ? "success" : "failure";
	const expectedJobs = [
		["Plan", expectedPlan, planId],
		[applyId ? "candidate / candidate" : "candidate", applyId ? "success" : "skipped"],
		["Approve", "skipped"],
		["Apply", applyId ? outcome : "skipped", applyId],
	] as const;
	assert(jobs.length === expectedJobs.length && expectedJobs.every(([name, conclusion, jobId]) =>
		jobs.filter(job => job.name === name && job.conclusion === conclusion && job.status === "completed" &&
			(!jobId || job.id === jobId)).length === 1), "historical jobs do not establish one complete attempt");
	const planJob = jobs.find(job => job.id === planId)!;
	const planStep = inspectStep(planJob, run, "Plan");
	const plan = readReceipt(run, command, "plan", expectedPlan === "success", reader, planArchive);
	if (command === "accept") {
		const { receipt } = plan;
		const { accept } = receipt;
		assert(receipt.revisionBefore === historicalProductionBaseline.revision && receipt.revisionAfter === undefined &&
			receipt.version === historicalProductionBaseline.version && receipt.sourceSha === historicalProductionBaseline.sourceSha &&
			isDeepStrictEqual(receipt.publication, historicalProductionBaseline.publication) &&
			Array.isArray(receipt.steps) && receipt.steps.length === 1 && receipt.steps[0]?.name === "accept" && receipt.steps[0].exitCode === 1 &&
			receipt.log === `deploy-log-${id}-1-plan` && receipt.logNamespace === "agent-infra-deploy-logs" &&
			accept?.passed === false && Number.isSafeInteger(accept.subjectCount) && accept.subjectCount >= 0 &&
			accept.templates && Object.keys(accept.templates).length === acceptanceTemplates.length &&
			acceptanceTemplates.every(template => typeof accept.templates[template] === "boolean") &&
			accept.passedTemplateCount === acceptanceTemplates.filter(template => accept.templates[template]).length &&
			(accept.subjectCount > 0 || accept.passedTemplateCount === 0),
			"historical acceptance did not execute the original production command");
	}
	if (id === additionalHistoricalAcceptance.attempt[0]) {
		const known = additionalHistoricalAcceptance;
		assert(run.head_sha === known.executor && listed.head_sha === known.executor &&
			planJob.started_at === known.planJob[0] && planJob.completed_at === known.planJob[1] &&
			planStep.started_at === known.planStep[0] && planStep.completed_at === known.planStep[1] &&
			Object.entries(known.skipped).every(([name, id]) => jobs.some(job => job.name === name && job.id === id &&
				job.started_at === attemptEnd && job.completed_at === known.planJob[1] &&
				Array.isArray(job.steps) && job.steps.every((step: any) => step.conclusion === "skipped"))),
			"additional historical acceptance Plan provenance unavailable");
		const artifacts = completeListing(api(`actions/runs/${id}/artifacts?per_page=100`, ["--paginate", "--slurp"]),
			"artifacts", "historical acceptance artifact listing incomplete");
		assert(artifacts.length === 1 && artifacts[0].id === plan.artifact.id && artifacts[0].digest === plan.artifact.digest &&
			artifacts[0].name === "deploy-plan-receipt-1" && artifacts[0].expired === false,
			"additional historical acceptance artifact changed");
	}
	if (!applyId || !applyArchive) return { run, planStep, plan };
	const applyJob = jobs.find(job => job.id === applyId)!;
	const applyStep = inspectStep(applyJob, run, "Apply");
	const knownJobEnd = originalListUpdatedAt.get(id);
	assert(!knownJobEnd || applyJob.completed_at === knownJobEnd, "original historical Apply job end changed");
	const stepWindow = historicalApplySteps.get(id);
	assert(stepWindow && applyStep.started_at === stepWindow[0] && applyStep.completed_at === stepWindow[1],
		"historical Apply step window changed");
	const candidate = jobs.find(job => job.name === "candidate / candidate");
	assert(Date.parse(planStep.completed_at) < Date.parse(applyStep.started_at) &&
		completedBefore(planJob, candidate) && completedBefore(candidate, applyJob),
		"historical Plan, Candidate and Apply overlap");
	const apply = readReceipt(run, command, "apply", outcome === "success", reader, applyArchive);
	const { revision, version, sourceSha, publication } = historicalProductionBaseline;
	const revisionBefore = outcome === "success" ? revision - 1 : revision;
	assert(apply.receipt.revisionBefore === revisionBefore && plan.receipt.revisionBefore === revisionBefore &&
		apply.receipt.revisionAfter === revision && sha.test(plan.receipt.helmCommit) &&
		plan.receipt.helmCommit === apply.receipt.helmCommit &&
		[plan.receipt, apply.receipt].every(receipt => receipt.version === version && receipt.sourceSha === sourceSha &&
			isDeepStrictEqual(receipt.publication, publication)), "historical Apply changed release identity");
	if (outcome === "failure") {
		const { preflight, secretBaseline, templatePublication, steps } = apply.receipt;
		const failure = Array.isArray(steps) && steps.at(-1);
		assert(preflight === "reuse" && secretBaseline?.readbackVerified === true && !secretBaseline.writeOutcome &&
			Array.isArray(secretBaseline.updated) && secretBaseline.updated.length === 0 &&
			Array.isArray(secretBaseline.removed) && secretBaseline.removed.length === 0 &&
			Array.isArray(templatePublication?.changed) && templatePublication.changed.length === 0 &&
			(failure?.name === "gate" || failure?.name === "deploy") && failure.exitCode === 2 &&
			!steps.some((step: any) => step.name === "verify" || step.name === "rollback"),
			"original Apply does not match the pre-deploy gate failure");
		verifyApplyScopes(run, api, reader);
	}
	return { run, planStep, plan, applyStep, apply };
}

function verifyApplyScopes(run: any, api: Api, reader: Reader) {
	const expected = originalApplyScopes.get(run.id);
	const artifacts = completeListing(api(`actions/runs/${run.id}/artifacts?per_page=100`, ["--paginate", "--slurp"]),
		"artifacts", "production scope listing incomplete");
	const scopes = artifacts.filter(artifact => /^ordinary-readback-scope-1-apply-/u.test(artifact.name));
	assert(expected && scopes.length === expected.length, "historical Apply scope set changed");
	for (const [name, id, digest] of expected) {
		assert(scopes.some(scope => scope.name === name && scope.id === id && scope.digest === digest && scope.expired === false),
			"historical Apply scope missing");
		const native = reader.readVerified(run.id, name, "scope.txt");
		assert(native && native.id === id && native.digest === digest && native.text === `${name}\n` &&
			native.run?.id === run.id && native.run.repository_id === repositoryId &&
			native.run.head_repository_id === repositoryId && native.run.head_branch === "main" &&
			native.run.head_sha === run.head_sha, "historical Apply scope archive unbound");
	}
}

const readOnlyCommands = new Set(["status", "diff", "receiver-permission-check", "verify"]);
export const historicalApplySteps = new Map<number, readonly [string, string]>([
	[49325066018, ["2026-12-14T16:35:39Z", "2026-12-14T17:25:46Z"]],
	[49489674128, ["2026-12-15T07:46:37Z", "2026-12-15T07:55:49Z"]],
	[49535013176, ["2026-12-15T12:11:06Z", "2026-12-15T12:20:21Z"]],
	[49666752955, ["2026-12-15T22:53:35Z", "2026-12-15T23:00:48Z"]],
] as const);

export const historicalBaselineWindow = {
	startedAt: historicalApplySteps.get(49325066018)![0],
	endedAt: additionalHistoricalAcceptance.attempt[4],
};
const jobStarted = (job: any) => Date.parse(job.started_at);
const jobCompleted = (job: any) => Date.parse(job.completed_at);
const completedBefore = (left: any, right: any) => jobStarted(left) <= jobCompleted(left) &&
	jobCompleted(left) <= jobStarted(right);

export function historicalActionsLists(api: Api) {
	const read = (workflowFile: string) => completeListing(
		api(`actions/workflows/${workflowFile}/runs?per_page=100`, ["--paginate", "--slurp"]),
		"workflow_runs", "production workflow history incomplete").filter(run => run.head_branch === "main");
	return { runs: read("deploy-production.yml"), maintenance: read("maintain-agent-volumes.yml") };
}

export function readBaselineHistory(
	runs: any[], maintenance: any[], api: Api, reader: Reader, designatedRun?: string,
) {
	assert(designatedRun === undefined || runId.test(designatedRun), "invalid designated production run");
	const timeline: Expected[] = [...originalHistory, additionalHistoricalAcceptance.attempt];
	const fixed = new Set(timeline.map(([id]) => id));
	const cutoff = Date.parse(originalHistory[0][3]);
	const afterAnchor = (run: any) => !(Date.parse(run.updated_at) < cutoff);
	assert(maintenance.every(run => !afterAnchor(run) || !run.display_title?.endsWith(" | agent-volume-apply")),
		"production maintenance overlaps the historical scope");
	const relevant = runs.filter(afterAnchor);
	for (const run of relevant) {
		if (fixed.has(run.id)) continue;
		const command = run.display_title?.split(" | ").at(-1);
		if (String(run.id) === designatedRun && command === "deploy" && run.status === "in_progress" && run.run_attempt === 1) {
			const actual = inspectRun(api(`actions/runs/${run.id}/attempts/1`), run.id, "deploy");
			assert(actual.status === run.status && actual.head_sha === run.head_sha &&
				actual.run_started_at === run.run_started_at, "the designated attempt changed");
			continue;
		}
		assert(readOnlyCommands.has(command), "additional production attempt can affect the historical baseline");
		const actual = inspectRun(api(`actions/runs/${run.id}/attempts/1`), run.id, command);
		assert(run.run_attempt === 1 && actual.status === "completed" && run.status === actual.status &&
			actual.conclusion === run.conclusion && actual.head_sha === run.head_sha && actual.run_started_at === run.run_started_at &&
			actual.updated_at === run.updated_at, "additional production read attempt changed");
		const jobs = inspectJobs(actual, api);
		const read = jobs.find(job => job.name === "Plan");
		assert(jobs.length === 4 && read?.status === "completed" &&
			["candidate", "Approve", "Apply"].every(name => jobs.filter(job =>
				job.name === name && job.status === "completed" && job.conclusion === "skipped").length === 1),
			"additional production run could have written");
		inspectStep(read, actual, "Plan");
	}
	const attempts = timeline.map(entry => {
		const listed = relevant.filter(run => run.id === entry[0]);
		assert(listed.length === 1, "historical production attempt missing");
		return originalAttempt(entry, listed[0], api, reader);
	});
	const last = attempts[originalHistory.length - 1]!;
	const originalAnchor = attempts[0]!;
	const anchorReceipt = originalAnchor.apply!.receipt;
	const anchorMeasurement = designatedRun && anchorReceipt.preflight === "measured" ? {
		keys: anchorReceipt.preflightMeasurementKeys as string[],
		tool: anchorReceipt.preflightTool,
		plan: originalAnchor.plan.artifact.digest.replace(/^sha256:/u, ""),
		approval: originalAnchor.plan.receipt.approval?.required === false ? null : undefined,
	} : undefined;
	const anchorCommands = designatedRun ? anchorReceipt.steps?.map((step: { name: string }) => step.name) : undefined;
	if (designatedRun)
		assert(Array.isArray(anchorCommands) && anchorCommands.length >= 5 &&
			(anchorMeasurement ? Array.isArray(anchorMeasurement.keys) && anchorMeasurement.keys.length > 0 &&
				new Set(anchorMeasurement.keys).size === anchorMeasurement.keys.length &&
				anchorMeasurement.keys.every(key => /^[a-f0-9]{64}$/u.test(key)) &&
				originalAnchor.plan.receipt.preflight === "required" &&
				anchorMeasurement.approval === null && Array.isArray(originalAnchor.plan.receipt.approval?.reasons) &&
				sha.test(anchorMeasurement.tool?.sourceSha) && sha.test(anchorMeasurement.tool?.treeSha) &&
				anchorMeasurement.tool.protocolVersion === 1 &&
				isDeepStrictEqual(anchorMeasurement.keys, originalAnchor.plan.receipt.preflightMeasurementKeys) &&
				isDeepStrictEqual(anchorReceipt.preflightTool, originalAnchor.plan.receipt.preflightTool) &&
				anchorCommands.some(name => name === "template preflight" || name === "retained capacity preflight") :
				["reuse", "import"].includes(anchorReceipt.preflight) &&
				!anchorCommands.some(name => name === "template preflight" || name === "retained capacity preflight")) &&
			anchorReceipt.steps.every((step: { name: string; exitCode: number }, index: number) => step.exitCode === 0 ||
				anchorMeasurement && ["template preflight", "retained capacity preflight"].includes(step.name) &&
				anchorReceipt.steps[index + 2]?.name === step.name) &&
			anchorReceipt.log ===
			`deploy-log-${historicalProductionBaseline.run}-1-apply` && anchorReceipt.logNamespace === "agent-infra-deploy-logs",
			"original successful Apply receipt does not identify the protected commands");
	return {
		state: "requires-physical-evidence" as const,
		anchor: `${historicalProductionBaseline.run}/1`,
		latestPlanFailure: `${historicalProductionBaseline.failure}/1`,
		acceptanceHistory: attempts.filter(({ plan }) => plan.receipt.command === "accept").map(({ run, planStep, plan }) => ({
			run: run.id as number, executor: run.head_sha as string, plan: plan.artifact,
			startedAt: planStep.started_at as string, completedAt: planStep.completed_at as string,
			subjectCount: plan.receipt.accept.subjectCount as number,
			passedTemplates: acceptanceTemplates.filter(template => plan.receipt.accept.templates[template]),
			...(plan.receipt.log && { log: plan.receipt.log as string, logNamespace: plan.receipt.logNamespace as string }),
		})),
		...(designatedRun && { anchorCommands, anchorMeasurement, latestPlan: {
			artifact: last.plan.artifact, startedAt: last.planStep.started_at, completedAt: last.planStep.completed_at,
		}, readbackWindows: [...originalApplyScopes].map(([run, scopes]) => {
			const [from, to] = historicalApplySteps.get(run)!;
			const attempt = attempts.find(entry => entry.run.id === run)!;
			const dispatchSha = attempt.run.head_sha as string;
			const { sourceSha, version, steps, log, logNamespace } = attempt.apply!.receipt;
			const terminal = steps.at(-1);
			assert(steps.length === 3 && steps[0]?.name === "diff" && steps[0].exitCode === 0 &&
				steps[1]?.name === "gate" && steps[1].exitCode === 0 &&
				log === `deploy-log-${run}-1-apply` && logNamespace === "agent-infra-deploy-logs",
				"original Apply commands and protected log reference are unbound");
			return { run, dispatchSha, candidate: { sourceSha, version }, from, to,
				planWindow: [attempt.planStep.started_at, attempt.planStep.completed_at] as readonly [string, string],
				results: terminal.name === "gate" ? "failed-gate" as const : "failed-deploy" as const,
				scopes: scopes.map(([name, id]) => ({ name, id })) };
		}) }),
		failedApplies: attempts.filter(({ run, apply }) => apply && run.conclusion === "failure").map(({ run }) => `${run.id}/1`),
	};
}

export function readHistoricalBaselineVerify(
	verifyRuns: any[], reference: string, api: Api, reader: Reader, after = historicalBaselineWindow.endedAt, before?: string,
) {
	const lowerBound = Date.parse(after);
	const relevant = verifyRuns.filter(run => !(Date.parse(run.updated_at) < lowerBound) &&
		(!before || !(Date.parse(run.run_started_at) > Date.parse(before))));
	assert(relevant.every(run => run.status === "completed" && run.run_attempt === 1 &&
		Date.parse(run.run_started_at) <= Date.parse(run.updated_at)), "production Verify attempts unresolved");
	relevant.sort((left, right) => Date.parse(right.run_started_at) - Date.parse(left.run_started_at));
	const [latest, ...earlier] = relevant;
	assert(latest && String(latest.id) === reference && Date.parse(latest.run_started_at) > lowerBound &&
		(!before || Date.parse(latest.updated_at) < Date.parse(before)) &&
		earlier.every(run => Date.parse(run.updated_at) < Date.parse(latest.run_started_at)),
		"production Verify ordering unavailable");
	const run = inspectRun(api(`actions/runs/${reference}/attempts/1`), latest.id, "verify");
	assert(run.status === "completed" && run.conclusion === "success" && latest.conclusion === "success" &&
		run.run_started_at === latest.run_started_at && run.updated_at === latest.updated_at, "production Verify was replaced");
	const jobs = inspectJobs(run, api);
	const plan = jobs.find(job => job.name === "Plan");
	assert(jobs.length === 4 && Number.isSafeInteger(plan?.id) && plan.id > 0 &&
		plan.status === "completed" && plan.conclusion === "success" &&
		["candidate", "Approve", "Apply"].every(name => jobs.filter(job =>
			job.name === name && job.status === "completed" && job.conclusion === "skipped").length === 1),
		"production Verify Jobs unbound");
	inspectStep(plan, run, "Plan");
	const { receipt, artifact } = readReceipt(run, "verify", "plan", true, reader);
	const adoption = receipt.productionAdoption;
	const stage = receipt.sdkSessionWrite;
	const { revision, version, publication, sourceSha } = historicalProductionBaseline;
	assert(isProductionAdoption(adoption) && adoption.revision === revision &&
		adoption.version === version && adoption.sourceSha === sourceSha && isDeepStrictEqual(adoption.publication, publication) &&
		receipt.version === version && receipt.sourceSha === sourceSha && isDeepStrictEqual(receipt.publication, publication) &&
		stage?.revision === revision && stage.phase === adoption.phase &&
		stage.sdkDigest === adoption.sdkDigest && stage.workerDigest === adoption.workerDigest,
		"production Verify adoption differs from the historical baseline");
	assert(!receipt.baselineSnapshot || isDeepStrictEqual(receipt.baselineSnapshot.adoption, adoption),
		"production Verify has conflicting baseline identity");
	assert((receipt.revisionBefore === undefined || receipt.revisionBefore === revision) &&
		(receipt.revisionAfter === undefined || receipt.revisionAfter === revision) &&
		(!receipt.baselineSnapshot || receipt.revisionBefore === revision && receipt.revisionAfter === revision),
		"production Verify has conflicting before or after revision");
	return { run: run.id, attempt: run.run_attempt, job: plan.id, artifact, adoption,
		startedAt: run.run_started_at as string, endedAt: run.updated_at as string,
		...(receipt.baselineSnapshot && { snapshot: receipt.baselineSnapshot }) };
}

export function readHistoricalPostPlanVerify(verifyRuns: any[], api: Api, reader: Reader,
	planCompletedAt: string, applyStartedAt: string) {
	const candidates = verifyRuns.filter(entry => Date.parse(entry.run_started_at) > Date.parse(planCompletedAt) &&
		Date.parse(entry.run_started_at) <= Date.parse(applyStartedAt));
	assert(candidates.length === 1, "one independent post-Plan production Verify is required");
	return readHistoricalBaselineVerify(verifyRuns, String(candidates[0].id), api, reader, planCompletedAt, applyStartedAt);
}

export function readHistoricalBaselinePlan(run: any, reader: Reader, artifact: { id: number; digest: string }) {
	return readReceipt(run, "deploy", "plan", true, reader, [artifact.id, artifact.digest]).receipt;
}

export function historicalBaselineApplyJobs(api: Api, runId: string, status = "in_progress") {
	assert(/^[1-9][0-9]{0,14}$/u.test(runId), "invalid production Apply run");
	const run = inspectRun(api(`actions/runs/${runId}/attempts/1`), Number(runId), "deploy");
	assert(run.status === status, "baseline confirmation status changed");
	const jobs = inspectJobs(run, api);
	const [plan, candidate, approve, apply] = ["Plan", "candidate / candidate", "Approve", "Apply"].map(name => {
		const matches = jobs.filter(job => job.name === name);
		assert(matches.length === 1, "baseline Plan or approval job unavailable");
		return matches[0];
	});
	assert(jobs.length === 4 && new Set(jobs.map(job => job.id)).size === jobs.length &&
		jobs.every(job => Number.isSafeInteger(job.id) && job.id > 0) &&
		[plan, candidate, approve].every(job => job.status === "completed" && job.conclusion === "success") &&
		apply.status === status && completedBefore(plan, candidate) && completedBefore(candidate, approve) &&
		completedBefore(approve, apply), "baseline Apply approval unbound");
	const approvalStep = inspectStep(approve, run, "Record approval");
	const planStep = inspectStep(plan, run, "Plan");
	const upload = inspectStep(plan, run, "Upload plan receipt");
	const candidateStep = inspectStep(candidate, run, "Admit release from its verified manifests");
	const candidateUpload = inspectStep(candidate, run, "Upload Release Candidate");
	assert(Date.parse(candidateStep.completed_at) <= Date.parse(candidateUpload.started_at), "candidate admission overlaps its artifact");
	const applySteps = apply.steps?.filter((step: any) => step.name === "Apply");
	assert(Date.parse(planStep.completed_at) <= Date.parse(upload.started_at) &&
		Date.parse(upload.completed_at) <= jobCompleted(plan) &&
		applySteps?.length === 1 && applySteps[0].status === status &&
		jobStarted(apply) <= Date.parse(applySteps[0].started_at), "baseline Plan artifact or actual Apply step is unbound");
	const reviews = api(`actions/runs/${runId}/approvals`);
	assert(Array.isArray(reviews), "native production approval history unavailable");
	const relevant = reviews.filter(review => Array.isArray(review.environments) &&
		review.environments.some((environment: any) => environment.name === "production-approval"));
	assert(relevant.length === 1 && relevant[0].state === "approved" && Number.isSafeInteger(relevant[0].user?.id),
		"the designated Plan has no unique native production approval");
	const review = relevant[0];
	const environment = review.environments.filter((item: any) => item.name === "production-approval");
	assert(environment.length === 1 && Number.isSafeInteger(environment[0].id) && typeof review.comment === "string",
		"the native deployment approval identity is incomplete");
	const approval = createHash("sha256").update(JSON.stringify([review.state, review.user.id, environment[0].id, review.comment,
		approve.id, approvalStep.started_at, approvalStep.completed_at])).digest("hex");
	return { run, plan, apply, applyStep: applySteps[0], candidate, approve, approval };
}

export function readHistoricalBaselineCandidate(run: any, sourceSha: string, images: Record<string, string>, reader: Reader) {
	const native = reader.readVerified(run.id, `release-candidate-production-${run.run_attempt}`, "release-candidate.json");
	assert(native?.run?.id === run.id && native.run.repository_id === repositoryId &&
		native.run.head_repository_id === repositoryId && native.run.head_branch === "main" &&
		native.run.head_sha === run.head_sha, "native production candidate artifact unavailable");
	const candidate = JSON.parse(native.text);
	const daily = candidate.dailyGate;
	assert(candidate.target === "production" && candidate.status === "queued" && candidate.sourceSha === sourceSha &&
		images && Object.keys(images).length && isDeepStrictEqual(candidate.images, images) &&
		candidate.writerRun === run.id && candidate.writerAttempt === run.run_attempt && candidate.prGate?.state === "success" &&
		Number.isSafeInteger(daily?.run) && daily.run > 0 && Number.isSafeInteger(daily.attempt) && daily.attempt > 0 &&
		Number.isSafeInteger(daily.artifact) && daily.artifact > 0 && sha.test(daily.validatorSha), "candidate does not admit the frozen correction");
	return { id: native.id, digest: native.digest };
}

export function historicalBaselinePlanJob(api: Api, run: any, phase: "plan" | "apply") {
	const actual = inspectRun(api(`actions/runs/${run.id}/attempts/1`), run.id, "deploy");
	const plans = inspectJobs(actual, api).filter(job => job.name === "Plan");
	assert(plans.length === 1 && Number.isSafeInteger(plans[0].id) &&
		plans[0].status === (phase === "apply" ? "completed" : "in_progress"), "designated Plan job unavailable");
	return plans[0].id as number;
}

export function historicalBaselineClaimMarker(binding: unknown, artifact: { id: number; digest: string },
	apply: number, approval: string, candidate: unknown, firstVerify: unknown, secondVerify: unknown) {
	return createHash("sha256").update(JSON.stringify([
		binding, artifact, apply, approval, candidate, firstVerify, secondVerify,
	])).digest("hex");
}

export function readBaselineClaimRequest(api: Api, reader: Reader & { jobLog: (id: number) => string }, reference: string) {
	assert(runId.test(reference), "invalid production Apply reference");
	const run = inspectRun(api(`actions/runs/${reference}/attempts/1`), Number(reference), "deploy");
	assert(run.status === "completed", "original baseline claim Apply has not settled");
	const { plan, apply, approval } = historicalBaselineApplyJobs(api, reference, "completed");
	const applyStep = inspectStep(apply, run, "Apply");
	const { receipt, artifact } = readReceipt(run, "deploy", "plan", true, reader);
	assert(receipt.baselinePlan?.snapshot?.baseline &&
		receipt.baselinePlan.sourceSha === receipt.sourceSha && receipt.baselinePlan.correctedFailure === `${historicalProductionBaseline.failure}/1` &&
		receipt.baselinePlan.planJob === plan.id &&
		["direct-oidc", "service-account"].includes(receipt.baselinePlan.identity) &&
		receipt.approval?.reasons?.includes("production-baseline-confirmation"),
		"original baseline claim Plan unavailable");
	const candidate = readHistoricalBaselineCandidate(run, receipt.sourceSha, receipt.baselinePlan.candidateImages, reader);
	const verifyRuns = historicalActionsLists(api).runs.filter(entry => entry.display_title === "workflow_dispatch | deploy-production | verify");
	const first = readHistoricalBaselineVerify(verifyRuns, receipt.baselinePlan.verifyRun, api, reader,
		historicalBaselineWindow.endedAt, run.run_started_at);
	const second = readHistoricalPostPlanVerify(verifyRuns, api, reader, plan.completed_at, applyStep.started_at);
	assert(isDeepStrictEqual(receipt.baselinePlan.firstVerify, { job: first.job, artifact: first.artifact }) &&
		isDeepStrictEqual(receipt.baselinePlan.snapshot, first.snapshot) &&
		isDeepStrictEqual(receipt.baselinePlan.snapshot, second.snapshot), "original native Verify was replaced");
	const marker = historicalBaselineClaimMarker(receipt.baselinePlan, artifact, apply.id, approval, candidate,
		{ job: first.job, artifact: first.artifact }, { job: second.job, artifact: second.artifact });
	const matches = [...reader.jobLog(apply.id).matchAll(/^(?:\S+Z )?Baseline confirmation request ([a-f0-9]{64}), frozen version ([0-9]+), marker ([a-f0-9]{64}), Plan ([0-9]+) (sha256:[a-f0-9]{64})\r?$/gmu)];
	assert(matches.length === 1 && matches[0][2] === receipt.baselinePlan.snapshot.baseline.version && matches[0][3] === marker &&
		Number(matches[0][4]) === artifact.id && matches[0][5] === artifact.digest && Date.parse(plan.completed_at) <= Date.parse(apply.started_at),
		"original native claim request unavailable");
	return { original: receipt.baselinePlan.snapshot.baseline, managerHash: matches[0][1]!, marker: matches[0][3]!,
		auditSource: receipt.baselinePlan.auditSource, region: receipt.baselinePlan.region,
		window: { start: applyStep.started_at, end: applyStep.completed_at, frozenAt: first.startedAt,
			run: reference, attempt: String(run.run_attempt), identity: receipt.baselinePlan.identity } };
}
