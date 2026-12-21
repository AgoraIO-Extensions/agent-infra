import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
	acceptanceCancellation,
	releaseAcceptanceResources,
	withAcceptanceCredential,
} from "../deploy/ack/acceptance-lifecycle.ts";
import {
	createAcceptanceSessionFlow,
	pickAcceptanceCandidate,
	stopAcceptanceRunAgents,
	type TemplateAcceptanceReceipt,
} from "../deploy/ack/acceptance-session.ts";

const owner = { userId: "fixture-owner" };

function readyAgent(agentId: string, templateId: string) {
	return {
		schemaVersion: 2,
		agentId,
		name: "fixture-agent",
		managementStatus: "available",
		serviceAvailability: "ready",
		source: { kind: "standard", templateId },
		configuration: { owners: [owner], availability: [] },
	};
}
const conversationPath = "/api/v2/conversations/original";
const ownerHeaders = { cookie: "synthetic-owner" };
const writeHeaders = { ...ownerHeaders, origin: "https://fixture.example" };

function readiness(
	responses: { status: number; json?: object; elapsed?: number }[],
) {
	let now = 0;
	let reads = 0;
	const requests: {
		method: string;
		path: string;
		at: number;
		timeout?: number;
		signal?: AbortSignal;
	}[] = [];
	const flow = createAcceptanceSessionFlow({
		request: async (method, path, options) => {
			requests.push({
				method,
				path,
				at: now,
				timeout: options.timeoutMs,
				signal: options.signal,
			});
			if (method === "POST") {
				assert.equal(options.headers.cookie, ownerHeaders.cookie);
				assert.equal(options.headers.origin, writeHeaders.origin);
				assert.equal(typeof options.headers["idempotency-key"], "string");
				return { status: 201, json: { conversationId: "original" } };
			}
			assert.strictEqual(options.headers, ownerHeaders);
			const response = responses[Math.min(reads++, responses.length - 1)];
			assert.ok(response);
			now += response.elapsed ?? 0;
			return response;
		},
		openEvents: () => assert.fail("readiness does not subscribe"),
		authenticatedHeaders: () => ownerHeaders,
		ownedHeaders: () => writeHeaders,
		now: () => now,
		sleep: async (ms) => {
			now += ms;
		},
	});
	return {
		open: () => flow.openConversation(owner, "agent"),
		requests,
		elapsed: () => now,
	};
}

test("acceptance waits for the created Session through a transient 503 with the same request deadline", async () => {
	const run = readiness([
		{ status: 200, json: { sessionAvailability: "starting" } },
		{ status: 503 },
		{ status: 200, json: { sessionAvailability: "ready" } },
	]);
	assert.deepEqual(await run.open(), {
		conversationId: "original",
		detailPath: conversationPath,
		sessionReadySeconds: 4,
	});
	assert.deepEqual(
		run.requests.map(({ method, path }) => [method, path]),
		[
			["POST", "/api/v1/agents/agent/conversations"],
			["GET", conversationPath],
			["GET", conversationPath],
			["GET", conversationPath],
		],
	);
	const signal = run.requests[1]?.signal;
	assert.ok(signal instanceof AbortSignal);
	assert.ok(
		run.requests.slice(1).every((request) => request.signal === signal),
	);
});

test("acceptance rejects late readiness, permanent 503, terminal state and permission failures", async () => {
	const timeout = readiness([{ status: 503 }]);
	await assert.rejects(timeout.open(), {
		message: "conversation read returned 503",
	});
	assert.equal(timeout.elapsed(), 900_000);
	assert.ok(
		timeout.requests
			.slice(1)
			.every(
				(request) =>
					request.at + (request.timeout ?? Number.POSITIVE_INFINITY) <= 900_000,
			),
	);
	for (const [response, message] of [
		[
			{ status: 200, json: { sessionAvailability: "ready" }, elapsed: 900_001 },
			"session readiness timed out",
		],
		[
			{ status: 200, json: { sessionAvailability: "unavailable" } },
			"session unavailable",
		],
		[{ status: 403 }, "conversation read returned 403"],
	] as const) {
		const run = readiness([response]);
		await assert.rejects(run.open(), { message });
		assert.equal(run.requests.length, 2);
	}
});

function fakeEvents() {
	const response = Object.assign(new EventEmitter(), {
		statusCode: 200,
		headers: {},
		setEncoding() {},
		resume() {},
		destroy() {},
	});
	const emit = (
		id: string,
		executionId: string,
		type: string,
		payload: unknown,
		conversationId = "original",
	) => {
		response.emit(
			"data",
			`id: ${id}\ndata: ${JSON.stringify({ kind: "event", eventId: id, conversationId, executionId, type, payload })}\n\n`,
		);
	};
	return { response, emit };
}

test("acceptance sends once after opening SSE and returns only the original Execution's persisted reply", async () => {
	const { response, emit } = fakeEvents();
	const order: string[] = [];
	const flow = createAcceptanceSessionFlow({
		authenticatedHeaders: () => ownerHeaders,
		ownedHeaders: () => writeHeaders,
		openEvents: (user, path, options, receive) => {
			assert.strictEqual(user, owner);
			assert.equal(path, conversationPath + "/events");
			assert.deepEqual(options, { method: "GET", lastEventId: undefined });
			return Object.assign(new EventEmitter(), {
				end: () => {
					order.push("GET SSE");
					receive(response);
				},
				destroy: () => order.push("close SSE"),
			});
		},
		request: async (method, path) => {
			order.push(method + " " + path);
			if (method === "POST") {
				emit("different-execution", "other", "execution.status", {
					status: "completed",
				});
				emit("right-text", "execution", "text.delta", {
					text: "SYNTHETIC_PRIVATE_DELTA",
				});
				emit("right-terminal", "execution", "execution.status", {
					status: "completed",
				});
				return { status: 202, json: { executionId: "execution" } };
			}
			return {
				status: 200,
				json: {
					messages: [
						{
							role: "assistant",
							executionId: "other",
							status: "completed",
							text: "foreign",
						},
						{
							role: "assistant",
							executionId: "execution",
							status: "completed",
							text: "READY",
						},
					],
				},
			};
		},
	});
	const result = await flow.sendAndWait(
		owner,
		{ conversationId: "original", detailPath: conversationPath },
		"SYNTHETIC_PRIVATE_MESSAGE",
	);
	assert.deepEqual(order, [
		"GET SSE",
		"POST /api/v1/conversations/original/messages",
		"GET " + conversationPath,
		"close SSE",
	]);
	assert.equal(result.text, "READY");
	assert.equal(result.sse.executionId, "execution");
	assert.equal(result.sse.outcome, "SSE_MATCHED");
	assert.doesNotMatch(JSON.stringify(result.sse), /SYNTHETIC_PRIVATE/u);
});

test("acceptance model selection uses preferred, preflight, then first offered", () => {
	const offered = (...ids: string[]) => ids.map((modelId) => ({ modelId }));
	assert.equal(
		pickAcceptanceCandidate(
			offered("other", "preflight", "preferred"),
			"preferred",
			"preflight",
		)?.modelId,
		"preferred",
	);
	assert.equal(
		pickAcceptanceCandidate(
			offered("other", "preflight"),
			"preferred",
			"preflight",
		)?.modelId,
		"preflight",
	);
	assert.equal(
		pickAcceptanceCandidate(offered("other"), "preferred", "preflight")
			?.modelId,
		"other",
	);
	assert.equal(
		pickAcceptanceCandidate([], "preferred", "preflight"),
		undefined,
	);
});

test("release stops only solely owned Agents selected by this run across result pages", async () => {
	const agent = (
		agentId: string,
		name: string,
		managementStatus: string,
		...owners: string[]
	) => ({
		agentId,
		name,
		managementStatus,
		configuration: { owners: owners.map((userId) => ({ userId })) },
	});
	const next = "next +/?";
	const seen: string[] = [];
	const stopped = await stopAcceptanceRunAgents({
		owner,
		scope: {
			prefix: "acceptance-fixture-",
			suffix: "-this-run",
			feature: { name: "acceptance-fixture-features", agentId: "feature" },
		},
		authenticatedHeaders: ownerHeaders,
		ownedHeaders: writeHeaders,
		request: async (method, path, options) => {
			seen.push(method + " " + path);
			if (method === "POST") {
				assert.equal(options.headers.origin, writeHeaders.origin);
				assert.equal(typeof options.headers["idempotency-key"], "string");
				assert.deepEqual(options.body, { schemaVersion: 1, command: "stop" });
				return { status: 202 };
			}
			assert.strictEqual(options.headers, ownerHeaders);
			if (path.endsWith(encodeURIComponent(next)))
				return {
					status: 200,
					json: {
						nextCursor: null,
						items: [
							agent(
								"ready",
								"acceptance-fixture-codex-this-run",
								"available",
								owner.userId,
							),
							agent(
								"feature",
								"acceptance-fixture-features",
								"available",
								owner.userId,
							),
						],
					},
				};
			return {
				status: 200,
				json: {
					nextCursor: next,
					items: [
						agent(
							"pending",
							"acceptance-fixture-claude-this-run",
							"creating",
							owner.userId,
						),
						agent(
							"foreign-run",
							"acceptance-fixture-codex-other-run",
							"available",
							owner.userId,
						),
						agent(
							"other-owner",
							"acceptance-fixture-codex-this-run",
							"available",
							"other",
						),
						agent(
							"co-owned",
							"acceptance-fixture-pi-this-run",
							"available",
							owner.userId,
							"other",
						),
						agent(
							"wrong-feature",
							"acceptance-fixture-features",
							"available",
							owner.userId,
						),
					],
				},
			};
		},
	});
	const hash = (id: string) =>
		createHash("sha256").update(id).digest("hex").slice(0, 16);
	assert.deepEqual(stopped, [
		{ agent: hash("pending"), pending: "creating" },
		{ agent: hash("ready"), status: 202 },
		{ agent: hash("feature"), status: 202 },
	]);
	assert.deepEqual(seen, [
		"GET /api/v2/agents?scope=owner",
		"GET /api/v2/agents?scope=owner&cursor=next%20%2B%2F%3F",
		"POST /api/v2/agents/ready/lifecycle",
		"POST /api/v2/agents/feature/lifecycle",
	]);
});

test("the Owner template journey orders model choice, Session, single execution, receipt and release", async () => {
	const { response, emit } = fakeEvents();
	const order: string[] = [];
	const cancellation = acceptanceCancellation();
	const templates: Record<string, TemplateAcceptanceReceipt> = {};
	const receipt = {
		subjectCount: 1,
		primarySubjectVerified: true,
		templates,
		apiCredentialRevoked: false,
	};
	let messages = 0;
	const flow = createAcceptanceSessionFlow({
		authenticatedHeaders: () => ownerHeaders,
		ownedHeaders: () => writeHeaders,
		cancellation,
		sleep: async () => {
			order.push("wait starting");
		},
		openEvents: (_user, _path, _options, receive) =>
			Object.assign(new EventEmitter(), {
				end: () => {
					order.push("open SSE");
					receive(response);
				},
				destroy: () => order.push("close SSE"),
			}),
		request: async (method, path, options) => {
			assert.equal(options.headers.cookie, ownerHeaders.cookie);
			if (path.endsWith("model-candidates")) {
				order.push("model candidates");
				assert.equal(method, "POST");
				assert.deepEqual(options.body, {
					templateId: "fixture-template",
					defaultRelayKey: "synthetic-relay",
				});
				return {
					status: 200,
					json: {
						candidates: [
							{
								endpointId: "fixture-endpoint",
								modelId: "preflight",
								reasoningLevels: ["low"],
							},
							{
								endpointId: "fixture-endpoint",
								modelId: "preferred",
								reasoningLevels: ["low", "medium"],
							},
						],
					},
				};
			}
			if (path === "/api/v2/agents/agent") {
				order.push("Owner Agent read");
				return { status: 200, json: readyAgent("agent", "fixture-template") };
			}
			if (path === "/api/v1/agents/agent/conversations") {
				order.push("conversation creation");
				return { status: 201, json: { conversationId: "original" } };
			}
			if (path.endsWith("/messages")) {
				order.push("submit message");
				assert.deepEqual(options.body, {
					schemaVersion: 1,
					text: "Reply with exactly the single word READY and nothing else.",
				});
				messages++;
				if (messages === 1) return { status: 409, code: "AGENT_STARTING" };
				emit("reply-delta", "execution", "text.delta", {
					text: "SYNTHETIC_PRIVATE_MODEL_DELTA",
				});
				emit("terminal", "execution", "execution.status", {
					status: "completed",
				});
				return { status: 202, json: { executionId: "execution" } };
			}
			assert.equal(path, conversationPath);
			order.push(messages ? "read reply" : "Session readiness");
			return {
				status: 200,
				json: {
					sessionAvailability: "ready",
					messages: [
						{
							role: "assistant",
							executionId: "execution",
							status: "completed",
							text: "READY",
						},
					],
				},
			};
		},
	});
	await withAcceptanceCredential({
		cancellation,
		issue: async () => {
			order.push("issue");
			return "synthetic-credential";
		},
		exercise: async (credential) => {
			assert.equal(credential, "synthetic-credential");
			templates["fixture-template"] = await flow.runTemplateJourney(owner, {
				agentName: "fixture-agent",
				idempotencyKey: "fixture-application",
				templateId: "fixture-template",
				relayKey: "synthetic-relay",
				settings: {
					modelId: "preflight",
					preferredModelId: "preferred",
					reasoningLevel: "high",
				},
				createAgent: async (model) => {
					order.push("create Agent");
					assert.equal(model.defaultOptionId, "fixture-endpoint:preferred");
					assert.equal(model.defaultReasoningLevel, "low");
					return "agent";
				},
				waitAgentReady: async () => {
					order.push("Agent readiness");
				},
			});
		},
		release: () =>
			releaseAcceptanceResources({
				receipt,
				revoke: async () => {
					order.push("revoke");
					return true;
				},
				stop: async () => {
					order.push("stop own Agents");
					return [];
				},
			}),
	});
	assert.deepEqual(order, [
		"issue",
		"model candidates",
		"create Agent",
		"Agent readiness",
		"Owner Agent read",
		"conversation creation",
		"Session readiness",
		"open SSE",
		"submit message",
		"wait starting",
		"submit message",
		"read reply",
		"close SSE",
		"revoke",
		"stop own Agents",
	]);
	const result = templates["fixture-template"];
	assert.ok(result?.passed);
	assert.equal(result.stage, "passed");
	assert.equal(result.replyMatched, true);
	assert.equal(result.sse?.executionId, "execution");
	assert.ok(result.sse && "textDeltas" in result.sse);
	assert.equal(result.sse.textDeltas, 1);
	assert.equal(result.sse.terminal, "completed");
	assert.equal(result.agentId, undefined);
	assert.equal(receipt.apiCredentialRevoked, true);
	assert.equal(receipt.subjectCount, 1);
	assert.equal(receipt.primarySubjectVerified, true);
	assert.doesNotMatch(
		JSON.stringify(receipt),
		/SYNTHETIC_PRIVATE|synthetic-owner|synthetic-relay/u,
	);
});

test("an interrupted or wrong-Session stream cannot cause a second message or an unrelated read", async () => {
	for (const fault of ["http", "foreign", "post"]) {
		const { response, emit } = fakeEvents();
		const calls: string[] = [];
		const flow = createAcceptanceSessionFlow({
			authenticatedHeaders: () => ownerHeaders,
			ownedHeaders: () => writeHeaders,
			openEvents: (_user, _path, _options, receive) =>
				Object.assign(new EventEmitter(), {
					end: () => {
						if (fault === "http") response.statusCode = 503;
						receive(response);
					},
					destroy() {},
				}),
			request: async (method) => {
				calls.push(method);
				if (fault === "post") throw new Error("SYNTHETIC_PRIVATE_HTTP_ERROR");
				if (fault === "foreign")
					emit(
						"foreign",
						"execution",
						"execution.status",
						{ status: "completed" },
						"another",
					);
				return { status: 202, json: { executionId: "execution" } };
			},
		});
		await assert.rejects(
			flow.sendAndWait(
				owner,
				{ conversationId: "original", detailPath: conversationPath },
				"fixture",
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal(
					error.message,
					fault === "http"
						? "SSE_HTTP_STATUS"
						: fault === "foreign"
							? "SSE_FRAME_INVALID"
							: "ACCEPTANCE_REQUEST_FAILED",
				);
				assert.doesNotMatch(JSON.stringify(error), /SYNTHETIC_PRIVATE/u);
				if ("sse" in error) {
					assert.equal(
						(error.sse as { executionId?: string }).executionId,
						"execution",
					);
					assert.equal(
						(error.sse as { confirmedCursor?: string }).confirmedCursor,
						null,
					);
				}
				return true;
			},
		);
		assert.deepEqual(calls, ["POST"]);
	}
});

test("cancelling during Agent provisioning drains the existing write before release", async () => {
	const cancellation = acceptanceCancellation();
	const started = Promise.withResolvers<void>();
	const available = Promise.withResolvers<string>();
	const order: string[] = [];
	const flow = createAcceptanceSessionFlow({
		cancellation,
		authenticatedHeaders: () => ownerHeaders,
		ownedHeaders: () => writeHeaders,
		openEvents: () => assert.fail("cancelled flow opened events"),
		request: async (_method, path) => {
			assert.equal(path, "/api/v2/agent-applications/model-candidates");
			return {
				status: 200,
				json: {
					candidates: [
						{
							endpointId: "fixture",
							modelId: "preferred",
							reasoningLevels: ["low"],
						},
					],
				},
			};
		},
	});
	const run = withAcceptanceCredential({
		cancellation,
		issue: async () => "synthetic-credential",
		exercise: async () => {
			await flow.runTemplateJourney(owner, {
				agentName: "fixture-agent",
				idempotencyKey: "fixture-application",
				templateId: "fixture",
				relayKey: "synthetic-relay",
				settings: {
					preferredModelId: "preferred",
					modelId: "preflight",
					reasoningLevel: "low",
				},
				createAgent: async () => {
					order.push("provisioning started");
					started.resolve();
					const agentId = await available.promise;
					order.push("provisioning settled");
					return agentId;
				},
				waitAgentReady: async () => {
					order.push("Agent readiness");
				},
			});
		},
		release: async () => {
			order.push("release");
		},
	});
	const rejected = assert.rejects(run, { message: "ACCEPTANCE_CANCELLED" });
	await started.promise;
	cancellation.cancel();
	await new Promise(setImmediate);
	assert.deepEqual(order, ["provisioning started"]);
	available.resolve("agent");
	await rejected;
	assert.deepEqual(order, [
		"provisioning started",
		"provisioning settled",
		"release",
	]);
});

test("a late persisted reply cannot republish success or an Agent ID after cancellation and release", async () => {
	const cancellation = acceptanceCancellation();
	const { response, emit } = fakeEvents();
	const readStarted = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<{ status: number; json: unknown }>();
	const exerciseFinished = Promise.withResolvers<void>();
	const templates: Record<string, TemplateAcceptanceReceipt> = {};
	const receipt = { templates, apiCredentialRevoked: false };
	const flow = createAcceptanceSessionFlow({
		cancellation,
		authenticatedHeaders: () => ownerHeaders,
		ownedHeaders: () => writeHeaders,
		openEvents: (_user, _path, _options, receive) =>
			Object.assign(new EventEmitter(), {
				end: () => receive(response),
				destroy() {},
			}),
		request: async (_method, path) => {
			if (path.endsWith("model-candidates"))
				return {
					status: 200,
					json: {
						candidates: [
							{
								endpointId: "fixture",
								modelId: "fixture",
								reasoningLevels: ["low"],
							},
						],
					},
				};
			if (path === "/api/v2/agents/private-agent")
				return { status: 200, json: readyAgent("private-agent", "fixture") };
			if (path.endsWith("/conversations"))
				return { status: 201, json: { conversationId: "original" } };
			if (path.endsWith("/messages")) {
				emit("terminal", "execution", "execution.status", {
					status: "completed",
				});
				return { status: 202, json: { executionId: "execution" } };
			}
			assert.equal(path, conversationPath);
			if (!response.listenerCount("data"))
				return { status: 200, json: { sessionAvailability: "ready" } };
			readStarted.resolve();
			return reply.promise;
		},
	});
	const run = withAcceptanceCredential({
		cancellation,
		issue: async () => "fixture",
		exercise: async () => {
			try {
				templates.fixture = await flow.runTemplateJourney(owner, {
					agentName: "fixture-agent",
					idempotencyKey: "fixture-application",
					templateId: "fixture",
					relayKey: "synthetic-relay",
					settings: {
						modelId: "fixture",
						preferredModelId: "fixture",
						reasoningLevel: "low",
					},
					createAgent: async () => "private-agent",
					waitAgentReady: async () => undefined,
				});
			} finally {
				exerciseFinished.resolve();
			}
		},
		release: () =>
			releaseAcceptanceResources({ receipt, revoke: async () => true }),
	});
	const rejected = assert.rejects(run, { message: "ACCEPTANCE_CANCELLED" });
	await readStarted.promise;
	cancellation.cancel();
	await rejected;
	assert.equal(receipt.apiCredentialRevoked, true);
	assert.deepEqual(templates, {});
	reply.resolve({
		status: 200,
		json: {
			messages: [
				{
					role: "assistant",
					executionId: "execution",
					status: "completed",
					text: "READY",
				},
			],
		},
	});
	await exerciseFinished.promise;
	assert.deepEqual(templates, {});
});

test("authorization revocation or timeline reload during startup backoff forbids another submission", async () => {
	for (const [control, code] of [
		[{ type: "authorization.revoked" }, "SSE_AUTHORIZATION_REVOKED"],
		[
			{
				type: "timeline.reload",
				reason: "cursor_expired",
				resumeCursor: "SYNTHETIC_PRIVATE_RESET",
			},
			"SSE_CURSOR_EXPIRED",
		],
		[{ type: "timeline.reload", reason: "uncertain" }, "SSE_RELOAD_REQUIRED"],
	] as const) {
		const { response, emit } = fakeEvents();
		const requests: string[] = [];
		const flow = createAcceptanceSessionFlow({
			authenticatedHeaders: () => ownerHeaders,
			ownedHeaders: () => writeHeaders,
			openEvents: (_user, _path, _options, receive) =>
				Object.assign(new EventEmitter(), {
					end: () => receive(response),
					destroy() {},
				}),
			sleep: async () => {
				response.emit(
					"data",
					`data: ${JSON.stringify({ kind: "control", ...control })}\n\n`,
				);
			},
			request: async (method) => {
				requests.push(method);
				if (requests.length === 1) {
					emit("confirmed", "prior-execution", "text.delta", {
						text: "SYNTHETIC_PRIVATE_TEXT",
					});
					return { status: 409, code: "AGENT_STARTING" };
				}
				return { status: 202, json: { executionId: "unexpected" } };
			},
		});
		const failure = await flow
			.sendAndWait(
				owner,
				{ conversationId: "original", detailPath: conversationPath },
				"fixture",
			)
			.catch((error: unknown) => error);
		assert.deepEqual(requests, ["POST"]);
		assert.ok(failure instanceof Error && "sse" in failure);
		assert.equal(failure.message, code);
		assert.equal(
			(failure.sse as { executionId: string | null }).executionId,
			null,
		);
		assert.equal(
			(failure.sse as { confirmedCursor: string | null }).confirmedCursor,
			"confirmed",
		);
		assert.doesNotMatch(JSON.stringify(failure), /SYNTHETIC_PRIVATE/u);
	}
});
