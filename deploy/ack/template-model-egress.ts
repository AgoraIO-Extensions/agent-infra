import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { networkPolicySpecSha256V1 as digest } from "../../packages/platform-core/src/workload-network-policy.ts";
import { p3Application, p3Deadline } from "./preview-p3-sequence.ts";
import { checkInitialMeasurement, checkInitialRuntime, type InitialMeasurement } from "./preview-initial-measurement.ts";
import { privateBytesSync } from "./private-input.ts";
import { protectedEvidenceFiles, templatePreflightExpectedReply } from "./production-template-measurement.ts";

const drift = "PREFLIGHT_NETWORK_DRIFT";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
type Target = {
	approvedRelayOrigin: string; modelEgress: { destination: { ip: string }; port: number }[];
	dnsEgress: { ip?: string }[];
	validationContext: { namespace: string; namespaceUid?: string; clusterUid: string; installationId: string; sourceCommit: string };
};

export function initialRelayBinding(target: Target, env: NodeJS.ProcessEnv, configurationSha256: string, networkSha256: string, deadline: number) {
	const { validationContext, approvedRelayOrigin, modelEgress, dnsEgress } = target;
	const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: executorSha } = env;
	assert(/^[1-9]\d{0,15}$/u.test(runId ?? "") && attempt === "1" && /^[a-f0-9]{40}$/u.test(executorSha ?? "") &&
		sha(configurationSha256) && sha(networkSha256) && Number.isSafeInteger(deadline) && deadline <= p3Deadline &&
		validationContext.sourceCommit === p3Application && validationContext.namespace === "agent-infra-preview-p3" &&
		validationContext.namespaceUid && validationContext.clusterUid && validationContext.installationId, drift);
	const scope = { runId, attempt, executorSha, configurationSha256, networkSha256, deadline,
		installationSha256: digest(validationContext) };
	return { ...scope, targetSha256: digest({ scope, approvedRelayOrigin, modelEgress, dnsEgress }) };
}

export type InitialRelay = ReturnType<typeof initialRelayBinding> & { pendingAt: number };

// The Claude SDK companion and the stdio candidate are two independent
// measurements. Neither is an ordinary batch retry.
export function isNamedP3Measurement(job: { namespace: string; sourceCommit: string; templateId: string;
	transport?: string; paseoStdioCandidate?: unknown }) {
	return job.namespace === "agent-infra-preview-p3" && job.sourceCommit === p3Application &&
		(Boolean(job.paseoStdioCandidate) || (job.templateId === "claude" && job.transport === "paseo-sdk-pod"));
}

export function checkInitialRelayBinding(job: Target, env: NodeJS.ProcessEnv, approval: InitialRelay, deadline?: number) {
	const { pendingAt, ...binding } = approval;
	assert(deadline !== undefined && Number.isSafeInteger(pendingAt) && pendingAt > 0 && pendingAt <= Date.now() &&
		Date.now() < deadline && isDeepStrictEqual(binding, initialRelayBinding(job, env, binding.configurationSha256,
			binding.networkSha256, deadline)), drift);
}

type Measurement = Target & {
	templateId: string; imageDigest: string; configurationRevision: string; initialMeasurement?: InitialMeasurement;
	namespace: string; sourceCommit: string; paseoStdioCandidate?: unknown;
	driver: string; transport?: string; modelId: string; runtimeConfigVersion: string; operatorApprovalRef: string;
};
type Runner = Measurement & {
	initialRelay: InitialRelay; initialMeasurement: InitialMeasurement; containerName: string; imageReference: string; outputDirectory: string;
	initialPodUid: string; initialContainerId: string; networkPolicyUidSha256: string; networkPolicySpecSha256: string;
};
type Kube = (args: string[], timeout: number) => string;
// This is the existing immutable intent, not evidence that a Host accepted it.
// Hash the exact bytes (no token or private key is written to this file).
type Attempt = InitialRelay | { runId: string; attempt: string; startedAt: number };
function readIntent(job: Measurement, approval: Attempt, directory: string) {
	const initial = "pendingAt" in approval;
	if (initial) {
		assert(job.initialMeasurement, drift);
		checkInitialMeasurement(job.initialMeasurement);
	} else {
		assert(isNamedP3Measurement(job) && approval.attempt === "1" && /^[1-9]\d{0,15}$/u.test(approval.runId), drift);
	}
	const bytes = privateBytesSync(join(directory, "submit-intent.json"));
	const intent = JSON.parse(bytes.toString());
	const { containerSha256, networkPolicyUidSha256, networkPolicySpecSha256 } = intent;
	// Facts about Host acceptance, connections and writes do not exist at intent time.
	assert(Object.keys(intent).every(key => [
		"sourceCommit", "imageDigest", "frozen", "authorizationRecordId", "submittedAt", "configurationRevision",
		"namespace", "podUid", "grantId", "requestDigest",
		...(initial ? ["initialRelay", "initialMeasurement", "templateId", "containerSha256",
			"networkPolicyUidSha256", "networkPolicySpecSha256"] : []),
	].includes(key)) && bytes.equals(Buffer.from(JSON.stringify(intent) + "\n")) && /^(codex|pi|claude|opencode)$/u.test(job.templateId) &&
		/^sha256:[a-f0-9]{64}$/u.test(job.imageDigest) && intent.namespace === job.validationContext.namespace &&
		job.validationContext.sourceCommit === p3Application && intent.sourceCommit === p3Application &&
		intent.imageDigest === job.imageDigest &&
		intent.configurationRevision === job.configurationRevision && Number.isSafeInteger(intent.submittedAt) && intent.submittedAt <= Date.now() &&
		(initial ? approval.pendingAt <= intent.submittedAt && intent.submittedAt < approval.deadline :
			approval.startedAt <= intent.submittedAt && intent.submittedAt < p3Deadline) &&
		[intent.podUid, intent.frozen.executionId, intent.grantId, intent.authorizationRecordId, intent.frozen.requestId,
			intent.frozen.traceId, intent.frozen.principal?.id, intent.frozen.agentId, intent.frozen.turnId,
			intent.frozen.conversationId, intent.frozen.keyBinding?.ciphertextRef].every(id => typeof id === "string" && id) &&
		intent.frozen.sessionGeneration === 1 && intent.frozen.hostSessionRef === null && intent.frozen.keyBinding.version === 1 &&
		sha(intent.requestDigest) && (!initial || (intent.templateId === job.templateId &&
			[containerSha256, networkPolicyUidSha256, networkPolicySpecSha256].every(sha) &&
			isDeepStrictEqual(intent.initialRelay, approval) && isDeepStrictEqual(intent.initialMeasurement, job.initialMeasurement))) &&
		intent.frozen.operation?.kind === "execution" && intent.frozen.operation.id === intent.frozen.executionId &&
		intent.frozen.operation.deliveryFence === 1 && intent.frozen.operation.executionDeliveryFence === 1 &&
		intent.frozen.executionSource === "eval" && intent.frozen.channelId === "isolated-template-validation" &&
		intent.frozen.principal?.kind === "application" && intent.frozen.keyBinding?.purpose === "agent-default" &&
		intent.frozen.keyBinding.subjectId === intent.frozen.agentId, drift);
	return { intent, scope: { ...approval, ...job.initialMeasurement, templateId: job.templateId, imageDigest: job.imageDigest,
		intentSha256: hash(bytes), executionSha256: hash(intent.frozen.executionId), podUidSha256: hash(intent.podUid),
		containerSha256, networkPolicyUidSha256, networkPolicySpecSha256 } };
}

function runnerIntent(job: Runner) {
	const record = readIntent(job, job.initialRelay, job.outputDirectory);
	const { intent } = record;
	assert(job.initialPodUid && job.initialContainerId && intent.podUid === job.initialPodUid &&
		intent.containerSha256 === hash(job.initialContainerId) && intent.networkPolicyUidSha256 === job.networkPolicyUidSha256 &&
		intent.networkPolicySpecSha256 === job.networkPolicySpecSha256, drift);
	return record;
}

type Resource = { metadata: { uid: string; name: string; namespace: string; deletionTimestamp?: string } };
type Runtime = Resource & Parameters<typeof checkInitialRuntime>[1] & {
	metadata: { labels: Record<string, string> };
	spec: { hostNetwork?: boolean; hostAliases?: unknown[]; dnsConfig?: unknown; dnsPolicy: string; containers: { image: string }[] };
};
type Policy = Resource & { spec: { ingress?: unknown[]; podSelector: { matchLabels: Record<string, string> } } };

function checkNetwork(job: Runner, pod: Runtime, policy: Policy) {
	for (const { metadata } of [pod, policy]) {
		assert(metadata.name === job.containerName && metadata.namespace === job.validationContext.namespace &&
			!metadata.deletionTimestamp, drift);
	}
	assert(pod.spec.containers[0]?.image === job.imageReference && job.imageReference.endsWith("@" + job.imageDigest), drift);
	assert(!pod.spec.hostNetwork && !pod.spec.hostAliases?.length && !pod.spec.dnsConfig && pod.spec.dnsPolicy === "ClusterFirst", drift);
	const labels = Object.entries(policy.spec.podSelector.matchLabels);
	assert(labels.length && labels.every(([key, value]) => pod.metadata.labels[key] === value) &&
		policy.metadata.uid && hash(policy.metadata.uid) === job.networkPolicyUidSha256 &&
		hash(JSON.stringify({ ...policy.spec, ingress: policy.spec.ingress ?? [] })) === job.networkPolicySpecSha256, drift);
}

// Check the deployed policy and the actual instance against the original
// layout. This is not a second DNS/TLS client or a grant to send a Turn.
export function checkInitialModelEgress(job: Runner, intentSha256: string, deadline: number, kube: Kube) {
	const current = () => {
		checkInitialRelayBinding(job, process.env, job.initialRelay, deadline);
		assert(!lstatSync(join(job.outputDirectory, "in-flight.json"), { throwIfNoEntry: false }), drift);
		assert(runnerIntent(job).scope.intentSha256 === intentSha256, drift);
	};
	const read = (resource: string) => {
		const left = deadline - Date.now();
		assert(left > 0, drift);
		return JSON.parse(kube(["get", resource, job.containerName, "-o", "json"], Math.min(10_000, left)));
	};
	current();
	const pod = read("pod");
	checkInitialRuntime(job, pod);
	checkNetwork(job, pod, read("networkpolicy"));
	current();
}

// A successful private child must have returned all of this operation's
// original evidence, including retirement of the same owned Pod. Never use
// a checkpoint to resume a call or to choose a Host session for reads.
function completedMeasurement(job: Measurement, directory: string, intent: any) {
	const files = protectedEvidenceFiles(job.templateId);
	const read = (name: string) => privateBytesSync(join(directory, name));
	const parse = (bytes: Buffer) => JSON.parse(bytes.toString("utf8"));
	const { sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt } = intent;
	const { accepted, ...original } = parse(read("in-flight.json"));
	assert(isDeepStrictEqual(original, { sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt }) &&
		typeof accepted.hostSessionRef === "string" && accepted.hostSessionRef &&
		["running", "completed"].includes(accepted.result?.status) && isDeepStrictEqual(accepted, {
			schemaVersion: 4, operationId: frozen.executionId, hostSessionRef: accepted.hostSessionRef,
			result: { outcome: "accepted", status: accepted.result.status },
		}), drift);
	const model = parse(read(files.model));
	const candidate = read(files.candidate), preflight = read(files.validation), capacity = read(files.capacity);
	const validated = parse(candidate), projected = parse(preflight), measured = parse(capacity);
	for (const item of [model, validated, projected])
		assert(item.templateId === job.templateId && item.sourceCommit === sourceCommit && item.imageDigest === imageDigest &&
			item.configurationRevision === job.configurationRevision && item.modelId === job.modelId &&
			item.executionId === frozen.executionId && item.validatedAt === model.validatedAt, drift);
	assert(model.schemaVersion === 1 && model.scope === "isolated-template-real-model" &&
		model.resumedExistingExecution === false && model.hostSessionRefSha256 === hash(accepted.hostSessionRef) &&
		model.operatorApprovalRef === job.operatorApprovalRef && model.runtimeConfigVersion === job.runtimeConfigVersion &&
		model.approvedRelayOriginSha256 === hash(new URL(job.approvedRelayOrigin).origin) &&
		model.submittedAt === submittedAt && Number.isSafeInteger(model.validatedAt) && submittedAt <= model.validatedAt &&
		model.validatedAt <= Date.now() && model.replySha256 === hash(templatePreflightExpectedReply) &&
		model.replyMatched === true && model.terminalStatus === "completed" && model.transport === job.transport &&
		model.modelFactSource === "protected-driver-journal" && Number.isSafeInteger(model.modelOperationCount) &&
		model.modelOperationCount > 0 && model.modelOperationRefs?.length === model.modelOperationCount &&
		Array.isArray(model.modelOperationRefs) && model.modelOperationRefs.every(sha) &&
		new Set(model.modelOperationRefs).size === model.modelOperationCount && projected.modelOperationCount === model.modelOperationCount &&
		projected.terminalStatus === "completed" && projected.transport === job.transport &&
		isDeepStrictEqual(projected.validationTarget, job.validationContext) &&
		validated.driver === job.driver && validated.status === "passed" && validated.evidenceKind === "real-runtime-model" &&
		measured.submittedAt === submittedAt && measured.completedAt === model.validatedAt &&
		measured.modelOperationCount === model.modelOperationCount && measured.terminalStatus === "completed" &&
		measured.replyMatched === true && sha(measured.networkPolicyUidSha256) && sha(measured.networkPolicySpecSha256) &&
		(!job.initialMeasurement || (measured.networkPolicyUidSha256 === intent.networkPolicyUidSha256 &&
			measured.networkPolicySpecSha256 === intent.networkPolicySpecSha256)), drift);
	return { original: { candidate: hash(candidate), preflight: hash(preflight), capacity: hash(capacity) },
		modelOperationCount: model.modelOperationCount, policy: measured.networkPolicyUidSha256 };
}

function retiredMeasurement(job: Measurement, directory: string, intent: any, policy: string) {
	const { sourceCommit, imageDigest, frozen } = intent;
	const owned = JSON.parse(privateBytesSync(join(directory, protectedEvidenceFiles(job.templateId).ownership)).toString());
	const kinds = ["Pod", "Secret", "PersistentVolumeClaim", "ServiceAccount", "NetworkPolicy"];
	assert(owned.schemaVersion === 1 && owned.kind === "ack-template-owned-resources" && owned.templateId === job.templateId &&
		owned.namespace === intent.namespace && owned.sourceCommit === sourceCommit && owned.imageDigest === imageDigest &&
		typeof owned.owner === "string" && owned.owner && frozen.agentId === "template-validation-agent-" + job.templateId + "-" + owned.owner.slice(0, 8) &&
		Array.isArray(owned.resources) && owned.resources.length === kinds.length, drift);
	for (const kind of kinds) {
		const resource = owned.resources.find((item: { kind: string }) => item.kind === kind);
		assert(typeof resource?.uid === "string" && resource.uid && resource.name === "ack-preflight-" + job.templateId + "-" + owned.owner.slice(0, 8) &&
			(resource.state === "deleted" || resource.state === "absent"), drift);
		if (kind === "Pod") {
			assert(resource.uid === intent.podUid, drift);
			if (job.transport || job.driver === "codex") assert(frozen.conversationId === resource.name, drift);
		}
		if (kind === "NetworkPolicy") assert(hash(resource.uid) === policy, drift);
	}
}

// The writer retains a verified prefix even if the process dies during cleanup.
// The private files are evidence only for this fresh invocation, not a restart.
export function previewMeasurementResult(job: Measurement, approval: Attempt, directory: string, exited: boolean) {
	const label = "pendingAt" in approval ? "initial-model-egress" : job.paseoStdioCandidate ? "paseo-stdio" : "claude-paseo";
	const line = (record: object) => label + " " + JSON.stringify(record) + "\n";
	let log = label + " unavailable\n";
	try {
		const { intent, scope } = readIntent(job, approval, directory);
		log = line({ scope, submitted: "unknown" });
		const { original, modelOperationCount, policy } = completedMeasurement(job, directory, intent);
		const completed = { scope, terminalStatus: "completed", modelOperationCount };
		log = line({ ...completed, cleanup: "unknown" });
		retiredMeasurement(job, directory, intent, policy);
		log = line({ ...completed, cleanup: "verified" });
		if (exited) return { original, log };
	} catch {
		// A checkpoint by itself is never evidence of Host or model acceptance.
	}
	return { log, original: undefined };
}
