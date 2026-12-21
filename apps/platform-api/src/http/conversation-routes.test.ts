import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import {
	ConversationDetailProjectionV1Schema,
	ConversationDetailProjectionV2Schema,
	ConversationModelSelectionProjectionV1Schema,
	ConversationSseMessageV1Schema,
	ConversationSseMessageV2Schema,
	ExecutionDetailProjectionV1Schema,
	ExecutionDetailProjectionV2Schema,
	PersistedConversationEventV2Schema,
	PilotProtocolErrorV1Schema,
	runtimeEvidenceOpenApiPathsV1,
	TaskSseMessageV1Schema,
} from "@agent-infra/contracts/pilot";
import {
	ConversationExecutionError,
	createConversationExecutionUseCaseV1,
} from "@agent-infra/platform-core";
import { ConversationEventWakeHubV1 } from "@agent-infra/platform-store";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createConversationModelSelectionReaderV1 } from "../runtime-model-selection-reader.js";

import {
	type ConversationRoutesDependencies,
	eventProjection,
	eventProjectionV1,
	registerConversationRoutes,
} from "./conversation-routes.js";
import { taskEventProjection } from "./task-route-support.js";

const identity = {
	schemaVersion: 1 as const,
	userId: "user-1",
	displayName: "Ada",
	accountStatus: "active" as const,
	organizationIds: ["org-1"],
	roles: ["employee" as const],
	authorizationRevision: "authorization-1",
};

const authority = {
	schemaVersion: 1 as const,
	actorId: identity.userId,
	agentId: "agent-1",
	channelId: "web",
	authorizationRevision: identity.authorizationRevision,
	supportsSupplementaryInstruction: true,
};

it("preserves a Platform stop-confirmation event in V2 and advances past it for V1", () => {
	const input = {
		eventId: "stop-timeout-event",
		conversationId: "conversation-1",
		executionId: "execution-1",
		sequence: 4,
		conversationCursor: "198",
		eventType: "task.status",
		eventPayload: {
			type: "task.status",
			status: "unknown",
			reason: "STOP_CONFIRMATION_TIMEOUT",
		},
		occurredAt: new Date("2026-10-23T18:35:01.078Z"),
		traceId: "trace-stop",
	};
	const projected = eventProjection(input);
	expect(ConversationSseMessageV2Schema.parse(projected)).toMatchObject({
		eventId: input.eventId,
		conversationCursor: "198",
		sequence: 4,
		type: "task.status",
		payload: { status: "unknown", reason: "STOP_CONFIRMATION_TIMEOUT" },
	});
	expect(eventProjectionV1(input)).toBeUndefined();
	expect(() =>
		eventProjection({
			...input,
			eventPayload: { ...input.eventPayload, reason: "untrusted detail" },
		}),
	).toThrow();
});

it("projects an internal Browser handoff event to bounded execution detail SSE", () => {
	const projected = eventProjection({
		eventId: "event-handoff-1",
		conversationId: "conversation-1",
		executionId: "execution-1",
		sequence: 1,
		conversationCursor: "1",
		eventType: "browser.handoff",
		eventPayload: {
			type: "browser.handoff",
			handoffId: "handoff-1",
			status: "requested",
			reason: "mfa",
			requestedAt: "2026-10-14T00:00:00.000Z",
			expiresAt: "2026-10-14T00:05:00.000Z",
			binding: {
				subjectId: "subject-1",
				agentId: "agent-1",
				conversationId: "conversation-1",
				executionId: "execution-1",
				sessionGeneration: 2,
				resourceFence: 7,
				workloadRevision: 3,
				imageDigest: `sha256:${"a".repeat(64)}`,
				capabilityVersion: 4,
				capabilityRevision: 4,
				pageRevision: 5,
			},
		},
		occurredAt: new Date("2026-10-14T00:00:01.000Z"),
		traceId: "trace-handoff",
	});
	expect(projected).toMatchObject({
		type: "browser.handoff",
		payload: {
			status: "requested",
			reason: "mfa",
			handoffId: "handoff-1",
			binding: { pageRevision: 5 },
		},
	});
});

it("keeps a pending browser submission on its original execution in V2", () => {
	const input = {
		eventId: "event-confirmation",
		conversationId: "conversation-1",
		executionId: "execution-1",
		sequence: 2,
		conversationCursor: "2",
		eventType: "browser.side_effect",
		eventPayload: {
			type: "browser.side_effect",
			confirmationId: "confirmation-1",
			status: "pending",
			requestedAt: "2026-10-14T00:00:00.000Z",
			expiresAt: "2026-10-14T00:05:00.000Z",
			operation: "click",
			targetOrigin: "https://example.test",
			redactedTargetSummary: "提交公开表单",
			binding: {
				subjectId: "user-1",
				agentId: "agent-1",
				conversationId: "conversation-1",
				executionId: "execution-1",
				sessionGeneration: 2,
				resourceFence: 7,
				workloadRevision: 3,
				imageDigest: `sha256:${"a".repeat(64)}`,
				capabilityVersion: 4,
				capabilityRevision: 4,
				pageRevision: 5,
				actionId: "action-1",
				confirmationId: "confirmation-1",
				operationRef: "operation-1",
				attemptRef: "attempt-1",
			},
		},
		occurredAt: new Date("2026-10-14T00:00:01.000Z"),
		traceId: "trace-confirmation",
	};
	expect(eventProjection(input)).toMatchObject({
		schemaVersion: 2,
		type: "browser.side_effect",
		payload: { status: "pending", binding: { operationRef: "operation-1" } },
	});
	expect(eventProjectionV1(input)).toBeUndefined();
	expect(() => eventProjection({ ...input, executionId: "another" })).toThrow();
	expect(() =>
		eventProjection({ ...input, conversationId: "another" }),
	).toThrow();
});

const conversation = {
	conversationId: "conversation-1",
	agentId: "agent-1",
	status: "active" as const,
	lastConversationCursor: "cursor-1",
	createdAt: new Date("2026-09-06T00:00:00.000Z"),
	updatedAt: new Date("2026-09-06T00:01:00.000Z"),
};

const persistedEvent = {
	eventId: "event-1",
	conversationId: conversation.conversationId,
	executionId: "execution-1",
	sequence: 1,
	conversationCursor: "cursor-1",
	eventType: "text.delta",
	eventPayload: { type: "text.delta", text: "Hello", phase: "commentary" },
	occurredAt: new Date("2026-09-06T00:00:02.000Z"),
	traceId: "trace-1",
};

function dependencies(
	overrides: Partial<ConversationRoutesDependencies> = {},
): ConversationRoutesDependencies {
	const commands = {
		createConversation: vi.fn().mockResolvedValue({
			outcome: "accepted",
			result: {
				schemaVersion: 1,
				conversationId: conversation.conversationId,
				agentId: conversation.agentId,
				status: "ready",
			},
		}),
		accept: vi.fn().mockResolvedValue({
			outcome: "accepted",
			result: {
				schemaVersion: 1,
				status: "submitted",
				messageId: "message-1",
				executionId: "execution-1",
			},
		}),
		regenerate: vi.fn().mockResolvedValue({
			outcome: "accepted",
			result: {
				schemaVersion: 1,
				status: "submitted",
				messageId: null,
				executionId: "execution-2",
			},
		}),
		stop: vi.fn().mockResolvedValue({
			outcome: "accepted",
			result: {
				schemaVersion: 1,
				status: "submitted",
				executionId: "execution-1",
			},
		}),
		selectModel: vi.fn().mockResolvedValue({
			outcome: "accepted",
			result: {
				schemaVersion: 1,
				conversationId: conversation.conversationId,
			},
		}),
		readConversation: vi.fn().mockResolvedValue({
			outcome: "found",
			result: {
				schemaVersion: 1,
				conversation: {
					schemaVersion: 1,
					conversationId: conversation.conversationId,
					agentId: conversation.agentId,
					actorId: identity.userId,
					channelId: "web",
					status: conversation.status,
					sessionGeneration: 1,
					hostSessionRef: null,
					authorizationRevision: identity.authorizationRevision,
					lastConversationCursor: 1,
					selectedModelOptionId: "model-primary",
					selectedReasoningLevel: "medium",
					createdAt: conversation.createdAt,
					updatedAt: conversation.updatedAt,
				},
				modelSelectionFallback: null,
			},
		}),
	};
	return {
		identity: {
			resolve: vi.fn().mockResolvedValue(identity),
			hydrateUsers: vi.fn().mockResolvedValue([]),
		},
		authorization: {
			authorize: vi.fn().mockResolvedValue({ outcome: "allowed", authority }),
		},
		commands: vi.fn().mockReturnValue(commands),
		query: {
			list: vi.fn().mockResolvedValue({
				items: [conversation],
				nextCursor: null,
			}),
			get: vi.fn().mockResolvedValue({
				conversation,
				messages: [
					{
						messageId: "message-1",
						text: "Run it",
						executionId: "execution-1",
						status: "submitted",
						createdAt: new Date("2026-09-06T00:00:01.000Z"),
					},
				],
				executions: [
					{
						executionId: "execution-1",
						conversationId: conversation.conversationId,
						sourceMessageId: "message-1",
						status: "completed",
						createdAt: new Date("2026-09-06T00:00:01.000Z"),
						updatedAt: new Date("2026-09-06T00:00:03.000Z"),
						traceId: "trace-1",
					},
				],
				events: [persistedEvent],
			}),
			getExecution: vi.fn().mockResolvedValue({
				execution: {
					executionId: "execution-1",
					conversationId: conversation.conversationId,
					sourceMessageId: "message-1",
					status: "completed",
					createdAt: new Date("2026-09-06T00:00:01.000Z"),
					updatedAt: new Date("2026-09-06T00:00:03.000Z"),
					traceId: "trace-1",
				},
				events: [
					{
						...persistedEvent,
						eventType: "execution.status",
						eventPayload: { type: "execution.status", status: "completed" },
					},
				],
			}),
			replay: vi
				.fn()
				.mockResolvedValueOnce({
					outcome: "events",
					events: [persistedEvent],
					resumeCursor: "cursor-1",
				})
				.mockResolvedValue({
					outcome: "reload",
					reason: "cursor_expired",
					resumeCursor: "cursor-1",
				}),
		},
		streamPollIntervalMs: 1,
		...overrides,
	};
}

function testApp(input = dependencies()) {
	const app = new Hono();
	registerConversationRoutes(app, input);
	return { app, dependencies: input };
}

const commandHeaders = {
	"content-type": "application/json",
	"Idempotency-Key": "Command.Aa-01",
};

describe("Conversation HTTP routes", () => {
	it("requires an explicit versioned write and rejects caller-supplied identity", async () => {
		const input = dependencies();
		const requestMetadataRecovery = vi
			.fn()
			.mockResolvedValue({ outcome: "scheduled", recoveryRef: "intent-ref" });
		const { app } = testApp({
			...input,
			commands: (identity) => ({
				...input.commands(identity),
				requestMetadataRecovery,
			}),
		});
		const url = `/api/v2/conversations/${conversation.conversationId}/executions/execution-1/archive-recovery`;
		const selected = {
			schemaVersion: 1,
			kind: "original-turn-archive",
			failureRef: "original-archive",
			failureRevision: 2,
		};
		const post = (body: unknown) =>
			app.request(url, {
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify(body),
			});
		expect((await app.request(url)).status).toBe(404);
		expect((await post({ ...selected, actorId: "other-user" })).status).toBe(
			400,
		);
		expect(requestMetadataRecovery).not.toHaveBeenCalled();
		const response = await post(selected);
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({
			schemaVersion: 1,
			outcome: "scheduled",
			recoveryRef: "intent-ref",
		});
		expect(requestMetadataRecovery).toHaveBeenCalledOnce();
		expect(requestMetadataRecovery.mock.calls[0]?.[0]).toEqual({
			schemaVersion: 1,
			conversationId: conversation.conversationId,
			executionId: "execution-1",
			purpose: {
				...selected,
				idempotencyKey: commandHeaders["Idempotency-Key"],
			},
		});
	});
	it.each([
		["revoked", 404],
		["unavailable", 503],
	] as const)(
		"withholds an archive receipt if the current read becomes %s while the transaction waits",
		async (state, status) => {
			const entered = Promise.withResolvers<void>();
			const lock = Promise.withResolvers<void>();
			const unused = async (): Promise<never> => {
				throw new Error("Unexpected transaction operation");
			};
			let refused = false;
			const authorize = vi.fn(async (request: unknown) => {
				expect(request).toEqual({
					schemaVersion: 1,
					operation: "conversation.read",
					conversationId: conversation.conversationId,
				});
				if (!refused) return { outcome: "allowed" as const, authority };
				if (state === "unavailable") throw new Error("Directory unavailable");
				return { outcome: "denied" as const };
			});
			const receipt = vi.fn(() => ({
				outcome: "coalesced" as const,
				recoveryRef: "unreadable-intent",
			}));
			const { app } = testApp(
				dependencies({
					commands: () =>
						createConversationExecutionUseCaseV1({
							authorization: { authorize },
							transaction: {
								async requestArchiveRecovery(_request, revalidateRead) {
									entered.resolve();
									await lock.promise;
									return (await revalidateRead())
										? receipt()
										: { outcome: "denied" };
								},
								requestMetadataRecovery: unused,
								readConversation: unused,
								createConversation: unused,
								executeMessage: unused,
								executeRegeneration: unused,
								executeStop: unused,
								executeModelSelection: unused,
							},
						}),
				}),
			);
			const pending = app.request(
				`/api/v2/conversations/${conversation.conversationId}/executions/execution-1/archive-recovery`,
				{
					method: "POST",
					headers: commandHeaders,
					body: JSON.stringify({
						schemaVersion: 1,
						kind: "original-turn-archive",
						failureRef: "original-archive",
						failureRevision: 2,
					}),
				},
			);
			await entered.promise;
			refused = true;
			lock.resolve();
			const response = await pending;
			expect(response.status).toBe(status);
			expect(await response.text()).not.toContain("unreadable-intent");
			expect(authorize).toHaveBeenCalledTimes(2);
			expect(receipt).not.toHaveBeenCalled();
		},
	);

	it("reads a stop-timeout fact and the subsequent terminal result from V2 history", async () => {
		const input = dependencies();
		const detail = await input.query.get(
			{ actorId: identity.userId, channelId: "web" },
			conversation.conversationId,
		);
		if (!detail) throw new Error("Missing detail fixture");
		const events = [
			{
				...persistedEvent,
				eventType: "task.status",
				eventPayload: {
					type: "task.status",
					status: "unknown",
					reason: "STOP_CONFIRMATION_TIMEOUT",
				},
			},
			{
				...persistedEvent,
				eventId: "terminal-event",
				sequence: 2,
				conversationCursor: "cursor-2",
				eventType: "execution.status",
				eventPayload: { type: "execution.status", status: "failed" },
			},
		];
		input.query.get = vi.fn().mockResolvedValue({ ...detail, events });
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events,
				resumeCursor: "cursor-2",
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: "cursor-2",
			});
		const { app } = testApp(input);
		const response = await app.request("/api/v2/conversations/conversation-1");
		expect(response.status).toBe(200);
		const history = ConversationDetailProjectionV2Schema.parse(
			await response.json(),
		);
		expect(history.events.map((event) => event.type)).toEqual([
			"task.status",
			"execution.status",
		]);
		const stream = await (
			await app.request("/api/v2/conversations/conversation-1/events")
		).text();
		const streamed = stream
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV2Schema.parse(JSON.parse(line.slice(6))),
			)
			.filter((event) => event.kind === "event");
		expect(streamed).toEqual(history.events);
	});
	it("serves V2 detail and execution projections with durable events", async () => {
		const { app } = testApp();
		const detail = await app.request("/api/v2/conversations/conversation-1");
		const execution = await app.request(
			"/api/v2/conversations/conversation-1/executions/execution-1",
		);
		expect(detail.status).toBe(200);
		expect(execution.status).toBe(200);
		const detailBody = ConversationDetailProjectionV2Schema.parse(
			await detail.json(),
		);
		const executionBody = ExecutionDetailProjectionV2Schema.parse(
			await execution.json(),
		);
		expect(detailBody.events).toHaveLength(1);
		expect(executionBody.events).toHaveLength(1);
		expect(detailBody.sessionAvailability).toBe("ready");
	});

	it.each([
		[{ sandboxReady: false }, "preparing"],
		[{ sandboxReady: false, sandboxUpdating: true }, "updating"],
		// 空闲回收后可由下一条消息恢复（#2239）。
		[{ sandboxReady: false, sandboxResumable: true }, "ready"],
		[{ sandboxReady: true }, "ready"],
	] as const)(
		"projects the Session readiness %o as %s (#1534, #1523)",
		async (readiness, expected) => {
			const input = dependencies();
			const current = await input.query.get(
				{ actorId: identity.userId, channelId: "web" },
				"conversation-1",
			);
			if (!current) throw new Error("Expected detail");
			input.query.get = vi.fn().mockResolvedValue({
				...current,
				conversation: {
					...current.conversation,
					sandbox: {
						schemaVersion: 1,
						sandboxId: "sandbox-1",
						sessionId: conversation.conversationId,
						agentId: conversation.agentId,
						principal: { kind: "user", id: identity.userId },
						channelId: "web",
						generation: 1,
						resourceName: "sandbox-1",
						workspaceScope: "workspace-1",
					},
					...readiness,
				},
			});
			const response = await testApp(input).app.request(
				"/api/v2/conversations/conversation-1",
			);
			expect(
				ConversationDetailProjectionV2Schema.parse(await response.json())
					.sessionAvailability,
			).toBe(expected);
		},
	);

	it("keeps V2 conversation and execution reads actor-scoped", async () => {
		const input = dependencies();
		input.commands(identity).readConversation = vi
			.fn()
			.mockResolvedValue({ outcome: "denied" });
		for (const path of [
			"/api/v2/conversations/conversation-1",
			"/api/v2/conversations/conversation-1/executions/execution-1",
		]) {
			const response = await testApp(input).app.request(path);
			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({
				code: "RESOURCE_UNAVAILABLE",
			});
		}
		expect(input.query.get).not.toHaveBeenCalled();
		expect(input.query.getExecution).not.toHaveBeenCalled();
	});

	it("gives the detail read the request's abort signal so a closed page stops its query (#1732)", async () => {
		const input = dependencies();
		const controller = new AbortController();
		const response = await testApp(input).app.request(
			"/api/v2/conversations/conversation-1",
			{ signal: controller.signal },
		);
		expect(response.status).toBe(200);
		const signal = vi.mocked(input.query.get).mock.calls.at(-1)?.[2];
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(signal?.aborted).toBe(false);
		controller.abort();
		expect(signal?.aborted).toBe(true);
	});

	it("maps generated command requests to the Core seam without caller identity", async () => {
		const { app, dependencies: input } = testApp();
		const create = await app.request("/api/v1/agents/agent-1/conversations", {
			method: "POST",
			headers: commandHeaders,
			body: JSON.stringify({ schemaVersion: 1 }),
		});
		const message = await app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			},
		);
		const regenerate = await app.request(
			"/api/v1/conversations/conversation-1/regenerations",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, messageId: "message-1" }),
			},
		);
		const stop = await app.request(
			"/api/v1/conversations/conversation-1/stops",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({
					schemaVersion: 1,
					targetExecutionId: "execution-1",
				}),
			},
		);
		const selection = await app.request(
			"/api/v1/conversations/conversation-1/model-selection",
			{
				method: "PUT",
				headers: commandHeaders,
				body: JSON.stringify({
					schemaVersion: 1,
					modelOptionId: "model-primary",
					reasoningLevel: "medium",
				}),
			},
		);

		expect([
			create.status,
			message.status,
			regenerate.status,
			stop.status,
			selection.status,
		]).toEqual([201, 202, 202, 202, 200]);
		expect(await stop.json()).toMatchObject({
			messageId: null,
			executionId: "execution-1",
		});
		expect(await selection.json()).toMatchObject({
			selectedModelOptionId: "model-primary",
			selectedReasoningLevel: "medium",
		});
		expect(input.commands).toHaveBeenCalledTimes(5);
		const command = input.commands(identity);
		expect(command.accept).toHaveBeenCalledWith(
			expect.objectContaining({
				conversationId: "conversation-1",
				text: "Run it",
				idempotencyKey: "Command.Aa-01",
			}),
		);
		expect(command.accept).not.toHaveBeenCalledWith(
			expect.objectContaining({ actorId: expect.anything() }),
		);
		expect(command.selectModel).toHaveBeenCalledWith(
			expect.objectContaining({
				command: "model.select",
				modelOptionId: "model-primary",
				reasoningLevel: "medium",
			}),
		);
	});

	it("maps Browser commands through the server-owned bridge and preserves replay outcomes", async () => {
		const browserCommands = {
			invoke: vi.fn().mockResolvedValue({
				outcome: "accepted" as const,
				conversationId: "conversation-1",
				executionId: "execution-1",
				handoffId: "handoff-1",
			}),
		};
		const input = dependencies({ browserCommands });
		const app = testApp(input).app;
		const request = {
			schemaVersion: 1,
			command: "take_over",
			handoffId: "handoff-1",
		};
		const first = await app.request(
			"/api/v1/conversations/conversation-1/browser/commands",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify(request),
			},
		);
		browserCommands.invoke.mockResolvedValueOnce({
			outcome: "replayed" as const,
			conversationId: "conversation-1",
			executionId: "execution-1",
			handoffId: "handoff-1",
		});
		const replay = await app.request(
			"/api/v1/conversations/conversation-1/browser/commands",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify(request),
			},
		);
		expect(first.status).toBe(202);
		expect(replay.status).toBe(202);
		expect(await replay.json()).toMatchObject({ outcome: "replayed" });
		expect(browserCommands.invoke).toHaveBeenCalledWith(
			expect.objectContaining({
				identity,
				conversationId: "conversation-1",
				idempotencyKey: "Command.Aa-01",
				command: request,
			}),
		);
	});

	it("fails closed when the Browser bridge is not mounted", async () => {
		const response = await testApp().app.request(
			"/api/v1/conversations/conversation-1/browser/commands",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({
					schemaVersion: 1,
					command: "revoke",
					handoffId: "handoff-1",
				}),
			},
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			code: "RUNTIME_UNAVAILABLE",
		});
	});

	it("rejects a bridge result for a different Conversation", async () => {
		const browserCommands = {
			invoke: vi.fn().mockResolvedValue({
				outcome: "accepted" as const,
				conversationId: "foreign-conversation",
				executionId: "execution-1",
				handoffId: "handoff-1",
			}),
		};
		const response = await testApp(
			dependencies({ browserCommands }),
		).app.request("/api/v1/conversations/conversation-1/browser/commands", {
			method: "POST",
			headers: commandHeaders,
			body: JSON.stringify({
				schemaVersion: 1,
				command: "take_over",
				handoffId: "handoff-1",
			}),
		});
		expect(response.status).toBe(503);
	});

	it("accepts a standard first message with effective defaults without an active Runtime directory", async () => {
		const runtimeReader = { read: vi.fn().mockResolvedValue(null) };
		const modelSelection = createConversationModelSelectionReaderV1({
			runtimeReader,
			readTarget: async () => ({
				configuration: {
					agentId: "agent-1",
					source: {
						kind: "standard",
						templateId: "codex",
						connectionEnabled: false,
					},
					modelOptions: [
						{
							optionId: "model-primary",
							endpointId: "relay",
							modelId: "model-1",
							reasoningLevels: ["medium"],
						},
					],
					defaultModelOptionId: "model-primary",
					defaultReasoningLevel: "medium",
				},
				modelSelectionSupported: true,
			}),
		});
		const input = dependencies({ modelSelection });
		const app = testApp(input).app;
		const response = await app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "First message" }),
			},
		);
		expect(response.status).toBe(202);
		expect(runtimeReader.read).not.toHaveBeenCalled();
		expect(input.commands(identity).accept).toHaveBeenCalledOnce();
	});

	it("does not read the Runtime directory before the first message without a selection", async () => {
		const reader = { read: vi.fn() };
		const input = dependencies({ modelSelection: reader });
		const commands = input.commands(identity);
		commands.readConversation = vi.fn().mockResolvedValue({
			outcome: "found",
			result: {
				schemaVersion: 1,
				conversation: {
					schemaVersion: 1,
					conversationId: conversation.conversationId,
					agentId: conversation.agentId,
					actorId: identity.userId,
					channelId: "web",
					status: conversation.status,
					sessionGeneration: 1,
					hostSessionRef: null,
					authorizationRevision: identity.authorizationRevision,
					lastConversationCursor: 1,
					selectedModelOptionId: null,
					selectedReasoningLevel: null,
					createdAt: conversation.createdAt,
					updatedAt: conversation.updatedAt,
				},
				modelSelectionFallback: null,
			},
		});
		const app = testApp({ ...input, commands: () => commands }).app;
		const response = await app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "First message" }),
			},
		);
		expect(response.status).toBe(202);
		expect(reader.read).not.toHaveBeenCalled();
		expect(commands.accept).toHaveBeenCalledOnce();
	});

	it("projects the authorized Runtime directory and rejects stale custom choices before selection or submit", async () => {
		const reader = {
			read: vi
				.fn()
				.mockResolvedValueOnce({
					agentId: "agent-1",
					source: "custom-platform-adapter" as const,
					available: true,
					options: [
						{
							optionId: "runtime-model",
							displayName: "Runtime Model",
							modelId: "runtime-model",
							reasoningLevels: ["medium"],
						},
					],
					currentModelOptionId: "runtime-model",
					currentReasoningLevel: "medium",
				})
				.mockResolvedValue({
					agentId: "agent-1",
					source: "custom-platform-adapter" as const,
					available: true,
					options: [],
					currentModelOptionId: null,
					currentReasoningLevel: null,
				}),
		};
		const input = dependencies({ modelSelection: reader });
		const app = testApp(input).app;
		const listed = await app.request(
			"/api/v1/conversations/conversation-1/model-selection",
		);
		expect(listed.status).toBe(200);
		expect(
			ConversationModelSelectionProjectionV1Schema.parse(await listed.json()),
		).toMatchObject({
			source: "custom-platform-adapter",
			options: [{ optionId: "runtime-model" }],
			currentModelOptionId: "runtime-model",
		});
		const stale = await app.request(
			"/api/v1/conversations/conversation-1/model-selection",
			{
				method: "PUT",
				headers: commandHeaders,
				body: JSON.stringify({
					schemaVersion: 1,
					modelOptionId: "runtime-model",
					reasoningLevel: "medium",
				}),
			},
		);
		expect(stale.status).toBe(409);
		expect(input.commands(identity).selectModel).not.toHaveBeenCalled();
		const message = await app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			},
		);
		expect(message.status).toBe(409);
		expect(input.commands(identity).accept).not.toHaveBeenCalled();
	});

	it("uses the projection-only query for model selection responses", async () => {
		const input = dependencies();
		input.query.getProjection = vi.fn().mockResolvedValue(conversation);
		input.query.get = vi
			.fn()
			.mockRejectedValue(new Error("event history must not be read"));
		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/model-selection",
			{
				method: "PUT",
				headers: commandHeaders,
				body: JSON.stringify({
					schemaVersion: 1,
					modelOptionId: "model-primary",
					reasoningLevel: "medium",
				}),
			},
		);
		expect(response.status).toBe(200);
		expect(input.query.getProjection).toHaveBeenCalledOnce();
		expect(input.query.get).not.toHaveBeenCalled();
	});

	it("rejects caller identity, invalid idempotency, and busy commands with redacted errors", async () => {
		const busy = dependencies();
		busy.commands(identity).accept = vi
			.fn()
			.mockResolvedValue({ outcome: "busy" });
		const { app } = testApp(busy);
		const injected = await app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({
					schemaVersion: 1,
					text: "Run it",
					actorId: "user-2",
				}),
			},
		);
		const invalidKey = await app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			},
		);
		const busyResponse = await app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			},
		);

		expect([injected.status, invalidKey.status, busyResponse.status]).toEqual([
			400, 400, 409,
		]);
		const error = PilotProtocolErrorV1Schema.parse(await busyResponse.json());
		expect(error).toMatchObject({ code: "AGENT_BUSY", retryable: true });
		expect(JSON.stringify(error)).not.toContain("Run it");
	});

	it("reports a preparing Session as a retryable start, not as lost access (#1534)", async () => {
		const input = dependencies();
		const command = input.commands(identity);
		command.accept = vi.fn().mockResolvedValue({ outcome: "starting" });
		command.regenerate = vi.fn().mockResolvedValue({ outcome: "starting" });
		const { app } = testApp(input);
		const responses = await Promise.all([
			app.request("/api/v1/conversations/conversation-1/messages", {
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			}),
			app.request("/api/v1/conversations/conversation-1/regenerations", {
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, messageId: "message-1" }),
			}),
		]);

		expect(responses.map(({ status }) => status)).toEqual([409, 409]);
		for (const response of responses)
			expect(
				PilotProtocolErrorV1Schema.parse(await response.json()),
			).toMatchObject({ code: "AGENT_STARTING", retryable: true });
	});

	it("maps temporarily unavailable Agent commands to a retryable Runtime error", async () => {
		const input = dependencies({
			authorization: {
				authorize: vi.fn().mockResolvedValue({ outcome: "unavailable" }),
			},
		});
		const command = input.commands(identity);
		command.createConversation = vi
			.fn()
			.mockResolvedValue({ outcome: "denied" });
		command.accept = vi.fn().mockResolvedValue({ outcome: "denied" });
		command.regenerate = vi.fn().mockResolvedValue({ outcome: "denied" });
		const { app } = testApp(input);
		const responses = await Promise.all([
			app.request("/api/v1/agents/agent-1/conversations", {
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1 }),
			}),
			app.request("/api/v1/conversations/conversation-1/messages", {
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			}),
			app.request("/api/v1/conversations/conversation-1/regenerations", {
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, messageId: "message-1" }),
			}),
		]);

		expect(responses.map(({ status }) => status)).toEqual([503, 503, 503]);
		for (const response of responses) {
			expect(await response.json()).toMatchObject({
				code: "RUNTIME_UNAVAILABLE",
				retryable: true,
			});
		}
	});

	// #4048：一页会话逐个读取当前状态；同时进行的读取不超过 4 个，结果顺序不变。
	it("reads a conversation page with at most four concurrent reads", async () => {
		const input = dependencies();
		const items = Array.from({ length: 10 }, (_, index) => ({
			...conversation,
			conversationId: `conversation-${index + 1}`,
		}));
		vi.mocked(input.query.list).mockResolvedValue({ items, nextCursor: null });
		const command = input.commands(identity);
		const found = (await command.readConversation({
			schemaVersion: 1,
			conversationId: "conversation-1",
		})) as { outcome: "found"; result: { conversation: object } };
		let active = 0;
		let peak = 0;
		const readConversation = vi.fn(
			async (request: { conversationId: string }) => {
				active++;
				peak = Math.max(peak, active);
				await delay(5);
				active--;
				return {
					...found,
					result: {
						...found.result,
						conversation: {
							...found.result.conversation,
							conversationId: request.conversationId,
						},
					},
				};
			},
		);
		command.readConversation = readConversation as never;

		const response = await testApp(input).app.request(
			"/api/v1/agents/agent-1/conversations",
		);

		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			items: { conversationId: string }[];
		};
		expect(body.items.map(({ conversationId }) => conversationId)).toEqual(
			items.map(({ conversationId }) => conversationId),
		);
		expect(readConversation).toHaveBeenCalledTimes(10);
		expect(peak).toBe(4);
	});

	it("defaults both Web history routes to continuable sessions until asked for read-only rows", async () => {
		const list = vi.fn().mockResolvedValue({
			items: [],
			nextCursor: null,
			unavailableAgentIds: [],
		});
		const input = dependencies({ recent: { list } });
		const { app } = testApp(input);
		for (const includeReadOnly of [false, true]) {
			const suffix = includeReadOnly ? "?includeReadOnly=true" : "";
			expect(
				(await app.request("/api/v1/agents/agent-1/conversations" + suffix))
					.status,
			).toBe(200);
			expect(input.query.list).toHaveBeenLastCalledWith(
				{ actorId: identity.userId, channelId: "web" },
				"agent-1",
				{ limit: 50, includeReadOnly },
			);
			expect(
				(await app.request("/api/v2/me/conversations/recent" + suffix)).status,
			).toBe(200);
			expect(list).toHaveBeenLastCalledWith(identity.userId, {
				includeReadOnly,
			});
		}
	});

	it("authorizes file inputs before submitting a Web message with no text", async () => {
		const authorizeInputs = vi.fn().mockResolvedValue(undefined);
		const fileAuthorization = {};
		const input = dependencies({
			files: {
				service: { authorizeInputs },
				authorization: () => fileAuthorization,
			} as unknown as NonNullable<ConversationRoutesDependencies["files"]>,
		});
		const { app } = testApp(input);
		const send = (attachments: string[]) =>
			app.request("/api/v1/conversations/conversation-1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Idempotency-Key": "attachment-only-key",
				},
				body: JSON.stringify({ schemaVersion: 1, text: "", attachments }),
			});
		expect((await send([])).status).toBe(400);
		expect(authorizeInputs).not.toHaveBeenCalled();
		expect((await send(["file-1"])).status).toBe(202);
		expect(authorizeInputs).toHaveBeenCalledWith(
			"conversation-1",
			["file-1"],
			fileAuthorization,
		);
		const accept = input.commands(identity).accept;
		expect(accept).toHaveBeenCalledWith(
			expect.objectContaining({ text: "", attachments: ["file-1"] }),
		);
		authorizeInputs.mockRejectedValueOnce(new Error("File unavailable"));
		expect((await send(["other-actor-file"])).status).toBe(404);
		expect(accept).toHaveBeenCalledTimes(1);
	});

	it("renames a Web conversation only within the current owner's scope", async () => {
		const input = dependencies();
		const renameTitle = vi.fn().mockResolvedValue("accepted");
		const { app } = testApp({
			...input,
			commands: () => ({ ...input.commands(identity), renameTitle }),
		});
		const rename = (id: string, title: string) =>
			app.request(`/api/v1/conversations/${id}/title`, {
				method: "PUT",
				headers: {
					"content-type": "application/json",
					"Idempotency-Key": "rename-request",
				},
				body: JSON.stringify({ schemaVersion: 1, title }),
			});
		const renamed = await rename("conversation-1", "工具使用记录");
		expect(renamed.status).toBe(200);
		expect(await renamed.json()).toEqual({
			schemaVersion: 1,
			title: "工具使用记录",
		});
		expect(renameTitle).toHaveBeenCalledWith(
			expect.objectContaining({
				conversationId: "conversation-1",
				title: "工具使用记录",
				idempotencyKey: "rename-request",
			}),
		);
		renameTitle.mockResolvedValueOnce("conflict");
		expect((await rename("conversation-1", "另一个标题")).status).toBe(409);

		const tooLong = "𠮷".repeat(61);
		const invalid = await rename("conversation-1", tooLong);
		expect(invalid.status).toBe(400);
		expect(await invalid.text()).not.toContain(tooLong);

		vi.mocked(input.commands(identity).readConversation).mockResolvedValue({
			outcome: "denied",
		});
		renameTitle.mockResolvedValue("denied");
		for (const id of ["another-actor-conversation", "missing-conversation"]) {
			const rejected = await rename(id, "不可见标题");
			expect(rejected.status).toBe(404);
			expect(await rejected.text()).not.toContain("不可见标题");
			const read = await app.request(`/api/v2/conversations/${id}`);
			expect(read.status).toBe(404);
		}
		expect(renameTitle).toHaveBeenCalledTimes(4);
	});

	it("returns actor-scoped history, timeline, and execution details", async () => {
		const { app, dependencies: input } = testApp();
		const list = await app.request("/api/v1/agents/agent-1/conversations");
		const detail = await app.request("/api/v1/conversations/conversation-1");
		const execution = await app.request(
			"/api/v1/conversations/conversation-1/executions/execution-1",
		);

		expect(list.status).toBe(200);
		expect(await list.json()).toMatchObject({
			items: [{ conversationId: "conversation-1", title: null }],
		});
		const timeline = ConversationDetailProjectionV1Schema.parse(
			await detail.json(),
		);
		expect(timeline.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "user", text: "Run it" }),
				expect.objectContaining({ role: "assistant", text: "Hello" }),
			]),
		);
		expect(
			ExecutionDetailProjectionV1Schema.parse(await execution.json()),
		).toMatchObject({ status: "completed", error: null });
		expect(input.query.get).toHaveBeenCalledWith(
			{ actorId: "user-1", channelId: "web" },
			"conversation-1",
			expect.any(AbortSignal),
			undefined,
		);
	});

	it.each(["execution", "conversation", "agent", "event", "revoked"])(
		"rejects %s mismatch before returning an execution detail",
		async (mismatch) => {
			const input = dependencies();
			const original = await input.query.getExecution(
				{ actorId: "user-1", channelId: "web" },
				"conversation-1",
				"execution-1",
			);
			if (!original) throw new Error("Expected execution fixture");
			const commands = input.commands(identity);
			const readConversation = vi.mocked(commands.readConversation);
			vi.mocked(input.query.getExecution).mockImplementationOnce(async () => {
				if (mismatch === "revoked")
					readConversation.mockResolvedValue({ outcome: "denied" });
				return {
					...original,
					execution: {
						...original.execution,
						...(mismatch === "execution"
							? { executionId: "other-execution" }
							: {}),
						...(mismatch === "conversation"
							? { conversationId: "other-conversation" }
							: {}),
						...(mismatch === "agent" ? { agentId: "other-agent" } : {}),
					},
					events:
						mismatch === "event"
							? original.events.map((event) => ({
									...event,
									executionId: "other-execution",
								}))
							: original.events,
				};
			});
			const response = await testApp(input).app.request(
				"/api/v2/conversations/conversation-1/executions/execution-1",
			);
			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({
				code: "RESOURCE_UNAVAILABLE",
			});
		},
	);

	it("negotiates the original Skill binding and independent load status in both V2 reads", async () => {
		const input = dependencies();
		const scope = { actorId: "user-1", channelId: "web" };
		const original = await input.query.getExecution(
			scope,
			"conversation-1",
			"execution-1",
		);
		const history = await input.query.get(scope, "conversation-1");
		if (!original || !history) throw new Error("Expected read fixtures");
		const execution = {
			...original.execution,
			sourceMessageId: null,
			nativeInvocation: {
				kind: "skill",
				name: "connection-result",
				source: "agent-infra",
				version: "1.2.3",
				parameters: "private parameters",
			},
		};
		vi.mocked(input.query.getExecution).mockResolvedValue({
			...original,
			execution,
		} as typeof original);
		vi.mocked(input.query.get).mockResolvedValue({
			...history,
			executions: [execution],
		} as typeof history);
		const { app } = testApp(input);
		const headers = { "x-platform-native-invocation": "1" };
		const path = "/api/v2/conversations/conversation-1";
		const response = await app.request(`${path}/executions/execution-1`, {
			headers,
		});
		expect(response.status).toBe(200);
		const body = ExecutionDetailProjectionV2Schema.parse(await response.json());
		expect(body).toMatchObject({
			status: "completed",
			invocation: {
				kind: "skill",
				name: "connection-result",
				source: "agent-infra",
				version: "1.2.3",
			},
			skillLoad: {
				status: "LOAD_UNPROVEN",
				reason: "NO_TRUSTED_LOAD_RECEIPT",
				byteVerification: "unverified",
				nativeAcceptance: "unverified",
			},
		});
		expect(body.invocation).not.toHaveProperty("parameters");
		expect(await (await app.request(path, { headers })).json()).toMatchObject({
			nativeInvocations: [
				{ executionId: "execution-1", status: "completed", ...body.invocation },
			],
		});
		expect(
			await (await app.request(`${path}/executions/execution-1`)).json(),
		).not.toHaveProperty("invocation");
		expect(await (await app.request(path)).json()).not.toHaveProperty(
			"nativeInvocations",
		);
	});

	it("exposes only bounded Skill facts to a detail client that negotiates the projection", async () => {
		const input = dependencies();
		const original = await input.query.getExecution(
			{ actorId: "user-1", channelId: "web" },
			"conversation-1",
			"execution-1",
		);
		if (!original) throw new Error("Expected execution fixture");
		const result = {
			...original,
			execution: {
				...original.execution,
				nativeInvocation: { kind: "skill" as const, name: "connection-result" },
			},
			skillEvidence: {
				byteVerification: { status: "verified" as const },
				nativeAcceptance: {
					status: "unverified" as const,
					reason: "NATIVE_ACCEPTANCE_UNCONFIRMED" as const,
				},
				nativeSessionId: "private-session-id",
			},
		};
		vi.mocked(input.query.getExecution).mockResolvedValue(result);
		const { app } = testApp(input);
		const path = "/api/v2/conversations/conversation-1/executions/execution-1";
		const headers = { "x-platform-native-invocation": "1" };
		const legacy = await app.request(path, { headers });
		expect(await legacy.json()).not.toHaveProperty("skillEvidence");

		const response = await app.request(path, {
			headers: { ...headers, "x-platform-skill-evidence": "1" },
		});
		expect(response.status).toBe(200);
		const body = ExecutionDetailProjectionV2Schema.parse(await response.json());
		expect(body.status).toBe("completed");
		expect(body.skillLoad?.status).toBe("LOAD_UNPROVEN");
		expect(body.skillEvidence).toEqual({
			byteVerification: { status: "verified" },
			nativeAcceptance: {
				status: "unverified",
				reason: "NATIVE_ACCEPTANCE_UNCONFIRMED",
			},
		});
		expect(JSON.stringify(body)).not.toContain("private-session-id");
	});

	it("uses the authoritative Core status across a normal read transition", async () => {
		const input = dependencies();
		const current = await input.query.get(
			{ actorId: identity.userId, channelId: "web" },
			"conversation-1",
		);
		if (!current) throw new Error("Expected Conversation fixture");
		input.query.get = vi.fn().mockResolvedValue({
			...current,
			conversation: { ...conversation, status: "ready" },
		});

		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			conversation: { status: "active" },
		});
	});

	it("exposes the persisted supplementary delivery failure reason", async () => {
		const input = dependencies();
		const current = await input.query.get(
			{ actorId: identity.userId, channelId: "web" },
			"conversation-1",
		);
		if (!current) throw new Error("Expected Conversation fixture");
		input.query.get = vi.fn().mockResolvedValue({
			...current,
			messages: [
				{
					...current.messages[0],
					status: "failed",
					failureCode: "ORIGINAL_RESPONSE_NOT_STARTED",
				},
			],
		});

		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1",
		);
		const detail = ConversationDetailProjectionV1Schema.parse(
			await response.json(),
		);

		expect(response.status).toBe(200);
		expect(detail.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "user",
					status: "failed",
					error: expect.objectContaining({
						code: "ORIGINAL_RESPONSE_NOT_STARTED",
					}),
				}),
			]),
		);
	});

	// #3377：V2 读取在失败回答上附带 Core 的用户可见失败分类；V1 投影保持不变，不外露原因码。
	it("classifies a failed answer only in the V2 conversation read", async () => {
		const input = dependencies();
		const current = await input.query.get(
			{ actorId: identity.userId, channelId: "web" },
			"conversation-1",
		);
		if (!current) throw new Error("Expected Conversation fixture");
		input.query.get = vi.fn().mockResolvedValue({
			...current,
			executions: current.executions.map((item) => ({
				...item,
				status: "failed",
				traceId: "trace-failed",
				failure: { dispatchCode: "RUNTIME_SESSION_PREPARATION_FAILED" },
			})),
		});
		const { app } = testApp(input);
		const v2 = ConversationDetailProjectionV2Schema.parse(
			await (await app.request("/api/v2/conversations/conversation-1")).json(),
		);
		expect(v2.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "assistant",
					status: "failed",
					error: expect.objectContaining({
						code: "EXECUTION_FAILED",
						traceId: "trace-failed",
					}),
					failure: {
						category: "session_preparation_failed",
						message: "会话准备失败，请重试，仍失败时新建会话",
					},
				}),
			]),
		);
		const v1Body = await (
			await app.request("/api/v1/conversations/conversation-1")
		).text();
		const v1 = ConversationDetailProjectionV1Schema.parse(JSON.parse(v1Body));
		expect(
			v1.messages.find((message) => message.role === "assistant"),
		).toMatchObject({ status: "failed" });
		expect(v1Body).not.toContain("failure");
		expect(`${v1Body}${JSON.stringify(v2)}`).not.toContain(
			"RUNTIME_SESSION_PREPARATION_FAILED",
		);
	});

	it("maps an authorized unavailable Conversation without exposing internals", async () => {
		const input = dependencies();
		input.commands(identity).accept = vi
			.fn()
			.mockResolvedValue({ outcome: "denied" });
		const current = await input.query.get(
			{ actorId: identity.userId, channelId: "web" },
			"conversation-1",
		);
		if (!current) throw new Error("Expected Conversation fixture");
		input.query.get = vi.fn().mockResolvedValue({
			...current,
			conversation: { ...conversation, status: "unavailable" },
		});
		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			},
		);

		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			code: "CONVERSATION_UNAVAILABLE",
			retryable: false,
		});
	});

	it("maps a regenerate on an unavailable Conversation to the same public error", async () => {
		const input = dependencies();
		input.commands(identity).regenerate = vi
			.fn()
			.mockResolvedValue({ outcome: "denied" });
		const current = await input.query.get(
			{ actorId: identity.userId, channelId: "web" },
			"conversation-1",
		);
		if (!current) throw new Error("Expected Conversation fixture");
		input.query.get = vi.fn().mockResolvedValue({
			...current,
			conversation: { ...conversation, status: "unavailable" },
		});
		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/regenerations",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, messageId: "message-1" }),
			},
		);

		expect(response.status).toBe(409);
		expect(
			PilotProtocolErrorV1Schema.parse(await response.json()),
		).toMatchObject({
			code: "CONVERSATION_UNAVAILABLE",
			retryable: false,
		});
	});

	it("does not inspect an actor-scoped row after Conversation access is revoked", async () => {
		const input = dependencies({
			authorization: {
				authorize: vi.fn().mockResolvedValue({ outcome: "denied" }),
			},
		});
		input.commands(identity).accept = vi
			.fn()
			.mockResolvedValue({ outcome: "denied" });
		const get = vi.fn().mockResolvedValue({
			conversation: { ...conversation, status: "unavailable" },
			messages: [],
			executions: [],
			events: [],
		});
		input.query.get = get;

		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			},
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "RESOURCE_UNAVAILABLE",
		});
		expect(get).not.toHaveBeenCalled();
	});

	it("makes missing and forbidden conversations indistinguishable", async () => {
		for (const conversationId of [
			"conversation-private",
			"conversation-missing",
		]) {
			const input = dependencies();
			input.commands(identity).readConversation = vi
				.fn()
				.mockResolvedValue({ outcome: "denied" });
			const response = await testApp(input).app.request(
				`/api/v1/conversations/${conversationId}`,
			);
			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({
				code: "RESOURCE_UNAVAILABLE",
			});
		}
	});

	it("fails closed when an authorization Adapter changes the trusted actor", async () => {
		const input = dependencies({
			authorization: {
				authorize: vi.fn().mockResolvedValue({
					outcome: "allowed",
					authority: { ...authority, actorId: "user-other" },
				}),
			},
		});
		const response = await testApp(input).app.request(
			"/api/v1/agents/agent-1/conversations",
		);

		expect(response.status).toBe(503);
		expect(JSON.stringify(await response.json())).not.toContain("user-other");
	});
});

it("returns a completed Skill reply beside the ordinary answer on repeated V2 history reads", async () => {
	const input = dependencies();
	const detail = await input.query.get(
		{ actorId: identity.userId, channelId: "web" },
		conversation.conversationId,
	);
	if (!detail) throw new Error("Missing history fixture");
	const skillId = "skill-execution";
	const text = {
		...persistedEvent,
		eventId: "skill-text",
		executionId: skillId,
		conversationCursor: "cursor-2",
		eventPayload: { type: "text.delta", text: "Skill result" },
	};
	input.query.get = vi.fn().mockResolvedValue({
		...detail,
		executions: [
			...detail.executions,
			{
				...detail.executions[0],
				executionId: skillId,
				sourceMessageId: null,
				nativeSkill: true,
				status: "completed",
			},
		],
		events: [
			...detail.events,
			text,
			{
				...text,
				eventId: "skill-terminal",
				sequence: 2,
				conversationCursor: "cursor-3",
				eventType: "execution.status",
				eventPayload: { type: "execution.status", status: "completed" },
			},
		],
	});
	const { app } = testApp(input);
	const read = async () => {
		const response = await app.request("/api/v2/conversations/conversation-1");
		expect(response.status).toBe(200);
		return ConversationDetailProjectionV2Schema.parse(await response.json())
			.messages;
	};
	const first = await read();
	expect(first.filter(({ role }) => role === "assistant")).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				executionId: "execution-1",
				replyToMessageId: "message-1",
				answerVersion: 1,
			}),
			expect.objectContaining({
				messageId: "assistant:skill-execution",
				executionId: skillId,
				replyToMessageId: null,
				status: "completed",
				text: "Skill result",
			}),
		]),
	);
	expect(await read()).toEqual(first);
});

describe("Conversation persisted SSE", () => {
	const operationEvent = {
		...persistedEvent,
		eventSchemaVersion: 2 as const,
		eventId: "operation-event-2",
		sequence: 2,
		conversationCursor: "cursor-2",
		eventType: "execution.operation",
		eventPayload: {
			kind: "model",
			operationRef: "model-operation-1",
			attemptRef: "model-attempt-1",
			phase: "intent",
			model: {
				configVersion: "revision-1",
				modelOptionId: "option-1",
				modelId: "model-1",
				reasoningLevel: "medium",
			},
		},
	};
	it("keeps V1 details readable when V2 operation facts are persisted", async () => {
		const input = dependencies();
		const scope = { actorId: identity.userId, channelId: "web" };
		const detail = await input.query.get(scope, conversation.conversationId);
		const execution = await input.query.getExecution(
			scope,
			conversation.conversationId,
			"execution-1",
		);
		if (!detail || !execution) throw new Error("Missing detail fixture");
		input.query.get = vi.fn().mockResolvedValue({
			...detail,
			events: [...detail.events, operationEvent],
		});
		input.query.getExecution = vi.fn().mockResolvedValue({
			...execution,
			events: [...execution.events, operationEvent],
		});
		const { app } = testApp(input);
		const v1Detail = await app.request("/api/v1/conversations/conversation-1");
		const v1Execution = await app.request(
			"/api/v1/conversations/conversation-1/executions/execution-1",
		);
		expect(v1Detail.status).toBe(200);
		expect(v1Execution.status).toBe(200);
		expect(
			ConversationDetailProjectionV1Schema.parse(await v1Detail.json()),
		).toHaveProperty("messages");
		expect(
			ExecutionDetailProjectionV1Schema.parse(await v1Execution.json()),
		).toHaveProperty("processSummary");
	});
	it("preserves mixed V2 history in details and cursor replay", async () => {
		const input = dependencies();
		const scope = { actorId: identity.userId, channelId: "web" };
		const detail = await input.query.get(scope, conversation.conversationId);
		const execution = await input.query.getExecution(
			scope,
			conversation.conversationId,
			"execution-1",
		);
		if (!detail || !execution) throw new Error("Missing detail fixture");
		const events = [persistedEvent, operationEvent];
		input.query.get = vi.fn().mockResolvedValue({ ...detail, events });
		input.query.getExecution = vi
			.fn()
			.mockResolvedValue({ ...execution, events });
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [operationEvent],
				resumeCursor: "cursor-2",
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: "cursor-2",
			});
		const { app } = testApp(input);
		const history = ConversationDetailProjectionV2Schema.parse(
			await (await app.request("/api/v2/conversations/conversation-1")).json(),
		);
		const executionHistory = ExecutionDetailProjectionV2Schema.parse(
			await (
				await app.request(
					"/api/v2/conversations/conversation-1/executions/execution-1",
				)
			).json(),
		);
		expect(
			history.events.map((event) => [event.schemaVersion, event.eventId]),
		).toEqual([
			[1, "event-1"],
			[2, "operation-event-2"],
		]);
		expect(executionHistory.events).toEqual(history.events);
		const response = await app.request(
			"/api/v2/conversations/conversation-1/events?cursor=cursor-1",
		);
		const messages = (await response.text())
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV2Schema.parse(JSON.parse(line.slice(6))),
			);
		expect(messages.filter((message) => message.kind === "event")).toEqual([
			history.events[1],
		]);
		expect(input.query.replay).toHaveBeenNthCalledWith(
			1,
			scope,
			"conversation-1",
			{ kind: "cursor", value: "cursor-1" },
			expect.any(AbortSignal),
		);
	});
	it.each([
		operationEvent,
		{
			...persistedEvent,
			eventId: "task-event-2",
			sequence: 2,
			conversationCursor: "cursor-2",
			eventType: "task.status",
			eventPayload: {
				type: "task.status",
				status: "unknown",
				reason: "STOP_CONFIRMATION_TIMEOUT",
			},
		},
	])(
		"keeps V1 streaming after validated extended facts using the original cursor",
		async (extendedEvent) => {
			const query = dependencies().query;
			query.replay = vi
				.fn()
				.mockResolvedValueOnce({
					outcome: "events",
					events: [persistedEvent, extendedEvent],
					resumeCursor: "cursor-2",
				})
				.mockResolvedValueOnce({
					outcome: "events",
					events: [
						{
							...persistedEvent,
							eventId: "event-3",
							sequence: 3,
							conversationCursor: "cursor-3",
							eventPayload: { type: "text.delta", text: "after operation" },
						},
					],
					resumeCursor: "cursor-3",
				})
				.mockResolvedValue({
					outcome: "reload",
					reason: "cursor_expired",
					resumeCursor: "cursor-3",
				});
			const response = await testApp(dependencies({ query })).app.request(
				"/api/v1/conversations/conversation-1/events",
			);
			expect(response.status).toBe(200);
			const stream = await response.text();
			const messages = stream
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) =>
					ConversationSseMessageV1Schema.parse(JSON.parse(line.slice(6))),
				);
			expect(
				messages
					.filter((message) => message.kind === "event")
					.map((message) => message.eventId),
			).toEqual(["event-1", "event-3"]);
			expect(stream).not.toContain(extendedEvent.eventId);
			expect(query.replay).toHaveBeenNthCalledWith(
				2,
				{ actorId: identity.userId, channelId: "web" },
				conversation.conversationId,
				{ kind: "cursor", value: "cursor-2" },
				expect.any(AbortSignal),
			);
		},
	);
	it.each([
		{ eventSchemaVersion: undefined },
		{
			eventPayload: { ...operationEvent.eventPayload, secret: "must-not-pass" },
		},
		{ eventId: "invalid\nevent" },
		{ sequence: 0 },
	])("rejects malformed V2 facts before V1 streaming: %j", async (change) => {
		const query = dependencies().query;
		query.replay = vi.fn().mockResolvedValue({
			outcome: "events",
			events: [{ ...operationEvent, ...change }],
			resumeCursor: "cursor-2",
		});
		const response = await testApp(dependencies({ query })).app.request(
			"/api/v1/conversations/conversation-1/events",
		);
		expect(response.status).toBe(503);
	});
	const reasoningEvent = {
		...persistedEvent,
		eventId: "reasoning-event-2",
		sequence: 2,
		conversationCursor: "cursor-2",
		eventType: "reasoning.delta",
		eventPayload: {
			type: "reasoning.delta",
			kind: "raw",
			text: "Synthetic thought",
		},
	};
	it("projects reasoning only through V2 reads and skips it on V1 streams (#2979)", async () => {
		const input = dependencies();
		const scope = { actorId: identity.userId, channelId: "web" };
		const detail = await input.query.get(scope, conversation.conversationId);
		const execution = await input.query.getExecution(
			scope,
			conversation.conversationId,
			"execution-1",
		);
		if (!detail || !execution) throw new Error("Missing detail fixture");
		const events = [persistedEvent, reasoningEvent];
		input.query.get = vi.fn().mockResolvedValue({ ...detail, events });
		input.query.getExecution = vi
			.fn()
			.mockResolvedValue({ ...execution, events });
		const { app } = testApp(input);
		const history = ConversationDetailProjectionV2Schema.parse(
			await (await app.request("/api/v2/conversations/conversation-1")).json(),
		);
		const executionHistory = ExecutionDetailProjectionV2Schema.parse(
			await (
				await app.request(
					"/api/v2/conversations/conversation-1/executions/execution-1",
				)
			).json(),
		);
		expect(history.events[1]).toEqual({
			schemaVersion: 2,
			kind: "event",
			eventId: "reasoning-event-2",
			conversationId: conversation.conversationId,
			executionId: "execution-1",
			sequence: 2,
			conversationCursor: "cursor-2",
			occurredAt: "2026-09-06T00:00:02.000Z",
			type: "reasoning.delta",
			payload: { kind: "raw", text: "Synthetic thought" },
		});
		expect(executionHistory.events).toEqual(history.events);
		// V1 详情只有回答正文，思考过程不会混进消息。
		const v1Detail = ConversationDetailProjectionV1Schema.parse(
			await (await app.request("/api/v1/conversations/conversation-1")).json(),
		);
		expect(JSON.stringify(v1Detail)).not.toContain("Synthetic thought");
		const v1Execution = ExecutionDetailProjectionV1Schema.parse(
			await (
				await app.request(
					"/api/v1/conversations/conversation-1/executions/execution-1",
				)
			).json(),
		);
		expect(JSON.stringify(v1Execution)).not.toContain("Synthetic thought");

		const replayed = () =>
			vi
				.fn()
				.mockResolvedValueOnce({
					outcome: "events",
					events: [persistedEvent, reasoningEvent],
					resumeCursor: "cursor-2",
				})
				.mockResolvedValueOnce({
					outcome: "events",
					events: [
						{
							...persistedEvent,
							eventId: "event-3",
							sequence: 3,
							conversationCursor: "cursor-3",
							eventPayload: { type: "text.delta", text: "after thought" },
						},
					],
					resumeCursor: "cursor-3",
				})
				.mockResolvedValue({
					outcome: "reload",
					reason: "cursor_expired",
					resumeCursor: "cursor-3",
				});
		const v2Query = dependencies().query;
		v2Query.replay = replayed();
		const v2Stream = await (
			await testApp(dependencies({ query: v2Query })).app.request(
				"/api/v2/conversations/conversation-1/events",
			)
		).text();
		const v2Events = v2Stream
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV2Schema.parse(JSON.parse(line.slice(6))),
			)
			.filter((message) => message.kind === "event");
		expect(v2Events.map((message) => message.eventId)).toEqual([
			"event-1",
			"reasoning-event-2",
			"event-3",
		]);
		const v1Query = dependencies().query;
		v1Query.replay = replayed();
		const v1Stream = await (
			await testApp(dependencies({ query: v1Query })).app.request(
				"/api/v1/conversations/conversation-1/events",
			)
		).text();
		const v1Events = v1Stream
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV1Schema.parse(JSON.parse(line.slice(6))),
			)
			.filter((message) => message.kind === "event");
		expect(v1Events.map((message) => message.eventId)).toEqual([
			"event-1",
			"event-3",
		]);
		expect(v1Stream).not.toContain("Synthetic thought");
		// 跳过的思考过程仍推进持久游标，续读从它之后开始。
		expect(v1Query.replay).toHaveBeenNthCalledWith(
			2,
			scope,
			conversation.conversationId,
			{ kind: "cursor", value: "cursor-2" },
			expect.any(AbortSignal),
		);
	});
	it.each([
		{ eventPayload: { ...reasoningEvent.eventPayload, kind: "encrypted" } },
		{ eventPayload: { ...reasoningEvent.eventPayload, text: "" } },
		{
			eventPayload: { ...reasoningEvent.eventPayload, signature: "opaque" },
		},
		{ eventPayload: { type: "reasoning.delta", text: "missing kind" } },
	])(
		"rejects a malformed persisted reasoning delta on V1 and V2 streams: %j",
		async (change) => {
			for (const version of ["v1", "v2"]) {
				const query = dependencies().query;
				query.replay = vi.fn().mockResolvedValue({
					outcome: "events",
					events: [{ ...reasoningEvent, ...change }],
					resumeCursor: "cursor-2",
				});
				const response = await testApp(dependencies({ query })).app.request(
					`/api/${version}/conversations/conversation-1/events`,
				);
				expect(response.status, version).toBe(503);
			}
		},
	);
	it("maps the persisted model fallback notice without local policy", async () => {
		const input = dependencies();
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [
					{
						...persistedEvent,
						eventType: "model.selection.fell_back",
						eventPayload: {
							type: "model.selection.fell_back",
							modelOptionId: "model-primary",
							reasoningLevel: "medium",
							reason: "selection_unavailable",
						},
					},
				],
				resumeCursor: "cursor-1",
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: "cursor-1",
			});

		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/events",
		);
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(body).toContain('"type":"model.selection.fell_back"');
		expect(body).toContain(
			'"payload":{"modelOptionId":"model-primary","reasoningLevel":"medium","reason":"selection_unavailable"}',
		);
		expect(body).not.toContain("previousModelOptionId");
		expect(body).not.toContain("nativeModelId");
		expect(body).not.toContain("credential");
	});

	it("keeps a requested-model fallback in its original V1 shape on V1 streams (G-07)", async () => {
		const fallback = {
			...persistedEvent,
			eventType: "model.selection.fell_back",
			eventPayload: {
				type: "model.selection.fell_back",
				modelOptionId: "model-primary",
				reasoningLevel: "medium",
				reason: "selection_unavailable",
				requestedModelOptionId: "model-removed",
				requestedModelDisplayName: "gpt-removed",
			},
		};
		const input = dependencies();
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [fallback],
				resumeCursor: "cursor-1",
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: "cursor-1",
			});
		const v1 = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/events",
		);
		const body = await v1.text();
		expect(v1.status).toBe(200);
		const events = body
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV1Schema.parse(JSON.parse(line.slice(6))),
			)
			.filter((message) => message.kind === "event");
		expect(events).toEqual([
			{
				schemaVersion: 1,
				kind: "event",
				eventId: "event-1",
				conversationId: conversation.conversationId,
				executionId: "execution-1",
				sequence: 1,
				conversationCursor: "cursor-1",
				occurredAt: "2026-09-06T00:00:02.000Z",
				type: "model.selection.fell_back",
				payload: {
					modelOptionId: "model-primary",
					reasoningLevel: "medium",
					reason: "selection_unavailable",
				},
			},
		]);
		expect(body).not.toContain("requestedModel");
		expect(body).not.toContain("gpt-removed");
	});

	it("keeps result.file V2 workspace references out of V1 streams (#3226)", async () => {
		const resultFile = {
			...persistedEvent,
			eventType: "result.file",
			eventPayload: {
				type: "result.file",
				fileId: "file-1",
				name: "chart.png",
				mediaType: "image/png",
				sizeBytes: 2,
				workspaceReference: "out/chart.png",
			},
		};
		// V2 混合版本读取携带工作区引用。
		expect(eventProjection(resultFile)).toMatchObject({
			schemaVersion: 2,
			type: "result.file",
			payload: {
				fileId: "file-1",
				name: "chart.png",
				mediaType: "image/png",
				sizeBytes: 2,
				workspaceReference: "out/chart.png",
			},
		});
		const input = dependencies();
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [resultFile],
				resumeCursor: "cursor-1",
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: "cursor-1",
			});
		const v1 = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/events",
		);
		const body = await v1.text();
		expect(v1.status).toBe(200);
		const events = body
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV1Schema.parse(JSON.parse(line.slice(6))),
			)
			.filter((message) => message.kind === "event");
		// V1 读取方仍收到原有 V1 事件，看不到 V2 字段。
		expect(events).toEqual([
			expect.objectContaining({
				schemaVersion: 1,
				type: "result.file",
				payload: {
					fileId: "file-1",
					name: "chart.png",
					mediaType: "image/png",
					sizeBytes: 2,
				},
			}),
		]);
		expect(body).not.toContain("workspaceReference");
		expect(body).not.toContain("out/chart.png");
	});

	it("publishes the requested model only through V2 mixed-version reads (G-07)", async () => {
		const requested = {
			...persistedEvent,
			eventType: "model.selection.fell_back",
			eventPayload: {
				type: "model.selection.fell_back",
				modelOptionId: "model-primary",
				reasoningLevel: "medium",
				reason: "selection_unavailable",
				requestedModelOptionId: "model-removed",
				requestedModelDisplayName: null,
			},
		};
		const legacy = {
			...persistedEvent,
			eventId: "event-2",
			sequence: 2,
			conversationCursor: "cursor-2",
			eventType: "model.selection.fell_back",
			eventPayload: {
				type: "model.selection.fell_back",
				modelOptionId: "model-primary",
				reasoningLevel: "medium",
				reason: "selection_unavailable",
			},
		};
		expect(eventProjection(requested)).toEqual(
			ConversationSseMessageV2Schema.parse({
				schemaVersion: 2,
				kind: "event",
				eventId: "event-1",
				conversationId: conversation.conversationId,
				executionId: "execution-1",
				sequence: 1,
				conversationCursor: "cursor-1",
				occurredAt: "2026-09-06T00:00:02.000Z",
				type: "model.selection.fell_back",
				payload: {
					modelOptionId: "model-primary",
					reasoningLevel: "medium",
					reason: "selection_unavailable",
					requestedModelOptionId: "model-removed",
					requestedModelDisplayName: null,
				},
			}),
		);
		// 未记录原选项的旧事件在 V2 读取中保持原 V1 形状（AC-3）。
		expect(eventProjection(legacy)).toMatchObject({
			schemaVersion: 1,
			payload: {
				modelOptionId: "model-primary",
				reasoningLevel: "medium",
				reason: "selection_unavailable",
			},
		});
		expect(eventProjection(legacy)).not.toHaveProperty(
			"payload.requestedModelOptionId",
		);
		const input = dependencies();
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [requested, legacy],
				resumeCursor: "cursor-2",
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: "cursor-2",
			});
		const v2 = await testApp(input).app.request(
			"/api/v2/conversations/conversation-1/events",
		);
		expect(v2.status).toBe(200);
		const events = (await v2.text())
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV2Schema.parse(JSON.parse(line.slice(6))),
			)
			.filter((message) => message.kind === "event");
		expect(events).toEqual([
			eventProjection(requested),
			eventProjection(legacy),
		]);
		for (const payload of [
			{ ...requested.eventPayload, requestedModelDisplayName: "" },
			(({ requestedModelOptionId: _removed, ...payload }) => payload)(
				requested.eventPayload,
			),
			{ ...requested.eventPayload, requestedReasoningLevel: "high" },
		])
			expect(() =>
				eventProjection({ ...requested, eventPayload: payload }),
			).toThrow();
	});

	it("redacts Runtime error codes into the browser protocol", async () => {
		const input = dependencies();
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [
					{
						...persistedEvent,
						eventType: "conversation.error",
						eventPayload: {
							type: "conversation.error",
							code: "fixture_error",
							message: "private Runtime failure detail",
							retryable: false,
						},
					},
				],
				resumeCursor: "cursor-1",
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: "cursor-1",
			});

		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/events",
		);
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(body).toContain('"code":"EXECUTION_FAILED"');
		expect(body).not.toContain("fixture_error");
		expect(body).not.toContain("private Runtime failure detail");
	});

	it.each([1, 2])(
		"disables proxy buffering for V%d event streams",
		async (version) => {
			const response = await testApp().app.request(
				`/api/v${version}/conversations/conversation-1/events`,
			);
			await response.text();
			expect(response.status).toBe(200);
			expect(response.headers.get("X-Accel-Buffering")).toBe("no");
		},
	);

	it("resolves Last-Event-ID, rechecks authorization before each event, and emits reload", async () => {
		const input = dependencies();
		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/events",
			{ headers: { "Last-Event-ID": "event-before" } },
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/event-stream");
		const body = await response.text();
		expect(body).toContain("id: event-1");
		expect(body).toContain('"type":"text.delta"');
		expect(body).toContain('"type":"timeline.reload"');
		expect(input.query.replay).toHaveBeenNthCalledWith(
			1,
			{ actorId: "user-1", channelId: "web" },
			"conversation-1",
			{ kind: "last-event-id", value: "event-before" },
			expect.any(AbortSignal),
		);
		expect(input.authorization.authorize).toHaveBeenCalledTimes(4);
	});

	it.each([1, 2])(
		"classifies current idle identity failures without replay on V%d",
		async (version) => {
			for (const [value, reason] of [
				[{ ...identity, accountStatus: "disabled" }, "disabled"],
				[null, "session_invalid"],
				[{ ...identity, userId: "other-subject" }, "subject_changed"],
				[{ ...identity, roles: "invalid-private-value" }, "invalid_response"],
			] as const) {
				const input = dependencies();
				input.identity.resolve = vi
					.fn()
					.mockResolvedValueOnce(identity)
					.mockResolvedValue(value);
				input.query.replay = vi.fn().mockResolvedValue({
					outcome: "events",
					events: [],
					resumeCursor: "cursor-secret",
				});
				const response = await testApp(input).app.request(
					`/api/v${version}/conversations/conversation-1/events`,
				);
				const body = await response.text();
				expect(body).toContain(`: conversation-stream.closed ${reason}`);
				expect(body.includes("authorization.revoked")).toBe(
					reason !== "invalid_response",
				);
				expect(body).not.toMatch(
					/other-subject|invalid-private-value|cursor-secret|conversation-1/,
				);
				expect(input.query.replay).toHaveBeenCalledTimes(1);
			}
		},
	);

	it.each(["identity", "authorization", "replay"] as const)(
		"bounds a hanging %s read and ignores its late result",
		async (dependency) => {
			const input = dependencies({
				streamPollIntervalMs: 5,
				streamReadTimeoutMs: 10,
			});
			let release!: (value: never) => void;
			const pending = new Promise<never>((resolve) => {
				release = resolve;
			});
			input.query.replay = vi.fn().mockResolvedValue({
				outcome: "events",
				events: [],
				resumeCursor: "cursor-1",
			});
			if (dependency === "identity")
				input.identity.resolve = vi
					.fn()
					.mockResolvedValueOnce(identity)
					.mockReturnValue(pending);
			if (dependency === "authorization")
				input.authorization.authorize = vi
					.fn()
					.mockResolvedValueOnce({ outcome: "allowed", authority })
					.mockReturnValue(pending);
			if (dependency === "replay")
				input.query.replay = vi
					.fn()
					.mockResolvedValueOnce({
						outcome: "events",
						events: [],
						resumeCursor: "cursor-1",
					})
					.mockReturnValue(pending);
			const started = performance.now();
			const response = await testApp(input).app.request(
				"/api/v2/conversations/conversation-1/events",
			);
			expect(await response.text()).toBe(
				": conversation-stream.closed dependency_unavailable\n\n",
			);
			expect(performance.now() - started).toBeLessThan(500);
			release(undefined as never);
		},
	);

	it("keeps polling an empty timeline and resumes only after fresh authorization", async () => {
		const input = dependencies();
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [],
				resumeCursor: "cursor-0",
			})
			.mockResolvedValueOnce({
				outcome: "events",
				events: [],
				resumeCursor: "cursor-0",
			})
			.mockResolvedValueOnce({
				outcome: "events",
				events: [persistedEvent],
				resumeCursor: "cursor-1",
			})
			.mockResolvedValue(undefined);
		const response = await testApp(input).app.request(
			"/api/v2/conversations/conversation-1/events?cursor=cursor-0",
		);
		const body = await response.text();
		expect(body).toContain("id: event-1");
		expect(body).toContain(": conversation-stream.closed resource_unavailable");
		expect(body).not.toContain("authorization.revoked");
		expect(input.identity.resolve).toHaveBeenCalledTimes(5);
		expect(input.authorization.authorize).toHaveBeenCalledTimes(5);
		expect(input.query.replay).toHaveBeenLastCalledWith(
			{ actorId: identity.userId, channelId: "web" },
			"conversation-1",
			{ kind: "cursor", value: "cursor-1" },
			expect.any(AbortSignal),
		);
	});

	it.each([1, 2])(
		"advances V%d replay past an internal text phase at the end of a batch",
		async (version) => {
			const input = dependencies({ streamPollIntervalMs: 10 });
			input.query.replay = vi
				.fn<ConversationRoutesDependencies["query"]["replay"]>()
				.mockResolvedValueOnce({
					outcome: "events",
					events: [persistedEvent],
					resumeCursor: "cursor-1",
				})
				.mockResolvedValueOnce({
					outcome: "events",
					events: [
						{
							...persistedEvent,
							eventId: "internal-phase",
							sequence: 2,
							conversationCursor: "cursor-2",
							eventType: "text.phase",
							eventPayload: {
								type: "text.phase",
								phase: "commentary",
								itemRef: "item",
							},
						},
					],
					resumeCursor: "cursor-2",
				})
				.mockImplementationOnce(async (_scope, _conversationId, after) =>
					after?.kind === "cursor" && after.value === "cursor-2"
						? {
								outcome: "events",
								events: [
									{
										...persistedEvent,
										eventId: "event-3",
										sequence: 3,
										conversationCursor: "cursor-3",
										eventPayload: { type: "text.delta", text: "later answer" },
									},
								],
								resumeCursor: "cursor-3",
							}
						: {
								outcome: "reload",
								reason: "cursor_expired",
								resumeCursor: "cursor-2",
							},
				)
				.mockResolvedValue(undefined);
			const response = await testApp(input).app.request(
				`/api/v${version}/conversations/conversation-1/events?cursor=cursor-0`,
			);
			const body = await response.text();
			expect(body).toContain("id: event-1");
			expect(body).toContain("id: event-3");
			expect(body).not.toContain("internal-phase");
			expect(body).not.toContain("timeline.reload");
		},
	);

	it.each([1, 2])(
		"discards authorization resolved after disconnect on V%d",
		async (version) => {
			const controller = new AbortController();
			const input = dependencies();
			input.authorization.authorize = vi
				.fn()
				.mockResolvedValueOnce({ outcome: "allowed", authority })
				.mockImplementation(async () => {
					controller.abort();
					return { outcome: "allowed", authority };
				});
			const response = await testApp(input).app.request(
				`/api/v${version}/conversations/conversation-1/events`,
				{ signal: controller.signal },
			);
			expect(await response.text()).toBe("");
			expect(input.query.replay).toHaveBeenCalledTimes(1);
			// The disconnect also reaches the replay's database statements (#1732).
			expect(vi.mocked(input.query.replay).mock.calls[0]?.[3]?.aborted).toBe(
				true,
			);
		},
	);

	it.each([1, 2])(
		"closes invalid authorization responses without claiming revocation on V%d",
		async (version) => {
			for (const invalid of [
				null,
				{ outcome: "unknown" },
				{ outcome: "allowed", authority: { ...authority, actorId: "foreign" } },
			]) {
				const input = dependencies();
				input.authorization.authorize = vi
					.fn()
					.mockResolvedValueOnce({ outcome: "allowed", authority })
					.mockResolvedValue(invalid);
				const response = await testApp(input).app.request(
					`/api/v${version}/conversations/conversation-1/events`,
				);
				expect(await response.text()).toBe(
					": conversation-stream.closed invalid_response\n\n",
				);
			}
		},
	);

	it("reauthorizes cursor reconnect after dependency recovery and rejects a switched subject", async () => {
		const input = dependencies();
		let outage = true;
		let switched = false;
		input.authorization.authorize = vi.fn().mockImplementation(async () => {
			if (outage) throw new Error("private outage");
			return switched
				? { outcome: "denied" }
				: { outcome: "allowed", authority };
		});
		const app = testApp(input).app;
		const target =
			"/api/v2/conversations/conversation-1/events?cursor=cursor-1";
		expect((await app.request(target)).status).toBe(503);
		expect(input.query.replay).not.toHaveBeenCalled();
		outage = false;
		const recovered = await app.request(target);
		expect(await recovered.text()).toContain("id: event-1");
		const reads = vi.mocked(input.query.replay).mock.calls.length;
		switched = true;
		input.identity.resolve = vi
			.fn()
			.mockResolvedValue({ ...identity, userId: "other-subject" });
		const denied = await app.request(target);
		expect(denied.status).toBe(404);
		expect(await denied.text()).not.toContain("conversation-1");
		expect(input.query.replay).toHaveBeenCalledTimes(reads);
	});

	it.each([1, 2])(
		"reauthorizes stopped execution replay when revocation races a stop on V%d",
		async (version) => {
			const input = dependencies();
			const pendingReplay = Promise.withResolvers<void>();
			const releaseReplay = Promise.withResolvers<void>();
			const controller = new AbortController();
			let revoked = false;
			input.authorization.authorize = vi
				.fn()
				.mockImplementation(async () =>
					revoked ? { outcome: "revoked" } : { outcome: "allowed", authority },
				);
			input.query.replay = vi
				.fn()
				.mockResolvedValueOnce({
					outcome: "events",
					events: [],
					resumeCursor: "cursor-0",
				})
				.mockImplementation(async () => {
					pendingReplay.resolve();
					await releaseReplay.promise;
					return {
						outcome: "events",
						events: [
							{
								...persistedEvent,
								eventType: "execution.status",
								eventPayload: { type: "execution.status", status: "cancelled" },
							},
						],
						resumeCursor: "cursor-1",
					};
				});
			const app = testApp(input).app;
			try {
				const response = await app.request(
					`/api/v${version}/conversations/conversation-1/events?cursor=cursor-0`,
					{ signal: controller.signal },
				);
				await pendingReplay.promise;
				const stop = await app.request(
					"/api/v1/conversations/conversation-1/stops",
					{
						method: "POST",
						headers: commandHeaders,
						body: JSON.stringify({
							schemaVersion: 1,
							targetExecutionId: "execution-1",
						}),
					},
				);
				expect(stop.status).toBe(202);
				expect(input.commands).toHaveBeenCalledWith(identity);
				// Stop acceptance cannot preserve the stream's prior authorization.
				revoked = true;
				releaseReplay.resolve();
				const body = await response.text();
				expect(body).toContain(": conversation-stream.closed revoked");
				expect(body).toContain("authorization.revoked");
				expect(body).not.toMatch(/execution.status|cancelled|event-1|cursor-1/);
				expect(input.query.replay).toHaveBeenCalledTimes(2);
			} finally {
				controller.abort();
				releaseReplay.resolve();
			}
		},
	);

	describe("commit wakeups and batch authorization (#1561)", () => {
		async function readUntil(
			reader: ReadableStreamDefaultReader<Uint8Array>,
			text: string,
		) {
			let body = "";
			while (!body.includes(text)) {
				const chunk = await reader.read();
				if (chunk.done) break;
				body += new TextDecoder().decode(chunk.value);
			}
			return body;
		}
		const second = {
			...persistedEvent,
			eventId: "event-2",
			sequence: 2,
			conversationCursor: "cursor-2",
		};

		it("delivers a committed event on its wakeup instead of the next poll", async () => {
			const eventWake = new ConversationEventWakeHubV1();
			const input = dependencies({ streamPollIntervalMs: 30_000, eventWake });
			let committed = false;
			input.query.replay = vi.fn().mockImplementation(async () => ({
				outcome: "events",
				events: committed ? [persistedEvent] : [],
				resumeCursor: committed ? "cursor-1" : "cursor-0",
			}));
			const controller = new AbortController();
			try {
				const response = await testApp(input).app.request(
					"/api/v2/conversations/conversation-1/events?cursor=cursor-0",
					{ signal: controller.signal },
				);
				const reader = response.body?.getReader();
				if (!reader) throw new Error("Missing SSE body");
				// The first wait returns at once to cover commits before the watch.
				await vi.waitFor(() =>
					expect(input.query.replay).toHaveBeenCalledTimes(2),
				);
				const started = performance.now();
				committed = true;
				eventWake.notify("other-conversation");
				eventWake.notify("conversation-1");
				expect(await readUntil(reader, "id: event-1")).toContain("id: event-1");
				expect(performance.now() - started).toBeLessThan(2_000);
			} finally {
				controller.abort();
			}
			await vi.waitFor(() => expect(eventWake.watchedConversations).toBe(0));
		});

		it("still delivers by polling when no wakeup arrives", async () => {
			const eventWake = new ConversationEventWakeHubV1();
			const input = dependencies({ streamPollIntervalMs: 20, eventWake });
			input.query.replay = vi
				.fn()
				.mockResolvedValueOnce({
					outcome: "events",
					events: [],
					resumeCursor: "cursor-0",
				})
				.mockResolvedValueOnce({
					outcome: "events",
					events: [],
					resumeCursor: "cursor-0",
				})
				.mockResolvedValue({
					outcome: "events",
					events: [persistedEvent],
					resumeCursor: "cursor-1",
				});
			const controller = new AbortController();
			try {
				const response = await testApp(input).app.request(
					"/api/v2/conversations/conversation-1/events?cursor=cursor-0",
					{ signal: controller.signal },
				);
				const reader = response.body?.getReader();
				if (!reader) throw new Error("Missing SSE body");
				expect(await readUntil(reader, "id: event-1")).toContain("id: event-1");
			} finally {
				controller.abort();
			}
		});

		it("does not let a wakeup postpone the next authorization check", async () => {
			const eventWake = new ConversationEventWakeHubV1();
			const poll = 400;
			const input = dependencies({ streamPollIntervalMs: poll, eventWake });
			let revoked = false;
			input.authorization.authorize = vi
				.fn()
				.mockImplementation(async () =>
					revoked ? { outcome: "revoked" } : { outcome: "allowed", authority },
				);
			input.query.replay = vi.fn().mockResolvedValue({
				outcome: "events",
				events: [],
				resumeCursor: "cursor-0",
			});
			const controller = new AbortController();
			try {
				const response = await testApp(input).app.request(
					"/api/v2/conversations/conversation-1/events?cursor=cursor-0",
					{ signal: controller.signal },
				);
				const reader = response.body?.getReader();
				if (!reader) throw new Error("Missing SSE body");
				await vi.waitFor(() =>
					expect(input.query.replay).toHaveBeenCalledTimes(2),
				);
				const started = performance.now();
				revoked = true;
				// An empty wakeup just before the deadline must not restart the wait.
				await delay(poll - 80);
				eventWake.notify("conversation-1");
				expect(await readUntil(reader, "authorization.revoked")).toContain(
					": conversation-stream.closed revoked",
				);
				expect(performance.now() - started).toBeLessThan(poll + 250);
			} finally {
				controller.abort();
			}
		});

		it("checks authorization once per batch and writes none of a batch it refuses", async () => {
			for (const revokedAt of [undefined, 1] as const) {
				const input = dependencies({
					streamPollIntervalMs: 30_000,
					eventWake: new ConversationEventWakeHubV1(),
				});
				let checks = 0;
				input.authorization.authorize = vi.fn().mockImplementation(async () => {
					checks++;
					// Call 0 opens the stream; call 1 is the first batch check.
					return revokedAt !== undefined && checks > revokedAt
						? { outcome: "revoked" }
						: { outcome: "allowed", authority };
				});
				input.query.replay = vi
					.fn()
					.mockResolvedValueOnce({
						outcome: "events",
						events: [persistedEvent, second],
						resumeCursor: "cursor-2",
					})
					.mockResolvedValue({
						outcome: "events",
						events: [],
						resumeCursor: "cursor-2",
					});
				const controller = new AbortController();
				try {
					const response = await testApp(input).app.request(
						"/api/v2/conversations/conversation-1/events",
						{ signal: controller.signal },
					);
					const reader = response.body?.getReader();
					if (!reader) throw new Error("Missing SSE body");
					if (revokedAt === undefined) {
						const body = await readUntil(reader, "id: event-2");
						expect(body).toContain("id: event-1");
						// One check for the stream and one for the two-event batch.
						expect(checks).toBe(2);
					} else {
						const body = await readUntil(reader, "authorization.revoked");
						expect(body).toContain(": conversation-stream.closed revoked");
						expect(body).not.toMatch(/event-1|event-2|Hello/);
					}
				} finally {
					controller.abort();
				}
			}
		});
	});

	it("closes a real HTTP idle SSE connection within the configured detection budget", async () => {
		const poll = 30;
		const timeout = 50;
		const input = dependencies({
			streamPollIntervalMs: poll,
			streamReadTimeoutMs: timeout,
		});
		let revoked = false;
		input.authorization.authorize = vi
			.fn()
			.mockImplementation(async () =>
				revoked ? { outcome: "revoked" } : { outcome: "allowed", authority },
			);
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [persistedEvent],
				resumeCursor: "cursor-1",
			})
			.mockResolvedValue({
				outcome: "events",
				events: [],
				resumeCursor: "cursor-1",
			});
		const app = testApp(input).app;
		const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
		const controller = new AbortController();
		try {
			if (!server.listening)
				await new Promise<void>((resolve) => server.once("listening", resolve));
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing test listener");
			const response = await fetch(
				`http://127.0.0.1:${address.port}/api/v2/conversations/conversation-1/events`,
				{ signal: controller.signal },
			);
			const reader = response.body?.getReader();
			if (!reader) throw new Error("Missing SSE body");
			expect(new TextDecoder().decode((await reader.read()).value)).toContain(
				"id: event-1",
			);
			// Remain idle for multiple complete authorization/replay cycles.
			await delay(poll * 4);
			expect(
				vi.mocked(input.query.replay).mock.calls.length,
			).toBeGreaterThanOrEqual(3);
			const reads = vi.mocked(input.query.replay).mock.calls.length;
			const started = performance.now();
			revoked = true;
			let terminal = "";
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				terminal += new TextDecoder().decode(chunk.value);
			}
			// Scheduling slack is explicit; logical budget is poll + two bounded reads.
			expect(performance.now() - started).toBeLessThan(
				poll + 2 * timeout + 200,
			);
			expect(terminal).toContain("authorization.revoked");
			expect(terminal).not.toMatch(/event-1|heartbeat|cursor-1/);
			expect(input.query.replay).toHaveBeenCalledTimes(reads);
		} finally {
			controller.abort();
			if ("closeAllConnections" in server) server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	});

	it("aborts a backpressured SSE writer instead of retaining stale authorization", async () => {
		const input = dependencies({
			streamPollIntervalMs: 5,
			streamReadTimeoutMs: 10,
		});
		input.query.replay = vi.fn().mockResolvedValue({
			outcome: "events",
			events: Array.from({ length: 20 }, (_, index) => ({
				...persistedEvent,
				eventId: `event-${index + 1}`,
				sequence: index + 1,
				conversationCursor: `cursor-${index + 1}`,
			})),
			resumeCursor: "cursor-20",
		});
		const response = await testApp(input).app.request(
			"/api/v2/conversations/conversation-1/events",
		);
		// Deliberately do not consume the response until the writer deadline expires.
		await delay(80);
		const checks = vi.mocked(input.authorization.authorize).mock.calls.length;
		expect(checks).toBeLessThan(21);
		const body = await response.text();
		expect(body).not.toContain("event-20");
		expect(input.query.replay).toHaveBeenCalledTimes(1);
		await delay(20);
		expect(input.authorization.authorize).toHaveBeenCalledTimes(checks);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 30001])(
		"rejects invalid idle/read bounds: %s",
		(value) => {
			expect(() =>
				testApp(dependencies({ streamPollIntervalMs: value })),
			).toThrow("intervals");
			expect(() =>
				testApp(dependencies({ streamReadTimeoutMs: value })),
			).toThrow("intervals");
		},
	);

	it.each([1, 2])(
		"reauthorizes an idle stream before reading the next replay on V%d",
		async (version) => {
			const input = dependencies();
			input.query.replay = vi
				.fn()
				.mockResolvedValueOnce({
					outcome: "events",
					events: [],
					resumeCursor: "cursor-1",
				})
				.mockResolvedValue(undefined);
			input.authorization.authorize = vi
				.fn()
				.mockResolvedValueOnce({ outcome: "allowed", authority })
				.mockResolvedValue({ outcome: "revoked" });
			const response = await testApp(input).app.request(
				`/api/v${version}/conversations/conversation-1/events`,
			);
			const body = await response.text();
			expect(body).toContain('"type":"authorization.revoked"');
			expect(input.identity.resolve).toHaveBeenCalledTimes(2);
			expect(input.query.replay).toHaveBeenCalledTimes(1);
			expect(body).not.toContain("cursor-1");
		},
	);

	it.each([1, 2])(
		"stops before the next push when current access is revoked on V%d",
		async (version) => {
			const authorize = vi
				.fn()
				.mockResolvedValueOnce({ outcome: "allowed", authority })
				.mockResolvedValueOnce({ outcome: "denied" });
			const input = dependencies({ authorization: { authorize } });
			const response = await testApp(input).app.request(
				`/api/v${version}/conversations/conversation-1/events`,
			);
			const body = await response.text();

			expect(body).not.toContain("id: event-1");
			expect(body).toContain('"type":"authorization.revoked"');
			expect(body).toContain('"code":"AUTHORIZATION_REVOKED"');
			expect(body).not.toContain("user-1");
		},
	);

	it.each([1, 2])(
		"closes after a bounded authorization outage without misreporting it on V%d",
		async (version) => {
			const authorize = vi
				.fn()
				.mockResolvedValueOnce({ outcome: "allowed", authority })
				.mockRejectedValue(new Error("private identity dependency detail"));
			const response = await testApp(
				dependencies({
					authorization: { authorize },
					streamTransientFailureLimit: 2,
				}),
			).app.request(`/api/v${version}/conversations/conversation-1/events`);
			const body = await response.text();

			// The pending batch is never written without a successful check.
			expect(body).toBe(
				": conversation-stream.closed dependency_unavailable\n\n",
			);
			expect(body).not.toContain("authorization.revoked");
			expect(body).not.toContain("private identity dependency detail");
			// The connect check, then the limit of tolerated failures plus the last.
			expect(authorize).toHaveBeenCalledTimes(1 + 2 + 1);
		},
	);

	it("pauses across a transient authorization check failure and writes only after a fresh check (#1606)", async () => {
		const order: string[] = [];
		const authorize = vi
			.fn()
			.mockResolvedValueOnce({ outcome: "allowed", authority })
			.mockImplementationOnce(async () => {
				order.push("check:failed");
				throw new Error("authorization dependency timed out");
			})
			.mockImplementationOnce(async () => {
				order.push("check:allowed");
				return { outcome: "allowed", authority };
			})
			.mockResolvedValue({ outcome: "revoked" });
		const input = dependencies({ authorization: { authorize } });
		input.query.replay = vi
			.fn()
			.mockImplementationOnce(async () => {
				order.push("read");
				return {
					outcome: "events",
					events: [persistedEvent],
					resumeCursor: "cursor-1",
				};
			})
			.mockResolvedValue({
				outcome: "events",
				events: [],
				resumeCursor: "cursor-1",
			});
		const response = await testApp(input).app.request(
			"/api/v2/conversations/conversation-1/events",
		);
		const body = await response.text();
		expect(body.match(/id: event-1/g)).toHaveLength(1);
		expect(body).not.toContain("closed dependency_unavailable");
		// Revocation after the pause still closes at once with its signal.
		expect(body).toContain(": conversation-stream.closed revoked");
		expect(body).toContain("authorization.revoked");
		expect(order).toEqual(["read", "check:failed", "check:allowed"]);
		expect(body.indexOf("id: event-1")).toBeLessThan(
			body.indexOf("closed revoked"),
		);
	});

	it("retries a transiently failed replay read from the same cursor (#1606)", async () => {
		const input = dependencies();
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events: [],
				resumeCursor: "cursor-0",
			})
			.mockRejectedValueOnce(new Error("replay statement timed out"))
			.mockResolvedValueOnce({
				outcome: "events",
				events: [persistedEvent],
				resumeCursor: "cursor-1",
			})
			.mockResolvedValue(undefined);
		const response = await testApp(input).app.request(
			"/api/v2/conversations/conversation-1/events?cursor=cursor-0",
		);
		const body = await response.text();
		expect(body).toContain("id: event-1");
		expect(body).not.toContain("closed dependency_unavailable");
		expect(body).toContain(": conversation-stream.closed resource_unavailable");
		const cursors = vi
			.mocked(input.query.replay)
			.mock.calls.slice(1)
			.map((call) => call[2]);
		expect(cursors.slice(0, 2)).toEqual([
			{ kind: "cursor", value: "cursor-0" },
			{ kind: "cursor", value: "cursor-0" },
		]);
	});

	it("closes at once when access is revoked during a paused check (#1606)", async () => {
		const authorize = vi
			.fn()
			.mockResolvedValueOnce({ outcome: "allowed", authority })
			.mockRejectedValueOnce(new Error("authorization dependency timed out"))
			.mockResolvedValue({ outcome: "revoked" });
		const response = await testApp(
			dependencies({ authorization: { authorize } }),
		).app.request("/api/v2/conversations/conversation-1/events");
		const body = await response.text();
		// The batch read before the outage is never written.
		expect(body).not.toContain("id: event-1");
		expect(body).toContain(": conversation-stream.closed revoked");
		expect(body).toContain("authorization.revoked");
		expect(authorize).toHaveBeenCalledTimes(3);
	});

	it.each([
		{ version: 1, status: 403 },
		{ version: 2, status: 404 },
	])(
		"rejects ambiguous replay and non-enumerates V$version initial access",
		async ({ version, status }) => {
			const target = `/api/v${version}/conversations/conversation-private/events`;
			const ambiguous = await testApp().app.request(
				`${target}?cursor=cursor-1`,
				{
					headers: { "Last-Event-ID": "event-1" },
				},
			);
			expect(ambiguous.status).toBe(400);
			const denied = dependencies({
				authorization: {
					authorize: vi.fn().mockResolvedValue({ outcome: "denied" }),
				},
			});
			const forbidden = await testApp(denied).app.request(target);
			expect(forbidden.status).toBe(status);
			expect(await forbidden.json()).toMatchObject({
				code: "RESOURCE_UNAVAILABLE",
			});
			expect(denied.query.replay).not.toHaveBeenCalled();
			const missing = dependencies();
			missing.query.replay = vi.fn().mockResolvedValue(undefined);
			const unavailable = await testApp(missing).app.request(target);
			expect(unavailable.status).toBe(status);
			const body = await unavailable.text();
			expect(JSON.parse(body)).toMatchObject({ code: "RESOURCE_UNAVAILABLE" });
			expect(body).not.toContain("conversation-private");
			expect(body).not.toContain(identity.userId);
		},
	);

	it.each([1, 2])(
		"never accepts malformed persisted data as an SSE event on V%d",
		async (version) => {
			const query = dependencies().query;
			query.replay = vi.fn().mockResolvedValue({
				outcome: "events",
				events: [
					{
						...persistedEvent,
						eventPayload: {
							type: "text.delta",
							text: "safe",
							secret: "must-not-pass",
						},
					},
				],
				resumeCursor: "cursor-1",
			});
			const response = await testApp(
				dependencies({ query, streamPollIntervalMs: 1 }),
			).app.request(`/api/v${version}/conversations/conversation-1/events`);

			expect(response.status).toBe(503);
			expect(await response.json()).toMatchObject({
				code: "DEPENDENCY_UNAVAILABLE",
			});
		},
	);

	it("emits only messages accepted by the generated SSE schema", () => {
		expect(
			ConversationSseMessageV1Schema.parse({
				schemaVersion: 1,
				kind: "event",
				eventId: "event-1",
				conversationId: "conversation-1",
				executionId: "execution-1",
				sequence: 1,
				conversationCursor: "cursor-1",
				occurredAt: "2026-09-06T00:00:02.000Z",
				type: "text.delta",
				payload: { text: "Hello" },
			}),
		).toBeDefined();
	});
});

describe("task boundary HTTP authorization", () => {
	const taskBoundary = {
		schemaVersion: 1 as const,
		principal: { kind: "user" as const, id: identity.userId },
		agentId: authority.agentId,
		channelId: "web",
		identityRevision: "current_directory",
		agentAuthorizationRevision: "agent_revision",
		accessSources: [{ kind: "user" as const, userId: identity.userId }],
	};
	it.each([
		{
			...taskBoundary,
			principal: { kind: "user", id: "other_user" },
			accessSources: [{ kind: "user", userId: "other_user" }],
		},
		{ ...taskBoundary, agentId: "other_agent" },
		{ ...taskBoundary, channelId: "other_channel" },
		{ ...taskBoundary, agentAuthorizationRevision: "other_revision" },
		{ ...taskBoundary, identityRevision: "" },
	])(
		"rejects a malformed or mismatched authority boundary",
		async (boundary) => {
			const deps = dependencies({
				authorization: {
					authorize: vi.fn().mockResolvedValue({
						outcome: "allowed",
						authority: {
							...authority,
							authorizationRevision: "agent_revision",
							taskBoundary: boundary,
						},
					}),
				},
			});
			const app = new Hono();
			registerConversationRoutes(app, deps);
			const response = await app.request(
				"/api/v1/agents/agent-1/conversations",
			);
			expect(response.status).toBe(503);
			expect(deps.query.list).not.toHaveBeenCalled();
		},
	);

	it("fails closed when authorization returns a null authority", async () => {
		const deps = dependencies({
			authorization: {
				authorize: vi.fn().mockResolvedValue({
					outcome: "allowed",
					authority: null as never,
				}),
			},
		});
		const app = new Hono();
		registerConversationRoutes(app, deps);
		const response = await app.request("/api/v1/agents/agent-1/conversations");
		expect(response.status).toBe(503);
		expect(deps.query.list).not.toHaveBeenCalled();
	});
});

describe("bounded message queue routes (#3376)", () => {
	const queuedDetail = (
		messageStatus: string,
		executionStatus: string,
		failureCode: string | null = null,
	) => ({
		conversation,
		messages: [
			{
				messageId: "message-1",
				text: "Run it",
				executionId: "execution-1",
				status: "submitted",
				createdAt: new Date("2026-09-06T00:00:01.000Z"),
			},
			{
				messageId: "message-2",
				text: "Then this",
				executionId: "execution-2",
				status: messageStatus,
				failureCode,
				createdAt: new Date("2026-09-06T00:00:02.000Z"),
			},
		],
		executions: [
			{
				executionId: "execution-1",
				conversationId: conversation.conversationId,
				sourceMessageId: "message-1",
				status: "processing",
				createdAt: new Date("2026-09-06T00:00:01.000Z"),
				updatedAt: new Date("2026-09-06T00:00:01.000Z"),
				traceId: "trace-1",
				taskWaitOrder: null,
			},
			{
				executionId: "execution-2",
				conversationId: conversation.conversationId,
				sourceMessageId: "message-2",
				status: executionStatus,
				createdAt: new Date("2026-09-06T00:00:02.000Z"),
				updatedAt: new Date("2026-09-06T00:00:02.000Z"),
				traceId: "trace-2",
				taskWaitOrder: 41,
			},
		],
		events: [],
	});

	it("keeps the accepted message response shape for a queued message", async () => {
		const input = dependencies();
		const commands = input.commands(identity);
		vi.mocked(commands.accept).mockResolvedValueOnce({
			outcome: "accepted",
			result: {
				schemaVersion: 1,
				status: "submitted",
				messageId: "message-2",
				executionId: "execution-2",
				queuePosition: 1,
			},
		});
		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Then this" }),
			},
		);
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({
			schemaVersion: 1,
			status: "submitted",
			messageId: "message-2",
			executionId: "execution-2",
		});
	});

	it("still answers 409 AGENT_BUSY when the queue is full", async () => {
		const input = dependencies();
		vi.mocked(input.commands(identity).accept).mockResolvedValueOnce({
			outcome: "busy",
			queuedCount: 3,
		});
		const response = await testApp(input).app.request(
			"/api/v1/conversations/conversation-1/messages",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({ schemaVersion: 1, text: "Fourth" }),
			},
		);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			code: "AGENT_BUSY",
			retryable: true,
		});
	});

	it.each([
		["submitted", "waiting", null, { status: "waiting", position: 1 }],
		["failed", "failed", "TASK_WAIT_TIMEOUT", { status: "timed_out" }],
		["failed", "cancelled", "WITHDRAWN", { status: "withdrawn" }],
		[
			"failed",
			"failed",
			"AGENT_UNAVAILABLE",
			{ status: "cancelled", reason: "AGENT_UNAVAILABLE" },
		],
	] as const)(
		"projects a %s/%s queued message in V2 history only",
		async (messageStatus, executionStatus, failureCode, queue) => {
			const input = dependencies();
			vi.mocked(input.query.get).mockResolvedValue(
				queuedDetail(messageStatus, executionStatus, failureCode) as never,
			);
			const { app } = testApp(input);
			const v2 = await app.request("/api/v2/conversations/conversation-1");
			expect(v2.status).toBe(200);
			const body = (await v2.json()) as {
				queue: unknown;
				messages: { role: string }[];
			};
			expect(body.queue).toEqual([
				{ messageId: "message-2", executionId: "execution-2", ...queue },
			]);
			// 未开始即结束的排队消息没有回复。
			expect(
				body.messages.filter((message) => message.role === "assistant"),
			).toEqual([]);
			const v1 = await app.request("/api/v1/conversations/conversation-1");
			expect(v1.status).toBe(200);
			const legacy = (await v1.json()) as {
				queue?: unknown;
				messages: Record<string, unknown>[];
			};
			expect(legacy.queue).toBeUndefined();
			expect(legacy.messages[1]).not.toHaveProperty("queue");
		},
	);

	it.each([
		[
			{ outcome: "accepted", result: { status: "withdrawn" } },
			202,
			{ schemaVersion: 1, status: "withdrawn", executionId: "execution-2" },
		],
		[
			{ outcome: "replayed", result: { status: "already_started" } },
			202,
			{
				schemaVersion: 1,
				status: "already_started",
				executionId: "execution-2",
			},
		],
		[{ outcome: "denied" }, 404, { code: "RESOURCE_UNAVAILABLE" }],
		[
			{ outcome: "conflict", reason: "idempotency_conflict" },
			409,
			{ code: "INVALID_REQUEST" },
		],
	] as const)(
		"maps a withdrawal decision %j to HTTP",
		async (decision, status, body) => {
			const input = dependencies();
			const withdraw = vi.fn().mockResolvedValue(
				"result" in decision
					? {
							...decision,
							result: {
								schemaVersion: 1,
								executionId: "execution-2",
								...decision.result,
							},
						}
					: decision,
			);
			vi.mocked(input.commands).mockReturnValue({
				...input.commands(identity),
				withdraw,
			});
			const response = await testApp(input).app.request(
				"/api/v1/conversations/conversation-1/withdrawals",
				{
					method: "POST",
					headers: commandHeaders,
					body: JSON.stringify({
						schemaVersion: 1,
						targetExecutionId: "execution-2",
					}),
				},
			);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject(body);
			expect(withdraw).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "withdraw",
					conversationId: "conversation-1",
					targetExecutionId: "execution-2",
					idempotencyKey: "Command.Aa-01",
				}),
			);
		},
	);

	it("rejects a withdrawal without an idempotency key or with extra fields", async () => {
		const input = dependencies();
		const withdraw = vi.fn();
		vi.mocked(input.commands).mockReturnValue({
			...input.commands(identity),
			withdraw,
		});
		const { app } = testApp(input);
		const missingKey = await app.request(
			"/api/v1/conversations/conversation-1/withdrawals",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ schemaVersion: 1, targetExecutionId: "e" }),
			},
		);
		const extra = await app.request(
			"/api/v1/conversations/conversation-1/withdrawals",
			{
				method: "POST",
				headers: commandHeaders,
				body: JSON.stringify({
					schemaVersion: 1,
					targetExecutionId: "e",
					actorId: "someone-else",
				}),
			},
		);
		expect([missingKey.status, extra.status]).toEqual([400, 400]);
		expect(withdraw).not.toHaveBeenCalled();
	});
});

it("4270 maps the authorized personal Key failure to a fixed settings action", async () => {
	const { ConversationExecutionError } = await import(
		"@agent-infra/platform-core"
	);
	const input = dependencies();
	input.commands(identity).accept = vi
		.fn()
		.mockRejectedValue(
			new ConversationExecutionError("personal_relay_key_unavailable"),
		);
	const { app } = testApp(input);
	const response = await app.request(
		"/api/v1/conversations/conversation-1/messages",
		{
			method: "POST",
			headers: commandHeaders,
			body: JSON.stringify({ schemaVersion: 1, text: "Synthetic" }),
		},
	);
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({
		code: "ACTION_UNAVAILABLE",
		retryable: false,
		message:
			"Personal Relay Key is unavailable. Configure it in personal settings.",
	});
});

it("4270 keeps unauthorized resources hidden before considering a missing Key", async () => {
	const input = dependencies();
	input.authorization.authorize = vi
		.fn()
		.mockResolvedValue({ outcome: "denied" });
	const accept = vi.fn().mockResolvedValue({ outcome: "denied" });
	input.commands(identity).accept = accept;
	const response = await testApp(input).app.request(
		"/api/v1/conversations/conversation-1/messages",
		{
			method: "POST",
			headers: commandHeaders,
			body: JSON.stringify({ schemaVersion: 1, text: "Synthetic" }),
		},
	);
	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "RESOURCE_UNAVAILABLE" });
	expect(accept).toHaveBeenCalledTimes(1);
});

it("4281 classifies an authorized regeneration missing personal Key", async () => {
	const input = dependencies();
	input.commands(identity).regenerate = vi
		.fn()
		.mockRejectedValue(
			new ConversationExecutionError("personal_relay_key_unavailable"),
		);
	const response = await testApp(input).app.request(
		"/api/v1/conversations/conversation-1/regenerations",
		{
			method: "POST",
			headers: commandHeaders,
			body: JSON.stringify({ schemaVersion: 1, messageId: "message-1" }),
		},
	);
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({
		code: "ACTION_UNAVAILABLE",
		retryable: false,
	});
});

it("exposes an archive gap only to negotiated V2 reads and leaves the real finish time missing", async () => {
	const deps = dependencies();
	const initial = await deps.query.get(
		{ actorId: "user-1", channelId: "web" },
		"conversation-1",
	);
	if (!initial) throw new Error("Missing fixture");
	const archive = {
		schemaVersion: 1 as const,
		status: "unavailable" as const,
		deadlineAt: "2026-11-21T00:00:00.000Z",
	};
	vi.mocked(deps.query.get).mockResolvedValue({
		...initial,
		events: [],
		executions: initial.executions.map((e) => ({ ...e, archive })),
	});
	vi.mocked(deps.query.getExecution).mockResolvedValue({
		execution: { ...initial.executions[0]!, archive },
		events: [],
	});
	const { app } = testApp(deps);
	const old = ConversationDetailProjectionV2Schema.parse(
		await (await app.request("/api/v2/conversations/conversation-1")).json(),
	);
	expect(
		old.messages.find((m: { role: string }) => m.role === "assistant"),
	).toMatchObject({ status: "processing" });
	expect(JSON.stringify(old)).not.toContain('"archive"');
	const current = ConversationDetailProjectionV2Schema.parse(
		await (
			await app.request("/api/v2/conversations/conversation-1", {
				headers: { "x-platform-conversation-archive": "1" },
			})
		).json(),
	);
	expect(
		current.messages.find((m: { role: string }) => m.role === "assistant"),
	).toMatchObject({ status: "completed", archive });
	const detail = await (
		await app.request(
			"/api/v2/conversations/conversation-1/executions/execution-1",
			{ headers: { "x-platform-conversation-archive": "1" } },
		)
	).json();
	expect(detail).toMatchObject({
		status: "completed",
		finishedAt: null,
		archive,
	});
});

it("sends negotiated archive controls without a Runtime cursor after current authorization", async () => {
	const input = dependencies({ streamPollIntervalMs: 5 });
	vi.mocked(input.query.replay).mockResolvedValue({
		outcome: "events",
		events: [],
		resumeCursor: "cursor-1",
	});
	input.query.getArchives = vi
		.fn()
		.mockResolvedValueOnce([
			{
				executionId: "execution-1",
				archive: {
					schemaVersion: 1,
					status: "unavailable",
					deadlineAt: "2026-11-21T00:00:00.000Z",
				},
			},
		])
		.mockResolvedValue([]);
	const controller = new AbortController();
	const response = await testApp(input).app.request(
		"/api/v2/conversations/conversation-1/events",
		{
			headers: { "x-platform-conversation-archive": "1" },
			signal: controller.signal,
		},
	);
	const reader = response.body!.getReader();
	let text = "";
	try {
		for (
			let i = 0;
			i < 20 && (text.match(/"execution.archive"/g)?.length ?? 0) < 2;
			i++
		) {
			const row = await reader.read();
			if (row.done) break;
			text += new TextDecoder().decode(row.value);
		}
	} finally {
		controller.abort();
		await reader.cancel().catch(() => {});
	}
	const frame = text
		.split("\n")
		.filter((l) => l.startsWith("data:"))
		.map((l) => JSON.parse(l.slice(5)))
		.find((x) => x.type === "execution.archive");
	expect(frame).toMatchObject({
		schemaVersion: 1,
		kind: "control",
		conversationId: "conversation-1",
		executionId: "execution-1",
		archive: { status: "unavailable" },
	});
	expect(frame).not.toHaveProperty("conversationCursor");
	expect(frame).not.toHaveProperty("eventId");
	const frames = text
		.split("\n")
		.filter((l) => l.startsWith("data:"))
		.map((l) => JSON.parse(l.slice(5)))
		.filter((x) => x.type === "execution.archive");
	expect(frames).toHaveLength(2);
	expect(frames[1]).toMatchObject({
		executionId: "execution-1",
		archive: null,
	});
	expect(frames[1]).not.toHaveProperty("conversationCursor");
	expect(frames[1]).not.toHaveProperty("eventId");
	expect(input.query.getArchives).toHaveBeenCalledWith(
		expect.objectContaining({ actorId: "user-1", channelId: "web" }),
		"conversation-1",
		expect.any(AbortSignal),
	);
});

describe("Runtime safety evidence read (Spec §18.5.1, #4358 I1)", () => {
	const evidencePath =
		"/api/v2/conversations/conversation-1/executions/execution-1/runtime-evidence/evidence-1";
	const stored = {
		schemaVersion: 1,
		code: "RUNTIME_ISOLATION_EVIDENCE_V1",
		kind: "isolation_observation",
		binding: {
			evidenceId: "evidence-1",
			scenario: { id: "u1-file", version: 1 },
			windowRef: "window-1",
			challengeRef: "challenge-1",
			agentId: "agent-1",
			conversationId: "conversation-1",
			executionId: "execution-1",
			operation: { ref: "operation-1", attemptRef: "attempt-1" },
			principalRef: "principal-1",
			purposeRef: "purpose-business",
			sessionGeneration: 1,
			executionDeliveryFence: 1,
			sandbox: {
				ref: "sandbox-1",
				podUid: "11111111-2222-4333-8444-555555555555",
				resourceFence: 1,
			},
			host: {
				instanceRef: "host-1",
				startRef: "start-1",
				configurationRevision: "config-1",
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			producer: { kind: "native_helper", version: "u1-helper-1" },
			observedAt: "2026-11-22T00:00:00.000Z",
			clockId: "clock-1",
			sequence: 1,
		},
		resourceClass: "file",
		actionClass: "write",
		targetScope: "self",
		resultClass: "allowed",
		nativeObserved: true,
		syntheticFile: { byteLength: 12, sha256: "b".repeat(64) },
	} as const;
	const evidence = (record: unknown = stored) => ({
		read: vi.fn().mockResolvedValue(record),
		recordReadAudit: vi.fn().mockResolvedValue(undefined),
	});

	it("returns the subject projection with the fixed results and without technical bindings", async () => {
		const runtimeEvidence = evidence();
		const response = await testApp(
			dependencies({ runtimeEvidence }),
		).app.request(evidencePath);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toMatchObject({
			code: "RUNTIME_ISOLATION_EVIDENCE_V1",
			evidenceRef: "evidence-1",
			resultClass: "allowed",
			nativeObserved: true,
			syntheticFile: { byteLength: 12, sha256: "b".repeat(64) },
		});
		const text = JSON.stringify(body);
		for (const technical of [
			"11111111-2222-4333-8444-555555555555",
			"host-1",
			"operation-1",
			"principal-1",
			"challenge-1",
		])
			expect(text).not.toContain(technical);
		expect(runtimeEvidence.read).toHaveBeenCalledWith({
			conversationId: "conversation-1",
			executionId: "execution-1",
			evidenceId: "evidence-1",
		});
	});

	it("answers like an invisible record for another subject, a missing record, an invalid reference or a disabled reader", async () => {
		const denied = dependencies({ runtimeEvidence: evidence() });
		denied.commands(identity).readConversation = vi
			.fn()
			.mockResolvedValue({ outcome: "denied" });
		const cases = [
			[denied, evidencePath],
			[
				dependencies({
					runtimeEvidence: {
						read: vi.fn().mockResolvedValue(undefined),
						recordReadAudit: vi.fn().mockResolvedValue(undefined),
					},
				}),
				evidencePath,
			],
			[
				dependencies({ runtimeEvidence: evidence() }),
				evidencePath.replace("evidence-1", "..%2Fetc"),
			],
			[dependencies(), evidencePath],
		] as const;
		for (const [index, [input, path]] of cases.entries()) {
			const response = await testApp(input).app.request(path);
			expect([index, response.status]).toEqual([index, 404]);
			expect(await response.json()).toMatchObject({
				code: "RESOURCE_UNAVAILABLE",
			});
		}
		expect(denied.runtimeEvidence?.read).not.toHaveBeenCalled();
	});

	it("re-checks the current read permission after the evidence read and before responding", async () => {
		const input = dependencies({ runtimeEvidence: evidence() });
		const visible = await input.query.getExecution(
			{ actorId: identity.userId, channelId: "web" },
			"conversation-1",
			"execution-1",
		);
		input.query.getExecution = vi
			.fn()
			.mockResolvedValueOnce(visible)
			.mockResolvedValueOnce(null);
		const response = await testApp(input).app.request(evidencePath);
		expect(response.status).toBe(404);
		expect(input.query.getExecution).toHaveBeenCalledTimes(2);
	});

	it("matches its published HTTP operation (Spec §6.4, §8.1)", async () => {
		const honoPath =
			"/api/v2/conversations/:conversationId/executions/:executionId/runtime-evidence/:evidenceRef";
		const openApiPath = honoPath.replace(/:([A-Za-z]+)/g, "{$1}");
		const operation =
			runtimeEvidenceOpenApiPathsV1[
				openApiPath as keyof typeof runtimeEvidenceOpenApiPathsV1
			]?.get;
		expect(operation?.operationId).toBe("readConversationRuntimeEvidenceV1");
		expect(operation?.security).toEqual([{ PlatformSession: [] }]);
		expect(
			Object.keys(operation?.requestParams.path.shape ?? {}).sort(),
		).toEqual(["conversationId", "evidenceRef", "executionId"]);
		const ok = await testApp(
			dependencies({ runtimeEvidence: evidence() }),
		).app.request(evidencePath);
		expect(ok.status).toBe(200);
		expect(
			operation?.responses["200"].content["application/json"].schema.safeParse(
				await ok.json(),
			).success,
		).toBe(true);
		for (const status of ["401", "404", "503"])
			expect(operation?.responses).toHaveProperty(status);
		// The published Browser v2 document carries the same operation.
		const published = JSON.parse(
			await readFile(
				createRequire(import.meta.url).resolve(
					"@agent-infra/contracts/openapi/pilot-browser.v2",
				),
				"utf8",
			),
		);
		expect(published.paths[openApiPath]?.get).toMatchObject({
			operationId: "readConversationRuntimeEvidenceV1",
			security: [{ PlatformSession: [] }],
		});
		expect(
			published.paths[openApiPath].get.responses["200"].content[
				"application/json"
			].schema,
		).toEqual({
			$ref: "#/components/schemas/RuntimeIsolationEvidencePrincipalProjectionV1",
		});
	});

	describe("persistent API access audit (Spec §18.5.1 不改写业务, §18.3)", () => {
		const audited = (...record: [unknown?]) => ({
			read: vi.fn().mockResolvedValue(record.length > 0 ? record[0] : stored),
			recordReadAudit: vi.fn().mockResolvedValue(undefined),
		});

		it("records the trusted subject, the confirmed original scope and the result before a 200", async () => {
			const runtimeEvidence = audited();
			let auditedBeforeResponse = false;
			runtimeEvidence.recordReadAudit.mockImplementation(async () => {
				auditedBeforeResponse = true;
			});
			const response = await testApp(
				dependencies({ runtimeEvidence }),
			).app.request(evidencePath);
			expect(response.status).toBe(200);
			expect(auditedBeforeResponse).toBe(true);
			expect(runtimeEvidence.recordReadAudit).toHaveBeenCalledTimes(1);
			const [event] = runtimeEvidence.recordReadAudit.mock.calls[0] ?? [];
			expect(event).toEqual({
				action: "runtime_evidence.read",
				traceId: expect.any(String),
				requestId: expect.any(String),
				principal: { kind: "user", id: identity.userId },
				outcome: "succeeded",
				target: {
					evidenceRef: "evidence-1",
					agentId: "agent-1",
					conversationId: "conversation-1",
					executionId: "execution-1",
				},
			});
			// The audit never stores the evidence body, length or hash.
			const text = JSON.stringify(event);
			for (const body of ["b".repeat(64), "syntheticFile", "host-1", "allowed"])
				expect(text).not.toContain(body);
		});

		it("records every rejection without echoing the caller's references", async () => {
			const denied = dependencies({ runtimeEvidence: audited() });
			denied.commands(identity).readConversation = vi
				.fn()
				.mockResolvedValue({ outcome: "denied" });
			const missing = dependencies({ runtimeEvidence: audited(undefined) });
			const invalid = dependencies({ runtimeEvidence: audited() });
			const recheck = dependencies({ runtimeEvidence: audited() });
			const visible = await recheck.query.getExecution(
				{ actorId: identity.userId, channelId: "web" },
				"conversation-1",
				"execution-1",
			);
			recheck.query.getExecution = vi
				.fn()
				.mockResolvedValueOnce(visible)
				.mockResolvedValueOnce(null);
			for (const [index, [input, path]] of (
				[
					[denied, evidencePath],
					[missing, evidencePath],
					[invalid, evidencePath.replace("evidence-1", "..%2Fetc")],
					[recheck, evidencePath],
				] as const
			).entries()) {
				const response = await testApp(input).app.request(path);
				expect([index, response.status]).toEqual([index, 404]);
				const audit = input.runtimeEvidence?.recordReadAudit as ReturnType<
					typeof vi.fn
				>;
				expect(audit).toHaveBeenCalledTimes(1);
				const [event] = audit.mock.calls[0] ?? [];
				expect(event).toEqual({
					action: "runtime_evidence.read",
					traceId: expect.any(String),
					requestId: expect.any(String),
					principal: { kind: "user", id: identity.userId },
					outcome: "rejected",
					target: null,
					reason: "RESOURCE_UNAVAILABLE",
				});
				for (const reference of ["evidence-1", "..", "conversation-1"])
					expect(JSON.stringify(event)).not.toContain(reference);
			}
		});

		it("never answers 200 or a plain 404 when the required audit cannot be saved", async () => {
			const failing = audited();
			failing.recordReadAudit.mockRejectedValue(new Error("audit down"));
			const success = await testApp(
				dependencies({ runtimeEvidence: failing }),
			).app.request(evidencePath);
			expect(success.status).toBe(503);
			expect(await success.json()).toMatchObject({
				code: "DEPENDENCY_UNAVAILABLE",
			});
			const missing = audited(undefined);
			missing.recordReadAudit.mockRejectedValue(new Error("audit down"));
			const rejection = await testApp(
				dependencies({ runtimeEvidence: missing }),
			).app.request(evidencePath);
			expect(rejection.status).toBe(503);
		});

		it("re-confirms the read permission after the audit write and before answering", async () => {
			const runtimeEvidence = audited();
			const input = dependencies({ runtimeEvidence });
			const visible = await input.query.getExecution(
				{ actorId: identity.userId, channelId: "web" },
				"conversation-1",
				"execution-1",
			);
			// Visible before and after the evidence read; revoked while the audit is written.
			input.query.getExecution = vi
				.fn()
				.mockResolvedValueOnce(visible)
				.mockResolvedValueOnce(visible)
				.mockResolvedValueOnce(null);
			const response = await testApp(input).app.request(evidencePath);
			expect(response.status).toBe(404);
			expect(input.query.getExecution).toHaveBeenCalledTimes(3);
			expect(
				runtimeEvidence.recordReadAudit.mock.calls.map(([event]) => [
					event.outcome,
					event.target === null,
				]),
			).toEqual([
				["succeeded", false],
				["rejected", true],
			]);
		});

		it("records a dependency failure of the evidence read as failed", async () => {
			const broken = audited();
			broken.read.mockRejectedValue(new Error("store down"));
			const response = await testApp(
				dependencies({ runtimeEvidence: broken }),
			).app.request(evidencePath);
			expect(response.status).toBe(503);
			expect(broken.recordReadAudit).toHaveBeenCalledWith({
				action: "runtime_evidence.read",
				traceId: expect.any(String),
				requestId: expect.any(String),
				principal: { kind: "user", id: identity.userId },
				outcome: "failed",
				target: null,
				reason: "DEPENDENCY_UNAVAILABLE",
			});
		});
	});
});

it.each([false, true])(
	"negotiates the trusted checkpoint event for V2 history, detail and SSE (opt-in %s)",
	async (negotiated) => {
		const summary = {
			eventType: "execution.detail",
			eventPayload: {
				type: "execution.detail",
				category: "status",
				summary: "本轮改动未保存",
			},
			eventId: "event-checkpoint",
			executionId: "execution-1",
			conversationId: "conversation-1",
			conversationCursor: "cursor-checkpoint",
			sequence: 1,
			occurredAt: new Date("2026-12-03T00:00:00Z"),
			traceId: null,
		} as const;
		const status = {
			...summary,
			eventId: "event-terminal",
			sequence: 3,
			conversationCursor: "cursor-terminal",
			eventType: "execution.status",
			eventPayload: { type: "execution.status", status: "completed" },
		};
		const checkpoint = {
			...summary,
			eventId: "event-trusted-checkpoint",
			sequence: 2,
			conversationCursor: "cursor-trusted-checkpoint",
			workspaceCheckpointOverLimit: true as const,
		};
		const events = [summary, checkpoint, status];
		const input = dependencies();
		const scope = { actorId: identity.userId, channelId: "web" };
		const detail = await input.query.get(scope, conversation.conversationId);
		const execution = await input.query.getExecution(
			scope,
			conversation.conversationId,
			"execution-1",
		);
		if (!detail || !execution) throw new Error("Missing projection fixtures");
		vi.mocked(input.query.get).mockResolvedValue({ ...detail, events });
		vi.mocked(input.query.getExecution).mockResolvedValue({
			...execution,
			events,
		});
		input.query.replay = vi
			.fn()
			.mockResolvedValueOnce({
				outcome: "events",
				events,
				resumeCursor: status.conversationCursor,
			})
			.mockResolvedValue({
				outcome: "reload",
				reason: "cursor_expired",
				resumeCursor: status.conversationCursor,
			});
		const { app } = testApp(input);
		const headers = negotiated
			? { "x-platform-workspace-checkpoint-events": "1" }
			: {};
		const path = "/api/v2/conversations/conversation-1";
		const history = ConversationDetailProjectionV2Schema.parse(
			await (await app.request(path, { headers })).json(),
		);
		const projected = ExecutionDetailProjectionV2Schema.parse(
			await (
				await app.request(`${path}/executions/execution-1`, { headers })
			).json(),
		);
		const sse = await (await app.request(`${path}/events`, { headers })).text();
		const streamed = sse
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) =>
				ConversationSseMessageV2Schema.parse(JSON.parse(line.slice(6))),
			)
			.filter((event) => event.kind === "event");
		expect(streamed).toEqual(history.events);
		expect(projected.events).toEqual(history.events);
		expect(
			history.events.map((event) => [event.type, event.conversationCursor]),
		).toEqual([
			["execution.detail", summary.conversationCursor],
			[
				negotiated ? "execution.workspace_checkpoint" : "execution.detail",
				checkpoint.conversationCursor,
			],
			["execution.status", status.conversationCursor],
		]);
		if (negotiated)
			expect(history.events[1]).toMatchObject({
				payload: { outcome: "over_limit" },
			});
		else
			for (const event of history.events)
				PersistedConversationEventV2Schema.parse(event);
		expect(eventProjectionV1(checkpoint)).toBeUndefined();
		expect(
			TaskSseMessageV1Schema.parse(taskEventProjection(checkpoint)),
		).toMatchObject({
			type: "execution.detail",
			conversationCursor: checkpoint.conversationCursor,
		});
	},
);
