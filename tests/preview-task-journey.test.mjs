import assert from "node:assert/strict";
import { test } from "node:test";
import { runPreviewTaskJourney } from "../deploy/ack/preview-task-acceptance.ts";
import { runTaskJourney } from "../deploy/ack/preview-task-journey.ts";
import { stepErrorCodes } from "../deploy/ack/step-error-codes.ts";

const task = {
	conversationId: "c-original",
	executionId: "e-original",
	messageId: "m-original",
};
const completed = {
	schemaVersion: 1,
	...task,
	status: "completed",
	output: "READY",
	events: [
		{
			kind: "event",
			...task,
			type: "execution.operation",
			payload: {
				kind: "model",
				phase: "completed",
				operationRef: "op",
				attemptRef: "attempt",
				model: { modelId: "fixture" },
			},
		},
		{ kind: "event", ...task, type: "text.delta", payload: { text: "READY" } },
	],
};
const params = {
	origin: "https://preview.example.test",
	agentId: "agent-demo",
	owner: "fixture",
	key: "accept-1",
};

test("a preview acceptance checkpoint runs before reading the admitted Task", async () => {
	const calls = [];
	const result = await runPreviewTaskJourney({
		...params,
		retainAdmission(sample) {
			calls.push("checkpoint");
			assert.equal(sample.executionId, task.executionId);
		},
		request: async (url, options) => {
			calls.push(options.method);
			if (options.method === "POST")
				return Response.json(
					{ schemaVersion: 1, ...task, status: "accepted" },
					{ status: 202 },
				);
			return Response.json(completed);
		},
		verifyImage: async (conversation, execution) => {
			calls.push("image");
			return (
				conversation === task.conversationId && execution === task.executionId
			);
		},
	});
	assert.equal(result.passed, true);
	assert.deepEqual(calls, ["POST", "checkpoint", "GET", "image"]);
});

test("resuming a Task cannot submit or cancel and requires the selected image", async () => {
	const result = await runTaskJourney({
		...params,
		priorTask: task,
		request: async (url, options) => {
			assert.equal(options.method, "GET");
			assert.ok(url.pathname.endsWith("/" + task.executionId));
			return Response.json(completed);
		},
		verifyImage: async () => false,
	});
	assert.equal(result.passed, false);
	assert.equal(result.stage, "release-image");
	assert.equal(result.cancelRequested, undefined);
});

const unknownAdmissionError = "PREVIEW_TASK_ADMISSION_ERROR_UNKNOWN";
const officialError = {
	schemaVersion: 1,
	code: "RUNTIME_UNAVAILABLE",
	message: "fixture-credential synthetic user text private.example.test",
	retryable: true,
	traceId: "synthetic-trace",
};

async function failedSubmission(request, timeoutMs) {
	const calls = [];
	const result = await runPreviewTaskJourney({
		...params,
		timeoutMs,
		request: async (url, options) => {
			calls.push([
				options.method,
				url.pathname,
				options.headers["Idempotency-Key"],
			]);
			return request(options.signal);
		},
		retainAdmission: () => calls.push("checkpoint"),
		verifyImage: async () => calls.push("image"),
	});
	assert.deepEqual(calls, [
		["POST", "/api/v1/agents/agent-demo/tasks", "accept-1"],
	]);
	assert.equal(result.passed, false);
	assert.equal(result.sample, undefined);
	assert.equal(result.cancelRequested, undefined);
	return result;
}

test("failed Task submissions distinguish an official API code from unknown 503s in the command log", async (t) => {
	const log = t.mock.method(console, "error", () => {});
	const known = await failedSubmission(() =>
		Response.json(officialError, { status: 503 }),
	);
	const unknown = await failedSubmission(
		() =>
			new Response("<html>RUNTIME_UNAVAILABLE private.example.test</html>", {
				status: 503,
				headers: { "content-type": "text/html" },
			}),
	);
	const output = log.mock.calls.map(({ arguments: args }) => args.join(" "));
	assert.deepEqual(output, ["RUNTIME_UNAVAILABLE", unknownAdmissionError]);
	assert.deepEqual(stepErrorCodes(output.join("\n")), output);
	assert.deepEqual(known, unknown);
	assert.equal(known.admission.lastHttpStatus, 503);
	assert.equal(known.stage, "admission-unknown");
	assert.deepEqual(Object.keys(known.admission).sort(), [
		"agentSha256",
		"key",
		"lastHttpStatus",
	]);
});

test("unrecognized, malformed and oversized submission bodies log only the fixed fallback", async (t) => {
	const log = t.mock.method(console, "error", () => {});
	let oversizedCancelled = false;
	const chunk = Buffer.from(JSON.stringify(officialError));
	const oversized = new ReadableStream({
		start(controller) {
			controller.enqueue(chunk);
			controller.enqueue(Buffer.alloc(4_096, 32));
		},
		cancel() {
			oversizedCancelled = true;
		},
	});
	const unreadable = new Response(
		new ReadableStream({
			start(controller) {
				controller.error(new Error("private.example.test transport failure"));
			},
		}),
		{ status: 503, headers: { "content-type": "application/json" } },
	);
	const failures = [
		unreadable,
		Response.json(
			{
				...officialError,
				...task,
				code: "SECRET_FIXTURE_TOKEN",
				other: "RUNTIME_UNAVAILABLE",
			},
			{ status: 409, headers: { "x-diagnostic": "PRIVATE_HEADER" } },
		),
		new Response('{ "code": "RUNTIME_UNAVAILABLE"', {
			status: 503,
			headers: { "content-type": "application/json" },
		}),
		new Response(oversized, {
			status: 503,
			headers: { "content-type": "application/json" },
		}),
	];
	for (const response of failures) {
		const result = await failedSubmission(() => response);
		assert.equal(result.admission.lastHttpStatus, response.status);
		assert.equal(
			result.stage,
			response.status === 409 ? "admission-rejected" : "admission-unknown",
		);
	}
	assert.equal(oversizedCancelled, true);
	assert.deepEqual(
		log.mock.calls.map((call) => call.arguments),
		failures.map(() => [unknownAdmissionError]),
	);
});

test("a blocked error body stops at the POST deadline even if cancellation never settles", {
	timeout: 1_000,
}, async (t) => {
	const log = t.mock.method(console, "error", () => {});
	let cancelled = false;
	let postSignal;
	const hold = setTimeout(() => {}, 1_000);
	t.after(() => clearTimeout(hold));
	const result = await failedSubmission((signal) => {
		postSignal = signal;
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(Buffer.from(JSON.stringify(officialError)));
				},
				cancel() {
					cancelled = true;
					return new Promise(() => {});
				},
			}),
			{ status: 503, headers: { "content-type": "application/json" } },
		);
	}, 25);
	assert.equal(postSignal.aborted, true);
	assert.equal(cancelled, true);
	assert.equal(result.admission.lastHttpStatus, 503);
	assert.equal(result.stage, "admission-unknown");
	assert.deepEqual(
		log.mock.calls.map((call) => call.arguments),
		[[unknownAdmissionError]],
	);
});
