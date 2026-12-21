import type {
	ConversationDispatchAuthorityV1,
	ConversationDispatchClaimV1,
	ConversationDispatchOperationV1,
	ConversationRuntimeDispatchOperationV1,
	ConversationRuntimeDispatchRequestV1,
	ConversationRuntimeEvent,
	ConversationRuntimeOperationResponseV1,
	ConversationRuntimeOperationResultV1,
	ConversationRuntimeStatusResponseV2,
	ConversationRuntimeStatusV1,
} from "./conversation-dispatch-types.js";
import {
	exactObject,
	text,
	unavailable,
} from "./conversation-dispatch-values.js";
import { parseConversationPersistedEventPayloadV1 } from "./conversation-events.js";
import { parseConversationOperationFactV2 } from "./conversation-operation-facts.js";
import { isExactExecutionFailureCodeV1 } from "./execution-failure.js";
import { isWorkspaceReferenceV1 } from "./file-authority.js";

type RuntimeRejection = Extract<
	ConversationRuntimeOperationResultV1,
	{ outcome: "rejected"; retryable: false }
>;

const runtimeRejectionMessages = {
	RUNTIME_TURN_NOT_ACTIVE: "Runtime turn is no longer active",
	RUNTIME_MODEL_SELECTION_UNSUPPORTED: "Runtime model selection is unsupported",
	RUNTIME_SESSION_BLOCKED: "Runtime session is blocked by an unconfirmed turn",
	RUNTIME_FILE_INPUT_REJECTED: "Runtime file input was rejected",
} as const satisfies Record<
	RuntimeRejection["code"],
	RuntimeRejection["message"]
>;

function isRuntimeRejectionCode(
	code: unknown,
): code is RuntimeRejection["code"] {
	return (
		typeof code === "string" && Object.hasOwn(runtimeRejectionMessages, code)
	);
}

// Fixed failures emitted by the Turn dispatcher or its Host adapter. Do not
// inherit any of the user-facing classification prefixes.
const fixedTurnFailures = new Set([
	"RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED",
	"RUNTIME_FILE_INPUT_UNAVAILABLE",
	"RUNTIME_EVENT_CONFLICT",
	"RUNTIME_METADATA_RECOVERY_TIMEOUT",
	"RUNTIME_STATUS_CONFLICT",
	"RUNTIME_BUSY",
	"RUNTIME_REQUEST_INVALID",
	"RUNTIME_GRANT_INVALID",
]);

export function isTurnDispatchFailureCodeV1(code: string): boolean {
	return (
		isRuntimeRejectionCode(code) ||
		fixedTurnFailures.has(code) ||
		isExactExecutionFailureCodeV1(code)
	);
}

function runtimeOperation(
	claim: ConversationDispatchClaimV1,
): ConversationRuntimeDispatchOperationV1 {
	if (
		claim.operation === "conversation.native-capability.invoke.v1" ||
		claim.operation === "conversation.native-capability.invoke.v2"
	)
		return "native-capability.invoke";
	if (claim.operation === "conversation.turn.supplement.v1") {
		return "turn.supplement" as const;
	}
	if (claim.operation === "conversation.turn.stop.v1")
		return "turn.stop" as const;
	return "turn.submit" as const;
}

export function isTurnOperation(operation: ConversationDispatchOperationV1) {
	return (
		operation === "conversation.turn.submit.v1" ||
		operation === "conversation.turn.regenerate.v1"
	);
}

export function isNativeCapabilityOperation(
	operation: ConversationDispatchOperationV1,
) {
	return (
		operation === "conversation.native-capability.invoke.v1" ||
		operation === "conversation.native-capability.invoke.v2"
	);
}

/** A terminal re-claim retains the accepted binding and advances only its Outbox lease. */
export function isNativeTerminalControlDrain(
	claim: ConversationDispatchClaimV1,
) {
	return (
		isNativeCapabilityOperation(claim.operation) &&
		["completed", "failed", "cancelled"].includes(claim.executionStatus) &&
		claim.executionDeliveryFence > 0 &&
		claim.deliveryFence > claim.executionDeliveryFence &&
		typeof claim.hostSessionRef === "string" &&
		claim.acceptedOriginalHostSessionRef === claim.hostSessionRef
	);
}

/** Runtime operations that produce durable event/status streams. */
export function isRuntimeEventOperation(
	operation: ConversationDispatchOperationV1,
) {
	return isTurnOperation(operation) || isNativeCapabilityOperation(operation);
}

export function operationId(claim: ConversationDispatchClaimV1): string {
	if (
		claim.operation === "conversation.native-capability.invoke.v1" ||
		claim.operation === "conversation.native-capability.invoke.v2"
	)
		return claim.executionId;
	if (claim.operation === "conversation.turn.supplement.v1") {
		return claim.messageId ?? unavailable();
	}
	if (claim.operation === "conversation.turn.stop.v1") {
		return claim.stopRequestId ?? unavailable();
	}
	return claim.executionId;
}

export function runtimeRequest(
	claim: ConversationDispatchClaimV1,
	authority: ConversationDispatchAuthorityV1,
): ConversationRuntimeDispatchRequestV1 {
	const base = {
		schemaVersion: 1 as const,
		operation: runtimeOperation(claim),
		requestId: claim.requestId,
		traceId: claim.traceId,
		agentId: claim.agentId,
		actorId: claim.actorId,
		channelId: claim.channelId,
		conversationId: claim.conversationId,
		executionId: claim.executionId,
		turnId: claim.turnId,
		sessionGeneration: claim.sessionGeneration,
		deliveryFence: claim.deliveryFence,
		...(claim.hostSessionRef ? { hostSessionRef: claim.hostSessionRef } : {}),
		runtimeGrant: authority.runtimeGrant,
	};
	if (claim.operation === "conversation.turn.stop.v1") {
		return {
			...base,
			operation: "turn.stop",
			stopRequestId: claim.stopRequestId ?? unavailable(),
			executionDeliveryFence: claim.executionDeliveryFence,
		};
	}
	if (claim.operation === "conversation.turn.supplement.v1") {
		return {
			...base,
			operation: "turn.supplement",
			messageId: claim.messageId ?? unavailable(),
			executionDeliveryFence: claim.executionDeliveryFence,
			input: claim.input ?? unavailable(),
		};
	}
	if (claim.operation === "conversation.native-capability.invoke.v1") {
		return {
			...base,
			operation: "native-capability.invoke",
			nativeCapability: claim.nativeCapability ?? unavailable(),
		};
	}
	if (claim.operation === "conversation.native-capability.invoke.v2") {
		return {
			...base,
			operation: "native-capability.invoke",
			nativeCapabilityV6: claim.nativeCapabilityV6 ?? unavailable(),
		};
	}
	return {
		...base,
		operation: "turn.submit",
		input: claim.input ?? unavailable(),
		...(claim.modelOptionId && claim.reasoningLevel
			? {
					selection: {
						schemaVersion: 1 as const,
						modelOptionId: claim.modelOptionId,
						reasoningLevel: claim.reasoningLevel,
					},
				}
			: {}),
	};
}

function runtimeStatus(value: unknown): ConversationRuntimeStatusV1 {
	if (
		value !== "idle" &&
		value !== "running" &&
		value !== "completed" &&
		value !== "failed" &&
		value !== "cancelled" &&
		value !== "unavailable" &&
		value !== "unknown"
	) {
		return unavailable();
	}
	return value;
}

export function parseRuntimeResponse(
	value: unknown,
	claim: ConversationDispatchClaimV1,
): ConversationRuntimeOperationResponseV1 {
	const input = exactObject(value, [
		"schemaVersion",
		"hostSessionRef",
		"operationId",
		"result",
	]);
	const expectedVersion =
		isTurnOperation(claim.operation) && claim.modelOptionId !== null ? 2 : 1;
	if (
		input.schemaVersion !== expectedVersion ||
		input.operationId !== operationId(claim)
	) {
		return unavailable();
	}
	const resultInput = exactObject(
		input.result,
		["outcome"],
		["status", "code", "message", "reason", "retryable"],
	);
	let result: ConversationRuntimeOperationResultV1;
	if (resultInput.reason !== undefined) {
		// #3373：只有 submit V2 及以上的未提交结果带阶段，其他成员出现该字段都失败关闭。
		if (
			expectedVersion !== 2 ||
			resultInput.outcome !== "rejected" ||
			resultInput.code !== "RUNTIME_TURN_NOT_SUBMITTED" ||
			resultInput.message !== "Runtime turn was not submitted" ||
			resultInput.status !== undefined ||
			resultInput.retryable !== true ||
			(resultInput.reason !== "file_input_unavailable" &&
				resultInput.reason !== "session_preparation_failed")
		)
			return unavailable();
		return {
			schemaVersion: expectedVersion,
			hostSessionRef: text(input.hostSessionRef),
			operationId: input.operationId,
			result: {
				outcome: "rejected",
				code: "RUNTIME_TURN_NOT_SUBMITTED",
				message: "Runtime turn was not submitted",
				reason: resultInput.reason,
				retryable: true,
			},
		};
	}
	if (resultInput.outcome === "accepted") {
		if (
			resultInput.code !== undefined ||
			resultInput.message !== undefined ||
			resultInput.retryable !== undefined
		) {
			return unavailable();
		}
		result = { outcome: "accepted", status: runtimeStatus(resultInput.status) };
	} else if (resultInput.outcome === "busy") {
		if (
			resultInput.status !== undefined ||
			resultInput.code !== undefined ||
			resultInput.message !== undefined ||
			resultInput.retryable !== undefined
		) {
			return unavailable();
		}
		result = { outcome: "busy" };
	} else if (resultInput.outcome === "rejected") {
		const { code, message } = resultInput;
		if (
			resultInput.status !== undefined ||
			!isRuntimeRejectionCode(code) ||
			(expectedVersion !== 2 &&
				code !== "RUNTIME_TURN_NOT_ACTIVE" &&
				!(
					claim.operation === "conversation.native-capability.invoke.v2" &&
					code === "RUNTIME_MODEL_SELECTION_UNSUPPORTED"
				)) ||
			message !== runtimeRejectionMessages[code] ||
			resultInput.retryable !== false
		) {
			return unavailable();
		}
		result = {
			outcome: "rejected",
			code,
			message: runtimeRejectionMessages[code],
			retryable: false,
		};
	} else if (resultInput.outcome === "unknown") {
		if (
			resultInput.status !== undefined ||
			resultInput.code !== "RUNTIME_ACCEPTANCE_UNKNOWN" ||
			resultInput.message !==
				"Runtime command acceptance could not be confirmed" ||
			resultInput.retryable !== undefined
		) {
			return unavailable();
		}
		result = {
			outcome: "unknown",
			code: "RUNTIME_ACCEPTANCE_UNKNOWN",
			message: "Runtime command acceptance could not be confirmed",
		};
	} else {
		return unavailable();
	}
	return {
		schemaVersion: expectedVersion,
		hostSessionRef: text(input.hostSessionRef),
		operationId: input.operationId,
		result,
	};
}

export function parseRuntimeStatusResponse(
	value: unknown,
	claim: ConversationDispatchClaimV1,
): ConversationRuntimeStatusResponseV2 {
	const input = exactObject(
		value,
		["schemaVersion", "hostSessionRef", "executionId", "outcome"],
		["status", "code", "operationOutcome", "restoredCheckpointSequence"],
	);
	if (
		input.schemaVersion !== 2 ||
		(claim.hostSessionRef !== null &&
			input.hostSessionRef !== claim.hostSessionRef) ||
		(input.outcome === "found" &&
			(claim.hostSessionRef === null ||
				input.hostSessionRef !== claim.hostSessionRef)) ||
		input.executionId !== claim.executionId
	) {
		return unavailable();
	}
	if (
		input.outcome === "binding_found" &&
		claim.hostSessionRef === null &&
		Object.keys(input).length === 4 &&
		input.code === undefined &&
		input.status === undefined
	)
		return {
			schemaVersion: 2,
			hostSessionRef: text(input.hostSessionRef),
			executionId: claim.executionId,
			outcome: "binding_found",
		};
	if (
		input.outcome === "recovery_failed" &&
		input.code === "RUNTIME_SESSION_RECOVERY_FAILED" &&
		input.status === undefined
	)
		return {
			schemaVersion: 2,
			hostSessionRef: text(input.hostSessionRef),
			executionId: claim.executionId,
			outcome: "recovery_failed",
			code: "RUNTIME_SESSION_RECOVERY_FAILED",
		};
	if (input.code !== undefined) return unavailable();
	if (
		input.outcome === "evidence_missing" &&
		typeof input.restoredCheckpointSequence === "number" &&
		Number.isSafeInteger(input.restoredCheckpointSequence) &&
		input.restoredCheckpointSequence >= 0 &&
		input.status === undefined &&
		input.operationOutcome === undefined
	) {
		return {
			schemaVersion: 2,
			hostSessionRef:
				input.hostSessionRef === null ? null : text(input.hostSessionRef),
			executionId: claim.executionId,
			outcome: "evidence_missing",
			restoredCheckpointSequence: input.restoredCheckpointSequence,
		};
	}
	if (input.restoredCheckpointSequence !== undefined) return unavailable();
	if (input.outcome === "not_found" && input.status === undefined) {
		return {
			schemaVersion: 2,
			hostSessionRef:
				input.hostSessionRef === null ? null : text(input.hostSessionRef),
			executionId: claim.executionId,
			outcome: "not_found",
		};
	}
	if (input.outcome !== "found" || input.status === undefined) {
		return unavailable();
	}
	return {
		schemaVersion: 2,
		hostSessionRef: text(input.hostSessionRef),
		executionId: claim.executionId,
		outcome: "found",
		status: runtimeStatus(input.status),
		...(input.operationOutcome === "busy"
			? { operationOutcome: "busy" as const }
			: input.operationOutcome === undefined
				? {}
				: unavailable()),
	};
}

export function parseRuntimeEvent(
	value: unknown,
	claim: ConversationDispatchClaimV1,
): ConversationRuntimeEvent {
	const input = exactObject(value, [
		"schemaVersion",
		"adapterEventKey",
		"executionId",
		"cursor",
		"occurredAt",
		"type",
		"payload",
	]);
	if (
		(input.schemaVersion !== 1 && input.schemaVersion !== 2) ||
		input.executionId !== claim.executionId
	) {
		return unavailable();
	}
	const base = {
		schemaVersion: 1 as const,
		adapterEventKey: text(input.adapterEventKey),
		executionId: claim.executionId,
		cursor: text(input.cursor),
		occurredAt: text(input.occurredAt, 128),
	};
	if (input.schemaVersion === 2) {
		if (
			input.type === "browser.handoff" ||
			input.type === "browser.side_effect"
		) {
			if (
				!input.payload ||
				typeof input.payload !== "object" ||
				"type" in input.payload
			)
				return unavailable();
			const browser = parseConversationPersistedEventPayloadV1({
				...input.payload,
				type: input.type,
			});
			if (
				browser.type !== "browser.handoff" &&
				browser.type !== "browser.side_effect"
			)
				return unavailable();
			const { binding } = browser;
			if (
				binding.subjectId !== claim.actorId ||
				binding.agentId !== claim.agentId ||
				binding.conversationId !== claim.conversationId ||
				binding.executionId !== claim.executionId ||
				binding.sessionGeneration !== claim.sessionGeneration ||
				binding.resourceFence !== claim.sandboxResourceFence ||
				binding.capabilityRevision !== binding.capabilityVersion ||
				Date.parse(browser.expiresAt) <= Date.parse(browser.requestedAt)
			)
				return unavailable();
			if (browser.type === "browser.handoff") {
				if (
					browser.status !== "requested" ||
					browser.operatorId !== undefined ||
					browser.terminalReason !== undefined
				)
					return unavailable();
				const { type, ...payload } = browser;
				return { ...base, schemaVersion: 2, type, payload };
			}
			if (browser.status !== "pending") return unavailable();
			const { type, ...payload } = browser;
			return { ...base, schemaVersion: 2, type, payload };
		}
		if (input.type === "text") {
			const payload = exactObject(
				input.payload,
				["phase", "delta"],
				["itemRef"],
			);
			const version = {
				...base,
				schemaVersion: 2 as const,
				type: "text" as const,
			};
			if (payload.phase === "pending") {
				return {
					...version,
					payload: {
						phase: payload.phase,
						delta: text(payload.delta, 65_536),
						itemRef: text(payload.itemRef),
					},
				};
			}
			if (
				payload.delta === "" &&
				(payload.phase === "commentary" || payload.phase === "final_answer")
			) {
				return {
					...version,
					payload: {
						phase: payload.phase,
						delta: "",
						itemRef: text(payload.itemRef),
					},
				};
			}
			if (payload.phase !== "commentary" || payload.itemRef !== undefined)
				return unavailable();
			return {
				...version,
				payload: { phase: payload.phase, delta: text(payload.delta, 65_536) },
			};
		}
		if (input.type === "reasoning") {
			const payload = exactObject(input.payload, ["kind", "delta"]);
			if (payload.kind !== "raw" && payload.kind !== "summary")
				return unavailable();
			return {
				...base,
				schemaVersion: 2,
				type: "reasoning",
				payload: { kind: payload.kind, delta: text(payload.delta, 65_536) },
			};
		}
		if (input.type === "file") {
			// #3226：结果文件 V2 只比 V1 多一个规范化工作区路径，可为 null。
			const payload = exactObject(input.payload, [
				"fileId",
				"name",
				"mimeType",
				"sizeBytes",
				"workspaceReference",
			]);
			if (
				typeof payload.sizeBytes !== "number" ||
				!Number.isSafeInteger(payload.sizeBytes) ||
				payload.sizeBytes < 0 ||
				(payload.workspaceReference !== null &&
					!isWorkspaceReferenceV1(payload.workspaceReference))
			)
				return unavailable();
			return {
				...base,
				schemaVersion: 2,
				type: "file",
				payload: {
					fileId: text(payload.fileId),
					name: text(payload.name),
					mimeType: text(payload.mimeType, 255),
					sizeBytes: payload.sizeBytes,
					workspaceReference: payload.workspaceReference,
				},
			};
		}
		if (input.type !== "operation") return unavailable();
		return {
			...base,
			schemaVersion: 2,
			type: "operation",
			payload: parseConversationOperationFactV2(input.payload),
		};
	}
	if (input.type === "text") {
		const payload = exactObject(input.payload, ["delta"]);
		return {
			...base,
			type: "text",
			payload: { delta: text(payload.delta, 65_536) },
		};
	}
	if (input.type === "status") {
		const payload = exactObject(input.payload, ["status"]);
		return {
			...base,
			type: "status",
			payload: { status: runtimeStatus(payload.status) },
		};
	}
	if (input.type === "tool") {
		const payload = exactObject(input.payload, ["toolCallId", "name", "phase"]);
		if (
			payload.phase !== "started" &&
			payload.phase !== "completed" &&
			payload.phase !== "failed"
		) {
			return unavailable();
		}
		return {
			...base,
			type: "tool",
			payload: {
				toolCallId: text(payload.toolCallId),
				name: text(payload.name),
				phase: payload.phase,
			},
		};
	}
	if (input.type === "file") {
		const payload = exactObject(input.payload, [
			"fileId",
			"name",
			"mimeType",
			"sizeBytes",
		]);
		if (
			typeof payload.sizeBytes !== "number" ||
			!Number.isSafeInteger(payload.sizeBytes) ||
			payload.sizeBytes < 0
		) {
			return unavailable();
		}
		return {
			...base,
			type: "file",
			payload: {
				fileId: text(payload.fileId),
				name: text(payload.name),
				mimeType: text(payload.mimeType, 255),
				sizeBytes: payload.sizeBytes,
			},
		};
	}
	if (input.type === "completed") {
		const payload = exactObject(input.payload, ["status"]);
		if (
			payload.status !== "completed" &&
			payload.status !== "failed" &&
			payload.status !== "cancelled"
		) {
			return unavailable();
		}
		return { ...base, type: "completed", payload: { status: payload.status } };
	}
	if (input.type === "error") {
		const payload = exactObject(input.payload, [
			"code",
			"message",
			"retryable",
		]);
		const valid =
			(payload.code === "RUNTIME_EXECUTION_FAILED" &&
				payload.message === "Runtime execution failed" &&
				payload.retryable === false) ||
			(payload.code === "RUNTIME_DEPENDENCY_UNAVAILABLE" &&
				payload.message === "Runtime dependency is unavailable" &&
				payload.retryable === true);
		if (!valid) return unavailable();
		return {
			...base,
			type: "error",
			payload: {
				code: payload.code as
					| "RUNTIME_EXECUTION_FAILED"
					| "RUNTIME_DEPENDENCY_UNAVAILABLE",
				message: payload.message as
					| "Runtime execution failed"
					| "Runtime dependency is unavailable",
				retryable: payload.retryable as boolean,
			},
		};
	}
	return unavailable();
}
