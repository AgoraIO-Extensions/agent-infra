import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./image-manifest.mjs";
import { assertSourceOnMain, validatePreviewRun } from "./image-mirror.ts";

const repo = "AgoraIO-Extensions/agent-infra";
const workflow = "prepare-preview-images.yml";
const sha40 = /^[a-f0-9]{40}$/u;
const receiptLimit = 64 * 1024;

type Run = { id: number; run_attempt: number; name: string; head_sha: string; run_started_at: string };
type Step = { name: string; status: string; conclusion: string | null };
type Job = Step & {
	run_id: number; run_attempt: number; head_sha: string; started_at: string; completed_at: string; steps: Step[];
};
const positiveInteger = (n: number) => Number.isSafeInteger(n) && n > 0;
const succeeded = (item: Step) => item.status === "completed" && item.conclusion === "success";

function successfulJob(jobs: Job[], run: Run, name: string, step: string) {
	const matches = jobs.filter((job) => job.name === name).sort((a, b) => a.run_attempt - b.run_attempt);
	if (matches.some((job, i) => job.run_id !== run.id || job.head_sha !== run.head_sha ||
		!positiveInteger(job.run_attempt) || job.run_attempt > run.run_attempt || job.run_attempt === matches[i - 1]?.run_attempt)) return;
	const last = matches.at(-1);
	if (!last || !succeeded(last) || !(Date.parse(last.started_at) <= Date.parse(last.completed_at))) return;
	// A partial rerun can repeat a successful job with its original execution times.
	const original = matches.find((job) => job.started_at === last.started_at && job.completed_at === last.completed_at);
	if (original && succeeded(original) && original.steps.some((s) => s.name === step && succeeded(s))) return original;
}

type Api = (path: string, flags?: string[], maxBuffer?: number) => Buffer;
type Image = { name: string; sourceSha: string; repository: string };

function readPublishedDigest(api: Api, work: string, toolPath: string | undefined, runId: number, attempt: number,
	image: Image) {
	const name = `preview-${image.name}-${image.sourceSha}-${attempt}`;
	const { artifacts } = JSON.parse(api(`actions/runs/${runId}/artifacts?name=${name}&per_page=2`).toString());
	const [artifact] = artifacts;
	if (artifacts.length !== 1 || artifact.name !== name || artifact.expired !== false || !positiveInteger(artifact.id) ||
		(artifact.workflow_run && artifact.workflow_run.id !== runId) ||
		!positiveInteger(artifact.size_in_bytes) || artifact.size_in_bytes > receiptLimit) return;
	const zip = api(`actions/artifacts/${artifact.id}/zip`, [], receiptLimit);
	if (`sha256:${sha256(zip)}` !== artifact.digest) return;
	const file = join(work, "receipt.zip");
	writeFileSync(file, zip);
	const row = JSON.parse(execFileSync("unzip", ["-p", file, "preview-image.json"], {
		env: { PATH: toolPath }, timeout: 10_000, maxBuffer: receiptLimit, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
	}));
	if (row.status === "published" && row.name === image.name && row.sourceSha === image.sourceSha &&
		typeof row.digest === "string" && /^sha256:[a-f0-9]{64}$/u.test(row.digest) && row.source === image.repository + "@" + row.digest)
		return row.digest;
}

export function priorPublishedDigest(env: NodeJS.ProcessEnv, work: string, image: Image): string | undefined {
	const mainSha = env.GITHUB_SHA ?? "";
	if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_REF_PROTECTED !== "true" ||
		env.GITHUB_EVENT_NAME !== "workflow_dispatch" || !sha40.test(mainSha) || !env.GITHUB_RUN_ID ||
		env.GITHUB_WORKFLOW_REF !== `${repo}/.github/workflows/${workflow}@refs/heads/main`) return;

	const api: Api = (path, flags = [], maxBuffer = 16 * 1024 * 1024) =>
		execFileSync("gh", ["api", ...flags, `repos/${repo}/${path}`], {
			env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GHCR_TOKEN, GH_HOST: "github.com" },
			timeout: 60_000, maxBuffer, stdio: ["ignore", "pipe", "pipe"],
		});
	function list<T>(path: string, field: string): T[] {
		const pages = JSON.parse(api(path, ["--paginate", "--slurp"]).toString());
		const rows = pages.flatMap((page: Record<string, T[]>) => page[field]);
		if (field === "jobs" && !pages.every((page: { total_count: number }) => page.total_count === rows.length))
			throw new Error("PREVIEW_IMAGE_JOB_HISTORY_INCOMPLETE");
		return rows;
	}
	try {
		const runs = list<Run>(`actions/workflows/${workflow}/runs?branch=main&event=workflow_dispatch&status=success&head_sha=${mainSha}&per_page=100`, "workflow_runs");
		if (!runs.length) return;
		const ref = JSON.parse(api("git/ref/heads/main").toString());
		if (ref.ref !== "refs/heads/main" || ref.object?.type !== "commit" || !sha40.test(ref.object.sha)) return;
		if (ref.object.sha !== mainSha) assertSourceOnMain(JSON.parse(api(`compare/${mainSha}...${ref.object.sha}?per_page=1`).toString()));

		for (const run of runs) {
			try {
				if (!positiveInteger(run.id) || !positiveInteger(run.run_attempt) || String(run.id) === env.GITHUB_RUN_ID ||
					run.name !== "Prepare preview images" || validatePreviewRun(run, String(run.id), String(run.run_attempt)) !== mainSha) continue;
				const path = `actions/runs/${run.id}`;
				const jobs = list<Job>(path + "/jobs?filter=all&per_page=100", "jobs");
				const plan = successfulJob(jobs, run, "plan", "Require protected main");
				const build = successfulJob(jobs, run, `build (${image.name})`, "Upload digest receipt");
				if (!plan || !build || plan.run_attempt > build.run_attempt || Date.parse(plan.completed_at) > Date.parse(build.started_at)) continue;
				const attempt = build.run_attempt === run.run_attempt ? run : JSON.parse(api(`${path}/attempts/${build.run_attempt}`).toString());
				if (attempt.id !== run.id || attempt.run_attempt !== build.run_attempt || attempt.head_sha !== mainSha ||
					!(Date.parse(attempt.run_started_at) <= Date.parse(build.started_at))) continue;
				const digest = readPublishedDigest(api, work, env.PATH, run.id, build.run_attempt, image);
				if (digest) return digest;
			} catch {
				// A run without readable, trusted build evidence cannot authorize reuse.
			}
		}
	} catch {
		console.warn("PREVIEW_IMAGE_EVIDENCE_UNAVAILABLE");
	}
}
