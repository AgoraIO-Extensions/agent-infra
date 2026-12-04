import {
	WorkspaceCheckpointDeploymentApprovalV1Schema,
	type WorkspaceCheckpointPodProfileV1,
} from "@agent-infra/contracts/files";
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
	profile: WorkspaceCheckpointPodProfileV1 | undefined,
	deployment: {
		imageDigest: string;
		runtimeManifest: { interactionMode: string };
	},
	template: RuntimeModelProjectionV4["standardTemplateBinding"],
) {
	if (
		!profile ||
		template.templateId !== "pi" ||
		template.driver !== "pi" ||
		deployment.runtimeManifest.interactionMode !== "platform-adapter"
	)
		return undefined;
	return template.imageRepository &&
		template.imageDigest === deployment.imageDigest &&
		profile.templateImage ===
			`${template.imageRepository}@${template.imageDigest}`
		? profile
		: undefined;
}

export async function readWorkspaceCheckpointDeploymentApproval(
	tx: Transaction,
) {
	const [row] = await tx<{ profile: unknown; revision: number }[]>`
		select profile, revision::float8 as revision from platform.workspace_checkpoint_deployment_profiles where template_id='pi' for share
	`;
	return row
		? WorkspaceCheckpointDeploymentApprovalV1Schema.parse(row)
		: undefined;
}

/** The caller is admitting a new allocation in the Conversation transaction. */
export async function readApprovedWorkspaceCheckpointProfile(
	tx: Transaction,
	agentId: string,
) {
	const profile = (await readWorkspaceCheckpointDeploymentApproval(tx))
		?.profile;
	if (!profile) return undefined;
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
		profile,
		verifiedSessionDeploymentV1(state.verified),
		validateRuntimeModelProjectionV4(
			state.verified.modelProjection,
			agent.runtimeConfiguration,
		).standardTemplateBinding,
	);
}
