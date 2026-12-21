import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
	parseWorkloadExecutionCapacityV1,
	workloadResourceConfigurationHashV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { configurationMount } from "./configuration-mount.ts";
import { readCodexWorkerTemplateBindings } from "./configuration-source-preflight.ts";
import { matchesTemplateDriverProtocol } from "./paseo-template.mjs";
import {
	absent, drift, hasRetainedSdkCapacity, parseRetainedSdkMeasurements, profilesForTarget, sdk,
	type ImageBinding, type Policy, type ReadEvidence, type ReleaseBinding,
	type RetainedSdkCapacityAuthority, type SessionCompute, type Target, type WorkerBinding,
} from "./retained-sdk-evidence.ts";
import {
	readSdkSessionRecoveryConfiguration,
	sessionRecoveryDeployment,
} from "./session-compute-recovery.ts";

export {
	hasRetainedSdkCapacity, parseRetainedSdkMeasurements, readRetainedSdkOriginals,
	retainedSdkCandidateEvidencePath, retainedSdkCapacityTargetKey, retainedSdkValidationEvidencePath,
	type RetainedSdkCapacityAuthority, type RetainedSdkCapacityEvidence, type RetainedSdkMeasurement,
	type RetainedSdkOriginals, type SdkMeasurementInstallation,
} from "./retained-sdk-evidence.ts";

const profileFile = "execution-capacity-profiles.json";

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
