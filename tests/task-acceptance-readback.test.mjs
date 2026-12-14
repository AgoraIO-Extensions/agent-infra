import assert from "node:assert/strict";
import test from "node:test";
import {
	acceptanceResultStage,
	agentTemplateImageMatches,
	taskAcceptanceReadback,
} from "../deploy/ack/task-acceptance-readback.ts";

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
const taskPath = `/api/v1/conversations/${conversationId}/tasks/${executionId}`;
const task = {
	schemaVersion: 1,
	conversationId,
	executionId,
	status: "completed",
	output: "READY",
	events: [],
};
const accepted = {
	schemaVersion: 1,
	auditId: "audit-a",
	action: "task.authorization.accepted",
	result: "accepted",
	subject: { kind: "execution", subjectId: executionId },
	actor: { kind: "user", actorId: ownerId },
	executor: null,
	agentId,
	conversationId,
	executionId,
	authorizationRecordId: "authorization-a",
	originalPrincipal: { kind: "user", id: ownerId },
};
const page = { items: [accepted], nextCursor: null };

function fixture(overrides = {}) {
	const calls = [];
	const responses = new Map([
		["/api/v2/me/api-identity", overrides.identity ?? identity],
		["/api/v2/agents/agent-a", overrides.agent ?? agent],
		[taskPath, overrides.task ?? task],
		["/api/v1/audit", overrides.page ?? page],
	]);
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
			const value = responses.get(url.pathname);
			assert.notEqual(value, undefined);
			if (value instanceof Error) throw value;
			return value instanceof Response ? value : Response.json(value);
		},
	});
	return { ...readback, calls };
}

test("#5019 binds Owner, completed Task and scoped acceptance audit using the same PAPI", async () => {
	const check = fixture();
	assert.equal(await check.ownsAgent(agentId), true);
	assert.equal(
		await check.completedByOwner(agentId, conversationId, executionId),
		true,
	);
	assert.deepEqual(
		check.calls.map((url) => url.pathname),
		[
			"/api/v2/me/api-identity",
			"/api/v2/agents/agent-a",
			taskPath,
			"/api/v1/audit",
		],
	);
	assert.deepEqual(Object.fromEntries(check.calls[3].searchParams), {
		agentId,
		executionId,
		action: "task.authorization.accepted",
		result: "accepted",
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

test("#5019 requires the authorization-bound audit of this execution and its original user", async () => {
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
		{ actor: { kind: "user", actorId: "co-owner" } },
		{ actor: { kind: "application", actorId: ownerId } },
		{ actor: null },
	]) {
		const check = fixture({
			page: { ...page, items: [{ ...accepted, ...patch }] },
		});
		assert.equal(
			await check.completedByOwner(agentId, conversationId, executionId),
			false,
		);
	}
	for (const value of [
		{ ...page, items: [] },
		{ items: [accepted] },
		{ ...page, items: [accepted, accepted] },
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

test("#5019 a matching audit never substitutes for the original completed Task", async () => {
	for (const value of [
		{ ...task, status: "processing" },
		{ ...task, status: "failed" },
		{ ...task, status: "cancelled" },
		{ ...task, schemaVersion: undefined },
		{ ...task, conversationId: "other-conversation" },
		{ ...task, executionId: "other-execution" },
		new Response("SYNTHETIC-PRIVATE-BODY", { status: 404 }),
		new Response("SYNTHETIC-PRIVATE-BODY", { status: 403 }),
		new Response("{SYNTHETIC-PRIVATE-BODY"),
	]) {
		const check = fixture({ task: value });
		assert.equal(
			await check.completedByOwner(agentId, conversationId, executionId),
			false,
		);
		assert.deepEqual(
			check.calls.map((url) => url.pathname),
			[taskPath],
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

test("application identity and Task evidence use its own credential while human Owner uses PAPI", async () => {
	const application = {
		id: "acceptance-app",
		credential: `papi_${"A".repeat(43)}`,
	};
	const calls = [];
	const check = taskAcceptanceReadback({
		origin,
		credential,
		ownerId,
		application,
		request: async (url, options) => {
			const token = new Headers(options.headers).get("authorization");
			calls.push([url, token]);
			if (url.pathname === "/api/v2/me/api-identity")
				return Response.json(identity);
			if (url.pathname === "/api/v2/agents/agent-a")
				return Response.json({
					...agent,
					source: { kind: "standard", templateId: "codex" },
				});
			if (url.pathname === taskPath) return Response.json(task);
			if (url.pathname !== "/api/v1/audit")
				throw new Error("unexpected endpoint");
			if (!url.searchParams.has("executionId"))
				return Response.json({ items: [], nextCursor: null });
			return Response.json({
				...page,
				items: [
					{
						...accepted,
						actor: { kind: "application", actorId: application.id },
						originalPrincipal: { kind: "application", id: application.id },
					},
				],
			});
		},
	});
	assert.equal(await check.ownsAgent(agentId, "codex"), true);
	assert.equal(await check.verifyBusinessPrincipal(agentId), true);
	assert.equal(
		await check.completedBySubject(agentId, conversationId, executionId),
		true,
	);
	assert.deepEqual(
		calls.map(([url, token]) => [url.pathname, token]),
		[
			["/api/v2/me/api-identity", `Bearer ${credential}`],
			["/api/v2/agents/agent-a", `Bearer ${credential}`],
			["/api/v1/audit", `Bearer ${application.credential}`],
			[taskPath, `Bearer ${application.credential}`],
			["/api/v1/audit", `Bearer ${application.credential}`],
		],
	);
	assert.equal(calls[2][0].searchParams.get("principalKind"), "application");
	assert.equal(calls[2][0].searchParams.get("principalId"), application.id);
	assert.equal(calls[2][0].searchParams.get("agentId"), agentId);
});

test("an Agent must have exactly one ready owned Pod pinned to the deployed image digest", () => {
	const workload = "agent-a51d7389ba2cb760d233154216317fce";
	const digest = `sha256:${"a".repeat(64)}`;
	const expected = `registry.example/agent-runtime-codex@${digest}`;
	const pod = {
		metadata: {
			name: `${workload}-0`,
			labels: { "agent-infra.agora.io/agent": workload },
			ownerReferences: [
				{
					apiVersion: "apps/v1",
					kind: "StatefulSet",
					name: workload,
					uid: "fixture-uid",
					controller: true,
				},
			],
		},
		spec: {
			serviceAccountName: workload,
			containers: [{ name: "agent", image: expected }],
		},
		status: {
			phase: "Running",
			containerStatuses: [
				{ name: "agent", ready: true, imageID: `containerd://${digest}` },
			],
		},
	};
	assert.equal(agentTemplateImageMatches([pod], agentId, expected), true);
	assert.equal(agentTemplateImageMatches([pod], "other", expected), false);
	assert.equal(agentTemplateImageMatches([pod, pod], agentId, expected), false);
	const drifted = structuredClone(pod);
	drifted.status.containerStatuses[0].imageID = `sha256:${"b".repeat(64)}`;
	assert.equal(agentTemplateImageMatches([drifted], agentId, expected), false);
	drifted.status.containerStatuses[0].imageID = digest;
	drifted.metadata.ownerReferences[0].name += "-foreign";
	assert.equal(agentTemplateImageMatches([drifted], agentId, expected), false);
});

test("application readback rejects a foreign original principal, actor, execution or current grant", async () => {
	const application = {
		id: "acceptance-app",
		credential: `papi_${"A".repeat(43)}`,
	};
	const entry = {
		...accepted,
		actor: { kind: "application", actorId: application.id },
		originalPrincipal: { kind: "application", id: application.id },
	};
	const fixtureFor = (record, grant = true) =>
		taskAcceptanceReadback({
			origin,
			credential,
			ownerId,
			application,
			request: async (url) => {
				if (url.pathname === taskPath) return Response.json(task);
				if (url.pathname !== "/api/v1/audit")
					throw new Error("unexpected endpoint");
				return grant
					? Response.json({ items: [record], nextCursor: null })
					: Response.json({}, { status: 403 });
			},
		});
	for (const record of [
		{ ...entry, originalPrincipal: { kind: "user", id: application.id } },
		{ ...entry, actor: { kind: "application", actorId: "foreign-app" } },
		{ ...entry, agentId: "foreign-agent" },
		{ ...entry, executionId: "foreign-execution" },
	])
		assert.equal(
			await fixtureFor(record).completedBySubject(
				agentId,
				conversationId,
				executionId,
			),
			false,
		);
	assert.equal(
		await fixtureFor(entry, false).verifyBusinessPrincipal(agentId),
		false,
	);
	assert.equal(
		await fixtureFor(entry, false).completedBySubject(
			agentId,
			conversationId,
			executionId,
		),
		false,
	);
});

test("#5510 classifies only bound observations from the expected templates", () => {
	const noSubject = {
		passed: false,
		subjectCount: 0,
		templates: { codex: false },
	};
	const templateFailure = { ...noSubject, subjectCount: 1 };
	assert.equal(
		acceptanceResultStage({ templates: {} }, noSubject),
		"ACCEPT_STAGE_NO_TEMPLATE_RESULTS",
	);
	assert.equal(
		acceptanceResultStage(
			{ templates: { unknown: { passed: true } } },
			noSubject,
		),
		"ACCEPT_STAGE_NO_TEMPLATE_RESULTS",
	);
	const receipt = { templates: { codex: { passed: false } } };
	assert.equal(
		acceptanceResultStage(receipt, noSubject),
		"ACCEPT_STAGE_NO_SUBJECTS",
	);
	assert.equal(
		acceptanceResultStage(receipt, templateFailure),
		"ACCEPT_STAGE_TEMPLATE_FAILED",
	);
	assert.equal(
		acceptanceResultStage(receipt, { passed: false, templates: {} }),
		undefined,
	);
});
