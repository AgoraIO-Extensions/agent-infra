import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { acceptanceCancellation } from "../deploy/ack/acceptance-lifecycle.ts";
import { runAcceptance } from "../deploy/ack/acceptance-run.ts";
import { createAcceptanceSessionFlow } from "../deploy/ack/acceptance-session.ts";
import { signInEmployee } from "../deploy/ack/oidc-acceptance.ts";

const env = "fixture";
const origin = "https://fixture.invalid";
const userId = "synthetic-owner-raw";
const credentialId = "synthetic-credential-id";
const agentId = "synthetic-template-agent";
const featureAgent = "synthetic-feature-agent";
const hiddenAgent = "synthetic-agent-substitute";
const secret = "synthetic-sensitive-error";
const relayKey = "synthetic-relay-value";
const token = `papi_${"a".repeat(43)}`;
const now = Date.parse("2026-12-20T08:00:00Z");
const stamp = "20261220T080000Z";
const expiresAt = "2026-12-20T14:00:00.000Z";
const templates = ["codex", "claude", "opencode", "pi"];
const scopes = ["agent:create", "agent:read", "agent:use", "agent:manage"];
const prefix = `acceptance-${env}-`;

function fixture(mode, overrides = {}) {
	const trace = [];
	const keys = [];
	const stopped = [];
	const cancellation = acceptanceCancellation();
	function validCredential(body) {
		assert.deepEqual(body, { scopes, expiresAt });
		return {
			metadata: {
				credentialId,
				scopes,
				expiresAt,
				revokedAt: null,
			},
			credential: token,
			replayed: false,
		};
	}
	function projection() {
		const item = (agentId, name, owners, managementStatus = "available") => ({
			agentId,
			name,
			configuration: { owners },
			managementStatus,
		});
		return [
			item(
				agentId,
				prefix + (mode === "stop" ? "last-week" : `codex-${stamp}`),
				[{ userId }],
				mode === "pending" ? "pending_approval" : "available",
			),
			item("foreign", `${prefix}codex-${stamp}`, [{ userId: "someone-else" }]),
			item("shared", `${prefix}codex-${stamp}`, [
				{ userId },
				{ userId: "someone-else" },
			]),
			item("different-environment", `outside-codex-${stamp}`, [{ userId }]),
			item(hiddenAgent, `${prefix}features`, [{ userId }]),
			...(mode === "feature-cleanup"
				? [item(featureAgent, `${prefix}features`, [{ userId }])]
				: []),
		];
	}
	async function syntheticRequest(method, path, options, release) {
		if (method === "GET" && path === "/api/v2/deployment/configuration") {
			trace.push("config");
			return {
				status: mode === "config-fail" ? 403 : 200,
				json: {
					templates: templates.map((templateId) => ({
						templateId,
						readiness: {
							state:
								mode === "not-ready" && templateId === "pi"
									? "pending"
									: "ready",
						},
					})),
				},
			};
		}
		if (method === "GET" && path === "/api/v2/me/relay-key") {
			trace.push("key");
			return {
				status: mode === "key-read" ? 500 : 200,
				json: mode === "key-unknown" ? {} : { isSet: mode === "existing" },
			};
		}
		if (method === "PUT" && path === "/api/v2/me/relay-key") {
			trace.push("put");
			assert.deepEqual(options.body, {
				expectedVersion: null,
				keyValue: relayKey,
			});
			await overrides.onRelayPut?.();
			return {
				status: mode === "key-put" ? 409 : 200,
				json: { isSet: true },
				code: secret,
			};
		}
		if (method === "POST" && path === "/api/v2/me/api-credentials") {
			trace.push("issue");
			keys.push(options.headers["idempotency-key"]);
			assert.equal(release, false);
			await overrides.onIssue?.();
			const json = validCredential(options.body);
			if (mode === "bad-meta") delete json.metadata;
			if (mode === "bad-issued") json.credential = "invalid";
			if (mode === "scope-drift") json.metadata.scopes = ["agent:create"];
			if (mode === "expiry-drift")
				json.metadata.expiresAt = "2030-01-01T00:00:00.000Z";
			return { status: mode === "issue-fail" ? 500 : 201, json };
		}
		if (
			method === "DELETE" &&
			path === `/api/v2/me/api-credentials/${credentialId}`
		) {
			trace.push("revoke");
			assert.equal(release, true);
			keys.push(options.headers["idempotency-key"]);
			assert.notEqual(keys[0], keys[1]);
			assert.equal(options.signal, undefined);
			if (mode === "revoke-io") throw new Error(secret);
			return { status: mode === "revoke" || mode === "both-fail" ? 500 : 200 };
		}
		if (method === "GET" && path === "/api/v2/agents?scope=owner") {
			trace.push("agents");
			if (["list-io", "both-fail"].includes(mode)) throw new Error(secret);
			assert.equal(release, mode !== "stop");
			return { status: 200, json: { items: projection(), nextCursor: null } };
		}
		if (
			method === "POST" &&
			/^\/api\/v2\/agents\/[^/]+\/lifecycle$/u.test(path)
		) {
			trace.push("stop");
			assert.equal(release, mode !== "stop");
			assert.deepEqual(options.body, { schemaVersion: 1, command: "stop" });
			stopped.push(path.split("/")[4]);
			return { status: mode === "stop-fail" ? 500 : 202 };
		}
		throw new Error("UNEXPECTED_MOCK_ROUTE");
	}
	const options = {
		env,
		origin,
		relayKey,
		cancellation,
		boundOwnerId: mode === "unbound" ? "mismatch" : userId,
		templates: mode === "files" ? [] : mode === "subset" ? ["pi"] : templates,
		features: ["all", "files", "feature-cleanup"].includes(mode)
			? ["skills", "files"]
			: [],
		browser: mode === "all",
		keepAgents: mode === "keep",
		stopAgents: mode === "stop",
		loginOwner: async () => ({
			mode: "compatibility",
			user: { userId, name: mode === "other" ? "other" : "owner" },
		}),
		authenticatedHeaders: () => ({ cookie: secret }),
		ownedHeaders: () => ({ origin, cookie: secret }),
		request: (method, path, options) =>
			syntheticRequest(method, path, options, false),
		releaseRequest: (method, path, options) =>
			syntheticRequest(method, path, options, true),
		async templateJourney(template, input) {
			assert.equal(input.owner.userId, userId);
			assert.equal(input.token, token);
			assert.equal(input.stamp, stamp);
			trace.push(template);
			await overrides.onTemplate?.(input);
			if (mode === "template-io") throw new Error(secret);
			if (mode === "cancel") cancellation.cancel();
			return {
				stage:
					mode === "third-fail" && template === "opencode"
						? "message"
						: "passed",
				passed: mode !== "third-fail" || template !== "opencode",
				agentId,
				agent: "b3d6206ef864dab6",
				conversation: "3a51205496d980a9",
				seconds: 4.6,
				agentReadySeconds: 1.1,
				sessionReadySeconds: 0.7,
				replyMatched: true,
				model: {
					endpointId: "model-endpoint",
					modelId: "model-ref",
					reasoningLevel: "high",
					extra: secret,
				},
				sse: {
					status: 200,
					executionId: "trusted/execution",
					startedAt: now,
					sentAt: now + 1,
					deadlineAt: now + 10,
					endedAt: now + 5,
					outcome: "SSE_MATCHED",
					confirmedCursor: "original.opaque/cursor",
					cursorKind: "Last-Event-ID",
					reconnects: 1,
					reconnectLimit: 3,
					reloads: 0,
					streamText: secret,
					attempts: [
						{
							startedAt: now,
							cursor: "prior.cursor",
							status: 200,
							traceId: null,
							requestId: null,
							body: secret,
						},
					],
					frames: [
						{ receivedAt: now + 4, type: "text.delta", payload: secret },
					],
					textDeltas: 1,
					terminal: "completed",
					firstDeltaSeconds: 0.3,
					completedSeconds: 0.9,
				},
				debug: secret,
			};
		},
		async browserJourneys(results) {
			trace.push("browser");
			for (const result of Object.values(results)) {
				assert.equal(result.agentId, agentId);
				result.browser = {
					stage: "passed",
					passed: true,
					seconds: 3,
					replySeconds: 2,
					createStatus: 201,
					submitStatus: 202,
					debug: secret,
				};
			}
		},
		featureJourneys: {
			async ensureAgent() {
				trace.push("feature");
				return featureAgent;
			},
			async files({ agentId: candidate }) {
				assert.equal(candidate, featureAgent);
				trace.push("files");
				return {
					stage: "passed",
					passed: true,
					completedSeconds: 3.4,
					debug: secret,
				};
			},
			async skills() {
				trace.push("skills");
				return {
					stage: "passed",
					passed: true,
					targetPath: ".agents/skills/fixture",
					syncedSeconds: 0.4,
				};
			},
		},
		loginBrowsers: [
			{
				async close() {
					trace.push("close");
				},
			},
		],
		desktop: {
			recordRecovery(value, expires) {
				assert.equal(value, stamp);
				assert.equal(expires, expiresAt);
				trace.push("recovery");
			},
			async close() {
				trace.push("desktop");
				if (mode === "cleanup") throw new Error(secret);
			},
		},
		now: () => now,
	};
	return {
		options,
		trace,
		stopped,
		cancellation,
		run: () => runAcceptance(options),
	};
}

const issuance = ["config", "key", "put", "recovery", "issue"];
const normal = [...issuance, ...templates];
const cleanup = ["revoke", "agents", "stop"];
const bothCloses = ["close", "desktop"];
const cases = [
	[
		"all",
		true,
		[...normal, "browser", "feature", "files", "skills", ...cleanup],
	],
	[
		"existing",
		true,
		["config", "key", "recovery", "issue", ...templates, ...cleanup],
	],
	["subset", true, [...issuance, "pi", ...cleanup]],
	["files", true, [...issuance, "feature", "files", "skills", ...cleanup]],
	["keep", true, [...normal, "revoke"]],
	["stop", true, ["agents", "stop", "stop"]],
	["unbound", false, [], "deployment-identities.json does not bind the Owner"],
	["config-fail", false, ["config"], "deployment configuration returned 403"],
	[
		"not-ready",
		false,
		["config"],
		'templates not ready: {"codex":"ready","claude":"ready","opencode":"ready","pi":"pending"}',
	],
	["key-read", false, ["config", "key"], "relay key read returned 500"],
	[
		"key-unknown",
		false,
		["config", "key"],
		"ACCEPTANCE_RELAY_KEY_STATE_UNKNOWN",
	],
	[
		"key-put",
		false,
		["config", "key", "put"],
		"relay key install returned 409",
	],
	["issue-fail", false, issuance, "API credential issue returned 500"],
	["bad-meta", false, issuance, "ACCEPTANCE_CREDENTIAL_METADATA_INVALID"],
	[
		"bad-issued",
		false,
		[...issuance, "revoke"],
		"ACCEPTANCE_CREDENTIAL_ISSUE_INVALID",
	],
	[
		"revoke",
		false,
		[...normal, ...cleanup],
		"ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED",
	],
	[
		"revoke-io",
		false,
		[...normal, ...cleanup],
		"ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED",
	],
	[
		"list-io",
		false,
		[...normal, "revoke", "agents"],
		"ACCEPTANCE_AGENT_CLEANUP_FAILED",
	],
	[
		"pending",
		false,
		[...normal, "revoke", "agents"],
		"ACCEPTANCE_AGENT_CLEANUP_PENDING",
	],
	[
		"stop-fail",
		false,
		[...normal, ...cleanup],
		"ACCEPTANCE_AGENT_CLEANUP_PENDING",
	],
	[
		"both-fail",
		false,
		[...normal, "revoke", "agents"],
		"ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED",
	],
	["third-fail", false, [...normal, ...cleanup]],
	["cancel", false, [...issuance, "codex", ...cleanup], "ACCEPTANCE_CANCELLED"],
	[
		"cleanup",
		false,
		[...normal, ...cleanup],
		"ACCEPTANCE_DESKTOP_CLEANUP_FAILED",
	],
	["other", false, [], "ACCEPTANCE_OWNER_REQUIRED"],
	[
		"scope-drift",
		false,
		[...issuance, "revoke"],
		"ACCEPTANCE_CREDENTIAL_ISSUE_INVALID",
	],
	[
		"expiry-drift",
		false,
		[...issuance, "revoke"],
		"ACCEPTANCE_CREDENTIAL_ISSUE_INVALID",
	],
	[
		"template-io",
		false,
		[...issuance, "codex", ...cleanup],
		"ACCEPTANCE_RUN_FAILED",
	],
];

for (const [mode, passed, trace, error] of cases) {
	test(`accept run ${mode} retains the expected operations and receipt`, async () => {
		const f = fixture(mode);
		const receipt = await f.run();
		assert.deepEqual(
			[receipt.passed, receipt.error, f.trace],
			[passed, error, [...trace, ...bothCloses]],
		);
		assert.equal(receipt.finishedAt, new Date(now).toISOString());
		const verified = !["unbound", "other"].includes(mode);
		assert.deepEqual(
			[
				receipt.subjectCount,
				receipt.primarySubjectVerified,
				receipt.humanOwnerVerified,
			],
			[verified ? 1 : 0, verified, false],
		);
		const json = JSON.stringify(receipt);
		for (const privateValue of [
			agentId,
			featureAgent,
			hiddenAgent,
			credentialId,
			userId,
			relayKey,
			secret,
			token,
		]) {
			assert.equal(json.includes(privateValue), false);
		}
		if (mode === "all") {
			assert.deepEqual(Object.keys(receipt.templates), templates);
			assert.deepEqual(Object.keys(receipt.features), ["files", "skills"]);
			assert.deepEqual(receipt.templates.pi.browser, {
				stage: "passed",
				passed: true,
				error: undefined,
				seconds: 3,
				replySeconds: 2,
				createStatus: 201,
				submitStatus: 202,
			});
			for (const row of [
				...Object.values(receipt.templates),
				...Object.values(receipt.features),
			]) {
				assert.equal(Object.hasOwn(row, "resumed"), false);
			}
			const { sse, seconds, agentReadySeconds, sessionReadySeconds } =
				receipt.templates.pi;
			assert.deepEqual(
				[
					seconds,
					agentReadySeconds,
					sessionReadySeconds,
					sse.executionId,
					sse.confirmedCursor,
					sse.firstDeltaSeconds,
				],
				[4.6, 1.1, 0.7, "trusted/execution", "original.opaque/cursor", 0.3],
			);
			assert.deepEqual(receipt.recovery, {
				stamp,
				credentialExpiresAt: expiresAt,
			});
			assert.equal(receipt.apiCredentialRevoked, true);
		}
		if (mode === "pending")
			assert.equal(receipt.stoppedAgents[0].pending, "pending_approval");
		if (mode === "stop-fail")
			assert.equal(receipt.stoppedAgents[0].status, 500);
		if (mode === "stop") assert.deepEqual(f.stopped, [agentId, hiddenAgent]);
		else assert.ok(f.stopped.every((id) => id === agentId));
		if (mode === "third-fail")
			assert.equal(receipt.templates.opencode.passed, false);
		if (mode === "cancel") assert.deepEqual(receipt.templates, {});
	});
}

test("the receipt includes only positive resume markers for each journey", async () => {
	const f = fixture("all");
	const { templateJourney, browserJourneys, featureJourneys } = f.options;
	f.options.templateJourney = async (template, input) => ({
		...(await templateJourney(template, input)),
		resumed: template === "codex",
	});
	f.options.browserJourneys = async (results) => {
		await browserJourneys(results);
		results.pi.browser.resumed = true;
		results.codex.browser.resumed = false;
	};
	f.options.featureJourneys = {
		...featureJourneys,
		files: async (input) => ({
			...(await featureJourneys.files(input)),
			resumed: true,
		}),
		skills: async () => ({
			...(await featureJourneys.skills()),
			resumed: false,
		}),
	};
	const receipt = await f.run();
	assert.equal(receipt.passed, true);
	assert.equal(receipt.templates.codex.resumed, true);
	assert.equal(receipt.templates.pi.browser.resumed, true);
	assert.equal(receipt.features.files.resumed, true);
	for (const row of [
		receipt.templates.pi,
		receipt.templates.codex.browser,
		receipt.features.skills,
	]) {
		assert.equal(Object.hasOwn(row, "resumed"), false);
	}
});

test("the release scope stops the selected Feature Agent by ID", async () => {
	const f = fixture("feature-cleanup");
	assert.equal((await f.run()).passed, true);
	assert.deepEqual(f.stopped, [agentId, featureAgent]);
});

test("the real Session journey's fixed refusal remains visible and never submits", async () => {
	const f = fixture("existing");
	f.options.templates = ["codex"];
	const paths = [];
	const flow = createAcceptanceSessionFlow({
		async request(method, path) {
			paths.push([method, path]);
			if (path.endsWith("/model-candidates"))
				return {
					status: 200,
					json: {
						candidates: [
							{
								modelId: "model-ref",
								endpointId: "model-endpoint",
								reasoningLevels: ["high"],
							},
						],
					},
				};
			if (path.endsWith("/conversations"))
				return { status: 201, json: { conversationId: "fixture" } };
			if (path === "/api/v2/conversations/fixture")
				return { status: 200, json: { sessionAvailability: "unavailable" } };
			assert.equal(path, `/api/v2/agents/${agentId}`);
			return {
				status: 200,
				json: {
					schemaVersion: 2,
					agentId,
					name: "fixture-agent",
					managementStatus: "available",
					serviceAvailability: "ready",
					source: { kind: "standard", templateId: "codex" },
					configuration: { owners: [{ userId }], availability: [] },
				},
			};
		},
		authenticatedHeaders: f.options.authenticatedHeaders,
		ownedHeaders: f.options.ownedHeaders,
		cancellation: f.cancellation,
		openEvents: () =>
			assert.fail("refused Session must not open an event stream"),
	});
	f.options.templateJourney = (templateId, input) =>
		flow.runTemplateJourney(input.owner, {
			agentName: "fixture-agent",
			idempotencyKey: "fixture-application",
			templateId,
			relayKey: input.relayKey,
			settings: {
				modelId: "model-ref",
				reasoningLevel: "high",
				preferredModelId: "model-ref",
			},
			createAgent: async () => agentId,
			waitAgentReady: async () => {},
		});
	const receipt = await f.run();
	assert.deepEqual(
		[
			receipt.passed,
			receipt.templates.codex.stage,
			receipt.templates.codex.error,
			receipt.apiCredentialRevoked,
		],
		[false, "conversation", "session unavailable", true],
	);
	assert.deepEqual(paths, [
		["POST", "/api/v2/agent-applications/model-candidates"],
		["GET", `/api/v2/agents/${agentId}`],
		["POST", `/api/v1/agents/${agentId}/conversations`],
		["GET", "/api/v2/conversations/fixture"],
	]);
	assert.equal(JSON.stringify(receipt).includes(agentId), false);
});

for (const [where, begin, end] of [
	["onIssue", issuance, ["revoke", "agents", "stop", ...bothCloses]],
	["onRelayPut", ["config", "key", "put"], bothCloses],
	[
		"onTemplate",
		[...issuance, "codex"],
		["revoke", "agents", "stop", ...bothCloses],
	],
]) {
	test(`cancel waits for the admitted write at ${where} before any release`, async () => {
		const entered = Promise.withResolvers();
		const complete = Promise.withResolvers();
		const pause = () => {
			entered.resolve();
			return complete.promise;
		};
		const f = fixture("all", {
			[where]:
				where === "onTemplate"
					? ({ cancellation }) => cancellation.request("POST", pause)
					: pause,
		});
		const run = f.run();
		await entered.promise;
		f.cancellation.cancel();
		await Promise.resolve();
		assert.deepEqual(f.trace, begin);
		complete.resolve();
		const receipt = await run;
		assert.equal(receipt.error, "ACCEPTANCE_CANCELLED");
		assert.deepEqual(f.trace, [...begin, ...end]);
		assert.deepEqual(receipt.templates, {});
	});
}

for (const rejectedClose of [false, true]) {
	test(`cancel drains the admitted browser step even when its close ${rejectedClose ? "rejects" : "succeeds"}`, async () => {
		const f = fixture("all");
		const started = Promise.withResolvers();
		const cleanupStarted = Promise.withResolvers();
		const finishClose = Promise.withResolvers();
		const finishCreate = Promise.withResolvers();
		let creation;
		const close = async () => {
			f.trace.push("browser-close-start");
			cleanupStarted.resolve();
			await finishClose.promise;
			f.trace.push("browser-close-done");
		};
		f.options.browserJourneys = async (results, _owner, cancellation) => {
			creation = cancellation.request("POST", async () => {
				f.trace.push("browser-create");
				started.resolve();
				await finishCreate.promise;
				f.trace.push("browser-write-settled");
			});
			try {
				await cancellation
					.untilCancelled(() => creation)
					.catch(() => undefined);
				if (!cancellation.signal.aborted) f.trace.push("browser-submit");
			} finally {
				await close();
			}
			if (rejectedClose) throw new Error(secret);
			results.codex.browser = { stage: "passed", passed: true };
		};
		const settled = f.run().then((receipt) => {
			f.trace.push("receipt");
			return receipt;
		});
		try {
			await started.promise;
			f.cancellation.cancel();
			await cleanupStarted.promise;
			await nextTurn();
			assert.deepEqual(f.trace, [
				...normal,
				"browser-create",
				"browser-close-start",
			]);
			finishCreate.resolve();
			await creation;
			await nextTurn();
			assert.deepEqual(f.trace, [
				...normal,
				"browser-create",
				"browser-close-start",
				"browser-write-settled",
			]);
		} finally {
			finishCreate.resolve();
			finishClose.resolve();
			await settled;
		}
		const receipt = await settled;
		assert.deepEqual(f.trace, [
			...normal,
			"browser-create",
			"browser-close-start",
			"browser-write-settled",
			"browser-close-done",
			...cleanup,
			...bothCloses,
			"receipt",
		]);
		assert.equal(receipt.passed, false);
		assert.equal(receipt.error, "ACCEPTANCE_CANCELLED");
		assert.equal(receipt.apiCredentialRevoked, true);
		assert(
			Object.values(receipt.templates).every(
				({ browser }) => browser === undefined,
			),
		);
		assert.equal(receipt.features, undefined);
		for (const value of [token, relayKey, userId, agentId, secret]) {
			assert(!JSON.stringify(receipt).includes(value));
		}
	});
}

test("an ordinary browser rejection releases once after the step ends and stays redacted", async () => {
	const f = fixture("all");
	f.options.browserJourneys = async () => {
		f.trace.push("browser-rejected");
		throw new Error(secret);
	};
	const receipt = await f.run();
	assert.deepEqual(f.trace, [
		...normal,
		"browser-rejected",
		...cleanup,
		...bothCloses,
	]);
	assert.equal(receipt.passed, false);
	assert.equal(receipt.error, "ACCEPTANCE_RUN_FAILED");
	assert(!JSON.stringify(receipt).includes(secret));
});

test("cancellation can still abandon a pending non-browser read", async () => {
	const started = Promise.withResolvers();
	const complete = Promise.withResolvers();
	const f = fixture("existing", {
		onTemplate({ cancellation }) {
			return cancellation.request("GET", () => {
				started.resolve();
				return complete.promise;
			});
		},
	});
	const run = f.run();
	await started.promise;
	f.cancellation.cancel();
	try {
		await nextTurn();
		assert.deepEqual(f.trace, [
			"config",
			"key",
			"recovery",
			"issue",
			"codex",
			...cleanup,
			...bothCloses,
		]);
	} finally {
		complete.resolve();
	}
	const receipt = await run;
	assert.equal(receipt.error, "ACCEPTANCE_CANCELLED");
	assert.deepEqual(receipt.templates, {});
});

async function employee(name = "owner", verified = userId) {
	const popup = Promise.withResolvers();
	const page = {
		bringToFront: async () => {},
		goto: async () => {},
		waitForURL: async (check) => assert.equal(check(new URL(origin)), true),
		waitForEvent: (_event, { predicate }) =>
			popup.promise.then((result) => {
				assert.equal(predicate(result), true);
				return result;
			}),
		evaluate: async (_fn, { document }) =>
			popup.resolve({
				url: () => document,
				evaluate: async (_fn, options) =>
					!options.url
						? options.document === document
						: { status: 200, json: { user: { userId: verified } } },
			}),
	};
	return signInEmployee({
		chromium: {
			launch: async () => ({
				newContext: async () => ({ newPage: async () => page }),
				close: async () => {},
			}),
		},
		origin,
		name,
		expectedUserId: verified,
		address: "127.0.0.1",
		browsers: [],
	});
}

test("human OIDC verification stays separate from deployment subject binding", async () => {
	const verified = await employee();
	for (const [login, binding, expected] of [
		[verified, userId, [true, 1, true, undefined]],
		[
			verified,
			"different-user",
			[false, 0, true, "deployment-identities.json does not bind the Owner"],
		],
		[
			{ ...verified },
			userId,
			[false, 0, false, "ACCEPTANCE_OWNER_OIDC_UNVERIFIED"],
		],
		[
			await employee("other"),
			userId,
			[false, 0, false, "ACCEPTANCE_OWNER_REQUIRED"],
		],
	]) {
		const f = fixture("existing");
		f.options.boundOwnerId = binding;
		f.options.loginOwner = async () => ({ mode: "oidc", user: login });
		const receipt = await f.run();
		assert.deepEqual(
			[
				receipt.passed,
				receipt.subjectCount,
				receipt.humanOwnerVerified,
				receipt.error,
			],
			expected,
		);
		if (!receipt.passed) assert.deepEqual(f.trace, bothCloses);
	}
});
