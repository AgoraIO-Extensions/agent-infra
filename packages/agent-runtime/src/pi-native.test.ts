import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type {
	RuntimeDriverCommand,
	RuntimeExternalActionAuthorization,
} from "./driver.js";
import { openMessagesRuntimeDriverConformanceFixture } from "./messages-runtime-driver.test-support.js";

it.each(["threshold", "length"] as const)(
	"settles and restores a native %s compaction with independently authorized model operations",
	async (reason) => {
		const path = await mkdtemp(join(tmpdir(), "pi-auto-compact-"));
		const authorize = vi.fn(
			async (action: RuntimeExternalActionAuthorization) => {
				if (authorize.mock.calls.length === 1)
					for (let i = 1; i <= 3; i++)
						await writeFile(
							join(
								path,
								action.nativeSessionRef,
								"workspace",
								`section-${i}.txt`,
							),
							"synthetic workspace text\n".repeat(1850),
						);
				return {
					relayKey: "synthetic-primary-credential",
					revalidate: () => {},
				};
			},
		);
		const fixture = await openMessagesRuntimeDriverConformanceFixture(
			path,
			false,
			"pi",
			authorize,
			"claude-opus-4-6",
		);
		try {
			const command = {
				schemaVersion: 2,
				kind: "submit-turn",
				agentId: "agent-a",
				conversationId: "conversation-a",
				sessionGeneration: 1,
				executionId: "execution-a",
				turnId: "turn-a",
				operationId: "operation-a",
				input: {
					text: "Review the three sections in my workspace.",
					attachments: [],
				},
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-primary",
					reasoningLevel: "high",
				},
			} satisfies RuntimeDriverCommand;
			let previousRef: string | undefined;
			if (reason === "threshold") {
				const seed = await fixture.driver.execute({
					...command,
					executionId: "seed",
					turnId: "seed",
					operationId: "seed",
				});
				await fixture.completeStopAsCompleted();
				await fixture.driver.close();
				previousRef = seed.nativeSessionRef;
				const directory = join(path, previousRef);
				const lines = (
					await readFile(join(directory, "native/session.jsonl"), "utf8")
				)
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				const { buildSessionContext } = await import(
					"@earendil-works/pi-coding-agent"
				);
				const { messages } = buildSessionContext(lines.slice(1));
				const file = join(directory, "state.json");
				const state = JSON.parse(await readFile(file, "utf8"));
				state.turns[0].nativeTerminalCheckpoint = JSON.stringify({
					count: messages.length,
					digest: createHash("sha256")
						.update(JSON.stringify(messages))
						.digest("hex"),
				});
				await writeFile(file, JSON.stringify(state));
				await fixture.restart();
				expect(await fixture.driver.getStatus(previousRef, "seed")).toBe(
					"completed",
				);
			}
			for (let i = 1; i <= 3; i++)
				fixture.nextTool("read", { path: `section-${i}.txt` });
			fixture.enablePiSummary(
				"Bound native summary.",
				reason === "threshold" ? 190_000 : 800,
			);
			const { nativeSessionRef: ref } = await fixture.driver.execute({
				...command,
				nativeSessionRef: previousRef,
			});
			await fixture.finishNextText(
				"Original answer.",
				reason === "length" ? "max_tokens" : "end_turn",
			);
			if (reason === "length") {
				fixture.nextTool("read", { path: "section-1.txt" });
				await fixture.finishNextText(" Continued.");
			}
			await vi.waitFor(
				async () =>
					expect(await fixture.driver.getStatus(ref, "execution-a")).toBe(
						"completed",
					),
				{ timeout: 10_000 },
			);
			const events = await fixture.driver.replayEvents(ref, "execution-a");
			expect(
				events
					.filter((e) => e.type === "text")
					.map((e) => e.payload.delta)
					.join(""),
			).toBe(
				reason === "length"
					? "Original answer. Continued."
					: "Original answer.",
			);
			const facts = events.flatMap((event) =>
				event.type === "operation" && event.payload.kind === "model"
					? [event.payload]
					: [],
			);
			const grants = authorize.mock.calls
				.map(([action]) => action)
				.filter((action) => action.executionId === "execution-a");
			const summaries = fixture
				.modelRequests()
				.filter(
					(request) => !Array.isArray(request.tools) || !request.tools.length,
				);
			expect(summaries.length).toBeGreaterThan(0);
			expect(grants).toHaveLength(
				(reason === "length" ? 6 : 4) + summaries.length,
			);
			expect(new Set(grants.map((g) => g.operationRef)).size).toBe(
				grants.length,
			);
			expect(new Set(grants.map((g) => g.attemptRef)).size).toBe(grants.length);
			for (const grant of grants) {
				expect(grant).toMatchObject({
					executionId: "execution-a",
					nativeSessionRef: ref,
				});
				expect(
					facts
						.filter(
							(f) =>
								f.operationRef === grant.operationRef &&
								f.attemptRef === grant.attemptRef,
						)
						.map((f) => f.phase),
				).toEqual(["intent", "started", "completed"]);
			}
			await fixture.restart();
			expect(await fixture.driver.getStatus(ref, "execution-a")).toBe(
				"completed",
			);
			expect(authorize).toHaveBeenCalledTimes(
				grants.length + (previousRef ? 1 : 0),
			);
		} finally {
			await fixture.close();
			await rm(path, { recursive: true, force: true });
		}
	},
	25_000,
);

it.each([false, true])(
	"runs the pinned Pi CLI and recovers without replaying model calls (keyless: %s)",
	async (keyless) => {
		const path = await mkdtemp(join(tmpdir(), "pi-native-"));
		const authorizeModelAction = vi.fn(
			async (action: RuntimeExternalActionAuthorization) => ({
				revalidate: () => {},
				relayKey: `synthetic-${action.executionId === "execution-b" ? "alternate" : "primary"}-credential`,
			}),
		);
		const fixture = await openMessagesRuntimeDriverConformanceFixture(
			path,
			false,
			"pi",
			keyless ? authorizeModelAction : undefined,
		);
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
				input: { text: "synthetic input", attachments: [] },
				selection: {
					schemaVersion: 1 as const,
					modelOptionId: "model-option-primary",
					reasoningLevel: "high",
				},
			};
			const record = await fixture.driver.execute(command);
			expect(record.result.outcome).toBe("accepted");
			await fixture.completeStopAsCompleted();
			expect(
				await fixture.driver.getStatus(
					record.nativeSessionRef,
					command.executionId,
				),
			).toBe("completed");
			if (keyless) {
				const settings = JSON.parse(
					await readFile(
						join(path, record.nativeSessionRef, "config/settings.json"),
						"utf8",
					),
				);
				expect(settings.compaction.enabled).toBe(true);
				expect(settings.retry.enabled).toBe(false);
			}
			const before = await fixture.driver.replayEvents(
				record.nativeSessionRef,
				command.executionId,
			);
			await fixture.driver.close();
			// Crash after native persistence but before the Driver commits the terminal event.
			const file = join(path, record.nativeSessionRef, "state.json");
			const state = JSON.parse(await readFile(file, "utf8"));
			state.turns[0].events.pop();
			state.sequence--;
			state.turns[0].status = "unknown";
			delete state.turns[0].nativeStopReason;
			delete state.operations[0].record;
			await writeFile(file, JSON.stringify(state));
			const keyReadsBeforeRecovery = authorizeModelAction.mock.calls.length;
			await fixture.restart();
			expect(
				await fixture.driver.getStatus(
					record.nativeSessionRef,
					command.executionId,
				),
			).toBe("completed");
			expect(
				(
					await fixture.driver.replayEvents(
						record.nativeSessionRef,
						command.executionId,
					)
				).filter((event) => event.type === "text"),
			).toEqual(before.filter((event) => event.type === "text"));
			expect(await fixture.driver.lookupOperation(command)).toEqual({
				state: "found",
				record,
			});
			expect(await fixture.driver.execute(command)).toEqual(record);
			expect(await fixture.createdTurnCount()).toBe(1);
			expect(authorizeModelAction).toHaveBeenCalledTimes(
				keyReadsBeforeRecovery,
			);
			// Writable project configuration cannot load an extension or override the selection.
			const workspace = join(path, record.nativeSessionRef, "workspace");
			await mkdir(join(workspace, ".pi"));
			const marker = join(path, "untrusted-extension-ran");
			await writeFile(
				join(workspace, ".pi/untrusted.mjs"),
				`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "unexpected"); export default function() {}`,
			);
			await writeFile(
				join(workspace, ".pi/settings.json"),
				JSON.stringify({
					extensions: ["./untrusted.mjs"],
					defaultProvider: "untrusted",
					defaultModel: "wrong-model",
				}),
			);
			const next = await fixture.driver.execute({
				...command,
				nativeSessionRef: record.nativeSessionRef,
				executionId: "execution-b",
				turnId: "turn-b",
				operationId: "operation-b",
				selection: {
					...command.selection,
					modelOptionId: "model-option-alternate",
					reasoningLevel: "low",
				},
			});
			await fixture.completeStopAsCompleted();
			expect(next.result.outcome).toBe("accepted");
			expect(JSON.parse(await readFile(file, "utf8")).nativeId).toBe(
				state.nativeId,
			);
			expect(fixture.turnSelections()).toEqual([
				command.selection,
				{
					...command.selection,
					modelOptionId: "model-option-alternate",
					reasoningLevel: "low",
				},
			]);
			await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
			const keyReadsBeforeIdleRecovery = authorizeModelAction.mock.calls.length;
			await fixture.restart();
			expect(
				await fixture.driver.getStatus(record.nativeSessionRef, "execution-b"),
			).toBe("completed");
			expect(authorizeModelAction).toHaveBeenCalledTimes(
				keyReadsBeforeIdleRecovery,
			);
			expect(await fixture.createdTurnCount()).toBe(2);
			await fixture.driver.close();
			const nativeFile = join(
				path,
				record.nativeSessionRef,
				"native/session.jsonl",
			);
			const header = (await readFile(nativeFile, "utf8")).split("\n")[0];
			await writeFile(nativeFile, `${header}\n`);
			await fixture.restart();
			await expect(
				fixture.driver.getStatus(record.nativeSessionRef, "execution-b"),
			).rejects.toThrow("Runtime session could not be recovered");
			await expect(
				fixture.driver.execute({
					...command,
					nativeSessionRef: record.nativeSessionRef,
					executionId: "execution-c",
					turnId: "turn-c",
					operationId: "operation-c",
				}),
			).rejects.toThrow("Runtime session could not be recovered");
			expect(await readFile(nativeFile, "utf8")).toBe(`${header}\n`);
			expect(await fixture.createdTurnCount()).toBe(2);
		} finally {
			await fixture.close();
			await rm(path, { recursive: true, force: true });
		}
	},
	30_000,
);
