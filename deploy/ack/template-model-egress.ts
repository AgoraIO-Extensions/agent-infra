import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { networkPolicySpecSha256V1 as digest } from "../../packages/platform-core/src/workload-network-policy.ts";
import * as sequence from "./preview-p3-sequence.ts";
import { checkP3Installation, reviewedP3Window, type P3Scope } from "./preview-p3-scope.ts";
import { checkInitialRuntime, initialExecutionId, initialTelemetryModelId, noteInitialProjection, type InitialMeasurement, type observeInitialTurn } from "./preview-initial-measurement.ts";
import { privateBytesSync } from "./private-input.ts";

const { p3Application, p3Deadline, p3SequenceError } = sequence;
const drift = "PREFLIGHT_NETWORK_DRIFT";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
type Target = {
	approvedRelayOrigin: string; modelEgress: { destination: { ip: string }; port: number }[];
	dnsEgress: { ip?: string }[];
	validationContext: { namespace: string; namespaceUid?: string; clusterUid: string; installationId: string; sourceCommit: string };
};

export function initialRelayBinding(target: Target, env: NodeJS.ProcessEnv, configurationSha256: string, networkSha256: string,
	deadline: number, reviewed?: P3Scope) {
	const { validationContext, approvedRelayOrigin, modelEgress, dnsEgress } = target;
	const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: executorSha } = env;
	assert(/^[1-9]\d{0,15}$/u.test(runId ?? "") && attempt === "1" && /^[a-f0-9]{40}$/u.test(executorSha ?? "") &&
		sha(configurationSha256) && sha(networkSha256) && Number.isSafeInteger(deadline) &&
		validationContext.sourceCommit === p3Application && validationContext.namespace === "agent-infra-preview-p3" &&
		validationContext.namespaceUid && validationContext.clusterUid && validationContext.installationId, drift);
	if (reviewed) {
		assert(["pending", "model", "final"].includes(reviewed.action) && reviewed.executorSha === executorSha &&
			reviewed.configurationVersion === env.PREVIEW_CONFIGURATION_VERSION &&
			reviewedP3Window(reviewed, deadline).deadline === deadline, drift);
		checkP3Installation(reviewed, validationContext.clusterUid, validationContext.namespaceUid, validationContext.installationId);
	} else assert(deadline <= p3Deadline, drift);
	const scope = { runId, attempt, executorSha, configurationSha256, networkSha256, deadline,
		...(reviewed && { reviewId: reviewed.reviewId }),
		installationSha256: digest(validationContext) };
	return { ...scope, targetSha256: digest({ scope, approvedRelayOrigin, modelEgress, dnsEgress }) };
}

export type InitialRelay = ReturnType<typeof initialRelayBinding> & { pendingAt: number };

// The Claude SDK companion and the stdio candidate are two independent
// measurements. Neither is an ordinary batch retry.
function isNamedP3Measurement(job: { namespace: string; sourceCommit: string; templateId: string;
	transport?: string; paseoStdioCandidate?: unknown }) {
	return job.namespace === "agent-infra-preview-p3" && job.sourceCommit === p3Application &&
		(Boolean(job.paseoStdioCandidate) || (job.templateId === "claude" && job.transport === "paseo-sdk-pod"));
}

// The installed ordinary stage reuses its archive. A missing install
// window must not turn either child into an unrestricted ordinary sender.
export function checkP3Measurement(job: Parameters<typeof isNamedP3Measurement>[0], preview: boolean, initial: boolean) {
	const named = isNamedP3Measurement(job);
	if (job.sourceCommit === p3Application) assert(preview && initial !== named, drift);
	return named;
}

export function checkInitialRelayBinding(job: Target, env: NodeJS.ProcessEnv, approval: InitialRelay, deadline?: number, reviewed?: P3Scope) {
	const { pendingAt, ...binding } = approval;
	assert(deadline !== undefined && Number.isSafeInteger(pendingAt) && pendingAt > 0 && pendingAt <= Date.now() &&
		(!reviewed || (reviewed.action === "model" && pendingAt >= reviewed.start)) &&
		Date.now() < deadline && isDeepStrictEqual(binding, initialRelayBinding(job, env, binding.configurationSha256,
			binding.networkSha256, deadline, reviewed)), drift);
}

// Each executor checks its own protected inputs. The private IPC handoff
// only identifies the same pair and can only shorten the local window.
type NamedJob = Parameters<typeof isNamedP3Measurement>[0] & {
	imageDigest: string; validationContext: Target["validationContext"];
	configurationRevision: string; modelId: string; modelOptionId: string; runtimeConfigVersion: string; reasoningLevel: string;
};
type PairBinding = { reviewId: string; targetSha256: string; configurationSha256: string };
export type NamedRelay = { runId: string; attempt: string; startedAt: number; deadline: number; pair?: PairBinding };
type NamedWriter = { runId: string; attempt: string; reuseBefore: number; targetSha256: string; previous?: NamedRelay };

// Never use the install scope or ordinary descriptor for a later action.
// The existing executor must be able to authenticate the paired delivery.
function measurementPair(input: NamedJob | { installedWithdrawalArchive: string }, env: NodeJS.ProcessEnv,
	provider: string, targetSha256?: string) {
	assert("currentP3PairForMeasurement" in sequence && typeof sequence.currentP3PairForMeasurement === "function", p3SequenceError);
	const pair = sequence.currentP3PairForMeasurement(input, env);
	assert(pair && pair.action === ("installedWithdrawalArchive" in input ? "withdraw" : "adopt") &&
		pair.provider === provider && pair.runId === env.GITHUB_RUN_ID && /^[1-9]\d{0,15}$/u.test(pair.runId) &&
		pair.attempt === "1" && env.GITHUB_RUN_ATTEMPT === "1" &&
		sha(pair.reviewId) && sha(pair.targetSha256) && sha(pair.configurationSha256) &&
		(targetSha256 === undefined || targetSha256 === pair.targetSha256) &&
		Number.isSafeInteger(pair.start) && Number.isSafeInteger(pair.deadline) && typeof pair.check === "function", p3SequenceError);
	const { start, deadline, reviewId, configurationSha256 } = pair;
	const binding = { reviewId, targetSha256: pair.targetSha256, configurationSha256 };
	function check() {
		pair.check();
		const now = Date.now();
		assert(start <= now && now < deadline, p3SequenceError);
	}
	return { start, deadline, binding, check };
}

export function namedWithdrawalCheck(installedWithdrawalArchive: string, env: NodeJS.ProcessEnv, provider: string, targetSha256: string) {
	if (Date.now() < p3Deadline) return () => assert(Date.now() < p3Deadline, p3SequenceError);
	return measurementPair({ installedWithdrawalArchive }, env, provider, targetSha256).check;
}

function namedWindow(job: NamedJob, env: NodeJS.ProcessEnv, input: { relay: NamedRelay } | { writer: NamedWriter }) {
	const identity = "writer" in input ? input.writer : input.relay;
	assert(identity, drift);
	const { runId, attempt } = identity;
	assert(isNamedP3Measurement(job) && job.transport === "paseo-sdk-pod" &&
		/^[1-9]\d{0,15}$/u.test(runId) && runId === env.GITHUB_RUN_ID &&
		attempt === "1" && attempt === env.GITHUB_RUN_ATTEMPT, drift);
	// An expired handoff cannot start a new lookup or switch to another
	// delivery. The executor clock, never an input flag, selects the source.
	const now = Date.now();
	const legacy = now < p3Deadline;
	if ("relay" in input) {
		const { startedAt, deadline, pair } = input.relay;
		assert(Number.isSafeInteger(startedAt) && startedAt <= now &&
			Number.isSafeInteger(deadline) && now < deadline && (legacy ? !pair : pair), drift);
	}
	const { namespace, sourceCommit, templateId, transport, imageDigest, configurationRevision, modelId,
		modelOptionId, reasoningLevel, runtimeConfigVersion, validationContext, paseoStdioCandidate } = job;
	// The SDK companion has no stdio field. The delivery reader compares
	// its image, configuration and model against the same Claude target.
	const reviewed = legacy ? undefined : measurementPair({
		namespace, sourceCommit, templateId, transport, imageDigest, configurationRevision,
		modelId, modelOptionId, reasoningLevel, runtimeConfigVersion, validationContext,
		...(paseoStdioCandidate !== undefined && { paseoStdioCandidate }),
	}, env, templateId, "writer" in input ? input.writer.targetSha256 : undefined);
	const pair = reviewed?.binding;
	const limit = reviewed?.deadline ?? p3Deadline;
	let relay: NamedRelay;
	if ("writer" in input) {
		const { previous, reuseBefore } = input.writer;
		if (previous) assert(templateId === "claude" && paseoStdioCandidate && previous.runId === runId && previous.attempt === attempt &&
			isDeepStrictEqual(previous.pair, pair), drift);
		relay = { runId, attempt, startedAt: Date.now(), deadline: Math.min(limit, reuseBefore, previous?.deadline ?? limit),
			...(pair && { pair }) };
	} else relay = input.relay;
	const { startedAt, deadline } = relay;
	assert(isDeepStrictEqual(relay, { runId, attempt, startedAt, deadline, ...(pair && { pair }) }) &&
		Number.isSafeInteger(startedAt) && Number.isSafeInteger(deadline) && deadline <= limit &&
		(!reviewed || startedAt >= reviewed.start), drift);
	if (paseoStdioCandidate) {
		const { provider, sourceCommit, sha256, validUntil } = paseoStdioCandidate as Record<string, unknown>;
		assert(provider === templateId && sourceCommit === p3Application && sha(sha256) &&
			(!pair || sha256 === pair.targetSha256) &&
			typeof validUntil === "number" && Number.isSafeInteger(validUntil) && deadline <= validUntil, drift);
	}
	function check() {
		reviewed?.check();
		const now = Date.now();
		assert(startedAt <= now && now < deadline, "writer" in input ? "VALIDATION_EXPIRED_OR_CLOCK_INVALID" : drift);
	}
	check();
	return { named: true as const, deadline, check, relay };
}

export function namedPreflightWindow(job: NamedJob, relay: NamedRelay, env: NodeJS.ProcessEnv) {
	return namedWindow(job, env, { relay });
}

export function namedWriterWindow(job: NamedJob, env: NodeJS.ProcessEnv, writer: NamedWriter) {
	return namedWindow(job, env, { writer });
}

type Measurement = Target & {
	templateId: string; imageDigest: string; configurationRevision: string; initialMeasurement?: InitialMeasurement;
	namespace: string; sourceCommit: string; paseoStdioCandidate?: unknown;
	transport?: string;
};
type Runner = Measurement & {
	initialRelay: InitialRelay | NamedRelay; initialMeasurement: InitialMeasurement; containerName: string; imageReference: string; outputDirectory: string;
	initialPodUid: string; initialContainerId: string; networkPolicyUidSha256: string; networkPolicySpecSha256: string;
};
type Kube = (args: string[], timeout: number) => string;
// This is the existing immutable intent, not evidence that a Host accepted it.
// Hash the exact bytes (no token or private key is written to this file).
type Attempt = InitialRelay | NamedRelay | { runId: string; attempt: string; startedAt: number };
function readIntent(job: Measurement, approval: Attempt, directory: string) {
	const initial = "pendingAt" in approval;
	const tracked = "deadline" in approval;
	if (!initial) {
		assert(isNamedP3Measurement(job) && approval.attempt === "1" && /^[1-9]\d{0,15}$/u.test(approval.runId), drift);
	}
	const bytes = privateBytesSync(join(directory, "submit-intent.json"));
	const intent = JSON.parse(bytes.toString());
	const { containerSha256, networkPolicyUidSha256, networkPolicySpecSha256 } = intent;
	// Facts about Host acceptance, connections and writes do not exist at intent time.
	assert(Object.keys(intent).every(key => [
		"sourceCommit", "imageDigest", "frozen", "authorizationRecordId", "submittedAt", "configurationRevision",
		"namespace", "podUid", "grantId", "requestDigest",
		...(tracked ? ["initialRelay", "initialMeasurement", "templateId", "containerSha256",
			"networkPolicyUidSha256", "networkPolicySpecSha256"] : []),
	].includes(key)) && bytes.equals(Buffer.from(JSON.stringify(intent) + "\n")) && /^(codex|pi|claude|opencode)$/u.test(job.templateId) &&
		/^sha256:[a-f0-9]{64}$/u.test(job.imageDigest) && intent.namespace === job.validationContext.namespace &&
		job.validationContext.sourceCommit === p3Application && intent.sourceCommit === p3Application &&
		intent.imageDigest === job.imageDigest &&
		intent.configurationRevision === job.configurationRevision && Number.isSafeInteger(intent.submittedAt) && intent.submittedAt <= Date.now() &&
		(initial ? approval.pendingAt <= intent.submittedAt && intent.submittedAt < approval.deadline :
			approval.startedAt <= intent.submittedAt && intent.submittedAt < (tracked ? approval.deadline : p3Deadline)) &&
		[intent.podUid, intent.frozen.executionId, intent.grantId, intent.authorizationRecordId, intent.frozen.requestId,
			intent.frozen.traceId, intent.frozen.principal?.id, intent.frozen.agentId, intent.frozen.turnId,
			intent.frozen.conversationId, intent.frozen.keyBinding?.ciphertextRef].every(id => typeof id === "string" && id) &&
		intent.frozen.sessionGeneration === 1 && intent.frozen.hostSessionRef === null && intent.frozen.keyBinding.version === 1 &&
		sha(intent.requestDigest) && (!tracked || (job.initialMeasurement && intent.templateId === job.templateId &&
			intent.frozen.executionId === initialExecutionId(job.initialMeasurement) &&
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

// Read-only correlation for the owner before projection and for the writer
// after cleanup. This file is not an independent Host answer. Never pass its
// session or authorization record back to a signer or an event reader.
type ResultJob = Measurement & {
	initialMeasurement: InitialMeasurement; initialRelay: InitialRelay | NamedRelay; outputDirectory: string;
	modelId: string; runtimeConfigVersion: string; operatorApprovalRef: string;
};

async function resultFiles(job: ResultJob, { intent, scope }: ReturnType<typeof readIntent>) {
	const directory = job.outputDirectory;
	const executionId = initialExecutionId(job.initialMeasurement);
	const { sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt } = intent;
	const checkpoint = privateBytesSync(join(directory, "in-flight.json"));
	const { RuntimeOperationResponseV4Schema } = await import("../../packages/contracts/src/runtime/index.ts");
	const { templatePreflightExpectedReply } = await import("./production-template-measurement.ts");
	const accepted = RuntimeOperationResponseV4Schema.parse(JSON.parse(checkpoint.toString()).accepted);
	assert(accepted.operationId === executionId &&
		accepted.result.outcome === "accepted" && ["running", "completed"].includes(accepted.result.status) &&
		checkpoint.equals(Buffer.from(JSON.stringify({ sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt, accepted }) + "\n")), drift);
	const bytes = privateBytesSync(join(directory, "template-model-preflight.receipt.json"));
	const raw = JSON.parse(bytes.toString());
	assert(raw.schemaVersion === 1 && raw.scope === "isolated-template-real-model" &&
		raw.executionId === executionId && raw.hostSessionRefSha256 === hash(accepted.hostSessionRef) &&
		raw.submittedAt === submittedAt && raw.sourceCommit === sourceCommit && raw.imageDigest === imageDigest &&
		raw.operatorApprovalRef === job.operatorApprovalRef && raw.templateId === job.templateId &&
		raw.modelId === job.modelId && raw.runtimeConfigVersion === job.runtimeConfigVersion &&
		isDeepStrictEqual(raw.nativeTelemetryModelIds, [initialTelemetryModelId(job)]) &&
		raw.configurationRevision === job.configurationRevision && raw.transport === job.transport &&
		raw.terminalStatus === "completed" && raw.replyMatched === true && raw.replySha256 === hash(templatePreflightExpectedReply) &&
		raw.resumedExistingExecution === false &&
		Number.isSafeInteger(raw.validatedAt) && raw.validatedAt >= submittedAt &&
		Array.isArray(raw.modelOperationRefs) && raw.modelOperationRefs.length > 0 && raw.modelOperationRefs.every(sha) &&
		new Set(raw.modelOperationRefs).size === raw.modelOperationCount && raw.modelOperationCount === raw.modelOperationRefs.length, drift);
	return { raw, hashes: { intentSha256: scope.intentSha256, checkpointSha256: hash(checkpoint), rawSha256: hash(bytes) } };
}

export async function readInitialRunnerResult(job: ResultJob & Runner & { agentId: string; grantPrivateKeyFile: string }) {
	const record = runnerIntent(job);
	assert(record.intent.frozen.agentId === job.agentId, drift);
	const { raw, hashes } = await resultFiles(job, record);
	noteInitialProjection(job.initialMeasurement, job.grantPrivateKeyFile, hashes);
	return { raw, hashes };
}

export async function readInitialResultFiles(job: ResultJob) {
	const record = readIntent(job, job.initialRelay, job.outputDirectory);
	return { ...await resultFiles(job, record), scope: record.scope, cleanup: reportedCleanup(job.outputDirectory, job, record.intent) };
}

type Turn = ReturnType<ReturnType<typeof observeInitialTurn>["checkProjection"]>;
type Files = Awaited<ReturnType<typeof resultFiles>>;

// Reconstruct the binding from the current job, original intent, Host
// response and exact bytes. Only the live reader knows the attempt and
// its reported usage. Neither may be inferred from the operation count.
export function checkInitialTurn(value: unknown, { raw, hashes }: Files, candidateSha256: string) {
	const { operations } = value as Turn;
	assert(Array.isArray(operations) && operations.length === raw.modelOperationCount, drift);
	const attempts = new Set<string>();
	const expected = operations.map(({ attemptSha256, usage }, index) => {
		assert(sha(attemptSha256) && !attempts.has(attemptSha256), drift);
		attempts.add(attemptSha256);
		assert(usage === "unreported" || (usage && typeof usage === "object" && !Array.isArray(usage) &&
			Object.entries(usage).every(([key, count]) => ["inputTokens", "outputTokens", "cachedInputTokens"].includes(key) &&
				Number.isSafeInteger(count) && count >= 0)), drift);
		return { operationSha256: raw.modelOperationRefs[index] as string, attemptSha256, usage };
	});
	const turn = { ...hashes, executionId: raw.executionId as string, hostSessionRefSha256: raw.hostSessionRefSha256 as string,
		operations: expected, candidateSha256 };
	assert(isDeepStrictEqual(value, turn), drift);
	return turn;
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

// Named measurements keep the original Pod and policy reads. Bind the
// submitted intent to that instance without another cluster request.
export function checkNamedIntent(job: Runner & { agentId: string }, intentSha256: string, pod: Runtime, modelConfig: string) {
	assert("startedAt" in job.initialRelay &&
		!lstatSync(join(job.outputDirectory, "in-flight.json"), { throwIfNoEntry: false }) &&
		runnerIntent(job).scope.intentSha256 === intentSha256, drift);
	const scope = "AGENT_INFRA_RUNTIME_SESSION_SCOPE";
	assert(isDeepStrictEqual(pod.spec.containers[0]?.env?.filter(entry => entry.name === scope),
		[{ name: scope, value: job.agentId + ":" + job.containerName }]), drift);
	checkInitialRuntime(job, pod);
	const name = "AGENT_INFRA_RUNTIME_MODEL_CONFIG";
	assert(modelConfig && isDeepStrictEqual(pod.spec.containers[0]?.env?.filter(entry => entry.name === name),
		[{ name, value: modelConfig }]), drift);
}

// Check the deployed policy and the actual instance against the original
// layout. This is not a second DNS/TLS client or a grant to send a Turn.
export function checkInitialModelEgress(job: Runner & { initialRelay: InitialRelay }, intentSha256: string, modelConfig: string, deadline: number, kube: Kube, reviewed?: P3Scope) {
	const current = () => {
		checkInitialRelayBinding(job, process.env, job.initialRelay, deadline, reviewed);
		assert(!lstatSync(join(job.outputDirectory, "in-flight.json"), { throwIfNoEntry: false }), drift);
		assert(runnerIntent(job).scope.intentSha256 === intentSha256, drift);
	};
	const read = (resource: string) => {
		const left = deadline - Date.now();
		assert(left > 0, drift);
		return JSON.parse(kube(["get", resource, job.containerName, "-o", "json"], Math.min(10_000, left)));
	};
	current();
	const pod: Runtime = read("pod");
	checkInitialRuntime(job, pod);
	const name = "AGENT_INFRA_RUNTIME_MODEL_CONFIG";
	const selected = pod.spec.containers[0]?.env?.filter(entry => entry.name === name);
	assert(modelConfig && isDeepStrictEqual(selected, [{ name, value: modelConfig }]), drift);
	checkNetwork(job, pod, read("networkpolicy"));
	current();
}

// The writer's work directory is temporary. Copy only the matching child's
// resource states into its protected log, never infer success from process
// exit, and never lose the intent when cleanup evidence is incomplete.
function reportedCleanup(directory: string, job: Measurement, intent: {
	podUid: string; networkPolicyUidSha256: string; frozen: { agentId: string };
}) {
	try {
		const bytes = privateBytesSync(join(directory, "owned-resource-identities.json"));
		const record = JSON.parse(bytes.toString());
		const { owner, resources } = record;
		const kinds = ["Secret", "ServiceAccount", "NetworkPolicy", "PersistentVolumeClaim", "Pod"];
		assert(record.schemaVersion === 1 && record.kind === "ack-template-owned-resources" &&
			record.templateId === job.templateId && record.sourceCommit === job.sourceCommit &&
			record.namespace === job.namespace && record.imageDigest === job.imageDigest &&
			typeof owner === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(owner) &&
			Array.isArray(resources) && resources.length === kinds.length &&
			bytes.equals(Buffer.from(JSON.stringify(record) + "\n")));
		const suffix = job.templateId + "-" + owner.slice(0, 8);
		assert(intent.frozen.agentId === "template-validation-agent-" + suffix);
		const states = Object.fromEntries(kinds.map((kind, index) => {
			const resource = resources[index];
			assert(resource.kind === kind && resource.name === "ack-preflight-" + suffix &&
				typeof resource.uid === "string" && resource.uid &&
				["created", "deleted", "absent", "cleanup-unverified"].includes(resource.state));
			if (kind === "Pod") assert(resource.uid === intent.podUid);
			if (kind === "NetworkPolicy") assert(hash(resource.uid) === intent.networkPolicyUidSha256);
			return [kind, resource.state];
		}));
		return { sha256: hash(bytes), states };
	} catch {
		return "unavailable";
	}
}

// No authorised acceptance can be recovered from the child directory.
// Keep the original attempt for reconciliation, even if the child exits zero
// or writes a checkpoint or a complete-looking set of local results.
export function previewMeasurementIntentLog(job: Measurement, approval: Attempt, directory: string) {
	const label = "pendingAt" in approval ? "initial-model-egress" : job.paseoStdioCandidate ? "paseo-stdio" : "claude-paseo";
	try {
		const { scope, intent } = readIntent(job, approval, directory);
		const cleanup = "deadline" in approval ? reportedCleanup(directory, job, intent) : undefined;
		return label + " " + JSON.stringify({ scope, submitted: "unknown", cleanup }) + "\n";
	} catch {
		return label + " unavailable\n";
	}
}
