import type { BrowserCommandRequestV1 } from "@agent-infra/contracts/pilot";
import type {
	RuntimeBrowserSideEffectConfirmationRequestV3,
	RuntimeBrowserSideEffectConfirmationResponseV3,
} from "@agent-infra/contracts/runtime";
import {
	type ConversationBrowserActionAttemptV1,
	ConversationBrowserActionExecutionError,
	type ConversationDispatchClaimV1,
	type ConversationEventCommandV1,
	type ConversationEventUseCaseV1,
	type ConversationOperationFactV2,
	executeConversationBrowserActionV1,
	persistConversationBrowserActionV1,
} from "@agent-infra/platform-core";
import type { ConversationRuntimeBrowserSideEffectRequestV1 } from "./conversation-runtime.js";

type BrowserSideEffectRuntimeRequestV1 =
	RuntimeBrowserSideEffectConfirmationRequestV3 & {
		readonly confirmation?: {
			readonly requestedAt: string;
			readonly expiresAt: string;
			readonly operation: string;
			readonly targetOrigin: string;
			readonly redactedTargetSummary: string;
		};
	};

export type BrowserSideEffectRuntimeV1 = Readonly<{
	browserSideEffect(
		request: BrowserSideEffectRuntimeRequestV1,
		signal?: AbortSignal,
	): Promise<RuntimeBrowserSideEffectConfirmationResponseV3>;
}>;

export type BrowserSideEffectOperationInputV1 = Readonly<{
	readonly dispatchLease?: ConversationEventCommandV1["dispatchLease"];
	readonly previous?: ConversationOperationFactV2;
	readonly request: BrowserSideEffectRuntimeRequestV1;
	readonly attempt: ConversationBrowserActionAttemptV1;
	readonly occurredAt: string;
	readonly adapterEventKeyPrefix: string;
	readonly runtimeCursorPrefix: string;
	readonly now: () => string;
	readonly signal: AbortSignal;
}>;

export type BrowserSideEffectCommandInvocationV1 = Readonly<{
	readonly identity: { readonly userId: string };
	readonly conversationId: string;
	readonly command: Extract<
		BrowserCommandRequestV1,
		{
			readonly command:
				| "confirm_side_effect"
				| "reject_side_effect"
				| "cancel_side_effect";
		}
	>;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly agentId?: string;
	readonly channelId?: string;
	readonly executionId?: string;
	readonly turnId?: string;
	readonly sessionGeneration?: number;
	readonly deliveryFence?: number;
	readonly hostSessionRef?: string | null;
	readonly runtimeGrant?: import("@agent-infra/platform-core").ConversationDispatchAuthorityV1["runtimeGrant"];
	readonly claim?: ConversationDispatchClaimV1;
	readonly signal: AbortSignal;
}>;

export interface BrowserSideEffectCommandResolverV1 {
	resolve(
		input: BrowserSideEffectCommandInvocationV1,
	): Promise<ConversationRuntimeBrowserSideEffectRequestV1 | null>;
}

function sameCommand(
	command: BrowserSideEffectCommandInvocationV1["command"],
	request: ConversationRuntimeBrowserSideEffectRequestV1,
) {
	return (
		(command.command === "confirm_side_effect" &&
			request.command === "confirm") ||
		(command.command === "reject_side_effect" &&
			request.command === "reject") ||
		(command.command === "cancel_side_effect" && request.command === "cancel")
	);
}

export function createBrowserSideEffectCommandExecutorV1(input: {
	readonly resolver: BrowserSideEffectCommandResolverV1;
	readonly operation: ReturnType<
		typeof createBrowserSideEffectOperationAdapterV1
	>;
	readonly now?: () => string;
}) {
	const now = input.now ?? (() => new Date().toISOString());
	return {
		async invoke(command: BrowserSideEffectCommandInvocationV1) {
			const resolved = await input.resolver.resolve(command);
			if (
				!resolved ||
				!sameCommand(command.command, resolved) ||
				resolved.actorId !== command.identity.userId ||
				resolved.conversationId !== command.conversationId ||
				(command.agentId !== undefined &&
					resolved.agentId !== command.agentId) ||
				(command.channelId !== undefined &&
					resolved.channelId !== command.channelId) ||
				(command.executionId !== undefined &&
					resolved.executionId !== command.executionId) ||
				(command.turnId !== undefined && resolved.turnId !== command.turnId) ||
				(command.sessionGeneration !== undefined &&
					resolved.sessionGeneration !== command.sessionGeneration) ||
				(command.deliveryFence !== undefined &&
					resolved.deliveryFence !== command.deliveryFence) ||
				(command.claim &&
					resolved.binding.resourceFence !==
						command.claim.sandboxResourceFence) ||
				(command.hostSessionRef !== undefined &&
					resolved.hostSessionRef !== command.hostSessionRef) ||
				resolved.binding.confirmationId !== command.command.confirmationId ||
				(command.claim &&
					command.claim.executionStatus !== "processing" &&
					command.claim.executionStatus !== "submitted" &&
					(resolved.command !== "confirm" ||
						!resolved.previous ||
						resolved.previous.phase === "intent")) ||
				!command.agentId ||
				!command.channelId ||
				!command.executionId ||
				!command.turnId ||
				command.sessionGeneration === undefined ||
				command.deliveryFence === undefined ||
				!command.hostSessionRef ||
				command.runtimeGrant === undefined
			)
				return {
					outcome: "unavailable" as const,
					conversationId: command.conversationId,
				};
			const request = {
				schemaVersion: 3 as const,
				requestId: command.requestId,
				traceId: command.traceId,
				principal: { kind: "user" as const, id: command.identity.userId },
				channelId: command.channelId,
				agentId: command.agentId,
				conversationId: command.conversationId,
				executionId: command.executionId,
				turnId: command.turnId,
				sessionGeneration: command.sessionGeneration,
				hostSessionRef: command.hostSessionRef,
				operation: {
					kind: "execution" as const,
					id: command.executionId,
					deliveryFence: command.deliveryFence,
					executionDeliveryFence: command.deliveryFence,
				},
				grant:
					command.runtimeGrant as RuntimeBrowserSideEffectConfirmationRequestV3["grant"],
				command: resolved.command,
				binding: resolved.binding,
				...(resolved.confirmation
					? { confirmation: resolved.confirmation }
					: {}),
			} satisfies BrowserSideEffectRuntimeRequestV1;
			try {
				const result = await input.operation.execute({
					request,
					attempt: {
						operationRef: request.binding.operationRef,
						attemptRef: request.binding.attemptRef,
					},
					previous: resolved.previous,
					...(command.claim
						? {
								dispatchLease: {
									schemaVersion: 1 as const,
									itemId: command.claim.itemId,
									leaseOwner: command.claim.leaseOwner,
									deliveryFence: command.claim.deliveryFence,
								},
							}
						: {}),
					occurredAt: resolved.acceptedAt ?? now(),
					adapterEventKeyPrefix: `browser-command:${command.idempotencyKey}`,
					runtimeCursorPrefix: `browser-command:${command.idempotencyKey}`,
					now,
					signal: command.signal,
				});
				return {
					outcome: result.outcome,
					conversationId: command.conversationId,
					executionId: request.executionId,
					confirmationId: command.command.confirmationId,
				};
			} catch {
				return {
					outcome: "unknown" as const,
					conversationId: command.conversationId,
					executionId: request.executionId,
					confirmationId: command.command.confirmationId,
				};
			}
		},
	};
}

function sameRequestIdentity(
	request: RuntimeBrowserSideEffectConfirmationRequestV3,
	response: RuntimeBrowserSideEffectConfirmationResponseV3,
): boolean {
	return (
		response.schemaVersion === 3 &&
		response.hostSessionRef === request.hostSessionRef &&
		response.executionId === request.executionId &&
		response.actionId === request.binding.actionId &&
		response.operationRef === request.binding.operationRef &&
		response.attemptRef === request.binding.attemptRef
	);
}

function sideEffectStatus(
	command: RuntimeBrowserSideEffectConfirmationRequestV3["command"],
): "confirmed" | "rejected" | "cancelled" {
	if (command === "confirm") return "confirmed";
	if (command === "reject") return "rejected";
	return "cancelled";
}

/**
 * Consume one authenticated Runtime V3 Browser confirmation through the
 * existing Conversation operation-event barrier. The Runtime port is the
 * only external consumer; this adapter owns no queue or acknowledgement
 * authority.
 */
export function createBrowserSideEffectOperationAdapterV1(input: {
	readonly events: ConversationEventUseCaseV1;
	readonly runtime: BrowserSideEffectRuntimeV1;
}) {
	return {
		async execute(
			request: BrowserSideEffectOperationInputV1,
		): Promise<{ outcome: "accepted" | "replayed"; resultRef?: string }> {
			const { request: runtimeRequest } = request;
			const binding = runtimeRequest.binding;
			if (
				runtimeRequest.schemaVersion !== 3 ||
				runtimeRequest.operation.kind !== "execution" ||
				runtimeRequest.operation.id !== runtimeRequest.executionId ||
				runtimeRequest.operation.deliveryFence !==
					runtimeRequest.operation.executionDeliveryFence ||
				binding.agentId !== runtimeRequest.agentId ||
				binding.conversationId !== runtimeRequest.conversationId ||
				binding.executionId !== runtimeRequest.executionId ||
				binding.sessionGeneration !== runtimeRequest.sessionGeneration
			)
				throw new ConversationBrowserActionExecutionError(
					"failed",
					"Browser side-effect binding is invalid",
					"authorization_denied",
				);

			let intentOutcome: "accepted" | "replayed" | undefined;
			const observedEvents: ConversationEventUseCaseV1 = {
				persist: async (command) => {
					const decision = await input.events.persist({
						...command,
						cursorSource: "browser-command",
						...(request.dispatchLease
							? { dispatchLease: request.dispatchLease }
							: {}),
					});
					if (
						command.event.type === "execution.operation" &&
						command.event.fact.phase === "intent"
					)
						intentOutcome =
							decision.outcome === "replayed" ? "replayed" : "accepted";
					return decision;
				},
			};
			const original = {
				conversationId: runtimeRequest.conversationId,
				executionId: runtimeRequest.executionId,
				sessionGeneration: runtimeRequest.sessionGeneration,
				deliveryFence: runtimeRequest.operation.deliveryFence,
				occurredAt: request.occurredAt,
				attempt: request.attempt,
				resourceFence: binding.resourceFence,
				toolId: `browser.side_effect:${runtimeRequest.command}`,
				browser: {
					actionId: binding.actionId,
					capabilityVersion: binding.capabilityVersion,
					pageRevision: binding.pageRevision,
					sessionGeneration: binding.sessionGeneration,
					resourceFence: binding.resourceFence,
					workloadRevision: binding.workloadRevision,
					imageDigest: binding.imageDigest,
					sideEffect: true,
				},
				adapterEventKeyPrefix: request.adapterEventKeyPrefix,
				runtimeCursorPrefix: request.runtimeCursorPrefix,
				now: request.now,
				signal: request.signal,
			} as const;
			const prior = request.previous;
			if (prior) {
				if (
					prior.kind !== "tool" ||
					prior.operationRef !== binding.operationRef ||
					prior.attemptRef !== binding.attemptRef ||
					prior.toolId !== original.toolId ||
					prior.browser?.actionId !== binding.actionId
				)
					throw new Error("BROWSER_ACTION_RECOVERY_INVALID");
				if (prior.phase === "completed" || prior.phase === "failed")
					return { outcome: "replayed" as const };
				if (prior.phase === "intent")
					throw new ConversationBrowserActionExecutionError(
						"unknown",
						"Original browser submission did not cross the start barrier",
					);
				const verified = await input.runtime.browserSideEffect(
					{ ...runtimeRequest, verifyOnly: true },
					request.signal,
				);
				const phase =
					sameRequestIdentity(runtimeRequest, verified) &&
					verified.phase === "completed"
						? "completed"
						: "unknown";
				if (prior.phase === "unknown" && phase === "unknown")
					throw new ConversationBrowserActionExecutionError(
						"unknown",
						"Original browser submission is unverified",
					);
				const record = await persistConversationBrowserActionV1(
					observedEvents,
					{
						...original,
						phase,
						...(phase === "unknown"
							? { failureCode: "recovery_unconfirmed" as const }
							: {}),
						startedAt: prior.startedAt,
						finishedAt: request.now(),
						adapterEventKey: request.adapterEventKeyPrefix + ":" + phase,
						runtimeCursor: request.runtimeCursorPrefix + ":" + phase,
					},
				);
				if (record.outcome === "stale")
					throw new Error("BROWSER_ACTION_PERSISTENCE_STALE");
				if (phase === "unknown")
					throw new ConversationBrowserActionExecutionError(
						"unknown",
						"Original browser submission is unverified",
					);
				return { outcome: "replayed" as const };
			}
			const persistDecision = async () => {
				const confirmation = runtimeRequest.confirmation;
				if (!confirmation) return;
				const status = sideEffectStatus(runtimeRequest.command);
				const decision = await observedEvents.persist({
					schemaVersion: 1,
					conversationId: runtimeRequest.conversationId,
					executionId: runtimeRequest.executionId,
					sessionGeneration: runtimeRequest.sessionGeneration,
					deliveryFence: runtimeRequest.operation.deliveryFence,
					adapterEventKey: `${request.adapterEventKeyPrefix}:side-effect:${status}`,
					runtimeCursor: `${request.runtimeCursorPrefix}:side-effect:${status}`,
					occurredAt: request.occurredAt,
					event: {
						type: "browser.side_effect",
						confirmationId: binding.confirmationId,
						status,
						...confirmation,
						binding: {
							...binding,
							subjectId: runtimeRequest.principal.id,
							capabilityRevision: binding.capabilityVersion,
						},
					},
				});
				if (decision.outcome === "stale")
					throw new Error("BROWSER_SIDE_EFFECT_EVENT_STALE");
			};
			// Completing a cancellation acknowledges a user decision, without creating a site-write lifecycle.
			if (runtimeRequest.command !== "confirm" && runtimeRequest.confirmation) {
				await persistDecision();
				const answer = await input.runtime.browserSideEffect(
					runtimeRequest,
					request.signal,
				);
				if (
					!sameRequestIdentity(runtimeRequest, answer) ||
					answer.phase !== "completed"
				)
					throw new ConversationBrowserActionExecutionError(
						"unknown",
						"The browser decision was not acknowledged",
					);
				return { outcome: "accepted" as const };
			}
			const result = await executeConversationBrowserActionV1(observedEvents, {
				...original,
				run: async (markStarted, signal) => {
					await persistDecision();
					await markStarted();
					if (signal.aborted)
						throw new ConversationBrowserActionExecutionError(
							"unknown",
							"Browser side-effect was cancelled before Runtime I/O",
							"interrupted",
						);
					const response = await input.runtime.browserSideEffect(
						runtimeRequest,
						signal,
					);
					if (!sameRequestIdentity(runtimeRequest, response))
						throw new ConversationBrowserActionExecutionError(
							"unknown",
							"Browser side-effect response identity is invalid",
							"recovery_unconfirmed",
						);
					if (response.phase === "completed" && response.outcome === "accepted")
						return {};
					if (response.phase === "unknown")
						throw new ConversationBrowserActionExecutionError(
							"unknown",
							"Browser side-effect result is unconfirmed",
							"recovery_unconfirmed",
						);
					throw new ConversationBrowserActionExecutionError(
						"failed",
						"Browser side-effect was rejected",
						"request_rejected",
					);
				},
			});
			return {
				...result,
				outcome: intentOutcome === "replayed" ? "replayed" : "accepted",
			};
		},
	};
}
