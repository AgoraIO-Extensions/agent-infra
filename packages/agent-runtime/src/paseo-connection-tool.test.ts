import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import type {
	RuntimeEvent,
	RuntimeOperationFactV2,
} from "@agent-infra/contracts/runtime";
import { paseoReadOnlyExecuteToolDigestV1 } from "@agent-infra/contracts/runtime/connection-install-node";
import { afterEach, expect, test } from "vitest";

import {
	type PaseoConnectionToolExecution,
	paseoReadOnlyConnectionTool,
	runPaseoConnectionTool,
	servePaseoConnection,
} from "./paseo-connection-tool.js";
import { openPaseoConnectionTurn } from "./paseo-connection-turn.js";
import {
	closeStandardMcpFixtures,
	reference,
	standardMcpFixture,
} from "./standard-mcp.fixture.js";
import { StandardMcpClient, standardMcpDigest } from "./standard-mcp-client.js";
import { appendTurnOperationFactV1 } from "./turn-result-publication.js";

afterEach(closeStandardMcpFixtures);

const definition = {
	name: "mcp_bb2ecf75f69450efcf1ddff48e74287e",
	description: "execute_action: Write a note",
	inputSchema: {
		type: "object" as const,
		properties: { text: { type: "string" } },
		required: ["text"],
		additionalProperties: false,
	},
};

const binding = { ...reference, nativeSessionRef: "native-original" };
const nativeArgs = { text: "read brief" };
const native = { rpcId: 5, arguments: nativeArgs };
const callRef = "connection-call-fixture";

test.each([
	"approved",
	"revoked-during-start",
	"installation-changed",
	"ack-lost",
	"response-lost",
] as const)(
	"uses one original operation and releases a tool result only after ACK (%s)",
	async (scenario) => {
		let current = true;
		let blocked = false;
		let changed = false;
		const facts: RuntimeOperationFactV2[] = [];
		const fixture = await standardMcpFixture(
			undefined,
			"execute_action",
			() => ({
				content: [{ type: "text", text: "read result" }],
				structuredContent: { status: "COMPLETED", callId: callRef },
			}),
		);
		if (scenario === "response-lost") fixture.setBehavior("lost");
		const signal = new AbortController().signal;
		const client = await StandardMcpClient.open(
			{
				target: fixture.target,
				async resolveInput() {
					return changed
						? { ...fixture.input, credentialRevision: "r2" }
						: fixture.input;
				},
				fetch: fixture.fetch,
			},
			binding,
			signal,
		);
		try {
			const name = client.toolDefinitions[0]?.tools[0]?.name;
			if (!name) throw new Error("Missing fixture tool");
			const actionIds: { operationRef: string; attemptRef: string }[] = [];
			const sent = () =>
				fixture.trace.filter(({ method }) => method === "tools/call");
			const execution: PaseoConnectionToolExecution = {
				binding,
				parentOperationRef: "original-model-operation",
				assertCurrent() {
					if (!current) throw new Error("revoked");
				},
				async authorize(action) {
					expect(action).toMatchObject({
						kind: "tool",
						executionId: reference.executionId,
						nativeSessionRef: binding.nativeSessionRef,
						runtimeOperationId: reference.executionId,
					});
					expect(facts[0]).toMatchObject({ phase: "intent" });
					actionIds.push({
						operationRef: action.operationRef,
						attemptRef: action.attemptRef,
					});
					return { revalidate: () => execution.assertCurrent() };
				},
				async record(fact) {
					facts.push(fact);
					if (fact.phase === "started") {
						expect(sent()).toHaveLength(0);
						if (scenario === "revoked-during-start") current = false;
						if (scenario === "installation-changed") changed = true;
					}
				},
				async awaitAck(fact) {
					expect(fact.phase).toBe("completed");
					expect(sent()).toHaveLength(1);
					if (scenario === "ack-lost") throw new Error("ACK lost");
				},
				block() {
					blocked = true;
				},
			};
			const result = runPaseoConnectionTool(
				client,
				{ ...native, name },
				execution,
				signal,
			);
			if (scenario === "approved")
				await expect(result).resolves.toMatchObject({
					content: [
						{ type: "text", text: expect.stringContaining("read result") },
					],
					isError: false,
				});
			else await expect(result).rejects.toThrow();
			expect(sent()).toHaveLength(
				scenario === "revoked-during-start" ||
					scenario === "installation-changed"
					? 0
					: 1,
			);
			expect(blocked).toBe(scenario !== "approved");
			expect(facts.map(({ phase }) => phase)).toEqual([
				"intent",
				"started",
				scenario === "approved" || scenario === "ack-lost"
					? "completed"
					: "unknown",
			]);
			expect(actionIds.length).toBeGreaterThan(0);
			for (const fact of facts) {
				expect(fact).toMatchObject({
					...actionIds[0],
					parentOperationRef: "original-model-operation",
				});
			}
			if (scenario === "approved")
				expect(facts.at(-1)).toMatchObject({
					connection: { callRef, verification: "unverified" },
				});
		} finally {
			await client.close();
		}
	},
);

test("a protected stdio session verifies the current approved catalog before sending business", async () => {
	const fixture = await standardMcpFixture(undefined, "execute_action", () => ({
		content: [{ type: "text", text: "sanitized read result" }],
		structuredContent: { status: "COMPLETED", callId: callRef },
	}));
	const config = {
		target: fixture.target,
		resolveInput: async () => fixture.input,
		fetch: fixture.fetch,
	};
	for (const description of [definition.description, "stale catalog"]) {
		const [native, stream] = duplexPair();
		const controller = new AbortController();
		const responses = createInterface({ input: native })[
			Symbol.asyncIterator
		]();
		const phases: string[] = [];
		const completed = servePaseoConnection(stream, {
			signal: controller.signal,
			tools: [{ ...definition, description }],
			standardConnectionClient: config,
			async claim() {
				return {
					binding,
					parentOperationRef: "original-model-operation",
					assertCurrent() {},
					async authorize() {
						return { revalidate() {} };
					},
					async record(fact) {
						phases.push(fact.phase);
					},
					async awaitAck() {
						phases.push("ack");
					},
					block() {},
				};
			},
		});
		function send(value: object) {
			native.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
		}
		try {
			send({
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "native-test", version: "1" },
				},
			});
			await responses.next();
			send({ method: "notifications/initialized" });
			expect(
				fixture.trace.filter(({ method }) => method === "tools/call"),
			).toHaveLength(description === definition.description ? 0 : 1);
			send({
				id: 2,
				method: "tools/call",
				params: {
					name: definition.name,
					arguments: { text: "read brief" },
				},
			});
			const response = await responses.next();
			if (description === definition.description) {
				expect(JSON.parse(response.value ?? "")).toMatchObject({
					id: 2,
					result: {
						isError: false,
						content: [
							{ text: expect.stringContaining("sanitized read result") },
						],
					},
				});
				expect(phases).toEqual(["intent", "started", "completed", "ack"]);
				// OpenCode 1.19.6 reports cancellation after it received this result.
				send({ method: "notifications/cancelled", params: { requestId: 2 } });
				send({ id: 3, method: "tools/list" });
				expect(JSON.parse((await responses.next()).value ?? "")).toMatchObject({
					id: 3,
				});
			} else {
				expect(response.done).toBe(true);
				expect(phases).toEqual([]);
			}
			expect(
				fixture.trace.filter(({ method }) => method === "tools/call"),
			).toHaveLength(1);
		} finally {
			controller.abort();
			native.destroy();
			await completed.drained;
		}
	}
});

test.each([
	["intent", 0, ["intent", "unknown"], "EOF"],
	["started", 0, ["intent", "started", "unknown"], "EOF"],
	["started", 0, ["intent", "started", "unknown"], "overlap"],
	["completed", 1, ["intent", "started", "completed"], "EOF"],
	["ack", 1, ["intent", "started", "completed"], "EOF"],
] as const)(
	"seals during %s with %i deliveries and drains %j after %s",
	async (cut, deliveries, expected, closeWith) => {
		const fixture = await standardMcpFixture(
			undefined,
			"execute_action",
			() => ({
				content: [{ type: "text", text: "fixture read result" }],
				structuredContent: { status: "COMPLETED", callId: callRef },
			}),
		);
		const [native, stream] = duplexPair();
		const stop = new AbortController();
		const responses = createInterface({ input: native })[
			Symbol.asyncIterator
		]();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const journal = { sequence: 0 };
		const turn = {
			executionId: binding.executionId,
			events: [] as RuntimeEvent[],
			operationFacts: [] as RuntimeOperationFactV2[],
		};
		let blocked = 0;
		let ackStarted = 0;
		const sent = () =>
			fixture.trace.filter(({ method }) => method === "tools/call").length;
		const pause = async () => {
			entered.resolve();
			await release.promise;
		};
		const session = servePaseoConnection(stream, {
			signal: stop.signal,
			tools: [definition],
			standardConnectionClient: {
				target: fixture.target,
				resolveInput: async () => fixture.input,
				fetch: fixture.fetch,
			},
			async claim() {
				return {
					binding,
					parentOperationRef: "original-model-operation",
					assertCurrent() {
						if (blocked) throw new Error("sealed");
					},
					async authorize() {
						return { revalidate() {} };
					},
					async record(fact) {
						if (cut === fact.phase) await pause();
						appendTurnOperationFactV1(turn, fact, journal, "fixture");
					},
					async awaitAck() {
						ackStarted++;
						if (cut === "ack") await pause();
					},
					block() {
						blocked++;
					},
				};
			},
		});

		function send(value: object) {
			native.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
		}
		let drained = false;
		void session.drained.then(() => {
			drained = true;
		});
		try {
			send({
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "native-test", version: "1" },
				},
			});
			await responses.next();
			send({ method: "notifications/initialized" });
			send({
				id: 2,
				method: "tools/call",
				params: { name: definition.name, arguments: nativeArgs },
			});
			await entered.promise;
			expect(sent()).toBe(deliveries);
			if (closeWith === "overlap") {
				send({
					id: 3,
					method: "tools/call",
					params: { name: definition.name, arguments: nativeArgs },
				});
			} else native.end();
			await session.closed;
			expect(blocked).toBe(1);
			expect(drained).toBe(false);
			expect((await responses.next()).done).toBe(true);
			release.resolve();
			await session.drained;
			expect(turn.operationFacts.map(({ phase }) => phase)).toEqual(expected);
			expect(
				turn.events.flatMap((event) =>
					event.type === "operation" ? [event.payload.phase] : [],
				),
			).toEqual(expected);
			expect(sent()).toBe(deliveries);
			expect(ackStarted).toBe(cut === "ack" ? 1 : 0);
		} finally {
			stop.abort();
			release.resolve();
			native.destroy();
			await session.drained;
		}
	},
);

test.each([
	"approved",
	"wrong-native-id",
	"duplicate-model-use",
	"wrong-discovery",
	"revoked",
	"extra-arguments",
	"wrong-returned-version",
	"missing-call-ref",
	"blank-call-ref",
	"invalid-call-ref",
	"oversized-call-ref",
] as const)(
	"projects one original read-only action through the protected MCP server (%s)",
	async (scenario) => {
		const actionId = "fixtures.read_current@v1";
		const returnedCallRef = {
			"missing-call-ref": undefined,
			"blank-call-ref": " ",
			"invalid-call-ref": "bad/call",
			"oversized-call-ref": "c".repeat(129),
		}[
			scenario as
				| "missing-call-ref"
				| "blank-call-ref"
				| "invalid-call-ref"
				| "oversized-call-ref"
		];
		const invalidCallRef = scenario.endsWith("call-ref");
		const schema = {
			type: "object" as const,
			properties: {
				actionId: { const: actionId },
				input: {
					type: "object",
					properties: {
						idempotencyKey: { type: "string", pattern: "^[a-f0-9]{64}$" },
					},
					required: ["idempotencyKey"],
					additionalProperties: false,
				},
			},
			required: ["actionId", "input"],
			additionalProperties: false,
		};
		const fixture = await standardMcpFixture(schema, "execute_action", () => ({
			content: [{ type: "text", text: "read fixture" }],
			structuredContent: {
				status: "SUCCEEDED",
				callId: invalidCallRef ? returnedCallRef : callRef,
				actionVersionId:
					scenario === "wrong-returned-version"
						? "fixtures.read_current@v2"
						: actionId,
			},
		}));
		const installed = {
			...fixture.input,
			contract: {
				...fixture.input.contract,
				tools: [
					{
						name: "execute_action",
						succeededResultSchema: {
							type: "object",
							properties: {
								structuredContent: {
									type: "object",
									properties: {
										status: { const: "SUCCEEDED" },
										callId: { type: "string" },
										actionVersionId: { type: "string" },
									},
									required: ["status", "callId", "actionVersionId"],
								},
							},
							required: ["structuredContent"],
						},
					},
				],
			},
		};
		const [native, stream] = duplexPair();
		const stop = new AbortController();
		const tool = paseoReadOnlyConnectionTool();
		const name = `mcp__agent-infra-connection__${tool.name}`;
		const originalModel = { id: "original-tool-use", name, arguments: {} };
		const originalScope = { turnId: "turn-one", epoch: "epoch-one" };
		const facts: RuntimeOperationFactV2[] = [];
		let current = true;
		let inputReads = 0;
		const turn = openPaseoConnectionTurn({
			alias: tool.name,
			nativeName: name,
			provider: "claude",
			signal: stop.signal,
			execution: {
				binding,
				assertCurrent() {
					if (!current) throw new Error("revoked");
				},
				async authorize() {
					return { revalidate() {} };
				},
				async record(fact) {
					facts.push(fact);
				},
				async awaitAck(fact) {
					expect(facts.at(-1)).toEqual(fact);
				},
				block() {
					current = false;
				},
			},
		});
		const peer = "one-original-peer";
		turn.register(peer);
		const connection = servePaseoConnection(stream, {
			signal: stop.signal,
			tools: [tool],
			approvedAction: {
				schemaVersion: 1,
				serviceRef: fixture.input.serviceRef,
				contract: {
					ref: fixture.input.contract.ref,
					revision: fixture.input.contract.revision,
				},
				actionId,
				effect: "READ",
				executeToolSha256: paseoReadOnlyExecuteToolDigestV1({
					description: "Write a note",
					// Same properties in deployed JSON and MCP discovery, with different key order.
					inputSchema: {
						additionalProperties: false,
						properties: {
							input: schema.properties.input,
							actionId: schema.properties.actionId,
						},
						required: schema.required,
						type: "object",
						...(scenario === "wrong-discovery" && { required: ["actionId"] }),
					},
				}),
			},
			standardConnectionClient: {
				target: fixture.target,
				async resolveInput() {
					inputReads++;
					return installed;
				},
				fetch: fixture.fetch,
			},
			claim: (request, signal) => turn.claim(peer, request, signal),
		});
		const responses = createInterface({ input: native })[
			Symbol.asyncIterator
		]();
		const send = (value: object) =>
			native.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
		const deliveries = () =>
			fixture.trace.filter(({ method }) => method === "tools/call");
		try {
			send({
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "fixture", version: "1" },
				},
			});
			await responses.next();
			send({ method: "notifications/initialized" });
			send({
				id: 2,
				method: "tools/call",
				params: {
					name: tool.name,
					arguments: scenario === "extra-arguments" ? { format: "raw" } : {},
					_meta: { "claudecode/toolUseId": originalModel.id },
				},
			});
			await Promise.resolve();
			expect(inputReads).toBe(0);
			if (scenario === "revoked") current = false;
			turn.modelCompleted({
				operationRef: "original-model-operation",
				attemptRef: "original-model-attempt",
				calls:
					scenario === "duplicate-model-use"
						? [originalModel, { ...originalModel, id: "same-name-new-id" }]
						: [originalModel],
			});
			turn.observeTimeline(originalScope, [
				{
					...originalScope,
					...originalModel,
					id:
						scenario === "wrong-native-id"
							? "old-native-tool"
							: originalModel.id,
				},
			]);
			const answer = await responses.next();
			if (scenario === "approved") {
				expect(JSON.parse(answer.value ?? "")).toMatchObject({
					id: 2,
					result: { isError: false },
				});
				expect(deliveries()).toEqual([
					{
						method: "tools/call",
						id: expect.anything(),
						arguments: {
							actionId,
							input: {
								idempotencyKey: standardMcpDigest([
									binding,
									"original-model-operation",
									actionId,
								]),
							},
						},
					},
				]);
				expect(facts.map((fact) => fact.phase)).toEqual([
					"intent",
					"started",
					"completed",
				]);
				expect(facts).toEqual(
					facts.map((fact) => ({
						...fact,
						parentOperationRef: "original-model-operation",
					})),
				);
				send({
					id: 3,
					method: "tools/call",
					params: { name: tool.name, arguments: {} },
				});
				await connection.closed;
				expect(deliveries()).toHaveLength(1);
			} else if (scenario === "wrong-returned-version" || invalidCallRef) {
				expect(answer.done).toBe(true);
				await connection.drained;
				expect(deliveries()).toHaveLength(1);
				expect(facts.map((fact) => fact.phase)).toEqual([
					"intent",
					"started",
					"unknown",
				]);
				expect(facts.at(-1)).toMatchObject({
					connection: {
						...(invalidCallRef ? {} : { callRef }),
						verification: "unverified",
					},
				});
				if (invalidCallRef)
					expect(facts.at(-1)).not.toHaveProperty("connection.callRef");
			} else {
				expect(answer.done).toBe(true);
				expect(deliveries()).toEqual([]);
				if (scenario !== "wrong-discovery") expect(inputReads).toBe(0);
				expect(facts).toEqual([]);
			}
		} finally {
			stop.abort();
			native.destroy();
			await connection.drained;
		}
	},
);
