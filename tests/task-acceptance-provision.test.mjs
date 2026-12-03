import assert from "node:assert/strict";
import test from "node:test";
import {
	acceptanceAgentBinding,
	provisionAcceptanceAgents,
} from "../deploy/ack/task-acceptance-provision.ts";
import { agentApiCreationIdsV1 } from "../packages/platform-core/src/agent-api-creation-ids.ts";

const origin = "https://acceptance.example.test";
const credential = `papi_${"U".repeat(43)}`;
const ownerId = "fixture-owner";
const application = { id: "fixture-app", credential: `papi_${"A".repeat(43)}` };
const templates = ["opencode", "codex", "claude", "pi"];
const options = {
	origin,
	ownerId,
	credential,
	inputFile: "/fixture/pinned-acceptance.json",
};
const bodies = Object.fromEntries(
	templates.map((templateId) => [
		templateId,
		{ schemaVersion: 3, source: { kind: "standard", templateId } },
	]),
);
const ownerIdentity = {
	schemaVersion: 1,
	credentialId: "owner-credential",
	principal: { kind: "user", id: ownerId },
};

function fixture(
	mode = "bound",
	principal = { kind: "application", id: application.id },
) {
	const posts = [];
	const accepted = new Set();
	const request = async (path, init) => {
		const url = new URL(path);
		const { pathname, searchParams } = url;
		const headers = new Headers(init.headers);
		const bearer = headers.get("authorization");
		assert.equal(url.origin, origin);
		assert.equal(init.redirect, "error");
		if (pathname === "/api/v2/me/api-identity") {
			assert.equal(init.method, "GET");
			return bearer === `Bearer ${credential}`
				? Response.json(ownerIdentity)
				: Response.json({}, { status: 401 });
		}
		if (pathname === "/api/v1/audit") {
			assert.equal(init.method, "GET");
			if (
				mode === "wrong-app" ||
				bearer !== `Bearer ${application.credential}` ||
				searchParams.get("principalKind") !== principal.kind ||
				searchParams.get("principalId") !== principal.id
			)
				return Response.json({}, { status: 403 });
			return Response.json({ items: [], nextCursor: null });
		}
		if (pathname === "/api/v2/agents") {
			assert.equal(init.method, "POST");
			assert.equal(
				bearer,
				`Bearer ${principal.kind === "user" ? credential : application.credential}`,
			);
			const key = headers.get("idempotency-key");
			const { agentId } = agentApiCreationIdsV1(principal, key);
			const replayed = accepted.has(key);
			accepted.add(key);
			posts.push({ key, body: init.body, replayed });
			const id =
				mode === "foreign-claude" && key.endsWith("-claude-v1")
					? "agent-foreign"
					: agentId;
			return Response.json(
				{ schemaVersion: 1, agentId: id, replayed },
				{ status: replayed ? 200 : 201 },
			);
		}
		assert.match(
			pathname,
			/^\/api\/v2\/agents\/agent_api_[a-f0-9]{64}\/state$/u,
		);
		return Response.json({
			schemaVersion: 1,
			agentId: pathname.split("/")[4],
			status: "available",
			serviceAvailability: "ready",
		});
	};
	return { request, posts };
}

test("the dedicated application uses the same four Agent keys, IDs and bodies across release runs", async () => {
	const { request, posts } = fixture();
	const first = await provisionAcceptanceAgents({
		...options,
		application,
		bodies,
		request,
	});
	const again = await provisionAcceptanceAgents({
		...options,
		application,
		bodies,
		request,
	});
	assert.deepEqual(again, first);
	assert.equal(Object.keys(first).length, 4);
	assert.equal(
		first.codex,
		"agent_api_f31b82452da172ee36d9fc581b675e0fc603ad8cde579ff6967407794d25d550",
	);
	assert.deepEqual(
		posts.slice(0, 4),
		templates.map((template) => ({
			key: `acceptance-prod-${template}-v1`,
			body: JSON.stringify(bodies[template]),
			replayed: false,
		})),
	);
	assert.deepEqual(
		posts.slice(4),
		posts.slice(0, 4).map((post) => ({ ...post, replayed: true })),
	);
});

test("wrong or mixed Owner/application credentials and mismatched materials cannot create Agents", async () => {
	const { request, posts } = fixture("wrong-app");
	await assert.rejects(
		provisionAcceptanceAgents({ ...options, application, bodies, request }),
		/TASK_ACCEPTANCE_PROVISION_PRINCIPAL_UNVERIFIED/u,
	);
	await assert.rejects(
		provisionAcceptanceAgents({
			...options,
			credential: application.credential,
			application,
			bodies,
			request,
		}),
		/TASK_ACCEPTANCE_READBACK_INPUT_INVALID/u,
	);
	await assert.rejects(
		provisionAcceptanceAgents({
			...options,
			ownerId: "unrelated-owner",
			application,
			bodies,
			request,
		}),
		/TASK_ACCEPTANCE_PROVISION_PRINCIPAL_UNVERIFIED/u,
	);
	await assert.rejects(
		provisionAcceptanceAgents({
			...options,
			application,
			bodies: { ...bodies, codex: bodies.pi },
			request,
		}),
		/TASK_ACCEPTANCE_PROVISION_INPUT_INVALID/u,
	);
	assert.deepEqual(posts, []);
});

test("a mismatched creation response preserves earlier confirmed Agents and stops later creates", async () => {
	const { request, posts } = fixture("foreign-claude");
	const agents = await provisionAcceptanceAgents({
		...options,
		application,
		bodies,
		request,
	});
	assert.deepEqual(Object.keys(agents), ["opencode", "codex"]);
	assert.deepEqual(
		posts.map(({ key }) => key),
		[
			"acceptance-prod-opencode-v1",
			"acceptance-prod-codex-v1",
			"acceptance-prod-claude-v1",
		],
	);
});

for (const error of ["ETIMEDOUT", "DEPENDENCY_UNAVAILABLE"]) {
	test(`first unresolved creation stops later template POSTs at its ${error} budget`, async (t) => {
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const { request: read } = fixture();
		const keys = [];
		const agentIds = await provisionAcceptanceAgents({
			...options,
			application,
			bodies,
			request: async (path, init) => {
				if (init.method !== "POST") return read(path, init);
				const key = new Headers(init.headers).get("idempotency-key");
				keys.push(key);
				if (key !== "acceptance-prod-opencode-v1") return read(path, init);
				now += 300_000;
				if (error === "ETIMEDOUT") {
					throw Object.assign(new Error("fixture timeout"), { code: error });
				}
				return Response.json(
					{
						schemaVersion: 1,
						code: error,
						retryable: true,
						message: "fixture dependency unavailable",
						traceId: "fixture-trace",
					},
					{ status: 503 },
				);
			},
		});
		assert.deepEqual(keys, ["acceptance-prod-opencode-v1"]);
		assert.deepEqual(agentIds, {});
	});
}

test("a bound Agent that fails readiness does not stop subsequent template creates", async () => {
	const { request: read, posts } = fixture();
	const claude = acceptanceAgentBinding({
		templateId: "claude",
		principalId: application.id,
	});
	const agents = await provisionAcceptanceAgents({
		...options,
		application,
		bodies,
		request: async (path, init) => {
			if (new URL(path).pathname === `/api/v2/agents/${claude.agentId}/state`) {
				return Response.json({
					schemaVersion: 1,
					agentId: claude.agentId,
					status: "creation_failed",
					serviceAvailability: null,
				});
			}
			return read(path, init);
		},
	});
	assert.deepEqual(Object.keys(agents), ["opencode", "codex", "pi"]);
	assert.deepEqual(
		posts.map(({ key }) => key),
		templates.map((id) => `acceptance-prod-${id}-v1`),
	);
});

test("p1 uses its human subject for the selected new Agent path and can recover the ID without a write", async () => {
	const previewRunKey = `accept-${"a".repeat(32)}`;
	const { request, posts } = fixture("bound", { kind: "user", id: ownerId });
	const selected = {
		...options,
		bodies: { pi: bodies.pi },
		previewRunKey,
		request,
	};
	const agents = await provisionAcceptanceAgents(selected);
	assert.deepEqual(Object.keys(agents), ["pi"]);
	const original = acceptanceAgentBinding({
		templateId: "pi",
		principalId: ownerId,
		previewRunKey,
	});
	assert.equal(original.agentId, agents.pi);
	assert.equal(original.idempotencyKey, `acceptance-p1-${previewRunKey}-pi`);
	assert.equal(posts.length, 1);
	assert.notEqual(
		acceptanceAgentBinding({
			templateId: "pi",
			principalId: ownerId,
			previewRunKey: `accept-${"b".repeat(32)}`,
		}).agentId,
		original.agentId,
	);
	await assert.rejects(
		provisionAcceptanceAgents({ ...selected, bodies }),
		/TASK_ACCEPTANCE_PROVISION_INPUT_INVALID/u,
	);
	assert.equal(posts.length, 1);
});

test("p1 does not certify an HTTP 200 replay as a new Agent", async () => {
	const { request, posts } = fixture("bound", { kind: "user", id: ownerId });
	const selected = {
		...options,
		bodies: { pi: bodies.pi },
		previewRunKey: `accept-${"a".repeat(32)}`,
		request,
	};
	assert.deepEqual(Object.keys(await provisionAcceptanceAgents(selected)), [
		"pi",
	]);
	assert.deepEqual(await provisionAcceptanceAgents(selected), {});
	assert.equal(posts.length, 2);
	assert.deepEqual(posts[1], { ...posts[0], replayed: true });
});
