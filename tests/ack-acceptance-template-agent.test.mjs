import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
	acceptanceCancellation,
	withAcceptanceCredential,
} from "../deploy/ack/acceptance-lifecycle.ts";
import { createAcceptanceSessionFlow } from "../deploy/ack/acceptance-session.ts";
import {
	createAcceptanceTemplateAgent,
	waitAcceptanceAgentReady,
} from "../deploy/ack/acceptance-template-agent.ts";

const model = {
	options: [
		{
			optionId: "fixture%2Fendpoint:chosen",
			endpointId: "fixture/endpoint",
			modelId: "chosen",
			reasoningLevels: ["low", "high"],
		},
	],
	defaultOptionId: "fixture%2Fendpoint:chosen",
	defaultReasoningLevel: "high",
};
const token = "synthetic-token";
const relayKey = "synthetic-relay-key";
const environment = "fixture-lane";
const stamp = "20261220T112700Z";
const agentId = "fixture/agent";
const ready = { agentId, status: "available", serviceAvailability: "ready" };
const success = { status: 201, json: { agentId } };

function fixture(request, templateId = "codex") {
	const cancellation = acceptanceCancellation();
	const waits = [];
	let time = 1;
	const runtime = {
		request,
		cancellation,
		now: () => time,
		async sleep(ms) {
			waits.push(ms);
			time += ms;
		},
	};
	return {
		...runtime,
		waits,
		tick: (ms) => {
			time += ms;
		},
		operations: createAcceptanceTemplateAgent({
			...runtime,
			environment,
			templateId,
			token,
			relayKey,
			stamp,
		}),
	};
}

test("four template create callbacks preserve the original name, source, model and wire contract", async () => {
	for (const templateId of ["codex", "claude", "opencode", "pi"]) {
		const expectedName = `acceptance-${environment}-${templateId}-${stamp}`;
		const f = fixture(async (method, path, { headers, body, timeoutMs }) => {
			assert.deepEqual(
				[method, path, timeoutMs],
				["POST", "/api/v2/agents", 190_000],
			);
			assert.ok(
				headers.authorization === `Bearer ${token}` &&
					headers["idempotency-key"] === expectedName,
			);
			assert.ok(body.defaultRelayKey === relayKey);
			assert.deepEqual(
				{ ...body, defaultRelayKey: undefined },
				{
					schemaVersion: 3,
					name: expectedName,
					description: `agent-infra ${environment} acceptance ${stamp}`,
					source: { kind: "standard", templateId },
					coOwnerIds: [],
					availability: [],
					modelConfiguration: model,
					environment: [],
					secrets: [],
					defaultRelayKey: undefined,
				},
			);
			return success;
		}, templateId);
		assert.ok((await f.operations.createAgent(model)) === agentId);
		assert.deepEqual(f.waits, []);
	}
});

test("503 and 504 retry the original request and key while the creation window is open", async () => {
	const captured = [];
	const f = fixture(async (_method, _path, options) => {
		captured.push(options);
		return [{ status: 503 }, { status: 504 }, { ...success, status: 200 }][
			captured.length - 1
		];
	});
	assert.ok((await f.operations.createAgent(model)) === agentId);
	assert.deepEqual(f.waits, [5_000, 5_000]);
	assert.equal(captured.length, 3);
	assert.ok(
		captured.every(
			(item) =>
				item.headers === captured[0].headers &&
				item.body === captured[0].body &&
				item.timeoutMs === 190_000,
		),
	);

	for (const elapsed of [297_000, 300_001]) {
		let writes = 0;
		const bounded = fixture(async () => {
			writes++;
			bounded.tick(elapsed);
			return { status: 504 };
		});
		await assert.rejects(bounded.operations.createAgent(model), {
			message: "ACCEPTANCE_TEMPLATE_AGENT_CREATE_TIMEOUT",
		});
		assert.equal(writes, 1);
		assert.deepEqual(bounded.waits, elapsed < 300_000 ? [3_000] : []);
	}
});

test("unknown, malformed and non-retryable writes stop without leaking or replaying", async () => {
	for (const [response, expected] of [
		[
			new Error("synthetic private transport failure"),
			"ACCEPTANCE_TEMPLATE_AGENT_CREATE_UNKNOWN",
		],
		[
			{ status: 201, json: { unrelated: "synthetic private response" } },
			"ACCEPTANCE_TEMPLATE_AGENT_CREATE_UNKNOWN",
		],
		[
			{ status: 500, code: "synthetic private code" },
			"ACCEPTANCE_TEMPLATE_AGENT_CREATE_REJECTED",
		],
		[
			{ status: 409, code: "synthetic private code" },
			"ACCEPTANCE_TEMPLATE_AGENT_CREATE_REJECTED",
		],
	]) {
		let writes = 0;
		const f = fixture(async () => {
			writes++;
			if (response instanceof Error) throw response;
			return response;
		});
		await assert.rejects(f.operations.createAgent(model), {
			message: expected,
		});
		await assert.rejects(f.operations.createAgent(model), {
			message: "ACCEPTANCE_TEMPLATE_AGENT_CREATE_UNKNOWN",
		});
		assert.equal(writes, 1);
		assert.deepEqual(f.waits, []);
	}
});

test("readiness checks the selected Agent, requires both ready fields and stops on known terminal states", async () => {
	const reads = [];
	const f = fixture(async (method, path, options) => {
		assert.deepEqual(
			[method, path],
			["GET", "/api/v2/agents/fixture%2Fagent/state"],
		);
		assert.ok(options.headers.authorization === `Bearer ${token}`);
		reads.push(options);
		return {
			status: 200,
			json: [
				{ ...ready, status: "creating" },
				{ ...ready, serviceAvailability: "starting" },
				ready,
			][reads.length - 1],
		};
	});
	await f.operations.waitAgentReady(agentId);
	assert.deepEqual(f.waits, [2_000, 2_000]);
	assert.equal(reads.length, 3);
	assert.ok(
		reads.every(
			(item) => item.signal === reads[0].signal && item.timeoutMs === 60_000,
		),
	);

	for (const [response, code] of [
		[
			{ status: 200, json: { ...ready, agentId: "foreign-agent" } },
			"ACCEPTANCE_AGENT_STATE_INVALID",
		],
		[
			{
				status: 200,
				json: { status: "available", serviceAvailability: "ready" },
			},
			"ACCEPTANCE_AGENT_STATE_INVALID",
		],
		[
			{
				status: 200,
				json: { ...ready, serviceAvailability: "synthetic secret" },
			},
			"ACCEPTANCE_AGENT_STATE_INVALID",
		],
		[
			{ status: 404, json: { message: "synthetic private response" } },
			"ACCEPTANCE_AGENT_STATE_FAILED",
		],
		[
			{
				status: 200,
				json: {
					...ready,
					status: "creation_failed",
					failureCode: "synthetic private failure",
				},
			},
			"ACCEPTANCE_AGENT_CREATION_FAILED",
		],
		[
			{ status: 200, json: { ...ready, status: "disabled" } },
			"ACCEPTANCE_AGENT_DISABLED",
		],
	]) {
		const blocked = fixture(async () => response);
		await assert.rejects(blocked.operations.waitAgentReady(agentId), {
			message: code,
		});
		assert.deepEqual(blocked.waits, []);
	}
});

test("readiness stops at 15 minutes, including a late ready response or an unresponsive transport", async () => {
	let reads = 0;
	const f = fixture(async (_method, _path, options) => {
		assert.ok(f.now() - 1 + options.timeoutMs <= 900_000);
		reads++;
		return { status: 200, json: { ...ready, serviceAvailability: "updating" } };
	});
	await assert.rejects(f.operations.waitAgentReady(agentId), {
		message: "ACCEPTANCE_AGENT_STATE_TIMEOUT",
	});
	assert.equal(reads, 450);
	assert.ok(f.waits.every((ms) => ms === 2_000));
	const late = fixture(async () => {
		late.tick(900_001);
		return { status: 200, json: ready };
	});
	await assert.rejects(late.operations.waitAgentReady(agentId), {
		message: "ACCEPTANCE_AGENT_STATE_TIMEOUT",
	});

	const never = fixture(() => new Promise(() => {}));
	const keepAlive = setTimeout(() => {}, 500);
	try {
		await assert.rejects(
			waitAcceptanceAgentReady({ ...never, token, agentId, timeoutMs: 20 }),
			{ message: "ACCEPTANCE_AGENT_STATE_TIMEOUT" },
		);
	} finally {
		clearTimeout(keepAlive);
	}
});

test("cancellation waits for an issued write before cleanup and blocks late reads and retries", async () => {
	const issued = Promise.withResolvers();
	const reply = Promise.withResolvers();
	const order = [];
	const f = fixture(async (method) => {
		order.push(method);
		issued.resolve();
		return reply.promise;
	});
	const run = withAcceptanceCredential({
		cancellation: f.cancellation,
		issue: async () => "synthetic",
		exercise: async () =>
			f.operations.waitAgentReady(await f.operations.createAgent(model)),
		release: async () => {
			order.push("cleanup");
		},
	});
	const interrupted = assert.rejects(run, { message: "ACCEPTANCE_CANCELLED" });
	await issued.promise;
	f.cancellation.cancel();
	assert.deepEqual(order, ["POST"]);
	reply.resolve(success);
	await interrupted;
	assert.deepEqual(order, ["POST", "cleanup"]);
	assert.deepEqual(f.waits, []);

	const waiting = Promise.withResolvers();
	const pending = fixture(async (_method, _path, options) => {
		waiting.resolve(options.signal);
		return new Promise(() => {});
	});
	const blocked = assert.rejects(pending.operations.waitAgentReady(agentId), {
		message: "ACCEPTANCE_CANCELLED",
	});
	const signal = await waiting.promise;
	pending.cancellation.cancel();
	await blocked;
	assert.ok(signal.aborted);

	const retryCancellation = acceptanceCancellation();
	let attempted = 0;
	const retry = createAcceptanceTemplateAgent({
		environment,
		templateId: "codex",
		token,
		relayKey,
		stamp,
		cancellation: retryCancellation,
		request: async () => {
			attempted++;
			return { status: 503 };
		},
		sleep: async () => retryCancellation.cancel(),
	});
	await assert.rejects(retry.createAgent(model), {
		message: "ACCEPTANCE_CANCELLED",
	});
	assert.equal(attempted, 1);
});

test("the real session callbacks select the model, wait for Agent readiness, then continue as Owner", async () => {
	const steps = [];
	const expectedModel = { ...model, defaultReasoningLevel: "high" };
	const f = fixture(async (_method, path, options) => {
		if (path === "/api/v2/agents") {
			steps.push("provision");
			assert.deepEqual(options.body.modelConfiguration, expectedModel);
			return success;
		}
		steps.push("ready");
		return { status: 200, json: ready };
	});
	let emit;
	const owner = { userId: "fixture-owner" };
	const flow = createAcceptanceSessionFlow({
		authenticatedHeaders: () => ({ cookie: "synthetic-owner" }),
		ownedHeaders: () => ({ origin: "https://fixture.invalid" }),
		cancellation: f.cancellation,
		now: f.now,
		sleep: f.sleep,
		openEvents(_user, path, options, receive) {
			assert.deepEqual(
				[path, options.method],
				["/api/v2/conversations/fixture/events", "GET"],
			);
			const request = new EventEmitter();
			const response = Object.assign(new EventEmitter(), {
				statusCode: 200,
				headers: {},
				setEncoding() {},
				destroy() {},
			});
			emit = () =>
				response.emit(
					"data",
					'id: fixture-terminal\ndata: {"kind":"event","eventId":"fixture-terminal","executionId":"fixture-exec","conversationId":"fixture","type":"execution.status","payload":{"status":"completed"}}\n\n',
				);
			return Object.assign(request, {
				end: () => receive(response),
				destroy() {},
			});
		},
		async request(method, path, options) {
			if (path === "/api/v2/agent-applications/model-candidates") {
				steps.push("model");
				return {
					status: 200,
					json: {
						candidates: [
							{ ...model.options[0], modelId: "other" },
							model.options[0],
						],
					},
				};
			}
			if (path === "/api/v2/agents/fixture%2Fagent") {
				steps.push("owner-read");
				assert.ok(options.headers.cookie === "synthetic-owner");
				return { status: 200 };
			}
			if (path === "/api/v1/agents/fixture%2Fagent/conversations") {
				steps.push("conversation");
				return { status: 201, json: { conversationId: "fixture" } };
			}
			if (method === "POST") {
				steps.push("submit");
				emit();
				return { status: 202, json: { executionId: "fixture-exec" } };
			}
			return {
				status: 200,
				json: {
					sessionAvailability: "ready",
					messages: [
						{
							role: "assistant",
							executionId: "fixture-exec",
							status: "completed",
							text: "READY",
						},
					],
				},
			};
		},
	});
	const result = await flow.runTemplateJourney(owner, {
		templateId: "codex",
		relayKey,
		settings: {
			preferredModelId: "chosen",
			modelId: "other",
			reasoningLevel: "high",
		},
		...f.operations,
	});
	assert.ok(result.passed && result.replyMatched);
	assert.deepEqual(steps, [
		"model",
		"provision",
		"ready",
		"owner-read",
		"conversation",
		"submit",
	]);
	assert.ok(
		![relayKey, token, owner.userId, "READY"].some((secret) =>
			JSON.stringify(result).includes(secret),
		),
	);
});
