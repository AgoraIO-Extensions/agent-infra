import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync as replaceFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { webApplicationIds } from "../../packages/platform-core/src/web-application-ids.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const entry = "deploy/ack/acceptance-command.ts";
const webRequire = createRequire(join(repo, "apps/web/package.json"));
const templates = ["codex", "claude", "opencode", "pi"];
export const fixtureOwner = "synthetic-current-employee";
export const fixtureRelease = "d".repeat(40);
const cookie = "__Host-platform-session=synthetic-session";
const relay = "synthetic-relay-acceptance";
const credential = "papi_" + "P".repeat(43);
const sensitive = [
	fixtureOwner,
	cookie,
	relay,
	credential,
	"fixture-password",
	"fixture-credential",
	"fixture-agent-",
	"fixture-application-",
];
const popup = String.raw`
const fs = require("node:fs");
const log = value => fs.appendFileSync(process.env.FIXTURE_BROWSER_TRACE, value + "\n");
exports.chromium = { async launch() {
  log("launch");
  const origin = process.env.FIXTURE_ORIGIN;
  function popupPage(document) {
    let popup, receive;
    const stream = new AbortController();
    const frame = { url: () => document };
    return { url: frame.url, mainFrame: () => frame,
      waitForEvent(_name, { predicate }) { popup = { ...Promise.withResolvers(), predicate }; return popup.promise; },
      exposeBinding(_name, callback) { receive = event => callback({ frame }, event); },
      async evaluate(_fn, o) {
    if (!o.url) {
      if (popup) {
        const next = popupPage(o.document);
        if (popup.predicate(next)) popup.resolve(next);
        popup = undefined;
      }
      return true;
    }
    const path = new URL(o.url).pathname;
    log(path);
    if (process.env.FIXTURE_BROWSER_MUTATES === "yes" && path === "/api/v1/session")
      fs.appendFileSync(process.env.FIXTURE_VALUES, "# source drift\n");
    if (process.env.FIXTURE_IDENTITY_DRIFT && path === "/api/v1/session") {
      const file = process.env.FIXTURE_IDENTITY_DRIFT;
      const original = JSON.parse(fs.readFileSync(file, "utf8"));
      original.subjects.owner = { userId: "fixture-replacement-owner" };
      fs.writeFileSync(file, JSON.stringify(original));
    }
    if (path === "/api/v1/session") return { status: 200, headers: {}, json: { user: { userId: process.env.FIXTURE_USER } } };
    if (process.env.FIXTURE_P3_APPLICATION_PLAN === "yes") {
      if (new URL(o.url).origin !== origin) throw new Error("synthetic-foreign-request");
      const headers = { ...o.headers, origin, cookie: "__Host-platform-session=synthetic-session" };
      if (receive) {
        const response = await fetch(o.url, { headers: { ...headers, accept: "text/event-stream" }, signal: stream.signal });
        receive({ type: "headers", status: response.status });
        for await (const text of response.body.pipeThrough(new TextDecoderStream())) receive({ type: "chunk", text });
        return;
      }
      const body = o.payload !== undefined ? Buffer.from(o.payload, "base64") : o.body === undefined ? undefined : JSON.stringify(o.body);
      const response = await fetch(o.url, { method: o.method, headers, body, signal: AbortSignal.timeout(o.timeoutMs) });
      const json = await response.json().catch(() => undefined);
      return { status: response.status, headers: {}, json, code: json?.code };
    }
    if (path === "/api/v2/deployment/configuration") return { status: 200, headers: {}, json: {
      templates: [{ templateId: "pi", readiness: { state: "disabled" } }],
    } };
    throw new Error("synthetic-private-browser-diagnostic");
  }, async close() { stream.abort(); } };
  }
  const page = {
    ...popupPage(origin),
    async bringToFront() {}, async goto(url) {
      if (url !== origin + "/auth/oidc/login") throw new Error("synthetic-foreign-navigation");
      log("navigation");
    },
    async waitForURL(check) { if (!check(new URL(origin))) throw new Error("synthetic-foreign-origin"); },
  };
  return { async newContext() { return { async newPage() { return page; } }; }, async close() { log("closed"); } };
} };
`;

function browserPage(agentId) {
	return `<!doctype html><meta charset="utf-8"><textarea aria-label="消息"></textarea><button>发送</button><article></article>
		<script>
		const agent = ${JSON.stringify(agentId)};
		const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		document.querySelector("button").onclick = async () => {
			const created = await post("/api/v1/agents/" + agent + "/conversations", { schemaVersion: 1 });
			const { conversationId } = await created.json();
			await post("/api/v1/conversations/" + conversationId + "/messages", { schemaVersion: 1, text: document.querySelector("textarea").value });
			history.pushState({}, "", "/chat/" + agent + "/" + conversationId);
			const reply = document.querySelector("article");
			reply.className = "assistant-markdown";
			reply.textContent = "READY";
		};
		</script>`;
}

export async function acceptanceCommandFixture(
	t,
	{
		environment = "prod",
		previous = fixtureOwner,
		user = fixtureOwner,
		oidc = false,
		browser = false,
		fileAllowlisted = true,
		featureOnCodex = false,
		p3Plan = false,
		variant = "",
	} = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ack-accept-command-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function put(name, data, mode = 0o600) {
		const file = join(root, name);
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(
			file,
			typeof data === "string" ? data : JSON.stringify(data),
			{ mode },
		);
		return file;
	}

	const cancellationProbe = ["cancel-issue", "cancel-p3-submit"].includes(
		variant,
	)
		? put(
				"signal-probe.mjs",
				'process.once("SIGTERM", () => process.send("fixture-sigterm"));',
			)
		: undefined;

	const key = join(root, "tls-key.pem");
	const cert = join(root, "tls-cert.pem");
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
	const requests = [];
	const errors = [];
	const agents = new Map();
	const conversations = new Map();
	let featureAgent = featureOnCodex
		? "fixture-agent-codex"
		: "fixture-agent-features";
	const applications = new Map();
	const previews = new Map();
	const submissions = [];
	const approvedSubjects = new Set();
	const purposes = [];
	let dropTemplate;
	let dropWithoutCommit;
	let denyMessages;
	let cancelledSubmit = false;
	let firstSubmission;
	let statuses = {};
	async function cancelAtResponse() {
		// Hold the response until the command has observed SIGTERM.
		const delivered = once(child, "message", {
			signal: AbortSignal.timeout(10_000),
		});
		assert.ok(child.kill("SIGTERM"));
		const [signal] = await delivered;
		assert.equal(signal, "fixture-sigterm");
	}
	if (
		["existing-feature-application", "cancel-feature-approval"].includes(
			variant,
		)
	) {
		const applicationId = "fixture-application-features";
		applications.set(applicationId, {
			schemaVersion: 2,
			applicationId,
			agentId: featureAgent,
			name: `acceptance-${environment}-features`,
			source: { kind: "standard", templateId: "codex" },
			applicant: { userId: user },
			configuration: { owners: [{ userId: user }], availability: [] },
			status: "pending_approval",
		});
	}
	const scope = ["agent:create", "agent:read", "agent:use", "agent:manage"];
	let child;
	let origin;
	let values;
	let fileToken;
	let skillToken;
	let skillName;
	let skillRevision = 1;
	const expiresAt = new Date(Date.now() + 10 * 86_400_000).toISOString();
	const declaration = {
		revision: 1,
		maxBytes: 512,
		mediaTypes: ["text/plain"],
		expiresAt,
	};
	const version = {
		state: "published",
		visibility: "PRIVATE",
		provider: "my_library",
		version: "1.0.0",
		skillVersionId: "version",
		packageDigest: "a".repeat(64),
		manifestDigest: "b".repeat(64),
	};
	const grant = {
		schemaVersion: 1,
		tools: [],
		connections: [],
		fileRoots: [],
		networkOrigins: [],
		scripts: false,
	};
	function emit(row) {
		if (!row.stream || !row.text) return;
		const event = {
			kind: "event",
			eventId: row.executionId,
			type: "execution.status",
			conversationId: row.conversationId,
			executionId: row.executionId,
			payload: { status: "completed" },
		};
		row.stream.write(
			`id: ${event.eventId}\ndata: ${JSON.stringify(event)}\n\n`,
		);
	}
	async function respond(req, res) {
		const { method, url: path, headers } = req;
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const raw = Buffer.concat(chunks).toString();
		const body =
			raw && headers["content-type"]?.includes("application/json")
				? JSON.parse(raw)
				: {};
		const reply = (status, data, extra = {}) =>
			res
				.writeHead(status, { "content-type": "application/json", ...extra })
				.end(data === undefined ? "" : JSON.stringify(data));
		requests.push(`${method} ${path}`);
		if (path === "/favicon.ico") return reply(204);
		if (path === "/auth/login") {
			assert.deepEqual(body, {
				login: "fixture-account",
				password: "fixture-password",
			});
			assert.equal(headers.origin, origin);
			return reply(204, undefined, {
				"set-cookie": cookie + "; Secure; HttpOnly; Path=/; SameSite=Lax",
			});
		}
		assert.equal(headers.cookie, cookie);
		assert.equal(headers.authorization, undefined);
		assert.ok(
			!(path === "/api/v2/agents" && method === "POST"),
			"acceptance must use the Web application",
		);
		assert.ok(
			!path.startsWith("/api/v2/admin/agent-applications"),
			"approval belongs to the system administrator",
		);
		if (path === "/api/v1/session") {
			if (
				variant === "kubeconfig-session" ||
				variant === "kubeconfig-new-cluster"
			) {
				const next = kubeconfig + ".next";
				writeFileSync(
					next,
					variant === "kubeconfig-session"
						? readFileSync(kubeconfig)
						: "fixture-other-cluster",
					{ mode: 0o600 },
				);
				replaceFileSync(next, kubeconfig);
			}
			if (variant === "identity-session") {
				const original = JSON.parse(readFileSync(identities, "utf8"));
				original.subjects.owner = { userId: "fixture-replacement-owner" };
				writeFileSync(identities, JSON.stringify(original));
			}
			if (variant === "session-drift")
				writeFileSync(values, readFileSync(values, "utf8") + "# replaced\n");
			if (variant === "session-cancel") {
				child.kill("SIGTERM");
				return;
			}
			return reply(200, { user: { userId: user } });
		}
		if (path === "/api/v2/deployment/configuration")
			return reply(200, {
				templates: templates.map((templateId) => ({
					templateId,
					readiness: { state: "ready" },
				})),
			});
		if (path === "/api/v2/me/relay-key") {
			assert.equal(
				method,
				"GET",
				"an existing personal setting must be preserved",
			);
			return reply(200, { isSet: true });
		}
		if (path === "/api/v2/me/api-credentials") {
			assert.deepEqual(body.scopes, scope);
			assert.ok(headers["idempotency-key"]);
			if (variant === "cancel-issue") await cancelAtResponse();
			return reply(201, {
				metadata: {
					credentialId: "fixture-credential",
					scopes: scope,
					expiresAt: body.expiresAt,
					revokedAt: null,
				},
				credential,
				replayed: false,
			});
		}
		if (path === "/api/v2/me/api-credentials/fixture-credential") {
			assert.equal(method, "DELETE");
			return reply(200, {});
		}
		if (path === "/api/v2/agents?scope=owner")
			return reply(200, { items: [...agents.values()], nextCursor: null });
		if (path === "/api/v2/agents" && method === "GET")
			return reply(200, { items: [], nextCursor: null });
		if (path === "/api/v2/agent-applications/model-candidates") {
			assert.equal(method, "POST");
			assert.equal(headers.origin, origin);
			assert.equal(body.defaultRelayKey, relay);
			assert.ok(templates.includes(body.templateId));
			const key = headers["idempotency-key"];
			assert.ok(typeof key === "string" && key.length > 0);
			if (p3Plan) {
				const { agentId } = webApplicationIds(user, key);
				purposes.push({
					stage: "preview",
					purpose: "agent-default",
					subjectId: agentId,
				});
				if (!approvedSubjects.has(agentId))
					return reply(403, { code: "FORBIDDEN" });
			} else {
				assert.ok(!previews.has(key));
			}
			previews.set(key, body.templateId);
			return reply(200, {
				schemaVersion: 2,
				candidates: [
					{
						endpointId: "fixture",
						modelId: "chosen",
						reasoningLevels: ["high"],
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
			const { templateId } = body.source;
			const identity =
				body.name === `acceptance-${environment}-features`
					? "features"
					: templateId;
			const key = headers["idempotency-key"];
			const { applicationId, agentId } = p3Plan
				? webApplicationIds(user, key)
				: {
						applicationId: `fixture-application-${identity}`,
						agentId: `fixture-agent-${identity}`,
					};
			assert.equal(headers.origin, origin);
			assert.equal(body.schemaVersion, 2);
			assert.equal(body.source.kind, "standard");
			assert.equal(body.defaultRelayKey, relay);
			assert.equal(key, body.name);
			assert.equal(previews.get(key), templateId);
			assert.ok(!applications.has(applicationId) && !agents.has(agentId));
			assert.deepEqual(body.coOwnerIds, []);
			assert.deepEqual(body.availability, []);
			assert.equal(body.modelConfiguration.defaultOptionId, "fixture:chosen");
			assert.equal(body.modelConfiguration.defaultReasoningLevel, "high");
			const application = {
				schemaVersion: 2,
				applicationId,
				agentId,
				name: body.name,
				source: body.source,
				status: "pending_approval",
				applicant: { userId: user },
				configuration: {
					owners: [{ userId: user }],
					availability: [],
					modelOptions: body.modelConfiguration.options.map(
						({ optionId, modelId, reasoningLevels }) => ({
							optionId,
							displayName: modelId,
							modelId,
							reasoningLevels,
						}),
					),
					defaultModelOptionId: body.modelConfiguration.defaultOptionId,
					defaultReasoningLevel: body.modelConfiguration.defaultReasoningLevel,
				},
			};
			if (p3Plan) {
				purposes.push({
					stage: "submit",
					purpose: "agent-default",
					subjectId: agentId,
				});
				if (!approvedSubjects.has(agentId))
					return reply(403, { code: "FORBIDDEN" });
			}
			submissions.push({ key, templateId, applicationId, agentId });
			const drop = dropTemplate === templateId;
			if (!drop || !dropWithoutCommit)
				applications.set(applicationId, application);
			if (variant === "cancel-p3-submit" && !cancelledSubmit) {
				cancelledSubmit = true;
				await cancelAtResponse();
			}
			if (firstSubmission && submissions.length === 1) {
				firstSubmission.reached.resolve();
				await firstSubmission.resume.promise;
			}
			if (drop || variant === "unknown-create") return res.destroy();
			return reply(201, application);
		}
		const segment = path.split("/")[4];
		if (path.startsWith("/api/v2/agent-applications/")) {
			assert.equal(method, "GET");
			const application = applications.get(segment);
			if (p3Plan && !application) return reply(404);
			assert.ok(application);
			const selectedStatus = statuses[application.source.templateId];
			if (p3Plan && selectedStatus === "mismatch")
				return reply(200, { ...application, agentId: "other-fixture-agent" });
			if (p3Plan && selectedStatus)
				return reply(200, { ...application, status: selectedStatus });
			if (p3Plan && agents.has(application.agentId))
				return reply(200, { ...application, status: "available" });
			assert.ok(!agents.has(application.agentId));
			if (variant === "cancel-feature-approval") {
				child.kill("SIGTERM");
				return reply(200, application);
			}
			if (variant === "reject-application")
				return reply(200, { ...application, status: "rejected" });
			// Simulate approval by the administrator between application submission and Owner readback.
			const { schemaVersion, agentId, name, source, configuration } =
				application;
			agents.set(agentId, {
				schemaVersion,
				agentId,
				name,
				source,
				configuration: structuredClone(configuration),
				managementStatus: "available",
				serviceAvailability: "ready",
			});
			return reply(200, { ...application, status: "creating" });
		}
		if (path.endsWith("/lifecycle")) {
			assert.equal(body.command, "stop");
			assert.ok(agents.has(segment));
			return reply(202);
		}
		if (path.startsWith("/api/v2/agents/") && path.split("/").length === 5) {
			assert.equal(method, "GET");
			assert.ok(
				agents.has(segment),
				"approved Agent must exist before Owner reads it",
			);
			return reply(200, agents.get(segment));
		}
		if (browser && path.startsWith("/agents/")) {
			const agentId = path.split("/")[2];
			assert.ok(agents.has(agentId));
			return res
				.writeHead(200, { "content-type": "text/html; charset=utf-8" })
				.end(browserPage(agentId));
		}
		if (path.startsWith("/api/v1/agents/") && path.endsWith("/conversations")) {
			assert.ok(agents.has(segment), "conversation requires an approved Agent");
			const conversationId = "conversation-" + conversations.size;
			conversations.set(conversationId, {
				conversationId,
				agentId: segment,
				executionId: "execution-" + conversationId,
			});
			return reply(201, { conversationId, agentId: segment });
		}
		const row = conversations.get(segment);
		if (row && path.endsWith("/events")) {
			assert.equal(headers.accept, "text/event-stream");
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.flushHeaders();
			row.stream = res;
			emit(row);
			return;
		}
		if (row && path.endsWith("/messages")) {
			if (p3Plan)
				purposes.push({
					stage: "message",
					purpose: "personal",
					subjectId: user,
				});
			if (denyMessages) return reply(403, { code: "FORBIDDEN" });
			row.text = body.attachments
				? fileToken
				: body.text?.startsWith("Use the ")
					? skillToken
					: "READY";
			emit(row);
			return reply(202, { executionId: row.executionId });
		}
		if (row && path.startsWith("/api/v2/conversations/"))
			return reply(200, {
				sessionAvailability: "ready",
				conversation: { agentId: row.agentId, conversationId: segment },
				messages: row.text
					? [
							{
								role: "assistant",
								executionId: row.executionId,
								status: "completed",
								text: row.text,
							},
						]
					: [],
			});
		if (path.endsWith("/file-limits")) return reply(200, { declaration });
		if (path.endsWith("/files/limits")) return reply(200, declaration);
		if (path.endsWith("/files")) return reply(201, { fileId: "fixture-file" });
		if (path.endsWith("/fixture-file/access"))
			return reply(200, {
				path: path.replace(/access$/u, "content"),
				file: { fileId: "fixture-file" },
				accessId: "access",
				grant: { token: "fixture.file.grant" },
				expiresAt,
			});
		if (path.endsWith("/fixture-file/content")) {
			fileToken = raw.match(/FILETOKEN-[A-F0-9]+/u)?.[0];
			assert.ok(fileToken);
			return reply(204);
		}
		if (path.endsWith("/fixture-file/complete"))
			return reply(200, { fileId: "fixture-file", status: "available" });
		if (path === "/api/v2/skills/projects") {
			skillName = body.name;
			return reply(201, { projectId: "project" });
		}
		if (path.endsWith("/projects/project/content")) {
			skillToken = body.files[0].content.match(/SKILLTOKEN-[A-F0-9]+/u)?.[0];
			assert.ok(skillToken);
			return reply(200, { revision: 1 });
		}
		if (path.endsWith("/projects/project/versions"))
			return reply(201, { version });
		if (path.endsWith("/skills/installations"))
			return reply(201, { installation: { ...body, state: "installed" } });
		if (path.endsWith("/skills/current-version"))
			return reply(200, {
				agentId: featureAgent,
				agentVersion: "v1",
				configurationRevision: skillRevision,
			});
		if (path.endsWith("/versions/v1/skills")) {
			const applied = {
				agentId: featureAgent,
				agentVersion: "v1",
				skillName,
				skillVersionId: "version",
			};
			if (method === "PUT") {
				assert.deepEqual(body.bindings, [{ skillVersionId: "version", grant }]);
				return reply(200, {
					...applied,
					configurationRevision: ++skillRevision,
				});
			}
			return reply(200, {
				...applied,
				configurationRevision: skillRevision,
				bindings: [
					{
						...applied,
						configurationRevision: skillRevision,
						syncRevision: 2,
						state: "synced",
						grant,
						skillVersion: { skillVersionId: "version" },
						appliedReceipt: {
							...applied,
							configurationRevision: skillRevision,
							packageDigest: version.packageDigest,
							manifestDigest: version.manifestDigest,
							syncRevision: 2,
							targetPath: ".agents/skills/" + skillName,
							readOnly: true,
						},
					},
				],
			});
		}
		errors.push(method + " " + path);
		return reply(404);
	}
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		(req, res) => {
			void respond(req, res).catch((error) => {
				errors.push(error.message);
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
		assert.deepEqual(errors, []);
	});

	const namespace =
		environment === "prod"
			? "agent-infra"
			: "agent-infra-preview-" + environment;
	const kubeconfig = put("deployment/config", "synthetic");
	const selectedKubeconfig =
		variant === "kubeconfig-alias" ? kubeconfig + ".alias" : kubeconfig;
	if (selectedKubeconfig !== kubeconfig)
		symlinkSync(kubeconfig, selectedKubeconfig);
	const state = join(root, "state");
	const deployment = dirname(kubeconfig);
	const trace = put("target-trace", "");
	const browserTrace = put("browser-trace", "");
	values = put(
		`deployment/values-${environment}.yaml`,
		`publicOrigin: ${origin}\nplatformWeb:\n  loginMode: ${oidc ? "oidc" : "compatibility"}\n`,
	);
	const release = put("release.json", {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: fixtureRelease,
			...(environment !== "prod" && { previewSlot: environment }),
		},
		manifests: { one: {} },
	});
	const fileDeployment = put(
		`deployment/.secrets/${environment}/config/api/file-deployment.json`,
		{ services: [{ agentIds: fileAllowlisted ? [featureAgent] : [] }] },
	);
	const identities = put(
		`deployment/.secrets/${environment}/config/api/deployment-identities.json`,
		{ origin, subjects: previous ? { owner: { userId: previous } } : {} },
	);
	put(`deployment/.secrets/${environment}/material/installation.json`, {
		namespaceUid: "fixture-ns",
		installationId: "fixture-install",
	});
	put(`deployment/environments/${environment}/file-limits.json`, {
		maxBytes: 512,
		mediaTypes: ["text/plain"],
		validityDays: 30,
		renewWithinDays: 5,
	});
	put(`deployment/environments/${environment}/template-preflight.json`, {
		templates: Object.fromEntries(
			templates.map((id) => [
				id,
				{ modelId: "chosen", reasoningLevel: "high" },
			]),
		),
	});
	put(`deployment/environments/${environment}/lane.json`, {
		namespace,
		release: "agent-infra",
		environment,
		source: { sha: "e".repeat(40) },
		cluster: { kubeSystemUid: "fixture-cluster" },
		...(environment === "prod" && {
			helmHistoryNamespace: "agent-infra-helm-history",
		}),
	});
	const account = put("account.json", {
		entries: [{ username: "fixture-account", password: "fixture-password" }],
	});
	const keyFile = put("relay.json", { relays: { key: relay } });
	const tool = (name) => `#!${process.execPath}
const { appendFileSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const [flag, config, ...args] = process.argv.slice(2);
if (flag !== "--kubeconfig" || config !== ${JSON.stringify(selectedKubeconfig)}) process.exit(9);
const command = args.join(" ");
const rows = ${JSON.stringify({
		"--request-timeout=30s get namespace kube-system -o jsonpath={.metadata.uid}":
			{
				label: "cluster",
				data: variant === "wrong-cluster" ? "wrong" : "fixture-cluster",
			},
		"history agent-infra -n agent-infra-helm-history --max 10 -o json": {
			label: "history",
			data: JSON.stringify([{ status: "deployed", revision: 1 }]),
		},
		[`--request-timeout=30s get namespace ${namespace} -o json`]: {
			label: "installation",
			data: JSON.stringify({
				metadata: {
					uid: variant === "wrong-installation" ? "wrong" : "fixture-ns",
					labels: {
						"agent-infra.agora.io/environment": environment,
						"agent-infra.agora.io/bootstrap-id": "fixture-install",
					},
				},
			}),
		},
	})};
const row = rows[command];
if (!row || (${JSON.stringify(name)} === "helm") !== (row.label === "history")) process.exit(8);
if (${JSON.stringify(variant === "identity-before-login")} && row.label === "installation" &&
  readFileSync(${JSON.stringify(trace)}, "utf8").includes("installation"))
  appendFileSync(${JSON.stringify(identities)}, "\\n");
appendFileSync(${JSON.stringify(trace)}, row.label + "\\n");
if (row.label === "installation" && ${JSON.stringify(variant === "kubeconfig-first-target")} &&
  readFileSync(${JSON.stringify(trace)}, "utf8").split("installation").length === 2) {
  const next = config + ".next";
  writeFileSync(next, readFileSync(config), { mode: 0o600 });
  renameSync(next, config);
}
if (row.label === "cluster" && readFileSync(config, "utf8") === "fixture-other-cluster") {
  process.stdout.write("fixture-other-cluster");
  process.exit(0);
}
process.stdout.write(row.data);
`;
	for (const name of ["kubectl", "helm"]) put("bin/" + name, tool(name), 0o700);

	let browserEnv = {};
	let dispatch = repo;
	if (environment === "p1" || oidc || browser) {
		const app = join(root, "checkout");
		put("checkout/.gitignore", "node_modules\n");
		put("checkout/package.json", JSON.stringify({ type: "module" }));
		put(
			"checkout/apps/web/package.json",
			JSON.stringify({ name: "fixture-acceptance-web" }),
		);
		if (environment === "p1") {
			dispatch = app;
			cpSync(join(repo, "deploy/ack"), join(app, "deploy/ack"), {
				recursive: true,
			});
			cpSync(
				join(repo, "packages/contracts/src"),
				join(app, "packages/contracts/src"),
				{
					recursive: true,
				},
			);
			put(
				"checkout/packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json",
				readFileSync(
					join(
						repo,
						"packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json",
					),
					"utf8",
				),
			);
			const allocator = "packages/platform-core/src/web-application-ids.ts";
			put(`checkout/${allocator}`, readFileSync(join(repo, allocator), "utf8"));

			symlinkSync(join(repo, "node_modules"), join(app, "node_modules"));
			symlinkSync(
				join(repo, "packages/contracts/node_modules"),
				join(app, "packages/contracts/node_modules"),
			);
		}
		if (oidc) {
			put("checkout/apps/web/node_modules/@playwright/test/package.json", {
				type: "commonjs",
				main: "index.js",
			});
			put("checkout/apps/web/node_modules/@playwright/test/index.js", popup);
		}
		if (browser) {
			const publicKey = new X509Certificate(
				readFileSync(cert),
			).publicKey.export({ type: "spki", format: "der" });
			const sslPin = createHash("sha256").update(publicKey).digest("base64");
			const dependency = webRequire.resolve("@playwright/test");
			put("checkout/apps/web/node_modules/@playwright/test/package.json", {
				type: "commonjs",
				main: "index.js",
			});
			put(
				"checkout/apps/web/node_modules/@playwright/test/index.js",
				`
const { chromium, expect } = require(${JSON.stringify(dependency)});
exports.expect = expect;
exports.chromium = { launch: options => chromium.launch({
	...options, args: [...options.args, "--no-proxy-server", "--disable-background-networking",
		"--ignore-certificate-errors-spki-list=${sslPin}"],
}) };
`,
			);
		}
		const git = (...args) =>
			execFileSync("git", ["-C", app, ...args], { encoding: "utf8" }).trim();
		git("init", "-q", "--template=");
		git("add", "-A");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"fixture",
		);
		const sha = git("rev-parse", "HEAD");
		assert.notEqual(sha, fixtureRelease);
		browserEnv =
			environment === "p1"
				? {
						GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
						GITHUB_REF: "refs/heads/main",
						GITHUB_REF_PROTECTED: "true",
						GITHUB_SHA: sha,
						GITHUB_WORKSPACE: app,
						AGENT_INFRA_CHART_DIR: join(app, "deploy/ack/chart"),
					}
				: { AGENT_INFRA_SOURCE_WORKTREE: app, AGENT_INFRA_SOURCE_SHA: sha };
	}

	function run(args = [], overrides = {}) {
		return new Promise((resolve, reject) => {
			child = spawn(
				process.execPath,
				[
					...(cancellationProbe ? ["--import", cancellationProbe] : []),
					join(dispatch, entry),
					"--deployment-root",
					deployment,
					"--env",
					environment,
					...args,
				],
				{
					...(cancellationProbe && {
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					}),
					env: {
						HOME: root,
						PATH: join(root, "bin") + ":" + process.env.PATH,
						TMPDIR: root,
						NODE_EXTRA_CA_CERTS: cert,
						PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
						AGENT_INFRA_KUBECONFIG: selectedKubeconfig,
						AGENT_INFRA_OWNER_CREDENTIALS: account + "#/entries/0",
						AGENT_INFRA_RELAY_KEY: keyFile + "#/relays/key",
						AGENT_INFRA_OWNER_USER_ID: user,
						AGENT_INFRA_STATE_DIR: state,
						AGENT_INFRA_RELEASE_FILE: release,
						FIXTURE_BROWSER_TRACE: browserTrace,
						FIXTURE_ORIGIN: origin,
						FIXTURE_P3_APPLICATION_PLAN: p3Plan ? "yes" : "no",
						FIXTURE_VALUES: values,
						FIXTURE_USER: user,
						FIXTURE_BROWSER_MUTATES: variant === "session-drift" ? "yes" : "no",
						...(variant === "identity-session" && {
							FIXTURE_IDENTITY_DRIFT: identities,
						}),
						...browserEnv,
						...overrides,
					},
					timeout: 90_000,
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (text) => {
				stdout += text;
			});
			child.stderr.setEncoding("utf8").on("data", (text) => {
				stderr += text;
			});
			child.once("error", reject);
			child.once("close", (status, signal) =>
				resolve({ status, signal, stdout, stderr }),
			);
		});
	}

	function receipt({ stdout, stderr }) {
		for (const value of [
			...sensitive,
			...(fileToken ? [fileToken] : []),
			...(skillToken ? [skillToken] : []),
		]) {
			assert.ok(!stdout.includes(value));
			assert.ok(!stderr.includes(value));
		}
		const [bytes, path] = stdout.split("\nreceipt: ");
		assert.ok(path, stderr);
		assert.ok(
			path.startsWith(state + "/acceptance/" + environment + "-"),
			path,
		);
		assert.equal(statSync(path.trim()).mode & 0o777, 0o600);
		assert.equal(readFileSync(path.trim(), "utf8"), bytes + "\n");
		return JSON.parse(bytes);
	}
	const readTrace = (file) =>
		readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
	return {
		run,
		kubeconfig,
		receipt,
		requests,
		previews,
		submissions,
		approvedSubjects,
		purposes,
		applications,
		setDrop(templateId, withoutCommit = false) {
			dropTemplate = templateId;
			dropWithoutCommit = withoutCommit;
		},
		denyMessages() {
			denyMessages = true;
		},
		holdFirstSubmission() {
			firstSubmission = {
				reached: Promise.withResolvers(),
				resume: Promise.withResolvers(),
			};
			return firstSubmission;
		},
		selectFeatureAgent(agentId) {
			featureAgent = agentId;
			writeFileSync(
				fileDeployment,
				JSON.stringify({ services: [{ agentIds: [agentId] }] }),
			);
		},

		applicationStatuses(value) {
			statuses = value;
		},
		values,
		agents,
		identities,
		state,
		release,
		fileDeployment,
		browserEnv,
		targetTrace: () => readTrace(trace),
		browserTrace: () => readTrace(browserTrace),
	};
}
