import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";
import { createCodexCompactionObserver } from "../../deploy/runtime/paseo/stdio/codex-compaction.mts";
import { piPodPaths } from "../../packages/agent-runtime/dist/index.mjs";

function readModelOutput(response) {
	const events = response
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map((line) => JSON.parse(line.slice(6)));
	assert.equal(events.at(-1).type, "response.completed");
	return events
		.filter((event) => event.type === "response.output_text.delta")
		.map((event) => event.delta)
		.join("");
}

const message = (text) => ({
	role: "user",
	content: [{ type: "input_text", text }],
});

// The simulated App Server owns its history. Only the model's completed
// compaction response can replace the earlier context on this thread.
function nativeContext(fault) {
	let history;
	return {
		request(text) {
			if (text === "/compact")
				return [message(history), message("keep the identifier")];
			if (text === "continue") return [message(history), message(text)];
			if (text.startsWith("/workspace-summary ")) {
				const selected = message(
					fault === "read wrong parameter"
						? "$workspace-summary other.txt"
						: `$${text.slice(1)}`,
				);
				return fault === "read historical parameter"
					? [selected, message("a later unrelated request")]
					: [selected];
			}
			history = text;
			return [message(text)];
		},
		compact(summary) {
			history = summary;
		},
	};
}

// The actual SDK client, Host model proxy, journal and observation channel run
// in the test process. No container, provider binary or external network.
export async function isolatedCodexSession(t, fault) {
	const root = await realpath(await mkdtemp("/tmp/sdk-codex-"));
	const paths = { ...piPodPaths };
	Object.assign(piPodPaths, {
		requests: root,
		sockets: root,
		workspaces: join(root, "work"),
	});
	const thread = randomUUID();
	const context = nativeContext(fault);
	const sockets = new Set();
	const sends = [];
	const receipts = [];
	const attempts = [];
	const compactEnded = Promise.withResolvers();
	const rows = [];
	const errors = [];
	const skill = {
		name: "workspace-summary",
		path: "/opt/codex/agent-infra-skills/workspace-summary/SKILL.md",
		enabled: true,
	};
	const original = net.createConnection;
	const relay = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		attempts.push(body);
		const prompt = body.input[0].content[0].text;
		let text = "isolated reply";
		if (body.input[1]?.content[0].text === "keep the identifier")
			text = prompt.split(" ")[0];
		if (body.input[1]?.content[0].text === "continue")
			text = `retained ${prompt}`;
		if (
			prompt.startsWith("$workspace-summary ") &&
			body.input[0].content.length === 2
		) {
			const { result } = JSON.parse(body.input[0].content[1].text);
			text = result.reason ?? `Read ${result.text}`;
		}
		const item = {
			type: "message",
			id: `msg_${attempts.length}`,
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		};
		const id = {
			id: `resp_${attempts.length}`,
			model: "fixture",
			object: "response",
		};
		const events = [
			{
				type: "response.created",
				response: { ...id, status: "in_progress", output: [] },
			},
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { ...item, status: "in_progress", content: [] },
			},
			{
				type: "response.output_text.delta",
				output_index: 0,
				content_index: 0,
				item_id: item.id,
				delta: text,
			},
			{ type: "response.output_item.done", output_index: 0, item },
			{
				type: "response.completed",
				response: {
					...id,
					status: "completed",
					output: [item],
					usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 },
				},
			},
		];
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(
			events
				.map(
					(event) =>
						"event: " +
						event.type +
						"\ndata: " +
						JSON.stringify(event) +
						"\n\n",
				)
				.join(""),
		);
	});
	const agent = {
		id: "",
		provider: "codex",
		model: "fixture",
		thinkingOptionId: "high",
		status: "idle",
		activeTurn: null,
		currentModeId: null,
		options: {},
		availableModes: [],
		pendingPermissions: [],
		persistence: null,
		title: null,
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		lastUserMessageAt: null,
		capabilities: {
			supportsStreaming: true,
			supportsSessionPersistence: true,
			supportsDynamicModes: false,
			supportsMcpServers: false,
			supportsReasoningStream: false,
			supportsToolInvocations: false,
		},
	};
	const listener = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		const nonce = randomUUID();
		socket.once("data", (greeting) => {
			assert.equal(greeting.toString(), "L");
			socket.write(nonce);
			socket.once("data", async (start) => {
				assert.equal(start.toString(), "S");
				const permit = JSON.parse(await readFile(join(root, nonce), "utf8"));
				assert.equal(permit.pilotCodexSession, true);
				if (!sends.length) assert.equal(permit.workspaceSummary, true);
				assert.equal(permit.stdioCandidate, undefined);
				assert.equal(permit.paseoConnection, undefined);
				assert.equal(permit.paseoFixedSkillSource, undefined);
				const http = createServer();
				const server = new WebSocketServer({ server: http });
				http.listen(join(root, `${nonce}.sock`));
				await once(http, "listening");
				socket.once("close", () => {
					for (const peer of server.clients) peer.terminate();
					server.close();
					http.close();
				});
				const cwd = join(root, "work", permit.sessionRef, "workspace");
				const observer = createCodexCompactionObserver(
					(event) => {
						receipts.push({
							type: event.type,
							thread: event.thread,
							turn: event.turn,
							item: event.item,
						});
						socket.write(`${JSON.stringify(event)}\n`);
					},
					cwd,
					permit.workspaceSummary ? "workspace-summary" : "none",
				);
				const native = observer.openProcess(randomUUID());
				const catalog = () => {
					native.sent({
						id: 2,
						method: "skills/list",
						params: { cwds: [cwd] },
					});
					native.received({
						id: 2,
						result: { data: [{ cwd, skills: [skill] }] },
					});
				};
				native.sent({
					id: 1,
					method: "thread/resume",
					params: { threadId: thread },
				});
				native.received({
					id: 1,
					result: { thread: { id: thread, turns: [] } },
				});
				createInterface({ input: socket }).on("line", (line) => {
					const message = JSON.parse(line);
					if (message.type === "arm") observer.arm(message);
					else if (message.type === "disarm") observer.disarm(message.token);
					else if (message.type === "watch-skill-directory")
						observer.watch(message);
					else assert.fail("unexpected observation");
				});
				server.on("connection", (peer) => {
					let subscriptionId;
					const reply = (type, payload) =>
						peer.send(
							JSON.stringify({ type: "session", message: { type, payload } }),
						);
					async function receive(bytes) {
						const { type, message: msg } = JSON.parse(bytes.toString());
						if (type === "hello")
							return reply("status", {
								status: "server_info",
								serverId: "isolated",
								version: "0.17.4",
								features: {
									ownedSubscriptions: true,
									creationLifecycle: true,
									providersSnapshot: true,
									providerOptionControls: true,
									projectedSubagentTimeline: true,
								},
							});
						if (type === "ping")
							return peer.send(JSON.stringify({ type: "pong" }));
						if (!msg) return;
						const agentId = msg.agentId ?? agent.id;
						const payload = { requestId: msg.requestId, agentId, error: null };
						switch (msg.type) {
							case "get_providers_snapshot_request":
								return reply("get_providers_snapshot_response", {
									requestId: msg.requestId,
									generatedAt: agent.createdAt,
									entries: [
										{
											provider: "codex",
											source: "builtin",
											enabled: true,
											status: "ready",
											models: [
												{ provider: "codex", id: "fixture", label: "fixture" },
											],
										},
									],
								});
							case "fetch_agent_request":
								return reply("fetch_agent_response", {
									...payload,
									agent: agent.id === agentId ? agent : null,
									project: null,
								});
							case "agent.create.request":
								assert.equal(agent.id, "");
								assert.equal(msg.config.provider, "codex");
								assert.equal(msg.config.mcpServers, undefined);
								agent.id = agentId;
								agent.cwd = msg.config.cwd;
								return reply("agent.create.response", { ...payload, agent });
							case "agent.timeline.set_subscription.request":
								subscriptionId = msg.subscriptionId ?? "sub";
								return reply("agent.timeline.set_subscription.response", {
									...payload,
									subscriptionId,
									agentIds: [agentId],
								});
							case "subscription.release.request":
								return reply("subscription.release.response", {
									...payload,
									subscriptionId: msg.subscriptionId,
									success: true,
								});
							case "fetch_agent_timeline_request":
								return reply("fetch_agent_timeline_response", {
									...payload,
									agent,
									direction: "tail",
									projection: "projected",
									epoch: "epoch",
									reset: false,
									staleCursor: false,
									gap: false,
									hasOlder: false,
									hasNewer: false,
									startCursor: null,
									endCursor: { epoch: "epoch", seq: rows.length },
									window: {
										minSeq: 1,
										maxSeq: rows.length,
										nextSeq: rows.length + 1,
									},
									entries: rows.map((row, index) => ({
										...row,
										provider: "codex",
										timestamp: agent.createdAt,
										seqStart: index + 1,
										seqEnd: index + 1,
										sourceSeqRanges: [],
										collapsed: [],
									})),
								});
							case "list_commands_request":
								catalog();
								return reply("list_commands_response", {
									...payload,
									commands: [
										{
											name: "compact",
											description: "Compact",
											argumentHint: "",
											kind: "command",
										},
										{
											name: "goal",
											description: "Goal",
											argumentHint: "",
											kind: "command",
										},
										{
											name: skill.name,
											description: "Summary",
											argumentHint: "file",
											kind: "skill",
										},
									],
								});
							case "send_agent_message_request": {
								assert.equal(agentId, agent.id);
								assert.equal(permit.sessionRef, agent.id);
								const turnId = randomUUID();
								const manual = msg.text === "/compact";
								const summary = msg.text.startsWith("/workspace-summary ");
								sends.push({
									agentId,
									messageId: msg.messageId,
									turnId,
									thread,
								});
								agent.persistence = { provider: "codex", sessionId: thread };
								reply("send_agent_message_response", {
									...payload,
									accepted: true,
								});
								const turn = (status) => ({
									threadId: thread,
									turn: { id: turnId, status },
								});
								const item = {
									threadId: thread,
									turnId,
									item: { type: "contextCompaction", id: randomUUID() },
								};
								if (manual) {
									native.sent({
										id: 3,
										method: "thread/compact/start",
										params: { threadId: thread },
									});
									native.received({ id: 3, result: {} });
									native.received({
										method: "turn/started",
										params: turn("inProgress"),
									});
									native.received({ method: "item/started", params: item });
								} else if (summary) {
									catalog();
									native.sent({
										id: 4,
										method: "turn/start",
										params: {
											threadId: thread,
											input: [
												{ type: "skill", name: skill.name, path: skill.path },
												{
													type: "text",
													text: `$${msg.text.slice(1)}`,
													text_elements: [],
												},
											],
										},
									});
									native.received({
										id: 4,
										result: { turn: { id: turnId, status: "inProgress" } },
									});
								}
								const blockedRead =
									summary &&
									(fault?.startsWith("read foreign") ||
										fault?.startsWith("read revoked") ||
										fault === "read replaced package" ||
										fault === "read missing ack");
								const result = await fetch(
									`http://127.0.0.1:${permit.proxyPort}/responses`,
									{
										method: "POST",
										signal: AbortSignal.timeout(3000),
										headers: {
											authorization: `Bearer ${permit.proxyToken}`,
											"x-client-request-id": thread,
											"x-codex-turn-metadata": JSON.stringify({
												thread_id: thread,
												turn_id:
													manual && fault === "foreign turn"
														? randomUUID()
														: turnId,
												...(manual && {
													request_kind: "compaction",
													compaction: {
														trigger: fault === "auto" ? "auto" : "manual",
													},
												}),
											}),
										},
										body: JSON.stringify({
											model: permit.model,
											stream: true,
											input: context.request(msg.text),
										}),
									},
								).catch((error) => {
									// A lost authority can retire the proxy before an HTTP error is written.
									if (
										blockedRead &&
										error.cause?.code === "UND_ERR_SOCKET" &&
										error.cause.socket?.bytesRead === 0
									)
										return;
									throw error;
								});
								if (!result) return;
								if (
									summary &&
									(fault === "read wrong parameter" ||
										fault === "read historical parameter")
								) {
									assert.equal(result.status, 400);
									await result.text();
									peer.terminate();
									return;
								}
								const refused =
									manual && (fault === "auto" || fault === "foreign turn");
								if (blockedRead) {
									assert.ok(result.status >= 400);
									await result.text();
									return;
								}
								assert.equal(result.status, refused ? 403 : 200);
								const response = await result.text();
								rows.push({
									turnId,
									item: {
										type: "user_message",
										clientMessageId: msg.messageId,
										text: msg.text,
									},
								});
								if (manual) {
									if (!refused && fault !== "missing item")
										context.compact(readModelOutput(response));
									if (fault !== "missing item")
										native.received({ method: "item/completed", params: item });
									native.received({
										method: "turn/completed",
										params: turn("completed"),
									});
									compactEnded.resolve();
									rows.push({
										turnId,
										item: {
											type: "compaction",
											status: "completed",
											trigger: "manual",
										},
									});
								} else {
									if (summary)
										native.received({
											method: "turn/completed",
											params: turn("completed"),
										});
									const text = readModelOutput(response);
									rows.push({
										turnId,
										item: { type: "assistant_message", text },
									});
									reply("agent_stream", {
										subscriptionId,
										agentId,
										timestamp: agent.updatedAt,
										event: {
											type: "turn_completed",
											provider: "codex",
											turnId,
										},
									});
								}
								return;
							}
							default:
								throw new Error(`unexpected SDK request ${msg.type}`);
						}
					}
					peer.on("message", (bytes) =>
						receive(bytes).catch((error) => {
							errors.push(error);
							peer.terminate();
						}),
					);
				});
				socket.write("R");
			});
		});
	});
	listener.listen(0, "127.0.0.1");
	relay.listen(0, "127.0.0.1");
	await Promise.all([once(listener, "listening"), once(relay, "listening")]);
	// Replace only the companion's Pod loopback port, unique for this test.
	const mapping = t.mock.method(net, "createConnection", (options, ...args) =>
		original(
			options?.host === "127.0.0.1" && options?.port === 37651
				? { ...options, port: listener.address().port }
				: options,
			...args,
		),
	);
	syncBuiltinESMExports();
	t.after(async () => {
		mapping.mock.restore();
		syncBuiltinESMExports();
		Object.assign(piPodPaths, paths);
		for (const socket of sockets) socket.destroy();
		relay.closeAllConnections();
		await Promise.all(
			[listener, relay].map(
				(server) => new Promise((resolve) => server.close(resolve)),
			),
		);
		await rm(root, { recursive: true, force: true });
		if (errors.length) throw errors[0];
	});
	return {
		root,
		sends,
		attempts,
		receipts,
		errors,
		compactEnded: compactEnded.promise,
		modelEndpoint: `http://127.0.0.1:${relay.address().port}`,
	};
}
