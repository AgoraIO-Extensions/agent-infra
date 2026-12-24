// Local, ignored acceptance tooling. This does not start/stop containers, edit
// Platform data, register templates, or publish releases. Run only against a
// separately started, explicitly owned template-model validation container.
import { paseoTemplateBinding, paseoTemplateEvidence } from "./paseo-template.mjs";
import { createHash, createPrivateKey, createPublicKey, randomUUID, type KeyObject } from "node:crypto";
import type { InitialAttempt, ReadInitialHost } from "./preview-initial-journal.ts";
import type { initialHostIntent, InitialPurpose } from "./template-model-egress.ts";
import { privateBytesSync } from "./private-input.ts";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { writeSync } from "node:fs";
import { readFile, mkdir, open, writeFile, lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { CODEX_SESSION_EXECUTOR_BINDING_ENV, parseCodexSessionExecutorBindingV1 } from "../../packages/agent-runtime/src/codex-session-executor-binding.ts";
import * as contracts from "../../packages/contracts/src/runtime/index.ts";
import {createWorkerRuntimeGrantSignerV4} from "../../apps/platform-worker/src/runtime-grant-signer-v4.ts";
import { templatePreflightExpectedReply } from "./production-template-measurement.ts";
import { createTemplateExecutionRenewal } from "./template-execution-renewal.mts";
import { assertTemplatePreflightPlacement, observedPreflightComputeInstance, observedTrialEciInstance, readTemplateServiceToken } from "./template-model-preflight.mjs";
import { workloadControlResourcesEqualV1, withoutAcsStorageDefaultV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";

import { PreviewTerminalEvidenceError, previewPreflightFailure, qualificationFailure } from "./template-preflight-failure-codes.mjs";
import { sdkContainerResourcesMatch } from "./template-capacity-policy.ts";
import { isolatedCodexMirrorReference } from "./active-codex-trial.ts";
import { recoveryNamespace } from "./isolated-recovery-candidate.ts";
import { mirrorQualificationReadbackMatches } from "./isolated-recovery-qualification.ts";
let stage = "configuration";
let lastHttpStatus: number | undefined;
let lastProtocolCode: string | undefined;
const fail = () => { throw new Error("TEMPLATE_REAL_MODEL_PREFLIGHT_REJECTED"); };
/** A turn passes only when it completes within this window. */
export const templateTurnSuccessWindowMs = 120_000;
/**
 * After the window a protected sender keeps its authority and reads until the Runtime reports a terminal status
 * (engineering Spec 「受保护生产预检的测量提交与恢复」 item 3). The approved model relay waits up to 600 s for a model response; one more minute covers the
 * Runtime recording the failure.
 */
export const templateTurnTerminalWaitMs = 660_000;
/** The model dependency cause of a recorded terminal failure, or undefined when the model dependency is not the cause. */
function modelDependencyCause(reported: {
	modelFailureCode?: unknown; modelUnknown?: unknown; overWindow?: unknown; runtimeErrorCode?: unknown;
}) {
	if (reported.modelFailureCode === "dependency_unavailable" || reported.modelUnknown === true) return "dependency-unavailable" as const;
	if (reported.overWindow === true && reported.modelFailureCode === undefined &&
		(reported.runtimeErrorCode === undefined || reported.runtimeErrorCode === "RUNTIME_DEPENDENCY_UNAVAILABLE")) return "over-window" as const;
}
/** Names a recorded terminal failure whose cause a rerun may clear; other failures keep the generic rejection. */
function failRecorded(recorded: Parameters<typeof modelDependencyCause>[0]): never {
	const cause = modelDependencyCause(recorded);
	if (cause === "dependency-unavailable") throw new Error("TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE");
	if (cause === "over-window") throw new Error("TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW");
	fail();
}
class ReplayIntegrityError extends Error {}
type TerminalEvidenceKind = ConstructorParameters<typeof PreviewTerminalEvidenceError>[0];
function rejectEvidence(kind: TerminalEvidenceKind): never {
	if (previewDiagnostics) throw new PreviewTerminalEvidenceError(kind);
	return fail();
}
async function withEvidenceDiagnostic<T>(kind: TerminalEvidenceKind, operation: () => T | Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (!previewDiagnostics || error instanceof PreviewTerminalEvidenceError) throw error;
		return rejectEvidence(kind);
	}
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
async function privateFile(path: string) {
	if (!isAbsolute(path)) fail();
	const stat = await lstat(path);
	if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
		stat.uid !== process.getuid?.()) fail();
	return readFile(path, "utf8");
}
type ProtectedRun = {
	signingKey: KeyObject;
	setStage?(stage: string): void;
	startForward(podUid: string): Promise<void>;
	/** The signal ends the submit at the terminal deadline; a terminal may first arrive in a late submit response. */
	submit(request: contracts.RuntimeSubmitTurnRequestV4, signal: AbortSignal): Promise<unknown>;
	/** When the submit response arrived, before the tool stored its acceptance. */
	submitReceivedAt?(): number | undefined;
};

// Keep the original V4 request and private intent identical for the preflight
// Host and ordinary validation. Neither a V1 wrapper nor a readback changes V4.
export function templatePreflightTurn(agentId: string, id: string, conversationId?: string) {
	return {
		requestId: randomUUID(), traceId: randomUUID(),
		principal: { kind: "application", id: `isolated-validation-${randomUUID()}` },
		executionSource: "eval", channelId: "isolated-template-validation",
		agentId, conversationId: conversationId ?? `validation-conversation-${randomUUID()}`,
		executionId: id, turnId: `validation-turn-${randomUUID()}`,
		sessionGeneration: 1, hostSessionRef: null,
		operation: { kind: "execution", id, deliveryFence: 1, executionDeliveryFence: 1 },
		keyBinding: { purpose: "agent-default", subjectId: agentId,
			ciphertextRef: `validation-key-${randomUUID()}`, version: 1 },
	} as const;
}

export function templatePreflightRequest(frozen: ReturnType<typeof templatePreflightTurn>,
	job: { modelOptionId: string; reasoningLevel: string }) {
	return contracts.RuntimeSubmitTurnRequestV4Schema.parse({
		schemaVersion: 4, ...frozen,
		input: { text: `Reply with the single word ${templatePreflightExpectedReply}. Do not use tools.`, attachments: [] },
		selection: { schemaVersion: 1, modelOptionId: job.modelOptionId, reasoningLevel: job.reasoningLevel },
		grant: { schemaVersion: 4, format: "runtime-execution-jws", token: "unsigned.unsigned.unsigned" },
	});
}

type SubmitIdentity = {
	sourceCommit: string; imageDigest: string; frozen: ReturnType<typeof templatePreflightTurn>;
	authorizationRecordId: string; submittedAt: number;
};
type IntentJob = {
	outputDirectory: string; configurationRevision: string; namespace: string; templateId: string;
	initialRelay?: import("./template-model-egress.ts").InitialRelay;
	initialMeasurement?: import("./preview-initial-measurement.ts").InitialMeasurement;
	initialContainerId?: string; networkPolicyUidSha256?: string; networkPolicySpecSha256?: string;
};

export async function persistTemplateSubmitIntent(job: IntentJob, original: SubmitIdentity, podUid: string,
	claims: { grantId: string; requestDigest: string }) {
	const { outputDirectory: directory, configurationRevision, namespace, initialRelay, initialMeasurement, templateId,
		initialContainerId, networkPolicyUidSha256, networkPolicySpecSha256 } = job;
	const { sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt } = original;
	if (initialRelay && (!initialMeasurement || !initialContainerId || !networkPolicyUidSha256 || !networkPolicySpecSha256)) fail();
	const intent = {
		sourceCommit, imageDigest, frozen, authorizationRecordId, submittedAt, configurationRevision, namespace,
		podUid, grantId: claims.grantId, requestDigest: claims.requestDigest,
		...(initialRelay && { initialRelay, initialMeasurement, templateId, containerSha256: hash(initialContainerId!),
			networkPolicyUidSha256, networkPolicySpecSha256 }),
	};
	const bytes = JSON.stringify(intent) + "\n";
	await writeFile(join(directory, "submit-intent.json"), bytes, {
		flag: "wx", mode: 0o600, flush: true,
	});
	const handle = await open(directory, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
	return hash(bytes);
}

// These facts exist only in the original live exchange. Never read them from
// a Job, replay, Pod, or checkpoint. The fixed sender cannot supply them.
type InitialExchange = {
	intentSha256: string;
	response: contracts.RuntimeOperationResponseV4;
	hostNonce: string;
	handoff: unknown;
};

function runtimePost(origin: URL, serviceToken: string, path: string, body: unknown, signal: AbortSignal,
	redirect: "manual" | "error") {
	return fetch(new URL(path, origin), {
		method: "POST", redirect, signal,
		headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
		body: JSON.stringify(body),
	});
}

// This is the initial runner's read-only continuation. It has neither a
// submitter nor a signer. The normal event reader and Driver journal provide
// the attempt identities, independently of the Host's V1 records.
type InitialReadbackInput = {
	job: Parameters<typeof initialHostIntent>[0] & { runtimeBaseUrl: string };
	requestDigest: string;
	writer: { publicKey: KeyObject; purpose?: InitialPurpose };
	instance: () => { pod: Parameters<typeof initialHostIntent>[1]; policy: Parameters<typeof initialHostIntent>[3] };
	serviceToken: string;
	exchange?: InitialExchange;
};
async function openInitialRuntimeReadback({ job, requestDigest, writer, instance, serviceToken, exchange }: InitialReadbackInput) {
	const { checkInitialReadback, initialHostIntent, persistInitialAcceptance, saveInitialReadback } = await import("./template-model-egress.ts");
	const acceptance = exchange && persistInitialAcceptance(job, exchange.intentSha256, exchange.response);
	const checkpoint = () => {
		const bytes = privateBytesSync(join(job.outputDirectory, "in-flight.json")).toString();
		const saved = JSON.parse(bytes);
		if (bytes !== JSON.stringify(saved) + "\n") throw new Error("PREFLIGHT_NETWORK_DRIFT");
		return checkInitialReadback(job, saved, requestDigest, acceptance);
	};
	const accepted = checkpoint();
	if (!exchange || !acceptance || !writer.purpose) throw new Error("PREFLIGHT_NETWORK_DRIFT");
	const { publicKey, purpose } = writer;
	const { hostNonce, handoff } = exchange;
	const readOriginal = () => {
		checkpoint();
		const { pod, policy } = instance();
		return initialHostIntent(job, pod, acceptance.intentSha256, policy, purpose);
	};
	const { initialHostJournal } = await import("./preview-initial-journal.ts");
	const journal = await initialHostJournal(readOriginal, publicKey, hostNonce, handoff);
	const origin = new URL(job.runtimeBaseUrl);
	if (!origin.port || job.runtimeBaseUrl !== "http://127.0.0.1:" + origin.port + "/") throw new Error("PREFLIGHT_NETWORK_DRIFT");
	// Reuse the original authenticated forward. No new submission or decision
	// is permitted. A protocol rejection is not a lost transport response.
	const post: ReadInitialHost = async (path, body) => {
		if (!["/internal/runtime/p3-preflight/v1/nonce", "/internal/runtime/p3-preflight/v1/checks/next",
			"/internal/runtime/p3-preflight/v1/records"].includes(path)) return "";
		const response = await runtimePost(origin, serviceToken, path, body, AbortSignal.timeout(10_000), "manual");
		if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json") {
			await response.body?.cancel().catch(() => {});
			return "";
		}
		const text = await response.text();
		return Buffer.byteLength(text) > 2 * 1024 * 1024 ? "" : text;
	};
	const attempts = new Map<string, InitialAttempt>();
	async function observe(executionId: string, value: unknown) {
		const fact = contracts.RuntimeOperationFactV2Schema.parse(value);
		if (fact.kind !== "model" || executionId !== accepted.operationId ||
			fact.model.configVersion !== job.runtimeConfigVersion || fact.model.modelOptionId !== job.modelOptionId ||
			fact.model.modelId !== job.modelId || fact.model.reasoningLevel !== job.reasoningLevel)
			throw new Error("PREFLIGHT_NETWORK_DRIFT");
		const { kind, operationRef, attemptRef } = fact;
		const key = JSON.stringify([operationRef, attemptRef]);
		if (attempts.has(key)) return;
		const attempt = { kind, executionId, operationRef, attemptRef };
		attempts.set(key, attempt);
		if (fact.phase === "intent" || fact.phase === "started") return journal.next(post, attempt);
	}
	const read = () => journal.beforeCleanup(post, [...attempts.values()]);
	return {
		session: { accepted, observe, read },
		beforeCleanup: async () => {
			// A checkpoint without an independently observed model attempt
			// cannot select any rows, including an apparent zero-write result.
			if (!attempts.size) return;
			const result = await read();
			return { measureId: job.initialMeasurement.measureId,
				readbackSha256: saveInitialReadback(job, acceptance, result) };
		},
	};
}

type InitialSession = Awaited<ReturnType<typeof openInitialRuntimeReadback>>["session"];

// The lifetime of the forward belongs to the parent. Finish reconciliation
// here even when consuming the original events fails or loses confirmation.
export async function runInitialRuntimeReadback(input: InitialReadbackInput, consume: (session: InitialSession) => Promise<void>,
	publish: (value: { measureId: string; readbackSha256: string }) => Promise<void>) {
	const { session, beforeCleanup } = await openInitialRuntimeReadback(input);
	let recorded = false;
	try {
		await consume(session);
	} finally {
		const result = await beforeCleanup();
		if (result) {
			await publish(result);
			recorded = true;
		}
	}
	if (!recorded) throw new Error("PREFLIGHT_NETWORK_DRIFT");
}

export async function runTemplatePreflightRuntime(jobPath: string, managedForward: boolean, protection?: ProtectedRun) {
	const setStage = (value: string) => {
		stage = value;
		protection?.setStage?.(value);
	};
	setStage("configuration");
	const jobBytes = await privateFile(jobPath);
	const c = JSON.parse(jobBytes);
	const until = previewDiagnostics ? process.env.AGENT_INFRA_P3_INITIAL_WRITE_UNTIL : undefined;
	const initial = until === undefined ? undefined :
		(await import("./preview-initial-evidence.ts")).initialPreflightWindow(c, until);
	if ((initial === undefined) !== (c.initialRelay === undefined) ||
		(initial === undefined) !== (c.initialMeasurement === undefined) ||
		(initial && (!managedForward || !process.connected))) throw new Error("PREFLIGHT_NETWORK_DRIFT");
	const protectedSubmit = c.namespace === "agent-infra";
	if (protectedSubmit !== Boolean(protection) || (protection &&
		(process.env.AGENT_INFRA_PRODUCTION_PHASE !== "apply" || !/^template-validation-[a-z0-9-]+$/u.test(c.protectedValidationId ?? "") ||
			c.relayKeyFile !== undefined || c.grantPrivateKeyFile !== undefined))) fail();
	if (c.schemaVersion !== 1 || typeof c.kubeconfig !== "string" || !isAbsolute(c.kubeconfig) || typeof c.namespace !== "string" || c.scope !== "isolated-template-real-model" ||
		!['codex','claude','opencode','pi'].includes(c.templateId) || !c.operatorApprovalRef ||
		!isAbsolute(c.worktree) || !isAbsolute(c.outputDirectory) ||
		!/^(?:ack-preflight-|sandbox-preflight-)[a-z0-9-]+$/.test(c.containerName) ||
		!/^sha256:[a-f0-9]{64}$/.test(c.imageDigest) ||
		!c.imageReference.endsWith(`@${c.imageDigest}`) ||
		!/^([a-f0-9]{40})$/.test(c.sourceCommit) ||
		!c.configurationRevision || !c.runtimeConfigVersion ||
		!/^template-validation-agent-[a-z0-9-]+$/.test(c.agentId) ||
		!c.modelId || !c.modelOptionId || !c.reasoningLevel ||
		!c.grantIssuer || !c.workerId || !c.grantKeyId) fail();
	const origin = new URL(c.runtimeBaseUrl);
	const relay = new URL(c.approvedRelayOrigin);
	if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" ||
		origin.pathname !== "/" || origin.search || origin.hash || origin.username ||
		origin.password || !origin.port || relay.protocol !== "https:" ||
		relay.username || relay.password || relay.search || relay.hash ||
		["localhost", "127.0.0.1", "::1"].includes(relay.hostname) ||
		relay.hostname.endsWith(".invalid")) fail();
	setStage("ack-pod-image-source-check");
	const runKubectl = (args: string[], timeout?: number, input?: string) => execFileSync("kubectl", [
		"--kubeconfig", c.kubeconfig, "-n", c.namespace,
		...(args[0] === "exec" && args[2] !== "-c" ? [args[0], args[1], "-c", "runtime", ...args.slice(2)] : args),
	], { encoding: "utf8", stdio: protection || timeout !== undefined ? "pipe" : undefined, input, timeout, killSignal: "SIGKILL" }).trim();
	const kube = (...args: string[]) => runKubectl(args);
 const pod=JSON.parse(kube("get","pod",c.containerName,"-o","json"));
	const measurement = initial && await import("./preview-initial-measurement.ts");
	if (initial && measurement) {
		const { checkInitialRelayBinding } = await import("./template-model-egress.ts");
		checkInitialRelayBinding(c, process.env, c.initialRelay, initial.deadline);
		measurement.checkInitialInstance(c, pod);
	}
	const mirrorPull = c.qualificationMirrorPullSecret;
	if (mirrorPull !== undefined &&
		(!qualificationDiagnostics || c.namespace !== recoveryNamespace || c.templateId !== "codex" ||
			c.transport !== "paseo-sdk-pod" || typeof mirrorPull !== "string" ||
			c.imageReference !== isolatedCodexMirrorReference(c.imageDigest) ||
			!mirrorQualificationReadbackMatches(pod, c.imageDigest, mirrorPull))) fail();
	if (c.computeInstanceId !== undefined && observedPreflightComputeInstance(c, pod) !== c.computeInstanceId) fail();
	if (c.trialEciInstanceId !== undefined && observedTrialEciInstance(pod) !== c.trialEciInstanceId) fail();
 if(pod.metadata.labels["agent-infra.validation-scope"]!==c.scope || pod.spec.containers[0].image!==c.imageReference || pod.status.phase!=="Running") fail();
 const inherited = c.codexSessionExecutor !== undefined && c.codexSessionExecutor.placement === undefined && c.placement === undefined;
 assertTemplatePreflightPlacement(c, pod, inherited ? JSON.parse(kube("get", "node", pod.spec.nodeName, "-o", "json")) : undefined);
 const source=c.sourceCommit;
	async function waitForHostGrant(grant: { token: string }, signal: AbortSignal = controller.signal) {
		const claims = JSON.parse(Buffer.from(grant.token.split(".")[1], "base64url").toString("utf8"));
		if (!Number.isSafeInteger(claims.issuedAt) || !Number.isSafeInteger(claims.expiresAt)) fail();
		for (let attempt = 0; attempt < 5; attempt++) {
			const localBefore = Date.now();
			const started = performance.now();
			let health: Response | undefined;
			for (let healthAttempt = 0; healthAttempt < 5; healthAttempt++) {
				try {
					health = await fetch(new URL("/healthz", origin), {
						redirect: "error", cache: "no-store", signal,
					});
					break;
				} catch (error) {
					if (signal.aborted || healthAttempt === 4) throw error;
					await delay(250, undefined, { signal });
				}
			}
			if (!health) fail();
			const hostSecond = Date.parse(health.headers.get("date") ?? "");
			await health.body?.cancel();
			const localAfter = Date.now();
			console.log(JSON.stringify({
				stage: "grant-host-clock", issuedAt: claims.issuedAt, hostSecond, localBefore, localAfter, attempt,
			}));
			// The Host generated HTTP Date sometime during this round trip, at whole-second precision.
			const latestHostTime = hostSecond + 999 + Math.ceil(performance.now() - started);
			if (!health.ok || !Number.isFinite(hostSecond) || latestHostTime >= claims.expiresAt) fail();
			if (hostSecond >= claims.issuedAt) return;
			if (claims.issuedAt - (hostSecond + 999) > 2_000) fail();
			await delay(Math.ceil((claims.issuedAt - hostSecond) / 1_000) * 1_000, undefined, { signal });
		}
		fail();
	}

 if(!/^[a-f0-9]{64}$/.test(c.runtimeModuleSha256??"")) fail();
 const actualModuleHash=kube("exec",c.containerName,"--","node","-e","console.log(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('/app/node_modules/@agent-infra/agent-runtime/dist/index.mjs')).digest('hex'))");
 if(actualModuleHash!==c.runtimeModuleSha256) fail();
 const image=pod.status.containerStatuses.find((container:any)=>container.name==="runtime")?.imageID;
 const command="/bin/sh",commandArgs=["./start-runtime-host.sh"];
 const allocation = c.resources ?? {requests:{cpu:"100m",memory:"128Mi"},limits:c.expectedResourceLimits};
 const companionMode = c.transport==="paseo-sdk-pod";
 const acs = (c.sessionRuntimePlacement as { compute?: unknown } | undefined)?.compute === "acs";
 const sdkBinding = c.transport === undefined ? undefined : paseoTemplateBinding(c.templateId, c.transport);
 if(companionMode && (pod.spec.containers.length!==2 || pod.spec.containers[1].name!==sdkBinding?.companionName || pod.spec.containers[1].image!==c.imageReference ||
	!sdkContainerResourcesMatch(pod.spec.containers.map((container:any)=>container.resources), allocation, c.sessionRuntimePlacement, c.companionCpuLimitPercent))) fail();
 const observedResourceLimits=pod.spec.containers[0].resources.limits;
 if(!companionMode && (c.resources !== undefined ? !workloadControlResourcesEqualV1(acs ? withoutAcsStorageDefaultV1(pod.spec.containers[0].resources, c.resources) : pod.spec.containers[0].resources, c.resources) : observedResourceLimits.cpu!==c.expectedResourceLimits.cpu || observedResourceLimits.memory!==c.expectedResourceLimits.memory)) fail();

 const nonSecretEnvironment=(name:string)=>{
  if(!["AGENT_INFRA_RUNTIME_MODEL_CONFIG","AGENT_INFRA_RUNTIME_AGENT_ID","AGENT_INFRA_RUNTIME_DRIVER"].includes(name)) fail();
  return pod.spec.containers[0].env.find((e:any)=>e.name===name)?.value;
 };
 if(nonSecretEnvironment("AGENT_INFRA_RUNTIME_DRIVER")!==c.driver || nonSecretEnvironment("AGENT_INFRA_RUNTIME_AGENT_ID")!==c.agentId) fail();
	const transports = pod.spec.containers[0].env.filter((entry: {name: string}) => entry.name === "AGENT_INFRA_RUNTIME_TRANSPORT");
	if (c.transport === undefined ? transports.length !== 0 : (
		!sdkBinding || c.driver !== sdkBinding.driver || c.protocol !== sdkBinding.protocol ||
		transports.length !== 1 || transports[0].value !== c.transport || transports[0].valueFrom !== undefined
	)) fail();
	setStage("runtime-configuration-check");
	const actualConfiguration = contracts.RuntimeModelConfigurationV4Schema.parse(JSON.parse(
		nonSecretEnvironment("AGENT_INFRA_RUNTIME_MODEL_CONFIG")));
	const selected = actualConfiguration.modelOptions.find((option: any) => option.modelOptionId === c.modelOptionId);
	if (actualConfiguration.configVersion !== c.runtimeConfigVersion || !selected ||
		selected.model !== c.modelId || new URL(selected.endpoint).origin !== relay.origin ||
		!selected.reasoningLevels.includes(c.reasoningLevel) || selected.protocol !== c.protocol) fail();
	if (!isDeepStrictEqual(actualConfiguration.paseoStdioCandidate, c.paseoStdioCandidate)) fail();
	let stdioEvidence: { provider: string; paseoVersion: string; sessionLayout: string; stdioRelaySha256: string; driver: string } | undefined;
	if (actualConfiguration.paseoStdioCandidate) {
		const provider = actualConfiguration.paseoStdioCandidate.provider;
		const read = (container: string, source: string) =>
			kube("exec", c.containerName, "-c", container, "--", "/usr/local/bin/node", "--input-type=module", "-e", source, c.sourceCommit);
		const proof = JSON.parse(read(sdkBinding!.companionName, `
const { verifyPaseoP3StdioRelay } = await import("/opt/paseo/stdio/verify.mjs");
const { lstat, readFile } = await import("node:fs/promises");
const { createHash } = await import("node:crypto");
const mode = await lstat("/run/paseo-stdio");
if (mode.uid !== 1000 || !mode.isDirectory() || (mode.mode & 0o777) !== 0o700) process.exit(1);
const relay = await verifyPaseoP3StdioRelay(process.argv[1]);
const { version } = JSON.parse(await readFile("/opt/paseo/node_modules/@getpaseo/server/package.json", "utf8"));
process.stdout.write(JSON.stringify({ version, sha256: createHash("sha256").update(await readFile(relay)).digest("hex") }));
`));
		if (provider !== c.templateId || proof.version !== "0.17.4" || !/^[a-f0-9]{64}$/u.test(proof.sha256)) fail();
		stdioEvidence = { provider, paseoVersion: proof.version, sessionLayout: "session-sandbox", stdioRelaySha256: proof.sha256, driver: c.driver };
	}

	const executorBinding = c.sessionExecutorBinding === undefined ? undefined : parseCodexSessionExecutorBindingV1(c.sessionExecutorBinding);
	if (executorBinding) {
		if (c.driver !== "codex" || executorBinding.podName !== c.containerName || executorBinding.namespace !== c.namespace || executorBinding.agentId !== c.agentId || executorBinding.imageDigest !== c.imageReference || c.runtimeDataDirectory !== "/workspace/runtime") fail();
		const actualBinding = pod.spec.containers[0].env.find((entry:any)=>entry.name === CODEX_SESSION_EXECUTOR_BINDING_ENV)?.value;
		if (actualBinding !== JSON.stringify(executorBinding) || pod.spec.containers[0].env.find((entry:any)=>entry.name === "AGENT_INFRA_RUNTIME_ISOLATION_MODE")?.value !== "session-executor") fail();
	} else if (c.runtimeDataDirectory !== undefined || c.containerName.startsWith("sandbox-")) fail();
	if (protection) {
		setStage("runtime-receiver");
		await protection.startForward(pod.metadata.uid);
	} else if (managedForward) {
		if (previewDiagnostics) setStage("port-forward");
		// The preview parent owns the tunnel. A kubectl exec hash check can interrupt an already-open forward.
		await new Promise<void>((resolve, reject) => {
			process.once("disconnect", () => reject(new Error("PORT_FORWARD_DISCONNECTED")));
			process.once("message", message => message === "port-forward-ready" ? resolve() : reject(new Error("PORT_FORWARD_INVALID")));
			if (!process.send || !process.connected) throw new Error("PORT_FORWARD_DISCONNECTED");
			process.send({ podUid: pod.metadata.uid, ...(initial && { jobSha256: hash(jobBytes) }) },
				(error: Error | null) => { if (error) reject(error); });
		});
		if (!initial) process.disconnect();
	}
	setStage("signer-load");

	const signing = {
		issuer: c.grantIssuer, workerId: c.workerId, keyId: c.grantKeyId,
		privateKey: protection?.signingKey ?? createPrivateKey(await privateFile(c.grantPrivateKeyFile)),
	};
	measurement?.checkInitialSigner(c.initialMeasurement, signing.privateKey);
	const signer = createWorkerRuntimeGrantSignerV4(signing);
	setStage("private-inputs-check");
	const serviceToken = await readTemplateServiceToken(c);
	let resume: any;
    const checkpointPath = join(c.outputDirectory, "in-flight.json");
    try {
        resume = JSON.parse(await privateFile(checkpointPath));
        if (resume.sourceCommit !== c.sourceCommit || resume.imageDigest !== c.imageDigest) fail();
    } catch(error: any) { if (error.code !== "ENOENT") throw error; }
    const id = resume?.frozen.executionId ?? c.protectedValidationId ?? `template-validation-${randomUUID()}`;
	if (protectedSubmit && resume) fail();
	const initialReadback = Boolean(initial && resume);
	const relayKey = protectedSubmit || initialReadback ? undefined : (await privateFile(c.relayKeyFile)).trim();
	const authorizationRecordId = resume?.authorizationRecordId ?? `isolated-validation-${randomUUID()}`;
	const agentId = c.agentId;
	// Use the Session named by the Worker-issued preflight scope.
	const boundConversationId = executorBinding?.conversationId ?? (companionMode || c.driver === "codex" ? c.containerName : undefined);
	const frozen = resume?.frozen ?? templatePreflightTurn(agentId, id, boundConversationId);
	if (executorBinding && (frozen.agentId !== executorBinding.agentId || frozen.conversationId !== executorBinding.conversationId || frozen.sessionGeneration !== executorBinding.sessionGeneration)) fail();
	if (initialReadback && (frozen.agentId !== agentId || frozen.keyBinding?.subjectId !== agentId ||
		(boundConversationId && frozen.conversationId !== boundConversationId) || frozen.channelId !== "isolated-template-validation" ||
		frozen.operation?.id !== id || frozen.sessionGeneration !== 1 || frozen.operation?.deliveryFence !== 1 ||
		frozen.operation?.executionDeliveryFence !== 1)) throw new Error("PREFLIGHT_NETWORK_DRIFT");
	setStage("turn-request-schema");
	const unsigned = templatePreflightRequest(frozen, c);
	setStage("sign-and-verify");
	const grant = initialReadback ? undefined : signer.sign(unsigned, authorizationRecordId);
	const claims = grant && signer.verify(grant);
	const businessRequest = grant && { ...unsigned, grant };
	setStage("private-key-context-schema");
	const privateKeyField = protectedSubmit || !claims ? undefined : contracts.RuntimePrivateRelayKeyFieldV1Schema.parse({
		schemaVersion: 1,
		context: { ...frozen, grantId: claims.grantId, requestDigest: claims.requestDigest },
		keyDelivery: { relayKey },
	});
	const controller = new AbortController();
	const successDeadline = Date.now() + templateTurnSuccessWindowMs;
	const terminalDeadline = successDeadline + templateTurnTerminalWaitMs;
	// A protected sender may hold an accepted turn until the terminal deadline, so no earlier timer may abort its
	// submit, renewals and reads, even while the acceptance is being stored. A request still hanging then ends with the fixed reason.
	const timeout = protection
		? setTimeout(() => controller.abort(new Error("TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED")), terminalDeadline - Date.now())
		: setTimeout(() => controller.abort(), templateTurnSuccessWindowMs);
	// Attribute a negative journal fact only while the original Pod is still bound.
	async function verifyPreviewEvidencePod(readFailure: "modelReadFailed" | "evidenceReadFailed" = "modelReadFailed") {
		if (!previewDiagnostics) return;
		const observed = await withEvidenceDiagnostic(readFailure, () => {
			const remaining = successDeadline - Date.now();
			if (remaining <= 0 || controller.signal.aborted) rejectEvidence(readFailure);
			return JSON.parse(runKubectl(["get", "pod", c.containerName, "-o", "json"], remaining));
		});
		if (observed?.metadata?.uid !== pod.metadata.uid || observed.metadata.deletionTimestamp)
			rejectEvidence("bindingInvalid");
		measurement?.checkInitialInstance(c, observed);
	}
	async function readSdkProof(reader: string, args: string[], output: "count" | "model-facts") {
		const readFailure = output === "model-facts" ? "modelReadFailed" : "evidenceReadFailed";
		const mode = previewDiagnostics ? [output, "", "preview-binding"] : output === "count" ? [] : [output];
		try {
			return kube("exec", c.containerName, "--", "node", "-e", reader, ...args, ...mode);
		} catch (error) {
			const result = error as { status?: number; signal?: string; stdout?: string };
			// kubectl itself can exit 1. Require the script's complete fixed record too.
			if (previewDiagnostics && result.status === 1 && !result.signal && result.stdout === "SDK_SESSION_BINDING_INVALID\n") {
				await verifyPreviewEvidencePod(readFailure);
				rejectEvidence("bindingInvalid");
			}
			throw error;
		}
	}
	const projectNativeClaudeDiagnostic = previewDiagnostics && c.templateId === "claude" &&
		c.driver === "claude" && c.transport === undefined && c.protocol === "anthropic-messages-v1";
	type ModelFact = Extract<contracts.RuntimeOperationFactV2, { kind: "model" }>;
	// The protected Claude reader computes the same digest over its journal facts.
	function modelFactFingerprint(fact: ModelFact) {
		return hash(JSON.stringify(fact, (_key, value) => {
			if (!value || typeof value !== "object" || Array.isArray(value)) return value;
			return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
		}));
	}
	const replayModelFingerprints = new Set<string>();
	async function rejectModelUnknown(fact: ModelFact): Promise<never> {
		let kind: TerminalEvidenceKind = "modelUnknown";
		if (projectNativeClaudeDiagnostic && replayModelFingerprints.size <= 3 &&
			fact.model.modelId === selected?.model && fact.failureCode === "recovery_unconfirmed") {
			try {
				const reader = await readFile(new URL("./claude-model-proof.cjs", import.meta.url),
					{ encoding: "utf8", signal: controller.signal });
				await verifyPreviewEvidencePod();
				const remaining = successDeadline - Date.now();
				if (remaining <= 0 || controller.signal.aborted) fail();
				const fingerprints = [modelFactFingerprint(fact), ...replayModelFingerprints];
				const category = runKubectl(["exec", c.containerName, "--", "node", "-e", reader,
					"/var/lib/agent-runtime/claude-driver", c.agentId, frozen.conversationId,
					String(frozen.sessionGeneration), id, frozen.turnId, c.runtimeConfigVersion,
					"unknown-model-diagnostic", JSON.stringify(fact.model), JSON.stringify(fingerprints)], remaining);
				await verifyPreviewEvidencePod();
				if (Date.now() >= successDeadline || controller.signal.aborted) fail();
				switch (category) {
					case "upstream-http-5xx": kind = "modelUnknownUpstreamHttp5xx"; break;
					case "transport": kind = "modelUnknownTransport"; break;
					case "response-validation": kind = "modelUnknownResponseValidation"; break;
				}
			} catch {
				// Optional evidence must never replace the original verified unknown.
			}
		}
		return rejectEvidence(kind);
	}
	let intentSha256: string | undefined;
	async function post(path: string, body: unknown, signal?: AbortSignal) {
		if (await privateFile(jobPath) !== jobBytes) fail();
		// An initial measurement cannot use bare V4 submit, renewal or a
		// write decision, even when the Host has accepted a prior operation.
		if (initial && !(initialReadback && path === "/internal/runtime/v4/events/read")) throw new Error("PREFLIGHT_NETWORK_DRIFT");
		const response = await runtimePost(origin, serviceToken, path, body, signal ?? controller.signal, "error");
		lastHttpStatus = response.status;
        if (!response.ok) {const err:any=await response.json().catch(()=>({}));lastProtocolCode=typeof err.code==="string"?err.code:JSON.stringify(Object.keys(err));fail();}
        if(!response.headers.get("content-type")?.includes("application/json")) fail();
		const text = await response.text();
		if (Buffer.byteLength(text) > 2 * 1024 * 1024) fail();
		return JSON.parse(text);
	}
	try {
		setStage(previewDiagnostics ? "port-forward" : "actual-runtime-submit");
		// The probe signer runs on macOS while Host runs in the owned VM. Wait
        // until the already-signed grant is valid there; do not backdate claims
        // or change any Runtime authorization gate/product deadline.
        if (!resume && grant) await waitForHostGrant(grant);
        if (previewDiagnostics) setStage("actual-runtime-submit");
        if (resume && !Number.isSafeInteger(resume.submittedAt)) fail();
        const submittedAt = resume?.submittedAt ?? Date.now();
		const original = { sourceCommit: c.sourceCommit, imageDigest: c.imageDigest, frozen, authorizationRecordId, submittedAt };
		if (!resume) {
			if (!claims) return fail();
			initial?.check();
			await mkdir(c.outputDirectory, { recursive: true, mode: 0o700 });
			try {
				const digest = await persistTemplateSubmitIntent(c, original, pod.metadata.uid, claims);
				if (initial) intentSha256 = digest;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") setStage("original-runtime-submit-unconfirmed");
				throw error;
			}
		}
		if (initial) {
			if (!resume) {
				if (!intentSha256 || await privateFile(jobPath) !== jobBytes) throw new Error("PREFLIGHT_NETWORK_DRIFT");
				initial.check();
				const { checkInitialModelEgress } = await import("./template-model-egress.ts");
				// #6073 stops here. This App cannot return a verified V1 exchange.
				return checkInitialModelEgress(c, intentSha256, initial.deadline, runKubectl);
			}
			// A restarted runner has no direct acceptance or writer handoff.
			// Run the same reconciliation gate, never rebuild either from disk.
			const resource = (name: string) => {
				if (privateBytesSync(jobPath).toString() !== jobBytes) throw new Error("PREFLIGHT_NETWORK_DRIFT");
				return JSON.parse(runKubectl(["get", name, c.containerName, "-o", "json"], 10_000));
			};
			return await runInitialRuntimeReadback({
				job: c, requestDigest: await contracts.runtimeRequestDigestV4(unsigned), serviceToken,
				writer: { publicKey: createPublicKey(signing.privateKey) },
				instance: () => ({ pod: resource("pod"), policy: resource("networkpolicy") }),
			}, session => reconcile(original, session), result => new Promise<void>((resolve, reject) => {
				if (!process.connected || !process.send) return reject(new Error("PREFLIGHT_NETWORK_DRIFT"));
				process.send(result, (error: Error | null) => error ? reject(error) : resolve());
			}));
		}
		await reconcile(original);
	} finally { clearTimeout(timeout); controller.abort(); }

	async function reconcile(original: SubmitIdentity, readback?: InitialSession) {
		const { submittedAt } = original;
		if (initial && !readback) throw new Error("PREFLIGHT_NETWORK_DRIFT");
		const accepted = readback?.accepted ?? contracts.RuntimeOperationResponseV4Schema.parse(
			resume ? resume.accepted : !businessRequest ? fail() : protection ? await protection.submit(businessRequest, controller.signal) :
				await post("/internal/runtime/v4/turns", { businessRequest, privateKeyField }),
		);
		// When the response itself reports a terminal, this is its first observation; later writes must not move it.
		const acceptedAt = (resume ? undefined : protection?.submitReceivedAt?.()) ?? Date.now();
		if (previewDiagnostics) setStage("terminal-evidence");
		if (!resume && !readback) {
			await withEvidenceDiagnostic("evidenceWriteFailed", () =>
				writeFile(checkpointPath, JSON.stringify({ ...original, accepted }) + "\n", { mode: 0o600, flag: "wx" }));
		}
		if (accepted.operationId !== id) rejectEvidence("bindingInvalid");
		if (accepted.result.outcome !== "accepted") {
			if (previewDiagnostics) setStage("actual-runtime-submit");
			fail();
		}
		let overWindow = false;
		// The window is judged by the time this sender first received the terminal response, not by later evidence writes.
		const observeTerminal = (receivedAt: number) => { overWindow ||= receivedAt >= successDeadline; };
		async function readEvents(afterCursor: string | null) {
			const read = contracts.RuntimeEventReadRequestV4Schema.parse({
				...frozen, schemaVersion: 4, requestId: randomUUID(),
				hostSessionRef: accepted.hostSessionRef,
				consumer: "platform_worker_persistence", afterCursor,
				grant: { schemaVersion: 2, format: "runtime-execution-jws", token: "unsigned.unsigned.unsigned" },
			});
			const eventGrant = await signer.signEvent(read, { purpose: "business", authorizationRecordId });
			await waitForHostGrant(eventGrant);
			if (initialReadback) await verifyPreviewEvidencePod("evidenceReadFailed");
			const response = await post("/internal/runtime/v4/events/read", { ...read, grant: eventGrant });
			if (initialReadback) await verifyPreviewEvidencePod("evidenceReadFailed");
			try {
				const replay = contracts.validateRuntimeReplayResponseV4(response, read);
				if (readback) for (const event of replay.events) {
					if (event.type === "operation" && event.payload.kind === "model")
						await readback.observe(event.executionId, event.payload);
				}
				return replay;
			} catch (error) {
				if (previewDiagnostics) rejectEvidence("replayInvalid");
				throw new ReplayIntegrityError("TEMPLATE_RUNTIME_REPLAY_INVALID", { cause: error });
			}
		}
		async function writeTerminalFailure(status: string, evidence = {}) {
			await writeFile(join(c.outputDirectory, "terminal-failure.json"), JSON.stringify({
				sourceCommit: c.sourceCommit, imageDigest: c.imageDigest, executionId: id, podUid: pod.metadata.uid,
				hostSessionRef: accepted.hostSessionRef, submitStatus: status, ...evidence,
			}) + "\n", { flag: "wx", mode: 0o600, flush: true });
		}
		// Runtime-reported causes of a terminal turn. Only recognized codes leave the Pod.
		async function terminalEvidence() {
			let replayRead = false, journalRead = false;
			let runtimeErrorCode: string | undefined, modelFailureCode: string | undefined;
			let nativeStopReason: string | undefined, modelFactPhases: string[] | undefined;
			let replayProtocolCode: string | undefined;
			// A model operation whose result is unknown counts as a dependency failure even without a code.
			let modelUnknown = false;
			// The submit response must not be attributed to a read that never reached HTTP.
			lastHttpStatus = undefined;
			lastProtocolCode = undefined;
			let replay: Awaited<ReturnType<typeof readEvents>> | undefined;
			try {
				replay = await readEvents(null);
				replayRead = true;
			} catch (error) {
				if (error instanceof PreviewTerminalEvidenceError) throw error;
				if (error instanceof ReplayIntegrityError) fail();
				// Keep only recognized Host codes. Error messages and body keys may contain private data.
				if (["RUNTIME_GRANT_INVALID", "RUNTIME_SESSION_BINDING_MISMATCH", "RUNTIME_SERVICE_UNAUTHORIZED"].includes(lastProtocolCode ?? ""))
					replayProtocolCode = lastProtocolCode;
				lastProtocolCode = undefined;
			}
			if (replay) for (const event of replay.events) {
				if (event.executionId !== id) rejectEvidence("bindingInvalid");
				if (event.type === "error") runtimeErrorCode ??= event.payload.code;
				if (event.type === "operation" && event.payload.kind === "model" &&
					(event.payload.phase === "failed" || event.payload.phase === "unknown")) modelFailureCode ??= event.payload.failureCode;
				if (event.type === "operation" && event.payload.kind === "model" && event.payload.phase === "unknown") modelUnknown = true;
			}
			if (sdkBinding && !modelFailureCode) {
				try {
					const observed = JSON.parse(kube("get", "pod", c.containerName, "-o", "json"));
					if (observed.metadata.uid !== pod.metadata.uid || observed.metadata.deletionTimestamp) fail();
					const reader = await readFile(new URL("./pi-session-proof.cjs", import.meta.url), "utf8");
					const proof = JSON.parse(kube("exec", c.containerName, "--", "node", "-e", reader,
						join("/var/lib/agent-runtime", sdkBinding.journalDirectory), c.agentId, frozen.conversationId,
						String(frozen.sessionGeneration), id, frozen.turnId, c.runtimeConfigVersion, "failed-turn",
						JSON.stringify(contracts.RuntimeOperationFailureV2Schema.options)));
					const after = JSON.parse(kube("get", "pod", c.containerName, "-o", "json"));
					if (after.metadata.uid !== pod.metadata.uid || after.metadata.deletionTimestamp) fail();
					const failure = contracts.RuntimeOperationFailureV2Schema.optional().parse(proof.modelFailureCode);
					const phases = ["intent", "started", "completed", "failed", "unknown"];
					if (Array.isArray(proof.modelFactPhases)) modelFactPhases = phases.filter(phase => proof.modelFactPhases.includes(phase));
					if (["error", "length"].includes(proof.nativeStopReason)) nativeStopReason = proof.nativeStopReason;
					if (["RUNTIME_EXECUTION_FAILED", "RUNTIME_DEPENDENCY_UNAVAILABLE"].includes(proof.runtimeErrorCode)) runtimeErrorCode ??= proof.runtimeErrorCode;
					modelFailureCode ??= failure;
					journalRead = true;
				} catch {
					// A missing or unbound journal must never contribute a cause.
				}
			}
			if (modelFactPhases?.includes("unknown")) modelUnknown = true;
			return { replayRead, replayHttpStatus: lastHttpStatus, replayProtocolCode,
				journalRead, runtimeErrorCode, modelFailureCode, nativeStopReason, modelFactPhases, modelUnknown };
		}
		// A protected sender records every Runtime terminal status it observes; the measurement has not passed.
		async function rejectTerminal(status: string, receivedAt: number) {
			if (protection) {
				observeTerminal(receivedAt);
				const evidence = await terminalEvidence();
				await writeTerminalFailure(status, { ...evidence, overWindow });
				failRecorded({ ...evidence, overWindow });
			}
			if (status === "failed") rejectEvidence("runtimeFailed");
			if (status === "unknown") rejectEvidence("runtimeUnknown");
			if (status === "cancelled") rejectEvidence("runtimeCancelled");
			fail();
		}
		if (accepted.result.status === "cancelled") {
			if (previewDiagnostics) setStage("accepted-failed");
			await rejectTerminal("cancelled", acceptedAt);
		}
		if (accepted.result.status === "unknown") {
			setStage("accepted-failed");
			await rejectTerminal("unknown", acceptedAt);
		}
		if (accepted.result.status === "failed") {
			setStage("accepted-failed");
			if (protection) observeTerminal(acceptedAt);
			const evidence = await terminalEvidence();
			await withEvidenceDiagnostic("evidenceWriteFailed", () =>
				writeTerminalFailure("failed", protection ? { ...evidence, overWindow } : evidence));
			if (protection) failRecorded({ ...evidence, overWindow });
			rejectEvidence("runtimeFailed");
		}
		if (!["running", "completed"].includes(accepted.result.status)) fail();
		// A completion first received after the window is already the Runtime terminal; record it without waiting for a replay.
		if (protection && accepted.result.status === "completed" && acceptedAt >= successDeadline) {
			setStage("accepted-failed");
			await rejectTerminal("completed", acceptedAt);
		}
		let cursor: string | null = null;
		let completed = false;
		// A submit response that already reports completion is the first observation of the completed turn.
		let completedAt = accepted.result.status === "completed" ? acceptedAt : 0;
        let reply = "";
		const modelFacts: any[] = [];
		function matchesModel(fact: { model: { modelOptionId: string; configVersion: string; reasoningLevel?: string } }) {
			return fact.model.modelOptionId === c.modelOptionId && fact.model.configVersion === c.runtimeConfigVersion &&
				fact.model.reasoningLevel === c.reasoningLevel;
		}
		const renew = initialReadback ? undefined : createTemplateExecutionRenewal({
			request: unsigned, hostSessionRef: accepted.hostSessionRef,
			authorizationRecordId, initialExpiresAt: resume ? Date.now() : claims!.expiresAt,
			signing: {
				...signing,
				now: () => Date.now(),
			}, signal: controller.signal, waitForHostGrant, post,
		});
		setStage("actual-runtime-events");
		while (!completed) {
			if (protection && !overWindow && !completedAt && Date.now() >= successDeadline) {
				// The measurement can no longer pass. Keep reading only to record the Runtime's own terminal status.
				overWindow = true;
				setStage("terminal-wait");
			}
			if (protection && Date.now() >= terminalDeadline) throw new Error("TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED");
			await renew?.();
			const replay = await withEvidenceDiagnostic("eventsReadFailed", () => readEvents(cursor));
			const receivedAt = Date.now();
			if (projectNativeClaudeDiagnostic) for (const event of replay.events) {
				// More than three distinct facts already exceed the bound lifecycle.
				if (replayModelFingerprints.size > 3) break;
				if (event.type === "operation" && event.payload.kind === "model")
					replayModelFingerprints.add(modelFactFingerprint(event.payload));
			}
			for (const event of replay.events) {
				console.log(JSON.stringify({eventType:event.type,payloadKeys:Object.keys(event.payload??{}),model:event.type==="operation"&&event.payload?.kind==="model"?event.payload.model:undefined,phase:event.payload?.phase}));
                if (event.executionId !== id) rejectEvidence("bindingInvalid");
                if(event.type==="text") reply+=event.payload.delta;
				if (event.type === "status" && ["failed", "unknown", "cancelled"].includes(event.payload.status)) {
					console.log(JSON.stringify({ runtimeStatus: event.payload.status }));
					await rejectTerminal(event.payload.status, receivedAt);
				}
				cursor = event.cursor;
				if (event.type === "operation" && event.payload?.kind === "model") {
					const fact = event.payload;
					if (fact.phase === "failed" || fact.phase === "unknown") {
						console.log(JSON.stringify({
							eventType: event.type, kind: fact.kind, phase: fact.phase,
							failureCode: fact.failureCode, durationMs: fact.durationMs,
						}));
						if (!protection) {
							if (previewDiagnostics && !matchesModel(fact)) rejectEvidence("bindingInvalid");
							if (fact.phase === "unknown") await rejectModelUnknown(fact);
							rejectEvidence("modelFailed");
						}
					}
					if (fact.phase === "completed") {
						if (!matchesModel(fact)) rejectEvidence("bindingInvalid");
						modelFacts.push(fact);
					}
				}
				if (event.type === "error" && !protection) {
					console.log(JSON.stringify({ eventType: event.type, code: event.payload.code, keys: Object.keys(event.payload) }));
					if (previewDiagnostics) {
						// The entire replay page was already validated against this execution.
						for (const observed of replay.events) {
							if (observed.type === "status" || observed.type === "completed") {
								const status = observed.payload.status;
								if (status === "failed" || status === "unknown" || status === "cancelled")
									await rejectTerminal(status, receivedAt);
							}
						}
						throw new Error("TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED");
					}
					fail();
				}
				if (event.type === "completed") {
					if (event.payload.status !== "completed") {
						console.log(JSON.stringify({ completedStatus: event.payload.status }));
						await rejectTerminal(event.payload.status, receivedAt);
					}
					completed = true;
					completedAt ||= receivedAt;
				}
			}
			if (!completed) await new Promise(resolve => setTimeout(resolve, 200));
		}
		if (protection && completedAt >= successDeadline) await rejectTerminal("completed", completedAt);
		// SDK runtimes durably store model facts in their protected Driver journal; their V1
        // event stream carries reply/status, not Codex V2 operation frames.
        console.log(JSON.stringify({stage:"reply-check",replyLength:reply.trim().length,replyHash:hash(reply.trim())}));
        if (!completed || !cursor || reply.trim() !== templatePreflightExpectedReply) rejectEvidence("replyMismatch");
		if (modelFacts.length < 1 && (c.driver !== "codex" || sdkBinding)) {
			if (previewDiagnostics) setStage("model-facts-readback");
			else protection?.setStage?.("model-facts-readback");
			const factReader = sdkBinding
				? await withEvidenceDiagnostic("modelReadFailed", () => readFile(new URL("./pi-session-proof.cjs", import.meta.url), "utf8"))
				: `const fs=require('node:fs');const found=[];function walk(p,d=0){if(d>7)return;for(const e of fs.readdirSync(p,{withFileTypes:true})){const f=p+'/'+e.name;if(e.isDirectory())walk(f,d+1);else if(e.name.endsWith('.json')&&fs.statSync(f).size<10000000){let x;try{x=JSON.parse(fs.readFileSync(f,'utf8'))}catch{continue}if(x.binding?.agentId===process.argv[2]&&Array.isArray(x.turns))for(const t of x.turns)if(t.executionId===process.argv[1])found.push({status:t.status,facts:(t.operationFacts??[]).filter(f=>f.kind==='model')});}}}walk('/var/lib/agent-runtime');if(found.length!==1||found[0].status!=='completed')process.exit(1);console.log(JSON.stringify(found[0].facts));`;
			const factArgs = sdkBinding
				? [join("/var/lib/agent-runtime", sdkBinding.journalDirectory), c.agentId, frozen.conversationId, String(frozen.sessionGeneration), id, frozen.turnId, c.runtimeConfigVersion]
				: [id, c.agentId];
			const durableFacts = await withEvidenceDiagnostic("modelReadFailed", async () => {
				const raw = JSON.parse(sdkBinding ? await readSdkProof(factReader, factArgs, "model-facts") :
					kube("exec", c.containerName, "--", "node", "-e", factReader, ...factArgs));
				if (previewDiagnostics && !Array.isArray(raw)) rejectEvidence("modelReadFailed");
				return raw;
			});
			for (const raw of durableFacts) {
				const fact = await withEvidenceDiagnostic("modelReadFailed", () => contracts.RuntimeOperationFactV2Schema.parse(raw));
				if (fact.kind !== "model") continue;
				await readback?.observe(id, fact);
				if (fact.phase === "failed" || fact.phase === "unknown") {
					if (previewDiagnostics && !matchesModel(fact)) rejectEvidence("bindingInvalid");
					await verifyPreviewEvidencePod();
					if (fact.phase === "unknown") await rejectModelUnknown(fact);
					rejectEvidence("modelFailed");
				}
				if (fact.phase === "completed") {
					if (!matchesModel(fact)) rejectEvidence("bindingInvalid");
					modelFacts.push(fact);
				}
			}
		}
		if (modelFacts.length < 1) {
			if (c.driver !== "codex" || sdkBinding) await verifyPreviewEvidencePod();
			rejectEvidence("modelMissing");
		}
		if (sdkBinding) {
			setStage("sdk-session-readback");
			// Read the driver-owned state for this operation. Only the match count leaves the Pod.
			const proof = await withEvidenceDiagnostic("evidenceReadFailed", async () => {
				const inspect = await readFile(new URL("./pi-session-proof.cjs", import.meta.url), "utf8");
				return readSdkProof(inspect, [join("/var/lib/agent-runtime", sdkBinding.journalDirectory),
					c.agentId, frozen.conversationId, String(frozen.sessionGeneration), id, frozen.turnId, c.runtimeConfigVersion], "count");
			});
			if (proof !== "1") rejectEvidence("bindingInvalid");
		}
		// A previously accepted operation may be read to terminal, but a
		// legacy checkpoint cannot certify the first-use connection.
		if (initial) rejectEvidence("bindingInvalid");
		setStage("evidence-write");
		await withEvidenceDiagnostic("evidenceWriteFailed", () => mkdir(c.outputDirectory, { recursive: true, mode: 0o700 }));
		const validatedAt = Date.now();
		const validation = { schemaVersion: 1, templateId: c.templateId, sourceCommit: c.sourceCommit, imageDigest: c.imageDigest,
			driver: c.driver, configurationRevision: c.configurationRevision,
			status: "passed", evidenceKind: "real-runtime-model", executionId: id,
			modelId: c.modelId, validatedAt, validUntil: validatedAt + 60 * 60 * 1000 };
		const receipt = { schemaVersion: 1, scope: c.scope, templateId: c.templateId,
			platformLdapVerified: false, platformBusinessAuthorizationVerified: false,
			...stdioEvidence,
			...(c.transport ? { transport: c.transport, transportEvidence: paseoTemplateEvidence(c.templateId,c.transport) } : {}),
			sourceCommit: source, imageDigest: c.imageDigest, configurationRevision: c.configurationRevision, imageId: image, observedResourceLimits, launcherPath: command, launcherArgs: commandArgs,
			signatureDispatchDelayMs:350, resumedExistingExecution:Boolean(resume), operatorApprovalRef: c.operatorApprovalRef, approvedRelayOriginSha256: hash(relay.origin),
			executionId: id, hostSessionRefSha256: hash(accepted.hostSessionRef),
			runtimeModuleSha256: c.runtimeModuleSha256, artifactKind: "official-published-runtime", modelFactSource: "protected-driver-journal", modelFactsInV4EventStream: false, replyMatched: true, replySha256: hash(reply.trim()), nativeTelemetryModelIds:[...new Set(modelFacts.map(f=>f.model.modelId))], modelOperationCount: modelFacts.length, modelOperationRefs: modelFacts.map(f => hash(f.operationRef)),
			modelId: c.modelId, runtimeConfigVersion: c.runtimeConfigVersion,
			terminalStatus: "completed", cursorSha256: hash(cursor), submittedAt, validatedAt };
		await withEvidenceDiagnostic("evidenceWriteFailed", async () => {
			await writeFile(join(c.outputDirectory, "template-model-preflight.receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600, flag: "wx" });
			await writeFile(join(c.outputDirectory, `template-validation-${c.templateId}.candidate.json`), JSON.stringify(validation, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		});
		console.log(JSON.stringify({ status: "passed", scope: c.scope, imageDigest: c.imageDigest, executionId: id, outputDirectory: c.outputDirectory }));
	}
}
const qualificationDiagnostics = process.argv.length === 5 && process.argv[3] === "--managed-port-forward" &&
	process.argv[4] === "--qualification-diagnostics";
const previewDiagnostics = process.argv.length === 5 && process.argv[3] === "--managed-port-forward" &&
	process.argv[4] === "--preview-diagnostics";
const terminalStages = new Set(["terminal-evidence", "accepted-failed", "actual-runtime-events", "model-facts-readback", "sdk-session-readback", "evidence-write"]);
const podCheckStages = new Set(["ack-pod-image-source-check", "runtime-configuration-check", "runtime-receiver"]);

function qualificationPhase() {
	if (terminalStages.has(stage)) return "terminal-evidence";
	if (stage === "actual-runtime-submit" || stage === "original-runtime-submit-unconfirmed") return "runtime-submit";
	if (podCheckStages.has(stage)) return "pod-startup";
	return "input-preparation";
}

async function preview() {
	const managedForward = qualificationDiagnostics || previewDiagnostics || process.argv.length === 4 && process.argv[3] === "--managed-port-forward";
	if (!managedForward && process.argv.length !== 3) fail();
	await runTemplatePreflightRuntime(process.argv[2], managedForward);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
preview().catch((error: any) => {
	if (qualificationDiagnostics || previewDiagnostics) {
		// The parent reads only this dedicated pipe. Runner stdout and stderr are private.
		const diagnostic = previewDiagnostics
			? previewPreflightFailure(stage === "port-forward" ? stage : qualificationPhase(), error)
			: qualificationFailure(qualificationPhase(), error);
		try {
			writeSync(4, diagnostic + "\n");
		} catch {}
	} else {
		console.error(JSON.stringify({status:"failed",code:"TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED",stage,lastHttpStatus,lastProtocolCode,errorName:error.name,causeCode:error.cause?.code,probeLine:error.stack?.split("\n")[2],issues:error.issues?.map((i:any)=>({code:i.code,path:i.path}))}));
	}
	process.exitCode=1;
}).finally(() => { if (process.connected) process.disconnect(); });
