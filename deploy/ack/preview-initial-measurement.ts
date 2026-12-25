import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, createPublicKey, type KeyObject, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { preflightDiagnosticMaxLength } from "./template-preflight-failure-codes.mjs";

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

// The job and the writer's expectation travel separately. The private pipe
// carries only a byte comparison and the identity of this measurement. It
// cannot confirm a purpose, sign a handoff or authorize a model write.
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
	const timer = setTimeout(() => { timedOut = true; stop(); }, 20 * 60_000);
	try {
		child.stderr!.setEncoding("utf8").on("data", chunk => {
			stderr = (stderr + chunk).slice(0, preflightDiagnosticMaxLength + 1);
		});
		child.on("error", stop);
		child.on("message", received => {
			if (matched || received !== expected || failed || !child.connected) return stop();
			matched = true;
			child.send(measurement, (error: Error | null) => { if (error) stop(); });
		});
		return await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string; timedOut: boolean }>(resolve => {
			child.once("close", (status, signal) => resolve({ status: failed || !matched ? null : status, signal, stderr, timedOut }));
		});
	} finally {
		clearTimeout(timer);
	}
}
