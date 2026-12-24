import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import {
	type CodexModelRequestOutcome,
	openCodexModelTransport,
} from "./codex-model-transport.js";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import { latchP3PreflightV1 } from "./p3-model-egress.js";

/**
 * In the dedicated preflight process both write points refuse any request
 * that lacks the Host-bound sender, instead of falling back to `fetch`.
 * Vitest isolates this file, so the process-wide latch cannot leak.
 */
latchP3PreflightV1();
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const stop of close.splice(0).reverse()) await stop();
});
const credential = "relay-key-0123456789abcdef";

it("Messages: a bare credential never reaches fetch", async () => {
	const fetchSpy = vi.fn<typeof fetch>();
	const transport = await openRuntimeMessagesTransport({
		endpoint: "https://relay.p3.test",
		authentication: "bearer",
		model: "claude-opus-5",
		effort: "high",
		admit: async () => {},
		resolveCredential: async () => credential,
		fetch: fetchSpy,
	});
	close.push(transport.close);
	const response = await fetch(
		`${transport.modelAccess.endpoint}/v1/messages`,
		{
			method: "POST",
			headers: { authorization: `Bearer ${transport.modelAccess.credential}` },
			body: JSON.stringify({
				model: "claude-opus-5",
				messages: [],
				stream: true,
				output_config: { effort: "high" },
				thinking: { type: "adaptive" },
			}),
		},
	);
	expect(response.ok).toBe(false);
	expect(fetchSpy).not.toHaveBeenCalled();
	expect(transport.failure()).toBe("failed");
});

it("Responses: a journal without the sender never reaches fetch", async () => {
	const upstream = vi.fn();
	const target = createServer((_request, response) => {
		upstream();
		response.end();
	});
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	close.push(() => new Promise((resolve) => target.close(() => resolve())));
	const port = (target.address() as { port: number }).port;
	const internalModel = "option_a/synthetic-selected";
	const turn = { threadId: "thread-synthetic", turnId: "turn-synthetic" };
	const conversationKey = "a".repeat(64);
	const finished: CodexModelRequestOutcome[] = [];
	const value = await openCodexModelTransport(
		[
			{
				internalModel,
				model: "synthetic-selected",
				endpoint: `http://127.0.0.1:${port}`,
			},
		],
		{
			beforeRequest: async () => ({
				credential,
				assertCurrent: () => {},
				started: async () => {},
				finish: async (outcome) => {
					finished.push(outcome);
				},
			}),
		},
	);
	close.push(value.close);
	const modelAccess = value.modelAccessFor(conversationKey);
	value.bindThread(conversationKey, turn.threadId);
	const admission = value.beginTurnAdmission(
		Date.now() + 1_000,
		internalModel,
		turn.threadId,
		"high",
		conversationKey,
	);
	value.recognizeTurn(admission, { ...turn, conversationKey });
	value.registerTurn(admission, { ...turn, conversationKey });
	const response = await fetch(`${modelAccess.endpoint}/responses`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${modelAccess.credential}`,
			"x-client-request-id": turn.threadId,
			"x-codex-turn-metadata": JSON.stringify({
				thread_id: turn.threadId,
				turn_id: turn.turnId,
			}),
		},
		body: JSON.stringify({ model: internalModel }),
	});
	expect(response.ok).toBe(false);
	expect(upstream).not.toHaveBeenCalled();
	expect(finished).toEqual([
		expect.objectContaining({
			phase: "failed",
			failureCode: "request_not_started",
		}),
	]);
});
