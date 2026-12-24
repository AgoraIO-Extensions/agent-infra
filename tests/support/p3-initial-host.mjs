import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { initialAttemptEffect } from "../../deploy/ack/preview-initial-journal.ts";
import {
	checkInitialInstance,
	initialMeasurement,
	renderInitialTemplatePreflightPod,
} from "../../deploy/ack/preview-initial-measurement.ts";
import { effectiveTemplatePreflightRuntimeInputs } from "../../deploy/ack/production-template-measurement.ts";
import { renderTemplatePreflightPod } from "../../deploy/ack/template-model-preflight.mjs";
import { networkPolicySpecSha256V1 as digest } from "../../packages/platform-core/src/workload-network-policy.ts";

const hash = (data) => createHash("sha256").update(data).digest("hex");

// Deterministic delivery to the executor's reducer. Do not alter the Host
// records or depend on the relative timing of the TLS callback and close.
export function lateInitialFlush(attempt, submittedAt, expected, records) {
	const observe = (rows) =>
		initialAttemptEffect(attempt, submittedAt, expected, rows);
	const prior = records.filter((row) => row.stage !== "flushed");
	const callbacks = records.filter((row) => row.stage === "flushed");
	assert.equal(callbacks.length, 1);
	assert.equal(prior.at(-1).outcome, "unknown");
	const before = observe(prior);
	assert.equal(before.outcome, "unknown");
	assert.equal(before.flushedBytes, undefined);
	const after = observe([...prior, ...callbacks]);
	assert.equal(after.outcome, "unknown");
	assert.equal(after.operationSha256, hash(attempt.operationRef));
	assert.equal(after.attemptSha256, hash(attempt.attemptRef));
	assert.equal(after.checkSha256, expected.checkSha256);
	assert(before.handedOffBytes > 0);
	assert.equal(after.handedOffBytes, before.handedOffBytes);
	assert.equal(after.flushedBytes, callbacks[0].acceptedBytes);
	assert.deepEqual(after, observe(records));
	assert.equal(observe([]).outcome, "unknown");
	return after;
}

// Both getters observe the original operation. No sender or retry callback
// is available during reconciliation. Use the controlled endpoint's own
// counters, independent of the sender's handed-off and flushed byte counts.
export async function checkLostInitialConfirmation({
	attempt,
	submittedAt,
	expected,
	records,
	read,
	receiver,
}) {
	const received = receiver();
	assert.equal(received.requests, 1);
	assert.equal(received.authorizationHeaders, 1);
	assert(received.bodyBytes > 0);
	assert(
		records.every(
			(row) =>
				row.operationRef === attempt.operationRef &&
				row.attemptRef === attempt.attemptRef,
		),
	);
	const late = lateInitialFlush(attempt, submittedAt, expected, records);
	assert.equal(received.rawBytes, late.handedOffBytes);
	assert.equal(received.bodyBytes, late.bodyBytes);
	assert.deepEqual(await read(), late);
	assert.deepEqual(receiver(), received);
}

// The render and its sidecars are real. The placement, Ready status and
// cluster identities here are isolated fixtures, never dataplane evidence.
export function initialHostFixture({
	templateId,
	transport,
	sourceCommit,
	executorSha,
	publicKey,
	origin,
	pendingAt,
	deadline,
	outputDirectory,
	serviceToken = "isolated-service-fixture",
	render = renderTemplatePreflightPod,
}) {
	const codex = templateId === "codex";
	const imageDigest = "sha256:" + hash(templateId + (transport ?? "native"));
	const namespace = "agent-infra-preview-p3";
	const validationContext = {
		sourceCommit,
		clusterUid: "isolated-cluster",
		namespace,
		namespaceUid: "isolated-namespace",
		installationId: "isolated-installation",
	};
	const modelEgress = ["127.0.0.1", "::1"].map((ip) => ({
		destination: { ip },
		port: Number(new URL(origin).port || 443),
	}));
	const dnsEgress = [{ ip: "127.0.0.1" }];
	const job = {
		schemaVersion: 1,
		scope: "isolated-template-real-model",
		kubeconfig: "/unused/kubeconfig",
		namespace,
		sourceCommit,
		validationContext,
		templateId,
		driver: templateId === "opencode" ? "acp" : templateId,
		protocol: codex ? "openai-responses-v1" : "anthropic-messages-v1",
		transport,
		operatorApprovalRef: "isolated-fixture",
		worktree: "/unused/source",
		outputDirectory,
		imageReference:
			(codex
				? "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex"
				: "registry.example.test/runtime") +
			"@" +
			imageDigest,
		imageDigest,
		modelId: codex ? "synthetic-selected" : "claude-opus-5",
		modelOptionId: "model-option-primary",
		reasoningLevel: "high",
		configurationRevision: "synthetic-revision",
		runtimeConfigVersion: "synthetic-version",
		approvedRelayOrigin: origin,
		grantPrivateKeyFile: "/unused/grant",
		runtimeServiceTokenFile: "/unused/token",
		relayKeyFile: "/unused/key",
		expectedResourceLimits: { cpu: "1", memory: "2Gi" },
		placement: {
			nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
			tolerations: [
				{
					key: "virtual-kubelet.io/provider",
					operator: "Equal",
					value: "alibabacloud",
					effect: "NoSchedule",
				},
			],
		},
		resourceProfileRef: "fixture-profile",
		storageSize: "20Gi",
		storageClassName: "test-essd",
		modelEgress,
		dnsEgress,
		...(codex && {
			codexSessionExecutor: {
				resources: {
					requests: { cpu: "250m", memory: "256Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
				tmpSizeLimit: "128Mi",
				placement: { architecture: "amd64" },
			},
		}),
	};
	const scope = {
		runId: "6000001",
		attempt: "1",
		executorSha,
		configurationSha256: hash("isolated-inputs"),
		networkSha256: hash("isolated-network"),
		deadline,
		installationSha256: digest(validationContext),
	};
	const owner = randomUUID();
	const initial = {
		...job,
		initialMeasurement: initialMeasurement(publicKey),
		initialRelay: {
			...scope,
			pendingAt,
			targetSha256: digest({
				scope,
				approvedRelayOrigin: origin,
				modelEgress,
				dnsEgress,
			}),
		},
	};
	const { modelEndpoint } = effectiveTemplatePreflightRuntimeInputs(job);
	const parameters = {
		job,
		owner,
		publicKey: publicKey.export({ type: "spki", format: "pem" }),
		modelConfig: JSON.stringify({
			schemaVersion: 4,
			configVersion: job.runtimeConfigVersion,
			defaultModelOptionId: job.modelOptionId,
			defaultReasoningLevel: job.reasoningLevel,
			modelOptions: [
				{
					modelOptionId: job.modelOptionId,
					protocol: job.protocol,
					authentication: codex ? "bearer" : "api-key",
					endpoint: modelEndpoint,
					model: job.modelId,
					reasoningLevels: [job.reasoningLevel],
				},
			],
		}),
		serviceToken,
	};
	const ordinary = render(parameters);
	const rendered = renderInitialTemplatePreflightPod(
		render,
		parameters,
		initial.initialRelay,
		initial.initialMeasurement,
	);
	const { pod, networkPolicy } = structuredClone(rendered);
	assert.equal(ordinary.pod.spec.containers[0].command, undefined);
	assert.equal(ordinary.pod.spec.containers[0].args, undefined);
	assert.deepEqual(
		pod.spec.containers.slice(1),
		ordinary.pod.spec.containers.slice(1),
	);
	const containerID = "containerd://" + hash(owner);
	pod.metadata.uid = randomUUID();
	pod.spec.dnsPolicy = "ClusterFirst";
	pod.status = {
		containerStatuses: [
			{ name: "runtime", containerID, ready: true, restartCount: 0 },
		],
	};
	networkPolicy.metadata.uid = randomUUID();
	const runner = {
		...initial,
		agentId:
			"template-validation-agent-" + templateId + "-" + owner.slice(0, 8),
		containerName: pod.metadata.name,
		initialPodUid: pod.metadata.uid,
		initialContainerId: containerID,
		networkPolicyUidSha256: hash(networkPolicy.metadata.uid),
		networkPolicySpecSha256: hash(JSON.stringify(networkPolicy.spec)),
	};
	checkInitialInstance(runner, pod);
	return {
		runner,
		pod,
		networkPolicy,
		binding: rendered.binding,
		attestation: rendered.attestation,
	};
}
