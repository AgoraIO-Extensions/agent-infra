import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, createPublicKey, type KeyObject, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { matchesTemplateDriverProtocol } from "./paseo-template.mjs";
import { p3Application, p3Deadline } from "./preview-p3-sequence.ts";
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

// Only this digest and the original measurement ID may return on the two
// private IPC hops. The digest conveys no permission to start another step.
export function isInitialReadback(measurement: InitialMeasurement, value: unknown):
	value is { measureId: string; readbackSha256: string } {
	return !!value && typeof value === "object" && "readbackSha256" in value &&
		typeof value.readbackSha256 === "string" && /^[a-f0-9]{64}$/u.test(value.readbackSha256) &&
		isDeepStrictEqual(value, { measureId: measurement.measureId, readbackSha256: value.readbackSha256 });
}

type Container = {
	name: string; image?: string; command?: string[]; args?: string[];
	env?: { name: string; value?: string }[]; envFrom?: unknown[];
};
type Pod = { spec: { containers: Container[] } };

function initialContainer(measurement: InitialMeasurement, pod: Pod) {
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
	return { runtime, literal };
}

// The fixed #6073 entry has no dedicated Host. A replacement command on
// that path must not be able to opt the Pod into another protocol.
export function checkInitialGrant(measurement: InitialMeasurement, pod: Pod) {
	const { runtime } = initialContainer(measurement, pod);
	assert(runtime.command === undefined && runtime.args === undefined, drift);
}

export type InitialHostJob = {
	namespace: string; sourceCommit: string; templateId: string; agentId: string; driver: string; transport?: string; protocol: string;
	imageReference: string; imageDigest: string; configurationRevision: string; runtimeConfigVersion: string;
	modelId: string; modelOptionId: string; reasoningLevel: string;
	initialRelay: { runId?: string; attempt?: string; executorSha?: string; pendingAt: number; deadline: number };
	initialMeasurement: InitialMeasurement;
};

// Only the executor supplies these arguments. They are not a selection flag,
// approval, or permission to submit a Turn. Never change a sidecar's entry.
function expectedHostLaunch(job: InitialHostJob) {
	const { runId, attempt, executorSha, pendingAt, deadline } = job.initialRelay;
	checkInitialMeasurement(job.initialMeasurement);
	assert(job.namespace === "agent-infra-preview-p3" && job.sourceCommit !== p3Application &&
		/^[a-f0-9]{40}$/u.test(job.sourceCommit) && executorSha && /^[a-f0-9]{40}$/u.test(executorSha) &&
		runId && /^[1-9]\d{0,15}$/u.test(runId) && attempt === "1" && matchesTemplateDriverProtocol(job) &&
		(job.transport === undefined || job.transport === "paseo-sdk-pod") &&
		Number.isSafeInteger(pendingAt) && pendingAt > 0 && pendingAt <= Date.now() &&
		Number.isSafeInteger(deadline) && pendingAt < deadline && deadline <= p3Deadline, drift);
	return {
		command: ["/bin/sh", "/app/start-runtime-host.sh"],
		args: ["--p3-preflight-v1", runId, attempt, job.templateId, job.initialMeasurement.measureId],
	};
}

export function initialHostLaunch(job: InitialHostJob) {
	const launch = expectedHostLaunch(job);
	assert(Date.now() < job.initialRelay.deadline, drift);
	return launch;
}

export function checkInitialHostLaunch(job: InitialHostJob, pod: Pod) {
	const expected = expectedHostLaunch(job);
	const { runtime, literal } = initialContainer(job.initialMeasurement, pod);
	assert(/^sha256:[a-f0-9]{64}$/u.test(job.imageDigest) && job.imageReference.endsWith("@" + job.imageDigest) &&
		literal("AGENT_INFRA_RUNTIME_AGENT_ID") === job.agentId &&
		runtime.image === job.imageReference && isDeepStrictEqual(runtime.command, expected.command) &&
		isDeepStrictEqual(runtime.args, expected.args) && literal("AGENT_INFRA_RUNTIME_DRIVER") === job.driver &&
		!runtime.env?.some(item => item.name === "AGENT_INFRA_RUNTIME_TEMPLATE_VALIDATION_POD" ||
			item.name === "AGENT_INFRA_RUNTIME_TEXT_ONLY") &&
		(job.transport === undefined ? !runtime.env?.some(item => item.name === "AGENT_INFRA_RUNTIME_TRANSPORT") :
			literal("AGENT_INFRA_RUNTIME_TRANSPORT") === job.transport), drift);
}

// The dispatch executor composes the original App render. Keep the protected
// measurement out of the App Job and never overwrite an unexpected entrypoint.
type RenderInput = {
	job: Omit<InitialHostJob, "initialRelay" | "initialMeasurement" | "agentId">;
	owner: string; textOnly?: boolean; qualificationScope?: unknown;
};
export function renderInitialTemplatePreflightPod<I extends RenderInput, R extends { pod: Pod }>(
	render: (input: I) => R, input: I, initialRelay: InitialHostJob["initialRelay"], measurement: InitialMeasurement,
) {
	const agentId = "template-validation-agent-" + input.job.templateId + "-" + input.owner.slice(0, 8);
	const job = { ...input.job, initialRelay, initialMeasurement: measurement, agentId };
	assert(job.namespace === "agent-infra-preview-p3" && !input.textOnly && !input.qualificationScope, drift);
	const rendered = render(input);
	checkInitialGrant(measurement, rendered.pod);
	if (job.sourceCommit === p3Application) return rendered;
	const { runtime } = initialContainer(measurement, rendered.pod);
	Object.assign(runtime, initialHostLaunch(job));
	checkInitialHostLaunch(job, rendered.pod);
	return rendered;
}

type Instance = { initialMeasurement: InitialMeasurement; initialPodUid: string; initialContainerId: string };
type RunningPod = Pod & {
	metadata: { uid: string; deletionTimestamp?: string };
	status: { containerStatuses: { name: string; containerID: string; ready: boolean; restartCount: number }[] };
};

function checkInstance(job: Instance, pod: RunningPod) {
	const statuses = pod.status?.containerStatuses?.filter(item => item.name === "runtime");
	const runtime = statuses?.[0];
	assert(job.initialPodUid && job.initialContainerId && pod.metadata?.uid === job.initialPodUid && !pod.metadata.deletionTimestamp &&
		statuses?.length === 1 && runtime?.containerID === job.initialContainerId && runtime.ready === true && runtime.restartCount === 0, drift);
}

export function checkInitialRuntime(job: Instance, pod: RunningPod) {
	checkInitialGrant(job.initialMeasurement, pod);
	checkInstance(job, pod);
}

export function checkInitialHostInstance(job: Instance & InitialHostJob, pod: RunningPod) {
	checkInitialHostLaunch(job, pod);
	checkInstance(job, pod);
}

// Both Ready and final readback use the first observed identity. Neither the
// Pod's argv nor an App renderer gets to choose the expected entry.
export function checkInitialInstance(job: Instance & InitialHostJob, pod: RunningPod) {
	if (job.sourceCommit === p3Application) checkInitialRuntime(job, pod);
	else checkInitialHostInstance(job, pod);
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
	let readbackSha256: string | undefined;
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
			if (matched && !failed && readbackSha256 === undefined && isInitialReadback(measurement, received)) {
				readbackSha256 = received.readbackSha256;
				return;
			}
			if (matched || received !== expected || failed || !child.connected) return stop();
			matched = true;
			child.send(measurement, (error: Error | null) => { if (error) stop(); });
		});
		return await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string; timedOut: boolean; readbackSha256?: string }>(resolve => {
			child.once("close", (status, signal) => resolve({ status: failed || !matched ? null : status, signal, stderr, timedOut,
				readbackSha256: failed ? undefined : readbackSha256 }));
		});
	} finally {
		clearTimeout(timer);
	}
}
