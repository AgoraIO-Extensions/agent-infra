import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Agent } from "undici";
import { containerBoundaryAttestationV1 } from "../../apps/platform-worker/src/container-boundary-attestation.ts";
import { createWorkerRuntimeGrantSignerV4 } from "../../apps/platform-worker/src/runtime-grant-signer-v4.ts";
import {
	RuntimeOperationResponseV4Schema,
	RuntimePrivateRelayKeyFieldV1Schema,
	RuntimeSubmitTurnRequestV4Schema,
	runtimeRequestSigningPayloadV4,
} from "../../packages/contracts/src/runtime/index.ts";
import type { createPreflightAttemptStore, MeasurementTuple } from "./preflight-attempts.ts";
import { loadAppSourceModule } from "./app-executor.ts";
import { noteProtectedAdoption, protectedEvidenceFiles, readProductionPreflightProtection } from "./production-template-measurement.ts";
import { privateBytes } from "./private-input.ts";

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
	attemptId: string;
	validationId: string;
};

/** Records the passed attempt by the digests of its candidate and capacity receipts (engineering Spec item 3). */
export async function persistProtectedTemplateSuccess(measurement: ProtectedMeasurement, input: {
	templateId: string; outputDirectory: string;
}) {
	const files = protectedEvidenceFiles(input.templateId);
	const [candidate, capacity] = await Promise.all([files.candidate, files.capacity].map(name =>
		privateBytes(join(input.outputDirectory, name))));
	assert(JSON.parse(candidate!.toString("utf8"))?.executionId === measurement.validationId, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
	await measurement.store.recordTerminal(measurement.tuple, measurement.attemptId, {
		outcome: "passed", candidateSha256: sha256(candidate!), capacitySha256: sha256(capacity!),
	});
}

/** Every observed failure ends the attempt as failed, with the digest of its Runtime terminal evidence when there is one. */
export async function persistProtectedTemplateFailure(measurement: ProtectedMeasurement, input: {
	outputDirectory: string; sourceCommit: string; imageDigest: string;
}) {
	let evidenceSha256: string | undefined;
	try {
		const bytes = await privateBytes(join(input.outputDirectory, "terminal-failure.json"));
		const reported = JSON.parse(bytes.toString("utf8"));
		if (reported?.executionId === measurement.validationId && reported.sourceCommit === input.sourceCommit &&
			reported.imageDigest === input.imageDigest) evidenceSha256 = sha256(bytes);
	} catch { /* The failure happened before the Runtime reported a terminal status. */ }
	await measurement.store.recordTerminal(measurement.tuple, measurement.attemptId,
		{ outcome: "failed", ...(evidenceSha256 && { evidenceSha256 }) });
}

type Forward = { child: Pick<ChildProcess, "exitCode" | "signalCode">; failed: boolean };

export function protectedTemplateLifecycle(measurement: ProtectedMeasurement | undefined, input: {
	name: string; templateId: string; imageDigest: string; sourceCommit: string; outputDirectory: string; identityFile: string;
	publicKey: string;
}) {
	let sent = false;
	let passed = false;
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
		/** Whether this run may already have sent its model request; the runner is not restarted after that. */
		get sent() { return sent; },
		checkReceiver,
		checkSend(podUid: string, readPod: () => unknown, forward: Forward | undefined) {
			sent = true;
			checkReceiver(podUid, readPod, forward);
		},
		async storeSuccess() {
			if (!measurement) return;
			await persistProtectedTemplateSuccess(measurement, input);
			passed = true;
		},
		async storeFailure() {
			if (!measurement) return;
			try {
				await persistProtectedTemplateFailure(measurement, input);
			} catch { /* Without a terminal the attempt stays unknown, and a later run measures it again. */ }
		},
		async storeCleanup() {
			if (passed && measurement) await noteProtectedAdoption(measurement.tuple, measurement.attemptId);
		},
	};
}

// These V4 request schemas reject null before granting access to either operation.
export async function requireProtectedRuntimeV4(origin: string, serviceToken: string) {
	for (const path of ["/internal/runtime/v4/turns", "/internal/runtime/v4/events/read"]) {
		const response = await fetch(new URL(path, origin), {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
			headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
			body: "null",
		});
		assert(response.status === 400 && response.headers.get("content-type")?.includes("application/json"), "PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
		const body = await response.text();
		assert(Buffer.byteLength(body) <= 4096, "PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
		const result = JSON.parse(body);
		assert(result?.schemaVersion === 1 && result.code === "RUNTIME_REQUEST_INVALID", "PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
	}
}

export async function runProtectedTemplateRuntime(input: {
	generatedJob: string;
	privateKey: KeyObject;
	measurement: Pick<ProtectedMeasurement, "validationId">;
	podUid: string;
	conversationId?: string;
	job: RuntimeBinding;
	serviceToken: string;
	relayCredential: string;
	setStage?(stage: string): void;
	startForward(): Promise<void>;
	checkSend(): void;
}) {
	const { generatedJob, measurement, job, privateKey, serviceToken, podUid } = input;
	const signer = createWorkerRuntimeGrantSignerV4({ issuer: job.grantIssuer, workerId: job.workerId, keyId: job.grantKeyId, privateKey });
	// The success window judges a terminal submit response by its arrival.
	let submitReceivedAt: number | undefined;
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
		// The runner's terminal deadline bounds the submit; its response may first report a terminal after the success window.
		async submit(message, signal) {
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
			input.setStage?.("runtime-submit");
			input.checkSend();
			// Undici's default 300 s header and body timeouts end a request before the terminal deadline; only the signal ends this one.
			const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
			try {
				const response = await fetch(new URL("/internal/runtime/v4/turns", job.runtimeBaseUrl), {
					method: "POST", redirect: "error", signal, dispatcher,
					headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
					body: JSON.stringify({ businessRequest: request, privateKeyField }),
				});
				assert(response.ok && response.headers.get("content-type")?.includes("application/json"), "PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED");
				const text = await response.text();
				submitReceivedAt = Date.now();
				assert(Buffer.byteLength(text) <= 2 * 1024 * 1024, "PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED");
				const accepted = RuntimeOperationResponseV4Schema.parse(JSON.parse(text));
				assert(accepted.operationId === request.executionId && accepted.result.outcome === "accepted", "PREFLIGHT_RUNTIME_SUBMIT_UNCONFIRMED");
				return accepted;
			} finally {
				await dispatcher.destroy();
			}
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
	// Spec §10.3 「源码传输」: only these App source modules render and validate; none falls back to this tool's copy.
	const [app, validation] = await Promise.all([
		loadAppSourceModule(appDirectory, "deploy/ack/template-model-preflight.mjs",
			["validateTemplatePreflightJob", "prepareDeployedTemplatePreflightJob", "renderTemplatePreflightPod"],
			"PREFLIGHT_PROTECTED_APP_UNSUPPORTED"),
		loadAppSourceModule(appDirectory, "deploy/ack/template-validation.mjs", ["templatePreflightValidationReceipt"],
			"PREFLIGHT_PROTECTED_APP_UNSUPPORTED"),
	]);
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
