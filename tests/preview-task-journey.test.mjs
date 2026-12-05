import assert from "node:assert/strict";
import { test } from "node:test";
import { runTaskJourney } from "../deploy/ack/preview-task-journey.ts";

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
	const result = await runTaskJourney({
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
