import assert from "node:assert/strict";
import test from "node:test";
import { createAcceptanceFeatures } from "../deploy/ack/acceptance-features.ts";
import { acceptanceCancellation } from "../deploy/ack/acceptance-lifecycle.ts";
import { createAcceptanceSessionFlow } from "../deploy/ack/acceptance-session.ts";
import protocol from "../packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json" with {
	type: "json",
};

const now = Date.parse("2026-12-20T00:00:00Z");
const future = new Date(now + 30 * 86_400_000).toISOString();
const expired = new Date(now - 1000).toISOString();
const owner = { userId: "fixture-owner" };
const name = "acceptance-fixture-features";
const agentId = "feature-agent";
const grantToken = "fixture.protected.grant";
const relay = "SYNTHETIC_RELAY_KEY_VALUE";
const privateError = "SYNTHETIC_PRIVATE_RESPONSE_BODY";
const packageDigest = "a".repeat(64);
const manifestDigest = "b".repeat(64);
const stamp = "20261220T000000Z";
const skillName = `acceptance-${stamp.toLowerCase()}`;
const contentPath =
	"/api/v1/conversations/conversation/files/test-file/content";
const emptyGrant = {
	schemaVersion: 1,
	tools: [],
	connections: [],
	fileRoots: [],
	networkOrigins: [],
	scripts: false,
};
const answerFor = (fault, secret) => (fault === "mismatch" ? "wrong" : secret);

function fixture({
	type,
	fault,
	cancellation = acceptanceCancellation(),
	intercept,
	send,
	realSession = false,
	authenticatedHeaders = () => ({ cookie: "fixture-auth" }),
	onReady,
} = {}) {
	const trace = [];
	const policy = {
		mediaTypes: ["text/plain", "TEXT/PLAIN"],
		maxBytes: 512,
		validityDays: 30,
		renewWithinDays: 5,
	};
	const saved = {
		services: [
			{ agentIds: fault === "miss" ? [] : [agentId] },
			{ agentIds: ["unrelated"] },
		],
	};
	const expiry = Date.parse(future);
	let secret;
	let tokenIndex = 0;
	let revision = 1;
	let time = now;
	const response = (status, json = {}) => ({ status, json });
	const projection = (id, behavior = fault) => ({
		schemaVersion: 2,
		name,
		agentId: id,
		managementStatus: "stopped",
		source: { kind: "standard", templateId: "codex" },
		configuration: {
			owners:
				behavior === "missing-owner"
					? undefined
					: behavior === "foreign"
						? [{ userId: "other" }]
						: behavior === "shared"
							? [owner, { userId: "other" }]
							: [owner],
			availability:
				behavior === "shared-use" ? [{ kind: "user", userId: "other" }] : [],
		},
	});
	const accepted = (body) => response(200, body);
	function details(path, options) {
		const id = path.split("/").at(-1);
		assert.equal(options.headers.cookie, "fixture-auth");
		return accepted(
			projection(
				fault === "detail-moves" ? "other-agent" : id,
				fault === "late-owner" ? "foreign" : "normal",
			),
		);
	}
	async function request(method, path, options) {
		trace.push({ method, path, key: options.headers["idempotency-key"] });
		const body = options.body ?? {};
		if (intercept) {
			const result = await intercept({ method, path, options, response });
			if (result !== undefined) return result;
		}
		if (path === "/api/v2/agent-applications" && method === "GET")
			return accepted({ items: [], nextCursor: null });
		if (path === "/api/v2/agent-applications" && method === "POST") {
			assert.deepEqual(options.headers, {
				cookie: "fixture-auth",
				origin: "https://fixture.invalid",
				"idempotency-key": name,
			});
			assert.equal(body.name, name);
			assert.equal(body.defaultRelayKey, relay);
			assert.deepEqual([body.availability, body.coOwnerIds], [[], []]);
			assert.equal(body.source.templateId, "codex");
			assert.equal(body.modelConfiguration.defaultOptionId, "endpoint:model");
			return response(201, {
				...projection("new"),
				status: "creating",
				applicant: owner,
				applicationId: "application-new",
			});
		}
		if (path.startsWith("/api/v2/agents?") || path === "/api/v2/agents") {
			if (fault === "create") return accepted({ items: [], nextCursor: null });
			if (fault === "pagination")
				return path.includes("?")
					? accepted({ items: [projection(agentId)], nextCursor: null })
					: accepted({ items: [], nextCursor: "fixture-page-two" });
			if (fault === "duplicate")
				return path.includes("?")
					? accepted({ items: [projection("duplicate")], nextCursor: null })
					: accepted({
							items: [projection(agentId)],
							nextCursor: "fixture-page-two",
						});
			if (fault === "cursor")
				return accepted({ items: [], nextCursor: "fixture-loop" });
			return accepted({ items: [projection(agentId)], nextCursor: null });
		}
		if (path === "/api/v2/agent-applications/model-candidates") {
			assert.equal(options.headers["idempotency-key"], name);
			return accepted({
				candidates: [
					{
						endpointId: "endpoint",
						modelId: "model",
						reasoningLevels: ["high"],
					},
				],
			});
		}
		if (path === `/api/v2/agents/${agentId}` || path === "/api/v2/agents/new")
			return details(path, options);
		if (path.endsWith("/lifecycle")) {
			assert.equal(options.headers.cookie, "fixture-auth");
			assert.equal(options.headers.origin, "https://fixture.invalid");
			assert.equal(options.headers.authorization, undefined);
			const contract =
				protocol.components.schemas.AgentLifecycleCommandRequestV1.oneOf[0]
					.properties;
			assert.equal(body.schemaVersion, contract.schemaVersion.const);
			assert.ok(contract.command.enum.includes(body.command));
			assert.deepEqual(body, { schemaVersion: 1, command: "restart" });
			return response(202);
		}
		if (path.endsWith("/file-limits")) {
			if (method === "GET") {
				if (fault === "deny") return response(403);
				if (fault === "fresh" || fault === "renew")
					return accepted({
						declaration: {
							revision: 7,
							maxBytes: 512,
							mediaTypes: ["text/plain"],
							expiresAt: fault === "fresh" ? future : expired,
						},
					});
				return response(404);
			}
			assert.equal(body.expectedRevision, fault === "renew" ? 7 : null);
			assert.deepEqual(body.declaration, {
				expiresAt: future,
				maxBytes: 512,
				mediaTypes: ["text/plain"],
			});
			return accepted({
				declaration: {
					revision: fault === "renew" ? 8 : 1,
					...body.declaration,
				},
			});
		}
		if (path.endsWith("/files/limits"))
			return accepted({
				mediaTypes: fault === "closed" ? [] : ["text/plain"],
				maxBytes: 512,
				expiresAt: future,
			});
		if (path.endsWith("/files")) {
			assert.equal(body.descriptor.name, "acceptance-token.txt");
			assert.match(body.descriptor.sha256, /^[a-f0-9]{64}$/u);
			return response(201, { fileId: "test-file" });
		}
		if (path.endsWith("/access")) {
			assert.equal(body.operation, "write");
			return accepted({
				path: contentPath,
				file: { fileId: "test-file" },
				accessId: "fixture-access",
				grant: fault === "missing-grant" ? undefined : { token: grantToken },
				expiresAt: fault === "expired-grant" ? expired : future,
			});
		}
		if (path === contentPath) {
			assert.equal(options.headers["x-platform-file-grant"], grantToken);
			assert.equal(options.headers["content-type"], "text/plain");
			const bytes = Buffer.from(options.raw);
			assert.equal(Number(options.headers["content-length"]), bytes.length);
			secret = bytes.toString().match(/FILETOKEN-[A-F0-9]+/u)[0];
			assert.equal(
				trace.find((row) => row.path.endsWith("/access")).key,
				`${trace.find((row) => row.path.endsWith("/files")).key}-access`,
			);
			if (fault === "grant-expires-after-put") time = expiry;
			return response(204);
		}
		if (path.endsWith("/complete")) {
			assert.equal(options.headers["x-platform-file-grant"], grantToken);
			assert.equal(body.accessId, "fixture-access");
			if (fault === "lost") throw new Error(privateError);
			return accepted({ fileId: "test-file", status: "available" });
		}
		if (path.endsWith("/skills/projects")) {
			assert.equal(body.organizationId, null);
			assert.equal(body.name, skillName);
			return response(201, { projectId: "project" });
		}
		if (path.endsWith("/projects/project/content")) {
			assert.equal(body.baseRevision, 0);
			assert.equal(body.files.length, 1);
			assert.equal(body.files[0].path, "SKILL.md");
			secret = body.files[0].content.match(/SKILLTOKEN-[A-F0-9]+/u)[0];
			return accepted({ revision: 1 });
		}
		if (path.endsWith("/projects/project/versions")) {
			assert.equal(body.visibility, "PRIVATE");
			assert.equal(body.contentRevision, 1);
			return response(201, {
				version: {
					state: fault === "unpublished" ? "pending_review" : "published",
					visibility: fault === "public" ? "MARKET" : "PRIVATE",
					provider: "my_library",
					version: "1.0.0",
					skillVersionId: "version",
					packageDigest,
					manifestDigest,
				},
			});
		}
		if (path.endsWith("/installations")) {
			assert.deepEqual(body, {
				principalType: "user",
				principalId: owner.userId,
				skillVersionId: "version",
			});
			return response(201, {
				installation: {
					...body,
					state: fault === "uninstalled" ? "failed" : "installed",
					principalId: fault === "wrong-principal" ? "other" : owner.userId,
				},
			});
		}
		if (path.endsWith("/current-version"))
			return accepted({
				agentId,
				agentVersion: "v1",
				configurationRevision: revision,
			});
		if (path.endsWith("/versions/v1/skills")) {
			if (method === "PUT") {
				assert.equal(body.expectedConfigurationRevision, revision);
				if (type === "skills")
					assert.deepEqual(body.bindings, [
						{ skillVersionId: "version", grant: emptyGrant },
					]);
				else assert.deepEqual(body.bindings, []);
				if (fault === "conflict") return response(409);
				revision += 1;
				return accepted({
					agentId,
					agentVersion: fault === "wrong-version" ? "v2" : "v1",
					configurationRevision: revision,
				});
			}
			const binding = {
				agentId,
				agentVersion: "v1",
				skillName,
				configurationRevision: revision,
				syncRevision: 2,
				skillVersion: { skillVersionId: "version" },
				grant: emptyGrant,
				state:
					fault === "revoked"
						? "revoked"
						: fault === "pending-sync"
							? "pending_sync"
							: "synced",
				appliedReceipt: {
					agentId,
					agentVersion: "v1",
					configurationRevision: revision,
					syncRevision: 2,
					skillVersionId:
						fault === "wrong-receipt" ? "other-version" : "version",
					skillName,
					packageDigest,
					manifestDigest,
					targetPath: `.agents/skills/${skillName}`,
					readOnly: true,
				},
			};
			return accepted({
				agentId,
				agentVersion: "v1",
				configurationRevision: revision,
				bindings: [binding],
			});
		}
		throw new Error(privateError);
	}
	const files = {
		readDeployment: () => saved,
		readLimits: () => policy,
		writeDeployment: (updated, mode) => {
			assert.equal(mode, 0o600);
			assert.deepEqual(updated, {
				services: [{ agentIds: [agentId] }, { agentIds: ["unrelated"] }],
			});
			assert.deepEqual(saved.services[0].agentIds, []);
			trace.push({ method: "projection", path: "file-deployment" });
		},
	};
	const ownedHeaders = () => ({
		cookie: "fixture-auth",
		origin: "https://fixture.invalid",
	});
	const sessionStub = {
		openConversation: async () => {
			trace.push({ method: "conversation", path: "new" });
			return {
				conversationId: "conversation",
				detailPath: "/api/v2/conversations/conversation",
				sessionReadySeconds: 0.5,
			};
		},
		sendAndWait: async (_user, _conversation, _prompt, attachments) => {
			trace.push({ method: "send", path: "message" });
			if (type === "files") assert.deepEqual(attachments, ["test-file"]);
			else assert.equal(attachments, undefined);
			if (send) return send();
			return {
				text: answerFor(fault, secret),
				sse: { outcome: "SSE_MATCHED" },
				completedSeconds: 1,
			};
		},
	};
	const flow = createAcceptanceFeatures({
		environment: "fixture",
		codex: { modelId: "model", reasoningLevel: "high" },
		request,
		cancellation,
		files,
		session: realSession
			? createAcceptanceSessionFlow({
					request,
					openEvents: () => {
						trace.push({ method: "stream", path: "events" });
						throw new Error(privateError);
					},
					cancellation,
					authenticatedHeaders,
					ownedHeaders,
					now: () => time,
				})
			: sessionStub,
		authenticatedHeaders,
		ownedHeaders,
		waitAgentReady: async () => {
			trace.push({ method: "ready", path: "agent" });
			await onReady?.();
		},
		sleep: async (ms) => {
			time += fault === "pending-sync" ? 600_000 : ms;
		},
		now: () => time,
		uuid: () =>
			`11111111-1111-4111-8111-${String(++tokenIndex).padStart(12, "0")}`,
	});
	return {
		flow,
		trace,
		writes: () => trace.filter((row) => ["POST", "PUT"].includes(row.method)),
	};
}

const oldPaths = [
	["files", "ok", "passed", true, 7, 1],
	["files", "miss", "allowlist", false, 0, 0],
	["files", "deny", "limits", false, 0, 0],
	["files", "closed", "conversation", false, 3, 0],
	["files", "lost", "upload", false, 7, 0],
	["files", "mismatch", "reply", false, 7, 1],
	["skills", "ok", "passed", true, 5, 1],
	["skills", "unpublished", "publish", false, 3, 0],
	["skills", "uninstalled", "install", false, 4, 0],
	["skills", "conflict", "bind", false, 5, 0],
	["skills", "revoked", "sync", false, 5, 0],
	["skills", "mismatch", "reply", false, 5, 1],
];
for (const [type, fault, stage, passed, writes, sends] of oldPaths) {
	test(`original ${type} path ${fault} preserves its stage, writes and sends`, async () => {
		const f = fixture({ type, fault });
		const result =
			type === "files"
				? await f.flow.filesJourney(agentId, owner)
				: await f.flow.skillsJourney(agentId, owner, stamp);
		assert.deepEqual([result.stage, result.passed], [stage, passed]);
		assert.equal(f.writes().length, writes);
		assert.equal(f.trace.filter((row) => row.method === "send").length, sends);
		assert.doesNotMatch(
			JSON.stringify(result),
			/FILETOKEN|SKILLTOKEN|SYNTHETIC|fixture\.protected\.grant/u,
		);
		if (type === "files" && fault === "ok") {
			assert.deepEqual(
				Object.values(result.limits).map((row) => row.action),
				["created", "created", "created"],
			);
			assert.equal(result.replyMatched, true);
		}
		if (type === "skills" && fault === "ok") {
			assert.deepEqual(result.version, {
				state: "published",
				provider: "my_library",
			});
			assert.equal(result.targetPath, `.agents/skills/${skillName}`);
			assert.equal(result.replyMatched, true);
		}
		if (fault === "miss")
			assert.match(result.error, /run deploy, then accept again/u);
	});
}

for (const fault of ["create", "stopped"]) {
	test(`original unique Agent ${fault} path retains its ID and two mutations`, async () => {
		const f = fixture({ fault });
		assert.equal(
			await f.flow.ensureFeatureAgent(owner, relay),
			fault === "create" ? "new" : agentId,
		);
		assert.equal(f.writes().length, 2);
		assert.equal(f.trace.filter((row) => row.method === "ready").length, 1);
	});
}

test("a known feature application resumes with readback and no additional writes", async () => {
	const application = {
		schemaVersion: 2,
		name,
		agentId: "new",
		applicationId: "application-known",
		applicant: owner,
		source: { kind: "standard", templateId: "codex" },
		configuration: { owners: [owner], availability: [] },
	};
	const f = fixture({
		fault: "create",
		intercept({ method, path, response }) {
			if (method === "GET" && path === "/api/v2/agent-applications")
				return response(200, {
					items: [{ ...application, status: "pending_approval" }],
					nextCursor: null,
				});
			if (
				method === "GET" &&
				path === "/api/v2/agent-applications/application-known"
			)
				return response(200, { ...application, status: "creating" });
		},
	});
	assert.equal(await f.flow.ensureFeatureAgent(owner, relay), "new");
	assert.deepEqual(f.writes(), []);
});

for (const fault of ["shared", "foreign"]) {
	test(`old client attempted two writes to the ${fault} Agent and the migrated flow sends zero`, async () => {
		const f = fixture({ fault });
		await assert.rejects(
			f.flow.ensureFeatureAgent(owner, relay),
			/ACCEPTANCE_FEATURE_AGENT_OWNERSHIP_MISMATCH/u,
		);
		assert.deepEqual(f.writes(), []);
		assert.equal(
			f.trace.some((row) => row.method === "ready"),
			false,
		);
	});
}

const sessionFailures = [
	[
		"session unavailable",
		{ status: 200, json: { sessionAvailability: "unavailable" } },
	],
	[
		"conversation read returned 403",
		{ status: 403, code: privateError, json: { message: privateError } },
	],
	[
		"conversation creation returned 403 AUTHORIZATION_REVOKED",
		undefined,
		{
			status: 403,
			code: "AUTHORIZATION_REVOKED",
			json: { message: privateError },
		},
	],
	[
		"conversation creation returned 403",
		undefined,
		{ status: 403, code: privateError, json: { message: privateError } },
	],
];
for (const type of ["files", "skills"]) {
	for (const [
		error,
		detail,
		creation = { status: 201, json: { conversationId: "conversation" } },
	] of sessionFailures) {
		test(`${type} with real session retains only the safe failure "${error}"`, async () => {
			const f = fixture({
				type,
				realSession: true,
				intercept: ({ method, path }) => {
					if (
						method === "POST" &&
						path === `/api/v1/agents/${agentId}/conversations`
					)
						return creation;
					if (method === "GET" && path === "/api/v2/conversations/conversation")
						return detail;
				},
			});
			const result =
				type === "files"
					? await f.flow.filesJourney(agentId, owner)
					: await f.flow.skillsJourney(agentId, owner, stamp);
			assert.deepEqual(
				[result.stage, result.passed, result.error],
				[type === "files" ? "conversation" : "reply", false, error],
			);
			assert.doesNotMatch(
				JSON.stringify(result),
				new RegExp(privateError, "u"),
			);
			assert.equal(
				f.trace.filter(
					({ path }) => path === `/api/v1/agents/${agentId}/conversations`,
				).length,
				1,
			);
			assert.equal(
				f.trace.filter(
					({ path }) => path === "/api/v2/conversations/conversation",
				).length,
				detail ? 1 : 0,
			);
			assert.equal(
				f.trace.some(
					({ path, method }) =>
						path.endsWith("/messages") || method === "stream",
				),
				false,
			);
		});
	}
	test(`${type} redacts an unknown session exception`, async () => {
		const f = fixture({
			type,
			send: () => {
				throw new Error(privateError);
			},
		});
		const result =
			type === "files"
				? await f.flow.filesJourney(agentId, owner)
				: await f.flow.skillsJourney(agentId, owner, stamp);
		assert.deepEqual(
			[result.stage, result.passed, result.error],
			["reply", false, "ACCEPTANCE_FEATURE_FAILED"],
		);
		assert.doesNotMatch(JSON.stringify(result), new RegExp(privateError, "u"));
	});
}

for (const hook of ["authenticatedHeaders", "onReady"]) {
	test(`Agent provisioning redacts an unknown ${hook} exception`, async () => {
		const f = fixture({
			[hook]: () => {
				throw new Error(privateError);
			},
		});
		await assert.rejects(f.flow.ensureFeatureAgent(owner, relay), {
			message: "ACCEPTANCE_FEATURE_FAILED",
		});
		assert.equal(f.writes().length, hook === "authenticatedHeaders" ? 0 : 2);
	});
}

test("Agent provisioning preserves cancellation while waiting for readiness", async () => {
	const cancellation = acceptanceCancellation();
	const readiness = Promise.withResolvers();
	const entered = Promise.withResolvers();
	const f = fixture({
		cancellation,
		onReady: () => {
			entered.resolve();
			return readiness.promise;
		},
	});
	const result = f.flow.ensureFeatureAgent(owner, relay);
	await entered.promise;
	cancellation.cancel();
	await assert.rejects(result, (error) => error === cancellation.signal.reason);
	readiness.resolve();
	await cancellation.settleWrites();
	assert.equal(f.writes().length, 2);
});

test("Agent selection reads later pages and rejects ambiguity, loops and drift before any write", async () => {
	const paged = fixture({ fault: "pagination" });
	assert.equal(await paged.flow.ensureFeatureAgent(owner, relay), agentId);
	assert.deepEqual(
		paged.trace.slice(0, 3).map((row) => row.path),
		[
			"/api/v2/agents",
			"/api/v2/agents?cursor=fixture-page-two",
			`/api/v2/agents/${agentId}`,
		],
	);
	for (const fault of [
		"duplicate",
		"cursor",
		"late-owner",
		"detail-moves",
		"missing-owner",
		"shared-use",
	]) {
		const f = fixture({ fault });
		await assert.rejects(
			f.flow.ensureFeatureAgent(owner, relay),
			/ACCEPTANCE_FEATURE_AGENT_/u,
		);
		assert.deepEqual(f.writes(), [], fault);
	}
});

test("current declarations are kept and expired declarations renew against the stored revision", async () => {
	for (const [fault, action, writes] of [
		["fresh", "kept", 4],
		["renew", "renewed", 7],
	]) {
		const f = fixture({ type: "files", fault });
		const result = await f.flow.filesJourney(agentId, owner);
		assert.equal(result.passed, true, result.error);
		assert.deepEqual(
			Object.values(result.limits).map((row) => row.action),
			[action, action, action],
		);
		assert.equal(f.writes().length, writes);
	}
});

test("missing or expired upload access cannot write or complete an attachment", async () => {
	for (const fault of [
		"missing-grant",
		"expired-grant",
		"grant-expires-after-put",
	]) {
		const f = fixture({ type: "files", fault });
		const result = await f.flow.filesJourney(agentId, owner);
		assert.deepEqual(
			[result.stage, result.passed, result.error],
			["upload", false, "ACCEPTANCE_FILE_GRANT_INVALID"],
		);
		assert.equal(
			f.trace.filter((row) => row.path === contentPath).length,
			fault === "grant-expires-after-put" ? 1 : 0,
		);
		assert.equal(
			f.trace.some(
				(row) => row.path.endsWith("/complete") || row.method === "send",
			),
			false,
		);
	}
});

test("public, misinstalled and wrong-version Skills stop before a model request", async () => {
	for (const [fault, stage] of [
		["public", "publish"],
		["wrong-principal", "install"],
		["wrong-version", "bind"],
		["wrong-receipt", "sync"],
		["pending-sync", "sync"],
	]) {
		const f = fixture({ type: "skills", fault });
		const result = await f.flow.skillsJourney(agentId, owner, stamp);
		assert.deepEqual([result.stage, result.passed], [stage, false]);
		assert.equal(
			f.trace.some((row) => row.method === "send"),
			false,
		);
	}
});

test("cancellation waits for the admitted upload request and blocks completion and reply", async () => {
	const cancellation = acceptanceCancellation();
	const inFlight = Promise.withResolvers();
	const put = Promise.withResolvers();
	const f = fixture({
		type: "files",
		cancellation,
		intercept({ method, path }) {
			if (method !== "PUT" || path !== contentPath) return;
			inFlight.resolve();
			return put.promise;
		},
	});
	const run = f.flow.filesJourney(agentId, owner);
	await inFlight.promise;
	cancellation.cancel();
	const writes = cancellation.settleWrites();
	put.resolve({ status: 204 });
	await assert.rejects(run, /ACCEPTANCE_CANCELLED/u);
	assert.deepEqual(await writes, [
		{ status: "fulfilled", value: { status: 204 } },
	]);
	assert.equal(f.trace.filter((row) => row.path === contentPath).length, 1);
	assert.equal(
		f.trace.some(
			(row) => row.path.endsWith("/complete") || row.method === "send",
		),
		false,
	);
});
