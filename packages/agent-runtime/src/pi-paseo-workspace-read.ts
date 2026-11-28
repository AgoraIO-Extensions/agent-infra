import { createHash, randomUUID } from "node:crypto";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { piPublishedSkillsPrefix, piToolId } from "./pi-tools.js";
import type { NativeSessionOptions } from "./session-runtime-driver.js";

type Tool = Extract<
	Extract<PaseoAgentTimelineEvent["event"], { type: "timeline" }>["item"],
	{ type: "tool_call" }
>;
type Phase = "started" | "completed" | "failed";
type Observation = { turnId: string; callId: string; phase: Phase };

/** Paseo timelines coalesce running and terminal rows, so keep the native start notification. */
export function piPaseoWorkspaceReadFacts(
	session: NativeSessionOptions,
	hasDeploymentSkills: boolean,
) {
	const pending: Observation[] = [];
	const calls = new Map<
		string,
		{
			operationRef: string;
			attemptRef: string;
			startedAt: string;
			phase: Phase | "unknown";
		}
	>();
	async function record(callId: string, phase: Phase | "unknown") {
		const previous = calls.get(callId);
		if (previous?.phase === phase) return;
		if (
			(!previous && phase !== "started") ||
			(previous && previous.phase !== "started")
		)
			throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
		const now = new Date().toISOString();
		const identity = previous ?? {
			operationRef: randomUUID(),
			attemptRef: randomUUID(),
			startedAt: now,
		};
		const toolId = piToolId("read");
		await session.recordOperationFact?.({
			kind: "tool",
			toolId,
			executionBoundary: "sandbox-local",
			operationRef: identity.operationRef,
			attemptRef: identity.attemptRef,
			phase,
			startedAt: identity.startedAt,
			...(phase === "started" ? {} : { finishedAt: now }),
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
				payload: {
					toolCallId: createHash("sha256").update(callId).digest("hex"),
					name: toolId,
					phase,
				},
			});
	}
	return {
		observe(turnId: string | null | undefined, item: Tool) {
			if (
				!turnId ||
				item.name !== "read" ||
				item.detail.type !== "read" ||
				(hasDeploymentSkills &&
					item.detail.filePath.startsWith(piPublishedSkillsPrefix))
			)
				return;
			if (
				item.status !== "running" &&
				item.status !== "completed" &&
				item.status !== "failed"
			)
				return;
			pending.push({
				turnId,
				callId: item.callId,
				phase: item.status === "running" ? "started" : item.status,
			});
		},
		async reconcile(boundTurn: string) {
			for (const { turnId, callId, phase } of pending.splice(0))
				if (turnId === boundTurn) await record(callId, phase);
		},
		async close() {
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
