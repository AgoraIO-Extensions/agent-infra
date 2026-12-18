import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalJsonValueV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { createPreflightAttemptStore, measurementTupleKey, productionMeasurementPrincipal, type MeasurementTuple, type PreflightToolSource } from "./preflight-attempts.ts";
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

/** Names this run's passed attempt for the adoption after the full diff (engineering Spec item 4). */
export async function noteProtectedAdoption(tuple: MeasurementTuple, attemptId: string) {
	const proofFile = process.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
	assert(proofFile, "PREFLIGHT_PROTECTED_PLAN_DRIFT");
	const directory = join(dirname(proofFile), "preflight-adoptions");
	await mkdir(directory, { mode: 0o700, recursive: true });
	const file = join(directory, measurementTupleKey(tuple) + ".json");
	const bytes = JSON.stringify({ tuple, attemptId });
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

/** `beforeReservation` runs the protected render comparison (workflow Spec §10.3.4 Apply step 4) before this run's attempt is registered. */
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
		principalRef: productionMeasurementPrincipal, authorizationRevision: proof.authorizationRevision,
		validationId, evidenceRef: `run-${proof.run}-attempt-${proof.attempt}:${podName}`, tool: proof.tool,
	};
	await beforeReservation?.();
	const { attemptId } = await store.startAttempt(tuple, newOrigin);
	return { store, tuple, attemptId, validationId };
}

const preflightValidationScope = "isolated-template-real-model";
const preflightPodName = /^(?:ack-preflight-|sandbox-preflight-)[a-z0-9-]+$/u;

/**
 * Deletes the preflight Pods earlier runs left in the protected preflight namespace before this run creates its own
 * (engineering Spec 「受保护生产预检的测量提交与恢复」 item 3). Only labeled preflight Pods in `agent-infra` are deleted,
 * each with its UID as the precondition; a failed delete is counted and does not stop the measurement.
 */
export function reclaimStalePreflightPods(kubectl: (args: string[], input?: string) => string) {
	const listed = JSON.parse(kubectl(["get", "pods", "-l", `agent-infra.validation-scope=${preflightValidationScope}`, "-o", "json"]));
	assert(Array.isArray(listed?.items), "PREFLIGHT_POD_RECLAIM_UNAVAILABLE");
	let deleted = 0;
	let failed = 0;
	for (const pod of listed.items) {
		const { name, namespace, uid, labels, deletionTimestamp } = pod?.metadata ?? {};
		if (namespace !== "agent-infra" || labels?.["agent-infra.validation-scope"] !== preflightValidationScope ||
			typeof name !== "string" || !preflightPodName.test(name) || typeof uid !== "string" || !uid || deletionTimestamp) continue;
		try {
			kubectl(["delete", "--raw", `/api/v1/namespaces/agent-infra/pods/${name}`, "-f", "-"],
				JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }));
			deleted++;
		} catch {
			failed++;
		}
	}
	return { deleted, failed };
}
