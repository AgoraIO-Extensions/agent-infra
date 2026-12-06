import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { paseoTemplateBinding, paseoTemplateEvidence } from "./paseo-template.mjs";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import type { createPreflightAttemptStore, MeasurementTuple, PreflightAttempt, SubmissionIdentity } from "./preflight-attempts.ts";
import { measurementTupleKey } from "./preflight-attempts.ts";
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
		artifact.run.head_sha === origin.tool.sourceSha && artifact.run.head_branch === "main" &&
		Number.isSafeInteger(artifact.run.repository_id) && artifact.run.head_repository_id === artifact.run.repository_id, unknown);
	const workflow = reader.json("actions/workflows/deploy-production.yml");
	const native = reader.json(`actions/runs/${id}/attempts/${origin.attempt}`);
	assert(workflow.path === ".github/workflows/deploy-production.yml" && native.workflow_id === workflow.id &&
		native.id === id && native.run_attempt === Number(origin.attempt) && native.head_sha === origin.tool.sourceSha &&
		native.head_branch === "main" && native.event === "workflow_dispatch", unknown);
	const plan = JSON.parse(artifact.text);
	assert(plan.schemaVersion === 1 && plan.kind === "agent-infra-production-deploy" && plan.phase === "plan" &&
		plan.command === "deploy" && plan.passed === true && plan.run?.id === origin.run &&
		plan.run.attempt === origin.attempt && plan.sourceSha === tuple.appSource &&
		plan.preflightTool?.sourceSha === origin.tool.sourceSha && plan.preflightTool.treeSha === origin.tool.treeSha &&
		plan.preflightTool.protocolVersion === origin.tool.protocolVersion &&
		plan.preflightMeasurementKeys?.includes(measurementTupleKey(tuple)) && typeof plan.approval?.required === "boolean", unknown);
	if (plan.approval.required) {
		assert(origin.approvalRef === `approval-${origin.run}-${origin.attempt}`, unknown);
		const { jobs } = reader.json(`actions/runs/${id}/attempts/${origin.attempt}/jobs`);
		assert(Array.isArray(jobs) && jobs.filter(job => job.name === "Approve").length === 1 &&
			jobs.some(job => job.name === "Approve" && job.status === "completed" && job.conclusion === "success"), unknown);
	} else assert(origin.approvalRef === null, unknown);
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
	checkCutover: (unverified: MeasurementTuple[]) => Promise<boolean>;
}): Promise<BatchResult> {
	const { phase, tuples, store } = input;
	const unverified: MeasurementTuple[] = [];
	let unresolved: BatchResult | undefined;
	let canRecover = false;
	// Decode and validate the whole protected snapshot before reading any original Runtime.
	for (const { tuple, record } of await store.readBatch(tuples)) {
		if (record.status === "legacy-unverified") unverified.push(tuple);
		if (record.status === "legacy-unknown") unresolved ??= phase === "plan" ? "original-unknown" : "legacy-unconfirmed";
		if (record.status !== "existing") continue;
		const { attempt } = record;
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
