import { randomUUID } from "node:crypto";
import type { openPostgresTestClient } from "./postgres-test.js";
import { seedSessionSandboxFixture } from "./session-sandbox.fixture.js";

export async function seedWorkspaceCheckpointExecution(
	sql: ReturnType<typeof openPostgresTestClient>,
	actorId = "checkpoint-owner",
) {
	const sessionId = randomUUID();
	const executionId = randomUUID();
	const operationId = randomUUID();
	await sql`insert into platform.conversations
		(id, agent_id, actor_id, channel_id, status, session_generation, authorization_revision)
		values (${sessionId}, 'checkpoint-agent', ${actorId}, 'web', 'active', 1, 'auth-original')`;
	await sql`insert into platform.conversation_executions
		(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id, status,
			session_generation, authorization_revision, created_at)
		values (${executionId}, ${sessionId}, 'checkpoint-agent', ${actorId}, 'web',
			${executionId}, 'processing', 1, 'auth-original', now())`;
	await seedSessionSandboxFixture(sql, sessionId);
	await sql`update platform.session_sandbox_allocations
		set workspace_storage='checkpoint', checkpoint_last_sequence=1,
			resource_policy=jsonb_build_object('namespace', 'fixture-sandboxes')
		where conversation_id=${sessionId}`;
	await sql`update platform.conversation_executions
		set required_checkpoint_sequence=1, managed_runtime_target = (select jsonb_build_object('sessionPodUid', sandbox_id || '-Pod') from platform.session_sandbox_allocations where conversation_id=${sessionId}), checkpoint_admission=${sql.json({ operationId, resourceFence: 1, baseSequence: 0, authorizationRevision: "auth-original" })}
		where execution_id=${executionId}`;
	return { sessionId, executionId, operationId };
}

export async function seedNextWorkspaceCheckpointExecution(
	sql: ReturnType<typeof openPostgresTestClient>,
	fixture: { sessionId: string; executionId: string },
	sequence: number,
) {
	const executionId = randomUUID();
	const operationId = randomUUID();
	await sql`update platform.conversation_executions set status='completed' where conversation_id=${fixture.sessionId}`;
	await sql`insert into platform.conversation_executions
		(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id, status,
		 session_generation, authorization_revision, created_at, sandbox_id, managed_runtime_target,
		 required_checkpoint_sequence, checkpoint_admission)
		select ${executionId}, conversation_id, agent_id, actor_id, channel_id, ${executionId},
			'processing', session_generation, authorization_revision, now(), sandbox_id, managed_runtime_target,
			${sequence}, checkpoint_admission || jsonb_build_object('operationId', ${operationId}::text, 'baseSequence', ${sequence - 1}::bigint)
		from platform.conversation_executions where execution_id=${fixture.executionId}`;
	await sql`update platform.session_sandbox_allocations set checkpoint_last_sequence=${sequence} where conversation_id=${fixture.sessionId}`;
	return operationId;
}
