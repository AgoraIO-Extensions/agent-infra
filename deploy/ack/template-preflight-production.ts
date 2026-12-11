import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Agent } from "undici";
import { requestDigest } from "../../packages/agent-runtime/dist/index.mjs";
import { containerBoundaryAttestationV1 } from "../../apps/platform-worker/src/container-boundary-attestation.ts";
import { createWorkerRuntimeGrantSignerV4 } from "../../apps/platform-worker/src/runtime-grant-signer-v4.ts";
import {
	RuntimeOperationResponseV4Schema,
	RuntimePrivateRelayKeyFieldV1Schema,
	RuntimeSubmitTurnRequestV4Schema,
	runtimeOperationDigestInputV4,
	runtimeRequestSigningPayloadV4,
} from "../../packages/contracts/src/runtime/index.ts";
import type { createPreflightAttemptStore, MeasurementTuple, PreflightSuccessWitness } from "./preflight-attempts.ts";
import { noteProtectedAdoption, preflightRuntimePodHash, protectedEvidenceFiles, readProductionPreflightProtection } from "./production-template-measurement.ts";
import { privateBytes } from "./private-input.ts";
import { requireProtectedCapacity, type TemplateCapacity } from "./template-preflight-capacity.ts";
import { createProtectedPreflightSubmit, requireForeignRuntimeGrantDenied, requireProtectedRuntimeV4 } from "./template-preflight-submit.ts";

export function createProductionPreflightSigningKey() {
	return generateKeyPairSync("ed25519").privateKey;
}

export const sha256 = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");

type RuntimeBinding = {
	agentId: string;
	grantIssuer: string;
	grantKeyId: string;
	modelOptionId: string;
	reasoningLevel: string;
	runtimeBaseUrl: string;
	workerId: string;
};

type ProtectedMeasurement = {
	store: ReturnType<typeof createPreflightAttemptStore>;
	tuple: MeasurementTuple;
	reservationRef: string;
	validationId: string;
};

async function currentSubmission(measurement: ProtectedMeasurement) {
	const current = await measurement.store.read(measurement.tuple);
	const original = current.status === "existing" ? current.attempt : undefined;
	assert(original?.reservationRef === measurement.reservationRef &&
		original.submission?.actual.operationId === measurement.validationId, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
	return original.submission;
}

export async function persistProtectedTemplateSuccess(measurement: ProtectedMeasurement, input: {
	templateId: string; outputDirectory: string; podUid: string;
}) {
	const original = await currentSubmission(measurement);
	assert(original.actual.podUid === input.podUid, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
	const files = protectedEvidenceFiles(input.templateId);
	const evidence = await Promise.all(Object.keys(files).map(async (key) => [
		key, (await privateBytes(join(input.outputDirectory, files[key as keyof typeof files]))).toString("base64"),
	]));
	const { store, tuple } = measurement;
	const parts = Object.fromEntries(evidence);
	await store.recordEvidence(tuple, original.ref, {
		candidate: parts.candidate, model: parts.model, validation: parts.validation,
		capacity: parts.capacity, ownership: parts.ownership,
	});
	return original.ref;
}

export async function persistProtectedTemplateFailure(measurement: ProtectedMeasurement, input: {
	outputDirectory: string; sourceCommit: string; imageDigest: string;
}) {
	const bytes = await privateBytes(join(input.outputDirectory, "terminal-failure.json"));
	const reported = JSON.parse(bytes.toString("utf8"));
	const original = await currentSubmission(measurement);
	const status = reported.submitStatus;
	// A Runtime `unknown` or a completion after the success window is still a measurement that did not pass.
	const terminal = status === "failed" || status === "cancelled" || status === "unknown" ||
		(status === "completed" && reported.overWindow === true);
	assert(original.accepted && reported.executionId === measurement.validationId &&
		reported.podUid === original.actual.podUid && reported.sourceCommit === input.sourceCommit &&
		reported.imageDigest === input.imageDigest && reported.hostSessionRef === original.accepted.hostSessionRef &&
		terminal, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
	await measurement.store.recordFailureEvidence(measurement.tuple, original.ref, bytes.toString("base64"),
		status === "cancelled" ? "cancelled" : "failed");
}

export async function persistProtectedTemplatePreSendFailure(measurement: ProtectedMeasurement, name: string) {
	const { store, tuple, reservationRef } = measurement;
	const state = await store.read(tuple);
	const original = state.status === "existing" ? state.attempt : undefined;
	// The only sender has finished and no successful send transition was recorded.
	if (original?.reservationRef === reservationRef && !original.submission &&
		(!original.receiverProbe || original.receiverProbe.denialSha256)) {
		await store.recordPreSubmitFailure(tuple, reservationRef, {
			authorityRef: "protected-sender-closed", evidenceSha256: sha256(JSON.stringify([reservationRef, name, "no-send-transition"])),
		});
		return true;
	}
	return false;
}

export async function persistProtectedTemplateCleanup(measurement: ProtectedMeasurement, ref: string, identityFile: string) {
	const { store, tuple } = measurement;
	await store.recordCleanupEvidence(tuple, ref, (await privateBytes(identityFile)).toString("base64"));
	await noteProtectedAdoption(tuple, ref);
}

type Forward = { child: Pick<ChildProcess, "exitCode" | "signalCode">; failed: boolean };

export function protectedTemplateLifecycle(measurement: ProtectedMeasurement, input: {
	name: string; templateId: string; imageDigest: string; sourceCommit: string; outputDirectory: string; identityFile: string;
	publicKey: string;
}) {
	let preserve = false;
	let successfulRef: string | undefined;
	const checkReceiver = (podUid: string, readPod: () => unknown, forward: Forward | undefined) => {
		const observed = readPod() as { metadata?: { uid?: string; deletionTimestamp?: string };
			spec?: { containers?: { name: string; env?: { name: string; value?: string; valueFrom?: unknown }[] }[] } };
		const runtime = observed?.spec?.containers?.find(container => container.name === "runtime");
		const keys = runtime?.env?.filter(row => row.name === "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY");
		assert(observed?.metadata?.uid === podUid && !observed.metadata.deletionTimestamp && forward && !forward.failed &&
			forward.child.exitCode === null && forward.child.signalCode === null && keys?.length === 1 &&
			keys[0]?.value === input.publicKey && !keys[0].valueFrom, "PREFLIGHT_POD_IDENTITY_DRIFT");
	};
	return {
		get preserveOriginal() { return preserve; },
		preserveOriginalReceiver() { preserve = true; },
		checkReceiver,
		checkSend(podUid: string, readPod: () => unknown, forward: Forward | undefined) {
			// The one-time CAS transition already exists. Keep the original even if this recheck fails.
			preserve = true;
			checkReceiver(podUid, readPod, forward);
		},
		async storeSuccess(podUid: string) {
			successfulRef = await persistProtectedTemplateSuccess(measurement, { ...input, podUid });
			preserve = false;
		},
		async storeFailure() {
			try {
				if (preserve) {
					if (await persistProtectedTemplatePreSendFailure(measurement, input.name)) {
						preserve = false;
						return;
					}
					await persistProtectedTemplateFailure(measurement, input);
					preserve = false;
				} else await persistProtectedTemplatePreSendFailure(measurement, input.name);
			} catch { /* Unknown evidence leaves the original reservation and its resources in place. */ }
		},
		async storeCleanup() {
			if (successfulRef) await persistProtectedTemplateCleanup(measurement, successfulRef, input.identityFile);
		},
	};
}

export async function prepareProtectedSuccessWitness(input: {
	job: { configurationRevision: string; modelId: string; modelOptionId: string; reasoningLevel: string; runtimeConfigVersion: string };
	runtimeModuleSha256: string;
	pod: Parameters<typeof preflightRuntimePodHash>[0];
	capacity: TemplateCapacity;
	capacityLayoutSha256: string;
	identityFile: string;
}): Promise<Omit<PreflightSuccessWitness, "submittedAt">> {
	const { configurationRevision, modelId, modelOptionId, reasoningLevel, runtimeConfigVersion } = input.job;
	requireProtectedCapacity(input.capacity);
	assert(/^[a-f0-9]{64}$/u.test(input.capacityLayoutSha256), "PREFLIGHT_TERMINAL_CAPACITY_DRIFT");
	return {
		configurationRevision, modelId, modelOptionId, reasoningLevel, runtimeConfigVersion,
		runtimeModuleSha256: input.runtimeModuleSha256, podSha256: preflightRuntimePodHash(input.pod),
		capacityLayoutSha256: input.capacityLayoutSha256,
		capacity: Buffer.from(JSON.stringify(input.capacity)).toString("base64"),
		ownership: (await privateBytes(input.identityFile)).toString("base64"),
	};
}

export async function runProtectedTemplateRuntime(input: {
	generatedJob: string;
	privateKey: KeyObject;
	measurement: ProtectedMeasurement;
	podUid: string;
	podName: string;
	conversationId?: string;
	authorizationSha256: string;
	success?: Omit<PreflightSuccessWitness, "submittedAt">;
	job: RuntimeBinding;
	serviceToken: string;
	relayCredential: string;
	setStage?(stage: string): void;
	startForward(): Promise<void>;
	preserveOriginalReceiver(): void;
	checkReceiver(): void;
	checkSend(): void;
}) {
	const { generatedJob, measurement, job, privateKey, serviceToken, podUid, podName } = input;
	const signer = createWorkerRuntimeGrantSignerV4({ issuer: job.grantIssuer, workerId: job.workerId, keyId: job.grantKeyId, privateKey });
	// The success window judges a terminal submit response by its arrival, before the acceptance CAS write.
	let submitReceivedAt: number | undefined;
	// The runner's terminal deadline bounds the submit; its response may first report a terminal after the success window.
	let submitSignal: AbortSignal | undefined;
	const submit = createProtectedPreflightSubmit({
		...measurement, podUid, podName,
		async send(body: unknown) {
			input.checkSend();
			assert(submitSignal, "PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED");
			// Undici's default 300 s header and body timeouts end a request before the terminal deadline; only the signal ends this one.
			const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
			try {
				const response = await fetch(new URL("/internal/runtime/v4/turns", job.runtimeBaseUrl), {
					method: "POST", redirect: "error", signal: submitSignal, dispatcher,
					headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
					body: JSON.stringify(body),
				});
				assert(response.ok && response.headers.get("content-type")?.includes("application/json"), "PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED");
				const text = await response.text();
				submitReceivedAt = Date.now();
				assert(Buffer.byteLength(text) <= 2 * 1024 * 1024, "PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED");
				return RuntimeOperationResponseV4Schema.parse(JSON.parse(text));
			} finally {
				await dispatcher.destroy();
			}
		},
		readAcceptance(response, operationId) {
			assert(response.operationId === operationId && response.result.outcome === "accepted", "PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED");
			return { hostSessionRef: response.hostSessionRef, evidence: JSON.stringify(response) };
		},
	});
	const { runTemplatePreflightRuntime } = await import("./template-model-preflight-runner.mts");
	await runTemplatePreflightRuntime(generatedJob, false, {
		signingKey: privateKey,
		setStage: input.setStage,
		submitReceivedAt: () => submitReceivedAt,
		async startForward(uid) {
			assert(uid === podUid, "PREFLIGHT_POD_IDENTITY_DRIFT");
			await input.startForward();
			await requireProtectedRuntimeV4(job.runtimeBaseUrl, serviceToken);
		},
		async submit(message, signal) {
			submitSignal = signal;
			const request = RuntimeSubmitTurnRequestV4Schema.parse(message);
			const { schemaVersion: _version, input: _input, selection: _selection, grant, ...context } = request;
			const claims = signer.verify(grant);
			assert(request.executionId === measurement.validationId && request.operation.id === request.executionId &&
				request.hostSessionRef === null && request.sessionGeneration === 1 && !request.workspaceCheckpoint &&
				request.agentId === job.agentId && request.executionSource === "eval" && request.principal.kind === "application" &&
				request.channelId === "isolated-template-validation" &&
				(input.conversationId === undefined || request.conversationId === input.conversationId) &&
				request.selection.modelOptionId === job.modelOptionId && request.selection.reasoningLevel === job.reasoningLevel &&
				claims.requestDigest === sha256(runtimeRequestSigningPayloadV4(request)), "PREFLIGHT_PROTECTED_REQUEST_DRIFT");
			const privateKeyField = RuntimePrivateRelayKeyFieldV1Schema.parse({
				schemaVersion: 1, context: { ...context, grantId: claims.grantId, requestDigest: claims.requestDigest },
				keyDelivery: { relayKey: input.relayCredential },
			});
			const foreign = createWorkerRuntimeGrantSignerV4({ issuer: job.grantIssuer, workerId: job.workerId,
				keyId: job.grantKeyId, privateKey: createProductionPreflightSigningKey() });
			const deniedId = `preflight-foreign-${randomUUID()}`;
			const deniedRequest = RuntimeSubmitTurnRequestV4Schema.parse({ ...request, requestId: randomUUID(), traceId: randomUUID(),
				executionId: deniedId, turnId: `preflight-probe-${randomUUID()}`, operation: { ...request.operation, id: deniedId } });
			const deniedGrant = foreign.sign(deniedRequest, `preflight-probe-${randomUUID()}`);
			const deniedClaims = foreign.verify(deniedGrant);
			const deniedBody = { businessRequest: { ...deniedRequest, grant: deniedGrant },
				privateKeyField: RuntimePrivateRelayKeyFieldV1Schema.parse({
					...privateKeyField, context: { ...privateKeyField.context,
						requestId: deniedRequest.requestId, traceId: deniedRequest.traceId,
						executionId: deniedId, turnId: deniedRequest.turnId, operation: deniedRequest.operation,
						grantId: deniedClaims.grantId, requestDigest: deniedClaims.requestDigest },
					keyDelivery: { relayKey: `isolated-denial-test-${randomUUID()}` },
				}) };
			input.setStage?.("runtime-receiver-probe");
			input.checkReceiver();
			input.preserveOriginalReceiver();
			const { store, tuple, reservationRef } = measurement;
			await store.registerReceiverProbe(tuple, reservationRef, {
				podUid, podName, operationId: deniedId, validationSessionId: deniedRequest.conversationId, requestDigest: deniedClaims.requestDigest,
				recovery: {
					runtimeOperationDigest: requestDigest(runtimeOperationDigestInputV4(deniedBody.businessRequest)),
					authorizationSha256: input.authorizationSha256, principalId: request.principal.id, agentId: deniedRequest.agentId,
					turnId: deniedRequest.turnId, generation: deniedRequest.sessionGeneration, authorizationRecordId: deniedClaims.authorizationRecordId,
				},
			});
			const denialSha256 = await requireForeignRuntimeGrantDenied(job.runtimeBaseUrl, serviceToken, deniedBody);
			input.checkReceiver();
			await store.recordReceiverDenial(tuple, reservationRef, deniedId, denialSha256);
			input.setStage?.("runtime-submit");
			return submit({
				operationId: request.executionId, requestDigest: claims.requestDigest, validationSessionId: request.conversationId,
				probeOperationId: deniedId,
				recovery: {
					runtimeOperationDigest: requestDigest(runtimeOperationDigestInputV4(request)),
					authorizationSha256: input.authorizationSha256,
					principalId: request.principal.id, agentId: request.agentId, turnId: request.turnId, generation: request.sessionGeneration,
					authorizationRecordId: claims.authorizationRecordId,
					...(input.success && { success: { ...input.success, submittedAt: Date.now() } }),
				},
				body: { businessRequest: request, privateKeyField },
			});
		},
	});
}

type TemplateRenderer = typeof import("./template-model-preflight.mjs").renderTemplatePreflightPod;

export async function runProtectedDeployedTemplate(input: { job: Record<string, unknown>; compute?: { agent: "eci" | "acs" } }, local: {
	validate(job: unknown): unknown;
	prepare(input: unknown): { job: unknown };
	render: TemplateRenderer;
	execute(job: unknown, agentCompute: "eci" | "acs" | undefined, app: {
		render: TemplateRenderer;
		validationReceipt(input: unknown): unknown;
	}): Promise<unknown>;
}) {
	const { proof, appDirectory } = await readProductionPreflightProtection();
	const toolDirectory = await realpath(fileURLToPath(new URL("../..", import.meta.url)));
	const git = (directory: string, args: string[]) => execFileSync("git", ["--no-replace-objects", "-C", directory, ...args], {
		encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	assert(toolDirectory === await realpath(process.env.GITHUB_WORKSPACE ?? "") &&
		git(toolDirectory, ["write-tree"]) === proof.tool.treeSha, "PREFLIGHT_PROTECTED_TOOL_DRIFT");
	git(toolDirectory, ["diff-files", "--quiet", "--"]);
	assert(await realpath(appDirectory) === await realpath(process.env.AGENT_INFRA_SOURCE_WORKTREE ?? "") &&
		git(appDirectory, ["rev-parse", "HEAD"]) === proof.sourceCommit, "PREFLIGHT_PROTECTED_APP_DRIFT");
	git(appDirectory, ["diff", "--quiet", "HEAD", "--"]);

	const { job: requestedJob, ...candidate } = input;
	assert(requestedJob?.namespace === "agent-infra" && requestedJob.sourceCommit === proof.sourceCommit &&
		requestedJob.worktree === appDirectory && requestedJob.kubeconfig === process.env.KUBECONFIG &&
		requestedJob.relayKeyFile === process.env.AGENT_INFRA_RELAY_KEY_FILE,
		"PREFLIGHT_PROTECTED_APP_DRIFT");
	const [app, validation] = await Promise.all([
		import(pathToFileURL(join(appDirectory, "deploy/ack/template-model-preflight.mjs")).href),
		import(pathToFileURL(join(appDirectory, "deploy/ack/template-validation.mjs")).href),
	]);
	assert([app.validateTemplatePreflightJob, app.prepareDeployedTemplatePreflightJob,
		app.renderTemplatePreflightPod, validation.templatePreflightValidationReceipt].every(fn => typeof fn === "function"),
		"PREFLIGHT_PROTECTED_APP_UNSUPPORTED");
	// The agent-bound verifier shipped with the scope change. Read the selected App's tracked source,
	// so an ignored build artifact cannot select a different contract for the immutable App.
	const boundaryAdmission = "packages/agent-runtime/src/codex-container-boundary.ts";
	const agentBoundScope = git(appDirectory, ["ls-tree", "--name-only", proof.sourceCommit, "--", boundaryAdmission]) === boundaryAdmission;
	if (agentBoundScope) {
		const runtime = await import(pathToFileURL(join(appDirectory, boundaryAdmission)).href);
		assert(typeof runtime.verifyCodexContainerBoundaryAdmissionV1 === "function", "PREFLIGHT_PROTECTED_APP_UNSUPPORTED");
	}
	const planned = candidate.compute === undefined ? { job: app.validateTemplatePreflightJob(requestedJob) } :
		app.prepareDeployedTemplatePreflightJob({ job: requestedJob, ...candidate });
	const checked = candidate.compute === undefined ? { job: local.validate(requestedJob) } :
		local.prepare({ job: requestedJob, ...candidate });
	assert(isDeepStrictEqual(planned, checked), "PREFLIGHT_PROTECTED_APP_DRIFT");
	return local.execute(planned.job, candidate.compute?.agent, {
		render(inputs) {
			const expected = local.render(inputs);
			const scope = expected.pod.spec.containers[0].env.find((entry: { name: string }) =>
				entry.name === "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE");
			if (scope && !agentBoundScope) {
				scope.value = expected.pod.metadata.name;
				expected.attestation = containerBoundaryAttestationV1(inputs.serviceToken, scope.value);
			}
			const rendered = app.renderTemplatePreflightPod(inputs);
			assert(isDeepStrictEqual(rendered, expected), "PREFLIGHT_PROTECTED_APP_DRIFT");
			return rendered;
		},
		validationReceipt: validation.templatePreflightValidationReceipt,
	});
}
