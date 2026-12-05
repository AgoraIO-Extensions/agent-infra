import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readLegacyOperationBindings, verifyArchivedLegacyMeasurements, type ArchivedLegacyObservation,
	type LegacyLogReader, type LegacyOperationBinding } from "./production-preflight-legacy-evidence.ts";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import { measurementTupleKey, type createPreflightAttemptStore, type MeasurementTuple, type LegacyMeasurementEvidence } from "./preflight-attempts.ts";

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
};

type ReceiverReader = (kind: "Pod" | "Job", name: string) => string;

function confirmLegacySendersRetired(raw: string, tuples: MeasurementTuple[], read: ReceiverReader) {
	const listing = JSON.parse(raw);
	assert(listing?.kind === "List" && !listing.metadata?.continue && Array.isArray(listing.items),
		"PREFLIGHT_CUTOVER_SENDER_INVENTORY_UNAVAILABLE");
	const receivers = [];
	for (const workload of listing.items) {
		assert(["Pod", "Job"].includes(workload?.kind) && workload.metadata?.namespace === "agent-infra" &&
			typeof workload.metadata.name === "string" && workload.metadata.uid,
			"PREFLIGHT_CUTOVER_SENDER_INVENTORY_UNAVAILABLE");
		const listedPod = workload.kind === "Pod" ? workload : workload.spec?.template;
		if (!/^(?:ack|sandbox)-preflight-/u.test(workload.metadata.name) && !listedPod?.metadata?.labels?.["agent-infra.validation-owner"]) continue;
		const current = JSON.parse(read(workload.kind, workload.metadata.name));
		assert(current?.kind === workload.kind && current.metadata?.uid === workload.metadata.uid &&
			current.metadata.name === workload.metadata.name && current.metadata.namespace === "agent-infra", "PREFLIGHT_CUTOVER_SENDER_INVENTORY_UNAVAILABLE");
		const pod = current.kind === "Pod" ? current : current.spec?.template;
		const labels = pod?.metadata?.labels ?? {};
		const source = labels["agent-infra.validation-source"];
		const runtime = pod?.spec?.containers?.find((container: { name?: string }) => container.name === "runtime");
		const digest = typeof runtime?.image === "string" ? runtime.image.match(/@(sha256:[a-f0-9]{64})$/u)?.[1] : undefined;
		const imageId = current.status?.containerStatuses?.find((container: { name?: string }) => container.name === "runtime")?.imageID;
		const observedDigest = typeof imageId === "string" ? imageId.match(/sha256:[a-f0-9]{64}$/u)?.[0] : undefined;
		const keys = runtime?.env?.filter((row: { name?: string }) => row.name === "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY");
		const key = keys?.[0]?.value;
		const tokens = runtime?.env?.filter((row: { name?: string }) => row.name === "AGENT_INFRA_RUNTIME_SERVICE_TOKEN");
		const secret = tokens?.[0]?.valueFrom?.secretKeyRef;
		const disjoint = /^[a-f0-9]{40}$/u.test(source) && digest && (current.kind === "Job" || observedDigest === digest) &&
			keys?.length === 1 && typeof key === "string" && key.length > 0 && !keys[0].valueFrom &&
			tokens?.length === 1 && typeof secret?.name === "string" && secret.key === "service-token" && !tokens[0].value &&
			tuples.every(tuple => tuple.appSource !== source && tuple.imageDigest !== digest);
		assert(disjoint, "PREFLIGHT_CUTOVER_LEGACY_SENDER_LIVE");
		receivers.push([current.kind, current.metadata.name, current.metadata.uid, source, digest,
			createHash("sha256").update(key).digest("hex"), secret.name]);
	}
	return receivers.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

type HistoryWindow = { sourcePublishedAt: string; currentRun: number };

function verifyHistoryCoverage(reader: ReturnType<typeof previewArtifactReader>, workflowId: number,
	window: HistoryWindow, legacy: Cutover["legacyRuns"], executorSha: string) {
	const since = window.sourcePublishedAt;
	assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(since) && Number.isFinite(Date.parse(since)) &&
		Number.isSafeInteger(window.currentRun), "PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED");
	const path = `actions/workflows/${workflowId}/runs?branch=main&event=workflow_dispatch&created=${encodeURIComponent(">=" + since)}&per_page=100`;
	const pages = reader.json(path, true);
	assert(Array.isArray(pages) && pages.length > 0 && pages.every(page => Array.isArray(page.workflow_runs)),
		"PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED");
	const runs = pages.flatMap(page => page.workflow_runs);
	const declared = new Set(legacy.map(run => `${run.run}/${run.attempt}`));
	assert(runs.length === pages[0].total_count && runs.length <= 1000 &&
		new Set(runs.map(run => run.id)).size === runs.length, "PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED");
	for (const run of runs) {
		assert(Number.isSafeInteger(run.id) && run.workflow_id === workflowId && run.head_branch === "main" &&
			run.event === "workflow_dispatch" && Number.isSafeInteger(run.run_attempt) &&
			run.run_attempt >= 1 && run.run_attempt <= 100, "PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED");
		if (run.id === window.currentRun || run.head_sha === executorSha) continue;
		for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
			if (declared.has(`${run.id}/${attempt}`)) continue;
			const jobs = reader.json(`actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`);
			assert(run.status === "completed" && Array.isArray(jobs.jobs) && jobs.total_count === jobs.jobs.length &&
				jobs.jobs.length > 0 && jobs.jobs.every((job: { name?: string; status?: string; conclusion?: string }) =>
					job.status === "completed" && (job.name !== "Apply" || job.conclusion === "skipped")),
				"PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED");
		}
	}
}

/** The input is supplied by the protected, reviewed private main, after original sender retirement. */
export async function recordProtectedLegacyCutover(input: unknown, executorSha: string, tuples: MeasurementTuple[],
	reader: ReturnType<typeof previewArtifactReader>, store: ReturnType<typeof createPreflightAttemptStore>,
	listResources: () => string, verifyLegacyEntry: (legacySource: string) => boolean, historyWindow: HistoryWindow,
	check: { phase: "plan" | "apply"; originalPlanProof?: string; readLegacyLog?: LegacyLogReader; readReceiver: ReceiverReader }) {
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
	verifyHistoryCoverage(reader, workflow.id, historyWindow, cutover.legacyRuns, executorSha);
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
		const hasNoCapacityMeasurement = ["diff", "status", "verify", "rollback", "accept"].includes(originalCommand);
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
			if (proof.bindings !== undefined) {
				assert(source, "PREFLIGHT_CUTOVER_ORIGINAL_EVIDENCE_UNCONFIRMED");
				originalBindings = await readLegacyOperationBindings(reader, { ...legacy, source, original: archived, bindings: proof.bindings });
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
	const receivers = confirmLegacySendersRetired(listResources(), tuples, check.readReceiver);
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
	})).digest("hex");
	if (check.phase === "apply") {
		assert(check.originalPlanProof === hash, "PREFLIGHT_CUTOVER_PLAN_UNCONFIRMED");
		await store.recordLegacyCutover(bindings, ranges);
	}
	return hash;
}
