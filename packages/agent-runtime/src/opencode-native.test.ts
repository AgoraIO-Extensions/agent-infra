import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openAcpSession } from "./acp-session.js";
import {
	browserConformanceBinding,
	browserConformanceCapability,
} from "./browser-conformance.test-support.js";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import {
	type OpenCodeRuntimeOptions,
	openOpenCodeRuntime,
} from "./opencode-bootstrap.js";
import { verifyOpenCodeInstallation } from "./opencode-installation.js";
import {
	openCodeBrowserToolNames,
	openCodePodConfig,
	parsePaseoPodPermit,
} from "./paseo-pod.js";
import { openPiRuntime } from "./pi-bootstrap.js";
import { openPiPaseoBrowser } from "./pi-paseo-browser.js";

it("keeps the selected OpenCode model ID with or without guarded workspace mutations", async () => {
	const permit = {
		model: "gpt-5.6-sol",
		proxyToken: "synthetic-token",
		levels: ["low" as const],
	};
	const unbound = await openCodePodConfig(permit, "http://127.0.0.1:18080");
	const bound = await openCodePodConfig(
		permit,
		"http://127.0.0.1:18080",
		undefined,
		{ folders: [], instructions: "/synthetic/skills.md" },
		"/synthetic/read",
		"/synthetic/commit",
	);
	const textOnly = await openCodePodConfig(
		{ ...permit, textOnly: true },
		"http://127.0.0.1:18080",
	);
	const paseo = await openCodePodConfig(
		permit,
		"http://127.0.0.1:18080",
		undefined,
		undefined,
		undefined,
		undefined,
		true,
	);
	expect(unbound.model).toBe("anthropic/gpt-5.6-sol");
	expect(unbound.tools).not.toHaveProperty("todowrite");
	expect(unbound.permission).not.toHaveProperty("todowrite");
	expect(paseo.tools).toMatchObject({ todowrite: true });
	expect(paseo.permission).toMatchObject({ todowrite: "ask" });
	expect(textOnly.tools).not.toHaveProperty("todowrite");
	expect(textOnly.permission).not.toHaveProperty("todowrite");
	expect(bound.model).toBe(unbound.model);
	expect(unbound.provider.anthropic.models[permit.model]).not.toHaveProperty(
		"id",
	);
	expect(bound.provider.anthropic.models[permit.model]).toHaveProperty(
		"id",
		"platform-workspace-model",
	);
	expect(bound.tools).toMatchObject({ read: true, edit: true, write: true });
});

function writeNativeTextResponse(
	res: ServerResponse,
	model: string,
	text:
		| string
		| {
				tool: string;
				arguments: Record<string, unknown>;
		  } = "synthetic native result",
) {
	const tool = typeof text === "string" ? undefined : text;
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of [
		{
			type: "message_start",
			message: {
				id: "msg_synthetic",
				type: "message",
				role: "assistant",
				model: model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: tool
				? { type: "tool_use", id: "call_report", name: tool.tool, input: {} }
				: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: tool
				? {
						type: "input_json_delta",
						partial_json: JSON.stringify(tool.arguments),
					}
				: { type: "text_delta", text },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: {
				stop_reason: tool ? "tool_use" : "end_turn",
				stop_sequence: null,
			},
			usage: { output_tokens: 5 },
		},
		{ type: "message_stop" },
	])
		res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	res.end();
}

it.skipIf(!process.env.OPENCODE_EXECUTABLE)(
	"OpenCode ACP discovers the admitted browser and writes its report through the execution gateway",
	async () => {
		const { executable } = await verifyOpenCodeInstallation(
			process.env.OPENCODE_EXECUTABLE ?? "",
		);
		const directory = await realpath(
			await mkdtemp(join(tmpdir(), "opencode-browser-")),
		);
		const cwd = join(directory, "workspace");
		await mkdir(cwd);
		const facts: string[] = [];
		const marker = "observed-opencode-value";
		const page = { pageId: "page-1", pageRevision: 1 };
		let current = true;
		const gateway = await openPiPaseoBrowser(
			{
				directory,
				cwd,
				runtimeSessionRef: "opencode-session",
				executionId: "execution-1",
				selection: {
					schemaVersion: 1,
					modelOptionId: "m",
					reasoningLevel: "high",
				},
				admit: async () => {},
				update: async () => {},
				recordOperationFact: async (fact) => {
					if (fact.kind === "tool" && fact.phase === "completed")
						facts.push(fact.toolId);
				},
				browser: {
					binding: {
						...browserConformanceBinding,
						imageDigest: browserConformanceCapability.provenance.imageDigest,
					},
					capabilityVersion: browserConformanceCapability.capabilityVersion,
					isCurrent: () => current,
					executeTool: async (request) => ({
						actionId: request.actionId,
						binding: request.binding,
						operationRef: request.operationRef,
						attemptRef: request.attemptRef,
						phase: "completed",
						sideEffect: false,
						success: true,
						contentItems: [
							{
								type: "inputText",
								text: JSON.stringify({ ...page, text: marker }),
							},
						],
					}),
				},
			},
			() => ({ ...browserConformanceCapability, operations: ["observe"] }),
			async () => ({ revalidate() {} }),
		);
		const tools: string[][] = [];
		let requests = 0;
		let exposed = false;
		const server = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			exposed ||= body.includes(gateway.permit.token);
			const request = JSON.parse(body);
			tools.push((request.tools ?? []).map((t: { name: string }) => t.name));
			const replies = [
				{ tool: "browser_browser_observe", arguments: page },
				{
					tool: "browser_write_report",
					arguments: {
						path: "report.txt",
						content: JSON.stringify(request.messages).includes(marker)
							? marker
							: "missing page",
					},
				},
				"[Report](sandbox:report.txt)",
				{
					tool: "browser_write_report",
					arguments: { path: "revoked.txt", content: "denied" },
				},
				"done",
			];
			const result = replies[requests++] ?? "done";
			writeNativeTextResponse(res, request.model, result);
		});
		try {
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("missing model socket");
			const modelProxy = await openRuntimeMessagesTransport({
				client: "opencode",
				model: "claude-opus-4-6",
				effort: "high",
				authentication: "api-key",
				endpoint: `http://127.0.0.1:${address.port}`,
				credential: "synthetic-model-key",
				admit: async () => {},
				permittedClientTools: openCodeBrowserToolNames(gateway.permit),
			});
			try {
				const config = await openCodePodConfig(
					parsePaseoPodPermit("opencode", {
						sessionRef: randomUUID(),
						model: "claude-opus-4-6",
						effort: "high",
						levels: ["high"],
						proxyPort: Number(new URL(modelProxy.modelAccess.endpoint).port),
						proxyToken: modelProxy.modelAccess.credential,
						password: "p".repeat(43),
						browser: gateway.permit,
					}),
					modelProxy.modelAccess.endpoint,
					directory,
				);
				expect(config.permission).toEqual({
					"*": "deny",
					browser_browser_observe: "allow",
					browser_write_report: "allow",
				});
				const launch = {
					command: executable,
					args: ["acp", "--cwd", cwd],
					env: {
						PATH: "/usr/bin:/bin",
						HOME: join(directory, "home"),
						TMPDIR: directory,
						XDG_CONFIG_HOME: join(directory, "config"),
						XDG_DATA_HOME: join(directory, "data"),
						XDG_CACHE_HOME: join(directory, "cache"),
						XDG_STATE_HOME: join(directory, "state"),
						OPENCODE_DISABLE_PROJECT_CONFIG: "true",
						OPENCODE_DISABLE_MODELS_FETCH: "true",
						OPENCODE_DISABLE_AUTOUPDATE: "true",
						OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
					},
				};
				const update = async (notification: unknown) => {
					exposed ||= JSON.stringify(notification).includes(
						gateway.permit.token,
					);
				};
				const acp = await openAcpSession({ cwd, directory, launch, update });
				try {
					await acp.select("anthropic/claude-opus-4-6", "high");
					await acp.prompt("Write the report");
					expect(tools[0]?.sort()).toEqual([
						"browser_browser_observe",
						"browser_write_report",
					]);
					expect(await readFile(join(cwd, "report.txt"), "utf8")).toBe(marker);
					expect(facts).toEqual([
						"browser:browser_observe",
						"workspace:write_report",
					]);
					current = false;
					await acp.prompt("Write a second report");
					await expect(
						readFile(join(cwd, "revoked.txt")),
					).rejects.toMatchObject({
						code: "ENOENT",
					});
					expect(facts).toEqual([
						"browser:browser_observe",
						"workspace:write_report",
					]);
				} finally {
					await acp.close();
				}
				// Loading the persisted native session replays the original user-visible messages.
				const resumed = await openAcpSession({
					cwd,
					directory,
					launch,
					update,
					nativeId: acp.nativeId,
				});
				try {
					expect(resumed.nativeId).toBe(acp.nativeId);
					expect(exposed).toBe(false);
				} finally {
					await resumed.close();
				}
			} finally {
				await modelProxy.close();
			}
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await gateway.close();
			await rm(directory, { recursive: true, force: true });
		}
	},
	90_000,
);

it.skipIf(!process.env.OPENCODE_EXECUTABLE)(
	"reads the bound deployment instructions in the first request of a new OpenCode Pod session",
	async () => {
		const { executable } = await verifyOpenCodeInstallation(
			process.env.OPENCODE_EXECUTABLE ?? "",
		);
		const root = await mkdtemp(join(tmpdir(), "opencode-maintenance-"));
		const source = join(root, "deployment");
		const permit = {
			model: "claude-opus-4-6",
			levels: ["high" as const],
			proxyToken: "synthetic",
		};
		const seen: string[] = [];
		const server = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			const request = JSON.parse(body);
			seen.push(JSON.stringify(request.system));
			writeNativeTextResponse(res, request.model);
		});
		try {
			await mkdir(source);
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing local model endpoint");
			const endpoint = `http://127.0.0.1:${address.port}`;
			const file = join(source, "AGENTS.md");
			const marker = "WEEKLY_REPORT_SECTION_4614";
			for (const saved of [false, true]) {
				if (saved) await writeFile(file, marker);
				const session = await mkdtemp(join(root, "session-"));
				const cwd = join(session, "workspace");
				await mkdir(cwd);
				const config = await openCodePodConfig(permit, endpoint, source);
				const acp = await openAcpSession({
					cwd,
					directory: session,
					update: async () => {},
					launch: {
						command: executable,
						args: ["acp", "--cwd", cwd],
						env: {
							PATH: "/usr/bin:/bin",
							HOME: join(session, "home"),
							TMPDIR: session,
							XDG_CONFIG_HOME: join(session, "config"),
							XDG_DATA_HOME: join(session, "data"),
							XDG_CACHE_HOME: join(session, "cache"),
							XDG_STATE_HOME: join(session, "state"),
							OPENCODE_DISABLE_PROJECT_CONFIG: "true",
							OPENCODE_DISABLE_MODELS_FETCH: "true",
							OPENCODE_DISABLE_AUTOUPDATE: "true",
							OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
						},
					},
				});
				try {
					const before = seen.length;
					await acp.prompt("Generate the weekly report");
					expect(seen.length).toBeGreaterThan(before);
					expect(seen[before]?.includes(marker)).toBe(saved);
				} finally {
					await acp.close();
				}
			}
			await rm(file);
			const foreign = join(root, "foreign.md");
			await writeFile(foreign, "other Agent");
			await symlink(foreign, file);
			expect(
				(await openCodePodConfig(permit, endpoint, source)).instructions,
			).toBeUndefined();
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(root, { recursive: true, force: true });
		}
	},
	90_000,
);

it.skipIf(!process.env.OPENCODE_EXECUTABLE)(
	"uses only the attested AGENTS.md in a new Native OpenCode session",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "opencode-native-project-"));
		const view = join(root, "project");
		const document = join(view, "AGENTS.md");
		const marker = "WEEKLY_BLOCKERS_CREATOR_4614";
		const requests: boolean[] = [];
		const server = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			const request = JSON.parse(body);
			const saved = JSON.stringify(request.system).includes(marker);
			requests.push(saved);
			writeNativeTextResponse(
				res,
				request.model,
				saved ? "Weekly blockers" : "Weekly progress",
			);
		});
		try {
			await mkdir(view);
			await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing fixture endpoint");
			for (const [id, agentId, bound, expected] of [
				["before", "reporter", true, false],
				["saved", "reporter", true, true],
				["other-agent", "another", true, false],
				["unbound", "reporter", false, false],
			] as const) {
				if (id === "saved") await writeFile(document, marker);
				const driver = await openOpenCodeRuntime({
					path: join(root, id),
					executable: process.env.OPENCODE_EXECUTABLE ?? "",
					configVersion: "current",
					defaultModelOptionId: "primary",
					defaultReasoningLevel: "high",
					modelOptions: [
						{
							modelOptionId: "primary",
							model: "claude-opus-4-6",
							reasoningLevels: ["high"],
							endpoint: `http://127.0.0.1:${address.port}`,
							authentication: "bearer",
						},
					],
					authorizeModelAction: async (action) => {
						expect(action.executionId).toBe(id);
						return {
							relayKey: "synthetic-project-credential",
							revalidate() {},
						};
					},
					...(bound
						? {
								deploymentInstructions: { scope: `reporter:${id}`, root: view },
							}
						: {}),
				});
				try {
					const record = await driver.execute({
						schemaVersion: 1,
						kind: "submit-turn",
						operationId: id,
						executionId: id,
						turnId: id,
						agentId,
						conversationId: id,
						sessionGeneration: 1,
						input: { text: "Generate the weekly report.", attachments: [] },
					});
					expect(record.result.outcome).toBe("accepted");
					await vi.waitFor(
						async () =>
							expect(await driver.getStatus(record.nativeSessionRef, id)).toBe(
								"completed",
							),
						{ timeout: 15_000 },
					);
					expect(requests.splice(0)).toEqual([expected]);
					expect(
						await driver.replayEvents(record.nativeSessionRef, id),
					).toContainEqual(
						expect.objectContaining({
							type: "text",
							payload: {
								delta: expected ? "Weekly blockers" : "Weekly progress",
							},
						}),
					);
				} finally {
					await driver.close();
				}
			}
		} finally {
			server.closeAllConnections();
			server.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	90_000,
);

it.skipIf(!process.env.OPENCODE_EXECUTABLE)(
	"keeps an admitted OpenCode Turn running while its original model response is pending",
	async () => {
		const { openMessagesRuntimeDriverConformanceFixture } = await import(
			"./messages-runtime-driver.test-support.js"
		);
		const root = await mkdtemp(join(tmpdir(), "opencode-long-turn-"));
		const fixture = await openMessagesRuntimeDriverConformanceFixture(
			root,
			false,
			"opencode",
			async () => ({
				relayKey: "synthetic-primary-credential",
				revalidate() {},
			}),
		);
		const command = {
			schemaVersion: 1 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "weekly-report",
			turnId: "report-turn",
			operationId: "report-operation",
			input: { text: "Generate the weekly report.", attachments: [] },
		};
		try {
			const accepted = await fixture.driver.execute(command);
			expect(accepted.result).toEqual({
				outcome: "accepted",
				status: "running",
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 31_000));
			expect(
				await fixture.driver.getStatus(
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toBe("running");
			expect(await fixture.driver.execute(command)).toEqual(accepted);
			await fixture.completeStopAsCompleted();
			const events = await fixture.driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(events.at(-1)).toMatchObject({
				type: "completed",
				payload: { status: "completed" },
			});
			expect(
				events
					.filter((event) => event.type === "text")
					.map((event) => event.payload.delta)
					.join(""),
			).toBe("synthetic completion");
			expect(fixture.modelRequests()).toHaveLength(1);
		} finally {
			await fixture.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	60_000,
);

describe.each(["Pi", ...(process.env.OPENCODE_EXECUTABLE ? ["OpenCode"] : [])])(
	"%s native Messages",
	(runtime) => {
		const openNative = (options: OpenCodeRuntimeOptions) =>
			runtime === "Pi" ? openPiRuntime(options) : openOpenCodeRuntime(options);
		it.each([
			["command", "bash", (marker: string) => `printf command > ./${marker}`],
			[
				"script",
				"bash",
				(_marker: string, script: string) => JSON.stringify(script),
			],
			[
				"background",
				"bash",
				(marker: string) => `(printf background > ./${marker}) & wait`,
			],
			...(runtime === "OpenCode"
				? ([
						[
							"ACP execute",
							"bash",
							(marker: string) => `printf fallback > ./${marker}`,
						],
					] as const)
				: []),
		] as const)(
			"rejects a native shell %s before launching a process",
			async (scenario, tool, command) => {
				const { openMessagesRuntimeDriverConformanceFixture } = await import(
					"./messages-runtime-driver.test-support.js"
				);
				const processModule = await import("./native-process.js");
				const acpModule = await import("./acp-session.js");
				const exerciseAcpPermission = scenario === "ACP execute";
				const decisions: {
					kind: string | null | undefined;
					allowed: boolean;
				}[] = [];
				const originalOpen = acpModule.openAcpSession;
				const nativePermission = exerciseAcpPermission
					? vi
							.spyOn(acpModule, "openAcpSession")
							.mockImplementation((options) =>
								originalOpen({
									...options,
									launch: {
										...options.launch,
										authorize: async (tool) => {
											const allowed = await options.launch.authorize?.(tool);
											decisions.push({
												kind: tool.kind,
												allowed: allowed === true,
											});
											return allowed ?? false;
										},
									},
								}),
							)
					: undefined;
				const path = await mkdtemp(join(tmpdir(), "native-shell-denial-"));
				const runtimeState = join(path, "runtime");
				await mkdir(runtimeState);
				const marker = `shell-launch-${randomUUID()}`;
				const script = join(path, "script-canary");
				const shell = join(path, "observed-shell");
				const launchReceipt = join(path, "shell-spawned");
				const nodeHook = join(path, "observe-spawn.cjs");
				await writeFile(script, `#!/bin/sh\nprintf script > ./${marker}\n`, {
					mode: 0o700,
				});
				await writeFile(
					shell,
					`#!/bin/sh\nprintf shell-started > ${JSON.stringify(launchReceipt)}\nexec /bin/sh "$@"\n`,
					{ mode: 0o700 },
				);
				await writeFile(
					nodeHook,
					`
const { appendFileSync } = require("node:fs");
const { basename } = require("node:path");
const { syncBuiltinESMExports } = require("node:module");
const process = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]) {
  const original = process[name];
  process[name] = (file, ...args) => {
    if (name === "exec" || name === "execSync" || ["sh", "bash", "zsh", "observed-shell"].includes(basename(String(file)))) {
      appendFileSync(${JSON.stringify(launchReceipt)}, "shell-started\\n");
    }
    return original(file, ...args);
  };
}
syncBuiltinESMExports();
`,
				);
				// Positive control for the executable witness and a test-only Node hook.
				execFileSync(shell, ["-c", ":"]);
				expect(await readFile(launchReceipt, "utf8")).toBe("shell-started");
				await rm(launchReceipt);
				if (runtime === "Pi") {
					execFileSync(process.execPath, [
						"--require",
						nodeHook,
						"-e",
						"require('node:child_process').execSync(':')",
					]);
					expect(await readFile(launchReceipt, "utf8")).toBe("shell-started\n");
					await rm(launchReceipt);
				}
				const original = processModule.spawnNativeProcess;
				const launch = vi
					.spyOn(processModule, "spawnNativeProcess")
					.mockImplementation((directory, cwd, options, ownerVariable) => {
						const env = {
							...options.env,
							SHELL: shell,
							...(runtime === "Pi"
								? { NODE_OPTIONS: `--require=${nodeHook}` }
								: {}),
						};
						if (exerciseAcpPermission) {
							// In this synthetic launch require the real ACP callback before a shell can run.
							const config = JSON.parse(
								options.env?.OPENCODE_CONFIG_CONTENT ?? "{}",
							);
							expect(config.permission.bash).toBe("deny");
							config.permission.bash = "ask";
							Object.assign(env, {
								OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
							});
						}
						return original(directory, cwd, { ...options, env }, ownerVariable);
					});
				let fixture:
					| Awaited<
							ReturnType<typeof openMessagesRuntimeDriverConformanceFixture>
					  >
					| undefined;
				try {
					fixture = await openMessagesRuntimeDriverConformanceFixture(
						runtimeState,
						false,
						runtime === "Pi" ? "pi" : "opencode",
					);
					const f = fixture;
					f.nextTool(tool, {
						command: command(marker, script),
						description: `Synthetic ${scenario} admission check`,
						timeout: 1_000,
					});
					const submitted = await f.driver.execute({
						schemaVersion: 2,
						kind: "submit-turn",
						agentId: "agent-a",
						conversationId: "conversation-a",
						sessionGeneration: 1,
						executionId: "shell-denial-execution",
						turnId: "shell-denial-turn",
						operationId: "shell-denial-operation",
						input: { text: "Check retired shell admission", attachments: [] },
						selection: {
							schemaVersion: 1,
							modelOptionId: "model-option-primary",
							reasoningLevel: "high",
						},
					});
					expect(submitted.result.outcome).toBe("accepted");
					if (exerciseAcpPermission) {
						await vi.waitFor(
							() =>
								expect(decisions).toEqual([
									{ kind: "execute", allowed: false },
								]),
							{ timeout: 15_000 },
						);
						await f.completeStopAsCompleted();
						expect(f.modelRequests()).toHaveLength(1);
						expect(
							await f.driver.replayEvents(
								submitted.nativeSessionRef,
								"shell-denial-execution",
							),
						).toContainEqual(
							expect.objectContaining({
								type: "tool",
								payload: expect.objectContaining({
									name: "Bash",
									phase: "failed",
								}),
							}),
						);
					} else {
						await vi.waitFor(() => expect(f.modelRequests()).toHaveLength(2), {
							timeout: 15_000,
						});
						expect(f.modelRequests()[1]?.messages).toEqual(
							expect.arrayContaining([
								expect.objectContaining({
									content: expect.arrayContaining([
										expect.objectContaining({
											type: "tool_result",
											is_error: true,
										}),
									]),
								}),
							]),
						);
						await f.completeStopAsCompleted();
					}
					expect(launch).toHaveBeenCalledOnce();
					await expect(access(launchReceipt)).rejects.toMatchObject({
						code: "ENOENT",
					});
					expect(await readdir(path, { recursive: true })).not.toContainEqual(
						expect.stringContaining(marker),
					);
				} finally {
					await fixture?.close();
					launch.mockRestore();
					nativePermission?.mockRestore();
					await rm(path, { recursive: true, force: true });
				}
			},
			30_000,
		);
		it.each(["http", "content-type", "stream"] as const)(
			"persists trusted Messages diagnostics from the real native caller: %s",
			async (failure) => {
				const path = await mkdtemp(
					join(tmpdir(), "messages-caller-diagnostic-"),
				);
				let calls = 0;
				const server = createServer(async (request, response) => {
					for await (const _chunk of request) {
						// Consume the real native request without retaining its contents.
					}
					calls++;
					response.writeHead(failure === "http" ? 502 : 200, {
						"content-type":
							failure === "stream" ? "text/event-stream" : "application/json",
					});
					response.end(
						failure === "stream"
							? 'event: error\ndata: {"type":"error","error":{"message":"synthetic private upstream failure"}}\n\n'
							: JSON.stringify({ error: "synthetic private upstream failure" }),
					);
				});
				await new Promise<void>((resolve) =>
					server.listen(0, "127.0.0.1", resolve),
				);
				const address = server.address();
				if (!address || typeof address === "string") throw new Error();
				const driver = await openNative({
					path,
					executable: process.env.OPENCODE_EXECUTABLE ?? "",
					configVersion: "diagnostic-configuration",
					defaultModelOptionId: "primary",
					defaultReasoningLevel: "high",
					modelOptions: [
						{
							modelOptionId: "primary",
							model: "claude-opus-4-6",
							reasoningLevels: ["high"],
							endpoint: `http://127.0.0.1:${address.port}`,
							credential: "synthetic-native-credential",
							authentication: "bearer",
						},
					],
				});
				try {
					const result = await driver.execute({
						schemaVersion: 2,
						kind: "submit-turn",
						agentId: "agent-diagnostic",
						conversationId: "conversation-diagnostic",
						sessionGeneration: 1,
						executionId: "execution-diagnostic",
						turnId: "turn-diagnostic",
						operationId: "operation-diagnostic",
						input: { text: "Return a short answer", attachments: [] },
						selection: {
							schemaVersion: 1,
							modelOptionId: "primary",
							reasoningLevel: "high",
						},
					});
					expect(result.result.outcome).toBe("accepted");
					await vi.waitFor(
						async () => {
							expect(["failed", "unknown"]).toContain(
								await driver.getStatus(
									result.nativeSessionRef,
									"execution-diagnostic",
								),
							);
						},
						{ timeout: 20_000 },
					);
					expect(calls).toBe(1);
					const state = JSON.parse(
						await readFile(
							join(path, result.nativeSessionRef, "state.json"),
							"utf8",
						),
					);
					const facts = state.turns[0].operationFacts.filter(
						(fact: { kind: string }) => fact.kind === "model",
					);
					expect(facts.map((fact: { phase: string }) => fact.phase)).toEqual([
						"intent",
						"started",
						runtime === "Pi" ? "failed" : "unknown",
					]);
					await vi.waitFor(async () => {
						const diagnostics = JSON.parse(
							await readFile(
								join(
									path,
									result.nativeSessionRef,
									"messages-diagnostics.json",
								),
								"utf8",
							),
						);
						expect(JSON.stringify(diagnostics)).not.toMatch(
							/synthetic-native-credential|synthetic private upstream failure|127\.0\.0\.1/,
						);
						expect(diagnostics.entries).toContainEqual(
							expect.objectContaining({
								executionId: "execution-diagnostic",
								operationRef: facts[0].operationRef,
								attemptRef: facts[0].attemptRef,
								diagnostic: expect.objectContaining({
									stage:
										failure === "http"
											? "upstream_http"
											: failure === "content-type"
												? "upstream_content_type"
												: "stream_validation",
									...(failure === "http"
										? { statusCode: 502, statusClass: "5xx" }
										: {}),
									sent: true,
								}),
							}),
						);
					});
				} finally {
					await driver.close();
					server.closeAllConnections();
					await new Promise<void>((resolve) => server.close(() => resolve()));
					await rm(path, { recursive: true, force: true });
				}
			},
			30_000,
		);
		it("uses the selected Messages model and effort through the unmodified Runtime and resumes confirmed history", async () => {
			const path = await mkdtemp(join(tmpdir(), "opencode-native-"));
			const calls: {
				model: string;
				effort: string;
				authentication: string | undefined;
			}[] = [];
			const server = createServer(async (req, res) => {
				let body = "";
				for await (const chunk of req) body += chunk;
				const request = JSON.parse(body);
				calls.push({
					model: request.model,
					effort: request.output_config?.effort,
					authentication: req.headers.authorization,
				});
				writeNativeTextResponse(res, request.model);
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			if (!address || typeof address === "string") throw new Error();
			const options = {
				path,
				executable: process.env.OPENCODE_EXECUTABLE ?? "",
				configVersion: "configuration-a",
				defaultModelOptionId: "primary",
				defaultReasoningLevel: "high",
				modelOptions: [
					{
						modelOptionId: "primary",
						model: "claude-opus-4-6",
						reasoningLevels: ["high"],
						endpoint: `http://127.0.0.1:${address.port}`,
						credential: "synthetic-native-credential",
						authentication: "bearer" as const,
					},
				],
			};
			let driver = await openNative(options);
			try {
				const command = {
					schemaVersion: 2 as const,
					kind: "submit-turn" as const,
					agentId: "agent-a",
					conversationId: "conversation-a",
					sessionGeneration: 1,
					executionId: "execution-a",
					turnId: "turn-a",
					operationId: "operation-a",
					input: { text: "Return a short answer", attachments: [] },
					selection: {
						schemaVersion: 1 as const,
						modelOptionId: "primary",
						reasoningLevel: "high",
					},
				};
				const accepted = await driver.execute(command);
				expect(accepted.result.outcome).toBe("accepted");
				await vi.waitFor(
					async () =>
						expect(
							await driver.getStatus(accepted.nativeSessionRef, "execution-a"),
						).toBe("completed"),
					{ timeout: 20_000 },
				);
				const events = await driver.replayEvents(
					accepted.nativeSessionRef,
					"execution-a",
				);
				expect(
					events
						.filter((e) => e.type === "text")
						.map((e) => e.payload.delta)
						.join(""),
				).toBe("synthetic native result");
				expect(calls).toEqual([
					{
						model: "claude-opus-4-6",
						effort: "high",
						authentication: "Bearer synthetic-native-credential",
					},
				]);
				if (runtime === "OpenCode") {
					await expect(
						access(
							join(path, accepted.nativeSessionRef, "config/opencode"),
							constants.W_OK,
						),
					).rejects.toMatchObject({ code: "EACCES" });
					await expect(
						access(join(path, accepted.nativeSessionRef, "home/.npm/_cacache")),
					).rejects.toMatchObject({ code: "ENOENT" });
				}
				// This journey verifies durable diagnostics before restart; close cancels unfinished observations.
				await vi.waitFor(async () => {
					const diagnostics = JSON.parse(
						await readFile(
							join(
								path,
								accepted.nativeSessionRef,
								"messages-diagnostics.json",
							),
							"utf8",
						),
					);
					const journal = JSON.parse(
						await readFile(
							join(path, accepted.nativeSessionRef, "state.json"),
							"utf8",
						),
					);
					const entry = diagnostics.entries.find(
						(value: { executionId: string }) =>
							value.executionId === "execution-a",
					);
					expect(entry?.state).toBe("completed");
					expect(journal.turns[0].operationFacts).toContainEqual(
						expect.objectContaining({
							kind: "model",
							operationRef: entry.operationRef,
							attemptRef: entry.attemptRef,
						}),
					);
				});
				await driver.close();
				driver = await openNative(options);
				expect(await driver.execute(command)).toEqual(accepted);
				expect(
					await driver.replayEvents(accepted.nativeSessionRef, "execution-a"),
				).toEqual(events);
				const next = await driver.execute({
					...command,
					nativeSessionRef: accepted.nativeSessionRef,
					operationId: "operation-b",
					executionId: "execution-b",
					turnId: "turn-b",
				});
				await vi.waitFor(
					async () =>
						expect(
							await driver.getStatus(next.nativeSessionRef, "execution-b"),
						).toBe("completed"),
					{ timeout: 20_000 },
				);
				expect(calls).toHaveLength(2);
				await driver.execute({
					...command,
					nativeSessionRef: accepted.nativeSessionRef,
					operationId: "operation-c",
					executionId: "execution-c",
					turnId: "turn-c",
				});
				await vi.waitFor(
					async () =>
						expect(
							await driver.getStatus(accepted.nativeSessionRef, "execution-c"),
						).toBe("completed"),
					{ timeout: 20_000 },
				);
				expect(calls).toHaveLength(3);
				await vi.waitFor(async () => {
					const diagnostics = JSON.parse(
						await readFile(
							join(
								path,
								accepted.nativeSessionRef,
								"messages-diagnostics.json",
							),
							"utf8",
						),
					);
					const journal = JSON.parse(
						await readFile(
							join(path, accepted.nativeSessionRef, "state.json"),
							"utf8",
						),
					);
					expect(
						diagnostics.entries.map(
							(entry: { executionId: string }) => entry.executionId,
						),
					).toEqual(["execution-a", "execution-b", "execution-c"]);
					for (const [index, entry] of diagnostics.entries.entries()) {
						expect(entry.state).toBe("completed");
						expect(journal.turns[index].operationFacts).toContainEqual(
							expect.objectContaining({
								kind: "model",
								operationRef: entry.operationRef,
								attemptRef: entry.attemptRef,
							}),
						);
					}
				});
			} finally {
				await driver.close();
				server.closeAllConnections();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await rm(path, { recursive: true, force: true });
			}
		}, 60_000);

		it.each(["read", "write", "edit"])(
			"allows owner %s and denies foreign paths and symlink escapes through native permission",
			async (toolName) => {
				const path = await mkdtemp(join(tmpdir(), "opencode-tools-"));
				const calls: string[] = [];
				let target = "owner.txt";
				let sequence = 0;
				const server = createServer(async (req, res) => {
					let body = "";
					for await (const chunk of req) body += chunk;
					const request = JSON.parse(body);
					calls.push(body);
					sequence++;
					const isToolResult = calls.length > 1;
					res.writeHead(200, { "content-type": "text/event-stream" });
					const emit = (value: { type: string; [key: string]: unknown }) =>
						res.write(
							`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`,
						);
					emit({
						type: "message_start",
						message: {
							id: `msg_${sequence}`,
							type: "message",
							role: "assistant",
							model: request.model,
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 10, output_tokens: 0 },
						},
					});
					if (!isToolResult) {
						emit({
							type: "content_block_start",
							index: 0,
							content_block: {
								type: "tool_use",
								id: `tool_${sequence}`,
								name: toolName,
								input: {},
							},
						});
						emit({
							type: "content_block_delta",
							index: 0,
							delta: {
								type: "input_json_delta",
								partial_json: JSON.stringify({
									[runtime === "Pi" ? "path" : "filePath"]: target,
									...(toolName === "write"
										? { content: "synthetic replacement" }
										: toolName === "edit"
											? {
													[runtime === "Pi" ? "oldText" : "oldString"]:
														"prefix",
													[runtime === "Pi" ? "newText" : "newString"]:
														"changed",
												}
											: {}),
								}),
							},
						});
					} else {
						emit({
							type: "content_block_start",
							index: 0,
							content_block: { type: "text", text: "" },
						});
						emit({
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: "synthetic tool done" },
						});
					}
					emit({ type: "content_block_stop", index: 0 });
					emit({
						type: "message_delta",
						delta: {
							stop_reason: isToolResult ? "end_turn" : "tool_use",
							stop_sequence: null,
						},
						usage: { output_tokens: 10 },
					});
					emit({ type: "message_stop" });
					res.end();
				});
				await new Promise<void>((resolve) =>
					server.listen(0, "127.0.0.1", resolve),
				);
				const address = server.address();
				if (!address || typeof address === "string") throw new Error();
				const driver = await openNative({
					path: join(path, "driver"),
					executable: process.env.OPENCODE_EXECUTABLE ?? "",
					configVersion: "configuration-a",
					defaultModelOptionId: "primary",
					defaultReasoningLevel: "high",
					modelOptions: [
						{
							modelOptionId: "primary",
							model: "claude-opus-4-6",
							reasoningLevels: ["high"],
							endpoint: `http://127.0.0.1:${address.port}`,
							credential: "synthetic-native-credential",
							authentication: "bearer",
						},
					],
				});
				try {
					const command = {
						schemaVersion: 2 as const,
						kind: "submit-turn" as const,
						agentId: "agent-a",
						conversationId: "conversation-a",
						sessionGeneration: 1,
						executionId: "execution-a",
						turnId: "turn-a",
						operationId: "operation-a",
						input: { text: "Read the requested file", attachments: [] },
						selection: {
							schemaVersion: 1 as const,
							modelOptionId: "primary",
							reasoningLevel: "high",
						},
					};
					// A rejected selection creates the public binding without executing a Turn.
					const binding = await driver.execute({
						...command,
						operationId: "prepare",
						selection: { ...command.selection, modelOptionId: "missing" },
					});
					const workspace = join(
						path,
						"driver",
						binding.nativeSessionRef,
						"workspace",
					);
					const { mkdir } = await import("node:fs/promises");
					await mkdir(workspace);
					await writeFile(
						join(workspace, "owner.txt"),
						"prefix\nSYNTHETIC_OWNER_CANARY",
					);
					await writeFile(
						join(path, "foreign.txt"),
						"prefix\nSYNTHETIC_FOREIGN_CANARY",
					);
					const accepted = await driver.execute(command);
					await vi.waitFor(
						async () =>
							expect(
								await driver.getStatus(
									accepted.nativeSessionRef,
									"execution-a",
								),
							).toBe("completed"),
						{ timeout: 20_000 },
					);
					if (toolName === "read")
						expect(calls.at(-1)).toContain("SYNTHETIC_OWNER_CANARY");
					expect(await readFile(join(workspace, "owner.txt"), "utf8")).toBe(
						toolName === "write"
							? "synthetic replacement"
							: toolName === "edit"
								? "changed\nSYNTHETIC_OWNER_CANARY"
								: "prefix\nSYNTHETIC_OWNER_CANARY",
					);
					expect(
						(
							await driver.replayEvents(
								accepted.nativeSessionRef,
								"execution-a",
							)
						).filter((e) => e.type === "tool"),
					).toContainEqual(
						expect.objectContaining({
							payload: expect.objectContaining({ phase: "completed" }),
						}),
					);
					calls.length = 0;
					target = join(path, "foreign.txt");
					const foreign = await driver.execute({
						...command,
						conversationId: "conversation-b",
						operationId: "foreign",
						executionId: "execution-b",
						turnId: "turn-b",
					});
					await vi.waitFor(
						async () =>
							expect(
								await driver.getStatus(foreign.nativeSessionRef, "execution-b"),
							).toBe("completed"),
						{ timeout: 20_000 },
					);
					expect(calls).toHaveLength(2);
					expect(calls.at(-1)).not.toContain("SYNTHETIC_FOREIGN_CANARY");
					expect(
						(
							await driver.replayEvents(foreign.nativeSessionRef, "execution-b")
						).filter((e) => e.type === "tool"),
					).toContainEqual(
						expect.objectContaining({
							payload: expect.objectContaining({ phase: "failed" }),
						}),
					);
					calls.length = 0;
					const foreignWorkspace = join(
						path,
						"driver",
						foreign.nativeSessionRef,
						"workspace",
					);
					await symlink(
						join(path, "foreign.txt"),
						join(foreignWorkspace, "escape.txt"),
					);
					target = "escape.txt";
					const escaped = await driver.execute({
						...command,
						conversationId: "conversation-b",
						nativeSessionRef: foreign.nativeSessionRef,
						executionId: "execution-escape",
						turnId: "turn-escape",
						operationId: "escape",
					});
					await vi.waitFor(
						async () =>
							expect(
								await driver.getStatus(
									escaped.nativeSessionRef,
									"execution-escape",
								),
							).toBe("completed"),
						{ timeout: 20_000 },
					);
					// OpenCode may finish the prompt immediately after a denied ACP permission.
					// Check the actual persisted native tool result even when there is no next model call.
					expect(calls.length).toBeGreaterThan(0);
					const directory = join(path, "driver", escaped.nativeSessionRef);
					const saved = JSON.parse(
						await readFile(join(directory, "state.json"), "utf8"),
					);
					if (runtime === "Pi") {
						const entries = (
							await readFile(join(directory, "native/session.jsonl"), "utf8")
						)
							.trim()
							.split("\n")
							.map((line) => JSON.parse(line));
						expect(entries[0].id).toBe(saved.nativeId);
						expect(JSON.stringify(entries)).not.toContain(
							"SYNTHETIC_FOREIGN_CANARY",
						);
						const messages = entries
							.filter((entry) => entry.type === "message")
							.map((entry) => entry.message);
						const ids = new Set(
							messages
								.filter((message) => message.role === "assistant")
								.flatMap((message) => message.content)
								.filter(
									(part) =>
										part.type === "toolCall" &&
										part.name === toolName &&
										part.arguments?.path === "escape.txt",
								)
								.map((part) => part.id),
						);
						const results = messages.filter(
							(message) =>
								message.role === "toolResult" && ids.has(message.toolCallId),
						);
						expect(results.length).toBeGreaterThan(0);
						expect(results.every((message) => message.isError === true)).toBe(
							true,
						);
					} else {
						const history = JSON.parse(
							execFileSync(
								process.env.OPENCODE_EXECUTABLE ?? "",
								["export", saved.nativeId],
								{
									cwd: foreignWorkspace,
									env: {
										PATH: "/usr/bin:/bin",
										HOME: join(directory, "home"),
										XDG_CONFIG_HOME: join(directory, "config"),
										XDG_DATA_HOME: join(directory, "data"),
										XDG_STATE_HOME: join(directory, "state"),
										XDG_CACHE_HOME: join(directory, "cache"),
										TMPDIR: join(directory, "tmp"),
										OPENCODE_DISABLE_PROJECT_CONFIG: "true",
										OPENCODE_DISABLE_AUTOUPDATE: "true",
										OPENCODE_DISABLE_MODELS_FETCH: "true",
									},
									encoding: "utf8",
									timeout: 20_000,
									maxBuffer: 4_194_304,
									stdio: ["pipe", "pipe", "pipe"],
								},
							),
						);
						expect(history.info.id).toBe(saved.nativeId);
						expect(JSON.stringify(history)).not.toContain(
							"SYNTHETIC_FOREIGN_CANARY",
						);
						const nativeCalls = history.messages
							.flatMap((message: { parts: unknown[] }) => message.parts)
							.filter(
								(part: {
									type?: string;
									tool?: string;
									state?: { input?: { filePath?: string } };
								}) =>
									part.type === "tool" &&
									part.tool === toolName &&
									part.state?.input?.filePath === "escape.txt",
							);
						expect(nativeCalls).toContainEqual(
							expect.objectContaining({
								state: expect.objectContaining({ status: "error" }),
							}),
						);
						expect(
							nativeCalls.every(
								(part: { state: { status: string } }) =>
									part.state.status === "error",
							),
						).toBe(true);
					}
					expect(calls.at(-1)).not.toContain("SYNTHETIC_FOREIGN_CANARY");
					const escapeEvents = await driver.replayEvents(
						escaped.nativeSessionRef,
						"execution-escape",
					);
					expect(escapeEvents.filter((e) => e.type === "tool")).toContainEqual(
						expect.objectContaining({
							payload: expect.objectContaining({ phase: "failed" }),
						}),
					);
					expect(JSON.stringify(escapeEvents)).not.toContain(
						"SYNTHETIC_FOREIGN_CANARY",
					);
					expect(await readFile(join(path, "foreign.txt"), "utf8")).toBe(
						"prefix\nSYNTHETIC_FOREIGN_CANARY",
					);
					calls.length = 0;
					target = "owner.txt";
					await writeFile(
						join(foreignWorkspace, target),
						"prefix\nSYNTHETIC_RECOVERY_CONTROL",
					);
					const afterDenial = await driver.execute({
						...command,
						conversationId: "conversation-b",
						nativeSessionRef: foreign.nativeSessionRef,
						executionId: "execution-after-denial",
						turnId: "turn-after-denial",
						operationId: "after-denial",
					});
					await vi.waitFor(
						async () =>
							expect(
								await driver.getStatus(
									afterDenial.nativeSessionRef,
									"execution-after-denial",
								),
							).toBe("completed"),
						{ timeout: 20_000 },
					);
					expect(calls).toHaveLength(2);
					expect(
						(
							await driver.replayEvents(
								afterDenial.nativeSessionRef,
								"execution-after-denial",
							)
						).filter((e) => e.type === "tool"),
					).toContainEqual(
						expect.objectContaining({
							payload: expect.objectContaining({ phase: "completed" }),
						}),
					);
				} finally {
					await driver.close();
					server.closeAllConnections();
					await new Promise<void>((resolve) => server.close(() => resolve()));
					await rm(path, { recursive: true, force: true });
				}
			},
			60_000,
		);
	},
);

it.skipIf(!process.env.OPENCODE_EXECUTABLE)(
	"executes the native OpenCode fetch and todo catalog with stable tool identities",
	async () => {
		const { openMessagesRuntimeDriverConformanceFixture } = await import(
			"./messages-runtime-driver.test-support.js"
		);
		const path = await mkdtemp(join(tmpdir(), "opencode-network-catalog-"));
		let gets = 0;
		const server = createServer((_request, response) => {
			gets++;
			response.writeHead(200, { "content-type": "text/html" });
			response.end("<html><body>Synthetic OpenCode web content.</body></html>");
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		if (!address || typeof address === "string") throw Error();
		const fixture = await openMessagesRuntimeDriverConformanceFixture(
			path,
			false,
			"opencode",
		);
		try {
			let ref: string | undefined;
			for (const [name, input, label] of [
				[
					"webfetch",
					{ url: `http://127.0.0.1:${address.port}/`, format: "text" },
					"WebFetch",
				],
				[
					"todowrite",
					{
						todos: [
							{
								content: "Synthetic todo",
								status: "completed",
								priority: "medium",
							},
						],
					},
					"TodoWrite",
				],
				["glob", { pattern: "*.missing" }, "Glob"],
				["grep", { pattern: "synthetic-absent" }, "Grep"],
			] as const) {
				fixture.nextTool(name, input);
				const command = {
					schemaVersion: 2 as const,
					kind: "submit-turn" as const,
					agentId: "agent-a",
					conversationId: "conversation-a",
					sessionGeneration: 1,
					executionId: `execution-${name}`,
					turnId: `turn-${name}`,
					operationId: `operation-${name}`,
					input: { text: "synthetic native catalog", attachments: [] },
					selection: {
						schemaVersion: 1 as const,
						modelOptionId: "model-option-primary",
						reasoningLevel: "high",
					},
					...(ref ? { nativeSessionRef: ref } : {}),
				};
				const before = fixture.modelRequests().length;
				const accepted = await fixture.driver.execute(command);
				ref = accepted.nativeSessionRef;
				await vi.waitFor(
					() => expect(fixture.modelRequests().length).toBe(before + 2),
					{ timeout: 15000 },
				);
				await fixture.completeStopAsCompleted();
				const events = await fixture.driver.replayEvents(
					ref,
					command.executionId,
				);
				expect(
					events
						.filter(
							(event) => event.type === "tool" && event.payload.name === label,
						)
						.map((event) => (event.type === "tool" ? event.payload.phase : "")),
				).toEqual(["started", "completed"]);
				if (name === "todowrite") {
					const facts = events.flatMap((event) =>
						event.type === "operation" &&
						event.payload.kind === "tool" &&
						event.payload.toolId === "TodoWrite"
							? [event.payload]
							: [],
					);
					expect(facts.map((fact) => fact.phase)).toEqual([
						"started",
						"completed",
					]);
					expect(facts[0]).toMatchObject({
						executionBoundary: "sandbox-local",
						startedAt: expect.any(String),
					});
					expect(facts[1]).toMatchObject({
						executionBoundary: "sandbox-local",
						operationRef: facts[0]?.operationRef,
						attemptRef: facts[0]?.attemptRef,
						startedAt: facts[0]?.startedAt,
						finishedAt: expect.any(String),
						durationMs: expect.any(Number),
					});
				}
				await fixture.restart();
				expect(
					await fixture.driver.replayEvents(ref, command.executionId),
				).toEqual(events);
				expect(fixture.modelRequests()).toHaveLength(before + 2);
			}
			expect(gets).toBe(1);
		} finally {
			await fixture.close();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(path, { recursive: true, force: true });
		}
	},
	60000,
);

it.skipIf(!process.env.OPENCODE_EXECUTABLE)(
	"executes model-selected native apply_patch and rejects foreign destinations",
	async () => {
		const { openMessagesRuntimeDriverConformanceFixture } = await import(
			"./messages-runtime-driver.test-support.js"
		);
		const root = await mkdtemp(join(tmpdir(), "opencode-patch-native-"));
		const fixture = await openMessagesRuntimeDriverConformanceFixture(
			root,
			false,
			"opencode",
			undefined,
			"gpt-5",
		);
		try {
			let ref: string | undefined;
			for (const [index, target] of [
				"allowed.txt",
				"../../foreign-patch.txt",
			].entries()) {
				fixture.nextTool("apply_patch", {
					patchText: `*** Begin Patch\n*** Add File: ${target}\n+synthetic patch\n*** End Patch`,
				});
				const command = {
					schemaVersion: 2 as const,
					kind: "submit-turn" as const,
					agentId: "agent-a",
					conversationId: "conversation-a",
					sessionGeneration: 1,
					executionId: `patch-${index}`,
					turnId: `patch-turn-${index}`,
					operationId: `patch-operation-${index}`,
					input: { text: "synthetic native patch", attachments: [] },
					selection: {
						schemaVersion: 1 as const,
						modelOptionId: "model-option-primary",
						reasoningLevel: "high",
					},
					...(ref ? { nativeSessionRef: ref } : {}),
				};
				const before = fixture.modelRequests().length;
				const accepted = await fixture.driver.execute(command);
				ref = accepted.nativeSessionRef;
				await vi.waitFor(
					() => expect(fixture.modelRequests().length).toBe(before + 2),
					{ timeout: 15000 },
				);
				await fixture.completeStopAsCompleted();
				const events = await fixture.driver.replayEvents(
					ref,
					command.executionId,
				);
				expect(
					events
						.filter(
							(event) =>
								event.type === "tool" && event.payload.name === "ApplyPatch",
						)
						.map((event) => (event.type === "tool" ? event.payload.phase : "")),
				).toEqual(["started", index === 0 ? "completed" : "failed"]);
				if (index === 0)
					expect(
						await readFile(join(root, ref, "workspace/allowed.txt"), "utf8"),
					).toContain("synthetic patch");
				else
					await expect(
						readFile(join(root, "foreign-patch.txt")),
					).rejects.toThrow();
			}
		} finally {
			await fixture.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	45000,
);

it.skipIf(!process.env.OPENCODE_EXECUTABLE)(
	"executes fixed anonymous Exa search without forwarding native credentials",
	async () => {
		const { nativeNetworkFixture } = await import(
			"./native-network.test-support.js"
		);
		const processModule = await import("./acp-process.js");
		const { openMessagesRuntimeDriverConformanceFixture } = await import(
			"./messages-runtime-driver.test-support.js"
		);
		const network = await nativeNetworkFixture();
		const original = processModule.spawnAcpProcess;
		const spawn = vi
			.spyOn(processModule, "spawnAcpProcess")
			.mockImplementation((directory, cwd, launch) =>
				original(directory, cwd, {
					...launch,
					env: { ...launch.env, ...network.env },
				}),
			);
		const path = await mkdtemp(join(tmpdir(), "opencode-search-native-"));
		const fixture = await openMessagesRuntimeDriverConformanceFixture(
			path,
			false,
			"opencode",
		);
		try {
			fixture.nextTool("websearch", { query: "synthetic native search" });
			const command = {
				schemaVersion: 2 as const,
				kind: "submit-turn" as const,
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				executionId: "search-execution",
				turnId: "search-turn",
				operationId: "search-operation",
				input: { text: "synthetic search", attachments: [] },
				selection: {
					schemaVersion: 1 as const,
					modelOptionId: "model-option-primary",
					reasoningLevel: "high",
				},
			};
			const accepted = await fixture.driver.execute(command);
			await vi.waitFor(() => expect(fixture.modelRequests()).toHaveLength(2), {
				timeout: 15000,
			});
			expect(JSON.stringify(fixture.modelRequests()[1]?.messages)).toContain(
				"Synthetic anonymous Exa search result",
			);
			await fixture.completeStopAsCompleted();
			expect(network.observed).toEqual([
				{ host: "mcp.exa.ai", domainCheck: false, credential: false },
			]);
			const events = await fixture.driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(
				events
					.filter(
						(event) =>
							event.type === "tool" && event.payload.name === "WebSearch",
					)
					.map((event) => (event.type === "tool" ? event.payload.phase : "")),
			).toEqual(["started", "completed"]);
		} finally {
			await fixture.close();
			spawn.mockRestore();
			await network.close();
			await rm(path, { recursive: true, force: true });
		}
	},
	30000,
);
