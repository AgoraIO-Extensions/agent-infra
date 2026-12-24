import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { p3Application, p3Branch, p3Declaration, p3SequenceError, p3SequenceRequest, p3SequenceStages } from "../ack/preview-p3-sequence.ts";
import { isPreviewSlot } from "../ack/preview-slot.ts";
import { previewArtifactReader } from "./preview-artifact.ts";
import { github, inspectPull } from "./pr-gate-receipt.mjs";

const sha40 = /^[a-f0-9]{40}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const dailyFile = ".github/workflows/daily-gate.yml";

export function releaseInputs(release, target, repo) {
	assert(target === "production" || isPreviewSlot(target), "Unknown release target");
	const sha = release?.source?.sha;
	assert(sha40.test(sha) && release.source.repository === repo, "Invalid release source");
	assert(release.source.previewSlot === (target === "production" ? undefined : target), "Release slot differs from candidate");
	const images = {};
	for (const manifest of Object.values(release.manifests ?? {})) {
		assert(manifest.commitSha === sha, "Image manifest differs from candidate");
		for (const image of Object.values(manifest.images)) {
			assert(image.repository.startsWith("ghcr.io/agoraio-extensions/agent-infra/") && digest.test(image.digest), "Invalid release image");
			assert(!images[image.repository] || images[image.repository] === image.digest, "Conflicting image digest");
			images[image.repository] = image.digest;
		}
	}
	assert(Object.keys(images).length > 0, "Candidate has no images");
	return { sourceSha: sha, images, target };
}

export function mergedPull(sha, repo, api = github) {
	assert(sha40.test(sha), "Invalid source SHA");
	const { status } = api(`compare/${sha}...main?per_page=1`);
	assert(["ahead", "identical"].includes(status), "Candidate is outside main history");
	const pulls = api(`commits/${sha}/pulls?per_page=100`, ["--paginate", "--slurp"]).flat();
	const pr = pulls.find(pr => pr.merged_at && pr.base.ref === "main" && pr.base.repo.full_name === repo && pr.merge_commit_sha === sha);
	assert(pr, "Cannot associate the exact main commit with its merged PR");
	const gate = inspectPull(api("pulls/" + pr.number), api);
	assert.equal(gate.state, "success", "Merged PR requires passing native checks");
	return gate;
}

export function matchesDaily(run, sha, repo) {
	return [dailyFile, dailyFile + "@main", dailyFile + "@refs/heads/main"].includes(run?.path) && ["workflow_dispatch", "schedule"].includes(run.event) &&
		run.repository?.full_name === repo && run.head_repository?.full_name === repo && run.head_branch === "main" &&
		run.display_title === "main | daily-gate | " + sha;
}

const dailyPollAttempts = 60;
const dailyPollIntervalMs = 5000;
const waitForDaily = () => execFileSync("sleep", [String(dailyPollIntervalMs / 1000)]);
const watchDaily = (id, repo) => execFileSync("gh", ["run", "watch", String(id), "--repo", repo, "--interval", "45"], { stdio: "inherit" });

function dailyRuns(definition, api) {
	const response = api("actions/workflows/" + definition.id + "/runs?branch=main&per_page=100");
	assert(Array.isArray(response?.workflow_runs), "Daily Gate run listing unavailable");
	return response.workflow_runs;
}

function latestDailyRun(runs, sha, repo, afterId = 0) {
	return runs.filter(item => item.id > afterId && matchesDaily(item, sha, repo)).sort((a, b) => b.id - a.id)[0];
}

function latestSuccessfulDailyRun(runs, sha, repo, artifactFor) {
	return runs
		.filter(item => item.status === "completed" && item.conclusion === "success" && matchesDaily(item, sha, repo))
		.sort((a, b) => b.id - a.id)
		.find(item => artifactFor(item));
}

function discoverDailyRun(definition, sha, repo, api, sleep, afterId) {
	for (let attempt = 0; attempt < dailyPollAttempts; attempt += 1) {
		const dispatched = dailyRuns(definition, api).filter(item => item.event === "workflow_dispatch");
		const run = latestDailyRun(dispatched, sha, repo, afterId);
		if (run) return run;
		if (attempt + 1 < dailyPollAttempts) sleep();
	}
	return undefined;
}

function selectedDailyRun(id, definition, sha, repo, api, sleep) {
	let sawMetadata = false;
	for (let attempt = 0; attempt < dailyPollAttempts; attempt += 1) {
		let selected;
		try {
			selected = api("actions/runs/" + id);
		} catch (error) {
			const details = [error?.message, error?.stderr?.toString()].filter(Boolean).join(" ");
			if (!/\b404\b/u.test(details)) throw error;
		}
		if (selected?.id === id && selected.workflow_id === definition.id && matchesDaily(selected, sha, repo))
			return selected;
		if (selected !== undefined) sawMetadata = true;
		if (attempt + 1 < dailyPollAttempts) sleep();
	}
	const reason = sawMetadata ? "mismatch" : "unavailable";
	assert.fail(`Daily Gate selected run metadata ${reason}: ${id}`);
}

export function requireDaily(sha, repo, options = {}) {
	const api = options.api ?? github;
	const reader = options.reader ?? previewArtifactReader(process.env, process.env.GH_TOKEN);
	const sleep = options.sleep ?? waitForDaily;
	const watch = options.watch ?? watchDaily;
	const definition = api("actions/workflows/daily-gate.yml");
	assert.equal(definition.path, dailyFile);
	const runs = dailyRuns(definition, api);
	if (options.reuseOnly) assert(runs.length <= 100, "Daily Gate invalid first page");
	const artifactFor = item => {
		const name = `daily-gate-${sha}-${item.run_attempt}`;
		return api("actions/runs/" + item.id + "/artifacts?name=" + name + "&per_page=2").artifacts.find(a => a.name === name && !a.expired);
	};
	const run = latestSuccessfulDailyRun(runs, sha, repo, artifactFor) ?? latestDailyRun(runs, sha, repo);
	const receiptFor = item => reader.read(item.id, `daily-gate-${sha}-${item.run_attempt}`, "daily.json");
	// Expired receipts and cancelled attempts can be regenerated for the same SHA.
	let id = run?.id;
	if (run?.status === "completed" && (run.conclusion === "cancelled" || run.conclusion === "timed_out" ||
		(run.conclusion === "success" && !artifactFor(run)))) id = undefined;
	if (options.reuseOnly) assert(id && run.status === "completed" && run.conclusion === "success" &&
		id === run.id && run.workflow_id === definition.id && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0,
		"Daily Gate reuse unavailable");
	if (!id) {
		const result = api("actions/workflows/" + definition.id + "/dispatches", ["-H", "X-GitHub-Api-Version: 2026-03-10", "-f", "ref=main", "-f", "inputs[source_sha]=" + sha]);
		id = result?.workflow_run_id;
		if (result === undefined) {
			const lastSeen = Math.max(0, ...runs.map(item => item.id));
			id = discoverDailyRun(definition, sha, repo, api, sleep, lastSeen)?.id;
		}
	}
	assert(Number.isSafeInteger(id) && id > 0, "Daily Gate run ID unavailable");
	if (id !== run?.id || run?.status !== "completed") {
		selectedDailyRun(id, definition, sha, repo, api, sleep);
		watch(id, repo);
	}
	const finished = api("actions/runs/" + id);
	assert(finished.workflow_id === definition.id && matchesDaily(finished, sha, repo) && finished.status === "completed" && finished.conclusion === "success", "Daily Gate has not passed on this source: " + id);
	if (options.reuseOnly) assert(finished.id === id && finished.head_sha === run.head_sha && finished.run_attempt === run.run_attempt,
		"Daily Gate changed during reuse");
	const artifact = artifactFor(finished);
	assert(artifact, "Daily Gate exact-source receipt missing: " + id);
	const verified = options.reuseOnly && reader.readVerified(id, artifact.name, "daily.json");
	if (options.reuseOnly) assert(verified && artifact.id === verified.id && artifact.digest === verified.digest,
		"Daily Gate artifact changed during reuse");
	const receipt = JSON.parse(verified ? verified.text : receiptFor(finished));
	assert(receipt.sourceSha === sha && receipt.validatorSha === finished.head_sha && receipt.result === "success" &&
		receipt.run === String(id) && receipt.attempt === String(finished.run_attempt), "Daily Gate receipt binding mismatch");
	return { run: id, attempt: finished.run_attempt, artifact: artifact.id, validatorSha: finished.head_sha };
}

// Use the protected parent artifact, never a workflow input or local flag.
export function reuseP3Admission(release, env, reader) {
	const source = release.source;
	if (source.previewSlot !== "p3" || source.sha !== p3Application || source.branchSha256 !== p3Branch) return false;
	if (!p3SequenceRequest(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).inputs, env.GITHUB_RUN_ATTEMPT)) return false;
	const id = Number(env.GITHUB_RUN_ID);
	assert(Number.isSafeInteger(id) && id > 0 && env.GITHUB_RUN_ATTEMPT === "1", p3SequenceError);
	const parent = JSON.parse(reader.read(id, "preview-parent-source-1", "preview-parent-source.json"));
	assert(parent.parentRunId === id && parent.parentAttempt === 1 && parent.mainSha === env.GITHUB_SHA &&
		parent.slot === "p3" && parent.previewSlot === "p3" && parent.sourceSha === source.sha &&
		parent.branchSha256 === p3Branch && parent.prepareRunId === source.releaseRun &&
		parent.browserDeclarationSha256 === p3Declaration && p3SequenceStages.includes(parent.p3Stage), p3SequenceError);
	return parent.p3Stage !== "install";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const repo = process.env.GITHUB_REPOSITORY;
	const release = JSON.parse(Buffer.from(process.env.CANDIDATE_RELEASE, "base64").toString("utf8"));
	const candidate = releaseInputs(release, process.env.RELEASE_TARGET, repo);
	const output = join(process.env.RUNNER_TEMP, "release-candidate.json");
	try {
		candidate.prGate = mergedPull(candidate.sourceSha, repo);
		const reader = previewArtifactReader(process.env, process.env.GH_TOKEN);
		candidate.dailyGate = requireDaily(candidate.sourceSha, repo, {
			reader, reuseOnly: reuseP3Admission(release, process.env, reader),
		});
		candidate.status = "queued";
	} catch (error) {
		candidate.status = "failed";
		throw error;
	} finally {
		candidate.writerRun = Number(process.env.GITHUB_RUN_ID);
		candidate.writerAttempt = Number(process.env.GITHUB_RUN_ATTEMPT);
		writeFileSync(output, JSON.stringify(candidate, null, 2));
	}
}
