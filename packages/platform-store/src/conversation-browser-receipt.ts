import {
	type BrowserHandoffCommandV1,
	parseConversationPersistedEventPayloadV1,
} from "@agent-infra/platform-core";
import type {
	DispatchState,
	Transaction,
} from "./conversation-dispatch-common.js";
import { exactPayload } from "./conversation-dispatch-validation.js";

// A fresh command belongs to the active execution fence. Only the original accepted
// command may move past that fence to verify its already-started browser operation.
export function browserReceiptRequired(
	state: DispatchState,
	command: BrowserHandoffCommandV1,
) {
	const payload = exactPayload(
		state.outbox.payload,
		"conversation.browser.handoff.v1",
	);
	return (
		command.command === "confirm_side_effect" &&
		((state.execution.status !== "submitted" &&
			state.execution.status !== "processing") ||
			payload?.deliveryFence !== Number(state.execution.delivery_fence))
	);
}

export async function readBrowserSideEffect(
	transaction: Transaction,
	state: DispatchState,
	confirmationId: string,
) {
	const { execution, conversation, outbox } = state;
	const [row] = await transaction<
		{ event_payload: unknown; created_at: Date }[]
	>`
		select e.event_payload, o.created_at from platform.conversation_events e
		join platform.outbox_items o on o.id=${outbox.id}
		where e.conversation_id=${conversation.id} and e.execution_id=${execution.execution_id}
		and e.event_type='browser.side_effect' and e.event_payload->>'confirmationId'=${confirmationId}
		order by e.conversation_cursor desc limit 1`;
	if (!row) return null;
	const event = parseConversationPersistedEventPayloadV1(row.event_payload);
	if (event.type !== "browser.side_effect") return null;
	const { binding } = event;
	if (
		binding.confirmationId !== confirmationId ||
		binding.subjectId !== execution.actor_id ||
		binding.agentId !== execution.agent_id ||
		binding.conversationId !== conversation.id ||
		binding.executionId !== execution.execution_id ||
		binding.sessionGeneration !== Number(execution.session_generation) ||
		binding.resourceFence !== conversation.sandboxResourceFence
	)
		return null;
	const [original] = await transaction<
		{ event_payload: unknown; adapter_event_key: string }[]
	>`
		select event_payload,adapter_event_key from platform.conversation_events where conversation_id=${conversation.id}
		and execution_id=${execution.execution_id} and event_type='execution.operation'
		and event_payload->'fact'->>'operationRef'=${binding.operationRef} and event_payload->'fact'->>'attemptRef'=${binding.attemptRef}
		order by conversation_cursor desc limit 1`;
	const operation =
		original &&
		parseConversationPersistedEventPayloadV1(original.event_payload);
	if (
		operation &&
		(operation.type !== "execution.operation" ||
			operation.fact.kind !== "tool" ||
			operation.fact.toolId !== "browser.side_effect:confirm" ||
			original?.adapter_event_key !==
				`browser-command:${outbox.id}:${operation.fact.phase}` ||
			operation.fact.browser?.actionId !== binding.actionId ||
			operation.fact.browser.sideEffect !== true ||
			operation.fact.browser.resourceFence !== binding.resourceFence ||
			operation.fact.browser.sessionGeneration !== binding.sessionGeneration ||
			operation.fact.browser.capabilityVersion !== binding.capabilityVersion ||
			operation.fact.browser.workloadRevision !== binding.workloadRevision ||
			operation.fact.browser.pageRevision !== binding.pageRevision ||
			operation.fact.browser.imageDigest !== binding.imageDigest)
	)
		return null;
	return {
		event,
		previous:
			operation?.type === "execution.operation" ? operation.fact : undefined,
		acceptedAt: row.created_at.toISOString(),
	};
}

export function canRecoverBrowserReceipt(
	state: DispatchState,
	original: Awaited<ReturnType<typeof readBrowserSideEffect>>,
) {
	return (
		state.execution.runtime_submit_protocol === "v4" &&
		state.conversation.host_session_ref !== null &&
		(state.execution.accepted_original_host_session_ref ??
			state.execution.original_submit_host_session_ref) ===
			state.conversation.host_session_ref &&
		original?.event.status === "confirmed" &&
		original.previous !== undefined &&
		original.previous.phase !== "intent"
	);
}
