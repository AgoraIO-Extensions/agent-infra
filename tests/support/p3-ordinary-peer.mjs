// Minimal Native clients for the initial-install fixture. The client sees
// only its loopback capability. Journal entries and V4 events belong to the
// unmodified Runtime drivers, never to this peer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export async function reply(access, model, claude = false) {
	const url = new URL("/v1/messages", access.endpoint);
	assert.equal(url.protocol, "http:");
	assert.equal(url.hostname, "127.0.0.1");
	assert(url.port);
	const response = await fetch(url, {
		method: "POST",
		redirect: "error",
		headers: {
			"content-type": "application/json",
			...(claude
				? { authorization: "Bearer " + access.credential }
				: { "x-api-key": access.credential }),
		},
		body: JSON.stringify({
			model,
			stream: true,
			max_tokens: 20,
			output_config: { effort: "high" },
			thinking: { type: "adaptive" },
			messages: [{ role: "user", content: "ready" }],
		}),
	});
	assert.equal(response.status, 200);
	const events = (await response.text())
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map((line) => JSON.parse(line.slice(6)));
	assert.equal(events.at(-1).type, "message_stop");
	return events
		.filter((e) => e.type === "content_block_delta")
		.map((e) => e.delta.text)
		.join("");
}

const send = (row) => process.stdout.write(JSON.stringify(row) + "\n");
async function openCode(access, model) {
	const sessionId = randomUUID();
	const configOptions = [
		["model", "anthropic/" + model],
		["thought_level", "high"],
	].map(([category, currentValue], i) => ({
		id: i ? "effort" : "model",
		name: category,
		category,
		type: "select",
		currentValue,
		options: [{ value: currentValue, name: currentValue }],
	}));
	for await (const line of createInterface({ input: process.stdin })) {
		const { id, method, params } = JSON.parse(line);
		const result = (data) => send({ jsonrpc: "2.0", id, result: data });
		if (method === "initialize")
			result({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
		else if (method === "session/new") result({ sessionId, configOptions });
		else if (method === "session/set_config_option") {
			assert.equal(
				params.value,
				configOptions.find((o) => o.id === params.configId).currentValue,
			);
			result({ configOptions });
		} else if (method === "session/prompt") {
			assert.equal(params.sessionId, sessionId);
			const text = await reply(access, model);
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text },
					},
				},
			});
			result({ stopReason: "end_turn" });
		} else if (id !== undefined) assert.fail("unexpected ACP request");
	}
}

async function pi(access, modelId) {
	const sessionFile = process.argv[process.argv.indexOf("--session") + 1];
	const header = {
		type: "session",
		version: 3,
		id: randomUUID(),
		cwd: process.cwd(),
	};
	const messages = [];
	await writeFile(sessionFile, JSON.stringify(header) + "\n", { mode: 0o600 });
	send({
		type: "extension_ui_request",
		method: "setTitle",
		title: "agent-infra-policy-v1",
	});
	let model = { provider: "configured", id: modelId };
	for await (const line of createInterface({ input: process.stdin })) {
		const command = JSON.parse(line);
		const ack = (data) =>
			send({
				type: "response",
				command: command.type,
				id: command.id,
				success: true,
				data,
			});
		if (command.type === "get_state")
			ack({
				model,
				thinkingLevel: "high",
				isStreaming: false,
				pendingMessageCount: 0,
				sessionId: header.id,
				sessionFile,
			});
		else if (command.type === "get_messages") ack({ messages });
		else if (command.type === "get_commands") ack({ commands: [] });
		else if (command.type === "set_model") {
			model = { provider: command.provider, id: command.modelId };
			assert.deepEqual(model, { provider: "configured", id: modelId });
			ack(model);
		} else if (command.type === "set_thinking_level") {
			assert.equal(command.level, "high");
			ack();
		} else if (command.type === "prompt") {
			ack();
			send({ type: "agent_start" });
			const text = await reply(access, modelId);
			send({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: text },
			});
			messages.push(
				{ role: "user", content: [{ type: "text", text: command.message }] },
				{
					role: "assistant",
					content: [{ type: "text", text }],
					stopReason: "stop",
				},
			);
			const entries = [
				header,
				...messages.map((message, index) => ({
					type: "message",
					id: String(index),
					parentId: index ? String(index - 1) : null,
					message,
				})),
			];
			if (!process.argv.includes("--omit-settled"))
				entries.push({
					type: "custom",
					customType: "agent-infra-turn-settled-v1",
					data: { compactionAborted: false },
					id: "2",
					parentId: "1",
				});
			await writeFile(
				sessionFile,
				entries.map((row) => JSON.stringify(row)).join("\n") + "\n",
			);
			send({ type: "agent_end" });
			send({ type: "agent_settled" });
		} else assert.fail("unexpected Pi command");
	}
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const { peer, endpoint, credential, model } = process.env;
	await (peer === "pi" ? pi : openCode)({ endpoint, credential }, model);
}
