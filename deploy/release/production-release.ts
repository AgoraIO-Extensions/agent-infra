import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { listBlockers } from "../../scripts/dev-agents/state.mjs";
import type { Receipt } from "../ack/production-deploy.ts";
import { planForMirrorPublication, validatePublicationRun } from "./image-mirror.ts";
import { completeListing, github } from "./pr-gate-receipt.mjs";
import { previewArtifactReader } from "./preview-artifact.ts";
import { productionAttemptJobs, targetStatus } from "./queue-status.mjs";
import { readHistoricalBaselineVerify } from "./production-baseline-history.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const sha = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const version = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const workflow = "deploy-production.yml";
const id = /^[1-9]\d{0,14}$/u;
type Candidate = {
	sourceSha: string;
	version: string;
	sdkDigest?: string;
	workerDigest?: string;
	supportsCompatibility: boolean;
	run: number;
	attempt: number;
};
type Queue = ReturnType<typeof targetStatus>;
type Deployed = { run?: number; attempt?: number; revision?: number; version?: string | null; sourceSha?: string; rollback?: boolean; conflictingReceipt?: boolean; publication?: Partial<NonNullable<Receipt["publication"]>> };
type DecisionInput = {
	sourceSha: string;
	queue: { status: string; active: unknown[]; deployed?: Deployed; failure?: { run: number } | null };
	receipt?: Receipt;
	candidate?: Candidate;
	contains: (ancestor: string, descendant: string) => boolean;
	emergency?: boolean;
};

const hold = (reason: string) => ({ action: "wait", reason });

function verifyAdoption(receipt: Receipt | undefined, deployed: Deployed | undefined) {
	const observation = receipt?.sdkSessionWrite;
	return receipt?.kind === "agent-infra-production-deploy" && receipt.schemaVersion === 1 &&
		receipt.command === "verify" && receipt.phase === "plan" && receipt.passed === true &&
		sha.test(receipt.sourceSha ?? "") && deployed && !deployed.conflictingReceipt && receipt.sourceSha === deployed.sourceSha &&
		(receipt.version ?? null) === deployed.version &&
		(deployed.publication?.runId === undefined || deployed.publication.runId === receipt.publication?.runId) &&
		(deployed.publication?.attempt === undefined || deployed.publication.attempt === receipt.publication?.attempt) &&
		observation && observation.revision === deployed.revision &&
		Number.isSafeInteger(observation.revision) && observation.revision > 0 &&
		Number.isSafeInteger(receipt.publication?.runId) && receipt.publication!.runId > 0 &&
		Number.isSafeInteger(receipt.publication?.attempt) && receipt.publication!.attempt > 0 &&
		typeof observation.dualAdmission === "boolean" && digest.test(observation.sdkDigest) &&
		digest.test(observation.workerDigest) &&
		(observation.phase === "legacy" || (["compatibility", "enabled"].includes(observation.phase) &&
			observation.dualAdmission && ["eci", "acs"].includes(observation.sessionCompute) &&
			/^[a-f0-9]{64}$/u.test(observation.installationSha256 ?? "") && version.test(receipt.version ?? "")));
}

function deployment(receipt: Candidate, phase: "unchanged" | "compatibility" | "enabled" = "unchanged", baseline?: number) {
	return {
		action: "deploy",
		sourceSha: receipt.sourceSha,
		version: receipt.version,
		phase,
		command: ["gh", "workflow", "run", workflow, "--repo", repository, "--ref", "main",
			"-f", "command=deploy", "-f", `version=${receipt.version}`,
			...(phase === "unchanged" ? [] : ["-f", `sdk_session_write_phase=${phase}`, "-f", `revision=${baseline}`])],
	};
}

// The queue and Verify must describe the same adoption. Consult the phase before
// ancestry so a newer Daily Gate cannot move an unfinished transition.
export function productionReleaseDecision({ sourceSha, queue, receipt, candidate, contains, emergency }: DecisionInput) {
	assert(sha.test(sourceSha), "expected the frozen candidate's full source SHA");
	if (queue.active.length || queue.status === "running" || queue.status === "queued") return hold("production-busy");
	if (queue.status === "chain-failed") return { action: "investigate", run: queue.failure?.run };
	if (queue.deployed?.rollback && !emergency) return hold("rollback-paused");
	if (queue.status !== "idle" || !receipt?.sdkSessionWrite || !receipt.sourceSha || !verifyAdoption(receipt, queue.deployed)) return hold("adoption-unproven");
	const adopted = receipt.sdkSessionWrite;
	if (adopted.phase === "compatibility" && receipt.sourceSha !== sourceSha)
		return emergency ? hold("compatibility-target-changed")
			: { action: "continue", sourceSha: receipt.sourceSha, version: receipt.version, revision: adopted.revision };
	if (adopted.phase !== "compatibility" && contains(sourceSha, receipt.sourceSha))
		return { action: "complete", sourceSha: receipt.sourceSha, version: receipt.version, revision: adopted.revision };
	if (!candidate) return { action: "publication", sourceSha, ...(adopted.phase === "compatibility" && { version: receipt.version }) };
	if (candidate.sourceSha !== sourceSha || !version.test(candidate.version) || !digest.test(candidate.sdkDigest ?? "") ||
		!digest.test(candidate.workerDigest ?? "")) return hold("publication-unproven");
	if (adopted.phase === "compatibility") {
		if (candidate.version !== receipt.version || candidate.sdkDigest !== adopted.sdkDigest ||
			candidate.workerDigest !== adopted.workerDigest || candidate.run !== receipt.publication?.runId ||
			candidate.attempt !== receipt.publication?.attempt) return hold("compatibility-target-changed");
		return deployment(candidate, "enabled", adopted.revision);
	}
	if (adopted.phase === "legacy" && adopted.dualAdmission && adopted.sdkDigest !== candidate.sdkDigest) {
		if (!candidate.supportsCompatibility || candidate.workerDigest === adopted.workerDigest)
			return hold("app-compatibility-unproven");
		return deployment(candidate, "compatibility", adopted.revision);
	}
	return deployment(candidate);
}

function git(cwd: string, args: string[]) {
	return execFileSync("git", ["--no-replace-objects", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function contains(cwd: string, ancestor: string, descendant: string) {
	const result = spawnSync("git", ["--no-replace-objects", "merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" });
	assert(result.status === 0 || result.status === 1, "source ancestry unavailable");
	return result.status === 0;
}

function supportsCompatibility(cwd: string, source: string) {
	const checks = [
		["deploy/ack/template-validation.mjs", "export { readSdkSessionWriteApprovalsV1 }"],
		["deploy/ack/chart/templates/api.yaml", "AGENT_INFRA_SDK_SESSION_WRITE_PHASE"],
		["deploy/ack/chart/templates/worker.yaml", "AGENT_INFRA_SDK_SESSION_WRITE_PHASE"],
		["apps/platform-api/src/deployment-entry.ts", "await readSdkSessionWriteApprovalsV1("],
		["apps/platform-worker/src/deployment-entry.ts", "await readSdkSessionWriteApprovalsV1("],
	];
	return checks.every(([file, code]) => {
		try {
			return git(cwd, ["show", `${source}:${file}`]).includes(code);
		} catch {
			return false;
		}
	});
}

function successfulRun(runId: string | number, file: string, title: (run: any) => boolean, api: typeof github) {
	assert(id.test(String(runId)), "invalid Actions run ID");
	const run = api(`actions/runs/${runId}`);
	assert(String(run.id) === String(runId) && run.repository?.full_name === repository &&
		run.head_repository?.full_name === repository && run.head_branch === "main" &&
		run.path?.split("@")[0] === `.github/workflows/${file}` &&
		run.status === "completed" && run.conclusion === "success" && id.test(run.run_attempt) &&
		title(run), "expected the latest successful production workflow attempt");
	return run;
}

function verifiedProductionJobs(run: ReturnType<typeof successfulRun>, api: typeof github) {
	try {
		const jobs = productionAttemptJobs(run, api);
		const plan = jobs.filter(job => job.name === "Plan" && job.status === "completed" && job.conclusion === "success");
		const steps = plan[0]?.steps?.filter((step: any) => step.name === "Plan") ?? [];
		const [step] = steps;
		return plan.length === 1 && steps.length === 1 && step.status === "completed" && step.conclusion === "success" &&
			Date.parse(run.run_started_at) <= Date.parse(step.started_at) &&
			Date.parse(step.started_at) <= Date.parse(step.completed_at) &&
			Date.parse(step.completed_at) <= Date.parse(run.updated_at) &&
			jobs.length === 4 && ["candidate", "Approve", "Apply"].every(name =>
				jobs.filter(job => job.name === name && job.status === "completed" && job.conclusion === "skipped").length === 1);
	} catch {
		return false;
	}
}

function observation(runId: string, queue: Queue, api: typeof github, artifacts: ReturnType<typeof previewArtifactReader>): Receipt | undefined {
	const write = queue.settledWrite;
	if (!write || !runId || queue.verifyRuns.some(run => run.status !== "completed")) return;
	const prior = successfulRun(write.run, workflow,
		run => run.event === "workflow_dispatch" && run.display_title === `workflow_dispatch | deploy-production | ${write.command}`, api);
	assert(prior.run_attempt === write.attempt, "production write attempt changed");
	if (prior.run_started_at !== write.startedAt || prior.updated_at !== write.endedAt) return;
	const completedWrite = Date.parse(write.verifyAfter);
	const relevant = queue.verifyRuns.map(run => ({
		run, started: Date.parse(run.run_started_at), ended: Date.parse(run.updated_at),
	})).filter(({ ended }) => !(ended < completedWrite));
	if (relevant.some(({ started, ended }) => !(started <= ended))) return;
	relevant.sort((left, right) => right.started - left.started);
	const [latest, ...earlier] = relevant;
	// Overlapping checks may see different rollout states. A successful Verify
	// has to start after earlier checks finish before it can settle adoption.
	if (!latest || latest.started <= completedWrite || String(latest.run.id) !== runId ||
		latest.run.conclusion !== "success" || earlier.some(({ ended }) => ended >= latest.started)) return;
	const verify = successfulRun(runId, workflow,
		run => run.event === "workflow_dispatch" && run.display_title === "workflow_dispatch | deploy-production | verify", api);
	if (verify.run_attempt !== latest.run.run_attempt || verify.run_started_at !== latest.run.run_started_at ||
		verify.updated_at !== latest.run.updated_at) return;
	const text = artifacts.read(verify.id, `deploy-plan-receipt-${verify.run_attempt}`, "deploy-receipt.json");
	assert(text, "Verify receipt unavailable");
	const receipt: Receipt = JSON.parse(text);
	assert(receipt.run?.id === String(verify.id) && receipt.run.attempt === String(verify.run_attempt) &&
		sha.test(verify.head_sha ?? "") && receipt.executor?.sha === verify.head_sha && receipt.executor?.dispatchSha === verify.head_sha,
	"Verify receipt does not match its workflow attempt");
	const sdk = receipt.sdkSessionWrite;
	if (write.adoption && (!sdk || !isDeepStrictEqual(write.adoption, receipt.productionAdoption) ||
		write.adoption.phase !== sdk.phase || write.adoption.sdkDigest !== sdk.sdkDigest ||
		write.adoption.workerDigest !== sdk.workerDigest || receipt.revisionBefore !== write.adoption.revision ||
		(receipt.revisionAfter !== undefined && receipt.revisionAfter !== write.adoption.revision) ||
		receipt.sourceSha !== write.adoption.sourceSha || receipt.version !== write.adoption.version ||
		!isDeepStrictEqual(receipt.publication, write.adoption.publication) || !verifiedProductionJobs(verify, api))) return;
	return receipt;
}

async function publication(sourceSha: string, mirrorId: string, api: typeof github, artifacts: ReturnType<typeof previewArtifactReader>, cwd: string): Promise<Candidate> {
	const mirror = successfulRun(mirrorId, "mirror-images.yml", run =>
		["workflow_run", "workflow_dispatch"].includes(run.event) &&
		run.display_title?.startsWith(`${run.event} | mirror-images | main | `), api);
	const jobs = completeListing(api(`actions/runs/${mirror.id}/attempts/${mirror.run_attempt}/jobs?per_page=100`,
		["--paginate", "--slurp"]), "jobs", "mirror attempt jobs unavailable");
	const manual = mirror.event === "workflow_dispatch";
	const pattern = manual ? /^workflow_dispatch \| mirror-images \| main \| ([1-9]\d*) \| ([1-9]\d*)$/u
		: /^mirror publication ([1-9]\d*) attempt ([1-9]\d*)$/u;
	const matches = manual
		? jobs.filter(job => job.conclusion === "success" && job.name === "mirror").map(() => pattern.exec(mirror.display_title))
		: jobs.filter(job => job.conclusion === "success").map(job => pattern.exec(job.name)).filter(Boolean);
	assert(matches.length === 1 && matches[0], "mirror publication job not proven");
	const [, runId, attempt] = matches[0];
	if (!manual) assert(mirror.display_title === `workflow_run | mirror-images | main | ${runId}`, "mirror source run mismatch");
	const producer = api(`actions/runs/${runId}`);
	const source = validatePublicationRun(producer, runId, attempt);
	const tag = producer.head_branch;
	assert(source === sourceSha && producer.head_sha === source && producer.event === "push" && version.test(tag) &&
		git(cwd, ["rev-parse", `refs/tags/${tag}^{commit}`]) === source, "candidate does not match the published tag");
	const plan = await planForMirrorPublication(runId, attempt,
		(path, paginate) => api(path.startsWith("compare/") ? path + "?per_page=1" : path, paginate ? ["--paginate", "--slurp"] : []),
		async (name, file) => {
			const bytes = artifacts.read(Number(runId), name, file);
			assert(bytes, "publication receipt unavailable");
			return bytes;
		},
	);
	const text = artifacts.read(mirror.id, `mirror-receipt-${mirror.run_attempt}`, "mirror-receipt.json");
	assert(text, "mirror receipt unavailable");
	const receipt = JSON.parse(text);
	assert(plan.status === "planned" && plan.sourceSha === source && receipt.status === "passed" &&
		receipt.sourceSha === source && !receipt.previewSlot && Array.isArray(receipt.images) &&
		plan.images.every(image => receipt.images.some(result => result.name === image.name &&
			result.digest === image.digest && ["copied", "present"].includes(result.status))), "candidate mirror receipt mismatch");
	return { sourceSha: source, version: tag, sdkDigest: plan.images.find(image => image.name === "agent-runtime-codex")?.digest,
		workerDigest: plan.images.find(image => image.name === "platform-worker")?.digest, run: Number(runId), attempt: Number(attempt),
		supportsCompatibility: supportsCompatibility(cwd, source) };
}

function adoptedQueue(queue: Queue, receipt: Receipt | undefined): DecisionInput["queue"] {
	const deployed: Deployed | undefined = queue.deployed ?? undefined;
	if (!queue.settledWrite || deployed?.conflictingReceipt || !receipt?.sourceSha || !receipt.sdkSessionWrite) return queue;
	// Fill gaps from a fresh Verify while keeping every value reported by Apply.
	// The decision must still compare each retained field with the Verify.
	return { ...queue, deployed: { ...deployed,
		sourceSha: deployed?.sourceSha ?? receipt.sourceSha,
		version: deployed?.version === undefined ? (receipt.version ?? null) : deployed.version,
		revision: deployed?.revision ?? receipt.sdkSessionWrite.revision } };
}

function correctedSource(queue: Queue, blockers: typeof listBlockers): string | undefined {
	const failure = queue.failure;
	const reconciliation = failure?.beforeApply ?? failure?.applyReconciled ??
		(queue.baselineConfirmation && failure?.endedAt ? { endedAt: failure.endedAt } : undefined);
	if (!reconciliation || !(queue.settledWrite || queue.baselineConfirmation)) return;
	const blocker = blockers().find(record => record.key === "deploy-production");
	const requiresBinding = !!queue.baselineConfirmation;
	if (blocker?.status !== "located" || blocker.investigator !== "releaser" ||
		((requiresBinding || blocker.failureAttempt !== undefined) && blocker.failureAttempt !== `${failure.run}/${failure.attempt}`) ||
		((requiresBinding || blocker.failureWindow !== undefined) && blocker.failureWindow !== `${failure.startedAt}/${failure.endedAt}`) ||
		!(Date.parse(blocker.updatedAt) > Date.parse(reconciliation.endedAt))) return;
	const corrected = /^已修正生产 (Plan|Apply) ([1-9]\d*)\/([1-9]\d*) ([0-9a-f]{40})。\s*\S/u.exec(blocker.conclusion ?? "");
	const stage = failure.beforeApply || queue.baselineConfirmation ? "Plan" : "Apply";
	if (corrected?.[1] === stage && corrected[2] === String(failure.run) && corrected[3] === String(failure.attempt)) return corrected[4];
}

export async function readProductionRelease(sourceSha: string, verifyRun: string, mirrorRun?: string, {
	api = github, artifacts = previewArtifactReader(process.env, process.env.GH_TOKEN, tmpdir()),
	cwd = process.cwd(), emergency = false, blockers = listBlockers, logs, baselineAuditTarget, baselineAuthorizedSource,
}: { api?: typeof github; artifacts?: ReturnType<typeof previewArtifactReader>; cwd?: string; emergency?: boolean;
	blockers?: typeof listBlockers; logs?: (id: number) => string; baselineAuditTarget?: string; baselineAuthorizedSource?: string } = {}) {
	assert(sha.test(sourceSha), "expected the frozen candidate's full source SHA");
	assert(baselineAuditTarget === undefined || /^c[0-9a-f]{32}:[a-z0-9-]{2,32}$/u.test(baselineAuditTarget), "invalid baseline audit target");
	assert(baselineAuthorizedSource === undefined || sha.test(baselineAuthorizedSource), "invalid frozen candidate in the baseline assignment");
	const queue = (): Queue => targetStatus("production", { api, receipts: artifacts, logs });
	const input = { sourceSha, contains: (ancestor: string, descendant: string) => contains(cwd, ancestor, descendant), emergency };
	const inspect = (snapshot: Queue, candidate?: Candidate) => {
		const stopped = () => {
			const decision = productionReleaseDecision({ ...input, queue: snapshot });
			if (decision.action !== "investigate" || !snapshot.baselineConfirmation) return decision;
			try {
				const currentVerify = readHistoricalBaselineVerify(snapshot.verifyRuns, verifyRun, api, artifacts);
				return { ...decision, baselineConfirmation: { ...snapshot.baselineConfirmation, currentVerify } };
			} catch {
				return { ...decision, baselineConfirmation: snapshot.baselineConfirmation };
			}
		};
		if (snapshot.active.length || (snapshot.deployed?.rollback && !emergency)) return stopped();
		const correction = snapshot.status === "chain-failed" ? correctedSource(snapshot, blockers) : undefined;
		if (snapshot.baselineConfirmation) {
			if (!baselineAuditTarget || baselineAuthorizedSource !== sourceSha || correction !== sourceSha || emergency) return stopped();
			try {
				const verify = readHistoricalBaselineVerify(snapshot.verifyRuns, verifyRun, api, artifacts);
				assert(verify.snapshot && !verify.snapshot.baseline.marker, "baseline already consumed or unobserved");
				const native = artifacts.read(verify.run, `deploy-plan-receipt-${verify.attempt}`, "deploy-receipt.json");
				const receipt = JSON.parse(native!) as Receipt;
				const decision = productionReleaseDecision({ ...input, receipt, candidate,
					queue: { ...snapshot, status: "idle", deployed: { ...verify.adoption } } });
				if (decision.action === "deploy")
					decision.command.push("-f", `baseline_confirmation=${verifyRun}:${baselineAuditTarget}:${sourceSha}`);
				return { ...decision, baselineConfirmation: { ...snapshot.baselineConfirmation, currentVerify: verify } };
			} catch {
				return stopped();
			}
		}
		if (snapshot.status !== "idle" && !correction) return stopped();
		const receipt = observation(verifyRun, snapshot, api, artifacts);
		// The failure remains visible to the queue and patrol. Only this
		// reconciled attempt can continue through the remaining release gates.
		const eligible = correction ? { ...snapshot, status: "idle" } : snapshot;
		const decision = productionReleaseDecision({ ...input, queue: adoptedQueue(eligible, receipt), receipt, candidate });
		const compatible = receipt?.sdkSessionWrite?.phase === "compatibility";
		const correctedTarget = compatible ? receipt.sourceSha : sourceSha;
		if (!correction || correction === correctedTarget || decision.action === "wait") return decision;
		if (compatible || candidate) return stopped();
		if (decision.action === "complete") return decision;
		const main = api("git/ref/heads/main");
		if (main.ref !== "refs/heads/main" || main.object?.type !== "commit" ||
			!sha.test(main.object.sha ?? "") || !input.contains(sourceSha, main.object.sha)) return hold("source-unproven");
		return { action: "recheck-input", run: snapshot.failure!.run, attempt: snapshot.failure!.attempt, sourceSha };
	};

	const current = queue();
	const decision = inspect(current);
	if (!mirrorRun || decision.action !== "publication") return decision;
	const candidate = await publication(sourceSha, mirrorRun, api, artifacts, cwd);
	const latest = queue();
	const confirmed = inspect(latest, candidate);
	if (confirmed.action === "investigate" || confirmed.action === "wait") return confirmed;
	if (!isDeepStrictEqual(latest.settledWrite, current.settledWrite) ||
		!isDeepStrictEqual(latest.deployed, current.deployed) ||
		!isDeepStrictEqual(confirmed.baselineConfirmation, decision.baselineConfirmation)) return hold("production-baseline-moved");
	return confirmed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const args = process.argv.slice(2);
		const emergency = args[0] === "--emergency";
		const baselineAssignment = args[0] === "--daily-baseline-5758";
		const baselineAuthorizedSource = baselineAssignment ? args[1] : undefined;
		const [sourceSha, verifyRun, mirrorRun, baselineAuditTarget] = args.slice(emergency ? 1 : baselineAssignment ? 2 : 0);
		console.log(JSON.stringify(await readProductionRelease(sourceSha, verifyRun, mirrorRun || undefined,
			{ emergency, baselineAuditTarget, baselineAuthorizedSource }), null, 2));
	} catch (error) {
		console.error(error instanceof assert.AssertionError ? error.message : "production release evidence unavailable");
		process.exitCode = 1;
	}
}
