import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { paseoTemplateBinding } from "./paseo-template.mjs";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import type { MeasurementTuple, PreflightAttempt, SubmissionIdentity } from "./preflight-attempts.ts";
import { measurementTupleKey } from "./preflight-attempts.ts";
import { protectedRuntimeAuthorization } from "./production-template-measurement.ts";

type OriginalObservation = { hostSessionRef: string; status: "running" | "completed" | "failed" | "cancelled" };
const unknown = "PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED";
const identifier = /^[A-Za-z0-9][-A-Za-z0-9._:]{0,127}$/u;

// Execute this projection inside the original verified runtime container. Never copy its journal.
const readHostOperation = String.raw`
	const fs = require("node:fs");
	const input = JSON.parse(process.argv[1]);
	function boundedJson(file) {
		if (fs.realpathSync(file) !== file) process.exit(2);
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.size > 4 * 1024 * 1024) process.exit(2);
			const observed = Buffer.alloc(stat.size + 1);
			const size = fs.readSync(fd, observed, 0, observed.length, 0);
			if (size !== stat.size) process.exit(2);
			return JSON.parse(observed.subarray(0, size));
		} finally { fs.closeSync(fd); }
	}
	const state = boundedJson(input.directory + "/host.json");
	if (state.schemaVersion !== 1 || !state.sessions || typeof state.sessions !== "object") process.exit(2);
	const matches = Object.entries(state.sessions).filter(([, session]) => Object.hasOwn(session.operations ?? {}, input.operationId));
	if (matches.length !== 1) process.exit(2);
	const [ref, session] = matches[0];
	const operation = session.operations[input.operationId];
	const authority = session.executionAuthorities?.[input.operationId];
	if (ref !== session.hostSessionRef || (input.hostSessionRef !== null && ref !== input.hostSessionRef) ||
		session.agentId !== input.agentId || session.conversationId !== input.sessionId || session.sessionGeneration !== input.generation ||
		operation.operationId !== input.operationId || operation.executionId !== input.operationId || operation.turnId !== input.turnId ||
		operation.kind !== "submit-turn" || operation.deliveryFence !== 1 || operation.requestDigest !== input.operationDigest ||
		authority?.workerId !== "ack-template-validator" || authority.authorizationRecordId !== input.authorizationRecordId ||
		authority.executionDeliveryFence !== 1 || (authority.control && authority.control.reason !== "stop") ||
		operation.state !== "resolved" || operation.result?.outcome !== "accepted" ||
		!["running", "completed", "failed", "cancelled"].includes(operation.result.status)) process.exit(2);
	let status = operation.result.status;
	if (status === "running" && input.sdkJournal) {
		const original = /^paseo:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(session.nativeSessionRef);
		if (original) {
			const leaf = input.directory + "/" + input.sdkJournal + "/" + original[1] + "/state.json";
			const observed = boundedJson(leaf);
			if (observed.binding?.ref !== original[1] || observed.nativeId !== session.nativeSessionRef ||
				observed.binding.agentId !== input.agentId || observed.binding.conversationId !== input.sessionId ||
				observed.binding.sessionGeneration !== input.generation || !Array.isArray(observed.turns)) process.exit(2);
			const turns = observed.turns.filter(turn => turn.executionId === input.operationId);
			if (turns.length !== 1 || turns[0].turnId !== input.turnId || turns[0].configVersion !== input.runtimeConfigVersion) process.exit(2);
			if (["completed", "failed", "cancelled"].includes(turns[0].status)) status = turns[0].status;
		}
	}
	process.stdout.write(JSON.stringify({ hostSessionRef: ref, status }));
`;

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

type Run = (args: string[]) => string;

function checkPod(kubectl: Run, tuple: MeasurementTuple, actual: SubmissionIdentity) {
	const { podName } = actual;
	const pod = JSON.parse(kubectl(["get", "pod", podName!, "-o", "json"]));
	const runtime = pod.spec?.containers?.find((item: { name: string }) => item.name === "runtime");
	const running = pod.status?.containerStatuses?.find((item: { name: string }) => item.name === "runtime");
	const labels = pod.metadata?.labels;
	assert(pod.metadata?.uid === actual.podUid && pod.metadata.name === podName &&
		pod.metadata.namespace === "agent-infra" && !pod.metadata.deletionTimestamp &&
		labels?.["agent-infra.validation-source"] === tuple.appSource && labels["agent-infra.validation-scope"] === "isolated-template-real-model" &&
		runtime?.image?.endsWith(`@${tuple.imageDigest}`) && running?.ready === true && running.restartCount === 0, unknown);
	const effectiveImage = running.imageID?.match(/sha256:[a-f0-9]{64}$/u)?.[0];
	assert(effectiveImage === tuple.imageDigest, unknown);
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
	const secretUid = kubectl(["get", "secret", podName!, "-o", "jsonpath={.metadata.uid}"]).trim();
	const directory = value("AGENT_INFRA_RUNTIME_DATA_DIR");
	const configuration = value("AGENT_INFRA_RUNTIME_MODEL_CONFIG");
	assert(protectedRuntimeAuthorization({
		podUid: actual.podUid, podName: podName!, secretUid, dataDirectory: directory,
		publicKey: value("AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY"), configuration,
	}) === actual.recovery!.authorizationSha256, unknown);
	const runtimeConfigVersion = JSON.parse(configuration).configVersion;
	assert(typeof runtimeConfigVersion === "string" && runtimeConfigVersion.length > 0, unknown);
	return { directory, runtimeConfigVersion };
}

export function observeOriginalMeasurement(
	reader: ReturnType<typeof previewArtifactReader>, kubectl: Run, tuple: MeasurementTuple, attempt: PreflightAttempt,
): OriginalObservation {
	const submission = attempt.submission;
	assert(submission?.actual.recovery && submission.actual.podName, unknown);
	requireOriginalPlan(reader, tuple, attempt);
	const { actual } = submission;
	const { podName, operationId, validationSessionId, recovery } = actual;
	assert(kubectl(["auth", "can-i", "get", `pods/${podName}`]).trim() === "yes" &&
		kubectl(["auth", "can-i", "create", `pods/${podName}`, "--subresource=exec"]).trim() === "yes", unknown);
	const { directory, runtimeConfigVersion } = checkPod(kubectl, tuple, actual);
	const transport = tuple.transport === "paseo-sdk-pod" ? paseoTemplateBinding(tuple.templateId, tuple.transport) : undefined;
	const sdkJournal = transport?.journalDirectory;
	assert(sdkJournal === undefined || /^[a-z][a-z0-9-]{0,63}$/u.test(sdkJournal), unknown);
	const observed = JSON.parse(kubectl(["exec", podName!, "-c", "runtime", "--", "node", "-e", readHostOperation, JSON.stringify({
		directory, runtimeConfigVersion, sdkJournal, operationId, sessionId: validationSessionId,
		hostSessionRef: submission.accepted?.hostSessionRef ?? null,
		agentId: recovery!.agentId, turnId: recovery!.turnId, generation: recovery!.generation,
		operationDigest: recovery!.runtimeOperationDigest, authorizationRecordId: recovery!.authorizationRecordId,
	})]));
	assert(checkPod(kubectl, tuple, actual).directory === directory && identifier.test(observed?.hostSessionRef) &&
		(!submission.accepted || observed.hostSessionRef === submission.accepted.hostSessionRef) &&
		["running", "completed", "failed", "cancelled"].includes(observed.status) && Object.keys(observed).length === 2, unknown);
	return observed;
}

export function originalObservationDigest(value: OriginalObservation, actual: SubmissionIdentity) {
	return createHash("sha256").update(JSON.stringify([actual.podUid, actual.operationId,
		actual.requestDigest, actual.recovery?.runtimeOperationDigest, value.hostSessionRef, value.status])).digest("hex");
}

const cleanupResources = { Pod: "pods", Secret: "secrets", PersistentVolumeClaim: "persistentvolumeclaims",
	NetworkPolicy: "networkpolicies", ServiceAccount: "serviceaccounts" } as const;

/** Reconstitute the original cleanup receipt only when its complete CAS evidence survived and the original resources are gone. */
export function observeOriginalCleanup(
	reader: ReturnType<typeof previewArtifactReader>, kubectl: Run, tuple: MeasurementTuple, attempt: PreflightAttempt,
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
		const plural = cleanupResources[item.kind as keyof typeof cleanupResources];
		const namedResource = `${plural}/${item.name}`;
		assert(kubectl(["auth", "can-i", "get", namedResource]).trim() === "yes", unknown);
		if (kubectl(["get", plural, item.name, "--ignore-not-found", "-o", "jsonpath={.metadata.uid}"]).trim()) return undefined;
		item.state = "absent";
	}
	assert(seen.has("Pod") && seen.has("Secret"), unknown);
	return Buffer.from(JSON.stringify(journal)).toString("base64");
}
