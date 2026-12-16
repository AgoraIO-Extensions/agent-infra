import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
	parseWorkloadExecutionCapacityV1,
	type WorkloadExecutionCapacityV1,
} from "@agent-infra/platform-core";
import {
	type StandardTemplateModelBindingV1,
	validateStandardTemplateModelBindingsV1,
} from "./projection.js";

export type SdkSessionWriteApprovalV1 = {
	readonly binding: StandardTemplateModelBindingV1;
	readonly profile: WorkloadExecutionCapacityV1;
};

export function isCodexSdkSessionBindingV1(
	binding: StandardTemplateModelBindingV1 | undefined,
) {
	return (
		binding?.templateId === "codex" &&
		binding.driver === "codex" &&
		binding.transport === "paseo-sdk-pod"
	);
}

export function allowsSdkSessionWriteV1(
	approvals: readonly SdkSessionWriteApprovalV1[] | undefined,
	binding: StandardTemplateModelBindingV1 | undefined,
	capacity: WorkloadExecutionCapacityV1 | undefined,
) {
	return (
		!approvals ||
		!isCodexSdkSessionBindingV1(binding) ||
		approvals.some(
			(approval) =>
				isDeepStrictEqual(approval.binding, binding) &&
				isDeepStrictEqual(approval.profile, capacity),
		)
	);
}

export async function readSdkSessionWriteApprovalsV1(
	file: string,
	expectedSha256?: string,
	phase?: string,
): Promise<readonly SdkSessionWriteApprovalV1[] | undefined> {
	const invalid = "SDK_SESSION_WRITE_APPROVALS_INVALID";
	if (
		(phase !== undefined && phase !== "compatibility" && phase !== "enabled") ||
		(phase === "compatibility" && expectedSha256 === undefined) ||
		(phase === "enabled" && expectedSha256 !== undefined)
	)
		throw new Error(invalid);
	let bytes: Buffer;
	try {
		bytes = await readFile(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (expectedSha256 === undefined) return undefined;
		throw new Error(invalid);
	}
	if (
		bytes.length > 1024 * 1024 ||
		expectedSha256 !== createHash("sha256").update(bytes).digest("hex")
	)
		throw new Error(invalid);
	try {
		const { schemaVersion, approvals } = JSON.parse(bytes.toString("utf8"));
		if (
			schemaVersion !== 1 ||
			!Array.isArray(approvals) ||
			approvals.length > 128
		)
			throw new Error(invalid);
		const keys = new Set();
		return approvals.map(({ binding: rawBinding, profile: rawProfile }) => {
			const [binding] = validateStandardTemplateModelBindingsV1([rawBinding]);
			const profile = parseWorkloadExecutionCapacityV1(rawProfile);
			const key = JSON.stringify([
				profile.imageDigest,
				profile.resourceProfileRef,
				profile.resourceConfigurationHash,
			]);
			if (
				!isCodexSdkSessionBindingV1(binding) ||
				binding!.imageDigest !== profile.imageDigest ||
				keys.has(key)
			)
				throw new Error(invalid);
			keys.add(key);
			return { binding: binding!, profile };
		});
	} catch {
		throw new Error(invalid);
	}
}
