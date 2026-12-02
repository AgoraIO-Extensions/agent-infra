import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";

let sessionId;
let count = 0;
const controlledCustomAcp = process.env.ACP_TEST_MODE === "custom-acp";
let model = controlledCustomAcp ? "fixture/custom-model" : "provider/model";
let effort = "high";
let finishPrompt;
const configOptions = () => [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: model,
		options:
			process.env.ACP_TEST_MODE === "current-model-only"
				? []
				: process.env.ACP_TEST_MODE === "grouped-models"
					? [
							{
								group: "models",
								name: "Models",
								options: (model === "provider/model"
									? ["provider/model", "provider/other"]
									: ["provider/other"]
								).map((value) => ({ value, name: value })),
							},
						]
					: [
							{
								value: controlledCustomAcp
									? "fixture/custom-model"
									: "provider/model",
								name: controlledCustomAcp
									? "Controlled Custom ACP"
									: "Synthetic model",
							},
						],
	},
	{
		id: "effort",
		name: "Effort",
		category: "thought_level",
		type: "select",
		currentValue: effort,
		options: [{ value: "high", name: "High" }],
	},
];
const connection = new AgentSideConnection(
	() => ({
		initialize: async () => ({
			protocolVersion: 1,
			agentCapabilities:
				process.env.ACP_TEST_MODE === "no-load-session"
					? {}
					: {
							loadSession: true,
							...(process.env.ACP_TEST_MODE === "image-prompt"
								? { promptCapabilities: { image: true } }
								: {}),
						},
		}),
		newSession: async (params) => {
			sessionId = randomUUID();
			await writeFile(
				join(process.cwd(), "session.json"),
				JSON.stringify({
					sessionId,
					count,
					...(controlledCustomAcp ? { peer: "controlled-custom-acp-v1" } : {}),
					...(process.env.ACP_TEST_MODE === "mcp-servers"
						? { mcpServers: params.mcpServers }
						: {}),
				}),
			);
			if (process.env.ACP_TEST_MODE === "available-commands")
				await connection.sessionUpdate({
					sessionId,
					update: {
						sessionUpdate: "available_commands_update",
						availableCommands: [
							{
								name: "research_codebase",
								description: "Research the current repository",
								input: { hint: "topic" },
							},
							{
								name: "compact",
								description: "Compact the current session",
							},
						],
					},
				});
			return { sessionId, configOptions: configOptions() };
		},
		loadSession: async (params) => {
			const saved = JSON.parse(
				await readFile(join(process.cwd(), "session.json"), "utf8"),
			);
			if (params.sessionId !== saved.sessionId)
				throw new Error("Session unavailable");
			({ sessionId, count } = saved);
			return { configOptions: configOptions() };
		},
		setSessionConfigOption: async ({ configId, value }) => {
			if (configId === "model") model = value;
			if (configId === "effort") {
				effort = value;
				if (process.env.ACP_TEST_MODE === "changed-model")
					model = "provider/other";
			}
			return { configOptions: configOptions() };
		},
		prompt: async (params) => {
			// #3225：记录收到的原生 prompt 内容块，供附件清单与 image 块断言。
			if (process.env.ACP_TEST_RECORD_PROMPT === "1")
				await writeFile(
					join(process.cwd(), "prompt.json"),
					JSON.stringify(params.prompt),
				);
			count++;
			if (process.env.ACP_TEST_MODE === "thought-activity") {
				const finished = new Promise((resolve) => {
					finishPrompt = resolve;
				});
				const scenario = params.prompt[0].text;
				await connection.sessionUpdate({
					sessionId: scenario === "foreign" ? "another-session" : sessionId,
					update: {
						sessionUpdate: "agent_thought_chunk",
						content: {
							type: "text",
							text: scenario === "empty" ? "" : "private reasoning",
						},
					},
				});
				// Delivery barrier after the thought. An empty answer is not model progress.
				await connection.sessionUpdate({
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "" },
					},
				});
				return finished;
			}
			if (process.env.ACP_TEST_MODE === "permission-input") {
				const scenario = process.env.ACP_TEST_PERMISSION_SCENARIO;
				const rawInput =
					scenario === "conflicting-input"
						? { pattern: "old" }
						: [
									"announced-input",
									"empty-request",
									"announced-metadata",
								].includes(scenario) ||
								scenario.endsWith("-during-authorization")
							? { pattern: "allowed" }
							: {};
				if (scenario !== "unannounced")
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "catalog-tool",
							title: "grep",
							kind: "search",
							status: "pending",
							rawInput,
						},
					});
				if (scenario === "completed")
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "catalog-tool",
							status: "completed",
						},
					});
				const pendingPermission = connection.requestPermission({
					sessionId:
						scenario === "foreign-session" ? "foreign-session" : sessionId,
					toolCall: {
						toolCallId: "catalog-tool",
						title: "human readable search",
						kind: scenario === "conflicting-kind" ? "execute" : "search",
						...([
							"late-notification",
							"completed-during-wait",
							"reannounced-during-wait",
							"still-empty",
							"empty-request",
						].includes(scenario)
							? { rawInput: {} }
							: scenario === "announced-input"
								? {}
								: scenario.endsWith("announced-metadata")
									? { rawInput: { provider: "synthetic-display-metadata" } }
									: {
											rawInput: {
												pattern:
													scenario === "denied-input" ? "forbidden" : "allowed",
											},
										}),
					},
					options: [
						{ optionId: "allow", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject", name: "Reject once", kind: "reject_once" },
					],
				});
				if (
					[
						"late-notification",
						"completed-during-wait",
						"reannounced-during-wait",
						"late-announced-metadata",
					].includes(scenario)
				) {
					await new Promise((resolve) => setTimeout(resolve, 40));
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate:
								scenario === "reannounced-during-wait"
									? "tool_call"
									: "tool_call_update",
							toolCallId: "catalog-tool",
							...(scenario === "reannounced-during-wait"
								? { title: "grep", kind: "search", status: "pending" }
								: {}),
							...(scenario === "completed-during-wait"
								? { status: "completed" }
								: { rawInput: { pattern: "allowed" } }),
						},
					});
				}
				if (scenario.endsWith("-during-authorization")) {
					const deadline = Date.now() + 2000;
					while (
						!(await readFile(
							join(process.cwd(), "authorization-entered"),
						).catch(() => null))
					) {
						if (Date.now() > deadline)
							throw new Error("AUTHORIZER_NOT_ENTERED");
						await new Promise((resolve) => setTimeout(resolve, 10));
					}
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate:
								scenario === "reannounced-during-authorization"
									? "tool_call"
									: "tool_call_update",
							toolCallId: "catalog-tool",
							title: "grep",
							kind: "search",
							status:
								scenario === "completed-during-authorization"
									? "completed"
									: "pending",
							rawInput: {
								pattern:
									scenario === "conflicting-during-authorization"
										? "forbidden"
										: "allowed",
							},
						},
					});
				}
				const permission = await pendingPermission;
				await writeFile(
					join(process.cwd(), "permission.json"),
					JSON.stringify(permission),
				);
			}
			if (process.env.ACP_TEST_MODE === "interrupted-todo") {
				for (const [toolCallId, status] of [
					["pending-todo", "pending"],
					["running-todo", "in_progress"],
				])
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId,
							title: "todowrite",
							kind: "other",
							status,
						},
					});
			}
			if (process.env.ACP_TEST_MODE === "todo-facts") {
				for (const [toolCallId, status] of [
					["completed-todo", "pending"],
					["failed-todo", "pending"],
					["completed-todo", "in_progress"],
					["completed-todo", "in_progress"],
					["failed-todo", "failed"],
					["completed-todo", "completed"],
					["completed-todo", "completed"],
				])
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate:
								status === "pending" ? "tool_call" : "tool_call_update",
							toolCallId,
							status,
							...(status === "pending"
								? { title: "todowrite", kind: "other" }
								: {}),
							rawInput: { todos: ["private synthetic task"] },
						},
					});
			}
			if (process.env.ACP_TEST_MODE === "catalog-tools") {
				const catalog = [
					["webfetch", "fetch"],
					["glob", "search"],
					["grep", "search"],
					["todowrite", "other"],
					["apply_patch", "edit"],
				];
				for (const [title, kind] of catalog)
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: title,
							title,
							kind,
							status: "in_progress",
						},
					});
				for (const [toolCallId] of catalog.toReversed())
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId,
							status: "completed",
						},
					});
			}
			if (process.env.ACP_TEST_MODE === "interleaved-tools") {
				for (const update of [
					{
						sessionUpdate: "tool_call",
						toolCallId: "shell",
						title: "Shell",
						kind: "execute",
						status: "in_progress",
					},
					{
						sessionUpdate: "tool_call",
						toolCallId: "read",
						title: "Read",
						kind: "read",
						status: "in_progress",
					},
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "shell",
						status: "completed",
					},
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "read",
						status: "completed",
					},
				])
					await connection.sessionUpdate({ sessionId, update });
			}
			if (process.env.ACP_TEST_MODE === "foreign-notifications") {
				for (const update of [
					{
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "foreign-session-canary" },
					},
					{
						sessionUpdate: "tool_call",
						toolCallId: "foreign-tool",
						title: "Foreign tool",
						kind: "read",
						status: "completed",
					},
				])
					await connection.sessionUpdate({
						sessionId: "foreign-session",
						update,
					});
			}
			if (process.env.ACP_TEST_MODE === "malformed") {
				for (const frame of [
					{ private: "synthetic-secret-marker" },
					{ jsonrpc: "2.0", id: "synthetic-secret-marker", result: {} },
					{
						jsonrpc: "2.0",
						method: "session/update",
						params: { private: "synthetic-secret-marker" },
					},
				])
					process.stdout.write(`${JSON.stringify(frame)}\n`);
			}
			const previous = JSON.parse(
				await readFile(join(process.cwd(), "session.json"), "utf8").catch(
					() => "{}",
				),
			);
			await writeFile(
				join(process.cwd(), "session.json"),
				JSON.stringify({ ...previous, sessionId, count }),
			);
			if (process.env.ACP_TEST_MODE === "burst-cancel") {
				const finished = new Promise((resolve) => {
					finishPrompt = resolve;
				});
				let permission;
				await connection.sessionUpdate({
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "burst-prefix|" },
					},
				});
				while (
					!(await readFile(join(process.cwd(), "burst-start")).catch(
						() => null,
					))
				)
					await new Promise((resolve) => setTimeout(resolve, 5));
				const chunks = Number(process.env.ACP_TEST_BURST_CHUNKS ?? 1000);
				for (let index = 0; index < chunks; index++) {
					if (index === Math.floor(chunks / 2)) {
						await connection.sessionUpdate({
							sessionId,
							update: {
								sessionUpdate: "tool_call",
								toolCallId: "burst-boundary",
								title: "Read",
								kind: "read",
								status: "completed",
							},
						});
						await connection.sessionUpdate({
							sessionId,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: {
									type: "text",
									text: "metadata|",
									annotations: { priority: 0.5 },
								},
							},
						});
						permission = connection.requestPermission({
							sessionId,
							toolCall: {
								toolCallId: "burst-boundary",
								title: "Read",
								kind: "read",
							},
							options: [
								{
									optionId: "reject",
									name: "Reject once",
									kind: "reject_once",
								},
							],
						});
					}
					await connection.sessionUpdate({
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: "😀0123456789".repeat(4) },
						},
					});
				}
				await writeFile(join(process.cwd(), "burst-ready"), "ready");
				await writeFile(
					join(process.cwd(), "burst-permission.json"),
					JSON.stringify(await permission),
				);
				return finished;
			}
			await connection.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: controlledCustomAcp
							? `controlled custom ACP result ${count}`
							: `synthetic result ${count}`,
					},
				},
			});
			if (process.env.ACP_TEST_MODE === "result-blocks") {
				// #3226：image 与 resource_link 块，以及回答内的 sandbox: 引用。
				const png = Buffer.from(
					"89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
						"1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
					"hex",
				);
				await mkdir(join(process.cwd(), "out"), { recursive: true });
				await writeFile(join(process.cwd(), "out", "link.png"), png);
				await writeFile(join(process.cwd(), "out", "text-only.png"), png);
				for (const content of [
					{
						type: "image",
						data: png.toString("base64"),
						mimeType: "image/png",
					},
					{
						type: "resource_link",
						uri: pathToFileURL(join(process.cwd(), "out", "link.png")).href,
						name: "link.png",
					},
					{ type: "resource_link", uri: "file:///etc/passwd", name: "passwd" },
					{
						type: "resource_link",
						uri: "https://example.com/remote.png",
						name: "remote",
					},
					{ type: "text", text: " ![only text](sandbox:out/text-only.png)" },
				])
					await connection.sessionUpdate({
						sessionId,
						update: { sessionUpdate: "agent_message_chunk", content },
					});
			}
			if (process.env.ACP_TEST_MODE === "result-file") {
				await connection.sessionUpdate({
					sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "result-file-tool",
						kind: "edit",
						status: "completed",
						content: [
							{
								type: "diff",
								path: join(process.cwd(), "acp-result.txt"),
								newText: "ACP result file",
							},
						],
					},
				});
				await connection.sessionUpdate({
					sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "result-file-tool",
						kind: "edit",
						status: "completed",
						content: [
							{
								type: "diff",
								path: join(process.cwd(), "acp-result.txt"),
								newText: "ACP result file",
							},
						],
					},
				});
				await connection.sessionUpdate({
					sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "result-file-tool",
						kind: "edit",
						status: "completed",
						content: [
							{
								type: "diff",
								path: join(process.cwd(), "acp-result.txt"),
								newText: "ACP result file",
							},
						],
					},
				});
			}
			if (
				[
					"hold",
					"ignore-cancel",
					"delayed-cancel",
					"interrupted-todo",
				].includes(process.env.ACP_TEST_MODE)
			)
				return new Promise((resolve) => {
					finishPrompt = resolve;
				});
			return {
				stopReason:
					process.env.ACP_TEST_MODE === "limit" ? "max_tokens" : "end_turn",
			};
		},
		cancel: async () => {
			if (process.env.ACP_TEST_MODE === "ignore-cancel") return;
			if (process.env.ACP_TEST_MODE === "burst-cancel") {
				await writeFile(join(process.cwd(), "cancel-seen.json"), "true");
				await connection.sessionUpdate({
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "cancel-tail|" },
					},
				});
			}
			if (process.env.ACP_TEST_MODE === "delayed-cancel")
				setTimeout(() => finishPrompt?.({ stopReason: "cancelled" }), 2200);
			else finishPrompt?.({ stopReason: "cancelled" });
		},
	}),
	ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
);

// Exercise native peers that remain alive after their Host closes stdin.
if (process.env.NATIVE_PEER_KEEP_ALIVE === "true") setInterval(() => {}, 1000);
