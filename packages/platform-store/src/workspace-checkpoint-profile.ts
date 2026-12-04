import { WorkspaceCheckpointPodProfileV1Schema } from "@agent-infra/contracts/files";
import {
	type RuntimeModelProjectionV4,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import type { Transaction } from "./conversation-execution-common.js";
import { lockAgentConfiguration } from "./conversation-execution-sql.js";
import {
	decodePersistedWorkloadStateV1,
	verifiedSessionDeploymentV1,
} from "./workload-reconciliation.js";

export function approvedWorkspaceCheckpointProfile(
	deployment: {
		imageDigest: string;
		runtimeManifest: { interactionMode: string };
	},
	template: RuntimeModelProjectionV4["standardTemplateBinding"],
) {
	const configured = process.env.PLATFORM_PI_WORKSPACE_CHECKPOINT_PROFILE_JSON;
	if (
		!configured ||
		template.templateId !== "pi" ||
		template.driver !== "pi" ||
		deployment.runtimeManifest.interactionMode !== "platform-adapter"
	)
		return undefined;
	const profile = WorkspaceCheckpointPodProfileV1Schema.parse(
		JSON.parse(configured),
	);
	return template.imageRepository &&
		template.imageDigest === deployment.imageDigest &&
		profile.templateImage ===
			`${template.imageRepository}@${template.imageDigest}`
		? profile
		: undefined;
}

/** The caller is admitting a new allocation in the Conversation transaction. */
export async function readApprovedWorkspaceCheckpointProfile(
	tx: Transaction,
	agentId: string,
) {
	if (!process.env.PLATFORM_PI_WORKSPACE_CHECKPOINT_PROFILE_JSON)
		return undefined;
	const agent = await lockAgentConfiguration(tx, agentId);
	if (
		agent?.runtimeConfiguration?.source.kind !== "standard" ||
		agent.runtimeConfiguration.source.templateId !== "pi" ||
		agent.runtimeConfiguration.secrets.length
	)
		return undefined;
	const [workload] = await tx<
		{ state: unknown }[]
	>`select state from platform.workload_reconciliations where agent_id = ${agentId} for share`;
	const decoded = decodePersistedWorkloadStateV1(workload?.state, agentId);
	const state = decoded?.state;
	if (
		!state ||
		decoded.legacy ||
		state.phase !== "ready" ||
		!state.verified ||
		!state.verifiedRevision ||
		state.sourceConfigurationRevision !== agent.runtimeConfiguration.revision
	)
		return undefined;
	return approvedWorkspaceCheckpointProfile(
		verifiedSessionDeploymentV1(state.verified),
		validateRuntimeModelProjectionV4(
			state.verified.modelProjection,
			agent.runtimeConfiguration,
		).standardTemplateBinding,
	);
}
