import { randomUUID } from "node:crypto";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { piReadCallDigest, piToolId } from "./pi-tools.js";
import type { NativeSessionOptions } from "./session-runtime-driver.js";

type Tool = Extract<
	Extract<PaseoAgentTimelineEvent["event"], { type: "timeline" }>["item"],
	{ type: "tool_call" }
>;
type Phase = "started" | "completed" | "failed" | "unknown";
type Observation = {
	turnId: string;
	callId: string;
	phase: Exclude<Phase, "unknown">;
	at?: string;
};

/** Recover native observations only after the SDK has bound its Turn to the submitted message. */
export function piPaseoWorkspaceReadFacts(
	session: NativeSessionOptions,
	skillReads?: ReadonlySet<string>,
) {
	const pending: Observation[] = [];
	const calls = new Map<
		string,
		{
			operationRef: string;
			attemptRef: string;
			startedAt?: string;
			phase: Phase;
		}
	>();
	// With both sources available, the protected reader owns its call before the native result.
	const starts = new Map<string, string | undefined>();
	async function record(callId: string, phase: Phase, at?: string) {
		const previous = calls.get(callId);
		if (previous?.phase === phase || (previous && phase === "started")) return;
		if (previous && previous.phase !== "started")
			throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
		const identity = previous ?? {
			operationRef: randomUUID(),
			attemptRef: randomUUID(),
			...(phase === "started" && at ? { startedAt: at } : {}),
		};
		const toolId = piToolId("read");
		await session.recordOperationFact?.({
			kind: "tool",
			toolId,
			executionBoundary: "sandbox-local",
			operationRef: identity.operationRef,
			attemptRef: identity.attemptRef,
			...(identity.startedAt ? { startedAt: identity.startedAt } : {}),
			phase,
			...(phase !== "started" && at ? { finishedAt: at } : {}),
			...(phase === "failed"
				? { failureCode: "operation_failed" }
				: phase === "unknown"
					? { failureCode: "recovery_unconfirmed" }
					: {}),
		});
		calls.set(callId, { ...identity, phase });
		if (phase !== "unknown")
			await session.update({
				type: "tool",
				payload: { toolCallId: callId, name: toolId, phase },
			});
	}
	return {
		observe(turnId: string | null | undefined, item: Tool, at?: string) {
			if (!turnId || item.name !== "read" || !item.callId) return;
			if (item.detail.type !== "read" && item.detail.type !== "unknown") return;
			if (
				item.status !== "running" &&
				item.status !== "failed" &&
				(item.status !== "completed" || item.detail.type !== "read")
			)
				return;
			pending.push({
				turnId,
				callId: piReadCallDigest(item.callId),
				phase: item.status === "running" ? "started" : item.status,
				at,
			});
		},
		async reconcile(boundTurn: string) {
			for (const { turnId, callId, phase, at } of pending.splice(0)) {
				if (turnId !== boundTurn || skillReads?.has(callId)) continue;
				if (phase === "started") {
					if (calls.has(callId)) continue;
					if (!skillReads) await record(callId, phase, at);
					else if (!starts.has(callId)) starts.set(callId, at);
					continue;
				}
				if (!calls.has(callId))
					await record(callId, "started", starts.get(callId));
				starts.delete(callId);
				await record(callId, phase, at);
			}
		},
		async close() {
			for (const [callId, at] of starts) {
				if (!skillReads?.has(callId)) await record(callId, "started", at);
			}
			starts.clear();
			let unfinished = false;
			for (const [callId, call] of calls) {
				if (call.phase !== "started") continue;
				await record(callId, "unknown");
				unfinished = true;
			}
			return unfinished;
		},
	};
}
