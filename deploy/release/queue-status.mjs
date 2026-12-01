import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { github } from "./pr-gate-receipt.mjs";
import { previewArtifactReader } from "./preview-artifact.ts";

export function queueState(run, reasons = []) {
	if (["queued", "pending", "requested"].includes(run.status)) return "queued";
	if (run.status !== "completed") return "running";
	if (run.conclusion === "success") return "succeeded";
	if (run.conclusion === "cancelled") {
		return reasons.some(text => /higher priority waiting request|superseded|replaced by .*queued|newer .*pending/i.test(text)) ? "superseded" : "cancelled";
	}
	return "failed";
}

export function readQueue(id, api = github, reader = previewArtifactReader(process.env, process.env.GH_TOKEN, process.env.RUNNER_TEMP ?? tmpdir())) {
	assert(/^[1-9]\d*$/.test(id), "Expected an Actions run ID");
	const run = api("actions/runs/" + id);
	const path = run.path?.split("@")[0];
	assert([".github/workflows/deploy-production.yml", ".github/workflows/deploy-preview.yml"].includes(path) &&
		run.repository?.full_name === "AgoraIO-Extensions/agent-infra" && run.head_branch === "main", "Expected a main deployment workflow");
	const target = path.endsWith("deploy-production.yml") ? "production" : /^deploy-preview \| (p[1-5]) \|/.exec(run.display_title)?.[1];
	assert(target, "Unknown queue target");
	const reasons = [];
	if (run.conclusion === "cancelled") {
		const checks = api(`check-suites/${run.check_suite_id}/check-runs?per_page=100`).check_runs;
		for (const check of checks.filter(check => check.output?.annotations_count > 0)) {
			for (const annotation of api(`check-runs/${check.id}/annotations?per_page=100`)) reasons.push(annotation.message);
		}
	}
	const result = { run: run.id, attempt: run.run_attempt, target, command: run.display_title.split(" | ").at(-1), status: queueState(run, reasons) };
	if (result.status === "running" && ["deploy", "rollback", "accept", "destroy"].includes(result.command)) {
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
	const text = reader.read(run.id, `release-candidate-${target}-${run.run_attempt}`, "release-candidate.json");
	if (text) {
		const candidate = JSON.parse(text);
		assert(candidate.target === target && candidate.writerRun === run.id && candidate.writerAttempt === run.run_attempt);
		result.candidate = candidate;
	}
	return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const result = readQueue(process.argv[2]);
	console.log(JSON.stringify(result, null, 2));
}
