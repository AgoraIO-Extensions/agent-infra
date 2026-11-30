import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { previewArtifactReader } from "./preview-artifact.ts";
import { github, inspectPull } from "./pr-gate-receipt.mjs";

const sha40 = /^[a-f0-9]{40}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const dailyFile = ".github/workflows/daily-gate.yml";

export function releaseInputs(release, target, repo) {
	assert(/^(production|p[1-5])$/.test(target), "Unknown release target");
	const sha = release?.source?.sha;
	assert(sha40.test(sha) && release.source.repository === repo, "Invalid release source");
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

function requireDaily(sha, repo) {
	const definition = github("actions/workflows/daily-gate.yml");
	assert.equal(definition.path, dailyFile);
	const runs = github(`actions/workflows/${definition.id}/runs?branch=main&per_page=100`).workflow_runs;
	const run = runs.find(item => matchesDaily(item, sha, repo));
	const reader = previewArtifactReader(process.env, process.env.GH_TOKEN);
	const artifactFor = item => {
		const name = `daily-gate-${sha}-${item.run_attempt}`;
		return github(`actions/runs/${item.id}/artifacts?name=${name}&per_page=2`).artifacts.find(a => a.name === name && !a.expired);
	};
	const receiptFor = item => reader.read(item.id, `daily-gate-${sha}-${item.run_attempt}`, "daily.json");
	// Expired receipts and cancelled attempts can be regenerated for the same SHA.
	let id = run?.id;
	if (run?.status === "completed" && (run.conclusion === "cancelled" || run.conclusion === "timed_out" ||
		(run.conclusion === "success" && !artifactFor(run)))) id = undefined;
	if (!id) {
		// GitHub returns the new run ID, so another slot's dispatch cannot be mistaken for ours.
		const result = github(`actions/workflows/${definition.id}/dispatches`, ["-H", "X-GitHub-Api-Version: 2026-03-10", "-f", "ref=main", "-f", "inputs[source_sha]=" + sha]);
		id = result.workflow_run_id;
	}
	assert(Number.isSafeInteger(id) && id > 0, "Daily Gate run ID unavailable");
	if (id !== run?.id || run?.status !== "completed") execFileSync("gh", ["run", "watch", String(id), "--repo", repo, "--interval", "45"], { stdio: "inherit" });
	const finished = github("actions/runs/" + id);
	assert(finished.workflow_id === definition.id && matchesDaily(finished, sha, repo) && finished.status === "completed" && finished.conclusion === "success", "Daily Gate has not passed on this source: " + id);
	const artifact = artifactFor(finished);
	assert(artifact, "Daily Gate exact-source receipt missing: " + id);
	const receipt = JSON.parse(receiptFor(finished));
	assert(receipt.sourceSha === sha && receipt.validatorSha === finished.head_sha && receipt.result === "success" &&
		receipt.run === String(id) && receipt.attempt === String(finished.run_attempt), "Daily Gate receipt binding mismatch");
	return { run: id, attempt: finished.run_attempt, artifact: artifact.id, validatorSha: finished.head_sha };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const repo = process.env.GITHUB_REPOSITORY;
	const release = JSON.parse(Buffer.from(process.env.CANDIDATE_RELEASE, "base64").toString("utf8"));
	const candidate = releaseInputs(release, process.env.RELEASE_TARGET, repo);
	const output = join(process.env.RUNNER_TEMP, "release-candidate.json");
	try {
		candidate.prGate = mergedPull(candidate.sourceSha, repo);
		candidate.dailyGate = requireDaily(candidate.sourceSha, repo);
		candidate.status = "running";
	} catch (error) {
		candidate.status = "failed";
		throw error;
	} finally {
		candidate.writerRun = Number(process.env.GITHUB_RUN_ID);
		candidate.writerAttempt = Number(process.env.GITHUB_RUN_ATTEMPT);
		writeFileSync(output, JSON.stringify(candidate, null, 2));
	}
}
