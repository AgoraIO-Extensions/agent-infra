import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { RuntimeOperationResponseV4Schema } from "../../packages/contracts/src/runtime/index.ts";
import { networkPolicySpecSha256V1 as digest } from "../../packages/platform-core/src/workload-network-policy.ts";
import { p3Application, p3Deadline } from "./preview-p3-sequence.ts";
import { checkInitialHostInstance, checkInitialMeasurement, checkInitialRuntime, type InitialHostJob, type InitialMeasurement } from "./preview-initial-measurement.ts";
import { privateBytesSync } from "./private-input.ts";
import type { initialHostJournal } from "./preview-initial-journal.ts";
import type { observeRelay } from "./template-model-egress-pod.mts";

const drift = "PREFLIGHT_NETWORK_DRIFT";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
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

export function checkInitialRelayBinding(job: Target, env: NodeJS.ProcessEnv, approval: InitialRelay, deadline?: number) {
	const { pendingAt, ...binding } = approval;
	assert(deadline !== undefined && Number.isSafeInteger(pendingAt) && pendingAt > 0 && pendingAt <= Date.now() &&
		Date.now() < deadline && isDeepStrictEqual(binding, initialRelayBinding(job, env, binding.configurationSha256,
			binding.networkSha256, deadline)), drift);
}

type Observation = Awaited<ReturnType<typeof observeRelay>>;
type Measurement = Target & {
	templateId: string; imageDigest: string; configurationRevision: string; initialMeasurement: InitialMeasurement;
};
type Runner = Measurement & {
	initialRelay: InitialRelay; containerName: string; outputDirectory: string;
	initialPodUid: string; initialContainerId: string; networkPolicyUidSha256: string; networkPolicySpecSha256: string;
};
type Kube = (args: string[], timeout: number, input?: string) => string;
const receiptFile = "initial-model-egress.receipt.json";
const encode = (scope: object, observation?: Observation) =>
	JSON.stringify({ scope, observation, modelConnection: "unproven", submitted: false }) + "\n";

// This is the existing immutable intent, not evidence that a Host accepted it.
// Hash the exact bytes (no token or private key is written to this file).
function readIntent(job: Measurement, approval: InitialRelay, directory: string, application = p3Application) {
	checkInitialMeasurement(job.initialMeasurement);
	const bytes = privateBytesSync(join(directory, "submit-intent.json")).toString();
	const intent = JSON.parse(bytes);
	const { containerSha256, networkPolicyUidSha256, networkPolicySpecSha256 } = intent;
	// Facts about Host acceptance, connections and writes do not exist at intent time.
	assert(Object.keys(intent).every(key => [
		"sourceCommit", "imageDigest", "frozen", "authorizationRecordId", "submittedAt", "configurationRevision",
		"namespace", "podUid", "grantId", "requestDigest", "initialRelay", "initialMeasurement", "templateId",
		"containerSha256", "networkPolicyUidSha256", "networkPolicySpecSha256",
	].includes(key)) && bytes === JSON.stringify(intent) + "\n" && /^(codex|pi|claude|opencode)$/u.test(job.templateId) &&
		/^sha256:[a-f0-9]{64}$/u.test(job.imageDigest) && intent.namespace === job.validationContext.namespace &&
		intent.sourceCommit === application && intent.templateId === job.templateId && intent.imageDigest === job.imageDigest &&
		intent.configurationRevision === job.configurationRevision && Number.isSafeInteger(intent.submittedAt) && intent.submittedAt <= Date.now() &&
		approval.pendingAt <= intent.submittedAt && intent.submittedAt < approval.deadline &&
		[intent.podUid, intent.frozen.executionId, intent.grantId, intent.authorizationRecordId].every(id => typeof id === "string" && id) &&
		[intent.requestDigest, containerSha256, networkPolicyUidSha256, networkPolicySpecSha256].every(sha) &&
		isDeepStrictEqual(intent.initialRelay, approval) &&
		isDeepStrictEqual(intent.initialMeasurement, job.initialMeasurement), drift);
	return { intent, scope: { ...approval, ...job.initialMeasurement, templateId: job.templateId, imageDigest: job.imageDigest,
		intentSha256: hash(bytes), executionSha256: hash(intent.frozen.executionId), podUidSha256: hash(intent.podUid),
		containerSha256, networkPolicyUidSha256, networkPolicySpecSha256 } };
}

function runnerIntent(job: Runner, application = p3Application) {
	const record = readIntent(job, job.initialRelay, job.outputDirectory, application);
	const { intent } = record;
	assert(job.initialPodUid && job.initialContainerId && intent.podUid === job.initialPodUid &&
		intent.containerSha256 === hash(job.initialContainerId) && intent.networkPolicyUidSha256 === job.networkPolicyUidSha256 &&
		intent.networkPolicySpecSha256 === job.networkPolicySpecSha256, drift);
	return record;
}

type Resource = { metadata: { uid: string; name: string; namespace: string; deletionTimestamp?: string } };
type Runtime = Resource & Parameters<typeof checkInitialRuntime>[1] & {
	metadata: { labels: Record<string, string> };
	spec: { hostNetwork?: boolean; hostAliases?: unknown[]; dnsConfig?: unknown; dnsPolicy: string };
};
type Policy = Resource & { spec: { ingress?: unknown[]; podSelector: { matchLabels: Record<string, string> } } };

function checkNetwork(job: Runner, pod: Runtime, policy: Policy) {
	for (const { metadata } of [pod, policy]) {
		assert(metadata.name === job.containerName && metadata.namespace === job.validationContext.namespace &&
			!metadata.deletionTimestamp, drift);
	}
	assert(!pod.spec.hostNetwork && !pod.spec.hostAliases?.length && !pod.spec.dnsConfig && pod.spec.dnsPolicy === "ClusterFirst", drift);
	const labels = Object.entries(policy.spec.podSelector.matchLabels);
	assert(labels.length && labels.every(([key, value]) => pod.metadata.labels[key] === value) &&
		policy.metadata.uid && hash(policy.metadata.uid) === job.networkPolicyUidSha256 &&
		hash(JSON.stringify({ ...policy.spec, ingress: policy.spec.ingress ?? [] })) === job.networkPolicySpecSha256, drift);
}

// This projection belongs to the writer. It must come from the independently
// checked approval, sealed archive and raw evidence, never from the handoff,
// operatorApprovalRef, or the network scope digest.
export type InitialPurpose = {
	approvalRef: string; approvalSha256: string; packageSha256: string; evidenceSha256: string;
};

// Project only facts that already exist at the original intent. In particular,
// the service token, model key, later operation/attempt and socket are absent.
// This is for joining records, never a substitute for independent approval.
export function initialHostIntent(job: Runner & InitialHostJob, pod: Runtime, intentSha256: string, policy: Policy,
	purpose: InitialPurpose) {
	checkInitialHostInstance(job, pod);
	checkNetwork(job, pod, policy);
	const { pendingAt, targetSha256, ...scope } = job.initialRelay;
	const { validationContext, approvedRelayOrigin, modelEgress, dnsEgress } = job;
	const { intent, scope: original } = runnerIntent(job, job.sourceCommit);
	assert(purpose && typeof purpose.approvalRef === "string" &&
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(purpose.approvalRef) &&
		sha(purpose.approvalSha256) && sha(purpose.evidenceSha256) && purpose.packageSha256 === scope.configurationSha256, drift);
	const { approvalRef, approvalSha256, packageSha256, evidenceSha256 } = purpose;
	assert(isDeepStrictEqual(purpose, { approvalRef, approvalSha256, packageSha256, evidenceSha256 }), drift);
	assert(intentSha256 === original.intentSha256 && intent.frozen.agentId === job.agentId &&
		intent.frozen.keyBinding?.subjectId === job.agentId && validationContext.sourceCommit === job.sourceCommit &&
		validationContext.namespace === job.namespace && validationContext.namespaceUid &&
		validationContext.clusterUid && validationContext.installationId && scope.installationSha256 === digest(validationContext) &&
		sha(scope.networkSha256) && sha(scope.configurationSha256) &&
		targetSha256 === digest({ scope, approvedRelayOrigin, modelEgress, dnsEgress }), drift);
	const { templateId, driver, transport, protocol, configurationRevision, runtimeConfigVersion,
		modelId, modelOptionId, reasoningLevel } = job;
	const relay = new URL(approvedRelayOrigin);
	assert(relay.protocol === "https:" && relay.origin === approvedRelayOrigin && modelEgress.length &&
		modelEgress.every(entry => entry.port === Number(relay.port || 443)), drift);
	return {
		scope: original, submittedAt: intent.submittedAt,
		originSha256: hash(approvedRelayOrigin), addresses: modelEgress.map(item => hash(item.destination.ip)).sort(),
		binding: {
			approvalRef, approvalSha256, packageSha256, evidenceSha256,
			runId: scope.runId, runAttempt: Number(scope.attempt), executorSha: scope.executorSha, appSha: job.sourceCommit,
			pendingAt, measureId: job.initialMeasurement.measureId,
			template: { templateId, driver, transport: transport ?? null, protocol, configurationRevision, runtimeConfigVersion,
				modelId, modelOptionId, reasoningLevel },
			imageDigest: job.imageDigest, podUid: job.initialPodUid, containerId: job.initialContainerId,
			policyUid: policy.metadata.uid, rulesSha256: job.networkPolicySpecSha256,
			executionId: intent.frozen.executionId, grantId: intent.grantId, authorizationRecordId: intent.authorizationRecordId,
			requestDigest: intent.requestDigest, deadline: scope.deadline,
		},
	};
}

// Capture the direct Host reply before writing in-flight.json. This binding is
// held by the original runner, never supplied or reconstructed by a checkpoint.
export function initialAcceptance(intentSha256: string, response: unknown) {
	const parsed = RuntimeOperationResponseV4Schema.safeParse(response);
	assert(sha(intentSha256) && parsed.success && parsed.data.result.outcome === "accepted", drift);
	return Object.freeze({ intentSha256, acceptedSha256: hash(JSON.stringify(parsed.data)) });
}

// Only a newly observed direct response may create this checkpoint. A restart
// has no retained copy of the response, so it cannot reconstruct the binding.
export function persistInitialAcceptance(job: Runner, intentSha256: string, response: unknown) {
	assert(job.validationContext.namespace === "agent-infra-preview-p3" &&
		job.validationContext.sourceCommit !== p3Application, drift);
	const { intent, scope } = runnerIntent(job, job.validationContext.sourceCommit);
	const { sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt } = intent;
	const retained = initialAcceptance(intentSha256, response);
	const accepted = RuntimeOperationResponseV4Schema.parse(response);
	assert(scope.intentSha256 === intentSha256 && accepted.operationId === frozen.executionId, drift);
	const bytes = JSON.stringify({ sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt, accepted, intentSha256 }) + "\n";
	writeFileSync(join(job.outputDirectory, "in-flight.json"), bytes, { flag: "wx", mode: 0o600, flush: true });
	return retained;
}

// Losing the independent binding leaves an unknown operation. Do not sign
// even an event read for a session named only by a recovered checkpoint.
export function checkInitialReadback(job: Runner, checkpoint: Record<string, unknown>, requestDigest: string,
	original: ReturnType<typeof initialAcceptance> | undefined) {
	return checkedAcceptance(runnerIntent(job, job.validationContext.sourceCommit), checkpoint, requestDigest, original);
}

function checkedAcceptance({ intent, scope }: ReturnType<typeof readIntent>, checkpoint: Record<string, unknown>,
	requestDigest: string, original: ReturnType<typeof initialAcceptance> | undefined) {
	const { sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt } = intent;
	const { accepted, ...recorded } = checkpoint;
	const parsed = RuntimeOperationResponseV4Schema.safeParse(accepted);
	assert(parsed.success && parsed.data.operationId === frozen.executionId &&
		parsed.data.result.outcome === "accepted" && original?.intentSha256 === scope.intentSha256 &&
		original.acceptedSha256 === hash(JSON.stringify(parsed.data)) &&
		intent.requestDigest === requestDigest && isDeepStrictEqual(recorded,
			{ sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt, intentSha256: scope.intentSha256 }), drift);
	return parsed.data;
}

type Readback = Awaited<ReturnType<Awaited<ReturnType<typeof initialHostJournal>>["beforeCleanup"]>>;

// Reconstruct a bounded, non-authorizing diagnostic. The original model
// journal, raw answers, Host identities and signed submit stay with their owners.
function encodeReadback(scope: object, acceptance: ReturnType<typeof initialAcceptance>, readback: Readback) {
	const { handoffSha256, recordsAvailable, effects } = readback;
	assert(sha(handoffSha256) && typeof recordsAvailable === "boolean" && Array.isArray(effects) &&
		effects.length && isDeepStrictEqual(scope, readback.scope), drift);
	const rows = effects.map(effect => {
		const { operationSha256, attemptSha256, checkSha256, outcome, handedOffBytes, flushedBytes } = effect;
		const { authorizationBytes, bodyBytes, status } = "bodyBytes" in effect ? effect : {};
		assert(sha(operationSha256) && sha(attemptSha256) && (checkSha256 === undefined || sha(checkSha256)) &&
			[handedOffBytes, flushedBytes, authorizationBytes, bodyBytes].every(value =>
				value === undefined || (Number.isSafeInteger(value) && value >= 0)) &&
			(status == null || (Number.isSafeInteger(status) && status >= 100 && status < 600)) &&
			["rejected", "completed", "failed", "unknown"].includes(outcome) && (recordsAvailable || outcome === "unknown"), drift);
		return { operationSha256, attemptSha256, checkSha256, handedOffBytes, flushedBytes, authorizationBytes, bodyBytes,
			outcome, status };
	});
	return JSON.stringify({ scope, modelConnection: "unproven", submitted: true, acceptedSha256: acceptance.acceptedSha256,
		handoffSha256, recordsAvailable, effects: rows }) + "\n";
}

export function saveInitialReadback(job: Runner, acceptance: ReturnType<typeof initialAcceptance>, readback: Readback) {
	const { scope } = runnerIntent(job, job.validationContext.sourceCommit);
	assert(acceptance.intentSha256 === scope.intentSha256, drift);
	const file = join(job.outputDirectory, receiptFile);
	const bytes = encodeReadback(scope, acceptance, readback);
	writeFileSync(file, bytes, { flag: "wx", mode: 0o600, flush: true });
	assert(privateBytesSync(file).toString() === bytes, drift);
	return hash(bytes);
}

function checkedObservation(job: Target, result: Observation, bindingSha256: string, earliest: number, deadline: number) {
	const { startedAt, checkedAt, dnsExpiresAt, peers } = result;
	const addresses = job.modelEgress.map(entry => entry.destination.ip);
	const port = Number(new URL(job.approvedRelayOrigin).port || 443);
	assert([startedAt, checkedAt, dnsExpiresAt].every(Number.isSafeInteger) && earliest <= startedAt &&
		startedAt <= checkedAt && checkedAt <= Date.now() && checkedAt < Math.min(deadline, dnsExpiresAt) &&
		Array.isArray(peers) && peers.length === addresses.length && peers.every(peer => sha(peer.certificateSha256)), drift);
	const expected = { bindingSha256, originSha256: hash(job.approvedRelayOrigin), port, startedAt, dnsExpiresAt, checkedAt,
		peers: addresses.map((ip, i) => ({ addressSha256: hash(ip), certificateSha256: peers[i]!.certificateSha256 })) };
	assert(isDeepStrictEqual(result, expected), drift);
	return expected;
}

// The deployment removes the measurement directory after saving its protected
// log. Reconstruct only the fixed fields for that log. Never copy child output,
// the intent, or a file supplied by a subprocess into it.
export function initialEgressLog(job: Measurement, approval: InitialRelay, directory: string, readbackSha256?: string) {
	try {
		const { intent, scope } = readIntent(job, approval, directory, job.validationContext.sourceCommit);
		if (readbackSha256 !== undefined) {
			assert(job.validationContext.sourceCommit !== p3Application && sha(readbackSha256), drift);
			const saved = privateBytesSync(join(directory, "in-flight.json")).toString();
			const checkpoint = JSON.parse(saved);
			const bytes = privateBytesSync(join(directory, receiptFile)).toString();
			assert(hash(bytes) === readbackSha256 && saved === JSON.stringify(checkpoint) + "\n", drift);
			const verified = JSON.parse(bytes);
			const acceptance = { intentSha256: scope.intentSha256, acceptedSha256: verified.acceptedSha256 };
			checkedAcceptance({ intent, scope }, checkpoint, intent.requestDigest, acceptance);
			const record = encodeReadback(scope, acceptance, verified);
			assert(record === bytes, drift);
			return "initial-model-egress " + record;
		}
		assert(!lstatSync(join(directory, "in-flight.json"), { throwIfNoEntry: false }), drift);
		// A stopped child can leave only the intent. Keep its original identity
		// without turning the missing observation into proof of zero writes.
		if (!lstatSync(join(directory, receiptFile), { throwIfNoEntry: false }))
			return "initial-model-egress " + JSON.stringify({ scope, modelConnection: "unproven", submitted: "unknown" }) + "\n";
		assert(job.validationContext.sourceCommit === p3Application, drift);
		const bytes = privateBytesSync(join(directory, receiptFile)).toString();
		const { observation } = JSON.parse(bytes);
		const record = encode(scope, observation === undefined ? undefined :
			checkedObservation(job, observation, digest(scope), approval.pendingAt, approval.deadline));
		assert(record === bytes, drift);
		return "initial-model-egress " + record;
	} catch {
		return "initial-model-egress unavailable\n";
	}
}

// Called only for this first installation, after the durable submit intent and
// immediately before handing a turn (including its credential) to the Host.
export function checkInitialModelEgress(job: Runner, intentSha256: string, deadline: number, kube: Kube): never {
	const approval = job.initialRelay;
	assert(approval, drift);
	checkInitialRelayBinding(job, process.env, approval, deadline);
	const { scope } = runnerIntent(job);
	assert(scope.intentSha256 === intentSha256, drift);
	const bindingSha256 = digest(scope);
	const timeout = () => {
		const left = deadline - Date.now();
		assert(left > 0, drift);
		return Math.min(10_000, left);
	};
	const current = () => {
		const read = (resource: string) => JSON.parse(kube(["get", resource, job.containerName, "-o", "json"], timeout()));
		const pod = read("pod");
		checkInitialRuntime(job, pod);
		checkNetwork(job, pod, read("networkpolicy"));
	};
	const file = join(job.outputDirectory, receiptFile);
	assert(!lstatSync(file, { throwIfNoEntry: false }), drift);
	let observation: Observation | undefined;
	try {
		current();
		const { approvedRelayOrigin: origin, modelEgress, dnsEgress } = job;
		const port = Number(new URL(origin).port || 443);
		assert(modelEgress.every(entry => entry.port === port) && dnsEgress.every(entry => entry.ip), drift);
		const addresses = modelEgress.map(entry => entry.destination.ip);
		const resolvers = dnsEgress.map(entry => entry.ip);
		const script = readFileSync(new URL("./template-model-egress-pod.mts", import.meta.url), "utf8") +
			'\nimport { readFileSync } from "node:fs";\n' +
			'try { process.stdout.write(JSON.stringify(await observeRelay(JSON.parse(readFileSync(0,"utf8"))))); } catch { process.exitCode = 1; }';
		const sentAt = Date.now();
		const result: Observation = JSON.parse(kube(["exec", job.containerName, "-c", "runtime", "-i", "--",
			"node", "--input-type=module-typescript", "-e", script], timeout(),
			JSON.stringify({ origin, addresses, resolvers, bindingSha256, pendingAt: approval.pendingAt, deadline })));
		current();
		const expected = checkedObservation(job, result, bindingSha256, sentAt, deadline);
		assert(Date.now() < Math.min(deadline, expected.dnsExpiresAt), drift);
		observation = expected;
	} catch {
		// Do not forward Pod output, DNS answers, addresses or native errors.
	}
	const bytes = encode(scope, observation);
	writeFileSync(file, bytes, { mode: 0o600, flag: "wx", flush: true });
	assert(privateBytesSync(file).toString() === bytes && observation &&
		Date.now() < Math.min(deadline, observation.dnsExpiresAt), drift);
	// 510c6e9f opens a different socket in codex-model-transport.ts or
	// messages-model-transport.ts. Neither accepts this socket or exposes its
	// own peer before sending. An exec observation can never authorize fetch.
	throw new Error("PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
}
