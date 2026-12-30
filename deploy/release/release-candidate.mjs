import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { p3Application, p3Branch, p3Declaration, p3SequenceError, p3SequenceRequest, p3SequenceStages } from "../ack/preview-p3-sequence.ts";
import { firstCandidateWindow } from "../ack/preview-p3-scope.ts";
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

function dailyRuns(definition, api, pinned = false) {
	const response = api("actions/workflows/" + definition.id + "/runs?branch=main&per_page=100");
	assert(Array.isArray(response?.workflow_runs), "Daily Gate run listing unavailable");
	if (pinned) {
		const rows = response.workflow_runs;
		assert(Number.isSafeInteger(response.total_count) && rows.length === Math.min(100, response.total_count) &&
			new Set(rows.map(row => row.id)).size === rows.length, p3SequenceError);
	}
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
	const pinned = options.firstDaily;
	if (pinned) assert(options.reuseOnly && Number.isSafeInteger(definition.id) && definition.id > 0, p3SequenceError);
	const runs = dailyRuns(definition, api, !!pinned);
	if (options.reuseOnly) assert(runs.length <= 100, "Daily Gate invalid first page");
	const artifactFor = item => {
		const name = `daily-gate-${sha}-${item.run_attempt}`;
		const page = api("actions/runs/" + item.id + "/artifacts?name=" + name + "&per_page=2");
		if (pinned) {
			assert(page.total_count === page.artifacts.length && page.total_count <= 1, p3SequenceError);
			if (page.artifacts.length) assert(page.artifacts[0].name === name && page.artifacts[0].workflow_run.id === item.id, p3SequenceError);
			if (item.id === pinned.run) {
				const [exact] = page.artifacts;
				assert(exact?.expired === false && exact.id === pinned.artifact && exact.digest === pinned.digest &&
					exact.workflow_run.head_sha === pinned.validatorSha, p3SequenceError);
			}
		}
		return page.artifacts.find(a => a.name === name && !a.expired);
	};
	const run = latestSuccessfulDailyRun(runs, sha, repo, artifactFor) ?? latestDailyRun(runs, sha, repo);
	if (pinned) assert(run?.id === pinned.run && run.run_attempt === pinned.attempt && run.head_sha === pinned.validatorSha &&
		run.event === "workflow_dispatch" && run.status === "completed" && run.conclusion === "success", p3SequenceError);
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
	if (pinned) assert(finished.event === "workflow_dispatch" && artifact.expired === false &&
		artifact.id === pinned.artifact && artifact.digest === pinned.digest, p3SequenceError);
	const verified = options.reuseOnly && reader.readVerified(id, artifact.name, "daily.json");
	if (options.reuseOnly) assert(verified && artifact.id === verified.id && artifact.digest === verified.digest,
		"Daily Gate artifact changed during reuse");
	const receipt = JSON.parse(verified ? verified.text : receiptFor(finished));
	assert(receipt.sourceSha === sha && receipt.validatorSha === finished.head_sha && receipt.result === "success" &&
		receipt.run === String(id) && receipt.attempt === String(finished.run_attempt), "Daily Gate receipt binding mismatch");
	return { run: id, attempt: finished.run_attempt, artifact: artifact.id, validatorSha: finished.head_sha,
		...(pinned && { digest: verified.digest }) };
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
	// A missing protected projection cannot silently fall through to dispatch.
	assert(!Object.hasOwn(parent, "firstCandidate") && parent.previousRun !== 51381248649, p3SequenceError);
	return parent.p3Stage !== "install";
}

// Every read, including paginated PR checks and extraction of each archive,
// is bounded by the same native Prepare finish, never by time since dequeue.
function candidateReader(env) {
	let end = performance.now() + 30 * 60_000;
	let until = Infinity;
	const limit = deadline => {
		until = Math.min(until, deadline);
		end = Math.min(end, performance.now() + until - Date.now());
	};
	const remaining = () => Math.floor(Math.min(end - performance.now(), until - Date.now()));
	const timeout = cap => {
		const ms = Math.min(cap, remaining());
		assert(ms > 0, p3SequenceError);
		return ms;
	};
	const reader = previewArtifactReader(env, env.GH_TOKEN, env.RUNNER_TEMP, timeout);
	const api = (route, flags = []) => {
		const endpoint = route === "graphql" ? route : "repos/" + env.GITHUB_REPOSITORY + "/" + route;
		const parentJobs = route.startsWith("actions/runs/" + env.GITHUB_RUN_ID + "/attempts/1/jobs?");
		const text = execFileSync("gh", ["api", "--hostname", "github.com", ...flags, endpoint], {
			env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN }, encoding: "utf8",
			timeout: timeout(parentJobs ? 5000 : 60_000), killSignal: "SIGKILL",
			maxBuffer: parentJobs ? 512 * 1024 : 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
		});
		assert(remaining() > 0, p3SequenceError);
		return JSON.parse(text);
	};
	return { reader, api, remaining, limit, deadline: () => until };
}

export function firstP3Candidate(release, env, { reader, api, remaining, limit }, confirm = false) {
	const repo = env.GITHUB_REPOSITORY;
	const id = Number(env.GITHUB_RUN_ID);
	const source = release.source;
	assert(repo === "AgoraIO-Extensions/agent-infra" && env.RELEASE_TARGET === "p3" &&
		env.FIRST_INSTALL === "true" && /^[1-9]\d* sha256:[a-f0-9]{64}$/u.test(env.FIRST_DAILY) &&
		Number.isSafeInteger(id) && id > 51381248649 && env.GITHUB_RUN_ATTEMPT === "1" &&
		source.sha === p3Application && source.branchSha256 === p3Branch &&
		p3SequenceRequest(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).inputs, env.GITHUB_RUN_ATTEMPT), p3SequenceError);
	const window = firstCandidateWindow(env, api, remaining, limit);
	const parent = JSON.parse(reader.read(id, "preview-parent-source-1", "preview-parent-source.json"));
	const frozen = parent.firstCandidate;
	assert(isDeepStrictEqual(frozen, window.expected) && parent.parentRunId === id && parent.parentAttempt === 1 && parent.mainSha === env.GITHUB_SHA &&
		parent.slot === "p3" && parent.previewSlot === "p3" && parent.sourceSha === source.sha &&
		parent.branchSha256 === p3Branch && parent.browserDeclarationSha256 === p3Declaration &&
		parent.p3Stage === "install" && parent.previousRun === 51381248649 &&
		parent.prepareRunId === source.releaseRun && parent.prepareAttempt === source.attempt &&
		parent.prepareHeadSha === env.GITHUB_SHA && (parent.prepareOrigin === "reused" ||
			(parent.prepareOrigin === "dispatched" && parent.prepareAttempt === 1)), p3SequenceError);
	const { daily } = window.expected;
	assert(env.FIRST_DAILY === daily.artifact + " " + daily.digest && remaining() > 0, p3SequenceError);
	const child = api("actions/runs/" + source.releaseRun);
	assert(Number.isSafeInteger(child.id) && child.id > 0 && child.id === source.releaseRun &&
		Number.isSafeInteger(child.run_attempt) && child.run_attempt > 0 && child.run_attempt === source.attempt &&
		child.repository.full_name === repo && child.head_repository.full_name === repo && child.head_branch === "main" &&
		child.head_sha === env.GITHUB_SHA && child.event === "workflow_dispatch" && child.display_title === "preview-images | p3" &&
		child.path === ".github/workflows/prepare-preview-images.yml" && child.status === "completed" && child.conclusion === "success",
		p3SequenceError);
	assert(isDeepStrictEqual(JSON.parse(reader.read(id, "preview-release-1", "preview-release.json")), release), p3SequenceError);
	assert(remaining() > 0 && Date.now() < window.deadline, p3SequenceError);
	const candidate = releaseInputs(release, env.RELEASE_TARGET, repo);
	candidate.prGate = mergedPull(candidate.sourceSha, repo, api);
	assert(candidate.prGate.pull === 6043 && Number.isSafeInteger(candidate.prGate.job) && candidate.prGate.job > 0, p3SequenceError);
	candidate.dailyGate = requireDaily(candidate.sourceSha, repo, { reader, api, reuseOnly: true, firstDaily: daily });
	assert(isDeepStrictEqual(candidate.dailyGate, daily), p3SequenceError);
	Object.assign(candidate, { status: "queued", writerRun: id, writerAttempt: 1 });
	if (confirm) {
		const uploaded = reader.readVerified(id, "release-candidate-p3-1", "release-candidate.json");
		assert(uploaded && Number.isSafeInteger(uploaded.id) && uploaded.id > 0 &&
			String(uploaded.id) === env.UPLOADED_CANDIDATE_ID && uploaded.run?.id === id &&
			uploaded.run.head_sha === env.GITHUB_SHA && digest.test(uploaded.digest) &&
			uploaded.digest === "sha256:" + env.UPLOADED_CANDIDATE_DIGEST?.replace(/^sha256:/u, "") &&
			uploaded.text === JSON.stringify(candidate, null, 2), p3SequenceError);
	}
	assert(remaining() > 0 && Date.now() < window.deadline, p3SequenceError);
	return candidate;
}

// The protected precheck selects the stage independently of the Daily
// projection. A missing or contradictory projection must fail this job,
// including before the ordinary failure receipt and unconditional upload.
export function runReleaseAdmission(release, env, operation, client) {
	const repo = env.GITHUB_REPOSITORY;
	const output = join(env.RUNNER_TEMP, "release-candidate.json");
	const first = env.FIRST_INSTALL === "true";
	const preview = env.GITHUB_WORKFLOW_REF === repo + "/.github/workflows/deploy-preview.yml@refs/heads/main";
	const sequence = (first || env.RELEASE_TARGET === "p3" || preview) &&
		p3SequenceRequest(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).inputs, env.GITHUB_RUN_ATTEMPT);
	if (sequence) assert(preview && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" &&
		env.RELEASE_TARGET === "p3", p3SequenceError);
	if (first) {
		assert(sequence && env.RELEASE_TARGET === "p3" && env.FIRST_DAILY, p3SequenceError);
		if (operation === "upload") {
			// This step has no token. Both inputs are outputs of the immediately
			// preceding successful step, on this runner and in this attempt.
			const before = Number(env.FIRST_UPLOAD_BEFORE);
			const result = JSON.parse(readFileSync(output, "utf8"));
			assert(result.status === "queued" && result.target === "p3" && result.sourceSha === p3Application &&
				String(result.writerRun) === env.GITHUB_RUN_ID && result.writerAttempt === 1 &&
				result.dailyGate.artifact + " " + result.dailyGate.digest === env.FIRST_DAILY &&
				Number.isSafeInteger(before) && String(before) === env.FIRST_UPLOAD_BEFORE && Date.now() < before, p3SequenceError);
			return;
		}
		assert(operation === undefined || operation === "confirm", p3SequenceError);
		const access = client ?? candidateReader(env);
		const candidate = firstP3Candidate(release, env, access, operation === "confirm");
		if (operation === "confirm") return;
		const deadline = access.deadline();
		assert(Number.isSafeInteger(deadline) && access.remaining() > 0 && Date.now() < deadline, p3SequenceError);
		writeFileSync(output, JSON.stringify(candidate, null, 2), { flag: "wx", mode: 0o600 });
		assert(access.remaining() > 0 && Date.now() < deadline, p3SequenceError);
		writeFileSync(env.GITHUB_OUTPUT, "first_upload_before=" + deadline + "\n", { flag: "a" });
		return;
	}

	assert(!operation && !env.FIRST_DAILY, p3SequenceError);
	const candidate = releaseInputs(release, env.RELEASE_TARGET, repo);
	// Before any ordinary work, authenticate the stage even if both workflow
	// projections disappeared. reuseP3Admission rejects the reserved parent.
	if (sequence) assert(env.FIRST_INSTALL === "false" &&
		candidate.sourceSha === p3Application && release.source.branchSha256 === p3Branch, p3SequenceError);
	const parentReader = sequence ? client?.reader ?? previewArtifactReader(env, env.GH_TOKEN) : undefined;
	const reuseOnly = sequence && reuseP3Admission(release, env, parentReader);
	if (env.RELEASE_TARGET === "p3") writeFileSync(env.GITHUB_OUTPUT, "ordinary=true\n", { flag: "a" });
	try {
		candidate.prGate = mergedPull(candidate.sourceSha, repo);
		const reader = parentReader ?? previewArtifactReader(env, env.GH_TOKEN);
		candidate.dailyGate = requireDaily(candidate.sourceSha, repo, { reader, reuseOnly });
		candidate.status = "queued";
	} catch (error) {
		candidate.status = "failed";
		throw error;
	} finally {
		candidate.writerRun = Number(env.GITHUB_RUN_ID);
		candidate.writerAttempt = Number(env.GITHUB_RUN_ATTEMPT);
		writeFileSync(output, JSON.stringify(candidate, null, 2));
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const release = JSON.parse(Buffer.from(process.env.CANDIDATE_RELEASE, "base64").toString("utf8"));
	runReleaseAdmission(release, process.env, process.argv[2]);
}
