import assert from "node:assert/strict";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import { measurementTupleKey, type createPreflightAttemptStore, type MeasurementTuple } from "./preflight-attempts.ts";

type LegacyRange = Parameters<ReturnType<typeof createPreflightAttemptStore>["recordLegacyUnknownRange"]>[0];
type Cutover = {
	schemaVersion: 1;
	kind: "agent-infra-production-preflight-cutover";
	executorSha: string;
	boundaryRef: string;
	evidenceSha256: string;
	legacyRuns: { run: number; attempt: number; executorSha: string;
		receipt: { phase: "plan" | "apply"; id: number; digest: string } }[];
	measurements: Record<string, "no-prior-attempt" | "unknown">;
	unknownRanges: LegacyRange[];
};

function confirmLegacySendersRetired(raw: string, tuples: MeasurementTuple[]) {
	const listing = JSON.parse(raw);
	assert(listing?.kind === "List" && !listing.metadata?.continue && Array.isArray(listing.items),
		"PREFLIGHT_CUTOVER_SENDER_INVENTORY_UNAVAILABLE");
	for (const workload of listing.items) {
		assert(["Pod", "Job"].includes(workload?.kind) && workload.metadata?.namespace === "agent-infra" &&
			typeof workload.metadata.name === "string" && workload.metadata.uid,
			"PREFLIGHT_CUTOVER_SENDER_INVENTORY_UNAVAILABLE");
		const pod = workload.kind === "Pod" ? workload : workload.spec?.template;
		const labels = pod?.metadata?.labels ?? {};
		if (!/^(?:ack|sandbox)-preflight-/u.test(workload.metadata.name) && !labels["agent-infra.validation-owner"] &&
			labels["agent-infra.validation-scope"] !== "isolated-template-real-model") continue;
		const source = labels["agent-infra.validation-source"];
		const image = pod?.spec?.containers?.find((container: { name?: string }) => container.name === "runtime")?.image;
		const digest = typeof image === "string" ? image.match(/@(sha256:[a-f0-9]{64})$/u)?.[1] : undefined;
		const disjoint = /^[a-f0-9]{40}$/u.test(source) && digest &&
			tuples.every(tuple => tuple.appSource !== source && tuple.imageDigest !== digest);
		assert(disjoint, "PREFLIGHT_CUTOVER_LEGACY_SENDER_LIVE");
	}
}

/** The input is supplied by the protected, reviewed private main, after original sender retirement. */
export async function recordProtectedLegacyCutover(input: unknown, executorSha: string, tuples: MeasurementTuple[],
	reader: ReturnType<typeof previewArtifactReader>, store: ReturnType<typeof createPreflightAttemptStore>, listResources: () => string) {
	const cutover = input as Cutover;
	assert(cutover?.schemaVersion === 1 && cutover.kind === "agent-infra-production-preflight-cutover" &&
		cutover.executorSha === executorSha && /^[a-zA-Z0-9][-a-zA-Z0-9._:]{0,127}$/u.test(cutover.boundaryRef) &&
		/^[a-f0-9]{64}$/u.test(cutover.evidenceSha256) && Array.isArray(cutover.legacyRuns) &&
		cutover.legacyRuns.length > 0 && cutover.legacyRuns.length <= 100 &&
		Array.isArray(cutover.unknownRanges) && typeof cutover.measurements === "object" && cutover.measurements &&
		!Array.isArray(cutover.measurements), "PREFLIGHT_CUTOVER_INVALID");
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	assert(Number.isSafeInteger(workflow.id) && workflow.path === ".github/workflows/deploy-production.yml", "PREFLIGHT_CUTOVER_INVALID");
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
	}
	confirmLegacySendersRetired(listResources(), tuples);
	const evidence = { boundaryRef: cutover.boundaryRef, evidenceSha256: cutover.evidenceSha256 };
	for (const scope of cutover.unknownRanges) await store.recordLegacyUnknownRange(scope, evidence);
	for (const tuple of tuples) {
		if ((await store.read(tuple)).status !== "legacy-unverified") continue;
		const outcome = cutover.measurements[measurementTupleKey(tuple)];
		assert(outcome === "no-prior-attempt" || outcome === "unknown", "PREFLIGHT_CUTOVER_MEASUREMENT_UNCONFIRMED");
		await store.recordLegacyResolution(tuple, { ...evidence, outcome });
	}
}
