import { isDeepStrictEqual } from "node:util";
import type { BrowserHandoffCommandV1 } from "./browser-handoff-admission.js";
import {
	isNativeCapabilityOperation,
	isTurnOperation,
} from "./conversation-dispatch-runtime.js";
import type {
	ConversationDispatchAuthorityV1,
	ConversationDispatchClaimV1,
	ConversationDispatchExecutionStatusV1,
	ConversationDispatchOperationV1,
	ConversationMetadataRecoveryV1,
	DispatchConversationCommandV1,
} from "./conversation-dispatch-types.js";
import {
	exactObject,
	invalidInput,
	nonNegativeInteger,
	nullableText,
	positiveInteger,
	text,
	unavailable,
} from "./conversation-dispatch-values.js";
import {
	type ConversationExecutionSourceV1,
	conversationExecutionSourceV1,
	conversationExecutionUsesPersonalRelayKeyV1,
} from "./conversation-execution-types.js";
import type { ConversationGenerationIsolationV1 } from "./conversation-generation-isolation.js";
import {
	type NativeCapabilityInvocationPlanV6,
	validateNativeCapabilityReplayPlanV6,
} from "./native-capability-admission-v6.js";
import { parseSessionSandboxBindingV1 } from "./session-sandbox.js";
import {
	parseTaskPrincipalV1,
	type TaskPrincipalV1,
} from "./task-authorization.js";
import { isTraceParentV1 } from "./trace-context.js";

export function parseBrowserHandoffCommandV1(
	value: unknown,
): BrowserHandoffCommandV1 {
	const input = exactObject(
		value,
		["schemaVersion", "command"],
		["handoffId", "confirmationId"],
	);
	if (input.schemaVersion !== 1) return unavailable();
	if (
		input.command === "take_over" ||
		input.command === "return_to_agent" ||
		input.command === "revoke"
	) {
		if (
			!Object.hasOwn(input, "handoffId") ||
			Object.hasOwn(input, "confirmationId")
		)
			return unavailable();
		return {
			schemaVersion: 1,
			command: input.command,
			handoffId: text(input.handoffId),
		};
	}
	if (input.command === "pause") {
		if (
			Object.hasOwn(input, "confirmationId") ||
			!Object.hasOwn(input, "handoffId")
		)
			return unavailable();
		return {
			schemaVersion: 1,
			command: "pause",
			handoffId: text(input.handoffId),
		};
	}
	if (
		input.command !== "confirm_side_effect" &&
		input.command !== "reject_side_effect" &&
		input.command !== "cancel_side_effect"
	)
		return unavailable();
	if (
		!Object.hasOwn(input, "confirmationId") ||
		Object.hasOwn(input, "handoffId")
	)
		return unavailable();
	return {
		schemaVersion: 1,
		command: input.command,
		confirmationId: text(input.confirmationId),
	};
}

export function parseConversationMetadataRecoveryV1(
	value: unknown,
): ConversationMetadataRecoveryV1 {
	const input = exactObject(value, ["id", "requestedAt", "originalStatus"]);
	if (input.originalStatus !== "succeeded" && input.originalStatus !== "failed")
		unavailable();
	return {
		id: text(input.id),
		requestedAt: positiveInteger(input.requestedAt),
		originalStatus: input.originalStatus,
	};
}

function operation(value: unknown): ConversationDispatchOperationV1 {
	if (
		value !== "conversation.turn.submit.v1" &&
		value !== "conversation.turn.regenerate.v1" &&
		value !== "conversation.turn.supplement.v1" &&
		value !== "conversation.turn.stop.v1" &&
		value !== "conversation.native-capability.invoke.v1" &&
		value !== "conversation.native-capability.invoke.v2" &&
		value !== "conversation.browser.handoff.v1"
	) {
		return unavailable();
	}
	return value;
}

function nativeCapabilityBinding(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return unavailable();
	const input = value as Record<string, unknown>;
	if (
		Object.keys(input).length !== 10 ||
		!text(input.agentId) ||
		!text(input.actorId) ||
		!text(input.channelId) ||
		!text(input.turnId) ||
		!text(input.capabilityId) ||
		(input.capabilityKind !== "command" && input.capabilityKind !== "skill") ||
		!text(input.directoryRevision) ||
		!text(input.capabilitySourceVersion) ||
		(input.parameters !== "" && !text(input.parameters, 16 * 1024)) ||
		!text(input.parametersDigest) ||
		!/^[a-f0-9]{64}$/.test(String(input.directoryRevision)) ||
		!/^[a-f0-9]{64}$/.test(String(input.parametersDigest))
	)
		return unavailable();
	return {
		agentId: input.agentId as string,
		actorId: input.actorId as string,
		channelId: input.channelId as string,
		turnId: input.turnId as string,
		capabilityId: input.capabilityId as string,
		capabilityKind: input.capabilityKind as "command" | "skill",
		directoryRevision: input.directoryRevision as string,
		capabilitySourceVersion: input.capabilitySourceVersion as string,
		parameters: input.parameters as string,
		parametersDigest: input.parametersDigest as string,
	};
}

function executionStatus(
	value: unknown,
): ConversationDispatchExecutionStatusV1 {
	if (
		value !== "waiting" &&
		value !== "submitted" &&
		value !== "processing" &&
		value !== "unknown" &&
		value !== "completed" &&
		value !== "failed" &&
		value !== "cancelled"
	) {
		return unavailable();
	}
	return value;
}

function principal(value: unknown): TaskPrincipalV1 {
	try {
		return parseTaskPrincipalV1(value);
	} catch {
		return unavailable();
	}
}

function executionSource(value: unknown): ConversationExecutionSourceV1 {
	if (
		value !== "web" &&
		value !== "wecom" &&
		value !== "platform-api" &&
		value !== "eval"
	)
		return unavailable();
	return value;
}

export function parseCommand(value: unknown): DispatchConversationCommandV1 {
	try {
		const input = exactObject(value, ["schemaVersion", "itemId", "workerId"]);
		if (input.schemaVersion !== 1) invalidInput();
		return {
			schemaVersion: 1,
			itemId: text(input.itemId),
			workerId: text(input.workerId),
		};
	} catch {
		return invalidInput();
	}
}

function nativeCapabilityV6Claim(
	value: unknown,
	claim: Record<string, unknown>,
) {
	const native = exactObject(value, [
		"schemaVersion",
		"kind",
		"conversationId",
		"agentId",
		"actorId",
		"principal",
		"executionSource",
		"operation",
		"channelId",
		"executionId",
		"turnId",
		"sessionGeneration",
		"authorizationRevision",
		"taskBoundary",
		"hostSessionRef",
		"capabilityId",
		"directoryRevision",
		"capabilitySourceVersion",
		"parameters",
		"parametersDigest",
		"modelOptionId",
		"reasoningLevel",
		"configVersion",
		"keyBinding",
		"modelConfigurationRevision",
		"executionStatus",
		"requestDigest",
		"operationDigest",
		"requestId",
		"traceId",
		"idempotencyKey",
	]);
	const payload =
		native as unknown as NativeCapabilityInvocationPlanV6["outbox"]["payload"];
	const { requestId, traceId, idempotencyKey, ...binding } = payload;
	try {
		validateNativeCapabilityReplayPlanV6(
			{
				...binding,
				outbox: {
					id: `conversation:native-capability:${text(claim.executionId)}`,
					operation: "conversation.native-capability.invoke.v2",
					payload,
				},
			},
			{
				invocation: {
					schemaVersion: 3,
					conversationId: text(claim.conversationId),
					capabilityId: payload.capabilityId,
					directoryRevision: payload.directoryRevision,
					parameters: payload.parameters,
					selection: {
						schemaVersion: 1,
						modelOptionId: text(claim.modelOptionId),
						reasoningLevel: text(claim.reasoningLevel),
					},
					requestId: text(claim.requestId),
					traceId: text(claim.traceId),
					idempotencyKey,
				},
				authority: {
					conversationId: text(claim.conversationId),
					agentId: text(claim.agentId),
					actorId: text(claim.actorId),
					channelId: text(claim.channelId),
					principal: principal(claim.principal),
					executionSource: executionSource(claim.executionSource),
					authorizationRevision: text(claim.authorizationRevision),
					sessionGeneration: positiveInteger(claim.sessionGeneration),
					hostSessionRef: text(claim.hostSessionRef),
				},
				taskAuthority: {
					schemaVersion: 1,
					agentId: text(claim.agentId),
					actorId: text(claim.actorId),
					channelId: text(claim.channelId),
					authorizationRevision: text(claim.authorizationRevision),
					supportsSupplementaryInstruction: false,
					taskBoundary: payload.taskBoundary,
				},
				requestDigest: payload.requestDigest,
			},
		);
	} catch {
		return unavailable();
	}
	const key = exactObject(claim.relayKeyBinding, [
		"purpose",
		"subjectId",
		"keyId",
		"keyVersion",
	]);
	if (
		payload.executionId !== text(claim.executionId) ||
		payload.turnId !== text(claim.turnId) ||
		requestId !== claim.requestId ||
		traceId !== claim.traceId ||
		payload.modelConfigurationRevision !==
			positiveInteger(claim.modelConfigurationRevision) ||
		!isDeepStrictEqual(payload.keyBinding, {
			purpose: key.purpose,
			subjectId: key.subjectId,
			ciphertextRef: key.keyId,
			version: key.keyVersion,
		}) ||
		positiveInteger(payload.operation.deliveryFence) >
			positiveInteger(claim.executionDeliveryFence) ||
		(positiveInteger(claim.deliveryFence) !==
			positiveInteger(claim.executionDeliveryFence) &&
			(!["completed", "failed", "cancelled"].includes(
				String(claim.executionStatus),
			) ||
				claim.acceptedOriginalHostSessionRef !== payload.hostSessionRef ||
				positiveInteger(claim.deliveryFence) <=
					positiveInteger(claim.executionDeliveryFence)))
	)
		return unavailable();
	return structuredClone(payload);
}

export function parseClaim(value: unknown): ConversationDispatchClaimV1 {
	const input = exactObject(
		value,
		[
			"schemaVersion",
			"itemId",
			"leaseOwner",
			"operation",
			"requestId",
			"traceId",
			"agentId",
			"actorId",
			"channelId",
			"conversationId",
			"executionId",
			"turnId",
			"messageId",
			"stopRequestId",
			"sessionGeneration",
			"deliveryFence",
			"executionDeliveryFence",
			"authorizationRevision",
			"modelConfigurationRevision",
			"modelOptionId",
			"reasoningLevel",
			"hostSessionRef",
			"runtimeCursor",
			"input",
			"executionStatus",
			"stopPending",
		],
		[
			"generationIsolation",
			"runtimeTerminalEventSeen",
			"metadataRecovery",
			"archiveRecovery",
			"executorDrainPending",
			"attemptCount",
			"recoveryElapsedMs",
			"notSubmittedResubmissions",
			"principal",
			"sandbox",
			"sandboxResourceFence",
			"executionSource",
			"relayKeyBinding",
			"externalServiceBinding",
			"taskWaitOrder",
			"stopConfirmationTimedOut",
			"acceptedOriginalHostSessionRef",
			"nativeCapability",
			"nativeCapabilityV6",
			"traceParent",
			"browserHandoff",
		],
	);
	if (
		input.schemaVersion !== 1 ||
		(input.stopConfirmationTimedOut !== undefined &&
			input.stopConfirmationTimedOut !== true) ||
		(input.runtimeTerminalEventSeen !== undefined &&
			(input.runtimeTerminalEventSeen !== true ||
				!["completed", "failed", "cancelled"].includes(
					String(input.executionStatus),
				) ||
				input.runtimeCursor === null))
	)
		return unavailable();
	// 持久工作项上的 W3C traceparent（#2412）；格式不对的值不能当作可信 claim。
	if (input.traceParent !== undefined && !isTraceParentV1(input.traceParent))
		return unavailable();
	const parsedOperation = operation(input.operation);
	const parsedNativeCapability =
		parsedOperation === "conversation.native-capability.invoke.v1"
			? nativeCapabilityBinding(input.nativeCapability)
			: undefined;
	const parsedBrowserHandoff =
		parsedOperation === "conversation.browser.handoff.v1"
			? parseBrowserHandoffCommandV1(input.browserHandoff)
			: undefined;
	if (
		parsedNativeCapability &&
		(parsedNativeCapability.agentId !== text(input.agentId) ||
			parsedNativeCapability.actorId !== text(input.actorId) ||
			parsedNativeCapability.channelId !== text(input.channelId) ||
			parsedNativeCapability.turnId !== text(input.turnId))
	)
		return unavailable();
	const parsedPrincipal =
		input.principal === undefined
			? ({ kind: "user", id: text(input.actorId) } as const)
			: principal(input.principal);
	if (parsedPrincipal.id !== text(input.actorId)) return unavailable();
	let parsedExecutionSource: ConversationExecutionSourceV1 | undefined;
	if (input.executionSource !== undefined) {
		parsedExecutionSource = executionSource(input.executionSource);
		try {
			if (
				parsedExecutionSource !==
				conversationExecutionSourceV1(text(input.channelId))
			)
				return unavailable();
		} catch {
			return unavailable();
		}
	}
	let parsedRelayKeyBinding:
		| ConversationDispatchClaimV1["relayKeyBinding"]
		| undefined;
	if (input.relayKeyBinding !== undefined) {
		const key = exactObject(input.relayKeyBinding, [
			"purpose",
			"subjectId",
			"keyId",
			"keyVersion",
		]);
		if (key.purpose !== "personal" && key.purpose !== "agent-default")
			return unavailable();
		parsedRelayKeyBinding = {
			purpose: key.purpose,
			subjectId: text(key.subjectId),
			keyId: text(key.keyId),
			keyVersion: positiveInteger(key.keyVersion),
		};
		const expectedSubject =
			parsedRelayKeyBinding.purpose === "personal"
				? parsedPrincipal.id
				: text(input.agentId);
		if (parsedRelayKeyBinding.subjectId !== expectedSubject)
			return unavailable();
	}
	if (
		(parsedExecutionSource === undefined) !==
		(parsedRelayKeyBinding === undefined)
	)
		return unavailable();
	if (parsedExecutionSource && parsedRelayKeyBinding) {
		const personalSource = conversationExecutionUsesPersonalRelayKeyV1(
			parsedExecutionSource,
			text(input.channelId),
			parsedPrincipal,
		);
		const legacyApiUserDefault =
			parsedExecutionSource === "platform-api" &&
			parsedPrincipal.kind === "user" &&
			parsedRelayKeyBinding.purpose === "agent-default" &&
			parsedRelayKeyBinding.subjectId === text(input.agentId);
		if (
			(!legacyApiUserDefault &&
				(parsedRelayKeyBinding.purpose === "personal") !== personalSource) ||
			(!legacyApiUserDefault &&
				parsedRelayKeyBinding.purpose === "personal" &&
				parsedPrincipal.kind !== "user")
		)
			return unavailable();
	}
	const external =
		input.externalServiceBinding === undefined
			? undefined
			: exactObject(input.externalServiceBinding, ["id", "revision"]);
	if (external && !parsedRelayKeyBinding) return unavailable();
	const taskWaitOrder =
		input.taskWaitOrder === undefined
			? undefined
			: positiveInteger(input.taskWaitOrder);
	if (input.executionStatus === "waiting" && taskWaitOrder === undefined)
		return unavailable();
	const sandbox =
		input.sandbox === undefined
			? undefined
			: parseSessionSandboxBindingV1(input.sandbox);
	if (
		sandbox &&
		(sandbox.sessionId !== input.conversationId ||
			sandbox.agentId !== input.agentId ||
			sandbox.channelId !== input.channelId ||
			sandbox.generation !== input.sessionGeneration ||
			sandbox.principal.id !== parsedPrincipal.id ||
			sandbox.principal.kind !== parsedPrincipal.kind)
	)
		unavailable();
	const metadataRecovery =
		input.metadataRecovery === undefined
			? undefined
			: parseConversationMetadataRecoveryV1(input.metadataRecovery);
	if (
		metadataRecovery &&
		(!isTurnOperation(parsedOperation) ||
			!["completed", "failed", "cancelled"].includes(
				String(input.executionStatus),
			) ||
			!input.hostSessionRef ||
			!input.runtimeCursor)
	)
		unavailable();
	const archiveRecovery =
		input.archiveRecovery === undefined
			? undefined
			: exactObject(input.archiveRecovery, ["intentId"], ["preflightFence"]);
	if (
		archiveRecovery &&
		(metadataRecovery ||
			!isTurnOperation(parsedOperation) ||
			!sandbox ||
			!input.hostSessionRef ||
			nonNegativeInteger(input.executionDeliveryFence) < 1 ||
			!["completed", "failed", "cancelled"].includes(
				String(input.executionStatus),
			))
	)
		return unavailable();

	const messageId = nullableText(input.messageId);
	const stopRequestId = nullableText(input.stopRequestId);
	const modelConfigurationRevision =
		input.modelConfigurationRevision === null
			? null
			: positiveInteger(input.modelConfigurationRevision);
	const modelOptionId = nullableText(input.modelOptionId);
	const reasoningLevel = nullableText(input.reasoningLevel);
	const runtimeInput = (() => {
		if (input.input === null) return null;
		const value = exactObject(input.input, ["text", "attachments"]);
		if (!Array.isArray(value.attachments)) return unavailable();
		const attachments = value.attachments.map((entry) => text(entry));
		return {
			// #3227：只带附件的消息正文为空，正文与附件至少有一项。
			text:
				value.text === "" && attachments.length > 0
					? ""
					: text(value.text, 65_536),
			attachments,
		};
	})();
	let generationIsolation: ConversationGenerationIsolationV1 | undefined;
	if (input.generationIsolation !== undefined) {
		const isolation = exactObject(input.generationIsolation, [
			"operationId",
			"controlRecordId",
			"originalPrincipal",
		]);
		const principal = exactObject(isolation.originalPrincipal, ["kind", "id"]);
		if (
			principal.kind !== parsedPrincipal.kind ||
			principal.id !== parsedPrincipal.id
		)
			unavailable();
		generationIsolation = {
			operationId: text(isolation.operationId),
			controlRecordId: text(isolation.controlRecordId),
			originalPrincipal: { ...parsedPrincipal },
		};
	}
	const isStop = parsedOperation === "conversation.turn.stop.v1";
	const isV6 = parsedOperation === "conversation.native-capability.invoke.v2";
	const acceptedOriginalHostSessionRef =
		input.acceptedOriginalHostSessionRef === undefined
			? undefined
			: text(input.acceptedOriginalHostSessionRef);
	if (
		acceptedOriginalHostSessionRef !== undefined &&
		((!isV6 &&
			!(
				isNativeCapabilityOperation(parsedOperation) &&
				["completed", "failed", "cancelled"].includes(
					String(input.executionStatus),
				)
			) &&
			!(isStop && input.stopPending === true) &&
			!(
				isTurnOperation(parsedOperation) &&
				(input.executionStatus === "unknown" ||
					input.executionStatus === "processing")
			)) ||
			acceptedOriginalHostSessionRef !== input.hostSessionRef ||
			nonNegativeInteger(input.executionDeliveryFence) < 1)
	)
		return unavailable();
	const parsedV6 = isV6
		? nativeCapabilityV6Claim(input.nativeCapabilityV6, input)
		: undefined;
	if (
		(!isV6 && input.nativeCapabilityV6 !== undefined) ||
		(isV6 && input.nativeCapability !== undefined)
	)
		return unavailable();
	const isNativeCapability =
		parsedOperation === "conversation.native-capability.invoke.v1" || isV6;
	const isBrowserHandoff =
		parsedOperation === "conversation.browser.handoff.v1";
	if (
		isBrowserHandoff &&
		(typeof input.hostSessionRef !== "string" ||
			input.hostSessionRef.length === 0)
	)
		return unavailable();
	if (
		isBrowserHandoff !== (parsedBrowserHandoff !== undefined) ||
		(isBrowserHandoff &&
			(parsedNativeCapability !== undefined ||
				runtimeInput !== null ||
				messageId !== null ||
				stopRequestId !== null)) ||
		(isBrowserHandoff
			? false
			: isNativeCapability
				? stopRequestId !== null ||
					messageId !== null ||
					runtimeInput !== null ||
					(!isV6 &&
						parsedNativeCapability?.capabilityKind !== "skill" &&
						(modelConfigurationRevision !== null ||
							modelOptionId !== null ||
							reasoningLevel !== null))
				: isStop !== (stopRequestId !== null) ||
					isStop !== (runtimeInput === null) ||
					isStop === (messageId !== null)) ||
		new Set([
			modelConfigurationRevision === null,
			modelOptionId === null,
			reasoningLevel === null,
		]).size !== 1
	) {
		return unavailable();
	}
	return {
		schemaVersion: 1,
		...(archiveRecovery
			? {
					archiveRecovery: {
						intentId: text(archiveRecovery.intentId),
						...(archiveRecovery.preflightFence === undefined
							? {}
							: {
									preflightFence: positiveInteger(
										archiveRecovery.preflightFence,
									),
								}),
					},
				}
			: {}),

		...(input.principal !== undefined ? { principal: parsedPrincipal } : {}),
		...(sandbox ? { sandbox } : {}),
		...(input.sandboxResourceFence === undefined
			? {}
			: { sandboxResourceFence: positiveInteger(input.sandboxResourceFence) }),
		...(parsedExecutionSource
			? { executionSource: parsedExecutionSource }
			: {}),
		...(external
			? {
					externalServiceBinding: {
						id: text(external.id),
						revision: positiveInteger(external.revision),
					},
				}
			: {}),
		...(parsedRelayKeyBinding
			? { relayKeyBinding: parsedRelayKeyBinding }
			: {}),
		...(taskWaitOrder !== undefined ? { taskWaitOrder } : {}),
		itemId: text(input.itemId),
		leaseOwner: text(input.leaseOwner),
		operation: parsedOperation,
		...(generationIsolation ? { generationIsolation } : {}),
		requestId: text(input.requestId),
		traceId: text(input.traceId),
		...(input.traceParent === undefined
			? {}
			: { traceParent: input.traceParent as string }),
		agentId: text(input.agentId),
		actorId: text(input.actorId),
		channelId: text(input.channelId),
		conversationId: text(input.conversationId),
		executionId: text(input.executionId),
		turnId: text(input.turnId),
		messageId,
		stopRequestId,
		sessionGeneration: positiveInteger(input.sessionGeneration),
		deliveryFence: positiveInteger(input.deliveryFence),
		executionDeliveryFence: nonNegativeInteger(input.executionDeliveryFence),
		authorizationRevision: text(input.authorizationRevision),
		modelConfigurationRevision,
		modelOptionId,
		reasoningLevel,
		hostSessionRef: nullableText(input.hostSessionRef),
		...(acceptedOriginalHostSessionRef === undefined
			? {}
			: { acceptedOriginalHostSessionRef }),
		runtimeCursor: nullableText(input.runtimeCursor),
		...(input.attemptCount === undefined
			? {}
			: { attemptCount: nonNegativeInteger(input.attemptCount) }),
		...(input.executorDrainPending === undefined
			? {}
			: input.executorDrainPending === true && input.stopPending === true
				? { executorDrainPending: true as const }
				: invalidInput()),
		...(input.recoveryElapsedMs === undefined
			? {}
			: { recoveryElapsedMs: nonNegativeInteger(input.recoveryElapsedMs) }),
		...(input.notSubmittedResubmissions === undefined
			? {}
			: {
					notSubmittedResubmissions: (() => {
						const resubmissions = exactObject(input.notSubmittedResubmissions, [
							"count",
							"elapsedMs",
						]);
						return {
							count: nonNegativeInteger(resubmissions.count),
							elapsedMs: nonNegativeInteger(resubmissions.elapsedMs),
						};
					})(),
				}),
		...(input.runtimeTerminalEventSeen === true
			? { runtimeTerminalEventSeen: true as const }
			: {}),
		...(metadataRecovery ? { metadataRecovery } : {}),
		input: runtimeInput,
		...(parsedNativeCapability
			? { nativeCapability: parsedNativeCapability }
			: {}),
		...(parsedV6 ? { nativeCapabilityV6: parsedV6 } : {}),
		...(parsedBrowserHandoff ? { browserHandoff: parsedBrowserHandoff } : {}),
		executionStatus: executionStatus(input.executionStatus),
		stopPending:
			typeof input.stopPending === "boolean"
				? input.stopPending
				: unavailable(),
		...(input.stopConfirmationTimedOut === true
			? { stopConfirmationTimedOut: true as const }
			: {}),
	};
}

export function parseAuthority(
	value: unknown,
	claim: ConversationDispatchClaimV1,
): ConversationDispatchAuthorityV1 {
	const input = exactObject(
		value,
		[
			"schemaVersion",
			"agentId",
			"actorId",
			"channelId",
			"conversationId",
			"executionId",
			"turnId",
			"sessionGeneration",
			"authorizationRevision",
			"runtimeGrant",
		],
		["controlOnly"],
	);
	if (
		input.schemaVersion !== 1 ||
		input.agentId !== claim.agentId ||
		input.actorId !== claim.actorId ||
		input.channelId !== claim.channelId ||
		input.conversationId !== claim.conversationId ||
		input.executionId !== claim.executionId ||
		input.turnId !== claim.turnId ||
		input.sessionGeneration !== claim.sessionGeneration ||
		input.authorizationRevision !== claim.authorizationRevision ||
		input.runtimeGrant === undefined ||
		(input.controlOnly !== undefined && input.controlOnly !== true)
	) {
		return unavailable();
	}
	return {
		schemaVersion: 1,
		agentId: claim.agentId,
		actorId: claim.actorId,
		channelId: claim.channelId,
		conversationId: claim.conversationId,
		executionId: claim.executionId,
		turnId: claim.turnId,
		sessionGeneration: claim.sessionGeneration,
		authorizationRevision: claim.authorizationRevision,
		runtimeGrant: input.runtimeGrant,
		...(input.controlOnly === true ? { controlOnly: true as const } : {}),
	};
}
