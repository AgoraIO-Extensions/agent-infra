import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { readCapacityResults } from "./retained-capacity.ts";
import type { RetainedSdkCapacityAuthority } from "./retained-sdk-capacity.ts";
import { drivers, fail, parseCacheJson, protocol, type CacheInputs, type CapacityTarget, type SdkTarget, type TemplateId } from "./template-preflight-cache-inputs.ts";

type Results = ReturnType<typeof readCapacityResults>;

/** Project exactly the tuple a protected measurement may register, without constructing a writable job. */
export function cacheMeasurementTuples(inputs: CacheInputs, targets: CapacityTarget[]) {
	if (!targets.length) return [];
	const { capacity, context, policy, workerBindings, jobPreparation, tool, compute } = inputs;
	const settings = inputs.settings(true);
	if (!tool || !jobPreparation) return fail();
	return targets.map(target => {
		const { imageDigest } = target.binding;
		const templateId = target.binding.templateId as TemplateId;
		const entry = settings.templates[templateId];
		const placement = target.compute ? target.policy.sessionRuntimePlacement : policy.sessionRuntimePlacement;
		const job = {
			namespace: context.namespace, sourceCommit: context.sourceCommit, templateId, driver: drivers[templateId], protocol: protocol(templateId), imageDigest,
			...(placement && { sessionRuntimePlacement: placement }),
			modelId: entry.modelId, modelOptionId: entry.modelOptionId, reasoningLevel: entry.reasoningLevel,
			configurationRevision: entry.configurationRevision, runtimeConfigVersion: entry.runtimeConfigVersion,
			approvedRelayOrigin: settings.approvedRelayOrigin, expectedResourceLimits: capacity.resources.limits,
			expectedNodePrefix: settings.expectedNodePrefix, expectedReply: settings.expectedReply, placement: settings.placement,
			resourceProfileRef: capacity.resourceProfileRef, resources: capacity.resources, storageSize: capacity.storageSize,
			storageClassName: capacity.storageClassName, modelEgress: capacity.modelEgress, dnsEgress: capacity.dnsEgress,
			allowedPodTopologyLabelValues: capacity.allowedPodTopologyLabelValues,
			...(capacity.codexSessionExecutor === undefined ? {} : { codexSessionExecutor: capacity.codexSessionExecutor }),
			...(capacity.workspaceSnapshotEgress === undefined ? {} : { workspaceSnapshotEgress: capacity.workspaceSnapshotEgress }),
		};
		const jobCompute = target.compute ?? compute;
		if (jobCompute) {
			const selected = jobPreparation.selectDeployedTemplatePreflightPolicy({
				templateId, imageDigest, compute: jobCompute, releaseBinding: target.releaseBinding, workerBindings,
				policy: target.compute ? { ...policy, sessionRuntimePlacement: job.sessionRuntimePlacement } : policy,
			});
			if (selected.resourceConfigurationHash !== target.resourceConfigurationHash) fail("PREFLIGHT_CAPACITY_POLICY_DRIFT");
			delete job.sessionRuntimePlacement;
			Object.assign(job, selected.fields);
		} else if (target.binding.transport !== undefined) Object.assign(job, { transport: target.binding.transport });
		return tool.projectProductionMeasurement(job, context, jobPreparation.templatePreflightJobCapacityPolicy(job), jobCompute?.agent);
	});
}

/** Load only the original attempt records and adoption for this selected retained SDK plan. */
export async function readCacheLedger(inputs: CacheInputs, { requireAdoption = false } = {}) {
	const proofFile = process.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
	const originals = process.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE;
	const { sdkPlan, sdk, executorFile, tool } = inputs;
	if (!sdkPlan || (!proofFile && !originals)) return;
	if (!tool || !sdk || !executorFile) return fail("PREFLIGHT_PROTECTED_PLAN_DRIFT");
	const proof = proofFile ? (await tool.readProductionPreflightProtection()).proof : undefined;
	if (proof && proof.sourceCommit !== inputs.sourceSha) fail("PREFLIGHT_PROTECTED_PLAN_DRIFT");
	const { createPreflightAttemptStore, measurementTupleKey, preflightResultSecret }: typeof import("./preflight-attempts.ts") =
		await import(pathToFileURL(executorFile("deploy/ack/preflight-attempts.ts") ?? fail()).href);
	const { privateBytesSync }: typeof import("./private-input.ts") =
		await import(pathToFileURL(executorFile("deploy/ack/private-input.ts") ?? fail()).href);
	const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG ?? "";
	const store = createPreflightAttemptStore(args => {
		if (!isDeepStrictEqual(args, ["get", "secret", preflightResultSecret, "-o", "json"])) fail();
		return execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", "-n", "agent-infra-deployer", ...args],
			{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
	});
	const planned = new Set(proof?.measurementKeys);
	const key = sdk.retainedSdkCapacityTargetKey;
	const tuples = cacheMeasurementTuples(inputs, sdkPlan.retained);
	const tupleKeys = new Map(sdkPlan.retained.map((target, index) => [key(target), measurementTupleKey(tuples[index]!)]));
	const keyOf = (target: SdkTarget) => tupleKeys.get(key(target)) ?? fail("PREFLIGHT_PROTECTED_PLAN_DRIFT");
	const records = await store.readForTuples(tuples);
	function attempts(target: SdkTarget) {
		const tuple = keyOf(target);
		const isPlanned = planned.has(tuple);
		const attempts = (records.get(tuple) ?? []).filter(record =>
			(isPlanned && !requireAdoption) || record.adoptedArchiveSha256 !== undefined);
		if (!isPlanned) return attempts;
		const file = join(dirname(proofFile!), "preflight-adoptions", tuple + ".json");
		if (!existsSync(file)) return [];
		const row = parseCacheJson(privateBytesSync(file));
		if (measurementTupleKey(row.tuple) !== tuple || !/^[0-9a-f-]{36}$/u.test(row.attemptId)) fail("PREFLIGHT_PROTECTED_PLAN_DRIFT");
		return attempts.filter(attempt => attempt.attemptId === row.attemptId && attempt.origin.run === proof!.run &&
			attempt.origin.attempt === proof!.attempt && attempt.origin.planSha256 === proof!.planSha256);
	}
	return {
		attempts,
		includes: (target: SdkTarget) => planned.has(keyOf(target)),
		completed(target: SdkTarget, { profiles, measurements }: Results) {
			const matching = profiles.filter(profile => profile.imageDigest === target.binding.imageDigest &&
				profile.resourceProfileRef === target.policy.resourceProfileRef &&
				profile.resourceConfigurationHash === target.resourceConfigurationHash);
			if (matching.length !== 1) return false;
			const hash = matching[0]!.conformanceEvidenceHash;
			const measured = measurements.find(row => row.originalEvidenceHash === hash)?.measurementEvidenceHash ?? hash;
			return attempts(target).some(attempt => attempt.terminal?.outcome === "passed" && attempt.terminal.capacitySha256 === measured);
		},
	};
}

export type Ledger = NonNullable<Awaited<ReturnType<typeof readCacheLedger>>>;

export function cacheSdkAuthority(
	inputs: CacheInputs, ledger: Ledger | undefined, readResult: (file: string) => Buffer,
	onCandidate: (path: string) => void,
): RetainedSdkCapacityAuthority | undefined {
	const file = process.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE;
	const { sdk, sdkPlan, context, secrets } = inputs;
	if (file === undefined || !sdkPlan) return;
	if (!isAbsolute(file) || !sdk?.readRetainedSdkOriginals || !ledger) return fail("RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	const { sourceCommit, ...installation } = context;
	try {
		const { originals } = sdk.readRetainedSdkOriginals(file, sourceCommit, installation);
		const { modelId, configurationRevision } = inputs.settings(true).templates.codex;
		return {
			installation, originals,
			readValidation: hash => readResult(join(secrets, sdk.retainedSdkValidationEvidencePath(hash))),
			measurement: { modelId, configurationRevision, attempts: ledger.attempts, readCandidate: hash => {
				const path = sdk.retainedSdkCandidateEvidencePath(hash);
				const bytes = readResult(join(secrets, path));
				onCandidate(path);
				return bytes;
			} },
		};
	} catch { return fail("RETAINED_SDK_CAPACITY_INPUT_DRIFT"); }
}
