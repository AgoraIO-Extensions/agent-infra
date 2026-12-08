import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { readLegacyOperationBindings, verifyArchivedLegacyMeasurements, type ArchivedLegacyObservation,
	type LegacyLogReader, type LegacyOperationBinding } from "./production-preflight-legacy-evidence.ts";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import { measurementTupleKey, type createPreflightAttemptStore, type MeasurementTuple, type LegacyMeasurementEvidence, type PreflightAttempt } from "./preflight-attempts.ts";
import { verifyProtocolReceiver } from "./production-template-readback.ts";
import { productionPreflightProtocolVersion } from "./production-template-measurement.ts";
import { approvedAgentVolumeBatch, approvedPolicySha256 } from "./production-agent-volume-reclamation.ts";
import type { Receipt } from "./production-deploy.ts";

type LegacyRange = Parameters<ReturnType<typeof createPreflightAttemptStore>["recordLegacyUnknownRange"]>[0];
type Cutover = {
	schemaVersion: 1;
	kind: "agent-infra-production-preflight-cutover";
	executorSha: string;
	boundaryRef: string;
	evidenceSha256: string;
	legacyRuns: { run: number; attempt: number; executorSha: string;
		receipt: { phase: "plan" | "apply"; id: number; digest: string };
		archiveProof?: { plan: { id: number; digest: string }; log: { uid: string; outputSha256: string }; bindings?: LegacyOperationBinding[] } }[];
	measurements: Record<string, "no-prior-attempt" | "unknown">;
	unknownRanges: LegacyRange[];
	legacyReceivers?: ReceiverIdentity[];
};

type ReceiverIdentity = { kind: "Pod" | "Job"; name: string; uid: string };
type ReceiverReader = (kind: ReceiverIdentity["kind"], name: string) => string;

function confirmLegacySendersRetired(raw: string, known: ReceiverIdentity[], read: ReceiverReader,
	verifyCurrent: (item: ReceiverIdentity, observed: string) => boolean) {
	const unavailable = "PREFLIGHT_CUTOVER_SENDER_INVENTORY_UNAVAILABLE";
	const listing = JSON.parse(raw);
	assert(listing?.kind === "List" && !listing.metadata?.continue && Array.isArray(listing.items) &&
		Array.isArray(known) && known.length <= 100, unavailable);
	const candidates = [...known];
	for (const workload of listing.items) {
		assert(["Pod", "Job"].includes(workload?.kind) && workload.metadata?.namespace === "agent-infra" &&
			typeof workload.metadata.name === "string" && workload.metadata.uid, unavailable);
		const pod = workload.kind === "Pod" ? workload : workload.spec?.template;
		if (!/^(?:ack|sandbox)-preflight-/u.test(workload.metadata.name) && !pod?.metadata?.labels?.["agent-infra.validation-owner"]) continue;
		candidates.push({ kind: workload.kind, name: workload.metadata.name, uid: workload.metadata.uid });
	}
	const seen = new Map<string, ReceiverIdentity>();
	const pinned = new Set(known.map(item => JSON.stringify([item.kind, item.name])));
	for (const item of candidates) {
		assert((item.kind === "Pod" || item.kind === "Job") && /^[a-z0-9][-a-z0-9.]{0,252}$/u.test(item.name) &&
			/^[A-Za-z0-9][-A-Za-z0-9._:]{0,127}$/u.test(item.uid) && Object.keys(item).length === 3, unavailable);
		const key = JSON.stringify([item.kind, item.name]);
		const previous = seen.get(key);
		assert(!previous || previous.uid === item.uid, unavailable);
		if (previous) continue;
		const current = read(item.kind, item.name).trim();
		// A pinned old receiver must cease to exist. Discovery can also find independently bound protocol receivers.
		assert(!current || (!pinned.has(key) && verifyCurrent(item, current)), "PREFLIGHT_CUTOVER_LEGACY_SENDER_LIVE");
		seen.set(key, item);
	}
	// Discovery is rechecked at Apply. An original recovered and removed between phases does not alter the old facts.
	return [...seen.entries()].filter(([key]) => pinned.has(key)).map(([, item]) => item)
		.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

type HistoryWindow = { sourcePublishedAt: string; currentRun: number };
const historyUnconfirmed = "PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED";
const sha40 = /^[a-f0-9]{40}$/u;
const workflowPath = ".github/workflows/deploy-production.yml";
type Reader = ReturnType<typeof previewArtifactReader>;
type HistoryJob = {
	name: string; status: string; conclusion: string; run_id: number; run_attempt: number; head_sha: string;
	steps?: { name: string; conclusion: string }[];
};

function readHistoricalArtifact(reader: Reader, run: number, attempt: number, executorSha: string,
	repositoryId: number, phase: "plan" | "apply") {
	let stored: ReturnType<Reader["readVerified"]>;
	let receipt: unknown;
	try {
		stored = reader.readVerified(run, `deploy-${phase}-receipt-${attempt}`, "deploy-receipt.json");
		receipt = stored && JSON.parse(stored.text);
	} catch {
		throw new Error(historyUnconfirmed);
	}
	assert(stored?.run?.id === run && stored.run.head_sha === executorSha && stored.run.head_branch === "main" &&
		stored.run.repository_id === repositoryId && stored.run.head_repository_id === repositoryId &&
		Number.isSafeInteger(stored.id) && stored.id > 0 && /^sha256:[a-f0-9]{64}$/u.test(stored.digest), historyUnconfirmed);
	return { receipt, evidence: { run: String(run), attempt: String(attempt), executorSha, id: String(stored.id), digest: stored.digest } };
}

function readHistoricalReceipt(reader: Reader, run: number, attempt: number, executorSha: string,
	repositoryId: number, phase: "plan" | "apply") {
	const artifact = readHistoricalArtifact(reader, run, attempt, executorSha, repositoryId, phase);
	const receipt = artifact.receipt as Receipt;
	assert(receipt?.schemaVersion === 1 && receipt.kind === "agent-infra-production-deploy" && receipt.phase === phase &&
		receipt.run?.id === String(run) && receipt.run?.attempt === String(attempt), historyUnconfirmed);
	return { ...artifact, receipt };
}

function verifyHistoricalVolumeApply(reader: Reader, run: number, attempt: number, executorSha: string,
	repositoryId: number, jobs: HistoryJob[], nativeConclusion: string) {
	const verifyJob = (name: "Plan" | "Apply", conclusion: string) => {
		const matching = jobs.filter(job => job.name === name);
		const [job] = matching;
		const step = (name: string, result: string) => job.steps?.some(item => item.name === name && item.conclusion === result);
		assert(matching.length === 1 && job.run_id === run && job.run_attempt === attempt && job.head_sha === executorSha &&
			job.conclusion === conclusion && step("Download trusted executor code", "success") &&
			step(name, conclusion) && step(`Upload ${name.toLowerCase()} receipt`, "success"), historyUnconfirmed);
	};
	assert(nativeConclusion === "success" || nativeConclusion === "failure", historyUnconfirmed);
	verifyJob("Plan", "success");
	verifyJob("Apply", nativeConclusion);
	const plan = readHistoricalArtifact(reader, run, attempt, executorSha, repositoryId, "plan");
	const apply = readHistoricalArtifact(reader, run, attempt, executorSha, repositoryId, "apply");
	const bound = (receipt: unknown, stage: string) => {
		const value = receipt as { stage: string; approvedSha256: string; policySha256: string; planSha256: string; counts: Record<string, number> };
		const counts = value?.counts;
		assert(value?.stage === stage && Object.keys(value).length === 5 &&
			value.approvedSha256 === approvedAgentVolumeBatch.sha256 && value.policySha256 === approvedPolicySha256 &&
			typeof value.planSha256 === "string" && /^[a-f0-9]{64}$/u.test(value.planSha256) &&
			counts && Object.keys(counts).sort().join() === "changed,completed,pending,reconcilable,retained,unknown" &&
			Object.values(counts).every(count => Number.isSafeInteger(count) && count >= 0) &&
			Object.values(counts).reduce((sum, count) => sum + count, 0) === approvedAgentVolumeBatch.count, historyUnconfirmed);
		return value;
	};
	const approved = bound(plan.receipt, "apply-preflight-completed");
	const refused = apply.receipt && typeof apply.receipt === "object" &&
		Object.keys(apply.receipt).length === 1 && "stage" in apply.receipt && apply.receipt.stage === "apply-refused";
	if (!refused || nativeConclusion !== "failure") {
		const successful = nativeConclusion === "success";
		const result = bound(apply.receipt, successful ? "apply-completed" : "apply-incomplete");
		assert(result.planSha256 === approved.planSha256 && (result.counts.unknown === 0) === successful, historyUnconfirmed);
	}
	assert(plan.evidence.id !== apply.evidence.id, historyUnconfirmed);
	return [plan.evidence, apply.evidence];
}

function verifyPreProtectionSource(reader: Reader, executor: string, tree: string) {
	const commit = reader.json(`git/commits/${executor}`);
	assert(commit?.sha === executor && commit.tree?.sha === tree, historyUnconfirmed);
	// The workflow runs the exact protected executor. Its Apply awaits recovery before building a protection
	// file, and protocol 1 requires that file before reserving a new submission. No historic code is executed here.
	for (const path of [workflowPath, "deploy/ack/production-deploy.ts", "deploy/ack/production-template-readback.ts",
		"deploy/ack/production-template-measurement.ts"]) {
		const bytes = readFileSync(new URL(`../../${path}`, import.meta.url));
		const localBlob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
		const original = reader.json(`contents/${path}?ref=${executor}`);
		assert(original?.type === "file" && original.path === path && original.sha === localBlob, historyUnconfirmed);
	}
}

function verifyPreProtectionRejection(reader: Reader, plan: ReturnType<typeof readHistoricalReceipt>,
	apply: ReturnType<typeof readHistoricalReceipt>, jobs: HistoryJob[], nativeConclusion: string) {
	const original = plan.receipt;
	const rejected = apply.receipt;
	const { executorSha, run, attempt } = apply.evidence;
	const tool = original.preflightTool;
	const keys = original.preflightMeasurementKeys;
	const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
	const cleanHistory = (receipt: Receipt) => receipt.preflightReconcileOnly === undefined &&
		receipt.preflightRecheckOriginal === undefined && receipt.preflightCutoverSha256 === undefined &&
		receipt.secretBaseline === undefined && receipt.recovery === undefined &&
		receipt.administratorPreparation === undefined && receipt.forwardPublication === undefined;
	assert(nativeConclusion === "failure" && original.command === "deploy" && rejected.command === "deploy" &&
		original.passed === true && rejected.passed === false &&
		rejected.error === "DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED: legacy measurement eligibility is unknown for the planned target" &&
		original.preflight === "required" && rejected.preflight === "required" &&
		cleanHistory(original) && cleanHistory(rejected) && apply.evidence.id !== plan.evidence.id &&
		Array.isArray(rejected.steps) && rejected.steps.length === 1 &&
		rejected.steps[0]?.name === "gate" && rejected.steps[0].exitCode === 0 &&
		positive(original.revisionBefore) && rejected.revisionAfter === original.revisionBefore &&
		/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(original.version ?? "") &&
		sha40.test(original.sourceSha ?? "") && sha40.test(original.helmCommit ?? "") &&
		positive(original.publication?.runId) && positive(original.publication?.attempt) &&
		(["version", "sourceSha", "helmCommit", "publication", "revisionBefore", "preflightTool", "preflightMeasurementKeys"] as const)
			.every(key => isDeepStrictEqual(original[key], rejected[key])) &&
		tool?.sourceSha === executorSha && sha40.test(tool.treeSha) && tool.protocolVersion === productionPreflightProtocolVersion &&
		Array.isArray(keys) && keys.length > 0 && new Set(keys).size === keys.length &&
		keys.every(key => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)), historyUnconfirmed);

	const job = (name: string, conclusion: string, steps: Record<string, string>) => {
		const matches = jobs.filter(item => item.name === name);
		const [selected] = matches;
		assert(matches.length === 1 && selected?.run_id === Number(run) && selected.run_attempt === Number(attempt) &&
			selected.head_sha === executorSha && selected.conclusion === conclusion &&
			Object.entries(steps).every(([name, result]) => Array.isArray(selected.steps) &&
				selected.steps.some(step => step.name === name && step.conclusion === result)),
			historyUnconfirmed);
	};
	job("Plan", "success", { "Download trusted executor code": "success", Plan: "success", "Upload plan receipt": "success" });
	job("candidate / candidate", "success", {});
	const approval = original.approval;
	assert(typeof approval?.required === "boolean" && Array.isArray(approval.reasons) &&
		approval.required === (approval.reasons.length > 0) && rejected.approval?.approved === approval.required &&
		Array.isArray(rejected.approval.reasons) && rejected.approval.required === (rejected.approval.reasons.length > 0) &&
		rejected.approval.reasons.every(reason => approval.reasons.includes(reason)), historyUnconfirmed);
	if (approval.required) job("Approve", "success", { "Record approval": "success" });
	job("Apply", "failure", { "Download trusted executor code": "success", Apply: "failure", "Upload apply receipt": "success" });
	verifyPreProtectionSource(reader, executorSha, tool.treeSha);
}

function verifyHistoricalApply(reader: Reader, workflowId: number,
	run: number, attempt: number, executorSha: string, jobs: HistoryJob[]) {
	const native = reader.json(`actions/runs/${run}/attempts/${attempt}`);
	const repository = native?.repository;
	assert(native?.id === run && native.run_attempt === attempt && native.head_sha === executorSha &&
		sha40.test(executorSha) && native.workflow_id === workflowId &&
		typeof native.path === "string" && native.path.split("@")[0] === workflowPath &&
		native.head_branch === "main" && native.event === "workflow_dispatch" && native.status === "completed" &&
		repository?.full_name === "AgoraIO-Extensions/agent-infra" && Number.isSafeInteger(repository.id) &&
		repository.id > 0 && native.head_repository?.id === repository.id &&
		native.head_repository?.full_name === repository.full_name, historyUnconfirmed);

	if (native.display_title === "workflow_dispatch | deploy-production | agent-volume-apply")
		return { volumeApply: verifyHistoricalVolumeApply(reader, run, attempt, executorSha, repository.id, jobs, native.conclusion) };
	const apply = readHistoricalReceipt(reader, run, attempt, executorSha, repository.id, "apply");
	if (apply.receipt.command === "retirement-apply") {
		assert(apply.receipt.retirement?.executorSha === executorSha, historyUnconfirmed);
		return { retirement: apply.evidence };
	}
	assert(apply.receipt.command === "deploy", historyUnconfirmed);
	const plan = readHistoricalReceipt(reader, run, attempt, executorSha, repository.id, "plan");
	verifyPreProtectionRejection(reader, plan, apply, jobs, native.conclusion);
	return { rejection: [plan.evidence, apply.evidence] };
}

function verifyHistoryCoverage(reader: ReturnType<typeof previewArtifactReader>, workflowId: number,
	window: HistoryWindow, legacy: Cutover["legacyRuns"], executorSha: string) {
	const since = window.sourcePublishedAt;
	assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(since) && Number.isFinite(Date.parse(since)) &&
		Number.isSafeInteger(window.currentRun), historyUnconfirmed);
	const path = `actions/workflows/${workflowId}/runs?branch=main&event=workflow_dispatch&created=${encodeURIComponent(">=" + since)}&per_page=100`;
	const pages = reader.json(path, true);
	assert(Array.isArray(pages) && pages.length > 0 && pages.every(page => Array.isArray(page.workflow_runs)),
		historyUnconfirmed);
	const runs = pages.flatMap(page => page.workflow_runs);
	const declared = new Set(legacy.map(run => `${run.run}/${run.attempt}`));
	const retirements: LegacyMeasurementEvidence[] = [];
	const volumeApplies: LegacyMeasurementEvidence[] = [];
	const preProtectionRejections: LegacyMeasurementEvidence[] = [];
	assert(runs.length === pages[0].total_count && runs.length <= 1000 &&
		new Set(runs.map(run => run.id)).size === runs.length, historyUnconfirmed);
	for (const run of runs) {
		assert(Number.isSafeInteger(run.id) && run.workflow_id === workflowId && run.head_branch === "main" &&
			run.event === "workflow_dispatch" && Number.isSafeInteger(run.run_attempt) &&
			run.run_attempt >= 1 && run.run_attempt <= 100, historyUnconfirmed);
		if (run.id === window.currentRun || run.head_sha === executorSha) continue;
		for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
			if (declared.has(`${run.id}/${attempt}`)) continue;
			const jobs = reader.json(`actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`);
			assert(run.status === "completed" && Array.isArray(jobs.jobs) && jobs.total_count === jobs.jobs.length &&
				jobs.jobs.length > 0 && jobs.jobs.every((job: { status?: string }) => job.status === "completed"), historyUnconfirmed);
			const applied = jobs.jobs.filter((job: { name?: string; conclusion?: string }) =>
				job.name === "Apply" && job.conclusion !== "skipped");
			if (applied.length === 0) continue;
			const [apply] = applied;
			assert(applied.length === 1 && apply.run_id === run.id && apply.run_attempt === attempt &&
				apply.head_sha === run.head_sha, historyUnconfirmed);
			const verified = verifyHistoricalApply(reader, workflowId, run.id, attempt, run.head_sha, jobs.jobs);
			if (verified.retirement) retirements.push(verified.retirement);
			if (verified.volumeApply) volumeApplies.push(...verified.volumeApply);
			if (verified.rejection) preProtectionRejections.push(...verified.rejection);
		}
	}
	const byAttempt = (left: LegacyMeasurementEvidence, right: LegacyMeasurementEvidence) =>
		left.run.localeCompare(right.run) || left.attempt.localeCompare(right.attempt);
	return { retirements: retirements.sort(byAttempt), volumeApplies: volumeApplies.sort(byAttempt), preProtectionRejections: preProtectionRejections.sort(byAttempt) };
}

/** The input is supplied by the protected, reviewed private main, after original sender retirement. */
export async function recordProtectedLegacyCutover(input: unknown, executorSha: string, tuples: MeasurementTuple[],
	reader: ReturnType<typeof previewArtifactReader>, store: ReturnType<typeof createPreflightAttemptStore>,
	listResources: () => string, verifyLegacyEntry: (legacySource: string) => boolean, historyWindow: HistoryWindow,
	check: { phase: "plan" | "apply"; originalPlanProof?: string; readLegacyLog?: LegacyLogReader;
		retainLegacyLog?: (namespace: string, name: string, uid: string) => void; readReceiver: ReceiverReader; appDirectory?: string;
		currentReceivers?: { tuples: MeasurementTuple[]; authorizationRevision: string; readSecretUid: (name: string) => string } }) {
	const cutover = input as Cutover;
	assert(cutover?.schemaVersion === 1 && cutover.kind === "agent-infra-production-preflight-cutover" &&
		cutover.executorSha === executorSha && /^[a-zA-Z0-9][-a-zA-Z0-9._:]{0,127}$/u.test(cutover.boundaryRef) &&
		/^[a-f0-9]{64}$/u.test(cutover.evidenceSha256) && Array.isArray(cutover.legacyRuns) &&
		cutover.legacyRuns.length > 0 && cutover.legacyRuns.length <= 100 &&
		Array.isArray(cutover.unknownRanges) && typeof cutover.measurements === "object" && cutover.measurements &&
		!Array.isArray(cutover.measurements), "PREFLIGHT_CUTOVER_INVALID");
	const oldSources = [...new Set(cutover.legacyRuns.map(run => run.executorSha))];
	assert(oldSources.every(source => /^[a-f0-9]{40}$/u.test(source) && source !== executorSha && verifyLegacyEntry(source)),
		"PREFLIGHT_CUTOVER_LEGACY_ENTRY_UNCONFIRMED");
	const history: { evidence: LegacyMeasurementEvidence; source?: string; couldSubmit: boolean; retainedUnresolved: boolean;
		measurementKeys?: string[]; archived?: ArchivedLegacyObservation[];
		originalBindings?: Awaited<ReturnType<typeof readLegacyOperationBindings>> }[] = [];
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	assert(Number.isSafeInteger(workflow.id) && workflow.path === ".github/workflows/deploy-production.yml", "PREFLIGHT_CUTOVER_INVALID");
	const { retirements, volumeApplies, preProtectionRejections } = verifyHistoryCoverage(reader, workflow.id, historyWindow, cutover.legacyRuns, executorSha);
	for (const legacy of cutover.legacyRuns) {
		assert(Number.isSafeInteger(legacy.run) && legacy.run > 0 && Number.isSafeInteger(legacy.attempt) && legacy.attempt > 0 &&
			/^[a-f0-9]{40}$/u.test(legacy.executorSha) && legacy.executorSha !== executorSha, "PREFLIGHT_CUTOVER_INVALID");
		const receipt = legacy.receipt;
		assert((receipt?.phase === "plan" || receipt?.phase === "apply") && Number.isSafeInteger(receipt.id) &&
			receipt.id > 0 && /^sha256:[a-f0-9]{64}$/u.test(receipt.digest), "PREFLIGHT_CUTOVER_INVALID");
		const path = `actions/runs/${legacy.run}/attempts/${legacy.attempt}`;
		const native = reader.json(path);
		const jobs = reader.json(path + "/jobs");
		assert(native.id === legacy.run && native.run_attempt === legacy.attempt && native.head_sha === legacy.executorSha &&
			native.workflow_id === workflow.id && native.event === "workflow_dispatch" && native.head_branch === "main" &&
			native.status === "completed" && Array.isArray(jobs.jobs) && jobs.total_count === jobs.jobs.length && jobs.jobs.length > 0 &&
			jobs.jobs.every((job: { status?: string }) => job.status === "completed"), "PREFLIGHT_CUTOVER_ORIGINAL_RUN_UNCONFIRMED");
		const stored = reader.readVerified(legacy.run, `deploy-${receipt.phase}-receipt-${legacy.attempt}`, "deploy-receipt.json");
		assert(stored?.id === receipt.id && stored.digest === receipt.digest && stored.run?.id === legacy.run &&
			stored.run.head_sha === legacy.executorSha && stored.run.head_branch === "main", "PREFLIGHT_CUTOVER_ORIGINAL_RUN_UNCONFIRMED");
		const original = JSON.parse(stored.text);
		assert(original.schemaVersion === 1 && original.kind === "agent-infra-production-deploy" &&
			original.phase === receipt.phase && original.run?.id === String(legacy.run) &&
			original.run?.attempt === String(legacy.attempt), "PREFLIGHT_CUTOVER_ORIGINAL_RUN_UNCONFIRMED");
		const didNotReachApply = receipt.phase === "plan" && !jobs.jobs.some((job: { name?: string; conclusion?: string }) =>
			job.name === "Apply" && job.conclusion !== "skipped");
		const originalCommand = original.command;
		const hasNoCapacityMeasurement = ["diff", "status", "verify", "rollback", "accept", "retirement-plan", "retirement-apply"].includes(originalCommand);
		const noMeasurementStep = Array.isArray(original.steps) && original.steps.every((step: { name?: string }) =>
			typeof step.name === "string" && !step.name.includes("preflight"));
		const reused = originalCommand === "deploy" && receipt.phase === "apply" && noMeasurementStep &&
			["reuse", "import"].includes(original.preflight);
		const source = /^[a-f0-9]{40}$/u.test(original.sourceSha) ? original.sourceSha : undefined;
		const retainedUnresolved = receipt.phase === "apply" && (!Array.isArray(original.steps) ||
			original.steps.some((step: { name?: string }) => step.name === "retained capacity preflight"));
		const keys = original.preflightMeasurementKeys;
		const proof = legacy.archiveProof;
		let archived: ArchivedLegacyObservation[] | undefined;
		let originalBindings: Awaited<ReturnType<typeof readLegacyOperationBindings>> | undefined;
		if (proof) {
			const originalPlan = reader.readVerified(legacy.run, `deploy-plan-receipt-${legacy.attempt}`, "deploy-receipt.json");
			assert(originalPlan?.id === proof.plan.id && originalPlan?.digest === proof.plan.digest &&
				originalPlan?.run?.id === legacy.run && originalPlan.run.head_sha === legacy.executorSha && check.readLegacyLog,
				"PREFLIGHT_CUTOVER_ORIGINAL_EVIDENCE_UNCONFIRMED");
			const plan = JSON.parse(originalPlan.text);
			assert(receipt.phase === "apply" && plan.phase === "plan" && plan.passed === true && plan.command === "deploy" &&
				plan.run?.id === original.run?.id && plan.run?.attempt === original.run?.attempt &&
				plan.helmCommit === original.helmCommit && plan.sourceSha === original.sourceSha &&
				original.steps?.some((step: { name?: string; exitCode?: number }) => step.name === "template preflight" && step.exitCode === 0),
				"PREFLIGHT_CUTOVER_ORIGINAL_EVIDENCE_UNCONFIRMED");
			archived = verifyArchivedLegacyMeasurements({ apply: original, run: legacy.run, attempt: legacy.attempt,
				log: proof.log, archives: await store.archivedMeasurements(), readLog: check.readLegacyLog });
			check.retainLegacyLog?.(original.logNamespace, original.log, proof.log.uid);
			if (proof.bindings !== undefined) {
				assert(source && check.appDirectory, "PREFLIGHT_CUTOVER_ORIGINAL_EVIDENCE_UNCONFIRMED");
				originalBindings = await readLegacyOperationBindings(reader, { ...legacy, source, original: archived, bindings: proof.bindings, appDirectory: check.appDirectory });
			}
		}
		history.push({
			evidence: { run: String(legacy.run), attempt: String(legacy.attempt), executorSha: legacy.executorSha,
				id: String(receipt.id), digest: receipt.digest },
			source, retainedUnresolved, ...(archived && { archived }), ...(originalBindings && { originalBindings }),
			couldSubmit: !(didNotReachApply || hasNoCapacityMeasurement || reused),
			...(Array.isArray(keys) && keys.length > 0 && keys.every(key => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)) &&
				{ measurementKeys: keys }),
		});
	}
	const current = check.currentReceivers;
	const bindingsByPod = new Map<string, { tuple: MeasurementTuple; attempt: PreflightAttempt }>();
	for (const tuple of current?.tuples ?? []) {
		const original = await store.read(tuple);
		if (original.status !== "existing" || original.attempt.origin.authorizationRevision !== current?.authorizationRevision) continue;
		const probe = original.attempt.receiverProbe?.actual;
		if (!probe) continue;
		const key = JSON.stringify([probe.podName, probe.podUid]);
		assert(!bindingsByPod.has(key), "PREFLIGHT_CUTOVER_SENDER_INVENTORY_UNAVAILABLE");
		bindingsByPod.set(key, { tuple, attempt: original.attempt });
	}
	const receivers = confirmLegacySendersRetired(listResources(), cutover.legacyReceivers ?? [], check.readReceiver, (item, observed) => {
		const binding = bindingsByPod.get(JSON.stringify([item.name, item.uid]));
		if (!current || item.kind !== "Pod" || !binding) return false;
		verifyProtocolReceiver(reader, binding.tuple, binding.attempt, observed, () => current.readSecretUid(item.name));
		return true;
	});
	const boundary = { boundaryRef: cutover.boundaryRef, evidenceSha256: cutover.evidenceSha256 };
	const derivedRanges = new Map<string, { scope: LegacyRange; originals: LegacyMeasurementEvidence[] }>();
	const addRange = (scope: LegacyRange, evidence: LegacyMeasurementEvidence) => {
		const key = JSON.stringify(scope);
		const entry = derivedRanges.get(key) ?? { scope, originals: [] };
		if (!entry.originals.includes(evidence)) entry.originals.push(evidence);
		derivedRanges.set(key, entry);
	};
	for (const run of history) {
		if (!run.source || run.measurementKeys || !run.couldSubmit) continue;
		for (const item of run.archived ?? []) addRange({
			clusterUid: item.clusterUid, namespaceUid: item.namespaceUid, installationId: item.installationId,
			appSource: run.source, templateId: item.templateId, imageDigest: item.imageDigest, sessionCompute: item.sessionCompute,
		}, run.evidence);
	}
	const bindings: Parameters<typeof store.recordLegacyCutover>[0] = [];
	for (const tuple of tuples) {
		if ((await store.read(tuple)).status !== "legacy-unverified") continue;
		const key = measurementTupleKey(tuple);
		const requested = cutover.measurements[key];
		assert(requested === "no-prior-attempt" || requested === "unknown", "PREFLIGHT_CUTOVER_MEASUREMENT_UNCONFIRMED");
		const overlapping = history.filter(run => run.couldSubmit && (!run.source || run.source === tuple.appSource) &&
			(!run.measurementKeys || run.measurementKeys.includes(key)) &&
			(run.retainedUnresolved || !run.archived || run.archived.some(item => item.templateId === tuple.templateId &&
				item.imageDigest === tuple.imageDigest && item.sessionCompute === tuple.sessionCompute &&
				item.clusterUid === tuple.clusterUid && item.namespaceUid === tuple.namespaceUid && item.installationId === tuple.installationId)));
		const only = overlapping.length === 1 && !overlapping[0]?.retainedUnresolved ? overlapping[0] : undefined;
		const completed = only?.originalBindings?.find(item => item.key === key) ?? (only?.measurementKeys?.includes(key)
			? only.archived?.find(item => item.templateId === tuple.templateId && item.imageDigest === tuple.imageDigest &&
				item.sessionCompute === tuple.sessionCompute && item.resourceHash === tuple.resourceHash) : undefined);
		const outcome = requested === "unknown" ? "unknown" : completed ? "original-completed" : overlapping.length ? "unknown" : "no-prior-attempt";
		const originals = (overlapping.length ? overlapping : history).map(run => run.evidence);
		const evidenceSha256 = createHash("sha256").update(JSON.stringify([boundary, key, outcome, originals])).digest("hex");
		bindings.push({ tuple, evidence: { boundaryRef: boundary.boundaryRef, evidenceSha256, outcome, history: originals,
			...(outcome === "original-completed" && completed && { originalCompletion: {
				executionId: completed.executionId, capacitySha256: completed.capacitySha256, adoptedAt: completed.adoptedAt,
			} }),
		} });
		for (const run of overlapping) {
			if (run.measurementKeys || (run.archived && !run.retainedUnresolved)) continue;
			addRange({
				clusterUid: tuple.clusterUid, namespaceUid: tuple.namespaceUid, installationId: tuple.installationId,
				...(run.source && { appSource: run.source }),
			}, run.evidence);
		}
	}
	const ranges = [...cutover.unknownRanges.map(scope => ({ scope, evidence: boundary })),
		...[...derivedRanges.values()].map(({ scope, originals }) => ({ scope, evidence: {
			boundaryRef: boundary.boundaryRef,
			evidenceSha256: createHash("sha256").update(JSON.stringify([boundary, scope, originals])).digest("hex"),
			history: originals,
		} }))];
	const hash = createHash("sha256").update(JSON.stringify({
		executorSha, publishedAt: historyWindow.sourcePublishedAt, boundary, history, receivers, bindings, ranges,
		...(retirements.length > 0 && { retirements }),
		...(volumeApplies.length > 0 && { volumeApplies }),
		...(preProtectionRejections.length > 0 && { preProtectionRejections }),
	})).digest("hex");
	if (check.phase === "apply") {
		assert(check.originalPlanProof === hash, "PREFLIGHT_CUTOVER_PLAN_UNCONFIRMED");
		await store.recordLegacyCutover(bindings, ranges);
	}
	return hash;
}
