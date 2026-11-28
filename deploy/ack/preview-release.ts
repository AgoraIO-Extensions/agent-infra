import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { assertSourceOnMain, planFromRun, previewAttemptJobs, type MirrorPlan, type MirrorReceipt } from "../release/image-mirror.ts";
import { main as planSource } from "./preview-source.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const prefix = "ghcr.io/agoraio-extensions/agent-infra/";
const sha40 = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const receiptLimit = 64 * 1024;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const manifestKeys = {
	"platform-amd64": { web: "web", platformApi: "platform-api", platformWorker: "platform-worker", enterpriseDirectorySync: "enterprise-directory-sync" },
	"runtime-host": { runtimeHost: "agent-runtime-host", customBase: "custom-agent-base" },
	"templates-amd64": { codex: "agent-runtime-codex", claude: "agent-runtime-claude", opencode: "agent-runtime-opencode", pi: "agent-runtime-pi" },
};

type Run = {
	id: number; workflow_id: number; path: string; event: string; display_title: string;
	repository: { full_name: string }; head_repository: { full_name: string }; head_branch: string; head_sha: string;
	run_attempt: number; status: string; conclusion: string | null; created_at: string; run_started_at: string;
};
type Artifact = { id: number; name: string; size_in_bytes: number; expired: boolean; digest: string; workflow_run?: { id: number } };
type Actions = {
	api(path: string, paginate?: boolean, body?: object): any;
	read(artifact: Artifact, file: string): string;
};

function github(env: NodeJS.ProcessEnv): Actions {
	const gh = (path: string, flags: string[], input?: string, maxBuffer = 16 * 1024 * 1024) =>
		execFileSync("gh", ["api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2026-03-10", ...flags, `repos/${repository}/${path}`], {
			input, env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN }, timeout: 60_000, maxBuffer, stdio: ["pipe", "pipe", "pipe"],
		});
	return {
		api(path, paginate, body) {
			const flags = body ? ["--method", "POST", "--input", "-"] : paginate ? ["--paginate", "--slurp"] : [];
			return JSON.parse(gh(path, flags, JSON.stringify(body)).toString());
		},
		read(artifact, file) {
			const zip = gh(`actions/artifacts/${artifact.id}/zip`, [], undefined, receiptLimit);
			assert(`sha256:${createHash("sha256").update(zip).digest("hex")}` === artifact.digest, "PREVIEW_ARTIFACT_DIGEST_INVALID");
			const dir = mkdtempSync(join(env.RUNNER_TEMP!, "preview-receipt-"));
			try {
				const path = join(dir, "receipt.zip");
				writeFileSync(path, zip, { mode: 0o600 });
				const unzip = (...args: string[]) => execFileSync("unzip", args, {
					env: { PATH: env.PATH }, encoding: "utf8", timeout: 10_000, maxBuffer: receiptLimit, stdio: ["ignore", "pipe", "pipe"],
				});
				assert(unzip("-Z1", path) === file + "\n", "PREVIEW_ARTIFACT_INVALID");
				return unzip("-p", path, file);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	};
}

function workflow(actions: Actions, file: string, name: string, event: string, title: string) {
	const result = actions.api("actions/workflows/" + file);
	const path = ".github/workflows/" + file;
	assert(positive(result.id) && result.path === path && result.name === name, "PREVIEW_WORKFLOW_UNTRUSTED");
	return { id: result.id, path, event, title };
}
type Workflow = ReturnType<typeof workflow>;

function trusted(run: Run, definition: Workflow) {
	return run && positive(run.id) && positive(run.run_attempt) && run.workflow_id === definition.id &&
		[definition.path, definition.path + "@main", definition.path + "@refs/heads/main"].includes(run.path) &&
		run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
		run.head_branch === "main" && typeof run.head_sha === "string" && sha40.test(run.head_sha) &&
		run.event === definition.event && run.display_title === definition.title;
}

function artifacts(actions: Actions, run: Run): Artifact[] {
	const pages = actions.api(`actions/runs/${run.id}/artifacts?per_page=100`, true);
	return pages.flatMap((page: { artifacts: Artifact[] }) => page.artifacts);
}

function readReceipt(actions: Actions, run: Run, listed: Artifact[], name: string, file: string) {
	const matches = listed.filter((item) => item.name === name);
	const artifact = matches[0];
	assert(matches.length === 1 && artifact && positive(artifact.id) && artifact.expired === false &&
		positive(artifact.size_in_bytes) && artifact.size_in_bytes <= receiptLimit &&
		typeof artifact.digest === "string" && digest.test(artifact.digest) &&
		(!artifact.workflow_run || artifact.workflow_run.id === run.id), "PREVIEW_ARTIFACT_INVALID");
	return actions.read(artifact, file);
}

function reusable(actions: Actions, definition: Workflow, mainSha: string, sourceSha: string) {
	const pages = actions.api(`actions/workflows/${definition.id}/runs?event=workflow_dispatch&branch=main&head_sha=${mainSha}&per_page=100`, true);
	const runs: Run[] = pages.flatMap((page: { workflow_runs: Run[] }) => page.workflow_runs);
	let awaitingSource = false;
	for (const run of runs) {
		if (!trusted(run, definition) || run.head_sha !== mainSha || (run.status === "completed" && run.conclusion !== "success")) continue;
		const listed = artifacts(actions, run);
		// The title is constant. Only a source receipt can identify an in-flight dispatch's inputs.
		const hint = listed.find((item) => /^preview-source-[1-9]\d*$/u.test(item.name) && !item.expired);
		if (!hint) {
			if (run.status !== "completed") awaitingSource = true;
			continue;
		}
		const source = JSON.parse(readReceipt(actions, run, listed, hint.name, "preview-source.json"));
		if (source.slot === "p1" && source.mainSha === mainSha && source.sourceSha === sourceSha) return run.id;
	}
	return awaitingSource ? undefined : null;
}

async function prepareId(actions: Actions, workflow: Workflow, env: NodeJS.ProcessEnv, branch: string, sha: string, wait: Wait) {
	const checkpoint = join(env.RUNNER_TEMP!, `preview-prepare-${env.GITHUB_RUN_ID}.json`);
	if (existsSync(checkpoint)) {
		const { id } = JSON.parse(readFileSync(checkpoint, "utf8") || "{}");
		assert(positive(id), "PREVIEW_DISPATCH_UNCONFIRMED");
		return id;
	}
	const existing = await poll(() => reusable(actions, workflow, env.GITHUB_SHA!, sha), wait);
	// Reserve before POST. A timeout or an invalid response must never cause a second dispatch.
	writeFileSync(checkpoint, "", { flag: "wx", mode: 0o600 });
	const id = existing ?? actions.api(`actions/workflows/${workflow.id}/dispatches`, false,
		{ ref: "main", inputs: { branch, source_sha: sha } }).workflow_run_id;
	assert(positive(id), "PREVIEW_DISPATCH_UNCONFIRMED");
	writeFileSync(checkpoint, JSON.stringify({ id }));
	return id;
}

function completed(run: Run) {
	if (run.status === "completed") {
		assert(run.conclusion === "success", "PREVIEW_CHILD_FAILED");
		return true;
	}
	assert(["requested", "queued", "pending", "waiting", "in_progress"].includes(run.status) && run.conclusion == null, "PREVIEW_CHILD_INVALID");
	return false;
}

type Wait = () => Promise<void>;
async function poll<T>(read: () => T | undefined, wait: Wait): Promise<T> {
	for (let i = 0; i < 200; i++) {
		const value = read();
		if (value !== undefined) return value;
		if (i < 199) await wait();
	}
	throw new Error("PREVIEW_CHILD_TIMEOUT");
}

function mirrorProducer(actions: Actions, run: Run, definition: Workflow, prepare: Run) {
	let inherited: { started_at: string; completed_at: string | null } | undefined;
	for (let attempt = run.run_attempt; attempt >= 1; attempt--) {
		const path = `actions/runs/${run.id}/attempts/${attempt}`;
		const metadata: Run = actions.api(path);
		assert(trusted(metadata, definition) && metadata.id === run.id && metadata.run_attempt === attempt &&
			metadata.head_sha === run.head_sha && metadata.created_at === run.created_at && metadata.status === "completed" &&
			(attempt !== run.run_attempt || metadata.conclusion === run.conclusion), "PREVIEW_MIRROR_UNTRUSTED");
		const attemptJobs = previewAttemptJobs(run.id, attempt, actions.api);
		const jobs = attemptJobs.filter((job) => job.name.startsWith("mirror preview "));
		if (!jobs.length) continue;
		const job = jobs[0];
		assert(jobs.length === 1 && job && positive(job.id) && job.head_sha === run.head_sha, "PREVIEW_MIRROR_JOB_INVALID");
		const bound = /^mirror preview ([1-9]\d*) attempt ([1-9]\d*)$/u.exec(job.name);
		assert(bound && bound[1] === String(prepare.id), "PREVIEW_MIRROR_JOB_INVALID");
		// Even failed/skipped jobs identify the completion event that scheduled them.
		if (bound[2] !== String(prepare.run_attempt)) {
			assert(!inherited && Number(bound[2]) < prepare.run_attempt, "PREVIEW_MIRROR_JOB_INVALID");
			return;
		}
		completed(run);
		assert(job.status === "completed" &&
			job.conclusion === "success" && job.steps?.some((step) => step.name === "Upload mirror receipt" &&
				step.status === "completed" && step.conclusion === "success"), "PREVIEW_MIRROR_JOB_INVALID");
		const start = Date.parse(job.started_at);
		const end = Date.parse(job.completed_at ?? "");
		const attemptStart = Date.parse(metadata.run_started_at);
		assert(Date.parse(metadata.created_at) <= attemptStart && start <= end &&
			(!inherited || (job.started_at === inherited.started_at && job.completed_at === inherited.completed_at)), "PREVIEW_MIRROR_JOB_INVALID");
		if (start >= attemptStart) return attempt;
		assert(end <= attemptStart, "PREVIEW_MIRROR_JOB_INVALID");
		inherited = job;
	}
	throw new Error("PREVIEW_MIRROR_JOB_INVALID");
}

function deploymentRelease(branch: string, sha: string, prepare: Run, plan: MirrorPlan, receipt: MirrorReceipt) {
	assert(plan.status === "planned" && plan.sourceSha === sha && plan.images.length === 10, "PREVIEW_PLAN_INVALID");
	assert(receipt?.schemaVersion === 1 && receipt.status === "passed" && receipt.sourceSha === sha &&
		Array.isArray(receipt.images) && receipt.images.length === 10, "PREVIEW_MIRROR_RECEIPT_INVALID");
	const manifests = Object.fromEntries(Object.entries(manifestKeys).map(([name, keys]) => [name, {
		schemaVersion: 1, commitSha: sha, platform: "linux/amd64",
		images: Object.fromEntries(Object.entries(keys).map(([key, imageName]) => {
			const image = plan.images.find((row) => row.name === imageName);
			const repo = prefix + imageName;
			assert(image && typeof image.digest === "string" && digest.test(image.digest) && image.source === repo + "@" + image.digest, "PREVIEW_PLAN_INVALID");
			const mirrored = receipt.images.find((row) => row.name === imageName);
			assert(mirrored && (mirrored.status === "copied" || mirrored.status === "present") && mirrored.digest === image.digest, "PREVIEW_MIRROR_IMAGE_MISMATCH");
			return [key, { repository: repo, digest: image.digest }];
		})),
	}]));
	const branchSha256 = createHash("sha256").update(branch, "utf8").digest("hex");
	return { source: { repository, branchSha256, sha, releaseRun: prepare.id, attempt: prepare.run_attempt }, manifests };
}

export async function previewRelease(output: string, env: NodeJS.ProcessEnv, actions = github(env), wait: Wait = () => delay(30_000)) {
	assert(output && env.GITHUB_WORKFLOW_REF === repository + "/.github/workflows/deploy-preview.yml@refs/heads/main" &&
		/^[1-9]\d*$/u.test(env.GITHUB_RUN_ID ?? "") && env.RUNNER_TEMP, "PREVIEW_EXECUTOR_UNTRUSTED");
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	assert(inputs?.command === "deploy", "PREVIEW_COMMAND_INVALID");
	planSource("plan", { ...env, GITHUB_OUTPUT: undefined });
	const { sourceSha } = JSON.parse(readFileSync(join(env.RUNNER_TEMP, "preview-source.json"), "utf8"));
	assert(sourceSha === inputs.source_sha, "PREVIEW_SOURCE_INVALID");

	const build = workflow(actions, "prepare-preview-images.yml", "Prepare preview images", "workflow_dispatch", "preview-images | p1");
	const id = await prepareId(actions, build, env, inputs.branch, sourceSha, wait);
	console.info(JSON.stringify({ prepareRun: id, status: "selected" }));
	const prepare = await poll(() => {
		const run: Run = actions.api(`actions/runs/${id}`);
		assert(trusted(run, build) && run.id === id, "PREVIEW_PREPARE_UNTRUSTED");
		return completed(run) ? run : undefined;
	}, wait);
	const listed = artifacts(actions, prepare);
	const plan = await planFromRun(String(id), String(prepare.run_attempt), actions.api,
		async (name, file) => readReceipt(actions, prepare, listed, name, file));
	assert(plan.status === "planned" && plan.sourceSha === sourceSha, "PREVIEW_PLAN_INVALID");
	const jobs = previewAttemptJobs(id, prepare.run_attempt, actions.api);
	const finished = Math.max(...jobs.map((job) => Date.parse(job.completed_at ?? "")));
	assert(Number.isFinite(finished) && finished >= Date.parse(prepare.run_started_at), "PREVIEW_PREPARE_TIME_INVALID");

	const mirror = workflow(actions, "mirror-images.yml", "Mirror images", "workflow_run", `workflow_run | mirror-images | main | ${id}`);
	const query = `event=workflow_run&branch=main&created=${encodeURIComponent(">=" + new Date(finished).toISOString())}&per_page=100`;
	const stale = new Set<number>();
	const result = await poll(() => {
		const pages = actions.api(`actions/workflows/${mirror.id}/runs?${query}`, true);
		const runs: Run[] = pages.flatMap((page: { workflow_runs: Run[] }) => page.workflow_runs);
		for (const run of runs) {
			if (!trusted(run, mirror) || !(Date.parse(run.created_at) >= finished) || stale.has(run.id) || run.status !== "completed") continue;
			const main = actions.api("git/ref/heads/main");
			assert(main.ref === "refs/heads/main" && main.object?.type === "commit" && typeof main.object.sha === "string" && sha40.test(main.object.sha), "PREVIEW_MIRROR_UNTRUSTED");
			assertSourceOnMain(actions.api(`compare/${run.head_sha}...${main.object.sha}`));
			const attempt = mirrorProducer(actions, run, mirror, prepare);
			if (!attempt) {
				stale.add(run.id);
				continue;
			}
			const receipt: MirrorReceipt = JSON.parse(readReceipt(actions, run, artifacts(actions, run), `mirror-receipt-${attempt}`, "mirror-receipt.json"));
			return { release: deploymentRelease(inputs.branch, sourceSha, prepare, plan, receipt), mirrorRun: run.id, mirrorAttempt: attempt };
		}
	}, wait);
	writeFileSync(output + ".tmp", JSON.stringify(result.release) + "\n", { mode: 0o600 });
	renameSync(output + ".tmp", output);
	console.info(JSON.stringify({ prepareRun: id, attempt: prepare.run_attempt, mirrorRun: result.mirrorRun, mirrorAttempt: result.mirrorAttempt, status: "passed" }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	Promise.resolve().then(() => {
		assert(process.argv.length === 3, "PREVIEW_ARGUMENTS_INVALID");
		return previewRelease(process.argv[2]!, process.env);
	}).catch((error) => {
		const message = error instanceof Error ? error.message : "";
		console.error(/^(PREVIEW|MIRROR)_[A-Z_]+$/u.test(message) ? message : "PREVIEW_RELEASE_REJECTED");
		process.exitCode = 1;
	});
}
