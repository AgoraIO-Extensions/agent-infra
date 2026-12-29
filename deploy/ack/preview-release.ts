import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { p3Application, p3Branch, p3Deadline, p3Declaration, p3SequenceError, p3SequenceRequest, p3SequenceStages, p3Transition } from "./preview-p3-sequence.ts";
import { p3ScopeError, reviewedPrepareClock } from "./preview-p3-scope.ts";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { previewPrepareMinutes } from "../release/image-mirror-budgets.ts";
import { assertSourceOnMain, planFromRun, previewAttemptJobs, type MirrorPlan, type MirrorReceipt } from "../release/image-mirror.ts";
import { previewBrowserBinding } from "../release/standard-browser.mjs";
import { dispatchSha } from "./app-executor.ts";
import { matchesInstalledPreviewSlot, p3SiteProjection, previewSiteCheck, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { main as planSource } from "./preview-source.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const prefix = "ghcr.io/agoraio-extensions/agent-infra/";
const sha40 = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const receiptLimit = 64 * 1024;
const parentFile = "preview-parent-source.json";
const pollIntervalMs = 30_000;
const waitForChild = (ms: number) => delay(ms);
const monotonicNow = () => performance.now();
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const manifestKeys = {
	"platform-amd64": { web: "web", platformApi: "platform-api", platformWorker: "platform-worker", enterpriseDirectorySync: "enterprise-directory-sync" },
	"runtime-host": { runtimeHost: "agent-runtime-host", customBase: "custom-agent-base" },
	"templates-amd64": { codex: "agent-runtime-codex", claude: "agent-runtime-claude", opencode: "agent-runtime-opencode", pi: "agent-runtime-pi" },
};

function remainingTime(minutes: number, now: () => number) {
	const deadline = now() + minutes * 60_000;
	return () => deadline - now();
}

type Run = {
	id: number; workflow_id: number; path: string; event: string; display_title: string;
	repository: { full_name: string }; head_repository: { full_name: string }; head_branch: string; head_sha: string;
	run_attempt: number; status: string; conclusion: string | null; created_at: string; run_started_at: string;
};
type Artifact = { id: number; name: string; size_in_bytes: number; expired: boolean; digest: string; workflow_run?: { id: number; head_sha?: string } };
type Actions = {
	api(path: string, paginate?: boolean, body?: object): any;
	read(artifact: Artifact, file: string): string;
};

function github(env: NodeJS.ProcessEnv, remaining = () => Infinity): Actions {
	const timeout = (limit: number) => {
		const ms = remaining();
		assert(ms > 0, "PREVIEW_CHILD_TIMEOUT");
		return Math.max(1, Math.floor(Math.min(ms, limit)));
	};
	const gh = (path: string, flags: string[], input?: string, maxBuffer = 16 * 1024 * 1024) => {
		const parentJobs = path.startsWith("actions/runs/" + env.GITHUB_RUN_ID + "/attempts/1/jobs?");
		const result = spawnSync("gh", ["api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2026-03-10", ...flags, `repos/${repository}/${path}`], {
			input, env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN }, timeout: timeout(parentJobs ? 5000 : 60_000),
			killSignal: "SIGKILL", maxBuffer: parentJobs ? 512 * 1024 : maxBuffer, stdio: ["pipe", "pipe", "pipe"],
		});
		assert(remaining() > 0, "PREVIEW_CHILD_TIMEOUT");
		const artifactRead = /^actions\/(?:runs\/[1-9]\d*\/artifacts\?|artifacts\/[1-9]\d*\/zip$)/u.test(path);
		if (!result.error && result.status !== 0 && artifactRead &&
			/\(HTTP (?:404|410)\)\s*$/u.test(result.stderr?.toString() ?? "")) throw new Error("PREVIEW_ARTIFACT_MISSING");
		assert(!result.error && result.status === 0, "PREVIEW_ACTIONS_UNAVAILABLE");
		return result.stdout;
	};
	return {
		api(path, paginate, body) {
			const flags = body ? ["--method", "POST", "--input", "-"] : paginate ? ["--paginate", "--slurp"] : [];
			const output = gh(path, flags, JSON.stringify(body)).toString();
			return output ? JSON.parse(output) : undefined;
		},
		read(artifact, file) {
			const zip = gh(`actions/artifacts/${artifact.id}/zip`, [], undefined, receiptLimit);
			assert(`sha256:${createHash("sha256").update(zip).digest("hex")}` === artifact.digest, "PREVIEW_ARTIFACT_DIGEST_INVALID");
			assert(zip.length === artifact.size_in_bytes, "PREVIEW_ARTIFACT_INVALID");
			const dir = mkdtempSync(join(env.RUNNER_TEMP!, "preview-receipt-"));
			try {
				const path = join(dir, "receipt.zip");
				writeFileSync(path, zip, { mode: 0o600 });
				const unzip = (...args: string[]) => {
					const result = spawnSync("unzip", args, {
						env: { PATH: env.PATH }, encoding: "utf8", timeout: timeout(10_000), killSignal: "SIGKILL", maxBuffer: receiptLimit, stdio: ["ignore", "pipe", "pipe"],
					});
					if (result.error) throw result.error;
					assert(result.status === 0, "PREVIEW_ARTIFACT_INVALID");
					return result.stdout;
				};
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

function prepareWorkflow(actions: Actions, slot: PreviewSlot) {
	return workflow(actions, "prepare-preview-images.yml", "Prepare preview images", "workflow_dispatch", `preview-images | ${slot}`);
}

function trusted(run: Run, definition: Workflow) {
	return run && positive(run.id) && positive(run.run_attempt) && run.workflow_id === definition.id &&
		[definition.path, definition.path + "@main", definition.path + "@refs/heads/main"].includes(run.path) &&
		run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
		run.head_branch === "main" && typeof run.head_sha === "string" && sha40.test(run.head_sha) &&
		run.event === definition.event && run.display_title === definition.title;
}

function artifacts(actions: Actions, run: Pick<Run, "id">): Artifact[] {
	const pages: { artifacts: Artifact[]; total_count?: number }[] = actions.api(`actions/runs/${run.id}/artifacts?per_page=100`, true);
	const listed = pages.flatMap((page) => page.artifacts);
	assert(pages.length && pages.every((page) => Array.isArray(page.artifacts) &&
		(page.total_count === undefined || page.total_count === listed.length)), "PREVIEW_ARTIFACT_LIST_INVALID");
	return listed;
}

function readReceipt(actions: Actions, run: Pick<Run, "id" | "head_sha">, listed: Artifact[], name: string, file: string) {
	const matches = listed.filter((item) => item.name === name);
	const artifact = matches[0];
	assert(matches.length === 1 && artifact && positive(artifact.id) && artifact.expired === false &&
		positive(artifact.size_in_bytes) && artifact.size_in_bytes <= receiptLimit &&
		typeof artifact.digest === "string" && digest.test(artifact.digest) &&
		(!artifact.workflow_run || (artifact.workflow_run.id === run.id &&
			(artifact.workflow_run.head_sha === undefined || artifact.workflow_run.head_sha === run.head_sha))), "PREVIEW_ARTIFACT_INVALID");
	return actions.read(artifact, file);
}

function jsonObject(text: string, message: string): Record<string, unknown> {
	let value;
	try { value = JSON.parse(text); } catch { throw new Error(message); }
	assert(value && typeof value === "object" && !Array.isArray(value), message);
	return value;
}

function matchesSource(source: Record<string, unknown>, slot: PreviewSlot, mainSha: string, sourceSha: string, browserDeclarationSha256?: string) {
	return source.browserDeclarationSha256 === browserDeclarationSha256 && source.slot === slot && source.previewSlot === slot && source.mainSha === mainSha && source.sourceSha === sourceSha &&
		typeof source.branchTipSha === "string" && sha40.test(source.branchTipSha);
}

async function preparePlan(actions: Actions, run: Run, listed: Artifact[], slot: PreviewSlot, sourceSha: string, browserDeclarationSha256?: string) {
	const plan = await planFromRun(String(run.id), String(run.run_attempt), actions.api, async (name, file) => {
		const text = readReceipt(actions, run, listed, name, file);
		const row = jsonObject(text, "PREVIEW_ARTIFACT_INVALID");
		if (file === "preview-source.json") assert(matchesSource(row, slot, run.head_sha, sourceSha, browserDeclarationSha256), "PREVIEW_PLAN_INVALID");
		else if (file !== "preview-registry-target.json") assert(file === "preview-image.json" && typeof row.digest === "string", "PREVIEW_PLAN_INVALID");
		return text;
	});
	assert(plan.status === "planned" && plan.images.length === 10 && plan.sourceSha === sourceSha, "PREVIEW_PLAN_INVALID");
	return plan;
}

function mainHead(actions: Actions): string {
	const ref = actions.api("git/ref/heads/main");
	assert(ref.ref === "refs/heads/main" && ref.object?.type === "commit" && typeof ref.object.sha === "string" &&
		sha40.test(ref.object.sha), "PREVIEW_MIRROR_UNTRUSTED");
	return ref.object.sha;
}

type Selection = Pick<ParentRequest["binding"], "slot" | "mainSha" | "sourceSha" | "browserDeclarationSha256" | "p3Stage"> & { parentRunId?: number };
type InstalledPrepare = { id: number; attempt: number; head: string };

function workflowRuns(actions: Actions, definition: Workflow, filter: string, error?: string) {
	const pages: { workflow_runs: Run[]; total_count?: number }[] = actions.api(
		`actions/workflows/${definition.id}/runs?event=${definition.event}&branch=main&${filter}&per_page=100`, true);
	const rows = pages.flatMap(page => page.workflow_runs);
	if (error) assert(pages.length && pages.every(page => Array.isArray(page.workflow_runs) &&
		(page.total_count === undefined || page.total_count === rows.length)) &&
		new Set(rows.map(run => run.id)).size === rows.length, error);
	return rows;
}

async function reusable(actions: Actions, definition: Workflow, { slot, mainSha, sourceSha, parentRunId, browserDeclarationSha256, p3Stage }: Selection, pinned?: InstalledPrepare) {
	const install = p3Stage === "install";
	const list = (filter: string) => workflowRuns(actions, definition, filter, install || pinned ? "PREVIEW_PREPARE_LOOKUP_FAILED" : undefined);
	// A follow-on must select the original producer in its original listing.
	// The executor still has to be the current protected main.
	const lookupHead = pinned?.head ?? mainSha;
	const runs = list("head_sha=" + lookupHead).filter((run) => run.head_sha === lookupHead);
	const tip = mainHead(actions);
	if (pinned) assert(tip === mainSha && slot === "p3", p3SequenceError);
	else if (tip !== mainSha) {
		assert(parentRunId, p3SequenceError);
		// A previous dispatch from this parent can have started on a later main.
		const parent = actions.api(`actions/runs/${parentRunId}`);
		assert(parent.id === parentRunId && parent.head_sha === mainSha && Number.isFinite(Date.parse(parent.created_at)), "PREVIEW_PARENT_SOURCE_INVALID");
		const recent = list("created=" + encodeURIComponent(">=" + parent.created_at));
		runs.push(...recent.filter((run) => run.head_sha !== mainSha));
	}
	let awaitingSource = false;
	let lookupFailed = false;
	for (const run of runs) {
		if ((install || pinned) && run.display_title === definition.title) assert(trusted(run, definition), "PREVIEW_PREPARE_LOOKUP_FAILED");
		if (!trusted(run, definition) || (run.status === "completed" && run.conclusion !== "success")) continue;
		if (run.head_sha !== lookupHead && (actions.api(`compare/${mainSha}...${run.head_sha}`).status !== "ahead" ||
			(run.head_sha !== tip && actions.api(`compare/${run.head_sha}...${tip}`).status !== "ahead"))) continue;
		let sourceMatched = false;
		try {
			const listed = artifacts(actions, run);
			// The title is constant. Only a source receipt can identify an in-flight dispatch's inputs.
			const hint = listed.find((item) => /^preview-source-[1-9]\d*$/u.test(item.name) &&
				Number(item.name.slice("preview-source-".length)) <= run.run_attempt && !item.expired);
			if (!hint) {
				assert(!pinned, p3SequenceError);
				if (run.status !== "completed") awaitingSource = true;
				else if (install) throw new Error("PREVIEW_ARTIFACT_MISSING");
				continue;
			}
			const source = jsonObject(readReceipt(actions, run, listed, hint.name, "preview-source.json"), "PREVIEW_ARTIFACT_INVALID");
			sourceMatched = matchesSource(source, slot, run.head_sha, sourceSha, browserDeclarationSha256);
			if (!sourceMatched) continue;
			// existingP3Release verifies the full plan against the current run
			// and the installed manifests before accepting this selection.
			if (pinned) assert(run.id === pinned.id && run.run_attempt === pinned.attempt && completed(run), p3SequenceError);
			else if (completed(run)) await preparePlan(actions, run, listed, slot, sourceSha, browserDeclarationSha256);
			return run;
		} catch (error) {
			if (pinned) throw error;
			// Once this install's source matches, a failed plan cannot justify
			// selecting a different run or issuing a replacement dispatch.
			if (install && sourceMatched) {
				console.info(JSON.stringify({ prepareRun: run.id, status: "unconfirmed" }));
				throw error;
			}
			// An incomplete selection or a conflicting native attempt does not
			// establish that no Prepare exists for this install.
			if (install && error instanceof Error && /^(?:PREVIEW_ARTIFACT_|MIRROR_RUN_|MIRROR_PREVIEW_JOB_INVALID)/u.test(error.message)) throw error;
			if (!(error instanceof Error && /^(?:MIRROR_[A-Z_]+|PREVIEW_(?:PLAN_INVALID|ARTIFACT_(?:INVALID|DIGEST_INVALID|MISSING)))$/u.test(error.message))) {
				lookupFailed = true;
				continue;
			}
			if (run.status !== "completed") throw error;
			console.info(JSON.stringify({ prepareRun: run.id, status: "unusable" }));
		}
	}
	if (awaitingSource) return;
	assert(!lookupFailed, "PREVIEW_PREPARE_LOOKUP_FAILED");
	return null;
}

function protectedExecutor(output: string, env: NodeJS.ProcessEnv) {
	const parentRunId = Number(env.GITHUB_RUN_ID);
	const parentAttempt = Number(env.GITHUB_RUN_ATTEMPT);
	const mainSha = dispatchSha(env);
	assert(output && env.RUNNER_TEMP && env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" && mainSha && sha40.test(mainSha) &&
		env.GITHUB_WORKFLOW_REF === repository + "/.github/workflows/deploy-preview.yml@refs/heads/main" &&
		positive(parentRunId) && String(parentRunId) === env.GITHUB_RUN_ID &&
		positive(parentAttempt) && String(parentAttempt) === env.GITHUB_RUN_ATTEMPT, "PREVIEW_EXECUTOR_UNTRUSTED");
	return { parentRunId, parentAttempt, mainSha };
}

function parentRequest(output: string, env: NodeJS.ProcessEnv, phase: "freeze" | "resolve") {
	const { parentRunId, parentAttempt, mainSha } = protectedExecutor(output, env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	assert(inputs?.command === "deploy" || inputs?.command === "sample-browser-source", "PREVIEW_COMMAND_INVALID");
	const branch: unknown = inputs.branch;
	const sourceSha: unknown = inputs.source_sha;
	assert(typeof branch === "string" && branch.length, "PREVIEW_BRANCH_INVALID");
	assert(typeof sourceSha === "string" && sha40.test(sourceSha), "PREVIEW_SOURCE_INVALID");
	const branchSha256 = createHash("sha256").update(branch).digest("hex");
	const slot = previewSlot(inputs.slot);
	const browserDeclarationSha256 = previewBrowserBinding(inputs.browser_declaration, slot);
	let samplingRelease: { run: number; attempt: number } | undefined;
	if (inputs.command === "sample-browser-source") {
		const [run, attempt, mode, source, releaseRun, releaseAttempt, ...extra] = (previewSiteCheck(slot, env.PREVIEW_SITE_PRECHECK) ?? "").split("/");
		assert(run === String(parentRunId) && attempt === String(parentAttempt) && mode === "sample" && sha40.test(source ?? "") &&
			positive(Number(releaseRun)) && String(Number(releaseRun)) === releaseRun &&
			positive(Number(releaseAttempt)) && String(Number(releaseAttempt)) === releaseAttempt && !extra.length,
		"PREVIEW_BROWSER_SITE_INVALID");
		samplingRelease = { run: Number(releaseRun), attempt: Number(releaseAttempt) };
	}
	let sequence;
	let initialWindow;
	let checkpointPresent;
	if (p3SequenceRequest(inputs, env.GITHUB_RUN_ATTEMPT)) {
		const projection = p3SiteProjection(env.PREVIEW_SITE_PRECHECK);
		const [run, attempt, site, ...transition] = projection.site.split("/");
		assert(run === String(parentRunId) && attempt === "1" && site === "none", p3SequenceError);
		sequence = p3Transition(transition.join("/"), parentRunId);
		if (projection.until === undefined) assert(Date.now() < p3Deadline, p3SequenceError);
		else {
			assert(sequence.stage === "install" && Date.now() < projection.until, p3SequenceError);
			if (phase === "freeze") checkpointPresent = existsSync(prepareCheckpoint(env, { parentRunId, parentAttempt }));
			initialWindow = reviewedPrepareClock(mainSha, projection.version, projection.reviewId!, projection.until, env,
				checkpointPresent ? "restore" : phase);
			if (!initialWindow.firstDelivery) checkpointPresent = undefined;
		}
	}
	return { branch, browserDeclaration: inputs.browser_declaration as string | undefined, samplingRelease, sequence, initialWindow, checkpointPresent,
		binding: { slot, ...(sequence && { p3Stage: sequence.stage, previousRun: sequence.previous, registry: sequence.registry, ...(sequence.ordinaryDigest ? { ordinaryDiffDigest: sequence.ordinaryDigest } : {}) }), ...(browserDeclarationSha256 ? { browserDeclarationSha256 } : {}), previewSlot: slot, mainSha, sourceSha, branchSha256, parentRunId, parentAttempt } };
}
type ParentRequest = ReturnType<typeof parentRequest>;

function matchesParent(record: Record<string, unknown>, binding: ParentRequest["binding"]) {
	return record.browserDeclarationSha256 === binding.browserDeclarationSha256 && Object.entries(binding).every(([key, expected]) => record[key] === expected);
}

function writeJson(path: string, value: object) {
	writeFileSync(path + ".tmp", JSON.stringify(value) + "\n", { mode: 0o600 });
	renameSync(path + ".tmp", path);
}

function dispatchMirror(actions: Actions, env: NodeJS.ProcessEnv, binding: ParentRequest["binding"], prepare: Run, workflow: Workflow) {
	const checkpoint = join(env.RUNNER_TEMP!, `preview-mirror-${binding.parentRunId}-${binding.parentAttempt}.json`);
	if (existsSync(checkpoint)) {
		const saved = jsonObject(readFileSync(checkpoint, "utf8"), "PREVIEW_MIRROR_DISPATCH_UNCONFIRMED");
		assert(matchesParent(saved, binding) && saved.prepareRunId === prepare.id &&
			saved.prepareAttempt === prepare.run_attempt && saved.workflowId === workflow.id &&
			typeof saved.dispatchedAt === "string", "PREVIEW_MIRROR_DISPATCH_UNCONFIRMED");
		return saved.dispatchedAt;
	}
	writeFileSync(checkpoint, "", { flag: "wx", mode: 0o600 });
	const dispatchedAt = new Date().toISOString();
	try {
		actions.api(`actions/workflows/${workflow.id}/dispatches`, false, { ref: "main", inputs: {
			publish_run_id: String(prepare.id), publish_attempt: String(prepare.run_attempt),
		} });
	} catch {
		throw new Error("PREVIEW_MIRROR_DISPATCH_UNCONFIRMED");
	}
	writeJson(checkpoint, { ...binding, prepareRunId: prepare.id, prepareAttempt: prepare.run_attempt, workflowId: workflow.id, dispatchedAt });
	return dispatchedAt;
}

function successfulP3Apply(run: Run, definition: Workflow, actions: Actions) {
	const jobs = previewAttemptJobs(run.id, run.run_attempt, actions.api);
	assert(installedPrepareAttempt(run, definition, actions, jobs) === 1, p3SequenceError);
	const prepare = jobs.find(job => job.name === "prepare")!;
	const writes = jobs.filter(job => job.name === "write / apply");
	const apply = writes[0];
	const steps = apply?.steps?.filter(step => step.name === "Apply preview command");
	assert(writes.length === 1 && apply && positive(apply.id) && new Set(jobs.map(job => job.id)).size === jobs.length &&
		apply.head_sha === run.head_sha && apply.status === "completed" && apply.conclusion === "success" &&
		Date.parse(apply.started_at) >= Date.parse(prepare.completed_at ?? "") &&
		Date.parse(apply.completed_at ?? "") >= Date.parse(apply.started_at) &&
		steps?.length === 1 && steps[0]?.status === "completed" && steps[0].conclusion === "success", p3SequenceError);
}

// A successful Apply identifies the producer. The caller independently
// checks current admission. This path never dispatches or polls.
export async function existingP3Release(actions: Actions, head: string, sequence: { previous: number; stage: string; registry?: string; ordinaryDigest?: string }) {
	const binding = { slot: "p3" as const, mainSha: head, sourceSha: p3Application,
		branchSha256: p3Branch, browserDeclarationSha256: p3Declaration };
	assert(sequence.stage !== "install" && mainHead(actions) === head && positive(sequence.previous), p3SequenceError);
	const definition = workflow(actions, "deploy-preview.yml", "Deploy preview", "workflow_dispatch", "deploy-preview | p3 | deploy");
	const route = "actions/runs/" + sequence.previous;
	const run: Run = { ...actions.api(route) };
	const attempt: Run = actions.api(route + "/attempts/1");
	for (const row of [run, attempt]) assert(trusted(row, definition) && row.id === sequence.previous &&
		row.run_attempt === 1 && row.head_sha === run.head_sha && completed(row), p3SequenceError);
	// Bind the job timeline to the original deployment, including the final
	// read after the artifacts. An unchanged attempt number alone is insufficient.
	const sameExecution = (row: Run) => row.created_at === run.created_at && row.run_started_at === run.run_started_at;
	assert(sameExecution(attempt) && typeof run.created_at === "string" && typeof run.run_started_at === "string" &&
		Date.parse(run.created_at) <= Date.parse(run.run_started_at), p3SequenceError);
	if (run.head_sha !== binding.mainSha) assertSourceOnMain(actions.api(`compare/${run.head_sha}...${binding.mainSha}`));
	successfulP3Apply(run, definition, actions);
	const listed = artifacts(actions, run);
	const parent = jsonObject(readReceipt(actions, run, listed, "preview-parent-source-1", parentFile), p3SequenceError);
	const release = JSON.parse(readReceipt(actions, run, listed, "preview-release-1", "preview-release.json"));
	const index = p3SequenceStages.findIndex(stage => stage === sequence.stage);
	const expectedPrior = sequence.stage === "ordinary" ? "install" : sequence.stage === "codex" && parent.p3Stage === "install" ? "install" : p3SequenceStages[index - 1];
	assert(index > 0 && parent.p3Stage === expectedPrior && parent.parentRunId === run.id &&
		parent.parentAttempt === 1 && positive(parent.previousRun) && parent.previousRun < run.id && parent.branchSha256 === binding.branchSha256 &&
		matchesSource(parent, "p3", run.head_sha, binding.sourceSha, binding.browserDeclarationSha256) &&
		release.source?.sha === binding.sourceSha && release.source.repository === repository &&
		release.source.previewSlot === "p3" && release.source.branchSha256 === binding.branchSha256 &&
		release.source.releaseRun === parent.prepareRunId && positive(parent.prepareRunId) &&
		positive(parent.prepareAttempt) && release.source.attempt === parent.prepareAttempt &&
		typeof parent.prepareHeadSha === "string" && sha40.test(parent.prepareHeadSha) &&
		(parent.prepareOrigin === "reused" || (parent.p3Stage === "install" && parent.prepareOrigin === "dispatched" && parent.prepareAttempt === 1)),
		p3SequenceError);
	// Only follow-on Freeze requires the branch tip to equal its own executor.
	// The ordinary transition introduces the digest; a direct adoption has none.
	if (parent.p3Stage === "install") assert(parent.ordinaryDiffDigest === undefined, p3SequenceError);
	else {
		assert(parent.branchTipSha === run.head_sha, p3SequenceError);
		if (parent.p3Stage === "ordinary" || parent.ordinaryDiffDigest !== undefined)
			assert(typeof parent.ordinaryDiffDigest === "string" && /^[a-f0-9]{64}$/u.test(parent.ordinaryDiffDigest), p3SequenceError);
	}
	// The local guard only asks about reuse. Freeze and Resolve also have
	// the protected projection, including whether an ordinary change exists.
	if (sequence.stage !== "ordinary" && (sequence.registry !== undefined || sequence.ordinaryDigest !== undefined))
		assert(parent.ordinaryDiffDigest === sequence.ordinaryDigest, p3SequenceError);
	if (parent.prepareHeadSha !== run.head_sha) {
		// A child may have started on a later main during the initial dispatch.
		// Each subsequent parent must instead descend from the frozen child.
		const [base, tip] = parent.p3Stage === "install" ? [run.head_sha, parent.prepareHeadSha] : [parent.prepareHeadSha, run.head_sha];
		assert(actions.api(`compare/${base}...${tip}`).status === "ahead", p3SequenceError);
	}
	installedManifestImages(release.manifests, binding.sourceSha);
	const build = prepareWorkflow(actions, "p3");
	const installed = { id: parent.prepareRunId, attempt: parent.prepareAttempt, head: parent.prepareHeadSha };
	const { id } = installed;
	assert((await reusable(actions, build, binding, installed))?.id === id, p3SequenceError);
	const selected: Run = { ...actions.api("actions/runs/" + id) };
	assert(trusted(selected, build) && selected.id === id && selected.head_sha === installed.head &&
		selected.run_attempt === installed.attempt && completed(selected), p3SequenceError);
	const plan = await preparePlan(actions, selected, artifacts(actions, selected), "p3", p3Application, p3Declaration);
	assert(plan.status === "planned" && plan.previewRegistryPrefixSha256 && plan.previewRegistryPrefixSha256 === parent.registry &&
		(!sequence.registry || parent.registry === sequence.registry), p3SequenceError);
	const finished = Math.max(...previewAttemptJobs(id, selected.run_attempt, actions.api).map(job => Date.parse(job.completed_at ?? "")));
	assert(Number.isFinite(finished) && finished >= Date.parse(selected.run_started_at), p3SequenceError);
	const mirror = workflow(actions, "mirror-images.yml", "Mirror images", "workflow_run", `workflow_run | mirror-images | main | ${id}`);
	const created = encodeURIComponent(">=" + new Date(finished).toISOString());
	const rows = workflowRuns(actions, mirror, "created=" + created, p3SequenceError);
	const matches = rows.filter(row => row.display_title === mirror.title);
	assert(matches.length === 1, p3SequenceError);
	const automatic = { ...matches[0]! };
	assert(trusted(automatic, mirror) && completed(automatic) &&
		Date.parse(automatic.created_at) >= finished, p3SequenceError);
	assertSourceOnMain(actions.api(`compare/${automatic.head_sha}...${head}`));
	const producer = mirrorProducer(actions, automatic, mirror, selected, undefined, false);
	assert(producer && producer !== failedAutomaticMirror && producer.uploadStatus === "success", p3SequenceError);
	if (parent.p3Stage !== "install") assert(parent.mirrorRun === automatic.id && parent.mirrorAttempt === producer.attempt, p3SequenceError);
	const receipt = JSON.parse(readReceipt(actions, automatic, artifacts(actions, automatic),
		`mirror-receipt-${producer.attempt}`, "mirror-receipt.json"));
	const current = deploymentRelease(p3Branch, p3Application, selected, plan, receipt);
	// A rerun during the artifact reads invalidates the selection.
	for (const [original, workflow] of [[run, definition], [selected, build], [automatic, mirror]] as const) {
		const latest: Run = actions.api(`actions/runs/${original.id}`);
		assert(trusted(latest, workflow) && latest.id === original.id && latest.head_sha === original.head_sha &&
			latest.run_attempt === original.run_attempt && completed(latest), p3SequenceError);
		if (original.id === run.id) assert(sameExecution(latest), p3SequenceError);
	}
	assert(isDeepStrictEqual(current, release) && mainHead(actions) === head, p3SequenceError);
	return { id, release: current, prepareHeadSha: installed.head, mirrorRun: automatic.id, mirrorAttempt: producer.attempt };
}

function reusedP3Source(previous: Awaited<ReturnType<typeof existingP3Release>>) {
	return { prepareOrigin: "reused" as const, prepareAttempt: previous.release.source.attempt, prepareHeadSha: previous.prepareHeadSha,
		mirrorRun: previous.mirrorRun, mirrorAttempt: previous.mirrorAttempt };
}

type PrepareOrigin = { prepareOrigin: "dispatched" | "reused"; prepareAttempt: number; prepareHeadSha: string };
type PrepareChoice = { id: number; origin?: PrepareOrigin };
const unconfirmed = "PREVIEW_DISPATCH_UNCONFIRMED";

function prepareCheckpoint(env: NodeJS.ProcessEnv, binding: { parentRunId: number; parentAttempt: number }) {
	return join(env.RUNNER_TEMP!, `preview-prepare-${binding.parentRunId}-${binding.parentAttempt}.json`);
}

// Preserve the native response field or the selected listing row, never an
// origin supplied by the parent receipt. Neither proves exclusive ownership.
function savedPrepare(checkpoint: string, binding: ParentRequest["binding"], firstCandidate?: FirstCandidate) {
	assert(existsSync(checkpoint), unconfirmed);
	const saved = jsonObject(readFileSync(checkpoint, "utf8"), unconfirmed);
	const { id } = saved;
	assert(positive(id) && matchesParent(saved, binding), unconfirmed);
	const base = { ...binding, id, ...(firstCandidate && { firstCandidate }) };
	if (!firstCandidate && (binding.p3Stage !== "install" || isDeepStrictEqual(saved, base))) return { id };
	if (isDeepStrictEqual(saved, { ...base, workflow_run_id: id })) return { id, dispatched: true, mainSha: binding.mainSha };
	const row = saved.reused as Pick<Run, "id" | "run_attempt" | "head_sha">;
	assert(positive(row?.run_attempt) && typeof row.head_sha === "string" && sha40.test(row.head_sha) &&
		isDeepStrictEqual(saved, { ...base, reused: { id, run_attempt: row.run_attempt, head_sha: row.head_sha } }), unconfirmed);
	return { id, reused: row, mainSha: binding.mainSha };
}

function prepareOrigin(actions: Actions, build: Workflow, saved: ReturnType<typeof savedPrepare>,
	current: Run = actions.api(`actions/runs/${saved.id}`)): PrepareOrigin {
	const invalid = "PREVIEW_PREPARE_UNTRUSTED";
	assert(saved.mainSha && trusted(current, build) && current.id === saved.id && (saved.dispatched ? current.run_attempt === 1 :
		saved.reused?.run_attempt === current.run_attempt && saved.reused.head_sha === current.head_sha), invalid);
	if (current.head_sha !== saved.mainSha) assert(actions.api(`compare/${saved.mainSha}...${current.head_sha}`).status === "ahead", invalid);
	// Read metadata only. The child's plan is waiting for this parent's upload.
	const attempt: Run = actions.api(`actions/runs/${current.id}/attempts/${current.run_attempt}`);
	assert(trusted(attempt, build) && attempt.id === current.id && attempt.run_attempt === current.run_attempt &&
		attempt.head_sha === current.head_sha, invalid);
	return { prepareOrigin: saved.dispatched ? "dispatched" : "reused", prepareAttempt: attempt.run_attempt, prepareHeadSha: attempt.head_sha };
}

type FirstCandidate = ReturnType<NonNullable<ParentRequest["initialWindow"]>["candidate"]>;

async function prepareId(actions: Actions, env: NodeJS.ProcessEnv,
	{ branch, binding, browserDeclaration, initialWindow, checkpointPresent }: ParentRequest,
	wait: Wait, remaining: () => number, firstCandidate: FirstCandidate): Promise<PrepareChoice> {
	const checkpoint = prepareCheckpoint(env, binding);
	const restoring = existsSync(checkpoint);
	if (checkpointPresent !== undefined) assert(restoring === checkpointPresent, unconfirmed);
	if (restoring) {
		const saved = savedPrepare(checkpoint, binding, firstCandidate);
		if (!saved.dispatched && !saved.reused) return { id: saved.id };
		return { id: saved.id, origin: prepareOrigin(actions, prepareWorkflow(actions, binding.slot), saved) };
	}
	const workflow = prepareWorkflow(actions, binding.slot);
	const selected = await poll(() => reusable(actions, workflow, binding), wait, remaining);
	let id = selected?.id;
	// The dispatch uses a branch ref. A slow selection may have outlived
	// the reviewed executor. Re-read main before taking the one-shot intent.
	initialWindow?.parent(env, route => actions.api(route), remaining);
	if (initialWindow) assert(mainHead(actions) === binding.mainSha, p3SequenceError);
	// Reserve before POST. A timeout or an invalid response must never cause a second dispatch.
	initialWindow?.dispatch();
	writeFileSync(checkpoint, "", { flag: "wx", mode: 0o600 });
	if (selected === null) {
		initialWindow?.dispatch();
		try {
			id = actions.api(`actions/workflows/${workflow.id}/dispatches`, false, { ref: "main", inputs: {
				...(browserDeclaration ? { browser_declaration: browserDeclaration } : {}),
					branch, slot: binding.slot, source_sha: binding.sourceSha, parent_run_id: String(binding.parentRunId), parent_attempt: String(binding.parentAttempt),
			} })?.workflow_run_id;
		} catch {
			throw new Error("PREVIEW_DISPATCH_UNCONFIRMED");
		}
	}
	assert(positive(id), unconfirmed);
	const install = binding.p3Stage === "install";
	// Save the accepted number before the first metadata read, even if that
	// read fails or the runner stops before uploading the parent artifact.
	writeJson(checkpoint, { ...binding, id, ...(firstCandidate && { firstCandidate }), ...(install && (selected
		? { reused: { id, run_attempt: selected.run_attempt, head_sha: selected.head_sha } }
		: { workflow_run_id: id })) });
	if (!install) return { id };
	return { id, origin: prepareOrigin(actions, workflow, savedPrepare(checkpoint, binding, firstCandidate), selected ?? undefined) };
}

function completed(run: Run) {
	if (run.status === "completed") {
		assert(run.conclusion === "success", "PREVIEW_CHILD_FAILED");
		return true;
	}
	assert(["requested", "queued", "pending", "waiting", "in_progress"].includes(run.status) && run.conclusion == null, "PREVIEW_CHILD_INVALID");
	return false;
}

/** The p3 precheck carries three fields after the stage, or one extra digest
 * for the ordinary transition. Both Freeze and Resolve consume this shape. */
export function isPreviewP3SequenceSiteCheck(raw: string | undefined) {
	const [, , site, source, ...extra] = (raw ?? "").split("/");
	return site === "none" && typeof source === "string" && source.length > 0 && [3, 4].includes(extra.length);
}

type Wait = (ms: number) => Promise<void>;
async function poll<T>(read: () => T | undefined | Promise<T | undefined>, wait: Wait, remaining: () => number): Promise<T> {
	while (remaining() > 0) {
		const value = await read();
		const ms = remaining();
		if (ms <= 0) break;
		if (value !== undefined) return value;
		await wait(Math.min(ms, pollIntervalMs));
	}
	throw new Error("PREVIEW_CHILD_TIMEOUT");
}

function mirrorUploadStatus(job: ReturnType<typeof previewAttemptJobs>[number]) {
	const uploads = job.steps?.filter((step) => step.name === "Upload mirror receipt") ?? [];
	const upload = uploads[0];
	assert(uploads.length <= 1, "PREVIEW_MIRROR_JOB_INVALID");
	if (!upload) return "pending";
	if (upload.status === "completed" && typeof upload.conclusion === "string" && upload.conclusion) {
		return upload.conclusion === "success" ? "success" : "failed";
	}
	assert(["queued", "pending", "in_progress"].includes(upload.status) && upload.conclusion == null, "PREVIEW_MIRROR_JOB_INVALID");
	return "pending";
}

type MirrorProducerIdentity = { attempt: number; jobIdsByAttempt: Map<number, number> };

const failedAutomaticMirror = Symbol("verified automatic mirror failure");
type MirrorProducerResult = MirrorProducerIdentity & { uploadStatus: ReturnType<typeof mirrorUploadStatus> };

function mirrorProducer(actions: Actions, run: Run, definition: Workflow, prepare: Run, selected: MirrorProducerIdentity | undefined, allowFailedAutomatic: boolean): MirrorProducerResult | typeof failedAutomaticMirror | undefined {
	const manual = definition.event === "workflow_dispatch";
	const failed = allowFailedAutomatic && !manual && !selected && run.conclusion === "failure";
	let inherited: { started_at: string; completed_at: string | null } | undefined;
	let uploadStatus: ReturnType<typeof mirrorUploadStatus> = "success";
	const oldestAttempt = selected?.attempt ?? 1;
	const jobIdsByAttempt = selected?.jobIdsByAttempt ?? new Map<number, number>();
	for (let attempt = run.run_attempt; attempt >= oldestAttempt; attempt--) {
		const selectedJobId = selected?.jobIdsByAttempt.get(attempt);
		if (selected && selectedJobId === undefined) continue;
		const path = `actions/runs/${run.id}/attempts/${attempt}`;
		const metadata: Run = actions.api(path);
		assert(trusted(metadata, definition) && metadata.id === run.id && metadata.run_attempt === attempt &&
			metadata.head_sha === run.head_sha && metadata.status === "completed" &&
			(attempt !== run.run_attempt || metadata.conclusion === run.conclusion), "PREVIEW_MIRROR_UNTRUSTED");
		// GitHub can report a later created_at on the attempt endpoint than on the run.
		const attemptStart = Date.parse(metadata.run_started_at);
		assert(Date.parse(run.created_at) <= attemptStart, "PREVIEW_MIRROR_JOB_INVALID");
		const attemptJobs = previewAttemptJobs(run.id, attempt, actions.api);
		const jobs = attemptJobs.filter((job) => manual ? job.name === "mirror" : job.name.startsWith("mirror preview "));
		if (!jobs.length && !selected && !failed) continue;
		const job = jobs[0];
		assert(jobs.length === 1 && job && positive(job.id) && job.head_sha === run.head_sha &&
			(selectedJobId === undefined || job.id === selectedJobId), "PREVIEW_MIRROR_JOB_INVALID");
		if (!manual) {
			const bound = /^mirror preview ([1-9]\d*) attempt ([1-9]\d*)$/u.exec(job.name);
			assert(bound && bound[1] === String(prepare.id), "PREVIEW_MIRROR_JOB_INVALID");
			// Even failed/skipped jobs identify the completion event that scheduled them.
			if (bound[2] !== String(prepare.run_attempt)) {
				assert(!selected && !inherited && Number(bound[2]) < prepare.run_attempt, "PREVIEW_MIRROR_JOB_INVALID");
				return;
			}
		}
		if (failed) {
			assert(metadata.conclusion === "failure" && job.status === "completed" &&
				job.conclusion === "failure", "PREVIEW_CHILD_FAILED");
		} else {
			completed(run);
			assert(job.status === "completed" && job.conclusion === "success", "PREVIEW_MIRROR_JOB_INVALID");
			if (!selected) jobIdsByAttempt.set(attempt, job.id);
			const jobUpload = mirrorUploadStatus(job);
			if (jobUpload === "failed" || uploadStatus === "success") uploadStatus = jobUpload;
		}
		// A rerun can list the original job with its old execution times.
		const start = Date.parse(job.started_at);
		const end = Date.parse(job.completed_at ?? "");
		assert(start <= end &&
			(!inherited || (job.started_at === inherited.started_at && job.completed_at === inherited.completed_at)), "PREVIEW_MIRROR_JOB_INVALID");
		if (start >= attemptStart) {
			if (failed) return failedAutomaticMirror;
			assert(!selected || selected.attempt === attempt, "PREVIEW_MIRROR_JOB_INVALID");
			return { attempt, jobIdsByAttempt, uploadStatus };
		}
		assert(end <= attemptStart, "PREVIEW_MIRROR_JOB_INVALID");
		inherited = job;
	}
	throw new Error("PREVIEW_MIRROR_JOB_INVALID");
}

function deploymentRelease(branchSha256: string, sha: string, prepare: Run, plan: MirrorPlan, receipt: MirrorReceipt) {
	assert(plan.status === "planned" && plan.sourceSha === sha && plan.images.length === 10, "PREVIEW_PLAN_INVALID");
	assert(receipt?.schemaVersion === (plan.previewSlot ? 2 : 1) && receipt.previewSlot === plan.previewSlot && receipt.status === "passed" && receipt.sourceSha === sha &&
		Array.isArray(receipt.images) && receipt.images.length === 10, "PREVIEW_MIRROR_RECEIPT_INVALID");
	const manifests = Object.fromEntries(Object.entries(manifestKeys).map(([name, keys]) => [name, {
		schemaVersion: 1, commitSha: sha, platform: "linux/amd64",
		images: Object.fromEntries(Object.entries(keys).map(([key, imageName]) => {
			const image = plan.images.find((row) => row.name === imageName);
			const repo = prefix + imageName;
			assert(image && typeof image.digest === "string" && digest.test(image.digest) && image.source === repo + "@" + image.digest, "PREVIEW_PLAN_INVALID");
			const mirrored = receipt.images.find((row) => row?.name === imageName);
			assert(mirrored && (mirrored.status === "copied" || mirrored.status === "present") && mirrored.digest === image.digest, "PREVIEW_MIRROR_IMAGE_MISMATCH");
			return [key, { repository: repo, digest: image.digest }];
		})),
	}]));
	return { source: { repository, branchSha256, sha, ...(plan.previewSlot ? { previewSlot: plan.previewSlot } : {}), releaseRun: prepare.id, attempt: prepare.run_attempt }, manifests };
}

// On a partial rerun GitHub returns the original Prepare timestamps even though the job ID is new.
function installedPrepareAttempt(run: Run, definition: Workflow, actions: Actions, current = previewAttemptJobs(run.id, run.run_attempt, actions.api)) {
	let metadata = run;
	let execution: { started_at: string; completed_at: string | null } | undefined;
	for (let attempt = run.run_attempt; attempt > 0; attempt--) {
		const jobs = (attempt === run.run_attempt ? current : previewAttemptJobs(run.id, attempt, actions.api)).filter(job => job.name === "prepare");
		const job = jobs[0];
		assert(jobs.length === 1 && job && positive(job.id) && job.head_sha === run.head_sha &&
			job.status === "completed" && job.conclusion === "success" &&
			job.steps?.some(step => step.name === "Upload resolved preview release" && step.status === "completed" &&
				step.conclusion === "success"), "PREVIEW_INSTALLED_PRODUCER_INVALID");
		const started = Date.parse(job.started_at);
		const finished = Date.parse(job.completed_at ?? "");
		const attemptStarted = Date.parse(metadata.run_started_at);
		assert(finished >= started && (!execution ||
			(job.started_at === execution.started_at && job.completed_at === execution.completed_at)), "PREVIEW_INSTALLED_PRODUCER_INVALID");
		if (started >= attemptStarted) return attempt;
		assert(attempt > 1 && finished <= attemptStarted, "PREVIEW_INSTALLED_PRODUCER_INVALID");
		execution = job;
		metadata = actions.api(`actions/runs/${run.id}/attempts/${attempt - 1}`);
		assert(trusted(metadata, definition) && metadata.id === run.id && metadata.run_attempt === attempt - 1 &&
			metadata.head_sha === run.head_sha && metadata.status === "completed" &&
			Date.parse(metadata.run_started_at) < attemptStarted, "PREVIEW_INSTALLED_PRODUCER_INVALID");
	}
	throw new Error("PREVIEW_INSTALLED_PRODUCER_INVALID");
}

function bootstrapSource(run: Run, definition: Workflow, env: NodeJS.ProcessEnv, actions: Actions, slot: PreviewSlot) {
	const main = dispatchSha(env)!;
	if (run.head_sha !== main) assertSourceOnMain(actions.api(`compare/${run.head_sha}...${main}`));
	const producer = installedPrepareAttempt(run, definition, actions);
	const source = jsonObject(readReceipt(actions, run, artifacts(actions, run), `preview-parent-source-${producer}`, parentFile),
		"PREVIEW_PARENT_SOURCE_INVALID");
	assert(source.slot === slot && matchesInstalledPreviewSlot(source.previewSlot, slot) && source.parentRunId === run.id && source.parentAttempt === producer && source.mainSha === run.head_sha &&
		typeof source.branchSha256 === "string" && /^[0-9a-f]{64}$/u.test(source.branchSha256), "PREVIEW_PARENT_SOURCE_INVALID");
	return { branchSha256: source.branchSha256, sourceSha: source.sourceSha, producer };
}

// The first Helm revision may be missing when Apply failed. Prepare already uploaded the bound branch.
export function bootstrapBranchHash(runId: string, attempt: string, env: NodeJS.ProcessEnv, actions = github(env), slot: PreviewSlot = "p1"): string {
	const definition = workflow(actions, "deploy-preview.yml", "Deploy preview", "workflow_dispatch", "deploy-preview | " + previewSlot(slot) + " | deploy");
	const run: Run = actions.api(`actions/runs/${runId}/attempts/${attempt}`);
	assert(trusted(run, definition) && String(run.id) === runId && String(run.run_attempt) === attempt &&
		run.status === "completed", "PREVIEW_BOOTSTRAP_PRODUCER_INVALID");
	return bootstrapSource(run, definition, env, actions, slot).branchSha256;
}

export function verifyFailedPreviewInstallSource(
	failed: { runId: string; attempt: string },
	slot: PreviewSlot,
	branchSha256: string,
	env: NodeJS.ProcessEnv,
	actions = github(env),
) {
	const invalid = "PREVIEW_RECOVERY_FAILED_WRITER_INVALID";
	const definition = workflow(actions, "deploy-preview.yml", "Deploy preview", "workflow_dispatch", `deploy-preview | ${slot} | deploy`);
	const path = `actions/runs/${failed.runId}`;
	const run: Run = actions.api(`${path}/attempts/${failed.attempt}`);
	assert(trusted(run, definition) && String(run.id) === failed.runId && String(run.run_attempt) === failed.attempt &&
		run.status === "completed" && run.conclusion === "failure", invalid);
	const apply = previewAttemptJobs(run.id, run.run_attempt, actions.api).filter(job => job.name === "write / apply");
	const [job] = apply;
	assert(apply.length === 1 && job && job.head_sha === run.head_sha && job.status === "completed" && job.conclusion === "failure" &&
		Date.parse(job.started_at) >= Date.parse(run.run_started_at) && Date.parse(job.completed_at ?? "") >= Date.parse(job.started_at) &&
		job.steps?.some(step => step.name === "Apply preview command" && step.status === "completed" && step.conclusion === "failure"), invalid);
	// A rerun retains the original dispatch inputs and executor. GitHub may retain only its latest Prepare artifact.
	const latest: Run = actions.api(path);
	assert(trusted(latest, definition) && latest.id === run.id && latest.head_sha === run.head_sha && latest.run_attempt >= run.run_attempt &&
		latest.status === "completed" && latest.conclusion === "failure", invalid);
	const producingAttempt: Run = latest.run_attempt === run.run_attempt ? run : actions.api(`${path}/attempts/${latest.run_attempt}`);
	assert(trusted(producingAttempt, definition) && producingAttempt.id === latest.id && producingAttempt.head_sha === latest.head_sha &&
		producingAttempt.run_attempt === latest.run_attempt && producingAttempt.status === "completed" && producingAttempt.conclusion === "failure", invalid);
	const recorded = bootstrapSource(producingAttempt, definition, env, actions, slot);
	assert(recorded.branchSha256 === branchSha256 && typeof recorded.sourceSha === "string" && sha40.test(recorded.sourceSha), invalid);
	if (recorded.producer !== producingAttempt.run_attempt) {
		const producer: Run = actions.api(`${path}/attempts/${recorded.producer}`);
		assert(trusted(producer, definition) && producer.id === run.id && producer.head_sha === run.head_sha &&
			producer.run_attempt === recorded.producer && producer.status === "completed" && producer.conclusion === "failure", invalid);
	}
	if (recorded.sourceSha !== run.head_sha) assertSourceOnMain(actions.api(`compare/${recorded.sourceSha}...${run.head_sha}`));
	return { sourceSha: recorded.sourceSha, mainSha: run.head_sha, sourceArtifactAttempt: String(recorded.producer) };
}

export function readDestroyTarget(env: NodeJS.ProcessEnv, actions = github(env), slot: PreviewSlot = "p1") {
	const { parentRunId, mainSha } = protectedExecutor("preview-destroy-target.json", env);
	const definition = workflow(actions, "deploy-preview.yml", "Deploy preview", "workflow_dispatch", "deploy-preview | " + previewSlot(slot) + " | destroy");
	const first: Run = actions.api(`actions/runs/${parentRunId}/attempts/1`);
	assert(trusted(first, definition) && first.id === parentRunId && first.run_attempt === 1 && first.head_sha === mainSha, "PREVIEW_DESTROY_TARGET_INVALID");
	const value = JSON.parse(readReceipt(actions, first, artifacts(actions, first), "preview-destroy-target", "preview-destroy-target.json"));
	assert(matchesInstalledPreviewSlot(value.slot, slot) && value.runId === String(parentRunId) && value.attempt === "1" && value.executor === mainSha, "PREVIEW_DESTROY_TARGET_INVALID");
	return value;
}

function fields(object: unknown, keys: string[]): asserts object is Record<string, unknown> {
	assert(object && typeof object === "object" && !Array.isArray(object) &&
		Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key)), "PREVIEW_INSTALLED_RELEASE_INVALID");
}

export function installedManifestImages(manifests: unknown, sourceSha: string, skipIncomplete = false, publishedPrefix = prefix.slice(0, -1)) {
	if (skipIncomplete && Object.entries(manifestKeys).some(([group, roles]) => {
		const manifest = (manifests as Record<string, any>)?.[group];
		return !manifest || ["schemaVersion", "commitSha", "platform"].some(key => manifest[key] === undefined) ||
			Object.keys(roles).some(role => !manifest.images?.[role]?.repository || !manifest.images[role].digest);
	})) return [];
	fields(manifests, Object.keys(manifestKeys));
	const result: { name: string; digest: string }[] = [];
	for (const [manifestName, keys] of Object.entries(manifestKeys)) {
		const manifest = manifests[manifestName];
		fields(manifest, ["schemaVersion", "commitSha", "platform", "images"]);
		assert(manifest.schemaVersion === 1 && manifest.commitSha === sourceSha &&
			manifest.platform === "linux/amd64", "PREVIEW_INSTALLED_RELEASE_INVALID");
		const images = manifest.images;
		fields(images, Object.keys(keys));
		for (const [role, imageName] of Object.entries(keys)) {
			const image = images[role];
			fields(image, ["repository", "digest"]);
			assert(image.repository === publishedPrefix + "/" + imageName && typeof image.digest === "string" &&
				digest.test(image.digest), "PREVIEW_INSTALLED_RELEASE_INVALID");
			result.push({ name: imageName, digest: image.digest });
		}
	}
	return result;
}

// Read only the producer named by the installed revision. Recovery never starts a build.
export function installedPreviewRelease(output: string, state: { sourceRun: string; verificationRun?: string; sourceSha: string; branchSha256: string }, env: NodeJS.ProcessEnv, actions = github(env)) {
	const { mainSha } = protectedExecutor(output, env);
	assert(sha40.test(state.sourceSha) && /^[0-9a-f]{64}$/u.test(state.branchSha256), "PREVIEW_INSTALLED_SOURCE_INVALID");
	const slot = previewSlot(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs?.slot);
	const definition = workflow(actions, "deploy-preview.yml", "Deploy preview", "workflow_dispatch", `deploy-preview | ${slot} | deploy`);
	const readCompleted = (url: string) => {
		const match = /^https:\/\/github\.com\/AgoraIO-Extensions\/agent-infra\/actions\/runs\/([1-9]\d*)\/attempts\/([1-9]\d*)$/u.exec(url);
		assert(match, "PREVIEW_INSTALLED_SOURCE_INVALID");
		const runId = Number(match[1]);
		const attempt = Number(match[2]);
		assert(positive(runId) && positive(attempt), "PREVIEW_INSTALLED_SOURCE_INVALID");
		const run: Run = actions.api(`actions/runs/${runId}/attempts/${attempt}`);
		assert(trusted(run, definition) && run.id === runId && run.run_attempt === attempt &&
			run.status === "completed", "PREVIEW_INSTALLED_PRODUCER_INVALID");
		if (run.head_sha !== mainSha) assertSourceOnMain(actions.api(`compare/${run.head_sha}...${mainSha}`));
		return run;
	};
	const run = readCompleted(state.sourceRun);
	const verified = state.verificationRun ? readCompleted(state.verificationRun) : run;
	// The installed job can finish unsuccessfully after writing Helm. The
	// independently verified slot and the original successful Prepare still fence recovery.
	assert(verified.conclusion === "success" && (run.conclusion === "success" ||
		(state.verificationRun && state.verificationRun !== state.sourceRun &&
			["failure", "cancelled", "timed_out"].includes(run.conclusion ?? ""))),
		"PREVIEW_INSTALLED_PRODUCER_INVALID");
	const name = `preview-release-${installedPrepareAttempt(run, definition, actions)}`;
	const listed = artifacts(actions, run);
	assert(listed.some(item => item.name === name && !item.expired), "PREVIEW_INSTALLED_RELEASE_MISSING");
	const value = jsonObject(readReceipt(actions, run, listed, name, "preview-release.json"), "PREVIEW_INSTALLED_RELEASE_INVALID");
	fields(value, ["source", "manifests"]);
	const { source, manifests } = value;
	const scoped = source && typeof source === "object" && Object.hasOwn(source, "previewSlot");
	fields(source, ["repository", "sha", "branchSha256", "releaseRun", "attempt", ...(scoped ? ["previewSlot"] : [])]);
	assert(scoped ? source.previewSlot === slot : slot === "p1", "PREVIEW_INSTALLED_RELEASE_INVALID");
	assert(source.repository === repository && source.sha === state.sourceSha && source.branchSha256 === state.branchSha256 &&
		positive(source.releaseRun) && positive(source.attempt), "PREVIEW_INSTALLED_RELEASE_INVALID");
	installedManifestImages(manifests, state.sourceSha);
	writeFileSync(output, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
}

export async function preparePreviewRelease(output: string, env: NodeJS.ProcessEnv, actions?: Actions, wait: Wait = waitForChild, now = monotonicNow) {
	const freezeLeft = remainingTime(previewPrepareMinutes.freezeWork, now);
	const request = parentRequest(output, env, "freeze");
	const remaining = () => Math.min(freezeLeft(), request.initialWindow?.left() ?? Infinity);
	const reader = actions ?? github(env, remaining);
	request.initialWindow?.freeze();
	request.initialWindow?.parent(env, route => reader.api(route), remaining);
	const admission = request.initialWindow?.candidate(route => reader.api(route), remaining);
	request.initialWindow?.freeze();
	if (admission) {
		const checkpoint = prepareCheckpoint(env, request.binding);
		assert(request.checkpointPresent === existsSync(checkpoint) && request.checkpointPresent === existsSync(output), unconfirmed);
		// A missing, empty or contradictory first answer is reconciliation-only.
		if (request.checkpointPresent) {
			savedPrepare(checkpoint, request.binding, admission);
			const original = jsonObject(readFileSync(output, "utf8"), unconfirmed);
			assert(isDeepStrictEqual(original.firstCandidate, admission), unconfirmed);
		}
	}
	await planSource("plan", { ...env, GITHUB_OUTPUT: undefined });
	const source = jsonObject(readFileSync(join(env.RUNNER_TEMP!, "preview-source.json"), "utf8"), "PREVIEW_SOURCE_INVALID");
	assert(matchesSource(source, request.binding.slot, request.binding.mainSha, request.binding.sourceSha, request.binding.browserDeclarationSha256), "PREVIEW_SOURCE_INVALID");
	assert(remaining() > 0, "PREVIEW_CHILD_TIMEOUT");
	const { samplingRelease, binding } = request;
	let id: number;
	let origin: PrepareOrigin | ReturnType<typeof reusedP3Source> | undefined;
	const install = request.sequence?.stage === "install";
	const restoring = install && existsSync(prepareCheckpoint(env, binding));
	if (samplingRelease) {
		id = samplingRelease.run;
		const definition = prepareWorkflow(reader, binding.slot);
		const release: Run = reader.api(`actions/runs/${id}`);
		assert(release.id === id && release.run_attempt === samplingRelease.attempt && trusted(release, definition) &&
			release.status === "completed" && completed(release), "PREVIEW_PREPARE_UNTRUSTED");
		if (release.head_sha !== binding.mainSha) assertSourceOnMain(reader.api(`compare/${release.head_sha}...${binding.mainSha}`));
		await preparePlan(reader, release, artifacts(reader, release), binding.slot, binding.sourceSha, binding.browserDeclarationSha256);
	} else if (request.sequence && request.sequence.stage !== "install") {
		assert(source.branchTipSha === binding.mainSha, p3SequenceError);
		const previous = await existingP3Release(reader, binding.mainSha, request.sequence);
		id = previous.id;
		origin = reusedP3Source(previous);
	} else {
		if (install && existsSync(output)) assert(restoring, unconfirmed);
		({ id, origin } = await prepareId(reader, env, request, wait, remaining, admission));
	}
	assert(remaining() > 0, "PREVIEW_CHILD_TIMEOUT");
	const parent = { ...binding, branchTipSha: source.branchTipSha, prepareRunId: id, ...origin,
		...(admission && { firstCandidate: admission }) };
	const frozen = request.sequence && existsSync(output);
	if (frozen) {
		const invalid = install ? unconfirmed : "PREVIEW_PARENT_SOURCE_INVALID";
		assert(isDeepStrictEqual(jsonObject(readFileSync(output, "utf8"), invalid), parent), invalid);
	}
	if (install) assert(origin, "PREVIEW_PREPARE_ORIGIN_UNKNOWN");
	// An accepted child on a later head is retained for reconciliation.
	// Its native number is already durable, but it cannot supply this install.
	if (request.initialWindow) assert(origin?.prepareHeadSha === binding.mainSha, p3SequenceError);
	if (request.sequence && !install) assert(Date.now() < p3Deadline, p3SequenceError);
	if (!frozen) {
		// The source, original response (or reused row), run and attempt
		// agree. Keep the last minute for finalising this receipt.
		request.initialWindow?.freezeOutput();
		writeJson(output, parent);
	}
	console.info(JSON.stringify({ prepareRun: id, status: "selected" }));
	if (request.sequence && !restoring && !frozen) return parent;
}

async function releaseSelected(output: string, env: NodeJS.ProcessEnv, injectedActions: Actions | undefined, wait: Wait, now: () => number,
	fresh?: Awaited<ReturnType<typeof preparePreviewRelease>>) {
	const request = parentRequest(output, env, "resolve");
	const { binding, samplingRelease, sequence } = request;
	// Read only the original selection until its exact uploaded bytes and
	// native attempt have been authenticated below. A combined invocation
	// has no upload receipt and must retain the full admission check.
	const checkResolve = fresh ? request.initialWindow?.freeze : request.initialWindow?.resolve;
	checkResolve?.();
	const path = join(env.RUNNER_TEMP!, parentFile);
	assert(existsSync(path), "PREVIEW_PARENT_SOURCE_MISSING");
	const selected = jsonObject(readFileSync(path, "utf8"), "PREVIEW_PARENT_SOURCE_INVALID");
	const install = sequence?.stage === "install";
	const buildStarted = now();
	let stepLeft = () => buildStarted + previewPrepareMinutes.buildWait * 60_000 - now();
	const remaining = () => Math.min(stepLeft(), request.initialWindow?.left() ?? Infinity);
	const actions = injectedActions ?? github(env, remaining);
	const parent = (atOutput = false) => request.initialWindow?.parent(env, route => actions.api(route), remaining, atOutput);
	parent();
	checkResolve?.();
	const checkFrozenSource = () => {
		// The workflow resolves after uploading Freeze's artifact. A combined
		// call has the producer's original value in hand.
		const parent = { id: binding.parentRunId, head_sha: binding.mainSha };
		const original = fresh ?? jsonObject(readReceipt(actions, parent, artifacts(actions, parent),
			`preview-parent-source-${binding.parentAttempt}`, parentFile), "PREVIEW_PARENT_SOURCE_INVALID");
		assert(isDeepStrictEqual(selected, original), "PREVIEW_PARENT_SOURCE_INVALID");
	};
	if (sequence && !install) {
		assert(matchesParent(selected, binding), "PREVIEW_PARENT_SOURCE_INVALID");
		checkFrozenSource();
		const prior = await existingP3Release(actions, binding.mainSha, sequence);
		assert(isDeepStrictEqual(selected, { ...binding, branchTipSha: binding.mainSha, prepareRunId: prior.id, ...reusedP3Source(prior) }) &&
			remaining() > 0 && Date.now() < p3Deadline, p3SequenceError);
		writeJson(output, prior.release);
		console.info(JSON.stringify({ prepareRun: prior.id, attempt: prior.release.source.attempt,
			mirrorRun: prior.mirrorRun, mirrorAttempt: prior.mirrorAttempt, status: "passed" }));
		return;
	}
	const { prepareOrigin: origin, prepareAttempt, prepareHeadSha, prepareRunId: id, branchTipSha, firstCandidate, ...identity } = selected;
	const checkCandidate = () => {
		const expected = request.initialWindow?.candidate(route => actions.api(route), remaining);
		assert(Object.hasOwn(selected,"firstCandidate") === !!expected && isDeepStrictEqual(firstCandidate,expected),p3SequenceError);
		return expected;
	};
	const expectedCandidate = checkCandidate();
	const extended = origin !== undefined || prepareAttempt !== undefined || prepareHeadSha !== undefined;
	assert(isDeepStrictEqual(identity, binding) && typeof branchTipSha === "string" && sha40.test(branchTipSha) &&
		positive(id) && (!extended || (install && (origin === "dispatched" || origin === "reused") &&
		positive(prepareAttempt) && typeof prepareHeadSha === "string" && sha40.test(prepareHeadSha))), "PREVIEW_PARENT_SOURCE_INVALID");
	assert(!samplingRelease || id === samplingRelease.run, "PREVIEW_PARENT_SOURCE_INVALID");
	const { sourceSha } = binding;
	const build = prepareWorkflow(actions, binding.slot);
	if (install) {
		const checkpoint = prepareCheckpoint(env, binding);
		const saved = existsSync(checkpoint) ? savedPrepare(checkpoint, binding, expectedCandidate) : undefined;
		assert((!saved || saved.id === id) && extended === Boolean(saved?.dispatched || saved?.reused), unconfirmed);
		checkFrozenSource();
		// Legacy receipts preserve a number for reconciliation, never a new
		// dispatch or an inferred attempt.
		assert(extended && saved, "PREVIEW_PREPARE_ORIGIN_UNKNOWN");
		if (request.initialWindow) assert(prepareHeadSha === binding.mainSha, p3SequenceError);
		const evidence = prepareOrigin(actions, build, saved);
		assert(isDeepStrictEqual(evidence, { prepareOrigin: origin, prepareAttempt, prepareHeadSha }),
			"PREVIEW_PARENT_SOURCE_INVALID");
		checkResolve?.();
	}
	const prepare = await poll(() => {
		const run: Run = actions.api(`actions/runs/${id}`);
		assert(run?.id === id, "PREVIEW_PREPARE_UNTRUSTED");
		if (install) assert(trusted(run, build) && run.run_attempt === prepareAttempt &&
			run.head_sha === prepareHeadSha, "PREVIEW_PREPARE_UNTRUSTED");
		// GitHub can expose the selected run before its queued metadata is populated.
		if (run.status === "queued") return undefined;
		assert(trusted(run, build) && (!samplingRelease || run.run_attempt === samplingRelease.attempt), "PREVIEW_PREPARE_UNTRUSTED");
		return completed(run) ? run : undefined;
	}, wait, remaining);
	const buildElapsedMinutes = (now() - buildStarted) / 60_000;
	stepLeft = remainingTime(previewPrepareMinutes.buildReadback, now);
	const listed = artifacts(actions, prepare);
	const plan = await preparePlan(actions, prepare, listed, binding.slot, sourceSha, binding.browserDeclarationSha256);
	if (sequence) assert(plan.status === "planned" && plan.previewRegistryPrefixSha256 === sequence.registry, p3SequenceError);
	const jobs = previewAttemptJobs(id, prepare.run_attempt, actions.api);
	const finished = Math.max(...jobs.map((job) => Date.parse(job.completed_at ?? "")));
	assert(Number.isFinite(finished) && finished >= Date.parse(prepare.run_started_at), "PREVIEW_PREPARE_TIME_INVALID");

	const mirrorMinutes = Math.min(previewPrepareMinutes.mirrorWait, previewPrepareMinutes.buildAndMirrorWait - buildElapsedMinutes);
	stepLeft = remainingTime(mirrorMinutes, now);
	const mirror = workflow(actions, "mirror-images.yml", "Mirror images", "workflow_run", `workflow_run | mirror-images | main | ${id}`);
	const manualMirror = { ...mirror, event: "workflow_dispatch", title: `workflow_dispatch | mirror-images | main | ${id} | ${prepare.run_attempt}` };
	const runsSince = (definition: Workflow, since: number): Run[] => {
		const created = encodeURIComponent(">=" + new Date(since).toISOString());
		const pages = actions.api(`actions/workflows/${definition.id}/runs?event=${definition.event}&branch=main&created=${created}&per_page=100`, true);
		return pages.flatMap((page: { workflow_runs: Run[] }) => page.workflow_runs);
	};
	const stale = new Set<number>();
	type MirrorReadMode = "current" | "automatic-retry" | "historical" | "historical-complete";
	type MirrorRelease = { release: ReturnType<typeof deploymentRelease>; mirrorRun: number; mirrorAttempt: number };
	const isHistorical = (mode: MirrorReadMode) => mode === "historical" || mode === "historical-complete";
	let pendingMirror: { run: Run; definition: Workflow; historical: boolean; producer: MirrorProducerIdentity } | undefined;
	const readMirror = (run: Run, definition: Workflow, mode: MirrorReadMode, selected?: MirrorProducerIdentity): MirrorRelease | typeof failedAutomaticMirror | undefined => {
		const historical = isHistorical(mode);
		let producer: ReturnType<typeof mirrorProducer>;
		try {
			assertSourceOnMain(actions.api(`compare/${run.head_sha}...${mainHead(actions)}`));
			producer = mirrorProducer(actions, run, definition, prepare, selected, mode === "automatic-retry");
		} catch (error) {
			if (selected || !historical || !(error instanceof Error) || ![
				"PREVIEW_MIRROR_JOB_INVALID", "PREVIEW_MIRROR_UNTRUSTED",
				"MIRROR_PREVIEW_JOB_INVALID", "MIRROR_RUN_SOURCE_NOT_ON_MAIN",
			].includes(error.message)) throw error;
			return;
		}
		if (producer === failedAutomaticMirror) return failedAutomaticMirror;
		if (!producer) {
			stale.add(run.id);
			return;
		}
		const { attempt, jobIdsByAttempt, uploadStatus } = producer;
		if (uploadStatus === "pending") {
			if (mode !== "historical-complete") pendingMirror ??= { run, definition, historical, producer: { attempt, jobIdsByAttempt } };
			return;
		}
		try {
			assert(uploadStatus === "success", "PREVIEW_MIRROR_JOB_INVALID");
			const text = readReceipt(actions, run, artifacts(actions, run), `mirror-receipt-${attempt}`, "mirror-receipt.json");
			const receipt = jsonObject(text, "PREVIEW_MIRROR_RECEIPT_INVALID") as MirrorReceipt;
			return { release: deploymentRelease(binding.branchSha256, sourceSha, prepare, plan, receipt), mirrorRun: run.id, mirrorAttempt: attempt };
		} catch (error) {
			if (!historical || !(error instanceof Error) || ![
				"PREVIEW_ARTIFACT_MISSING", "PREVIEW_ARTIFACT_INVALID", "PREVIEW_ARTIFACT_DIGEST_INVALID",
				"PREVIEW_MIRROR_IMAGE_MISMATCH", "PREVIEW_MIRROR_RECEIPT_INVALID", "PREVIEW_MIRROR_JOB_INVALID",
			].includes(error.message)) throw error;
			pendingMirror = undefined;
		}
	};
	const findReceipt = (runs: Run[], definition: Workflow, mode: MirrorReadMode = "current"): ReturnType<typeof readMirror> => {
		const historical = isHistorical(mode);
		for (const run of runs) {
			if (mode === "automatic-retry" && run?.display_title === definition.title &&
				!(Date.parse(run.created_at) < finished)) {
				// Reject malformed metadata for the same Prepare before reading historical receipts.
				assert(trusted(run, definition) && Number.isFinite(Date.parse(run.created_at)), "PREVIEW_MIRROR_UNTRUSTED");
				if (run.status !== "completed") completed(run);
			}
			if (!trusted(run, definition) || !(Date.parse(run.created_at) >= finished) || stale.has(run.id) || run.status !== "completed" ||
				(historical && run.conclusion !== "success")) continue;
			const receipt = readMirror(run, definition, mode);
			if (receipt || pendingMirror) return receipt;
		}
	};
	let polls = 0;
	let dispatchedAt: string | undefined;
	const result = await poll<NonNullable<ReturnType<typeof readMirror>>>(() => {
		polls++;
		const pending = pendingMirror;
		if (pending) {
			const { run, definition, historical, producer } = pending;
			const receipt = readMirror(run, definition, historical ? "historical" : "current", producer);
			if (receipt || pendingMirror) return receipt;
		}
		const runs = runsSince(mirror, finished);
		if (sequence) {
			const matching = runs.filter(run => run.display_title === mirror.title);
			assert(matching.length <= 1 && (!matching.length || trusted(matching[0]!, mirror)), p3SequenceError);
			return findReceipt(matching, mirror);
		}
		const mayReadHistorical = !dispatchedAt && binding.parentAttempt > 1;
		const automatic = findReceipt(runs, mirror, mayReadHistorical ? "automatic-retry" : "current");
		const automaticFailed = automatic === failedAutomaticMirror;
		if (!automaticFailed && (automatic || pendingMirror)) return automatic;
		// A prior attempt's manual mirror can finish even while the automatic one is queued.
		if (mayReadHistorical) {
			const historical = runsSince(manualMirror, finished).filter((run) => run.id !== pending?.run.id);
			// After a terminal failure, only an already usable receipt can rescue this retry.
			const previous = findReceipt(historical, manualMirror, automaticFailed ? "historical-complete" : "historical");
			if (previous || pendingMirror) return previous;
		}
		assert(!automaticFailed, "PREVIEW_CHILD_FAILED");
		if (!dispatchedAt && runs.some((run) => trusted(run, mirror) && Date.parse(run.created_at) >= finished &&
			run.status !== "completed" && run.conclusion == null)) return;
		if (polls >= 2) {
			if (!dispatchedAt) {
				parent();
				checkResolve?.();
				dispatchedAt = dispatchMirror(actions, env, binding, prepare, manualMirror);
			}
			return findReceipt(runsSince(manualMirror, Math.floor(Date.parse(dispatchedAt) / 1000) * 1000), manualMirror);
		}
	}, wait, remaining);
	assert(result !== failedAutomaticMirror, "PREVIEW_CHILD_FAILED");
	if (install) {
		const current: Run = actions.api(`actions/runs/${id}`);
		assert(trusted(current, build) && current.id === id && current.run_attempt === prepare.run_attempt &&
			current.head_sha === prepare.head_sha && completed(current), "PREVIEW_PREPARE_UNTRUSTED");
	}
	parent(true);
	const verified = firstCandidate ? checkCandidate() : undefined;
	if (fresh) request.initialWindow?.freeze();
	else request.initialWindow?.resolveOutput();
	if (verified) assert(env.GITHUB_OUTPUT, p3SequenceError);
	writeJson(output, result.release);
	if (verified) {
		const { artifact, digest } = verified.daily;
		writeFileSync(env.GITHUB_OUTPUT!, `first_daily=${artifact} ${digest}\n`, { flag: "a" });
	}
	console.info(JSON.stringify({ prepareRun: id, attempt: prepare.run_attempt, mirrorRun: result.mirrorRun, mirrorAttempt: result.mirrorAttempt, status: "passed" }));
}

export async function previewRelease(output: string, env: NodeJS.ProcessEnv, actions?: Actions, wait: Wait = waitForChild, now = monotonicNow) {
	assert(output && env.RUNNER_TEMP, "PREVIEW_EXECUTOR_UNTRUSTED");
	const path = join(env.RUNNER_TEMP, parentFile);
	const fresh = existsSync(path) ? undefined : await preparePreviewRelease(path, env, actions, wait, now);
	return releaseSelected(output, env, actions, wait, now, fresh);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	Promise.resolve().then(async () => {
		const { parentRunId, parentAttempt } = protectedExecutor(process.argv.at(-1) ?? "", process.env);
		const { inputs } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
		const [run, attempt, site, source, ...extra] = (previewSiteCheck(previewSlot(inputs?.slot), process.env.PREVIEW_SITE_PRECHECK) ?? "").split("/");
		const matched = inputs?.command === "sample-browser-source"
			? site === "sample" && sha40.test(source ?? "") && extra.length === 2
			: p3SequenceRequest(inputs, process.env.GITHUB_RUN_ATTEMPT)
				? isPreviewP3SequenceSiteCheck([run, attempt, site, source, ...extra].join("/"))
				: (site === "none" || typeof site === "string" && sha40.test(site)) && source === undefined;
		assert(run === String(parentRunId) && attempt === String(parentAttempt) && matched, "PREVIEW_BROWSER_SITE_INVALID");
		if (process.argv[2] === "prepare") {
			assert(process.argv.length === 4, "PREVIEW_ARGUMENTS_INVALID");
			return preparePreviewRelease(process.argv[3]!, process.env);
		}
		assert(process.argv.length === 3, "PREVIEW_ARGUMENTS_INVALID");
		return releaseSelected(process.argv[2]!, process.env, undefined, waitForChild, monotonicNow);
	}).catch((error) => {
		const message = error instanceof Error ? error.message : "";
		console.error(message === p3ScopeError || /^(PREVIEW|MIRROR)_[A-Z_]+$/u.test(message) ? message : "PREVIEW_RELEASE_REJECTED");
		process.exitCode = 1;
	});
}
