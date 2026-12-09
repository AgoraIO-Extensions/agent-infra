import assert from "node:assert/strict";
import {
	piContainerResources, resourceQuantityEqualsV1, withoutAcsPodStorageAllowanceV1, withoutAcsStorageDefaultV1,
	workloadControlResourcesEqualV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { paseoTemplateBinding } from "./paseo-template.mjs";

type CapacityIdentity = {
	scope?: unknown;
	sourceCommit?: unknown;
	resourceConfigurationHash?: unknown;
	sessionRuntimePlacement?: unknown;
	computeInstanceId?: unknown;
};

export function assertTemplateCapacityComputeInstance(value: unknown, compute: "eci" | "acs", code: string) {
	const instance = compute === "acs" ? /^acs-[a-z0-9]{1,64}$/u : /^eci-[a-z0-9]{1,64}$/u;
	assert(typeof value === "string" && instance.test(value), code);
}

/** Bind a measured SDK or retained capacity result to its selected source and compute policy. */
export function assertTemplateCapacityIdentity(measured: CapacityIdentity, expected: {
	sourceSha?: string;
	resourceConfigurationHash: string;
	sessionRuntimePlacement?: unknown;
	sessionCompute?: "eci" | "acs";
}, computeDrift = "CAPACITY_COMPUTE_DRIFT") {
	if (expected.sourceSha !== undefined || expected.sessionCompute !== undefined)
		assert(measured.scope === "ack-runtime-capacity" && typeof expected.sourceSha === "string" &&
			/^[a-f0-9]{40}$/u.test(expected.sourceSha) && measured.sourceCommit === expected.sourceSha, computeDrift);
	assert.deepEqual(measured.sessionRuntimePlacement, expected.sessionRuntimePlacement, computeDrift);
	if (expected.sessionCompute !== undefined)
		assertTemplateCapacityComputeInstance(measured.computeInstanceId, expected.sessionCompute, computeDrift);
	assert.equal(measured.resourceConfigurationHash, expected.resourceConfigurationHash, "CAPACITY_RESOURCE_HASH_MISMATCH");
}

type StorageBinding = { storageSize?: unknown; storageClassName?: unknown };

/** Compare the measured PVC with the deployment's declarations outside the portable resource hash. */
export function assertTemplateCapacityStorage(
	measured: StorageBinding,
	policy: StorageBinding | undefined,
	required = false,
) {
	const { storageSize, storageClassName } = policy ?? {};
	if (required || storageSize !== undefined) {
		assert(resourceQuantityEqualsV1(storageSize, storageSize), "CAPACITY_STORAGE_SIZE_MISSING");
		assert(resourceQuantityEqualsV1(measured.storageSize, storageSize), "CAPACITY_STORAGE_SIZE_DRIFT");
	}
	if (required || storageClassName !== undefined) {
		assert(
			typeof storageClassName === "string" && /^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/.test(storageClassName),
			"CAPACITY_STORAGE_CLASS_MISSING",
		);
		assert.equal(measured.storageClassName, storageClassName, "CAPACITY_STORAGE_CLASS_DRIFT");
	}
}

type ControlResources = Parameters<typeof piContainerResources>[0];
type MeasurementResources = {
	observedResources?: ControlResources;
	observedContainerResources?: { name: string; resources: ControlResources }[];
};
type ResourcePolicy = { resources: ControlResources; sessionRuntimePlacement?: unknown };

export function assertTemplateCapacityResources(measured: MeasurementResources, policy: ResourcePolicy) {
	assert(
		workloadControlResourcesEqualV1(
			(policy.sessionRuntimePlacement as { compute?: unknown } | undefined)?.compute === "acs"
				? withoutAcsStorageDefaultV1(measured.observedResources, policy.resources)
				: measured.observedResources,
			policy.resources,
		),
		"CAPACITY_MEASURED_RESOURCES_DRIFT",
	);
}

/** The SDK Pod splits one Session allocation; ACS readbacks normalize only the proven provider storage rewrites. */
export function sdkContainerResourcesMatch(
	observed: readonly (ControlResources | undefined)[],
	total: ControlResources,
	sessionRuntimePlacement: unknown,
	companionCpuLimitPercent?: 80,
) {
	const acs = (sessionRuntimePlacement as { compute?: unknown } | undefined)?.compute === "acs";
	const expected = (["host", "pi"] as const).map((role) => piContainerResources(total, role, companionCpuLimitPercent));
	const read = acs ? withoutAcsPodStorageAllowanceV1(observed, expected) : observed;
	return read.length === expected.length && expected.every((resources, index) =>
		workloadControlResourcesEqualV1(acs ? withoutAcsStorageDefaultV1(read[index], resources) : read[index], resources));
}

export function assertSdkCapacityContainers(
	measured: MeasurementResources,
	policy: ResourcePolicy,
	templateId: string,
	companionCpuLimitPercent?: 80,
) {
	const binding = paseoTemplateBinding(templateId, "paseo-sdk-pod");
	const rows = measured.observedContainerResources;
	assert(
		Array.isArray(rows) && rows.length === 2 &&
		rows[0]?.name === "runtime" && rows[1]?.name === binding.companionName,
		"CAPACITY_PI_LAYOUT_DRIFT",
	);
	assert(
		sdkContainerResourcesMatch(
			rows.map(({ resources }) => resources), policy.resources, policy.sessionRuntimePlacement, companionCpuLimitPercent,
		),
		"CAPACITY_PI_LAYOUT_DRIFT",
	);
}
