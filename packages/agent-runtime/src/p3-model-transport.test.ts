import type { TLSSocket } from "node:tls";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from "vitest";
import {
	type CodexModelRequestOutcome,
	openCodexModelTransport,
} from "./codex-model-transport.js";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import {
	createP3ModelEgressV1,
	type P3EgressRecordV1,
	type P3ModelEgressOptionsV1,
} from "./p3-model-egress.js";
import { p3EgressFixture } from "./p3-model-egress.test-support.js";

/**
 * Both real write points (Responses and Messages) with the constrained sender
 * against the isolated controlled endpoint, plus the unchanged fetch path.
 */
let fixture: Awaited<ReturnType<typeof p3EgressFixture>>;
beforeAll(async () => {
	fixture = await p3EgressFixture();
}, 60_000);
afterAll(async () => fixture?.close());
beforeEach(() => fixture.reset());
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const stop of close.splice(0).reverse()) await stop();
});

const credential = "relay-key-0123456789abcdef";
const submit = { businessRequest: { executionId: "execution-1" } } as never;

function newEgress(
	records: P3EgressRecordV1[],
	patch: Partial<P3ModelEgressOptionsV1> = {},
) {
	const handoff = fixture.handoff(submit);
	return createP3ModelEgressV1({
		handoff,
		handoffSha256: fixture.handoffSha256(handoff),
		operationRef: `operation-${records.length}`,
		attemptRef: "attempt-1",
		trustRoots: fixture.trustRoots,
		publicKey: fixture.batch.publicKey,
		check: (request) => fixture.writer(request),
		assertHostCurrent: () => {},
		ordering: fixture.ordering,
		record: (entry) => records.push(entry),
		resolvers: () => [fixture.resolver],
		...patch,
	});
}

const respond =
	(body: string, type = "text/event-stream") =>
	(_path: string, socket: TLSSocket) =>
		socket.end(
			`HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
		);

function claudeStream() {
	return [
		{
			type: "message_start",
			message: {
				id: "msg_synthetic",
				type: "message",
				role: "assistant",
				model: "claude-opus-5",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "OK" },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 2 },
		},
		{ type: "message_stop" },
	]
		.map((value) => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
		.join("");
}

async function messagesTransport(
	resolveCredential: () => Promise<
		string | { credential: string; modelEgress: ReturnType<typeof newEgress> }
	>,
	fetchSpy?: typeof fetch,
) {
	const transport = await openRuntimeMessagesTransport({
		endpoint: fixture.origin,
		authentication: "bearer",
		model: "claude-opus-5",
		effort: "high",
		admit: async () => {},
		resolveCredential,
		...(fetchSpy ? { fetch: fetchSpy } : {}),
	});
	close.push(transport.close);
	return transport;
}

const messagesRequest = (
	transport: Awaited<ReturnType<typeof messagesTransport>>,
) =>
	fetch(`${transport.modelAccess.endpoint}/v1/messages`, {
		method: "POST",
		headers: { authorization: `Bearer ${transport.modelAccess.credential}` },
		body: JSON.stringify({
			model: "claude-opus-5",
			messages: [],
			stream: true,
			output_config: { effort: "high" },
			thinking: { type: "adaptive" },
		}),
	});

it("Messages: sends the real request through the constrained socket", async () => {
	fixture.setResponder(respond(claudeStream()));
	const records: P3EgressRecordV1[] = [];
	const fetchSpy = vi.fn<typeof fetch>();
	const transport = await messagesTransport(
		async () => ({ credential, modelEgress: newEgress(records) }),
		fetchSpy,
	);
	const response = await messagesRequest(transport);
	expect(response.status).toBe(200);
	expect(await response.text()).toContain('"type":"message_stop"');
	expect(fetchSpy).not.toHaveBeenCalled();
	expect(fixture.observations.get("127.0.0.1")).toMatchObject({
		requests: 1,
		authorizationHeaders: 1,
		paths: ["/v1/messages"],
	});
	expect(records.map((entry) => entry.stage)).toContain("handed-off");
	expect(records.at(-1)).toMatchObject({
		stage: "terminal",
		outcome: "completed",
	});
	expect(transport.failure()).toBeUndefined();
});

it("Messages: a refusal before W is a failed, unsent request", async () => {
	const records: P3EgressRecordV1[] = [];
	const fetchSpy = vi.fn<typeof fetch>();
	const transport = await messagesTransport(
		async () => ({
			credential,
			modelEgress: newEgress(records, { ordering: undefined }),
		}),
		fetchSpy,
	);
	const response = await messagesRequest(transport);
	expect(response.ok).toBe(false);
	expect(fetchSpy).not.toHaveBeenCalled();
	expect(fixture.totals()).toMatchObject({
		requests: 0,
		authorizationHeaders: 0,
		bodyBytes: 0,
	});
	expect(records.at(-1)).toMatchObject({
		stage: "rejected",
		code: "P3_EGRESS_ORDERING_UNAVAILABLE",
	});
	expect(transport.failure()).toBe("failed");
});

it("Messages: an ordinary credential keeps the original fetch path", async () => {
	const fetchSpy = vi.fn<typeof fetch>(
		async () =>
			new Response(claudeStream(), {
				headers: { "content-type": "text/event-stream" },
			}),
	);
	const transport = await messagesTransport(async () => credential, fetchSpy);
	const response = await messagesRequest(transport);
	expect(await response.text()).toContain('"type":"message_stop"');
	expect(fetchSpy).toHaveBeenCalledTimes(1);
	expect(fixture.totals().connections).toBe(0);
});

const internalModel = "option_a/synthetic-selected";
const turn = { threadId: "thread-synthetic", turnId: "turn-synthetic" };
const conversationKey = "a".repeat(64);

async function codexTransport(
	journal: () => Record<string, unknown>,
	finished: CodexModelRequestOutcome[],
) {
	const value = await openCodexModelTransport(
		[{ internalModel, model: "synthetic-selected", endpoint: fixture.origin }],
		{
			beforeRequest: async () => ({
				credential,
				...journal(),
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
	expect(value.recognizeTurn(admission, { ...turn, conversationKey })).toBe(
		true,
	);
	expect(value.registerTurn(admission, { ...turn, conversationKey })).toBe(
		true,
	);
	return modelAccess;
}

const codexRequest = (modelAccess: { endpoint: string; credential: string }) =>
	fetch(`${modelAccess.endpoint}/responses`, {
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

const completed = `data: ${JSON.stringify({
	type: "response.completed",
	response: { id: "response-synthetic", status: "completed" },
})}\n\n`;

it("Responses: sends the real request through the constrained socket", async () => {
	fixture.setResponder(respond(completed));
	const records: P3EgressRecordV1[] = [];
	const finished: CodexModelRequestOutcome[] = [];
	const modelAccess = await codexTransport(
		() => ({ modelEgress: newEgress(records) }),
		finished,
	);
	const response = await codexRequest(modelAccess);
	expect(response.status).toBe(200);
	expect(await response.text()).toContain("response.completed");
	expect(fixture.observations.get("127.0.0.1")).toMatchObject({
		requests: 1,
		authorizationHeaders: 1,
		paths: ["/responses"],
	});
	expect(records.map((entry) => entry.stage)).toContain("handed-off");
	expect(records.at(-1)).toMatchObject({
		stage: "terminal",
		outcome: "completed",
	});
	expect(finished).toEqual([expect.objectContaining({ phase: "succeeded" })]);
});

it("Responses: a refusal before W is recorded as not started", async () => {
	const records: P3EgressRecordV1[] = [];
	const finished: CodexModelRequestOutcome[] = [];
	const modelAccess = await codexTransport(
		() => ({
			modelEgress: newEgress(records, {
				resolvers: () => ["10.0.0.10"],
			}),
		}),
		finished,
	);
	const response = await codexRequest(modelAccess);
	expect(response.ok).toBe(false);
	expect(fixture.totals().connections).toBe(0);
	expect(finished).toEqual([
		expect.objectContaining({
			phase: "failed",
			failureCode: "request_not_started",
		}),
	]);
});
