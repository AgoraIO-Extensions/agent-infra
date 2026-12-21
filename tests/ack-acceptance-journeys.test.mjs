import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { createAcceptanceHttpTransport } from "../deploy/ack/acceptance-http.ts";
import { createAcceptanceJourneys } from "../deploy/ack/acceptance-journeys.ts";
import { acceptanceCancellation } from "../deploy/ack/acceptance-lifecycle.ts";
import { createAcceptanceOwner } from "../deploy/ack/acceptance-owner.ts";
import { runAcceptance } from "../deploy/ack/acceptance-run.ts";

test("a rejected Owner cannot enter any assembled journey", async () => {
	const origin = "https://synthetic.invalid";
	const cancellation = acceptanceCancellation();
	const signals = [];
	const access = createAcceptanceOwner({
		mode: "compatibility",
		origin,
		boundOwnerId: "synthetic-owner",
		account: { username: "synthetic-login", password: "synthetic-password" },
		http: {
			async request(method, path) {
				signals.push([method, path]);
				return path === "/auth/login"
					? {
							status: 204,
							headers: { "set-cookie": ["__Host-platform-session=synthetic"] },
						}
					: { status: 200, json: { user: { userId: "wrong-owner" } } };
			},
		},
	});
	const env = "fixture";
	const templates = ["pi"];
	const boundOwnerId = "synthetic-owner";
	const journeys = createAcceptanceJourneys({
		origin,
		env,
		boundOwnerId,
		cancellation,
		templates,
		access,
		models: {},
	});
	const result = await runAcceptance({
		...access,
		...journeys,
		origin,
		env,
		templates,
		boundOwnerId,
		cancellation,
		relayKey: "synthetic-relay-key",
		loginBrowsers: [],
	});
	assert.equal(result.passed, false);
	assert.equal(result.subjectCount, 0);
	assert.deepEqual(signals, [
		["POST", "/auth/login"],
		["GET", "/api/v1/session"],
	]);
});

const allTemplates = ["codex", "claude", "opencode", "pi"];
const boundOwnerId = "synthetic-actual-owner";
const account = { username: "synthetic-login", password: "synthetic-password" };
const cookie = "__Host-platform-session=synthetic-session";
const rawCookie = cookie + "; Secure; HttpOnly; Path=/; SameSite=Lax";
const token = "papi_" + "x".repeat(43);
const relayKey = "synthetic-relay-value";
const credentialId = "synthetic-credential-id";
const grantToken = "synthetic.file.grant";
const packageDigest = "a".repeat(64);
const manifestDigest = "b".repeat(64);
const now = Date.parse("2026-12-20T08:00:00Z");
const stamp = "20261220T080000Z";
const skillName = "acceptance-20261220t080000z";
const expiry = new Date(now + 30 * 86_400_000).toISOString();
const grant = {
	schemaVersion: 1,
	tools: [],
	connections: [],
	fileRoots: [],
	networkOrigins: [],
	scripts: false,
};
const worktree = fileURLToPath(new URL("../", import.meta.url));

function chatPage(agentId) {
	return `<!doctype html><meta charset="utf-8"><textarea aria-label="消息"></textarea><button>发送</button><main></main>
		<script>
		const agent = ${JSON.stringify(agentId)};
		function post(path, body) {
			return fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		}
		document.querySelector("button").onclick = async () => {
			const created = await post("/api/v1/agents/" + agent + "/conversations", { schemaVersion: 1 });
			const { conversationId } = await created.json();
			await post("/api/v1/conversations/" + conversationId + "/messages", {
				schemaVersion: 1, text: document.querySelector("textarea").value,
			});
			history.pushState({}, "", "/chat/" + agent + "/" + conversationId);
			document.querySelector("main").innerHTML = '<article class="assistant-markdown">READY</article>';
		};
		</script>`;
}

async function fixture(t, { scenario, env, chosen }) {
	const cancellation = acceptanceCancellation();
	const directory = mkdtempSync(join(tmpdir(), "acceptance-journeys-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const evidence = join(directory, "evidence");
	mkdirSync(evidence, { mode: 0o700 });
	const key = join(directory, "key.pem");
	const cert = join(directory, "cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdio: "ignore" },
	);
	const defaultAuthorities = getCACertificates("default");
	setDefaultCACertificates([...defaultAuthorities, readFileSync(cert, "utf8")]);
	t.after(() => setDefaultCACertificates(defaultAuthorities));

	const agents = new Map();
	const conversations = new Map();
	const trace = [];
	const errors = [];
	let origin;
	let fileSecret;
	let skillSecret;
	let configurationRevision = 1;
	let filesWritten;
	let modelRequests = 0;
	const idFor = (template) => "synthetic-agent-" + template;
	const featureId = idFor(
		scenario === "four-with-features" ? "codex" : "features",
	);
	const applications = new Map();
	const previews = new Map();
	const row = (agentId, template, name) => ({
		schemaVersion: 2,
		agentId,
		name,
		source: { kind: "standard", templateId: template },
		managementStatus: "available",
		serviceAvailability: "ready",
		configuration: { owners: [{ userId: boundOwnerId }], availability: [] },
	});
	if (scenario === "cancel-feature-approval") {
		const applicationId = "synthetic-feature-application";
		applications.set(applicationId, {
			...row(featureId, "codex", `acceptance-${env}-features`),
			applicationId,
			applicant: { userId: boundOwnerId },
			status: "pending_approval",
		});
	}

	function emit(conversation) {
		if (!conversation.text || !conversation.stream) return;
		const { conversationId, executionId } = conversation;
		const event = {
			kind: "event",
			eventId: "terminal-" + executionId,
			conversationId,
			executionId,
			type: "execution.status",
			payload: { status: "completed" },
		};
		conversation.stream.write(
			"id: " + event.eventId + "\ndata: " + JSON.stringify(event) + "\n\n",
		);
	}
	async function respond(req, res) {
		const { method, url: path, headers } = req;
		const text = [];
		for await (const chunk of req) text.push(chunk);
		const raw = Buffer.concat(text).toString();
		const body =
			raw && headers["content-type"]?.includes("application/json")
				? JSON.parse(raw)
				: {};
		const reply = (status, data, extra = {}) =>
			res
				.writeHead(status, { "content-type": "application/json", ...extra })
				.end(data === undefined ? "" : JSON.stringify(data));
		if (path === "/favicon.ico") return reply(204);
		if (path === "/auth/login") {
			assert.equal(method, "POST");
			assert.equal(headers.origin, origin);
			assert.ok(
				body.login === account.username && body.password === account.password,
			);
			assert.ok(!headers.cookie && !headers.authorization);
			trace.push("compatibility-login");
			return reply(204, undefined, { "set-cookie": rawCookie });
		}
		if (path === "/auth/oidc/login") {
			assert.equal(method, "GET");
			trace.push("oidc-login");
			return reply(303, undefined, { location: "/", "set-cookie": rawCookie });
		}
		if (path === "/")
			return res
				.writeHead(200, { "content-type": "text/html" })
				.end("<!doctype html>");
		assert.ok(headers.cookie === cookie && !headers.authorization);
		if (method !== "GET") assert.equal(headers.origin, origin);
		if (path === "/api/v1/session") {
			trace.push("session");
			return reply(200, { user: { userId: boundOwnerId } });
		}
		if (path === "/api/v2/deployment/configuration")
			return reply(200, {
				templates: allTemplates.map((templateId) => ({
					templateId,
					readiness: { state: "ready" },
				})),
			});
		if (path === "/api/v2/me/relay-key") return reply(200, { isSet: true });
		if (path === "/api/v2/me/api-credentials") {
			trace.push("issue");
			assert.deepEqual(body.scopes, [
				"agent:create",
				"agent:read",
				"agent:use",
				"agent:manage",
			]);
			return reply(201, {
				metadata: {
					credentialId,
					scopes: body.scopes,
					expiresAt: body.expiresAt,
					revokedAt: null,
				},
				credential: token,
				replayed: false,
			});
		}
		if (path === "/api/v2/me/api-credentials/" + credentialId) {
			trace.push("revoke");
			return reply(200, {});
		}
		if (path === "/api/v2/agents?scope=owner")
			return reply(200, { items: [...agents.values()], nextCursor: null });
		if (path === "/api/v2/agents" && method === "GET")
			return reply(200, { items: [], nextCursor: null });
		if (path === "/api/v2/agent-applications/model-candidates") {
			modelRequests++;
			trace.push("candidate:" + body.templateId);
			assert.ok(headers["idempotency-key"]);
			previews.set(headers["idempotency-key"], body.templateId);
			assert.ok(body.defaultRelayKey === relayKey);
			return reply(200, {
				candidates: [
					{
						endpointId: "fixture/endpoint",
						modelId: "chosen",
						reasoningLevels: ["low", "high"],
					},
				],
			});
		}
		if (path === "/api/v2/agent-applications" && method === "GET")
			return reply(200, {
				items: [...applications.values()],
				nextCursor: null,
			});
		if (path === "/api/v2/agent-applications" && method === "POST") {
			const template = body.source.templateId;
			assert.equal(body.schemaVersion, 2);
			assert.equal(previews.get(headers["idempotency-key"]), template);
			const feature = body.name === `acceptance-${env}-features`;
			const id = idFor(feature ? "features" : template);
			trace.push("create:" + (feature ? "features" : template));
			assert.ok(body.defaultRelayKey === relayKey);
			assert.equal(
				body.modelConfiguration.defaultOptionId,
				"fixture%2Fendpoint:chosen",
			);
			assert.equal(body.modelConfiguration.defaultReasoningLevel, "high");
			assert.equal(headers["idempotency-key"], body.name);
			if (!feature)
				assert.equal(body.name, `acceptance-${env}-${template}-${stamp}`);
			const applicationId = "synthetic-application-" + id;
			const application = {
				...row(id, template, body.name),
				status: "pending_approval",
				applicant: { userId: boundOwnerId },
				applicationId,
			};
			applications.set(applicationId, application);
			agents.set(id, row(id, template, body.name));
			if (scenario === "unknown-create") return res.destroy();
			if (scenario === "cancel-template") {
				cancellation.cancel();
				await new Promise((resolve) => setImmediate(resolve));
				trace.push("settled");
			}
			return reply(201, application);
		}
		if (path.startsWith("/api/v2/agent-applications/") && method === "GET") {
			const application = applications.get(path.split("/")[4]);
			assert.ok(application);
			trace.push("approval-read:" + application.source.templateId);
			if (scenario === "cancel-feature-approval") {
				cancellation.cancel();
				return reply(200, application);
			}
			return reply(200, { ...application, status: "creating" });
		}
		const id = path.split("/")[4];
		if (path.endsWith("/lifecycle")) {
			assert.equal(body.command, "stop");
			trace.push("stop:" + id);
			return reply(202, {});
		}
		if (path.startsWith("/api/v2/agents/") && path.split("/").length === 5)
			return reply(200, agents.get(id));
		if (path.startsWith("/agents/")) {
			trace.push("browser:" + path.split("/")[2]);
			return res
				.writeHead(200, { "content-type": "text/html; charset=utf-8" })
				.end(chatPage(path.split("/")[2]));
		}
		if (path.endsWith("/conversations") && path.startsWith("/api/v1/agents/")) {
			const browser = !headers["idempotency-key"];
			const conversationId = "case-" + (conversations.size + 1);
			trace.push(
				(browser ? "browser-conversation:" : "session-conversation:") + id,
			);
			if (browser && scenario === "cancel-browser") {
				cancellation.cancel();
				return;
			}
			conversations.set(conversationId, {
				conversationId,
				agentId: id,
				executionId: "execution-" + conversationId,
			});
			return reply(201, { conversationId, agentId: id });
		}
		const conversation = conversations.get(id);
		if (path.endsWith("/events") && conversation) {
			assert.equal(headers.accept, "text/event-stream");
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
			});
			res.flushHeaders();
			conversation.stream = res;
			emit(conversation);
			return;
		}
		if (path.endsWith("/messages") && conversation) {
			trace.push("submit:" + conversation.agentId);
			conversation.text = body.attachments
				? fileSecret
				: body.text?.startsWith("Use the ")
					? skillSecret
					: "READY";
			emit(conversation);
			return reply(202, { executionId: conversation.executionId });
		}
		if (path.startsWith("/api/v2/conversations/") && conversation)
			return reply(200, {
				sessionAvailability: "ready",
				conversation: { agentId: conversation.agentId, conversationId: id },
				messages: conversation.text
					? [
							{
								role: "assistant",
								executionId: conversation.executionId,
								status: "completed",
								text: conversation.text,
							},
						]
					: [],
			});
		if (path.endsWith("/file-limits"))
			return reply(200, {
				declaration: {
					revision: 7,
					maxBytes: 512,
					mediaTypes: ["text/plain"],
					expiresAt: expiry,
				},
			});
		if (path.endsWith("/files/limits"))
			return reply(200, {
				maxBytes: 512,
				mediaTypes: ["text/plain"],
				expiresAt: expiry,
			});
		if (path.endsWith("/files")) {
			assert.equal(body.descriptor.name, "acceptance-token.txt");
			return reply(201, { fileId: "test-file" });
		}
		if (path.endsWith("/test-file/access"))
			return reply(200, {
				path: path.replace(/access$/u, "content"),
				file: { fileId: "test-file" },
				accessId: "access",
				grant: { token: grantToken },
				expiresAt: expiry,
			});
		if (path.endsWith("/test-file/content")) {
			assert.ok(
				headers["x-platform-file-grant"] === grantToken &&
					headers["content-type"] === "text/plain",
			);
			fileSecret = raw.match(/FILETOKEN-[A-F0-9]+/u)?.[0];
			assert.ok(fileSecret);
			return reply(204);
		}
		if (path.endsWith("/test-file/complete"))
			return reply(200, { fileId: "test-file", status: "available" });
		if (path === "/api/v2/skills/projects") {
			assert.equal(body.name, skillName);
			return reply(201, { projectId: "project" });
		}
		if (path.endsWith("/projects/project/content")) {
			skillSecret = body.files[0].content.match(/SKILLTOKEN-[A-F0-9]+/u)?.[0];
			assert.ok(skillSecret);
			return reply(200, { revision: 1 });
		}
		if (path.endsWith("/projects/project/versions"))
			return reply(201, {
				version: {
					state: "published",
					visibility: "PRIVATE",
					provider: "my_library",
					version: "1.0.0",
					skillVersionId: "version",
					packageDigest,
					manifestDigest,
				},
			});
		if (path.endsWith("/skills/installations"))
			return reply(201, { installation: { ...body, state: "installed" } });
		if (path.endsWith("/skills/current-version"))
			return reply(200, {
				agentId: featureId,
				agentVersion: "v1",
				configurationRevision,
			});
		if (path.endsWith("/versions/v1/skills")) {
			const version = { agentId: featureId, agentVersion: "v1" };
			if (method === "PUT") {
				assert.deepEqual(body.bindings, [{ skillVersionId: "version", grant }]);
				return reply(200, {
					...version,
					configurationRevision: ++configurationRevision,
				});
			}
			return reply(200, {
				...version,
				configurationRevision,
				bindings: [
					{
						...version,
						configurationRevision,
						skillName,
						syncRevision: 2,
						skillVersion: { skillVersionId: "version" },
						grant,
						state: "synced",
						appliedReceipt: {
							...version,
							configurationRevision,
							skillVersionId: "version",
							skillName,
							packageDigest,
							manifestDigest,
							targetPath: ".agents/skills/" + skillName,
							readOnly: true,
							syncRevision: 2,
						},
					},
				],
			});
		}
		errors.push("unexpected route: " + method + " " + path);
		return reply(404);
	}
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		(req, res) => {
			void respond(req, res).catch((error) => {
				errors.push(
					error instanceof assert.AssertionError
						? error.stack
								.split("\n")
								.find((line) => line.includes("at respond"))
						: "fixture error",
				);
				res.destroy();
			});
		},
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	origin = "https://127.0.0.1:" + server.address().port;
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	function filesForAgent(input) {
		trace.push("file-selection:" + input.agentId);
		assert.deepEqual(input, {
			environment: env,
			agentId: featureId,
			signal: cancellation.signal,
		});
		return {
			readDeployment: () => ({
				services: [{ agentIds: scenario === "append" ? [] : [featureId] }],
			}),
			readLimits: () => ({
				maxBytes: 512,
				mediaTypes: ["text/plain"],
				validityDays: 30,
				renewWithinDays: 5,
			}),
			writeDeployment(configuration, mode) {
				filesWritten = { configuration, mode };
			},
		};
	}
	const models = new Proxy(
		{},
		{
			get(_target, template) {
				assert.ok(
					chosen.includes(template),
					"read model for an unselected template",
				);
				return {
					preferredModelId: "preference",
					modelId: "chosen",
					reasoningLevel: "high",
				};
			},
		},
	);
	return {
		origin,
		evidence,
		cancellation,
		models,
		filesForAgent,
		trace,
		errors,
		featureId,
		modelRequests: () => modelRequests,
		filesWritten: () => filesWritten,
	};
}

// biome-ignore lint/suspicious/noUndeclaredEnvVars: opt-in direct browser fixture also used by the OIDC tests.
const realBrowser = process.env.AGENT_INFRA_TEST_REAL_OIDC_BROWSER === "1";
function chromiumFixture(trace) {
	const requireFromWeb = createRequire(
		join(worktree, "apps", "web", "package.json"),
	);
	const { chromium, expect } = requireFromWeb("@playwright/test");
	return {
		expect,
		chromium: {
			async launch(options) {
				const actual = await chromium.launch({
					headless: true,
					args: [
						...options.args,
						"--no-proxy-server",
						"--disable-background-networking",
					],
				});
				return {
					newContext: (input) =>
						actual.newContext({ ...input, ignoreHTTPSErrors: true }),
					async close() {
						await actual.close();
						trace.push("browser-closed");
					},
				};
			},
		},
	};
}

for (const {
	env,
	scenario,
	templates,
	features = [],
	mode = "compatibility",
	browser = false,
} of [
	{ env: "p1", scenario: "all-templates", templates: allTemplates },
	{ env: "p1", scenario: "default-templates" },
	{ env: "p2", scenario: "files", templates: [], features: ["files"] },
	{ env: "p3", scenario: "skills", templates: [], features: ["skills"] },
	{
		env: "p2",
		scenario: "cancel-feature-approval",
		templates: [],
		features: ["skills"],
	},
	{
		env: "p3",
		scenario: "four-with-features",
		templates: allTemplates,
		features: ["skills"],
	},
	{
		env: "p4",
		scenario: "combined",
		templates: ["pi"],
		features: ["files", "skills"],
	},
	{ env: "p5", scenario: "append", templates: [], features: ["files"] },
	{ env: "prod", scenario: "unknown-create", templates: ["opencode"] },
	{ env: "prod", scenario: "cancel-template", templates: ["claude"] },
	{ env: "prod", scenario: "stop", templates: [] },
	{
		env: "p1",
		scenario: "oidc",
		templates: ["pi"],
		features: ["files", "skills"],
		mode: "oidc",
		browser: true,
	},
	{ env: "p2", scenario: "browser", templates: ["codex"], browser: true },
	{ env: "p3", scenario: "cancel-browser", templates: ["pi"], browser: true },
	{
		env: "p5",
		scenario: "foreign-browser-agent",
		templates: ["pi"],
		browser: true,
	},
]) {
	test("assembles " + scenario, {
		skip: browser && !realBrowser,
		timeout: 20_000,
	}, async (t) => {
		const selected = templates ?? allTemplates;
		const selection = templates === undefined ? {} : { templates };
		const f = await fixture(t, {
			env,
			scenario,
			chosen: [...selected, ...(features.length ? ["codex"] : [])],
		});
		const { origin, cancellation, trace } = f;
		const http = createAcceptanceHttpTransport(origin, { cancellation });
		const loginBrowsers = [];
		const playwright = browser ? chromiumFixture(trace) : undefined;
		const access = createAcceptanceOwner(
			mode === "oidc"
				? {
						origin,
						boundOwnerId,
						mode,
						resolveHost: http.resolveHost,
						chromium: playwright.chromium,
						browsers: loginBrowsers,
					}
				: { origin, boundOwnerId, mode, account, http },
		);
		const journeys = createAcceptanceJourneys({
			origin,
			env,
			boundOwnerId,
			...selection,
			features,
			cancellation,
			access,
			models: f.models,
			filesForAgent: f.filesForAgent,
			now: () => now,
			browser: browser
				? { evidence: f.evidence, worktree, playwright }
				: undefined,
		});
		const stopAgents = scenario === "stop";
		let browserCompleted;
		const invokeBrowser = journeys.browserJourneys;
		const receipt = await runAcceptance({
			...access,
			...journeys,
			browserJourneys:
				invokeBrowser &&
				((results, owner, active) => {
					if (scenario === "foreign-browser-agent")
						results.pi.agentId = "other-agent";
					browserCompleted = invokeBrowser(results, owner, active);
					return browserCompleted;
				}),
			origin,
			env,
			boundOwnerId,
			...selection,
			features,
			relayKey,
			cancellation,
			browser,
			stopAgents,
			loginBrowsers,
			now: () => now,
		});
		const failed = [
			"append",
			"unknown-create",
			"cancel-template",
			"cancel-feature-approval",
			"cancel-browser",
			"foreign-browser-agent",
		].includes(scenario);
		assert.deepEqual(f.errors, []);
		assert.equal(receipt.humanOwnerVerified, mode === "oidc");
		assert.equal(receipt.subjectCount, 1);
		assert.equal(receipt.apiCredentialRevoked, stopAgents ? undefined : true);
		assert.equal(receipt.passed, !failed, JSON.stringify(receipt));
		assert.equal(trace.filter((row) => row === mode + "-login").length, 1);
		assert.equal(
			trace.filter((row) => row === "issue").length,
			Number(!stopAgents),
		);
		assert.equal(
			trace.filter((row) => row === "revoke").length,
			Number(!stopAgents),
		);
		assert.equal(
			f.modelRequests(),
			selected.length +
				Number(
					features.length > 0 &&
						!["four-with-features", "cancel-feature-approval"].includes(
							scenario,
						),
				),
		);
		assert.equal(
			trace.filter((row) => row === "file-selection:" + f.featureId).length,
			Number(features.includes("files")),
		);
		if (scenario === "append") {
			assert.equal(receipt.features.files.stage, "allowlist");
			assert.equal(
				receipt.features.files.error,
				"listed the feature Agent in file-deployment.json; commit it, run deploy, then accept again",
			);
			assert.deepEqual(f.filesWritten(), {
				configuration: { services: [{ agentIds: [f.featureId] }] },
				mode: 0o600,
			});
			assert.ok(!trace.includes("session-conversation:" + f.featureId));
		} else {
			assert.equal(f.filesWritten(), undefined);
			if (scenario !== "cancel-feature-approval") {
				for (const feature of features)
					assert.equal(receipt.features[feature].passed, true);
			}
		}
		if (scenario === "unknown-create") {
			assert.equal(receipt.templates.opencode.stage, "create-agent");
			assert.equal(trace.filter((row) => row === "create:opencode").length, 1);
			assert.ok(!trace.some((row) => row.startsWith("submit:")));
		}
		if (scenario === "cancel-template") {
			assert.equal(receipt.error, "ACCEPTANCE_CANCELLED");
			assert.ok(
				trace.indexOf("settled") >= 0 &&
					trace.indexOf("settled") < trace.indexOf("revoke"),
			);
		}
		if (scenario === "cancel-feature-approval") {
			assert.equal(receipt.error, "ACCEPTANCE_CANCELLED");
			assert.equal(receipt.cleanupError, "ACCEPTANCE_AGENT_CLEANUP_PENDING");
			assert.deepEqual(receipt.stoppedAgents, []);
			assert.deepEqual(receipt.features, {});
			assert.ok(trace.indexOf("approval-read:codex") < trace.indexOf("revoke"));
			assert.ok(
				!trace.some((row) => /^(create|session-conversation|stop):/u.test(row)),
			);
		}

		if (scenario === "cancel-browser") {
			assert.equal(receipt.error, "ACCEPTANCE_CANCELLED");
			assert.ok(browserCompleted);
			await assert.rejects(browserCompleted, {
				message: "ACCEPTANCE_CANCELLED",
			});
			assert.equal(trace.filter((row) => row === "browser-closed").length, 1);
			assert.equal(trace.filter((row) => row.startsWith("submit:")).length, 1);
			assert.deepEqual(
				trace.filter((row) => row.startsWith("browser-conversation:")),
				["browser-conversation:synthetic-agent-pi"],
			);
			// The runner's release ordering is covered by its cancellation regression.
		}
		if (scenario === "foreign-browser-agent") {
			await assert.rejects(browserCompleted, {
				message: "ACCEPTANCE_JOURNEY_SCOPE_MISMATCH",
			});
			assert.ok(!trace.some((row) => row.startsWith("browser:")));
		}
		if (browser && !failed) {
			const [template] = templates;
			assert.equal(receipt.templates[template].browser.passed, true);
			assert.deepEqual(readdirSync(f.evidence), [template + "-owner.png"]);
			assert.ok(
				readFileSync(join(f.evidence, template + "-owner.png")).length > 0,
			);
		} else assert.deepEqual(readdirSync(f.evidence), []);
		if (!failed) {
			assert.deepEqual(Object.keys(receipt.templates), selected);
			assert.deepEqual(
				trace.filter((row) => row.startsWith("create:")),
				[
					...selected.map((template) => `create:${template}`),
					...(features.length && scenario !== "four-with-features"
						? ["create:features"]
						: []),
				],
			);
		}
		for (const value of [
			relayKey,
			cookie,
			token,
			credentialId,
			boundOwnerId,
			f.featureId,
			"FILETOKEN-",
			"SKILLTOKEN-",
		])
			assert.ok(!JSON.stringify(receipt).includes(value));
	});
}

test("a copied Owner, different cancellation or different selected origin cannot start a journey", async () => {
	const origin = "https://synthetic.invalid";
	const cancellation = acceptanceCancellation();
	const transport = {
		async request(_method, path) {
			if (path === "/auth/login")
				return { status: 204, headers: { "set-cookie": [rawCookie] } };
			assert.equal(path, "/api/v1/session");
			return { status: 200, json: { user: { userId: boundOwnerId } } };
		},
	};
	const access = createAcceptanceOwner({
		mode: "compatibility",
		origin,
		boundOwnerId,
		account,
		http: transport,
	});
	const { user: owner } = await access.loginOwner(cancellation);
	const select = {
		origin,
		env: "p1",
		boundOwnerId,
		cancellation,
		access,
		templates: ["pi"],
		models: {},
	};
	const journeys = createAcceptanceJourneys(select);
	const foreign = createAcceptanceJourneys({
		...select,
		origin: "https://different.invalid",
	});
	const input = { owner, cancellation, token, relayKey, stamp };
	for (const [adapter, current] of [
		[journeys, { ...input, owner: { ...owner } }],
		[journeys, { ...input, cancellation: acceptanceCancellation() }],
		[foreign, input],
	]) {
		await assert.rejects(adapter.templateJourney("pi", current), {
			message: "ACCEPTANCE_JOURNEY_SCOPE_MISMATCH",
		});
	}
	await assert.rejects(journeys.templateJourney("codex", input), {
		message: "ACCEPTANCE_JOURNEY_SCOPE_MISMATCH",
	});
});
