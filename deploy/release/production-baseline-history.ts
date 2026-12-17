import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isProductionAdoption } from "../ack/production-adoption.ts";
import { completeListing } from "./pr-gate-receipt.mjs";
import type { previewArtifactReader } from "./preview-artifact.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const repositoryId = 1316991471;
const workflow = ".github/workflows/deploy-production.yml";
const workflowId = 430114487;
const sha = /^[0-9a-f]{40}$/u;
const runId = /^[1-9][0-9]{0,14}$/u;

type Api = (path: string, flags?: string[]) => any;
type Reader = Pick<ReturnType<typeof previewArtifactReader>, "readVerified">;
type Phase = "plan" | "apply";
type Artifact = [number, string];
type Expected = [run: number, command: string, conclusion: string, startedAt: string, completedAt: string,
	planJob: number, applyJob: number | null, planArchive: Artifact, applyArchive?: Artifact];

// #5758 names one exact history. These are the native attempt and ZIP references,
// including other commands that occupied the same write queue.
const originalHistory: Expected[] = [
	[49325066018,"deploy","success","2026-12-14T15:42:03Z","2026-12-14T17:25:55Z",151778555910,151810553950,[16781485303,"sha256:f03fa5ad5fcc623705191722b53dc05e7be56b7fc1d2ac36923d6f7e66ea220f"],[16788533439,"sha256:1b8086ab917efa0e7901dc39f58cc1287e9e6b4e9311901e4750f83e9c7a2842"]],
	[49443420597,"accept","failure","2026-12-15T02:02:45Z","2026-12-15T02:04:25Z",152198334364,null,[16834713022,"sha256:82f2f2b2c6911d25387eaa5fa42c160206cbc2762d63c009d7902c5a0657c3f7"]],
	[49462625882,"accept","failure","2026-12-15T04:23:17Z","2026-12-15T04:24:55Z",152263199017,null,[16844185132,"sha256:a19c595d7773b4e4d4da392a5c5f76af0d6ee281ed0560b84051e90e07c7da8c"]],
	[49478174823,"accept","failure","2026-12-15T06:18:49Z","2026-12-15T06:33:03Z",152314812489,null,[16850642032,"sha256:14cbe1c59e6d4898ba4bd9950d2d01b1bd7f996bf99e0b4918d6d3aaa33f2d1e"]],
	[49487135308,"deploy","failure","2026-12-15T07:20:43Z","2026-12-15T07:26:31Z",152344518217,null,[16854591575,"sha256:83625b62386c85a29b96b77f8ede689c4b93a5d834bd76a4fda0903005c5e8ae"]],
	[49488449033,"deploy","failure","2026-12-15T07:29:37Z","2026-12-15T07:36:16Z",152348910672,null,[16854641767,"sha256:d22baffa03e15ccbfe1ac27ee570eaaf359ba781a2ec545e882c49f73894c718"]],
	[49489674128,"deploy","failure","2026-12-15T07:37:42Z","2026-12-15T07:56:03Z",152352978855,152357025216,[16855377153,"sha256:fd0dab9c7bc31739913cf0467979c0b637d7c8f7ef147bc525b5a372bbd826e1"],[16855219706,"sha256:befe8730c7b1c393c0c9dacff9ccb714349b9c687f5c7633326378e49e2bf6f6"]],
	[49494946195,"deploy","failure","2026-12-15T08:11:37Z","2026-12-15T08:41:39Z",152370503482,null,[16859328265,"sha256:3a06e2fe2b29e30751d22d79459ab041e5a47dbbb1650b0a0d921c2abd82a533"]],
	[49535013176,"deploy","failure","2026-12-15T12:00:17Z","2026-12-15T12:20:31Z",152508936409,152514273040,[16877804368,"sha256:1780ab0fcc6ed6c1e972809373591c2f30c2f08a84aa56e5e663852646698231"],[16878296710,"sha256:b0895e8161d9bb24dfdb2bf62eede0bfbb50907f095499fb179e3d06fcf0515b"]],
	[49592147065,"deploy","failure","2026-12-15T16:39:52Z","2026-12-15T16:46:42Z",152712249560,null,[16906215926,"sha256:414980a78689af0db03a01f82cce241e3e47ee8b3e5e67c00043d8ffbe91fc08"]],
	[49665316902,"verify","success","2026-12-15T22:38:37Z","2026-12-15T22:42:03Z",152974693889,null,[16936824874,"sha256:2c6a2edf48deb48ba2b93676e4278cb60685e714dfcf6a3a40c8e1ef4156cb42"]],
	[49666752955,"deploy","failure","2026-12-15T22:46:31Z","2026-12-15T23:00:57Z",152979769404,152983728068,[16938478323,"sha256:205593cbbf7366a39b5e6d669d5ef00c1eb944f538328618d643c7ade8c02860"],[16939443117,"sha256:b411bf240c677f3d49e55732bca21861c81bc438deffbba1f03368ef4fa22106"]],
	[49686859449,"deploy","failure","2026-12-16T00:48:23Z","2026-12-16T00:53:42Z",153050294703,null,[16950000956,"sha256:b8d7675d1fdd17bc71aa9ab1d2f17b5aca7c0c2694708ae658a35a70761cc297"]],
	[49699318331,"accept","failure","2026-12-16T02:11:41Z","2026-12-16T02:30:00Z",153092449407,null,[16954734013,"sha256:459f30ffd50e6812de64789367f079e2eef6a3b77f0d7274971250807e321251"]],
	[49718697384,"deploy","failure","2026-12-16T04:29:57Z","2026-12-16T04:34:51Z",153156730923,null,[16963670241,"sha256:16936f97233e767e3d2a5fe574d2f8b55bd8767271704e342bf71f1a4337e89e"]],
];
export const historicalProductionBaseline = {
	run: originalHistory[0][0],
	failure: originalHistory.at(-1)![0],
	revision: 176,
	sourceSha: "9bd93116ca254e8368b7b343166cfc07552f4eb5",
	version: "v0.1.27",
	publication: { runId: 49096863855, attempt: 1 },
};

const originalApplyScopes = new Map<number, [string, number, string][]>([
	[49489674128, [["ordinary-readback-scope-1-apply-94b705581d5eaa5a073c90a04ebd489abc233136f656ef49477d06048fe2d328",16856620257,"sha256:1f9b4ad4e1590b93c55edd2e3dcaac36845c943ad343bda72fdee6d75963cb5b"],["ordinary-readback-scope-1-apply-6f5ce26bc0155d352c526c4476b9facbdac09dee43e53ec2331bfa8be72e521c",16854734700,"sha256:d5636e695ef745fda54f57c4c843e1fb31da84944cde439df2a9306492a21d72"]]],
	[49535013176, [["ordinary-readback-scope-1-apply-95717e4eed0ddb074fc889b87cdfec248a2011ac005973e9a5129500ece031d9",16879295670,"sha256:fc9cd8d747c460a5f9340871fe91e746bb7e656db609c15f9a388046b90609f8"],["ordinary-readback-scope-1-apply-45ca063f16873cf1101648c4ddb21da8b0434be74145527cdd9286a2b734c782",16878526617,"sha256:cad96b9e81581f77ffe6b24cca7c0d2451a65eb914db19f78986ece6d8a1e01c"]]],
	[49666752955, [["ordinary-readback-scope-1-apply-6f3825e6204f6d4ebd0d3f3a93b0f78d244f2bde98a95b40c99216043b816fce",16939443080,"sha256:db0cb2c4b59d05a840b2b949f54c7e9347bc569e7602fd3b96a1cb14cc974723"],["ordinary-readback-scope-1-apply-8b9f780ecda0e85ccc3f39a359122eb842dc77ab7edc0a5886bfaa5b99fc4026",16939203828,"sha256:7ffafb372e0feda8391478bd6d17025c3e8a2a1505180eae5315f9cd67329d95"]]],
]);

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
	const [id, command, outcome, start, end, planId, applyId, planArchive, applyArchive] = expected;
	const run = inspectRun(api(`actions/runs/${id}/attempts/1`), id, command);
	for (const record of [listed, run]) {
		assert(record?.run_attempt === 1 && record.status === "completed" && record.conclusion === outcome &&
			record.run_started_at === start && record.updated_at === end &&
			record.display_title === run.display_title, "historical attempt drift");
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
	if (!applyId || !applyArchive) return { run, planStep, plan };
	const applyJob = jobs.find(job => job.id === applyId)!;
	const applyStep = inspectStep(applyJob, run, "Apply");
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
	endedAt: originalHistory.at(-1)![4],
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
	const fixed = new Set(originalHistory.map(([id]) => id));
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
			actual.conclusion === run.conclusion && actual.run_started_at === run.run_started_at &&
			actual.updated_at === run.updated_at, "additional production read attempt changed");
		const jobs = inspectJobs(actual, api);
		const read = jobs.find(job => job.name === "Plan");
		assert(jobs.length === 4 && read?.status === "completed" &&
			["candidate", "Approve", "Apply"].every(name => jobs.filter(job =>
				job.name === name && job.status === "completed" && job.conclusion === "skipped").length === 1),
			"additional production run could have written");
		inspectStep(read, actual, "Plan");
	}
	const attempts = originalHistory.map(entry => {
		const listed = relevant.filter(run => run.id === entry[0]);
		assert(listed.length === 1, "historical production attempt missing");
		return originalAttempt(entry, listed[0], api, reader);
	});
	const last = attempts.at(-1)!;
	return {
		state: "requires-physical-evidence" as const,
		anchor: `${historicalProductionBaseline.run}/1`,
		latestPlanFailure: `${historicalProductionBaseline.failure}/1`,
		...(designatedRun && { latestPlan: {
			artifact: last.plan.artifact, startedAt: last.planStep.started_at, completedAt: last.planStep.completed_at,
		}, readbackWindows: [...originalApplyScopes].map(([run, scopes]) => {
			const [from, to] = historicalApplySteps.get(run)!;
			return { run, from, to, scopes: scopes.map(([name, id]) => ({ name, id })) };
		}) }),
		failedApplies: attempts.filter(({ run, apply }) => apply && run.conclusion === "failure").map(({ run }) => `${run.id}/1`),
	};
}

export function readHistoricalBaselineVerify(
	verifyRuns: any[], reference: string, api: Api, reader: Reader, after = originalHistory.at(-1)![4], before?: string,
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
	assert(jobs.length === 4 && plan?.status === "completed" && plan.conclusion === "success" &&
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
	return { run: run.id, attempt: run.run_attempt, job: plan.id, artifact, adoption, endedAt: run.updated_at as string,
		...(receipt.baselineSnapshot && { snapshot: receipt.baselineSnapshot }) };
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
	assert(jobs.length === 4 && [plan, candidate, approve].every(job => job.status === "completed" && job.conclusion === "success") &&
		apply.status === status && completedBefore(plan, candidate) && completedBefore(candidate, approve) &&
		completedBefore(approve, apply), "baseline Apply approval unbound");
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
	const approval = createHash("sha256").update(JSON.stringify([review.state, review.user.id, environment[0].id, review.comment])).digest("hex");
	return { run, plan, apply, applyStep: applySteps[0], candidate, approve, approval };
}

export function readHistoricalBaselineCandidate(run: any, sourceSha: string, reader: Reader) {
	const native = reader.readVerified(run.id, `release-candidate-production-${run.run_attempt}`, "release-candidate.json");
	assert(native?.run?.id === run.id && native.run.repository_id === repositoryId &&
		native.run.head_repository_id === repositoryId && native.run.head_branch === "main" &&
		native.run.head_sha === run.head_sha, "native production candidate artifact unavailable");
	const candidate = JSON.parse(native.text);
	const daily = candidate.dailyGate;
	assert(candidate.target === "production" && candidate.status === "queued" && candidate.sourceSha === sourceSha &&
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
		receipt.approval?.reasons?.includes("production-baseline-confirmation"),
		"original baseline claim Plan unavailable");
	const candidate = readHistoricalBaselineCandidate(run, receipt.sourceSha, reader);
	const verifyRuns = historicalActionsLists(api).runs.filter(entry => entry.display_title === "workflow_dispatch | deploy-production | verify");
	const first = readHistoricalBaselineVerify(verifyRuns, receipt.baselinePlan.verifyRun, api, reader,
		historicalBaselineWindow.endedAt, run.run_started_at);
	const candidates = verifyRuns.filter(entry => Date.parse(entry.run_started_at) > Date.parse(plan.completed_at) &&
		Date.parse(entry.run_started_at) < Date.parse(applyStep.started_at));
	assert(candidates.length === 1, "original post-Plan Verify is unavailable");
	const second = readHistoricalBaselineVerify(verifyRuns, String(candidates[0].id), api, reader, plan.completed_at, applyStep.started_at);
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
		window: { start: applyStep.started_at, end: applyStep.completed_at } };
}
