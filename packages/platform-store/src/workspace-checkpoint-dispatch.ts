import type { ConversationDispatchClaimV1 } from "@agent-infra/platform-core";
import {
	requireSafeCounter,
	StaleDispatchLease,
	type Transaction,
} from "./conversation-dispatch-common.js";

import { insertPlatformConversationEvent } from "./conversation-dispatch-sql.js";

// The caller holds the original Conversation and Execution locks.
export async function pinWorkspaceCheckpointForExecution(
	transaction: Transaction,
	claim: ConversationDispatchClaimV1,
): Promise<number> {
	const [execution] = await transaction<{ sequence: string | null }[]>`
		select required_checkpoint_sequence::text as sequence
		from platform.conversation_executions where execution_id = ${claim.executionId}
	`;
	if (execution?.sequence != null)
		return requireSafeCounter(execution.sequence, 1);
	const [allocated] = await transaction<{ sequence: string }[]>`
		update platform.session_sandbox_allocations
		set checkpoint_last_sequence = checkpoint_last_sequence + 1
		where sandbox_id = ${claim.sandbox?.sandboxId ?? null}
			and conversation_id = ${claim.conversationId}
			and session_generation = ${claim.sessionGeneration}
			and resource_fence = ${claim.sandboxResourceFence ?? null}
			and workspace_storage = 'checkpoint'
		returning checkpoint_last_sequence::text as sequence
	`;
	if (!allocated) throw new StaleDispatchLease();
	return requireSafeCounter(allocated.sequence, 1);
}

export async function workspaceCheckpointAllowsHostTerminal(
	transaction: Transaction,
	executionId: string,
): Promise<boolean> {
	const [row] = await transaction<{ settled: boolean }[]>`
		select required_checkpoint_sequence is null or
			coalesce(checkpoint_result->>'outcome' in ('saved', 'over_limit') and
				checkpoint_result->>'sequence'=required_checkpoint_sequence::text, false) as settled
		from platform.conversation_executions where execution_id = ${executionId}
	`;
	return row?.settled === true;
}

export async function recordUnsavedWorkspaceDetail(
	transaction: Transaction,
	conversationId: string,
	executionId: string,
) {
	const [row] = await transaction<{ over_limit: boolean }[]>`
		select checkpoint_result->>'outcome' = 'over_limit' as over_limit
		from platform.conversation_executions where execution_id = ${executionId}
	`;
	if (row?.over_limit)
		await insertPlatformConversationEvent(
			transaction,
			conversationId,
			executionId,
			{
				type: "execution.detail",
				category: "status",
				summary: "本轮改动未保存",
			},
			"platform:workspace-checkpoint-over-limit",
		);
}
