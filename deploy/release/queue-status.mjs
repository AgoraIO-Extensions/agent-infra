import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isProductionAdoption } from "../ack/production-adoption.ts";
import { completeListing, github } from "./pr-gate-receipt.mjs";
import { previewArtifactReader } from "./preview-artifact.ts";
import { loggedStepErrorCodes } from "../ack/step-error-codes.ts";
import { previewSourceCheckCommand } from "../ack/preview-source-check.ts";
import { historicalProductionBaseline, readBaselineHistory } from "./production-baseline-history.ts";

export function queueState(run, reasons = []) {
	if (["queued", "pending", "requested"].includes(run.status)) return "queued";
	if (run.status !== "completed") return "running";
	if (run.conclusion === "success") return "succeeded";
	if (run.conclusion === "cancelled") {
		return reasons.some(text => /higher priority waiting request|superseded|replaced by .*queued|newer .*pending/i.test(text)) ? "superseded" : "cancelled";
	}
	return "failed";
}

function usesQueue(target, command) {
	if (command === previewSourceCheckCommand) return target === "p3";
	const commands = target === "production"
		? ["deploy", "rollback", "accept", "retirement-apply", "agent-volume-apply"]
		: ["deploy", "prepare-namespace", "rollback", "accept", "destroy"];
	return commands.includes(command);
}

// Agent volume Apply runs in its own maintenance workflow and shares the production write queue (workflow Spec §10.3.5).
const productionWorkflows = [".github/workflows/deploy-production.yml", ".github/workflows/maintain-agent-volumes.yml"];

export function readQueue(id, api = github, reader = defaultReader()) {
	assert(/^[1-9]\d*$/.test(id), "Expected an Actions run ID");
	const run = api("actions/runs/" + id);
	const path = run.path?.split("@")[0];
	assert([...productionWorkflows, ".github/workflows/deploy-preview.yml"].includes(path) &&
		run.repository?.full_name === "AgoraIO-Extensions/agent-infra" && run.head_branch === "main", "Expected a main deployment workflow");
	const target = productionWorkflows.includes(path) ? "production" : /^deploy-preview \| (p[1-5]) \|/.exec(run.display_title)?.[1];
	assert(target, "Unknown queue target");
	const reasons = run.conclusion === "cancelled" ? cancellationReasons(run, api) : [];
	const result = { run: run.id, attempt: run.run_attempt, target, command: run.display_title.split(" | ").at(-1), status: queueState(run, reasons) };
	if (result.status === "running" && usesQueue(target, result.command)) {
		const pages = api(`actions/runs/${id}/attempts/${run.run_attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]);
		const jobs = pages.flatMap(page => page.jobs);
		const writes = jobs.filter(job => target === "production"
			? job.name === (result.command === "accept" ? "Plan" : "Apply")
			: /^write(?:$| \/ )/.test(job.name));
		if (writes.some(job => job.status === "in_progress")) result.status = "running";
		else if (writes.some(job => ["queued", "pending", "waiting"].includes(job.status))) result.status = "queued";
		else if (jobs.some(job => job.name === "Approve" && job.status === "waiting")) result.status = "awaiting_approval";
		else result.status = "preparing";
	}
	if (result.command === previewSourceCheckCommand) return result;
	const text = reader.read(run.id, `release-candidate-${target}-${run.run_attempt}`, "release-candidate.json");
	if (text) {
		const candidate = JSON.parse(text);
		assert(candidate.target === target && candidate.writerRun === run.id && candidate.writerAttempt === run.run_attempt);
		result.candidate = candidate;
	}
	return result;
}

function cancellationReasons(run, api) {
	const checks = api(`check-suites/${run.check_suite_id}/check-runs?per_page=100`).check_runs;
	return checks.filter(check => check.output?.annotations_count > 0).flatMap(check =>
		api(`check-runs/${check.id}/annotations?per_page=100`).map(annotation => annotation.message));
}

function attemptJobs(run, api) {
	return api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]);
}

export function productionAttemptJobs(run, api, pages) {
	const jobs = completeListing(pages ?? attemptJobs(run, api), "jobs", "Production attempt jobs unavailable");
	assert(jobs.every(job => (job.run_id === undefined || job.run_id === run.id) &&
		(job.run_attempt === undefined || job.run_attempt === run.run_attempt)), "Production job belongs to a different attempt");
	return jobs;
}

function firstProductionAttempt(listed, api) {
	// A rerun can obscure an earlier attempt that actually wrote.
	if (listed.run_attempt !== 1) return;
	const run = api(`actions/runs/${listed.id}/attempts/1`);
	if (run.id === listed.id && run.run_attempt === 1 && run.status === "completed" &&
		run.repository?.full_name === "AgoraIO-Extensions/agent-infra" && run.head_repository?.full_name === run.repository.full_name &&
		run.head_branch === "main" && run.path?.split("@")[0] === productionWorkflows[0] &&
		run.conclusion === listed.conclusion && run.display_title === listed.display_title &&
		run.run_started_at === listed.run_started_at && run.updated_at === listed.updated_at) return run;
}

function cancelledBeforeApply(listed, api) {
	if (listed.conclusion !== "cancelled") return false;
	try {
		const run = firstProductionAttempt(listed, api);
		if (!run?.check_suite_id || queueState(run, cancellationReasons(run, api)) !== "superseded") return false;
		const jobs = productionAttemptJobs(run, api);
		return jobs.filter(job => job.name === "Apply").every(job => {
			if (job.conclusion === "skipped") return true;
			if (job.conclusion !== "cancelled" || !Array.isArray(job.steps)) return false;
			if (job.steps.length === 0) return !job.started_at;
			const action = job.steps.filter(step => step.name === "Apply");
			return action.length === 1 && (action[0].conclusion === "skipped" ||
				(action[0].conclusion === "cancelled" && !action[0].started_at));
		});
	} catch {
		return false;
	}
}

function productionDeployAttempt(listed, api, pages) {
	const run = firstProductionAttempt(listed, api);
	if (run?.event !== "workflow_dispatch" || run.display_title !== "workflow_dispatch | deploy-production | deploy" ||
		!/^[0-9a-f]{40}$/u.test(run.head_sha ?? "") ||
		!(Date.parse(run.run_started_at) <= Date.parse(run.updated_at))) return;
	return { run, jobs: productionAttemptJobs(run, api, pages) };
}

function isFailedPlan(jobs) {
	return jobs.length === 4 && jobs.every(job => job.status === "completed") &&
		["Plan", "candidate", "Approve", "Apply"].every(name =>
			jobs.filter(job => job.name === name && job.conclusion === (name === "Plan" ? "failure" : "skipped")).length === 1);
}

function applyStep(run, jobs) {
	const named = (name, ...conclusions) => jobs.filter(job => job.name === name && job.status === "completed" &&
		conclusions.includes(job.conclusion));
	const [apply] = named("Apply", run.conclusion);
	const steps = Array.isArray(apply?.steps) ? apply.steps.filter(step => step.name === "Apply") : [];
	const [step] = steps;
	if (jobs.length !== 4 || named("Plan", "success").length !== 1 ||
		named("candidate / candidate", "success").length !== 1 || named("Approve", "success", "skipped").length !== 1 ||
		named("Apply", run.conclusion).length !== 1 || steps.length !== 1 || step.status !== "completed" ||
		step.conclusion !== run.conclusion ||
		!(Date.parse(run.run_started_at) <= Date.parse(step.started_at) &&
			Date.parse(step.started_at) <= Date.parse(step.completed_at) &&
			Date.parse(step.completed_at) <= Date.parse(run.updated_at))) return;
	return step;
}

function nativeDeployReceipt(run, phase, passed, reader) {
	const text = reader().read(run.id, `deploy-${phase}-receipt-${run.run_attempt}`, "deploy-receipt.json", { allowExpired: true });
	if (!text) return;
	const receipt = JSON.parse(text);
	if (receipt?.kind === "agent-infra-production-deploy" && receipt.schemaVersion === 1 &&
		receipt.command === "deploy" && receipt.phase === phase && receipt.passed === passed &&
		/^[0-9a-f]{40}$/u.test(receipt.sourceSha ?? "") &&
		/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(receipt.version ?? "") &&
		Number.isSafeInteger(receipt.publication?.runId) && receipt.publication.runId > 0 &&
		Number.isSafeInteger(receipt.publication?.attempt) && receipt.publication.attempt > 0 &&
		receipt.run?.id === String(run.id) && receipt.run.attempt === String(run.run_attempt) &&
		receipt.executor?.sha === run.head_sha && receipt.executor.dispatchSha === run.head_sha &&
		receipt.executor.relation === "dispatch") return receipt;
}

function sameRelease(left, right) {
	return left?.sourceSha === right?.sourceSha && left?.version === right?.version &&
		isDeepStrictEqual(left?.publication, right?.publication);
}

function matchesDeployPlan(plan, apply) {
	return !!plan && !!apply && sameRelease(plan, apply) &&
		/^[0-9a-f]{40}$/u.test(plan.helmCommit ?? "") && plan.helmCommit === apply.helmCommit &&
		Number.isSafeInteger(plan.revisionBefore) && plan.revisionBefore >= 0 &&
		plan.revisionBefore === apply.revisionBefore;
}

function assessFailedDeploy(listed, api, pages, reader) {
	const base = { run: listed.id, attempt: listed.run_attempt, startedAt: listed.run_started_at, endedAt: listed.updated_at };
	try {
		const attempt = productionDeployAttempt(listed, api, pages);
		if (!attempt) return { ...base, effect: "unproven" };
		const { run, jobs } = attempt;
		if (isFailedPlan(jobs)) return { ...base, effect: "before-apply" };
		if (!applyStep(run, jobs)) return { ...base, effect: "unproven" };
		const apply = nativeDeployReceipt(run, "apply", false, reader);
		const plan = nativeDeployReceipt(run, "plan", true, reader);
		const { before, after, effects } = apply?.failedApply ?? {};
		if (!matchesDeployPlan(plan, apply) || !isProductionAdoption(before) ||
			!isProductionAdoption(after) || before.revision !== apply.revisionBefore || after.revision !== apply.revisionAfter)
			return { ...base, effect: "apply-unproven" };
		if (!isDeepStrictEqual(before, after)) return { ...base, effect: "apply-adoption-moved" };
		// Unknown measurement effects may finish later. They cannot adopt a
		// result on their own (§10.4.1). All version/adoption writers must have
		// stopped before submission, even when the revision reads the same.
		const pendingEffects = ["helm", "templatePublication", "secretBaseline", "preflightAdoption", "historyReceipt"]
			.filter(name => effects?.[name] !== "not-started");
		const baseline = apply.secretBaseline;
		if (!pendingEffects.includes("secretBaseline") && baseline !== undefined &&
			(baseline?.writeOutcome !== undefined || baseline?.readbackVerified !== true ||
				!Array.isArray(baseline?.updated) || baseline.updated.length !== 0 ||
				!Array.isArray(baseline?.removed) || baseline.removed.length !== 0)) pendingEffects.push("secretBaseline");
		if (pendingEffects.length || !["not-started", "unknown"].includes(effects?.measurement) ||
			!Array.isArray(apply.steps) || apply.steps.some(step => step.name === "deploy" || step.name === "rollback"))
			return { ...base, effect: "apply-unproven", observedUnchanged: true, pendingEffects };
		return { ...base, effect: "apply-unchanged", adoption: before, measurement: effects.measurement };
	} catch {
		return { ...base, effect: "apply-unproven" };
	}
}

function sameAdoptedBaseline(adoption, baseline, api, reader) {
	try {
		const attempt = productionDeployAttempt(baseline, api);
		if (!attempt) return false;
		const { run, jobs } = attempt;
		const step = applyStep(run, jobs);
		if (!step) return false;
		const receipt = nativeDeployReceipt(run, "apply", true, reader);
		const plan = nativeDeployReceipt(run, "plan", true, reader);
		const created = Date.parse(adoption.revisionCreatedAt);
		return matchesDeployPlan(plan, receipt) && receipt.revisionAfter === adoption.revision &&
			sameRelease(receipt, adoption) && isDeepStrictEqual(receipt.productionAdoption, adoption) &&
			Date.parse(step.started_at) <= created && created <= Date.parse(step.completed_at);
	} catch {
		return false;
	}
}

const ERROR_CODE = /\b(?:DEPLOY|PREVIEW|ACK|MIRROR|RELEASE|EXECUTOR|CACHE)_[A-Z0-9_]{3,}\b/g;

function ghText(path) {
	return execFileSync("gh", ["api", "--allow-escape-sequences", `repos/${process.env.GITHUB_REPOSITORY ?? "AgoraIO-Extensions/agent-infra"}/${path}`], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		timeout: 120_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

// Codes from the step output, skipping echoed scripts (ANSI cyan) and env listings.
export function errorCodes(text = "") {
	const codes = [];
	for (const raw of String(text).split("\n")) {
		if (raw.includes("\u001b[36;1m")) continue;
		const line = raw.replace(/^\S+Z\s/, "");
		if (/^\s+[A-Z][A-Z0-9_]*:\s/.test(line) || /throw new Error|\$\{|\[\[|=~|\berror codes: /.test(line)) continue;
		codes.push(...(line.match(ERROR_CODE) ?? []));
	}
	return [...new Set(codes)];
}

function mainRuns(file, api) {
	// Keep branch filtering local because GitHub caps filtered searches at 1,000 runs.
	const pages = api(`actions/workflows/${file}/runs?per_page=100`, [
		"--paginate", "--jq",
		"{total_count, workflow_runs: [.workflow_runs[] | {id, head_branch, head_sha, display_title, status, conclusion, created_at, run_started_at, updated_at, run_attempt}]} | tojson",
	]);
	return completeListing(pages, "workflow_runs", "Deployment workflow run listing is incomplete")
		.filter((run) => run.head_branch === "main");
}

// A finished Agent volume Apply deployed nothing, so only an active one counts; it waits for or holds the production queue.
const activeVolumeApply = (run) => run.display_title?.split(" | ").at(-1) === "agent-volume-apply" && run.status !== "completed";

function targetRuns(target, workflowRuns, maintenance) {
	const runs = workflowRuns
		.filter((run) => target === "production" || run.display_title?.startsWith(`deploy-preview | ${target} |`))
		.filter((run) => {
			const command = run.display_title?.split(" | ").at(-1);
			const activeOnly = command === previewSourceCheckCommand || command === "agent-volume-apply";
			return usesQueue(target, command) && (!activeOnly || run.status !== "completed");
		});
	if (target !== "production") return runs;
	return [...maintenance.filter(activeVolumeApply), ...runs];
}

function failureDetail(pages, logs) {
	const jobs = Array.isArray(pages) ? pages.flatMap((page) => page?.jobs ?? []) : [];
	const job = jobs.find((item) => item.conclusion === "failure");
	if (!job) return { job: null, step: null, codes: [], stepCodes: null };
	const step = job.steps?.find((item) => item.conclusion === "failure")?.name ?? null;
	let codes = [];
	let stepCodes = null;
	try {
		const log = logs(job.id);
		codes = errorCodes(log);
		stepCodes = loggedStepErrorCodes(String(log ?? "")) ?? null;
	} catch {
		codes = [];
		stepCodes = null;
	}
	return { job: job.name, step, codes, stepCodes, url: job.html_url };
}

function publication(api) {
	const publish = api("actions/workflows/publish-images.yml/runs?event=push&status=success&per_page=5").workflow_runs[0];
	if (!publish) return null;
	const mirrorTitle = `mirror-images | main | ${publish.id}`;
	const mirrors = api("actions/workflows/mirror-images.yml/runs?per_page=50").workflow_runs.filter((run) => {
		if (run.display_title === `workflow_dispatch | ${mirrorTitle} | ${publish.run_attempt}`) return true;
		if (run.display_title !== `workflow_run | ${mirrorTitle}`) return false;
		// The automatic title omits the attempt. Only the first attempt cannot have an older mirror.
		if (publish.run_attempt === 1) return true;
		const { jobs } = api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
		return jobs.some((job) => job.name === `mirror publication ${publish.id} attempt ${publish.run_attempt}`);
	});
	const mirrored = mirrors.find((run) => run.status === "completed" && run.conclusion === "success");
	const pending = mirrors.find((run) => run.status !== "completed");
	return {
		tag: publish.head_branch,
		run: publish.id,
		mirror: mirrored ? "succeeded" : pending ? "running" : mirrors.length ? "failed" : "missing",
		mirrorRun: (mirrored ?? pending ?? mirrors[0])?.id ?? null,
	};
}

function mergedSince(iso, api) {
	if (!iso) return [];
	return api("pulls?state=closed&base=main&sort=updated&direction=desc&per_page=50")
		.filter((pull) => pull.merged_at && Date.parse(pull.merged_at) > Date.parse(iso))
		.map((pull) => pull.number)
		.sort((a, b) => a - b);
}

const defaultReader = () => previewArtifactReader(process.env, process.env.GH_TOKEN, process.env.RUNNER_TEMP ?? tmpdir());
const failedRead = (what, error) => `${what} 读取失败：${String(error instanceof Error ? error.message : error).split("\n")[0].slice(0, 200)}`;

// The readback a preview writer prints as one JSON line at the end of its job
// log after reading the deployment back. A run that only prepared a
// replacement namespace prints a `state` and no Helm revision; it deployed
// nothing.
export function previewReadback(text = "") {
	let found = null;
	for (const raw of String(text).split("\n")) {
		const line = raw.replace(/^\S+Z\s/, "").trim();
		if (!line.startsWith("{") || !line.includes('"sourceSha"')) continue;
		try {
			const value = JSON.parse(line);
			if (value.passed === true && value.command === "deploy" && value.state === undefined &&
				Number.isSafeInteger(value.revision) && /^[0-9a-f]{40}$/.test(value.sourceSha ?? "")) found = value;
		} catch {
			// Not the readback line.
		}
	}
	return found;
}

// deployedSource() is what the last successful deploy wrote and read back, its
// Release Receipt: the apply receipt artifact in production, the writer's
// readback in a preview slot's write job log. When that cannot be read it says
// why instead of guessing.
function deployedSource(target, run, { reader, api, logs }) {
	if (!run) return { unknown: "没有成功的 deploy 运行" };
	if (target !== "production") {
		try {
			const pages = api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]);
			// The apply job prints the readback; other write jobs are read only if it does not.
			const writes = pages.flatMap((page) => page.jobs)
				.filter((item) => /^write(?:$| \/ )/.test(item.name) && item.conclusion === "success")
				.sort((a, b) => Number(b.name === "write / apply") - Number(a.name === "write / apply"));
			if (writes.length === 0) return { run: run.id, unknown: `运行 ${run.id} 没有成功的写入 job` };
			let job = null;
			let readback = null;
			for (const item of writes) {
				readback = previewReadback(logs(item.id));
				if (readback) {
					job = item;
					break;
				}
			}
			if (!readback) return { run: run.id, unknown: `运行 ${run.id} 的写入 job 没有已通过的回读` };
			return { run: run.id, version: null, sourceSha: readback.sourceSha, revision: readback.revision ?? null, receipt: `job ${job.id} 回读` };
		} catch (error) {
			return { run: run.id, unknown: failedRead("预览写入回读", error) };
		}
	}
	const name = `deploy-apply-receipt-${run.run_attempt}`;
	try {
		const text = reader().read(run.id, name, "deploy-receipt.json", { allowExpired: true });
		if (text === undefined) return { run: run.id, unknown: `运行 ${run.id} 没有 ${name}` };
		const receipt = JSON.parse(text);
		const invalid = { run: run.id, conflictingReceipt: true, unknown: `${name} 没有已通过的源提交或与实际 attempt 冲突` };
		if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return invalid;
		// An older receipt may omit fields. The run-scoped artifact still carries
		// evidence for each field it supplies, even without the embedded attempt.
		const { passed, command, phase, kind, schemaVersion, run: recorded, revisionAfter, publication, sourceSha, version } = receipt;
		const positive = value => Number.isSafeInteger(value) && value > 0;
		if ((passed !== undefined && passed !== true) ||
			(command !== undefined && command !== "deploy") || (phase !== undefined && phase !== "apply") ||
			(kind !== undefined && kind !== "agent-infra-production-deploy") || (schemaVersion !== undefined && schemaVersion !== 1) ||
			(recorded !== undefined && (!recorded || typeof recorded !== "object" || Array.isArray(recorded) ||
				(recorded.id !== undefined && recorded.id !== String(run.id)) ||
				(recorded.attempt !== undefined && recorded.attempt !== String(run.run_attempt)))) ||
			(revisionAfter !== undefined && !positive(revisionAfter)) ||
			(sourceSha !== undefined && (typeof sourceSha !== "string" || !/^[0-9a-f]{40}$/u.test(sourceSha))) ||
			(version !== undefined && version !== null && typeof version !== "string") ||
			(publication !== undefined && (!publication || typeof publication !== "object" || Array.isArray(publication) ||
				(publication.runId !== undefined && !positive(publication.runId)) ||
				(publication.attempt !== undefined && !positive(publication.attempt))))) return invalid;
		return { run: run.id, receipt: name,
			...(version !== undefined && { version }),
			...(sourceSha === undefined ? { unknown: `${name} 缺少源提交` } : { sourceSha }),
			...(revisionAfter !== undefined && { revision: revisionAfter, attempt: run.run_attempt }),
			...(publication !== undefined && { publication: { runId: publication.runId, attempt: publication.attempt } }) };
	} catch (error) {
		return { run: run.id, conflictingReceipt: true, unknown: failedRead(name, error) };
	}
}

function latestProductionVersionWrite(runs) {
	if (runs.length < 2) return runs[0];
	// The run list keeps the original creation order after a rerun. Workflow
	// timestamps can only prove an order when the latest attempt does not overlap another.
	const attempts = runs.map((run) => ({
		run,
		started: Date.parse(run.run_started_at),
		updated: Date.parse(run.updated_at),
	}));
	if (attempts.some(({ started, updated }) => !(started <= updated))) return undefined;
	const [latest, ...others] = attempts.sort((a, b) => b.started - a.started);
	return others.every(({ updated }) => updated < latest.started) ? latest.run : undefined;
}

function productionVersionReadback(runs, latest, hasSuccessfulWrite, noApply) {
	if (latest?.display_title.endsWith(" | rollback")) {
		return { run: latest.id, unknown: `运行 ${latest.id} 已成功回滚，需通过 status 回读当前版本`, rollback: true };
	}
	const started = Date.parse(latest?.run_started_at);
	const updated = Date.parse(latest?.updated_at);
	const rollback = runs.find((run) => {
		if (!run.display_title.endsWith(" | rollback")) return false;
		if (run.status !== "completed") return run.run_attempt !== 1 || queueState(run) === "running";
		if (run.conclusion === "success") return false;
		// A rollback may fail after writing, and the run list omits older attempts.
		const rollbackStarted = Date.parse(run.run_started_at);
		const rollbackUpdated = Date.parse(run.updated_at);
		return !(rollbackStarted <= rollbackUpdated && rollbackUpdated < started && started <= updated) && !noApply(run);
	});
	if (rollback) {
		return { run: rollback.id, unknown: `运行 ${rollback.id} 的回滚历史无法确认，需通过 status 回读当前版本` };
	}
	if (!latest && hasSuccessfulWrite) {
		return { unknown: "无法确认生产版本写入的执行顺序，需通过 status 回读当前版本" };
	}
	return null;
}

// A destroy after a preview slot's last successful deploy removed that
// deployment; one that started and did not succeed may have. A destroy
// attempted again only finishes the target its first attempt recorded and
// refuses one a later deploy changed, so run creation order is enough here.
function previewDestroy(runs) {
	for (const run of runs) {
		const command = run.display_title.split(" | ").at(-1);
		if (command === "deploy" && run.status === "completed" && run.conclusion === "success") return null;
		if (command !== "destroy" || queueState(run) === "queued") continue;
		return run.status === "completed" && run.conclusion === "success"
			? { run: run.id, destroyed: true }
			: { run: run.id, unknown: `运行 ${run.id} 的销毁没有成功结束，槽位可能已销毁，需通过 status 回读` };
	}
	return null;
}

// targetStatus() answers "why is this target not moving": what is running or
// queued, how the last write ended (an accept only checks a deployed version,
// so it is not counted), which version is deployed, whether images
// are mirrored, and which merged PRs are still undeployed. Each finding names
// who acts next.
export function targetStatus(target, options) {
	return inspectTarget(target, options);
}

// Patrol uses the same queue and write-order decisions. It asks for source
// and settlement evidence only when a wait consumes them.
export function patrolTargetStatus(target, { api, request, now }) {
	const logs = id => request(() => ghText(`actions/jobs/${id}/logs`));
	const receipts = { read: (...args) => request(() => defaultReader().read(...args)) };
	return inspectTarget(target, { api, logs, receipts, now }, true);
}

function inspectTarget(target, { api = github, logs = (id) => ghText(`actions/jobs/${id}/logs`), receipts, now = new Date() } = {}, patrol = false) {
	assert(target === "production" || /^p[1-5]$/.test(target), "Expected production or p1-p5");
	const workflowRuns = mainRuns(target === "production" ? "deploy-production.yml" : "deploy-preview.yml", api);
	const maintenance = target === "production" ? mainRuns("maintain-agent-volumes.yml", api) : [];
	const runs = targetRuns(target, workflowRuns, maintenance);
	const active = runs
		.filter((run) => run.status !== "completed")
		.map((run) => ({ run: run.id, command: run.display_title.split(" | ").at(-1), state: queueState(run), minutes: Math.round((now - Date.parse(run.created_at)) / 60_000) }));
	const nonWriters = new Map();
	const noApply = run => {
		if (!nonWriters.has(run.id)) nonWriters.set(run.id, cancelledBeforeApply(run, api));
		return nonWriters.get(run.id);
	};
	const terminal = runs.filter(run => run.status === "completed" && !/ \| accept$/.test(run.display_title));
	// Run creation order is useful for previews. A production rerun can be
	// older by creation, yet supersede a failure in actual execution order.
	const last = target === "production"
		? latestProductionVersionWrite(terminal) ?? terminal.find(run => run.conclusion === "failure") ?? terminal[0]
		: terminal[0];
	// A native replacement that never reached Apply cannot settle an earlier failure.
	const lastEffective = target === "production" && last?.conclusion === "cancelled" &&
		terminal.some(run => run.conclusion === "failure") && noApply(last)
		? latestProductionVersionWrite(terminal.filter(run => !noApply(run))) ?? terminal.find(run => run.conclusion === "failure")
		: last;
	const versionCommand = target === "production" ? / \| (deploy|rollback)$/ : / \| deploy$/;
	const versionWrites = runs.filter((run) => run.status === "completed" && run.conclusion === "success" && versionCommand.test(run.display_title));
	const lastVersionWrite = target === "production" ? latestProductionVersionWrite(versionWrites) : versionWrites[0];
	const versionReadback = target === "production" ? productionVersionReadback(runs, lastVersionWrite, versionWrites.length > 0, noApply) : null;
	const destroy = target === "production" ? null : previewDestroy(runs);
	const findings = [];
	const add = (kind, detail, owner, next) => findings.push({ kind, detail, owner, next });
	for (const item of active) {
		if (item.state === "queued") {
			const queue = target === "production"
				? "新请求可能替换尚未开始的同组请求。"
				: "预览按槽位使用 `queue: max` 排队。";
			add("queued", `运行 ${item.run}（${item.command}）已排队 ${item.minutes} 分钟。`, "github", `${queue} 排队中，不要再触发或取消，也不要重跑。`);
		} else add("running", `运行 ${item.run}（${item.command}）进行中，已 ${item.minutes} 分钟。`, "github", "等待结束。运行中不要触发、取消或重跑。");
	}
	let failure = null;
	let failurePages;
	if (lastEffective?.conclusion === "failure") {
		failurePages = attemptJobs(lastEffective, api);
		failure = { run: lastEffective.id, attempt: lastEffective.run_attempt, ...failureDetail(failurePages, logs) };
		if (target === "production" && Date.parse(lastEffective.run_started_at) <= Date.parse(lastEffective.updated_at)) {
			failure.startedAt = lastEffective.run_started_at;
			failure.endedAt = lastEffective.updated_at;
		}
		const register = `state.mjs blocker open deploy-${target} --agent releaser`;
		const issueRegistration = `带 Issue 的派单用 \`${register} --issue <派单 Issue>\` 登记。`;
		const registration = target === "production"
			? `${issueRegistration} 无 Issue 的 Daily 派单按 release 第 2 步用 \`${register}\` 登记。生产登记核对 attempt ${failure.run}/${failure.attempt} 的实际时段及现有登记。生产发版仍须有 Daily 生产发版派单或写明原因的紧急修复派单。`
			: issueRegistration;
		add(
			"chain-failed",
			`${lastEffective === last ? "最近一次写入" : "待排查的写入"} ${lastEffective.id}${lastEffective.run_attempt > 1 ? `（第 ${lastEffective.run_attempt} 次运行）` : ""} 失败在「${failure.job ?? "未知 job"} / ${failure.step ?? "未知步骤"}」${failure.codes.length ? `，错误码 ${failure.codes.join("、")}` : ""}${failure.stepCodes ? `，步骤错误码 ${failure.stepCodes.join("、") || "none"}` : ""}。`,
			"releaser",
			`${registration} 按 release 第 3 步和错误码排查。不要反复重跑。`,
		);
	} else if (last && last.conclusion === "cancelled" && active.length === 0) {
		add("cancelled", `最近一次写入 ${last.id} 被取消，当前没有排队的写入。`, "releaser", "先核对原命令、取消原因和当前队列。按原请求及授权范围处理。队列有排队或运行中的写入时等待。");
	}
	const images = target === "production" ? publication(api) : null;
	if (images && images.mirror !== "succeeded") {
		add("mirror", `最新发布 ${images.tag}（运行 ${images.run}）的镜像同步状态为 ${images.mirror}。`, "releaser", "最新发布仅供定位。按 release 第 4 步核对已派单候选的标签、发布运行与尝试次数，以及对应的镜像同步回执。沿用该候选，等待匹配的同步成功。");
	}
	if (versionReadback) {
		add("status-readback", versionReadback.unknown, "releaser", "使用 Deploy production 的 status 回读 Helm 当前版本和源提交。");
	}
	const undeployed = patrol || versionReadback || destroy ? [] : mergedSince(lastVersionWrite?.created_at, api);
	if (undeployed.length > 0 && active.length === 0) {
		add("undeployed", `上次成功部署后合入了 ${undeployed.length} 个 PR：${undeployed.slice(0, 10).map((n) => `#${n}`).join("、")}${undeployed.length > 10 ? " 等" : ""}。`, "releaser", target === "production" ? "等 Daily 验收会话发版；紧急修复由主会话写明原因后派发布 Agent。" : "按 release 第 4 步选择预览源提交。普通预览取 main 上最近一个 CI 成功的提交。部署后用实际 Release Receipt 核对源提交是否包含各 PR 的合入提交。");
	}
	const status = active.some((item) => item.state !== "queued") ? "running" : active.length ? "queued" : failure ? "chain-failed" : "idle";
	const readDeployed = () => versionReadback ?? destroy ?? deployedSource(target, lastVersionWrite, { reader: () => receipts ?? defaultReader(), api, logs });
	const readSettlement = () => {
		let settledWrite = null;
		let failedDeploys = [];
		if (target === "production" && active.length === 0 && lastVersionWrite && (!versionReadback || versionReadback.rollback)) {
			const baselineStart = Date.parse(lastVersionWrite.run_started_at);
			const baselineEnd = Date.parse(lastVersionWrite.updated_at);
			const later = runs.filter(run => versionCommand.test(run.display_title) &&
				run.conclusion !== "success" && !(Date.parse(run.updated_at) < baselineStart));
			const laterFailures = later.filter(run => run.conclusion === "failure");
			const reader = () => receipts ?? defaultReader();
			const ordered = laterFailures.sort((left, right) => Date.parse(left.run_started_at) - Date.parse(right.run_started_at));
			const latestFailure = ordered.at(-1);
			const orderedFailures = ordered.every((run, index) =>
				Date.parse(index === 0 ? lastVersionWrite.updated_at : ordered[index - 1].updated_at) < Date.parse(run.run_started_at) &&
				Date.parse(run.run_started_at) <= Date.parse(run.updated_at));
			failedDeploys = ordered.map(run => assessFailedDeploy(run, api, run.id === failure?.run ? failurePages : undefined, reader));
			const adopted = failedDeploys.find(run => run.effect === "apply-unchanged")?.adoption;
			const proven = failure && latestFailure?.id === failure.run && orderedFailures &&
				failedDeploys.every(run => run.effect === "before-apply" ||
					(run.effect === "apply-unchanged" && isDeepStrictEqual(run.adoption, adopted))) &&
				(!adopted || (!versionReadback && sameAdoptedBaseline(adopted, lastVersionWrite, api, reader)));
			if (baselineStart <= baselineEnd && ((status === "idle" && laterFailures.length === 0) || proven) &&
				later.every(run => run.conclusion === "failure" || noApply(run))) {
				settledWrite = { run: lastVersionWrite.id, attempt: lastVersionWrite.run_attempt,
					command: lastVersionWrite.display_title.endsWith(" | rollback") ? "rollback" : "deploy",
					startedAt: lastVersionWrite.run_started_at, endedAt: lastVersionWrite.updated_at,
					verifyAfter: proven ? latestFailure.updated_at : lastVersionWrite.updated_at,
					...(adopted && { adoption: adopted, failedDeploys }) };
				if (proven) {
					const field = failedDeploys.at(-1).effect === "before-apply" ? "beforeApply" : "applyReconciled";
					failure[field] = { endedAt: latestFailure.updated_at };
				}
			}
		}
		return { settledWrite, failedDeploys };
	};

	const lastWrite = last ? { run: last.id, conclusion: last.conclusion } : null;
	if (patrol) {
		let deployed;
		return {
			active, lastWrite, failure, images, findings,
			get deployed() { return deployed ??= readDeployed(); },
			get settledWrite() { return readSettlement().settledWrite; },
		};
	}

	const deployed = readDeployed();
	const { settledWrite, failedDeploys } = readSettlement();

	const verifyRuns = target === "production"
		? workflowRuns.filter(run => run.display_title === "workflow_dispatch | deploy-production | verify")
		: [];
	let baselineConfirmation;
	if (target === "production" && failure?.run === historicalProductionBaseline.failure &&
		lastVersionWrite?.id === historicalProductionBaseline.run && status === "chain-failed") {
		try {
			baselineConfirmation = readBaselineHistory(workflowRuns, maintenance, api, receipts ?? defaultReader());
		} catch {
			// This exception never changes the existing chain failure or its triage.
		}
	}
	return { target, status, active, lastWrite,
		deployed, settledWrite, verifyRuns, failure, ...(target === "production" && { failedDeploys }),
		...(baselineConfirmation && { baselineConfirmation }), images, undeployed, findings };
}

function formatTarget(result) {
	const deployed = result.deployed;
	const lines = [
		`${result.target}：${result.status}`,
		deployed?.sourceSha
			? `已部署：运行 ${deployed.run}，版本 ${deployed.version ?? "（无）"}，源提交 ${deployed.sourceSha}（${deployed.receipt}）`
			: deployed?.destroyed
				? `已部署：无（运行 ${deployed.run} 已销毁槽位）`
				: `已部署：未知（${deployed?.unknown ?? "没有读取"}）`,
	];
	for (const item of result.findings) lines.push(`原因：${item.detail} 该谁处理：${item.owner}。下一步：${item.next}`);
	if (result.findings.length === 0) lines.push("没有待处理的部署事项。");
	return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const args = process.argv.slice(2);
	const index = args.indexOf("--target");
	if (index >= 0) {
		const result = targetStatus(args[index + 1]);
		console.log(args.includes("--json") ? JSON.stringify(result, null, 2) : formatTarget(result));
	} else {
		const result = readQueue(args[0]);
		console.log(JSON.stringify(result, null, 2));
	}
}
