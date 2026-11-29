import {
	createSdkMcpServer,
	type Options,
	query,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
	claudeCommand,
	claudeNativeFixture,
} from "./claude-native.test-support.js";
import {
	DynamicConnectionRefusalV1,
	dynamicConnectionRefusalsV1,
} from "./dynamic-connection.js";
import {
	closeStandardMcpFixtures,
	standardMcpFixture,
} from "./standard-mcp.fixture.js";

vi.mock(import("@anthropic-ai/claude-agent-sdk"), { spy: true });

afterEach(async () => {
	await closeStandardMcpFixtures();
	vi.clearAllMocks();
});

function currentQuery() {
	const options = vi.mocked(query).mock.calls.at(-1)?.[0].options;
	if (!options) throw new Error("Expected a Claude SDK query");
	return options;
}

function registeredTool(options: Options) {
	const server = options.mcpServers?.connection;
	const registrations = vi.mocked(createSdkMcpServer).mock;
	const index = registrations.results.findIndex(
		(result) => result.value === server,
	);
	const tool = registrations.calls[index]?.[0].tools?.[0];
	if (!server || !tool) throw new Error("Missing registered Connection tool");
	return { tool, name: `mcp__connection__${tool.name}` };
}

async function expectDecision(
	options: Options,
	name: string,
	input: Record<string, unknown>,
	decision: "allow" | "deny",
) {
	const before = options.hooks?.PreToolUse?.[0]?.hooks[0];
	if (!before || !options.canUseTool)
		throw new Error("Missing SDK permissions");
	const signal = new AbortController().signal;
	const useId = "fixture-tool-use";
	const hook = await before(
		{
			hook_event_name: "PreToolUse",
			session_id: "session",
			transcript_path: "",
			cwd: options.cwd ?? "",
			tool_name: name,
			tool_input: input,
			tool_use_id: useId,
		},
		useId,
		{ signal },
	);
	const permission = await options.canUseTool(name, input, {
		signal,
		toolUseID: useId,
		requestId: "request",
	});
	expect([hook, permission]).toMatchObject([
		{ hookSpecificOutput: { permissionDecision: decision } },
		{ behavior: decision },
	]);
}

it("admits only this query's declared Connection tool and records an uninstalled call locally", async () => {
	const f = await claudeNativeFixture();
	try {
		const resolveInput = vi.fn(async () => {
			throw new Error("No installation");
		});
		await f.restart({
			...f.options,
			dynamicConnectionClient: {
				declared: {
					contract: { ref: "fixture", revision: "r1" },
					tools: [
						{
							name: "fixture_read",
							description: "Fixture read",
							inputSchema: { type: "object", properties: {} },
						},
					],
				},
				resolveTarget: async () => {
					throw new DynamicConnectionRefusalV1("authorization_required");
				},
				resolveInput,
			},
		});
		f.hold();
		const command = claudeCommand("uninstalled");
		const first = await f.driver.execute(command);
		const options = currentQuery();
		const { tool, name } = registeredTool(options);
		await expectDecision(options, `mcp__other__${tool.name}`, {}, "deny");
		await expectDecision(options, `${name}_undeclared`, {}, "deny");
		await expectDecision(options, "Read", { file_path: "/etc/passwd" }, "deny");
		await expectDecision(options, name, {}, "allow");
		expect(await tool.handler({}, {})).toMatchObject({
			isError: true,
			content: [
				{
					type: "text",
					text: JSON.stringify(
						dynamicConnectionRefusalsV1.authorization_required,
					),
				},
			],
		});
		expect(
			await f.driver.replayEvents(first.nativeSessionRef, command.executionId),
		).toContainEqual(
			expect.objectContaining({
				type: "tool",
				payload: expect.objectContaining({ name: tool.name, phase: "failed" }),
			}),
		);
		expect(resolveInput).not.toHaveBeenCalled();
		f.release();
		await f.settled(first.nativeSessionRef, command.executionId);
		await expectDecision(options, name, {}, "deny");
		await f.restart();
		f.hold();
		await f.driver.execute(claudeCommand("unconfigured"));
		const next = currentQuery();
		expect(next.mcpServers?.connection).toBeUndefined();
		await expectDecision(next, name, {}, "deny");
	} finally {
		f.release();
		await f.close();
	}
}, 30_000);

it("routes an admitted SDK tool to the protected client and rechecks its installation on every call", async () => {
	const f = await claudeNativeFixture();
	try {
		const remote = await standardMcpFixture();
		let installed = true;
		const resolveInput = vi.fn(async () => {
			if (!installed) throw new Error("Installation revoked");
			return remote.input;
		});
		await f.restart({
			...f.options,
			standardConnectionClient: {
				target: remote.target,
				resolveInput,
				fetch: remote.fetch,
			},
		});
		f.hold();
		await f.driver.execute({ ...claudeCommand("a"), ...remote.input.scope });
		const options = currentQuery();
		const { tool, name } = registeredTool(options);
		const input = { text: "test" };
		await expectDecision(options, name, input, "allow");
		expect(await tool.handler(input, {})).toMatchObject({
			isError: false,
			content: [{ type: "text", text: expect.stringContaining("written") }],
		});
		installed = false;
		resolveInput.mockClear();
		await expectDecision(options, name, input, "allow");
		await expect(tool.handler(input, {})).rejects.toMatchObject({
			code: "CONNECTION_STANDARD_CLIENT_UNAVAILABLE",
		});
		expect(resolveInput).toHaveBeenCalled();
		expect(
			remote.trace.filter((entry) => entry.method === "tools/call"),
		).toHaveLength(1);
	} finally {
		f.release();
		await f.close();
	}
}, 30_000);

it("journals the original Connection response on the corresponding Claude attempt across replay", async () => {
	const f = await claudeNativeFixture();
	try {
		const refs = [
			"call-53d024ae-1d73-4b72-8db9-8af778d93ea5",
			"call-f51f3a97-4e7f-4c94-8ddd-5572401b246b",
			undefined,
			"call-wrong/ref",
		];
		let sent = 0;
		const remote = await standardMcpFixture(
			undefined,
			"execute_action",
			() => ({
				content: [
					{ type: "text", text: "call-930cd757-40b9-436b-8542-e7b832861fff" },
				],
				structuredContent: { status: "COMPLETED", callId: refs[sent++] },
			}),
		);
		await f.restart({
			...f.options,
			standardConnectionClient: {
				target: remote.target,
				resolveInput: async () => remote.input,
				fetch: remote.fetch,
			},
		});
		f.hold();
		const command = { ...claudeCommand("a"), ...remote.input.scope };
		const { nativeSessionRef } = await f.driver.execute(command);
		const { tool } = registeredTool(currentQuery());
		await Promise.all(
			refs.map((_, i) => tool.handler({ text: String(i) }, {})),
		);
		f.release();
		await f.settled(nativeSessionRef, command.executionId);
		await f.restart();
		await f.driver.execute(command);
		const events = await f.driver.replayEvents(
			nativeSessionRef,
			command.executionId,
		);
		const facts = events.flatMap((e) =>
			e.type === "operation" &&
			e.payload.kind === "tool" &&
			e.payload.connection
				? [e.payload]
				: [],
		);
		const terminal = facts.filter((fact) => fact.phase === "completed");
		expect(terminal).toHaveLength(4);
		expect(terminal.map((fact) => fact.connection?.callRef)).toEqual([
			refs[0],
			refs[1],
			undefined,
			undefined,
		]);
		expect(new Set(terminal.map((fact) => fact.attemptRef)).size).toBe(4);
		for (const fact of terminal) {
			expect(fact.connection?.verification).toBe("unverified");
			expect(
				facts
					.filter((entry) => entry.operationRef === fact.operationRef)
					.map((entry) => [
						entry.phase,
						entry.attemptRef,
						entry.rpcRequestId,
						entry.requestDigest,
					]),
			).toEqual(
				["intent", "started", "completed"].map((phase) => [
					phase,
					fact.attemptRef,
					fact.rpcRequestId,
					fact.requestDigest,
				]),
			);
		}
		expect(
			remote.trace.filter((entry) => entry.method === "tools/call"),
		).toHaveLength(4);
	} finally {
		f.release();
		await f.close();
	}
}, 30_000);
