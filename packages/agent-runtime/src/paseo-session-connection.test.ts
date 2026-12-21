import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { configurePaseoClaude } from "./claude-paseo.js";
import * as messagesTransport from "./messages-model-transport.js";
import * as pod from "./paseo-pod.js";
import { openPaseoSessionDriver } from "./paseo-session-runtime.js";
import { SessionRuntimeDriver } from "./session-runtime-driver.js";
import { reference } from "./standard-mcp.fixture.js";

it.each(["compact", "recovery", "turn"] as const)(
	"declares Connection only when the Claude %s has a protected turn binding",
	async (execution) => {
		const path = await mkdtemp(join(tmpdir(), "claude-paseo-connection-"));
		const sourceCommit = "a".repeat(40);
		const boundary = new Error("reached Paseo daemon launch");
		const openDriver = vi.spyOn(SessionRuntimeDriver, "open");
		const model = vi.spyOn(messagesTransport, "openRuntimeMessagesTransport");
		const launch = vi.spyOn(pod, "openPiPodDaemon").mockRejectedValue(boundary);
		try {
			const driver = await openPaseoSessionDriver(
				"claude",
				configurePaseoClaude({
					path,
					configVersion: "fixture",
					defaultModelOptionId: "primary",
					defaultReasoningLevel: "high",
					authorizeModelAction: vi.fn(),
					modelOptions: [
						{
							modelOptionId: "primary",
							model: "claude-sonnet-4-6",
							reasoningLevels: ["high"],
							endpoint: "https://model.example.test",
							authentication: "bearer",
						},
					],
				}),
				{ sourceCommit, validUntil: Date.now() + 30_000 },
				undefined,
				{
					action: {
						schemaVersion: 1,
						actionId: "fixture.read@v1",
						effect: "READ",
						serviceRef: "connection-fixture",
						contract: { ref: "fixture", revision: "v1" },
						executeToolSha256: "0".repeat(64),
					},
					authorize: vi.fn(),
					assertOriginal: vi.fn(),
					awaitAck: vi.fn(),
				},
			);
			try {
				expect((await driver.getCapabilities()).connection).toBe(true);
				const factory = openDriver.mock.lastCall?.[0].openSession;
				if (!factory) throw new Error("missing original session factory");
				const bound = execution === "turn";
				await expect(
					factory({
						directory: path,
						cwd: path,
						runtimeSessionRef: "original",
						nativeId: "paseo:original",
						paseoProviderSession: {
							expected: { provider: "claude", sessionId: "original" },
							bind: vi.fn(),
						},
						selection: {
							schemaVersion: 1,
							modelOptionId: "primary",
							reasoningLevel: "high",
						},
						admit: vi.fn(),
						update: vi.fn(),
						...(execution !== "recovery" && { recordOperationFact: vi.fn() }),
						...(execution !== "compact" && { connectionReference: reference }),
						...(bound && { connectionFactCursor: vi.fn() }),
					}),
				).rejects.toBe(boundary);
				const proxy = model.mock.lastCall?.[0];
				const permit = launch.mock.lastCall?.[0].paseoConnection;
				if (bound) {
					const alias = "mcp_bb2ecf75f69450efcf1ddff48e74287e";
					expect(permit).toMatchObject({ sourceCommit, alias });
					expect(proxy?.permittedClientTools).toEqual([
						`mcp__agent-infra-connection__${alias}`,
					]);
				} else {
					expect(proxy?.textOnly).toBe(true);
					expect(proxy?.permittedClientTools).toBeUndefined();
					expect(permit).toBeUndefined();
				}
			} finally {
				await driver.close();
			}
		} finally {
			vi.restoreAllMocks();
			await rm(path, { recursive: true, force: true });
		}
	},
);
