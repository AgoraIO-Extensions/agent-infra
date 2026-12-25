import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, createPublicKey, type KeyObject, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeEventReplayResponseV4, RuntimeOperationFactV2, RuntimeOperationResponseV4, RuntimeSubmitTurnRequestV4 } from "../../packages/contracts/src/runtime/index.ts";
import { privateBytesSync } from "./private-input.ts";
import { preflightDiagnosticMaxLength, readPreviewPreflightFailure } from "./template-preflight-failure-codes.mjs";

const drift = "PREFLIGHT_NETWORK_DRIFT";
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

// Only the writer has the original in-memory batch key. Never derive the
// expected value from a prepared Job, an App render or the live Pod.
export function initialMeasurement(publicKey: KeyObject) {
	assert(publicKey.type === "public" && publicKey.asymmetricKeyType === "ed25519", drift);
	return { measureId: randomUUID(), grantPublicKeySha256: hash(publicKey.export({ type: "spki", format: "pem" })) };
}

export type InitialMeasurement = ReturnType<typeof initialMeasurement>;

// Reserve the V4 Execution from the writer's one existing nonce. Even if the
// runner disappears, only that Execution can belong to this measurement.
// The Driver assigns its own operationRef and attemptRef later.
export function initialExecutionId(measurement: InitialMeasurement) {
	checkInitialMeasurement(measurement);
	return "template-validation-" + measurement.measureId;
}

// The deploy writer already shares its private append-only command log
// with the preflight processes. Preserve observations while their original
// owners are alive. Nothing reads these diagnostics to allow a submission.
function appendObservation(measurement: InitialMeasurement, grantFile: string, detail: string) {
	const file = process.env.AGENT_INFRA_PREVIEW_LOG_FILE;
	if (!file) return;
	try {
		const work = dirname(file);
		if (!isAbsolute(file) || file !== join(work, "command.log") || realpathSync(file) !== file ||
			grantFile !== join(work, "preview-template-preflight-p3", "grant.pem")) return;
		const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && !(stat.mode & 0o077))
				writeFileSync(fd, "initial-preflight executionSha256=" + hash(initialExecutionId(measurement)) + " " + detail + "\n");
		} finally {
			closeSync(fd);
		}
	} catch {
		// An unavailable log cannot replace the original rejection or interrupt cleanup.
	}
}

// An eval grant cannot authorize Key delivery or establish the payer.
// There is no approved p3 model issuer. Never use the mounted key here.
export function submitInitialTurn(measurement: InitialMeasurement, grantFile: string, intentSha256: string, modelConfig: string,
	request: RuntimeSubmitTurnRequestV4): never {
	assert(request.executionId === initialExecutionId(measurement), drift);
	appendObservation(measurement, grantFile, "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE intentSha256=" + intentSha256 +
		" modelConfigSha256=" + hash(modelConfig));
	throw new Error("PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE");
}

export function noteInitialProjection(measurement: InitialMeasurement, grantFile: string,
	hashes: { intentSha256: string; checkpointSha256: string; rawSha256: string }) {
	appendObservation(measurement, grantFile, "before-projection " + JSON.stringify(hashes));
}

type ModelFact = Extract<RuntimeOperationFactV2, { kind: "model" }>;
type Operation = { operationSha256: string; attemptSha256: string; usage: NonNullable<ModelFact["usage"]> | "unreported" };
type Account = Operation & {
	executionId: string; intentSha256: string; hostSessionRefSha256: string;
	authorized: boolean; payerConfirmed: boolean; modelAccepted: boolean; settled: boolean;
};

// This lookup belongs to the original model authority, not the runner.
// The fixed deployment exposes no such read. Never accept an account from
// IPC, a log, or any of the files supplied with the job.
export function readInitialAccount(_executionId: string, _operationSha256: string, _attemptSha256: string): Account {
	throw new Error("PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE");
}

type OriginalTurn = { frozen: Record<string, unknown>; authorizationRecordId: string; submittedAt: number };

// Start at the live Turn response. A checkpoint is never an input to the
// event reader. Preserve each observation before a later page or cleanup
// can fail, without persisting the session, model name or response text.
export function observeInitialTurn(job: {
	initialMeasurement: InitialMeasurement; grantPrivateKeyFile: string; outputDirectory: string;
	modelId: string; modelOptionId: string; runtimeConfigVersion: string; reasoningLevel?: string;
}, intentSha256: string, modelConfig: string, original: OriginalTurn, accepted: RuntimeOperationResponseV4) {
	const failure = "TEMPLATE_PREFLIGHT_BINDING_INVALID";
	const executionId = initialExecutionId(job.initialMeasurement);
	assert(/^[a-f0-9]{64}$/u.test(intentSha256) && original.frozen.executionId === executionId &&
		accepted.operationId === executionId && accepted.result.outcome === "accepted", failure);
	const { hostSessionRef } = accepted;
	const checkpointSha256 = hash(JSON.stringify({ ...original, accepted }) + "\n");
	function checkOriginal() {
		assert(hash(privateBytesSync(join(job.outputDirectory, "submit-intent.json"))) === intentSha256 &&
			hash(privateBytesSync(join(job.outputDirectory, "in-flight.json"))) === checkpointSha256, failure);
	}
	const note = (data: object) => appendObservation(job.initialMeasurement, job.grantPrivateKeyFile,
		"runtime " + JSON.stringify({ intentSha256, hostSessionRefSha256: hash(hostSessionRef), ...data }));
	note({ accepted: accepted.result.status, responseSha256: checkpointSha256, modelConfigSha256: hash(modelConfig) });
	const operations = new Map<string, { attempt: string; phase: ModelFact["phase"] }>();
	const completed: Operation[] = [];
	let terminal: string | undefined;
	const active = ["running", "completed"].includes(accepted.result.status);
	function observe(fact: ModelFact, source: "events" | "journal") {
		const { operationRef, attemptRef, phase, model, usage } = fact;
		const prior = operations.get(operationRef);
		assert(model.configVersion === job.runtimeConfigVersion && model.modelOptionId === job.modelOptionId &&
			model.modelId === job.modelId && model.reasoningLevel === job.reasoningLevel, failure);
		assert(!prior || (prior.attempt === attemptRef && (prior.phase === "intent" && phase !== "intent" ||
			prior.phase === "started" && phase !== "intent" && phase !== "started")), failure);
		operations.set(operationRef, { attempt: attemptRef, phase });
		if (phase === "completed") completed.push({
			operationSha256: hash(operationRef), attemptSha256: hash(attemptRef), usage: usage ?? "unreported",
		});
		note({ source, operationSha256: hash(operationRef), attemptSha256: hash(attemptRef), phase,
			modelSha256: hash(JSON.stringify(model)), usage: usage ?? "unreported" });
	}
	return {
		checkRead(frozen: Record<string, unknown>, session: string, authorization: string) {
			assert(session === hostSessionRef && authorization === original.authorizationRecordId &&
				isDeepStrictEqual(frozen, original.frozen), failure);
			checkOriginal();
		},
		replay(page: RuntimeEventReplayResponseV4) {
			assert(page.hostSessionRef === hostSessionRef && page.executionId === executionId, failure);
			for (const event of page.events) {
				assert(event.executionId === executionId, failure);
				if (event.type === "operation" && event.payload.kind === "model") {
					assert(!terminal, failure);
					observe(event.payload, "events");
				}
				if (event.type === "completed" || (event.type === "status" && ["failed", "unknown", "cancelled"].includes(event.payload.status))) {
					assert(!terminal || (terminal !== "completed" && terminal === event.payload.status), failure);
					terminal = event.payload.status;
					note({ terminal });
				}
			}
		},
		journal(fact: ModelFact) { observe(fact, "journal"); },
		checkProjection(refs: string[]) {
			checkOriginal();
			assert(active && terminal === "completed" && completed.length && operations.size === completed.length &&
				isDeepStrictEqual(refs, completed.map(item => item.operationSha256)), failure);
			return { executionId, intentSha256, checkpointSha256, hostSessionRefSha256: hash(hostSessionRef),
				operations: completed };
		},
	};
}

// Use the creator's in-memory ledger, not the directory left by a runner.
// In particular, an absent intent does not mean no resources were created.
export function noteInitialResources(measurement: InitialMeasurement, grantFile: string,
	resources: Map<string, { uid: string | null; state: string }>, ledger: string, failure?: string) {
	const states = [];
	// Only retain the existing allowlisted diagnostic, never raw stderr.
	const original = failure && readPreviewPreflightFailure(1, failure + "\n");
	if (original) states.push("stage=" + original.stage, "code=" + original.code);
	for (const kind of ["Pod", "Secret", "PersistentVolumeClaim", "NetworkPolicy", "ServiceAccount"]) {
		const entry = resources.get(kind);
		if (entry && ["create-attempted", "created", "absent", "deleted", "cleanup-unverified"].includes(entry.state))
			states.push(kind + "=" + entry.state + (entry.uid ? ":" + hash(entry.uid) : ""));
	}
	appendObservation(measurement, grantFile, "resourcesSha256=" + hash(ledger) + " " + states.join(" "));
}

export function checkInitialMeasurement(value: InitialMeasurement) {
	assert(value && typeof value.measureId === "string" &&
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value.measureId) &&
		typeof value.grantPublicKeySha256 === "string" && /^[a-f0-9]{64}$/u.test(value.grantPublicKeySha256) &&
		Object.keys(value).length === 2, drift);
}

export function checkInitialSigner(measurement: InitialMeasurement, key: KeyObject) {
	checkInitialMeasurement(measurement);
	assert(key.type === "private" && key.asymmetricKeyType === "ed25519" &&
		hash(createPublicKey(key).export({ type: "spki", format: "pem" })) === measurement.grantPublicKeySha256, drift);
}

type Container = {
	name: string; command?: string[]; args?: string[];
	env?: { name: string; value?: string }[]; envFrom?: unknown[];
};
type Pod = { spec: { containers: Container[] } };

// The fixed App has no dedicated Host. The App render or a replacement
// Pod cannot select another command, protocol or issuer for this batch.
export function checkInitialGrant(measurement: InitialMeasurement, pod: Pod) {
	checkInitialMeasurement(measurement);
	const runtimes = pod.spec.containers.filter(container => container.name === "runtime");
	const runtime = runtimes[0];
	assert(runtimes.length === 1 && runtime && runtime === pod.spec.containers[0] && !runtime.envFrom?.length, drift);
	const literal = (name: string) => {
		const entries = runtime.env?.filter(entry => entry.name === name);
		const value = entries?.[0]?.value;
		assert(entries?.length === 1 && typeof value === "string" && isDeepStrictEqual(entries[0], { name, value }), drift);
		return value;
	};
	assert(literal("AGENT_INFRA_RUNTIME_GRANT_ISSUER") === "ack-template-validation" &&
		literal("AGENT_INFRA_RUNTIME_GRANT_KEY_ID") === "ack-validation-v1" &&
		literal("AGENT_INFRA_RUNTIME_WORKER_ID") === "ack-template-validator" &&
		hash(literal("AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY")) === measurement.grantPublicKeySha256, drift);
	assert(runtime.command === undefined && runtime.args === undefined, drift);
}

type Instance = { initialMeasurement: InitialMeasurement; initialPodUid: string; initialContainerId: string };
type RunningPod = Pod & {
	metadata: { uid: string; deletionTimestamp?: string };
	status: { containerStatuses: { name: string; containerID: string; ready: boolean; restartCount: number }[] };
};

export function checkInitialRuntime(job: Instance, pod: RunningPod) {
	checkInitialGrant(job.initialMeasurement, pod);
	const statuses = pod.status?.containerStatuses?.filter(item => item.name === "runtime");
	const runtime = statuses?.[0];
	assert(job.initialPodUid && job.initialContainerId && pod.metadata?.uid === job.initialPodUid && !pod.metadata.deletionTimestamp &&
		statuses?.length === 1 && runtime?.containerID === job.initialContainerId && runtime.ready === true && runtime.restartCount === 0, drift);
}

// The job and the writer's expectation travel separately. The return path
// on the same private pipe cannot authorize a model write.
export async function readInitialMeasurement(job: Buffer): Promise<InitialMeasurement> {
	assert(process.connected && process.send, drift);
	const measurement = await new Promise<InitialMeasurement>((resolve, reject) => {
		const disconnected = () => reject(new Error(drift));
		process.once("disconnect", disconnected);
		process.once("message", value => {
			process.off("disconnect", disconnected);
			resolve(value as InitialMeasurement);
		});
		process.send!(hash(job), (error: Error | null) => { if (error) disconnected(); });
	});
	checkInitialMeasurement(measurement);
	return measurement;
}

// The first frame is the existing job or Pod handshake. Only the child
// that received this parent's start signal may return one result. A send
// callback does not prove the peer read the digest. Require the matching
// acknowledgement back on this pipe and drain until close for duplicates.
export function initialResultChannel(child: ChildProcess, stopInvalidOuterFrame?: () => void) {
	let frames = 0;
	let started = false;
	let result: unknown;
	let acknowledgement: string | undefined;
	let confirmed = false;
	child.on("message", message => {
		if (++frames === 1) return;
		if (frames === 3 && acknowledgement && message === acknowledgement) {
			confirmed = true;
			return;
		}
		if (!started || frames !== 2 || !child.connected) return;
		// A repeated handshake or incomplete report must not elicit a
		// second send from the writer. Check the envelope here and verify
		// its contents against the originals after close.
		if (stopInvalidOuterFrame && (!message || typeof message !== "object" ||
			!["turn", "cleanup", "preflightSha256", "capacitySha256"].every(key => Object.hasOwn(message, key))))
			return stopInvalidOuterFrame();
		// Let the runner close its own pipe so the creator can finish cleanup.
		// Extra frames invalidate afterClose().
		if (message && typeof message === "object") {
			result = message;
			acknowledgement = randomUUID();
		}
		child.send(acknowledgement ? [hash(JSON.stringify(message)), acknowledgement] : "invalid", error => {
			if (error) result = undefined;
		});
	});
	return {
		start() {
			assert(frames === 1 && !started && child.connected, drift);
			started = true;
		},
		afterClose() {
			return frames === 3 && confirmed ? result : undefined;
		},
	};
}

export async function sendInitialResult(result: object) {
	assert(process.connected && process.send, drift);
	const expected = hash(JSON.stringify(result));
	await new Promise<void>((resolve, reject) => {
		const disconnected = () => reject(new Error(drift));
		process.once("disconnect", disconnected);
		process.once("message", value => {
			process.off("disconnect", disconnected);
			if (!Array.isArray(value) || value.length !== 2 || value[0] !== expected ||
				typeof value[1] !== "string" || value[1].length !== 36 || !process.connected) return disconnected();
			process.send!(value[1], (error: Error | null) => { if (error) disconnected(); else resolve(); });
		});
		process.send!(result, (error: Error | null) => { if (error) disconnected(); });
	});
}

export async function runInitialMeasurement(workspace: string, file: string, job: Buffer, measurement: InitialMeasurement,
	env: NodeJS.ProcessEnv) {
	checkInitialMeasurement(measurement);
	const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...childEnv } = env;
	const child = fork(join(workspace, "deploy/ack/template-model-preflight.mjs"), [file, "--preview-diagnostics"], {
		cwd: workspace, env: childEnv, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	const expected = hash(job);
	let stderr = "";
	let matched = false;
	let timedOut = false;
	let failed = false;
	function stop() {
		if (failed) return;
		failed = true;
		child.kill();
	}
	const returned = initialResultChannel(child, stop);
	const timer = setTimeout(() => { timedOut = true; stop(); }, 20 * 60_000);
	try {
		child.stderr!.setEncoding("utf8").on("data", chunk => {
			stderr = (stderr + chunk).slice(0, preflightDiagnosticMaxLength + 1);
		});
		child.on("error", stop);
		child.once("message", received => {
			if (received !== expected || failed || !child.connected) return stop();
			matched = true;
			returned.start();
			child.send(measurement, (error: Error | null) => { if (error) stop(); });
		});
		return await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string; timedOut: boolean; result?: unknown }>(resolve => {
			child.once("close", (status, signal) => resolve({ status: failed || !matched ? null : status, signal, stderr, timedOut,
				result: returned.afterClose() }));
		});
	} finally {
		clearTimeout(timer);
	}
}
