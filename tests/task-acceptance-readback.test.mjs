import assert from "node:assert/strict";
import test from "node:test";
import { taskAcceptanceReadback } from "../deploy/ack/task-acceptance-readback.ts";

const origin = "https://preview.example.test";
const credential = `papi_${"x".repeat(43)}`;
const ownerId = "employee-owner";
const agentId = "agent-a";
const conversationId = "conversation-a";
const executionId = "execution-a";
const identity = {
	schemaVersion: 1,
	credentialId: "fixture-credential",
	principal: { kind: "user", id: ownerId },
	scopes: ["agent:read", "agent:use"],
	expiresAt: null,
};
const agent = {
	schemaVersion: 2,
	agentId,
	configuration: { owners: [{ userId: ownerId }, { userId: "co-owner" }] },
};
const completed = {
	schemaVersion: 1,
	auditId: "audit-a",
	action: "task.status.changed",
	result: "completed",
	subject: { kind: "execution", subjectId: executionId },
	actor: { kind: "system", actorId: "worker-a" },
	executor: "platform_worker",
	agentId,
	conversationId,
	executionId,
	authorizationRecordId: "authorization-a",
	originalPrincipal: { kind: "user", id: ownerId },
};
const page = { items: [completed], nextCursor: null };

function fixture(overrides = {}) {
	const calls = [];
	const responses = { identity, agent, page, ...overrides };
	const readback = taskAcceptanceReadback({
		origin,
		credential,
		ownerId,
		request: async (url, init) => {
			calls.push(url);
			assert.equal(url.origin, origin);
			assert.equal(init.method, "GET");
			assert.equal(init.redirect, "error");
			assert.equal(init.cache, "no-store");
			assert.equal(init.credentials, "omit");
			assert.ok(init.signal instanceof AbortSignal);
			const headers = new Headers(init.headers);
			assert.equal(headers.get("authorization"), `Bearer ${credential}`);
			assert.equal(headers.has("cookie"), false);
			const value =
				url.pathname === "/api/v2/me/api-identity"
					? responses.identity
					: url.pathname === "/api/v2/agents/agent-a"
						? responses.agent
						: url.pathname === "/api/v1/audit"
							? responses.page
							: undefined;
			assert.notEqual(value, undefined);
			if (value instanceof Error) throw value;
			return value instanceof Response ? value : Response.json(value);
		},
	});
	return { ...readback, calls };
}

test("#5019 verifies the PAPI user, authoritative owners and completed scoped audit", async () => {
	const check = fixture();
	assert.equal(await check.ownsAgent(agentId), true);
	assert.equal(
		await check.completedByOwner(agentId, conversationId, executionId),
		true,
	);
	assert.deepEqual(
		check.calls.map((url) => url.pathname),
		["/api/v2/me/api-identity", "/api/v2/agents/agent-a", "/api/v1/audit"],
	);
	assert.deepEqual(Object.fromEntries(check.calls[2].searchParams), {
		agentId,
		executionId,
		action: "task.status.changed",
		result: "completed",
		principalKind: "user",
		principalId: ownerId,
		limit: "2",
	});
});

test("#5019 fails Agent ownership for a co-owner credential, application or incorrect Agent projection", async () => {
	for (const principal of [
		{ kind: "user", id: "co-owner" },
		{ kind: "application", id: ownerId },
		null,
	]) {
		const check = fixture({ identity: { ...identity, principal } });
		assert.equal(await check.ownsAgent(agentId), false);
		assert.equal(check.calls.length, 1);
	}
	for (const value of [
		{ ...agent, agentId: "other-agent" },
		{ ...agent, configuration: { owners: [{ userId: "co-owner" }] } },
		{ ...agent, configuration: { owners: [ownerId] } },
		{ ...agent, configuration: undefined },
		new Response("SYNTHETIC-PRIVATE-BODY", { status: 404 }),
	]) {
		assert.equal(await fixture({ agent: value }).ownsAgent(agentId), false);
	}
});

test("#5019 requires the complete projection of this execution and its original user", async () => {
	for (const patch of [
		{ originalPrincipal: { kind: "application", id: ownerId } },
		{ originalPrincipal: { kind: "user", id: "co-owner" } },
		{ originalPrincipal: null },
		{ authorizationRecordId: null },
		{ action: "task.api.access" },
		{ result: "failed" },
		{ result: "processing" },
		{ agentId: "other-agent" },
		{ conversationId: "other-conversation" },
		{ executionId: "other-execution" },
		{ subject: { kind: "execution", subjectId: "other-execution" } },
		{ subject: null },
		{ auditId: undefined },
		{ executor: undefined },
	]) {
		const check = fixture({
			page: { ...page, items: [{ ...completed, ...patch }] },
		});
		assert.equal(
			await check.completedByOwner(agentId, conversationId, executionId),
			false,
		);
	}
	for (const value of [
		{ ...page, items: [] },
		{ items: [completed] },
		{ ...page, items: [completed, completed] },
		{ ...page, nextCursor: "next" },
		{ ...page, items: {} },
		new Response("SYNTHETIC-PRIVATE-BODY", { status: 401 }),
		new Response("SYNTHETIC-PRIVATE-BODY", { status: 403 }),
		new Response("SYNTHETIC-PRIVATE-BODY", { status: 503 }),
		new Response("{SYNTHETIC-PRIVATE-BODY"),
		new Error("SYNTHETIC-PRIVATE-NETWORK-DETAIL"),
	]) {
		const check = fixture({ page: value });
		assert.equal(
			await check.completedByOwner(agentId, conversationId, executionId),
			false,
		);
	}
});

test("#5019 bounds JSON reads and fails closed without sending a credential to a different origin", async () => {
	let cancelled = false;
	const large = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(1024 * 1024 + 1));
			},
			cancel() {
				cancelled = true;
			},
		}),
	);
	const check = fixture({ page: large });
	assert.equal(
		await check.completedByOwner(agentId, conversationId, executionId),
		false,
	);
	assert.equal(cancelled, true);

	const controller = new AbortController();
	controller.abort();
	let attempts = 0;
	const options = {
		origin,
		credential,
		ownerId,
		signal: controller.signal,
		request: async () => {
			attempts += 1;
			throw new Error();
		},
	};
	assert.equal(await taskAcceptanceReadback(options).ownsAgent(agentId), false);
	const beforeInvalid = check.calls.length;
	assert.equal(await check.ownsAgent(".."), false);
	assert.equal(await check.ownsAgent(undefined), false);
	assert.equal(await check.completedByOwner(agentId, null, executionId), false);
	assert.equal(check.calls.length, beforeInvalid);
	assert.throws(
		() =>
			taskAcceptanceReadback({
				...options,
				origin: "http://preview.example.test",
			}),
		{ message: "TASK_ACCEPTANCE_READBACK_INPUT_INVALID" },
	);
	assert.throws(
		() => taskAcceptanceReadback({ ...options, origin: `${origin}/other` }),
		{ message: "TASK_ACCEPTANCE_READBACK_INPUT_INVALID" },
	);
	assert.equal(attempts, 0);
});
