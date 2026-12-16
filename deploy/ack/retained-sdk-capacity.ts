import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	openCodeCompanionResourceProfileRefV1,
	parseWorkloadExecutionCapacityV1,
	workloadResourceConfigurationHashV1,
	type WorkloadExecutionCapacityV1,
	type WorkloadResourceConfigurationV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { configurationMount } from "./configuration-mount.ts";
import { readCodexWorkerTemplateBindings } from "./configuration-source-preflight.ts";
import { matchesTemplateDriverProtocol, paseoTemplateEvidence } from "./paseo-template.mjs";
import type { MeasurementAttempt } from "./preflight-attempts.ts";
import { privateBytesSync } from "./private-input.ts";
import {
	readSdkSessionRecoveryConfiguration,
	sessionRecoveryDeployment,
} from "./session-compute-recovery.ts";
import { validateCapacityBindings } from "./workload-capacity.ts";

const sdk = "paseo-sdk-pod";
const drift = "RETAINED_SDK_CAPACITY_INPUT_DRIFT";
const absent = "RETAINED_SDK_CAPACITY_MISSING";
const profileFile = "execution-capacity-profiles.json";

type ImageBinding = { templateId: string; imageDigest: string; imageRepository: string };
type ReleaseBinding = Omit<ImageBinding, "imageRepository"> & { driver: string; protocol: string; transport?: string };
type WorkerBinding = ImageBinding & ReleaseBinding;
type SessionCompute = "eci" | "acs";
type Policy = WorkloadResourceConfigurationV1 & { storageSize: string; storageClassName: string };
type ReadEvidence = (conformanceEvidenceHash: string) => Uint8Array | undefined;
export type SdkMeasurementInstallation = { clusterUid: string; namespace: string; namespaceUid: string; installationId: string };
export type RetainedSdkOriginals = {
	schemaVersion: 1;
	selectedSource: string;
	revision: number;
	archiveSha256: string;
	installation: SdkMeasurementInstallation;
	originals: { sourceSha: string; profile: WorkloadExecutionCapacityV1; receipt: string }[];
};
export type RetainedSdkMeasurement = {
	originalEvidenceHash: string;
	measurementEvidenceHash: string;
	validationEvidenceHash: string;
};
export type RetainedSdkCapacityAuthority = {
	installation: SdkMeasurementInstallation;
	measurement: {
		modelId: string;
		configurationRevision: string;
		attempts: (target: Target) => readonly MeasurementAttempt[];
		readCandidate: ReadEvidence;
	};
	/** Profiles from a protected, independently verified original release and archive. */
	originals: readonly { sourceSha: string; profile: WorkloadExecutionCapacityV1 }[];
	readValidation: ReadEvidence;
};
type PlanningInput = {
	manifest: string;
	namespace: string;
	release: Parameters<typeof readSdkSessionRecoveryConfiguration>[2];
	releaseBinding: ReleaseBinding;
	workerBindings: readonly WorkerBinding[];
	registry: {
		currentTemplates: Record<string, { repository: string; digest: string }>;
		retainedTemplates: readonly ImageBinding[];
		requiredRetainedTemplates: readonly ImageBinding[];
	};
	declaration: Uint8Array;
};
type Target = {
	binding: WorkerBinding;
	releaseBinding: ReleaseBinding;
	compute: { agent: "eci"; session: SessionCompute };
	sessionCompute: SessionCompute;
	policy: Policy;
	resourceConfigurationHash: string;
	sourceSha: string;
};

const imageKey = ({ templateId, imageRepository, imageDigest }: ImageBinding) =>
	`${templateId}:${imageRepository}@${imageDigest}`;
const byDigest = (left: WorkerBinding, right: WorkerBinding) => left.imageDigest.localeCompare(right.imageDigest);
const codexBindings = (bindings: readonly WorkerBinding[]) => bindings
	.filter(binding => binding.templateId === "codex")
	.map(({ templateId, imageDigest, imageRepository, driver, protocol, transport }) => ({
		templateId, imageDigest, imageRepository, driver, protocol, ...(transport === undefined ? {} : { transport }),
	}))
	.sort(byDigest);

function mountedBytes(value: unknown): Buffer {
	assert(typeof value === "string", drift);
	const bytes = Buffer.from(value, "base64");
	assert(bytes.length && bytes.toString("base64") === value, drift);
	return bytes;
}

export function retainedSdkCapacityTargetKey(target: { binding: { imageDigest: string }; resourceConfigurationHash: string }) {
	return `${target.binding.imageDigest}/${target.resourceConfigurationHash}`;
}

/** Read the release and the exact immutable Worker inputs from the protected production render. */
export function retainedSdkCapacityPlan({ manifest, ...inputs }: PlanningInput) {
	const { namespace, release, releaseBinding, workerBindings, registry, declaration } = inputs;
	if (namespace !== "agent-infra") return;
	const deployment = sessionRecoveryDeployment(manifest, namespace);
	if (deployment?.agent !== "eci" || !isDeepStrictEqual(deployment.admission, ["eci", "acs"])) return;
	const config = readSdkSessionRecoveryConfiguration(deployment, namespace, release);
	assert(deployment.worker.metadata.namespace === undefined || deployment.worker.metadata.namespace === namespace, drift);
	assert(config.declaration.equals(declaration), drift);
	assert.equal(configurationMount(deployment.worker.spec.template.spec, "worker").name, config.secret.metadata.name, drift);
	assert(registry, drift);
	const module = mountedBytes(config.secret.data["configuration.mjs"]).toString("utf8");
	const approvedWorker = codexBindings(readCodexWorkerTemplateBindings(module));
	assert.deepEqual(approvedWorker, codexBindings(workerBindings), drift);

	const image = registry.currentTemplates.codex;
	assert(image?.digest === config.sdkDigest && image.repository, drift);
	const binding = approvedWorker.find(row => row.imageDigest === config.sdkDigest);
	assert(binding?.imageRepository === image.repository && binding.transport === sdk &&
		releaseBinding?.templateId === "codex" && releaseBinding.imageDigest === binding.imageDigest &&
		releaseBinding.transport === sdk && matchesTemplateDriverProtocol(releaseBinding), drift);
	const allowed = new Set(registry.retainedTemplates.map(imageKey));
	const mounted = new Set(approvedWorker.map(imageKey));
	assert(registry.requiredRetainedTemplates.filter(row => row.templateId === "codex")
		.every(row => allowed.has(imageKey(row)) && mounted.has(imageKey(row))), drift);
	assert(new Set(approvedWorker.map(row => row.imageDigest)).size === approvedWorker.length &&
		approvedWorker.every(row => matchesTemplateDriverProtocol(row) && (row.transport === undefined || row.transport === sdk) &&
			(row.imageDigest === config.sdkDigest || allowed.has(imageKey(row)))), drift);

	const target = (binding: WorkerBinding, sessionCompute: SessionCompute): Target => {
		const policy: Policy = {
			...config.policy,
			...(sessionCompute === "acs" && { sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } }),
		};
		return { binding, releaseBinding, policy, sourceSha: config.source, sessionCompute,
			compute: { agent: "eci", session: sessionCompute }, resourceConfigurationHash: workloadResourceConfigurationHashV1(policy) };
	};
	const opposite = deployment.session === "eci" ? "acs" : "eci";
	const retained = approvedWorker.filter(row => row.imageDigest !== config.sdkDigest && row.transport === sdk);
	return {
		current: target(binding, deployment.session),
		retained: [target(binding, opposite), ...retained.flatMap(row => [target(row, "eci"), target(row, "acs")])],
		inputs,
	};
}

type Plan = NonNullable<ReturnType<typeof retainedSdkCapacityPlan>>;

function profilesForTarget(target: Target, profiles: readonly WorkloadExecutionCapacityV1[]) {
	const ref = target.policy.resourceProfileRef;
	return profiles.filter(row => row.imageDigest === target.binding.imageDigest &&
		(row.resourceProfileRef === ref || row.resourceProfileRef === openCodeCompanionResourceProfileRefV1(ref)) &&
		row.resourceConfigurationHash === target.resourceConfigurationHash);
}

function checkCapacityReceipt(target: Target, profile: WorkloadExecutionCapacityV1, readEvidence: ReadEvidence, sourceSha = target.sourceSha) {
	const { binding, policy, sessionCompute } = target;
	parseWorkloadExecutionCapacityV1(profile);
	const bytes = readEvidence(profile.conformanceEvidenceHash);
	assert(bytes, absent);
	// Production ACK preflight writes a flat receipt.
	const receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	assert(receipt && typeof receipt === "object" && !Array.isArray(receipt) && !Object.hasOwn(receipt, "receipt"), absent);
	validateCapacityBindings([{ source: { kind: "standard", templateId: binding.templateId } }],
		[binding], { ...policy, sourceSha }, [profile], new Map([[binding.imageDigest, bytes]]), sessionCompute);
	assert(receipt.submittedAt >= 0 && receipt.completedAt <= Date.now(), absent);
	return receipt;
}

export function parseRetainedSdkMeasurements(input: unknown, profiles: readonly WorkloadExecutionCapacityV1[]): RetainedSdkMeasurement[] {
	if (input === undefined) return [];
	assert(Array.isArray(input) && input.length <= profiles.length, drift);
	const originalHashes = new Set(profiles.map(profile => profile.conformanceEvidenceHash));
	const measured = new Set<string>();
	const originals = new Set<string>();
	const validations = new Set<string>();
	return input.map(entry => {
		assert(entry && typeof entry === "object" && Object.keys(entry).length === 3, drift);
		const { originalEvidenceHash, measurementEvidenceHash, validationEvidenceHash } = entry;
		for (const hash of [originalEvidenceHash, measurementEvidenceHash, validationEvidenceHash])
			assert(typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash), drift);
		assert(originalHashes.has(originalEvidenceHash) && !originalHashes.has(measurementEvidenceHash) &&
			!originals.has(originalEvidenceHash) && !measured.has(measurementEvidenceHash) &&
			!validations.has(validationEvidenceHash), "RETAINED_SDK_CAPACITY_AMBIGUOUS");
		originals.add(originalEvidenceHash);
		measured.add(measurementEvidenceHash);
		validations.add(validationEvidenceHash);
		return { originalEvidenceHash, measurementEvidenceHash, validationEvidenceHash };
	});
}

export function retainedSdkValidationEvidencePath(hash: string) {
	assert(/^[a-f0-9]{64}$/u.test(hash), drift);
	return `evidence/retained-sdk-validation/${hash}.json`;
}

export function retainedSdkCandidateEvidencePath(hash: string) {
	assert(/^[a-f0-9]{64}$/u.test(hash), drift);
	return `evidence/retained-sdk-candidate/${hash}.json`;
}

/** The private preflight accepts originals only from the production executor's bound inputs. */
export function readRetainedSdkOriginals(
	file: string, selectedSource: string, installation: SdkMeasurementInstallation,
): RetainedSdkOriginals {
	const input = JSON.parse(privateBytesSync(file).toString("utf8")) as RetainedSdkOriginals;
	assert(input.schemaVersion === 1 && input.selectedSource === selectedSource &&
		Number.isSafeInteger(input.revision) && input.revision > 0 &&
		/^[a-f0-9]{64}$/u.test(input.archiveSha256) && isDeepStrictEqual(input.installation, installation) &&
		Array.isArray(input.originals) && input.originals.length > 0, drift);
	const keys = new Set<string>();
	for (const { sourceSha, profile, receipt } of input.originals) {
		const original = parseWorkloadExecutionCapacityV1(profile);
		const key = JSON.stringify([original.imageDigest, original.resourceProfileRef, original.resourceConfigurationHash]);
		assert(/^[a-f0-9]{40}$/u.test(sourceSha) && sourceSha !== selectedSource &&
			typeof receipt === "string" && !keys.has(key), drift);
		const bytes = Buffer.from(receipt, "base64");
		assert(bytes.toString("base64") === receipt && createHash("sha256").update(bytes).digest("hex") === original.conformanceEvidenceHash, drift);
		keys.add(key);
	}
	return input;
}

export type RetainedSdkCapacityEvidence = RetainedSdkCapacityAuthority & { measurements: readonly RetainedSdkMeasurement[] };

/** Check the same digest, resource hash and profile tier that the Worker selects at allocation. */
export function hasRetainedSdkCapacity(
	target: Target,
	profiles: readonly WorkloadExecutionCapacityV1[],
	readEvidence: ReadEvidence,
	evidence?: RetainedSdkCapacityEvidence,
) {
	const selected = profilesForTarget(target, profiles);
	const trusted = profilesForTarget(target, (evidence?.originals ?? []).map(({ profile }) => profile));
	assert(selected.length <= 1 && trusted.length <= 1, "RETAINED_SDK_CAPACITY_AMBIGUOUS");
	const profile = selected[0];
	if (!profile) return false;
	try {
		const original = evidence?.originals.find(entry => entry.profile === trusted[0]);
		const record = evidence?.measurements.find(row => row.originalEvidenceHash === profile.conformanceEvidenceHash);
		if (!original || !evidence) {
			assert(!record && !evidence?.originals.some(({ profile }) =>
				profile.imageDigest === target.binding.imageDigest), absent);
			checkCapacityReceipt(target, profile, readEvidence);
			return true;
		}
		assert(target.binding.imageDigest !== target.releaseBinding.imageDigest && isDeepStrictEqual(profile, original.profile), drift);
		assert(original.sourceSha !== target.sourceSha, drift);
		checkCapacityReceipt(target, profile, readEvidence, original.sourceSha);
		assert(record, absent);
		const measured = checkCapacityReceipt(target, { ...profile, conformanceEvidenceHash: record.measurementEvidenceHash }, readEvidence);
		const validation = evidence.readValidation(record.validationEvidenceHash);
		assert(validation && createHash("sha256").update(validation).digest("hex") === record.validationEvidenceHash, absent);
		const receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(validation));
		const { modelId, configurationRevision, attempts, readCandidate } = evidence.measurement;
		assert(modelId && configurationRevision && receipt.modelId === modelId &&
			receipt.configurationRevision === configurationRevision &&
			receipt.modelFactSource === "protected-driver-journal", absent);
		const approvedAttempt = attempts(target).filter(({ terminal, origin }) => terminal?.outcome === "passed" &&
			terminal.capacitySha256 === record.measurementEvidenceHash && origin.validationId === receipt.executionId);
		assert(approvedAttempt.length === 1 && approvedAttempt[0]?.terminal?.outcome === "passed", absent);
		const candidateHash = approvedAttempt[0].terminal.candidateSha256;
		const candidateBytes = readCandidate(candidateHash);
		assert(candidateBytes && createHash("sha256").update(candidateBytes).digest("hex") === candidateHash, absent);
		const candidate = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(candidateBytes));
		assert(candidate.schemaVersion === 1 && candidate.templateId === target.binding.templateId &&
			candidate.driver === target.binding.driver && candidate.imageDigest === target.binding.imageDigest &&
			candidate.sourceCommit === target.sourceSha && candidate.executionId === receipt.executionId &&
			candidate.configurationRevision === configurationRevision && candidate.modelId === modelId &&
			candidate.evidenceKind === "real-runtime-model" && candidate.status === "passed" &&
			candidate.validatedAt === measured.completedAt, absent);
		assert(receipt.schemaVersion === 3 && receipt.scope === "isolated-template-real-model" &&
			receipt.templateId === target.binding.templateId && receipt.imageDigest === target.binding.imageDigest &&
			receipt.sourceCommit === target.sourceSha && receipt.terminalStatus === "completed" &&
			typeof receipt.executionId === "string" && receipt.executionId.length > 0 &&
			receipt.transport === sdk && receipt.transportEvidence === paseoTemplateEvidence(target.binding.templateId, sdk) &&
			receipt.validatedAt === measured.completedAt &&
			receipt.modelOperationCount === measured.modelOperationCount &&
			isDeepStrictEqual(receipt.validationTarget, { ...evidence.installation, sourceCommit: target.sourceSha }), absent);
		return true;
	} catch {
		return false;
	}
}

/** Rebind a formal render and verify the exact profile bytes mounted by the Worker. */
export function assertRetainedSdkCapacityMount(
	plan: Plan, manifest: string, readEvidence: ReadEvidence, archivedProfiles: Uint8Array, authority?: RetainedSdkCapacityAuthority,
) {
	const formal = retainedSdkCapacityPlan({ ...plan.inputs, manifest });
	assert(formal && isDeepStrictEqual(formal.current, plan.current) && isDeepStrictEqual(formal.retained, plan.retained), drift);
	const { namespace, release } = plan.inputs;
	const deployment = sessionRecoveryDeployment(manifest, namespace)!;
	const config = readSdkSessionRecoveryConfiguration(deployment, namespace, release);
	const bytes = mountedBytes(config.secret.data[profileFile]);
	assert(bytes.equals(archivedProfiles), "RETAINED_SDK_CAPACITY_MOUNT_DRIFT");
	const archive = JSON.parse(bytes.toString("utf8"));
	assert(archive.schemaVersion === 1 && archive.sourceSha === config.source && Array.isArray(archive.profiles), drift);
	const profiles = archive.profiles.map(parseWorkloadExecutionCapacityV1);
	const measurements = parseRetainedSdkMeasurements(archive.retainedSdkMeasurements, profiles);
	assert(!measurements.length || authority, absent);
	const targets = [formal.current, ...formal.retained];
	assert(measurements.every(({ originalEvidenceHash }) =>
		formal.retained.some(target => profilesForTarget(target, profiles)
			.some(profile => profile.conformanceEvidenceHash === originalEvidenceHash))), drift);
	for (const target of targets)
		assert(hasRetainedSdkCapacity(target, profiles, readEvidence, authority && { ...authority, measurements }), absent);
}
