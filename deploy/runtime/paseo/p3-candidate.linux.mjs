import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { paseoP3PiToolEnvironment, paseoP3StdioDeclaration, preparePaseoP3StdioLaunch } from "./stdio/p3-launch.mjs";

const target = process.env.PASEO_P3_TEST_TARGET;
const revision = process.env.PASEO_P3_TEST_REVISION;
const alias = "mcp_0123456789abcdef0123456789abcdef";
const serverName = "agent-infra-connection";
const piProjection = `mcp__${serverName}__${alias}`.slice(0, 55) + "_" +
	createHash("sha256").update(`${serverName}\0${alias}`).digest("hex").slice(0, 8);
const marker = "p3 test-only result";
const nativeId = "p3_test_call";
const model = {
	codex: "gpt-5.4", claude: "claude-sonnet-4-6", opencode: "anthropic/claude-sonnet-4-6", pi: "fixture/probe",
}[target];
const fixtureTool = {
	name: alias,
	description: "Return a fixed read-only test result.",
	inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const openCodeDenied = Object.fromEntries([
	"read", "edit", "glob", "grep", "list", "bash", "task", "external_directory", "todowrite",
	"question", "webfetch", "websearch", "codesearch", "repo_clone", "repo_overview", "lsp", "doom_loop", "skill",
].map((name) => [name, "deny"]));
const openCodeTool = `${serverName}_${alias}`;
const otherPiTool = { ...fixtureTool, name: "mcp_fedcba9876543210fedcba9876543210" };

function sendEvents(response, events) {
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

function messages(response, name) {
	const block = name ? { type: "tool_use", id: nativeId, name, input: {} } : { type: "text", text: "" };
	sendEvents(response, [
		{ type: "message_start", message: {
			id: name ? "msg_p3_request" : "msg_p3_result", type: "message", role: "assistant", model,
			content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
		} },
		{ type: "content_block_start", index: 0, content_block: block },
		{ type: "content_block_delta", index: 0, delta: name
			? { type: "input_json_delta", partial_json: "{}" }
			: { type: "text_delta", text: "Finished." } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: name ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
		{ type: "message_stop" },
	]);
}

function responses(response, name, namespace, search) {
	const identity = { id: search ? "resp_p3_search" : name ? "resp_p3_request" : "resp_p3_result", model: model.split("/").at(-1), object: "response" };
	const item = search
		? { type: "tool_search_call", id: "ts_p3", call_id: "p3_search_call", execution: "client", status: "completed", arguments: { query: fixtureTool.description } }
		: name
		? { type: "function_call", id: "fc_p3", call_id: nativeId, name, arguments: "{}", ...(namespace && { namespace }) }
		: { type: "message", id: "msg_p3", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Finished.", annotations: [] }] };
	sendEvents(response, [
		{ type: "response.created", response: { ...identity, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: search ? item : name ? { ...item, arguments: "" } : { ...item, status: "in_progress", content: [] } },
		...(search ? [] : name ? [
			{ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: "{}" },
			{ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: "{}" },
		] : [
			{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Finished." },
		]),
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { ...identity, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } },
	]);
}

async function bodyOf(request) {
	const limit = 1_048_576;
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		assert.ok(size <= limit);
		chunks.push(chunk);
	}
	const bytes = Buffer.concat(chunks);
	const encoding = request.headers["content-encoding"];
	return JSON.parse(encoding === "gzip" ? gunzipSync(bytes, { maxOutputLength: limit })
		: encoding === "zstd" ? zstdDecompressSync(bytes, { maxOutputLength: limit }) : bytes);
}

function receivedResult(body) {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	const input = Array.isArray(body.input) ? body.input : [];
	return messages.some(({ content }) => Array.isArray(content) && content.some((item) =>
		item.type === "tool_result" && item.tool_use_id === nativeId && JSON.stringify(item.content).includes(marker),
	)) || input.some((item) => item.type === "function_call_output" && item.call_id === nativeId && JSON.stringify(item.output).includes(marker));
}

function selectTool(tools) {
	const matches = (name, namespace = "") =>
		typeof name === "string" &&
		(name === piProjection || ((name.endsWith(alias) && name !== alias) || (name === alias && namespace.includes("agent"))));
	for (const tool of tools ?? []) {
		const name = tool.function?.name ?? tool.name;
		if (matches(name)) return { name };
		if (tool.type === "namespace") {
			const entry = tool.tools?.find((candidate) => matches(candidate.name, name));
			if (entry) return { name: entry.name, namespace: name };
		}
	}
	return {};
}

function fixtureModel(counts) {
	return createHttpServer(async (request, response) => {
		try {
			if (request.method !== "POST") {
				response.writeHead(404).end();
				return;
			}
			const body = await bodyOf(request);
			const toolNames = (body.tools ?? []).flatMap((tool) => {
				const name = tool.function?.name ?? tool.name;
				return [name, ...(tool.tools ?? []).map((item) => item.name)];
			}).filter((name) => typeof name === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(name));
			counts.presented = toolNames.filter((name) => name.includes("mcp") || name.includes("test") || name.includes("Tool"));
			if (target === "pi" && counts.presented.some((name) => name !== piProjection)) counts.extraPiTools++;
			const searchedTools = Array.isArray(body.input) ? body.input.flatMap((item) => item.type === "tool_search_output" ? item.tools ?? [] : []) : [];
			const { name, namespace } = selectTool([...(body.tools ?? []), ...searchedTools]);
			const returned = receivedResult(body);
			counts.model++;
			if (returned) counts.received++;
			const call = name && !counts.requested && !returned;
			if (call) {
				counts.requested++;
				counts.selected = namespace ? `${namespace}/${name}` : name;
			}
			const requestPath = new URL(request.url, "http://localhost").pathname;
			counts.modelProtocol = requestPath.endsWith("/messages") ? "messages"
				: requestPath.endsWith("/responses") ? "responses" : "unsupported";
			const search = target === "codex" && !name && !returned && !counts.searched &&
				body.tools?.some((tool) => tool.type === "tool_search");
			if (search) counts.searched = true;
			if (counts.modelProtocol === "messages") messages(response, call && name);
			else if (counts.modelProtocol === "responses") responses(response, call && name, namespace, search);
			else throw new Error("unexpected fixture model protocol");
		} catch {
			counts.modelErrors++;
			response.writeHead(400).end();
		}
	});
}

function acceptMcp(stream, counts) {
	const lines = createInterface({ input: stream });
	lines.on("line", (line) => {
		try {
			const { id, method, params } = JSON.parse(line);
			let result;
			if (method === "notifications/initialized") return;
			if (method === "notifications/cancelled" && id === undefined) {
				counts.cancelled++;
				if (counts.called > 0) counts.cancelledAfterResult++;
				return;
			}
			if (method === "initialize") {
				counts.initialized++;
				result = { protocolVersion: params.protocolVersion, serverInfo: { name: "p3-image", version: "1" }, capabilities: { tools: {} } };
			} else if (method === "tools/list") {
				counts.listed++;
				result = { tools: target === "pi" ? [fixtureTool, otherPiTool] : [fixtureTool] };
			} else {
				assert.equal(method, "tools/call");
				assert.equal(params.name, alias);
				assert.deepEqual(params.arguments ?? {}, {});
				counts.called++;
				result = { content: [{ type: "text", text: marker }], isError: false };
			}
			stream.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
		} catch {
			counts.protocolErrors++;
			stream.destroy();
		}
	});
}

test("fixed SDK and selected native Harness round-trip one tool through the p3 relay", { timeout: 45_000 }, async (t) => {
	assert.equal(process.platform, "linux");
	assert.ok(model);
	const root = await mkdtemp("/tmp/paseo-p3-image-");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	const state = join(root, "state");
	const workspace = target === "claude" ? "/opt/paseo/claude-skill-workspace" : join(root, "workspace");
	await Promise.all([home, tmp, state, ...(target === "claude" ? [] : [workspace])].map((path) => mkdir(path)));
	const counts = {
		initialized: 0, listed: 0, called: 0, received: 0, requested: 0, model: 0, modelErrors: 0,
		protocolErrors: 0, connections: 0, cancelled: 0, cancelledAfterResult: 0, extraPiTools: 0, permissions: 0,
	};
	const service = fixtureModel(counts);
	const controls = createServer({ allowHalfOpen: true });
	const controlPath = join(root, "control.sock");
	const controller = new AbortController();
	const password = randomUUID();
	let launch, controllerSocket, control, daemon, client, exit, watcher, version, passed = false, stage = "native-version";
	try {
		const commandEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, TMPDIR: tmp };
		// Resolve the ESM export from the deployed application's dependency tree.
		const installed = target === "claude" || target === "pi"
			? JSON.parse(execFileSync("/usr/local/bin/node", ["--input-type=module", "-e",
				`import { verifyClaudeInstallation, verifyPiInstallation } from "@agent-infra/agent-runtime";
				const verify = process.argv[1] === "claude" ? verifyClaudeInstallation : verifyPiInstallation;
				const { executable, cli } = await verify();
				process.stdout.write(JSON.stringify({ executable, cli }));`, target,
			], { cwd: "/app", env: commandEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))
			: undefined;
		const flags = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-tools"];
		const skillEntry = "/opt/agent-infra-paseo-skills/connection-result/SKILL.md";
		const native = {
			codex: ["/opt/codex/bin/codex", [], /^codex-cli 0\.153\.0$/],
			claude: [installed?.executable, [], /^2\.1\.246 \(Claude Code\)$/],
			opencode: ["/opt/opencode/bin/opencode", [], /^1\.19\.6$/],
			pi: [installed?.executable, [installed?.cli], /^0\.99\.0$/],
		}[target];
		const [executable, nativeArgs, expectedVersion] = native;
		version = execFileSync(executable, [...nativeArgs, "--version"], { cwd: home, env: commandEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		assert.match(version, expectedVersion);
		const command = [executable, ...nativeArgs, ...({
			codex: [], claude: ["--bare", "--strict-mcp-config", "--tools="], opencode: ["--pure"], pi: [...flags, "--skill", skillEntry],
		}[target])];
		stage = "listen";
		service.listen(0, "127.0.0.1");
		await once(service, "listening", { signal: t.signal });
		const endpoint = `http://127.0.0.1:${service.address().port}`;
		const mark = "synthetic-local-model-marker";
		if (target === "pi") {
			await writeFile(join(home, "models.json"), JSON.stringify({ providers: { fixture: {
				api: "anthropic-messages", baseUrl: endpoint, apiKey: "$AGENT_INFRA_PI_MODEL_TOKEN",
				models: [{ id: "probe", name: "Probe", input: ["text"], reasoning: false, contextWindow: 4096, maxTokens: 256 }],
			} } }));
			await writeFile(join(home, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "probe" }));
		}
		if (target === "codex") {
			await writeFile(join(home, "config.toml"), [
				'model_provider = "fixture"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
				'[model_providers.fixture]', 'name = "Fixture"', `base_url = "${endpoint}"`,
				'env_key = "OPENAI_API_KEY"', 'wire_api = "responses"', 'request_max_retries = 0', 'stream_max_retries = 0',
			].join("\n"));
		}
		const env = {
			codex: { CODEX_HOME: home, OPENAI_API_KEY: mark },
			claude: { CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: mark, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
			pi: { PI_CODING_AGENT_DIR: home, AGENT_INFRA_PI_MODEL_TOKEN: mark },
			opencode: {
				HOME: "/opt/paseo/opencode-home", XDG_CONFIG_HOME: "/opt/paseo/opencode-config",
				XDG_DATA_HOME: state, XDG_CACHE_HOME: state, XDG_STATE_HOME: state,
				OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_DISABLE_AUTOUPDATE: "true",
				OPENCODE_DISABLE_EXTERNAL_SKILLS: "true", OPENCODE_DISABLE_DEFAULT_PLUGINS: "true", OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
				OPENCODE_CONFIG_CONTENT: JSON.stringify({ tools: { "*": false, [openCodeTool]: true }, permission: { "*": "deny", [openCodeTool]: "ask" }, enabled_providers: ["anthropic"], provider: { anthropic: {
					options: { baseURL: `${endpoint}/v1`, apiKey: mark }, models: { "claude-sonnet-4-6": { name: "Probe" } },
				} } }),
			},
		}[target];
		const incoming = once(controls, "connection", { signal: t.signal });
		controls.listen(controlPath);
		await once(controls, "listening", { signal: t.signal });
		controllerSocket = createConnection(controlPath);
		[control] = await incoming;
		launch = await preparePaseoP3StdioLaunch({
			originalPermit: controller.signal, originalControl: control, sourceRevision: revision,
			assertProtectedLayout: () => true,
			onPeer({ stream }) {
				counts.connections++;
				acceptMcp(stream, counts);
			},
		});
		const daemonFlags = { codex: ["--codex-stdio"], claude: ["--claude-standby"], pi: ["--pi-skill-stdio"], opencode: [] }[target];
		const socketPath = join(root, "paseo.sock");
		stage = "private-daemon";
		daemon = spawn(process.execPath, ["--disable-sigusr1", "/opt/paseo/daemon.mjs", ...daemonFlags], {
			env: { ...commandEnv, PASEO_HOME: home }, stdio: ["pipe", "pipe", "ignore"],
		});
		exit = once(daemon, "exit");
		const reply = createInterface({ input: daemon.stdout })[Symbol.asyncIterator]();
		if (target === "claude") assert.equal((await reply.next()).value, "AGENT_INFRA_PASEO_LOADED");
		daemon.stdin.write(JSON.stringify({
			home, workspace, socketPath, password, provider: target, command, model, levels: ["low"],
			env: { ...commandEnv, ...env }, stdioCandidate: true,
			...((target === "claude" || target === "pi") && {
				fixedSkill: { name: target === "pi" ? "skill:connection-result" : "connection-result", entryPath: skillEntry },
			}),
		}) + "\n");
		assert.equal((await reply.next()).value, "AGENT_INFRA_PASEO_READY");
		stage = "sdk";
		client = createHostClient(socketPath, {
			clientId: randomUUID(), clientType: "cli", password, reconnect: { enabled: false },
			logger: { debug() {}, info() {}, warn() {}, error() {} },
		});
		await client.connect();
		assert.equal(client.getLastServerInfoMessage()?.version, "0.17.4");
		const api = createPaseoApi(client);
		stage = "agent-create";
		const agent = await api.agents.create({
			cwd: workspace,
			...(target === "pi" && { env: paseoP3PiToolEnvironment([alias]) }),
			config: {
				provider: `${target}/${model}`,
				mcpServers: paseoP3StdioDeclaration(),
				...((target === "codex" || target === "claude") && {
					toolPolicy: { preapproved: [{ kind: "mcp", server: serverName, tool: alias }] },
				}),
				...(target === "opencode" && { options: { auto_accept: false, permission: openCodeDenied } }),
			},
		});
		const permission = Promise.withResolvers();
		const settled = Promise.withResolvers();
		if (target === "opencode") {
			watcher = await agent.timeline.subscribe(({ event }) => {
				if (event.type === "permission_requested" && event.provider === "opencode") permission.resolve(event.request);
				if (event.type === "turn_completed" && event.provider === "opencode") settled.resolve(true);
			});
			await watcher.ready;
		}
		stage = "turn";
		let result = await agent.run("Use the listed test tool once.", { timeoutMs: 20_000 });
		if (target === "opencode") {
			stage = "original-permission";
			const request = await Promise.race([permission.promise, delay(4_000, undefined, { ref: false })]);
			counts.permissionState = {
				status: result.status, present: Boolean(request), provider: request?.provider === "opencode",
				type: request?.kind === "tool", name: request?.name === openCodeTool,
				call: request?.input?.tool?.callID === nativeId, id: typeof request?.id === "string",
			};
			assert.equal(result.status, "permission");
			assert.equal(request?.provider, "opencode");
			assert.equal(request.kind, "tool");
			assert.equal(request.name, openCodeTool);
			assert.equal(request.input?.tool?.callID, nativeId);
			assert.equal(counts.requested, 1);
			assert.equal(counts.called, 0);
			await agent.respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
			counts.permissions++;
			stage = "turn-after-permission";
			assert.equal(await Promise.race([settled.promise, delay(12_000, false, { ref: false })]), true);
			result = await agent.waitForFinish(5_000);
		}
		stage = "counts";
		counts.turnStatus = result.status;
		assert.notEqual(result.status, "error");
		assert.equal(counts.initialized, 1);
		assert.ok(counts.listed >= 1);
		assert.equal(counts.requested, 1);
		assert.equal(counts.called, 1);
		assert.equal(counts.received, 1);
		assert.equal(counts.connections, 1);
		assert.equal(counts.extraPiTools, 0);
		assert.equal(counts.modelErrors + counts.protocolErrors, 0);
		await api.dispose();
		passed = true;
	} catch (error) {
		const detail = String(error?.message ?? "");
		const reason = ["unsupported", "preapproved", "toolPolicy", "permission", "validation", "unproven", "config", "not a function", "model", "unknown"]
			.filter((word) => detail.toLowerCase().includes(word.toLowerCase()));
		assert.fail(JSON.stringify({ target, stage, reason, ...counts }));
	} finally {
		controller.abort();
		await launch?.closed;
		await watcher?.release().catch(() => {});
		await client?.close().catch(() => {});
		daemon?.stdin.end();
		const status = exit && await Promise.race([exit, delay(5_000, null, { ref: false })]);
		if (status === null) {
			daemon.kill("SIGKILL");
			await exit;
		}
		controllerSocket?.destroy();
		control?.destroy();
		service.closeAllConnections();
		await Promise.all([new Promise((resolve) => service.close(resolve)), new Promise((resolve) => controls.close(resolve))]);
		await rm(root, { recursive: true, force: true });
		if (passed) {
			assert.deepEqual(status, [0, null], "private daemon did not shut down normally");
			t.diagnostic(`PASEO_P3_NATIVE ${JSON.stringify({ target, version, ...counts, cleaned: true })}`);
		}
	}
});
