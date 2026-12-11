import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { paseoTemplateBinding, paseoTemplateEvidence } from "./paseo-template.mjs";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import type { createPreflightAttemptStore, MeasurementTuple, OriginalReservationSnapshot, PreflightAttempt, PreSubmitFailure, SubmissionIdentity } from "./preflight-attempts.ts";
import { measurementTupleKey, modelDependencyRetryAvailable } from "./preflight-attempts.ts";
import { preflightRuntimePodHash, protectedRuntimeAuthorization, templatePreflightExpectedReply } from "./production-template-measurement.ts";
import { assertTemplateCapacityComputeInstance } from "./template-capacity-policy.ts";
import { checkCapacityLayout, requireProtectedCapacity, type TemplateCapacity } from "./template-preflight-capacity.ts";

export type OriginalObservation = {
	hostSessionRef: string;
	status: "running" | "completed" | "failed" | "cancelled";
	success?: { completedAt: number; cursorSha256: string; replySha256: string;
		modelOperationRefs: string[]; nativeTelemetryModelIds: string[] };
};
const unknown = "PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED";
const identifier = /^[A-Za-z0-9][-A-Za-z0-9._:]{0,127}$/u;

const readHostOperation = new URL("./template-preflight-read-original.mts", import.meta.url);

export function requireOriginalPlan(reader: ReturnType<typeof previewArtifactReader>, tuple: MeasurementTuple, { origin }: PreflightAttempt) {
	const id = Number(origin.run);
	const artifact = reader.readVerified(id, `deploy-plan-receipt-${origin.attempt}`, "deploy-receipt.json");
	assert(origin.tool && artifact?.digest === `sha256:${origin.planSha256}` && artifact.run?.id === id &&
		artifact.run.head_branch === "main" &&
		Number.isSafeInteger(artifact.run.repository_id) && artifact.run.head_repository_id === artifact.run.repository_id, unknown);
	const plan = JSON.parse(artifact.text);
	// An App source executor Plan names its dispatch commit; older Plans ran the dispatch commit itself.
	const executor = plan.executor;
	const dispatch = executor === undefined ? origin.tool.sourceSha : executor?.dispatchSha;
	assert(executor === undefined || (/^[a-f0-9]{40}$/u.test(executor?.dispatchSha ?? "") && executor.sha === origin.tool.sourceSha &&
		(executor.relation === "app-source" ? executor.sha === plan.sourceSha
			: executor.relation === "dispatch-transition" && executor.sha === executor.dispatchSha)), unknown);
	assert(artifact.run.head_sha === dispatch, unknown);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	const native = reader.json(`actions/runs/${id}/attempts/${origin.attempt}`);
	assert(workflow.path === ".github/workflows/deploy-production.yml" && native.workflow_id === workflow.id &&
		native.id === id && native.run_attempt === Number(origin.attempt) && native.head_sha === dispatch &&
		native.head_branch === "main" && native.event === "workflow_dispatch", unknown);
	assert(plan.schemaVersion === 1 && plan.kind === "agent-infra-production-deploy" && plan.phase === "plan" &&
		plan.command === "deploy" && plan.passed === true && plan.run?.id === origin.run &&
		plan.run.attempt === origin.attempt && plan.sourceSha === tuple.appSource &&
		plan.preflightTool?.sourceSha === origin.tool.sourceSha && plan.preflightTool.treeSha === origin.tool.treeSha &&
		plan.preflightTool.protocolVersion === origin.tool.protocolVersion &&
		plan.preflightMeasurementKeys?.includes(measurementTupleKey(tuple)) && typeof plan.approval?.required === "boolean", unknown);
	const jobs = plan.approval.required ? reader.json(`actions/runs/${id}/attempts/${origin.attempt}/jobs`).jobs : undefined;
	if (plan.approval.required) {
		assert(origin.approvalRef === `approval-${origin.run}-${origin.attempt}`, unknown);
		assert(Array.isArray(jobs) && jobs.filter(job => job.name === "Approve").length === 1 &&
			jobs.some(job => job.name === "Approve" && job.status === "completed" && job.conclusion === "success"), unknown);
	} else assert(origin.approvalRef === null, unknown);
	return { artifact, native, plan, jobs };
}

type ArtifactReader = ReturnType<typeof previewArtifactReader>;
type ReadProtectedLog = (namespace: string, name: string) => string;

// Both frozen source pairs require CAS before the first receiver request. Their wrapper scripts
// are byte-identical and emit the terminal progress line after the protected child closes.
const closedSenderSources = {
	"972bc5640af6a7f5f5dd1601a58df91ff7bd853e": {
		tree: "aeebd6d2b9dc2b91984434df1511e923c120bca9", helm: "308f5da104f4240bc0bcedad3ee5a579f18175e0",
	},
	"6d14854d0622132a307b8f4cb24b1acfa851d164": {
		tree: "58fa46c134169b0da7703a2a5f1e23a26a17d02f", helm: "906274f7c80c56c5d2b61a2107c47e3a5623ba58",
	},
} as const;
const fixedSenderFailure = "ACK_TEMPLATE_PREFLIGHT_FAILED";

function originalApplyStep(jobs: unknown, run: number, attempt: number, source: string, requiresApproval: boolean) {
	assert(Array.isArray(jobs), unknown);
	const jobResult = (name: string, conclusion: string) => {
		const matches = jobs.filter(job => job.name === name);
		assert(matches.length === 1, unknown);
		const [job] = matches;
		assert(Number.isSafeInteger(job.id) && job.id > 0 && job.run_id === run && job.run_attempt === attempt &&
			job.head_sha === source && job.status === "completed" && job.conclusion === conclusion, unknown);
		return job;
	};
	const plan = jobResult("Plan", "success");
	const job = jobResult("Apply", "failure");
	if (requiresApproval) {
		const review = jobResult("Approve", "success");
		assert(Date.parse(plan.completed_at) <= Date.parse(review.started_at) &&
			Date.parse(review.started_at) <= Date.parse(review.completed_at) &&
			Date.parse(review.completed_at) <= Date.parse(job.started_at), unknown);
	}
	assert(Array.isArray(job.steps) && job.steps.every(step => step.status === "completed"), unknown);
	const step = (name: string, conclusion: string) => {
		const matches = job.steps.filter(item => item.name === name);
		assert(matches.length === 1 && matches[0].conclusion === conclusion, unknown);
		return matches[0];
	};
	const download = step("Download trusted executor code", "success");
	const sending = step("Apply", "failure");
	const upload = step("Upload apply receipt", "success");
	const planStarted = Date.parse(plan.started_at);
	const started = Date.parse(sending.started_at);
	const ended = Date.parse(sending.completed_at);
	assert(planStarted < Date.parse(plan.completed_at) && Date.parse(plan.completed_at) <= Date.parse(job.started_at) &&
		Date.parse(job.started_at) <= Date.parse(download.completed_at) && Date.parse(download.completed_at) <= started &&
		started < ended && ended <= Date.parse(upload.started_at) && Date.parse(upload.started_at) <= Date.parse(upload.completed_at) &&
		Date.parse(upload.completed_at) <= Date.parse(job.completed_at), unknown);
	return { id: job.id, planStarted, started, ended };
}

/** Read only the original protected sender; never use the absence of a receiver as termination evidence. */
export function observeClosedOriginalSender(reader: ArtifactReader, readLog: ReadProtectedLog, tuple: MeasurementTuple,
	attempt: PreflightAttempt, authorizationRevision: string, ledger: OriginalReservationSnapshot) {
	const { origin } = attempt;
	const tool = origin.tool;
	assert(!attempt.receiverProbe && !attempt.submission && !attempt.preSubmitFailure &&
		origin.principalRef === "production-direct-oidc" && origin.authorizationRevision === authorizationRevision &&
		tuple.purpose === "capacity-and-model" && ["codex", "claude", "opencode", "pi"].includes(tuple.templateId) &&
		tool && tool.protocolVersion === 1 && Object.hasOwn(closedSenderSources, tool.sourceSha), unknown);
	const source = closedSenderSources[tool.sourceSha as keyof typeof closedSenderSources];
	assert(tool.treeSha === source.tree, unknown);

	const { artifact: originalPlan, native, plan, jobs } = requireOriginalPlan(reader, tuple, attempt);
	const id = Number(origin.run);
	const runAttempt = Number(origin.attempt);
	assert(native.status === "completed" && native.conclusion === "failure" &&
		native.path?.split("@")[0] === ".github/workflows/deploy-production.yml" &&
		native.repository?.id === originalPlan.run.repository_id && native.head_repository?.id === native.repository.id &&
		native.repository.full_name === "AgoraIO-Extensions/agent-infra" && native.head_repository.full_name === native.repository.full_name, unknown);
	const commit = reader.json(`git/commits/${tool.sourceSha}`);
	assert(commit?.sha === tool.sourceSha && commit.tree?.sha === source.tree, unknown);
	const step = originalApplyStep(jobs ?? reader.json(`actions/runs/${id}/attempts/${runAttempt}/jobs`).jobs,
		id, runAttempt, tool.sourceSha, plan.approval.required);
	// The protected Plan reads this installation's ledger. A replayed snapshot cannot
	// supply the server-assigned creation time of the Secret that existed at that Plan.
	assert(ledger.createdAt < step.planStarted, unknown);
	const applyArtifact = reader.readVerified(id, `deploy-apply-receipt-${origin.attempt}`, "deploy-receipt.json");
	assert(applyArtifact?.run?.id === id && applyArtifact.run.head_sha === tool.sourceSha &&
		applyArtifact.run.head_branch === "main" && applyArtifact.run.repository_id === originalPlan.run.repository_id &&
		applyArtifact.run.head_repository_id === originalPlan.run.repository_id && applyArtifact.id !== originalPlan.id, unknown);

	const apply = JSON.parse(applyArtifact.text);
	const keys = plan.preflightMeasurementKeys;
	assert(plan.helmCommit === source.helm && plan.preflight === "required" &&
		!plan.preflightReconcileOnly && /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(plan.version) &&
		Number.isSafeInteger(plan.publication?.runId) && plan.publication.runId > 0 &&
		Number.isSafeInteger(plan.publication?.attempt) && plan.publication.attempt > 0 && Array.isArray(keys) && new Set(keys).size === keys.length &&
		keys.every(key => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)) &&
		apply.schemaVersion === 1 && apply.kind === "agent-infra-production-deploy" && apply.phase === "apply" &&
		apply.command === "deploy" && apply.passed === false && apply.preflight === "required" &&
		apply.error === "DEPLOY_STEP_FAILED: template preflight failed; see the command output Secret" &&
		Number.isSafeInteger(plan.revisionBefore) && plan.revisionBefore >= 0 && apply.revisionAfter === plan.revisionBefore &&
		(["version", "run", "helmCommit", "sourceSha", "publication", "revisionBefore", "preflightTool", "preflightMeasurementKeys"] as const)
			.every(key => isDeepStrictEqual(plan[key], apply[key])), unknown);
	assert(Array.isArray(plan.approval.reasons) && plan.approval.required === (plan.approval.reasons.length > 0) &&
		apply.approval?.approved === plan.approval.required && Array.isArray(apply.approval.reasons) &&
		apply.approval.required === (apply.approval.reasons.length > 0) &&
		apply.approval.reasons.every(reason => plan.approval.reasons.includes(reason)), unknown);
	assert(Array.isArray(apply.steps) && apply.steps.length >= 2 &&
		apply.steps.slice(0, -1).every(item => item.name === "gate" && item.exitCode === 0) &&
		apply.steps.at(-1).name === "template preflight" && apply.steps.at(-1).exitCode === 2, unknown);

	const name = `deploy-log-${origin.run}-${origin.attempt}-apply`;
	const namespace = apply.logNamespace;
	assert(apply.log === name && ["agent-infra-deploy-logs", "agent-infra-deployer"].includes(namespace), unknown);
	const log = JSON.parse(readLog(namespace, name));
	const metadata = log.metadata;
	const created = Date.parse(metadata?.creationTimestamp);
	const fields = metadata?.managedFields;
	assert(log.kind === "Secret" && log.type === "Opaque" && metadata?.name === name && metadata.namespace === namespace &&
		typeof metadata.uid === "string" && identifier.test(metadata.uid) && metadata.labels?.["agent-infra.agora.io/deploy-log"] === "true" &&
		typeof metadata.resourceVersion === "string" && identifier.test(metadata.resourceVersion) &&
		created >= step.started && created <= step.ended && Array.isArray(fields) &&
		typeof log.data?.["output.log.gz"] === "string", unknown);
	// The exact native attempt and its receipt identify the producer. Field ownership can exclude
	// an output replacement recorded after that attempt but does not identify an actor on its own.
	const writers = fields.filter(field => Object.hasOwn(field.fieldsV1?.["f:data"] ?? {}, "f:output.log.gz"));
	assert(writers.length === 1 && writers[0].manager === "deploy-executor" && writers[0].operation === "Apply" &&
		writers[0].fieldsType === "FieldsV1" && Date.parse(writers[0].time) >= created && Date.parse(writers[0].time) <= step.ended, unknown);
	const compressed = Buffer.from(log.data["output.log.gz"], "base64");
	assert(compressed.toString("base64") === log.data["output.log.gz"], unknown);
	const bytes = gunzipSync(compressed, { maxOutputLength: 64 * 1024 * 1024 });
	const sections = bytes.toString("utf8").split("\n$ deploy.sh prod preflight\n");
	assert(sections.length === 2, unknown);
	const output = sections[1]!;
	const prefix = tuple.imageDigest.slice(7, 19);
	const lines = output.split("\n");
	const results = lines.filter(line => line.startsWith(`${tuple.templateId} ${prefix} attempt `));
	const [result] = results;
	const closed = result?.match(/^[a-z]+ [a-f0-9]{12} attempt 1: failed \(([A-Z0-9_]+)\) in [0-9]+s$/u);
	assert(results.length === 1 && closed?.[1] === fixedSenderFailure &&
		lines.slice(lines.indexOf(result!) + 1).some(line => line.startsWith(`template-preflight: ${tuple.templateId} preflight failed; see `)), unknown);
	return {
		proofSha256: createHash("sha256").update(JSON.stringify([measurementTupleKey(tuple),
			ledger.uid, ledger.createdAt, ledger.recordSha256, originalPlan.id, originalPlan.digest,
			applyArtifact.id, applyArtifact.digest, step.id, step.started, step.ended, created,
			metadata.uid, metadata.resourceVersion, writers[0].time,
			createHash("sha256").update(compressed).digest("hex"),
			createHash("sha256").update(bytes).digest("hex")])).digest("hex"),
		log: { namespace, name, uid: metadata.uid as string },
	};

}

type Run = (args: string[], input?: string) => string;

function checkPod(kubectl: Run, tuple: MeasurementTuple, actual: SubmissionIdentity) {
	const { podName } = actual;
	const pod = JSON.parse(kubectl(["get", "pod", podName!, "-o", "json"]));
	return checkOriginalPod(pod, tuple, actual, () => kubectl(["get", "secret", podName!, "-o", "jsonpath={.metadata.uid}"]).trim());
}

function checkOriginalPod(pod: ReturnType<typeof JSON.parse>, tuple: MeasurementTuple, actual: SubmissionIdentity, readSecretUid: () => string) {
	const { podName } = actual;
	const runtime = pod.spec?.containers?.find((item: { name: string }) => item.name === "runtime");
	const running = pod.status?.containerStatuses?.find((item: { name: string }) => item.name === "runtime");
	const labels = pod.metadata?.labels;
	assert(pod.metadata?.uid === actual.podUid && pod.metadata.name === podName &&
		pod.metadata.namespace === "agent-infra" && !pod.metadata.deletionTimestamp &&
		labels?.["agent-infra.validation-source"] === tuple.appSource && labels["agent-infra.validation-scope"] === "isolated-template-real-model" &&
		runtime?.image?.endsWith(`@${tuple.imageDigest}`) && running?.ready === true && running.restartCount === 0, unknown);
	const effectiveImage = running.imageID?.match(/sha256:[a-f0-9]{64}$/u)?.[0];
	assert(effectiveImage === tuple.imageDigest, unknown);
	if (actual.recovery?.success)
		assert(preflightRuntimePodHash(pod) === actual.recovery.success.podSha256, unknown);
	const env = (name: string) => {
		const matching = runtime.env?.filter((entry: { name: string }) => entry.name === name);
		assert(matching?.length === 1, unknown);
		return matching[0];
	};
	const value = (name: string) => {
		const field = env(name);
		assert(typeof field.value === "string" && field.value && !field.valueFrom, unknown);
		return field.value;
	};
	const token = env("AGENT_INFRA_RUNTIME_SERVICE_TOKEN").valueFrom?.secretKeyRef;
	assert(token?.name === podName && token.key === "service-token", unknown);
	const secretUid = readSecretUid();
	const directory = value("AGENT_INFRA_RUNTIME_DATA_DIR");
	const configuration = value("AGENT_INFRA_RUNTIME_MODEL_CONFIG");
	assert(protectedRuntimeAuthorization({
		podUid: actual.podUid, podName: podName!, secretUid, dataDirectory: directory,
		publicKey: value("AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY"), configuration,
	}) === actual.recovery!.authorizationSha256, unknown);
	const runtimeConfigVersion = JSON.parse(configuration).configVersion;
	assert(typeof runtimeConfigVersion === "string" && runtimeConfigVersion.length > 0, unknown);
	return { directory, runtimeConfigVersion, pod };
}

/** A discovery label only finds candidates. The stored protocol probe and live inputs identify the owner. */
export function verifyProtocolReceiver(reader: ReturnType<typeof previewArtifactReader>, tuple: MeasurementTuple,
	attempt: PreflightAttempt, rawPod: string, readSecretUid: () => string) {
	const probe = attempt.receiverProbe;
	assert(probe?.actual.recovery && attempt.origin.tool, unknown);
	requireOriginalPlan(reader, tuple, attempt);
	checkOriginalPod(JSON.parse(rawPod), tuple, probe.actual, readSecretUid);
}

export function observeOriginalMeasurement(
	reader: ReturnType<typeof previewArtifactReader>, kubectl: Run, tuple: MeasurementTuple, attempt: PreflightAttempt,
): OriginalObservation {
	const submission = attempt.submission;
	const pendingProbe = attempt.receiverProbe && !attempt.receiverProbe.denialSha256 ? attempt.receiverProbe : undefined;
	const actual = submission?.actual ?? pendingProbe?.actual;
	const accepted = submission?.accepted ?? pendingProbe?.accepted;
	assert(actual?.recovery && actual.podName, unknown);
	requireOriginalPlan(reader, tuple, attempt);
	const { podName, operationId, validationSessionId, recovery } = actual;
	assert(kubectl(["auth", "can-i", "get", `pods/${podName}`]).trim() === "yes" &&
		kubectl(["auth", "can-i", "create", `pods/${podName}`, "--subresource=exec"]).trim() === "yes", unknown);
	const { directory, runtimeConfigVersion } = checkPod(kubectl, tuple, actual);
	const transport = tuple.transport === "paseo-sdk-pod" ? paseoTemplateBinding(tuple.templateId, tuple.transport) : undefined;
	const sdkJournal = transport?.journalDirectory;
	assert(sdkJournal === undefined || /^[a-z][a-z0-9-]{0,63}$/u.test(sdkJournal), unknown);
	const observed = JSON.parse(kubectl(["exec", "-i", podName!, "-c", "runtime", "--", "node", "--input-type=module-typescript", "-", JSON.stringify({
		directory, runtimeConfigVersion, sdkJournal, operationId, sessionId: validationSessionId,
		hostSessionRef: accepted?.hostSessionRef ?? null,
		principalId: recovery.principalId, agentId: recovery.agentId, turnId: recovery.turnId, generation: recovery.generation,
		operationDigest: recovery!.runtimeOperationDigest, authorizationRecordId: recovery!.authorizationRecordId,
		...(recovery?.success && { success: {
			submittedAt: recovery.success.submittedAt, modelOptionId: recovery.success.modelOptionId,
			reasoningLevel: recovery.success.reasoningLevel, expectedReply: templatePreflightExpectedReply,
		} }),
	})], readFileSync(readHostOperation, "utf8")));
	const current = checkPod(kubectl, tuple, actual);
	assert(current.directory === directory && identifier.test(observed?.hostSessionRef) &&
		(!accepted || observed.hostSessionRef === accepted.hostSessionRef) &&
		["running", "completed", "failed", "cancelled"].includes(observed.status) &&
		Object.keys(observed).length === 2 + Number(observed.success !== undefined), unknown);
	if (observed.success !== undefined) {
		const value = observed.success;
		const sha = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s);
		assert(observed.status === "completed" && recovery?.success && Object.keys(value).length === 5 &&
			Number.isSafeInteger(value.completedAt) && value.completedAt >= recovery.success.submittedAt &&
			sha(value.cursorSha256) && value.replySha256 === createHash("sha256").update(templatePreflightExpectedReply).digest("hex") &&
			Array.isArray(value.modelOperationRefs) && value.modelOperationRefs.length > 0 &&
			value.modelOperationRefs.length <= 64 && value.modelOperationRefs.every(sha) &&
			Array.isArray(value.nativeTelemetryModelIds) && value.nativeTelemetryModelIds.length > 0 &&
			value.nativeTelemetryModelIds.length <= value.modelOperationRefs.length &&
			value.nativeTelemetryModelIds.every((model: unknown) => typeof model === "string" && model.length > 0 && model.length <= 128), unknown);
		checkCapacityLayout(kubectl, current.pod, recovery.success.capacityLayoutSha256);
	}
	return observed;
}

export function originalObservationDigest(value: OriginalObservation, actual: SubmissionIdentity) {
	return createHash("sha256").update(JSON.stringify([actual.podUid, actual.operationId,
		actual.requestDigest, actual.recovery?.runtimeOperationDigest, value.hostSessionRef, value.status])).digest("hex");
}

export async function recoverOriginalSuccess(appDirectory: string, tuple: MeasurementTuple, attempt: PreflightAttempt, observed: OriginalObservation) {
	const submission = attempt.submission;
	const witness = submission?.actual.recovery?.success;
	const success = observed.success;
	assert(submission && witness && success && observed.status === "completed" && tuple.transport === "paseo-sdk-pod", unknown);
	const capacity: TemplateCapacity = JSON.parse(Buffer.from(witness.capacity, "base64").toString("utf8"));
	requireProtectedCapacity(capacity);
	assert(capacity.scope === "ack-runtime-capacity" && capacity.schemaVersion === 1 && capacity.sourceCommit === tuple.appSource &&
		capacity.imageDigest === tuple.imageDigest && capacity.transport === tuple.transport &&
		capacity.resourceConfigurationHash === tuple.resourceHash && !!capacity.computeInstanceId &&
		(capacity.sessionRuntimePlacement?.compute ?? "eci") === tuple.sessionCompute &&
		Object.keys(capacity).every(key => !["terminalStatus", "submittedAt", "completedAt", "modelOperationCount"].includes(key)), unknown);
	assertTemplateCapacityComputeInstance(capacity.computeInstanceId, tuple.sessionCompute, unknown);
	const completedAt = success.completedAt;
	assert(completedAt <= Date.now() && completedAt >= witness.submittedAt, unknown);
	const [receiptProducer, catalog] = await Promise.all([
		import(pathToFileURL(join(appDirectory, "deploy/ack/template-validation.mjs")).href),
		import(pathToFileURL(join(appDirectory, "packages/model-catalog/dist/index.mjs")).href),
	]);
	const candidate = catalog.templateValidationCandidateV1Schema.parse({
		schemaVersion: 1, templateId: tuple.templateId, sourceCommit: tuple.appSource, imageDigest: tuple.imageDigest,
		driver: tuple.driver, configurationRevision: witness.configurationRevision, status: "passed", evidenceKind: "real-runtime-model",
		executionId: submission.actual.operationId, modelId: witness.modelId, validatedAt: completedAt, validUntil: completedAt + 60 * 60 * 1000,
	});
	const digest = (value: string) => createHash("sha256").update(value).digest("hex");
	const model = {
		schemaVersion: 1, scope: "isolated-template-real-model", templateId: tuple.templateId,
		platformLdapVerified: false, platformBusinessAuthorizationVerified: false, transport: tuple.transport,
		transportEvidence: paseoTemplateEvidence(tuple.templateId, tuple.transport),
		sourceCommit: tuple.appSource, imageDigest: tuple.imageDigest, configurationRevision: witness.configurationRevision,
		executionId: submission.actual.operationId, hostSessionRefSha256: digest(observed.hostSessionRef),
		runtimeModuleSha256: witness.runtimeModuleSha256, artifactKind: "official-published-runtime",
		modelFactSource: "protected-driver-journal", modelFactsInV4EventStream: false, replyMatched: true,
		replySha256: success.replySha256, nativeTelemetryModelIds: success.nativeTelemetryModelIds,
		modelOperationCount: success.modelOperationRefs.length, modelOperationRefs: success.modelOperationRefs,
		modelId: witness.modelId, runtimeConfigVersion: witness.runtimeConfigVersion, terminalStatus: "completed",
		cursorSha256: success.cursorSha256, submittedAt: witness.submittedAt, validatedAt: completedAt,
	};
	const validation = receiptProducer.templatePreflightValidationReceipt({ ...model, validationTarget: {
		sourceCommit: tuple.appSource, clusterUid: tuple.clusterUid, namespace: "agent-infra",
		namespaceUid: tuple.namespaceUid, installationId: tuple.installationId,
	} });
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n").toString("base64");
	return {
		candidate: encode(candidate), model: encode(model), validation: encode(validation), ownership: witness.ownership,
		capacity: encode({ ...capacity, maximumConcurrentExecutions: 1, terminalStatus: "completed", replyMatched: true,
			modelOperationCount: success.modelOperationRefs.length, submittedAt: witness.submittedAt, completedAt }),
	};
}

const cleanupResources = { Pod: "pods", Secret: "secrets", PersistentVolumeClaim: "persistentvolumeclaims",
	NetworkPolicy: "networkpolicies", ServiceAccount: "serviceaccounts" } as const;

/** Reconstitute the original cleanup receipt only when its complete CAS evidence survived and the original resources are gone. */
export function observeOriginalCleanup(
	reader: ReturnType<typeof previewArtifactReader>, kubectl: Run, tuple: MeasurementTuple, attempt: PreflightAttempt,
	retire = false,
) {
	const submission = attempt.submission;
	assert(submission?.evidence && submission.accepted && submission.actual.recovery && submission.actual.podName, unknown);
	requireOriginalPlan(reader, tuple, attempt);
	const journal = JSON.parse(Buffer.from(submission.evidence.ownership, "base64").toString("utf8"));
	const candidate = JSON.parse(Buffer.from(submission.evidence.candidate, "base64").toString("utf8"));
	assert(journal?.schemaVersion === 1 && journal.kind === "ack-template-owned-resources" &&
		journal.sourceCommit === tuple.appSource && journal.imageDigest === tuple.imageDigest &&
		journal.templateId === tuple.templateId && journal.namespace === "agent-infra" &&
		identifier.test(journal.owner) && Array.isArray(journal.resources) && journal.resources.length >= 2 && journal.resources.length <= 5 &&
		candidate?.sourceCommit === tuple.appSource && candidate.imageDigest === tuple.imageDigest &&
		candidate.executionId === submission.actual.operationId && candidate.status === "passed" &&
		Number.isSafeInteger(candidate.validUntil), unknown);
	const seen = new Set<string>();
	for (const item of journal.resources) {
		assert(item && Object.hasOwn(cleanupResources, item.kind) && !seen.has(item.kind) &&
			item.name === submission.actual.podName && identifier.test(item.uid) &&
			["created", "deleted", "absent"].includes(item.state), unknown);
		seen.add(item.kind);
		if (item.kind === "Pod") assert(item.uid === submission.actual.podUid, unknown);
	}
	assert(seen.has("Pod") && seen.has("Secret"), unknown);
	const ordered = [...journal.resources].sort((a, b) => Number(b.kind === "Pod") - Number(a.kind === "Pod"));
	let pending = false;
	for (const item of ordered) {
		const plural = cleanupResources[item.kind as keyof typeof cleanupResources];
		const namedResource = `${plural}/${item.name}`;
		assert(kubectl(["auth", "can-i", "get", namedResource]).trim() === "yes", unknown);
		const projection = "jsonpath={.metadata.uid}{'\t'}{.metadata.resourceVersion}{'\t'}{.metadata.labels.agent-infra\\.validation-owner}";
		const observed = kubectl(["get", plural, item.name, "--ignore-not-found", "-o", projection]).trim();
		if (observed) {
			const [uid, resourceVersion, owner] = observed.split("\t");
			assert(uid === item.uid && /^[0-9]+$/u.test(resourceVersion ?? "") && owner === journal.owner, unknown);
			if (!retire) { pending = true; continue; }
			const api = item.kind === "NetworkPolicy" ? "/apis/networking.k8s.io/v1" : "/api/v1";
			kubectl(["delete", "--raw", `${api}/namespaces/agent-infra/${plural}/${item.name}`, "-f", "-"],
				JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid, resourceVersion } }));
			kubectl(["wait", "--for=delete", namedResource, "--timeout=60s"]);
			assert(!kubectl(["get", plural, item.name, "--ignore-not-found", "-o", "jsonpath={.metadata.uid}"]).trim(), unknown);
		}
		item.state = "absent";
	}
	return pending ? undefined : Buffer.from(JSON.stringify(journal)).toString("base64");
}


type Readback = { observed?: OriginalObservation; cleanup?: string; cleanupPending?: true };

type OriginalAction = { kind: "ready" | "unknown" | "failed" } |
	{ kind: "probe"; actual: SubmissionIdentity; observed: OriginalObservation } |
	{ kind: "success" | "observation"; submission: NonNullable<PreflightAttempt["submission"]>; readback: Readback };

function originalAction(attempt: PreflightAttempt, read: (attempt: PreflightAttempt, retire: boolean) => Readback,
	phase: "plan" | "apply"): OriginalAction {
	const { submission, receiverProbe } = attempt;
	const terminal = submission?.terminal ?? receiverProbe?.terminal;
	if (terminal?.outcome === "failed" || terminal?.outcome === "cancelled") return { kind: "failed" };
	if (receiverProbe?.terminal) return { kind: "unknown" };
	if (attempt.preSubmitFailure || submission?.cleanup) return { kind: "ready" };
	if (submission) {
		const readback = read(attempt, phase === "apply" && !!submission.evidence);
		if (readback.cleanup || readback.cleanupPending || readback.observed?.success)
			return { kind: "success", submission, readback };
		if (readback.observed) return { kind: "observation", submission, readback };
	}
	if (receiverProbe && !receiverProbe.denialSha256) {
		const { observed } = read(attempt, false);
		if (observed) return { kind: "probe", actual: receiverProbe.actual, observed };
	}
	return { kind: "unknown" };
}

type BatchResult = "ready" | "recheck-original" | "original-failed" | "original-unknown" | "legacy-unconfirmed" | "reconcile-only";

/** Resolve original operations before the legacy gate decides eligibility for new ones. */
export async function reconcileProductionPreflightBatch(input: {
	phase: "plan" | "apply"; reconcileOnly?: boolean; appDirectory: string; tuples: MeasurementTuple[];
	store: ReturnType<typeof createPreflightAttemptStore>;
	read: (tuple: MeasurementTuple, attempt: PreflightAttempt, retire: boolean) => Readback;
	readClosedSender?: (tuple: MeasurementTuple, attempt: PreflightAttempt, ledger: OriginalReservationSnapshot) => string | undefined;
	approvedClosedSenderProofs?: Record<string, string>;
	recordClosedSenderProofs?: (proofs: Record<string, string>) => void;
	checkCutover: (unverified: MeasurementTuple[]) => Promise<boolean>;
}): Promise<BatchResult> {
	const { phase, tuples, store } = input;
	const unverified: MeasurementTuple[] = [];
	let unresolved: BatchResult | undefined;
	let canRecover = false;
	// Decode and validate the whole protected snapshot before reading any original Runtime.
	const snapshot = await store.readBatch(tuples);

	// Compare all candidates with the approved Plan before any recovery write. A ledger's
	// resourceVersion is global, so the Plan binds the candidate record and the log instead.
	const closures = new Map<string, { cursor: OriginalReservationSnapshot; proof: string }>();
	if (input.readClosedSender) for (const { tuple, record, ledgerUid } of snapshot) {
		if (record.status !== "existing") continue;
		const { attempt } = record;
		if (attempt.submission || attempt.receiverProbe || attempt.preSubmitFailure) continue;
		const cursor = await store.readOriginalReservation(tuple, attempt, ledgerUid);
		const proof = cursor && input.readClosedSender(tuple, attempt, cursor);
		if (cursor && proof) closures.set(measurementTupleKey(tuple), { cursor, proof });
	}
	const proofs = Object.fromEntries(Array.from(closures, ([key, { proof }]) => [key, proof]));
	if (phase === "apply" && !isDeepStrictEqual(proofs, input.approvedClosedSenderProofs ?? {})) return "original-unknown";
	if (phase === "plan") input.recordClosedSenderProofs?.(proofs);

	for (const { tuple, record, ledgerUid } of snapshot) {
		if (record.status === "legacy-unverified") unverified.push(tuple);
		if (record.status === "legacy-unknown") unresolved ??= phase === "plan" ? "original-unknown" : "legacy-unconfirmed";
		if (record.status !== "existing") continue;
		const { attempt } = record;
		// The original Runtime already recorded this terminal; Apply reserves its one retry (ADR-0066).
		if (modelDependencyRetryAvailable(record)) continue;
		if (input.readClosedSender && !attempt.submission && !attempt.receiverProbe && !attempt.preSubmitFailure) {
			const closure = closures.get(measurementTupleKey(tuple));
			if (!closure) {
				unresolved ??= "original-unknown";
			} else if (phase === "plan") {
				canRecover = true;
			} else {
				try {
					// Refresh only the CAS version; previous writes in this batch may have moved it.
					const cursor = await store.readOriginalReservation(tuple, attempt, ledgerUid);
					assert(cursor && cursor.createdAt === closure.cursor.createdAt && cursor.recordSha256 === closure.cursor.recordSha256, unknown);
					const failure: PreSubmitFailure = {
						authorityRef: "protected-sender-closed",
						evidenceSha256: createHash("sha256").update(JSON.stringify([closure.proof, cursor.resourceVersion])).digest("hex"),
					};
					await store.recordPreSubmitFailure(tuple, attempt.reservationRef, failure, { ...cursor, attempt });
				} catch {
					// The CAS already read back the result. Drift or an unreadable record cannot grant a retry.
					unresolved ??= "original-unknown";
				}
			}
			continue;
		}
		const read = (original: PreflightAttempt, retire: boolean) => input.read(tuple, original, retire);
		if (phase === "plan") {
			const action = originalAction(attempt, read, phase);
			switch (action.kind) {
				case "probe":
				case "observation":
					unresolved ??= "original-unknown";
					canRecover = true;
					break;
				case "success":
					canRecover = true;
					break;
				case "failed":
					unresolved = "original-failed";
					break;
				case "unknown":
					unresolved ??= "original-unknown";
					break;
			}
		} else {
			const state = await reconcileOriginalMeasurement(input.appDirectory, tuple, attempt, store, read);
			if (state === "failed") unresolved = "original-failed";
			if (state === "unknown") unresolved ??= "original-unknown";
		}
	}
	if (phase === "apply" && input.reconcileOnly) return unresolved ?? "legacy-unconfirmed";
	if (unresolved) return phase === "plan" && canRecover ? "reconcile-only" : unresolved;
	if (unverified.length && !await input.checkCutover(unverified)) return phase === "plan" && canRecover ? "reconcile-only" : "legacy-unconfirmed";
	if (phase === "apply") for (const tuple of tuples) {
		const { status } = await store.read(tuple);
		if (status === "legacy-unverified" || status === "legacy-unknown") return "legacy-unconfirmed";
	}
	return phase === "plan" && canRecover ? "recheck-original" : "ready";
}

export async function reconcileOriginalMeasurement(
	appDirectory: string, tuple: MeasurementTuple, attempt: PreflightAttempt, store: ReturnType<typeof createPreflightAttemptStore>,
	read: (attempt: PreflightAttempt, retire: boolean) => Readback,
) {
	const action = originalAction(attempt, read, "apply");
	if (action.kind === "probe") {
		const { actual, observed } = action;
		const evidenceSha256 = createHash("sha256").update(JSON.stringify([actual.podUid, actual.operationId,
			actual.requestDigest, actual.recovery?.runtimeOperationDigest, observed.hostSessionRef])).digest("hex");
		const terminal = observed.status === "running" ? undefined : {
			outcome: observed.status, evidenceRef: "terminal-probe-result", evidenceSha256: originalObservationDigest(observed, actual),
		};
		await store.recordOriginalProbeObservation(tuple, attempt.reservationRef, actual,
			{ hostSessionRef: observed.hostSessionRef, evidenceSha256 }, terminal);
		return terminal && terminal.outcome !== "completed" ? "failed" : "unknown";
	}
	if (!("submission" in action)) return action.kind;
	const { submission, readback } = action;
	if (readback.cleanup) {
		await store.recordCleanupEvidence(tuple, submission.ref, readback.cleanup);
		return "ready";
	}
	const observed = readback.observed;
	if (!observed) return "unknown";
	const evidenceSha256 = originalObservationDigest(observed, submission.actual);
	if (!submission.accepted)
		await store.recordAcceptance(tuple, submission.ref, { hostSessionRef: observed.hostSessionRef, evidenceSha256 });
	if (observed.status === "failed" || observed.status === "cancelled") {
		const evidence = Buffer.from(JSON.stringify({ status: observed.status, evidenceSha256,
			operationId: submission.actual.operationId, podUid: submission.actual.podUid })).toString("base64");
		await store.recordFailureEvidence(tuple, submission.ref, evidence, observed.status);
		return "failed";
	}
	if (!observed.success) return "unknown";
	const evidence = await recoverOriginalSuccess(appDirectory, tuple, attempt, observed);
	await store.recordEvidence(tuple, submission.ref, evidence);
	const recorded = await store.read(tuple);
	if (recorded.status !== "existing") return "unknown";
	const result = read(recorded.attempt, true);
	if (!result.cleanup) return "unknown";
	await store.recordCleanupEvidence(tuple, submission.ref, result.cleanup);
	return "ready";
}
