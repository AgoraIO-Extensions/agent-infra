import { isDeepStrictEqual } from "node:util";
import type { RuntimeSkillEvidenceEventV1 } from "@agent-infra/contracts/runtime";
import { AgentWorkloadDesiredV1Schema } from "@agent-infra/contracts/workload";
import {
	type CodexWorkspaceSummaryReleaseV1,
	codexWorkspaceSummaryRefV1,
	matchesWorkspaceSummaryEvidenceV1,
	validateRuntimeModelProjectionV4,
} from "@agent-infra/model-catalog";
import type {
	ConversationExecutionAuthorityV1,
	SessionSandboxBindingV1,
	SessionSandboxVerifiedPolicyV1,
} from "@agent-infra/platform-core";
import type { Transaction } from "./conversation-execution-common.js";
import { lockAgentConfiguration } from "./conversation-execution-sql.js";
import { readPaseoStdioSessionBindingV1 } from "./preview-candidate-admission.js";
import {
	decodePersistedWorkloadStateV1,
	verifiedSessionDeploymentV1,
} from "./workload-reconciliation.js";

/** Only creation calls this, after the original user admission and idempotency reservation. */
export async function captureCodexWorkspaceSummaryAllocation(
	tx: Transaction,
	authority: ConversationExecutionAuthorityV1,
	sandbox: SessionSandboxBindingV1,
	release: CodexWorkspaceSummaryReleaseV1,
) {
	const boundary = authority.taskBoundary;
	if (
		boundary?.principal.kind !== "user" ||
		boundary.principal.id !== authority.actorId ||
		boundary.agentId !== authority.agentId ||
		boundary.channelId !== "web" ||
		authority.channelId !== "web" ||
		boundary.agentAuthorizationRevision !== authority.authorizationRevision ||
		sandbox.principal.id !== authority.actorId ||
		sandbox.agentId !== authority.agentId ||
		sandbox.generation !== 1
	)
		return;
	const agent = await lockAgentConfiguration(tx, sandbox.agentId);
	const configuration = agent?.runtimeConfiguration;
	if (
		!configuration ||
		agent.authorizationRevision !== authority.authorizationRevision ||
		configuration.source.kind !== "standard" ||
		configuration.source.templateId !== "codex" ||
		configuration.source.imageDigest !== release.binding.imageDigest
	)
		return;
	const [row] = await tx<
		{ state: unknown }[]
	>`select state from platform.workload_reconciliations
		where agent_id=${sandbox.agentId} and not exists(select 1 from platform.platform_user_disables where user_id=${authority.actorId})
		for share`;
	try {
		const decoded = decodePersistedWorkloadStateV1(row?.state, sandbox.agentId);
		if (
			!decoded ||
			decoded.legacy ||
			decoded.state.phase !== "ready" ||
			!decoded.state.verified ||
			decoded.state.sourceConfigurationRevision !== configuration.revision ||
			!isDeepStrictEqual(decoded.state.verified.configuration, configuration)
		)
			return;
		const verified = decoded.state.verified;
		const deployment = verifiedSessionDeploymentV1(verified);
		const projection = validateRuntimeModelProjectionV4(
			verified.modelProjection,
			configuration,
		);
		if (
			deployment.agentId !== sandbox.agentId ||
			deployment.desiredState !== "running" ||
			deployment.runtimeManifest.interactionMode !== "platform-adapter" ||
			deployment.configRevision !== configuration.revision ||
			deployment.imageDigest !== release.binding.imageDigest ||
			!isDeepStrictEqual(projection.standardTemplateBinding, release.binding)
		)
			return;
		const reference = codexWorkspaceSummaryRefV1(
			release,
			sandbox,
			authority.authorizationRevision,
			configuration.revision,
			deployment.workloadRevision,
		);
		if (reference) return { reference, release };
	} catch {
		return;
	}
}

/** The original audit retains the complete publication. A new catalog cannot repair a missing allocation. */
export async function readCodexWorkspaceSummaryAllocation(
	tx: Transaction,
	conversationId: string,
	agentId: string,
	executionId: string,
) {
	const rows = await tx<
		{
			sandbox_id: string;
			actor_id: string;
			authorization_revision: string;
			generation: string;
			resource_name: string;
			workspace_scope: string;
			binding: {
				reference: string;
				release: CodexWorkspaceSummaryReleaseV1;
			} | null;
			policy: SessionSandboxVerifiedPolicyV1 | null;
			deployment: unknown;
			projection: unknown;
		}[]
	>`
		select s.sandbox_id,c.actor_id,c.authorization_revision,s.session_generation::text as generation,s.resource_name,s.workspace_scope,
			a.details->'codexWorkspaceSummary' as binding,s.resource_policy as policy,
			o.payload->'deployment' as deployment,o.payload->'modelProjection' as projection
		from platform.conversations c
		join platform.session_sandbox_allocations s on s.conversation_id=c.id and s.agent_id=c.agent_id
			and s.actor_id=c.actor_id and s.principal_type=c.principal_type and s.channel_id=c.channel_id
			and s.session_generation=c.session_generation
		join platform.conversation_audit_events a on a.conversation_id=c.id and a.action='conversation.sandbox.allocated'
			and a.execution_id is null and a.agent_id=c.agent_id and a.actor_id=c.actor_id
			and a.details->>'sandboxId'=s.sandbox_id and a.details->>'sessionGeneration'=s.session_generation::text
			and a.details ? 'codexWorkspaceSummary' and not (a.details ? 'paseoStdioCandidate')
		join platform.outbox_items o on o.scope_id=c.id and o.scope_type='conversation'
			and o.operation='conversation.sandbox.reconcile.v1' and o.payload->>'conversationId'=c.id
			and o.payload->>'sessionGeneration'=s.session_generation::text
		where c.id=${conversationId} and c.agent_id=${agentId} and c.channel_id='web' and c.principal_type='user'
			and not exists(select 1 from platform.conversation_audit_events duplicate where duplicate.conversation_id=c.id
				and duplicate.action=a.action and duplicate.id<>a.id)
			and exists(select 1 from platform.conversation_executions e
				join platform.task_authorization_records t on t.execution_id=e.execution_id and t.revoked_at is null
				join platform.outbox_items selection on selection.id='conversation:native-capability:' || e.execution_id
					and selection.operation='conversation.native-capability.invoke.v1'
					and selection.scope_type='conversation' and selection.scope_id=e.conversation_id
				where e.execution_id=${executionId} and e.conversation_id=c.id and e.sandbox_id=s.sandbox_id
				and e.session_generation=s.session_generation and e.authorization_revision=c.authorization_revision
				and e.agent_id=c.agent_id and e.actor_id=c.actor_id and e.channel_id=c.channel_id and e.principal_type=c.principal_type
				and (select count(*)=1 from platform.idempotency_records i where i.scope_type='conversation'
					and i.command_type='native-capability.invoke' and i.scope_id=c.id and i.status='completed' and i.actor_id=c.actor_id
					and i.result#>>'{plan,executionId}'=e.execution_id and i.result#>>'{plan,turnId}'=e.turn_id
					and i.result#>>'{plan,agentId}'=c.agent_id and i.result#>>'{plan,actorId}'=c.actor_id
					and i.result#>>'{plan,channelId}'=c.channel_id and i.result#>>'{plan,conversationId}'=c.id
					and i.result#>>'{plan,sessionGeneration}'=e.session_generation::text
					and i.result#>>'{plan,outbox,id}'=selection.id and i.result#>>'{plan,capability,kind}'='skill'
					and i.result#>>'{plan,capability,name}'='workspace-summary'
					and i.result#>>'{plan,capability,source,name}'='fixed-deployment'
					and i.result#>>'{plan,capability,source,version}'=selection.payload->>'capabilitySourceVersion'
					and i.result#>>'{plan,capability,id}'=selection.payload->>'capabilityId'
					and i.result#>>'{plan,capability,directoryRevision}'=selection.payload->>'directoryRevision'
					and i.result#>>'{plan,parametersDigest}'=selection.payload->>'parametersDigest'))
		limit 2`;
	const row = rows.length === 1 ? rows[0] : undefined;
	if (!row?.binding || !row.policy || row.policy.namespace !== "agent-infra")
		return;
	const { binding, policy } = row;
	try {
		const deployment = AgentWorkloadDesiredV1Schema.parse(row.deployment);
		const projection = validateRuntimeModelProjectionV4(row.projection);
		if (
			deployment.agentId !== agentId ||
			deployment.configRevision !== policy.configurationRevision ||
			deployment.workloadRevision !== policy.workloadRevision ||
			deployment.imageDigest !== policy.imageDigest ||
			deployment.desiredState !== "running" ||
			deployment.runtimeManifest.interactionMode !== "platform-adapter" ||
			projection.agentId !== agentId ||
			projection.configurationRevision !== policy.configurationRevision ||
			!isDeepStrictEqual(
				projection.standardTemplateBinding,
				binding.release.binding,
			) ||
			policy.imageDigest !== binding.release.binding.imageDigest
		)
			return;
		const reference = codexWorkspaceSummaryRefV1(
			binding.release,
			{
				schemaVersion: 1,
				sandboxId: row.sandbox_id,
				sessionId: conversationId,
				agentId,
				principal: { kind: "user", id: row.actor_id },
				channelId: "web",
				generation: Number(row.generation),
				resourceName: row.resource_name,
				workspaceScope: row.workspace_scope,
			},
			row.authorization_revision,
			policy.configurationRevision,
			policy.workloadRevision,
		);
		if (reference && reference === binding.reference) return binding;
	} catch {
		return;
	}
}

export async function matchesOriginalSkillEvidence(
	tx: Transaction,
	conversationId: string,
	agentId: string,
	executionId: string,
	payload: Omit<RuntimeSkillEvidenceEventV1["payload"], "fact">,
	release?: CodexWorkspaceSummaryReleaseV1,
) {
	const candidate = await readPaseoStdioSessionBindingV1(
		tx,
		conversationId,
		agentId,
	);
	if (candidate)
		return (
			!release &&
			candidate.provider === payload.provider &&
			candidate.sourceCommit === payload.sourceCommit
		);
	if (!release || !matchesWorkspaceSummaryEvidenceV1(release, payload))
		return false;
	const original = await readCodexWorkspaceSummaryAllocation(
		tx,
		conversationId,
		agentId,
		executionId,
	);
	return isDeepStrictEqual(original?.release, release);
}
