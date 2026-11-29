import { assertSourceOnMain, previewAttemptJobs, validateCompletedPreviewRun } from "./image-mirror.ts";
import { previewArtifactReader } from "./preview-artifact.ts";

const repo = "AgoraIO-Extensions/agent-infra";
const workflow = "prepare-preview-images.yml";
const sha40 = /^[a-f0-9]{40}$/u;

type Run = { id: number; run_attempt: number; head_sha: string; run_started_at: string };
type Step = { name: string; status: string; conclusion: string | null };
type Job = ReturnType<typeof previewAttemptJobs>[number];
const positiveInteger = (n: number) => Number.isSafeInteger(n) && n > 0;
const succeeded = (item: Step) => item.status === "completed" && item.conclusion === "success";

function successfulJob(jobs: Job[], run: Run, name: string, step: string) {
	const matches = jobs.filter((job) => job.name === name).sort((a, b) => a.run_attempt - b.run_attempt);
	if (matches.some((job, i) => job.run_id !== run.id || job.head_sha !== run.head_sha ||
		!positiveInteger(job.run_attempt) || job.run_attempt > run.run_attempt || job.run_attempt === matches[i - 1]?.run_attempt)) return;
	const last = matches.at(-1);
	if (!last || !succeeded(last) || !(Date.parse(last.started_at) <= Date.parse(last.completed_at ?? ""))) return;
	// A partial rerun can repeat a successful job with its original execution times.
	const original = matches.find((job) => job.started_at === last.started_at && job.completed_at === last.completed_at);
	if (original && succeeded(original) && original.steps?.some((s) => s.name === step && succeeded(s))) return original;
}

type Image = { name: string; sourceSha: string; repository: string; browserDeclarationSha256?: string };

function readPublishedDigest(read: ReturnType<typeof previewArtifactReader>["read"], runId: number, attempt: number, image: Image) {
	const name = `preview-${image.name}-${image.sourceSha}-${attempt}`;
	const receipt = read(runId, name, "preview-image.json");
	if (receipt === undefined) return;
	const row = JSON.parse(receipt);
	if (row.status === "published" && row.name === image.name && row.browserDeclarationSha256 === image.browserDeclarationSha256 && row.sourceSha === image.sourceSha &&
		typeof row.digest === "string" && /^sha256:[a-f0-9]{64}$/u.test(row.digest) && row.source === image.repository + "@" + row.digest)
		return row.digest;
}

export function priorPublishedDigest(env: NodeJS.ProcessEnv, work: string, image: Image, registryDigest: string): string | undefined {
	const mainSha = env.GITHUB_SHA ?? "";
	if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_REF_PROTECTED !== "true" ||
		env.GITHUB_EVENT_NAME !== "workflow_dispatch" || !sha40.test(mainSha) || !env.GITHUB_RUN_ID ||
		env.GITHUB_WORKFLOW_REF !== `${repo}/.github/workflows/${workflow}@refs/heads/main`) return;

	const { json, read } = previewArtifactReader(env, env.GHCR_TOKEN, work);
	try {
		const pages = json(`actions/workflows/${workflow}/runs?branch=main&event=workflow_dispatch&status=completed&head_sha=${mainSha}&per_page=100`, true);
		const runs: Run[] = pages.flatMap((page: { workflow_runs: Run[] }) => page.workflow_runs);
		if (!runs.length) return;
		const ref = json("git/ref/heads/main");
		if (ref.ref !== "refs/heads/main" || ref.object?.type !== "commit" || !sha40.test(ref.object.sha)) return;
		if (ref.object.sha !== mainSha) assertSourceOnMain(json(`compare/${mainSha}...${ref.object.sha}?per_page=1`));

		for (const run of runs) {
			try {
				if (!positiveInteger(run.id) || !positiveInteger(run.run_attempt) || String(run.id) === env.GITHUB_RUN_ID ||
					validateCompletedPreviewRun(run, String(run.id), String(run.run_attempt)) !== mainSha) continue;
				const path = `actions/runs/${run.id}`;
				const jobs: Job[] = [];
				for (let attempt = 1; attempt <= run.run_attempt; attempt++) jobs.push(...previewAttemptJobs(run.id, attempt, json));
				const plan = successfulJob(jobs, run, "plan", "Require protected main");
				const build = successfulJob(jobs, run, `build (${image.name})`, "Upload digest receipt");
				if (!plan || !build || plan.run_attempt > build.run_attempt || Date.parse(plan.completed_at ?? "") > Date.parse(build.started_at)) continue;
				const attempt = build.run_attempt === run.run_attempt ? run : json(`${path}/attempts/${build.run_attempt}`);
				if (attempt.id !== run.id || attempt.run_attempt !== build.run_attempt || attempt.head_sha !== mainSha ||
					!(Date.parse(attempt.run_started_at) <= Date.parse(build.started_at))) continue;
				const digest = readPublishedDigest(read, run.id, build.run_attempt, image);
				if (digest === registryDigest) return digest;
			} catch {
				// A run without readable, trusted build evidence cannot authorize reuse.
			}
		}
	} catch {
		console.warn("PREVIEW_IMAGE_EVIDENCE_UNAVAILABLE");
	}
}
