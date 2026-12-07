import { createHash } from "node:crypto";
import type { SessionSandboxReserveWorkloadV1 } from "./session-sandbox-reserves.js";
import type { WorkloadExecutionCapacityV1 } from "./workload-resource-configuration.js";

export type SessionRecoveryWriterTemplateV1 = {
	readonly templateId: string;
	readonly imageDigest: string;
	readonly driver?: string;
	readonly transport?: string;
};

export type SessionRecoveryConversationAdmissionsV1 = {
	readonly defaults: readonly string[];
	readonly scoped: Readonly<Record<string, readonly string[]>>;
};

export type SessionRecoveryReserveWriterStateV1 = {
	accepting: boolean;
	heldClaimSha256?: string;
	createAttemptSha256?: string;
	independentCodexExecutor?: boolean;
	workload?: SessionSandboxReserveWorkloadV1;
	templateBindingSha256s?: readonly string[];
};

/** Match a live loop to the exact delivery without persisting its raw resource ID. */
export function sessionRecoveryClaimSha256V1(
	id: string,
	deliveryFence: number | string,
) {
	return createHash("sha256")
		.update(JSON.stringify([id, String(deliveryFence)]))
		.digest("hex");
}

type EffectiveWriterConfiguration = {
	readonly reserveSha256: string | null;
} & (
	| { readonly component: "platform-api" }
	| {
			readonly component: "platform-worker";
			readonly selectedResourceHash: string;
			readonly agentCompute: "eci" | "acs";
			readonly profiles: readonly WorkloadExecutionCapacityV1[];
			readonly templateBindings: readonly SessionRecoveryWriterTemplateV1[];
	  }
);

/** Normalize the writing inputs shared by protected release readback and the running process. */
export function sessionRecoveryEffectiveConfigurationSha256V1(
	input: EffectiveWriterConfiguration,
) {
	const common = [1, input.component, input.reserveSha256] as const;
	const value =
		input.component === "platform-api"
			? common
			: [
					...common,
					input.selectedResourceHash,
					input.agentCompute,
					input.profiles
						.map((profile) =>
							JSON.stringify([
								profile.imageDigest,
								profile.resourceProfileRef,
								profile.resourceConfigurationHash,
								profile.maximumConcurrentExecutions,
								profile.conformanceEvidenceHash,
							]),
						)
						.sort(),
					input.templateBindings
						.map((binding) =>
							JSON.stringify([
								binding.templateId,
								binding.imageDigest,
								binding.driver ?? null,
								binding.transport ?? null,
							]),
						)
						.sort(),
				];
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Keep Agent identity and scoped template material inside the process. */
export function sessionRecoveryScopedWriterConfigurationSha256V1(
	bindings: ReadonlyMap<string, readonly SessionRecoveryWriterTemplateV1[]>,
) {
	const projection = [...bindings.entries()]
		.map(([agentId, entries]) =>
			JSON.stringify([
				agentId,
				entries
					.map(({ templateId, imageDigest, driver, transport }) =>
						JSON.stringify([
							templateId,
							imageDigest,
							driver ?? null,
							transport ?? null,
						]),
					)
					.sort(),
			]),
		)
		.sort();
	return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

export function sessionRecoveryWriterPodUidV1(
	environment: Readonly<Record<string, string | undefined>>,
) {
	const value = environment.PLATFORM_SESSION_RECOVERY_WRITER_POD_UID;
	return value && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
		? value
		: undefined;
}
