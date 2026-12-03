import { requireConversationOperationSuccessorV2 } from "@agent-infra/platform-core";
import { describe, expect, it, vi } from "vitest";
import { createWorkerRuntimeHostClientV3 } from "./runtime-host-client.js";

const base = {
	schemaVersion: 3 as const,
	requestId: "request",
	traceId: "trace",
	principal: { kind: "user" as const, id: "user" },
	channelId: "web",
	agentId: "agent",
	conversationId: "conversation",
	executionId: "execution",
	turnId: "turn",
	sessionGeneration: 1,
	hostSessionRef: "host",
	operation: {
		kind: "execution" as const,
		id: "execution",
		deliveryFence: 1,
		executionDeliveryFence: 1,
	},
	grant: {
		schemaVersion: 2 as const,
		format: "runtime-execution-jws" as const,
		token: "header.payload.signature",
	},
};
function client(fetcher: typeof fetch, sessionBrowserFacts?: true) {
	return createWorkerRuntimeHostClientV3({
		baseUrl: "http://runtime.local",
		serviceToken: "synthetic-service-proof",
		sessionBrowserFacts,
		fetch: fetcher,
	});
}

describe("Worker V3 Runtime Client", () => {
	it("reads only the original binding with the service identity and original status request", async () => {
		const response = {
			schemaVersion: 3,
			executionId: "execution",
			outcome: "binding_found",
			hostSessionRef: "durable-host",
		};
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify(response)));
		const signal = new AbortController().signal;
		const request = {
			...base,
			hostSessionRef: null,
			originalOperationDigest: "a".repeat(43),
		};
		await expect(
			client(fetcher).readOriginalBinding(request, signal),
		).resolves.toEqual(response);
		const [url, init] = fetcher.mock.calls[0] ?? [];
		expect(String(url)).toBe(
			"http://runtime.local/internal/runtime/v3/original-binding",
		);
		expect(init?.signal).toBe(signal);
		expect(init?.headers).toMatchObject({
			authorization: "Bearer synthetic-service-proof",
		});
		expect(JSON.parse(init?.body as string)).toEqual(request);
	});

	it.each([
		{ executionId: "other" },
		{ hostSessionRef: "" },
		{ hostSessionRef: null },
		{ schemaVersion: 2 },
		{ status: "running" },
		{ code: "RUNTIME_ACCEPTANCE_UNKNOWN" },
		{ outcome: "found" },
		{ outcome: "not_found" },
	])("rejects a conflicting or non-binding response %j", async (invalid) => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(
				JSON.stringify({
					schemaVersion: 3,
					executionId: "execution",
					hostSessionRef: "durable-host",
					outcome: "binding_found",
					...invalid,
				}),
			),
		);
		await expect(
			client(fetcher).readOriginalBinding({
				...base,
				hostSessionRef: null,
				originalOperationDigest: "a".repeat(43),
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_RESPONSE_INVALID",
			retryable: true,
		});
	});

	it("rejects a binding query with an existing ref before sending it", async () => {
		const fetcher = vi.fn<typeof fetch>();
		await expect(
			client(fetcher).readOriginalBinding({
				...base,
				originalOperationDigest: "a".repeat(43),
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_REQUEST_INVALID",
			retryable: false,
		});
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("projects unverified and verified evidence into the same terminal domain attempt", async () => {
		const fact = {
			kind: "tool",
			phase: "completed",
			operationRef: "operation-1",
			attemptRef: "attempt-1",
			toolId: "connection.github.create_pr",
			startedAt: "2026-09-14T12:00:00.000Z",
			finishedAt: "2026-09-14T12:00:01.000Z",
			durationMs: 1_000,
			resultRef: "result-1",
			connection: {
				serviceRef: "connection-primary",
				verification: "unverified",
				callRef: "call-1",
				reason: "record_unavailable",
			},
		};
		const facts = [
			fact,
			{
				...fact,
				connection: {
					serviceRef: "connection-primary",
					verification: "verified",
					callRef: "call-1",
				},
			},
		];
		const wireEvents = facts.map((payload, i) => ({
			schemaVersion: 2,
			type: "operation",
			adapterEventKey: `event-${i}`,
			executionId: "execution",
			cursor: `cursor-${i}`,
			occurredAt: "2026-09-14T12:00:02.000Z",
			payload,
		}));
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				new Response(
					wireEvents
						.map(
							(event) =>
								`id: ${event.cursor}\nevent: operation\ndata: ${JSON.stringify(event)}\n\n`,
						)
						.join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
			);
		const received = [];
		for await (const entry of client(fetcher).events({
			...base,
			consumer: "platform_worker_persistence",
			afterCursor: null,
		}))
			received.push(entry);
		expect(received).toEqual(wireEvents);
		const before = received[0];
		const after = received[1];
		if (before?.type !== "operation" || after?.type !== "operation")
			throw new Error("Expected domain operation facts");
		expect(() =>
			requireConversationOperationSuccessorV2([before.payload], after.payload),
		).not.toThrow();
	});

	it.each([true, undefined] as const)(
		"preserves original browser operation bindings across Worker upgrades (Pi candidate %s)",
		async (sessionBrowserFacts) => {
			const browser = {
				actionId: "click",
				capabilityVersion: 1,
				pageRevision: 2,
				sessionGeneration: 3,
				resourceFence: 4,
				workloadRevision: 5,
				imageDigest: "sha256:" + "a".repeat(64),
				sideEffect: false,
			};
			const wire = (["intent", "started", "completed"] as const).map(
				(phase, i) => ({
					schemaVersion: 2 as const,
					type: "operation" as const,
					adapterEventKey: "event-" + i,
					executionId: "execution",
					cursor: "cursor-" + i,
					occurredAt: "2026-09-14T12:00:02.000Z",
					payload: {
						kind: "tool" as const,
						phase,
						operationRef: "operation-1",
						attemptRef: "attempt-1",
						toolId: "browser:browser_interact",
						browser,
					},
				}),
			);
			const fetcher = vi
				.fn<typeof fetch>()
				.mockResolvedValue(
					new Response(
						wire
							.map(
								(event) =>
									"id: " +
									event.cursor +
									"\nevent: operation\ndata: " +
									JSON.stringify(event) +
									"\n\n",
							)
							.join(""),
						{ headers: { "content-type": "text/event-stream" } },
					),
				);
			const facts = [];
			for await (const event of client(fetcher, sessionBrowserFacts).events({
				...base,
				consumer: "platform_worker_persistence",
				afterCursor: null,
			})) {
				if (event.type !== "operation") throw new Error("expected operation");
				if (sessionBrowserFacts)
					expect(event.payload).toMatchObject({ browser });
				else expect(event.payload).not.toHaveProperty("browser");
				requireConversationOperationSuccessorV2(facts, event.payload);
				facts.push(event.payload);
			}
			expect(facts.map((fact) => fact.phase)).toEqual([
				"intent",
				"started",
				"completed",
			]);
		},
	);

	it("rejects private, arbitrary or cross-execution evidence before projecting a domain event", async () => {
		const connection = {
			serviceRef: "connection-primary",
			verification: "verified",
			callRef: "call-1",
		};
		const event = {
			schemaVersion: 2,
			adapterEventKey: "fact-1",
			executionId: "execution",
			cursor: "cursor-1",
			occurredAt: "2026-09-14T12:00:00Z",
			type: "operation",
			payload: {
				kind: "tool",
				phase: "completed",
				operationRef: "operation-1",
				attemptRef: "attempt-1",
				toolId: "connection.github.create_pr",
				connection,
			},
		};
		for (const invalid of [
			{ ...event, executionId: "other-execution" },
			...[
				{ ...connection, serviceRef: "https://arbitrary.test" },
				{ ...connection, callRef: "https://arbitrary.test/call" },
				{ ...connection, principal: { kind: "user", id: "other-user" } },
				{ ...connection, token: "synthetic-private-value" },
				{ ...connection, operationNonce: "private-nonce" },
				{
					...connection,
					verification: "unverified",
					reason: "unbounded response text",
				},
			].map((association) => ({
				...event,
				payload: { ...event.payload, connection: association },
			})),
			{
				...event,
				payload: {
					kind: "model",
					phase: "completed",
					operationRef: "operation-1",
					attemptRef: "attempt-1",
					model: {
						configVersion: "revision-1",
						modelOptionId: "model-1",
						modelId: "model-1",
					},
					connection,
				},
			},
		]) {
			const fetcher = vi
				.fn<typeof fetch>()
				.mockResolvedValue(
					new Response(
						`id: cursor-1\nevent: operation\ndata: ${JSON.stringify(invalid)}\n\n`,
						{ headers: { "content-type": "text/event-stream" } },
					),
				);
			const received: unknown[] = [];
			await expect(async () => {
				for await (const entry of client(fetcher).events({
					...base,
					consumer: "platform_worker_persistence",
					afterCursor: null,
				}))
					received.push(entry);
			}).rejects.toMatchObject({ code: "RUNTIME_EVENT_INVALID" });
			expect(received).toEqual([]);
		}
	});
	it("passes plain reasoning deltas through unchanged and rejects malformed ones (#2979)", async () => {
		const reasoning = (cursor: string, payload: Record<string, unknown>) => ({
			schemaVersion: 2,
			adapterEventKey: `reasoning-${cursor}`,
			executionId: "execution",
			cursor,
			occurredAt: "2026-09-14T12:00:00Z",
			type: "reasoning",
			payload,
		});
		const stream = (events: readonly { cursor: string; type: string }[]) =>
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(
					new Response(
						events
							.map(
								(event) =>
									`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
							)
							.join(""),
						{ headers: { "content-type": "text/event-stream" } },
					),
				);
		const wireEvents = [
			reasoning("cursor-1", { kind: "raw", delta: "synthetic thought" }),
			{
				schemaVersion: 1,
				adapterEventKey: "text-2",
				executionId: "execution",
				cursor: "cursor-2",
				occurredAt: "2026-09-14T12:00:01Z",
				type: "text",
				payload: { delta: "answer" },
			},
			reasoning("cursor-3", { kind: "summary", delta: "synthetic summary" }),
		];
		const received = [];
		for await (const entry of client(stream(wireEvents)).events({
			...base,
			consumer: "platform_worker_persistence",
			afterCursor: null,
		}))
			received.push(entry);
		expect(received).toEqual(wireEvents);
		for (const invalid of [
			reasoning("cursor-1", { kind: "encrypted", delta: "opaque" }),
			reasoning("cursor-1", { kind: "raw", delta: "" }),
			reasoning("cursor-1", {
				kind: "raw",
				delta: "synthetic thought",
				encrypted_content: "opaque",
			}),
			{
				...reasoning("cursor-1", { kind: "raw", delta: "synthetic thought" }),
				executionId: "other-execution",
			},
		]) {
			const rejected: unknown[] = [];
			await expect(async () => {
				for await (const entry of client(stream([invalid])).events({
					...base,
					consumer: "platform_worker_persistence",
					afterCursor: null,
				}))
					rejected.push(entry);
			}).rejects.toMatchObject({ code: "RUNTIME_EVENT_INVALID" });
			expect(rejected).toEqual([]);
		}
	});
	it("sends only the original digest for control recovery, including when Host ref is unknown", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(
				JSON.stringify({
					schemaVersion: 3,
					outcome: "not_found",
					hostSessionRef: "host",
					executionId: "execution",
				}),
				{ status: 200 },
			),
		);
		const result = await client(fetcher).recoverStatus({
			...base,
			hostSessionRef: null,
			originalOperationDigest: "a".repeat(43),
		});
		expect(result.outcome).toBe("not_found");
		const call = fetcher.mock.calls[0];
		if (!call) throw new Error("missing request");
		const [url, options] = call;
		expect(String(url)).toBe("http://runtime.local/internal/runtime/v3/status");
		const payload = JSON.parse(options?.body as string);
		expect(payload).not.toHaveProperty("input");
		expect(payload).not.toHaveProperty("recovery");
		expect(payload.hostSessionRef).toBeNull();
		expect(new Headers(options?.headers).get("x-runtime-capabilities")).toBe(
			"native-command-refusal-v1",
		);
	});
	it("never downgrades a rejected V3 request", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response("{}", { status: 403 }));
		await expect(
			client(fetcher).submitTurn({
				...base,
				input: { text: "synthetic input", attachments: [] },
			}),
		).rejects.toThrow();
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(String(fetcher.mock.calls[0]?.[0])).toContain("/v3/turns");
	});
	it("preserves versioned operation facts and rejects an event from another execution", async () => {
		const event = {
			schemaVersion: 2,
			adapterEventKey: "fact-1",
			executionId: "execution",
			cursor: "cursor-1",
			occurredAt: "2026-09-14T12:00:00Z",
			type: "operation",
			payload: {
				kind: "model",
				phase: "completed",
				operationRef: "operation-1",
				attemptRef: "attempt-1",
				model: {
					configVersion: "config-1",
					modelOptionId: "option",
					modelId: "model",
				},
			},
		};
		const response = (value: typeof event) =>
			new Response(
				`id: ${value.cursor}\nevent: operation\ndata: ${JSON.stringify(value)}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(response(event))
			.mockResolvedValueOnce(
				response({ ...event, executionId: "another-execution" }),
			);
		const request = {
			...base,
			consumer: "platform_worker_persistence" as const,
			afterCursor: null,
		};
		const received = [];
		for await (const entry of client(fetcher).events(request))
			received.push(entry);
		expect(received).toEqual([event]);
		await expect(async () => {
			for await (const _entry of client(fetcher).events(request)) {
				/* consume */
			}
		}).rejects.toThrow();
	});
});

it.each([
	["claude", "Bash", true],
	["codex", "shell", true],
	["claude", "shell", false],
	["codex", "Bash", false],
	["pi", "Bash", false],
	["opencode", "Bash", false],
	["opencode", "TodoWrite", true],
	["opencode", "Read", false],
	["opencode-paseo", "Read", true],
	["opencode-paseo", "Read", false, "started"],
	["opencode-paseo", "Read", false, "completed"],
	[
		"opencode-paseo",
		"Read",
		false,
		"failed",
		{ startedAt: "2026-09-14T12:00:01.000Z" },
	],
	["opencode-paseo", "Read", false, "failed", { durationMs: 1 }],
	["opencode-paseo", "TodoWrite", true, "completed"],
	["opencode-paseo", "TodoWrite", true, "failed"],
	["opencode-paseo", "TodoWrite", false, "started"],
	[
		"opencode-paseo",
		"TodoWrite",
		false,
		"completed",
		{ startedAt: "2026-09-14T12:00:01.000Z" },
	],
	["pi", "Grep", true],
	[undefined, "TodoWrite", false],
	["custom", "shell", false],
	[undefined, "Bash", false],
] as const)(
	"validates local observations against the trusted template before Core storage: %s",
	async (...[template, toolId, accepted, phaseOverride, timing]) => {
		const phases = phaseOverride
			? [phaseOverride]
			: toolId === "Read"
				? ["failed"]
				: ["started", "completed"];
		const facts = phases.map((phase) => ({
			kind: "tool",
			toolId,
			operationRef: "local",
			attemptRef: "local-attempt",
			phase,
			executionBoundary: "sandbox-local",
			...(phase === "failed" && { failureCode: "operation_failed" }),
			...timing,
		}));
		const wire = facts.map((payload, index) => ({
			schemaVersion: 2,
			type: "operation",
			adapterEventKey: `native-${index}`,
			executionId: "execution",
			cursor: `native-${index}`,
			occurredAt: "2026-09-14T12:00:02.000Z",
			payload,
		}));
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				new Response(
					wire
						.map(
							(event) =>
								`id: ${event.cursor}\nevent: operation\ndata: ${JSON.stringify(event)}\n\n`,
						)
						.join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
			);
		const runtime = createWorkerRuntimeHostClientV3({
			baseUrl: "http://runtime.local",
			serviceToken: "synthetic-service-proof",
			fetch: fetcher,
			...(template
				? {
						nativeToolTemplate: template as
							| "claude"
							| "codex"
							| "pi"
							| "opencode"
							| "opencode-paseo",
					}
				: {}),
		});
		const consume = async () => {
			const history = [];
			for await (const event of runtime.events({
				...base,
				consumer: "platform_worker_persistence",
				afterCursor: null,
			})) {
				if (event.type !== "operation") throw Error();
				requireConversationOperationSuccessorV2(history, event.payload);
				history.push(event.payload);
			}
			return history;
		};
		if (accepted) await expect(consume()).resolves.toEqual(facts);
		else await expect(consume()).rejects.toThrow();
	},
);
