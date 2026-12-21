import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { WorkloadResourceConfigurationV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { privateJson } from "./private-input.ts";
import { failureCode, unknownFailureCode, unknownReleaseFailureCode } from "./retained-capacity.ts";
import { productionTemplatePreflightFailureCodes } from "./template-preflight-failure-codes.mjs";
import { measuredCapacityProfile, type MeasurementReceiptApp } from "./template-preflight-measurement-receipts.ts";

const ids = ["codex", "claude", "opencode", "pi"] as const;
type TemplateId = typeof ids[number];
type Compute = { agent: "eci" | "acs"; session: "eci" | "acs" };
type Image = { repository: string; digest: string };
type Lane = { images?: { pullPrefix?: string; pullSecret?: string } };
type Model = { configurationRevision: string; modelId: string; modelOptionId: string; reasoningLevel: string; runtimeConfigVersion: string };
type Policy = WorkloadResourceConfigurationV1 & {
	storageSize?: string; storageClassName?: string; modelEgress?: unknown; dnsEgress?: unknown; allowedPodTopologyLabelValues?: unknown;
};
type Settings = {
	imagePullSecret?: string; approvedRelayOrigin: string; expectedReply?: string; expectedNodePrefix?: string;
	placement?: unknown; podReadyTimeoutSeconds?: number; templates: Partial<Record<TemplateId, Model>>;
};
type Context = { sourceCommit: string; clusterUid: string; namespace: string; namespaceUid: string; installationId: string };
type Binding = {
	templateId: string; imageDigest: string; imageRepository?: string;
	driver?: string; protocol?: string; transport?: string; companionCpuLimitPercent?: number;
};
type Target = {
	binding: Binding; policy: Policy; resourceConfigurationHash: string;
	compute?: Compute; sessionCompute?: "eci" | "acs"; releaseBinding?: Binding;
};
type Material = { stamp: string; worktree: string; kubeconfig: string; relayKeyFile: string; grantPrivateKeyFile: string; runtimeServiceTokenFile: string };
export type MeasurementJob = Policy & Model & Omit<Material, "stamp"> & {
	schemaVersion: 1; scope: "isolated-template-real-model"; namespace: string; sourceCommit: string; templateId: TemplateId;
	driver: string; protocol: string; imageDigest: string; imageReference: string; imagePullSecret?: string;
	outputDirectory: string; operatorApprovalRef: string; validationContext: Context; expectedResourceLimits: Policy["resources"]["limits"];
	approvedRelayOrigin: string; expectedReply?: string; expectedNodePrefix?: string; placement?: unknown; podReadyTimeoutSeconds?: number;
	transport?: string; companionCpuLimitPercent?: number;
};
type Candidate = {
	job: MeasurementJob; compute: Compute; releaseBinding?: Binding; workerBindings: readonly Binding[]; trustedPolicy: Policy;
};
type JobApp = {
	validateTemplatePreflightJob(job: unknown): MeasurementJob;
	prepareDeployedTemplatePreflightJob(candidate: Candidate): { job: MeasurementJob; resourceConfigurationHash: string };
	projectTemplatePreflightWorkerPolicy(policy: Policy): Policy;
	templatePreflightJobCapacityPolicy(job: MeasurementJob): Policy;
	workloadResourceConfigurationHashV1(policy: Policy): string;
};
type Pull = (lane: Lane, template: TemplateId, image: Image, publishedSecret?: string, codexExecutor?: boolean) =>
	{ image: Image; imagePullSecret?: string };
type PullInput = {
	lane: Lane; target: Pick<Target, "binding">; publishedImages: Partial<Record<TemplateId, Image>>;
	publishedPullSecret?: string; codexExecutor: boolean;
};
type JobInput = Omit<PullInput, "codexExecutor" | "publishedPullSecret"> & {
	target: Target; settings: Settings; context: Context; policy: Policy; compute?: Compute;
	material: Material; outputDirectory: string; workerBindings: readonly Binding[]; mode: "current" | "retained";
};
export type PreparedMeasurement = { job: MeasurementJob; target: Target; mode: JobInput["mode"]; candidate?: Candidate };
const sha = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const hash = /^[a-f0-9]{64}$/u;
const privatePath = (path: string) => isAbsolute(path) && !/[\r\n\0]/u.test(path);
const clean = (job: MeasurementJob) => JSON.parse(JSON.stringify(job)) as MeasurementJob;
const writePrivate = (file: string, object: unknown) => {
	writeFileSync(file, JSON.stringify(object, null, 2) + "\n", { mode: 0o600, flag: "wx" });
	return file;
};
function privateDirectory(path: string) {
	assert(privatePath(path), "PREFLIGHT_OUTPUT_NOT_PRIVATE");
	const observed = lstatSync(path);
	assert(observed.isDirectory() && observed.uid === process.getuid?.() && (observed.mode & 0o077) === 0,
		"PREFLIGHT_OUTPUT_NOT_PRIVATE");
	return realpathSync(path);
}

function privateEvidence(path: string) {
	const directory = privateDirectory(path);
	let tracked = false;
	try {
		tracked = execFileSync("git", ["--no-optional-locks", "-C", directory, "rev-parse", "--is-inside-work-tree"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true";
	} catch { /* A scratch directory has no enclosing checkout. */ }
	assert(!tracked, "PREFLIGHT_OUTPUT_INSIDE_WORKTREE");
	return directory;
}

function inside(directory: string, path: string) {
	const location = relative(directory, path);
	return location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location);
}
function templateId(value: string): TemplateId {
	assert(ids.includes(value as TemplateId), "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	return value as TemplateId;
}

/** Use the existing selected deployment's image mapper for both published and retained digests. */
export function selectMeasurementImage(input: PullInput, pull: Pull) {
	const id = templateId(input.target.binding.templateId);
	const releaseImage = input.publishedImages[id];
	const imageDigest = input.target.binding.imageDigest;
	assert(releaseImage && digest.test(imageDigest), "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const { image, imagePullSecret } = pull(input.lane, id, { ...releaseImage, digest: imageDigest },
		input.publishedPullSecret, input.codexExecutor);
	assert(image?.digest === imageDigest && /^[a-z0-9][a-z0-9.:/_-]+$/u.test(image.repository),
		"PREFLIGHT_TEMPLATE_BINDING_INVALID");
	return { imageReference: `${image.repository}@${imageDigest}`, imagePullSecret };
}

function candidateJob(app: JobApp, candidate: Candidate, expectedHash: string) {
	const prepared = app.prepareDeployedTemplatePreflightJob(candidate);
	assert(prepared.resourceConfigurationHash === expectedHash, "PREFLIGHT_CAPACITY_POLICY_DRIFT");
	return prepared.job;
}

const retainedTransportUnsupported = "RETAINED_SDK_TRANSPORT_UNSUPPORTED";

function checkRetainedTransport(mode: PreparedMeasurement["mode"], binding: Pick<Binding, "templateId" | "transport">) {
	assert(mode !== "retained" || binding.templateId === "codex" || binding.transport === undefined,
		retainedTransportUnsupported);
}

/** Prepare one job from the selected App and environment bindings, without starting a measurement. */
export function prepareProductionMeasurement(input: JobInput, app: JobApp, pull: Pull): PreparedMeasurement {
	const { target, settings, context, policy, material, outputDirectory, workerBindings, mode } = input;
	const id = templateId(target.binding.templateId);
	const imageDigest = target.binding.imageDigest;
	const model = settings.templates[id];
	const { stamp, ...paths } = material;
	assert(context.namespace === "agent-infra" && sha.test(context.sourceCommit) &&
		Object.values(paths).every(privatePath) && privatePath(outputDirectory), "PREFLIGHT_TARGET_INVALID");
	assert(model && hash.test(target.resourceConfigurationHash) &&
		(mode === "current" ? imageDigest === input.publishedImages[id]?.digest : imageDigest !== input.publishedImages[id]?.digest || !!target.compute),
		"PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const bindings = workerBindings.filter(row => row.templateId === id && row.imageDigest === imageDigest);
	assert(bindings.length === 1 && isDeepStrictEqual(bindings[0], target.binding), "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	checkRetainedTransport(mode, target.binding);
	const placement = target.compute ? target.policy.sessionRuntimePlacement : policy.sessionRuntimePlacement;
	const job: MeasurementJob = {
		...policy, ...model, ...paths,
		...selectMeasurementImage({ ...input, publishedPullSecret: settings.imagePullSecret,
			codexExecutor: policy.codexSessionExecutor !== undefined }, pull),
		schemaVersion: 1, scope: "isolated-template-real-model", namespace: context.namespace,
		sourceCommit: context.sourceCommit, templateId: id, driver: id === "opencode" ? "acp" : id,
		protocol: id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1", imageDigest,
		sessionRuntimePlacement: placement, outputDirectory, operatorApprovalRef: `agent-infra-prod-template-preflight-${stamp}`,
		validationContext: context, approvedRelayOrigin: settings.approvedRelayOrigin, expectedResourceLimits: policy.resources.limits,
		expectedReply: settings.expectedReply, expectedNodePrefix: settings.expectedNodePrefix,
		placement: settings.placement, podReadyTimeoutSeconds: settings.podReadyTimeoutSeconds,
	};
	const compute = target.compute ?? input.compute;
	if (!compute) {
		const prepared = legacyJob(app, { ...job, transport: target.binding.transport,
			companionCpuLimitPercent: target.binding.companionCpuLimitPercent }, target.resourceConfigurationHash);
		return { job: prepared, target, mode };
	}
	const trustedPolicy = app.projectTemplatePreflightWorkerPolicy(policy);
	const candidate: Candidate = { job, compute, releaseBinding: target.releaseBinding, workerBindings,
		trustedPolicy: target.compute ? { ...trustedPolicy, sessionRuntimePlacement: placement } : trustedPolicy };
	return { job: candidateJob(app, candidate, target.resourceConfigurationHash), candidate, target, mode };
}

function legacyJob(app: JobApp, job: MeasurementJob, expectedHash: string) {
	const prepared = app.validateTemplatePreflightJob(job);
	assert(app.workloadResourceConfigurationHashV1(app.templatePreflightJobCapacityPolicy(prepared)) === expectedHash,
		"PREFLIGHT_CAPACITY_POLICY_DRIFT");
	return prepared;
}

type PrepareCurrent = typeof import("./prepare-template-preflight.ts").prepareTemplatePreflight;

/** Stage the selected App's complete ordinary batch before the caller admits any of its jobs. */
export async function stageProductionMeasurements(jobs: readonly PreparedMeasurement[], {
	inputDirectory, evidenceDirectory, renderedManifest, prepare,
}: { inputDirectory: string; evidenceDirectory: string; renderedManifest?: string; prepare: PrepareCurrent }) {
	const inputs = privateEvidence(inputDirectory);
	const evidence = privateEvidence(evidenceDirectory);
	const first = jobs[0]?.job;
	assert(first && jobs.every(({ mode }) => mode === "current") &&
		new Set(jobs.map(({ job }) => job.templateId)).size === jobs.length, "PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const files = jobs.map(({ job }) => writePrivate(join(inputs, `${job.templateId}.job.json`), job));
	const manifest = Object.fromEntries(jobs.map(({ job }) => [job.templateId, {
		repository: job.imageReference.slice(0, -(job.imageDigest.length + 1)), digest: job.imageDigest,
	}]));
	const list = writePrivate(join(inputs, "jobs.json"), { schemaVersion: 1, jobs: files });
	const images = writePrivate(join(inputs, "templates-amd64.json"), {
		schemaVersion: 1, commitSha: first.sourceCommit, platform: "linux/amd64", images: manifest,
	});
	const bootstrap = writePrivate(join(inputs, "target.json"), first.validationContext);
	try {
		const staged = await prepare(list, images, evidence, first.worktree, first.sourceCommit, first.kubeconfig,
			first.namespace, bootstrap, undefined, renderedManifest);
		assert(staged.length === jobs.length && new Set(staged).size === staged.length, "PREFLIGHT_TEMPLATE_BINDING_INVALID");
		return staged;
	} catch { throw new Error("TEMPLATE_PREPARATION_REJECTED"); }
}

function readLogTail(file: string) {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		assert(info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0, "PREFLIGHT_OUTPUT_NOT_PRIVATE");
		const length = info.size;
		const bytes = Buffer.alloc(Math.min(length, 8192));
		readSync(fd, bytes, 0, bytes.length, length - bytes.length);
		return bytes;
	} finally { closeSync(fd); }
}

function protectedFailure(log: string, fallback: string) {
	const code = failureCode(readLogTail(log), fallback);
	return productionTemplatePreflightFailureCodes.has(code) || code === "ACK_TEMPLATE_PREFLIGHT_FAILED" ||
		/^ACK_TEMPLATE_PREFLIGHT_[A-Z_]+_(?:NOT_FOUND|PERMISSION_DENIED|ALREADY_EXISTS|NO_SPACE|TIMEOUT|CONNECTION_ERROR|ABORTED|RENEWAL_TIMEOUT)$/u.test(code)
		? code : fallback;
}

const preparationFailures = new Set([
	"PREFLIGHT_OUTPUT_NOT_PRIVATE", "PREFLIGHT_OUTPUT_INSIDE_WORKTREE", "PREFLIGHT_CANDIDATE_JOB_DRIFT", "PREFLIGHT_CAPACITY_POLICY_DRIFT",
	"TEMPLATE_PREPARATION_REJECTED", "RETAINED_CAPACITY_PORT_RANGE_EXHAUSTED", retainedTransportUnsupported,
	"PREFLIGHT_CAPACITY_DECLARATION_INVALID", "PREFLIGHT_RELEASE_SOURCE_MISMATCH", "PREFLIGHT_INSTALLATION_INVALID",
	"PREFLIGHT_NAMESPACE_READ_FAILED", "PREFLIGHT_CLUSTER_MISMATCH", "PREFLIGHT_NAMESPACE_MISMATCH",
	"PREFLIGHT_SOURCE_INVALID", "PREFLIGHT_KUBECONFIG_INVALID", "PREFLIGHT_RELAY_FILE_INVALID", "PREFLIGHT_RETAINED_LAYOUT_DRIFT",
]);

function invokeProtected(args: string[], cwd: string, env: NodeJS.ProcessEnv, file: string, start: typeof spawn) {
	const log = openSync(file, "wx", 0o600);
	return new Promise<boolean>(resolve => {
		try {
			const child = start(process.execPath, args, { cwd, env, stdio: ["ignore", log, log] });
			child.once("error", () => resolve(false));
			child.once("close", status => resolve(status === 0));
		} catch { resolve(false); }
		finally { closeSync(log); }
	});
}

/** Execute once through the existing protected command. The scheduler owns admission and the protected tool owns recovery. */
export async function runProductionMeasurement({
	measurement, jobFile, evidenceDirectory, env, portSlot, app, start = spawn, launchChecks,
}: {
	measurement: PreparedMeasurement; jobFile?: string; evidenceDirectory: string; env: NodeJS.ProcessEnv; portSlot?: number;
	app: JobApp & MeasurementReceiptApp; start?: typeof spawn;
	/** Revalidate the selected source and target, then confirm local pins in the launch turn. */
	launchChecks?: { verify(): Promise<void>; confirm(): void };
}) {
	const fallback = measurement.mode === "retained" ? unknownFailureCode : unknownReleaseFailureCode;
	const failed = (code: string, attempts: 0 | 1) => ({ ok: false as const, stopAdmission: true as const, attempts, code });
	const tool = fileURLToPath(new URL("./template-model-preflight.mjs", import.meta.url));
	const executor = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
	const { job: original, candidate, target } = measurement;
	let launched = false;
	try {
		checkRetainedTransport(measurement.mode, target.binding);
		const evidence = privateEvidence(evidenceDirectory);
		if (jobFile !== undefined)
			assert(privatePath(jobFile) && inside(evidence, realpathSync(jobFile)), "PREFLIGHT_OUTPUT_NOT_PRIVATE");
		const job = jobFile === undefined ? clean(original) : app.validateTemplatePreflightJob(await privateJson(jobFile));
		checkRetainedTransport(measurement.mode, job);
		const folder = privateDirectory(dirname(job.outputDirectory));
		assert(privatePath(job.outputDirectory) && inside(evidence, folder) &&
			!existsSync(job.outputDirectory), "PREFLIGHT_OUTPUT_NOT_PRIVATE");
		assert(measurement.mode !== "current" || jobFile !== undefined, "TEMPLATE_PREPARATION_REJECTED");
		assert(portSlot === undefined || (measurement.mode === "retained" && Number.isSafeInteger(portSlot) && portSlot >= 0 && portSlot < 125),
			"RETAINED_CAPACITY_PORT_RANGE_EXHAUSTED");
		const recomputed = candidate ? { ...candidate, job: { ...candidate.job, outputDirectory: job.outputDirectory } } : undefined;
		const expected = recomputed ? candidateJob(app, recomputed, target.resourceConfigurationHash) :
			legacyJob(app, { ...original, outputDirectory: job.outputDirectory }, target.resourceConfigurationHash);
		assert(isDeepStrictEqual(clean(job), clean(expected)) && isDeepStrictEqual(clean(job), clean({ ...original, outputDirectory: job.outputDirectory })),
			"PREFLIGHT_CANDIDATE_JOB_DRIFT");
		assert(env.AGENT_INFRA_PRODUCTION_PHASE === "apply" && env.AGENT_INFRA_PRODUCTION_IDENTITY === "direct-oidc" &&
			privatePath(env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE ?? "") &&
			executor === realpathSync(env.GITHUB_WORKSPACE ?? "") && job.namespace === "agent-infra" &&
			job.worktree === env.AGENT_INFRA_SOURCE_WORKTREE && job.kubeconfig === env.KUBECONFIG &&
			job.relayKeyFile === env.AGENT_INFRA_RELAY_KEY_FILE, "PREFLIGHT_PROTECTED_APP_DRIFT");

		if (launchChecks) {
			await launchChecks.verify();
			launchChecks.confirm();
		}
		const request = writePrivate(job.outputDirectory + ".protected-job.json", recomputed ?? { job });
		const log = job.outputDirectory + ".log";
		const childEnv: NodeJS.ProcessEnv = { ...env, ACK_SOURCE_SHA: job.sourceCommit, ACK_KUBECONFIG: job.kubeconfig, ACK_NAMESPACE: job.namespace };
		delete childEnv.NODE_OPTIONS;
		delete childEnv.NODE_PATH;
		if (portSlot !== undefined) childEnv.AGENT_INFRA_PREFLIGHT_PORT = String(35000 + 8 * portSlot);
		launched = true;
		if (!await invokeProtected(["--experimental-strip-types", tool, "--production-job", request], executor, childEnv, log, start))
			return failed(protectedFailure(log, fallback), 1);
		try {
			privateDirectory(job.outputDirectory);
			const measured = await measuredCapacityProfile(job, target, measurement.mode, app);
			return { ok: true as const, attempts: 1 as const, job, ...measured };
		} catch {
			return failed(measurement.mode === "retained" ? "RETAINED_CAPACITY_MEASUREMENT_INVALID" : "TEMPLATE_CAPACITY_RECEIPT_MISMATCH", 1);
		}
	} catch (error) {
		const code = error instanceof Error ? error.message : fallback;
		return failed(preparationFailures.has(code) || productionTemplatePreflightFailureCodes.has(code) ? code : fallback, launched ? 1 : 0);
	}
}
