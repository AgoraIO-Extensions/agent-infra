import type { AgentManagementWritePlanV1 } from "@agent-infra/platform-core";
import { drizzle } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import observedPostgres from "./observed-postgres.js";
import { persistSessionSandboxManagementIntents } from "./session-sandbox-management.js";

export async function persistSessionRestartFixture(
	databaseUrl: string,
	agentId: string,
) {
	const occurredAt = new Date();
	const plan: AgentManagementWritePlanV1 = {
		schemaVersion: 1,
		operation: "restart_agent",
		subjectType: "agent",
		subjectId: agentId,
		expectedRevision: 1,
		state: {
			schemaVersion: 1,
			agentId,
			applicationId: "application",
			applicantId: "owner",
			status: "available",
			revision: 2,
			approvalRevision: null,
			decisionReason: null,
			serviceAvailability: null,
			desiredState: "running",
			workloadRevision: 2,
			fence: 2,
			ownerIds: ["owner"],
			availability: [],
			failureCode: null,
		},
		transition: { from: "available", to: "available", occurredAt },
		outboxIntent: {
			operation: "agent.workload.reconcile.v1",
			traceId: "management",
			requestId: "restart",
			occurredAt,
			payload: {
				schemaVersion: 1,
				agentId,
				revision: 2,
				workloadRevision: 2,
				fence: 2,
				desiredState: "running",
			},
		},
		auditEvent: {
			action: "agent.lifecycle.restarted",
			actorId: "owner",
			subjectType: "agent",
			subjectId: agentId,
			traceId: "management",
			requestId: "restart",
			occurredAt,
		},
		idempotency: { key: "restart", requestDigest: "fixture-restart" },
	};
	const client = observedPostgres(databaseUrl, { max: 1 });
	try {
		await drizzle(client).transaction((tx) =>
			persistSessionSandboxManagementIntents(tx, plan),
		);
	} finally {
		await client.end();
	}
}

/** The frozen prepare payload and allocation policy used by the Worker for this Session. */
export async function seedClaudeSessionDeploymentFixture(
	client: postgres.Sql,
	conversationId: string,
	transport?: "paseo-sdk-pod",
) {
	const imageDigest = `sha256:${"a".repeat(64)}`;
	await client`update platform.session_sandbox_allocations
		set resource_policy = coalesce(resource_policy, '{}'::jsonb) || ${client.json({ configurationRevision: 1, workloadRevision: 1, imageDigest })}::jsonb
		where conversation_id = ${conversationId}`;
	await client`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, status, trace_id)
		select 'conversation:sandbox:' || c.id || ':' || c.session_generation, 'conversation', c.id, 'conversation.sandbox.reconcile.v1',
			jsonb_build_object('schemaVersion', 1, 'conversationId', c.id, 'sessionGeneration', c.session_generation,
				'deployment', jsonb_build_object('agentId', c.agent_id, 'configRevision', 1, 'workloadRevision', 1, 'imageDigest', ${imageDigest}::text),
				'modelProjection', jsonb_build_object('schemaVersion', 4, 'agentId', c.agent_id, 'configurationRevision', 1,
					'standardTemplateBinding', ${client.json({ templateId: "claude", driver: "claude", protocol: "anthropic-messages-v1", imageDigest, ...(transport && { transport }) })}::jsonb)),
			'succeeded', 'trace-fixture' from platform.conversations c where c.id = ${conversationId}`;
}

// Explicit fixture admission; production reads must never backfill legacy rows.
export async function seedSessionSandboxFixture(
	client: postgres.Sql,
	conversationId: string,
) {
	await client`
		insert into platform.session_sandbox_allocations
			(sandbox_id, conversation_id, agent_id, actor_id, principal_type, channel_id,
			 session_generation, resource_name, workspace_scope, status, created_at, updated_at)
		select sandbox_id, id, agent_id, actor_id, principal_type, channel_id,
			session_generation, 'sandbox-' || sandbox_id, sandbox_id, 'allocated', now(), now()
		from (select c.*, gen_random_uuid()::text as sandbox_id
			from platform.conversations c where id = ${conversationId}) admitted
	`;
	await client`update platform.conversation_executions e
		set sandbox_id = s.sandbox_id from platform.session_sandbox_allocations s
		where e.conversation_id = ${conversationId} and s.conversation_id = e.conversation_id`;
	await markSessionSandboxReadyFixture(client, conversationId);
}

/** Controlled Store fixture only; these identities are not Kubernetes acceptance evidence. */
export async function markSessionSandboxReadyFixture(
	client: postgres.Sql,
	conversationId: string,
) {
	await client`update platform.session_sandbox_allocations a
		set status = 'ready', desired_state = 'running', resource_fence = greatest(1, resource_fence),
			resource_observation = jsonb_build_object('status', 'ready', 'resources',
				(select jsonb_agg(jsonb_build_object('kind', kind, 'namespace', 'fixture-sandboxes',
					'name', a.resource_name, 'uid', a.sandbox_id || '-' || kind, 'resourceVersion', '1'))
				from unnest(array['Pod','Service','ServiceAccount','PersistentVolumeClaim','NetworkPolicy','Secret']) as kind))
		where a.conversation_id = ${conversationId}`;
	// A ready Sandbox carries the policy it was prepared with. Bind it to the
	// Agent's current verified deployment unless the test already chose one.
	await client`update platform.session_sandbox_allocations a
		set resource_policy = jsonb_build_object(
			'namespace', 'fixture-sandboxes',
			'resourceConfigurationHash', w.state->'verified'->'executionCapacity'->>'resourceConfigurationHash',
			'configurationRevision', coalesce(cr.runtime_revision, ag.current_configuration_revision),
			'workloadRevision', (w.state->'verified'->'deployment'->>'workloadRevision')::bigint,
			'managementFence', m.fence,
			'imageDigest', w.state->'verified'->'deployment'->>'imageDigest')
		from platform.agents ag
		left join platform.agent_configuration_revisions cr
			on cr.agent_id = ag.id and cr.revision = ag.current_configuration_revision
		join platform.agent_applications m on m.agent_id = ag.id
		join platform.workload_reconciliations w on w.agent_id = ag.id
		where a.conversation_id = ${conversationId} and a.resource_policy is null
			and ag.id = a.agent_id
			and jsonb_typeof(w.state->'verified'->'executionCapacity') = 'object'
			and jsonb_typeof(w.state->'verified'->'deployment') = 'object'`;
	await client`update platform.outbox_items set status = 'succeeded', lease_owner = null, lease_expires_at = null
		where scope_type = 'conversation' and scope_id = ${conversationId} and operation = 'conversation.sandbox.reconcile.v1'`;
}
