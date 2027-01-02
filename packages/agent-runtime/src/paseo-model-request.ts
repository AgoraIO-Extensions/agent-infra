import { randomUUID } from "node:crypto";
import type { MessagesToolUse } from "./claude-messages-stream.js";
import type { RuntimeExternalActionAuthorizer } from "./driver.js";
import type {
	RuntimeMessagesPurpose,
	RuntimeMessagesRequest,
	RuntimeMessagesTransportDiagnostic,
} from "./messages-model-transport.js";
import type { PaseoCompletedModelToolUse } from "./paseo-connection-turn.js";
import type { NativeSessionOptions } from "./session-runtime-driver.js";

/** A cold companion waits for signed renewal until its first authorized model request. */
export function createPaseoModelAuthorizer(
	initial: RuntimeExternalActionAuthorizer | undefined,
	ordinary: RuntimeExternalActionAuthorizer,
): RuntimeExternalActionAuthorizer {
	let next = initial ?? ordinary;
	return async (action) => {
		const result = await next(action);
		if (result?.relayKey && result.revalidate) next = ordinary;
		return result ?? undefined;
	};
}

/** Each HTTP operation gets its own durable reference and current execution key. */
export function paseoModelRequest(
	session: NativeSessionOptions,
	authorize: RuntimeExternalActionAuthorizer,
	onEndTurn: () => void,
	onUnknown: (diagnostic?: RuntimeMessagesTransportDiagnostic) => Promise<void>,
	onCompleteToolUse?: (value: PaseoCompletedModelToolUse) => void,
): (
	purpose: RuntimeMessagesPurpose,
) => Promise<RuntimeMessagesRequest & { readonly operationRef: string }> {
	const observe =
		onCompleteToolUse ?? session.paseoConnectionTurn?.modelCompleted;
	return async (purpose) => {
		session.paseoConnectionTurn?.assertCurrent();
		const model = session.modelFact?.();
		const write = session.recordOperationFact;
		const executionId = session.executionId;
		if (!model || !write || !executionId)
			throw new Error("RUNTIME_AUTHORIZATION_DENIED");
		const operationRef = randomUUID();
		const attemptRef = randomUUID();
		const fact = { kind: "model" as const, operationRef, attemptRef, model };
		await write({ ...fact, phase: "intent" });
		let revalidate: (() => void) | undefined;
		let startedAt: number | undefined;
		return {
			operationRef,
			...(purpose === "main" &&
				observe && {
					completeToolUse: (calls: readonly MessagesToolUse[]) =>
						observe({ operationRef, attemptRef, calls }),
				}),
			async resolveCredential() {
				session.paseoConnectionTurn?.assertCurrent();
				const grant = await authorize({
					kind: "model",
					nativeSessionRef: session.runtimeSessionRef,
					executionId,
					runtimeOperationId: executionId,
					operationRef,
					attemptRef,
				});
				if (!grant?.relayKey || !grant.revalidate)
					throw new Error("RUNTIME_AUTHORIZATION_DENIED");
				revalidate = grant.revalidate;
				return grant.relayKey;
			},
			revalidate() {
				session.paseoConnectionTurn?.assertCurrent();
				if (!revalidate) throw new Error("RUNTIME_AUTHORIZATION_DENIED");
				revalidate();
			},
			async receipt(state, endTurn, diagnostic) {
				const now = Date.now();
				if (state === "sent") {
					startedAt = now;
					await write({
						...fact,
						phase: "started",
						startedAt: new Date(now).toISOString(),
					});
					return;
				}
				try {
					await write({
						...fact,
						phase: state,
						finishedAt: new Date(now).toISOString(),
						...(startedAt === undefined
							? {}
							: {
									startedAt: new Date(startedAt).toISOString(),
									durationMs: Math.max(0, now - startedAt),
								}),
						...(diagnostic?.usage ? { usage: diagnostic.usage } : {}),
						...(state === "completed"
							? {}
							: {
									failureCode:
										diagnostic?.failureCode ??
										(state === "unknown"
											? "recovery_unconfirmed"
											: "operation_failed"),
								}),
					});
				} finally {
					if (state === "unknown") await onUnknown(diagnostic);
				}
				if (purpose === "main" && state === "completed" && endTurn) onEndTurn();
			},
		};
	};
}
