import { describe, expect, it, vi } from "vitest";
import {
	type BrowserHandoffCommandInvocationV1,
	browserHandoffFromRuntimeSnapshotV1,
	createBrowserHandoffCommandExecutorV1,
} from "./browser-handoff-command.js";
import type { ConversationRuntimeBrowserHandoffRequestV1 } from "./conversation-runtime.js";

const request = {
	schemaVersion: 1,
	requestId: "request-1",
	traceId: "trace-1",
	actorId: "user-1",
	channelId: "web",
	agentId: "agent-1",
	conversationId: "conversation-1",
	executionId: "execution-1",
	turnId: "turn-1",
	sessionGeneration: 1,
	deliveryFence: 2,
	hostSessionRef: "host-1",
	runtimeGrant: {},
	handoff: {
		kind: "take-over",
		handoffId: "handoff-1",
		operatorId: "user-1",
		subjectId: "user-1",
		runtime: {
			browserAlive: true,
			authorized: true,
			subjectId: "user-1",
			agentId: "agent-1",
			conversationId: "conversation-1",
			executionId: "execution-1",
			sessionGeneration: 1,
			resourceFence: 11,
			workloadRevision: 3,
			imageDigest: `sha256:${"a".repeat(64)}`,
			capabilityVersion: 4,
			pageRevision: 5,
		},
	},
} satisfies ConversationRuntimeBrowserHandoffRequestV1;

const invocation: BrowserHandoffCommandInvocationV1 = {
	identity: { userId: "user-1" },
	conversationId: "conversation-1",
	command: { schemaVersion: 1, command: "take_over", handoffId: "handoff-1" },
	idempotencyKey: "command-1",
	requestId: "request-1",
	traceId: "trace-1",
	signal: new AbortController().signal,
};

describe("Browser handoff command executor", () => {
	it("passes the original handoff ID to Runtime and refuses a substituted revoke", async () => {
		const command = {
			schemaVersion: 1,
			command: "revoke",
			handoffId: "handoff-1",
		} as const;
		const runtime = request.handoff.runtime;
		expect(
			browserHandoffFromRuntimeSnapshotV1({
				command,
				operatorId: "user-1",
				snapshot: runtime,
			}),
		).toEqual({ kind: "revoke", handoffId: command.handoffId, runtime });
		const worker = { browserHandoff: vi.fn() };
		for (const handoffId of [undefined, "another-handoff"]) {
			const executor = createBrowserHandoffCommandExecutorV1({
				resolver: {
					resolve: vi.fn().mockResolvedValue({
						...request,
						handoff: { kind: "revoke", runtime, handoffId },
					}),
				},
				worker,
			});
			await expect(
				executor.invoke({ ...invocation, command }),
			).resolves.toMatchObject({ outcome: "unavailable" });
		}
		expect(worker.browserHandoff).not.toHaveBeenCalled();
	});

	it("projects a persisted runtime snapshot into the request-local V3 handoff", () => {
		expect(
			browserHandoffFromRuntimeSnapshotV1({
				command: {
					schemaVersion: 1,
					command: "take_over",
					handoffId: "handoff-1",
				},
				operatorId: "user-1",
				snapshot: request.handoff.runtime,
			}),
		).toMatchObject({
			kind: "take-over",
			handoffId: "handoff-1",
			subjectId: "user-1",
			runtime: request.handoff.runtime,
		});
		expect(
			browserHandoffFromRuntimeSnapshotV1({
				command: {
					schemaVersion: 1,
					command: "take_over",
					handoffId: "handoff-1",
				},
				operatorId: "user-1",
				snapshot: { ...request.handoff.runtime, resourceFence: 0 },
			}),
		).toBeNull();
		expect(
			browserHandoffFromRuntimeSnapshotV1({
				command: {
					schemaVersion: 1,
					command: "take_over",
					handoffId: "handoff-1",
				},
				operatorId: "user-1",
				snapshot: { ...request.handoff.runtime, authorized: false },
			}),
		).toBeNull();
	});

	it("resolves a current Runtime request and reuses the Worker event authority", async () => {
		const worker = {
			browserHandoff: vi
				.fn()
				.mockResolvedValue({ outcome: "accepted" as const }),
		};
		const resolve = vi.fn().mockResolvedValue(request);
		const executor = createBrowserHandoffCommandExecutorV1({
			resolver: { resolve },
			worker,
			now: () => "2026-10-15T00:00:00.000Z",
		});
		await expect(executor.invoke(invocation)).resolves.toMatchObject({
			outcome: "accepted",
			executionId: "execution-1",
			handoffId: "handoff-1",
		});
		expect(resolve).toHaveBeenCalledWith(invocation);
		expect(worker.browserHandoff).toHaveBeenCalledWith(
			expect.objectContaining({
				request,
				adapterEventKeyPrefix: "browser-command:command-1",
				runtimeCursorPrefix: "browser-command:command-1",
			}),
		);
	});

	it("fails closed before Runtime when the binding resolver has no current request", async () => {
		const worker = {
			browserHandoff: vi
				.fn()
				.mockResolvedValue({ outcome: "accepted" as const }),
		};
		const executor = createBrowserHandoffCommandExecutorV1({
			resolver: { resolve: vi.fn().mockResolvedValue(null) },
			worker,
		});
		await expect(executor.invoke(invocation)).resolves.toMatchObject({
			outcome: "unavailable",
		});
		expect(worker.browserHandoff).not.toHaveBeenCalled();
	});

	it("fails closed when the resolver returns another Conversation", async () => {
		const worker = {
			browserHandoff: vi
				.fn()
				.mockResolvedValue({ outcome: "accepted" as const }),
		};
		const foreign = { ...request, conversationId: "foreign-conversation" };
		const executor = createBrowserHandoffCommandExecutorV1({
			resolver: { resolve: vi.fn().mockResolvedValue(foreign) },
			worker,
		});
		await expect(executor.invoke(invocation)).resolves.toMatchObject({
			outcome: "unavailable",
		});
		expect(worker.browserHandoff).not.toHaveBeenCalled();
	});

	it("fails closed when the resolved Runtime binding drifts from the claim", async () => {
		const worker = {
			browserHandoff: vi
				.fn()
				.mockResolvedValue({ outcome: "accepted" as const }),
		};
		const executor = createBrowserHandoffCommandExecutorV1({
			resolver: {
				resolve: vi.fn().mockResolvedValue({
					...request,
					executionId: "foreign-execution",
				}),
			},
			worker,
		});
		await expect(
			executor.invoke({ ...invocation, executionId: "execution-1" }),
		).resolves.toMatchObject({ outcome: "unavailable" });
		expect(worker.browserHandoff).not.toHaveBeenCalled();
	});

	it("maps an uncertain Worker result without retrying Runtime locally", async () => {
		const worker = {
			browserHandoff: vi.fn().mockRejectedValue(new Error("lost response")),
		};
		const executor = createBrowserHandoffCommandExecutorV1({
			resolver: { resolve: vi.fn().mockResolvedValue(request) },
			worker,
		});
		await expect(executor.invoke(invocation)).resolves.toMatchObject({
			outcome: "unknown",
			executionId: "execution-1",
		});
		expect(worker.browserHandoff).toHaveBeenCalledOnce();
	});

	it("dispatches pause and rejects side-effect commands before their adapter exists", async () => {
		const resolve = vi.fn().mockResolvedValue({
			...request,
			handoff: {
				kind: "request" as const,
				reason: "human_judgment" as const,
				runtime: request.handoff.runtime,
			},
		});
		const worker = {
			browserHandoff: vi
				.fn()
				.mockResolvedValue({ outcome: "accepted" as const }),
		};
		const executor = createBrowserHandoffCommandExecutorV1({
			resolver: { resolve },
			worker,
		});
		await expect(
			executor.invoke({
				...invocation,
				command: { schemaVersion: 1, command: "pause", handoffId: "handoff-1" },
			}),
		).resolves.toMatchObject({ outcome: "accepted" });
		await expect(
			executor.invoke({
				...invocation,
				command: {
					schemaVersion: 1,
					command: "confirm_side_effect",
					confirmationId: "confirmation-1",
				},
			}),
		).resolves.toMatchObject({ outcome: "unavailable" });
		expect(resolve).toHaveBeenCalledOnce();
		expect(worker.browserHandoff).toHaveBeenCalledOnce();
	});
});
