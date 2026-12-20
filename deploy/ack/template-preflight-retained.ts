import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resourceQuantityEqualsV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { matchesTemplateDriverProtocol } from "./paseo-template.mjs";
import { retainedCapacityReceipt, unknownFailureCode } from "./retained-capacity.ts";
import { retainedConcurrency, runRetainedTasks } from "./retained-preflight-scheduler.ts";
import { type PreparedMeasurement, runProductionMeasurement } from "./template-preflight-measurement.ts";
import { groupRetainedCapacityOutcomes } from "./workload-capacity.ts";

type RunOptions = Parameters<typeof runProductionMeasurement>[0];
type Target = PreparedMeasurement["target"] & { sourceSha?: string };
type App = RunOptions["app"];
type Policy = Target["policy"];
type NetworkPolicy = Pick<Policy, typeof networkFields[number]>;
type MeasurementSuccess = Extract<Awaited<ReturnType<typeof runProductionMeasurement>>, { ok: true }>;
type Receipt = ReturnType<typeof retainedCapacityReceipt>;
type ReceiptWrite = { suffix: string; runFileName: string; receipt: Receipt; bytes: Buffer };
type Outcome =
	| { status: "failed"; attempts: 0 | 1; code: string }
	| { status: "measured"; attempts: 1; conformanceEvidenceHash: string };
type Options<Measurement extends PreparedMeasurement> = Pick<RunOptions, "app" | "env" | "evidenceDirectory" | "start" | "launchChecks"> & {
	measurements: readonly Measurement[];
	context: PreparedMeasurement["job"]["validationContext"];
	resourceProfileRef: string;
	/** Network fields resolved from the protected inputs for this run. */
	networkPolicy: NetworkPolicy;
	requestedConcurrency?: number;
	preflightLocalPort?: unknown;
	now?: () => Date;
	/** Resolve true only after the selected archive confirms this entry. */
	store(measurement: Measurement, result: MeasurementSuccess): boolean | Promise<boolean>;
	/** Resolve only after writing the run receipt and the retained evidence copy. */
	writeReceipt(output: ReceiptWrite): void | Promise<void>;
};

const templates = new Set(["codex", "claude", "opencode", "pi"]);
const source = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const resourceHash = /^[a-f0-9]{64}$/u;
const invalidBatch = "RETAINED_CAPACITY_BATCH_INVALID";
const outputNotPrivate = "PREFLIGHT_OUTPUT_NOT_PRIVATE";
const maxConcurrent = 4;
const portSlots = 125;
const sdk = "paseo-sdk-pod";
const computes = new Set(["eci", "acs"]);
const networkFields = ["modelEgress", "dnsEgress", "allowedPodTopologyLabelValues"] as const;

function privateDirectory(path: string) {
	try {
		const state = lstatSync(path);
		if (!isAbsolute(path) || !state.isDirectory() || state.uid !== process.getuid?.() || state.mode & 0o077) {
			throw new Error();
		}
		return realpathSync(path);
	} catch {
		throw new Error(outputNotPrivate);
	}
}

function reserveOutput(root: string, path: string, reserved: Set<string>) {
	try {
		if (!isAbsolute(path) || resolve(path) !== path || /[\r\n\0]/u.test(path)) throw new Error();
		const parent = privateDirectory(dirname(path));
		const child = relative(root, parent);
		if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`)) throw new Error();
		const output = join(parent, basename(path));
		for (const artifact of [output, `${output}.protected-job.json`, `${output}.log`]) {
			if (reserved.has(artifact) || lstatSync(artifact, { throwIfNoEntry: false })) throw new Error();
			reserved.add(artifact);
		}
	} catch {
		throw new Error(outputNotPrivate);
	}
}

function targetKey(
	{ binding, resourceConfigurationHash }: Pick<PreparedMeasurement["target"], "binding" | "resourceConfigurationHash">,
) {
	return `${binding.templateId}/${binding.imageDigest}/${resourceConfigurationHash}`;
}

function sharedRunInputs(job: PreparedMeasurement["job"]) {
	const { worktree, kubeconfig, relayKeyFile, grantPrivateKeyFile, runtimeServiceTokenFile, operatorApprovalRef } = job;
	return { worktree, kubeconfig, relayKeyFile, grantPrivateKeyFile, runtimeServiceTokenFile, operatorApprovalRef };
}

function capacityFields({ modelEgress, dnsEgress, allowedPodTopologyLabelValues, storageSize, ...capacity }: Policy) {
	return capacity;
}

function sameCapacity(left: Policy, right: Policy) {
	return (left.storageSize === right.storageSize || resourceQuantityEqualsV1(left.storageSize, right.storageSize)) &&
		isDeepStrictEqual(capacityFields(left), capacityFields(right));
}

function sameJob(left: PreparedMeasurement["job"], right: PreparedMeasurement["job"]) {
	return isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)));
}

function validatePreparedTarget(
	{ job, target, candidate }: PreparedMeasurement,
	selectedSource: string,
	app: App,
	trustedNetwork: NetworkPolicy,
) {
	const { binding, releaseBinding, compute, sessionCompute, resourceConfigurationHash, sourceSha } = target as Target;
	const jobPolicy = app.templatePreflightJobCapacityPolicy(job);
	const policy = app.projectTemplatePreflightWorkerPolicy(target.policy);
	const jobSession = jobPolicy.sessionRuntimePlacement?.compute ?? "eci";
	const policySource = "sourceSha" in target.policy ? target.policy.sourceSha : undefined;
	if (
		!matchesTemplateDriverProtocol(binding) || binding.driver !== job.driver || binding.protocol !== job.protocol ||
		binding.transport !== job.transport || binding.companionCpuLimitPercent !== job.companionCpuLimitPercent ||
		(job.transport !== undefined && (job.templateId !== "codex" || job.transport !== sdk)) ||
		(sessionCompute !== undefined && sessionCompute !== jobSession) ||
		(policySource !== undefined && policySource !== selectedSource) ||
		!sameCapacity(policy, jobPolicy) ||
		!networkFields.every(field => isDeepStrictEqual(jobPolicy[field], trustedNetwork[field]) &&
			(policy[field] === undefined || isDeepStrictEqual(policy[field], trustedNetwork[field]))) ||
		app.workloadResourceConfigurationHashV1(jobPolicy) !== resourceConfigurationHash
	) {
		throw new Error(invalidBatch);
	}
	const historical = sourceSha !== undefined || (job.transport === sdk && compute !== undefined);
	if (historical && (
		sourceSha !== selectedSource || job.transport !== sdk || !candidate ||
		releaseBinding?.transport !== sdk || compute?.agent !== "eci" || compute.session !== sessionCompute
	)) {
		throw new Error(invalidBatch);
	}
	if (!candidate) {
		if (compute || !sameJob(app.validateTemplatePreflightJob(job), job)) throw new Error(invalidBatch);
		return;
	}

	const nativeEci = "retainedNativeEci" in job && job.retainedNativeEci === true;
	const workerBindings = candidate.workerBindings.filter(
		(row) => row.templateId === binding.templateId && row.imageDigest === binding.imageDigest,
	);
	const candidatePolicy = app.projectTemplatePreflightWorkerPolicy(candidate.trustedPolicy);
	if (
		!computes.has(candidate.compute.agent) || !computes.has(candidate.compute.session) ||
		(compute && !isDeepStrictEqual(compute, candidate.compute)) ||
		(!nativeEci && candidate.compute.session !== jobSession) ||
		!releaseBinding || releaseBinding.templateId !== binding.templateId || !digest.test(releaseBinding.imageDigest) ||
		!matchesTemplateDriverProtocol(releaseBinding) || !isDeepStrictEqual(releaseBinding, candidate.releaseBinding) ||
		workerBindings.length !== 1 || !isDeepStrictEqual(binding, workerBindings[0]) ||
		!sameCapacity(
			policy,
			{
				...candidatePolicy,
				...(nativeEci && { sessionRuntimePlacement: jobPolicy.sessionRuntimePlacement }),
			},
		) ||
		!networkFields.every(field => isDeepStrictEqual(candidatePolicy[field], trustedNetwork[field]))
	) {
		throw new Error(invalidBatch);
	}
	const recomputed = app.prepareDeployedTemplatePreflightJob(candidate);
	if (recomputed.resourceConfigurationHash !== resourceConfigurationHash ||
		!sameJob(recomputed.job, job)) throw new Error(invalidBatch);
}

function validateBatch<Measurement extends PreparedMeasurement>(
	measurements: readonly Measurement[],
	{ context, resourceProfileRef, evidenceDirectory, env, app, networkPolicy }: Pick<Options<Measurement>, "context" | "resourceProfileRef" | "evidenceDirectory" | "env" | "app" | "networkPolicy">,
) {
	const first = measurements[0]?.job;
	if (!first) throw new Error(invalidBatch);
	try {
		const parsed = app.parseTarget(context);
		if (!parsed.success || !isDeepStrictEqual(parsed.data, context) ||
			!source.test(context.sourceCommit) || !resourceProfileRef) throw new Error();
	} catch {
		throw new Error(invalidBatch);
	}
	const shared = sharedRunInputs(first);
	if (
		shared.worktree !== env.AGENT_INFRA_SOURCE_WORKTREE || shared.kubeconfig !== env.KUBECONFIG ||
		shared.relayKeyFile !== env.AGENT_INFRA_RELAY_KEY_FILE
	) {
		throw new Error(invalidBatch);
	}

	const root = privateDirectory(evidenceDirectory);
	const reserved = new Set<string>();
	const keys = new Set<string>();
	const groupDigests = new Set<string>();
	for (const { job, target, mode, candidate } of measurements) {
		const { binding, resourceConfigurationHash } = target;
		const key = targetKey(target);
		const groupDigest = `${resourceConfigurationHash}/${binding.imageDigest}`;
		if (
			mode !== "retained" || !templates.has(binding.templateId) || !digest.test(binding.imageDigest) ||
			!resourceHash.test(resourceConfigurationHash) || keys.has(key) || groupDigests.has(groupDigest) ||
			job.sourceCommit !== context.sourceCommit || job.namespace !== context.namespace ||
			!isDeepStrictEqual(job.validationContext, context) || !isDeepStrictEqual(sharedRunInputs(job), shared) ||
			job.templateId !== binding.templateId || job.imageDigest !== binding.imageDigest ||
			job.resourceProfileRef !== resourceProfileRef || target.policy.resourceProfileRef !== resourceProfileRef ||
			(candidate && (
				candidate.job.sourceCommit !== job.sourceCommit || candidate.job.namespace !== job.namespace ||
				!isDeepStrictEqual(candidate.job.validationContext, context) ||
				!isDeepStrictEqual(sharedRunInputs(candidate.job), shared) ||
				candidate.job.templateId !== job.templateId || candidate.job.imageDigest !== job.imageDigest ||
				candidate.job.outputDirectory !== job.outputDirectory
			))
		) {
			throw new Error(invalidBatch);
		}
		keys.add(key);
		groupDigests.add(groupDigest);
		reserveOutput(root, job.outputDirectory, reserved);
		try {
			validatePreparedTarget({ job, target, mode, candidate }, context.sourceCommit, app, networkPolicy);
		} catch {
			throw new Error(invalidBatch);
		}
	}
}

function failure(code: string, attempts: 0 | 1): Extract<Outcome, { status: "failed" }> {
	return { status: "failed", attempts, code };
}

/** Measure and save the already selected retained jobs once, under the caller's production lease and private run. */
export async function runRetainedPreflight<Measurement extends PreparedMeasurement>(options: Options<Measurement>) {
	const { measurements, context, resourceProfileRef, networkPolicy, requestedConcurrency, preflightLocalPort,
		evidenceDirectory, env, app, start, launchChecks, store, writeReceipt, now = () => new Date() } = options;
	const receipts: ReceiptWrite[] = [];
	const writtenReceipts: string[] = [];
	if (measurements.length === 0) return { ok: true, code: null, receipts, writtenReceipts };
	if (!networkPolicy || typeof networkPolicy !== "object" || Array.isArray(networkPolicy)) throw new Error(invalidBatch);
	if (requestedConcurrency !== undefined && (
		!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1 || requestedConcurrency > maxConcurrent
	)) {
		throw new Error("RETAINED_CAPACITY_CONCURRENCY_INVALID");
	}
	const concurrency = retainedConcurrency(requestedConcurrency, preflightLocalPort);
	if (concurrency > 1 && measurements.length > portSlots) throw new Error("RETAINED_CAPACITY_PORT_RANGE_EXHAUSTED");

	const batch = structuredClone(measurements);
	const selectedContext = structuredClone(context);
	const childEnv = { ...env };
	validateBatch(batch, {
		context: selectedContext, resourceProfileRef, evidenceDirectory, env: childEnv, app,
		networkPolicy: structuredClone(networkPolicy),
	});
	const targets = batch.map(({ target: { binding, resourceConfigurationHash } }) =>
		({ binding: { ...binding }, resourceConfigurationHash }));
	const startedAt = now().toISOString();
	let storage: Promise<unknown> = Promise.resolve();
	const { results } = await runRetainedTasks<Measurement, { outcome: Outcome }>(
		batch, concurrency, async (measurement, index) => {
			const result = await runProductionMeasurement({
				measurement, evidenceDirectory, env: childEnv, app, start, launchChecks,
				portSlot: concurrency > 1 ? index : undefined,
			}).catch(() => undefined);
			if (!result) return { outcome: failure(unknownFailureCode, 0), stopAdmission: true };
			if (!result.ok) return { outcome: failure(result.code, result.attempts), stopAdmission: true };
			const { conformanceEvidenceHash } = result.profile;
			const save = storage.then(async () => {
				try {
					return await store(measurement, result) === true;
				} catch {
					return false;
				}
			});
			storage = save;
			if (!await save) return { outcome: failure("PREFLIGHT_PROFILE_STORE_FAILED", 1), stopAdmission: true };
			return { outcome: { status: "measured", attempts: 1, conformanceEvidenceHash } };
		},
	);
	const batchOutcomes = new Map(targets.map((target, index) =>
		[targetKey(target), results[index]?.outcome ?? failure("RETAINED_CAPACITY_NOT_RUN", 0)]));
	const finishedAt = now().toISOString();
	for (const { resourceConfigurationHash, targets: groupTargets, outcomes, suffix } of
		groupRetainedCapacityOutcomes(targets, batchOutcomes, targetKey)) {
		const receipt = retainedCapacityReceipt({
			sourceSha: selectedContext.sourceCommit, namespace: selectedContext.namespace, resourceProfileRef,
			startedAt, finishedAt, resourceConfigurationHash, targets: groupTargets, outcomes,
		});
		receipts.push({
			suffix, runFileName: `retained-capacity${suffix}.json`,
			receipt, bytes: Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`),
		});
	}
	for (const output of receipts) {
		try {
			await writeReceipt(output);
			writtenReceipts.push(output.suffix);
		} catch {
			return { ok: false, code: "RETAINED_CAPACITY_RECEIPT_WRITE_FAILED", receipts, writtenReceipts };
		}
	}
	const incomplete = receipts.some(({ receipt }) => receipt.failed > 0);
	return { ok: !incomplete, code: incomplete ? "RETAINED_CAPACITY_INCOMPLETE" : null, receipts, writtenReceipts };
}
