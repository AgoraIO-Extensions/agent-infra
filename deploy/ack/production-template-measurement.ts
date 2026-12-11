import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalJsonValueV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import { completedMeasurementReuseMarginMs, createPreflightAttemptStore, measurementTupleKey, type MeasurementTuple, type PreflightAttempt, type PreflightToolSource } from "./preflight-attempts.ts";
import { privateBytes, privateJson } from "./private-input.ts";

type Target = Pick<MeasurementTuple, "clusterUid" | "namespaceUid" | "installationId">;
type Compute = MeasurementTuple["agentCompute"];
type Job = {
	namespace: string; outputDirectory: string; sourceCommit: string; imageDigest: string; templateId: string;
	driver: string; protocol: string; transport?: string; sessionRuntimePlacement?: { compute: Compute };
	companionCpuLimitPercent?: number; configurationRevision: string; runtimeConfigVersion: string;
	modelId: string; modelOptionId: string; reasoningLevel: string; approvedRelayOrigin: string;
	expectedReply?: string; placement?: unknown; expectedNodePrefix?: string;
};
type Policy = Parameters<typeof workloadResourceConfigurationHashV1>[0] & {
	storageSize?: string; storageClassName?: string; modelEgress?: unknown; dnsEgress?: unknown; allowedPodTopologyLabelValues?: unknown;
};
export const productionPreflightProtocolVersion = 1;
export type { PreflightToolSource };
type Protection = {
	schemaVersion: 2; sourceCommit: string; tool: PreflightToolSource; run: string; attempt: string;
	planSha256: string; approvalRef: string | null; authorizationRevision: string; measurementKeys: string[];
};

const hashInput = (value: unknown) => createHash("sha256").update(JSON.stringify(canonicalJsonValueV1(value))).digest("hex");

export function preflightRuntimePodHash(pod: {
	metadata: { labels?: Record<string, string>; annotations?: Record<string, string>; uid: string };
	spec: object;
	status: { phase?: string; containerStatuses: { name: string; containerID: string; imageID: string; restartCount: number; ready?: boolean; state?: unknown }[];
		initContainerStatuses?: unknown[] };
}) {
	return hashInput({
		uid: pod.metadata.uid, labels: pod.metadata.labels, annotations: pod.metadata.annotations, spec: pod.spec,
		phase: pod.status.phase, init: pod.status.initContainerStatuses,
		actual: pod.status.containerStatuses.map(({ name, containerID, imageID, restartCount, ready, state }) =>
			({ name, containerID, imageID, restartCount, ready, state })),
	});
}

export function protectedRuntimeAuthorization(input: {
	podUid: string;
	podName: string;
	secretUid: string;
	publicKey: string;
	configuration: string;
	dataDirectory: string;
}) {
	const { secretUid, podUid, podName, publicKey, configuration, dataDirectory } = input;
	assert(secretUid && podUid && podName && publicKey && configuration &&
		(dataDirectory === "/var/lib/agent-runtime" || dataDirectory === "/workspace/runtime"), "PREFLIGHT_POD_IDENTITY_DRIFT");
	return createHash("sha256").update(JSON.stringify([podUid, podName, secretUid, publicKey, configuration, dataDirectory])).digest("hex");
}

export const templatePreflightExpectedReply = "READY";

export function effectiveTemplatePreflightRuntimeInputs(job: Pick<Job, "protocol" | "approvedRelayOrigin" | "expectedNodePrefix">) {
	const origin = new URL(job.approvedRelayOrigin).origin;
	return {
		modelEndpoint: job.protocol === "openai-responses-v1" ? `${origin}/v1` : origin,
		expectedNodePrefix: job.expectedNodePrefix ?? "virtual-kubelet-",
		expectedReply: templatePreflightExpectedReply,
	};
}

export function projectProductionMeasurement(job: Job, target: Target, policy: Policy, agentCompute: Compute = "eci"): MeasurementTuple {
	return {
		schemaVersion: 1, clusterUid: target.clusterUid, namespaceUid: target.namespaceUid, installationId: target.installationId,
		templateId: job.templateId, purpose: "capacity-and-model", appSource: job.sourceCommit, imageDigest: job.imageDigest,
		driver: job.driver, protocol: job.protocol, transport: job.transport ?? "native",
		agentCompute, sessionCompute: job.sessionRuntimePlacement?.compute ?? "eci",
		resourceHash: workloadResourceConfigurationHashV1(policy),
		budgetHash: hashInput([policy.resources, policy.storageSize, policy.storageClassName, job.companionCpuLimitPercent ?? null, 1]),
		configurationHash: hashInput([job.configurationRevision, job.runtimeConfigVersion, job.modelId, job.modelOptionId,
			job.reasoningLevel, effectiveTemplatePreflightRuntimeInputs(job), job.placement,
			policy.modelEgress, policy.dnsEgress, policy.allowedPodTopologyLabelValues]),
	};
}

export function protectedEvidenceFiles(templateId: string) {
	return {
		candidate: `template-validation-${templateId}.candidate.json`, model: "template-model-preflight.receipt.json",
		validation: "template-model-validation.receipt.json", capacity: "runtime-capacity.receipt.json",
		ownership: "owned-resource-identities.json",
	} as const;
}

async function restoreMeasurement(job: Job, tuple: MeasurementTuple, proof: Protection, original: PreflightAttempt) {
	const { origin, submission } = original;
	assert(submission?.accepted && submission.evidence && submission.cleanup && !submission.failure &&
		origin.authorizationRevision === proof.authorizationRevision, "PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED");
	const reader = previewArtifactReader(process.env, process.env.GH_TOKEN, job.outputDirectory);
	const { requireOriginalPlan } = await import("./production-template-readback.ts");
	requireOriginalPlan(reader, tuple, original);
	const candidate = JSON.parse(Buffer.from(submission.evidence.candidate, "base64").toString("utf8"));
	assert(candidate.sourceCommit === job.sourceCommit && candidate.imageDigest === job.imageDigest &&
		candidate.executionId === submission.actual.operationId && Number.isSafeInteger(candidate.validUntil),
		"PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED");
	// Receipts restored at or below the margin would expire before the private validation and adoption accept them.
	if (candidate.validUntil <= Date.now() + completedMeasurementReuseMarginMs) return false;
	const files = protectedEvidenceFiles(job.templateId);
	for (const key of Object.keys(files) as (keyof typeof files)[])
		await writeFile(join(job.outputDirectory, files[key]), Buffer.from(key === "ownership" ? submission.cleanup : submission.evidence[key], "base64"),
			{ mode: 0o600, flag: "wx" });
	return true;
}

export async function noteProtectedAdoption(tuple: MeasurementTuple, submissionRef: string) {
	const proofFile = process.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
	assert(proofFile, "PREFLIGHT_PROTECTED_PLAN_DRIFT");
	const directory = join(dirname(proofFile), "preflight-adoptions");
	await mkdir(directory, { mode: 0o700, recursive: true });
	const file = join(directory, measurementTupleKey(tuple) + ".json");
	const bytes = JSON.stringify({ tuple, submissionRef });
	try {
		await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "EEXIST" || (await privateBytes(file)).toString("utf8") !== bytes) throw error;
	}
}

export async function readProductionPreflightProtection() {
	const proofFile = process.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
	assert(process.env.AGENT_INFRA_PRODUCTION_PHASE === "apply" && process.env.AGENT_INFRA_PRODUCTION_IDENTITY === "direct-oidc" && proofFile,
		"PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED");
	const proof = await privateJson(proofFile) as Protection;
	assert(proof.schemaVersion === 2 && /^[a-f0-9]{40}$/u.test(proof.sourceCommit) &&
		proof.tool?.sourceSha === process.env.GITHUB_SHA && /^[a-f0-9]{40}$/u.test(proof.tool?.sourceSha) &&
		proof.tool?.treeSha === process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE && /^[a-f0-9]{40}$/u.test(proof.tool?.treeSha) &&
		proof.tool?.protocolVersion === productionPreflightProtocolVersion &&
		proof.run === process.env.GITHUB_RUN_ID && proof.attempt === process.env.GITHUB_RUN_ATTEMPT &&
		Array.isArray(proof.measurementKeys), "PREFLIGHT_PROTECTED_PLAN_DRIFT");
	return { proof, appDirectory: join(dirname(proofFile), "source") };
}

/**
 * `beforeReservation` runs the protected render comparison (workflow Spec §10.3.4 Apply step 4) before this
 * tuple's intent is reserved or renewed; restoring a completed original does not need it.
 */
export async function prepareProtectedMeasurement(job: Job, target: Target | undefined, policy: Policy, agentCompute: Compute | undefined,
	podName: string, kubectl: Parameters<typeof createPreflightAttemptStore>[0], beforeReservation?: () => Promise<void>) {
	if (job.namespace !== "agent-infra") return;
	const { proof } = await readProductionPreflightProtection();
	assert(target && proof.sourceCommit === job.sourceCommit, "PREFLIGHT_PROTECTED_PLAN_DRIFT");
	const tuple = projectProductionMeasurement(job, target, policy, agentCompute);
	assert(proof.measurementKeys.includes(measurementTupleKey(tuple)), "PREFLIGHT_PROTECTED_PLAN_DRIFT");
	const validationId = `template-validation-${randomUUID()}`;
	const store = createPreflightAttemptStore(kubectl);
	const newOrigin = {
		run: proof.run, attempt: proof.attempt, planSha256: proof.planSha256, approvalRef: proof.approvalRef,
		principalRef: "production-direct-oidc", authorizationRevision: proof.authorizationRevision,
		validationId, evidenceRef: `run-${proof.run}-attempt-${proof.attempt}:${podName}`, tool: proof.tool,
	};
	let checked = false;
	const admit = async () => {
		if (checked) return;
		checked = true;
		await beforeReservation?.();
	};
	const current = await store.read(tuple);
	if (current.status !== "existing" || !current.attempt.submission?.evidence) await admit();
	let reserved = await store.prepare(tuple, newOrigin);
	if (reserved.status === "existing" && reserved.attempt.submission?.evidence) {
		const original = reserved.attempt;
		const submissionRef = original.submission!.ref;
		if (await restoreMeasurement(job, tuple, proof, original)) {
			await noteProtectedAdoption(tuple, submissionRef);
			return { restored: true } as const;
		}
		await admit();
		reserved = await store.renewCompleted(tuple, newOrigin, submissionRef);
	}
	assert(reserved.status === "prepared", "PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED");
	// Normally a no-op: the comparison already ran before the reservation above.
	await admit();
	return { restored: false, store, tuple, reservationRef: reserved.attempt.reservationRef, validationId } as const;
}
