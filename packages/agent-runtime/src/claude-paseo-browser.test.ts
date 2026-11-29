import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, vi } from "vitest";
import {
	browserConformanceBinding,
	browserConformanceCapability,
} from "./browser-conformance.test-support.js";
import { verifyClaudeInstallation } from "./claude-installation.js";
import {
	completeClaudeToolUses,
	readClaudeFixtureMessage,
} from "./claude-native.test-support.js";
import { openPaseoClaudeRuntime } from "./claude-paseo.js";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import { claudePodBrowserLaunch, parsePaseoPodPermit } from "./paseo-pod.js";
import { openPiPaseoBrowser, piPaseoBrowserTools } from "./pi-paseo-browser.js";
import { SessionRuntimeDriver } from "./session-runtime-driver.js";

it.each([true, false])(
	"delivers only bound browser tools to Claude Query and requires a current report grant (granted=%s)",
	async (reportGranted) => {
		const { executable } = await verifyClaudeInstallation();
		const home = await realpath(
			await mkdtemp(join(tmpdir(), "claude-paseo-browser-")),
		);
		const cwd = join(home, "workspace");
		await mkdir(cwd);
		const authorize = vi.fn(async (action: { toolId?: string }) => {
			if (action.toolId === "workspace:write_report" && !reportGranted)
				throw new Error("RUNTIME_AUTHORIZATION_DENIED");
			return { revalidate() {} };
		});
		const observed = randomUUID();
		const capability = {
			...browserConformanceCapability,
			operations: ["observe" as const],
		};
		const gateway = await openPiPaseoBrowser(
			{
				directory: home,
				cwd,
				runtimeSessionRef: "claude-session",
				executionId: "execution-1",
				selection: {
					schemaVersion: 1,
					modelOptionId: "test",
					reasoningLevel: "high",
				},
				admit: vi.fn(),
				update: vi.fn(),
				recordOperationFact: vi.fn(),
				browser: {
					binding: {
						...browserConformanceBinding,
						imageDigest: capability.provenance.imageDigest,
					},
					capabilityVersion: capability.capabilityVersion,
					executeTool: async (request) => {
						expect(request).toMatchObject({
							tool: "browser_observe",
							binding: {
								...browserConformanceBinding,
								imageDigest: capability.provenance.imageDigest,
								executionId: "execution-1",
							},
						});
						return {
							...request,
							phase: "completed",
							success: true,
							contentItems: [{ type: "inputText", text: observed }],
						};
					},
				},
			},
			() => capability,
			authorize,
		);
		const tool = "mcp__agent-infra-browser__write_report";
		const catalogs: string[][] = [];
		let leakedToModel = false;
		const server = createServer(async (req, res) => {
			const body = await readClaudeFixtureMessage(req, res);
			if (!body) return;
			leakedToModel ||= JSON.stringify(body).includes(gateway.permit.token);
			catalogs.push(
				((body.tools ?? []) as { name: string }[]).map((t) => t.name).sort(),
			);
			const observationReachedModel = JSON.stringify(body.messages).includes(
				observed,
			);
			const calls =
				catalogs.length === 1
					? [
							{
								id: "toolu_observe",
								name: "mcp__agent-infra-browser__browser_observe",
								input: { pageId: "page-1", pageRevision: 1 },
							},
						]
					: catalogs.length === 2
						? [
								{
									id: "toolu_report",
									name: tool,
									input: {
										path: "report.txt",
										content: observationReachedModel ? observed : "missing",
									},
								},
							]
						: [];
			completeClaudeToolUses(
				res,
				"msg_" + catalogs.length,
				body.model,
				"[Report](sandbox:report.txt)",
				calls,
			);
		});
		try {
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const addr = server.address();
			if (!addr || typeof addr === "string") throw new Error("missing fixture");
			const configPath = join(home, "private.mcp.json");
			const rawPermit = {
				sessionRef: randomUUID(),
				model: "claude-sonnet-4-6",
				effort: "high",
				levels: ["high"],
				proxyPort: 3456,
				proxyToken: "a".repeat(64),
				password: "b".repeat(43),
				browser: gateway.permit,
			};
			expect(() =>
				parsePaseoPodPermit("claude", { ...rawPermit, textOnly: true }),
			).toThrow();
			const { browser } = parsePaseoPodPermit("claude", rawPermit);
			if (!browser) throw new Error("Missing Claude browser permit");
			const args = await claudePodBrowserLaunch(browser, configPath);
			expect(args.join(" ")).not.toContain(gateway.permit.token);
			expect((await stat(configPath)).mode & 0o777).toBe(0o400);
			const proxy = await openRuntimeMessagesTransport({
				client: "claude",
				endpoint: "https://model.example.test",
				authentication: "bearer",
				model: "claude-sonnet-4-6",
				effort: "high",
				credential: "synthetic-local-model",
				permittedClientTools: piPaseoBrowserTools(gateway.permit.operations),
				admit: async () => {},
				fetch: (url, init) =>
					fetch(
						new URL(
							new URL(url.toString()).pathname,
							"http://127.0.0.1:" + addr.port,
						),
						init,
					),
			});
			const run = query({
				prompt: "Write the observed value to report.txt.",
				options: {
					cwd,
					model: "claude-sonnet-4-6",
					pathToClaudeCodeExecutable: executable,
					settingSources: ["user", "project", "local"],
					maxTurns: 4,
					env: {
						HOME: home,
						TMPDIR: home,
						CLAUDE_CONFIG_DIR: home,
						PATH: "/usr/local/bin:/usr/bin:/bin",
						ANTHROPIC_BASE_URL: proxy.modelAccess.endpoint,
						ANTHROPIC_AUTH_TOKEN: proxy.modelAccess.credential,
						CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
					},
					// Paseo prepends its provider command before the SDK spawn arguments.
					spawnClaudeCodeProcess: (opt) =>
						spawn(executable, [...args, ...opt.args], {
							cwd: opt.cwd,
							env: opt.env,
							stdio: ["pipe", "pipe", "pipe"],
							signal: opt.signal,
						}),
				},
			});
			try {
				for await (const m of run) {
					if (m.type === "result") expect(m.is_error).toBe(false);
				}
			} finally {
				run.close();
				await proxy.close();
			}
			expect(leakedToModel).toBe(false);
			expect(catalogs[0]).toEqual(
				piPaseoBrowserTools(gateway.permit.operations).sort(),
			);
			const report = readFile(join(cwd, "report.txt"), "utf8");
			if (reportGranted) await expect(report).resolves.toBe(observed);
			else await expect(report).rejects.toMatchObject({ code: "ENOENT" });
			expect(authorize).toHaveBeenCalledWith(
				expect.objectContaining({
					executionId: "execution-1",
					nativeSessionRef: "claude-session",
					toolId: "workspace:write_report",
				}),
			);
		} finally {
			await gateway.close();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(home, { recursive: true, force: true });
		}
	},
	30000,
);

it("checks the actual Claude execution files grant before accepting attachments", async () => {
	const home = await mkdtemp(join(tmpdir(), "claude-attachments-"));
	const sessions = vi.spyOn(SessionRuntimeDriver, "open");
	let current = true;
	const capability = { ...browserConformanceCapability };
	const driver = await openPaseoClaudeRuntime({
		paseoCompanion: true,
		path: home,
		configVersion: "v1",
		defaultReasoningLevel: "high",
		defaultModelOptionId: "test",
		modelOptions: [
			{
				modelOptionId: "test",
				model: "test",
				reasoningLevels: ["high"],
				endpoint: "https://model.example.test",
				authentication: "bearer",
			},
		],
		authorizeModelAction: vi.fn(),
		browserCapability: () => capability,
	});
	try {
		const accepts = sessions.mock.calls[0]?.[0].supportsInput;
		const input = { text: "Upload", attachments: ["file-1"] };
		const bound = {
			binding: {
				...browserConformanceBinding,
				imageDigest: capability.provenance.imageDigest,
			},
			capabilityVersion: capability.capabilityVersion,
			isCurrent: () => current,
		};
		expect(accepts?.(input)).toBe(false);
		expect(accepts?.(input, undefined, bound)).toBe(true);
		expect(
			accepts?.(input, undefined, {
				...bound,
				capabilityVersion: bound.capabilityVersion + 1,
			}),
		).toBe(false);
		current = false;
		expect(accepts?.(input, undefined, bound)).toBe(false);
		expect(accepts?.({ text: "hello", attachments: [] })).toBe(true);
	} finally {
		sessions.mockRestore();
		await driver.close();
		await rm(home, { recursive: true, force: true });
	}
});
