import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import { afterEach, expect, test } from "vitest";

import {
	type PaseoConnectionToolExecution,
	runPaseoConnectionTool,
	servePaseoConnection,
} from "./paseo-connection-tool.js";
import {
	closeStandardMcpFixtures,
	reference,
	standardMcpFixture,
} from "./standard-mcp.fixture.js";
import { StandardMcpClient } from "./standard-mcp-client.js";

afterEach(closeStandardMcpFixtures);

const binding = { ...reference, nativeSessionRef: "native-original" };
const native = { rpcId: 5, arguments: { text: "read brief" } };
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
			await completed;
		}
	}
});
