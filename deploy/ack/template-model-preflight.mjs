#!/usr/bin/env node

import { assertPilotCodexBinding, isRetainedNativeCodexBinding, matchesTemplateDriverProtocol, paseoTemplateBinding, paseoTemplateEvidence, validCompanionCpuLimit } from "./paseo-template.mjs";
import { PaseoStdioCandidateIdentityV1Schema } from "../../packages/contracts/src/runtime/paseo-stdio-candidate.ts";
import { targetReference } from "../release/image-mirror.ts";
import { hashRuntimeInputsSecret, privateBytes, runtimeInputsHashAnnotation } from "./private-input.ts";
import { activeCodexTrialImage, activeWorkerSpecs } from "./active-codex-trial.ts";
import { codexAcsPlacementV1, eciPlacementFieldsV1, singleAgentSessionComputeV1 } from "./networkpolicy-enforcement.mjs";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CODEX_SESSION_EXECUTOR_ATTESTATION_ENV, CODEX_SESSION_EXECUTOR_BINDING_ENV, codexSessionExecutorAttestationV1, createCodexSessionExecutorBindingV1 } from "../../packages/agent-runtime/src/codex-session-executor-binding.ts";
import { acsPodMetadataV1, observedComputeInstanceIdV1, validateSessionRuntimePlacementV1, workloadResourceConfigurationHashV1, validateCodexSessionExecutorResourcePolicyV1, validateWorkloadControlResourcesV1, sessionSandboxResourceCostsV1, resourceQuantityEqualsV1, workloadResourcesEqualV1, workloadControlResourcesEqualV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { readSingleAgentTemplateValidationInput, templatePreflightValidationReceipt } from "./template-validation.mjs";
import { standardTemplateDefinitionsV1, templateValidationContextV1Schema } from "../../packages/model-catalog/dist/index.mjs";

import {addPiCompanion} from "../../apps/platform-worker/src/pi-pod.ts";
import { containerBoundaryAttestationV1, sessionScopeAttestationV1 } from "../../apps/platform-worker/src/container-boundary-attestation.ts";
import { effectiveTemplatePreflightRuntimeInputs, prepareProtectedMeasurement, projectProductionMeasurement } from "./production-template-measurement.ts";
import { createProductionPreflightSigningKey, persistProtectedTemplateFailure, protectedTemplateLifecycle, runProtectedDeployedTemplate, runProtectedTemplateRuntime } from "./template-preflight-production.ts";
import { capacityLayoutSha256, projectTemplateCapacity, readCapacityResources, requireProtectedCapacity } from "./template-preflight-capacity.ts";
import { nativeFailureCategory, productionTemplatePreflightFailureCodes, qualificationCleanupFailureCode, qualificationFailure, readQualificationFailure, formatQualificationFailure, preflightDiagnosticMaxLength,
	PreviewTerminalEvidenceError, formatPreviewPreflightFailure, previewPreflightFailure, readPreviewPreflightFailure } from "./template-preflight-failure-codes.mjs";

import { assertRecoveryCandidateClaim, candidateReceiptName } from "./isolated-recovery-candidate.ts";
import { loadAppSourceModule } from "./app-executor.ts";
import { assertQualificationFresh, assertQualificationJob, assertQualificationPodImage, assertQualificationServiceAccount, mirrorQualificationReadbackMatches, qualificationAbsence, qualificationActor, qualificationGuardStamps, qualificationImageTransportEvidence, qualificationResources, readQualificationScope } from "./isolated-recovery-qualification.ts";

import { cleanupQualificationResources } from "./template-qualification-cleanup.ts";

const runner = join(import.meta.dirname, "template-model-preflight-runner.mts");
const preflightLoopback = "127.0.0.1";
export { productionPreflightProtocolVersion } from "./production-template-measurement.ts";
const templates = new Set(["codex", "claude", "opencode", "pi"]);
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const sourcePattern = /^[a-f0-9]{40}$/u;
const namePattern = /^(?:ack-preflight-|sandbox-preflight-)[a-z0-9-]+$/u;
const controlResources = (job) => job.resources ?? { requests: { cpu: "100m", memory: "128Mi" }, limits: job.expectedResourceLimits };
const usesExecutor = (job) => job.templateId === "codex" && job.transport === undefined && job.codexSessionExecutor !== undefined;
const inheritsPlacement = (job) => job.codexSessionExecutor !== undefined && job.codexSessionExecutor.placement === undefined && job.placement === undefined;
export const isDefaultNodeToleration = (entry) => ["node.kubernetes.io/not-ready", "node.kubernetes.io/unreachable"].includes(entry.key) && entry.operator === "Exists" && entry.effect === "NoExecute" && (entry.tolerationSeconds === undefined || entry.tolerationSeconds === 300) && Object.keys(entry).every((key) => ["key", "operator", "effect", "tolerationSeconds"].includes(key));
const startupEventReasons = new Set([
	"Pulling", "Pulled", "SuccessfulHitImageCache", "ImageCacheNotFullMatch",
	"ImageCacheAutoCreated", "ImageCacheAutoEliminated",
]);
const timestampMs = (value) => {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(value)) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) && parsed >= 0 && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19) ? parsed : null;
};
const iso = (value) => value === null ? null : new Date(value).toISOString();
const durationSeconds = (from, to, maximum) =>
	from === null || to === null || to < from || to - from > maximum * 1000 ? null : (to - from) / 1000;

export function preflightLocalPort(value = process.env.AGENT_INFRA_PREFLIGHT_PORT) {
	if (value === undefined) return 35000 + Math.floor(Math.random() * 1000);
	if (!/^\d+$/u.test(String(value))) throw new Error("PREFLIGHT_PORT_INVALID");
	const port = Number(value);
	if (!Number.isSafeInteger(port) || port < 35000 || port > 35999) throw new Error("PREFLIGHT_PORT_INVALID");
	return port;
}

export function projectPodStartupReceipt({ job: input, expectedPod, pod, events, qualification }) {
	const job = validateTemplatePreflightJob(input);
	const podImageReference = qualification?.podImageReference ?? job.imageReference;
	const uid = pod?.metadata?.uid;
	if (!expectedPod || pod?.metadata?.name !== expectedPod.name || pod?.metadata?.namespace !== job.namespace ||
		pod?.metadata?.labels?.["agent-infra.validation-owner"] !== expectedPod.owner ||
		pod?.metadata?.labels?.["agent-infra.validation-source"] !== job.sourceCommit ||
		pod?.metadata?.labels?.["agent-infra.validation-scope"] !== job.scope ||
		pod?.spec?.containers?.length !== ((usesExecutor(job) || job.transport === "paseo-sdk-pod") ? 2 : 1) || pod.spec.containers[0].name !== "runtime" ||
		pod.spec.containers.some((container) => container.image !== podImageReference) || typeof uid !== "string" || !uid)
		throw new Error("STARTUP_RECEIPT_BINDING_INVALID");
	const maximum = job.podReadyTimeoutSeconds + 60;
	const created = timestampMs(pod.metadata.creationTimestamp);
	const runtime = pod.status?.containerStatuses?.find((container) => container.name === "runtime");
	const started = timestampMs(runtime?.state?.running?.startedAt);
	const ready = timestampMs(pod.status?.conditions?.find((condition) => condition.type === "Ready" && condition.status === "True")?.lastTransitionTime);
	const timingsKnown = durationSeconds(created, started, maximum) !== null && durationSeconds(started, ready, maximum) !== null && durationSeconds(created, ready, maximum) !== null;
	const matching = Array.isArray(events) && events.length <= 256 ? events.filter((event) =>
		event?.involvedObject?.uid === uid && event.involvedObject.kind === "Pod" &&
		startupEventReasons.has(event.reason) && ["Normal", "Warning"].includes(event.type)) : [];
	const timedEvents = matching.map((event) => {
		const first = timestampMs(event.firstTimestamp ?? event.eventTime);
		const last = timestampMs(event.lastTimestamp ?? event.series?.lastObservedTime ?? event.eventTime ?? event.firstTimestamp);
		const times = [event.firstTimestamp, event.lastTimestamp, event.eventTime, event.series?.lastObservedTime]
			.filter((value) => value !== undefined && value !== null).map(timestampMs);
		const valid = created !== null && ready !== null && first !== null && last !== null && last >= first &&
			times.every((time) => time !== null && time >= created && time <= ready);
		return { event, valid, first, last };
	});
	const eventRead = !Array.isArray(events) ? "unavailable" : matching.length === 0 || timedEvents.some((event) => !event.valid) ? "unknown" : "observed";
	const projected = timedEvents.filter(({ valid }) => valid).map(({ event, first, last }) =>
		({ reason: event.reason, type: event.type, firstAt: iso(first), lastAt: iso(last) }));
	const hasReason = (reason) => eventRead === "observed" ? projected.some((event) => event.reason === reason) : null;
	const pulling = projected.filter((event) => event.reason === "Pulling");
	const pulled = projected.filter((event) => event.reason === "Pulled");
	const pullStart = pulling.length === 1 ? timestampMs(pulling[0].firstAt) : null;
	const pullEnd = pulled.length === 1 ? timestampMs(pulled[0].lastAt) : null;
	// A cache-hit event can coexist with an image download; only the exact Pulled message proves presence.
	const alreadyPresent = eventRead === "observed" && timedEvents.some(({ event }) => event.reason === "Pulled" && event.message === `Container image "${job.imageReference}" already present on machine`);
	const pullSeconds = eventRead === "observed" ? durationSeconds(pullStart, pullEnd, maximum) : null;
	return {
		schemaVersion: 1, kind: "ack-template-pod-startup", sourceCommit: job.sourceCommit,
		templateId: job.templateId, imageDigest: job.imageDigest,
		podUidSha256: createHash("sha256").update(uid).digest("hex"),
		timingReadback: timingsKnown ? "observed" : "unknown",
		timestamps: { createdAt: iso(created), containerStartedAt: iso(started), readyAt: iso(ready) },
		durationsSeconds: {
			createToContainer: timingsKnown ? durationSeconds(created, started, maximum) : null,
			createToReady: timingsKnown ? durationSeconds(created, ready, maximum) : null,
			containerToReady: timingsKnown ? durationSeconds(started, ready, maximum) : null,
		},
		eventRead, events: projected,
		cache: {
			hit: hasReason("SuccessfulHitImageCache"), partialMatch: hasReason("ImageCacheNotFullMatch"),
			autoCreated: hasReason("ImageCacheAutoCreated"), autoEvicted: hasReason("ImageCacheAutoEliminated"),
			imageAlreadyPresent: alreadyPresent ? true : pullSeconds !== null ? false : null,
		},
		pull: { status: pullSeconds !== null ? "observed" : "unknown", seconds: pullSeconds },
	};
}

async function writePodStartupReceipt(job, expectedPod, pod, qualification) {
	let events;
	if (!qualification) try {
		const value = JSON.parse(run([
			"--kubeconfig", job.kubeconfig, "-n", job.namespace, "get", "events",
			"--field-selector", `involvedObject.uid=${pod.metadata.uid}`, "-o", "json",
		], undefined, 5_000));
		if (Array.isArray(value.items)) events = value.items;
	} catch {}
	await writeFile(join(job.outputDirectory, "pod-startup.receipt.json"), `${JSON.stringify(
		projectPodStartupReceipt({ job, expectedPod, pod, events, qualification }), null, 2,
	)}\n`, { mode: 0o600, flag: "wx" });
}

const privateFile = async (path, label) => {
	if (!isAbsolute(path)) throw new Error(`${label}_PATH_INVALID`);
	const stat = await lstat(path);
	if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
		throw new Error(`${label}_FILE_INVALID`);
	return readFile(path);
};
const run = (args, input, timeout) =>
	execFileSync("kubectl", args, {
		input,
		timeout,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});

export async function readTemplateServiceToken(job) {
	const minimumLength = usesExecutor(job) ? 16 : 1;
	const value = (await privateBytes(job.runtimeServiceTokenFile)).toString("utf8").trim();
	if (value.length < minimumLength || value.length > 8192 || /[^\x21-\x7e]/u.test(value))
		throw new Error("SERVICE_TOKEN_INVALID");
	return value;
}

export function validateTemplatePreflightJob(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JOB_INVALID");
	if (!validCompanionCpuLimit(value.templateId, value.transport, value.companionCpuLimitPercent)) throw new Error("PREFLIGHT_TRANSPORT_INVALID");
	const allowed = new Set([
		"schemaVersion", "scope", "kubeconfig", "namespace", "sourceCommit", "templateId", "driver",
		"protocol", "transport", "companionCpuLimitPercent", "operatorApprovalRef", "worktree", "outputDirectory", "imageReference", "imageDigest",
		"modelId", "modelOptionId", "reasoningLevel", "configurationRevision", "runtimeConfigVersion",
		"approvedRelayOrigin", "grantPrivateKeyFile", "runtimeServiceTokenFile", "relayKeyFile",
		"sessionRuntimePlacement", "expectedResourceLimits", "expectedNodePrefix", "expectedReply", "placement", "imagePullSecret",
		"podReadyTimeoutSeconds", "resourceProfileRef", "resources", "codexSessionExecutor", "workspaceSnapshotEgress", "storageSize", "storageClassName", "modelEgress", "dnsEgress", "allowedPodTopologyLabelValues", "validationContext",
		"imageCacheId", "retainedNativeEci", "paseoStdioCandidate",
	]);
	if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error("JOB_UNBOUNDED");
	if (value.transport !== undefined) {
		const binding = paseoTemplateBinding(value.templateId, value.transport);
		if (value.driver !== binding.driver || value.protocol !== binding.protocol)
			throw new Error("PREFLIGHT_TRANSPORT_INVALID");
	}
	if (value.validationContext !== undefined) {
		const target = templateValidationContextV1Schema.parse(value.validationContext);
		if (target.sourceCommit !== value.sourceCommit || target.namespace !== value.namespace) throw new Error("PREFLIGHT_TARGET_INVALID");
	}
	if (value.paseoStdioCandidate !== undefined) {
		const candidate = PaseoStdioCandidateIdentityV1Schema.parse(value.paseoStdioCandidate);
		assert(value.namespace === "agent-infra-preview-p3" && value.transport === "paseo-sdk-pod" &&
			candidate.provider === value.templateId && candidate.sourceCommit === value.sourceCommit &&
			candidate.validUntil > Date.now() && value.resourceProfileRef && value.validationContext &&
			!value.sessionRuntimePlacement && !value.retainedNativeEci,
			"PREFLIGHT_STDIO_CANDIDATE_INVALID");
	}
	if (value.retainedNativeEci !== undefined) {
		const selector = value.placement?.nodeSelector;
		if (value.retainedNativeEci !== true || value.templateId !== "codex" || value.driver !== "codex" ||
			value.protocol !== "openai-responses-v1" || value.transport !== undefined || value.sessionRuntimePlacement !== undefined ||
			value.codexSessionExecutor !== undefined || !value.resourceProfileRef || !value.validationContext ||
			selector?.type !== "virtual-kubelet" || selector["kubernetes.io/arch"] !== "amd64")
			throw new Error("PREFLIGHT_RETAINED_ECI_JOB_INVALID");
	}
	if (value.imageCacheId !== undefined && (!/^imc-[a-z0-9]+$/u.test(value.imageCacheId) || value.sessionRuntimePlacement || value.placement?.nodeSelector?.type !== "virtual-kubelet"))
		throw new Error("PREFLIGHT_CACHE_INVALID");
	if (
		value.schemaVersion !== 1 || value.scope !== "isolated-template-real-model" ||
		!isAbsolute(value.kubeconfig) || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value.namespace) ||
		!sourcePattern.test(value.sourceCommit) || !templates.has(value.templateId) ||
		!new Set(["codex", "claude", "acp", "pi"]).has(value.driver) ||
		!new Set(["openai-responses-v1", "anthropic-messages-v1"]).has(value.protocol) ||
		!isAbsolute(value.worktree) || !isAbsolute(value.outputDirectory) ||
		!digestPattern.test(value.imageDigest) || !value.imageReference.endsWith(`@${value.imageDigest}`) ||
		typeof value.operatorApprovalRef !== "string" || !value.operatorApprovalRef ||
		typeof value.modelId !== "string" || !value.modelId || typeof value.modelOptionId !== "string" ||
		!value.modelOptionId || typeof value.reasoningLevel !== "string" || !value.reasoningLevel ||
		typeof value.configurationRevision !== "string" || !value.configurationRevision ||
		typeof value.runtimeConfigVersion !== "string" || !value.runtimeConfigVersion ||
		typeof value.approvedRelayOrigin !== "string" || !isAbsolute(value.grantPrivateKeyFile) ||
		!isAbsolute(value.runtimeServiceTokenFile) || !isAbsolute(value.relayKeyFile) ||
		!value.expectedResourceLimits || value.expectedResourceLimits.cpu !== "1" || value.expectedResourceLimits.memory !== "2Gi"
	)
		throw new Error("JOB_INVALID");
	if (value.codexSessionExecutor !== undefined) {
		validateCodexSessionExecutorResourcePolicyV1(value.codexSessionExecutor);
		if (typeof value.resourceProfileRef !== "string" || !value.resourceProfileRef || typeof value.storageSize !== "string" || !value.storageSize ||
			typeof value.storageClassName !== "string" || !/^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/.test(value.storageClassName))
			throw new Error("EXECUTOR_CAPACITY_INPUT_INVALID");
		if (usesExecutor(value) && (value.driver !== "codex" || value.protocol !== "openai-responses-v1" ||
			value.imageReference.split("@")[0] !== "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex"))
			throw new Error("EXECUTOR_CAPACITY_IMAGE_INVALID");
	}
	if (value.driver === "codex" && value.transport === undefined && value.resourceProfileRef === undefined)
		throw new Error("CODEX_NATIVE_RESOURCE_PROFILE_REQUIRED");
	if (value.resourceProfileRef !== undefined) {
		if (typeof value.resourceProfileRef !== "string" || !value.resourceProfileRef || typeof value.storageSize !== "string" || typeof value.storageClassName !== "string" || !/^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/.test(value.storageClassName)) throw new Error("CAPACITY_INPUT_INVALID");
		const resources = controlResources(value);
		validateWorkloadControlResourcesV1(resources);
		assert.deepEqual(resources.limits, value.expectedResourceLimits);
		preflightNetworkEgress(value);
		const topology = value.allowedPodTopologyLabelValues ?? {};
		if (!topology || typeof topology !== "object" || Array.isArray(topology) || Object.entries(topology).some(([key, values]) => !["topology.kubernetes.io/region", "topology.kubernetes.io/zone"].includes(key) || !Array.isArray(values) || !values.length || values.length > 16 || values.some((label) => typeof label !== "string" || !/^[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/.test(label)))) throw new Error("PREFLIGHT_TOPOLOGY_INVALID");
		sessionSandboxResourceCostsV1({ resources, storageSize: value.storageSize, codexSessionExecutor: value.codexSessionExecutor });
	} else if (value.resources !== undefined || value.workspaceSnapshotEgress !== undefined || value.storageSize !== undefined || value.storageClassName !== undefined || value.modelEgress !== undefined || value.dnsEgress !== undefined || value.allowedPodTopologyLabelValues !== undefined) throw new Error("CAPACITY_INPUT_INVALID");
validateSessionRuntimePlacementV1(value.sessionRuntimePlacement);
 if (value.sessionRuntimePlacement && (value.templateId !== "codex" || value.transport !== "paseo-sdk-pod" || value.resourceProfileRef === undefined || inheritsPlacement(value) || value.placement?.nodeSelector?.type !== "virtual-kubelet" || value.placement?.nodeSelector?.["kubernetes.io/arch"] !== "amd64" || value.codexSessionExecutor?.placement?.runtimeClassName)) throw new Error("ACS_PREFLIGHT_UNSUPPORTED");
	const relay = new URL(value.approvedRelayOrigin);
	if (relay.protocol !== "https:" || relay.username || relay.password || relay.search || relay.hash)
		throw new Error("RELAY_ORIGIN_INVALID");
	const nodeSelector = value.placement?.nodeSelector;
	const hostname = nodeSelector?.["kubernetes.io/hostname"];
	const pinnedEcs = nodeSelector?.type === undefined &&
		nodeSelector?.["kubernetes.io/arch"] === "amd64" &&
		nodeSelector?.["kubernetes.io/os"] === "linux" &&
		typeof hostname === "string" && /^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/.test(hostname) &&
		!hostname.startsWith("virtual-kubelet-") && value.expectedNodePrefix === hostname;
	const inherited = inheritsPlacement(value);
	if (inherited && (typeof value.expectedNodePrefix !== "string" || !/^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/.test(value.expectedNodePrefix) || value.expectedNodePrefix.startsWith("virtual-kubelet-")))
		throw new Error("TEMPLATE_PLACEMENT_INVALID");
	if (!inherited && (!nodeSelector || (nodeSelector.type !== "virtual-kubelet" && !pinnedEcs)))
		throw new Error("TEMPLATE_PLACEMENT_INVALID");
	if (usesExecutor(value) && !inherited) {
		const placement = value.codexSessionExecutor.placement;
		if (!placement || placement.architecture !== "amd64" || placement.runtimeClassName || nodeSelector.type !== "virtual-kubelet" ||
			Object.keys(nodeSelector).some((key) => key !== "type" && key !== "kubernetes.io/arch") || nodeSelector["kubernetes.io/arch"] !== "amd64")
			throw new Error("EXECUTOR_CAPACITY_PLACEMENT_INVALID");
		assert.deepEqual(value.placement.tolerations, [{ key: "virtual-kubelet.io/provider", operator: "Equal", value: "alibabacloud", effect: "NoSchedule" }]);
	}
	const podReadyTimeoutSeconds = value.podReadyTimeoutSeconds ?? 900;
	if (!Number.isSafeInteger(podReadyTimeoutSeconds) || podReadyTimeoutSeconds < 60 || podReadyTimeoutSeconds > 2700 || value.podReadyTimeoutSeconds === null)
		throw new Error("POD_READY_TIMEOUT_INVALID");
	return { ...value, podReadyTimeoutSeconds };
}

export function observedTrialEciInstance(pod) {
	const instance = observedComputeInstanceIdV1("eci", pod.metadata?.annotations);
	assert(instance, "PREFLIGHT_COMPUTE_DRIFT");
	return instance;
}

export function observedPreflightComputeInstance(job, pod) {
	if (job.retainedNativeEci === true) return observedTrialEciInstance(pod);
	if (job.transport !== "paseo-sdk-pod" || job.placement?.nodeSelector?.type !== "virtual-kubelet") return undefined;
	const instance = observedComputeInstanceIdV1(job.sessionRuntimePlacement?.compute ?? "eci", pod.metadata?.annotations);
	assert(instance, "PREFLIGHT_COMPUTE_DRIFT");
	return instance;
}

/** Return the Session compute that one measurement can prove for every current writer. */
export function readSingleAgentSessionCompute(kubeconfig, namespace) {
	const { items } = JSON.parse(run(["--kubeconfig", kubeconfig, "-n", namespace, "get",
		"pods,deployments,replicasets", "-l", "app.kubernetes.io/component=platform-worker",
		"--request-timeout=15s", "-o", "json"], undefined, 20_000));
	assert(Array.isArray(items), "WORKER_PLACEMENT_INVALID");
	const deployments = items.filter(item => item.kind === "Deployment");
	const desired = deployments.filter(item => item.spec?.replicas !== 0);
	const targets = desired.length ? desired : deployments;
	assert(targets.length === 1, "WORKER_PLACEMENT_INVALID");
	const [target] = targets;
	const writers = items.filter(item => item === target || item.kind !== "Deployment" ||
		item.spec?.replicas !== 0 || (item.status?.replicas ?? 0) > 0);
	return singleAgentSessionComputeV1(activeWorkerSpecs(writers));
}

export function assertAcsTemplatePreflightJob(job, sessionCompute) {
	assert(job.templateId === "codex" && job.driver === "codex" && job.transport === "paseo-sdk-pod" &&
		job.resourceProfileRef && job.codexSessionExecutor === undefined &&
		job.placement?.nodeSelector?.type === "virtual-kubelet" && job.placement.nodeSelector["kubernetes.io/arch"] === "amd64" &&
		(job.sessionRuntimePlacement?.compute ?? "eci") === sessionCompute, "PREFLIGHT_ACS_JOB_INVALID");
}

/** Select the deployment-owned tuple before checking cached or measured capacity. */
export function selectDeployedTemplatePreflightPolicy({ templateId, imageDigest, compute, releaseBinding, workerBindings, policy }) {
	assert(Array.isArray(workerBindings), "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const bindingFor = (digest) => {
		const matches = workerBindings.filter((binding) =>
			binding.templateId === templateId && binding.imageDigest === digest);
		assert(matches.length === 1 && matchesTemplateDriverProtocol(matches[0]), "PREFLIGHT_TEMPLATE_BINDING_INVALID");
		return matches[0];
	};
	assert(releaseBinding?.templateId === templateId && digestPattern.test(releaseBinding.imageDigest) &&
		matchesTemplateDriverProtocol(releaseBinding),
		"PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const current = bindingFor(releaseBinding.imageDigest);
	assert(current.transport === releaseBinding.transport &&
		current.companionCpuLimitPercent === releaseBinding.companionCpuLimitPercent, "PREFLIGHT_TEMPLATE_TRANSPORT_MISMATCH");
	const binding = bindingFor(imageDigest);
	validateSessionRuntimePlacementV1(policy.sessionRuntimePlacement);
	assert((policy.sessionRuntimePlacement?.compute ?? "eci") === (compute?.session ?? "eci"), "PREFLIGHT_ACS_JOB_INVALID");

	// The release's SDK binding and the Worker catalog jointly identify a distinct retained Native digest.
	const retainedNativeEci = compute !== undefined &&
		isRetainedNativeCodexBinding(binding, current) && policy.codexSessionExecutor === undefined;
	if (compute && !retainedNativeEci)
		assert(templateId === "codex" && binding.transport === "paseo-sdk-pod" &&
			policy.codexSessionExecutor === undefined, "PREFLIGHT_ACS_JOB_INVALID");
	const fields = {
		...(binding.transport === undefined ? {} : { transport: binding.transport }),
		...(binding.companionCpuLimitPercent === undefined ? {} : { companionCpuLimitPercent: binding.companionCpuLimitPercent }),
		...(retainedNativeEci ? { retainedNativeEci: true } :
			policy.sessionRuntimePlacement ? { sessionRuntimePlacement: policy.sessionRuntimePlacement } : {}),
	};
	return {
		fields,
		resourceConfigurationHash: workloadResourceConfigurationHashV1({
			...policy, sessionRuntimePlacement: fields.sessionRuntimePlacement,
		}),
	};
}

const workerPreflightPolicyFields = [
	"resourceProfileRef", "resources", "sessionRuntimePlacement", "codexSessionExecutor",
	"workspaceSnapshotEgress", "storageSize", "storageClassName", "modelEgress", "dnsEgress",
	"allowedPodTopologyLabelValues",
];

/** Project the resource and network fields shared with a protected preflight candidate. */
export function projectTemplatePreflightWorkerPolicy(policy) {
	return Object.fromEntries(workerPreflightPolicyFields.map(key => [key, policy[key]]));
}

/** Normalize legacy Job resource defaults before validating its capacity receipt. */
export function templatePreflightJobCapacityPolicy(job) {
	return projectTemplatePreflightWorkerPolicy({ ...job, resources: controlResources(job) });
}

/** Build and validate the job with exactly the resource tuple used for capacity lookup. */
export function prepareDeployedTemplatePreflightJob({ job, compute, releaseBinding, workerBindings, trustedPolicy }) {
	assert(job.transport === undefined && job.companionCpuLimitPercent === undefined &&
		job.retainedNativeEci === undefined && matchesTemplateDriverProtocol(job), "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const jobPolicy = templatePreflightJobCapacityPolicy(job);
	let policy = jobPolicy;
	if (compute) {
		assert(trustedPolicy, "PREFLIGHT_RESOURCE_POLICY_DRIFT");
		policy = projectTemplatePreflightWorkerPolicy(trustedPolicy);
		assert(workloadControlResourcesEqualV1(jobPolicy.resources, policy.resources) &&
			resourceQuantityEqualsV1(jobPolicy.storageSize, policy.storageSize) &&
			jobPolicy.storageClassName === policy.storageClassName, "PREFLIGHT_RESOURCE_POLICY_DRIFT");
		for (const field of workerPreflightPolicyFields.filter(key =>
			key !== "resources" && key !== "storageSize" && key !== "storageClassName"))
			assert.deepEqual(jobPolicy[field], policy[field], "PREFLIGHT_RESOURCE_POLICY_DRIFT");
		assert.deepEqual(job.placement, eciPlacementFieldsV1("amd64"), "PREFLIGHT_RESOURCE_POLICY_DRIFT");
		assert(job.expectedNodePrefix === undefined || job.expectedNodePrefix === "virtual-kubelet-",
			"PREFLIGHT_RESOURCE_POLICY_DRIFT");
	}
	const { fields, resourceConfigurationHash } = selectDeployedTemplatePreflightPolicy({
		templateId: job.templateId, imageDigest: job.imageDigest, compute, releaseBinding, workerBindings, policy,
	});
	assert.equal(workloadResourceConfigurationHashV1({ ...jobPolicy, sessionRuntimePlacement: fields.sessionRuntimePlacement }),
		resourceConfigurationHash, "PREFLIGHT_RESOURCE_POLICY_DRIFT");
	const { sessionRuntimePlacement: _defaultPlacement, ...base } = job;
	const selected = { ...base, ...fields };
	if (compute && !fields.retainedNativeEci) assertAcsTemplatePreflightJob(selected, compute.session);
	return { job: validateTemplatePreflightJob(selected), resourceConfigurationHash };
}

/**
 * Execute a job from the release operator's protected API/Worker inputs. The
 * standalone CLI obtains its own deployment bindings before entering here.
 */
export async function runDeployedTemplatePreflightJob(input) {
	const { job } = prepareDeployedTemplatePreflightJob(input);
	await runTemplatePreflight(job, false, false, undefined, { agentCompute: input.compute?.agent });
	return templatePreflightPassed(job);
}

export function preparePilotTemplatePreflightJob(input) {
	const { job, releaseBinding, workerBindings } = input;
	assert(job.namespace === "agent-infra" && job.templateId === "codex" && !job.paseoStdioCandidate,
		"PILOT_CODEX_BINDING_INVALID");
	const bindings = assertPilotCodexBinding(releaseBinding, workerBindings, job.imageDigest, job.imageReference);
	return { ...prepareDeployedTemplatePreflightJob(input), bindings };
}

// Only this entry can select the pilot path. Never take an authorization flag
// from a Job, or let an ordinary deployed/preview caller opt out of reservation.
export async function runPilotTemplatePreflightJob(file) {
	const { readPilotCandidate } = await import("./pilot-dispatch.ts");
	const input = await readPilotCandidate(file);
	const { job } = preparePilotTemplatePreflightJob(input);
	const [preflight, validation] = await Promise.all([
		loadAppSourceModule(job.worktree, "deploy/ack/template-model-preflight.mjs",
			["renderTemplatePreflightPod"], "PREFLIGHT_APP_SOURCE_UNSUPPORTED"),
		loadAppSourceModule(job.worktree, "deploy/ack/template-validation.mjs",
			["templatePreflightValidationReceipt"], "PREFLIGHT_APP_SOURCE_UNSUPPORTED"),
	]);
	const app = { render: preflight.renderTemplatePreflightPod, validationReceipt: validation.templatePreflightValidationReceipt };
	await runTemplatePreflight(job, false, false, undefined, { app, pilot: true });
	return templatePreflightPassed(job);
}

function templatePreflightPassed(job) {
	return { schemaVersion: 1, kind: "ack-template-preflight", templateId: job.templateId, status: "passed" };
}

function readMountedPreflightInput(job, component, project) {
	const name = `platform-${component}`;
	const kubectl = (...args) => JSON.parse(run([
		"--kubeconfig", job.kubeconfig, "-n", job.namespace, "--request-timeout=15s", ...args,
	], undefined, 20_000));
	const deployment = kubectl("get", "deployment", `agent-infra-${component}`, "-o", "json");
	const count = deployment.spec?.replicas ?? 1;
	const ready = deployment.status;
	assert(deployment.metadata?.uid && !deployment.metadata.deletionTimestamp &&
		Number.isSafeInteger(count) && count > 0 && count <= 10 &&
		ready?.observedGeneration === deployment.metadata.generation &&
		ready.replicas === count && ready.updatedReplicas === count && ready.readyReplicas === count,
		"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
	const { items } = kubectl("get", "pods", "-l",
		`app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=${name}`, "-o", "json");
	const pods = items.filter(pod => !pod.metadata.deletionTimestamp);
	assert(pods.length === count, "PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");

	const inputs = pods.map(pod => {
		const owner = pod.metadata.ownerReferences?.find(ref => ref.kind === "ReplicaSet" && ref.controller);
		const container = pod.spec?.containers?.find(candidate => candidate.name === name);
		const ready = pod.status?.containerStatuses?.find(candidate => candidate.name === name);
		assert(pod.metadata.uid && pod.metadata.namespace === job.namespace && owner?.uid && ready?.ready === true &&
			!container?.envFrom?.length, "PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
		const replica = kubectl("get", "replicaset", owner.name, "-o", "json");
		assert(replica.metadata?.uid === owner.uid && replica.metadata.ownerReferences?.some(ref =>
			ref.kind === "Deployment" && ref.controller && ref.uid === deployment.metadata.uid),
			"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
		const variable = component === "api" ? "PLATFORM_API_CONFIGURATION_MODULE" : "PLATFORM_WORKER_DEPLOYMENT_MODULE";
		const env = container?.env?.filter(entry => entry.name === variable);
		assert(env?.length === 1 && typeof env[0].value === "string" && env[0].value.startsWith("file:///") &&
			!env[0].valueFrom, "PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
		const url = component === "api" ? env[0].value : new URL("./configuration.mjs", env[0].value).href;
		const path = fileURLToPath(url);
		const mounts = container.volumeMounts?.filter(mount => mount.readOnly &&
			((mount.mountPath === path && mount.subPath === "configuration.mjs") ||
				(!mount.subPath && path === `${mount.mountPath}/configuration.mjs`))) ?? [];
		const volume = pod.spec.volumes?.find(entry => entry.name === mounts[0]?.name);
		const secretName = volume?.secret?.secretName;
		assert(mounts.length === 1 && secretName && !volume.secret.items, "PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
		const secret = kubectl("get", "secret", secretName, "--show-managed-fields=true", "-o", "json");
		assertMountedPreflightRevision(job, deployment, replica, pod, secret, secretName, mounts[0].subPath);
		const mountedKeys = mounts[0].subPath ? ["configuration.mjs"] : Object.keys(secret.data);
		assert(mountedKeys.every(key => /^[-._a-zA-Z0-9]+$/.test(key) && ![".", ".."].includes(key)),
			"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
		const mountedHashes = Object.fromEntries(mountedKeys.map(key => [
			key, createHash("sha256").update(Buffer.from(secret.data[key], "base64")).digest("hex"),
		]));
		const expectedHash = mountedHashes["configuration.mjs"];
		const proof = kubectl("exec", pod.metadata.name, "-c", name, "--",
			"node", "--input-type=module", "-e", `import { readFileSync } from "node:fs";
			import { createHash } from "node:crypto";
			const url = new URL(${JSON.stringify(url)});
			const fileHash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
			const matches = () => Object.entries(${JSON.stringify(mountedHashes)}).every(([key, hash]) =>
				fileHash(new URL(key, url)) === hash);
			if (!matches()) process.exit(1);
			const { ${project.exportName}: input } = await import(url.href);
			const result = ${project.expression};
			const configurationHash = fileHash(url);
			if (!matches()) process.exit(1);
			console.log(JSON.stringify({ configurationHash, input: result })); process.exit(0);`);
		const current = kubectl("get", "pod", pod.metadata.name, "-o", "json");
		const currentSecret = kubectl("get", "secret", secretName, "-o", "json");
		assert(proof.configurationHash === expectedHash && current.metadata.uid === pod.metadata.uid &&
			!current.metadata.deletionTimestamp && current.metadata.resourceVersion === pod.metadata.resourceVersion &&
			currentSecret.metadata.uid === secret.metadata.uid && !currentSecret.metadata.deletionTimestamp &&
			currentSecret.metadata.resourceVersion === secret.metadata.resourceVersion, "PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
		const result = proof.input;
		return component === "api" ? result : {
			...result, compute: codexAcsPlacementV1({ metadata: pod.metadata, spec: { template: { spec: pod.spec } } }, job.namespace),
		};
	});
	const currentDeployment = kubectl("get", "deployment", `agent-infra-${component}`, "-o", "json");
	assert(currentDeployment.metadata.uid === deployment.metadata.uid && !currentDeployment.metadata.deletionTimestamp &&
		currentDeployment.metadata.resourceVersion === deployment.metadata.resourceVersion, "PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
	if (component === "worker")
		assert.deepEqual(inputs[0].compute, codexAcsPlacementV1(deployment, job.namespace), "PREFLIGHT_ACS_JOB_INVALID");
	for (const input of inputs) assert.deepEqual(input, inputs[0], "PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
	return inputs[0];
}

function assertMountedPreflightRevision(job, deployment, replica, pod, secret, secretName, subPath) {
	const start = Date.parse(pod.status?.startTime);
	const creation = Date.parse(secret.metadata?.creationTimestamp);
	assert(secret.metadata?.name === secretName && secret.metadata.namespace === job.namespace &&
		secret.metadata.uid && secret.metadata.resourceVersion && !secret.metadata.deletionTimestamp &&
		secret.type === "Opaque" && typeof secret.data?.["configuration.mjs"] === "string" &&
		Number.isFinite(start) && Number.isFinite(creation) && start >= creation,
		"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");

	if (secret.immutable === true) {
		// Helm's immutable configuration Secret name is derived from the file map.
		const files = Object.keys(secret.data).sort().map(key => [key, secret.data[key]]);
		const suffix = createHash("sha256").update(JSON.stringify(Object.fromEntries(files))).digest("hex").slice(0, 10);
		if (secretName.endsWith(`-${suffix}`)) return;
	}
	const revision = hashRuntimeInputsSecret(secret.data);
	const updates = secret.metadata.managedFields?.map(field => Date.parse(field.time)) ?? [];
	// A mutable directory mount can change after the application imports its startup module.
	assert(subPath === "configuration.mjs" && Object.keys(secret.data).length === 1 &&
		secret.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === job.validationContext.installationId &&
		updates.length > 0 && start > Math.max(creation, ...updates) &&
		[deployment.spec.template.metadata, replica.spec?.template?.metadata, pod.metadata]
			.every(metadata => metadata?.annotations?.[runtimeInputsHashAnnotation] === revision),
		"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE");
}

async function runRetainedNativePreflight(job) {
	assert(job.templateId === "codex" && job.transport === undefined && job.sessionRuntimePlacement === undefined &&
		job.validationContext, "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const args = ["--kubeconfig", job.kubeconfig, "-n", job.namespace];
	assertTemplatePreflightTarget(job,
		JSON.parse(run([...args, "get", "namespace", "kube-system", "-o", "json"], undefined, 20_000)),
		JSON.parse(run([...args, "get", "namespace", job.namespace, "-o", "json"], undefined, 20_000)));
	const api = readMountedPreflightInput(job, "api", {
		exportName: "apiInput",
		expression: 'input.templates.filter(entry => entry.templateId === "codex").map(({ imageDigest, modelBinding, validationContext }) => ({ imageDigest, modelBinding, validationContext }))',
	});
	assert(api.length === 1 && api[0].imageDigest === api[0].modelBinding?.imageDigest &&
		api[0].validationContext, "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	assert.deepEqual(api[0].validationContext, job.validationContext, "PREFLIGHT_TARGET_INVALID");
	const { compute, workerBindings, policy } = readMountedPreflightInput(job, "worker", {
		exportName: "workloadInput",
		expression: `{
			workerBindings: input.templateModelBindings.filter(binding => binding.templateId === "codex"),
			policy: { ...Object.fromEntries(${JSON.stringify(workerPreflightPolicyFields)}.map(key => [key, input.policy[key]])),
				sessionRuntimePlacement: JSON.parse(process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT ?? "null") ?? undefined }
		}`,
	});
	const prepared = prepareDeployedTemplatePreflightJob({
		compute, releaseBinding: api[0].modelBinding, workerBindings,
		job: { ...job, sessionRuntimePlacement: policy.sessionRuntimePlacement }, trustedPolicy: policy,
	});
	assert(prepared.job.retainedNativeEci === true, "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	await runTemplatePreflight(prepared.job, false, false, undefined, { agentCompute: compute?.agent });
	return templatePreflightPassed(prepared.job);
}

/** An inherited job observes an approved ordinary node without pinning the Pod to it. */
export function assertTemplatePreflightPlacement(job, pod, node) {
	if (job.sessionRuntimePlacement) {
  const metadata = acsPodMetadataV1("acs");
  assert(Object.entries(metadata.labels).every(([key,value]) => pod.metadata?.labels?.[key] === value) && Object.entries(metadata.annotations).every(([key,value]) => pod.metadata?.annotations?.[key] === value) && observedComputeInstanceIdV1("acs", pod.metadata?.annotations), "PREFLIGHT_COMPUTE_DRIFT");
 }
	if (!inheritsPlacement(job)) {
		// A pinned ECS job names one node by hostname; an ECI job names the virtual-kubelet prefix (#5507).
		const nodeSelector = job.placement?.nodeSelector;
		const pinnedNode = nodeSelector?.type === "virtual-kubelet" ? undefined : nodeSelector?.["kubernetes.io/hostname"];
		assert(pinnedNode === undefined ? pod.spec.nodeName?.startsWith(job.expectedNodePrefix ?? "virtual-kubelet-") : pod.spec.nodeName === pinnedNode, "EXECUTOR_LAYOUT_NODE_DRIFT");
		return {};
	}
	sameLayout(pod.spec.nodeSelector ?? {}, {}, layoutDrift("NODE_SELECTOR"));
	sameLayout(pod.spec.runtimeClassName, undefined, layoutDrift("RUNTIME_CLASS"));
	sameLayout((pod.spec.tolerations ?? []).filter((entry) => !isDefaultNodeToleration(entry)), [], layoutDrift("TOLERATIONS"));
	assert.equal(pod.spec.nodeName, job.expectedNodePrefix, "EXECUTOR_LAYOUT_NODE_DRIFT");
	assert.equal(node?.metadata?.name, pod.spec.nodeName, "EXECUTOR_LAYOUT_NODE_DRIFT");
	assert(typeof node?.metadata?.uid === "string" && node.metadata.uid && !node.metadata.deletionTimestamp, "EXECUTOR_LAYOUT_NODE_DRIFT");
	assert(node.metadata.labels?.["kubernetes.io/arch"] === "amd64" && node.metadata.labels?.["kubernetes.io/os"] === "linux" && node.metadata.labels?.type !== "virtual-kubelet", "EXECUTOR_LAYOUT_NODE_DRIFT");
	return { nodeUidSha256: createHash("sha256").update(node.metadata.uid).digest("hex"), nodeArchitecture: "amd64" };
}

/** Preserve the actual preflight target; adoption cannot attach a new target to old evidence. */
export function assertTemplatePreflightTarget(job, clusterNamespace, namespace) {
	const target = templateValidationContextV1Schema.parse(job.validationContext);
	assert.equal(target.sourceCommit, job.sourceCommit, "PREFLIGHT_TARGET_INVALID");
	assert.equal(target.namespace, job.namespace, "PREFLIGHT_TARGET_INVALID");
	assert.equal(clusterNamespace?.metadata?.uid, target.clusterUid, "PREFLIGHT_TARGET_INVALID");
	assert(!clusterNamespace.metadata.deletionTimestamp, "PREFLIGHT_TARGET_INVALID");
	assert.equal(namespace?.metadata?.name, target.namespace, "PREFLIGHT_TARGET_INVALID");
	assert.equal(namespace?.metadata?.uid, target.namespaceUid, "PREFLIGHT_TARGET_INVALID");
	assert.equal(namespace?.metadata?.labels?.["agent-infra.agora.io/bootstrap-id"], target.installationId, "PREFLIGHT_TARGET_INVALID");
	assert(!namespace.metadata.deletionTimestamp, "PREFLIGHT_TARGET_INVALID");
	return target;
}

/** Bounded subset of the reviewed Worker model/DNS destinations; no CIDR or resolver fallback. */
export function preflightNetworkEgress(job) {
	const relay = new URL(job.approvedRelayOrigin);
	const relayPort = Number(relay.port || 443);
	if (!Array.isArray(job.modelEgress) || !job.modelEgress.length || job.modelEgress.length > 16 || !Array.isArray(job.dnsEgress) || !job.dnsEgress.length || job.dnsEgress.length > 8) throw new Error("PREFLIGHT_EGRESS_INVALID");
	const ipPeer = (value) => {
		if (!value || Object.keys(value).join(",") !== "ip" || typeof value.ip !== "string" || !isIP(value.ip)) throw new Error("PREFLIGHT_EGRESS_INVALID");
		return { ipBlock: { cidr: `${value.ip}/${isIP(value.ip) === 4 ? 32 : 128}` } };
	};
	const dnsPeer = (value) => {
		if (value && Object.hasOwn(value, "ip")) return ipPeer(value);
		if (!value || Object.keys(value).sort().join(",") !== "namespace,podLabels" || !/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(value.namespace) || !value.podLabels || Array.isArray(value.podLabels) || !Object.keys(value.podLabels).length || Object.keys(value.podLabels).length > 16) throw new Error("PREFLIGHT_EGRESS_INVALID");
		for (const [key, label] of Object.entries(value.podLabels)) {
			const parts = key.split("/"), name = parts.at(-1);
			if (parts.length > 2 || !/^[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/.test(name) || (parts.length === 2 && (parts[0].length > 253 || !parts[0].split(".").every((part) => /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(part)))) || typeof label !== "string" || (label !== "" && !/^[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/.test(label))) throw new Error("PREFLIGHT_EGRESS_INVALID");
		}
		return { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": value.namespace } }, podSelector: { matchLabels: value.podLabels } };
	};
	return [...job.modelEgress.map((entry) => {
		if (!entry || Object.keys(entry).sort().join(",") !== "destination,port" || entry.port !== relayPort) throw new Error("PREFLIGHT_EGRESS_INVALID");
		return { to: [ipPeer(entry.destination)], ports: [{ protocol: "TCP", port: relayPort }] };
	}), ...job.dnsEgress.map((destination) => ({ to: [dnsPeer(destination)], ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] }))];
}

async function waitForPort(port, state) {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (state.failed) throw new Error("PORT_FORWARD_FAILED");
		if (state.bound) {
			try {
				const response = await fetch(`http://${preflightLoopback}:${port}/healthz`, { signal: AbortSignal.timeout(1_000) });
				if (response.status === 200 && !state.failed) return;
			} catch {}
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error("PORT_FORWARD_TIMEOUT");
}

export async function runTemplateRunnerWithPortForwardRecovery({
	run,
	canRetry,
	hasSubmitted,
}) {
	const firstCode = await run();
	if (firstCode === 0) return;
	if (!canRetry() || await hasSubmitted()) throw new Error("TEMPLATE_PREFLIGHT_FAILED");
	if (await run() !== 0) throw new Error("TEMPLATE_PREFLIGHT_FAILED");
}


/** The independent capacity probe shares the production binding and fixed image entrypoint. */
export function renderTemplatePreflightPod({ job: input, owner, publicKey, modelConfig, serviceToken, textOnly = false, qualificationScope }) {
	const job = validateTemplatePreflightJob(input);
	if (!/^[a-z0-9-]{1,64}$/.test(owner)) throw new Error("PREFLIGHT_OWNER_INVALID");
	if (qualificationScope) {
		assertQualificationJob(qualificationScope, job);
		assert.equal(owner, qualificationScope.approved.owner, "PREFLIGHT_OWNER_INVALID");
	}
	const pullSecret = qualificationScope?.approved.imageTransport?.pullSecretName ?? job.imagePullSecret;
	const name = qualificationScope?.name ?? (usesExecutor(job) ? `sandbox-preflight-${owner}` : `ack-preflight-${job.templateId}-${owner.slice(0, 8)}`);
	const validationAgentId = `template-validation-agent-${job.templateId}-${owner.slice(0, 8)}`;
	const validationScope = `${validationAgentId}:${name}`;
	const secretName = name;
	const pod = {
		apiVersion: "v1",
		kind: "Pod",
		metadata: { name, namespace: job.namespace, labels: {
			...acsPodMetadataV1(job.sessionRuntimePlacement?.compute).labels,
   "agent-infra.validation-owner": owner,
			"agent-infra.validation-scope": job.scope,
			"agent-infra.validation-source": job.sourceCommit,
		}, ...(job.sessionRuntimePlacement ? { annotations: acsPodMetadataV1("acs").annotations } : {}) },
		spec: {
			automountServiceAccountToken: false,
			restartPolicy: "Never",
			imagePullSecrets: pullSecret ? [{ name: pullSecret }] : [],
			...templatePreflightPlacementFields(job),
			securityContext: { fsGroup: 1000, runAsGroup: 1000, runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
			containers: [{
				name: "runtime",
				image: qualificationScope?.podImageReference ?? job.imageReference,
				ports: [{ containerPort: 3003, protocol: "TCP" }],
				resources: structuredClone(controlResources(job)),
				securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, readOnlyRootFilesystem: true },
				startupProbe: { httpGet: { path: "/healthz", port: 3003 }, failureThreshold: Math.ceil(job.podReadyTimeoutSeconds / 5) + 1, periodSeconds: 5 },
				readinessProbe: { httpGet: { path: "/healthz", port: 3003 }, initialDelaySeconds: 2, periodSeconds: 3 },
				env: [
					{ name: "PORT", value: "3003" },
					{ name: "AGENT_INFRA_RUNTIME_DATA_DIR", value: "/var/lib/agent-runtime" },
					{ name: "AGENT_INFRA_RUNTIME_DRIVER", value: job.driver },
					...(job.transport ? [{ name: "AGENT_INFRA_RUNTIME_TRANSPORT", value: job.transport }] : []),
					{ name: "AGENT_INFRA_RUNTIME_AGENT_ID", value: validationAgentId },
					{ name: "AGENT_INFRA_RUNTIME_WORKER_ID", value: "ack-template-validator" },
					{ name: "AGENT_INFRA_RUNTIME_GRANT_ISSUER", value: "ack-template-validation" },
					{ name: "AGENT_INFRA_RUNTIME_GRANT_KEY_ID", value: "ack-validation-v1" },
					{ name: "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY", value: publicKey },
					{ name: "AGENT_INFRA_RUNTIME_MODEL_CONFIG", value: modelConfig },
					{ name: "AGENT_INFRA_RUNTIME_ISOLATION_MODE", value: "container-boundary" },
					{ name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ENABLED", value: "worker-v1" },
					{ name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE", value: validationScope },
					{ name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN", valueFrom: { secretKeyRef: { name: secretName, key: "service-token" } } },
					{ name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION", valueFrom: { secretKeyRef: { name: secretName, key: "attestation" } } },
				],
				volumeMounts: [{ name: "data", mountPath: "/var/lib/agent-runtime" }, { name: "tmp", mountPath: "/tmp" }],
			}],
			volumes: [{ name: "data", emptyDir: {} }, {
				name: "tmp",
				emptyDir: job.driver === "codex" && job.transport === undefined
					? { medium: "Memory", sizeLimit: "128Mi" }
					: {},
			}],
		},
	};

	let attestation;
	let binding;
	let pvc;
	let serviceAccount;
	let networkPolicy;
	if (job.resourceProfileRef !== undefined) {
		pod.spec.enableServiceLinks = false;
		pod.spec.serviceAccountName = name;
		serviceAccount = { apiVersion: "v1", kind: "ServiceAccount", metadata: structuredClone(pod.metadata), automountServiceAccountToken: false };
		networkPolicy = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: structuredClone(pod.metadata), spec: {
			podSelector: { matchLabels: structuredClone(pod.metadata.labels) }, policyTypes: ["Ingress", "Egress"], ingress: [], egress: preflightNetworkEgress(job),
		} };
		pod.spec.shareProcessNamespace = false;
		pod.spec.hostPID = false;
		pod.spec.hostIPC = false;
		pod.spec.hostNetwork = false;
		pod.spec.securityContext.fsGroupChangePolicy = "OnRootMismatch";
		Object.assign(pod.spec.containers[0].securityContext, { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" }, procMount: "Default" });
	}
	if (usesExecutor(job)) {
		binding = createCodexSessionExecutorBindingV1({ namespace: job.namespace, podName: name,
			agentId: `template-validation-agent-codex-${owner.slice(0, 8)}`, conversationId: `validation-conversation-${owner}`,
			sessionGeneration: 1, sandboxId: `preflight-${owner}`, resourceFence: 1, imageDigest: job.imageReference });
		const control = pod.spec.containers[0];
		control.env = control.env.filter((entry) => !entry.name.startsWith("AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_") && entry.name !== "AGENT_INFRA_RUNTIME_ISOLATION_MODE" && entry.name !== "AGENT_INFRA_RUNTIME_DATA_DIR");
		control.env.push({ name: "AGENT_INFRA_RUNTIME_DATA_DIR", value: "/workspace/runtime" },
			{ name: "AGENT_INFRA_RUNTIME_ISOLATION_MODE", value: "session-executor" },
			{ name: CODEX_SESSION_EXECUTOR_BINDING_ENV, value: JSON.stringify(binding) },
			{ name: CODEX_SESSION_EXECUTOR_ATTESTATION_ENV, valueFrom: { secretKeyRef: { name: secretName, key: "attestation" } } },
			...[["AGENT_INFRA_RUNTIME_POD_UID", "metadata.uid"], ["AGENT_INFRA_RUNTIME_POD_NAME", "metadata.name"], ["AGENT_INFRA_RUNTIME_NAMESPACE", "metadata.namespace"]].map(([name, fieldPath]) => ({ name, valueFrom: { fieldRef: { apiVersion: "v1", fieldPath } } })));
		control.volumeMounts = [{ name: "workspace", mountPath: "/workspace" }, { name: "tmp", mountPath: "/tmp" }];
		const base = { image: job.imageReference, imagePullPolicy: "IfNotPresent", resources: structuredClone(job.codexSessionExecutor.resources), securityContext: structuredClone(control.securityContext), command: ["/bin/sh", "/app/start-runtime-host.sh"] };
		pod.spec.shareProcessNamespace = false;
		pod.spec.initContainers = [{ ...base, name: "codex-session-workspace-init", args: ["--session-executor", "init"], env: [{ name: CODEX_SESSION_EXECUTOR_BINDING_ENV, value: JSON.stringify(binding) }], volumeMounts: [{ name: "workspace", mountPath: "/workspace" }] }];
		pod.spec.containers.push({ ...structuredClone(base), name: "codex-session-executor", args: ["--session-executor", "run"], env: [
			{ name: CODEX_SESSION_EXECUTOR_BINDING_ENV, value: JSON.stringify(binding) },
			{ name: "AGENT_INFRA_RUNTIME_POD_UID", valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.uid" } } }],
			volumeMounts: [{ name: "workspace", mountPath: binding.workspaceRoot, subPath: binding.workspaceSubPath }, { name: "executor-tmp", mountPath: "/tmp" }] });
		pod.spec.volumes = [{ name: "workspace", persistentVolumeClaim: { claimName: name } },
			{ name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "128Mi" } },
			{ name: "executor-tmp", emptyDir: { medium: "Memory", sizeLimit: job.codexSessionExecutor.tmpSizeLimit ?? "128Mi" } }];
		pvc = { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: structuredClone(pod.metadata),
			spec: { accessModes: ["ReadWriteOnce"], storageClassName: job.storageClassName, resources: { requests: { storage: job.storageSize } } } };
		attestation = codexSessionExecutorAttestationV1(binding, serviceToken);
	}
	if (!pvc && job.resourceProfileRef !== undefined) {
		pod.spec.volumes[0] = { name: "data", persistentVolumeClaim: { claimName: name } };
		pvc = { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: structuredClone(pod.metadata),
			spec: { accessModes: ["ReadWriteOnce"], storageClassName: job.storageClassName, resources: { requests: { storage: job.storageSize } } } };
	}
	if(job.transport === "paseo-sdk-pod") {
		if (!job.resourceProfileRef) throw new Error("PI_POD_RESOURCE_PROFILE_REQUIRED");
		const control = pod.spec.containers[0];
		control.env = control.env.filter(entry => entry.name !== "AGENT_INFRA_RUNTIME_ISOLATION_MODE" &&
			!entry.name.startsWith("AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_"));
		if (textOnly && job.templateId === "codex" && job.namespace === "ack-community-m1-4405") {
			assert(!job.sessionRuntimePlacement, "PREFLIGHT_TRIAL_JOB_INVALID");
			control.env.push(
				{ name: "AGENT_INFRA_RUNTIME_TEMPLATE_VALIDATION_POD", valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.name" } } },
				{ name: "AGENT_INFRA_RUNTIME_TEXT_ONLY", value: "true" },
				{ name: "AGENT_INFRA_RUNTIME_NAMESPACE", valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" } } },
			);
		} else {
			const agentId = control.env.find(entry => entry.name === "AGENT_INFRA_RUNTIME_AGENT_ID").value;
			const scope = `${agentId}:${name}`;
			attestation = sessionScopeAttestationV1(serviceToken, scope);
			control.env.push(
				{ name: "AGENT_INFRA_RUNTIME_SESSION_SCOPE", value: scope },
				{ name: "AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION", valueFrom: { secretKeyRef: { name: secretName, key: "attestation" } } },
			);
		}
		const companion = addPiCompanion(pod.spec,"data",controlResources(job),job.templateId,job.companionCpuLimitPercent);
		if (job.paseoStdioCandidate) {
			assert(!textOnly && !qualificationScope, "PREFLIGHT_STDIO_CANDIDATE_INVALID");
			const mount = { name: "paseo-stdio", mountPath: "/run/paseo-stdio" };
			pod.spec.volumes.push({ name: mount.name, emptyDir: { medium: "Memory", sizeLimit: "1Mi" } });
			companion.volumeMounts.push({ ...mount, subPath: "session" });
			pod.spec.initContainers = [{
				name: "paseo-stdio-init", image: job.imageReference, imagePullPolicy: "IfNotPresent",
				command: ["/usr/local/bin/node", "--disable-sigusr1", "-e"],
				args: ['const fs=require("node:fs"), path="/run/paseo-stdio/session"; fs.mkdirSync(path,{mode:0o700,recursive:true}); const s=fs.lstatSync(path); if(!s.isDirectory()||s.uid!==1000||(s.mode&0o777)!==0o700) process.exit(1);'],
				resources: structuredClone(controlResources(job)), securityContext: structuredClone(control.securityContext),
				volumeMounts: [mount],
			}];
		}
	} else if (!binding) {
		attestation = containerBoundaryAttestationV1(serviceToken, validationScope);
	}
	if (job.transport && job.placement?.nodeSelector?.type === "virtual-kubelet" && !job.sessionRuntimePlacement) {
		const imageCacheAnnotations = job.imageCacheId === undefined ? {} : {
			"k8s.aliyun.com/eci-imc-id": job.imageCacheId,
			"k8s.aliyun.com/imc-perfect-match": "true",
		};
		if (job.imageCacheId !== undefined)
			for (const container of [...pod.spec.initContainers ?? [], ...pod.spec.containers]) container.imagePullPolicy = "Never";
		pod.metadata.annotations = { ...pod.metadata.annotations, "k8s.aliyun.com/eci-auto-imc": "false", ...imageCacheAnnotations };
	}
	return { pod, binding, pvc, serviceAccount, networkPolicy, attestation };
}

export function templatePreflightPlacementFields(job) {
	return job.placement === undefined ? {} : {
		nodeSelector: job.placement.nodeSelector,
		tolerations: job.placement.tolerations ?? [],
	};
}

export function qualificationDryRunObjects(job, scope) {
	const { pod, pvc, serviceAccount, networkPolicy } = renderTemplatePreflightPod({
		job, owner: scope.approved.owner, qualificationScope: scope, textOnly: true,
		publicKey: "dry-run", modelConfig: "{}", serviceToken: "dry-run",
	});
	// The API looks up a Pod's ServiceAccount during admission, even on server dry-run.
	pod.spec.serviceAccountName = "default";
	const secret = { apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: structuredClone(pod.metadata) };
	return [pod, secret, pvc, serviceAccount, networkPolicy];
}

// Fixed layout categories (#5475): a code names the compared field class, never a compared value.
const layoutDrift = (category) => `EXECUTOR_LAYOUT_DRIFT_${category}`;
// assert.equal/deepEqual append both compared values to a string message on Node 24; a layout check throws the bare code.
const sameLayout = (actual, expected, code) => assert(isDeepStrictEqual(actual, expected), code);
// Capacity is CPU and memory (engineering Spec 「预检 Pod 布局回读」); a provider may write other resource keys (#5476).
const sameCpuMemory = (actual, expected) => ["requests", "limits"].every((level) =>
	["cpu", "memory"].every((key) => resourceQuantityEqualsV1(actual?.[level]?.[key], expected?.[level]?.[key])));
// Container securityContext fields the render may omit and the API may fill in; any other added field is drift.
const containerSecurityDefaults = { privileged: false, procMount: "Default", runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } };

function assertProjection(actual, expected, code) {
	for (const [key, value] of Object.entries(expected)) {
		if (Array.isArray(value)) {
			assert(Array.isArray(actual?.[key]) && actual[key].length === value.length, code);
			for (let index = 0; index < value.length; index++) {
				if (value[index] && typeof value[index] === "object") assertProjection(actual[key][index], value[index], code);
				else sameLayout(actual[key][index], value[index], code);
			}
		} else if (value && typeof value === "object") assertProjection(actual?.[key], value, code);
		else sameLayout(actual?.[key], value, code);
	}
}

/**
 * Only live readback of the declared executor layout can produce new-mode capacity evidence. The readback is compared
 * with the render on the whitelist of engineering Spec 「预检 Pod 布局回读」 only; every other field, including the defaults
 * a provider or the API writes (#4093 tolerations, #4454 empty imagePullSecrets, #5476 ACS ephemeral-storage), is not read.
 */
export function normalizeTemplatePreflightNetworkSpec(spec) {
	return { ...spec, ingress: spec?.ingress ?? [] };
}

export function observeTemplatePreflightLayout(job, expected, observed, pvc, serviceAccount, networkPolicy, node) {
	if (job.resourceProfileRef === undefined) return {};
	sameLayout(observed.metadata?.name, expected.pod.metadata.name, layoutDrift("POD_IDENTITY"));
	sameLayout(observed.metadata?.namespace, job.namespace, layoutDrift("POD_IDENTITY"));
	assert(!observed.metadata?.deletionTimestamp, layoutDrift("POD_IDENTITY"));
	assertProjection(observed.metadata?.labels, expected.pod.metadata.labels, layoutDrift("POD_LABELS"));
	for (const [key, value] of Object.entries(observed.metadata.labels)) {
		if (Object.hasOwn(expected.pod.metadata.labels, key)) continue;
		assert(job.allowedPodTopologyLabelValues?.[key]?.includes(value), "PREFLIGHT_TOPOLOGY_DRIFT");
	}
	if (expected.pod.metadata.uid) sameLayout(observed.metadata?.uid, expected.pod.metadata.uid, layoutDrift("POD_UID"));
	const spec = observed.spec;
	const renderedSpec = expected.pod.spec;
	for (const key of ["serviceAccountName", "automountServiceAccountToken", "enableServiceLinks"])
		sameLayout(spec[key], renderedSpec[key], layoutDrift("POD_SPEC"));
	sameLayout(spec.securityContext, renderedSpec.securityContext, layoutDrift("POD_SECURITY_CONTEXT"));
	assert(!spec.hostNetwork && !spec.hostPID && !spec.hostIPC && !spec.shareProcessNamespace && !spec.ephemeralContainers?.length, layoutDrift("POD_ISOLATION"));
	// No preflight render sets a RuntimeClass; one in the readback or in a selected App's render is drift.
	assert(spec.runtimeClassName === undefined && renderedSpec.runtimeClassName === undefined, layoutDrift("RUNTIME_CLASS"));
	// The same volumes in the same order and source kind, so no Secret, projected or hostPath volume can be added. Every source but
	// emptyDir keeps the fields the render declares (PVC claimName, Secret secretName and items, each projected source), so no volume
	// switches to another claim or Secret; fields only the API writes, such as defaultMode, are not read.
	assert(Array.isArray(spec.volumes) && spec.volumes.length === renderedSpec.volumes.length, layoutDrift("VOLUMES"));
	for (const [index, volume] of spec.volumes.entries()) {
		const declared = renderedSpec.volumes[index];
		sameLayout(Object.keys(volume ?? {}).sort(), Object.keys(declared).sort(), layoutDrift("VOLUMES"));
		sameLayout(volume.name, declared.name, layoutDrift("VOLUMES"));
		for (const [kind, source] of Object.entries(declared))
			if (kind !== "name" && (kind !== "emptyDir" || declared.name === "paseo-stdio"))
				assertProjection(volume[kind], source, layoutDrift("VOLUMES"));
	}
	for (const key of ["containers", "initContainers"]) {
		const declared = renderedSpec[key];
		if (declared === undefined) {
			assert(spec[key] === undefined, layoutDrift("CONTAINERS"));
			continue;
		}
		assert(Array.isArray(spec[key]) && spec[key].length === declared.length &&
			spec[key].every((container, index) => container?.name === declared[index].name), layoutDrift("CONTAINERS"));
		for (const [index, container] of spec[key].entries()) {
			const wanted = declared[index];
			for (const field of ["image", "command", "args", "lifecycle"]) sameLayout(container[field], wanted[field], layoutDrift("CONTAINER_SPEC"));
			for (const field of ["env", "envFrom"]) sameLayout(container[field], wanted[field], layoutDrift("CONTAINER_ENV"));
			sameLayout(container.volumeMounts, wanted.volumeMounts, layoutDrift("CONTAINER_VOLUME_MOUNTS"));
			assert((container.ports ?? []).every((port) => port?.hostPort === undefined && port?.hostIP === undefined), layoutDrift("CONTAINER_PORTS"));
			assert(sameCpuMemory(container.resources, wanted.resources), layoutDrift("CONTAINER_RESOURCES"));
			const security = container.securityContext ?? {};
			const declaredSecurity = wanted.securityContext ?? {};
			assertProjection(security, declaredSecurity, layoutDrift("CONTAINER_SECURITY_CONTEXT"));
			for (const [field, value] of Object.entries(security))
				if (!Object.hasOwn(declaredSecurity, field))
					assert(Object.hasOwn(containerSecurityDefaults, field) && isDeepStrictEqual(value, containerSecurityDefaults[field]), layoutDrift("CONTAINER_SECURITY_CONTEXT"));
			// Engineering Spec §10.4.1: no container runs privileged or adds a capability, whatever the render declares.
			assert((security.privileged ?? false) === false && (security.procMount ?? "Default") === "Default" && !security.capabilities?.add?.length, layoutDrift("CONTAINER_SECURITY_CONTEXT"));
		}
	}
	const placement = assertTemplatePreflightPlacement(job, observed, node);
	for (const [actual, wanted] of [[serviceAccount, expected.serviceAccount], [networkPolicy, expected.networkPolicy]]) {
		assert.equal(actual?.kind, wanted.kind, "PREFLIGHT_NETWORK_DRIFT");
		assert.equal(actual?.metadata?.name, wanted.metadata.name, "PREFLIGHT_NETWORK_DRIFT");
		assert.equal(actual?.metadata?.namespace, job.namespace, "PREFLIGHT_NETWORK_DRIFT");
		assert(!actual?.metadata?.deletionTimestamp, "PREFLIGHT_NETWORK_DRIFT");
		assertProjection(actual?.metadata?.labels, wanted.metadata.labels, layoutDrift("NETWORK_LABELS"));
		assert(typeof actual?.metadata?.uid === "string" && actual.metadata.uid, "PREFLIGHT_NETWORK_DRIFT");
		if (wanted.metadata.uid) assert.equal(actual.metadata.uid, wanted.metadata.uid, "PREFLIGHT_NETWORK_DRIFT");
	}
	assert.equal(serviceAccount.automountServiceAccountToken, false, "PREFLIGHT_NETWORK_DRIFT");
	assert(!serviceAccount.secrets?.length, "PREFLIGHT_NETWORK_DRIFT");
	const actualNetwork = normalizeTemplatePreflightNetworkSpec(networkPolicy.spec);
	assert.deepEqual(actualNetwork, expected.networkPolicy.spec, "PREFLIGHT_NETWORK_DRIFT");
	const network = { ...placement, serviceAccountUidSha256: createHash("sha256").update(serviceAccount.metadata.uid).digest("hex"), networkPolicyUidSha256: createHash("sha256").update(networkPolicy.metadata.uid).digest("hex"), networkPolicySpecSha256: createHash("sha256").update(JSON.stringify(actualNetwork)).digest("hex"), networkDataplaneVerified: false };
	assert.equal(pvc?.metadata?.name, expected.pvc.metadata.name, "EXECUTOR_PVC_DRIFT");
	assert.equal(pvc?.metadata?.namespace, job.namespace, "EXECUTOR_PVC_DRIFT");
	assert(!pvc?.metadata?.deletionTimestamp, "EXECUTOR_PVC_DRIFT");
	assert.equal(pvc?.metadata?.labels?.["agent-infra.validation-owner"], expected.pvc.metadata.labels["agent-infra.validation-owner"], "EXECUTOR_PVC_DRIFT");
	assert(typeof pvc?.metadata?.uid === "string" && pvc.metadata.uid && pvc.status?.phase === "Bound", "EXECUTOR_PVC_DRIFT");
	if (expected.pvc.metadata.uid !== undefined) assert.equal(pvc.metadata.uid, expected.pvc.metadata.uid, "EXECUTOR_PVC_DRIFT");
	assert.deepEqual(pvc.spec.accessModes, expected.pvc.spec.accessModes, "EXECUTOR_PVC_DRIFT");
	assert.equal(pvc.spec.storageClassName, job.storageClassName, "EXECUTOR_PVC_DRIFT");
	assert(resourceQuantityEqualsV1(pvc.spec.resources.requests.storage, job.storageSize), "EXECUTOR_PVC_DRIFT");
	assert(resourceQuantityEqualsV1(pvc.status.capacity?.storage, job.storageSize), "EXECUTOR_PVC_DRIFT");
	assert.equal(observed.status?.phase, "Running", "EXECUTOR_LAYOUT_NOT_READY");
	assert.equal(observed.status.containerStatuses?.length, (usesExecutor(job) || job.transport === "paseo-sdk-pod") ? 2 : 1, "EXECUTOR_LAYOUT_NOT_READY");
	for (const status of observed.status.containerStatuses) assert(status.ready === true && status.restartCount === 0 && status.state?.running && typeof status.containerID === "string" && status.containerID && status.imageID?.endsWith(job.imageDigest), "EXECUTOR_LAYOUT_NOT_READY");
	if (!usesExecutor(job)) {
		if (job.paseoStdioCandidate) {
			const init = observed.status?.initContainerStatuses;
			assert(init?.length === 1 && init[0].name === "paseo-stdio-init" && init[0].restartCount === 0 &&
				init[0].state?.terminated?.exitCode === 0 && init[0].imageID?.endsWith(job.imageDigest), "EXECUTOR_LAYOUT_NOT_READY");
		} else sameLayout(observed.spec.initContainers, undefined, layoutDrift("CONTAINERS"));
		return { ...network, storageClassName: pvc.spec.storageClassName, pvcUidSha256: createHash("sha256").update(pvc.metadata.uid).digest("hex") };
	}
	const initStatus = observed.status.initContainerStatuses;
	assert(initStatus?.length === 1 && initStatus[0].restartCount === 0 && initStatus[0].state?.terminated?.exitCode === 0 && initStatus[0].imageID?.endsWith(job.imageDigest), "EXECUTOR_LAYOUT_NOT_READY");
	return { ...network, observedExecutorResources: structuredClone(observed.spec.containers[1].resources), observedInitResources: structuredClone(observed.spec.initContainers[0].resources), storageClassName: pvc.spec.storageClassName, pvcUidSha256: createHash("sha256").update(pvc.metadata.uid).digest("hex") };
}

// Only the deployment binding supplies the mirror destination and its verified linux/amd64 publication receipt.
function matchesSingleAgentImage(reference, templateId, digest, context, mirror) {
	const name = "agent-runtime-" + templateId;
	if (reference === `ghcr.io/agoraio-extensions/agent-infra/${name}@${digest}`) return true;
	const receipt = mirror?.receipt;
	if (receipt?.status !== "passed" || typeof mirror.repositoryPrefix !== "string" || receipt.sourceSha !== context.sourceCommit || !Array.isArray(receipt.images)) return false;
	let destination = mirror.repositoryPrefix;
	if (receipt.schemaVersion === 2) {
		const slot = receipt.previewSlot;
		if (slot !== "p1" || context.namespace !== `agent-infra-preview-${slot}`) return false;
		destination += `/preview/${slot}`;
	} else if (receipt.schemaVersion !== 1 || receipt.previewSlot !== undefined) return false;
	const matches = receipt.images.filter(image => image.name === name);
	return matches.length === 1 && matches[0].digest === digest && ["copied", "present"].includes(matches[0].status) &&
		reference === targetReference(destination, { name, digest }).pinned;
}

/**
 * Run a deployment-owned job once, then read the two files produced by that run.
 * @param {string} jobFile
 * @param {{context: import("../../packages/model-catalog/dist/index.mjs").TemplateValidationContextV1,
 * kubeconfig: string, templateId: string, driver: string, imageDigest: string, modelId: string,
 * configurationRevision: string, transport?: string, companionCpuLimitPercent?: number,
 * mirror?: {repositoryPrefix: string, receipt: import("../release/image-mirror.ts").MirrorReceipt}}} expected
 * @param {string} attemptDir Private directory owned by the publisher.
 * @param {string} expectedJobSha256 Deployment's digest of the original job file.
 * @param {() => Promise<boolean>} [claimPublication] Reserve the original release immediately before creating runtime resources.
 */
export async function runSingleAgentTemplatePreflight(jobFile, expected, attemptDir, expectedJobSha256, claimPublication) {
	const context = templateValidationContextV1Schema.parse(expected.context);
	const { kubeconfig, templateId, driver, imageDigest, modelId, configurationRevision, transport, companionCpuLimitPercent } = expected;
	const bytes = await privateBytes(jobFile);
	assert(createHash("sha256").update(bytes).digest("hex") === expectedJobSha256, "PREFLIGHT_JOB_HASH_INVALID");
	const job = validateTemplatePreflightJob(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
	assert.deepEqual(job.validationContext, context, "PREFLIGHT_TARGET_INVALID");
	assert(standardTemplateDefinitionsV1.some((definition) => definition.templateId === templateId && definition.driver === driver) &&
		job.kubeconfig === kubeconfig && job.templateId === templateId && job.driver === driver &&
		matchesSingleAgentImage(job.imageReference, templateId, imageDigest, context, expected.mirror) &&
		job.imageDigest === imageDigest && job.modelId === modelId && job.configurationRevision === configurationRevision &&
		job.transport === transport && job.companionCpuLimitPercent === companionCpuLimitPercent &&
		job.retainedNativeEci === undefined, "PREFLIGHT_JOB_BINDING_INVALID");
	assert(isAbsolute(attemptDir), "PREFLIGHT_OUTPUT_NOT_PRIVATE");
	const stat = await lstat(attemptDir);
	assert(stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0, "PREFLIGHT_OUTPUT_NOT_PRIVATE");
	const outputDirectory = await mkdtemp(join(await realpath(attemptDir), "template-run-"));
	const sessionCompute = await runTemplatePreflight({ ...job, outputDirectory }, false, true, claimPublication);
	if (sessionCompute === false) return;
	const validationFile = join(outputDirectory, `template-validation-${templateId}.candidate.json`);
	const preflightFile = join(outputDirectory, "template-model-validation.receipt.json");
	const expectations = {
		schemaVersion: 1, sourceSha: context.sourceCommit, minValidityMs: 60_000,
		templates: [{ templateId, driver, imageDigest, configurationRevision, modelId,
			transport, companionCpuLimitPercent, validationFile, preflightFile }],
	};
	const capacityPolicy = templatePreflightJobCapacityPolicy(job);
	const input = await readSingleAgentTemplateValidationInput(expectations, templateId, context, sessionCompute, capacityPolicy);
	return { ...input, expectations, outputDirectory, sessionCompute, capacityPolicy };
}

export function assertCodexPreflightPurpose(job, trialImage, recoveryActiveImage) {
	if (recoveryActiveImage !== undefined)
		assert(job.namespace === "ack-community-m1-4405" && trialImage &&
			trialImage === recoveryActiveImage && job.imageReference !== trialImage &&
			job.placement?.nodeSelector?.["kubernetes.io/arch"] === "amd64", "PREFLIGHT_TRIAL_WORKER_INVALID");
	if (trialImage)
		assert((recoveryActiveImage !== undefined || job.imageReference === trialImage) && job.templateId === "codex" && job.driver === "codex" && job.protocol === "openai-responses-v1" &&
			job.transport === "paseo-sdk-pod" && job.codexSessionExecutor === undefined && !job.sessionRuntimePlacement &&
			job.imageReference === `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@${job.imageDigest}` &&
			job.resourceProfileRef && job.validationContext && job.placement?.nodeSelector?.type === "virtual-kubelet",
			"PREFLIGHT_TRIAL_JOB_INVALID");
}


export function measurementTupleForPreflightJob(job, target, agentCompute) {
	return projectProductionMeasurement(job, target, templatePreflightJobCapacityPolicy(job), agentCompute);
}

async function runTemplatePreflight(job, trialRequested, singleAgent = false, claimPublication, {
	recoveryActiveImage, qualification, agentCompute, app, pilot, setProductionStage, setQualificationStage, setPreviewStage, initialRelay, initialMeasurement, initialPrefix,
} = {}) {
	// Only the dispatch executor runs the preview job. The pinned App still
	// supplies its original renderer and validator.
	const until = setPreviewStage ? process.env.AGENT_INFRA_P3_INITIAL_WRITE_UNTIL : undefined;
	const install = until === undefined ? undefined :
		(await import("./preview-initial-evidence.ts")).initialPreflightWindow(job, until, initialRelay, process.env,
			{ point: "outer" }, initialPrefix, initialMeasurement?.grantPublicKeySha256);
	const named = job.namespace === "agent-infra-preview-p3" &&
		(await import("./template-model-egress.ts")).checkP3Measurement(job, Boolean(setPreviewStage), Boolean(install));
	// Only the original writer's private handoff can enable result return.
	// A standalone diagnostic retains its intent-only rejection.
	const initial = named && initialMeasurement ?
		(await import("./template-model-egress.ts")).namedPreflightWindow(job, initialRelay, process.env) : install;
	const measurement = initial && await import("./preview-initial-measurement.ts");
	if (initial || initialRelay !== undefined || initialMeasurement !== undefined) {
		const { checkInitialRelayBinding } = await import("./template-model-egress.ts");
		assert(initial && initialRelay && measurement && initialMeasurement, "PREFLIGHT_NETWORK_DRIFT");
		measurement.checkInitialMeasurement(initialMeasurement);
		if (install) checkInitialRelayBinding(job, process.env, initialRelay, install.deadline, install.reviewed);
	}
	setProductionStage?.("runtime-inputs");
	assert(job.namespace !== "agent-infra" || (app && (setProductionStage || pilot)), "PREFLIGHT_PROTECTED_EXECUTOR_REQUIRED");
	const scope = qualification?.scope;
	const mirror = scope?.approved.imageTransport;
	const podImageReference = scope?.podImageReference ?? job.imageReference;
	const readTrialImage = () => activeCodexTrialImage(job.namespace, job.kubeconfig, mirror?.pullSecretName);
	const trialImage = readTrialImage();
	if (trialRequested) assert(trialImage, "PREFLIGHT_TRIAL_WORKER_INVALID");
	assertCodexPreflightPurpose(job, trialImage, recoveryActiveImage);
	if (trialImage) {
		const trusted = JSON.parse(await privateFile(process.env.ACK_TRUSTED_TRIAL_TARGET_FILE, "TRIAL_TARGET"));
		const manifest = JSON.parse(await privateFile(process.env.ACK_TEMPLATE_IMAGE_MANIFEST, "TRIAL_MANIFEST"));
		assert.deepEqual(job.validationContext, trusted, "PREFLIGHT_TARGET_INVALID");
		assert(job.sourceCommit === process.env.ACK_SOURCE_SHA && manifest.commitSha === job.sourceCommit &&
			manifest.platform === "linux/amd64" && manifest.images?.codex?.digest === job.imageDigest &&
			job.imageReference === manifest.images.codex.repository + "@" + job.imageDigest,
			"PREFLIGHT_TRIAL_JOB_INVALID");
	}
	await mkdir(job.outputDirectory, { recursive: !initial && !named, mode: 0o700 });
	const outputInfo = await lstat(job.outputDirectory);
	if (!outputInfo.isDirectory() || outputInfo.isSymbolicLink() || outputInfo.uid !== process.getuid?.() || (outputInfo.mode & 0o077) !== 0) throw new Error("PREFLIGHT_OUTPUT_NOT_PRIVATE");
	const owner = scope?.approved.owner ?? randomUUID();
	const name = scope?.name ?? (usesExecutor(job) ? `sandbox-preflight-${owner}` : `ack-preflight-${job.templateId}-${owner.slice(0, 8)}`);
	if (!namePattern.test(name)) throw new Error("POD_NAME_INVALID");
	const secretName = name;
	const owned = new Map();
	const identities = new Map();
	const kubeArgs = ["--kubeconfig", job.kubeconfig, "-n", job.namespace];
	const readValidationTarget = () => job.validationContext === undefined ? undefined : assertTemplatePreflightTarget(job,
		JSON.parse(run([...kubeArgs, "get", "namespace", "kube-system", "-o", "json"])),
		JSON.parse(run([...kubeArgs, "get", "namespace", job.namespace, "-o", "json"])));
	const validationTarget = readValidationTarget();
	const scopedKube = (args, input) => run([...kubeArgs, "--request-timeout=30s", ...args], input);
	const assertQualificationClaim = () => {
		if (!scope) return;
		assertQualificationJob(scope, job);
		assert.deepEqual(qualificationGuardStamps(scope, scopedKube), qualification.guardStamps, "ACK_4405_QUALIFICATION_GUARD_UNVERIFIED");
		assertRecoveryCandidateClaim(() => JSON.parse(scopedKube(["get", "secret", candidateReceiptName, "-o", "json"])), qualification.claim);
		assertQualificationFresh(scope);
	};
	const assertMirrorReadback = (pod) => {
		if (!mirror) return;
		assertQualificationPodImage(scope, pod);
		assert(mirrorQualificationReadbackMatches(pod, job.imageDigest, mirror.pullSecretName),
			"ACK_4405_QUALIFICATION_POD_IMAGE_MISMATCH");
	};
	if (scope) {
		assertQualificationClaim();
		qualificationAbsence(scope, scopedKube);
		assertQualificationFresh(scope);
	}
	const forName = (resource) => scope ? [resource, "--field-selector", `metadata.name=${name}`] : [`${resource}/${name}`];
	// The production render comparison runs before the measurement reservation (workflow Spec §10.3.4 Apply step 4).
	let preparedPod;
	const preparePod = () => preparedPod ??= (async () => {
		const privateKey = job.namespace === "agent-infra" ? createProductionPreflightSigningKey() :
			createPrivateKey(await privateFile(job.grantPrivateKeyFile, "GRANT_KEY"));
		measurement?.checkInitialSigner(initialMeasurement, privateKey);
		const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
		const serviceToken = await readTemplateServiceToken(job);
		// A p3 installation neither mounts this credential nor uses the
		// production sender. Only its runner needs it at Turn delivery.
		let modelCredential;
		if (!install) {
			if (named) initial?.check();
			modelCredential = (await privateFile(job.relayKeyFile, "MODEL_CREDENTIAL")).toString().trim();
			if (!/^[\x21-\x7e]{32,4096}$/u.test(modelCredential)) throw new Error("MODEL_CREDENTIAL_INVALID");
		}
		const { modelEndpoint, expectedNodePrefix, expectedReply } = effectiveTemplatePreflightRuntimeInputs(job);
		const modelConfig = JSON.stringify({
			schemaVersion: 4,
			configVersion: job.runtimeConfigVersion,
			defaultModelOptionId: job.modelOptionId,
			defaultReasoningLevel: job.reasoningLevel,
			...(job.paseoStdioCandidate && { paseoStdioCandidate: job.paseoStdioCandidate }),
			modelOptions: [{
				modelOptionId: job.modelOptionId,
				protocol: job.protocol,
				authentication: job.protocol === "openai-responses-v1" ? "bearer" : "api-key",
				endpoint: modelEndpoint,
				model: job.modelId,
				reasoningLevels: [job.reasoningLevel, "high"].filter((value, index, values) => values.indexOf(value) === index),
			}],
		});
		const rendered = (app?.render ?? renderTemplatePreflightPod)({
			job, owner, publicKey, modelConfig, serviceToken, textOnly: Boolean(trialImage),
			...(scope && { qualificationScope: scope }),
		});
		if (measurement) {
			assert(!trialImage && !scope && rendered.pvc && rendered.networkPolicy && rendered.serviceAccount,
				"PREFLIGHT_NETWORK_DRIFT");
			measurement.checkInitialGrant(initialMeasurement, rendered.pod);
		}
		return { privateKey, publicKey, serviceToken, modelCredential, modelEndpoint, expectedNodePrefix, expectedReply, modelConfig, rendered };
	})();
	setProductionStage?.("measurement-reservation");
	const reservation = pilot ? undefined : await prepareProtectedMeasurement(job, validationTarget, templatePreflightJobCapacityPolicy(job),
		agentCompute, name, (args, input) => run([
			"--kubeconfig", job.kubeconfig, "-n", "agent-infra-deployer", "--request-timeout=30s", ...args,
		], input), async () => {
			setProductionStage?.("pod-prepare");
			await preparePod();
			setProductionStage?.("measurement-reservation");
		});
	// A pilot still uses the protected sender, ephemeral signing key and UID-bound
	// cleanup. Its per-invocation validation ID has no external attempt store.
	const protectedMeasurement = pilot ? { validationId: `template-validation-${randomUUID()}` } : reservation;
	setProductionStage?.("pod-prepare");
	const identityFile = join(job.outputDirectory, "owned-resource-identities.json");
	// After the registration, a failure before the receiver lifecycle below takes over still ends this run's attempt
	// as failed (engineering Spec 「受保护生产预检的测量提交与恢复」 item 3).
	const { sessionCompute, prepared, trackOwnedResources, privateDirectory } = await (async () => {
		const sessionCompute = singleAgent ? readSingleAgentSessionCompute(job.kubeconfig, job.namespace) : undefined;
		if (singleAgent) {
			if (sessionCompute) assertAcsTemplatePreflightJob(job, sessionCompute);
			else assert(!job.sessionRuntimePlacement, "PREFLIGHT_ACS_JOB_INVALID");
		}
		const prepared = await preparePod();
		const trackOwnedResources = prepared.rendered.pvc !== undefined || singleAgent || protectedMeasurement !== undefined;
		if (trackOwnedResources) await writeFile(identityFile, "{}\n", { mode: 0o600, flag: "wx" });
		return { sessionCompute, prepared, trackOwnedResources, privateDirectory: await mkdtemp(join(tmpdir(), "ack-template-private-")) };
	})().catch(async (error) => {
		if (reservation) await persistProtectedTemplateFailure(reservation, job).catch(() => {});
		throw error;
	});
	const { privateKey, publicKey, serviceToken, modelCredential, modelEndpoint, expectedNodePrefix, expectedReply, modelConfig, rendered } = prepared;
	const { pod, binding, pvc, serviceAccount, networkPolicy, attestation } = rendered;
	let portForward;
	let untrackedSecretAttempted = false, untrackedPodAttempted = false;
	let firstFailure;
	let initialResult;
	const digest = bytes => createHash("sha256").update(bytes).digest("hex");
	const lifecycle = protectedMeasurement && protectedTemplateLifecycle(reservation, { ...job, name, identityFile, publicKey });
	const identityBytes = () => JSON.stringify({ schemaVersion: 1, kind: "ack-template-owned-resources", templateId: job.templateId,
		sourceCommit: job.sourceCommit, imageDigest: job.imageDigest, namespace: job.namespace, owner, resources: [...identities.values()] }) + "\n";
	const noteCleanup = (failure) => measurement?.noteInitialResources(initialMeasurement, job.grantPrivateKeyFile, identities, identityBytes(), failure);
	const persistIdentities = async () => {
		const pending = `${identityFile}.${owner}.pending`;
		await writeFile(pending, identityBytes(), { mode: 0o600, flag: "wx" });
		await rename(pending, identityFile);
	};
	try {
		setProductionStage?.("pod-startup");
		setPreviewStage?.("pod-startup");
		setQualificationStage?.("pod-startup");
		const serviceTokenFile = join(privateDirectory, "service-token");
		const attestationFile = join(privateDirectory, "attestation");
		const modelCredentialFile = join(privateDirectory, "model-credential");
		const generatedJob = join(privateDirectory, "runner-job.json");
		// Mount and authenticate with the same validated bytes, including across input rotation.
		await writeFile(serviceTokenFile, serviceToken, { mode: 0o600, flag: "wx" });
		if (attestation !== undefined) await writeFile(attestationFile, attestation, { mode: 0o600, flag: "wx" });
		// Neither a legacy mount nor the runner may deliver a p3 model key.
		const legacyMountedCredential = !initial && !named && !protectedMeasurement && !job.transport;
		if (legacyMountedCredential) await writeFile(modelCredentialFile, modelCredential, { mode: 0o600, flag: "wx" });
		const secret = run([...kubeArgs, "create", "secret", "generic", secretName, `--from-file=service-token=${serviceTokenFile}`, ...(attestation === undefined ? [] : [`--from-file=attestation=${attestationFile}`]), ...(legacyMountedCredential ? [`--from-file=model-credential=${modelCredentialFile}`] : []), "--dry-run=client", "-o", "json"]);
		if (trackOwnedResources) {
			const createOwned = async (object) => {
				initial?.check();
				identities.set(object.kind, { kind: object.kind, name, uid: null, state: "create-attempted" });
				await persistIdentities();
				const resource = scope && qualificationResources.find(entry => entry.kind === object.kind);
				const collection = resource && `${resource.group ? "/apis/" : "/api/"}${resource.apiVersion}/namespaces/${job.namespace}/${resource.resource}`;
				// Time may pass during the durable intent write. A request stopped
				// here was never sent, so it must not block cleanup of earlier UIDs.
				try { initial?.check(); } catch (error) {
					identities.delete(object.kind);
					await persistIdentities();
					throw error;
				}
				const created = JSON.parse(collection
					? scopedKube(["create", "--raw", collection, "-f", "-"], JSON.stringify(object))
					: run([...kubeArgs, "create", "-f", "-", "-o", "json"], JSON.stringify(object)));
				assert(created.metadata?.uid && (!scope || created.metadata.resourceVersion && created.metadata.namespace === job.namespace) && created.metadata.name === name && created.metadata.labels?.["agent-infra.validation-owner"] === owner, "PREFLIGHT_RESOURCE_CREATE_INVALID");
				if (initial) assert(created.kind === object.kind && created.apiVersion === object.apiVersion &&
					created.metadata.namespace === job.namespace && typeof created.metadata.uid === "string" && created.metadata.uid.trim() &&
					![...owned.values()].includes(created.metadata.uid), "PREFLIGHT_RESOURCE_CREATE_INVALID");
				owned.set(object.kind, created.metadata.uid);
				identities.set(object.kind, { kind: object.kind, name, uid: created.metadata.uid, state: "created" });
				await persistIdentities();
				return created;
			};
			const secretObject = JSON.parse(secret);
			secretObject.metadata = { name, namespace: job.namespace, labels: pod.metadata.labels };
			if (claimPublication && !await claimPublication()) return false;
			if (scope) {
				secretObject.type = "Opaque";
				readValidationTarget();
				assertQualificationClaim();
				qualificationAbsence(scope, scopedKube);
				assertQualificationFresh(scope);
			}
			await createOwned(secretObject);
			if (pvc) {
				for (const resource of [serviceAccount, networkPolicy, pvc]) {
					const created = await createOwned(resource);
					resource.metadata.uid = created.metadata.uid;
				}
			}
			const createdPod = await createOwned(pod);
			if (mirror) assertQualificationPodImage(scope, createdPod);
			pod.metadata.uid = createdPod.metadata.uid;
		} else {
			initial?.check();
			untrackedSecretAttempted = true;
			run([...kubeArgs, "apply", "-f", "-"], secret);
			initial?.check();
			untrackedPodAttempted = true;
			run([...kubeArgs, "create", "-f", "-"], JSON.stringify(pod));
		}
		try {
			run([...kubeArgs, "wait", "--for=condition=Ready", ...forName("pods"), `--timeout=${job.podReadyTimeoutSeconds}s`]);
		} catch {
			const phases = new Set(["Pending", "Running", "Succeeded", "Failed", "Unknown"]);
			const reasons = new Set(["ContainerCreating", "PodInitializing", "ErrImagePull", "ImagePullBackOff", "CrashLoopBackOff", "CreateContainerConfigError", "CreateContainerError", "RunContainerError", "InvalidImageName"]);
			let observation = { readback: "unavailable", phase: null, waitingReasons: [] };
			try {
				const current = JSON.parse(run([...kubeArgs, "get", "pod", name, "-o", "json"]));
				if (current.metadata?.name === name && current.metadata.labels?.["agent-infra.validation-owner"] === owner &&
					current.spec?.containers?.length === ((usesExecutor(job) || job.transport === "paseo-sdk-pod") ? 2 : 1) && current.spec.containers[0].image === podImageReference) {
					if (mirror) assertQualificationPodImage(scope, current);
					observation = { readback: "matched", phase: phases.has(current.status?.phase) ? current.status.phase : "Unknown",
						waitingReasons: [...new Set((current.status?.containerStatuses ?? []).slice(0, 4).flatMap((container) =>
							container.state?.waiting ? [reasons.has(container.state.waiting.reason) ? container.state.waiting.reason : "Unknown"] : []))] };
				} else observation.readback = "identity-mismatch";
			} catch {}
			await writeFile(join(job.outputDirectory, "pod-readiness-failure.json"), JSON.stringify({
				schemaVersion: 1, kind: "ack-template-preflight-failure", stage: "pod-ready", templateId: job.templateId,
				sourceSha: job.sourceCommit, imageDigest: job.imageDigest, podReadyTimeoutSeconds: job.podReadyTimeoutSeconds,
				...observation, modelCallAttempted: false,
			}) + "\n", { mode: 0o600, flag: "wx" });
			throw new Error("TEMPLATE_POD_READINESS_FAILED");
		}
		setProductionStage?.("pod-readback");
		const measurementPod = JSON.parse(run([...kubeArgs, "get", "pod", name, "-o", "json"]));
		assertMirrorReadback(measurementPod);
		readValidationTarget();
		const computeInstance = observedPreflightComputeInstance(job, measurementPod);
		const readNode = (pod) => inheritsPlacement(job) ? JSON.parse(run([...kubeArgs, "get", "node", pod.spec.nodeName, "-o", "json"])) : undefined;
		const protectedCapacity = Boolean(protectedMeasurement && job.transport === "paseo-sdk-pod");
		const readCapacityResource = (args) => run([...kubeArgs, ...args]);
		const instance = initial && {
			initialRelay, initialMeasurement, initialPrefix, initialPodUid: measurementPod.metadata.uid,
			initialContainerId: measurementPod.status.containerStatuses.find(item => item.name === "runtime")?.containerID,
		};
		const readLayout = (observed) => {
			measurement?.checkInitialRuntime(instance, observed);
			if (!pvc) return { layout: {}, node: readNode(observed) };
			const facts = readCapacityResources(readCapacityResource, observed, inheritsPlacement(job) || protectedCapacity);
			assertQualificationServiceAccount(scope, facts.account);
			const layout = observeTemplatePreflightLayout(job, rendered, observed, facts.pvc, facts.account, facts.network, facts.node);
			return { layout, node: facts.node, ...(protectedCapacity && { sha256: capacityLayoutSha256(observed, facts) }) };
		};
		if (pvc) sameLayout(measurementPod.metadata.uid, owned.get("Pod"), layoutDrift("POD_UID"));
		// The layout readback runs before the startup receipt, so a whitelisted drift keeps its category (#5507).
		const startingLayout = readLayout(measurementPod);
		await writePodStartupReceipt(job, { name, owner }, measurementPod, scope);
		const actualModuleHash = run([...kubeArgs, "exec", name, "-c", "runtime", "--", "node", "-e", "console.log(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('/app/node_modules/@agent-infra/agent-runtime/dist/index.mjs')).digest('hex'))"]).trim();
		const port = preflightLocalPort();
		const startPortForward = async () => {
			const next = spawn("kubectl", [...kubeArgs, "port-forward", "--address", preflightLoopback, `pod/${name}`, `${port}:3003`], { stdio: ["ignore", "pipe", "pipe"] });
			const state = { child: next, bound: false, failed: false };
			next.once("error", () => { state.failed = true; });
			next.once("exit", () => { state.failed = true; });
			next.stderr.resume();
			// A healthy response before kubectl binds could come from an unrelated listener.
			const output = createInterface({ input: next.stdout });
			output.on("line", (line) => {
				if (line === `Forwarding from ${preflightLoopback}:${port} -> 3003`) state.bound = true;
			});
			try {
				await waitForPort(port, state);
				return state;
			} catch (error) {
				next.kill("SIGTERM");
				throw error;
			} finally {
				output.close();
				next.stdout.resume();
			}
		};
		if (recoveryActiveImage !== undefined)
			assertCodexPreflightPurpose(job, readTrialImage(), recoveryActiveImage);
		assertQualificationClaim();
		const runnerJob = {
			schemaVersion: 1, scope: job.scope, kubeconfig: job.kubeconfig, namespace: job.namespace,
			templateId: job.templateId, driver: job.driver, protocol: job.protocol,
			operatorApprovalRef: job.operatorApprovalRef, worktree: job.worktree, sourceCommit: job.sourceCommit,
			containerName: name, imageReference: podImageReference, imageDigest: job.imageDigest,
			...(mirror && { qualificationMirrorPullSecret: mirror.pullSecretName }),
			runtimeBaseUrl: `http://${preflightLoopback}:${port}/`, agentId: `template-validation-agent-${job.templateId}-${owner.slice(0, 8)}`,
			approvedRelayOrigin: job.approvedRelayOrigin, modelId: job.modelId, modelOptionId: job.modelOptionId,
			...(initial && {
				...instance, modelEgress: job.modelEgress, dnsEgress: job.dnsEgress, validationContext: validationTarget,
				networkPolicyUidSha256: startingLayout.layout.networkPolicyUidSha256,
				networkPolicySpecSha256: startingLayout.layout.networkPolicySpecSha256,
			}),
			reasoningLevel: job.reasoningLevel, runtimeConfigVersion: job.runtimeConfigVersion,
			configurationRevision: job.configurationRevision, grantIssuer: "ack-template-validation",
			workerId: "ack-template-validator", grantKeyId: "ack-validation-v1",
			runtimeServiceTokenFile: serviceTokenFile,
			...(protectedMeasurement ? { protectedValidationId: protectedMeasurement.validationId } :
				{ grantPrivateKeyFile: job.grantPrivateKeyFile, ...(!initial && !named && { relayKeyFile: job.relayKeyFile }) }),
			outputDirectory: job.outputDirectory,
			expectedResourceLimits: job.expectedResourceLimits, expectedNodePrefix,
			transport: job.transport, companionCpuLimitPercent: job.companionCpuLimitPercent, placement: job.placement, codexSessionExecutor: job.codexSessionExecutor,
			...(job.paseoStdioCandidate && { paseoStdioCandidate: job.paseoStdioCandidate }),
			...(computeInstance ? { computeInstanceId: computeInstance } : {}),
			...(job.retainedNativeEci ? { retainedNativeEci: true } : {}),
   ...(job.sessionRuntimePlacement ? { sessionRuntimePlacement: job.sessionRuntimePlacement } : {}),
			...(job.resourceProfileRef === undefined ? {} : { resources: controlResources(job) }),
			expectedReply, runtimeModuleSha256: actualModuleHash,
			...(binding ? { sessionExecutorBinding: binding, runtimeDataDirectory: "/workspace/runtime" } : {}),
		};
		const submitIntent = join(job.outputDirectory, "submit-intent.json");
		const hasSubmitted = async () => {
			try {
				const info = await lstat(submitIntent);
				return info.isFile() || info.isSymbolicLink() || info.isDirectory();
			} catch (error) {
				if (error?.code === "ENOENT") return false;
				throw error;
			}
		};
		const runnerBytes = JSON.stringify(runnerJob, null, 2);
		await writeFile(generatedJob, runnerBytes, { mode: 0o600 });
		if (protectedCapacity) {
			assert(/^[a-f0-9]{64}$/u.test(startingLayout.sha256 ?? ""), "PREFLIGHT_TERMINAL_CAPACITY_DRIFT");
			requireProtectedCapacity(projectTemplateCapacity(job, controlResources(job), measurementPod, startingLayout.layout, computeInstance));
		}
		let runnerDiagnostic;
		let runnerResult;
		const runRunner = async () => {
			initial?.check();
			runnerDiagnostic = undefined;
			portForward = undefined;
			if (protectedMeasurement) {
				const podUid = measurementPod.metadata.uid;
				const readReceiver = () => JSON.parse(run([...kubeArgs, "get", "pod", name, "-o", "json"]));
				setProductionStage?.("runtime-runner");
				await runProtectedTemplateRuntime({
					setStage: setProductionStage,
					generatedJob, privateKey, measurement: protectedMeasurement, podUid,
					conversationId: binding?.conversationId ?? (job.transport === "paseo-sdk-pod" || job.driver === "codex" ? name : undefined),
					job: runnerJob, serviceToken, relayCredential: modelCredential,
					async startForward() { portForward = await startPortForward(); },
					checkSend: () => lifecycle.checkSend(podUid, readReceiver, portForward),
				});
				return 0;
			}
			let runnerStage = "pod-startup";
			setQualificationStage?.(runnerStage);
			const io = singleAgent ? "ignore" : "inherit";
			const diagnosticFlag = scope ? "--qualification-diagnostics" : setPreviewStage ? "--preview-diagnostics" : undefined;
			initial?.check();
			const child = spawn(process.execPath, ["--experimental-strip-types", runner, generatedJob,
				"--managed-port-forward", ...(diagnosticFlag ? [diagnosticFlag] : [])],
				{ stdio: diagnosticFlag ? ["ignore", "ignore", "ignore", "ipc", "pipe"] : [io, io, io, "ipc"] });
			const returned = measurement?.initialResultChannel(child);
			let diagnostic = "";
			if (diagnosticFlag) {
				const diagnosticPipe = child.stdio[4];
				diagnosticPipe.setEncoding("utf8");
				diagnosticPipe.on("data", chunk => {
					// Drain all output while retaining only a bounded diagnostic candidate.
					diagnostic = (diagnostic + chunk).slice(0, preflightDiagnosticMaxLength + 1);
				});
			}
			const exited = once(child, diagnosticFlag ? "close" : "exit").then(([code, signal]) => {
				if (scope && code !== 0) {
					const parsed = readQualificationFailure(code, diagnostic);
					runnerDiagnostic = parsed && parsed.stage !== "cleanup" && !parsed.cleanup ? parsed
						: { stage: runnerStage, code: signal ? "ABORTED" : "CHILD_EXIT" };
				} else if (setPreviewStage && code !== 0) {
					const parsed = readPreviewPreflightFailure(code, diagnostic);
					runnerDiagnostic = parsed && parsed.stage !== "cleanup" ? parsed
						: { stage: "unknown", code: signal ? "ABORTED" : "CHILD_EXIT" };
				}
				return code ?? 1;
			});
			try {
				const verified = await Promise.race([exited, once(child, "message").then(([message]) => message)]);
				if (typeof verified === "number") return 1;
				setPreviewStage?.("pod-startup");
				assert(verified?.podUid === measurementPod.metadata.uid, "PREFLIGHT_POD_IDENTITY_DRIFT");
				if (initial || named) assert(verified?.jobSha256 === createHash("sha256").update(runnerBytes).digest("hex") &&
					(!initial || process.connected), "PREFLIGHT_NETWORK_DRIFT");
				runnerStage = "runtime-submit";
				setQualificationStage?.(runnerStage);
				setPreviewStage?.("port-forward");
				initial?.check();
				portForward = await startPortForward();
				initial?.check();
				returned?.start();
				await new Promise((resolve, reject) => child.send("port-forward-ready", error => error ? reject(error) : resolve()));
				const status = await exited;
				if (returned) runnerResult = returned.afterClose();
				return status;
			} finally {
				child.kill();
			}
		};
		try {
			await runTemplateRunnerWithPortForwardRecovery({
				run: runRunner,
				canRetry: () => !initial && !named && portForward !== undefined && (portForward.failed === true || portForward.child.exitCode !== null || portForward.child.signalCode !== null),
				hasSubmitted: async () => lifecycle?.sent || await hasSubmitted(),
			});
		} catch (error) {
			if (runnerDiagnostic && error instanceof Error && error.message === "TEMPLATE_PREFLIGHT_FAILED") {
				if (setPreviewStage) throw new PreviewRunnerError(runnerDiagnostic);
				throw new QualificationRunnerError(runnerDiagnostic);
			}
			throw error;
		}
		setProductionStage?.("terminal-evidence");
		setQualificationStage?.("terminal-evidence");
		setPreviewStage?.("terminal-evidence");
		let measured;
		try {
			if (initial) {
				const { readInitialRunnerResult, checkInitialTurn } = await import("./template-model-egress.ts");
				const { privateBytesSync } = await import("./private-input.ts");
				const files = await readInitialRunnerResult(runnerJob);
				const candidate = privateBytesSync(join(job.outputDirectory, `template-validation-${job.templateId}.candidate.json`));
				runnerResult = checkInitialTurn(runnerResult, files, digest(candidate));
				measured = files.raw;
			} else {
				measured = JSON.parse(await privateFile(join(job.outputDirectory, "template-model-preflight.receipt.json"), "MEASUREMENT"));
			}
		} catch (error) {
			if (setPreviewStage) throw new PreviewTerminalEvidenceError("evidenceReadFailed");
			throw error;
		}
		const observed = JSON.parse(run([...kubeArgs, "get", "pod", name, "-o", "json"]));
		assertMirrorReadback(observed);
		if (mirror) assertCodexPreflightPurpose(job, readTrialImage(), recoveryActiveImage);
		readValidationTarget();
		if (computeInstance) assert.equal(observedPreflightComputeInstance(job, observed), computeInstance, "PREFLIGHT_COMPUTE_DRIFT");
		// As at the start, the layout readback runs before the measurement checks below (#5507).
		const terminalLayout = readLayout(observed);
		if (observed.metadata.uid !== measurementPod.metadata.uid ||
			observed.metadata.labels["agent-infra.validation-owner"] !== owner ||
			observed.spec.containers[0].image !== podImageReference ||
			observed.status.containerStatuses[0].restartCount !== 0 ||
			measured.imageDigest !== job.imageDigest || measured.sourceCommit !== job.sourceCommit ||
			measured.transport !== job.transport ||
			Boolean(job.paseoStdioCandidate) !== Boolean(measured.stdioRelaySha256) ||
			(job.paseoStdioCandidate && (measured.provider !== job.templateId || measured.paseoVersion !== "0.17.4" ||
				measured.sessionLayout !== "session-sandbox" || !/^[a-f0-9]{64}$/u.test(measured.stdioRelaySha256))) ||
			(job.transport && measured.transportEvidence !== paseoTemplateEvidence(job.templateId,job.transport)) ||
			measured.terminalStatus !== "completed" || measured.replyMatched !== true ||
			!Number.isSafeInteger(measured.submittedAt) || !Number.isSafeInteger(measured.validatedAt) ||
			measured.validatedAt < measured.submittedAt ||
			!Number.isSafeInteger(measured.modelOperationCount) || measured.modelOperationCount < 1)
			throw new Error("CAPACITY_MEASUREMENT_INVALID");
		const preflightBytes = JSON.stringify((app?.validationReceipt ?? templatePreflightValidationReceipt)({
			...measured, ...(validationTarget ? { validationTarget } : {}),
		})) + "\n";
		await writeFile(join(job.outputDirectory, "template-model-validation.receipt.json"), preflightBytes,
			{ mode: 0o600, flag: "wx" });
		if (pvc) {
			const instances = (value) => value.status.containerStatuses.map((item) => [item.name, item.containerID]).sort();
			assert.deepEqual(instances(observed), instances(measurementPod), "EXECUTOR_INSTANCE_DRIFT");
		}
		if (startingLayout.node) assert.equal(terminalLayout.node?.metadata.uid, startingLayout.node.metadata.uid, "EXECUTOR_LAYOUT_NODE_DRIFT");
		if (protectedCapacity) assert.equal(terminalLayout.sha256, startingLayout.sha256, "PREFLIGHT_TERMINAL_CAPACITY_DRIFT");
		const capacityBytes = JSON.stringify({
			...projectTemplateCapacity(job, controlResources(job), observed, terminalLayout.layout, computeInstance),
			...(mirror && { imageTransport: qualificationImageTransportEvidence(scope) }),
			maximumConcurrentExecutions: 1, terminalStatus: "completed", replyMatched: true,
			modelOperationCount: measured.modelOperationCount,
			submittedAt: measured.submittedAt, completedAt: measured.validatedAt,
		}) + "\n";
		await writeFile(join(job.outputDirectory, "runtime-capacity.receipt.json"), capacityBytes, { mode: 0o600, flag: "wx" });
		if (initial) initialResult = { turn: runnerResult, preflightSha256: digest(preflightBytes), capacitySha256: digest(capacityBytes) };
		await lifecycle?.storeSuccess();
	} catch (error) {
		if (initial) firstFailure = error;
		if (scope) firstFailure = {
			stage: setQualificationStage("cleanup"),
			error,
		};
		await lifecycle?.storeFailure();
		throw error;
	} finally {
		if (scope) {
			portForward?.child.kill("SIGTERM");
			const cleanup = cleanupQualificationResources({
				namespace: job.namespace, owner, identities, persistIdentities,
				kube: (args, input, timeout) => run([...kubeArgs, ...args], input, timeout),
			});
			const privateRemoved = await rm(privateDirectory, { recursive: true, force: true }).then(() => true, () => false);
			const failures = await cleanup;
			if (!privateRemoved) failures.set("PrivateDirectory", "remove");
			if (failures.size) {
				if (firstFailure?.error instanceof QualificationRunnerError)
					throw new QualificationRunnerError(firstFailure.error.diagnostic, failures);
				const primary = firstFailure
					? qualificationFailure(firstFailure.stage, firstFailure.error, failures)
					: formatQualificationFailure("cleanup", qualificationCleanupFailureCode(failures), failures);
				throw new QualificationRunError(primary);
			}
			if (firstFailure) setQualificationStage(firstFailure.stage);
		} else {
			// A successful cleanup leaves the original failure stage intact.
			const previousStage = setProductionStage?.("cleanup");
			const previousPreviewStage = setPreviewStage?.("cleanup");
			portForward?.child.kill("SIGTERM");
			const privateCleanup = rm(privateDirectory, { recursive: true, force: true }).then(() => true, () => false);
			if (trackOwnedResources) {
				if (initial && identities.size) noteCleanup(firstFailure && (firstFailure instanceof PreviewRunnerError
					? firstFailure.message : previewPreflightFailure(previousPreviewStage, firstFailure)));
				let cleanupFailed = [...identities.values()].some((entry) => entry.uid === null);
				// An unknown create response cannot justify removing the network boundary around a possibly running Pod.
				const uncertainPod = identities.has("Pod") && !owned.has("Pod");
				for (const [kind, plural] of [["Pod", "pods"], ["Secret", "secrets"], ["PersistentVolumeClaim", "persistentvolumeclaims"], ["NetworkPolicy", "networkpolicies"], ["ServiceAccount", "serviceaccounts"]]) {
					if (uncertainPod) break;
					if (!owned.has(kind)) continue;
					try {
						const raw = run([...kubeArgs, "get", plural, name, "--ignore-not-found", "-o", "json"]);
						if (initial ? raw === "" : !raw.trim()) { identities.get(kind).state = "absent"; await persistIdentities(); continue; }
						const object = JSON.parse(raw);
						assert.equal(object.metadata?.uid, owned.get(kind), "PREFLIGHT_CLEANUP_IDENTITY_DRIFT");
						assert.equal(object.metadata?.labels?.["agent-infra.validation-owner"], owner, "PREFLIGHT_CLEANUP_OWNER_DRIFT");
						// A partial read must not silently drop a delete precondition.
						if (initial) assert(object.kind === kind && object.apiVersion === (kind === "NetworkPolicy" ? "networking.k8s.io/v1" : "v1") &&
							object.metadata.name === name && object.metadata.namespace === job.namespace &&
							typeof object.metadata.resourceVersion === "string" && object.metadata.resourceVersion.trim(),
							"PREFLIGHT_CLEANUP_IDENTITY_DRIFT");
						run([...kubeArgs, "delete", "--raw", `${kind === "NetworkPolicy" ? "/apis/networking.k8s.io/v1" : "/api/v1"}/namespaces/${job.namespace}/${plural}/${name}`, "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: object.metadata.uid, resourceVersion: object.metadata.resourceVersion } }));
						if (kind !== "Secret" || singleAgent || initial || named) run([...kubeArgs, "wait", "--for=delete", ...forName(plural), "--timeout=60s"], undefined, 65_000);
						identities.get(kind).state = "deleted";
						await persistIdentities();
					} catch {
						cleanupFailed = true;
						identities.get(kind).state = "cleanup-unverified";
						await persistIdentities();
						// Keep network restrictions and all dependencies if the process boundary is not retired.
						if (kind === "Pod") break;
					} finally {
						noteCleanup();
					}
				}
				if (cleanupFailed) throw new Error("PREFLIGHT_CLEANUP_FAILED");
			} else {
				try { if (!initial || untrackedPodAttempted) run([...kubeArgs, "delete", "pod", name, "--ignore-not-found", "--wait=false"]); } catch {}
				try { if (!initial || untrackedSecretAttempted) run([...kubeArgs, "delete", "secret", secretName, "--ignore-not-found"]); } catch {}
			}
			if (!await privateCleanup) throw new Error("PREFLIGHT_PRIVATE_CLEANUP_FAILED");
			await lifecycle?.storeCleanup();
			if (previousStage !== undefined) setProductionStage(previousStage);
			if (previousPreviewStage !== undefined) setPreviewStage(previousPreviewStage);
		}
	}
	if (measurement) {
		const states = Object.fromEntries([...identities].map(([kind, entry]) => [kind, entry.state]));
		assert(initialResult && identities.size === 5 &&
			["Secret", "ServiceAccount", "NetworkPolicy", "PersistentVolumeClaim", "Pod"].every(kind =>
				owned.get(kind) && owned.get(kind) === identities.get(kind)?.uid && ["absent", "deleted"].includes(states[kind])),
		"PREFLIGHT_CLEANUP_FAILED");
		await measurement.sendInitialResult({ ...initialResult, cleanup: { sha256: digest(identityBytes()), states } });
	}
	return sessionCompute;
}

class QualificationRunError extends Error {}

class QualificationRunnerError extends QualificationRunError {
	constructor(diagnostic, cleanup) {
		super(formatQualificationFailure(diagnostic.stage, diagnostic.code, cleanup));
		this.diagnostic = diagnostic;
	}
}

class PreviewRunnerError extends Error {
	constructor({ stage, code }) {
		super(formatPreviewPreflightFailure(stage, code));
	}
}

const productionFailureStages = new Set([
	"job-input", "protected-bindings", "runtime-inputs", "measurement-reservation",
	"pod-prepare", "pod-startup", "pod-readback", "runtime-runner", "configuration",
	"ack-pod-image-source-check", "runtime-configuration-check", "runtime-receiver",
	"signer-load", "private-inputs-check", "turn-request-schema", "sign-and-verify",
	"private-key-context-schema", "actual-runtime-submit", "original-runtime-submit-unconfirmed",
	"runtime-submit", "accepted-failed", "actual-runtime-events",
	"terminal-wait", "model-facts-readback", "sdk-session-readback", "evidence-write", "terminal-evidence", "cleanup",
]);
export function templatePreflightFailureCode(error, productionStage) {
	const message = error instanceof Error ? error.message : undefined;
	if (productionStage === undefined)
		return typeof message === "string" && /^[A-Z0-9_]+$/u.test(message) ? message : "ACK_TEMPLATE_PREFLIGHT_FAILED";
	// An abort carrying a fixed reason reports that reason.
	const reason = error instanceof Error && error.name === "AbortError" && error.cause instanceof Error ? error.cause.message : undefined;
	const fixed = productionTemplatePreflightFailureCodes.has(message) ? message
		: productionTemplatePreflightFailureCodes.has(reason) ? reason : undefined;
	const stage = productionFailureStages.has(productionStage) ? productionStage.toUpperCase().replaceAll("-", "_") : undefined;
	// A renewal timeout names the stage whose reads lost their authority.
	if (fixed === "TEMPLATE_EXECUTION_RENEWAL_TIMEOUT" && stage) return `ACK_TEMPLATE_PREFLIGHT_${stage}_RENEWAL_TIMEOUT`;
	if (fixed) return fixed;
	if (productionFailureStages.has(productionStage)) {
		const category = nativeFailureCategory(error);
		if (category) return `ACK_TEMPLATE_PREFLIGHT_${productionStage.toUpperCase().replaceAll("-", "_")}_${category}`;
	}
	return "ACK_TEMPLATE_PREFLIGHT_FAILED";
}

async function runCli(setProductionStage, setQualificationStage, setPreviewStage) {
	const path = process.argv[2];
	if (path === "--production-job") {
		setProductionStage("job-input");
		assert(process.argv.length === 4, "JOB_REQUIRED");
		const input = JSON.parse(await privateFile(process.argv[3], "JOB"));
		setProductionStage("protected-bindings");
		const result = await runProtectedDeployedTemplate(input, {
			validate: validateTemplatePreflightJob, prepare: prepareDeployedTemplatePreflightJob,
			render: renderTemplatePreflightPod,
			async execute(job, agentCompute, app) {
				await runTemplatePreflight(job, false, false, undefined, { agentCompute, app, setProductionStage });
				return templatePreflightPassed(job);
			},
		});
		process.stdout.write(JSON.stringify(result) + "\n");
	} else {
		if (!path) throw new Error("JOB_REQUIRED");
		const preview = process.argv[3] === "--preview-diagnostics";
		const scope = preview ? undefined : process.argv[3];
		const recovery = scope === "--codex-recovery-candidate";
		assert(process.argv.length <= 4 && (scope === undefined || scope === "--codex-trial" || scope === "--retained-native-eci" || recovery), "PREFLIGHT_TRIAL_JOB_INVALID");
		if (preview) setPreviewStage("input-preparation");
		if (recovery) {
			setQualificationStage("input-preparation");
			const { assertMaintenanceSource } = await import("./isolated-maintenance.ts");
			assertMaintenanceSource(process.env);
			assert(process.env.ACK_4405_COMMAND === "qualify-codex-recovery" && process.env.ACK_4405_ACTIVE_CODEX_IMAGE,
				"PREFLIGHT_TRIAL_JOB_INVALID");
		}
		const jobBytes = await privateFile(path, "JOB");
		const input = JSON.parse(jobBytes);
		// Dispatch-only metadata must not change the pinned App's Job contract.
		const initialRelay = preview ? input.initialRelay : undefined;
		if (preview) delete input.initialRelay;
		const initialPrefix = preview && initialRelay?.reviewId !== undefined ? input.initialPrefix : undefined;
		if (initialPrefix !== undefined) delete input.initialPrefix;
		let initialMeasurement;
		if (preview && (process.connected || initialRelay !== undefined || process.env.AGENT_INFRA_P3_INITIAL_WRITE_UNTIL !== undefined)) {
			assert(initialRelay && (process.env.AGENT_INFRA_P3_INITIAL_WRITE_UNTIL !== undefined ||
				(input.namespace === "agent-infra-preview-p3" &&
					(await import("./template-model-egress.ts")).checkP3Measurement(input, true, false))), "PREFLIGHT_NETWORK_DRIFT");
			initialMeasurement = await (await import("./preview-initial-measurement.ts")).readInitialMeasurement(jobBytes);
		}
		const job = validateTemplatePreflightJob(input);
		let qualification;
		if (recovery) {
			const { approved, claim, guardStamps } = JSON.parse(await privateFile(process.env.ACK_4405_QUALIFICATION_SCOPE_FILE, "QUALIFICATION_SCOPE"));
			const approvedScope = readQualificationScope(approved);
			assert(approved.actor === qualificationActor(process.env) && claim.uid === approved.receiptUid &&
				claim.binding?.operation?.run === process.env.GITHUB_RUN_ID && claim.binding.operation.attempt === process.env.GITHUB_RUN_ATTEMPT &&
				claim.binding.imageReference === approvedScope.imageReference && claim.binding.imageDigest === approved.imageDigest &&
				claim.binding.activeImage === process.env.ACK_4405_ACTIVE_CODEX_IMAGE, "ACK_4405_QUALIFICATION_SCOPE_INVALID");
			assert.deepEqual(claim.binding.target, approvedScope.approved.target, "ACK_4405_QUALIFICATION_SCOPE_INVALID");
			assert.deepEqual(claim.binding.qualificationScope, approvedScope.binding, "ACK_4405_QUALIFICATION_SCOPE_INVALID");
			qualification = { scope: approvedScope, claim, guardStamps };
		}
		assert(job.retainedNativeEci === undefined, "PREFLIGHT_TEMPLATE_BINDING_INVALID");
		// Spec §10.2: a preview measurement renders and validates with the selected source's modules (job.worktree).
		let app;
		if (preview) {
			const [preflight, validation] = await Promise.all([
				loadAppSourceModule(job.worktree, "deploy/ack/template-model-preflight.mjs", ["renderTemplatePreflightPod"],
					"PREFLIGHT_APP_SOURCE_UNSUPPORTED"),
				loadAppSourceModule(job.worktree, "deploy/ack/template-validation.mjs", ["templatePreflightValidationReceipt"],
					"PREFLIGHT_APP_SOURCE_UNSUPPORTED"),
			]);
			app = { render: preflight.renderTemplatePreflightPod, validationReceipt: validation.templatePreflightValidationReceipt };
		}
		let result;
		if (scope === "--retained-native-eci") result = await runRetainedNativePreflight(job);
		else {
			await runTemplatePreflight(job, scope !== undefined, false, undefined, {
				recoveryActiveImage: recovery ? process.env.ACK_4405_ACTIVE_CODEX_IMAGE : undefined,
				qualification,
				app,
				initialRelay, initialMeasurement, initialPrefix,
				setQualificationStage: recovery ? setQualificationStage : undefined,
				setPreviewStage: preview ? setPreviewStage : undefined,
			});
			result = templatePreflightPassed(job);
		}
		process.stdout.write(JSON.stringify(result) + "\n");
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	let productionStage, qualificationStage, previewStage;
	runCli(stage => {
		const previous = productionStage;
		productionStage = stage;
		return previous;
	}, stage => {
		const previous = qualificationStage;
		qualificationStage = stage;
		return previous;
	}, stage => {
		const previous = previewStage;
		previewStage = stage;
		return previous;
	}).catch(error => {
		let diagnostic;
		if (previewStage !== undefined)
			diagnostic = error instanceof PreviewRunnerError && previewStage !== "cleanup" ? error.message : previewPreflightFailure(previewStage, error);
		else if (qualificationStage !== undefined)
			diagnostic = error instanceof QualificationRunError ? error.message : qualificationFailure(qualificationStage, error);
		else diagnostic = templatePreflightFailureCode(error, productionStage);
		process.stderr.write(diagnostic + "\n");
		process.exitCode = 1;
	});
}
