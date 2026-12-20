import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { renderedCodexAcsPlacementV1 } from "./networkpolicy-enforcement.mjs";
import { privateBytesSync } from "./private-input.ts";
import { sessionRecoveryDeployment } from "./session-compute-recovery.ts";
import { admitTemplatePreflightImages, type TemplatePreflightCacheReads } from "./template-preflight-cache.ts";
import {
	runProductionMeasurement, stageProductionMeasurements, type MeasurementJob, type PreparedMeasurement,
} from "./template-preflight-measurement.ts";

const ordinaryTemplates: readonly MeasurementJob["templateId"][] = ["codex", "claude", "opencode", "pi"];
const invalidBatch = "PREFLIGHT_TEMPLATE_BINDING_INVALID";
const policyDrift = "PREFLIGHT_CAPACITY_POLICY_DRIFT";
const rejected = "TEMPLATE_PREPARATION_REJECTED";
const networkFields = ["modelEgress", "dnsEgress", "allowedPodTopologyLabelValues"] as const;
const defaultEci = { agent: "eci", session: "eci" } as const;
const normalize = (value: unknown) => JSON.parse(JSON.stringify(value));
type StageOptions = Parameters<typeof stageProductionMeasurements>[1];
type RunOptions = Parameters<typeof runProductionMeasurement>[0];
type Policy = PreparedMeasurement["target"]["policy"];
type NetworkPolicy = Pick<Policy, typeof networkFields[number]>;
type Success = Extract<Awaited<ReturnType<typeof runProductionMeasurement>>, { ok: true }>;

function readStagedJob(file: string, evidence: string) {
	assert(typeof file === "string" && !/[\r\n\0]/u.test(file), rejected);
	const directory = dirname(file);
	assert(dirname(directory) === evidence && realpathSync(file) === file, rejected);
	const owner = process.getuid?.();
	const folder = lstatSync(directory);
	const entry = lstatSync(file);
	assert(folder.isDirectory() && folder.uid === owner && (folder.mode & 0o077) === 0 &&
		entry.isFile() && entry.nlink === 1, rejected);
	const bytes = privateBytesSync(file);
	const job: MeasurementJob = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	assert(job && ordinaryTemplates.includes(job.templateId) && file === join(directory, `${job.templateId}.job.json`) &&
		job.outputDirectory === join(directory, job.templateId) && !lstatSync(job.outputDirectory, { throwIfNoEntry: false }), rejected);
	return { job, entry, bytes };
}

function capacityFields({ modelEgress, dnsEgress, allowedPodTopologyLabelValues, ...capacity }: Policy) {
	return capacity;
}

function checkCurrentJob({ job, target, candidate }: PreparedMeasurement, app: RunOptions["app"], trustedNetwork: NetworkPolicy) {
	const { binding, policy, resourceConfigurationHash } = target;
	assert((binding.driver === undefined || binding.driver === job.driver) &&
		(binding.protocol === undefined || binding.protocol === job.protocol) && binding.transport === job.transport &&
		binding.companionCpuLimitPercent === job.companionCpuLimitPercent &&
		(!("sourceSha" in target) || target.sourceSha === job.sourceCommit) &&
		(!("sourceSha" in policy) || policy.sourceSha === job.sourceCommit), invalidBatch);

	try {
		const selectedPolicy = app.templatePreflightJobCapacityPolicy(job);
		const targetPolicy = app.projectTemplatePreflightWorkerPolicy(policy);
		assert(app.workloadResourceConfigurationHashV1(selectedPolicy) === resourceConfigurationHash &&
			isDeepStrictEqual(normalize(capacityFields(selectedPolicy)), normalize(capacityFields(targetPolicy))) &&
			networkFields.every(field => isDeepStrictEqual(selectedPolicy[field], trustedNetwork[field]) &&
				(targetPolicy[field] === undefined || isDeepStrictEqual(targetPolicy[field], trustedNetwork[field]))), policyDrift);
		if (candidate) {
			const related = candidate.workerBindings.filter(row => row.templateId === job.templateId && row.imageDigest === job.imageDigest);
			assert(related.length === 1 && isDeepStrictEqual(related[0], binding) &&
				isDeepStrictEqual(candidate.releaseBinding, target.releaseBinding) &&
				(target.compute === undefined || isDeepStrictEqual(candidate.compute, target.compute)), policyDrift);
			const chosen = app.prepareDeployedTemplatePreflightJob(candidate);
			assert(chosen.resourceConfigurationHash === resourceConfigurationHash &&
				isDeepStrictEqual(normalize(chosen.job), normalize(job)), policyDrift);
		} else {
			assert(isDeepStrictEqual(normalize(app.validateTemplatePreflightJob(job)), normalize(job)), policyDrift);
		}
	} catch { throw new Error(policyDrift); }
}

function isCurrentEciCodex(measurement: PreparedMeasurement, rendered: string | undefined, sourceCommit: string) {
	if (!rendered || measurement.job.transport !== "paseo-sdk-pod" ||
		!isDeepStrictEqual(measurement.target.compute, defaultEci) ||
		!("sourceSha" in measurement.target) || measurement.target.sourceSha !== sourceCommit ||
		measurement.target.releaseBinding?.imageDigest !== measurement.job.imageDigest) return false;
	const deployment = sessionRecoveryDeployment(rendered, measurement.job.namespace);
	return deployment?.agent === "eci" && deployment.session === "eci" &&
		isDeepStrictEqual(deployment.admission, ["eci", "acs"]);
}

/** Admit and execute a complete current release batch. Only a fully successful batch can be adopted. */
export async function runCurrentTemplatePreflight({
	measurements, context, networkPolicy, caches, inputDirectory, evidenceDirectory, prepare, renderedManifest, app, env, start,
}: StageOptions & Pick<RunOptions, "app" | "env" | "start"> & {
	measurements: readonly PreparedMeasurement[];
	context: MeasurementJob["validationContext"];
	networkPolicy: NetworkPolicy;
	caches: TemplatePreflightCacheReads;
}): Promise<{ prepared: PreparedMeasurement; result: Success }[]> {
	assert(networkPolicy && typeof networkPolicy === "object" && !Array.isArray(networkPolicy), policyDrift);
	const trustedNetwork = structuredClone(networkPolicy);
	const batch = measurements.map(measurement => structuredClone(measurement));
	const first = batch[0]?.job;
	assert(first && (batch.length === 1 || batch.length === ordinaryTemplates.length), invalidBatch);
	const byTemplate = new Map(batch.map(measurement => [measurement.job.templateId, measurement]));
	assert(byTemplate.size === batch.length && batch.every(({ job, mode, target }) =>
		mode === "current" && ordinaryTemplates.includes(job.templateId) && target.binding.templateId === job.templateId &&
		target.binding.imageDigest === job.imageDigest && job.imageReference.endsWith(`@${job.imageDigest}`) &&
		job.sourceCommit === context.sourceCommit && job.namespace === context.namespace &&
		job.worktree === first.worktree && job.kubeconfig === first.kubeconfig &&
		isDeepStrictEqual(job.validationContext, context)), invalidBatch);

	admitTemplatePreflightImages({ ...caches, namespace: first.namespace, renderedManifest,
		images: batch.map(({ job }) => job.imageReference) });
	const compute = renderedManifest === undefined ? undefined : renderedCodexAcsPlacementV1(renderedManifest, first.namespace);
	const expected = compute ? ["codex"] as const : ordinaryTemplates;
	assert(batch.length === expected.length && expected.every(id => byTemplate.has(id)), invalidBatch);
	for (const measurement of batch) {
		const { job, target, candidate } = measurement;
		// With dual admission and default ECI, Codex has an explicit ECI capacity target.
		// The selected render still requires all four ordinary templates.
		const selected = compute ?? (job.templateId === "codex" && candidate &&
			isCurrentEciCodex(measurement, renderedManifest, context.sourceCommit) ? defaultEci : undefined);
		assert(target.sessionCompute === selected?.session && isDeepStrictEqual(candidate?.compute, selected) &&
			(target.compute === undefined || isDeepStrictEqual(target.compute, selected)), invalidBatch);
		checkCurrentJob(measurement, app, trustedNetwork);
	}

	const staged = await stageProductionMeasurements(batch, { inputDirectory, evidenceDirectory, prepare, renderedManifest });
	let jobs;
	try {
		const evidence = realpathSync(evidenceDirectory);
		const seen = new Set<MeasurementJob["templateId"]>();
		jobs = staged.map(file => {
			const initial = readStagedJob(file, evidence);
			const { job } = initial;
			const prepared = byTemplate.get(job.templateId);
			assert(prepared && !seen.has(job.templateId) &&
				isDeepStrictEqual(job, normalize({ ...prepared.job, outputDirectory: job.outputDirectory })), rejected);
			seen.add(job.templateId);
			return { file, prepared, initial, evidence };
		});
	} catch { throw new Error(rejected); }

	const results: { prepared: PreparedMeasurement; result: Success }[] = [];
	for (const { file, prepared, initial, evidence } of jobs) {
		try {
			const current = readStagedJob(file, evidence);
			assert(current.entry.dev === initial.entry.dev && current.entry.ino === initial.entry.ino &&
				current.bytes.equals(initial.bytes), rejected);
		} catch { throw new Error(rejected); }
		const result = await runProductionMeasurement({ measurement: prepared, jobFile: file, evidenceDirectory, env, app, start });
		if (!result.ok) throw new Error(result.code);
		assert(result.outputDirectory === initial.job.outputDirectory, rejected);
		results.push({ prepared, result });
	}
	return results;
}
